// Tests for scripts/dev-worktree.mjs — run with:
//   node --test scripts/dev-worktree.test.mjs
//
// Every case builds disposable git repositories under a temp dir; the real
// repository and its worktrees are never touched. The CLI is exercised as a
// subprocess in both dry-run and --apply modes, including guard refusals.

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "dev-worktree.mjs");

let root;
let primary;
let sibling; // eligible base worktree (branch merged into integration)
let activeProc = null;

function git(dir, args, env = {}) {
  const result = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    env: { ...scrubEnv(), ...env },
  });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

function scrubEnv(extra = {}) {
  const drop = new Set([
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
    "GIT_CEILING_DIRECTORIES",
    "GIT_DISCOVERY_ACROSS_FILESYSTEM",
    "GIT_PREFIX",
  ]);
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!drop.has(k)) env[k] = v;
  return { ...env, ...extra };
}

function cli(command, inputPath, { extra = [], cwd = primary, env = {} } = {}) {
  const args = [command];
  if (inputPath) args.push(inputPath);
  args.push(...extra);
  const result = spawnSync("node", [CLI, ...args], { cwd, encoding: "utf8", env: scrubEnv(env) });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function writeFile(dir, rel, content) {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function commitAll(dir, message) {
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-q", "-m", message]);
}

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "dev-worktree-test-"));
  const realRoot = fs.realpathSync(root);
  root = realRoot;
  primary = path.join(root, "repo-main");
  fs.mkdirSync(primary);
  git(primary, ["init", "-q", "-b", "jorkey/integration"]);
  git(primary, ["config", "user.email", "test@example.invalid"]);
  git(primary, ["config", "user.name", "Test"]);
  writeFile(primary, ".gitignore", "target/\nnode_modules/\n.env\n");
  writeFile(primary, "README.md", "hi\n");
  commitAll(primary, "initial");

  sibling = path.join(root, "repo-wt");
  git(primary, ["worktree", "add", "-q", "-b", "feature/done", sibling, "HEAD"]);
  git(sibling, ["config", "user.email", "test@example.invalid"]);
  git(sibling, ["config", "user.name", "Test"]);
});

after(async () => {
  if (activeProc && !activeProc.killed) activeProc.kill("SIGKILL");
  fs.rmSync(root, { recursive: true, force: true });
});

function resetSiblingDir() {
  // Recreate sibling if a previous case removed it (finish --apply).
  if (fs.existsSync(sibling)) return;
  git(primary, ["worktree", "add", "-q", sibling, "feature/done"]);
}

// ------------------------------------------------------------ pure helpers ---

test("parseWorktreeList handles locked/prunable/detached entries", async () => {
  const lib = await import("./dev-worktree-lib.mjs");
  const entries = lib.parseWorktreeList(
    [
      "worktree /a/main",
      "HEAD abc",
      "branch refs/heads/jorkey/integration",
      "",
      "worktree /a/wt",
      "HEAD def",
      "branch refs/heads/feature/x",
      "locked some reason",
      "",
      "worktree /a/gone",
      "HEAD 123",
      "detached",
      "prunable gitdir file points to non-existent location",
      "",
    ].join("\n"),
  );
  assert.equal(entries.length, 3);
  assert.equal(entries[0].branch, "refs/heads/jorkey/integration");
  assert.equal(entries[1].locked, "some reason");
  assert.equal(entries[2].detached, true);
  assert.equal(entries[2].prunable, "gitdir file points to non-existent location");
  assert.equal(lib.branchShortName(entries[1].branch), "feature/x");
});

test("isExpectedIgnoredPath allows build output only", async () => {
  const lib = await import("./dev-worktree-lib.mjs");
  assert.equal(lib.isExpectedIgnoredPath("target/"), true);
  assert.equal(lib.isExpectedIgnoredPath("node_modules/"), true);
  assert.equal(lib.isExpectedIgnoredPath("packages/a/node_modules/"), true);
  assert.equal(lib.isExpectedIgnoredPath(".env"), false);
  assert.equal(lib.isExpectedIgnoredPath("certs/"), false);
  // Narrow allowance: dist/out are inspect-first, never auto-disposable.
  assert.equal(lib.isExpectedIgnoredPath("dist/"), false);
  assert.equal(lib.isExpectedIgnoredPath("out/"), false);
  assert.deepEqual(lib.unexpectedIgnoredPaths(["target/", ".env"]), [".env"]);
});

// -------------------------------------------------------------- status ---

test("status inventories both worktrees and reports eligibility", () => {
  const res = cli("status");
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /primary:/);
  assert.match(res.stdout, new RegExp(sibling.replace(/\//g, "\\/")));
  assert.match(res.stdout, /feature\/done/);
  assert.match(res.stdout, /status: clean/);
});

test("status keeps working with a dirty sibling and reports it", () => {
  writeFile(sibling, "dirty.txt", "untracked\n");
  const res = cli("status");
  assert.match(res.stdout, /dirty \(tracked 0, untracked 1\)/);
  fs.rmSync(path.join(sibling, "dirty.txt"));
});

// -------------------------------------------------- clean: dry-run/apply ---

test("clean dry-run does not remove target", () => {
  writeFile(sibling, "target/blob.bin", "x".repeat(2048));
  const res = cli("clean", sibling);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /dry-run/);
  assert.ok(fs.existsSync(path.join(sibling, "target", "blob.bin")));
});

test("clean --apply removes only target and preserves the rest", () => {
  // A pre-existing ignored file outside target/ proves clean touches
  // nothing beyond target (an untracked file would trip the dirty guard).
  writeFile(sibling, ".env", "SECRET=1\n");
  const res = cli("clean", sibling, { extra: ["--apply"] });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(!fs.existsSync(path.join(sibling, "target")), "target removed");
  assert.ok(fs.existsSync(path.join(sibling, ".env")), "outside target preserved");
  assert.ok(fs.existsSync(path.join(sibling, "README.md")), "tracked files preserved");
  fs.rmSync(path.join(sibling, ".env"));
});

test("clean on a worktree without target is a no-op success", () => {
  const res = cli("clean", sibling, { extra: ["--apply"] });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /nothing to do/);
});

// --------------------------------------------------------- clean guards ---

test("clean refuses the primary worktree", () => {
  writeFile(primary, "target/blob.bin", "x");
  const res = cli("clean", primary, { extra: ["--apply"] });
  assert.equal(res.status, 1);
  assert.match(res.stdout + res.stderr, /primary/);
  assert.ok(fs.existsSync(path.join(primary, "target", "blob.bin")));
  fs.rmSync(path.join(primary, "target"), { recursive: true, force: true });
});

test("clean refuses an unregistered path", () => {
  const stray = path.join(root, "nowhere");
  fs.mkdirSync(stray);
  const res = cli("clean", stray, { extra: ["--apply"] });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /not a registered worktree/);
});

test("clean refuses a dirty worktree", () => {
  writeFile(sibling, "target/blob.bin", "x");
  writeFile(sibling, "scratch.txt", "untracked\n");
  const res = cli("clean", sibling, { extra: ["--apply"] });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /untracked/);
  assert.ok(fs.existsSync(path.join(sibling, "target", "blob.bin")), "target untouched");
  fs.rmSync(path.join(sibling, "scratch.txt"));
  fs.rmSync(path.join(sibling, "target"), { recursive: true, force: true });
});

test("clean refuses unique commits even though target is ignored", () => {
  writeFile(sibling, "target/blob.bin", "x");
  writeFile(sibling, "feature.txt", "work\n");
  commitAll(sibling, "unique commit");
  const res = cli("clean", sibling, { extra: ["--apply"] });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /not contained/);
  assert.ok(fs.existsSync(path.join(sibling, "target", "blob.bin")), "target untouched");
  git(sibling, ["reset", "--hard", "-q", "jorkey/integration"]);
  fs.rmSync(path.join(sibling, "target"), { recursive: true, force: true });
});

test("clean refuses dangerous aliases and missing arguments", () => {
  assert.equal(cli("clean", ".").status, 1);
  assert.equal(cli("clean", "/").status, 1);
  assert.equal(cli("clean", "~").status, 1);
  assert.equal(cli("clean", null).status, 2);
  assert.equal(cli("finish", null).status, 2);
});

test("accepts exactly one optional leading -- (pnpm forwards it literally)", () => {
  const run = (args) =>
    spawnSync(process.execPath, [CLI, ...args], { cwd: primary, encoding: "utf8", env: scrubEnv() });
  writeFile(sibling, "target/blob.bin", "x");
  const dry = run(["clean", "--", sibling]);
  assert.equal(dry.status, 0, dry.stdout + dry.stderr);
  assert.match(dry.stdout, /dry-run/);
  assert.ok(fs.existsSync(path.join(sibling, "target", "blob.bin")), "dry-run kept target");
  const applied = run(["clean", "--", sibling, "--apply"]);
  assert.equal(applied.status, 0, applied.stdout + applied.stderr);
  assert.ok(!fs.existsSync(path.join(sibling, "target")), "--apply removed target");
  const fin = run(["finish", "--", sibling]);
  assert.equal(fin.status, 0, fin.stdout + fin.stderr);
  assert.match(fin.stdout, /dry-run/);
  // Precisely one: a second "--" is a real (extra) argument and must fail.
  assert.notEqual(run(["clean", "--", "--", sibling]).status, 0);
});

test("clean refuses when a symlink replaces target", () => {
  const victim = path.join(root, "victim");
  fs.mkdirSync(victim);
  writeFile(victim, "precious.txt", "do not delete\n");
  fs.symlinkSync(victim, path.join(sibling, "target"), "dir");
  const res = cli("clean", sibling, { extra: ["--apply"] });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /symlink/);
  assert.equal(fs.readFileSync(path.join(victim, "precious.txt"), "utf8"), "do not delete\n");
  fs.unlinkSync(path.join(sibling, "target"));
});

test("clean refuses when GIT_DIR redirect env is set", () => {
  writeFile(sibling, "target/blob.bin", "x");
  const res = cli("clean", sibling, { extra: ["--apply"], env: { GIT_DIR: "/tmp/elsewhere" } });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /GIT_DIR/);
  assert.ok(fs.existsSync(path.join(sibling, "target", "blob.bin")));
  fs.rmSync(path.join(sibling, "target"), { recursive: true, force: true });
});

test("refuses when the process check is unavailable (no lsof on PATH)", () => {
  if (process.platform === "win32") return; // unsupported environment: deny-by-design, covered by code path
  const which = spawnSync("which", ["git"], { encoding: "utf8" });
  if (which.status !== 0) return; // cannot build the fake PATH without git
  const fakeBin = path.join(root, "fake-bin");
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.symlinkSync(which.stdout.trim(), path.join(fakeBin, "git"));
  writeFile(sibling, "target/blob.bin", "x");
  const result = spawnSync(process.execPath, [CLI, "clean", sibling, "--apply"], {
    cwd: primary,
    encoding: "utf8",
    env: scrubEnv({ PATH: fakeBin }),
  });
  const out = (result.stdout ?? "") + (result.stderr ?? "");
  assert.equal(result.status, 1, out);
  assert.match(out, /cannot (reliably )?check/);
  assert.ok(fs.existsSync(path.join(sibling, "target", "blob.bin")), "target untouched");
  fs.rmSync(path.join(sibling, "target"), { recursive: true, force: true });
});

// ------------------------------------------------------- finish: guards ---

test("finish refuses the primary worktree", () => {
  const res = cli("finish", primary, { extra: ["--apply"] });
  assert.equal(res.status, 1);
  assert.match(res.stdout + res.stderr, /primary/);
  assert.ok(fs.existsSync(primary));
});

test("finish refuses commits not in jorkey/integration", () => {
  writeFile(sibling, "feature.txt", "feature work\n");
  commitAll(sibling, "feature commit");
  const res = cli("finish", sibling, { extra: ["--apply"] });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /not contained/);
  assert.ok(fs.existsSync(sibling));
  // Rewind: drop the unique commit so later cases can proceed.
  git(sibling, ["reset", "--hard", "-q", "jorkey/integration"]);
});

test("finish refuses ignored user data (.env)", () => {
  writeFile(sibling, ".env", "SECRET=1\n");
  const res = cli("finish", sibling, { extra: ["--apply"] });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /ignored user data/);
  assert.ok(fs.existsSync(path.join(sibling, ".env")));
  fs.rmSync(path.join(sibling, ".env"));
});

test("finish refuses a locked worktree", () => {
  git(primary, ["worktree", "lock", sibling]);
  const res = cli("finish", sibling, { extra: ["--apply"] });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /locked/);
  git(primary, ["worktree", "unlock", sibling]);
});

test("finish refuses while a process cwd is inside the worktree", async () => {
  if (process.platform === "win32") return; // idle check unavailable there by design
  activeProc = spawn("sleep", ["60"], { cwd: sibling, stdio: "ignore" });
  // Give the child a moment to start (it is short-lived and local).
  await new Promise((resolve) => setTimeout(resolve, 300));
  const res = cli("finish", sibling, { extra: ["--apply"] });
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stdout, /active process/);
  activeProc.kill("SIGKILL");
  activeProc = null;
  assert.ok(fs.existsSync(sibling));
});

test("finish refuses when a process with cwd outside holds a file open in the tree", async () => {
  if (process.platform === "win32") return; // lsof unavailable there by design (finish always refuses)
  const child = spawn(
    process.execPath,
    [
      "-e",
      "const fs = require('fs'); fs.openSync(process.argv[1], 'r'); setInterval(() => {}, 1000);",
      path.join(sibling, "README.md"),
    ],
    // cwd is the temp root, OUTSIDE the worktree: only the open handle can block.
    { cwd: root, stdio: "ignore" },
  );
  await new Promise((resolve) => setTimeout(resolve, 400));
  const res = cli("finish", sibling, { extra: ["--apply"] });
  child.kill("SIGKILL");
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, /open files in the worktree/);
  assert.ok(res.stdout.includes(String(child.pid)), "blocking pid reported");
  assert.ok(fs.existsSync(path.join(sibling, "README.md")), "held file preserved");
});

test("finish dry-run removes nothing", () => {
  const res = cli("finish", sibling);
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(res.stdout, /dry-run/);
  assert.ok(fs.existsSync(sibling));
});

// ---------------------------------------------------------- finish: apply ---

test("finish --apply removes the worktree, keeps the branch, touches nothing else", () => {
  writeFile(sibling, "target/blob.bin", "build output\n");
  const outsideVictim = path.join(root, "outside.txt");
  fs.writeFileSync(outsideVictim, "keep me\n");

  const res = cli("finish", sibling, { extra: ["--apply"] });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(!fs.existsSync(sibling), "worktree directory gone");
  assert.equal(fs.readFileSync(outsideVictim, "utf8"), "keep me\n", "outside file preserved");

  const branches = git(primary, ["branch", "--list", "feature/done"]);
  assert.match(branches, /feature\/done/, "branch still exists");

  const list = git(primary, ["worktree", "list", "--porcelain"]);
  assert.ok(!list.includes(sibling), "registry entry gone");
  assert.ok(fs.existsSync(path.join(primary, "README.md")), "primary intact");
  resetSiblingDir();
});
