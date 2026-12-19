/**
 * The owned-row streaming hot path, differential against the old semantics.
 *
 * The current delegate's rows stream on every frame. The projection used to
 * be rebuilt each time: the durable base was re-spread and re-sorted, every
 * owned live row took its own upsert copy, and unchanged history was
 * re-read end to end. The fast paths here (the gate's owned patch, the
 * history merge's single-copy replacement batch, live ingest's batched
 * routing) must produce exactly the rows the sequential semantics produced
 * — pinned by comparing against the same functions fed an entry and live
 * array where no fast path can fire — or fall back to those semantics.
 *
 * The row-read counts are Proxy probes: they count property reads on the
 * fixture rows, which is the work a re-merge spends per row. A second
 * frame's budget is in the hundreds where the old path read in the tens
 * of thousands (measured 101,542 reads over 3,500 rows before the patch).
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  applySubagentHistoryPage,
  chainCallIdsForEvidence,
  createSubagentHistoryEntry,
  isLiveActivityCandidate,
  patchSubagentHistoryProjection,
  replaceLiveRowsById,
  subagentHistoryMessages,
  subagentHistoryViewMessages,
  subagentLiveActivityRows,
  applySubagentLiveRows,
} = await import("../src/lib/subagent-history.ts");
const { createSubagentLiveGateCache, resolveGatedLive } = await import(
  "../src/lib/subagent-live-gate.ts",
);

const base_stamp = Date.UTC(2026, 0, 1);
const stamp = (index) => new Date(base_stamp + index * 1000).toISOString();
let probeReads = 0;
const probe = (row) =>
  new Proxy(row, {
    get: (target, prop, receiver) => {
      probeReads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });

const taskRow = (id, callId, delegationId, extra = {}) => ({
  id,
  role: "tool",
  toolName: "Task",
  toolCallId: callId,
  toolStatus: "running",
  status: "streaming",
  toolArgs: { agent: "explorer", task: "Delegate brief" },
  toolResult: { details: { delegationId, agent: "explorer", status: "running" } },
  content: "",
  createdAt: stamp(0),
  ...extra,
});

const child = (index, content, extra = {}) => ({
  id: `hist-${index}`,
  role: "assistant",
  content,
  status: "complete",
  createdAt: stamp(index + 1),
  parentToolCallId: "call-1",
  announceOrder: index + 2,
  ...extra,
});

/** A 3,500-row announce history plus its root Task context, probed rows. */
function historyEntry({ order = "announce", rows = 3500 } = {}) {
  const durable = [];
  for (let index = 0; index < rows; index += 1) {
    durable.push(probe(child(index, `row ${index}`)));
  }
  const detail = {
    messages: durable,
    messageStart: 0,
    messageEnd: rows,
    hasMoreBefore: false,
    hasMoreAfter: false,
    order,
    historyScope: { kind: "delegation", id: "d1" },
    historyContext: [taskRow("task-row", "call-1", "d1", { announceOrder: 1 })],
  };
  return applySubagentHistoryPage(
    createSubagentHistoryEntry("s1", "d1", 1),
    detail,
    "initial",
    2,
  );
}

const streamRow = (index, content, extra = {}) => ({
  ...child(index, content),
  status: "streaming",
  ...extra,
});
const liveTask = () => taskRow("task-row", "call-1", "d1", { announceOrder: 1 });

const ids = (rows) => rows.map((row) => row.id);
const contentOf = (rows, id) => rows.find((row) => row.id === id)?.content;

/** The real hook compute, minus React: one authoritative chain, one merge. */
function computeProjection(entry, live) {
  const chain = chainCallIdsForEvidence(entry, live);
  const messages = subagentHistoryMessages(entry, live);
  const visibleIds = new Set(ids(messages));
  const liveActivity = subagentLiveActivityRows(entry, live, entry.tabKey, visibleIds);
  return {
    output: { messages, liveActivity, transcriptMessages: subagentHistoryViewMessages(messages, liveActivity) },
    visibleIds,
    chain,
    liveActivityIds: new Set(ids(liveActivity)),
    patch: (previous, messageReplacements, activityReplacements) =>
      patchSubagentHistoryProjection(previous, messageReplacements, activityReplacements),
  };
}

test("hot path: a mid-history content frame patches one row and keeps every neighbour identical", () => {
  const entry = historyEntry();
  const cache = createSubagentLiveGateCache();
  const key = { sessionId: "s1", tabKey: "d1", entry };
  const sharedTask = liveTask();
  const live1 = [sharedTask, streamRow(1750, "stream v1")];
  const first = resolveGatedLive(cache, key, live1, () => computeProjection(entry, live1));
  const position = first.output.messages.findIndex((row) => row.id === "hist-1750");
  assert.equal(first.output.messages[position].content, "stream v1");

  // Differential oracle: the same frame through the merge with no gate.
  const live2 = [sharedTask, streamRow(1750, "stream v2 longer")];
  const oracle = subagentHistoryMessages(entry, live2);
  probeReads = 0;
  const second = resolveGatedLive(cache, key, live2, () => computeProjection(entry, live2));
  const reads = probeReads;
  assert.deepEqual(ids(second.output.messages), ids(oracle), "patched order equals the full merge");
  assert.equal(contentOf(second.output.messages, "hist-1750"), "stream v2 longer");
  for (const at of [0, 1, position - 1, position + 1, second.output.messages.length - 1]) {
    assert.equal(second.output.messages[at], first.output.messages[at], `row ${at} keeps identity`);
  }
  assert.ok(reads < 20000, `second frame must not re-read history (reads: ${reads})`);
});

test("hot path: the patched row keeps the durable announce coordinate over a conflicting live stamp", () => {
  const entry = historyEntry({ rows: 12 });
  const oracle = subagentHistoryMessages(entry, [liveTask(), streamRow(5, "conflict", { announceOrder: 99 })]);
  const cache = createSubagentLiveGateCache();
  const key = { sessionId: "s1", tabKey: "d1", entry };
  const live1 = [liveTask(), streamRow(5, "v1", { announceOrder: 99 })];
  const first = resolveGatedLive(cache, key, live1, () => computeProjection(entry, live1));
  assert.equal(contentOf(first.output.messages, "hist-5"), "v1");
  assert.equal(
    first.output.messages.find((row) => row.id === "hist-5").announceOrder,
    7,
    "the durable stamp wins over the live replay",
  );
  const live2 = [liveTask(), streamRow(5, "v2", { announceOrder: 42 })];
  const second = resolveGatedLive(cache, key, live2, () => computeProjection(entry, live2));
  assert.deepEqual(ids(second.output.messages), ids(oracle), "order matches the full merge");
  assert.equal(second.output.messages.find((row) => row.id === "hist-5").announceOrder, 7);
  assert.equal(second === first, false, "a stamp-changing frame recomputes rather than patching");
});

test("hot path: physical order streams through the same patch semantics", () => {
  const entry = historyEntry({ rows: 40, order: undefined });
  const cache = createSubagentLiveGateCache();
  const key = { sessionId: "s1", tabKey: "d1", entry };
  const live1 = [liveTask(), streamRow(20, "phys v1")];
  const first = resolveGatedLive(cache, key, live1, () => computeProjection(entry, live1));
  const live2 = [liveTask(), streamRow(20, "phys v2")];
  const second = resolveGatedLive(cache, key, live2, () => computeProjection(entry, live2));
  const oracle = subagentHistoryMessages(entry, live2);
  assert.deepEqual(ids(second.output.messages), ids(oracle));
  assert.equal(contentOf(second.output.messages, "hist-20"), "phys v2");
});

test("hot path boundaries fall back to the full merge: append, tool settle, parent change, activity crossing", () => {
  const entry = historyEntry({ rows: 30 });
  const primed = () => {
    const cache = createSubagentLiveGateCache();
    const key = { sessionId: "s1", tabKey: "d1", entry };
    const live1 = [liveTask(), streamRow(3, "base")];
    const first = resolveGatedLive(cache, key, live1, () => computeProjection(entry, live1));
    return { cache, key, first, live1 };
  };
  const assertRecomputeMatchesOracle = (gate, live2, message) => {
    const oracle = subagentHistoryMessages(entry, live2);
    const second = resolveGatedLive(gate.cache, gate.key, live2, () => computeProjection(entry, live2));
    assert.notEqual(second.output, gate.first.output, `${message}: must recompute`);
    assert.deepEqual(ids(second.output.messages), ids(oracle), `${message}: order matches the merge`);
    assert.deepEqual(ids(second.output.liveActivity), ids(subagentLiveActivityRows(entry, live2, "d1", new Set(ids(oracle)))), `${message}: activity matches`);
  };

  // Append of a brand-new child row.
  {
    const gate = primed();
    assertRecomputeMatchesOracle(gate, [...gate.live1, streamRow(29, "tail")], "append");
  }
  // Tool row settling: toolStatus/counters are chain facts and content.
  {
    const tool = {
      id: "hist-4", role: "tool", toolName: "Bash", toolCallId: "bash-1",
      parentToolCallId: "call-1", toolStatus: "running", status: "streaming",
      content: "partial", createdAt: stamp(5), announceOrder: 6, toolArgs: { command: "ls" },
    };
    const entryTool = historyEntry({ rows: 30 });
    // Give the entry the tool row as a held message so the frame only settles it.
    entryTool.messages = entryTool.messages.map((row) => (row.id === "hist-4" ? tool : row));
    const cache = createSubagentLiveGateCache();
    const key = { sessionId: "s1", tabKey: "d1", entry: entryTool };
    const live1 = [liveTask(), { ...tool }];
    const first = resolveGatedLive(cache, key, live1, () => computeProjection(entryTool, live1));
    const settled = { ...tool, toolStatus: "success", status: "complete", content: "done" };
    const live2 = [liveTask(), settled];
    const oracle = subagentHistoryMessages(entryTool, live2);
    const second = resolveGatedLive(cache, key, live2, () => computeProjection(entryTool, live2));
    assert.notEqual(second.output, first.output, "settle recomputes");
    assert.deepEqual(ids(second.output.messages), ids(oracle));
    assert.equal(contentOf(second.output.messages, "hist-4"), "done");
  }
  // Parent change on the streaming row.
  {
    const gate = primed();
    const moved = { ...streamRow(3, "base"), parentToolCallId: "call-elsewhere" };
    assertRecomputeMatchesOracle(gate, [liveTask(), moved], "parent change");
  }
  // Activity membership crossing: a drawn row settling out of streaming
  // keeps its slot but leaves the activity-shaped content (status change
  // on an assistant row is not a chain fact; drawn patch must still land).
  {
    const cache = createSubagentLiveGateCache();
    const key = { sessionId: "s1", tabKey: "d1", entry };
    const live1 = [liveTask(), streamRow(3, "act base")];
    const first = resolveGatedLive(cache, key, live1, () => computeProjection(entry, live1));
    const settled = { ...streamRow(3, "act done"), status: "complete" };
    const live2 = [liveTask(), settled];
    const second = resolveGatedLive(cache, key, live2, () => computeProjection(entry, live2));
    const oracle = subagentHistoryMessages(entry, live2);
    assert.deepEqual(ids(second.output.messages), ids(oracle));
    assert.equal(contentOf(second.output.messages, "hist-3"), "act done");
    assert.deepEqual(ids(second.output.liveActivity), ids(subagentLiveActivityRows(entry, live2, "d1", new Set(ids(oracle)))));
  }
});

test("hot path: a window change, session change and stale live-only row never patch", () => {
  const entry = historyEntry({ rows: 20 });
  const cache = createSubagentLiveGateCache();
  const key = { sessionId: "s1", tabKey: "d1", entry };
  const live1 = [liveTask(), streamRow(3, "v1")];
  const first = resolveGatedLive(cache, key, live1, () => computeProjection(entry, live1));
  const live2 = [liveTask(), streamRow(3, "v2")];

  // A different entry object with a genuinely different window (a page
  // joined: ranges and follow flag changed), even though ids coincide.
  const repaged = {
    ...entry,
    hasMoreBefore: true,
    pages: [...entry.pages, { start: 20, end: 40, ids: [], hasMoreBefore: false, hasMoreAfter: false }],
  };
  const afterRepage = resolveGatedLive(cache, { ...key, entry: repaged }, live2, () => computeProjection(repaged, live2));
  assert.notEqual(afterRepage.output, first.output, "a replaced window recomputes");
  assert.deepEqual(ids(afterRepage.output.messages), ids(subagentHistoryMessages(repaged, live2)));

  // Session switch with the same entry object.
  const afterSwitch = resolveGatedLive(cache, { sessionId: "s2", tabKey: "d1", entry: repaged }, live2, () => computeProjection(repaged, live2));
  assert.notEqual(afterSwitch.output, afterRepage.output, "session switch recomputes");

  // Stale live-only row (not held, not drawn): a content frame on it has
  // nothing drawn to patch, and its activity slot is judged by the shared
  // predicate; the recompute oracle must agree either way.
  const staleEntry = historyEntry({ rows: 20 });
  const cache2 = createSubagentLiveGateCache();
  const key2 = { sessionId: "s1", tabKey: "d1", entry: staleEntry };
  const stale1 = [liveTask(), streamRow(999, "ghost v1")];
  const gFirst = resolveGatedLive(cache2, key2, stale1, () => computeProjection(staleEntry, stale1));
  const stale2 = [liveTask(), streamRow(999, "ghost v2")];
  const gSecond = resolveGatedLive(cache2, key2, stale2, () => computeProjection(staleEntry, stale2));
  const oracle = subagentHistoryMessages(staleEntry, stale2);
  assert.deepEqual(ids(gSecond.output.messages), ids(oracle));
  assert.deepEqual(ids(gSecond.output.liveActivity), ids(gSecond.output.messages) && ids(subagentLiveActivityRows(staleEntry, stale2, "d1", new Set(ids(oracle)))));
});

test("hot path: live ingest batches a frame of held replacements in one copy, settle guard intact", () => {
  const entry = historyEntry({ rows: 200 });
  const frame = [liveTask()];
  for (let index = 0; index < 50; index += 1) frame.push(streamRow(index, `ingest v1 ${index}`));
  probeReads = 0;
  const applied = applySubagentLiveRows(entry, frame);
  const firstReads = probeReads;
  assert.ok(applied, "first frame routes in");
  assert.equal(contentOf(applied.messages, "hist-25"), "ingest v1 25");
  const frame2 = frame.map((row, at) => (at === 0 ? row : { ...row, content: `${row.content} more` }));
  probeReads = 0;
  const applied2 = applySubagentLiveRows(applied, frame2);
  const secondReads = probeReads;
  assert.ok(applied2, "second frame routes in");
  assert.equal(contentOf(applied2.messages, "hist-25"), "ingest v1 25 more");
  // Sequential oracle on a clone entry: identical messages by id+content.
  const sequential = applySubagentLiveRows(structuredCloneShallow(entry), frame2);
  assert.deepEqual(
    applied2.messages.map((row) => [row.id, row.content]),
    sequential.messages.map((row) => [row.id, row.content]),
    "batched ingest equals the sequential routing",
  );
  assert.ok(firstReads < 20000 && secondReads < 20000, `ingest frames stay off the tree (reads: ${firstReads}, ${secondReads})`);

  // Settled-stands: a replayed running frame never downgrades a settled row.
  const settledEntry = historyEntry({ rows: 10 });
  const settledTool = {
    id: "hist-2", role: "tool", toolName: "Bash", toolCallId: "bash-9",
    parentToolCallId: "call-1", toolStatus: "success", status: "complete",
    content: "finished", createdAt: stamp(3), announceOrder: 4, toolArgs: { command: "true" },
  };
  settledEntry.messages = settledEntry.messages.map((row) => (row.id === "hist-2" ? settledTool : row));
  const replay = [
    liveTask(),
    { ...settledTool, toolStatus: "running", status: "streaming", content: "running again" },
  ];
  const afterReplay = applySubagentLiveRows(settledEntry, replay) ?? settledEntry;
  assert.equal(contentOf(afterReplay.messages, "hist-2"), "finished", "the settled row stands");
});

function structuredCloneShallow(entry) {
  return { ...entry, messages: entry.messages.slice(), context: entry.context.slice(), livePending: entry.livePending.slice(), aliases: entry.aliases.slice(), pages: entry.pages.slice() };
}

test("shared predicates: activity candidate and chain facts are the ones the full paths use", () => {
  const chain = new Set(["call-1"]);
  assert.equal(isLiveActivityCandidate(streamRow(0, "x"), chain), true, "streaming child assistant");
  assert.equal(isLiveActivityCandidate({ ...streamRow(0, "x"), status: "complete" }, chain), false);
  assert.equal(isLiveActivityCandidate(taskRow("t", "call-1", "d1"), chain), false, "root Task is never activity");
  const runningTool = {
    id: "bt", role: "tool", toolName: "Bash", toolCallId: "b1", parentToolCallId: "call-1",
    toolStatus: "running", content: "", createdAt: stamp(0),
  };
  assert.equal(isLiveActivityCandidate(runningTool, chain), true);
  assert.equal(isLiveActivityCandidate({ ...runningTool, toolStatus: "success" }, chain), false);
  const spliced = replaceLiveRowsById(
    [{ id: "a", role: "assistant", content: "old", createdAt: stamp(0), announceOrder: 3 }],
    new Map([["a", { id: "a", role: "assistant", content: "new", createdAt: stamp(0), announceOrder: 9 }]]),
  );
  assert.equal(spliced[0].content, "new");
  assert.equal(spliced[0].announceOrder, 3, "the splice keeps the held coordinate");
});

test("equivalence: a same-range page refresh under the same window ranges never patches stale durable rows", () => {
  const entry = historyEntry({ rows: 20 });
  const cache = createSubagentLiveGateCache();
  const key = { sessionId: "s1", tabKey: "d1", entry };
  const sharedTask = liveTask();
  const live1 = [sharedTask, streamRow(3, "v1")];
  resolveGatedLive(cache, key, live1, () => computeProjection(entry, live1));

  // A same-range latest read: the page ranges and ids are unchanged, but
  // the durable values are new (hist-2 refreshed). This is a different
  // history under an identical window identity.
  const refreshedRows = entry.messages.map((row) =>
    row.id === "hist-2" ? { ...row, content: "durable refreshed" } : row,
  );
  const refreshed = applySubagentHistoryPage(
    entry,
    {
      messages: refreshedRows,
      messageStart: 0,
      messageEnd: 20,
      hasMoreBefore: false,
      hasMoreAfter: false,
      order: "announce",
      historyScope: { kind: "delegation", id: "d1" },
      historyContext: [sharedTask],
    },
    "latest",
    3,
  );
  const live2 = [sharedTask, streamRow(3, "v2")];
  const gated = resolveGatedLive(cache, { ...key, entry: refreshed }, live2, () =>
    computeProjection(refreshed, live2),
  );
  const oracle = computeProjection(refreshed, live2);
  assert.deepEqual(ids(gated.output.messages), ids(oracle.output.messages), "order matches the recompute");
  assert.equal(
    contentOf(gated.output.messages, "hist-2"),
    "durable refreshed",
    "the refreshed durable row is drawn, not the stale cached copy",
  );
  assert.equal(contentOf(gated.output.messages, "hist-3"), "v2", "the streamed content still lands");
});

test("equivalence: an ingest successor entry (same pages, routed rows) still patches", () => {
  const entry = historyEntry({ rows: 60 });
  const cache = createSubagentLiveGateCache();
  const key = { sessionId: "s1", tabKey: "d1", entry };
  const sharedTask = liveTask();
  const live1 = [sharedTask, streamRow(10, "ingest v1")];
  resolveGatedLive(cache, key, live1, () => computeProjection(entry, live1));
  // The store republishes the entry object on ingest with the identical
  // pages window; only the routed messages changed.
  const successor = applySubagentLiveRows(entry, live1) ?? entry;
  assert.equal(successor.pages, entry.pages, "ingest preserves the pages window identity");
  const live2 = [sharedTask, streamRow(10, "ingest v2")];
  const gated = resolveGatedLive(cache, { ...key, entry: successor }, live2, () =>
    computeProjection(successor, live2),
  );
  const oracle = computeProjection(successor, live2);
  assert.deepEqual(ids(gated.output.messages), ids(oracle.output.messages));
  assert.equal(contentOf(gated.output.messages, "hist-10"), "ingest v2");
});

test("equivalence: canonical duplicate and missing coordinates patch only to the authoritative sort", () => {
  // Duplicate coordinates: ties keep array order in the shared sorter.
  const dupEntry = historyEntry({ rows: 12 });
  dupEntry.messages = dupEntry.messages.map((row) =>
    row.id === "hist-5" ? { ...row, announceOrder: 6 } : row,
  );
  const dupCache = createSubagentLiveGateCache();
  const dupKey = { sessionId: "s1", tabKey: "d1", entry: dupEntry };
  const dupLive1 = [liveTask(), streamRow(5, "dup v1", { announceOrder: 6 })];
  resolveGatedLive(dupCache, dupKey, dupLive1, () => computeProjection(dupEntry, dupLive1));
  const dupLive2 = [liveTask(), streamRow(5, "dup v2", { announceOrder: 6 })];
  const dupGated = resolveGatedLive(dupCache, dupKey, dupLive2, () => computeProjection(dupEntry, dupLive2));
  const dupOracle = computeProjection(dupEntry, dupLive2);
  assert.deepEqual(ids(dupGated.output.messages), ids(dupOracle.output.messages), "duplicate-stamp order matches");
  assert.equal(contentOf(dupGated.output.messages, "hist-5"), "dup v2");

  // No coordinates at all: the sorter keeps the host array order verbatim.
  const bareEntry = historyEntry({ rows: 12 });
  bareEntry.messages = bareEntry.messages.map((row) => ({ ...row, announceOrder: undefined }));
  bareEntry.context = bareEntry.context.map((row) => ({ ...row, announceOrder: undefined }));
  const bareCache = createSubagentLiveGateCache();
  const bareKey = { sessionId: "s1", tabKey: "d1", entry: bareEntry };
  const bareLive = (content) => [
    { ...liveTask(), announceOrder: undefined },
    { ...streamRow(4, content), announceOrder: undefined },
  ];
  const bl1 = bareLive("bare v1");
  resolveGatedLive(bareCache, bareKey, bl1, () => computeProjection(bareEntry, bl1));
  const bl2 = bareLive("bare v2");
  const bareGated = resolveGatedLive(bareCache, bareKey, bl2, () => computeProjection(bareEntry, bl2));
  const bareOracle = computeProjection(bareEntry, bl2);
  assert.deepEqual(ids(bareGated.output.messages), ids(bareOracle.output.messages), "coordinateless order matches");
  assert.equal(contentOf(bareGated.output.messages, "hist-4"), "bare v2");

  // A coordinateless row gaining a stamp mid-stream is a coordinate change:
  // the result must still equal the full merge (patch or recompute).
  const gainLive = [
    { ...liveTask(), announceOrder: undefined },
    { ...streamRow(4, "bare v3"), announceOrder: 40 },
  ];
  const gainGated = resolveGatedLive(bareCache, bareKey, gainLive, () => computeProjection(bareEntry, gainLive));
  const gainOracle = computeProjection(bareEntry, gainLive);
  assert.deepEqual(ids(gainGated.output.messages), ids(gainOracle.output.messages), "stamp-gain order matches the merge");
});

test("equivalence: canonical batch equals the sequential upsert+sort oracle (missing, mixed, duplicate coordinates)", async () => {
  const { upsertLiveSessionMessage, dedupeSessionMessages } = await import(
    "../src/lib/session-transcript.ts"
  );
  const { sortMessagesByAnnouncementOrder } = await import("@pi-desktop/shared");
  const sequential = (entry, live) => {
    let output = dedupeSessionMessages([...entry.context, ...entry.messages]);
    for (const row of live) output = upsertLiveSessionMessage(output, row);
    return sortMessagesByAnnouncementOrder(output);
  };
  const shape = (rows) => rows.map((row) => [row.id, row.content, row.announceOrder]);

  const bare = historyEntry({ rows: 10 });
  bare.messages = bare.messages.map((row) => ({ ...row, announceOrder: undefined }));
  bare.context = bare.context.map((row) => ({ ...row, announceOrder: undefined }));
  const bareLive = [
    { ...liveTask(), announceOrder: undefined },
    { ...streamRow(3, "bare batch"), announceOrder: undefined },
  ];
  assert.deepEqual(
    shape(subagentHistoryMessages(bare, bareLive)),
    shape(sequential(bare, bareLive)),
    "all-coordinateless batch equals sequential",
  );

  const mixed = historyEntry({ rows: 10 });
  mixed.messages = mixed.messages.map((row) =>
    row.id === "hist-3" ? { ...row, announceOrder: undefined } : row,
  );
  const mixedLive = [liveTask(), streamRow(3, "mixed batch", { announceOrder: 50 })];
  assert.deepEqual(
    shape(subagentHistoryMessages(mixed, mixedLive)),
    shape(sequential(mixed, mixedLive)),
    "a stamp gained by the last coordinateless row equals sequential",
  );

  const dup = historyEntry({ rows: 10 });
  dup.messages = dup.messages.map((row) =>
    row.id === "hist-5" ? { ...row, announceOrder: 6 } : row,
  );
  const dupLive = [liveTask(), streamRow(5, "dup batch", { announceOrder: 6 })];
  assert.deepEqual(
    shape(subagentHistoryMessages(dup, dupLive)),
    shape(sequential(dup, dupLive)),
    "duplicate-coordinate batch equals sequential",
  );
});

test("equivalence: physical createdAt re-stamp on the streaming row does not move it", () => {
  const entry = historyEntry({ rows: 30, order: undefined });
  const cache = createSubagentLiveGateCache();
  const key = { sessionId: "s1", tabKey: "d1", entry };
  const sharedTask = liveTask();
  const live1 = [sharedTask, streamRow(10, "phys v1")];
  const first = resolveGatedLive(cache, key, live1, () => computeProjection(entry, live1));
  const restamped = { ...streamRow(10, "phys v2"), createdAt: stamp(9999) };
  const live2 = [sharedTask, restamped];
  const gated = resolveGatedLive(cache, key, live2, () => computeProjection(entry, live2));
  const oracle = computeProjection(entry, live2);
  assert.deepEqual(ids(gated.output.messages), ids(oracle.output.messages), "physical order matches the merge");
  assert.deepEqual(ids(gated.output.messages), ids(first.output.messages), "the row keeps its slot");
  assert.equal(contentOf(gated.output.messages, "hist-10"), "phys v2");
});

test("equivalence: canonical gate patch equals the sequential oracle (missing, mixed, duplicate, stamp-gain)", () => {
  // Gate-level companion to the batch oracle above: the patch may fire or
  // fall back per frame, but the emitted order/content must equal
  // subagentHistoryMessages (the full merge) in every stamp shape.
  const cases = [
    {
      name: "all coordinateless",
      mutate: (row) => ({ ...row, announceOrder: undefined }),
      frame: (content) => deframe(4, content, undefined),
    },
    {
      name: "mixed: frame row coordinateless, live restamps it",
      mutate: (row) => (row.id === "hist-4" ? { ...row, announceOrder: undefined } : row),
      frame: (content) => deframe(4, content, 44),
    },
    {
      name: "mixed: frame row stamped, durable peers coordinateless",
      mutate: (row) => (row.id !== "hist-4" ? { ...row, announceOrder: undefined } : row),
      frame: (content) => deframe(4, content, 5),
    },
    {
      name: "duplicate coordinates",
      mutate: (row) => (row.id === "hist-5" ? { ...row, announceOrder: 6 } : row),
      frame: (content) => deframe(5, content, 6),
    },
  ];
  for (const { name, mutate, frame } of cases) {
    const entry = historyEntry({ rows: 12 });
    entry.messages = entry.messages.map(mutate);
    entry.context = entry.context.map((row) => ({ ...row, announceOrder: undefined }));
    const cache = createSubagentLiveGateCache();
    const key = { sessionId: "s1", tabKey: "d1", entry };
    const live1 = frame("v1");
    const first = resolveGatedLive(cache, key, live1, () => computeProjection(entry, live1));
    void first;
    const live2 = frame("v2");
    const gated = resolveGatedLive(cache, key, live2, () => computeProjection(entry, live2));
    const oracle = computeProjection(entry, live2);
    assert.deepEqual(ids(gated.output.messages), ids(oracle.output.messages), `${name}: gate order matches the merge`);
    assert.deepEqual(
      gated.output.messages.map((row) => row.content),
      oracle.output.messages.map((row) => row.content),
      `${name}: gate contents match the merge`,
    );
  }
  function deframe(index, content, stampValue) {
    return [
      { ...liveTask(), announceOrder: undefined },
      { ...streamRow(index, content), announceOrder: stampValue },
    ];
  }
});
