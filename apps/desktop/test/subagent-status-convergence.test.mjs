/**
 * Status convergence: the timeline Task card and the Dock row for the same
 * visible dispatch (model-issued `Task`, never a hidden user-origin marker)
 * must follow the same known executing authority.
 *
 * Timeline side is the exact derivation `AssistantTurn` performs:
 * `collectDelegationStatuses(items, { turnLive, executing… })` then
 * `subagentOutcome(message, statuses)`; stop/clock follow from
 * `outcome === "running" && !delegationIsCreating(message)` exactly as
 * `SubagentTaskCard` derives them. Dock side is the real
 * `collectDockSubagents` model. Source assertions pin the wiring
 * (AssistantTurn/ChatTranscript/tab) so a logic-only pass cannot hide a
 * missing prop thread.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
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
/** Visible model-issued Task row: no `source: "user"` marker anywhere. */
function task(id, callId, { delegationId, status = "running", agent = "explorer", description = "Audit", startedAt = 1_000, resume, parentDelegationId } = {}) {
  const settled = status !== "running";
  return message(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: delegationId ? "success" : "running",
    toolArgs: {
      agent,
      task: "long brief",
      description,
      ...(resume ? { resume } : {}),
    },
    ...(delegationId
      ? {
          toolResult: {
            details: {
              delegationId,
              agent,
              status,
              startedAt,
              ...(settled ? { completedAt: startedAt + 5_000 } : {}),
              ...(parentDelegationId ? { parentDelegationId } : {}),
            },
          },
        }
      : {}),
  });
}
function lifecycleWait(id, entries) {
  return message(id, "tool", "", {
    toolName: "TaskWait",
    toolCallId: `wait-${id}`,
    toolStatus: "success",
    toolArgs: { delegationIds: entries.map((e) => e.delegationId) },
    toolResult: { details: { status: "wakeup", delegations: entries } },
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
  const topology = await server.ssrLoadModule("/src/lib/subagent-topology.ts");
  const dockModel = await server.ssrLoadModule(
    "/src/features/chat/composer/subagent-dock-model.ts",
  );
  const { getTranscriptProjection } = await server.ssrLoadModule(
    "/src/lib/transcript-projection.ts",
  );
  const read = (rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");

  // Timeline card derivation, mirroring AssistantTurn + SubagentTaskCard.
  const timeline = (messages, { turnLive, authority }) => {
    const items = messages
      .filter((m) => m.role === "tool")
      .map((message) => ({ kind: "tool", message }));
    const statuses = topology.collectDelegationStatuses(items, {
      turnLive,
      ...(authority !== undefined ? { executingDelegationIds: authority } : {}),
    });
    const cardFor = (id) => {
      const msg = messages.find((m) => m.id === id);
      const outcome = topology.subagentOutcome(msg, statuses);
      const creating = topology.delegationIsCreating(msg);
      return {
        outcome,
        creating,
        stopVisible: outcome === "running" && !creating && Boolean(
          (() => {
            const p = msg.toolResult?.details;
            return typeof p?.delegationId === "string" && p.delegationId;
          })(),
        ),
        clockTicks: outcome === "running" && msg.toolStatus !== "preparing",
      };
    };
    return { statuses, cardFor };
  };
  const dock = (messages, running, authority) => {
    const projection = getTranscriptProjection(messages);
    return dockModel.collectDockSubagents({
      messages,
      history: projection.history,
      tail: projection.entries.at(-1),
      running,
      ...(authority !== undefined ? { executingDelegationIds: authority } : {}),
    });
  };
  return { server, topology, dockModel, timeline, dock, read };
}

const liveTaskMessages = () => [
  user("u1"),
  assistant("a1", "Delegating."),
  task("t1", "call-1", { delegationId: "d1" }),
  assistant("a2", "Working."),
];

test("live turn + known-empty authority: card demotes with the Dock (no stop, no ticking clock)", async () => {
  const { server, timeline, dock } = await setup();
  try {
    const messages = liveTaskMessages();
    const authority = new Set();
    const { cardFor } = timeline(messages, { turnLive: true, authority });
    assert.equal(cardFor("t1").outcome, "aborted");
    assert.equal(cardFor("t1").stopVisible, false);
    assert.equal(cardFor("t1").clockTicks, false);
    assert.deepEqual(dock(messages, true, authority), []);
  } finally {
    await server.close();
  }
});

test("idle turn + known-executing authority: model Task card runs with the Dock", async () => {
  const { server, timeline, dock } = await setup();
  try {
    const messages = liveTaskMessages();
    const authority = new Set(["d1"]);
    const { cardFor } = timeline(messages, { turnLive: false, authority });
    assert.equal(cardFor("t1").outcome, "running");
    assert.equal(cardFor("t1").stopVisible, true);
    assert.equal(cardFor("t1").clockTicks, true);
    assert.deepEqual(dock(messages, false, authority).map((r) => r.delegationId), ["d1"]);
  } finally {
    await server.close();
  }
});

test("unknown authority (undefined) preserves snapshot/turnLive fallback on both surfaces", async () => {
  const { server, timeline, dock } = await setup();
  try {
    const messages = liveTaskMessages();
    const live = timeline(messages, { turnLive: true, authority: undefined });
    assert.equal(live.cardFor("t1").outcome, "running");
    assert.equal(live.cardFor("t1").stopVisible, true);
    const idle = timeline(messages, { turnLive: false, authority: undefined });
    assert.equal(idle.cardFor("t1").outcome, "aborted");
    assert.equal(idle.cardFor("t1").stopVisible, false);
    assert.deepEqual(dock(messages, true, undefined).map((r) => r.delegationId), ["d1"]);
    assert.deepEqual(dock(messages, false, undefined), []);
  } finally {
    await server.close();
  }
});

test("transitions: known-empty -> known-executing -> unknown move card and Dock together", async () => {
  const { server, timeline, dock } = await setup();
  try {
    const messages = liveTaskMessages();
    const steps = [
      { turnLive: true, running: true, authority: new Set(), outcome: "aborted", dockIds: [] },
      { turnLive: true, running: true, authority: new Set(["d1"]), outcome: "running", dockIds: ["d1"] },
      { turnLive: false, running: false, authority: new Set(["d1"]), outcome: "running", dockIds: ["d1"] },
      { turnLive: false, running: false, authority: new Set(), outcome: "aborted", dockIds: [] },
      { turnLive: true, running: true, authority: undefined, outcome: "running", dockIds: ["d1"] },
      { turnLive: false, running: false, authority: undefined, outcome: "aborted", dockIds: [] },
    ];
    for (const [i, step] of steps.entries()) {
      const { cardFor } = timeline(messages, step);
      assert.equal(cardFor("t1").outcome, step.outcome, `step ${i} card outcome`);
      assert.equal(cardFor("t1").stopVisible, step.outcome === "running", `step ${i} stop`);
      assert.deepEqual(
        dock(messages, step.running, step.authority).map((r) => r.delegationId),
        step.dockIds,
        `step ${i} dock`,
      );
    }
  } finally {
    await server.close();
  }
});

test("a settled historical segment is not resurrected by its chain's running resume", async () => {
  const { server, timeline, dock } = await setup();
  try {
    const messages = [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1", status: "completed", description: "Original audit" }),
      assistant("a2", "Continuing."),
      task("t2", "call-2", { delegationId: "d2", resume: "d1", description: "Continue audit" }),
    ];
    const authority = new Set(["d2"]);
    const { cardFor } = timeline(messages, { turnLive: false, authority });
    assert.equal(cardFor("t1").outcome, "completed", "historical segment keeps its settlement");
    assert.equal(cardFor("t1").stopVisible, false);
    assert.equal(cardFor("t2").outcome, "running");
    assert.equal(cardFor("t2").stopVisible, true);
    // Dock keys the chain by its latest segment and does not list the
    // settled predecessor as a row.
    assert.deepEqual(dock(messages, false, authority).map((r) => r.delegationId), ["d2"]);
  } finally {
    await server.close();
  }
});

test("a terminal snapshot is not resurrected when the authority transiently still names its id", async () => {
  const { server, timeline } = await setup();
  try {
    const messages = [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1", status: "completed" }),
      lifecycleWait("w1", [
        { delegationId: "d1", agent: "explorer", status: "completed", startedAt: 1_000, completedAt: 6_000 },
      ]),
    ];
    const { cardFor } = timeline(messages, { turnLive: false, authority: new Set(["d1"]) });
    assert.equal(cardFor("t1").outcome, "completed");
    assert.equal(cardFor("t1").stopVisible, false);
    assert.equal(cardFor("t1").clockTicks, false);
  } finally {
    await server.close();
  }
});

test("provisional Task (no delegation id yet) is guarded from a known-empty authority", async () => {
  const { server, timeline, dock } = await setup();
  try {
    const messages = [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", {}),
    ];
    const authority = new Set();
    const { cardFor } = timeline(messages, { turnLive: true, authority });
    assert.equal(cardFor("t1").creating, true);
    assert.equal(cardFor("t1").outcome, "running");
    assert.equal(cardFor("t1").stopVisible, false, "creating has no stop handle");
    const rows = dock(messages, true, authority);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].creating, true);
    assert.equal(rows[0].delegationId, undefined);
  } finally {
    await server.close();
  }
});

test("a TaskWait snapshot keeps its own settled reading under a known authority", async () => {
  const { server, timeline } = await setup();
  try {
    const messages = [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1" }),
      lifecycleWait("w1", [
        { delegationId: "d1", agent: "explorer", status: "completed", startedAt: 1_000, completedAt: 6_000 },
      ]),
      assistant("a2", "Done."),
    ];
    for (const authority of [new Set(), new Set(["d1"]), undefined]) {
      const { cardFor } = timeline(messages, { turnLive: true, authority });
      assert.equal(cardFor("t1").outcome, "completed", `authority=${authority}`);
    }
  } finally {
    await server.close();
  }
});

test("wiring: pane-session authority threads ChatTranscript -> AssistantTurn collect and the nested tab", () => {
  const read = (rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");
  const chat = read("features/chat/transcript/ChatTranscript.tsx");
  assert.match(chat, /agentStatuses\[sessionId\]\?\.executingDelegationIds/);
  assert.match(chat, /executingAuthority=\{executingAuthority\}/);
  const turn = read("features/chat/transcript/AssistantTurn.tsx");
  assert.match(turn, /collectDelegationStatuses\(delegationItems, \{\s*turnLive:[^}]*executingDelegationIds: executingAuthority/);
  const tab = read("components/workpanel/SubagentTranscriptTab.tsx");
  assert.match(tab, /collectDelegationStatuses\(toolItems, \{ turnLive: isRunning, executingDelegationIds: executingAuthority \}\)/);
});

test("explicit terminal Task status outranks a transiently naming authority on card, Dock and tab header", async () => {
  const { server, topology, timeline, dock } = await setup();
  try {
    const messages = [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1", status: "completed" }),
      assistant("a2", "Working."),
    ];
    const authority = new Set(["d1"]);
    const { cardFor } = timeline(messages, { turnLive: true, authority });
    assert.equal(cardFor("t1").outcome, "completed", "card keeps explicit terminal");
    assert.equal(cardFor("t1").stopVisible, false);
    assert.deepEqual(dock(messages, true, authority), [], "Dock does not list a terminally completed id as running");
    // Tab header mirror (SubagentTranscriptTab): snapshot outcome from
    // collect without authority, resolved through the one central rule
    // with the explicit-terminal provenance for the active id.
    const items = messages.filter((m) => m.role === "tool").map((message) => ({ kind: "tool", message }));
    const snapshotStatuses = topology.collectDelegationStatuses(items, { turnLive: true });
    const snapshot = topology.subagentOutcome(messages.find((m) => m.id === "t1"), snapshotStatuses);
    const explicit = topology.collectExplicitTerminalOutcomes(items);
    const execView = await server.ssrLoadModule("/src/lib/subagent-execution-view.ts");
    const header = execView.resolveDelegationOutcome(snapshot, "d1", authority, explicit.get("d1"));
    assert.equal(header, "completed", "tab header keeps explicit terminal over named authority");
  } finally {
    await server.close();
  }
});

test("explicit aborted (Task payload and lifecycle-only) outranks named authority; reconstructed aborted does not", async () => {
  const { server, timeline, dock } = await setup();
  try {
    const authority = new Set(["d1"]);
    // Explicit aborted on the Task payload itself.
    const payloadAborted = [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1", status: "aborted" }),
      assistant("a2", "Working."),
    ];
    assert.equal(timeline(payloadAborted, { turnLive: true, authority }).cardFor("t1").outcome, "aborted");
    assert.deepEqual(dock(payloadAborted, true, authority), []);
    // Explicit aborted only from a lifecycle row; the Task payload still
    // reads running.
    const lifecycleAborted = [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1" }),
      lifecycleWait("w1", [
        { delegationId: "d1", agent: "explorer", status: "aborted", startedAt: 1_000, completedAt: 6_000 },
      ]),
      assistant("a2", "Working."),
    ];
    assert.equal(timeline(lifecycleAborted, { turnLive: true, authority }).cardFor("t1").outcome, "aborted");
    assert.deepEqual(dock(lifecycleAborted, true, authority), [], "lifecycle-only explicit aborted demotes the Dock row too");
    // Only a reconstructed aborted (idle turn, running payload, no
    // explicit terminal anywhere): a naming authority still runs it,
    // including while the parent answer is streaming.
    const streaming = [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1" }),
      assistant("a2", "Still streaming an answer."),
    ];
    assert.equal(timeline(streaming, { turnLive: false, authority }).cardFor("t1").outcome, "running");
    assert.deepEqual(
      dock(streaming, true, authority).map((r) => r.delegationId),
      ["d1"],
      "named running preserved when only inferred settled",
    );
  } finally {
    await server.close();
  }
});

test("a synthesized ancestor with an explicit terminal keeps it when the authority transiently names it", async () => {
  const { server, dock } = await setup();
  try {
    const messages = [
      user("u1"),
      assistant("a1", "Delegating coordination."),
      task("t1", "call-nexus", { delegationId: "d-nexus", agent: "nexus", description: "Coordinate the audit", status: "completed" }),
      assistant("a2", "Nexus delegated a leaf."),
      task("t2", "call-leaf", { delegationId: "d-leaf", agent: "explorer", description: "Scan the cache module", parentDelegationId: "d-nexus" }),
    ];
    const rows = dock(messages, true, new Set(["d-nexus", "d-leaf"]));
    const byId = new Map(rows.map((row) => [row.delegationId, row]));
    assert.equal(byId.get("d-leaf")?.kind, "active");
    assert.equal(byId.get("d-nexus")?.kind, "ancestor", "explicitly completed parent is an ancestor, not active");
    assert.equal(byId.get("d-nexus")?.outcome, "completed");
  } finally {
    await server.close();
  }
});

test("executingAuthorityDelta: per-id membership difference, unknown side undecidable", async () => {
  const { server } = await setup();
  try {
    const execView = await server.ssrLoadModule("/src/lib/subagent-execution-view.ts");
    assert.deepEqual([...execView.executingAuthorityDelta(new Set(["d1"]), new Set(["d1"]))], []);
    assert.deepEqual([...execView.executingAuthorityDelta(new Set(["d1"]), new Set(["d1", "d2"]))], ["d2"]);
    assert.deepEqual([...execView.executingAuthorityDelta(new Set(["d1", "d2"]), new Set(["d2"]))], ["d1"]);
    assert.deepEqual([...execView.executingAuthorityDelta(new Set(["d1"]), new Set())], ["d1"]);
    assert.deepEqual([...execView.executingAuthorityDelta(["d1"], ["d2"])].sort(), ["d1", "d2"]);
    assert.equal(execView.executingAuthorityDelta(undefined, new Set(["d1"])), undefined);
    assert.equal(execView.executingAuthorityDelta(new Set(["d1"]), undefined), undefined);
  } finally {
    await server.close();
  }
});

test("wiring: turn comparators narrow authority changes to affected dispatch ids", () => {
  const read = (rel) => readFileSync(new URL(`../src/${rel}`, import.meta.url), "utf8");
  const turn = read("features/chat/transcript/AssistantTurn.tsx");
  assert.match(turn, /executingAuthorityAffectsEntry\(previous\.executingAuthority, next\.executingAuthority, next\.entry\)/);
  assert.match(turn, /executingAuthorityDelta\(previous, next\)/);
});

test("lifecycle transition: appending an explicit aborted lifecycle row demotes the Dock row (no stale cache)", async () => {
  const { server, dock } = await setup();
  try {
    const authority = new Set(["d1"]);
    const before = [
      user("u1"),
      assistant("a1", "Delegating."),
      task("t1", "call-1", { delegationId: "d1" }),
      assistant("a2", "Working."),
    ];
    assert.deepEqual(dock(before, true, authority).map((r) => r.delegationId), ["d1"]);
    const after = [
      ...before,
      lifecycleWait("w1", [
        { delegationId: "d1", agent: "explorer", status: "aborted", startedAt: 1_000, completedAt: 6_000 },
      ]),
    ];
    assert.deepEqual(dock(after, true, authority), [], "new canonical index after the lifecycle row rebuilds explicit facts");
  } finally {
    await server.close();
  }
});

test("lifecycle facts reuse: same canonical index does not re-read lifecycle payloads on a second collect", async () => {
  const { server, dockModel } = await setup();
  try {
    let lifecycleReads = 0;
    const lifecycleRow = lifecycleWait("w1", [
      { delegationId: "d1", agent: "explorer", status: "aborted", startedAt: 1_000, completedAt: 6_000 },
    ]);
    const lifecycleResult = lifecycleRow.toolResult;
    Object.defineProperty(lifecycleRow, "toolResult", {
      enumerable: true,
      get() {
        lifecycleReads += 1;
        return lifecycleResult;
      },
    });
    const messages = [
      user("u1"),
      assistant("a1", "Delegating."),
      lifecycleRow,
      user("u2"),
      assistant("a2", "Delegating again."),
      task("t1", "call-1", { delegationId: "d1" }),
    ];
    const indexModule = await server.ssrLoadModule("/src/lib/subagent-index.ts");
    const { getTranscriptProjection } = await server.ssrLoadModule("/src/lib/transcript-projection.ts");
    const index = indexModule.subagentTranscriptIndex(messages);
    const projection = getTranscriptProjection(messages);
    const collect = () =>
      dockModel.collectDockSubagents({
        messages,
        history: projection.history,
        tail: projection.entries.at(-1),
        running: false,
        executingDelegationIds: new Set(["d1"]),
        index,
      });
    lifecycleReads = 0;
    const first = collect();
    const readsAfterFirst = lifecycleReads;
    assert.deepEqual(first, [], "explicit lifecycle aborted keeps the named id out of the Dock");
    assert.ok(readsAfterFirst > 0, "first collect derives lifecycle facts");
    const second = collect();
    assert.deepEqual(second, first);
    assert.equal(lifecycleReads, readsAfterFirst, "second collect on the same canonical index reuses cached lifecycle facts");
  } finally {
    await server.close();
  }
});
