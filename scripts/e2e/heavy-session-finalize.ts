/**
 * Heavy-session finalize: drain settle, DOM catch-up, in-memory reduction
 * via the recorder model, final-state checks (delegated to
 * heavy-session-checks), and result assembly. Extracted verbatim from
 * `heavy-session-renderer.tsx` (only sampler/ingest access goes through
 * injected deps); phase stamps, waits, and result fields are unchanged.
 */
import type { HeavyConfig } from "./heavy-session-fixture";
import { frame, sleep, type PendingIndex, type Rec } from "./heavy-session-records";
import type { IngestState } from "./heavy-session-events";
import { collectPendingDomDiagnostics, type FrameSampler } from "./heavy-session-sampler";
import { runFinalChecks } from "./heavy-session-checks";
import { percentileStats as stats, summarizeHeavySessionRecords, summarizeMemorySamples } from "./heavy-session-recorder-model.mjs";

export type FinalizeDeps = {
  config: HeavyConfig & { drainTimeoutMs: number };
  host: HTMLElement;
  pendingIndex: PendingIndex;
  records: Map<number, Rec>;
  receivedSeqs: number[];
  errors: string[];
  ingest: IngestState;
  heartbeat: (force?: boolean) => void;
  rotationEnabled: boolean;
  visibilityStats: { decided: number; notExposed: number; exposed: number; unknown: number };
  sampler: FrameSampler;
  runChecks: (expected: any, domCatchUpMs: number | null, drainedAtWallMs: number | null) => ReturnType<typeof runFinalChecks>;
};

export async function finalize(expected: any, deps: FinalizeDeps) {
  const { config, host, pendingIndex, records, receivedSeqs, errors, ingest, heartbeat, rotationEnabled, visibilityStats, sampler } = deps;

    // Finalize phase stamps (existing Date.now calibration clock; no new
    // timer/attribution table): delimit benchmark-only finalize cost so it
    // is reported independently of terminal UI latency. drainSettled is the
    // same stamp as drainedAtWallMs below.
    const finalizePhases: Record<string, number | null> = {
      drainSettledWallMs: null,
      domCatchUpEndWallMs: null,
      reductionEndWallMs: null,
      checksEndWallMs: null,
      ackReadyWallMs: null,
    };
    const deadline = Date.now() + config.drainTimeoutMs;
    let drainedAtWallMs: number | null = null;
    while (Date.now() < deadline) {
      // Store-settled = every transcript-shaping seq has a store stamp.
      // turn-start/turn-end (rotation boundaries) never change messages
      // identity, so they can never be stamped by the subscriber; requiring
      // lastStoreStampedSeq >= events would time out on a trailing turn_end
      // forever. Exempting only those kinds keeps the delta/message stamp
      // requirement intact (frame-batcher flush included).
      // O(1) settle gate: ingest.unstampedCount tracks exactly the non-exempt
      // records awaiting a store stamp (+1 at registration, -1 at first
      // subscriber stamp) — no full-history scan per drain poll.
      const storeSettled = ingest.unstampedCount === 0;
      if (ingest.terminalHandled && ingest.handledCount >= expected.events + 1 && storeSettled) {
        drainedAtWallMs = Date.now();
        finalizePhases.drainSettledWallMs = drainedAtWallMs;
        break;
      }
      heartbeat(true);
      await sleep(25);
    }
    await frame();
    await frame();
    await frame();
    // DOM catch-up wait (bounded, still mandatory): store drain stamps the
    // zustand commit, but the final React render / virtualized window may lag
    // a few frames behind, and a 20k-row window may be anchored away from the
    // tail. Poll for the last delta token in the tail row's DOM text; scroll
    // scrollable ancestors to the bottom once per poll (a user watching a
    // streaming tail). Timeout still fails the tail-DOM check below.
    const domCatchUpStart = Date.now();
    let domCatchUpMs: number | null = null;
    {
      // Catch-up target derives from the producer's segment ledger
      // (expected.mainMessages last segment), not a hand-synced current id:
      // default mode has exactly one segment = the fixture tail, so this
      // is the legacy tail poll.
      const lastSegment = Array.isArray(expected.mainMessages) && expected.mainMessages.length > 0
        ? expected.mainMessages[expected.mainMessages.length - 1]
        : null;
      const catchUpRowId: string = lastSegment?.id ?? config.tailId;
      // Strict segment derivation: an empty final segment (lastToken null)
      // must NOT fall back to the global last delta token of earlier segments.
      const expectedToken: string | null = lastSegment ? (lastSegment.lastToken ?? null) : (expected.lastDeltaToken ?? null);
      const domDeadline = Date.now() + 5000;
      while (Date.now() < domDeadline) {
        const el = host.querySelector(`[data-message-id="${catchUpRowId}"]`);
        if (el && (!expectedToken || el.textContent?.includes(expectedToken))) {
          domCatchUpMs = Date.now() - domCatchUpStart;
          break;
        }
        for (const node of host.querySelectorAll("*")) {
          const h = node as HTMLElement;
          if (h.scrollHeight > h.clientHeight + 4) h.scrollTop = h.scrollHeight;
        }
        window.scrollTo(0, document.documentElement.scrollHeight);
        await sleep(50);
        await frame();
      }
    }
    // One uniform final sampling sweep (same matching as the rAF loop): rows
    // mounted only during drain/catch-up get stamped at THIS wall time — a
    // conservative late bound honestly included in the latency stats, never
    // backdated. Text must actually be present; terminal alone proves nothing.
    sampler.samplePendingOnce(performance.now());
    finalizePhases.domCatchUpEndWallMs = Date.now();
    // Diagnostic only (never feeds the gate): for each still-pending DOM
    // predicate, snapshot whether its row is mounted at finalize and what
    // text it actually shows. This distinguishes "row never mounted"
    // (virtualized away — genuinely unprovable) from "mounted but rendered
    // figures differ from the snapshot predicate" (association defect).
  const pendingDomDiagnostics = collectPendingDomDiagnostics(host, pendingIndex);
  sampler.stop();

    // Finalize-time reduction over the existing in-memory records: one
    // attribution pass (supersession + per-event rows + stage summaries)
    // owned by heavy-session-recorder-model.mjs. No second sampler/state;
    // coverage and gate bases are unchanged — superseded effective values
    // remain conservative UPPER BOUNDS (see stages.notes in the result).
    const recorderSummary = summarizeHeavySessionRecords([...records.values()], expected.wallOffsetMs ?? 0);
    finalizePhases.reductionEndWallMs = Date.now();
    const frameGaps = sampler.frames.slice(1).map((t, i) => t - sampler.frames[i]!);
  const checks = deps.runChecks(expected, domCatchUpMs, drainedAtWallMs);
  const { failures, tailHash, tailContent, mainMessageChecks, snapshotChecks, childChecks, lastTaskDom, tailDom, targetCacheGrowth, maxTurnsObserved, turnsOver1000, dockPresent, rotationLedger } = checks;

    const counters: Record<string, { calls: number; rows: number; ms: number }> = {};
    finalizePhases.checksEndWallMs = Date.now();
    for (const [name, value] of Object.entries(globalThis.__workloadCounters ?? {})) {
      counters[name] = { calls: value.calls, rows: value.rows, ms: Math.round(value.ms * 10) / 10 };
    }

    finalizePhases.ackReadyWallMs = Date.now();
    const memorySummary = summarizeMemorySamples(sampler.memorySamples);
    return {
      ok: failures.length === 0,
      failures,
      drainedAtWallMs,
      drained: drainedAtWallMs !== null,
      receivedCount: receivedSeqs.length,
      handledCount: ingest.handledCount,
      lastHandledSeq: ingest.lastHandledSeq,
      lastStoreStampedSeq: ingest.lastStoreStampedSeq,
      terminalHandled: ingest.terminalHandled,
      terminalPerfMs: ingest.terminalPerfMs,
      streamStartPerfMs: ingest.streamStartPerfMs,
      stages: {
        terminalUi: recorderSummary.terminalUi,
        byKind: recorderSummary.byKind,
        byCategory: recorderSummary.byCategory,
        // Legacy aggregate name retained; cardVisibleAggregate is the
        // accurate name (mixed-kind pool, NOT a per-card latency).
        cardVisible: recorderSummary.cardVisible,
        cardVisibleAggregate: recorderSummary.cardVisibleAggregate,
        events: recorderSummary.events,
        notes: recorderSummary.notes,
      },
      pendingDomDiagnostics,
      visibilityDecisions: rotationEnabled ? { ...visibilityStats } : { decided: 0, notExposed: 0, exposed: 0, unknown: 0 },
      frames: { count: sampler.frames.length, gapMs: stats(frameGaps) },
      longtasks: {
        supported: !(sampler.longtasks.length === 1 && sampler.longtasks[0]!.startPerfMs === -1),
        count: sampler.longtasks.filter((t) => t.startPerfMs >= 0).length,
        maxDurationMs: sampler.longtasks.reduce((max, t) => Math.max(max, t.durationMs), 0),
        over50ms: sampler.longtasks.filter((t) => t.durationMs > 50).length,
      },
      terminalUi: recorderSummary.terminalUi,
      finalizePhases,
      memorySummary,
      memorySamples: sampler.memorySamples,
      counters,
      mountedRows: host.querySelectorAll(".message-row").length,
      tail: { hash: tailHash, length: tailContent.length, expectedHash: expected.tailHash, expectedLength: expected.tailLength },
      mainMessageChecks: {
        expectedCount: mainMessageChecks.length,
        okCount: mainMessageChecks.filter((c) => c.ok).length,
        rotation: rotationLedger,
        segments: mainMessageChecks,
      },
      snapshotChecks,
      childChecks: {
        expectedCount: childChecks.length,
        okCount: childChecks.filter((c) => c.ok).length,
        sample: childChecks.slice(0, 20),
        failures: childChecks.filter((c) => !c.ok).slice(0, 20),
      },
      lastTaskDom,
      targetCacheGrowth,
      turnsObserved: { max: maxTurnsObserved, countAtOrOver1000: turnsOver1000 },
      tailDom,
      dockPresentAfterTerminal: dockPresent,
      errors: errors.slice(0, 20),
    };
}
