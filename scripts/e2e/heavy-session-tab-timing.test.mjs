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
  assessTabTrace,
  buildTabSwitchTiming,
  summarizeTabTimingSamples,
  tabTraceCleanupScript,
  tabTraceInstallScript,
  tabTraceReadScript,
} from "./heavy-session-tab-timing.mjs";

const T0 = 10_000;
const CLEAN = { invokeRestored: true, observerDisconnected: true, remaining: false };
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
  assert.match(joined, /pointer delivery inside the CDP call is NOT MEASURED/);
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
  const documentFake = {
    documentElement: {},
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
  const sandbox = {
    window: { piDesktop: bridge },
    document: documentFake,
    MutationObserver: FakeMutationObserver,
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
  assert.deepEqual({ ...cleaned }, { invokeRestored: true, observerDisconnected: true, remaining: false });
  assert.equal(page.sandbox.window.piDesktop.invoke, page.original, "original bridge restored");
  assert.equal(page.run(tabTraceReadScript(token)), null);
  // Cleanup is idempotent: a retry after success reports clean state.
  assert.deepEqual({ ...page.run(tabTraceCleanupScript(token)) }, { invokeRestored: true, observerDisconnected: true, remaining: false });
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
  assert.deepEqual({ ...cleaned }, { invokeRestored: true, observerDisconnected: true, remaining: false });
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
  assert.ok(slice.includes('sampleOutcome: openError ? "error"'), "error/timeout samples tagged so summaries exclude them");
  assert.ok(slice.includes("tabProbe.timing = tabTiming;"));
  assert.ok(source.includes("tabSwitchTiming: summarizeTabTimingSamples(tabTimingSamples, { droppedCount: tabTimingDroppedCount })"), "retention drops counted into the summary");
  assert.equal(DEFAULT_BUDGETS.tabSwitchP95Ms, 500, "existing tab-switch budget preserved");
  assert.equal(DEFAULT_BUDGETS.receiptToVisibleP95Ms, 250);
  assert.equal(DEFAULT_BUDGETS.inputFeedbackP95Ms, 100);
});
