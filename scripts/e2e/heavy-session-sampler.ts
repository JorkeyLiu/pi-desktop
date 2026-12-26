/**
 * Heavy-session frame sampler: the rAF loop that stamps DOM-visible on
 * pending records (row-text predicate matching over the recorder-model
 * pending index), frame/longtask/heap sampling, and the finalize-time
 * pending-DOM diagnostics snapshot. Extracted verbatim from
 * `heavy-session-renderer.tsx`; sampling order and matching are unchanged.
 * rAF remains a DOM-visible/paint PROXY (see the entry-point header).
 */
import type { PendingIndex, Rec } from "./heavy-session-records";

export type FrameSampler = ReturnType<typeof createFrameSampler>;

export function createFrameSampler(host: HTMLElement, pendingIndex: PendingIndex) {
  const frames: number[] = [];
  const longtasks: Array<{ startPerfMs: number; durationMs: number }> = [];
  const memorySamples: Array<{ perfMs: number; usedJSHeapSize: number | null }> = [];
  let sampling = true;
  let lastMemorySample = 0;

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
  return {
    frames,
    longtasks,
    memorySamples,
    samplePendingOnce,
    stop: () => { sampling = false; },
  };
}

    // Diagnostic only (never feeds the gate): for each still-pending DOM
    // predicate, snapshot whether its row is mounted at finalize and what
    // text it actually shows. This distinguishes "row never mounted"
    // (virtualized away — genuinely unprovable) from "mounted but rendered
    // figures differ from the snapshot predicate" (association defect).
export function collectPendingDomDiagnostics(host: HTMLElement, pendingIndex: PendingIndex) {
  return pendingIndex.rows().slice(0, 20).map(({ rowId, pending }) => {
    const row = host.querySelector(`[data-message-id="${rowId}"]`);
    return {
      rowId,
      rowPresentAtFinalize: row !== null,
      pendingSeqs: pending.map((r) => r.seq),
      expectTexts: pending.map((r) => r.expectText),
      rowTextSample: row ? (row.textContent ?? "").replace(/\s+/g, " ").slice(0, 300) : null,
    };
  });
}
