#!/usr/bin/env node
// E2E-REBUILD-switch-session-after-rebuild: the real Desktop build, preload
// IPC, Host SQLite and agent sidecar, with one loopback OpenAI-compatible SSE
// fixture as the only model boundary. No real provider, paid account, user
// desktop instance, or user profile is touched.
//
// The reported bug: after a context rebuild, switching away and back without
// sending another message left the rebuilt marker, its context estimate, and
// the undo action missing. The persisted checkpoint and model context were
// intact; the renderer's 100-message main-scope read omitted the checkpoint
// because the window was bounded by the offset of the last message, and the
// checkpoint is filed after that message. Reopening a session clears its
// checkpoint state when that read is empty.
//
// What this proves:
//   1. A rebuild on a settled session installs the one manual hybrid
//      checkpoint (strategy family `task_flow`, `details.rebuildMode`
//      explicitly `hybrid`; the manual call omits `mode` on the wire).
//   2. Switching away and back with no new message keeps the active checkpoint
//      in the *renderer's own windowed main-scope session/get*, not just in the
//      host's unbounded read.
//   3. The rendered rebuilt marker, estimate, and enabled undo action survive
//      that switch; no new provider request is needed to restore them.
//   4. Undoing after the switch installs a context_restore checkpoint, and a
//      second switch away/back leaves the rebuild marker gone and undo
//      unavailable -- no previous rebuild or undo button is resurrected.
//      The tiny fixture above records no reduction (before <= after), so its
//      marker after the switch is the plain generic label with no percent
//      and no savings attribute.
//   5. A large fixture whose rebuild records a genuine reduction shows the
//      opposite after the same switch: the visible label and the savings
//      attribute carry the percent derived from the checkpoint's recorded
//      before/after estimate, with no legacy mode segment.
//
// Environment requirements match the other task-flow runners: a JS build of
// the Desktop, the Electron binary resolved by `scripts/e2e/boot.mjs`, the
// Rust host binary, and a fresh temp root holding its own data dir, profile,
// HOME, and project. Launch: `node scripts/e2e-switch-session-after-rebuild.mjs`
// from the repository root. `PI_TASKFLOW_KEEP=1` keeps the temp root;
// `PI_TASKFLOW_BASE_REF` pins the reported base. One `RESULT {...}` JSON line
// carries the tested source, base, build hashes, host identity, and evidence.
import assert from "node:assert/strict";

import { repositoryRoot } from "./e2e/boot.mjs";
import { waitFor } from "./e2e/wait.mjs";
import {
  awaitCheckpoint,
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  MANUAL_HYBRID_REBUILD_MODE,
  removeTaskflowWorkspace,
  requireRunnableTree,
  row,
  seedSession,
  startModelFixture,
  toolRow,
} from "./e2e/taskflow-harness.mjs";

const SCENARIO = "E2E-REBUILD-switch-session-after-rebuild";
const TASK_FLOW = "task_flow";
const CONTEXT_RESTORE = "context_restore";
const REBUILD_CHANNEL = "window.piDesktop.channels.invoke.agentRebuildContext";
const runResult = { scenario: SCENARIO, phases: {} };
const root = repositoryRoot();
const keep = process.env.PI_TASKFLOW_KEEP === "1";
const paths = createTaskflowWorkspace("pi-rebuild-switch", keep);

const EARLY_USER = "SWITCH-EARLY: start the context fixture.";
const LATE_USER = "SWITCH-LATE: the last message before the rebuild.";
const FIXTURE_ANSWER = "SWITCH-FIXTURE-ANSWER: deterministic fixture answer.";
const fixtureRows = [
  row("switch-user-1", "user", EARLY_USER, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  row("switch-assistant-1", "assistant", FIXTURE_ANSWER, { createdAt: new Date(1_760_000_002_000).toISOString() }),
  row("switch-user-2", "user", LATE_USER, { createdAt: new Date(1_760_000_003_000).toISOString() }),
];
const otherRows = fixtureRows.map((message) => ({ ...message, id: `switch-other-${message.id}` }));
// The positive-reduction fixture: one large ordinary tool result before the
// finalized answer. The hybrid head drops it whole, so the recorded
// before/after estimate shows a genuine reduction -- unlike the tiny
// fixture above, whose overhead-bound estimate does not improve.
const LARGE_RESULT = "SWITCH-LARGE-RESULT-BODY: raw notes that a rebuild folds away. ".repeat(600);
const largeRows = [
  row("switch-large-user-1", "user", EARLY_USER, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  row("switch-large-carrier-1", "assistant", "", { createdAt: new Date(1_760_000_001_500).toISOString() }),
  toolRow("switch-large-row-read", "Read", "switch-large-call-1", { path: "notes.txt" }, { content: [{ type: "text", text: LARGE_RESULT }] }),
  row("switch-large-assistant-final", "assistant", FIXTURE_ANSWER, { createdAt: new Date(1_760_000_002_900).toISOString(), responseFinality: "final" }),
  row("switch-large-user-2", "user", LATE_USER, { createdAt: new Date(1_760_000_003_000).toISOString() }),
];

let tree = null;
let fixture = null;
let driver = null;

/** The rendered checkpoint state, read from the real DOM after opening the inspector. */
async function rendererDom() {
  await waitFor(
    () => driver.evaluate(`Boolean(document.querySelector(".context-inspector-trigger"))`),
    30_000,
    "context usage inspector is rendered",
  );
  await driver.evaluate(`(() => {
    const inspector = document.querySelector(".context-inspector");
    if (inspector?.getAttribute("data-open") !== "true") {
      document.querySelector(".context-inspector-trigger")?.click();
    }
  })()`);
  await waitFor(
    () => driver.evaluate(`Boolean(document.querySelector(".context-inspector-undo-action"))`),
    10_000,
    "context inspector popover is open",
  );
  return driver.evaluate(`(() => {
    const inspector = document.querySelector(".context-inspector");
    const estimate = document.querySelector(".context-inspector-estimate");
    const undo = document.querySelector(".context-inspector-undo-action");
    const rows = Array.from(document.querySelectorAll(".transcript-rebuild-row"));
    return {
      estimateAfter: inspector?.getAttribute("data-estimate-after") ?? null,
      estimateVisibleAfter: estimate?.getAttribute("data-estimate-after") ?? null,
      undoDisabled: undo?.disabled === true,
      rebuildMarkers: rows.map((row) => row.getAttribute("data-checkpoint-id")),
      markerSavings: rows.map((row) => row.getAttribute("data-estimate-savings")),
      markerLabels: rows.map((row) => row.querySelector(".transcript-rebuild-label")?.textContent?.trim() ?? null),
    };
  })()`);
}

/** Click a sidebar row: the user's actual switch path, not the store hook. */
async function clickSessionRow(sessionId) {
  await driver.evaluate(`document.querySelector(${JSON.stringify(`[data-sidebar-session-row="${sessionId}"]`)})?.click()`);
  await waitFor(
    () => driver.evaluate(`window.__PI_DESKTOP__ && document.querySelector(${JSON.stringify(`[data-sidebar-session-row="${sessionId}"]`)})?.className.includes("active") === true`),
    30_000,
    `${sessionId} became the active session`,
  );
}

async function assertWindowedCheckpoint(sessionId, expectedIds) {
  // The read that opens a session: messageLimit 100, contentLimit 64 KiB,
  // main scope. This is where the checkpoint was dropped before the fix.
  const windowed = await driver.windowedMainSessionDetail(sessionId);
  assert.deepEqual(
    (windowed.compactions ?? []).map((record) => record.id),
    expectedIds,
    "the windowed main-scope read carries the checkpoint chain",
  );
  assert.equal(
    windowed.compaction?.id,
    expectedIds.at(-1),
    "the newest checkpoint is active in the windowed read",
  );
  return windowed;
}

/**
 * Assert the rendered rebuild marker agrees with the checkpoint's own
 * recorded before/after estimate, in both directions:
 * - a recorded reduction: the visible label states the same rounded
 *   percent as `data-estimate-savings`, with no legacy mode segment;
 * - no recorded reduction (before <= after): the plain generic label, no
 *   percent in the label, and no savings attribute.
 * Returns the derived usage so callers can pin which case their fixture is.
 */
function assertMarkerMatchesUsage(state, usage, label) {
  assert.equal(usage?.version, 1, `${label}: the checkpoint recorded a v1 context estimate`);
  assert.equal(usage?.measurement, "estimate", `${label}: the recorded metric is an estimate`);
  const { beforeTokens, afterTokens } = usage;
  assert.ok(
    typeof beforeTokens === "number" && Number.isFinite(beforeTokens) && beforeTokens > 0
      && typeof afterTokens === "number" && Number.isFinite(afterTokens) && afterTokens > 0,
    `${label}: the recorded metric carries positive before/after figures`,
  );
  assert.equal(state.markerLabels?.length, 1, `${label}: the divider renders its visible label`);
  const markerLabel = state.markerLabels[0] ?? "";
  assert.ok(
    !/message flow|task flow/i.test(markerLabel),
    `${label}: the hybrid label carries no legacy mode segment, saw ${markerLabel}`,
  );
  if (beforeTokens > afterTokens) {
    const percent = Math.max(0, Math.min(100, Math.round((1 - afterTokens / beforeTokens) * 100)));
    assert.deepEqual(state.markerSavings, [String(percent)], `${label}: the marker records the reduction its label states`);
    assert.ok(markerLabel.includes(`${percent}%`), `${label}: the visible label states the recorded reduction, saw ${markerLabel}`);
    return { kind: "reduction", percent, beforeTokens, afterTokens };
  }
  assert.deepEqual(state.markerSavings, [null], `${label}: no reduction was recorded, so no savings attribute is drawn`);
  assert.ok(!markerLabel.includes("%"), `${label}: the plain label states no percent, saw ${markerLabel}`);
  return { kind: "none", percent: null, beforeTokens, afterTokens };
}

async function main() {
  tree = requireRunnableTree();
  fixture = await startModelFixture({ answer: FIXTURE_ANSWER });
  const { sessionId } = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Switch-after-rebuild fixture",
    rows: fixtureRows,
  });
  // A second session gives the switch somewhere to go. It is the same fixture
  // shape so both rows are visible in the sidebar.
  const { sessionId: otherId } = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Switch destination fixture",
    rows: otherRows,
  });
  const { sessionId: largeId } = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Switch positive-reduction fixture",
    rows: largeRows,
  });
  runResult.seeded = { sessionId, otherId, largeId };
  const requests = fixture.requests;
  const rendererExceptions = [];

  driver = await createDesktopDriver({ tree, paths });
  await driver.launch();
  try {
    await driver.selectSession(sessionId);
    await waitFor(() => driver.evaluate(`Boolean(document.querySelector('[data-scroll-owner="transcript"]'))`), 60_000, "session selected in the renderer");
    await driver.installCompactionRecorder(sessionId);

    // -------------------------------- A. rebuild on an idle, settled session
    const requestsBeforeA = requests.length;
    const eventsBeforeA = (await driver.compactionEvents()).length;
    const accepted = await driver.invoke(REBUILD_CHANNEL, { sessionId });
    assert.equal(accepted?.accepted, true, "an idle rebuild is admitted");
    const rebuilt = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeA,
      strategy: TASK_FLOW,
      mode: MANUAL_HYBRID_REBUILD_MODE,
      label: "rebuild before the session switch",
    });
    assert.equal(requests.length, requestsBeforeA, "the rebuild issued no model request");
    await driver.waitForIdle(sessionId, "rebuild settled");
    const beforeSwitch = await driver.sessionDetail(sessionId);
    assert.equal(beforeSwitch.compaction?.id, rebuilt.mark.id, "the checkpoint is active before switching");
    assert.equal(beforeSwitch.compaction?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "durable details explicitly record the hybrid projection (no fallback)");
    runResult.phases.rebuild = { mark: rebuilt.mark.id };

    // ------------------------ B. switch away and back, with no new message
    const requestsBeforeSwitch = requests.length;
    await clickSessionRow(otherId);
    await clickSessionRow(sessionId);
    assert.equal(requests.length, requestsBeforeSwitch, "switching sessions issued no model request");
    const windowed = await assertWindowedCheckpoint(sessionId, [rebuilt.mark.id]);
    assert.equal(windowed.historyScope?.kind, "main", "the windowed read stayed in main scope");
    assert.ok(
      (windowed.messages ?? []).every((message) => !message.parentToolCallId),
      "main scope did not leak a subagent row",
    );
    runResult.phases.switch = {
      checkpoint: windowed.compaction?.id,
      messages: (windowed.messages ?? []).length,
      requests: requests.length - requestsBeforeSwitch,
    };

    // The persisted model view is unchanged by the fix; the rendered marker,
    // estimate, and undo action are what used to disappear on this switch.
    const expectedEstimate = String(
      beforeSwitch.compaction?.details?.contextUsage?.afterTokens ?? "",
    );
    assert.notEqual(expectedEstimate, "undefined", "the rebuild recorded a context estimate");
    assert.notEqual(expectedEstimate, "null", "the rebuild recorded a context estimate");
    await waitFor(
      async () => {
        const dom = await rendererDom();
        return dom.rebuildMarkers.includes(rebuilt.mark.id) && dom.undoDisabled === false;
      },
      30_000,
      "the rebuilt marker and undo action survived the session switch",
    );
    const state = await rendererDom();
    assert.deepEqual(state.rebuildMarkers, [rebuilt.mark.id], "one rebuilt marker is rendered");
    assert.equal(state.undoDisabled, false, "the undo action is enabled after switch");
    assert.equal(state.estimateAfter, expectedEstimate, "the checkpoint estimate is restored");
    assert.equal(state.estimateVisibleAfter, expectedEstimate, "the estimate row is restored");
    const recordedUsage = beforeSwitch.compaction?.details?.contextUsage;
    const markerUsage = assertMarkerMatchesUsage(state, recordedUsage, "tiny fixture marker after switch");
    assert.equal(
      markerUsage.kind,
      "none",
      `the original tiny fixture records no reduction (before=${markerUsage.beforeTokens}, after=${markerUsage.afterTokens})`,
    );
    assert.ok(
      markerUsage.beforeTokens <= markerUsage.afterTokens,
      `the tiny fixture estimate did not improve (before=${markerUsage.beforeTokens}, after=${markerUsage.afterTokens})`,
    );
    state.markerUsage = markerUsage;
    runResult.phases.renderer = state;

    // ------------------------------------- C. undo after the switch, then switch
    const eventsBeforeUndo = (await driver.compactionEvents()).length;
    const enabled = await rendererDom();
    assert.equal(enabled.undoDisabled, false, "the rendered undo action is enabled");
    await driver.evaluate(`document.querySelector(".context-inspector-undo-action")?.click()`);
    const restored = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeUndo,
      strategy: CONTEXT_RESTORE,
      label: "undo after session switch",
    });
    const afterUndo = await driver.sessionDetail(sessionId);
    assert.equal(afterUndo.compaction?.id, restored.mark.id, "the active checkpoint is now the inverse");
    assert.equal(afterUndo.compaction?.details?.strategy, CONTEXT_RESTORE, "the active mark is the restore");
    await clickSessionRow(otherId);
    await clickSessionRow(sessionId);
    const windowedAfterUndo = await assertWindowedCheckpoint(sessionId, [rebuilt.mark.id, restored.mark.id]);
    assert.equal(windowedAfterUndo.compaction?.details?.strategy, CONTEXT_RESTORE, "no rebuild is resurrected after undo");
    await waitFor(
      async () => {
        const dom = await rendererDom();
        return dom.rebuildMarkers.length === 0 && dom.undoDisabled === true;
      },
      30_000,
      "undo state survived the second session switch",
    );
    const afterUndoState = await rendererDom();
    assert.deepEqual(afterUndoState.rebuildMarkers, [], "the rebuild marker is gone after undo");
    assert.equal(afterUndoState.undoDisabled, true, "no undo button is resurrected");
    assert.equal(
      afterUndoState.estimateAfter,
      String(afterUndo.compaction?.details?.contextUsage?.afterTokens ?? ""),
      "the restored checkpoint estimate is shown",
    );
    runResult.phases.undo = {
      mark: restored.mark.id,
      undoOf: afterUndo.compaction?.details?.undoOf ?? null,
      newest: windowedAfterUndo.compaction?.id,
      renderer: afterUndoState,
    };
    // ---------------- D. genuine reduction survives a switch (large fixture)
    await clickSessionRow(largeId);
    await waitFor(() => driver.evaluate(`Boolean(document.querySelector('[data-scroll-owner="transcript"]'))`), 60_000, "large session selected in the renderer");
    await driver.installCompactionRecorder(largeId);
    const requestsBeforeLarge = requests.length;
    const eventsBeforeLarge = (await driver.compactionEvents()).length;
    const largeAccepted = await driver.invoke(REBUILD_CHANNEL, { sessionId: largeId });
    assert.equal(largeAccepted?.accepted, true, "a large-session rebuild is admitted");
    const largeRebuilt = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeLarge,
      strategy: TASK_FLOW,
      mode: MANUAL_HYBRID_REBUILD_MODE,
      label: "large fixture rebuild before the session switch",
    });
    assert.equal(requests.length, requestsBeforeLarge, "the large rebuild issued no model request");
    await driver.waitForIdle(largeId, "large rebuild settled");
    const largeDetail = await driver.sessionDetail(largeId);
    assert.equal(largeDetail.compaction?.id, largeRebuilt.mark.id, "the large checkpoint is active before switching");
    assert.equal(largeDetail.compaction?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "the large checkpoint explicitly records the hybrid projection (no fallback)");
    const requestsBeforeLargeSwitch = requests.length;
    await clickSessionRow(otherId);
    await clickSessionRow(largeId);
    assert.equal(requests.length, requestsBeforeLargeSwitch, "switching the large session issued no model request");
    await assertWindowedCheckpoint(largeId, [largeRebuilt.mark.id]);
    await waitFor(
      async () => {
        const dom = await rendererDom();
        return dom.rebuildMarkers.includes(largeRebuilt.mark.id) && dom.undoDisabled === false;
      },
      30_000,
      "the positive-reduction marker and undo action survived the session switch",
    );
    const largeState = await rendererDom();
    assert.deepEqual(largeState.rebuildMarkers, [largeRebuilt.mark.id], "one rebuilt marker is rendered for the large session");
    assert.equal(largeState.undoDisabled, false, "the undo action is enabled after the large switch");
    assert.equal(
      largeState.estimateAfter,
      String(largeDetail.compaction?.details?.contextUsage?.afterTokens ?? ""),
      "the large checkpoint estimate is restored after the switch",
    );
    const largeUsage = assertMarkerMatchesUsage(
      largeState,
      largeDetail.compaction?.details?.contextUsage,
      "large fixture marker after switch",
    );
    assert.equal(
      largeUsage.kind,
      "reduction",
      `the large fixture records a genuine reduction (before=${largeUsage.beforeTokens}, after=${largeUsage.afterTokens})`,
    );
    assert.ok(
      largeUsage.beforeTokens > largeUsage.afterTokens && largeUsage.percent > 0,
      `the large fixture reduction is positive (before=${largeUsage.beforeTokens}, after=${largeUsage.afterTokens}, percent=${largeUsage.percent})`,
    );
    largeState.markerUsage = largeUsage;
    runResult.phases.positiveSwitch = { mark: largeRebuilt.mark.id, renderer: largeState };
    rendererExceptions.push(...driver.exceptions);
  } finally {
    await driver.stop();
  }

  assert.deepEqual(rendererExceptions, [], "the renderer raised no exception during the run");
  assert.equal(fixture.failures.length, 0, "the model fixture saw no request it could not answer");
}

main()
  .then(() => {
    console.log(
      `RESULT ${JSON.stringify({
        ...captureProvenance({ scenario: SCENARIO, root, tree: tree ?? requireRunnableTree(), paths }),
        status: "PASS",
        evidence: runResult,
      })}`,
    );
  })
  .catch((error) => {
    const failure = error?.stack ? error.stack.split("\n").slice(0, 5).join(" | ") : String(error);
    console.error(
      `RESULT ${JSON.stringify({ scenario: SCENARIO, status: "FAIL", reason: failure, phases: runResult.phases })}`,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await driver?.stop();
    } catch {
      // A failed teardown must not mask the run result.
    }
    try {
      await fixture?.close();
    } catch {
      // Same: the RESULT line is authoritative.
    }
    removeTaskflowWorkspace(paths);
  });
