// Deterministic tests for the opt-in S8 stop-action trace in
// agent-organization-ui.mjs. Pure: fake evaluate-only drivers + vm for the
// interceptor script. No Electron, no DOM, no real time waits beyond the
// helper's own bounded poll with a test-capped window.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

import {
  assessStopActionTrace,
  clickDockRowStop,
  segmentFailuresError,
  withStopSegmentDetail,
} from "./agent-organization-ui.mjs";

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

const SESSION = "sess-1";
const LEAF = "leaf-1";
const IDENTITY = {
  messageId: null,
  taskCard: false,
  panelOpen: false,
  dockRowMain: false,
  dockRowPresent: true,
  dockRowKey: `delegation:${LEAF}`,
  dockDelegationId: LEAF,
};
const ACTIVE_UI = {
  present: true, rowPresent: true, rowKind: "active", dockRowKey: `delegation:${LEAF}`,
  disabled: false, spinner: false, ariaLabel: "Stop Organization Leaf", toastText: null, toastClass: null,
};
const req = (over = {}) => ({ seq: 1, atEpochMs: 1, sessionId: SESSION, delegationIds: [LEAF], ...over });
const resolved = (pending, over = {}) => ({ seq: 1, outcome: "resolved", pending, errorCode: null, errorMessage: null, ...over });

// --- Pure assessor ---

test("assess: correct pending request proceeds", () => {
  const r = assessStopActionTrace({
    interceptInstalled: true, requests: [req()], outcomes: [resolved([LEAF])],
    expectedSessionId: SESSION, expectedDelegationId: LEAF, receipt: "target",
  });
  assert.equal(r.classification, "request-pending");
  assert.equal(r.proven, true);
});

test("assess: settled empty pending proceeds only with settled UI evidence", () => {
  const settled = assessStopActionTrace({
    interceptInstalled: true, requests: [req()], outcomes: [resolved([])],
    expectedSessionId: SESSION, expectedDelegationId: LEAF, receipt: "target",
    uiState: { ...ACTIVE_UI, present: false },
  });
  assert.equal(settled.classification, "request-resolved");
  const awaiting = assessStopActionTrace({
    interceptInstalled: true, requests: [req()], outcomes: [resolved([])],
    expectedSessionId: SESSION, expectedDelegationId: LEAF, receipt: "target", uiState: ACTIVE_UI,
  });
  assert.equal(awaiting.classification, "resolved-empty-awaiting-ui");
  assert.equal(awaiting.proven, false);
  const empty = assessStopActionTrace({
    interceptInstalled: true, requests: [req()], outcomes: [resolved([])],
    expectedSessionId: SESSION, expectedDelegationId: LEAF, receipt: "target",
    uiState: ACTIVE_UI, emptyTargetWindowExpired: true,
  });
  assert.equal(empty.classification, "empty-target");
  assert.equal(empty.proven, true);
});

test("assess: no-request is proven by target receipt, distinguished for disabled receipt", () => {
  const target = assessStopActionTrace({ interceptInstalled: true, requests: [], receipt: "target" });
  assert.equal(target.classification, "no-request");
  assert.equal(target.reason, "handler-no-invoke");
  const none = assessStopActionTrace({ interceptInstalled: true, requests: [], receipt: "none", evidenceCompleteness: "complete" });
  assert.equal(none.classification, "no-request");
  const disabled = assessStopActionTrace({ interceptInstalled: true, requests: [], receipt: "disabled-no-event", evidenceCompleteness: "complete" });
  assert.equal(disabled.classification, "no-request");
  assert.equal(disabled.reason, "disabled-no-event");
  const unproven = assessStopActionTrace({ interceptInstalled: true, requests: [], receipt: "none", evidenceCompleteness: "partial" });
  assert.equal(unproven.classification, "indeterminate");
  assert.equal(unproven.proven, false);
});

test("assess: rejected, wrong-target, multiple, no-outcome, unavailable", () => {
  const rejected = assessStopActionTrace({
    interceptInstalled: true, requests: [req()],
    outcomes: [{ seq: 1, outcome: "rejected", pending: null, errorCode: "CAPABILITY_UNAVAILABLE", errorMessage: "Subagent stop requires a local session" }],
    expectedSessionId: SESSION, expectedDelegationId: LEAF,
  });
  assert.equal(rejected.classification, "request-rejected");
  assert.equal(rejected.outcome.errorCode, "CAPABILITY_UNAVAILABLE");

  const wrongSession = assessStopActionTrace({
    interceptInstalled: true, requests: [req({ sessionId: "sess-other" })], outcomes: [resolved([LEAF])],
    expectedSessionId: SESSION, expectedDelegationId: LEAF,
  });
  assert.equal(wrongSession.classification, "wrong-target");
  assert.equal(wrongSession.reason, "session-mismatch");

  const wrongDelegation = assessStopActionTrace({
    interceptInstalled: true, requests: [req({ delegationIds: ["other"] })], outcomes: [resolved(["other"])],
    expectedSessionId: SESSION, expectedDelegationId: LEAF,
  });
  assert.equal(wrongDelegation.reason, "delegation-mismatch");

  const formBad = assessStopActionTrace({
    interceptInstalled: true, requests: [req({ delegationIds: [] })], outcomes: [resolved([])],
    expectedSessionId: SESSION, expectedDelegationId: null,
  });
  assert.equal(formBad.reason, "delegation-form");

  const pendingMismatch = assessStopActionTrace({
    interceptInstalled: true, requests: [req()], outcomes: [resolved(["other"])],
    expectedSessionId: SESSION, expectedDelegationId: LEAF,
  });
  assert.equal(pendingMismatch.reason, "pending-mismatch");

  const multiple = assessStopActionTrace({
    interceptInstalled: true, requests: [req(), req({ seq: 2 })], outcomes: [resolved([LEAF])],
    expectedSessionId: SESSION, expectedDelegationId: LEAF,
  });
  assert.equal(multiple.classification, "multiple-requests");

  const inFlight = assessStopActionTrace({
    interceptInstalled: true, requests: [req()], outcomes: [],
    expectedSessionId: SESSION, expectedDelegationId: LEAF,
  });
  assert.equal(inFlight.classification, "request-in-flight");
  assert.equal(inFlight.proven, false);
  const noOutcome = assessStopActionTrace({
    interceptInstalled: true, requests: [req()], outcomes: [], outcomeWaitExpired: true,
    expectedSessionId: SESSION, expectedDelegationId: LEAF,
  });
  assert.equal(noOutcome.classification, "request-no-outcome");
  assert.equal(noOutcome.proven, true);

  const unavailable = assessStopActionTrace({ interceptInstalled: false, requests: [req()], outcomes: [resolved([LEAF])] });
  assert.equal(unavailable.classification, "indeterminate");
  assert.equal(unavailable.reason, "intercept-unavailable");
});

// --- Fake driver for traced clickDockRowStop ---

function stopDriver({ record, uiState = ACTIVE_UI, installOk = true, receiptEvent = true } = {}) {
  const calls = [];
  const clicks = [];
  let cleaned = false;
  let diagCleaned = false;
  const stableInfo = {
    found: true, x: 100, y: 200, w: 30, h: 30, hitOk: true, inViewport: true,
    disabled: false, pressDisabled: false, identity: IDENTITY, hitChain: [], scrollChain: [], scrollOwner: null,
  };
  return {
    calls, clicks,
    get cleaned() { return cleaned; },
    get diagCleaned() { return diagCleaned; },
    async realClick(x, y) { clicks.push({ x, y }); },
    async realWheel() {},
    async evaluate(script) {
      const s = String(script);
      calls.push(s);
      if (s.includes("bridge.invoke = wrapped")) return installOk;
      if (s.includes("bridge.invoke = rec.original")) { cleaned = true; return { restored: true, remaining: false }; }
      if (s.includes("rec.requests.slice")) return record;
      if (s.includes("__orgStopActionState")) return uiState;
      if (s.includes("addEventListener")) return true;
      if (s.includes("removeEventListener")) { diagCleaned = true; return { removed: true, remaining: false }; }
      if (s.includes("expectedMessageId =") && !s.includes("__orgInfo")) return true;
      if (s.includes("rec.events.slice")) return {
        token: "t", armed: true, boundMessageId: null, boundDockRowKey: IDENTITY.dockRowKey,
        events: receiptEvent ? [{ type: "click", matchesStable: true, disabled: false }] : [],
        seenEventCount: receiptEvent ? 1 : 0, storedEventCount: receiptEvent ? 1 : 0,
        droppedOverCapacity: 0, droppedExpired: 0, droppedUnarmed: 0,
      };
      if (s.includes("is-panel-open[data-message-id]")) {
        return { panelOpenMessageId: null, panelOpenPresent: false, activeTabLabel: null, activeTabId: null };
      }
      if (s.includes("stop-btn") && s.includes("__orgInfo")) return { ...stableInfo };
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true, ariaExpanded: "true" };
      return null;
    },
  };
}

const tracedOpts = { stopActionTrace: true, expectedSessionId: SESSION, stopActionTraceWaitMs: 250 };

test("traced dock stop: correct pending request returns trace, one press, interceptor restored", async () => {
  const driver = stopDriver({
    record: { requests: [req()], outcomes: [resolved([LEAF])], callCount: 1, delegatedCount: 1 },
  });
  const trace = await clickDockRowStop(driver, "Read the fixture note (chain leaf)", tracedOpts);
  assert.equal(trace.classification, "request-pending");
  assert.equal(trace.proven, true);
  assert.equal(trace.expectedDelegationId, LEAF);
  assert.deepEqual(trace.request.delegationIds, [LEAF]);
  assert.deepEqual(trace.outcome.pending, [LEAF]);
  assert.equal(trace.receipt, "target");
  assert.equal(trace.interceptor.cleaned, true);
  assert.equal(driver.cleaned, true);
  assert.equal(driver.diagCleaned, true);
  assert.equal(driver.clicks.length, 1, "exactly one real press");
});

test("traced dock stop: swallowed press (target receipt, no invoke) fails fast as no-request", async () => {
  const driver = stopDriver({ record: { requests: [], outcomes: [], callCount: 0, delegatedCount: 0 } });
  await assert.rejects(
    () => clickDockRowStop(driver, "Read the fixture note (chain leaf)", tracedOpts),
    (error) => {
      assert.match(error.message, /classified no-request/);
      assert.equal(error.stopActionTrace.classification, "no-request");
      assert.equal(error.stopActionTrace.reason, "handler-no-invoke");
      assert.equal(error.stopActionTrace.receipt, "target");
      assert.equal(error.stopActionTrace.uiState.present, true);
      return true;
    },
  );
  assert.equal(driver.clicks.length, 1, "the one true press happened; never re-clicked");
  assert.equal(driver.cleaned, true, "interceptor restored even on classification failure");
});

test("traced dock stop: rejected invoke fails fast with error + toast evidence", async () => {
  const driver = stopDriver({
    record: {
      requests: [req()],
      outcomes: [{ seq: 1, outcome: "rejected", pending: null, errorCode: "CAPABILITY_UNAVAILABLE", errorMessage: "Subagent stop requires a local session" }],
      callCount: 1, delegatedCount: 1,
    },
    uiState: { ...ACTIVE_UI, toastText: "Subagent stop requires a local session", toastClass: "toast toast-error" },
  });
  await assert.rejects(
    () => clickDockRowStop(driver, "Read the fixture note (chain leaf)", tracedOpts),
    (error) => {
      assert.equal(error.stopActionTrace.classification, "request-rejected");
      assert.equal(error.stopActionTrace.outcome.errorCode, "CAPABILITY_UNAVAILABLE");
      assert.equal(error.stopActionTrace.uiState.toastText, "Subagent stop requires a local session");
      return true;
    },
  );
  assert.equal(driver.clicks.length, 1);
});

test("traced dock stop: wrong session and wrong delegation are wrong-target", async () => {
  const wrongSession = stopDriver({
    record: { requests: [req({ sessionId: "sess-other" })], outcomes: [resolved([LEAF])], callCount: 1, delegatedCount: 1 },
  });
  await assert.rejects(
    () => clickDockRowStop(wrongSession, "Read the fixture note (chain leaf)", tracedOpts),
    (error) => error.stopActionTrace?.classification === "wrong-target" && error.stopActionTrace?.request.sessionId === "sess-other",
  );
  const wrongDelegation = stopDriver({
    record: { requests: [req({ delegationIds: ["other"] })], outcomes: [resolved(["other"])], callCount: 1, delegatedCount: 1 },
  });
  await assert.rejects(
    () => clickDockRowStop(wrongDelegation, "Read the fixture note (chain leaf)", tracedOpts),
    (error) => error.stopActionTrace?.reason === "delegation-mismatch",
  );
});

test("traced dock stop: empty pending with still-active enabled row is empty-target", async () => {
  const driver = stopDriver({
    record: { requests: [req()], outcomes: [resolved([])], callCount: 1, delegatedCount: 1 },
    uiState: ACTIVE_UI,
  });
  await assert.rejects(
    () => clickDockRowStop(driver, "Read the fixture note (chain leaf)", tracedOpts),
    (error) => error.stopActionTrace?.classification === "empty-target",
  );
  assert.equal(driver.clicks.length, 1);
});

test("traced dock stop: empty pending with settled row proceeds", async () => {
  const driver = stopDriver({
    record: { requests: [req()], outcomes: [resolved([])], callCount: 1, delegatedCount: 1 },
    uiState: { ...ACTIVE_UI, present: false, rowPresent: false },
  });
  const trace = await clickDockRowStop(driver, "Read the fixture note (chain leaf)", tracedOpts);
  assert.equal(trace.classification, "request-resolved");
});

test("traced dock stop: unavailable intercept is indeterminate and the press still proceeds", async () => {
  const driver = stopDriver({ installOk: false, record: null });
  const trace = await clickDockRowStop(driver, "Read the fixture note (chain leaf)", tracedOpts);
  assert.equal(trace.classification, "indeterminate");
  assert.equal(trace.reason, "intercept-unavailable");
  assert.equal(trace.interceptor.installed, false);
  assert.equal(driver.clicks.length, 1, "the single real press still happened exactly once");
  assert.equal(driver.cleaned, false, "nothing installed, nothing to restore");
});

test("default dock stop path installs nothing and returns the press info", async () => {
  const driver = stopDriver({ record: null });
  await clickDockRowStop(driver, "Read the fixture note (chain leaf)");
  assert.equal(driver.clicks.length, 1);
  assert.equal(driver.calls.some((s) => s.includes("__orgStopTrace_")), false);
  assert.equal(driver.calls.some((s) => s.includes("addEventListener")), false);
});

// --- Interceptor script semantics in vm ---

async function capturedScripts() {
  const driver = stopDriver({ record: { requests: [req()], outcomes: [resolved([LEAF])], callCount: 1, delegatedCount: 1 } });
  await clickDockRowStop(driver, "Read the fixture note (chain leaf)", tracedOpts);
  const find = (marker) => driver.calls.find((s) => s.includes(marker));
  return {
    install: find("bridge.invoke = wrapped"),
    read: find("rec.requests.slice"),
    cleanup: find("bridge.invoke = rec.original"),
  };
}

function vmBridge(invoke) {
  const sandbox = { window: { piDesktop: { invoke } } };
  vm.createContext(sandbox);
  return sandbox;
}

test("interceptor: delegates stop channel exactly once, returns identical result, records pending; other channels pass through unrecorded", async () => {
  const { install, read: readScript, cleanup } = await capturedScripts();
  const payload = { ok: true, data: { pending: [LEAF] } };
  const seen = [];
  const original = async (...args) => { seen.push(args); return args[0] === "pi-desktop/agent/stop-subagents" ? payload : { ok: true, data: "other" }; };
  const sandbox = vmBridge(original);
  assert.equal(vm.runInContext(install, sandbox), true);
  assert.notEqual(sandbox.window.piDesktop.invoke, original);
  const stopArgs = ["pi-desktop/agent/stop-subagents", { sessionId: SESSION, delegationIds: [LEAF] }];
  const result = await sandbox.window.piDesktop.invoke(...stopArgs);
  assert.equal(result, payload, "original result object returned untouched");
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], stopArgs, "original called exactly once with the original args");
  const other = await sandbox.window.piDesktop.invoke("pi-desktop/agent/abort", { sessionId: SESSION });
  assert.deepEqual(other, { ok: true, data: "other" });
  assert.equal(seen.length, 2);
  const record = vm.runInContext(readScript, sandbox);
  assert.equal(record.callCount, 1, "only the stop channel is recorded");
  assert.equal(record.delegatedCount, 1);
  assert.deepEqual(record.requests[0].delegationIds, [LEAF]);
  assert.equal(record.requests[0].sessionId, SESSION);
  assert.deepEqual(record.outcomes[0].pending, [LEAF]);
  assert.equal(record.outcomes[0].outcome, "resolved");
  const cleaned = vm.runInContext(cleanup, sandbox);
  assert.equal(cleaned.restored, true);
  assert.equal(sandbox.window.piDesktop.invoke, original, "original restored identity");
});

test("interceptor: !ok result is recorded rejected and returned untouched; throwing original rethrows and records", async () => {
  const { install, read: readScript, cleanup } = await capturedScripts();
  const failPayload = { ok: false, error: { code: "CAPABILITY_UNAVAILABLE", message: "Subagent stop requires a local session" } };
  let mode = "fail";
  const original = async () => {
    if (mode === "fail") return failPayload;
    throw new Error("bridge exploded");
  };
  const sandbox = vmBridge(original);
  assert.equal(vm.runInContext(install, sandbox), true);
  const failResult = await sandbox.window.piDesktop.invoke("pi-desktop/agent/stop-subagents", { sessionId: SESSION, delegationIds: [LEAF] });
  assert.equal(failResult, failPayload);
  mode = "throw";
  await assert.rejects(
    () => sandbox.window.piDesktop.invoke("pi-desktop/agent/stop-subagents", { sessionId: SESSION, delegationIds: [LEAF] }),
    /bridge exploded/,
  );
  const record = vm.runInContext(readScript, sandbox);
  assert.equal(record.callCount, 2);
  assert.equal(record.delegatedCount, 2, "each captured call delegated exactly once");
  assert.equal(record.outcomes[0].outcome, "rejected");
  assert.equal(record.outcomes[0].errorCode, "CAPABILITY_UNAVAILABLE");
  assert.equal(record.outcomes[1].outcome, "rejected");
  assert.match(record.outcomes[1].errorMessage, /bridge exploded/);
  vm.runInContext(cleanup, sandbox);
  assert.equal(sandbox.window.piDesktop.invoke, original);
});

test("interceptor: frozen bridge fails install honestly (false, original untouched)", async () => {
  const { install } = await capturedScripts();
  const original = async () => ({ ok: true, data: {} });
  const bridge = {};
  Object.defineProperty(bridge, "invoke", { value: original, writable: false, configurable: false });
  const sandbox = { window: { piDesktop: bridge } };
  vm.createContext(sandbox);
  assert.equal(vm.runInContext(install, sandbox), false);
  assert.equal(bridge.invoke, original);
});

// --- S8 stopTrace survival: root-wait timeout -> segment -> RESULT ---

test("stop segment: captured stop detail survives a root-wait timeout error and aggregates into RESULT detail", () => {
  const stopTrace = { classification: "request-pending", proven: true, surface: "dock-row", expectedSessionId: SESSION };
  const dockRowsAtStop = [{ index: 0, depth: 4, kind: "active", text: "Read the fixture note (chain leaf)" }];
  // Exact red branch: click succeeded (trace returned locally), then the
  // root-request wait timed out — that error carries no stopActionTrace.
  const timeout = new Error("timed out waiting for S8b root request after leaf stop");
  const decorated = withStopSegmentDetail(timeout, { sessionId: SESSION, surface: "dock-row", dockRowsAtStop, stopTrace });
  assert.equal(decorated, timeout, "same error object propagates (no swallowing / wrapping)");
  assert.equal(timeout.stopActionTrace, stopTrace, "captured trace attached to the timeout error");
  assert.deepEqual(timeout.stopSegmentDetail, { sessionId: SESSION, surface: "dock-row", dockRowsAtStop, stopTrace });

  // The click-throws branch keeps its own error.stopActionTrace and is not
  // overwritten by an absent local trace.
  const clickError = Object.assign(new Error("classified no-request"), { stopActionTrace: stopTrace });
  withStopSegmentDetail(clickError, { sessionId: SESSION, surface: null, dockRowsAtStop: null, stopTrace: null });
  assert.equal(clickError.stopActionTrace, stopTrace);

  // Aggregator: FAIL segments ride on the thrown error as detail, so
  // runScenario's RESULT records them instead of just the one-line summary.
  const segments = [
    { segment: "steer-leaf", status: "PASS", sessionId: SESSION },
    { segment: "stop-leaf", status: "FAIL", error: timeout.stack, sessionId: SESSION, surface: "dock-row", dockRowsAtStop, stopTrace },
    { segment: "stop-branch", status: "NOT RUN", reason: "no Stop control", probe: null },
  ];
  const aggregated = segmentFailuresError(segments);
  assert.match(aggregated.message, /stop-leaf/);
  assert.deepEqual(aggregated.segments, segments);
  assert.deepEqual(aggregated.failures, [segments[1]]);
  // runScenario detail shape: error stack string + segments survive verbatim.
  const resultDetail = { error: String(aggregated.stack ?? aggregated).slice(0, 4000), segments: aggregated.segments };
  assert.deepEqual(resultDetail.segments[1].stopTrace, stopTrace);
  assert.deepEqual(resultDetail.segments[1].dockRowsAtStop, dockRowsAtStop);
  assert.equal(resultDetail.segments[1].sessionId, SESSION);
  assert.equal(resultDetail.segments[1].surface, "dock-row");
});

// --- Source guards ---

test("source: product S8 passes the trace opt-in and keeps the root settlement wait", () => {
  const product = read("scripts/e2e-agent-organization-product.mjs");
  assert.equal((product.match(/stopActionTrace: true/g) ?? []).length, 4, "S8b/S8c dock + panel stops");
  assert.match(product, /"S8b root request after leaf stop", 90_000/);
  assert.match(product, /"S8c root request after branch stop", 90_000/);
  // Captured stop detail (trace + surface + dock rows at stop) is attached
  // to any later segment error, and FAIL segments ride on the aggregator
  // error into runScenario's RESULT detail instead of being dropped.
  assert.equal((product.match(/withStopSegmentDetail\(/g) ?? []).length, 2, "S8b/S8c decorate post-click errors");
  assert.equal((product.match(/dockRowsAtStop/g) ?? []).length >= 4, true, "dock rows at stop captured in both stop segments");
  assert.match(product, /segmentFailuresError\(segments\)/);
  assert.match(product, /\.\.\.\(error\?\.segments \? \{ segments: error\.segments \} : \{\}\)/);
  const ui = read("scripts/e2e/agent-organization-ui.mjs");
  assert.match(ui, /opts\.stopActionTrace === true/);
  assert.match(ui, /bridge\.invoke = wrapped/);
});
