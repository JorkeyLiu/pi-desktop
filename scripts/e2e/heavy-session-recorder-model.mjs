/**
 * Pure attribution + aggregation for the heavy-session renderer recorder.
 *
 * This module is the single owner of the finalize-time reduction over the
 * renderer's in-memory per-event records (the same objects the rAF sampler
 * and store subscriber stamp in `heavy-session-renderer.tsx`). It adds no
 * sampling loop and no second record state: the renderer keeps collecting
 * into its existing `records` map, then hands those records here once at
 * finalize. The reduction is pure (inputs are copied, never mutated) so it
 * is unit-testable without Electron.
 *
 * Live pending index (renderer hot paths): `createPendingIndex` is the
 * single owner of the renderer's not-yet-resolved DOM-pending set,
 * grouped by rowId. Records ENTER once (when their DOM predicate is
 * registered) and LEAVE once (stamped by the sampler, or removed by the
 * visibility decider's not-exposed outcome); the index itself never
 * retains completed records, so per-commit/per-frame work is bounded by
 * the pending set, never by total history. The renderer's `records`
 * map remains the full evidence store — every record is kept verbatim
 * for finalize; the index only holds live references into it.
 *
 * Two outputs, one attribution pass:
 *   - `events`: one reviewable row per seq — kind/category, row/entity
 *     identity, every stage clock (emitted / handler entry+exit / store /
 *     DOM, incl. the rAF proxy stamps), derived offset-corrected latencies,
 *     the DOM observation classification and, for superseded events, the
 *     proving later seq. A superseded event's effective latency is an
 *     UPPER BOUND only (the later same-entity observation proves the state
 *     was replaced no later than that stamp; it does not stamp when this
 *     seq itself became visible).
 *   - stage summaries per kind/category plus the legacy aggregate. The
 *     aggregate (`cardVisible`, retained name for backward compatibility)
 *     pools delta + task-start + task-snapshot across ALL rows/entities —
 *     it is NOT a per-card latency. Use `byKind`/`byCategory` and `events`
 *     for per-kind / per-entity attribution (e.g. separating delta text
 *     tokens from task snapshots, or a directly observed stamp from a
 *     superseded upper bound).
 *
 * Observation classes per event (EARLIEST valid evidence wins):
 *   - "direct":       eligible and its OWN raw stamp is the earliest valid
 *                     same-entity evidence (no strictly earlier later-seq
 *                     observation exists; ties keep direct).
 *   - "superseded":   a strictly earlier later-seq observation on the same
 *                     entity proves replacement (upper bound) — including
 *                     when this seq's literal predicate only reappeared
 *                     later (raw stamp retained, basis is the bound).
 *   - "missing":      eligible, never observed, no such proof (uncovered).
 *   - "not-eligible": no DOM predicate (e.g. terminal / child-end).
 *   - "not-exposed-history-window": eligible, never observed, and the
 *                     renderer's FIRST effective post-publish UI observation
 *                     (structured `visibilityEvidence`, schema
 *                     `history-window-evidence/v1`) proves its row was
 *                     already outside the mounted window at that commit:
 *                     UI consumed the store generation that published the
 *                     row (owner matched, uiGeneration >= storeGeneration),
 *                     UI source position == store-captured position (no
 *                     reorder), sourcePos strictly before that commit's
 *                     mounted frontier, row absent from the mounted set.
 *                     Eligibility is decided ONCE at that first commit and
 *                     never revised: a row mounted-but-text-missing then
 *                     stays missing forever, even if later scrolled out.
 *                     The legacy finalize-only `historyWindowExempt` stamp
 *                     is IGNORED here (pre-fix artifacts are not strict
 *                     exposure evidence). Store-side correctness is still
 *                     verified separately (per-segment checks).
 *
 * Coverage semantics are unchanged from the renderer implementation this
 * was extracted from: the card gate stays fail-closed on `missing`
 * (see `evaluateBudgets` in scripts/e2e-heavy-session.mjs), and DOM-visible
 * remains an rAF paint PROXY — paint is NOT MEASURED here.
 */

/**
 * Live pending-by-row index (see header). `add(rec)` registers a record
 * once; `removeIf(touch)` snapshots the live rows and calls
 * `touch(rec, row)` per pending record in seq order — return true to
 * remove that record from the index (it stays in the caller's records
 * map untouched). Each record enters and leaves at most once across all
 * touch passes EXCEPT records the touch defers (returns false): those
 * stay pending by design (unknown/required records are never dropped),
 * but completed/stamped records are never re-touched because touches
 * remove them. `rows()` returns a snapshot of `{rowId, pending}` for
 * read-only diagnostics. No timers, clocks, or sampling loops here.
 */
export function createPendingIndex() {
  const byRow = new Map();
  return {
    add(rec) {
      const list = byRow.get(rec.rowId) ?? [];
      list.push(rec);
      byRow.set(rec.rowId, list);
    },
    removeIf(touch) {
      let removed = 0;
      for (const [rowId, pending] of [...byRow.entries()]) {
        const remaining = pending.filter((rec) => {
          if (touch(rec, rowId)) {
            removed += 1;
            return false;
          }
          return true;
        });
        if (remaining.length === 0) byRow.delete(rowId);
        else if (remaining.length !== pending.length) byRow.set(rowId, remaining);
      }
      return removed;
    },
    rows() {
      return [...byRow.entries()].map(([rowId, pending]) => ({ rowId, pending }));
    },
    rowCount() {
      return byRow.size;
    },
    pendingCount() {
      let n = 0;
      for (const list of byRow.values()) n += list.length;
      return n;
    },
  };
}

export function percentileStats(values) {
  const clean = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (clean.length === 0) return { count: 0, p50Ms: null, p95Ms: null, p99Ms: null, maxMs: null };
  const at = (p) => clean[Math.min(clean.length - 1, Math.max(0, Math.ceil(clean.length * p) - 1))];
  const round = (v) => Math.round(v * 10) / 10;
  return {
    count: clean.length,
    minMs: round(clean[0]),
    p50Ms: round(at(0.5)),
    p95Ms: round(at(0.95)),
    p99Ms: round(at(0.99)),
    maxMs: round(clean[clean.length - 1]),
    meanMs: round(clean.reduce((sum, v) => sum + v, 0) / clean.length),
  };
}

const CATEGORY_BY_KIND = {
  delta: "delta-text",
  "task-snapshot": "task-snapshot",
  "task-start": "task-start",
  terminal: "terminal",
  "child-end": "child-end",
  "message-end": "main-message-end",
  "message-start": "main-message-start",
  "turn-start": "turn-start",
  "turn-end": "turn-end",
  "user-followup": "user-followup",
};

export function categoryForKind(kind) {
  return CATEGORY_BY_KIND[kind] ?? kind;
}

/**
 * Conservative supersession coverage (provable upper bounds only): an
 * eligible seq that was never individually observed in DOM is covered ONLY
 * if a later seq for the SAME entity was observed in DOM (entity = chain
 * root for task-snapshot: every card of a chain renders the same chain-sum
 * figure, so a sibling card's later observed state proves this chain's DOM
 * state had moved past this seq; entity = rowId for delta's tail row). The
 * later observation proves the entity's DOM state at that instant includes
 * (delta: append-only tail text) or has replaced (task-snapshot: newest
 * chain metrics) this seq's state, so this seq's DOM-visible time is
 * bounded above by the later observation. The attributed bound is the
 * EARLIEST-wall later-seq observation (suffix minimum per entity), and it
 * is attributed even when the seq itself carries a LATER raw direct stamp
 * (literal reappearance): earliest valid evidence is the effective basis,
 * the raw stamp is retained verbatim and counted only in domRawObserved.
 * Delta and task-snapshot seqs can
 * be superseded; task-start seqs (unique entity, first appearance) cannot —
 * an unobserved task-start stays uncovered. Terminal never proves
 * intermediate events were displayed promptly. Mutates the given records
 * (callers pass copies).
 */
export function attributeSupersession(sortedRecords) {
  const observedByEntity = new Map();
  for (const rec of sortedRecords) {
    if (rec.domWallMs === null || rec.domWallMs === undefined) continue;
    const list = observedByEntity.get(rec.entityId) ?? [];
    list.push({ seq: rec.seq, domWallMs: rec.domWallMs });
    observedByEntity.set(rec.entityId, list);
  }
  // Suffix minima per entity list (lists are seq-ordered because
  // sortedRecords is seq-sorted): suffixBest[i] = earliest-wall observed
  // entry among indices >= i (ties: smallest seq). One reverse pass per
  // entity keeps attribution O(n log n) total — never O(n^2) per entity.
  const suffixBestByEntity = new Map();
  for (const [entityId, list] of observedByEntity) {
    const suffix = new Array(list.length + 1).fill(null);
    let best = null;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (best === null || list[i].domWallMs <= best.domWallMs) best = list[i];
      suffix[i] = best;
    }
    suffixBestByEntity.set(entityId, { list, suffix });
  }
  for (const rec of sortedRecords) {
    if (rec.expectText === null || rec.expectText === undefined) continue;
    if (rec.kind !== "delta" && rec.kind !== "task-snapshot") continue;
    const entry = suffixBestByEntity.get(rec.entityId);
    if (!entry) continue;
    const { list, suffix } = entry;
    // First index with seq > rec.seq (binary search over the seq-ordered list).
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (list[mid].seq <= rec.seq) lo = mid + 1;
      else hi = mid;
    }
    const later = suffix[lo] ?? null;
    if (!later) continue;
    // Earliest valid evidence wins: a strictly earlier later-seq observation
    // outranks this seq's own later raw stamp — the DOM predicate is a
    // literal that can reappear (producer turns counter wraps %800), so a
    // late direct stamp does not prove prompt visibility. Tie or earlier
    // direct: direct stands and no supersession is attributed.
    if ((rec.domWallMs ?? null) !== null && later.domWallMs >= rec.domWallMs) continue;
    rec.supersededBySeq = later.seq;
    rec.supersededDomWallMs = later.domWallMs;
  }
  return sortedRecords;
}

/**
 * The single eligibility/exemption authority. Returns the validated
 * evidence object or null. ALL of the strict preconditions must hold;
 * any unknown (null/undefined/non-finite) generation/position/frontier,
 * owner mismatch, UI generation behind the publishing store generation,
 * source-position drift since store capture (reorder/unregistered),
 * in-window position, or a mounted row disqualifies exemption.
 */
export function validateHistoryWindowEvidence(rec) {
  const ev = rec?.visibilityEvidence;
  if (!ev || typeof ev !== "object") return null;
  if (ev.schema !== "history-window-evidence/v1") return null;
  if (ev.outcome !== "not-exposed-history-window") return null;
  // Generation must be bound to the post-handler completion snapshot, not
  // an early in-handler write, and the handler must have succeeded.
  if (ev.capturedPostHandler !== true || ev.handlerSucceeded !== true) return null;
  if (ev.ownerMatches !== true) return null;
  if (!Number.isFinite(ev.storeGeneration) || !Number.isFinite(ev.uiGeneration)) return null;
  if (ev.uiGeneration < ev.storeGeneration) return null;
  if (!Number.isFinite(ev.sourcePos) || !Number.isFinite(ev.storeSourcePos)) return null;
  if (ev.sourcePos !== ev.storeSourcePos) return null;
  if (!Number.isFinite(ev.frontier)) return null;
  if (!(ev.sourcePos < ev.frontier)) return null;
  if (ev.rowMounted !== false) return null;
  if (!Number.isFinite(ev.decidedWallMs)) return null;
  return ev;
}
/**
 * Heap-sample honesty summary (single owner for the renderer's 1Hz
 * `performance.memory` samples). Without `--enable-precise-memory-info`,
 * Chromium quantizes `usedJSHeapSize` (observed: 872 samples all exactly
 * 131,000,000 in the 15min long run) — a constant series carries no heap
 * information and must be reported NOTMEASURED, never drawn as a flat
 * "stable heap" curve. MEASURED requires >=2 non-null samples with >=2
 * distinct values. Pure: inputs are read, never mutated.
 */
export function summarizeMemorySamples(samples) {
  const values = (samples ?? []).map((s) => s?.usedJSHeapSize).filter((v) => Number.isFinite(v));
  const distinct = new Set(values).size;
  if (values.length === 0) {
    return { status: "NOTMEASURED", reason: "no usable usedJSHeapSize samples (performance.memory unavailable or empty)", count: 0, distinctValues: 0, minUsedJSHeapSize: null, maxUsedJSHeapSize: null, firstUsedJSHeapSize: null, lastUsedJSHeapSize: null };
  }
  if (values.length < 2 || distinct === 1) {
    return {
      status: "NOTMEASURED",
      reason: "constant/quantized usedJSHeapSize: precise-memory-info did not yield varying values; heap shape unavailable, no curve claimed",
      count: values.length,
      distinctValues: distinct,
      minUsedJSHeapSize: Math.min(...values),
      maxUsedJSHeapSize: Math.max(...values),
      firstUsedJSHeapSize: values[0],
      lastUsedJSHeapSize: values[values.length - 1],
    };
  }
  return {
    status: "MEASURED",
    reason: null,
    count: values.length,
    distinctValues: distinct,
    minUsedJSHeapSize: Math.min(...values),
    maxUsedJSHeapSize: Math.max(...values),
    firstUsedJSHeapSize: values[0],
    lastUsedJSHeapSize: values[values.length - 1],
  };
}

/**
 * Terminal UI evidence (single authority). The terminal (agent_end) event
 * has no message-body DOM predicate, so it never enters the card-visible
 * denominator. Its UI latency is instead proven by the harness Surface's
 * first React commit after the production handler consumed agent_end: the
 * Surface subscribes to the same running state it passes to ChatTranscript
 * as `isRunning`, and its useLayoutEffect witness stamps the first commit
 * where that state is false (`terminal-ui-evidence/v1`). ALL fields must
 * validate: schema, handler succeeded, isRunning === false, the store-phase
 * stamp (post-handler observation of running=false) and the commit stamp
 * are finite and ordered handler <= store <= commit (same renderer clock).
 * Handler receipt alone, drain settle, or final-ack arrival are NOT UI
 * evidence and never substitute. Returns the evidence object or null.
 */
export function validateTerminalUiEvidence(rec) {
  const ev = rec?.terminalUiEvidence;
  if (!ev || typeof ev !== "object") return null;
  if (ev.schema !== "terminal-ui-evidence/v1") return null;
  if (ev.isRunning !== false) return null;
  if (ev.handlerSucceeded !== true) return null;
  if (!Number.isFinite(ev.handlerWallMs) || !Number.isFinite(ev.storeWallMs) || !Number.isFinite(ev.committedWallMs)) return null;
  if (ev.storeWallMs < ev.handlerWallMs) return null;
  if (ev.committedWallMs < ev.storeWallMs) return null;
  if (rec.handlerWallMs !== null && rec.handlerWallMs !== undefined && ev.handlerWallMs !== rec.handlerWallMs) return null;
  return ev;
}

function terminalUiSummary(sortedRecords, offset) {
  const term = [...sortedRecords].reverse().find((r) => r.kind === "terminal") ?? null;
  const base = {
    status: "NOTMEASURED",
    emittedToHandlerMs: null,
    emittedToTerminalStoreMs: null,
    emittedToUiCommitMs: null,
    committedWallMs: null,
    committedPerfMs: null,
    evidence: null,
  };
  if (!term) return base;
  if (term.handlerWallMs != null && term.emittedWallMs != null) {
    base.emittedToHandlerMs = term.handlerWallMs - offset - term.emittedWallMs;
  }
  const ev = validateTerminalUiEvidence(term);
  if (!ev) return base;
  if (term.emittedWallMs != null) {
    base.emittedToTerminalStoreMs = ev.storeWallMs - offset - term.emittedWallMs;
    base.emittedToUiCommitMs = ev.committedWallMs - offset - term.emittedWallMs;
  }
  if (base.emittedToUiCommitMs === null) return base;
  return {
    ...base,
    status: "MEASURED",
    committedWallMs: ev.committedWallMs,
    committedPerfMs: ev.committedPerfMs ?? null,
    evidence: ev,
  };
}


function observationOf(rec) {
  if (rec.expectText === null || rec.expectText === undefined) return "not-eligible";
  // Supersession is attributed ONLY when the proving observation is
  // strictly earlier than any raw direct stamp (see
  // attributeSupersession), so it outranks direct here; a tie never
  // reaches this branch attributed and stays direct.
  if (
    (rec.supersededDomWallMs ?? null) !== null &&
    ((rec.domWallMs ?? null) === null || rec.supersededDomWallMs < rec.domWallMs)
  ) {
    return "superseded";
  }
  if (rec.domWallMs !== null && rec.domWallMs !== undefined) return "direct";
  if (validateHistoryWindowEvidence(rec)) return "not-exposed-history-window";
  return "missing";
}

function stageStats(list, offset) {
  const eligibleList = list.filter((r) => r.expectText !== null && r.expectText !== undefined);
  // Single effective partition by earliest-evidence observation: every
  // eligible record lands in exactly one of direct / superseded /
  // not-exposed / missing. Raw stamps are counted separately in
  // domRawObserved and never double-counted into the effective lists.
  const observedList = [];
  const supersededList = [];
  const historyWindowList = [];
  const uncoveredList = [];
  for (const r of eligibleList) {
    const observation = observationOf(r);
    if (observation === "direct") observedList.push(r);
    else if (observation === "superseded") supersededList.push(r);
    else if (observation === "not-exposed-history-window") historyWindowList.push(r);
    else uncoveredList.push(r);
  }
  return {
    count: list.length,
    emittedToHandlerMs: percentileStats(list.map((r) => r.handlerWallMs - offset - r.emittedWallMs)),
    handlerDurationMs: percentileStats(list.map((r) => r.handlerDurationMs)),
    handlerToStoreMs: percentileStats(
      list.filter((r) => r.storeWallMs !== null && r.storeWallMs !== undefined).map((r) => r.storeWallMs - r.handlerWallMs),
    ),
    emittedToStoreMs: percentileStats(
      list
        .filter((r) => r.storeWallMs !== null && r.storeWallMs !== undefined)
        .map((r) => r.storeWallMs - offset - r.emittedWallMs),
    ),
    // Directly observed only: store commit -> first rAF sample showing the
    // predicate. Separates renderer scheduling/DOM lag from handler/store
    // cost; still an rAF proxy bound, not paint.
    storeToDomVisibleMs: percentileStats(
      observedList
        .filter((r) => r.storeWallMs !== null && r.storeWallMs !== undefined)
        .map((r) => r.domWallMs - r.storeWallMs),
    ),
    // Observed-only conditional statistic (baseline-comparable basis).
    emittedToDomVisibleMs: percentileStats(observedList.map((r) => r.domWallMs - offset - r.emittedWallMs)),
    // Superseded events only: emitted -> proving later same-entity DOM
    // observation. UPPER BOUND ONLY, never an observed latency.
    emittedToSupersededUpperBoundMs: percentileStats(
      supersededList.map((r) => r.supersededDomWallMs - offset - r.emittedWallMs),
    ),
    // Effective basis: observed actuals + superseded conservative bounds.
    emittedToEffectiveDomVisibleMs: percentileStats(
      observedList
        .map((r) => r.domWallMs - offset - r.emittedWallMs)
        .concat(supersededList.map((r) => r.supersededDomWallMs - offset - r.emittedWallMs)),
    ),
    domEligible: eligibleList.length,
    domObserved: observedList.length,
    domRawObserved: eligibleList.filter((r) => (r.domWallMs ?? null) !== null).length,
    domSupersededCovered: supersededList.length,
    domUncovered: uncoveredList.length,
    // Rotation-mode history-window exemptions (stamped evidence only; 0 in
    // default mode / when no stamp): rows legitimately outside the mounted
    // window, excluded from domUncovered but always itemized here.
    domHistoryWindowExempt: historyWindowList.length,
    domHistoryWindowExemptSample: historyWindowList.slice(0, 20).map((r) => {
      const ev = validateHistoryWindowEvidence(r);
      return {
        seq: r.seq,
        kind: r.kind,
        rowId: r.rowId,
        storeGeneration: ev.storeGeneration,
        uiGeneration: ev.uiGeneration,
        sourcePos: ev.sourcePos,
        frontier: ev.frontier,
        decidedWallMs: ev.decidedWallMs,
        reason: ev.reason ?? null,
      };
    }),
    domUncoveredSample: uncoveredList.slice(0, 20).map((r) => ({
      seq: r.seq,
      kind: r.kind,
      rowId: r.rowId,
      entityId: r.entityId,
      reason:
        r.kind === "task-start"
          ? "task-start entity first appearance: supersession inapplicable, never observed in DOM"
          : "no later observed DOM state for entity proves supersession",
    })),
    domNotApplicable: list.filter((r) => r.expectText === null || r.expectText === undefined).length,
    domUnobserved: uncoveredList.length,
    storeUnstamped: list.filter((r) => r.storeWallMs === null || r.storeWallMs === undefined).length,
  };
}

function toEventRow(rec, offset) {
  const observation = observationOf(rec);
  const direct = observation === "direct";
  const superseded = observation === "superseded";
  const hasStore = rec.storeWallMs !== null && rec.storeWallMs !== undefined;
  return {
    seq: rec.seq,
    kind: rec.kind,
    category: categoryForKind(rec.kind),
    rowId: rec.rowId,
    entityId: rec.entityId,
    domEligible: rec.expectText !== null && rec.expectText !== undefined,
    observation,
    // Stage clocks as stamped by their owners (wall = cross-process
    // comparable after offset correction; perf = owning process only).
    emittedWallMs: rec.emittedWallMs ?? null,
    handlerWallMs: rec.handlerWallMs ?? null,
    handlerPerfMs: rec.handlerPerfMs ?? null,
    handlerEndWallMs: rec.handlerEndWallMs ?? null,
    handlerEndPerfMs: rec.handlerEndPerfMs ?? null,
    handlerDurationMs: rec.handlerDurationMs ?? null,
    storeWallMs: rec.storeWallMs ?? null,
    storePerfMs: rec.storePerfMs ?? null,
    domWallMs: rec.domWallMs ?? null,
    domPerfMs: rec.domPerfMs ?? null,
    // Structured first-post-publish evidence (raw, as stamped) plus the
    // recorder-validated exemption. Legacy finalize stamps are not read.
    visibilityEvidence: rec.visibilityEvidence ?? null,
    historyWindowExempt: (() => {
      const ev = validateHistoryWindowEvidence(rec);
      return ev
        ? {
            storeGeneration: ev.storeGeneration,
            uiGeneration: ev.uiGeneration,
            sourcePos: ev.sourcePos,
            frontier: ev.frontier,
            mountedCount: ev.mountedCount ?? null,
            decidedWallMs: ev.decidedWallMs,
            decidedPerfMs: ev.decidedPerfMs ?? null,
            reason: ev.reason ?? null,
          }
        : null;
    })(),
    // Raw own stamp, retained verbatim even when the effective basis is a
    // superseded upper bound (late literal reappearance). Counted only in
    // stage domRawObserved — never in the effective direct partition.
    rawDirectDomWallMs: rec.domWallMs ?? null,
    supersededBySeq: superseded ? (rec.supersededBySeq ?? null) : null,
    // Terminal UI evidence (terminal kind only): raw stamped evidence plus
    // the validated split. Null/invalid evidence => null latency, never a
    // handler-receipt or finalize proxy.
    terminalUiEvidence: rec.kind === "terminal" ? (rec.terminalUiEvidence ?? null) : null,
    emittedToTerminalUiCommitMs:
      rec.kind === "terminal" && validateTerminalUiEvidence(rec) && rec.emittedWallMs != null
        ? rec.terminalUiEvidence.committedWallMs - offset - rec.emittedWallMs
        : null,
    supersededDomWallMs: superseded ? (rec.supersededDomWallMs ?? null) : null,
    // Derived latencies. Cross-process splits subtract the calibration
    // offset from the renderer wall clock; emitted* fields are offset-
    // corrected emitted->stage values, matching the aggregate bases.
    emittedToHandlerMs: rec.handlerWallMs != null && rec.emittedWallMs != null ? rec.handlerWallMs - offset - rec.emittedWallMs : null,
    handlerToStoreMs: hasStore && rec.handlerWallMs != null ? rec.storeWallMs - rec.handlerWallMs : null,
    emittedToStoreMs: hasStore && rec.emittedWallMs != null ? rec.storeWallMs - offset - rec.emittedWallMs : null,
    storeToDomVisibleMs: direct && hasStore ? rec.domWallMs - rec.storeWallMs : null,
    emittedToDomVisibleMs: direct && rec.emittedWallMs != null ? rec.domWallMs - offset - rec.emittedWallMs : null,
    emittedToEffectiveDomVisibleMs: direct
      ? rec.domWallMs - offset - rec.emittedWallMs
      : superseded
        ? rec.supersededDomWallMs - offset - rec.emittedWallMs
        : null,
    effectiveBasis: direct ? "direct" : superseded ? "superseded-upper-bound" : null,
  };
}

export const RECORDER_NOTES = {
  aggregate:
    "stages.cardVisible (alias stages.cardVisibleAggregate) pools delta + task-start + task-snapshot across all rows/entities; it is a mixed-kind aggregate over many cards/rows, NOT a per-card latency. Per-kind attribution is in stages.byKind / stages.byCategory; per-event attribution (incl. rowId/entityId) is in stages.events.",
  supersededUpperBound:
    "For observation=\"superseded\" events, emittedToEffectiveDomVisibleMs (and emittedToSupersededUpperBoundMs) is an UPPER BOUND only: the proving later same-entity DOM observation (supersededBySeq/supersededDomWallMs) shows the state was replaced no later than that stamp. It is not the seq's own observed DOM-visible latency. Earliest valid evidence wins: when a later-seq observation is strictly earlier than this seq's own raw stamp (the literal predicate reappeared late, e.g. the producer turns counter wraps), the effective/coverage basis is that earlier upper bound; the raw stamp is retained (domWallMs/rawDirectDomWallMs, counted only in domRawObserved) and the record is counted exactly once, in the superseded partition. Ties keep direct.",
  domVisibleProxy:
    "DOM-visible stamps are the first rAF sample whose row textContent contains the event predicate (plus one uniform finalize sweep). This proves the text reached the DOM by that frame; it is NOT paint/presentation time. Paint remains NOT MEASURED.",
  historyWindow:
    "Strict time contract (rotation mode): observation=\"not-exposed-history-window\" is decided ONCE at the record's first effective post-publish UI commit (structured visibilityEvidence, schema history-window-evidence/v1: UI generation >= store generation, owner matched, source position unchanged since store capture, position strictly before that commit's mounted frontier, row absent). A row mounted-but-text-missing at that commit stays missing even if later scrolled out; unknown generations/owners/positions stay missing. The legacy finalize-only stamp is ignored — pre-fix artifacts' passes are NOT strict exposure evidence. Exempt rows leave the pending DOM queue at decision time (records retained); offscreen store content/status/usage/order are still fully verified. No scroll-back is forced.",
  clocks:
    "emittedWallMs is stamped in Electron main at webContents.send; handler/store/dom wall stamps are renderer Date.now(). Cross-process emitted->stage splits subtract the calibration offsetMs. handlerEndWallMs/handlerEndPerfMs are stamped at handler exit; handlerWallMs/handlerPerfMs at handler entry.",
  terminalUi:
    "Terminal (agent_end) has no message-body DOM predicate and never enters the cardVisible denominator. stages.terminalUi is MEASURED only from validated terminal-ui-evidence/v1: the harness Surface useLayoutEffect witness on the same running state passed to ChatTranscript as isRunning, stamped at the first commit where it is false after the production handler consumed agent_end (handler <= store <= commit on the renderer clock; handler receipt, drain settle and final ack are never substitutes). Missing/invalid evidence is NOTMEASURED and the budget gate is inconclusive. Benchmark finalize cost is reported separately as finalizationRoundTrip / finalizePhases and is never terminal UI latency.",
};

/**
 * Reduce the renderer's in-memory records to attributed stage summaries +
 * per-event rows. `records` are the recorder's existing Rec-shaped objects
 * (seq/kind/rowId/entityId/expectText + stage stamps); they are copied, so
 * the caller's records are not mutated. `wallOffsetMs` is the calibration
 * offset (rendererWall - mainWall) subtracted from renderer wall clocks in
 * cross-process splits.
 */
export function summarizeHeavySessionRecords(records, wallOffsetMs = 0) {
  const offset = wallOffsetMs ?? 0;
  const sorted = [...records].map((r) => ({ ...r })).sort((a, b) => a.seq - b.seq);
  // Normalize supersession fields so attribution/classification are total.
  for (const rec of sorted) {
    rec.supersededBySeq = rec.supersededBySeq ?? null;
    rec.supersededDomWallMs = rec.supersededDomWallMs ?? null;
  }
  attributeSupersession(sorted);

  const byKindLists = new Map();
  const byCategoryLists = new Map();
  for (const rec of sorted) {
    if (!byKindLists.has(rec.kind)) byKindLists.set(rec.kind, []);
    byKindLists.get(rec.kind).push(rec);
    const category = categoryForKind(rec.kind);
    if (!byCategoryLists.has(category)) byCategoryLists.set(category, []);
    byCategoryLists.get(category).push(rec);
  }
  const byKind = {};
  for (const [kind, list] of byKindLists) byKind[kind] = stageStats(list, offset);
  const byCategory = {};
  for (const [category, list] of byCategoryLists) byCategory[category] = stageStats(list, offset);
  const cardKinds = (byKindLists.get("delta") ?? []).concat(byKindLists.get("task-start") ?? [], byKindLists.get("task-snapshot") ?? []);
  const cardVisible = stageStats(cardKinds, offset);

  return {
    byKind,
    byCategory,
    // Legacy aggregate name retained for backward compatibility; the
    // explicit alias carries the accurate "aggregate, not per-card" name.
    cardVisible,
    cardVisibleAggregate: cardVisible,
    events: sorted.map((r) => toEventRow(r, offset)),
    terminalUi: terminalUiSummary(sorted, offset),
    notes: { ...RECORDER_NOTES },
  };
}
