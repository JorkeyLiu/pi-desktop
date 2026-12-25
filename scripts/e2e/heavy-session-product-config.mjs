// Config for the heavy-session product-path E2E (scripts/e2e-heavy-session-product.mjs).
//
// Three presets. `standard` is the 20,001-row / 166-dispatch tier at
// ~22MB JSON (the L3-rows tier, explicitly NOT the benchmark's ~300MB tier).
// `sustained` is the P1.5 test-only sustained-load profile: the same
// standard tier inflated to the ~300MB initial-heavy shape, then repeated
// bounded live turns for a duration-paced active window (default 10 min,
// up to 12 workers / 12 tabs). A small-start grow-live sustained run is the
// same preset with seed overrides (--seed-rows/--seed-target-bytes/
// --dispatches/--cached-tabs); the live growth itself is measured from the
// Host summary/native bytes, never claimed from generated fixture bytes.
// Its history shape comes from the independent fitted seed in
// heavy-session-product-seed.mjs (~8% main rows, ~92% sub rows, tool results
// carrying most bytes) — never from scripts/e2e/heavy-session-fixture.ts,
// whose benchmark load shape is the opposite distribution and stays paired
// with the frontend benchmark only. `smoke` is the same fitted model scaled
// down; it is never labelled L3 anything. The default seed history shape
// is `uniform` (byte-identical to the historical generator); the explicit
// opt-in `--seed-history-shape skewed-chain` pins the last dispatch to
// 939 child rows (313 per segment) while preserving every other total —
// a history-shape variation only, never a performance mix, and 939 child
// records is not a nesting depth. The shape vocabulary and its
// feasibility rule live in heavy-session-product-seed.mjs.

import {
  DEFAULT_SEED_HISTORY_SHAPE,
  planSeedSubRows,
  resolveSeedHistoryShape,
  SEED_HISTORY_SHAPES,
} from "./heavy-session-product-seed.mjs";

export const MODEL_ID = "taskflow-fixture"; // the id seedSession provisions
export const NOTE_FILE = "hv-note.md";
export const NOTE_MARKER = "HV-FIXTURE-NOTE-91c4";

export const ROOT_AGENT = {
  id: "hv-root",
  name: "Heavy Root",
  description: "Root nexus for the heavy-session product-path E2E.",
  prompt:
    "You are Heavy Root (HV-ROOT-PERSONA). Dispatch one heavy worker per brief marker, wait for every report, then synthesize the reports upward.",
  tools: [],
  modelId: MODEL_ID,
};

export const WORKER_AGENT = {
  id: "hv-worker",
  name: "Heavy Worker",
  description: "Paced worker for the heavy-session product-path E2E.",
  prompt:
    "You are Heavy Worker (HV-WORKER-PERSONA). Stream brief progress, read the file your brief names, and report its marker.",
  tools: ["Read"],
  modelId: MODEL_ID,
};
// Opt-in operation scenario (heavier user operations after the golden
// streaming work): fixed order, delete-session last so the fork child
// can be checked to survive it. Generic parsing only; the operation
// execution lives in heavy-session-product-operations.mjs.
export const OPERATION_ORDER = ["fork", "rebuildUndo", "messageDelete", "deleteSession"];
export const DEFAULT_OP_DEADLINE_MS = 240_000;


// Capacity-refusal contract, single source for the fixture plan (model)
// and the error classifier (recorder): the runtime refuses with
// "<N> delegations are already doing work" (agent-organization workingCap
// text). The root dispatches workers 1..workers in order, so the only
// legitimate refusal is the FIRST over-capacity worker (N+1) — and only
// when the run actually exceeds capacity. No worker index is hardcoded:
// with workers <= N there is no expected refusal at all.
export const CAP_REFUSAL_RE = /(\d+)\s+delegations are already doing work/i;
export function expectedCapacityRefusalWorkerIndex(workers, capacity) {
  return Number.isInteger(capacity) && capacity >= 1 && Number.isInteger(workers) && workers > capacity
    ? capacity + 1
    : null;
}

export const PRESETS = {
  smoke: {
    label: "smoke",
    // Same fitted model scaled: 401 rows / 4 dispatches at ~440KB JSON
    // (the standard tier's bytes-per-row), ~8% main rows.
    seedRows: 401,
    seedTargetBytes: 440_000,
    dispatches: 4,
    cachedTabs: 2,
    workers: 2,
    rounds: 2,
    chunksPerRound: 3,
    chunkIntervalMs: 40,
  },
  standard: {
    label: "L3-rows-product",
    // 20,001 rows / 166 dispatches at ~22MB JSON — the L3-rows tier,
    // explicitly not the ~300MB tier (see labelForMeasuredFixture).
    seedRows: 20_001,
    seedTargetBytes: 22_000_000,
    dispatches: 166,
    cachedTabs: 12,
    workers: 12,
    rounds: 3,
    chunksPerRound: 6,
    chunkIntervalMs: 350,
  },
  sustained: {
    label: "sustained-product",
    // P1.5 sustained profile (test-only): initial-heavy ~300MB tier
    // (20,001 rows / 166 dispatches, same fitted seed), 12 workers/tabs,
    // then repeated bounded live turns for the active window (10 min
    // default, --sustained-ms). The label is refined from the measured
    // fixture by the runner; small-start grow-live uses seed overrides.
    seedRows: 20_001,
    seedTargetBytes: 300_000_000,
    dispatches: 166,
    cachedTabs: 12,
    workers: 12,
    rounds: 3,
    chunksPerRound: 6,
    chunkIntervalMs: 350,
    sustained: true,
    sustainedMs: 600_000,
    windowMs: 60_000,
    pollMs: 15_000,
    rotateMs: 5_000,
    chunkPadChars: 0,
    maxTurns: 0, // 0 = duration-paced until sustainedMs elapses
  },
};

function numberArg(argv, name, fallback) {
  const i = argv.indexOf(name);
  if (i === -1) return fallback;
  const v = Number(argv[i + 1]);
  if (!Number.isFinite(v)) throw new Error(`${name} needs a numeric value`);
  return v;
}
function stringArg(argv, name, fallback) {
  const i = argv.indexOf(name);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  if (!v || v.startsWith("--")) throw new Error(`${name} needs a value`);
  return v;
}

/** Estimated wall-clock of one worker's paced streaming (workers run in parallel). */
export function estimateWorkerPacingMs(config) {
  const toolRoundsMs = config.rounds * config.chunksPerRound * config.chunkIntervalMs;
  const finalMs = 3 * config.chunkIntervalMs;
  return toolRoundsMs + finalMs;
}

export function resolveProductConfig(argv = process.argv.slice(2)) {
  const mode = stringArg(argv, "--mode", "smoke");
  const preset = PRESETS[mode];
  if (!preset) throw new Error(`unknown --mode "${mode}"; expected one of: ${Object.keys(PRESETS).join(", ")}`);
  // --history-rows is the legacy name for the total seed-row target;
  // --seed-rows is the current spelling. --body-bytes is retired (the fitted
  // seed allocates bytes by class); --seed-target-bytes sizes total JSON.
  const seedRowsArg = argv.includes("--seed-rows")
    ? numberArg(argv, "--seed-rows", preset.seedRows)
    : numberArg(argv, "--history-rows", preset.seedRows);
  const config = {
    mode,
    label: preset.label,
    seedRows: Math.round(seedRowsArg),
    historyRows: Math.round(seedRowsArg),
    seedTargetBytes: Math.round(numberArg(argv, "--seed-target-bytes", preset.seedTargetBytes)),
    // Explicit opt-in ONLY (--seed-history-shape uniform|skewed-chain).
    // Absent => uniform, byte-identical to the historical seed. The
    // skewed-chain shape is validated against the seed totals below and
    // rejected up front when 939 child rows cannot fit.
    seedHistoryShape: stringArg(argv, "--seed-history-shape", DEFAULT_SEED_HISTORY_SHAPE),
    dispatches: Math.round(numberArg(argv, "--dispatches", preset.dispatches)),
    cachedTabs: Math.round(numberArg(argv, "--cached-tabs", preset.cachedTabs)),
    workers: Math.round(numberArg(argv, "--workers", preset.workers)),
    rounds: Math.round(numberArg(argv, "--rounds", preset.rounds)),
    chunksPerRound: Math.round(numberArg(argv, "--chunks-per-round", preset.chunksPerRound)),
    chunkIntervalMs: Math.round(numberArg(argv, "--chunk-interval-ms", preset.chunkIntervalMs)),
    seed: Math.round(numberArg(argv, "--seed", 20260901)),
    timeoutMs: Math.round(numberArg(argv, "--timeout-ms", 20 * 60_000)),
    sustained: preset.sustained === true || argv.includes("--sustained"),
    sustainedMs: Math.round(numberArg(argv, "--sustained-ms", preset.sustainedMs ?? 0)),
    windowMs: Math.round(numberArg(argv, "--window-ms", preset.windowMs ?? 60_000)),
    pollMs: Math.round(numberArg(argv, "--poll-ms", preset.pollMs ?? 15_000)),
    rotateMs: Math.round(numberArg(argv, "--rotate-ms", preset.rotateMs ?? 5_000)),
    chunkPadChars: Math.round(numberArg(argv, "--chunk-pad-chars", preset.chunkPadChars ?? 0)),
    maxTurns: Math.round(numberArg(argv, "--max-turns", preset.maxTurns ?? 0)),
    // Task-card freshness is MEASUREMENT-ONLY by default (no budget gate):
    // it activates only via explicit opt-in (--card-diagnostic /
    // --card-freshness) or the sustained evidence profile — never silently
    // in legacy modes, whose behavior/budgets stay exactly as before.
    // Deliberate main-pane wheel navigation requires explicit
    // --card-diagnostic; samples gathered that way are labelled diagnostic
    // exposure, never natural coverage. The working-set probe is likewise
    // sustained-profile or explicit --working-set-probe only.
    cardFreshness: !argv.includes("--no-card-freshness") && (argv.includes("--card-diagnostic") || argv.includes("--card-freshness") || preset.sustained === true || argv.includes("--sustained")),
    cardDiagnostic: argv.includes("--card-diagnostic"),
    cardDiagnosticMs: Math.round(numberArg(argv, "--card-diagnostic-ms", 30_000)),
    // Explicit card budget opt-in ONLY (--card-budget-ms <ms>, provisional
    // 250 from the established plan). Absent => no card budget check at all.
    cardBudgetMs: argv.includes("--card-budget-ms") ? Math.round(numberArg(argv, "--card-budget-ms", 250)) : null,
    workingSetProbe: !argv.includes("--no-working-set-probe") && (preset.sustained === true || argv.includes("--sustained") || argv.includes("--working-set-probe")),
    // Click-receipt diagnostic: explicit opt-in ONLY (--click-diagnostic).
    // Passive capture around the existing real pointer click; absent by
    // default, in which case no listener is installed and behavior is
    // exactly the legacy path.
    clickDiagnostic: argv.includes("--click-diagnostic"),
    assertBudgets: argv.includes("--assert-budgets"),
    check: argv.includes("--check"),
    go: argv.includes("--go"),
    keep: argv.includes("--keep") || process.env.PI_HEAVY_PRODUCT_KEEP === "1",
    // Opt-in operation scenario ONLY: absent => operations [] and the
    // legacy golden path is byte-identical. --operations enables all
    // four in OPERATION_ORDER; individual --op-* flags enable subsets
    // (still executed in OPERATION_ORDER). Sustained rejects ops.
    operations: OPERATION_ORDER.filter((name) =>
      argv.includes("--operations") ||
      (name === "fork" && argv.includes("--op-fork")) ||
      (name === "rebuildUndo" && argv.includes("--op-rebuild-undo")) ||
      (name === "messageDelete" && argv.includes("--op-message-delete")) ||
      (name === "deleteSession" && argv.includes("--op-delete-session"))),
    opDeadlineMs: Math.round(numberArg(argv, "--op-deadline-ms", DEFAULT_OP_DEADLINE_MS)),
    jsonPath: argv.includes("--json") ? stringArg(argv, "--json", "") : null,
    artifactsDir: argv.includes("--artifacts") ? stringArg(argv, "--artifacts", "") : null,
  };
  // sessionId here is only the seed row-id prefix; the real (UUID) session
  // identity comes from seedSession's public import and is threaded through
  // every recorder/status/rebuild call in the runner.
  config.sessionId = `heavy-product-${config.seed}`;
  config.tailId = `${config.sessionId}-tail`;
  config.estimatedHistoryContentBytes = config.seedTargetBytes;
  config.estimatedTotalRows = config.seedRows;
  config.estimatedWorkerPacingMs = estimateWorkerPacingMs(config);
  if (config.seedTargetBytes > 256 * 1024 * 1024) {
    config.memoryWarning =
      "seed target bytes exceed 256MB; the seed is materialized in memory before import, so size the host accordingly";
  }
  validateProductConfig(config);
  return config;
}

export function validateProductConfig(config) {
  const fail = (m) => { throw new Error(m); };
  if (config.seedRows < 0 || config.seedRows > 2_000_000) fail(`--seed-rows out of range: ${config.seedRows}`);
  if (config.dispatches < 0 || config.dispatches > 100_000) fail(`--dispatches out of range: ${config.dispatches}`);
  if (config.cachedTabs < 0 || config.cachedTabs > config.dispatches) {
    fail(`--cached-tabs (${config.cachedTabs}) must be between 0 and --dispatches (${config.dispatches})`);
  }
  if (config.seedRows < config.dispatches * 9 + 1) {
    fail(`--seed-rows (${config.seedRows}) too small for --dispatches (${config.dispatches}); need at least ${config.dispatches * 9 + 1} rows for a coherent fitted seed`);
  }
  if (config.seedTargetBytes < 0 || config.seedTargetBytes > 512 * 1024 * 1024) {
    fail(`--seed-target-bytes out of range: ${config.seedTargetBytes}`);
  }
  // Seed history shape (old configs without the field are uniform).
  // resolveSeedHistoryShape rejects unknown literals; planSeedSubRows
  // enforces skewed-chain feasibility against the requested totals so a
  // too-small seed fails here instead of silently shrinking 939.
  const seedHistoryShape = resolveSeedHistoryShape(config);
  if (!SEED_HISTORY_SHAPES.includes(seedHistoryShape)) fail(`--seed-history-shape out of range: ${seedHistoryShape}`);
  planSeedSubRows({ totalRows: config.seedRows, dispatches: config.dispatches, seedHistoryShape });
  if (config.workers < 1 || config.workers > 64) fail(`--workers out of range: ${config.workers}`);
  if (config.rounds < 1 || config.rounds > 10) fail(`--rounds out of range: ${config.rounds}`);
  if (config.chunksPerRound < 1 || config.chunksPerRound > 200) fail(`--chunks-per-round out of range: ${config.chunksPerRound}`);
  if (config.chunkIntervalMs < 0 || config.chunkIntervalMs > 60_000) fail(`--chunk-interval-ms out of range: ${config.chunkIntervalMs}`);
  if (config.seed < 0) fail(`--seed out of range: ${config.seed}`);
  if (config.timeoutMs < 10_000) fail(`--timeout-ms too small: ${config.timeoutMs}`);
  // Sustained-only guards: defaults for non-sustained modes stay inert
  // (sustainedMs 0) and old configs without the fields remain valid.
  const sustainedMs = config.sustainedMs ?? 0;
  const windowMs = config.windowMs ?? 60_000;
  const pollMs = config.pollMs ?? 15_000;
  const rotateMs = config.rotateMs ?? 5_000;
  const chunkPadChars = config.chunkPadChars ?? 0;
  const maxTurns = config.maxTurns ?? 0;
  if (config.sustained) {
    if (sustainedMs < 10_000 || sustainedMs > 3_600_000) fail(`--sustained-ms out of range: ${sustainedMs}`);
    if (config.timeoutMs <= sustainedMs) fail(`--timeout-ms (${config.timeoutMs}) must exceed --sustained-ms (${sustainedMs})`);
    if (config.workers > 12) fail(`sustained --workers capped at 12: ${config.workers}`);
    if (config.cachedTabs > 12) fail(`sustained --cached-tabs capped at 12: ${config.cachedTabs}`);
  }
  if (windowMs < 1_000 || windowMs > 600_000) fail(`--window-ms out of range: ${windowMs}`);
  if (pollMs < 250 || pollMs > 120_000) fail(`--poll-ms out of range: ${pollMs}`);
  if (rotateMs < 250 || rotateMs > 120_000) fail(`--rotate-ms out of range: ${rotateMs}`);
  if (chunkPadChars < 0 || chunkPadChars > 1_000_000) fail(`--chunk-pad-chars out of range: ${chunkPadChars}`);
  if (maxTurns < 0 || maxTurns > 10_000) fail(`--max-turns out of range: ${maxTurns}`);
  // Card/working-set fields default-on in resolveProductConfig; old
  // configs without them stay valid (undefined = defaults apply downstream).
  const cardDiagnosticMs = config.cardDiagnosticMs ?? 30_000;
  if (cardDiagnosticMs < 0 || cardDiagnosticMs > 120_000) fail(`--card-diagnostic-ms out of range: ${cardDiagnosticMs}`);
  const cardBudgetMs = config.cardBudgetMs ?? null;
  if (cardBudgetMs !== null && (cardBudgetMs < 10 || cardBudgetMs > 60_000)) fail(`--card-budget-ms out of range: ${cardBudgetMs}`);
  // Operations: old configs without the fields default to disabled.
  const operations = config.operations ?? [];
  if (!Array.isArray(operations)) fail(`--operations must be a list`);
  for (const name of operations) {
    if (!OPERATION_ORDER.includes(name)) fail(`unknown operation: ${name}; expected one of: ${OPERATION_ORDER.join(", ")}`);
  }
  const opDeadlineMs = config.opDeadlineMs ?? DEFAULT_OP_DEADLINE_MS;
  if (opDeadlineMs < 5_000 || opDeadlineMs > 1_800_000) fail(`--op-deadline-ms out of range: ${opDeadlineMs}`);
  if (config.sustained && operations.length > 0) fail(`sustained mode does not support --operations (bounded: sustained stays golden-only)`);
}

export const DEFAULT_BUDGETS = {
  receiptToVisibleP95Ms: 250,
  tabSwitchP95Ms: 500,
  inputFeedbackP95Ms: 100,
  // No task-card budget by default: card freshness is diagnostic
  // measurement unless --card-budget-ms explicitly opts into a gate.
};

/** Bounded in-page retention for the Task-card/panel samplers. */
export const CARD_RECORDER_DEFAULTS = {
  maxCardSamples: 4096,
  maxPanelSamples: 1024,
  maxCardsPerFrame: 64,
  maxCardReceipts: 4096,
};
