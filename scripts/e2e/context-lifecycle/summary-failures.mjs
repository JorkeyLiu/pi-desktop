import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";


import {
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requestText,
  requireRunnableTree,
  row,
  seedSession,
} from "../taskflow-harness.mjs";
import { closeMainSettings, openSession } from "../main-handoff-ui.mjs";
import { clickSubagentPanelStop, closeSubagentPanel, openSubagentTabByTitle, probeSubagentPanelStop } from "../agent-organization-ui.mjs";
import { waitFor } from "../wait.mjs";
import {
  HANDOFF_MAX_RAW_ATTEMPTS,
  SCENARIO,
  activityIsGenerating,
  activityIsRetrying,
  activityIsTerminal,
  assertClean,
  assertNoLiveHandoffActivity,
  assertNoModelHandoffExposure,
  framedInjections,
  gate,
  handoffActivitySamples,
  handoffRows,
  isSummaryRequest,
  lastUserText,
  promptAndSettle,
  setMainHandoff,
  startedDelegationId,
  waitForHandoffActivity,
  waitForRequest,
  withServer,
} from "./fixture.mjs";

// Summary-failure modes under the runtime-owned protocol. The isolated
// summary lifecycle (`runtime-handoff.ts`) promises three failure
// behaviors; each sub-case below proves one at the wire, with the summary
// identified ONLY by `isSummaryRequest` (no tools + summary-specific
// system prompt), never by generic-compaction shape:
//
//   cancellation  Abort (`agentAbort {sessionId}`) while the summary
//                 request is held in flight: outcome is aborted, never a
//                 charged failure — nothing installs, the original
//                 context is retained, the session goes idle (no stuck
//                 turn), and a later followup prompt is accepted.
//   malformed     Whitespace-only summary replies are invalid output:
//                 they count as failed attempts within the boundary
//                 (raw sends bounded by RUNTIME_HANDOFF_MAX_RAW_ATTEMPTS
//                 = 3), install nothing, and the run continues on the
//                 context it had.
//   http          HTTP 500 summary replies exhaust the same bounded
//                 budget (no pi-ai retry policy rides under the
//                 lifecycle): at most 3 sends for the unchanged
//                 boundary, no install, no stuck idle.
//
// The at-most-3 bound applies PER BOUNDARY EVALUATION (per summary-send
// run segmented by ordinary requests), not per turn total: a turn
// evaluates at both its request boundary and its terminal boundary, and
// the ordinary reply between them changes the measured fingerprint
// (message count/tokens), so the second run is a new boundary with its
// own raw-max budget (observed wire: 3 + ordinary + 3). Likewise a
// followup prompt changes the fingerprint, so followups assert
// acceptance (ordinary request reaches the model, turn settles), not a
// summary count.
export async function runSummaryFailures({ keep, modeArg }) {
  const paths = createTaskflowWorkspace("pi-ctx-summary-failures", keep);
  const runResult = { scenario: SCENARIO, mode: modeArg, phases: {} };
  const HANDOFF_CANCEL = "HANDOFF-AFTER-CANCEL: summary text that must never install from the aborted attempt.";
  const cancelGate = gate();
  const childSummaryGate = gate();
  const CHILD_BRIEF = "SF-CHILD-BRIEF: read notes.txt and report it.";
  const CHILD_CANCEL_TEXT = "SF-CHILD-CANCELLED-SUMMARY: must never install after the panel stop.";
  const state = { cancelSummaries: 0, malformedSummaries: 0, httpSummaries: 0, childSummaries: 0, childTaskCalls: 0, childReadCalls: 0, childDelegationId: null };

  function bigRows(prefix, label) {
    return [
      row(`${prefix}-user`, "user", `${prefix}-SEED: seeded history for the ${label} sub-case.`, { createdAt: new Date(1_760_000_001_000).toISOString() }),
      row(`${prefix}-filler`, "assistant", `${prefix}-FILLER: occupancy over the 1k threshold. `.repeat(240), { createdAt: new Date(1_760_000_002_000).toISOString(), usage: { inputTokens: 24_000, outputTokens: 400, totalTokens: 24_400 } }),
    ];
  }

  function respond(record) {
    // Actual summary requests FIRST, by wire shape only. Which sub-case a
    // summary belongs to is read from the seeded history it serializes
    // (each session's seed carries its own marker), never from prompt or
    // ask text.
    if (isSummaryRequest(record)) {
      if (record.raw.includes("SF-CANCEL")) {
        state.cancelSummaries += 1;
        // Hold ONLY the first (aborted) attempt at the gate. A later
        // summary — the legitimate fresh evaluation a followup turn may
        // make — answers immediately.
        return state.cancelSummaries === 1
          ? { hold: cancelGate.promise, text: HANDOFF_CANCEL }
          : { text: HANDOFF_CANCEL };
      }
      if (record.raw.includes("SF-MALFORMED")) {
        state.malformedSummaries += 1;
        return { text: "   " };
      }
      if (record.raw.includes("SF-HTTP")) {
        state.httpSummaries += 1;
        return { httpStatus: 500, httpError: "fixture summary boom" };
      }
      if (record.raw.includes(CHILD_BRIEF)) {
        state.childSummaries += 1;
        return state.childSummaries === 1
          ? { hold: childSummaryGate.promise, text: CHILD_CANCEL_TEXT }
          : { text: CHILD_CANCEL_TEXT };
      }
      return { text: "HANDOFF-UNEXPECTED-SESSION" };
    }
    // Child ordinary flow (only reached in the child sub-case session):
    // first delegate turn emits the threshold-crossing Read.
    if (lastUserText(record).includes(CHILD_BRIEF) && state.childReadCalls === 0) {
      state.childReadCalls += 1;
      return { calls: [{ id: "sf-child-read", name: "Read", args: { path: "notes.txt" } }] };
    }
    if (record.raw.includes("SF-CHILD-DELEGATE-NOW") && state.childTaskCalls === 0 && (record.toolNames ?? []).includes("Task")) {
      state.childTaskCalls += 1;
      return { calls: [{ id: "sf-child-task", name: "Task", args: { agent: "general", description: "Read notes for child cancel", task: CHILD_BRIEF } }] };
    }
    const childStarted = startedDelegationId(record);
    if (childStarted && record.raw.includes("SF-CHILD")) state.childDelegationId = childStarted;
    if (record.raw.includes("[main-session handoff")) return { text: "SF-CONTINUED: replying after an install." };
    return { text: "SF-ORDINARY-REPLY: ordinary reply on the retained context." };
  }

  /**
   * Split a turn slice into summary-send runs separated by ordinary
   * requests. Each run is one boundary evaluation: the runtime fires at
   * both the request boundary and the terminal boundary of a turn, and
   * the ordinary reply between them changes the measured fingerprint
   * (messages/tokens), so a second bounded evaluation is a NEW boundary,
   * not a re-send of the unchanged one. The raw-max bound (3) applies
   * per run, never to the turn total.
   */
  function summaryRuns(slice) {
    const runs = [];
    let current = [];
    for (const record of slice) {
      if (isSummaryRequest(record)) current.push(record);
      else if (current.length) { runs.push(current); current = []; }
    }
    if (current.length) runs.push(current);
    return runs;
  }

  /** No checkpoint and no framed injection anywhere in one slice. */
  function assertNothingInstalled(driverDetail, records, label) {
    assert.equal(driverDetail.compaction, undefined, `${label}: no checkpoint installed`);
    for (const record of records) {
      assert.equal(framedInjections(record).length, 0, `${label}: request ${record.index} carries no framed handoff injection`);
    }
    assertNoModelHandoffExposure(records, label);
  }

  let tree = null;
  let driver = null;
  try {
    return await withServer(respond, async ({ model, baseUrl }) => {
      tree = requireRunnableTree();
      const cancelSeeded = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Summary cancellation fixture", rows: bigRows("SF-CANCEL", "cancellation") });
      const malformedSeeded = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Summary malformed fixture", rows: bigRows("SF-MALFORMED", "malformed") });
      const httpSeeded = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Summary HTTP failure fixture", rows: bigRows("SF-HTTP", "http") });
      const childSeeded = await seedSession({
        hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl,
        title: "Summary child cancellation fixture",
        rows: [
          row("sf-child-seed-user", "user", "SF-CHILD-SEED: delegate from here; the child summary will be stopped.", { createdAt: new Date(1_760_000_001_000).toISOString() }),
          row("sf-child-seed-reply", "assistant", "SF-CHILD-SEED-REPLY: ready.", { createdAt: new Date(1_760_000_002_000).toISOString() }),
        ],
      });
      writeFileSync(join(paths.projectDir, "notes.txt"), "SF child note contents.\n");
      runResult.seeded = { cancellation: cancelSeeded.sessionId, malformed: malformedSeeded.sessionId, http: httpSeeded.sessionId, childCancel: childSeeded.sessionId };

      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXSUF" });
      await driver.launch();
      try {
        // Child sub-case settings via genuine IPC BEFORE any session
        // opens: subagent tool-calls=1 so the delegate's first Read
        // crosses into a (held) child summary.
        {
          const currentSettings = await driver.invoke("window.piDesktop.channels.invoke.settingsGet");
          await driver.invoke("window.piDesktop.channels.invoke.settingsSet", {
            ...currentSettings,
            subagentSelfHandoff: { kind: "tool-calls", value: 1 },
          });
          const savedSettings = await driver.invoke("window.piDesktop.channels.invoke.settingsGet");
          assert.deepEqual(
            { kind: savedSettings?.subagentSelfHandoff?.kind, value: savedSettings?.subagentSelfHandoff?.value },
            { kind: "tool-calls", value: 1 },
            "child-cancel: subagentSelfHandoff tool-calls=1 saved over IPC before openSession",
          );
        }
        await openSession(driver, cancelSeeded.sessionId, "summary-failures cancellation session");
        await setMainHandoff(driver, "Context size", "1", { kind: "context-tokens", value: 1000 }, "summary-failures settings");
        await closeMainSettings(driver, cancelSeeded.sessionId, "summary-failures settings closed");
        await openSession(driver, cancelSeeded.sessionId, "summary-failures cancellation session after settings");

        // ---- Cancellation: abort while the summary is held in flight.
        const beforeCancel = model.state.requests.length;
        const cancelSettle = promptAndSettle(driver, model, cancelSeeded.sessionId, "SF-CANCEL-TURN: cross the threshold; the summary will be aborted.", "summary-failures cancellation turn");
        // The settle is awaited after the abort below; absorb the early
        // rejection path so it cannot surface as unhandled while gated.
        cancelSettle.catch(() => undefined);
        const heldSummary = await waitForRequest(
          model,
          (r) => r.index >= beforeCancel && isSummaryRequest(r) && r.raw.includes("SF-CANCEL"),
          "cancellation: isolated summary request reached the held gate",
          beforeCancel,
        );
        assert.deepEqual(heldSummary.toolNames ?? [], [], "cancellation: the held summary request declares no tools");
        // Visibility while held: the main transcript must show live
        // generating activity for THIS boundary (generation/attempt/max
        // stamps when the activity carries them), never a success row.
        const cancelActivity = await waitForHandoffActivity(driver, activityIsGenerating, "cancellation: generating handoff activity visible while the summary is held");
        assert.equal(cancelActivity.maxAttempts, String(HANDOFF_MAX_RAW_ATTEMPTS), "cancellation: the held activity stamps the raw attempt limit (3)");
        assert.ok(cancelActivity.attempt === "1" || cancelActivity.attempt === "0", `cancellation: the held activity stamps the current attempt, saw ${cancelActivity.attempt}`);
        assert.equal((await handoffRows(driver)).length, 0, "cancellation: no success row is drawn while the summary is still in flight");
        await driver.invoke("window.piDesktop.channels.invoke.agentAbort", { sessionId: cancelSeeded.sessionId });
        // Release the fixture hold so the held handler drains; the client
        // has already aborted, so its destroyed-response guard discards
        // the reply. The abort — not this release — is what stops the
        // attempt, and it must install nothing.
        cancelGate.release();
        // An aborted turn may surface its cancellation through the settle
        // promise; idle + no-install + followup below are the evidence, so
        // a settle rejection here is not itself a failure.
        await cancelSettle.catch(() => undefined);
        await driver.waitForIdle(cancelSeeded.sessionId, "cancellation: session idle after abort (no stuck turn)");
        // Accurate temporary result (strengthened acceptance): the abort
        // must become visible as a CANCELLED terminal exactly once while
        // the gate is immediate — terminal-or-absent alone could pass on
        // a result that never rendered. TTL expiry itself (10s) is proven
        // by the mounted UI test, not by a long E2E wait.
        const cancelTerminalSeen = await waitForHandoffActivity(
          driver,
          (s) => activityIsTerminal(s) && /cancel/i.test(`${s.phase} ${s.outcome ?? ""}`),
          "cancellation: cancelled terminal activity becomes visible after abort",
          { scope: "main", timeoutMs: 15_000 },
        );
        assert.ok(cancelTerminalSeen.operationId, `cancellation: the cancelled terminal names its operation, saw ${JSON.stringify(cancelTerminalSeen)}`);
        const cancelDetail = await driver.sessionDetail(cancelSeeded.sessionId);
        const cancelSlice = model.state.requests.slice(beforeCancel);
        assert.equal(cancelSlice.filter(isSummaryRequest).length, 1, "cancellation: exactly the one held summary request was sent");
        assert.ok(!requestText(heldSummary.body).includes(HANDOFF_CANCEL), "cancellation: the aborted summary text exists nowhere on the wire");
        assertNothingInstalled(cancelDetail, cancelSlice, "cancellation");
        // No stale live activity may survive the abort: the held
        // generating indicator is gone (or terminal), never still-live.
        const cancelSamplesAfter = await assertNoLiveHandoffActivity(driver, "cancellation after abort");
        const cancelTerminals = cancelSamplesAfter.filter((s) => activityIsTerminal(s) && /cancel/i.test(`${s.phase} ${s.outcome ?? ""}`));
        assert.equal(cancelTerminals.length, 1, `cancellation: exactly one cancelled terminal result is visible for the aborted operation, saw ${JSON.stringify(cancelSamplesAfter)}`);
        assert.equal(new Set(cancelTerminals.map((s) => s.operationId)).size, 1, "cancellation: the cancelled terminal is not duplicated per operation");
        assert.equal((await handoffRows(driver)).length, 0, "cancellation: no success row fabricated for the aborted summary");
        runResult.phases.cancellation = { summaryIndex: heldSummary.index, summaries: 1, checkpoint: null };

        // The original context is retained and the session accepts a new
        // prompt: the followup's ordinary request still carries the
        // seeded user history (no projection replaced it).
        const beforeCancelFollowup = model.state.requests.length;
        await promptAndSettle(driver, model, cancelSeeded.sessionId, "SF-CANCEL-FOLLOWUP: accepted after the abort.", "summary-failures cancellation followup");
        const cancelFollowup = model.state.requests.slice(beforeCancelFollowup);
        const cancelOrdinary = cancelFollowup.filter((r) => !isSummaryRequest(r));
        assert.ok(cancelOrdinary.length > 0, "cancellation: the followup turn reached the model with an ordinary request");
        assert.ok(cancelOrdinary.some((r) => requestText(r.body).includes("SF-CANCEL-SEED")), "cancellation: the followup rides the retained original context");
        assertNoModelHandoffExposure(cancelFollowup, "cancellation followup");
        runResult.phases.cancellation.followupOrdinary = cancelOrdinary.length;

        // ---- Malformed exhaustion: whitespace replies, bounded sends.
        await openSession(driver, malformedSeeded.sessionId, "summary-failures malformed session");
        const beforeMalformed = model.state.requests.length;
        await promptAndSettle(driver, model, malformedSeeded.sessionId, "SF-MALFORMED-TURN: cross the threshold; summaries come back blank.", "summary-failures malformed turn");
        await driver.waitForIdle(malformedSeeded.sessionId, "malformed: session idle after exhaustion (no stuck turn)");
        const malformedDetail = await driver.sessionDetail(malformedSeeded.sessionId);
        const malformedSlice = model.state.requests.slice(beforeMalformed);
        const malformedSummaries = malformedSlice.filter(isSummaryRequest);
        assert.ok(malformedSummaries.length >= 1, "malformed: at least one actual summary request was sent");
        // Per-boundary bound: a turn evaluates at both its request and
        // terminal boundaries, segmented by the ordinary reply between
        // them (observed wire: 3 + ordinary + 3). Each run — one
        // unchanged boundary — is bounded by the raw max (3); the turn
        // total is not the bound.
        const malformedRuns = summaryRuns(malformedSlice);
        assert.ok(malformedRuns.length >= 1, "malformed: at least one summary-send run (boundary evaluation) fired");
        for (const [i, run] of malformedRuns.entries()) {
          assert.ok(run.length <= 3, `malformed: boundary run ${i} sends bounded by the raw max (3), saw ${run.length}`);
        }
        assert.ok(malformedSummaries.every((r) => r.raw.includes("SF-MALFORMED")), "malformed: every counted summary request belongs to this session's boundary");
        assertNothingInstalled(malformedDetail, malformedSlice, "malformed");
        // Visibility: retries are immediate (invalid output), so a
        // retrying sample is not reliably observable — but NO live
        // activity and NO success row may survive exhaustion.
        await assertNoLiveHandoffActivity(driver, "malformed after exhaustion");
        assert.equal((await handoffRows(driver)).length, 0, "malformed: no success row fabricated for the invalid summaries");
        const malformedOrdinary = malformedSlice.filter((r) => !isSummaryRequest(r));
        assert.ok(malformedOrdinary.some((r) => requestText(r.body).includes("SF-MALFORMED-SEED")), "malformed: after exhaustion the turn continued on the retained original context");
        runResult.phases.malformed = { summaryAttempts: malformedSummaries.length, boundaryRuns: malformedRuns.map((r) => r.length), checkpoint: null };

        const beforeMalformedFollowup = model.state.requests.length;
        await promptAndSettle(driver, model, malformedSeeded.sessionId, "SF-MALFORMED-FOLLOWUP: accepted after exhaustion.", "summary-failures malformed followup");
        const malformedFollowup = model.state.requests.slice(beforeMalformedFollowup);
        assert.ok(malformedFollowup.some((r) => !isSummaryRequest(r)), "malformed: the followup turn reached the model with an ordinary request");
        assertNoModelHandoffExposure(malformedFollowup, "malformed followup");
        runResult.phases.malformed.followupOrdinary = malformedFollowup.filter((r) => !isSummaryRequest(r)).length;

        // ---- HTTP exhaustion: 500 replies, same bounded budget.
        await openSession(driver, httpSeeded.sessionId, "summary-failures http session");
        const beforeHttp = model.state.requests.length;
        const httpSettle = promptAndSettle(driver, model, httpSeeded.sessionId, "SF-HTTP-TURN: cross the threshold; summaries fail with HTTP 500.", "summary-failures http turn");
        httpSettle.catch(() => undefined);
        await waitForRequest(model, (r) => r.index >= beforeHttp && isSummaryRequest(r) && r.raw.includes("SF-HTTP"), "http: first failing summary request reached the model", beforeHttp);
        // Visibility: transient HTTP failures back off before the next
        // send, so a retrying activity (attempt/max stamps, still-live
        // auto-continue disposition) must be sampleable in that window.
        // Sampling failure is recorded, not fatal to the settle evidence:
        // the wire bound + terminal absence below are the hard asserts.
        let httpRetryActivity = null;
        try {
          httpRetryActivity = await waitForHandoffActivity(driver, activityIsRetrying, "http: retrying handoff activity visible during backoff", { timeoutMs: 30_000 });
        } catch { httpRetryActivity = null; }
        await httpSettle;
        await driver.waitForIdle(httpSeeded.sessionId, "http: session idle after exhaustion (no stuck turn)");
        const httpDetail = await driver.sessionDetail(httpSeeded.sessionId);
        const httpSlice = model.state.requests.slice(beforeHttp);
        const httpSummaries = httpSlice.filter(isSummaryRequest);
        assert.ok(httpSummaries.length >= 1, "http: at least one actual summary request was sent");
        // Same per-boundary segmentation as malformed: bound each
        // summary-send run (one unchanged boundary) by the raw max (3).
        const httpRuns = summaryRuns(httpSlice);
        assert.ok(httpRuns.length >= 1, "http: at least one summary-send run (boundary evaluation) fired");
        for (const [i, run] of httpRuns.entries()) {
          assert.ok(run.length <= 3, `http: boundary run ${i} sends bounded by the raw max (3), saw ${run.length}`);
        }
        assert.ok(httpSummaries.every((r) => r.raw.includes("SF-HTTP")), "http: every counted summary request belongs to this session's boundary");
        assertNothingInstalled(httpDetail, httpSlice, "http");
        // Visibility: after exhaustion the failure is TERMINAL (or the
        // activity is gone) — never still retrying, never a success row.
        const httpFailedSeen = await waitForHandoffActivity(
          driver,
          (s) => activityIsTerminal(s) && /fail/i.test(`${s.phase} ${s.outcome ?? ""}`),
          "http: failed terminal activity becomes visible after exhaustion",
          { scope: "main", timeoutMs: 15_000 },
        );
        assert.ok(httpFailedSeen.operationId, `http: the failed terminal names its operation, saw ${JSON.stringify(httpFailedSeen)}`);
        const httpSamplesAfter = await assertNoLiveHandoffActivity(driver, "http after exhaustion");
        const httpTerminals = httpSamplesAfter.filter((s) => activityIsTerminal(s) && /fail/i.test(`${s.phase} ${s.outcome ?? ""}`));
        assert.ok(httpTerminals.length >= 1, `http: a failed terminal result survives the turn end, saw ${JSON.stringify(httpSamplesAfter)}`);
        assert.equal(new Set(httpTerminals.map((s) => s.operationId)).size, httpTerminals.length, `http: each failed operation renders its terminal exactly once (unique operationIds), saw ${JSON.stringify(httpTerminals)}`);
        const httpFailedTerminals = httpTerminals.map((s) => ({ operationId: s.operationId, phase: s.phase, outcome: s.outcome }));
        assert.equal((await handoffRows(driver)).length, 0, "http: no success row fabricated for the failed summaries");
        if (httpRetryActivity) {
          assert.equal(httpRetryActivity.maxAttempts, String(HANDOFF_MAX_RAW_ATTEMPTS), "http: the retrying activity stamps the raw attempt limit (3)");
        }
        runResult.phases.httpRetryActivitySeen = Boolean(httpRetryActivity);
        const httpOrdinary = httpSlice.filter((r) => !isSummaryRequest(r));
        assert.ok(httpOrdinary.some((r) => requestText(r.body).includes("SF-HTTP-SEED")), "http: after exhaustion the turn continued on the retained original context");
        runResult.phases.http = { summaryAttempts: httpSummaries.length, boundaryRuns: httpRuns.map((r) => r.length), checkpoint: null, failedTerminals: httpFailedTerminals };

        const beforeHttpFollowup = model.state.requests.length;
        await promptAndSettle(driver, model, httpSeeded.sessionId, "SF-HTTP-FOLLOWUP: accepted after exhaustion.", "summary-failures http followup");
        const httpFollowup = model.state.requests.slice(beforeHttpFollowup);
        assert.ok(httpFollowup.some((r) => !isSummaryRequest(r)), "http: the followup turn reached the model with an ordinary request");
        assertNoModelHandoffExposure(httpFollowup, "http followup");
        runResult.phases.http.followupOrdinary = httpFollowup.filter((r) => !isSummaryRequest(r)).length;

        // ---- Child cancellation: real panel Stop while the CHILD
        // summary is held in flight. The panel is the user's surface;
        // stopping from it must cancel the delegate's summary boundary,
        // install nothing, leave no live panel activity, and draw no
        // success row — in the panel scope (not just the main scope).
        await openSession(driver, childSeeded.sessionId, "summary-failures child-cancel session");
        const beforeChild = model.state.requests.length;
        const childSettle = promptAndSettle(
          driver, model, childSeeded.sessionId,
          "SF-CHILD-DELEGATE-NOW: delegate reading notes.txt; its summary will be stopped from the panel.",
          "summary-failures child-cancel turn",
        );
        childSettle.catch(() => undefined);
        const heldChildSummary = await waitForRequest(
          model,
          (r) => r.index >= beforeChild && isSummaryRequest(r) && r.raw.includes(CHILD_BRIEF),
          "child-cancel: isolated child summary request reached the held gate",
          beforeChild,
        );
        assert.deepEqual(heldChildSummary.toolNames ?? [], [], "child-cancel: the held child summary request declares no tools");
        await openSubagentTabByTitle(driver, "Read notes for child cancel");
        const childActivity = await waitForHandoffActivity(
          driver, activityIsGenerating,
          "child-cancel: generating handoff activity visible in the subagent panel while held",
          { scope: "panel" },
        );
        assert.equal(childActivity.maxAttempts, String(HANDOFF_MAX_RAW_ATTEMPTS), "child-cancel: the panel activity stamps the raw attempt limit (3)");
        assert.equal((await handoffRows(driver, { scope: "panel" })).length, 0, "child-cancel: no panel success row while the child summary is in flight");
        await waitFor(
          async () => Boolean(await probeSubagentPanelStop(driver).catch(() => null)),
          30_000,
          "child-cancel: panel stop button rendered while the delegate runs",
        );
        await clickSubagentPanelStop(driver);
        childSummaryGate.release();
        await childSettle.catch(() => undefined);
        await waitFor(
          async () => {
            const samples = await handoffActivitySamples(driver, { scope: "panel" }).catch(() => []);
            return samples.every((s) => !activityIsGenerating(s)) && samples.every((s) => !/retry/i.test(s.phase));
          },
          30_000,
          "child-cancel: no live handoff activity remains in the panel after stop",
        );
        const childCancelledSeen = await waitForHandoffActivity(
          driver,
          (s) => activityIsTerminal(s) && /cancel/i.test(`${s.phase} ${s.outcome ?? ""}`),
          "child-cancel: cancelled terminal activity becomes visible in the panel after stop",
          { scope: "panel", timeoutMs: 15_000 },
        );
        assert.ok(childCancelledSeen.operationId, `child-cancel: the cancelled terminal names its operation, saw ${JSON.stringify(childCancelledSeen)}`);
        const childSamplesAfter = await handoffActivitySamples(driver, { scope: "panel" });
        const childTerminals = childSamplesAfter.filter((s) => activityIsTerminal(s) && /cancel/i.test(`${s.phase} ${s.outcome ?? ""}`));
        assert.equal(childTerminals.length, 1, `child-cancel: exactly one cancelled terminal result survives the stop in the panel, saw ${JSON.stringify(childSamplesAfter)}`);
        assert.equal((await handoffRows(driver, { scope: "panel" })).length, 0, "child-cancel: no panel success row fabricated for the stopped summary");
        assert.ok(!model.state.requests.slice(beforeChild).some((r) => r.raw.includes(CHILD_CANCEL_TEXT) && !isSummaryRequest(r)), "child-cancel: the stopped summary text was never installed on any continuation");
        runResult.phases.childCancellation = {
          summaryIndex: heldChildSummary.index,
          panelActivitySeen: true,
          postStopSamples: childSamplesAfter.length,
          delegationId: state.childDelegationId,
        };
        await closeSubagentPanel(driver, { titleText: "Read notes for child cancel" });

        assertClean(driver, model);
        return runResult;
      } finally {
        cancelGate.release();
        childSummaryGate.release();
        await driver.stop();
      }
    });
  } finally {
    removeTaskflowWorkspace(paths);
  }
}
