/**
 * Heavy-session visibility eligibility: the strict first-post-publish
 * history-window decider (rotation mode) and the terminal UI witness,
 * both invoked from the Surface useLayoutEffect commit holder. Extracted
 * verbatim from `heavy-session-renderer.tsx` (only the holder/terminal-rec
 * access goes through injected deps); decision rules and evidence
 * schemas are unchanged.
 */
import type { PendingIndex, Rec } from "./heavy-session-records";
import type { HeavyConfig } from "./heavy-session-fixture";
import type { UiCommitHolder } from "./heavy-session-surface";

export function installVisibility(deps: {
  holder: UiCommitHolder;
  host: HTMLElement;
  pendingIndex: PendingIndex;
  config: HeavyConfig & { drainTimeoutMs: number };
  getTerminalRec: () => Rec | null;
}) {
  const { holder, host, pendingIndex, config } = deps;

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
    const uiSnap = holder.snapshot;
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
  holder.onCommit = decideVisibilityAtUiCommit;
  // Terminal UI witness: the Surface useLayoutEffect stamps every commit
  // rendered with running=false (same state passed to ChatTranscript as
  // isRunning). On the FIRST such commit at/after the terminal record's
  // store-phase observation, stamp terminalUiEvidence once. Commits before
  // that store phase (e.g. initial mount idle, or pre-terminal frames)
  // never count: the store stamp must exist first and the commit must be
  // at/after it. No evidence is ever synthesized by timers/sampler/finalize.
  holder.onTerminalUiCommit = () => {
    const termRec = deps.getTerminalRec();
    if (!termRec || termRec.terminalUiEvidence !== null) return;
    if (termRec.terminalStoreWallMs === null) return;
    const committedWallMs = holder.lastIdleCommitWallMs;
    if (committedWallMs === null || committedWallMs < termRec.terminalStoreWallMs) return;
    termRec.terminalUiEvidence = {
      schema: "terminal-ui-evidence/v1",
      isRunning: false,
      handlerSucceeded: termRec.handlerSucceeded === true,
      handlerWallMs: termRec.handlerWallMs,
      storeWallMs: termRec.terminalStoreWallMs,
      committedWallMs,
      committedPerfMs: holder.lastIdleCommitPerfMs !== null ? Math.round(holder.lastIdleCommitPerfMs * 100) / 100 : null,
    };
  };
  return { rotationEnabled, visibilityStats };
}
