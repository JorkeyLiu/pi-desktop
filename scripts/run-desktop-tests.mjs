#!/usr/bin/env node
// Desktop package test entry. Normal mode runs the parallel suite via a
// single extglob (so the Windows CreateProcess limit is never approached),
// then runs chat-links-performance.test.mjs alone so its p95 is measured
// without parallel load; both steps go through the bounded run-node-tests
// owner and neither masks the other's exit. Targeted mode (any explicit
// file arguments) runs exactly those files once, with no suite/perf co-run.
import { spawnSync } from "node:child_process";
import { constants } from "node:os";
import { globSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPTS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_DIR = join(SCRIPTS_DIR, "..", "apps", "desktop");
const TEST_DIR = join(DESKTOP_DIR, "test");
const OWNER = join(SCRIPTS_DIR, "run-node-tests.mjs");
const PERFORMANCE_TEST = "chat-links-performance.test.mjs";
const SUITE_GLOB = "test/!(chat-links-performance).test.mjs";
// Owner flags are only recognised before the owner's test args begin, and
// Node test flags only take effect before positional files, so both kinds
// are hoisted ahead of the files the runner receives.
const OWNER_VALUE_FLAGS = new Set(["--timeout-ms", "--kill-after-ms"]);
const NODE_VALUE_FLAGS = new Set([
  "--test-concurrency", "--test-coverage-branches", "--test-coverage-exclude",
  "--test-coverage-functions", "--test-coverage-include", "--test-coverage-lines",
  "--test-global-setup", "--test-isolation", "--experimental-test-isolation",
  "--test-name-pattern", "--test-reporter", "--test-reporter-destination",
  "--test-rerun-failures", "--test-shard", "--test-skip-pattern", "--test-timeout",
]);

function classify(argv) {
  const ownerFlags = [], nodeFlags = [], files = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") continue; // pnpm separator, not Node semantics: we rebuild argv
    if (arg === "--test") continue;
    const eq = arg.indexOf("=");
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    const isValueFlag = OWNER_VALUE_FLAGS.has(name) || NODE_VALUE_FLAGS.has(name);
    if (!arg.startsWith("-")) { files.push(arg); continue; }
    const bucket = OWNER_VALUE_FLAGS.has(name) ? ownerFlags : nodeFlags;
    bucket.push(arg);
    if (isValueFlag && eq < 0 && i + 1 < argv.length) bucket.push(argv[++i]);
  }
  return { ownerFlags, nodeFlags, files };
}

function runOwner(args) {
  const result = spawnSync(process.execPath, [OWNER, ...args], {
    cwd: DESKTOP_DIR, env: process.env, stdio: "inherit",
  });
  if (result.error) {
    console.error(`[run-desktop-tests] failed to launch ${OWNER}: ${result.error.message}`);
    return 1;
  }
  if (result.signal) return 128 + (constants.signals[result.signal] ?? 0);
  return result.status ?? 1;
}

const { ownerFlags, nodeFlags, files } = classify(process.argv.slice(2));
if (files.length > 0) {
  process.exit(runOwner([...ownerFlags, "--test", ...nodeFlags, ...files]));
}
// Fall back to the explicit list only where extglob is unavailable, so the
// exclusion holds even then (the glob path is verified against the tree).
const globbed = globSync(SUITE_GLOB, { cwd: DESKTOP_DIR });
const suiteArgs = globbed.length > 0 && !globbed.includes(`test/${PERFORMANCE_TEST}`)
  ? [SUITE_GLOB]
  : readdirSync(TEST_DIR).filter((n) => n.endsWith(".test.mjs") && n !== PERFORMANCE_TEST)
      .sort().map((n) => `test/${n}`);
if (suiteArgs.length === 0) process.exit(2);
let exitCode = runOwner([...ownerFlags, "--test", ...nodeFlags, ...suiteArgs]);
const performanceCode = runOwner([...ownerFlags, "--test", ...nodeFlags, `test/${PERFORMANCE_TEST}`]);
if (exitCode === 0) exitCode = performanceCode;
process.exit(exitCode);
