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
// of intervals, and the per-call duration sum is reported separately so
// concurrent calls are never silently double-counted as wall time.
//
// This module is measurement-only: it installs nothing on any default or
// production path, changes no budget, and delegates every traced invoke
// to the original bridge functionunchanged.

export const TAB_TRACE_PREFIX = "__hspTabTrace_";
export const TAB_TRACE_MAX_RECORDS = 96;
export const TAB_TRACE_IN_SAMPLE_OVERHEAD =
  "trace wrapper/observer active inside the activation window: invoke wrapper adds two performance.now() calls per invoke; panel observer is throttled to one full DOM check per 50ms and disconnects on target-ready; one trailing forced check may run at read time (after totalMs capture); overhead itself NOT MEASURED";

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
  "expandStart>expandDone": { name: "dockExpand", klass: "harness-preparation", note: "dock waitResolved polls + header resolve + at most one real header-toggle click (clickCandidate emits no stamps); sub-split NOT MEASURED" },
  "stableWaitStart>settleDone": { name: "settlePoll", klass: "harness-stabilization", note: "settle condition polls at 25ms cadence (waitFor default); may include real wheel navigation ticks (50ms pacing each) — poll vs wheel sub-split NOT MEASURED" },
  "settleDone>stableReady": { name: "rectStabilization", klass: "harness-stabilization", note: "two-identical-rect polls at 25ms cadence + final no-scroll verify (+ optional click-diagnostic bind evaluate); harness rect stability, NOT renderer paint stability" },
  "pointerCall>pointerDone": { name: "pointerCdp", klass: "harness-cdp-transport", note: "CDP realClick round-trip until the driver call resolves; actual browser input dispatch inside the CDP call is NOT MEASURED and overlaps this span" },
  "pointerDone>panelWaitStart:diagnostic": { name: "diagnosticPostWait", klass: "harness-diagnostic", note: "click-diagnostic post-wait polling after pointer delivery and before panel wait; present only when clickDiagnostic is opted in" },
  "panelWaitStart>panelFound": { name: "panelPresentPoll", klass: "renderer-visible-presence", note: "polls at 25ms cadence for SOME subagent panel (legacy seam); if a previous panel is already mounted this is ~0 and does NOT prove the target panel became visible" },
  "panelReadyStart>panelReadyEnd": { name: "panelReadyPoll", klass: "renderer-readiness", note: "identity-bound readiness polls at 100ms cadence (title text + not loading/error + hydration); true ready time lies in (duration-100ms-eval-cost, duration]" },
};

export const TAB_TIMING_NOT_MEASURED = Object.freeze([
  "pointer delivery inside the CDP call is NOT MEASURED (pointerCdp is the CDP round-trip upper bound for dispatch)",
  "dockExpand sub-split (polls vs the optional real header-toggle click) is NOT MEASURED: clickCandidate emits no phase stamps",
  "settlePoll sub-split (condition polls vs real wheel navigation ticks) is NOT MEASURED",
  "panelPresentPoll measures presence of ANY subagent panel, not target-panel visibility; target present/ready marks come only from the scoped in-page observer and are absent when it cannot install",
  "DOM presence/hydration-ready is NOT visual paint (no rAF/paint timing is taken here)",
  "invoke durations aggregate renderer -> preload -> Electron main -> Host; the Host-only queue/store split inside an invoke is NOT MEASURED",
  "panelReadyPoll true-ready instant is quantized by the 100ms poll cadence (see segment note)",
]);

/**
 * Partition one tab-switch sample. All inputs are harness-clock epoch ms.
 * Returns null-valued segments (never coerced 0) for absent stamps.
 */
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
} = {}) {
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
    isSuccessSample: outcome === "ready",
    budgetBasis: "legacy totalMs and the tabSwitchP95Ms budget gate are unchanged; this decomposition is diagnostic only",
  };
}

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
  let unavailable = 0;
  for (const s of list) {
    const rpc = s.rpc;
    if (!rpc || rpc.coverage === "unavailable") { unavailable += 1; continue; }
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
    unavailableSamples: unavailable,
    missing: list.length - traced,
    channels: Object.fromEntries([...byChannel.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 32).map(([ch, row]) => [ch, {
      count: row.count, rejected: row.rejected, unsettled: row.unsettled, provenOverlap: row.provenOverlap, duration: statsOf(row.durations),
    }])),
    scope: "invoke durations aggregate renderer->preload->main->Host; Host-only split NOT MEASURED; see per-sample rpc assessment",
  };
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
    };
    // Store the record FIRST: panel marks must remain available even when
    // the bridge cannot be wrapped (frozen contextBridge).
    window[tok] = rec;
    const disconnectOnce = () => {
      if (rec.observer && rec.observerDisconnectedAtPerfMs === null) {
        try { rec.observer.disconnect(); } catch { /* cleanup confirms */ }
        rec.observerDisconnectedAtPerfMs = performance.now();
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
    };
  })()`;
}

export function tabTraceCleanupScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const rec = window[tok];
    if (!rec) return { invokeRestored: true, observerDisconnected: true, remaining: false };
    let observerDisconnected = false;
    try { rec.observer?.disconnect?.(); observerDisconnected = true; } catch { observerDisconnected = rec.observerDisconnectedAtPerfMs !== null; }
    if (!rec.observer) observerDisconnected = true;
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
    return { invokeRestored, observerDisconnected, remaining: Boolean(window[tok]) };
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
    missing,
  };
}
