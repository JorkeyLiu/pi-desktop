// Pure model for the cross-session concurrency benchmark
// (scripts/e2e-cross-session-concurrency.mjs): arg parsing, variant
// plan, request shapes, timing fold, canonical digests, and the
// replicate validity verdict. No host, no clock reads, no I/O here —
// the runner supplies measured timestamps and responses, this module
// only folds them. Deterministic in (config, timings, details) so the
// unit tests pin every verdict branch without a host.
//
// Scenario (the repeatable form of the scratch concurrent probe): one
// heavy delegating session A whose FIRST opted-in read on a cold host
// process builds its delegation-runs sidecars, while a batch of
// unrelated small ops (a tiny session B, a small delegating session,
// settings/health/list reads) is submitted just after A — never
// awaiting A first.
//   - clean-display: primary = A latest-main cold read
//     (historyScope main + messageLimit + projectChildFacts +
//     delegationRuns — the real renderer opt-in); batch = B/unrelated
//     only. The plain-facts oracle read (no delegationRuns opt-in)
//     runs AFTER the timed + warm phases so it cannot preheat the
//     layout the cold primary must build; instead the runner asserts
//     no A sidecars exist immediately before the primary. The cold
//     opted-in digest must still reproduce the plain digest exactly.
//   - clean-runtime: primary = A runtime cold read
//     (runtimeProjection + delegationRuns); batch = B/unrelated only.
//   - mixed-*: same primaries, but the batch also carries same-A
//     competitors (A main-window facts+delegationRuns, A getSummary).
// Validity is never a machine-dependent time threshold: a
// correctness miss is `fail` and outranks `invalid`; `invalid` (the
// batch was not submitted during the primary's flight — no overlap)
// applies only when every correctness check passed; `pass` requires
// the marker to prove the optimized path AND cold results to
// reproduce after warmup. Only `pass` replicates feed distributions.
import { createHash } from "node:crypto";

import {
  buildMainCompareRows,
  buildSelectParams,
  classifyDelegationRuns,
  detectDelegationRunsMarker,
  median,
  rowsOf,
  sessionOf,
} from "./heavy-session-main-compare-model.mjs";

export const CONCURRENCY_DEFAULTS = Object.freeze({
  // Both primary surfaces by default, clean batches only: the mixed
  // variants stay one flag away but are not the shipped scenario.
  variants: ["clean-display", "clean-runtime"],
  reps: 1,
  // Session A shape: the heavy-session-main-compare canonical fixture
  // at probe-comparable scale (fixed runs, many child rows).
  runs: 10,
  childRows: 20000,
  childBodyBytes: 1024,
  mainRows: 40,
  tailRows: 3,
  messageLimit: 100,
  // Primary-to-batch submit gap (the probe's 75ms). If the primary
  // finishes inside the gap on a fast machine the replicate is
  // flagged invalid (no overlap) instead of silently measuring a
  // sequential batch — raise --child-rows instead of lowering this.
  submitDelayMs: 75,
  // Small delegating session B shape (one run, a handful of rows).
  bDelegChildRows: 6,
  bDelegChildBodyBytes: 256,
  bDelegMainRows: 4,
});

export const CONCURRENCY_VARIANTS = Object.freeze({
  "clean-display": Object.freeze({ primary: "display", batchMode: "clean" }),
  "clean-runtime": Object.freeze({ primary: "runtime", batchMode: "clean" }),
  "mixed-display": Object.freeze({ primary: "display", batchMode: "mixed" }),
  "mixed-runtime": Object.freeze({ primary: "runtime", batchMode: "mixed" }),
});

function intArg(argv, flag, fallback) {
  const hit = argv.find((a) => a.startsWith(`${flag}=`));
  if (!hit) return fallback;
  const n = Number(hit.slice(flag.length + 1));
  if (!Number.isInteger(n) || n < 0) throw new Error(`${flag} must be a non-negative integer`);
  return n;
}

/**
 * Parse `--flag=value` args (the heavy-harness convention). Unknown
 * flags are rejected so a typo cannot silently shrink the fixture.
 * `--dry-run`/`--keep-tmp`/`--help` are booleans; `--out=<path>`
 * writes the JSON report.
 */
export function parseConcurrencyArgs(argv = []) {
  const known = ["--variant", "--reps", "--runs", "--child-rows", "--child-body-bytes", "--main-rows", "--message-limit", "--submit-delay-ms", "--out"];
  for (const arg of argv) {
    if (arg === "--dry-run" || arg === "--keep-tmp" || arg === "--help" || arg === "-h") continue;
    const flag = arg.split("=")[0];
    if (!known.includes(flag)) throw new Error(`unknown flag ${flag}; known: ${known.join(", ")} (+ --dry-run/--keep-tmp)`);
  }
  const variantsRaw = argv.find((a) => a.startsWith("--variant="))?.slice("--variant=".length);
  const variants = variantsRaw ? variantsRaw.split(",").map((s) => s.trim()).filter(Boolean) : [...CONCURRENCY_DEFAULTS.variants];
  for (const v of variants) {
    if (!Object.hasOwn(CONCURRENCY_VARIANTS, v)) {
      throw new Error(`--variant entries must be one of ${Object.keys(CONCURRENCY_VARIANTS).join("|")}, got ${JSON.stringify(v)}`);
    }
  }
  const config = {
    variants,
    reps: intArg(argv, "--reps", CONCURRENCY_DEFAULTS.reps),
    runs: intArg(argv, "--runs", CONCURRENCY_DEFAULTS.runs),
    childRows: intArg(argv, "--child-rows", CONCURRENCY_DEFAULTS.childRows),
    childBodyBytes: intArg(argv, "--child-body-bytes", CONCURRENCY_DEFAULTS.childBodyBytes),
    mainRows: intArg(argv, "--main-rows", CONCURRENCY_DEFAULTS.mainRows),
    messageLimit: intArg(argv, "--message-limit", CONCURRENCY_DEFAULTS.messageLimit),
    submitDelayMs: intArg(argv, "--submit-delay-ms", CONCURRENCY_DEFAULTS.submitDelayMs),
    outPath: argv.find((a) => a.startsWith("--out="))?.slice("--out=".length) ?? null,
    dryRun: argv.includes("--dry-run"),
    keepTmp: argv.includes("--keep-tmp"),
    tailRows: CONCURRENCY_DEFAULTS.tailRows,
    bDelegChildRows: CONCURRENCY_DEFAULTS.bDelegChildRows,
    bDelegChildBodyBytes: CONCURRENCY_DEFAULTS.bDelegChildBodyBytes,
    bDelegMainRows: CONCURRENCY_DEFAULTS.bDelegMainRows,
  };
  if (!config.variants.length) throw new Error("--variant must name at least one variant");
  if (config.runs < 1 || config.runs > 100) throw new Error(`--runs out of range (1..100): ${config.runs}`);
  if (config.reps < 1 || config.reps > 20) throw new Error(`--reps out of range (1..20): ${config.reps}`);
  if (config.childRows < 1 || config.childRows > 200000) throw new Error(`--child-rows out of range (1..200000): ${config.childRows}`);
  if (config.childBodyBytes < 0 || config.childBodyBytes > 1048576) throw new Error(`--child-body-bytes out of range (0..1048576): ${config.childBodyBytes}`);
  if (config.messageLimit < 1 || config.messageLimit > 1000) throw new Error(`--message-limit out of range (1..1000): ${config.messageLimit}`);
  if (config.submitDelayMs > 5000) throw new Error(`--submit-delay-ms out of range (0..5000): ${config.submitDelayMs}`);
  return config;
}

/**
 * Replicate plan: every (variant, rep) runs against its OWN fresh
 * isolated data dir seeded from scratch, so each cold phase is a
 * genuine first opted-in build on a cold host process.
 */
export function planConcurrencyRuns(config) {
  const runs = [];
  for (const variant of config.variants) {
    const { primary, batchMode } = CONCURRENCY_VARIANTS[variant];
    for (let rep = 1; rep <= config.reps; rep += 1) {
      runs.push({ name: `${variant}/rep${rep}`, variant, primary, batchMode, rep });
    }
  }
  return runs;
}

/**
 * Namespace every fixture row id (and the cross-references keyed off
 * them) under one session prefix. The canonical builders reuse the
 * same row ids for every session (`main-0`, `task-0`, `del-0`, …)
 * while the host's messages table is global, so seeding A and B into
 * one data dir without namespacing collides on import. This remaps
 * only identity fields: id, toolCallId, parentToolCallId,
 * delegationId(s), resume links, and usage operationIds.
 */
export function prefixFixtureRows(rows, prefix) {
  const mapId = (value) => (typeof value === "string" ? `${prefix}-${value}` : value);
  return rows.map((row) => {
    const copy = structuredClone(row);
    if (typeof copy.id === "string") copy.id = mapId(copy.id);
    if (typeof copy.toolCallId === "string") copy.toolCallId = mapId(copy.toolCallId);
    if (typeof copy.parentToolCallId === "string") copy.parentToolCallId = mapId(copy.parentToolCallId);
    if (typeof copy.toolArgs?.resume === "string") copy.toolArgs.resume = mapId(copy.toolArgs.resume);
    const details = copy.toolResult?.details;
    if (details && typeof details === "object") {
      if (typeof details.delegationId === "string") details.delegationId = mapId(details.delegationId);
      if (Array.isArray(details.delegations)) {
        for (const d of details.delegations) {
          if (typeof d?.delegationId === "string") d.delegationId = mapId(d.delegationId);
        }
      }
    }
    const usage = copy.usage;
    if (usage && typeof usage === "object") {
      if (typeof usage.operationId === "string") usage.operationId = mapId(usage.operationId);
      if (Array.isArray(usage.operations)) {
        for (const op of usage.operations) {
          if (typeof op?.operationId === "string") op.operationId = mapId(op.operationId);
        }
      }
    }
    return copy;
  });
}

/** Session A fixture rows: the existing canonical main-compare builder. */
export function buildHeavySessionRows(config) {
  return prefixFixtureRows(buildMainCompareRows({
    childRows: config.childRows,
    childBodyBytes: config.childBodyBytes,
    runs: config.runs,
    mainRows: config.mainRows,
    tailRows: config.tailRows,
  }), "a");
}

/**
 * Row count of the canonical fixture WITHOUT building it (dry-run
 * must stay lightweight: no materializing or stringifying a huge
 * fixture just to print the plan). Mirrors buildMainCompareRows:
 * mainRows + per run (carrier + Task + its children) + tail carrier
 * + TaskWait + one tail row when tailRows > 2.
 */
export function canonicalRowsEstimate({ mainRows, runs, childRows, tailRows }) {
  return mainRows + runs * 2 + childRows + 2 + (tailRows > 2 ? 1 : 0);
}

/**
 * Tiny non-delegating session B rows: three ordinary turns. Kept
 * minimal on purpose — B is the "unrelated small main-window session
 * the user is watching while A builds".
 */
export function buildTinySessionRows() {
  const at = (i) => new Date(Date.UTC(2026, 0, 1) + i * 1000).toISOString();
  return [
    { id: "b-user-0", role: "user", content: "synthetic tiny B question", status: "complete", createdAt: at(10) },
    { id: "b-asst-1", role: "assistant", content: "synthetic tiny B answer", status: "complete", createdAt: at(11) },
    { id: "b-user-2", role: "user", content: "synthetic tiny B followup", status: "complete", createdAt: at(12) },
  ];
}

/**
 * Small delegating session B rows: the same canonical builder at
 * one-run scale. Its cold opted-in read must take its own sidecar
 * build while A is in flight.
 */
export function buildDelegatingSessionRows(config) {
  return prefixFixtureRows(buildMainCompareRows({
    childRows: config.bDelegChildRows,
    childBodyBytes: config.bDelegChildBodyBytes,
    runs: 1,
    mainRows: config.bDelegMainRows,
    tailRows: config.tailRows,
  }), "bd");
}

/** The cold primary request for a variant surface. */
export function primarySelectParams(sessionId, config, primary) {
  return buildSelectParams(sessionId, {
    messageLimit: config.messageLimit,
    projection: primary === "display" ? "facts-delegation" : "runtime-delegation",
  });
}

/** The plain (non-opted-in) bounded main read: the display oracle. */
export function plainFactsParams(sessionId, config) {
  return buildSelectParams(sessionId, { messageLimit: config.messageLimit, projection: "facts" });
}

/**
 * The concurrent batch plan. `expectMarker` marks ops whose opted-in
 * response MUST carry the literal delegationRuns:true proof (the
 * delegating sessions); the tiny session is requested opted-in but
 * serves no eligible runs on some hosts/surfaces, so its marker is
 * recorded, never required — its digest equality is the proof.
 * Clean batches exclude every same-A competitor.
 */
export function buildBatchPlan({ aSessionId, bTinySessionId, bDelegSessionId, batchMode, messageLimit }) {
  const mainDeleg = (id) => buildSelectParams(id, { messageLimit, projection: "facts-delegation" });
  const mainFacts = (id) => buildSelectParams(id, { messageLimit, projection: "facts" });
  const full = [
    { label: "B_tiny_main_facts_deleg", method: "session.get", params: mainDeleg(bTinySessionId), requestedDelegationRuns: true, expectMarker: false },
    { label: "B_tiny_main_facts", method: "session.get", params: mainFacts(bTinySessionId), requestedDelegationRuns: false, expectMarker: false },
    { label: "B_deleg_main_facts_deleg", method: "session.get", params: mainDeleg(bDelegSessionId), requestedDelegationRuns: true, expectMarker: true },
    { label: "A_main_facts_deleg", method: "session.get", params: mainDeleg(aSessionId), requestedDelegationRuns: true, expectMarker: true, sameSessionCompetitor: true },
    { label: "A_getSummary", method: "session.getSummary", params: { id: aSessionId }, requestedDelegationRuns: false, expectMarker: false, sameSessionCompetitor: true },
    { label: "B_tiny_getSummary", method: "session.getSummary", params: { id: bTinySessionId }, requestedDelegationRuns: false, expectMarker: false },
    { label: "settings_get", method: "settings.get", params: {}, requestedDelegationRuns: false, expectMarker: false },
    { label: "app_health", method: "app.health", params: {}, requestedDelegationRuns: false, expectMarker: false },
    { label: "session_list", method: "session.list", params: {}, requestedDelegationRuns: false, expectMarker: false },
    { label: "projects_list", method: "projects.list", params: {}, requestedDelegationRuns: false, expectMarker: false },
  ];
  return batchMode === "clean" ? full.filter((op) => !op.sameSessionCompetitor) : full;
}

/** Labels whose sequential pre-A reads warm the tiny/unrelated ops. */
export const PRE_A_SEQUENTIAL_LABELS = Object.freeze([
  "B_tiny_main_facts_deleg",
  "B_tiny_main_facts",
  "B_tiny_getSummary",
  "settings_get",
  "app_health",
  "session_list",
  "projects_list",
]);

function sortKeysDeep(value) {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = sortKeysDeep(value[key]);
    return out;
  }
  return value;
}

/**
 * Canonical result digest for cold-vs-warm / cold-vs-plain equality:
 * the response minus the delegationRuns echo and delegationRunHistory
 * metadata (path proof, validated separately) and minus
 * session.updatedAt (a read must not be judged changed by a touch).
 * Everything else participates. Digests only — raw results (settings
 * values, list contents) never enter the report.
 */
export function canonicalDigest(detail) {
  const copy = structuredClone(detail ?? null);
  const session = sessionOf(copy);
  if (copy && typeof copy === "object") delete copy.delegationRuns;
  if (session && typeof session === "object") {
    delete session.delegationRuns;
    delete session.delegationRunHistory;
    delete session.updatedAt;
  }
  return createHash("sha256").update(JSON.stringify(sortKeysDeep(copy))).digest("hex");
}

/**
 * One measured op, reduced to reportable facts (never raw values for
 * list/settings ops: counts only). `detail` is the RPC result;
 * `error` is a captured RPC failure message.
 */
export function opDetail(detail, { requestedDelegationRuns = false, error = null } = {}) {
  const session = sessionOf(detail);
  const rows = rowsOf(detail);
  const out = {
    error,
    returnedRows: rows.length,
    childRowsReturned: rows.filter((m) => m?.parentToolCallId).length,
    delegationRuns: detectDelegationRunsMarker(detail),
    classification: classifyDelegationRuns({ requested: requestedDelegationRuns, detail }),
    delegationRunHistoryEntries: Array.isArray(session?.delegationRunHistory) ? session.delegationRunHistory.length : null,
    canonicalDigest: detail == null ? null : canonicalDigest(detail),
  };
  if (Array.isArray(detail?.sessions)) out.sessionListCount = detail.sessions.length;
  if (Array.isArray(detail?.projects)) out.projectsCount = detail.projects.length;
  return out;
}

/**
 * Fold measured timings against the primary's flight. Timings are
 * `{ submitMs, completeMs }` on one monotone clock (the runner's
 * performance.now); `durationMs` is derived, never trusted as input.
 * An op overlaps the primary when it was submitted before the
 * primary completed and completed after the primary was submitted.
 */
export function foldOpTiming(primary, timing) {
  const durationMs = timing.completeMs - timing.submitMs;
  return {
    submitOffsetFromPrimaryMs: round2(timing.submitMs - primary.submitMs),
    completeOffsetFromPrimaryMs: round2(timing.completeMs - primary.submitMs),
    completeMinusPrimaryCompleteMs: round2(timing.completeMs - primary.completeMs),
    submittedDuringPrimary: timing.submitMs < primary.completeMs,
    overlapsPrimary: timing.submitMs < primary.completeMs && timing.completeMs > primary.submitMs,
    completedBeforePrimary: timing.completeMs < primary.completeMs,
    durationMs: round2(durationMs),
  };
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

/**
 * Replicate verdict. Inputs are already-folded records:
 *   primary:     { timing, detail }   (detail from opDetail)
 *   batch:       [{ label, expectMarker, fold, detail }]
 *   preA:        { [label]: detail }  sequential controls
 *   warm:        { display, runtime, bDeleg, plainFacts } sequential
 *                warm reads taken AFTER the timed phase (plainFacts
 *                is the display oracle, deliberately last)
 *   noSidecarsBeforePrimary: boolean  no A sidecars immediately
 *                before the primary submit (the cold-build proof)
 *   sidecarsCreatedForA: boolean      delegation-runs .head+.snap present after
 *   runs:        expected delegation run count for session A
 * Correctness failures outrank no-overlap: `fail` when any
 * correctness check missed; `invalid` only when correctness passed
 * but the batch never overlapped the primary's flight.
 */
export function evaluateReplicate({ primaryKind, runs, primary, batch, preA, warm, noSidecarsBeforePrimary, sidecarsCreatedForA }) {
  const checks = {};
  const invalidReasons = [];

  checks.primaryNoError = primary.detail.error == null;
  checks.allBatchNoError = batch.every((op) => op.detail.error == null);
  checks.primaryOptimizedMarker = primary.detail.classification === "optimized";
  checks.expectMarkedBatchOptimized = batch.filter((op) => op.expectMarker).every((op) => op.detail.classification === "optimized");
  checks.sidecarsCreatedForA = sidecarsCreatedForA === true;
  checks.noSidecarsBeforePrimary = noSidecarsBeforePrimary === true;

  const overlapped = batch.filter((op) => op.fold.overlapsPrimary).length;
  checks.batchOverlapsPrimary = batch.length > 0 && overlapped === batch.length;
  if (!checks.batchOverlapsPrimary) {
    invalidReasons.push(
      `batch did not overlap the primary flight (${overlapped}/${batch.length} ops overlapped; primary durationMs=${primary.fold.durationMs}) — increase --child-rows/--child-body-bytes or --submit-delay-ms`,
    );
  }

  if (primaryKind === "runtime") {
    checks.primaryHistoryEntriesEqRuns = primary.detail.delegationRunHistoryEntries === runs;
    checks.primaryDigestEqWarmRuntime = primary.detail.canonicalDigest === warm.runtime?.canonicalDigest;
  } else {
    checks.primaryDisplayPage = primary.detail.returnedRows > 0 && primary.detail.childRowsReturned === 0;
    const plain = warm.plainFacts;
    checks.warmPlainFactsNoError = plain != null && plain.error == null;
    checks.primaryDigestEqPlainFacts = plain != null && primary.detail.canonicalDigest === plain.canonicalDigest;
    checks.primaryDigestEqWarmDisplay = primary.detail.canonicalDigest === warm.display?.canonicalDigest;
    checks.warmRuntimeHistoryEntriesEqRuns = warm.runtime?.delegationRunHistoryEntries === runs;
    checks.warmRuntimeOptimizedMarker = warm.runtime?.classification === "optimized";
  }

  // Stable controls: the concurrent answer must reproduce the
  // sequential pre-A answer. Digests where the payload is stable
  // within a replicate; counts for the list ops (their rows carry
  // timestamps that are not worth digesting). app_health has no
  // stable comparable field — its no-error check above is its proof.
  const coldOf = (label) => batch.find((op) => op.label === label)?.detail;
  const digestEqPreA = (label) => {
    const cold = coldOf(label);
    const pre = preA[label];
    return cold != null && pre != null && cold.canonicalDigest === pre.canonicalDigest;
  };
  const countEqPreA = (label, key) => {
    const cold = coldOf(label);
    const pre = preA[label];
    return cold != null && pre != null && cold[key] != null && cold[key] === pre[key];
  };
  checks.bTinyDigestEqPreA = digestEqPreA("B_tiny_main_facts_deleg");
  checks.bTinyFactsDigestEqPreA = digestEqPreA("B_tiny_main_facts");
  checks.bTinySummaryDigestEqPreA = digestEqPreA("B_tiny_getSummary");
  checks.settingsDigestEqPreA = digestEqPreA("settings_get");
  checks.sessionListCountEqPreA = countEqPreA("session_list", "sessionListCount");
  checks.projectsCountEqPreA = countEqPreA("projects_list", "projectsCount");

  // The delegating B: its cold concurrent answer (marker required
  // above via expectMarker) must reproduce the warm sequential read
  // taken after its own sidecars were built.
  const bDelegCold = coldOf("B_deleg_main_facts_deleg");
  checks.bDelegDigestEqWarm = bDelegCold != null && warm.bDeleg != null && bDelegCold.canonicalDigest === warm.bDeleg.canonicalDigest;
  checks.bDelegWarmOptimizedMarker = warm.bDeleg?.classification === "optimized";

  // Mixed batches: the same-A competitor answers must also reproduce
  // after warmup (display surface digest, its own surface).
  const aCold = batch.find((op) => op.label === "A_main_facts_deleg")?.detail;
  if (aCold) {
    checks.aCompetitorDigestEqWarmDisplay = aCold.canonicalDigest === warm.display?.canonicalDigest;
  }

  const correctnessOk = Object.entries(checks).every(([key, ok]) => key === "batchOverlapsPrimary" || ok);
  const verdict = !correctnessOk ? "fail" : invalidReasons.length ? "invalid" : "pass";
  return { checks, invalidReasons, verdict };
}

/** Distribution summary over replicate values (null when empty). */
export function summarizeDistribution(values) {
  const clean = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!clean.length) return null;
  return { n: clean.length, min: clean[0], median: median(clean), max: clean.at(-1), values: clean };
}

/**
 * Per-variant summary across replicates: primary duration, and per
 * batch label its duration + completion relative to the primary.
 * Only `pass` replicates contribute to the distributions (a fail or
 * invalid replicate's timings are still in its own record, never
 * averaged in). No thresholds — distributions are reported, never
 * judged.
 */
export function summarizeReplicates(replicates) {
  const byVariant = {};
  for (const rep of replicates) {
    const bucket = (byVariant[rep.variant] ??= { replicates: 0, verdicts: {}, primaryDurationMs: [], byLabel: {} });
    bucket.replicates += 1;
    bucket.verdicts[rep.verdict] = (bucket.verdicts[rep.verdict] ?? 0) + 1;
    if (rep.verdict !== "pass") continue;
    bucket.primaryDurationMs.push(rep.primary.durationMs);
    for (const op of rep.batch) {
      const label = (bucket.byLabel[op.label] ??= { durationMs: [], completeMinusPrimaryCompleteMs: [], completedBeforePrimary: 0 });
      label.durationMs.push(op.durationMs);
      label.completeMinusPrimaryCompleteMs.push(op.completeMinusPrimaryCompleteMs);
      if (op.completedBeforePrimary) label.completedBeforePrimary += 1;
    }
  }
  const summary = {};
  for (const [variant, bucket] of Object.entries(byVariant)) {
    const byLabel = {};
    for (const [label, vals] of Object.entries(bucket.byLabel)) {
      byLabel[label] = {
        durationMs: summarizeDistribution(vals.durationMs),
        completeMinusPrimaryCompleteMs: summarizeDistribution(vals.completeMinusPrimaryCompleteMs),
        completedBeforePrimaryCount: vals.completedBeforePrimary,
      };
    }
    summary[variant] = {
      replicates: bucket.replicates,
      verdicts: bucket.verdicts,
      primaryDurationMs: summarizeDistribution(bucket.primaryDurationMs),
      byLabel,
    };
  }
  return summary;
}
