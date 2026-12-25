// Focused contract test for the shared harness status unwrap.
//
// `agent.getStatus` resolves to the sidecar's `{ status }` envelope
// (`AgentStatus` in `packages/shared`); `isRunning` lives inside it.
// The regression this pins: `waitForIdle` read `isRunning` on the
// wrapper, got `undefined`, and treated a busy session as idle.
// Run: `node --test scripts/e2e/taskflow-harness-status.test.mjs`.
import assert from "node:assert/strict";
import test from "node:test";

import { unwrapAgentStatus } from "./taskflow-harness.mjs";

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
