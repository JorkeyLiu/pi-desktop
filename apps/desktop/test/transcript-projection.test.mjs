import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const { getTranscriptProjection } = await import("../src/lib/transcript-projection.ts");
const { upsertLiveSessionMessage } = await import("../src/lib/session-transcript.ts");
const { latestTurnContextInspector } = await import("../src/lib/latest-turn-context.ts");
const { buildConversationMinimapMarkers } = await import("../src/lib/conversation-minimap.ts");

const usage = { inputTokens: 20, outputTokens: 5, totalTokens: 25 };
const message = (id, role, content, extra = {}) => ({
  id, role, content, createdAt: "2026-09-30T00:00:00.000Z", ...extra,
});

test("model system records remain hidden after loading and live projection updates", () => {
  const state = message("state", "system", "", { modelSystem: {
    version: 1, beforeMessageId: "user", messageJson: JSON.stringify({ role: "system", content: "Instructions", timestamp: 1 }),
  } });
  const user = message("user", "user", "Hello");
  const notice = message("notice", "system", "Visible notice");
  let rows = [state, user, notice];
  assert.deepEqual(seqArray(assertProjection(rows).visible).map((row) => row.id), ["user", "notice"]);
  rows = upsertLiveSessionMessage(rows, message("answer", "assistant", "Hello back"));
  assert.deepEqual(seqArray(assertProjection(rows).visible).map((row) => row.id), ["user", "notice", "answer"]);
  assert.equal(rows[0], state);
});

// Materialization seam: projection sequences are explicit snapshot roots,
// so array-shaped assertions materialize here, at the test boundary only.
const seqArray = (sequence) => (Array.isArray(sequence) ? sequence : sequence.toArray());

function assertProjection(messages, compactions) {
  const actual = getTranscriptProjection(messages, compactions);
  const expected = buildTranscriptEntries(messages, compactions);
  assert.deepEqual(seqArray(actual.entries), expected.entries);
  assert.deepEqual(seqArray(actual.visible), expected.visible);
  assert.deepEqual(seqArray(actual.history), seqArray(expected.entries).slice(0, -1));
  return actual;
}

test("appending tool calls does not reread completed parent or delegate text", () => {
  let reads = 0;
  let messages = [message("user", "user", "Continue"), message("task", "tool", "running", {
    toolName: "Task", toolCallId: "call", toolArgs: {},
  })];
  for (let index = 0; index < 1_000; index++) {
    const row = message(`old-${index}`, "assistant", "", index % 2
      ? { parentToolCallId: "call", agentName: "worker" } : {});
    Object.defineProperty(row, "content", {
      enumerable: true,
      get() { reads++; return " Completed response. ".repeat(36); },
    });
    messages.push(row);
  }
  const before = getTranscriptProjection(messages);
  reads = 0;
  for (let index = 0; index < 3; index++) {
    messages = upsertLiveSessionMessage(messages, message(`new-tool-${index}`, "tool", "", {
      toolName: "Read", toolCallId: `new-tool-${index}`, toolStatus: "running",
    }));
    getTranscriptProjection(messages);
  }
  assert.equal(reads, 0, "structural appends must reuse immutable content facts");
  assert.equal(seqArray(before.entries)[1].parts.at(-1).kind, "message", "old snapshots stay unchanged");
  assertProjection(messages);
  // A same-id replacement is a new immutable snapshot and must invalidate text.
  messages = upsertLiveSessionMessage(messages, message("old-0", "assistant", "  ", { thinking: "Still thinking" }));
  const updated = assertProjection(messages);
  assert.equal(seqArray(updated.entries)[1].anchorId, "old-2");
  assert.equal(seqArray(updated.entries)[1].parts[1].items[0].message.thinking, "Still thinking");
});

for (const count of [100, 1_000, 10_784]) {
  test(`${count} loaded messages: one tail delta does not read historical content`, () => {
    let reads = 0;
    let messages = Array.from({ length: count - 1 }, (_, index) => {
      const row = message(`m-${index}`, index % 2 ? "assistant" : "user", "", index % 2 ? { usage } : {});
      Object.defineProperty(row, "content", {
        enumerable: true,
        get() { reads++; return "Synthetic historical content. ".repeat(36); },
      });
      return row;
    });
    messages.push(message("tail", "assistant", "Live", { status: "streaming" }));
    const before = getTranscriptProjection(messages);
    const inspector = latestTurnContextInspector(messages, {}, []);
    buildConversationMinimapMarkers(before.visible);
    messages = upsertLiveSessionMessage(messages, { ...messages.at(-1), content: "Live delta" });
    reads = 0;
    const after = getTranscriptProjection(messages);
    const nextInspector = latestTurnContextInspector(messages, {}, []);
    buildConversationMinimapMarkers(after.visible);
    assert.equal(reads, 0, "completed content must stay out of the update path");
    assert.equal(after.history, before.history);
    assert.equal(nextInspector, inspector, "unchanged context statistics retain their identity");
    assertProjection(messages);
  });
}

test("the first tool output does not rebuild unrelated completed history", () => {
  let reads = 0;
  let messages = Array.from({ length: 1_000 }, (_, index) => {
    const row = message(`m-${index}`, index % 2 ? "assistant" : "user", "");
    Object.defineProperty(row, "content", {
      enumerable: true, get() { reads++; return "Completed content"; },
    });
    return row;
  });
  messages.push(message("tool", "tool", "", { toolName: "Bash", toolCallId: "tool", toolStatus: "running" }));
  const before = getTranscriptProjection(messages);
  messages = upsertLiveSessionMessage(messages, { ...messages.at(-1), content: "First output", toolResult: "First output" });
  reads = 0;
  const after = getTranscriptProjection(messages);
  assert.equal(reads, 0);
  assert.equal(after.history, before.history);
  assertProjection(messages);
});

test("one giant turn preserves completed activity parts and old snapshots", () => {
  let messages = [message("user", "user", "Work")];
  for (let index = 0; index < 300; index++) {
    messages.push(message(`tool-${index}`, "tool", "result", { toolName: "Read", toolCallId: `tool-${index}` }));
    messages.push(message(`answer-${index}`, "assistant", `Answer ${index}`, { usage }));
  }
  messages.push(message("tail", "assistant", "Live", { thinking: "Plan", status: "streaming" }));
  const before = assertProjection(messages);
  const oldSource = messages;
  messages = upsertLiveSessionMessage(messages, { ...messages.at(-1), thinking: "Plan more", content: "Live more" });
  const after = assertProjection(messages);
  assert.equal(seqArray(after.entries)[1].parts[0], seqArray(before.entries)[1].parts[0]);
  assert.equal(seqArray(before.entries)[1].parts.at(-1).message.content, "Live");
  assert.equal(seqArray(after.entries)[1].parts.at(-1).message.content, "Live more");
  assert.equal(getTranscriptProjection(oldSource), before);
});

test("skipped generations and old deferred reads preserve every changed row", () => {
  let messages = [message("u", "user", "Work"), ...Array.from({ length: 160 }, (_, index) => message(`a-${index}`, "assistant", `Answer ${index}`))];
  const original = messages;
  const first = assertProjection(messages);
  const middle = upsertLiveSessionMessage(messages, { ...messages[3], content: "Changed early" });
  messages = upsertLiveSessionMessage(middle, { ...middle[130], content: "Changed later" });
  const newest = assertProjection(messages);
  assertProjection(middle);
  assert.equal(getTranscriptProjection(original), first);
  assert.equal(getTranscriptProjection(messages), newest);
  messages = upsertLiveSessionMessage(messages, { ...messages.at(-1), content: "Tail" });
  assertProjection(messages);
});

test("interleaved delegate text patches every answer/thinking slot, not a guessed tail", () => {
  let messages = [
    message("u", "user", "Run delegates"),
    message("task", "tool", "running", { toolName: "Task", toolCallId: "call", toolArgs: {}, toolResult: {} }),
    message("child", "assistant", "Child answer", { parentToolCallId: "call", agentName: "worker", thinking: "Child reasoning" }),
    message("parent", "assistant", "Parent answer"),
  ];
  const before = assertProjection(messages);
  messages = upsertLiveSessionMessage(messages, { ...messages[2], content: "Child answer updated", thinking: "Child reasoning updated" });
  const after = assertProjection(messages);
  const items = seqArray(after.entries)[1].parts[0].items[0].delegate.items;
  assert.equal(items[0].message, messages[2]);
  assert.equal(items[1].message, messages[2]);
  assert.equal(seqArray(after.entries)[1].parts[1], seqArray(before.entries)[1].parts[1]);
  assert.equal(seqArray(before.entries)[1].parts[0].items[0].delegate.items[1].message.content, "Child answer");
});

test("structural visibility, compaction, resume, rewrite and duplicate inputs match full grouping", () => {
  let messages = [message("u", "user", "Work"), message("a", "assistant", "", { thinking: "Reason" })];
  const compactions = [{ id: "compact", throughMessageId: "a", generation: 1, summaryTokens: 10, summarized: true }];
  assertProjection(messages);
  for (const change of [
    { content: "First text" }, { thinking: "" }, { content: "  " },
    { error: { code: "FAILED", message: "Failed" } }, { content: "Recovered", error: undefined },
  ]) {
    messages = upsertLiveSessionMessage(messages, { ...messages[1], ...change });
    assertProjection(messages);
    assertProjection(messages, compactions);
  }
  messages = upsertLiveSessionMessage(messages, message("task-1", "tool", "done", {
    toolName: "Task", toolCallId: "call-1", toolResult: { details: { delegationId: "delegate" } },
  }));
  messages = upsertLiveSessionMessage(messages, message("child", "assistant", "Report", { parentToolCallId: "call-1" }));
  assertProjection(messages);
  messages = upsertLiveSessionMessage(messages, message("task-2", "tool", "done", {
    toolName: "Task", toolCallId: "call-2", toolArgs: { resume: "delegate" },
  }));
  assertProjection(messages);
  messages = upsertLiveSessionMessage(messages, { ...messages.at(-1), toolArgs: {} });
  assertProjection(messages);
  assertProjection([message("older", "user", "Older"), ...messages]);
  assertProjection(messages.slice(2));
  assertProjection([...messages, { ...messages[1], content: "Duplicate" }]);
});

test("deterministic replacement sequences match grouping after each update", () => {
  let messages = [message("u", "user", "Work")];
  for (let index = 0; index < 80; index++) {
    messages.push(message(`a-${index}`, "assistant", `Text ${index}`, { thinking: index % 2 ? "Reason" : "", usage }));
    messages.push(message(`tool-${index}`, "tool", "Result", { toolName: "Read", toolCallId: `tool-${index}` }));
  }
  assertProjection(messages);
  for (let step = 0; step < 100; step++) {
    const index = 1 + ((step * 37) % (messages.length - 1));
    messages = upsertLiveSessionMessage(messages, {
      ...messages[index], content: `Replacement ${step}`,
      ...(step % 11 === 0 ? { thinking: "New reasoning" } : {}),
    });
    assertProjection(messages);
  }
});

test("a saturated minimap preview ignores later huge fragments but keeps user boundaries", () => {
  let reads = 0;
  const later = message("later", "assistant", "");
  Object.defineProperty(later, "content", { get() { reads++; return "x".repeat(100_000); } });
  const markers = buildConversationMinimapMarkers([
    message("u", "user", "Question"), message("first", "assistant", "a".repeat(280)),
    later, message("system", "system", "Boundary"), message("after-system", "assistant", "Same marker"),
    message("u2", "user", "Next"), message("a2", "assistant", "Second answer"),
  ]);
  assert.equal(reads, 0);
  assert.deepEqual(markers.map(({ id }) => id), ["u", "first", "u2", "a2"]);
});

test("in-order tail appends do not reread historical message ids", () => {
  let reads = 0;
  const kinds = ["user", "assistant", "tool", "assistant", "assistant"];
  let messages = Array.from({ length: 2_000 }, (_, index) => {
    const kind = index % 5;
    const role = kinds[kind];
    const text =
      kind === 3 ? "" :
      kind === 0 ? `User prompt ${index}.` :
      kind === 2 ? `Tool result ${index}.` :
      `Synthetic historical content ${index}.`;
    const row = message(`m-${index}`, role, text, {
      ...(role === "assistant" && kind !== 3 ? { usage } : {}),
      ...(role === "assistant" ? { thinking: `Reasoning ${index}.` } : {}),
      ...(role === "tool" ? { toolName: "Read", toolCallId: `call-${index}` } : {}),
    });
    Object.defineProperty(row, "id", {
      enumerable: true,
      get() { reads++; return `m-${index}`; },
    });
    return row;
  });
  const before = getTranscriptProjection(messages);
  const beforeTurnParts = before.entries.at(-1).parts.length;
  reads = 0;
  messages = upsertLiveSessionMessage(messages, message("live-1", "assistant", "Live answer", { thinking: "Live plan", status: "streaming" }));
  const afterAnswer = getTranscriptProjection(messages);
  messages = upsertLiveSessionMessage(messages, message("live-tool", "tool", "", { toolName: "Bash", toolCallId: "live-call", toolStatus: "running" }));
  getTranscriptProjection(messages);
  messages = upsertLiveSessionMessage(messages, message("live-user", "user", "Steering"));
  const afterUser = getTranscriptProjection(messages);
  assert.ok(reads < 50, `tail appends read ${reads} historical ids, expected only the seeded tail turn`);
  // Every entry before the seeded last turn keeps its identity, and the
  // previously published snapshot is not mutated by the append.
  assert.ok(seqArray(before.entries).slice(0, -1).every((entry, index) => seqArray(afterAnswer.entries)[index] === entry));
  assert.equal(before.entries.at(-1).parts.length, beforeTurnParts);
  assert.ok(seqArray(afterUser.entries).slice(0, -2).every((entry, index) => seqArray(afterAnswer.entries)[index] === entry));
  assertProjection(messages);
});

test("tail appends match full grouping across tricky transitions without mutating snapshots", () => {
  let messages = [
    message("u1", "user", "Work"),
    message("a1", "assistant", "Narration", { thinking: "Plan" }),
    message("t1", "tool", "result", { toolName: "Read", toolCallId: "c1" }),
    message("a2", "assistant", "", { thinking: "More plan" }),
  ];
  assertProjection(messages);
  const steps = [
    // Content after trailing thinking: the thought splits off as preamble.
    message("a3", "assistant", "Answer", { thinking: "Wrap up" }),
    // Thinking-only append stays an activity item in the same turn.
    message("a4", "assistant", "", { thinking: "Next thought" }),
    // A tool right after thinking joins the activity group.
    message("t2", "tool", "", { toolName: "Bash", toolCallId: "c2", toolStatus: "running" }),
    // A user row breaks the turn.
    message("u2", "user", "Steering"),
    message("a5", "assistant", "After steering"),
    // Hidden rows append without creating entries or breaking the turn.
    message("sys", "system", "", { modelSystem: { version: 1, beforeMessageId: "a5", messageJson: "{}" } }),
    message("a6", "assistant", ""),
    message("a7", "assistant", "Still the same turn"),
  ];
  for (const step of steps) {
    const before = getTranscriptProjection(messages);
    const beforeJson = JSON.stringify(seqArray(before.entries));
    const beforeEntryCount = before.entries.length;
    messages = upsertLiveSessionMessage(messages, step);
    const after = assertProjection(messages);
    assert.equal(JSON.stringify(seqArray(before.entries)), beforeJson, `snapshot mutated by appending ${step.id}`);
    if (step.role === "user") {
      assert.ok(seqArray(before.entries).every((entry, index) => seqArray(after.entries)[index] === entry));
      assert.equal(after.entries.length, beforeEntryCount + 1);
    }
  }
});

test("appending the row a compaction anchors to falls back to full grouping", () => {
  let messages = [message("u1", "user", "Work"), message("a1", "assistant", "One")];
  assertProjection(messages);
  const compactions = [{ id: "c1", throughMessageId: "a2", generation: 1, summaryTokens: 10, summarized: true }];
  messages = upsertLiveSessionMessage(messages, message("a2", "assistant", "Two"));
  const afterAnchor = assertProjection(messages, compactions);
  assert.equal(afterAnchor.entries.at(-1).kind, "compaction");
  // The turn ends at the divider: the next assistant opens a fresh turn.
  messages = upsertLiveSessionMessage(messages, message("a3", "assistant", "Three"));
  const afterNext = assertProjection(messages, compactions);
  assert.equal(afterNext.entries.at(-1).kind, "assistant-turn");
  assert.equal(afterNext.entries.at(-1).id, "a3");
});

test("appending Task calls and delegate rows after delegate history matches full grouping", () => {
  let messages = [
    message("u1", "user", "Work"),
    message("t1", "tool", "running", { toolName: "Task", toolCallId: "call-1", toolArgs: {}, toolStatus: "running" }),
    message("child-1", "assistant", "Child report", { parentToolCallId: "call-1", agentName: "worker" }),
  ];
  assertProjection(messages);
  messages = upsertLiveSessionMessage(messages, message("t2", "tool", "", { toolName: "Task", toolCallId: "call-2", toolArgs: {}, toolStatus: "running" }));
  assertProjection(messages);
  messages = upsertLiveSessionMessage(messages, message("child-2", "assistant", "Second report", { parentToolCallId: "call-2", agentName: "worker" }));
  const projected = assertProjection(messages);
  const turn = seqArray(projected.entries).find((entry) => entry.kind === "assistant-turn");
  const items = turn.parts.flatMap((part) => part.kind === "activity" ? part.items : []);
  const delegateItems = items.filter((item) => item.kind === "tool" && item.delegate?.items.some((child) => child.message.id === "child-2"));
  assert.equal(delegateItems.length, 1);
});

test("appending a tool whose call id already parents delegate rows matches full grouping", () => {
  let messages = [
    message("u1", "user", "Work"),
    message("orphan", "assistant", "Orphan report", { parentToolCallId: "shared-call", agentName: "worker" }),
  ];
  assertProjection(messages);
  messages = upsertLiveSessionMessage(messages, message("t1", "tool", "result", { toolName: "Read", toolCallId: "shared-call" }));
  const projected = assertProjection(messages);
  const turn = seqArray(projected.entries).find((entry) => entry.kind === "assistant-turn");
  const items = turn.parts.flatMap((part) => part.kind === "activity" ? part.items : []);
  assert.ok(items.some((item) => item.kind === "tool" && item.delegate?.items.some((child) => child.message.id === "orphan")));
});

test("skipped generations and deferred reads stay correct across tail appends", () => {
  const base = [message("u1", "user", "Work"), message("a1", "assistant", "One")];
  assertProjection(base);
  const intermediate = upsertLiveSessionMessage(base, message("a2", "assistant", "Two"));
  const final = upsertLiveSessionMessage(intermediate, message("a3", "assistant", "Three"));
  // Project the newest generation first, skipping the intermediate render.
  const projectedFinal = assertProjection(final);
  const projectedIntermediate = assertProjection(intermediate);
  assert.equal(getTranscriptProjection(final), projectedFinal);
  assert.equal(getTranscriptProjection(intermediate), projectedIntermediate);
  assertProjection(base);
});

const coordMark = (id, throughCoord, extra = {}) => ({
  id, throughMessageId: "gone", generation: 1, summaryTokens: 1, summarized: true, throughCoord, ...extra,
});
const coordMessage = (id, role, content, coord, extra = {}) =>
  message(id, role, content, { canonicalCoord: coord, ...extra });

test("throughCoord marks behind tail appends keep placement without rereading history", () => {
  let reads = 0;
  const kinds = ["user", "assistant", "tool", "assistant", "assistant"];
  let messages = Array.from({ length: 2_000 }, (_, index) => {
    const kind = index % 5;
    const role = kinds[kind];
    const row = coordMessage(`m-${index}`, role, kind === 3 ? "" : `Content ${index}.`, index + 1, {
      ...(role === "assistant" && kind !== 3 ? { usage } : {}),
      ...(role === "assistant" ? { thinking: `Reasoning ${index}.` } : {}),
      ...(role === "tool" ? { toolName: "Read", toolCallId: `call-${index}` } : {}),
    });
    Object.defineProperty(row, "id", {
      enumerable: true,
      get() { reads++; return `m-${index}`; },
    });
    return row;
  });
  // Eight leading marks (precede every defined coord) and one within-history mark
  // anchored by coord on a fragment inside a turn, plus an ordinary anchored mark.
  const compactions = [
    ...Array.from({ length: 8 }, (_, index) => coordMark(`cp-lead-${index}`, 0)),
    coordMark("cp-within", 502),
    { id: "cp-ordinary", throughMessageId: "m-9", generation: 1, summaryTokens: 1, summarized: true },
  ];
  const before = getTranscriptProjection(messages, compactions);
  assert.deepEqual(
    seqArray(before.entries).slice(0, 8).map((entry) => entry.kind),
    Array(8).fill("compaction"),
  );
  const beforeJson = JSON.stringify(seqArray(before.entries));
  const compactionEntries = seqArray(before.entries).filter((entry) => entry.kind === "compaction");
  reads = 0;
  messages = upsertLiveSessionMessage(messages, coordMessage("live-1", "assistant", "Live answer", 2_001, { thinking: "Live plan", status: "streaming" }));
  const afterAnswer = getTranscriptProjection(messages, compactions);
  messages = upsertLiveSessionMessage(messages, coordMessage("live-tool", "tool", "", 2_002, { toolName: "Bash", toolCallId: "live-call", toolStatus: "running" }));
  getTranscriptProjection(messages, compactions);
  messages = upsertLiveSessionMessage(messages, coordMessage("live-user", "user", "Steering", 2_003));
  const afterUser = getTranscriptProjection(messages, compactions);
  assert.ok(reads < 80, `coord-mark tail appends read ${reads} historical ids`);
  assert.equal(JSON.stringify(seqArray(before.entries)), beforeJson, "published snapshot mutated");
  // Divider identity and position are untouched by the appends.
  assert.ok(seqArray(afterUser.entries).filter((entry) => entry.kind === "compaction").every((entry, index) => entry === compactionEntries[index]));
  assert.ok(seqArray(before.entries).slice(0, -1).every((entry, index) => seqArray(afterAnswer.entries)[index] === entry));
  assert.equal(afterUser.entries.length, before.entries.length + 1);
  assert.ok(seqArray(before.entries).slice(0, -1).every((entry, index) => seqArray(afterUser.entries)[index] === entry));
  assert.equal(afterUser.entries.at(-1).message.id, "live-user");
  assertProjection(messages, compactions);
});

test("throughCoord marks at or beyond the append boundary fall back to full grouping", () => {
  const cases = [
    {
      name: "mark exactly at the appended row coord",
      history: [coordMessage("u", "user", "Work", 1), coordMessage("a1", "assistant", "One", 2)],
      compactions: [coordMark("cp", 5)],
      appended: coordMessage("a2", "assistant", "Two", 5),
    },
    {
      name: "mark beyond every appended coord",
      history: [coordMessage("u", "user", "Work", 1), coordMessage("a1", "assistant", "One", 2)],
      compactions: [coordMark("cp", 99)],
      appended: coordMessage("a2", "assistant", "Two", 3),
    },
    {
      name: "unordered historical coords, appended row becomes the predecessor",
      history: [
        coordMessage("u", "user", "Work", 1),
        coordMessage("a1", "assistant", "One", 10),
        coordMessage("a2", "assistant", "Two", 3),
        coordMessage("u2", "user", "Next", 12),
      ],
      compactions: [coordMark("cp", 5)],
      appended: coordMessage("a3", "assistant", "Three", 4),
    },
    {
      name: "no defined historical coords, appended row defines the first",
      history: [message("u", "user", "Work"), message("a1", "assistant", "One")],
      compactions: [coordMark("cp", 5)],
      appended: coordMessage("a2", "assistant", "Two", 3),
    },
    {
      name: "mark with no defined coords anywhere stays legacy-anchored and dropped",
      history: [message("u", "user", "Work"), message("a1", "assistant", "One")],
      compactions: [coordMark("cp", 5)],
      appended: message("a2", "assistant", "Two"),
    },
  ];
  for (const { name, history, compactions, appended } of cases) {
    let messages = history;
    getTranscriptProjection(messages, compactions);
    const before = getTranscriptProjection(messages, compactions);
    const beforeJson = JSON.stringify(seqArray(before.entries));
    messages = upsertLiveSessionMessage(messages, appended);
    assertProjection(messages, compactions);
    assert.equal(JSON.stringify(seqArray(before.entries)), beforeJson, `${name}: snapshot mutated`);
  }
});

test("throughCoord mark at the last visible row keeps the trailing divider placement on append", () => {
  const compactions = [coordMark("cp-tail", 2)];
  let messages = [coordMessage("u", "user", "Work", 1), coordMessage("a1", "assistant", "One", 2)];
  const before = assertProjection(messages, compactions);
  assert.equal(before.entries.at(-1).kind, "compaction");
  messages = upsertLiveSessionMessage(messages, coordMessage("a2", "assistant", "Two", 3));
  const after = assertProjection(messages, compactions);
  assert.equal(after.entries.at(-1).kind, "assistant-turn");
  assert.equal(after.entries.at(-1).id, "a2");
  assert.equal(after.entries.at(-2).kind, "compaction");
});

test("appending an orphan delegate row changes no visible grouping until its call arrives", () => {
  let reads = 0;
  const child = coordMessage("child-1", "assistant", "Child report", 3, {
    parentToolCallId: "never-announced", agentName: "worker",
  });
  Object.defineProperty(child, "id", { enumerable: true, get() { reads++; return "child-1"; } });
  let messages = [coordMessage("u", "user", "Work", 1), coordMessage("a1", "assistant", "One", 2)];
  const before = getTranscriptProjection(messages);
  reads = 0;
  messages = upsertLiveSessionMessage(messages, child);
  const afterChild = getTranscriptProjection(messages);
  assert.equal(afterChild, before, "orphan delegate row must not change the projection");
  assertProjection(messages);
  // When the call itself arrives, the earlier child row joins its card.
  messages = upsertLiveSessionMessage(messages, coordMessage("t1", "tool", "", 4, {
    toolName: "Task", toolCallId: "never-announced", toolArgs: {}, toolStatus: "running",
  }));
  const projected = assertProjection(messages);
  const turn = seqArray(projected.entries).find((entry) => entry.kind === "assistant-turn");
  const items = turn.parts.flatMap((part) => part.kind === "activity" ? part.items : []);
  assert.ok(items.some((item) => item.kind === "tool" && item.delegate?.items.some((row) => row.message.id === "child-1")));
});

test("appending delegate rows of announced calls falls back to full grouping", () => {
  const cases = [
    {
      name: "second child of a running Task",
      history: [
        message("u", "user", "Work"),
        message("t1", "tool", "", { toolName: "Task", toolCallId: "call-1", toolArgs: {}, toolStatus: "running" }),
        message("child-1", "assistant", "First", { parentToolCallId: "call-1", agentName: "worker" }),
      ],
      appended: message("child-2", "assistant", "Second", { parentToolCallId: "call-1", agentName: "worker" }),
    },
    {
      name: "first child of a historical plain tool call",
      history: [
        message("u", "user", "Work"),
        message("r1", "tool", "result", { toolName: "Read", toolCallId: "call-r" }),
      ],
      appended: message("child-1", "assistant", "Report", { parentToolCallId: "call-r", agentName: "worker" }),
    },
    {
      name: "child and its plain call appended in one batch",
      history: [message("u", "user", "Work"), message("a1", "assistant", "One")],
      appended: [
        message("child-1", "assistant", "Report", { parentToolCallId: "call-x", agentName: "worker" }),
        message("t1", "tool", "result", { toolName: "Read", toolCallId: "call-x" }),
      ],
    },
  ];
  for (const { name, history, appended } of cases) {
    getTranscriptProjection(history);
    const rows = Array.isArray(appended) ? [...history, ...appended] : upsertLiveSessionMessage(history, appended);
    const projected = assertProjection(rows);
    const turn = seqArray(projected.entries).find((entry) => entry.kind === "assistant-turn");
    const items = turn.parts.flatMap((part) => part.kind === "activity" ? part.items : []);
    assert.ok(
      items.some((item) => item.kind === "tool" && item.delegate?.items.some((child) => child.message.content === "Report" || child.message.id === "child-2")),
      `${name}: delegate rows did not attach`,
    );
  }
});

test("appending delegate rows of a stable announced call stays incremental and bounded", () => {
  let reads = 0;
  const kinds = ["user", "assistant", "tool", "assistant", "assistant"];
  let messages = Array.from({ length: 2_000 }, (_, index) => {
    const kind = index % 5;
    const role = kinds[kind];
    const row = message(`m-${index}`, role, kind === 3 ? "" : `Content ${index}.`, {
      ...(role === "assistant" && kind !== 3 ? { usage } : {}),
      ...(role === "assistant" ? { thinking: `Reasoning ${index}.` } : {}),
      ...(role === "tool" ? { toolName: "Read", toolCallId: `call-${index}` } : {}),
    });
    Object.defineProperty(row, "id", { enumerable: true, get() { reads++; return `m-${index}`; } });
    Object.defineProperty(row, "content", { enumerable: true, get() { reads++; return `Content ${index}.`; } });
    return row;
  });
  // Stable announced Task call at the tail with one historical child.
  const task = message("task-call", "tool", "", { toolName: "Task", toolCallId: "task-1", toolArgs: {}, toolStatus: "running" });
  const firstChild = message("child-1", "assistant", "First report", { parentToolCallId: "task-1", agentName: "worker" });
  messages.push(task, firstChild);
  const before = getTranscriptProjection(messages);
  const beforeEntries = seqArray(before.entries);
  const beforeJson = JSON.stringify(seqArray(before.entries));
  reads = 0;
  // Append second delegate assistant row (thinking+answer in one message).
  messages = upsertLiveSessionMessage(messages, message("child-2", "assistant", "Second report", { parentToolCallId: "task-1", agentName: "worker", thinking: "Child plan" }));
  const after = getTranscriptProjection(messages);
  assert.ok(reads < 80, `delegate append read ${reads} historical fields`);
  assert.equal(JSON.stringify(seqArray(before.entries)), beforeJson, "published snapshot mutated by delegate append");
  // Untouched prefix entries keep identity; only the task's turn may change.
  const taskEntryIndex = beforeEntries.findIndex((e) => e.kind === "assistant-turn" && e.parts.some((p) => p.kind === "activity" && p.items.some((i) => i.kind === "tool" && i.message.id === "task-call")));
  assert.ok(taskEntryIndex >= 0);
  assert.ok(beforeEntries.slice(0, taskEntryIndex).every((entry, i) => seqArray(after.entries)[i] === entry), "untouched prefix identity lost");
  assert.equal(after.entries.length, beforeEntries.length, "delegate append must not add entries");
  const turn = seqArray(after.entries)[taskEntryIndex];
  assert.equal(turn.kind, "assistant-turn");
  const toolItem = turn.parts.flatMap((p) => p.kind === "activity" ? p.items : []).find((i) => i.kind === "tool" && i.message.id === "task-call");
  assert.deepEqual(toolItem.delegate.items.map((i) => [i.kind, i.message.id]), [
    ["answer", "child-1"], ["thinking", "child-2"], ["answer", "child-2"],
  ]);
  assertProjection(messages);
  // Subsequent delegate user (steering) and tool rows also stay incremental.
  reads = 0;
  messages = upsertLiveSessionMessage(messages, message("child-user", "user", "Steer", { parentToolCallId: "task-1", agentName: "worker" }));
  const afterUser = getTranscriptProjection(messages);
  assert.ok(reads < 80, `delegate user append read ${reads}`);
  messages = upsertLiveSessionMessage(messages, message("child-tool", "tool", "", { parentToolCallId: "task-1", toolName: "Read", toolCallId: "child-tool-call", agentName: "worker" }));
  const afterTool = getTranscriptProjection(messages);
  assert.ok(reads < 160, `delegate tool append read ${reads} (cumulative)`);
  assertProjection(messages);
  const items2 = seqArray(afterTool.entries)[taskEntryIndex].parts.flatMap((p) => p.kind === "activity" ? p.items : []).find((i) => i.kind === "tool" && i.message.id === "task-call").delegate.items;
  assert.deepEqual(items2.map((i) => i.kind), ["answer", "thinking", "answer", "steering-user", "tool"]);
});

test("appending delegate rows across compaction, resume and rejection edges matches full grouping", () => {
  // compaction anchored before the task: appends after it stay incremental-safe or fall back correctly
  let messages = [
    message("u1", "user", "Work"),
    message("a1", "assistant", "One"),
    message("t1", "tool", "", { toolName: "Task", toolCallId: "call-1", toolArgs: {}, toolStatus: "running", toolResult: { details: { delegationId: "dlg-1" } } }),
    message("child-1", "assistant", "First", { parentToolCallId: "call-1", agentName: "worker" }),
  ];
  const compactions = [{ id: "cp1", throughMessageId: "a1", generation: 1, summaryTokens: 1, summarized: true }];
  assertProjection(messages, compactions);
  messages = upsertLiveSessionMessage(messages, message("child-2", "assistant", "Second", { parentToolCallId: "call-1", agentName: "worker" }));
  assertProjection(messages, compactions);
  // latest resume call: rows land on the latest card
  messages = upsertLiveSessionMessage(messages, message("t2", "tool", "", { toolName: "Task", toolCallId: "call-2", toolArgs: { resume: "dlg-1" }, toolStatus: "running", toolResult: { details: { delegationId: "dlg-2" } } }));
  assertProjection(messages, compactions);
  messages = upsertLiveSessionMessage(messages, message("child-3", "assistant", "Resumed", { parentToolCallId: "call-2", agentName: "worker" }));
  assertProjection(messages, compactions);
  messages = upsertLiveSessionMessage(messages, message("child-4", "assistant", "Resumed via old call id", { parentToolCallId: "call-1", agentName: "worker" }));
  const projected = assertProjection(messages, compactions);
  const toolItems = seqArray(projected.entries).flatMap((e) => e.kind === "assistant-turn" ? e.parts.flatMap((p) => p.kind === "activity" ? p.items : []) : []).filter((i) => i.kind === "tool");
  const latest = toolItems.find((i) => i.message.id === "t2");
  assert.ok(latest?.delegate?.items.some((i) => i.message.id === "child-4"), "old-call child must route to latest card");
  // rejected resume attempt (error status, no handle, no children yet) must NOT steal chain:
  // appending its first child must re-evaluate acceptance (first-evidence change) and match full.
  messages = upsertLiveSessionMessage(messages, message("t-rej", "tool", "", { toolName: "Task", toolCallId: "call-rej", toolArgs: { resume: "dlg-2" }, toolStatus: "error" }));
  assertProjection(messages, compactions);
  messages = upsertLiveSessionMessage(messages, message("child-rej", "assistant", "Now accepted", { parentToolCallId: "call-rej", agentName: "worker" }));
  assertProjection(messages, compactions);
  // unassociated orphan then its call: fallback must attach correctly
  messages = upsertLiveSessionMessage(messages, message("orphan", "assistant", "Orphan", { parentToolCallId: "call-late", agentName: "worker" }));
  assertProjection(messages, compactions);
  messages = upsertLiveSessionMessage(messages, message("t-late", "tool", "", { toolName: "Task", toolCallId: "call-late", toolArgs: {}, toolStatus: "running" }));
  assertProjection(messages, compactions);
  // duplicate append (same id again) must match full
  messages = [...messages, { ...messages[messages.length - 1], content: "Duplicate tail" }];
  assertProjection(messages, compactions);
});

test("scenario B: running resume Task settled to error by completeLiveToolMessage falls back, then prior-call child stays on prior card", async () => {
  const { completeLiveToolMessage } = await import("../src/lib/session-transcript.ts");
  const args = { resume: "dlg-1" };
  let messages = [
    message("u1", "user", "Work"),
    message("t1", "tool", "", { toolName: "Task", toolCallId: "call-1", toolArgs: {}, toolStatus: "success", toolResult: { details: { delegationId: "dlg-1" } } }),
    message("c1", "assistant", "First", { parentToolCallId: "call-1", agentName: "worker" }),
    message("call-2", "tool", "", { toolName: "Task", toolCallId: "call-2", toolArgs: args, toolStatus: "running" }),
  ];
  assertProjection(messages);
  // Real completion path: same physical row routed by toolCallId; toolResult
  // stays undefined and toolArgs keeps its reference, only toolStatus flips
  // running -> error, which rejects the resume edge in the authoritative chain.
  messages = completeLiveToolMessage(messages, message("call-2", "tool", "", {
    toolName: "Task", toolCallId: "call-2", toolArgs: args, toolStatus: "error", toolResult: undefined,
  }));
  const settled = assertProjection(messages);
  const settledItems = seqArray(settled.entries).flatMap((e) => e.kind === "assistant-turn" ? e.parts.flatMap((part) => part.kind === "activity" ? part.items : []) : []);
  const priorCard = settledItems.find((i) => i.kind === "tool" && i.message.id === "t1");
  const failedCard = settledItems.find((i) => i.kind === "tool" && i.message.id === "call-2");
  assert.deepEqual(priorCard?.delegate?.items.map((i) => i.message.id), ["c1"]);
  assert.equal(failedCard?.delegate, undefined);
  // A later child naming the prior call must stay on the prior card, not the failed resume.
  messages = upsertLiveSessionMessage(messages, message("c2", "assistant", "Via prior", { parentToolCallId: "call-1", agentName: "worker" }));
  const projected = assertProjection(messages);
  const items = seqArray(projected.entries).flatMap((e) => e.kind === "assistant-turn" ? e.parts.flatMap((part) => part.kind === "activity" ? part.items : []) : []);
  assert.deepEqual(items.find((i) => i.kind === "tool" && i.message.id === "t1")?.delegate?.items.map((i) => i.message.id), ["c1", "c2"]);
  assert.equal(items.find((i) => i.kind === "tool" && i.message.id === "call-2")?.delegate, undefined);
});

test("mixed batch and tool-end replacement after delegate appends match full grouping", async () => {
  const { completeLiveToolMessage } = await import("../src/lib/session-transcript.ts");
  let messages = [
    message("u1", "user", "Work"),
    message("t1", "tool", "", { toolName: "Task", toolCallId: "call-1", toolArgs: {}, toolStatus: "running" }),
    message("child-1", "assistant", "First", { parentToolCallId: "call-1", agentName: "worker" }),
  ];
  assertProjection(messages);
  // batch append: Task + its child + plain tool + parent answer in one new array
  const batch = [
    ...messages,
    message("t2", "tool", "", { toolName: "Task", toolCallId: "call-2", toolArgs: {}, toolStatus: "running" }),
    message("child-2", "assistant", "Second task child", { parentToolCallId: "call-2", agentName: "worker" }),
    message("child-1b", "assistant", "More on first", { parentToolCallId: "call-1", agentName: "worker" }),
    message("parent-1", "assistant", "Parent narration"),
    message("plain", "tool", "done", { toolName: "Read", toolCallId: "read-1" }),
  ];
  assertProjection(batch);
  // tool-end: settle the running Task in place (replacement path)
  messages = completeLiveToolMessage(batch, { ...batch[1], toolStatus: "success", content: "done", toolResult: { details: { delegationId: "dlg-x" } } });
  assertProjection(messages);
  // then append another child of the settled call
  messages = upsertLiveSessionMessage(messages, message("child-3", "assistant", "After settle", { parentToolCallId: "call-1", agentName: "worker" }));
  assertProjection(messages);
});

test("delegate appends interleaved with replacement and out-of-order delivery match full grouping", () => {
  let messages = [
    message("u1", "user", "Work"),
    message("t1", "tool", "", { toolName: "Task", toolCallId: "call-1", toolArgs: {}, toolStatus: "running" }),
    message("child-1", "assistant", "First", { parentToolCallId: "call-1", agentName: "worker" }),
    message("child-2", "assistant", "Second", { parentToolCallId: "call-1", agentName: "worker" }),
  ];
  assertProjection(messages);
  // live append of a third child (incremental path)
  messages = upsertLiveSessionMessage(messages, message("child-3", "assistant", "Third", { parentToolCallId: "call-1", agentName: "worker" }));
  assertProjection(messages);
  // in-place replacement of an early delegate row (replacement path over incrementally built state)
  messages = upsertLiveSessionMessage(messages, { ...messages[2], content: "First updated", thinking: "Revised" });
  assertProjection(messages);
  // then another live append must still route correctly over replaced state
  messages = upsertLiveSessionMessage(messages, message("child-4", "tool", "", { parentToolCallId: "call-1", toolName: "Read", toolCallId: "ct-4", agentName: "worker" }));
  assertProjection(messages);
  // out-of-order: a coord-stamped row inserted before the tail via a fresh array
  const late = message("child-0", "assistant", "Late arrival", { parentToolCallId: "call-1", agentName: "worker", canonicalCoord: 1 });
  const reordered = [messages[0], late, ...messages.slice(1)];
  assertProjection(reordered);
  // batch of two delegate rows appended at once
  const batched = [...messages,
    message("child-5", "assistant", "Batch A", { parentToolCallId: "call-1", agentName: "worker" }),
    message("child-6", "user", "Batch steer", { parentToolCallId: "call-1", agentName: "worker" }),
  ];
  assertProjection(batched);
  // duplicate-id append must match full grouping (non-unique source falls back)
  const dup = [...batched, { ...batched[3], content: "Duplicate child" }];
  assertProjection(dup);
});

const { completeLiveToolMessage } = await import("../src/lib/session-transcript.ts");

// Historical rows expose `id` through a counting getter: registration,
// snapshot block reuse and the incremental gates never re-read a settled
// row's id, while the full builder's anchor maps do. That makes a full
// rebuild observable as a field-read count, unlike content (cached per
// object by messageContentFacts).
function gatedHistory(reads) {
  const task = message("task-1", "tool", "", {
    toolName: "Task", toolCallId: "call-1", toolArgs: {}, toolStatus: "running",
    toolResult: { details: { delegationId: "dlg-1" } },
  });
  const firstChild = message("child-1", "assistant", "First report", {
    parentToolCallId: "call-1", agentName: "worker",
  });
  const rows = [message("u", "user", "Work")];
  for (let index = 0; index < 1_200; index++) {
    const row = message(`m-${index}`, index % 2 ? "assistant" : "user", `Content ${index}`, index % 2 ? { usage } : {});
    Object.defineProperty(row, "id", {
      enumerable: true,
      get() { reads.count++; return `m-${index}`; },
    });
    rows.push(row);
  }
  rows.push(message("tail", "assistant", "Live tail", { thinking: "Plan", status: "streaming" }), task, firstChild);
  return { rows, task };
}

const taskEntryIndexOf = (entries) => entries.findIndex((entry) => entry.kind === "assistant-turn" &&
  entry.parts.some((part) => part.kind === "activity" && part.items.some((item) => item.kind === "tool" && item.message.id === "task-1")));
const delegateItemsOf = (entry) => entry.parts.flatMap((part) => part.kind === "activity" ? part.items : [])
  .find((item) => item.kind === "tool" && item.message.id === "task-1")?.delegate?.items;

test("coalesced tool metadata replacement plus child append stays incremental and bounded", () => {
  const reads = { count: 0 };
  const { rows } = gatedHistory(reads);
  const before = getTranscriptProjection(rows);
  const beforeJson = JSON.stringify(seqArray(before.entries));
  const taskIndex = taskEntryIndexOf(seqArray(before.entries));
  assert.ok(taskIndex >= 0);
  const updatedTask = { ...rows[rows.length - 2], toolResult: { details: { delegationId: "dlg-1" }, progressText: "Still working" }, content: "running" };
  const mixed = upsertLiveSessionMessage(
    completeLiveToolMessage(rows, updatedTask),
    message("child-2", "assistant", "Second report", { parentToolCallId: "call-1", agentName: "worker", thinking: "Child plan" }),
  );
  reads.count = 0;
  const after = getTranscriptProjection(mixed);
  assert.ok(reads.count < 80, `mixed metadata+child read ${reads.count} historical ids`);
  assert.equal(JSON.stringify(seqArray(before.entries)), beforeJson, "retained snapshot mutated");
  assert.notEqual(after, before);
  const afterEntries = seqArray(after.entries);
  const beforeEntries = seqArray(before.entries);
  assert.ok(beforeEntries.slice(0, taskIndex).every((entry, index) => afterEntries[index] === entry), "untouched prefix entries must keep identity");
  assert.deepEqual(delegateItemsOf(afterEntries[taskIndex]).map((item) => [item.kind, item.message.id]),
    [["answer", "child-1"], ["thinking", "child-2"], ["answer", "child-2"]]);
  assertProjection(mixed);
  assert.equal(getTranscriptProjection(rows), before, "old generation must still be served verbatim");
});

test("coalesced tail delta plus child append stays incremental and bounded", () => {
  const reads = { count: 0 };
  const { rows } = gatedHistory(reads);
  const before = getTranscriptProjection(rows);
  const beforeJson = JSON.stringify(seqArray(before.entries));
  const tailIndex = rows.findIndex((row) => row.id === "tail");
  const mixed = upsertLiveSessionMessage(
    upsertLiveSessionMessage(rows, { ...rows[tailIndex], content: "Live tail delta" }),
    message("child-9", "assistant", "Later report", { parentToolCallId: "call-1", agentName: "worker" }),
  );
  reads.count = 0;
  const after = getTranscriptProjection(mixed);
  assert.ok(reads.count < 80, `mixed tail+child read ${reads.count} historical ids`);
  assert.equal(JSON.stringify(seqArray(before.entries)), beforeJson, "retained snapshot mutated");
  assert.equal(seqArray(after.visible).find((row) => row.id === "tail").content, "Live tail delta");
  assertProjection(mixed);
});

test("coalesced multiple old updates plus a new tail row stays incremental and bounded", () => {
  const reads = { count: 0 };
  const { rows } = gatedHistory(reads);
  const before = getTranscriptProjection(rows);
  const first = rows.findIndex((row) => row.id === "m-10");
  const second = rows.findIndex((row) => row.id === "m-500");
  let mixed = upsertLiveSessionMessage(rows, { ...rows[first], content: "Early update" });
  mixed = upsertLiveSessionMessage(mixed, { ...mixed[second], content: "Mid update" });
  mixed = upsertLiveSessionMessage(mixed, message("brand-new", "assistant", "Brand new tail", { thinking: "Fresh plan" }));
  reads.count = 0;
  const after = getTranscriptProjection(mixed);
  assert.ok(reads.count < 80, `mixed multiple+tail read ${reads.count} historical ids`);
  const visible = seqArray(after.visible);
  assert.equal(visible.find((row) => row.id === "m-10").content, "Early update");
  assert.equal(visible.find((row) => row.id === "m-500").content, "Mid update");
  assert.equal(visible.at(-1).id, "brand-new");
  assertProjection(mixed);
  assert.equal(getTranscriptProjection(rows), before);
});

test("coalesced plain tool-end replacement plus parent append stays incremental and bounded", () => {
  const reads = { count: 0 };
  const { rows } = gatedHistory(reads);
  const readTool = message("read-1", "tool", "", { toolName: "Read", toolCallId: "read-call", toolStatus: "running" });
  const base = [...rows, readTool, message("note", "assistant", "Working")];
  const before = getTranscriptProjection(base);
  const beforeJson = JSON.stringify(seqArray(before.entries));
  const mixed = upsertLiveSessionMessage(
    completeLiveToolMessage(base, { ...readTool, toolStatus: "success", content: "File contents" }),
    message("live-answer", "assistant", "Live narration", { thinking: "Plan" }),
  );
  reads.count = 0;
  const after = getTranscriptProjection(mixed);
  assert.ok(reads.count < 80, `mixed tool-end+append read ${reads.count} historical ids`);
  assert.equal(JSON.stringify(seqArray(before.entries)), beforeJson, "retained snapshot mutated");
  assert.equal(seqArray(after.visible).find((row) => row.id === "read-1").content, "File contents");
  assertProjection(mixed);
});

test("coalesced status-flipping Task replacement plus prior-call child append falls back correctly", () => {
  const reads = { count: 0 };
  const { rows } = gatedHistory(reads);
  const before = getTranscriptProjection(rows);
  const beforeJson = JSON.stringify(seqArray(before.entries));
  const runningResume = message("t-resume", "tool", "", {
    toolName: "Task", toolCallId: "call-resume", toolArgs: { resume: "dlg-1" }, toolStatus: "running",
  });
  const withResume = [...rows, runningResume];
  assertProjection(withResume);
  const mixed = upsertLiveSessionMessage(
    completeLiveToolMessage(withResume, { ...runningResume, toolStatus: "error" }),
    message("child-prior", "assistant", "Prior report", { parentToolCallId: "call-1", agentName: "worker" }),
  );
  const after = assertProjection(mixed);
  assert.equal(JSON.stringify(seqArray(before.entries)), beforeJson, "retained snapshot mutated");
  const taskIndex = taskEntryIndexOf(seqArray(after.entries));
  assert.deepEqual(delegateItemsOf(seqArray(after.entries)[taskIndex]).map((item) => item.message.id),
    ["child-1", "child-prior"]);
});

test("unsourced prefix insertion, rewrite and duplicate tail still match full grouping", () => {
  const reads = { count: 0 };
  const { rows } = gatedHistory(reads);
  const before = getTranscriptProjection(rows);
  const inserted = [rows[0], message("late-insert", "user", "Inserted late"), ...rows.slice(1)];
  assertProjection(inserted);
  const rewritten = rows.map((row, index) => index === 5 ? { ...row, content: "Rewritten body" } : row);
  assertProjection(rewritten);
  const duplicateTail = [...rows, { ...rows[3], content: "Duplicate id tail" }];
  assertProjection(duplicateTail);
  assert.equal(getTranscriptProjection(rows), before);
});
