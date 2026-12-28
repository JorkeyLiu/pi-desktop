// Focused contract test for the shared harness status unwrap.
//
// `agent.getStatus` resolves to the sidecar's `{ status }` envelope
// (`AgentStatus` in `packages/shared`); `isRunning` lives inside it.
// The regression this pins: `waitForIdle` read `isRunning` on the
// wrapper, got `undefined`, and treated a busy session as idle.
// Run: `node --test scripts/e2e/taskflow-harness-status.test.mjs`.
import assert from "node:assert/strict";
import test from "node:test";

import { createDesktopDriver, unwrapAgentStatus } from "./taskflow-harness.mjs";
import { e2eEnv } from "./visibility.mjs";

const LIVE = { sessionId: "s1", isRunning: true, pendingToolConfirmations: 0 };

test("unwraps the real {status} envelope", () => {
  assert.equal(unwrapAgentStatus({ status: LIVE }), LIVE);
  assert.equal(unwrapAgentStatus({ status: { ...LIVE, isRunning: false } }).isRunning, false);
});

test("the wrapper itself carries no isRunning (the old misread is invalid)", () => {
  // A bare status, or isRunning hoisted onto the wrapper, is not the
  // wire contract — neither may be coerced into an idle/busy answer.
  assert.throws(() => unwrapAgentStatus(LIVE), /AgentStatus|envelope/);
  assert.throws(() => unwrapAgentStatus({ isRunning: true }), /envelope/);
});

test("malformed status fields fail explicitly", () => {
  assert.throws(() => unwrapAgentStatus(null), /envelope/);
  assert.throws(() => unwrapAgentStatus({}), /envelope/);
  assert.throws(
    () => unwrapAgentStatus({ status: { sessionId: "s1", isRunning: "yes" } }),
    /isRunning must be a boolean/,
  );
  assert.throws(
    () => unwrapAgentStatus({ status: { sessionId: 7, isRunning: true } }),
    /sessionId must be a string/,
  );
});
// --- Real-driver regression: agentStatus already returns the FLAT status ---
// Only the outer boundary is mocked: the renderer's evaluate returns the
// preload result.data envelope ({status}) exactly as invoke() unwraps it in
// production. Everything above it (unwrap+validate, waitForIdle polling) is
// the real createDesktopDriver code path no consumer may re-unwrap.

function driverReturning(sequence) {
  let index = 0;
  return createDesktopDriver({
    tree: {},
    paths: {},
    evaluateImpl: async (expression) => {
      assert.match(expression, /agentGetStatus/);
      const item = sequence[Math.min(index, sequence.length - 1)];
      index += 1;
      if (item instanceof Error) throw item;
      return item;
    },
  });
}

const RUNNING = {
  status: {
    sessionId: "s1",
    isRunning: true,
    currentTurnId: "t3",
    executingDelegationIds: ["d1"],
    activity: { phase: "waiting-subagents" },
  },
};
const IDLE = { status: { ...RUNNING.status, isRunning: false, executingDelegationIds: [] } };

test("real driver agentStatus hands consumers the flat validated status (context + heavy fields)", async () => {
  const driver = await driverReturning([RUNNING]);
  const status = await driver.agentStatus("s1");
  assert.equal(status.isRunning, true);
  assert.equal(status.currentTurnId, "t3");
  assert.deepEqual(status.executingDelegationIds, ["d1"]);
  assert.equal(status.activity.phase, "waiting-subagents");
  assert.equal(status.status, undefined, "no envelope remains for consumers to unwrap");
});

test("real driver waitForIdle resolves on flat idle (no second unwrap)", async () => {
  const driver = await driverReturning([RUNNING, IDLE]);
  await driver.waitForIdle("s1", "test idle");
});

test("real driver waitForIdle keeps polling past a failed invoke, then resolves", async () => {
  const driver = await driverReturning([new Error("invoke failed"), IDLE]);
  await driver.waitForIdle("s1", "test idle after failures");
});

test("real driver waitForIdle fails fast on a malformed envelope instead of polling to timeout", async () => {
  const driver = await driverReturning([{ status: { sessionId: "s1", isRunning: "yes" } }]);
  const startedAt = Date.now();
  await assert.rejects(driver.waitForIdle("s1", "test malformed"), /isRunning must be a boolean/);
  assert.ok(Date.now() - startedAt < 5_000, "malformed status must not burn the 60s deadline");
});

test("driver agentStatusOrNull: failed invoke yields explicit null, valid yields flat status", async () => {
  const failing = await driverReturning([new Error("invoke failed")]);
  assert.equal(await failing.agentStatusOrNull("s1"), null);
  const ok = await driverReturning([RUNNING]);
  const status = await ok.agentStatusOrNull("s1");
  assert.equal(status.isRunning, true);
  assert.equal(status.currentTurnId, "t3");
});

test("driver agentStatusOrNull: malformed envelope propagates the contract assertion (not null)", async () => {
  const driver = await driverReturning([{ status: { sessionId: "s1", isRunning: "yes" } }]);
  await assert.rejects(driver.agentStatusOrNull("s1"), /isRunning must be a boolean/);
});

// --- Bounded explicit visible opt-in (default hidden preserved) ---
test("visible opt-in requires a non-empty reason; blank/missing reasons fail closed", async () => {
  await assert.rejects(createDesktopDriver({ tree: {}, paths: {}, visible: { reason: " " } }), /visible opt-in.*reason/i);
  await assert.rejects(createDesktopDriver({ tree: {}, paths: {}, visible: {} }), /visible opt-in.*reason/i);
  await assert.rejects(createDesktopDriver({ tree: {}, paths: {}, visible: "yes" }), /visible opt-in.*reason/i);
});

test("e2eEnv: inherited PI_E2E_SHOW is stripped by default and set only by explicit visible", () => {
  const inherited = { PATH: "/bin", PI_E2E_SHOW: "1" };
  assert.equal(e2eEnv(inherited).PI_E2E_SHOW, undefined, "default stays hidden even when the shell exports PI_E2E_SHOW");
  assert.equal(e2eEnv(inherited, { visible: { reason: "native window assertion" } }).PI_E2E_SHOW, "1");
  assert.throws(() => e2eEnv(inherited, { visible: { reason: "" } }), /must state/);
});

test("default driver carries no visible reason (hidden preserved)", async () => {
  const driver = await driverReturning([RUNNING]);
  assert.equal(driver.visibleReason, null);
  assert.equal(typeof driver.assertVisibleWindow, "function");
});
