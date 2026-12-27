import assert from "node:assert/strict";

import { waitFor } from "../wait.mjs";

import {
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requestText,
  requireRunnableTree,
  row,
  seedSession,
} from "../taskflow-harness.mjs";
import {
  closeMainSettings,
  openSession,
  openMainSettings,
  savedMainSetting,
  typeMainValue,
  waitSavedMainSetting,
} from "../main-handoff-ui.mjs";
import {
  HANDOFF_MAX_RAW_ATTEMPTS,
  activityIsGenerating,
  assertClean,
  assertNoLiveHandoffActivity,
  assertNoModelHandoffExposure,
  clickHandoffCopy,
  expandHandoffSummary,
  gate,
  handoffRows,
  installClipboardRecorder,
  waitForHandoffActivity,
  count,
  framedInjections,
  isSummaryRequest,
  NOTICE_OPEN,
  SCENARIO,
  promptAndSettle,
  setMainHandoff,
  waitForRequest,
  withServer,
} from "./fixture.mjs";

// Percent seam: the configured window is pinned EXPLICITLY at 250,000
// tokens through `seedSession`'s `contextWindow` option (host
// `providers.create` `contextWindow` field) — percent divides by the
// model's FULL configured window. Two facts together prove it at the
// wire level:
//   - control: 100% of 250k = 250,000 threshold over a ~20k-token
//     seeded history (usage rows of 24,400) → NO isolated summary, no
//     checkpoint, no retired-protocol exposure;
//   - trigger: 1% of 250k = 2,500 threshold over the same filler scale
//     the token-mode cases use → exactly one isolated summary fires and
//     installs.
// (The old ask message's `about N of T tokens` figure proved the exact
// resolved threshold; the runtime-owned protocol has no ask, so the
// exact arithmetic is owned by the runtime threshold unit tests and
// this mode proves the configured-window pair end to end.)
export async function runPercentTrigger({ keep, modeArg }) {
  const paths = createTaskflowWorkspace("pi-ctx-percent", keep);
  const runResult = { scenario: SCENARIO, mode: modeArg, phases: {} };
  const HANDOFF = "HANDOFF-PERCENT-TRIGGER: **PC-STRONG** percent mode fired at 1% of the configured 250k window.";
  const percentGate = gate();
  let percentSummaries = 0;
  const WINDOW = 250_000;
  // Both sessions carry the same ~20k-token seeded history (usage rows
  // of 24,400): under 100% of 250k it is far below threshold; under 1%
  // (2,500) it crosses. The only variable is the saved percent.
  const controlRows = [
    row("pc-ctl-user", "user", "PC-CONTROL: a ~20k-token history under a 250k window.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
    row("pc-ctl-filler", "assistant", "PC-CONTROL-FILLER: occupancy far below 100% of 250k. ".repeat(240), { createdAt: new Date(1_760_000_002_000).toISOString(), usage: { inputTokens: 24_000, outputTokens: 400, totalTokens: 24_400 } }),
  ];
  const bigRows = [
    row("pc-big-user", "user", "PC-BIG: history for the percent trigger.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
    // Same filler scale as the control (repeat(240)); the estimate
    // (system + tools + messages) comfortably crosses the 2,500 threshold.
    row("pc-big-filler", "assistant", "PC-BIG-FILLER: occupancy over the percent threshold. ".repeat(240), { createdAt: new Date(1_760_000_002_000).toISOString(), usage: { inputTokens: 24_000, outputTokens: 400, totalTokens: 24_400 } }),
  ];
  function respond(record) {
    if (isSummaryRequest(record)) {
      percentSummaries += 1;
      // Hold ONLY the trigger session's summary (its seeded history
      // carries PC-BIG) so live generating activity is observable; a
      // later re-evaluation answers immediately.
      if (record.raw.includes("PC-BIG") && percentSummaries === 1) {
        return { hold: percentGate.promise, text: HANDOFF };
      }
      return { text: HANDOFF };
    }
    if (record.raw.includes("[main-session handoff")) return { text: "PC-CONTINUED: percent continuation." };
    return { text: "PC-REPLY: ordinary reply." };
  }

  let tree = null;
  let driver = null;
  try {
    return await withServer(respond, async ({ model, baseUrl }) => {
      tree = requireRunnableTree();
      // Both sessions ride an explicit 250k-window provider; the only
      // variable is the saved percent (100% control, then 1% trigger).
      const control = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Percent control fixture", rows: controlRows, contextWindow: WINDOW });
      const trigger = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Percent trigger fixture", rows: bigRows, contextWindow: WINDOW });
      runResult.seeded = { control, trigger, windowOverride: WINDOW, fullWindowTokens: WINDOW };

      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXPC" });
      await driver.launch();
      try {
        await openSession(driver, control.sessionId, "percent control session");
        // Below-threshold control: 100% of the configured 250k window
        // (250,000 tokens) never crosses on the ~20k seeded history —
        // no isolated summary, no injection, no checkpoint, and no
        // retired-protocol exposure on any ordinary request.
        await setMainHandoff(driver, "Context percent", "100", { kind: "context-percent", value: 100 }, "percent control settings");
        await closeMainSettings(driver, control.sessionId, "percent control settings closed");
        await openSession(driver, control.sessionId, "percent control session after settings");
        const beforeControl = model.state.requests.length;
        await promptAndSettle(driver, model, control.sessionId, "PC-CONTROL-TURN: a turn far below the 100% threshold.", "percent control turn");
        const controlRequests = model.state.requests.slice(beforeControl);
        assert.ok(controlRequests.length > 0, "the control turn reached the model");
        assert.equal(controlRequests.filter(isSummaryRequest).length, 0, "control: no isolated summary fired below 100% of the 250k window");
        assertNoModelHandoffExposure(controlRequests, "percent control");
        const controlDetail = await driver.sessionDetail(control.sessionId);
        assert.equal(controlDetail.compaction, undefined, "control: no checkpoint installed below threshold");
        runResult.phases.control = { requests: controlRequests.length, summaries: 0 };

        // Trigger: 1% of the FULL configured 250,000 window = 2,500
        // tokens. Set through the row, saved, then proven adopted
        // across a relaunch.
        await openMainSettings(driver);
        await typeMainValue(driver, "1");
        await waitSavedMainSetting(driver, { kind: "context-percent", value: 1 }, "percent trigger value saved");
        runResult.phases.settings = { saved: await savedMainSetting(driver) };
        await closeMainSettings(driver, control.sessionId, "percent trigger settings closed");
      } finally {
        await driver.stop();
      }

      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXPC" });
      await driver.launch();
      try {
        await openSession(driver, trigger.sessionId, "percent trigger session after relaunch");
        assert.deepEqual(await savedMainSetting(driver), { kind: "context-percent", value: 1 }, "the percent setting survives the relaunch");
        const before = model.state.requests.length;
        const triggerSettle = promptAndSettle(driver, model, trigger.sessionId, "PC-TRIGGER-TURN: cross the percent threshold.", "percent trigger turn");
        triggerSettle.catch(() => undefined);
        await waitForRequest(model, (r) => r.index >= before && isSummaryRequest(r) && r.raw.includes("PC-BIG"), "percent held summary reached the gate", before);
        const heldActivity = await waitForHandoffActivity(driver, activityIsGenerating, "percent: generating handoff activity visible while held");
        assert.equal(heldActivity.maxAttempts, String(HANDOFF_MAX_RAW_ATTEMPTS), "percent: the held activity stamps the raw attempt limit (3)");
        assert.equal((await handoffRows(driver)).length, 0, "percent: no success row while the summary is in flight");
        percentGate.release();
        await triggerSettle;
        const summaryReq = await waitForRequest(model, (r) => isSummaryRequest(r), "percent isolated summary fired on the trigger turn", before);
        // The configured-window pair is the wire proof: the same ~20k
        // history that stayed silent at 100% fires exactly one isolated
        // summary at 1% — the denominator is the full 250k window, not
        // a derived workable window or hard limit. (Exact resolved
        // arithmetic is owned by the runtime threshold unit tests; the
        // retired ask figure no longer exists to read.)
        const continued = await waitForRequest(model, (r) => r.index > summaryReq.index && !isSummaryRequest(r) && framedInjections(r).length === 1, "percent continuation carries the framed injection", before);
        assert.deepEqual(summaryReq.toolNames ?? [], [], "the percent summary request declares no tools");
        assert.ok(JSON.stringify(framedInjections(continued)[0]).includes(HANDOFF), "the percent continuation carries the isolated summary text");
        assert.equal(count(requestText(continued.body), NOTICE_OPEN), 1, "exactly one boundary notice on the percent continuation");
        const triggerRequests = model.state.requests.slice(before);
        assert.equal(triggerRequests.filter(isSummaryRequest).length, 1, "exactly one isolated summary fired at 1% of 250k");
        assertNoModelHandoffExposure(triggerRequests, "percent trigger");
        const detail = await driver.sessionDetail(trigger.sessionId);
        assert.deepEqual(detail.compaction?.details?.mainHandoff, { version: 1, generation: 1 }, "the percent handoff installed the identity record {version:1,generation:1} durably (no text field)");
        assert.ok(JSON.stringify(detail.compaction?.retainedTail ?? []).includes(HANDOFF), "the percent checkpoint's retained tail carries the exact handoff body");
        // Visibility: the installed percent handoff is a mainHandoff row
        // (never message-flow), anchored at the durable checkpoint; the
        // real toggle renders it as Markdown and copy copies it.
        {
          await installClipboardRecorder(driver);
          await waitFor(async () => (await handoffRows(driver)).some((r) => r.generation === "1"), 30_000, "percent: main handoff row rendered");
          const pRows = await handoffRows(driver);
          const pRow = pRows.find((r) => r.generation === "1") ?? pRows[0];
          assert.ok(pRow, `percent: a main handoff row is drawn, saw ${JSON.stringify(pRows)}`);
          assert.equal(pRow.checkpointId, detail.compaction?.id, "percent: the row anchors at the durable checkpoint id");
          assert.ok(!/message[- ]?flow/i.test(pRow.label ?? ""), `percent: the row label never says message-flow, saw ${JSON.stringify(pRow.label)}`);
          const expanded = await expandHandoffSummary(driver, { checkpointId: detail.compaction?.id, generation: 1, strongMarker: "PC-STRONG" });
          assert.ok(expanded.text.includes(HANDOFF.replaceAll("**", "")), "percent: the expanded row renders the plain visible summary text (markdown markers stripped)");
          const copied = await clickHandoffCopy(driver, { checkpointId: detail.compaction?.id, generation: 1 });
          assert.ok(copied.some((t) => t.includes(HANDOFF)), `percent: copy copies the percent summary, saw ${JSON.stringify(copied)}`);
          await assertNoLiveHandoffActivity(driver, "percent after install");
          runResult.phases.triggerVisibility = { rows: pRows, heldActivity };
        }
        runResult.phases.trigger = { summaryIndex: summaryReq.index, percent: 1, fullWindowTokens: WINDOW, resolvedThresholdTokens: Math.ceil(WINDOW * 1 / 100), continuedIndex: continued.index, checkpointId: detail.compaction?.id ?? null };
        assertClean(driver, model);
        return runResult;
      } finally {
        percentGate.release();
        await driver.stop();
      }
    });
  } finally {
    removeTaskflowWorkspace(paths);
  }
}
