// Pure tests for awaitCheckpoint's terminal-failure behavior.
// No Electron: a fake driver serves recorded compaction events.
// Retained standard-run shape: undo ended ok:false in ~28ms with
// CONTEXT_COMPACTION_FAILED while the wait burned its full deadline
// matching only ok:true events.
import assert from "node:assert/strict";
import test from "node:test";

import { awaitCheckpoint } from "./taskflow-harness.mjs";

const REFUSAL = {
  code: "CONTEXT_COMPACTION_FAILED",
  message:
    "Context undo was refused: the restored context would exceed the safe model budget; run a context rebuild first",
};

function fakeDriver(events) {
  return { compactionEvents: async () => [...events] };
}

const start = (strategy) => ({ type: "compaction_start", reason: "manual", strategy, ok: null, mark: null, error: null });
const okEnd = (strategy, mark = { id: "m1", rebuildMode: "task_flow" }) => ({
  type: "compaction_end", reason: "manual", strategy, ok: true, mark, error: null,
});
const failedEnd = (strategy, error = REFUSAL, mark = null) => ({
  type: "compaction_end", reason: "manual", strategy, ok: false, mark, error,
});

test("success: matching ok end returns start/end/mark as before", async () => {
  const driver = fakeDriver([start("task_flow"), okEnd("task_flow")]);
  const { mark } = await awaitCheckpoint(driver, {
    sinceIndex: 0, strategy: "task_flow", label: "rebuild", timeoutMs: 5_000, mode: "task_flow",
  });
  assert.equal(mark.id, "m1");
});

test("terminal failure fails fast with code/message instead of waiting out the deadline", async () => {
  const driver = fakeDriver([start("context_restore"), failedEnd("context_restore")]);
  const startedAt = Date.now();
  await assert.rejects(
    awaitCheckpoint(driver, { sinceIndex: 0, strategy: "context_restore", label: "undo", timeoutMs: 60_000 }),
    (error) => {
      assert.equal(error.code, "CHECKPOINT_FAILED");
      assert.equal(error.failureCode, "CONTEXT_COMPACTION_FAILED");
      assert.equal(error.failureMessage, REFUSAL.message);
      assert.match(error.message, /compaction_end ok:false/);
      return true;
    },
  );
  assert.ok(Date.now() - startedAt < 5_000, "must not wait out the 60s deadline");
});

test("failure for another strategy does not end this wait; missing terminal still times out", async () => {
  const driver = fakeDriver([start("task_flow"), failedEnd("context_restore")]);
  await assert.rejects(
    awaitCheckpoint(driver, { sinceIndex: 0, strategy: "task_flow", label: "rebuild", timeoutMs: 300 }),
    /timeout waiting for rebuild/,
  );
});

test("mode-scoped wait ignores a failure carrying a different mode mark", async () => {
  const wrongMode = failedEnd("task_flow", REFUSAL, { id: "x", rebuildMode: "message_flow" });
  const driver = fakeDriver([start("task_flow"), wrongMode]);
  await assert.rejects(
    awaitCheckpoint(driver, { sinceIndex: 0, strategy: "task_flow", label: "rebuild", timeoutMs: 300, mode: "task_flow" }),
    /timeout waiting for rebuild/,
  );
});

test("mode-scoped wait fails fast on a failure carrying the expected mode mark", async () => {
  const sameMode = failedEnd("task_flow", REFUSAL, { id: "x", rebuildMode: "task_flow" });
  const driver = fakeDriver([start("task_flow"), sameMode]);
  await assert.rejects(
    awaitCheckpoint(driver, { sinceIndex: 0, strategy: "task_flow", label: "rebuild", timeoutMs: 60_000, mode: "task_flow" }),
    (error) => error.code === "CHECKPOINT_FAILED" && error.failureCode === "CONTEXT_COMPACTION_FAILED",
  );
});

test("a matching success already recorded wins over an unrelated failure", async () => {
  const driver = fakeDriver([start("task_flow"), failedEnd("task_flow"), okEnd("task_flow")]);
  const { mark } = await awaitCheckpoint(driver, {
    sinceIndex: 0, strategy: "task_flow", label: "rebuild", timeoutMs: 5_000, mode: "task_flow",
  });
  assert.equal(mark.id, "m1");
});

test("sinceIndex scopes both success and failure matching", async () => {
  const driver = fakeDriver([failedEnd("task_flow"), start("task_flow"), okEnd("task_flow")]);
  const { mark } = await awaitCheckpoint(driver, {
    sinceIndex: 1, strategy: "task_flow", label: "rebuild", timeoutMs: 5_000, mode: "task_flow",
  });
  assert.equal(mark.id, "m1");
});
