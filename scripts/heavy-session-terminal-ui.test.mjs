#!/usr/bin/env node
/**
 * Terminal-UI vs benchmark-finalization separation (pure, no Electron).
 *
 * The old `terminalFinalMs` budget measured main-process
 * `finalAckWall - terminalEmittedWall`, which includes the entire
 * benchmark finalize phase (3 rAF + bounded DOM catch-up poll, full-history
 * reduction, per-segment/snapshot/child checks, ack transport). That is
 * benchmark cost, not terminal UI latency. The 500ms budget now gates the
 * REAL terminal UI evidence: the first React commit (useLayoutEffect
 * witness in the harness Surface, subscribed to the same running state the
 * benchmark surface passes to ChatTranscript as isRunning) that consumed
 * the post-agent_end running=false state. Finalization round-trip is
 * reported informationally and never gated.
 *
 * Run: node --test scripts/heavy-session-terminal-ui.test.mjs
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluateBudgets, exitCodeFor, BUDGETS } from "./e2e-heavy-session.mjs";
import { summarizeHeavySessionRecords, summarizeMemorySamples } from "./e2e/heavy-session-recorder-model.mjs";

const OFFSET = 5;

// Complete card coverage, drain pass; terminalUi supplied per case.
function mkResult({ terminalUi, finalAckWallMs = 1_020_209, finalizePhases } = {}) {
  return {
    renderer: {
      stages: {
        cardVisible: {
          domEligible: 10, domObserved: 10, domSupersededCovered: 0, domUncovered: 0,
          emittedToDomVisibleMs: { p95Ms: 30 }, emittedToEffectiveDomVisibleMs: { p95Ms: 30 },
        },
      },
      drainedAtWallMs: 1_000_100,
      ...(terminalUi ? { terminalUi } : {}),
      ...(finalizePhases ? { finalizePhases } : {}),
    },
    calibration: { offsetMs: 0 },
    timing: { emitEndWallMs: 1_000_000, terminalEmittedWallMs: 1_000_000, finalAckWallMs },
  };
}

const measuredUi = (emittedToUiCommitMs) => ({
  status: "MEASURED",
  emittedToHandlerMs: 127,
  emittedToTerminalStoreMs: 140,
  emittedToUiCommitMs,
  evidence: { schema: "terminal-ui-evidence/v1", isRunning: false },
});

test("budgets: 500ms now gates terminal UI; old terminalFinal gate is gone", () => {
  assert.equal(BUDGETS.terminalUiMs, 500);
  assert.equal(BUDGETS.terminalFinalMs, undefined);
  const ev = evaluateBudgets(mkResult({ terminalUi: measuredUi(300) }));
  assert.equal(ev.terminalFinal, undefined, "old misnamed entry must not exist");
  assert.equal(ev.terminalUi.valueMs, 300);
  assert.equal(ev.terminalUi.budgetMs, 500);
  assert.equal(ev.terminalUi.pass, true);
});

test("separation: 5.2s finalization round-trip with prompt terminal UI does not fail the UI gate", () => {
  // Mirrors the proven 15min shape: terminal emitted->handler receipt 127ms,
  // drain settled fast, but drained->finalAck ~5s of benchmark finalize.
  const ev = evaluateBudgets(mkResult({
    terminalUi: measuredUi(320),
    finalAckWallMs: 1_005_209,
    finalizePhases: { drainSettledWallMs: 1_000_162, domCatchUpEndWallMs: 1_005_000, ackReadyWallMs: 1_005_200 },
  }));
  assert.equal(ev.terminalUi.pass, true);
  assert.equal(ev.finalizationRoundTrip.valueMs, 5209);
  assert.equal(ev.finalizationRoundTrip.gated, false, "finalize cost is informational, never gated");
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: ev, assertBudgets: true }), 0);
});

test("late terminal UI still FAILs even when handler receipt was timely", () => {
  // Receipt at 127ms must never mask a UI commit at 900ms.
  const ev = evaluateBudgets(mkResult({ terminalUi: measuredUi(900), finalAckWallMs: 1_000_950 }));
  assert.equal(ev.terminalUi.pass, false);
  assert.equal(ev.terminalUi.valueMs, 900);
  assert.equal(ev.terminalUi.emittedToHandlerMs, 127);
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: ev, assertBudgets: true }), 2);
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: ev, assertBudgets: false }), 0, "measurement mode preserves data");
});

test("missing terminal UI evidence is inconclusive (never PASS via finalizeDone/finalAck proxy)", () => {
  const missing = evaluateBudgets(mkResult({}));
  assert.equal(missing.terminalUi.status, "inconclusive");
  assert.equal(missing.terminalUi.pass, null);
  assert.equal(missing.terminalUi.valueMs, null);
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: missing, assertBudgets: true }), 2);
  const notMeasured = evaluateBudgets(mkResult({
    terminalUi: { status: "NOTMEASURED", emittedToHandlerMs: 127, emittedToUiCommitMs: null, evidence: null },
  }));
  assert.equal(notMeasured.terminalUi.status, "inconclusive");
  assert.equal(notMeasured.terminalUi.pass, null);
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: notMeasured, assertBudgets: true }), 2);
});

function terminalRec(evidenceOverrides = {}) {
  return {
    seq: 99, kind: "terminal", token: "term", rowId: "tail", entityId: "tail",
    expectText: null, expectTextAny: [],
    emittedWallMs: 10_000, handlerWallMs: 10_127, handlerPerfMs: 50,
    handlerDurationMs: 2, handlerEndWallMs: 10_129, handlerEndPerfMs: 52,
    storeWallMs: null, storePerfMs: null, domWallMs: null, domPerfMs: null,
    supersededBySeq: null, supersededDomWallMs: null,
    terminalUiEvidence: {
      schema: "terminal-ui-evidence/v1",
      isRunning: false,
      handlerSucceeded: true,
      committedWallMs: 10_400,
      committedPerfMs: 320,
      storeWallMs: 10_135,
      handlerWallMs: 10_127,
      ...evidenceOverrides,
    },
  };
}

test("recorder: valid terminal UI evidence yields MEASURED splits; terminal stays out of card denominator", () => {
  const s = summarizeHeavySessionRecords([terminalRec()], OFFSET);
  assert.equal(s.terminalUi.status, "MEASURED");
  assert.equal(s.terminalUi.emittedToHandlerMs, 10_127 - OFFSET - 10_000); // 122
  assert.equal(s.terminalUi.emittedToTerminalStoreMs, 10_135 - OFFSET - 10_000); // 130
  assert.equal(s.terminalUi.emittedToUiCommitMs, 10_400 - OFFSET - 10_000); // 395
  assert.equal(s.terminalUi.committedWallMs, 10_400);
  const row = s.events[0];
  assert.equal(row.kind, "terminal");
  assert.equal(row.observation, "not-eligible", "terminal has no message-body DOM predicate");
  assert.equal(row.emittedToTerminalUiCommitMs, 395);
  assert.equal(s.cardVisible.domEligible, 0, "terminal never enters cardVisible denominator");
  assert.equal(s.byKind.terminal.domNotApplicable, 1);
});

test("recorder: late UI commit is preserved as-is (>500) and invalid evidence is NOTMEASURED", () => {
  const late = summarizeHeavySessionRecords([terminalRec({ committedWallMs: 16_000, committedPerfMs: 6000 })], OFFSET);
  assert.equal(late.terminalUi.status, "MEASURED");
  assert.equal(late.terminalUi.emittedToUiCommitMs, 16_000 - OFFSET - 10_000); // 5995
  for (const [name, over] of [
    ["no committedWallMs", { committedWallMs: null }],
    ["still running", { isRunning: true }],
    ["commit precedes handler receipt", { committedWallMs: 10_100 }],
    ["handler failed", { handlerSucceeded: false }],
    ["wrong schema", { schema: "terminal-ui-evidence/v0" }],
    ["no store-phase stamp", { storeWallMs: null }],
  ]) {
    const s = summarizeHeavySessionRecords([terminalRec(over)], OFFSET);
    assert.equal(s.terminalUi.status, "NOTMEASURED", name);
    assert.equal(s.terminalUi.emittedToUiCommitMs, null, name);
    assert.equal(s.events[0].emittedToTerminalUiCommitMs, null, name);
  }
  const noEvidence = summarizeHeavySessionRecords([terminalRec({})].map((r) => ({ ...r, terminalUiEvidence: null })), OFFSET);
  assert.equal(noEvidence.terminalUi.status, "NOTMEASURED");
  const noTerminal = summarizeHeavySessionRecords([], OFFSET);
  assert.equal(noTerminal.terminalUi.status, "NOTMEASURED");
});

test("heap summary: constant quantized samples are NOTMEASURED; varying samples MEASURED; none NOTMEASURED", () => {
  const constant = summarizeMemorySamples(
    Array.from({ length: 872 }, (_, i) => ({ perfMs: i * 1000, usedJSHeapSize: 131000000 })),
  );
  assert.equal(constant.status, "NOTMEASURED");
  assert.equal(constant.count, 872);
  assert.equal(constant.distinctValues, 1);
  assert.match(constant.reason, /constant|quantized|precise/i);
  const varying = summarizeMemorySamples([
    { perfMs: 0, usedJSHeapSize: 100_000_000 },
    { perfMs: 1000, usedJSHeapSize: 140_000_000 },
    { perfMs: 2000, usedJSHeapSize: 120_000_000 },
  ]);
  assert.equal(varying.status, "MEASURED");
  assert.equal(varying.minUsedJSHeapSize, 100_000_000);
  assert.equal(varying.maxUsedJSHeapSize, 140_000_000);
  assert.equal(summarizeMemorySamples([]).status, "NOTMEASURED");
  assert.equal(summarizeMemorySamples([{ perfMs: 0, usedJSHeapSize: null }]).status, "NOTMEASURED");
  assert.equal(summarizeMemorySamples([{ perfMs: 0, usedJSHeapSize: 131000000 }]).status, "NOTMEASURED");
});
