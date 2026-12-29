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
// tokens through `seedSession`'s `contextWindow` option, written as a
// concrete `models[]` binding with `contextWindowSource: "user"` — the
// shape the production Settings UI persists (`updateBinding` in
// ModelSelectionPanes). A provider-level `contextWindow` alone does
// NOT reach the runtime denominator (with no `models[]` the host
// synthesises the generic 128k binding) — so this mode asserts the
// host-persisted binding the seed returns, and asserts the live
// handoff activity's real `data-threshold-tokens` stamp equals
// `ceil(observedWindow x percent / 100)`. Percent divides by the
// model's FULL configured window:
//   - control: 100% of the observed 250k binding over a ~20k-token
//     seeded history (usage rows of 24,400) → NO isolated summary, no
//     checkpoint, no retired-protocol exposure (no handoff activity
//     exists to stamp a threshold, so the control reports the
//     observed binding and the quiet wire, never a self-computed
//     threshold);
//   - trigger: 1% of the observed 250k binding = 2,500 (the live
//     activity stamp, asserted below) over the same filler scale →
//     exactly one isolated summary fires and installs.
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
      // Both sessions ride an explicit 250k model binding; the only
      // variable is the saved percent (100% control, then 1% trigger).
      // Assert the binding as the host actually persisted it — a seed
      // the runtime resolves to the generic 128k must fail here, not
      // pass on the caller's intent.
      const control = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Percent control fixture", rows: controlRows, contextWindow: WINDOW });
      const trigger = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Percent trigger fixture", rows: bigRows, contextWindow: WINDOW });
      for (const [label, seeded] of [["control", control], ["trigger", trigger]]) {
        assert.equal(seeded.modelBinding?.contextWindow, WINDOW, `percent ${label}: the host-persisted model binding carries the 250k window, saw ${JSON.stringify(seeded.modelBinding)}`);
        assert.equal(seeded.modelBinding?.contextWindowSource, "user", `percent ${label}: the host-persisted model binding is user-sourced, saw ${JSON.stringify(seeded.modelBinding)}`);
      }
      runResult.seeded = { control, trigger };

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
        runResult.phases.control = { requests: controlRequests.length, summaries: 0, percent: 100, observedModelBinding: control.modelBinding, observedProviderContextWindow: control.providerContextWindow, observedThresholdTokens: null };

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
        assert.equal(heldActivity.thresholdTokens, String(Math.ceil(trigger.modelBinding.contextWindow * 1 / 100)), "percent: the held activity stamps the real resolved threshold ceil(observed 250000*1%)=2500");
        assert.equal(heldActivity.maxAttempts, String(HANDOFF_MAX_RAW_ATTEMPTS), "percent: the held activity stamps the raw attempt limit (3)");
        assert.equal((await handoffRows(driver)).length, 0, "percent: no success row while the summary is in flight");
        percentGate.release();
        await triggerSettle;
        const summaryReq = await waitForRequest(model, (r) => isSummaryRequest(r), "percent isolated summary fired on the trigger turn", before);
        // The configured-window pair is the wire proof: the same ~20k
        // history that stayed silent at 100% fires exactly one isolated
        // summary at 1% — the denominator is the full observed 250k
        // binding window, not a derived workable window or hard limit.
        // The exact resolved threshold is the live activity stamp
        // asserted above (`data-threshold-tokens` = 2500), not a
        // self-computed figure.
        const continued = await waitForRequest(model, (r) => r.index > summaryReq.index && !isSummaryRequest(r) && framedInjections(r).length === 1, "percent continuation carries the framed injection", before);
        assert.deepEqual(summaryReq.toolNames ?? [], [], "the percent summary request declares no tools");
        assert.ok(JSON.stringify(framedInjections(continued)[0]).includes(HANDOFF), "the percent continuation carries the isolated summary text");
        assert.equal(count(requestText(continued.body), NOTICE_OPEN), 1, "exactly one boundary notice on the percent continuation");
        const triggerRequests = model.state.requests.slice(before);
        assert.equal(triggerRequests.filter(isSummaryRequest).length, 1, "exactly one isolated summary fired at 1% of 250k");
        assertNoModelHandoffExposure(triggerRequests, "percent trigger");
        const detail = await driver.sessionDetail(trigger.sessionId);
        // Durable identity is {version:1, generation:1}; the record also
        // carries the legitimate optional handoffActivity evidence the
        // install persisted (startedAt/endedAt/attempts/maxAttempts plus
        // trigger figures). Verify identity AND that evidence — including
        // threshold 2500 and its correspondence to the held live frame's
        // invisible data attributes — instead of strict-equality on the
        // whole record. No summary text field rides the identity record.
        const mainHandoff = detail.compaction?.details?.mainHandoff;
        assert.equal(mainHandoff?.version, 1, `percent: mainHandoff identity version is 1, saw ${JSON.stringify(mainHandoff)}`);
        assert.equal(mainHandoff?.generation, 1, `percent: mainHandoff identity generation is 1, saw ${JSON.stringify(mainHandoff)}`);
        assert.ok(!("summary" in (mainHandoff ?? {})) && !("text" in (mainHandoff ?? {})) && !("body" in (mainHandoff ?? {})), `percent: mainHandoff identity record carries no text field, saw ${JSON.stringify(mainHandoff)}`);
        const savedActivity = mainHandoff?.handoffActivity;
        assert.ok(savedActivity && typeof savedActivity === "object", `percent: durable mainHandoff carries handoffActivity evidence, saw ${JSON.stringify(mainHandoff)}`);
        assert.equal(savedActivity.thresholdTokens, 2500, `percent: saved handoffActivity threshold is the resolved 1% of 250k (2500), saw ${JSON.stringify(savedActivity)}`);
        assert.equal(savedActivity.maxAttempts, HANDOFF_MAX_RAW_ATTEMPTS, `percent: saved handoffActivity maxAttempts is the raw attempt limit, saw ${JSON.stringify(savedActivity)}`);
        assert.ok(Number.isInteger(savedActivity.attempts) && savedActivity.attempts >= 1 && savedActivity.attempts <= savedActivity.maxAttempts, `percent: saved handoffActivity attempts is a real bounded count, saw ${JSON.stringify(savedActivity)}`);
        assert.ok(Number.isFinite(savedActivity.startedAt) && savedActivity.startedAt > 0 && Number.isFinite(savedActivity.endedAt) && savedActivity.endedAt >= savedActivity.startedAt, `percent: saved handoffActivity timing is a real interval, saw ${JSON.stringify(savedActivity)}`);
        // Correspondence to the held live frame's invisible attributes:
        // the frozen figures persisted at install equal the figures the
        // generating frame stamped while held.
        assert.equal(String(savedActivity.thresholdTokens), heldActivity.thresholdTokens, `percent: saved threshold matches the held live data-threshold-tokens, saw saved=${savedActivity.thresholdTokens} live=${heldActivity.thresholdTokens}`);
        if (heldActivity.estimatedContextTokens != null) {
          assert.equal(String(savedActivity.estimatedContextTokens), heldActivity.estimatedContextTokens, `percent: saved estimated context matches the held live data-estimated-context-tokens, saw saved=${savedActivity.estimatedContextTokens} live=${heldActivity.estimatedContextTokens}`);
        }
        if (heldActivity.latestMeasuredContextTokens != null) {
          assert.equal(String(savedActivity.latestMeasuredContextTokens), heldActivity.latestMeasuredContextTokens, `percent: saved latest measured matches the held live data-latest-measured-context-tokens, saw saved=${savedActivity.latestMeasuredContextTokens} live=${heldActivity.latestMeasuredContextTokens}`);
        }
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
        runResult.phases.trigger = { summaryIndex: summaryReq.index, percent: 1, observedModelBinding: trigger.modelBinding, observedProviderContextWindow: trigger.providerContextWindow, observedThresholdTokens: Number(heldActivity.thresholdTokens), heldActivity, continuedIndex: continued.index, checkpointId: detail.compaction?.id ?? null };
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
