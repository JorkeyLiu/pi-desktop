#!/usr/bin/env node
// Deterministic unit tests for the sustained (P1.5, test-only) profile of
// the heavy-session product harness: config guards, repeated-turn model
// identities, payload padding, marker eligibility across turn-scoped token
// sets, bounded per-window telemetry, exposure rotation, the paced turn
// loop, final-stop decision, and source-drift diffs. No Electron, no HTTP
// server is launched except the loopback fixture trim check.
// Run: node --test scripts/e2e/heavy-session-product-sustained.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";

import { WORKER_AGENT, resolveProductConfig, validateProductConfig } from "./heavy-session-product-config.mjs";
import {
  ROOT_PERSONA,
  WORKER_PERSONA,
  briefFor,
  createHeavyProductModelFixture,
  createHeavyProductScript,
  doneMarker,
  expectedRootFinalText,
  expectedWorkerTokens,
  paddedChunk,
  tokenFor,
  triggerTurnOf,
} from "./heavy-session-product-model.mjs";
import { analyzeChunks, assessWorkerSegmentReadiness } from "./heavy-session-product-recorder.mjs";
import {
  THREE_PHASE_PROFILE,
  assessWaitTurn,
  assessWorkerCoverage,
  planThreePhaseProfile,
  buildPollSnapshot,
  findNewAssistantErrorRow,
  isAssistantErrorRow,
  clickedSurfaceKind,
  summarizeTabProbeTimings,
  standardTabProbeRecord,
  terminalTurnError,
  createExposureRotator,
  createSustainedAccumulator,
  decideFinalStop,
  diffHashMaps,
  diffSnapshots,
  nativeByteStats,
  planSustainedTurns,
  runSustainedLoop,
  summarizeSustainedRun,
  summarizeWindows,
  windowIndexFor,
  sawTurnStarted,
} from "./heavy-session-product-sustained.mjs";

const T0 = 1_700_000_000_000;

// ---------------------------------------------------------------- config
test("sustained preset: initial-heavy defaults within caps", () => {
  const c = resolveProductConfig(["--mode", "sustained"]);
  assert.equal(c.sustained, true);
  assert.equal(c.seedRows, 20_001);
  assert.equal(c.seedTargetBytes, 300_000_000);
  assert.equal(c.dispatches, 166);
  assert.equal(c.workers, 12);
  assert.equal(c.cachedTabs, 12);
  assert.equal(c.sustainedMs, 600_000);
  assert.ok(c.timeoutMs > c.sustainedMs);
});

test("sustained validation: timeout must exceed sustainedMs; caps enforced", () => {
  assert.throws(
    () => resolveProductConfig(["--mode", "sustained", "--sustained-ms", "60000", "--timeout-ms", "60000"]),
    /must exceed/,
  );
  assert.throws(() => resolveProductConfig(["--mode", "sustained", "--workers", "13"]), /capped at 12/);
  assert.throws(() => resolveProductConfig(["--mode", "sustained", "--cached-tabs", "13"]), /capped at 12/);
  assert.throws(() => resolveProductConfig(["--mode", "sustained", "--sustained-ms", "5000"]), /out of range/);
  assert.throws(() => resolveProductConfig(["--mode", "sustained", "--poll-ms", "100"]), /out of range/);
});

test("legacy presets stay inert for sustained fields", () => {
  const c = resolveProductConfig(["--mode", "smoke"]);
  assert.equal(c.sustained, false);
  assert.equal(c.sustainedMs, 0);
  assert.equal(c.chunkPadChars, 0);
  // Old-shaped configs without sustained fields still validate.
  validateProductConfig({ ...c, sustained: undefined, sustainedMs: undefined, windowMs: undefined, pollMs: undefined });
});

// ------------------------------------------------------- turn identities
test("triggerTurnOf parses bare and -T<n> triggers, null otherwise", () => {
  assert.equal(triggerTurnOf("HV-PRODUCT-TRIGGER dispatch 2 heavy workers"), 1);
  assert.equal(triggerTurnOf("HV-PRODUCT-TRIGGER-T2 dispatch 2 heavy workers"), 2);
  assert.equal(triggerTurnOf("HV-PRODUCT-TRIGGER-T12 dispatch"), 12);
  assert.equal(triggerTurnOf("unrelated text"), null);
});

test("tokenFor: turn-1 tokens unchanged, turn>1 tokens distinct", () => {
  assert.equal(tokenFor(1, 1, 0), "HVW01R1C00");
  assert.equal(tokenFor(1, 1, 0, 1), "HVW01R1C00");
  assert.equal(tokenFor(1, 1, 0, 2), "HVW01T2R1C00");
  assert.equal(tokenFor(12, 3, 5, 2), "HVW12T2R3C05");
  const c = resolveProductConfig(["--mode", "smoke"]);
  assert.deepEqual(expectedWorkerTokens(c, 1, 1), expectedWorkerTokens(c, 1));
  assert.ok(expectedWorkerTokens(c, 1, 2).every((t) => t.includes("T2R")));
  assert.ok(expectedRootFinalText(c, new Set([1, 2])).trimEnd().endsWith("HVW01-DONE,HVW02-DONE"));
  assert.ok(expectedRootFinalText(c, new Set([1, 2]), 2).trimEnd().endsWith("turn=2"));
  assert.ok(briefFor(1, 2).endsWith("sustained turn 2"));
  assert.ok(!briefFor(1).includes("sustained turn"));
});

test("paddedChunk keeps the unique token first (freshness marker retained)", () => {
  assert.equal(paddedChunk("HVW01R1C00", 0), "HVW01R1C00 ");
  const padded = paddedChunk("HVW01R1C00", 100);
  assert.ok(padded.startsWith("HVW01R1C00 "));
  assert.equal(padded.length, "HVW01R1C00".length + 1 + 100 + 1);
  assert.equal(paddedChunk("HVW01R1C00", -5), "HVW01R1C00 ");
});

// ------------------------------------------------------------- decideRoot
const startedText = (i) =>
  `Delegation del-hv-${i} started: the Heavy Worker subagent is working in the background (Heavy worker ${i}).`;
const reportText = (i) => `## Heavy Worker (del-hv-${i}) — completed\n${doneMarker(i)} HV-FIXTURE-NOTE-91c4 rounds=2`;
function taskCall(i, id, task) {
  return {
    role: "assistant", content: "",
    tool_calls: [{ id, function: { name: "Task", arguments: JSON.stringify({ agent: WORKER_AGENT.id, description: `Heavy worker ${i}`, task }) } }],
  };
}
const toolResult = (id, content) => ({ role: "tool", tool_call_id: id, content });

test("decideRoot: turn-2 trigger re-dispatches despite turn-1 DONE reports", () => {
  const config = resolveProductConfig(["--mode", "smoke", "--workers", "1"]);
  const decide = createHeavyProductScript(config).decide;
  const root = (messages) => ({ model: "taskflow-fixture", messages, tools: [] });
  const messages = [
    { role: "system", content: `persona ${ROOT_PERSONA}` },
    { role: "user", content: "HV-PRODUCT-TRIGGER dispatch 1 heavy workers" },
    taskCall(1, "hv-task-1", briefFor(1)),
    toolResult("hv-task-1", `${startedText(1)}\n\n${reportText(1)}`),
    { role: "assistant", content: expectedRootFinalText(config, new Set([1])) },
    { role: "user", content: "HV-PRODUCT-TRIGGER-T2 dispatch 1 heavy workers" },
  ];
  const action = decide(root(messages));
  assert.equal(action.calls?.length, 1);
  assert.equal(action.calls[0].name, "Task");
  assert.notEqual(action.calls[0].id, "hv-task-1", "reused call id must be freshened");
  assert.equal(action.calls[0].args?.task, briefFor(1, 2));

  // Complete turn 2: root final carries the turn suffix.
  messages.push(taskCall(1, action.calls[0].id, action.calls[0].args.task));
  messages.push(toolResult(action.calls[0].id, `${startedText(1)}\n\n${reportText(1)}`));
  const final = decide(root(messages));
  assert.ok(final.textChunks?.join("").includes("turn=2"), JSON.stringify(final));
});

test("decideWorker: turn-2 brief yields turn-2 tokens; pad keeps token first", () => {
  const config = { ...resolveProductConfig(["--mode", "smoke", "--workers", "1"]), chunkPadChars: 7 };
  const decide = createHeavyProductScript(config).decide;
  const worker = (messages) => ({ model: "taskflow-fixture", messages, tools: [] });
  const action = decide(worker([
    { role: "system", content: `persona ${WORKER_PERSONA}` },
    { role: "user", content: briefFor(1, 2) },
  ]));
  assert.ok(action.textChunks[0].startsWith("HVW01T2R1C00 "), action.textChunks[0]);
  assert.ok(action.textChunks[0].length > "HVW01T2R1C00 ".length + 7 - 1);
});

// ------------------------------------------- marker eligibility (recorder)
test("analyzeChunks: turn-2 token eligible only inside its exposure interval", () => {
  const token = "HVW01T2R1C00";
  const writes = [{ kind: "chunk", token, workerKey: "HVW01", requestIndex: 5, seq: 1, at: T0 + 1000, bytes: 20 }];
  const receipts = [{
    role: "assistant", parentToolCallId: "hv-task-1", messageId: "m1", type: "message_update",
    deltaText: `${token} `, content: token, contentLength: token.length + 1,
    receivedAtEpochMs: T0 + 1100, receivedAtPerfMs: 1100, envelopeTs: T0 + 1050, announceOrder: 1,
  }];
  const visible = { [token]: 1200 };
  const exposed = analyzeChunks({
    writes, receipts, visible,
    tokensByWorker: { HVW01: [token] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: T0, endEpochMs: T0 + 5000 }],
    epochToPerfOffsetMs: 0,
  });
  assert.equal(exposed[0].eligible, true);
  assert.equal(exposed[0].exact, true);
  const hidden = analyzeChunks({
    writes, receipts, visible,
    tokensByWorker: { HVW01: [token] },
    panelExposureIntervals: [],
    epochToPerfOffsetMs: 0,
  });
  assert.equal(hidden[0].eligible, false, "no exposure interval -> not eligible (never inferred)");
});

// ------------------------------------------------------- bounded telemetry
test("windowIndexFor boundaries", () => {
  assert.equal(windowIndexFor(T0, T0, 60_000), 0);
  assert.equal(windowIndexFor(T0 + 59_999, T0, 60_000), 0);
  assert.equal(windowIndexFor(T0 + 60_000, T0, 60_000), 1);
  assert.equal(windowIndexFor(T0 - 1, T0, 60_000), null);
  assert.equal(windowIndexFor(T0, T0, 0), null);
});

test("accumulator: windows summarize counts, uncovered and distributions", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 60_000 });
  acc.recordWrites([
    { at: T0 + 1, bytes: 10, kind: "chunk" },
    { at: T0 + 2, bytes: 5, kind: "other" },
  ]);
  acc.recordChunks([
    { providerWriteAtEpochMs: T0 + 1, eligible: true, exact: true, receiptAtEpochMs: T0 + 3, receiptToVisibleMs: 40, workerKey: "HVW01" },
    { providerWriteAtEpochMs: T0 + 4, eligible: true, exact: false, receiptAtEpochMs: null, receiptToVisibleMs: null, workerKey: "HVW02" },
  ]);
  acc.recordInput(T0 + 10, 25, true);
  acc.recordInput(T0 + 11, null, false);
  acc.recordTabSwitch(T0 + 12, 300, true);
  acc.recordFrames(T0 + 13, [16, 17], 1);
  const [win] = summarizeWindows(acc);
  assert.equal(win.writes, 2);
  assert.equal(win.writeBytes, 15);
  assert.equal(win.chunkWrites, 1);
  assert.equal(win.eligibleChunks, 2);
  assert.equal(win.observedVisible, 1);
  assert.equal(win.uncoveredEligible, 1);
  assert.equal(win.exactChunks, 1);
  assert.equal(win.missingChunks, 1);
  assert.equal(win.inputErrors, 1);
  assert.equal(win.longtasks, 1);
  assert.deepEqual(win.workersWithEligibleObserved, ["HVW01"]);
});

test("accumulator: snapshots bounded with drop counting", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 1000, maxSnapshots: 3 });
  for (let i = 0; i < 5; i += 1) acc.recordSnapshot({ atMs: T0 + i });
  assert.equal(acc.snapshots.length, 3);
  assert.equal(acc.droppedSnapshots, 2);
  assert.equal(acc.snapshots[0].atMs, T0 + 2);
});

test("summarizeSustainedRun fails closed when a writes window lacks a Host snapshot", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 60_000 });
  acc.recordWrites([{ at: T0 + 1000, bytes: 10, kind: "chunk" }]);
  const snap = buildPollSnapshot({ atMs: T0 + 61_000, turn: 1, host: { messageCount: 20001, nativeTranscriptBytes: 1000 }, fixtureStats: { writes: 0, bytes: 0, requests: 0 }, probe: null });
  acc.recordSnapshot(snap);
  const summary = summarizeSustainedRun({ acc, baseline: snap, terminal: snap });
  assert.equal(summary.coverage.complete, false);
  assert.deepEqual(summary.snapshots.windowsMissingHostSummary, [0]);
  assert.match(summary.taskCardFreshness, /NOT MEASURED/);
  assert.match(summary.receiptBacklogScope, /NOT a Host\/queue\/store depth/);
  assert.equal(summary.actualGrowth.hostMessageCount, 0);
});

test("diffSnapshots nulls missing sides; nativeByteStats uses stat sizes only", () => {
  const before = buildPollSnapshot({ atMs: T0, host: { messageCount: 20001, nativeTranscriptBytes: 1000, nativeLayoutBytes: 50 }, fixtureStats: { writes: 10, bytes: 100, requests: 2 } });
  const after = buildPollSnapshot({ atMs: T0 + 60_000, host: null, fixtureStats: { writes: 25, bytes: 400, requests: 3 } });
  const diff = diffSnapshots(before, after);
  assert.equal(diff.hostMessageCount, null);
  assert.equal(diff.fixtureWrites, 15);
  assert.equal(diff.fixtureWriteBytes, 300);
  const sizes = { "/data/sessions/s1.jsonl": 1234, "/data/sessions/s1.jsonl.layout": 56 };
  const stats = nativeByteStats("/data", "s1", (p) => {
    if (!(p in sizes)) throw new Error("missing");
    return { size: sizes[p] };
  });
  // Compatibility: the two pre-v2 fields keep their exact meanings; the
  // v2 additions are null/empty here (no snapshots companion, no packs,
  // and the synthetic owner scan finds no child_ref lines on disk).
  assert.equal(stats.nativeTranscriptBytes, 1234);
  assert.equal(stats.nativeLayoutBytes, 56);
  assert.equal(stats.nativeSnapshotsBytes, null);
  assert.equal(stats.nativeChildPackBytes, 0);
  assert.equal(stats.nativeStaleChildPackBytes, 0);
  assert.equal(stats.nativePersistedBytes, 1234);
  assert.equal(stats.nativePersistedKnownBytes, 1234);
  assert.deepEqual(stats.referencedChildPackGens, []);
  assert.deepEqual(stats.staleChildPackGens, []);
  assert.deepEqual(stats.missingChildPackGens, []);
  const missing = nativeByteStats("/data", "nope", () => { throw new Error("x"); });
  assert.equal(missing.nativeTranscriptBytes, null);
  assert.equal(missing.nativeLayoutBytes, null);
  assert.equal(missing.nativeSnapshotsBytes, null);
  assert.equal(missing.nativeChildPackBytes, null);
  assert.equal(missing.nativePersistedBytes, null);
  assert.equal(missing.nativePersistedKnownBytes, null);
});

// ------------------------------------------------------------ turn pacing
test("planSustainedTurns: duration and cap gates", () => {
  const plan = planSustainedTurns({ startMs: T0, sustainedMs: 10_000, maxTurns: 0 });
  assert.equal(plan.shouldStartTurn(T0, 0), true);
  assert.equal(plan.shouldStartTurn(T0 + 9_999, 5), true);
  assert.equal(plan.shouldStartTurn(T0 + 10_000, 5), false);
  const capped = planSustainedTurns({ startMs: T0, sustainedMs: 10_000, maxTurns: 2 });
  assert.equal(capped.shouldStartTurn(T0 + 1, 2), false);
  assert.equal(capped.shouldStartTurn(T0 + 1, 1), true);
});

test("runSustainedLoop polls while streaming and stops at duration/cap", async () => {
  let nowMs = T0;
  const polls = [];
  const result = await runSustainedLoop({
    startMs: T0, sustainedMs: 5000, maxTurns: 0, pollMs: 1000,
    now: () => nowMs,
    sleep: async (ms) => { nowMs += ms; },
    sendTurn: async () => {},
    waitTurn: async () => { nowMs += 2500; },
    onPoll: async ({ turn, phase }) => { polls.push(`${turn}:${phase}`); },
  });
  assert.ok(result.completedTurns >= 1);
  assert.ok(polls.some((p) => p.endsWith(":turn-end")));
  assert.ok(result.elapsedMs >= 5000 || result.completedTurns >= 2);
});

test("runSustainedLoop aborts with the turn error tagged by turn number", async () => {
  let nowMs = T0;
  await assert.rejects(
    runSustainedLoop({
      startMs: T0, sustainedMs: 60_000, maxTurns: 0, pollMs: 100,
      now: () => nowMs,
      sleep: async (ms) => { nowMs += ms; },
      sendTurn: async (turn) => { if (turn === 2) throw new Error("boom turn 2"); },
      waitTurn: async () => { nowMs += 1000; },
    }),
    (error) => error.message === "boom turn 2" && error.sustainedTurn === 2,
  );
});

// ---------------------------------------------- terminal-error fail-fast
const errRow = (id, content = "CONTEXT_TOO_LARGE: context window exceeded") => ({ id, role: "assistant", status: "error", content });
const okRow = (id) => ({ id, role: "assistant", status: "complete", content: "done" });
const toolErrRow = (id) => ({ id, role: "tool", toolName: "Task", toolStatus: "error", content: "capacity" });

test("terminal detection: CONTEXT_TOO_LARGE assistant error without fixture final fails fast", () => {
  const baseline = new Set(["m1", "m2"]);
  const tail = [okRow("m1"), okRow("m2"), errRow("m3")];
  const row = findNewAssistantErrorRow(tail, { baselineIds: baseline, baselineCount: 2 });
  assert.equal(row.id, "m3");
  assert.equal(row.code, "CONTEXT_TOO_LARGE");
  const a = assessWaitTurn({
    rootFinal: false,
    status: { isRunning: false, currentTurnId: "turn-3", executingDelegationIds: [] },
    newErrorRow: row, sawRunning: true,
  });
  assert.equal(a.kind, "terminal-error");
  const err = terminalTurnError(3, a);
  assert.equal(err.code, "SUSTAINED_ROOT_TERMINAL_ERROR");
  assert.equal(err.turn, 3);
  assert.equal(err.terminalError.code, "CONTEXT_TOO_LARGE");
  assert.equal(err.terminalError.rowId, "m3");
  assert.match(err.message, /root terminal error before root final/);
});

test("terminal detection: genuine active/inflight and pre-start idle are never aborted", () => {
  const row = errRow("m9");
  // Still running (workers in flight): pending, not terminal.
  assert.equal(assessWaitTurn({ rootFinal: false, status: { isRunning: true, executingDelegationIds: ["d1"] }, newErrorRow: row, sawRunning: true }).kind, "pending");
  // Idle but delegations still executing: pending.
  assert.equal(assessWaitTurn({ rootFinal: false, status: { isRunning: false, executingDelegationIds: ["d1"] }, newErrorRow: row, sawRunning: true }).kind, "pending");
  // Idle before this turn was ever observed running (between-turns gap): pending.
  assert.equal(assessWaitTurn({ rootFinal: false, status: { isRunning: false, executingDelegationIds: [] }, newErrorRow: row, sawRunning: false }).kind, "pending");
  // Idle alone without a new error row: pending (never a false abort).
  assert.equal(assessWaitTurn({ rootFinal: false, status: { isRunning: false, executingDelegationIds: [] }, newErrorRow: null, sawRunning: true }).kind, "pending");
  // Status unavailable: pending.
  assert.equal(assessWaitTurn({ rootFinal: false, status: null, sawRunning: true }).kind, "pending");
});

test("terminal detection: root-final success wins; tool/seed error rows never count", () => {
  const row = errRow("m9");
  assert.equal(
    assessWaitTurn({ rootFinal: true, status: { isRunning: false, executingDelegationIds: [] }, newErrorRow: row, sawRunning: true }).kind,
    "root-final",
  );
  // Expected Task capacity rejections are tool rows: ignored by construction.
  assert.equal(isAssistantErrorRow(toolErrRow("t1")), false);
  assert.equal(findNewAssistantErrorRow([toolErrRow("t1")], { baselineIds: new Set(), baselineCount: 0 }), null);
  // A pre-existing (baseline) assistant error row is not new this turn.
  assert.equal(findNewAssistantErrorRow([errRow("m0"), okRow("m9")], { baselineIds: new Set(["m0"]), baselineCount: 1 }), null);
  // isError/is_error variants count as assistant error rows.
  assert.equal(isAssistantErrorRow({ role: "assistant", isError: true }), true);
  assert.equal(isAssistantErrorRow({ role: "assistant", is_error: true }), true);
});

test("runSustainedLoop surfaces terminalTurnError promptly with completed turns preserved", async () => {
  let nowMs = T0;
  const termErr = terminalTurnError(2, {
    kind: "terminal-error",
    errorRow: { id: "m3", index: 2, code: "CONTEXT_TOO_LARGE", snippet: "x" },
    currentTurnId: "turn-2",
  });
  await assert.rejects(
    runSustainedLoop({
      startMs: T0, sustainedMs: 600_000, maxTurns: 0, pollMs: 100,
      now: () => nowMs,
      sleep: async (ms) => { nowMs += ms; },
      sendTurn: async () => {},
      waitTurn: async (turn) => { if (turn === 2) throw termErr; nowMs += 1000; },
    }),
    (error) => error === termErr && error.sustainedTurn === 2 && error.sustainedTurnReports.length === 1 && error.sustainedTurnReports[0].turn === 1,
  );
});
test("adapter contract: enveloped agentGetStatus unwraps to flat status the fail-fast reads", async () => {
  // Faithful public shape: sidecar agent.getStatus returns
  // {status: AgentStatus} (sidecar.ts) and the preload bridge data is
  // that object. The driver seam must hand observers the flat status;
  // feeding the raw envelope to assessWaitTurn must never be required.
  // Walk the real driver (only the renderer evaluate boundary is mocked):
  // agentStatus must hand the flat status to the heavy consumers.
  const { createDesktopDriver } = await import("./taskflow-harness.mjs");
  const envelopes = [
    { status: { sessionId: "s1", isRunning: true, currentTurnId: "t3", executingDelegationIds: ["d1"] } },
    { status: { sessionId: "s1", isRunning: false, currentTurnId: "t3", executingDelegationIds: [] } },
  ];
  let poll = 0;
  const driver = await createDesktopDriver({
    tree: {},
    paths: {},
    evaluateImpl: async () => envelopes[Math.min(poll++, envelopes.length - 1)],
  });
  const running = await driver.agentStatus("s1");
  assert.equal(running.isRunning, true);
  assert.equal(running.currentTurnId, "t3");
  assert.deepEqual(running.executingDelegationIds, ["d1"]);
  // Idle + new error row through the adapter output: terminal-error.
  const idle = await driver.agentStatus("s1");
  const row = findNewAssistantErrorRow([errRow("m3")], { baselineIds: new Set(), baselineCount: 0 });
  assert.equal(assessWaitTurn({ rootFinal: false, status: idle, newErrorRow: row, sawRunning: running.isRunning === true }).kind, "terminal-error");
  // Explicit nullable: a failed invoke is caught to null by consumers.
  const failingDriver = await createDesktopDriver({
    tree: {},
    paths: {},
    evaluateImpl: async () => { throw new Error("invoke failed"); },
  });
  assert.equal(await failingDriver.agentStatusOrNull("s1"), null);
  // Fast admission error: turn started and ended between polls, so
  // isRunning was never observed; a changed currentTurnId vs the
  // pre-prompt baseline proves the turn started.
  assert.equal(sawTurnStarted(idle, "t2"), true);
  assert.equal(sawTurnStarted(idle, "t3"), false);
  assert.equal(sawTurnStarted({ isRunning: true, currentTurnId: "t3" }, "t3"), true);
  assert.equal(sawTurnStarted(null, "t2"), false);
  assert.equal(assessWaitTurn({ rootFinal: false, status: idle, newErrorRow: row, sawRunning: false, turnStarted: sawTurnStarted(idle, "t2") }).kind, "terminal-error");
  assert.equal(assessWaitTurn({ rootFinal: false, status: idle, newErrorRow: row, sawRunning: false, turnStarted: sawTurnStarted(idle, "t3") }).kind, "pending");
  assert.equal(sawTurnStarted(idle, null), true);
});

test("tab probe phases: bounded per-phase stats and max-sample diagnostic retained", () => {
  const sum = summarizeTabProbeTimings([
    { atMs: 1000, workerIndex: 1, totalMs: 21_947, resolveMs: 44, phases: { expandMs: null, stableWaitMs: 19_000, pointerMs: 12, panelWaitMs: 2_900 }, phaseMeta: { surface: "dock-row-open:Heavy worker 1", rect: { x: 100, y: 200, w: 300, h: 40 }, hitOk: true, dockPresent: true } },
    { atMs: 2000, workerIndex: 2, totalMs: 120, resolveMs: 5, phases: { expandMs: 40, stableWaitMs: 30, pointerMs: 8, panelWaitMs: 25 }, phaseMeta: { surface: "task-card-open:Heavy worker 2", rect: { x: 10, y: 20, w: 30, h: 40 }, hitOk: true, dockPresent: false } },
  ]);
  assert.equal(sum.phases.stableWait.count, 2);
  assert.equal(sum.phases.stableWait.max, 19_000);
  assert.equal(sum.phases.expand.count, 1);
  assert.equal(sum.phases.pointer.count, 2);
  assert.equal(sum.phases.panelWait.count, 2);
  assert.equal(sum.maxSample.totalMs, 21_947);
  assert.equal(sum.maxSample.phases.stableWaitMs, 19_000);
  assert.deepEqual(sum.maxSample.rect, { x: 100, y: 200, w: 300, h: 40 });
  assert.equal(sum.maxSample.surface, "dock-row-open:Heavy worker 1");
  assert.equal(sum.maxSample.workerIndex, 1);
  assert.match(sum.unmeasured, /NOT MEASURED/);
  // Legacy samples without phases still summarize (empty phase stats).
  const legacy = summarizeTabProbeTimings([{ atMs: 1, workerIndex: 1, totalMs: 50, resolveMs: 5 }]);
  assert.equal(legacy.phases.stableWait.count, 0);
  assert.equal(legacy.maxSample.totalMs, 50);
});

test("tab probe timings: retained targets carry the actual segment identity/outcome/disabled per worker", () => {
  const sum = summarizeTabProbeTimings([
    { atMs: 1000, workerIndex: 11, totalMs: 240, resolveMs: 12, phases: {}, phaseMeta: { surface: "task-card-open:Heavy worker 11", identity: { messageId: "hv-task-11-2" }, outcome: "completed", disabled: false, dockPresent: false } },
    { atMs: 2000, workerIndex: 12, totalMs: 300, resolveMs: 9, phases: {}, phaseMeta: { surface: "dock-row-open:Heavy worker 12", identity: { messageId: null }, outcome: null, disabled: false, dockPresent: true } },
  ]);
  assert.deepEqual(sum.targets[0], { atMs: 1000, workerIndex: 11, surface: "task-card-open:Heavy worker 11", messageId: "hv-task-11-2", outcome: "completed", disabled: false, dockPresent: false, clickedSurface: "task-card" });
  assert.equal(sum.targets[1].messageId, null);
  assert.equal(sum.maxSample.identity.messageId, null);
  assert.equal(sum.maxSample.outcome, null);
  assert.equal(sum.maxSample.disabled, false);
});

test("tab probe timings: clicked surface is derived from the actual stable press, never inferred from dockPresent (mixed/unknown/conflict)", () => {
  // dockPresent is the resolve-time tri-state only: a task-card click with
  // dockPresent=false does NOT mean "no Dock", and a dock-row click is not
  // proven by dockPresent=true. Kinds come from surface+identity at the
  // verified press; conflicting or missing facts stay unknown.
  assert.equal(clickedSurfaceKind({ surface: "task-card-open:W11", identity: { taskCard: true, dockRowPresent: false }, dockPresent: false }), "task-card");
  assert.equal(clickedSurfaceKind({ surface: "dock-row-open:W12", identity: { dockRowMain: true, dockRowKey: "delegation:w12" }, dockPresent: true }), "dock-row");
  assert.equal(clickedSurfaceKind({ surface: "task-card-open:W11", dockPresent: true }), "task-card", "dockPresent=true never overrides the clicked card");
  assert.equal(clickedSurfaceKind({ surface: "dock-row-open:W12", dockPresent: false }), "dock-row", "dockPresent=false never reads as no-dock-click");
  assert.equal(clickedSurfaceKind({ identity: { taskCard: true } }), "task-card", "identity alone (legacy sample without surface) still classifies");
  assert.equal(clickedSurfaceKind({ surface: "dock-row-open:W12", identity: { taskCard: true } }), "unknown", "surface/identity conflict is unknown, never guessed");
  assert.equal(clickedSurfaceKind({ identity: { taskCard: true, dockRowMain: true } }), "unknown", "both-surface identity is unknown");
  assert.equal(clickedSurfaceKind({}), "unknown");
  assert.equal(clickedSurfaceKind(null), "unknown");
  assert.equal(clickedSurfaceKind(undefined), "unknown");
  const sum = summarizeTabProbeTimings([
    { atMs: 1000, workerIndex: 1, totalMs: 900, phaseMeta: { surface: "dock-row-open:W1", identity: { dockRowMain: true }, dockPresent: true } },
    { atMs: 2000, workerIndex: 2, totalMs: 200, phaseMeta: { surface: "task-card-open:W2", identity: { taskCard: true, dockRowPresent: false }, dockPresent: false } },
    { atMs: 3000, workerIndex: 3, totalMs: 150, phaseMeta: { dockPresent: null } },
    { atMs: 4000, workerIndex: 4, totalMs: 100, phaseMeta: { surface: "task-card-open:W4", identity: { dockRowMain: true }, dockPresent: true } },
  ]);
  assert.deepEqual(
    { dockRow: sum.clickedSurfaces.dockRow, taskCard: sum.clickedSurfaces.taskCard, unknown: sum.clickedSurfaces.unknown, mixed: sum.clickedSurfaces.mixed, total: sum.clickedSurfaces.total },
    { dockRow: 1, taskCard: 1, unknown: 2, mixed: true, total: 4 },
    "run clicked both surfaces (mixed) plus unknown/conflict samples, counted separately",
  );
  assert.deepEqual(sum.dockPresentCounts, { answeredPresent: 2, answeredAbsent: 1, unknown: 1 }, "dockPresent tri-state counted on its own axis, never merged into clicked surfaces");
  assert.equal(sum.maxSample.clickedSurface, "dock-row");
  assert.deepEqual(sum.targets.map((t) => t.clickedSurface), ["dock-row", "task-card", "unknown", "unknown"]);
  const empty = summarizeTabProbeTimings([]);
  assert.deepEqual(
    { dockRow: empty.clickedSurfaces.dockRow, taskCard: empty.clickedSurfaces.taskCard, unknown: empty.clickedSurfaces.unknown, mixed: empty.clickedSurfaces.mixed, total: empty.clickedSurfaces.total },
    { dockRow: 0, taskCard: 0, unknown: 0, mixed: false, total: 0 },
  );
});

test("tab probe timings: bounded summary, capped tail, unmeasured sub-times stated", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 60_000 });
  acc.recordTabSwitch(T0 + 1000, 20_751, true);
  acc.recordTabProbe(T0 + 1000, { atMs: T0 + 1000, workerIndex: 2, totalMs: 20_751, resolveMs: 310, dockPresent: true });
  acc.recordTabProbe(T0 + 2000, { atMs: T0 + 2000, workerIndex: 3, totalMs: 180, resolveMs: 12, dockPresent: true });
  const [win] = summarizeWindows(acc);
  assert.equal(win.tabSwitch.p95, 20_751);
  assert.equal(win.tabProbeTimings.count, 2);
  assert.equal(win.tabProbeTimings.total.count, 2);
  assert.equal(win.tabProbeTimings.resolve.count, 2);
  assert.equal(win.tabProbeTimings.tail[0].remainderMs, 20_441);
  assert.match(win.tabProbeTimings.unmeasured, /NOT MEASURED/);
  const sum = summarizeTabProbeTimings([]);
  assert.equal(sum.count, 0);
  assert.equal(sum.total.count, 0);
});

test("tab probe serialization: standard record carries the exact sustained payload semantics (finite 3, null phases preserved)", () => {
  // The exact payload shape openWorkerTab builds (runner lines ~942-970):
  // totalMs is the unchanged tabSwitchMs metric; phases include the
  // settle/stable pair the bounded summary alone would drop.
  const probe = (atMs, workerIndex, totalMs) => ({
    atMs, workerIndex, totalMs, resolveMs: 4, dockPresent: true,
    phases: { expandMs: 10, stableWaitMs: 20, settleWaitMs: 12, stableMs: 8, pointerMs: 3, panelWaitMs: 30, panelReadyMs: 33 },
    panelReady: true,
    phaseMeta: { surface: "dock-row-open", identity: { messageId: `hv-task-${workerIndex}` }, outcome: "completed" },
    error: null,
  });
  const first = probe(T0 + 1000, 1, 858);
  first.phases.expandMs = null; // missing phase stays null, never 0
  const probes = [first, probe(T0 + 2000, 2, 120), probe(T0 + 3000, 1, 110)];
  const record = standardTabProbeRecord(probes, "actual-session-1");
  assert.equal(record.sessionId, "actual-session-1");
  assert.equal(record.count, 3);
  assert.equal(record.tabProbes.length, 3);
  assert.deepEqual(record.tabProbes, probes);
  assert.equal(record.tabProbes[0].phases.expandMs, null);
  assert.equal(record.tabProbes[0].phases.settleWaitMs, 12);
  assert.equal(record.tabProbes[0].phases.stableMs, 8);
  assert.equal(record.tabProbes[0].totalMs, 858);
  assert.equal(record.tabProbeTimings.count, 3);
  assert.equal(record.tabProbeTimings.total.p95, 858);
  assert.match(record.tabProbeTimings.unmeasured, /NOT MEASURED/);
  // Same payload through the sustained accumulator summarizes identically.
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 60_000 });
  for (const p of probes) acc.recordTabProbe(p.atMs, p);
  const [win] = summarizeWindows(acc);
  assert.deepEqual(win.tabProbeTimings, record.tabProbeTimings);
  assert.equal(standardTabProbeRecord([], null).count, 0);
  assert.equal(standardTabProbeRecord([], null).sessionId, null);
});

// --------------------------------------------------------- exposure rotate
test("rotator round-robins all workers and advances past failures", async () => {
  const events = [];
  const rotator = createExposureRotator({
    workerCount: 3,
    openWorkerTab: async (i) => { if (i === 2) throw new Error("tab stuck"); return 100 + i; },
    probeInput: async () => 42,
    inputEveryRotations: 2,
    onEvent: (e) => events.push(e),
  });
  const seen = [];
  for (let k = 0; k < 4; k += 1) seen.push(await rotator.next(T0 + k));
  assert.deepEqual(seen.map((s) => s.workerIndex), [1, 2, 3, 1]);
  assert.match(seen[1].tabError, /tab stuck/);
  assert.equal(seen[1].inputMs, 42, "input probe on every 2nd rotation");
  assert.equal(seen[0].inputMs, null);
  assert.equal(events.filter((e) => e.type === "tab").length, 4);
});

test("rotator drain awaits the in-flight rotation and preserves its error text", async () => {
  const events = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const rotator = createExposureRotator({
    workerCount: 12,
    openWorkerTab: async (i) => { await gate; if (i === 2) throw new Error("panel-ready-timeout: Heavy worker 2"); return 123; },
    onEvent: (e) => events.push(e),
  });
  const inFlight = rotator.next(T0);
  assert.ok(rotator.pending(), "next() must expose its in-flight promise");
  let drained = false;
  const draining = rotator.drain().then((r) => { drained = true; return r; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(drained, false, "drain must wait for the in-flight rotation");
  release();
  const result = await draining;
  await inFlight;
  assert.equal(result.workerIndex, 1);
  assert.equal(result.tabMs, 123);
  assert.equal(rotator.pending(), null);
  assert.equal(await rotator.drain(), null, "idle drain is a no-op null");
  const failResult = await rotator.next(T0);
  assert.equal(failResult.workerIndex, 2);
  assert.match(failResult.tabError, /panel-ready-timeout/);
  assert.match(events.at(-1).error, /panel-ready-timeout/);
});

// ---- readiness vs interaction timing: pending successful segment ----
// A worker whose successful execution segment has not been dispatched yet
// is pending: not a tab switch (no 0ms success, no 30s burn), not skipped
// coverage. The rotator records the pending identity/reason/first attempt,
// rotates on to other ready workers, and fairly revisits later.
test("rotator pending: not-ready worker is counted, skipped this round, revisited later", async () => {
  const events = [];
  const opened = [];
  let worker2Ready = false;
  let readinessClockMs = 0;
  const rotator = createExposureRotator({
    workerCount: 3,
    readiness: async (index) => {
      readinessClockMs += 30_000; // simulated readiness wait; must never enter tabMs
      if (index === 2 && !worker2Ready) return { ready: false, reason: "admission-rejected-failed-segment-only", segment: { messageId: "hv-task-2", outcome: "failed", disabled: true } };
      return { ready: true, segment: { messageId: `hv-task-${index}-2`, outcome: "running", disabled: false } };
    },
    openWorkerTab: async (i) => { opened.push(i); return 50; },
    onEvent: (e) => events.push(e),
  });
  const first = await rotator.next(T0);
  assert.equal(first.workerIndex, 1);
  const second = await rotator.next(T0 + 1000);
  assert.equal(second.workerIndex, 3, "pending worker2 must not block rotation to worker3");
  assert.deepEqual(opened, [1, 3], "helper open must not be called for the pending worker");
  assert.equal(events.filter((e) => e.type === "pending").length, 1);
  const pendingEvent = events.find((e) => e.type === "pending");
  assert.equal(pendingEvent.workerIndex, 2);
  assert.equal(pendingEvent.reason, "admission-rejected-failed-segment-only");
  assert.equal(pendingEvent.firstAttemptAtMs, T0 + 1000);
  const pendingNow = rotator.pendingEntries();
  assert.equal(pendingNow.length, 1);
  assert.equal(pendingNow[0].workerIndex, 2);
  assert.equal(pendingNow[0].firstAttemptAtMs, T0 + 1000);
  assert.equal(pendingNow[0].attempts, 1);
  const tabEvents = events.filter((e) => e.type === "tab");
  assert.deepEqual(tabEvents.map((e) => e.ms), [50, 50], "readiness clock must not pollute interaction timing");
  assert.equal(first.tabMs, 50);
  assert.ok(readinessClockMs > 0, "readiness was probed (clock existed to pollute, and did not)");
  worker2Ready = true;
  const third = await rotator.next(T0 + 2000);
  assert.equal(third.workerIndex, 1);
  const fourth = await rotator.next(T0 + 3000);
  assert.equal(fourth.workerIndex, 2, "fair revisit opens worker2 after its segment appears");
  assert.equal(fourth.tabMs, 50);
  assert.equal(rotator.pendingEntries().length, 0, "successful open clears the pending entry");
  const coverage = rotator.coverageSnapshot();
  assert.equal(coverage.complete, true);
  assert.deepEqual(coverage.openedWorkers, [1, 2, 3]);
  assert.deepEqual(coverage.missingWorkers, []);
});

test("rotator pending: never-ready worker stays pending and coverage fails closed; no ready worker opens nothing", async () => {
  const events = [];
  const rotator = createExposureRotator({
    workerCount: 2,
    readiness: async (index) => index === 2
      ? { ready: false, reason: "no-successful-segment-yet" }
      : { ready: true, segment: { messageId: "hv-task-1-2", outcome: "completed" } },
    openWorkerTab: async () => 40,
    onEvent: (e) => events.push(e),
  });
  for (let k = 0; k < 4; k += 1) await rotator.next(T0 + k * 1000);
  const pendingNow = rotator.pendingEntries();
  assert.equal(pendingNow.length, 1);
  assert.equal(pendingNow[0].workerIndex, 2);
  assert.equal(pendingNow[0].firstAttemptAtMs, T0 + 1000, "first attempt time is retained across revisits");
  assert.ok(pendingNow[0].attempts >= 1);
  const coverage = rotator.coverageSnapshot();
  assert.equal(coverage.complete, false, "worker1-only evidence must never pass all-worker coverage");
  assert.deepEqual(coverage.missingWorkers, [2]);
  assert.deepEqual(coverage.openedWorkers, [1]);

  const noneReady = createExposureRotator({
    workerCount: 2,
    readiness: async () => ({ ready: false, reason: "no-successful-segment-yet" }),
    openWorkerTab: async () => { throw new Error("must not open while nothing is ready"); },
    onEvent: (e) => events.push(e),
  });
  const none = await noneReady.next(T0);
  assert.equal(none.workerIndex, null);
  assert.equal(none.tabMs, null);
  assert.equal(noneReady.coverageSnapshot().complete, false);
  assert.equal(noneReady.pendingEntries().length, 2);
});

test("assessWorkerSegmentReadiness: latest openable successful segment wins; failed same-title segment is never ready", () => {
  const title = "Heavy worker 11";
  const failedOnly = assessWorkerSegmentReadiness({
    dockRows: [{ text: "Heavy worker 11 failed", dockRowKey: "call:hv-task11", disabled: true }],
    taskRows: [{ text: "Heavy worker 11", messageId: "hv-task11", outcome: "failed", disabled: true }],
  }, title);
  assert.equal(failedOnly.ready, false);
  assert.equal(failedOnly.reason, "admission-rejected-failed-segment-only");
  assert.equal(failedOnly.failedSegmentPresent, true, "the expected rejection segment remains visible, never counted as ready");

  const retried = assessWorkerSegmentReadiness({
    dockRows: [],
    taskRows: [
      { text: "Heavy worker 11", messageId: "hv-task11", outcome: "failed", disabled: true },
      { text: "Heavy worker 11", messageId: "hv-task11-2", outcome: "running", disabled: false },
    ],
  }, title);
  assert.equal(retried.ready, true);
  assert.equal(retried.segment.messageId, "hv-task11-2", "identity-bound to the retry segment, not the failed first segment");
  assert.equal(retried.failedSegmentPresent, true);

  const none = assessWorkerSegmentReadiness({ dockRows: [], taskRows: [] }, title);
  assert.equal(none.ready, false);
  assert.equal(none.reason, "no-successful-segment-yet");

  const spawning = assessWorkerSegmentReadiness({
    dockRows: [{ text: "Heavy worker 11 spawning", dockRowKey: "call:hv-task11-2", disabled: false }],
    taskRows: [],
  }, title);
  assert.equal(spawning.ready, false, "a call row without a delegation handle is not a dispatched segment yet");

  const delegated = assessWorkerSegmentReadiness({
    dockRows: [{ text: "Heavy worker 11 running", dockRowKey: "delegation:del-11-2", disabled: false }],
    taskRows: [],
  }, title);
  assert.equal(delegated.ready, true);
  assert.equal(delegated.segment.dockRowKey, "delegation:del-11-2");
  assert.equal(delegated.segment.dockDelegationId, "del-11-2");

  const prefixHazard = assessWorkerSegmentReadiness({
    dockRows: [],
    taskRows: [{ text: "Heavy worker 12 running", messageId: "hv-task12", outcome: "running", disabled: false }],
  }, "Heavy worker 1");
  assert.equal(prefixHazard.ready, false, "title boundary: worker 12 must never satisfy worker 1");
});

test("assessWorkerCoverage: every worker needs a successful (non-failed, enabled) opened segment", () => {
  const opened = new Map([
    [1, { workerIndex: 1, messageId: "m1", outcome: "completed", disabled: false }],
    [2, { workerIndex: 2, messageId: "m2-failed", outcome: "failed", disabled: true }],
  ]);
  const partial = assessWorkerCoverage(opened, 3);
  assert.equal(partial.complete, false);
  assert.deepEqual(partial.openedWorkers, [1]);
  assert.deepEqual(partial.missingWorkers, [2, 3]);
  assert.deepEqual(partial.rejectedWorkers, [2]);
  const full = assessWorkerCoverage([
    { workerIndex: 1, dockRowKey: "delegation:d1", outcome: null, disabled: false },
    { workerIndex: 2, messageId: "m2", outcome: "running", disabled: false },
    { workerIndex: 3, messageId: "m3", panelReady: true },
  ], 3);
  assert.equal(full.complete, true);
  assert.deepEqual(full.missingWorkers, []);
});

// ------------------------------------------------------------ stop + drift
test("decideFinalStop only exercises a stop when a turn is in flight and probe present", () => {
  assert.equal(decideFinalStop({ turnInFlight: false, stopProbePresent: true }).exercised, false);
  assert.equal(decideFinalStop({ turnInFlight: true, stopProbePresent: false }).exercised, false);
  assert.equal(decideFinalStop({ turnInFlight: true, stopProbePresent: true }).exercised, true);
});

test("diffHashMaps reports changed, added, and removed keys", () => {
  const before = { a: { sha256: "1" }, b: { sha256: "2" }, c: { sha256: "3" } };
  const after = { a: { sha256: "1" }, b: { sha256: "9" }, d: { sha256: "4" } };
  assert.deepEqual(diffHashMaps(before, after), ["b", "c", "d"]);
  assert.deepEqual(diffHashMaps(before, before), []);
});

// ------------------------------------------------- fixture trim + counters
test("sustained fixture: counters stay exact under retention trim; drain is seq-ordered", async () => {
  const config = resolveProductConfig(["--mode", "sustained", "--seed-rows", "401", "--seed-target-bytes", "440000", "--dispatches", "4", "--cached-tabs", "2", "--workers", "1", "--sustained-ms", "30000", "--max-turns", "1", "--chunk-interval-ms", "0"]);
  const fixture = createHeavyProductModelFixture(config);
  await fixture.listen();
  try {
    const url = fixture.baseUrl;
    // Drive 130 worker requests through the real HTTP seam (retention cap 128).
    const body = JSON.stringify({
      model: "taskflow-fixture",
      messages: [
        { role: "system", content: `persona ${WORKER_PERSONA}` },
        { role: "user", content: briefFor(1, 2) },
      ],
      tools: [{ type: "function", function: { name: "Read" } }],
      stream: true,
    });
    const total = 130;
    for (let i = 0; i < total; i += 1) {
      const res = await fetch(`${url}/chat/completions`, {
        method: "POST", headers: { "content-type": "application/json" }, body,
      });
      await res.text();
      assert.equal(res.status, 200);
    }
    assert.equal(fixture.totalRequests(), total);
    assert.equal(fixture.counters.requests, total);
    assert.ok(fixture.requests.length <= 128, "requests retained window bounded");
    assert.ok(fixture.requests.every((r) => Array.isArray(r.messages) && r.messages.length === 0 && Array.isArray(r.tools) && r.tools.length === 0), "sustained retained records must be stripped of payloads");
    assert.equal(typeof fixture.counters.droppedRequests, "number");
    assert.ok(fixture.requests.every((r) => typeof r.persona === "string" || r.persona === null), "stripped records carry precomputed persona");
    assert.equal(fixture.retainedRequestsSince(0).length, fixture.requests.length);
    const drained = fixture.drainWrites();
    assert.equal(drained.tripwire, null);
    assert.ok(drained.writes.length > 0);
    const seqs = drained.writes.map((w) => w.seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b), "drain returns seq order");
    assert.equal(fixture.stats().requests, total);
    assert.ok(fixture.stats().writes >= drained.writes.length);
    // Second drain returns nothing new (cursor advanced).
    assert.equal(fixture.drainWrites().writes.length, 0);
  } finally {
    await fixture.close();
  }
});

// ------------------------------------------------------- F1-F8 audit gates
import {
  MIN_SAMPLES_PER_SAMPLE_WINDOW,
  MAX_SAMPLES_PER_WINDOW,
  performanceVerdictOf,
  runVerdictOf,
  scopedWorkerTexts,
  sustainedExitCodeFor,
  sustainedRunOutcome,
} from "./heavy-session-product-sustained.mjs";

test("F1 verdicts: performance failure/inconclusive never yields top-level PASS in sustained", () => {
  assert.equal(performanceVerdictOf([{ status: "pass" }]), "PASS");
  assert.equal(performanceVerdictOf([{ status: "fail" }]), "FAIL");
  assert.equal(performanceVerdictOf([{ status: "inconclusive" }]), "INCONCLUSIVE");
  assert.equal(runVerdictOf({ correctnessOk: true, performanceVerdict: "FAIL", sustained: true }), "FAIL");
  assert.equal(runVerdictOf({ correctnessOk: true, performanceVerdict: "INCONCLUSIVE", sustained: true }), "INCONCLUSIVE");
  assert.equal(runVerdictOf({ correctnessOk: true, performanceVerdict: "PASS", sustained: true }), "PASS");
  // Legacy keeps historical behavior: measurement mode may PASS with bad budgets.
  assert.equal(runVerdictOf({ correctnessOk: true, performanceVerdict: "FAIL", sustained: false }), "PASS");
  assert.equal(runVerdictOf({ correctnessOk: false, performanceVerdict: "PASS", sustained: true }), "FAIL");
  assert.equal(sustainedExitCodeFor({ correctnessOk: true, performanceVerdict: "PASS" }), 0);
  assert.equal(sustainedExitCodeFor({ correctnessOk: true, performanceVerdict: "INCONCLUSIVE" }), 2);
  assert.equal(sustainedExitCodeFor({ correctnessOk: false, performanceVerdict: "PASS" }), 1);
});

test("F1 wiring precedence: sustainedRunOutcome (actual runner wiring) FAILs on performance FAIL", () => {
  const pass = [{ name: "a", status: "pass" }];
  const fail = [{ name: "a", status: "pass" }, { name: "b", status: "fail" }];
  const inconclusive = [{ name: "a", status: "inconclusive" }];
  // The reported discrepancy: correctness PASS + performance FAIL + complete coverage -> FAIL/2.
  assert.deepEqual(
    sustainedRunOutcome({ correctnessOk: true, budgetChecks: fail, coverageComplete: true }),
    { performanceVerdict: "FAIL", status: "FAIL", exitCode: 2 },
  );
  // Genuinely inconclusive fields stay distinct (not FAIL).
  assert.deepEqual(
    sustainedRunOutcome({ correctnessOk: true, budgetChecks: inconclusive, coverageComplete: true }),
    { performanceVerdict: "INCONCLUSIVE", status: "INCONCLUSIVE", exitCode: 2 },
  );
  assert.deepEqual(
    sustainedRunOutcome({ correctnessOk: true, budgetChecks: pass, coverageComplete: false }),
    { performanceVerdict: "PASS", status: "INCONCLUSIVE", exitCode: 2 },
  );
  assert.deepEqual(
    sustainedRunOutcome({ correctnessOk: true, budgetChecks: pass, coverageComplete: true }),
    { performanceVerdict: "PASS", status: "PASS", exitCode: 0 },
  );
  assert.deepEqual(
    sustainedRunOutcome({ correctnessOk: false, budgetChecks: pass, coverageComplete: true }),
    { performanceVerdict: "PASS", status: "FAIL", exitCode: 1 },
  );
});

test("F2 sample coverage: planned middle/end windows need eligible+observed, host coverage separate", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 10_000 });
  // Writes in all 3 planned windows; Host snapshot only in window 0.
  for (const off of [100, 11_000, 21_000]) acc.recordWrites([{ at: T0 + off, bytes: 1, kind: "chunk" }]);
  acc.recordSnapshot(buildPollSnapshot({ atMs: T0 + 200, host: { messageCount: 1, nativeTranscriptBytes: 1 }, fixtureStats: { writes: 1, bytes: 1, requests: 1 } }));
  // Observed samples only in beginning window.
  acc.recordChunks([{ providerWriteAtEpochMs: T0 + 100, eligible: true, exact: true, receiptAtEpochMs: T0 + 101, receiptToVisibleMs: 5, workerKey: "HVW01" }]);
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 30_000, completionReason: "duration", actualElapsedMs: 30_000 });
  assert.deepEqual(summary.plannedWindowIndices, [0, 1, 2]);
  assert.equal(summary.coverage.hostPoll.complete, false);
  assert.deepEqual(summary.coverage.hostPoll.windowsMissingHostSummary, [1, 2]);
  assert.equal(summary.coverage.samples.complete, false);
  assert.equal(summary.sampleWindowChecks.find((c) => c.role === "middle").meaningful, false);
  assert.equal(summary.sampleWindowChecks.find((c) => c.role === "end").meaningful, false);
  assert.equal(summary.coverage.duration.complete, true);
  assert.equal(summary.coverage.complete, false);
  assert.ok(MIN_SAMPLES_PER_SAMPLE_WINDOW >= 1);
});

test("F2 duration: max-turns cutoff is duration-incomplete even if samples complete", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 10_000 });
  for (const w of [0, 1, 2]) {
    acc.recordWrites([{ at: T0 + w * 10_000 + 100, bytes: 1, kind: "chunk" }]);
    acc.recordChunks([{ providerWriteAtEpochMs: T0 + w * 10_000 + 100, eligible: true, exact: true, receiptAtEpochMs: T0 + w * 10_000 + 101, receiptToVisibleMs: 5, workerKey: "HVW01" }]);
    acc.recordSnapshot(buildPollSnapshot({ atMs: T0 + w * 10_000 + 200, host: { messageCount: 1, nativeTranscriptBytes: 1 }, fixtureStats: { writes: 1, bytes: 1, requests: 1 } }));
  }
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 30_000, completionReason: "max-turns", actualElapsedMs: 5_000 });
  assert.equal(summary.coverage.samples.complete, true);
  assert.equal(summary.coverage.hostPoll.complete, true);
  assert.equal(summary.coverage.duration.complete, false);
  assert.equal(summary.duration.maxTurnsCutoff, true);
  assert.equal(summary.coverage.complete, false);
});
test("F2 duration: max-turns stop after planned elapsed still completes duration (reason only describes the stop)", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 10_000 });
  for (const w of [0, 1, 2]) {
    acc.recordWrites([{ at: T0 + w * 10_000 + 100, bytes: 1, kind: "chunk" }]);
    acc.recordChunks([{ providerWriteAtEpochMs: T0 + w * 10_000 + 100, eligible: true, exact: true, receiptAtEpochMs: T0 + w * 10_000 + 101, receiptToVisibleMs: 5, workerKey: "HVW01" }]);
    acc.recordSnapshot(buildPollSnapshot({ atMs: T0 + w * 10_000 + 200, host: { messageCount: 1, nativeTranscriptBytes: 1 }, fixtureStats: { writes: 1, bytes: 1, requests: 1 } }));
  }
  // StageK shape: turn overran planned (248s > 120s) and stopped on
  // max-turns — elapsed >= planned, so duration is complete; the
  // max-turns reason is descriptive only and must not zero it.
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 30_000, completionReason: "max-turns", actualElapsedMs: 248_427 });
  assert.equal(summary.coverage.duration.complete, true);
  assert.equal(summary.duration.durationComplete, true);
  assert.equal(summary.duration.maxTurnsCutoff, true);
  assert.equal(summary.duration.completionReason, "max-turns");
  assert.equal(summary.coverage.complete, true);
});

test("F2 poll errors break hostPoll coverage; heap trend surfaced or labelled unsupported", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 10_000 });
  acc.recordWrites([{ at: T0 + 100, bytes: 1, kind: "chunk" }]);
  acc.recordChunks([{ providerWriteAtEpochMs: T0 + 100, eligible: true, exact: true, receiptAtEpochMs: T0 + 101, receiptToVisibleMs: 5, workerKey: "HVW01" }]);
  acc.recordSnapshot(buildPollSnapshot({ atMs: T0 + 200, host: null, hostError: new Error("host down"), fixtureStats: null, probe: { heapUsedBytes: 12345 } }));
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 10_000, completionReason: "duration", actualElapsedMs: 10_000 });
  assert.equal(summary.coverage.hostPoll.complete, false);
  assert.equal(summary.snapshots.pollErrorSnapshots, 1);
  assert.equal(summary.heapTrend.supported, true);
  assert.equal(summary.heapTrend.lastBytes, 12345);
  const acc2 = createSustainedAccumulator({ startMs: T0, windowMs: 10_000 });
  acc2.recordSnapshot(buildPollSnapshot({ atMs: T0 + 1, probe: { heapUsedBytes: null } }));
  assert.match(summarizeSustainedRun({ acc: acc2 }).heapTrend.note, /NOT MEASURED/);
});

test("F3 window sample arrays are count-capped with drop counters", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 60_000 });
  for (let i = 0; i < MAX_SAMPLES_PER_WINDOW + 5; i += 1) acc.recordFrames(T0 + 1, [16], 0);
  const [win] = summarizeWindows(acc);
  assert.equal(win.frameGaps.count, MAX_SAMPLES_PER_WINDOW);
  assert.equal(win.droppedSamples.frameGapMs, 5);
});

test("F5 loop error preserves completed turn reports", async () => {
  let nowMs = T0;
  const error = await runSustainedLoop({
    startMs: T0, sustainedMs: 60_000, maxTurns: 0, pollMs: 100,
    now: () => nowMs,
    sleep: async (ms) => { nowMs += ms; },
    sendTurn: async (turn) => { if (turn === 2) throw new Error("boom"); },
    waitTurn: async () => { nowMs += 1000; },
  }).catch((e) => e);
  assert.equal(error.sustainedTurn, 2);
  assert.equal(error.sustainedTurnReports.length, 1);
  assert.equal(error.sustainedTurnReports[0].turn, 1);
});

test("F6 scopedWorkerTexts uses structured fields only, not free text", () => {
  const messages = [
    { role: "assistant", agentName: "Heavy worker 1", parentToolCallId: "hv-task-1", content: "HVW01T2R1C00 token" },
    { role: "assistant", content: "HVW02T2R1C00 but no structured identity" },
    { role: "tool", toolCall: { arguments: { description: "Heavy worker 2" } }, content: "HVW02T2R1C00" },
    { role: "assistant", agentName: "root", content: "HVW01 mentioned in prose" },
  ];
  const scoped = scopedWorkerTexts(messages, 2);
  assert.match(scoped.get(1).text, /HVW01T2R1C00/);
  assert.ok(!scoped.get(1).text.includes("HVW02"), "prose-only mention must not leak into worker 1 scope");
  assert.equal(scoped.get(2).rows, 1);
  assert.equal(scopedWorkerTexts([], 2).size, 0);
});

test("F4 baseline/terminal basis labels present in summary", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 10_000 });
  const base = buildPollSnapshot({ atMs: T0, host: { messageCount: 401, nativeTranscriptBytes: 100 }, fixtureStats: { writes: 0, bytes: 0, requests: 0 } });
  const term = buildPollSnapshot({ atMs: T0 + 30_000, host: { messageCount: 500, nativeTranscriptBytes: 200 }, fixtureStats: { writes: 9, bytes: 90, requests: 3 } });
  const summary = summarizeSustainedRun({ acc, baseline: base, terminal: term, plannedDurationMs: 30_000, completionReason: "duration", actualElapsedMs: 30_000 });
  assert.equal(summary.snapshots.baseline.basis, "pre-prompt");
  assert.equal(summary.snapshots.terminal.basis, "post-idle/settle");
  assert.match(summary.actualGrowth.basis, /run-total/);
  assert.match(summary.persistenceLatency, /NOT MEASURED/);
});

// ---- late visibility settlement + independent thirds stages ----
test("accumulator: eligible uncovered identity is retained; late visibility updates counts once, before finalize only", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 60_000 });
  acc.recordChunks([
    { token: "HVW01R1C00", providerWriteAtEpochMs: T0 + 1000, eligible: true, exact: true, receiptAtEpochMs: T0 + 1100, receiptAtPerfMs: 1100, receiptToVisibleMs: null, workerKey: "HVW01", exposureIndex: 2, mappingBasis: "delta-token-in-stream-message" },
    { token: "HVW01R1C01", providerWriteAtEpochMs: T0 + 2000, eligible: true, exact: true, receiptAtEpochMs: T0 + 2100, receiptAtPerfMs: 2100, receiptToVisibleMs: null, workerKey: "HVW01", exposureIndex: 2, mappingBasis: "delta-token-in-stream-message" },
  ]);
  let [win] = summarizeWindows(acc);
  assert.equal(win.eligibleChunks, 2);
  assert.equal(win.observedVisible, 0);
  assert.equal(win.uncoveredEligible, 2);
  assert.equal(win.uncoveredChunkIdentities.length, 2, "first-window uncovered identity must not be omitted");
  const id0 = win.uncoveredChunkIdentities.find((c) => c.token === "HVW01R1C00");
  assert.equal(id0.providerWriteAtEpochMs, T0 + 1000);
  assert.equal(id0.receiptAtEpochMs, T0 + 1100);
  assert.equal(id0.receiptAtPerfMs, 1100);
  assert.equal(id0.exposureIndex, 2);
  assert.match(id0.reason, /not-observed-visible/);
  // Late visibility (token appeared after the provisional batch analysis):
  // updates the accumulated window exactly once.
  const applied = acc.applyLateVisible([
    { token: "HVW01R1C00", providerWriteAtEpochMs: T0 + 1000, receiptToVisibleMs: 30, workerKey: "HVW01" },
    { token: "HVW01R1C00", providerWriteAtEpochMs: T0 + 1000, receiptToVisibleMs: 30, workerKey: "HVW01" },
    { token: "UNKNOWN", providerWriteAtEpochMs: T0 + 1000, receiptToVisibleMs: 30, workerKey: "HVW01" },
  ]);
  assert.equal(applied.applied, 1);
  [win] = summarizeWindows(acc);
  assert.equal(win.observedVisible, 1);
  assert.equal(win.uncoveredEligible, 1, "never-visible token stays uncovered and fails closed");
  assert.deepEqual(win.uncoveredChunkIdentities.map((c) => c.token), ["HVW01R1C01"]);
  assert.deepEqual(win.workersWithEligibleObserved, ["HVW01"]);
  // Explicit settlement boundary: after finalize, late visibility is ignored.
  acc.finalizeChunkSettlement();
  const late = acc.applyLateVisible([{ token: "HVW01R1C01", providerWriteAtEpochMs: T0 + 2000, receiptToVisibleMs: 40, workerKey: "HVW01" }]);
  assert.equal(late.applied, 0);
  assert.equal(late.finalized, true);
  [win] = summarizeWindows(acc);
  assert.equal(win.observedVisible, 1);
  assert.equal(win.uncoveredEligible, 1);
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 120_000, completionReason: "duration", actualElapsedMs: 120_000 });
  assert.equal(summary.uncoveredChunks.count, 1);
  assert.equal(summary.uncoveredChunks.identities[0].token, "HVW01R1C01");
  assert.equal(summary.chunkSettlement.finalized, true);
  assert.equal(summary.chunkSettlement.lateVisibilityApplied, 1);
  assert.equal(summary.coverage.samples.complete, false, "still-uncovered chunks never become complete");
});

test("stages: 120s planned / 60s windows still yields 3 independent thirds, never reusing one window", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 60_000 });
  const observedAt = (off) => acc.recordChunks([{ token: `T${off}`, providerWriteAtEpochMs: T0 + off, eligible: true, exact: true, receiptAtEpochMs: T0 + off + 10, receiptAtPerfMs: off + 10, receiptToVisibleMs: 5, workerKey: "HVW01" }]);
  observedAt(5_000);    // beginning third, window 0
  observedAt(50_000);   // middle third, window 0 (same window as beginning)
  observedAt(100_000);  // end third, window 1
  acc.recordSnapshot(buildPollSnapshot({ atMs: T0 + 1000, host: { messageCount: 1, nativeTranscriptBytes: 1 }, fixtureStats: { writes: 1, bytes: 1, requests: 1 } }));
  acc.recordSnapshot(buildPollSnapshot({ atMs: T0 + 61_000, host: { messageCount: 2, nativeTranscriptBytes: 2 }, fixtureStats: { writes: 2, bytes: 2, requests: 2 } }));
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 120_000, completionReason: "duration", actualElapsedMs: 120_000 });
  assert.deepEqual(summary.plannedWindowIndices, [0, 1], "window bucketing remains 120s/60s = 2 windows");
  const checks = Object.fromEntries(summary.sampleWindowChecks.map((c) => [c.role, c]));
  assert.equal(checks.beginning.meaningful, true);
  assert.equal(checks.middle.meaningful, true, "middle third has its own timestamped sample (not window 0 reused)");
  assert.equal(checks.end.meaningful, true);
  assert.equal(checks.beginning.startMs, T0);
  assert.equal(checks.middle.startMs, T0 + 40_000);
  assert.equal(checks.end.startMs, T0 + 80_000);
  assert.equal(summary.coverage.samples.complete, true);
});

test("stages: a sample in window 1 but in the middle third does not satisfy the end stage", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 60_000 });
  const observedAt = (off) => acc.recordChunks([{ token: `T${off}`, providerWriteAtEpochMs: T0 + off, eligible: true, exact: true, receiptAtEpochMs: T0 + off + 10, receiptAtPerfMs: off + 10, receiptToVisibleMs: 5, workerKey: "HVW01" }]);
  observedAt(5_000);    // beginning third
  observedAt(70_000);   // middle third, but window 1
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 120_000, completionReason: "duration", actualElapsedMs: 120_000 });
  const checks = Object.fromEntries(summary.sampleWindowChecks.map((c) => [c.role, c]));
  assert.equal(checks.beginning.meaningful, true);
  assert.equal(checks.middle.meaningful, true);
  assert.equal(checks.end.meaningful, false, "end third (80s-120s) has no sample; window 1 must not be reused as end");
  assert.equal(summary.coverage.samples.complete, false);
});

test("stages: unknown planned duration reports insufficient stages instead of inventing a middle", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 60_000 });
  acc.recordChunks([{ token: "T0", providerWriteAtEpochMs: T0 + 100, eligible: true, exact: true, receiptAtEpochMs: T0 + 110, receiptAtPerfMs: 110, receiptToVisibleMs: 5, workerKey: "HVW01" }]);
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 0, completionReason: "unknown", actualElapsedMs: 0 });
  assert.equal(summary.coverage.samples.complete, false);
  assert.ok(summary.sampleWindowChecks.every((c) => !c.meaningful));
  assert.match(summary.sampleWindowChecks[1].basis, /insufficient/);
});

// ---- claim separation in the accumulator: revisit upper bounds ----
// A token first seen only after its panel closed/reopened is NOT a
// continuous-current sample: it must not enter the 250ms stats, must not
// shrink the denominator by disappearing, and its bounded identity
// (token/worker/write/receipt/visible + exposure + actual panel) is kept.
test("accumulator: late visibility across close/reopen settles as revisit upper bound, not continuous observed", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 60_000 });
  acc.recordChunks([
    { token: "LATE1", providerWriteAtEpochMs: T0 + 1000, eligible: true, exact: true, receiptAtEpochMs: T0 + 1100, receiptAtPerfMs: 1100, receiptToVisibleMs: null, workerKey: "HVW01", exposureIndex: 0 },
    { token: "SEEN1", providerWriteAtEpochMs: T0 + 90_000, eligible: false, exact: true, receiptAtEpochMs: T0 + 90_100, receiptAtPerfMs: 90_100, receiptToVisibleMs: 81_000, workerKey: "HVW01", exposureIndex: 0, observationClass: "revisit-upper-bound", revisitUpperBoundMs: 81_000, switchOuts: 3, actualPanelId: "Heavy worker 1" },
  ]);
  const applied = acc.applyLateVisible([
    { token: "LATE1", providerWriteAtEpochMs: T0 + 1000, receiptToVisibleMs: 81_591, workerKey: "HVW01", observationClass: "revisit-upper-bound", revisitUpperBoundMs: 81_591, switchOuts: 2, actualPanelId: "Heavy worker 1", visibleAtPerfMs: 82_691, receiptAtPerfMs: 1100, receiptAtEpochMs: T0 + 1100, exposureIndex: 0 },
  ]);
  assert.equal(applied.applied, 1);
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 120_000, completionReason: "duration", actualElapsedMs: 120_000 });
  assert.equal(summary.revisitUpperBound.count, 2, "both analyze-time and late revisit tokens are retained, none dropped");
  assert.equal(summary.revisitUpperBound.receiptToVisibleP95Ms.count, 0, "revisit values never enter the continuous receipt->DOM-current stats");
  assert.equal(summary.revisitUpperBound.upperBound.max, 81_591);
  assert.equal(summary.revisitUpperBound.switchOuts, 5);
  const ids = summary.revisitUpperBound.identities.map((i) => i.token).sort();
  assert.deepEqual(ids, ["LATE1", "SEEN1"]);
  const late = summary.revisitUpperBound.identities.find((i) => i.token === "LATE1");
  assert.equal(late.workerKey, "HVW01");
  assert.equal(late.providerWriteAtEpochMs, T0 + 1000);
  assert.equal(late.receiptAtPerfMs, 1100);
  assert.equal(late.visibleAtPerfMs, 82_691);
  assert.equal(late.exposureIndex, 0);
  assert.equal(late.actualPanelId, "Heavy worker 1");
  assert.equal(late.observationClass, "revisit-upper-bound");
  const [win] = summarizeWindows(acc);
  assert.equal(win.observedVisible, 0, "revisit settlement does not fabricate continuous observed samples");
  assert.equal(win.uncoveredEligible, 0, "settled-as-revisit leaves the continuous-uncovered bucket explicitly, not silently");
  const endCheck = summary.sampleWindowChecks.find((c) => c.role === "end");
  assert.equal(endCheck.meaningful, false, "an end third with writes but zero continuous samples still fails stage coverage");
  assert.equal(summary.coverage.samples.complete, false);
});

test("accumulator: late-seen identities are bounded (64) with drops counted, never full payloads", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 600_000 });
  const chunks = [];
  for (let i = 0; i < 70; i += 1) {
    chunks.push({ token: `RV${i}`, providerWriteAtEpochMs: T0 + 1000 + i, eligible: false, exact: true, receiptAtEpochMs: T0 + 1100 + i, receiptAtPerfMs: 1100 + i, receiptToVisibleMs: 5000 + i, workerKey: "HVW01", exposureIndex: 0, observationClass: "revisit-upper-bound", revisitUpperBoundMs: 5000 + i, switchOuts: 1, actualPanelId: "Heavy worker 1" });
  }
  acc.recordChunks(chunks);
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 120_000, completionReason: "duration", actualElapsedMs: 120_000 });
  assert.equal(summary.revisitUpperBound.count, 70);
  assert.ok(summary.revisitUpperBound.identities.length <= 64, "identity retention is bounded");
  assert.ok(summary.revisitUpperBound.droppedIdentities >= 6, "dropped identities are counted, not silent");
});

// ---- independent three-phase profile (does not alter original defaults) ----
test("three-phase profile: rounds6/chunks6/3000ms streams ~117s per worker across thirds with zero padding", () => {
  const plan = planThreePhaseProfile();
  assert.equal(plan.sustainedMs, THREE_PHASE_PROFILE.sustainedMs);
  assert.equal(plan.rounds, 6);
  assert.equal(plan.chunksPerRound, 6);
  assert.equal(plan.chunkIntervalMs, 3000);
  assert.equal(plan.chunkPadChars, 0);
  assert.equal(plan.streamMsPerWorker, 6 * 6 * 3000 + 3 * 3000);
  assert.ok(plan.streamMsPerWorker >= plan.sustainedMs / 3, "one turn's stream alone spans at least a third of the planned window");
  assert.ok(plan.streamMsPerWorker < plan.sustainedMs, "turns repeat across the window; writes exist in every third");
  const closer = planThreePhaseProfile({ sustainedMs: 120_000 });
  assert.ok(closer.streamMsPerWorker >= (2 / 3) * closer.sustainedMs - 3000, "120s variant: a single turn's writes reach into the final third");
  assert.throws(() => planThreePhaseProfile({ chunkPadChars: 1000 }), /context budget/, "padding without a measured per-worker context budget must fail closed");
  const padded = planThreePhaseProfile({ chunkPadChars: 1000, contextBudgetCharsPerWorker: 1_000_000 });
  assert.ok(padded.liveCharsPerWorkerUpperBound <= 1_000_000);
  assert.throws(() => planThreePhaseProfile({ chunkPadChars: 1000, contextBudgetCharsPerWorker: 100 }), /context budget/);
});

// ---- single successful-open settlement: terminal sweep clears pending ----
// The runner's terminal sweep opens missing workers OUTSIDE rotator.next();
// every successful open must settle through the one recordSuccess entry so
// pending is cleared immediately (no end-of-run snapshot/filter patch),
// while failed history is never deleted and never-opened stays failed.
test("rotator recordSuccess: sweep-style direct open clears pending immediately; failed evidence never settles", async () => {
  const rotator = createExposureRotator({
    workerCount: 2,
    readiness: async (index) => index === 2
      ? { ready: false, reason: "no-successful-segment-yet", segment: { messageId: "hv-task-2-1", outcome: "failed", disabled: true } }
      : { ready: true, segment: { messageId: "hv-task-1-1", outcome: "completed" } },
    openWorkerTab: async () => 40,
  });
  await rotator.next(T0); // worker1 opens
  await rotator.next(T0 + 1000); // worker2 pending (unresolved)
  assert.equal(rotator.pendingEntries().length, 1);
  assert.equal(rotator.pendingEntries()[0].workerIndex, 2);
  // A failed open attempt reported through the settlement entry must NOT
  // clear pending (failed history retained, coverage still incomplete).
  rotator.recordSuccess(2, { outcome: "failed", disabled: true, panelReady: true, messageId: "hv-task-2-1" });
  assert.equal(rotator.pendingEntries().length, 1, "failed evidence never settles pending");
  assert.equal(rotator.coverageSnapshot().complete, false);
  // Terminal-sweep style: worker2's segment appears and a REAL open outside
  // next() succeeds; the runner reports it through the same entry.
  rotator.recordSuccess(2, { outcome: "completed", disabled: false, panelReady: true, messageId: "hv-task-2-2", openedAtMs: T0 + 2000 });
  assert.equal(rotator.pendingEntries().length, 0, "successful sweep open clears pending at once");
  const coverage = rotator.coverageSnapshot();
  assert.equal(coverage.complete, true, "all-worker coverage completes after sweep settlement");
  assert.deepEqual(coverage.missingWorkers, []);
});

// ---- deadline classification in the accumulator (single stamp truth) ----
// Switch-out after the 250ms receipt deadline while unseen = continuous
// deadline miss (stays in denominator, fails); switch-out within 250ms =
// observation-interrupted (unmeasured, upper bound only). Late visibility
// updates the upper bound but never washes a miss into observed.
test("accumulator: deadline-missed stays eligible-uncovered-excluded; interrupted keeps upper bound only", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 600_000 });
  acc.recordChunks([
    { token: "MISS1", providerWriteAtEpochMs: T0 + 1000, eligible: true, exact: true, receiptAtEpochMs: T0 + 1100, receiptAtPerfMs: 1100, receiptToVisibleMs: null, workerKey: "HVW01", exposureIndex: 0, observationClass: "continuous", deadlineMissed: true, receiptToSwitchOutMs: 5000 },
    { token: "INT1", providerWriteAtEpochMs: T0 + 2000, eligible: false, exact: true, receiptAtEpochMs: T0 + 2100, receiptAtPerfMs: 2100, receiptToVisibleMs: null, workerKey: "HVW02", exposureIndex: 1, observationClass: "observation-interrupted", revisitUpperBoundMs: 44_900, receiptToSwitchOutMs: 100, switchOuts: 1, actualPanelId: "Heavy worker 2" },
  ]);
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 120_000, completionReason: "duration", actualElapsedMs: 120_000 });
  assert.equal(summary.continuousMissed.count, 1);
  assert.equal(summary.continuousMissed.identities[0].token, "MISS1");
  assert.equal(summary.observationInterrupted.count, 1);
  assert.equal(summary.observationInterrupted.upperBound.max, 44_900);
  assert.equal(summary.observationInterrupted.identities[0].token, "INT1");
  const [win] = summarizeWindows(acc);
  assert.equal(win.eligibleChunks, 1, "only the continuous miss is in the denominator");
  assert.equal(win.observedVisible, 0);
  assert.equal(win.continuousMissedChunks, 1);
  assert.equal(win.uncoveredEligible, 0, "missed counted separately, not generic uncovered");
  assert.equal(summary.revisitUpperBound.receiptToVisibleP95Ms.count, 0, "neither miss nor interrupted enters continuous stats");
});

test("accumulator: late visibility with deadlineMissed does not wash into observed", () => {
  const acc = createSustainedAccumulator({ startMs: T0, windowMs: 600_000 });
  acc.recordChunks([
    { token: "LATE9", providerWriteAtEpochMs: T0 + 1000, eligible: true, exact: true, receiptAtEpochMs: T0 + 1100, receiptAtPerfMs: 1100, receiptToVisibleMs: null, workerKey: "HVW01", exposureIndex: 0, observationClass: "continuous" },
  ]);
  const applied = acc.applyLateVisible([
    { token: "LATE9", providerWriteAtEpochMs: T0 + 1000, receiptToVisibleMs: 44_900, workerKey: "HVW01", observationClass: "continuous", deadlineMissed: true, receiptToSwitchOutMs: 5000, visibleAtPerfMs: 46_000, receiptAtPerfMs: 1100 },
  ]);
  assert.equal(applied.applied, 1);
  const [win] = summarizeWindows(acc);
  assert.equal(win.observedVisible, 0, "late-seen after deadline miss never becomes continuous observed");
  assert.equal(win.continuousMissedChunks, 1);
  assert.equal(win.uncoveredEligible, 0);
  const summary = summarizeSustainedRun({ acc, plannedDurationMs: 120_000, completionReason: "duration", actualElapsedMs: 120_000 });
  assert.equal(summary.continuousMissed.count, 1);
  assert.equal(summary.continuousMissed.identities[0].token, "LATE9");
});

// ---- pending final snapshot: one ledger, opened workers never re-pend ----
test("rotator pendingEntries: ledger-derived — opened worker re-probed not-ready does not reappear; never-opened stays pending", async () => {
  let worker2Ready = true;
  const rotator = createExposureRotator({
    workerCount: 3,
    readiness: async (index) => {
      if (index === 3) return { ready: false, reason: "never-dispatched", segment: null };
      if (index === 2 && !worker2Ready) return { ready: false, reason: "next-segment-not-yet", segment: null };
      return { ready: true, segment: { messageId: `hv-task-${index}-1`, outcome: "completed" } };
    },
    openWorkerTab: async () => 40,
  });
  await rotator.next(T0); // w1 opens
  await rotator.next(T0 + 1000); // w2 opens
  worker2Ready = false;
  await rotator.next(T0 + 2000); // w3 pending; cursor wraps
  await rotator.next(T0 + 3000); // w1 opens again
  await rotator.next(T0 + 4000); // w2 re-probed not-ready -> pending entry upserted
  const pending = rotator.pendingEntries();
  assert.deepEqual(pending.map((e) => e.workerIndex), [3], "final pending derives from the one ledger: successfully opened w2 never reappears, never-opened w3 stays");
  const coverage = rotator.coverageSnapshot();
  assert.equal(coverage.complete, false, "never-opened w3 keeps coverage incomplete");
  assert.deepEqual(coverage.missingWorkers, [3]);
});
