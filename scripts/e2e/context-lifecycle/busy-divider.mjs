import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { waitFor } from "../wait.mjs";
import {
  createDesktopDriver,
  createTaskflowWorkspace,
  MANUAL_HYBRID_REBUILD_MODE,
  removeTaskflowWorkspace,
  requireRunnableTree,
  row,
  seedSession,
  unwrapAgentStatus,
} from "../taskflow-harness.mjs";
import { openSession } from "../main-handoff-ui.mjs";
import {
  assertClean,
  assertNoModelHandoffExposure,
  count,
  gate,
  HYBRID_NOTICE,
  lastUserText,
  NOTICE_OPEN,
  noticeIndexes,
  promptAndSettle,
  REBUILD_CHANNEL,
  SCENARIO,
  startedDelegationId,
  waitForRequest,
  withServer,
} from "./fixture.mjs";

// Busy-divider scenario (real built Desktop + real host, loopback model
// only): proves the VISIBLE rebuild divider lands before the untouched
// waiting tool batch, live and after a renderer reload and a full
// restart, while the provider replay carries the raw TaskWait pair
// exactly once. One choreography, the single manual hybrid projection
// (no mode on the wire; the legacy file/scenario names stay stable):
//
//   Req1  (live prompt) Task <brief>          -> delegate starts; its own
//                                                first request is HELD at
//                                                the provider gate.
//   Req2  Task receipt landed; parent parks `waiting-subagents`.
//   Req3  (live prompt) TaskWait <id> issued by the parent model; the
//         wait tool starts and stays gated on the held delegate.
//         >>> The unanchored hybrid rebuild is queued on the
//         busy session HERE (frozen at click): the last safely-closed
//         durable row (here the wait prompt's steer row, after the
//         Task result row) is the frozen cut; the TaskWait
//         call/result pair is the untouched waiting batch behind it.
//   Req4  gate released: the delegate answers, TaskWait drains,
//         the rebuild installs at that safe boundary, and the first
//         post-install request must carry the exact raw TaskWait pair
//         (call + result, report verbatim) strictly after the single
//         boundary notice, exactly once — the projected head must not
//         contain the waiting batch at all.
//   Req5  (prompt after relaunch) service-normal reply; the same raw
//         pair replays after the same single notice, exactly once.
//
// DOM contract (the point of this scenario): in the main transcript
// scroller, `.transcript-rebuild-row` renders strictly AFTER the
// logical through row (the frozen-cut fragment carrying the
// checkpoint's logical id, at/after the Task result row) and strictly
// BEFORE every live fragment of the waiting batch (the TaskWait
// lifecycle row, identified by call id / visible "Task wait" text) —
// live after the settle, after a genuine `location.reload()`, and
// after quit + relaunch. The durable record behind the divider must
// carry `logicalThroughMessageId`/`logicalThroughCoord`/
// `logicalThroughPosition` naming that logical row, distinct
// from the physical `throughMessageId` drain tail, with the physical
// coverage unchanged (`throughMessageId` still the capture tail).
//
// The old-record fallback (a checkpoint with no logical fields places
// by its physical boundary) is pinned by
// `scripts/e2e-legacy-rebuild-mark-real-host.mjs` (DOM) and the
// assistant-turns unit tests; this scenario pins the new busy-record
// shape end to end. No sleeps: every sync point is a provider gate, a
// recorded request, the agent status, or a DOM waitFor.

const MODES = ["hybrid"];

const modeTokens = (mode) => {
  const short = "HY";
  return {
    short,
    brief: `BD-${short}-BRIEF: read notes.txt and report it.`,
    report: `BD-${short}-REPORT: the gated notes contents.`,
    final: `BD-${short}-FINAL-REPLY: report received across the rebuild.`,
    resumed: `BD-${short}-RESUMED-REPLY: resumed after the relaunch.`,
    startPrompt: `BD-${short}-START: delegate reading notes.txt, then wait for its report.`,
    waitPrompt: `BD-${short}-WAIT: now wait for the gated delegate.`,
    restartPrompt: `BD-${short}-AFTER-RESTART: continue after the relaunch.`,
    taskCallId: `bd-${short.toLowerCase()}-task-call`,
    waitCallId: `bd-${short.toLowerCase()}-wait-call`,
  };
};

export async function runBusyDivider({ keep, modeArg }) {
  const paths = createTaskflowWorkspace("pi-ctx-busy-divider", keep);
  const runResult = { scenario: SCENARIO, mode: modeArg, phases: {} };
  // Per-mode ids: both sessions share one data dir and message ids are
  // unique across it.
  const seedRowsFor = (mode) => {
    const short = modeTokens(mode).short.toLowerCase();
    return [
      row(`bd-${short}-user-1`, "user", "BD-SEED: a short history for the waiting-batch phase.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
      row(`bd-${short}-assistant-1`, "assistant", "BD-SEED-REPLY: ready to delegate.", { createdAt: new Date(1_760_000_002_000).toISOString() }),
    ];
  };

  // Per-mode live gates/state. The delegate request for a mode is held
  // until that mode's scenario releases it; the TaskWait issue is
  // one-shot per mode (guarded by the state flags below).
  const runtimeByMode = new Map(
    MODES.map((mode) => [
      mode,
      {
        tokens: modeTokens(mode),
        delegateGate: gate(),
        taskIssued: false,
        waitIssued: false,
        delegationId: null,
      },
    ]),
  );
  const modeForRecord = (record) =>
    MODES.find((mode) => {
      const t = runtimeByMode.get(mode).tokens;
      return record.raw.includes(t.brief) || record.raw.includes(t.startPrompt) || record.raw.includes(t.waitPrompt);
    }) ?? null;

  function respond(record) {
    const raw = record.raw;
    const lastUser = lastUserText(record);
    // Resumed-after-relaunch prompts first: their requests carry every
    // mode token, including the report.
    for (const mode of MODES) {
      const t = runtimeByMode.get(mode).tokens;
      if (lastUser.includes(t.restartPrompt)) return { text: t.resumed };
    }
    // The delegate's own request: held at the gate until released.
    for (const mode of MODES) {
      const rt = runtimeByMode.get(mode);
      if (lastUser.includes(rt.tokens.brief)) {
        return { hold: rt.delegateGate.promise, text: rt.tokens.report };
      }
    }
    // Parent final reply once the wait result (report) has landed.
    for (const mode of MODES) {
      const t = runtimeByMode.get(mode).tokens;
      if (raw.includes(t.report) && !lastUser.includes(t.restartPrompt)) {
        // The request that merely ECHOES the TaskWait call (issued
        // before the gate release) also carries no report yet; the
        // first report-bearing parent request is the one after the
        // wait drains, which answers the final text.
        return { text: t.final };
      }
    }
    const mode = modeForRecord(record);
    if (mode) {
      const rt = runtimeByMode.get(mode);
      const t = rt.tokens;
      const started = startedDelegationId(record);
      if (started) rt.delegationId = started;
      if (!rt.taskIssued && raw.includes(t.startPrompt) && (record.toolNames ?? []).includes("Task")) {
        rt.taskIssued = true;
        return { calls: [{ id: t.taskCallId, name: "Task", args: { agent: "general", description: "Read gated notes", task: t.brief } }] };
      }
      if (!rt.waitIssued && raw.includes(t.waitPrompt) && rt.delegationId && (record.toolNames ?? []).includes("TaskWait")) {
        rt.waitIssued = true;
        return { calls: [{ id: t.waitCallId, name: "TaskWait", args: { delegationIds: [rt.delegationId] } }] };
      }
      if (started) return { text: `BD-${t.short}-STARTED-ACK: delegate running; preparing the answer.` };
      return { text: `BD-${t.short}-PRE-REPLY: seeded history reply.` };
    }
    return { text: "BD-UNEXPECTED-REQUEST: no scripted branch matched." };
  }

  // ---- DOM helpers (main transcript scroller only) --------------------

  async function transcriptFragments(driver, tokens) {
    return driver.evaluate(`(() => {
      const scroller = document.querySelector('[data-scroll-owner="transcript"]');
      if (!scroller) return null;
      const out = [];
      for (const node of scroller.querySelectorAll("[data-message-id], .transcript-rebuild-row")) {
        if (node.classList.contains("transcript-rebuild-row")) {
          out.push({
            kind: "mark",
            checkpointId: node.getAttribute("data-checkpoint-id"),
            mode: node.getAttribute("data-rebuild-mode"),
            text: (node.textContent ?? "").replace(/\\s+/g, " ").trim().slice(0, 120),
          });
          continue;
        }
        const text = (node.textContent ?? "").replace(/\\s+/g, " ").trim();
        if (!text) continue;
        const id = node.getAttribute("data-message-id");
        let label = null;
        if (text.includes(${JSON.stringify(tokens.report)})) label = "report";
        else if (id === ${JSON.stringify(tokens.waitCallId)} || text.includes("TaskWait") || text.includes("Task wait")) label = "taskwait";
        else if (text.includes(${JSON.stringify(tokens.brief)})) label = "brief";
        else if (text.includes(${JSON.stringify(tokens.final)})) label = "final";
        else if (text.includes(${JSON.stringify(tokens.startPrompt)})) label = "startPrompt";
        else if (text.includes(${JSON.stringify(tokens.waitPrompt)})) label = "waitPrompt";
        out.push({ kind: "message", id, label, text: text.slice(0, 160) });
      }
      return out;
    })()`);
  }

  function assertDividerOrder(fragments, tokens, checkpoint, label) {
    assert.ok(fragments, `${label}: transcript scroller is rendered`);
    const markIndexes = fragments.flatMap((f, i) => (f.kind === "mark" ? [i] : []));
    assert.equal(markIndexes.length, 1, `${label}: exactly one visible rebuild divider (fragments: ${JSON.stringify(fragments.map((f) => f.label ?? f.kind))})`);
    const markIndex = markIndexes[0];
    const mark = fragments[markIndex];
    assert.equal(mark.checkpointId, checkpoint.id, `${label}: the divider names the installed checkpoint`);
    assert.equal(mark.mode, MANUAL_HYBRID_REBUILD_MODE, `${label}: the divider row records the hybrid mode (plain generic rebuild label, no segment)`);
    // The logical anchor row (Task result) is the last fragment before
    // the mark that carries the checkpoint's logical id. Tool rows fold
    // call+result into one fragment whose data-message-id is the result
    // row id; assert by id when the fragment exposes it, else by the
    // report-adjacent position fallback below.
    const logicalIndex = fragments.findIndex(
      (f) => f.kind === "message" && f.id === checkpoint.logicalThroughMessageId,
    );
    const waitIndexes = fragments.flatMap((f, i) =>
      f.kind === "message" && (f.label === "taskwait" || f.label === "report") ? [i] : [],
    );
    assert.ok(waitIndexes.length >= 1, `${label}: waiting-batch fragments (TaskWait/report) are rendered (fragments: ${JSON.stringify(fragments.map((f) => [f.kind, f.id ?? f.checkpointId, f.label]))})`);
    assert.ok(
      waitIndexes.every((i) => i > markIndex),
      `${label}: divider sits BEFORE every waiting-batch fragment (mark at ${markIndex}, waiting at ${waitIndexes.join(",")}; fragments: ${JSON.stringify(fragments.map((f) => [f.kind, f.id ?? f.checkpointId, f.label]))})`,
    );
    if (logicalIndex >= 0) {
      assert.ok(logicalIndex < markIndex, `${label}: divider sits AFTER the logical anchor row ${checkpoint.logicalThroughMessageId}`);
      // Nothing waiting-batch between the logical row and the mark.
      assert.ok(
        fragments.slice(logicalIndex + 1, markIndex).every((f) => f.label !== "taskwait" && f.label !== "report"),
        `${label}: no waiting-batch fragment sits between the logical row and the divider`,
      );
    } else {
      // Folded fragments may not carry the result row id on the outer
      // node; the durable logical id is still asserted on the record,
      // and the DOM order (mark before every waiting fragment, after
      // the start/wait prompts and the brief) is the visible contract.
      const beforeLabels = fragments.slice(0, markIndex).map((f) => f.label);
      assert.ok(
        beforeLabels.includes("brief") || beforeLabels.includes("startPrompt"),
        `${label}: pre-batch fragments precede the divider (before: ${beforeLabels.join(",")})`,
      );
    }
    return { markIndex, logicalIndex, waitIndexes };
  }

  async function waitForDivider(driver, tokens, checkpoint, label) {
    let last = null;
    try {
      await waitFor(
        async () => {
          last = await transcriptFragments(driver, tokens);
          if (!last) return false;
          const marks = last.filter((f) => f.kind === "mark");
          return marks.length === 1 && marks[0].checkpointId === checkpoint.id && last.some((f) => f.label === "taskwait");
        },
        60_000,
        `${label}: divider + waiting batch rendered`,
      );
    } catch (error) {
      console.error(`DEBUG waitForDivider ${label} fragments=${JSON.stringify(last)}`);
      throw error;
    }
    return last;
  }

  // ---- provider replay assertions -------------------------------------

  function assertRawPairOnce(record, rt, label) {
    const t = rt.tokens;
    const notices = noticeIndexes(record);
    assert.equal(notices.length, 1, `${label}: exactly one boundary notice`);
    const noticeJson = JSON.stringify((record.messages ?? [])[notices[0]] ?? "");
    assert.ok(noticeJson.includes(NOTICE_OPEN), `${label}: the notice is the runtime context notice`);
    assert.ok(noticeJson.includes(HYBRID_NOTICE), `${label}: the notice is the hybrid boundary notice`);
    const headJson = JSON.stringify((record.messages ?? []).slice(0, notices[0]));
    const suffix = (record.messages ?? []).slice(notices[0] + 1);
    const suffixJson = JSON.stringify(suffix);
    // The untouched waiting batch: absent from the projected head…
    assert.ok(!headJson.includes(t.waitCallId), `${label}: projected head carries no TaskWait call`);
    assert.ok(!headJson.includes(t.report), `${label}: projected head carries no waiting report`);
    // …and verbatim, exactly once, strictly after the notice: the raw
    // assistant TaskWait call immediately followed by its tool result.
    const callIndexes = suffix.flatMap((m, i) =>
      JSON.stringify(m).includes("TaskWait") && JSON.stringify(m).includes(t.waitCallId) &&
      ((m.role === "assistant") || (m.role === "tool") || JSON.stringify(m).includes("tool_calls") || JSON.stringify(m).includes("toolCall"))
        ? [i]
        : [],
    );
    // Count CALL messages precisely: assistant messages bearing the
    // TaskWait toolCall, on either wire dialect.
    const assistantCallIndexes = suffix.flatMap((m, i) => {
      const body = JSON.stringify(m);
      const isCall = m.role === "assistant" &&
        (body.includes(`"name":"TaskWait"`) || body.includes(`"name": "TaskWait"`) || body.includes(`"toolCall"`));
      return isCall && body.includes(t.waitCallId) ? [i] : [];
    });
    assert.equal(assistantCallIndexes.length, 1, `${label}: exactly one raw TaskWait call after the notice (candidates: ${callIndexes.join(",")})`);
    const callIndex = assistantCallIndexes[0];
    const resultMessage = suffix[callIndex + 1];
    assert.ok(resultMessage, `${label}: a message follows the TaskWait call`);
    const resultJson = JSON.stringify(resultMessage);
    assert.equal(resultMessage.role, "tool", `${label}: the message after the TaskWait call is its tool result`);
    assert.ok(resultJson.includes(t.waitCallId), `${label}: the result names the TaskWait call`);
    assert.ok(resultJson.includes(t.report), `${label}: the result carries the report verbatim`);
    assert.equal(count(record.raw, t.report), 1, `${label}: the report appears exactly once in the whole request`);
    assert.equal(count(record.raw, t.waitCallId), 2, `${label}: the TaskWait call id appears exactly twice (call + result) in the whole request`);
    assert.ok(!record.raw.includes(`[historical delegation record] callId=${t.waitCallId}`), `${label}: the waiting pair is not folded into a historical receipt`);
    return { callIndex, resultIndex: callIndex + 1 };
  }

  function assertLogicalRecord(checkpoint, detail, rt, label) {
    const t = rt.tokens;
    assert.ok(checkpoint?.id, `${label}: a governing checkpoint exists`);
    assert.equal(checkpoint.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, `${label}: durable details explicitly record the hybrid projection (no fallback)`);
    assert.ok((checkpoint.summary ?? "").includes("[hybrid rebuild:"), `${label}: the durable checkpoint carries the hybrid summary marker`);
    assert.ok(checkpoint.logicalThroughMessageId, `${label}: record carries logicalThroughMessageId (busy distinct cut)`);
    assert.notEqual(checkpoint.logicalThroughMessageId, checkpoint.throughMessageId, `${label}: logical cut is distinct from the physical filing row`);
    assert.equal(typeof checkpoint.logicalThroughCoord, "number", `${label}: record carries a numeric logicalThroughCoord`);
    assert.ok(
      checkpoint.logicalThroughPosition &&
        Number.isSafeInteger(checkpoint.logicalThroughPosition.anchor) &&
        checkpoint.logicalThroughPosition.anchor > 0 &&
        Number.isSafeInteger(checkpoint.logicalThroughPosition.local) &&
        checkpoint.logicalThroughPosition.local >= 0,
      `${label}: record carries a valid logicalThroughPosition tuple (${JSON.stringify(checkpoint.logicalThroughPosition)})`,
    );
    // The logical row is the Task result row in the durable transcript,
    // and its served coordinate is the stamped logical coordinate.
    const rows = detail.messages ?? [];
    const logicalRow = rows.find((m) => m.id === checkpoint.logicalThroughMessageId);
    assert.ok(logicalRow, `${label}: the logical row exists in the durable transcript`);
    const logicalRowJson = JSON.stringify(logicalRow);
    // Frozen-cut identity in THIS choreography: the last safely-closed
    // row at click time. The TaskWait assistant row files only at tool
    // end (event-persistence), so at click the durable line ends at
    // the wait prompt's steer row, after the Task result row and
    // strictly before the TaskWait result row. (The unit harness,
    // whose rows file at tool_start, freezes on the Task result row
    // itself — same invariant: at/after Task result, before the wait
    // batch, carrying neither the wait call id nor the report.)
    const taskResultIndex = rows.findIndex((m) => m.role === "tool" && JSON.stringify(m).includes(t.taskCallId));
    const waitResultIndex = rows.findIndex((m) => m.role === "tool" && JSON.stringify(m).includes(t.waitCallId));
    const logicalIndexEarly = rows.findIndex((m) => m.id === checkpoint.logicalThroughMessageId);
    assert.ok(taskResultIndex >= 0, `${label}: the Task result row is durable (rows: ${rows.map((m) => [m.id, m.role, m.toolName ?? null]).length})`);
    assert.ok(waitResultIndex > taskResultIndex, `${label}: the TaskWait result row is durable after the Task result row`);
    assert.ok(
      logicalIndexEarly >= taskResultIndex && logicalIndexEarly < waitResultIndex,
      `${label}: logical row (${logicalIndexEarly}) sits at/after the Task result (${taskResultIndex}) and strictly before the TaskWait result (${waitResultIndex}) — row: ${logicalRowJson.slice(0, 300)}`,
    );
    assert.ok(!logicalRowJson.includes(t.waitCallId), `${label}: the logical row carries no TaskWait call`);
    assert.ok(!logicalRowJson.includes(t.report), `${label}: the logical row carries no waiting report`);
    assert.equal(checkpoint.logicalThroughCoord, logicalRow.canonicalCoord ?? logicalRow.announceOrder, `${label}: logicalThroughCoord matches the logical row's served coordinate`);
    const logicalIndex = logicalIndexEarly;
    const physicalIndex = rows.findIndex((m) => m.id === checkpoint.throughMessageId);
    assert.ok(physicalIndex > logicalIndex, `${label}: physical filing row (${physicalIndex}) sits after the logical row (${logicalIndex})`);
    const physicalRow = rows[physicalIndex];
    assert.ok(physicalRow, `${label}: physical filing row exists in the durable transcript`);
    return {
      logicalRowId: logicalRow.id,
      logicalIndex,
      physicalIndex,
      physicalRow: { role: physicalRow.role, toolName: physicalRow.toolName ?? null, toolCallId: physicalRow.toolCallId ?? null },
    };
  }

  let tree = null;
  let driver = null;
  let evidenceModel = null;
  try {
    return await withServer(respond, async ({ model, baseUrl }) => {
      evidenceModel = model;
      tree = requireRunnableTree();
      writeFileSync(join(paths.projectDir, "notes.txt"), "gated fixture note\n");

      const seededByMode = {};
      for (const mode of MODES) {
        seededByMode[mode] = await seedSession({
          hostBinary: tree.hostBinary,
          dataDir: paths.dataDir,
          projectDir: paths.projectDir,
          modelBaseUrl: baseUrl,
          title: `Busy divider fixture (${mode})`,
          rows: seedRowsFor(mode),
        });
      }
      runResult.phases.seeded = Object.fromEntries(MODES.map((m) => [m, seededByMode[m].sessionId]));

      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXBD" });
      await driver.launch();
      try {
        for (const mode of MODES) {
          const rt = runtimeByMode.get(mode);
          const t = rt.tokens;
          const sessionId = seededByMode[mode].sessionId;
          const phase = {};
          runResult.phases[mode] = phase;

          await openSession(driver, sessionId, `busy-divider ${mode} session`);
          const eventsBefore = (await driver.compactionEvents()).length;
          const detailBefore = await driver.sessionDetail(sessionId);
          assert.equal(detailBefore.compaction, undefined, `${mode}: no checkpoint governs before the busy rebuild`);

          // 1. Start the REAL delegate; its first request is held.
          const beforeStart = model.state.requests.length;
          const startPromise = (async () => {
            await driver.sendPrompt(t.startPrompt);
            const probeText = t.startPrompt.replace(/\s+/g, " ").trim().slice(0, 48);
            await waitFor(
              async () => {
                if (model.state.requests.length > beforeStart) return true;
                return driver.evaluate(
                  `Boolean(document.querySelector('[data-scroll-owner="transcript"]')) && (document.body?.textContent ?? "").replace(/\\s+/g, " ").includes(${JSON.stringify(probeText)})`,
                ).catch(() => false);
              },
              20_000,
              `${mode}: start prompt submitted`,
            );
            await waitForRequest(
              model,
              (r) => r.index >= beforeStart && JSON.stringify(r.messages ?? []).includes(t.startPrompt),
              `${mode}: delegate-starting request reached the provider`,
              beforeStart,
            );
            await waitFor(
              async () => {
                const envelope = await driver.agentStatus(sessionId).catch(() => null);
                if (!envelope) return false;
                const status = unwrapAgentStatus(envelope);
                return status.isRunning === true && status.activity?.phase === "waiting-subagents";
              },
              60_000,
              `${mode}: parent parked waiting on the gated delegate`,
            );
          })();
          const delegateReq = await waitForRequest(model, (r) => lastUserText(r).includes(t.brief), `${mode}: delegate request reached the held gate`, beforeStart);
          const startedReq = await waitForRequest(model, (r) => r.index > delegateReq.index && Boolean(startedDelegationId(r)), `${mode}: Task started receipt with a delegation id`, beforeStart);
          const delegationId = startedDelegationId(startedReq);
          assert.ok(delegationId, `${mode}: the started receipt recorded a delegation id`);
          rt.delegationId = delegationId;
          await startPromise;
          phase.delegateStarted = { delegateIndex: delegateReq.index, startedIndex: startedReq.index, delegationId };

          // 2. Issue TaskWait from a second live prompt; the wait tool
          //    starts and parks on the still-gated delegate.
          const beforeWait = model.state.requests.length;
          // Send-only (no settle): this turn CANNOT settle while the
          // delegate is gated — the parent parks in `waiting-subagents`
          // behind the pending TaskWait. The settle is awaited after
          // the gate release below, via driver.waitForIdle.
          // Real agent-event sync for "the TaskWait tool has started":
          // subscribe on the same event channel the compaction
          // recorder uses, filtered to this session, before sending.
          await driver.evaluate(`(() => {
            window.__BD_EVENTS__ = [];
            try { window.__BD_UNSUB__?.(); } catch {}
            window.__BD_UNSUB__ = window.piDesktop.on(
              window.piDesktop.channels.event.agentMessage,
              (envelope) => {
                if (!envelope || envelope.sessionId !== ${JSON.stringify(sessionId)}) return;
                const event = envelope.event || {};
                if (event.type === "tool_start" || event.type === "tool_end") {
                  window.__BD_EVENTS__.push({ type: event.type, toolName: event.toolName || null, toolCallId: event.toolCallId || null });
                }
              },
            );
            return true;
          })()`);
          await driver.sendPrompt(t.waitPrompt);
          const waitCallRecord = await waitForRequest(
            model,
            (r) => r.index >= beforeWait && JSON.stringify(r.messages ?? []).includes(t.waitPrompt),
            `${mode}: wait prompt request reached the provider`,
            beforeWait,
          );
          void waitCallRecord;
          await waitFor(
            async () => {
              const envelope = await driver.agentStatus(sessionId).catch(() => null);
              if (!envelope) return false;
              const status = unwrapAgentStatus(envelope);
              return status.isRunning === true;
            },
            60_000,
            `${mode}: session busy with TaskWait in flight`,
          );
          // The TaskWait assistant/tool rows are NOT durable and NOT
          // main-transcript fragments while the wait is gated (the
          // call row files at tool end; lifecycle rows stay off the
          // turn stream) — the real `tool_start` agent event for this
          // call id is the deterministic "wait started" sync.
          await waitFor(
            async () => {
              const events = await driver.evaluate(`window.__BD_EVENTS__ || []`).catch(() => []);
              return events.some((e) => e.type === "tool_start" && e.toolCallId === t.waitCallId);
            },
            60_000,
            `${mode}: TaskWait tool_start event while the delegate is still gated`,
          );
          phase.fragmentsWhileGated = ((await transcriptFragments(driver, t).catch(() => null)) ?? []).map((f) => [f.kind, f.id ?? f.checkpointId, f.label, f.text]);
          assert.ok(!model.state.requests.slice(beforeWait).some((r) => r.raw.includes(t.report)), `${mode}: no report has landed before the rebuild is queued`);
          phase.waitIssued = { fromIndex: beforeWait, taskWaitCalls: rt.waitIssued ? 1 : 0 };
          assert.equal(rt.waitIssued, true, `${mode}: the parent model issued TaskWait before the rebuild was queued`);

          // 3. Queue the unanchored hybrid rebuild while the
          //    TaskWait is gated. Frozen at click: before the wait.
          const accepted = await driver.invoke(REBUILD_CHANNEL, { sessionId });
          assert.equal(accepted?.accepted, true, `${mode}: the unanchored hybrid rebuild queues on the busy session`);
          const duringEvents = (await driver.compactionEvents()).slice(eventsBefore);
          assert.equal(
            duringEvents.filter((e) => e.type === "compaction_end" && e.ok === true).length,
            0,
            `${mode}: no checkpoint installs while the TaskWait is still gated`,
          );
          phase.queued = { accepted: true };

          // 4. Release the delegate: TaskWait drains, the rebuild
          //    installs, the turn settles with no extra input.
          rt.delegateGate.release();
          await driver.waitForIdle(sessionId, `${mode}: wait turn settled after the gate release`);

          const installEvents = (await driver.compactionEvents()).slice(eventsBefore).filter((e) => e.type === "compaction_end" && e.ok === true);
          assert.equal(installEvents.length, 1, `${mode}: exactly one checkpoint installed`);
          assert.equal(installEvents[0].mark?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, `${mode}: the installed mark explicitly records the hybrid projection (no fallback)`);
          const detail = await driver.sessionDetail(sessionId);
          const checkpoint = detail.compaction;
          const logical = assertLogicalRecord(checkpoint, detail, rt, mode);
          phase.installed = {
            checkpointId: checkpoint.id,
            throughMessageId: checkpoint.throughMessageId,
            logicalThroughMessageId: checkpoint.logicalThroughMessageId,
            logicalThroughCoord: checkpoint.logicalThroughCoord,
            logicalThroughPosition: checkpoint.logicalThroughPosition,
            throughCoord: checkpoint.throughCoord,
            ...logical,
          };

          // First post-install request: raw TaskWait pair after the
          // single notice, exactly once; head carries no waiting batch.
          const installedReq = await waitForRequest(
            model,
            (r) => r.index >= beforeWait && noticeIndexes(r).length === 1 && r.raw.includes(t.report),
            `${mode}: post-install request after the wait drained`,
            beforeWait,
          );
          const pair = assertRawPairOnce(installedReq, rt, `${mode} post-install`);
          phase.providerInstalled = { index: installedReq.index, ...pair };

          assertNoModelHandoffExposure(model.state.requests.slice(beforeStart), `busy-divider ${mode}`);

          // 5. LIVE DOM: divider after the Task result, before the
          //    untouched waiting batch fragments.
          const liveFragments = await waitForDivider(driver, t, checkpoint, `${mode} live`);
          phase.domLive = assertDividerOrder(liveFragments, t, checkpoint, `${mode} live`);
          phase.domLiveFragments = liveFragments.map((f) => [f.kind, f.id ?? f.checkpointId, f.label]);

          // 6. Genuine renderer reload: same DOM order.
          await driver.evaluate(`location.reload()`);
          await waitFor(
            () => driver.evaluate(`Boolean(window.__PI_DESKTOP__ && window.piDesktop && !document.querySelector(".app-shell.is-booting"))`).catch(() => false),
            120_000,
            `${mode}: renderer shell ready after genuine reload`,
          );
          await openSession(driver, sessionId, `busy-divider ${mode} session after renderer reload`);
          const reloadedDetail = await driver.sessionDetail(sessionId);
          const reloadedCheckpoint = reloadedDetail.compaction;
          assert.equal(reloadedCheckpoint?.id, checkpoint.id, `${mode}: same checkpoint governs after the renderer reload`);
          assertLogicalRecord(reloadedCheckpoint, reloadedDetail, rt, mode);
          const reloadedFragments = await waitForDivider(driver, t, reloadedCheckpoint, `${mode} after reload`);
          phase.domAfterReload = assertDividerOrder(reloadedFragments, t, reloadedCheckpoint, `${mode} after reload`);
          phase.domAfterReloadFragments = reloadedFragments.map((f) => [f.kind, f.id ?? f.checkpointId, f.label]);

          phase.sessionId = sessionId;
          assertClean(driver, model);
        }
        // Release every delegate gate BEFORE stopping the driver / closing
        // the fixture server, so a failure mid-choreography cannot leave a
        // held provider stream (and its sidecar) hanging teardown.
        for (const rt of runtimeByMode.values()) rt.delegateGate.release();
      } finally {
        await driver.stop();
      }

      // 7. Full restart: quit + relaunch on the same data dir/profile.
      //    DOM order unchanged; the resumed request replays the raw
      //    pair after the single notice exactly once.
      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXBD" });
      await driver.launch();
      try {
        for (const mode of MODES) {
          const rt = runtimeByMode.get(mode);
          const t = rt.tokens;
          const sessionId = seededByMode[mode].sessionId;
          const phase = runResult.phases[mode];
          await openSession(driver, sessionId, `busy-divider ${mode} session after relaunch`);
          const detail = await driver.sessionDetail(sessionId);
          const checkpoint = detail.compaction;
          assert.ok(checkpoint?.id, `${mode}: checkpoint still governs after relaunch`);
          assertLogicalRecord(checkpoint, detail, rt, mode);
          const fragments = await waitForDivider(driver, t, checkpoint, `${mode} after relaunch`);
          phase.domAfterRelaunch = assertDividerOrder(fragments, t, checkpoint, `${mode} after relaunch`);
          phase.domAfterRelaunchFragments = fragments.map((f) => [f.kind, f.id ?? f.checkpointId, f.label]);

          const beforeRestart = model.state.requests.length;
          await promptAndSettle(driver, model, sessionId, t.restartPrompt, `${mode} resumed turn`);
          const resumed = await waitForRequest(
            model,
            (r) => r.index >= beforeRestart && noticeIndexes(r).length === 1 && r.raw.includes(t.report),
            `${mode}: resumed request after relaunch`,
            beforeRestart,
          );
          assertRawPairOnce(resumed, rt, `${mode} after relaunch`);
          phase.providerAfterRelaunch = { index: resumed.index };
          assertClean(driver, model);
        }
        return runResult;
      } finally {
        await driver.stop();
      }
    });
  } catch (error) {
    if (evidenceModel) {
      const dump = evidenceModel.state.requests.map((r) => ({
        index: r.index,
        notices: noticeIndexes(r).length,
        roles: (r.messages ?? []).map((m) => m.role),
        lastUser: lastUserText(r).slice(0, 80),
        hasReport: MODES.some((m) => r.raw.includes(runtimeByMode.get(m).tokens.report)),
        hasTaskWait: r.raw.includes("TaskWait"),
      }));
      console.error(`DEBUG busy-divider failure modelErrors=${JSON.stringify(evidenceModel.state.errors.map(String))} requests=${JSON.stringify(dump)}`);
    }
    throw error;
  } finally {
    removeTaskflowWorkspace(paths);
  }
}
