/**
 * Canonical announcement order end-to-end in the JS layers.
 *
 * The allocator owns first announcement in Electron main; the shared helpers
 * keep that coordinate through later frames; a canonical scoped page is ordered
 * by the write-once `announceOrder` stamp the desktop path attaches to every
 * row; the delegate renderer sorts by that one coordinate and builds one
 * transcript from the visible projection, where a prompt follows its children.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { slotSsr } from "./helpers/slot-ssr.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const {
  announceOrderFromEnvelope,
  insertMessageByAnnouncementOrder,
  preserveAnnounceOrder,
  sortMessagesByAnnouncementOrder,
  tagMessageAnnounceOrder,
} = await import("@pi-desktop/shared");
const {
  tagProjectedMessageAnnouncement,
  upsertLiveSessionMessage,
} = await import("../src/lib/session-transcript.ts");
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const { snapshotSequenceOf } = await import("../src/lib/snapshot-collections.ts");
const { createAnnouncementAllocator } = await import(
  "../electron/main/runtime/announcement-order.ts"
);
const {
  applySubagentHistoryPage,
  createSubagentHistoryEntry,
  subagentHistoryMessages,
  subagentHistoryTranscript,
  subagentLiveActivityRows,
} = await import("../src/lib/subagent-history.ts");
const { subagentTranscriptIndex } = await import("../src/lib/subagent-index.ts");
const { collectLiveDelegationEntries } = await import(
  "../src/lib/live-delegation-entries.ts"
);
const { delegationRoster, subagentOutcome, taskWaitLifecycle } = await import(
  "../src/lib/subagent-topology.ts"
);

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

const child = (id, order, parent = "task-1", createdAt = stamp((order ?? 0) * 10), contextAnchor) => ({
  id,
  role: "assistant",
  content: id,
  parentToolCallId: parent,
  ...(order === undefined ? {} : { announceOrder: order }),
  ...(contextAnchor === undefined ? {} : { contextAnchor }),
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


const toolChild = (id, order, parent = "task-1", createdAt = stamp((order ?? 0) * 10 + 5), contextAnchor) => ({
  id,
  role: "tool",
  toolName: "Read",
  toolCallId: `${id}-call`,
  parentToolCallId: parent,
  content: id,
  ...(order === undefined ? {} : { announceOrder: order }),
  ...(contextAnchor === undefined ? {} : { contextAnchor }),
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

const visiblePromptCallIds = (entry, live = []) =>
  subagentHistoryTranscript(entry, live, "d1")?.turns
    .filter((turn) => turn.showPrompt)
    .map((turn) => turn.callId) ?? [];

test("run ranks stay paging metadata while prompts follow visible children", () => {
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
    context: [task("1", 0), task("2", 1), task("3", 2)],
    messages: [child("1-c", 0, "1"), child("2-c", 1, "2"), child("3-c", 3, "3")],
  };
  assert.deepEqual(
    visiblePromptCallIds(entry),
    ["1", "2", "3"],
    "a following window draws every child and every matching prompt",
  );

  // A historical window shows the prompt of the run whose child it actually
  // holds. The firstChildRank is still paging metadata, not the visibility
  // switch: the same rank with no visible child draws no orphan prompt.
  const historical = {
    ...entry,
    pages: [{ start: 2, end: 4, ids: ["3-c"] }],
    hasMoreAfter: true,
  };
  assert.deepEqual(visiblePromptCallIds(historical), ["3"]);
  const noChildren = { ...historical, pages: [{ start: 2, end: 4, ids: [] }] };
  assert.deepEqual(
    visiblePromptCallIds(noChildren),
    [],
    "an empty window draws no prompt even when a rank is inside it",
  );
  const zeroChildTail = {
    ...historical,
    hasMoreAfter: false,
    messages: [],
    runs: [{ ...runs[2], firstChildIndex: undefined, firstChildRank: undefined }],
  };
  assert.equal(
    subagentHistoryTranscript(zeroChildTail, [], "d1")?.turns.length,
    0,
    "a run with no child has no prompt to attach to",
  );
  assert.equal(zeroChildTail.runs[0].firstChildRank, undefined);
});

test("a prompt attaches to its own run's visible child, never to another run's", () => {
  const resumed = {
    ...task("2", 1),
    toolArgs: { prompt: "resume", resume: "1" },
  };
  const entry = {
    ...createSubagentHistoryEntry("s", "d1", 1),
    order: "announce",
    scoped: true,
    pages: [{ start: 0, end: 2, ids: ["1-c"] }],
    hasMoreAfter: true,
    context: [task("1", 0), resumed],
    messages: [child("1-c", 0, "1"), child("2-c", 1, "2")],
  };
  assert.deepEqual(
    subagentHistoryTranscript(entry, [], "d1")?.turns.map((turn) => ({
      callId: turn.callId,
      showPrompt: turn.showPrompt,
      rows: turn.rows.map((row) => row.message.id),
    })),
    [{ callId: "1", showPrompt: true, rows: ["1-c"] }],
    "only the run whose child is in the projection keeps a prompt-bearing turn",
  );
});

test("a live streaming child makes its Task prompt visible outside the history window", () => {
  const entry = {
    ...createSubagentHistoryEntry("s", "d1", 1),
    order: "announce",
    scoped: true,
    pages: [{ start: 72, end: 163, ids: [] }],
    hasMoreAfter: true,
    context: [task("d-task", 389)],
    runs: [taskRun("d-task", 389, 389, { firstChildIndex: 391, firstChildRank: 391 })],
  };
  const live = [streamingChild("live-child", 850, stamp(950), "d-task")];
  assert.deepEqual(
    subagentLiveActivityRows(entry, live, "d1", new Set()).map((row) => row.id),
    ["live-child"],
    "the run's child is on screen in the live projection",
  );
  assert.deepEqual(
    visiblePromptCallIds(entry, live),
    ["d-task"],
    "a visible child of the run, not its firstChildRank, decides the prompt",
  );
  assert.deepEqual(
    visiblePromptCallIds(entry, []),
    [],
    "a child that settles without entering the window takes its prompt away",
  );
});

test("an empty streaming child is not a visible child of its run", () => {
  const entry = {
    ...createSubagentHistoryEntry("s", "d1", 1),
    order: "announce",
    scoped: true,
    pages: [{ start: 72, end: 163, ids: [] }],
    hasMoreAfter: true,
    context: [task("d-task", 389)],
    runs: [taskRun("d-task", 389, 389, { firstChildIndex: 391, firstChildRank: 391 })],
  };
  const silent = streamingChild("silent-child", 850, stamp(950), "d-task");
  silent.content = "";
  const live = [silent];
  assert.deepEqual(
    subagentLiveActivityRows(entry, live, "d1", new Set()).map((row) => row.id),
    ["silent-child"],
    "the message is live activity",
  );
  assert.deepEqual(
    subagentHistoryTranscript(entry, live, "d1")?.turns,
    [],
    "a streaming child with no renderable row leaves no turn and no orphan prompt",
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

test("shared announcement sort orders a fully stamped window and keeps a mixed window verbatim", () => {
  const rows = [child("c", 30), child("a", 10), child("b", 20)];
  assert.deepEqual(
    sortMessagesByAnnouncementOrder(rows).map((row) => row.id),
    ["a", "b", "c"],
  );
  const mixed = [child("newer", 50), { ...child("legacy", 0), announceOrder: undefined }, child("older", 5)];
  assert.deepEqual(
    sortMessagesByAnnouncementOrder(mixed).map((row) => row.id),
    ["newer", "legacy", "older"],
    "an incomplete coordinate set keeps the incoming array order",
  );
  assert.deepEqual(
    insertMessageByAnnouncementOrder(rows, child("late", 15)).map((row) => row.id),
    ["c", "a", "late", "b"],
    "insertion scans only the stamped tail it passes",
  );
  assert.deepEqual(
    insertMessageByAnnouncementOrder(mixed, child("stamped", 1)).map((row) => row.id),
    ["newer", "legacy", "stamped", "older"],
    "an unstamped row is a barrier: a stamped insert never crosses it",
  );
  assert.deepEqual(
    insertMessageByAnnouncementOrder(rows, { ...child("plain", 0), announceOrder: undefined }).map((row) => row.id),
    ["c", "a", "b", "plain"],
    "a coordinateless row keeps arrival order at the tail",
  );
});

test("reverse-arrival live inserts project a waiting tool before the steering user boundary", async (t) => {
  const ssr = await slotSsr(t);
  const row = (id, role, order, extra = {}) => ({
    id, role, content: id, createdAt: stamp(order * 10), announceOrder: order, ...extra,
  });
  let messages = [];
  messages = upsertLiveSessionMessage(messages, row("first-user", "user", 1));
  messages = upsertLiveSessionMessage(messages, row("intro", "assistant", 2));
  // Turn A delegates first; the child is still running when the wait ends.
  messages = upsertLiveSessionMessage(messages, row("task", "tool", 3, {
    content: "",
    toolName: "Task",
    toolCallId: "task-call",
    toolStatus: "success",
    toolArgs: { agent: "manifestor", task: "Investigate" },
    toolResult: {
      details: { delegationId: "delegate-1", status: "running", startedAt: 1000 },
    },
  }));
  // The steering user row reaches the live transcript before the withheld
  // TaskWait completion row, which carries the earlier tool_start coordinate.
  const { announceOrder: _unstamped, ...steerRow } = row("steer", "user", 20, { steering: true });
  const steering = tagProjectedMessageAnnouncement(
    steerRow,
    { announceOrder: 20 },
  );
  assert.equal(steering.announceOrder, 20, "a top-level user row carries its envelope coordinate live");
  assert.equal(steering.parentToolCallId, undefined, "stamping adds no ownership metadata");
  messages = upsertLiveSessionMessage(messages, steering);
  messages = upsertLiveSessionMessage(messages, row("wait", "tool", 5, {
    content: "",
    toolName: "TaskWait",
    toolCallId: "wait-call",
    toolStatus: "success",
    toolArgs: { delegationIds: ["delegate-1"], timeoutMs: 300_000 },
    toolResult: {
      content: [{ type: "text", text: "Subagents are still running." }],
      details: {
        status: "interrupted",
        delegationIds: ["delegate-1"],
        delegations: [
          { delegationId: "delegate-1", agent: "manifestor", status: "running", startedAt: 1000 },
        ],
      },
    },
  }));
  messages = upsertLiveSessionMessage(messages, row("reply", "assistant", 21));
  assert.deepEqual(
    messages.map((entry) => entry.id),
    ["first-user", "intro", "task", "wait", "steer", "reply"],
  );
  const third = buildTranscriptEntries(messages).entries;
  assert.deepEqual(
    third.map((entry) => entry.kind),
    ["message", "assistant-turn", "message", "assistant-turn"],
  );
  // The steering user row opens Turn B; the interrupted wait stays in Turn A.
  assert.equal(third[2].message.id, "steer");
  const activity = third[1].parts.flatMap((part) =>
    part.kind === "activity" ? part.items.map((item) => item.message.id) : []);
  assert.ok(activity.includes("wait"), "the withheld completion stays in the turn it closed");
  assert.ok(activity.includes("task"), "the delegation that was waited on stays in Turn A");

  const taskMessage = messages.find((entry) => entry.id === "task");
  const waitMessage = messages.find((entry) => entry.id === "wait");
  assert.deepEqual(
    taskWaitLifecycle(waitMessage),
    { kind: "interrupted" },
    "the wait's backend lifecycle is the interruption, not a transport error",
  );
  assert.deepEqual(
    delegationRoster(waitMessage),
    [{ delegationId: "delegate-1", agentName: "manifestor", status: "running" }],
    "the interrupted wait still reports its delegate as running",
  );
  assert.equal(
    subagentOutcome(taskMessage),
    "running",
    "the delegation card outcome stays running across the steering boundary",
  );

  // The rendered transcript agrees with the projection: the wait row prints
  // the interrupted badge (chat.subagentWaitInterrupted in the shipped en
  // catalog) before the steering user row, and the delegation card above it
  // still reads as the running child.
  const { TranscriptHistory } = await ssr.load(
    "/src/features/chat/transcript/AssistantTurn.tsx",
  );
  const history = third.slice(0, -1);
  const html = ssr.render(createElement(TranscriptHistory, {
    entries: snapshotSequenceOf(history),
    isRunning: true,
    liveDelegations: collectLiveDelegationEntries(history, third.at(-1), true),
  }));
  const badgeAt = html.indexOf("Wait interrupted · still working");
  assert.ok(badgeAt >= 0, `the wait row rendered no interrupted badge:\n${html}`);
  assert.ok(
    badgeAt < html.indexOf("steer"),
    "the interrupted wait renders before the steering user row that opens Turn B",
  );
  assert.match(html, /data-outcome="running"/, "the delegation card stays running");
  assert.match(html, /class="subagent-task-status"[^>]*>Running</);
});

test("a late child steering row takes its coordinate slot in the delegate view", () => {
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
    detailPage([child("A", 4, "t1", stamp(10)), child("B", 21, "t2", stamp(20))], {
      order: "announce",
      messageStart: 1,
      messageEnd: 6,
      context: [task("t1", 1), task("t2", 20)],
      runs: [taskRun("t1", 0, 0), taskRun("t2", 2, 3)],
    }),
    "initial",
    2,
  );
  // The live array names the steering row last; its coordinate places it
  // between A and B, not at the tail.
  const live = [child("B", 21, "t2", stamp(20)), user("U", 15), child("A", 4, "t1", stamp(10))];
  assert.deepEqual(
    subagentHistoryMessages(entry, live).map((entryRow) => entryRow.id),
    ["t1-row", "A", "U", "t2-row", "B"],
  );
  // The same late row in the parent's live array is placed by the shared
  // insert helper instead of tail-appended.
  const parentLive = [child("A", 4, "t1", stamp(10)), child("B", 21, "t2", stamp(20))];
  assert.deepEqual(
    upsertLiveSessionMessage(parentLive, user("U", 15)).map((entryRow) => entryRow.id),
    ["A", "U", "B"],
  );
});

test("restart-unseeded allocator stamps a resume below stamped history, but the insert guard keeps it at the tail", () => {
  // Main-process restart: a fresh allocator has issued nothing (next=1). The
  // durable history already carries dense coordinates 1..41. If a seed is
  // missed (older host / bypass), the resume row reuses coordinate 1 — a
  // duplicate of the first historical row — yet it is the newest physical
  // row (created after every historical row), so it must not jump to the top.
  const history = [
    task("call-1", 1, stamp(10)),
    ...Array.from({ length: 40 }, (_, index) =>
      child(`h${index + 2}`, index + 2, "call-1", stamp((index + 2) * 10)),
    ),
  ];
  const allocator = createAnnouncementAllocator();
  const stamped = allocator.attach({
    sessionId: "s",
    ts: 9999,
    event: { type: "tool_start", toolCallId: "call-2", name: "Task" },
  });
  assert.equal(stamped.announceOrder, 1, "an unseeded restart allocator reuses small coordinates");
  const resume = {
    ...task("call-2", stamped.announceOrder, stamp(9000)),
    toolArgs: { prompt: "resume", resume: "d1" },
    toolResult: { details: { delegationId: "d2", status: "running", resumedFrom: "d1" } },
  };
  const merged = upsertLiveSessionMessage(history, resume);
  assert.equal(merged.at(-1).id, "call-2-row", "the newest physical row stays at the tail");
  assert.equal(merged[0].id, "call-1-row", "the first historical row keeps the top slot");
  assert.equal(
    subagentTranscriptIndex(merged).latestCallId("d1"),
    "call-2",
    "chain latest follows the physical tail, not the reused coordinate",
  );
});

test("seeded restart allocator stamps a resume above stamped history and it lands at the tail", () => {
  const history = [
    task("call-1", 1, stamp(10)),
    ...Array.from({ length: 40 }, (_, index) =>
      child(`h${index + 2}`, index + 2, "call-1", stamp((index + 2) * 10)),
    ),
  ];
  const allocator = createAnnouncementAllocator();
  allocator.seed("s", 42);
  const stamped = allocator.attach({
    sessionId: "s",
    ts: 9999,
    event: { type: "tool_start", toolCallId: "call-2", name: "Task" },
  });
  assert.equal(stamped.announceOrder, 42);
  assert.ok(stamped.announceOrder > 41);
  const resume = {
    ...task("call-2", stamped.announceOrder, stamp(9000)),
    toolArgs: { prompt: "resume", resume: "d1" },
    toolResult: { details: { delegationId: "d2", status: "running", resumedFrom: "d1" } },
  };
  const merged = upsertLiveSessionMessage(history, resume);
  assert.deepEqual(merged.slice(-2).map((row) => row.id), ["h41", "call-2-row"]);
  assert.equal(subagentTranscriptIndex(merged).latestCallId("d1"), "call-2");
  assert.equal(subagentTranscriptIndex(merged).latestDelegationId("d1"), "d2");
});

test("guard does not pull a withheld completion out of its own coordinate slot", () => {
  // A late completion created after the tail but carrying a unique
  // non-duplicate coordinate inside the window must keep its coordinate
  // slot — neither tail-appended by the guard nor lifted to the window top.
  const rows = [
    { id: "r4", role: "assistant", content: "", createdAt: stamp(40), announceOrder: 4 },
    { id: "r21", role: "assistant", content: "", createdAt: stamp(210), announceOrder: 21 },
  ];
  const withheld = {
    id: "r15",
    role: "assistant",
    content: "",
    createdAt: stamp(9000),
    announceOrder: 15,
  };
  const inserted = insertMessageByAnnouncementOrder(rows, withheld);
  assert.deepEqual(
    inserted.map((row) => row.id),
    ["r4", "r15", "r21"],
    "a unique in-window coordinate keeps its slot despite a late createdAt",
  );
});

test("guard does not fire when createdAt is missing: a duplicate coordinate takes its slot", () => {
  // The guard requires both rows' createdAt; without them a duplicate
  // coordinate insert falls back to the plain coordinate-slot behavior
  // instead of being tail-appended as if it were a reused seed number.
  const rows = [
    { id: "r3", role: "assistant", content: "", announceOrder: 3 },
    { id: "r10", role: "assistant", content: "", announceOrder: 10 },
  ];
  const dup = { id: "dup3", role: "assistant", content: "", announceOrder: 3 };
  const inserted = insertMessageByAnnouncementOrder(rows, dup);
  assert.deepEqual(
    inserted.map((row) => row.id),
    ["r3", "dup3", "r10"],
    "no createdAt on either side: coordinate slot wins, no tail-append",
  );
});

test("turn-segment coordinates keep a late-announced tool row in its turn, before the steering row", async (t) => {
  const ssr = await slotSsr(t);
  // Mint with the real allocator in announcement order: the turn opens, the
  // steering row is sent during it, and only afterwards does the current
  // turn's tool row get its first frame (tool_prepare). Under turn-segment
  // minting the tool row still carries a coordinate inside its turn's
  // segment — before the steering row — instead of landing in the next turn.
  const allocator = createAnnouncementAllocator();
  const attachFull = (turnId, message, contextInputId) => {
    const envelope = allocator.attach({
      sessionId: "s",
      ...(turnId ? { turnId } : {}),
      ts: 1000,
      ...(contextInputId ? { contextInputId } : {}),
      event: { type: "message_start", message },
    });
    return { ao: envelope.announceOrder, anchor: envelope.contextAnchor };
  };
  const prompt = attachFull(undefined, {
    id: "first-user", role: "user", content: "first-user", createdAt: stamp(10),
  });
  const intro = attachFull("turn-a", {
    id: "intro", role: "assistant", content: "intro", createdAt: stamp(20),
  }, "message:first-user");
  const steer = attachFull("turn-a", {
    id: "steer", role: "user", content: "steer", steering: true, createdAt: stamp(30),
  });
  const waitEnv = allocator.attach({
    sessionId: "s",
    turnId: "turn-a",
    ts: 1000,
    contextInputId: "message:first-user",
    event: { type: "tool_prepare", toolCallId: "wait-call", toolName: "TaskWait" },
  });
  const reply = attachFull("turn-b", {
    id: "reply", role: "assistant", content: "reply", createdAt: stamp(40),
  }, "message:steer");
  const promptAo = prompt.ao, steerAo = steer.ao;
  assert.ok(waitEnv.announceOrder > steerAo, "dense mint: the late tool row stamps after the steering row");
  assert.equal(intro.anchor, promptAo, "G1 generation freezes on the first input");
  assert.equal(waitEnv.contextAnchor, promptAo, "the late tool row binds the pre-delivery generation anchor");
  assert.ok(waitEnv.contextAnchor < steerAo, "tuple (anchor, order) keeps the late tool row above the steering row");
  assert.equal(reply.anchor, steerAo, "the next generation freezes on the steering input");

  const row = (id, role, order, createdAt, extra = {}) => ({
    id, role, content: id, createdAt, announceOrder: order, ...extra,
  });
  let messages = [];
  messages = upsertLiveSessionMessage(messages, row("first-user", "user", promptAo, stamp(10)));
  messages = upsertLiveSessionMessage(messages, row("intro", "assistant", intro.ao, stamp(20), { contextAnchor: intro.anchor }));
  // The steering row reaches the live transcript before the tool row, whose
  // first frame (and physical arrival) is later still.
  messages = upsertLiveSessionMessage(messages, row("steer", "user", steerAo, stamp(30), { steering: true }));
  messages = upsertLiveSessionMessage(messages, row("wait", "tool", waitEnv.announceOrder, stamp(900), { contextAnchor: waitEnv.contextAnchor,
    content: "",
    toolName: "TaskWait",
    toolCallId: "wait-call",
    toolStatus: "success",
    toolArgs: { delegationIds: ["delegate-1"], timeoutMs: 300_000 },
    toolResult: {
      content: [{ type: "text", text: "Subagents are still running." }],
      details: {
        status: "interrupted",
        delegationIds: ["delegate-1"],
        delegations: [
          { delegationId: "delegate-1", agent: "manifestor", status: "running", startedAt: 1000 },
        ],
      },
    },
  }));
  messages = upsertLiveSessionMessage(messages, row("reply", "assistant", reply.ao, stamp(40), { contextAnchor: reply.anchor }));
  assert.deepEqual(
    messages.map((entry) => entry.id),
    ["first-user", "intro", "wait", "steer", "reply"],
    "the tool row sorts into the previous turn, ahead of the steering row",
  );
  const third = buildTranscriptEntries(messages).entries;
  assert.deepEqual(
    third.map((entry) => entry.kind),
    ["message", "assistant-turn", "message", "assistant-turn"],
  );
  // The steering user row opens the next turn; the wait stays in the turn it closed.
  assert.equal(third[2].message.id, "steer");
  const activity = third[1].parts.flatMap((part) =>
    part.kind === "activity" ? part.items.map((item) => item.message.id) : []);
  assert.ok(activity.includes("wait"), "the late tool row stays in the turn it belongs to");

  // The rendered transcript keeps the interrupted badge on the wait row,
  // before the steering user row that opens the next turn.
  const { TranscriptHistory } = await ssr.load(
    "/src/features/chat/transcript/AssistantTurn.tsx",
  );
  const history = third.slice(0, -1);
  const html = ssr.render(createElement(TranscriptHistory, {
    entries: snapshotSequenceOf(history),
    isRunning: true,
    liveDelegations: collectLiveDelegationEntries(history, third.at(-1), true),
  }));
  const badgeAt = html.indexOf("Wait interrupted · still working");
  assert.ok(badgeAt >= 0, `the wait row rendered no interrupted badge:\n${html}`);
  assert.ok(
    badgeAt < html.indexOf("steer"),
    "the interrupted wait renders before the steering user row that opens the next turn",
  );
});


test("same-turn post-steering generation sorts below the steering row, pre-delivery tool stays above", () => {
  // Real frame order of the agent loop under one durable turnId: G1 starts,
  // steering is echoed mid-generation, G1's tool frames announce, the turn
  // boundary drains the steering into context (the drained user frame is
  // ignored by the runtime and never reaches this allocator), then the next
  // generation G2 starts under the SAME turnId. Every frame goes through the
  // real allocator's attach, exactly as Electron main's announceAndEmit does.
  const allocator = createAnnouncementAllocator();
  const attach = (event, turnId, contextInputId) =>
    allocator.attach({
      sessionId: "s",
      ...(turnId ? { turnId } : {}),
      ts: 1000,
      ...(contextInputId ? { contextInputId } : {}),
      event,
    });
  const ts = (ms) => stamp(ms);

  // Ordinary prompt row (no turnId: global mint).
  const promptAo = attach({
    type: "message_start",
    message: { id: "first-user", role: "user", content: "first-user", createdAt: ts(10) },
  }).announceOrder;
  // G1 generation freezes on the first input.
  const introEnv = attach({
    type: "message_start",
    message: { id: "intro", role: "assistant", content: "intro", createdAt: ts(20) },
  }, "turn-a", "message:first-user");
  attach({
    type: "message_update",
    message: { id: "intro", role: "assistant", content: "intro…", createdAt: ts(20) },
  }, "turn-a", "message:first-user");
  // Steering echo frames, stamped while G1 is still generating. The echo
  // itself carries no generation freeze.
  const steerMessage = {
    id: "steer", role: "user", content: "steer", steering: true, createdAt: ts(30),
  };
  const steerAo = attach({ type: "message_start", message: steerMessage }, "turn-a").announceOrder;
  attach({
    type: "message_end",
    message: steerMessage,
    precedingAssistant: { id: "intro", role: "assistant", content: "intro…", createdAt: ts(20) },
  }, "turn-a");
  // G1's tool row announces only now — after the steering stamp, still
  // frozen on the pre-delivery input, so its tuple sorts above the steer.
  const waitEnv = attach(
    { type: "tool_prepare", toolCallId: "wait-call", toolName: "TaskWait" },
    "turn-a",
    "message:first-user",
  );
  attach({ type: "tool_start", toolCallId: "wait-call", toolName: "TaskWait", args: {} }, "turn-a", "message:first-user");
  attach({ type: "tool_end", toolCallId: "wait-call", result: "done" }, "turn-a", "message:first-user");
  // G2 generation freezes on the delivered steering input.
  const replyEnv = attach({
    type: "message_start",
    message: { id: "reply", role: "assistant", content: "reply", createdAt: ts(40) },
  }, "turn-a", "message:steer");
  attach({
    type: "message_update",
    message: { id: "reply", role: "assistant", content: "reply…", createdAt: ts(40) },
  }, "turn-a", "message:steer");
  const todoEnv = attach(
    { type: "tool_prepare", toolCallId: "todo-call", toolName: "TodoWrite" },
    "turn-a",
    "message:steer",
  );
  attach({ type: "tool_end", toolCallId: "todo-call", result: "done" }, "turn-a", "message:steer");
  attach({
    type: "message_end",
    message: { id: "reply", role: "assistant", content: "reply", createdAt: ts(40) },
  }, "turn-a", "message:steer");

  assert.equal(introEnv.contextAnchor, promptAo);
  assert.equal(waitEnv.contextAnchor, promptAo, "pre-delivery tool binds G1's frozen input");
  assert.ok(waitEnv.announceOrder > steerAo, "dense mint stamps the late tool after the steering row");
  assert.equal(replyEnv.contextAnchor, steerAo, "post-delivery generation freezes on the steering input");
  assert.equal(todoEnv.contextAnchor, steerAo);
  assert.ok(replyEnv.announceOrder < todoEnv.announceOrder);

  const row = (id, role, order, createdAt, extra = {}) => ({
    id, role, content: id, createdAt, announceOrder: order, ...extra,
  });
  // Physical arrival (the defect's arrival order): the steering row lands
  // before the late G1 tool row, and G2 rows land last.
  let messages = [];
  messages = upsertLiveSessionMessage(messages, row("first-user", "user", promptAo, ts(10)));
  messages = upsertLiveSessionMessage(messages, row("intro", "assistant", introEnv.announceOrder, ts(20), { contextAnchor: introEnv.contextAnchor }));
  messages = upsertLiveSessionMessage(messages, row("steer", "user", steerAo, ts(30), { steering: true }));
  messages = upsertLiveSessionMessage(messages, row("wait", "tool", waitEnv.announceOrder, ts(900), {
    contextAnchor: waitEnv.contextAnchor,
    content: "",
    toolName: "TaskWait",
    toolCallId: "wait-call",
    toolStatus: "success",
    toolArgs: { delegationIds: ["delegate-1"], timeoutMs: 300_000 },
    toolResult: {
      content: [{ type: "text", text: "Subagents are still running." }],
      details: {
        status: "interrupted",
        delegationIds: ["delegate-1"],
      },
    },
  }));
  messages = upsertLiveSessionMessage(messages, row("reply", "assistant", replyEnv.announceOrder, ts(40), { contextAnchor: replyEnv.contextAnchor }));
  messages = upsertLiveSessionMessage(messages, row("todo", "tool", todoEnv.announceOrder, ts(50), {
    contextAnchor: todoEnv.contextAnchor,
    toolName: "TodoWrite",
    toolCallId: "todo-call",
    toolStatus: "success",
    toolArgs: { todos: [] },
    toolResult: "done",
  }));
  assert.deepEqual(
    messages.map((entry) => entry.id),
    ["first-user", "intro", "wait", "steer", "reply", "todo"],
    "projection is G1 segment, steering row, then the post-delivery generation",
  );
  const entries = buildTranscriptEntries(messages).entries;
  assert.deepEqual(
    entries.map((entry) => entry.kind),
    ["message", "assistant-turn", "message", "assistant-turn"],
  );
  // The steering user row opens the post-delivery turn; G1's tool row stays
  // in the turn it closed and G2's tool row joins the new turn.
  assert.equal(entries[2].message.id, "steer");
  const activityIds = (entry) =>
    entry.parts.flatMap((part) =>
      part.kind === "activity" ? part.items.map((item) => item.message.id) : []);
  assert.ok(activityIds(entries[1]).includes("wait"), "the pre-delivery tool row stays in G1's turn");
  assert.ok(!activityIds(entries[1]).includes("todo"), "the post-delivery tool row is not in G1's turn");
  assert.ok(activityIds(entries[3]).includes("todo"), "the post-delivery tool row joins G2's turn");
});

test("child steering rolls only the child segment: the steer block leaves the subagent page bottom", () => {
  // Real frame order for a delegate under TaskSteer. Child rows and the child
  // steer echo are attributed to the SPAWNING parent turn (the runtime stamps
  // child rows with the turn whose Task call started them, and the steer echo
  // owner turn is that same parent turn), while parentToolCallId marks the
  // child party. The segment is therefore keyed by that shared turnId, and
  // the pending roll must be scoped to the steered party: a parent generation
  // starting meanwhile must not consume the child's pending roll.
  const allocator = createAnnouncementAllocator();
  const attach = (event, extra = {}) =>
    allocator.attach({
      sessionId: "s",
      turnId: "turn-parent",
      ts: 1000,
      ...extra,
      event,
    });
  // The parent Task row registers the child's initial-input identity
  // (`tool:task-1`); child G1 freezes on it directly (no invented prompt row).
  const taskAo = attach({ type: "tool_prepare", toolCallId: "task-1", toolName: "Task" }).announceOrder;
  const childCtx = "tool:task-1";
  const childStart = (id, contextInputId) => attach(
    { type: "message_start", message: { id, role: "assistant", content: id, createdAt: stamp(20), parentToolCallId: "task-1" } },
    { parentToolCallId: "task-1", contextInputId },
  );

  const g1Env = childStart("g1", childCtx);
  const g1Ao = g1Env.announceOrder, g1Anchor = g1Env.contextAnchor;
  const g1ToolEnv = attach(
    { type: "tool_prepare", toolCallId: "g1-tool-call", toolName: "Read" },
    { parentToolCallId: "task-1", contextInputId: childCtx },
  );
  const g1ToolAo = g1ToolEnv.announceOrder;
  // Child steer echo (TaskSteer delivery): user row, no generation freeze.
  const steerMessage = {
    id: "child-steer", role: "user", content: "child-steer", steering: true,
    parentToolCallId: "task-1", createdAt: stamp(30),
  };
  const steerAo = attach(
    { type: "message_start", message: steerMessage },
    { parentToolCallId: "task-1" },
  ).announceOrder;
  const steerEndAo = attach(
    { type: "message_end", message: steerMessage },
    { parentToolCallId: "task-1" },
  ).announceOrder;
  assert.equal(steerEndAo, steerAo, "the echo's later frame reuses the steering stamp");
  // The parent's own next generation starts meanwhile: party never enters
  // the comparison — it simply carries no child anchor.
  const mainNextEnv = attach({
    type: "message_start",
    message: { id: "main-next", role: "assistant", content: "main-next", createdAt: stamp(35) },
  });
  assert.equal(mainNextEnv.contextAnchor, undefined, "parent generation is not anchored to the child input");
  // The child's pre-delivery generation still announces a late tool row,
  // frozen on the same Task input: tuple keeps it above the steer row.
  const g1LateEnv = attach(
    { type: "tool_prepare", toolCallId: "g1-late-call", toolName: "Read" },
    { parentToolCallId: "task-1", contextInputId: childCtx },
  );
  const g1LateAo = g1LateEnv.announceOrder;
  assert.equal(g1Anchor, taskAo, "child G1 anchors at the parent Task row's own stamp");
  assert.equal(g1ToolEnv.contextAnchor, taskAo);
  assert.equal(g1LateEnv.contextAnchor, taskAo, "late pre-delivery tool stays frozen on the Task input");
  assert.ok(g1LateAo > steerAo, "dense mint stamps the late tool after the steer row");
  // Delivery: the child's fresh generation freezes on the steering input.
  const g2Env = childStart("g2", "message:child-steer");
  const g2Ao = g2Env.announceOrder, g2Anchor = g2Env.contextAnchor;
  const g2ToolEnv = attach(
    { type: "tool_prepare", toolCallId: "g2-tool-call", toolName: "Read" },
    { parentToolCallId: "task-1", contextInputId: "message:child-steer" },
  );
  const g2ToolAo = g2ToolEnv.announceOrder;
  assert.equal(g2Anchor, steerAo, "post-delivery child generation anchors at the steer row");
  assert.equal(g2ToolEnv.contextAnchor, steerAo);
  assert.ok(g1Ao < g1ToolAo && g1ToolAo < steerAo, "G1 rows stamp before the steer row");
  assert.ok(steerAo < g2Ao && g2Ao < g2ToolAo, "post-delivery child rows stamp after the steer row");

  // Subagent-page projection from a scrambled live array: the steer block
  // sits between G1 and G2, not at the bottom.
  const user = (id, order) => ({
    id, role: "user", content: id, parentToolCallId: "task-1", steering: true,
    announceOrder: order, createdAt: stamp(order * 10 + 9000), status: "complete",
  });
  const entry = applySubagentHistoryPage(
    createSubagentHistoryEntry("s", "d1", 1),
    detailPage(
      [child("g1", g1Ao, "task-1", stamp(20), g1Anchor), toolChild("g1-tool", g1ToolAo, "task-1", stamp(25), g1Anchor)],
      {
        order: "announce",
        messageStart: 1,
        messageEnd: 3,
        context: [task("task-1", 1)],
        runs: [taskRun("task-1", 0, 0)],
      },
    ),
    "initial",
    2,
  );
  const live = [
    child("g2", g2Ao, "task-1", stamp(40), g2Anchor),
    toolChild("g2-tool", g2ToolAo, "task-1", stamp(45), g2Anchor),
    user("child-steer", steerAo),
    toolChild("g1-late", g1LateAo, "task-1", stamp(900), g1Anchor),
    child("g1", g1Ao, "task-1", stamp(20), g1Anchor),
    toolChild("g1-tool", g1ToolAo, "task-1", stamp(25), g1Anchor),
  ];
  assert.deepEqual(
    subagentHistoryMessages(entry, live).map((row) => row.id),
    ["task-1-row", "g1", "g1-tool", "g1-late", "child-steer", "g2", "g2-tool"],
    "the steer block projects between the child's G1 and G2 rows",
  );
});

test("resume prompt position comes from the resume Task row's own stamp, never the parent generation anchor", () => {
  // Parent sequence: input1 raw1; initial Task raw3 (parent key (1,3));
  // child reply raw4 anchored at the initial Task (3,4). Later the parent
  // resumes under the SAME input1: resume Task raw20 (parent key (1,20)).
  // Borrowing the parent generation position (1,20) for the derived child
  // prompt would sort it above the old child output (3,4). The child
  // input's own position is the resume Task row itself: (20,0) — so a
  // zero-child resume prompt sits at the BOTTOM, after the old output.
  const initialTask = { ...task("task-1", 3), contextAnchor: 1 };
  const resumeTask = {
    ...task("task-2", 20),
    contextAnchor: 1,
    toolArgs: { task: "Resume brief", resume: "task-1" },
    toolResult: { details: { delegationId: "d1", status: "running" } },
    toolStatus: "running",
  };
  const oldChild = child("ca1", 4, "task-1", stamp(40), 3);
  const entry = {
    ...createSubagentHistoryEntry("s", "d1", 1),
    order: "announce",
    scoped: true,
    pages: [{ start: 0, end: 3, ids: ["ca1"] }],
    hasMoreAfter: false,
    context: [initialTask, resumeTask],
    messages: [oldChild],
  };
  // Deliberately inverted arrival: the resume source row is presented
  // before the old child in the context list. In the PARENT scope the
  // resume row's (1,20) key is correct; the child tab must reconcile it
  // as a child input (20,0) instead of borrowing that parent key.
  const transcript = subagentHistoryTranscript(entry, [], "d1");
  assert.deepEqual(
    transcript?.turns.map((turn) => ({ callId: turn.callId, rows: turn.rows.map((r) => r.message.id) })),
    [
      { callId: "task-1", rows: ["ca1"] },
      { callId: "task-2", rows: [] },
    ],
    "the zero-child running resume turn is last, not above the old output",
  );
  const promptOrder = transcript?.turns.filter((t) => t.showPrompt).map((t) => t.callId) ?? [];
  assert.deepEqual(promptOrder, ["task-1", "task-2"], "running resume prompt draws at the bottom");

  // Stopped variant: same source rows, resume settled/stopped with no child
  // rows — it must still not jump above the old output (task text check via
  // turns: a stopped zero-child turn contributes nothing, and crucially the
  // visible order of the surviving rows is unchanged).
  const stoppedEntry = {
    ...entry,
    context: [
      initialTask,
      { ...resumeTask, toolStatus: "success", toolResult: { details: { delegationId: "d1", status: "completed" } } },
    ],
  };
  const stoppedTranscript = subagentHistoryTranscript(stoppedEntry, [], "d1");
  assert.deepEqual(
    stoppedTranscript?.turns.map((turn) => turn.callId),
    ["task-1"],
    "stopped zero-child resume draws no prompt turn and cannot jump above old output",
  );
});
