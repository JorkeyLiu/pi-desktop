#!/usr/bin/env node
// task-snapshot-groupcross — real Host RPC regression for the snapshot
// sidecar group-cross defect (historical defect: >32 MiB table; current
// maintenance has no scan ceiling — see the model header).
//
// Shape (legitimate producer traffic only, via scripts/e2e/host.mjs Host;
// the sidecar is only read, never written):
//   1. Seed 32 unrelated Task keys (launch + 2 children + running progress
//      + settled each; the last key stays RUNNING) so the live snapshot set
//      exceeds the historical 32 MiB reference scale. Verify the seed over
//      RPC: target still running, every other key settled, ordinary
//      messages exact.
//   2. Cold-restart the host (fresh process, no in-process cache).
//   3. Append 200 accepted running updates to the still-running target
//      (updates to a settled Task are host no-ops, hence step 1), then
//      settle it. The settled append is the last productive write.
//   4. Wait — without any further RPC — for the persistent bounded
//      condition on disk: fs.watch on the sessions dir, race-safe
//      (watcher established before each re-measure), bounded by a safety
//      timeout. The verdict measure is the authoritative streamed parse:
//      zero parse errors, every line complete schema-1 for this session,
//      keyed by (callId, delegationId) pair, and dead residue below the
//      writer's own fold trigger (dead < 8 MiB OR dead*2 < live; see
//      task-snapshot-groupcross-model.mjs). Must hold BEFORE restarts.
//   5. Two cold restarts; exact effective state (identity, status, result,
//      checkpoint gen+summary, text hash; duplicates rejected) for the
//      target, every unaffected key, and the ordinary messages; the same
//      authoritative bound must hold AFTER restarts. No OR rescue: both
//      measures are required.
//
// Fixed scenario, minimal CLI (--host-bin/--out/--keep only; A/B comparison
// is external over the result JSON). Latency distribution/max, restart
// gets, and disk bytes are recorded, never asserted. No sleeps, no
// timing assertions, no repeated RPC for convergence. State lives in a
// fresh mkdtemp dir, always removed (data tree) unless --keep; after every
// shutdown the session must leave no worker stage temp/marker behind
// (the persistent global `.snapshots.lock` is expected, never a leftover).
// Exit: 0 pass, 1 fail, 2 usage/precondition/disk-floor.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, watch, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Host, resolveHostBinary } from "./host.mjs";
import {
  GLOBAL_SNAPSHOT_LOCK_NAME, HISTORICAL_SCAN_CEILING_BYTES, MIB, USAGE,
  checkEffective, classifyLine, evaluateBound, latencyStats,
  maxResidueDeadBytes, pairKey, parseArgs, workerStageLeftovers,
} from "./task-snapshot-groupcross-model.mjs";

const RUNS = 32;
const TARGET = RUNS - 1;
const CROSS_UPDATES = 200;
const PAD_PROGRESS = 300_000;
const PAD_SETTLED = 600_000;
const PAD_CROSS = 300_000;
const PAD_SETTLED_TARGET = 300_000;
const RESTARTS = 2;
const WAIT_MS = 30_000; // safety bound only; success is the on-disk condition
const DISK_FLOOR_BYTES = 2 * 1024 * MIB;
const AT = "2026-01-01T00:00:00.000Z";

class PreconditionError extends Error {}

const sha16 = (s) => createHash("sha256").update(s).digest("hex").slice(0, 16);
const sha256File = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");

function freeBytes(dir) {
  try { const s = statfsSync(dir); return s.bsize * s.bavail; } catch { return null; }
}
function sessionsDir(dataDir) { return join(dataDir, "sessions"); }
function sidecarPath(dataDir, sid) { return join(sessionsDir(dataDir), `${sid}.snapshots.jsonl`); }
function sidecarBytes(dataDir, sid) {
  const p = sidecarPath(dataDir, sid);
  return existsSync(p) ? statSync(p).size : 0;
}
function sessionFiles(dataDir, sid) {
  const dir = sessionsDir(dataDir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((n) => n.startsWith(sid + ".")).sort()
    .map((n) => ({ name: n, size: statSync(join(dir, n)).size }));
}
function sessionsDirNames(dataDir) {
  const dir = sessionsDir(dataDir);
  return existsSync(dir) ? readdirSync(dir) : [];
}
// Worker stage residue for this session from the full sessions-dir
// listing (so the global lock and other sessions are visible and
// explicitly excluded by the model helper). Only a failure once the
// host has shut down: a live worker may legitimately be mid-stage.
function stageLeftovers(dataDir, sid) {
  return workerStageLeftovers(sessionsDirNames(dataDir), sid);
}

// Authoritative streamed sidecar measure: live/dead bytes per
// (callId, delegationId) pair (last line per pair is live), parse errors,
// and schema/session/pair contract violations.
async function measureSidecar(dataDir, sid, expectedPairs) {
  const path = sidecarPath(dataDir, sid);
  if (!existsSync(path)) {
    return evaluateBound({ bytes: 0, liveBytesTotal: 0, deadBytesTotal: 0, parseErrors: 1, distinctPairs: 0, expectedPairs: expectedPairs.size });
  }
  const perPair = new Map();
  const schemaErrors = [];
  let parseErrors = 0;
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;
    let record;
    try { record = JSON.parse(line); } catch { parseErrors++; continue; }
    const classified = classifyLine(record, sid, expectedPairs);
    if (classified.error) {
      if (schemaErrors.length < 20) schemaErrors.push(classified.error);
      continue;
    }
    const entry = perPair.get(classified.key) ?? { live: 0, dead: 0 };
    entry.dead += entry.live;
    entry.live = lineBytes;
    perPair.set(classified.key, entry);
  }
  let liveBytesTotal = 0, deadBytesTotal = 0;
  for (const e of perPair.values()) { liveBytesTotal += e.live; deadBytesTotal += e.dead; }
  return {
    ...evaluateBound({ bytes: statSync(path).size, liveBytesTotal, deadBytesTotal, parseErrors, schemaErrors, distinctPairs: perPair.size, expectedPairs: expectedPairs.size }),
    lineCount: [...perPair.values()].length,
  };
}

// Race-safe wait for the persistent bounded condition: establish the
// watcher BEFORE each measure (a change between check and watch can never
// be missed), then await the next filesystem change or the safety timeout.
// No RPC, no sleeps. Returns the last authoritative/coarse measure.
async function waitBounded(dataDir, sid, expectedPairs, phase1LiveBytes) {
  const dir = sessionsDir(dataDir);
  // Coarse shortcut only: above live+residue+envelope the file cannot be
  // bounded, so skip the full parse until events bring it near. The verdict
  // always comes from measureSidecar/evaluateBound.
  const coarseCeiling = phase1LiveBytes + maxResidueDeadBytes(phase1LiveBytes) + 2 * MIB;
  const deadline = Date.now() + WAIT_MS;
  let last = null;
  let watches = 0;
  for (;;) {
    let fire;
    const changed = new Promise((r) => { fire = r; });
    const watcher = watch(dir, { persistent: false }, () => fire());
    watches++;
    try {
      const size = sidecarBytes(dataDir, sid);
      last = size <= coarseCeiling
        ? await measureSidecar(dataDir, sid, expectedPairs)
        : { bounded: false, coarse: true, sidecarBytes: size, liveBytes: phase1LiveBytes };
      if (last.bounded) return { ...last, timedOut: false, watches };
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        // Final authoritative measure at the deadline (coarse != verdict).
        const finalMeasure = await measureSidecar(dataDir, sid, expectedPairs);
        return { ...finalMeasure, timedOut: !finalMeasure.bounded, watches };
      }
      await Promise.race([changed, new Promise((r) => setTimeout(r, remaining))]);
    } finally {
      watcher.close();
    }
  }
}

// ---------- producer shapes (host-accepted same-id Task updates only) ----------
const isoAt = (ms) => new Date(Date.UTC(2026, 0, 1) + ms).toISOString();
const usage = (r) => ({ inputTokens: 3000 + r * 100, outputTokens: 1500, totalTokens: 4500 + r * 100 });
const ordinaryRow = (id, role, text) => ({ id, role, content: text, status: "complete", createdAt: AT });
const pad = (n) => "x".repeat(n);

function launchRow(r) {
  const result = {
    content: [{ type: "text", text: `Delegation del-${r} started: the explorer subagent is working in the background (groupcross run ${r}). Continue your own independent work, then call TaskWait with this delegationId to converge, or TaskStop to stop it.` }],
    details: { delegationId: `del-${r}`, agent: "explorer", modelId: "fixture-model", thinkingLevel: "medium", status: "running", startedAt: 1000 + r * 1000, turns: 0, toolCalls: 0, contextTokens: 10000 + r * 1000, usage: usage(r) },
  };
  return {
    id: `task-${r}`, role: "tool", content: JSON.stringify(result), toolName: "Task", toolCallId: `task-${r}`,
    toolStatus: "success", createdAt: isoAt(1000 + r * 1000), isError: false, status: "complete",
    toolArgs: { agent: "explorer", description: `groupcross run ${r}`, task: "synthetic delegated work" },
    toolResult: result, toolCompletedAt: isoAt(1100 + r * 1000), toolDurationMs: 100,
  };
}

function checkpoint(r, gen, sid, throughIdx) {
  return {
    version: 1, delegateSessionId: sid, delegationId: `del-${r}`, sourceToolCallId: `task-${r}`, agentName: "explorer",
    generation: gen, throughRowId: `child-${r}-${throughIdx}`,
    summary: `Handoff checkpoint gen${gen} for groupcross run ${r} through update ${throughIdx}.`,
    originalTask: "synthetic delegated work", directives: [{ text: `continue groupcross run ${r}` }],
    installedAt: isoAt(5000 + r * 100 + gen),
  };
}

function updateRow(base, r, sid, { status, gen, pIdx, padLen }) {
  const settled = status !== "running";
  const head = settled
    ? `Delegation del-${r}: completed. FINALMARK-r${r}-del${r} final report for groupcross run ${r}. `
    : `Delegation del-${r} progress PROGRESSMARK-r${r}-p${pIdx} gen${gen} groupcross run ${r} still working. `;
  const text = head + pad(padLen);
  const details = {
    delegationId: `del-${r}`, agent: "explorer", modelId: "fixture-model", thinkingLevel: "medium", status,
    startedAt: 1000 + r * 1000, turns: settled ? 7 + r : 2 + (pIdx ?? 0), toolCalls: settled ? 9 + r : 3 + (pIdx ?? 0),
    contextTokens: 10000 + r * 1000, usage: usage(r),
  };
  if (settled) details.completedAt = 2000 + r * 1000;
  if (gen != null) details.handoffCheckpoint = checkpoint(r, gen, sid, pIdx ?? 1);
  if (settled) details.result = `FINAL-REPORT-r${r}-del${r} latest settled report for groupcross run ${r}.`;
  const result = { content: [{ type: "text", text }], details };
  return { row: { ...structuredClone(base), content: JSON.stringify(result), toolResult: result, status: "complete" }, text, details };
}

function taskTextOf(row) {
  const tr = row?.toolResult;
  if (typeof tr === "string") return tr;
  if (typeof tr?.content?.[0]?.text === "string") return tr.content[0].text;
  return typeof row?.content === "string" ? row.content : "";
}
const check = (detail, tasks, ordinary) =>
  checkEffective(detail, { tasks, ordinary, textOf: taskTextOf, sha16 });

async function stopHost(host) {
  if (!host) return;
  await host.stop(); // throws on failure: never swallowed silently
}

async function runScenario(binary, dataDir, result) {
  const sid = randomUUID();
  result.sessionId = sid;
  const expectedPairs = new Set(Array.from({ length: RUNS }, (_, r) => pairKey(`task-${r}`, `del-${r}`)));
  const failures = [];
  result.failures = failures;
  let host = null;
  let call = null;
  const startHost = async () => {
    host = new Host(binary, dataDir, { quiet: true, env: { HOME: dataDir } });
    await host.start();
    call = (m, p = {}, t = 300_000) => host.call(m, p, t);
  };
  const append = async (message, sink) => {
    const t0 = Date.now();
    await call("session.appendMessage", { sessionId: sid, message });
    sink?.push(Date.now() - t0);
  };
  const taskExpect = (r, upd, status) => ({
    id: `task-${r}`, callId: `task-${r}`, delegationId: `del-${r}`, status,
    gen: upd.details.handoffCheckpoint.generation,
    checkpointSummary: upd.details.handoffCheckpoint.summary,
    resultField: upd.details.result ?? null,
    textLen: upd.text.length, textSha16: sha16(upd.text),
    marker: status === "completed" ? `FINALMARK-r${r}-del${r}` : `PROGRESSMARK-r${r}-p0`,
  });

  try {
    await startHost();
    const imported = await call("session.import", {
      session: {
        id: sid, title: "task-snapshot groupcross synthetic", messageCount: 0, projectPath: null,
        modelId: null, providerId: null, agentId: "default", mode: "agent", thinkingLevel: "medium",
        permissionMode: "auto", updatedAt: isoAt(9000), createdAt: isoAt(0), scheduledRun: false,
      },
      messages: [
        ordinaryRow("u-before", "user", "GROUPCROSS-before question"),
        ordinaryRow("a-before", "assistant", "GROUPCROSS-before answer"),
        ordinaryRow("carrier-0", "assistant", ""),
      ],
    });
    if (imported?.imported !== true) throw new PreconditionError("session.import refused: " + JSON.stringify(imported).slice(0, 400));

    const phase1Ms = [];
    const seedTasks = [];
    for (let r = 0; r < RUNS; r++) {
      if (r > 0) await append(ordinaryRow(`carrier-${r}`, "assistant", ""), phase1Ms);
      const base = launchRow(r);
      await append(base, phase1Ms);
      await append({ id: `child-${r}-0`, role: "assistant", content: `CHILDMARK-r${r}-0 child body ` + pad(900), status: "complete", createdAt: AT, parentToolCallId: `task-${r}`, agentName: "explorer", usage: { ...usage(r), operationId: `op-run-${r}` } }, phase1Ms);
      await append({ id: `child-${r}-1`, role: "tool", content: "", toolName: "Read", toolCallId: `child-call-${r}-1`, toolStatus: "success", createdAt: AT, parentToolCallId: `task-${r}`, agentName: "explorer", toolArgs: { path: `fixture-${r}-1.txt` }, toolResult: { content: [{ type: "text", text: `CHILDMARK-r${r}-1 child read body ` + pad(900) }] } }, phase1Ms);
      const progress = updateRow(base, r, sid, { status: "running", gen: 1, pIdx: 0, padLen: PAD_PROGRESS });
      await append(progress.row, phase1Ms);
      if (r === TARGET) {
        // Must be running (not settled) before the cold restart: settled
        // updates are host no-ops, so a settled target voids the cross phase.
        seedTasks.push(taskExpect(r, progress, "running"));
      } else {
        const settled = updateRow(base, r, sid, { status: "completed", gen: 1, pIdx: 0, padLen: PAD_SETTLED });
        await append(settled.row, phase1Ms);
        seedTasks.push(taskExpect(r, settled, "completed"));
      }
    }
    const seedOrdinary = [
      { id: "u-before", role: "user", text: "GROUPCROSS-before question" },
      { id: "a-before", role: "assistant", text: "GROUPCROSS-before answer" },
    ];
    const seedDetail = await call("session.get", { id: sid });
    result.seedCorrectness = check(seedDetail, seedTasks, seedOrdinary);
    if (!result.seedCorrectness.pass) failures.push(...result.seedCorrectness.failures.map((f) => `seed:${f}`));

    const phase1 = await measureSidecar(dataDir, sid, expectedPairs);
    result.phase1 = {
      sidecarBytes: phase1.sidecarBytes, liveBytes: phase1.liveBytes, deadBytes: phase1.deadBytes,
      parseErrors: phase1.parseErrors, schemaErrors: phase1.schemaErrors, distinctPairs: phase1.distinctPairs,
      appendLatency: latencyStats(phase1Ms),
    };
    if (phase1.parseErrors > 0 || phase1.schemaErrors.length > 0) {
      throw new PreconditionError(`phase-1 sidecar dirty: parseErrors=${phase1.parseErrors} schemaErrors=${JSON.stringify(phase1.schemaErrors.slice(0, 3))}`);
    }
    if (phase1.liveBytes <= HISTORICAL_SCAN_CEILING_BYTES) {
      throw new PreconditionError(`phase-1 live ${phase1.liveBytes}B <= ${HISTORICAL_SCAN_CEILING_BYTES}B historical reference scale; fixed scenario broken`);
    }
    if (phase1.distinctPairs !== RUNS) throw new PreconditionError(`phase-1 pairs ${phase1.distinctPairs} != ${RUNS}`);

    await stopHost(host); host = null;
    await startHost();
    result.coldRestartBeforeCross = true;

    const crossMs = [];
    let crossPayloadBytes = 0;
    const targetBase = launchRow(TARGET);
    for (let i = 1; i <= CROSS_UPDATES; i++) {
      const { row } = updateRow(targetBase, TARGET, sid, { status: "running", gen: i + 1, pIdx: i, padLen: PAD_CROSS });
      crossPayloadBytes += Buffer.byteLength(JSON.stringify(row), "utf8");
      await append(row, crossMs);
    }
    const settledTarget = updateRow(targetBase, TARGET, sid, { status: "completed", gen: CROSS_UPDATES + 2, pIdx: CROSS_UPDATES, padLen: PAD_SETTLED_TARGET });
    crossPayloadBytes += Buffer.byteLength(JSON.stringify(settledTarget.row), "utf8");
    await append(settledTarget.row, crossMs);
    // Ordinary post-settle appends are legitimate producer traffic after the
    // last productive Task write; correctness below covers them exactly.
    await append(ordinaryRow("u-after", "user", "GROUPCROSS-after question"), crossMs);
    await append(ordinaryRow("a-after", "assistant", "GROUPCROSS-after answer"), crossMs);
    result.cross = { updatesSent: CROSS_UPDATES, payloadBytes: crossPayloadBytes, appendLatency: latencyStats(crossMs) };
    if (crossPayloadBytes <= HISTORICAL_SCAN_CEILING_BYTES) {
      throw new PreconditionError(`cross payload ${crossPayloadBytes}B <= ${HISTORICAL_SCAN_CEILING_BYTES}B historical reference scale; fixed scenario broken`);
    }

    const finalTasks = seedTasks.map((t) => t.id === `task-${TARGET}`
      ? taskExpect(TARGET, settledTarget, "completed")
      : t);
    const finalOrdinary = [
      ...seedOrdinary,
      { id: "u-after", role: "user", text: "GROUPCROSS-after question" },
      { id: "a-after", role: "assistant", text: "GROUPCROSS-after answer" },
    ];
    const warmDetail = await call("session.get", { id: sid });
    result.warmCorrectness = check(warmDetail, finalTasks, finalOrdinary);
    if (!result.warmCorrectness.pass) failures.push(...result.warmCorrectness.failures.map((f) => `warm:${f}`));

    // Bounded condition on disk, no further RPC. Required BEFORE restarts.
    const before = await waitBounded(dataDir, sid, expectedPairs, phase1.liveBytes);
    result.beforeRestarts = before;
    if (!before.bounded) {
      failures.push(`bounded-before-restarts: dead=${before.deadBytes}B live=${before.liveBytes}B sidecar=${before.sidecarBytes}B parseErrors=${before.parseErrors ?? "?"} schemaErrors=${JSON.stringify(before.schemaErrors ?? [])} pairs=${before.distinctPairs ?? "?"}/${RUNS} timedOut=${before.timedOut}`);
    }
    // Host still live here: a worker mid-stage legitimately owns its
    // temp/marker, so this is recorded, never asserted. The leftover
    // failure is asserted only after shutdown (below).
    result.stageFilesBeforeRestartsLive = stageLeftovers(dataDir, sid);
    result.filesBeforeRestarts = sessionFiles(dataDir, sid);

    await stopHost(host); host = null;
    const restartGets = [];
    const restartRecords = [];
    for (let i = 0; i < RESTARTS; i++) {
      await startHost();
      const t0 = Date.now();
      const detail = await call("session.get", { id: sid });
      const getMs = Date.now() - t0;
      restartGets.push(getMs);
      const correctness = check(detail, finalTasks, finalOrdinary);
      restartRecords.push({ index: i + 1, getMs, ...correctness });
      if (!correctness.pass) failures.push(...correctness.failures.map((f) => `restart-${i + 1}:${f}`));
      await stopHost(host); host = null;
    }
    // Same authoritative bound required AFTER restarts (no OR rescue).
    const after = await measureSidecar(dataDir, sid, expectedPairs);
    result.afterRestarts = { ...after, getLatency: latencyStats(restartGets), records: restartRecords, files: sessionFiles(dataDir, sid) };
    if (!after.bounded) {
      failures.push(`bounded-after-restarts: dead=${after.deadBytes}B live=${after.liveBytes}B sidecar=${after.sidecarBytes}B parseErrors=${after.parseErrors} schemaErrors=${JSON.stringify(after.schemaErrors.slice(0, 3))} pairs=${after.distinctPairs}/${RUNS}`);
    }
    // Post-shutdown (final restart host already stopped above): no
    // worker-specific stage temp/marker may remain. The persistent
    // global lock `.snapshots.lock` is expected and never counted.
    result.globalSnapshotLockPresentAfterRestarts = sessionsDirNames(dataDir).includes(GLOBAL_SNAPSHOT_LOCK_NAME);
    const tempsAfter = stageLeftovers(dataDir, sid);
    result.stageLeftoversAfterShutdown = tempsAfter;
    if (tempsAfter.length) failures.push(`leftover-stage-after-shutdown:${tempsAfter.join(",")}`);

    result.verdict = failures.length === 0 ? "pass" : "fail";
  } finally {
    if (host) {
      try {
        await stopHost(host);
      } catch (error) {
        failures.push(`cleanup:host-stop-failed:${String(error?.message ?? error).slice(0, 300)}`);
        result.verdict = "fail";
      }
      host = null;
    }
  }
  return result;
}

async function main(argv) {
  let config;
  try {
    config = parseArgs(argv);
  } catch (error) {
    console.error(`task-snapshot-groupcross: ${error.message}`);
    return 2;
  }
  if (config.help) {
    console.log(USAGE);
    return 0;
  }
  if (config.hostBin) process.env.PI_DESKTOP_HOST_BIN = resolve(config.hostBin);
  let binary;
  try {
    binary = resolveHostBinary();
  } catch (error) {
    console.error(`task-snapshot-groupcross: ${error.message}\n${USAGE}`);
    return 2;
  }
  if (!existsSync(binary)) {
    console.error(`task-snapshot-groupcross: host binary missing: ${binary}`);
    return 2;
  }

  const runRoot = mkdtempSync(join(tmpdir(), "task-snapshot-groupcross-"));
  const dataDir = join(runRoot, "data");
  mkdirSync(dataDir, { recursive: true });
  const outPath = config.out ? resolve(config.out) : join(runRoot, "result.json");
  const freeAtStart = freeBytes(tmpdir());
  console.log(`disk-guard: avail=${freeAtStart} floor=${DISK_FLOOR_BYTES}`);
  if (freeAtStart !== null && freeAtStart < DISK_FLOOR_BYTES) {
    console.error("task-snapshot-groupcross: free disk below floor");
    rmSync(runRoot, { recursive: true, force: true });
    return 2;
  }

  const result = {
    schema: "task-snapshot-groupcross/v2",
    startedAt: new Date().toISOString(),
    bin: { path: binary, sha256: sha256File(binary), size: statSync(binary).size },
    scenario: { runs: RUNS, crossUpdates: CROSS_UPDATES, restarts: RESTARTS, waitMs: WAIT_MS },
    diskFreeAtStart: freeAtStart,
    failures: [],
  };
  let exitCode = 0;
  try {
    await runScenario(binary, dataDir, result);
  } catch (error) {
    if (error instanceof PreconditionError) {
      result.verdict = "precondition-failed";
      result.failures = [...result.failures, error.message];
      exitCode = 2;
    } else {
      result.verdict = "fail";
      result.failures = [...result.failures, `scenario-error:${String(error?.message ?? error).slice(0, 800)}`];
      exitCode = 1;
    }
  } finally {
    result.finishedAt = new Date().toISOString();
    result.diskFreeAtEnd = freeBytes(tmpdir());
    result.retainedDataDir = config.keep ? dataDir : null;
    try {
      mkdirSync(dirname(outPath), { recursive: true });
      writeFileSync(outPath, JSON.stringify(result, null, 2) + "\n");
    } catch (error) {
      console.error(`task-snapshot-groupcross: could not write result ${outPath}: ${error.message}`);
      exitCode = 2;
    }
    if (!config.keep) {
      // Remove only this run's data tree; runRoot keeps just result.json
      // when --out was not given explicitly.
      rmSync(dataDir, { recursive: true, force: true });
      if (config.out) rmSync(runRoot, { recursive: true, force: true });
    }
  }

  const before = result.beforeRestarts;
  const after = result.afterRestarts;
  console.log(
    `groupcross verdict=${result.verdict} phase1Live=${result.phase1?.liveBytes} phase1Sidecar=${result.phase1?.sidecarBytes} ` +
    `crossPayload=${result.cross?.payloadBytes} crossMedianMs=${result.cross?.appendLatency?.median} crossMaxMs=${result.cross?.appendLatency?.max} ` +
    `before: bounded=${before?.bounded} sidecar=${before?.sidecarBytes} dead=${before?.deadBytes} live=${before?.liveBytes} maxResidue=${before?.maxResidueDeadBytes} timedOut=${before?.timedOut} ` +
    `after: bounded=${after?.bounded} sidecar=${after?.sidecarBytes} dead=${after?.deadBytes} ` +
    `restartGetMs=${JSON.stringify(result.afterRestarts?.records?.map((r) => r.getMs) ?? [])}`,
  );
  if (result.failures?.length) console.log(`failures: ${JSON.stringify(result.failures)}`);
  console.log(`WROTE ${outPath} verdict=${result.verdict}`);
  if (result.verdict === "fail") exitCode = 1;
  return exitCode;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) process.exit(await main(process.argv.slice(2)));
