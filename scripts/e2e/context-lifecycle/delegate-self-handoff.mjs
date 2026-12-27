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
import { openSession } from "../main-handoff-ui.mjs";
import { waitFor } from "../wait.mjs";
import { closeSubagentPanel, openSubagentTabByTitle } from "../agent-organization-ui.mjs";
import {
  ASK_TEXT,
  SCENARIO,
  assertClean,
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

// Child-owned (runtime) self-handoff end to end: the MAIN handoff is OFF
// and the SUBAGENT setting is tool-calls=1, set through genuine settings
// IPC before the session is opened. The parent delegates once; the
// delegate's first ordinary turn emits Read(notes.txt) — its first tool
// call crosses the threshold-1 boundary, so the runtime fires ONE
// isolated summary (no tools, the handoff-assistant system marker),
// installs "[Delegated-task handoff 1]", and the delegate continues on
// the SAME model with no retired handoff tool/reminder exposure. The
// delegate's final report reaches the parent through TaskWait under the
// same delegation id, and the durable checkpoint is read back from the
// main session's Task row details when sessionDetail exposes it.
export async function runDelegateSelfHandoff({ keep, modeArg }) {
  const paths = createTaskflowWorkspace("pi-ctx-delegate-self-handoff", keep);
  const runResult = { scenario: SCENARIO, mode: modeArg, phases: {} };
  const DELEGATE_BRIEF = "DSH-DELEGATE-BRIEF: read notes.txt and report it.";
  const DSH_SUMMARY = "DSH-SUMMARY-V1: **DSH-GEN1-STRONG** delegate read notes.txt; continue from this handoff and report.";
  const DSH_SUMMARY_V2 = "DSH-SUMMARY-V2: **DSH-GEN2-STRONG** second delegate segment read notes.txt again; continue from the latest handoff and report.";
  const DSH_REPORT = "DSH-REPORT: delegate finished after the child-owned handoff.";
  const HANDOFF_MARKER = "[Delegated-task handoff 1]";
  const HANDOFF_MARKER_V2 = "[Delegated-task handoff 2]";
  const state = { taskCalls: 0, readCalls: 0, taskWaitCalls: 0, delegationId: null, summaryCalls: 0 };
  // Small seed on purpose: the parent turn must stay well under any
  // context threshold (main handoff is off anyway); the crossing signal
  // is the delegate's single Read tool call, not seeded bulk.
  const seedRows = [
    row("dsh-user-1", "user", "DSH-SEED: a short history for the delegate self-handoff phase.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
    row("dsh-assistant-1", "assistant", "DSH-SEED-REPLY: ready to delegate.", { createdAt: new Date(1_760_000_002_000).toISOString() }),
    row("dsh-user-2", "user", "DSH-SEED-2: delegate now and wait for the report.", { createdAt: new Date(1_760_000_003_000).toISOString() }),
  ];

  function respond(record) {
    const raw = record.raw;
    const tools = record.toolNames ?? [];
    // The isolated summary request FIRST: its serialized conversation
    // contains the delegate brief, the Read call and its result, so any
    // text branch below could otherwise claim it. Identification is by
    // wire shape only (no tools, handoff-assistant system marker).
    if (isSummaryRequest(record)) {
      state.summaryCalls += 1;
      return { text: state.summaryCalls === 1 ? DSH_SUMMARY : DSH_SUMMARY_V2 };
    }
    // The delegate's generation-2 continuation: the second segment's
    // Read crossed tool-calls=1 again and the latest handoff installed.
    if (raw.includes(HANDOFF_MARKER_V2)) {
      return { text: DSH_REPORT };
    }
    // The delegate's post-install (gen-1) continuation: do the segment's
    // real work — a SECOND Read, which crosses the threshold again and
    // installs generation 2 (latest-only on the same Task).
    if (raw.includes(HANDOFF_MARKER) && state.readCalls === 1) {
      state.readCalls += 1;
      return { calls: [{ id: "dsh-read-call-2", name: "Read", args: { path: "notes.txt" } }] };
    }
    // The parent receiving the delegate's settlement through TaskWait:
    // the report text is in this request's tool results, and the turn
    // ends with the scripted final answer naming the received report.
    if (raw.includes(DSH_REPORT) && state.taskWaitCalls >= 1 && tools.includes("TaskWait")) {
      return { text: "DSH-PARENT-FINAL: delegate report received across the child-owned handoff." };
    }
    // The delegate's first ordinary turn: emit the ONE Read tool call
    // that crosses the tool-calls=1 threshold at its boundary.
    if (lastUserText(record).includes(DELEGATE_BRIEF) && state.readCalls === 0) {
      state.readCalls += 1;
      return { calls: [{ id: "dsh-read-call", name: "Read", args: { path: "notes.txt" } }] };
    }
    // The parent's opening turn: start the real delegate exactly once.
    if (raw.includes("DSH-DELEGATE-NOW") && state.taskCalls === 0 && tools.includes("Task")) {
      state.taskCalls += 1;
      return { calls: [{ id: "dsh-task-call", name: "Task", args: { agent: "general", description: "Read notes via delegate self-handoff", task: DELEGATE_BRIEF } }] };
    }
    // After the Task started receipt lands, converge on the same
    // delegation with one TaskWait.
    const started = startedDelegationId(record);
    if (started) state.delegationId = started;
    if (started && state.taskWaitCalls === 0 && tools.includes("TaskWait")) {
      state.taskWaitCalls += 1;
      return { calls: [{ id: "dsh-wait-call", name: "TaskWait", args: { delegationIds: [state.delegationId] } }] };
    }
    if (started) return { text: "DSH-STARTED-ACK: delegate running; waiting for its report." };
    return { text: "DSH-PRE-REPLY: seeded history reply." };
  }

  let tree = null;
  let driver = null;
  try {
    return await withServer(respond, async ({ model, baseUrl }) => {
      tree = requireRunnableTree();
      writeFileSync(join(paths.projectDir, "notes.txt"), "DSH-NOTE-CONTENTS: fixture note read by the delegate.\n");
      const seeded = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Delegate self-handoff fixture", rows: seedRows });
      const sessionId = seeded.sessionId;
      runResult.seeded = seeded;

      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXDSH" });
      await driver.launch();
      try {
        // Genuine settings IPC BEFORE opening the session, so the live
        // runtime adopts them for the very first turn: subagent
        // self-handoff at tool-calls=1 (the delegate's single Read
        // crosses it), main self-handoff off (the parent never fires).
        const SETTINGS_GET = "window.piDesktop.channels.invoke.settingsGet";
        const SETTINGS_SET = "window.piDesktop.channels.invoke.settingsSet";
        const current = await driver.invoke(SETTINGS_GET);
        assert.ok(current && typeof current === "object", "settingsGet returned the current settings object before openSession");
        await driver.invoke(SETTINGS_SET, {
          ...current,
          subagentSelfHandoff: { kind: "tool-calls", value: 1 },
          mainSelfHandoff: { kind: "off" },
        });
        const saved = await driver.invoke(SETTINGS_GET);
        assert.equal(saved?.subagentSelfHandoff?.kind, "tool-calls", "saved subagentSelfHandoff kind reads back over IPC");
        assert.equal(saved?.subagentSelfHandoff?.value, 1, "saved subagentSelfHandoff value reads back over IPC");
        assert.equal(saved?.mainSelfHandoff?.kind, "off", "saved mainSelfHandoff is off over IPC");
        runResult.phases.settings = { subagentSelfHandoff: saved.subagentSelfHandoff, mainSelfHandoff: saved.mainSelfHandoff };

        await openSession(driver, sessionId, "delegate-self-handoff session");

        const before = model.state.requests.length;
        const promptPromise = promptAndSettle(
          driver,
          model,
          sessionId,
          "DSH-DELEGATE-NOW: delegate reading notes.txt, then wait for its report.",
          "delegate-self-handoff turn",
        );

        const delegateReq = await waitForRequest(
          model,
          (r) => r.index >= before && lastUserText(r).includes(DELEGATE_BRIEF) && !isSummaryRequest(r),
          "delegate first request reached the provider",
          before,
        );
        const summaryReq = await waitForRequest(
          model,
          (r) => r.index > delegateReq.index && isSummaryRequest(r),
          "isolated child-owned summary request after the delegate Read",
          before,
        ).catch(async (error) => {
          const dump = model.state.requests.slice(before).map((r) => ({
            index: r.index,
            summary: isSummaryRequest(r),
            marker: r.raw.includes(HANDOFF_MARKER),
            model: r.model,
            tools: r.toolNames,
            lastUser: lastUserText(r).slice(0, 160),
          }));
          console.error(`DEBUG delegate-self-handoff awaiting summary requests=${JSON.stringify(dump)} state=${JSON.stringify(state)}`);
          throw error;
        });
        assert.deepEqual(summaryReq.toolNames ?? [], [], "the child-owned summary request declares no tools");

        const continued = await waitForRequest(
          model,
          (r) => r.index > summaryReq.index && !isSummaryRequest(r) && r.raw.includes(HANDOFF_MARKER),
          "post-handoff delegate continuation request",
          before,
        ).catch(async (error) => {
          const dump = model.state.requests.slice(before).map((r) => ({
            index: r.index,
            summary: isSummaryRequest(r),
            markerCount: count(r.raw, HANDOFF_MARKER),
            model: r.model,
            tools: r.toolNames,
            lastUser: lastUserText(r).slice(0, 160),
          }));
          console.error(`DEBUG delegate-self-handoff awaiting continuation requests=${JSON.stringify(dump)} state=${JSON.stringify(state)}`);
          throw error;
        });
        assert.equal(count(continued.raw, HANDOFF_MARKER), 1, "the post-handoff delegate request carries the handoff marker exactly once");
        assert.ok(continued.raw.includes(DSH_SUMMARY), "the post-handoff delegate request carries the isolated summary text");
        assert.equal(continued.model, delegateReq.model, "the post-handoff delegate request runs on the same model as the delegate's first request");
        assert.equal(summaryReq.model, delegateReq.model, "the isolated summary request runs on the same model as the delegate");
        assert.ok(!(continued.toolNames ?? []).includes("SubagentHandoff"), "the post-handoff delegate request offers no retired SubagentHandoff tool");
        assert.ok(!(continued.toolNames ?? []).includes("MainHandoff"), "the post-handoff delegate request offers no retired MainHandoff tool");
        assert.ok(!continued.raw.includes(ASK_TEXT), "the post-handoff delegate request carries no retired handoff ask/reminder");
        assert.ok(!continued.raw.includes("SubagentHandoff"), "the post-handoff delegate request carries no retired SubagentHandoff exposure");

        // The delegate's final report must reach the SAME delegation's
        // TaskWait in the parent: a later parent request carries
        // DSH-REPORT in its tool results.
        const delivered = await waitForRequest(
          model,
          (r) => r.index > continued.index && r.raw.includes(DSH_REPORT) && (r.toolNames ?? []).includes("TaskWait"),
          "delegate report delivered into the parent TaskWait continuation",
          before,
        );
        await promptPromise;

        const slice = model.state.requests.slice(before);
        assert.equal(slice.filter(isSummaryRequest).length, 2, "exactly two isolated summaries fired (gen-1 segment + gen-2 segment, latest-only)");
        assert.equal(state.taskCalls, 1, "exactly one Task was issued");
        assert.equal(state.readCalls, 2, "exactly two Reads were issued by the delegate (one per segment)");
        assert.equal(state.taskWaitCalls, 1, "exactly one TaskWait was issued");
        assert.ok(state.delegationId, "the Task started receipt recorded a delegation id");
        assertNoModelHandoffExposure(slice, "delegate-self-handoff");
        for (const record of slice) {
          assert.ok(!(record.toolNames ?? []).includes("SubagentHandoff"), `delegate-self-handoff: request ${record.index} must not offer the retired SubagentHandoff tool`);
        }
        runResult.phases.handoff = {
          delegateIndex: delegateReq.index,
          summaryIndex: summaryReq.index,
          continuedIndex: continued.index,
          deliveredIndex: delivered.index,
          model: delegateReq.model,
          delegationId: state.delegationId,
          taskCalls: state.taskCalls,
          readCalls: state.readCalls,
          taskWaitCalls: state.taskWaitCalls,
        };

        // Durable checkpoint: the runtime callback persists the installed
        // boundary onto the main session's Task row details. Same-Task
        // retention is latest-only, so exactly the generation-2 record
        // survives — the UI must never fabricate a generation-1 history row.
        const detail = await driver.sessionDetail(sessionId);
        const checkpoints = [];
        (function collect(value, seen = new Set()) {
          if (!value || typeof value !== "object" || seen.has(value)) return;
          seen.add(value);
          if (value.handoffCheckpoint && typeof value.handoffCheckpoint === "object") checkpoints.push(value.handoffCheckpoint);
          for (const child of Object.values(value)) collect(child, seen);
        })(detail);
        assert.ok(checkpoints.length > 0, "the installed handoffCheckpoint is readable from the Task row details via sessionDetail");
        const latest = checkpoints[checkpoints.length - 1];
        assert.equal(latest.generation, 2, "the durable handoffCheckpoint retained on the Task is the latest generation 2 (same-Task latest-only)");
        assert.ok(String(latest.summary ?? "").includes(HANDOFF_MARKER_V2), "the durable handoffCheckpoint summary carries the generation-2 marker");
        assert.ok(String(latest.summary ?? "").includes(DSH_SUMMARY_V2), "the durable handoffCheckpoint summary carries the generation-2 isolated summary text");
        assert.equal(latest.delegationId, state.delegationId, "the durable checkpoint belongs to this delegation");
        assert.ok(typeof latest.throughRowId === "string" && latest.throughRowId.length > 0, "the durable checkpoint anchors at a real throughRowId");
        runResult.phases.durableHandoff = { accessible: true, checkpoints: checkpoints.length, generation: latest.generation, delegationId: latest.delegationId ?? null, throughRowId: latest.throughRowId };

        // ---- Rendered visibility: open the REAL subagent panel and use it.
        // The NEW runtime-owned row (not the legacy SubagentHandoff tool
        // row) must be drawn exactly once, anchored at the durable
        // throughRowId for this delegation, generation 2 only. Expanding
        // it renders the retained latest summary as Markdown; copying
        // copies that exact text.
        await installClipboardRecorder(driver);
        await openSubagentTabByTitle(driver, "Read notes via delegate self-handoff");
        // Panel hydration readiness: opening the tab mounts it before
        // the transcript rows have hydrated (immediate read can see
        // []). Bounded-wait for the AUTHORITATIVE row - this
        // delegation, generation 2, anchored at the durable
        // throughRowId - before the count/identity asserts below.
        // Readiness polling only: no retry of the open, no weakening.
        let panelRows = [];
        await waitFor(
          async () => {
            panelRows = await handoffRows(driver, { scope: "panel" });
            return panelRows.some(
              (r) => r.delegationId === state.delegationId && r.generation === "2" && r.throughRowId === latest.throughRowId,
            );
          },
          30_000,
          "delegate-self-handoff: panel hydrated with the authoritative gen-2 row (delegation/generation/throughRowId)",
        );
        assert.equal(panelRows.length, 1, `the subagent panel draws exactly one NEW handoff row (latest-only, no fabricated gen-1 history), saw ${JSON.stringify(panelRows)}`);
        const panelRow = panelRows[0];
        assert.equal(panelRow.generation, "2", "the panel handoff row is generation 2");
        assert.equal(panelRow.throughRowId, latest.throughRowId, "the panel row anchors at the durable throughRowId");
        assert.equal(panelRow.delegationId, state.delegationId, "the panel row names this delegation");
        const expanded = await expandHandoffSummary(driver, { scope: "panel", delegationId: state.delegationId, throughRowId: latest.throughRowId, generation: 2, strongMarker: "DSH-GEN2-STRONG", expectedText: DSH_SUMMARY_V2.replaceAll("**", "") });
        assert.equal(expanded.expanded, "true", "the toggle reports expanded after the real click");
        assert.ok(expanded.text.includes("DSH-SUMMARY-V2"), "the expanded body carries the retained latest summary text");
        assert.ok(!expanded.text.includes("DSH-GEN1-STRONG"), "the expanded body never resurrects the superseded generation-1 summary");
        const copied = await clickHandoffCopy(driver, { scope: "panel", delegationId: state.delegationId, throughRowId: latest.throughRowId, generation: 2 });
        assert.ok(copied.some((text) => text.includes("DSH-SUMMARY-V2")), `copying the row copies the exact retained summary, saw ${JSON.stringify(copied)}`);
        runResult.phases.panelVisibility = { rows: panelRows, copiedSummary: true };
        await closeSubagentPanel(driver, { titleText: "Read notes via delegate self-handoff" });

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
