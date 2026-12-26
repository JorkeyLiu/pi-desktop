#!/usr/bin/env node
/**
 * Failure-path verification for the heavy-session benchmark runner.
 *
 * Exercises real observable entries only:
 *   - CLI `--check` (valid light config passes its producer probe before any
 *     window; malformed mix is rejected non-zero before Electron launches)
 *   - the real producer module (malformed config throws; valid config is
 *     deterministic)
 *   - the pure budget evaluator / exit-code decision against fixed JSON
 *     shapes (over-budget + --assert-budgets => 2, measurement mode => 0;
 *     DOM coverage incomplete/eligible=0/missing => inconclusive, and
 *     --assert-budgets exits 2 rather than a conditional-sample green)
 *   - Electron main fault injection (`--inject-fault ...`): interval throw,
 *     unhandled rejection, and ready-timeout each exit non-zero with a
 *     structured result, reap the child/temp profile, and never hang.
 *   - F2 event-loss faults (drop-child-end / corrupt-child-usage /
 *     drop-hs-snapshot): the renderer's final store checks must catch every
 *     deliberately lost/corrupted generated event and exit non-zero.
 *
 * Run: node --test scripts/heavy-session-failure-paths.test.mjs
 * (Fault-injection runs use --mode quick only; they are not performance runs.)
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const runner = join(root, "scripts/e2e-heavy-session.mjs");
const scratch = process.env.PI_SCRATCH_DIR || tmpdir();
const testDir = mkdtempSync(join(scratch, "heavy-session-failure-paths-"));

function runCli(args, timeoutMs = 90_000) {
  return new Promise((resolvePromise, reject) => {
    const started = Date.now();
    const child = spawn(process.execPath, [runner, ...args], {
      cwd: root,
      env: { ...process.env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.once("error", (error) => {
      clearTimeout(killer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(killer);
      resolvePromise({ code, out, elapsedMs: Date.now() - started });
    });
  });
}

function resultLine(out) {
  const line = out.split(/\r?\n/).find((e) => e.startsWith("HEAVY_SESSION_RESULT "));
  return line ? JSON.parse(line.slice("HEAVY_SESSION_RESULT ".length)) : null;
}

test.after(() => rmSync(testDir, { recursive: true, force: true }));

test("--check --mode light passes producer probe (no window launched)", async () => {
  const { code, out } = await runCli(["--check", "--mode", "light"], 30_000);
  assert.equal(code, 0, out.slice(-2000));
  const payload = JSON.parse(out.split(/\r?\n/).find((e) => e.startsWith("HEAVY_SESSION_CHECK ")).slice("HEAVY_SESSION_CHECK ".length));
  assert.equal(payload.ok, true);
  assert.equal(payload.checks.producerProbe.ok, true);
  assert.equal(payload.checks.producerProbeError, null);
  // No-build fallback manifest + provenance seam hashes must both cover
  // every module extracted from heavy-session-renderer.tsx (shared
  // RENDERER_MODULE_FILES list in the runner), plus the entry itself.
  const rendererModules = [
    "scripts/e2e/heavy-session-renderer.tsx",
    "scripts/e2e/heavy-session-checks.ts",
    "scripts/e2e/heavy-session-events.ts",
    "scripts/e2e/heavy-session-finalize.ts",
    "scripts/e2e/heavy-session-records.ts",
    "scripts/e2e/heavy-session-sampler.ts",
    "scripts/e2e/heavy-session-surface.tsx",
    "scripts/e2e/heavy-session-visibility.ts",
  ];
  const seamHashes = payload.provenance?.sourceHashes ?? {};
  for (const rel of rendererModules) {
    assert.match(seamHashes[rel] ?? "", /^[0-9a-f]{64}$/, `provenance sourceHashes missing ${rel}`);
  }
  const manifestPaths = new Set((payload.sourceManifest?.files ?? []).map((f) => f.path));
  assert.equal(payload.sourceManifest?.generatedFrom, "explicit harness entries only (no build performed, e.g. --check)");
  assert.equal(payload.sourceManifest?.fileCount, manifestPaths.size);
  for (const rel of rendererModules.slice(1)) {
    assert.ok(manifestPaths.has(rel), `no-build sourceManifest missing ${rel}`);
    const entry = payload.sourceManifest.files.find((f) => f.path === rel);
    assert.match(entry.sha256, /^[0-9a-f]{64}$/);
    assert.ok(entry.bytes > 0);
    assert.equal(entry.sha256, seamHashes[rel], `manifest/seam hash drift for ${rel}`);
  }
  // Built CSS identity is preserved alongside the explicit entries.
  assert.ok(manifestPaths.has(payload.provenance?.builtCss?.path), "built CSS entry missing from manifest");
  assert.equal(payload.provenance?.builtCss?.path, payload.checks?.builtCss?.path);
});

test("--check rejects malformed mix non-zero before Electron", async () => {
  const { code, out } = await runCli(
    ["--check", "--mode", "quick", "--mix", "delta=60,task-start=0,task-snapshot=0,child-end=0"],
    30_000,
  );
  assert.equal(code, 1, out.slice(-2000));
  assert.match(out, /HEAVY_SESSION_CHECK/);
  assert.match(out, /must sum to 100/);
});

test("--check rejects unknown --inject-fault non-zero", async () => {
  const { code, out } = await runCli(["--check", "--mode", "quick", "--inject-fault", "bogus"], 30_000);
  assert.equal(code, 1, out.slice(-2000));
  assert.match(out, /--inject-fault must be one of/);
});

test("producer rejects malformed config and is deterministic when valid", () => {
  const require = createRequire(join(root, "package.json"));
  const { createProducer } = require(join(root, "scripts/e2e/heavy-session-producer.cjs"));
  const meta = {
    sessionId: "s",
    tailId: "t",
    chains: [{ root: "r", latestCallId: "c", latestDelegation: "d", latestDescription: "x" }],
  };
  assert.throws(() => createProducer({ seed: 1, deltaBytes: 64 }, meta), /config\.mix/);
  assert.throws(
    () => createProducer({ seed: 1, deltaBytes: 64, mix: { delta: 0, taskStart: 0, taskSnapshot: 0, childEnd: 0 } }, meta),
    /config\.mix/,
  );
  const cfg = { seed: 20260901, deltaBytes: 64, mix: { delta: 98, taskStart: 0, taskSnapshot: 1, childEnd: 1 }, concurrency: 1 };
  const a = createProducer(cfg, meta);
  const b = createProducer(cfg, meta);
  for (let i = 0; i < 8; i += 1) {
    const pa = a.next();
    const pb = b.next();
    assert.equal(pa.seq, i + 1);
    assert.equal(pa.kind, pb.kind);
    assert.equal(pa.token, pb.token);
  }
  assert.equal(a.terminal().seq, 9);
});

test("producer expectedFinalState records every child-end and every snapshot incl. hs-task (F2)", () => {
  const require = createRequire(join(root, "package.json"));
  const { createProducer } = require(join(root, "scripts/e2e/heavy-session-producer.cjs"));
  const meta = {
    sessionId: "s",
    tailId: "t",
    chains: [{ root: "r", latestCallId: "c", latestDelegation: "d", latestDescription: "x" }],
  };
  const cfg = { seed: 20260901, deltaBytes: 64, mix: { delta: 0, taskStart: 34, taskSnapshot: 33, childEnd: 33 }, concurrency: 4 };
  const p = createProducer(cfg, meta);
  for (let i = 0; i < 100; i += 1) p.next();
  const expected = p.expectedFinalState();
  // Every generated child-end is recorded for final store verification:
  // exact wire content (contains its token), exact usage, parent call.
  assert.equal(expected.childEnds.length, expected.counts["child-end"]);
  assert.ok(expected.childEnds.length > 0);
  for (const child of expected.childEnds) {
    assert.equal(typeof child.childId, "string");
    assert.ok(child.content.includes(child.token), `child-end seq=${child.seq} content must contain token`);
    assert.equal(child.usage.totalTokens, 360 + child.seq);
    assert.equal(child.usage.inputTokens, 300 + child.seq);
    assert.equal(typeof child.parentCallId, "string");
  }
  // Every snapshot actually generated has a final expected value, including
  // hs-task calls created by this run (not only historical targets).
  const snapKeys = Object.keys(expected.snapshots);
  assert.ok(snapKeys.some((k) => k.includes("-hs-task-")), `expected hs-task snapshot keys, got ${snapKeys.join(",")}`);
  for (const [callId, snap] of Object.entries(expected.snapshots)) {
    assert.equal(typeof snap.turns, "number", `${callId} turns`);
    assert.equal(typeof snap.toolCalls, "number", `${callId} toolCalls`);
  }
});

test("producer snapshot predicate uses chain-sum reference model, envelope stays segment-level", () => {
  const require = createRequire(join(root, "package.json"));
  const { createProducer } = require(join(root, "scripts/e2e/heavy-session-producer.cjs"));
  // Fixture-known chain: segments s0/s1 baseline turns 7/8, latest s2 base 9.
  const meta = {
    sessionId: "s",
    tailId: "t",
    chains: [{
      root: "r",
      latestCallId: "s2",
      latestDelegation: "r-2",
      latestDescription: "Continuation 0.2",
      title: "Chain 0 audit",
      segments: [
        { callId: "s0", turns: 7, toolCalls: 9, contextTokens: 51200, usageTotalTokens: 4500 },
        { callId: "s1", turns: 8, toolCalls: 10, contextTokens: 51200, usageTotalTokens: 4500 },
        { callId: "s2", turns: 9, toolCalls: 11, contextTokens: 51200, usageTotalTokens: 4500 },
      ],
    }],
  };
  const cfg = { seed: 7, deltaBytes: 64, mix: { delta: 0, taskStart: 0, taskSnapshot: 100, childEnd: 0 }, concurrency: 1 };
  const p = createProducer(cfg, meta);
  const first = p.next();
  const second = p.next();
  // Chain-level display: 7 + 8 + segment(100) = 115, then 7 + 8 + 101 = 116.
  assert.equal(first.kind, "task-snapshot");
  assert.equal(first.expectText, "Turns 115");
  assert.equal(second.expectText, "Turns 116");
  // Segment-level wire/store figures unchanged:
  assert.equal(first.envelope.event.result.details.turns, 100);
  assert.equal(second.envelope.event.result.details.turns, 101);
  assert.equal(first.envelope.event.result.details.toolCalls, 200);
});

test("budget evaluator + exitCodeFor: fixed JSON, over-budget/inconclusive asserted => 2 (F3 fail-closed)", async () => {
  const { evaluateBudgets, exitCodeFor, BUDGETS } = await import(runner);
  assert.equal(BUDGETS.provisional, true);
  const timing = { emitEndWallMs: 1_000_000, finalAckWallMs: 1_000_299, terminalEmittedWallMs: 1_000_000 };
  const mk = (cardVisible) => ({
    renderer: {
      stages: { cardVisible },
      terminalUi: { status: "MEASURED", emittedToUiCommitMs: 100, emittedToHandlerMs: 10, emittedToTerminalStoreMs: 12 },
      drainedAtWallMs: 1_000_163,
    },
    timing,
  });
  // Complete coverage, effective p95 over budget => fail (asserted => 2,
  // measurement => 0); drain/terminal unaffected.
  const overBudget = evaluateBudgets(mk({
    domEligible: 10, domObserved: 10, domSupersededCovered: 0, domUncovered: 0,
    emittedToDomVisibleMs: { p95Ms: 2_557 }, emittedToEffectiveDomVisibleMs: { p95Ms: 2_557 },
  }));
  assert.equal(overBudget.cardDomVisibleP95.pass, false);
  assert.equal(overBudget.cardDomVisibleP95.valueMs, 2_557);
  assert.equal(overBudget.cardDomVisibleP95.effectiveP95Ms, 2_557);
  assert.equal(overBudget.cardDomVisibleP95.eligible, 10);
  assert.equal(overBudget.drain.pass, true);
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: overBudget, assertBudgets: true }), 2);
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: overBudget, assertBudgets: false }), 0);
  assert.equal(exitCodeFor({ ok: false, budgetEvaluation: overBudget, assertBudgets: true }), 1);
  assert.equal(exitCodeFor({ ok: false, budgetEvaluation: overBudget, assertBudgets: false }), 1);
  // Complete coverage, under budget => pass (asserted => 0).
  const underBudget = evaluateBudgets(mk({
    domEligible: 10, domObserved: 10, domSupersededCovered: 0, domUncovered: 0,
    emittedToDomVisibleMs: { p95Ms: 30 }, emittedToEffectiveDomVisibleMs: { p95Ms: 30 },
  }));
  assert.equal(underBudget.cardDomVisibleP95.pass, true);
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: underBudget, assertBudgets: true }), 0);
  // Incomplete coverage (3 uncovered) => inconclusive: the observed-only p95
  // must not green the gate. Measurement preserves data (0); asserted =&gt; 2.
  const incomplete = evaluateBudgets(mk({
    domEligible: 10, domObserved: 7, domSupersededCovered: 0, domUncovered: 3,
    emittedToDomVisibleMs: { p95Ms: 90 }, emittedToEffectiveDomVisibleMs: { p95Ms: 100 },
  }));
  assert.equal(incomplete.cardDomVisibleP95.status, "inconclusive");
  assert.equal(incomplete.cardDomVisibleP95.pass, null);
  assert.equal(incomplete.cardDomVisibleP95.valueMs, null);
  assert.equal(incomplete.cardDomVisibleP95.observedOnlyP95Ms, 90);
  assert.equal(incomplete.cardDomVisibleP95.effectiveP95Ms, 100);
  assert.equal(incomplete.cardDomVisibleP95.uncovered, 3);
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: incomplete, assertBudgets: true }), 2);
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: incomplete, assertBudgets: false }), 0);
  // Zero eligible events => inconclusive, never a 0ms pseudo-green.
  const zeroEligible = evaluateBudgets(mk({
    domEligible: 0, domObserved: 0, domSupersededCovered: 0, domUncovered: 0,
    emittedToDomVisibleMs: { p95Ms: null }, emittedToEffectiveDomVisibleMs: { p95Ms: null },
  }));
  assert.equal(zeroEligible.cardDomVisibleP95.status, "inconclusive");
  assert.equal(zeroEligible.cardDomVisibleP95.pass, null);
  assert.equal(zeroEligible.cardDomVisibleP95.valueMs, null);
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: zeroEligible, assertBudgets: true }), 2);
  // Missing cardVisible entirely (old-shape JSON) => inconclusive, not pass.
  const missing = evaluateBudgets({ renderer: {}, calibration: { offsetMs: 0 }, timing });
  assert.equal(missing.cardDomVisibleP95.status, "inconclusive");
  assert.equal(missing.cardDomVisibleP95.pass, null);
  assert.equal(exitCodeFor({ ok: true, budgetEvaluation: missing, assertBudgets: true }), 2);
});

for (const [fault, pattern, extra] of [
  ["interval-throw", /injected fault: interval throw/, []],
  ["unhandled-rejection", /injected fault: unhandled rejection/, []],
  ["hang-ready", /renderer ready timeout/, ["--startup-timeout-ms", "2000"]],
]) {
  test(`Electron main fault "${fault}" => structured non-zero exit, child/temp reaped`, async () => {
    const jsonPath = join(testDir, `${fault}.json`);
    const { code, out, elapsedMs } = await runCli(
      ["--mode", "quick", "--inject-fault", fault, ...extra, "--json", jsonPath],
      60_000,
    );
    assert.notEqual(code, 0, `expected non-zero exit, got ${code}\n${out.slice(-2000)}`);
    assert.ok(elapsedMs < 55_000, `fault run took ${elapsedMs}ms (possible hang)`);
    const result = resultLine(out);
    const json = existsSync(jsonPath) ? JSON.parse(readFileSync(jsonPath, "utf8")) : null;
    const failuresText = JSON.stringify(result?.failures ?? json?.failures ?? []) + out;
    assert.match(failuresText, pattern);
    // Structured failure in the JSON artifact, not a bare "no result line".
    assert.ok(json, "expected JSON artifact");
    assert.equal(json.ok, false);
    assert.ok(Array.isArray(json.failures) && json.failures.length > 0);
    const tempProfileDir = json.runnerEnvironment?.tempProfileDir ?? json.tempProfileDir;
    if (tempProfileDir) {
      assert.equal(existsSync(tempProfileDir), false, `temp profile not reaped: ${tempProfileDir}`);
    }
  });
}

// F2: deliberately lost/corrupted generated events must be caught by the
// renderer's final store checks (real production store), exiting non-zero.
// Mix guarantees child-ends, task-starts and snapshots on hs-task calls.
for (const [fault, pattern] of [
  ["drop-child-end", /child-end seq=\d+ id=[^:]+: child-end row missing in store/],
  ["corrupt-child-usage", /child-end seq=\d+ id=[^:]+: usage mismatch/],
  ["drop-hs-snapshot", /snapshot mismatch for \S+-hs-task-\d+: store turns=/],
]) {
  test(`Electron F2 fault "${fault}" => store check catches lost/corrupted event, non-zero exit`, async () => {
    const jsonPath = join(testDir, `${fault}.json`);
    const { code, out, elapsedMs } = await runCli(
      [
        "--mode", "quick",
        "--mix", "delta=60,task-start=10,task-snapshot=20,child-end=10",
        "--events", "200",
        "--inject-fault", fault,
        "--drain-timeout-ms", "8000",
        "--json", jsonPath,
      ],
      60_000,
    );
    assert.notEqual(code, 0, `expected non-zero exit, got ${code}\n${out.slice(-2000)}`);
    assert.ok(elapsedMs < 55_000, `fault run took ${elapsedMs}ms (possible hang)`);
    assert.ok(existsSync(jsonPath), "expected JSON artifact");
    const json = JSON.parse(readFileSync(jsonPath, "utf8"));
    assert.equal(json.ok, false);
    const failuresText = JSON.stringify(json.failures ?? []) + JSON.stringify(json.renderer?.childChecks?.failures ?? []) + out;
    assert.match(failuresText, pattern);
  });
}

test("Electron quick measurement reports DOM coverage denominator and gate basis (F3)", async () => {
  const jsonPath = join(testDir, "coverage-quick.json");
  const { code, out } = await runCli(["--mode", "quick", "--json", jsonPath], 60_000);
  assert.equal(code, 0, out.slice(-2000));
  const json = JSON.parse(readFileSync(jsonPath, "utf8"));
  assert.equal(json.ok, true);
  const card = json.renderer.stages.cardVisible;
  assert.ok(card.domEligible > 0, `domEligible=${card.domEligible}`);
  assert.equal(typeof card.domUncovered, "number");
  assert.ok(card.emittedToEffectiveDomVisibleMs, "effective-basis stats present");
  assert.equal(json.budgetEvaluation.cardDomVisibleP95.eligible, card.domEligible);
  assert.equal(json.budgetEvaluation.cardDomVisibleP95.uncovered, card.domUncovered);
  // With the chain-sum reference model, quick must fully observe: zero
  // uncovered and a pass/fail (never inconclusive) gate on the full
  // denominator. Inconclusive-on-incomplete-coverage remains fail-closed in
  // the evaluator unit tests above; it must not be the quick steady state.
  assert.equal(card.domUncovered, 0, `quick domUncovered=${card.domUncovered} (unobserved=${card.domUnobserved})`);
  assert.notEqual(json.budgetEvaluation.cardDomVisibleP95.status, "inconclusive");
  assert.equal(typeof json.budgetEvaluation.cardDomVisibleP95.valueMs, "number");
});

test("overlay delta classification: modified vs added/newOnly vs unsupported (pure, no Electron)", async () => {
  const { classifyOverlayDelta, overlayBundleVerify } = await import(runner);
  const cls = classifyOverlayDelta(
    [
      "M", "apps/desktop/src/lib/changed.ts",
      "M", "apps/desktop/test/not-production.mjs",
      "A", "apps/desktop/src/lib/staged-new.ts",
      "D", "apps/desktop/src/lib/deleted.ts",
      "R100", "apps/desktop/src/lib/old-name.ts", "apps/desktop/src/lib/new-name.ts",
      "M", "packages/shared/src/changed.ts",
    ],
    ["apps/desktop/src/lib/untracked-new.ts", "apps/desktop/test/new-test.mjs"],
  );
  assert.deepEqual(cls.modified, ["apps/desktop/src/lib/changed.ts", "packages/shared/src/changed.ts"]);
  assert.deepEqual(cls.added, [
    { path: "apps/desktop/src/lib/staged-new.ts", origin: "git-added" },
    { path: "apps/desktop/src/lib/untracked-new.ts", origin: "untracked" },
  ]);
  assert.deepEqual(cls.unsupported.map((u) => `${u.status}:${u.path}`), [
    "D:apps/desktop/src/lib/deleted.ts",
    "R100:apps/desktop/src/lib/old-name.ts",
  ]);

  const record = {
    files: [{ path: "apps/desktop/src/lib/changed.ts" }, { path: "apps/desktop/src/components/workpanel/SubagentTranscriptTab.tsx" }],
    coverage: {
      enumeratedPaths: ["apps/desktop/src/lib/changed.ts", "apps/desktop/src/components/workpanel/SubagentTranscriptTab.tsx"],
      addedPaths: ["apps/desktop/src/lib/untracked-new.ts"],
    },
    newOnly: [{ path: "apps/desktop/src/lib/untracked-new.ts", origin: "untracked", headSha256: null }],
  };
  // Old graph never loads the newOnly helper (e.g. HEAD app-store does not
  // import it yet): lawful oldAbsentNotLoaded, still passes; Tab-like
  // modified-but-unloaded stays a separate notLoaded report.
  const absent = overlayBundleVerify(record, ["apps/desktop/src/lib/changed.ts"]);
  assert.equal(absent.pass, true);
  assert.deepEqual(absent.newOnlyOldAbsentNotLoaded, ["apps/desktop/src/lib/untracked-new.ts"]);
  assert.deepEqual(absent.newOnlyLoadedInBundle, []);
  assert.deepEqual(absent.notLoadedInBundle, ["apps/desktop/src/components/workpanel/SubagentTranscriptTab.tsx"]);
  // Old graph actually loads the newOnly module: baseline polluted by new
  // code, hard failure.
  const polluted = overlayBundleVerify(record, ["apps/desktop/src/lib/changed.ts", "apps/desktop/src/lib/untracked-new.ts"]);
  assert.equal(polluted.pass, false);
  assert.deepEqual(polluted.newOnlyLoadedInBundle, ["apps/desktop/src/lib/untracked-new.ts"]);
  // Loaded modified path missing from the overlay record: uncovered.
  const uncovered = overlayBundleVerify(
    { files: [], coverage: { enumeratedPaths: ["apps/desktop/src/lib/changed.ts"] } },
    ["apps/desktop/src/lib/changed.ts"],
  );
  assert.equal(uncovered.pass, false);
  assert.deepEqual(uncovered.uncoveredDelta, ["apps/desktop/src/lib/changed.ts"]);
});
