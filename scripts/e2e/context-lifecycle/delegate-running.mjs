import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requireRunnableTree,
  row,
  seedSession,
} from "../taskflow-harness.mjs";
import { waitFor } from "../wait.mjs";
import { closeMainSettings, openSession } from "../main-handoff-ui.mjs";
import {
  HANDOFF_MAX_RAW_ATTEMPTS,
  SCENARIO,
  activityIsGenerating,
  assertClean,
  assertNoLiveHandoffActivity,
  assertNoModelHandoffExposure,
  clickHandoffCopy,
  expandHandoffSummary,
  framedInjections,
  gate,
  handoffRows,
  installClipboardRecorder,
  isSummaryRequest,
  lastUserText,
  promptAndSettle,
  setMainHandoff,
  startedDelegationId,
  waitForHandoffActivity,
  waitForRequest,
  withServer,
} from "./fixture.mjs";

export async function runDelegateRunning({ keep, modeArg }) {
  const paths = createTaskflowWorkspace("pi-ctx-delegate-running", keep);
  const runResult = { scenario: SCENARIO, mode: modeArg, phases: {} };
  const DELEGATE_BRIEF = "GATED-DELEGATE-BRIEF: read notes.txt and report it.";
  const DELEGATE_REPORT = "GATED-DELEGATE-REPORT: the gated notes contents.";
  const HANDOFF = "HANDOFF-WHILE-DELEGATE-RUNNING: **DR-STRONG** the gated delegate is still reading notes.txt; wait for its report before answering.";
  const delegateGate = gate();
  const mainSummaryGate = gate();
  const state = { taskCalls: 0, taskWaitCalls: 0, delegationId: null };
  // Small seed on purpose: with the setting ON from the start, the first
  // (delegate-starting) turn must stay UNDER the threshold so no summary
  // fires before Task is issued; the big second prompt below is what
  // crosses it while the delegate is gated.
  const seedRows = [
    row("dr-user-1", "user", "DR-SEED: a short history for the delegate phase.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
    row("dr-assistant-1", "assistant", "DR-SEED-REPLY: ready to delegate.", { createdAt: new Date(1_760_000_002_000).toISOString() }),
    row("dr-user-2", "user", "DR-SEED-2: delegate now and prepare the answer.", { createdAt: new Date(1_760_000_003_000).toISOString() }),
  ];

  function respond(record) {
    const raw = record.raw;
    const lastUser = lastUserText(record);
    // The isolated summary request FIRST: its serialized conversation can
    // contain the delegate brief and the crossing prompt, so any
    // text-based branch below could otherwise claim it (and even hold it
    // at the delegate gate). Identification is by wire shape only.
    if (isSummaryRequest(record)) {
      // Hold ONLY the prompt-2 crossing summary (its serialized history
      // carries DR-BIG-BODY). Holding turn 1's summary (if one fires)
      // would deadlock the parent-parked wait below, whose release is
      // sequenced after that wait.
      if (record.raw.includes("DR-BIG-BODY") && !(state.mainSummaries ?? 0)) {
        state.mainSummaries = 1;
        return { hold: mainSummaryGate.promise, text: HANDOFF };
      }
      return { text: HANDOFF };
    }
    // The delegate's own request: held at the gate until the scenario
    // releases it — a real provider-boundary hold, not a timer.
    if (lastUser.includes(DELEGATE_BRIEF)) {
      return { hold: delegateGate.promise, text: DELEGATE_REPORT };
    }
    if (raw.includes("DR-DELEGATE-NOW") && state.taskCalls === 0 && (record.toolNames ?? []).includes("Task")) {
      state.taskCalls += 1;
      return { calls: [{ id: "dr-task-call", name: "Task", args: { agent: "general", description: "Read gated notes", task: DELEGATE_BRIEF } }] };
    }
    // After the Task receipt lands, the model asks to wait before doing
    // anything else — but only once the handoff framed injection is in
    // view, i.e. the wait is issued from the post-handoff continuation.
    const started = startedDelegationId(record);
    if (started) state.delegationId = started;
    if (raw.includes("[main-session handoff") && state.taskWaitCalls === 0 && state.delegationId && (record.toolNames ?? []).includes("TaskWait")) {
      state.taskWaitCalls += 1;
      return { calls: [{ id: "dr-wait-call", name: "TaskWait", args: { delegationIds: [state.delegationId] } }] };
    }
    if (raw.includes(DELEGATE_REPORT)) return { text: "DR-FINAL-AFTER-DELEGATE: report received across the handoff." };
    if (raw.includes("[main-session handoff")) return { text: "DR-CONTINUED-AFTER-HANDOFF: still waiting on the delegate." };
    if (started) return { text: "DR-STARTED-ACK: delegate running; preparing the answer." };
    return { text: "DR-PRE-REPLY: seeded history reply." };
  }

  let tree = null;
  let driver = null;
  try {
    return await withServer(respond, async ({ model, baseUrl }) => {
      tree = requireRunnableTree();
      writeFileSync(join(paths.projectDir, "notes.txt"), "gated fixture note\n");
      const seeded = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Delegate-running handoff fixture", rows: seedRows });
      const sessionId = seeded.sessionId;
      runResult.seeded = seeded;

      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXDR" });
      await driver.launch();
      try {
        await openSession(driver, sessionId, "delegate-running session");
        await setMainHandoff(driver, "Context size", "1", { kind: "context-tokens", value: 1000 }, "delegate-running settings");
        await closeMainSettings(driver, sessionId, "delegate-running settings closed");
        await openSession(driver, sessionId, "delegate-running session after settings");

        // 1. Start the REAL delegate. Its first provider request is held at
        //    the gate, so the delegation is genuinely running (not finished,
        //    not yet started) while everything below happens. Enabling the
        //    setting only mid-flight does not reach the live runtime (a
        //    changed threshold retires the runtime for the NEXT prompt,
        //    and a running delegation pins it), so the setting is ON from
        //    the start and this small first turn stays under threshold.
        const beforeTask = model.state.requests.length;
        // The starting turn never goes idle while the delegate is gated:
        // production keeps the parent turn open for running delegations
        // (activity `waiting-subagents`, `isRunning: true`). Its real
        // quiescent point is that parked waiting state, so settle on it
        // explicitly instead of on idle.
        const promptPromise = (async () => {
          // Same submission probe promptAndSettle uses — a prompt that
          // never landed in the composer must fail here in seconds, not
          // surface as a 90s provider-request timeout.
          const startText = "DR-DELEGATE-NOW: delegate reading notes.txt, then wait for its report.";
          await driver.sendPrompt(startText);
          const probeText = startText.replace(/\s+/g, " ").trim().slice(0, 48);
          await waitFor(
            async () => {
              if (model.state.requests.length > beforeTask) return true;
              return driver.evaluate(
                `Boolean(document.querySelector('[data-scroll-owner="transcript"]')) && (document.body?.textContent ?? "").replace(/\\s+/g, " ").includes(${JSON.stringify(probeText)})`,
              ).catch(() => false);
            },
            20_000,
            "delegate-running delegate turn: prompt submitted",
          );
          await waitForRequest(
            model,
            // Not lastUserText: above threshold the transient ask is
            // appended after the prompt as the last user message.
            (r) => r.index >= beforeTask && JSON.stringify(r.messages ?? []).includes("DR-DELEGATE-NOW"),
            "delegate-starting request reached the provider",
            beforeTask,
          ).catch((error) => {
            console.error(`DEBUG delegate-start requests=${JSON.stringify(model.state.requests.slice(beforeTask).map((r) => ({ index: r.index, lastUser: lastUserText(r).slice(0, 160), roles: (r.messages ?? []).map((m) => m.role) })))}`);
            throw error;
          });
          await waitFor(
            async () => {
              const status = await driver.agentStatusOrNull(sessionId);
              if (!status) return false;
              return status.isRunning === true && status.activity?.phase === "waiting-subagents";
            },
            60_000,
            "delegate-running delegate turn: parent parked waiting on the gated delegate",
          );
        })();
        const delegateReq = await waitForRequest(model, (r) => lastUserText(r).includes(DELEGATE_BRIEF), "delegate request reached the held gate", beforeTask);
        const startedReq = await waitForRequest(model, (r) => r.index > delegateReq.index && Boolean(startedDelegationId(r)), "main model received the Task started receipt with a delegation id", beforeTask);
        const delegationId = startedDelegationId(startedReq);
        assert.ok(delegationId, "the started receipt recorded a delegation id");
        runResult.phases.delegateStarted = { delegateIndex: delegateReq.index, startedIndex: startedReq.index, delegationId };

        // 2. Send the big prompt WHILE the delegate is still gated: this
        //    turn crosses the threshold at its boundary, the runtime
        //    fires ONE isolated summary (no model submission to arm),
        //    installs, and continues — all with the delegate still
        //    running. The settle promise is deliberately not awaited yet:
        //    the continuation issues TaskWait, which cannot return until
        //    the gate releases.
        await promptPromise; // parent parked waiting-subagents (delegate still gated)
        const parked = await driver.agentStatus(sessionId);
        assert.ok(
          parked.executingDelegationIds?.includes(delegationId),
          "the gated delegation is the one executing while the parent waits",
        );
        // Baseline success rows BEFORE the prompt-2 request: turn 1
        // may have legitimately installed a handoff row of its own.
        // The held-summary assert below is therefore identity-based
        // (no NEW checkpoint id while in flight), not an absolute 0 -
        // an absolute count would condemn that prior real row.
        const baselineRows = await handoffRows(driver);
        const rowIdentity = (r) => r.checkpointId ?? `${r.generation}:${r.messageId}`;
        const baselineIds = new Set(baselineRows.map(rowIdentity));
        const prompt2Promise = promptAndSettle(driver, model, sessionId, `DR-AFTER-SETTINGS: continue, then wait for the gated delegate. ${"DR-BIG-BODY: ".repeat(600)}`, "delegate-running crossing turn");
        const summaryReq = await waitForRequest(
          model,
          (r) => r.index > startedReq.index && isSummaryRequest(r),
          "isolated summary request while the delegate is still gated",
          beforeTask,
        );
        assert.deepEqual(summaryReq.toolNames ?? [], [], "the summary request declares no tools, even with a delegate running");
        // Visibility while the main summary is held AND the delegate is
        // still gated: live generating activity in the MAIN transcript,
        // no success row yet — the two live states must not be conflated.
        const heldMainActivity = await waitForHandoffActivity(driver, activityIsGenerating, "delegate-running: main generating handoff activity visible while the delegate is gated");
        assert.equal(heldMainActivity.maxAttempts, String(HANDOFF_MAX_RAW_ATTEMPTS), "delegate-running: the held activity stamps the raw attempt limit (3)");
        const rowsWhileHeld = await handoffRows(driver);
        const newRowsWhileHeld = rowsWhileHeld.filter((r) => !baselineIds.has(rowIdentity(r)));
        assert.equal(newRowsWhileHeld.length, 0, `delegate-running: no NEW main success row while the summary is in flight (baseline=${JSON.stringify(baselineRows.map(rowIdentity))}, saw new=${JSON.stringify(newRowsWhileHeld)})`);
        mainSummaryGate.release();
        // The summary-input delegation fact is asserted at the END of
        // this scenario (see below): inside the serialized conversation
        // the Task started receipt already names the delegation, so any
        // in-conversation search would mistake that receipt for proof
        // that the runtime fed the summary a direct-delegation fact.
        const continued = await waitForRequest(
          model,
          (r) => r.index > summaryReq.index && !isSummaryRequest(r) && framedInjections(r).length === 1 && JSON.stringify(framedInjections(r)[0]).includes(HANDOFF),
          "post-handoff continuation request while the delegate is still gated",
          beforeTask,
        ).catch(async (error) => {
          const dump = model.state.requests.slice(beforeTask).map((r) => ({
            index: r.index,
            summary: isSummaryRequest(r),
            framed: r.raw.includes("[main-session handoff"),
            tools: r.toolNames,
            lastUser: lastUserText(r).slice(0, 120),
          }));
          console.error(`DEBUG delegate-running post-settings requests=${JSON.stringify(dump)} saved=${JSON.stringify(await driver.evaluate("window.piDesktop.channels.invoke.settingsGet").catch((e) => String(e)))}`);
          throw error;
        });
        const framed = framedInjections(continued);
        assert.equal(framed.length, 1, "exactly one framed handoff injection rides the continuation");
        assert.equal(framed[0].role, "user", "the injection rides the user role transiently");
        runResult.phases.handoffWhileRunning = { summaryIndex: summaryReq.index, continuedIndex: continued.index, delegationId };

        // 3. Release the gate: the held delegate answers, and the report
        //    must reach the SAME delegation's TaskWait in the continuation.
        //    The continuation's model turn issued that wait (respond()
        //    named the pre-install delegation id); releasing now cannot
        //    deadlock it — the wait is pending runtime-side, not at the
        //    provider boundary the scenario holds.
        delegateGate.release();
        await prompt2Promise;
        const waited = await waitForRequest(
          model,
          (r) => r.index > continued.index && r.raw.includes(DELEGATE_REPORT),
          "delegate report delivered into the post-handoff continuation",
          beforeTask,
        );
        // The wait that converges it names the same delegation id: the
        // request issuing TaskWait is followed by one carrying its result.
        const waitCall = [...model.state.requests.slice(beforeTask)].find(
          (r) => r.index > startedReq.index && (r.toolNames ?? []).includes("TaskWait"),
        );
        assert.ok(waitCall, "a TaskWait was issued after the handoff install");
        assert.equal(state.delegationId, delegationId, "the waited delegation is the pre-install delegation (same id)");
        // Wire evidence for the wait's own arguments: the assistant tool
        // call in the NEXT request echoes TaskWait with our delegation id.
        const echoReq = model.state.requests.find(
          (r) => r.index > waitCall.index && JSON.stringify(r.body.messages ?? []).includes("TaskWait") && JSON.stringify(r.body.messages ?? []).includes(delegationId),
        );
        assert.ok(echoReq, `a later request echoes the TaskWait call naming delegation ${delegationId}`);
        // Visibility after install: the main success row for this
        // boundary is drawn (not message-flow), expandable to the exact
        // summary, with no live activity left while TaskWait converged.
        // Sync to idle FIRST: the delivery turn may still be streaming
        // (transcript remounts / disclosure resets under a live turn),
        // which swallows a toggle click through no fault of the row.
        await driver.waitForIdle(sessionId, "delegate-running: settled before row visibility");
        {
          await installClipboardRecorder(driver);
          await waitFor(async () => (await handoffRows(driver)).length >= 1, 30_000, "delegate-running: main handoff row rendered after install");
          const drRows = await handoffRows(driver);
          const drRow = drRows.find((r) => !baselineIds.has(rowIdentity(r)));
          assert.ok(drRow, `delegate-running: the NEW (prompt-2) main handoff row is drawn, baseline=${JSON.stringify(baselineRows)} saw ${JSON.stringify(drRows)}`);
          assert.ok(!/message[- ]?flow/i.test(drRow.label ?? ""), `delegate-running: the new row label never says message-flow, saw ${JSON.stringify(drRow.label)}`);
          const expanded = await expandHandoffSummary(driver, { checkpointId: drRow.checkpointId, generation: drRow.generation, strongMarker: "DR-STRONG" });
          assert.ok(expanded.text.includes(HANDOFF.replaceAll("**", "")), "delegate-running: the expanded row renders the plain visible summary text (markdown markers stripped)");
          const copied = await clickHandoffCopy(driver, { checkpointId: drRow.checkpointId, generation: drRow.generation });
          assert.ok(copied.some((t) => t.includes(HANDOFF)), `delegate-running: copy copies the summary, saw ${JSON.stringify(copied)}`);
          await assertNoLiveHandoffActivity(driver, "delegate-running after install");
          runResult.phases.mainRowVisibility = { baselineRows, rows: drRows, newRow: drRow, heldActivity: heldMainActivity };
        }
        runResult.phases.delivery = {
          deliveredIndex: waited.index,
          waitCallIndex: waitCall.index,
          waitEchoIndex: echoReq.index,
          taskCalls: state.taskCalls,
          taskWaitCalls: state.taskWaitCalls,
        };
        await driver.waitForIdle(sessionId, "delegate-running: final turn settled");
        assertNoModelHandoffExposure(model.state.requests.slice(beforeTask), "delegate-running");
        assertClean(driver, model);
        // Conversation-external delegation fact: strip the serialized
        // `<conversation>` block (the transport's own framing, see
        // `requestSummary` in pi-runtime-compaction-summary.ts) and
        // require the current direct delegation's identity AND a
        // live-status word in what remains — runtime-supplied fact
        // outside the conversation, never the in-conversation Task
        // started receipt. No internal receipt wording is locked, and
        // nothing forces the model to restate either fact in its
        // output. On a runtime that has not landed this fact the
        // assertion is red by design (pending final review); every
        // other assertion above has already passed by this point.
        const outsideConversation = summaryReq.raw.replace(/<conversation>[\s\S]*?<\/conversation>/g, "");
        const hasExternalDelegationFact =
          outsideConversation.includes(delegationId)
          && /running|started|executing|working/i.test(outsideConversation);
        runResult.phases.handoffWhileRunning.summaryExternalDelegationFact = hasExternalDelegationFact;
        assert.ok(
          hasExternalDelegationFact,
          "the isolated summary input carries the current direct delegation identity/status OUTSIDE the serialized conversation (runtime fact, not the Task receipt)",
        );
        return runResult;
      } finally {
        mainSummaryGate.release();
        delegateGate.release();
        await driver.stop();
      }
    });
  } finally {
    removeTaskflowWorkspace(paths);
  }
}
