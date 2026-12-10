/**
 * Canonical announcement order end-to-end in the JS layers.
 *
 * The allocator owns first announcement in Electron main; the shared helpers
 * keep that coordinate through later frames; a canonical scoped page carries
 * rank cursors and a rank-based `order` echo; the delegate renderer sorts by
 * that coordinate and decides Task prompt visibility in the same space. A
 * missing or unsupported echo keeps the physical legacy path untouched.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  announceOrderFromEnvelope,
  preserveAnnounceOrder,
  tagMessageAnnounceOrder,
} = await import("@pi-desktop/shared");
const { createAnnouncementAllocator } = await import(
  "../electron/main/runtime/announcement-order.ts"
);
const {
  applySubagentHistoryPage,
  createSubagentHistoryEntry,
  subagentHistoryMessages,
  subagentHistoryRunPromptVisible,
} = await import("../src/lib/subagent-history.ts");

const stamp = (ms) =>
  new Date(Date.parse("2026-10-11T00:00:00.000Z") + ms).toISOString();

const toolEvent = (sessionId, type, toolCallId) => ({
  sessionId,
  ts: 1000,
  event:
    type === "tool_start"
      ? { type, toolCallId, name: "Read" }
      : { type, toolCallId, result: "done" },
});

test("main allocator attaches once per row and never rewinds after a seed", () => {
  const allocator = createAnnouncementAllocator();
  const first = allocator.attach(toolEvent("s", "tool_start", "t1"));
  assert.equal(first.announceOrder, 1);
  assert.equal(
    allocator.attach(toolEvent("s", "tool_end", "t1")).announceOrder,
    1,
    "a completion frame reuses the first announcement",
  );
  assert.equal(allocator.attach(toolEvent("s", "tool_start", "t2")).announceOrder, 2);
  assert.equal(allocator.peek("s", "tool:t1"), 1);

  allocator.seed("s", 10);
  assert.equal(allocator.attach(toolEvent("s", "tool_start", "t3")).announceOrder, 10);
  assert.equal(
    allocator.attach(toolEvent("s", "tool_start", "t1")).announceOrder,
    1,
    "an established row keeps its old coordinate after a restart seed",
  );
  const explicit = allocator.attach({
    ...toolEvent("s", "tool_start", "t4"),
    announceOrder: 7,
  });
  assert.equal(explicit.announceOrder, 7);
  assert.equal(allocator.attach(toolEvent("s", "tool_start", "t5")).announceOrder, 11, "a lower explicit coordinate does not rewind the allocator");
  assert.equal(
    allocator.attach(toolEvent("other", "tool_start", "t1")).announceOrder,
    1,
    "allocator state is per session",
  );
});

test("a durable replay restores row identity after a main restart", () => {
  const allocator = createAnnouncementAllocator();
  allocator.seed("s", 10);
  const provisional = allocator.attach(toolEvent("s", "tool_start", "t1"));
  assert.equal(provisional.announceOrder, 10);

  const replay = allocator.attach({
    ...toolEvent("s", "tool_update", "t1"),
    announceOrder: 3,
  });
  assert.equal(replay.announceOrder, 3, "the in-flight row recovers its durable coordinate");
  assert.equal(allocator.peek("s", "tool:t1"), 3);
  assert.equal(allocator.attach(toolEvent("s", "tool_end", "t1")).announceOrder, 3);
  const conflicting = allocator.attach({
    ...toolEvent("s", "tool_update", "t1"),
    announceOrder: 99,
  });
  assert.equal(conflicting.announceOrder, 3, "the restored coordinate is write-once");
  assert.equal(
    allocator.attach(toolEvent("s", "tool_start", "t2")).announceOrder,
    11,
    "a late replay does not rewind or reissue the allocator counter",
  );
});

test("shared stamping helpers keep a positive coordinate write-once", () => {
  assert.equal(announceOrderFromEnvelope({ announceOrder: 4 }), 4);
  assert.equal(announceOrderFromEnvelope({ announceOrder: 0 }), undefined);
  assert.equal(announceOrderFromEnvelope({ announceOrder: 1.5 }), undefined);

  const original = {
    id: "row-1",
    role: "tool",
    content: "started",
    createdAt: stamp(1),
    announceOrder: 4,
  };
  const laterFrame = tagMessageAnnounceOrder(
    { ...original, content: "finished" },
    { ...toolEvent("s", "tool_end", "row-1"), announceOrder: 99 },
  );
  assert.equal(laterFrame.announceOrder, 4);
  assert.equal(laterFrame.content, "finished");

  const replay = preserveAnnounceOrder(
    { ...original, announceOrder: 3 },
    original,
  );
  assert.equal(replay.announceOrder, 4, "a stored coordinate wins over a conflicting replay");
  const freshlyStamped = preserveAnnounceOrder(
    { ...original, announceOrder: 6 },
    { ...original, announceOrder: undefined },
  );
  assert.equal(freshlyStamped.announceOrder, 6, "an unstamped row may acquire its first coordinate");
  const untagged = preserveAnnounceOrder(
    { ...original, announceOrder: undefined },
    original,
  );
  assert.equal(untagged.announceOrder, 4);
});

const child = (id, order, parent = "task-1", createdAt = stamp(order * 10)) => ({
  id,
  role: "assistant",
  content: id,
  parentToolCallId: parent,
  announceOrder: order,
  createdAt,
  status: "complete",
});

const task = (callId, order, createdAt = stamp(order * 10)) => ({
  id: `${callId}-row`,
  role: "tool",
  toolName: "Task",
  toolCallId: callId,
  toolArgs: { prompt: "delegate" },
  toolResult: { details: { delegationId: "d1" } },
  content: "delegated",
  announceOrder: order,
  createdAt,
  status: "complete",
});

const detailPage = (messages, options = {}) => ({
  id: "s",
  messages,
  messageStart: options.messageStart ?? 0,
  messageEnd: options.messageEnd ?? messages.length,
  hasMoreBefore: options.hasMoreBefore === true,
  hasMoreAfter: options.hasMoreAfter === true,
  historyScope: options.scope ?? { kind: "delegation", id: "d1" },
  ...(options.order ? { order: options.order } : {}),
  ...(options.context ? { historyContext: options.context } : {}),
  ...(options.runs ? { historyRuns: options.runs } : {}),
});

test("canonical scoped pages sort parallel completions by rank, not finish order", () => {
  let entry = createSubagentHistoryEntry("s", "d1", 1);
  const finishOrdered = [child("b", 3), child("a", 2)];
  entry = applySubagentHistoryPage(
    entry,
    detailPage(finishOrdered, {
      order: "announce",
      messageStart: 1,
      messageEnd: 3,
      context: [task("task-1", 1)],
    }),
    "initial",
    2,
  );
  assert.equal(entry.order, "announce");
  assert.deepEqual(
    subagentHistoryMessages(entry, []).map((row) => row.id),
    ["task-1-row", "a", "b"],
  );

  // Even a completion-inverted live tail cannot move a canonical row: the
  // host's durable coordinate, not live arrival order, owns the position.
  const invertedLive = [child("b", 3, "task-1", stamp(30)), child("a", 2, "task-1", stamp(20))];
  assert.deepEqual(
    subagentHistoryMessages(entry, invertedLive).map((row) => row.id),
    ["task-1-row", "a", "b"],
  );
});

test("repeated failed resumes and a successful third run use canonical Task ranks", () => {
  const runs = [
    {
      callId: "1",
      taskMessageId: "1-row",
      taskIndex: 0,
      taskRank: 0,
    },
    {
      callId: "2",
      taskMessageId: "2-row",
      taskIndex: 1,
      taskRank: 1,
    },
    {
      callId: "3",
      taskMessageId: "3-row",
      taskIndex: 2,
      taskRank: 2,
      firstChildIndex: 3,
      firstChildRank: 3,
    },
  ];
  const entry = {
    ...createSubagentHistoryEntry("s", "d1", 1),
    order: "announce",
    scoped: true,
    pages: [{ start: 0, end: 4, ids: [] }],
    hasMoreAfter: false,
    runs,
  };
  for (const run of runs) {
    assert.equal(
      subagentHistoryRunPromptVisible(entry, {
        id: run.taskMessageId,
        toolCallId: run.callId,
      }),
      true,
    );
  }

  // A historical window only shows the openings it actually reached; a
  // zero-child failed run at the tail is still accepted by its own Task rank
  // rather than by a fabricated child rank.
  const historical = {
    ...entry,
    pages: [{ start: 2, end: 4, ids: [] }],
    hasMoreAfter: true,
  };
  assert.equal(subagentHistoryRunPromptVisible(historical, { id: "1-row", toolCallId: "1" }), false);
  assert.equal(subagentHistoryRunPromptVisible(historical, { id: "2-row", toolCallId: "2" }), false);
  assert.equal(subagentHistoryRunPromptVisible(historical, { id: "3-row", toolCallId: "3" }), true);
  const zeroChildTail = {
    ...historical,
    pages: [{ start: 2, end: 4, ids: [] }],
    hasMoreAfter: false,
    runs: [{ ...runs[2], firstChildIndex: undefined, firstChildRank: undefined }],
  };
  assert.equal(
    subagentHistoryRunPromptVisible(zeroChildTail, { id: "3-row", toolCallId: "3" }),
    true,
  );
});

test("rank cursor pages walk a gapped canonical chain without skip or duplicate", () => {
  let entry = createSubagentHistoryEntry("s", "d1", 1);
  const pages = [
    {
      order: "announce",
      messageStart: 3,
      messageEnd: 5,
      hasMoreBefore: true,
      hasMoreAfter: false,
      rows: [child("d", 4), child("e", 5)],
    },
    {
      order: "announce",
      messageStart: 2,
      messageEnd: 3,
      hasMoreBefore: true,
      hasMoreAfter: true,
      rows: [child("c", 3)],
    },
    {
      order: "announce",
      messageStart: 0,
      messageEnd: 2,
      hasMoreBefore: false,
      hasMoreAfter: true,
      rows: [child("a", 1), child("b", 2)],
    },
  ];
  entry = applySubagentHistoryPage(
    entry,
    detailPage(pages[0].rows, pages[0]),
    "initial",
    2,
  );
  for (const page of pages.slice(1)) {
    entry = applySubagentHistoryPage(entry, detailPage(page.rows, page), "before", 3);
  }
  assert.equal(entry.order, "announce");
  assert.equal(entry.messageStart, 0);
  assert.equal(entry.messageEnd, 5);
  assert.deepEqual(
    subagentHistoryMessages(entry, []).map((row) => row.id),
    ["a", "b", "c", "d", "e"],
  );
});

test("canonical rows without a stamp use the host physical-position fallback", () => {
  const rows = [
    { ...child("legacy-first", 0, "task-1", stamp(10)), announceOrder: undefined },
    child("stamped-three", 3, "task-1", stamp(20)),
    { ...child("legacy-middle", 0, "task-1", stamp(30)), announceOrder: undefined },
    child("stamped-one", 1, "task-1", stamp(40)),
  ];
  const entry = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    detailPage(rows, { order: "announce", messageStart: 0, messageEnd: rows.length }),
    "initial",
    2,
  );
  assert.equal(entry.order, "announce");
  assert.deepEqual(
    subagentHistoryMessages(entry, []).map((row) => row.id),
    ["legacy-first", "stamped-one", "stamped-three", "legacy-middle"],
    "an unstamped row falls back to physical position + 1 instead of being pushed last",
  );
});

test("canonical context rows interleave by global ranks with unstamped children", () => {
  // Physical rows: t1(0, coord 1), X(1, unstamped -> fallback 2),
  // t2(2, coord 3), S(3, coord 2). The host's global canonical order is
  // t1, X, S, t2; the scoped page holds only X and S in that rank order.
  const runs = [
    { callId: "t1", taskMessageId: "t1-row", taskIndex: 0, taskRank: 0 },
    { callId: "t2", taskMessageId: "t2-row", taskIndex: 2, taskRank: 3 },
  ];
  const pageRows = [
    { ...child("X", undefined, "t2", stamp(10)), announceOrder: undefined },
    child("S", 2, "t2", stamp(20)),
  ];
  const entry = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    detailPage(pageRows, {
      order: "announce",
      messageStart: 1,
      messageEnd: 3,
      context: [task("t1", 1), task("t2", 3)],
      runs,
    }),
    "initial",
    2,
  );
  assert.equal(entry.order, "announce");
  assert.deepEqual(
    subagentHistoryMessages(entry, []).map((row) => row.id),
    ["t1-row", "X", "S", "t2-row"],
    "context ranks and page rank cursors outrank page-array-local fallback indexes",
  );
});
test("a sparse canonical page keeps host order when an unstamped row precedes a stamped one", () => {
  // Physical keys: t1(0, coord 1), S(1, coord 3), X(4, unstamped -> key 5).
  // Global rank order is t1(0), S(2), X(4); the sparse page echoes start=2,
  // end=5 and sends ids [S, X] in that global-rank order. A page-local
  // fallback would give X key 2 and invert the host page to t1, X, S.
  const runs = [
    { callId: "t1", taskMessageId: "t1-row", taskIndex: 0, taskRank: 0 },
  ];
  const pageRows = [
    child("S", 3, "t1", stamp(10)),
    { ...child("X", undefined, "t1", stamp(20)), announceOrder: undefined },
  ];
  const entry = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    detailPage(pageRows, {
      order: "announce",
      messageStart: 2,
      messageEnd: 5,
      context: [task("t1", 1)],
      runs,
    }),
    "initial",
    2,
  );
  assert.equal(entry.order, "announce");
  assert.deepEqual(entry.pages[0].ids, ["S", "X"]);
  assert.deepEqual(
    subagentHistoryMessages(entry, []).map((row) => row.id),
    ["t1-row", "S", "X"],
    "the host page order outranks a page-local fallback for an unstamped row",
  );
});

test("legacy physical reads and mixed-mode answers keep the old cursor space", () => {
  let legacy = createSubagentHistoryEntry("s", "d1", 1);
  legacy = applySubagentHistoryPage(
    legacy,
    detailPage([
      { ...child("a", 2), createdAt: stamp(200) },
      { ...child("b", 1), createdAt: stamp(100) },
    ], { messageStart: 0, messageEnd: 2 }),
    "initial",
    2,
  );
  assert.equal(legacy.order, undefined);
  assert.deepEqual(
    subagentHistoryMessages(legacy, []).map((row) => row.id),
    ["b", "a"],
    "a missing order echo ignores announceOrder and uses physical time order",
  );

  let canonical = createSubagentHistoryEntry("s", "d1", 1);
  canonical = applySubagentHistoryPage(
    canonical,
    detailPage([child("a", 1), child("b", 2)], {
      order: "announce",
      messageStart: 0,
      messageEnd: 2,
    }),
    "initial",
    2,
  );
  const mixed = applySubagentHistoryPage(
    canonical,
    detailPage([{ ...child("legacy", 0, "task-1", stamp(50)), announceOrder: undefined }], {
      messageStart: 0,
      messageEnd: 1,
    }),
    "latest",
    3,
  );
  assert.equal(mixed.order, undefined);
  assert.equal(mixed.pages.length, 1, "rank and physical windows never join");
  assert.deepEqual(
    subagentHistoryMessages(mixed, []).map((row) => row.id),
    ["legacy"],
  );
});
