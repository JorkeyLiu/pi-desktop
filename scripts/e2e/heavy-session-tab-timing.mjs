// Heavy-session tab-switch timing decomposition (test-only, P0).
//
// Why this exists: the legacy per-sample `totalMs` in
// scripts/e2e-heavy-session-product.mjs spans runner resolve, helper
// resolve, dock expand, settle polling, rect stabilization, the CDP
// pointer call, an optional click-diagnostic post-wait, panel-presence
// polling and panel-readiness polling. Reporting that aggregate as a
// renderer or Host stall misattributes harness/CDP waits. This module
// partitions each sample into disjoint, ordered segments built ONLY from
// existing observer stamps (plus the runner's own resolve interval), and
// adds one scoped, test-only in-page trace (preload invoke durations +
// panel present/ready marks) around the single real switch.
//
// Clock domains (never silently mixed):
// - Harness segments/stamps: Node `Date.now()` epoch ms in the runner
//   process. Every stamp comes from the shared helper's emitPhase, which
//   stamps `Date.now()` in this same process, so segment arithmetic is
//   exact within the harness clock.
// - Invoke spans and panel marks: renderer-process clocks. Durations are
//   computed inside the page (`performance.now()` deltas) and are valid
//   on their own. Absolute placement against the harness activation
//   window uses a paired-read offset bracket; overlap is reported as
//   proven / borderline / none under that uncertainty, never as an exact
//   cross-process fact.
//
// Overlap honesty: segments are CONSECUTIVE between present landmarks, so
// named segments never double-count. `stableWaitMs` (legacy) is the sum
// of settle-poll + rect-stabilization (+ any inter-landmark gap inside
// it); the legacy phase fields are unchanged. Invoke spans DO overlap
// each other and the activation window; wall time is reported as a union
// concurrent calls are never silently double-counted as wall time.
// Bounded diagnostic-only target timing: from the SAME scoped trace the
// runner assigns `rpc.targetTiming` (assessTargetTiming below) — perf-domain
// spans from the accepted trusted target click (assessTabTrace dispatch
// identity: trusted, inside pointerCall->pointerDone, at the verified press
// point) to the observer's targetPresentAtPerfMs / targetReadyAtPerfMs
// marks. Independent of the full journey: neither span is a React commit
// nor a paint instant. Pre-click stamps (incl. negative derived values),
// missing observer/click stamps and unconfirmed cleanup are rejected to
// null + rejectedReasons, never clamped/coerced. Diagnostic only: the
// legacy totalMs, tabSwitchP95Ms 500ms gate and success populations are
// untouched.
// concurrent calls are never silently double-counted as wall time.
//
// This module is measurement-only: it installs nothing on any default or
// production path, changes no budget, and delegates every traced invoke
// to the original bridge functionunchanged.

export const TAB_TRACE_PREFIX = "__hspTabTrace_";
export const TAB_TRACE_MAX_RECORDS = 96;
export const TAB_TRACE_IN_SAMPLE_OVERHEAD =
  "trace wrapper/observer active inside the activation window: invoke wrapper adds two performance.now() calls per invoke; panel observer is throttled to one full DOM check per 50ms and disconnects on target-ready; one trailing forced check may run at read time (after totalMs capture); pointer/click capture listeners only stamp performance.now() for trusted events matching the switch window; one next-frame rAF counter runs until target-ready; overhead itself NOT MEASURED";

export const TAB_TIMING_CLOCK_DOMAINS = Object.freeze({
  harness: "node-Date.now (runner process, epoch ms); all observer stamps share this clock",
  invokeDurations: "renderer performance.now() deltas inside the page (valid per-call durations)",
  invokePlacement: "renderer epoch estimated via a paired-read offset bracket against node-Date.now; uncertainty reported per sample",
  panelMarks: "renderer performance.now() marks converted with the same bracket; durations after pointer-done carry the bracket uncertainty",
});

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function statsOf(values) {
  const list = (values ?? []).filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!list.length) return { count: 0, min: null, p50: null, p95: null, max: null, mean: null };
  const at = (p) => list[Math.min(list.length - 1, Math.max(0, Math.ceil((p / 100) * list.length) - 1))];
  return {
    count: list.length,
    min: list[0],
    p50: at(50),
    p95: at(95),
    max: list[list.length - 1],
    mean: Math.round((list.reduce((a, b) => a + b, 0) / list.length) * 100) / 100,
  };
}

// Consecutive-landmark segment definitions. `pair` is "fromKey>toKey" for
// the segment spanning two PRESENT landmarks; any unlisted present pair is
// an unattributed gap (never attributed to renderer or Host).
const SEGMENT_DEFS = {
  "start>runnerResolveEnd": { name: "runnerResolve", klass: "harness-setup-cdp", note: "runner-side dock-row resolve CDP evaluate, before the helper runs; duplicates the helper resolve below" },
  "resolveStart>resolveDone": { name: "helperResolve", klass: "harness-setup-cdp", note: "shared helper dock-row resolve CDP evaluate" },
  "expandStart>expandDone": { name: "dockExpand", klass: "harness-preparation", note: "dock waitResolved polls + header resolve + at most one real header-toggle click; sub-legs in expandBreakdown when sub-stamps are present, otherwise sub-split NOT MEASURED (aggregate still measured)" },
  "stableWaitStart>settleDone": { name: "settlePoll", klass: "harness-stabilization", note: "settle condition polls at 25ms cadence (waitFor default); may include real wheel navigation ticks (50ms pacing each) — poll vs wheel sub-split NOT MEASURED" },
  "settleDone>stableReady": { name: "rectStabilization", klass: "harness-stabilization", note: "two-identical-rect polls at 25ms cadence + final no-scroll verify (+ optional click-diagnostic bind evaluate); harness rect stability, NOT renderer paint stability" },
  "pointerCall>pointerDone": { name: "pointerCdp", klass: "harness-cdp-transport", note: "CDP realClick round-trip until the driver call resolves; in-page trusted-event stamps (assessTabTrace.dispatch) measure from the browser event timeStamp onward, so the sub-span before event creation inside this round-trip is bounded by, not equal to, this segment" },
  "pointerDone>panelWaitStart:diagnostic": { name: "diagnosticPostWait", klass: "harness-diagnostic", note: "click-diagnostic post-wait polling after pointer delivery and before panel wait; present only when clickDiagnostic is opted in" },
  "panelWaitStart>panelFound": { name: "panelPresentPoll", klass: "renderer-visible-presence", note: "polls at 25ms cadence for SOME subagent panel (legacy seam); if a previous panel is already mounted this is ~0 and does NOT prove the target panel became visible" },
  "panelReadyStart>panelReadyEnd": { name: "panelReadyPoll", klass: "renderer-readiness", note: "identity-bound readiness polls at 100ms cadence (title text + not loading/error + hydration); true ready time lies in (duration-100ms-eval-cost, duration]" },
};

export const TAB_TIMING_NOT_MEASURED = Object.freeze([
  "CDP transport before the browser creates the trusted pointer/click event is NOT MEASURED directly (pointerCall -> trusted event timeStamp is bracket-converted; browser-internal queueing before the event timeStamp is NOT MEASURED)",
  "dockExpand sub-split (dock-present polls vs header resolve vs toggle stabilization vs the optional real header-toggle CDP click vs the usable-state stamp) is measured ONLY when expandBreakdown sub-stamps are present; samples without them keep the aggregate dockExpand segment and report the sub-split missing, not zero. No evaluate is added inside the timed expand path: the usable stamp reuses already-resolved header evidence or reports post-click fields null; none of these legs are renderer/React/paint timing",
  "settlePoll sub-split (condition polls vs real wheel navigation ticks) is NOT MEASURED",
  "targetTiming click->present/ready DOM marks are NOT a React commit and NOT paint; observer marks carry the 50ms throttle quantization plus the paired-read bracket uncertainty, and a mark stamped before the accepted trusted click (incl. any negative derived span) is rejected to null, never clamped",
  "panelPresentPoll measures presence of ANY subagent panel, not target-panel visibility; target present/ready marks come only from the scoped in-page observer and are absent when it cannot install",
  "DOM presence/hydration-ready is NOT visual paint (no rAF/paint timing is taken here)",
  "invoke durations aggregate renderer -> preload -> Electron main -> Host; the Host-only queue/store split inside an invoke is NOT MEASURED",
  "panelReadyPoll true-ready instant is quantized by the 100ms poll cadence (see segment note)",
]);

export const TAB_ACCESS_KINDS = Object.freeze(["first-attempt", "first-access-other-worker", "hot-revisit"]);

/**
 * Classify a tab switch by what the renderer has already paid for, from
 * the runner's successful-open set BEFORE this call:
 * - "hot-revisit": this worker was already opened successfully.
 * - "first-attempt": no worker has been opened successfully yet in
 *   this run, so this is the run's first access attempt (it may still
 *   fail/timeout). This names ORDER only: it does not claim the dock
 *   was expanded — on the task-card surface no expand stamps exist,
 *   and the dockExpand segment coverageMissing says so per sample.
 * - "first-access-other-worker": another worker opened successfully
 *   first; this worker is opened for the first time.
 * Invalid worker indexes classify "unknown" (counted missing by
 * summarizeTabTimingSamples, never merged into a real kind).
 */
export function classifyTabAccessKind({ workerIndex = null, successfulWorkerIndexes = [] } = {}) {
  const idx = Number(workerIndex);
  if (!Number.isInteger(idx) || idx < 1) return "unknown";
  const done = new Set((successfulWorkerIndexes ?? []).map((v) => Number(v)).filter((v) => Number.isInteger(v) && v >= 1));
  if (done.has(idx)) return "hot-revisit";
  if (done.size === 0) return "first-attempt";
  return "first-access-other-worker";
}

/**
 * Partition one tab-switch sample. All inputs are harness-clock epoch ms.
 * Returns null-valued segments (never coerced 0) for absent stamps.
 */
export const EXPAND_BREAKDOWN_LEGS = Object.freeze([
  "dockPresentWaitMs", "headerResolveMs", "toggleStabilizeMs", "toggleClickCdpMs", "usableCheckMs",
]);

/**
 * Focused dock-expand breakdown from REAL observer stamps only (harness
 * node-Date.now clock, same as the segments). Every leg is a duration
 * between two present stamps; an absent sub-step (already-expanded skips
 * the toggle click, or a legacy sample has no sub-phases) is null +
 * coverageMissing, never fabricated 0. Header state / toggleNeeded /
 * usableTabCount / stable sig+point are facts carried ON the stamps
 * (re-reads the helper already performed), never inferred here. This is
 * harness/CDP preparation time, NOT renderer/React/paint timing.
 *
 * Order expected: expand-start, expand-dock-ready,
 * expand-header-resolved, [toggle-stable-ready, toggle-click-call,
 * toggle-click-done] | toggle-skipped, expand-usable-ready, expand-done.
 * Legs: dockPresentWait (start->dock-ready), headerResolve
 * (dock-ready->header-resolved), toggleStabilize (header-resolved->
 * toggle-stable-ready; includes clickCandidate's own resolve+stable
 * polls), toggleClickCdp (click-call->click-done; the CDP realClick
 * round-trip), usableCheck (click-done -> usable-ready; when skipped,
 * header-resolved -> usable-ready), plus the trailing gap to
 * expand-done kept as an explicit unattributed remainder leg.
 */
export function buildExpandBreakdown(stamps = []) {
  const stampOf = (phase) => (stamps ?? []).find((x) => x && x.phase === phase) ?? null;
  const at = (phase) => num(stampOf(phase)?.atMs);
  const start = at("expand-start");
  const dockReady = at("expand-dock-ready");
  const headerResolved = at("expand-header-resolved");
  const stableReady = at("toggle-stable-ready");
  const clickCall = at("toggle-click-call");
  const clickDone = at("toggle-click-done");
  const usableReady = at("expand-usable-ready");
  const done = at("expand-done");
  const headerStamp = stampOf("expand-header-resolved");
  const stableStamp = stampOf("toggle-stable-ready");
  const usableStamp = stampOf("expand-usable-ready");
  const skippedStamp = stampOf("toggle-skipped");
  // "Present" means at least one SUB-phase stamp exists (the focused
  // breakdown), not merely the aggregate expand-start/done pair: legacy
  // samples carry only the pair and must report the sub-split missing.
  const present = dockReady !== null || headerResolved !== null || stableReady !== null
    || clickCall !== null || clickDone !== null || usableReady !== null || skippedStamp !== null;
  const invalidSegments = [];
  const leg = (name, fromMs, toMs) => {
    if (fromMs === null || toMs === null) return null;
    if (toMs < fromMs) { invalidSegments.push(name); return null; }
    return toMs - fromMs;
  };
  const toggleNeeded = headerStamp
    ? (typeof headerStamp.toggleNeeded === "boolean" ? headerStamp.toggleNeeded : null)
    : null;
  const headerState = headerStamp
    ? (["collapsed", "expanded", "missing"].includes(headerStamp.headerState) ? headerStamp.headerState : "unknown")
    : "unknown";
  const toggleSkippedReason = skippedStamp
    ? (typeof skippedStamp.reason === "string" ? skippedStamp.reason : "skipped")
    : toggleNeeded === false ? "already-expanded" : null;
  const segments = {
    dockPresentWaitMs: leg("dockPresentWait", start, dockReady),
    headerResolveMs: leg("headerResolve", dockReady, headerResolved),
    toggleStabilizeMs: toggleNeeded === true ? leg("toggleStabilize", headerResolved, stableReady) : null,
    toggleClickCdpMs: toggleNeeded === true ? leg("toggleClickCdp", clickCall, clickDone) : null,
    usableCheckMs: toggleNeeded === true
      ? leg("usableCheck", clickDone, usableReady)
      : toggleNeeded === false ? leg("usableCheck", headerResolved, usableReady) : null,
  };
  const segmentsList = [];
  if (start !== null && done !== null && done >= start) {
    const chain = [
      ["dockPresentWaitMs", start, dockReady],
      ["headerResolveMs", dockReady, headerResolved],
      ...(toggleNeeded === true
        ? [["toggleStabilizeMs", headerResolved, stableReady], ["toggleClickCdpMs", clickCall, clickDone], ["usableCheckMs", clickDone, usableReady]]
        : toggleNeeded === false
          ? [["usableCheckMs", headerResolved, usableReady]]
          : []),
    ];
    let cursor = start;
    for (const [name, fromMs, toMs] of chain) {
      if (fromMs !== null && cursor !== null && fromMs > cursor) {
        segmentsList.push({ name: "intraExpandGap", from: "gap", to: name, ms: fromMs - cursor });
      }
      const ms = segments[name] ?? null;
      if (ms !== null) segmentsList.push({ name, from: name, to: name, ms });
      cursor = toMs !== null ? toMs : cursor;
    }
    if (usableReady !== null && done > usableReady) {
      segmentsList.push({ name: "trailingToExpandDoneMs", from: "usableCheckMs", to: "expandDone", ms: done - usableReady });
    } else if (usableReady === null && cursor !== null && done > cursor) {
      segmentsList.push({ name: "trailingToExpandDoneMs", from: "gap", to: "expandDone", ms: done - cursor });
    }
  }
  const coverageMissing = [];
  if (!present) {
    coverageMissing.push("expandBreakdown absent (no expand sub-stamps): dockExpand sub-split missing, not zero; aggregate dockExpand segment still applies when start/done stamps exist");
  } else {
    if (toggleNeeded === null) coverageMissing.push("expand header state stamp absent: toggleNeeded/headerState unknown, toggle legs missing not zero");
    if (toggleNeeded === false) coverageMissing.push("toggle click absent (already-expanded): toggleStabilizeMs/toggleClickCdpMs are missing values, not measured zero");
    if (usableReady === null) coverageMissing.push("expand-usable-ready stamp absent: usableCheckMs and usableTabCount missing, not zero");
    if (segmentsList.length === 0) coverageMissing.push("expand sub-stamps present but no complete leg pair: every sub-leg missing, not zero");
  }
  return {
    present,
    clockDomain: TAB_TIMING_CLOCK_DOMAINS.harness,
    headerState,
    headerFound: headerStamp ? headerStamp.headerFound === true : null,
    ariaExpanded: headerStamp && typeof headerStamp.ariaExpanded === "string" ? headerStamp.ariaExpanded : null,
    toggleNeeded,
    toggleSkippedReason,
    stableSig: stableStamp && typeof stableStamp.sig === "string" ? stableStamp.sig : null,
    stablePoint: stableStamp && typeof stableStamp.x === "number" && typeof stableStamp.y === "number"
      ? { x: stableStamp.x, y: stableStamp.y } : null,
    usableTabCount: usableStamp ? num(usableStamp.usableTabCount) : null,
    postClickAriaExpanded: usableStamp && typeof usableStamp.ariaExpanded === "string" ? usableStamp.ariaExpanded : null,
    segments,
    segmentsList,
    invalidSegments,
    coverageMissing,
    basis: "harness node-Date.now stamps between real helper phases (dock waitResolved return, header resolveInfo, clickCandidate two-identical-rect gate, CDP realClick call/done, usable-ready stamp from reused header evidence with no added evaluate in the timed path); NOT renderer/React/paint timing; missing legs are null, never 0",
  };
}

export function buildTabSwitchTiming({
  startMs = null,
  endMs = null,
  totalMs = null,
  runnerResolveStartMs = null,
  runnerResolveEndMs = null,
  stamps = [],
  panelReady = null,
  clickDiagnosticEnabled = false,
  sampleOutcome = null,
  accessKind = null,
  workerIndex = null,
  accessOrdinal = null,
  clickSurface = null,
} = {}) {
  const kind = TAB_ACCESS_KINDS.includes(accessKind) ? accessKind : "unknown";
  const outcome = ["ready", "timeout", "error", "unknown"].includes(sampleOutcome)
    ? sampleOutcome
    : panelReady === true ? "ready" : panelReady === false ? "timeout" : "unknown";
  const stampAt = (phase) => num(stamps.find((s) => s && s.phase === phase)?.atMs);
  const readyEndPhase = panelReady === true ? "panel-ready" : "panel-ready-timeout";
  const landmarks = {
    start: num(startMs),
    runnerResolveEnd: num(runnerResolveEndMs),
    resolveStart: stampAt("resolve-start"),
    resolveDone: stampAt("resolve-done"),
    expandStart: stampAt("expand-start"),
    expandDone: stampAt("expand-done"),
    stableWaitStart: stampAt("stable-wait-start"),
    settleDone: stampAt("settle-done"),
    stableReady: stampAt("stable-ready"),
    pointerCall: stampAt("pointer-call"),
    pointerDone: stampAt("pointer-done"),
    panelWaitStart: stampAt("panel-wait-start"),
    panelFound: stampAt("panel-found"),
    panelReadyStart: stampAt("panel-ready-start"),
    panelReadyEnd: stampAt(readyEndPhase) ?? (panelReady === null ? stampAt("panel-ready") : null),
    end: num(endMs),
  };
  const orderedKeys = [
    "start", "runnerResolveEnd", "resolveStart", "resolveDone", "expandStart", "expandDone",
    "stableWaitStart", "settleDone", "stableReady", "pointerCall", "pointerDone",
    "panelWaitStart", "panelFound", "panelReadyStart", "panelReadyEnd", "end",
  ];
  const present = orderedKeys.filter((k) => landmarks[k] !== null);
  const segments = [];
  const invalidSegments = [];
  for (let i = 0; i + 1 < present.length; i += 1) {
    const from = present[i];
    const to = present[i + 1];
    const lo = landmarks[from];
    const hi = landmarks[to];
    let def = SEGMENT_DEFS[`${from}>${to}`] ?? null;
    if (!def && clickDiagnosticEnabled && from === "pointerDone" && to === "panelWaitStart") {
      def = SEGMENT_DEFS["pointerDone>panelWaitStart:diagnostic"];
    }
    const name = def ? def.name : "unattributedGap";
    const klass = def ? def.klass : "unattributed-gap";
    if (hi < lo) {
      invalidSegments.push(name);
      segments.push({ name, klass, from, to, ms: null, note: def?.note ?? "inter-landmark gap (adjacent present stamps)" });
      continue;
    }
    segments.push({ name, klass, from, to, ms: hi - lo, note: def?.note ?? "inter-landmark gap between adjacent present stamps; NOT attributed to renderer or Host" });
  }
  const accountedMs = segments.reduce((a, s) => a + (s.klass !== "unattributed-gap" && s.ms !== null ? s.ms : 0), 0);
  const unattributedMs = segments.reduce((a, s) => a + (s.klass === "unattributed-gap" && s.ms !== null ? s.ms : 0), 0);
  const partitionedMs = landmarks.start !== null && landmarks.end !== null ? landmarks.end - landmarks.start : null;
  const between = (a, b) => (landmarks[a] !== null && landmarks[b] !== null && landmarks[b] >= landmarks[a] ? landmarks[b] - landmarks[a] : null);
  const coverageMissing = [...TAB_TIMING_NOT_MEASURED];
  if (landmarks.expandStart === null) coverageMissing.push("dockExpand segment absent (task-card surface or no expand stamps): expand value is missing, not zero");
  if (landmarks.panelReadyEnd === null) coverageMissing.push("panelReadyEnd stamp absent: activationMs and panelReadyPoll are missing, not zero");
  if (landmarks.pointerCall === null) coverageMissing.push("pointerCall stamp absent: activation window start is missing, not zero");
  if (outcome === "timeout") coverageMissing.push("timeout sample: panelReadyPoll/activationMs are truncated at the readyCheck deadline (30s), not true ready latency; excluded from success summaries");
  if (outcome === "error") coverageMissing.push("error sample: derived values describe elapsed-to-failure only; excluded from success summaries");
  if (kind === "unknown") coverageMissing.push("access kind unknown/missing: sample is counted under byAccessKind.unknown (missing), never merged into a real access kind and never zeroed");
  const expandBreakdown = buildExpandBreakdown(stamps);
  if (!expandBreakdown.present && landmarks.expandStart !== null) {
    coverageMissing.push("expandBreakdown sub-stamps absent: dockExpand sub-split missing (aggregate segment measured), not zero");
  }
  // Click surface from verified phases only: the stable-ready stamp's
  // surface is the helper's realClickIn label (dock-row-open:<title> on
  // the dock path, task-card-open:<title> on the card path). A runner-
  // supplied value wins when present; anything else stays unknown and
  // is counted missing downstream, never merged into a real surface.
  const resolvedClickSurface = classifyTabClickSurface(
    clickSurface ?? (stamps ?? []).find((s) => s && s.phase === "stable-ready")?.surface ?? null,
  );
  return {
    clockDomain: TAB_TIMING_CLOCK_DOMAINS.harness,
    startMs: landmarks.start,
    endMs: landmarks.end,
    totalMs: num(totalMs) ?? partitionedMs,
    partitionedMs,
    totalMismatchMs: partitionedMs !== null && num(totalMs) !== null ? Math.round((num(totalMs) - partitionedMs) * 100) / 100 : null,
    accountedMs,
    unattributedMs,
    segments,
    expandBreakdown,
    invalidSegments,
    landmarks,
    derived: {
      activationMs: between("pointerCall", "panelReadyEnd"),
      harnessPreClickMs: between("start", "pointerCall"),
      postPointerMs: between("pointerDone", "panelReadyEnd"),
      settlePlusStabilizationMs: between("stableWaitStart", "stableReady"),
      pointerDoneToPanelFoundMs: between("pointerDone", "panelFound"),
    },
    coverageMissing,
    sampleOutcome: outcome,
    accessKind: kind,
    accessKindMissing: kind === "unknown",
    workerIndex: num(workerIndex),
    // Successful-open ordinal for this worker before this sample
    // (0 = first successful access attempt context); null when unknown.
    accessOrdinal: num(accessOrdinal),
    clickSurface: resolvedClickSurface,
    isSuccessSample: outcome === "ready",
    budgetBasis: "legacy totalMs and the tabSwitchP95Ms budget gate are unchanged; this decomposition is diagnostic only",
  };
}

export const TAB_DISPATCH_VERDICTS = Object.freeze([
  "before-trusted-dispatch",
  "during-dispatch-handlers",
  "after-dispatch-to-panel-ready",
  "no-single-dominant-segment",
  "unknown-missing-data",
]);
const SEGMENT_NAMES = [
  "runnerResolve", "helperResolve", "dockExpand", "settlePoll", "rectStabilization",
  "pointerCdp", "diagnosticPostWait", "panelPresentPoll", "panelReadyPoll", "unattributedGap",
];
const DERIVED_NAMES = ["activationMs", "harnessPreClickMs", "postPointerMs", "settlePlusStabilizationMs", "pointerDoneToPanelFoundMs"];

/** Bounded aggregate over per-sample timing objects (already retained).
 * Segment/derived stats cover SUCCESS samples only (sampleOutcome
 * "ready"); error/timeout samples are counted separately under
 * `outcomes`/`nonSuccess` so a truncated 30s timeout readiness value can
 * never pollute a success p95. `droppedCount` is the caller's retention
 * drop count (oldest samples evicted): when >0 the summary describes the
 * retained tail only. RPC channel aggregation covers all samples (spans
 * are factual on error paths too) and reports traced vs unavailable. */
export function summarizeTabTimingSamples(samples, { droppedCount = 0 } = {}) {
  const list = (samples ?? []).filter((s) => s && typeof s === "object");
  const outcomeOf = (s) => (["ready", "timeout", "error", "unknown"].includes(s.sampleOutcome) ? s.sampleOutcome : s.isSuccessSample === true ? "ready" : "unknown");
  const successList = list.filter((s) => outcomeOf(s) === "ready");
  const nonSuccessList = list.filter((s) => outcomeOf(s) !== "ready");
  const totalOf = (s) => num(s.totalMs);
  const segValue = (s, name) => num(s.segments?.find((x) => x.name === name)?.ms);
  const segments = {};
  for (const name of SEGMENT_NAMES) {
    const values = successList.map((s) => segValue(s, name)).filter((v) => v !== null);
    const withTotal = successList.filter((s) => segValue(s, name) !== null && totalOf(s) !== null && totalOf(s) > 0);
    segments[name] = {
      ...statsOf(values),
      missing: successList.length - values.length,
      meanShareOfTotal: withTotal.length
        ? Math.round((withTotal.reduce((a, s) => a + segValue(s, name) / totalOf(s), 0) / withTotal.length) * 10000) / 10000
        : null,
    };
  }
  const derived = {};
  for (const name of DERIVED_NAMES) {
    const values = successList.map((s) => num(s.derived?.[name])).filter((v) => v !== null);
    derived[name] = { ...statsOf(values), missing: successList.length - values.length };
  }
  // RPC/Host-span evidence: per-channel counts over traced samples only.
  // Samples without a traced assessment count as missing coverage, never 0.
  const byChannel = new Map();
  let traced = 0;
  let observerOnly = 0;
  let unavailable = 0;
  for (const s of list) {
    const rpc = s.rpc;
    // RPC-traced STRICTLY means the invoke wrapper was installed
    // (invokeInstalled === true). A frozen-bridge sample whose panel
    // observer installed is observer-only evidence: counted below,
    // never as RPC-traced, and still missing for RPC coverage.
    if (!rpc || rpc.invokeInstalled !== true) {
      if (rpc && rpc.observerInstalled === true) observerOnly += 1;
      else unavailable += 1;
      continue;
    }
    traced += 1;
    for (const span of rpc.spans ?? []) {
      const ch = span.channel ?? "non-string-channel";
      if (!byChannel.has(ch)) byChannel.set(ch, { count: 0, durations: [], rejected: 0, unsettled: 0, provenOverlap: 0 });
      const row = byChannel.get(ch);
      row.count += 1;
      if (num(span.durationMs) !== null) row.durations.push(span.durationMs);
      if (span.outcome === "rejected") row.rejected += 1;
      if (span.unsettled === true) row.unsettled += 1;
      if (span.overlap === "proven-overlap") row.provenOverlap += 1;
    }
  }
  const rpcSummary = {
    samples: list.length,
    tracedSamples: traced,
    observerOnlySamples: observerOnly,
    unavailableSamples: unavailable,
    missing: list.length - traced,
    missingBasis: "RPC coverage missing = samples - traced (invokeInstalled===true); observer-only samples (frozen bridge, panel marks usable) are listed separately and never counted as RPC-traced",
    channels: Object.fromEntries([...byChannel.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 32).map(([ch, row]) => [ch, {
      count: row.count, rejected: row.rejected, unsettled: row.unsettled, provenOverlap: row.provenOverlap, duration: statsOf(row.durations),
    }])),
    scope: "invoke durations aggregate renderer->preload->main->Host; Host-only split NOT MEASURED; see per-sample rpc assessment",
  };
  const byAccessKind = {};
  for (const kind of [...TAB_ACCESS_KINDS, "unknown"]) {
    const ks = list.filter((x) => (TAB_ACCESS_KINDS.includes(x.accessKind) ? x.accessKind : "unknown") === kind);
    const kSuccess = ks.filter((x) => outcomeOf(x) === "ready");
    byAccessKind[kind] = {
      count: ks.length,
      successCount: kSuccess.length,
      missingTotalMs: kSuccess.filter((x) => num(x.totalMs) === null).length,
      totalMs: statsOf(kSuccess.map((x) => num(x.totalMs)).filter((v) => v !== null)),
      activationMs: statsOf(kSuccess.map((x) => num(x.derived?.activationMs)).filter((v) => v !== null)),
    };
  }
  const dispatchVerdictCounts = {};
  let dispatchMissing = 0;
  for (const x of successList) {
    const v = x.rpc?.dispatch?.verdict;
    if (TAB_DISPATCH_VERDICTS.includes(v)) dispatchVerdictCounts[v] = (dispatchVerdictCounts[v] ?? 0) + 1;
    else dispatchMissing += 1;
  }
  // Expand breakdown aggregation (success samples only, same population
  // as segments): sub-legs are null when the sub-step never happened
  // (already-expanded) or was never stamped (legacy) — counted missing,
  // never averaged as 0.
  const expandBreakdownSummary = (() => {
    const legs = {};
    for (const name of EXPAND_BREAKDOWN_LEGS) {
      const values = successList.map((x) => num(x.expandBreakdown?.segments?.[name])).filter((v) => v !== null);
      legs[name] = { ...statsOf(values), missing: successList.length - values.length };
    }
    const headerStateCounts = { collapsed: 0, expanded: 0, missing: 0, unknown: 0 };
    const usableCounts = [];
    let withBreakdown = 0;
    for (const x of successList) {
      const b = x.expandBreakdown;
      if (b?.present === true) withBreakdown += 1;
      const hs = b?.headerState;
      if (hs === "collapsed" || hs === "expanded" || hs === "missing") headerStateCounts[hs] += 1;
      else headerStateCounts.unknown += 1;
      if (num(b?.usableTabCount) !== null) usableCounts.push(b.usableTabCount);
    }
    return {
      samples: successList.length,
      withBreakdown,
      missing: successList.length - withBreakdown,
      segments: legs,
      headerStateCounts,
      usableTabCount: statsOf(usableCounts),
      basis: "success samples only; a leg missing counts as missing (already-expanded toggle legs and unstamped legacy samples are never zero)",
    };
  })();
  const outcomes = { ready: 0, timeout: 0, error: 0, unknown: 0 };
  for (const s of list) outcomes[outcomeOf(s)] += 1;
  const dropped = Math.max(0, Math.floor(num(droppedCount) ?? 0));
  return {
    sampleCount: list.length,
    successCount: successList.length,
    nonSuccessCount: nonSuccessList.length,
    outcomes,
    retainedDroppedCount: dropped,
    retainedNote: dropped > 0 ? `summary describes the retained tail only; ${dropped} oldest timing sample(s) dropped at the retention cap` : null,
    nonSuccess: {
      count: nonSuccessList.length,
      totalMs: statsOf(nonSuccessList.map((s) => num(s.totalMs)).filter((v) => v !== null)),
      activationMs: statsOf(nonSuccessList.map((s) => num(s.derived?.activationMs)).filter((v) => v !== null)),
      note: "error/timeout samples excluded from segment/derived success stats; timeout activationMs/panelReadyPoll are truncated at the 30s readyCheck deadline, not true ready latency",
    },
    segments,
    derived,
    unattributed: statsOf(successList.map((s) => num(s.unattributedMs)).filter((v) => v !== null)),
    activationCoverage: {
      withActivation: successList.filter((s) => num(s.derived?.activationMs) !== null).length,
      missing: successList.filter((s) => num(s.derived?.activationMs) === null).length,
    },
    rpc: rpcSummary,
    byAccessKind,
    accessKindMissing: byAccessKind.unknown.count,
    dispatch: {
      verdictCounts: dispatchVerdictCounts,
      missing: dispatchMissing,
      basis: "success samples only; missing = no measured trusted-dispatch verdict (never counted as a fast verdict, never zero)",
    },
    expandBreakdown: expandBreakdownSummary,
    targetTiming: summarizeTargetTiming(list, outcomeOf),
    clockDomains: TAB_TIMING_CLOCK_DOMAINS,
    notMeasured: [...TAB_TIMING_NOT_MEASURED],
  };
}

// ---------------------------------------------------------------------------
// Scoped in-page trace (test-only): OPPORTUNISTICALLY wraps the renderer's
// existing window.piDesktop.invoke for ONE tab switch, delegating every
// call to the original untouched, and restores it afterwards. Electron
// contextBridge objects are typically FROZEN, so wrapping often fails; the
// panel DOM observer below is installed independently of invoke wrapping
// and remains usable when the bridge is frozen (invoke coverage is then
// reported unavailable for that sample, never implied). Records channel
// names and per-call durations only (never argument payloads). A
// MutationObserver records first panel present / target present / ready
// marks at DOM level, throttled to one full check per 50ms (streaming
// mutations are frequent) and disconnected as soon as the target panel
// is ready. Install/read/cleanup are separate CDP evaluates driven by
// the runner, so none of their cost lands inside the measured totalMs
// (install precedes t0; read/cleanup follow the totalMs capture, with a
// cleanup retry and unconfirmed-cleanup flagging in the runner).
// IN-SAMPLE overhead: while a switch is being measured the wrapper adds
// two performance.now() calls per invoke and the observer performs at
// most ~20 small DOM checks/sec until target-ready; this overhead is
// active inside the activation window and is itself NOT MEASURED.
// ---------------------------------------------------------------------------

function titlePatternSource(titleText) {
  return String(titleText ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?![0-9])";
}

export function tabTraceInstallScript(token, titleText) {
  const titleRe = titlePatternSource(titleText);
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const TITLE_RE = new RegExp(${JSON.stringify(titleRe)});
    const existing = window[tok];
    if (existing) return { invoke: existing.invokeTraced === true, observer: existing.observerInstalled === true };
    const rec = {
      token: tok,
      installedPerfMs: performance.now(),
      installedEpochMs: Date.now(),
      requests: [],
      callCount: 0,
      droppedCount: 0,
      invokeTraced: false,
      observerInstalled: false,
      observerDisconnectedAtPerfMs: null,
      lastCheckPerfMs: null,
      anyPresentAtPerfMs: null,
      targetPresentAtPerfMs: null,
      anyReadyAtPerfMs: null,
      targetReadyAtPerfMs: null,
      pointerEvents: [],
      pointerDroppedCount: 0,
      untrustedPointerCount: 0,
      framesPerfMs: [],
      rafInstalled: false,
      rafStoppedAtPerfMs: null,
      longtasks: [],
      longtaskObsInstalled: false,
    };
    // Store the record FIRST: panel marks must remain available even when
    // the bridge cannot be wrapped (frozen contextBridge).
    window[tok] = rec;
    const disconnectOnce = () => {
      if (rec.observer && rec.observerDisconnectedAtPerfMs === null) {
        try { rec.observer.disconnect(); } catch { /* cleanup confirms */ }
        rec.observerDisconnectedAtPerfMs = performance.now();
      }
      // Scoped frame/longtask observers ride the same lifetime: stop
      // them at target-ready so they never outlive the activation
      // window; cleanup stops anything still running on other paths.
      if (rec.longtaskObs && rec.observerDisconnectedAtPerfMs !== null) {
        try { rec.longtaskObs.disconnect(); } catch { /* diagnostic only */ }
      }
    };
    const doCheck = (force) => {
      if (rec.targetReadyAtPerfMs !== null) { disconnectOnce(); return; }
      try {
        const now0 = performance.now();
        // Throttle: during streaming, mutations arrive far faster than
        // readiness can change. One full DOM check per 50ms bounds the
        // observer cost; ready marks are quantized by this throttle in
        // addition to the read-bracket uncertainty. The read script may
        // force ONE trailing check (force=true) after totalMs capture so
        // a throttled transition is not lost; that check stamps the read
        // instant, never a backdated transition time.
        if (!force && rec.lastCheckPerfMs !== null && now0 - rec.lastCheckPerfMs < 50) return;
        rec.lastCheckPerfMs = now0;
        const panel = document.querySelector('[data-testid="subagent-transcript-tab"]');
        if (!panel) return;
        const now = performance.now();
        if (rec.anyPresentAtPerfMs === null) rec.anyPresentAtPerfMs = now;
        const text = (sel) => panel.querySelector(sel)?.textContent?.trim().replace(/\s+/g, " ").slice(0, 300) ?? "";
        // Same identity sources as the recorder's assessPanelReady
        // (workerPanelProbeExpression): panel header/ancestry text PLUS
        // the active work-panel tab label. The current panel header is
        // status text and ancestry is often absent, so the worker name
        // may exist ONLY in the active tab label (live 6/6 shape:
        // recorder ready=true, observer targetReadyAtPerfMs null).
        // TITLE_RE carries the recorder's digit boundary, so a longer
        // title sharing this prefix ("...worker 1" vs "...worker 12")
        // never satisfies identity for its prefix title.
        const panelTarget = TITLE_RE.test(text('[data-testid="subagent-panel-header"]')) || TITLE_RE.test(text('[data-testid="subagent-ancestry"]'));
        let labelTarget = false;
        if (!panelTarget) {
          const activeLabel = document.querySelector(".work-panel-tab.active .work-panel-tab-label")?.textContent?.trim().replace(/\s+/g, " ").slice(0, 300) ?? "";
          if (TITLE_RE.test(activeLabel)) {
            // Guard label-only identity against a stale/old panel: the
            // mounted panel must belong to the ACTIVE tab's own surface
            // (the work-panel-surface-<activeTabId> tabpane that hosts
            // the subagent panel), not merely coexist with a matching
            // active label while an older surface is still mounted.
            const activeTabId = document.querySelector(".work-panel-tab.active[data-work-panel-tab-id]")?.getAttribute?.("data-work-panel-tab-id") ?? null;
            let surfaceTabId = null;
            try {
              const surface = panel.closest?.("[id^='work-panel-surface-']");
              const sid = surface && typeof surface.id === "string" ? surface.id : "";
              if (sid.startsWith("work-panel-surface-")) surfaceTabId = sid.slice("work-panel-surface-".length);
            } catch { surfaceTabId = null; }
            labelTarget = activeTabId !== null && surfaceTabId !== null && surfaceTabId === activeTabId;
          }
        }
        const target = panelTarget || labelTarget;
        if (target && rec.targetPresentAtPerfMs === null) rec.targetPresentAtPerfMs = now;
        const list = panel.querySelector(".subagent-transcript-list");
        const loading = Boolean(panel.querySelector('[data-testid="subagent-history-loading"]'));
        const error = Boolean(panel.querySelector('[data-testid="subagent-history-error"]'));
        // Same hydration rule as the recorder: hydration-state "ready"
        // OR a positive data-hydration-loaded count; plus not loading
        // and no error element.
        let loadedCount = null;
        try {
          const rawLoaded = list?.getAttribute?.("data-hydration-loaded");
          const parsedLoaded = rawLoaded === null || rawLoaded === undefined ? null : Number(rawLoaded);
          loadedCount = Number.isFinite(parsedLoaded) ? parsedLoaded : null;
        } catch { loadedCount = null; }
        const hydrated = list?.getAttribute?.("data-hydration-state") === "ready" || (loadedCount !== null && loadedCount > 0);
        const ready = hydrated && !loading && !error;
        if (ready) {
          if (rec.anyReadyAtPerfMs === null) rec.anyReadyAtPerfMs = now;
          if (target && rec.targetReadyAtPerfMs === null) { rec.targetReadyAtPerfMs = now; disconnectOnce(); }
        }
      } catch { /* observer is diagnostic only */ }
    };
    const check = () => doCheck(false);
    rec.check = check;
    rec.forceCheck = () => doCheck(true);
    rec.disconnectOnce = disconnectOnce;
    // Trusted-dispatch / frame / longtask instrumentation (same scoped
    // record, same install-before-t0 / read-after-totalMs lifetime).
    // Capture listeners stamp each event as it enters document
    // propagation; bubble listeners stamp it again after target/bubble
    // handlers have run, so capture->bubble approximates the in-page
    // dispatch span a real CDP press produced. Only isTrusted events
    // are retained for the verdict (synthetic .click()/dispatchEvent
    // stamps are counted and discarded). Listeners are passive and
    // never preventDefault, so the switch path is unchanged. The rAF
    // chain only timestamps frames (no layout reads); it stops at
    // target-ready or cleanup. The longtask observer reuses the same
    // PerformanceObserver mechanism as the recorder's global one, but
    // scoped to this window and disconnected at target-ready.
    try {
      const stamp = (ev, phase) => {
        try {
          const at = performance.now();
          const ts = typeof ev.timeStamp === "number" && Number.isFinite(ev.timeStamp) ? ev.timeStamp : null;
          const type = typeof ev.type === "string" ? ev.type : "";
          if (ev.isTrusted !== true) { rec.untrustedPointerCount += 1; return; }
          let entry = ts !== null ? rec.pointerEvents.find((e) => e.type === type && e.eventTimeStampMs === ts) : undefined;
          if (!entry) {
            entry = {
              type,
              trusted: true,
              eventTimeStampMs: ts,
              x: typeof ev.clientX === "number" ? ev.clientX : null,
              y: typeof ev.clientY === "number" ? ev.clientY : null,
              captureAtPerfMs: phase === "capture" ? at : null,
              bubbleAtPerfMs: phase === "bubble" ? at : null,
              _phase: phase,
            };
            const t = ev.target;
            try {
              entry.targetDesc = t ? String(t.tagName ?? "?").toLowerCase() + "." + String(t.getAttribute?.("class") ?? "").trim().split(/\s+/).slice(0, 3).join(".") : null;
            } catch { entry.targetDesc = null; }
            if (rec.pointerEvents.length < 64) rec.pointerEvents.push(entry);
            else rec.pointerDroppedCount += 1;
          } else if (phase === "capture") {
            entry.captureAtPerfMs = at;
            entry._phase = "both";
          } else {
            entry.bubbleAtPerfMs = at;
            entry._phase = "both";
          }
          if (entry._phase === "capture" && phase === "bubble") entry._phase = "both";
        } catch { /* dispatch stamps are diagnostic only */ }
      };
      const onCapture = (ev) => stamp(ev, "capture");
      const onBubble = (ev) => stamp(ev, "bubble");
      rec._onPointerCapture = onCapture;
      rec._onPointerBubble = onBubble;
      if (typeof document.addEventListener === "function") {
        for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click"]) {
          document.addEventListener(type, onCapture, { capture: true, passive: true });
          document.addEventListener(type, onBubble, { capture: false, passive: true });
        }
        rec.pointerListenersInstalled = true;
      }
    } catch { rec.pointerListenersInstalled = false; }
    try {
      if (typeof PerformanceObserver === "function") {
        rec.longtaskObs = new PerformanceObserver((list) => {
          try {
            for (const e of list.getEntries()) {
              if (rec.longtasks.length < 32) rec.longtasks.push({ startPerfMs: e.startTime, durationMs: e.duration });
            }
          } catch { /* diagnostic only */ }
        });
        rec.longtaskObs.observe({ entryTypes: ["longtask"] });
        rec.longtaskObsInstalled = true;
      }
    } catch { rec.longtaskObsInstalled = false; }
    try {
      if (typeof requestAnimationFrame === "function") {
        const rafStep = (t) => {
          try {
            if (typeof t === "number") rec.framesPerfMs.push(t);
            if (rec.framesPerfMs.length > 600) rec.framesPerfMs.splice(0, rec.framesPerfMs.length - 600);
            if (rec._rafStopped === true || rec.targetReadyAtPerfMs !== null) {
              if (rec.rafStoppedAtPerfMs === null) rec.rafStoppedAtPerfMs = performance.now();
              return;
            }
            requestAnimationFrame(rafStep);
          } catch { /* diagnostic only */ }
        };
        rec._rafStep = rafStep;
        requestAnimationFrame(rafStep);
        rec.rafInstalled = true;
      }
    } catch { rec.rafInstalled = false; }
    // Invoke wrapping is opportunistic and verified: only claim coverage
    // when the assignment actually stuck. A frozen contextBridge makes
    // this fail silently; panel marks above remain fully usable.
    try {
      const bridge = window.piDesktop;
      if (bridge && typeof bridge.invoke === "function" && bridge.invoke.__hspTabTrace !== true) {
        const original = bridge.invoke;
        const wrapped = async (...args) => {
          rec.callCount += 1;
          const entry = {
            seq: rec.callCount,
            channel: typeof args[0] === "string" ? args[0].slice(0, 160) : null,
            startedPerfMs: performance.now(),
            durationMs: null,
            outcome: null,
            okFalse: false,
          };
          if (rec.requests.length < ${TAB_TRACE_MAX_RECORDS}) rec.requests.push(entry); else rec.droppedCount += 1;
          const started = performance.now();
          try {
            const result = await original(...args);
            entry.durationMs = Math.round((performance.now() - started) * 1000) / 1000;
            entry.okFalse = Boolean(result && result.ok === false);
            entry.outcome = entry.okFalse ? "rejected" : "resolved";
            return result;
          } catch (error) {
            entry.durationMs = Math.round((performance.now() - started) * 1000) / 1000;
            entry.outcome = "rejected";
            throw error;
          }
        };
        wrapped.__hspTabTrace = true;
        try { bridge.invoke = wrapped; } catch { /* frozen bridge: invokeTraced stays false */ }
        if (bridge.invoke === wrapped) {
          rec.original = original;
          rec.wrapped = wrapped;
          rec.invokeTraced = true;
        }
      }
    } catch { rec.invokeTraced = false; }
    try {
      if (typeof MutationObserver === "function" && document.documentElement) {
        rec.observer = new MutationObserver(check);
        rec.observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
        rec.observerInstalled = true;
      }
    } catch { rec.observerInstalled = false; }
    check();
    return { invoke: rec.invokeTraced === true, observer: rec.observerInstalled === true };
  })()`;
}

export function tabTraceReadScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const rec = window[tok];
    if (!rec) return null;
    // Trailing observation on read: if the last mutation arrived inside
    // the 50ms throttle window, run one forced full check now so a ready
    // transition is not lost. Any mark taken here is stamped at this
    // read instant (an upper bound on the transition), never backdated
    // to the unobserved mutation time.
    if (rec.observerInstalled === true && rec.targetReadyAtPerfMs === null && typeof rec.forceCheck === "function") {
      try { rec.forceCheck(); } catch { /* observer is diagnostic only */ }
    }
    return {
      token: rec.token,
      readPerfMs: performance.now(),
      readEpochMs: Date.now(),
      installedPerfMs: rec.installedPerfMs ?? null,
      invokeTraced: rec.invokeTraced === true,
      requests: rec.requests.slice(0, ${TAB_TRACE_MAX_RECORDS}).map((r) => ({ ...r })),
      callCount: rec.callCount ?? 0,
      droppedCount: rec.droppedCount ?? 0,
      observerInstalled: rec.observerInstalled === true,
      observerDisconnectedAtPerfMs: rec.observerDisconnectedAtPerfMs ?? null,
      anyPresentAtPerfMs: rec.anyPresentAtPerfMs ?? null,
      targetPresentAtPerfMs: rec.targetPresentAtPerfMs ?? null,
      anyReadyAtPerfMs: rec.anyReadyAtPerfMs ?? null,
      targetReadyAtPerfMs: rec.targetReadyAtPerfMs ?? null,
      pointerEvents: (rec.pointerEvents ?? []).map((e) => ({
        type: e.type ?? null,
        trusted: e.trusted === true,
        eventTimeStampMs: e.eventTimeStampMs ?? null,
        captureAtPerfMs: e.captureAtPerfMs ?? null,
        bubbleAtPerfMs: e.bubbleAtPerfMs ?? null,
        captureDelayMs: e.eventTimeStampMs !== null && e.eventTimeStampMs !== undefined && e.captureAtPerfMs !== null && e.captureAtPerfMs !== undefined
          ? Math.round((e.captureAtPerfMs - e.eventTimeStampMs) * 1000) / 1000 : null,
        dispatchSpanMs: e.captureAtPerfMs !== null && e.captureAtPerfMs !== undefined && e.bubbleAtPerfMs !== null && e.bubbleAtPerfMs !== undefined
          ? Math.round((e.bubbleAtPerfMs - e.captureAtPerfMs) * 1000) / 1000 : null,
        x: e.x ?? null,
        y: e.y ?? null,
        targetDesc: e.targetDesc ?? null,
      })),
      pointerDroppedCount: rec.pointerDroppedCount ?? 0,
      untrustedPointerCount: rec.untrustedPointerCount ?? 0,
      pointerListenersInstalled: rec.pointerListenersInstalled === true,
      framesPerfMs: (rec.framesPerfMs ?? []).slice(),
      rafInstalled: rec.rafInstalled === true,
      rafStoppedAtPerfMs: rec.rafStoppedAtPerfMs ?? null,
      longtasks: (rec.longtasks ?? []).slice(0, 32).map((t) => ({ startPerfMs: t.startPerfMs ?? null, durationMs: t.durationMs ?? null })),
      longtaskObsInstalled: rec.longtaskObsInstalled === true,
    };
  })()`;
}

export function tabTraceCleanupScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const rec = window[tok];
    if (!rec) return { invokeRestored: true, observerDisconnected: true, listenersRemoved: true, remaining: false };
    let observerDisconnected = false;
    try { rec.observer?.disconnect?.(); observerDisconnected = true; } catch { observerDisconnected = rec.observerDisconnectedAtPerfMs !== null; }
    if (!rec.observer) observerDisconnected = true;
    let listenersRemoved = false;
    try {
      rec._rafStopped = true;
      try { rec.longtaskObs?.disconnect?.(); } catch { /* reported below via remaining */ }
      if (typeof document.removeEventListener === "function" && rec._onPointerCapture) {
        for (const type of ["pointerdown", "pointerup", "mousedown", "mouseup", "click"]) {
          document.removeEventListener(type, rec._onPointerCapture, { capture: true });
          document.removeEventListener(type, rec._onPointerBubble, { capture: false });
        }
      }
      listenersRemoved = true;
    } catch { listenersRemoved = false; }
    let invokeRestored = true;
    if (rec.invokeTraced) {
      const bridge = window.piDesktop;
      invokeRestored = false;
      if (bridge && bridge.invoke === rec.wrapped) {
        try { bridge.invoke = rec.original; } catch { /* reported via invokeRestored below */ }
        invokeRestored = bridge.invoke === rec.original;
      } else if (bridge) {
        invokeRestored = bridge.invoke === rec.original;
      }
    }
    delete window[tok];
    return { invokeRestored, observerDisconnected, listenersRemoved, remaining: Boolean(window[tok]) };
  })()`;
}

function unionMs(intervals) {
  const list = intervals.filter((i) => i && i[1] >= i[0]).sort((a, b) => a[0] - b[0]);
  let total = 0;
  let cur = null;
  for (const [lo, hi] of list) {
    if (!cur) { cur = [lo, hi]; continue; }
    if (lo <= cur[1]) cur[1] = Math.max(cur[1], hi);
    else { total += cur[1] - cur[0]; cur = [lo, hi]; }
  }
  if (cur) total += cur[1] - cur[0];
  return Math.round(total * 1000) / 1000;
}

/**
 * Pure assessment of one traced switch. Invoke coverage and panel-mark
 * coverage are assessed INDEPENDENTLY: a frozen contextBridge yields
 * `invokeInstalled:false` (RPC spans NOT MEASURED, missing[] says so)
 * while panel marks from the observer remain usable. `cleaned` null (no
 * cleanup response, e.g. the cleanup evaluate itself failed) is flagged
 * explicitly — the in-page trace may then remain installed — and the
 * runner retries cleanup once before recording that. `activationWindowMs`
 * is {startMs,endMs} on the harness (node-Date.now) clock; `uncertaintyMs`
 * is the paired-read bracket width. Overlap classes: "proven-overlap"
 * (intersects under every shift within uncertainty), "borderline",
 * "no-overlap", "unknown-no-activation-window".
 */
export function assessTabTrace({ invokeInstalled = null, installed = null, cleaned = null, cleanedAttempts = null, read = null, activationWindowMs = null, pointerDoneMs = null, uncertaintyMs = 0 } = {}) {
  const unc = Math.max(0, num(uncertaintyMs) ?? 0);
  const invokeOk = (invokeInstalled ?? installed) === true;
  const cleanedNorm = cleaned && typeof cleaned === "object"
    ? {
        invokeRestored: (cleaned.invokeRestored ?? cleaned.restored) === true,
        observerDisconnected: cleaned.observerDisconnected === true,
        listenersRemoved: cleaned.listenersRemoved === true,
        remaining: cleaned.remaining === true,
      }
    : null;
  const missing = [];
  if (!invokeOk) missing.push("invoke trace unavailable (contextBridge frozen, bridge missing, or install refused): RPC/Host spans NOT MEASURED for this sample; panel DOM marks remain usable when the observer installed");
  const base = {
    coverage: "unavailable",
    invokeInstalled: invokeOk,
    observerInstalled: read && typeof read === "object" ? read.observerInstalled === true : null,
    cleaned: cleanedNorm,
    cleanedAttempts: num(cleanedAttempts),
    uncertaintyMs: unc,
    inSampleOverhead: TAB_TRACE_IN_SAMPLE_OVERHEAD,
    clockDomain: TAB_TIMING_CLOCK_DOMAINS.invokePlacement,
    spans: [],
    provenOverlapWallMs: null,
    borderlineWallMs: null,
    provenDurationSumMs: null,
    requestCount: 0,
    rejectedCount: 0,
    unsettledCount: 0,
    droppedCount: 0,
    panelMarks: null,
    dispatch: null,
    missing,
  };
  if (!read || typeof read !== "object") {
    return {
      ...base,
      missing: [...missing, "trace read unavailable: panel marks and invoke spans NOT MEASURED for this sample"],
    };
  }
  const offset = num(read.readEpochMs) !== null && num(read.readPerfMs) !== null ? read.readEpochMs - read.readPerfMs : null;
  const win = activationWindowMs && num(activationWindowMs.startMs) !== null && num(activationWindowMs.endMs) !== null
    ? { startMs: activationWindowMs.startMs, endMs: activationWindowMs.endMs }
    : null;
  const spans = invokeOk ? (Array.isArray(read.requests) ? read.requests : []).map((r) => {
    const startedPerfMs = num(r.startedPerfMs);
    const durationMs = num(r.durationMs);
    const startEpochMs = startedPerfMs !== null && offset !== null ? Math.round((startedPerfMs + offset) * 1000) / 1000 : null;
    const unsettled = durationMs === null;
    const endEpochMs = startEpochMs === null ? null : unsettled ? read.readEpochMs : Math.round((startEpochMs + durationMs) * 1000) / 1000;
    let overlap = "unknown-no-activation-window";
    if (win && startEpochMs !== null && endEpochMs !== null) {
      const nominal = startEpochMs <= win.endMs && endEpochMs >= win.startMs;
      const proven = startEpochMs + unc <= win.endMs && endEpochMs - unc >= win.startMs;
      const possible = startEpochMs - unc <= win.endMs && endEpochMs + unc >= win.startMs;
      overlap = proven ? "proven-overlap" : nominal || possible ? "borderline" : "no-overlap";
    }
    return {
      seq: r.seq ?? null,
      channel: typeof r.channel === "string" ? r.channel : null,
      startedPerfMs,
      startEpochMs,
      endEpochMs,
      durationMs,
      outcome: r.outcome ?? null,
      okFalse: r.okFalse === true,
      unsettled,
      overlap,
    };
  }) : [];
  const provenIntervals = spans.filter((s) => s.overlap === "proven-overlap" && !s.unsettled).map((s) => [s.startEpochMs, s.endEpochMs]);
  const borderlineIntervals = spans.filter((s) => s.overlap === "borderline").map((s) => [s.startEpochMs, s.endEpochMs]);
  const toEpoch = (perf) => (num(perf) !== null && offset !== null ? Math.round((perf + offset) * 1000) / 1000 : null);
  const afterPointer = (perf) => {
    const at = toEpoch(perf);
    return at !== null && num(pointerDoneMs) !== null ? Math.round((at - pointerDoneMs) * 1000) / 1000 : null;
  };
  const panelMarks = {
    observerInstalled: read.observerInstalled === true,
    observerDisconnectedAtPerfMs: num(read.observerDisconnectedAtPerfMs),
    anyPresentAfterPointerMs: afterPointer(read.anyPresentAtPerfMs),
    targetPresentAfterPointerMs: afterPointer(read.targetPresentAtPerfMs),
    anyReadyAfterPointerMs: afterPointer(read.anyReadyAtPerfMs),
    targetReadyAfterPointerMs: afterPointer(read.targetReadyAtPerfMs),
    uncertaintyMs: unc,
    basis: read.observerInstalled === true
      ? "MutationObserver DOM marks using the recorder identity sources (panel header/ancestry plus active tab label bound to the active tab surface; digit-boundary title match) and recorder hydration rule (ready state or loadedCount>0); 50ms-throttled checks with one trailing forced check at read time stamped at the read instant, disconnects on target-ready; converted via paired-read bracket; +/- uncertaintyMs plus up to 50ms throttle quantization; DOM marks are NOT paint"
      : "observer unavailable: target-visible/ready marks NOT MEASURED for this sample",
  };
  if (read.observerInstalled !== true) missing.push("panel MutationObserver unavailable: target-visible/ready marks NOT MEASURED");
  if (cleanedNorm === null) {
    missing.push(`cleanup unconfirmed (no cleanup response after ${num(cleanedAttempts) ?? "unknown"} attempt(s)): in-page trace may remain installed`);
  } else {
    if (cleanedNorm.invokeRestored !== true || cleanedNorm.remaining !== false) missing.push(`cleanup incomplete: invokeRestored=${cleanedNorm.invokeRestored} remaining=${cleanedNorm.remaining}`);
    if (cleanedNorm.observerDisconnected !== true) missing.push("cleanup incomplete: panel observer disconnect unconfirmed");
  }
  if (!win) missing.push("activation window stamps absent: invoke overlap class is unknown");
  if (invokeOk && (read.droppedCount ?? 0) > 0) missing.push(`invoke trace dropped ${(read.droppedCount ?? 0)} record(s) over capacity`);
  if (spans.some((s) => s.unsettled)) missing.push("one or more invokes unsettled at read time; excluded from provenOverlapWallMs (true end unknown) and span end shown is the read instant");
  // Trusted-dispatch decomposition (perf-domain deltas; only the
  // before-dispatch leg crosses clocks via the paired-read bracket).
  const rawPointerEvents = Array.isArray(read.pointerEvents) ? read.pointerEvents : null;
  const trustedEvents = (rawPointerEvents ?? [])
    .filter((e) => e && e.trusted === true && num(e.eventTimeStampMs) !== null)
    .sort((a, b) => num(a.eventTimeStampMs) - num(b.eventTimeStampMs));
  // Target identity for the press: the helper's stable-ready stamp
  // carries the exact verified press point (rect.x/rect.y = the
  // coordinates realClick received). The runner passes it via
  // targetPointMs below; events are accepted only when their
  // coordinates match it. When no target point is known, NO event is
  // accepted as the target click (legs stay null) — a first trusted
  // click in the trace window may be the dock-expand header toggle.
  const targetPoint = activationWindowMs && activationWindowMs.targetPoint && num(activationWindowMs.targetPoint.x) !== null && num(activationWindowMs.targetPoint.y) !== null
    ? { x: activationWindowMs.targetPoint.x, y: activationWindowMs.targetPoint.y }
    : null;
  const inPointerWindow = (e) => {
    if (!win || offset === null || num(e.eventTimeStampMs) === null) return false;
    const atEpochMs = e.eventTimeStampMs + offset;
    return atEpochMs >= win.startMs - unc && (pointerDoneMs === null || num(pointerDoneMs) === null || atEpochMs <= num(pointerDoneMs) + unc);
  };
  const matchesTarget = (e) => {
    if (!targetPoint || num(e.x) === null || num(e.y) === null) return false;
    return Math.abs(num(e.x) - targetPoint.x) <= 2 && Math.abs(num(e.y) - targetPoint.y) <= 2;
  };
  const targetTrustedEvents = trustedEvents.filter((e) => inPointerWindow(e) && matchesTarget(e));
  const firstTrusted = targetTrustedEvents[0] ?? null;
  const clickTrusted = targetTrustedEvents.find((e) => e.type === "click") ?? null;
  const targetRejection = trustedEvents.length === 0
    ? "trusted pointer/click dispatch NOT MEASURED for this sample (no isTrusted events in the trace window; listeners unavailable, installed late, or the press never reached the page)"
    : trustedEvents.some((e) => e.type === "click") && trustedEvents.length > targetTrustedEvents.length
      ? "trusted click(s) observed but none accepted as the target press (outside pointerCall->pointerDone window within uncertainty, or coordinates do not match the verified stable-ready press point): target dispatch NOT MEASURED, no leg inferred"
      : "no trusted target click accepted (missing target point, outside the pointer window, or coordinates do not match the verified press point): target dispatch NOT MEASURED, no leg inferred";
  const targetReadyPerf = num(read.targetReadyAtPerfMs);
  const pointerCallMs = win ? win.startMs : null;
  let beforeDispatchMs = null;
  if (firstTrusted && pointerCallMs !== null && offset !== null) {
    const raw = Math.round((firstTrusted.eventTimeStampMs + offset - pointerCallMs) * 1000) / 1000;
    if (raw >= 0) beforeDispatchMs = raw;
    else missing.push("trusted dispatch timestamps precede pointerCall by " + (-raw) + "ms (outside the " + unc + "ms bracket): before-dispatch leg NOT MEASURED for this sample");
  }
  const spanFrom = (a, b) => (num(a) !== null && num(b) !== null ? Math.round((num(b) - num(a)) * 1000) / 1000 : null);
  let duringDispatchMs = clickTrusted && firstTrusted
    ? (num(clickTrusted.bubbleAtPerfMs) !== null && num(firstTrusted.captureAtPerfMs) !== null
      ? spanFrom(firstTrusted.captureAtPerfMs, clickTrusted.bubbleAtPerfMs)
      : num(clickTrusted.dispatchSpanMs))
    : null;
  // Invalid legacy values reject AT SOURCE: a negative span (e.g. the
  // ready mark stamped before the click) is not a duration. The
  // observation is kept as evidence — the raw marks stay in the read /
  // panelMarks and the rejection is named in missing[] — but no leg is
  // manufactured from it, so coverage/verdict can never read "measured"
  // off a negative. Same guard for the derived click->ready span below.
  const invalidLegacySpans = [];
  const nonNegative = (name, v) => {
    if (v !== null && v < 0) { invalidLegacySpans.push(`${name}=${v}ms`); return null; }
    return v;
  };
  duringDispatchMs = nonNegative("duringDispatchMs", duringDispatchMs);
  let afterDispatchToReadyMs = targetReadyPerf !== null && clickTrusted
    ? (num(clickTrusted.bubbleAtPerfMs) !== null ? spanFrom(clickTrusted.bubbleAtPerfMs, targetReadyPerf) : spanFrom(clickTrusted.eventTimeStampMs, targetReadyPerf))
    : null;
  afterDispatchToReadyMs = nonNegative("afterDispatchToReadyMs", afterDispatchToReadyMs);
  const framesSorted = (Array.isArray(read.framesPerfMs) ? read.framesPerfMs.map(num).filter((v) => v !== null) : []).sort((a, b) => a - b);
  const nextFrameAfterMs = (refPerf) => {
    const ref = num(refPerf);
    if (ref === null || !framesSorted.length) return null;
    const hit = framesSorted.find((f) => f >= ref);
    return hit === undefined ? null : Math.round((hit - ref) * 1000) / 1000;
  };
  const windowEndPerf = targetReadyPerf ?? num(read.readPerfMs);
  let maxFrameGapInWindowMs = null;
  if (firstTrusted && windowEndPerf !== null) {
    const inWin = framesSorted.filter((f) => f >= firstTrusted.eventTimeStampMs && f <= windowEndPerf);
    for (let i = 1; i < inWin.length; i += 1) {
      const gap = Math.round((inWin[i] - inWin[i - 1]) * 1000) / 1000;
      if (maxFrameGapInWindowMs === null || gap > maxFrameGapInWindowMs) maxFrameGapInWindowMs = gap;
    }
  }
  const longtasksInWindow = (Array.isArray(read.longtasks) ? read.longtasks : [])
    .filter((t) => t && num(t.startPerfMs) !== null && firstTrusted && num(t.startPerfMs) >= firstTrusted.eventTimeStampMs && (windowEndPerf === null || num(t.startPerfMs) <= windowEndPerf));
  const cleanupConfirmed = cleanedNorm !== null && cleanedNorm.listenersRemoved === true && cleanedNorm.remaining === false;
  if (!cleanupConfirmed) {
    // Unconfirmed cleanup: the trace may still be installed and its
    // stamps are not a sealed measurement — manufacture no legs.
    beforeDispatchMs = null;
    duringDispatchMs = null;
    afterDispatchToReadyMs = null;
  }
  const legs = [
    { key: "before-trusted-dispatch", ms: beforeDispatchMs },
    { key: "during-dispatch-handlers", ms: duringDispatchMs },
    { key: "after-dispatch-to-panel-ready", ms: afterDispatchToReadyMs },
  ];
  let dispatchVerdict = "unknown-missing-data";
  if (legs.every((l) => l.ms !== null)) {
    const sortedLegs = [...legs].sort((a, b) => b.ms - a.ms);
    const dominant = sortedLegs[0];
    const second = sortedLegs[1];
    if (dominant.ms >= 100 && dominant.ms >= 2 * Math.max(0, second.ms)) dispatchVerdict = dominant.key;
    else dispatchVerdict = "no-single-dominant-segment";
  }
  const allLegsPresent = legs.every((l) => l.ms !== null);
  const dispatchCoverage = allLegsPresent ? "measured" : "unavailable";
  if (!allLegsPresent) {
    missing.push(targetRejection + " (before=" + beforeDispatchMs + " during=" + duringDispatchMs + " after=" + afterDispatchToReadyMs + "): verdict unknown-missing-data, never inferred");
  }
  if (cleanedNorm && cleanedNorm.listenersRemoved !== true) missing.push("cleanup incomplete: pointer/click listeners removal unconfirmed");
  if ((read.pointerDroppedCount ?? 0) > 0) missing.push("pointer/click trace dropped " + read.pointerDroppedCount + " stamp(s) over capacity");
  const pressToClickMs = !cleanupConfirmed ? null : (clickTrusted && firstTrusted ? spanFrom(firstTrusted.eventTimeStampMs, clickTrusted.eventTimeStampMs) : null);
  const clickToTargetReadyMs = !cleanupConfirmed ? null : nonNegative("clickToTargetReadyMs", targetReadyPerf !== null && clickTrusted ? spanFrom(clickTrusted.eventTimeStampMs, targetReadyPerf) : null);
  const derivedOrNull = (v) => (!cleanupConfirmed ? null : v);
  const dispatch = {
    coverage: dispatchCoverage,
    cleanupConfirmed,
    targetPoint: targetPoint,
    acceptedEventCount: targetTrustedEvents.length,
    rejectedTrustedEventCount: trustedEvents.length - targetTrustedEvents.length,
    acceptedEventTypes: targetTrustedEvents.map((e) => e.type),
    listenersInstalled: read.pointerListenersInstalled === true,
    untrustedCount: num(read.untrustedPointerCount),
    droppedCount: num(read.pointerDroppedCount),
    eventTypes: trustedEvents.map((e) => e.type),
    firstTrustedType: firstTrusted?.type ?? null,
    firstTrustedAtPerfMs: num(firstTrusted?.eventTimeStampMs),
    clickAtPerfMs: num(clickTrusted?.eventTimeStampMs),
    clickCaptureDelayMs: derivedOrNull(num(clickTrusted?.captureDelayMs) ?? spanFrom(clickTrusted?.eventTimeStampMs, clickTrusted?.captureAtPerfMs)),
    clickDispatchSpanMs: derivedOrNull(num(clickTrusted?.dispatchSpanMs)),
    beforeDispatchMs,
    pressToClickMs,
    duringDispatchMs,
    afterDispatchToReadyMs,
    clickToTargetReadyMs,
    nextFrameAfterClickMs: derivedOrNull(clickTrusted ? nextFrameAfterMs(clickTrusted.eventTimeStampMs) : null),
    nextFrameAfterTargetReadyMs: derivedOrNull(nextFrameAfterMs(targetReadyPerf)),
    maxFrameGapInWindowMs: derivedOrNull(maxFrameGapInWindowMs),
    frameCountInTrace: framesSorted.length,
    longtasksInWindow: cleanupConfirmed ? {
      count: longtasksInWindow.length,
      maxDurationMs: longtasksInWindow.length ? Math.max(...longtasksInWindow.map((t) => num(t.durationMs) ?? 0)) : null,
      totalDurationMs: longtasksInWindow.length ? Math.round(longtasksInWindow.reduce((a, t) => a + (num(t.durationMs) ?? 0), 0) * 1000) / 1000 : null,
      observerInstalled: read.longtaskObsInstalled === true,
    } : {
      count: null,
      maxDurationMs: null,
      totalDurationMs: null,
      observerInstalled: read.longtaskObsInstalled === true,
    },
    verdict: dispatchVerdict,
    verdictBasis: "diagnostic only (not a budget gate): a leg dominates only when >=100ms and >=2x the next leg; any missing leg -> unknown-missing-data; next-frame values are rAF timestamps (frame callback time), NOT paint/compositor output",
    uncertaintyMs: unc,
  };
  if (invalidLegacySpans.length) {
    missing.push(`invalid legacy dispatch span(s) rejected at source (${invalidLegacySpans.join(", ")}): negative duration is not a leg; raw marks retained as evidence, coverage/verdict never measured off it`);
  }
  const coverage = missing.length === 0 ? "measured"
    : (invokeOk || read.observerInstalled === true) ? "partial"
    : "unavailable";
  return {
    ...base,
    coverage,
    observerInstalled: read.observerInstalled === true,
    spans,
    spanCount: spans.length,
    provenOverlapWallMs: unionMs(provenIntervals),
    borderlineWallMs: unionMs(borderlineIntervals),
    provenDurationSumMs: Math.round(spans.filter((s) => s.overlap === "proven-overlap").reduce((a, s) => a + (s.durationMs ?? 0), 0) * 1000) / 1000,
    requestCount: invokeOk ? (read.callCount ?? spans.length) : 0,
    rejectedCount: spans.filter((s) => s.outcome === "rejected").length,
    unsettledCount: spans.filter((s) => s.unsettled).length,
    droppedCount: invokeOk ? (read.droppedCount ?? 0) : 0,
    panelMarks,
    dispatch,
    missing,
  };
}

/**
 * Actual click surface from verified helper phases only. The helper's
 * realClickIn label on the stable-ready stamp is "dock-row-open:<title>"
 * (dock path) or "task-card-open:<title>" (card path); a runner may pass
 * the same label or the bare "dock"/"card" kind. Title text is never
 * retained — only the kind is returned. Anything else is "unknown"
 * (counted missing downstream, never merged into a real surface).
 */
export const TAB_CLICK_SURFACES = Object.freeze(["dock", "card"]);
export function classifyTabClickSurface(surface) {
  if (typeof surface !== "string") return "unknown";
  const s = surface.trim();
  // Delimiter-exact: the helper label is "<kind>-open:<title>", so a
  // bare kind or "<kind>-open:" followed by a non-empty title only.
  // A longer unrelated label sharing the prefix ("dock-row-opened…")
  // must not classify as the dock surface.
  if (s === "dock" || (s.startsWith("dock-row-open:") && s.length > "dock-row-open:".length)) return "dock";
  if (s === "card" || (s.startsWith("task-card-open:") && s.length > "task-card-open:".length)) return "card";
  return "unknown";
}
// Perf-domain span from the accepted trusted target click to an
// observer mark. Rejects (to null + reason, never clamped) a missing
// endpoint or a negative span: a mark stamped before the click (e.g. a
// pre-activated target panel already mounted when the trace installed)
// is not click-attributable latency, and any existing negative
// click-anchored ready derived value is likewise refused rather than
// reported as a duration.
function perfSpanFromClick(clickAtPerfMs, markPerfMs, clickName, markName, rejectedReasons) {
  const click = num(clickAtPerfMs);
  const mark = num(markPerfMs);
  if (click === null) { rejectedReasons.push(`${clickName} absent: ${markName} span NOT MEASURED`); return null; }
  if (mark === null) { rejectedReasons.push(`${markName} absent: span NOT MEASURED for this sample`); return null; }
  const ms = Math.round((mark - click) * 1000) / 1000;
  if (ms < 0) {
    rejectedReasons.push(`${markName} precedes ${clickName} by ${-ms}ms (pre-click/pre-activated stamp, incl. negative derived values): span rejected, never clamped`);
    return null;
  }
  return ms;
}

/**
 * Bounded diagnostic-only click -> target DOM timing for ONE traced
 * switch, from the assessTabTrace result (trusted identity already
 * verified there: isTrusted, inside pointerCall->pointerDone within
 * the bracket, at the verified press point) plus the raw perf stamps
 * it retained. No new collection: read fields are the existing
 * targetPresentAtPerfMs / targetReadyAtPerfMs observer marks.
 * - clickToTargetPresentMs: trusted click -> target DOM presence
 * - clickToTargetReadyMs: trusted click -> target hydration ready
 * Both are perf-domain deltas (bracket uncertainty does not enter a
 * same-clock delta; it is carried for context). Neither is a React
 * commit nor a paint instant. Unconfirmed cleanup (see assessTabTrace
 * dispatch.cleanupConfirmed) rejects both spans: the trace may still
 * be installed and its stamps are not a sealed measurement.
 * Legacy negative ready spans are already rejected at source in
 * assessTabTrace (null + missing[]); a negative still seen here on a
 * foreign/hand-built trace likewise refuses the ready leg, never
 * reported. panelMarks.*AfterPointerMs negatives are pointerDone-
 * anchored (mark between click and pointer-done) and never refuse a
 * click span; pre-click marks are rejected by the perf spans below.
 */
export function assessTargetTiming({ trace = null, read = null } = {}) {
  const rejectedReasons = [];
  const block = (reason) => ({ coverage: "unavailable", clickToTargetPresentMs: null, clickToTargetReadyMs: null, clickAtPerfMs: null, targetPresentAtPerfMs: null, targetReadyAtPerfMs: null, uncertaintyMs: null, rejectedReasons: [reason], basis: "diagnostic only (not a budget gate): perf-domain spans from the accepted trusted target click to observer DOM present/ready marks; neither span is a React commit or paint; pre-click stamps (incl. negative derived values), missing stamps and unconfirmed cleanup reject to null, never clamped or zeroed" });
  if (!trace || typeof trace !== "object") return block("trace assessment absent: target timing NOT MEASURED");
  if (!read || typeof read !== "object") return block("trace read absent: target timing NOT MEASURED");
  const dispatch = trace.dispatch && typeof trace.dispatch === "object" ? trace.dispatch : null;
  const cleanupConfirmed = dispatch?.cleanupConfirmed === true;
  if (!cleanupConfirmed) return block("cleanup unconfirmed: in-page trace may remain installed, stamps are not a sealed measurement");
  const clickAtPerfMs = num(dispatch?.clickAtPerfMs);
  if (clickAtPerfMs === null) return block("no accepted trusted target click (isTrusted, pointer-window and press-point identity unverified): target timing NOT MEASURED");
  const observerInstalled = read.observerInstalled === true && trace.observerInstalled === true;
  if (!observerInstalled) return block("panel observer unavailable: target present/ready marks NOT MEASURED");
  const targetPresentAtPerfMs = num(read.targetPresentAtPerfMs);
  const targetReadyAtPerfMs = num(read.targetReadyAtPerfMs);
  // Foreign/hand-built traces only (assessTabTrace now rejects these at
  // source): a negative click-anchored ready span refuses the ready leg.
  const negativeReadyDerived = ["afterDispatchToReadyMs", "clickToTargetReadyMs"]
    .filter((key) => { const v = num(dispatch[key]); return v !== null && v < 0; })
    .map((key) => `dispatch.${key}=${num(dispatch[key])}ms`);
  const clickToTargetPresentMs = perfSpanFromClick(clickAtPerfMs, targetPresentAtPerfMs, "accepted trusted click", "targetPresentAtPerfMs", rejectedReasons);
  let clickToTargetReadyMs = perfSpanFromClick(clickAtPerfMs, targetReadyAtPerfMs, "accepted trusted click", "targetReadyAtPerfMs", rejectedReasons);
  if (negativeReadyDerived.length) {
    clickToTargetReadyMs = null;
    rejectedReasons.push(`negative derived value (${negativeReadyDerived.join(", ")}): ready span rejected, never reported`);
  }
  // Present must not follow ready: an out-of-order observer pair is
  // invalid data, not a hydration story.
  if (clickToTargetPresentMs !== null && clickToTargetReadyMs !== null && targetPresentAtPerfMs !== null && targetReadyAtPerfMs !== null && targetReadyAtPerfMs < targetPresentAtPerfMs) {
    rejectedReasons.push("targetReadyAtPerfMs precedes targetPresentAtPerfMs: observer pair out of order, both spans rejected");
    return { coverage: "unavailable", clickToTargetPresentMs: null, clickToTargetReadyMs: null, clickAtPerfMs, targetPresentAtPerfMs, targetReadyAtPerfMs, uncertaintyMs: num(trace.uncertaintyMs) ?? num(dispatch.uncertaintyMs), rejectedReasons, basis: "diagnostic only (not a budget gate): perf-domain spans from the accepted trusted target click to observer DOM present/ready marks; neither span is a React commit or paint; pre-click stamps (incl. negative derived values), missing stamps and unconfirmed cleanup reject to null, never clamped or zeroed" };
  }
  const coverage = clickToTargetPresentMs !== null || clickToTargetReadyMs !== null ? "measured" : "unavailable";
  return {
    coverage,
    clickToTargetPresentMs,
    clickToTargetReadyMs,
    clickAtPerfMs,
    targetPresentAtPerfMs,
    targetReadyAtPerfMs,
    uncertaintyMs: num(trace.uncertaintyMs) ?? num(dispatch.uncertaintyMs),
    rejectedReasons,
    basis: "diagnostic only (not a budget gate): perf-domain spans from the accepted trusted target click to observer DOM present/ready marks; neither span is a React commit or paint; pre-click stamps (incl. negative derived values), missing stamps and unconfirmed cleanup reject to null, never clamped or zeroed",
  };
}

function targetTimingGroup(samples) {
  const present = samples.map((s) => num(s?.rpc?.targetTiming?.clickToTargetPresentMs)).filter((v) => v !== null);
  const ready = samples.map((s) => num(s?.rpc?.targetTiming?.clickToTargetReadyMs)).filter((v) => v !== null);
  return {
    samples: samples.length,
    clickToTargetPresentMs: { ...statsOf(present), missing: samples.length - present.length },
    clickToTargetReadyMs: { ...statsOf(ready), missing: samples.length - ready.length },
  };
}

export const TAB_TARGET_TIMING_REJECTION_KINDS = Object.freeze(["pre-click-stamp", "negative-derived", "missing-click-or-read", "missing-observer-marks", "unconfirmed-cleanup", "out-of-order-marks", "other"]);
export function classifyTargetTimingRejection(reason) {
  const r = String(reason ?? "");
  if (/precedes accepted trusted click|pre-click\/pre-activated/.test(r)) return "pre-click-stamp";
  if (/negative derived/.test(r)) return "negative-derived";
  if (/cleanup unconfirmed/.test(r)) return "unconfirmed-cleanup";
  if (/observer unavailable|absent: span NOT MEASURED|marks NOT MEASURED/.test(r)) return "missing-observer-marks";
  if (/no accepted trusted|trace read absent|trace assessment absent|absent: target timing/.test(r)) return "missing-click-or-read";
  if (/out of order/.test(r)) return "out-of-order-marks";
  return "other";
}

// Success-only target-timing aggregate, split by actual click surface
// (verified phases; unknown counted missing, never merged). Timeout/
// error/unknown samples and dropped (pre-click/negative/missing/
// unconfirmed-cleanup) target spans never enter these stats: a dropped
// span counts as missing in its group, with the reason kind tallied.
function summarizeTargetTiming(samples, outcomeOf) {
  const success = samples.filter((s) => outcomeOf(s) === "ready");
  const byClickSurface = {};
  for (const kind of [...TAB_CLICK_SURFACES, "unknown"]) {
    const ks = success.filter((x) => (TAB_CLICK_SURFACES.includes(x.clickSurface) ? x.clickSurface : "unknown") === kind);
    byClickSurface[kind] = targetTimingGroup(ks);
  }
  const overall = targetTimingGroup(success);
  const rejectionKindCounts = {};
  let rejectedSamples = 0;
  for (const s of success) {
    const reasons = s?.rpc?.targetTiming?.rejectedReasons;
    if (Array.isArray(reasons) && reasons.length) {
      rejectedSamples += 1;
      for (const r of reasons) {
        const k = classifyTargetTimingRejection(r);
        rejectionKindCounts[k] = (rejectionKindCounts[k] ?? 0) + 1;
      }
    }
  }
  return {
    ...overall,
    successSamples: success.length,
    nonSuccessExcluded: samples.length - success.length,
    rejectedSamples,
    rejectionKindCounts,
    byClickSurface,
    surfaceMissing: byClickSurface.unknown.samples,
    basis: "success samples only (ready outcome); timeout/error/unknown excluded and counted in nonSuccessExcluded; pre-click stamps, negative derived values, missing click/observer marks and unconfirmed cleanup are dropped spans (counted missing + rejectionKindCounts), never zero, never clamped; split by actual click surface from verified helper phases (dock-row-open vs task-card-open), unknown counted missing and never merged; diagnostic only, no budget gate",
  };
}
