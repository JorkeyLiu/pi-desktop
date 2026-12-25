/**
 * Differential + copy-bound tests for the snapshot collections.
 *
 * The module under test is the production `snapshot-collections.ts`,
 * bundled through an esbuild onLoad transform owned by
 * `helpers/snapshot-instrumentation.mjs` that counts real node creations
 * and real traversal visits inside the bundled copy. The shipped module
 * carries no sink or observer state; the counters exist only in tests.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { loadInstrumentedSnapshotCollections } from "./helpers/snapshot-instrumentation.mjs";

const { emptySnapshotMap, snapshotMapOf, snapshotSequenceOf, counts, resetCounts, dispose } =
  await loadInstrumentedSnapshotCollections();
test.after(async () => {
  await dispose();
});

// Deterministic PRNG so the differential run is reproducible.
function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("sequence matches array semantics across append/set/range with retained snapshots", () => {
  const rand = mulberry32(1234);
  const array = [];
  let sequence = snapshotSequenceOf([]);
  const snapshots = [];
  for (let step = 0; step < 600; step++) {
    if (array.length === 0 || rand() < 0.6) {
      const value = `v-${step}`;
      array.push(value);
      sequence = sequence.append(value);
    } else {
      const index = Math.floor(rand() * array.length);
      const value = `set-${step}`;
      array[index] = value;
      sequence = sequence.set(index, value);
    }
    if (step % 97 === 0) snapshots.push([sequence, [...array]]);
    assert.equal(sequence.length, array.length);
    assert.deepEqual(sequence.toArray(), array);
    const probe = Math.floor(rand() * (array.length + 2)) - 1;
    // `.at` semantics on both sides: -1 reads the last element (unlike
    // bracket access), and an out-of-range index reads undefined.
    assert.equal(sequence.at(probe), array.at(probe));
    const start = Math.floor(rand() * (array.length + 1));
    const end = start + Math.floor(rand() * (array.length - start + 1));
    assert.deepEqual(sequence.range(start, end).toArray(), array.slice(start, end));
    assert.deepEqual([...sequence], array);
  }
  for (const [snapshot, expected] of snapshots) {
    assert.deepEqual(snapshot.toArray(), expected, "retained sequence snapshot mutated");
  }
});

test("sequence range views never create nodes and append through a view keeps its own range", () => {
  resetCounts();
  const sequence = snapshotSequenceOf(Array.from({ length: 1_000 }, (_, i) => i));
  assert.ok(counts.created > 0, "instrumentation must count the build");
  const afterBuild = counts.created;
  const view = sequence.range(100, 900);
  assert.equal(counts.created, afterBuild, "range view must create no nodes");
  assert.equal(counts.visited, 0, "range view must walk no nodes");
  assert.equal(view.length, 800);
  assert.equal(view.at(0), 100);
  assert.equal(view.at(799), 899);
  const appended = view.append(900);
  assert.equal(appended.length, 801);
  assert.equal(appended.at(800), 900);
  assert.equal(sequence.length, 1_000, "view append mutated the parent sequence");
  assert.equal(sequence.at(999), 999);
});

test("set through a bounded view replaces inside the view only (documented materialization)", () => {
  const sequence = snapshotSequenceOf(Array.from({ length: 1_000 }, (_, i) => i));
  const view = sequence.range(100, 200);
  const replaced = view.set(0, -1);
  assert.equal(replaced.length, 100, "bounded set keeps the view's own length");
  assert.equal(replaced.at(0), -1, "bounded set addresses the view-local index");
  assert.equal(replaced.at(1), 101);
  assert.equal(replaced.at(-1), 199);
  assert.equal(view.at(0), 100, "the retained view is unchanged");
  assert.equal(sequence.at(100), 100, "the parent sequence is unchanged");
  assert.throws(() => view.set(100, -1), RangeError, "view-local bounds apply");
  assert.throws(() => view.set(-1, -1), RangeError, "negative set index stays out of bounds");
});

// Regression for the bounded-window materialization boundary. `toArray()`
// on a tail view used to walk the entire underlying tree (10,000 visits for
// a 60-row window at 10,000 rows) while the iterator pruned; both now share
// the one range-aware traversal. Visits are counted inside the bundled
// production walk, so this fails if either path regresses to whole-history
// traversal — it cannot pass by measuring a test-side reimplementation.
test("materializing a fixed tail window visits only the window, at any history size", () => {
  const WINDOW = 60;
  const visitBound = WINDOW * 4 + 128;
  for (const size of [600, 2_400, 10_000, 50_000]) {
    const sequence = snapshotSequenceOf(Array.from({ length: size }, (_, i) => i));
    const tail = sequence.range(size - WINDOW);
    const expected = Array.from({ length: WINDOW }, (_, i) => size - WINDOW + i);

    resetCounts();
    assert.deepEqual(tail.toArray(), expected, `toArray values at ${size}`);
    assert.ok(counts.visited > 0, "instrumentation must count walk visits");
    assert.ok(
      counts.visited <= visitBound,
      `tail-${WINDOW} toArray visited ${counts.visited} nodes at ${size} rows, expected <= ${visitBound}`,
    );

    resetCounts();
    assert.deepEqual([...tail], expected, `iterator values at ${size}`);
    assert.ok(
      counts.visited <= visitBound,
      `tail-${WINDOW} iteration visited ${counts.visited} nodes at ${size} rows, expected <= ${visitBound}`,
    );
  }
});

test("range traversal edges: empty, negative index, nested and retained windows", () => {
  const sequence = snapshotSequenceOf(Array.from({ length: 10_000 }, (_, i) => i));

  resetCounts();
  assert.deepEqual(sequence.range(5_000, 5_000).toArray(), [], "empty range materializes empty");
  assert.ok(
    counts.visited <= 256,
    `empty range visited ${counts.visited} nodes, expected a pruned descent only`,
  );

  const nested = sequence.range(100, 9_000).range(200, 260);
  assert.equal(nested.length, 60);
  assert.equal(nested.at(0), 300);
  assert.equal(nested.at(-1), 359, "negative index reads from the nested view's end");
  assert.equal(nested.at(-61), undefined, "negative index past the nested start is out of bounds");
  assert.deepEqual(
    nested.toArray(),
    Array.from({ length: 60 }, (_, i) => 300 + i),
    "nested range materializes its own window",
  );

  const retained = sequence.range(9_940);
  const updated = sequence.set(9_999, -1).append(-2);
  assert.equal(retained.length, 60, "retained window keeps its length");
  assert.equal(retained.at(-1), 9_999, "retained window keeps its generation's values");
  assert.equal(updated.range(9_940).at(-2), -1, "the new generation's window sees the update");
});

test("one set/append at 600 vs 2400 creates path-copy nodes, not O(n)", () => {
  const measure = (count, update) => {
    const sequence = snapshotSequenceOf(Array.from({ length: count }, (_, i) => i));
    resetCounts();
    update(sequence, count);
    return counts.created;
  };
  for (const update of [
    (seq) => seq.set(17, -1),
    (seq, count) => seq.set(Math.min(1_177, count - 1), -1),
    (seq) => seq.append(-1),
  ]) {
    const small = measure(600, update);
    const large = measure(2_400, update);
    assert.ok(large <= 256, `expected logarithmic path copies, got ${large} at 2400`);
    assert.ok(large <= small * 4 + 64, `node copies grew with size (${small} -> ${large})`);
  }
});

test("map matches Map semantics: overwrite repeats, stored undefined, delete, retained snapshots", () => {
  const rand = mulberry32(99);
  const model = new Map();
  let map = emptySnapshotMap();
  const snapshots = [];
  const keys = Array.from({ length: 40 }, (_, i) => `key-${i}`);
  for (let step = 0; step < 500; step++) {
    const key = keys[Math.floor(rand() * keys.length)];
    const roll = rand();
    if (roll < 0.55) {
      const value = roll < 0.08 ? undefined : `value-${step}`;
      model.set(key, value);
      map = map.set(key, value);
    } else if (roll < 0.75) {
      model.delete(key);
      map = map.delete(key);
    }
    if (step % 83 === 0) snapshots.push([map, new Map(model)]);
    assert.equal(map.size, model.size);
    for (const probe of keys) {
      assert.equal(map.has(probe), model.has(probe), `has(${probe})`);
      assert.equal(map.get(probe), model.get(probe), `get(${probe})`);
    }
  }
  for (const [snapshot, expected] of snapshots) {
    assert.equal(snapshot.size, expected.size);
    assert.deepEqual(new Map(snapshot), expected, "retained map snapshot mutated");
  }
  const folded = [["b", 2], ["a", 1], ["b", 3]].reduce(
    (foldedMap, [key, value]) => foldedMap.set(key, value),
    emptySnapshotMap(),
  );
  assert.equal(folded.get("b"), 3, "later set must overwrite a repeated key");
});

test("map set/delete at 2400 entries creates path-copy nodes, not O(n)", () => {
  const build = (count) => {
    let map = emptySnapshotMap();
    for (let i = 0; i < count; i++) map = map.set(`call-${i}`, i);
    return map;
  };
  const measure = (count, update) => {
    const map = build(count);
    resetCounts();
    update(map);
    return counts.created;
  };
  for (const update of [
    (map) => map.set("call-17", -1),
    (map) => map.set("call-17", -1).set("call-17", -2),
    (map) => map.delete("call-17"),
  ]) {
    const small = measure(600, update);
    const large = measure(2_400, update);
    assert.ok(large <= 512, `expected logarithmic path copies, got ${large} at 2400`);
    assert.ok(large <= small * 4 + 64, `node copies grew with size (${small} -> ${large})`);
  }
});

/* ---------- bulk cold builds: O(N) creations, not N·log N path copies ---------- */

test("cold sequence build creates exactly one node per value at any size", () => {
  for (const size of [0, 1, 2, 3, 600, 2_400, 10_000, 50_000]) {
    const values = Array.from({ length: size }, (_, i) => i);
    resetCounts();
    const sequence = snapshotSequenceOf(values);
    assert.equal(
      counts.created,
      size,
      `cold build at ${size} created ${counts.created} nodes, expected exactly ${size} (one per value, no path copies)`,
    );
    assert.equal(sequence.length, size);
    assert.deepEqual(sequence.toArray(), values, `cold-built values at ${size}`);
    if (size > 0) {
      assert.equal(sequence.at(0), 0);
      assert.equal(sequence.at(-1), size - 1);
    }
  }
});

test("cold-built sequence keeps hot-update and retained-snapshot semantics", () => {
  const values = Array.from({ length: 10_000 }, (_, i) => i);
  const cold = snapshotSequenceOf(values);
  const updated = cold.set(9_999, -1).append(-2).set(0, -3);

  assert.deepEqual(cold.toArray(), values, "retained cold snapshot mutated by hot updates");
  assert.equal(cold.length, 10_000);
  assert.equal(updated.length, 10_001);
  assert.equal(updated.at(0), -3);
  assert.equal(updated.at(9_999), -1);
  assert.equal(updated.at(-1), -2);
  assert.deepEqual(
    [...updated.range(9_995)],
    [9_995, 9_996, 9_997, 9_998, -1, -2],
    "range over the cold-built generation sees the hot updates",
  );

  // A hot update after the cold build is still a path copy, not a rebuild.
  resetCounts();
  cold.set(5_000, -1);
  assert.ok(counts.created <= 256, `hot set after cold build created ${counts.created} nodes`);
});

test("cold map build creates exactly one node per distinct key, last duplicate wins", () => {
  for (const size of [0, 1, 3, 600, 2_400, 10_000, 50_000]) {
    const entries = Array.from({ length: size }, (_, i) => [`call-${i}`, i]);
    // Duplicates (including one key repeated many times) and a stored
    // undefined: native Map semantics keep the last value per key.
    entries.push(["call-0", -1], ["call-0", -2]);
    if (size > 3) entries.push(["call-3", undefined]);
    const distinct = new Map(entries).size;

    resetCounts();
    const map = snapshotMapOf(entries);
    assert.equal(
      counts.created,
      distinct,
      `cold map build at ${size} created ${counts.created} nodes, expected exactly ${distinct} distinct keys`,
    );
    assert.equal(map.size, distinct);
    const expected = [...new Map(entries).entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    assert.deepEqual([...map], expected, `cold-built map entries at ${size}`);
    assert.equal(map.get("call-0"), -2, "last duplicate wins, including at size 0");
    if (size > 3) {
      assert.equal(map.has("call-3"), true, "stored undefined is a real entry");
      assert.equal(map.get("call-3"), undefined);
    }
  }
});

test("cold-built map matches native Map across duplicates and keeps hot-update semantics", () => {
  const rand = mulberry32(7);
  const entries = [];
  for (let i = 0; i < 2_000; i++) {
    entries.push([`key-${Math.floor(rand() * 500)}`, rand() < 0.1 ? undefined : i]);
  }
  const model = new Map(entries);
  resetCounts();
  const cold = snapshotMapOf(entries);
  assert.equal(counts.created, model.size, "one node per distinct key after dedupe");

  const sortedModel = [...model.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  assert.deepEqual([...cold], sortedModel);

  const updated = cold.set("key-7", -1).delete("key-8").set("brand-new", 1);
  model.set("key-7", -1);
  model.delete("key-8");
  model.set("brand-new", 1);
  assert.deepEqual(
    [...updated],
    [...model.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    "hot updates after cold build diverge from native Map",
  );
  assert.deepEqual(
    [...cold],
    sortedModel,
    "retained cold map snapshot mutated by hot updates",
  );

  resetCounts();
  cold.set("key-7", -1);
  assert.ok(counts.created <= 512, `hot set after cold map build created ${counts.created} nodes`);
});

test("cold builds accept any iterable of pairs and empty inputs", () => {
  function* generated() {
    yield ["b", 2];
    yield ["a", 1];
    yield ["b", 3];
  }
  const map = snapshotMapOf(generated());
  assert.deepEqual([...map], [["a", 1], ["b", 3]], "generator input, last duplicate wins");
  assert.equal(snapshotMapOf([]).size, 0);
  assert.deepEqual([...snapshotMapOf(new Map([["x", 1]]))], [["x", 1]]);
});
