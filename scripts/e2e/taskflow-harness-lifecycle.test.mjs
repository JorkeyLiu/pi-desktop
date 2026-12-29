// Focused regression tests for harness-lifecycle blind spots:
// process death during the CDP wait, same-profile relaunch verification,
// stubborn-child stop failure, and quiet host handshake stage identification.
// Outer boundaries only are faked (spawned child, CDP fetch, host binary);
// the real createDesktopDriver / Host code paths run above them.
// Run: `node --test scripts/e2e/taskflow-harness-lifecycle.test.mjs`
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { Host, HOST_HANDSHAKE_TIMEOUT_MS } from "./host.mjs";
import {
  createDesktopDriver,
  createTaskflowWorkspace,
  DESKTOP_CDP_TIMEOUT_MS,
  DESKTOP_STOP_TIMEOUTS,
  DESKTOP_SHELL_TIMEOUT_MS,
  seedSession,
  withSeedStage,
} from "./taskflow-harness.mjs";

const SECRET = "SECRET-ARG-MARKER";

class FakeChild extends EventEmitter {
  constructor(pid) {
    super();
    this.stdout = new EventEmitter();
    this.stderr = new EventEmitter();
    this.pid = pid;
    this.exitCode = null;
    this.signalCode = null;
    this.kills = [];
    this.exitOnKill = false;
  }

  kill(signal = "SIGTERM") {
    this.kills.push(signal);
    if (this.exitOnKill) {
      queueMicrotask(() => this.emitExit(null, signal));
    }
    return true;
  }

  emitExit(code, signal) {
    if (this.exitCode !== null || this.signalCode !== null) return;
    this.exitCode = code;
    this.signalCode = signal;
    this.emit("exit", code, signal);
  }

  emitSpawnError(code) {
    const error = new Error(`spawn /fake/electron ${SECRET}`);
    error.code = code;
    this.emit("error", error);
  }
}

// Standard-API fake WebSocket (addEventListener/removeEventListener/send/
// onmessage/close) standing in for the built-in global WebSocket at the
// CDP boundary. Runtime.evaluate answers false (shell never ready) unless
// overridden per test through `FakeWebSocket.evaluateValue`.
class FakeWebSocket {
  static evaluateValue = false;

  constructor() {
    this.listeners = new Map();
    this.closed = false;
    queueMicrotask(() => this.emit("open", {}));
  }

  addEventListener(type, listener) {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }

  removeEventListener(type, listener) {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type, event) {
    for (const listener of [...(this.listeners.get(type) ?? [])]) listener(event);
  }

  send(data) {
    const message = JSON.parse(data);
    const result =
      message.method === "Runtime.evaluate"
        ? { result: { value: FakeWebSocket.evaluateValue } }
        : {};
    queueMicrotask(() =>
      this.onmessage?.({ data: JSON.stringify({ id: message.id, result }) }),
    );
  }

  close() {
    this.closed = true;
    this.emit("close", {});
  }
}

function fakeDriver({ spawnImpl, fetchImpl, stopTimeouts }) {
  const paths = createTaskflowWorkspace("taskflow-lifecycle", false);
  return {
    paths,
    driverPromise: createDesktopDriver({
      tree: { electronBinary: "fake-electron", hostBinary: "fake-host", appDir: paths.projectDir },
      paths,
      spawnImpl,
      fetchImpl,
      stopTimeouts,
    }),
  };
}

const delay = (ms) => new Promise((resolveWait) => setTimeout(resolveWait, ms));

test("preserved production timeout lengths are unchanged", () => {
  assert.equal(DESKTOP_CDP_TIMEOUT_MS, 120_000);
  assert.deepEqual({ ...DESKTOP_STOP_TIMEOUTS }, { termTimeoutMs: 8_000, killTimeoutMs: 3_000 });
  assert.equal(DESKTOP_SHELL_TIMEOUT_MS, 120_000);
  assert.equal(HOST_HANDSHAKE_TIMEOUT_MS, 45_000);
});

test("CDP wait fails promptly with exit diagnostic when the desktop process dies", async () => {
  const fake = new FakeChild(424_242);
  let fetchCalls = 0;
  const { driverPromise, paths } = fakeDriver({
    spawnImpl: () => {
      setTimeout(() => fake.emitExit(3, null), 40);
      return fake;
    },
    fetchImpl: async () => {
      fetchCalls += 1;
      throw new Error("ECONNREFUSED");
    },
  });
  try {
    const driver = await driverPromise;
    const started = Date.now();
    const error = await driver.launch().then(
      () => null,
      (caught) => caught,
    );
    const elapsed = Date.now() - started;
    assert.ok(error instanceof Error, "launch must reject when the process dies before CDP");
    assert.match(error.message, /CDP/);
    assert.match(error.message, /exited code=3/);
    assert.ok(elapsed < 5_000, `death must fail promptly, not burn the 120s CDP deadline (took ${elapsed}ms)`);
    // No leaked polling or tracker listeners after the failed launch.
    const callsAtFailure = fetchCalls;
    await delay(150);
    assert.equal(fetchCalls, callsAtFailure, "CDP polling stopped after the death failure");
    assert.equal(fake.listenerCount("exit"), 0, "child exit listener cleaned up");
    assert.equal(fake.listenerCount("error"), 0, "child error listener cleaned up");
    assert.equal(fake.listenerCount("close"), 0, "child close listener cleaned up");
    // stop() after a dead launch is a verified no-op success.
    await driver.stop();
  } finally {
    rmSync(paths.tempRoot, { recursive: true, force: true });
  }
});

test("CDP wait fails promptly on spawn error without printing the spawn message", async () => {
  const fake = new FakeChild(424_243);
  const { driverPromise, paths } = fakeDriver({
    spawnImpl: () => {
      setTimeout(() => fake.emitSpawnError("ENOENT"), 40);
      return fake;
    },
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  try {
    const driver = await driverPromise;
    const started = Date.now();
    const error = await driver.launch().then(
      () => null,
      (caught) => caught,
    );
    assert.ok(Date.now() - started < 5_000, "spawn error must fail promptly");
    assert.match(error.message, /spawn failed code=ENOENT/);
    assert.ok(!error.message.includes(SECRET), "diagnostic must not carry arbitrary spawn message text");
  } finally {
    rmSync(paths.tempRoot, { recursive: true, force: true });
  }
});

test("same-profile relaunch refuses while the prior child lives and proceeds after its exit", async () => {
  const children = [];
  let first;
  const { driverPromise, paths } = fakeDriver({
    spawnImpl: () => {
      const child = new FakeChild(424_300 + children.length);
      children.push(child);
      if (children.length === 1) {
        first = child;
      } else {
        setTimeout(() => child.emitExit(0, null), 40);
      }
      return child;
    },
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  try {
    const driver = await driverPromise;
    const firstLaunch = driver.launch().catch((error) => error);
    await delay(80);
    // Second launch while the first child is still alive: refused before spawn.
    const refused = await driver.launch().then(
      () => null,
      (caught) => caught,
    );
    assert.match(refused.message, /refusing to relaunch.*has not exited/);
    assert.equal(children.length, 1, "refused relaunch must not spawn a second process on the profile");
    // Prior child exits: the first launch fails promptly, relaunch is now allowed.
    first.emitExit(0, null);
    const firstError = await firstLaunch;
    assert.match(firstError.message, /exited code=0/);
    const secondError = await driver.launch().then(
      () => null,
      (caught) => caught,
    );
    assert.equal(children.length, 2, "relaunch after verified exit spawns exactly one new process");
    assert.match(secondError.message, /exited code=0/, "second launch reached the CDP wait (not the relaunch guard)");
  } finally {
    rmSync(paths.tempRoot, { recursive: true, force: true });
  }
});

test("stop() throws when the child ignores SIGTERM+SIGKILL, retains the handle, and a retry succeeds", async () => {
  const fake = new FakeChild(424_400);
  const { driverPromise, paths } = fakeDriver({
    spawnImpl: () => fake,
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
    stopTimeouts: { termTimeoutMs: 120, killTimeoutMs: 120 },
  });
  try {
    const driver = await driverPromise;
    const launchSettled = driver.launch().catch((error) => error);
    await delay(80);
    await assert.rejects(driver.stop(), /did not exit during stop/);
    assert.deepEqual(fake.kills, ["SIGTERM", "SIGKILL"], "stop escalates with the preserved signal sequence");
    // Handle retained: relaunch is still refused (second spawn would share the profile).
    const refused = await driver.launch().then(
      () => null,
      (caught) => caught,
    );
    assert.match(refused.message, /refusing to relaunch.*has not exited/);
    // Child finally exits: retry stop succeeds and clears the handle.
    fake.emitExit(null, "SIGKILL");
    await driver.stop();
    const launchError = await launchSettled;
    assert.match(launchError.message, /exited/);
  } finally {
    rmSync(paths.tempRoot, { recursive: true, force: true });
  }
});

test("withSeedStage tags the allowlisted stage and carries no parameters", () => {
  const cause = new Error("timeout app.handshake after 45000ms");
  const wrapped = withSeedStage(cause, "host-start");
  assert.equal(wrapped.seedStage, "host-start");
  assert.match(wrapped.message, /seed stage "host-start" failed: timeout app\.handshake/);
  assert.equal(wrapped.cause, cause);
  assert.ok(!wrapped.message.includes("providers.create"), "only the failing stage is named");
});

// --- Quiet host handshake: silent fake host binary (real Host code path) ---
// Portable fixture: the script is run as `node <script>` via the Host
// `args` option (binary = process.execPath), so no shebang or executable
// bit is needed and the fixture works on Windows too.
function silentHostFixture(root) {
  const pidPath = join(root, "data", "host.pid");
  const script = join(root, "fake-silent-host.mjs");
  const body = [
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'writeFileSync(join(process.env.PI_DESKTOP_DATA_DIR, "host.pid"), String(process.pid));',
    `process.stderr.write(${JSON.stringify(SECRET + "\\n")});`,
    "process.stdin.resume();",
    "setInterval(() => {}, 1000);",
    "",
  ].join("\n");
  writeFileSync(script, body);
  return { script, pidPath };
}

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function readPidWhenWritten(pidPath, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return Number(readFileSync(pidPath, "utf8").trim());
    } catch {
      await delay(50);
    }
  }
  throw new Error(`fake host pid file never appeared: ${pidPath}`);
}

test("quiet host handshake timeout names the handshake stage and never prints stderr", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-handshake-timeout-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const { script, pidPath } = silentHostFixture(root);
  let pid = null;
  try {
    const host = new Host(process.execPath, dataDir, { quiet: true, handshakeTimeoutMs: 300, args: [script] });
    const started = Date.now();
    const error = await host.start().then(
      () => null,
      (caught) => caught,
    );
    assert.ok(Date.now() - started < 5_000, "handshake timeout must respect the injected bound");
    assert.match(error.message, /host handshake timed out after 300ms/);
    assert.match(error.message, /stage=handshake/);
    assert.equal(error.stage, "handshake");
    assert.ok(!error.message.includes(SECRET), "quiet handshake failure must not print arbitrary host stderr");
    pid = await readPidWhenWritten(pidPath);
    await host.stop();
    assert.equal(pidAlive(pid), false, "silent host stopped in cleanup");
  } finally {
    if (pid !== null && pidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch { /* already gone */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("seedSession identifies the host-start seeding stage on a quiet handshake timeout", async () => {
  const root = mkdtempSync(join(tmpdir(), "seed-handshake-stage-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const { script, pidPath } = silentHostFixture(root);
  let pid = null;
  try {
    const error = await seedSession({
      hostBinary: process.execPath,
      dataDir,
      projectDir: dataDir,
      modelBaseUrl: "http://127.0.0.1:1/v1",
      title: "handshake stage fixture",
      rows: [],
      hostOptions: { handshakeTimeoutMs: 300, args: [script] },
    }).then(
      () => null,
      (caught) => caught,
    );
    assert.match(error.message, /seed stage "host-start" failed/);
    assert.match(error.message, /host handshake timed out after 300ms/);
    assert.equal(error.seedStage, "host-start");
    assert.ok(!error.message.includes(SECRET), "seed failure must not print arbitrary host stderr");
    pid = await readPidWhenWritten(pidPath);
    const deadline = Date.now() + 5_000;
    while (pidAlive(pid) && Date.now() < deadline) await delay(50);
    assert.equal(pidAlive(pid), false, "seed host stopped after the failed handshake (finally)");
  } finally {
    if (pid !== null && pidAlive(pid)) {
      try {
        process.kill(pid, "SIGKILL");
      } catch { /* already gone */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("host spawn failure is prompt and names only the spawn error code", async () => {
  const root = mkdtempSync(join(tmpdir(), "host-spawn-failure-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  try {
    const host = new Host(join(root, "no-such-host-binary"), dataDir, { quiet: true, handshakeTimeoutMs: 5_000 });
    const started = Date.now();
    const error = await host.start().then(
      () => null,
      (caught) => caught,
    );
    assert.ok(Date.now() - started < 5_000, "spawn failure must not wait out the handshake timeout");
    assert.match(error.message, /host spawn failed code=ENOENT/);
    assert.match(error.message, /stage=spawn/);
    assert.ok(!error.message.includes("no-such-host-binary"), "diagnostic carries the code, not the spawn message");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("seedSession on a missing host binary surfaces the spawn failure promptly (finally stop settles on close)", async () => {
  const root = mkdtempSync(join(tmpdir(), "seed-spawn-failure-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const missing = join(root, "missing-host-binary");
  try {
    const started = Date.now();
    const error = await seedSession({
      hostBinary: missing,
      dataDir,
      projectDir: dataDir,
      modelBaseUrl: "http://127.0.0.1:1/v1",
      title: "spawn failure fixture",
      rows: [],
    }).then(
      () => null,
      (caught) => caught,
    );
    const elapsed = Date.now() - started;
    assert.ok(error instanceof Error, "seedSession must reject when the host binary is missing");
    assert.ok(elapsed < 3_000, `failed spawn must settle cleanup promptly, not burn 3s+3s stop waits (took ${elapsed}ms)`);
    assert.match(error.message, /seed stage "host-start" failed: host spawn failed code=ENOENT stage=spawn/);
    assert.equal(error.seedStage, "host-start");
    assert.equal(error.code, "HOST_SPAWN_FAILED");
    assert.ok(!error.message.includes("missing-host-binary"), "diagnostic carries the code, not the spawn message/path");
    assert.ok(!error.message.includes("did not exit"), "spawn failure must not be masked by the generic cleanup error");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an in-flight CDP connect observes its captured launch tracker, not a future relaunch", async () => {
  const children = [];
  const { driverPromise, paths } = fakeDriver({
    spawnImpl: () => {
      const child = new FakeChild(424_500 + children.length);
      children.push(child);
      return child;
    },
    fetchImpl: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  try {
    const driver = await driverPromise;
    const firstLaunch = driver.launch().catch((error) => error);
    await delay(80);
    children[0].emitExit(3, null);
    // Relaunch synchronously spawns a second, still-alive child and
    // replaces the shared tracker before the first launch polls again.
    const secondLaunch = driver.launch().catch((error) => error);
    assert.equal(children.length, 2, "relaunch after verified exit spawned the second child");
    const firstSettled = await Promise.race([
      firstLaunch,
      delay(2_000).then(() => "STILL-PENDING"),
    ]);
    assert.ok(firstSettled instanceof Error, "first launch must settle promptly on its own child's death, not poll the relaunch");
    assert.match(firstSettled.message, /exited code=3/, "first launch reports the first child's diagnostic");
    children[1].emitExit(4, null);
    const secondError = await secondLaunch;
    assert.match(secondError.message, /exited code=4/);
    await driver.stop();
  } finally {
    for (const child of children) child.emitExit(9, null);
    rmSync(paths.tempRoot, { recursive: true, force: true });
  }
});

test("shell wait fails promptly when the desktop process dies after CDP connect", async () => {
  const fake = new FakeChild(424_600);
  const realWebSocket = globalThis.WebSocket;
  globalThis.WebSocket = FakeWebSocket;
  const { driverPromise, paths } = fakeDriver({
    spawnImpl: () => {
      setTimeout(() => fake.emitExit(5, null), 150);
      return fake;
    },
    fetchImpl: async () => ({
      json: async () => [
        { type: "page", url: "file:///app/index.html", webSocketDebuggerUrl: "ws://127.0.0.1/fake" },
      ],
    }),
  });
  try {
    const driver = await driverPromise;
    const started = Date.now();
    const error = await driver.launch().then(
      () => null,
      (caught) => caught,
    );
    assert.ok(Date.now() - started < 5_000, "shell death must fail promptly, not burn the 120s shell deadline");
    assert.match(error.message, /desktop shell wait: .*exited code=5/);
    await driver.stop();
  } finally {
    globalThis.WebSocket = realWebSocket;
    rmSync(paths.tempRoot, { recursive: true, force: true });
  }
});
