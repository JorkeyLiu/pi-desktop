import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { waitFor } from "../wait.mjs";
import {
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requestText,
  requireRunnableTree,
  row,
  seedSession,
  toolRow,
  unwrapAgentStatus,
} from "../taskflow-harness.mjs";
import { openSession } from "../main-handoff-ui.mjs";
import {
  assertClean,
  assertNoModelHandoffExposure,
  count,
  gate,
  lastUserText,
  NOTICE_OPEN,
  noticeIndexes,
  promptAndSettle,
  REBUILD_CHANNEL,
  SCENARIO,
  waitForRequest,
  withServer,
} from "./fixture.mjs";

// Busy unanchored message_flow rebuild (real host), calibrated against
// the 1858246d1 baseline request shape. Choreography (provider gates
// only, no sleeps, exactly one user prompt drives the whole live turn):
//
//   Req1  progress text + Read batch1  -> batch1 closes (unique result)
//   Req2  HELD at the provider gate while an unanchored message_flow
//         rebuild is queued on the busy session; releasing it issues
//         Read batch2 (the in-flight tool at the install boundary)
//   Req3  first post-install request: batch2's result must land verbatim
//   Req4  Read batch3 (issued from Req3) result verbatim; final reply
//
// Contract asserted on the post-install requests:
//   - a FINISHED UI turn contributes only its user text and formal
//     reply: its progress narration and tool body appear nowhere;
//   - the CURRENT turn's progress text survives exactly once, and the
//     already-closed batch1 survives as a receipt WITHOUT its raw
//     payload (the unique result body is absent). Whether that receipt
//     rides beside a live tool call is deliberately NOT asserted: an
//     ordinary call and its folded receipt need not coexist;
//   - the in-flight batch2 result and the later batch3 result each
//     reach their next request as original text, exactly once;
//   - after quit + relaunch the same split replays from the installed
//     checkpoint: one notice, same head facts, same once-counts.
//   - the busy install is FROZEN, so its notice is the mixed one (ended
//     turns as message flow, the still-open current turn's completed
//     prefix as task flow) and the raw suffix captured behind it — the
//     in-flight batch2 call/result — is inside the persisted tail,
//     strictly after that notice, before and after the relaunch.
// On the 1858246d1 baseline the post-install request drops the current
// turn's closed batch whole (no progress, no receipt) and folds the
// in-flight result into the projection, so the Req3 assertions are red
// there by design: that red is the product behavior this pins.
export async function runBusyMessageFlow({ keep, modeArg }) {
  const paths = createTaskflowWorkspace("pi-ctx-busy-message-flow", keep);
  const runResult = { scenario: SCENARIO, mode: modeArg, phases: {} };
  const SEED_TASK = "BF-SEED-TASK: inspect the seeded log.";
  const SEED_PROGRESS = "BF-SEED-PROGRESS: checking the seeded log now.";
  const SEED_TOOL_BODY = "BF-SEED-TOOL-BODY: seeded log line";
  const SEED_FINAL = "BF-SEED-FINAL: the seeded log is clear.";
  const LIVE_PROMPT = "BF-LIVE-TURN: read batch1 then batch2 then batch3 and report.";
  const PROGRESS1 = "BF-PROGRESS1: reading the first batch now.";
  const BATCH1_MARKER = "BF-BATCH1-BODY: first batch line";
  const BATCH2_MARKER = "BF-BATCH2-BODY: second batch line";
  const BATCH3_MARKER = "BF-BATCH3-BODY: third batch line";
  const LIVE_FINAL = "BF-FINAL-REPLY: all batches read.";
  const RESTART_PROMPT = "BF-AFTER-RESTART: continue after the relaunch.";
  // Scenario-local identification of the FROZEN mixed boundary notice the
  // runtime installs for this busy rebuild
  // (`MESSAGE_FLOW_MIXED_BOUNDARY_NOTICE` in
  // `context-checkpoint-preparation.ts`). It deliberately does NOT key on
  // the fixture's plain message-flow phrase: the mixed notice never
  // contains "rebuilt deterministically as message flow" — it says ended
  // turns were rebuilt as message flow and the still-open current turn's
  // completed prefix as task flow instead. Identification goes through
  // the shared NOTICE_OPEN / noticeIndexes seam, then pins those exact
  // mixed semantics on the one notice message.
  const MIXED_NOTICE =
    "rebuilt deterministically from the raw transcript while the current turn was still running";
  const MIXED_ENDED = "Ended turns were rebuilt as message flow";
  const MIXED_CURRENT =
    "part of the still-open current turn that had already completed when the rebuild was requested was rebuilt as task flow instead";
  const noticeMessageOf = (record) => {
    const indexes = noticeIndexes(record);
    return indexes.length === 1 ? JSON.stringify((record.messages ?? [])[indexes[0]] ?? "") : "";
  };
  const isMixedNoticeRequest = (record) =>
    noticeIndexes(record).length === 1 && noticeMessageOf(record).includes(MIXED_NOTICE);
  const assertMixedNotice = (record, label) => {
    assert.equal(noticeIndexes(record).length, 1, `${label}: exactly one boundary notice message`);
    const notice = noticeMessageOf(record);
    assert.ok(notice.includes(NOTICE_OPEN), `${label}: the notice opens with the runtime context notice frame`);
    assert.ok(notice.includes(MIXED_NOTICE), `${label}: the notice is the frozen mixed notice (rebuilt while the current turn was still running)`);
    assert.ok(notice.includes(MIXED_ENDED), `${label}: the notice states ended turns were rebuilt as message flow`);
    assert.ok(notice.includes(MIXED_CURRENT), `${label}: the notice states the still-open current turn's completed prefix was rebuilt as task flow`);
    assert.ok(notice.includes("past execution receipts"), `${label}: the notice frames historical tool records as past execution receipts`);
    assert.equal(count(record.raw, NOTICE_OPEN), 1, `${label}: exactly one runtime context notice in the raw request`);
    assert.equal(count(record.raw, MIXED_NOTICE), 1, `${label}: exactly one mixed boundary notice in the raw request`);
  };
  const beforeNoticeJson = (record) =>
    JSON.stringify((record.messages ?? []).slice(0, noticeIndexes(record)[0]));
  const afterNoticeJson = (record) =>
    JSON.stringify((record.messages ?? []).slice(noticeIndexes(record)[0] + 1));
  const seedRows = [
    row("bf-u0", "user", SEED_TASK, { createdAt: new Date(1_760_000_000_000).toISOString() }),
    row("bf-a0p", "assistant", SEED_PROGRESS, { createdAt: new Date(1_760_000_001_000).toISOString() }),
    toolRow("bf-seed-t0", "Read", "bf-seed-call", { path: "seed.log" }, { content: [{ type: "text", text: SEED_TOOL_BODY }] }),
    row("bf-a0f", "assistant", SEED_FINAL, { createdAt: new Date(1_760_000_003_000).toISOString() }),
  ];
  const holdGate = gate();
  function respond(record) {
    const raw = record.raw;
    // Restart prompt first: its request also carries every batch marker.
    if (lastUserText(record).includes(RESTART_PROMPT)) {
      return { text: "BF-RESTART-REPLY: resumed after the relaunch." };
    }
    if (raw.includes(BATCH3_MARKER)) {
      return { text: LIVE_FINAL };
    }
    if (raw.includes(BATCH2_MARKER)) {
      return { calls: [{ id: "bf-call-3", name: "Read", args: { path: "batch3.txt" } }] };
    }
    if (raw.includes(BATCH1_MARKER)) {
      // Req2: held at the provider gate until the scenario queues the
      // rebuild on the busy session and releases it.
      return { hold: holdGate.promise, calls: [{ id: "bf-call-2", name: "Read", args: { path: "batch2.txt" } }] };
    }
    if (lastUserText(record).includes(LIVE_PROMPT)) {
      // Req1: progress text beside the batch1 call, same assistant turn.
      return {
        text: PROGRESS1,
        calls: [{ id: "bf-call-1", name: "Read", args: { path: "batch1.txt" } }],
      };
    }
    return { text: "BF-UNEXPECTED-REQUEST: no scripted branch matched." };
  }

  let tree = null;
  let driver = null;
  let evidenceModel = null;
  let livePromptPromise = null;
  try {
    return await withServer(respond, async ({ model, baseUrl }) => {
      evidenceModel = model;
      tree = requireRunnableTree();
      writeFileSync(join(paths.projectDir, "batch1.txt"), `${BATCH1_MARKER}\n`);
      writeFileSync(join(paths.projectDir, "batch2.txt"), `${BATCH2_MARKER}\n`);
      writeFileSync(join(paths.projectDir, "batch3.txt"), `${BATCH3_MARKER}\n`);
      const seeded = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Busy message-flow fixture", rows: seedRows });
      const sessionId = seeded.sessionId;
      runResult.seeded = seeded;

      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXBF" });
      await driver.launch();
      try {
        await openSession(driver, sessionId, "busy message-flow session");
        const eventsBefore = (await driver.compactionEvents()).length;
        const detailBefore = await driver.sessionDetail(sessionId);
        const compactionsBefore = (detailBefore.compactions ?? []).length;
        assert.equal(detailBefore.compaction, undefined, "no checkpoint governs before the busy message_flow rebuild");

        // 1. One live prompt runs batch1 to completion (progress text +
        //    Read), then its Req2 stream is held at the provider gate.
        const beforeLive = model.state.requests.length;
        livePromptPromise = promptAndSettle(driver, model, sessionId, LIVE_PROMPT, "busy message-flow live turn");
        const req2 = await waitForRequest(
          model,
          (r) => r.index >= beforeLive && r.raw.includes(BATCH1_MARKER),
          "batch-1-closed request reached the held gate",
          beforeLive,
        );
        let busyStatus = null;
        await waitFor(
          async () => {
            const envelope = await driver.agentStatus(sessionId).catch(() => null);
            busyStatus = envelope ? unwrapAgentStatus(envelope) : null;
            return busyStatus?.isRunning === true;
          },
          30_000,
          "session reports running while Req2 is held",
        );
        assert.equal(busyStatus?.isRunning, true, "the session is busy with Req2 in flight");

        // 2. Queue the UNANCHORED message_flow rebuild while busy.
        const accepted = await driver.invoke(REBUILD_CHANNEL, { sessionId, mode: "message_flow" });
        assert.equal(accepted?.accepted, true, "the unanchored message_flow rebuild queues on the busy session");
        const duringEvents = (await driver.compactionEvents()).slice(eventsBefore);
        assert.equal(
          duringEvents.filter((e) => e.type === "compaction_end" && e.ok === true).length,
          0,
          "no checkpoint installs while Req2 is still held",
        );
        runResult.phases.queued = { heldIndex: req2.index, accepted: true };

        // 3. Release: batch2 (in-flight at the install) executes, the
        //    rebuild installs before Req3, batch3 issues from Req3 and
        //    executes, and the turn answers — no extra user input.
        holdGate.release();
        await livePromptPromise;
        livePromptPromise = null;

        const liveRequests = model.state.requests.slice(beforeLive);
        const installedReq = liveRequests.find(
          (r) => r.index > req2.index && isMixedNoticeRequest(r),
        );
        assert.ok(installedReq, "a post-install request reached the model after the held Req2");
        const afterReq = liveRequests.find(
          (r) => r.index > installedReq.index && r.raw.includes(BATCH3_MARKER),
        );
        assert.ok(
          liveRequests.slice(req2.index - beforeLive).every((r) => !requestText(r.body).includes(RESTART_PROMPT)),
          "no extra user input was sent between the queue and the settled live turn",
        );

        // Installed checkpoint: message_flow, filed once; the persisted
        // tail keeps the finished turn's formal reply only.
        const installEvents = (await driver.compactionEvents()).slice(eventsBefore)
          .filter((e) => e.type === "compaction_end" && e.ok === true);
        assert.equal(installEvents.length, 1, "exactly one message_flow checkpoint installed");
        assert.equal(installEvents[0].mark?.rebuildMode ?? "task_flow", "message_flow", "the installed mark records the message_flow projection");
        const detail = await driver.sessionDetail(sessionId);
        const checkpoint = detail.compaction;
        assert.ok(checkpoint?.id, "a governing checkpoint exists after the busy install");
        assert.equal((detail.compactions ?? []).length, compactionsBefore + 1, "exactly one new checkpoint record was filed");
        assert.equal(checkpoint.details?.rebuildMode ?? "task_flow", "message_flow", "the durable details record the message_flow projection");
        const tailJson = JSON.stringify(checkpoint.retainedTail ?? []);
        assert.ok(tailJson.includes(SEED_TASK), "the retained tail keeps the finished turn's user text");
        assert.ok(tailJson.includes(SEED_FINAL), "the retained tail keeps the finished turn's formal reply");
        assert.ok(!tailJson.includes(SEED_PROGRESS), "the retained tail drops the finished turn's progress narration");
        assert.ok(!tailJson.includes(SEED_TOOL_BODY), "the retained tail drops the finished turn's tool body");
        // Durable frozen split inside the persisted tail itself: exactly
        // one mixed notice; before it the finished-turn projection plus
        // the current turn's task-flow prefix (progress + payload-free
        // batch1 receipt, no raw batch1 body); strictly after it the
        // verbatim raw suffix carrying batch2 exactly once.
        const tail = checkpoint.retainedTail ?? [];
        const tailNoticeIndexes = tail.flatMap((m, i) =>
          JSON.stringify(m).includes(NOTICE_OPEN) && JSON.stringify(m).includes(MIXED_NOTICE) ? [i] : [],
        );
        assert.equal(tailNoticeIndexes.length, 1, "the persisted retained tail holds exactly one mixed boundary notice");
        const tailNotice = JSON.stringify(tail[tailNoticeIndexes[0]] ?? "");
        assert.ok(tailNotice.includes(MIXED_ENDED), "the persisted notice states ended turns were rebuilt as message flow");
        assert.ok(tailNotice.includes(MIXED_CURRENT), "the persisted notice states the still-open current turn was rebuilt as task flow");
        const tailHeadJson = JSON.stringify(tail.slice(0, tailNoticeIndexes[0]));
        assert.ok(tailHeadJson.includes(SEED_TASK), "the persisted tail before the notice keeps the finished turn's user text");
        assert.ok(tailHeadJson.includes(SEED_FINAL), "the persisted tail before the notice keeps the finished turn's formal reply");
        assert.ok(!tailHeadJson.includes(SEED_PROGRESS), "the persisted tail before the notice drops the finished turn's progress");
        assert.ok(!tailHeadJson.includes(SEED_TOOL_BODY), "the persisted tail before the notice drops the finished turn's tool body");
        assert.equal(count(tailHeadJson, PROGRESS1), 1, "the persisted tail before the notice keeps the current turn's progress exactly once");
        assert.ok(/historical tool record|batch1\.txt/.test(tailHeadJson), "the persisted tail before the notice keeps the closed batch1 as a receipt");
        assert.ok(!tailHeadJson.includes(BATCH1_MARKER), "the persisted tail before the notice carries no raw batch1 payload");
        assert.ok(!tailHeadJson.includes(BATCH2_MARKER), "batch2's raw result is not in the persisted projected prefix");
        // Exactly one tail MESSAGE carries the marker (the raw toolResult
        // behind the notice): string-counting the persisted JSON would
        // double-count that message's own `details` echo of its content.
        const tailSuffixBatch2 = tail.slice(tailNoticeIndexes[0] + 1).filter((m) => JSON.stringify(m).includes(BATCH2_MARKER));
        assert.equal(tailSuffixBatch2.length, 1, "the persisted tail strictly after the notice carries the verbatim batch2 result in exactly one message");
        assert.equal(tailSuffixBatch2[0]?.role, "toolResult", "the persisted batch2 suffix message is the verbatim tool result");
        assert.equal(tail.filter((m) => JSON.stringify(m).includes(BATCH2_MARKER)).length, 1, "the persisted tail carries batch2's result in exactly one message overall");
        assert.ok(tailJson.indexOf(MIXED_NOTICE) < tailJson.indexOf(BATCH2_MARKER), "in the persisted tail the mixed notice precedes the verbatim batch2 suffix");
        runResult.phases.durableTail = { noticeIndex: tailNoticeIndexes[0], tailLength: tail.length };
        runResult.phases.installed = {
          checkpointId: checkpoint.id,
          throughMessageId: checkpoint.throughMessageId,
          compactions: (detail.compactions ?? []).length,
        };

        // First post-install request (Req3): historical turn folded to
        // its formal reply; current-turn progress survives once; the
        // closed batch1 survives as a payload-free receipt (its unique
        // result body absent — call/receipt coexistence not asserted);
        // the in-flight batch2 result lands verbatim exactly once.
        assertMixedNotice(installedReq, "post-install request");
        const headJson = beforeNoticeJson(installedReq);
        const suffixJson = afterNoticeJson(installedReq);
        assert.ok(headJson.includes(SEED_TASK), "provider head keeps the finished turn's user text");
        assert.ok(headJson.includes(SEED_FINAL), "provider head keeps the finished turn's formal reply");
        assert.equal(count(headJson, PROGRESS1), 1, "the current turn's progress sits before the mixed notice exactly once");
        assert.ok(/historical tool record|batch1\.txt/.test(headJson), "the closed batch1 receipt sits before the mixed notice");
        assert.ok(!headJson.includes(BATCH1_MARKER), "no raw batch1 payload before the mixed notice");
        assert.ok(!headJson.includes(BATCH2_MARKER), "the verbatim batch2 result is not in the projected head before the notice");
        assert.equal(count(suffixJson, BATCH2_MARKER), 1, "the verbatim batch2 result sits strictly after the mixed notice exactly once");
        assert.ok(!installedReq.raw.includes(SEED_PROGRESS), "the finished turn's progress narration appears nowhere in the post-install request");
        assert.ok(!installedReq.raw.includes(SEED_TOOL_BODY), "the finished turn's tool body appears nowhere in the post-install request");
        assert.equal(count(installedReq.raw, PROGRESS1), 1, "the current turn's progress text survives the install exactly once");
        assert.equal(count(installedReq.raw, BATCH1_MARKER), 0, "the closed batch1 receipt carries no raw payload (its unique result body is absent)");
        assert.ok(
          /historical tool record|batch1\.txt/.test(installedReq.raw),
          "the closed batch1 survives as a receipt (folded record or its path reference), not as its raw result",
        );
        assert.equal(count(installedReq.raw, BATCH2_MARKER), 1, "the in-flight batch2 result reaches the post-install request verbatim exactly once");

        assert.ok(afterReq, "batch 3's result reaches the request after the install with no extra user input");
        // Next request (Req4): batch3's result verbatim once; batch2's
        // and the current progress still carried exactly once each.
        assert.equal(count(afterReq.raw, BATCH3_MARKER), 1, "batch 3's result reaches its next request verbatim exactly once");
        assert.equal(count(afterReq.raw, BATCH2_MARKER), 1, "batch 2's result is still carried exactly once (no duplicate after the install)");
        assert.equal(count(afterReq.raw, PROGRESS1), 1, "the current turn's progress is still carried exactly once");
        assert.equal(count(afterReq.raw, BATCH1_MARKER), 0, "batch1's raw payload stays absent after the install");
        runResult.phases.provider = {
          heldIndex: req2.index,
          installedIndex: installedReq.index,
          afterIndex: afterReq.index,
        };

        const rawIds = (detail.messages ?? []).map((m) => m.id);
        for (const seededRow of seedRows) {
          assert.ok(rawIds.includes(seededRow.id), `raw transcript still holds ${seededRow.id}`);
        }
        assertNoModelHandoffExposure(liveRequests, "busy-message-flow");
        assertClean(driver, model);
      } finally {
        holdGate.release();
        if (livePromptPromise) await livePromptPromise.catch(() => undefined);
        await driver.stop();
      }

      // 4. Restart readback: quit + relaunch; the installed checkpoint
      //    still governs and the resumed request replays the same split.
      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXBF" });
      await driver.launch();
      try {
        await openSession(driver, sessionId, "busy message-flow session after relaunch");
        const detail = await driver.sessionDetail(sessionId);
        assert.equal(detail.compaction?.details?.rebuildMode ?? "task_flow", "message_flow", "after relaunch the governing checkpoint is still the busy message_flow install");
        // The persisted tail itself survives the relaunch unchanged in
        // its frozen split: one mixed notice, batch2 strictly after it.
        const restartedTail = detail.compaction?.retainedTail ?? [];
        const restartedNoticeIndexes = restartedTail.flatMap((m, i) =>
          JSON.stringify(m).includes(NOTICE_OPEN) && JSON.stringify(m).includes(MIXED_NOTICE) ? [i] : [],
        );
        assert.equal(restartedNoticeIndexes.length, 1, "after relaunch the persisted retained tail still holds exactly one mixed boundary notice");
        const restartedSuffixBatch2 = restartedTail.slice(restartedNoticeIndexes[0] + 1).filter((m) => JSON.stringify(m).includes(BATCH2_MARKER));
        assert.equal(restartedSuffixBatch2.length, 1, "after relaunch the persisted tail still carries the verbatim batch2 result strictly after the notice in exactly one message");
        assert.equal(restartedSuffixBatch2[0]?.role, "toolResult", "after relaunch the persisted batch2 suffix message is still the verbatim tool result");
        const beforeRestart = model.state.requests.length;
        await promptAndSettle(driver, model, sessionId, RESTART_PROMPT, "busy message-flow resumed turn");
        const resumed = await waitForRequest(
          model,
          (r) => r.index >= beforeRestart && isMixedNoticeRequest(r),
          "resumed request reached the model after relaunch",
          beforeRestart,
        );
        assertMixedNotice(resumed, "resumed request after relaunch");
        const headJson = beforeNoticeJson(resumed);
        const suffixJson = afterNoticeJson(resumed);
        assert.ok(headJson.includes(SEED_FINAL), "after relaunch the head still keeps the finished turn's formal reply");
        assert.equal(count(headJson, PROGRESS1), 1, "after relaunch the current progress sits before the mixed notice exactly once");
        assert.ok(/historical tool record|batch1\.txt/.test(headJson), "after relaunch the closed batch1 receipt still sits before the mixed notice");
        assert.ok(!headJson.includes(BATCH1_MARKER), "after relaunch no raw batch1 payload before the mixed notice");
        assert.ok(!headJson.includes(BATCH2_MARKER), "after relaunch batch2's verbatim result is not in the head before the notice");
        assert.equal(count(suffixJson, BATCH2_MARKER), 1, "after relaunch the verbatim batch2 result sits strictly after the mixed notice exactly once");
        assert.equal(count(suffixJson, BATCH3_MARKER), 1, "after relaunch the verbatim batch3 result sits strictly after the mixed notice exactly once");
        assert.ok(!resumed.raw.includes(SEED_PROGRESS), "after relaunch the finished turn's progress stays absent");
        assert.equal(count(resumed.raw, PROGRESS1), 1, "after relaunch the current progress replays exactly once");
        assert.equal(count(resumed.raw, BATCH1_MARKER), 0, "after relaunch batch1's raw payload stays absent");
        assert.ok(/historical tool record|batch1\.txt/.test(resumed.raw), "after relaunch the closed batch1 receipt still replays");
        assert.equal(count(resumed.raw, BATCH2_MARKER), 1, "after relaunch batch2's result replays verbatim exactly once");
        assert.equal(count(resumed.raw, BATCH3_MARKER), 1, "after relaunch batch3's result replays verbatim exactly once");
        runResult.phases.restart = { resumedIndex: resumed.index };
        assertClean(driver, model);
        return runResult;
      } finally {
        await driver.stop();
      }
    });
  } catch (error) {
    if (evidenceModel) {
      const dump = evidenceModel.state.requests.map((r) => ({
        index: r.index,
        notice: noticeIndexes(r).length,
        mixedNotice: r.raw.includes(MIXED_NOTICE),
        noticeOpen: r.raw.includes(NOTICE_OPEN),
        seedProgress: r.raw.includes(SEED_PROGRESS),
        seedFinal: r.raw.includes(SEED_FINAL),
        progress1: r.raw.includes(PROGRESS1),
        batch1: r.raw.includes(BATCH1_MARKER),
        batch1Path: r.raw.includes("batch1.txt"),
        historical: r.raw.includes("[historical tool record]"),
        batch2: r.raw.includes(BATCH2_MARKER),
        batch3: r.raw.includes(BATCH3_MARKER),
        roles: (r.messages ?? []).map((m) => m.role),
        lastUser: lastUserText(r).slice(0, 80),
      }));
      console.error(`DEBUG busy-message-flow failure modelErrors=${JSON.stringify(evidenceModel.state.errors.map(String))} requests=${JSON.stringify(dump)}`);
    }
    throw error;
  } finally {
    removeTaskflowWorkspace(paths);
  }
}
