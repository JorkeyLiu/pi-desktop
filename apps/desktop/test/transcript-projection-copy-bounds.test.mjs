import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { loadInstrumentedTranscriptProjection } from "./helpers/snapshot-instrumentation.mjs";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  buildTranscriptEntries,
  getTranscriptProjection,
  upsertLiveSessionMessage,
  counts,
  resetCounts,
  dispose,
} = await loadInstrumentedTranscriptProjection();
test.after(async () => {
  await dispose();
});

// Regression for the fixed-visible-window cost boundary. The existing suite
// proves historical *content/id reads* stay out of ordinary updates; this
// file proves the update itself also stops *copying* cold history: one
// mid-history text replacement and one tail append at 2,400 rows must not
// create materially more snapshot nodes (entries/visible/history sequences
// and the locations / visiblePositions / parentCallIds / delegateTargets /
// latestByCall / callFacts indexes are persistent treaps whose updates
// path-copy O(log n) nodes) than the same update at 600 rows. Counts, not
// wall time, keep this deterministic.
//
// Instrumentation is test-local and restored in `finally`: the whole
// projection graph runs from an esbuild bundle whose onLoad transform
// counts every real treap node created (path copies included) inside the
// bundled copy of the production collections — the shipped module has no
// sink or observer state. Map/Set are additionally swapped for counting
// subclasses during the single measured call as a guard that no full-map
// clone escapes the node counter — a `new Map(priorIndex)` would show up
// here as thousands of copied entries. Nothing survives the test.

const message = (id, role, content, extra = {}) => ({
  id, role, content, createdAt: "2026-09-30T00:00:00.000Z", ...extra,
});

// The single materialization seam for this file: entries/visible/history
// are immutable sequences, materialized here at the test boundary only —
// never inside the measured window below.
function materialize(sequence) {
  return Array.isArray(sequence) ? sequence : sequence.toArray();
}

function entryAt(projection, index) {
  return Array.isArray(projection.entries) ? projection.entries[index] : projection.entries.at(index);
}

function assertProjection(messages, compactions) {
  const actual = getTranscriptProjection(messages, compactions);
  const expected = buildTranscriptEntries(messages, compactions);
  assert.deepEqual(materialize(actual.entries), expected.entries);
  assert.deepEqual(materialize(actual.visible), expected.visible);
  assert.deepEqual(materialize(actual.history), expected.entries.slice(0, -1));
  return actual;
}

function fixture(count, { settledTaskAtTail = false } = {}) {
  const rows = [];
  for (let index = 0; index < count; index++) {
    rows.push(message(`m-${index}`, index % 2 ? "assistant" : "user", `Content ${index}`));
  }
  // One announced Task with a child row, so every projection index is
  // populated at both scales (an empty index would clone for free).
  rows[10] = message("task", "tool", "", {
    toolName: "Task", toolCallId: "call-1", toolArgs: {},
    toolResult: { details: { delegationId: "dlg-1" } },
  });
  rows[11] = message("child", "assistant", "Child report", {
    parentToolCallId: "call-1", agentName: "worker",
  });
  if (settledTaskAtTail) {
    rows.push(message("tail-task", "tool", "", {
      toolName: "Task", toolCallId: "tail-call", toolArgs: {}, toolStatus: "running",
    }));
    rows.push(message("tail-child", "assistant", "First tail report", {
      parentToolCallId: "tail-call", agentName: "worker",
    }));
  }
  return rows;
}

class CountingMap extends Map {
  constructor(iterable) {
    super(iterable);
    CountingMap.copiedEntries += this.size;
    CountingMap.constructions += 1;
  }
}
class CountingSet extends Set {
  constructor(iterable) {
    super(iterable);
    CountingSet.copiedEntries += this.size;
    CountingSet.constructions += 1;
  }
}

/**
 * Run one ordinary update through the public projection seam and report how
 * many snapshot nodes were created (path copies included) and how many
 * entries the counting Map/Set clones absorbed while
 * `getTranscriptProjection` ran. The row edit itself
 * (upsertLiveSessionMessage, the store's real path) is outside the measured
 * window, so no materialization of the retained projection happens inside
 * it either.
 */
function measureUpdate(messages, edited) {
  const before = getTranscriptProjection(messages);
  const beforeJson = JSON.stringify(materialize(before.entries));
  const originalMap = globalThis.Map;
  const originalSet = globalThis.Set;
  let after;
  try {
    CountingMap.copiedEntries = 0; CountingMap.constructions = 0;
    CountingSet.copiedEntries = 0; CountingSet.constructions = 0;
    globalThis.Map = CountingMap;
    globalThis.Set = CountingSet;
    resetCounts();
    after = getTranscriptProjection(edited);
  } finally {
    globalThis.Map = originalMap;
    globalThis.Set = originalSet;
  }
  assert.equal(globalThis.Map, originalMap, "Map must be restored after measuring");
  assert.equal(globalThis.Set, originalSet, "Set must be restored after measuring");
  const copied = {
    nodes: counts.created,
    mapEntries: CountingMap.copiedEntries,
    setEntries: CountingSet.copiedEntries,
  };
  assert.equal(counts.visited, 0,
    "an ordinary update must not walk/materialize the retained history");
  copied.total = copied.nodes + copied.mapEntries + copied.setEntries;
  assert.equal(JSON.stringify(materialize(before.entries)), beforeJson,
    "retained prior projection must not mutate");
  return { before, after, copied };
}

const SMALL = 600;
const LARGE = 2_400;
// A bounded update creates the changed path plus O(log n) path-copy nodes
// per touched sequence/index and small internal maps; it never walks cold
// history. 512 leaves generous room for those (measured: ~60-190 nodes at
// both scales) while staying far below one cold-history copy (~7,200
// elements at the large scale under the pre-migration array/Map clones).
const BOUNDED_COPIES = 512;

function assertBounded(label, small, large) {
  assert.ok(large.total <= BOUNDED_COPIES,
    `${label}: ${large.total} created/copied elements at ${LARGE} rows ` +
    `(nodes=${large.nodes} map=${large.mapEntries} set=${large.setEntries}), ` +
    `expected <= ${BOUNDED_COPIES}`);
  assert.ok(large.total <= small.total * 2 + 128,
    `${label}: copies grew with cold history (${small.total} at ${SMALL} -> ` +
    `${large.total} at ${LARGE})`);
}

for (const [label, edit] of [
  ["existing-row text replacement", (rows) => {
    const index = Math.floor(rows.length / 2);
    return upsertLiveSessionMessage(rows, { ...rows[index], content: "Updated text" });
  }],
  ["tail append", (rows) => upsertLiveSessionMessage(rows,
    message(`live-${rows.length}`, "assistant", "Live answer", { thinking: "Plan", status: "streaming" }))],
]) {
  test(`${label}: copying stays bounded as cold history grows`, () => {
    const results = {};
    for (const count of [SMALL, LARGE]) {
      const rows = fixture(count);
      const edited = edit(rows);
      const { before, after, copied } = measureUpdate(rows, edited);
      results[count] = copied;
      // The update is still the ordinary one: same answers as the full
      // builder, the retained old projection still served verbatim, and
      // the replaced/appended text really landed.
      assertProjection(edited);
      assert.equal(getTranscriptProjection(rows), before);
      assert.notEqual(after, before);
      if (label === "existing-row text replacement") {
        const index = Math.floor(count / 2);
        const landed = materialize(after.visible).find((row) => row.id === `m-${index}`);
        assert.equal(landed.content, "Updated text");
      } else {
        assert.equal(entryAt(after, materialize(after.entries).length - 1).kind, "assistant-turn");
      }
    }
    assertBounded(label, results[SMALL], results[LARGE]);
  });
}

test("settled-call delegate tail append: copying stays bounded as cold history grows", () => {
  const results = {};
  for (const count of [SMALL, LARGE]) {
    const rows = fixture(count, { settledTaskAtTail: true });
    const edited = upsertLiveSessionMessage(rows, message("tail-child-2", "assistant", "Second tail report", {
      parentToolCallId: "tail-call", agentName: "worker", thinking: "Child plan",
    }));
    const { before, after, copied } = measureUpdate(rows, edited);
    results[count] = copied;
    assertProjection(edited);
    assert.equal(getTranscriptProjection(rows), before);
    const turn = materialize(after.entries).find((entry) => entry.kind === "assistant-turn" &&
      entry.parts.some((part) => part.kind === "activity" && part.items.some(
        (item) => item.kind === "tool" && item.message.id === "tail-task")));
    const run = turn.parts.flatMap((part) => part.kind === "activity" ? part.items : [])
      .find((item) => item.kind === "tool" && item.message.id === "tail-task").delegate;
    assert.deepEqual(run.items.map((item) => item.message.id),
      ["tail-child", "tail-child-2", "tail-child-2"]);
  }
  assertBounded("delegate tail append", results[SMALL], results[LARGE]);
});

test("coalesced replacement plus append: copying stays bounded as cold history grows", () => {
  const results = {};
  for (const count of [SMALL, LARGE]) {
    const rows = fixture(count, { settledTaskAtTail: true });
    const taskIndex = rows.findIndex((row) => row.id === "tail-task");
    rows[taskIndex] = { ...rows[taskIndex], toolResult: { details: { delegationId: "tail-call" } } };
    const updatedTask = { ...rows[taskIndex], toolResult: { details: { delegationId: "tail-call" }, progressText: "Still working" } };
    // Build the mixed array without a projection read between edits: complete
    // the tail task by its public upsert (same-id replacement), then append
    // its second delegate row. Only then measure getTranscriptProjection.
    let edited = upsertLiveSessionMessage(rows, updatedTask);
    edited = upsertLiveSessionMessage(edited, message("tail-child-2", "assistant", "Second tail report", {
      parentToolCallId: "tail-call", agentName: "worker", thinking: "Child plan",
    }));
    const { after, copied } = measureUpdate(rows, edited);
    results[count] = copied;
    assertProjection(edited);
    const turn = materialize(after.entries).find((entry) => entry.kind === "assistant-turn" &&
      entry.parts.some((part) => part.kind === "activity" && part.items.some((item) => item.kind === "tool" && item.message.id === "tail-task")));
    const run = turn.parts.flatMap((part) => part.kind === "activity" ? part.items : [])
      .find((item) => item.kind === "tool" && item.message.id === "tail-task").delegate;
    assert.deepEqual(run.items.map((item) => item.message.id), ["tail-child", "tail-child-2", "tail-child-2"]);
  }
  assertBounded("coalesced replacement+append", results[SMALL], results[LARGE]);
});
