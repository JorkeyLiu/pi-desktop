/**
 * Canonical announcement order end-to-end in the JS layers.
 *
 * The allocator owns first announcement in Electron main; the shared helpers
 * keep that coordinate through later frames; a canonical scoped page is ordered
 * by the write-once `announceOrder` stamp the desktop path attaches to every
 * row; the delegate renderer sorts by that one coordinate and decides Task
 * prompt visibility in the page's own cursor space. A row without a stamp keeps
 * the host array order, which is the explicit legacy/native path.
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

const child = (id, order, parent = "task-1", createdAt = stamp((order ?? 0) * 10)) => ({
  id,
  role: "assistant",
  content: id,
  parentToolCallId: parent,
  ...(order === undefined ? {} : { announceOrder: order }),
  createdAt,
  status: "complete",
});

const task = (callId, order, createdAt = stamp((order ?? 0) * 10)) => ({
  id: `${callId}-row`,
  role: "tool",
  toolName: "Task",
  toolCallId: callId,
  toolArgs: { prompt: "delegate" },
  toolResult: { details: { delegationId: "d1" } },
  content: "delegated",
  ...(order === undefined ? {} : { announceOrder: order }),
  createdAt,
  status: "complete",
});

const toolChild = (id, order, parent = "task-1", createdAt = stamp((order ?? 0) * 10 + 5)) => ({
  id,
  role: "tool",
  toolName: "Read",
  toolCallId: `${id}-call`,
  parentToolCallId: parent,
  content: id,
  ...(order === undefined ? {} : { announceOrder: order }),
  createdAt,
  toolStatus: "completed",
});

const streamingChild = (id, order, createdAt = stamp(900), parent = "task-1") => ({
  id,
  role: "assistant",
  content: id,
  parentToolCallId: parent,
  ...(order === undefined ? {} : { announceOrder: order }),
  createdAt,
  status: "streaming",
});

const taskRun = (callId, taskIndex, taskRank, extra = {}) => ({
  callId,
  taskMessageId: `${callId}-row`,
  taskIndex,
  taskRank,
  ...extra,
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

test("canonical scoped pages sort parallel completions by stamp, not finish order", () => {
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

  // Even a completion-inverted live tail cannot move a stamped row: the
  // write-once coordinate, not live arrival order, owns the position.
  const invertedLive = [child("b", 3, "task-1", stamp(30)), child("a", 2, "task-1", stamp(20))];
  assert.deepEqual(
    subagentHistoryMessages(entry, invertedLive).map((row) => row.id),
    ["task-1-row", "a", "b"],
  );
});

test("repeated failed resumes and a successful third run use canonical Task ranks", () => {
  const runs = [
    taskRun("1", 0, 0),
    taskRun("2", 1, 1),
    taskRun("3", 2, 2, { firstChildIndex: 3, firstChildRank: 3 }),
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

test("a sparse multi-run page orders by the announcement stamp, not page-local order", () => {
  // Two runs on one sparse page. Out-of-scope rows leave gaps in the host's
  // global order (t1 Task 0, A 1, t2 Task 3, B 4, C 5), but the selected rows'
  // own write-once stamps keep their relative order. Folding page rows into a
  // dense `start + index` rank puts t2 below B; one stamp comparator does not.
  const runs = [
    taskRun("t1", 0, 0, { firstChildIndex: 1, firstChildRank: 1 }),
    taskRun("t2", 2, 3, { firstChildIndex: 3, firstChildRank: 4 }),
  ];
  const entry = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    detailPage(
      [child("A", 4, "t1", stamp(10)), child("B", 21, "t2", stamp(20)), child("C", 22, "t1", stamp(30))],
      {
        order: "announce",
        messageStart: 1,
        messageEnd: 6,
        context: [task("t1", 1), task("t2", 20)],
        runs,
      },
    ),
    "initial",
    2,
  );
  assert.deepEqual(
    subagentHistoryMessages(entry, []).map((row) => row.id),
    ["t1-row", "A", "t2-row", "B", "C"],
  );
});

test("a pending row outside the current live array keeps its stamp", () => {
  // The row lives in `entry.messages` but the current live array does not name
  // it. It still carries the coordinate it was announced with, so it keeps its
  // place instead of freezing the whole view into array order.
  const pending = child("L", 5, "t1", stamp(50));
  const entry = {
    ...applySubagentHistoryPage(
      createSubagentHistoryEntry("s", "d1", 1),
      detailPage(
        [child("A", 4, "t1", stamp(10)), child("B", 21, "t2", stamp(20)), child("C", 22, "t1", stamp(30))],
        {
          order: "announce",
          messageStart: 1,
          messageEnd: 6,
          context: [task("t1", 1), task("t2", 20)],
        },
      ),
      "initial",
      2,
    ),
    messages: [child("A", 4, "t1", stamp(10)), pending, child("B", 21, "t2", stamp(20)), child("C", 22, "t1", stamp(30))],
    livePending: [pending],
  };
  assert.deepEqual(
    subagentHistoryMessages(entry, []).map((row) => row.id),
    ["t1-row", "A", "L", "t2-row", "B", "C"],
  );
});

test("a live-only row is placed by its stamp, not the post-upsert tail", () => {
  // The live frame names L between t1 and t2. Upserting it onto the merged tail
  // hides that neighbour slot; the write-once stamp does not, and the reopened
  // page (which holds L) is the oracle for the view.
  const page = (messages) =>
    detailPage(messages, {
      order: "announce",
      messageStart: 1,
      messageEnd: 6,
      context: [task("t1", 1), task("t2", 20)],
      runs: [taskRun("t1", 0, 0), taskRun("t2", 2, 3)],
    });
  const entry = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    page([
      child("A", 4, "t1", stamp(10)),
      child("B", 21, "t2", stamp(20)),
      child("C", 22, "t1", stamp(30)),
    ]),
    "initial",
    2,
  );
  const live = [
    child("A", 4, "t1", stamp(10)),
    task("t1", 1),
    streamingChild("L", 5, stamp(900), "t1"),
    task("t2", 20),
    child("B", 21, "t2", stamp(20)),
    child("C", 22, "t1", stamp(30)),
  ];
  const expected = ["t1-row", "A", "L", "t2-row", "B", "C"];
  assert.deepEqual(subagentHistoryMessages(entry, live).map((row) => row.id), expected);

  const reopened = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    page([
      child("A", 4, "t1", stamp(10)),
      child("L", 5, "t1", stamp(15)),
      child("B", 21, "t2", stamp(20)),
      child("C", 22, "t1", stamp(30)),
    ]),
    "initial",
    2,
  );
  assert.deepEqual(
    subagentHistoryMessages(reopened, []).map((row) => row.id),
    expected,
    "the live view and the reopened page agree on L's slot",
  );
});

test("a canonical page interleaves stamped tool and assistant live rows", () => {
  // Tool and assistant rows share the one announcement coordinate, so a live
  // tool call between two assistant messages lands where the reopened page
  // puts it.
  const entry = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    detailPage([child("intro", 39), child("text", 41)], {
      order: "announce",
      messageStart: 38,
      messageEnd: 41,
      context: [task("task-1", 38)],
      runs: [taskRun("task-1", 37, 37)],
    }),
    "initial",
    2,
  );
  const toolLive = toolChild("tool-live", 42);
  const assistantLive = streamingChild("assistant-live", 43);
  const expected = ["task-1-row", "intro", "text", "tool-live", "assistant-live"];
  assert.deepEqual(
    subagentHistoryMessages(entry, [toolLive, assistantLive]).map((row) => row.id),
    expected,
  );

  const reopened = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    detailPage(
      [child("intro", 39), child("text", 41), toolChild("tool-live", 42), child("assistant-live", 43)],
      {
        order: "announce",
        messageStart: 38,
        messageEnd: 42,
        context: [task("task-1", 38)],
        runs: [taskRun("task-1", 37, 37)],
      },
    ),
    "initial",
    2,
  );
  assert.deepEqual(
    subagentHistoryMessages(reopened, []).map((row) => row.id),
    expected,
    "the live interleave and the reopened page agree",
  );
});

test("a live replay cannot move a durable row to a conflicting stamp", () => {
  const entry = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    detailPage([child("a", 4), child("b", 21)], {
      order: "announce",
      messageStart: 1,
      messageEnd: 3,
      context: [task("t1", 1)],
    }),
    "initial",
    2,
  );
  assert.deepEqual(
    subagentHistoryMessages(entry, [child("a", 99), child("b", 2)]).map((row) => row.id),
    ["t1-row", "a", "b"],
  );
});

test("an announce view without a complete stamp set keeps the host array order", () => {
  // A native/remote writer or a pre-stamp legacy row carries no coordinate.
  // The host array is then the only stated order, and it is kept verbatim:
  // no page cursor, page-local index, or createdAt interpolation is applied.
  const entry = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    detailPage(
      [
        { ...child("legacy-first", 0, "task-1", stamp(10)), announceOrder: undefined },
        child("stamped-one", 1, "task-1", stamp(20)),
      ],
      {
        order: "announce",
        messageStart: 0,
        messageEnd: 2,
        context: [{ ...task("t1", 1), announceOrder: undefined }],
      },
    ),
    "initial",
    2,
  );
  assert.deepEqual(
    subagentHistoryMessages(entry, []).map((row) => row.id),
    ["t1-row", "legacy-first", "stamped-one"],
    "an incomplete coordinate set falls back to the host's own array order",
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

test("an owned child-steer user row sorts by its stamp with the canonical rows", () => {
  // A delegate's steering turn is a user row, not a reply: once it carries the
  // same write-once stamp it must take its place in the one comparator instead
  // of making the whole view fall back to array order.
  const user = (id, order, parent = "t1") => ({
    id,
    role: "user",
    content: id,
    parentToolCallId: parent,
    announceOrder: order,
    createdAt: stamp(order * 10),
    status: "complete",
  });
  const entry = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    detailPage(
      [child("A", 4, "t1", stamp(10)), user("U", 15), child("B", 21, "t2", stamp(20))],
      {
        order: "announce",
        messageStart: 1,
        messageEnd: 6,
        context: [task("t1", 1), task("t2", 20)],
        runs: [taskRun("t1", 0, 0), taskRun("t2", 2, 3)],
      },
    ),
    "initial",
    2,
  );
  assert.deepEqual(
    subagentHistoryMessages(entry, []).map((row) => row.id),
    ["t1-row", "A", "U", "t2-row", "B"],
  );
});
