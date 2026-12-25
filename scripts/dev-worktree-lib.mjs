// Shared helpers for the dev worktree lifecycle CLI (scripts/dev-worktree.mjs).
//
// Safety model: the git worktree registry (`git worktree list --porcelain`) is
// the only source of truth for which paths are worktrees. Destructive
// operations additionally require the target to be a registered, non-primary
// sibling of the primary worktree, clean, unlocked, present, not symlinked,
// not nested inside another worktree, not product-managed (.pi-desktop),
// idle (no process with cwd inside it), and free of ignored user data
// (finish) or uniquely owned by Cargo (clean). Any ambiguity refuses.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const INTEGRATION_BRANCH = "jorkey/integration";

// Git environment variables that can silently redirect repository discovery.
// They are stripped from every child git/lsof/du invocation, and their
// presence in the operator environment refuses destructive operations.
export const GIT_REDIRECT_ENV = [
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
];

const CHILD_ENV_KEYS = ["PATH", "HOME", "TMPDIR", "SystemRoot", "USERPROFILE", "LANG", "LC_ALL"];

export function cleanGitEnv(source = process.env) {
  const env = {};
  for (const key of CHILD_ENV_KEYS) {
    if (source[key] !== undefined) env[key] = source[key];
  }
  return env;
}

export function presentGitRedirects(source = process.env) {
  return GIT_REDIRECT_ENV.filter((key) => source[key] !== undefined && source[key] !== "");
}

export function sha256(text) {
  return createHash("sha256").update(text).digest("hex");
}

export function runGit(dir, args, { timeoutMs = 30_000 } = {}) {
  const result = spawnSync("git", ["-C", dir, ...args], {
    env: cleanGitEnv(),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: (result.stderr ?? "").trim(),
    error: result.error ? String(result.error) : null,
  };
}

export function parseWorktreeList(text) {
  const entries = [];
  let current = null;
  const flush = () => {
    if (current) entries.push(current);
    current = null;
  };
  for (const line of text.split("\n")) {
    if (line === "") {
      flush();
      continue;
    }
    if (!current) {
      current = {
        path: "",
        head: "",
        branch: null,
        bare: false,
        detached: false,
        locked: false,
        prunable: false,
      };
    }
    if (line.startsWith("worktree ")) current.path = line.slice("worktree ".length);
    else if (line.startsWith("HEAD ")) current.head = line.slice("HEAD ".length);
    else if (line.startsWith("branch ")) current.branch = line.slice("branch ".length);
    else if (line === "bare") current.bare = true;
    else if (line === "detached") current.detached = true;
    else if (line === "locked") current.locked = true;
    else if (line.startsWith("locked ")) current.locked = line.slice("locked ".length);
    else if (line === "prunable") current.prunable = true;
    else if (line.startsWith("prunable ")) current.prunable = line.slice("prunable ".length);
  }
  flush();
  return entries;
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

/** Collect the registry via git, resolving the common dir and realpaths. */
export function collectRegistry(discoveryDir) {
  const list = runGit(discoveryDir, ["worktree", "list", "--porcelain"]);
  if (!list.ok) {
    throw new Error(
      `git worktree list failed in ${discoveryDir}: ${list.stderr || list.error || "exit " + list.status}`,
    );
  }
  const common = runGit(discoveryDir, ["rev-parse", "--git-common-dir"]);
  if (!common.ok) {
    throw new Error(`git rev-parse --git-common-dir failed: ${common.stderr || common.error}`);
  }
  const commonRaw = common.stdout.trim();
  const commonDir = path.isAbsolute(commonRaw) ? commonRaw : path.resolve(discoveryDir, commonRaw);
  const entries = parseWorktreeList(list.stdout).map((entry) => {
    let exists = false;
    try {
      exists = fs.statSync(entry.path).isDirectory();
    } catch {
      exists = false;
    }
    return {
      ...entry,
      exists,
      realpath: exists ? realpathOrNull(entry.path) : null,
    };
  });
  return {
    entries,
    primary: entries[0] ?? null,
    commonDir,
    commonDirReal: realpathOrNull(commonDir) ?? commonDir,
  };
}

export function branchShortName(ref) {
  if (!ref) return null;
  return ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref;
}

export function isWithin(child, parent) {
  if (child === parent) return true;
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

/** True if any component of an absolute path is a symlink (lstat per part). */
export function hasSymlinkComponent(absPath) {
  const parts = absPath.split(path.sep).filter(Boolean);
  let current = path.parse(absPath).root;
  for (const part of parts) {
    current = path.join(current, part);
    let stat;
    try {
      stat = fs.lstatSync(current);
    } catch {
      return false;
    }
    if (stat.isSymbolicLink()) return true;
  }
  return false;
}

export function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/**
 * Porcelain status for one worktree: tracked changes vs untracked, plus the
 * ignored paths (collapsed) that a `git worktree remove` would silently
 * destroy. Returns null when the status command itself fails.
 */
export function worktreeStatus(wtPath) {
  const tracked = runGit(wtPath, ["status", "--porcelain=v1", "--untracked-files=normal"]);
  if (!tracked.ok) return null;
  const ignored = runGit(wtPath, ["status", "--porcelain=v1", "--ignored=matching"]);
  let trackedChanges = 0;
  let untracked = 0;
  for (const line of tracked.stdout.split("\n")) {
    if (!line) continue;
    if (line.startsWith("??")) untracked += 1;
    else trackedChanges += 1;
  }
  const ignoredPaths = ignored.ok
    ? ignored.stdout
        .split("\n")
        .filter((line) => line.startsWith("!!"))
        .map((line) => line.slice(3).trim())
    : null;
  return {
    raw: tracked.stdout,
    trackedChanges,
    untracked,
    ignoredPaths,
    ignoredRaw: ignored.ok ? ignored.stdout : "",
  };
}

const IGNORED_ALLOWED_ROOTS = new Set(["target", "node_modules"]);

/**
 * An ignored path is expected build output only when it is the root
 * target/node_modules tree or a node_modules tree at any depth. Anything
 * else (e.g. a local .env, certs/, .pi-desktop/) is user data.
 */
export function isExpectedIgnoredPath(ignoredPath) {
  const segments = ignoredPath.replace(/\/+$/, "").split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (IGNORED_ALLOWED_ROOTS.has(segments[0])) return true;
  return segments[segments.length - 1] === "node_modules";
}

export function unexpectedIgnoredPaths(ignoredPaths) {
  if (!ignoredPaths) return null;
  return ignoredPaths.filter((p) => !isExpectedIgnoredPath(p));
}

/** Size in KiB via du(1); null when unavailable. Never follows a symlink. */
export function dirSizeKiB(absPath) {
  const stat = lstatOrNull(absPath);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) return null;
  const result = spawnSync("du", ["-sk", absPath], {
    env: cleanGitEnv(),
    encoding: "utf8",
    timeout: 120_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) return null;
  const kb = Number.parseInt((result.stdout ?? "").split(/\s+/)[0], 10);
  return Number.isFinite(kb) ? kb : null;
}

export function formatSizeKiB(kb) {
  if (kb === null || kb === undefined) return "unknown";
  if (kb < 1024) return `${kb} KiB`;
  if (kb < 1024 * 1024) return `${(kb / 1024).toFixed(1)} MiB`;
  return `${(kb / (1024 * 1024)).toFixed(2)} GiB`;
}

/** Pids of this process and its ancestors (excluded from the idle check). */
export function ancestorPids() {
  const pids = new Set([process.pid]);
  if (process.platform === "win32") return pids;
  let pid = process.pid;
  for (let depth = 0; depth < 64; depth += 1) {
    const result = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], {
      env: cleanGitEnv(),
      encoding: "utf8",
      timeout: 10_000,
    });
    if (result.error || result.status !== 0) break;
    const ppid = Number.parseInt((result.stdout ?? "").trim(), 10);
    if (!Number.isFinite(ppid) || ppid <= 1 || pids.has(ppid)) break;
    pids.add(ppid);
    pid = ppid;
  }
  return pids;
}

function parseLsofByPid(stdout) {
  const byPid = new Map();
  let pid = null;
  for (const line of (stdout ?? "").split("\n")) {
    if (!line) continue;
    if (line.startsWith("p")) {
      pid = line.slice(1);
      if (!byPid.has(pid)) byPid.set(pid, []);
    } else if (line.startsWith("n") && pid) {
      byPid.get(pid).push(line.slice(1));
    }
  }
  return byPid;
}

function runLsof(args, timeoutMs) {
  const result = spawnSync("lsof", args, {
    env: cleanGitEnv(),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
  });
  // lsof exits 1 when nothing matched; that is a valid empty result.
  const matched = !result.error && (result.status === 0 || result.status === 1);
  return {
    matched,
    stdout: result.stdout ?? "",
    error: result.error ? String(result.error) : null,
    pid: result.pid ?? null,
  };
}

/**
 * Processes whose working directory is inside targetReal. Uses a single
 * `lsof -d cwd` listing (no directory traversal). Unavailable (no lsof,
 * unsupported platform, timeout, error) is reported, never guessed.
 */
export function processesWithCwdInside(targetReal) {
  if (process.platform === "win32") return { available: false, pids: [], reason: "unsupported platform (win32)" };
  const { matched, stdout, error } = runLsof(["-n", "-F", "pn", "-a", "-d", "cwd"], 30_000);
  if (!matched) return { available: false, pids: [], reason: `lsof failed (${error ?? "exit != 0/1"})` };
  const ancestors = ancestorPids();
  const pids = [];
  for (const [pidText, cwds] of parseLsofByPid(stdout)) {
    const pid = Number.parseInt(pidText, 10);
    if (ancestors.has(pid)) continue;
    if (cwds.some((cwd) => isWithin(cwd, targetReal))) pids.push(pid);
  }
  return { available: true, pids };
}

/**
 * Processes with any file open under dirReal, from one `lsof -F pn +D` scan.
 * Used for the Cargo target dir (clean) and the whole worktree (finish).
 * Ancestor processes are deliberately NOT excluded: an ancestor holding a
 * file inside the tree being removed is exactly what must block removal.
 * Only this CLI process and the lsof child itself are excluded, because
 * lsof opens the directories it traverses while scanning.
 */
export function processesUsingDir(dirReal) {
  if (process.platform === "win32") return { available: false, pids: [], reason: "unsupported platform (win32)" };
  const { matched, stdout, error, pid: lsofPid } = runLsof(["-n", "-F", "pn", "+D", dirReal], 60_000);
  if (!matched) return { available: false, pids: [], reason: `lsof failed (${error ?? "exit != 0/1"})` };
  const excluded = new Set([process.pid]);
  if (lsofPid) excluded.add(lsofPid);
  const pids = [];
  for (const pidText of parseLsofByPid(stdout).keys()) {
    const pid = Number.parseInt(pidText, 10);
    if (!excluded.has(pid)) pids.push(pid);
  }
  return { available: true, pids };
}

/** The gitdir of a linked worktree, parsed from its `.git` file; null if absent/bad. */
export function linkedWorktreeGitdir(wtReal) {
  const dotGit = path.join(wtReal, ".git");
  const stat = lstatOrNull(dotGit);
  if (!stat || stat.isSymbolicLink() || !stat.isFile()) return null;
  const text = fs.readFileSync(dotGit, "utf8");
  const match = /^gitdir:\s*(.+)$/m.exec(text);
  if (!match) return null;
  const gitdir = match[1].trim();
  return path.isAbsolute(gitdir) ? gitdir : path.resolve(wtReal, gitdir);
}

export function cargoConfigRedirectsTargetDir(wtReal) {
  for (const rel of [path.join(".cargo", "config.toml"), path.join(".cargo", "config")]) {
    const file = path.join(wtReal, rel);
    const stat = lstatOrNull(file);
    if (!stat || !stat.isFile() || stat.isSymbolicLink()) continue;
    const text = fs.readFileSync(file, "utf8");
    if (/target-dir\s*=/.test(text)) return rel;
  }
  return null;
}

export function isGitIgnored(wtPath, relPath) {
  const result = runGit(wtPath, ["check-ignore", "-q", "--", relPath]);
  return result.ok;
}

export function isTracked(wtPath, relPath) {
  const result = runGit(wtPath, ["ls-files", "--", relPath]);
  return result.ok && result.stdout.trim() !== "";
}

export function hasIndexLock(gitdir) {
  return fs.existsSync(path.join(gitdir, "index.lock"));
}

export function headIsContainedInIntegration(wtPath, headSha) {
  const ref = runGit(wtPath, ["rev-parse", "--verify", `refs/heads/${INTEGRATION_BRANCH}^{commit}`]);
  if (!ref.ok) return { ok: false, reason: `branch ${INTEGRATION_BRANCH} not found` };
  const count = runGit(wtPath, ["rev-list", "--count", `${ref.stdout.trim()}..${headSha}`]);
  if (!count.ok) return { ok: false, reason: `rev-list failed: ${count.stderr || count.error}` };
  const unique = Number.parseInt(count.stdout.trim(), 10);
  if (!Number.isFinite(unique)) return { ok: false, reason: "rev-list output unparseable" };
  return unique === 0
    ? { ok: true, unique: 0 }
    : { ok: false, unique, reason: `${unique} commit(s) not in ${INTEGRATION_BRANCH}` };
}
