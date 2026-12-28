#!/usr/bin/env node
// Opt-in real-host cross-session concurrency benchmark (test-only
// harness; no Electron, no models, no provider calls). This runner is
// NOT wired into any default test suite — it runs only when invoked
// explicitly, against an isolated data dir per replicate.
//
// Question: while session A's FIRST opted-in read builds its
// delegation-runs sidecars on a cold host process, how long do
// unrelated small ops (tiny session B main-window reads, a small
// delegating session, settings/health/list reads) take, when do they
// complete relative to A, and do their answers stay correct?
//
// Each replicate: fresh temp data dir -> seed A (heavy canonical
// fixture from heavy-session-main-compare-model) + tiny B +
// delegating B through the existing seed planner -> STOP the seed
// host, clear A's delegation-runs sidecars/layout -> REOPEN a cold
// host process -> sequential pre-A controls (tiny/unrelated ops only;
// A stays cold) -> submit the primary (display: real renderer
// opt-in session.get; runtime: runtimeProjection+delegationRuns),
// wait --submit-delay-ms, submit the batch WITHOUT awaiting the
// primary -> warm sequential A reads (digests must reproduce the
// cold answers). Display replicates also run a pre-cold plain-facts
// read on A: it must build NO sidecars and its digest is the oracle.
//
// A replicate whose batch did not overlap the primary's flight is
// reported `invalid` (the measurement did not happen — enlarge the
// fixture), never silently passed; a correctness miss is `fail`.
// Timing thresholds are never asserted: durations and completion
// offsets are reported as distributions only.
//
// Isolation: existing Host seam only (scripts/e2e/host.mjs) —
// PI_DESKTOP_DATA_DIR points at the replicate temp dir, so the run
// never touches user data or an already-running instance. Raw RPC
// results never enter the report (digests and counts only).
//
// Usage:
//   PI_DESKTOP_HOST_BIN=<host-core binary> node scripts/e2e-cross-session-concurrency.mjs [flags]
// Optional flags:
//   --variant=clean-display,clean-runtime   (also mixed-display/mixed-runtime)
//   --reps=N                                replicates per variant (default 1)
//   --runs=N --child-rows=N --child-body-bytes=N --main-rows=N
//                                           session A fixture shape
//   --message-limit=N                       bounded main page size (default 100)
//   --submit-delay-ms=N                     primary-to-batch gap (default 75)
//   --out=<path>                            also write the JSON report
//   --keep-tmp                              keep replicate temp dirs
//   --dry-run                               print plan + fixture sizes, no host
//
// Exit code: 0 only when every replicate verdict is `pass`.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { seedSessionRows, verifySeededSession } from "./e2e/session-seed.mjs";
import { delegationRunStorageFromFiles } from "./e2e/heavy-session-main-compare-model.mjs";
import {
  PRE_A_SEQUENTIAL_LABELS,
  buildBatchPlan,
  buildDelegatingSessionRows,
  buildHeavySessionRows,
  buildTinySessionRows,
  canonicalRowsEstimate,
  evaluateReplicate,
  foldOpTiming,
  opDetail,
  parseConcurrencyArgs,
  plainFactsParams,
  planConcurrencyRuns,
  primarySelectParams,
  summarizeReplicates,
} from "./e2e/cross-session-concurrency-model.mjs";

const RPC_TIMEOUT_MS = 300_000;

function isoAt(offsetMs) {
  return new Date(Date.UTC(2026, 0, 1) + offsetMs).toISOString();
}

function sessionObject(sessionId, title) {
  return {
    id: sessionId,
    title,
    messageCount: 0,
    projectPath: null,
    modelId: null,
    providerId: null,
    agentId: "default",
    mode: "agent",
    thinkingLevel: "medium",
    permissionMode: "auto",
    updatedAt: isoAt(4000),
    createdAt: isoAt(0),
    scheduledRun: false,
  };
}

function delegationRunFiles(dataDir, sessionId) {
  const sessionsDir = join(dataDir, "sessions");
  let names = [];
  try {
    names = readdirSync(sessionsDir);
  } catch {
    return [];
  }
  const files = [];
  for (const name of names) {
    if (!name.startsWith(`${sessionId}.delegation-runs.`)) continue;
    try {
      files.push({ name, size: statSync(join(sessionsDir, name)).size });
    } catch {
      // Vanished between listing and stat: not counted.
    }
  }
  return files;
}

/**
 * Mirror of the probe's cold-sidecar clearing: drop session A's
 * delegation-runs sidecars, derived layout, and the snapshots lock
 * so the reopened host's first opted-in read is the first build.
 * Returns the cleared file names (evidence, bodies never read).
 */
function clearColdSidecars(dataDir, sessionId) {
  const sessionsDir = join(dataDir, "sessions");
  const cleared = [];
  let names = [];
  try {
    names = readdirSync(sessionsDir);
  } catch {
    return cleared;
  }
  for (const name of names) {
    if (name.startsWith(`${sessionId}.delegation-runs.`) || name === `${sessionId}.jsonl.layout` || name === ".snapshots.lock") {
      rmSync(join(sessionsDir, name), { force: true });
      cleared.push(name);
    }
  }
  return cleared;
}

/**
 * Submit one RPC without awaiting, capturing monotone + wall
 * timestamps at submit and completion (completion is stamped in the
 * resolution microtask — the closest observable point on this seam).
 * RPC errors resolve as `{ error }` records so one failed op cannot
 * abort the batch; the verdict fold judges them.
 */
function timedSubmit(host, method, params, { requestedDelegationRuns = false } = {}) {
  const submitMs = performance.now();
  const submittedAtWall = new Date().toISOString();
  const promise = host.call(method, params, RPC_TIMEOUT_MS).then(
    (detail) => ({
      timing: { submitAtMs: submitMs, completeMs: performance.now() },
      submittedAtWall,
      completedAtWall: new Date().toISOString(),
      detail: opDetail(detail, { requestedDelegationRuns }),
    }),
    (error) => ({
      timing: { submitAtMs: submitMs, completeMs: performance.now() },
      submittedAtWall,
      completedAtWall: new Date().toISOString(),
      detail: opDetail(null, { requestedDelegationRuns, error: String(error?.message ?? error).slice(0, 500) }),
    }),
  );
  // host.call writes synchronously in its executor; re-stamp submit
  // on the same tick boundary the write happened.
  return { promise, submitMs };
}

function timingOf(measured) {
  return { submitMs: measured.timing.submitAtMs, completeMs: measured.timing.completeMs };
}

async function timedCall(host, method, params, opts) {
  const { promise } = timedSubmit(host, method, params, opts);
  return promise;
}

async function seedOne(host, dataDir, sessionId, title, rows) {
  const session = sessionObject(sessionId, title);
  await seedSessionRows({
    call: (method, params) => host.call(method, params, RPC_TIMEOUT_MS),
    sessionId,
    session,
    rows,
  });
  const verified = await verifySeededSession({
    call: (method, params) => host.call(method, params, RPC_TIMEOUT_MS),
    dataDir,
    sessionId,
    expectedRows: rows.length,
  });
  if (verified.messageCount !== rows.length) {
    throw new Error(`seeded ${title} ${verified.messageCount} rows, expected ${rows.length}`);
  }
  return verified;
}

async function runReplicate({ binary, config, plan }) {
  const root = mkdtempSync(join(tmpdir(), "cross-session-concurrency-"));
  const dataDir = join(root, "data");
  let host = new Host(binary, dataDir, { quiet: true });
  try {
    await host.start();
    const aSessionId = randomUUID();
    const bTinySessionId = randomUUID();
    const bDelegSessionId = randomUUID();
    const aRows = buildHeavySessionRows(config);
    const seedStarted = performance.now();
    await seedOne(host, dataDir, aSessionId, "concurrency heavy A", aRows);
    await seedOne(host, dataDir, bTinySessionId, "concurrency tiny B", buildTinySessionRows());
    await seedOne(host, dataDir, bDelegSessionId, "concurrency delegating B", buildDelegatingSessionRows(config));
    const seedMs = performance.now() - seedStarted;

    // Cold restart: stop the seed process, clear A's sidecars, and
    // reopen so no in-memory cache from seeding can warm the build.
    await host.stop();
    const clearedSidecars = clearColdSidecars(dataDir, aSessionId);
    host = new Host(binary, dataDir, { quiet: true });
    const reopenStarted = performance.now();
    await host.start();
    const reopenMs = performance.now() - reopenStarted;

    const batchPlan = buildBatchPlan({
      aSessionId,
      bTinySessionId,
      bDelegSessionId,
      batchMode: plan.batchMode,
      messageLimit: config.messageLimit,
    });
    const byLabel = new Map(batchPlan.map((op) => [op.label, op]));

    // Sequential pre-A controls: tiny/unrelated ops only — A and the
    // delegating B stay cold for the concurrent phase.
    const preA = {};
    for (const label of PRE_A_SEQUENTIAL_LABELS) {
      const op = byLabel.get(label);
      const measured = await timedCall(host, op.method, op.params, { requestedDelegationRuns: op.requestedDelegationRuns });
      preA[label] = measured.detail;
    }

    // Cold-build proof, checked immediately before the primary
    // submit: no A sidecars may exist yet (clearing + reopen + the
    // pre-A controls must not have built any).
    const noSidecarsBeforePrimary = delegationRunFiles(dataDir, aSessionId).length === 0;

    // Cold concurrent phase: primary first, batch submitted after
    // the gap with NO await of the primary in between.
    const primaryParams = primarySelectParams(aSessionId, config, plan.primary);
    const primarySubmit = timedSubmit(host, "session.get", primaryParams, { requestedDelegationRuns: true });
    if (config.submitDelayMs > 0) await delay(config.submitDelayMs);
    const batchSubmits = batchPlan.map((op) => ({
      op,
      measured: timedSubmit(host, op.method, op.params, { requestedDelegationRuns: op.requestedDelegationRuns }),
    }));
    const primaryMeasured = await primarySubmit.promise;
    const primaryTiming = timingOf(primaryMeasured);
    const primaryFold = foldOpTiming(primaryTiming, primaryTiming);

    const batch = [];
    for (const { op, measured } of batchSubmits) {
      const done = await measured.promise;
      batch.push({
        label: op.label,
        method: op.method,
        expectMarker: op.expectMarker,
        submittedAtWall: done.submittedAtWall,
        completedAtWall: done.completedAtWall,
        ...foldOpTiming(primaryTiming, timingOf(done)),
        detail: done.detail,
      });
    }

    // Warm sequential reads: both A surfaces plus the delegating B,
    // after the builds. Cold answers must reproduce these digests
    // exactly. The display plain-facts oracle runs LAST of all so
    // nothing in the untimed tail can preheat the measured phase.
    const warmDisplay = (await timedCall(host, "session.get", primarySelectParams(aSessionId, config, "display"), { requestedDelegationRuns: true })).detail;
    const warmRuntime = (await timedCall(host, "session.get", primarySelectParams(aSessionId, config, "runtime"), { requestedDelegationRuns: true })).detail;
    const bDelegOp = byLabel.get("B_deleg_main_facts_deleg");
    const warmBDeleg = (await timedCall(host, bDelegOp.method, bDelegOp.params, { requestedDelegationRuns: true })).detail;
    const warmPlainFacts = plan.primary === "display"
      ? (await timedCall(host, "session.get", plainFactsParams(aSessionId, config))).detail
      : null;

    const storageAfter = delegationRunStorageFromFiles(delegationRunFiles(dataDir, aSessionId));
    const sidecarsCreatedForA = storageAfter.headBytes !== null && storageAfter.snapBytes !== null && storageAfter.generations.length > 0;

    const primary = {
      submittedAtWall: primaryMeasured.submittedAtWall,
      completedAtWall: primaryMeasured.completedAtWall,
      durationMs: primaryFold.durationMs,
      detail: primaryMeasured.detail,
    };
    const { checks, invalidReasons, verdict } = evaluateReplicate({
      primaryKind: plan.primary,
      runs: config.runs,
      primary: { fold: primaryFold, detail: primary.detail },
      batch: batch.map((op) => ({ label: op.label, expectMarker: op.expectMarker, fold: op, detail: op.detail })),
      preA,
      warm: { display: warmDisplay, runtime: warmRuntime, bDeleg: warmBDeleg, plainFacts: warmPlainFacts },
      noSidecarsBeforePrimary,
      sidecarsCreatedForA,
    });

    return {
      name: plan.name,
      variant: plan.variant,
      primaryKind: plan.primary,
      batchMode: plan.batchMode,
      rep: plan.rep,
      verdict,
      invalidReasons,
      checks,
      seedMs: Math.round(seedMs),
      reopenMs: Math.round(reopenMs),
      seededRows: { a: aRows.length },
      clearedSidecars,
      noSidecarsBeforePrimary,
      sidecarsCreatedForA,
      delegationRunStorageAfter: storageAfter,
      primary,
      batch,
      preASequentialControls: Object.fromEntries(Object.entries(preA).map(([label, d]) => [label, { classification: d.classification, canonicalDigest: d.canonicalDigest, returnedRows: d.returnedRows }])),
      warmSequential: {
        display: { classification: warmDisplay.classification, canonicalDigest: warmDisplay.canonicalDigest, delegationRunHistoryEntries: warmDisplay.delegationRunHistoryEntries },
        runtime: { classification: warmRuntime.classification, canonicalDigest: warmRuntime.canonicalDigest, delegationRunHistoryEntries: warmRuntime.delegationRunHistoryEntries },
        bDeleg: { classification: warmBDeleg.classification, canonicalDigest: warmBDeleg.canonicalDigest },
        plainFacts: warmPlainFacts ? { classification: warmPlainFacts.classification, canonicalDigest: warmPlainFacts.canonicalDigest } : null,
      },
    };
  } finally {
    await host.stop().catch(() => {});
    if (!config.keepTmp) rmSync(root, { recursive: true, force: true });
    else console.error(`[cross-session-concurrency] kept ${plan.name} tmp at ${root}`);
  }
}

async function main() {
  const config = parseConcurrencyArgs(process.argv.slice(2));
  const plans = planConcurrencyRuns(config);
  if (config.dryRun) {
    // Lightweight by construction: row counts are arithmetic from
    // the config (canonicalRowsEstimate), never materialized or
    // stringified fixtures.
    const plan = {
      mode: "dry-run (no host started)",
      fixture: {
        a: { rows: canonicalRowsEstimate(config), runs: config.runs, childRows: config.childRows, childBodyBytes: config.childBodyBytes },
        bTiny: { rows: buildTinySessionRows().length },
        bDeleg: { rows: canonicalRowsEstimate({ mainRows: config.bDelegMainRows, runs: 1, childRows: config.bDelegChildRows, tailRows: config.tailRows }) },
      },
      submitDelayMs: config.submitDelayMs,
      replicates: plans.map((p) => ({
        name: p.name,
        variant: p.variant,
        primaryParams: primarySelectParams("<sessionA>", config, p.primary),
        batchLabels: buildBatchPlan({ aSessionId: "<A>", bTinySessionId: "<B>", bDelegSessionId: "<Bdeleg>", batchMode: p.batchMode, messageLimit: config.messageLimit }).map((op) => op.label),
      })),
      verdictContract: "pass = optimized marker proven + batch overlapped primary flight + cold digests reproduce after warmup; fail = any correctness check missed (outranks invalid); invalid = no overlap with correctness intact (measurement did not happen). Only pass replicates feed distributions. No duration threshold is asserted.",
    };
    console.log(JSON.stringify(plan, null, 2));
    return;
  }

  const binary = resolveHostBinary();
  if (!existsSync(binary)) throw new Error(`host binary missing: ${binary}`);
  const replicates = [];
  for (const plan of plans) {
    const result = await runReplicate({ binary, config, plan });
    replicates.push(result);
    console.error(
      `[cross-session-concurrency] ${result.name}: verdict=${result.verdict} ` +
      `primaryMs=${result.primary.durationMs} checks=${Object.values(result.checks).filter(Boolean).length}/${Object.keys(result.checks).length}` +
      (result.invalidReasons.length ? ` invalid=${result.invalidReasons.join("; ")}` : ""),
    );
    for (const op of result.batch) {
      console.error(
        `[cross-session-concurrency]   ${op.label}: submitOffset=${op.submitOffsetFromPrimaryMs}ms ` +
        `completeMinusPrimaryComplete=${op.completeMinusPrimaryCompleteMs}ms duration=${op.durationMs}ms beforePrimary=${op.completedBeforePrimary}`,
      );
    }
  }

  const report = {
    generatedAt: new Date().toISOString(),
    hostBinary: binary,
    basis: "per-replicate isolated data dir (PI_DESKTOP_DATA_DIR under a fresh temp root); canonical heavy-session fixture seeded via the existing seed planner; seed host stopped, A delegation-runs sidecars cleared, cold host reopened before the concurrent phase; primary submitted first, batch submitted after --submit-delay-ms without awaiting the primary; digests/counts only, raw RPC results never reported",
    config: {
      variants: config.variants,
      reps: config.reps,
      runs: config.runs,
      childRows: config.childRows,
      childBodyBytes: config.childBodyBytes,
      mainRows: config.mainRows,
      messageLimit: config.messageLimit,
      submitDelayMs: config.submitDelayMs,
    },
    replicates,
    summary: summarizeReplicates(replicates),
  };
  const text = JSON.stringify(report, null, 2);
  console.log(text);
  if (config.outPath) writeFileSync(config.outPath, text + "\n", "utf8");

  if (replicates.some((r) => r.verdict !== "pass")) process.exitCode = 1;
}

main().then(
  () => {},
  (error) => { console.error(error?.stack ?? String(error)); process.exitCode = 1; },
);
