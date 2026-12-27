// Deterministic coverage for the cross-session concurrency benchmark
// model: arg parsing, variant/replicate plan, request shapes for both
// primary surfaces, the clean-vs-mixed batch, canonical digests, the
// timing fold, and every verdict branch (pass / fail / invalid-no-
// overlap). Pure — no host, no clock.
// Run: node --test scripts/e2e/cross-session-concurrency-model.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  buildBatchPlan,
  buildDelegatingSessionRows,
  buildHeavySessionRows,
  buildTinySessionRows,
  CONCURRENCY_DEFAULTS,
  canonicalDigest,
  canonicalRowsEstimate,
  evaluateReplicate,
  foldOpTiming,
  opDetail,
  parseConcurrencyArgs,
  plainFactsParams,
  planConcurrencyRuns,
  prefixFixtureRows,
  primarySelectParams,
  summarizeDistribution,
  summarizeReplicates,
} from "./cross-session-concurrency-model.mjs";

const IDS = { aSessionId: "A", bTinySessionId: "B", bDelegSessionId: "BD", messageLimit: 100 };

test("args: defaults pin both clean primaries; flags parse; typos and ranges rejected", () => {
  const d = parseConcurrencyArgs([]);
  assert.deepEqual(d.variants, ["clean-display", "clean-runtime"]);
  assert.equal(d.reps, 1);
  assert.equal(d.runs, CONCURRENCY_DEFAULTS.runs);
  assert.equal(d.childRows, CONCURRENCY_DEFAULTS.childRows);
  assert.equal(d.submitDelayMs, 75);
  assert.equal(d.dryRun, false);

  const c = parseConcurrencyArgs(["--variant=mixed-display", "--reps=3", "--runs=4", "--child-rows=500", "--child-body-bytes=2048", "--submit-delay-ms=10", "--out=/tmp/r.json", "--dry-run"]);
  assert.deepEqual(c.variants, ["mixed-display"]);
  assert.equal(c.reps, 3);
  assert.equal(c.runs, 4);
  assert.equal(c.childRows, 500);
  assert.equal(c.childBodyBytes, 2048);
  assert.equal(c.submitDelayMs, 10);
  assert.equal(c.outPath, "/tmp/r.json");
  assert.equal(c.dryRun, true);

  assert.throws(() => parseConcurrencyArgs(["--variants=x"]), /unknown flag/);
  assert.throws(() => parseConcurrencyArgs(["--variant=turbo"]), /--variant entries must be one of/);
  assert.throws(() => parseConcurrencyArgs(["--reps=0"]), /--reps out of range/);
  assert.throws(() => parseConcurrencyArgs(["--child-rows=-1"]), /--child-rows must be a non-negative integer/);
});

test("plan: one fresh replicate per (variant, rep), surfaces and batch modes pinned", () => {
  const plans = planConcurrencyRuns(parseConcurrencyArgs(["--variant=clean-display,mixed-runtime", "--reps=2"]));
  assert.deepEqual(plans.map((p) => p.name), ["clean-display/rep1", "clean-display/rep2", "mixed-runtime/rep1", "mixed-runtime/rep2"]);
  assert.deepEqual(plans.map((p) => [p.primary, p.batchMode]), [["display", "clean"], ["display", "clean"], ["runtime", "mixed"], ["runtime", "mixed"]]);
});

test("request shapes: display primary is the real renderer opt-in; runtime primary is runtimeProjection+delegationRuns", () => {
  const config = parseConcurrencyArgs([]);
  assert.deepEqual(primarySelectParams("A", config, "display"), {
    id: "A", messageLimit: 100, historyScope: { kind: "main" }, projectChildFacts: true, delegationRuns: true,
  });
  assert.deepEqual(primarySelectParams("A", config, "runtime"), {
    id: "A", runtimeProjection: true, delegationRuns: true,
  });
  const plain = plainFactsParams("A", config);
  assert.equal(plain.projectChildFacts, true);
  assert.equal(plain.delegationRuns, undefined);
});

test("batch: clean excludes same-A competitors; mixed adds them; marker expectations pinned", () => {
  const clean = buildBatchPlan({ ...IDS, batchMode: "clean" });
  assert.deepEqual(clean.map((o) => o.label), [
    "B_tiny_main_facts_deleg", "B_tiny_main_facts", "B_deleg_main_facts_deleg",
    "B_tiny_getSummary", "settings_get", "app_health", "session_list", "projects_list",
  ]);
  const mixed = buildBatchPlan({ ...IDS, batchMode: "mixed" });
  assert.ok(mixed.some((o) => o.label === "A_main_facts_deleg" && o.expectMarker));
  assert.ok(mixed.some((o) => o.label === "A_getSummary" && o.method === "session.getSummary"));
  assert.ok(clean.find((o) => o.label === "B_deleg_main_facts_deleg").expectMarker);
  assert.equal(clean.find((o) => o.label === "B_tiny_main_facts_deleg").expectMarker, false);
  // B reads target B sessions, never A, in clean mode.
  assert.ok(clean.filter((o) => o.method === "session.get").every((o) => o.params.id !== "A"));
});

test("fixtures: A reuses the canonical builder at config scale; B deleg is one run; B tiny is three turns", () => {
  const config = parseConcurrencyArgs(["--runs=2", "--child-rows=10", "--child-body-bytes=64", "--main-rows=4"]);
  const a = buildHeavySessionRows(config);
  assert.equal(a.filter((r) => r.toolName === "Task").length, 2);
  assert.equal(a.filter((r) => r.parentToolCallId).length, 10);

  const bd = buildDelegatingSessionRows(config);
  assert.equal(bd.filter((r) => r.toolName === "Task").length, 1);
  assert.ok(bd.some((r) => r.parentToolCallId));

  const tiny = buildTinySessionRows();
  assert.equal(tiny.length, 3);
  assert.ok(tiny.every((r) => !r.parentToolCallId));

  // Prefixing namespaces identities without breaking lineage links:
  // children still point at their (prefixed) Task call, and A/B ids
  // seeded into one host data dir can no longer collide.
  const aIds = new Set(a.map((r) => r.id));
  const bdIds = new Set(bd.map((r) => r.id));
  assert.ok([...bdIds].every((id) => !aIds.has(id)));
  const taskIds = new Set(bd.filter((r) => r.toolName === "Task").map((r) => r.toolCallId));
  assert.ok(bd.filter((r) => r.parentToolCallId).every((r) => taskIds.has(r.parentToolCallId)));
  const prefixed = prefixFixtureRows(bd, "x");
  assert.ok(prefixed.every((r) => r.id.startsWith("x-")));
  assert.notEqual(bd[0].id.startsWith("x-"), true);
});

test("prefixFixtureRows: remaps delegation ids, resume links, and TaskWait delegations consistently", () => {
  const rows = prefixFixtureRows(buildDelegatingSessionRows(parseConcurrencyArgs([])), "s1");
  const task = rows.find((r) => r.toolName === "Task");
  assert.equal(task.toolResult.details.delegationId, "s1-bd-del-0");
  const alone = prefixFixtureRows(buildHeavySessionRows(parseConcurrencyArgs(["--runs=2", "--child-rows=4"])), "a1");
  const second = alone.find((r) => r.toolName === "Task" && r.toolArgs.resume);
  assert.equal(second.toolArgs.resume, "a1-a-del-0");
  const wait = alone.find((r) => r.toolName === "TaskWait");
  assert.ok(wait.toolResult.details.delegations.every((d) => d.delegationId.startsWith("a1-")));
});

test("canonicalDigest: strips marker/history/updatedAt, keeps content, key-order insensitive", () => {
  const base = { session: { id: "A", updatedAt: "t1", messages: [{ id: "m1", content: "x" }] } };
  const decorated = { session: { messages: [{ content: "x", id: "m1" }], updatedAt: "t2", id: "A", delegationRuns: true, delegationRunHistory: [1, 2] } };
  assert.equal(canonicalDigest(base), canonicalDigest(decorated));
  const changed = structuredClone(decorated);
  changed.session.messages[0].content = "y";
  assert.notEqual(canonicalDigest(base), canonicalDigest(changed));
});

test("opDetail: classification follows the requested flag and the literal marker; counts for lists", () => {
  const marked = { session: { id: "A", delegationRuns: true, messages: [{ parentToolCallId: "t" }, {}] } };
  const d = opDetail(marked, { requestedDelegationRuns: true });
  assert.equal(d.classification, "optimized");
  assert.equal(d.childRowsReturned, 1);
  assert.equal(opDetail({ session: { id: "A", messages: [] } }, { requestedDelegationRuns: true }).classification, "fallback");
  assert.equal(opDetail({ sessions: [1, 2, 3] }).sessionListCount, 3);
  assert.equal(opDetail(null, { error: "boom" }).error, "boom");
  assert.equal(opDetail(null, { error: "boom" }).canonicalDigest, null);
});

test("foldOpTiming: offsets, overlap, and completion-relative signs", () => {
  const primary = { submitMs: 1000, completeMs: 3000 };
  const during = foldOpTiming(primary, { submitMs: 1075, completeMs: 2900 });
  assert.equal(during.submitOffsetFromPrimaryMs, 75);
  assert.equal(during.completeMinusPrimaryCompleteMs, -100);
  assert.equal(during.overlapsPrimary, true);
  assert.equal(during.completedBeforePrimary, true);
  assert.equal(during.durationMs, 1825);

  const late = foldOpTiming(primary, { submitMs: 3100, completeMs: 3200 });
  assert.equal(late.overlapsPrimary, false);
  assert.equal(late.submittedDuringPrimary, false);
  assert.ok(late.completeMinusPrimaryCompleteMs > 0);
});

// --- evaluateReplicate fixtures ---------------------------------------
function detail({ marker = true, rows = 3, childRows = 0, history = null, digestOf = "x", sessions = null, projects = null } = {}) {
  const messages = Array.from({ length: rows }, (_, i) => (i < childRows ? { parentToolCallId: "t" } : {}));
  const session = { id: "S", messages };
  if (marker) session.delegationRuns = true;
  if (history != null) session.delegationRunHistory = Array.from({ length: history }, () => ({}));
  const raw = { session };
  if (sessions) raw.sessions = sessions;
  if (projects) raw.projects = projects;
  const d = opDetail(raw, { requestedDelegationRuns: true });
  // Pin the digest to a label so cold/warm equality is explicit.
  return { ...d, canonicalDigest: digestOf, error: null };
}

function displayPassInputs() {
  const primaryDetail = detail({ rows: 100, childRows: 0, digestOf: "cold-display" });
  const fold = {
    overlapsPrimary: true, submittedDuringPrimary: true, completedBeforePrimary: false,
    submitOffsetFromPrimaryMs: 75, completeOffsetFromPrimaryMs: 2000, completeMinusPrimaryCompleteMs: 0, durationMs: 2000,
  };
  const batchOp = (label, expectMarker, d) => ({ label, expectMarker, fold, detail: d });
  return {
    primaryKind: "display",
    runs: 10,
    primary: { fold, detail: primaryDetail },
    batch: [
      batchOp("B_tiny_main_facts_deleg", false, detail({ rows: 3, digestOf: "b-tiny" })),
      batchOp("B_tiny_main_facts", false, detail({ rows: 3, digestOf: "b-tiny-facts" })),
      batchOp("B_deleg_main_facts_deleg", true, detail({ rows: 5, digestOf: "b-deleg" })),
      batchOp("B_tiny_getSummary", false, detail({ rows: 0, digestOf: "b-summary" })),
      batchOp("settings_get", false, detail({ rows: 0, marker: false, digestOf: "settings" })),
      batchOp("session_list", false, detail({ rows: 0, marker: false, digestOf: "list", sessions: [{}, {}, {}] })),
      batchOp("projects_list", false, detail({ rows: 0, marker: false, digestOf: "projects", projects: [{}] })),
    ],
    preA: {
      B_tiny_main_facts_deleg: detail({ rows: 3, digestOf: "b-tiny" }),
      B_tiny_main_facts: detail({ rows: 3, digestOf: "b-tiny-facts" }),
      B_tiny_getSummary: detail({ rows: 0, digestOf: "b-summary" }),
      settings_get: detail({ rows: 0, marker: false, digestOf: "settings" }),
      session_list: detail({ rows: 0, marker: false, digestOf: "list", sessions: [{}, {}, {}] }),
      projects_list: detail({ rows: 0, marker: false, digestOf: "projects", projects: [{}] }),
    },
    warm: {
      display: detail({ rows: 100, digestOf: "cold-display" }),
      runtime: detail({ rows: 50, history: 10, digestOf: "warm-runtime" }),
      bDeleg: detail({ rows: 5, digestOf: "b-deleg" }),
      plainFacts: detail({ rows: 100, marker: false, digestOf: "cold-display" }),
    },
    noSidecarsBeforePrimary: true,
    sidecarsCreatedForA: true,
  };
}

test("evaluate: a clean display replicate with overlap, marker, and digest equality passes", () => {
  const { checks, verdict, invalidReasons } = evaluateReplicate(displayPassInputs());
  assert.equal(verdict, "pass", JSON.stringify(checks));
  assert.deepEqual(invalidReasons, []);
});

test("evaluate: batch submitted after the primary completed is invalid, not fail", () => {
  const inputs = displayPassInputs();
  const lateFold = { ...inputs.batch[0].fold, overlapsPrimary: false, submittedDuringPrimary: false };
  inputs.batch = inputs.batch.map((op) => ({ ...op, fold: lateFold }));
  const { verdict, invalidReasons, checks } = evaluateReplicate(inputs);
  assert.equal(verdict, "invalid");
  assert.equal(checks.batchOverlapsPrimary, false);
  assert.match(invalidReasons[0], /did not overlap/);
});

test("evaluate: missing optimized marker on the primary fails (fallback host)", () => {
  const inputs = displayPassInputs();
  inputs.primary = { ...inputs.primary, detail: { ...inputs.primary.detail, classification: "fallback" } };
  assert.equal(evaluateReplicate(inputs).verdict, "fail");
});

test("evaluate: cold-vs-warm digest drift fails; sidecars present before the primary fail the cold proof", () => {
  const drift = displayPassInputs();
  drift.warm = { ...drift.warm, display: detail({ rows: 100, digestOf: "different" }) };
  const driftVerdict = evaluateReplicate(drift);
  assert.equal(driftVerdict.verdict, "fail");
  assert.equal(driftVerdict.checks.primaryDigestEqWarmDisplay, false);

  const built = displayPassInputs();
  built.noSidecarsBeforePrimary = false;
  const builtVerdict = evaluateReplicate(built);
  assert.equal(builtVerdict.verdict, "fail");
  assert.equal(builtVerdict.checks.noSidecarsBeforePrimary, false);
});

test("evaluate: correctness failure outranks invalid no-overlap", () => {
  const inputs = displayPassInputs();
  const lateFold = { ...inputs.batch[0].fold, overlapsPrimary: false, submittedDuringPrimary: false };
  inputs.batch = inputs.batch.map((op) => ({ ...op, fold: lateFold }));
  inputs.primary = { ...inputs.primary, detail: { ...inputs.primary.detail, classification: "fallback" } };
  const { verdict, invalidReasons, checks } = evaluateReplicate(inputs);
  assert.equal(verdict, "fail");
  assert.equal(checks.batchOverlapsPrimary, false);
  assert.match(invalidReasons[0], /did not overlap/);
});

test("evaluate: B_deleg cold-vs-warm drift and stable-control drift fail", () => {
  const bDeleg = displayPassInputs();
  bDeleg.warm = { ...bDeleg.warm, bDeleg: detail({ rows: 5, digestOf: "b-deleg-warm" }) };
  const v1 = evaluateReplicate(bDeleg);
  assert.equal(v1.verdict, "fail");
  assert.equal(v1.checks.bDelegDigestEqWarm, false);

  const bNoMarker = displayPassInputs();
  bNoMarker.warm = { ...bNoMarker.warm, bDeleg: detail({ rows: 5, marker: false, digestOf: "b-deleg" }) };
  const v2 = evaluateReplicate(bNoMarker);
  assert.equal(v2.verdict, "fail");
  assert.equal(v2.checks.bDelegWarmOptimizedMarker, false);

  const facts = displayPassInputs();
  facts.batch = facts.batch.map((op) => op.label === "B_tiny_main_facts"
    ? { ...op, detail: detail({ rows: 3, digestOf: "drifted" }) }
    : op);
  const v3 = evaluateReplicate(facts);
  assert.equal(v3.verdict, "fail");
  assert.equal(v3.checks.bTinyFactsDigestEqPreA, false);

  const counts = displayPassInputs();
  counts.batch = counts.batch.map((op) => op.label === "session_list"
    ? { ...op, detail: detail({ rows: 0, marker: false, digestOf: "list", sessions: [{}, {}] }) }
    : op);
  const v4 = evaluateReplicate(counts);
  assert.equal(v4.verdict, "fail");
  assert.equal(v4.checks.sessionListCountEqPreA, false);
});

test("canonicalRowsEstimate matches the builder lengths without building", () => {
  const small = parseConcurrencyArgs(["--runs=2", "--child-rows=10", "--main-rows=4"]);
  assert.equal(canonicalRowsEstimate(small), buildHeavySessionRows(small).length);
  const bd = parseConcurrencyArgs([]);
  assert.equal(
    canonicalRowsEstimate({ mainRows: bd.bDelegMainRows, runs: 1, childRows: bd.bDelegChildRows, tailRows: bd.tailRows }),
    buildDelegatingSessionRows(bd).length,
  );
});

test("evaluate: runtime primary requires history==runs and warm runtime digest equality", () => {
  const inputs = displayPassInputs();
  inputs.primaryKind = "runtime";
  inputs.primary = { ...inputs.primary, detail: detail({ rows: 60, history: 10, digestOf: "warm-runtime" }) };
  assert.equal(evaluateReplicate(inputs).verdict, "pass");

  const wrongHistory = structuredClone(inputs);
  wrongHistory.primary = { ...inputs.primary, detail: detail({ rows: 60, history: 9, digestOf: "warm-runtime" }) };
  const v = evaluateReplicate(wrongHistory);
  assert.equal(v.verdict, "fail");
  assert.equal(v.checks.primaryHistoryEntriesEqRuns, false);
});

test("evaluate: mixed same-A competitor digest is judged against warm display", () => {
  const inputs = displayPassInputs();
  const fold = inputs.batch[0].fold;
  inputs.batch.push({ label: "A_main_facts_deleg", expectMarker: true, fold, detail: detail({ rows: 100, digestOf: "cold-display" }) });
  assert.equal(evaluateReplicate(inputs).verdict, "pass");
  inputs.batch.at(-1).detail = detail({ rows: 100, digestOf: "stale" });
  const v = evaluateReplicate(inputs);
  assert.equal(v.verdict, "fail");
  assert.equal(v.checks.aCompetitorDigestEqWarmDisplay, false);
});

test("summaries: distributions over replicates, no thresholds", () => {
  assert.deepEqual(summarizeDistribution([3, 1, 2]).median, 2);
  assert.equal(summarizeDistribution([]), null);
  const summary = summarizeReplicates([
    {
      variant: "clean-display",
      verdict: "pass",
      primary: { durationMs: 2000 },
      batch: [{ label: "settings_get", durationMs: 5, completeMinusPrimaryCompleteMs: -1995, completedBeforePrimary: true }],
    },
    {
      variant: "clean-display",
      verdict: "fail",
      primary: { durationMs: 99999 },
      batch: [{ label: "settings_get", durationMs: 99999, completeMinusPrimaryCompleteMs: 99999, completedBeforePrimary: false }],
    },
    {
      variant: "clean-runtime",
      verdict: "invalid",
      primary: { durationMs: 5 },
      batch: [{ label: "settings_get", durationMs: 5, completeMinusPrimaryCompleteMs: 0, completedBeforePrimary: false }],
    },
  ]);
  assert.equal(summary["clean-display"].verdicts.pass, 1);
  assert.equal(summary["clean-display"].verdicts.fail, 1);
  assert.equal(summary["clean-display"].byLabel.settings_get.completedBeforePrimaryCount, 1);
  // Only the pass replicate contributed to the distributions.
  assert.equal(summary["clean-display"].primaryDurationMs.median, 2000);
  assert.equal(summary["clean-display"].byLabel.settings_get.durationMs.median, 5);
  assert.equal(summary["clean-runtime"].primaryDurationMs, null);
  assert.equal(summary["clean-runtime"].verdicts.invalid, 1);
});
