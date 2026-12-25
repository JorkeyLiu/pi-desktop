/**
 * Config resolution for the heavy-session benchmark.
 *
 * Presets are deliberately few (see docs/performance/heavy-session-validation.md):
 * quick (smoke), light, and the two L3-rows arms. Every dimension the task
 * names — history rows, body bytes, dispatches, cached tabs, concurrency,
 * rate, duration, event count, mix, seed — is individually overridable;
 * L0-L5 are NOT enumerated as a cross-product here.
 *
 * Honesty rule: a run is labelled `L3` only when it carries roughly the
 * exemplar's ~300MB of fixture content. The presets below carry ~20k rows
 * at ~1KB/row (~20MB), so they are labelled `L3-rows` and the measured
 * fixture bytes are reported beside the label. Generating a 300MB fixture
 * inside this harness would multiply string copies in the test process
 * itself; the config guard refuses estimates above 256MB of history
 * content instead of OOMing silently.
 */

export const FIXTURE_CONTENT_LIMIT_BYTES = 256 * 1024 * 1024;

const MIXES = {
  // Producer lag probe arms: 98/1/1 and 60/20/20 (delta/child-end/snapshot).
  text: { delta: 98, taskStart: 0, taskSnapshot: 1, childEnd: 1 },
  lifecycle: { delta: 60, taskStart: 0, taskSnapshot: 20, childEnd: 20 },
  mixed: { delta: 70, taskStart: 10, taskSnapshot: 10, childEnd: 10 },
};

export const PRESETS = {
  quick: {
    label: "quick",
    historyRows: 1200,
    dispatches: 8,
    cachedTabs: 4,
    bodyBytes: 512,
    deltaBytes: 64,
    concurrency: 4,
    rate: 80,
    durationMs: 2_500,
    events: 200,
    mixName: "text",
  },
  light: {
    label: "light",
    historyRows: 165,
    dispatches: 1,
    cachedTabs: 1,
    bodyBytes: 512,
    deltaBytes: 64,
    concurrency: 1,
    rate: 80,
    durationMs: 10_000,
    events: 800,
    mixName: "text",
  },
  // ~20k rows (18,838 history + 166*7 chain rows + tail = 20,001),
  // 166 dispatches, 12 cached tabs, ~1KB per history row.
  "l3-text": {
    label: "L3-rows",
    historyRows: 18_838,
    dispatches: 166,
    cachedTabs: 12,
    bodyBytes: 1_024,
    deltaBytes: 128,
    concurrency: 12,
    rate: 80,
    durationMs: 10_000,
    events: 800,
    mixName: "text",
  },
  "l3-lifecycle": {
    label: "L3-rows",
    historyRows: 18_838,
    dispatches: 166,
    cachedTabs: 12,
    bodyBytes: 1_024,
    deltaBytes: 128,
    concurrency: 12,
    rate: 80,
    durationMs: 10_000,
    events: 800,
    mixName: "lifecycle",
  },
};

function parseMix(spec) {
  const mix = { delta: 0, taskStart: 0, taskSnapshot: 0, childEnd: 0 };
  const keys = { delta: "delta", "task-start": "taskStart", "task-snapshot": "taskSnapshot", "child-end": "childEnd" };
  for (const part of spec.split(",")) {
    const [key, raw] = part.split("=");
    if (!(key in keys) || raw === undefined || raw.trim() === "") {
      throw new Error(`--mix entry "${part}" must be delta|task-start|task-snapshot|child-end=<0..100>`);
    }
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0 || value > 100) throw new Error(`--mix value out of range: ${part}`);
    mix[keys[key]] = value;
  }
  const total = mix.delta + mix.taskStart + mix.taskSnapshot + mix.childEnd;
  if (Math.abs(total - 100) > 0.001) throw new Error(`--mix percentages must sum to 100, got ${total}`);
  return mix;
}

function numberArg(argv, name, fallback) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;
  const value = Number(argv[index + 1]);
  if (!Number.isFinite(value)) throw new Error(`${name} needs a numeric value`);
  return value;
}

function stringArg(argv, name, fallback) {
  const index = argv.indexOf(name);
  if (index === -1) return fallback;
  const value = argv[index + 1];
  if (!value || value.startsWith("--")) throw new Error(`${name} needs a value`);
  return value;
}

/** Approx history-content chars; the renderer reports the measured value. */
export function estimateHistoryContentBytes(config) {
  return config.historyRows * config.bodyBytes;
}

export function resolveConfig(argv) {
  const modeIndex = argv.indexOf("--mode");
  const mode = modeIndex === -1 ? "quick" : argv[modeIndex + 1];
  const preset = PRESETS[mode];
  if (!preset) {
    throw new Error(`unknown --mode "${mode}"; expected one of: ${Object.keys(PRESETS).join(", ")}`);
  }
  const mixName = stringArg(argv, "--mix-name", preset.mixName);
  const mix = argv.includes("--mix") ? parseMix(stringArg(argv, "--mix", "")) : { ...MIXES[mixName] };
  if (!MIXES[mixName] && !argv.includes("--mix")) throw new Error(`unknown --mix-name "${mixName}"`);

  const viewportRaw = stringArg(argv, "--viewport", "1600x1000");
  const viewportMatch = /^(\d+)x(\d+)$/.exec(viewportRaw);
  if (!viewportMatch) throw new Error(`--viewport must be WIDTHxHEIGHT, got "${viewportRaw}"`);

  const config = {
    mode,
    label: preset.label,
    historyRows: Math.round(numberArg(argv, "--history-rows", preset.historyRows)),
    dispatches: Math.round(numberArg(argv, "--dispatches", preset.dispatches)),
    cachedTabs: Math.round(numberArg(argv, "--cached-tabs", preset.cachedTabs)),
    bodyBytes: Math.round(numberArg(argv, "--body-bytes", preset.bodyBytes)),
    deltaBytes: Math.round(numberArg(argv, "--delta-bytes", preset.deltaBytes)),
    concurrency: Math.round(numberArg(argv, "--concurrency", preset.concurrency)),
    rate: numberArg(argv, "--rate", preset.rate),
    durationMs: Math.round(numberArg(argv, "--duration-ms", preset.durationMs)),
    events: Math.round(numberArg(argv, "--events", preset.events)),
    seed: Math.round(numberArg(argv, "--seed", 20260901)),
    // Opt-in fixed target pool (C): snapshot/child-end events target only
    // the first N fixture dispatches (cached scopes in the long arm).
    // 0 (default) = legacy all-live-tasks selection. C is the pool size,
    // D (--dispatches, total history) is unchanged; required taskStart=0.
    targetDispatches: Math.round(numberArg(argv, "--target-dispatches", 0)),
    // Opt-in main-message rotation: deltas per main assistant message
    // before a real message_end/turn boundary opens the next turn.
    // 0 (default) preserves the legacy single-tail payload stream exactly.
    mainMessageDeltas: Math.round(numberArg(argv, "--main-message-deltas", 0)),
    mix,
    mixName: argv.includes("--mix") ? "custom" : mixName,
    viewport: { width: Number(viewportMatch[1]), height: Number(viewportMatch[2]) },
    drainTimeoutMs: Math.round(numberArg(argv, "--drain-timeout-ms", 120_000)),
    startupTimeoutMs: Math.round(numberArg(argv, "--startup-timeout-ms", 180_000)),
    assertBudgets: argv.includes("--assert-budgets"),
    check: argv.includes("--check"),
    jsonPath: argv.includes("--json") ? stringArg(argv, "--json", "") : null,
    screenshotPath: argv.includes("--screenshot") ? stringArg(argv, "--screenshot", "") : null,
  };
  config.sessionId = `heavy-session-${config.seed}`;
  config.tailId = `${config.sessionId}-tail`;
  config.estimatedHistoryContentBytes = estimateHistoryContentBytes(config);
  config.estimatedTotalRows = config.historyRows + config.dispatches * 7 + 1;

  validateConfig(config);
  return config;
}

export function validateConfig(config) {
  const fail = (message) => { throw new Error(message); };
  if (config.historyRows < 0 || config.historyRows > 2_000_000) fail(`--history-rows out of range: ${config.historyRows}`);
  if (config.dispatches < 0 || config.dispatches > 100_000) fail(`--dispatches out of range: ${config.dispatches}`);
  if (config.cachedTabs < 0 || config.cachedTabs > config.dispatches) {
    fail(`--cached-tabs (${config.cachedTabs}) must be between 0 and --dispatches (${config.dispatches})`);
  }
  if (config.bodyBytes < 16 || config.bodyBytes > 1_000_000) fail(`--body-bytes out of range: ${config.bodyBytes}`);
  if (config.deltaBytes < 8 || config.deltaBytes > 1_000_000) fail(`--delta-bytes out of range: ${config.deltaBytes}`);
  if (config.concurrency < 1 || config.concurrency > 1000) fail(`--concurrency out of range: ${config.concurrency}`);
  if (!(config.rate > 0) || config.rate > 100_000) fail(`--rate out of range: ${config.rate}`);
  if (config.durationMs < 0 || config.durationMs > 24 * 3600 * 1000) fail(`--duration-ms out of range: ${config.durationMs}`);
  if (config.events < 1 || config.events > 100_000_000) fail(`--events out of range: ${config.events}`);
  if (config.seed < 0) fail(`--seed out of range: ${config.seed}`);
  if (!Number.isInteger(config.targetDispatches) || config.targetDispatches < 0 || config.targetDispatches > config.dispatches) {
    fail(`--target-dispatches (${config.targetDispatches}) must be between 0 and --dispatches (${config.dispatches}); 0 = legacy all-live selection`);
  }
  if (config.targetDispatches > 0 && config.mix.taskStart > 0) {
    // task-start is a DIFFERENT growth axis (new cards/scopes), not a
    // fixed-pool update. Fixed-pool mode refuses it explicitly instead of
    // silently excluding new tasks while claiming coverage.
    fail(`--target-dispatches ${config.targetDispatches} requires --mix task-start=0 (got ${config.mix.taskStart}); fixed-pool mode measures cached-history growth only, never new-task growth`);
  }
  if (config.mainMessageDeltas < 0 || config.mainMessageDeltas > 10_000_000) {
    fail(`--main-message-deltas out of range: ${config.mainMessageDeltas} (0 = legacy single-tail mode)`);
  }
  if (config.viewport.width < 320 || config.viewport.height < 240) fail(`--viewport too small: ${config.viewport.width}x${config.viewport.height}`);
  if (config.drainTimeoutMs < 1000) fail(`--drain-timeout-ms too small: ${config.drainTimeoutMs}`);
  if (config.estimatedHistoryContentBytes > FIXTURE_CONTENT_LIMIT_BYTES) {
    fail(
      `estimated history content ${config.estimatedHistoryContentBytes} bytes exceeds the ` +
      `${FIXTURE_CONTENT_LIMIT_BYTES}-byte harness guard; this slice does not materialize a ~300MB fixture ` +
      `(label such runs L3-rows and report measured bytes; see heavy-session-validation.md)`,
    );
  }
  if (config.mainMessageDeltas > 0) {
    // Bounded-body arithmetic for rotation runs: per-segment body cap and
    // the worst-case retained record memory are reported, never hidden.
    config.segmentBodyCapBytes = config.mainMessageDeltas * Math.max(8, config.deltaBytes);
    config.estimatedMainMessages = Math.ceil(config.events / (config.mainMessageDeltas + 5));
  }
  if (config.events > 200_000) {
    // Not fatal: long soaks are supported, but per-event records are retained
    // in the renderer, so the operator should know the memory shape.
    config.memoryWarning = `events=${config.events} retains per-event latency records in the renderer; prefer chunked runs`;
  }
}

/**
 * Recompute the honesty label from measured fixture stats. `L3` requires
 * exemplar-scale rows, dispatches AND ~300MB measured JSON bytes.
 */
export function labelForMeasuredFixture(measured) {
  const rows = measured?.rows ?? 0;
  const dispatches = measured?.dispatches ?? 0;
  const jsonBytes = measured?.fixtureJsonBytes ?? 0;
  if (rows >= 19_000 && dispatches >= 160 && jsonBytes >= 250 * 1024 * 1024) return "L3";
  if (rows >= 19_000 && dispatches >= 160) return "L3-rows";
  return "custom";
}
