#!/usr/bin/env node
// Comparative latest-MAIN / cold-boot measurement over an isolated real
// host (test-only harness; no Electron, no models, no provider calls).
//
// Question: with the parent session and the Task-run count FIXED, as the
// delegated (child) payload grows — by row count, by per-row body bytes,
// or both — what do the two shipped reads cost, and does adding
// `delegationRuns:true` (the candidate optimized path) change latency /
// returned bytes while keeping the answers semantically identical?
//   - main surface:    `session.get` historyScope {kind:"main"} +
//                      bounded messageLimit + `projectChildFacts:true`
//                      (`facts`) vs the same + `delegationRuns:true`
//                      (`facts-delegation`);
//   - runtime surface: cold-boot `session.get` with
//                      `runtimeProjection:true` (`runtime`) vs the same
//                      + `delegationRuns:true` (`runtime-delegation`).
// Each scenario is a fresh isolated data dir holding one synthetic
// session (fixed main skeleton + `--runs` Task/settlement runs, each
// with its delegated block, closed by a TaskWait settlement), in one
// of two fixture shapes (`--fixture`, default both):
//   - `canonical`: the settled-only rows imported through the host's
//     `session.import` (Task contents empty, TaskWait names only the
//     latest run — the historical persisted shape);
//   - `producer`: the live write order through `session.appendMessage`
//     (running Task → child tool/assistant rows → same-id settled Task
//     rewrite → … → TaskWait naming every run). The host's keep-last
//     dedupe must serve one settled Task per run; the runner verifies
//     that on the full read (`producerPersistence`).
// After seeding and a first (warm-up) measurement pass, the host
// process is STOPPED and REOPENED on the same data dir (`reopenMs` is
// reported), and the timed reps run against the cold process; each
// projection's first rep is its cold rep. Persisted bytes per scenario
// come from the one v2-aware accounting rule
// (heavy-session-persisted-bytes.mjs): owner .jsonl, snapshots
// companion, referenced child packs, stale packs and the
// owner+snapshots+relevant total are distinct fields.
//
// The optimized path is identified ONLY by the response marker
// (`delegationRuns:true` at result/session level, or the
// `mainDisplayProjection` discriminant — see the model's
// `detectDelegationRunsMarker` adapt points). A `*-delegation` request
// whose response carries no marker ran the OLD fallback (older hosts
// ignore the unknown flag); it is reported as `fallback`, never as an
// optimized measurement. Semantic equivalence is checked per scenario:
// candidate vs baseline on each surface (marker aside), and the
// runtime answer against a full unprojected oracle read (row
// ids/order preserved, reduced read rows' line counts recomputed).
//
// This runner reuses the existing isolated-host seams only
// (scripts/e2e/host.mjs Host/resolveHostBinary, scripts/e2e/session-seed.mjs
// seedSessionRows, the persisted-bytes module); it duplicates no harness.
//
// Usage (later validation; needs a host binary built from this tree):
//   cargo build -p host-core --locked   # or pnpm build:js + the repo's host build
//   PI_DESKTOP_HOST_BIN=<fresh host-core> node scripts/e2e-heavy-session-main-compare.mjs
// Optional flags:
//   --child-rows=0,100,1000        delegated row-count axis (baseline body bytes)
//   --child-body-bytes=1024,65536  delegated per-row body axis (baseline rows)
//   --base-child-rows=N            shared baseline row count
//   --base-child-body-bytes=N      shared baseline body size
//   --main-rows=N                  fixed parent skeleton size
//   --runs=N                       fixed Task/settlement run count (default 3)
//   --reps=N                       timed selections per projection (median reported)
//   --message-limit=N              bounded latest-MAIN page size
//   --projection=facts,facts-delegation,runtime,runtime-delegation
//                                  projections measured (default those four;
//                                  `plain` bounded-unprojected and `full`
//                                  unbounded-unprojected oracle also selectable)
//   --fixture=canonical,producer    fixture shapes measured (default both)
//   --baseline=<report.json>       diff medians against a previous report
//   --out=<path>                   also write the JSON report to a file
//   --keep-tmp                     keep scenario temp dirs (paths printed)
//   --dry-run                      print the scenario plan + fixture sizes, no host
//
// Seeding reuses the existing planner (scripts/e2e/session-seed.mjs
// seedSessionRows) for the canonical fixture: one bounded
// `session.import` prefix, then sequential `session.appendMessage` for
// any remainder. The producer fixture imports only its main skeleton
// and then appends every remaining row in producer order, so the
// running→settled same-id Task rewrite goes through the append/dedupe
// path exactly as the live runtime persists it. No payload is ever
// split inside a row, and no provider/model is configured — the host
// needs none for import/append/get.
//
// Producer-fixture limits (deliberate simplifications, kept in sync by
// the model's unit tests): child rows carry `parentToolCallId` +
// `agentName` only (no announce-order/context-anchor/nested lineage),
// no running progress snapshots are emitted between the initial
// running Task and its settlement, timestamps/toolDurationMs are
// synthetic, and children are assistant + Read rows only. This harness
// measures host read paths against persisted shapes; it does not run
// Electron or a provider.
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { seedSessionRows, verifySeededSession } from "./e2e/session-seed.mjs";
import {
  MAIN_COMPARE_PROJECTIONS,
  buildMainCompareRows,
  buildProducerCompareRows,
  buildSelectParams,
  classifyDelegationRuns,
  compareToBaseline,
  detectDelegationRunsMarker,
  mainDisplayEquivalence,
  parseMainCompareArgs,
  planMainCompareScenarios,
  producerPersistenceCheck,
  rowsOf,
  runtimeEquivalence,
  runtimeVsFullEquivalence,
  sessionOf,
  summarizeMainCompareScenario,
} from "./e2e/heavy-session-main-compare-model.mjs";
import { measureSessionPersistedBytes } from "./e2e/heavy-session-persisted-bytes.mjs";

function iso(offsetMs) {
  return new Date(Date.UTC(2026, 0, 1) + offsetMs).toISOString();
}

function sessionObject(sessionId, workspace) {
  return {
    id: sessionId,
    title: "latest-main compare fixture",
    messageCount: 0,
    projectPath: workspace ?? null,
    modelId: null,
    providerId: null,
    agentId: "default",
    mode: "agent",
    thinkingLevel: "medium",
    permissionMode: "auto",
    updatedAt: iso(4000),
    createdAt: iso(0),
    scheduledRun: false,
  };
}

async function timedGet(host, sessionId, config, projection) {
  const meta = MAIN_COMPARE_PROJECTIONS[projection];
  const params = buildSelectParams(sessionId, { messageLimit: config.messageLimit, projection });
  const started = performance.now();
  const detail = await host.call("session.get", params, 300_000);
  return {
    detail,
    durationMs: performance.now() - started,
    delegationRunsClassification: classifyDelegationRuns({ requested: meta.delegationRuns, detail }),
    delegationRunsMarkerSource: detectDelegationRunsMarker(detail).source,
  };
}

async function runScenario({ binary, config, scenario }) {
  const root = mkdtempSync(join(tmpdir(), "heavy-main-compare-"));
  const dataDir = join(root, "data");
  const workspace = join(root, "workspace");
  let host = new Host(binary, dataDir, { quiet: true });
  const measurements = [];
  try {
    await host.start();
    await host.call("workspace.set", { path: workspace });
    const sessionId = randomUUID();
    const session = sessionObject(sessionId, workspace);
    const fixture = scenario.fixture ?? "canonical";
    const fixtureArgs = {
      childRows: scenario.childRows,
      childBodyBytes: scenario.childBodyBytes,
      runs: scenario.runs,
      mainRows: config.mainRows,
      tailRows: config.tailRows,
    };
    // No prior session.create: an import would no-op against a created
    // row. The canonical fixture seeds through the existing seed
    // planner (bounded import prefix + append remainder). The producer
    // fixture imports only its main skeleton, then appends every
    // remaining row in producer order via `session.appendMessage`, so
    // the running → children → same-id settled Task sequence exercises
    // keep-last dedupe exactly as the live runtime persists it.
    // `expectedRows` is the DEDUPED count: producer physical rows carry
    // one duplicate Task id per run (running + settled).
    let expectedRows;
    if (fixture === "producer") {
      const producer = buildProducerCompareRows(fixtureArgs);
      const imported = await host.call("session.import", { session, messages: producer.importRows }, 300_000);
      if (imported?.imported !== true) throw new Error(`scenario ${scenario.name}: producer skeleton import not confirmed`);
      for (const message of producer.appendRows) {
        await host.call("session.appendMessage", { sessionId, message }, 300_000);
      }
      expectedRows = new Set(producer.allRows.map((r) => r.id)).size;
    } else {
      const rows = buildMainCompareRows(fixtureArgs);
      await seedSessionRows({
        call: (method, params) => host.call(method, params, 300_000),
        sessionId,
        session,
        rows,
      });
      expectedRows = rows.length;
    }
    const verified = await verifySeededSession({
      call: (method, params) => host.call(method, params, 300_000),
      dataDir,
      sessionId,
      expectedRows,
    });
    if (verified.messageCount !== expectedRows) {
      throw new Error(`scenario ${scenario.name}: seeded ${verified.messageCount} rows, expected ${expectedRows} (deduped)`);
    }
    const persisted = measureSessionPersistedBytes(dataDir, sessionId);

    // Reopen the process on the same data dir: cold-boot figures must
    // not inherit warm caches from the seeding process.
    await host.stop();
    host = new Host(binary, dataDir, { quiet: true });
    const reopenStarted = performance.now();
    await host.start();
    const reopenMs = performance.now() - reopenStarted;

    // One untimed pass per projection (first reps below stay cold for
    // that projection on this process) doubles as the equivalence and
    // oracle capture.
    const firstDetails = {};
    // The full read is also the producer-persistence oracle, so a
    // producer scenario forces it even on facts-only projection sets.
    const wantsFull = fixture === "producer" || config.projections.some((p) => MAIN_COMPARE_PROJECTIONS[p].surface === "runtime") || config.projections.includes("full");
    let fullDetail = null;
    if (wantsFull) {
      fullDetail = (await timedGet(host, sessionId, config, "full")).detail;
    }
    for (const projection of config.projections) {
      for (let rep = 0; rep < config.reps; rep += 1) {
        const { detail, durationMs, delegationRunsClassification, delegationRunsMarkerSource } =
          await timedGet(host, sessionId, config, projection);
        const session = sessionOf(detail);
        const messages = rowsOf(detail);
        if (rep === 0) firstDetails[projection] = detail;
        measurements.push({
          projection,
          rep,
          durationMs,
          returnedBytes: Buffer.byteLength(JSON.stringify(detail ?? null), "utf8"),
          returnedRows: messages.length,
          childRowsReturned: messages.filter((m) => m?.parentToolCallId).length,
          mainDisplayProjection: session?.mainDisplayProjection ?? null,
          historyScopeEcho: session?.historyScope ?? null,
          delegationRunsClassification,
          delegationRunsMarkerSource,
        });
      }
    }

    const equivalence = {
      main: firstDetails.facts && firstDetails["facts-delegation"]
        ? mainDisplayEquivalence(firstDetails.facts, firstDetails["facts-delegation"])
        : { status: "not-measured", difference: null },
      runtime: firstDetails.runtime && firstDetails["runtime-delegation"]
        ? runtimeEquivalence(firstDetails.runtime, firstDetails["runtime-delegation"])
        : { status: "not-measured", difference: null },
    };
    const fullOracle = {
      rows: fullDetail ? rowsOf(fullDetail).length : null,
      bytes: fullDetail ? Buffer.byteLength(JSON.stringify(fullDetail), "utf8") : null,
      runtimeVsFull: firstDetails.runtime ? runtimeVsFullEquivalence(firstDetails.runtime, fullDetail) : { status: "not-measured", differences: [] },
      runtimeDelegationVsFull: firstDetails["runtime-delegation"] ? runtimeVsFullEquivalence(firstDetails["runtime-delegation"], fullDetail) : { status: "not-measured", differences: [] },
    };
    // Producer fixture: the full read must show one settled Task per
    // run (keep-last dedupe of running+settled), every child parented,
    // and TaskWait naming every run.
    const producerPersistence = fixture === "producer" && fullDetail
      ? producerPersistenceCheck(fullDetail, { runs: scenario.runs })
      : null;

    return summarizeMainCompareScenario(
      scenario,
      measurements,
      {
        ownerBytes: persisted.nativeTranscriptBytes,
        snapshotsBytes: persisted.nativeSnapshotsBytes,
        relevantChildPackBytes: persisted.nativeChildPackBytes,
        staleChildPackBytes: persisted.nativeStaleChildPackBytes,
        persistedBytes: persisted.nativePersistedBytes,
        persistedKnownBytes: persisted.nativePersistedKnownBytes,
        childRefCount: persisted.childRefCount,
        referencedChildPackGens: persisted.referencedChildPackGens,
        staleChildPackGens: persisted.staleChildPackGens,
        missingChildPackGens: persisted.missingChildPackGens,
        seededRows: expectedRows,
      },
      { reopenMs, equivalence, fullOracle, producerPersistence },
    );
  } finally {
    await host.stop().catch(() => {});
    if (!config.keepTmp) rmSync(root, { recursive: true, force: true });
    else console.error(`[main-compare] kept ${scenario.name} tmp at ${root}`);
  }
}

async function main() {
  const config = parseMainCompareArgs(process.argv.slice(2));
  const scenarios = planMainCompareScenarios(config);
  if (config.dryRun) {
    const plan = {
      mode: "dry-run (no host started)",
      fixedParent: { mainRows: config.mainRows, tailRows: config.tailRows, runs: config.runs, fixtures: config.fixtures },
      select: {
        messageLimit: config.messageLimit,
        projections: config.projections.map((name) => ({
          name,
          surface: MAIN_COMPARE_PROJECTIONS[name].surface,
          params: buildSelectParams("<session>", { messageLimit: config.messageLimit, projection: name }),
        })),
      },
      markerContract: "optimized only when the response carries delegationRuns:true (result/session) or mainDisplayProjection:'delegationRuns'; requested-but-unmarked = fallback (old host)",
      scenarios: scenarios.map((s) => {
        const fixtureArgs = { childRows: s.childRows, childBodyBytes: s.childBodyBytes, runs: s.runs, mainRows: config.mainRows, tailRows: config.tailRows };
        const base = { ...s, delegatedBodyBytesTotal: s.childRows * s.childBodyBytes };
        if (s.fixture === "producer") {
          const producer = buildProducerCompareRows(fixtureArgs);
          return {
            ...base,
            fixtureRows: new Set(producer.allRows.map((r) => r.id)).size,
            physicalRows: producer.allRows.length,
            importRows: producer.importRows.length,
            appendRows: producer.appendRows.length,
            fixtureJsonBytes: Buffer.byteLength(JSON.stringify(producer.allRows), "utf8"),
          };
        }
        const rows = buildMainCompareRows(fixtureArgs);
        return {
          ...base,
          fixtureRows: rows.length,
          fixtureJsonBytes: Buffer.byteLength(JSON.stringify(rows), "utf8"),
        };
      }),
    };
    console.log(JSON.stringify(plan, null, 2));
    return;
  }
  const binary = resolveHostBinary();
  const results = [];
  for (const scenario of scenarios) {
    const result = await runScenario({ binary, config, scenario });
    results.push(result);
    const fmt = (name) => {
      const p = result.projections[name];
      return p ? `${p.durationMsMedian}ms/${p.returnedBytesMedian}B[${p.delegationRunsClassification}]` : "n/a";
    };
    console.error(
      `[main-compare] ${result.name}: persisted=${result.persisted?.persistedBytes} reopenMs=${result.reopenMs} ` +
      `facts=${fmt("facts")} facts+del=${fmt("facts-delegation")} runtime=${fmt("runtime")} runtime+del=${fmt("runtime-delegation")} ` +
      `equiv(main=${result.equivalence?.main?.status},runtime=${result.equivalence?.runtime?.status},runtimeVsFull=${result.fullOracle?.runtimeVsFull?.status}) producer=${result.producerPersistence?.status ?? "n/a"}`,
    );
  }
  const baseline = config.baselinePath
    ? compareToBaseline(results, JSON.parse(readFileSync(config.baselinePath, "utf8")))
    : null;
  if (config.baselinePath && !baseline) throw new Error("baseline comparison produced no result");
  if (config.baselinePath && baseline.some((entry) => entry.status === "no-baseline-match")) {
    console.error(`[main-compare] warning: ${baseline.filter((e) => e.status === "no-baseline-match").length} scenario(s) have no baseline match`);
  }
  const report = {
    generatedAt: new Date().toISOString(),
    hostBinary: binary,
    fixedParent: { mainRows: config.mainRows, tailRows: config.tailRows, runs: config.runs, fixtures: config.fixtures },
    select: { messageLimit: config.messageLimit, projections: config.projections },
    markerContract: "delegationRunsClassification 'optimized' requires the response marker; 'fallback' = requested but unmarked (old host path)",
    basis: "per-scenario isolated data dir; canonical fixture seeded via the existing seed planner (session.import prefix + appendMessage remainder), producer fixture import-skeleton + appendMessage in producer order (running Task -> children -> same-id settled Task -> TaskWait), no models; "
      + "host process reopened on the same data dir before timed reps (reopenMs per scenario); selection timed over real session.get RPC; "
      + "producer scenarios also verify keep-last dedupe on the full read (producerPersistence); "
      + "persisted split via heavy-session-persisted-bytes (owner != total on v2 layouts; stale packs excluded from totals)",
    scenarios: results,
    ...(baseline ? { baselineComparison: baseline } : {}),
  };
  const text = JSON.stringify(report, null, 2);
  console.log(text);
  if (config.outPath) writeFileSync(config.outPath, text + "\n", "utf8");
}

main().then(
  () => { process.exitCode = 0; },
  (error) => { console.error(error?.stack ?? String(error)); process.exitCode = 1; },
);
