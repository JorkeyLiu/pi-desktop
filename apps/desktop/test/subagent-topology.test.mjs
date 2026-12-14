import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  collapsedWaitCheckpoints,
  collectDelegationFailures,
  collectDelegationStatuses,
  collectDelegationTimings,
  delegationIsCreating,
  delegationRoster,
  delegationRosterSummary,
  delegationTimingBounds,
  foldedWaitCheckpointGroups,
  isDelegationActivityItem,
  isLiveWaitCheckpoint,
  isWaitResultDelivery,
  lifecycleKindOf,
  subagentOutcome,
  summarizeSubagentActivity,
  taskWaitLifecycle,
  waitDeliveredRoster,
  waitDeliveredSummary,
} = await import("../src/lib/subagent-topology.ts");

function task(id, toolStatus, resultStatus, timing = {}) {
  const message = {
    id,
    role: "tool",
    content: "",
    createdAt: "2026-08-10T00:00:00.000Z",
    toolName: "Task",
    toolCallId: id,
    toolStatus,
    toolArgs: { agent: "reviewer", description: `Task ${id}` },
    ...(resultStatus
      ? {
          toolResult: {
            details: {
              delegationId: id,
              status: resultStatus,
              ...timing,
            },
          },
        }
      : {}),
  };
  return { kind: "tool", message };
}

function lifecycle(toolName, details) {
  return {
    kind: "tool",
    message: {
      id: toolName,
      role: "tool",
      content: "",
      createdAt: "2026-08-10T00:00:00.000Z",
      toolName,
      toolCallId: toolName,
      toolStatus: "success",
      toolResult: { details },
    },
  };
}

test("detects exact delegation activities without absorbing ordinary tools", () => {
  assert.equal(isDelegationActivityItem(task("one", "running")), true);
  assert.equal(
    isDelegationActivityItem({
      kind: "tool",
      message: { ...task("read", "success").message, toolName: "Read" },
    }),
    false,
  );
  // The lifecycle tools of ADR 0087 drive an existing delegation and must not
  // inflate the topology's subagent counts.
  for (const toolName of ["TaskWait", "TaskList", "TaskStop"]) {
    assert.equal(
      isDelegationActivityItem({
        kind: "tool",
        message: { ...task("lifecycle", "success").message, toolName },
      }),
      false,
      `${toolName} is not a delegation activity item`,
    );
  }
  assert.equal(
    isDelegationActivityItem({
      kind: "thinking",
      message: { ...task("thought", "success").message, role: "assistant" },
    }),
    false,
  );
});

test("prefers the structured delegate outcome over the transport status", () => {
  assert.equal(subagentOutcome(task("running", "running").message), "running");
  assert.equal(
    subagentOutcome(task("done", "success", "completed").message),
    "completed",
  );
  assert.equal(
    subagentOutcome(task("timeout", "success", "timed_out").message),
    "timed_out",
  );
  assert.equal(
    subagentOutcome(task("stop", "success", "aborted").message),
    "aborted",
  );
  assert.equal(
    subagentOutcome(task("stopped", "success", "stopped").message),
    "stopped",
  );
  assert.equal(
    subagentOutcome(task("fail", "success", "failed").message),
    "failed",
  );
  assert.equal(subagentOutcome(task("denied", "denied").message), "denied");
});

// ADR 0253 removed the turn limit and the `truncated` status with it. A row
// persisted by an older build still carries the string, so it must not be read
// as an outcome: the mapper ignores the unknown status and falls back to the
// transport status of the Task row.
test("rejects the legacy `truncated` status instead of mapping it to an outcome", () => {
  assert.equal(
    subagentOutcome(task("legacy", "success", "truncated").message),
    "completed",
  );
  const statuses = collectDelegationStatuses([
    lifecycle("TaskWait", {
      delegations: [
        { delegationId: "legacy", agent: "reviewer", status: "truncated" },
      ],
    }),
  ]);
  assert.equal(statuses.get("legacy"), undefined);
  assert.deepEqual(
    summarizeSubagentActivity([task("legacy", "success", "truncated")]),
    { total: 1, finished: 1, running: 0, issues: 0, warnings: 0 },
  );
});

test("running Task without a result handle is still being created", () => {
  // ADR 0089: the parent `Task` returns its structured handle (delegationId)
  // only at tool_end. A running row with no delegation payload is the window
  // where the delegate runtime is still spawning.
  assert.equal(delegationIsCreating(task("new", "running").message), true);
  // Once the Task result carries a delegationId, the delegate has started.
  assert.equal(
    delegationIsCreating(task("done", "running", "running").message),
    false,
  );
  assert.equal(
    delegationIsCreating(task("settled", "success", "completed").message),
    false,
  );
  // Not running is never treated as creating.
  assert.equal(delegationIsCreating(task("idle", "success").message), false);
});

test("uses delegation lifecycle timestamps instead of the immediate Task duration", () => {
  const timings = collectDelegationTimings([
    task("running", "success", "running", { startedAt: 1_000 }),
    lifecycle("TaskWait", {
      status: "completed",
      delegations: [
        {
          delegationId: "running",
          agent: "reviewer",
          status: "completed",
          startedAt: 1_000,
          completedAt: 4_250,
        },
      ],
    }),
  ]);

  assert.deepEqual(timings.get("running"), {
    startedAt: 1_000,
    completedAt: 4_250,
  });
});

test("reads settled delegation status from a persisted TaskWait result", () => {
  const statuses = collectDelegationStatuses([
    task("running", "success", "running"),
    lifecycle("TaskWait", {
      delegations: [
        {
          delegationId: "running",
          status: "completed",
          startedAt: 1_000,
          completedAt: 4_250,
        },
      ],
    }),
  ]);

  assert.equal(statuses.get("running"), "completed");
  assert.equal(
    subagentOutcome(task("running", "success", "running").message, statuses),
    "completed",
  );
});
test("preserves denied lifecycle outcomes", () => {
  const statuses = collectDelegationStatuses([
    lifecycle("TaskWait", {
      delegations: [
        { delegationId: "denied", agent: "reviewer", status: "denied" },
      ],
    }),
  ]);
  assert.equal(statuses.get("denied"), "denied");
});

test("reads stopped status from TaskStop, including a running snapshot", () => {
  const statuses = collectDelegationStatuses([
    task("d1", "success", "running"),
    lifecycle("TaskStop", {
      stopped: [
        { delegationId: "d1", agent: "explorer", status: "running" },
      ],
    }),
  ]);
  assert.equal(statuses.get("d1"), "stopped");
  assert.equal(
    subagentOutcome(task("d1", "success", "running").message, statuses),
    "stopped",
  );
});

// Issue #161: the status says *that* a delegate failed; the error says why.
// `Task` returns before the delegate settles (ADR 0089), so only the lifecycle
// rows can carry the reason.
test("reads a failed delegation's error from a TaskWait roster entry", () => {
  const failures = collectDelegationFailures([
    task("d1", "success", "running"),
    lifecycle("TaskWait", {
      delegations: [
        {
          delegationId: "d1",
          status: "failed",
          error: { code: "SUBAGENT_FAILED", message: "Provider returned 500." },
        },
      ],
    }),
  ]);

  assert.deepEqual(failures.get("d1"), {
    code: "SUBAGENT_FAILED",
    message: "Provider returned 500.",
  });
});

test("reads a failed delegation's error from TaskStop's `stopped` list", () => {
  const failures = collectDelegationFailures([
    lifecycle("TaskStop", {
      stopped: [
        {
          delegationId: "d9",
          status: "aborted",
          error: {
            code: "DELEGATION_ABORTED",
            message: "Parent turn ended.",
          },
        },
      ],
    }),
  ]);

  assert.deepEqual(failures.get("d9"), {
    code: "DELEGATION_ABORTED",
    message: "Parent turn ended.",
  });
});

test("a later lifecycle row replaces an earlier failure for the same delegate", () => {
  const failures = collectDelegationFailures([
    lifecycle("TaskWait", {
      delegations: [
        {
          delegationId: "d1",
          status: "failed",
          error: { code: "PROVIDER_ERROR", message: "first" },
        },
      ],
    }),
    lifecycle("TaskList", {
      delegations: [
        {
          delegationId: "d1",
          status: "failed",
          error: { code: "PROVIDER_ERROR", message: "second" },
        },
      ],
    }),
  ]);

  assert.equal(failures.get("d1").message, "second");
});

test("ignores roster entries that report no error at all", () => {
  const failures = collectDelegationFailures([
    lifecycle("TaskWait", {
      delegations: [
        { delegationId: "ok", status: "completed" },
        { delegationId: "empty", status: "failed", error: {} },
        { delegationId: "blank", status: "failed", error: { message: "   " } },
        { status: "failed", error: { code: "X", message: "no id" } },
      ],
    }),
  ]);

  assert.equal(failures.size, 0);
});

test("a refreshed Task row carries its terminal failure before lifecycle polling", () => {
  const failures = collectDelegationFailures([
    {
      kind: "tool",
      message: {
        ...task("d1", "error", "failed").message,
        toolResult: {
          details: {
            delegationId: "d1",
            status: "failed",
            error: { code: "PROVIDER_ERROR", message: "provider failed" },
          },
        },
      },
    },
  ]);

  assert.deepEqual(failures.get("d1"), { code: "PROVIDER_ERROR", message: "provider failed" });
});

test("a finished turn treats leftover running delegates as aborted", () => {
  const live = collectDelegationStatuses(
    [task("d1", "success", "running")],
    { turnLive: true },
  );
  assert.equal(live.get("d1"), undefined);
  assert.equal(
    subagentOutcome(task("d1", "success", "running").message, live),
    "running",
  );
  const settled = collectDelegationStatuses(
    [task("d1", "success", "running")],
    { turnLive: false },
  );
  assert.equal(settled.get("d1"), "aborted");
  assert.equal(
    subagentOutcome(task("d1", "success", "running").message, settled),
    "aborted",
  );
});

test("a canonical resume chain (d1 completed, d2 running via resumedFrom) needs no status clearing: sorting alone suffices", () => {
  // The runtime mints a NEW delegation id on resume (packages/agent-runtime
  // runtime.ts randomUUID) and links the segment only via resumedFrom /
  // toolArgs.resume. There is no same-id terminal-then-running shape in
  // production, so collectDelegationStatuses must NOT clear anything: the
  // d2 row's own running payload decides its outcome while d1 stays
  // completed. This locks that the ordering fix (announceOrder seed +
  // insert guard), not a topology status rewrite, carries the resume.
  const completed = task("call-1", "success", "completed");
  completed.message.toolResult.details.delegationId = "d1";
  const resumed = task("call-2", "success", "running");
  resumed.message.toolResult.details.delegationId = "d2";
  resumed.message.toolResult.details.resumedFrom = "d1";
  resumed.message.toolArgs = { ...resumed.message.toolArgs, resume: "d1" };
  const items = [completed, resumed];

  // Live parent turn: d2 is running by its own payload; d1 keeps its
  // terminal snapshot untouched.
  const live = collectDelegationStatuses(items, { turnLive: true });
  assert.equal(live.get("d1"), "completed", "the earlier segment keeps its terminal snapshot");
  assert.equal(live.get("d2"), undefined, "a running payload writes no terminal status");
  assert.equal(subagentOutcome(resumed.message, live), "running");
  assert.equal(subagentOutcome(completed.message, live), "completed");
  assert.equal(summarizeSubagentActivity(items, live).running, 1);

  // Finished parent turn keeps the existing reconstruction: only the
  // leftover running segment (d2) becomes aborted; d1 stays completed.
  const settled = collectDelegationStatuses(items, { turnLive: false });
  assert.equal(settled.get("d1"), "completed");
  assert.equal(subagentOutcome(resumed.message, settled), "aborted");
  assert.equal(subagentOutcome(completed.message, settled), "completed");
  assert.equal(summarizeSubagentActivity(items, settled).running, 0);

  // A lifecycle terminal for the still-running first segment settles it:
  // TaskWait's completed snapshot wins for its own delegation id.
  const firstRunning = task("call-9", "success", "running");
  firstRunning.message.toolResult.details.delegationId = "d9";
  const waitSettled = collectDelegationStatuses(
    [
      firstRunning,
      lifecycle("TaskWait", { delegations: [{ delegationId: "d9", status: "completed" }] }),
    ],
    { turnLive: true },
  );
  assert.equal(subagentOutcome(firstRunning.message, waitSettled), "completed");
});

test("a user-owned running run survives the parent turn ending", () => {
  // A detached continuation owns its own execution turn: the parent going idle
  // is not evidence that the child ended, so its own snapshot stays
  // authoritative and the tab keeps showing the live run.
  const detached = task("d2", "success", "running");
  detached.message.toolArgs = { agent: "reviewer", description: "Task d2", resume: "d1", source: "user" };
  detached.message.toolResult.details.delivery = "user";
  const statuses = collectDelegationStatuses([detached], { turnLive: false });
  assert.equal(statuses.get("d2"), undefined);
  assert.equal(subagentOutcome(detached.message, statuses), "running");
  // Its terminal snapshot still wins once the runtime records it.
  const stopped = task("d2", "success", "stopped");
  stopped.message.toolArgs = detached.message.toolArgs;
  const settled = collectDelegationStatuses([stopped], { turnLive: false });
  assert.equal(settled.get("d2"), "stopped");
  // A parent-owned delegate keeps the reconstruct-as-aborted rule.
  assert.equal(
    collectDelegationStatuses([task("d1", "success", "running")], { turnLive: false }).get("d1"),
    "aborted",
  );
});

test("summarizes partial fan-out without deduplicating repeated agent names", () => {
  assert.deepEqual(
    summarizeSubagentActivity([
      task("one", "running"),
      task("two", "success", "completed"),
      task("three", "success", "timed_out"),
      task("four", "success", "aborted"),
      task("five", "success", "stopped"),
      task("six", "error", "failed"),
      task("seven", "denied"),
    ]),
    {
      total: 7,
      finished: 6,
      running: 1,
      issues: 2,
      warnings: 3,
    },
  );
  assert.deepEqual(summarizeSubagentActivity([]), {
    total: 0,
    finished: 0,
    running: 0,
    issues: 0,
    warnings: 0,
  });
});

test("a lifecycle row names the subagents it reports on (D268)", () => {
  // Presentation parity with the Task card: the row was called with bare
  // delegation ids, so its own arguments say nothing a reader can use. The
  // roster the runtime returned is what names the subagents.
  const wait = lifecycle("TaskWait", {
    delegations: [
      {
        delegationId: "d1",
        agent: "explorer",
        status: "completed",
        startedAt: 1000,
        completedAt: 4000,
      },
      { delegationId: "d2", agent: "fixer", status: "failed" },
    ],
  });
  assert.equal(lifecycleKindOf(wait.message), "wait");
  const roster = delegationRoster(wait.message);
  assert.deepEqual(roster, [
    {
      delegationId: "d1",
      agentName: "explorer",
      status: "completed",
      durationMs: 3000,
    },
    { delegationId: "d2", agentName: "fixer", status: "failed" },
  ]);
  assert.equal(delegationRosterSummary(roster), "explorer, fixer");
});

test("a repeated agent is counted, not listed twice", () => {
  const list = lifecycle("TaskList", {
    delegations: [
      { delegationId: "a", agent: "explorer", status: "completed" },
      { delegationId: "b", agent: "explorer", status: "completed" },
      { delegationId: "c", agent: "code-reviewer", status: "running" },
    ],
  });
  const roster = delegationRoster(list.message);
  assert.equal(delegationRosterSummary(roster), "explorer ×2, code-reviewer");
});

test("TaskStop reads its roster from `stopped`, and Task has none", () => {
  const stop = lifecycle("TaskStop", {
    stopped: [{ delegationId: "s1", agent: "test-runner", status: "stopped" }],
  });
  assert.equal(lifecycleKindOf(stop.message), "stop");
  assert.equal(delegationRosterSummary(delegationRoster(stop.message)), "test-runner");
  const stale = lifecycle("TaskStop", {
    stopped: [{ delegationId: "s2", agent: "explorer", status: "running" }],
  });
  // The start call is not a lifecycle row: it keeps the topology card.
  const start = task("one", "running");
  assert.equal(lifecycleKindOf(start.message), null);
  assert.deepEqual(delegationRoster(start.message), []);
  assert.equal(delegationRosterSummary([]), "");
});

test("topology elapsed bounds follow this card's Task ids, not a later fan-out", () => {
  const first = task("d1", "success", "running", {
    startedAt: 1_000,
  });
  const second = task("d2", "success", "completed", {
    startedAt: 2_000,
    completedAt: 5_000,
  });
  const later = task("d3", "success", "completed", {
    startedAt: 10_000,
    completedAt: 40_000,
  });
  const timings = collectDelegationTimings([first, second, later]);
  const running = delegationTimingBounds([first, second], timings);
  assert.equal(running.startedAt, 1_000);
  assert.equal(running.completedAt, undefined);
  const settled = collectDelegationTimings([
    task("d1", "success", "completed", { startedAt: 1_000, completedAt: 4_000 }),
    second,
  ]);
  assert.deepEqual(
    delegationTimingBounds(
      [
        task("d1", "success", "completed", {
          startedAt: 1_000,
          completedAt: 4_000,
        }),
        second,
      ],
      settled,
    ),
    { startedAt: 1_000, completedAt: 5_000 },
  );
});


test("settled Task snapshots outrank stale lifecycle polling during a parallel fan-out", () => {
  const first = task("first", "success", "completed", { startedAt: 1000, completedAt: 5000 });
  const second = task("second", "success", "running", { startedAt: 1100 });
  const stalePoll = lifecycle("TaskList", { delegations: [
    { delegationId: "first", status: "running", startedAt: 1000 },
    { delegationId: "second", status: "running", startedAt: 1100 },
  ] });
  const items = [first, second, stalePoll];
  const statuses = collectDelegationStatuses(items, { turnLive: true });
  assert.equal(subagentOutcome(first.message, statuses), "completed");
  assert.equal(subagentOutcome(second.message, statuses), "running");
  assert.deepEqual(summarizeSubagentActivity([first, second], statuses), {
    total: 2, finished: 1, running: 1, issues: 0, warnings: 0,
  });
  assert.deepEqual(collectDelegationTimings(items).get("first"), {
    startedAt: 1000, completedAt: 5000,
  });
  // History reconstruction must preserve success, rather than infer abortion.
  assert.equal(collectDelegationStatuses(items, { turnLive: false }).get("first"), "completed");
});

function waitRow(id, status, wakeReason, rosterIds = ["d1"], toolName = "TaskWait") {
  return {
    kind: "tool",
    message: {
      id,
      role: "tool",
      content: "",
      createdAt: "2026-08-10T00:00:00.000Z",
      toolName,
      toolCallId: id,
      toolStatus: "success",
      toolArgs: { delegationIds: rosterIds },
      toolResult: {
        details: {
          ...(status ? { status } : {}),
          ...(wakeReason ? { wakeReason } : {}),
          delegations: rosterIds.map((delegationId) => ({
            delegationId,
            agent: "explorer",
            status: "running",
          })),
        },
      },
    },
  };
}

test("a TaskWait row exposes its backend-owned wait lifecycle, never a generic waited label", () => {
  // Result delivery vs progress checkpoint vs explicit stop read from
  // details.status/wakeReason — never painted as a generic "waited" event.
  assert.deepEqual(taskWaitLifecycle(waitRow("w1", "completed", "completion").message), { kind: "completed" });
  assert.deepEqual(taskWaitLifecycle(waitRow("w2", "wakeup", "time").message), { kind: "progress", reason: "time" });
  assert.deepEqual(taskWaitLifecycle(waitRow("w3", "wakeup", "tool-calls").message), { kind: "progress", reason: "tool-calls" });
  assert.deepEqual(taskWaitLifecycle(waitRow("w4", "wakeup", "context-tokens").message), { kind: "progress", reason: "context-tokens" });
  // A persisted `timeout` row no longer decodes into a wait lifecycle kind:
  // it degrades to the generic "waited" label without claiming delivery.
  assert.deepEqual(taskWaitLifecycle(waitRow("w5", "timeout", undefined).message), { kind: "unknown" });
  assert.deepEqual(taskWaitLifecycle(waitRow("w6", "interrupted", undefined).message), { kind: "interrupted" });
  assert.deepEqual(taskWaitLifecycle(waitRow("w8", "stopped", undefined).message), { kind: "stopped" });
  assert.deepEqual(taskWaitLifecycle(waitRow("w9", "stopped", "completion").message), { kind: "stopped" });
  // Legacy rows without status stay inspectable but earn no lifecycle badge.
  assert.deepEqual(taskWaitLifecycle(waitRow("w7", undefined, undefined).message), { kind: "unknown" });
  assert.deepEqual(taskWaitLifecycle(lifecycle("TaskList", { delegations: [] }).message), null);
  assert.equal(isLiveWaitCheckpoint(waitRow("w2", "wakeup", "time").message), true);
  assert.equal(isLiveWaitCheckpoint(waitRow("w1", "completed", "completion").message), false);
  assert.equal(isWaitResultDelivery(waitRow("w1", "completed", "completion").message), true);
  assert.equal(isWaitResultDelivery(waitRow("w2", "wakeup", "time").message), false);
  const stopped = waitRow("w8", "stopped", undefined).message;
  assert.equal(isLiveWaitCheckpoint(stopped), false);
  assert.equal(isWaitResultDelivery(stopped), false);
  assert.equal(isWaitResultDelivery(waitRow("w9", "stopped", "completion").message), false);
});

test("a TaskList never reads a wait lifecycle, even with wait fields", () => {
  const list = (id, status, wakeReason) =>
    waitRow(id, status, wakeReason, ["d1"], "TaskList").message;
  // A `TaskList` is a point-in-time roster check: the runtime does not put
  // `details.status` on it, and a historic payload carrying wait fields must
  // not turn it into a wait event.
  for (const row of [
    list("l1", "completed", "completion"),
    list("l2", "wakeup", "time"),
    list("l3", "wakeup", "tool-calls"),
    list("l4", "wakeup", "context-tokens"),
    list("l5", "timeout", undefined),
    list("l6", "interrupted", undefined),
  ]) {
    assert.equal(taskWaitLifecycle(row), null);
  }
  // The cheap snapshot never waited: no lifecycle, so the row keeps "Checked
  // subagents" as a roster check (historic payload compatibility).
  assert.equal(taskWaitLifecycle(lifecycle("TaskList", {
    delegations: [{ delegationId: "d1", agent: "explorer", status: "running" }],
  }).message), null);
  assert.equal(taskWaitLifecycle(lifecycle("TaskList", {}).message), null);
  // Neither TaskStop nor a Task start is a wait of any kind.
  assert.equal(taskWaitLifecycle(lifecycle("TaskStop", { stopped: [] }).message), null);
  assert.equal(taskWaitLifecycle(task("d1", "running").message), null);
});

test("repeated progress checkpoints on one live delegation fold to the latest row only", () => {
  const first = waitRow("w1", "wakeup", "time");
  const second = waitRow("w2", "wakeup", "tool-calls");
  const folded = collapsedWaitCheckpoints([first, second]);
  // One stable ongoing state: the earlier checkpoint collapses, the latest
  // still renders, and history itself is never deleted by the projection.
  assert.ok(folded.has("w1"));
  assert.ok(!folded.has("w2"));
  // Result deliveries, neutral wakeups, interruptions, and TaskList snapshots
  // never fold.
  const delivered = waitRow("w3", "completed", "completion");
  const timedOut = waitRow("w4", "timeout", undefined);
  const listed = lifecycle("TaskList", {
    delegations: [{ delegationId: "d1", agent: "explorer", status: "running" }],
  });
  assert.deepEqual([...collapsedWaitCheckpoints([first, delivered])], []);
  // A lone checkpoint is the live interval's single row: nothing folds until
  // the same delegation is waited on again. Timeouts, interruptions, and
  // cheap TaskList snapshots are distinct history and never fold anything.
  assert.deepEqual([...collapsedWaitCheckpoints([first, timedOut])], []);
  assert.deepEqual([...collapsedWaitCheckpoints([first, listed])], []);
  const stopped = waitRow("w6", "stopped", undefined);
  assert.deepEqual([...collapsedWaitCheckpoints([first, stopped])], []);
  // A different delegation set is a different wait and stays separate.
  const other = waitRow("w5", "wakeup", "time", ["d2"]);
  assert.deepEqual([...collapsedWaitCheckpoints([first, other])], []);
});

test("folded checkpoints keep every earlier TaskWait row inspectable", () => {
  const first = waitRow("w1", "wakeup", "time");
  const secondCheckpoint = waitRow("w2", "wakeup", "tool-calls");
  const firstList = waitRow("w-list", "wakeup", "tool-calls", ["d1"], "TaskList");
  const latest = waitRow("w3", "wakeup", "context-tokens");
  const projection = foldedWaitCheckpointGroups([first, secondCheckpoint, firstList, latest]);
  // Every non-latest TaskWait checkpoint is folded out of the top level; a
  // TaskList row with wait fields is a roster check and never folds.
  assert.deepEqual([...projection.folded].sort(), ["w1", "w2"]);
  // ...and preserved, in order, under the group's first row so the disclosure
  // can render it. Nothing is deleted from history.
  const group = projection.groups.get("w1");
  assert.ok(group, "the folded group is anchored at its first row");
  assert.deepEqual(group.map((message) => message.id), ["w1", "w2"]);
  assert.equal((group[0].toolResult.details.delegations?.[0]?.delegationId), "d1");
  // A group with a single row never folds and owns no disclosure.
  assert.equal(foldedWaitCheckpointGroups([latest]).groups.size, 0);
});
test("a delivered wait names the tasks its own result body carried (D268)", () => {
  // The runtime records the blocks a result body actually carried, which is not
  // the roster the wait was issued with: a delegate still running contributes a
  // heartbeat block, and a report pushed past the batch budget is deferred to a
  // later call. A completed wait reports the settled tasks it delivered.
  const delivered = lifecycle("TaskWait", {
    status: "completed",
    completion: "all",
    includedDelegationIds: ["d1", "d3"],
    delegations: [
      { delegationId: "d1", agent: "explorer", status: "completed" },
      { delegationId: "d2", agent: "fixer", status: "running" },
      { delegationId: "d3", agent: "code-reviewer", status: "failed" },
      { delegationId: "d4", agent: "test-runner", status: "completed" },
    ],
  });
  const deliveredRoster = waitDeliveredRoster(delivered.message);
  // A still-running target and a deferred report are not in this body.
  assert.deepEqual(deliveredRoster.map((entry) => entry.delegationId), ["d1", "d3"]);

  // A stopped or timed-out run and a read recovered from history are blocks of
  // this body too, and each is a delivered result: this line names tasks, it
  // does not re-judge outcomes.
  const mixed = lifecycle("TaskWait", {
    status: "completed",
    includedDelegationIds: ["d1", "d2", "d3"],
    delegations: [
      { delegationId: "d1", agent: "explorer", status: "stopped" },
      { delegationId: "d2", agent: "explorer", status: "timed_out" },
      { delegationId: "d3", agent: "explorer", status: "completed", recovered: true },
    ],
  });
  assert.deepEqual(
    waitDeliveredRoster(mixed.message).map((entry) => entry.delegationId),
    ["d1", "d2", "d3"],
  );

  // Two tasks of the same agent are two tasks: different descriptions are both
  // named, never merged into one repeated-agent label.
  const titles = new Map([
    ["d1", "Find the slow query"],
    ["d3", "Review the migration"],
  ]);
  const sameAgent = lifecycle("TaskWait", {
    status: "completed",
    includedDelegationIds: ["d1", "d3"],
    delegations: [
      { delegationId: "d1", agent: "explorer", status: "completed" },
      { delegationId: "d3", agent: "explorer", status: "completed" },
    ],
  });
  assert.equal(
    waitDeliveredSummary(waitDeliveredRoster(sameAgent.message), titles),
    "Find the slow query, Review the migration",
  );

  // A task the conversation never titled falls back to the agent that ran it —
  // never to its delegation id and never to the brief.
  const untitled = waitDeliveredSummary(
    [{ delegationId: "d9", agentName: "test-runner", status: "completed" }],
    titles,
  );
  assert.equal(untitled, "test-runner");
  assert.doesNotMatch(untitled, /d9/);
  assert.equal(
    waitDeliveredSummary(
      [{ delegationId: "d9", agentName: "test-runner", status: "completed" }],
      null,
    ),
    "test-runner",
  );

  // An explicit empty list is the runtime saying this body carried no block. It
  // must stay empty rather than fall back to the roster the call was issued
  // with: a row that delivered nothing names nothing.
  const empty = lifecycle("TaskWait", {
    status: "completed",
    includedDelegationIds: [],
    delegations: [
      { delegationId: "d1", agent: "explorer", status: "completed" },
    ],
  });
  assert.deepEqual(waitDeliveredRoster(empty.message), []);
  assert.equal(waitDeliveredSummary(waitDeliveredRoster(empty.message), titles), "");

  // A row persisted before the field existed carries no delivery evidence:
  // without `includedDelegationIds` there is no chip, never a settled-roster
  // fallback.
  const legacy = lifecycle("TaskWait", {
    status: "completed",
    delegations: [
      { delegationId: "d1", agent: "explorer", status: "completed" },
      { delegationId: "d2", agent: "fixer", status: "running" },
    ],
  });
  assert.deepEqual(waitDeliveredRoster(legacy.message), []);

  // Only a settled wait is a delivery: a progress checkpoint's blocks are live
  // heartbeats, so nothing in it reads as a delivered task.
  const progressing = lifecycle("TaskWait", {
    status: "wakeup",
    wakeReason: "time",
    includedDelegationIds: ["d2"],
    delegations: [{ delegationId: "d2", agent: "fixer", status: "running" }],
  });
  assert.deepEqual(waitDeliveredRoster(progressing.message), []);
});
