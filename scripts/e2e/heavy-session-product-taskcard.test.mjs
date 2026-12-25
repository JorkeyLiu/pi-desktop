// Focused unit tests for the Task-card freshness model, recorder source,
// config, and the additive UI ready-check seam. Pure: no Electron, no DOM.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import {
  fixtureExpectations,
} from "./heavy-session-product-model.mjs";
import {
  assessPanelReady,
  assessWorkerPanelState,
  evaluateBudgets,
  panelReadyRange,
  recorderScript,
  sustainedDrainExpression,
  sustainedRecorderScript,
  textHasTitle,
  workerPanelProbeExpression,
} from "./heavy-session-product-recorder.mjs";
import { textMatchesTitle, titleBoundaryPattern } from "./agent-organization-ui.mjs";
import {
  aggregateUsageCheck,
  applyAwayIntervals,
  buildCardIdentities,
  figureMatches,
  parseCardMetricsText,
  parseMessageEndReceipt,
  summarizeCardFreshness,
  validateCardSamples,
} from "./heavy-session-product-taskcard.mjs";
import {
  DEFAULT_BUDGETS,
  resolveProductConfig,
  validateProductConfig,
} from "./heavy-session-product-config.mjs";

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

function receipt({ turns, toolCalls, delegationId = "d1", messageId = "hv-task-1", receiptIndex = 0, perf = 100, usageTotal = null, resumedFrom = null, status = "running" }) {
  const details = { delegationId, status, turns, toolCalls, contextTokens: 500 };
  if (usageTotal !== null) details.usage = { totalTokens: usageTotal };
  if (resumedFrom) details.resumedFrom = resumedFrom;
  return {
    type: "message_end",
    messageId,
    toolCallId: messageId,
    receivedAtEpochMs: 9000 + perf,
    receivedAtPerfMs: perf,
    envelopeTs: 8990 + perf,
    receiptIndex,
    content: JSON.stringify({ content: [{ type: "text", text: `Delegation ${delegationId}: ${status}.` }], details }),
  };
}

function normalized(raw) {
  return {
    ...parseMessageEndReceipt(raw),
    receiptIndex: raw.receiptIndex,
    receivedAtEpochMs: raw.receivedAtEpochMs,
    receivedAtPerfMs: raw.receivedAtPerfMs,
    envelopeTs: raw.envelopeTs,
  };
}

function sample({ atPerfMs, receiptsSeen, turns, toolCalls, messageId = "hv-task-1", sessionSelected = true, visible = true, inViewport = true }) {
  const metrics = `Turns ${turns} · Tool calls ${toolCalls} · Context 500 · Spent 100`;
  return {
    atPerfMs, receiptsSeen, sessionSelected,
    cards: [{ messageId, titleText: "Heavy worker 1", metricsText: metrics, metricsTitle: metrics, visible, inViewport }],
  };
}

test("fixtureExpectations: rounds=2 -> (1,0),(2,1),(3,2), usage/context unknown", () => {
  const exp = fixtureExpectations({ rounds: 2 }, { workerIndex: 1, turn: 1 });
  assert.deepEqual(exp.segments.map((s) => [s.turns, s.toolCalls]), [[1, 0], [2, 1], [3, 2]]);
  assert.ok(exp.segments.every((s) => s.usageTotal === null && s.contextTokens === null));
  assert.deepEqual(exp.finalTotals, { turns: 3, toolCalls: 2 });
  assert.equal(exp.workerKey, "HVW01");
});

test("parseMessageEndReceipt: real JSON details shape; nulls never 0", () => {
  const parsed = parseMessageEndReceipt(receipt({ turns: 2, toolCalls: 1, usageTotal: 900 }));
  assert.equal(parsed.delegationId, "d1");
  assert.equal(parsed.turns, 2);
  assert.equal(parsed.toolCalls, 1);
  assert.equal(parsed.usageTotal, 900);
  assert.equal(parsed.parsed, true);
  assert.equal(parseMessageEndReceipt({ type: "message_update", messageId: "x", content: "hi" }), null);
  const bare = parseMessageEndReceipt({ type: "message_end", messageId: "hv-task-1", content: "Delegation d1: running." });
  assert.equal(bare.turns, null);
  assert.equal(bare.toolCalls, null);
  assert.equal(bare.parsed, false);
});

test("parseCardMetricsText: exact, compact, dash", () => {
  const full = parseCardMetricsText("Turns 3 · Tool calls 2 · Context 12K · Spent 900");
  assert.deepEqual(full.turns, { value: 3, exact: true });
  assert.deepEqual(full.context, { value: 12000, exact: false });
  const dash = parseCardMetricsText("Turns — · Tool calls — · Context — · Spent —");
  assert.equal(dash.turns.value, null);
  assert.equal(figureMatches({ value: 12000, exact: false }, 12500), true);
  assert.equal(figureMatches({ value: 12000, exact: false }, 20000), false);
  assert.equal(figureMatches(null, 1), false);
});

test("monotone fresh: each segment fresh at its own receipt, measured summary", () => {
  const exp = fixtureExpectations({ rounds: 2 }, { workerIndex: 1 });
  const raws = [receipt({ turns: 1, toolCalls: 0, receiptIndex: 0, perf: 100 }), receipt({ turns: 2, toolCalls: 1, receiptIndex: 1, perf: 200 }), receipt({ turns: 3, toolCalls: 2, receiptIndex: 2, perf: 300 })];
  const { cells, extraReceipts } = buildCardIdentities({ segments: exp.segments, receipts: raws.map(normalized) });
  assert.equal(extraReceipts.length, 0);
  const samples = [
    sample({ atPerfMs: 115, receiptsSeen: 1, turns: 1, toolCalls: 0 }),
    sample({ atPerfMs: 215, receiptsSeen: 2, turns: 2, toolCalls: 1 }),
    sample({ atPerfMs: 315, receiptsSeen: 3, turns: 3, toolCalls: 2 }),
  ];
  const validated = validateCardSamples({ cells, samples, droppedSamples: 0 });
  const summary = summarizeCardFreshness({ cells: validated.cells, droppedSamples: 0 });
  assert.equal(summary.status, "measured");
  assert.equal(summary.cells.fresh, 3);
  assert.equal(summary.receiptToDomMs.count, 0); // exact latency NOT EVALUABLE (no continuity proof)
  assert.equal(summary.receiptToDomBasis, "upper-bound");
  assert.equal(summary.receiptToDomUpperBoundMs.p95, 15);
  assert.equal(summary.envelopeToPreloadReceiptMs.count, 3);
  assert.equal(validated.cells[0].contextValidation, "not-independently-validated");
});

test("identical figures superseding: first segment unseen when sample arrives after second receipt", () => {
  const exp = fixtureExpectations({ rounds: 1 }, { workerIndex: 1 }); // (1,0),(2,1)
  const raws = [receipt({ turns: 1, toolCalls: 0, receiptIndex: 0, perf: 100 }), receipt({ turns: 2, toolCalls: 1, receiptIndex: 1, perf: 110 })];
  const { cells } = buildCardIdentities({ segments: exp.segments, receipts: raws.map(normalized) });
  const validated = validateCardSamples({
    cells,
    samples: [sample({ atPerfMs: 130, receiptsSeen: 2, turns: 2, toolCalls: 1 })],
    droppedSamples: 0,
  });
  assert.equal(validated.cells[0].verdict, "unmeasured-not-visible");
  assert.equal(validated.cells[0].supersededByLaterCell, true);
  assert.equal(validated.cells[1].verdict, "fresh");
  const summary = summarizeCardFreshness({ cells: validated.cells, droppedSamples: 0 });
  assert.equal(summary.status, "inconclusive"); // fail closed, not failed
  assert.equal(summary.cells.failed, 0);
});

test("repeated IDs across delegations -> ambiguous (fail closed)", () => {
  const exp = fixtureExpectations({ rounds: 1 }, { workerIndex: 1 });
  const raws = [
    receipt({ turns: 1, toolCalls: 0, delegationId: "dA", receiptIndex: 0, perf: 100 }),
    receipt({ turns: 1, toolCalls: 0, delegationId: "dB", receiptIndex: 1, perf: 110 }),
  ];
  const { cells } = buildCardIdentities({ segments: exp.segments, receipts: raws.map(normalized) });
  assert.equal(cells[0].state, "ambiguous");
  const validated = validateCardSamples({ cells, samples: [], droppedSamples: 0 });
  assert.equal(validated.cells[0].verdict, "ambiguous");
  assert.equal(summarizeCardFreshness({ cells: validated.cells }).status, "inconclusive");
});

test("resume chain: B resumedFrom A joins one chain, figures matched in order", () => {
  const exp = fixtureExpectations({ rounds: 1 }, { workerIndex: 1 });
  const raws = [
    receipt({ turns: 1, toolCalls: 0, delegationId: "dA", receiptIndex: 0, perf: 100 }),
    receipt({ turns: 2, toolCalls: 1, delegationId: "dB", resumedFrom: "dA", receiptIndex: 1, perf: 110 }),
  ];
  const { cells, chainCount } = buildCardIdentities({ segments: exp.segments, receipts: raws.map(normalized) });
  assert.equal(chainCount, 1);
  assert.deepEqual(cells.map((c) => c.state), ["matched", "matched"]);
  assert.equal(cells[1].delegationId, "dB");
});

test("hidden/background: ineligible samples never fresh; verdict unmeasured-not-visible", () => {
  const exp = fixtureExpectations({ rounds: 0 }, { workerIndex: 1 }); // (1,0)
  const raws = [receipt({ turns: 1, toolCalls: 0, receiptIndex: 0, perf: 100 })];
  const { cells } = buildCardIdentities({ segments: exp.segments, receipts: raws.map(normalized) });
  const validated = validateCardSamples({
    cells,
    samples: [
      sample({ atPerfMs: 115, receiptsSeen: 1, turns: 1, toolCalls: 0, sessionSelected: false }),
      sample({ atPerfMs: 125, receiptsSeen: 1, turns: 1, toolCalls: 0, visible: true, inViewport: false }),
    ],
    droppedSamples: 0,
  });
  assert.equal(validated.samples[0].status, "ineligible-background-session");
  assert.equal(validated.samples[1].status, "ineligible-not-visible");
  assert.equal(validated.cells[0].verdict, "unmeasured-not-visible");
  assert.equal(summarizeCardFreshness({ cells: validated.cells }).status, "inconclusive");
});

test("gap before first fresh sample: upper-bound only, never exact delayed-DOM latency", () => {
  // Receipt at perf 100, then away/hidden (sessionSelected=false), then a
  // matching visible sample at 3200. The bounded sampler cannot prove the
  // card was continuously eligible in between, so 3100 is an UPPER BOUND
  // (observed-after-gap), not evidence the DOM updated 3.1s late.
  const exp = fixtureExpectations({ rounds: 0 }, { workerIndex: 1 });
  const raws = [receipt({ turns: 1, toolCalls: 0, receiptIndex: 0, perf: 100 })];
  const { cells } = buildCardIdentities({ segments: exp.segments, receipts: raws.map(normalized) });
  const validated = validateCardSamples({
    cells,
    samples: [
      sample({ atPerfMs: 150, receiptsSeen: 1, turns: 1, toolCalls: 0, sessionSelected: false }),
      sample({ atPerfMs: 3200, receiptsSeen: 1, turns: 1, toolCalls: 0 }),
    ],
    droppedSamples: 0,
  });
  assert.equal(validated.cells[0].verdict, "fresh"); // expected figures observed at that sample
  assert.equal(validated.cells[0].receiptToDomMs, null);
  assert.equal(validated.cells[0].receiptToDomBasis, "upper-bound");
  assert.equal(validated.cells[0].receiptToDomUpperBoundMs, 3100);
  const summary = summarizeCardFreshness({ cells: validated.cells, droppedSamples: 0 });
  assert.equal(summary.receiptToDomMs.count, 0);
  assert.equal(summary.receiptToDomUpperBoundMs.p95, 3100);
  assert.match(summary.receiptToDomNote, /UPPER BOUND/);
});

test("hidden then exposed: not-visible interval cannot imply continuous eligibility", () => {
  const exp = fixtureExpectations({ rounds: 0 }, { workerIndex: 1 });
  const raws = [receipt({ turns: 1, toolCalls: 0, receiptIndex: 0, perf: 100 })];
  const { cells } = buildCardIdentities({ segments: exp.segments, receipts: raws.map(normalized) });
  const validated = validateCardSamples({
    cells,
    samples: [
      sample({ atPerfMs: 120, receiptsSeen: 1, turns: 1, toolCalls: 0, visible: true, inViewport: false }),
      sample({ atPerfMs: 900, receiptsSeen: 1, turns: 1, toolCalls: 0 }),
    ],
    droppedSamples: 0,
  });
  assert.equal(validated.samples[0].status, "ineligible-not-visible");
  assert.equal(validated.cells[0].receiptToDomUpperBoundMs, 800);
  assert.equal(validated.cells[0].receiptToDomMs, null);
});

test("no-sample gap: receipt->late-match is upper-bound/inconclusive for the latency gate, never dropped to zero", () => {
  const exp = fixtureExpectations({ rounds: 0 }, { workerIndex: 1 });
  const raws = [receipt({ turns: 1, toolCalls: 0, receiptIndex: 0, perf: 100 })];
  const { cells } = buildCardIdentities({ segments: exp.segments, receipts: raws.map(normalized) });
  const validated = validateCardSamples({
    cells,
    samples: [sample({ atPerfMs: 5000, receiptsSeen: 1, turns: 1, toolCalls: 0 })],
    droppedSamples: 0,
  });
  assert.equal(validated.cells[0].receiptToDomUpperBoundMs, 4900); // preserved, not zeroed/dropped
  const summary = summarizeCardFreshness({ cells: validated.cells, droppedSamples: 0 });
  assert.equal(summary.status, "measured"); // figures observed; latency basis handled by the gate below
  const checks = evaluateBudgets(
    { chunkSummary: { eligible: 1, uncoveredEligible: 0, receiptToVisible: { p95: 10 } }, tabSwitchMs: [10], inputMs: [10], cardSummary: summary },
    { receiptToVisibleP95Ms: 250, tabSwitchP95Ms: 500, inputFeedbackP95Ms: 100, taskCardReceiptToDomP95Ms: 250 },
  );
  const gate = checks.find((c) => c.name === "taskCardReceiptToDomP95Ms");
  assert.equal(gate.status, "inconclusive"); // exact latency NOT EVALUABLE: fail closed, never pass on the bound
  assert.equal(gate.evaluable, false);
  assert.equal(gate.basis, "upper-bound");
  assert.equal(gate.value, 4900); // upper-bound p95 reported as evidence
});

test("wrong card same numbers: numeric coincidence is not freshness", () => {
  const exp = fixtureExpectations({ rounds: 1 }, { workerIndex: 1 });
  const raws = [receipt({ turns: 1, toolCalls: 0, messageId: "hv-task-1", receiptIndex: 0, perf: 100 }), receipt({ turns: 2, toolCalls: 1, messageId: "hv-task-1-2", receiptIndex: 1, perf: 200 })];
  const { cells } = buildCardIdentities({ segments: exp.segments, receipts: raws.map(normalized) });
  const validated = validateCardSamples({
    cells,
    samples: [sample({ atPerfMs: 215, receiptsSeen: 2, turns: 2, toolCalls: 1, messageId: "hv-task-1" })],
    droppedSamples: 0,
  });
  assert.equal(validated.samples[0].status, "wrong-cell");
  assert.equal(validated.cells[1].verdict, "unmeasured-not-visible");
});

test("dropped samples -> inconclusive even when all fresh; missing envelope ts still measurable", () => {
  const exp = fixtureExpectations({ rounds: 0 }, { workerIndex: 1 });
  const raw = receipt({ turns: 1, toolCalls: 0, receiptIndex: 0, perf: 100 });
  raw.envelopeTs = null;
  const { cells } = buildCardIdentities({ segments: exp.segments, receipts: [normalized(raw)] });
  const validated = validateCardSamples({ cells, samples: [sample({ atPerfMs: 120, receiptsSeen: 1, turns: 1, toolCalls: 0 })], droppedSamples: 0 });
  const ok = summarizeCardFreshness({ cells: validated.cells, droppedSamples: 0 });
  assert.equal(ok.status, "measured");
  assert.equal(ok.envelopeToPreloadReceiptMs.count, 0); // unknown, never assumed
  const dropped = summarizeCardFreshness({ cells: validated.cells, droppedSamples: 3 });
  assert.equal(dropped.status, "inconclusive");
});

test("no fixture-independent inference: product-only figures are extras, cells stay missing", () => {
  const exp = fixtureExpectations({ rounds: 1 }, { workerIndex: 1 });
  const raws = [receipt({ turns: 7, toolCalls: 5, receiptIndex: 0, perf: 100 })];
  const { cells, extraReceipts } = buildCardIdentities({ segments: exp.segments, receipts: raws.map(normalized) });
  assert.equal(extraReceipts.length, 1);
  assert.ok(cells.every((c) => c.state === "missing" && c.messageId === null));
  const validated = validateCardSamples({ cells, samples: [sample({ atPerfMs: 115, receiptsSeen: 1, turns: 7, toolCalls: 5 })], droppedSamples: 0 });
  assert.equal(validated.samples[0].status, "unattributable-yet");
});

test("stale final value fails: eligible card never reaches expected figures", () => {
  const exp = fixtureExpectations({ rounds: 0 }, { workerIndex: 1 });
  const raws = [receipt({ turns: 1, toolCalls: 0, receiptIndex: 0, perf: 100 })];
  const { cells } = buildCardIdentities({ segments: exp.segments, receipts: raws.map(normalized) });
  const validated = validateCardSamples({ cells, samples: [sample({ atPerfMs: 150, receiptsSeen: 1, turns: 9, toolCalls: 9 })], droppedSamples: 0 });
  assert.equal(validated.cells[0].verdict, "stale-uncovered");
  assert.equal(summarizeCardFreshness({ cells: validated.cells }).status, "failed");
});

test("aggregate usage: pass / fail / inconclusive without per-segment join", () => {
  const pass = aggregateUsageCheck({ HVW01: [{ state: "matched", usageTotal: 300 }] }, { HVW01: 300 });
  assert.equal(pass.status, "pass");
  const fail = aggregateUsageCheck({ HVW01: [{ state: "matched", usageTotal: 301 }] }, { HVW01: 300 });
  assert.equal(fail.status, "fail");
  const inc = aggregateUsageCheck({ HVW01: [{ state: "matched", usageTotal: null }] }, { HVW01: 300 });
  assert.equal(inc.status, "inconclusive");
});

test("title boundary: 'Heavy worker 1' never matches 'Heavy worker 12' (live-observed wrong-panel bug)", () => {
  assert.equal(textHasTitle("Heavy worker 1", "Heavy worker 1"), true);
  assert.equal(textHasTitle("Heavy worker 12", "Heavy worker 1"), false);
  assert.equal(textHasTitle("prefix Heavy worker 1 suffix", "Heavy worker 1"), true);
  assert.equal(textHasTitle("Heavy worker 10 · Heavy worker 1", "Heavy worker 1"), true);
  assert.equal(textMatchesTitle("Heavy worker 12", "Heavy worker 1"), false);
  assert.equal(textMatchesTitle("Heavy worker 1", "Heavy worker 1"), true);
  assert.ok(new RegExp(titleBoundaryPattern("Heavy worker 1")).test("Heavy worker 1"));
  const base = { present: true, header: null, ancestry: null, tabLabel: "Heavy worker 12", loading: false, error: null, hydrationState: "ready", loadedCount: 8, mountedCount: 8 };
  assert.equal(assessPanelReady(base, "Heavy worker 1").ready, false);
  assert.equal(assessPanelReady({ ...base, tabLabel: "Heavy worker 1" }, "Heavy worker 1").ready, true);
  assert.equal(assessWorkerPanelState({ present: true, header: null, ancestry: "Heavy worker 12 chain" }, "Heavy worker 1").alreadyActive, false);
  assert.equal(assessWorkerPanelState({ present: true, header: null, ancestry: "Heavy worker 1 chain" }, "Heavy worker 1").alreadyActive, true);
});

test("assessPanelReady matrix + panelReadyRange", () => {
  const base = { present: true, header: "Heavy worker 1", ancestry: null, tabLabel: null, loading: false, error: null, hydrationState: "ready", loadedCount: 3, mountedCount: 2 };
  assert.equal(assessPanelReady(base, "Heavy worker 1").ready, true);
  assert.equal(assessPanelReady({ ...base, header: "Other" }, "Heavy worker 1").ready, false);
  assert.equal(assessPanelReady({ ...base, loading: true }, "Heavy worker 1").ready, false);
  assert.equal(assessPanelReady({ ...base, hydrationState: "pending", loadedCount: 0 }, "Heavy worker 1").ready, false);
  assert.equal(assessPanelReady({ ...base, tabLabel: "Heavy worker 1", header: null }, "Heavy worker 1").ready, true);
  assert.equal(assessPanelReady({ present: false }, "Heavy worker 1").ready, false);
  const range = panelReadyRange([{ atPerfMs: 5, ...base }, { atPerfMs: 9, ...base, loading: true }], "Heavy worker 1");
  assert.equal(range.firstReadyAtPerfMs, 5);
  assert.equal(range.readyCount, 1);
  assert.equal(range.maxLoaded, 3);
});

test("evaluateBudgets back-compat: card gate ONLY on explicit budget opt-in; defaults stay 3 checks", () => {
  const defaults = { receiptToVisibleP95Ms: 250, tabSwitchP95Ms: 500, inputFeedbackP95Ms: 100 };
  const cardInc = { status: "inconclusive", receiptToDomMs: { p95: null }, cells: { fresh: 0, uncoveredEligible: 1, ambiguous: 0 } };
  // No cardSummary -> legacy 3 checks.
  assert.equal(evaluateBudgets({ chunkSummary: { eligible: 1, uncoveredEligible: 0, receiptToVisible: { p95: 10 } }, tabSwitchMs: [10], inputMs: [10] }, defaults).length, 3);
  // cardSummary WITHOUT an explicit card budget -> still NO card check (measurement only).
  const noGate = evaluateBudgets({ chunkSummary: { eligible: 1, uncoveredEligible: 0, receiptToVisible: { p95: 10 } }, tabSwitchMs: [10], inputMs: [10], cardSummary: cardInc }, defaults);
  assert.equal(noGate.length, 3);
  assert.equal(noGate.some((c) => c.name === "taskCardReceiptToDomP95Ms"), false);
  // Explicit provisional 250ms opt-in -> gate appears, fails closed when inconclusive.
  const opted = { ...defaults, taskCardReceiptToDomP95Ms: 250 };
  const inc = evaluateBudgets({ chunkSummary: { eligible: 1, uncoveredEligible: 0, receiptToVisible: { p95: 10 } }, tabSwitchMs: [10], inputMs: [10], cardSummary: cardInc }, opted);
  assert.equal(inc.find((c) => c.name === "taskCardReceiptToDomP95Ms").status, "inconclusive");
  const pass = evaluateBudgets({ chunkSummary: { eligible: 1, uncoveredEligible: 0, receiptToVisible: { p95: 10 } }, tabSwitchMs: [10], inputMs: [10], cardSummary: { status: "measured", receiptToDomUpperBoundMs: { p95: 200 }, cells: { fresh: 2, uncoveredEligible: 0, ambiguous: 0 } } }, opted);
  assert.equal(pass.find((c) => c.name === "taskCardReceiptToDomP95Ms").status, "inconclusive"); // upper-bound only: exact gate not evaluable, never pass
  const over = evaluateBudgets({ chunkSummary: { eligible: 1, uncoveredEligible: 0, receiptToVisible: { p95: 10 } }, tabSwitchMs: [10], inputMs: [10], cardSummary: { status: "measured", receiptToDomUpperBoundMs: { p95: 900 }, cells: { fresh: 2, uncoveredEligible: 0, ambiguous: 0 } } }, opted);
  assert.equal(over.find((c) => c.name === "taskCardReceiptToDomP95Ms").status, "inconclusive"); // bound over budget is still not an exact-latency fail
  const failedSummary = evaluateBudgets({ chunkSummary: { eligible: 1, uncoveredEligible: 0, receiptToVisible: { p95: 10 } }, tabSwitchMs: [10], inputMs: [10], cardSummary: { status: "failed", receiptToDomUpperBoundMs: { p95: 10 }, cells: { fresh: 0, uncoveredEligible: 0, ambiguous: 0 } } }, opted);
  assert.equal(failedSummary.find((c) => c.name === "taskCardReceiptToDomP95Ms").status, "fail"); // wrong figures/usage still fail
});

test("config: legacy defaults OFF (no silent sampling/navigation/budget); explicit opt-ins; sustained profile", () => {
  const cfg = resolveProductConfig(["--mode", "smoke"]);
  assert.equal(cfg.cardFreshness, false);
  assert.equal(cfg.cardDiagnostic, false);
  assert.equal(cfg.cardDiagnosticMs, 30_000);
  assert.equal(cfg.cardBudgetMs, null);
  assert.equal(cfg.workingSetProbe, false);
  assert.equal("taskCardReceiptToDomP95Ms" in DEFAULT_BUDGETS, false);
  assert.deepEqual(Object.keys(DEFAULT_BUDGETS).sort(), ["inputFeedbackP95Ms", "receiptToVisibleP95Ms", "tabSwitchP95Ms"]);
  const diag = resolveProductConfig(["--mode", "smoke", "--card-diagnostic", "--card-budget-ms", "250", "--working-set-probe"]);
  assert.equal(diag.cardFreshness, true);
  assert.equal(diag.cardDiagnostic, true);
  assert.equal(diag.cardBudgetMs, 250);
  assert.equal(diag.workingSetProbe, true);
  assert.equal(resolveProductConfig(["--mode", "smoke", "--card-diagnostic", "--no-card-freshness"]).cardFreshness, false);
  const sustainedCfg = resolveProductConfig(["--mode", "sustained"]);
  assert.equal(sustainedCfg.cardFreshness, true); // sustained evidence profile
  assert.equal(sustainedCfg.cardDiagnostic, false); // navigation still explicit-only
  assert.equal(sustainedCfg.cardBudgetMs, null); // measurement only, no gate
  assert.equal(sustainedCfg.workingSetProbe, true);
  assert.throws(() => validateProductConfig({ ...cfg, cardDiagnosticMs: 999_999 }), /card-diagnostic-ms/);
  assert.throws(() => validateProductConfig({ ...cfg, cardBudgetMs: 5 }), /card-budget-ms/);
  const old = { ...cfg };
  delete old.cardFreshness; delete old.cardDiagnosticMs; delete old.workingSetProbe; delete old.cardBudgetMs;
  validateProductConfig(old); // must not throw
});

test("applyAwayIntervals: per-sample epoch classification, guard bands, open interval, unknown stamp", () => {
  const samples = [
    { atEpochMs: 1_000, sessionSelected: true },   // before departure, outside guard (>2s before 10_000? 9s before -> outside)
    { atEpochMs: 9_500, sessionSelected: true },   // guard band before departure
    { atEpochMs: 15_000, sessionSelected: true },  // during away
    { atEpochMs: 20_500, sessionSelected: true },  // guard band after verified return (20_000)
    { atEpochMs: 30_000, sessionSelected: true },  // after, outside guard
    { sessionSelected: true },                      // unknown stamp
  ];
  const out = applyAwayIntervals(samples, [{ departedAtMs: 10_000, returnedAtMs: 20_000 }]);
  assert.deepEqual(out.samples.map((x) => x.sessionSelected), [true, false, false, false, true, false]);
  assert.equal(out.excludedDuringAway, 1);
  assert.equal(out.uncertainGuard, 2);
  assert.equal(out.unknownStamp, 1);
  // Unverified return: open interval excludes everything after departure.
  const open = applyAwayIntervals([{ atEpochMs: 99_000, sessionSelected: true }], [{ departedAtMs: 10_000, returnedAtMs: null }]);
  assert.equal(open.samples[0].sessionSelected, false);
  // No intervals: stamps preserved.
  const none = applyAwayIntervals([{ atEpochMs: 1, sessionSelected: true }], []);
  assert.equal(none.samples[0].sessionSelected, true);
});

test("recorder sources: card/panel samplers bounded, no scrolling, drain returns samples", () => {
  for (const src of [recorderScript({ sessionId: "s", tokens: [] }), sustainedRecorderScript({ sessionId: "s", tokens: [] })]) {
    assert.ok(src.includes("__HSP_CARDS__"));
    assert.ok(src.includes("__HSP_PANEL_SAMPLES__"));
    assert.ok(src.includes("detTurns"));
    assert.ok(!src.includes("scrollIntoView"));
  }
  const drain = sustainedDrainExpression();
  assert.ok(drain.includes("cards") && drain.includes("panelSamples") && drain.includes("cardDroppedTotal"));
  const probe = workerPanelProbeExpression();
  assert.ok(probe.includes("tabLabel") && probe.includes("data-hydration-loaded") || probe.includes("hydrationState"));
});

test("UI + runner sources: ready seams present, no scrollIntoView in runner", () => {
  const ui = read("scripts/e2e/agent-organization-ui.mjs");
  assert.ok(ui.includes("panel-ready"));
  assert.ok(ui.includes("export async function closeSubagentPanel"));
  assert.ok(ui.includes("export async function waitResolved"));
  const runner = read("scripts/e2e-heavy-session-product.mjs");
  assert.ok(runner.includes("taskCardFreshness"));
  assert.ok(runner.includes("getRendererWorkingSet"));
  assert.ok(runner.includes("realWheel"));
  assert.ok(!runner.includes("scrollIntoView("));
  assert.ok(runner.includes("heavy-session-product-taskcard.mjs"));
  assert.ok(runner.includes("applyAwayIntervals"));
  assert.ok(runner.includes("awayIntervals"));
  assert.ok(!runner.includes("selectedNow"));
  assert.ok(runner.includes("delete window.__PI_WORKING_SET__"));
  assert.ok(runner.includes('"taskCardReceiptToDomP95Ms" in DEFAULT_BUDGETS') === false);
});
