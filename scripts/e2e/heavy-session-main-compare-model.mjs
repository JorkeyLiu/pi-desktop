// Pure model for the comparative latest-MAIN / cold-boot measurement
// (scripts/e2e/heavy-session-main-compare.mjs): fixed parent, fixed run
// count, growing delegated (child) payload. No host, no clock, no I/O
// here — the runner executes the plan against an isolated real host
// over RPC. Deterministic in (config) so unit tests pin the scenario
// matrix, fixture shape, request shapes, marker detection, and the
// semantic-equivalence folds.
//
// Surfaces compared (latest shipped behaviour vs the delegation-runs
// candidate; the candidate flag is `delegationRuns:true` added to the
// SAME request):
//   - main:    bounded latest `session.get` (historyScope main +
//              messageLimit) with `projectChildFacts:true`
//              (`facts`) vs the same + `delegationRuns:true`
//              (`facts-delegation`);
//   - runtime: cold-boot `session.get` with `runtimeProjection:true`
//              (`runtime`) vs the same + `delegationRuns:true`
//              (`runtime-delegation`).
// `plain` (bounded main, no flags) and `full` (unbounded unprojected)
// stay selectable as oracles; neither is a candidate.
//
// The optimized path is identified ONLY by the response marker, never
// by timing or bytes: a response carrying `delegationRuns:true` (at
// the result or session level) or an equivalent discriminant value
// (see `detectDelegationRunsMarker`) proves the candidate path ran.
// Its absence on a `*-delegation` request is the explicit OLD fallback
// (older host ignores the unknown flag and answers with the baseline
// shape) — reported as `fallback`, never silently relabelled.

export const MAIN_COMPARE_DEFAULTS = Object.freeze({
  mainRows: 40, // top-level parent rows before the first Task call (fixed)
  tailRows: 3, // top-level rows after the delegated blocks (fixed)
  runs: 3, // Task/settlement runs per scenario (fixed across scenarios)
  baseChildRows: 100, // total child rows across all runs at baseline
  baseChildBodyBytes: 1024,
  childRowsList: [0, 100, 1000],
  childBodyBytesList: [1024, 65536, 1048576],
  reps: 3,
  messageLimit: 100,
  projections: ["facts", "facts-delegation", "runtime", "runtime-delegation"],
  fixtures: ["canonical", "producer"],
});

/** Projection catalogue: the single place request shapes are defined. */
export const MAIN_COMPARE_PROJECTIONS = Object.freeze({
  facts: Object.freeze({ surface: "main", delegationRuns: false }),
  "facts-delegation": Object.freeze({ surface: "main", delegationRuns: true }),
  runtime: Object.freeze({ surface: "runtime", delegationRuns: false }),
  "runtime-delegation": Object.freeze({ surface: "runtime", delegationRuns: true }),
  plain: Object.freeze({ surface: "main", delegationRuns: false }),
  full: Object.freeze({ surface: "full", delegationRuns: false }),
});

const AT = "2026-01-01T00:00:00.000Z";

// The one synthetic agent name: every child row's `agentName` MUST
// equal its parent Task's details.agent (the host keys child lineage
// off that pair), so builders derive both from this constant.
const FIXTURE_AGENT = "explorer";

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
 * and `--keep-tmp` are booleans; `--out=<path>` writes the JSON report;
 * `--baseline=<report.json>` diffs medians against a previous run.
 */
export function parseMainCompareArgs(argv = []) {
  const known = ["--child-rows", "--child-body-bytes", "--main-rows", "--base-child-rows", "--base-child-body-bytes", "--runs", "--reps", "--message-limit", "--projection", "--fixture", "--out", "--baseline"];
  for (const arg of argv) {
    if (arg === "--dry-run" || arg === "--keep-tmp" || arg === "--help" || arg === "-h") continue;
    const flag = arg.split("=")[0];
    if (!known.includes(flag)) throw new Error(`unknown flag ${flag}; known: ${known.join(", ")} (+ --dry-run/--keep-tmp)`);
  }
  const projectionsRaw = argv.find((a) => a.startsWith("--projection="))?.slice("--projection=".length);
  const projections = projectionsRaw ? projectionsRaw.split(",").map((s) => s.trim()).filter(Boolean) : [...MAIN_COMPARE_DEFAULTS.projections];
  for (const p of projections) {
    if (!Object.hasOwn(MAIN_COMPARE_PROJECTIONS, p)) {
      throw new Error(`--projection entries must be one of ${Object.keys(MAIN_COMPARE_PROJECTIONS).join("|")}, got ${JSON.stringify(p)}`);
    }
  }
  const fixturesRaw = argv.find((a) => a.startsWith("--fixture="))?.slice("--fixture=".length);
  const fixtures = fixturesRaw !== undefined ? fixturesRaw.split(",").map((s) => s.trim()).filter(Boolean) : [...MAIN_COMPARE_DEFAULTS.fixtures];
  for (const f of fixtures) {
    if (f !== "canonical" && f !== "producer") throw new Error(`--fixture entries must be canonical|producer, got ${JSON.stringify(f)}`);
  }
  const config = {
    fixtures,
    mainRows: intArg(argv, "--main-rows", MAIN_COMPARE_DEFAULTS.mainRows),
    runs: intArg(argv, "--runs", MAIN_COMPARE_DEFAULTS.runs),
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
    baselinePath: argv.find((a) => a.startsWith("--baseline="))?.slice("--baseline=".length) ?? null,
    dryRun: argv.includes("--dry-run"),
    keepTmp: argv.includes("--keep-tmp"),
  };
  if (config.runs < 1 || config.runs > 100) throw new Error(`--runs out of range (1..100): ${config.runs}`);
  if (config.reps < 1 || config.reps > 50) throw new Error(`--reps out of range (1..50): ${config.reps}`);
  if (config.messageLimit < 1 || config.messageLimit > 1000) throw new Error(`--message-limit out of range (1..1000): ${config.messageLimit}`);
  if (!config.projections.length) throw new Error("--projection must name at least one projection");
  if (!config.fixtures.length) throw new Error("--fixture must name at least one fixture");
  config.tailRows = MAIN_COMPARE_DEFAULTS.tailRows;
  return config;
}

/**
 * Scenario matrix: the shared baseline, then one axis at a time. Deduped
 * by (childRows, childBodyBytes) in first-seen order; names are stable so
 * reports are diffable across runs. Run count and the main skeleton are
 * config constants — they never vary per scenario.
 */
export function planMainCompareScenarios(config) {
  const scenarios = [];
  const seen = new Set();
  const fixtures = config.fixtures ?? [...MAIN_COMPARE_DEFAULTS.fixtures];
  const add = (childRows, childBodyBytes, axis) => {
    for (const fixture of fixtures) {
      const key = `${fixture}/${childRows}/${childBodyBytes}`;
      if (seen.has(key)) continue;
      seen.add(key);
      scenarios.push({
        name: `${axis === "baseline" ? "baseline" : `${axis}-${axis === "rows" ? childRows : childBodyBytes}`}:${fixture}`,
        axis,
        fixture,
        childRows,
        childBodyBytes,
        runs: config.runs,
      });
    }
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
 * Split `total` child rows across `runs` runs as evenly as possible;
 * earlier runs absorb the remainder. Pure and deterministic so the
 * fixed-run-count axis stays comparable across scenarios.
 */
export function distributeChildRows(total, runs) {
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`runs must be a positive integer, got ${runs}`);
  const base = Math.floor(total / runs);
  const extra = total % runs;
  return Array.from({ length: runs }, (_, r) => base + (r < extra ? 1 : 0));
}

function runUsage(r) {
  return { inputTokens: 3000 + r * 100, outputTokens: 1500, totalTokens: 4500 + r * 100 };
}

/**
 * One run's settlement summary — the `delegationSummary` shape
 * (packages/agent-runtime/src/subagent-progress.ts): delegationId,
 * agent, modelId, thinkingLevel, status, startedAt, turns, toolCalls,
 * usage, contextTokens, completedAt. `settled` flips status/completedAt
 * and the final totals; a running summary reports live zeroes.
 */
function runSummary(r, settled) {
  return {
    delegationId: `del-${r}`,
    agent: FIXTURE_AGENT,
    modelId: "fixture-model",
    thinkingLevel: "medium",
    status: settled ? "completed" : "running",
    startedAt: 1000 + r * 1000,
    ...(settled ? { completedAt: 2000 + r * 1000 } : {}),
    turns: settled ? 7 + r : 0,
    toolCalls: settled ? 9 + r : 0,
    contextTokens: 10_000 + r * 1000,
    usage: runUsage(r),
  };
}

/**
 * The `Task` row exactly as the producer first persists it
 * (taskMessageSnapshot over the immediate running tool result,
 * runtime.ts tool_execution_end for the SUBAGENT tool + the running
 * result at runtime.ts:5814): id === toolCallId, content is the
 * STRINGIFIED tool result, toolStatus success, isError false, with
 * toolCompletedAt/toolDurationMs. The running form carries the
 * "Delegation del-N started: ..." content text and a running summary
 * with zero turns/toolCalls and NO completedAt.
 */
export function runningTaskRow(r, { startedAt = 1000 } = {}) {
  const result = {
    content: [{
      type: "text",
      text: `Delegation del-${r} started: the explorer subagent is working in the background (compare fixture run ${r}). Continue your own independent work, then call TaskWait with this delegationId to converge, or TaskStop to stop it.`,
    }],
    details: runSummary(r, false),
  };
  return {
    id: `task-${r}`,
    role: "tool",
    content: JSON.stringify(result),
    toolName: "Task",
    toolCallId: `task-${r}`,
    toolStatus: "success",
    createdAt: new Date(startedAt + r * 1000).toISOString(),
    isError: false,
    status: "complete",
    toolArgs: {
      agent: FIXTURE_AGENT,
      description: `compare fixture run ${r}`,
      task: "synthetic delegated work",
      ...(r > 0 ? { resume: `del-${r - 1}` } : {}),
    },
    toolResult: result,
    toolCompletedAt: new Date(startedAt + r * 1000 + 100).toISOString(),
    toolDurationMs: 100,
  };
}

/**
 * The same-id settlement rewrite of a Task row
 * (settledDelegationMessage, delegation-message.ts): the ORIGINAL row
 * refreshed in place — `content` becomes JSON.stringify of the new
 * result, `toolResult` becomes the settled result whose single text
 * block reads "Delegation del-N: completed." and whose details are the
 * settled summary. Persisted via `session.appendMessage` under the
 * event-persistence.ts:342 message_end-tool branch, so the host's
 * keep-last dedupe (sessions.rs dedupe_records) keeps THIS copy at the
 * row's first physical slot.
 */
export function settledTaskRow(runningRow, r) {
  const result = {
    content: [{ type: "text", text: `Delegation del-${r}: completed.` }],
    details: runSummary(r, true),
  };
  return { ...structuredClone(runningRow), content: JSON.stringify(result), toolResult: result };
}

/**
 * The converged TaskWait row as persisted by a tool_end
 * (event-persistence.ts tool branch): id === toolCallId, stringified
 * result content, details carrying the settled `snapshotWaitRecord`
 * entries (delegationId, agent, status, modelId, thinkingLevel,
 * startedAt, completedAt, toolCalls, turns, usage) for every run in
 * the chain — not just the latest, matching finalizeWaitResult over
 * all targets.
 */
export function taskWaitRow(runs) {
  const delegations = Array.from({ length: runs }, (_, r) => {
    const s = runSummary(r, true);
    return {
      delegationId: s.delegationId,
      agent: s.agent,
      status: s.status,
      modelId: s.modelId,
      thinkingLevel: s.thinkingLevel,
      startedAt: s.startedAt,
      completedAt: s.completedAt,
      toolCalls: s.toolCalls,
      turns: s.turns,
      usage: s.usage,
    };
  });
  const result = {
    content: [{ type: "text", text: delegations.map((d) => `Delegation ${d.delegationId}: completed.`).join("\n") }],
    details: { delegations },
  };
  return {
    id: "tail-wait",
    role: "tool",
    content: JSON.stringify(result),
    toolName: "TaskWait",
    toolCallId: "tail-wait",
    toolStatus: "success",
    createdAt: AT,
    isError: false,
    status: "complete",
    toolArgs: {},
    toolResult: result,
  };
}

/**
 * Producer-ordered append sequence for ONE run (the live shape):
 * running Task row first, then the child assistant/tool rows, then
 * the same-id settled Task rewrite. Appended through
 * `session.appendMessage` in this order, it exercises keep-last
 * dedupe on the Task id with children physically AFTER the running
 * row and BEFORE the settlement line — the interleaving a
 * canonical settled-only import never produces.
 */
export function buildProducerRunRows({ r, childRows, childBodyBytes }) {
  const rows = [runningTaskRow(r)];
  for (let i = 0; i < childRows; i += 1) {
    const body = delegatedBody(r * 100000 + i, childBodyBytes);
    if (i % 2 === 0) {
      rows.push({
        id: `child-${r}-${i}`,
        role: "assistant",
        content: body,
        status: "complete",
        createdAt: AT,
        parentToolCallId: `task-${r}`,
        agentName: FIXTURE_AGENT,
      });
    } else {
      rows.push({
        id: `child-${r}-${i}`,
        role: "tool",
        content: "",
        toolName: "Read",
        toolCallId: `child-call-${r}-${i}`,
        toolStatus: "success",
        createdAt: AT,
        parentToolCallId: `task-${r}`,
        agentName: FIXTURE_AGENT,
        toolArgs: { path: `fixture-${r}-${i}.txt` },
        toolResult: { content: [{ type: "text", text: body }] },
      });
    }
  }
  const lastChild = rows.at(-1);
  if (lastChild?.parentToolCallId === `task-${r}` && lastChild.role === "assistant") {
    lastChild.usage = { ...runUsage(r), operationId: `op-run-${r}` };
  }
  rows.push(settledTaskRow(rows[0], r));
  return rows;
}

/**
 * The producer-ordered fixture: the SAME fixed parent and run count
 * as the canonical settled fixture, but seeded the way the live
 * runtime persists it — import only the main skeleton prefix, then
 * `session.appendMessage` per row in producer order (running Task →
 * child tool/assistant rows → same-id settled Task rewrite → … →
 * TaskWait). `importRows`/`appendRows` split the rows for the runner:
 * the skeleton through the first carrier is imported, every remaining
 * row is appended in producer order. Deduped live rows are NOT
 * byte-equal to the canonical fixture by design (producer Task rows
 * carry stringified results and its TaskWait names every run; the
 * canonical rows carry empty-string contents and name only the
 * latest run) — both shapes are exercised deliberately.
 */
export function buildProducerCompareRows({ childRows, childBodyBytes, runs = MAIN_COMPARE_DEFAULTS.runs, mainRows = MAIN_COMPARE_DEFAULTS.mainRows, tailRows = MAIN_COMPARE_DEFAULTS.tailRows }) {
  const perRun = distributeChildRows(childRows, runs);
  const skeleton = [];
  for (let i = 0; i < mainRows; i += 1) {
    const user = i % 2 === 0;
    skeleton.push({
      id: `main-${i}`,
      role: user ? "user" : "assistant",
      content: user ? `parent question ${i}` : `parent answer ${i}`,
      status: "complete",
      createdAt: AT,
    });
  }
  skeleton.push({ id: "carrier-0", role: "assistant", content: "", status: "complete", createdAt: AT });
  const appends = [];
  for (let r = 0; r < runs; r += 1) {
    if (r > 0) appends.push({ id: `carrier-${r}`, role: "assistant", content: "", status: "complete", createdAt: AT });
    appends.push(...buildProducerRunRows({ r, childRows: perRun[r], childBodyBytes }));
  }
  appends.push({ id: "tail-carrier", role: "assistant", content: "", status: "complete", createdAt: AT });
  appends.push(taskWaitRow(runs));
  if (tailRows > 2) {
    appends.push({ id: "main-tail", role: "assistant", content: "parent tail answer", status: "complete", createdAt: AT });
  }
  return { importRows: skeleton, appendRows: appends, allRows: [...skeleton, ...appends] };
}

/**
 * Verify a full read of the producer fixture: keep-last dedupe must
 * serve exactly ONE Task row per run (the settled copy, at its first
 * physical slot), its details settled, every child row present under
 * its parent, and the TaskWait naming every run. Returns
 * `{ status: "pass"|"fail", failures: [...] }` with stable codes.
 */
export function producerPersistenceCheck(detail, { runs }) {
  const failures = [];
  const rows = rowsOf(detail);
  const byId = new Map();
  for (const row of rows) {
    if (byId.has(row.id)) failures.push(`duplicate:${row.id}`);
    byId.set(row.id, row);
  }
  for (let r = 0; r < runs; r += 1) {
    const task = byId.get(`task-${r}`);
    if (!task) {
      failures.push(`missing-task-${r}`);
      continue;
    }
    const details = task.toolResult?.details;
    if (details?.status !== "completed") failures.push(`task-${r}-not-settled:${details?.status ?? "none"}`);
    if (details?.delegationId !== `del-${r}`) failures.push(`task-${r}-delegation:${details?.delegationId ?? "none"}`);
    const text = task.toolResult?.content?.[0]?.text ?? task.content ?? "";
    if (!String(text).includes(`Delegation del-${r}: completed.`)) failures.push(`task-${r}-content-not-settled`);
  }
  const wait = byId.get("tail-wait");
  const named = wait?.toolResult?.details?.delegations?.map((d) => d.delegationId) ?? [];
  for (let r = 0; r < runs; r += 1) {
    if (!named.includes(`del-${r}`)) failures.push(`taskwait-missing-del-${r}`);
  }
  for (const row of rows) {
    if (row.parentToolCallId && !byId.has(row.parentToolCallId)) failures.push(`orphan:${row.id}`);
  }
  return { status: failures.length ? "fail" : "pass", failures };
}

/**
 * The fixed-parent fixture rows (UiMessage shape the host imports).
 * Main skeleton is identical for every scenario; only the delegated
 * blocks between/below the Task rows change. Each run mirrors the
 * persisted product shapes (heavy-session-product-seed): an assistant
 * carrier, a `Task` tool row whose result details are the settlement
 * (`delegationId`, `status`, `turns`, `toolCalls`, `usage`, resuming
 * the previous run's delegation from the second run on), then that
 * run's child block. A closing `TaskWait` carrier + tool row settles
 * the chain's latest delegation, as in the product seed. Even-index
 * child rows are assistant rows with a padded body (the run's last
 * assistant child carries usage, so `latestUsage` facts exist);
 * odd-index rows are Read tool rows whose result text carries the
 * padded body.
 */
export function buildMainCompareRows({ childRows, childBodyBytes, runs = MAIN_COMPARE_DEFAULTS.runs, mainRows = MAIN_COMPARE_DEFAULTS.mainRows, tailRows = MAIN_COMPARE_DEFAULTS.tailRows }) {
  if (!Number.isInteger(runs) || runs < 1) throw new Error(`runs must be a positive integer, got ${runs}`);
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
  const perRun = distributeChildRows(childRows, runs);
  let lastAssistantIndex = -1;
  for (let r = 0; r < runs; r += 1) {
    rows.push({ id: `carrier-${r}`, role: "assistant", content: "", status: "complete", createdAt: AT });
    const usage = runUsage(r);
    rows.push({
      id: `task-${r}`,
      role: "tool",
      content: "",
      toolName: "Task",
      toolCallId: `task-${r}`,
      toolStatus: "success",
      createdAt: AT,
      toolArgs: {
        agent: FIXTURE_AGENT,
        description: `compare fixture run ${r}`,
        task: "synthetic delegated work",
        ...(r > 0 ? { resume: `del-${r - 1}` } : {}),
      },
      toolResult: {
        content: [{ type: "text", text: "" }],
        details: {
          delegationId: `del-${r}`,
          agent: FIXTURE_AGENT,
          status: "completed",
          startedAt: 1000 + r * 1000,
          completedAt: 2000 + r * 1000,
          modelId: "fixture-model",
          thinkingLevel: "medium",
          turns: 7 + r,
          toolCalls: 9 + r,
          contextTokens: 10_000 + r * 1000,
          usage,
        },
      },
    });
    const count = perRun[r];
    for (let i = 0; i < count; i += 1) {
      const body = delegatedBody(r * 100000 + i, childBodyBytes);
      if (i % 2 === 0) {
        lastAssistantIndex = rows.length;
        rows.push({
          id: `child-${r}-${i}`,
          role: "assistant",
          content: body,
          status: "complete",
          createdAt: AT,
          parentToolCallId: `task-${r}`,
          agentName: FIXTURE_AGENT,
        });
      } else {
        rows.push({
          id: `child-${r}-${i}`,
          role: "tool",
          content: "",
          toolName: "Read",
          toolCallId: `child-call-${r}-${i}`,
          toolStatus: "success",
          createdAt: AT,
          parentToolCallId: `task-${r}`,
          agentName: FIXTURE_AGENT,
          toolArgs: { path: `fixture-${r}-${i}.txt` },
          toolResult: { content: [{ type: "text", text: body }] },
        });
      }
    }
    // Usage rides the run's last assistant child (when it has one), so
    // per-run `latestUsage` facts have a deterministic source.
    const lastChild = rows.at(-1);
    if (lastChild?.parentToolCallId === `task-${r}` && lastChild.role === "assistant") {
      lastChild.usage = { ...usage, operationId: `op-run-${r}` };
    }
    void lastAssistantIndex;
  }
  rows.push({ id: "tail-carrier", role: "assistant", content: "", status: "complete", createdAt: AT });
  const last = runs - 1;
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
      details: { delegations: [{ delegationId: `del-${last}`, turns: 7 + last, toolCalls: 9 + last, usage: runUsage(last) }] },
    },
  });
  if (tailRows > 2) {
    rows.push({ id: "main-tail", role: "assistant", content: "parent tail answer", status: "complete", createdAt: AT });
  }
  return rows;
}

/**
 * The `session.get` request shape for one projection — the single
 * definition both surfaces share. `facts`/`plain` are the bounded
 * latest-MAIN page; `runtime` is the plain unbounded unscoped
 * cold-boot read; `full` is the unbounded unprojected oracle read.
 * `*-delegation` adds `delegationRuns:true` to the identical request.
 */
export function buildSelectParams(sessionId, { messageLimit, projection }) {
  const meta = MAIN_COMPARE_PROJECTIONS[projection];
  if (!meta) throw new Error(`unknown projection ${JSON.stringify(projection)}`);
  let params;
  if (meta.surface === "main") {
    params = { id: sessionId, messageLimit, historyScope: { kind: "main" } };
    if (projection.startsWith("facts")) params.projectChildFacts = true;
  } else if (meta.surface === "runtime") {
    params = { id: sessionId, runtimeProjection: true };
  } else {
    params = { id: sessionId };
  }
  if (meta.delegationRuns) params.delegationRuns = true;
  return params;
}

/** Back-compat alias for the original bounded-main-only entry point. */
export function buildMainSelectParams(sessionId, options) {
  return buildSelectParams(sessionId, options);
}

/** Session object of a `session.get` result (`{session}` or bare detail). */
export function sessionOf(detail) {
  return detail?.session ?? detail ?? null;
}

/** Message rows of a `session.get` result. */
export function rowsOf(detail) {
  return sessionOf(detail)?.messages ?? [];
}

/**
 * Detect the delegation-runs optimized-path marker in a response.
 * The settled contract (packages/shared `hasIndependentDelegationRuns`)
 * is the LITERAL boolean `true` on the detail — `delegationRuns: true`
 * at result or session level. Anything else is legacy or malformed:
 * the string "true", numbers, arrays (ordinary `historyRuns` can never
 * count), and folded discriminants such as
 * `mainDisplayProjection: "delegationRuns"` do NOT prove the path ran.
 * This strictness is deliberate: accepting a near-miss would let an
 * old-host fallback pass as the optimized path. Returns
 * `{ present, source }` naming the exact location that matched.
 */
export function detectDelegationRunsMarker(detail) {
  const session = sessionOf(detail);
  const candidates = [
    ["result.delegationRuns", detail?.delegationRuns],
    ["session.delegationRuns", session?.delegationRuns],
  ];
  for (const [source, value] of candidates) {
    if (value === true) return { present: true, source };
  }
  return { present: false, source: null };
}

/**
 * Classify one response: `optimized` only when the marker proves the
 * candidate path ran; a requested-but-unmarked response is the old
 * `fallback` path, made explicit; anything else is `not-requested`.
 */
export function classifyDelegationRuns({ requested, detail }) {
  if (!requested) return "not-requested";
  return detectDelegationRunsMarker(detail).present ? "optimized" : "fallback";
}

/** Aggregate per-rep classifications: unanimous, or honestly `mixed`. */
export function aggregateDelegationRunsClassifications(classifications) {
  if (!classifications.length) return "not-measured";
  const unique = [...new Set(classifications)];
  return unique.length === 1 ? unique[0] : "mixed";
}

function cloneStripMarker(detail) {
  const copy = structuredClone(detail ?? null);
  const session = sessionOf(copy);
  if (copy && typeof copy === "object") delete copy.delegationRuns;
  if (session && typeof session === "object") delete session.delegationRuns;
  if (copy && typeof copy === "object") delete copy.delegationRunHistory;
  if (session && typeof session === "object") delete session.delegationRunHistory;
  return copy;
}

/**
 * Canonical form for display equivalence: the response minus the
 * `delegationRuns` echo and `delegationRunHistory` metadata (proof of
 * path and omitted-child stats, not display content; the metadata is
 * validated separately against the full read). Everything else
 * participates — including `mainDisplayProjection`, so a candidate
 * that changes the display projection value is a real difference,
 * never stripped away.
 */
export function canonicalForEquivalence(detail) {
  return cloneStripMarker(detail);
}

function deepEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/** First differing top-level key between two canonical details. */
function firstDifference(a, b) {
  const sessionA = sessionOf(a);
  const sessionB = sessionOf(b);
  const left = sessionA && typeof sessionA === "object" ? sessionA : a;
  const right = sessionB && typeof sessionB === "object" ? sessionB : b;
  const keys = new Set([...Object.keys(left ?? {}), ...Object.keys(right ?? {})]);
  for (const key of keys) {
    if (!deepEqual(left?.[key], right?.[key])) return key;
  }
  return null;
}

/**
 * Main-display equivalence: candidate vs baseline bounded facts page
 * must be canonically identical — same retained rows in order, same
 * `childRunFacts` on retained Task rows, same page cursors/scope.
 * Returns `{ status: "equal"|"different"|"not-measured", difference }`.
 */
export function mainDisplayEquivalence(baseline, candidate) {
  if (!baseline || !candidate) return { status: "not-measured", difference: null };
  const difference = firstDifference(canonicalForEquivalence(baseline), canonicalForEquivalence(candidate));
  return { status: difference ? "different" : "equal", difference };
}

/**
 * JS `split("\n")` line count of a tool result, mirroring the host's
 * `read_result_line_count` (runtime_projection.rs): string result
 * directly; else `content[]` block texts (non-text as "") joined with
 * "\n"; else top-level `text`; empty/none -> 0, else newlines + 1.
 */
export function readResultLineCountOf(toolResult) {
  let text = null;
  if (typeof toolResult === "string") {
    text = toolResult;
  } else if (Array.isArray(toolResult?.content)) {
    text = toolResult.content.map((b) => (b?.type === "text" && typeof b.text === "string" ? b.text : "")).join("\n");
  } else if (typeof toolResult?.text === "string") {
    text = toolResult.text;
  }
  if (!text) return 0;
  return text.split("\n").length;
}

/**
 * Resumed-history check for a runtime-projection answer against the
 * full unprojected read of the same fixture: identical row ids/order
 * (skeletons retained, nothing dropped), parent rows identical,
 * unstripped rows identical, and every reduced row's
 * `childPayloadSummary.readResultLineCount` (when present) matches
 * the count recomputed from the full row's tool result. Differences
 * are reported as stable codes, first occurrence wins in `difference`.
 */
export function runtimeVsFullEquivalence(runtimeDetail, fullDetail) {
  if (!runtimeDetail || !fullDetail) return { status: "not-measured", differences: [] };
  const runtimeRows = rowsOf(runtimeDetail);
  const fullRows = rowsOf(fullDetail);
  const differences = [];
  if (runtimeRows.length !== fullRows.length) differences.push("row-count");
  const fullById = new Map(fullRows.map((r) => [r.id, r]));
  for (let i = 0; i < runtimeRows.length; i += 1) {
    const row = runtimeRows[i];
    const full = fullById.get(row.id);
    if (!full) {
      differences.push(`unknown-id:${row.id}`);
      continue;
    }
    if (fullRows[i]?.id !== row.id) differences.push(`order:${row.id}`);
    const summary = row.childPayloadSummary;
    if (!summary) {
      if (!deepEqual(row, full)) differences.push(`row:${row.id}`);
      continue;
    }
    if (typeof summary.readResultLineCount === "number" && full.toolResult != null) {
      if (summary.readResultLineCount !== readResultLineCountOf(full.toolResult)) {
        differences.push(`line-count:${row.id}`);
      }
    }
  }
  return { status: differences.length ? "different" : "equal", differences: [...new Set(differences)] };
}

/** Runtime candidate vs runtime baseline: canonical equality (marker aside). */
export function runtimeEquivalence(baseline, candidate) {
  if (!baseline || !candidate) return { status: "not-measured", difference: null };
  const difference = firstDifference(canonicalForEquivalence(baseline), canonicalForEquivalence(candidate));
  return { status: difference ? "different" : "equal", difference };
}

/**
 * Delegation-runs storage footprint (crates/host-core
 * transcripts/delegation_runs.rs): beside the owner transcript sit
 * `<id>.delegation-runs.head` (trusted head, one JSON line),
 * `<id>.delegation-runs.gen<N>.snap` (complete snapshot state) and
 * `<id>.delegation-runs.gen<N>.tail` (append-only revisions since the
 * snapshot). Pure fold over a `{name, size}` file list so the runner's
 * before/after snapshots are unit-testable without a host. Absent
 * storage (legacy session, old host) reports `present:false` with null
 * sizes — never fabricated zeros.
 */
const DELEGATION_RUN_STORAGE_RE = /^(.+)\.delegation-runs\.(head|gen(\d+)\.(snap|tail))$/;

export function delegationRunStorageFromFiles(files) {
  let headBytes = null;
  let snapBytes = 0;
  let tailBytes = 0;
  let totalBytes = 0;
  let present = false;
  const generations = new Set();
  for (const file of files ?? []) {
    const match = DELEGATION_RUN_STORAGE_RE.exec(file?.name ?? "");
    if (!match || !Number.isSafeInteger(file?.size) || file.size < 0) continue;
    present = true;
    totalBytes += file.size;
    if (match[2] === "head") headBytes = file.size;
    else {
      generations.add(Number(match[3]));
      if (match[4] === "snap") snapBytes += file.size;
      else tailBytes += file.size;
    }
  }
  return {
    present,
    headBytes,
    snapBytes: present ? snapBytes : null,
    tailBytes: present ? tailBytes : null,
    totalBytes: present ? totalBytes : null,
    generations: [...generations].sort((a, b) => a - b),
  };
}

/**
 * The request shape of the authoritative scoped recovery read for one
 * delegation (the `kind:"delegation"` scope a pending-hydration resume
 * lazy-fetches). Scoped reads are never eligible for the independent
 * path, so this shape carries no `delegationRuns` flag.
 */
export function buildScopedSelectParams(sessionId, { delegationId }) {
  return { id: sessionId, historyScope: { kind: "delegation", id: delegationId } };
}

/**
 * Row ids an independent-boot answer must RETAIN from the full read:
 * every parent (main) row, structural `Task`/`TaskWait` rows including
 * nested ones, and the recovery-critical final assistant row per
 * `Task` call (the delegate's own last assistant row — report
 * evidence). Every other child row is an ordinary child the
 * independent path intentionally omits.
 */
export function expectedIndependentRetainedIds(fullDetail) {
  const rows = rowsOf(fullDetail);
  const retained = new Set();
  const finalAssistantByCall = new Map();
  for (const row of rows) {
    if (row.parentToolCallId && row.role === "assistant") finalAssistantByCall.set(row.parentToolCallId, row.id);
  }
  for (const row of rows) {
    const isStructural = row.toolName === "Task" || row.toolName === "TaskWait";
    const isFinalAssistant = row.parentToolCallId && finalAssistantByCall.get(row.parentToolCallId) === row.id;
    if (!row.parentToolCallId || isStructural || isFinalAssistant) retained.add(row.id);
  }
  return retained;
}

/**
 * Independent-boot equivalence: an opted-in, echoed (`delegationRuns`
 * literal true) runtime answer against the authoritative full read.
 * The independent path intentionally omits ordinary child rows, so
 * equality here means: exactly the retained set (see
 * `expectedIndependentRetainedIds`) is present, in full-read order,
 * byte-identical to the full rows (a `childPayloadSummary` reduction
 * is accepted only when its `readResultLineCount` recomputes from the
 * full row), and nothing else is retained. The `delegationRuns` echo
 * and the `delegationRunHistory` metadata are stripped before
 * comparison — metadata alone never causes a diff; the metadata is
 * validated separately against the full read by
 * `delegationRunHistoryCheck`. Any missing/extra/mutated retained row
 * is a real difference, never smoothed over.
 */
export function independentBootEquivalence(independentDetail, fullDetail) {
  if (!independentDetail || !fullDetail) {
    return { status: "not-measured", differences: [], omittedOrdinaryChildIds: null, retainedIds: null };
  }
  const independentRows = rowsOf(canonicalForEquivalence(independentDetail));
  const fullRows = rowsOf(fullDetail);
  const fullById = new Map(fullRows.map((r) => [r.id, r]));
  const retained = expectedIndependentRetainedIds(fullDetail);
  const differences = [];
  const independentIds = independentRows.map((r) => r.id);
  const expectedOrder = fullRows.filter((r) => retained.has(r.id)).map((r) => r.id);
  if (!deepEqual(independentIds.filter((id) => retained.has(id)), expectedOrder)) differences.push("retained-order");
  for (const row of independentRows) {
    const full = fullById.get(row.id);
    if (!full) {
      differences.push(`unknown-id:${row.id}`);
      continue;
    }
    if (!retained.has(row.id)) {
      differences.push(`unexpected-retained:${row.id}`);
      continue;
    }
    if (deepEqual(row, full)) continue;
    const summary = row.childPayloadSummary;
    const reductionMatches = summary && typeof summary.readResultLineCount === "number"
      && summary.readResultLineCount === readResultLineCountOf(full.toolResult);
    if (!reductionMatches) differences.push(`row:${row.id}`);
  }
  for (const id of retained) {
    if (!independentIds.includes(id)) differences.push(`missing-retained:${id}`);
  }
  return {
    status: differences.length ? "different" : "equal",
    differences: [...new Set(differences)],
    omittedOrdinaryChildIds: fullRows.filter((r) => !retained.has(r.id)).map((r) => r.id),
    retainedIds: [...retained],
  };
}

/**
 * Validate the independent boot's `delegationRunHistory` metadata
 * (`Array<{callId, childCount, readFiles, readLineCount, lastRowAt?}>`
 * — the missing-child count and per-run read stats for the children
 * the independent path omitted) against the authoritative full read.
 * Per entry: `callId` must name a `Task` call in the full read;
 * `childCount` must equal that call's TOTAL direct child rows
 * (`parentToolCallId === callId`) — never the omitted subset and
 * never the resume-chain total; the host folds it per call
 * (`DelegationRunRecord::fold_child`). `readFiles` must set-equal the
 * call's distinct child `Read` paths; `readLineCount` must equal the
 * summed read-result line counts of those `Read` rows; `lastRowAt`
 * (when present and the full rows carry parseable timestamps) must
 * equal the call's last child timestamp. Every call with omitted
 * children must carry an entry. Metadata is checked here, never by
 * row comparison, so its presence alone cannot cause an intentional
 * diff — but wrong or missing metadata fails.
 */
export function delegationRunHistoryCheck(detail, fullDetail) {
  if (!detail || !fullDetail) return { status: "not-measured", failures: [], entries: null };
  const history = sessionOf(detail)?.delegationRunHistory ?? detail?.delegationRunHistory ?? null;
  const failures = [];
  if (!Array.isArray(history)) {
    return { status: "fail", failures: ["run-history-not-array"], entries: null };
  }
  const fullRows = rowsOf(fullDetail);
  const retained = expectedIndependentRetainedIds(fullDetail);
  const taskCallIds = new Set(fullRows.filter((r) => r.toolName === "Task" && r.toolCallId).map((r) => r.toolCallId));
  const statsByCall = new Map();
  for (const callId of taskCallIds) {
    const children = fullRows.filter((r) => r.parentToolCallId === callId);
    const readRows = children.filter((r) => r.toolName === "Read");
    const stamps = children.map((r) => Date.parse(r.createdAt)).filter((n) => Number.isFinite(n));
    statsByCall.set(callId, {
      total: children.length,
      omitted: children.filter((r) => !retained.has(r.id)).length,
      readFiles: [...new Set(readRows.map((r) => r.toolArgs?.path).filter((p) => typeof p === "string"))],
      readLineCount: readRows.reduce((sum, r) => sum + readResultLineCountOf(r.toolResult), 0),
      lastRowAt: stamps.length ? Math.max(...stamps) : null,
    });
  }
  const seen = new Set();
  for (const entry of history) {
    const callId = entry?.callId;
    if (typeof callId !== "string" || !statsByCall.has(callId)) {
      failures.push(`run-history-unknown-call:${String(callId)}`);
      continue;
    }
    if (seen.has(callId)) failures.push(`run-history-duplicate:${callId}`);
    seen.add(callId);
    const stats = statsByCall.get(callId);
    if (entry.childCount !== stats.total) {
      failures.push(`run-history-child-count:${callId}`);
    }
    const entryFiles = Array.isArray(entry.readFiles) ? [...entry.readFiles].sort() : null;
    if (!entryFiles || !deepEqual(entryFiles, [...stats.readFiles].sort())) {
      failures.push(`run-history-read-files:${callId}`);
    }
    if (entry.readLineCount !== stats.readLineCount) {
      failures.push(`run-history-read-line-count:${callId}`);
    }
    if (entry.lastRowAt !== undefined && stats.lastRowAt !== null && entry.lastRowAt !== stats.lastRowAt) {
      failures.push(`run-history-last-row-at:${callId}`);
    }
  }
  for (const [callId, stats] of statsByCall) {
    if (stats.omitted > 0 && !seen.has(callId)) failures.push(`run-history-missing:${callId}`);
  }
  return { status: failures.length ? "fail" : "pass", failures: [...new Set(failures)], entries: history.length };
}

/**
 * Connected `Task`-call component of the resume chain containing
 * `target` (a delegation id or a bare call id), mirroring the host
 * scope selection (`transcripts/scope.rs` `chain_call_ids`): a
 * `resume` edge joins the resuming call to the call whose
 * `details.delegationId` it names (or to the bare call id it names),
 * self-edges add nothing, and only real `Task` call ids are members.
 * Exported so tests pin the chain the scoped oracle expects.
 */
export function delegationChainCallIds(fullDetail, target) {
  const rows = rowsOf(fullDetail);
  const tasks = rows.filter((r) => r.toolName === "Task" && (r.toolCallId ?? r.id));
  const callIds = new Set(tasks.map((r) => r.toolCallId ?? r.id));
  const callByDelegation = new Map();
  for (const task of tasks) {
    const delegationId = task.toolResult?.details?.delegationId;
    if (typeof delegationId === "string" && delegationId) callByDelegation.set(delegationId, task.toolCallId ?? task.id);
  }
  const neighbors = new Map();
  const link = (a, b) => {
    if (!neighbors.has(a)) neighbors.set(a, []);
    if (!neighbors.has(b)) neighbors.set(b, []);
    neighbors.get(a).push(b);
    neighbors.get(b).push(a);
  };
  for (const task of tasks) {
    const callId = task.toolCallId ?? task.id;
    const resume = typeof task.toolArgs?.resume === "string" ? task.toolArgs.resume.trim() : "";
    if (!resume) continue;
    const resolved = callByDelegation.get(resume) ?? resume;
    if (resolved === callId) continue;
    link(resolved, callId);
  }
  const seeds = tasks
    .filter((r) => r.toolResult?.details?.delegationId === target || (r.toolCallId ?? r.id) === target)
    .map((r) => r.toolCallId ?? r.id);
  const visited = new Set();
  const queue = [...seeds];
  while (queue.length) {
    const callId = queue.pop();
    if (visited.has(callId)) continue;
    visited.add(callId);
    for (const next of neighbors.get(callId) ?? []) queue.push(next);
  }
  return new Set([...visited].filter((callId) => callIds.has(callId)));
}

/**
 * Scoped-recovery equivalence: the authoritative scoped read for one
 * delegation (`historyScope {kind:"delegation", id}` — what a resume
 * lazy-fetches) against the full read. The host selects the whole
 * resume chain's children (`transcripts/scope.rs`: the connected
 * component around the target, direct children of every member call,
 * in physical order), so a query for either id of a chain returns
 * every chain child's rows — e.g. producer runs task-0/del-0 and
 * task-1/del-1 (resume del-0) with 50 children each: BOTH scoped
 * queries return all 100 rows in full-read order, not 50. The scoped
 * answer must carry exactly those rows, byte-identical — the rows
 * the independent boot omitted must be recoverable here in full. Any
 * missing, extra, reordered, or mutated row is a difference.
 */
export function scopedRecoveryEquivalence(scopedDetail, fullDetail, { delegationId } = {}) {
  if (!scopedDetail || !fullDetail) return { status: "not-measured", differences: [] };
  const scopedRows = rowsOf(scopedDetail);
  const fullRows = rowsOf(fullDetail);
  const task = fullRows.find((r) => r.toolName === "Task" && r.toolResult?.details?.delegationId === delegationId);
  if (!task) return { status: "not-measured", differences: [`unknown-delegation:${String(delegationId)}`] };
  const chainCallIds = delegationChainCallIds(fullDetail, delegationId);
  const expected = fullRows.filter((r) => r.parentToolCallId && chainCallIds.has(r.parentToolCallId));
  const differences = [];
  if (scopedRows.length !== expected.length) differences.push("row-count");
  const expectedById = new Map(expected.map((r) => [r.id, r]));
  scopedRows.forEach((row, i) => {
    const exp = expectedById.get(row.id);
    if (!exp) {
      differences.push(`unknown-id:${row.id}`);
      return;
    }
    if (expected[i]?.id !== row.id) differences.push(`order:${row.id}`);
    if (!deepEqual(row, exp)) differences.push(`row:${row.id}`);
  });
  const scopedIds = new Set(scopedRows.map((r) => r.id));
  for (const row of expected) {
    if (!scopedIds.has(row.id)) differences.push(`missing:${row.id}`);
  }
  return { status: differences.length ? "different" : "equal", differences: [...new Set(differences)] };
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
 * childRowsReturned, mainDisplayProjection, delegationRunsClassification,
 * delegationRunsMarkerSource}. Medians per projection are the comparable
 * figures; the FIRST rep (cold, right after the runner's process reopen)
 * is kept separately; raw reps are retained for honesty.
 */
export function summarizeMainCompareScenario(scenario, measurements, persisted, extras = {}) {
  const byProjection = {};
  for (const m of measurements) {
    (byProjection[m.projection] ??= []).push(m);
  }
  const projections = {};
  for (const [name, reps] of Object.entries(byProjection)) {
    const meta = MAIN_COMPARE_PROJECTIONS[name] ?? { surface: "unknown", delegationRuns: false };
    projections[name] = {
      surface: meta.surface,
      delegationRunsRequested: meta.delegationRuns === true,
      delegationRunsClassification: aggregateDelegationRunsClassifications(reps.map((r) => r.delegationRunsClassification ?? "not-requested")),
      delegationRunsMarkerSources: [...new Set(reps.map((r) => r.delegationRunsMarkerSource).filter(Boolean))],
      reps: reps.length,
      durationMsMedian: median(reps.map((r) => r.durationMs)),
      durationMsMin: Math.min(...reps.map((r) => r.durationMs)),
      durationMsFirst: reps[0]?.durationMs ?? null,
      // First opt-in rep measured on this process (the runner runs
      // NO oracle/full read before it, so it stays genuinely cold);
      // warmed stats cover the remaining reps only.
      durationMsWarmedMedian: reps.length > 1 ? median(reps.slice(1).map((r) => r.durationMs)) : null,
      durationMsWarmedMin: reps.length > 1 ? Math.min(...reps.slice(1).map((r) => r.durationMs)) : null,
      returnedBytesMedian: median(reps.map((r) => r.returnedBytes)),
      returnedRowsMedian: median(reps.map((r) => r.returnedRows)),
      childRowsReturnedMedian: median(reps.map((r) => r.childRowsReturned)),
      mainDisplayProjection: reps[0]?.mainDisplayProjection ?? null,
    };
  }
  return {
    name: scenario.name,
    axis: scenario.axis,
    fixture: scenario.fixture ?? null,
    childRows: scenario.childRows,
    childBodyBytes: scenario.childBodyBytes,
    runs: scenario.runs ?? null,
    delegatedBodyBytesTotal: scenario.childRows * scenario.childBodyBytes,
    reopenMs: extras.reopenMs ?? null,
    seedTimingMs: extras.seedTimingMs ?? null,
    producerPersistence: extras.producerPersistence ?? null,
    scopedRecovery: extras.scopedRecovery ?? null,
    fullOracle: extras.fullOracle ?? null,
    equivalence: extras.equivalence ?? null,
    persisted: persisted ?? null,
    projections,
    measurements,
  };
}

const scenarioKey = (s) => `${s.fixture ?? "canonical"}/${s.childRows}/${s.childBodyBytes}/${s.runs ?? ""}`;

/**
 * Diff this run's scenario medians against a previous report loaded
 * from `--baseline=<report.json>`. Pure: both reports are plain JSON
 * in this runner's own shape. Unmatched scenarios are reported, never
 * silently dropped.
 */
export function compareToBaseline(scenarios, baselineReport) {
  if (!baselineReport || !Array.isArray(baselineReport.scenarios)) {
    throw new Error("baseline report has no scenarios array");
  }
  const byKey = new Map(baselineReport.scenarios.map((s) => [scenarioKey(s), s]));
  return scenarios.map((scenario) => {
    const baseline = byKey.get(scenarioKey(scenario));
    if (!baseline) return { name: scenario.name, status: "no-baseline-match" };
    const projections = {};
    for (const [name, current] of Object.entries(scenario.projections ?? {})) {
      const prior = baseline.projections?.[name];
      if (!prior) {
        projections[name] = { status: "no-baseline-projection" };
        continue;
      }
      projections[name] = {
        status: "compared",
        durationMsMedian: current.durationMsMedian,
        baselineDurationMsMedian: prior.durationMsMedian ?? null,
        durationRatio: prior.durationMsMedian ? current.durationMsMedian / prior.durationMsMedian : null,
        returnedBytesMedian: current.returnedBytesMedian,
        baselineReturnedBytesMedian: prior.returnedBytesMedian ?? null,
        delegationRunsClassification: current.delegationRunsClassification,
        baselineDelegationRunsClassification: prior.delegationRunsClassification ?? null,
      };
    }
    return { name: scenario.name, fixture: scenario.fixture ?? null, childRows: scenario.childRows, childBodyBytes: scenario.childBodyBytes, runs: scenario.runs ?? null, status: "compared", projections };
  });
}
