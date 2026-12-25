#!/usr/bin/env node
// Dev worktree lifecycle CLI: inventory, Cargo-target clean, worktree finish.
//
//   node scripts/dev-worktree.mjs status
//   node scripts/dev-worktree.mjs clean <path> [--apply]
//   node scripts/dev-worktree.mjs finish <path> [--apply]
//
// Dry-run by default; --apply performs the operation. Also exposed as
// `pnpm worktree:status`, `pnpm worktree:clean -- <path> [--apply]` and
// `pnpm worktree:finish -- <path> [--apply]`.
//
// The git worktree registry is the only source of truth for paths. Every
// destructive operation re-validates the single explicitly named path
// immediately before mutating and refuses on any ambiguity. This tool never
// prunes the registry, never deletes a branch, and never removes a worktree
// forcefully.

import fs from "node:fs";
import path from "node:path";
import {
  INTEGRATION_BRANCH,
  branchShortName,
  cargoConfigRedirectsTargetDir,
  collectRegistry,
  dirSizeKiB,
  formatSizeKiB,
  hasIndexLock,
  hasSymlinkComponent,
  headIsContainedInIntegration,
  isGitIgnored,
  isTracked,
  isWithin,
  linkedWorktreeGitdir,
  lstatOrNull,
  presentGitRedirects,
  processesUsingDir,
  processesWithCwdInside,
  runGit,
  sha256,
  unexpectedIgnoredPaths,
  worktreeStatus,
} from "./dev-worktree-lib.mjs";

const DANGEROUS_BASENAMES = new Set([".", "..", "/", "~", ""]);

// ---------------------------------------------------------------- usage ---

function usage(stream) {
  stream.write(
    [
      "Usage:",
      "  node scripts/dev-worktree.mjs status",
      "  node scripts/dev-worktree.mjs clean <path> [--apply]",
      "  node scripts/dev-worktree.mjs finish <path> [--apply]",
      "  pnpm worktree:status",
      "  pnpm worktree:clean -- <path> [--apply]",
      "  pnpm worktree:finish -- <path> [--apply]",
      "",
      "status   Read-only inventory of every registered worktree.",
      "clean    Remove only <path>/target (Cargo build output). Dry-run unless --apply.",
      "finish   Remove the worktree via `git worktree remove` (never --force,",
      "         never deletes the branch, never prunes). Dry-run unless --apply.",
      "",
      "The repo is discovered from the current directory via git; run inside",
      "any worktree of the repository whose worktrees you want to inspect.",
      "Any refusal exits non-zero and changes nothing.",
      "",
    ].join("\n"),
  );
}

// -------------------------------------------------------------- helpers ---

function fatal(message) {
  console.error(`error: ${message}`);
  process.exit(1);
}

function resolveOperatorPath(input) {
  const joined = path.isAbsolute(input) ? input : path.resolve(process.cwd(), input);
  return path.resolve(joined);
}

function isDangerousAlias(input) {
  if (typeof input !== "string" || input.trim() === "") return true;
  if (DANGEROUS_BASENAMES.has(input)) return true;
  if (input === "~" || input.startsWith("~/") || input.startsWith("~\\")) return true;
  const resolved = resolveOperatorPath(input);
  if (resolved === path.parse(resolved).root) return true;
  return false;
}

// A "." or "./" argument resolves to the caller's cwd. When that cwd is the
// primary worktree that is already refused as primary; when the cwd is any
// other worktree it is refused as "current", matching the rule that the
// operator's own checkout is never a destructive target.
function isCurrentCheckout(input) {
  if (input === "." || input === "./" || input === ".\\") return true;
  try {
    return fs.realpathSync(resolveOperatorPath(input)) === fs.realpathSync(process.cwd());
  } catch {
    return false;
  }
}

function linkedRegistryDir(commonDirReal, wtReal) {
  // <common>/worktrees/<name> is the admin dir registered for a linked tree.
  const base = path.join(commonDirReal, "worktrees");
  let names;
  try {
    names = fs.readdirSync(base);
  } catch {
    return null;
  }
  for (const name of names) {
    const dir = path.join(base, name);
    const gitdirFile = path.join(dir, "gitdir");
    const stat = lstatOrNull(gitdirFile);
    if (!stat || stat.isSymbolicLink() || !stat.isFile()) continue;
    const registered = fs.readFileSync(gitdirFile, "utf8").trim();
    const registeredWt = path.dirname(registered);
    let registeredReal = registeredWt;
    try {
      registeredReal = fs.realpathSync(registeredWt);
    } catch {
      registeredReal = path.resolve(registeredWt);
    }
    if (registeredReal === wtReal) return dir;
  }
  return null;
}

function cargoTargetInfo(wtReal) {
  const targetPath = path.join(wtReal, "target");
  const stat = lstatOrNull(targetPath);
  if (!stat) return { present: false, path: targetPath };
  return {
    present: true,
    path: targetPath,
    isSymlink: stat.isSymbolicLink(),
    isDirectory: stat.isDirectory(),
    sizeKiB: dirSizeKiB(targetPath),
  };
}

function nodeModulesInfo(wtReal) {
  const nmPath = path.join(wtReal, "node_modules");
  const stat = lstatOrNull(nmPath);
  if (!stat) return { present: false, path: nmPath };
  return {
    present: true,
    path: nmPath,
    isSymlink: stat.isSymbolicLink(),
    isDirectory: stat.isDirectory(),
    sizeKiB: dirSizeKiB(nmPath),
  };
}

function errorMessage(err) {
  return err instanceof Error ? err.message : String(err);
}

// ------------------------------------------------- eligibility (shared) ---

/**
 * Returns { reasons } where reasons lists every refusal found for entry.
 * `registry` is the collectRegistry() result. `options` limits the checks:
 *   { needClean, needContained, needNoIgnoredUserData, needIdle }
 */
function evaluateEligibility(registry, entry, status, idle, openHandles, options) {
  const reasons = [];
  const primary = registry.primary;
  const primaryReal = primary?.realpath ?? null;

  if (!entry) {
    reasons.push("path is not a registered worktree");
    return { reasons };
  }
  if (entry === primary || (primaryReal && entry.realpath === primaryReal)) {
    reasons.push("path is the primary (current) worktree");
    return { reasons };
  }
  if (entry.bare) reasons.push("entry is a bare repository");
  if (entry.detached || !entry.branch) reasons.push("entry is detached (no branch); refusing to guess ownership");
  if (entry.locked) reasons.push(`entry is locked by git (${entry.locked === true ? "locked" : entry.locked})`);
  if (entry.prunable) reasons.push(`entry is prunable/missing (${entry.prunable === true ? "prunable" : entry.prunable})`);
  if (!entry.exists) reasons.push("worktree path does not exist on disk");
  if (!entry.realpath) reasons.push("worktree path cannot be resolved (realpath failed)");

  if (entry.realpath && primaryReal) {
    if (path.dirname(entry.realpath) !== path.dirname(primaryReal)) {
      reasons.push(
        `path is not a sibling of the primary worktree (parent ${path.dirname(entry.realpath)} != ${path.dirname(primaryReal)})`,
      );
    }
    if (isWithin(entry.realpath, primaryReal) && entry.realpath !== primaryReal) {
      reasons.push("path is nested inside the primary worktree");
    }
    for (const other of registry.entries) {
      if (other === entry || !other.realpath) continue;
      if (isWithin(entry.realpath, other.realpath) && entry.realpath !== other.realpath) {
        reasons.push(`path is nested inside another registered worktree: ${other.path}`);
        break;
      }
    }
    if (hasSymlinkComponent(entry.path) || hasSymlinkComponent(entry.realpath)) {
      reasons.push("path (or a component of it) is a symlink");
    }
    const primaryStat = lstatOrNull(primaryReal);
    if (primaryStat?.isSymbolicLink()) reasons.push("primary worktree path itself is a symlink; refusing");
    if (entry.realpath.split(path.sep).includes(".pi-desktop")) {
      reasons.push("path lies under a .pi-desktop directory (product-managed worktree)");
    }
    if (isWithin(entry.realpath, registry.commonDirReal)) {
      reasons.push("path lies inside the git common dir");
    }
    if (isWithin(entry.realpath, path.join(registry.commonDirReal, "worktrees"))) {
      reasons.push("path lies inside the git worktrees admin dir");
    }
  }

  if (!entry.exists) return { reasons };

  const wtReal = entry.realpath;
  const gitdir = linkedWorktreeGitdir(wtReal);
  if (!gitdir) reasons.push("cannot locate the linked worktree gitdir (.git file missing/unreadable)");

  if (options.needClean) {
    if (!status) reasons.push("git status failed for this worktree");
    else {
      if (status.trackedChanges > 0) reasons.push(`worktree has ${status.trackedChanges} tracked change(s)`);
      if (status.untracked > 0) reasons.push(`worktree has ${status.untracked} untracked entr(ies)`);
    }
    if (gitdir && hasIndexLock(gitdir)) reasons.push("worktree index is locked (index.lock present)");
  }

  if (options.needContained) {
    if (!entry.head) reasons.push("no HEAD recorded for this worktree");
    else {
      const contained = headIsContainedInIntegration(entry.path, entry.head);
      if (!contained.ok) reasons.push(`HEAD is not contained in ${INTEGRATION_BRANCH}: ${contained.reason ?? ""}`.trim());
    }
  }

  if (options.needNoIgnoredUserData) {
    if (!status || !status.ignoredPaths) reasons.push("ignored-file listing failed; cannot prove there is no ignored user data");
    else {
      const unexpected = unexpectedIgnoredPaths(status.ignoredPaths);
      if (unexpected && unexpected.length > 0) {
        reasons.push(
          `ignored user data would be destroyed by remove: ${unexpected.slice(0, 8).join(", ")}${unexpected.length > 8 ? ", …" : ""}`,
        );
      }
    }
  }

  if (options.needIdle) {
    if (!idle || !idle.available) {
      reasons.push(`cannot reliably check for active processes (${idle?.reason ?? "unavailable"}); refusing`);
    } else if (idle.pids.length > 0) {
      reasons.push(`active process(es) with cwd inside the worktree: pid ${idle.pids.join(", ")}`);
    }
  }

  if (options.needNoOpenHandles) {
    if (!openHandles || !openHandles.available) {
      reasons.push(
        `cannot reliably check for open file handles (${openHandles?.reason ?? "unavailable"}); refusing`,
      );
    } else if (openHandles.pids.length > 0) {
      reasons.push(`active process(es) with open files in the worktree: pid ${openHandles.pids.join(", ")}`);
    }
  }

  return { reasons };
}

function findEntry(registry, operatorPath) {
  const resolved = resolveOperatorPath(operatorPath);
  let resolvedReal = null;
  try {
    resolvedReal = fs.realpathSync(resolved);
  } catch {
    resolvedReal = null;
  }
  const matches = registry.entries.filter((entry) => {
    if (entry.path === resolved) return true;
    if (resolvedReal && entry.realpath && entry.realpath === resolvedReal) return true;
    return false;
  });
  return { matches, resolved, resolvedReal };
}

// ---------------------------------------------------------------- status ---

function cmdStatus() {
  const redirects = presentGitRedirects();
  if (redirects.length > 0) {
    fatal(`refusing: git redirect environment variable(s) set: ${redirects.join(", ")}`);
  }
  let registry;
  try {
    registry = collectRegistry(process.cwd());
  } catch (err) {
    fatal(errorMessage(err));
  }
  const primary = registry.primary;
  const primaryReal = primary?.realpath ?? null;
  console.log(`primary: ${primary ? primary.path : "(none)"} [${primary ? (branchShortName(primary.branch) ?? "detached") : "-"}]`);
  console.log(`common-dir: ${registry.commonDirReal}`);
  console.log(`worktrees: ${registry.entries.length}`);
  console.log("");

  for (const entry of registry.entries) {
    const isPrimary = entry === primary;
    const branch = branchShortName(entry.branch) ?? (entry.detached ? "(detached)" : "(no branch)");
    console.log(`path: ${entry.path}`);
    console.log(`  branch: ${branch}${entry.head ? ` @ ${entry.head.slice(0, 12)}` : ""}${isPrimary ? " [primary]" : ""}`);
    const flags = [];
    if (entry.bare) flags.push("bare");
    if (entry.locked) flags.push(`locked${entry.locked === true ? "" : ` (${entry.locked})`}`);
    if (entry.prunable) flags.push(`prunable${entry.prunable === true ? "" : ` (${entry.prunable})`}`);
    if (!entry.exists) flags.push("missing");
    console.log(`  flags: ${flags.length > 0 ? flags.join(", ") : "none"}`);

    if (entry.exists && entry.realpath) {
      const st = worktreeStatus(entry.path);
      if (!st) {
        console.log("  status: ERROR (git status failed)");
      } else {
        const dirty = st.trackedChanges + st.untracked;
        console.log(
          `  status: ${dirty === 0 ? "clean" : `dirty (tracked ${st.trackedChanges}, untracked ${st.untracked})`}`,
        );
        if (st.ignoredPaths) {
          const unexpected = unexpectedIgnoredPaths(st.ignoredPaths);
          console.log(
            `  ignored: ${st.ignoredPaths.length} entr(ies)` +
              (unexpected.length > 0 ? ` — user data present: ${unexpected.slice(0, 5).join(", ")}` : " (build output only)"),
          );
        } else {
          console.log("  ignored: unknown (listing failed)");
        }
      }
      const target = cargoTargetInfo(entry.realpath);
      console.log(
        `  target (Cargo): ${target.present ? `${target.path} [${target.isSymlink ? "SYMLINK" : target.isDirectory ? formatSizeKiB(target.sizeKiB) : "not a directory"}]` : "absent"}`,
      );
      const nm = nodeModulesInfo(entry.realpath);
      console.log(
        `  node_modules: ${nm.present ? `${nm.path} [${nm.isSymlink ? "SYMLINK" : nm.isDirectory ? formatSizeKiB(nm.sizeKiB) : "not a directory"}]` : "absent"}`,
      );
      if (!isPrimary) {
        const idle = processesWithCwdInside(entry.realpath);
        const openHandles = processesUsingDir(entry.realpath);
        const eligibility = evaluateEligibility(registry, entry, st, idle, openHandles, {
          needClean: true,
          needContained: true,
          needNoIgnoredUserData: true,
          needIdle: true,
          needNoOpenHandles: true,
        });
        if (eligibility.reasons.length === 0) {
          console.log("  eligible: clean=yes finish=yes (no refusals)");
        } else {
          console.log(`  eligible: no — ${eligibility.reasons.join("; ")}`);
        }
      }
    } else {
      console.log("  status: missing/unresolvable");
      console.log("  eligible: no — not present on disk");
    }
    console.log("");
  }
}

// ------------------------------------------------------- plan validation ---

function planClean(registry, entryInput) {
  const { matches, resolved, resolvedReal } = findEntry(registry, entryInput);
  if (matches.length === 0) return { reasons: [`path is not a registered worktree: ${resolved}`] };
  if (matches.length > 1) return { reasons: [`path matches ${matches.length} registry entries (ambiguous)`] };
  const entry = matches[0];
  const status = entry.exists ? worktreeStatus(entry.path) : null;
  const idle = entry.exists && entry.realpath ? processesWithCwdInside(entry.realpath) : null;
  const { reasons } = evaluateEligibility(registry, entry, status, idle, null, {
    needClean: true,
    needContained: true,
    needNoIgnoredUserData: false,
    needIdle: true,
    needNoOpenHandles: false,
  });

  const wtReal = entry.realpath;
  let targetPlan = null;
  if (wtReal) {
    const targetPath = path.join(wtReal, "target");
    const stat = lstatOrNull(targetPath);
    if (!stat) {
      targetPlan = { present: false, path: targetPath };
    } else {
      targetPlan = { present: true, path: targetPath, isSymlink: stat.isSymbolicLink(), isDirectory: stat.isDirectory() };
      if (stat.isSymbolicLink()) reasons.push("target is a symlink; refusing");
      else if (!stat.isDirectory()) reasons.push("target exists but is not a directory; refusing");
      else if (hasSymlinkComponent(targetPath)) reasons.push("a component of the target path is a symlink; refusing");
      else if (!isGitIgnored(entry.path, "target")) reasons.push("target is not git-ignored in this worktree; refusing");
      else if (isTracked(entry.path, "target")) reasons.push("target is tracked by git; refusing");
      else if (cargoConfigRedirectsTargetDir(wtReal)) {
        reasons.push(`Cargo target dir is redirected by ${cargoConfigRedirectsTargetDir(wtReal)}; refusing`);
      } else {
        const using = processesUsingDir(fs.realpathSync(targetPath));
        if (!using.available) reasons.push(`cannot check for processes using target (${using.reason}); refusing`);
        else if (using.pids.length > 0) reasons.push(`active process(es) using target: pid ${using.pids.join(", ")}`);
      }
    }
  }
  return {
    reasons: [...new Set(reasons)],
    entry,
    resolved,
    resolvedReal,
    targetPlan,
  };
}

function planFinish(registry, entryInput) {
  const { matches, resolved, resolvedReal } = findEntry(registry, entryInput);
  if (matches.length === 0) return { reasons: [`path is not a registered worktree: ${resolved}`] };
  if (matches.length > 1) return { reasons: [`path matches ${matches.length} registry entries (ambiguous)`] };
  const entry = matches[0];
  const status = entry.exists ? worktreeStatus(entry.path) : null;
  const idle = entry.exists && entry.realpath ? processesWithCwdInside(entry.realpath) : null;
  const openHandles =
    entry.exists && entry.realpath ? processesUsingDir(entry.realpath) : null;
  const { reasons } = evaluateEligibility(registry, entry, status, idle, openHandles, {
    needClean: true,
    needContained: true,
    needNoIgnoredUserData: true,
    needIdle: true,
    needNoOpenHandles: true,
  });
  return { reasons: [...new Set(reasons)], entry, resolved, resolvedReal, status };
}

// ------------------------------------------------------------------ clean ---

function cmdClean(argv) {
  const apply = argv.includes("--apply");
  const positional = argv.filter((a) => a !== "--apply");
  if (positional.length !== 1) {
    console.error("error: clean requires exactly one <path> argument");
    usage(process.stderr);
    process.exit(2);
  }
  const input = positional[0];
  if (isCurrentCheckout(input)) fatal(`refusing the current checkout (primary/current): ${JSON.stringify(input)}`);
  if (isDangerousAlias(input)) fatal(`refusing dangerous path alias: ${JSON.stringify(input)}`);
  const redirects = presentGitRedirects();
  if (redirects.length > 0) fatal(`refusing: git redirect environment variable(s) set: ${redirects.join(", ")}`);

  let registry;
  try {
    registry = collectRegistry(process.cwd());
  } catch (err) {
    fatal(errorMessage(err));
  }
  const plan = planClean(registry, input);
  const targetPath = plan.targetPlan?.path ?? path.join(resolveOperatorPath(input), "target");

  if (plan.reasons.length > 0) {
    console.log(`clean: REFUSED for ${input}`);
    for (const reason of plan.reasons) console.log(`  - ${reason}`);
    process.exit(1);
  }
  if (!plan.targetPlan.present) {
    console.log(`clean: nothing to do (no target directory at ${targetPath})`);
    return;
  }

  console.log(`clean: target ${targetPath} [${formatSizeKiB(dirSizeKiB(targetPath))}]`);
  if (!apply) {
    console.log("clean: dry-run (pass --apply to remove this directory)");
    return;
  }

  // Re-validate immediately before mutation.
  let fresh;
  try {
    fresh = collectRegistry(process.cwd());
  } catch (err) {
    fatal(`re-validation failed (registry read): ${errorMessage(err)}`);
  }
  const replan = planClean(fresh, input);
  if (replan.reasons.length > 0) {
    console.log("clean: REFUSED at re-validation");
    for (const reason of replan.reasons) console.log(`  - ${reason}`);
    process.exit(1);
  }
  if (
    !replan.targetPlan.present ||
    replan.entry.realpath !== plan.entry.realpath ||
    replan.targetPlan.path !== plan.targetPlan.path
  ) {
    fatal("re-validation: target identity changed since planning; refusing");
  }
  const stat = lstatOrNull(replan.targetPlan.path);
  if (!stat || stat.isSymbolicLink() || !stat.isDirectory()) {
    fatal("re-validation: target is no longer a plain directory; refusing");
  }
  const confirmedReal = fs.realpathSync(replan.targetPlan.path);
  if (confirmedReal !== path.join(replan.entry.realpath, "target")) {
    fatal("re-validation: target realpath mismatch; refusing");
  }

  fs.rmSync(confirmedReal, { recursive: true, force: false });
  if (lstatOrNull(confirmedReal)) fatal(`clean: removal reported success but ${confirmedReal} still exists`);
  console.log(`clean: removed ${confirmedReal}`);
}

// ----------------------------------------------------------------- finish ---

function cmdFinish(argv) {
  const apply = argv.includes("--apply");
  const positional = argv.filter((a) => a !== "--apply");
  if (positional.length !== 1) {
    console.error("error: finish requires exactly one <path> argument");
    usage(process.stderr);
    process.exit(2);
  }
  const input = positional[0];
  if (isCurrentCheckout(input)) fatal(`refusing the current checkout (primary/current): ${JSON.stringify(input)}`);
  if (isDangerousAlias(input)) fatal(`refusing dangerous path alias: ${JSON.stringify(input)}`);
  const redirects = presentGitRedirects();
  if (redirects.length > 0) fatal(`refusing: git redirect environment variable(s) set: ${redirects.join(", ")}`);

  let registry;
  try {
    registry = collectRegistry(process.cwd());
  } catch (err) {
    fatal(errorMessage(err));
  }
  const plan = planFinish(registry, input);
  const entry = plan.entry;

  if (plan.reasons.length > 0) {
    console.log(`finish: REFUSED for ${input}`);
    for (const reason of plan.reasons) console.log(`  - ${reason}`);
    process.exit(1);
  }

  console.log(`finish: worktree ${entry.path} [${branchShortName(entry.branch) ?? "detached"} @ ${(entry.head ?? "").slice(0, 12)}]`);
  if (!apply) {
    console.log("finish: dry-run (pass --apply to run `git worktree remove`; the branch is kept)");
    return;
  }

  // Re-validate immediately before mutation, and pin HEAD + status hash.
  let fresh;
  try {
    fresh = collectRegistry(process.cwd());
  } catch (err) {
    fatal(`re-validation failed (registry read): ${errorMessage(err)}`);
  }
  const replan = planFinish(fresh, input);
  if (replan.reasons.length > 0) {
    console.log("finish: REFUSED at re-validation");
    for (const reason of replan.reasons) console.log(`  - ${reason}`);
    process.exit(1);
  }
  const freshEntry = replan.entry;
  if (freshEntry.realpath !== entry.realpath || freshEntry.head !== entry.head || freshEntry.branch !== entry.branch) {
    fatal("re-validation: worktree identity changed since planning; refusing");
  }
  // Pin against the status captured during planning (planFinish), not a
    // second fresh read: any drift between plan and re-validation refuses.
    if (!plan.status || !replan.status || sha256(replan.status.raw) !== sha256(plan.status.raw)) {
      fatal("re-validation: worktree status changed since planning; refusing");
    }
  const gitdir = linkedWorktreeGitdir(freshEntry.realpath);
  if (!gitdir) fatal("re-validation: cannot locate linked gitdir; refusing");
  const realGitdirRoot = path.join(fresh.commonDirReal, "worktrees");
  let gitdirReal;
  try {
    gitdirReal = fs.realpathSync(gitdir);
  } catch {
    fatal("re-validation: linked gitdir cannot be resolved; refusing");
  }
  if (!isWithin(gitdirReal, realGitdirRoot)) {
    fatal("re-validation: linked gitdir is outside the common-dir worktrees admin dir; refusing");
  }
  const registryDir = linkedRegistryDir(fresh.commonDirReal, freshEntry.realpath);
  if (!registryDir || fs.realpathSync(registryDir) !== gitdirReal) {
    fatal("re-validation: registry admin dir mismatch; refusing");
  }
  if (hasIndexLock(gitdirReal)) fatal("re-validation: index.lock present; refusing");

  const result = runGit(fresh.primary.path, ["worktree", "remove", freshEntry.realpath]);
  if (!result.ok) {
    fatal(`git worktree remove failed: ${result.stderr || result.error || `exit ${result.status}`}`);
  }
  if (lstatOrNull(freshEntry.realpath)) {
    fatal(`finish: remove reported success but ${freshEntry.realpath} still exists`);
  }
  console.log(`finish: removed ${freshEntry.path} (branch ${branchShortName(freshEntry.branch) ?? "(none)"} kept)`);
}

// ------------------------------------------------------------------- main ---

function main() {
  const [command, ...args] = process.argv.slice(2);
  // pnpm forwards a literal "--" separator (pnpm worktree:clean -- <path>),
  // so accept exactly one optional leading "--" after the subcommand.
  const rest = args[0] === "--" ? args.slice(1) : args;
  if (!command || command === "--help" || command === "-h" || command === "help") {
    usage(command ? process.stdout : process.stderr);
    process.exit(command ? 0 : 2);
  }
  if (command === "status") {
    if (rest.length > 0) {
      console.error(`error: status takes no arguments (got: ${rest.join(" ")})`);
      process.exit(2);
    }
    cmdStatus();
    return;
  }
  if (command === "clean") {
    cmdClean(rest);
    return;
  }
  if (command === "finish") {
    cmdFinish(rest);
    return;
  }
  console.error(`error: unknown command: ${command}`);
  usage(process.stderr);
  process.exit(2);
}

main();
