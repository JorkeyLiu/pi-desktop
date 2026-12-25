#!/usr/bin/env node
/**
 * Focused verification for `--overlay-head-file <path>` (single-file
 * before-arm overlay) in scripts/e2e-heavy-session.mjs.
 *
 * Contracts under test (pure + real CLI `--check`; no Electron, no build):
 *   - exactly one workspace-relative production-source path is accepted;
 *     traversal, absolute/external, docs/test/script/secret paths, a
 *     missing value, and a repeated flag fail closed;
 *   - `--overlay-head` and `--overlay-head-file` conflict with a clear
 *     error; `--overlay-head` behavior itself is preserved;
 *   - the overlay record carries the selected path's HEAD origin/hash, and
 *     the post-build verifier fails closed when the selected file is not
 *     actually consumed by the bundle.
 *
 * Run: node --test scripts/heavy-session-single-file-overlay.test.mjs
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const runner = join(root, "scripts/e2e-heavy-session.mjs");
const SELECTED = "apps/desktop/src/lib/session-transcript-updates.ts";

function runCheck(args, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("node", [opts.runner ?? runner, "--check", "--mode", "light", ...args], { cwd: opts.cwd ?? root });
    let out = "";
    let err = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (code) => {
      clearTimeout(timer);
      const m = out.match(/HEAVY_SESSION_CHECK (.+)/);
      resolvePromise({ code, out, err, parsed: m ? JSON.parse(m[1]) : null });
    });
  });
}

test("overlay selection parser: modes, conflict, exactly-one value", async () => {
  const { parseOverlaySelection } = await import(runner);
  assert.equal(typeof parseOverlaySelection, "function");
  assert.deepEqual(parseOverlaySelection([]), { mode: "none" });
  assert.deepEqual(parseOverlaySelection(["--overlay-head"]), { mode: "all-head" });
  assert.deepEqual(parseOverlaySelection(["--overlay-head-file", SELECTED]), {
    mode: "single-file",
    path: SELECTED,
  });
  for (const [argv, pattern] of [
    [["--overlay-head", "--overlay-head-file", SELECTED], /mutually exclusive/],
    [["--overlay-head-file"], /requires a workspace-relative/],
    [["--overlay-head-file", "--json", "x.json"], /requires a workspace-relative/],
    [["--overlay-head-file", SELECTED, "--overlay-head-file", SELECTED], /exactly one/],
  ]) {
    assert.throws(() => parseOverlaySelection(argv), pattern, JSON.stringify(argv));
  }
});

test("single-file path validation: production sources only, no traversal/external/secret surface", async () => {
  const { validateSingleFileOverlayPath } = await import(runner);
  assert.equal(typeof validateSingleFileOverlayPath, "function");
  for (const ok of [
    "apps/desktop/src/lib/session-transcript-updates.ts",
    "apps/desktop/src/components/Foo.tsx",
    "packages/shared/src/index.ts",
    "packages/i18n/src/index.ts",
  ]) assert.equal(validateSingleFileOverlayPath(ok), ok);
  for (const bad of [
    "",
    "../outside.ts",
    "apps/desktop/src/lib/../../secret.ts",
    "apps/desktop/src//lib/a.ts",
    "/Users/someone/apps/desktop/src/lib/a.ts",
    "C:/absolute/a.ts",
    "/etc/passwd",
    "apps/desktop/src/lib\\win.ts",
    "docs/performance/heavy-session-validation.md",
    "scripts/e2e-heavy-session.mjs",
    "scripts/e2e/heavy-session-producer.cjs",
    "apps/desktop/test/foo.mjs",
    "apps/desktop/src/lib/__tests__/foo.ts",
    "apps/desktop/src/lib/foo.test.ts",
    "apps/desktop/src/lib/foo.spec.tsx",
    ".env",
    "apps/desktop/src/lib/.env",
    "apps/desktop/src/lib/a.css",
    "crates/host-core/src/rpc/mod.rs",
    "apps/desktop/out/renderer/assets/index.js",
    "node_modules/react/index.js",
  ]) {
    assert.throws(() => validateSingleFileOverlayPath(bad), /overlay-head-file/, bad);
  }
});

test("single-file bundle verification: consumed selected file passes, unconsumed fails closed", async () => {
  const { overlayBundleVerify } = await import(runner);
  const record = {
    mode: "old-head-single-file",
    files: [{ path: SELECTED, sha256: "c5253385", bytes: 11680, source: `git show HEAD:${SELECTED}` }],
    coverage: { enumeratedPaths: [SELECTED], addedPaths: [] },
    newOnly: [],
  };
  const consumed = overlayBundleVerify(record, ["apps/desktop/src/lib/other.ts", SELECTED]);
  assert.equal(consumed.pass, true);
  assert.deepEqual(consumed.loadedInBundle, [SELECTED]);
  assert.equal(consumed.selectedConsumed, true);
  // Selected file never enters the bundle: the before arm would silently be
  // the after arm, so verification must fail closed.
  const unconsumed = overlayBundleVerify(record, ["apps/desktop/src/lib/other.ts"]);
  assert.equal(unconsumed.pass, false);
  assert.equal(unconsumed.selectedConsumed, false);
});

test("CLI --check (synthetic git repo): overlay records synthetic HEAD hash/bytes/diff scope; byte-identical selection refused", async () => {
  // Isolated synthetic repo: the real checkout's HEAD file may itself be
  // byte-identical to HEAD (correctly refused), so success is proven here
  // against a committed synthetic HEAD with worktree modifications.
  // realpath: runner's main guard compares import.meta.url with argv[1],
  // which differ when tmpdir is a symlinked prefix (e.g. /var -> /private/var).
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "heavy-session-overlay-")));
  try {
    const git = (args) => execFileSync("git", ["-C", tmp, ...args], { encoding: "utf8" }).trim();
    const OTHER = "apps/desktop/src/lib/other.ts";
    const headSelected = 'export const syntheticSelected = "head";\n';
    const headOther = 'export const syntheticOther = "head";\n';
    const selectedAbs = join(tmp, SELECTED);
    const otherAbs = join(tmp, OTHER);
    mkdirSync(dirname(selectedAbs), { recursive: true });
    writeFileSync(selectedAbs, headSelected);
    writeFileSync(otherAbs, headOther);
    git(["init", "-q"]);
    git(["config", "user.email", "synthetic@example.invalid"]);
    git(["config", "user.name", "synthetic"]);
    git(["config", "commit.gpgsign", "false"]);
    git(["add", "--", SELECTED, OTHER]);
    git(["commit", "-qm", "synthetic-head"]);
    const head = git(["rev-parse", "HEAD"]);
    const expectedSha256 = createHash("sha256").update(headSelected, "utf8").digest("hex");
    const expectedBytes = Buffer.byteLength(headSelected, "utf8");
    // Runner + its --check-time dependencies, copied into the synthetic root
    // (the runner derives its root from its own location).
    const syntheticRunner = join(tmp, "scripts/e2e-heavy-session.mjs");
    for (const rel of [
      "scripts/e2e-heavy-session.mjs",
      "scripts/e2e/boot.mjs",
      "scripts/e2e/heavy-session-config.mjs",
      "scripts/e2e/heavy-session-producer.cjs",
    ]) {
      mkdirSync(dirname(join(tmp, rel)), { recursive: true });
      copyFileSync(join(root, rel), join(tmp, rel));
    }
    mkdirSync(join(tmp, "packages/agent-runtime"), { recursive: true });
    writeFileSync(join(tmp, "packages/agent-runtime/package.json"), '{"private":true}\n');
    if (existsSync(join(root, "node_modules"))) {
      symlinkSync(join(root, "node_modules"), join(tmp, "node_modules"), "dir");
    }
    const electronName = process.platform === "win32" ? "electron.exe" : "electron";
    const electronDir = join(tmp, "apps/desktop/node_modules/electron");
    mkdirSync(join(electronDir, "dist"), { recursive: true });
    writeFileSync(join(electronDir, "path.txt"), `${electronName}\n`);
    writeFileSync(join(electronDir, "dist", electronName), "");
    mkdirSync(join(tmp, "apps/desktop/out/renderer/assets"), { recursive: true });
    writeFileSync(join(tmp, "apps/desktop/out/renderer/assets/index-synthetic.css"), "x{}\n");
    // Worktree delta on both files; only SELECTED is overlaid.
    writeFileSync(selectedAbs, 'export const syntheticSelected = "worktree";\n');
    writeFileSync(otherAbs, 'export const syntheticOther = "worktree";\n');
    const opts = { runner: syntheticRunner, cwd: tmp };
    const { code, parsed, err } = await runCheck(["--overlay-head-file", SELECTED], opts);
    assert.equal(code, 0, err);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.sourceOverlay.mode, "old-head-single-file");
    assert.equal(parsed.sourceOverlay.head, head);
    assert.deepEqual(parsed.sourceOverlay.selected, {
      path: SELECTED,
      origin: `git show HEAD:${SELECTED}`,
      sha256: expectedSha256,
      bytes: expectedBytes,
    });
    assert.deepEqual(parsed.sourceOverlay.files, [
      { path: SELECTED, sha256: expectedSha256, bytes: expectedBytes, source: `git show HEAD:${SELECTED}` },
    ]);
    const coverage = parsed.sourceOverlay.coverage;
    assert.deepEqual(coverage.enumeratedPaths, [SELECTED]);
    assert.deepEqual(coverage.fullDeltaPaths, [OTHER, SELECTED]);
    assert.deepEqual(coverage.otherModifiedPaths, [OTHER]);
    assert.deepEqual(coverage.uncovered, []);
    assert.deepEqual(coverage.extra, []);
    assert.equal(parsed.checks.sourceOverlayError, null);
    // Same content as HEAD: no before/after delta, must fail closed.
    writeFileSync(selectedAbs, headSelected);
    const same = await runCheck(["--overlay-head-file", SELECTED], opts);
    assert.notEqual(same.code, 0, same.err);
    assert.equal(same.parsed.ok, false);
    assert.equal(same.parsed.sourceOverlay, null);
    assert.match(String(same.parsed.checks?.sourceOverlayError ?? ""), /byte-identical to HEAD/);
    // Default (no flag) stays overlay-free.
    const plain = await runCheck([]);
    assert.equal(plain.code, 0, plain.err);
    assert.equal(plain.parsed.sourceOverlay, null);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("CLI --check: conflict / traversal / non-production selections fail closed before any window", async () => {
  for (const [args, pattern] of [
    [["--overlay-head", "--overlay-head-file", SELECTED], /mutually exclusive/],
    [["--overlay-head-file", "../etc/passwd"], /overlay-head-file/],
    [["--overlay-head-file", "docs/performance/heavy-session-validation.md"], /overlay-head-file/],
    [["--overlay-head-file", SELECTED, "--overlay-head-file", SELECTED], /exactly one/],
    [["--overlay-head-file"], /requires a workspace-relative/],
  ]) {
    const { code, parsed } = await runCheck(args);
    assert.notEqual(code, 0, JSON.stringify(args));
    assert.equal(parsed.ok, false, JSON.stringify(args));
    assert.match(String(parsed.error ?? parsed.checks?.sourceOverlayError ?? ""), pattern, JSON.stringify(args));
  }
});
