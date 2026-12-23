import assert from "node:assert/strict";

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
  ASK_TEXT,
  assertClean,
  askThreshold,
  count,
  framedInjections,
  NOTICE_OPEN,
  SCENARIO,
  promptAndSettle,
  setMainHandoff,
  waitForRequest,
  withServer,
} from "./fixture.mjs";

// Percent seam: deliberately NO `providerContextWindow` override. The
// denominator is the model's FULL configured window — the default 128,000
// (`DEFAULT_CONTEXT_WINDOW`, persisted via the host `providers.create`
// `contextWindow` field) — so 1% resolves to exactly 1,280 tokens and the
// scripted estimate crosses it on the same filler scale the token-mode
// cases use. A small hand-set window (e.g. 8,000) would instead sit under
// the derived output/hard-limit clamps and would not prove the
// full-window denominator. The ask's own `about N of T tokens` figure is
// the denominator proof.
export async function runPercentTrigger({ keep, modeArg }) {
  const paths = createTaskflowWorkspace("pi-ctx-percent", keep);
  const runResult = { scenario: SCENARIO, mode: modeArg, phases: {} };
  const HANDOFF = "HANDOFF-PERCENT-TRIGGER: percent mode fired at 1% of the full window.";
  const smallRows = [
    row("pc-small-user", "user", "PC-SMALL: a short history for the below-threshold control.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
    row("pc-small-assistant", "assistant", "PC-SMALL-REPLY: short seeded reply.", { createdAt: new Date(1_760_000_002_000).toISOString() }),
  ];
  const bigRows = [
    row("pc-big-user", "user", "PC-BIG: history for the percent trigger.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
    // Same filler scale as the 1k-token cases (repeat(240)); the estimate
    // (system + tools + messages) comfortably crosses the 1,280 threshold.
    row("pc-big-filler", "assistant", "PC-BIG-FILLER: occupancy over the percent threshold. ".repeat(240), { createdAt: new Date(1_760_000_002_000).toISOString(), usage: { inputTokens: 24_000, outputTokens: 400, totalTokens: 24_400 } }),
  ];
  function respond(record) {
    const raw = record.raw;
    if (raw.includes(ASK_TEXT) && !raw.includes(HANDOFF)) {
      return { calls: [{ id: "pc-handoff-call", name: "MainHandoff", args: { handoff: HANDOFF } }] };
    }
    if (raw.includes("[main-session handoff")) return { text: "PC-CONTINUED: percent continuation." };
    return { text: "PC-REPLY: ordinary reply." };
  }

  let tree = null;
  let driver = null;
  try {
    return await withServer(respond, async ({ model, baseUrl }) => {
      tree = requireRunnableTree();
      // Both sessions ride the default 128k-window provider; the only
      // variable is the saved percent (100% control, then 1% trigger).
      const control = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Percent control fixture", rows: smallRows });
      const trigger = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Percent trigger fixture", rows: bigRows });
      runResult.seeded = { control, trigger, windowOverride: null, fullWindowTokens: 128_000 };

      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXPC" });
      await driver.launch();
      try {
        await openSession(driver, control.sessionId, "percent control session");
        // Below-threshold control: 100% of the full 128k window never
        // crosses on a short history — no ask, no injection, no checkpoint.
        await setMainHandoff(driver, "Context percent", "100", { kind: "context-percent", value: 100 }, "percent control settings");
        await closeMainSettings(driver, control.sessionId, "percent control settings closed");
        await openSession(driver, control.sessionId, "percent control session after settings");
        const beforeControl = model.state.requests.length;
        await promptAndSettle(driver, model, control.sessionId, "PC-CONTROL-TURN: a short turn under any percent threshold.", "percent control turn");
        const controlRequests = model.state.requests.slice(beforeControl);
        assert.ok(controlRequests.length > 0, "the control turn reached the model");
        assert.ok(controlRequests.every((r) => !r.raw.includes(ASK_TEXT)), "control: no handoff ask was parked at 100% of 128k");
        const controlDetail = await driver.sessionDetail(control.sessionId);
        assert.equal(controlDetail.compaction, undefined, "control: no checkpoint installed below threshold");
        runResult.phases.control = { requests: controlRequests.length, asked: false };

        // Trigger: 1% of the FULL 128,000 window = 1,280 tokens. Set
        // through the row, saved, then proven adopted across a relaunch.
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
        await promptAndSettle(driver, model, trigger.sessionId, "PC-TRIGGER-TURN: cross the percent threshold.", "percent trigger turn");
        const askReq = await waitForRequest(model, (r) => r.raw.includes(ASK_TEXT), "percent ask parked on the trigger turn", before);
        // The ask's own figure is the denominator proof: 1% of the FULL
        // 128,000 window is exactly 1,280 — not 1% of any derived workable
        // window or hard limit.
        assert.equal(askThreshold(askReq), 1_280, "the ask threshold is ceil(128000 * 1 / 100) = 1280 (full-window denominator)");
        const continued = await waitForRequest(model, (r) => r.index > askReq.index && framedInjections(r).length === 1, "percent continuation carries the framed injection", before);
        assert.ok(JSON.stringify(framedInjections(continued)[0]).includes(HANDOFF), "the percent continuation carries the submitted handoff");
        assert.equal(count(requestText(continued.body), NOTICE_OPEN), 1, "exactly one boundary notice on the percent continuation");
        const detail = await driver.sessionDetail(trigger.sessionId);
        assert.deepEqual(detail.compaction?.details?.mainHandoff, { version: 1, generation: 1 }, "the percent handoff installed the identity record {version:1,generation:1} durably (no text field)");
        assert.ok(JSON.stringify(detail.compaction?.retainedTail ?? []).includes(HANDOFF), "the percent checkpoint's retained tail carries the exact handoff body");
        runResult.phases.trigger = { askIndex: askReq.index, askedThreshold: askThreshold(askReq), continuedIndex: continued.index, checkpointId: detail.compaction?.id ?? null };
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
