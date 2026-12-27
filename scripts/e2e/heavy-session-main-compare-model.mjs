// Pure model for the comparative latest-MAIN selection measurement
// (scripts/e2e/heavy-session-main-compare.mjs): fixed parent, growing
// delegated (child) payload. No host, no clock, no I/O here — the runner
// executes the plan against an isolated real host over RPC. Deterministic
// in (config) so unit tests pin the scenario matrix and fixture shape.
//
// What is held fixed across scenarios ("fixed parent"): the main-scope
// skeleton — same main row ids/count/order, same Task call, same tail —
// built by `buildMainCompareRows`. Only two axes vary, one at a time from
// a shared baseline:
//   - delegated row count (--child-rows), body size fixed;
//   - delegated body size per row (--child-body-bytes), row count fixed.
// The measurement question: when the opening bounded-latest MAIN read for
// that fixed parent is selected (`session.get` with
// historyScope {kind:"main"}, a bounded messageLimit and the shipped
// child-facts projection), do its latency / returned bytes stay flat as
// the delegated bytes behind the Task call grow — and how does the plain
// (unprojected) span answer compare on the same fixture?

export const MAIN_COMPARE_DEFAULTS = Object.freeze({
  mainRows: 40, // top-level parent rows before the Task call (fixed)
  tailRows: 3, // top-level rows after the delegated block (fixed)
  baseChildRows: 100,
  baseChildBodyBytes: 1024,
  childRowsList: [0, 100, 1000],
  childBodyBytesList: [1024, 65536, 1048576],
  reps: 3,
  messageLimit: 100,
  projections: ["facts", "plain"],
});

const AT = "2026-01-01T00:00:00.000Z";

function intListArg(value, flag) {
  const parts = String(value).split(",").map((p) => p.trim()).filter(Boolean);
  const nums = parts.map((p) => Number(p));
  if (!parts.length || nums.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`${flag} must be a comma list of non-negative integers, got ${JSON.stringify(value)}`);
  }
  return nums;
}

function intArg(argv, flag, fallback) {
  const hit = argv.find((a) => a.startsWith(`${flag}=`));
  if (!hit) return fallback;
  const n = Number(hit.slice(flag.length + 1));
  if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} must be a non-negative integer`);
  return n;
}

/**
 * Parse `--flag=value` args (the heavy-harness convention). Unknown flags
 * are rejected so a typo cannot silently fix the wrong axis. `--dry-run`
 * and `--keep-tmp` are booleans; `--out=<path>` writes the JSON report.
 */
export function parseMainCompareArgs(argv = []) {
  const known = ["--child-rows", "--child-body-bytes", "--main-rows", "--base-child-rows", "--base-child-body-bytes", "--reps", "--message-limit", "--projection", "--out"];
  for (const arg of argv) {
    if (arg === "--dry-run" || arg === "--keep-tmp" || arg === "--help" || arg === "-h") continue;
    const flag = arg.split("=")[0];
    if (!known.includes(flag)) throw new Error(`unknown flag ${flag}; known: ${known.join(", ")} (+ --dry-run/--keep-tmp)`);
  }
  const projectionsRaw = argv.find((a) => a.startsWith("--projection="))?.slice("--projection=".length);
  const projections = projectionsRaw ? projectionsRaw.split(",").map((s) => s.trim()).filter(Boolean) : [...MAIN_COMPARE_DEFAULTS.projections];
  for (const p of projections) {
    if (p !== "facts" && p !== "plain") throw new Error(`--projection entries must be facts|plain, got ${JSON.stringify(p)}`);
  }
  const config = {
    mainRows: intArg(argv, "--main-rows", MAIN_COMPARE_DEFAULTS.mainRows),
    baseChildRows: intArg(argv, "--base-child-rows", MAIN_COMPARE_DEFAULTS.baseChildRows),
    baseChildBodyBytes: intArg(argv, "--base-child-body-bytes", MAIN_COMPARE_DEFAULTS.baseChildBodyBytes),
    childRowsList: argv.some((a) => a.startsWith("--child-rows="))
      ? intListArg(argv.find((a) => a.startsWith("--child-rows=")).slice("--child-rows=".length), "--child-rows")
      : [...MAIN_COMPARE_DEFAULTS.childRowsList],
    childBodyBytesList: argv.some((a) => a.startsWith("--child-body-bytes="))
      ? intListArg(argv.find((a) => a.startsWith("--child-body-bytes=")).slice("--child-body-bytes=".length), "--child-body-bytes")
      : [...MAIN_COMPARE_DEFAULTS.childBodyBytesList],
    reps: intArg(argv, "--reps", MAIN_COMPARE_DEFAULTS.reps),
    messageLimit: intArg(argv, "--message-limit", MAIN_COMPARE_DEFAULTS.messageLimit),
    projections,
    outPath: argv.find((a) => a.startsWith("--out="))?.slice("--out=".length) ?? null,
    dryRun: argv.includes("--dry-run"),
    keepTmp: argv.includes("--keep-tmp"),
  };
  if (config.reps < 1 || config.reps > 50) throw new Error(`--reps out of range (1..50): ${config.reps}`);
  if (config.messageLimit < 1 || config.messageLimit > 1000) throw new Error(`--message-limit out of range (1..1000): ${config.messageLimit}`);
  if (!config.projections.length) throw new Error("--projection must name at least one of facts|plain");
  config.tailRows = MAIN_COMPARE_DEFAULTS.tailRows;
  return config;
}

/**
 * Scenario matrix: the shared baseline, then one axis at a time. Deduped
 * by (childRows, childBodyBytes) in first-seen order; names are stable so
 * reports are diffable across runs.
 */
export function planMainCompareScenarios(config) {
  const scenarios = [];
  const seen = new Set();
  const add = (childRows, childBodyBytes, axis) => {
    const key = `${childRows}/${childBodyBytes}`;
    if (seen.has(key)) return;
    seen.add(key);
    scenarios.push({
      name: axis === "baseline" ? "baseline" : `${axis}-${axis === "rows" ? childRows : childBodyBytes}`,
      axis,
      childRows,
      childBodyBytes,
    });
  };
  add(config.baseChildRows, config.baseChildBodyBytes, "baseline");
  for (const rows of config.childRowsList) add(rows, config.baseChildBodyBytes, "rows");
  for (const bytes of config.childBodyBytesList) add(config.baseChildRows, bytes, "bytes");
  return scenarios;
}

/** Deterministic delegated body of exactly `bytes` UTF-8-ish chars. */
export function delegatedBody(seed, bytes) {
  const head = `delegated-${seed}-`;
  if (bytes <= head.length) return head.slice(0, bytes);
  return head + "x".repeat(bytes - head.length);
}

/**
 * The fixed-parent fixture rows (UiMessage shape the host imports).
 * Main skeleton is identical for every scenario; only the delegated block
 * between the Task row and the tail carrier changes. Even-index child
 * rows are assistant rows with a padded body; odd-index rows are Read
 * tool rows whose result text carries the padded body, mirroring the
 * heavy-session product seed's delegated shapes.
 */
export function buildMainCompareRows({ childRows, childBodyBytes, mainRows = MAIN_COMPARE_DEFAULTS.mainRows, tailRows = MAIN_COMPARE_DEFAULTS.tailRows }) {
  const rows = [];
  for (let i = 0; i < mainRows; i += 1) {
    const user = i % 2 === 0;
    rows.push({
      id: `main-${i}`,
      role: user ? "user" : "assistant",
      content: user ? `parent question ${i}` : `parent answer ${i}`,
      status: "complete",
      createdAt: AT,
    });
  }
  rows.push({
    id: "task-1",
    role: "tool",
    content: "",
    toolName: "Task",
    toolCallId: "task-1",
    toolStatus: "success",
    createdAt: AT,
    toolArgs: { agent: "explorer", description: "compare fixture", task: "synthetic delegated work" },
    toolResult: {
      content: [{ type: "text", text: "" }],
      details: {
        delegationId: "del-1",
        agent: "explorer",
        status: "completed",
        turns: 7,
        toolCalls: 9,
        usage: { inputTokens: 3000, outputTokens: 1500, totalTokens: 4500 },
      },
    },
  });
  for (let i = 0; i < childRows; i += 1) {
    const body = delegatedBody(i, childBodyBytes);
    if (i % 2 === 0) {
      rows.push({
        id: `child-${i}`,
        role: "assistant",
        content: body,
        status: "complete",
        createdAt: AT,
        parentToolCallId: "task-1",
        agentName: "explorer",
      });
    } else {
      rows.push({
        id: `child-${i}`,
        role: "tool",
        content: "",
        toolName: "Read",
        toolCallId: `child-call-${i}`,
        toolStatus: "success",
        createdAt: AT,
        parentToolCallId: "task-1",
        agentName: "explorer",
        toolArgs: { path: `fixture-${i}.txt` },
        toolResult: { content: [{ type: "text", text: body }] },
      });
    }
  }
  rows.push({ id: "tail-carrier", role: "assistant", content: "", status: "complete", createdAt: AT });
  rows.push({
    id: "tail-wait",
    role: "tool",
    content: "",
    toolName: "TaskWait",
    toolCallId: "tail-wait",
    toolStatus: "success",
    createdAt: AT,
    toolArgs: {},
    toolResult: {
      content: [{ type: "text", text: "" }],
      details: { delegations: [{ delegationId: "del-1", turns: 7, toolCalls: 9, usage: { inputTokens: 3000, outputTokens: 1500, totalTokens: 4500 } }] },
    },
  });
  if (tailRows > 2) {
    rows.push({ id: "main-tail", role: "assistant", content: "parent tail answer", status: "complete", createdAt: AT });
  }
  return rows;
}

/**
 * The opening bounded-latest MAIN read, exactly the shipped shape:
 * historyScope main + bounded limit; `facts` adds the child-facts
 * projection flag, `plain` is the same bounded read without it (the
 * unprojected span answer). No contentLimit: bodies are the measurement.
 */
export function buildMainSelectParams(sessionId, { messageLimit, projection }) {
  const params = { id: sessionId, messageLimit, historyScope: { kind: "main" } };
  if (projection === "facts") params.projectChildFacts = true;
  else if (projection !== "plain") throw new Error(`unknown projection ${JSON.stringify(projection)}`);
  return params;
}

/** Median of a non-empty number list (mean of the two middles when even). */
export function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Reduce one scenario's reps into the comparative record. `measurements`
 * carry per-rep {projection, durationMs, returnedBytes, returnedRows,
 * childRowsReturned, mainDisplayProjection}. Medians per projection are
 * the comparable figures; raw reps are retained for honesty (no min-only
 * cherry-picking).
 */
export function summarizeMainCompareScenario(scenario, measurements, persisted) {
  const byProjection = {};
  for (const m of measurements) {
    (byProjection[m.projection] ??= []).push(m);
  }
  const projections = {};
  for (const [name, reps] of Object.entries(byProjection)) {
    projections[name] = {
      reps: reps.length,
      durationMsMedian: median(reps.map((r) => r.durationMs)),
      durationMsMin: Math.min(...reps.map((r) => r.durationMs)),
      returnedBytesMedian: median(reps.map((r) => r.returnedBytes)),
      returnedRowsMedian: median(reps.map((r) => r.returnedRows)),
      childRowsReturnedMedian: median(reps.map((r) => r.childRowsReturned)),
      mainDisplayProjection: reps[0]?.mainDisplayProjection ?? null,
    };
  }
  return {
    name: scenario.name,
    axis: scenario.axis,
    childRows: scenario.childRows,
    childBodyBytes: scenario.childBodyBytes,
    delegatedBodyBytesTotal: scenario.childRows * scenario.childBodyBytes,
    persisted: persisted ?? null,
    projections,
    measurements,
  };
}
