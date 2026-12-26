#!/usr/bin/env node
// Deterministic self-test for the heavy-session product-path E2E modules.
// No Electron, no heavy seed: config validation, the scripted model
// simulation, one real loopback HTTP exchange against the SSE fixture, the
// recorder's exact/coalesced mapping and budget gates, and the seed
// normalizer (tiny fixture bundle into scratch).
// Run: node --test scripts/e2e/heavy-session-product.test.mjs
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  DEFAULT_BUDGETS,
  PRESETS,
  resolveProductConfig,
  validateProductConfig,
} from "./heavy-session-product-config.mjs";
import {
  ROOT_PERSONA,
  WORKER_PERSONA,
  briefFor,
  checkHeavyProductScript,
  createHeavyProductModelFixture,
  createHeavyProductScript,
  doneMarker,
  tokenFor,
} from "./heavy-session-product-model.mjs";
import {
  analyzeChunks,
  assessPanelReady,
  classifyErrorRows,
  createPanelExposureTracker,
  evaluateBudgets,
  exitCodeFor,
  recorderScript,
  shouldPreserveProfile,
  streamReceiptCatchUp,
  summarizeChunks,
  sustainedRecorderScript,
  workerPanelProbeExpression,
} from "./heavy-session-product-recorder.mjs";
import {
  analyzeSeedDistribution,
  buildSeed,
  DEFAULT_SEED_HISTORY_SHAPE,
  historicalChainTargets,
  MAIN_PROSE_BUDGET_BYTES,
  measureSeedRows,
  normalizeCompletedRows,
  planSeedSubRows,
  repositoryRootFromHere,
  resolveSeedHistoryShape,
  SKEWED_CHAIN_CHILD_ROWS,
  SKEWED_CHAIN_PER_SEGMENT_ROWS,
  validateSeedRelationships,
} from "./heavy-session-product-seed.mjs";
import {
  createSustainedAccumulator,
  summarizeSustainedRun,
} from "./heavy-session-product-sustained.mjs";
import {
  HISTORICAL_PER_TARGET_MS,
  HISTORICAL_PHASE_DEADLINE_MS,
  openHistoricalChainTab,
  openHistoricalTabs,
} from "./heavy-session-product-historical.mjs";

function smokeConfig(overrides = []) {
  return resolveProductConfig(["--mode", "smoke", ...overrides]);
}

test("seed history shape: default is uniform; skewed-chain is explicit opt-in only", () => {
  assert.equal(DEFAULT_SEED_HISTORY_SHAPE, "uniform");
  assert.equal(resolveSeedHistoryShape({}), "uniform");
  assert.equal(resolveSeedHistoryShape({ seedHistoryShape: "uniform" }), "uniform");
  assert.equal(resolveSeedHistoryShape({ seedHistoryShape: "skewed-chain" }), "skewed-chain");
  assert.equal(resolveSeedHistoryShape({ seedProfile: "skewed-chain" }), "skewed-chain");
  assert.throws(() => resolveSeedHistoryShape({ seedHistoryShape: "bags" }), /--seed-history-shape must be one of/);
  const standard = resolveProductConfig(["--mode", "standard"]);
  assert.equal(standard.seedHistoryShape, "uniform");
  const skewed = resolveProductConfig(["--mode", "standard", "--seed-history-shape", "skewed-chain"]);
  assert.equal(skewed.seedHistoryShape, "skewed-chain");
  assert.throws(
    () => resolveProductConfig(["--mode", "standard", "--seed-history-shape", "nope"]),
    /--seed-history-shape must be one of/,
  );
  // Old-shaped configs without the field stay valid for both seams.
  validateProductConfig({ ...standard, seedHistoryShape: undefined });
  assert.equal(buildSeed(resolveProductConfig(["--mode", "smoke"])).measured.seedHistoryShape, "uniform");
});

test("presets: standard shape is 20,001 rows; validation rejects bad shapes", () => {
  const standard = resolveProductConfig(["--mode", "standard"]);
  assert.equal(standard.estimatedTotalRows, 20_001);
  assert.equal(standard.seedTargetBytes, 22_000_000);
  assert.equal(standard.workers, 12);
  assert.equal(standard.dispatches, 166);
  assert.equal(standard.cachedTabs, 12);
  assert.ok(PRESETS.smoke.seedRows < PRESETS.standard.seedRows);
  assert.throws(
    () => resolveProductConfig(["--mode", "smoke", "--seed-rows", "10", "--dispatches", "4"]),
    /--seed-rows/,
  );
  assert.throws(
    () => resolveProductConfig(["--mode", "smoke", "--dispatches", "2", "--cached-tabs", "5"]),
    /--cached-tabs/,
  );
  assert.throws(() => resolveProductConfig(["--mode", "smoke", "--workers", "0"]), /--workers/);
  assert.throws(
    () => validateProductConfig({ ...smokeConfig(), rounds: 99 }),
    /--rounds/,
  );
});

test("script simulation converges: Task xN, TaskWait x1, Read per worker-round", () => {
  const config = smokeConfig(["--workers", "3", "--rounds", "2", "--chunks-per-round", "2"]);
  const summary = checkHeavyProductScript(config);
  assert.equal(summary.taskCalls, 3);
  assert.equal(summary.taskWaitCalls, 1);
  assert.equal(summary.workerRequests, 9);
  assert.equal(summary.readCalls, 6);
  for (const i of [1, 2, 3]) assert.ok(summary.finalText.includes(doneMarker(i)));
});

async function postChat(baseUrl, messages, tools) {
  const res = await fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "taskflow-fixture", stream: true, messages, tools }),
  });
  assert.equal(res.status, 200);
  const text = await res.text();
  const chunks = text
    .split("\n\n")
    .filter((line) => line.startsWith("data: ") && !line.includes("[DONE]"))
    .map((line) => JSON.parse(line.slice("data: ".length)));
  const content = chunks.map((c) => c.choices?.[0]?.delta?.content ?? "").join("");
  const toolCalls = chunks.flatMap((c) => c.choices?.[0]?.delta?.tool_calls ?? []);
  const usage = chunks.map((c) => c.usage).find(Boolean) ?? null;
  return { content, toolCalls, usage };
}

test("loopback HTTP fixture: root Task, worker paced SSE + Read rounds, final DONE", async () => {
  const config = smokeConfig(["--chunk-interval-ms", "1"]);
  const fixture = createHeavyProductModelFixture(config);
  const baseUrl = await fixture.listen();
  try {
    const rootTurn = await postChat(
      baseUrl,
      [
        { role: "system", content: `persona ${ROOT_PERSONA}` },
        { role: "user", content: "HV-PRODUCT-TRIGGER dispatch 2 heavy workers" },
      ],
      [{ type: "function", function: { name: "Task" } }],
    );
    assert.equal(rootTurn.toolCalls.length, 1);
    assert.equal(rootTurn.toolCalls[0].function.name, "Task");
    const taskArgs = JSON.parse(rootTurn.toolCalls[0].function.arguments);
    assert.equal(taskArgs.agent, "hv-worker");
    assert.equal(taskArgs.description, "Heavy worker 1");

    const messages = [
      { role: "system", content: `persona ${WORKER_PERSONA}` },
      { role: "user", content: briefFor(1) },
    ];
    for (let round = 1; round <= config.rounds; round += 1) {
      const turn = await postChat(baseUrl, messages, [
        { type: "function", function: { name: "Read" } },
      ]);
      assert.ok(turn.content.includes(tokenFor(1, round, 0)), `round ${round} token streamed`);
      assert.equal(turn.toolCalls.length, 1);
      assert.equal(turn.toolCalls[0].function.name, "Read");
      assert.deepEqual(JSON.parse(turn.toolCalls[0].function.arguments), { path: "hv-note.md" });
      assert.ok(turn.usage?.total_tokens > 0, "finish chunk carries usage");
      messages.push({
        role: "assistant",
        content: turn.content,
        tool_calls: [{ id: turn.toolCalls[0].id, function: { name: "Read", arguments: turn.toolCalls[0].function.arguments } }],
      });
      messages.push({
        role: "tool",
        tool_call_id: turn.toolCalls[0].id,
        content: "# note\nHV-FIXTURE-NOTE-91c4\n",
      });
    }
    const final = await postChat(baseUrl, messages, [
      { type: "function", function: { name: "Read" } },
    ]);
    assert.ok(final.content.includes(doneMarker(1)));
    assert.ok(final.content.includes("HV-FIXTURE-NOTE-91c4"));

    assert.deepEqual(fixture.failures, []);
    assert.equal(fixture.emittedUsage.length, fixture.requests.length);
    assert.ok(fixture.writes.length > 0);
    let prevAt = 0;
    fixture.writes.forEach((write, i) => {
      assert.equal(write.seq, i + 1, "write seq strictly increasing from 1");
      assert.ok(write.bytes > 0);
      assert.ok(write.at >= prevAt, "write timestamps nondecreasing");
      prevAt = write.at;
    });
    assert.ok(fixture.writes.some((w) => w.workerKey === "HVW01" && w.token === tokenFor(1, 1, 0)));
    assert.ok(fixture.writes.some((w) => w.workerKey === "root"));
  } finally {
    await fixture.close();
  }
});

const TOKEN = tokenFor(1, 1, 0);
function writeAt(at) {
  return [{ seq: 1, at, bytes: 80, requestIndex: 0, workerKey: "HVW01", chunkIndex: 0, kind: "chunk", token: TOKEN }];
}
function receipt(deltaText, receivedAtEpochMs = 1020, receivedAtPerfMs = 20) {
  return {
    role: "assistant", messageId: "m1", type: "message_update",
    parentToolCallId: "hv-task-1", agentName: "Heavy Worker",
    deltaText, content: deltaText, contentLength: deltaText.length,
    envelopeTs: 1010, receivedAtEpochMs, receivedAtPerfMs,
  };
}

test("recorder: exact cumulative mapping claims the envelope split", () => {
  const chunks = analyzeChunks({
    writes: writeAt(1000),
    receipts: [receipt(`${TOKEN} `)],
    visible: { [TOKEN]: 50 },
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 0, endEpochMs: null }],
  });
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0].exact, true);
  assert.equal(chunks[0].eligible, true);
  assert.equal(chunks[0].providerWriteToEnvelopeTsMs, 10);
  assert.equal(chunks[0].receiptToVisibleMs, 30);
});

test("recorder: coalesced receipt is not exact; envelope split stays unknown", () => {
  const chunks = analyzeChunks({
    writes: writeAt(1000),
    receipts: [{ ...receipt(`${TOKEN} ${tokenFor(1, 1, 1)} `), deltaText: null }],
    visible: { [TOKEN]: 50 },
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 0, endEpochMs: null }],
  });
  assert.equal(chunks[0].exact, false);
  assert.equal(chunks[0].envelopeTs, null);
  assert.equal(chunks[0].providerWriteToEnvelopeTsMs, null);
  assert.match(chunks[0].mappingBasis, /coalesced/);
});

test("recorder: chunks written before the panel opened are ineligible", () => {
  const chunks = analyzeChunks({
    writes: writeAt(500),
    receipts: [receipt(`${TOKEN} `)],
    visible: { [TOKEN]: 50 },
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 1000, endEpochMs: null }],
  });
  assert.equal(chunks[0].eligible, false);
});

test("budgets: uncovered eligible sample is inconclusive; exit codes fail closed", () => {
  const chunks = analyzeChunks({
    writes: writeAt(1000),
    receipts: [],
    visible: {},
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 0, endEpochMs: null }],
  });
  const summary = summarizeChunks(chunks);
  assert.equal(summary.uncoveredEligible, 1);
  const checks = evaluateBudgets(
    { chunkSummary: summary, tabSwitchMs: [100], inputMs: [40] },
    { receiptToVisibleP95Ms: 250, tabSwitchP95Ms: 500, inputFeedbackP95Ms: 100 },
  );
  const receiptCheck = checks.find((c) => c.name === "receiptToVisibleP95Ms");
  assert.equal(receiptCheck.status, "inconclusive");
  assert.equal(exitCodeFor({ correctnessOk: true, assertBudgets: true, budgetChecks: checks }), 2);
  assert.equal(exitCodeFor({ correctnessOk: true, assertBudgets: false, budgetChecks: checks }), 0);
  assert.equal(exitCodeFor({ correctnessOk: false, assertBudgets: false, budgetChecks: checks }), 1);
  assert.equal(
    exitCodeFor({
      correctnessOk: true, assertBudgets: true,
      budgetChecks: checks.map((c) => ({ ...c, status: "pass" })),
    }),
    0,
  );
});

test("seed: fitted distribution, relationships, determinism (old fixture shape fails these)", () => {
  const config = resolveProductConfig(["--mode", "smoke"]);
  const { rows, chains, measured } = buildSeed(config);
  assert.equal(rows.length, 401);
  assert.equal(measured.rows, 401);
  assert.equal(measured.fixtureJsonBytes, 440_000);
  assert.equal(measured.dispatches, 4);
  assert.deepEqual(chains.map((c) => c.title), ["Chain 0 audit", "Chain 1 audit", "Chain 2 audit", "Chain 3 audit"]);
  // ~8% main rows / ~92% sub rows (old benchmark shape was 97.5% main).
  assert.ok(measured.mainRowShare > 0.05 && measured.mainRowShare < 0.12, `mainRowShare=${measured.mainRowShare}`);
  assert.ok(measured.subRowShare > 0.88, `subRowShare=${measured.subRowShare}`);
  // Bytes live mainly in sub messages and in tool results.
  assert.ok(measured.subByteShare > 0.65, `subByteShare=${measured.subByteShare}`);
  assert.ok(measured.toolByteShare > 0.65, `toolByteShare=${measured.toolByteShare}`);
  assert.ok(measured.subToolLarge > 0 && measured.subToolSmall > 0, "large+small sub tool results");
  assert.ok(measured.mainProseContentBytes > 0 && measured.mainProseContentBytes <= MAIN_PROSE_BUDGET_BYTES, `smoke mainProse=${measured.mainProseContentBytes}`);
  assert.equal(measured.taskRows, 12);
  assert.equal(measured.taskWaitRows, 4);
  assert.deepEqual(validateSeedRelationships(rows), []);
  for (const row of rows) {
    assert.notEqual(row.status, "streaming");
    assert.notEqual(row.toolResult?.details?.status, "running");
  }
  // Determinism: same config -> byte-identical rows.
  assert.equal(JSON.stringify(buildSeed(config).rows), JSON.stringify(rows));
  // measureSeedRows agrees with the builder's accounting.
  assert.equal(measureSeedRows(rows, config).fixtureJsonBytes, measured.fixtureJsonBytes);
  assert.equal(analyzeSeedDistribution(rows).toolBytes, measured.toolBytes);
  assert.equal(normalizeCompletedRows(rows).length, rows.length);
});

test("seed: standard tier is exactly 20,001 rows / 166 dispatches at ~22MB, not ~300MB", () => {
  const config = resolveProductConfig(["--mode", "standard"]);
  const { rows, chains, measured } = buildSeed(config);
  assert.equal(rows.length, 20_001);
  assert.equal(chains.length, 166);
  assert.equal(measured.fixtureJsonBytes, 22_000_000);
  assert.ok(measured.mainRowShare > 0.07 && measured.mainRowShare < 0.09, `mainRowShare=${measured.mainRowShare}`);
  assert.ok(measured.subByteShare > 0.75 && measured.subByteShare < 0.90, `subByteShare=${measured.subByteShare}`);
  assert.ok(measured.toolByteShare > 0.75 && measured.toolByteShare < 0.92, `toolByteShare=${measured.toolByteShare}`);
  assert.ok(measured.subToolLarge > 1000 && measured.subToolSmall > 100, "large+small split present");
  assert.ok(measured.mainProseContentBytes > 0 && measured.mainProseContentBytes <= MAIN_PROSE_BUDGET_BYTES, `standard mainProse=${measured.mainProseContentBytes} cap=${MAIN_PROSE_BUDGET_BYTES}`);
  assert.equal(analyzeSeedDistribution(rows).mainProseContentBytes, measured.mainProseContentBytes);
  assert.deepEqual(validateSeedRelationships(rows), []);
});

// Golden hashes of the DEFAULT (uniform) seed rows at fixed seed, captured
// before the skewed-chain variation existed. The default must stay
// byte-for-byte identical; any drift here means the opt-in seam leaked.
// Red baseline that motivated the variation: standard uniform max chain
// was 111 child rows (36/37 per segment) against the 939 target.
const GOLDEN_DEFAULT_ROWS_SHA256 = {
  smoke: "b856059ac8a7bea54dcd048387b664ed576463c7bbd8fda2ace2c691d79fea2e",
  standard: "acad0fe3d89acf40c9443eb1b46a9f7375b09d03620c639355c8879e728dcfe4",
};
const sha256Rows = (rows) => createHash("sha256").update(JSON.stringify(rows)).digest("hex");

test("seed: default uniform rows are byte-identical to the golden hashes (fixed seed)", () => {
  const smoke = buildSeed(resolveProductConfig(["--mode", "smoke"]));
  assert.equal(sha256Rows(smoke.rows), GOLDEN_DEFAULT_ROWS_SHA256.smoke);
  assert.equal(smoke.measured.seedHistoryShape, "uniform");
  assert.equal(smoke.measured.maxChainChildRows, 93, "smoke uniform max chain child rows");
  const standard = buildSeed(resolveProductConfig(["--mode", "standard"]));
  assert.equal(sha256Rows(standard.rows), GOLDEN_DEFAULT_ROWS_SHA256.standard);
  assert.equal(standard.measured.maxChainChildRows, 111, "uniform red baseline: 36/37 per segment");
  assert.equal(standard.measured.lastChainChildRows, 108);
  assert.deepEqual(standard.measured.lastChainSegmentChildRows, [36, 36, 36]);
});

test("seed: skewed-chain pins the last dispatch to exactly 939 child rows, totals preserved", () => {
  assert.equal(SKEWED_CHAIN_CHILD_ROWS, 939);
  assert.equal(SKEWED_CHAIN_PER_SEGMENT_ROWS, 313);
  const uniform = buildSeed(resolveProductConfig(["--mode", "standard"]));
  const config = resolveProductConfig(["--mode", "standard", "--seed-target-bytes", "24000000", "--seed-history-shape", "skewed-chain"]);
  const { rows, chains, measured } = buildSeed(config);
  // Totals preserved: rows, main/sub split, dispatches, segments.
  assert.equal(rows.length, uniform.rows.length);
  assert.equal(measured.mainRows, uniform.measured.mainRows);
  assert.equal(measured.subRows, uniform.measured.subRows);
  assert.equal(measured.taskRows, 498);
  assert.equal(measured.taskWaitRows, 166);
  assert.equal(chains.length, 166);
  assert.ok(chains.every((c) => c.segments.length === 3), "3 segments per dispatch");
  // Requested total JSON bytes are exact.
  assert.equal(measured.fixtureJsonBytes, 24_000_000);
  assert.equal(measured.seedTargetBytes, 24_000_000);
  // Shape: last (historically opened) dispatch = 939 = 313 x 3 segments;
  // every other chain redistributed evenly and below the pinned chain.
  assert.equal(measured.seedHistoryShape, "skewed-chain");
  assert.equal(measured.historyShape, "skewed-chain");
  assert.equal(measured.lastChainIndex, 165);
  assert.equal(measured.lastChainChildRows, 939);
  assert.deepEqual(measured.lastChainSegmentChildRows, [313, 313, 313]);
  assert.equal(measured.maxChainChildRows, 939);
  assert.equal(measured.maxSegmentChildRows, 313);
  assert.equal(measured.chainChildRows.length, 166);
  assert.equal(measured.chainChildRows.reduce((a, b) => a + b, 0), measured.subRows);
  assert.equal(measured.chainChildRows[165], 939);
  const otherChains = measured.chainChildRows.slice(0, 165);
  assert.ok(Math.max(...otherChains) - Math.min(...otherChains) <= 3, "other chains stay near-even (<=3 spread over 3 segments)");
  assert.ok(Math.max(...otherChains) < 939, "pinned chain is the unique maximum");
  assert.ok(measured.maxChainToMeanChildRowsRatio > 8, `skew ratio ${measured.maxChainToMeanChildRowsRatio}`);
  assert.equal(measured.maxChainToMeanChildRowsRatio, measured.lastChainToMeanChildRowsRatio);
  // ID ownership: every child row names its segment Task call; the last
  // chain's ids are the stable per-segment ids, extended not renamed.
  const byParent = new Map();
  for (const r of rows) if (r.parentToolCallId) byParent.set(r.parentToolCallId, (byParent.get(r.parentToolCallId) ?? 0) + 1);
  for (let s = 0; s < 3; s += 1) assert.equal(byParent.get(`${config.sessionId}-task-165-${s}`), 313);
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length, "row ids stay unique");
  // Cold main-prose padding budget and provenance labels are preserved.
  assert.ok(measured.mainProseContentBytes > 0 && measured.mainProseContentBytes <= MAIN_PROSE_BUDGET_BYTES);
  assert.equal(measured.mainProseBudgetBytes, MAIN_PROSE_BUDGET_BYTES);
  assert.match(measured.seedModelNote, /skewed-chain/);
  assert.match(measured.seedModelNote, /939 child/);
  assert.match(measured.seedModelNote, /NOT 939-deep nesting/);
  assert.deepEqual(validateSeedRelationships(rows), []);
  // Determinism: same config -> byte-identical rows.
  assert.equal(sha256Rows(buildSeed(config).rows), sha256Rows(rows));
  // The last historical target is the pinned chain itself.
  const targets = historicalChainTargets(chains, config.cachedTabs);
  assert.equal(targets[targets.length - 1].chainIndex, 165);
  assert.equal(targets[targets.length - 1].callId, `${config.sessionId}-task-165-0`);
});

test("seed: skewed-chain byte sizing is exact at 300,000,000 requested bytes (arithmetic + one smoke)", () => {
  // The 300MB tier is exercised by arithmetic here (plan totals) and by
  // the 24MB measured build above; the coordinator runs the full 300MB
  // product runs. No repeated 300MB allocations in unit tests.
  const plan = planSeedSubRows({ totalRows: 20_001, dispatches: 166, seedHistoryShape: "skewed-chain" });
  assert.equal(plan.mainTarget, 1600);
  assert.equal(plan.subTarget, 18_401);
  assert.equal(plan.perSegmentCounts.length, 498);
  assert.equal(plan.perSegmentCounts.reduce((a, b) => a + b, 0), 18_401);
  assert.deepEqual(plan.perSegmentCounts.slice(-3), [313, 313, 313]);
  const skewed300 = resolveProductConfig(["--mode", "sustained", "--seed-history-shape", "skewed-chain"]);
  assert.equal(skewed300.seedTargetBytes, 300_000_000);
  assert.equal(skewed300.seedHistoryShape, "skewed-chain");
  const uniformPlan = planSeedSubRows({ totalRows: 20_001, dispatches: 166, seedHistoryShape: "uniform" });
  assert.deepEqual(uniformPlan.perSegmentCounts.slice(0, 3), [37, 37, 37]);
  assert.deepEqual(uniformPlan.perSegmentCounts.slice(-3), [36, 36, 36]);
});

test("seed: skewed-chain that cannot fit a small seed fails explicitly, never shrinks 939", () => {
  assert.throws(
    () => resolveProductConfig(["--mode", "smoke", "--seed-history-shape", "skewed-chain"]),
    /skewed-chain requires at least .* sub rows.*Refusing to shrink the 939-row chain/,
  );
  assert.throws(
    () => planSeedSubRows({ totalRows: 2001, dispatches: 166, seedHistoryShape: "skewed-chain" }),
    /Refusing to shrink the 939-row chain/,
  );
  assert.throws(
    () => buildSeed({ ...resolveProductConfig(["--mode", "smoke"]), seedHistoryShape: "skewed-chain" }),
    /Refusing to shrink the 939-row chain/,
  );
  // Boundary: exactly enough sub rows (939 + 3 per other segment) fits.
  // mainTarget is the fixed 166*8+1=1329 here, so subTarget=2424 exactly.
  const boundary = planSeedSubRows({ totalRows: 1329 + 939 + 495 * 3, dispatches: 166, seedHistoryShape: "skewed-chain" });
  assert.equal(boundary.subTarget, 939 + 495 * 3);
  assert.equal(boundary.perSegmentCounts.reduce((a, b) => a + b, 0), boundary.subTarget);
  assert.deepEqual(boundary.perSegmentCounts.slice(-3), [313, 313, 313]);
  assert.ok(Math.max(...boundary.perSegmentCounts.slice(0, 495)) === 3);
});

test("seed: relationship validator rejects a broken carrier chain", () => {
  const config = smokeConfig(["--seed-rows", "101", "--dispatches", "2", "--cached-tabs", "1", "--seed-target-bytes", "110000"]);
  const { rows } = buildSeed(config);
  assert.deepEqual(validateSeedRelationships(rows), []);
  const broken = rows.map((r) => ({ ...r }));
  const toolIndex = broken.findIndex((r) => r.role === "tool" && r.toolName === "Task");
  broken[toolIndex - 1] = { ...broken[toolIndex - 1], role: "user" };
  assert.ok(validateSeedRelationships(broken).length > 0, "non-assistant carrier must be rejected");
  const orphan = rows.map((r) => ({ ...r }));
  const subIndex = orphan.findIndex((r) => r.parentToolCallId);
  orphan[subIndex] = { ...orphan[subIndex], parentToolCallId: "no-such-call" };
  assert.ok(validateSeedRelationships(orphan).length > 0, "dangling parent must be rejected");
});

test("runner: compaction recorder installs before the seed rebuild wait, session-scoped status", () => {
  const source = readFileSync(join(repositoryRootFromHere(), "scripts/e2e-heavy-session-product.mjs"), "utf8");
  const installAt = source.indexOf("installCompactionRecorder(sessionId)");
  const awaitAt = source.indexOf("runSeedContextRebuild({");
  assert.ok(installAt > 0 && awaitAt > installAt, "recorder must be installed before the checkpoint wait");
  assert.ok(source.includes("driver.agentStatus?.(actualSessionId)"), "failure status must be session-scoped");
  assert.ok(!source.includes("driver.agentStatus?.()"), "bare agentStatus() (undefined session) must not return");
  assert.ok(source.includes("buildSeed(config)"), "runner builds the independent fitted seed");
  assert.ok(!source.includes("loadHeavyFixtureModule"), "runner must not load the frontend benchmark fixture");
});

test("runner: historical tabs select explicit identities, fail fast, bounded deadline", () => {
  const root = repositoryRootFromHere();
  const source = readFileSync(join(root, "scripts/e2e-heavy-session-product.mjs"), "utf8");
  const historical = readFileSync(join(root, "scripts/e2e/heavy-session-product-historical.mjs"), "utf8");
  // No tail-first walk over all chains, no per-chain swallow-and-continue.
  assert.ok(!source.includes("[...seed.chains].reverse()"), "tail-first chain walk must not return");
  assert.ok(!source.includes("historical.opened.push"), "old swallow loop must not return");
  assert.ok(!historical.includes(".reverse()"), "historical module must not walk chains in any order but target order");
  assert.ok(source.includes("historicalChainTargets(seed.chains, config.cachedTabs)"), "targets come from the seed identity selection");
  assert.ok(source.includes("heavy-session-product-historical.mjs"), "runner delegates historical opening to the tested module");
  assert.ok(historical.includes('getAttribute("data-message-id")'), "card selection uses the public data-message-id identity");
  assert.ok(historical.includes("driver.realClick("), "activation is a real CDP click, not a DOM .click()");
  assert.ok(historical.includes("driver.realWheel("), "window navigation is a real CDP wheel, not a scrollTop write");
  assert.ok(historical.includes('[data-scroll-owner="transcript"]'), "wheel targets the public transcript scroller");
  assert.ok(!historical.includes(".click()") && !source.includes(".click()"), "no forced DOM click anywhere in the path");
  assert.ok(historical.includes("is-panel-open"), "panel identity is verified by chain, not mere panel presence");
  assert.equal(HISTORICAL_PHASE_DEADLINE_MS, 300_000, "one finite phase deadline");
  assert.equal(HISTORICAL_PER_TARGET_MS, 45_000, "bounded per-target budget");
  assert.ok(historical.includes("historical tab failed for chain"), "first failure throws with identity evidence");
  assert.ok(historical.includes("navigation stalled"), "no-progress navigation fails with a trail instead of blind retry");
});

test("seed: historical targets are the LAST chains by segment-0 callId", () => {
  const config = resolveProductConfig(["--mode", "standard"]);
  const { chains } = buildSeed(config);
  const targets = historicalChainTargets(chains, 12);
  assert.equal(targets.length, 12);
  for (let i = 0; i < 12; i += 1) {
    const chainIndex = 154 + i;
    assert.equal(targets[i].chainIndex, chainIndex);
    assert.equal(targets[i].callId, `${config.sessionId}-task-${chainIndex}-0`);
    assert.equal(targets[i].title, `Chain ${chainIndex} audit`);
  }
  assert.equal(new Set(targets.map((tg) => tg.callId)).size, 12);
  assert.throws(() => historicalChainTargets(chains, 167), /only 166 chains/);
  assert.throws(() => historicalChainTargets(chains, -1), /non-negative integer/);
  const smoke = buildSeed(resolveProductConfig(["--mode", "smoke"]));
  assert.deepEqual(historicalChainTargets(smoke.chains, 2).map((tg) => tg.callId), [
    "heavy-product-20260901-task-2-0",
    "heavy-product-20260901-task-3-0",
  ]);
});

// ---------------------------------------------------------------------------
// Boundary-behavior tests for historical navigation: only the driver seam
// (evaluate/realWheel/realClick) is faked, simulating the product's
// documented two-stage top-reach (grow mounted window, then load an older
// page). Selection, progress measurement, stall/deadline handling, click
// discipline and panel-identity verification are the real module code.
// ---------------------------------------------------------------------------
function fakeChains(count) {
  return Array.from({ length: count }, (_, i) => ({
    title: `Chain ${i} audit`,
    root: `fake-del-${i}`,
    segments: [{ callId: `fake-task-${i}-0` }],
  }));
}

function fakeHistoricalDriver({ chains, loadedCount, windowCount, escalate = true, panelMode = "identity" }) {
  const taskIds = chains.map((c) => c.segments[0].callId);
  const titles = new Map(chains.map((c) => [c.segments[0].callId, c.title]));
  const state = {
    loadedCount,
    windowCount,
    scrollTop: 0,
    wheels: [],
    clicks: [],
    expressions: [],
    panelCallId: null,
    lastSnapshotCallId: null,
  };
  const mountedIds = () => taskIds.slice(taskIds.length - state.windowCount);
  const scrollHeight = () => Math.max(800, mountedIds().length * 200);
  state.scrollTop = scrollHeight() - 800; // starts pinned to the bottom
  const reachTop = () => {
    const before = state.windowCount;
    if (state.windowCount < state.loadedCount) {
      state.windowCount = Math.min(state.loadedCount, state.windowCount + 4);
    } else if (state.loadedCount < taskIds.length) {
      state.loadedCount = Math.min(taskIds.length, state.loadedCount + 10);
      state.windowCount = Math.min(state.loadedCount, state.windowCount + 4);
    }
    // Reading-position hold: added height lands above the reader.
    state.scrollTop = Math.min(scrollHeight() - 800, state.scrollTop + (state.windowCount - before) * 200);
  };
  return {
    state,
    async evaluate(expression) {
      state.expressions.push(expression);
      const match = expression.match(/data-message-id"\) === "([^"]+)"/);
      const callId = match?.[1] ?? null;
      state.lastSnapshotCallId = callId;
      const mounted = mountedIds();
      const idx = mounted.indexOf(callId);
      const present = idx >= 0;
      // Geometry: each mounted card row is 200px of content; viewport is
      // 800px tall and starts at scrollTop. Center follows scrollTop.
      const centerY = present ? idx * 200 + 100 - state.scrollTop : null;
      const rect = present ? { x: 500, y: centerY, w: 200, h: 40, top: centerY - 20, bottom: centerY + 20 } : null;
      const atMax = state.scrollTop >= scrollHeight() - 800 - 1;
      const bandBottom = atMax ? 800 : 640;
      const inViewport = Boolean(rect && centerY >= 0 && centerY <= bandBottom);
      const base = {
        callId,
        cardPresent: present,
        cardInViewport: inViewport,
        cardPosition: !present ? null : centerY < 0 ? "above" : centerY > bandBottom ? "below" : "in",
        cardRect: rect,
        headTaskId: mounted[0] ?? null,
        mountedTaskCount: mounted.length,
        scrollTop: state.scrollTop,
        scrollHeight: scrollHeight(),
        clientHeight: 800,
        scrollerCenter: { x: 600, y: 400 },
      };
      if (expression.includes("data-scroll-owner") && !expression.includes("subagent-transcript-tab")) return base;
      // Follow-tail pin-back simulation: a snapshot that scrolls the card
      // into view measures a centered card, but the programmatic scroll
      // does not release follow — the scroller snaps back to the bottom
      // before any press dispatched at the measured point can land.
      if (expression.includes("scrollIntoView")) {
        state.scrollTop = scrollHeight() - 800;
        return {
          ...base,
          scrollTop: state.scrollTop,
          cardClass: present ? "subagent-task" : null,
          panelOpen: panelMode === "identity" && state.panelCallId === callId,
          buttonPresent: present,
          buttonDisabled: present ? false : null,
          titleText: present ? titles.get(callId) : null,
          rect: present ? { x: 500, y: 400, w: 200, h: 40, top: 380, bottom: 420 } : null,
          hitOk: present,
          panelPresent: state.panelCallId !== null,
          panelVisible: state.panelCallId !== null,
          panelTextHead: state.panelCallId ? `${titles.get(state.panelCallId)} body` : null,
        };
      }
      return {
        ...base,
        cardClass: present ? "subagent-task" : null,
        panelOpen: panelMode === "identity" && state.panelCallId === callId,
        buttonPresent: present,
        buttonDisabled: present ? false : null,
        titleText: present ? titles.get(callId) : null,
        rect,
        hitOk: present && inViewport,
        panelPresent: state.panelCallId !== null,
        panelVisible: state.panelCallId !== null,
        panelTextHead: state.panelCallId ? `${titles.get(state.panelCallId)} body` : null,
      };
    },
    async realWheel(x, y, deltaY) {
      state.wheels.push({ x, y, deltaY });
      state.scrollTop = Math.max(0, state.scrollTop + deltaY);
      if (escalate && state.scrollTop <= 120) reachTop();
    },
    async realClick(x, y) {
      state.clicks.push({ x, y });
      // A real press lands only where the card center actually is at
      // dispatch time; a press at a stale/centered point misses.
      const mounted = mountedIds();
      const idx = mounted.indexOf(state.lastSnapshotCallId);
      if (idx >= 0) {
        const centerY = idx * 200 + 100 - state.scrollTop;
        if (x === 500 && y === centerY && centerY - 20 < 800 && centerY + 20 > 0) {
          state.panelCallId = state.lastSnapshotCallId;
        }
      }
    },
  };
}

const FAST_NAV = { pollMs: 5, settleMs: 150, probeEveryTicks: 5, maxWheelTicksPerRound: 60 };

test("historical boundary: unmounted target is paged into the window by real wheel travel, clicked, identity-verified", async () => {
  const chains = fakeChains(30);
  const targets = historicalChainTargets(chains, 12);
  assert.equal(targets[0].chainIndex, 18);
  // Loaded trailing 21 cards (ids 9..29), mounted trailing 18 (12..29):
  // chain 18's card is mounted, so use chain 10 explicitly — reachable by
  // one window grow (18 -> 21) through the public top-reach.
  const target = { chainIndex: 10, title: "Chain 10 audit", root: "fake-del-10", callId: "fake-task-10-0" };
  const driver = fakeHistoricalDriver({ chains, loadedCount: 21, windowCount: 18 });
  const opened = await openHistoricalChainTab(driver, target, Date.now() + 30_000, FAST_NAV);
  assert.equal(opened.panelBasis, "card-is-panel-open");
  assert.ok(opened.navigation.wheelTicks > 0, "navigation used wheel ticks");
  assert.ok(opened.navigation.rounds >= 1, "navigation took at least one round");
  assert.ok(driver.state.wheels.length > 0 && driver.state.wheels.every((w) => w.x === 600 && w.y === 400), "all wheel travel at the scroller center");
  assert.ok(driver.state.wheels.some((w) => w.deltaY < 0), "paging travel went up");
  assert.equal(driver.state.clicks.length, 1, "exactly one real click");
  assert.equal(driver.state.clicks[0].x, 500, "click at the card rect center x");
  assert.ok(driver.state.expressions.every((e) => !e.includes("scrollIntoView")), "no snapshot ever scrolls the card into view");
});

test("historical boundary: mounted-but-offscreen target is wheel-positioned; programmatic-scroll pin-back cannot false-click", async () => {
  const chains = fakeChains(30);
  const target = { chainIndex: 10, title: "Chain 10 audit", root: "fake-del-10", callId: "fake-task-10-0" };
  // All 30 mounted, scroller pinned to the bottom: chain 10's card is
  // mounted far above the viewport. The old snapshot centered it with a
  // programmatic scroll, follow-tail re-pinned, and the press landed on
  // prose. Wheel positioning (real gestures) must bring it into view.
  const driver = fakeHistoricalDriver({ chains, loadedCount: 30, windowCount: 30 });
  const opened = await openHistoricalChainTab(driver, target, Date.now() + 30_000, FAST_NAV);
  assert.equal(opened.panelBasis, "card-is-panel-open");
  assert.ok(driver.state.wheels.length > 0, "positioning used wheel travel");
  assert.ok(driver.state.wheels.every((w) => w.deltaY < 0), "positioning wheeled up toward the card above the viewport");
  assert.equal(driver.state.clicks.length, 1, "exactly one real click");
  assert.deepEqual(driver.state.clicks, [{ x: 500, y: 100 }], "click at the card's true center after wheel positioning (scrollTop 2000)");
  assert.ok(driver.state.expressions.every((e) => !e.includes("scrollIntoView")), "no snapshot ever scrolls the card into view");
});

test("historical boundary: already-mounted target needs no wheel travel", async () => {
  const chains = fakeChains(30);
  const target = { chainIndex: 29, title: "Chain 29 audit", root: "fake-del-29", callId: "fake-task-29-0" };
  const driver = fakeHistoricalDriver({ chains, loadedCount: 21, windowCount: 18 });
  const opened = await openHistoricalChainTab(driver, target, Date.now() + 30_000, FAST_NAV);
  assert.equal(opened.navigation.wheelTicks, 0);
  assert.equal(opened.panelBasis, "card-is-panel-open");
});

test("historical boundary: panel title is only an auxiliary basis when identity class is absent", async () => {
  const chains = fakeChains(30);
  const target = { chainIndex: 29, title: "Chain 29 audit", root: "fake-del-29", callId: "fake-task-29-0" };
  const driver = fakeHistoricalDriver({ chains, loadedCount: 21, windowCount: 18, panelMode: "text-only" });
  const opened = await openHistoricalChainTab(driver, target, Date.now() + 30_000, FAST_NAV);
  assert.equal(opened.panelBasis, "panel-shows-title");
});

test("historical boundary: no-progress paging fails fast with a trail and never tries the next chain", async () => {
  const chains = fakeChains(30);
  const missing = { chainIndex: 10, title: "Chain 10 audit", root: "fake-del-10", callId: "fake-task-10-0" };
  const mounted = { chainIndex: 29, title: "Chain 29 audit", root: "fake-del-29", callId: "fake-task-29-0" };
  const driver = fakeHistoricalDriver({ chains, loadedCount: 21, windowCount: 18, escalate: false });
  await assert.rejects(
    openHistoricalTabs(driver, [missing, mounted], { perTargetMs: 30_000, phaseDeadlineMs: 60_000, ...FAST_NAV }),
    /historical tab failed for chain 10 .*navigation stalled/s,
  );
  assert.ok(driver.state.wheels.length > 0, "navigation was actually attempted");
  assert.deepEqual(driver.state.clicks, [], "no click, and the second chain was never attempted");
});

test("historical boundary: expired deadline fails before any click", async () => {
  const chains = fakeChains(30);
  const target = { chainIndex: 10, title: "Chain 10 audit", root: "fake-del-10", callId: "fake-task-10-0" };
  const driver = fakeHistoricalDriver({ chains, loadedCount: 21, windowCount: 18 });
  await assert.rejects(
    openHistoricalChainTab(driver, target, Date.now() - 1, FAST_NAV),
    /historical tab failed for chain 10 .*deadline exceeded/s,
  );
  assert.deepEqual(driver.state.clicks, []);
});

test("root dispatch counting ignores seeded historical Task calls for other agents", () => {
  const config = smokeConfig();
  const { decide } = createHeavyProductScript(config);
  const record = {
    model: "taskflow-fixture",
    messages: [
      { role: "system", content: `persona ${ROOT_PERSONA}` },
      { role: "user", content: "old session history" },
      {
        role: "assistant", content: "",
        tool_calls: [{ id: "old-1", function: { name: "Task", arguments: JSON.stringify({ agent: "explorer", description: "Chain 0 audit", task: "old brief" }) } }],
      },
      { role: "tool", tool_call_id: "old-1", content: "completed" },
      { role: "user", content: "HV-PRODUCT-TRIGGER dispatch 2 heavy workers" },
    ],
    tools: [],
  };
  const action = decide(record);
  assert.equal(action.calls?.length, 1);
  assert.equal(action.calls[0].name, "Task");

  assert.equal(action.calls[0].args.agent, "hv-worker");
  assert.equal(action.calls[0].args.description, "Heavy worker 1");
});
// ---- acceptance-contract boundaries (error classification, exposure,
// receipt catch-up, evidence retention). These fail on the pre-fix logic:
// every error row failed the gate, eligibility used only first-open time,
// and drain included driver settle/finalize waits.

function taskErrorRow(workerIndex, extra = {}) {
  return {
    id: `live-err-${workerIndex}`,
    role: "tool",
    toolName: "Task",
    toolCallId: `call-${workerIndex}`,
    toolStatus: "error",
    toolArgs: { description: `Heavy worker ${workerIndex}` },
    content: [{ type: "text", text: "10 delegations are already doing work" }],
    ...extra,
  };
}
function taskOkRow(workerIndex) {
  return {
    id: `live-ok-${workerIndex}`,
    role: "tool",
    toolName: "Task",
    toolCallId: `call-ok-${workerIndex}`,
    toolStatus: "ok",
    toolArgs: { description: `Heavy worker ${workerIndex}` },
    content: [{ type: "text", text: "Delegation started" }],
  };
}

test("errors: one live capacity rejection learned once, same worker later succeeds and is DONE", () => {
  const messages = [
    { id: "seed-1", role: "assistant" },
    taskErrorRow(11),
    taskOkRow(11),
  ];
  const out = classifyErrorRows({
    messages, seedRowCount: 1, workers: 12,
    workerDoneMarkers: { HVW11: true },
  });
  assert.equal(out.ok, true);
  assert.equal(out.expectedAdmissionRejections.length, 1);
  assert.equal(out.unexpected.length, 0);
  assert.equal(out.rows[0].scope, "live");
  assert.equal(out.rows[0].workerKey, "HVW11");
  assert.match(out.rows[0].errorSnippet, /delegations are already doing work/);
});

test("errors: unknown live error, unrecovered Task error, second rejection, and seed error all fail", () => {
  const done = { HVW01: true, HVW02: true, HVW11: true };
  const readErr = classifyErrorRows({
    messages: [{ id: "s" }, { id: "e", role: "tool", toolName: "Read", toolStatus: "error", content: [{ type: "text", text: "boom" }] }],
    seedRowCount: 1, workers: 12, workerDoneMarkers: done,
  });
  assert.equal(readErr.ok, false);
  const noRecovery = classifyErrorRows({
    messages: [{ id: "s" }, taskErrorRow(11)],
    seedRowCount: 1, workers: 12, workerDoneMarkers: done,
  });
  assert.equal(noRecovery.ok, false, "Task error without a later successful dispatch for the same worker is unexpected");
  const twice = classifyErrorRows({
    messages: [{ id: "s" }, taskErrorRow(11), taskErrorRow(11, { id: "live-err-11b" }), taskOkRow(11)],
    seedRowCount: 1, workers: 12, workerDoneMarkers: done,
  });
  assert.equal(twice.ok, false, "capacity is learned once per turn+worker; a second rejection is unexpected");
  assert.equal(twice.expectedAdmissionRejections.length, 1);
  const seedErr = classifyErrorRows({
    messages: [taskErrorRow(11), taskOkRow(11)],
    seedRowCount: 1, workers: 12, workerDoneMarkers: done,
  });
  assert.equal(seedErr.ok, false, "seed-scope errors always fail");
  assert.equal(seedErr.rows[0].scope, "seed");
});

test("exposure: eligibility follows real panel intervals, not first-open time", () => {
  const mk = (at, token, workerKey) => ({ seq: at, at, bytes: 10, requestIndex: at, workerKey, chunkIndex: 0, kind: "chunk", token });
  const chunks = analyzeChunks({
    writes: [mk(500, "Tbefore", "HVW01"), mk(1500, "Tin", "HVW01"), mk(2500, "Tafter", "HVW01")],
    receipts: [],
    visible: {},
    tokensByWorker: { HVW01: ["Tbefore", "Tin", "Tafter"] },
    panelExposureIntervals: [
      { workerKey: "HVW01", startEpochMs: 1000, endEpochMs: 2000 },
      { workerKey: "HVW02", startEpochMs: 2400, endEpochMs: null },
    ],
  });
  assert.deepEqual(chunks.map((c) => c.eligible), [false, true, false]);
});

test("receipt catch-up: derived only from write/receipt timestamps; late finalize cannot change it", () => {
  const writes = [
    { seq: 1, at: 1000, bytes: 10, requestIndex: 0, workerKey: "HVW01", chunkIndex: 0, kind: "chunk", token: "TA" },
    { seq: 2, at: 1100, bytes: 10, requestIndex: 0, workerKey: "HVW01", chunkIndex: 1, kind: "chunk", token: "TB" },
  ];
  const receipts = [
    { type: "message_update", role: "assistant", messageId: "m1", parentToolCallId: "hv-task-1", agentName: "Heavy Worker", deltaText: "TA ", content: "TA ", receivedAtEpochMs: 1050, receivedAtPerfMs: 50, envelopeTs: 1040 },
    { type: "message_update", role: "assistant", messageId: "m1", parentToolCallId: "hv-task-1", agentName: "Heavy Worker", deltaText: "TB ", content: "TA TB ", receivedAtEpochMs: 1250, receivedAtPerfMs: 250, envelopeTs: 1240 },
  ];
  const a = streamReceiptCatchUp({ writes, receipts, chunks: analyzeChunks({ writes, receipts, visible: {}, tokensByWorker: { HVW01: ["TA", "TB"] }, panelExposureIntervals: [] }) });
  assert.equal(a.complete, true);
  assert.equal(a.streamReceiptCatchUpMs, 150);
  // A finalize happening much later (driver settle) is not an input.
  const b = streamReceiptCatchUp({ writes, receipts, finalizeAtEpochMs: 999_999, chunks: analyzeChunks({ writes, receipts, visible: {}, tokensByWorker: { HVW01: ["TA", "TB"] }, panelExposureIntervals: [] }) });
  assert.equal(b.streamReceiptCatchUpMs, a.streamReceiptCatchUpMs);
  const incomplete = streamReceiptCatchUp({ writes, receipts: receipts.slice(0, 1), chunks: [] });
  assert.equal(incomplete.streamReceiptCatchUpMs, null, "incomplete receipt sequence cannot claim catch-up");
});

test("budgets: retired drain gate is absent; retention follows any non-pass verdict", () => {
  const checks = evaluateBudgets(
    { chunkSummary: { eligible: 1, uncoveredEligible: 0, receiptToVisible: { p95: 10 } }, tabSwitchMs: [10], inputMs: [10] },
    { receiptToVisibleP95Ms: 250, tabSwitchP95Ms: 500, inputFeedbackP95Ms: 100 },
  );
  assert.ok(!checks.some((c) => c.name === "drainMs"), "drainMs gate retired (settle is a stage cost, not consumption latency)");
  assert.equal(shouldPreserveProfile({ correctnessOk: false, budgetChecks: [{ status: "pass" }] }), true);
  assert.equal(shouldPreserveProfile({ correctnessOk: true, budgetChecks: [{ status: "inconclusive" }] }), true);
  assert.equal(shouldPreserveProfile({ correctnessOk: true, budgetChecks: [{ status: "pass" }] }), false);
  assert.equal(shouldPreserveProfile({ correctnessOk: true, budgetChecks: [] }), false);
});

// ---- attribution by message identity (v9 replay: same-length rounds
// must not cross-match; delta beats later end; ancestor quotes excluded)

function streamReceipt({ type = "message_update", messageId, parentToolCallId = "hv-task-1", agentName = "Heavy Worker", deltaText = null, content = null, contentLength = null, receivedAtEpochMs, receivedAtPerfMs, envelopeTs = null, announceOrder = 0 }) {
  return { type, role: "assistant", messageId, parentToolCallId, agentName, deltaText, content, contentLength, receivedAtEpochMs, receivedAtPerfMs, envelopeTs, announceOrder };
}
const w1 = (at, token) => ({ seq: at, at, bytes: 80, requestIndex: at, workerKey: "HVW01", chunkIndex: 0, kind: "chunk", token });

test("attribution: same-length later-round token matches its own message delta, not round 1", () => {
  const receipts = [
    streamReceipt({ messageId: "m-r1", deltaText: "HVW01R1C00 ", content: "HVW01R1C00 ", receivedAtEpochMs: 1050, receivedAtPerfMs: 50, envelopeTs: 1040, announceOrder: 1 }),
    streamReceipt({ messageId: "m-r4", deltaText: "HVW01R4C00 ", content: "HVW01R4C00 ", receivedAtEpochMs: 5050, receivedAtPerfMs: 4050, envelopeTs: 5040, announceOrder: 2 }),
  ];
  const chunks = analyzeChunks({
    writes: [w1(1000, "HVW01R1C00"), w1(5000, "HVW01R4C00")],
    receipts, visible: { HVW01R1C00: 80, HVW01R4C00: 4079 },
    tokensByWorker: { HVW01: ["HVW01R1C00", "HVW01R4C00"] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 0, endEpochMs: null }],
  });
  const r4 = chunks.find((c) => c.token === "HVW01R4C00");
  assert.equal(r4.messageId, "m-r4");
  assert.equal(r4.receiptToVisibleMs, 29);
  assert.equal(r4.exact, true);
  assert.equal(r4.providerWriteToEnvelopeTsMs, 40);
});

test("attribution: delta receipt beats later message_end carrying the same token", () => {
  const receipts = [
    streamReceipt({ messageId: "m1", deltaText: "HVW01R1C00 ", content: "HVW01R1C00 ", receivedAtEpochMs: 1010, receivedAtPerfMs: 100, envelopeTs: 1005, announceOrder: 1 }),
    streamReceipt({ type: "message_end", messageId: "m1", deltaText: null, content: "HVW01R1C00 ", receivedAtEpochMs: 1200, receivedAtPerfMs: 290, envelopeTs: 1195, announceOrder: 2 }),
  ];
  const [c] = analyzeChunks({
    writes: [w1(1000, "HVW01R1C00")], receipts, visible: { HVW01R1C00: 130 },
    tokensByWorker: { HVW01: ["HVW01R1C00"] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 0, endEpochMs: null }],
  });
  assert.equal(c.receiptType, "message_update");
  assert.equal(c.receiptToVisibleMs, 30);
  assert.equal(c.providerWriteToEnvelopeTsMs, 5);
});

test("attribution: content-only first appearance is a coalesced upper bound, envelope split unknown", () => {
  const receipts = [
    streamReceipt({ messageId: "m1", deltaText: "noise ", content: "noise ", receivedAtEpochMs: 1010, receivedAtPerfMs: 100, envelopeTs: 1005, announceOrder: 1 }),
    streamReceipt({ messageId: "m1", deltaText: null, content: "noise HVW01R1C00 ", receivedAtEpochMs: 1030, receivedAtPerfMs: 130, envelopeTs: 1025, announceOrder: 2 }),
  ];
  const [c] = analyzeChunks({
    writes: [w1(1000, "HVW01R1C00")], receipts, visible: { HVW01R1C00: 180 },
    tokensByWorker: { HVW01: ["HVW01R1C00"] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 0, endEpochMs: null }],
  });
  assert.equal(c.exact, false);
  assert.match(c.mappingBasis, /upper bound/);
  assert.equal(c.envelopeTs, null);
  assert.equal(c.receiptToVisibleMs, 50);
});

test("attribution: ancestor TaskWait quote and other-worker messages never match; missing stays missing", () => {
  const receipts = [
    streamReceipt({ messageId: "root-wait", parentToolCallId: null, agentName: null, deltaText: null, content: "report HVW01R1C00 done", receivedAtEpochMs: 1010, receivedAtPerfMs: 100, announceOrder: 1 }),
    streamReceipt({ messageId: "m-w2", parentToolCallId: "hv-task-2", deltaText: null, content: "HVW01R1C00 ", receivedAtEpochMs: 1020, receivedAtPerfMs: 120, announceOrder: 2 }),
  ];
  const [c] = analyzeChunks({
    writes: [w1(1000, "HVW01R1C00")], receipts, visible: { HVW01R1C00: 150 },
    tokensByWorker: { HVW01: ["HVW01R1C00"], HVW02: ["HVW02R1C00"] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 0, endEpochMs: null }],
  });
  assert.equal(c.messageId, null);
  assert.equal(c.receiptToVisibleMs, null);
  assert.match(c.mappingBasis, /missing/);
});

test("terminal panel: already-active worker1 is not re-clicked; jump-latest only when present and not loading", async () => {
  const { assessWorkerPanelState, workerPanelProbeExpression } = await import("./heavy-session-product-recorder.mjs");
  assert.match(workerPanelProbeExpression(), /subagent-panel-header/);
  assert.match(workerPanelProbeExpression(), /jump-latest-btn/);
  const base = { present: true, header: "Heavy worker 1", ancestry: null, loading: false, jumpPresent: false, jumpRect: null };
  assert.deepEqual(
    ((s) => ({ open: s.shouldOpen, jump: s.shouldJump }))(assessWorkerPanelState(base, "Heavy worker 1")),
    { open: false, jump: false },
  );
  const other = assessWorkerPanelState({ ...base, header: "Heavy worker 2" }, "Heavy worker 1");
  assert.equal(other.shouldOpen, true);
  const jumpy = assessWorkerPanelState({ ...base, jumpPresent: true, jumpRect: { x: 1, y: 2 } }, "Heavy worker 1");
  assert.equal(jumpy.shouldJump, true);
  const loading = assessWorkerPanelState({ ...base, loading: true, jumpPresent: true, jumpRect: { x: 1, y: 2 } }, "Heavy worker 1");
  assert.equal(loading.shouldJump, false);
  const absent = assessWorkerPanelState({ present: false }, "Heavy worker 1");
  assert.equal(absent.shouldOpen, true);
});
test("terminal panel: same title but previous-turn tab id is not already-active for the current execution", async () => {
  const { assessWorkerPanelState } = await import("./heavy-session-product-recorder.mjs");
  const base = { present: true, header: "Heavy worker 1", ancestry: null, loading: false, jumpPresent: false, jumpRect: null, activeTabId: "subagent:turn2-W1" };
  // Current-turn ledger expects the turn2 execution tab: that exact
  // panel counts as active (no re-click).
  assert.equal(assessWorkerPanelState(base, "Heavy worker 1", "subagent:turn2-W1").alreadyActive, true);
  assert.equal(assessWorkerPanelState(base, "Heavy worker 1", "subagent:turn2-W1").shouldOpen, false);
  // Same title text but the previous turn's tab id: title alone must
  // never pass as the current execution (cross-turn reuse bug).
  const stale = assessWorkerPanelState({ ...base, activeTabId: "subagent:turn1-W1" }, "Heavy worker 1", "subagent:turn2-W1");
  assert.equal(stale.alreadyActive, false);
  assert.equal(stale.shouldOpen, true);
  // No expected id supplied: legacy title-only behavior preserved.
  assert.equal(assessWorkerPanelState(base, "Heavy worker 1").alreadyActive, true);
  // Expected id known but panel reports none: cannot prove current
  // execution, so it must reopen rather than confirm.
  assert.equal(assessWorkerPanelState({ ...base, activeTabId: null }, "Heavy worker 1", "subagent:turn2-W1").alreadyActive, false);
});

test("runner seam: success ledger is turn-scoped; away/back reacquire binds the current-turn tab id", () => {
  const source = readFileSync(join(repositoryRootFromHere(), "scripts/e2e-heavy-session-product.mjs"), "utf8");
  const sendAt = source.indexOf("sendTurn: async (turn)");
  const turn2At = source.indexOf("if (turn > 1)", sendAt);
  const clearAt = source.indexOf("successfulOpensByWorker.clear()", turn2At);
  const promptAt = source.indexOf("await driver.sendPrompt", turn2At);
  assert.ok(sendAt > 0 && turn2At > sendAt && clearAt > turn2At && promptAt > clearAt, "previous-turn open evidence must be dropped before the next turn dispatches (same worker index is a new execution)");
  assert.ok(source.includes("successfulOpensByWorker.get(expectedWorkerIndex)?.activeTabId"), "reacquire must verify the expected CURRENT-turn tab id, not title text alone");
});

// ---- active exposure / away eligibility / uncovered identities ----
// Regression (stageE): the panel interval for the still-active worker was
// only pushed on close, after every analyzeChunks call, so the whole
// active segment (rel 50613->146274) read eligible=0.
test("exposure tracker: open interval is in the snapshot before close; analyze sees active segment", () => {
  const tracker = createPanelExposureTracker();
  tracker.open("HVW10", 50_613);
  const during = tracker.snapshot();
  assert.equal(during.length, 1, "active interval must be visible to analysis immediately");
  assert.equal(during[0].workerKey, "HVW10");
  assert.equal(during[0].startEpochMs, 50_613);
  assert.equal(during[0].endEpochMs, null);
  const chunks = analyzeChunks({
    writes: [{ seq: 1, at: 60_000, bytes: 10, requestIndex: 0, workerKey: "HVW10", chunkIndex: 0, kind: "chunk", token: "HVW10R1C00" }],
    receipts: [], visible: {}, tokensByWorker: { HVW10: ["HVW10R1C00"] },
    panelExposureIntervals: during,
  });
  assert.equal(chunks[0].eligible, true, "write inside the still-open interval is eligible");
  tracker.close(146_274);
  const after = tracker.snapshot();
  assert.equal(after[0].endEpochMs, 146_274);
  const late = analyzeChunks({
    writes: [{ seq: 2, at: 150_000, bytes: 10, requestIndex: 0, workerKey: "HVW10", chunkIndex: 1, kind: "chunk", token: "HVW10R1C01" }],
    receipts: [], visible: {}, tokensByWorker: { HVW10: ["HVW10R1C01"] },
    panelExposureIntervals: after,
  });
  assert.equal(late[0].eligible, false, "write after close is not eligible");
  // Re-opening closes the previous interval exactly once (single truth).
  tracker.open("HVW01", 200_000);
  tracker.open("HVW02", 210_000);
  assert.deepEqual(tracker.snapshot().slice(-2), [
    { workerKey: "HVW01", startEpochMs: 200_000, endEpochMs: 210_000 },
    { workerKey: "HVW02", startEpochMs: 210_000, endEpochMs: null },
  ]);
});

test("exposure: away excursion makes chunks ineligible even inside an open panel interval", () => {
  const mk = (at, token) => ({ seq: at, at, bytes: 10, requestIndex: at, workerKey: "HVW01", chunkIndex: 0, kind: "chunk", token });
  const chunks = analyzeChunks({
    writes: [mk(1_000, "Tbefore"), mk(5_000, "Taway"), mk(15_000, "Tafter")],
    receipts: [], visible: {},
    tokensByWorker: { HVW01: ["Tbefore", "Taway", "Tafter"] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 0, endEpochMs: null }],
    awayIntervals: [{ departedAtMs: 3_000, returnedAtMs: 10_000 }],
  });
  assert.deepEqual(chunks.map((c) => c.eligible), [true, false, true]);
  assert.equal(chunks[1].inAwayInterval, true);
  // Open away interval (return never verified) excludes to infinity.
  const open = analyzeChunks({
    writes: [mk(15_000, "Tafter")], receipts: [], visible: {},
    tokensByWorker: { HVW01: ["Tafter"] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 0, endEpochMs: null }],
    awayIntervals: [{ departedAtMs: 3_000, returnedAtMs: null }],
  });
  assert.equal(open[0].eligible, false);
});

test("summarizeChunks: uncovered eligible identities are retained bounded with clocks and reason", () => {
  const chunks = analyzeChunks({
    writes: writeAt(1000),
    receipts: [receipt(`${TOKEN} `)],
    visible: {},
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 0, endEpochMs: null }],
  });
  const summary = summarizeChunks(chunks);
  assert.equal(summary.uncoveredEligible, 1);
  assert.equal(summary.uncoveredChunkIdentities.length, 1);
  const id = summary.uncoveredChunkIdentities[0];
  assert.equal(id.token, TOKEN);
  assert.equal(id.workerKey, "HVW01");
  assert.equal(id.providerWriteAtEpochMs, 1000);
  assert.equal(id.receiptAtEpochMs, 1020);
  assert.equal(id.receiptAtPerfMs, 20);
  assert.equal(id.exposureIndex, 0);
  assert.ok(typeof id.reason === "string" && id.reason.length > 0);
  assert.equal(summary.uncoveredChunkIdentitiesDropped, 0);
});

test("runner seam: sustained final closes exposure after rotator drain and before the final forced drain; settlement is explicit after the last drain", () => {
  const source = readFileSync(join(repositoryRootFromHere(), "scripts/e2e-heavy-session-product.mjs"), "utf8");
  assert.ok(source.includes("createPanelExposureTracker()"), "runner must use the single-life exposure tracker");
  assert.ok(source.includes("panelExposureTracker.snapshot()"), "analysis must read the tracker snapshot (incl. active)");
  assert.ok(!source.includes("panelExposureIntervals.push({ ...openPanelExposure"), "active interval must not be deferred to a push on close");
  const drainAt = source.lastIndexOf("await rotator.drain()");
  const closeAt = source.indexOf("closePanelExposure(Date.now())", drainAt);
  const forcedAt = source.indexOf("await drainAndAnalyze(true)", closeAt);
  assert.ok(drainAt > 0 && closeAt > drainAt && forcedAt > closeAt, "final order: stop rotator -> close exposure -> final forced drain");
  const lastDrainAt = source.lastIndexOf("await drainAndAnalyze(true)");
  const finalizeAt = source.indexOf("finalizeChunkSettlement()", lastDrainAt);
  assert.ok(finalizeAt > lastDrainAt, "chunk settlement finalizes after the last forced drain (late visibility boundary)");
  assert.ok(source.includes("awayIntervals"), "chunk analysis must receive away intervals");
  assert.ok(source.includes("applyLateVisible"), "runner must apply late visibility to pending uncovered chunks");
});

test("runner seam: rotator readiness is probed before any helper open; pending never records a tab switch; terminal gate requires all-worker sweep", () => {
  const source = readFileSync(join(repositoryRootFromHere(), "scripts/e2e-heavy-session-product.mjs"), "utf8");
  assert.ok(source.includes("probeWorkerSegmentReadiness"), "runner must own a readiness probe bound to the worker title");
  assert.ok(source.includes("assessWorkerSegmentReadiness"), "readiness must be assessed by the pure recorder assessor");
  assert.ok(source.includes("workerSegmentReadinessExpression"), "readiness facts must come from the DOM seam expression");
  const probeAt = source.indexOf("const probeWorkerSegmentReadiness");
  const rotatorAt = source.indexOf("createExposureRotator({");
  const seamAt = source.indexOf("readiness:", rotatorAt);
  assert.ok(probeAt > 0 && rotatorAt > probeAt && seamAt > rotatorAt, "readiness seam is defined before and wired into the rotator (helper open only runs after ready)");
  const pendingAt = source.indexOf('e.type === "pending"', rotatorAt);
  assert.ok(pendingAt > rotatorAt, "runner must consume pending events (counted, never recorded as tabSwitch)");
  assert.ok(source.includes("assessWorkerCoverage"), "terminal gate must assess coverage over ALL workers, not worker1 only");
  assert.ok(source.includes("workerCoverageSweep"), "a bounded final all-worker sweep must run before settlement");
  assert.ok(source.includes("checks.workerCoverageComplete"), "correctness must fail closed when any worker was never opened");
  assert.ok(source.includes("successfulOpensByWorker"), "successful opens must be recorded by worker identity (segment), not assumed");
});
test("runner seam: sustained initial open is atomic — readiness wait then one unswallowed open; away/back reacquires the expected worker", () => {
  const source = readFileSync(join(repositoryRootFromHere(), "scripts/e2e-heavy-session-product.mjs"), "utf8");
  const waitTurnAt = source.indexOf("waitTurn: async (turn)");
  const idleAt = source.indexOf("await waitForTurnIdle(turn)", waitTurnAt);
  assert.ok(waitTurnAt > 0 && idleAt > waitTurnAt, "waitTurn seam must exist");
  const slice = source.slice(waitTurnAt, idleAt);
  const readyAt = slice.indexOf("probeWorkerSegmentReadiness(1)");
  const openAt = slice.indexOf("await openWorkerTab(1)");
  assert.ok(readyAt > 0 && openAt > readyAt, "readiness (probe-only, outside tab timing) must precede the initial open");
  assert.ok(!slice.includes("openWorkerTab(1).catch(() => null)"), "initial open failure must not be swallowed: panelReady false / wrong identity fails fast instead of streaming with zero exposure");
  const awayAt = source.indexOf("if (!sustainedState.awayBackDone");
  const awaySlice = source.slice(awayAt, awayAt + 4000);
  assert.ok(awaySlice.includes("panelExposureTracker.current()"), "away/back must re-confirm the tracker-current expected worker");
  assert.ok(awaySlice.includes("assessWorkerPanelState"), "away/back must probe the actual panel identity after return");
  assert.ok(awaySlice.includes("await openWorkerTab(expectedWorkerIndex)"), "away/back must reopen the expected worker when another panel is active");
  assert.ok(awaySlice.includes("state?.scroll?.atBottom === false"), "jump-to-latest only when the same panel proves not-at-bottom");
});

// ---- claim separation: continuous-current vs revisit upper bound ----
const OFFSET = 1_000_000; // epoch = perf + OFFSET
const panelState = (atPerfMs, header, atBottom = true) => ({
  atPerfMs, atEpochMs: atPerfMs + OFFSET, present: true, header, ancestry: null,
  tabLabel: header, loading: false, error: null, hydrationState: "ready", loadedCount: 3, activeTabId: "subagent-tab-1",
  atBottom, jumpPresent: atBottom !== true,
});
const EXPOSURE_3 = [
  { workerKey: "HVW01", activeTabId: "subagent-tab-1", startEpochMs: OFFSET, endEpochMs: OFFSET + 60_000 },
  { workerKey: "HVW02", startEpochMs: OFFSET + 60_000, endEpochMs: OFFSET + 120_000 },
  { workerKey: "HVW01", startEpochMs: OFFSET + 120_000, endEpochMs: null },
];
const TITLES = { HVW01: "Heavy worker 1", HVW02: "Heavy worker 2" };

test("observation class: same-panel continuous slow visibility stays in the 250ms claim and fails it", () => {
  const chunks = analyzeChunks({
    writes: writeAt(OFFSET + 1000),
    receipts: [receipt(`${TOKEN} `, OFFSET + 2000, 2000)],
    visible: { [TOKEN]: 51_000 },
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: EXPOSURE_3,
    panelStates: [panelState(0, "Heavy worker 1")],
    workerTitlesByKey: TITLES,
    epochToPerfOffsetMs: OFFSET,
  });
  assert.equal(chunks[0].observationClass, "continuous");
  assert.equal(chunks[0].eligible, true);
  assert.equal(chunks[0].receiptToVisibleMs, 49_000);
  const budget = evaluateBudgets(
    { chunkSummary: summarizeChunks(chunks), tabSwitchMs: [10], inputMs: [10] },
    { receiptToVisibleP95Ms: 250, tabSwitchP95Ms: 500, inputFeedbackP95Ms: 100 },
  ).find((c) => c.name === "receiptToVisibleP95Ms");
  assert.equal(budget.status, "fail", "continuous-current samples are the 250ms claim; slow ones must fail");
});

test("observation class: visible only after close/reopen past deadline is a continuous deadline miss, never washed non-eligible", () => {
  const chunks = analyzeChunks({
    writes: writeAt(OFFSET + 10_000),
    receipts: [receipt(`${TOKEN} `, OFFSET + 10_000, 10_000)],
    visible: { [TOKEN]: 125_000 },
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: EXPOSURE_3,
    panelStates: [panelState(0, "Heavy worker 1"), panelState(60_000, "Heavy worker 2"), panelState(120_000, "Heavy worker 1")],
    workerTitlesByKey: TITLES,
    epochToPerfOffsetMs: OFFSET,
  });
  const c = chunks[0];
  // Deadline rule (250ms, existing budget): switch-out at perf 60_000 is
  // 50_000ms after receipt (10_000) — observable far past the deadline and
  // still unseen: continuous deadline MISS (FAIL), never non-eligible.
  assert.equal(c.observationClass, "continuous");
  assert.equal(c.deadlineMissed, true);
  assert.equal(c.receiptToSwitchOutMs, 50_000);
  assert.equal(c.eligible, true, "deadline misses stay in the continuous denominator");
  assert.equal(c.receiptToVisibleMs, null);
  assert.equal(c.switchOuts, 2, "HVW02 visit + HVW01 reopen = two switches between write and visible");
  assert.equal(c.actualPanelId, "subagent-tab-1", "actualPanelId prefers the reliable tab id over label text");
  const summary = summarizeChunks(chunks);
  assert.equal(summary.receiptToVisible.count, 0, "no observed continuous samples");
  assert.equal(summary.continuousMissed.count, 1);
  assert.equal(summary.continuousMissed.identities[0].token, TOKEN);
  assert.equal(summary.revisitUpperBound.count, 0, "missed span never enters revisit stats");
  assert.equal(summary.uncoveredEligible, 0, "missed is counted separately, not as generic uncovered");
  const budget = evaluateBudgets(
    { chunkSummary: summary, tabSwitchMs: [10], inputMs: [10] },
    { receiptToVisibleP95Ms: 250, tabSwitchP95Ms: 500, inputFeedbackP95Ms: 100 },
  ).find((x) => x.name === "receiptToVisibleP95Ms");
  assert.equal(budget.status, "fail", "unseen past switch-out beyond the 250ms deadline is a continuous MISS, never inconclusive/non-eligible");
});

test("observation class: switch-out within 250ms of receipt is observation-interrupted (unmeasured, identity+upper bound kept)", () => {
  const chunks = analyzeChunks({
    writes: writeAt(OFFSET + 10_000),
    receipts: [receipt(`${TOKEN} `, OFFSET + 10_000, 10_000)],
    visible: { [TOKEN]: 125_000 },
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: EXPOSURE_3,
    panelStates: [panelState(0, "Heavy worker 1"), panelState(10_100, "Heavy worker 2"), panelState(120_000, "Heavy worker 1")],
    workerTitlesByKey: TITLES,
    epochToPerfOffsetMs: OFFSET,
  });
  const c = chunks[0];
  assert.equal(c.observationClass, "observation-interrupted");
  assert.equal(c.eligible, false);
  assert.equal(c.deadlineMissed, false);
  assert.equal(c.receiptToSwitchOutMs, 100);
  assert.equal(c.revisitUpperBoundMs, 115_000, "eventual first-seen span retained as upper bound only");
  const summary = summarizeChunks(chunks);
  assert.equal(summary.observationClasses.observationInterrupted, 1);
  assert.equal(summary.observationInterrupted.count, 1);
  assert.equal(summary.observationInterrupted.identities[0].token, TOKEN);
  assert.equal(summary.continuousMissed.count, 0);
  const budget = evaluateBudgets(
    { chunkSummary: summary, tabSwitchMs: [10], inputMs: [10] },
    { receiptToVisibleP95Ms: 250, tabSwitchP95Ms: 500, inputFeedbackP95Ms: 100 },
  ).find((x) => x.name === "receiptToVisibleP95Ms");
  assert.equal(budget.status, "inconclusive", "sole sample interrupted before deadline: unmeasured, INCONCLUSIVE never PASS");
});

test("observation class: same selected panel but scrolled to history (atBottom false) is not eligible, count retained", () => {
  const chunks = analyzeChunks({
    writes: writeAt(OFFSET + 1000),
    receipts: [receipt(`${TOKEN} `, OFFSET + 2000, 2000)],
    visible: { [TOKEN]: 3000 },
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: EXPOSURE_3,
    panelStates: [panelState(0, "Heavy worker 1", false)],
    workerTitlesByKey: TITLES,
    epochToPerfOffsetMs: OFFSET,
  });
  assert.equal(chunks[0].observationClass, "history-reading");
  assert.equal(chunks[0].eligible, false);
  assert.equal(chunks[0].ineligibleReason, "panel-not-at-bottom");
  const summary = summarizeChunks(chunks);
  assert.equal(summary.observationClasses.historyReading, 1);
  assert.equal(summary.receiptToVisible.count, 0);
});

test("observation class: never-visible with follow proven at write stays eligible-uncovered; without panel proof it is unverified, still counted", () => {
  const proven = analyzeChunks({
    writes: writeAt(OFFSET + 1000), receipts: [receipt(`${TOKEN} `, OFFSET + 2000, 2000)], visible: {},
    tokensByWorker: { HVW01: [TOKEN] }, panelExposureIntervals: EXPOSURE_3,
    panelStates: [panelState(0, "Heavy worker 1")], workerTitlesByKey: TITLES, epochToPerfOffsetMs: OFFSET,
  });
  assert.equal(proven[0].observationClass, "continuous");
  assert.equal(proven[0].eligible, true);
  assert.equal(proven[0].receiptToVisibleMs, null);
  const wrongPanel = analyzeChunks({
    writes: writeAt(OFFSET + 1000), receipts: [receipt(`${TOKEN} `, OFFSET + 2000, 2000)], visible: {},
    tokensByWorker: { HVW01: [TOKEN] }, panelExposureIntervals: EXPOSURE_3,
    panelStates: [panelState(0, "Heavy worker 2")], workerTitlesByKey: TITLES, epochToPerfOffsetMs: OFFSET,
  });
  assert.equal(wrongPanel[0].observationClass, "identity-unverified");
  assert.equal(wrongPanel[0].eligible, false);
  assert.equal(summarizeChunks(wrongPanel).observationClasses.identityUnverified, 1);
});

// ---- visibility observation qualification: scan opportunity vs exposure ----
const shortExposureBase = () => ({
  writes: writeAt(OFFSET + 10_000),
  receipts: [receipt(`${TOKEN} `, OFFSET + 10_000, 10_000)],
  tokensByWorker: { HVW01: [TOKEN] },
  panelExposureIntervals: EXPOSURE_3,
  panelStates: [panelState(0, "Heavy worker 1"), panelState(10_100, "Heavy worker 2"), panelState(120_000, "Heavy worker 1")],
  workerTitlesByKey: TITLES,
  epochToPerfOffsetMs: OFFSET,
});

test("visibility observation: switch-out before any post-receipt scan is observation-inconclusive (raw miss kept, no PASS, no deadline credit)", () => {
  // Receipt at perf 10_000; panel switches away at perf 10_100. The only
  // recorded scans are at 9_990 (before receipt) and 10_400 (after the
  // switch): the token was never inside a scanned window while its panel
  // was exposed. This must read as INCONCLUSIVE observation, never as a
  // measured receipt->visible miss and never as a pass.
  const chunks = analyzeChunks({
    ...shortExposureBase(), visible: { [TOKEN]: 125_000 },
    framesPerfMs: [9_990, 10_400],
  });
  const c = chunks[0];
  assert.equal(c.observationClass, "observation-interrupted", "legacy class preserved");
  assert.equal(c.visibilityObservation.verdict, "observation-inconclusive-no-scan-opportunity");
  assert.equal(c.visibilityObservation.scansInExposureWindow, 0);
  assert.equal(c.visibilityObservation.receiptToSwitchOutMs, 100);
  assert.equal(c.visibilityObservation.rawReceiptToVisibleMs, 115_000, "raw eventual span kept verbatim");
  assert.equal(c.deadlineMissed, false);
  const summary = summarizeChunks(chunks);
  assert.equal(summary.visibilityObservation.inconclusiveNoScanOpportunity, 1);
  assert.equal(summary.uncoveredEligible, 0, "interrupted samples were never uncovered-eligible");
  const budget = evaluateBudgets(
    { chunkSummary: summary, tabSwitchMs: [10], inputMs: [10] },
    { receiptToVisibleP95Ms: 250, tabSwitchP95Ms: 500, inputFeedbackP95Ms: 100 },
  ).find((x) => x.name === "receiptToVisibleP95Ms");
  assert.equal(budget.status, "inconclusive", "no-scan-opportunity evidence cannot PASS the receipt gate");
});

test("visibility observation: a scan inside the short exposure that missed the token is 'scanned-and-missed' (raw miss kept in observationInterrupted)", () => {
  const chunks = analyzeChunks({
    ...shortExposureBase(), visible: { [TOKEN]: 125_000 },
    framesPerfMs: [9_990, 10_050, 10_400],
  });
  const c = chunks[0];
  assert.equal(c.visibilityObservation.verdict, "scanned-and-missed-in-short-exposure");
  assert.equal(c.visibilityObservation.scansInExposureWindow, 1);
  assert.equal(c.visibilityObservation.firstScanAfterReceiptMs, 10_050);
  const summary = summarizeChunks(chunks);
  assert.equal(summary.visibilityObservation.scannedAndMissedShortExposure, 1);
  assert.equal(summary.observationInterrupted.count, 1, "raw interrupted count unchanged");
});

test("visibility observation: no frame evidence supplied is explicitly unknown (never inferred scanned or unscanned)", () => {
  const chunks = analyzeChunks({ ...shortExposureBase(), visible: { [TOKEN]: 125_000 } });
  const c = chunks[0];
  assert.equal(c.visibilityObservation.verdict, "unknown-no-frame-evidence");
  assert.equal(c.visibilityObservation.scansInExposureWindow, null);
  assert.equal(c.visibilityObservation.frameEvidence, "none-supplied");
  assert.equal(c.observationClass, "observation-interrupted", "classification unchanged by missing evidence");
});

test("visibility observation: deadlineMissed keeps its verdict and numeric receiptToSwitchOut with scan evidence present", () => {
  const chunks = analyzeChunks({
    writes: writeAt(OFFSET + 10_000),
    receipts: [receipt(`${TOKEN} `, OFFSET + 10_000, 10_000)],
    visible: { [TOKEN]: 125_000 },
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: EXPOSURE_3,
    panelStates: [panelState(0, "Heavy worker 1"), panelState(60_000, "Heavy worker 2"), panelState(120_000, "Heavy worker 1")],
    workerTitlesByKey: TITLES,
    epochToPerfOffsetMs: OFFSET,
    framesPerfMs: [10_000, 10_016, 20_000, 59_000],
  });
  const c = chunks[0];
  assert.equal(c.observationClass, "continuous");
  assert.equal(c.deadlineMissed, true);
  assert.equal(c.visibilityObservation.verdict, "deadline-missed-scanned");
  assert.equal(c.visibilityObservation.receiptToSwitchOutMs, 50_000);
  assert.ok(c.visibilityObservation.scansInExposureWindow >= 1);
});

test("visibility observation: genuinely unseen continuous token with scans after receipt is 'scanned-and-missed-continuous' and stays uncovered", () => {
  const chunks = analyzeChunks({
    writes: writeAt(OFFSET + 1000),
    receipts: [receipt(`${TOKEN} `, OFFSET + 2000, 2000)],
    visible: {},
    tokensByWorker: { HVW01: [TOKEN] },
    // Still-open interval: no switch-out exists, so this is a genuine
    // continuous uncovered (not a deadline miss).
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: OFFSET, endEpochMs: null }],
    panelStates: [panelState(0, "Heavy worker 1")],
    workerTitlesByKey: TITLES,
    epochToPerfOffsetMs: OFFSET,
    framesPerfMs: [0, 2_500, 5_000],
  });
  const c = chunks[0];
  assert.equal(c.observationClass, "continuous");
  assert.equal(c.visibilityObservation.verdict, "scanned-and-missed-continuous");
  assert.equal(c.eligible, true, "raw uncovered eligibility preserved");
  assert.equal(summarizeChunks(chunks).uncoveredEligible, 1, "raw uncovered count preserved");
});

test("budgets: receipt gate cannot PASS with null clocks, truncated chunk rows, or a missing-receipt switch-out exit", () => {
  const budgets = { receiptToVisibleP95Ms: 250, tabSwitchP95Ms: 500, inputFeedbackP95Ms: 100 };
  const gateOf = (chunkSummary) => evaluateBudgets(
    { chunkSummary, tabSwitchMs: [10], inputMs: [10] }, budgets,
  ).find((x) => x.name === "receiptToVisibleP95Ms");
  // (a) null-clocks summary without the evidence fields: inconclusive, never pass.
  const nullClocks = gateOf({ eligible: 1, uncoveredEligible: 0, continuousMissed: { count: 0 }, receiptToVisible: { p95: 100 } });
  assert.equal(nullClocks.status, "inconclusive", "missing clock evidence cannot grant PASS");
  assert.ok(nullClocks.integrityIssues.some((i) => /clock/.test(i)));
  // (b) truncated chunk rows reaching the summary: inconclusive.
  const truncated = gateOf({ eligible: 1, uncoveredEligible: 0, continuousMissed: { count: 0 }, receiptToVisible: { p95: 100 }, clockIntegrity: { unknownClocks: 0, truncatedRows: 2, totalRows: 5 } });
  assert.equal(truncated.status, "inconclusive", "truncated chunk rows cannot grant PASS");
  // (c) missing-receipt chunk that switched away inside the deadline must
  // NOT exit the gate as observation-interrupted: with no receipt clock the
  // switch-out leg is unknown, so the chunk stays continuous-uncovered.
  const noReceipt = analyzeChunks({
    writes: writeAt(OFFSET + 10_000), receipts: [], visible: { [TOKEN]: 125_000 },
    tokensByWorker: { HVW01: [TOKEN] }, panelExposureIntervals: EXPOSURE_3,
    panelStates: [panelState(0, "Heavy worker 1"), panelState(10_100, "Heavy worker 2"), panelState(120_000, "Heavy worker 1")],
    workerTitlesByKey: TITLES, epochToPerfOffsetMs: OFFSET,
  });
  assert.notEqual(noReceipt[0].observationClass, "observation-interrupted", "no receipt clock: cannot claim switched-away-before-deadline");
  assert.equal(noReceipt[0].eligible, true, "missing receipt stays in the eligible denominator (raw miss kept)");
  assert.equal(summarizeChunks(noReceipt).uncoveredEligible, 1);
  const noReceiptGate = gateOf(summarizeChunks(noReceipt));
  assert.equal(noReceiptGate.status, "inconclusive", "missing-receipt uncovered keeps the gate inconclusive, never PASS");
});

const auditGateOf = (chunkSummary) => evaluateBudgets(
  { chunkSummary, tabSwitchMs: [10], inputMs: [10] },
  { receiptToVisibleP95Ms: 250, tabSwitchP95Ms: 500, inputFeedbackP95Ms: 100 },
).find((x) => x.name === "receiptToVisibleP95Ms");
// ---- audit follow-ups: panel-drop proof loss, frame retention, legacy guard ----
test("audit F6: deadline miss with zero scans in window is not labeled scanned; proven deadline still FAILs", () => {
  const chunks = analyzeChunks({
    writes: writeAt(OFFSET + 10_000),
    receipts: [receipt(`${TOKEN} `, OFFSET + 10_000, 10_000)],
    visible: { [TOKEN]: 125_000 },
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: EXPOSURE_3,
    panelStates: [panelState(0, "Heavy worker 1"), panelState(60_000, "Heavy worker 2"), panelState(120_000, "Heavy worker 1")],
    workerTitlesByKey: TITLES,
    epochToPerfOffsetMs: OFFSET,
    framesPerfMs: [9_990, 70_000],
  });
  const c = chunks[0];
  assert.equal(c.deadlineMissed, true);
  assert.equal(c.visibilityObservation.scansInExposureWindow, 0);
  assert.equal(c.visibilityObservation.verdict, "observation-inconclusive-no-scan-opportunity", "zero scans must never be labeled scanned");
  const summary = summarizeChunks(chunks);
  assert.equal(summary.visibilityObservation.deadlineMissedScanned, 0);
  assert.equal(summary.visibilityObservation.inconclusiveNoScanOpportunity, 1);
  const gate = evaluateBudgets({ chunkSummary: summary, tabSwitchMs: [10], inputMs: [10] }, { receiptToVisibleP95Ms: 250, tabSwitchP95Ms: 500, inputFeedbackP95Ms: 100 }).find((x) => x.name === "receiptToVisibleP95Ms");
  assert.equal(gate.status, "fail", "panel-timeline-proven deadline miss stays FAIL");
});

test("audit F2: frame retention truncated inside window makes scan count unknown; global expiry of settled stamps does not gate", () => {
  const chunks = analyzeChunks({
    ...shortExposureBase(), visible: { [TOKEN]: 125_000 },
    framesPerfMs: [10_400],
    framesTruncatedBeforePerfMs: 10_050,
  });
  const c = chunks[0];
  assert.equal(c.visibilityObservation.frameRetentionTruncatedInWindow, true, "receipt at 10_000 <= last dropped stamp 10_050");
  assert.equal(c.visibilityObservation.scansInWindowKnown, false, "retained zero does not prove no scan happened");
  assert.equal(c.visibilityObservation.verdict, "observation-inconclusive-no-scan-opportunity");
  const summary = summarizeChunks(chunks);
  assert.equal(summary.visibilityObservation.inconclusiveFrameRetentionTruncated, 1);
  // Settled evidence expiring later is normal bounded retention: a bare
  // global dropped-stamp count with no inconclusive row cannot block PASS.
  const settled = auditGateOf({ eligible: 1, uncoveredEligible: 0, continuousMissed: { count: 0 }, receiptToVisible: { p95: 100 }, clockIntegrity: { unknownClocks: 0, truncatedRows: 0, totalRows: 1, frameStampsDropped: 5000, framesTruncatedBeforePerfMs: 999_999 }, visibilityObservation: { inconclusiveNoScanOpportunity: 0 } });
  assert.equal(settled.status, "pass", "global frame-stamp expiry alone never penalizes settled proof");
});

test("audit F1: panel timeline proof loss (in-page + runner) gates inconclusive in both modes; proven deadline stays FAIL", () => {
  const base = { eligible: 1, uncoveredEligible: 0, continuousMissed: { count: 0 }, receiptToVisible: { p95: 100 }, clockIntegrity: { unknownClocks: 0, truncatedRows: 0, totalRows: 1, panelDroppedInPage: 3, panelDroppedRunner: 2 } };
  const gate = auditGateOf(base);
  assert.equal(gate.status, "inconclusive", "dropped panel proof samples cannot grant PASS");
  assert.ok(gate.integrityIssues.some((i) => /panel/.test(i) && /proof/.test(i)), gate.integrityIssues.join(";"));
  const proven = auditGateOf({ ...base, continuousMissed: { count: 1 } });
  assert.equal(proven.status, "fail", "proven deadline miss stays FAIL even with proof loss present");
});

test("audit F5: strict short-switch reclassification cannot wash out exposure-only miss; baseline guard blocks PASS", () => {
  const TOKEN2 = tokenFor(1, 1, 1);
  const good = { ...writeAt(OFFSET + 1000)[0], token: TOKEN };
  const missed = { ...writeAt(OFFSET + 10_000)[0], seq: 2, token: TOKEN2 };
  const chunks = analyzeChunks({
    writes: [good, missed],
    receipts: [
      receipt(`${TOKEN} `, OFFSET + 2000, 2000),
      { ...receipt(`${TOKEN2} `, OFFSET + 10_050, 10_050), messageId: "m2" },
    ],
    visible: { [TOKEN]: 2050 },
    tokensByWorker: { HVW01: [TOKEN, TOKEN2] },
    panelExposureIntervals: EXPOSURE_3,
    panelStates: [panelState(0, "Heavy worker 1"), panelState(10_100, "Heavy worker 2"), panelState(120_000, "Heavy worker 1")],
    workerTitlesByKey: TITLES,
    epochToPerfOffsetMs: OFFSET,
    framesPerfMs: [0, 2050, 10_020, 10_050, 10_400],
  });
  const byToken = Object.fromEntries(chunks.map((c) => [c.token, c]));
  assert.equal(byToken[TOKEN].observationClass, "continuous");
  assert.equal(byToken[TOKEN2].observationClass, "observation-interrupted", "strict diagnostics reclassify the short switch");
  assert.equal(byToken[TOKEN2].visibilityObservation.verdict, "scanned-and-missed-in-short-exposure", "scan existed: reported, not proof of success");
  assert.equal(byToken[TOKEN2].legacyExposureOnly.eligible, true, "original exposure-only denominator retained per chunk");
  assert.equal(byToken[TOKEN2].legacyExposureOnly.receiptToVisibleMs, null, "never visible: exposure-only uncovered");
  const summary = summarizeChunks(chunks, { exposureOnlyBaseline: true });
  assert.equal(summary.exposureOnlyBaseline.eligible, 2);
  assert.equal(summary.exposureOnlyBaseline.uncoveredEligible, 1);
  assert.equal(summary.eligible, 1, "strict denominator unchanged alongside the guard");
  const gate = auditGateOf(summary);
  assert.equal(gate.status, "inconclusive", "baseline guard: no new PASS path from strict switching");
  assert.ok(gate.integrityIssues.some((i) => /exposure-only/.test(i)), gate.integrityIssues.join(";"));
});

const TS0 = 5_000_000;
test("audit F2: late settlement refreshes provisional visibility verdict on chunk stamps incl counts", () => {
  const acc = createSustainedAccumulator({ startMs: TS0, windowMs: 60_000 });
  acc.recordChunks([{
    token: "HVW01R1C00", providerWriteAtEpochMs: TS0 + 1000, eligible: true, exact: true,
    receiptAtEpochMs: TS0 + 1100, receiptAtPerfMs: 1100, receiptToVisibleMs: null, workerKey: "HVW01",
    exposureIndex: 0, observationClass: "continuous",
    visibilityObservation: { verdict: "scanned-and-missed-continuous", scansInExposureWindow: 3, scansInWindowKnown: true, frameRetentionTruncatedInWindow: false, receiptClockKnown: true },
  }]);
  acc.recordChunks([{
    token: "HVW01R1C01", providerWriteAtEpochMs: TS0 + 2000, eligible: true, exact: true,
    receiptAtEpochMs: TS0 + 2100, receiptAtPerfMs: 2100, receiptToVisibleMs: null, workerKey: "HVW01",
    exposureIndex: 0, observationClass: "continuous",
    visibilityObservation: { verdict: "observation-inconclusive-no-scan-opportunity", scansInExposureWindow: 0, scansInWindowKnown: false, frameRetentionTruncatedInWindow: true, receiptClockKnown: true },
  }]);
  const applied = acc.applyLateVisible([{
    token: "HVW01R1C00", providerWriteAtEpochMs: TS0 + 1000, receiptToVisibleMs: 40, workerKey: "HVW01",
    observationClass: "continuous", receiptAtPerfMs: 1100, visibleAtPerfMs: 1140,
    visibilityObservation: { verdict: "observed-visible", scansInExposureWindow: 0, scansInWindowKnown: false, frameRetentionTruncatedInWindow: true, receiptClockKnown: true },
  }]);
  assert.equal(applied.applied, 1);
  const stamp = [...acc.windows.values()].flatMap((w) => w.chunkStamps).find((c) => c.token === "HVW01R1C00");
  assert.ok(stamp, "accumulator stamp retained for the settled chunk");
  assert.equal(stamp.visibilityVerdict, "observed-visible", "provisional verdict refreshed on settlement");
  assert.equal(stamp.scansInExposureWindow, 0);
  assert.equal(stamp.scansInWindowKnown, false);
  assert.equal(stamp.frameRetentionTruncatedInWindow, true);
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 120_000, completionReason: "duration", actualElapsedMs: 120_000 });
  assert.equal(summary.visibilityObservation.observedVisible, 1, "refreshed verdict replaces provisional scanned-miss");
  assert.equal(summary.visibilityObservation.inconclusiveFrameRetentionTruncated, 1, "only the unresolved truncated row counts inconclusive");
});

test("audit F1/F2 runner seam: panel-dropped counting both modes, frame truncation counted, late verdict refresh", () => {
  const source = readFileSync(join(repositoryRootFromHere(), "scripts/e2e-heavy-session-product.mjs"), "utf8");
  assert.ok(source.includes("drained.panelDroppedTotal"), "sustained drain must count cumulative in-page panel drops");
  assert.ok(source.includes("__HSP_PANEL_DROPPED__"), "standard mode must read the in-page panel drop counter");
  assert.ok(source.includes("panelDroppedInPage"), "both modes must report panel proof loss into clockIntegrity");
  assert.ok(source.includes("frameStampsDropped"), "sustained frame-stamp expiry must be counted, not silent");
  assert.ok(source.includes("framesTruncatedBeforePerfMs"), "analysis must receive the frame retention horizon");
  const lateAt = source.indexOf("Late-visibility settlement");
  const lateSlice = source.slice(lateAt, source.indexOf("applyLateVisible", lateAt));
  assert.ok(lateSlice.includes("visibilityObservationFor"), "late settlement must refresh the provisional verdict via the shared helper");
  assert.ok(lateSlice.includes("visibilityObservation"), "late updates must carry the refreshed verdict to the accumulator");
});

test("runner seam: sustained analysis passes panel identity timeline; recorder sampler carries atBottom follow state", () => {
  const source = readFileSync(join(repositoryRootFromHere(), "scripts/e2e-heavy-session-product.mjs"), "utf8");
  assert.ok(source.includes("panelStates: sustainedState.panelSamples"), "sustained analyzeChunks must receive the panel-state timeline");
  assert.ok(source.includes("workerTitlesByKey"), "identity proof must be bound to the expected worker title");
  assert.ok(source.includes("observationClass"), "late-visibility settlement must classify by observation mode, not assume continuous");
  const recorder = readFileSync(join(repositoryRootFromHere(), "scripts/e2e/heavy-session-product-recorder.mjs"), "utf8");
  assert.ok(recorder.includes("atBottom:"), "panel sampler must record atBottom follow state (existing scroll-owner seam)");
});

// ---- panel scroll seam: panelRoot-scoped follow owner + real tab id ----
// Real DOM: SubagentTranscriptTab renders div.subagent-transcript-scroll
// [data-scroll-owner="follow"] INSIDE the panel; the MAIN transcript uses
// [data-scroll-owner="transcript"] elsewhere. The panel samplers/probe
// must read the panel's own follow scroller (never the main one, never a
// nested ToolRow follow), and record the reliable active tab id.
test("panel seam: probe reads panel-own follow scroller + activeTabId (light DOM fixture)", async () => {
  const { runInNewContext } = await import("node:vm");
  const followEl = { scrollTop: 90, scrollHeight: 100, clientHeight: 10 };
  const panel = {
    querySelector(sel) {
      if (sel.includes('[data-scroll-owner="follow"]')) return followEl;
      if (sel.includes("jump-latest-btn")) return null;
      if (sel.includes("subagent-history-loading")) return null;
      if (sel.includes("subagent-transcript-list")) return null;
      return { textContent: "Heavy worker 1" };
    },
    textContent: "Heavy worker 1 transcript",
  };
  const document = {
    querySelector(sel) {
      if (sel.includes("subagent-transcript-tab")) return panel;
      if (sel.includes("data-work-panel-tab-id")) return { getAttribute: () => "subagent-tab-1" };
      if (sel.includes("work-panel-tab-label")) return { textContent: "Heavy worker 1" };
      return null;
    },
  };
  const probe = runInNewContext(workerPanelProbeExpression(), { document });
  assert.equal(probe.present, true);
  assert.equal(probe.scroll.atBottom, true, "panel-own follow scroller at bottom must be observed, not null");
  assert.equal(probe.activeTabId, "subagent-tab-1", "reliable active work-panel tab id is recorded");
});

test("panel seam: both samplers share the follow-owner selector and record activeTabId; missing scroller stays null (never false-0)", () => {
  for (const [name, script] of [["legacy", recorderScript({ sessionId: "s", tokens: [] })], ["sustained", sustainedRecorderScript({ sessionId: "s", tokens: [] })]]) {
    assert.ok(script.includes('.subagent-transcript-scroll[data-scroll-owner="follow"]'), `${name} sampler must query the panel follow scroller`);
    assert.ok(!script.includes(`pEl.querySelector('[data-scroll-owner="transcript"]')`), `${name} sampler must not query the main-transcript owner inside the panel`);
    assert.ok(script.includes("activeTabId"), `${name} sampler must record the active tab id`);
    assert.ok(script.includes("atBottom: pScroller ?"), `${name} sampler keeps missing-scroller atBottom null (not fabricated)`);
  }
  const probeSrc = workerPanelProbeExpression();
  assert.ok(probeSrc.includes('.subagent-transcript-scroll[data-scroll-owner="follow"]'), "probe shares the same follow-owner selector");
  assert.ok(!probeSrc.includes(`panel.querySelector('[data-scroll-owner="transcript"]')`), "probe must not query the main-transcript owner inside the panel");
});

test("observation class: activeTabId mismatch can never be continuous even when title text matches", () => {
  const base = {
    writes: writeAt(OFFSET + 1000),
    receipts: [receipt(`${TOKEN} `, OFFSET + 2000, 2000)],
    visible: { [TOKEN]: 3000 },
    tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: EXPOSURE_3,
    workerTitlesByKey: TITLES,
    epochToPerfOffsetMs: OFFSET,
  };
  const matched = analyzeChunks({ ...base, panelStates: [{ ...panelState(0, "Heavy worker 1"), activeTabId: "subagent-tab-1" }] });
  assert.equal(matched[0].observationClass, "continuous");
  assert.equal(matched[0].actualPanelId, "subagent-tab-1", "actualPanelId prefers the reliable tab id over label text");
  const mismatched = analyzeChunks({ ...base, panelStates: [{ ...panelState(0, "Heavy worker 1"), activeTabId: "subagent-tab-2" }] });
  assert.notEqual(mismatched[0].observationClass, "continuous", "tab-id mismatch must fail closed");
  assert.equal(mismatched[0].eligible, false);
  assert.equal(mismatched[0].actualPanelId, "subagent-tab-2");
});

// ---- frozen execution identity (stageP): interval identity at open is
// the only historical truth; the current-turn ledger never re-judges old
// chunks, and capacity learning is scoped per root turn + worker.
const FROZEN_INTERVALS = [
  { workerKey: "HVW01", turn: 1, messageId: "hv-task-1", dockRowKey: "delegation:gen1", activeTabId: "tab-A", startEpochMs: OFFSET, endEpochMs: OFFSET + 60_000 },
  { workerKey: "HVW01", turn: 2, messageId: "hv-task-1-3", dockRowKey: "delegation:gen2", activeTabId: "tab-B", startEpochMs: OFFSET + 120_000, endEpochMs: null },
];
test("frozen identity: turn-A write analyzed in turn B still matches A; turn-B write under old same-title tab rejected; gap write unattributed", () => {
  const base = {
    receipts: [], tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: FROZEN_INTERVALS, workerTitlesByKey: TITLES, epochToPerfOffsetMs: OFFSET,
  };
  const a = analyzeChunks({
    ...base, writes: writeAt(OFFSET + 1000), receipts: [receipt(`${TOKEN} `, OFFSET + 2000, 2000)],
    visible: { [TOKEN]: 3000 },
    panelStates: [{ ...panelState(0, "Heavy worker 1"), activeTabId: "tab-A" }],
  })[0];
  assert.equal(a.observationClass, "continuous");
  assert.equal(a.exposureTurn, 1);
  assert.equal(a.exposureMessageId, "hv-task-1");
  assert.equal(a.exposureActiveTabId, "tab-A");
  const bOld = analyzeChunks({
    ...base, writes: writeAt(OFFSET + 121_000), receipts: [receipt(`${TOKEN} `, OFFSET + 122_000, 122_000)],
    visible: { [TOKEN]: 123_000 },
    panelStates: [{ ...panelState(120_000, "Heavy worker 1"), activeTabId: "tab-A" }],
  })[0];
  assert.equal(bOld.observationClass, "identity-unverified", "same-title old-generation tab must not satisfy the frozen turn-2 identity");
  assert.equal(bOld.eligible, false);
  assert.equal(bOld.exposureTurn, 2);
  const gap = analyzeChunks({
    ...base, writes: writeAt(OFFSET + 90_000), receipts: [receipt(`${TOKEN} `, OFFSET + 91_000, 91_000)],
    visible: { [TOKEN]: 92_000 },
    panelStates: [{ ...panelState(0, "Heavy worker 1"), activeTabId: "tab-A" }],
  })[0];
  assert.equal(gap.observationClass, "hidden-or-away", "between-turn writes are never attributed to either generation");
  assert.equal(gap.exposureTurn, null);
});
test("frozen identity: late visibility of a turn-A token after turn B opens stays interrupted, identity frozen to A", () => {
  const c = analyzeChunks({
    writes: writeAt(OFFSET + 59_000), receipts: [receipt(`${TOKEN} `, OFFSET + 59_800, 59_800)],
    visible: { [TOKEN]: 121_000 }, tokensByWorker: { HVW01: [TOKEN] },
    panelExposureIntervals: FROZEN_INTERVALS, workerTitlesByKey: TITLES, epochToPerfOffsetMs: OFFSET,
    panelStates: [
      { ...panelState(0, "Heavy worker 1"), activeTabId: "tab-A" },
      { ...panelState(120_000, "Heavy worker 1"), activeTabId: "tab-B" },
    ],
  })[0];
  assert.equal(c.observationClass, "observation-interrupted", "switch-out within the 250ms deadline interrupts; late visibility never washes to continuous");
  assert.equal(c.eligible, false);
  assert.equal(c.exposureTurn, 1);
  assert.equal(c.exposureActiveTabId, "tab-A");
});
test("assessPanelReady: expected activeTabId binds readiness to one generation; omitted keeps title-only legacy", () => {
  const state = { present: true, header: "Heavy worker 1", loading: false, error: null, hydrationState: "ready", loadedCount: 3, activeTabId: "tab-A" };
  assert.equal(assessPanelReady(state, "Heavy worker 1", "tab-A").ready, true);
  assert.equal(assessPanelReady(state, "Heavy worker 1", "tab-B").ready, false, "old same-title generation must not be ready for the new expected tab");
  assert.equal(assessPanelReady(state, "Heavy worker 1").ready, true, "legacy callers without an expected tab keep title+hydration readiness");
});
test("capacity classifier: one expected refusal per (turn, worker) across 4 turns; duplicate in a turn and non-capacity errors still fail", () => {
  const trigger = (turn) => ({ id: `trig-${turn}`, role: "user", content: [{ type: "text", text: turn === 1 ? "HV-PRODUCT-TRIGGER dispatch 12 heavy workers" : `HV-PRODUCT-TRIGGER-T${turn} dispatch 12 heavy workers` }] });
  const seg = (turn, extraErr = {}) => [trigger(turn), taskErrorRow(11, { id: `cap-t${turn}`, ...extraErr }), taskOkRow(11)];
  const done = { HVW11: true };
  const four = classifyErrorRows({
    messages: [{ id: "seed" }, ...seg(1), ...seg(2), ...seg(3), ...seg(4)],
    seedRowCount: 1, workers: 12, workerDoneMarkers: done,
  });
  assert.equal(four.ok, true, `one capacity refusal per turn (retry DONE) is expected each turn: ${four.unexpected.map((r) => r.reason)}`);
  assert.equal(four.expectedAdmissionRejections.length, 4);
  assert.deepEqual(four.expectedAdmissionRejections.map((r) => r.turn), [1, 2, 3, 4]);
  const dup = classifyErrorRows({
    messages: [{ id: "seed" }, ...seg(1), trigger(2), taskErrorRow(11, { id: "cap-t2a" }), taskErrorRow(11, { id: "cap-t2b" }), taskOkRow(11)],
    seedRowCount: 1, workers: 12, workerDoneMarkers: done,
  });
  assert.equal(dup.ok, false, "second refusal for the same worker in the same turn is unexpected");
  assert.equal(dup.expectedAdmissionRejections.length, 2);
  const nonCap = classifyErrorRows({
    messages: [{ id: "seed" }, ...seg(1), trigger(2), { id: "read-err", role: "tool", toolName: "Read", toolStatus: "error", content: [{ type: "text", text: "Heavy worker 11 boom" }] }, taskOkRow(11)],
    seedRowCount: 1, workers: 12, workerDoneMarkers: done,
  });
  assert.equal(nonCap.ok, false, "non-capacity errors are never exempted by turn scoping");
});
test("runner seam: exposure identity frozen at open; turn boundary closes before ledger clear; no current-map analysis path remains", () => {
  const source = readFileSync(join(repositoryRootFromHere(), "scripts/e2e-heavy-session-product.mjs"), "utf8");
  const turn2At = source.indexOf("if (turn > 1)");
  const clearAt = source.indexOf("successfulOpensByWorker.clear()", turn2At);
  const boundary = source.slice(turn2At, clearAt);
  assert.ok(boundary.includes("closePanelExposure(Date.now())"), "old exposure must close before the turn-scoped ledger clear");
  assert.ok(!source.includes("workerTabIdsByKey"), "analysis must not receive a current-ledger tab map (frozen interval identity only)");
  const lateAt = source.indexOf("Late-visibility settlement");
  const lateSlice = source.slice(lateAt, source.indexOf("applyLateVisible", lateAt));
  assert.ok(!lateSlice.includes("successfulOpensByWorker.get"), "late settlement must use the chunk's frozen interval identity, not the current ledger");
  assert.ok(lateSlice.includes("frozenTabIdOf(interval)"), "late settlement reads the frozen interval tab id via the shared helper");
  assert.ok(source.includes("panelExposureTracker.open(workerKey(index), Date.now(),"), "exposure opens with the execution identity frozen at open success");
  assert.ok(source.includes("frozenTabId = postOpenState?.activeTabId"), "frozen tab id is read from the ready panel probe after open (helper-returned panelState predates the tab element)");
});

// ---- strict capacity contract + frozen-null fail-closed (stageQ audit
// F1/F3): the old classifier accepted any Task error for any worker with
// any later success/DONE; the old tab check treated a null frozen/sample
// tab id as "no constraint". Both must fail closed now.
test("capacity strict: provider boom for a non-plan worker with cross-turn recovery fails", () => {
  const boom = { ...taskErrorRow(3, { id: "boom-t1" }), content: [{ type: "text", text: "provider boom" }] };
  const out = classifyErrorRows({
    messages: [
      { id: "seed" },
      { id: "trig-1", role: "user", content: [{ type: "text", text: "HV-PRODUCT-TRIGGER dispatch 12 heavy workers" }] },
      boom,
      { id: "trig-2", role: "user", content: [{ type: "text", text: "HV-PRODUCT-TRIGGER-T2 dispatch 12 heavy workers" }] },
      taskOkRow(3),
    ],
    seedRowCount: 1, workers: 12, workerDoneMarkers: { HVW03: true },
  });
  assert.equal(out.ok, false, "non-capacity text can never be an expected admission rejection");
});
test("capacity strict: real capacity text for a non-plan worker fails; plan worker without same-turn retry fails; cross-turn retry fails", () => {
  const capText = [{ type: "text", text: "10 delegations are already doing work" }];
  const trig = (t) => ({ id: `trig-${t}`, role: "user", content: [{ type: "text", text: t === 1 ? "HV-PRODUCT-TRIGGER dispatch 12 heavy workers" : `HV-PRODUCT-TRIGGER-T${t} dispatch 12 heavy workers` }] });
  const wrongWorker = classifyErrorRows({
    messages: [{ id: "seed" }, trig(1), { ...taskErrorRow(3, { id: "cap-w3" }), content: capText }, taskOkRow(3)],
    seedRowCount: 1, workers: 12, workerDoneMarkers: { HVW03: true },
  });
  assert.equal(wrongWorker.ok, false, "with cap 10 the only expected refusal is worker 11 (cap+1), never worker 3");
  const planRow = { ...taskErrorRow(11, { id: "cap-w11" }), content: capText };
  const noRetry = classifyErrorRows({
    messages: [{ id: "seed" }, trig(1), planRow],
    seedRowCount: 1, workers: 12, workerDoneMarkers: { HVW11: true },
  });
  assert.equal(noRetry.ok, false, "expected refusal still requires a same-turn successful retry");
  const crossTurn = classifyErrorRows({
    messages: [{ id: "seed" }, trig(1), planRow, trig(2), taskOkRow(11)],
    seedRowCount: 1, workers: 12, workerDoneMarkers: { HVW11: true },
  });
  assert.equal(crossTurn.ok, false, "a retry in a later turn does not recover this turn's refusal");
});
test("capacity strict: workers within capacity never expect a refusal (smoke 2 workers)", () => {
  const out = classifyErrorRows({
    messages: [
      { id: "seed" },
      { ...taskErrorRow(2, { id: "cap-smoke" }), content: [{ type: "text", text: "10 delegations are already doing work" }] },
      taskOkRow(2),
    ],
    seedRowCount: 1, workers: 2, workerDoneMarkers: { HVW02: true },
  });
  assert.equal(out.ok, false, "cap 10 covers 2 workers: no admission refusal is expected");
});
test("frozen-null: interval with frozen identity but null tab, or sample with null tab, is identity-unverified; legacy interval keeps text fallback", () => {
  const base = {
    writes: writeAt(OFFSET + 1000), receipts: [receipt(`${TOKEN} `, OFFSET + 2000, 2000)],
    visible: { [TOKEN]: 3000 }, tokensByWorker: { HVW01: [TOKEN] },
    workerTitlesByKey: TITLES, epochToPerfOffsetMs: OFFSET,
  };
  const nullFrozen = analyzeChunks({
    ...base,
    panelExposureIntervals: [{ workerKey: "HVW01", turn: 1, messageId: "hv-task-1", dockRowKey: "delegation:g1", activeTabId: null, startEpochMs: OFFSET, endEpochMs: null }],
    panelStates: [{ ...panelState(0, "Heavy worker 1"), activeTabId: "tab-A" }],
  })[0];
  assert.equal(nullFrozen.observationClass, "identity-unverified", "frozen identity with null tab id must fail closed, not fall back to title");
  const nullSample = analyzeChunks({
    ...base,
    panelExposureIntervals: [{ workerKey: "HVW01", turn: 1, messageId: "hv-task-1", dockRowKey: "delegation:g1", activeTabId: "tab-A", startEpochMs: OFFSET, endEpochMs: null }],
    panelStates: [{ ...panelState(0, "Heavy worker 1"), activeTabId: null }],
  })[0];
  assert.equal(nullSample.observationClass, "identity-unverified", "frozen tab id against a null sample tab id must fail closed");
  const legacy = analyzeChunks({
    ...base,
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: OFFSET, endEpochMs: null }],
    panelStates: [{ ...panelState(0, "Heavy worker 1"), activeTabId: null }],
  })[0];
  assert.equal(legacy.observationClass, "continuous", "genuinely legacy intervals (no frozen identity) keep the text fallback");
});
test("assessWorkerPanelState/assessPanelReady: explicit null expected tab fails closed; omitted stays legacy", async () => {
  const { assessWorkerPanelState } = await import("./heavy-session-product-recorder.mjs");
  const base = { present: true, header: "Heavy worker 1", ancestry: null, tabLabel: "Heavy worker 1", activeTabId: "tab-A", loading: false, jumpPresent: false, jumpRect: null };
  assert.equal(assessWorkerPanelState(base, "Heavy worker 1", null).alreadyActive, false, "explicit null expected id means frozen-path caller expected an id and got none: never title-confirmed");
  assert.equal(assessWorkerPanelState(base, "Heavy worker 1").alreadyActive, true, "omitted argument keeps the legacy title-only convention");
  assert.equal(assessPanelReady({ present: true, header: "Heavy worker 1", loading: false, error: null, hydrationState: "ready", loadedCount: 3, activeTabId: "tab-A" }, "Heavy worker 1", null).ready, false, "explicit null expected tab is not ready");
});
test("runner seam: post-open tab probe null throws before exposure; late settlement shares the frozen-tab helper", () => {
  const source = readFileSync(join(repositoryRootFromHere(), "scripts/e2e-heavy-session-product.mjs"), "utf8");
  assert.ok(source.includes("open-tab-id-unverified"), "a successful open whose panel reports no tab id must throw, never freeze a null identity");
  const lateAt = source.indexOf("Late-visibility settlement");
  const lateSlice = source.slice(lateAt, source.indexOf("applyLateVisible", lateAt));
  assert.ok(lateSlice.includes("frozenTabIdOf"), "late settlement must classify through the same frozen-tab helper as analyzeChunks");
  assert.ok(!lateSlice.includes("tabMismatchAt"), "late settlement must not keep its own duplicate tab-mismatch branch");
});

test("runner seam: INCONCLUSIVE normal-return runs save failure artifacts like FAIL (existing path, no new system)", () => {
  const source = readFileSync(join(repositoryRootFromHere(), "scripts/e2e-heavy-session-product.mjs"), "utf8");
  assert.ok(source.includes('result.status === "FAIL" || result.status === "INCONCLUSIVE"'), "normal-return INCONCLUSIVE must capture screenshot/DOM via the existing saveFailureArtifacts path");
  assert.ok(source.includes("rotatorRef?.pendingEntries()"), "final pending outputs read the live rotator ledger after the sweep, not a stale mirror");
});

test("runner seam: seed preamble rebuild uses the slash /rebuild helper, never the long invoke or the absent toolbar", () => {
  const root = repositoryRootFromHere();
  const source = readFileSync(join(root, "scripts/e2e-heavy-session-product.mjs"), "utf8");
  const operations = readFileSync(join(root, "scripts/e2e/heavy-session-product-operations.mjs"), "utf8");
  assert.ok(!source.includes("agentRebuildContext"), "the preamble must not await the admission invoke whose CDP budget truncates a long rebuild");
  assert.ok(!source.includes("closeContextInspector"), "the preamble must not couple to the context toolbar, deliberately absent before the first prompt");
  assert.ok(source.includes("runSeedContextRebuild("), "the preamble delegates to the shared seed-rebuild helper");
  assert.ok(operations.includes("export async function runSeedContextRebuild"), "the helper is exported from the operations module");
  assert.ok(operations.includes('runSlashCommand("rebuild")'), "the seed trigger is the documented public slash path");
  assert.ok(source.includes("240_000"), "the preamble 240s checkpoint bound is unchanged");
});

test("runner seam: seed bulk is import-scoped and released before later phases", () => {
  const root = repositoryRootFromHere();
  const source = readFileSync(join(root, "scripts/e2e-heavy-session-product.mjs"), "utf8");
  const releaseAt = source.indexOf("seed = null; // release the full seed rows");
  assert.ok(releaseAt > 0, "the seed reference is dropped after import");
  assert.ok(source.indexOf("seedSession({") > 0 && source.indexOf("seedSession({") < releaseAt, "release happens after the persisted import");
  assert.ok(releaseAt < source.indexOf("openHistoricalTabs(driver, seedHistoricalTargets)"), "release precedes historical-tab opening");
  assert.ok(releaseAt < source.indexOf("runSeedContextRebuild({"), "release precedes the rebuild preamble");
  assert.ok(source.includes("seedRowCount: seedMeasured.rows"), "operations receive the seed row count, never raw rows");
  assert.ok(!source.includes("seedRows: seed.rows"), "raw seed rows are never passed downstream");
  assert.ok(source.includes("withSeedHomeEnv(paths.homeDir"), "seed import runs inside the exact-restore HOME/USERPROFILE helper (behavior proven in the operations suite)");
  assert.ok(!source.includes("prevUserProfile"), "no undeclared-variable env restore remains in the runner");
});

test("runner seam: convergence polls the bounded summary; golden content is one bounded paged visit before operations", () => {
  const root = repositoryRootFromHere();
  const source = readFileSync(join(root, "scripts/e2e-heavy-session-product.mjs"), "utf8");
  assert.ok(source.includes("awaitSettledSessionSummary"), "stability polling uses the bounded summary helper");
  assert.ok(!source.includes("settledSessionDetail("), "the old repeated full-detail polling is gone");
  assert.ok(source.includes("sessionEvidenceReader(dataDir, sessionId)"), "stability is proven by a streamed fingerprint over the isolated workspace's persisted files, not count/tail alone");
  assert.ok(source.includes("settledSessionSummary(driver, sessionId, paths.dataDir)"), "the runner supplies only the synthetic workspace data dir (never user state)");
  const settleAt = source.indexOf("await settledSessionSummary(driver, sessionId, paths.dataDir)");
  const goldenAt = source.indexOf("await readGoldenPaged(driver, sessionId, goldenAggregator");
  const opsAt = source.indexOf("runOperations({");
  assert.ok(settleAt > 0 && goldenAt > settleAt, "the bounded complete-content visit happens only after bounded convergence");
  assert.ok(goldenAt > 0 && goldenAt < opsAt, "golden proof completes before the operations phase");
  assert.ok(!source.includes("readGoldenSessionDetail"), "the old whole-array golden read is gone (no full-array retention to release)");
  assert.ok(!source.includes("driver.sessionDetail(sessionId)"), "no unbounded session detail read remains in the runner");
  assert.ok(source.includes("sessionEvidenceReader(dataDir, id)"), "golden proof still reads real persisted content (not count-only): paged visit with streamed-evidence witness");
});

test("runner failure path: early try failure preserves primary error, partial tab-timing evidence, budgets, artifacts and exit 1 (real CLI copy, no Electron)", async () => {
  // Real-behavior regression for the runFull catch scope bug: the copied
  // runner throws a sentinel inside try (requireRunnableTree, before any
  // Electron launch) and the catch must summarize the retained tab-timing
  // samples (declared at runFull scope), keep the primary error/budgets/
  // FAIL status, write both result artifacts, and exit 1. On the old code
  // the catch itself threw ReferenceError (tabTimingSamples scoped to the
  // try block), masking the sentinel and dropping every artifact.
  const { spawnSync } = await import("node:child_process");
  const { cpSync, existsSync: exists, mkdirSync, mkdtempSync: mkd, readFileSync: read, rmSync: rm, writeFileSync: write } = await import("node:fs");
  const { tmpdir: osTmpdir } = await import("node:os");
  const root = repositoryRootFromHere();
  const work = mkd(join(process.env.PI_SCRATCH_DIR || osTmpdir(), "heavy-product-catch-scope-"));
  try {
    const copyRoot = join(work, "tree");
    cpSync(join(root, "scripts/e2e"), join(copyRoot, "scripts/e2e"), { recursive: true });
    cpSync(join(root, "scripts/e2e-heavy-session-product.mjs"), join(copyRoot, "scripts/e2e-heavy-session-product.mjs"));
    // host.mjs (in the runner import graph) reaches the shared ndjson dist
    // one level above scripts/e2e; mirror that single leaf into the copy.
    mkdirSync(join(copyRoot, "packages/shared/dist"), { recursive: true });
    cpSync(join(root, "packages/shared/dist/ndjson.js"), join(copyRoot, "packages/shared/dist/ndjson.js"));
    const harnessPath = join(copyRoot, "scripts/e2e/taskflow-harness.mjs");
    const harness = read(harnessPath, "utf8");
    const needle = "export function requireRunnableTree(root = repositoryRoot()) {";
    assert.equal(harness.split(needle).length - 1, 1, "copy patch anchor must be unique");
    write(harnessPath, harness.replace(needle, `${needle} throw new Error("sentinel-early-failure-for-catch-test");`));
    const proc = spawnSync(process.execPath, [join(copyRoot, "scripts/e2e-heavy-session-product.mjs"), "--go", "--mode", "smoke"], {
      cwd: copyRoot,
      encoding: "utf8",
      timeout: 60_000,
      env: { ...process.env, PI_SCRATCH_DIR: join(work, "scratch") },
    });
    const out = `${proc.stdout ?? ""}\n${proc.stderr ?? ""}`;
    assert.equal(proc.error, undefined, out.slice(-2000));
    assert.equal(proc.status, 1, out.slice(-2000));
    assert.doesNotMatch(out, /tabTimingSamples is not defined/);
    assert.doesNotMatch(out, /ReferenceError/);
    const line = (proc.stdout ?? "").split(/\r?\n/).find((e) => e.startsWith("RESULT "));
    assert.ok(line, `expected emitted RESULT line\n${out.slice(-2000)}`);
    const payload = JSON.parse(line.slice("RESULT ".length));
    assert.equal(payload.status, "FAIL");
    assert.match(payload.failure ?? "", /sentinel-early-failure-for-catch-test/);
    assert.deepEqual(payload.budgets, DEFAULT_BUDGETS);
    assert.deepEqual(payload.performance.clickDiagnosticRecords, []);
    assert.equal(payload.performance.panelSamples.count, 0);
    assert.equal(payload.performance.tabSwitchTiming.sampleCount, 0);
    assert.equal(payload.performance.tabSwitchTiming.retainedDroppedCount, 0);
    for (const name of ["result.json", "failure-result.json"]) {
      const savedPath = join(payload.artifactsDir, name);
      assert.ok(exists(savedPath), `expected ${name} retained on the failure path`);
      const saved = JSON.parse(read(savedPath, "utf8"));
      assert.equal(saved.status, "FAIL");
      assert.match(saved.failure ?? "", /sentinel-early-failure-for-catch-test/);
      assert.equal(saved.performance.tabSwitchTiming.sampleCount, 0);
    }
  } finally {
    rm(work, { recursive: true, force: true });
  }
});
