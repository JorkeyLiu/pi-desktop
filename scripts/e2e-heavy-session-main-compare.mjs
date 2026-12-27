#!/usr/bin/env node
// Comparative latest-MAIN selection measurement over an isolated real host
// (test-only harness; no Electron, no models, no provider calls).
//
// Question: with the parent session FIXED, as the delegated (child)
// payload behind its Task call grows — by row count, by per-row body
// bytes, or both — what does selecting the latest MAIN page cost, and does
// the shipped child-facts projection keep that cost (and the returned
// bytes) flat while the plain unprojected bounded read grows with the
// span? Each scenario is a fresh isolated data dir holding one synthetic
// session (fixed main skeleton + a delegated block of the scenario size),
// seeded through the host's own `session.import`. Selection is the real
// RPC: `session.get` with historyScope {kind:"main"}, the bounded
// messageLimit, and (facts projection only) projectChildFacts:true.
// Persisted bytes per scenario come from the one v2-aware accounting rule
// (heavy-session-persisted-bytes.mjs): owner .jsonl, snapshots companion,
// referenced child packs, stale packs and the owner+snapshots+relevant
// total are reported as distinct fields — never one blended "total".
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
//   --reps=N                       timed selections per projection (median reported)
//   --message-limit=N              bounded latest-MAIN page size
//   --projection=facts,plain       projections measured (default both)
//   --out=<path>                   also write the JSON report to a file
//   --keep-tmp                     keep scenario temp dirs (paths printed)
//   --dry-run                      print the scenario plan + fixture sizes, no host
//
// Seeding reuses the existing planner (scripts/e2e/session-seed.mjs
// seedSessionRows): one bounded `session.import` prefix, then sequential
// `session.appendMessage` for any remainder. No payload is ever split
// inside a row, and no provider/model is configured — the host needs none
// for import/append/get.
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { seedSessionRows, verifySeededSession } from "./e2e/session-seed.mjs";
import {
  buildMainCompareRows,
  buildMainSelectParams,
  parseMainCompareArgs,
  planMainCompareScenarios,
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

function rowsOf(detail) {
  const session = detail?.session ?? detail;
  return session?.messages ?? [];
}

async function runScenario({ binary, config, scenario }) {
  const root = mkdtempSync(join(tmpdir(), "heavy-main-compare-"));
  const dataDir = join(root, "data");
  const workspace = join(root, "workspace");
  const host = new Host(binary, dataDir, { quiet: true });
  const measurements = [];
  try {
    await host.start();
    await host.call("workspace.set", { path: workspace });
    const sessionId = randomUUID();
    const session = sessionObject(sessionId, workspace);
    const rows = buildMainCompareRows({
      childRows: scenario.childRows,
      childBodyBytes: scenario.childBodyBytes,
      mainRows: config.mainRows,
      tailRows: config.tailRows,
    });
    // No prior session.create: an import would no-op against a created
    // row. The existing seed planner owns the bounded import/append split.
    await seedSessionRows({
      call: (method, params) => host.call(method, params, 300_000),
      sessionId,
      session,
      rows,
    });
    const verified = await verifySeededSession({
      call: (method, params) => host.call(method, params, 300_000),
      dataDir,
      sessionId,
      expectedRows: rows.length,
    });
    if (verified.messageCount !== rows.length) {
      throw new Error(`scenario ${scenario.name}: seeded ${verified.messageCount} rows, expected ${rows.length}`);
    }
    const persisted = measureSessionPersistedBytes(dataDir, sessionId);
    for (const projection of config.projections) {
      for (let rep = 0; rep < config.reps; rep += 1) {
        const params = buildMainSelectParams(sessionId, { messageLimit: config.messageLimit, projection });
        const started = performance.now();
        const detail = await host.call("session.get", params, 300_000);
        const durationMs = performance.now() - started;
        const session = detail?.session ?? detail;
        const messages = rowsOf(detail);
        measurements.push({
          projection,
          rep,
          durationMs,
          returnedBytes: Buffer.byteLength(JSON.stringify(detail ?? null), "utf8"),
          returnedRows: messages.length,
          childRowsReturned: messages.filter((m) => m?.parentToolCallId).length,
          mainDisplayProjection: session?.mainDisplayProjection ?? null,
          historyScopeEcho: session?.historyScope ?? null,
        });
      }
    }
    return summarizeMainCompareScenario(scenario, measurements, {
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
      seededRows: rows.length,
    });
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
      fixedParent: { mainRows: config.mainRows, tailRows: config.tailRows },
      select: { historyScope: { kind: "main" }, messageLimit: config.messageLimit, projections: config.projections },
      scenarios: scenarios.map((s) => {
        const rows = buildMainCompareRows({ childRows: s.childRows, childBodyBytes: s.childBodyBytes, mainRows: config.mainRows, tailRows: config.tailRows });
        return {
          ...s,
          delegatedBodyBytesTotal: s.childRows * s.childBodyBytes,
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
    console.error(
      `[main-compare] ${result.name}: persisted=${result.persisted?.persistedBytes} ` +
      `factsMs=${result.projections.facts?.durationMsMedian ?? "n/a"} plainMs=${result.projections.plain?.durationMsMedian ?? "n/a"}`,
    );
  }
  const report = {
    generatedAt: new Date().toISOString(),
    hostBinary: binary,
    fixedParent: { mainRows: config.mainRows, tailRows: config.tailRows },
    select: { historyScope: { kind: "main" }, messageLimit: config.messageLimit, projections: config.projections },
    basis: "per-scenario isolated data dir; seeded via the existing seed planner (session.import prefix + appendMessage remainder, no models); "
      + "selection timed over real session.get RPC; persisted split via heavy-session-persisted-bytes "
      + "(owner != total on v2 layouts; stale packs excluded from totals)",
    scenarios: results,
  };
  const text = JSON.stringify(report, null, 2);
  console.log(text);
  if (config.outPath) writeFileSync(config.outPath, text + "\n", "utf8");
}

main().then(
  () => { process.exitCode = 0; },
  (error) => { console.error(error?.stack ?? String(error)); process.exitCode = 1; },
);
