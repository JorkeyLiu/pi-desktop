import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/*
 * Pending stop ids are owned by the module-level stop store, not by any
 * mounted button: a dock row or tab can unmount while its cancellation is
 * unconfirmed. These tests drive the store directly (no component mounted)
 * and prove every path clears the id — settlement confirmation, and the
 * store-owned expiry when nothing ever confirms.
 */

async function setup() {
  const vite = await createServer({
    root, configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const mod = await vite.ssrLoadModule("/src/features/chat/transcript/SubagentStopButton.tsx");
  return { vite, ...mod };
}

test("an unconfirmed pending id expires on the store timer with no component mounted", async (t) => {
  const { vite, useSubagentStops, addSubagentStopPending, STOP_PENDING_TIMEOUT_MS } = await setup();
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    useSubagentStops.setState({ busy: {}, pending: {} });
    addSubagentStopPending("s1", ["d1"]);
    assert.deepEqual(useSubagentStops.getState().pending, { s1: ["d1"] });
    t.mock.timers.tick(STOP_PENDING_TIMEOUT_MS - 1);
    assert.deepEqual(useSubagentStops.getState().pending, { s1: ["d1"] }, "still pending before the deadline");
    t.mock.timers.tick(1);
    assert.deepEqual(useSubagentStops.getState().pending, {}, "expiry removes the id and the session key");
  } finally {
    t.mock.timers.reset();
    await vite.close();
  }
});

test("settlement confirmation clears one id, keeps siblings, and disarms its expiry", async (t) => {
  const { vite, useSubagentStops, addSubagentStopPending, clearSubagentStopPending, STOP_PENDING_TIMEOUT_MS } = await setup();
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    useSubagentStops.setState({ busy: {}, pending: {} });
    addSubagentStopPending("s1", ["d1", "d2"]);
    clearSubagentStopPending("s1", "d1");
    assert.deepEqual(useSubagentStops.getState().pending, { s1: ["d2"] });
    // Past every deadline: d1's disarmed timer must not resurrect or throw,
    // and d2 expires on its own schedule.
    t.mock.timers.tick(STOP_PENDING_TIMEOUT_MS + 1);
    assert.deepEqual(useSubagentStops.getState().pending, {});
  } finally {
    t.mock.timers.reset();
    await vite.close();
  }
});

test("re-adding a pending id re-arms its expiry instead of stacking timers", async (t) => {
  const { vite, useSubagentStops, addSubagentStopPending, STOP_PENDING_TIMEOUT_MS } = await setup();
  try {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    useSubagentStops.setState({ busy: {}, pending: {} });
    addSubagentStopPending("s1", ["d1"]);
    t.mock.timers.tick(STOP_PENDING_TIMEOUT_MS - 1);
    addSubagentStopPending("s1", ["d1"]);
    assert.deepEqual(useSubagentStops.getState().pending, { s1: ["d1"] }, "no duplicate id");
    t.mock.timers.tick(1);
    assert.deepEqual(useSubagentStops.getState().pending, { s1: ["d1"] }, "the first deadline no longer applies");
    t.mock.timers.tick(STOP_PENDING_TIMEOUT_MS - 1);
    assert.deepEqual(useSubagentStops.getState().pending, {});
  } finally {
    t.mock.timers.reset();
    await vite.close();
  }
});
