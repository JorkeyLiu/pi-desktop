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
import { spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const runner = join(root, "scripts/e2e-heavy-session.mjs");
const SELECTED = "apps/desktop/src/lib/session-transcript-updates.ts";

function runCheck(args) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn("node", [runner, "--check", "--mode", "light", ...args], { cwd: root });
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

test("CLI --check: single-file overlay records HEAD origin/hash for the selected path", async () => {
  const { code, parsed, err } = await runCheck(["--overlay-head-file", SELECTED]);
  assert.equal(code, 0, err);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.sourceOverlay.mode, "old-head-single-file");
  assert.equal(parsed.sourceOverlay.head, "91b01285247d45c2437f49a9854c227d2cb5253e");
  assert.deepEqual(parsed.sourceOverlay.selected, {
    path: SELECTED,
    origin: `git show HEAD:${SELECTED}`,
    sha256: "c525338557f8cb858c026d7fee9a41fb3e04ba0dd6095069288396a3a1b402fe",
    bytes: 11680,
  });
  assert.equal(parsed.checks.sourceOverlayError, null);
  // Default (no flag) stays overlay-free.
  const plain = await runCheck([]);
  assert.equal(plain.code, 0, plain.err);
  assert.equal(plain.parsed.sourceOverlay, null);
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
