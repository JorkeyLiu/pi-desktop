#!/usr/bin/env node
// Independent supervisor for run-node-tests.mjs. Spawned by the owner CLI
// with an IPC channel; it spawns the Node test runner in its own process
// group and owns that group's lease. It enforces the monotonic wall budget
// and per-pid verified termination even if the owner CLI is SIGKILLed,
// SIGSTOPed, or disconnected, because no deadline state lives only in the
// owner. The supervisor itself being SIGKILLed is a documented limitation:
// no process can guarantee cleanup after its own SIGKILL. See
// scripts/README.md.
import { spawn, execFileSync } from "node:child_process";
import { writeSync } from "node:fs";
import { constants } from "node:os";
const SIG = constants.signals;

const diag = (m) => { try { writeSync(2, `[run-node-tests supervisor] ${m}\n`); } catch {} };
const signalNumber = (name) => SIG[name] ?? 0;
// setTimeout overflows (and fires after ~1ms) above 2^31-1; reject instead
// of chunking so an accepted budget is always the budget actually armed.
const MAX_TIMER_MS = 2_147_483_647;

function strictUint(s) {
  if (typeof s !== "string") return null;
  const t = s.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}
function parseArgs(argv) {
  let timeoutMs = 1_800_000, killAfterMs = 3_000;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") return { timeoutMs, killAfterMs, testArgs: argv.slice(i + 1) };
    if (a === "--timeout-ms" || a === "--kill-after-ms") {
      const v = strictUint(argv[++i]);
      if (a === "--timeout-ms") timeoutMs = v; else killAfterMs = v;
    } else if (a.startsWith("--timeout-ms=")) timeoutMs = strictUint(a.slice(a.indexOf("=") + 1));
    else if (a.startsWith("--kill-after-ms=")) killAfterMs = strictUint(a.slice(a.indexOf("=") + 1));
  }
  return { timeoutMs, killAfterMs, testArgs: [] };
}

const { timeoutMs, killAfterMs, testArgs } = parseArgs(process.argv.slice(2));
if (timeoutMs === null || killAfterMs === null
    || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS
    || killAfterMs > MAX_TIMER_MS || testArgs.length === 0) {
  diag("invalid supervisor configuration; refusing to launch the test runner");
  process.exit(2);
}

// The runner is a fresh top-level test run: never inherit an outer test
// runner's context marker, which makes inner runs skip their files.
const runnerEnv = { ...process.env };
delete runnerEnv.NODE_TEST_CONTEXT;
const runner = spawn(process.execPath, testArgs, {
  detached: true, // POSIX: new session, so pgid === runner.pid (the lease)
  stdio: ["ignore", "pipe", "pipe"],
  env: runnerEnv,
});
const runnerPgid = runner.pid;
const known = new Map(); // pid -> lstart, the PGID lease identity
let leaseEstablished = false; // leader seen in a successful inventory
let leaseContinuous = false; // established and never observed empty since
let leaseObservedEmpty = false; // a successful inventory saw the group empty; the lease ended permanently
let runnerCloseAdoptPending = false; // one-shot close adoption, consumed by the first successful post-close inventory
let inventoryFailures = 0;
let runnerResult = null, terminating = false, finished = false;
let terminalReason = null, terminationPromise = null;
let deadlineTimer = null, killTimer = null;
let resolveRunnerClosed;
const runnerClosed = new Promise((r) => { resolveRunnerClosed = r; });
const initialPpid = process.ppid;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function send(msg) { try { if (process.connected) process.send(msg); } catch {} }

// Exact per-PGID inventory (no command-name or process-table heuristics).
// Returns rows on success, or null when inventory is UNKNOWN (ps failed,
// timed out, exited non-zero, or produced no output). null is never treated
// as an empty group: unknown stays unknown until bounded retries succeed.
function parsePsRows(out) {
  const rows = [];
  for (const line of out.split("\n")) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    if (m) rows.push({ pid: Number(m[1]), pgid: Number(m[2]), start: m[3] });
  }
  return rows;
}
function inventory() {
  try {
    const out = execFileSync("ps", ["-axo", "pid=,pgid=,lstart="], { encoding: "utf8", timeout: 3_000 });
    if (!out.trim()) return null;
    return parsePsRows(out);
  } catch { return null; }
}

// Steady-state targeted inventory: query only the leader plus already-known
// lease pids (`ps -o pid=,pgid=,lstart= -p <ids>`, chunked) instead of
// enumerating the whole process table on every 250ms tick. BSD ps (macOS)
// and procps (Linux) both accept `-o <fmt>` with `-p <comma-list>`; neither
// needs `-axo` for a targeted lookup, and `-g` (process-group selection)
// is never used. Returns rows, or null when UNKNOWN. A chunk that fails
// with no parseable stdout rows makes the whole scan unknown: BSD ps
// exits non-zero and prints nothing when no requested pid matches, while
// procps may exit non-zero yet still print rows for the live pids, so
// error stdout rows are usable but an empty result is never read as an
// empty group.
const TARGETED_PS_CHUNK = 64;
function targetedInventoryRows(pids) {
  const rows = [];
  for (let i = 0; i < pids.length; i += TARGETED_PS_CHUNK) {
    const chunk = pids.slice(i, i + TARGETED_PS_CHUNK);
    let out;
    try {
      out = execFileSync("ps", ["-o", "pid=,pgid=,lstart=", "-p", chunk.join(",")], { encoding: "utf8", timeout: 3_000 });
    } catch (e) {
      out = e?.stdout ? String(e.stdout) : "";
    }
    if (!out.trim()) return null;
    rows.push(...parsePsRows(out));
  }
  return rows;
}
// Refresh lease liveness from a targeted scan only. Tri-state like the
// full path, but this steady-state path can never conclude "empty":
// absence of every known pid proves only that the known set is gone, not
// that the group is empty (a between-polls child is discovered by the
// full scans at runner close / termination / final sweep). Any
// pid+pgid+start mismatch, or an unknown scan, is "unknown" and changes
// nothing here (fail-closed; the steady-state path never signals). Known
// pids proved absent by a complete, mismatch-free targeted scan are
// pruned; the lease is never ended (leaseObservedEmpty untouched) and a
// pruned leader pid is never re-adopted from a later targeted row.
function targetedRefreshLease() {
  const pids = [...new Set([runnerPgid, ...known.keys()].filter((p) => Number.isInteger(p) && p > 0))];
  const rows = targetedInventoryRows(pids);
  if (rows === null) return { state: "unknown", rows: [] };
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  for (const [pid, start] of known) {
    const row = byPid.get(pid);
    if (row && (row.pgid !== runnerPgid || row.start !== start)) return { state: "unknown", rows: [] };
  }
  const leaderRow = byPid.get(runnerPgid);
  if (leaderRow && leaderRow.pgid !== runnerPgid) return { state: "unknown", rows: [] };
  if (!leaseEstablished && leaderRow && !leaseObservedEmpty) {
    known.set(leaderRow.pid, leaderRow.start);
    leaseEstablished = true;
    leaseContinuous = true;
  }
  for (const pid of [...known.keys()]) {
    if (!byPid.has(pid)) known.delete(pid);
  }
  return { state: "present", rows: rows.filter((r) => r.pgid === runnerPgid && known.get(r.pid) === r.start) };
}

// Adopt/verify members from one inventory. Tri-state result:
//   { state: "unknown", rows: [] } — inventory failed (rows null); never
//     treated as empty, and never consumes close adoption.
//   { state: "empty", rows: [] } — a successful inventory saw no member of
//     the leased group. This ends the lease permanently (see below).
//   { state: "present", rows } — a successful inventory saw members; rows
//     are the verified/adopted subset, which may be empty when every
//     present member is unadopted (e.g. a reused pgid after an observed
//     empty). Present-but-unadopted is NOT empty: callers must not conclude
//     the group is gone from rows.length alone.
// Adoption of a new member requires continuity evidence, any one of:
//   - a previously verified member is present in this inventory, or
//   - the lease is established and has never been observed empty (a member
//     spawned between polls keeps the group non-empty from spawn onward,
//     so this covers a child that appears and outlives the runner between
//     two polls, including at runner close and during termination), or
//   - the runner has just closed — one-shot only: the first successful
//     post-close inventory consumes it, and it never overrides an
//     observed-empty lease (its pgid cannot have been reused in the
//     close-to-inventory window in practice; see README residual TOCTOU).
// A successful inventory that observes the group empty ends continuity:
// members appearing later under the same pgid are a reused pgid and are
// never adopted or signalled.
function refreshLeaseFrom(rows) {
  if (rows === null) return { state: "unknown", rows: [] };
  const present = rows.filter((r) => r.pgid === runnerPgid);
  if (present.length === 0) {
    leaseObservedEmpty = true;
    if (leaseEstablished) leaseContinuous = false;
    known.clear();
    runnerCloseAdoptPending = false; // consumed by this successful inventory
    return { state: "empty", rows: [] };
  }
  const leaderRow = present.find((r) => r.pid === runnerPgid);
  if (!leaseEstablished && leaderRow && !known.has(leaderRow.pid) && !leaseObservedEmpty) {
    known.set(leaderRow.pid, leaderRow.start);
    leaseEstablished = true;
    leaseContinuous = true;
  }
  const previouslyVerified = present.some((r) => known.get(r.pid) === r.start);
  const continuityAdopt = (leaseEstablished && leaseContinuous)
    || (runnerCloseAdoptPending && !leaseObservedEmpty);
  runnerCloseAdoptPending = false; // one-shot: consumed by this successful inventory
  for (const r of present) {
    if (known.has(r.pid) && known.get(r.pid) !== r.start) continue; // pid reused: not ours
    if (known.get(r.pid) === r.start || previouslyVerified || continuityAdopt) known.set(r.pid, r.start);
  }
  // Prune entries this successful inventory proves dead or reused.
  for (const [pid, start] of [...known]) {
    const row = present.find((r) => r.pid === pid);
    if (!row || row.start !== start) known.delete(pid);
  }
  return { state: "present", rows: present.filter((r) => known.get(r.pid) === r.start) };
}
function refreshLease() { return refreshLeaseFrom(inventory()); }
async function refreshLeaseRetry(attempts = 5, intervalMs = 100) {
  for (let i = 0; i < attempts; i++) {
    const verified = refreshLease();
    if (verified.state !== "unknown") return verified;
    if (i < attempts - 1) await delay(intervalMs);
  }
  diag("process inventory unavailable after bounded retries; lease state is unknown (fail-closed, known pids are not assumed dead)");
  return { state: "unknown", rows: [] };
}

// Re-verify one pid+pgid+start immediately before signalling it. Signals go
// only to individually verified pids, never to -pgid: a blind group kill
// could hit a reused pgid in the window between inventory and kill.
function verifyPid(pid, start) {
  try {
    const out = execFileSync("ps", ["-o", "pid=,pgid=,lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2_000 });
    const m = out.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/);
    return !!m && Number(m[1]) === pid && Number(m[2]) === runnerPgid && m[3] === start;
  } catch { return false; }
}
function signalPidVerified(row, sig) {
  if (!verifyPid(row.pid, row.start)) return false;
  try { process.kill(row.pid, sig); return true; } catch (e) {
    if (e.code !== "ESRCH") diag(`signal ${sig} to verified pid ${row.pid} failed: ${e.code ?? e.message}`);
    return false;
  }
}
// Fallback for unknown full inventory: signal only known lease pids that
// still re-verify individually. If ps itself is broken this signals nothing
// rather than guessing by pid or pgid.
function signalKnownFallback(sig) {
  let sent = 0;
  for (const [pid, start] of [...known]) {
    if (verifyPid(pid, start)) {
      try { process.kill(pid, sig); sent++; } catch {}
    }
  }
  return sent;
}
async function signalGroup(sig) {
  const verified = await refreshLeaseRetry(3, 50);
  if (verified.state === "unknown") {
    const sent = signalKnownFallback(sig);
    if (sent === 0) diag(`inventory unknown and no known lease pid re-verified; ${sig} not sent`);
    return sent > 0;
  }
  let sent = 0;
  for (const r of verified.rows) if (signalPidVerified(r, sig)) sent++;
  return sent > 0;
}

function forward(stream, target, onDrain) {
  stream.on("data", (chunk) => { try { if (!target.write(chunk)) stream.pause(); } catch {} });
  target.on("drain", onDrain);
}
forward(runner.stdout, process.stdout, () => runner.stdout.resume());
forward(runner.stderr, process.stderr, () => runner.stderr.resume());
for (const s of [process.stdout, process.stderr]) s.on("error", (e) => {
  if (e.code === "EPIPE") void startTermination({ kind: "owner-lost" });
});

function computeExitCode() {
  if (terminalReason?.kind === "timeout" || terminalReason?.kind === "owner-lost" || terminalReason?.kind === "parent-loss") return 124;
  if (terminalReason?.kind === "signal") return 128 + signalNumber(terminalReason.signal);
  if (runnerResult?.error) return 127;
  if (runnerResult?.code != null) return runnerResult.code;
  if (runnerResult?.signal) return 128 + signalNumber(runnerResult.signal);
  return 1;
}
async function flushStreams() {
  const flush = (s) => new Promise((r) => { try { s.write("", () => r()); } catch { r(); } });
  await Promise.race([Promise.all([flush(process.stdout), flush(process.stderr)]), delay(2_000)]);
}
async function finish() {
  if (finished) return;
  finished = true;
  for (const t of [deadlineTimer, killTimer, inventoryTimer, ppidTimer]) clearTimeout(t);
  clearInterval(inventoryTimer); clearInterval(ppidTimer);
  const code = computeExitCode();
  send({ type: "final", code, reason: terminalReason?.kind ?? "runner-exit", runnerPid: runnerPgid, runnerPgid });
  await flushStreams();
  process.exit(code);
}
function startTermination(reason) {
  if (terminationPromise) return terminationPromise;
  terminating = true; terminalReason = reason;
  clearTimeout(deadlineTimer);
  terminationPromise = (async () => {
    const startedAt = performance.now();
    await signalGroup("SIGTERM");
    killTimer = setTimeout(() => { void signalGroup("SIGKILL"); }, killAfterMs);
    const until = startedAt + killAfterMs + 5_000;
    while (performance.now() < until) {
      const verified = await refreshLeaseRetry(3, 50);
      if (verified.state === "empty") break;
      if (verified.state === "unknown") {
        // Fail-closed: unknown is not empty. Keep trying bounded cleanup
        // of individually re-verified known pids until the bound expires.
        signalKnownFallback(performance.now() >= startedAt + killAfterMs ? "SIGKILL" : "SIGTERM");
      }
      await delay(50);
    }
    clearTimeout(killTimer);
    // Final sweep: a member may have appeared between polls even now.
    // Present-but-unadopted (state "present", rows empty) is not empty: it
    // gets the same bounded poll, but its pids are never signalled.
    let verified = await refreshLeaseRetry(5, 100);
    if (verified.state === "unknown") {
      diag("final inventory unknown; attempting individually re-verified known-pid SIGKILL only");
      signalKnownFallback("SIGKILL");
    } else if (verified.state === "present") {
      for (const r of verified.rows) signalPidVerified(r, "SIGKILL");
      const until2 = performance.now() + 2_000;
      while (performance.now() < until2) {
        const again = await refreshLeaseRetry(3, 50);
        if (again.state === "empty") break;
        if (again.state === "present") for (const r of again.rows) signalPidVerified(r, "SIGKILL");
        else signalKnownFallback("SIGKILL");
        await delay(50);
      }
    }
    await Promise.race([runnerClosed, delay(2_000)]);
    await finish();
  })();
  return terminationPromise;
}

runner.once("error", (e) => {
  if (!runnerResult) runnerResult = { code: null, signal: null, error: String(e) };
  runnerCloseAdoptPending = true;
  resolveRunnerClosed();
  diag(`runner spawn error: ${e.message}`);
  void finish();
});
runner.once("close", async (code, signal) => {
  if (!runnerResult) runnerResult = { code, signal, error: null };
  runnerCloseAdoptPending = true;
  resolveRunnerClosed();
  if (terminating || finished) return;
  // Runner exited: reap any leftover it left in the leased group. Adoption
  // here is continuity-based (see refreshLeaseFrom), so a same-group child
  // spawned between polls and still alive at close is adopted and reaped
  // even when no verified member survived the runner.
  const verified = await refreshLeaseRetry(5, 100);
  if (verified.state === "unknown") {
    diag("cannot verify leased group after runner exit; terminating known lease fail-closed");
    void startTermination({ kind: "leftover" });
  } else if (verified.state === "present") void startTermination({ kind: "leftover" });
  else void finish();
});

// Steady state only: targeted known-pid scan (leader + known lease pids),
// never a whole-table discovery scan and never a signal. Whole-table
// inventory is reserved for decision points — the initial refresh below,
// runner close, termination/final sweeps (refreshLeaseRetry) — plus the
// per-pid re-verification immediately before each signal (verifyPid).
const inventoryTimer = setInterval(() => {
  if (runnerResult) return;
  const verified = targetedRefreshLease();
  if (verified.state === "unknown" && ++inventoryFailures % 40 === 1) {
    diag("process inventory unavailable; lease continuity is preserved, not treated as empty");
  } else if (verified.state !== "unknown") inventoryFailures = 0;
}, 250);
const ppidTimer = setInterval(() => {
  if (initialPpid !== 1 && process.ppid !== initialPpid) void startTermination({ kind: "owner-lost" });
}, 100);

// Independent monotonic wall budget: armed here, never reset by the owner,
// so owner SIGSTOP/SIGKILL cannot extend or stall it.
deadlineTimer = setTimeout(() => void startTermination({ kind: "timeout" }), timeoutMs);
refreshLease();
send({ type: "ready", runnerPid: runnerPgid, runnerPgid });

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => void startTermination({ kind: "signal", signal: sig }));
}
process.on("message", (m) => {
  if (m?.type === "cancel") void startTermination(m.reason === "parent-loss" ? { kind: "parent-loss" } : { kind: "signal", signal: m.signal ?? "SIGTERM" });
});
process.on("disconnect", () => { if (!finished) void startTermination({ kind: "owner-lost" }); });
