#!/usr/bin/env node
// Bounded owner CLI for Node --test runs. Usage:
//   node scripts/run-node-tests.mjs [--timeout-ms=N] [--kill-after-ms=N] [--] <node test args...>
// result. On POSIX the actual lifecycle owner is the independent supervisor
// spawned below (see run-node-tests-supervisor.mjs); this process forwards
// signals and parent-loss, and escalates only against the supervisor pid
// (never a blind leased-PGID kill) if the supervisor ever stops responding.
// On win32 there is no supervisor: it is a direct pass-through spawn of the
// runner (see runWindowsDirectPassThrough below) with no POSIX lifecycle
// guarantees, and that branch is terminal (exactly one direct child).
import { spawn } from "node:child_process";
import { writeSync } from "node:fs";
import { constants } from "node:os";
const SIG = constants.signals;
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const diag = (m) => { try { writeSync(2, `[run-node-tests] ${m}\n`); } catch {} };
const DEFAULT_TIMEOUT_MS = 1_800_000; // 30 min finite wall budget
const DEFAULT_KILL_AFTER_MS = 3_000; // SIGTERM grace before SIGKILL to verified lease pids
// setTimeout overflows (and fires after ~1ms) above 2^31-1. The derived
// safety timer is timeout+supervisor-cleanup-bound+10s, so the validated sum must fit.
const MAX_TIMER_MS = 2_147_483_647;
// Supervisor worst-case cleanup bound after termination starts. Every phase
// of the supervisor's termination is bounded by fixed ps timeouts/retries:
// SIGTERM signalGroup retries (3*3s), the main wait (kill-after + 5s, plus
// one overshooting retry), the final 5-attempt sweep (5*3s), the post-sweep
// 2s poll (plus one overshooting retry), the 2s runner-close race and the
// 2s stream flush — about kill-after + 54s even if every ps call runs to
// its timeout, plus per-pid re-verification (2s ps timeout each). The
// owner's SIGKILL fallback against the supervisor pid therefore waits
// this full bound after cleanup was first requested, and only then fires
// on observed non-exit beyond the supervisor's documented maximum. If the
// supervisor exits sooner the owner exits at once, so the bound is a
// worst-case cap, never a normal-path delay; it is finite by construction
// and the validation below keeps every derived timer within MAX_TIMER_MS.
const SUPERVISOR_CLEANUP_SLACK_MS = 90_000;
const supervisorCleanupBoundMs = (killAfter) => killAfter + SUPERVISOR_CLEANUP_SLACK_MS;

function strictUint(s) {
  if (typeof s !== "string") return null;
  const t = s.trim();
  if (!/^\d+$/.test(t)) return null;
  const n = Number(t);
  return Number.isSafeInteger(n) ? n : null;
}
// A present-but-invalid env value is a configuration error (null), never a
// silent fall back to the default: exit 2 before launch (see validation).
function envUint(name) {
  if (!(name in process.env)) return null;
  return strictUint(process.env[name]);
}
function envPresent(name) { return name in process.env; }
function parseArgs(argv) {
  const timeoutEnvInvalid = envPresent("PI_NODE_TEST_TIMEOUT_MS") && envUint("PI_NODE_TEST_TIMEOUT_MS") === null;
  const killEnvInvalid = envPresent("PI_NODE_TEST_KILL_AFTER_MS") && envUint("PI_NODE_TEST_KILL_AFTER_MS") === null;
  let timeoutMs = envPresent("PI_NODE_TEST_TIMEOUT_MS") ? envUint("PI_NODE_TEST_TIMEOUT_MS") : DEFAULT_TIMEOUT_MS;
  let killAfterMs = envPresent("PI_NODE_TEST_KILL_AFTER_MS") ? envUint("PI_NODE_TEST_KILL_AFTER_MS") : DEFAULT_KILL_AFTER_MS;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") return { timeoutMs, killAfterMs, testArgs: argv.slice(i + 1), envInvalid: timeoutEnvInvalid || killEnvInvalid };
    if (a === "-h" || a === "--help") return { help: true };
    if (a === "--timeout-ms" || a === "--kill-after-ms") {
      const v = strictUint(argv[++i]);
      if (a === "--timeout-ms") timeoutMs = v; else killAfterMs = v;
    } else if (a.startsWith("--timeout-ms=")) timeoutMs = strictUint(a.slice("--timeout-ms=".length));
    else if (a.startsWith("--kill-after-ms=")) killAfterMs = strictUint(a.slice("--kill-after-ms=".length));
    else return { timeoutMs, killAfterMs, testArgs: argv.slice(i), envInvalid: timeoutEnvInvalid || killEnvInvalid };
  }
  return { timeoutMs, killAfterMs, testArgs: [], envInvalid: timeoutEnvInvalid || killEnvInvalid };
}

const parsed = parseArgs(process.argv.slice(2));
if (parsed.help) {
  process.stdout.write("Usage: node scripts/run-node-tests.mjs [--timeout-ms=N] [--kill-after-ms=N] [--] <node test args...>\nEnv: PI_NODE_TEST_TIMEOUT_MS, PI_NODE_TEST_KILL_AFTER_MS\n");
  process.exit(0);
}
const { timeoutMs, killAfterMs, testArgs } = parsed;
if (parsed.envInvalid || timeoutMs === null || killAfterMs === null
    || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS
    || killAfterMs > MAX_TIMER_MS || timeoutMs + supervisorCleanupBoundMs(killAfterMs) + 10_000 > MAX_TIMER_MS
    || testArgs.length === 0) {
  diag("invalid arguments: expected a positive integer --timeout-ms, a non-negative integer --kill-after-ms (each and the timeout+supervisor-cleanup-bound(kill-after)+10s safety sum at most 2147483647ms), valid PI_NODE_TEST_TIMEOUT_MS/PI_NODE_TEST_KILL_AFTER_MS when present, and Node test arguments; refusing to launch");
  process.exit(2);
}
async function runWindowsDirectPassThrough(testArgs) {
  // Direct pass-through (the pre-supervisor behavior): there is no safely
  // owned Windows process-group lease here, so spawn the runner directly
  // and preserve its inherited stdio and exit result. No POSIX guarantees
  // apply on this path: no orphan/leftover reap of descendants, no
  // supervisor wall-budget or kill-after enforcement (both options are
  // still validated above and exit 2 when invalid, but are not enforced
  // here), and no parent-loss detection. Signals are forwarded once to
  // the direct child only; a repeated signal forces only that owned
  // direct child (SIGKILL = TerminateProcess on Windows), never a tree,
  // image name, or descendant.
  const winEnv = { ...process.env };
  delete winEnv.NODE_TEST_CONTEXT;
  const winChild = spawn(process.execPath, testArgs, {
    stdio: "inherit",
    shell: false,
    detached: false,
    env: winEnv,
  });
  let winForwardedSignal = null;
  let winChildExited = false;
  const forwardWinSignal = (sig) => {
    if (winChildExited) return;
    if (winForwardedSignal === null) {
      winForwardedSignal = sig;
      try { winChild.kill(sig); } catch {}
    } else {
      try { winChild.kill("SIGKILL"); } catch {}
    }
  };
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => forwardWinSignal(sig));
  }
  winChild.on("error", (e) => {
    winChildExited = true;
    diag(`windows pass-through spawn error: ${e.message}`);
    process.exit(127);
  });
  winChild.on("exit", (code, signal) => {
    winChildExited = true;
    if (code != null) process.exit(code);
    if (signal) process.exit(128 + (SIG[signal] ?? 0));
    process.exit(1);
  });
  // Terminal: the exit/error handlers above exit this process. Awaiting a
  // promise that never resolves makes fall-through to the POSIX supervisor
  // spawn below unreachable on win32, so exactly one direct child runs.
  await new Promise(() => {});
}

if (process.platform === "win32") {
  // Terminal branch: the awaited pass-through never returns (it exits via
  // the direct child's exit/error handlers), so the POSIX supervisor spawn
  // below is unreachable on win32 and exactly one direct child runs.
  await runWindowsDirectPassThrough(testArgs);
}

const supervisorPath = join(dirname(fileURLToPath(import.meta.url)), "run-node-tests-supervisor.mjs");
const supervisor = spawn(process.execPath,
  [supervisorPath, `--timeout-ms=${timeoutMs}`, `--kill-after-ms=${killAfterMs}`, "--", ...testArgs],
  { stdio: ["ignore", "inherit", "inherit", "ipc"], env: process.env });

let finalMsg = null, ready = false, cancelSent = false, forceTimer = null, forceExitTimer = null;
let cleanupRequestedAt = null; // performance.now() when cleanup was first requested from the supervisor
const noteCleanupRequested = () => { if (cleanupRequestedAt === null) cleanupRequestedAt = performance.now(); };
const initialPpid = process.ppid;
const clearTimers = () => { clearTimeout(forceTimer); clearTimeout(forceExitTimer); clearTimeout(readyTimer); clearTimeout(safetyTimer); clearInterval(ppidTimer); };
// Last-resort escalation: ask the supervisor for its verified cleanup over
// IPC and by SIGTERM, then — only after the supervisor has had the full
// supervisorCleanupBoundMs since cleanup was first requested and has not
// exited (observed non-response beyond its documented maximum) — SIGKILL
// the supervisor pid only. The owner never blind-kills -runnerPgid: if the
// group emptied and the pgid was reused, that could kill an unrelated
// group, and the supervisor owns the verified lease records needed to
// signal safely. If SIGKILL of the supervisor is unavoidable its group may
// leak; that is the documented limitation. The 500ms floor below only
// keeps SIGTERM and SIGKILL from landing in the same tick; it is never the escalation bound itself.
function forceKillOwned(exitCode) {
  diag("escalating against the supervisor pid only (never the leased pgid blindly); requesting supervisor-owned verified cleanup");
  noteCleanupRequested();
  try { if (supervisor.connected) supervisor.send({ type: "cancel", reason: "owner-lost", signal: "SIGTERM" }); } catch {}
  try { supervisor.kill("SIGTERM"); } catch {}
  clearTimeout(forceExitTimer);
  const waitMs = Math.max(500, cleanupRequestedAt + supervisorCleanupBoundMs(killAfterMs) - performance.now());
  forceExitTimer = setTimeout(() => {
    try { supervisor.kill("SIGKILL"); } catch {}
    process.exit(exitCode);
  }, waitMs);
}
function armForce(exitCode) {
  clearTimeout(forceTimer);
  forceTimer = setTimeout(() => forceKillOwned(exitCode), supervisorCleanupBoundMs(killAfterMs));
}
function sendCancel(reason, signal) {
  if (cancelSent) return;
  cancelSent = true;
  noteCleanupRequested();
  try { if (supervisor.connected) supervisor.send({ type: "cancel", reason, signal }); } catch {}
  armForce(signal ? 128 + (SIG[signal] ?? 0) : 124);
}
const readyTimer = setTimeout(() => {
  if (!ready) { diag("supervisor did not become ready; refusing to continue"); forceKillOwned(2); }
}, 10_000);
const safetyTimer = setTimeout(() => {
  diag(`owner safety bound exceeded (${timeoutMs}ms budget + supervisor cleanup bound + grace); escalating against supervisor pid`);
  forceKillOwned(124);
}, timeoutMs + supervisorCleanupBoundMs(killAfterMs) + 10_000);

for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(sig, () => {
    if (cancelSent) { forceKillOwned(128 + (SIG[sig] ?? 0)); return; }
    sendCancel("signal", sig);
  });
}
// Direct parent-loss: if the invoking parent dies but this CLI survives
// (reparented), cancel the run instead of orphaning it. POSIX offers no
// parent-death signal, so this is a bounded poll, not a kernel lease.
const ppidTimer = setInterval(() => {
  if (initialPpid !== 1 && process.ppid !== initialPpid && !cancelSent) {
    diag("invoking parent lost; cancelling test run");
    sendCancel("parent-loss");
  }
}, 100);

supervisor.on("message", (m) => {
  if (m?.type === "ready") { ready = true; clearTimeout(readyTimer); }
  if (m?.type === "final") finalMsg = m;
});
supervisor.on("error", (e) => { diag(`supervisor spawn error: ${e.message}`); clearTimers(); process.exit(2); });
supervisor.on("exit", (code, signal) => {
  clearTimers();
  let ec;
  if (finalMsg) ec = finalMsg.code;
  else if (code != null) ec = code;
  else if (signal) ec = 128 + (SIG[signal] ?? 0);
  else ec = 1;
  if (finalMsg?.reason === "timeout") diag(`wall budget ${timeoutMs}ms exceeded; owned group terminated`);
  else if (finalMsg?.reason === "signal") diag("cancelled by signal; owned group terminated");
  else if (finalMsg?.reason === "parent-loss" || finalMsg?.reason === "owner-lost") diag("owner/parent lost; owned group terminated");
  process.exit(ec);
});
