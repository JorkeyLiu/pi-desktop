import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requireRunnableTree,
  row,
  seedSession,
} from "../taskflow-harness.mjs";
import { openSession } from "../main-handoff-ui.mjs";
import { waitFor } from "../wait.mjs";
import { closeSubagentPanel, openSubagentTabByTitle, saveScreenshot } from "../agent-organization-ui.mjs";
import {
  SCENARIO,
  assertClean,
  assertNoHandoffSuccessAfterFinalReport,
  assertNoLiveHandoffActivity,
  assertNoModelHandoffExposure,
  clickHandoffCopy,
  count,
  expandHandoffSummary,
  handoffRows,
  installClipboardRecorder,
  isSummaryRequest,
  lastUserText,
  promptAndSettle,
  startedDelegationId,
  waitForRequest,
  withServer,
} from "./fixture.mjs";

// Resumed-chain visible user path (mandatory concrete scenario):
//   T1 delegate checkpoints (gen-1 isolated summary installs) -> completes
//   T2 Task(resume=<T1 delegation id>) -> completes (final report)
//   Open the REAL resumed-chain subagent panel and assert, in rendered UI:
//     * no old handoff success row after the final (T2) report,
//     * the T1 historical anchor has exactly ONE expandable/copyable
//       summary (identity: T1 delegationId + durable throughRowId + gen 1),
//     * no live generating/retrying handoff activity remains.
//   Then close/reopen the panel and quit+relaunch (restart/reopen
//   recovery) and repeat the same rendered assertions. A screenshot of
//   the visible panel is saved as image-report evidence.
//
// This is a production user path (real Task -> delegate -> TaskWait ->
// Task(resume) -> TaskWait over loopback MOCK model, real Electron,
// preload IPC, host SQLite), not a static/fake fixture. Default launch
// stays hidden; `--visible` on the context-lifecycle entry opts this
// scenario alone into a real window for the stated reason below.
export const RESUMED_CHAIN_VISIBLE_REASON =
  "delegate-resumed-chain: assert in a normal visible window that no old handoff success row renders after the final resumed report and the T1 historical anchor is a single expandable/copyable summary (with screenshot evidence)";

const TITLE = "Read notes via resumed chain";
const T1_BRIEF = "RCH-T1-BRIEF: read notes.txt and report it.";
const T2_BRIEF = "RCH-T2-BRIEF: resume, confirm notes.txt again, and report.";
const T1_SUMMARY = "RCH-T1-SUMMARY-V1: **RCH-T1-STRONG** delegate read notes.txt in T1; continue from this handoff and report.";
const HANDOFF_MARKER = "[Delegated-task handoff 1]";
const T1_REPORT = "RCH-T1-REPORT: T1 delegate finished after its checkpoint.";
const T2_REPORT = "RCH-T2-REPORT: T2 resumed delegate finished; final report.";
const PARENT_FINAL = "RCH-PARENT-FINAL: resumed delegate reports received.";

function collectCheckpoints(detail) {
  const found = [];
  (function walk(value, path, seen = new Set()) {
    if (!value || typeof value !== "object" || seen.has(value)) return;
    seen.add(value);
    if (value.handoffCheckpoint && typeof value.handoffCheckpoint === "object") {
      found.push({ sourcePath: `${path}.handoffCheckpoint`, checkpoint: value.handoffCheckpoint });
    }
    for (const [key, child] of Object.entries(value)) walk(child, `${path}.${key}`, seen);
  })(detail, "sessionDetail");
  return found;
}

function artifactDir(paths) {
  const fromEnv = process.env.PI_RESUMED_CHAIN_ARTIFACT_DIR;
  if (fromEnv) return fromEnv;
  if (process.env.PI_SCRATCH_DIR) return join(process.env.PI_SCRATCH_DIR, "handoff-ui-resumed-chain");
  return join(paths.tempRoot, "artifacts");
}

export async function runDelegateResumedChain({ keep, modeArg, visible = null }) {
  const paths = createTaskflowWorkspace("pi-ctx-delegate-resumed-chain", keep);
  const runResult = { scenario: SCENARIO, mode: modeArg, visible: Boolean(visible), phases: {} };
  const seedRows = [
    row("rch-user-1", "user", "RCH-SEED: a short history for the resumed-chain phase.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
    row("rch-assistant-1", "assistant", "RCH-SEED-REPLY: ready to delegate, then resume.", { createdAt: new Date(1_760_000_002_000).toISOString() }),
  ];
  const state = {
    stage: "pre",
    taskCalls: 0,
    resumeCalls: 0,
    readCalls: 0,
    waitCalls: 0,
    summaryCalls: 0,
    d1: null,
    d2: null,
  };

  function respond(record) {
    const raw = record.raw;
    const tools = record.toolNames ?? [];
    if (isSummaryRequest(record)) {
      state.summaryCalls += 1;
      return { text: T1_SUMMARY };
    }
    // Parent receives T2 report -> final answer (check before delegate stages).
    if (state.stage === "t2-done" && raw.includes(T2_REPORT) && tools.includes("TaskWait")) {
      return { text: PARENT_FINAL };
    }
    // T2 delegate first (and only) turn: reply directly, no tool call, so
    // no second checkpoint can fire in T2. Seeded from the T1 checkpoint.
    // Identified by the delegate's last user turn (the resent T2 brief),
    // never by raw containment alone: the parent's resume-Task request
    // also carries T2_BRIEF in its tool-call arguments.
    if (state.stage === "t1-done" && state.resumeCalls >= 1 && lastUserText(record).includes(T2_BRIEF) && !tools.includes("Task") && !tools.includes("TaskWait")) {
      state.stage = "t2-done";
      return { text: T2_REPORT };
    }
    // T1 delegate continuation after the gen-1 install.
    if (state.stage === "t1-read-done" && raw.includes(HANDOFF_MARKER)) {
      state.stage = "t1-done";
      return { text: T1_REPORT };
    }
    // Parent receives T1 report -> resume the SAME delegation (d1).
    if (state.stage === "t1-done" && raw.includes(T1_REPORT) && tools.includes("TaskWait") && state.resumeCalls === 0) {
      state.resumeCalls += 1;
      return { calls: [{ id: "rch-resume-call", name: "Task", args: { agent: "general", description: TITLE, task: T2_BRIEF, resume: state.d1 } }] };
    }
    // Started receipts: record d1 (first) / d2 (resume, distinct).
    const started = startedDelegationId(record);
    if (started) {
      if (!state.d1) state.d1 = started;
      else if (started !== state.d1 && !state.d2) state.d2 = started;
    }
    if (started && tools.includes("TaskWait")) {
      // One TaskWait per segment: d1 wait, then d2 wait (started id differs).
      const isResumeWait = state.d2 && started === state.d2;
      const waitKey = isResumeWait ? "wait2" : "wait1";
      if (!state[waitKey]) {
        state[waitKey] = 0;
      }
      if (state[waitKey] === 0) {
        state[waitKey] += 1;
        state.waitCalls += 1;
        return { calls: [{ id: `rch-wait-${state.waitCalls}`, name: "TaskWait", args: { delegationIds: [started] } }] };
      }
      return { text: isResumeWait ? "RCH-WAIT2-ACK: resumed delegate running." : "RCH-WAIT1-ACK: T1 delegate running." };
    }
    // T1 delegate first turn: the single Read that crosses tool-calls=1.
    if (lastUserText(record).includes(T1_BRIEF) && state.readCalls === 0 && state.stage === "pre") {
      state.stage = "t1-read-done";
      state.readCalls += 1;
      return { calls: [{ id: "rch-read-call", name: "Read", args: { path: "notes.txt" } }] };
    }
    // Parent opening turn: start T1 exactly once.
    if (raw.includes("RCH-DELEGATE-NOW") && state.taskCalls === 0 && tools.includes("Task")) {
      state.taskCalls += 1;
      return { calls: [{ id: "rch-task-call", name: "Task", args: { agent: "general", description: TITLE, task: T1_BRIEF } }] };
    }
    if (started) return { text: "RCH-STARTED-ACK: delegate running." };
    return { text: "RCH-PRE-REPLY: seeded history reply." };
  }

  async function saveShot(driver, name) {
    mkdirSync(artifactDir(paths), { recursive: true });
    const saved = await saveScreenshot(driver, artifactDir(paths), name);
    assert.ok(saved, `screenshot saved (${name})`);
    const { readFileSync } = await import("node:fs");
    const bytes = readFileSync(saved);
    assert.ok(bytes.length > 0, `screenshot ${name} is non-empty`);
    return { path: saved, bytes: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  }

  let tree = null;
  let driver = null;
  try {
    return await withServer(respond, async ({ model, baseUrl }) => {
      tree = requireRunnableTree();
      writeFileSync(join(paths.projectDir, "notes.txt"), "RCH-NOTE-CONTENTS: fixture note read by T1.\n");
      const seeded = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Delegate resumed chain fixture", rows: seedRows });
      const sessionId = seeded.sessionId;
      runResult.seeded = seeded;

      async function launchDriver() {
        const drv = await createDesktopDriver({ tree, paths, windowKey: "CTXRCH", ...(visible ? { visible } : {}) });
        await drv.launch();
        return drv;
      }

      // Rendered panel proof, repeated after close/reopen and restart.
      async function assertResumedPanel(drv, label, { expandAndCopy }) {
        await installClipboardRecorder(drv);
        await openSubagentTabByTitle(drv, TITLE);
        let panelRows = [];
        await waitFor(async () => {
          panelRows = await handoffRows(drv, { scope: "panel" });
          return panelRows.some((r) => r.delegationId === state.d1 && r.generation === "1" && r.throughRowId === t1Checkpoint.throughRowId);
        }, 30_000, `${label}: panel hydrated with the T1 gen-1 row (delegationId/throughRowId from durable checkpoint)`);
        const t1Rows = panelRows.filter((r) => r.delegationId === state.d1);
        assert.equal(t1Rows.length, 1, `${label}: T1 historical anchor has exactly ONE rendered handoff row, saw ${JSON.stringify(panelRows)}`);
        assert.equal(panelRows.length, 1, `${label}: resumed chain panel draws exactly one handoff success row in total (T2 fired no checkpoint), saw ${JSON.stringify(panelRows)}`);
        assert.equal(t1Rows[0].generation, "1", `${label}: the single row is T1 generation 1`);
        assert.equal(t1Rows[0].throughRowId, t1Checkpoint.throughRowId, `${label}: the single row anchors at the durable T1 throughRowId`);
        const order = await assertNoHandoffSuccessAfterFinalReport(drv, label, { scope: "panel", finalMarker: T2_REPORT });
        await assertNoLiveHandoffActivity(drv, `${label} panel`, { scope: "panel" });
        await assertNoLiveHandoffActivity(drv, `${label} main`, { scope: "main" });
        let expanded = null;
        let copied = null;
        if (expandAndCopy) {
          expanded = await expandHandoffSummary(drv, { scope: "panel", delegationId: state.d1, throughRowId: t1Checkpoint.throughRowId, generation: 1, strongMarker: "RCH-T1-STRONG", expectedText: T1_SUMMARY.replaceAll("**", "") });
          assert.equal(expanded.expanded, "true", `${label}: T1 toggle reports expanded after the real click`);
          copied = await clickHandoffCopy(drv, { scope: "panel", delegationId: state.d1, throughRowId: t1Checkpoint.throughRowId, generation: 1 });
          assert.ok(copied.some((text) => text.includes("RCH-T1-SUMMARY-V1")), `${label}: copying the T1 row copies the exact retained summary, saw ${JSON.stringify(copied)}`);
          // Order still holds with the summary expanded (no success row appears after final report).
          await assertNoHandoffSuccessAfterFinalReport(drv, `${label} (expanded)`, { scope: "panel", finalMarker: T2_REPORT });
        }
        return { rows: panelRows, t1RowCount: t1Rows.length, order, expanded: Boolean(expanded), copiedSummary: Boolean(copied) };
      }

      driver = await launchDriver();
      let t1Checkpoint = null;
      try {
        const SETTINGS_GET = "window.piDesktop.channels.invoke.settingsGet";
        const SETTINGS_SET = "window.piDesktop.channels.invoke.settingsSet";
        const current = await driver.invoke(SETTINGS_GET);
        assert.ok(current && typeof current === "object", "settingsGet returned settings before openSession");
        await driver.invoke(SETTINGS_SET, { ...current, subagentSelfHandoff: { kind: "tool-calls", value: 1 }, mainSelfHandoff: { kind: "off" } });
        const saved = await driver.invoke(SETTINGS_GET);
        assert.equal(saved?.subagentSelfHandoff?.kind, "tool-calls", "saved subagentSelfHandoff kind reads back over IPC");
        assert.equal(saved?.subagentSelfHandoff?.value, 1, "saved subagentSelfHandoff value reads back over IPC");
        assert.equal(saved?.mainSelfHandoff?.kind, "off", "saved mainSelfHandoff is off over IPC");
        runResult.phases.settings = { subagentSelfHandoff: saved.subagentSelfHandoff, mainSelfHandoff: saved.mainSelfHandoff };
        runResult.phases.window = { startup: driver.windowEvidence.startup };

        await openSession(driver, sessionId, "delegate-resumed-chain session");
        const before = model.state.requests.length;
        const promptPromise = promptAndSettle(driver, model, sessionId, "RCH-DELEGATE-NOW: delegate reading notes.txt, wait, then resume it and wait again.", "delegate-resumed-chain turn");

        const summaryReq = await waitForRequest(model, (r) => r.index >= before && isSummaryRequest(r), "T1 isolated summary request", before);
        assert.deepEqual(summaryReq.toolNames ?? [], [], "the T1 summary request declares no tools");
        const t2Req = await waitForRequest(model, (r) => r.index > summaryReq.index && !isSummaryRequest(r) && lastUserText(r).includes(T2_BRIEF), "T2 resumed delegate request seeded with the T2 brief", before).catch(async (error) => {
          const dump = model.state.requests.slice(before).map((r) => ({ index: r.index, summary: isSummaryRequest(r), t2: r.raw.includes(T2_BRIEF), marker: count(r.raw, HANDOFF_MARKER), t1summary: r.raw.includes("RCH-T1-SUMMARY-V1"), tools: r.toolNames, lastUser: lastUserText(r).slice(0, 160) }));
          console.error(`DEBUG resumed-chain awaiting T2 state=${JSON.stringify(state)} requests=${JSON.stringify(dump)}`);
          throw error;
        });
        assert.equal(count(t2Req.raw, HANDOFF_MARKER), 1, "the T2 resumed request carries the T1 handoff framing exactly once");
        const delivered = await waitForRequest(model, (r) => r.index > t2Req.index && r.raw.includes(T2_REPORT) && (r.toolNames ?? []).includes("TaskWait"), "T2 final report delivered into the parent TaskWait continuation", before);
        await promptPromise;

        const slice = model.state.requests.slice(before);
        assert.equal(slice.filter(isSummaryRequest).length, 1, "exactly one isolated summary fired (T1 gen-1; T2 fires none)");
        assert.equal(state.taskCalls, 1, "exactly one initial Task was issued");
        assert.equal(state.resumeCalls, 1, "exactly one Task(resume=d1) was issued");
        assert.equal(state.readCalls, 1, "exactly one Read was issued (T1; T2 replies directly)");
        assert.ok(state.d1, "T1 delegation id recorded from the started receipt");
        assert.ok(state.d2 && state.d2 !== state.d1, "T2 delegation id is distinct from T1 (d1)");
        assertNoModelHandoffExposure(slice, "delegate-resumed-chain");
        runResult.phases.wire = { summaryIndex: summaryReq.index, t2Index: t2Req.index, deliveredIndex: delivered.index, d1: state.d1, d2: state.d2, taskCalls: state.taskCalls, resumeCalls: state.resumeCalls, readCalls: state.readCalls, waitCalls: state.waitCalls, summaryCalls: state.summaryCalls };

        // Durable T1 checkpoint from the Task rows (sources recorded; scoped
        // reads / throughRowId identity validation are NOT weakened).
        const detail = await driver.sessionDetail(sessionId);
        const collected = collectCheckpoints(detail);
        runResult.phases.durableCheckpoints = collected.map((c) => ({ sourcePath: c.sourcePath, delegationId: c.checkpoint.delegationId ?? null, generation: c.checkpoint.generation ?? null, throughRowId: c.checkpoint.throughRowId ?? null }));
        const t1 = collected.find((c) => c.checkpoint.delegationId === state.d1 && Number(c.checkpoint.generation) === 1);
        assert.ok(t1, `durable T1 gen-1 checkpoint readable from sessionDetail Task-row details, saw ${JSON.stringify(runResult.phases.durableCheckpoints)}`);
        t1Checkpoint = t1.checkpoint;
        assert.ok(String(t1Checkpoint.summary ?? "").includes("RCH-T1-SUMMARY-V1"), "the durable T1 checkpoint summary carries the gen-1 marker");
        assert.ok(typeof t1Checkpoint.throughRowId === "string" && t1Checkpoint.throughRowId.length > 0, "the durable T1 checkpoint anchors at a real throughRowId");
        // ADR 0364 durable timing: delegate installs now preserve the frozen
        // operation timing. Required fields are asserted; the three trigger
        // snapshot numbers are optional independently, so only their
        // recorded presence/absence is evidence (never fabricated here).
        const timing = t1Checkpoint.handoffActivity;
        assert.ok(timing && typeof timing === "object", `the durable T1 checkpoint preserves handoffActivity timing (ADR 0364), saw ${JSON.stringify(timing ?? null)}`);
        assert.ok(Number.isFinite(timing.startedAt) && Number.isFinite(timing.endedAt) && timing.endedAt >= timing.startedAt, `T1 timing startedAt/endedAt are real epoch-ms bounds, saw ${JSON.stringify(timing)}`);
        assert.ok(Number.isInteger(timing.attempts) && timing.attempts >= 1, `T1 timing attempts is a positive integer, saw ${JSON.stringify(timing)}`);
        assert.ok(Number.isInteger(timing.maxAttempts) && timing.maxAttempts >= timing.attempts, `T1 timing maxAttempts bounds attempts, saw ${JSON.stringify(timing)}`);
        runResult.phases.t1Timing = { startedAt: timing.startedAt, endedAt: timing.endedAt, attempts: timing.attempts, maxAttempts: timing.maxAttempts, thresholdTokens: timing.thresholdTokens ?? null, estimatedContextTokens: timing.estimatedContextTokens ?? null, latestMeasuredContextTokens: timing.latestMeasuredContextTokens ?? null };

        // 1) Initial open of the resumed chain (visible window when opted in).
        runResult.phases.panelInitial = await assertResumedPanel(driver, "resumed-chain initial", { expandAndCopy: true });
        runResult.phases.screenshots = { initial: await saveShot(driver, "resumed-chain-initial.png") };

        // 2) Close / reopen the panel.
        const close1 = await closeSubagentPanel(driver, { titleText: TITLE });
        assert.equal(close1.closed, true, `panel closes via its real tab close control, saw ${JSON.stringify(close1)}`);
        runResult.phases.panelReopened = await assertResumedPanel(driver, "resumed-chain after panel close/reopen", { expandAndCopy: true });
        runResult.phases.screenshots.reopened = await saveShot(driver, "resumed-chain-panel-reopened.png");
        await closeSubagentPanel(driver, { titleText: TITLE });
      } finally {
        await driver.stop();
      }

      // 3) Restart/reopen recovery: quit + relaunch on same data/profile.
      driver = await launchDriver();
      try {
        runResult.phases.windowAfterRestart = { startup: driver.windowEvidence.startup };
        await openSession(driver, sessionId, "delegate-resumed-chain session after restart");
        runResult.phases.panelAfterRestart = await assertResumedPanel(driver, "resumed-chain after restart/reopen", { expandAndCopy: true });
        runResult.phases.screenshots.afterRestart = await saveShot(driver, "resumed-chain-after-restart.png");
        await closeSubagentPanel(driver, { titleText: TITLE });
        assertClean(driver, model);
        return runResult;
      } finally {
        await driver.stop();
      }
    });
  } finally {
    removeTaskflowWorkspace(paths);
  }
}
