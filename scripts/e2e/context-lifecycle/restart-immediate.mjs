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
import { closeMainSettings, openSession, openMainSettings, pickMainMode, savedMainSetting } from "../main-handoff-ui.mjs";
import {
  SCENARIO,
  assertClean,
  assertNoModelHandoffExposure,
  count,
  framedInjections,
  isSummaryRequest,
  MESSAGE_NOTICE,
  NOTICE_OPEN,
  noticeIndexes,
  promptAndSettle,
  setMainHandoff,
  undoViaComposer,
  waitForRequest,
  withServer,
} from "./fixture.mjs";

export async function runRestartImmediate({ keep, modeArg }) {
  const paths = createTaskflowWorkspace("pi-ctx-restart", keep);
  const runResult = { scenario: SCENARIO, mode: modeArg, phases: {} };
  const HANDOFF = "HANDOFF-RESTART-IDENTITY: after the restart, continue from this exact text.";
  const TAIL_MARKER = "POST-HANDOFF-TAIL: this raw tail row follows the handoff boundary.";
  const seedRows = [
    row("ri-user-1", "user", "RI-SEED-USER: original history that must stay intact.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
    row("ri-assistant-filler", "assistant", "RI-FILLER: seeded occupancy over the 1k setting. ".repeat(240), { createdAt: new Date(1_760_000_002_000).toISOString(), usage: { inputTokens: 24_000, outputTokens: 400, totalTokens: 24_400 } }),
    row("ri-user-2", "user", TAIL_MARKER, { createdAt: new Date(1_760_000_003_000).toISOString() }),
  ];
  function respond(record) {
    if (isSummaryRequest(record)) {
      return { text: HANDOFF };
    }
    if (record.raw.includes("[main-session handoff")) return { text: "RI-CONTINUED: replying on the installed handoff." };
    return { text: "RI-PRE-REPLY: seeded history reply." };
  }

  let tree = null;
  let driver = null;
  try {
    return await withServer(respond, async ({ model, baseUrl }) => {
      tree = requireRunnableTree();
      const seeded = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Restart-immediate handoff fixture", rows: seedRows });
      const sessionId = seeded.sessionId;
      runResult.seeded = seeded;

      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXRI" });
      await driver.launch();
      try {
        await openSession(driver, sessionId, "restart-immediate session");
        await setMainHandoff(driver, "Context size", "1", { kind: "context-tokens", value: 1000 }, "restart-immediate settings");
        await closeMainSettings(driver, sessionId, "restart-immediate settings closed");
        await openSession(driver, sessionId, "restart-immediate session after settings");

        // Install the MAIN handoff — and nothing else. No manual rebuild
        // follows before the restart; that is the point of this variant.
        const before = model.state.requests.length;
        await promptAndSettle(driver, model, sessionId, "RI-CONTINUE: continue the fixture task.", "restart-immediate trigger turn");
        const summaryReq = await waitForRequest(model, (r) => isSummaryRequest(r), "isolated summary request fired", before);
        assert.deepEqual(summaryReq.toolNames ?? [], [], "the summary request declares no tools");
        const continued = await waitForRequest(model, (r) => r.index > summaryReq.index && !isSummaryRequest(r) && framedInjections(r).length === 1, "framed MAIN handoff injection installed", before);
        assert.ok(JSON.stringify(framedInjections(continued)[0]).includes(HANDOFF), "the installed injection carries the isolated summary text");
        assertNoModelHandoffExposure(model.state.requests.slice(before), "restart-immediate trigger");

        // Durable identity, read from the host line before any restart.
        const detailAfterInstall = await driver.sessionDetail(sessionId);
        const checkpoint = detailAfterInstall.compaction;
        assert.ok(checkpoint?.id, "a checkpoint was installed by the MAIN handoff");
        const details = checkpoint.details ?? {};
        assert.equal(details.strategy, "task_flow", "the MAIN handoff checkpoint files the task_flow strategy family");
        assert.equal(details.rebuildMode, "message_flow", "the MAIN handoff checkpoint records the message_flow projection");
        // Identity-only record: exactly {version, generation} — no body
        // field is written any more (the injection lives in the retained
        // tail; the record's only job is seeding the generation count).
        assert.deepEqual(details.mainHandoff, { version: 1, generation: 1 }, "details.mainHandoff is the exact identity record {version:1,generation:1} (no text field)");
        // The BODY is verified where it actually lives: the checkpoint's
        // retained tail carries the framed injection verbatim.
        const retainedJson = JSON.stringify(checkpoint.retainedTail ?? []);
        assert.ok(retainedJson.includes(HANDOFF), "the retained tail carries the exact handoff body");
        assert.ok(retainedJson.includes("[main-session handoff 1]"), "the retained-tail injection carries its framing");
        runResult.phases.installed = { checkpointId: checkpoint.id, throughMessageId: checkpoint.throughMessageId, generation: details.mainHandoff.generation, summaryIndex: summaryReq.index };

        // Isolate durable restoration from re-evaluation: turn the
        // setting Off BEFORE quitting (the relaunched runtime captures
        // Off at launch). Without this, the resumed prompt would
        // legitimately re-cross the still-crossed 1k threshold and fire
        // a generation-2 summary — a correct rearm, but it would move
        // the post-boundary tail into the new checkpoint's projected
        // head and make the restored gen-1 view unobservable. With Off,
        // the resumed turn must send ZERO summaries and ride exactly
        // the gen-1 checkpoint restored above. (Re-enabled reentry /
        // latest-only is already covered by the main suite's phase C.)
        await openMainSettings(driver);
        // `openMainSettings` short-circuits on DOM presence, but after
        // the earlier close the settings plate is retained-but-not-
        // presented (trigger exists, invisible): clicking it opens no
        // menu. Present the plate through the real nav control first,
        // and only pick Off once the trigger is actually visible.
        const presented = await driver.evaluate(`document.querySelector('.secondary-window.is-active')?.getAttribute("data-secondary-window-root") ?? null`);
        if (presented !== "settings") {
          await driver.evaluate(`document.querySelector('[data-nav="settings"]')?.click()`);
          await waitFor(
            () => driver.evaluate(`(() => { const t=document.querySelector('[data-testid="main-self-handoff-section"] button.settings-menu-select-trigger'); return Boolean(t) && t.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true }); })()`).catch(() => false),
            30_000,
            "restart-immediate: settings plate presented with visible mode trigger",
          );
        }
        await pickMainMode(driver, "Off");
        await waitFor(async () => (await savedMainSetting(driver))?.kind === "off", 15_000, "restart-immediate: main setting turned off before restart");
        await closeMainSettings(driver, sessionId, "restart-immediate: settings closed before restart");
        await openSession(driver, sessionId, "restart-immediate session after turning Off");
        runResult.phases.settingOffBeforeRestart = { kind: "off" };
      } finally {
        await driver.stop();
      }

      // Restart IMMEDIATELY: quit + relaunch, no manual rebuild in between.
      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXRI" });
      await driver.launch();
      try {
        await openSession(driver, sessionId, "restart-immediate session after relaunch");
        const detail = await driver.sessionDetail(sessionId);
        assert.deepEqual(detail.compaction?.details?.mainHandoff, { version: 1, generation: 1 }, "after restart the governing checkpoint is still the MAIN handoff identity {version:1,generation:1}");
        // Body intact after restart — read from the retained tail (the
        // sole durable home of the injection), not from the identity record.
        assert.ok(JSON.stringify(detail.compaction?.retainedTail ?? []).includes(HANDOFF), "after restart the retained tail still carries the exact handoff body");

        // Raw transcript intact: every seeded row present, no fake user row
        // for the injection or the notice, and the summary text appears in
        // NO raw row at all — under the runtime-owned protocol it is never
        // an assistant transcript row (no settle amend, no tool arguments);
        // its only homes are the checkpoint retained tail and the
        // transient framed injection.
        const rawMessages = detail.messages ?? [];
        const rawIds = rawMessages.map((m) => m.id);
        for (const seededRow of seedRows) {
          assert.ok(rawIds.includes(seededRow.id), `raw transcript still holds seeded row ${seededRow.id}`);
        }
        const fakeUserRows = rawMessages.filter((m) => m.role === "user" && JSON.stringify(m).includes("[main-session handoff"));
        assert.equal(fakeUserRows.length, 0, "no raw user row was fabricated for the injection");
        const noticeUserRows = rawMessages.filter((m) => m.role === "user" && JSON.stringify(m.content ?? "").includes(NOTICE_OPEN));
        assert.equal(noticeUserRows.length, 0, "no raw user row was fabricated for the boundary notice");
        const handoffRows = rawMessages.filter((m) => JSON.stringify(m).includes(HANDOFF));
        assert.equal(handoffRows.length, 0, "the summary text lives in no raw transcript row (never assistant prose, never tool arguments)");
        runResult.phases.rawIntact = { rawIds, handoffRows: handoffRows.map((m) => m.id) };

        // Effective context after restart: latest injection once, then the
        // post-boundary raw tail verbatim, exactly one boundary notice.
        const beforeRestart = model.state.requests.length;
        await promptAndSettle(driver, model, sessionId, "RI-AFTER-RESTART: continue after the restart.", "restart-immediate resumed turn");
        const resumed = await waitForRequest(model, (r) => r.index >= beforeRestart && !isSummaryRequest(r) && requestText(r.body).includes(MESSAGE_NOTICE), "resumed request uses the installed MAIN handoff checkpoint", beforeRestart);
        // Off was captured at relaunch: zero summaries on the resumed
        // turn, so the request above rides the exact restored gen-1
        // checkpoint (asserted durable above), not a re-evaluated gen-2.
        assert.equal((await savedMainSetting(driver))?.kind, "off", "after restart the saved setting is Off (launch-captured)");
        assert.equal(model.state.requests.slice(beforeRestart).filter(isSummaryRequest).length, 0, "resumed turn sends ZERO summaries with the setting Off");
        assertNoModelHandoffExposure(model.state.requests.slice(beforeRestart), "restart-immediate resumed");
        const framed = framedInjections(resumed);
        assert.equal(framed.length, 1, "exactly one injection rides the resumed request (no duplicate after restart)");
        assert.equal(framed[0].role, "user", "the resumed injection rides the user role transiently");
        assert.ok(JSON.stringify(framed[0]).includes(HANDOFF), "the resumed injection is the latest handoff text");
        assert.equal(count(requestText(resumed.body), NOTICE_OPEN), 1, "exactly one boundary notice after restart");
        const notices = noticeIndexes(resumed);
        assert.equal(notices.length, 1, "one notice message in the resumed request");
        const tailText = JSON.stringify((resumed.messages ?? []).slice(notices[0] + 1));
        const headText = JSON.stringify((resumed.messages ?? []).slice(0, notices[0] + 1));
        // The install boundary is the trigger turn's last raw row, so the
        // seeded rows and the trigger prompt are in the projected head;
        // the assistant reply written on the installed handoff is the
        // first post-boundary raw row and reaches the resumed request
        // verbatim behind the notice.
        assert.ok(headText.includes(TAIL_MARKER), "the pre-boundary user row survives in the projected head");
        assert.ok(tailText.includes("RI-CONTINUED: replying on the installed handoff."), "the post-boundary raw tail reaches the resumed request verbatim");
        // Wire order after the notice is: the single framed injection,
        // then the raw tail — no tool receipt follows it under the
        // runtime-owned protocol. The injection must appear exactly once
        // there and never again inside the tail proper.
        const suffix = (resumed.messages ?? []).slice(notices[0] + 1);
        assert.ok(JSON.stringify(suffix[0]).includes("[main-session handoff"), "the framed injection immediately follows the notice");
        assert.ok(!JSON.stringify(suffix.slice(1)).includes("[main-session handoff"), "the injection is not duplicated into the raw tail");
        runResult.phases.resumed = { requestIndex: resumed.index, framedCount: framed.length, summaries: 0, settingOff: true };

        // Genuine renderer reload: the panel state and undo availability
        // must be re-derived from the durable chain by the fresh renderer.
        await driver.evaluate(`location.reload()`);
        await waitFor(
          () => driver.evaluate(`Boolean(window.__PI_DESKTOP__ && window.piDesktop && !document.querySelector(".app-shell.is-booting"))`).catch(() => false),
          120_000,
          "renderer shell ready after genuine reload",
        );
        await openSession(driver, sessionId, "restart-immediate session after renderer reload");
        await driver.openContextInspector();
        const panel = await driver.assertNoContextRebuildChooser("restart-immediate panel after reload");
        assert.equal(panel.mode, null, "after reload the panel offers no mode chooser (the durable self-handoff projection is not selectable)");
        assert.equal(panel.undoDisabled, false, "after reload undo is available from the durable chain (no live store state)");
        const rows = await driver.rebuildRows();
        assert.equal(rows.length, 1, "after reload exactly one rebuild row is drawn");
        assert.equal(rows[0].mode, "message_flow", "the reloaded row names the durable projection");
        runResult.phases.afterReload = { panelMode: panel.mode, undoDisabled: panel.undoDisabled, rebuildRows: rows };

        // Undo from that durable state, through the composer path.
        const undoMark = await undoViaComposer(driver);
        assert.ok(undoMark?.id === undefined || typeof undoMark.id === "string", "undo installed a restore checkpoint");
        const afterUndo = await driver.sessionDetail(sessionId);
        assert.equal(afterUndo.compaction?.details?.strategy, "context_restore", "after undo the governing checkpoint is the restore");
        assert.equal(afterUndo.compaction?.details?.mainHandoff, undefined, "the restore carries no mainHandoff record (generic projector, no special flag)");
        const restoredRows = await driver.rebuildRows();
        assert.equal(restoredRows.length, 0, "undo removes the rebuild row");
        runResult.phases.undo = { restoreCheckpointId: afterUndo.compaction?.id ?? null };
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
