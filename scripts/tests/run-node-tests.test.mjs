// Real-process regression tests for scripts/run-node-tests.mjs (the bounded
// Node test process owner) and its independent supervisor. Fixtures are
// generated per-scenario in a temp dir; readiness is synchronized through
// pidfiles/heartbeats and disappearance through polling deadlines (outer
// wall safety only) -- never through fixed sleeps before an action.
// Portable forwarding/config tests run on every platform (POSIX supervisor
// path here; the win32 direct pass-through on Windows). POSIX-only
// lifecycle scenarios (ps/signal process-group lease) skip on win32, and
// the source-invariant tests below run everywhere.
import { spawn, execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const OWNER = join(ROOT, "scripts", "run-node-tests.mjs");
const SUPERVISOR = join(ROOT, "scripts", "run-node-tests-supervisor.mjs");
const POSIX = process.platform !== "win32";
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}
function pidState(pid) {
  try {
    const out = execFileSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8", timeout: 3_000 });
    return out.trim() || null;
  } catch { return null; }
}
async function waitFor(label, fn, timeoutMs = 12_000) {
  const until = Date.now() + timeoutMs;
  let last;
  while (Date.now() < until) {
    try { last = fn(); if (last) return last; } catch {}
    await delay(40);
  }
  throw new Error(`timed out waiting for ${label}`);
}
async function waitGone(pids, label = "all recorded pids gone") {
  const wanted = [...new Set(pids.filter(Boolean))];
  await waitFor(label, () => wanted.every((p) => !alive(p)));
  return wanted;
}
function cleanupExact(pids) {
  for (const pid of new Set(pids.filter(Boolean))) {
    if (alive(pid)) { try { process.kill(pid, "SIGKILL"); } catch {} }
  }
}
function childPids(ppid) {
  try {
    return execFileSync("ps", ["-axo", "pid=,ppid="], { encoding: "utf8", timeout: 3_000 })
      .split("\n").map((l) => l.trim().split(/\s+/).map(Number))
      .filter(([pid, pp]) => pp === ppid && Number.isFinite(pid)).map(([pid]) => pid);
  } catch { return []; }
}
async function waitSupervisorPid(ownerPid) {
  return waitFor("supervisor child of owner", () => childPids(ownerPid)[0] || null, 8_000);
}
function spawnCaptured(argv, envExtra = {}) {
  const env = { ...process.env, ...envExtra };
  if (!("NODE_TEST_CONTEXT" in envExtra)) delete env.NODE_TEST_CONTEXT; // explicit envExtra wins (context-stripping test)
  const child = spawn(argv[0], argv.slice(1), { stdio: ["ignore", "pipe", "pipe"], env });
  let out = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { out += d; });
  const exitPromise = new Promise((r) => child.once("exit", (code, signal) => r({ code, signal })));
  return { child, exitPromise, output: () => out };
}
const spawnOwner = (args, env) => spawnCaptured([process.execPath, OWNER, ...args], env);
async function awaitExit(exitPromise, timeoutMs = 15_000) {
  return Promise.race([exitPromise, delay(timeoutMs).then(() => { throw new Error("process did not exit within outer safety bound"); })]);
}

const HANGING = [
  'import { spawn } from "node:child_process";',
  'import { appendFileSync, writeFileSync } from "node:fs";',
  'import test from "node:test";',
  'if (process.env.FIXTURE_IGNORE_TERM === "1") process.on("SIGTERM", () => {});',
  'const gcCode = "process.on(\'SIGTERM\',()=>{});const fs=require(\'fs\');setInterval(()=>{try{fs.appendFileSync(process.env.FIXTURE_HEARTBEAT,\'gc \'+process.pid+\' \'+Date.now()+\' \')}catch{}},200);";',
  'const gc = spawn(process.execPath, ["-e", gcCode], { stdio: "ignore" });',
  'const beat = () => { if (process.env.FIXTURE_HEARTBEAT) appendFileSync(process.env.FIXTURE_HEARTBEAT, process.pid + " " + Date.now() + "\\n"); };',
  "beat(); setInterval(beat, 200);",
  "setTimeout(() => process.exit(42), 30000);",
  'if (process.env.FIXTURE_PIDFILE) writeFileSync(process.env.FIXTURE_PIDFILE, JSON.stringify({ pid: process.pid, ppid: process.ppid, grandchildPid: gc.pid }));',
  'test("hanging fixture", async () => { await new Promise(() => {}); });',
].join("\n") + "\n";
// Runner-exits fixture: the test child spawns a long-lived same-group
// grandchild, waits (pidfile-synchronized, no fixed sleep) until the
// grandchild signals readiness, records exact pids, then ends so its test
// child and the runner exit promptly leaving the grandchild behind.
const FASTEXIT = [
  'import { spawn } from "node:child_process";',
  'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
  'import test from "node:test";',
  'const gcCode = "const fs=require(\'fs\');fs.writeFileSync(process.env.FIXTURE_READY,JSON.stringify({pid:process.pid,ppid:process.ppid}));setInterval(()=>{try{fs.appendFileSync(process.env.FIXTURE_HEARTBEAT,\'gc \'+process.pid+\' \'+Date.now()+\' \')}catch{}},200);";',
  'test("runner exits leaving long-lived child", async () => {',
  '  const gc = spawn(process.execPath, ["-e", gcCode], { stdio: "ignore" });',
  '  gc.unref(); // let this test child (and then the runner) exit promptly despite the live grandchild',
  '  const deadline = Date.now() + 10000;',
  '  while (Date.now() < deadline && !existsSync(process.env.FIXTURE_READY)) await new Promise((r) => setTimeout(r, 10));',
  '  if (!existsSync(process.env.FIXTURE_READY)) throw new Error("grandchild never signalled readiness");',
  '  const ready = JSON.parse(readFileSync(process.env.FIXTURE_READY, "utf8"));',
  '  if (ready.pid !== gc.pid) throw new Error("grandchild readiness pid mismatch");',
  '  writeFileSync(process.env.FIXTURE_PIDFILE, JSON.stringify({ pid: process.pid, ppid: process.ppid, grandchildPid: gc.pid }));',
  '});',
].join("\n") + "\n";

function makeDir() { return mkdtempSync(join(tmpdir(), "run-node-tests-")); }
function hangingEnv(dir, extra = {}) {
  return {
    FIXTURE_PIDFILE: join(dir, "fixture.pid.json"),
    FIXTURE_HEARTBEAT: join(dir, "heartbeat.log"),
    ...extra,
  };
}
async function waitFixture(dir) {
  return waitFor("fixture pidfile", () => {
    const p = join(dir, "fixture.pid.json");
    return existsSync(p) ? JSON.parse(readFileSync(p, "utf8")) : null;
  });
}
async function waitHeartbeat(dir, n = 2) {
  await waitFor(`${n} heartbeats`, () => {
    const p = join(dir, "heartbeat.log");
    return existsSync(p) && readFileSync(p, "utf8").trim().split("\n").filter(Boolean).length >= n;
  });
}

test("normal success forwards args (name pattern), stdout/stderr, exit 0", { timeout: 30_000 }, async () => {
  const dir = makeDir();
  try {
    const file = join(dir, "ok.test.mjs");
    writeFileSync(file, [
      'import assert from "node:assert/strict"; import test from "node:test";',
      'console.log("MARKER-STDOUT"); console.error("MARKER-STDERR");',
      'test("wanted-marker passes", () => assert.equal(1, 1));',
      'test("excluded test fails", () => assert.fail("must be filtered out"));',
    ].join("\n"));
    const run = spawnOwner(["--timeout-ms=10000", "--test", "--test-concurrency=1", "--test-name-pattern=wanted-marker", file]);
    const { code } = await awaitExit(run.exitPromise);
    assert.equal(code, 0);
    assert.match(run.output(), /MARKER-STDOUT/);
    assert.match(run.output(), /MARKER-STDERR/);
    assert.match(run.output(), /wanted-marker passes/);
    assert.doesNotMatch(run.output(), /excluded test fails/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("normal failure preserves exit code and failure output", { timeout: 30_000 }, async () => {
  const dir = makeDir();
  try {
    const file = join(dir, "fail.test.mjs");
    writeFileSync(file, [
      'import assert from "node:assert/strict"; import test from "node:test";',
      'console.error("MARKER-STDERR");',
      'test("failing marker test", () => assert.fail("MARKER-FAILURE"));',
    ].join("\n"));
    const run = spawnOwner(["--timeout-ms=10000", "--test", file]);
    const { code } = await awaitExit(run.exitPromise);
    assert.equal(code, 1);
    assert.match(run.output(), /MARKER-STDERR/);
    assert.match(run.output(), /MARKER-FAILURE/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("arbitrary child exit code forwards unchanged (42)", { timeout: 30_000 }, async () => {
  const dir = makeDir();
  try {
    const file = join(dir, "exit42.mjs");
    writeFileSync(file, 'console.log("MARKER-EXIT42"); console.error("MARKER-STDERR"); process.exit(42);\n');
    const run = spawnOwner(["--timeout-ms=10000", file]);
    const { code } = await awaitExit(run.exitPromise);
    assert.equal(code, 42);
    assert.match(run.output(), /MARKER-EXIT42/);
    assert.match(run.output(), /MARKER-STDERR/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("NODE_TEST_CONTEXT is stripped before runner launch", { timeout: 30_000 }, async () => {
  const dir = makeDir();
  try {
    const file = join(dir, "ctx.mjs");
    writeFileSync(file, 'console.log("CTX=" + (process.env.NODE_TEST_CONTEXT ?? "<unset>"));\n');
    const run = spawnOwner(["--timeout-ms=10000", file], { NODE_TEST_CONTEXT: "outer-marker" });
    const { code } = await awaitExit(run.exitPromise);
    assert.equal(code, 0);
    assert.match(run.output(), /CTX=<unset>/);
    assert.doesNotMatch(run.output(), /outer-marker/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("invalid timeout fails before launch (exit 2, fixture never runs)", { timeout: 30_000 }, async () => {
  const dir = makeDir();
  try {
    const file = join(dir, "hanging.test.mjs");
    writeFileSync(file, HANGING);
    const run = spawnOwner(["--timeout-ms=abc", "--test", file], hangingEnv(dir));
    const { code } = await awaitExit(run.exitPromise);
    assert.equal(code, 2);
    assert.equal(existsSync(join(dir, "fixture.pid.json")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("invalid present env fails before launch (exit 2, fixture never runs)", { timeout: 30_000 }, async () => {
  const dir = makeDir();
  try {
    const file = join(dir, "hanging.test.mjs");
    writeFileSync(file, HANGING);
    for (const envExtra of [
      { PI_NODE_TEST_TIMEOUT_MS: "abc" },
      { PI_NODE_TEST_TIMEOUT_MS: "" },
      { PI_NODE_TEST_TIMEOUT_MS: "0" },
      { PI_NODE_TEST_KILL_AFTER_MS: "xyz" },
      { PI_NODE_TEST_KILL_AFTER_MS: "-1" },
    ]) {
      const run = spawnOwner(["--test", file], hangingEnv(dir, envExtra));
      const { code } = await awaitExit(run.exitPromise);
      assert.equal(code, 2, `env ${JSON.stringify(envExtra)} must exit 2`);
      assert.equal(existsSync(join(dir, "fixture.pid.json")), false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("timer overflow values fail before launch (exit 2, fixture never runs)", { timeout: 30_000 }, async () => {
  const dir = makeDir();
  try {
    const file = join(dir, "hanging.test.mjs");
    writeFileSync(file, HANGING);
    for (const args of [
      ["--timeout-ms=2147483648", "--test", file],
      ["--timeout-ms=2000000000", "--kill-after-ms=200000000", "--test", file],
      ["--kill-after-ms=2147483648", "--test", file],
    ]) {
      const run = spawnOwner(args, hangingEnv(dir));
      const { code } = await awaitExit(run.exitPromise);
      assert.equal(code, 2, `args ${args.join(" ")} must exit 2`);
      assert.equal(existsSync(join(dir, "fixture.pid.json")), false);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

async function hangingScenario(action, ownerArgs, envExtra = {}) {
  const dir = makeDir();
  const file = join(dir, "hanging.test.mjs");
  writeFileSync(file, HANGING);
  const run = spawnOwner([...ownerArgs, "--test", "--test-concurrency=1", file], hangingEnv(dir, envExtra));
  const recorded = [run.child.pid];
  try {
    const fixture = await waitFixture(dir);
    await waitHeartbeat(dir);
    const supervisorPid = await waitSupervisorPid(run.child.pid);
    assert.ok(supervisorPid, "supervisor pid recorded");
    assert.equal(alive(fixture.pid), true, "fixture test child alive before action");
    assert.equal(alive(fixture.grandchildPid), true, "fixture grandchild alive before action");
    recorded.push(supervisorPid, fixture.pid, fixture.grandchildPid, fixture.ppid);
    const result = await action({ run, fixture, supervisorPid, dir, recorded });
    return { ...result, recorded, run, fixture, supervisorPid, dir };
  } catch (e) {
    cleanupExact(recorded);
    throw e;
  }
}

test("runner SIGKILL: supervisor reaps leased group, owner exits 137, no leaks", { timeout: 30_000, skip: !POSIX }, async () => {
  const s = await hangingScenario(({ run, fixture }) => {
    process.kill(fixture.ppid, "SIGKILL"); // runner only
    return awaitExit(run.exitPromise);
  }, ["--timeout-ms=20000", "--kill-after-ms=400"]);
  try {
    assert.equal(s.code, 137);
    const gone = await waitGone(s.recorded, "runner, test child, grandchild and supervisor gone");
    assert.deepEqual(gone.filter(alive), []);
  } finally { cleanupExact(s.recorded); rmSync(s.dir, { recursive: true, force: true }); }
});

test("owner SIGKILL: IPC loss makes supervisor reap group; supervisor does not leak", { timeout: 30_000, skip: !POSIX }, async () => {
  const s = await hangingScenario(({ run }) => {
    process.kill(run.child.pid, "SIGKILL");
    return awaitExit(run.exitPromise);
  }, ["--timeout-ms=20000", "--kill-after-ms=400"]);
  try {
    assert.equal(s.signal, "SIGKILL");
    assert.ok(s.supervisorPid, "supervisor pid was recorded before owner SIGKILL");
    await waitGone(s.recorded, "test child, grandchild and supervisor gone after owner SIGKILL");
  } finally { cleanupExact(s.recorded); rmSync(s.dir, { recursive: true, force: true }); }
});

test("signal cancel (SIGTERM to owner): exit 143, group and supervisor gone", { timeout: 30_000, skip: !POSIX }, async () => {
  const s = await hangingScenario(({ run }) => {
    process.kill(run.child.pid, "SIGTERM");
    return awaitExit(run.exitPromise);
  }, ["--timeout-ms=20000", "--kill-after-ms=400"]);
  try {
    assert.equal(s.code, 143);
    await waitGone(s.recorded, "group and supervisor gone after SIGTERM cancel");
  } finally { cleanupExact(s.recorded); rmSync(s.dir, { recursive: true, force: true }); }
});

test("wall timeout of TERM-ignoring worker incl. descendants: exit 124, force kill, no leaks", { timeout: 30_000, skip: !POSIX }, async () => {
  const s = await hangingScenario(({ run }) => awaitExit(run.exitPromise),
    ["--timeout-ms=1500", "--kill-after-ms=400"], { FIXTURE_IGNORE_TERM: "1" });
  try {
    assert.equal(s.code, 124);
    await waitGone(s.recorded, "TERM-ignoring test child, grandchild and supervisor gone after wall timeout");
  } finally { cleanupExact(s.recorded); rmSync(s.dir, { recursive: true, force: true }); }
});

test("owner SIGSTOP: supervisor wall budget still fires and reaps group", { timeout: 30_000, skip: !POSIX }, async () => {
  const dir = makeDir();
  const file = join(dir, "hanging.test.mjs");
  writeFileSync(file, HANGING);
  const run = spawnOwner(["--timeout-ms=1500", "--kill-after-ms=400", "--test", "--test-concurrency=1", file], hangingEnv(dir));
  const recorded = [run.child.pid];
  try {
    const fixture = await waitFixture(dir);
    await waitHeartbeat(dir);
    const supervisorPid = await waitSupervisorPid(run.child.pid);
    assert.ok(supervisorPid, "supervisor pid recorded");
    assert.equal(alive(fixture.pid), true, "fixture test child alive before action");
    assert.equal(alive(fixture.grandchildPid), true, "fixture grandchild alive before action");
    recorded.push(supervisorPid, fixture.pid, fixture.grandchildPid, fixture.ppid);
    process.kill(run.child.pid, "SIGSTOP");
    await waitGone([fixture.pid, fixture.grandchildPid],
      "supervisor budget fired while owner SIGSTOPed");
    // The exited supervisor is a zombie child of the stopped owner until
    // the owner is reaped; zombie-or-absent proves it is not still running.
    await waitFor("supervisor exited (zombie or absent) while owner stopped",
      () => { const s = pidState(supervisorPid); return s === null || s.includes("Z"); });
    assert.equal(alive(run.child.pid), true, "owner still stopped/alive when supervisor finished");
    process.kill(run.child.pid, "SIGKILL");
    const { signal } = await awaitExit(run.exitPromise);
    assert.equal(signal, "SIGKILL");
    await waitGone(recorded, "all recorded pids gone after stopped owner cleanup");
  } finally {
    cleanupExact(recorded);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parent-loss: outer CLI survives its invoking parent, then cancels run", { timeout: 30_000, skip: !POSIX }, async () => {
  const dir = makeDir();
  const file = join(dir, "hanging.test.mjs");
  writeFileSync(file, HANGING);
  const trampoline = join(dir, "trampoline.mjs");
  writeFileSync(trampoline, [
    'import { spawn } from "node:child_process";',
    'import { writeFileSync } from "node:fs";',
    'const args = JSON.parse(process.env.TRAMP_OWNER_ARGS);',
    'const child = spawn(process.execPath, args, { stdio: "inherit" });',
    'writeFileSync(process.env.OWNER_PIDFILE, JSON.stringify({ ownerPid: child.pid }));',
    "setInterval(() => {}, 1000);",
  ].join("\n"));
  const ownerArgs = [OWNER, "--timeout-ms=20000", "--kill-after-ms=400", "--test", "--test-concurrency=1", file];
  const tramp = spawnCaptured([process.execPath, trampoline], {
    ...hangingEnv(dir),
    TRAMP_OWNER_ARGS: JSON.stringify(ownerArgs),
    OWNER_PIDFILE: join(dir, "owner.pid.json"),
  });
  const recorded = [tramp.child.pid];
  try {
    const ownerInfo = await waitFor("owner pidfile", () =>
      existsSync(join(dir, "owner.pid.json")) ? JSON.parse(readFileSync(join(dir, "owner.pid.json"), "utf8")) : null);
    const fixture = await waitFixture(dir);
    await waitHeartbeat(dir);
    const supervisorPid = await waitSupervisorPid(ownerInfo.ownerPid);
    assert.ok(supervisorPid, "supervisor pid recorded");
    assert.equal(alive(fixture.grandchildPid), true, "grandchild alive before parent-loss");
    recorded.push(ownerInfo.ownerPid, supervisorPid, fixture.pid, fixture.grandchildPid, fixture.ppid);
    process.kill(tramp.child.pid, "SIGKILL"); // invoking parent dies; owner survives
    await waitGone([ownerInfo.ownerPid, fixture.pid, fixture.grandchildPid, supervisorPid, fixture.ppid],
      "owner detected parent-loss and supervisor reaped group");
  } finally {
    cleanupExact(recorded);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runner exits with long-lived same-group child: supervisor reaps it, exit 0, no leaks", { timeout: 30_000, skip: !POSIX }, async () => {
  const dir = makeDir();
  const file = join(dir, "fast-exit.test.mjs");
  writeFileSync(file, FASTEXIT);
  const run = spawnOwner(["--timeout-ms=20000", "--kill-after-ms=400", "--test", "--test-concurrency=1", file],
    { ...hangingEnv(dir), FIXTURE_READY: join(dir, "child.ready.json") });
  const recorded = [run.child.pid];
  try {
    const supervisorPid = await waitSupervisorPid(run.child.pid);
    assert.ok(supervisorPid, "supervisor pid recorded");
    recorded.push(supervisorPid);
    // Pidfile-synchronized readiness: the fixture wrote this only after the
    // grandchild's own readiness file existed, so the grandchild causally
    // existed in the leased group before its test child and runner exited.
    const fixture = await waitFixture(dir);
    const ready = JSON.parse(readFileSync(join(dir, "child.ready.json"), "utf8"));
    assert.equal(ready.pid, fixture.grandchildPid, "ready grandchild is the recorded grandchild");
    recorded.push(fixture.pid, fixture.grandchildPid, fixture.ppid);
    const { code } = await awaitExit(run.exitPromise);
    assert.equal(code, 0, "runner result preserved after leftover reap");
    await waitGone(recorded, "leftover grandchild, runner and supervisor gone after runner exit");
  } finally {
    cleanupExact(recorded);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("signal cancel (SIGINT to owner): exit 130, group and supervisor gone", { timeout: 30_000, skip: !POSIX }, async () => {
  const s = await hangingScenario(({ run }) => {
    process.kill(run.child.pid, "SIGINT");
    return awaitExit(run.exitPromise);
  }, ["--timeout-ms=20000", "--kill-after-ms=400"]);
  try {
    assert.equal(s.code, 130);
    await waitGone(s.recorded, "group and supervisor gone after SIGINT cancel");
  } finally { cleanupExact(s.recorded); rmSync(s.dir, { recursive: true, force: true }); }
});

test("signal cancel (SIGHUP to owner): exit 129, group and supervisor gone", { timeout: 30_000, skip: !POSIX }, async () => {
  const s = await hangingScenario(({ run }) => {
    process.kill(run.child.pid, "SIGHUP");
    return awaitExit(run.exitPromise);
  }, ["--timeout-ms=20000", "--kill-after-ms=400"]);
  try {
    assert.equal(s.code, 129);
    await waitGone(s.recorded, "group and supervisor gone after SIGHUP cancel");
  } finally { cleanupExact(s.recorded); rmSync(s.dir, { recursive: true, force: true }); }
});

test("baseline characterization (RED): unprotected node --test runner SIGKILL orphans test child", { timeout: 30_000, skip: !POSIX }, async () => {
  const dir = makeDir();
  const file = join(dir, "hanging.test.mjs");
  writeFileSync(file, HANGING);
  const run = spawnCaptured([process.execPath, "--test", "--test-concurrency=1", file], hangingEnv(dir));
  const recorded = [run.child.pid];
  try {
    const fixture = await waitFixture(dir);
    await waitHeartbeat(dir);
    recorded.push(fixture.pid, fixture.grandchildPid);
    assert.equal(fixture.ppid, run.child.pid);
    process.kill(run.child.pid, "SIGKILL");
    const { signal } = await awaitExit(run.exitPromise);
    assert.equal(signal, "SIGKILL");
    // The defect: with no supervisor, the test child survives its runner.
    assert.equal(alive(fixture.pid), true, "baseline defect reproduced: orphaned test child still alive");
    assert.equal(alive(fixture.grandchildPid), true, "baseline defect reproduced: orphaned grandchild still alive");
  } finally {
    cleanupExact(recorded);
    await waitGone(recorded, "baseline orphans cleaned up by exact-pid SIGKILL").catch(() => {});
    rmSync(dir, { recursive: true, force: true });
  }
});

test("signal cancel of TERM-ignoring worker: supervisor cleanup completes first, owner exits 143 promptly", { timeout: 30_000, skip: !POSIX }, async () => {
  // Behavioural half of the owner-fallback bound: when the supervisor exits
  // on its own after verified cleanup, the owner must exit through the
  // supervisor-exit path immediately, never waiting out (or pre-empting
  // with SIGKILL) the worst-case cleanup bound. The source-invariant test
  // below pins the bound itself; staging a full worst-case ps-timeout
  // cleanup in real time would need a sabotaged ps and a ~90s run.
  const startedAt = Date.now();
  const s = await hangingScenario(({ run }) => {
    process.kill(run.child.pid, "SIGTERM");
    return awaitExit(run.exitPromise, 15_000);
  }, ["--timeout-ms=20000", "--kill-after-ms=400"], { FIXTURE_IGNORE_TERM: "1" });
  try {
    assert.equal(s.code, 143);
    assert.ok(Date.now() - startedAt < 20_000, "owner exited via supervisor cleanup, not the worst-case bound");
    await waitGone(s.recorded, "TERM-ignoring group and supervisor gone after SIGTERM cancel");
  } finally { cleanupExact(s.recorded); rmSync(s.dir, { recursive: true, force: true }); }
});

test("supervisor: runner-close adoption is one-shot, never overrides observed-empty, inventory is tri-state", () => {
  // Deterministic source invariants for the lease state machine. A real
  // observed-empty-then-reused-pgid staging is not deterministically
  // stageable: the runner is its own session leader, so no outside process
  // can join its pgid after it empties, and the supervisor exits right
  // after a close-time empty. Behavioural preservation of fast close
  // adoption is covered by the runner-exits-with-child scenario above.
  const src = readFileSync(SUPERVISOR, "utf8");
  assert.doesNotMatch(src, /runnerClosedFlag/, "permanent close flag must not survive");
  assert.match(src, /runnerCloseAdoptPending && !leaseObservedEmpty/, "close adoption gated on never-observed-empty");
  const consumed = [...src.matchAll(/runnerCloseAdoptPending = false/g)].length;
  assert.ok(consumed >= 3, `one-shot pending consumed on both successful-inventory branches plus init (saw ${consumed})`);
  assert.match(src, /leaseObservedEmpty = true/, "successful empty inventory ends the lease permanently");
  assert.match(src, /state: "unknown"/);
  assert.match(src, /state: "empty"/);
  assert.match(src, /state: "present"/);
  assert.match(src, /verified\.state === "empty"\) break/, "main termination loop breaks only on observed empty");
  assert.match(src, /again\.state === "empty"\) break/, "final sweep breaks only on observed empty");
  assert.match(src, /verified\.state === "present"\) void startTermination\(\{ kind: "leftover" \}\)/, "present-but-unadopted at runner close is not treated as empty");
  assert.doesNotMatch(src, /verified\.length === 0\) break/, "rows.length alone must never conclude empty");
});

test("owner: supervisor SIGKILL fallback waits beyond the supervisor worst-case cleanup bound, finite by validation", () => {
  const owner = readFileSync(OWNER, "utf8");
  const m = owner.match(/SUPERVISOR_CLEANUP_SLACK_MS = ([\d_]+)/);
  assert.ok(m, "derived cleanup slack constant present");
  const slack = Number(m[1].replaceAll("_", ""));
  // Supervisor phases at ps-timeout worst case sum to about kill-after +
  // 54s (3s retries, kill-after+5s main wait plus one overshooting retry,
  // 15s final sweep, 2s poll plus overshoot, 2s race, 2s flush, plus
  // per-pid 2s re-verifications); the slack must exceed that comfortably.
  assert.ok(slack >= 60_000, `cleanup slack ${slack}ms must exceed supervisor worst-case phases beyond kill-after`);
  assert.match(owner, /cleanupRequestedAt \+ supervisorCleanupBoundMs\(killAfterMs\)/, "SIGKILL gated on observed non-exit for the full bound since cleanup was requested");
  assert.match(owner, /timeoutMs \+ supervisorCleanupBoundMs\(killAfterMs\) \+ 10_000 > MAX_TIMER_MS/, "safety sum validated against the timer ceiling");
  assert.match(owner, /\}, timeoutMs \+ supervisorCleanupBoundMs\(killAfterMs\) \+ 10_000\);/, "safety timer uses the validated bound");
  assert.doesNotMatch(owner, /killAfterMs \+ 7_000/, "old fixed 7s escalation must not survive");
  assert.doesNotMatch(owner, /\}, 500\);/, "old fixed 500ms SIGKILL delay must not survive");
});

test("exactly one runner invocation per owner run (no direct + supervisor double-run)", { timeout: 30_000 }, async () => {
  // Portable invocation-count regression: on POSIX the fixture runs once
  // under the supervisor; on win32 it must run once as the direct child.
  // A fall-through win32 branch would additionally spawn the supervisor
  // and invoke the fixture a second time.
  const dir = makeDir();
  try {
    const counter = join(dir, "invocations.log");
    const file = join(dir, "count-invocation.mjs");
    writeFileSync(file, [
      'import { appendFileSync } from "node:fs";',
      'appendFileSync(process.env.FIXTURE_COUNTER, "run\\n");',
      'console.log("MARKER-ONCE");',
    ].join("\n"));
    const run = spawnOwner(["--timeout-ms=10000", file], { FIXTURE_COUNTER: counter });
    const { code } = await awaitExit(run.exitPromise);
    assert.equal(code, 0);
    assert.match(run.output(), /MARKER-ONCE/);
    const invocations = readFileSync(counter, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(invocations.length, 1, "runner fixture must be invoked exactly once per owner run on every platform");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("owner: win32 is a direct pass-through spawn (validated config, inherited stdio, forward-once signals)", () => {
  // Portable source invariant: process.platform cannot be faked in the
  // child owner process from here, so the win32 branch is pinned statically
  // and exercised behaviorally by the portable tests above when this suite
  // itself runs on Windows (success/failure/arbitrary-exit/invalid-config/
  // context-stripping all go through the pass-through there).
  const owner = readFileSync(OWNER, "utf8");
  assert.doesNotMatch(owner, /unsupported platform/, "win32 refusal must not survive");
  const fnStart = owner.indexOf("async function runWindowsDirectPassThrough(testArgs)");
  assert.ok(fnStart > 0, "win32 pass-through function present");
  assert.ok(owner.indexOf("process.exit(2)") < fnStart, "invalid-config exit 2 validation precedes the platform branch on every platform");
  const dispatch = owner.indexOf("await runWindowsDirectPassThrough(testArgs);", fnStart);
  assert.ok(dispatch > fnStart, "win32 dispatch awaits the terminal pass-through");
  assert.match(owner.slice(owner.indexOf('process.platform === "win32"', fnStart), owner.indexOf("const supervisorPath", fnStart)), /process\.platform === "win32"\) \{[\s\S]*await runWindowsDirectPassThrough\(testArgs\);[\s\S]*\n\}/, "win32 check guards the terminal awaited pass-through before the supervisor spawn");
  const win = owner.slice(fnStart, owner.indexOf("const supervisorPath", fnStart));
  assert.match(win, /spawn\(process\.execPath, testArgs/);
  assert.match(win, /stdio: "inherit"/);
  assert.match(win, /shell: false/);
  assert.match(win, /detached: false/);
  assert.match(win, /delete winEnv\.NODE_TEST_CONTEXT/);
  assert.match(win, /winForwardedSignal === null/, "first signal forwards once");
  assert.match(win, /winChild\.kill\("SIGKILL"\)/, "repeated signal forces only the owned direct child");
  assert.match(win, /if \(code != null\) process\.exit\(code\)/, "child exit code preserved");
  assert.match(win, /128 \+ \(SIG\[signal\] \?\? 0\)/, "signalled child maps to 128+signum where reported");
  // Terminality (regression): the pass-through must never fall through to
  // the POSIX supervisor spawn, or win32 would run the runner twice (once
  // direct, once under the supervisor). The awaited function ends in a
  // never-resolving await and its handlers exit the process; the supervisor
  // spawn exists exactly once and only after the win32 dispatch.
  assert.match(win, /await new Promise\(\(\) => \{\}\);\s*\n\}/, "pass-through is terminal (never returns to fall through)");
  assert.doesNotMatch(owner.slice(fnStart, dispatch), /supervisorPath/, "pass-through function never references the supervisor");
  assert.equal([...owner.matchAll(/await runWindowsDirectPassThrough\(testArgs\);/g)].length, 1, "exactly one win32 pass-through invocation");
  assert.equal([...owner.matchAll(/\[supervisorPath,/g)].length, 1, "exactly one supervisor spawn");
  assert.ok(owner.indexOf("[supervisorPath,") > dispatch, "supervisor spawn is after the win32 dispatch, unreachable on win32");
});

test("supervisor: steady-state interval is targeted known-pid ps; decision points keep full scans and per-pid reverify", () => {
  const src = readFileSync(SUPERVISOR, "utf8");
  // Whole-table inventory still exists for decision points.
  assert.match(src, /execFileSync\("ps", \["-axo", "pid=,pgid=,lstart="\]/, "full-table inventory retained");
  const retryStart = src.indexOf("async function refreshLeaseRetry");
  const retry = src.slice(retryStart, src.indexOf("// Re-verify one pid", retryStart));
  assert.match(retry, /refreshLease\(\)/, "bounded retries still use full inventory");
  assert.match(src, /refreshLease\(\);\s*\n\s*send\(\{ type: "ready"/, "initial refresh is a full scan");
  assert.match(src, /runnerCloseAdoptPending = true;[\s\S]*?refreshLeaseRetry\(5, 100\)/, "runner-close adoption still uses full scan with retries");
  // Targeted steady-state scan: leader + known pids via -p, chunked, no -g.
  assert.match(src, /TARGETED_PS_CHUNK = 64/);
  assert.match(src, /\["-o", "pid=,pgid=,lstart=", "-p", chunk\.join\(","\)\]/);
  assert.match(src, /i \+= TARGETED_PS_CHUNK/);
  assert.match(src, /\[\s*runnerPgid,\s*\.\.\.known\.keys\(\)/);
  assert.doesNotMatch(src, /"-g"/, "ps -g group selection must not be used");
  const targeted = src.slice(src.indexOf("function targetedRefreshLease()"), src.indexOf("function refreshLeaseFrom"));
  assert.match(targeted, /state: "unknown"/, "unknown/mismatch stays unknown (fail-closed)");
  assert.doesNotMatch(targeted, /return \{ state: "empty"/, "targeted scan never concludes empty");
  assert.doesNotMatch(targeted, /leaseObservedEmpty = true/, "targeted scan never ends the lease");
  assert.doesNotMatch(targeted, /process\.kill/, "steady-state path never signals");
  // The 250ms interval is the only steady-state caller, and it is targeted.
  const steady = src.slice(src.indexOf("const inventoryTimer"), src.indexOf("const ppidTimer"));
  assert.match(steady, /targetedRefreshLease\(\)/);
  assert.doesNotMatch(steady, /(?<!targeted)refreshLease\(\)/, "steady interval must not run full-table inventory");
  assert.match(steady, /\}, 250\);/, "steady cadence unchanged at 250ms (cheaper scan, same tick)");
  // Per-pid re-verification immediately before each signal is preserved.
  assert.match(src, /function signalPidVerified\(row, sig\) \{\s*if \(!verifyPid\(row\.pid, row\.start\)\) return false;/);
});
