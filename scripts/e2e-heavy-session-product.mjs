// Heavy-session product-path E2E: the missing full-stack sibling of
// scripts/e2e-heavy-session.mjs (which drives an isolated renderer page).
// Here the load travels the real built AppShell: loopback model fixture ->
// agent runtime sidecar -> Electron main -> preload -> renderer store ->
// DOM, with Rust host/SQLite persisting a seeded ~20k-row history, and the
// user path runs through real Settings/composer/tab UI (agent-organization-ui).
//
// Safety gates: `--check` never launches Electron. A full run additionally
// requires `--go`; without it the runner prints NOT RUN and exits 2, so this
// slice cannot start one by accident (the UI-fix actor owns the live tree).
// Isolation: workspace/profile/data/HOME all live under a temp root, the
// seeding Host and the driver both get HOME/USERPROFILE pointed at it, and
// TMPDIR is redirected to the artifacts scratch before any temp tree exists.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";

import { labelForMeasuredFixture } from "./e2e/heavy-session-config.mjs";
import {
  DEFAULT_BUDGETS,
  NOTE_FILE,
  NOTE_MARKER,
  ROOT_AGENT,
  WORKER_AGENT,
  resolveProductConfig,
} from "./e2e/heavy-session-product-config.mjs";
import {
  TRIGGER,
  createHeavyProductModelFixture,
  checkHeavyProductScript,
  doneMarker,
  expectedWorkerTokens,
  fixtureExpectations,
  personaOf,
  toolResults,
  workerKey,
  workerTitle,
} from "./e2e/heavy-session-product-model.mjs";
import {
  analyzeChunks,
  visibilityObservationFor,
  createPanelExposureTracker,
  evaluateBudgets,
  exitCodeFor,
  frameStats,
  longtaskStats,
  recorderScript,
  sustainedRecorderScript,
  sustainedDrainExpression,
  sustainedProbeExpression,
  assessWorkerPanelState,
  frozenTabIdOf,
  panelTabMatches,
  textHasTitle,
  RECEIPT_VISIBLE_DEADLINE_MS,
  assessWorkerSegmentReadiness,
  assessPanelReady,
  panelReadyRange,
  shouldPreserveProfile,
  workerPanelProbeExpression,
  workerSegmentReadinessExpression,
  streamReceiptCatchUp,
  summarizeChunks,
} from "./e2e/heavy-session-product-recorder.mjs";
import {
  assessWorkerCoverage,
  buildPollSnapshot,
  createExposureRotator,
  performanceVerdictOf,
  runVerdictOf,
  sustainedRunOutcome,
  sustainedExitCodeFor,
  createSustainedAccumulator,
  decideFinalStop,
  diffHashMaps,
  nativeByteStats,
  runSustainedLoop,
  planSustainedTurns,
  summarizeSustainedRun,
  summarizeWorkingSet,
  statsOf,
  summarizeWindows,
  standardTabProbeRecord,
  assessWaitTurn,
  findNewAssistantErrorRow,
  terminalTurnError,
  sawTurnStarted,
} from "./e2e/heavy-session-product-sustained.mjs";
import {
  TAB_TRACE_PREFIX,
  assessTabTrace,
  assessTargetTiming,
  buildTabSwitchTiming,
  classifyTabAccessKind,
  summarizeTabTimingSamples,
  tabTraceCleanupScript,
  tabTraceInstallScript,
  tabTraceReadScript,
} from "./e2e/heavy-session-tab-timing.mjs";
import { runInputDiagnostic } from "./e2e/heavy-session-input-diagnostic.mjs";
import {
  buildSeed,
  historicalChainTargets,
  repositoryRootFromHere,
  validateSeedRelationships,
} from "./e2e/heavy-session-product-seed.mjs";
import { openHistoricalTabs as openHistoricalTabsImpl } from "./e2e/heavy-session-product-historical.mjs";
import {
  closeSettings,
  createAgentViaUi,
  discoverNewSession,
  domDiagnostic,
  listSessionIds,
  newSession,
  openSettingsAgents,
  openSubagentTabByTitle,
  pickAgentInComposer,
  probeDockRowStop,
  clickDockRowStop,
  readOrganizationParent,
  saveScreenshot,
  setOrganizationParent,
  subagentPanelText,
} from "./e2e/agent-organization-ui.mjs";
import {
  aggregateUsageCheck,
  applyAwayIntervals,
  buildCardIdentities,
  parseMessageEndReceipt,
  summarizeCardFreshness,
  validateCardSamples,
} from "./e2e/heavy-session-product-taskcard.mjs";
import {
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requireRunnableTree,
  seedSession,
  sha256,
} from "./e2e/taskflow-harness.mjs";
import { waitFor } from "./e2e/wait.mjs";
import { awaitSettledSessionSummary, planOperations, runOperations, runSeedContextRebuild, sessionEvidenceReader, withSeedHomeEnv } from "./e2e/heavy-session-product-operations.mjs";
import { createPagedTranscriptReader } from "./e2e/heavy-session-paged-read.mjs";
import { createGoldenAggregator } from "./e2e/heavy-session-golden-aggregate.mjs";

const ROOT = repositoryRootFromHere();
const SCENARIO = "E2E-HEAVY-SESSION-product";

function emit(payload) {
  console.log(`RESULT ${JSON.stringify(payload)}`);
}

function git(cwd, args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

function scratchBase() {
  return process.env.PI_SCRATCH_DIR || join(tmpdir(), "pi-heavy-product-scratch");
}

/** Hash every file the built app can execute: main, preload, renderer assets. */
function hashBuiltAssets(root) {
  const bases = [
    join(root, "apps/desktop/out/main"),
    join(root, "apps/desktop/out/preload"),
    join(root, "apps/desktop/out/renderer"),
  ];
  const out = {};
  const walk = (dir) => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const buf = readFileSync(full);
        out[relative(root, full)] = { sha256: sha256(buf), bytes: buf.length };
      }
    }
  };
  for (const base of bases) walk(base);
  return out;
}

const HARNESS_SOURCES = [
  "scripts/e2e-heavy-session-product.mjs",
  "scripts/e2e/heavy-session-product-config.mjs",
  "scripts/e2e/heavy-session-product-model.mjs",
  "scripts/e2e/heavy-session-product-recorder.mjs",
  "scripts/e2e/heavy-session-product-sustained.mjs",
  "scripts/e2e/heavy-session-product-seed.mjs",
  "scripts/e2e/heavy-session-product-operations.mjs",
  "scripts/e2e/heavy-session-product-taskcard.mjs",
  "scripts/e2e/heavy-session-product-historical.mjs",
  "scripts/e2e/taskflow-harness.mjs",
  "scripts/e2e/session-seed.mjs",
  "scripts/e2e/agent-organization-ui.mjs",
  "scripts/e2e/wait.mjs",
  "scripts/e2e/heavy-session-config.mjs",
];

/** Hashes incl. UNTRACKED harness sources + built assets (drift-checked). */
function sourceEvidence(root) {
  const harness = {};
  for (const rel of HARNESS_SOURCES) {
    const path = join(root, rel);
    if (!existsSync(path)) { harness[rel] = { sha256: null, bytes: null, tracked: null }; continue; }
    let tracked = null;
    try { tracked = git(root, ["ls-files", "--error-unmatch", rel]).length > 0; } catch { tracked = false; }
    const buf = readFileSync(path);
    harness[rel] = { sha256: sha256(buf), bytes: buf.length, tracked };
  }
  return { harness, builtAssets: hashBuiltAssets(root) };
}

function probeDomCountsExpression() {
  return `(() => {
    const count = (sel) => document.querySelectorAll(sel).length;
    const panel = document.querySelector('[data-testid="subagent-transcript-tab"]');
    return {
      transcriptMounted: Boolean(document.querySelector('[data-scroll-owner="transcript"]')),
      rowsBySelector: {
        messageId: count('[data-message-id]'),
        messageRow: count('.message-row'),
        transcriptRow: count('[data-testid="transcript-row"]'),
      },
      dockRows: count('.subagent-dock-row'),
      taskCards: count('.subagent-task'),
      panelMounted: Boolean(panel),
      panelTextChars: panel ? (panel.textContent || "").length : 0,
      domElementCount: document.querySelectorAll('*').length,
    };
  })()`;
}

/**
 * Terminal content-stability gate: agentStatus authority (not running,
 * no executing delegations — absent authority fails closed) AND a
 * streamed fingerprint over this synthetic workspace's persisted
 * transcript+snapshot files unchanged for 3s. Polling transfers no
 * history over CDP and retains no bulk; a same-size same-id rewrite
 * or late snapshot changes the fingerprint and resets the window.
 * Count/tail summary fields are recorded alongside as cheap
 * observables only. Content checks below still take exactly ONE
 * bounded paged Golden visit afterwards (complete rows, page by
 * page), folded into scalars before any later phase.
 */
async function settledSessionSummary(driver, sessionId, dataDir, timeoutMs = 180_000) {
  return awaitSettledSessionSummary(driver, sessionId, {
    timeoutMs,
    stabilityMs: 3_000,
    evidenceReader: sessionEvidenceReader(dataDir, sessionId),
  });
}

// Bounded paged Golden read (full content preserved exactly — complete rows page by page (no
// contentLimit/historyScope/projection), folded by the Golden
// aggregator. The optional persisted-evidence witness (streamed
// fingerprint over the exact served files in the run data dir) is
// checked before/after the visit inside the pager when supplied.
async function readGoldenPaged(driver, sessionId, aggregator, { dataDir = null } = {}) {
  const reader = createPagedTranscriptReader({
    driver,
    sessionId,
    witnessFor: dataDir ? (id) => sessionEvidenceReader(dataDir, id) : null,
  });
  const { stats } = await reader.visit({ onRow: (row, index) => aggregator.onRow(row, index) });
  return stats;
}

// ---------------------------------------------------------------------------
// Historical tabs: explicit identity selection, public upward navigation,
// fail-fast, bounded deadlines. Implementation lives in
// heavy-session-product-historical.mjs (importable + boundary-tested
// without Electron); this wrapper only binds seed/config/diagnostics.
// Targets are the LAST `cachedTabs` seed chains (segment-0 call ids): the
// transcript mounts a trailing window at load, so early chains are
// certainly unmounted, while the last chains sit at/just beyond the
// window head and are brought in by the product's own upward
// scroll/load-older paging (real CDP wheel on the transcript scroller).
// The first failure throws with navigation/identity evidence — no
// next-chain substitution, no forced DOM click, no store injection.
// ---------------------------------------------------------------------------
async function openHistoricalTabs(driver, targets) {
  return openHistoricalTabsImpl(driver, targets, {
    diagnose: (drv) => domDiagnostic(drv),
  });
}

// ---------------------------------------------------------------------------
// --check: deterministic script simulation + seed bundle + recorder analysis
// ---------------------------------------------------------------------------
function runCheck(config) {
  const checks = [];
  const record = (name, ok, detail = null) => checks.push({ name, ok, detail });

  const simulation = checkHeavyProductScript(config);
  record("model-script-simulation", true, simulation);

  // Independent fitted seed at smoke scale: exact row/byte accounting,
  // relationship validity, and the ~8% main-row split. The old benchmark
  // fixture shape (19,503 main / 498 sub) fails every one of these.
  const small = { ...config, seedRows: 401, historyRows: 401, dispatches: 4, cachedTabs: 2, seedTargetBytes: 440_000, workers: 1, seedHistoryShape: "uniform" };
  const seed = buildSeed(small);
  const relationshipErrors = validateSeedRelationships(seed.rows);
  const distributionOk =
    seed.rows.length === 401 &&
    seed.measured.dispatches === 4 &&
    seed.measured.mainRowShare > 0.05 && seed.measured.mainRowShare < 0.12 &&
    seed.measured.subByteShare > 0.65 &&
    seed.measured.toolByteShare > 0.65 &&
    seed.measured.subToolLarge > 0 && seed.measured.subToolSmall > 0;
  const histTargets = historicalChainTargets(seed.chains, small.cachedTabs);
  record(
    "historical-targets",
    histTargets.length === small.cachedTabs &&
      histTargets.every((tg, i) => {
        const chainIndex = seed.chains.length - small.cachedTabs + i;
        return tg.chainIndex === chainIndex && tg.callId === `${small.sessionId}-task-${chainIndex}-0` && tg.title === `Chain ${chainIndex} audit`;
      }) &&
      histTargets.every((tg) => seed.rows.some((r) => r.id === tg.callId)),
    histTargets,
  );
  record("seed-bundle-rows", distributionOk && relationshipErrors.length === 0, {
    rows: seed.rows.length,
    measured: seed.measured,
    relationshipErrors: relationshipErrors.slice(0, 5),
    chainTitles: seed.chains.map((c) => c.title),
  });

  // Recorder analysis on synthetic exact + coalesced receipts.
  const token = "HVW01R1C00";
  const chunks = analyzeChunks({
    writes: [{ seq: 1, at: 1_000, bytes: 80, requestIndex: 0, workerKey: "HVW01", chunkIndex: 0, kind: "chunk", token }],
    receipts: [{
      type: "message_update", role: "assistant", messageId: "m1", parentToolCallId: "hv-task-1", agentName: "Heavy Worker",
      content: `${token} `, contentLength: token.length + 1, deltaText: `${token} `,
      envelopeTs: 1_010, receivedAtEpochMs: 1_020, receivedAtPerfMs: 20,
    }],
    visible: { [token]: 50 },
    tokensByWorker: { HVW01: [token] },
    panelExposureIntervals: [{ workerKey: "HVW01", startEpochMs: 0, endEpochMs: null }],
  });
  record("recorder-exact-mapping", chunks.length === 1 && chunks[0].exact && chunks[0].providerWriteToEnvelopeTsMs === 10, chunks);

  // Task-card chain on the REAL message_end shape (JSON content carrying
  // details): fixture expectations are independent; product receipts are
  // parsed scalars only. rounds=2 -> (1,0),(2,1),(3,2).
  {
    const expect = fixtureExpectations({ rounds: 2 }, { workerIndex: 1, turn: 1 });
    const mkReceipt = (turns, toolCalls, receiptIndex, perfMs) => ({
      type: "message_end", messageId: "hv-task-1", receivedAtEpochMs: 2000 + perfMs, receivedAtPerfMs: perfMs, envelopeTs: 1990 + perfMs, receiptIndex,
      content: JSON.stringify({ content: [{ type: "text", text: "Delegation d1: running." }], details: { delegationId: "d1", status: "running", turns, toolCalls, usage: { totalTokens: 100 * turns }, contextTokens: 500 } }),
    });
    const cardReceipts = [mkReceipt(1, 0, 0, 10), mkReceipt(2, 1, 1, 20), mkReceipt(3, 2, 2, 30)];
    const parsed = cardReceipts.map((r) => ({ ...parseMessageEndReceipt(r), receiptIndex: r.receiptIndex, receivedAtEpochMs: r.receivedAtEpochMs, receivedAtPerfMs: r.receivedAtPerfMs, envelopeTs: r.envelopeTs }));
    const { cells } = buildCardIdentities({ segments: expect.segments, receipts: parsed });
    const metricsFor = (turns, toolCalls) => `Turns ${turns} · Tool calls ${toolCalls} · Context 500 · Spent 100`;
    const cardSamples = parsed.map((r, i) => ({
      atPerfMs: r.receivedAtPerfMs + 15, receiptsSeen: i + 1, sessionSelected: true,
      cards: [{ messageId: "hv-task-1", titleText: "Heavy worker 1", metricsText: metricsFor(r.turns, r.toolCalls), metricsTitle: metricsFor(r.turns, r.toolCalls), visible: true, inViewport: true }],
    }));
    const validated = validateCardSamples({ cells, samples: cardSamples, droppedSamples: 0 });
    const cardSummaryCheck = summarizeCardFreshness({ cells: validated.cells, droppedSamples: 0, extraReceipts: 0 });
    record("taskcard-synthetic-freshness", cardSummaryCheck.status === "measured" && validated.cells.every((c) => c.verdict === "fresh"), { status: cardSummaryCheck.status, receiptToDomUpperBoundMs: cardSummaryCheck.receiptToDomUpperBoundMs, receiptToDomBasis: cardSummaryCheck.receiptToDomBasis });
    record("taskcard-panel-ready-pure", assessPanelReady({ present: true, header: "Heavy worker 1", loading: false, error: null, hydrationState: "ready", loadedCount: 3 }, "Heavy worker 1").ready === true
      && assessPanelReady({ present: true, header: "Other", loading: false, error: null, hydrationState: "ready", loadedCount: 3 }, "Heavy worker 1").ready === false
      && panelReadyRange([{ atPerfMs: 5, present: true, header: "Heavy worker 1", loading: false, error: null, hydrationState: "ready", loadedCount: 2, mountedCount: 1 }], "Heavy worker 1").firstReadyAtPerfMs === 5, null);
    const wsCheck = summarizeWorkingSet([{ atMs: 0, value: { activeMessages: 3, retainedTranscriptRows: 10, sessionTranscriptCache: { entries: 1, rows: 5, includesActiveSession: true }, bytes: { status: "not-measured" } } }], { startMs: 0, windowMs: 60_000 });
    record("working-set-summarizer", wsCheck.windows.length === 1 && wsCheck.windows[0].scalars.activeMessages?.last === 3 && wsCheck.windows[0].identityLast === true, wsCheck);
    globalThis.__HSP_CARD_SUMMARY_CHECK__ = cardSummaryCheck;
  }

  const budgets = evaluateBudgets(
    { chunkSummary: summarizeChunks(chunks), tabSwitchMs: [100], inputMs: [40], cardSummary: globalThis.__HSP_CARD_SUMMARY_CHECK__ ?? null },
    // --check proves the gate wiring under the explicit provisional
    // 250ms opt-in only; DEFAULT_BUDGETS itself carries no card budget.
    // Receipt->DOM is upper-bound only (continuous eligibility unproven),
    // so the exact-latency gate is NOT EVALUABLE: --check passes when the
    // three legacy gates pass and the card gate is inconclusive with
    // evaluable=false (fail-closed), never a latency pass.
    { ...DEFAULT_BUDGETS, taskCardReceiptToDomP95Ms: 250 },
  );
  const cardGate = budgets.find((b) => b.name === "taskCardReceiptToDomP95Ms");
  record("budget-gate", budgets.filter((b) => b.name !== "taskCardReceiptToDomP95Ms").every((b) => b.status === "pass") && cardGate?.status === "inconclusive" && cardGate?.evaluable === false && cardGate?.basis === "upper-bound", budgets);

  // Source seams the runner's UI path relies on (read-only; owners may be mid-fix).
  const seamSpecs = [
    ["scripts/e2e/taskflow-harness.mjs", "export async function seedSession"],
    ["scripts/e2e/taskflow-harness.mjs", "export async function createDesktopDriver"],
    ["scripts/e2e/agent-organization-ui.mjs", "export async function openSubagentTabByTitle"],
    ["scripts/e2e/agent-organization-ui.mjs", "export async function createAgentViaUi"],
    ["apps/desktop/src/components/workpanel/SubagentTranscriptTab.tsx", "subagent-transcript-tab"],
    ["scripts/e2e/heavy-session-product-seed.mjs", "export function buildSeed"],
    ["scripts/e2e/taskflow-harness.mjs", "installCompactionRecorder(sessionId)"],
  ];
  const seams = seamSpecs.map(([rel, needle]) => {
    const path = join(ROOT, rel);
    return { file: rel, needle, present: existsSync(path) && readFileSync(path, "utf8").includes(needle) };
  });
  record("source-seams", seams.every((s) => s.present), seams);

  let treeInfo = null;
  try {
    const tree = requireRunnableTree(ROOT);
    treeInfo = {
      hostBinary: tree.hostBinary,
      hostSha256: sha256(readFileSync(tree.hostBinary)),
      mainPath: tree.mainPath,
      assetsHashed: Object.keys(hashBuiltAssets(ROOT)).length,
    };
  } catch (error) {
    treeInfo = { error: String(error?.message ?? error) };
  }
  record("runnable-tree-recorded", true, treeInfo);

  // Sustained seams (P1.5): pure planner/accumulator + turn-scoped model.
  {
    const plan = planSustainedTurns({ startMs: 0, sustainedMs: 100, maxTurns: 2 });
    const planOk = plan.shouldStartTurn(50, 0) && !plan.shouldStartTurn(150, 0) && !plan.shouldStartTurn(50, 2);
    const acc = createSustainedAccumulator({ startMs: 0, windowMs: 100 });
    acc.recordWrites([{ at: 10, bytes: 5, kind: "chunk" }]);
    acc.recordChunks([{ providerWriteAtEpochMs: 10, eligible: true, exact: true, receiptAtEpochMs: 12, receiptToVisibleMs: 7, workerKey: "HVW01" }]);
    const wins = summarizeWindows(acc);
    record("sustained-planner-windows", planOk && wins.length === 1 && wins[0].observedVisible === 1 && wins[0].uncoveredEligible === 0, { planOk, wins });
    record("sustained-config", !config.sustained || (config.workers <= 12 && config.cachedTabs <= 12 && config.sustainedMs >= 10_000), {
      sustained: config.sustained ?? false, sustainedMs: config.sustainedMs ?? null, workers: config.workers, cachedTabs: config.cachedTabs,
    });
    const ev = sourceEvidence(ROOT);
    record("sustained-source-evidence", HARNESS_SOURCES.every((rel) => ev.harness[rel]?.sha256), {
      harness: Object.fromEntries(Object.entries(ev.harness).map(([k, v]) => [k, { sha256: v.sha256 ? v.sha256.slice(0, 12) : null, tracked: v.tracked }])),
      builtAssetsHashed: Object.keys(ev.builtAssets).length,
    });
  }

  // Opt-in operations plan only (no Electron in --check): ordering and
  // the diagnostic budget kind are pinned here; execution needs --go.
  record("operations-plan", planOperations(config).operations.every((n, i, a) => a.indexOf(n) === i), planOperations(config));
  const status = checks.every((c) => c.ok) ? "PASS" : "FAIL";
  emit({
    scenario: SCENARIO,
    mode: "check",
    status,
    goRequiredForRun: true,
    config: { mode: config.mode, workers: config.workers, rounds: config.rounds, estimatedTotalRows: config.estimatedTotalRows, estimatedWorkerPacingMs: config.estimatedWorkerPacingMs },
    checks,
    environment: { platform: `${process.platform}-${process.arch}`, node: process.version },
  });
  process.exitCode = status === "PASS" ? 0 : 1;
}

// ---------------------------------------------------------------------------
// Full run (requires --go)
// ---------------------------------------------------------------------------
async function runFull(config) {
  const startedAt = Date.now();
  const artifactsDir = config.artifactsDir
    ? resolve(ROOT, config.artifactsDir)
    : join(scratchBase(), `heavy-product-${startedAt}`);
  mkdirSync(artifactsDir, { recursive: true });
  // Redirect Node/driver temp files into scratch before any temp tree exists.
  const tmpRoot = join(scratchBase(), "tmp");
  mkdirSync(tmpRoot, { recursive: true });
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = tmpRoot;

  const result = {
    scenario: SCENARIO,
    mode: config.mode,
    label: config.label,
    config,
    budgets: DEFAULT_BUDGETS,
    phases: {},
    correctness: null,
    performance: null,
    provenance: null,
    artifactsDir,
    source: { head: null, base: null },
  };

  const clickDiagnosticRecords = [];
  let tree = null;
  let paths = null;
  let fixture = null;
  let driver = null;
  let watchdog = null;
  // The real session identity is minted by seedSession's public import
  // (a UUID), not config.sessionId (only the seed row-id prefix). Every
  // recorder, status, and rebuild call below must use this one identity.
  let actualSessionId = null;
  let seedFailureDiagnostic = null;
  let rebuildDiag = null;
  let sustainedStateRef = null;
  // Standard-mode tab probes (exact openWorkerTab payloads, in-memory only
  // until result serialization). Declared at runFull scope so the failure
  // path can retain them too; standard flow opens at most three tabs.
  const standardTabProbes = [];
  // P0 tab-switch timing retention (bounded; retainTabTiming below keeps
  // the newest 512 samples). Declared at runFull scope, like the
  // click/standard-tab retentions above: the outer catch summarizes these
  // on every failure path. Inside the try block they were out of scope in
  // catch, so the catch itself threw ReferenceError, masking the primary
  // failure and dropping all result evidence.
  const tabTimingSamples = [];
  let tabTimingDroppedCount = 0;
  // Trusted-input diagnostic samples (separate from the legacy inputMs
  // budget array). Also runFull scope: the failure path serializes them
  // exactly like tabTimingSamples above.
  const inputDiagnosticSamples = [];
  let rotatorRef = null;
  const saveFailureArtifacts = async (error) => {
    result.failure = String(error?.stack ?? error).slice(0, 6000);
    try {
      if (driver) result.artifacts = { screenshot: await saveScreenshot(driver, artifactsDir, "failure.png").catch(() => null) };
    } catch { /* recorded below */ }
    try {
      if (driver) {
        result.artifacts = { ...(result.artifacts ?? {}), domDiagnostic: await domDiagnostic(driver).catch(() => null) };
      }
    } catch { /* diagnostic is best-effort evidence */ }
    try {
      result.failureDiagnostics = {
        fixtureRequests: fixture ? fixture.totalRequests() : null,
        fixturePersonaCounts: fixture
          ? (config.sustained ? fixture.counters.personaCounts : fixture.requests.reduce((acc, r) => { const p = personaOf(r) ?? "null"; acc[p] = (acc[p] ?? 0) + 1; return acc; }, {}))
          : null,
        rootRequestSamples: fixture
          ? [...fixture.requests.slice(0, 3), ...fixture.requests.slice(-2)].map((r) => ({
            index: r.index,
            persona: personaOf(r),
            model: r.model,
            taskResults: toolResults(r, "Task").slice(0, 600),
            taskWaitResults: toolResults(r, "TaskWait").slice(0, 600),
            systemHead: (r.messages ?? []).filter((m) => m.role === "system").map((m) => String(m.content ?? "").slice(0, 160)).join(" | "),
          }))
          : null,
        fixtureWrites: fixture ? fixture.stats().writes : null,
        fixtureFailures: fixture?.failures ?? null,
        sessionId: actualSessionId,
        seed: seedFailureDiagnostic,
        compactionEvents: driver ? await driver.compactionEvents?.().catch(() => null) : null,
        rebuild: rebuildDiag,
        driverExceptions: driver?.exceptions ?? null,
        agentStatus: driver && actualSessionId ? await driver.agentStatus?.(actualSessionId).catch(() => null) : null,
        sustainedTerminalError: sustainedStateRef?.terminalError ?? null,
        persistentCheckpoint: driver && actualSessionId
          ? await driver.invoke("window.piDesktop.channels.invoke.sessionGet", { id: actualSessionId, messageLimit: 1 }).then((r) => { const d = r?.session ?? r; return {
              compactionId: d?.compaction?.id ?? null,
              compactionRecords: (d?.compactions ?? []).length,
              latestRecordId: d?.compactions?.at(-1)?.id ?? null,
            }; }).catch(() => null)
          : null,
        receipts: driver
          ? await driver.evaluate(config.sustained ? `({ count: (window.__HSP_RECEIPTS__ || []).length })` : `(window.__HSP_RECEIPTS__ || []).slice(-2000)`).catch(() => null)
          : null,
        transcriptTail: driver
          ? await driver.evaluate(`(document.querySelector('[data-scroll-owner="transcript"]')?.innerText ?? "").slice(-3000)`).catch(() => null)
          : null,
      };
    } catch { /* diagnostics are best-effort evidence, recorded in result */ }
    try { writeFileSync(join(artifactsDir, "result.json"), JSON.stringify(result, null, 2)); writeFileSync(join(artifactsDir, "failure-result.json"), JSON.stringify(result, null, 2)); } catch { /* path recorded */ }
  };

  try {
    watchdog = setTimeout(async () => {
      console.error(`watchdog: ${config.timeoutMs}ms exceeded`);
      result.status = "FAIL";
      if (paths) { paths.keep = true; result.preservedTempRoot = paths.tempRoot; } // preserve the temp profile for trace-back
      try {
        await Promise.race([
          saveFailureArtifacts(new Error(`watchdog timeout after ${config.timeoutMs}ms`)),
          new Promise((done) => setTimeout(done, 15_000)),
        ]);
      } catch { /* diagnostics are bounded-best-effort; exit below */ }
      try { await driver?.stop(); } catch { /* cleanup below */ }
      try { await fixture?.close(); } catch { /* cleanup below */ }
      emit({ ...result, status: "FAIL", reason: "watchdog timeout" });
      process.exit(1);
    }, config.timeoutMs);
    watchdog.unref?.();

    tree = requireRunnableTree(ROOT);
    paths = createTaskflowWorkspace("pi-heavy-product", config.keep);
    const sourceEvidenceBefore = sourceEvidence(ROOT);
    result.provenance = { ...captureProvenance({ scenario: SCENARIO, root: ROOT, tree, paths }), assetHashes: sourceEvidenceBefore.builtAssets, sourceEvidence: sourceEvidenceBefore };
    result.source = { head: result.provenance.head, base: result.provenance.base, baseRef: result.provenance.baseRef };

    git(paths.projectDir, ["init", "-q"]);
    git(paths.projectDir, ["config", "user.email", "heavy-product@example.invalid"]);
    git(paths.projectDir, ["config", "user.name", "Heavy Product E2E"]);
    writeFileSync(join(paths.projectDir, NOTE_FILE), `# Heavy product note\n${NOTE_MARKER}\n`);
    git(paths.projectDir, ["add", "."]);
    git(paths.projectDir, ["commit", "-qm", "heavy product fixture"]);

    fixture = createHeavyProductModelFixture(config);
    await fixture.listen();

    // Seed bulk is import-scoped: rows live only until seedSession has
    // persisted them, then the reference is dropped before any later
    // phase. Everything downstream needs only small identity facts —
    // `seedMeasured` (row count / main bytes), the historical chain
    // targets (callId + title per chain), and the chain count — all
    // derived here, before release. This does not shrink the fixture:
    // the same full seed rows are built and imported.
    let seed = buildSeed(config);
    const seedErrors = validateSeedRelationships(seed.rows);
    if (seedErrors.length) throw new Error(`seed relationship violations: ${seedErrors.slice(0, 5).join("; ")}`);
    result.label = labelForMeasuredFixture(seed.measured);
    result.seed = { measured: seed.measured, chainCount: seed.chains.length, rowIdPrefix: config.sessionId };
    const seedMeasured = seed.measured;
    result.phases.seedMs = 0;
    const seedStarted = Date.now();
    const seedHistoricalTargets = historicalChainTargets(seed.chains, config.cachedTabs);
    let seeded;
    try {
      seeded = await withSeedHomeEnv(paths.homeDir, () => seedSession({
        hostBinary: tree.hostBinary,
        dataDir: paths.dataDir,
        projectDir: paths.projectDir,
        homeDir: paths.homeDir,
        modelBaseUrl: fixture.baseUrl,
        title: "Heavy product seed",
        rows: seed.rows,
      }));
    } catch (seedError) {
      seedFailureDiagnostic = seedError?.seedDiagnostic ?? { message: String(seedError?.message ?? seedError) };
      throw seedError;
    } finally {
      seed = null; // release the full seed rows before any later bulk phase
    }
    result.phases.seedMs = Date.now() - seedStarted;
    const sessionId = seeded.sessionId;
    actualSessionId = sessionId;
    result.seed = { ...result.seed, sessionId, request: seeded.seed ?? null, verification: seeded.verified ?? null };

    driver = await createDesktopDriver({ tree, paths, windowKey: "HVPROD" });
    await driver.launch();
    const loadedAt = Date.now();
    await driver.selectSession(sessionId);
    await waitFor(
      async () => driver.evaluate(`Boolean(document.querySelector('[data-scroll-owner="transcript"]'))`).catch(() => false),
      180_000,
      "seeded transcript mounted",
    );
    result.phases.sessionLoadMs = Date.now() - loadedAt;
    result.phases.domAtLoad = await driver.evaluate(probeDomCountsExpression()).catch(() => null);
    // Install the compaction recorder NOW, scoped to the real seeded
    // session identity, before any rebuild is requested or awaited. The
    // previous standard runs awaited checkpoints with no recorder ever
    // installed, so their zero-event observation was vacuous.
    await driver.installCompactionRecorder(sessionId);
    result.phases.compactionRecorder = { sessionId, installedAtEpochMs: Date.now() };

    // Real Settings UI: exactly two reusable definitions.
    await openSettingsAgents(driver);
    await createAgentViaUi(driver, ROOT_AGENT);
    await createAgentViaUi(driver, WORKER_AGENT);
    // Delegation traverses the organization parent chain (agent-organization-
    // product sets a parent for every delegation pair); without it the
    // parentLabel must be explicit: the shared helper defaults the option
    // label from its own org-agent registry, which has no hv-root entry and
    // would otherwise silently choose "No parent (root)".
    await setOrganizationParent(driver, WORKER_AGENT.id, ROOT_AGENT.id, ROOT_AGENT.name);
    await waitFor(
      async () => (await readOrganizationParent(driver, WORKER_AGENT.id).catch(() => "")) === ROOT_AGENT.name,
      30_000,
      `worker organization parent shows ${ROOT_AGENT.name}`,
    );
    result.phases.workerOrgParent = await readOrganizationParent(driver, WORKER_AGENT.id);
    result.phases.workerOrgParent = await readOrganizationParent(driver, WORKER_AGENT.id);
    await closeSettings(driver);
    if (config.cachedTabs > 0) {
      const pickStarted = Date.now();
      await pickAgentInComposer(driver, ROOT_AGENT);
      result.phases.pickRootAgentMs = Date.now() - pickStarted;
    }

    // Historical tabs: explicit LAST-`cachedTabs` seed chains selected by
    // segment-0 call id (data-message-id), brought into the mounted
    // window by public upward paging when needed, real clicks,
    // panel-identity verification, fail-fast on the first failure under
    // one finite phase deadline. See the historical module for the
    // navigation contract and root-cause record.
    await closeSettings(driver);
    result.phases.historicalTabs = config.cachedTabs > 0
      ? await openHistoricalTabs(driver, seedHistoricalTargets)
      : { requested: 0, opened: [] };

    // Recorders + expected tokens, installed before the trigger prompt.
    // Sustained: tokens are installed per turn (turn-scoped identities are
    // re-installed fresh each turn via __HSP_TOKENS__ swap below); the
    // first turn uses the turn-1 set exactly like the legacy path.
    const sustained = config.sustained === true;
    const tokensByWorker = {};
    const allTokens = [];
    for (let i = 1; i <= config.workers; i += 1) {
      tokensByWorker[workerKey(i)] = expectedWorkerTokens(config, i);
      allTokens.push(...tokensByWorker[workerKey(i)]);
    }
    await driver.evaluate(sustained
      ? sustainedRecorderScript({ sessionId, tokens: allTokens })
      : recorderScript({ sessionId, tokens: allTokens }));
    const epochToPerfOffsetMs = await driver.evaluate(`Date.now() - performance.now()`).catch(() => null);

    result.phases.prePrompt = await driver.evaluate(`(() => {
      const chip = (id) => document.querySelector(id)?.textContent?.trim() ?? null;
      const composers = document.querySelectorAll('.composer-input[contenteditable="true"]');
      const first = composers[0] ?? null;
      return {
        agentChip: chip('[data-testid="composer-agent-picker"]'),
        modelChip: chip('[data-testid="composer-model-chip"]'),
        composerCount: composers.length,
        firstComposerInWorkPanel: Boolean(first?.closest('[data-testid="work-panel"]')),
        firstComposerText: first?.textContent?.trim() ?? null,
      };
    })()`).catch(() => null);
    // A seeded history whose content alone exceeds the largest current model
    // window cannot be prompted directly: the runtime stops at the hard
    // context limit with CONTEXT_TOO_LARGE and instructs running Rebuild
    // context. Take that documented recovery as a real user (slash command),
    // then continue on the rebuilt projection.
    // Root context is the main-scope projection; once it approaches the
    // fixture model's hard window (~1M tokens from the seedSession model),
    // take the documented deterministic Rebuild recovery first. This is a
    // real user entry, not a guard bypass: no window is raised and no
    // message is deleted from the persisted transcript.
    if (seedMeasured.mainBytes > 2_000_000) {
      const rebuildStarted = Date.now();
      const eventsBefore = (await driver.compactionEvents().catch(() => [])).length;
      const requestsBeforeRebuild = fixture.totalRequests();
      rebuildDiag = {
        sessionId,
        requestedAtEpochMs: rebuildStarted,
        eventsBefore,
        requestsBefore: requestsBeforeRebuild,
      };
      result.phases.contextRebuild = rebuildDiag;
      // Trigger through the documented public /rebuild composer command
      // (runSeedContextRebuild via driver.runSlashCommand("rebuild")) —
      // never through an awaited admission invoke: product admission
      // awaits the full rebuild, so an awaited channel call burns the
      // 90s CDP evaluate budget before the checkpoint wait starts
      // (retained stage8 failure: the checkpoint landed durable at
      // ~108s while the trigger itself timed out at 90s, leaving the
      // 240s waits unreachable). Also never through the context
      // inspector: before the first prompt the seed's main rows carry
      // no usage, so the context toolbar is deliberately absent and
      // the slash path needs messages only (stage9 correction). The
      // checkpoint is proven by the recorder event AND the durable
      // mark in session detail inside the helper (unchanged 240s
      // bound). A terminal ok:false end fails promptly inside that
      // wait (CHECKPOINT_FAILED); the catch below only records
      // session-scoped evidence and rethrows — nothing is swallowed,
      // and `ms` still measures the total wait from requestedAt, so a
      // slow rebuild is recorded at its true cost.
      let rebuilt;
      try {
        rebuilt = await runSeedContextRebuild({
          driver,
          sessionId,
          timeoutMs: 240_000,
          requestedAt: rebuildStarted,
        });
      } catch (error) {
        rebuildDiag.trigger = error?.trigger ?? null;
        rebuildDiag.checkpointError = {
          code: error?.code ?? null,
          failureCode: error?.failureCode ?? null,
          failureMessage: error?.failureMessage ?? null,
          message: String(error?.message ?? error).slice(0, 500),
        };
        rebuildDiag.events = (await driver.compactionEvents().catch(() => [])).slice(eventsBefore);
        const failedSummary = error?.compactionId !== undefined || error?.compactionRecords !== undefined
          ? error
          : await driver.invoke("window.piDesktop.channels.invoke.sessionGet", { id: sessionId, messageLimit: 1 }).catch(() => null);
        const failedSession = failedSummary?.session ?? failedSummary ?? null;
        rebuildDiag.persistentCheckpoint = {
          compactionId: failedSummary?.compactionId ?? failedSession?.compaction?.id ?? null,
          compactionRecords: failedSummary?.compactionRecords ?? (failedSession?.compactions ?? []).length,
        };
        rebuildDiag.ms = Date.now() - rebuildStarted;
        throw error;
      }
      const { checkpoint, compaction: settledCompaction, compactionRecords: settledCompactionRecords, trigger } = rebuilt;
      rebuildDiag.trigger = trigger;
      rebuildDiag.accepted = { via: "slash-command", alias: "rebuild", commandId: trigger.commandId, slashedAt: trigger.slashedAt };
      rebuildDiag.checkpoint = checkpoint;
      rebuildDiag.events = (await driver.compactionEvents().catch(() => [])).slice(eventsBefore);
      rebuildDiag.persistentCheckpoint = {
        compactionId: settledCompaction?.id ?? null,
        compactionRecords: settledCompactionRecords ?? 0,
      };
      rebuildDiag.boundary = {
        requestedAtEpochMs: rebuildStarted,
        checkpointStartAtEpochMs: checkpoint.start?.at ?? null,
        checkpointEndAtEpochMs: checkpoint.end?.at ?? null,
        settledAtEpochMs: Date.now(),
      };
      rebuildDiag.modelRequestsDuringRebuild = fixture.totalRequests() - requestsBeforeRebuild;
      rebuildDiag.ms = Date.now() - rebuildStarted;
    }
    // ---- shared streaming helpers (legacy single turn + sustained loop) ----
    // Single-life exposure truth: opening registers the interval now
    // (end null while active); snapshot() includes the active segment, so
    // streaming analysis never misses the still-open panel. Closing stamps
    // that same interval — there is no second pushed-on-close array.
    const panelExposureTracker = createPanelExposureTracker();
    // Turn owning the next frozen exposure identity (legacy mode: 1).
    // Sustained sendTurn advances it; intervals freeze it at open.
    let currentExposureTurn = 1;
    const closePanelExposure = (atEpochMs) => panelExposureTracker.close(atEpochMs);
    const panelExposureSnapshot = () => panelExposureTracker.snapshot();
    const tabSwitchMs = [];
    let tabTraceSeq = 0;
    const retainTabTiming = (timing) => {
      if (!timing) return;
      tabTimingSamples.push(timing);
      if (tabTimingSamples.length > 512) {
        tabTimingDroppedCount += tabTimingSamples.length - 512;
        tabTimingSamples.splice(0, tabTimingSamples.length - 512);
      }
    };
    // Deliberate main-pane DIAGNOSTIC (explicit --card-diagnostic only;
    // never on by default in any mode): while a worker panel is active,
    // wheel the MAIN transcript scroller (real wheel input only; never
    // programmatic scroll-into-view / scrollTop writes) toward the newest
    // hv-task card until it actually intersects the viewport. Bounded,
    // recorded, non-fatal. Coverage gathered this way is labelled
    // diagnostic exposure in cardDiagnosticEvents — it is NOT natural
    // coverage and is never claimed as such. The card sampler itself
    // never scrolls.
    const cardDiagnosticEvents = [];
    // Bounded click-diagnostic retention: every opted-in record (rotation
    // and terminal) is kept verbatim (events are already capped at 24
    // scalars by the helper) and serialized with the result — including
    // on the failure path via result.performance — never summarized away.
    // (declared at runFull scope so the failure path can retain records too)
    const retainClickDiagnostic = (label, record) => {
      if (!record || typeof record !== "object") return;
      if (record.token && clickDiagnosticRecords.some((r) => r.token === record.token)) return;
      clickDiagnosticRecords.push({ label, ...record });
    };
    const exposeMainPaneCards = async (label) => {
      if (config.cardDiagnostic !== true) { cardDiagnosticEvents.push({ label, ok: false, reason: "diagnostic-not-opted-in", diagnostic: false }); return null; }
      const deadlineMs = config.cardDiagnosticMs ?? 30_000;
      const deadline = Date.now() + deadlineMs;
      let ticks = 0;
      let exposed = false;
      try {
        for (;;) {
          const probe = await driver.evaluate(`(() => {
            const scroller = document.querySelector('[data-scroll-owner="transcript"]');
            if (!scroller) return { scroller: false };
            const sr = scroller.getBoundingClientRect();
            const cards = Array.from(scroller.querySelectorAll(".tool-row.subagent-task[data-message-id]"));
            const last = cards[cards.length - 1] ?? null;
            let cardRect = null; let inViewport = false;
            if (last) {
              const r = last.getBoundingClientRect();
              cardRect = { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
              inViewport = r.bottom > sr.top && r.top < sr.bottom && r.right > 0 && r.left < window.innerWidth;
            }
            return { scroller: true, center: { x: sr.left + sr.width / 2, y: sr.top + sr.height / 2 }, cardCount: cards.length, cardRect, inViewport };
          })()`).catch(() => null);
          if (!probe?.scroller) break;
          exposed = probe.inViewport === true;
          if (exposed || ticks >= 60 || Date.now() >= deadline) break;
          await driver.realWheel(Math.round(probe.center.x), Math.round(probe.center.y), 600);
          ticks += 1;
          await new Promise((resolve) => setTimeout(resolve, 120));
        }
      } catch (error) {
        cardDiagnosticEvents.push({ label, ok: false, reason: String(error?.message ?? error).slice(0, 300), ticks });
        return null;
      }
      const event = { label, ok: exposed, ticks, deadlineMs, diagnostic: true, basis: "deliberate wheel exposure (explicit --card-diagnostic); not natural coverage" };
      cardDiagnosticEvents.push(event);
      return event;
    };
    // Gated renderer working-set scalar probe (sibling sampler): the
    // endpoint lazily imports only when window.__PI_WORKING_SET__ is set.
    // Setting that page global via CDP evaluate rides the audited,
    // accepted existing capture main-world trust model (same as the
    // __HSP_* harness globals) — no new trust is introduced. Set the gate
    // BEFORE the first probe, read scalars via the public preload
    // endpoint, cap samples, summarize at the end, and DELETE the flag on
    // every finish path (normal below; failure path in catch). Poll-time
    // values (incl. any active-session match boolean) are poll scalars
    // only — never per-frame truth for card eligibility.
    const workingSetSamples = [];
    let workingSetGateSet = false;
    const probeWorkingSetOnce = async (atMs) => {
      if (config.workingSetProbe !== true) return;
      try {
        if (!workingSetGateSet) {
          await driver.evaluate(`(() => { window.__PI_WORKING_SET__ = 1; return true; })()`);
          workingSetGateSet = true;
        }
        const value = await driver.evaluate(`window.__PI_DESKTOP__.getRendererWorkingSet(${JSON.stringify(sessionId)})`);
        if (workingSetSamples.length < 2048) workingSetSamples.push({ atMs, value });
      } catch (error) {
        if (workingSetSamples.length < 2048) workingSetSamples.push({ atMs, value: null, error: String(error?.message ?? error).slice(0, 300) });
      }
    };
    const clearWorkingSetGate = async () => {
      if (!workingSetGateSet) return;
      workingSetGateSet = false;
      await driver.evaluate(`(() => { delete window.__PI_WORKING_SET__; return true; })()`).catch(() => null);
    };
    // Successful-segment evidence per worker (identity-bound, from the
    // helper stamps after a real open). Only a non-failed, enabled segment
    // counts; this map feeds the all-worker terminal gate.
    const successfulOpensByWorker = new Map();
    // Successful-open count per worker, for access-kind classification
    // (first-expand / first-access-other-worker / hot-revisit). Read at
    // openWorkerTab entry BEFORE this attempt and incremented only
    // where successfulOpensByWorker is recorded below; a failed or
    // timeout attempt never advances it (missing stays missing).
    const successfulOpenCountsByWorker = new Map();
    const lastReadinessByWorker = new Map();
    // Sole readiness source for the rotator: DOM segment facts assessed by
    // the pure recorder assessor, bound to this worker's title. A worker
    // whose successful segment is not dispatched yet is NOT ready — the
    // rotator records it pending and moves on, without calling the helper
    // (no 0ms fake success, no 30s panel-ready timeout burn, no tabSwitch
    // sample). The helper title remains only the public click entry.
    const probeWorkerSegmentReadiness = async (index) => {
      const rows = await driver.evaluate(workerSegmentReadinessExpression()).catch(() => null);
      const assessment = rows && typeof rows === "object"
        ? assessWorkerSegmentReadiness(rows, workerTitle(index))
        : { ready: false, reason: "readiness-probe-error", segment: null, failedSegmentPresent: false };
      const result = { workerIndex: index, ...assessment };
      lastReadinessByWorker.set(index, result);
      return result;
    };
    const openWorkerTab = async (index) => {
      const accessKind = classifyTabAccessKind({
        workerIndex: index,
        successfulWorkerIndexes: [...successfulOpensByWorker.keys()],
      });
      const accessOrdinal = successfulOpenCountsByWorker.get(index) ?? 0;
      // Scoped test-only invoke/panel trace for THIS switch only. Install
      // precedes t0 so its CDP cost never lands in totalMs; read/cleanup
      // below follow the totalMs capture. Failure to install only marks
      // RPC coverage unavailable (see heavy-session-tab-timing.mjs); the
      // switch itself is unchanged.
      const tabTraceToken = `${TAB_TRACE_PREFIX}${Date.now()}_${++tabTraceSeq}`;
      // Install returns {invoke, observer} independently: a frozen
      // contextBridge refuses invoke wrapping but panel marks still work.
      // Only an object result means a trace record exists to read/clean.
      const tabTraceInstall = await driver.evaluate(tabTraceInstallScript(tabTraceToken, workerTitle(index))).catch(() => null);
      const tabTraceAttempted = tabTraceInstall !== null && typeof tabTraceInstall === "object";
      const tabTraceInvokeInstalled = tabTraceInstall?.invoke === true;
      const t0 = Date.now();
      // Bounded decomposition at existing public seams only: the shared
      // helper performs the one dock-row resolve (title-boundary check)
      // first and stamps resolve-start/resolve-done around it; the runner
      // derives resolveMs/dockPresent from those stamps instead of paying
      // for a second identical evaluate inside totalMs, then runs the
      // helper itself with an optional
      // phase observer (additive, default behavior unchanged) so expand /
      // stable-wait / pointer-call / panel-wait durations are measured at
      // helper seams. totalMs still must never be reported as a pure
      // render/click stall; pointer delivery inside CDP remains NOT
      // MEASURED. panelWaitMs (panel-wait-start->panel-found) measures
      // PRESENCE of some subagent panel only — the legacy seam, NOT
      // identity readiness and NOT Host latency. panelReadyMs
      // (panel-ready-start->panel-ready) is the identity-bound wait for
      // the EXPECTED worker (verified title text + not loading/error +
      // hydration), via the opt-in readyCheck; it still says nothing
      // about Host queue/store durations, which are NOT MEASURED.
      const stamps = [];
      const observer = (event) => { stamps.push(event); };
      let openResult = null;
      let openError = null;
      try {
        openResult = await openSubagentTabByTitle(driver, workerTitle(index), {
          observer,
          ...(config.clickDiagnostic === true ? { clickDiagnostic: true } : {}),
          readyCheck: {
            titleText: workerTitle(index),
            timeoutMs: 30_000,
            panelProbe: (d) => d.evaluate(workerPanelProbeExpression()),
            isReady: (state, title) => assessPanelReady(state, title).ready,
          },
        });
      } catch (error) {
        openError = error;
      }
      const ms = Date.now() - t0;
      const atMs = Date.now();
      // Read/restore the scoped trace AFTER totalMs is captured (cost
      // excluded from the sample); cleanup runs even when the read fails.
      // The bracket width (read evaluate round-trip) bounds the
      // renderer->harness clock-placement uncertainty for overlap classes.
      let tabTraceRead = null;
      let tabTraceCleaned = null;
      let tabTraceCleanedAttempts = 0;
      let tabTraceUncertaintyMs = 0;
      if (tabTraceAttempted) {
        const traceReadStart = Date.now();
        try {
          tabTraceRead = await driver.evaluate(tabTraceReadScript(tabTraceToken)).catch(() => null);
        } finally {
          tabTraceUncertaintyMs = Date.now() - traceReadStart;
          // Cleanup is retried once: a missing/remaining response must
          // not silently leave the in-page trace installed. If both
          // attempts fail, assessTabTrace flags it as unconfirmed.
          for (let attempt = 0; attempt < 2; attempt += 1) {
            tabTraceCleanedAttempts += 1;
            tabTraceCleaned = await driver.evaluate(tabTraceCleanupScript(tabTraceToken)).catch(() => null);
            if (tabTraceCleaned && tabTraceCleaned.remaining === false) break;
          }
        }
      }
      const at = (phase) => stamps.find((s) => s.phase === phase)?.atMs ?? null;
      const between = (a, b) => {
        const from = at(a);
        const to = at(b);
        return from !== null && to !== null && to >= from ? to - from : null;
      };
      const stableReady = stamps.find((s) => s.phase === "stable-ready") ?? null;
      // Final outcome is decided AFTER identity validation: a
      // panel-ready sample whose opened identity mismatches the
      // expected segment, or whose post-open probe yields no frozen
      // tab id, is an ERROR sample — it must never enter the success
      // timing groups or the tabSwitchMs budget array. All of this
      // still runs after the totalMs capture above, so legacy totalMs
      // caliber is unchanged; only outcome finalisation moves here.
      let finalOutcome = openError ? "error" : openResult ? (openResult.panelReady === true ? "ready" : "timeout") : "unknown";
      let validationError = openError ?? (openResult?.panelReady === false ? new Error(`panel-ready-timeout:${workerTitle(index)} tabLabel=${openResult?.panelState?.tabLabel ?? "null"}`) : null);
      const openedIdentity = stableReady?.identity ?? null;
      const readySegment = lastReadinessByWorker.get(index)?.segment ?? null;
      let frozenTabId = null;
      if (!validationError && finalOutcome === "ready") {
        if (openedIdentity && readySegment) {
          const messageMismatch = openedIdentity.messageId && readySegment.messageId && openedIdentity.messageId !== readySegment.messageId;
          const dockMismatch = openedIdentity.dockRowKey && readySegment.dockRowKey && openedIdentity.dockRowKey !== readySegment.dockRowKey;
          if (messageMismatch || dockMismatch) {
            validationError = new Error(`open-identity-mismatch:${workerTitle(index)} expected segment ${JSON.stringify(readySegment)} opened ${JSON.stringify({ messageId: openedIdentity.messageId ?? null, dockRowKey: openedIdentity.dockRowKey ?? null })}`);
          }
        }
        if (!validationError) {
          const postOpenState = await driver.evaluate(workerPanelProbeExpression()).catch(() => null);
          frozenTabId = postOpenState?.activeTabId ?? openResult?.panelState?.activeTabId ?? null;
          if (!frozenTabId) {
            validationError = new Error(`open-tab-id-unverified:${workerTitle(index)} panel reported no active tab id after ready`);
          }
        }
        if (validationError) finalOutcome = "error";
      }
      // resolveMs/dockPresent are derived from the helper's own
      // resolve stamps (the single remaining evaluate, still inside
      // totalMs between t0 and the totalMs capture above). Missing or
      // unknown (evaluate-failed) stamps stay null, never 0/false.
      const resolveDoneStamp = stamps.find((s) => s.phase === "resolve-done") ?? null;
      const resolveMs = between("resolve-start", "resolve-done");
      const dockPresent = resolveDoneStamp?.dockRow === true ? true : resolveDoneStamp?.dockRow === false ? false : null;
      const tabProbe = {
        atMs, workerIndex: index, totalMs: ms, resolveMs, dockPresent,
        phases: {
          expandMs: between("expand-start", "expand-done"),
          stableWaitMs: between("stable-wait-start", "stable-ready"),
          settleWaitMs: between("stable-wait-start", "settle-done"),
          stableMs: between("settle-done", "stable-ready"),
          pointerMs: between("pointer-call", "pointer-done"),
          panelWaitMs: between("panel-wait-start", "panel-found"),
          panelReadyMs: between("panel-ready-start", openResult?.panelReady === true ? "panel-ready" : "panel-ready-timeout"),
        },
        panelReady: openResult ? openResult.panelReady === true : null,
        phaseMeta: {
          tabLabel: openResult?.panelState?.tabLabel ?? null,
          hydrationState: openResult?.panelState?.hydrationState ?? null,
          loadedCount: openResult?.panelState?.loadedCount ?? null,
          mountedCount: openResult?.panelState?.mountedCount ?? null,
          surface: stableReady?.surface ?? stamps.find((s) => s.phase === "resolve-done")?.surface ?? null,
          rect: stableReady?.rect ?? null,
          hitOk: stableReady?.hitOk ?? null,
          disabled: stableReady?.disabled ?? null,
          outcome: stableReady?.outcome ?? null,
          hitChain: stableReady?.hitChain ?? null,
          identity: stableReady?.identity ?? null,
          sigTrail: stableReady?.sigTrail ?? null,
          clickDiagnostic: openResult?.clickDiagnostic ?? stamps.find((s) => s.phase === "click-diagnostic")?.clickDiagnostic ?? null,
          dockPresent: dockPresent === true ? true : dockPresent === false ? false : null,
        },
          error: validationError ? String(validationError?.message ?? validationError).slice(0, 400) : openResult?.panelReady === false ? "panel-ready-timeout" : null,
      };
      // P0 decomposition (diagnostic only; legacy phases/totalMs above and
      // the tabSwitchMs budget push below are untouched). Segments are
      // consecutive between present stamps, so harness setup/CDP,
      // stabilization, any-panel presence and identity readiness never
      // double-count, and inter-landmark time stays unattributed.
      const tabTiming = buildTabSwitchTiming({
        startMs: t0,
        endMs: atMs,
        totalMs: ms,
        // No runner-side resolve segment: the single helper resolve is
        // the resolveStart>resolveDone segment (legacy samples that carry
        // runner stamps keep their runnerResolve segment in the model).
        runnerResolveStartMs: null,
        runnerResolveEndMs: null,
        stamps,
        panelReady: openResult ? openResult.panelReady === true : null,
        sampleOutcome: finalOutcome,
        clickDiagnosticEnabled: config.clickDiagnostic === true,
        accessKind,
        workerIndex: index,
        accessOrdinal,
      });
      tabTiming.rpc = assessTabTrace({
        invokeInstalled: tabTraceInvokeInstalled,
        cleaned: tabTraceCleaned,
        cleanedAttempts: tabTraceCleanedAttempts,
        read: tabTraceRead,
        activationWindowMs: { startMs: tabTiming.landmarks.pointerCall, endMs: tabTiming.landmarks.panelReadyEnd, targetPoint: stableReady?.rect ? { x: stableReady.rect.x, y: stableReady.rect.y } : null },
        pointerDoneMs: tabTiming.landmarks.pointerDone,
        uncertaintyMs: tabTraceUncertaintyMs,
      });
      // Bounded diagnostic-only click -> target-present/ready spans from
      // the SAME trace (no new CDP call, no new instrumentation): the
      // accepted trusted click is assessTabTrace's dispatch identity and
      // the marks are its observer stamps. Pre-click/negative/missing/
      // unconfirmed-cleanup spans reject to null inside assessTargetTiming.
      // Independent of the full journey/500ms gate; neither span is a
      // React commit nor paint.
      tabTiming.rpc.targetTiming = assessTargetTiming({ trace: tabTiming.rpc, read: tabTraceRead });
      tabProbe.timing = tabTiming;
      tabProbe.accessKind = tabTiming.accessKind;
      tabProbe.accessOrdinal = tabTiming.accessOrdinal;
      tabProbe.dispatch = tabTiming.rpc?.dispatch ?? null;
      tabProbe.clickSurface = tabTiming.clickSurface;
      retainTabTiming(tabTiming);
      // One exact payload, two sinks: sustained accumulation (unchanged)
      // or the standard-mode list serialized into the existing
      // performance.panelSamples field below. No new timing is taken here.
      if (sustainedStateRef?.acc) sustainedStateRef.acc.recordTabProbe(atMs, tabProbe);
      else standardTabProbes.push(tabProbe);
      retainClickDiagnostic(`rotation-worker-${index}`, openResult?.clickDiagnostic ?? stamps.find((s) => s.phase === "click-diagnostic")?.clickDiagnostic ?? null);
      // Throw only AFTER the sample/probe above are retained with
      // their final outcome (validationError covers helper error,
      // panel-ready timeout, identity mismatch and unverified tab
      // id); exposure/success evidence below runs only on ready.
      if (validationError) throw validationError;
      tabSwitchMs.push(ms);
      panelExposureTracker.open(workerKey(index), Date.now(), {
        turn: currentExposureTurn,
        messageId: openedIdentity?.messageId ?? readySegment?.messageId ?? null,
        dockRowKey: openedIdentity?.dockRowKey ?? readySegment?.dockRowKey ?? null,
        dockDelegationId: openedIdentity?.dockDelegationId ?? readySegment?.dockDelegationId ?? null,
        activeTabId: frozenTabId,
      });
      // Record identity-bound successful-open evidence for the terminal
      // all-worker sweep: helper stamp identity wins, readiness segment
      // is the fallback; a failed/disabled segment never counts (the
      // helper press-disabled guard already refuses to open those).
      {
        const identity = stableReady?.identity ?? null;
        const seg = lastReadinessByWorker.get(index)?.segment ?? null;
        const evidence = {
          workerIndex: index,
          messageId: identity?.messageId ?? seg?.messageId ?? null,
          dockRowKey: identity?.dockRowKey ?? seg?.dockRowKey ?? null,
          dockDelegationId: identity?.dockDelegationId ?? seg?.dockDelegationId ?? null,
          outcome: stableReady?.outcome ?? seg?.outcome ?? null,
          disabled: stableReady?.disabled ?? seg?.disabled ?? null,
          panelReady: true,
          activeTabId: frozenTabId,
          openedAtMs: Date.now(),
          tabMs: ms,
        };
        if (evidence.outcome !== "failed" && evidence.disabled !== true) {
          successfulOpensByWorker.set(index, evidence);
          successfulOpenCountsByWorker.set(index, (successfulOpenCountsByWorker.get(index) ?? 0) + 1);
          // Single settlement entry: EVERY successful open (rotation or
          // terminal sweep via this shared path) clears rotator pending
          // immediately; the returned snapshot mirrors into sustainedState.
          if (rotatorRef) sustainedStateRef.rotatorPendingEntries = rotatorRef.recordSuccess(index, evidence);
        }
      }
      return ms;
    };
    const inputMs = [];
    let inputProbeError = null;
    const probeInputOnce = async () => {
      const probeText = "hvprobe";
      const t0 = Date.now();
      await driver.evaluate(`(() => {
        const composers = Array.from(document.querySelectorAll('.composer-input[contenteditable="true"]'));
        const main = composers.find((el) => !el.closest('[data-testid="work-panel"]')) ?? composers[0];
        if (!main) throw new Error("no composer");
        main.focus();
        document.execCommand("selectAll", false, null);
        if (!document.execCommand("insertText", false, ${JSON.stringify(probeText)})) throw new Error("insertText refused");
        return true;
      })()`);
      await waitFor(async () => {
        const text = await driver.evaluate(
          `Array.from(document.querySelectorAll('.composer-input[contenteditable="true"]')).map((el) => el.textContent || "").join("\\n")`,
        ).catch(() => "");
        return String(text).includes(probeText);
      }, 30_000, "probe text visible in a composer");
      const ms = Date.now() - t0;
      inputMs.push(ms);
      // Clear the probe draft (unmeasured harness cleanup) so a following
      // repeated turn never prompts with probe residue.
      await driver.evaluate(`(() => {
        const composers = Array.from(document.querySelectorAll('.composer-input[contenteditable="true"]'));
        const main = composers.find((el) => !el.closest('[data-testid="work-panel"]')) ?? composers[0];
        if (main) { main.focus(); document.execCommand("selectAll", false, null); document.execCommand("delete", false, null); }
        return true;
      })()`).catch(() => null);
      return ms;
    };

    // Trusted-input DIAGNOSTIC wrapper (standard mode only, called
    // ONCE in the idle tail after root turn idle — see call site).
    // The probe itself lives in heavy-session-input-diagnostic.mjs:
    // it refuses unless the main composer is verified focused and
    // empty, binds that element as the only accepted input target,
    // sends real CDP Input.insertText under a short timeout, and
    // throws (sample attached) unless listener + draft cleanup are
    // confirmed. This wrapper records the sample either way and
    // re-surfaces the error in result.phases — never swallowed, and
    // never touching inputMs / the legacy 100ms budget sample.
    // Sustained mode never calls this (its probeInputOnce stays the
    // only per-rotation input sample; sustained load unchanged).
    const probeInputDiagnosticOnce = async () => {
      const token = `${TAB_TRACE_PREFIX}inputDiag_${Date.now()}_${++tabTraceSeq}`;
      try {
        const sample = await runInputDiagnostic(driver, { token });
        inputDiagnosticSamples.push(sample);
        return sample;
      } catch (error) {
        if (error?.sample) inputDiagnosticSamples.push(error.sample);
        result.phases.inputDiagnosticError = String(error?.message ?? error).slice(0, 400);
        throw error;
      }
    };

    // ---- sustained state (inert unless config.sustained) ----
    const sustainedState = sustained ? {
      startMs: Date.now(),
      acc: null,
      pendingWrites: [],
      pendingReceipts: [],
      pendingUncoveredChunks: [],
      visibleAcc: {},
      tokensByWorker: tokensByWorker,
      turnReports: [],
      allChunks: [],
      allReceiptTimes: [],
      frameGaps: [],
      longtaskCount: 0,
      baseline: null,
      terminal: null,
      awayBackEvents: [],
      stopAttempt: null,
      droppedChunkRows: 0,
      drainError: null,
      tripwire: null,
      pollError: null,
      lastWriteAt: null,
      lastReceiptAt: null,
      receiptCount: 0,
      emittedBaseline: null,
      writeBaseline: 0,
      awayBackDone: false,
      cardReceipts: [],
      cardDroppedReceipts: 0,
      cardSamples: [],
      panelSamples: [],
      panelSamplesDropped: 0,
      panelDroppedInPage: 0,
      panelDroppedSeen: 0,
      frameStampsAcc: [],
      frameStampsDropped: 0,
      framesTruncatedBeforePerfMs: null,
      cardDroppedSamples: 0,
      awayIntervals: [],
      receiptSeq: 0,
    } : null;
    sustainedStateRef = sustainedState;
    if (sustainedState) {
      sustainedState.acc = createSustainedAccumulator({ startMs: sustainedState.startMs, windowMs: config.windowMs });
    }
    const hostSummary = async () => {
      const detail = await driver.invoke("window.piDesktop.channels.invoke.sessionGet", { id: sessionId, messageLimit: 1 });
      const summary = detail?.session ?? detail;
      return { messageCount: summary?.messageCount ?? null, ...nativeByteStats(paths.dataDir, sessionId) };
    };
    const pollOnce = async (turn, phase) => {
      const atMs = Date.now();
      let host = null; let hostError = null;
      try { host = await hostSummary(); } catch (error) { hostError = error; }
      const probe = await driver.evaluate(sustainedProbeExpression()).catch(() => null);
      await probeWorkingSetOnce(atMs);
      const snap = buildPollSnapshot({ atMs, turn, host, hostError, fixtureStats: fixture.stats(), probe });
      sustainedState.acc.recordSnapshot(snap);
      if (!sustainedState.baseline) sustainedState.baseline = snap;
      sustainedState.terminal = snap;
      return snap;
    };
    const drainAndAnalyze = async (force = false) => {
      try {
        const drained = await driver.evaluate(sustainedDrainExpression()).catch(() => null);
        if (drained) {
          const drainedReceipts = drained.receipts ?? [];
          sustainedState.pendingReceipts.push(...drainedReceipts);
          sustainedState.receiptCount += drainedReceipts.length;
          for (const r of drainedReceipts) {
            if (typeof r.receivedAtEpochMs === "number") sustainedState.lastReceiptAt = Math.max(sustainedState.lastReceiptAt ?? 0, r.receivedAtEpochMs);
          }
          const gaps = [];
          const frames = drained.frames ?? [];
          for (let i = 1; i < frames.length; i += 1) gaps.push(frames[i] - frames[i - 1]);
          sustainedState.frameGaps.push(...gaps);
          sustainedState.frameStampsAcc.push(...frames);
          if (sustainedState.frameStampsAcc.length > 20_000) {
            const dropCount = sustainedState.frameStampsAcc.length - 20_000;
            const lastDropped = sustainedState.frameStampsAcc[dropCount - 1];
            sustainedState.frameStampsAcc.splice(0, dropCount);
            sustainedState.frameStampsDropped += dropCount;
            if (typeof lastDropped === "number") sustainedState.framesTruncatedBeforePerfMs = lastDropped;
          }
          sustainedState.longtaskCount += (drained.longtasks ?? []).filter((t) => t.startPerfMs >= 0).length;
          sustainedState.acc.recordFrames(Date.now(), gaps, (drained.longtasks ?? []).filter((t) => t.startPerfMs >= 0).length);
          // Task-card scalars: parse message_end receipts once, retain
          // bounded scalars only (no payload lifetime); accumulate card/
          // panel samples with the runner-side selected-session stamp.
          const seqBase = sustainedState.receiptSeq;
          sustainedState.receiptSeq = typeof drained.receiptSeqTotal === "number" ? drained.receiptSeqTotal : sustainedState.receiptSeq + drainedReceipts.length;
          for (let ri = 0; ri < drainedReceipts.length; ri += 1) {
            const raw = drainedReceipts[ri];
            if (raw.type !== "message_end") continue;
            const parsed = parseMessageEndReceipt(raw);
            if (!parsed) continue;
            if (sustainedState.cardReceipts.length >= 4096) { sustainedState.cardDroppedReceipts += 1; continue; }
            sustainedState.cardReceipts.push({
              ...parsed,
              receiptIndex: typeof raw.receiptSeq === "number" ? raw.receiptSeq : seqBase + ri,
              receivedAtEpochMs: raw.receivedAtEpochMs ?? null,
              receivedAtPerfMs: raw.receivedAtPerfMs ?? null,
              envelopeTs: raw.envelopeTs ?? null,
            });
          }
          // Samples keep their own page epoch stamps; selected-session
          // attribution happens at analysis via awayIntervals
          // (applyAwayIntervals) — never stamped at drain time.
          for (const cs of drained.cards ?? []) {
            if (sustainedState.cardSamples.length >= 8192) { sustainedState.cardDroppedSamples += 1; continue; }
            sustainedState.cardSamples.push({ ...cs });
          }
          for (const ps of drained.panelSamples ?? []) {
            sustainedState.panelSamples.push(ps);
            if (sustainedState.panelSamples.length > 2048) {
              const droppedOldest = sustainedState.panelSamples.splice(0, sustainedState.panelSamples.length - 2048);
              sustainedState.panelSamplesDropped += droppedOldest.length;
            }
          }
          const pagePanelDroppedNow = typeof drained.panelDroppedTotal === "number" ? drained.panelDroppedTotal : 0;
          sustainedState.panelDroppedInPage += Math.max(0, pagePanelDroppedNow - (sustainedState.panelDroppedSeen ?? 0));
          sustainedState.panelDroppedSeen = pagePanelDroppedNow;
          const pageDroppedNow = typeof drained.cardDroppedTotal === "number" ? drained.cardDroppedTotal : 0;
          sustainedState.cardDroppedSamples += Math.max(0, pageDroppedNow - (sustainedState.cardDroppedSeen ?? 0));
          sustainedState.cardDroppedSeen = pageDroppedNow;
        }
        const visibleNow = await driver.evaluate(`window.__HSP_VISIBLE__ || {}`).catch(() => ({}));
        Object.assign(sustainedState.visibleAcc, visibleNow ?? {});
        // Late-visibility settlement (before the final finalize boundary):
        // chunks analyzed in an earlier batch as eligible-uncovered may
        // become visible only now (panel rotated back after the batch
        // grace cutoff). Update their rows + accumulator exactly once;
        // tokens never seen stay uncovered and fail closed.
        if (sustainedState.pendingUncoveredChunks?.length) {
          const lateUpdates = [];
          for (const chunk of sustainedState.pendingUncoveredChunks) {
            const visibleAtPerfMs = sustainedState.visibleAcc[chunk.token];
            if (typeof visibleAtPerfMs !== "number" || typeof chunk.receiptAtPerfMs !== "number") continue;
            if (visibleAtPerfMs < chunk.receiptAtPerfMs) continue; // misattributed receipt guard, as in analyzeChunks
            // Claim separation at settlement: visibility arriving after
            // the panel closed/switched away is a revisit upper bound,
            // never continuous current-display evidence. Same identity /
            // follow proof as analyzeChunks, over the one panel-state
            // timeline; no second truth is introduced here.
            const rawMs = Math.round(visibleAtPerfMs - chunk.receiptAtPerfMs);
            const snapshot = panelExposureSnapshot();
            const interval = typeof chunk.exposureIndex === "number" ? snapshot[chunk.exposureIndex] : undefined;
            const visibleEpochMs = typeof epochToPerfOffsetMs === "number" ? visibleAtPerfMs + epochToPerfOffsetMs : null;
            const workerIdx = Number.parseInt(String(chunk.workerKey ?? "").replace(/^HVW/, ""), 10);
            const expectedTitle = Number.isFinite(workerIdx) ? workerTitle(workerIdx) : null;
            // Frozen interval identity (same shared helper as
            // analyzeChunks) — the current-turn ledger may already
            // describe a newer generation and must never re-judge
            // this token. undefined = legacy interval (text fallback).
            const frozenTabId = frozenTabIdOf(interval);
            const samples = sustainedState.panelSamples ?? [];
            const strictPanel = samples.length > 0 && Boolean(expectedTitle);
            const identityText = (s) => [s?.header, s?.ancestry, s?.tabLabel].filter((v) => typeof v === "string").join(" ");
            const identityAt = (s) => Boolean(s && expectedTitle && textHasTitle(identityText(s), expectedTitle));
            let vState = null;
            for (const s of samples) { if (typeof s?.atPerfMs === "number" && s.atPerfMs <= visibleAtPerfMs) vState = s; else if (typeof s?.atPerfMs === "number" && s.atPerfMs > visibleAtPerfMs) break; }
            const between = samples.filter((s) => typeof s?.atEpochMs === "number" && s.atEpochMs > chunk.providerWriteAtEpochMs && (visibleEpochMs === null || s.atEpochMs <= visibleEpochMs));
            const otherTitles = Array.from({ length: config.workers }, (_, i) => workerTitle(i + 1)).filter((t) => t !== expectedTitle);
            const provenOther = (s) => Boolean(s && (!panelTabMatches(s, frozenTabId) || otherTitles.some((t) => textHasTitle(identityText(s), t))));
            const closedBeforeVisible = Boolean(interval && interval.endEpochMs !== null && interval.endEpochMs !== undefined && visibleEpochMs !== null && visibleEpochMs > interval.endEpochMs);
            let observationClass;
            let deadlineMissed = false;
            let receiptToSwitchOutMs = null;
            if (strictPanel && frozenTabId === null) {
              // Frozen identity with missing tab id: fail closed,
              // same precedence as analyzeChunks.
              observationClass = "identity-unverified";
            }
            else if (strictPanel && (closedBeforeVisible || between.some(provenOther))) {
              // Same deadline split as analyzeChunks: switch-out is the
              // earlier of interval close (epoch->perf) and the first
              // proven-other sample, measured from this chunk's receipt.
              const endPerfMs = interval?.endEpochMs !== null && interval?.endEpochMs !== undefined && typeof epochToPerfOffsetMs === "number" ? interval.endEpochMs - epochToPerfOffsetMs : null;
              const firstOther = between.find((s) => provenOther(s) && typeof s?.atPerfMs === "number");
              const switchCands = [endPerfMs, firstOther?.atPerfMs].filter((v) => typeof v === "number" && (visibleEpochMs === null || v <= visibleEpochMs));
              const switchOutPerfMs = switchCands.length ? Math.min(...switchCands) : null;
              receiptToSwitchOutMs = switchOutPerfMs !== null ? switchOutPerfMs - chunk.receiptAtPerfMs : null;
              if (receiptToSwitchOutMs !== null && receiptToSwitchOutMs > RECEIPT_VISIBLE_DEADLINE_MS) {
                observationClass = "continuous";
                deadlineMissed = true;
              } else if (receiptToSwitchOutMs !== null) observationClass = "observation-interrupted";
              else observationClass = "revisit-upper-bound";
            }
            else if (strictPanel && !panelTabMatches(vState, frozenTabId)) observationClass = "identity-unverified";
            else if (strictPanel && !identityAt(vState)) observationClass = "identity-unverified";
            else if (strictPanel && (vState.atBottom !== true || vState.loading || vState.error || between.some((s) => identityAt(s) && s.atBottom === false))) observationClass = "history-reading";
            else observationClass = "continuous";
            // Refresh the provisional visibility verdict on late
            // settlement (same shared helper + current frame stamps and
            // retention horizon, incl scan counts) — never stale.
            const refreshedVisibilityObservation = visibilityObservationFor({
              receiptPerfMs: chunk.receiptAtPerfMs,
              receiptToSwitchOutMs,
              observationClass,
              deadlineMissed,
              visibleAtPerfMs,
              rawReceiptToVisibleMs: rawMs,
              framesPerfMs: sustainedState.frameStampsAcc,
              framesTruncatedBeforePerfMs: sustainedState.framesTruncatedBeforePerfMs,
            });
            chunk.visibilityObservation = refreshedVisibilityObservation;
            const switchOuts = visibleEpochMs !== null ? snapshot.filter((iv) => iv.startEpochMs > chunk.providerWriteAtEpochMs && iv.startEpochMs <= visibleEpochMs).length : 0;
            chunk.visibleAtPerfMs = visibleAtPerfMs;
            chunk.observationClass = observationClass;
            chunk.deadlineMissed = deadlineMissed;
            chunk.receiptToSwitchOutMs = receiptToSwitchOutMs;
            chunk.revisitUpperBoundMs = observationClass === "revisit-upper-bound" || observationClass === "observation-interrupted" ? rawMs : null;
            chunk.receiptToVisibleMs = observationClass === "continuous" && !deadlineMissed ? rawMs : null;
            lateUpdates.push({ token: chunk.token, providerWriteAtEpochMs: chunk.providerWriteAtEpochMs, receiptToVisibleMs: rawMs, workerKey: chunk.workerKey, observationClass, deadlineMissed, receiptToSwitchOutMs, revisitUpperBoundMs: rawMs, switchOuts, actualPanelId: vState ? (vState.activeTabId ?? vState.tabLabel ?? vState.header ?? null) : null, visibleAtPerfMs, receiptAtPerfMs: chunk.receiptAtPerfMs, receiptAtEpochMs: chunk.receiptAtEpochMs ?? null, exposureIndex: chunk.exposureIndex ?? null, visibilityObservation: refreshedVisibilityObservation, visibilityVerdict: refreshedVisibilityObservation.verdict });
          }
          if (lateUpdates.length) sustainedState.acc.applyLateVisible(lateUpdates);
          sustainedState.pendingUncoveredChunks = sustainedState.pendingUncoveredChunks.filter((c) => c.receiptToVisibleMs === null && !c.deadlineMissed && (c.observationClass === undefined || c.observationClass === "continuous"));
        }
        const fw = fixture.drainWrites();
        if (fw.tripwire) sustainedState.tripwire = fw.tripwire;
        if (fw.writes.length) {
          sustainedState.pendingWrites.push(...fw.writes);
          for (const w of fw.writes) sustainedState.lastWriteAt = Math.max(sustainedState.lastWriteAt ?? 0, w.at);
        }
        sustainedState.acc.recordWrites(fw.writes);
        const cutoff = force ? Infinity : Date.now() - Math.max(5_000, (config.rotateMs ?? 5_000) + 10_000);
        const ready = [];
        while (sustainedState.pendingWrites.length && sustainedState.pendingWrites[0].at <= cutoff) ready.push(sustainedState.pendingWrites.shift());
        if (ready.length) {
          const analyzed = analyzeChunks({
            writes: ready,
            receipts: sustainedState.pendingReceipts,
            visible: sustainedState.visibleAcc,
            tokensByWorker: sustainedState.tokensByWorker,
            panelExposureIntervals: panelExposureSnapshot(),
            awayIntervals: sustainedState.awayIntervals,
            epochToPerfOffsetMs,
            panelStates: sustainedState.panelSamples,
            workerTitlesByKey: Object.fromEntries(Array.from({ length: config.workers }, (_, i) => [workerKey(i + 1), workerTitle(i + 1)])),
            framesPerfMs: sustainedState.frameStampsAcc,
            framesTruncatedBeforePerfMs: sustainedState.framesTruncatedBeforePerfMs,
          });
          // Provisional eligible-unobserved chunks (with a receipt to
          // measure against) stay pending for late-visibility settlement
          // at the next drains; missing-receipt chunks can never settle
          // and remain uncovered identities in the accumulator.
          for (const c of analyzed) {
            if (c.eligible && !c.deadlineMissed && c.receiptToVisibleMs === null && typeof c.receiptAtPerfMs === "number") {
              sustainedState.pendingUncoveredChunks.push(c);
            }
          }
          if (sustainedState.pendingUncoveredChunks.length > 4096) {
            sustainedState.pendingUncoveredChunks.splice(0, sustainedState.pendingUncoveredChunks.length - 4096);
          }
          sustainedState.allChunks.push(...analyzed);
          if (sustainedState.allChunks.length > 20_000) {
            const dropped = sustainedState.allChunks.length - 20_000;
            sustainedState.allChunks.splice(0, dropped);
            sustainedState.droppedChunkRows += dropped;
          }
          sustainedState.acc.recordChunks(analyzed);
          // Receipts older than every pending write have served their matching.
          const oldestPendingAt = sustainedState.pendingWrites.length ? sustainedState.pendingWrites[0].at : Infinity;
          sustainedState.pendingReceipts = sustainedState.pendingReceipts.filter((r) => (r.receivedAtEpochMs ?? 0) >= oldestPendingAt - 60_000);
        }
      } catch (error) {
        sustainedState.drainError = String(error?.message ?? error).slice(0, 400);
      }
    };

    const requestsBefore = fixture.totalRequests();
    if (sustainedState) {
      sustainedState.emittedBaseline = { ...fixture.counters.emittedByWorker };
      sustainedState.completionReason = null;
      sustainedState.loopElapsedMs = null;
      await pollOnce(0, "pre-prompt").catch(() => null);
      sustainedState.writeBaseline = fixture.stats().writes;
      await driver.evaluate(`(() => { window.__HSP_DONE__ = false; return true; })()`).catch(() => null);
    }
    const promptAt = Date.now();
    result.phases.promptAtEpochMs = promptAt;

    // Downstream capture variables, unified across modes. Legacy fills
    // them from the wholesale post-turn arrays; sustained fills them from
    // drained scalars + accumulated analyzed chunks (bounded retention).
    let receipts = [];
    let visible = {};
    let frames = [];
    let panelSamplesStandard = [];
    let panelDroppedStandard = 0;
    let longtasks = [];
    let settlePhaseMs = null;
    let lastWriteAt = promptAt;
    let sustainedLoopResult = null;

    if (!sustained) {
      await driver.sendPrompt(`${TRIGGER} dispatch ${config.workers} heavy workers`);
      // First worker request proves the trigger reached the runtime; open
      // its tab while pacing keeps it streaming.
      await fixture.waitForRequest(
        (r) => personaOf(r) === "worker",
        "first worker model request",
        90_000,
        requestsBefore,
      );
      await openWorkerTab(1);
      await exposeMainPaneCards("legacy-first-worker").catch(() => null);
      await probeWorkingSetOnce(Date.now());
      try { await probeInputOnce(); } catch (error) {
        inputProbeError = String(error?.message ?? error).slice(0, 400);
      }
      result.phases.inputProbeError = inputProbeError;
      if (config.workers >= 2) {
        await openWorkerTab(2).catch(() => null);
        await openWorkerTab(1).catch(() => null);
      }
      await driver.waitForIdle(sessionId, "root turn idle");
      // Trusted-input diagnostic in the idle tail: the turn is over
      // and workers are done, so this insertion cannot perturb any
      // measured streaming/load phase. Error is already recorded in
      // result.phases.inputDiagnosticError by the wrapper; the run's
      // own verdict/budgets are unaffected (diagnostic only).
      await probeInputDiagnosticOnce().catch(() => null);
    } else {
      // Active-duration clock starts at loop entry (after seed/rebuild),
      // so the planned sustainedMs is ACTIVE streaming time, not setup.
      sustainedState.startMs = Date.now();
      sustainedState.acc = createSustainedAccumulator({ startMs: sustainedState.startMs, windowMs: config.windowMs });
      sustainedState.baseline = null;
      sustainedState.terminal = null;
      await pollOnce(0, "pre-prompt").catch(() => null);
      // Sustained: repeated bounded turns on the same real path. Each turn
      // is the proven root->workers->DONE->root-final cycle; turn-scoped
      // tokens are installed before prompt N>1. Polls + exposure rotation
      // run concurrently while the turn streams (runSustainedLoop).
      const rotator = createExposureRotator({
        workerCount: config.workers,
        readiness: (i) => probeWorkerSegmentReadiness(i),
        openWorkerTab: (i) => openWorkerTab(i),
        probeInput: probeInputOnce,
        inputEveryRotations: 1,
        onEvent: (e) => {
          if (e.type === "tab") sustainedState.acc.recordTabSwitch(e.atMs, e.ms, e.error == null);
          if (e.type === "pending") {
            // Readiness != interaction: a pending worker is counted here,
            // never recorded as a tab switch (no 0ms, no timing sample).
            sustainedState.pendingWorkerEvents = (sustainedState.pendingWorkerEvents ?? 0) + 1;
            sustainedState.rotatorPendingEntries = rotator.pendingEntries();
          }
          if (e.type === "input") sustainedState.acc.recordInput(e.atMs, e.ms, e.error == null);
        },
      });
      result.phases.sustainedRotator = rotator;
      rotatorRef = rotator;
      let turnRequestsBefore = requestsBefore;
      // Rotation runs on its own cadence (independent of the poll loop):
      // short turns settle before the first poll tick, which would starve
      // exposure/input sampling entirely. One rotation at a time.
      let rotating = false;
      const rotateTimer = setInterval(() => {
        if (rotating) return;
        rotating = true;
        rotator.next(Date.now()).catch(() => null).finally(() => { rotating = false; });
      }, config.rotateMs);
      rotateTimer.unref?.();
      let currentTurn = 1;
      const waitForTurnIdle = async (turn) => {
        await waitFor(async () => {
          const status = await driver.agentStatusOrNull(sessionId);
          return status ? status.isRunning !== true : false;
        }, 600_000, `sustained turn ${turn} idle`);
      };
      let loopResult;
      try {
        loopResult = await runSustainedLoop({
        startMs: sustainedState.startMs,
        sustainedMs: config.sustainedMs,
        maxTurns: config.maxTurns,
        pollMs: config.pollMs,
        sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
        sendTurn: async (turn) => {
          currentTurn = turn;
          if (turn > 1) {
            // Turn boundary: close the prior generation's exposure
            // FIRST (no continuous credit across the boundary), then
            // drop turn-scoped open evidence/readiness — same worker
            // index, new execution. Historical intervals keep their
            // frozen identity; the ledger is current-turn derived
            // state only, never historical truth.
            closePanelExposure(Date.now());
            currentExposureTurn = turn;
            successfulOpensByWorker.clear();
            lastReadinessByWorker.clear();
            const turnTokens = {};
            const allTurnTokens = [];
            for (let i = 1; i <= config.workers; i += 1) {
              turnTokens[workerKey(i)] = expectedWorkerTokens(config, i, turn);
              allTurnTokens.push(...turnTokens[workerKey(i)]);
            }
            sustainedState.tokensByWorker = turnTokens;
            await driver.evaluate(`(() => { window.__HSP_TOKENS__ = ${JSON.stringify(allTurnTokens)}; return true; })()`);
          }
          // Baseline for terminal-error detection: identities of rows in
          // the latest main page BEFORE this turn's prompt. Bounded read
          // via the existing windowed seam; failure leaves an empty
          // baseline (detector then relies on sawRunning + position).
          sustainedState.turnBaselineIds = new Set();
          sustainedState.turnBaselineCount = null;
          sustainedState.turnBaselineTurnId = null;
          try {
            const baseDetail = await driver.windowedMainSessionDetail(sessionId);
            const baseMessages = baseDetail?.messages ?? [];
            sustainedState.turnBaselineIds = new Set(baseMessages.map((m) => m?.id ?? m?.messageId).filter(Boolean));
            sustainedState.turnBaselineCount = baseMessages.length;
          } catch { /* baseline optional; recorded in failure diagnostics */ }
          // Independent capture: the turn-id baseline must not be lost
          // when the detail read fails (and vice versa).
          sustainedState.turnBaselineTurnId = (await driver.agentStatusOrNull(sessionId))?.currentTurnId ?? null;
          turnRequestsBefore = fixture.totalRequests();
          await driver.sendPrompt(turn === 1
            ? `${TRIGGER} dispatch ${config.workers} heavy workers`
            : `${TRIGGER}-T${turn} dispatch ${config.workers} heavy workers`);
        },
        waitTurn: async (turn) => {
          // ONE poll loop over the existing public seams (no racing
          // waits, no orphan timers): fixture worker-request evidence,
          // agentGetStatus, and the latest-main-page error-row watch.
          // A context-admission terminal error (e.g. CONTEXT_TOO_LARGE)
          // produces no model request at all, so the first-worker wait
          // must not gate the terminal watch: it becomes a 120s deadline
          // inside this loop instead of a sequential await. The loop
          // exits on root final, throws promptly on a terminal error, or
          // throws the worker-request timeout when that deadline passes
          // with no worker request and no terminal error.
          let sawRunning = false;
          let turnStarted = false;
          let workerSeen = false;
          const workerDeadline = Date.now() + 120_000;
          await waitFor(async () => {
            if (!workerSeen) {
              const hit = fixture.retainedRequestsSince(turnRequestsBefore)
                .find((r) => personaOf(r) === "worker");
              if (hit) {
                workerSeen = true;
                // Atomic initial open: bounded readiness wait first
                // (probe only — never counted as tab timing), then ONE
                // real open with no catch-swallow. openWorkerTab throws
                // on panelReady false / wrong identity BEFORE any
                // exposure or success evidence exists, and waitFor does
                // not retry predicate throws, so the run fails fast
                // (artifacts saved) instead of streaming ~444 chunks
                // hidden under a historical tab (stageK).
                await waitFor(async () => (await probeWorkerSegmentReadiness(1)).ready === true, 30_000, `${workerTitle(1)} successful segment ready`, 250);
                await openWorkerTab(1);
                await exposeMainPaneCards(`sustained-turn-${turn}-worker`).catch(() => null);
              } else if (Date.now() >= workerDeadline) {
                throw new Error(`timeout waiting for sustained turn ${turn} first worker request`);
              }
            }
            const rootFinal = Boolean(fixture.counters.rootFinalTurns?.[turn]);
            const status = await driver.agentStatusOrNull(sessionId);
            if (status?.isRunning === true) sawRunning = true;
            // Fast admission errors can start+end between 2s polls;
            // a changed currentTurnId vs the pre-prompt baseline proves
            // this turn started even if isRunning was never observed.
            if (sawTurnStarted(status, sustainedState.turnBaselineTurnId ?? null)) turnStarted = true;
            const assessment = assessWaitTurn({
              rootFinal, status, sawRunning, turnStarted,
              newErrorRow: null,
            });
            if (assessment.kind === "root-final") return true;
            if ((sawRunning || turnStarted) && status && status.isRunning !== true && sustainedState.turnBaselineCount !== null && sustainedState.turnBaselineCount !== undefined) {
              const tail = await driver.windowedMainSessionDetail(sessionId).catch(() => null);
              const newErrorRow = findNewAssistantErrorRow(tail?.messages ?? [], {
                baselineIds: sustainedState.turnBaselineIds ?? new Set(),
                baselineCount: sustainedState.turnBaselineCount ?? null,
              });
              const withRow = assessWaitTurn({ rootFinal, status, sawRunning, turnStarted, newErrorRow });
              if (withRow.kind === "terminal-error") throw terminalTurnError(turn, withRow);
            }
            return false;
          }, 600_000, `sustained turn ${turn} root final emitted`, 2_000);
          await waitForTurnIdle(turn);
        },
        onPoll: async ({ turn, phase }) => {
          currentTurn = turn;
          try { await pollOnce(turn, phase); } catch (error) {
            sustainedState.pollError = String(error?.message ?? error).slice(0, 400);
          }
          await drainAndAnalyze(phase === "turn-end");
          // One away/back excursion (public new-session + select seam) at
          // ~mid-run, while a later turn streams. Recorded, never fatal
          // unless it throws outside the guard.
          if (!sustainedState.awayBackDone && (turn >= 2 || Date.now() - sustainedState.startMs >= config.sustainedMs / 2)) {
            sustainedState.awayBackDone = true;
            const atMs = Date.now();
            // Exact departure stamp (before away navigation begins) and
            // verified-return stamp (transcript remount observed). Until
            // return verifies, returnedAtMs stays null (open interval):
            // analysis excludes the whole segment plus guard bands.
            const awayInterval = { departedAtMs: atMs, returnedAtMs: null };
            sustainedState.awayIntervals.push(awayInterval);
            try {
              const beforeIds = await newSession(driver);
              const createdId = await discoverNewSession(driver, beforeIds, 30_000).catch(() => null);
              await driver.selectSession(sessionId);
              await waitFor(async () => driver.evaluate(`Boolean(document.querySelector('[data-scroll-owner="transcript"]'))`).catch(() => false), 30_000, "transcript remounted after away/back");
              awayInterval.returnedAtMs = Date.now();
              // Re-confirm the expected worker after return: selecting
              // the session back does not by itself restore the work
              // panel tab (stageK kept the historical Chain tab for the
              // whole stream). Only the tracker-current worker is
              // expected; reopen it when another panel is active, and
              // jump-to-latest only when the same panel proves
              // not-at-bottom. Away/back latency is never counted.
              const currentKey = panelExposureTracker.current()?.workerKey ?? null;
              const expectedWorkerIndex = currentKey ? Number.parseInt(String(currentKey).replace(/^HVW/, ""), 10) : NaN;
              let reacquire = { workerKey: currentKey, action: "none" };
              if (Number.isFinite(expectedWorkerIndex)) {
                const state = await driver.evaluate(workerPanelProbeExpression()).catch(() => null);
                const assessment = assessWorkerPanelState(state, workerTitle(expectedWorkerIndex), successfulOpensByWorker.get(expectedWorkerIndex)?.activeTabId ?? null);
                if (assessment.shouldOpen) {
                  await openWorkerTab(expectedWorkerIndex);
                  reacquire = { workerKey: currentKey, action: "reopened" };
                } else if (assessment.shouldJump && state?.scroll?.atBottom === false) {
                  await driver.realClick(state.jumpRect.x, state.jumpRect.y);
                  reacquire = { workerKey: currentKey, action: "jumped-latest" };
                } else {
                  reacquire = { workerKey: currentKey, action: "confirmed" };
                }
              }
              sustainedState.awayBackEvents.push({ atMs, ok: true, createdSessionId: createdId, returnedAtMs: awayInterval.returnedAtMs, reacquire });
            } catch (error) {
              // Unconfirmed panel after return: close exposure so no
              // chunk can claim continuous visibility under a tab that
              // was never re-verified (fail-closed identity analysis).
              closePanelExposure(Date.now());
              sustainedState.awayBackEvents.push({ atMs, ok: false, error: String(error?.message ?? error).slice(0, 400) });
          }
            }
        },

        });
      } catch (loopError) {
        sustainedState.turnReports = loopError.sustainedTurnReports ?? sustainedState.turnReports;
        sustainedState.completionReason = "error";
        if (loopError.terminalError) sustainedState.terminalError = loopError.terminalError;
        clearInterval(rotateTimer);
        await rotator.drain().catch(() => null);
        closePanelExposure(Date.now());
        throw loopError;
      }
      clearInterval(rotateTimer);
      // Terminate the rotation lifecycle: an in-flight next() must finish
      // (and record its probe/switch/error) before analysis reads the
      // accumulator, never dropped unfinished at the loop boundary.
      await rotator.drain().catch(() => null);
      sustainedState.rotatorPendingEntries = rotator.pendingEntries();
      sustainedState.rotatorCoverage = rotator.coverageSnapshot();
      // Final lifecycle order: rotator stopped+drained, THEN close the
      // exposure interval, THEN the forced final drain analyzes — the
      // active segment is inside the closed snapshot, never missing.
      closePanelExposure(Date.now());
      sustainedLoopResult = loopResult;
      sustainedState.completionReason = loopResult.completionReason ?? "duration";
      sustainedState.loopElapsedMs = loopResult.elapsedMs ?? null;
      sustainedState.turnReports = loopResult.turns;
      await drainAndAnalyze(true);
      await pollOnce(loopResult.completedTurns, "terminal").catch(() => null);
    }
    const settled = await settledSessionSummary(driver, sessionId, paths.dataDir); // terminal status + streamed content fingerprint; no bulk retained here
    result.phases.terminalSettle = { terminal: settled.terminal, transitions: settled.transitions, evidenceReads: settled.evidenceReads, evidence: settled.evidence, messageCount: settled.messageCount };
    if (sustained) {
      await drainAndAnalyze(true);
      await pollOnce(sustainedState.turnReports.length, "post-settle").catch(() => null);
      // Explicit settlement boundary: this was the last forced drain
      // (final visible map merged, late visibility applied, remaining
      // writes analyzed against the closed exposure snapshot). From
      // here chunk accumulation is frozen — later visibility cannot
      // resurrect an uncovered chunk, and uncovered identities stay
      // reported (fail closed) in the sustained summary.
      // Final all-worker sweep: every worker's successful segment must
      // have been actually opened (identity-bound evidence), not merely
      // worker 1. Workers still missing evidence get a bounded readiness
      // wait (existing 30s seam, readiness probe only — the helper is
      // called only once the segment exists) and one real open; a worker
      // whose segment still has not been created by then stays missing
      // and fails the terminal correctness gate below. Runs before chunk
      // settlement so sweep exposure is analyzed in the final drain.
      const workerCoverageSweep = {
        startedAtMs: Date.now(),
        workers: config.workers,
        before: assessWorkerCoverage(successfulOpensByWorker, config.workers),
        attempts: [],
        readinessByWorker: {},
        after: null,
        error: null,
      };
      try {
        for (let i = 1; i <= config.workers; i += 1) {
          const a = await probeWorkerSegmentReadiness(i).catch((e) => ({ ready: false, reason: `readiness-probe-error:${String(e?.message ?? e).slice(0, 120)}`, segment: null, failedSegmentPresent: false }));
          workerCoverageSweep.readinessByWorker[workerKey(i)] = {
            ready: a.ready === true,
            reason: a.reason ?? null,
            segment: a.segment ?? null,
            failedSegmentPresent: a.failedSegmentPresent === true,
          };
        }
        for (const missing of workerCoverageSweep.before.missingWorkers) {
          const attempt = { workerIndex: missing, becameReady: false, opened: false, error: null };
          try {
            await waitFor(async () => (await probeWorkerSegmentReadiness(missing)).ready === true, 30_000, `${workerTitle(missing)} successful segment ready`, 250);
            attempt.becameReady = true;
            await openWorkerTab(missing);
            attempt.opened = true;
          } catch (error) {
            attempt.error = String(error?.message ?? error).slice(0, 400);
          }
          workerCoverageSweep.attempts.push(attempt);
        }
        workerCoverageSweep.after = assessWorkerCoverage(successfulOpensByWorker, config.workers);
      } catch (error) {
        workerCoverageSweep.error = String(error?.stack ?? error).slice(0, 1000);
        workerCoverageSweep.after = assessWorkerCoverage(successfulOpensByWorker, config.workers);
      }
      sustainedState.workerCoverage = workerCoverageSweep.after;
      sustainedState.workerCoverageSweep = workerCoverageSweep;
      sustainedState.workerSegmentReadiness = workerCoverageSweep.readinessByWorker;
      if (workerCoverageSweep.attempts.some((a) => a.opened)) {
        closePanelExposure(Date.now());
        await drainAndAnalyze(true);
      }
      result.phases.workerCoverageSweep = workerCoverageSweep;
      sustainedState.acc.finalizeChunkSettlement();
    }

    if (!sustained) {
      // Settle stage: fixture writes stopped; wait for receipts to go quiet
      // so the captured arrays are final. This duration is a stage cost
      // (settlePhaseMs), NOT event-consumption latency — the retired
      // drainMs gate conflated the two. Receipt catch-up is computed from
      // write/receipt timestamps only (streamReceiptCatchUp).
      lastWriteAt = fixture.writes.length ? Math.max(...fixture.writes.map((w) => w.at)) : Date.now();
      try {
        let prevCount = -1;
        let stableSince = Date.now();
        await waitFor(async () => {
          const count = await driver.evaluate(`(window.__HSP_RECEIPTS__ || []).length`).catch(() => -1);
          if (count !== prevCount) { prevCount = count; stableSince = Date.now(); return false; }
          return Date.now() - stableSince >= 1_000;
        }, 60_000, "receipts settled");
        settlePhaseMs = Math.max(0, Date.now() - lastWriteAt);
      } catch { settlePhaseMs = null; }
      await driver.evaluate(`(() => { window.__HSP_DONE__ = true; return true; })()`).catch(() => null);
      await clearWorkingSetGate();
      receipts = await driver.evaluate(`window.__HSP_RECEIPTS__ || []`).catch(() => []);
      visible = await driver.evaluate(`window.__HSP_VISIBLE__ || {}`).catch(() => ({}));
      frames = await driver.evaluate(`window.__HSP_FRAMES__ || []`).catch(() => []);
      panelSamplesStandard = await driver.evaluate(`window.__HSP_PANEL_SAMPLES__ || []`).catch(() => []);
      panelDroppedStandard = Number(await driver.evaluate(`window.__HSP_PANEL_DROPPED__ || 0`).catch(() => 0)) || 0;
      longtasks = await driver.evaluate(`window.__HSP_LONGTASKS__ || []`).catch(() => []);
      await driver.evaluate(`window.__HSP_UNSUB__?.()`).catch(() => null);
      closePanelExposure(Date.now());
    } else {
      lastWriteAt = sustainedState.lastWriteAt ?? promptAt;
      await clearWorkingSetGate();
      await driver.evaluate(`(() => { window.__HSP_DONE__ = true; return true; })()`).catch(() => null);
      await driver.evaluate(`window.__HSP_UNSUB__?.()`).catch(() => null);
      closePanelExposure(Date.now());
      // Final stop: only exercised when a turn is still in flight at
      // cleanup and the real dock Stop seam probes present. Normal
      // completion records exercised:false (stop not exercised here).
      if (!sustainedState.stopAttempt) {
        const status = await driver.agentStatusOrNull(sessionId);
        const probe = await probeDockRowStop(driver, workerTitle(1)).catch(() => null);
        sustainedState.stopAttempt = {
          ...decideFinalStop({ turnInFlight: status?.isRunning === true, stopProbePresent: probe !== null }),
          probedAtMs: Date.now(),
          probeFound: probe !== null,
        };
        if (sustainedState.stopAttempt.exercised) {
          try { await clickDockRowStop(driver, workerTitle(1)); sustainedState.stopAttempt.clicked = true; }
          catch (error) { sustainedState.stopAttempt.clicked = false; sustainedState.stopAttempt.clickError = String(error?.message ?? error).slice(0, 400); }
        }
      }
    }

    // Terminal DOM check for worker 1 after convergence. Hard gate on
    // the real panel: open the correct worker resource only if it is
    // not already the exposed panel (re-clicking the active card is
    // not a harmless no-op), use the public jump-to-latest affordance
    // when the reading range is not the live tail, and poll panel
    // text to the bounded deadline. Helper errors are recorded
    // structured — never swallowed into a bare "".
    const worker1Terminal = {
      targetTitle: workerTitle(1),
      workerKey: workerKey(1),
      expectedMarker: doneMarker(1),
      openedByHarness: false,
      jumpClicks: 0,
      polls: 0,
      waitedMs: 0,
      before: null,
      finalState: null,
      textTail: null,
      error: null,
    };
    let worker1PanelText = "";
    try {
      const probeState = async () => driver.evaluate(workerPanelProbeExpression());
      const tStart = Date.now();
      worker1Terminal.before = await probeState().catch(() => null);
      const initial = assessWorkerPanelState(worker1Terminal.before, workerTitle(1), successfulOpensByWorker.get(1)?.activeTabId ?? null);
      if (initial.shouldOpen) {
        // Identity-bound open (same readyCheck as openWorkerTab): the
        // returned panelState is recorded; a wrong/unready panel fails
        // the marker poll below honestly instead of spinning 30s on an
        // unverified panel. Bounded 30s, never throws on timeout.
        worker1Terminal.openResult = await openSubagentTabByTitle(driver, workerTitle(1), {
          ...(config.clickDiagnostic === true ? { clickDiagnostic: true } : {}),
          observer: (e) => { if (e?.phase === "click-diagnostic") retainClickDiagnostic("terminal-worker-1", e.clickDiagnostic ?? null); },
          readyCheck: {
            titleText: workerTitle(1),
            timeoutMs: 30_000,
            panelProbe: (d) => d.evaluate(workerPanelProbeExpression()),
            isReady: (state, title) => assessPanelReady(state, title).ready,
          },
        });
        worker1Terminal.openedByHarness = true;
        
        retainClickDiagnostic("terminal-worker-1", worker1Terminal.openResult?.clickDiagnostic ?? null);
      }
      // The marker-poll deadline starts AFTER any harness open: with the
      // identity-bound readyCheck the open may legitimately consume its
      // own bounded 30s; the poll loop must still get its full window
      // (previously tStart was taken before openSubagentTabByTitle, so a
      // 30s ready wait starved the loop to zero polls — observed live).
      const pollStart = Date.now();
      const marker = doneMarker(1);
      let lastJumpAt = 0;
      while (Date.now() - pollStart < 30_000) {
        worker1Terminal.polls += 1;
        const state = await probeState().catch(() => null);
        worker1Terminal.finalState = state;
        worker1PanelText = await subagentPanelText(driver).catch(() => "");
        if (worker1PanelText.includes(marker)) break;
        if (state && assessWorkerPanelState(state, workerTitle(1)).shouldJump && Date.now() - lastJumpAt >= 2_000) {
          await driver.realClick(state.jumpRect.x, state.jumpRect.y);
          worker1Terminal.jumpClicks += 1;
          lastJumpAt = Date.now();
        }
        await new Promise((done) => setTimeout(done, 250));
      }
      worker1Terminal.waitedMs = Date.now() - pollStart;
      worker1Terminal.textTail = worker1PanelText.slice(-600);
    } catch (error) {
      worker1Terminal.error = String(error?.stack ?? error).slice(0, 1000);
      worker1Terminal.textTail = worker1PanelText.slice(-600);
    }
    result.phases.worker1Terminal = worker1Terminal;

    // ---- correctness (fixture-independent oracle: markers + Host detail) ----
    // Bounded paged Golden visit, taken only after bounded convergence
    // above. Every content check below (root/worker text, chunk/error
    // rows, usage) folds over the real persisted rows page by page
    // with byte-equivalent semantics to the old single full read
    // (see heavy-session-golden-aggregate.mjs); no whole transcript
    // is ever resident. The persisted-evidence witness (same streamed
    // fingerprint as the settle gate, over paths.dataDir) proves the
    // served files did not change across the visit.
    const completedTurnsForChecks = sustained ? (sustainedLoopResult?.completedTurns ?? sustainedState.turnReports.length) : 1;
    const goldenAggregator = createGoldenAggregator({
      config,
      seedRowCount: seedMeasured.rows,
      sustainedTurns: completedTurnsForChecks,
      sustained,
    });
    const goldenStats = await readGoldenPaged(driver, sessionId, goldenAggregator, { dataDir: paths.dataDir });
    const goldenResult = goldenAggregator.finish({ completedTurnsForChecks });
    const checks = goldenResult.checks;
    const errorClassification = goldenResult.errorClassification;
    const persistedRowCountGolden = goldenResult.persistedRows;
    checks.worker1PanelTerminal = worker1PanelText.includes(doneMarker(1));
    // All-worker sweep gate (sustained): every worker's successful segment
    // must have been actually opened with identity-bound evidence. A
    // worker still pending at the deadline is a correctness failure, not
    // skipped coverage. Pending entries and still-present failed
    // (admission-rejected) segments are reported, never counted as opens.
    const workerCoverageAssessment = sustained
      ? (sustainedState.workerCoverage ?? assessWorkerCoverage(successfulOpensByWorker, config.workers))
      : null;
    checks.workerCoverageComplete = sustained ? workerCoverageAssessment.complete === true : null;
    checks.workerCoverageMissing = sustained ? workerCoverageAssessment.missingWorkers : [];
    checks.workerCoverageRejected = sustained ? workerCoverageAssessment.rejectedWorkers : [];
    // Final pending snapshot: read ONCE from the live rotator ledger
    // after the terminal sweep; checks and phases share this one value
    // (no stale mirror, no second snapshot).
    const finalPendingWorkerEntries = sustained ? (rotatorRef?.pendingEntries() ?? sustainedState.rotatorPendingEntries ?? []) : [];
    checks.pendingWorkerEntries = finalPendingWorkerEntries;
    checks.pendingWorkerEvents = sustained ? (sustainedState.pendingWorkerEvents ?? 0) : 0;
    checks.failedSegmentsStillPresent = sustained
      ? Object.entries(sustainedState.workerSegmentReadiness ?? {}).filter(([, v]) => v?.failedSegmentPresent === true).map(([k]) => k)
      : [];
    checks.errorRows = errorClassification.rows.length;
    checks.unexpectedErrorRows = errorClassification.unexpected.length;
    checks.expectedAdmissionRejections = errorClassification.expectedAdmissionRejections.length;
    checks.rendererExceptions = driver.exceptions?.length ?? 0;
    checks.fixtureFailures = sustained ? fixture.counters.failures : fixture.failures.length;

    // Usage: emitted per-request usage vs persisted row usage (when rows carry it).
    const emittedByWorker = {};
    if (sustained) {
      for (const [key, total] of Object.entries(fixture.counters.emittedByWorker)) {
        const delta = total - (sustainedState.emittedBaseline?.[key] ?? 0);
        if (delta !== 0) emittedByWorker[key] = delta;
      }
    } else {
      for (const u of fixture.emittedUsage.slice(requestsBefore)) {
        emittedByWorker[u.workerKey] = (emittedByWorker[u.workerKey] ?? 0) + u.totalTokens;
      }
    }
    // Only rows appended by this run count: session detail leads with the
    // seeded rows, whose historical usage belongs to the fixture, not the wire.
    // (Aggregator summed usage over index >= seedMeasured.rows during the
    // paged visit; emitted total is recomputed here exactly as before.)
    const usageCheck = (() => {
      const emittedTotal = Object.values(emittedByWorker).reduce((s, v) => s + v, 0);
      const withEmitted = goldenAggregator.finish({ completedTurnsForChecks, emittedTotal }).usageCheck;
      return withEmitted;
    })();
    // ---- Task-card freshness (independent fixture oracle) ----
    const cardEnabled = config.cardFreshness === true;
    let cardSummary = null;
    let cardCellsAll = [];
    let cardExtraReceipts = 0;
    if (cardEnabled) {
      const allCardReceipts = sustained
        ? (sustainedState?.cardReceipts ?? [])
        : receipts.map((raw, i) => {
            const parsed = parseMessageEndReceipt(raw);
            return parsed ? { ...parsed, receiptIndex: typeof raw.receiptSeq === "number" ? raw.receiptSeq : i, receivedAtEpochMs: raw.receivedAtEpochMs ?? null, receivedAtPerfMs: raw.receivedAtPerfMs ?? null, envelopeTs: raw.envelopeTs ?? null } : null;
          }).filter(Boolean);
      const turnWindows = sustained
        ? (sustainedState.turnReports ?? []).map((t, i) => ({ turn: t.turn ?? i + 1, start: t.startedAtMs ?? 0, end: t.endedAtMs ?? Infinity }))
        : [{ turn: 1, start: 0, end: Infinity }];
      const workerOf = (r) => {
        const m = /^hv-task-(\d+)(?:-\d+)?$/.exec(typeof r.toolCallId === "string" ? r.toolCallId : "");
        return m ? Number(m[1]) : null;
      };
      const turnOf = (r) => {
        const at = r.receivedAtEpochMs;
        if (typeof at !== "number") return turnWindows[0]?.turn ?? 1;
        const hit = turnWindows.find((w) => at >= w.start && at <= w.end);
        return hit ? hit.turn : (turnWindows.length ? turnWindows[turnWindows.length - 1].turn : 1);
      };
      const groups = new Map();
      for (const r of allCardReceipts) {
        const wi = workerOf(r);
        if (wi === null) continue;
        const key = `${workerKey(wi)}#t${turnOf(r)}`;
        if (!groups.has(key)) groups.set(key, { workerIndex: wi, turn: turnOf(r), receipts: [] });
        groups.get(key).receipts.push(r);
      }
      const pageCardDropped = sustained
        ? (sustainedState.cardDroppedSamples + sustainedState.cardDroppedReceipts)
        : Number(await driver.evaluate(`window.__HSP_CARD_DROPPED__ || 0`).catch(() => 0)) || 0;
      const rawCardSamples = sustained
        ? (sustainedState.cardSamples ?? [])
        : await driver.evaluate(`window.__HSP_CARDS__ || []`).catch(() => []);
      const awayIntervals = sustained ? (sustainedState.awayIntervals ?? []) : [];
      const stamped = applyAwayIntervals(rawCardSamples, awayIntervals);
      const cardSamplesAll = stamped.samples;
      var cardSessionContext = {
        basis: "per-sample epoch vs runner-recorded away intervals (+2s guard bands); poll-time flags never used as per-frame truth",
        intervals: awayIntervals.map((iv) => ({ departedAtMs: iv.departedAtMs, returnedAtMs: iv.returnedAtMs ?? null })),
        excludedDuringAway: stamped.excludedDuringAway,
        uncertainGuard: stamped.uncertainGuard,
        unknownStamp: stamped.unknownStamp,
      };
      const finalCellsByWorker = {};
      const mergedCells = [];
      let extraTotal = 0;
      for (const group of groups.values()) {
        const expect = fixtureExpectations(config, { workerIndex: group.workerIndex, turn: group.turn });
        const built = buildCardIdentities({ segments: expect.segments, receipts: group.receipts });
        extraTotal += built.extraReceipts.length;
        const validated = validateCardSamples({ cells: built.cells, samples: cardSamplesAll, droppedSamples: 0 });
        for (const cell of validated.cells) {
          const tagged = { ...cell, workerKey: workerKey(group.workerIndex), workerIndex: group.workerIndex, turn: group.turn };
          mergedCells.push(tagged);
          if (cell.segment === expect.segments.length) {
            (finalCellsByWorker[workerKey(group.workerIndex)] ??= []).push(tagged);
          }
        }
      }
      cardCellsAll = mergedCells;
      cardExtraReceipts = extraTotal;
      const aggregateUsage = aggregateUsageCheck(finalCellsByWorker, emittedByWorker);
      cardSummary = summarizeCardFreshness({
        cells: mergedCells,
        droppedSamples: pageCardDropped,
        aggregateUsage,
        extraReceipts: extraTotal,
      });
    }
    const cardSummaryForResult = cardEnabled && cardSummary
      ? { ...cardSummary, cellsTail: cardCellsAll.slice(-128), sessionContext: cardSessionContext ?? null }
      : { status: "disabled", note: "card sampling not opted in (explicit --card-diagnostic/--card-freshness or sustained profile; --no-card-freshness forces off)" };
    const workingSetSummary = config.workingSetProbe === true
      ? summarizeWorkingSet(workingSetSamples, { startMs: sustained ? sustainedState.startMs : startedAt, windowMs: sustained ? config.windowMs : 60_000 })
      : "NOT MEASURED: working-set scalar probe not opted in (sustained profile or explicit --working-set-probe)";
    const sustainedSummary = sustained
      ? summarizeSustainedRun({
          acc: sustainedState.acc,
          baseline: sustainedState.baseline,
          terminal: sustainedState.terminal,
          turnReports: sustainedState.turnReports,
          plannedDurationMs: config.sustainedMs,
          completionReason: sustainedState.completionReason,
          actualElapsedMs: sustainedState.loopElapsedMs ?? (Date.now() - sustainedState.startMs),
          coverage: {
            turnsCompleted: completedTurnsForChecks,
            workers: config.workers,
            tripwire: sustainedState.tripwire,
            drainError: sustainedState.drainError,
            pollError: sustainedState.pollError,
            droppedChunkRows: sustainedState.droppedChunkRows,
            frameStampsDropped: sustainedState.frameStampsDropped ?? 0,
            framesTruncatedBeforePerfMs: sustainedState.framesTruncatedBeforePerfMs ?? null,
            panelDroppedInPage: sustainedState.panelDroppedInPage ?? 0,
            panelDroppedRunner: sustainedState.panelSamplesDropped ?? 0,
            workerCoverage: sustainedState.workerCoverage ?? null,
            pendingWorkerEntries: finalPendingWorkerEntries,
            fixtureCounters: { ...fixture.counters, personaCounts: fixture.counters.personaCounts, emittedByWorker: fixture.counters.emittedByWorker },
          },
          stopAttempt: sustainedState.stopAttempt,
          awayBackEvents: sustainedState.awayBackEvents,
          taskCardFreshness: cardSummaryForResult,
          workingSet: workingSetSummary,
        })
      : null;
    const sustainedGateOk = !sustained || (
      sustainedSummary.coverage.complete &&
      sustainedSummary.coverage.hostPoll.complete &&
      sustainedSummary.coverage.samples.complete &&
      sustainedSummary.coverage.duration.complete &&
      !sustainedState.pollError &&
      !sustainedState.tripwire &&
      !sustainedState.drainError &&
      usageCheck.status === "pass" &&
      Object.values(checks.scopedWorkerRows ?? {}).every((n) => n > 0) &&
      Object.values(checks.scopedTokensByTurn ?? {}).every((perTurn) => Object.values(perTurn).every(Boolean)) &&
      Object.values(checks.rootFinalByTurn ?? {}).every(Boolean) &&
      Object.values(checks.workerTokensByTurn ?? {}).every((perWorker) => Object.values(perWorker).every(Boolean))
    );
    const correctnessOk =
      sustainedGateOk &&
      checks.rootFinal &&
      Object.values(checks.workerDoneMarkers).every(Boolean) &&
      Object.values(checks.workerTokensPersisted).every(Boolean) &&
      checks.noteMarkerReports &&
      checks.worker1PanelTerminal &&
      checks.workerCoverageComplete !== false &&
      errorClassification.ok &&
      checks.rendererExceptions === 0 &&
      checks.fixtureFailures === 0 &&
      usageCheck.status !== "fail" &&
      cardSummary?.status !== "failed";
    result.correctness = { ok: Boolean(correctnessOk), checks, usage: usageCheck, errorClassification };

    // ---- performance (measurement kept separate from correctness) ----
    const runWrites = sustained ? [] : fixture.writes.slice().filter((w) => w.requestIndex >= requestsBefore);
    const firstWriteAt = sustained
      ? (sustainedState.allChunks.length ? Math.min(...sustainedState.allChunks.map((c) => c.providerWriteAtEpochMs)) : null)
      : (runWrites.length ? Math.min(...runWrites.map((w) => w.at)) : null);
    const writeSpanMs = firstWriteAt !== null && lastWriteAt >= firstWriteAt ? lastWriteAt - firstWriteAt : 0;
    const chunks = sustained ? sustainedState.allChunks : analyzeChunks({
      writes: runWrites,
      receipts: sustained ? { count: sustainedState.receiptCount, note: "raw receipts drained per poll in sustained mode; not retained (see performance.sustained)" } : receipts,
      visible: sustained ? { tokenCount: Object.keys(sustainedState.visibleAcc).length } : visible,
      tokensByWorker,
      panelExposureIntervals: panelExposureSnapshot(),
      epochToPerfOffsetMs,
      panelStates: panelSamplesStandard,
      workerTitlesByKey: Object.fromEntries(Array.from({ length: config.workers }, (_, i) => [workerKey(i + 1), workerTitle(i + 1)])),
      framesPerfMs: frames,
    });
    const receiptCatchUp = sustained
      ? {
          streamReceiptCatchUpMs: chunks.length > 0 && chunks.every((c) => c.receiptAtEpochMs !== null && c.receiptAtEpochMs !== undefined) && sustainedState.lastReceiptAt !== null && lastWriteAt
            ? Math.max(0, sustainedState.lastReceiptAt - lastWriteAt)
            : null,
          complete: chunks.length > 0 && chunks.every((c) => c.receiptAtEpochMs !== null && c.receiptAtEpochMs !== undefined),
          lastWriteAtEpochMs: sustainedState.lastWriteAt,
          lastReceiptAtEpochMs: sustainedState.lastReceiptAt,
          scope: "sustained: provider writes -> renderer preload receipts only (drained per poll); NOT Host queue/store/paint",
        }
      : streamReceiptCatchUp({ writes: runWrites, receipts, chunks });
    const chunkSummary = summarizeChunks(chunks, { exposureOnlyBaseline: !sustained });
    // Retention-truncation honesty: sustained chunk-row drops make the
    // receipt gate inconclusive (never a PASS on a truncated tail);
    // standard mode retains all rows (0). Raw counts above unchanged.
    chunkSummary.clockIntegrity.truncatedRows = sustained ? (sustainedState.droppedChunkRows ?? 0) : 0;
    chunkSummary.clockIntegrity.panelDroppedInPage = sustained ? (sustainedState.panelDroppedInPage ?? 0) : (Number.isFinite(panelDroppedStandard) && panelDroppedStandard > 0 ? panelDroppedStandard : 0);
    chunkSummary.clockIntegrity.panelDroppedRunner = sustained ? (sustainedState.panelSamplesDropped ?? 0) : 0;
    chunkSummary.clockIntegrity.panelSamplesDropped = chunkSummary.clockIntegrity.panelDroppedRunner;
    chunkSummary.clockIntegrity.frameStampsDropped = sustained ? (sustainedState.frameStampsDropped ?? 0) : 0;
    chunkSummary.clockIntegrity.framesTruncatedBeforePerfMs = sustained ? (sustainedState.framesTruncatedBeforePerfMs ?? null) : null;
    const chunkWriteCountForRate = sustained
      ? sustainedSummary.windows.reduce((sum, w) => sum + w.chunkWrites, 0)
      : runWrites.filter((w) => w.kind === "chunk").length;
    chunkSummary.providerWriteRatePerSec = writeSpanMs > 0
      ? Math.round((chunkWriteCountForRate / (writeSpanMs / 1000)) * 100) / 100
      : null;
    chunkSummary.providerWriteSpanMs = writeSpanMs;
    const budgetChecks = evaluateBudgets(
      { chunkSummary, tabSwitchMs, inputMs, cardSummary: cardEnabled && config.cardBudgetMs !== null && config.cardBudgetMs !== undefined ? cardSummary : null },
      config.cardBudgetMs !== null && config.cardBudgetMs !== undefined
        ? { ...DEFAULT_BUDGETS, taskCardReceiptToDomP95Ms: config.cardBudgetMs }
        : DEFAULT_BUDGETS,
    );
    result.performance = {
      chunkSummary,
      chunks: chunks.map((c) => ({
        token: c.token, workerKey: c.workerKey, eligible: c.eligible, exact: c.exact,
        messageId: c.messageId, receiptIndex: c.receiptIndex, receiptAnnounceOrder: c.receiptAnnounceOrder, receiptType: c.receiptType,
        exposureIndex: c.exposureIndex,
        providerWriteAt: c.providerWriteAtEpochMs, receiptAtEpochMs: c.receiptAtEpochMs,
        receiptAtPerfMs: c.receiptAtPerfMs, visibleAtPerfMs: c.visibleAtPerfMs,
        receiptToVisibleMs: c.receiptToVisibleMs,
        observationClass: c.observationClass ?? null,
        visibilityObservation: c.visibilityObservation ?? null,
        legacyExposureOnly: c.legacyExposureOnly ?? null,
        deadlineMissed: c.deadlineMissed ?? false,
        receiptToSwitchOutMs: c.receiptToSwitchOutMs ?? null,
        providerWriteToEnvelopeTsMs: c.providerWriteToEnvelopeTsMs,
        envelopeTsToReceiptMs: c.envelopeTsToReceiptMs, mappingBasis: c.mappingBasis,
      })),
      frames: sustained ? { count: sustainedState.frameGaps.length, ...statsOf(sustainedState.frameGaps) } : frameStats(frames),
      longtasks: sustained ? { count: sustainedState.longtaskCount, note: "count only (sustained drain); legacy duration stats not retained" } : longtaskStats(longtasks),
      tabSwitchMs: sustained ? { samples: tabSwitchMs.length, ...statsOf(tabSwitchMs), bounded: "stats-only in sustained mode (raw arrays not retained in result)" } : tabSwitchMs,
      inputMs: sustained ? { samples: inputMs.length, ...statsOf(inputMs), bounded: "stats-only in sustained mode (raw arrays not retained in result)" } : inputMs,
      tabSwitchTiming: summarizeTabTimingSamples(tabTimingSamples, { droppedCount: tabTimingDroppedCount }),
      inputDiagnostic: inputDiagnosticSamples,
      settlePhaseMs,
      retiredFields: { drainMs: "retired: lastWrite->finalize settle cost (see settlePhaseMs); not comparable to streamReceiptCatchUpMs" },
      streamReceiptCatchUp: receiptCatchUp,
      panelExposureIntervals: sustained
        ? { count: panelExposureSnapshot().length, tail: panelExposureSnapshot().slice(-128), bounded: "tail-only in sustained mode" }
        : panelExposureSnapshot(),
      receipts,
      visible,
      taskCardFreshness: cardSummaryForResult,
      clickDiagnosticRecords,
      cardDiagnosticEvents,
      panelSamples: sustained
        ? { count: sustainedState.panelSamples.length, range: panelReadyRange(sustainedState.panelSamples, workerTitle(1)), tail: sustainedState.panelSamples.slice(-16) }
        : standardTabProbeRecord(standardTabProbes, actualSessionId),
      workingSet: workingSetSummary,
      emittedUsageByWorker: emittedByWorker,
      fixtureRequests: fixture.totalRequests() - requestsBefore,
      fixtureWrites: sustained ? fixture.stats().writes - sustainedState.writeBaseline : runWrites.length,
      rootReportsSeen: [], // derived from persisted Task/TaskWait results below; no stub oracle
      domAtEnd: await driver.evaluate(probeDomCountsExpression()).catch(() => null),
      persistedRowCount: persistedRowCountGolden,
      liveStoreRowCount: "NOT MEASURED (no production store probe; persistedRowCount is the paged-visit row count)",
      goldenPaged: goldenStats,
      ...(sustained ? { sustained: sustainedSummary, sustainedChunkRowsOmitted: chunks.length } : {}),
    };
    if (sustained) result.performance.chunks = [];
    result.budgetChecks = budgetChecks;
    // Golden aggregation retained only scalars/extracts (no row bodies
    // were ever resident beyond one page). Operations receive only the
    // seed row COUNT — never raw rows.
    // Opt-in operations (default disabled) run AFTER the golden
    // streaming measurement above, so budgets/verdict inputs are
    // untouched; their correctness folds into the final verdict.
    let operationsResult = { status: "disabled", budgetKind: "diagnostic", ops: [] };
    if ((config.operations ?? []).length > 0) {
      operationsResult = await runOperations({
        driver,
        sessionId,
        listSessionIds,
        seedRowCount: seedMeasured.rows,
        config,
        modelRequestCount: () => fixture.totalRequests(),
      });
    }
    result.operations = operationsResult;
    const finalCorrectnessOk = Boolean(correctnessOk) && operationsResult.status !== "FAIL";
    const performanceVerdict = performanceVerdictOf(budgetChecks);
    result.verdict = {
      correctness: finalCorrectnessOk ? "PASS" : "FAIL",
      performance: performanceVerdict,
      sustainedCoverage: sustained ? (sustainedSummary.coverage.complete ? "complete" : "incomplete") : null,
    };
    const sustainedOutcome = sustained
      ? sustainedRunOutcome({ correctnessOk: Boolean(finalCorrectnessOk), budgetChecks, coverageComplete: sustainedSummary.coverage.complete })
      : null;
    result.status = sustained ? sustainedOutcome.status : runVerdictOf({ correctnessOk: Boolean(finalCorrectnessOk), performanceVerdict, sustained });
    result.provenance.config = config;
    result.provenance.seedMeasured = seedMeasured;
    result.elapsedMs = Date.now() - startedAt;
    // Evidence retention: any correctness/coverage/budget FAIL or
    // INCONCLUSIVE keeps this run's temp profile (finally still stops
    // the runner's own processes; removeTaskflowWorkspace honors keep).
    if (paths && shouldPreserveProfile({ correctnessOk: Boolean(finalCorrectnessOk), budgetChecks })) {
      paths.keep = true;
      result.preservedTempRoot = paths.tempRoot;
    }

    try {
      const sourceEvidenceAfter = sourceEvidence(ROOT);
      result.provenance.sourceEvidenceAfter = sourceEvidenceAfter;
      result.provenance.sourceDrift = {
        harness: diffHashMaps(sourceEvidenceBefore.harness, sourceEvidenceAfter.harness),
        builtAssets: diffHashMaps(sourceEvidenceBefore.builtAssets, sourceEvidenceAfter.builtAssets),
      };
    } catch (error) {
      result.provenance.sourceDriftError = String(error?.message ?? error).slice(0, 400);
    }
    // A FAIL verdict reached by normal return (correctness/budget/coverage
    // gates, no exception) must still leave the same failure evidence as
    // the exception path: a real screenshot + bounded DOM diagnostic in
    // the artifacts dir. Best-effort inside saveFailureArtifacts; the
    // verdict and exit code below are unchanged.
    if (result.status === "FAIL" || result.status === "INCONCLUSIVE") {
      await saveFailureArtifacts(new Error(
        `run outcome FAIL (correctness=${result.verdict?.correctness} performance=${result.verdict?.performance} sustainedCoverage=${result.verdict?.sustainedCoverage})`,
      ));
    }
    const outPath = config.jsonPath ? resolve(ROOT, config.jsonPath) : join(artifactsDir, "result.json");
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, JSON.stringify(result, null, 2));
    result.artifacts = { ...(result.artifacts ?? {}), resultJson: outPath, ...(result.preservedTempRoot ? { profileDir: result.preservedTempRoot } : {}) };
    emit(result);
    process.exitCode = sustained
      ? sustainedOutcome.exitCode
      : exitCodeFor({ correctnessOk: Boolean(finalCorrectnessOk), assertBudgets: config.assertBudgets, budgetChecks });
  } catch (error) {
    result.status = "FAIL";
    result.performance = { ...(result.performance ?? {}), clickDiagnosticRecords };
    if (!sustainedStateRef) result.performance.panelSamples = standardTabProbeRecord(standardTabProbes, actualSessionId);
    result.performance.tabSwitchTiming = summarizeTabTimingSamples(tabTimingSamples, { droppedCount: tabTimingDroppedCount });
    result.performance.inputDiagnostic = inputDiagnosticSamples;
    // Preserve this run's temp profile/workspace for trace-back; the
    // runner's own processes are still stopped in `finally` below.
    if (paths) { paths.keep = true; result.preservedTempRoot = paths.tempRoot; }
    if (sustainedStateRef) {
      try {
        result.sustainedPartial = summarizeSustainedRun({
          acc: sustainedStateRef.acc,
          baseline: sustainedStateRef.baseline,
          terminal: sustainedStateRef.terminal,
          turnReports: sustainedStateRef.turnReports,
          plannedDurationMs: config.sustainedMs,
          completionReason: sustainedStateRef.completionReason ?? "error",
          actualElapsedMs: Date.now() - sustainedStateRef.startMs,
          coverage: { tripwire: sustainedStateRef.tripwire, drainError: sustainedStateRef.drainError, pollError: sustainedStateRef.pollError },
          stopAttempt: sustainedStateRef.stopAttempt,
          awayBackEvents: sustainedStateRef.awayBackEvents,
        });
      } catch { /* partial summary best-effort */ }
    }
    try { if (driver) await driver.evaluate(`(() => { delete window.__PI_WORKING_SET__; return true; })()`); } catch { /* best-effort gate cleanup */ }
    try {
      const after = sourceEvidence(ROOT);
      result.provenance = result.provenance ?? {};
      result.provenance.sourceEvidenceAfterFailure = after;
      if (result.provenance.sourceEvidence) {
        result.provenance.sourceDriftOnFailure = {
          harness: diffHashMaps(result.provenance.sourceEvidence.harness, after.harness),
          builtAssets: diffHashMaps(result.provenance.sourceEvidence.builtAssets, after.builtAssets),
        };
      }
    } catch { /* drift capture best-effort on failure path */ }
    await saveFailureArtifacts(error);
    emit(result);
    process.exitCode = 1;
  } finally {
    if (watchdog) clearTimeout(watchdog);
    try { await driver?.stop(); } catch { /* surfaced above */ }
    try { await fixture?.close(); } catch { /* surfaced above */ }
    if (prevTmp !== undefined) process.env.TMPDIR = prevTmp;
    if (paths) removeTaskflowWorkspace(paths);
  }
}

async function main() {
  const config = resolveProductConfig(process.argv.slice(2));
  if (config.check) { runCheck(config); return; }
  if (!config.go) {
    emit({
      scenario: SCENARIO,
      status: "NOT RUN",
      reason: "full run requires --go (this slice must not launch Electron until the main agent issues GO)",
      config: { mode: config.mode, workers: config.workers, estimatedTotalRows: config.estimatedTotalRows },
      environment: { platform: `${process.platform}-${process.arch}`, node: process.version },
    });
    process.exitCode = 2;
    return;
  }
  await runFull(config);
}

main().catch((error) => {
  console.error(String(error?.stack ?? error));
  process.exitCode = 1;
});
