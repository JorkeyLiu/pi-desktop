#!/usr/bin/env node
/**
 * Renderer retention + tool-payload probe (standalone, reusable).
 *
 * Measures, in a real isolated AppShell (built Electron + Release host,
 * synthetic data only):
 *  1. Many-session retention: seed N>=22 sessions through the public host
 *     (`seedSession`), visit each via `driver.selectSession`, verify the
 *     selected session renders in the *visible* transcript pane, and
 *     sample the gated `window.__PI_WORKING_SET__` scalars
 *     (session-transcript cache entries/rows, retained panes/rows, active
 *     rows) after every visit, then revisit the first session.
 *  2. Tool payload cost: two sessions with identical row counts whose only
 *     difference is one main-scope tool result (default 1 KiB vs 1 MiB).
 *     For each, measure renderer-side serialized sizes of the full
 *     `sessionGet` result vs the bounded main-window read the switch path
 *     uses (`BOUNDED_READ` below), and verify the tool row renders in the
 *     visible pane.
 *
 * Byte figures are `JSON.stringify(sessionGet result data)` lengths
 * measured inside the renderer — serialized result sizes, never claimed
 * as IPC/wire transfer bytes, and never inferred from row counts.
 *
 * Heap figures come from `performance.memory` (the taskflow driver does
 * not expose raw CDP `send`, so `Runtime.getHeapUsage` is unavailable);
 * treat them as GC-noisy directional evidence, never exact bytes.
 *
 * Lifecycle: one `HarnessLifecycle` owns the temp tree — signal handlers
 * are installed, stop steps (clear gate, stop driver, close model
 * fixture) are awaited before the owned directory is removed, cleanup
 * failures are reported and retain the directory, and the launch gate
 * closes synchronously once cleanup begins so nothing relaunches.
 *
 * Usage: node scripts/e2e-renderer-retention.mjs [--help]
 *        [--sessions N] [--rows-per-session N] [--keep]
 * All mutable state lives in one temp tree removed on every exit path
 * unless `--keep` is passed. No network beyond 127.0.0.1, no user data.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { HarnessLifecycle, noteCleanupOutcome } from "./e2e/harness-lifecycle.mjs";

const HELP = `Usage: node scripts/e2e-renderer-retention.mjs [options]
  --help                 Print this help and exit (launches nothing).
  --sessions N           Retention sessions to seed+visit (default 24, min 22).
  --rows-per-session N   Rows per retention session (default 12).
  --keep                 Keep the isolated temp tree (for debugging only).
Measures renderer session retention across many visited sessions and
bounded-vs-full serialized result sizes for a large vs small main tool
result, in a real isolated AppShell with synthetic data only.`;

function parseArgs(argv) {
  const opts = { sessions: 24, rowsPerSession: 12, keep: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") return { help: true };
    if (arg === "--keep") { opts.keep = true; continue; }
    if (arg === "--sessions" || arg === "--rows-per-session") {
      const value = Number(argv[i += 1]);
      if (!Number.isInteger(value) || value <= 0) throw new Error(`${arg} needs a positive integer`);
      if (arg === "--sessions") opts.sessions = value; else opts.rowsPerSession = value;
      continue;
    }
    throw new Error(`unknown argument: ${arg} (see --help)`);
  }
  if (opts.sessions < 22) throw new Error(`--sessions must be >= 22 (got ${opts.sessions}); retention thresholds need the full sweep`);
  return opts;
}

const opts = parseArgs(process.argv.slice(2));
if (opts.help) { console.log(HELP); process.exit(0); }

const { assertDesktopBuild, repositoryRoot } = await import("./e2e/boot.mjs");
const root = repositoryRoot();
const hostBinaryName = process.platform === "win32" ? "pi-desktop-host-core.exe" : "pi-desktop-host-core";
const releaseHost = join(root, "target", "release", hostBinaryName);
// Fail early: this probe measures the Release host, never a stale debug one.
if (!existsSync(releaseHost)) {
  console.error(`BLOCKER: Release host missing at ${releaseHost}; refusing to substitute another binary.`);
  process.exit(2);
}
process.env.PI_DESKTOP_HOST_BIN = releaseHost;

const {
  createDesktopDriver, createTaskflowWorkspace,
  requireRunnableTree, row, seedSession, startModelFixture, toolRow,
} = await import("./e2e/taskflow-harness.mjs");
const { waitFor } = await import("./e2e/wait.mjs");

const SMALL_TOOL_BYTES = 1024;
const LARGE_TOOL_BYTES = 1024 * 1024;
const BOUNDED_READ = { messageLimit: 100, contentLimit: 64 * 1024, historyScope: { kind: "main" } };
// Observed renderer caps the sweep must respect and, at the default
// sweep size, actually reach.
const CACHE_ENTRY_CAP = 20;
const RETAINED_PANE_CAP = 3;
// Allowance for session-envelope/metadata differences between the two
// tool sessions when comparing serialized-size deltas.
const ENVELOPE_TOLERANCE_BYTES = 8192;

function filler(marker, bytes) {
  assert.ok(bytes >= marker.length, "marker longer than target payload");
  return marker + "x".repeat(bytes - marker.length);
}

function retentionRows(index, count) {
  const marker = `RETENTION_MARKER_${index}_SYNTHETIC`;
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const last = i === count - 1;
    rows.push(row(
      `ret-${index}-row-${i}`, i % 2 === 0 ? "user" : "assistant",
      last ? `${marker} ${"synthetic retention filler ".repeat(4)}` : `synthetic retention row ${index}/${i} ${"filler ".repeat(16)}`,
    ));
  }
  return { rows, marker };
}

function toolSessionRows(kind, targetBytes) {
  const marker = kind === "large" ? "TOOLARGE_MARKER_SYNTHETIC " : "TOOSMALL_MARKER_SYNTHETIC ";
  const toolId = `tool-${kind}-call`;
  const rows = [
    row(`tool-${kind}-0`, "user", `synthetic tool session (${kind})`),
    row(`tool-${kind}-1`, "assistant", "running the synthetic tool now"),
    toolRow(`tool-${kind}-2`, "Read", toolId, { path: "synthetic.txt" },
      { content: [{ type: "text", text: filler(marker, targetBytes) }] }),
    row(`tool-${kind}-3`, "assistant", "synthetic tool finished"),
    row(`tool-${kind}-4`, "user", "thanks, synthetic follow-up"),
    row(`tool-${kind}-5`, "assistant", "synthetic closing row"),
  ];
  return { rows, marker, toolId };
}

const tree = requireRunnableTree(root);
const build = assertDesktopBuild(root);
const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim();
const mtimeIso = (path) => statSync(path).mtime.toISOString();

const paths = createTaskflowWorkspace("renderer-retention", false);
const lifecycle = new HarnessLifecycle({
  ownedDir: paths.tempRoot,
  keep: opts.keep,
  label: "renderer-retention",
});
lifecycle.installSignalHandlers();

let model = null;
let driver = null;
const report = {
  head,
  build: {
    mainPath: build.mainPath,
    mainMtime: mtimeIso(build.mainPath),
    rendererPath: build.rendererPath,
    rendererMtime: mtimeIso(build.rendererPath),
    hostBinary: tree.hostBinary,
    hostMtime: mtimeIso(tree.hostBinary),
    electronBinary: tree.electronBinary,
    electronMtime: mtimeIso(tree.electronBinary),
  },
  sessions: opts.sessions,
  rowsPerSession: opts.rowsPerSession,
  caps: { cacheEntries: CACHE_ENTRY_CAP, retainedPanes: RETAINED_PANE_CAP },
  retention: [],
  toolPayload: {},
  serializedBytesNote:
    "JSON.stringify(sessionGet result data) byte length measured in the renderer; serialized result sizes, not IPC/wire transfer bytes",
  heapNote: "performance.memory.usedJSHeapSize via renderer evaluate (driver exposes no raw CDP send); GC-noisy, directional only",
  heap: {},
};
let gateSet = false;

async function heapSample(label) {
  report.heap[label] = await driver.evaluate(
    `(() => performance.memory ? { usedJSHeapSize: performance.memory.usedJSHeapSize, totalJSHeapSize: performance.memory.totalJSHeapSize } : null)()`,
  );
}

async function workingSetSample(sessionId) {
  if (!gateSet) { await driver.evaluate(`(() => { window.__PI_WORKING_SET__ = 1; return true; })()`); gateSet = true; }
  const value = await driver.evaluate(`window.__PI_DESKTOP__.getRendererWorkingSet(${JSON.stringify(sessionId)})`);
  assert.ok(value, "working-set probe returned null (gate not effective)");
  const sample = {
    activeSessionMatches: value.activeSessionMatches,
    activeMessages: value.activeMessages,
    cacheEntries: value.sessionTranscriptCache?.entries ?? null,
    cacheRows: value.sessionTranscriptCache?.rows ?? null,
    cacheIncludesActive: value.sessionTranscriptCache?.includesActiveSession ?? null,
    retainedPanes: value.retainedPanes,
    retainedRows: value.retainedTranscriptRows,
    retainedRowsExcludingActive: value.retainedTranscriptRowsExcludingActive,
    subagentHistoryEntries: value.subagentHistory?.entries ?? null,
  };
  // Caps and meaningful-nonzero invariants hold at every stable sample:
  // the active session is loaded, cached, and retained, within caps.
  assert.ok(Number.isInteger(sample.cacheEntries), "cache entries must be an integer count");
  assert.ok(sample.cacheEntries >= 1 && sample.cacheEntries <= CACHE_ENTRY_CAP,
    `cache entries ${sample.cacheEntries} outside 1..${CACHE_ENTRY_CAP}`);
  assert.ok(Number.isInteger(sample.cacheRows) && sample.cacheRows >= 1, "cache rows must be a positive count");
  assert.ok(Number.isInteger(sample.retainedPanes), "retained panes must be an integer count");
  assert.ok(sample.retainedPanes >= 1 && sample.retainedPanes <= RETAINED_PANE_CAP,
    `retained panes ${sample.retainedPanes} outside 1..${RETAINED_PANE_CAP}`);
  assert.ok(Number.isInteger(sample.retainedRows) && sample.retainedRows >= 1, "retained rows must be a positive count");
  assert.ok(Number.isInteger(sample.activeMessages) && sample.activeMessages >= 1, "active messages must be a positive count");
  return sample;
}

async function visitAndVerify(sessionId, marker, label, { rowId = null, nearbyText = null, expectedActiveRows } = {}) {
  await driver.selectSession(sessionId);
  // Scope every rendered check to the *visible* transcript pane: retained
  // panes from earlier sessions stay mounted hidden, so a document-wide
  // or first-match query could answer for the wrong session.
  const probe = () => driver.evaluate(`(() => {
    const panes = [...document.querySelectorAll('[data-scroll-owner="transcript"]')];
    const visible = panes.find((el) => el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })) ?? null;
    const text = visible?.textContent ?? "";
    return {
      visiblePaneFound: visible !== null,
      visiblePaneCount: panes.length,
      markerInTranscript: visible !== null && text.includes(${JSON.stringify(marker)}),
      rowPresent: visible !== null && ${JSON.stringify(rowId)} ? visible.querySelector('[data-message-id="${rowId ?? ""}"]') !== null : false,
      nearbyPresent: visible !== null && ${JSON.stringify(nearbyText)} ? text.includes(${JSON.stringify(nearbyText ?? "")}) : false,
    };
  })()`);
  // A collapsed tool card need not mount its result body text, so tool
  // sessions verify via the rendered tool row + its neighbouring row text
  // inside the visible pane; `markerInTranscript` is still reported
  // honestly either way.
  await waitFor(async () => {
    const seen = await probe();
    return seen.visiblePaneFound && (seen.markerInTranscript || (seen.rowPresent && seen.nearbyPresent));
  }, 30_000, `${label}: marker/row rendered in visible pane after selectSession`);
  const seen = await probe();
  const sample = await workingSetSample(sessionId);
  assert.equal(sample.activeSessionMatches, true, `${label}: active session is the selected one`);
  assert.equal(sample.activeMessages, expectedActiveRows, `${label}: active rows are the seeded rows`);
  assert.equal(sample.cacheIncludesActive, true, `${label}: cache includes the active session`);
  assert.ok(sample.cacheRows >= expectedActiveRows, `${label}: cache rows cover the active rows`);
  assert.ok(sample.retainedRows >= expectedActiveRows, `${label}: retained rows cover the active rows`);
  return { ...sample, visiblePaneFound: seen.visiblePaneFound, markerInTranscript: seen.markerInTranscript, toolRowPresent: seen.rowPresent };
}

/** Serialized sizes computed inside the renderer; only scalars cross CDP back. */
async function measureSerialized(sessionId) {
  return driver.evaluate(`(async () => {
    const measure = async (params) => {
      const r = await window.piDesktop.invoke(window.piDesktop.channels.invoke.sessionGet, params);
      if (!r.ok) throw new Error(r.error.message);
      const session = r.data?.session ?? null;
      return {
        bytes: new TextEncoder().encode(JSON.stringify(r.data)).length,
        rows: Array.isArray(session?.messages) ? session.messages.length : null,
      };
    };
    return {
      full: await measure({ id: ${JSON.stringify(sessionId)} }),
      bounded: await measure({ id: ${JSON.stringify(sessionId)}, ...${JSON.stringify(BOUNDED_READ)} }),
    };
  })()`);
}

// Bound for awaiting one in-flight seed during lifecycle cleanup. A
// seed that outlives it fails the step, so the lifecycle retains the
// directory instead of deleting it under a possibly-live seed host.
const SEED_CLEANUP_TIMEOUT_MS = 60_000;

/**
 * Seed one session while tracking the in-flight promise in the shared
 * lifecycle: a signal landing mid-seed makes cleanup await this seed
 * (whose own finally stops its host) before the owned tree is removed.
 * The assert and the `seedSession` call happen in the same synchronous
 * turn — the host child spawns synchronously inside `host.start()` —
 * and the step is registered before the first `await`, so cleanup can
 * never begin between launch and registration.
 */
async function seedTracked(args) {
  lifecycle.assertCanLaunch("seed host");
  const pendingSeed = seedSession(args);
  const abort = new AbortController();
  const unregister = lifecycle.addStep(async () => {
    try {
      const settled = await Promise.race([
        pendingSeed.then(() => "settled", () => "settled"),
        delay(SEED_CLEANUP_TIMEOUT_MS, undefined, { signal: abort.signal }).then(() => "timeout", () => "aborted"),
      ]);
      if (settled === "timeout") {
        throw new Error(
          `seed host did not finish within ${SEED_CLEANUP_TIMEOUT_MS}ms; retaining the directory rather than deleting it under a live host`,
        );
      }
    } finally {
      abort.abort();
    }
  }, "seed host");
  try {
    return await pendingSeed;
  } finally {
    unregister();
  }
}

let primaryFailed = false;
try {
  model = await startModelFixture({ answer: "synthetic fixture reply" });
  lifecycle.addStep(async () => { await model.close(); }, "model fixture");
  const responses = [];

  for (let i = 0; i < opts.sessions; i += 1) {
    const { rows } = retentionRows(i, opts.rowsPerSession);
    const seeded = await seedTracked({
      hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir,
      modelBaseUrl: model.baseUrl, title: `Retention synthetic ${i}`, rows,
    });
    responses.push({ index: i, sessionId: seeded.sessionId });
  }
  const toolIds = {};
  for (const kind of ["small", "large"]) {
    const target = kind === "large" ? LARGE_TOOL_BYTES : SMALL_TOOL_BYTES;
    const { rows, marker } = toolSessionRows(kind, target);
    const seeded = await seedTracked({
      hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir,
      modelBaseUrl: model.baseUrl, title: `Tool payload synthetic ${kind}`, rows,
    });
    toolIds[kind] = { sessionId: seeded.sessionId, marker, seededRows: rows.length, targetBytes: target };
  }

  driver = await createDesktopDriver({ tree, paths, windowKey: "RETENTION" });
  // LIFO: the gate-clear step (registered last) runs before driver stop,
  // and both are awaited before the lifecycle removes the owned tree.
  lifecycle.addStep(async () => { await driver.stop(); }, "desktop driver");
  lifecycle.addStep(async () => {
    if (gateSet) await driver.evaluate(`(() => { delete window.__PI_WORKING_SET__; return true; })()`);
  }, "clear working-set gate");
  lifecycle.assertCanLaunch("desktop");
  await driver.launch();
  await heapSample("afterLaunch");

  for (const { index, sessionId } of responses) {
    const { marker } = retentionRows(index, opts.rowsPerSession);
    const sample = await visitAndVerify(sessionId, marker, `retention[${index}]`, { expectedActiveRows: opts.rowsPerSession });
    assert.equal(sample.cacheEntries, Math.min(index + 1, CACHE_ENTRY_CAP),
      `retention[${index}]: cache entries track visits up to the cap`);
    report.retention.push({ visited: index + 1, sessionIndex: index, ...sample });
  }
  // The default sweep (min 22 visits) must actually reach both caps.
  assert.equal(Math.max(...report.retention.map((entry) => entry.cacheEntries)), CACHE_ENTRY_CAP,
    "sweep must reach the cache-entry cap");
  assert.equal(Math.max(...report.retention.map((entry) => entry.retainedPanes)), RETAINED_PANE_CAP,
    "sweep must reach the retained-pane cap");
  await heapSample("afterRetentionSweep");

  // Revisit the first session: is it still cached, re-rendered, active?
  const revisit = await visitAndVerify(responses[0].sessionId, retentionRows(0, opts.rowsPerSession).marker, "retention revisit", { expectedActiveRows: opts.rowsPerSession });
  report.revisit = { sessionIndex: 0, ...revisit };
  await heapSample("afterRevisit");

  for (const kind of ["small", "large"]) {
    const info = toolIds[kind];
    assert.equal(info.seededRows, 6);
    const sample = await visitAndVerify(info.sessionId, info.marker, `tool-${kind}`, { rowId: `tool-${kind}-2`, nearbyText: "synthetic tool finished", expectedActiveRows: info.seededRows });
    assert.ok(sample.toolRowPresent || sample.markerInTranscript, `tool-${kind}: tool row rendered in visible pane`);
    const measured = await measureSerialized(info.sessionId);
    report.toolPayload[kind] = {
      sessionId: info.sessionId, seededRows: info.seededRows, targetToolResultBytes: info.targetBytes,
      renderedMarker: sample.markerInTranscript, ...sample, ...measured,
    };
  }
  await heapSample("afterToolSessions");

  const small = report.toolPayload.small;
  const large = report.toolPayload.large;
  assert.equal(large.full.rows, small.full.rows, "tool sessions must have identical row counts");
  const payloadDiff = LARGE_TOOL_BYTES - SMALL_TOOL_BYTES;
  const fullDelta = large.full.bytes - small.full.bytes;
  assert.ok(Math.abs(fullDelta - payloadDiff) <= ENVELOPE_TOLERANCE_BYTES,
    `full serialized delta ${fullDelta} must match the payload difference ${payloadDiff} within envelope tolerance`);
  assert.ok(large.bounded.bytes < large.full.bytes, "bounded main read must serialize fewer bytes than the full read for the large session");
  const boundedDelta = large.bounded.bytes - small.bounded.bytes;
  assert.ok(large.bounded.bytes <= BOUNDED_READ.contentLimit + ENVELOPE_TOLERANCE_BYTES,
    `bounded large serialized size ${large.bounded.bytes} must stay within contentLimit + envelope tolerance`);
  assert.ok(boundedDelta >= 0 && boundedDelta <= BOUNDED_READ.contentLimit + ENVELOPE_TOLERANCE_BYTES,
    `bounded serialized delta ${boundedDelta} must stay within contentLimit + envelope tolerance`);
  assert.ok(boundedDelta >= BOUNDED_READ.contentLimit - SMALL_TOOL_BYTES - ENVELOPE_TOLERANCE_BYTES,
    `bounded serialized delta ${boundedDelta} must still carry roughly the contentLimit-capped payload`);
  assert.equal(report.revisit.activeSessionMatches, true);

  console.log(JSON.stringify(report, null, 2));
  console.log("PASS renderer retention: sweep rendered+sampled, caps reached, revisit active, tool serialized sizes measured");
} catch (error) {
  primaryFailed = true;
  console.error(`FAIL renderer retention: ${error?.stack ?? error}`);
  console.error(JSON.stringify({ partialReport: report }, null, 2));
  process.exitCode = 1;
}

// Normal and failure paths both funnel through the shared lifecycle:
// registered steps are awaited (child closed) before the owned tree is
// removed; failures are printed, retain the tree, and set exit 1 via
// noteCleanupOutcome without masking a primary failure.
const outcome = await lifecycle.cleanup(primaryFailed ? "failure" : "normal exit");
lifecycle.removeSignalHandlers();
noteCleanupOutcome(outcome, { label: "renderer-retention" });
