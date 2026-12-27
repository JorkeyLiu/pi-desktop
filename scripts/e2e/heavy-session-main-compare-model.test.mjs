// Deterministic coverage for the comparative latest-MAIN measurement
// model: arg parsing, scenario matrix dedupe, fixed-parent fixture shape,
// select params, and the per-projection median reduction. Pure — no host.
// Run: node --test scripts/e2e/heavy-session-main-compare-model.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildMainCompareRows,
  buildMainSelectParams,
  delegatedBody,
  median,
  parseMainCompareArgs,
  planMainCompareScenarios,
  summarizeMainCompareScenario,
} from "./heavy-session-main-compare-model.mjs";

test("args: defaults pin baseline axes; lists and flags parse; typos rejected", () => {
  const d = parseMainCompareArgs([]);
  assert.deepEqual(d.childRowsList, [0, 100, 1000]);
  assert.deepEqual(d.childBodyBytesList, [1024, 65536, 1048576]);
  assert.equal(d.baseChildRows, 100);
  assert.equal(d.reps, 3);
  const c = parseMainCompareArgs(["--child-rows=0,500", "--child-body-bytes=2048", "--reps=5", "--projection=plain", "--dry-run"]);
  assert.deepEqual(c.childRowsList, [0, 500]);
  assert.deepEqual(c.childBodyBytesList, [2048]);
  assert.equal(c.reps, 5);
  assert.deepEqual(c.projections, ["plain"]);
  assert.equal(c.dryRun, true);
  assert.throws(() => parseMainCompareArgs(["--bogus=1"]), /unknown flag/);
  assert.throws(() => parseMainCompareArgs(["--child-rows=-1"]), /non-negative/);
  assert.throws(() => parseMainCompareArgs(["--reps=0"]), /--reps out of range/);
  assert.throws(() => parseMainCompareArgs(["--projection=half"]), /facts\|plain/);
});

test("plan: baseline first, one axis at a time, deduped in order", () => {
  const scenarios = planMainCompareScenarios(parseMainCompareArgs([]));
  assert.deepEqual(
    scenarios.map((s) => [s.name, s.childRows, s.childBodyBytes]),
    [
      ["baseline", 100, 1024],
      ["rows-0", 0, 1024],
      ["rows-1000", 1000, 1024],
      ["bytes-65536", 100, 65536],
      ["bytes-1048576", 100, 1048576],
    ],
  );
});

test("fixture: parent skeleton fixed across scenarios; only delegated block grows", () => {
  const small = buildMainCompareRows({ childRows: 2, childBodyBytes: 10 });
  const big = buildMainCompareRows({ childRows: 4, childBodyBytes: 5000 });
  const mainOf = (rows) => rows.filter((r) => !r.parentToolCallId).map((r) => r.id);
  assert.deepEqual(mainOf(big), mainOf(small), "same parent ids/order for every scenario");
  assert.equal(small.filter((r) => r.parentToolCallId === "task-1").length, 2);
  assert.equal(big.filter((r) => r.parentToolCallId === "task-1").length, 4);
  assert.equal(delegatedBody(7, 5000).length, 5000);
  const bigChild = big.find((r) => r.id === "child-2");
  assert.equal(bigChild.content.length, 5000);
  const toolChild = big.find((r) => r.id === "child-1");
  assert.equal(toolChild.toolResult.content[0].text.length, 5000);
  assert.equal(big.at(-1).id, "main-tail");
  assert.equal(small.find((r) => r.id === "task-1").toolResult.details.delegationId, "del-1");
});

test("select params: bounded latest MAIN shape; facts flag only on the facts projection", () => {
  assert.deepEqual(buildMainSelectParams("s1", { messageLimit: 100, projection: "facts" }), {
    id: "s1", messageLimit: 100, historyScope: { kind: "main" }, projectChildFacts: true,
  });
  assert.deepEqual(buildMainSelectParams("s1", { messageLimit: 100, projection: "plain" }), {
    id: "s1", messageLimit: 100, historyScope: { kind: "main" },
  });
  assert.throws(() => buildMainSelectParams("s1", { messageLimit: 100, projection: "half" }), /unknown projection/);
});

test("summarize: medians per projection over all reps, raw reps retained", () => {
  const scenario = { name: "rows-1000", axis: "rows", childRows: 1000, childBodyBytes: 1024 };
  const rep = (durationMs, returnedBytes, childRowsReturned) => ({
    projection: "facts", durationMs, returnedBytes, returnedRows: 44, childRowsReturned, mainDisplayProjection: "childRunFacts",
  });
  const out = summarizeMainCompareScenario(scenario, [rep(30, 900, 0), rep(10, 700, 0), rep(20, 800, 0)], { nativePersistedBytes: 123 });
  assert.equal(out.delegatedBodyBytesTotal, 1000 * 1024);
  assert.equal(out.projections.facts.durationMsMedian, 20);
  assert.equal(out.projections.facts.returnedBytesMedian, 800);
  assert.equal(out.projections.facts.childRowsReturnedMedian, 0);
  assert.equal(out.measurements.length, 3);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([]), null);
});
