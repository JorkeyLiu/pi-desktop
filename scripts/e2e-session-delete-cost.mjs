#!/usr/bin/env node
// Opt-in host-only delete-cost benchmark (test-only harness; no
// Electron, no models, no provider calls). NOT wired into any default
// test suite — runs only when invoked explicitly, against isolated
// synthetic data dirs per case/replicate.
//
// Question: on a session carrying a large unrelated delegated-child
// payload (~370 MiB at --preset=full), what does a local message
// action cost — wall time of the trash-menu options query
// (`session.deleteMessageOptions`, the exact call the rendered menu
// awaits) and of the delete itself (`session.deleteMessagesScoped`
// turn/after/revision) — and what does it do to on-disk child packs:
// retained byte-identical (unchanged-child-set), full repack fallback,
// or affected-child physical reclaim?
//
// Method per case/replicate: restore a golden-seeded data dir ->
// cold host start -> optional per-case setup (15 compaction records
// via session.appendCompaction, each carrying the proven
// anchorSource for its anchor, or a real
// two-version revision family via session.saveRevision) -> snapshot
// every session file (size + SHA-256) -> timed menu-options query ->
// timed delete -> snapshot again -> presented-transcript expectations
// -> host restart -> transcript + pack hashes must be stable.
//
// Honesty rules: writes are the observed file diff (created/modified
// after-sizes). Host READ/deserialize bytes are never fabricated —
// the report carries `hostReadBytes: null` until the host exposes
// test-only counters. Unrelated payload bytes are reported as
// on-disk pack bytes and unchanged-on-disk bytes, i.e. exposure, not
// reads. The harness's own hashing reads are counted separately as
// `harnessHashBytesRead`. Timing thresholds are never asserted;
// correctness gates the exit code, pack behavior is a reported
// classification compared baseline-vs-final. The fundamental timing
// goal stays the menu-options query and the delete RPC themselves
// (cold host, setup excluded): a comparative cost claim needs both
// reports under the same compaction fixture basis — the 15-record
// samples now file only proven parent anchors
// (`proven-parent-anchors-v2`), so their costs are not directly
// comparable with the old source-less samples, whose filings are
// invalid under the strict contract.
//
// Isolation: every host launch gets PI_DESKTOP_DATA_DIR=<isolated
// temp dir> and HOME=<same temp dir>; the inherited user data dir is
// never touched. Raw results never enter the report beyond the small
// delete RPC result and digests/counts.
//
// Usage:
//   node scripts/e2e-session-delete-cost.mjs [--preset=full]
//     [--child-rows=N --child-body-bytes=N --compactions=N --reps=N]
//     [--cases=unchanged-turn,unchanged-tail]
//     [--host-bin=<path> | PI_DESKTOP_HOST_BIN=<path>]
//     [--baseline=<report.json>] [--out=<path>] [--keep-tmp] [--dry-run]
//
// Exit code: 0 only when every case/replicate verdict is `pass`.
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Host } from "./e2e/host.mjs";
import { verifySeededSession } from "./e2e/session-seed.mjs";
import { measureSessionPersistedBytes } from "./e2e/heavy-session-persisted-bytes.mjs";
import {
  attachCompactionSource,
  COMPACTION_FIXTURE_BASIS,
  buildCompactionRecords,
  buildDeleteCostFixtureRows,
  buildRevisionFamilyMessages,
  checkCaseExpectations,
  classifyPackBehavior,
  compareDeleteCostReports,
  DELETE_COST_CASE_IDS,
  diffFileSnapshots,
  isChildPackPath,
  parseDeleteCostArgs,
  planDeleteCostCases,
  plannedUnrelatedBytes,
  summarizeDeleteCostReport,
} from "./e2e/session-delete-cost-model.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RPC_TIMEOUT_MS = 600_000;

function sha256File(path) {
  return new Promise((resolveHash, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolveHash(hash.digest("hex")));
  });
}

function resolveDeleteCostHostBinary(configured) {
  const candidates = [];
  const fromFlag = configured || process.env.PI_DESKTOP_HOST_BIN;
  if (fromFlag) candidates.push(resolve(fromFlag));
  candidates.push(join(ROOT, "target", "debug", "pi-desktop-host-core"));
  candidates.push(join(ROOT, "target", "release", "pi-desktop-host-core"));
  const found = candidates.find((c) => existsSync(c));
  if (!found) {
    throw new Error("host binary missing; set --host-bin or PI_DESKTOP_HOST_BIN. Tried: " + candidates.join(", "));
  }
  return found;
}

function gitStamp() {
  const run = (args) => {
    const r = spawnSync("git", ["-C", ROOT, ...args], { encoding: "utf8" });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  return { head: run(["rev-parse", "HEAD"]), tree: run(["rev-parse", "HEAD^{tree}"]) };
}

function isoAt(offsetMs) {
  return new Date(Date.UTC(2026, 0, 1) + offsetMs).toISOString();
}

function sessionObject(sessionId) {
  return {
    id: sessionId,
    title: "delete-cost synthetic fixture",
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

async function snapshotSessionFiles(dataDir, sessionId) {
  const sessionsDir = join(dataDir, "sessions");
  const names = readdirSync(sessionsDir)
    .filter((n) => n.startsWith(`${sessionId}.`) || n === `${sessionId}.jsonl`)
    .sort();
  const entries = [];
  let harnessHashBytesRead = 0;
  for (const name of names) {
    const path = join(sessionsDir, name);
    const size = statSync(path).size;
    const hash = await sha256File(path);
    harnessHashBytesRead += size;
    entries.push({ path: name, size, hash });
  }
  return { entries, harnessHashBytesRead };
}

function textOf(message) {
  if (typeof message?.content === "string") return message.content;
  if (Array.isArray(message?.content)) {
    return message.content
      .map((part) => (typeof part?.text === "string" ? part.text : ""))
      .join("");
  }
  return message?.content == null ? "" : JSON.stringify(message.content);
}

async function presentedTranscript(host, sessionId) {
  const detail = await host.call("session.get", { id: sessionId }, RPC_TIMEOUT_MS);
  const session = detail?.session ?? detail;
  const messages = session?.messages ?? [];
  const messagesById = new Map();
  for (const m of messages) {
    if (!messagesById.has(m.id)) messagesById.set(m.id, { ...m, content: textOf(m) });
  }
  return { ids: messages.map((m) => m.id), messagesById };
}

async function runCaseRep({ binary, goldenDir, workRoot, def, fixture, sessionId, repIndex, config }) {
  const caseDir = join(workRoot, `${def.id}-rep${repIndex}`);
  cpSync(goldenDir, caseDir, { recursive: true });
  const rep = {
    caseId: def.id, repIndex, verdict: "fail", failures: [],
    menuOptionsMs: null, menuScopes: null, opMs: null, opResult: null,
    setup: {}, diff: null, packBehavior: null,
    persistedBefore: null, persistedAfter: null,
    unrelatedPackBytesUnchangedOnDisk: null,
    harnessHashBytesRead: 0,
    hostReadBytes: null,
    hostReadBytesNote: "not measured: host exposes no read/deserialize counters at this source; writes and on-disk exposure only",
    restart: null,
  };
  let host = null;
  try {
    host = new Host(binary, caseDir, { quiet: true, env: { HOME: caseDir } });
    await host.start();
    const call = (method, params, timeoutMs = RPC_TIMEOUT_MS) => host.call(method, params, timeoutMs);

    if (def.compactions > 0) {
      const records = buildCompactionRecords(fixture, def.compactions);
      for (const record of records) {
        // Strict new writes: one anchored read per record proves its
        // exact anchor boundary; the tail source that read also
        // returns is not a substitute for a non-tail anchor.
        const anchored = await call(
          "session.getCompactionSource",
          { sessionId, throughMessageId: record.throughMessageId },
          120_000,
        );
        const sourced = attachCompactionSource(record, anchored?.anchorSource ?? null);
        await call("session.appendCompaction", { sessionId, compaction: sourced }, 120_000);
      }
      rep.setup.compactionsAppended = records.length;
      rep.setup.compactionsAnchors = records.map((r) => r.throughMessageId);
    }
    if (def.kind === "revision") {
      const { v1, v2 } = buildRevisionFamilyMessages();
      await call("session.saveRevision", { sessionId, rootUserId: def.targetId, messages: v1, makeActive: false }, 120_000);
      const second = await call("session.saveRevision", { sessionId, rootUserId: def.targetId, messages: v2, makeActive: true }, 120_000);
      rep.setup.revisionSave = second ?? null;
      const presented = await presentedTranscript(host, sessionId);
      const root = presented.messagesById.get(def.targetId);
      rep.setup.revisionRootContentBeforeDelete = root?.content ?? null;
      if (root?.content !== "REV-CURRENT-QUESTION") {
        rep.failures.push(`revision family not presented before delete: root content ${JSON.stringify(root?.content ?? null)}`);
      }
    }

    const beforeSnap = await snapshotSessionFiles(caseDir, sessionId);
    rep.harnessHashBytesRead += beforeSnap.harnessHashBytesRead;
    rep.persistedBefore = measureSessionPersistedBytes(caseDir, sessionId);

    const menuStart = performance.now();
    const options = await call("session.deleteMessageOptions", { sessionId, messageId: def.targetId });
    rep.menuOptionsMs = Math.round((performance.now() - menuStart) * 1000) / 1000;
    rep.menuScopes = options?.scopes ?? null;

    const opParams = { sessionId, messageId: def.targetId, scope: def.scope };
    if (def.expectedRevision !== undefined) opParams.expectedRevision = def.expectedRevision;
    const opStart = performance.now();
    rep.opResult = await call("session.deleteMessagesScoped", opParams);
    rep.opMs = Math.round((performance.now() - opStart) * 1000) / 1000;

    const afterSnap = await snapshotSessionFiles(caseDir, sessionId);
    rep.harnessHashBytesRead += afterSnap.harnessHashBytesRead;
    rep.persistedAfter = measureSessionPersistedBytes(caseDir, sessionId);
    rep.diff = diffFileSnapshots(beforeSnap.entries, afterSnap.entries);
    rep.packBehavior = classifyPackBehavior({
      affectedRun: def.affectedRun,
      diff: rep.diff,
      beforeRelevantPackBytes: rep.persistedBefore.nativeChildPackBytes,
      afterRelevantPackBytes: rep.persistedAfter.nativeChildPackBytes,
    });
    rep.unrelatedPackBytesUnchangedOnDisk = rep.diff.unchanged
      .filter((e) => isChildPackPath(e.path))
      .reduce((s, e) => s + e.size, 0);

    const presented = await presentedTranscript(host, sessionId);
    const check = checkCaseExpectations(def, fixture, presented);
    rep.failures.push(...check.failures);

    await host.stop();
    host = new Host(binary, caseDir, { quiet: true, env: { HOME: caseDir } });
    await host.start();
    const presentedAfterRestart = await presentedTranscript(host, sessionId);
    const idsStable = JSON.stringify(presentedAfterRestart.ids) === JSON.stringify(presented.ids);
    const restartSnap = await snapshotSessionFiles(caseDir, sessionId);
    rep.harnessHashBytesRead += restartSnap.harnessHashBytesRead;
    const packHash = (entries) =>
      JSON.stringify(entries.filter((e) => isChildPackPath(e.path)).map((e) => [e.path, e.hash, e.size]));
    const packHashesStable = packHash(restartSnap.entries) === packHash(afterSnap.entries);
    rep.restart = { idsStable, packHashesStable };
    if (!idsStable) rep.failures.push("presented ids changed across host restart");
    if (!packHashesStable) rep.failures.push("pack file hashes changed across host restart");
    if (presentedAfterRestart.messagesById.get(def.targetId)?.content !==
        presented.messagesById.get(def.targetId)?.content) {
      rep.failures.push("target root content changed across host restart");
    }
  } catch (error) {
    rep.failures.push(`error: ${error?.message ?? String(error)}`);
  } finally {
    if (host) await host.stop().catch(() => {});
    if (!config.keepTmp) rmSync(caseDir, { recursive: true, force: true });
  }
  rep.verdict = rep.failures.length === 0 ? "pass" : "fail";
  return rep;
}

async function main() {
  const config = parseDeleteCostArgs(process.argv.slice(2));
  if (config.help) {
    console.log([
      "Usage: node scripts/e2e-session-delete-cost.mjs [flags]",
      "  --preset=small|full        fixture scale (full ~= 370MiB unrelated payload)",
      "  --child-rows=N             bulk child rows (preset override)",
      "  --child-body-bytes=N       bytes per child body (preset override)",
      "  --compactions=N            historical compaction records for compaction cases (default 15)",
      "  --reps=N                   replicates per case (default 1)",
      `  --cases=a,b                subset of ${DELETE_COST_CASE_IDS.join(",")}`,
      "  --host-bin=<path>          host-core binary (or PI_DESKTOP_HOST_BIN)",
      "  --baseline=<report.json>   baseline report for ratio comparison",
      "  --out=<path>               also write the JSON report",
      "  --keep-tmp                 keep case data dirs",
      "  --dry-run                  print plan + fixture sizes, no host",
    ].join("\n"));
    return 0;
  }
  const planned = {
    config: { ...config, hostBin: config.hostBin ?? process.env.PI_DESKTOP_HOST_BIN ?? null },
    plannedUnrelatedBytes: plannedUnrelatedBytes(config),
    plannedRows: config.childRows + 15,
    bulkChildIds: config.childRows,
    cases: config.cases,
  };
  if (config.dryRun) {
    console.log(JSON.stringify({ mode: "dry-run (no host started)", ...planned }, null, 2));
    return 0;
  }

  const binary = resolveDeleteCostHostBinary(config.hostBin);
  const binarySha256 = await sha256File(binary);
  const fixture = buildDeleteCostFixtureRows(config);
  const caseDefs = planDeleteCostCases(config, fixture);
  const sessionId = randomUUID();
  const workRoot = mkdtempSync(join(tmpdir(), "pi-delete-cost-"));
  const goldenDir = join(workRoot, "golden");
  mkdirSync(goldenDir, { recursive: true });
  console.log(`delete-cost: binary=${binary} sha256=${binarySha256.slice(0, 12)}… preset=${config.preset} childRows=${config.childRows} childBodyBytes=${config.childBodyBytes} plannedUnrelatedBytes=${planned.plannedUnrelatedBytes} cases=${config.cases.join(",")} reps=${config.reps} work=${workRoot}`);

  let goldenSeed = null;
  try {
    const host = new Host(binary, goldenDir, { quiet: true, env: { HOME: goldenDir } });
    await host.start();
    try {
      const call = (method, params, timeoutMs = RPC_TIMEOUT_MS) => host.call(method, params, timeoutMs);
      const imported = await call("session.import", {
        session: sessionObject(sessionId),
        messages: fixture.importRows,
      });
      if (imported?.imported !== true) throw new Error(`golden import refused: ${JSON.stringify(imported)}`);
      let appended = 0;
      for (const message of fixture.appendRows) {
        await call("session.appendMessage", { sessionId, message }, 120_000);
        appended += 1;
        if (appended % 1000 === 0) console.log(`  seeding appends ${appended}/${fixture.appendRows.length}`);
      }
      goldenSeed = {
        strategy: "producer-split (import skeleton, append producer order)",
        importedRows: fixture.importRows.length,
        appendedRows: appended,
        totalRows: fixture.rows.length,
      };
      const uniqueIds = new Set(fixture.rows.map((r) => r.id)).size;
      goldenSeed.verification = await verifySeededSession({
        call, dataDir: goldenDir, sessionId, expectedRows: uniqueIds,
      });
      console.log(`  golden seeded: strategy=${goldenSeed.strategy} appended=${goldenSeed.appendedRows}/${goldenSeed.totalRows} persistedBytes=${goldenSeed.verification.nativePersistedBytes} packBytes=${goldenSeed.verification.nativeChildPackBytes} countMatches=${goldenSeed.verification.countMatches}`);
    } finally {
      await host.stop();
    }

    const caseResults = [];
    for (const def of caseDefs) {
      const reps = [];
      for (let repIndex = 0; repIndex < config.reps; repIndex += 1) {
        const rep = await runCaseRep({ binary, goldenDir, workRoot, def, fixture, sessionId, repIndex, config });
        reps.push(rep);
        console.log(`  ${def.id} rep${repIndex}: verdict=${rep.verdict} opMs=${rep.opMs} menuMs=${rep.menuOptionsMs} writtenBytes=${rep.diff?.writtenBytes} packs=${rep.packBehavior?.classification} failures=${rep.failures.length}`);
      }
      caseResults.push({ id: def.id, kind: def.kind, scope: def.scope, targetId: def.targetId, compactions: def.compactions, reps });
    }

    const report = {
      schema: "session-delete-cost/v1",
      startedAt: new Date().toISOString(),
      source: { git: gitStamp(), hostBinary: binary, hostBinarySha256: binarySha256 },
      environment: { platform: process.platform, arch: process.arch, node: process.version },
      config: planned.config,
      fixture: {
        compactionBasis: COMPACTION_FIXTURE_BASIS.id,
        compactionBasisNote: COMPACTION_FIXTURE_BASIS.note,
        rows: fixture.rows.length,
        bulkChildIds: fixture.ids.bulkChildIds.length,
        plannedUnrelatedBytes: planned.plannedUnrelatedBytes,
        goldenSeed,
      },
      basis: "per-case isolated synthetic data dir restored from one golden seed (PI_DESKTOP_DATA_DIR + HOME overridden per launch); producer-order delegated run; file size+SHA-256 snapshot diff around the timed RPC; presented ids/content expectations; host restart stability; writes measured on disk, host read bytes null (no host counters at this source)",
      cases: caseResults,
      summary: summarizeDeleteCostReport({ cases: caseResults }),
    };
    if (config.baseline) {
      const { readFileSync } = await import("node:fs");
      const baseline = JSON.parse(readFileSync(resolve(config.baseline), "utf8"));
      report.comparison = compareDeleteCostReports(report, baseline);
    }
    if (config.out) {
      writeFileSync(resolve(config.out), JSON.stringify(report, null, 2) + "\n");
      console.log(`delete-cost: report written to ${resolve(config.out)}`);
    }
    const allPass = caseResults.every((c) => c.reps.every((r) => r.verdict === "pass"));
    console.log(`delete-cost: ${allPass ? "PASS" : "FAIL"} (see --out report for per-case distributions)`);
    return allPass ? 0 : 1;
  } finally {
    if (!config.keepTmp) rmSync(workRoot, { recursive: true, force: true });
    else console.log(`delete-cost: keeping ${workRoot}`);
  }
}

main().then(
  (code) => process.exit(code),
  (error) => {
    console.error(`delete-cost: ${error?.stack ?? error}`);
    process.exit(2);
  },
);
