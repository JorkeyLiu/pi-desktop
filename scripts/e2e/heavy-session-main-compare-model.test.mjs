// Deterministic coverage for the comparative latest-MAIN / cold-boot
// measurement model: arg parsing, scenario matrix dedupe, fixed-parent
// multi-run fixture shape, select params for both surfaces, the
// delegation-runs marker/classification (old-host fallback explicit),
// semantic-equivalence folds, baseline diff, and the per-projection
// median reduction. Pure — no host.
// Run: node --test scripts/e2e/heavy-session-main-compare-model.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  aggregateDelegationRunsClassifications,
  buildMainCompareRows,
  buildProducerCompareRows,
  buildProducerRunRows,
  buildMainSelectParams,
  buildSelectParams,
  classifyDelegationRuns,
  compareToBaseline,
  delegatedBody,
  detectDelegationRunsMarker,
  buildScopedSelectParams,
  delegationChainCallIds,
  delegationRunHistoryCheck,
  delegationRunStorageFromFiles,
  expectedIndependentRetainedIds,
  independentBootEquivalence,
  scopedRecoveryEquivalence,
  distributeChildRows,
  mainDisplayEquivalence,
  median,
  producerPersistenceCheck,
  runningTaskRow,
  settledTaskRow,
  taskWaitRow,
  parseMainCompareArgs,
  planMainCompareScenarios,
  readResultLineCountOf,
  runtimeEquivalence,
  runtimeVsFullEquivalence,
  summarizeMainCompareScenario,
} from "./heavy-session-main-compare-model.mjs";

test("args: defaults pin baseline axes and candidate projections; lists and flags parse; typos rejected", () => {
  const d = parseMainCompareArgs([]);
  assert.deepEqual(d.childRowsList, [0, 100, 1000]);
  assert.deepEqual(d.childBodyBytesList, [1024, 65536, 1048576]);
  assert.equal(d.baseChildRows, 100);
  assert.equal(d.runs, 3);
  assert.equal(d.reps, 3);
  assert.deepEqual(d.projections, ["facts", "facts-delegation", "runtime", "runtime-delegation"]);
  assert.deepEqual(d.fixtures, ["canonical", "producer"]);// both fixture shapes by default
  const c = parseMainCompareArgs(["--child-rows=0,500", "--child-body-bytes=2048", "--runs=2", "--reps=5", "--projection=plain,runtime-delegation", "--baseline=/tmp/r.json", "--dry-run"]);
  assert.deepEqual(c.childRowsList, [0, 500]);
  assert.deepEqual(c.childBodyBytesList, [2048]);
  assert.equal(c.runs, 2);
  assert.equal(c.reps, 5);
  assert.deepEqual(c.projections, ["plain", "runtime-delegation"]);
  assert.equal(c.baselinePath, "/tmp/r.json");
  assert.equal(c.dryRun, true);
  assert.throws(() => parseMainCompareArgs(["--bogus=1"]), /unknown flag/);
  assert.throws(() => parseMainCompareArgs(["--child-rows=-1"]), /non-negative/);
  assert.throws(() => parseMainCompareArgs(["--runs=0"]), /--runs out of range/);
  assert.throws(() => parseMainCompareArgs(["--reps=0"]), /--reps out of range/);
  assert.throws(() => parseMainCompareArgs(["--projection=half"]), /--projection entries/);
  assert.deepEqual(parseMainCompareArgs(["--fixture=producer"]).fixtures, ["producer"]);
  assert.deepEqual(parseMainCompareArgs(["--fixture=canonical"]).fixtures, ["canonical"]);
  assert.throws(() => parseMainCompareArgs(["--fixture=live"]), /--fixture entries/);
  assert.throws(() => parseMainCompareArgs(["--fixture="]), /--fixture must name/);
});

test("plan: baseline first, one axis at a time, deduped in order, run count fixed, both fixtures", () => {
  const scenarios = planMainCompareScenarios(parseMainCompareArgs([]));
  assert.deepEqual(
    scenarios.map((s) => [s.name, s.fixture, s.childRows, s.childBodyBytes, s.runs]),
    [
      ["baseline:canonical", "canonical", 100, 1024, 3],
      ["baseline:producer", "producer", 100, 1024, 3],
      ["rows-0:canonical", "canonical", 0, 1024, 3],
      ["rows-0:producer", "producer", 0, 1024, 3],
      ["rows-1000:canonical", "canonical", 1000, 1024, 3],
      ["rows-1000:producer", "producer", 1000, 1024, 3],
      ["bytes-65536:canonical", "canonical", 100, 65536, 3],
      ["bytes-65536:producer", "producer", 100, 65536, 3],
      ["bytes-1048576:canonical", "canonical", 100, 1048576, 3],
      ["bytes-1048576:producer", "producer", 100, 1048576, 3],
    ],
  );
  const onlyProducer = planMainCompareScenarios(parseMainCompareArgs(["--fixture=producer"]));
  assert.equal(onlyProducer.length, 5);
  assert.ok(onlyProducer.every((s) => s.fixture === "producer"));
});

test("distribute: child rows split evenly across runs, remainder first", () => {
  assert.deepEqual(distributeChildRows(10, 3), [4, 3, 3]);
  assert.deepEqual(distributeChildRows(0, 3), [0, 0, 0]);
  assert.deepEqual(distributeChildRows(2, 3), [1, 1, 0]);
  assert.deepEqual(distributeChildRows(5, 1), [5]);
  assert.throws(() => distributeChildRows(5, 0), /positive integer/);
});

test("fixture: parent skeleton and run count fixed across scenarios; only delegated payload grows", () => {
  const small = buildMainCompareRows({ childRows: 2, childBodyBytes: 10, runs: 2 });
  const big = buildMainCompareRows({ childRows: 4, childBodyBytes: 5000, runs: 2 });
  const mainOf = (rows) => rows.filter((r) => !r.parentToolCallId).map((r) => r.id);
  assert.deepEqual(mainOf(big), mainOf(small), "same parent ids/order for every scenario");
  const taskIds = (rows) => rows.filter((r) => r.toolName === "Task").map((r) => r.id);
  assert.deepEqual(taskIds(small), ["task-0", "task-1"]);
  assert.deepEqual(taskIds(big), taskIds(small));
  assert.equal(small.filter((r) => r.parentToolCallId === "task-0").length, 1);
  assert.equal(big.filter((r) => r.parentToolCallId === "task-1").length, 2);
  // Real settlement shapes: per-run delegationId + resume chain + TaskWait.
  assert.equal(small.find((r) => r.id === "task-0").toolResult.details.delegationId, "del-0");
  assert.equal(small.find((r) => r.id === "task-1").toolArgs.resume, "del-0");
  assert.equal(small.find((r) => r.id === "task-1").toolResult.details.delegationId, "del-1");
  assert.equal(small.find((r) => r.id === "tail-wait").toolResult.details.delegations[0].delegationId, "del-1");
  assert.equal(delegatedBody(7, 5000).length, 5000);
  const bigChild = big.find((r) => r.id === "child-0-0");
  assert.equal(bigChild.content.length, 5000);
  const toolChild = big.find((r) => r.id === "child-0-1");
  assert.equal(toolChild.toolResult.content[0].text.length, 5000);
  // Default run count is 3 with del-0..del-2 settlements.
  const def = buildMainCompareRows({ childRows: 0, childBodyBytes: 1 });
  assert.deepEqual(taskIds(def), ["task-0", "task-1", "task-2"]);
  assert.equal(def.at(-1).id, "main-tail");
});

test("select params: main surface adds delegationRuns only on the candidate; runtime surface is the plain unbounded shape", () => {
  assert.deepEqual(buildMainSelectParams("s1", { messageLimit: 100, projection: "facts" }), {
    id: "s1", messageLimit: 100, historyScope: { kind: "main" }, projectChildFacts: true,
  });
  assert.deepEqual(buildMainSelectParams("s1", { messageLimit: 100, projection: "facts-delegation" }), {
    id: "s1", messageLimit: 100, historyScope: { kind: "main" }, projectChildFacts: true, delegationRuns: true,
  });
  assert.deepEqual(buildMainSelectParams("s1", { messageLimit: 100, projection: "plain" }), {
    id: "s1", messageLimit: 100, historyScope: { kind: "main" },
  });
  assert.deepEqual(buildSelectParams("s1", { messageLimit: 100, projection: "runtime" }), {
    id: "s1", runtimeProjection: true,
  });
  assert.deepEqual(buildSelectParams("s1", { messageLimit: 100, projection: "runtime-delegation" }), {
    id: "s1", runtimeProjection: true, delegationRuns: true,
  });
  assert.deepEqual(buildSelectParams("s1", { messageLimit: 100, projection: "full" }), { id: "s1" });
  assert.throws(() => buildSelectParams("s1", { messageLimit: 100, projection: "half" }), /unknown projection/);
});

test("marker: only the literal boolean delegationRuns:true proves the path; strings/folds/arrays never count", () => {
  assert.deepEqual(detectDelegationRunsMarker({ delegationRuns: true, session: { messages: [] } }), { present: true, source: "result.delegationRuns" });
  assert.deepEqual(detectDelegationRunsMarker({ session: { delegationRuns: true, messages: [] } }), { present: true, source: "session.delegationRuns" });
  assert.equal(detectDelegationRunsMarker({ session: { delegationRuns: "true", messages: [] } }).present, false, "string echo is malformed, never optimized");
  assert.equal(detectDelegationRunsMarker({ session: { delegationRuns: 1, messages: [] } }).present, false);
  assert.equal(detectDelegationRunsMarker({ session: { mainDisplayProjection: "delegationRuns", messages: [] } }).present, false, "folded discriminant does not prove the path");
  assert.equal(detectDelegationRunsMarker({ session: { delegationRuns: [{ run: 1 }] } }).present, false);
  assert.equal(detectDelegationRunsMarker({ session: { historyRuns: [{ run: 1 }] } }).present, false);
  assert.equal(detectDelegationRunsMarker({ session: { mainDisplayProjection: "childRunFacts" } }).present, false);
  assert.equal(detectDelegationRunsMarker(null).present, false);
});

test("classify: requested+marked=optimized, requested+unmarked=fallback (old host explicit), else not-requested", () => {
  const marked = { session: { delegationRuns: true, messages: [] } };
  const unmarked = { session: { messages: [] } };
  assert.equal(classifyDelegationRuns({ requested: true, detail: marked }), "optimized");
  assert.equal(classifyDelegationRuns({ requested: true, detail: unmarked }), "fallback");
  assert.equal(classifyDelegationRuns({ requested: false, detail: marked }), "not-requested");
  assert.equal(aggregateDelegationRunsClassifications(["optimized", "optimized"]), "optimized");
  assert.equal(aggregateDelegationRunsClassifications(["optimized", "fallback"]), "mixed");
  assert.equal(aggregateDelegationRunsClassifications([]), "not-measured");
});

const factsPage = (marker) => ({
  session: {
    id: "s1",
    mainDisplayProjection: "childRunFacts",
    ...(marker ? { delegationRuns: true } : {}),
    messages: [
      { id: "task-0", role: "tool", toolName: "Task", toolCallId: "task-0", childRunFacts: { hasRunFacts: true, hasAnswer: true } },
      { id: "main-tail", role: "assistant", content: "tail" },
    ],
  },
});

test("equivalence (main): marker aside, facts pages must be identical; any row drift names its key", () => {
  assert.equal(mainDisplayEquivalence(factsPage(false), factsPage(true)).status, "equal");
  assert.equal(mainDisplayEquivalence(null, factsPage(true)).status, "not-measured");
  const drifted = factsPage(true);
  drifted.session.messages[0].childRunFacts.hasAnswer = false;
  const result = mainDisplayEquivalence(factsPage(false), drifted);
  assert.equal(result.status, "different");
  assert.equal(result.difference, "messages");
});

test("equivalence (runtime): canonical equality; mainDisplayProjection participates (never stripped)", () => {
  const rt = (marker) => ({ session: { id: "s1", messages: [{ id: "m1", content: "x" }], ...(marker ? { delegationRuns: true } : {}) } });
  assert.equal(runtimeEquivalence(rt(false), rt(true)).status, "equal");
  const folded = { session: { id: "s1", mainDisplayProjection: "delegationRuns", messages: [{ id: "m1", content: "x" }] } };
  const plain = { session: { mainDisplayProjection: "childRunFacts", id: "s1", messages: [{ id: "m1", content: "x" }] } };
  // A changed display projection is a real difference: it participates
  // in canonical form on both sides, never stripped as a marker.
  assert.equal(runtimeEquivalence(plain, folded).status, "different");
  assert.equal(runtimeEquivalence(folded, folded).status, "equal");
  // delegationRunHistory metadata alone never causes a diff.
  const withMeta = { session: { id: "s1", delegationRuns: true, delegationRunHistory: [{ callId: "task-0", childCount: 3, readFiles: [], readLineCount: 0 }], messages: [{ id: "m1", content: "x" }] } };
  assert.equal(runtimeEquivalence(rt(false), withMeta).status, "equal", "metadata alone must not diff");
});

test("runtime vs full: ids/order preserved, parent rows identical, reduced read line counts recomputed (JS split semantics)", () => {
  assert.equal(readResultLineCountOf(""), 0);
  assert.equal(readResultLineCountOf("one"), 1);
  assert.equal(readResultLineCountOf("one\ntwo\n"), 3);
  assert.equal(readResultLineCountOf({ content: [{ type: "text", text: "a\nb" }, { type: "image" }] }), 3);
  assert.equal(readResultLineCountOf(null), 0);
  const full = { session: { messages: [
    { id: "task-0", role: "tool", toolName: "Task", content: "" },
    { id: "child-0-1", role: "tool", toolName: "Read", content: "", toolResult: { content: [{ type: "text", text: "l1\nl2\nl3" }] } },
    { id: "child-0-0", role: "assistant", content: "answer" },
  ] } };
  const runtime = { session: { messages: [
    { id: "task-0", role: "tool", toolName: "Task", content: "" },
    { id: "child-0-1", role: "tool", toolName: "Read", content: "", childPayloadSummary: { hasContent: true, hasThinking: false, readResultLineCount: 3 } },
    { id: "child-0-0", role: "assistant", content: "answer" },
  ] } };
  assert.equal(runtimeVsFullEquivalence(runtime, full).status, "equal");
  const wrong = structuredClone(runtime);
  wrong.session.messages[1].childPayloadSummary.readResultLineCount = 2;
  const bad = runtimeVsFullEquivalence(wrong, full);
  assert.equal(bad.status, "different");
  assert.deepEqual(bad.differences, ["line-count:child-0-1"]);
  const dropped = structuredClone(runtime);
  dropped.session.messages.pop();
  assert.equal(runtimeVsFullEquivalence(dropped, full).status, "different");
  assert.equal(runtimeVsFullEquivalence(runtime, null).status, "not-measured");
});

test("summarize: medians per projection, cold first rep, marker classification aggregated, raw reps retained", () => {
  const scenario = { name: "rows-1000", axis: "rows", childRows: 1000, childBodyBytes: 1024, runs: 3 };
  const rep = (projection, durationMs, returnedBytes, extra = {}) => ({
    projection, durationMs, returnedBytes, returnedRows: 44, childRowsReturned: 0,
    mainDisplayProjection: "childRunFacts", ...extra,
  });
  const out = summarizeMainCompareScenario(scenario, [
    rep("facts", 30, 900), rep("facts", 10, 700), rep("facts", 20, 800),
    rep("facts-delegation", 5, 800, { delegationRunsClassification: "optimized", delegationRunsMarkerSource: "session.delegationRuns" }),
    rep("facts-delegation", 7, 800, { delegationRunsClassification: "optimized", delegationRunsMarkerSource: "session.delegationRuns" }),
    rep("runtime-delegation", 9, 5000, { delegationRunsClassification: "fallback", delegationRunsMarkerSource: null }),
  ], { nativePersistedBytes: 123 }, { reopenMs: 42 });
  assert.equal(out.delegatedBodyBytesTotal, 1000 * 1024);
  assert.equal(out.runs, 3);
  assert.equal(out.reopenMs, 42);
  assert.equal(out.projections.facts.durationMsMedian, 20);
  assert.equal(out.projections.facts.durationMsFirst, 30);
  assert.equal(out.projections.facts.returnedBytesMedian, 800);
  assert.equal(out.projections.facts.delegationRunsClassification, "not-requested");
  assert.equal(out.projections["facts-delegation"].delegationRunsClassification, "optimized");
  assert.deepEqual(out.projections["facts-delegation"].delegationRunsMarkerSources, ["session.delegationRuns"]);
  assert.equal(out.projections["runtime-delegation"].delegationRunsClassification, "fallback");
  assert.equal(out.measurements.length, 6);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  assert.equal(median([]), null);
});

test("baseline: medians diffed by scenario key; unmatched scenarios reported, never dropped", () => {
  const current = [{
    name: "rows-1000", childRows: 1000, childBodyBytes: 1024, runs: 3,
    projections: { facts: { durationMsMedian: 20, returnedBytesMedian: 800, delegationRunsClassification: "not-requested" } },
  }];
  const baselineReport = { scenarios: [
    { name: "rows-1000", childRows: 1000, childBodyBytes: 1024, runs: 3, projections: { facts: { durationMsMedian: 40, returnedBytesMedian: 800, delegationRunsClassification: "not-requested" } } },
    { name: "extra", childRows: 1, childBodyBytes: 1, runs: 3, projections: {} },
  ] };
  const [entry] = compareToBaseline(current, baselineReport);
  assert.equal(entry.status, "compared");
  assert.equal(entry.projections.facts.durationRatio, 0.5);
  assert.deepEqual(compareToBaseline([{ name: "nope", childRows: 7, childBodyBytes: 7, runs: 3, projections: {} }], baselineReport), [{ name: "nope", status: "no-baseline-match" }]);
  assert.throws(() => compareToBaseline(current, {}), /no scenarios array/);
});

test("producer rows: running Task stringified shape, settled same-id rewrite, TaskWait names every run", () => {
  const running = runningTaskRow(1);
  assert.equal(running.id, "task-1");
  assert.equal(running.toolCallId, "task-1");
  const parsed = JSON.parse(running.content);
  assert.match(parsed.content[0].text, /Delegation del-1 started: the explorer subagent is working in the background/);
  assert.equal(parsed.details.status, "running");
  assert.equal(parsed.details.turns, 0);
  assert.equal(parsed.details.toolCalls, 0);
  assert.equal("completedAt" in parsed.details, false);
  assert.equal(running.toolResult.details.status, "running");
  const settled = settledTaskRow(running, 1);
  assert.equal(settled.id, running.id);
  assert.equal(JSON.parse(settled.content).content[0].text, "Delegation del-1: completed.");
  assert.equal(settled.toolResult.details.status, "completed");
  assert.equal(settled.toolResult.details.delegationId, "del-1");
  assert.equal(settled.toolArgs.resume, "del-0");
  // The running copy is untouched by the settlement clone.
  assert.equal(running.toolResult.details.status, "running");
  const wait = taskWaitRow(3);
  assert.equal(wait.id, "tail-wait");
  assert.deepEqual(JSON.parse(wait.content).details.delegations.map((d) => d.delegationId), ["del-0", "del-1", "del-2"]);
  assert.equal(wait.toolResult.details.delegations[2].status, "completed");
});

test("producer sequence: running Task -> children -> settled rewrite; import/append split and deduped count", () => {
  const runRows = buildProducerRunRows({ r: 2, childRows: 3, childBodyBytes: 16 });
  assert.deepEqual(runRows.map((x) => x.id), ["task-2", "child-2-0", "child-2-1", "child-2-2", "task-2"]);
  assert.equal(runRows[0].toolResult.details.status, "running");
  assert.equal(runRows.at(-1).toolResult.details.status, "completed");
  assert.ok(runRows.slice(1, -1).every((x) => x.parentToolCallId === "task-2"));
  const built = buildProducerCompareRows({ childRows: 6, childBodyBytes: 16, runs: 3, mainRows: 4, tailRows: 3 });
  assert.deepEqual(built.importRows.map((x) => x.id), ["main-0", "main-1", "main-2", "main-3", "carrier-0"]);
  assert.equal(built.appendRows[0].id, "task-0");
  assert.equal(built.appendRows[0].toolResult.details.status, "running");
  const unique = new Set(built.allRows.map((x) => x.id)).size;
  assert.equal(unique, built.allRows.length - 3, "one duplicate Task id per run");
  const waitIdx = built.appendRows.findIndex((x) => x.id === "tail-wait");
  assert.ok(waitIdx > 0);
  assert.deepEqual(built.appendRows[waitIdx].toolResult.details.delegations.map((d) => d.delegationId), ["del-0", "del-1", "del-2"]);
  // Canonical settled fixture is a distinct shape (empty Task contents).
  const canonical = buildMainCompareRows({ childRows: 6, childBodyBytes: 16, runs: 3, mainRows: 4, tailRows: 3 });
  assert.equal(canonical.find((x) => x.id === "task-0").content, "");
  assert.equal(canonical.filter((x) => x.id === "task-0").length, 1);
});

test("producer persistence: deduped settled detail passes; unsettled/missing/duplicate/orphan fail with stable codes", () => {
  const { allRows } = buildProducerCompareRows({ childRows: 4, childBodyBytes: 16, runs: 2, mainRows: 2, tailRows: 3 });
  // Simulate host keep-last dedupe: last copy wins at the first slot.
  const byId = new Map();
  for (const row of allRows) byId.set(row.id, row);
  const detail = { session: { messages: [...byId.values()] } };
  assert.deepEqual(producerPersistenceCheck(detail, { runs: 2 }), { status: "pass", failures: [] });
  const unsettled = structuredClone(detail);
  unsettled.session.messages.find((x) => x.id === "task-1").toolResult.details.status = "running";
  assert.equal(producerPersistenceCheck(unsettled, { runs: 2 }).status, "fail");
  assert.ok(producerPersistenceCheck(unsettled, { runs: 2 }).failures.includes("task-1-not-settled:running"));
  const missingWait = structuredClone(detail);
  missingWait.session.messages.find((x) => x.id === "tail-wait").toolResult.details.delegations = [];
  assert.ok(producerPersistenceCheck(missingWait, { runs: 2 }).failures.includes("taskwait-missing-del-0"));
  const duplicated = structuredClone(detail);
  duplicated.session.messages.push(structuredClone(duplicated.session.messages[0]));
  assert.ok(producerPersistenceCheck(duplicated, { runs: 2 }).failures.some((f) => f.startsWith("duplicate:")));
  const orphaned = structuredClone(detail);
  orphaned.session.messages.find((x) => x.parentToolCallId === "task-0").parentToolCallId = "task-gone";
  assert.ok(producerPersistenceCheck(orphaned, { runs: 2 }).failures.some((f) => f.startsWith("orphan:")));
});

test("baseline: fixture is part of the scenario key; fixture-less old reports match canonical only", () => {
  const proj = { facts: { durationMsMedian: 10, returnedBytesMedian: 100, delegationRunsClassification: "not-requested" } };
  const baselineReport = { scenarios: [
    { name: "rows-1000", childRows: 1000, childBodyBytes: 1024, runs: 3, projections: proj },
    { name: "rows-1000:producer", fixture: "producer", childRows: 1000, childBodyBytes: 1024, runs: 3, projections: proj },
  ] };
  const canonical = [{ name: "rows-1000:canonical", fixture: "canonical", childRows: 1000, childBodyBytes: 1024, runs: 3, projections: proj }];
  const producer = [{ name: "rows-1000:producer", fixture: "producer", childRows: 1000, childBodyBytes: 1024, runs: 3, projections: proj }];
  assert.equal(compareToBaseline(canonical, baselineReport)[0].status, "compared");
  assert.equal(compareToBaseline(producer, baselineReport)[0].status, "compared");
  const producerOnlyBaseline = { scenarios: [baselineReport.scenarios[1]] };
  assert.deepEqual(compareToBaseline(canonical, producerOnlyBaseline), [{ name: "rows-1000:canonical", status: "no-baseline-match" }]);
});

test("storage fold: .head/.gen<N>.snap/.tail summed by kind; absent storage is explicit nulls, near-miss names ignored", () => {
  const absent = delegationRunStorageFromFiles([{ name: "s1.jsonl", size: 10 }, { name: "s1.delegation-runs.bogus", size: 99 }, { name: "s1.children.gen1.pack", size: 99 }]);
  assert.deepEqual(absent, { present: false, headBytes: null, snapBytes: null, tailBytes: null, totalBytes: null, generations: [] });
  const present = delegationRunStorageFromFiles([
    { name: "s1.delegation-runs.head", size: 200 },
    { name: "s1.delegation-runs.gen1.snap", size: 1000 },
    { name: "s1.delegation-runs.gen1.tail", size: 300 },
    { name: "s1.delegation-runs.gen2.snap", size: 50 },
    { name: "s1.delegation-runs.genX.snap", size: 7 },
    { name: "s1.delegation-runs.bogus", size: 7 },
    { name: "s1.children.gen1.pack", size: 7 },
  ]);
  assert.deepEqual(present, { present: true, headBytes: 200, snapBytes: 1050, tailBytes: 300, totalBytes: 1550, generations: [1, 2] });
});

test("fixtures: every child agentName equals its parent Task details.agent (canonical and producer)", () => {
  for (const rows of [
    buildMainCompareRows({ childRows: 5, childBodyBytes: 8, runs: 2 }),
    buildProducerCompareRows({ childRows: 5, childBodyBytes: 8, runs: 2 }).allRows,
  ]) {
    const taskAgent = new Map(rows.filter((r) => r.toolName === "Task").map((r) => [r.toolCallId ?? r.id, r.toolResult?.details?.agent]));
    for (const row of rows) {
      if (!row.parentToolCallId) continue;
      assert.equal(row.agentName, taskAgent.get(row.parentToolCallId), `agentName of ${row.id}`);
      assert.ok(row.agentName, "agentName present");
    }
  }
});

const bootFull = () => ({ session: { messages: [
  { id: "main-0", role: "user", content: "q", status: "complete", createdAt: "2026-01-01T00:00:00.000Z" },
  { id: "task-0", role: "tool", toolName: "Task", toolCallId: "task-0", content: "", toolResult: { content: [{ type: "text", text: "Delegation del-0: completed." }], details: { delegationId: "del-0", agent: "explorer", status: "completed" } } },
  { id: "child-0-0", role: "assistant", content: "a0", parentToolCallId: "task-0", agentName: "explorer", createdAt: "2026-01-01T00:00:01.000Z" },
  { id: "child-0-1", role: "tool", toolName: "Read", toolCallId: "child-call-0-1", content: "", parentToolCallId: "task-0", agentName: "explorer", createdAt: "2026-01-01T00:00:02.000Z", toolArgs: { path: "f.txt" }, toolResult: { content: [{ type: "text", text: "l1\nl2" }] } },
  { id: "child-0-2", role: "assistant", content: "final answer", parentToolCallId: "task-0", agentName: "explorer", createdAt: "2026-01-01T00:00:03.000Z" },
  { id: "tail-wait", role: "tool", toolName: "TaskWait", toolCallId: "tail-wait", content: "", toolResult: { content: [{ type: "text", text: "done" }], details: { delegations: [{ delegationId: "del-0" }] } } },
  { id: "main-tail", role: "assistant", content: "tail", status: "complete", createdAt: "2026-01-01T00:00:04.000Z" },
] } });

test("independent retained set: main + structural + final assistant per call; ordinary children omitted", () => {
  const retained = expectedIndependentRetainedIds(bootFull());
  assert.deepEqual([...retained].sort(), ["child-0-2", "main-0", "main-tail", "tail-wait", "task-0"]);
});

test("independent boot equivalence: intentional omission equal; missing/mutated/extra retained rows are different, metadata alone never diffs", () => {
  const full = bootFull();
  const boot = (rows, extra = {}) => ({ session: { id: "s1", delegationRuns: true, ...extra, messages: rows } });
  const retainedRows = () => full.session.messages.filter((r) => expectedIndependentRetainedIds(full).has(r.id));
  assert.equal(independentBootEquivalence(boot(retainedRows()), full).status, "equal");
  assert.equal(independentBootEquivalence(boot(retainedRows(), { delegationRunHistory: [{ callId: "task-0", childCount: 2, readFiles: ["f.txt"], readLineCount: 2 }] }), full).status, "equal", "metadata alone must not diff");
  const missing = boot(retainedRows().filter((r) => r.id !== "child-0-2"));
  const missResult = independentBootEquivalence(missing, full);
  assert.equal(missResult.status, "different");
  assert.ok(missResult.differences.includes("missing-retained:child-0-2"));
  const mutated = boot(structuredClone(retainedRows()));
  mutated.session.messages.find((r) => r.id === "task-0").toolResult.details.status = "running";
  assert.equal(independentBootEquivalence(mutated, full).status, "different", "true regression must not read equal");
  const extra = boot([...retainedRows(), structuredClone(full.session.messages.find((r) => r.id === "child-0-0"))]);
  assert.equal(independentBootEquivalence(extra, full).status, "different", "retained ordinary child breaks the omission contract");
  assert.equal(independentBootEquivalence(null, full).status, "not-measured");
});

test("delegationRunHistory: counts/stats validated against full oracle (total direct childCount only); wrong or missing metadata fails", () => {
  const full = bootFull();
  const withHistory = (history) => ({ session: { delegationRuns: true, delegationRunHistory: history, messages: [] } });
  // Total direct basis: 3 children of task-0 (final assistant retained -> 2 omitted, which must NOT pass).
  const omittedBasis = delegationRunHistoryCheck(withHistory([{ callId: "task-0", childCount: 2, readFiles: ["f.txt"], readLineCount: 2, lastRowAt: Date.parse("2026-01-01T00:00:03.000Z") }]), full);
  assert.equal(omittedBasis.status, "fail", "omitted-basis childCount must not pass");
  assert.ok(omittedBasis.failures.includes("run-history-child-count:task-0"));
  assert.equal(delegationRunHistoryCheck(withHistory([{ callId: "task-0", childCount: 3, readFiles: ["f.txt"], readLineCount: 2, lastRowAt: Date.parse("2026-01-01T00:00:03.000Z") }]), full).status, "pass");
  const wrongCount = delegationRunHistoryCheck(withHistory([{ callId: "task-0", childCount: 9, readFiles: ["f.txt"], readLineCount: 2 }]), full);
  assert.ok(wrongCount.failures.includes("run-history-child-count:task-0"));
  const wrongLines = delegationRunHistoryCheck(withHistory([{ callId: "task-0", childCount: 2, readFiles: ["f.txt"], readLineCount: 5 }]), full);
  assert.ok(wrongLines.failures.includes("run-history-read-line-count:task-0"));
  const missing = delegationRunHistoryCheck(withHistory([]), full);
  assert.ok(missing.failures.includes("run-history-missing:task-0"));
  assert.equal(delegationRunHistoryCheck({ session: { messages: [] } }, full).status, "fail", "absent metadata on an independent boot fails");
  assert.equal(delegationRunHistoryCheck(null, full).status, "not-measured");
});

test("scoped recovery: exact child rows of the call vs full oracle; params carry no delegationRuns flag", () => {
  assert.deepEqual(buildScopedSelectParams("s1", { delegationId: "del-0" }), { id: "s1", historyScope: { kind: "delegation", id: "del-0" } });
  const full = bootFull();
  const children = full.session.messages.filter((r) => r.parentToolCallId === "task-0");
  assert.equal(scopedRecoveryEquivalence({ session: { messages: structuredClone(children) } }, full, { delegationId: "del-0" }).status, "equal");
  const short = { session: { messages: structuredClone(children.slice(0, 2)) } };
  const shortResult = scopedRecoveryEquivalence(short, full, { delegationId: "del-0" });
  assert.equal(shortResult.status, "different");
  assert.ok(shortResult.differences.includes("missing:child-0-2"));
  assert.equal(scopedRecoveryEquivalence(null, full, { delegationId: "del-0" }).status, "not-measured");
});

test("scoped recovery resume chain: producer 2 calls x 50, del-1 resumes del-0 — BOTH scoped queries expect all 100 in order, not 50", () => {
  const { allRows } = buildProducerCompareRows({ childRows: 100, childBodyBytes: 64, runs: 2 });
  // Dedupe running+settled Task rows keep-last, mirroring the full read.
  const byId = new Map();
  for (const row of allRows) byId.set(row.id, row); // existing key keeps first slot, last value wins
  const full = { session: { messages: [...byId.values()] } };
  const tasks = full.session.messages.filter((r) => r.toolName === "Task");
  assert.equal(tasks.length, 2);
  assert.equal(tasks[1].toolArgs.resume, "del-0");
  assert.deepEqual([...delegationChainCallIds(full, "del-0")].sort(), ["task-0", "task-1"]);
  assert.deepEqual([...delegationChainCallIds(full, "del-1")].sort(), ["task-0", "task-1"]);
  assert.deepEqual([...delegationChainCallIds(full, "task-0")].sort(), ["task-0", "task-1"], "bare call id enters the same chain");
  const chainChildren = full.session.messages.filter((r) => r.parentToolCallId === "task-0" || r.parentToolCallId === "task-1");
  assert.equal(chainChildren.length, 100);
  for (const delegationId of ["del-0", "del-1"]) {
    const scoped = { session: { messages: structuredClone(chainChildren) } };
    assert.equal(scopedRecoveryEquivalence(scoped, full, { delegationId }).status, "equal", `${delegationId} returns all 100 chain children in order`);
    const directOnly = { session: { messages: structuredClone(chainChildren.filter((r) => r.parentToolCallId === (delegationId === "del-0" ? "task-0" : "task-1"))) } };
    assert.equal(directOnly.session.messages.length, 50);
    const directResult = scopedRecoveryEquivalence(directOnly, full, { delegationId });
    assert.equal(directResult.status, "different", `${delegationId} with only its 50 direct children must not pass`);
    assert.ok(directResult.differences.includes("row-count"));
  }
  const reordered = { session: { messages: structuredClone(chainChildren).reverse() } };
  assert.equal(scopedRecoveryEquivalence(reordered, full, { delegationId: "del-0" }).status, "different", "reversed chain order must fail");
});
