/**
 * The running-subagent dock's model, against the transcript's own projection.
 *
 * Every case is built from real `UiMessage` rows and read back through
 * `getTranscriptProjection`, so the assertions are about the same live set and
 * the same delegation statuses the transcript renders — not about a parallel
 * interpretation of the runtime.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));

const AT = "2026-10-13T00:00:00.000Z";

function message(id, role, content, extra = {}) {
  return { id, role, content, createdAt: AT, ...extra };
}

function user(id, content = "go") {
  return message(id, "user", content);
}

function assistant(id, content) {
  return message(id, "assistant", content);
}

function task(
  id,
  callId,
  { delegationId, status = "running", agent = "explorer", description, startedAt = 1_000, toolStatus, resume, source, metrics, parentDelegationId, parentToolCallId } = {},
) {
  const settled = status !== "running";
  return message(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    ...(parentToolCallId ? { parentToolCallId } : {}),
    toolStatus: toolStatus ?? (delegationId ? "success" : "running"),
    toolArgs: {
      agent,
      task: "long brief that must never be a title",
      ...(description ? { description } : {}),
      ...(resume ? { resume } : {}),
      ...(source ? { source } : {}),
    },
    ...(delegationId
      ? {
          toolResult: {
            details: {
              delegationId,
              agent,
              status,
              ...(parentDelegationId ? { parentDelegationId } : {}),
              startedAt,
              ...(settled ? { completedAt: startedAt + 5_000 } : {}),
              ...(metrics ?? {}),
            },
          },
        }
      : {}),
  });
}

function lifecycle(id, toolName, entries, { stopped = false } = {}) {
  return message(id, "tool", "", {
    toolName,
    toolCallId: `lifecycle-${id}`,
    toolStatus: "success",
    toolArgs: {},
    toolResult: {
      details: stopped ? { stopped: entries } : { delegations: entries, status: "wakeup" },
    },
  });
}

async function setup() {
  const server = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const model = await server.ssrLoadModule(
    "/src/features/chat/composer/subagent-dock-model.ts",
  );
  const { getTranscriptProjection } = await server.ssrLoadModule(
    "/src/lib/transcript-projection.ts",
  );
  const dock = (messages, running = true, executingDelegationIds = undefined) => {
    const projection = getTranscriptProjection(messages);
    return model.collectDockSubagents({
      messages,
      history: projection.history,
      tail: projection.entries.at(-1),
      running,
      ...(executingDelegationIds !== undefined ? { executingDelegationIds } : {}),
    });
  };
  return { server, model, dock };
}

test("two live dispatch turns list one row per running child, in transcript order", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Reviewing the auth flow."),
      task("t1", "call-1", { delegationId: "d1", description: "Review auth flow" }),
      assistant("a2", "Auditing dependencies in parallel."),
      task("t2", "call-2", {
        delegationId: "d2",
        agent: "auditor",
        description: "Audit dependencies",
      }),
    ]);
    assert.deepEqual(
      rows.map((row) => [row.delegationId, row.title, row.role]),
      [
        ["d1", "Review auth flow", "explorer"],
        ["d2", "Audit dependencies", "auditor"],
      ],
    );
    assert.equal(rows[0].creating, false);
    assert.equal(rows[0].startedAt, 1_000);
  } finally {
    await server.close();
  }
});

test("a background child stays listed after its parent turn ended", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating the audit."),
      task("t1", "call-1", { delegationId: "d1", description: "Audit dependencies" }),
      assistant("a2", "Waiting for the audit to report."),
    ]);
    assert.deepEqual(rows.map((row) => row.delegationId), ["d1"]);
  } finally {
    await server.close();
  }
});

test("a finished dispatch turn does not relabel its children live in a newer turn", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating the audit."),
      task("t1", "call-1", { delegationId: "d1" }),
      assistant("a2", "Audit is still running."),
      user("u2", "now review the auth flow"),
      assistant("a3", "Reviewing the auth flow."),
      task("t2", "call-2", { delegationId: "d2", description: "Review auth flow" }),
    ]);
    assert.deepEqual(rows.map((row) => row.delegationId), ["d2"]);
  } finally {
    await server.close();
  }
});

test("wait lifecycle settles one child and keeps the other", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating both."),
      task("t1", "call-1", { delegationId: "d1" }),
      task("t2", "call-2", { delegationId: "d2" }),
      lifecycle("w1", "TaskWait", [
        { delegationId: "d1", agent: "explorer", status: "completed" },
        { delegationId: "d2", agent: "auditor", status: "running" },
      ]),
    ]);
    assert.deepEqual(rows.map((row) => row.delegationId), ["d2"]);
  } finally {
    await server.close();
  }
});

test("TaskStop settles the stopped id only", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating both."),
      task("t1", "call-1", { delegationId: "d1" }),
      task("t2", "call-2", { delegationId: "d2" }),
      lifecycle(
        "s1",
        "TaskStop",
        [{ delegationId: "d1", agent: "explorer", status: "running" }],
        { stopped: true },
      ),
    ]);
    assert.deepEqual(rows.map((row) => row.delegationId), ["d2"]);
  } finally {
    await server.close();
  }
});

test("a terminal Task snapshot outranks an older running lifecycle row", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating."),
      lifecycle("w0", "TaskWait", [
        { delegationId: "d1", agent: "explorer", status: "running" },
      ]),
      task("t1", "call-1", { delegationId: "d1", status: "completed" }),
    ]);
    assert.deepEqual(rows, []);
  } finally {
    await server.close();
  }
});

test("a resumed chain is one row, keeping the original description", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1", description: "Investigate the cache" }),
      lifecycle("w1", "TaskWait", [
        { delegationId: "d1", agent: "explorer", status: "completed" },
      ]),
      assistant("a2", "Continuing it."),
      task("t2", "call-2", {
        delegationId: "d2",
        description: "Continue: check the eviction path",
        resume: "d1",
      }),
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].delegationId, "d2");
    assert.equal(rows[0].title, "Investigate the cache");
  } finally {
    await server.close();
  }
});

test("a Task before its handle lands is a creating row with no id", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating."),
      message("t1", "tool", "", {
        toolName: "Task",
        toolCallId: "call-1",
        toolStatus: "running",
        toolArgs: { agent: "explorer" },
      }),
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].delegationId, undefined);
    assert.equal(rows[0].creating, true);
    assert.equal(rows[0].title, "explorer");
    assert.equal(rows[0].key, "call:call-1");
    assert.equal(rows[0].startedAt, Date.parse(AT));
  } finally {
    await server.close();
  }
});

test("settled outcomes never list: completed, failed, stopped, timed out, interrupted", async () => {
  const { server, dock } = await setup();
  try {
    for (const status of ["completed", "failed", "stopped", "timed_out", "interrupted", "aborted", "denied"]) {
      const rows = dock([
        user("u1"),
        assistant("a1", "Delegating."),
        task("t1", "call-1", { delegationId: "d1", status }),
      ]);
      assert.deepEqual(rows, [], `${status} must not be a running row`);
    }
  } finally {
    await server.close();
  }
});

test("a reloaded session lists nothing: leftover running rows are not live", async () => {
  const { server, dock } = await setup();
  try {
    const messages = [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1" }),
    ];
    assert.deepEqual(dock(messages, false), []);
    // The same rows read as live only while the session run is the live one.
    assert.deepEqual(dock(messages, true).map((row) => row.delegationId), ["d1"]);
  } finally {
    await server.close();
  }
});

test("switching to a settled session lists nothing", async () => {
  const { server, dock } = await setup();
  try {
    const settled = [
      user("u1"),
      assistant("a1", "Delegated."),
      task("t1", "call-1", { delegationId: "d1", status: "completed" }),
      assistant("a2", "Done."),
    ];
    assert.deepEqual(dock(settled, false), []);
    assert.deepEqual(dock(settled, true), []);
  } finally {
    await server.close();
  }
});

test("elapsed time is measured from the row's own start", async () => {
  const { server, model } = await setup();
  try {
    assert.equal(
      model.dockSubagentDuration({ key: "k", title: "t", role: "r", creating: false, startedAt: 1_000 }, 6_500),
      5_500,
    );
    assert.equal(
      model.dockSubagentDuration({ key: "k", title: "t", role: "r", creating: false }, 6_500),
      undefined,
    );
  } finally {
    await server.close();
  }
});

test("a running child shows the turns and context occupancy the runtime reported", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", {
        delegationId: "d1",
        description: "Review auth flow",
        metrics: { turns: 3, toolCalls: 5, contextTokens: 41_200, usage: { totalTokens: 8_400 } },
      }),
    ]);
    assert.deepEqual(rows[0].metrics, {
      turns: 3,
      toolCalls: 5,
      contextTokens: 41_200,
      usage: { totalTokens: 8_400 },
    });
  } finally {
    await server.close();
  }
});

test("a lifecycle roster row supplies the counts when the Task snapshot has none", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1" }),
      lifecycle("w1", "TaskWait", [
        {
          delegationId: "d1",
          agent: "explorer",
          status: "running",
          turns: 2,
          contextTokens: 9_800,
        },
      ]),
    ]);
    // The lifecycle row reported turns but no tool calls: the missing counter
    // stays absent so the row renders its labelled dash, never a zero.
    assert.deepEqual(rows[0].metrics, { turns: 2, contextTokens: 9_800 });
  } finally {
    await server.close();
  }
});

test("a child's own reported usage is the last resort, and the parent's is never used", async () => {
  const { server, dock } = await setup();
  try {
    const childUsage = { inputTokens: 7_400, outputTokens: 300 };
    const parentUsage = { inputTokens: 120_000, outputTokens: 2_000 };
    const rows = dock([
      user("u1"),
      // The parent turn's own usage must never become a child's occupancy.
      message("a1", "assistant", "Delegating.", { usage: parentUsage }),
      task("t1", "call-1", { delegationId: "d1" }),
      // A child transcript event, tagged with the Task call that owns it.
      message("c1", "assistant", "Working.", {
        usage: childUsage,
        parentToolCallId: "call-1",
      }),
    ]);
    // A child that reported no counter at all carries none: the row states the
    // occupancy it derived and dashes for turns and calls.
    assert.deepEqual(rows[0].metrics, {
      contextTokens: 7_700,
      contextEstimated: true,
      // The child's own spend travels with its occupancy; the presenter states
      // it only when the usage carries a total, so this legacy shape shows the
      // context estimate and no invented spend.
      usage: { inputTokens: 7_400, outputTokens: 300 },
    });
  } finally {
    await server.close();
  }
});

test("a child that has reported nothing carries no counts at all", async () => {
  const { server, dock } = await setup();
  try {
    const fromTaskHandle = dock([
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1" }),
    ]);
    assert.equal(fromTaskHandle[0].metrics, undefined);
    const creating = dock([
      user("u1"),
      assistant("a1", "Delegating."),
      message("t1", "tool", "", {
        toolName: "Task",
        toolCallId: "call-1",
        toolStatus: "running",
        toolArgs: { agent: "explorer" },
      }),
    ]);
    assert.equal(creating[0].metrics, undefined);
  } finally {
    await server.close();
  }
});

test("a settled Nexus ancestor is retained while its leaf runs, without inflating the summary count", async () => {
  const { server, dock, model } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating coordination."),
      task("t1", "call-nexus", { delegationId: "d-nexus", agent: "nexus", description: "Coordinate the audit", status: "completed" }),
      assistant("a2", "Nexus delegated a leaf."),
      task("t2", "call-leaf", { delegationId: "d-leaf", agent: "explorer", description: "Scan the cache module", parentDelegationId: "d-nexus" }),
    ]);
    const byId = new Map(rows.map((row) => [row.delegationId, row]));
    assert.equal(rows.length, 2);
    assert.equal(byId.get("d-nexus").kind, "ancestor");
    assert.equal(byId.get("d-nexus").outcome, "completed");
    assert.equal(byId.get("d-nexus").depth, 0);
    assert.equal(byId.get("d-nexus").activeDescendantCount, 1);
    assert.equal(byId.get("d-leaf").kind, "active");
    assert.equal(byId.get("d-leaf").depth, 1);
    assert.equal(byId.get("d-leaf").parentDelegationId, "d-nexus");
    assert.equal(byId.get("d-leaf").outcome, undefined);
    assert.equal(model.dockSummaryCount(rows), 1);
    assert.equal(model.dockActiveCount(rows), 1);
    assert.deepEqual(model.dockChildrenOf(rows, "d-nexus").map((r) => r.delegationId), ["d-leaf"]);
    // Settled ancestor duration stops at its own completion (startedAt+5000), not at now.
    assert.equal(model.dockSubagentDuration(byId.get("d-nexus"), 999_000), 5_000);
  } finally {
    await server.close();
  }
});

test("a settled leaf under a settled Nexus lists nothing (no active descendant)", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-nexus", { delegationId: "d-nexus", agent: "nexus", description: "Coordinate", status: "completed" }),
      assistant("a2", "Leaf done."),
      task("t2", "call-leaf", { delegationId: "d-leaf", description: "Scan", status: "completed", parentDelegationId: "d-nexus" }),
    ]);
    assert.deepEqual(rows, []);
  } finally {
    await server.close();
  }
});

// A user continuing a settled leaf from its tab spawns a fresh delegation
// (runtime-shaped synthetic Task row: source "user", resume = prior segment,
// old turnId) while Main stays idle — the parent never awakens. The dock must
// still show the resumed leaf under its retained Nexus ancestor, keyed by the
// latest segment id so a click opens the resumed chain, and it must survive
// a later ordinary Main user turn.
function userContinuedLeafMessages({ synthStatus = "running", laterMainTurn = false } = {}) {
  const messages = [
    user("u1", "coordinate the audit"),
    assistant("a-main1", "Delegating."),
    task("t-nexus", "call-nexus", { delegationId: "d-nexus", status: "completed", agent: "nexus", description: "Coordinate audit" }),
    message("a-nexus1", "assistant", "coordinated", { parentToolCallId: "call-nexus", agentName: "nexus" }),
    task("t-leaf", "call-leaf", { delegationId: "d-leaf", status: "completed", agent: "explorer", description: "Scan cache", parentDelegationId: "d-nexus", parentToolCallId: "call-nexus" }),
    message("a-leaf1", "assistant", "scan done", { parentToolCallId: "call-leaf", agentName: "explorer" }),
    task("t-synth", "call-synth", { delegationId: "d-leaf-2", status: synthStatus, agent: "explorer", description: "Scan cache again", resume: "d-leaf", source: "user", parentDelegationId: "d-nexus", parentToolCallId: "call-nexus" }),
    message("a-synth", "assistant", "scanning again", { parentToolCallId: "call-synth", agentName: "explorer" }),
  ];
  if (laterMainTurn) {
    messages.push(user("u2", "another question"), assistant("a-main2", "working"));
  }
  return messages;
}

test("a user-continued leaf shows while the parent session is idle, under its Nexus ancestor", async () => {
  const { server, dock, model } = await setup();
  try {
    // Parent idle, but the runtime status restored on open names the
    // continuation as executing: the run is genuinely live.
    const rows = dock(userContinuedLeafMessages(), false, new Set(["d-leaf-2"]));
    const byId = new Map(rows.map((row) => [row.delegationId, row]));
    assert.equal(rows.length, 2);
    // The row id is the latest segment: clicking it opens the resumed chain.
    assert.equal(byId.get("d-leaf-2")?.kind, "active");
    assert.equal(byId.get("d-leaf-2")?.depth, 1);
    assert.equal(byId.get("d-leaf-2")?.parentDelegationId, "d-nexus");
    assert.equal(byId.get("d-leaf-2")?.activeDescendantCount, 0);
    assert.equal(byId.get("d-nexus")?.kind, "ancestor");
    assert.equal(byId.get("d-nexus")?.depth, 0);
    assert.equal(byId.get("d-nexus")?.activeDescendantCount, 1);
    assert.equal(model.dockSummaryCount(rows), 1);
  } finally {
    await server.close();
  }
});

test("a user-continued leaf survives a later ordinary Main user turn", async () => {
  const { server, dock, model } = await setup();
  try {
    const rows = dock(userContinuedLeafMessages({ laterMainTurn: true }), true, new Set(["d-leaf-2"]));
    const byId = new Map(rows.map((row) => [row.delegationId, row]));
    assert.equal(rows.length, 2);
    assert.equal(byId.get("d-leaf-2")?.kind, "active");
    assert.equal(byId.get("d-leaf-2")?.depth, 1);
    assert.equal(byId.get("d-leaf-2")?.parentDelegationId, "d-nexus");
    assert.equal(byId.get("d-nexus")?.kind, "ancestor");
    assert.equal(byId.get("d-nexus")?.depth, 0);
    assert.equal(byId.get("d-nexus")?.activeDescendantCount, 1);
    assert.equal(model.dockSummaryCount(rows), 1);
  } finally {
    await server.close();
  }
});

test("a settled user-origin continuation lists nothing", async () => {
  const { server, dock } = await setup();
  try {
    assert.deepEqual(dock(userContinuedLeafMessages({ synthStatus: "completed" }), false), []);
    assert.deepEqual(dock(userContinuedLeafMessages({ synthStatus: "completed", laterMainTurn: true }), true), []);
  } finally {
    await server.close();
  }
});

// Crash/reload safety: the app restarted after a user continuation was
// persisted as `running` but before its settlement landed. On reopen the
// restored runtime status names no executing delegation, so the stale
// marker must not spin in the Dock forever — while a genuine live
// continuation (above) stays listed under the same idle parent.
test("a stale persisted-running user marker lists nothing after restart, before any new prompt", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock(userContinuedLeafMessages(), false, new Set());
    assert.deepEqual(rows, []);
  } finally {
    await server.close();
  }
});

test("a cancelled ancestor keeps its true outcome while its running leaf stays listed", async () => {
  const { server, dock } = await setup();
  try {
    const messages = userContinuedLeafMessages().map((row) =>
      row.id === "t-nexus"
        ? task("t-nexus", "call-nexus", { delegationId: "d-nexus", status: "stopped", agent: "nexus", description: "Coordinate audit" })
        : row,
    );
    const rows = dock(messages, false, new Set(["d-leaf-2"]));
    const byId = new Map(rows.map((row) => [row.delegationId, row]));
    assert.equal(byId.get("d-leaf-2")?.kind, "active");
    assert.equal(byId.get("d-nexus")?.kind, "ancestor");
    assert.equal(byId.get("d-nexus")?.outcome, "stopped", "the ancestor's own settlement is retained, not relabelled completed");
    assert.equal(byId.get("d-nexus")?.depth, 0);
    assert.equal(byId.get("d-leaf-2")?.depth, 1);
  } finally {
    await server.close();
  }
});

test("the full breadcrumb survives across two settled ancestors above a resumed leaf", async () => {
  const { server, dock } = await setup();
  try {
    const messages = [
      user("u1", "coordinate"),
      assistant("a-main1", "Delegating."),
      task("t-root", "call-root", { delegationId: "d-root", status: "failed", agent: "nexus", description: "Root audit" }),
      message("a-root", "assistant", "root done", { parentToolCallId: "call-root", agentName: "nexus" }),
      task("t-mid", "call-mid", { delegationId: "d-mid", status: "stopped", agent: "mid", description: "Mid review", parentDelegationId: "d-root", parentToolCallId: "call-root" }),
      message("a-mid", "assistant", "mid done", { parentToolCallId: "call-mid", agentName: "mid" }),
      task("t-leaf", "call-leaf", { delegationId: "d-leaf", status: "completed", agent: "explorer", description: "Scan cache", parentDelegationId: "d-mid", parentToolCallId: "call-mid" }),
      task("t-synth", "call-synth", { delegationId: "d-leaf-2", status: "running", agent: "explorer", description: "Scan cache again", resume: "d-leaf", source: "user", parentDelegationId: "d-mid", parentToolCallId: "call-mid" }),
    ];
    const rows = dock(messages, false, new Set(["d-leaf-2"]));
    const byId = new Map(rows.map((row) => [row.delegationId, row]));
    assert.equal(rows.length, 3, "root, mid and leaf all render");
    assert.equal(byId.get("d-root")?.outcome, "failed");
    assert.equal(byId.get("d-root")?.depth, 0);
    assert.equal(byId.get("d-mid")?.outcome, "stopped");
    assert.equal(byId.get("d-mid")?.parentDelegationId, "d-root");
    assert.equal(byId.get("d-mid")?.depth, 1);
    assert.equal(byId.get("d-leaf-2")?.kind, "active");
    assert.equal(byId.get("d-leaf-2")?.depth, 2);
    assert.equal(byId.get("d-root")?.activeDescendantCount, 1);
    assert.equal(byId.get("d-mid")?.activeDescendantCount, 1);
  } finally {
    await server.close();
  }
});

test("an authoritative empty executing set prunes a live-turn running marker too", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1", description: "Audit" }),
    ], true, new Set());
    assert.deepEqual(rows, [], "a persisted running marker cannot override a known-empty runtime set");
  } finally {
    await server.close();
  }
});

test("a runtime-executing leaf stays visible while the parent is idle even without a user-origin marker", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1", status: "completed", description: "Audit" }),
      assistant("a2", "Resumed elsewhere."),
      task("t2", "call-2", { delegationId: "d2", resume: "d1", description: "Audit again" }),
    ], false, new Set(["d2"]));
    assert.deepEqual(rows.map((row) => row.delegationId), ["d2"]);
    assert.equal(rows[0].kind, "active");
  } finally {
    await server.close();
  }
});

// Performance regressions: a long unrelated settled history must not change
// what the dock resolves for the one live leaf (or invent rows for a settled
// one). The fixtures keep the real projection/index path; only the length
// varies, so a full-history status/timing derivation would still pass here
// but a wrong candidate restriction would not.
function longSettledHistory(count) {
  const rows = [user("u-long", "earlier work")];
  for (let i = 0; i < count; i += 1) {
    rows.push(assistant(`a-long-${i}`, `settled step ${i}`));
    if (i % 2 === 0) {
      rows.push(
        task(`t-long-${i}`, `call-long-${i}`, {
          delegationId: `d-long-${i}`,
          status: "completed",
          description: `settled ${i}`,
        }),
      );
    }
  }
  return rows;
}

test("a live leaf is still resolved after a long settled history", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      ...longSettledHistory(600),
      user("u-live", "continue the audit"),
      assistant("a-live", "Delegating."),
      task("t-live", "call-live", { delegationId: "d-live", description: "Live audit" }),
    ]);
    assert.deepEqual(rows.map((row) => row.delegationId), ["d-live"]);
    assert.equal(rows[0].kind, "active");
    assert.equal(rows[0].title, "Live audit");
  } finally {
    await server.close();
  }
});

test("a long settled history alone lists nothing while running", async () => {
  const { server, dock } = await setup();
  try {
    assert.deepEqual(dock([...longSettledHistory(600)], true), []);
    assert.deepEqual(dock([...longSettledHistory(600)], false), []);
  } finally {
    await server.close();
  }
});

test("a failed ancestor keeps its outcome above a resumed leaf after long history", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock(
      [
        ...longSettledHistory(600),
        user("u1", "coordinate"),
        assistant("a-main1", "Delegating."),
        task("t-root", "call-root", { delegationId: "d-root", status: "failed", agent: "nexus", description: "Root audit" }),
        task("t-leaf", "call-leaf", { delegationId: "d-leaf", status: "completed", agent: "explorer", description: "Scan cache", parentDelegationId: "d-root", parentToolCallId: "call-root" }),
        task("t-synth", "call-synth", { delegationId: "d-leaf-2", status: "running", agent: "explorer", description: "Scan cache again", resume: "d-leaf", source: "user", parentDelegationId: "d-root", parentToolCallId: "call-root" }),
      ],
      false,
      new Set(["d-leaf-2"]),
    );
    const byId = new Map(rows.map((row) => [row.delegationId, row]));
    assert.equal(byId.get("d-leaf-2")?.kind, "active");
    assert.equal(byId.get("d-root")?.kind, "ancestor");
    assert.equal(byId.get("d-root")?.outcome, "failed");
    assert.equal(byId.get("d-leaf-2")?.depth, 1);
  } finally {
    await server.close();
  }
});

test("an ancestor settled only by a later lifecycle row keeps that outcome", async () => {
  const { server, dock } = await setup();
  try {
    // The ancestor's own Task snapshot still says running; the TaskStop row
    // after it is the only settlement fact. The synthesized ancestor must
    // read `stopped` from that row, not reconstruct `aborted`.
    const rows = dock(
      [
        user("u1", "coordinate"),
        assistant("a-main1", "Delegating."),
        task("t-root", "call-root", { delegationId: "d-root", agent: "nexus", description: "Root audit" }),
        lifecycle("s-root", "TaskStop", [{ delegationId: "d-root", agent: "nexus", status: "running" }], { stopped: true }),
        task("t-leaf", "call-leaf", { delegationId: "d-leaf", status: "completed", agent: "explorer", description: "Scan cache", parentDelegationId: "d-root", parentToolCallId: "call-root" }),
        task("t-synth", "call-synth", { delegationId: "d-leaf-2", status: "running", agent: "explorer", description: "Scan cache again", resume: "d-leaf", source: "user", parentDelegationId: "d-root", parentToolCallId: "call-root" }),
      ],
      false,
      new Set(["d-leaf-2"]),
    );
    const byId = new Map(rows.map((row) => [row.delegationId, row]));
    assert.equal(byId.get("d-leaf-2")?.kind, "active");
    assert.equal(byId.get("d-root")?.kind, "ancestor");
    assert.equal(byId.get("d-root")?.outcome, "stopped");
    assert.equal(byId.get("d-leaf-2")?.depth, 1);
  } finally {
    await server.close();
  }
});

// A rejected `Task(resume …)` after the accepted ancestor must not replace
// that ancestor's identity. The production rejected shape carries no
// delegation handle: `toolStatus: "error"`, no `details.delegationId`, and an
// `error.code: "RESUME_REJECTED"` envelope (see subagent-rejected-resume.test.mjs
// rejectedResume). It is therefore absent from the index's accepted rows, and
// ancestor synthesis keeps resolving the accepted ancestor's own row.

// Screenshot regression: launch order Nexus, direct M1, direct M2, then
// Nexus's own children M3 and I. The dock must read as one continuous tree
// (a parent immediately followed by its subtree), not launch order with the
// subgroup stranded below unrelated direct rows. Roots and siblings keep
// their relative launch order; counts and open/stop identities are unchanged.
test("a late-launched subgroup sits directly under its parent, not below later direct rows", async () => {
  const { server, dock, model } = await setup();
  try {
    const rows = dock([
      user("u1", "coordinate the audit"),
      assistant("a1", "Delegating."),
      task("t-nexus", "call-nexus", { delegationId: "d-nexus", agent: "nexus", description: "Nexus coordinator" }),
      task("t-m1", "call-m1", { delegationId: "d-m1", agent: "mapper", description: "Direct M1" }),
      task("t-m2", "call-m2", { delegationId: "d-m2", agent: "mapper", description: "Direct M2" }),
      task("t-m3", "call-m3", { delegationId: "d-m3", agent: "explorer", description: "Nexus child M3", parentDelegationId: "d-nexus" }),
      task("t-i", "call-i", { delegationId: "d-i", agent: "inspector", description: "Nexus child I", parentDelegationId: "d-nexus" }),
    ]);
    assert.deepEqual(
      rows.map((row) => row.delegationId),
      ["d-nexus", "d-m3", "d-i", "d-m1", "d-m2"],
      "the Nexus subtree is continuous under Nexus; roots keep launch order",
    );
    assert.deepEqual(rows.map((row) => row.depth), [0, 1, 1, 0, 0]);
    assert.equal(rows.length, 5, "no row is swallowed or duplicated by the reorder");
    assert.equal(model.dockSummaryCount(rows), 5);
    assert.equal(model.dockActiveCount(rows), 5);
    assert.equal(model.dockChildrenOf(rows, "d-nexus").length, 2);
    assert.deepEqual(
      model.dockChildrenOf(rows, "d-nexus").map((row) => row.delegationId),
      ["d-m3", "d-i"],
      "siblings keep their relative launch order",
    );
    const byId = new Map(rows.map((row) => [row.delegationId, row]));
    assert.equal(byId.get("d-nexus").activeDescendantCount, 2);
    assert.equal(byId.get("d-m3").parentDelegationId, "d-nexus");
    assert.equal(byId.get("d-m3").kind, "active");
    assert.equal(byId.get("d-i").kind, "active");
  } finally {
    await server.close();
  }
});

test("a deeper subtree stays continuous: grandchild under its child, before the next sibling", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1", "go"),
      assistant("a1", "Delegating."),
      task("t-r", "call-r", { delegationId: "d-r", agent: "nexus", description: "Root" }),
      task("t-d", "call-d", { delegationId: "d-direct", agent: "mapper", description: "Direct" }),
      task("t-c1", "call-c1", { delegationId: "d-c1", agent: "mapper", description: "Child 1", parentDelegationId: "d-r" }),
      task("t-g", "call-g", { delegationId: "d-g", agent: "explorer", description: "Grandchild", parentDelegationId: "d-c1" }),
      task("t-c2", "call-c2", { delegationId: "d-c2", agent: "mapper", description: "Child 2", parentDelegationId: "d-r" }),
    ]);
    assert.deepEqual(
      rows.map((row) => row.delegationId),
      ["d-r", "d-c1", "d-g", "d-c2", "d-direct"],
    );
    assert.deepEqual(rows.map((row) => row.depth), [0, 1, 2, 1, 0]);
  } finally {
    await server.close();
  }
});

test("a child launched before its root still renders under that root, once", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1", "go"),
      assistant("a1", "Delegating."),
      task("t-c", "call-c", { delegationId: "d-child", agent: "explorer", description: "Early child", parentDelegationId: "d-root" }),
      task("t-r", "call-r", { delegationId: "d-root", agent: "nexus", description: "Late root" }),
      task("t-o", "call-o", { delegationId: "d-other", agent: "mapper", description: "Other root" }),
    ]);
    assert.deepEqual(rows.map((row) => row.delegationId), ["d-root", "d-child", "d-other"]);
    assert.deepEqual(rows.map((row) => row.depth), [0, 1, 0]);
  } finally {
    await server.close();
  }
});

test("a missing parent terminates and keeps the row as its own root, swallowing nothing", async () => {
  const { server, dock } = await setup();
  try {
    const rows = dock([
      user("u1", "go"),
      assistant("a1", "Delegating."),
      task("t-c", "call-c", { delegationId: "d-orphan", agent: "explorer", description: "Orphan", parentDelegationId: "d-missing" }),
      task("t-r", "call-r", { delegationId: "d-root", agent: "nexus", description: "Root" }),
    ]);
    assert.deepEqual(rows.map((row) => row.delegationId), ["d-orphan", "d-root"]);
    assert.equal(rows[0].depth, 0);
    assert.equal(rows[0].kind, "active");
  } finally {
    await server.close();
  }
});

test("a parent cycle terminates, keeps every row once, and invents no depth loop", async () => {
  const { server, dock, model } = await setup();
  try {
    const rows = dock([
      user("u1", "go"),
      assistant("a1", "Delegating."),
      task("t-a", "call-a", { delegationId: "d-a", agent: "nexus", description: "Cycle A", parentDelegationId: "d-b" }),
      task("t-b", "call-b", { delegationId: "d-b", agent: "nexus", description: "Cycle B", parentDelegationId: "d-a" }),
    ]);
    assert.deepEqual(rows.map((row) => row.delegationId), ["d-a", "d-b"]);
    assert.equal(rows.length, 2);
    assert.equal(model.dockSummaryCount(rows), 2);
    for (const row of rows) assert.ok(row.depth <= 1, `cycle depth stays bounded, got ${row.depth}`);
  } finally {
    await server.close();
  }
});

test("a rejected resume after the ancestor does not replace its accepted identity", async () => {
  const { server, dock, model } = await setup();
  try {
    const rejected = message("t-rejected", "tool", "", {
      toolName: "Task",
      toolCallId: "call-rejected",
      toolStatus: "error",
      toolArgs: { agent: "explorer", task: "brief", description: "Retry the scan", resume: "d-leaf" },
      toolResult: { error: { code: "RESUME_REJECTED", message: "delegation d-leaf is still running" } },
      error: { code: "RESUME_REJECTED", message: "delegation d-leaf is still running" },
    });
    const rows = dock(
      [
        user("u1", "coordinate"),
        assistant("a-main1", "Delegating."),
        task("t-root", "call-root", { delegationId: "d-root", status: "failed", agent: "nexus", description: "Root audit" }),
        message("a-root", "assistant", "root done", { parentToolCallId: "call-root", agentName: "nexus" }),
        task("t-leaf", "call-leaf", { delegationId: "d-leaf", status: "completed", agent: "explorer", description: "Scan cache", parentDelegationId: "d-root", parentToolCallId: "call-root" }),
        task("t-synth", "call-synth", { delegationId: "d-leaf-2", status: "running", agent: "explorer", description: "Scan cache again", resume: "d-leaf", source: "user", parentDelegationId: "d-root", parentToolCallId: "call-root" }),
        // The rejected attempt lands after the running leaf and names the
        // leaf's chain, but it started no run and must not become a row or
        // retarget the leaf/ancestor identities.
        rejected,
      ],
      false,
      new Set(["d-leaf-2"]),
    );
    const byId = new Map(rows.map((row) => [row.delegationId, row]));
    assert.equal(rows.length, 2, "only the running leaf and its retained ancestor");
    assert.equal(byId.get("d-leaf-2")?.kind, "active");
    assert.equal(byId.get("d-leaf-2")?.parentDelegationId, "d-root");
    assert.equal(byId.get("d-leaf-2")?.depth, 1);
    assert.equal(byId.get("d-root")?.kind, "ancestor");
    assert.equal(byId.get("d-root")?.outcome, "failed", "the ancestor keeps its accepted terminal outcome");
    assert.equal(byId.get("d-root")?.title, "Root audit");
    assert.equal(byId.get("d-root")?.activeDescendantCount, 1);
    assert.deepEqual(model.dockChildrenOf(rows, "d-root").map((r) => r.delegationId), ["d-leaf-2"]);
    assert.equal(model.dockSummaryCount(rows), 1);
  } finally {
    await server.close();
  }
});
test("an inert streamed-text revision reuses the previous dock rows and array", async () => {
  const { server, dock, model } = await setup();
  try {
    const base = (streamed) => [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", {
        delegationId: "d1",
        description: "Review auth flow",
        metrics: {
          turns: 3,
          toolCalls: 5,
          contextTokens: 41_200,
          usage: { inputTokens: 8_000, outputTokens: 400, totalTokens: 8_400 },
        },
      }),
      assistant("a2", streamed),
      task("t2", "call-2", { delegationId: "d2", agent: "auditor", description: "Audit dependencies" }),
    ];
    const first = dock(base("typing"));
    const second = model.reuseDockSubagentRows(first, dock(base("typing more tokens")));
    assert.equal(second, first, "a revision that moves no dock fact returns the previous array itself");
    assert.equal(second[0], first[0]);
    assert.equal(second[0].metrics, first[0].metrics);
    assert.equal(second[1], first[1]);
    assert.equal(second[1].metrics, undefined, "an unreported child stays metrics-absent, not zero-filled");
  } finally {
    await server.close();
  }
});

test("a reported-counter change freshens only its row; siblings keep their references", async () => {
  const { server, dock, model } = await setup();
  try {
    const base = (turns) => [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", {
        delegationId: "d1",
        description: "Review auth flow",
        metrics: { turns, toolCalls: 5, contextTokens: 41_200, usage: { totalTokens: 8_400 } },
      }),
      assistant("a2", "Delegating another."),
      task("t2", "call-2", { delegationId: "d2", agent: "auditor", description: "Audit dependencies" }),
    ];
    const first = dock(base(3));
    const second = model.reuseDockSubagentRows(first, dock(base(4)));
    assert.notEqual(second, first);
    assert.notEqual(second[0], first[0], "the changed row is a fresh object carrying the new figure");
    assert.equal(second[0].metrics.turns, 4);
    assert.equal(second[1], first[1], "the untouched sibling row keeps its reference");
  } finally {
    await server.close();
  }
});

test("reuseDockSubagentRows freshens on every field change and shares the metrics wrapper when only the row moved", async () => {
  const { server, model } = await setup();
  try {
    const usage = { inputTokens: 100, outputTokens: 10, totalTokens: 110 };
    const row = (overrides = {}) => ({
      key: "delegation:d1",
      delegationId: "d1",
      title: "Review auth flow",
      role: "explorer",
      creating: false,
      depth: 0,
      kind: "active",
      activeDescendantCount: 0,
      startedAt: 1_000,
      metrics: { turns: 1, toolCalls: 2, contextTokens: 3_000, usage },
      ...overrides,
    });
    const previous = row();
    const mutations = [
      ["title", row({ title: "Other" })],
      ["role", row({ role: "auditor" })],
      ["creating", row({ creating: true })],
      ["delegationId", row({ delegationId: "d2" })],
      ["parentDelegationId", row({ parentDelegationId: "d-parent" })],
      ["depth", row({ depth: 2 })],
      ["kind", row({ kind: "ancestor" })],
      ["outcome", row({ outcome: "completed" })],
      ["completedAt", row({ completedAt: 9_000 })],
      ["activeDescendantCount", row({ activeDescendantCount: 3 })],
      ["startedAt", row({ startedAt: 2_000 })],
      ["metrics.turns", row({ metrics: { turns: 2, toolCalls: 2, contextTokens: 3_000, usage } })],
      ["metrics.toolCalls", row({ metrics: { turns: 1, toolCalls: 3, contextTokens: 3_000, usage } })],
      ["metrics.contextTokens", row({ metrics: { turns: 1, toolCalls: 2, contextTokens: 4_000, usage } })],
      ["metrics.contextEstimated", row({ metrics: { turns: 1, toolCalls: 2, contextTokens: 3_000, contextEstimated: true, usage } })],
      ["metrics absent", row({ metrics: undefined })],
      ["usage.inputTokens", row({ metrics: { turns: 1, toolCalls: 2, contextTokens: 3_000, usage: { ...usage, inputTokens: 101 } } })],
      ["usage.outputTokens", row({ metrics: { turns: 1, toolCalls: 2, contextTokens: 3_000, usage: { ...usage, outputTokens: 11 } } })],
      ["usage.totalTokens", row({ metrics: { turns: 1, toolCalls: 2, contextTokens: 3_000, usage: { ...usage, totalTokens: 111 } } })],
      ["usage absent", row({ metrics: { turns: 1, toolCalls: 2, contextTokens: 3_000 } })],
    ];
    for (const [name, changed] of mutations) {
      const [shared] = model.reuseDockSubagentRows([previous], [changed]);
      assert.notEqual(shared, previous, `${name} must freshen the row`);
    }
    const silent = row({ metrics: { toolCalls: 2 } });
    const zeroed = row({ metrics: { turns: 0, toolCalls: 2 } });
    assert.notEqual(model.reuseDockSubagentRows([silent], [zeroed])[0], silent);
    const [retitled] = model.reuseDockSubagentRows([previous], [row({ title: "Other" })]);
    assert.equal(retitled.metrics, previous.metrics);
    const other = row({ key: "delegation:d2", delegationId: "d2" });
    const reordered = model.reuseDockSubagentRows([previous, other], [row({ key: "delegation:d2", delegationId: "d2" }), row()]);
    assert.equal(reordered[0], other);
    assert.equal(reordered[1], previous);
    assert.notEqual(reordered, undefined);
  } finally {
    await server.close();
  }
});

test("dock rows prefer the recorded result display name over the requested id, ancestors included", async () => {
  const { server, dock } = await setup();
  try {
    // Both the running leaf and its settled ancestor recorded a display name
    // in their results distinct from the requested `args.agent` id. The
    // dock's role — on the active row and on the synthesized ancestor — is
    // the recorded name, never the requested id.
    const withResultName = (row, resultAgent) => ({
      ...row,
      toolResult: { details: { ...row.toolResult.details, agent: resultAgent } },
    });
    const rows = dock([
      user("u1"),
      assistant("a1", "Delegating coordination."),
      withResultName(
        task("t1", "call-nexus", { delegationId: "d-nexus", agent: "nexus-id", description: "Coordinate the audit", status: "completed" }),
        "Nexus Display",
      ),
      assistant("a2", "Nexus delegated a leaf."),
      withResultName(
        task("t2", "call-leaf", { delegationId: "d-leaf", agent: "explorer-id", description: "Scan the cache module", parentDelegationId: "d-nexus" }),
        "Explorer Display",
      ),
    ]);
    const byId = new Map(rows.map((row) => [row.delegationId, row]));
    assert.equal(byId.get("d-leaf")?.role, "Explorer Display");
    assert.equal(byId.get("d-nexus")?.kind, "ancestor");
    assert.equal(byId.get("d-nexus")?.role, "Nexus Display");
  } finally {
    await server.close();
  }
});
