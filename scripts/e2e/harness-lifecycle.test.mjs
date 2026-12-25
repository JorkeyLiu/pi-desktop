// Lifecycle contract for the real-host E2E harnesses, exercised against real
// Node subprocesses (no mocks of the thing under test).
//
// The two harnesses (`e2e-scoped-history-real-host.mjs`,
// `e2e-session-actions-latency.mjs`) delegate teardown to
// `harness-lifecycle.mjs`. The historical defects this pins: failure paths
// retained the owned temporary root forever, cleanup errors were swallowed
// (`.catch(() => undefined)`), and no harness answered SIGINT/SIGTERM.
//
// Run: `node --test scripts/e2e/harness-lifecycle.test.mjs`
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  HarnessLifecycle,
  exitCodeForSignal,
  keepFlagEnabled,
  noteCleanupOutcome,
  stopChildProcess,
} from "./harness-lifecycle.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "harness-lifecycle-test-"));
test.after(() => rmSync(scratch, { recursive: true, force: true }));

function waitFor(predicate, timeoutMs = 15_000) {
  return new Promise((resolveWait, rejectWait) => {
    const started = Date.now();
    const timer = setInterval(() => {
      let value;
      try {
        value = predicate();
      } catch {
        value = false;
      }
      if (value) {
        clearInterval(timer);
        resolveWait(value);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        rejectWait(new Error(`timed out waiting for predicate (${timeoutMs}ms)`));
      }
    }, 25);
  });
}

function runChild(scriptPath, env = {}) {
  const child = spawn(process.execPath, [scriptPath], {
    env: { ...process.env, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const exited = new Promise((resolveExit) => child.once("exit", (code, signal) => resolveExit({ code, signal })));
  return { child, exited, output: () => stdout + stderr };
}

/** Spawn a real long-lived child that records whether it is still alive. */
function spawnSleeper() {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  return child;
}

async function writeFixture(name, body) {
  const path = join(scratch, name);
  await writeFile(path, body);
  return path;
}

const FIXTURE_HEADER = `
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessLifecycle, keepFlagEnabled, noteCleanupOutcome, stopChildProcess } from ${JSON.stringify(join(here, "harness-lifecycle.mjs"))};
const owned = mkdtempSync(join(tmpdir(), "harness-lifecycle-child-"));
const lifecycle = new HarnessLifecycle({ ownedDir: owned, keep: keepFlagEnabled(process.env.KEEP_TMP), label: "fixture" });
lifecycle.installSignalHandlers();
writeFileSync(process.env.OWNED_PATH_FILE, owned);
const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.env.SLEEPER_PID_FILE, String(sleeper.pid));
lifecycle.addStep(async () => { await stopChildProcess(sleeper, { termTimeoutMs: 2000, killTimeoutMs: 2000 }); }, "sleeper");
`;

test("keep opt-in is explicit `=1` only", () => {
  assert.equal(keepFlagEnabled("1"), true);
  for (const value of [undefined, null, "", "0", "true", "yes", " 1"]) {
    assert.equal(keepFlagEnabled(value), false, `value ${JSON.stringify(value)} must not keep`);
  }
});

test("signal exit codes preserve termination semantics", () => {
  assert.equal(exitCodeForSignal("SIGINT"), 130);
  assert.equal(exitCodeForSignal("SIGTERM"), 143);
  assert.equal(exitCodeForSignal("SIGHUP"), 129);
  assert.equal(exitCodeForSignal("SIGWHATEVER"), 1);
});

test("stopChildProcess stops a live child by its own handle and is a no-op after exit", async () => {
  const child = spawnSleeper();
  const result = await stopChildProcess(child, { termTimeoutMs: 2_000, killTimeoutMs: 2_000 });
  assert.equal(result.exited, true);
  assert.equal(child.exitCode !== null || child.signalCode !== null, true, "child actually exited");
  // Second call on the already-exited child resolves immediately.
  assert.equal((await stopChildProcess(child)).exited, true);
  assert.equal((await stopChildProcess(null)).exited, true);
});

test("cleanup stops children before removing the owned directory (pass path)", async () => {
  const owned = mkdtempSync(join(tmpdir(), "harness-lifecycle-unit-"));
  const order = [];
  const child = spawnSleeper();
  const lifecycle = new HarnessLifecycle({ ownedDir: owned, label: "unit" });
  lifecycle.addStep(async () => {
    order.push("stop-step");
    await stopChildProcess(child, { termTimeoutMs: 2_000 });
    assert.equal(existsSync(owned), true, "directory still present while its steps run");
  }, "child");
  const outcome = await lifecycle.cleanup("test");
  // Cleanup is idempotent: the step must not run twice.
  const again = await lifecycle.cleanup("test-again");
  assert.equal(again, outcome);
  assert.deepEqual(order, ["stop-step"]);
  assert.equal(outcome.errors.length, 0);
  assert.equal(outcome.removed, true);
  assert.equal(existsSync(owned), false, "owned directory removed after steps passed");
  assert.equal(child.exitCode !== null || child.signalCode !== null, true, "child stopped before removal");
});

test("a failing stop step is collected, reported, and retains the directory", async () => {
  const owned = mkdtempSync(join(tmpdir(), "harness-lifecycle-unit-"));
  const lifecycle = new HarnessLifecycle({ ownedDir: owned, label: "unit" });
  lifecycle.addStep(async () => {
    throw new Error("stop exploded");
  }, "broken-step");
  const outcome = await lifecycle.cleanup("test");
  assert.equal(outcome.errors.length, 1);
  assert.equal(outcome.errors[0].stepLabel, "broken-step");
  assert.equal(outcome.removed, false);
  assert.equal(outcome.retainedPath, owned);
  assert.equal(existsSync(owned), true, "directory retained when a step failed");
  rmSync(owned, { recursive: true, force: true });
});

test("keep opt-in retains the directory and names it; steps still run", async () => {
  const owned = mkdtempSync(join(tmpdir(), "harness-lifecycle-unit-"));
  let ran = false;
  const lifecycle = new HarnessLifecycle({ ownedDir: owned, keep: true, label: "unit" });
  lifecycle.addStep(async () => {
    ran = true;
  }, "step");
  const outcome = await lifecycle.cleanup("test");
  assert.equal(ran, true);
  assert.equal(outcome.kept, true);
  assert.equal(outcome.removed, false);
  assert.equal(outcome.retainedPath, owned);
  assert.equal(existsSync(owned), true);
  rmSync(owned, { recursive: true, force: true });
});

test("noteCleanupOutcome fails a clean run but never masks a primary failure", async () => {
  const saved = process.exitCode;
  try {
    process.exitCode = undefined;
    assert.equal(noteCleanupOutcome({ errors: [{ stepLabel: "x", error: new Error("x") }], retainedPath: "/tmp/kept" }, { label: "unit" }), true);
    assert.equal(process.exitCode, 1, "clean run becomes exit 1 on cleanup error");
    process.exitCode = 7;
    noteCleanupOutcome({ errors: [{ stepLabel: "x", error: new Error("x") }], retainedPath: null }, { label: "unit" });
    assert.equal(process.exitCode, 7, "primary exit code stands");
    process.exitCode = undefined;
    assert.equal(noteCleanupOutcome({ errors: [], retainedPath: null }, { label: "unit" }), false);
    assert.equal(process.exitCode, undefined, "no errors leaves the exit code alone");
  } finally {
    process.exitCode = saved;
  }
});

test("subprocess success: children stopped, owned temp removed, exit 0", async () => {
  const fixture = await writeFixture(
    "fixture-pass.mjs",
    `${FIXTURE_HEADER}
writeFileSync(join(owned, "marker.txt"), "ran");
try {
  console.log("fixture pass");
} finally {
  noteCleanupOutcome(await lifecycle.cleanup("finally"), { label: "fixture" });
}
`,
  );
  const ownedFile = join(scratch, "pass-owned.txt");
  const pidFile = join(scratch, "pass-sleeper.pid");
  const run = runChild(fixture, { OWNED_PATH_FILE: ownedFile, SLEEPER_PID_FILE: pidFile, KEEP_TMP: "" });
  const { code } = await run.exited;
  assert.equal(code, 0, run.output());
  const owned = readFileSync(ownedFile, "utf8");
  assert.equal(existsSync(owned), false, "owned temp removed on pass");
  const sleeperPid = Number(readFileSync(pidFile, "utf8"));
  await waitFor(() => {
    try {
      process.kill(sleeperPid, 0);
      return false;
    } catch {
      return true;
    }
  });
});

test("subprocess throw: primary failure stands and owned temp is still removed", async () => {
  const fixture = await writeFixture(
    "fixture-throw.mjs",
    `${FIXTURE_HEADER}
try {
  throw new Error("primary boom");
} catch (error) {
  console.error("caught primary: " + error.message);
  process.exitCode = 1;
} finally {
  noteCleanupOutcome(await lifecycle.cleanup("finally"), { label: "fixture" });
}
`,
  );
  const ownedFile = join(scratch, "throw-owned.txt");
  const pidFile = join(scratch, "throw-sleeper.pid");
  const run = runChild(fixture, { OWNED_PATH_FILE: ownedFile, SLEEPER_PID_FILE: pidFile, KEEP_TMP: "" });
  const { code } = await run.exited;
  assert.equal(code, 1, run.output());
  assert.match(run.output(), /primary boom/);
  const owned = readFileSync(ownedFile, "utf8");
  assert.equal(existsSync(owned), false, "owned temp removed on failure too (no retained-on-fail)");
});

test("subprocess setup throw before the main body still cleans up", async () => {
  const fixture = await writeFixture(
    "fixture-setup-throw.mjs",
    `${FIXTURE_HEADER}
try {
  throw new Error("setup boom");
} catch (error) {
  noteCleanupOutcome(await lifecycle.cleanup("setup-failure"), { label: "fixture" });
  throw error;
}
`,
  );
  const ownedFile = join(scratch, "setup-owned.txt");
  const pidFile = join(scratch, "setup-sleeper.pid");
  const run = runChild(fixture, { OWNED_PATH_FILE: ownedFile, SLEEPER_PID_FILE: pidFile, KEEP_TMP: "" });
  const { code } = await run.exited;
  assert.equal(code, 1, run.output());
  assert.match(run.output(), /setup boom/);
  const owned = readFileSync(ownedFile, "utf8");
  assert.equal(existsSync(owned), false, "owned temp removed after setup failure");
});

test("subprocess SIGINT: cleanup runs, temp removed, exit 130", async () => {
  const fixture = await writeFixture(
    "fixture-wait.mjs",
    `${FIXTURE_HEADER}
await new Promise(() => {});
`,
  );
  const ownedFile = join(scratch, "signal-owned.txt");
  const pidFile = join(scratch, "signal-sleeper.pid");
  const run = runChild(fixture, { OWNED_PATH_FILE: ownedFile, SLEEPER_PID_FILE: pidFile, KEEP_TMP: "" });
  await waitFor(() => existsSync(pidFile) && existsSync(ownedFile));
  run.child.kill("SIGINT");
  const { code, signal } = await run.exited;
  assert.equal(signal, null, "process exits itself after cleanup, not by the signal");
  assert.equal(code, 130, run.output());
  const owned = readFileSync(ownedFile, "utf8");
  assert.equal(existsSync(owned), false, "owned temp removed after SIGINT cleanup");
  const sleeperPid = Number(readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(sleeperPid, 0), "sleeper child stopped on signal cleanup");
});

test("subprocess keep opt-in: temp retained with its path printed, children stopped", async () => {
  const fixture = await writeFixture(
    "fixture-keep.mjs",
    `${FIXTURE_HEADER}
try {
  console.log("fixture keep");
} finally {
  noteCleanupOutcome(await lifecycle.cleanup("finally"), { label: "fixture" });
}
`,
  );
  const ownedFile = join(scratch, "keep-owned.txt");
  const pidFile = join(scratch, "keep-sleeper.pid");
  const run = runChild(fixture, { OWNED_PATH_FILE: ownedFile, SLEEPER_PID_FILE: pidFile, KEEP_TMP: "1" });
  const { code } = await run.exited;
  assert.equal(code, 0, run.output());
  const owned = readFileSync(ownedFile, "utf8");
  assert.match(run.output(), new RegExp(`kept temporary directory.*${owned.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.equal(existsSync(owned), true, "owned temp retained under keep opt-in");
  const sleeperPid = Number(readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(sleeperPid, 0), "sleeper child stopped even when keeping");
  rmSync(owned, { recursive: true, force: true });
});

test("subprocess cleanup error: clean run exits 1, directory retained, error observable", async () => {
  const fixture = await writeFixture(
    "fixture-cleanup-error.mjs",
    `${FIXTURE_HEADER}
lifecycle.addStep(async () => { throw new Error("desktop stop exploded"); }, "desktop");
try {
  console.log("fixture body ok");
} finally {
  noteCleanupOutcome(await lifecycle.cleanup("finally"), { label: "fixture" });
}
`,
  );
  const ownedFile = join(scratch, "error-owned.txt");
  const pidFile = join(scratch, "error-sleeper.pid");
  const run = runChild(fixture, { OWNED_PATH_FILE: ownedFile, SLEEPER_PID_FILE: pidFile, KEEP_TMP: "" });
  const { code } = await run.exited;
  assert.equal(code, 1, run.output());
  assert.match(run.output(), /desktop stop exploded/);
  assert.match(run.output(), /cleanup reported 1 error/);
  const owned = readFileSync(ownedFile, "utf8");
  assert.equal(existsSync(owned), true, "owned temp retained when cleanup fails");
  assert.match(run.output(), new RegExp(owned.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  // The sleeper step (registered earlier, run later in LIFO after the broken
  // one) must still have run: one bad step does not skip the rest.
  const sleeperPid = Number(readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(sleeperPid, 0), "remaining steps still ran after a failure");
  rmSync(owned, { recursive: true, force: true });
});

test("launch gate closes synchronously once cleanup begins", async () => {
  const owned = mkdtempSync(join(tmpdir(), "harness-lifecycle-unit-"));
  const lifecycle = new HarnessLifecycle({ ownedDir: owned, label: "unit" });
  assert.equal(lifecycle.acceptingLaunches, true);
  lifecycle.assertCanLaunch("early launch"); // must not throw
  let releaseStep;
  lifecycle.addStep(() => new Promise((resolveStep) => (releaseStep = resolveStep)), "slow-step");
  const cleanupPromise = lifecycle.cleanup("test");
  // No await has run our continuation yet beyond cleanup() itself: the
  // gate must already be closed, synchronously.
  assert.equal(lifecycle.acceptingLaunches, false);
  assert.equal(lifecycle.cleanupStarted, true);
  assert.throws(() => lifecycle.assertCanLaunch("late relaunch"), /refusing to launch late relaunch.*cleanup has already begun/);
  releaseStep();
  const outcome = await cleanupPromise;
  assert.equal(outcome.errors.length, 0);
  assert.equal(existsSync(owned), false);
});

test("a step registered during cleanup still runs before removal", async () => {
  const owned = mkdtempSync(join(tmpdir(), "harness-lifecycle-unit-"));
  const lifecycle = new HarnessLifecycle({ ownedDir: owned, label: "unit" });
  let releaseStep;
  lifecycle.addStep(() => new Promise((resolveStep) => (releaseStep = resolveStep)), "slow-step");
  const cleanupPromise = lifecycle.cleanup("test");
  let lateRan = false;
  lifecycle.addStep(async () => {
    lateRan = true;
  }, "late-step");
  releaseStep();
  const outcome = await cleanupPromise;
  assert.equal(lateRan, true, "late-registered step was not skipped by a snapshot");
  assert.equal(outcome.removed, true);
  assert.equal(existsSync(owned), false);
});

test("trackHost: failed local stop stays registered and cleanup retries it", async () => {
  const owned = mkdtempSync(join(tmpdir(), "harness-lifecycle-unit-"));
  const lifecycle = new HarnessLifecycle({ ownedDir: owned, label: "unit" });
  let calls = 0;
  const stubbornOnce = {
    async stop() {
      calls += 1;
      if (calls === 1) throw new Error("host did not exit during cleanup");
    },
  };
  const tracked = lifecycle.trackHost(stubbornOnce, "stubborn-host");
  await assert.rejects(tracked.stop(), /did not exit/);
  assert.equal(tracked.isRegistered(), true, "failed stop keeps its registration (and reference)");
  const outcome = await lifecycle.cleanup("test");
  assert.equal(calls, 2, "lifecycle cleanup retried the stop");
  assert.equal(tracked.isRegistered(), false);
  assert.equal(outcome.errors.length, 0);
  assert.equal(outcome.removed, true);
});

test("trackHost: stop that always fails retains the directory and is reported", async () => {
  const owned = mkdtempSync(join(tmpdir(), "harness-lifecycle-unit-"));
  const lifecycle = new HarnessLifecycle({ ownedDir: owned, label: "unit" });
  const alwaysFails = {
    async stop() {
      throw new Error("still not exited");
    },
  };
  const tracked = lifecycle.trackHost(alwaysFails, "broken-host");
  await assert.rejects(tracked.stop(), /still not exited/);
  const outcome = await lifecycle.cleanup("test");
  assert.equal(outcome.errors.length, 1);
  assert.equal(outcome.errors[0].stepLabel, "broken-host");
  assert.equal(outcome.retainedPath, owned);
  assert.equal(existsSync(owned), true, "temp retained when the tracked stop never succeeds");
  rmSync(owned, { recursive: true, force: true });
});

test("stopChildProcess escalates SIGTERM to SIGKILL for a stubborn child", async () => {
  const readyFile = join(scratch, "stubborn-ready.txt");
  const stubborn = spawn(
    process.execPath,
    [
      "-e",
      `process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(readyFile)}, "ready"); setInterval(() => {}, 1000);`,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  await waitFor(() => existsSync(readyFile));
  const started = Date.now();
  const result = await stopChildProcess(stubborn, { termTimeoutMs: 400, killTimeoutMs: 3_000 });
  assert.equal(result.exited, true);
  assert.equal(result.forced, true, "SIGKILL escalation was needed and reported");
  assert.equal(stubborn.signalCode, "SIGKILL");
  assert.ok(Date.now() - started < 3_000, "escalation stayed inside the timeouts");
});

test("subprocess SIGTERM: cleanup runs, temp removed, exit 143", async () => {
  const fixture = await writeFixture(
    "fixture-wait-term.mjs",
    `${FIXTURE_HEADER}
await new Promise(() => {});
`,
  );
  const ownedFile = join(scratch, "sigterm-owned.txt");
  const pidFile = join(scratch, "sigterm-sleeper.pid");
  const run = runChild(fixture, { OWNED_PATH_FILE: ownedFile, SLEEPER_PID_FILE: pidFile, KEEP_TMP: "" });
  await waitFor(() => existsSync(pidFile) && existsSync(ownedFile));
  run.child.kill("SIGTERM");
  const { code, signal } = await run.exited;
  assert.equal(signal, null, "process exits itself after cleanup, not by the signal");
  assert.equal(code, 143, run.output());
  const owned = readFileSync(ownedFile, "utf8");
  assert.equal(existsSync(owned), false, "owned temp removed after SIGTERM cleanup");
  const sleeperPid = Number(readFileSync(pidFile, "utf8"));
  assert.throws(() => process.kill(sleeperPid, 0), "sleeper child stopped on SIGTERM cleanup");
});

test("subprocess late launch during signal cleanup is refused, never spawned", async () => {
  const fixture = await writeFixture(
    "fixture-late-launch.mjs",
    `${FIXTURE_HEADER}
lifecycle.addStep(async () => {
  await new Promise((resolveStep) => setTimeout(resolveStep, 1500));
}, "slow-step");
const attemptTimer = setInterval(() => {
  try {
    lifecycle.assertCanLaunch("late sleeper");
    writeFileSync(process.env.LAUNCHED_FILE, "launched");
    spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  } catch (error) {
    writeFileSync(process.env.BLOCKED_FILE, error.message);
  }
}, 100);
attemptTimer.unref();
await new Promise(() => {});
`,
  );
  const ownedFile = join(scratch, "late-owned.txt");
  const pidFile = join(scratch, "late-sleeper.pid");
  const launchedFile = join(scratch, "late-launched.txt");
  const blockedFile = join(scratch, "late-blocked.txt");
  const run = runChild(fixture, {
    OWNED_PATH_FILE: ownedFile,
    SLEEPER_PID_FILE: pidFile,
    KEEP_TMP: "",
    LAUNCHED_FILE: launchedFile,
    BLOCKED_FILE: blockedFile,
  });
  await waitFor(() => existsSync(pidFile) && existsSync(ownedFile));
  run.child.kill("SIGTERM");
  const { code, signal } = await run.exited;
  assert.equal(signal, null);
  assert.equal(code, 143, run.output());
  assert.equal(existsSync(launchedFile), false, "no late child was launched during cleanup");
  assert.match(readFileSync(blockedFile, "utf8"), /refusing to launch late sleeper/);
  const owned = readFileSync(ownedFile, "utf8");
  assert.equal(existsSync(owned), false, "owned temp still removed after the refused launch");
});
