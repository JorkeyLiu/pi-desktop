import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const { getTranscriptProjection } = await import("../src/lib/transcript-projection.ts");
// Materialization seam: projection sequences are explicit snapshot roots.
const seqArray = (sequence) => (Array.isArray(sequence) ? sequence : sequence.toArray());

const {
  registerSessionMessageAppend,
  registerSessionMessageReplacement,
} = await import("../src/lib/session-transcript-updates.ts");

const usage = { inputTokens: 20, outputTokens: 5, totalTokens: 25 };
const message = (id, role, content, extra = {}) => ({
  id, role, content, createdAt: "2026-09-30T00:00:00.000Z", ...extra,
});

// Differential oracle: the full builder over a snapshot-less copy of the same
// rows must reproduce entries/visible/history exactly.
function assertOracle(messages, compactions) {
  const actual = getTranscriptProjection(messages, compactions);
  const expected = buildTranscriptEntries([...messages], compactions);
  assert.deepEqual(seqArray(actual.entries), expected.entries);
  assert.deepEqual(seqArray(actual.visible), expected.visible);
  assert.deepEqual(seqArray(actual.history), expected.entries.slice(0, -1));
  return actual;
}

function countedAssistant(id, counter) {
  const row = message(id, "assistant", "", { usage });
  // Content facts are cached per row object, so a full rebuild would not
  // re-read content; the id getter is what a whole-history pass re-reads for
  // every row (visible/position maps), so operation counts ride on ids.
  Object.defineProperty(row, "id", {
    enumerable: true,
    get() { counter.reads++; return id; },
  });
  return row;
}

// A Task row + one settled child up front, then N counted assistant rows and a
// tail answer. The Task entry is never the last entry, so history must move.
function countedHistory(counter, count, taskExtra = {}) {
  const task = message("task-1", "tool", "progress 10%", {
    toolName: "Task", toolCallId: "call-1", toolArgs: {}, toolStatus: "running",
    toolResult: { details: { delegationId: "dlg-1", percent: 10 } },
    canonicalCoord: 2,
    ...taskExtra,
  });
  const messages = [
    message("u0", "user", "Work", { canonicalCoord: 1 }),
    task,
    message("child-1", "assistant", "Child report", { parentToolCallId: "call-1", agentName: "worker" }),
  ];
  for (let index = 0; index < count; index++) messages.push(countedAssistant(`old-${index}`, counter));
  messages.push(message("tail", "assistant", "Tail answer"));
  // A trailing user row closes the Task's turn, so the Task entry is history,
  // not the live tail entry.
  messages.push(message("after", "user", "Next turn"));
  return { messages, task, taskIndex: 1 };
}

function replaceRow(messages, index, next) {
  const nextArray = messages.slice();
  nextArray[index] = next;
  return registerSessionMessageReplacement(messages, nextArray, index);
}

function taskEntryIndex(projection) {
  return seqArray(projection.entries).findIndex((entry) =>
    entry.kind === "assistant-turn" &&
    entry.parts.some((part) => part.kind === "activity" &&
      part.items.some((item) => item.kind === "tool" && item.message.id === "task-1")));
}

function taskItem(projection) {
  const entry = seqArray(projection.entries)[taskEntryIndex(projection)];
  return entry.parts.flatMap((part) => part.kind === "activity" ? part.items : [])
    .find((item) => item.kind === "tool" && item.message.id === "task-1");
}

test("Task progress metadata (content + result counters, same delegation) reuses the projection without rescanning history", () => {
  const counter = { reads: 0 };
  const { messages: initial, task, taskIndex } = countedHistory(counter, 2_000);
  let messages = initial;
  const before = assertOracle(messages);
  const beforeJson = JSON.stringify(seqArray(before.entries));
  const entryIndex = taskEntryIndex(before);
  assert.ok(entryIndex >= 0 && entryIndex < before.entries.length - 1);

  counter.reads = 0;
  const progressed = {
    ...task,
    content: "progress 42%",
    toolResult: { details: { delegationId: "dlg-1", percent: 42, outputTokens: 123 } },
  };
  messages = replaceRow(messages, taskIndex, progressed);
  const after = getTranscriptProjection(messages);
  assert.ok(counter.reads < 50, `metadata update read ${counter.reads} historical contents, expected a bounded block-local pass`);
  assertOracle(messages);

  // Old snapshot untouched; only the Task entry cloned, every other entry kept.
  assert.equal(JSON.stringify(seqArray(before.entries)), beforeJson, "published snapshot mutated");
  assert.equal(taskItem(before).message, task);
  assert.equal(taskItem(after).message, progressed);
  assert.equal(taskItem(after).message.toolResult.details.outputTokens, 123);
  assert.ok(seqArray(after.entries).every((entry, index) => index === entryIndex || entry === seqArray(before.entries)[index]),
    "untouched entries lost identity");
  assert.notEqual(seqArray(after.entries)[entryIndex], seqArray(before.entries)[entryIndex]);
  assert.notEqual(after.history, before.history);
  assert.equal(seqArray(after.history)[entryIndex], seqArray(after.entries)[entryIndex]);
  assert.equal(seqArray(after.visible).find((row) => row.id === "task-1"), progressed);

  // A second metadata-only tick (usage counters only) stays incremental too.
  counter.reads = 0;
  const metered = {
    ...progressed,
    toolResult: { details: { delegationId: "dlg-1", percent: 42, outputTokens: 999 } },
  };
  messages = replaceRow(messages, taskIndex, metered);
  const afterSecond = getTranscriptProjection(messages);
  assert.ok(counter.reads < 50, `second metadata update read ${counter.reads} historical contents`);
  assertOracle(messages);
  assert.equal(taskItem(afterSecond).message, metered);
  assert.equal(taskItem(after).message, progressed, "first incremental snapshot mutated by the second update");
});

test("Task metadata variants that keep chain facts (args label, content-only) stay incremental", () => {
  const variants = [
    {
      name: "toolArgs description rebuilt, resume/marker unchanged",
      mutate: (task) => ({ ...task, toolArgs: { description: "New title" } }),
    },
    {
      name: "content-only progress with no toolResult payload",
      history: (counter) => countedHistory(counter, 1_000, { toolResult: undefined, content: "started" }),
      mutate: (task) => ({ ...task, content: "halfway" }),
    },
  ];
  for (const { name, history, mutate } of variants) {
    const counter = { reads: 0 };
    const { messages: initial, task, taskIndex } = history
      ? history(counter)
      : countedHistory(counter, 1_000);
    let messages = initial;
    const before = assertOracle(messages);
    counter.reads = 0;
    const next = mutate(task);
    messages = replaceRow(messages, taskIndex, next);
    const after = getTranscriptProjection(messages);
    assert.ok(counter.reads < 50, `${name}: read ${counter.reads} historical contents`);
    assertOracle(messages);
    assert.equal(taskItem(after).message, next, name);
    assert.equal(taskItem(before).message, task, `${name}: old snapshot mutated`);
  }
});

test("metadata replacement keeps compaction placement and later delegate appends correct", () => {
  const counter = { reads: 0 };
  const { messages: initial, task, taskIndex } = countedHistory(counter, 300);
  let messages = initial;
  const compactions = [{ id: "cp1", throughMessageId: "u0", generation: 1, summaryTokens: 1, summarized: true }];
  const before = assertOracle(messages, compactions);
  const kindsBefore = seqArray(before.entries).map((entry) => entry.kind);

  counter.reads = 0;
  const progressed = { ...task, content: "progress 42%", toolResult: { details: { delegationId: "dlg-1", percent: 42 } } };
  messages = replaceRow(messages, taskIndex, progressed);
  const after = getTranscriptProjection(messages, compactions);
  assert.ok(counter.reads < 50, `metadata update under compaction read ${counter.reads} historical contents`);
  assert.deepEqual(seqArray(after.entries).map((entry) => entry.kind), kindsBefore, "compaction/entry order moved");
  assertOracle(messages, compactions);

  // The settled call (handle present) still accepts delegate appends incrementally.
  counter.reads = 0;
  const child = message("child-2", "assistant", "Second report", { parentToolCallId: "call-1", agentName: "worker" });
  messages = registerSessionMessageAppend(messages, [...messages, child]);
  const appended = getTranscriptProjection(messages, compactions);
  assert.ok(counter.reads < 80, `delegate append after metadata replacement read ${counter.reads} historical contents`);
  assertOracle(messages, compactions);
  assert.ok(taskItem(appended).delegate.items.some((item) => item.message.id === "child-2"));
  assert.equal(JSON.stringify(seqArray(before.entries)).includes("child-2"), false, "old snapshot gained the appended child");
});

test("structural Task changes fall back to a full rescan and stay oracle-equal", () => {
  const cases = [
    {
      name: "tool_end settles running -> success and gains a delegation handle",
      mutate: (task) => ({ ...task, toolStatus: "success", toolResult: { details: { delegationId: "dlg-1", percent: 100 } } }),
    },
    {
      name: "details delegationId alias changes",
      mutate: (task) => ({ ...task, toolResult: { details: { delegationId: "dlg-2", percent: 10 } } }),
    },
    {
      name: "top-level envelope delegationId alias changes",
      history: (counter) => countedHistory(counter, 400, { toolResult: { delegationId: "dlg-1" } }),
      mutate: (task) => ({ ...task, toolResult: { delegationId: "dlg-2" } }),
    },
    {
      name: "status running -> error affects settled acceptance",
      mutate: (task) => ({ ...task, toolStatus: "error" }),
    },
    {
      name: "resume target changes",
      history: (counter) => countedHistory(counter, 400, { toolArgs: { resume: "dlg-0" } }),
      mutate: (task) => ({ ...task, toolArgs: { resume: "dlg-9" } }),
    },
    {
      name: "user-origin marker flip hides the row",
      mutate: (task) => ({ ...task, toolArgs: { source: "user", resume: "dlg-1" } }),
    },
    {
      name: "canonical coordinate moves under a coord compaction",
      compactions: [{ id: "cp-coord", throughMessageId: "gone", generation: 1, summaryTokens: 1, summarized: true, throughCoord: 2 }],
      mutate: (task) => ({ ...task, canonicalCoord: 500 }),
    },
    {
      name: "row becomes a delegate child (parentToolCallId appears)",
      mutate: (task) => ({ ...task, parentToolCallId: "call-x" }),
    },
  ];
  for (const { name, history, mutate, compactions } of cases) {
    const counter = { reads: 0 };
    const { messages: initial, task, taskIndex } = history
      ? history(counter)
      : countedHistory(counter, 400);
    let messages = initial;
    const before = assertOracle(messages, compactions);
    const beforeItem = taskItem(before);
    counter.reads = 0;
    messages = replaceRow(messages, taskIndex, mutate(task));
    const after = getTranscriptProjection(messages, compactions);
    assert.ok(counter.reads > 100, `${name}: expected a full-rescan fallback, only ${counter.reads} historical reads`);
    assertOracle(messages, compactions);
    assert.equal(beforeItem?.message, task, `${name}: old snapshot mutated`);
    void after;
  }
});

test("status settling a resume to error reroutes later children to the prior card (no stale chain reuse)", () => {
  let messages = [
    message("u1", "user", "Work"),
    message("t1", "tool", "", { toolName: "Task", toolCallId: "call-1", toolArgs: {}, toolStatus: "success", toolResult: { details: { delegationId: "dlg-1" } } }),
    message("c1", "assistant", "First", { parentToolCallId: "call-1", agentName: "worker" }),
    message("t2", "tool", "", { toolName: "Task", toolCallId: "call-2", toolArgs: { resume: "dlg-1" }, toolStatus: "running" }),
    message("c2", "assistant", "Resumed", { parentToolCallId: "call-1", agentName: "worker" }),
  ];
  const running = assertOracle(messages);
  const itemsOf = (projection) => seqArray(projection.entries).flatMap((e) => e.kind === "assistant-turn" ? e.parts.flatMap((p) => p.kind === "activity" ? p.items : []) : []);
  // While t2 runs, a child naming the prior call routes to the latest card.
  assert.ok(itemsOf(running).find((i) => i.kind === "tool" && i.message.id === "t2")?.delegate?.items.some((i) => i.message.id === "c2"));

  const rejected = { ...messages[3], toolStatus: "error" };
  messages = replaceRow(messages, 3, rejected);
  const settled = assertOracle(messages);
  assert.deepEqual(itemsOf(settled).find((i) => i.kind === "tool" && i.message.id === "t1")?.delegate?.items.map((i) => i.message.id), ["c1", "c2"]);
  assert.equal(itemsOf(settled).find((i) => i.kind === "tool" && i.message.id === "t2")?.delegate, undefined);

  // A later child naming the prior call must stay on the prior card.
  const c3 = message("c3", "assistant", "Via prior", { parentToolCallId: "call-1", agentName: "worker" });
  messages = registerSessionMessageAppend(messages, [...messages, c3]);
  const projected = assertOracle(messages);
  assert.deepEqual(itemsOf(projected).find((i) => i.kind === "tool" && i.message.id === "t1")?.delegate?.items.map((i) => i.message.id), ["c1", "c2", "c3"]);
  assert.equal(itemsOf(projected).find((i) => i.kind === "tool" && i.message.id === "t2")?.delegate, undefined);
});
