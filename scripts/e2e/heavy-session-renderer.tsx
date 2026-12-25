/**
 * Heavy-session renderer consumer.
 *
 * Mounts the real ChatTranscript + SubagentDock against the real app store
 * (same surface as transcript-event-workload.tsx), then consumes synthetic
 * envelopes delivered by the Electron-main producer over an isolated IPC
 * bridge (window.heavyProducer, installed by the benchmark preload).
 *
 * Instrumentation is harness-side only, via public APIs:
 *   - handler entry/exit: wrapped around the production handleAgentEvent call
 *   - store commit: useAppStore.subscribe on messages identity
 *   - DOM-visible: rAF sampler checking each event's DOM predicate
 *     (row text contains expectText) over the recorder-model pending
 *     index (live records only; completed records leave once and are
 *     never re-scanned — see createPendingIndex). rAF is a
 *     DOM-visible/paint PROXY:
 *     it proves the row text reached the DOM by that frame, not that the
 *     frame was painted. The runner additionally capturePage-screenshots
 *     the final state. Never call this metric "paint".
 *   - frames / longtask / heap: rAF gaps, PerformanceObserver, memory API
 *   - finalize reduction: heavy-session-recorder-model.mjs attributes the
 *     in-memory records (direct/superseded/missing/not-eligible) and emits
 *     per-event rows + per-kind/category summaries + the legacy aggregate
 *
 * No per-event flushSync: events go through normal production scheduling
 * (message_update enters the store's frame batcher). Date.now is NOT
 * overridden — cross-process emitted->handler splits need the real wall
 * clock, corrected by the main-process calibration offset (sent back in
 * the finalize control message).
 */
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useLayoutEffect } from "react";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import type { AppSettings } from "@pi-desktop/shared";
import { en } from "@pi-desktop/i18n";
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { SubagentDock } from "../../apps/desktop/src/components/SubagentDock";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { buildHeavyFixture, measureFixture, type HeavyConfig } from "./heavy-session-fixture";
import { getSessionMessageSnapshot, peekSessionMessageSnapshot, type SessionMessageSnapshot } from "../../apps/desktop/src/lib/session-transcript-updates";
import { createPendingIndex, percentileStats as stats, summarizeHeavySessionRecords, summarizeMemorySamples } from "./heavy-session-recorder-model.mjs";

type Bridge = {
  onEvent: (cb: (payload: any) => void) => void;
  onControl: (cb: (payload: any) => void) => void;
  ack: (payload: any) => void;
};

declare global {
  var __HEAVY_CONFIG__: (HeavyConfig & { drainTimeoutMs: number }) | undefined;
  var heavyProducer: Bridge | undefined;
  var __workloadCounters: Record<string, { calls: number; rows: number; ms: number }> | undefined;
}

type Rec = {
  seq: number;
  kind: string;
  token: string;
  rowId: string;
  // Supersession entity: for task-snapshot this is the chain root — every
  // card in a chain renders the same chain-sum figure, so a later observed
  // snapshot on ANY card of the chain proves replacement for earlier seqs
  // on sibling cards. Defaults to rowId (tail row for delta).
  entityId: string;
  expectText: string | null;
  // Additional fixture-known acceptable strings (e.g. a fresh Task card
  // renders its chain title, a snapshot-updated card its own description):
  // a match on ANY of them stamps DOM-visible.
  expectTextAny: string[];
  emittedWallMs: number;
  handlerWallMs: number;
  handlerPerfMs: number;
  handlerDurationMs: number;
  handlerEndWallMs: number | null;
  handlerEndPerfMs: number | null;
  storeWallMs: number | null;
  storePerfMs: number | null;
  domWallMs: number | null;
  domPerfMs: number | null;
  // Conservative supersession bound (assigned at finalize): a later observed
  // state for the same entity proves this seq's state was replaced in DOM no
  // later than that observation. Null when no such proof exists.
  supersededBySeq: number | null;
  supersededDomWallMs: number | null;
  // Eligibility source capture: registered snapshot generation/owner/
  // position bound to the POST-HANDLER completion snapshot (see capture
  // in bridge.onEvent / store subscriber below) — never the first
  // in-handler messages write, which may predate this event's data
  // landing. Null = pending/unknown (never exempt). storeWallMs above
  // keeps the legacy first-identity-change latency semantics unchanged.
  storeGeneration: number | null;
  storeOwner: object | null;
  storeSourcePos: number | null;
  handlerSucceeded: boolean;
  // First-post-publish UI visibility decision (rotation mode), stamped by
  // the useLayoutEffect commit observer exactly once; never revised.
  visibilityDecided: boolean;
  visibilityEvidence: Record<string, unknown> | null;
  // Terminal UI evidence (terminal kind only): stamped once when the
  // Surface useLayoutEffect witness proves a React commit consumed the
  // post-agent_end idle running state (terminal-ui-evidence/v1, validated
  // by the recorder model). Null = NOTMEASURED, never proxied by handler
  // receipt, drain settle, or final ack. terminalStoreWallMs is the
  // post-handler store observation of running=false (same renderer clock).
  terminalUiEvidence: Record<string, unknown> | null;
  terminalStoreWallMs: number | null;
};

function fnv1a(text: string): number {
  // Must match heavy-session-producer.cjs fnv1a over the concatenated tail.
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}


const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// Read-only UI-commit observation channel (harness-side only): Surface's
// useLayoutEffect publishes the registered snapshot of the exact messages
// array the real ChatTranscript just committed with, then notifies the
// harness eligibility decider. This is the "first effective post-publish
// UI observation" — no new store, no separate timer, no production state.
const uiCommitHolder: {
  array: unknown;
  snapshot: SessionMessageSnapshot | null;
  onCommit: (() => void) | null;
  // Terminal witness: stamps (renderer clock) of the latest Surface commit
  // that rendered with running=false — the same `running` value this
  // Surface passes to ChatTranscript as isRunning. Updated only from the
  // useLayoutEffect below; never fabricated by timers or the sampler.
  lastIdleCommitWallMs: number | null;
  lastIdleCommitPerfMs: number | null;
  onTerminalUiCommit: (() => void) | null;
} = { array: null, snapshot: null, onCommit: null, lastIdleCommitWallMs: null, lastIdleCommitPerfMs: null, onTerminalUiCommit: null };

function Surface() {
  const sessionId = useAppStore((state) => state.activeSessionId);
  const messages = useAppStore((state) => state.messages);
  const running = useAppStore((state) => (sessionId ? state.runningSessions[sessionId] === true : false));
  useLayoutEffect(() => {
    if (!running) {
      uiCommitHolder.lastIdleCommitWallMs = Date.now();
      uiCommitHolder.lastIdleCommitPerfMs = performance.now();
      uiCommitHolder.onTerminalUiCommit?.();
    }
    if (uiCommitHolder.array !== messages) {
      uiCommitHolder.array = messages;
      uiCommitHolder.snapshot = getSessionMessageSnapshot(messages);
    }
    uiCommitHolder.onCommit?.();
  }, [messages, sessionId, running]);
  return (
    <div style={{ position: "relative", display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
      <ChatTranscript key={sessionId} sessionId={sessionId} messages={messages} isRunning={running} />
      {sessionId ? <SubagentDock sessionId={sessionId} /> : null}
      <textarea
        data-heavy-input-probe
        aria-label="heavy session input probe"
        style={{ height: 28, flex: "none" }}
      />
    </div>
  );
}

async function main() {
  const bridge = globalThis.heavyProducer;
  if (!bridge) throw new Error("heavyProducer bridge missing (preload not installed)");
  // Wait for main to inject the resolved config.
  let config = globalThis.__HEAVY_CONFIG__;
  while (!config) {
    await sleep(10);
    config = globalThis.__HEAVY_CONFIG__;
  }
  await i18n.init({ lng: "en", resources: { en: { translation: en } } });

  const originals = {
    getSession: api.getSession,
    listSessions: api.listSessions,
    pendingPlans: api.pendingPlans,
    listQueuedPrompts: api.listQueuedPrompts,
    composerCommands: api.composerCommands,
  };
  const errors: string[] = [];
  window.addEventListener("error", (event) => errors.push(String(event.error?.stack ?? event.message)));
  window.addEventListener("unhandledrejection", (event) => errors.push(String((event.reason as any)?.stack ?? event.reason)));

  const fixture = buildHeavyFixture(config);
  const fixtureStats = measureFixture(fixture, config);

  const initial = useAppStore.getState();
  const seedSettings: AppSettings = {
    theme: "system",
    defaultMode: "agent",
    enterToSend: true,
    onboardingDismissed: true,
    ...initial.settings,
    // Off so DOM-visible tracks store commits, not typewriter pacing
    // (same arm rationale as transcript-stream-pipeline). Recorded in JSON.
    smoothStreaming: false,
    thinkingDisplayMode: "detailed",
  };
  api.getSession = async () => ({ session: null });
  api.listSessions = async () => ({ sessions: [] });
  api.pendingPlans = async () => ({ plans: [], state: "inactive" });
  api.listQueuedPrompts = async () => ({ entries: [] });
  api.composerCommands = async () => ({ commands: [] });

  flushSync(() =>
    useAppStore.setState({
      providers: [],
      providerModels: {},
      sessions: [fixture.summary],
      activeSessionId: fixture.summary.id,
      messages: fixture.messages,
      page: "chat",
      runningSessions: { [fixture.summary.id]: true },
      isRunning: true,
      retainedTranscripts: {},
      sessionCompactions: {},
      sessionHistory: {},
      subagentHistory: fixture.subagentHistory,
      pendingPlans: {},
      pendingAsks: {},
      pendingPermissions: {},
      settings: seedSettings,
      notifications: [],
      workspace: undefined,
      selectingSessionId: undefined,
    } as any),
  );

  const host = document.createElement("div");
  host.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column";
  document.body.append(host);
  const root = createRoot(host, { onUncaughtError: (error) => errors.push(String(error)) });
  flushSync(() =>
    root.render(
      <I18nextProvider i18n={i18n}>
        <Surface />
      </I18nextProvider>,
    ),
  );
  await frame();
  await frame();
  await frame();

  const records = new Map<number, Rec>();
  const receivedSeqs: number[] = [];
  let lastHandledSeq = 0;
  let lastStoreStampedSeq = 0;
  let handledCount = 0;
  let terminalHandled = false;
  let terminalRecRef: Rec | null = null;
  let terminalPerfMs: number | null = null;
  let streamStartPerfMs: number | null = null;
  let lastHeartbeatAt = 0;

  const frames: number[] = [];
  const longtasks: Array<{ startPerfMs: number; durationMs: number }> = [];
  const memorySamples: Array<{ perfMs: number; usedJSHeapSize: number | null }> = [];
  let sampling = true;
  let lastMemorySample = 0;
  // Live DOM-pending set owned by heavy-session-recorder-model.mjs
  // (createPendingIndex): a record enters once when its predicate is
  // registered and leaves once when stamped/deferred-out; the full
  // `records` map above remains the evidence store. Deferred/unknown
  // records stay pending by design — never dropped.
  const pendingIndex = createPendingIndex<Rec>();
  // Non-exempt records not yet store-stamped (drain-settle gate without
  // re-scanning all history per poll): +1 at registration for kinds that
  // must be stamped, -1 when the subscriber first stamps the seq.
  let unstampedCount = 0;
  const STORE_SETTLE_EXEMPT = new Set(["turn-start", "turn-end", "terminal"]);

  try {
    const observer = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) longtasks.push({ startPerfMs: entry.startTime, durationMs: entry.duration });
    });
    observer.observe({ entryTypes: ["longtask"] });
  } catch {
    longtasks.push({ startPerfMs: -1, durationMs: -1 }); // marker: unsupported
  }

  function sampleMemory(now: number) {
    if (now - lastMemorySample < 1000) return;
    lastMemorySample = now;
    const memory = (performance as any).memory as { usedJSHeapSize?: number } | undefined;
    memorySamples.push({ perfMs: Math.round(now), usedJSHeapSize: memory?.usedJSHeapSize ?? null });
  }

  // Kinds whose predicates must appear in seq order on their row (append-only
// assistant text and its completing message_end, which carries the
// segment's last token). Task snapshots supersede in place and are exempt.
const rec_isOrderedKind = (rec: Rec) => rec.kind === "delta" || rec.kind === "message-end";

function samplePendingOnce(now: number) {
    if (pendingIndex.rowCount() === 0) return;
    const wall = Date.now();
    // Touch only LIVE pending records (completed ones already left the
    // index and are never re-scanned, however long the run). Per row,
    // seq-ordered predicates: a stamped record leaves the index; the
    // first missing ORDERED predicate (append-only delta/text kinds)
    // stops the scan for that row this frame — later predicates cannot
    // be present yet — bounding work to stamped + leading-missing per
    // row instead of re-scanning a whole segment body. Snapshot rows
    // keep scanning past a miss so a later superseding predicate can
    // still stamp. No row id is special-cased: in rotation mode each
    // main segment is an ordinary bounded row.
    const rowText = new Map<string, string | null>();
    const stoppedRows = new Set<string>();
    pendingIndex.removeIf((rec, rowId) => {
      if (stoppedRows.has(rowId)) return false;
      if (!rowText.has(rowId)) {
        const row = host.querySelector(`[data-message-id="${rowId}"]`);
        rowText.set(rowId, row ? (row.textContent ?? "") : null);
      }
      const text = rowText.get(rowId) ?? null;
      if (text === null) { stoppedRows.add(rowId); return false; } // unmounted this frame: whole row stays pending, no per-rec text work
      if (
        rec.expectText !== null &&
        (text.includes(rec.expectText) || rec.expectTextAny.some((alt) => text.includes(alt)))
      ) {
        rec.domWallMs = wall;
        rec.domPerfMs = now;
        return true; // stamped: leaves the pending index (record retained)
      }
      if (rec_isOrderedKind(rec) && rec.expectText !== null) stoppedRows.add(rowId);
      return false;
    });
  }
  function sampler() {
    if (!sampling) return;
    const now = performance.now();
    frames.push(now);
    sampleMemory(now);
    samplePendingOnce(now);
    requestAnimationFrame(sampler);
  }
  requestAnimationFrame(sampler);

  // Bind a record's eligibility source fields to a specific registered
  // snapshot (existing production owner/generation machinery). Called only
  // for (a) the current messages snapshot AFTER handleAgentEvent returned
  // successfully, or (b) a post-completion store write in the subscriber.
  function captureEligibilitySource(rec: Rec, snapshot: SessionMessageSnapshot) {
    rec.storeGeneration = snapshot.generation;
    rec.storeOwner = snapshot.owner;
    rec.storeSourcePos = snapshot.positions.get(rec.rowId) ?? null;
  }

  // Store-commit stamps: every seq handled up to a messages-identity change
  // became store-visible at that commit (frame batcher may coalesce several).
  useAppStore.subscribe((state, previous) => {
    if (state.messages === previous.messages) return;
    const wall = Date.now();
    const perf = performance.now();
    // Registered snapshot of THIS published array (existing production
    // owner/generation machinery): generation + positions for the event
    // capture below. peek first (registered arrays are the norm); get
    // builds+registers once for a plain array (fixture seed).
    const published = peekSessionMessageSnapshot(state.messages) ?? getSessionMessageSnapshot(state.messages);
    for (let seq = lastStoreStampedSeq + 1; seq <= lastHandledSeq; seq += 1) {
      const rec = records.get(seq);
      if (rec && rec.storeWallMs === null) {
        rec.storeWallMs = wall;
        rec.storePerfMs = perf;
        if (!STORE_SETTLE_EXEMPT.has(rec.kind)) unstampedCount -= 1;
      }
      // Eligibility generation capture is NOT bound to this first identity
      // change: if this seq's handler is still running, this write may be
      // an early metadata set before the event's own data lands (capture
      // then would bind the previous generation). Only seqs whose handler
      // already succeeded get captured here — this write is then the
      // post-completion write proving their (possibly frame-batched) data
      // landed. Synchronous handlers capture in bridge.onEvent instead.
      if (rec && rec.handlerSucceeded && rec.storeGeneration === null && published) {
        captureEligibilitySource(rec, published);
      }
    }
    if (lastHandledSeq > lastStoreStampedSeq) lastStoreStampedSeq = lastHandledSeq;
  });

  // ---- Strict first-post-publish visibility eligibility (rotation only)
  // Invoked from Surface's useLayoutEffect after the real UI commits a
  // messages array. For each still-undecided pending record this is its
  // FIRST effective post-publish observation: decide exposed vs
  // not-exposed-history-window exactly once, with structured evidence.
  // Never revised afterwards (a mounted-but-stale row stays missing even
  // if later scrolled out). Exempt records leave the pending DOM queue
  // (records retained in full); all other decided records stay pending
  // for normal DOM-text matching. Default mode: no decisions at all.
  const rotationEnabled = ((config as any)?.mainMessageDeltas ?? 0) > 0;
  const visibilityStats = { decided: 0, notExposed: 0, exposed: 0, unknown: 0 };
  function decideVisibilityAtUiCommit() {
    if (!rotationEnabled || pendingIndex.rowCount() === 0) return;
    const uiSnap = uiCommitHolder.snapshot;
    if (!uiSnap) return;
    let frontier: number | null = null;
    let mountedCount = 0;
    const frontierOf = () => {
      if (frontier !== null) return frontier;
      const mountedEls = host.querySelectorAll(".message-row[data-message-id]");
      mountedCount = mountedEls.length;
      let min = Number.POSITIVE_INFINITY;
      for (const el of mountedEls) {
        const pos = uiSnap.positions.get(el.getAttribute("data-message-id") ?? "");
        if (pos !== undefined && pos < min) min = pos;
      }
      frontier = Number.isFinite(min) ? min : null;
      return frontier;
    };
    const wall = Date.now();
    const perf = performance.now();
    const rowMountedCache = new Map<string, boolean>();
    // Touch only LIVE pending records (completed ones already left the
    // index and are never re-decided, however long the run — no
    // full-history rescan per UI commit). Decisions happen exactly once
    // (visibilityDecided); deferred records (no capture, stale UI
    // generation, different owner) stay pending untouched for the next
    // effective commit; exposed/unknown stay pending for DOM-text
    // matching; only not-exposed-history-window leaves the index
    // (record retained in full as evidence).
    pendingIndex.removeIf((rec, rowId) => {
      if (rec.visibilityDecided) return false;
      // NOT an effective post-publish observation yet: the post-handler
      // eligibility capture has not landed (frame-batched delta), or the
      // UI has only committed a generation older than the completion
      // snapshot (e.g. an early in-handler metadata write), or the UI
      // source is a different owner lineage. Defer WITHOUT deciding — a
      // later UI commit at/after the completion generation is the first
      // effective one. Never-exempt remains the default outcome.
      if (rec.storeGeneration === null || rec.storeSourcePos === null || rec.storeOwner === null) return false;
      if (uiSnap.generation < rec.storeGeneration || rec.storeOwner !== uiSnap.owner) return false;
      if (!rowMountedCache.has(rowId)) {
        rowMountedCache.set(rowId, host.querySelector(`[data-message-id="${rowId}"]`) !== null);
      }
      const rowMounted = rowMountedCache.get(rowId)!;
      const sourcePos = uiSnap.positions.get(rowId) ?? null;
      const f = frontierOf();
      rec.visibilityDecided = true;
      visibilityStats.decided += 1;
      const ownerMatches = rec.storeOwner !== null && rec.storeOwner === uiSnap.owner;
      let outcome = "exposed";
      let reason: string;
      if (rowMounted) {
        reason = "mounted-at-first-ui-commit";
      } else if (sourcePos === null) {
        outcome = "unknown"; reason = "absent-from-ui-source";
      } else if (rec.storeSourcePos !== sourcePos) {
        outcome = "unknown"; reason = "source-position-changed-since-store";
      } else if (f === null || !(sourcePos < f)) {
        reason = "in-window-absent-at-first-ui-commit";
      } else {
        outcome = "not-exposed-history-window";
        reason = "outside-window-at-first-ui-commit";
      }
      rec.visibilityEvidence = {
        schema: "history-window-evidence/v1",
        capturedPostHandler: true,
        handlerSucceeded: rec.handlerSucceeded === true,
        outcome,
        reason,
        storeGeneration: rec.storeGeneration,
        uiGeneration: uiSnap.generation,
        ownerMatches,
        decidedWallMs: wall,
        decidedPerfMs: Math.round(perf * 100) / 100,
        sourcePos,
        storeSourcePos: rec.storeSourcePos,
        frontier: f,
        mountedCount,
        rowMounted,
      };
      if (outcome === "not-exposed-history-window") {
        visibilityStats.notExposed += 1;
        return true; // leaves the pending index; record retained as evidence
      }
      if (outcome === "unknown") visibilityStats.unknown += 1; else visibilityStats.exposed += 1;
      return false; // decided records stay pending for DOM-text matching
    });
  }
  uiCommitHolder.onCommit = decideVisibilityAtUiCommit;
  // Terminal UI witness: the Surface useLayoutEffect stamps every commit
  // rendered with running=false (same state passed to ChatTranscript as
  // isRunning). On the FIRST such commit at/after the terminal record's
  // store-phase observation, stamp terminalUiEvidence once. Commits before
  // that store phase (e.g. initial mount idle, or pre-terminal frames)
  // never count: the store stamp must exist first and the commit must be
  // at/after it. No evidence is ever synthesized by timers/sampler/finalize.
  uiCommitHolder.onTerminalUiCommit = () => {
    const termRec = terminalRecRef;
    if (!termRec || termRec.terminalUiEvidence !== null) return;
    if (termRec.terminalStoreWallMs === null) return;
    const committedWallMs = uiCommitHolder.lastIdleCommitWallMs;
    if (committedWallMs === null || committedWallMs < termRec.terminalStoreWallMs) return;
    termRec.terminalUiEvidence = {
      schema: "terminal-ui-evidence/v1",
      isRunning: false,
      handlerSucceeded: termRec.handlerSucceeded === true,
      handlerWallMs: termRec.handlerWallMs,
      storeWallMs: termRec.terminalStoreWallMs,
      committedWallMs,
      committedPerfMs: uiCommitHolder.lastIdleCommitPerfMs !== null ? Math.round(uiCommitHolder.lastIdleCommitPerfMs * 100) / 100 : null,
    };
  };

  function heartbeat(force = false) {
    const now = performance.now();
    if (!force && now - lastHeartbeatAt < 500) return;
    lastHeartbeatAt = now;
    bridge!.ack({
      type: "heartbeat",
      handledSeq: lastHandledSeq,
      receivedCount: receivedSeqs.length,
      terminalHandled,
      wallMs: Date.now(),
      perfMs: now,
    });
  }

  bridge.onEvent((payload: any) => {
    const handlerWallMs = Date.now();
    const handlerPerfMs = performance.now();
    if (streamStartPerfMs === null) streamStartPerfMs = handlerPerfMs;
    const rec: Rec = {
      seq: payload.seq,
      kind: payload.kind,
      token: payload.token,
      rowId: payload.rowId,
      entityId: payload.entityId ?? payload.rowId,
      expectText: payload.expectText ?? null,
      expectTextAny: Array.isArray(payload.expectTextAny) ? payload.expectTextAny : [],
      emittedWallMs: payload.emittedWallMs,
      handlerWallMs,
      handlerPerfMs,
      handlerDurationMs: 0,
      handlerEndWallMs: null,
      handlerEndPerfMs: null,
      storeWallMs: null,
      storePerfMs: null,
      domWallMs: null,
      domPerfMs: null,
      supersededBySeq: null,
      supersededDomWallMs: null,
      storeGeneration: null,
      storeOwner: null,
      storeSourcePos: null,
      handlerSucceeded: false,
      visibilityDecided: false,
      visibilityEvidence: null,
      terminalUiEvidence: null,
      terminalStoreWallMs: null,
    };
    records.set(rec.seq, rec);
    receivedSeqs.push(rec.seq);
    if (!STORE_SETTLE_EXEMPT.has(rec.kind)) unstampedCount += 1;
    if (rec.expectText !== null) pendingIndex.add(rec);
    // Transport order guard: seqs must arrive in production order.
    const expectedSeq = lastHandledSeq + 1;
    if (payload.seq !== expectedSeq) {
      errors.push(`out-of-order seq: got ${payload.seq}, expected ${expectedSeq}`);
    }
    lastHandledSeq = payload.seq;
    const messagesBeforeHandler = useAppStore.getState().messages;
    try {
      const envelope = { ...payload.envelope, ts: payload.emittedWallMs };
      useAppStore.getState().handleAgentEvent(envelope);
      rec.handlerSucceeded = true;
    } catch (error) {
      errors.push(`handler seq ${payload.seq}: ${String((error as any)?.stack ?? error)}`);
    }
    // Post-handler eligibility capture: only on success, and only when the
    // handler synchronously landed a messages write — bind to the CURRENT
    // snapshot after return (all in-handler writes incl. any early
    // metadata set are already superseded by the event's data write). If
    // messages identity is unchanged the event's data is frame-batched and
    // has not landed yet: leave the capture null; the store subscriber
    // binds it at the post-completion write that proves landing. Handler
    // exceptions never capture (conservative unknown).
    if (rec.handlerSucceeded) {
      const messagesAfterHandler = useAppStore.getState().messages;
      if (messagesAfterHandler !== messagesBeforeHandler) {
        captureEligibilitySource(
          rec,
          peekSessionMessageSnapshot(messagesAfterHandler) ?? getSessionMessageSnapshot(messagesAfterHandler),
        );
      }
    }
    rec.handlerEndWallMs = Date.now();
    rec.handlerEndPerfMs = performance.now();
    rec.handlerDurationMs = rec.handlerEndPerfMs - handlerPerfMs;
    handledCount += 1;
    if (payload.kind === "terminal") {
      terminalHandled = true;
      terminalPerfMs = performance.now();
      terminalRecRef = rec;
      // Store phase (post-handler observation): the production handler has
      // returned; record when the store's running state for this session
      // is observably false. Same renderer wall clock as the commit
      // witness. If still true here, the stamp stays null (NOTMEASURED
      // unless a later idle commit plus this phase both prove it — the
      // witness requires the store phase first, so no evidence then).
      if (rec.handlerSucceeded && useAppStore.getState().runningSessions[fixture.summary.id] !== true) {
        rec.terminalStoreWallMs = Date.now();
      }
    }
    if (handledCount % 25 === 0) heartbeat();
  });

  async function finalize(expected: any) {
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
    const deadline = Date.now() + config!.drainTimeoutMs;
    let drainedAtWallMs: number | null = null;
    while (Date.now() < deadline) {
      // Store-settled = every transcript-shaping seq has a store stamp.
      // turn-start/turn-end (rotation boundaries) never change messages
      // identity, so they can never be stamped by the subscriber; requiring
      // lastStoreStampedSeq >= events would time out on a trailing turn_end
      // forever. Exempting only those kinds keeps the delta/message stamp
      // requirement intact (frame-batcher flush included).
      // O(1) settle gate: unstampedCount tracks exactly the non-exempt
      // records awaiting a store stamp (+1 at registration, -1 at first
      // subscriber stamp) — no full-history scan per drain poll.
      const storeSettled = unstampedCount === 0;
      if (terminalHandled && handledCount >= expected.events + 1 && storeSettled) {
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
      const catchUpRowId: string = lastSegment?.id ?? config!.tailId;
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
    samplePendingOnce(performance.now());
    finalizePhases.domCatchUpEndWallMs = Date.now();
    // Diagnostic only (never feeds the gate): for each still-pending DOM
    // predicate, snapshot whether its row is mounted at finalize and what
    // text it actually shows. This distinguishes "row never mounted"
    // (virtualized away — genuinely unprovable) from "mounted but rendered
    // figures differ from the snapshot predicate" (association defect).
    const pendingDomDiagnostics = pendingIndex.rows().slice(0, 20).map(({ rowId, pending }) => {
      const row = host.querySelector(`[data-message-id="${rowId}"]`);
      return {
        rowId,
        rowPresentAtFinalize: row !== null,
        pendingSeqs: pending.map((r) => r.seq),
        expectTexts: pending.map((r) => r.expectText),
        rowTextSample: row ? (row.textContent ?? "").replace(/\s+/g, " ").slice(0, 300) : null,
      };
    });
    sampling = false;

    // Finalize-time reduction over the existing in-memory records: one
    // attribution pass (supersession + per-event rows + stage summaries)
    // owned by heavy-session-recorder-model.mjs. No second sampler/state;
    // coverage and gate bases are unchanged — superseded effective values
    // remain conservative UPPER BOUNDS (see stages.notes in the result).
    const recorderSummary = summarizeHeavySessionRecords([...records.values()], expected.wallOffsetMs ?? 0);
    finalizePhases.reductionEndWallMs = Date.now();
    const frameGaps = frames.slice(1).map((t, i) => t - frames[i]!);

    // Final-state checks (correctness, separate from performance stats).
    const failures: string[] = [];
    const state = useAppStore.getState();
    const tailRow = (state.messages as any[]).find((m) => m.id === config!.tailId);
    const tailContent: string = typeof tailRow?.content === "string" ? tailRow.content : "";
    const tailHash = fnv1a(tailContent);
    // Global tail hash/length describe the fixture tail row. In rotation
    // mode that row is segment 1 only, while producer tailHash/tailLength
    // accumulate ALL segments — the gate there is the per-segment ledger
    // below (which includes segment 1). Default mode keeps the legacy gate.
    if (!expected.rotation?.enabled) {
      if (tailHash !== expected.tailHash) failures.push(`tail hash mismatch: store ${tailHash} != producer ${expected.tailHash}`);
      if (tailContent.length !== expected.tailLength) failures.push(`tail length mismatch: store ${tailContent.length} != producer ${expected.tailLength}`);
    }

    // Every main-message segment (rotation mode: fixture tail + generated
    // segments; default mode: exactly the tail, duplicating the global
    // checks above as a per-segment record) verified against store state:
    // full content hash + length, completion status, usage and store
    // order. Segments complete in generation order; store array order
    // must match (historical rows may precede them, Task/child rows may
    // interleave — only relative segment order is asserted).
    const mainMessageChecks: Array<{
      id: string; turnId: string; generation: number; ok: boolean; problems: string[];
      storeHash: number | null; storeLength: number | null; storeStatus: string | null; storeIndex: number | null;
    }> = [];
    {
      let previousIndex = -1;
      for (const seg of expected.mainMessages ?? []) {
        const problems: string[] = [];
        const index = (state.messages as any[]).findIndex((m) => m.id === seg.id);
        const row = index >= 0 ? (state.messages as any[])[index] : null;
        const content: string = typeof row?.content === "string" ? row.content : "";
        const storeHash = row ? fnv1a(content) : null;
        if (!row) problems.push("segment row missing in store");
        if (row && storeHash !== seg.hash) problems.push(`content hash mismatch: store ${storeHash} != producer ${seg.hash}`);
        if (row && content.length !== seg.bytes) problems.push(`content length mismatch: store ${content.length} != producer ${seg.bytes}`);
        if (row && seg.completed && row.status !== "complete") problems.push(`status mismatch: store=${String(row.status)} != complete`);
        if (row && seg.usage) {
          const usage = row.usage ?? null;
          if (
            !usage ||
            usage.inputTokens !== seg.usage.inputTokens ||
            usage.outputTokens !== seg.usage.outputTokens ||
            usage.totalTokens !== seg.usage.totalTokens
          ) {
            problems.push(`usage mismatch: store=${JSON.stringify(usage)} != producer=${JSON.stringify(seg.usage)}`);
          }
        }
        if (index >= 0 && index <= previousIndex) problems.push(`store order violation: index ${index} <= previous segment index ${previousIndex}`);
        if (index >= 0) previousIndex = index;
        const ok = problems.length === 0;
        mainMessageChecks.push({
          id: seg.id, turnId: seg.turnId, generation: seg.generation, ok, problems,
          storeHash, storeLength: row ? content.length : null, storeStatus: row?.status ?? null, storeIndex: index >= 0 ? index : null,
        });
        if (!ok) failures.push(`main-message generation=${seg.generation} id=${seg.id}: ${problems.join("; ")}`);
      }
    }
    const rotationLedger: any = expected.rotation ?? { enabled: false };
    if (rotationLedger.enabled) {
      // Rotation completeness: every boundary the producer completed must
      // be a verified complete segment, and the ledger generation must
      // equal the number of segments actually checked.
      const completedCount = (expected.mainMessages ?? []).filter((seg: any) => seg.completed).length;
      if (completedCount !== rotationLedger.boundaries) {
        failures.push(`rotation boundary count mismatch: completed segments=${completedCount} != ledger boundaries=${rotationLedger.boundaries}`);
      }
      if ((expected.mainMessages ?? []).length !== rotationLedger.generation) {
        failures.push(`rotation generation mismatch: segments=${(expected.mainMessages ?? []).length} != ledger generation=${rotationLedger.generation}`);
      }
      const tailSeg = (expected.mainMessages ?? [])[(expected.mainMessages ?? []).length - 1];
      if (!tailSeg?.completed) failures.push("rotation final segment not completed at drain (beginFinish boundary lost)");
    }

    let missingSeqs: number[] = [];
    {
      const seen = new Set(receivedSeqs);
      for (let seq = 1; seq <= expected.events; seq += 1) if (!seen.has(seq)) missingSeqs.push(seq);
      if (missingSeqs.length > 30) missingSeqs = missingSeqs.slice(0, 30);
    }

    // Every snapshot actually generated this run (historical AND hs-task
    // calls created by this run), final value per call, verified against
    // public store state toolResult.details {turns, toolCalls}. The producer
    // intent values come from the recorded wire generation, not from
    // re-running store logic.
    const snapshotChecks: Record<
      string,
      { expectedTurns: number; storeTurns: number | null; expectedToolCalls: number | null; storeToolCalls: number | null; ok: boolean }
    > = {};
    for (const [callId, snap] of Object.entries(expected.snapshots ?? {}) as Array<
      [string, { turns: number; toolCalls?: number | null }]
    >) {
      const row = (state.messages as any[]).find((m) => m.id === callId);
      const details = row?.toolResult?.details ?? null;
      const storeTurns = details?.turns ?? null;
      const storeToolCalls = details?.toolCalls ?? null;
      const expectedToolCalls = snap.toolCalls ?? null;
      const ok = storeTurns === snap.turns && (expectedToolCalls === null || storeToolCalls === expectedToolCalls);
      snapshotChecks[callId] = {
        expectedTurns: snap.turns,
        storeTurns,
        expectedToolCalls,
        storeToolCalls,
        ok,
      };
      if (!ok) {
        failures.push(
          `snapshot mismatch for ${callId}: store turns=${storeTurns} toolCalls=${storeToolCalls} != producer turns=${snap.turns} toolCalls=${expectedToolCalls}`,
        );
      }
    }

    // Every child-end actually generated this run, verified against public
    // store state: row exists by childId, content equals recorded wire
    // content, usage equals recorded wire usage, parentToolCallId and status.
    const childChecks: Array<{ seq: number; childId: string; ok: boolean; problems: string[] }> = [];
    for (const child of expected.childEnds ?? []) {
      const problems: string[] = [];
      const row = (state.messages as any[]).find((m) => m.id === child.childId);
      if (!row) {
        problems.push("child-end row missing in store");
      } else {
        if (row.content !== child.content) {
          problems.push(
            `content mismatch: store length=${typeof row.content === "string" ? row.content.length : typeof row.content} != producer length=${child.content.length}`,
          );
        }
        const usage = row.usage ?? null;
        if (
          !usage ||
          usage.inputTokens !== child.usage.inputTokens ||
          usage.outputTokens !== child.usage.outputTokens ||
          usage.totalTokens !== child.usage.totalTokens
        ) {
          problems.push(
            `usage mismatch: store=${JSON.stringify(usage)} != producer=${JSON.stringify(child.usage)}`,
          );
        }
        if (row.parentToolCallId !== child.parentCallId) {
          problems.push(`parent mismatch: store=${String(row.parentToolCallId)} != producer=${child.parentCallId}`);
        }
        if (row.status !== "complete") problems.push(`status mismatch: store=${String(row.status)} != complete`);
      }
      const ok = problems.length === 0;
      childChecks.push({ seq: child.seq, childId: child.childId, ok, problems });
      if (!ok) failures.push(`child-end seq=${child.seq} id=${child.childId}: ${problems.join("; ")}`);
    }

    const lastTaskChecks: any = null;
    let lastTaskDom: any = null;
    if (expected.lastTask) {
      const rowEl = host.querySelector(`[data-message-id="${expected.lastTask.callId}"]`);
      const rect = rowEl?.getBoundingClientRect();
      // Chain-level display contract (producer reference model): the card's
      // title is the chain's earliest description (fixture chainTitle), and
      // Turns shows the chain sum (chainTurns at finalize). The segment's own
      // description may also be rendered on the card body, so either
      // fixture-known string satisfies visibility — the check itself (mounted
      // + a known title/description visible) is retained, not weakened.
      const rowText = rowEl?.textContent ?? "";
      const displayTurns = expected.lastTask.chainTurns ?? expected.lastTask.turns;
      lastTaskDom = {
        callId: expected.lastTask.callId,
        mounted: Boolean(rowEl),
        descriptionVisible: Boolean(
          rowText.includes(expected.lastTask.description) ||
            (expected.lastTask.chainTitle ? rowText.includes(expected.lastTask.chainTitle) : false),
        ),
        turnsDomVisible:
          displayTurns === null || displayTurns === undefined
            ? null
            : rowText.includes(`Turns ${new Intl.NumberFormat("en-US").format(displayTurns)}`),
        rect: rect ? { top: rect.top, bottom: rect.bottom, height: rect.height } : null,
        inViewport: rect ? rect.bottom > 0 && rect.top < window.innerHeight && rect.height > 0 : false,
      };
      if (!lastTaskDom.mounted || !lastTaskDom.descriptionVisible) {
        failures.push(`last task card not visibly mounted with its description: ${JSON.stringify(lastTaskDom)}`);
      }
    }
    void lastTaskChecks;

    // Final DOM presence derives from the last segment in the ledger
    // (default mode: the fixture tail — identical legacy fields).
    const finalSegment = Array.isArray(expected.mainMessages) && expected.mainMessages.length > 0
      ? expected.mainMessages[expected.mainMessages.length - 1]
      : null;
    const finalRowId: string = finalSegment?.id ?? config!.tailId;
    const finalToken: string | null = finalSegment ? (finalSegment.lastToken ?? null) : (expected.lastDeltaToken ?? null);
    const tailEl = host.querySelector(`[data-message-id="${finalRowId}"]`);
    const tailRect = tailEl?.getBoundingClientRect();
    const tailDomText = tailEl?.textContent ?? "";
    const tailDom = {
      mounted: Boolean(tailEl),
      lastTokenVisible: finalToken ? tailDomText.includes(finalToken) : null,
      domTextLength: tailDomText.length,
      domTextTail: tailDomText.slice(-80),
      domTextHead: tailDomText.slice(0, 80),
      domCatchUpWaitMs: domCatchUpMs,
      rect: tailRect ? { top: tailRect.top, bottom: tailRect.bottom, height: tailRect.height } : null,
      inViewport: tailRect ? tailRect.bottom > 0 && tailRect.top < window.innerHeight && tailRect.height > 0 : false,
    };
    if (finalToken && !tailDom.lastTokenVisible) failures.push(`last delta token (${finalToken}) not in final segment DOM (${finalRowId}) at finalize`);

    // Fixed-pool cache-growth evidence (target mode only): read the
    // EXISTING public subagent-history store entries (tabKey -> messages)
    // the fixture seeded and production ingest grows. Report per-touched-
    // scope entry counts and the maximum over cached scopes. No new
    // counters/state and no fabricated counts: a missing entry reports
    // null. Default mode reports enabled:false.
    const targetPoolLedger: any = expected.targetPool ?? null;
    let targetCacheGrowth: any = { enabled: false };
    if (targetPoolLedger?.enabled) {
      const bucket: Record<string, any> = (state as any).subagentHistory?.[config!.sessionId] ?? {};
      const perScope: Record<string, { messages: number | null; context: number | null }> = {};
      for (const root of targetPoolLedger.scopeIds ?? []) {
        const entry = bucket[root] ?? null;
        perScope[root] = entry
          ? { messages: Array.isArray(entry.messages) ? entry.messages.length : null, context: Array.isArray(entry.context) ? entry.context.length : null }
          : { messages: null, context: null };
      }
      const cached = new Set<string>(targetPoolLedger.cachedScopeIds ?? []);
      const entryCount = (root: string) => {
        const entry = bucket[root] ?? null;
        return entry && Array.isArray(entry.messages) ? entry.messages.length : null;
      };
      const cachedCounts = (targetPoolLedger.cachedScopeIds ?? [])
        .map(entryCount)
        .filter((n: number | null): n is number => typeof n === "number");
      const touchedCounts = (targetPoolLedger.touchedScopeIds ?? [])
        .map(entryCount)
        .filter((n: number | null): n is number => typeof n === "number");
      targetCacheGrowth = {
        enabled: true,
        requested: targetPoolLedger.requested,
        scopeIds: targetPoolLedger.scopeIds ?? [],
        cachedScopeIds: targetPoolLedger.cachedScopeIds ?? [],
        touchedScopeIds: targetPoolLedger.touchedScopeIds ?? [],
        cacheHitRatio: targetPoolLedger.cacheHitRatio ?? null,
        totalTouches: targetPoolLedger.totalTouches ?? 0,
        perScope,
        maxCachedHistoryEntries: cachedCounts.length ? Math.max(...cachedCounts) : null,
        maxTouchedHistoryEntries: touchedCounts.length ? Math.max(...touchedCounts) : null,
        note: "renderer-only cache-growth pressure on legacy fixture scopes; NOT real Runtime concurrency; fixture segment states unchanged (seg0/1 completed, seg2 running)",
      };
      const scopeSet = new Set<string>(targetPoolLedger.scopeIds ?? []);
      for (const root of targetPoolLedger.touchedScopeIds ?? []) {
        if (!scopeSet.has(root)) failures.push(`target pool touch escaped scopeIds: ${root}`);
      }
      void cached;
    }

    // Observed Turns figures (snapshot predicates actually stamped this
    // run): report the real maximum reached; never claim a >1000 crossing
    // the fixture arithmetic cannot produce (see producer-model tests).
    let maxTurnsObserved: number | null = null;
    let turnsOver1000 = 0;
    for (const rec of records.values()) {
      if (rec.kind !== "task-snapshot" || !rec.expectText) continue;
      const n = Number(rec.expectText.replace(/^Turns /, "").replaceAll(",", ""));
      if (!Number.isFinite(n)) continue;
      if (maxTurnsObserved === null || n > maxTurnsObserved) maxTurnsObserved = n;
      if (n >= 1000) turnsOver1000 += 1;
    }

    const dockPresent = Boolean(host.querySelector(".subagent-dock"));
    if (dockPresent) failures.push("subagent dock still present after terminal agent_end");

    if (missingSeqs.length > 0) failures.push(`missing seqs (first ${missingSeqs.length}): ${missingSeqs.join(",")}`);
    if (!terminalHandled) failures.push("terminal agent_end never handled");
    if (drainedAtWallMs === null) failures.push("drain timeout: store did not stamp all events within drainTimeoutMs");
    if (errors.length > 0) failures.push(`renderer errors: ${errors.slice(0, 5).join(" | ")}`);

    const counters: Record<string, { calls: number; rows: number; ms: number }> = {};
    finalizePhases.checksEndWallMs = Date.now();
    for (const [name, value] of Object.entries(globalThis.__workloadCounters ?? {})) {
      counters[name] = { calls: value.calls, rows: value.rows, ms: Math.round(value.ms * 10) / 10 };
    }

    finalizePhases.ackReadyWallMs = Date.now();
    const memorySummary = summarizeMemorySamples(memorySamples);
    return {
      ok: failures.length === 0,
      failures,
      drainedAtWallMs,
      drained: drainedAtWallMs !== null,
      receivedCount: receivedSeqs.length,
      handledCount,
      lastHandledSeq,
      lastStoreStampedSeq,
      terminalHandled,
      terminalPerfMs,
      streamStartPerfMs,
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
      frames: { count: frames.length, gapMs: stats(frameGaps) },
      longtasks: {
        supported: !(longtasks.length === 1 && longtasks[0]!.startPerfMs === -1),
        count: longtasks.filter((t) => t.startPerfMs >= 0).length,
        maxDurationMs: longtasks.reduce((max, t) => Math.max(max, t.durationMs), 0),
        over50ms: longtasks.filter((t) => t.durationMs > 50).length,
      },
      terminalUi: recorderSummary.terminalUi,
      finalizePhases,
      memorySummary,
      memorySamples,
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

  bridge.onControl((control: any) => {
    if (control.type === "calibration") {
      bridge!.ack({
        type: "calibration",
        pingId: control.pingId,
        mainWallMs: control.mainWallMs,
        rendererWallMs: Date.now(),
        rendererPerfMs: Math.round(performance.now() * 100) / 100,
      });
    } else if (control.type === "input-probe") {
      const el = host.querySelector<HTMLTextAreaElement>("[data-heavy-input-probe]");
      const startedWall = Date.now();
      const startedPerf = performance.now();
      if (el) {
        el.focus();
        el.value = `probe-${control.probeId}`;
        el.dispatchEvent(new Event("input", { bubbles: true }));
      }
      const syncMs = performance.now() - startedPerf;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          bridge!.ack({
            type: "input-probe",
            probeId: control.probeId,
            startedWallMs: startedWall,
            syncDispatchMs: Math.round(syncMs * 100) / 100,
            toSecondRafMs: Math.round((performance.now() - startedPerf) * 10) / 10,
            wallMs: Date.now(),
          });
        });
      });
    } else if (control.type === "finalize") {
      finalize(control.expected).then(
        (result) => bridge!.ack({ type: "final", result }),
        (error) => bridge!.ack({ type: "final", result: { ok: false, failures: [`finalize threw: ${String((error as any)?.stack ?? error)}`] } }),
      );
    }
  });

  // Cached-history baseline (one read, before the producer starts): for
  // each of the first `cachedTabs` fixture scopes (the seeded cached
  // entries), record messages/context entry counts from the EXISTING
  // public store entries. Paired with renderer.targetCacheGrowth at
  // finalize. Scalars only; no new cache, loop, or timer. Applies to new
  // runs only — old runs report null here (NOT MEASURED).
  const cachedHistoryBaseline = (() => {
    const bucket: Record<string, any> = (useAppStore.getState() as any).subagentHistory?.[fixture.summary.id] ?? {};
    const perScope: Record<string, { messages: number | null; context: number | null }> = {};
    for (const chain of fixture.chains.slice(0, config!.cachedTabs)) {
      const entry = bucket[chain.root] ?? null;
      perScope[chain.root] = {
        messages: entry && Array.isArray(entry.messages) ? entry.messages.length : null,
        context: entry && Array.isArray(entry.context) ? entry.context.length : null,
      };
    }
    const counts = Object.values(perScope);
    return {
      perScope,
      maxMessages: counts.reduce((m, s) => (s.messages !== null && (m === null || s.messages > m) ? s.messages : m), null as number | null),
      maxContext: counts.reduce((m, s) => (s.context !== null && (m === null || s.context > m) ? s.context : m), null as number | null),
      note: "initial entry counts read once at ready (before producer start); paired with renderer.targetCacheGrowth final counts. Old runs: NOT MEASURED (null).",
    };
  })();

  bridge.ack({
    type: "ready",
    sessionId: fixture.summary.id,
    tailId: fixture.tailId,
    fixtureStats,
    chains: fixture.chains,
    mountedRowsAtReady: host.querySelectorAll(".message-row").length,
    cachedHistoryBaseline,
    environment: {
      userAgent: navigator.userAgent,
      hardwareConcurrency: navigator.hardwareConcurrency,
      devicePixelRatio: window.devicePixelRatio,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    },
    perfOriginWallMs: Date.now() - performance.now(),
  });
}

main().catch((error) => {
  // Surface as a final ack so main can report a structured failure.
  try {
    globalThis.heavyProducer?.ack({
      type: "final",
      result: { ok: false, failures: [`renderer bootstrap threw: ${String((error as any)?.stack ?? error)}`] },
    });
  } catch {
    console.error("heavy-session bootstrap failed", error);
  }
});
