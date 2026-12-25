import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  assistantTurnContent,
  assistantTurnUsage,
  buildTranscriptEntries,
  reuseTranscriptEntries,
  subagentRunsEqual,
} = await import("../src/lib/assistant-turns.ts");

function message(id, role, content, extra = {}) {
  return {
    id,
    role,
    content,
    createdAt: `2026-07-28T00:00:0${id.length}.000Z`,
    ...extra,
  };
}

test("groups assistant fragments and tools into one conversational turn", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Fix the issue"),
    message("intro", "assistant", "I will inspect the code."),
    message("read", "tool", "result", {
      toolName: "Read",
      toolCallId: "read",
    }),
    message("followup", "assistant", "The problem is in the renderer."),
    message("edit", "tool", "done", {
      toolName: "Edit",
      toolCallId: "edit",
    }),
    message("final", "assistant", "Fixed and verified."),
  ]);

  assert.equal(entries.length, 2);
  assert.equal(entries[0].kind, "message");
  assert.equal(entries[1].kind, "assistant-turn");
  assert.deepEqual(
    entries[1].parts.map((part) => part.kind),
    ["message", "activity", "message", "activity", "message"],
  );
  assert.equal(entries[1].anchorId, "intro");
  assert.equal(
    assistantTurnContent(entries[1]),
    "I will inspect the code.\n\nThe problem is in the renderer.\n\nFixed and verified.",
  );
});

test("keeps a recovered tool error inside one successful assistant turn", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Inspect the handlers"),
    message("read", "tool", "directory", {
      toolName: "Read",
      toolCallId: "read",
      toolStatus: "error",
      isError: true,
    }),
    message("recovery", "assistant", "I will list the directory instead."),
    message("glob", "tool", "router.go", {
      toolName: "Glob",
      toolCallId: "glob",
      toolStatus: "success",
    }),
    message("final", "assistant", "The handler is registered in router.go."),
  ]);

  assert.equal(entries.length, 2);
  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.deepEqual(
    turn.parts.map((part) => part.kind),
    ["activity", "message", "activity", "message"],
  );
  assert.equal(turn.parts[0].items[0].message.toolStatus, "error");
  assert.equal(turn.parts[0].items[0].message.isError, true);
  assert.equal(turn.parts[2].items[0].message.toolStatus, "success");
  assert.match(assistantTurnContent(turn), /registered in router\.go/);
});

test("starts a new assistant turn only after the next user message", () => {
  const { entries } = buildTranscriptEntries([
    message("user-1", "user", "First"),
    message("assistant-1", "assistant", "First response"),
    message("user-2", "user", "Second"),
    message("assistant-2", "assistant", "Second response"),
  ]);

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "assistant-turn", "message", "assistant-turn"],
  );
});

test("keeps thinking and tool-only activity in the assistant turn", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Inspect"),
    message("thinking", "assistant", "", { thinking: "Planning" }),
    message("tool", "tool", "result", {
      toolName: "Read",
      toolCallId: "tool",
    }),
    message("answer", "assistant", "Done"),
  ]);

  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.equal(turn.parts[0].kind, "activity");
  assert.deepEqual(
    turn.parts[0].items.map((item) => item.kind),
    ["thinking", "tool"],
  );
  assert.equal(turn.parts[0].endedAt, "2026-07-28T00:00:06.000Z");
});

test("aggregates provider usage across response fragments", () => {
  const usage = {
    inputTokens: 10,
    outputTokens: 4,
    cacheReadTokens: 2,
    totalTokens: 14,
  };
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Count"),
    message("first", "assistant", "One", { usage }),
    message("tool", "tool", "result", { toolCallId: "tool" }),
    message("second", "assistant", "Two", { usage }),
  ]);
  const turn = entries[1];

  assert.equal(turn.kind, "assistant-turn");
  assert.deepEqual(assistantTurnUsage(turn), {
    inputTokens: 20,
    outputTokens: 8,
    cacheReadTokens: 4,
    totalTokens: 28,
  });
});

test("nests delegate rows under the Task call that spawned them", () => {
  const { entries, visible } = buildTranscriptEntries([
    message("user", "user", "Audit the store"),
    message("task", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-1",
    }),
    message("delegate-think", "assistant", "", {
      thinking: "Looking for the reducer",
      parentToolCallId: "task-1",
      agentName: "code-reviewer",
    }),
    message("delegate-read", "tool", "file", {
      toolName: "Read",
      toolCallId: "read-1",
      parentToolCallId: "task-1",
      agentName: "code-reviewer",
    }),
    message("delegate-report", "assistant", "Two dead branches.", {
      parentToolCallId: "task-1",
      agentName: "code-reviewer",
    }),
    message("final", "assistant", "Removed both."),
  ]);

  // The delegate's rows are not transcript rows: the minimap and the turn
  // stream only ever see the parent's `Task` call.
  assert.deepEqual(
    visible.map((entry) => entry.id),
    ["user", "task", "final"],
  );
  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  const activity = turn.parts[0];
  assert.equal(activity.kind, "activity");
  assert.equal(activity.items.length, 1);
  assert.equal(activity.items[0].message.id, "task");
  assert.equal(activity.items[0].delegate.agentName, "code-reviewer");
  assert.deepEqual(
    activity.items[0].delegate.items.map((item) => item.kind),
    ["thinking", "tool", "answer"],
  );
});

test("parallel delegate nodes keep parent Task order when child rows interleave", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Fan out"),
    message("task-a", "tool", "first report", {
      toolName: "Task",
      toolCallId: "task-a",
    }),
    message("task-b", "tool", "second report", {
      toolName: "Task",
      toolCallId: "task-b",
    }),
    message("b-read", "tool", "b", {
      toolName: "Read",
      parentToolCallId: "task-b",
      agentName: "scout-b",
    }),
    message("a-read", "tool", "a", {
      toolName: "Read",
      parentToolCallId: "task-a",
      agentName: "scout-a",
    }),
    message("final", "assistant", "Both finished."),
  ]);

  const activity = entries[1].parts[0];
  assert.equal(activity.kind, "activity");
  assert.deepEqual(
    activity.items.map((item) => item.message.id),
    ["task-a", "task-b"],
  );
  assert.deepEqual(
    activity.items.map((item) => item.delegate.agentName),
    ["scout-a", "scout-b"],
  );
});

test("a delegate turn with both reasoning and text keeps both rows", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Delegate"),
    message("task", "tool", "report", { toolName: "Task", toolCallId: "t" }),
    message("both", "assistant", "Here is the report.", {
      thinking: "Summarizing",
      parentToolCallId: "t",
    }),
  ]);

  const delegate = entries[1].parts[0].items[0].delegate;
  assert.equal(delegate.agentName, undefined);
  assert.deepEqual(
    delegate.items.map((item) => item.kind),
    ["thinking", "answer"],
  );
});

test("a resumed delegation continues in the latest Task card (ADR 0279)", () => {
  const { entries, visible } = buildTranscriptEntries([
    message("user", "user", "Audit the store"),
    message("task-1", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-1",
      toolArgs: { agent: "explorer", task: "Explore the parser." },
      toolResult: { details: { delegationId: "del-1" } },
    }),
    message("delegate-1", "assistant", "Found the parser.", {
      parentToolCallId: "task-1",
      agentName: "explorer",
    }),
    message("task-2", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-2",
      toolArgs: { agent: "explorer", task: "Now cover the lexer.", resume: "del-1" },
      toolResult: { details: { delegationId: "del-2" } },
    }),
    message("delegate-2", "assistant", "Covered the lexer.", {
      parentToolCallId: "task-2",
      agentName: "explorer",
    }),
    message("final", "assistant", "Both halves are covered."),
  ]);

  // Each `Task` call still owns its own row in the parent's turn stream…
  assert.deepEqual(
    visible.map((entry) => entry.id),
    ["user", "task-1", "task-2", "final"],
  );
  const turn = entries[1];
  const activity = turn.parts[0];
  assert.equal(activity.kind, "activity");
  assert.equal(activity.items.length, 2);
  // …but the chain's rows all live on the latest card, in production order, so
  // a resumed run reads as one continuing conversation instead of a card that
  // starts from nothing.
  assert.equal(activity.items[0].delegate, undefined);
  assert.equal(activity.items[1].delegate.agentName, "explorer");
  assert.deepEqual(
    activity.items[1].delegate.items.map((item) => item.message.id),
    ["delegate-1", "delegate-2"],
  );
});

test("a resume link whose parent Task row is gone leaves the card intact", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Audit the store"),
    message("task-2", "tool", "report", {
      toolName: "Task",
      toolCallId: "task-2",
      toolArgs: { agent: "explorer", task: "More.", resume: "del-1" },
      toolResult: { details: { delegationId: "del-2" } },
    }),
    message("delegate-2", "assistant", "More.", {
      parentToolCallId: "task-2",
      agentName: "explorer",
    }),
  ]);

  const delegate = entries[1].parts[0].items[0].delegate;
  assert.deepEqual(
    delegate.items.map((item) => item.message.id),
    ["delegate-2"],
  );
});

function mark(id, throughMessageId, overrides = {}) {
  return {
    id,
    throughMessageId,
    generation: 1,
    summaryTokens: 900,
    summarized: true,
    ...overrides,
  };
}

test("a compaction row divides the transcript right after the message it covers", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("user-1", "user", "First"),
      message("assistant-1", "assistant", "First response"),
      message("user-2", "user", "Second"),
      message("assistant-2", "assistant", "Second response"),
    ],
    [mark("cp-1", "assistant-1")],
  );

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "assistant-turn", "compaction", "message", "assistant-turn"],
  );
  assert.equal(entries[2].mark.id, "cp-1");
});

test("a compaction row ends the assistant turn it lands inside", () => {
  // The runtime splices its checkpoint after the anchor entry, so a later
  // fragment of the same provider turn belongs to a new visual turn here too.
  const { entries } = buildTranscriptEntries(
    [
      message("user", "user", "Work"),
      message("before", "assistant", "Reading"),
      message("tool", "tool", "result", { toolName: "Read", toolCallId: "t" }),
      message("after", "assistant", "Done"),
    ],
    [mark("cp-1", "tool")],
  );

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "assistant-turn", "compaction", "assistant-turn"],
  );
  assert.equal(entries[3].id, "after");
});

test("every checkpoint gets its own row, and an orphaned one gets none", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("user-1", "user", "First"),
      message("user-2", "user", "Second"),
    ],
    [
      mark("cp-1", "user-1"),
      mark("cp-2", "user-2", { generation: 2, summarized: false }),
      // Its anchor was rewritten away, so this checkpoint has nowhere to sit.
      mark("cp-3", "gone"),
    ],
  );

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "compaction", "message", "compaction"],
  );
  assert.deepEqual(
    entries
      .filter((entry) => entry.kind === "compaction")
      .map((entry) => entry.mark.id),
    ["cp-1", "cp-2"],
  );
});

test("a mark anchored to a hidden system row sits after the nearest preceding visible row", () => {
  const taskFlowStats = {
    version: 1,
    sourceMessages: 8,
    projectedMessages: 6,
    preservedUsers: 3,
    preservedAssistants: 3,
    droppedThinking: 2,
    toolReceipts: 1,
    hostedSearchReceipts: 0,
    delegations: 1,
    skillCalls: 0,
    askToolCalls: 0,
    todoWrites: 0,
    droppedMessages: 1,
    truncatedReceipts: 0,
  };
  const { entries, visible } = buildTranscriptEntries(
    [
      message("a", "user", "Before the rebuild"),
      message("x-anchor", "system", "", { modelSystem: true }),
      message("b", "assistant", "", {
        error: { code: "PROVIDER_ERROR", message: "upstream failed" },
      }),
      message("c", "user", "After"),
    ],
    [
      mark("cp-rebuild", "x-anchor", {
        strategy: "task_flow",
        summarized: false,
        summaryTokens: 0,
        taskFlow: taskFlowStats,
      }),
    ],
  );

  // The anchor row is loaded but hidden, so it is not a visible row.
  assert.deepEqual(
    visible.map((entry) => entry.id),
    ["a", "b", "c"],
  );
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "compaction", "assistant-turn", "message"],
  );
  assert.equal(entries[1].mark.id, "cp-rebuild");
});

test("a mark whose anchor is not loaded at all is still dropped", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("a", "user", "Before"),
      message("b", "assistant", "After"),
    ],
    [mark("cp-absent", "not-loaded")],
  );

  assert.equal(
    entries.some((entry) => entry.kind === "compaction"),
    false,
  );
});

test("multiple marks falling back to one predecessor keep their order", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("a", "user", "Before"),
      message("x-anchor", "system", "", { modelSystem: true }),
      message("b", "user", "After"),
    ],
    [mark("cp-1", "x-anchor"), mark("cp-2", "x-anchor", { generation: 2 })],
  );

  assert.deepEqual(
    entries
      .filter((entry) => entry.kind === "compaction")
      .map((entry) => entry.mark.id),
    ["cp-1", "cp-2"],
  );
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "compaction", "compaction", "message"],
  );
});

test("a hidden anchor before every visible row leads the projection", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("x-anchor", "system", "", { modelSystem: true }),
      message("b", "user", "After"),
    ],
    [mark("cp-leading", "x-anchor")],
  );

  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["compaction", "message"],
  );
  assert.equal(entries[0].mark.id, "cp-leading");
});

test("coord mark leads page when anchor is off-page (all visible coords greater)", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("b", "user", "After", { canonicalCoord: 10 }),
      message("c", "user", "Later", { canonicalCoord: 11 }),
    ],
    [{ id: "cp-off", throughMessageId: "gone", generation: 1, summaryTokens: 1, summarized: true, throughCoord: 3 }],
  );
  assert.deepEqual(entries.map((e) => e.kind), ["compaction", "message", "message"]);
  assert.equal(entries[0].mark.id, "cp-off");
});

test("coord mark after preceding visible by coord when anchor invisible/not loaded", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("a", "user", "Before", { canonicalCoord: 1 }),
      message("b", "user", "Same", { canonicalCoord: 5 }),
      message("c", "user", "After", { canonicalCoord: 9 }),
    ],
    [{ id: "cp-mid", throughMessageId: "gone", generation: 1, summaryTokens: 1, summarized: true, throughCoord: 5 }],
  );
  // throughCoord 5 == b's coord, so the divider sits after b, before c.
  assert.deepEqual(entries.map((e) => e.kind), ["message", "message", "compaction", "message"]);
  assert.equal(entries[2].mark.id, "cp-mid");
});

test("coord placement wins over a visible anchor elsewhere", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("a", "user", "A", { canonicalCoord: 1 }),
      message("b", "user", "B", { canonicalCoord: 5 }),
      message("c", "user", "C", { canonicalCoord: 9 }),
    ],
    [{ id: "cp-coord", throughMessageId: "c", generation: 1, summaryTokens: 1, summarized: true, throughCoord: 1 }],
  );
  assert.deepEqual(entries.map((e) => e.kind), ["message", "compaction", "message", "message"]);
  assert.equal(entries[1].mark.id, "cp-coord");
});

test("logical tuple placement wins over the physical through position", () => {
  // The physical filing boundary is row c; the logical (frozen) cut is row a.
  // The divider belongs after a, where the projection actually stopped.
  const row = (id, coord) =>
    message(id, "user", id, {
      canonicalCoord: coord,
      canonicalPosition: { anchor: coord, local: 0 },
    });
  const { entries } = buildTranscriptEntries(
    [row("a", 1), row("b", 5), row("c", 9), row("d", 13)],
    [{
      id: "cp-logical",
      throughMessageId: "c",
      generation: 1,
      summaryTokens: 1,
      summarized: true,
      throughCoord: 9,
      throughPosition: { anchor: 9, local: 0 },
      logicalThroughMessageId: "a",
      logicalThroughCoord: 1,
      logicalThroughPosition: { anchor: 1, local: 0 },
    }],
  );
  assert.deepEqual(entries.map((e) => e.kind), ["message", "compaction", "message", "message", "message"]);
  assert.equal(entries[1].mark.id, "cp-logical");
});

test("logical scalar placement wins when no visible row carries a tuple", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("a", "user", "A", { canonicalCoord: 1 }),
      message("b", "user", "B", { canonicalCoord: 5 }),
      message("c", "user", "C", { canonicalCoord: 9 }),
    ],
    [{
      id: "cp-logical-scalar",
      throughMessageId: "c",
      generation: 1,
      summaryTokens: 1,
      summarized: true,
      throughCoord: 9,
      logicalThroughMessageId: "a",
      logicalThroughCoord: 5,
    }],
  );
  // The logical coord 5 is row b's, so the divider sits after b.
  assert.deepEqual(entries.map((e) => e.kind), ["message", "message", "compaction", "message"]);
  assert.equal(entries[2].mark.id, "cp-logical-scalar");
});

test("logical tuple before every visible row on a paged read leads the projection", () => {
  const row = (id, coord) =>
    message(id, "user", id, {
      canonicalCoord: coord,
      canonicalPosition: { anchor: coord, local: 0 },
    });
  const { entries } = buildTranscriptEntries(
    [row("b", 10), row("c", 11)],
    [{
      id: "cp-logical-offpage",
      throughMessageId: "c",
      generation: 1,
      summaryTokens: 1,
      summarized: true,
      throughCoord: 11,
      throughPosition: { anchor: 11, local: 0 },
      logicalThroughMessageId: "gone",
      logicalThroughCoord: 3,
      logicalThroughPosition: { anchor: 3, local: 0 },
    }],
  );
  assert.deepEqual(entries.map((e) => e.kind), ["compaction", "message", "message"]);
  assert.equal(entries[0].mark.id, "cp-logical-offpage");
});

test("entry reuse notices a changed logical anchor", () => {
  const rows = [
    message("a", "user", "A", { canonicalCoord: 1 }),
    message("b", "user", "B", { canonicalCoord: 5 }),
  ];
  const markFor = (logicalThroughMessageId) => ({
    id: "cp-reuse",
    throughMessageId: "b",
    generation: 1,
    summaryTokens: 1,
    summarized: true,
    throughCoord: 5,
    logicalThroughMessageId,
    logicalThroughCoord: 1,
  });
  const first = buildTranscriptEntries(rows, [markFor("a")]).entries;
  const same = buildTranscriptEntries(rows, [markFor("a")]).entries;
  assert.equal(reuseTranscriptEntries(first, same)[1], first[1]);
  const moved = buildTranscriptEntries(rows, [markFor("a2")]).entries;
  const shared = reuseTranscriptEntries(first, moved);
  assert.notEqual(shared[1], first[1]);
  assert.equal(shared[1].mark.logicalThroughMessageId, "a2");
});

test("coord mark with no defined visible coords falls through to legacy anchor", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("a", "user", "Before"),
      message("x-anchor", "system", "", { modelSystem: true }),
      message("b", "user", "After"),
    ],
    [{ id: "cp-fallback", throughMessageId: "x-anchor", generation: 1, summaryTokens: 1, summarized: true, throughCoord: 99 }],
  );
  assert.deepEqual(entries.map((e) => e.kind), ["message", "compaction", "message"]);
  assert.equal(entries[1].mark.id, "cp-fallback");
});

test("multiple coord marks on one predecessor keep their order", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("a", "user", "A", { canonicalCoord: 1 }),
      message("b", "user", "B", { canonicalCoord: 9 }),
    ],
    [
      { id: "cp-1", throughMessageId: "gone", generation: 1, summaryTokens: 1, summarized: true, throughCoord: 1 },
      { id: "cp-2", throughMessageId: "gone", generation: 2, summaryTokens: 1, summarized: true, throughCoord: 1 },
    ],
  );
  assert.deepEqual(
    entries.filter((e) => e.kind === "compaction").map((e) => e.mark.id),
    ["cp-1", "cp-2"],
  );
  assert.deepEqual(entries.map((e) => e.kind), ["message", "compaction", "compaction", "message"]);
});
test("legacy rebuild mark follows the last legacy row, not the stamped suffix", () => {
  const { entries } = buildTranscriptEntries(
    [
      message("legacy-1", "user", "Old one", { canonicalCoord: 1 }),
      message("legacy-2", "user", "Old two", { canonicalCoord: 2 }),
      message("legacy-3", "assistant", "Old three", { canonicalCoord: 3 }),
      message("prompt", "user", "New prompt", { canonicalCoord: 4, announceOrder: 1 }),
      message("reply", "assistant", "New reply", { canonicalCoord: 5, announceOrder: 2 }),
    ],
    [
      {
        id: "cp-rebuild",
        throughMessageId: "legacy-3",
        generation: 1,
        summaryTokens: 1,
        summarized: true,
        throughCoord: 3,
      },
    ],
  );
  const kinds = entries.map((e) => e.kind);
  const markAt = kinds.indexOf("compaction");
  assert.equal(entries[markAt].mark.id, "cp-rebuild");
  const entryId = (e) => e.message?.id ?? e.id;
  const before = entries.slice(0, markAt).map(entryId);
  const after = entries.slice(markAt + 1).map(entryId);
  assert.deepEqual(before, ["legacy-1", "legacy-2", "legacy-3"]);
  assert.deepEqual(after, ["prompt", "reply"]);
});

test("delegate runs compare by rows so memoized groups still update", () => {
  const rowA = message("a", "tool", "one", { toolCallId: "a" });
  const rowB = message("b", "tool", "two", { toolCallId: "b" });
  const run = (items, agentName) => ({
    ...(agentName ? { agentName } : {}),
    items,
  });

  assert.equal(subagentRunsEqual(undefined, undefined), true);
  assert.equal(subagentRunsEqual(run([]), undefined), false);
  // Rebuilt on every render, so identity never matches: the rows must.
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "tool", message: rowA }], "reviewer"),
      run([{ kind: "tool", message: rowA }], "reviewer"),
    ),
    true,
  );
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "tool", message: rowA }]),
      run([{ kind: "tool", message: rowB }]),
    ),
    false,
  );
  // A streamed row grew: same length, same message, different kind.
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "thinking", message: rowA }]),
      run([{ kind: "answer", message: rowA }]),
    ),
    false,
  );
  assert.equal(
    subagentRunsEqual(
      run([{ kind: "tool", message: rowA }], "reviewer"),
      run([{ kind: "tool", message: rowA }], "planner"),
    ),
    false,
  );
});

test("parent tools after a Task fan-out stay out of the delegation card (D319)", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Investigate"),
    message("think-before", "assistant", "", { thinking: "I will delegate." }),
    message("task-a", "tool", "running", {
      toolName: "Task",
      toolCallId: "task-a",
    }),
    message("task-b", "tool", "running", {
      toolName: "Task",
      toolCallId: "task-b",
    }),
    message("think-after", "assistant", "", {
      thinking: "I will keep working in parallel.",
    }),
    message("read", "tool", "file", {
      toolName: "Read",
      toolCallId: "read",
    }),
    message("wait", "tool", "done", {
      toolName: "TaskWait",
      toolCallId: "wait",
    }),
  ]);

  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.deepEqual(
    turn.parts.map((part) => [
      part.kind,
      part.items.map((item) => item.message.id),
    ]),
    [
      ["activity", ["think-before"]],
      ["activity", ["task-a", "task-b"]],
      ["activity", ["think-after", "read", "wait"]],
    ],
  );
});

test("reuses unchanged activity parts when only the tail thinking token changes", () => {
  const history = [
    message("user", "user", "Work through the files"),
  ];
  for (let index = 0; index < 40; index += 1) {
    history.push(
      message(`read-${index}`, "tool", "ok", {
        toolName: "Read",
        toolCallId: `read-${index}`,
      }),
    );
  }
  history.push(message("mid", "assistant", "Continuing."));
  const thinking = message("think-live", "assistant", "", {
    thinking: "Looking at step 1",
    status: "streaming",
  });
  const first = buildTranscriptEntries([...history, thinking]);
  const nextThinking = {
    ...thinking,
    thinking: "Looking at step 1 and 2",
  };
  const rebuilt = buildTranscriptEntries([...history, nextThinking]);
  const shared = reuseTranscriptEntries(first.entries, rebuilt.entries);
  const firstTurn = first.entries[1];
  const sharedTurn = shared[1];
  assert.equal(firstTurn.kind, "assistant-turn");
  assert.equal(sharedTurn.kind, "assistant-turn");
  const firstTools = firstTurn.parts[0];
  const sharedTools = sharedTurn.parts[0];
  assert.equal(firstTools.kind, "activity");
  assert.equal(sharedTools.kind, "activity");
  assert.equal(sharedTools, firstTools);
  assert.equal(sharedTools.items[0], firstTools.items[0]);
  assert.equal(sharedTools.items[39], firstTools.items[39]);
  const firstMid = firstTurn.parts[1];
  const sharedMid = sharedTurn.parts[1];
  assert.equal(firstMid.kind, "message");
  assert.equal(sharedMid, firstMid);
  const firstThink = firstTurn.parts[2];
  const sharedThink = sharedTurn.parts[2];
  assert.equal(firstThink.kind, "activity");
  assert.equal(sharedThink.kind, "activity");
  assert.notEqual(sharedThink, firstThink);
  assert.equal(sharedThink.items[0].message, nextThinking);
});

/* A thought that follows the last tool result is the reasoning the answer was
 * written from. It belongs beside the prose, not inside the operation group it
 * followed, so the group keeps reading as the work and the thought reads as the
 * reply's own preamble. It is one row either way — never a second copy. */
test("a thought after the last tool result leaves the operation segment", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Why is the render slow?"),
    message("think-a", "assistant", "", { thinking: "The transcript is heavy." }),
    message("read", "tool", "ok", { toolName: "Read", toolCallId: "read" }),
    message("think-b", "assistant", "", { thinking: "Two rules reconfigure it." }),
    message("final", "assistant", "Two rules re-measure the row."),
  ]);
  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.deepEqual(turn.parts.map((part) => part.kind), [
    "activity",
    "activity",
    "message",
  ]);
  const [work, thought, answer] = turn.parts;
  assert.deepEqual(
    work.items.map((item) => item.kind),
    ["thinking", "tool"],
  );
  assert.equal(work.items[0].message.id, "think-a");
  assert.deepEqual(thought.items.map((item) => item.message.id), ["think-b"]);
  assert.equal(answer.message.id, "final");
  // One row for the thought, in transcript order, not a copy in the segment above.
  const ids = turn.parts.flatMap((part) =>
    part.kind === "activity" ? part.items.map((item) => item.message.id) : [],
  );
  assert.deepEqual(ids, ["think-a", "read", "think-b"]);
  assert.equal(ids.filter((id) => id === "think-b").length, 1);
});

test("a thought before the next tool stays in that tool's segment", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Inspect"),
    message("think-a", "assistant", "", { thinking: "Start with the row." }),
    message("read", "tool", "ok", { toolName: "Read", toolCallId: "read" }),
    message("think-b", "assistant", "", { thinking: "Now the stylesheet." }),
    message("grep", "tool", "ok", { toolName: "Grep", toolCallId: "grep" }),
    message("think-c", "assistant", "", { thinking: "Both agree." }),
    message("final", "assistant", "Both agree: the row re-measures."),
  ]);
  const turn = entries[1];
  assert.deepEqual(turn.parts.map((part) => part.kind), [
    "activity",
    "activity",
    "message",
  ]);
  assert.deepEqual(
    turn.parts[0].items.map((item) => item.message.id),
    ["think-a", "read", "think-b", "grep"],
  );
  assert.deepEqual(
    turn.parts[1].items.map((item) => item.message.id),
    ["think-c"],
  );
});

test("a thought-only turn keeps one segment and no empty sibling", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Think it over"),
    message("think-a", "assistant", "", { thinking: "One" }),
    message("think-b", "assistant", "", { thinking: "Two" }),
    message("user-2", "user", "Thanks"),
  ]);
  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.deepEqual(turn.parts.map((part) => part.kind), ["activity"]);
  assert.deepEqual(
    turn.parts[0].items.map((item) => item.message.id),
    ["think-a", "think-b"],
  );
});

test("a turn that ends on a tool keeps its thought where chronology put it", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Run it"),
    message("read", "tool", "ok", { toolName: "Read", toolCallId: "read" }),
    message("think-a", "assistant", "", { thinking: "Run the suite." }),
    message("bash", "tool", "ok", { toolName: "Bash", toolCallId: "bash" }),
  ]);
  const turn = entries[1];
  assert.equal(turn.kind, "assistant-turn");
  assert.deepEqual(turn.parts.map((part) => part.kind), ["activity"]);
  assert.deepEqual(
    turn.parts[0].items.map((item) => item.message.id),
    ["read", "think-a", "bash"],
  );
});

test("every tool-result round keeps its own thought ahead of its prose", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Fix it"),
    message("think-1", "assistant", "", { thinking: "Read the row." }),
    message("read-1", "tool", "ok", { toolName: "Read", toolCallId: "read-1" }),
    message("think-2", "assistant", "", { thinking: "Edit the rule." }),
    message("edit-1", "tool", "ok", { toolName: "Edit", toolCallId: "edit-1" }),
    message("progress", "assistant", "The rule was doubling the work."),
    message("think-3", "assistant", "", { thinking: "Verify the fix." }),
    message("bash-1", "tool", "ok", { toolName: "Bash", toolCallId: "bash-1" }),
    message("think-4", "assistant", "", { thinking: "The suite is green." }),
    message("final", "assistant", "The suite is green."),
  ]);
  const turn = entries[1];
  assert.deepEqual(turn.parts.map((part) => part.kind), [
    "activity",
    "message",
    "activity",
    "activity",
    "message",
  ]);
  assert.deepEqual(
    turn.parts[0].items.map((item) => item.message.id),
    ["think-1", "read-1", "think-2", "edit-1"],
  );
  assert.equal(turn.parts[1].message.id, "progress");
  assert.deepEqual(
    turn.parts[2].items.map((item) => item.message.id),
    ["think-3", "bash-1"],
  );
  assert.deepEqual(
    turn.parts[3].items.map((item) => item.message.id),
    ["think-4"],
  );
  assert.equal(turn.parts[4].message.id, "final");
  // The turn's own text and tools are unchanged by the regrouping.
  assert.equal(
    assistantTurnContent(turn),
    "The rule was doubling the work.\n\nThe suite is green.",
  );
});

test("a failed turn keeps its thought beside the error it produced", () => {
  const { entries } = buildTranscriptEntries([
    message("user", "user", "Try it"),
    message("read", "tool", "ok", { toolName: "Read", toolCallId: "read" }),
    message("think-a", "assistant", "", {
      thinking: "The provider will reject this.",
      error: { code: "PROVIDER_ERROR", message: "upstream failed" },
    }),
  ]);
  const turn = entries[1];
  assert.deepEqual(turn.parts.map((part) => part.kind), ["activity", "message"]);
  assert.deepEqual(
    turn.parts[0].items.map((item) => item.message.id),
    ["read", "think-a"],
  );
  assert.equal(turn.parts[1].message.id, "think-a");
});

test("the split survives the streaming hand-off without duplicating a row", () => {
  const history = [
    message("user", "user", "Why?"),
    message("read", "tool", "ok", { toolName: "Read", toolCallId: "read" }),
    message("think-live", "assistant", "", {
      thinking: "Because the row re-measures.",
      status: "streaming",
    }),
  ];
  const streaming = buildTranscriptEntries(history).entries[1];
  assert.deepEqual(streaming.parts.map((part) => part.kind), ["activity"]);
  const answered = buildTranscriptEntries([
    ...history,
    message("answer", "assistant", "Because the row re-measures.", {
      status: "streaming",
    }),
  ]).entries[1];
  assert.deepEqual(answered.parts.map((part) => part.kind), [
    "activity",
    "activity",
    "message",
  ]);
  assert.deepEqual(
    answered.parts[1].items.map((item) => item.message.id),
    ["think-live"],
  );
  assert.equal(answered.parts[2].message.id, "answer");
  const shared = reuseTranscriptEntries(
    buildTranscriptEntries(history).entries,
    buildTranscriptEntries([
      ...history.slice(0, 2),
      { ...history[2], thinking: "Because the row still re-measures." },
      message("answer", "assistant", "Because the row re-measures.", {
        status: "streaming",
      }),
    ]).entries,
  );
  const turn = shared[1];
  assert.equal(turn.kind, "assistant-turn");
  const thoughtRows = turn.parts.flatMap((part) =>
    part.kind === "activity"
      ? part.items.filter((item) => item.message.id === "think-live")
      : [],
  );
  assert.equal(thoughtRows.length, 1);
});
