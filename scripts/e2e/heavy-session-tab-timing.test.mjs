// Regression tests for the P0 heavy-session tab-switch timing
// decomposition (scripts/e2e/heavy-session-tab-timing.mjs).
//
// Run: node --test scripts/e2e/heavy-session-tab-timing.test.mjs
// Pure/unit tests plus vm-executed fake-page tests of the test-only
// in-page trace scripts (install -> invoke -> read -> cleanup) through
// the same evaluate-script seam the runner uses — including a FROZEN
// bridge (Electron contextBridge), where invoke wrapping must fail
// without taking panel DOM marks down with it. No Electron.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

import { DEFAULT_BUDGETS } from "./heavy-session-product-config.mjs";
import {
  assessInputDiagnostic,
  inputDiagnosticCleanupScript,
  inputDiagnosticClearScript,
  inputDiagnosticFocusScript,
  inputDiagnosticInstallScript,
  inputDiagnosticReadScript,
  runInputDiagnostic,
} from "./heavy-session-input-diagnostic.mjs";
import {
  assessTabTrace,
  assessTargetTiming,
  classifyTabClickSurface,
  buildTabSwitchTiming,
  classifyTabAccessKind,
  summarizeTabTimingSamples,
  tabTraceCleanupScript,
  tabTraceInstallScript,
  tabTraceReadScript,
} from "./heavy-session-tab-timing.mjs";

const T0 = 10_000;
const CLEAN = { invokeRestored: true, observerDisconnected: true, listenersRemoved: true, remaining: false };
function fullStamps() {
  const at = (phase, atMs) => ({ phase, atMs });
  return [
    at("resolve-start", T0 + 14),
    at("resolve-done", T0 + 20),
    at("expand-start", T0 + 21),
    at("expand-done", T0 + 80),
    at("stable-wait-start", T0 + 82),
    at("settle-done", T0 + 182),
    at("stable-ready", T0 + 482),
    at("pointer-call", T0 + 484),
    at("pointer-done", T0 + 490),
    at("panel-wait-start", T0 + 491),
    at("panel-found", T0 + 516),
    at("panel-ready-start", T0 + 517),
    at("panel-ready", T0 + 617),
  ];
}
function fullTiming(overrides = {}) {
  return buildTabSwitchTiming({
    startMs: T0,
    endMs: T0 + 620,
    totalMs: 620,
    runnerResolveStartMs: T0,
    runnerResolveEndMs: T0 + 12,
    stamps: fullStamps(),
    panelReady: true,
    ...overrides,
  });
}
const seg = (timing, name) => timing.segments.find((s) => s.name === name);

test("partition: disjoint consecutive segments sum to total; gaps stay unattributed", () => {
  const timing = fullTiming();
  const sum = timing.segments.reduce((a, s) => a + (s.ms ?? 0), 0);
  assert.equal(sum, 620, "every millisecond lands in exactly one segment");
  assert.equal(timing.partitionedMs, 620);
  assert.equal(timing.totalMismatchMs, 0);
  assert.equal(timing.accountedMs + timing.unattributedMs, 620);
  assert.equal(timing.unattributedMs, 12);
  assert.equal(seg(timing, "runnerResolve").ms, 12);
  assert.equal(seg(timing, "helperResolve").ms, 6);
  assert.equal(seg(timing, "dockExpand").ms, 59);
  assert.equal(seg(timing, "settlePoll").ms, 100);
  assert.equal(seg(timing, "rectStabilization").ms, 300);
  assert.equal(seg(timing, "pointerCdp").ms, 6);
  assert.equal(seg(timing, "panelPresentPoll").ms, 25);
  assert.equal(seg(timing, "panelReadyPoll").ms, 100);
  assert.equal(timing.sampleOutcome, "ready");
  assert.equal(timing.isSuccessSample, true);
  for (const gap of timing.segments.filter((s) => s.klass === "unattributed-gap")) {
    assert.match(gap.note, /NOT attributed/);
  }
});

test("activation excludes harness setup/stabilization; pre-click is counted separately", () => {
  const timing = fullTiming();
  assert.equal(timing.derived.harnessPreClickMs, 484, "start -> pointer-call");
  assert.equal(timing.derived.activationMs, 133, "pointer-call -> panel-ready");
  assert.equal(timing.derived.postPointerMs, 127, "pointer-done -> panel-ready");
  assert.equal(timing.derived.settlePlusStabilizationMs, 400, "settle + stabilization (legacy stableWait)");
  assert.equal(timing.derived.pointerDoneToPanelFoundMs, 26);
  assert.ok(timing.derived.activationMs < timing.derived.harnessPreClickMs);
});

test("diagnostic post-wait is its own segment only when clickDiagnostic is on", () => {
  const stamps = fullStamps().map((s) => (s.phase === "panel-wait-start" ? { ...s, atMs: T0 + 2491 } : s));
  const on = fullTiming({ stamps, endMs: T0 + 2620, totalMs: 2620, clickDiagnosticEnabled: true });
  assert.equal(seg(on, "diagnosticPostWait")?.ms, 2001);
  assert.equal(seg(on, "diagnosticPostWait")?.klass, "harness-diagnostic");
  const off = fullTiming({ stamps, endMs: T0 + 2620, totalMs: 2620, clickDiagnosticEnabled: false });
  assert.equal(seg(off, "diagnosticPostWait"), undefined, "same span is an unattributed gap without the diagnostic");
  assert.ok(off.unattributedMs >= 2000);
});

test("missing stamps yield null segments (never coerced 0) and missing coverage notes", () => {
  const stamps = fullStamps().filter((s) => s.phase !== "expand-start" && s.phase !== "expand-done");
  const timing = fullTiming({ stamps });
  assert.equal(seg(timing, "dockExpand"), undefined);
  const gap = timing.segments.find((s) => s.from === "resolveDone" && s.to === "stableWaitStart");
  assert.equal(gap?.name, "unattributedGap");
  assert.equal(gap?.ms, 62, "resolve-done -> stable-wait-start stays unattributed, not expand time");
  assert.ok(timing.coverageMissing.some((m) => /dockExpand segment absent/.test(m)));
  const summary = summarizeTabTimingSamples([timing]);
  assert.equal(summary.segments.dockExpand.count, 0);
  assert.equal(summary.segments.dockExpand.missing, 1);
  assert.equal(summary.segments.dockExpand.p95, null);
});

test("out-of-order stamps null the segment and are reported, not hidden", () => {
  const stamps = fullStamps().map((s) => (s.phase === "stable-ready" ? { ...s, atMs: T0 + 100 } : s));
  const timing = fullTiming({ stamps });
  assert.equal(seg(timing, "rectStabilization").ms, null);
  assert.ok(timing.invalidSegments.includes("rectStabilization"));
  assert.equal(timing.derived.activationMs, 133);
});

test("panel-ready timeout path partitions to the timeout stamp and is outcome=timeout", () => {
  const stamps = fullStamps().map((s) => (s.phase === "panel-ready" ? { phase: "panel-ready-timeout", atMs: s.atMs } : s));
  const timing = fullTiming({ stamps, panelReady: false });
  assert.equal(seg(timing, "panelReadyPoll").ms, 100);
  assert.equal(timing.derived.activationMs, 133);
  assert.equal(timing.sampleOutcome, "timeout");
  assert.equal(timing.isSuccessSample, false);
  assert.ok(timing.coverageMissing.some((m) => /truncated at the readyCheck deadline/.test(m)));
});

test("coverageMissing always names the unmeasured seams explicitly", () => {
  const joined = fullTiming().coverageMissing.join("\n");
  assert.match(joined, /CDP transport before the browser creates the trusted pointer\/click event is NOT MEASURED/);
  assert.match(joined, /Host-only queue\/store split.*NOT MEASURED/);
  assert.match(joined, /NOT visual paint/);
  assert.match(joined, /100ms poll/);
});

test("summary populations: success-only stats; timeout/error counted separately; dropped note", () => {
  const ready = fullTiming();
  const timeoutStamps = fullStamps().map((s) => (s.phase === "panel-ready" ? { phase: "panel-ready-timeout", atMs: T0 + 30_000 } : s));
  const timeout = fullTiming({ stamps: timeoutStamps, panelReady: false, endMs: T0 + 30_010, totalMs: 30_010 });
  assert.equal(seg(timeout, "panelReadyPoll").ms, 29_483, "truncated at the 30s readyCheck deadline");
  const error = buildTabSwitchTiming({
    startMs: T0, endMs: T0 + 50, totalMs: 50, stamps: [], panelReady: null, sampleOutcome: "error",
  });
  assert.equal(error.sampleOutcome, "error");
  const summary = summarizeTabTimingSamples([ready, timeout, error], { droppedCount: 3 });
  assert.deepEqual(summary.outcomes, { ready: 1, timeout: 1, error: 1, unknown: 0 });
  assert.equal(summary.successCount, 1);
  assert.equal(summary.nonSuccessCount, 2);
  assert.equal(summary.segments.panelReadyPoll.p95, 100, "success stats exclude the truncated 29,483ms timeout value");
  assert.equal(summary.derived.activationMs.count, 1);
  assert.equal(summary.derived.activationMs.p95, 133);
  assert.equal(summary.nonSuccess.count, 2);
  assert.equal(summary.nonSuccess.totalMs.p95, 30_010, "non-success totals are reported separately, not hidden");
  assert.match(summary.nonSuccess.note, /truncated/);
  assert.equal(summary.retainedDroppedCount, 3);
  assert.match(summary.retainedNote, /retained tail only/);
  const noDrop = summarizeTabTimingSamples([ready]);
  assert.equal(noDrop.retainedDroppedCount, 0);
  assert.equal(noDrop.retainedNote, null);
});

test("assessTabTrace: proven/borderline/no overlap, union vs duration sum, unsettled", () => {
  const read = {
    readEpochMs: 20_000,
    readPerfMs: 5_000,
    callCount: 5,
    droppedCount: 0,
    invokeTraced: true,
    observerInstalled: true,
    observerDisconnectedAtPerfMs: 1800,
    targetPresentAtPerfMs: 1_500,
    targetReadyAtPerfMs: 1_600,
    requests: [
      { seq: 1, channel: "pi-desktop/session/get", startedPerfMs: 1000, durationMs: 500, outcome: "resolved" },
      { seq: 2, channel: "pi-desktop/session/get", startedPerfMs: 1400, durationMs: 200, outcome: "resolved" },
      { seq: 3, channel: "other", startedPerfMs: 0, durationMs: 100, outcome: "resolved" },
      { seq: 4, channel: "border", startedPerfMs: 990, durationMs: 9, outcome: "resolved" },
      { seq: 5, channel: "pi-desktop/session/detail", startedPerfMs: 1200, durationMs: null, outcome: null },
    ],
  };
  const out = assessTabTrace({
    invokeInstalled: true,
    cleaned: CLEAN,
    cleanedAttempts: 1,
    read,
    activationWindowMs: { startMs: 16_000, endMs: 17_000 },
    pointerDoneMs: 16_495,
    uncertaintyMs: 5,
  });
  const bySeq = Object.fromEntries(out.spans.map((s) => [s.seq, s]));
  assert.equal(bySeq[1].overlap, "proven-overlap");
  assert.equal(bySeq[2].overlap, "proven-overlap");
  assert.equal(bySeq[3].overlap, "no-overlap");
  assert.equal(bySeq[4].overlap, "borderline", "ends 1ms before the window: inside the 5ms bracket, undecidable");
  assert.equal(bySeq[5].unsettled, true);
  assert.equal(out.provenOverlapWallMs, 600, "union [16000,16500]+[16400,16600] = [16000,16600]=600 wall ms");
  assert.equal(out.provenDurationSumMs, 700, "per-call sum double-counts concurrency and is reported separately");
  assert.equal(out.unsettledCount, 1);
  assert.equal(out.panelMarks.targetReadyAfterPointerMs, 105, "16600 - 16495 (nominal, bracket +/-5ms)");
  assert.match(out.inSampleOverhead, /NOT MEASURED/);
  assert.ok(out.missing.some((m) => /unsettled/.test(m)));
  assert.equal(out.coverage, "partial");
});

test("assessTabTrace: frozen bridge (invoke unavailable) keeps panel marks, claims no RPC", () => {
  const read = {
    readEpochMs: 20_000, readPerfMs: 5_000, callCount: 0, droppedCount: 0,
    invokeTraced: false, observerInstalled: true, observerDisconnectedAtPerfMs: 1700,
    targetPresentAtPerfMs: 1500, targetReadyAtPerfMs: 1600, requests: [],
  };
  const out = assessTabTrace({
    invokeInstalled: false,
    cleaned: CLEAN,
    cleanedAttempts: 1,
    read,
    activationWindowMs: { startMs: 16_000, endMs: 17_000 },
    pointerDoneMs: 16_495,
    uncertaintyMs: 5,
  });
  assert.equal(out.coverage, "partial", "observer-only coverage is partial, never measured");
  assert.deepEqual(out.spans, []);
  assert.equal(out.requestCount, 0);
  assert.equal(out.panelMarks.targetReadyAfterPointerMs, 105, "panel marks survive a frozen bridge");
  assert.ok(out.missing.some((m) => /contextBridge frozen.*RPC\/Host spans NOT MEASURED/.test(m)));
  assert.ok(!out.missing.some((m) => /cleanup/.test(m)), "frozen bridge needs no invoke restore and cleanup is clean");
});

test("assessTabTrace: missing cleanup response is flagged, never assumed restored", () => {
  const read = {
    readEpochMs: 20_000, readPerfMs: 5_000, callCount: 0, droppedCount: 0,
    invokeTraced: false, observerInstalled: true, requests: [],
  };
  const noCleanup = assessTabTrace({
    invokeInstalled: false, cleaned: null, cleanedAttempts: 2, read,
    activationWindowMs: { startMs: 16_000, endMs: 17_000 }, pointerDoneMs: 16_495, uncertaintyMs: 5,
  });
  assert.ok(noCleanup.missing.some((m) => /cleanup unconfirmed.*may remain installed/.test(m)));
  assert.equal(noCleanup.coverage, "partial");
  const remaining = assessTabTrace({
    invokeInstalled: false,
    cleaned: { invokeRestored: true, observerDisconnected: true, remaining: true },
    cleanedAttempts: 2, read,
    activationWindowMs: { startMs: 16_000, endMs: 17_000 }, pointerDoneMs: 16_495, uncertaintyMs: 5,
  });
  assert.ok(remaining.missing.some((m) => /cleanup incomplete/.test(m)));
});

test("assessTabTrace: total install failure is unavailable coverage, never fake spans", () => {
  const out = assessTabTrace({ invokeInstalled: false, cleaned: null, read: null, activationWindowMs: { startMs: 0, endMs: 1 }, pointerDoneMs: 0, uncertaintyMs: 0 });
  assert.equal(out.coverage, "unavailable");
  assert.deepEqual(out.spans, []);
  assert.equal(out.provenOverlapWallMs, null);
  assert.equal(out.panelMarks, null);
  assert.ok(out.missing.some((m) => /NOT MEASURED/.test(m)));
});

test("summarize: RPC channel aggregation counts untraced samples as missing, never zero", () => {
  const a = fullTiming();
  a.rpc = assessTabTrace({
    invokeInstalled: true,
    cleaned: CLEAN,
    cleanedAttempts: 1,
    read: {
      readEpochMs: 20_000, readPerfMs: 5_000, callCount: 1, droppedCount: 0, invokeTraced: true,
      observerInstalled: true, observerDisconnectedAtPerfMs: 1800,
      requests: [{ seq: 1, channel: "pi-desktop/session/get", startedPerfMs: 1000, durationMs: 300, outcome: "resolved" }],
    },
    activationWindowMs: { startMs: 16_000, endMs: 17_000 },
    pointerDoneMs: 16_000,
    uncertaintyMs: 0,
  });
  const b = buildTabSwitchTiming({ startMs: T0, endMs: T0 + 100, totalMs: 100, stamps: [], panelReady: null });
  const summary = summarizeTabTimingSamples([a, b]);
  assert.equal(summary.sampleCount, 2);
  assert.equal(summary.outcomes.unknown, 1, "legacy/outcome-less sample counts as unknown, not success");
  assert.equal(summary.derived.activationMs.count, 1);
  assert.equal(summary.derived.activationMs.missing, 0, "missing is relative to the success population");
  assert.equal(summary.segments.settlePoll.p95, 100);
  assert.equal(summary.rpc.tracedSamples, 1);
  assert.equal(summary.rpc.unavailableSamples, 1);
  assert.equal(summary.rpc.channels["pi-desktop/session/get"].count, 1);
  assert.equal(summary.rpc.channels["pi-desktop/session/get"].duration.p95, 300);
});

function fakePage({
  frozenBridge = false,
  headerText = "Heavy worker 1",
  ancestryText = null,
  activeTabLabel = null,
  activeTabId = "subagent-tab-1",
  surfaceTabId = "subagent-tab-1",
  loadedCount = null,
} = {}) {
  let now = 1000;
  const calls = [];
  const original = async (channel, arg) => {
    calls.push([channel, arg]);
    now += 7;
    if (channel === "bad/channel") throw new Error("boom-original");
    return { ok: true, data: { pending: [] } };
  };
  let observerCallback = null;
  let disconnected = false;
  class FakeMutationObserver {
    constructor(cb) { observerCallback = cb; }
    observe() {}
    disconnect() { disconnected = true; }
  }
  let hydration = "pending";
  let curHeader = headerText;
  let curAncestry = ancestryText;
  let curActiveTabLabel = activeTabLabel;
  let curActiveTabId = activeTabId;
  let curSurfaceTabId = surfaceTabId;
  let curLoadedCount = loadedCount;
  const panel = {
    querySelector(sel) {
      if (sel.includes("subagent-panel-header")) return curHeader === null ? null : { textContent: curHeader };
      if (sel.includes("subagent-ancestry")) return curAncestry === null ? null : { textContent: curAncestry };
      if (sel.includes("subagent-transcript-list")) {
        return {
          getAttribute: (name) => (name === "data-hydration-loaded"
            ? (curLoadedCount === null ? null : String(curLoadedCount))
            : hydration),
        };
      }
      return null;
    },
    closest() {
      return curSurfaceTabId === null ? null : { id: `work-panel-surface-${curSurfaceTabId}` };
    },
  };
  const domListeners = new Map();
  const documentFake = {
    documentElement: {},
    addEventListener(type, fn, opts) {
      const key = `${type}:${opts?.capture === true ? "capture" : "bubble"}`;
      if (!domListeners.has(key)) domListeners.set(key, []);
      domListeners.get(key).push(fn);
    },
    removeEventListener(type, fn, opts) {
      const key = `${type}:${opts?.capture === true ? "capture" : "bubble"}`;
      const arr = domListeners.get(key) ?? [];
      const at = arr.indexOf(fn);
      if (at >= 0) arr.splice(at, 1);
    },
    querySelector(sel) {
      if (sel.includes("work-panel-tab-label")) {
        return curActiveTabLabel === null ? null : { textContent: curActiveTabLabel };
      }
      if (sel.includes("data-work-panel-tab-id")) {
        return { getAttribute: () => curActiveTabId };
      }
      return panel;
    },
  };
  const bridge = frozenBridge ? Object.freeze({ invoke: original }) : { invoke: original };
  class FakePerformanceObserver {
    constructor(cb) { this.cb = cb; }
    observe() {}
    disconnect() { this.disconnected = true; }
    emit(entry) { this.cb({ getEntries: () => [entry] }); }
  }
  let rafCallbacks = [];
  let longtaskObserver = null;
  const sandbox = {
    window: { piDesktop: bridge },
    document: documentFake,
    MutationObserver: FakeMutationObserver,
    PerformanceObserver: class extends FakePerformanceObserver { constructor(cb) { super(cb); longtaskObserver = this; } },
    requestAnimationFrame(cb) { rafCallbacks.push(cb); return rafCallbacks.length; },
    performance: { now: () => now },
  };
  vm.createContext(sandbox);
  return {
    sandbox,
    original,
    calls,
    run: (script) => vm.runInContext(script, sandbox),
    setNow: (v) => { now = v; },
    setHydration: (v) => { hydration = v; },
    setHeader: (v) => { curHeader = v; },
    setActiveTabLabel: (v) => { curActiveTabLabel = v; },
    setSurfaceTabId: (v) => { curSurfaceTabId = v; },
    setLoadedCount: (v) => { curLoadedCount = v; },
    triggerObserver: () => observerCallback?.(),
    wasDisconnected: () => disconnected,
    fireDomEvent(ev) {
      for (const phase of ["capture", "bubble"]) {
        for (const fn of [...(domListeners.get(`${ev.type}:${phase}`) ?? [])]) fn(ev);
      }
    },
    listenerCount: () => [...domListeners.values()].reduce((a, arr) => a + arr.length, 0),
    runFrames(upTo = Infinity) {
      const pending = rafCallbacks;
      rafCallbacks = [];
      for (const cb of pending) cb(now);
      return pending.length;
    },
    emitLongtask(entry) { longtaskObserver?.emit(entry); },
    isLongtaskDisconnected: () => longtaskObserver?.disconnected === true,
  };
}

test("in-page trace (vm): delegate, record, restore; errors pass through original", async () => {
  const page = fakePage();
  const token = "__hspTabTrace_test1";
  const install = page.run(tabTraceInstallScript(token, "Heavy worker 1"));
  assert.deepEqual({ ...install }, { invoke: true, observer: true });
  assert.equal(page.sandbox.window.piDesktop.invoke.__hspTabTrace, true);
  // Double install for the same token reports existing state, no re-wrap.
  assert.deepEqual({ ...page.run(tabTraceInstallScript(token, "Heavy worker 1")) }, { invoke: true, observer: true });

  const secretArg = { sessionId: "s1", prompt: "DO-NOT-RECORD-ME" };
  const result = await page.sandbox.window.piDesktop.invoke("pi-desktop/session/get", secretArg);
  assert.equal(result.ok, true, "result passes through untouched");
  assert.deepEqual(page.calls[0], ["pi-desktop/session/get", secretArg]);
  await assert.rejects(() => page.sandbox.window.piDesktop.invoke("bad/channel", {}), /boom-original/);

  page.setHydration("ready");
  page.setNow(2000);
  page.triggerObserver();
  assert.equal(page.wasDisconnected(), true, "observer disconnects itself on target-ready");

  const read = page.run(tabTraceReadScript(token));
  assert.equal(read.invokeTraced, true);
  assert.equal(read.requests.length, 2);
  assert.equal(read.requests[0].channel, "pi-desktop/session/get");
  assert.equal(read.requests[0].outcome, "resolved");
  assert.equal(read.requests[0].durationMs, 7);
  assert.equal(read.requests[1].outcome, "rejected");
  assert.equal(read.targetReadyAtPerfMs, 2000);
  assert.equal(read.observerDisconnectedAtPerfMs, 2000);
  assert.ok(!JSON.stringify(read).includes("DO-NOT-RECORD-ME"), "argument payloads are never recorded");

  const cleaned = page.run(tabTraceCleanupScript(token));
  assert.deepEqual({ ...cleaned }, { invokeRestored: true, observerDisconnected: true, listenersRemoved: true, remaining: false });
  assert.equal(page.sandbox.window.piDesktop.invoke, page.original, "original bridge restored");
  assert.equal(page.run(tabTraceReadScript(token)), null);
  // Cleanup is idempotent: a retry after success reports clean state.
  assert.deepEqual({ ...page.run(tabTraceCleanupScript(token)) }, { invokeRestored: true, observerDisconnected: true, listenersRemoved: true, remaining: false });
});

test("in-page trace (vm): FROZEN bridge — invoke wrap fails, panel marks still work", async () => {
  const page = fakePage({ frozenBridge: true });
  const token = "__hspTabTrace_frozen1";
  const install = page.run(tabTraceInstallScript(token, "Heavy worker 1"));
  assert.deepEqual({ ...install }, { invoke: false, observer: true }, "frozen bridge: no invoke claim, observer still installed");
  assert.equal(page.sandbox.window.piDesktop.invoke, page.original, "frozen bridge untouched");
  // The real (unwrapped) invoke still works for the app.
  const result = await page.sandbox.window.piDesktop.invoke("pi-desktop/session/get", {});
  assert.equal(result.ok, true);
  assert.equal(page.calls.length, 1);

  page.setHydration("ready");
  page.setNow(2000);
  page.triggerObserver();
  const read = page.run(tabTraceReadScript(token));
  assert.equal(read.invokeTraced, false);
  assert.deepEqual([...read.requests], [], "no fabricated invoke spans under a frozen bridge");
  assert.equal(read.targetReadyAtPerfMs, 2000, "panel target-ready mark recorded despite frozen bridge");

  const cleaned = page.run(tabTraceCleanupScript(token));
  assert.deepEqual({ ...cleaned }, { invokeRestored: true, observerDisconnected: true, listenersRemoved: true, remaining: false });
  assert.equal(page.sandbox.window.piDesktop.invoke, page.original);
});

test("in-page observer (vm): 50ms throttle bounds per-mutation work; trailing check on read", () => {
  const page = fakePage();
  const token = "__hspTabTrace_throttle1";
  page.run(tabTraceInstallScript(token, "Heavy worker 1"));
  page.setNow(2000);
  page.triggerObserver(); // full check at 2000 (pending)
  page.setHydration("ready");
  page.setNow(2010);
  page.triggerObserver(); // <50ms later: throttled, must not mark ready yet
  assert.equal(
    page.sandbox.window[token].targetReadyAtPerfMs,
    null,
    "throttled mutation check skipped the ready transition before any read",
  );
  page.setNow(2049);
  const read = page.run(tabTraceReadScript(token));
  assert.equal(
    read.targetReadyAtPerfMs,
    2049,
    "trailing check on read stamps the actual observation instant (read time), never backdated to the throttled mutation",
  );
  assert.equal(read.observerDisconnectedAtPerfMs, 2049, "disconnected on target-ready");
  page.run(tabTraceCleanupScript(token));
});

test("in-page observer (vm): active-tab-label-only identity (live failure shape, frozen bridge)", () => {
  // Live 6/6 failure shape: recorder ready=true via the ACTIVE TAB LABEL
  // while header/ancestry carry no worker name (header is status text now),
  // and the preload bridge is frozen so no invoke trace exists.
  const page = fakePage({
    frozenBridge: true,
    headerText: "Running \u00b7 User-owned",
    ancestryText: null,
    activeTabLabel: null,
    activeTabId: "subagent-tab-1",
    surfaceTabId: "subagent-tab-1",
  });
  const token = "__hspTabTrace_labelonly1";
  page.run(tabTraceInstallScript(token, "Heavy worker 1"));
  // The switch happens after install: only now does the active label match.
  page.setActiveTabLabel("Heavy worker 1");
  page.setHydration("ready");
  page.setNow(2000);
  page.triggerObserver();
  const read = page.run(tabTraceReadScript(token));
  assert.equal(read.invokeTraced, false, "frozen bridge: no invoke claim");
  assert.equal(read.targetPresentAtPerfMs, 2000, "active-tab-label identity marks target present");
  assert.equal(read.targetReadyAtPerfMs, 2000, "active-tab-label identity marks target ready, matching recorder assessPanelReady");
  page.run(tabTraceCleanupScript(token));
});

test("in-page observer (vm): active label with digit-suffixed longer title is NOT the target (prefix guard)", () => {
  const page = fakePage({
    headerText: "Running",
    activeTabLabel: "Heavy worker 12",
    activeTabId: "subagent-tab-12",
    surfaceTabId: "subagent-tab-12",
  });
  const token = "__hspTabTrace_prefix1";
  page.run(tabTraceInstallScript(token, "Heavy worker 1"));
  page.setHydration("ready");
  page.setNow(2000);
  page.triggerObserver();
  const read = page.run(tabTraceReadScript(token));
  assert.equal(read.targetPresentAtPerfMs, null, "'Heavy worker 12' must not satisfy identity for 'Heavy worker 1'");
  assert.equal(read.targetReadyAtPerfMs, null);
  assert.equal(read.anyReadyAtPerfMs, 2000, "panel is ready for SOME worker; only target identity is rejected");
  page.run(tabTraceCleanupScript(token));
});

test("in-page observer (vm): label matches but panel is bound to a different (old) surface -> not target until surfaces align", () => {
  const page = fakePage({
    headerText: "Running",
    activeTabLabel: "Heavy worker 1",
    activeTabId: "subagent-tab-1",
    surfaceTabId: "subagent-tab-2", // stale/old panel still mounted under the old surface
  });
  const token = "__hspTabTrace_stalesurface1";
  page.run(tabTraceInstallScript(token, "Heavy worker 1"));
  page.setHydration("ready");
  page.setNow(2000);
  page.triggerObserver();
  let read = page.run(tabTraceReadScript(token));
  assert.equal(read.targetReadyAtPerfMs, null, "active label alone must not credit a panel mounted under a different tab surface");
  assert.equal(read.anyReadyAtPerfMs, 2000);
  // Panel swaps to the active tab's surface: identity now binds.
  page.setSurfaceTabId("subagent-tab-1");
  page.setNow(2200);
  page.triggerObserver();
  read = page.run(tabTraceReadScript(token));
  assert.equal(read.targetReadyAtPerfMs, 2200, "once the mounted panel is the active tab's surface, label identity binds");
  page.run(tabTraceCleanupScript(token));
});

test("in-page observer (vm): recorder hydration equivalence — positive loaded count counts as hydrated", () => {
  const page = fakePage({ loadedCount: null });
  const token = "__hspTabTrace_loaded1";
  page.run(tabTraceInstallScript(token, "Heavy worker 1"));
  page.setLoadedCount(3);
  // hydration stays "pending"; recorder assessPanelReady treats loadedCount>0 as hydrated.
  page.setNow(2000);
  page.triggerObserver();
  const read = page.run(tabTraceReadScript(token));
  assert.equal(read.targetReadyAtPerfMs, 2000, "loadedCount>0 must satisfy readiness like the recorder");
  page.run(tabTraceCleanupScript(token));
});

test("runner seam: trace wraps only t0..totalMs window; cleanup retried; budgets unchanged", () => {
  const source = readFileSync(new URL("../../scripts/e2e-heavy-session-product.mjs", import.meta.url), "utf8");
  const openAt = source.indexOf("const openWorkerTab = async (index) => {");
  assert.ok(openAt > 0);
  const slice = source.slice(openAt, source.indexOf("tabSwitchMs.push(ms);", openAt));
  const installAt = slice.indexOf("tabTraceInstallScript(tabTraceToken");
  const t0At = slice.indexOf("const t0 = Date.now();");
  const msAt = slice.indexOf("const ms = Date.now() - t0;");
  const readAt = slice.indexOf("tabTraceReadScript(tabTraceToken)");
  assert.ok(installAt > -1 && installAt < t0At, "install cost precedes t0 and is never in totalMs");
  assert.ok(msAt > -1 && msAt < readAt, "read/cleanup follow the totalMs capture");
  assert.ok(slice.includes("tabTraceAttempted"), "read/cleanup gated on a trace record existing, not on invoke wrapping");
  assert.ok(slice.includes("tabTraceInvokeInstalled = tabTraceInstall?.invoke === true"), "frozen bridge decoupled at the runner seam");
  assert.ok(slice.includes("attempt < 2") && slice.includes("remaining === false"), "cleanup retried once before flagging unconfirmed");
  assert.ok(slice.includes("sampleOutcome: finalOutcome"), "outcome finalised after validation so error/timeout samples are tagged and excluded from success groups");
  assert.ok(slice.includes("tabProbe.timing = tabTiming;"));
  assert.ok(source.includes("tabSwitchTiming: summarizeTabTimingSamples(tabTimingSamples, { droppedCount: tabTimingDroppedCount })"), "retention drops counted into the summary");
  assert.equal(DEFAULT_BUDGETS.tabSwitchP95Ms, 500, "existing tab-switch budget preserved");
  assert.equal(DEFAULT_BUDGETS.receiptToVisibleP95Ms, 250);
  assert.equal(DEFAULT_BUDGETS.inputFeedbackP95Ms, 100);
});

test("access kind: first-attempt (order only) / first-access-other / hot-revisit; invalid stays unknown (missing)", () => {
  assert.equal(classifyTabAccessKind({ workerIndex: 1, successfulWorkerIndexes: [] }), "first-attempt");
  assert.equal(classifyTabAccessKind({ workerIndex: 2, successfulWorkerIndexes: [1] }), "first-access-other-worker");
  assert.equal(classifyTabAccessKind({ workerIndex: 1, successfulWorkerIndexes: [1] }), "hot-revisit");
  assert.equal(classifyTabAccessKind({ workerIndex: 2, successfulWorkerIndexes: [1, 1] }), "first-access-other-worker", "duplicate success entries do not fake a revisit");
  assert.equal(classifyTabAccessKind({ workerIndex: 0, successfulWorkerIndexes: [] }), "unknown");
  assert.equal(classifyTabAccessKind({ workerIndex: null, successfulWorkerIndexes: [] }), "unknown");
  assert.equal(classifyTabAccessKind({ workerIndex: 1.5, successfulWorkerIndexes: [] }), "unknown");
  const timing = buildTabSwitchTiming({
    startMs: T0, endMs: T0 + 620, totalMs: 620, runnerResolveStartMs: T0, runnerResolveEndMs: T0 + 12,
    stamps: fullStamps(), panelReady: true, sampleOutcome: "ready",
    accessKind: "hot-revisit", workerIndex: 1, accessOrdinal: 2,
  });
  assert.equal(timing.accessKind, "hot-revisit");
  assert.equal(timing.accessOrdinal, 2);
  const summary = summarizeTabTimingSamples([timing]);
  assert.equal(summary.byAccessKind["hot-revisit"].count, 1);
  assert.equal(summary.byAccessKind["hot-revisit"].totalMs.p95, 620, "legacy totalMs caliber preserved per kind");
  assert.equal(summary.byAccessKind["first-attempt"].count, 0);
  const legacy = fullTiming();
  const legacySummary = summarizeTabTimingSamples([legacy]);
  assert.equal(legacy.accessKindMissing, true);
  assert.equal(legacySummary.byAccessKind.unknown.count, 1, "kind-less legacy samples are missing, never merged");
  assert.equal(legacySummary.byAccessKind["first-attempt"].count, 0);
  assert.equal(legacy.totalMs, 620);
});

test("dispatch verdict: dominant-leg naming; no trusted event / no ready mark stays unknown-missing-data", () => {
  const baseRead = (over) => ({
    readEpochMs: 20_000, readPerfMs: 5_000, callCount: 0, droppedCount: 0,
    invokeTraced: false, observerInstalled: true, observerDisconnectedAtPerfMs: 4000,
    pointerListenersInstalled: true, rafInstalled: true, longtaskObsInstalled: true,
    framesPerfMs: [1010, 1030, 1600, 2900, 2920],
    longtasks: [{ startPerfMs: 1500, durationMs: 120 }],
    ...over,
  });
  const win = { startMs: 16_000, endMs: 17_000 };
  // pointerCall=16000; firstTrusted perf 1000 -> epoch 16000 (offset 15000); click perf 1100; ready perf 2900.
  const afterDom = assessTabTrace({
    invokeInstalled: false, cleaned: CLEAN2, cleanedAttempts: 1,
    read: baseRead({
      targetReadyAtPerfMs: 2900, anyReadyAtPerfMs: 2900,
      pointerEvents: [
        { type: "pointerdown", trusted: true, eventTimeStampMs: 1000, captureAtPerfMs: 1002, bubbleAtPerfMs: 1005, captureDelayMs: 2, dispatchSpanMs: 3, x: 50, y: 60 },
        { type: "click", trusted: true, eventTimeStampMs: 1100, captureAtPerfMs: 1102, bubbleAtPerfMs: 1110, captureDelayMs: 2, dispatchSpanMs: 8, x: 50, y: 60 },
      ],
    }),
    activationWindowMs: { ...win, targetPoint: { x: 50, y: 60 } }, pointerDoneMs: 16_200, uncertaintyMs: 5,
  });
  assert.equal(afterDom.dispatch.beforeDispatchMs, 0);
  assert.equal(afterDom.dispatch.duringDispatchMs, 108);
  assert.equal(afterDom.dispatch.afterDispatchToReadyMs, 1790);
  assert.equal(afterDom.dispatch.verdict, "after-dispatch-to-panel-ready");
  assert.equal(afterDom.dispatch.clickToTargetReadyMs, 1800);
  assert.equal(afterDom.dispatch.nextFrameAfterClickMs, 500, "next rAF after click@1100 is 1600");
  assert.equal(afterDom.dispatch.maxFrameGapInWindowMs, 1300, "gaps 20/570/1300 inside [firstTrusted, targetReady]");
  assert.equal(afterDom.dispatch.longtasksInWindow.count, 1);
  assert.equal(afterDom.dispatch.longtasksInWindow.maxDurationMs, 120);
  // No trusted events: verdict unknown, legs null, missing flagged; never zero.
  const noTrusted = assessTabTrace({
    invokeInstalled: false, cleaned: CLEAN2, cleanedAttempts: 1,
    read: baseRead({ targetReadyAtPerfMs: 2900, pointerEvents: [] }),
    activationWindowMs: win, pointerDoneMs: 16_050, uncertaintyMs: 5,
  });
  assert.equal(noTrusted.dispatch.verdict, "unknown-missing-data");
  assert.equal(noTrusted.dispatch.beforeDispatchMs, null);
  assert.equal(noTrusted.dispatch.coverage, "unavailable");
  assert.ok(noTrusted.missing.some((m) => /trusted pointer\/click dispatch NOT MEASURED/.test(m)));
  // Timeout outcome shape: no targetReady mark -> after leg null -> unknown, never a success reading.
  const noReady = assessTabTrace({
    invokeInstalled: false, cleaned: CLEAN2, cleanedAttempts: 1,
    read: baseRead({
      targetReadyAtPerfMs: null,
      pointerEvents: [{ type: "click", trusted: true, eventTimeStampMs: 1100, captureAtPerfMs: 1102, bubbleAtPerfMs: 1110, captureDelayMs: 2, dispatchSpanMs: 8 }],
    }),
    activationWindowMs: win, pointerDoneMs: 16_050, uncertaintyMs: 5,
  });
  assert.equal(noReady.dispatch.afterDispatchToReadyMs, null);
  assert.equal(noReady.dispatch.verdict, "unknown-missing-data");
});

const CLEAN2 = { invokeRestored: true, observerDisconnected: true, listenersRemoved: true, remaining: false };

test("in-page trace (vm): trusted pointer/click stamps, untrusted counted-not-kept, cleanup removes listeners", () => {
  const page = fakePage();
  const token = "__hspTabTrace_dispatch1";
  page.run(tabTraceInstallScript(token, "Heavy worker 1"));
  assert.ok(page.listenerCount() >= 10, "capture+bubble listeners installed (5 types x 2)");
  const target = { tagName: "BUTTON", getAttribute: () => "subagent-dock-row-main", closest: () => null };
  page.setNow(1002);
  page.fireDomEvent({ type: "pointerdown", isTrusted: true, timeStamp: 1000, clientX: 10, clientY: 20, target });
  page.setNow(1006);
  page.fireDomEvent({ type: "click", isTrusted: true, timeStamp: 1040, clientX: 10, clientY: 20, target });
  page.setNow(1045);
  page.fireDomEvent({ type: "click", isTrusted: false, timeStamp: 1042, clientX: 1, clientY: 1, target });
  const read = page.run(tabTraceReadScript(token));
  assert.equal(read.pointerListenersInstalled, true);
  assert.equal(read.untrustedPointerCount, 2, "one untrusted click counts in both phases and is never retained");
  const trusted = [...read.pointerEvents];
  assert.equal(trusted.length, 2);
  assert.equal(trusted[0].type, "pointerdown");
  assert.equal(trusted[0].captureDelayMs, 2);
  assert.equal(trusted[0].dispatchSpanMs, 0, "same-tick capture/bubble in the fake page");
  assert.ok(!trusted.some((e) => e.eventTimeStampMs === 1042), "untrusted event absent from measured stamps");
  page.setNow(1100);
  page.runFrames();
  const read2 = page.run(tabTraceReadScript(token));
  assert.ok([...read2.framesPerfMs].includes(1100), "rAF frame timestamps recorded");
  page.emitLongtask({ startTime: 1001, duration: 90 });
  const read3 = page.run(tabTraceReadScript(token));
  assert.deepEqual([{ ...read3.longtasks[0] }], [{ startPerfMs: 1001, durationMs: 90 }]);
  const cleaned = page.run(tabTraceCleanupScript(token));
  assert.equal(cleaned.listenersRemoved, true);
  assert.equal(page.listenerCount(), 0, "all scoped listeners removed on cleanup");
});

test("assessInputDiagnostic: trusted CDP insert legs; untrusted/missing stays unknown; never poll-free claim", () => {
  const read = {
    readEpochMs: 21_000, readPerfMs: 6_000, installed: true, trustedSeen: true,
    framesPerfMs: [1010, 1050, 1400],
    events: [
      { type: "input", trusted: true, composerMain: true, eventTimeStampMs: 1000, atPerfMs: 1004, inputType: "insertText", dataLength: 12 },
      { type: "input", trusted: false, eventTimeStampMs: 900, atPerfMs: 900, inputType: "insertText", dataLength: 7 },
    ],
  };
  const out = assessInputDiagnostic({ read, sentAtEpochMs: 15_990, textVisibleAtEpochMs: 16_090, uncertaintyMs: 4, cleaned: { listenersRemoved: true, remaining: false } });
  assert.equal(out.coverage, "measured");
  assert.match(out.kind, /cdp-insertText-trusted-batch/);
  assert.match(out.kind, /NOT physical per-key/);
  assert.match(out.legacyKind, /execCommand.*untrusted/);
  assert.equal(out.browserEventAtPerfMs, 1000);
  assert.equal(out.runnerToBrowserEventMs, 10, "16000-15990 via paired bracket (offset 15000)");
  assert.equal(out.browserEventToNextFrameMs, 10, "next frame 1010");
  assert.equal(out.sentToNextFrameMs, 20);
  assert.equal(out.textVisibleMs, 100, "legacy poll leg kept separately");
  assert.equal(out.untrustedEventCount, 1);
  assert.equal(out.verdict, "no-single-dominant-segment", "equal 10ms legs: neither dominates at the >=100ms/2x rule");
  const missing = assessInputDiagnostic({ read: null, sentAtEpochMs: 1, cleaned: null });
  assert.equal(missing.verdict, "unknown-missing-data");
  assert.equal(missing.browserEventToNextFrameMs, null);
  const untrustedOnly = assessInputDiagnostic({
    read: { ...read, events: [{ type: "input", trusted: false, eventTimeStampMs: 1000, atPerfMs: 1000 }], trustedSeen: false },
    sentAtEpochMs: 15_990, cleaned: { listenersRemoved: true, remaining: false },
  });
  assert.equal(untrustedOnly.coverage, "unavailable", "execCommand-shape (untrusted) input is never credited as trusted");
  assert.equal(untrustedOnly.verdict, "unknown-missing-data");
});

test("runner seam: dispatched legs + access kind + input diagnostic stay outside every budget", () => {
  const source = readFileSync(new URL("../../scripts/e2e-heavy-session-product.mjs", import.meta.url), "utf8");
  assert.ok(source.includes("accessKind,\n        workerIndex: index,\n        accessOrdinal,"), "access kind attached at the timing seam");
  assert.ok(source.includes("tabProbe.dispatch = tabTiming.rpc?.dispatch ?? null;"), "dispatch verdict attached to the probe (diagnostic only)");
  assert.ok(source.includes("targetPoint: stableReady?.rect ? { x: stableReady.rect.x, y: stableReady.rect.y } : null"), "verified press point passed as the only accepted click identity");
  const validationAt = source.indexOf("let finalOutcome");
  const timingAt = source.indexOf("const tabTiming = buildTabSwitchTiming({");
  const pushAt = source.indexOf("tabSwitchMs.push(ms);", validationAt);
  assert.ok(validationAt > 0 && validationAt < timingAt, "identity/tab-id validation finalises outcome BEFORE the timing sample is built");
  assert.ok(pushAt > timingAt && source.slice(timingAt, pushAt).includes("if (validationError) throw validationError;"), "budget push only after validation passed");
  assert.ok(source.includes("successfulOpenCountsByWorker.set(index, (successfulOpenCountsByWorker.get(index) ?? 0) + 1);"), "ordinal advances only on recorded success");
  assert.ok(source.includes('from "./e2e/heavy-session-input-diagnostic.mjs"'), "input diagnostic logic lives in its own module");
  const idleAt = source.indexOf('await driver.waitForIdle(sessionId, "root turn idle");');
  const diagCallAt = source.indexOf("await probeInputDiagnosticOnce().catch(() => null);", idleAt);
  assert.ok(idleAt > 0 && diagCallAt > idleAt, "diagnostic runs in the idle tail after root turn idle, not during streaming");
  const legacyCallAt = source.indexOf("await probeInputOnce();");
  assert.ok(legacyCallAt > 0 && legacyCallAt < idleAt, "legacy budget probe stays in the standard flow before idle");
  assert.ok(source.includes("await probeInputOnce();") && source.includes("await probeInputDiagnosticOnce().catch(() => null);"), "legacy probe runs first and is retained; diagnostic is additional");
  const probeAt = source.indexOf("const probeInputOnce = async () => {");
  const diagAt = source.indexOf("const probeInputDiagnosticOnce = async () => {");
  const legacyPushAt = source.indexOf("inputMs.push(ms);", probeAt);
  assert.ok(probeAt > 0 && diagAt > probeAt && legacyPushAt > probeAt && legacyPushAt < diagAt, "legacy inputMs push untouched and before the diagnostic definition");
  assert.ok(!source.slice(diagAt, diagAt + 2500).includes("inputMs.push"), "diagnostic wrapper never enters the budget sample array");
  assert.ok(source.includes("const inputDiagnosticSamples = [];"), "diagnostic samples declared at runFull scope");
  const diagModule = readFileSync(new URL("./heavy-session-input-diagnostic.mjs", import.meta.url), "utf8");
  const cleanAt = diagModule.indexOf("inputDiagnosticCleanupScript(token)");
  const clearAt = diagModule.indexOf("inputDiagnosticClearScript()");
  assert.ok(cleanAt > 0 && clearAt > cleanAt, "in the diagnostic module, listener cleanup precedes draft clearing");
  assert.ok(diagModule.includes("INPUT_DIAGNOSTIC_TIMEOUT_MS = 5_000"), "bounded short timeout");
  assert.ok(diagModule.includes("main-composer-not-empty"), "non-empty draft refusal is explicit");
  assert.ok(diagModule.includes("error.sample = sample") || diagModule.includes("err.sample = sample"), "failures carry the assessed sample, never swallowed");
});

test("dispatch: first open with TWO trusted clicks — header toggle rejected, target click accepted", () => {
  // Review F1 shape: the trace window contains the dock-expand header
  // click (earlier, different coordinates) AND the verified target
  // click inside pointerCall->pointerDone. Only the target click may
  // anchor the legs.
  const out = assessTabTrace({
    invokeInstalled: false, cleaned: CLEAN2, cleanedAttempts: 1,
    read: {
      readEpochMs: 20_000, readPerfMs: 5_000, callCount: 0, droppedCount: 0,
      invokeTraced: false, observerInstalled: true, observerDisconnectedAtPerfMs: 4000,
      pointerListenersInstalled: true, rafInstalled: true, longtaskObsInstalled: true,
      targetReadyAtPerfMs: 2900, anyReadyAtPerfMs: 2900,
      framesPerfMs: [1010, 1610, 2910], longtasks: [],
      pointerEvents: [
        // header toggle: epoch 15500 (before pointerCall 16000), wrong coords
        { type: "click", trusted: true, eventTimeStampMs: 500, captureAtPerfMs: 502, bubbleAtPerfMs: 508, captureDelayMs: 2, dispatchSpanMs: 6, x: 9, y: 9 },
        { type: "pointerdown", trusted: true, eventTimeStampMs: 1000, captureAtPerfMs: 1001, bubbleAtPerfMs: 1003, captureDelayMs: 1, dispatchSpanMs: 2, x: 50, y: 60 },
        { type: "click", trusted: true, eventTimeStampMs: 1020, captureAtPerfMs: 1021, bubbleAtPerfMs: 1030, captureDelayMs: 1, dispatchSpanMs: 9, x: 50, y: 60 },
      ],
    },
    activationWindowMs: { startMs: 16_000, endMs: 17_000, targetPoint: { x: 50, y: 60 } },
    pointerDoneMs: 16_050, uncertaintyMs: 5,
  });
  assert.equal(out.dispatch.acceptedEventCount, 2, "only target-point events inside the pointer window are accepted");
  assert.equal(out.dispatch.rejectedTrustedEventCount, 1, "header-toggle click counted as rejected, never as the press");
  assert.equal(out.dispatch.firstTrustedAtPerfMs, 1000, "anchored on the target press, not the header click at 500");
  assert.equal(out.dispatch.clickAtPerfMs, 1020);
  assert.equal(out.dispatch.beforeDispatchMs, 0);
  assert.equal(out.dispatch.coverage, "measured");
  // Without a target point the same trace manufactures nothing.
  const noPoint = assessTabTrace({
    invokeInstalled: false, cleaned: CLEAN2, cleanedAttempts: 1,
    read: {
      readEpochMs: 20_000, readPerfMs: 5_000, callCount: 0, droppedCount: 0, invokeTraced: false,
      observerInstalled: true, targetReadyAtPerfMs: 2900, framesPerfMs: [2910], longtasks: [],
      pointerEvents: [{ type: "click", trusted: true, eventTimeStampMs: 1020, captureAtPerfMs: 1021, bubbleAtPerfMs: 1030, captureDelayMs: 1, dispatchSpanMs: 9, x: 50, y: 60 }],
    },
    activationWindowMs: { startMs: 16_000, endMs: 17_000 }, pointerDoneMs: 16_050, uncertaintyMs: 5,
  });
  assert.equal(noPoint.dispatch.acceptedEventCount, 0);
  assert.equal(noPoint.dispatch.beforeDispatchMs, null);
  assert.equal(noPoint.dispatch.coverage, "unavailable");
  assert.equal(noPoint.dispatch.verdict, "unknown-missing-data");
  // Unconfirmed cleanup (listenersRemoved absent) manufactures no legs.
  const unclean = assessTabTrace({
    invokeInstalled: false, cleaned: { invokeRestored: true, observerDisconnected: true, remaining: false }, cleanedAttempts: 1,
    read: {
      readEpochMs: 20_000, readPerfMs: 5_000, callCount: 0, droppedCount: 0, invokeTraced: false,
      observerInstalled: true, targetReadyAtPerfMs: 2900, framesPerfMs: [2910], longtasks: [],
      pointerEvents: [{ type: "click", trusted: true, eventTimeStampMs: 1020, captureAtPerfMs: 1021, bubbleAtPerfMs: 1030, captureDelayMs: 1, dispatchSpanMs: 9, x: 50, y: 60 }],
    },
    activationWindowMs: { startMs: 16_000, endMs: 17_000, targetPoint: { x: 50, y: 60 } }, pointerDoneMs: 16_050, uncertaintyMs: 5,
  });
  assert.equal(unclean.dispatch.beforeDispatchMs, null, "listenersRemoved absent (not ===true) -> cleanup unconfirmed -> no legs");
  assert.equal(unclean.dispatch.coverage, "unavailable");
  assert.equal(unclean.dispatch.cleanupConfirmed, false);
  assert.equal(unclean.dispatch.pressToClickMs, null, "derived durations are also nulled when cleanup is unconfirmed");
  assert.equal(unclean.dispatch.clickToTargetReadyMs, null);
  assert.equal(unclean.dispatch.nextFrameAfterClickMs, null);
  assert.equal(unclean.dispatch.nextFrameAfterTargetReadyMs, null);
  assert.equal(unclean.dispatch.maxFrameGapInWindowMs, null);
  assert.equal(unclean.dispatch.clickCaptureDelayMs, null);
  assert.equal(unclean.dispatch.clickDispatchSpanMs, null);
  assert.equal(unclean.dispatch.longtasksInWindow.count, null);
  assert.equal(unclean.dispatch.longtasksInWindow.maxDurationMs, null);
  assert.ok(unclean.missing.some((m) => /listeners removal unconfirmed/.test(m)));
});

test("input diagnostic runner: refuses non-empty draft, binds main composer, confirms cleanup", async () => {
  const makeDriver = ({ draft = "", focusOk = true, trustedMain = true } = {}) => {
    let composerText = draft;
    let listeners = 0;
    const calls = [];
    return {
      calls,
      listenerCount: () => listeners,
      composerText: () => composerText,
      async evaluate(script) {
        calls.push(script);
        if (script.includes("rec.events.push")) { listeners += 1; return { installed: true }; }
        if (script.includes("main-composer-not-empty")) {
          return focusOk && draft === ""
            ? { focused: true, empty: true, reason: null }
            : { focused: false, empty: draft === "", reason: draft !== "" ? "main-composer-not-empty" : "focus-not-verified" };
        }
        if (script.includes("draft-changed-since-probe")) {
          if (composerText !== "hvprobeDiag") return { cleared: false, reason: "draft-changed-since-probe" };
          composerText = "";
          return { cleared: true, reason: null };
        }
        if (script.includes("readPerfMs")) {
          return {
            readEpochMs: Date.now(), readPerfMs: performance.now(), installed: true,
            framesPerfMs: [performance.now() + 5],
            events: trustedMain
              ? [{ type: "input", trusted: true, composerMain: true, eventTimeStampMs: performance.now(), atPerfMs: performance.now(), inputType: "insertText", dataLength: 11 }]
              : [{ type: "input", trusted: true, composerMain: false, eventTimeStampMs: performance.now(), atPerfMs: performance.now(), inputType: "insertText", dataLength: 11 }],
          };
        }
        if (script.includes("listenersRemoved")) { listeners = 0; return { listenersRemoved: true, remaining: false }; }
        if (script.includes("textContent ??")) return composerText;
        return null;
      },
      async insertText(text) { calls.push(`insertText:${text}`); composerText = text; },
    };
  };
  // Happy path: empty verified composer, trusted main-target event.
  const okDriver = makeDriver();
  const sample = await runInputDiagnostic(okDriver, { token: "__hspInputDiag_ok" });
  assert.equal(sample.coverage, "measured");
  assert.equal(okDriver.composerText(), "", "probe draft cleared after success");
  assert.equal(okDriver.listenerCount(), 0, "listeners removed");
  assert.ok(okDriver.calls.some((c) => String(c).startsWith("insertText:hvprobeDiag")), "real CDP insertText used");
  // Non-empty user draft: refused BEFORE any insertion, draft untouched.
  const busy = makeDriver({ draft: "user draft" });
  await assert.rejects(() => runInputDiagnostic(busy, { token: "__hspInputDiag_busy" }), /main-composer-not-empty/);
  assert.equal(busy.composerText(), "user draft", "user draft never overwritten or cleared");
  assert.ok(!busy.calls.some((c) => String(c).startsWith("insertText")), "no insertion attempted against a user draft");
  // Trusted event on a DIFFERENT composer: not credited.
  const other = makeDriver({ trustedMain: false });
  const otherSample = await runInputDiagnostic(other, { token: "__hspInputDiag_other" }).catch((e) => e.sample ?? Promise.reject(e));
  assert.equal(otherSample.coverage, "unavailable");
  assert.equal(otherSample.trustedOtherTargetCount, 1);
});

test("summary RPC: frozen-bridge observer-only samples are NOT traced (real frozen shape)", () => {
  // Review calibration shape: invoke wrapping refused (frozen
  // contextBridge) but the panel observer installed. Those samples
  // carry panel marks, yet must count traced=0 / missing=N for RPC.
  const frozenSample = (readyPerf) => assessTabTrace({
    invokeInstalled: false,
    cleaned: CLEAN2,
    cleanedAttempts: 1,
    read: {
      readEpochMs: 20_000, readPerfMs: 5_000, callCount: 0, droppedCount: 0, invokeTraced: false,
      observerInstalled: true, observerDisconnectedAtPerfMs: readyPerf,
      targetPresentAtPerfMs: readyPerf - 100, targetReadyAtPerfMs: readyPerf,
      pointerListenersInstalled: true, rafInstalled: true, longtaskObsInstalled: true,
      framesPerfMs: [readyPerf], longtasks: [],
      pointerEvents: [{ type: "click", trusted: true, eventTimeStampMs: readyPerf - 200, captureAtPerfMs: readyPerf - 199, bubbleAtPerfMs: readyPerf - 190, captureDelayMs: 1, dispatchSpanMs: 9, x: 50, y: 60 }],
    },
    activationWindowMs: { startMs: 16_000, endMs: 19_000, targetPoint: { x: 50, y: 60 } },
    pointerDoneMs: 16_050, uncertaintyMs: 5,
  });
  for (const rp of [1700, 1800, 1900]) {
    const a = frozenSample(rp);
    assert.equal(a.invokeInstalled, false);
    assert.equal(a.observerInstalled, true);
    assert.equal(a.coverage, "partial", "observer-only is partial dispatch/panel evidence");
  }
  const t1 = fullTiming(); t1.rpc = frozenSample(1700);
  const t2 = fullTiming(); t2.rpc = frozenSample(1800);
  const t3 = fullTiming(); t3.rpc = frozenSample(1900);
  const summary = summarizeTabTimingSamples([t1, t2, t3]);
  assert.equal(summary.rpc.tracedSamples, 0, "observer-only never counts as RPC-traced");
  assert.equal(summary.rpc.observerOnlySamples, 3);
  assert.equal(summary.rpc.unavailableSamples, 0);
  assert.equal(summary.rpc.missing, 3, "RPC missing counts observer-only samples too");
  assert.deepEqual(summary.rpc.channels, {}, "no fabricated RPC channel spans from observer-only samples");
  // A genuinely traced sample still counts exactly once.
  const tracedSample = assessTabTrace({
    invokeInstalled: true, cleaned: CLEAN2, cleanedAttempts: 1,
    read: {
      readEpochMs: 20_000, readPerfMs: 5_000, callCount: 1, droppedCount: 0, invokeTraced: true,
      observerInstalled: true,
      requests: [{ seq: 1, channel: "pi-desktop/session/get", startedPerfMs: 1000, durationMs: 300, outcome: "resolved" }],
    },
    activationWindowMs: { startMs: 16_000, endMs: 17_000 }, pointerDoneMs: 16_000, uncertaintyMs: 0,
  });
  const t4 = fullTiming(); t4.rpc = tracedSample;
  const mixed = summarizeTabTimingSamples([t4, t1]);
  assert.equal(mixed.rpc.tracedSamples, 1);
  assert.equal(mixed.rpc.observerOnlySamples, 1);
  assert.equal(mixed.rpc.missing, 1);
  assert.equal(mixed.rpc.channels["pi-desktop/session/get"].count, 1);
});

// ---- expandDock breakdown (focused, real observer stamps only) ----
function expandStamps({ expanded = false } = {}) {
  const at = (phase, atMs, extra = {}) => ({ phase, atMs, ...extra });
  const stamps = [
    at("resolve-start", T0 + 14),
    at("resolve-done", T0 + 20),
    at("expand-start", T0 + 21),
    at("expand-dock-ready", T0 + 30),
    at("expand-header-resolved", T0 + 38, expanded
      ? { headerFound: true, ariaExpanded: "true", headerState: "expanded", toggleNeeded: false }
      : { headerFound: true, ariaExpanded: "false", headerState: "collapsed", toggleNeeded: true }),
  ];
  if (!expanded) {
    stamps.push(
      at("toggle-stable-ready", T0 + 55, { sig: "10,20,30,10", x: 10, y: 20 }),
      at("toggle-click-call", T0 + 56),
      at("toggle-click-done", T0 + 70),
    );
  }
  stamps.push(
    at("expand-usable-ready", T0 + (expanded ? 45 : 76), { headerFound: true, ariaExpanded: "true", usableTabCount: expanded ? 3 : 12 }),
    at("expand-done", T0 + (expanded ? 50 : 80)),
    at("stable-wait-start", T0 + (expanded ? 52 : 82)),
    at("settle-done", T0 + (expanded ? 152 : 182)),
    at("stable-ready", T0 + (expanded ? 452 : 482)),
    at("pointer-call", T0 + (expanded ? 454 : 484)),
    at("pointer-done", T0 + (expanded ? 460 : 490)),
    at("panel-wait-start", T0 + (expanded ? 461 : 491)),
    at("panel-found", T0 + (expanded ? 486 : 516)),
    at("panel-ready-start", T0 + (expanded ? 487 : 517)),
    at("panel-ready", T0 + (expanded ? 587 : 617)),
  );
  return stamps;
}

test("expandBreakdown: collapsed dock splits dockExpand into real stamped legs that sum to the segment", () => {
  const timing = fullTiming({ stamps: expandStamps() });
  assert.equal(seg(timing, "dockExpand").ms, 59, "legacy dockExpand segment unchanged");
  const b = timing.expandBreakdown;
  assert.ok(b, "expandBreakdown present when expand stamps exist");
  assert.equal(b.headerState, "collapsed");
  assert.equal(b.toggleNeeded, true);
  assert.equal(b.toggleSkippedReason, null);
  assert.equal(b.usableTabCount, 12);
  assert.equal(b.postClickAriaExpanded, "true");
  assert.equal(b.segments.dockPresentWaitMs, 9, "expand-start -> expand-dock-ready");
  assert.equal(b.segments.headerResolveMs, 8, "expand-dock-ready -> expand-header-resolved");
  assert.equal(b.segments.toggleStabilizeMs, 17, "expand-header-resolved -> toggle-stable-ready (clickCandidate resolve+stable polls)");
  assert.equal(b.segments.toggleClickCdpMs, 14, "toggle-click-call -> toggle-click-done (CDP realClick round-trip)");
  assert.equal(b.segments.usableCheckMs, 6, "toggle-click-done -> expand-usable-ready");
  const subSum = b.segmentsList.reduce((a, x) => a + (x.ms ?? 0), 0);
  assert.equal(subSum, 59, "sub-legs + intra-expand gaps reconstruct dockExpand exactly");
  assert.equal(b.stableSig, "10,20,30,10");
  assert.deepEqual(b.stablePoint, { x: 10, y: 20 });
  assert.match(b.basis, /NOT renderer\/React\/paint timing/);
  const sum = timing.segments.reduce((a, x) => a + (x.ms ?? 0), 0);
  assert.equal(sum, 620, "total partition unchanged by the breakdown");
});

test("expandBreakdown: already-expanded dock reports toggle legs missing (null, never 0) and usable evidence", () => {
  const timing = fullTiming({ stamps: expandStamps({ expanded: true }), endMs: T0 + 590, totalMs: 590 });
  assert.equal(seg(timing, "dockExpand").ms, 29);
  const b = timing.expandBreakdown;
  assert.equal(b.headerState, "expanded");
  assert.equal(b.toggleNeeded, false);
  assert.equal(b.toggleSkippedReason, "already-expanded");
  assert.equal(b.segments.toggleStabilizeMs, null, "no toggle click happened: leg is missing, not zero");
  assert.equal(b.segments.toggleClickCdpMs, null);
  assert.equal(b.segments.dockPresentWaitMs, 9);
  assert.equal(b.segments.headerResolveMs, 8);
  assert.equal(b.usableTabCount, 3);
  assert.ok(b.coverageMissing.some((m) => /toggle click absent/.test(m)), "absence is named, never implied measured");
  assert.equal(b.stableSig, null);
});

test("expandBreakdown: legacy stamps without sub-phases report the sub-split missing, never zero", () => {
  const timing = fullTiming();
  const b = timing.expandBreakdown;
  assert.equal(b.present, false);
  assert.equal(b.headerState, "unknown");
  assert.equal(b.toggleNeeded, null);
  assert.equal(b.usableTabCount, null);
  for (const v of Object.values(b.segments)) assert.equal(v, null, "every sub-leg missing, never fabricated 0");
  assert.ok(b.coverageMissing.some((m) => /sub-split/.test(m) && /missing, not zero/.test(m)));
  assert.equal(seg(timing, "dockExpand").ms, 59, "aggregate segment still measured from start/done stamps");
  assert.ok(timing.coverageMissing.some((m) => /expandBreakdown sub-stamps absent/.test(m)));
});

test("expandBreakdown: out-of-order sub-stamp nulls that leg and is reported invalid", () => {
  const stamps = expandStamps().map((s) => (s.phase === "toggle-click-done" ? { ...s, atMs: T0 + 40 } : s));
  const timing = fullTiming({ stamps });
  const b = timing.expandBreakdown;
  assert.equal(b.segments.toggleClickCdpMs, null);
  assert.ok(b.invalidSegments.includes("toggleClickCdp"), "out-of-order leg named in invalidSegments");
  assert.equal(seg(timing, "dockExpand").ms, 59, "aggregate segment unaffected");
});

test("expandBreakdown summary: success-only sub-leg stats with missing counts and header-state counts", () => {
  const collapsed = fullTiming({ stamps: expandStamps() });
  const expanded = fullTiming({ stamps: expandStamps({ expanded: true }), endMs: T0 + 590, totalMs: 590 });
  const legacy = fullTiming();
  const summary = summarizeTabTimingSamples([collapsed, expanded, legacy]);
  const eb = summary.expandBreakdown;
  assert.equal(eb.samples, 3);
  assert.equal(eb.withBreakdown, 2);
  assert.equal(eb.missing, 1, "legacy sample without sub-stamps is missing, never zero legs");
  assert.equal(eb.segments.toggleClickCdpMs.count, 1);
  assert.equal(eb.segments.toggleClickCdpMs.p95, 14);
  assert.equal(eb.segments.toggleClickCdpMs.missing, 2, "already-expanded + legacy both missing for the click leg");
  assert.equal(eb.segments.dockPresentWaitMs.count, 2);
  assert.deepEqual(eb.headerStateCounts, { collapsed: 1, expanded: 1, missing: 0, unknown: 1 });
  assert.deepEqual(eb.usableTabCount, { count: 2, min: 3, p50: 3, p95: 12, max: 12, mean: 7.5 });
});

// ---- bounded target timing: trusted click -> present / ready (diagnostic) ----
function targetTrace({ clickAt = 1100, present = 1180, ready = 1300, cleaned = CLEAN2, events = null, dispatch = null, observerInstalled = true } = {}) {
  const read = {
    readEpochMs: 20_000, readPerfMs: 5_000, callCount: 0, droppedCount: 0, invokeTraced: false,
    observerInstalled, observerDisconnectedAtPerfMs: 4000,
    targetPresentAtPerfMs: present, targetReadyAtPerfMs: ready,
    pointerListenersInstalled: true, rafInstalled: true, longtaskObsInstalled: true,
    framesPerfMs: [], longtasks: [],
    pointerEvents: events ?? [
      { type: "pointerdown", trusted: true, eventTimeStampMs: clickAt - 100, captureAtPerfMs: clickAt - 99, bubbleAtPerfMs: clickAt - 95, captureDelayMs: 1, dispatchSpanMs: 4, x: 50, y: 60 },
      { type: "click", trusted: true, eventTimeStampMs: clickAt, captureAtPerfMs: clickAt + 2, bubbleAtPerfMs: clickAt + 10, captureDelayMs: 2, dispatchSpanMs: 8, x: 50, y: 60 },
    ],
  };
  const trace = assessTabTrace({
    invokeInstalled: false, cleaned, cleanedAttempts: 1, read,
    activationWindowMs: { startMs: 16_000, endMs: 17_000, targetPoint: { x: 50, y: 60 } },
    pointerDoneMs: 16_200, uncertaintyMs: 5,
  });
  if (dispatch) trace.dispatch = { ...trace.dispatch, ...dispatch };
  return { trace, read };
}
function targetSample(surface, traceOver) {
  const { trace, read } = targetTrace(traceOver);
  const stamps = fullStamps().map((s) => (s.phase === "stable-ready" ? { ...s, surface } : s));
  const timing = buildTabSwitchTiming({
    startMs: T0, endMs: T0 + 620, totalMs: 620, runnerResolveStartMs: T0, runnerResolveEndMs: T0 + 12,
    stamps, panelReady: true, sampleOutcome: "ready",
  });
  timing.rpc = trace;
  timing.rpc.targetTiming = assessTargetTiming({ trace, read });
  return timing;
}

test("targetTiming: trusted click -> present/ready perf spans, independent of the full journey", () => {
  const { trace, read } = targetTrace({});
  const tt = assessTargetTiming({ trace, read });
  assert.equal(tt.coverage, "measured");
  assert.equal(tt.clickAtPerfMs, 1100, "accepted trusted click anchors the spans");
  assert.equal(tt.clickToTargetPresentMs, 80, "1180-1100 target DOM presence, not paint/React commit");
  assert.equal(tt.clickToTargetReadyMs, 200, "1300-1100 target hydration ready");
  assert.deepEqual(tt.rejectedReasons, []);
  // Equality boundary: a mark at the click instant is a valid zero span.
  // Equality boundary: a present mark at the click instant is a valid
  // zero span (ready sits at the click bubble instant so no derived
  // ready leg goes negative).
  const zero = targetTrace({ present: 1100, ready: 1110 });
  assert.equal(assessTargetTiming(zero).clickToTargetPresentMs, 0);
  assert.equal(assessTargetTiming(zero).clickToTargetReadyMs, 10);
});

test("targetTiming: pre-activated/pre-click stamps and negative derived values reject to null, never clamped", () => {
  // Target already present/ready BEFORE the click (pre-activated panel).
  const pre = targetTrace({ present: 900, ready: 1050 });
  const tt = assessTargetTiming(pre);
  assert.equal(tt.clickToTargetPresentMs, null);
  assert.equal(tt.clickToTargetReadyMs, null, "ready before the click is not click latency");
  assert.ok(tt.rejectedReasons.some((r) => /precedes accepted trusted click/.test(r)));
  // Existing negative derived value refuses its leg even when raw marks order fine.
  const neg = targetTrace({ dispatch: { clickToTargetReadyMs: -12 } });
  const ntt = assessTargetTiming(neg);
  assert.equal(ntt.clickToTargetReadyMs, null, "negative derived ready value rejected, never reported");
  assert.equal(ntt.clickToTargetPresentMs, 80, "present leg unaffected by a ready-only negative");
  assert.ok(ntt.rejectedReasons.some((r) => /negative derived/.test(r)));
  const negP = targetTrace({ dispatch: { afterDispatchToReadyMs: -3 } });
  assert.equal(assessTargetTiming(negP).clickToTargetReadyMs, null, "negative afterDispatchToReadyMs also refuses the ready leg");
});

test("targetTiming: missing/unconfirmed/toggle-only/timeout shapes manufacture no spans", () => {
  // Missing ready mark.
  const noReady = targetTrace({ ready: null });
  const a = assessTargetTiming(noReady);
  assert.equal(a.clickToTargetReadyMs, null);
  assert.equal(a.clickToTargetPresentMs, 80, "present leg still measured independently");
  // Missing observer.
  const noObs = targetTrace({ observerInstalled: false });
  assert.equal(assessTargetTiming(noObs).clickToTargetPresentMs, null);
  assert.equal(assessTargetTiming(noObs).coverage, "unavailable");
  // Unconfirmed cleanup (listenersRemoved absent) rejects both legs.
  const unclean = targetTrace({ cleaned: { invokeRestored: true, observerDisconnected: true, remaining: false } });
  const u = assessTargetTiming(unclean);
  assert.equal(u.clickToTargetPresentMs, null);
  assert.equal(u.clickToTargetReadyMs, null);
  assert.ok(u.rejectedReasons.some((r) => /cleanup unconfirmed/.test(r)));
  // Toggle-only trace: the only trusted click is the dock header toggle
  // (wrong coords / before the pointer window) -> no accepted target click.
  const toggle = targetTrace({
    events: [
      { type: "click", trusted: true, eventTimeStampMs: 500, captureAtPerfMs: 502, bubbleAtPerfMs: 508, captureDelayMs: 2, dispatchSpanMs: 6, x: 9, y: 9 },
    ],
  });
  const t = assessTargetTiming(toggle);
  assert.equal(t.clickToTargetPresentMs, null);
  assert.equal(t.clickToTargetReadyMs, null);
  assert.ok(t.rejectedReasons.some((r) => /no accepted trusted/.test(r)), "header toggle never anchors target timing");
  // Timeout shape: no ready mark and no accepted click -> unavailable.
  const timeout = targetTrace({ ready: null, events: [] });
  assert.equal(assessTargetTiming(timeout).coverage, "unavailable");
  // Absent trace/read inputs.
  assert.equal(assessTargetTiming({ trace: null, read: null }).clickToTargetReadyMs, null);
  assert.equal(assessTargetTiming({ trace: targetTrace({}).trace, read: null }).clickToTargetPresentMs, null);
});

test("click surface: verified phase labels split dock vs card; anything else unknown, no title retained", () => {
  assert.equal(classifyTabClickSurface("dock-row-open:Heavy worker 1"), "dock");
  assert.equal(classifyTabClickSurface("task-card-open:Heavy worker 1"), "card");
  assert.equal(classifyTabClickSurface("dock"), "dock");
  assert.equal(classifyTabClickSurface("card"), "card");
  assert.equal(classifyTabClickSurface("open-by-title"), "unknown");
  assert.equal(classifyTabClickSurface("dock-row-opened:Heavy worker 1"), "unknown", "prefix-sharing longer label is not the dock surface (delimiter-exact)");
  assert.equal(classifyTabClickSurface("dock-row-open:"), "unknown", "empty title after delimiter does not classify");
  assert.equal(classifyTabClickSurface("task-card-opened:Heavy worker 1"), "unknown");
  assert.equal(classifyTabClickSurface("task-card-open:"), "unknown");
  assert.equal(classifyTabClickSurface(null), "unknown");
  assert.equal(classifyTabClickSurface("subagent-panel"), "unknown");
  const dock = targetSample("dock-row-open:Heavy worker 1", {});
  assert.equal(dock.clickSurface, "dock");
  assert.ok(!JSON.stringify(dock.clickSurface).includes("Heavy"), "surface kind carries no private title text");
  const card = targetSample("task-card-open:Heavy worker 1", {});
  assert.equal(card.clickSurface, "card");
  const unknown = fullTiming();
  assert.equal(unknown.clickSurface, "unknown", "legacy stamps without a stable-ready surface stay unknown");
});

test("targetTiming summary: success-only, dock/card split, dropped+timeout counted missing, budget untouched", () => {
  const dockOk = targetSample("dock-row-open:Heavy worker 1", {});
  const cardOk = targetSample("task-card-open:Heavy worker 1", { present: 1200, ready: 1400 });
  const dockPre = targetSample("dock-row-open:Heavy worker 1", { present: 900, ready: 1050 });
  const unknownOk = targetSample("open-by-title", { present: 1150, ready: 1250 });
  // Timeout sample carrying a would-be span must never enter success stats.
  const timeout = targetSample("dock-row-open:Heavy worker 1", { present: 1200, ready: 1500 });
  timeout.sampleOutcome = "timeout";
  timeout.isSuccessSample = false;
  const summary = summarizeTabTimingSamples([dockOk, cardOk, dockPre, unknownOk, timeout]);
  const tt = summary.targetTiming;
  assert.equal(tt.successSamples, 4);
  assert.equal(tt.nonSuccessExcluded, 1, "timeout excluded from target-timing stats");
  assert.equal(tt.clickToTargetReadyMs.count, 3, "pre-click ready span dropped, not zero/clamped");
  assert.equal(tt.clickToTargetReadyMs.missing, 1);
  assert.equal(tt.clickToTargetReadyMs.p95, 300, "success ready spans only (200/300/150)");
  assert.equal(tt.clickToTargetPresentMs.count, 3);
  assert.equal(tt.byClickSurface.dock.samples, 2, "dock group: measured + pre-click dropped");
  assert.equal(tt.byClickSurface.dock.clickToTargetReadyMs.count, 1);
  assert.equal(tt.byClickSurface.dock.clickToTargetReadyMs.missing, 1);
  assert.equal(tt.byClickSurface.dock.clickToTargetReadyMs.p95, 200);
  assert.equal(tt.byClickSurface.card.clickToTargetReadyMs.p95, 300);
  assert.equal(tt.byClickSurface.unknown.samples, 1, "unknown surface counted missing-side, never merged into dock/card");
  assert.equal(tt.surfaceMissing, 1);
  assert.equal(tt.rejectedSamples, 1, "only the pre-click sample rejected");
  assert.equal(tt.rejectionKindCounts["pre-click-stamp"], 2, "present+ready both pre-click at source; legacy ready spans already null in dispatch");
  assert.equal(tt.rejectionKindCounts["negative-derived"], undefined, "no retained negative derived reaches the summary from real traces");
  assert.equal(DEFAULT_BUDGETS.tabSwitchP95Ms, 500, "existing 500ms tab-switch budget untouched by diagnostic target timing");
  assert.equal(summary.derived.activationMs.p95, 133, "legacy derived/segments unchanged");
});

test("runner seam: targetTiming rides the same trace, no new CDP call, budget push untouched", () => {
  const source = readFileSync(new URL("../../scripts/e2e-heavy-session-product.mjs", import.meta.url), "utf8");
  const traceAt = source.indexOf("tabTiming.rpc = assessTabTrace({");
  const targetAt = source.indexOf("tabTiming.rpc.targetTiming = assessTargetTiming({ trace: tabTiming.rpc, read: tabTraceRead });");
  const probeAt = source.indexOf("tabProbe.timing = tabTiming;", targetAt);
  assert.ok(traceAt > 0 && targetAt > traceAt && probeAt > targetAt, "targetTiming derived from the existing trace result+read at the same seam");
  assert.ok(source.slice(traceAt, probeAt).includes("tabTraceRead"), "reuses the already-read trace; adds no evaluate/CDP call");
  const slice = source.slice(targetAt, probeAt);
  assert.ok(!slice.includes("driver.evaluate") && !slice.includes("realClick"), "no new CDP/instrumentation in the target-timing seam");
  assert.ok(source.includes("tabProbe.clickSurface = tabTiming.clickSurface;"), "actual click surface attached to the probe");
  assert.ok(source.includes("tabSwitchMs.push(ms);"), "legacy budget sample push preserved");
  assert.equal(DEFAULT_BUDGETS.tabSwitchP95Ms, 500);
});

test("assessTabTrace (actual): pre-click ready rejects legacy spans at source, evidence retained, coverage never measured", () => {
  // Real assessTabTrace path (not a hand-built dispatch override): the
  // ready mark (1050) precedes the accepted trusted click (1100), so
  // afterDispatchToReadyMs / clickToTargetReadyMs would be negative.
  const { trace, read } = targetTrace({ present: 900, ready: 1050 });
  assert.equal(trace.dispatch.clickAtPerfMs, 1100, "trusted click still identified");
  assert.equal(trace.dispatch.clickToTargetReadyMs, null, "negative legacy click->ready rejected at source, not retained");
  assert.equal(trace.dispatch.afterDispatchToReadyMs, null, "negative legacy after-dispatch rejected at source, not retained");
  assert.equal(trace.dispatch.coverage, "unavailable", "coverage never measured off a negative leg");
  assert.equal(trace.dispatch.verdict, "unknown-missing-data");
  assert.ok(trace.missing.some((m) => /invalid legacy dispatch span\(s\) rejected at source/.test(m)), "rejection named in missing[] as diagnostic evidence");
  // Original observation evidence retained: raw marks + panelMarks.
  assert.equal(read.targetReadyAtPerfMs, 1050, "raw ready mark retained in the read");
  assert.equal(trace.panelMarks.observerInstalled, true);
  assert.ok(trace.panelMarks.targetReadyAfterPointerMs < 0, "pointer-anchored derived value retained as evidence (not a click rejection)");
  // Downstream target timing likewise rejects both pre-click spans.
  const tt = assessTargetTiming({ trace, read });
  assert.equal(tt.clickToTargetPresentMs, null);
  assert.equal(tt.clickToTargetReadyMs, null);
  assert.ok(tt.rejectedReasons.every((r) => /precedes accepted trusted click/.test(r)));
});
