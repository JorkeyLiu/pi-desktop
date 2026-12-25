import assert from "node:assert/strict";

import { waitFor } from "../wait.mjs";
import {
  createDesktopDriver,
  createTaskflowWorkspace,
  MANUAL_HYBRID_REBUILD_MODE,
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
  SCENARIO,
  count,
  gate,
  HYBRID_NOTICE,
  lastUserText,
  NOTICE_OPEN,
  noticeIndexes,
  promptAndSettle,
  REBUILD_CHANNEL,
  waitForRequest,
  withServer,
} from "./fixture.mjs";

// Busy/queued anchored rebuild (real host): a user turn is genuinely in
// flight at the provider boundary (held stream, no sleeps) when an
// anchored rebuild through an EARLIER tool row is queued via the real
// `agentRebuildContext` channel. Releasing the stream lets the safe
// boundary install it. The regression this pins: the capture taken for
// the queued operation names the last durable row as its source through,
// while the anchored checkpoint files through the anchor — the host
// rejects that pair (CONFLICT: source boundary != checkpoint boundary).
// Contract asserted here, whichever way the runtime fixes it: exactly
// one governing checkpoint, `throughMessageId === anchor`, and a
// persisted `source` that is ABSENT or names the anchor — never the
// capture's last-row boundary. The host accepting the append at all is
// part of the evidence (a mismatch install fails, no mark lands).
export async function runQueuedAnchored({ keep, modeArg }) {
  const paths = createTaskflowWorkspace("pi-ctx-queued-anchored", keep);
  const runResult = { scenario: SCENARIO, mode: modeArg, phases: {} };
  const ANCHOR_ID = "anchor-t2";
  const RAW_TAIL_TEXT = "Log inspected: all clear.";
  const RAW_AFTER_TEXT = "thanks, summarize";
  const RAW_LOG_BODY = "raw log body line";
  const HOLD_PROMPT = "QUEUED-HOLD-TURN: stay streaming while the anchored rebuild queues.";
  const HOLD_REPLY = "QUEUED-HOLD-REPLY: the held turn completes after the queue.";
  const seedRows = [
    row("anchor-u1", "user", "older task context", { createdAt: new Date(1_760_000_000_000).toISOString() }),
    // Positively finalized cut row / unanswered-tail progress (core
    // `responseFinality` stamp; see anchored-rebuild.mjs).
    row("anchor-a1", "assistant", "older answer", { createdAt: new Date(1_760_000_001_000).toISOString(), responseFinality: "final" }),
    row("anchor-u2", "user", "now inspect the log", { createdAt: new Date(1_760_000_002_000).toISOString() }),
    row("anchor-a2", "assistant", "Checking the log now.", { createdAt: new Date(1_760_000_003_000).toISOString(), responseFinality: "non_final" }),
    toolRow(ANCHOR_ID, "Read", "anchor-call-raw", { path: "app.log" }, { content: [{ type: "text", text: RAW_LOG_BODY }] }),
    row("anchor-a3", "assistant", RAW_TAIL_TEXT, { createdAt: new Date(1_760_000_005_000).toISOString() }),
    row("anchor-u3", "user", RAW_AFTER_TEXT, { createdAt: new Date(1_760_000_006_000).toISOString() }),
  ];
  const holdGate = gate();
  function respond(record) {
    if (lastUserText(record).includes(HOLD_PROMPT)) {
      // Held at the provider boundary until the scenario releases it —
      // the session is busy with a real in-flight request, not a timer.
      return { hold: holdGate.promise, text: HOLD_REPLY };
    }
    return { text: "QUEUED-ANCHORED-CONTINUATION: continuing after the queued anchored rebuild." };
  }

  let tree = null;
  let driver = null;
  let evidenceModel = null;
  let evidenceSessionId = null;
  let holdPromptPromise = null;
  let failureEvidence = null;
  try {
    return await withServer(respond, async ({ model, baseUrl }) => {
      evidenceModel = model;
      tree = requireRunnableTree();
      const seeded = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Queued anchored rebuild fixture", rows: seedRows });
      const sessionId = seeded.sessionId;
      evidenceSessionId = sessionId;
      runResult.seeded = seeded;

      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXQA" });
      await driver.launch();
      try {
        await openSession(driver, sessionId, "queued anchored session");
        const eventsBefore = (await driver.compactionEvents()).length;
        const detailBefore = await driver.sessionDetail(sessionId);
        const compactionsBefore = (detailBefore.compactions ?? []).length;
        assert.equal(detailBefore.compaction, undefined, "no checkpoint governs before the queued anchored rebuild");

        // 1. Start the held turn; wait until its request is recorded at
        //    the provider boundary (genuinely in flight, stream held).
        const beforeHold = model.state.requests.length;
        holdPromptPromise = promptAndSettle(driver, model, sessionId, HOLD_PROMPT, "queued anchored held turn");
        const heldReq = await waitForRequest(
          model,
          (r) => lastUserText(r).includes(HOLD_PROMPT),
          "held request reached the provider gate",
          beforeHold,
        );
        // `agentGetStatus` resolves to the `{ status }` envelope
        // (`AgentStatus` in packages/shared) — `isRunning` lives inside
        // it, never on the wrapper. Poll that real field until the
        // runtime reports the held turn in flight (deterministic sync
        // point on the public contract, not a sleep).
        let busyStatus = null;
        await waitFor(
          async () => {
            const envelope = await driver.agentStatus(sessionId).catch(() => null);
            busyStatus = envelope ? unwrapAgentStatus(envelope) : null;
            return busyStatus?.isRunning === true;
          },
          30_000,
          "session reports running while the held stream is open",
        );
        assert.equal(busyStatus?.isRunning, true, "the session is busy while the held stream is open");

        // 2. Queue the anchored rebuild through the earlier tool row
        //    while busy. Admission is immediate; installation is not.
        // No `mode` on the wire: the single manual hybrid projection owns this.
        const accepted = await driver.invoke(REBUILD_CHANNEL, { sessionId, anchorMessageId: ANCHOR_ID });
        assert.equal(accepted?.accepted, true, "the anchored rebuild queued on the busy session is admitted");
        const duringEvents = (await driver.compactionEvents()).slice(eventsBefore);
        assert.equal(
          duringEvents.filter((e) => e.type === "compaction_end" && e.ok === true).length,
          0,
          "no checkpoint installs while the held turn is still in flight",
        );
        runResult.phases.queued = { heldIndex: heldReq.index, accepted: true, busy: busyStatus };

        // 3. Release the stream; the safe boundary installs the queued
        //    anchored checkpoint. On failure this wait times out and the
        //    catch below dumps the durable evidence before cleanup.
        holdGate.release();
        let mark = null;
        await waitFor(
          async () => {
            const events = await driver.compactionEvents();
            const end = [...events].reverse().find(
              (e) => e.type === "compaction_end" && e.ok === true && e.mark?.throughMessageId === ANCHOR_ID,
            );
            mark = end?.mark ?? null;
            return Boolean(mark);
          },
          90_000,
          "queued anchored checkpoint installed at the safe boundary",
        );
        await holdPromptPromise;

        // 4. Exactly one governing checkpoint, filed through the anchor,
        //    accepted by the real host (a source/through mismatch would
        //    have failed the append and no mark would exist above).
        const detail = await driver.sessionDetail(sessionId);
        const checkpoint = detail.compaction;
        assert.ok(checkpoint?.id, "a governing checkpoint exists after the queued install");
        assert.equal(checkpoint.id, mark.id, "the governing checkpoint is the queued anchored install");
        assert.equal((detail.compactions ?? []).length, compactionsBefore + 1, "exactly one new checkpoint record was filed");
        assert.equal(checkpoint.throughMessageId, ANCHOR_ID, "the checkpoint files throughMessageId at the anchor (inclusive)");
        assert.equal(checkpoint.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "the durable details explicitly record the hybrid projection (no fallback)");
        assert.ok((checkpoint.summary ?? "").includes("[hybrid rebuild:"), "the durable checkpoint carries the hybrid summary marker");
        // Source contract: absent, or naming the anchor — never the
        // capture's last durable row (the held turn's rows or anchor-u3).
        const source = checkpoint.source;
        if (source !== undefined) {
          assert.equal(source.throughMessageId, ANCHOR_ID, "a persisted source, when present, names the anchor boundary");
        }
        assert.notEqual(source?.throughMessageId, "anchor-u3", "the persisted source never names the capture's last seeded row");
        runResult.phases.installed = {
          checkpointId: checkpoint.id,
          throughMessageId: checkpoint.throughMessageId,
          sourceThroughMessageId: source?.throughMessageId ?? null,
          compactions: (detail.compactions ?? []).length,
        };

        // Retained tail: hybrid head through the anchor inclusive — the
        // ended first turn keeps its finalized answer as the message head,
        // and the unanswered anchor turn after the cut folds to a
        // historical receipt; rows after the anchor are not in the tail.
        const tailJson = JSON.stringify(checkpoint.retainedTail ?? []);
        assert.ok(tailJson.includes("older answer"), "the retained tail keeps the ended turn's finalized answer (hybrid message head)");
        assert.ok(tailJson.includes("[historical tool record]"), "the retained tail folds the unanswered anchor turn to a historical receipt (hybrid task tail)");
        assert.ok(!tailJson.includes(RAW_LOG_BODY), "the retained tail carries no raw tool body");
        assert.ok(!tailJson.includes(RAW_TAIL_TEXT), "rows after the anchor are not in the persisted tail");
        assert.ok(!tailJson.includes(RAW_AFTER_TEXT), "the later user row is not in the persisted tail");
        assert.equal(
          (checkpoint.retainedTail ?? []).filter((m) => JSON.stringify(m).includes(NOTICE_OPEN)).length,
          1,
          "exactly one boundary notice ends the retained tail",
        );

        // 5. The next provider request: projected head through the
        //    anchor, one notice, then every row after the anchor
        //    verbatim raw — including the held turn that was in flight
        //    when the operation queued (its prompt and reply are
        //    post-anchor raw tail, never dropped by the cutoff).
        const beforeNext = model.state.requests.length;
        await promptAndSettle(driver, model, sessionId, "QUEUED-AFTER-TURN: continue after the queued anchored rebuild.", "queued anchored next turn");
        const req = await waitForRequest(
          model,
          (r) => r.index >= beforeNext && requestText(r.body).includes(HYBRID_NOTICE),
          "post-queued-anchored request reached the model",
          beforeNext,
        );
        const notices = noticeIndexes(req);
        assert.equal(notices.length, 1, "exactly one boundary notice in the provider request");
        assert.equal(count(requestText(req.body), NOTICE_OPEN), 1, "one notice text in the provider request");
        const headJson = JSON.stringify((req.messages ?? []).slice(0, notices[0]));
        const suffix = (req.messages ?? []).slice(notices[0] + 1);
        const suffixJson = JSON.stringify(suffix);
        assert.ok(headJson.includes("older answer"), "provider head keeps the ended turn's finalized answer (hybrid message head)");
        assert.ok(headJson.includes("[historical tool record]"), "provider head shows the folded anchor receipt (hybrid task tail)");
        assert.ok(!headJson.includes(RAW_LOG_BODY), "provider head carries no raw tool body");
        assert.ok(suffixJson.includes(RAW_TAIL_TEXT), "the first post-anchor row reaches the provider verbatim");
        assert.ok(suffixJson.includes(RAW_AFTER_TEXT), "the later seeded user row reaches the provider verbatim");
        assert.ok(suffixJson.includes(HOLD_PROMPT), "the held turn's prompt survives as verbatim post-anchor raw tail");
        assert.ok(suffixJson.includes(HOLD_REPLY), "the held turn's reply survives as verbatim post-anchor raw tail");
        assert.ok(!suffix.some((m) => m.role === "toolResult"), "the raw suffix has no dangling tool result (the anchor pair is folded in the head)");
        runResult.phases.provider = { requestIndex: req.index, notices: notices.length };

        // Raw transcript untouched: every seeded row plus the held turn.
        const settled = await driver.sessionDetail(sessionId);
        const rawIds = (settled.messages ?? []).map((m) => m.id);
        for (const seededRow of seedRows) {
          assert.ok(rawIds.includes(seededRow.id), `raw transcript still holds ${seededRow.id}`);
        }
        assertClean(driver, model);
        return runResult;
      } catch (error) {
        // Capture failure evidence while the desktop is still running —
        // after `driver.stop()` every read only yields "desktop is not
        // running". Events, the governing checkpoint incl. its source,
        // the unwrapped agent status, and model errors are the exact
        // state a source-through CONFLICT (or a busy/queue refusal)
        // leaves behind.
        failureEvidence = { error: String(error?.stack ?? error) };
        try {
          failureEvidence.events = await driver.compactionEvents().catch((e) => String(e));
          const detail = await driver.sessionDetail(sessionId).catch((e) => String(e));
          if (detail && typeof detail === "object") {
            failureEvidence.checkpoint = detail.compaction ?? null;
            failureEvidence.compactions = (detail.compactions ?? []).map(
              (c) => ({ id: c.id, throughMessageId: c.throughMessageId, source: c.source ?? null }),
            );
          } else {
            failureEvidence.detail = String(detail);
          }
          const envelope = await driver.agentStatus(sessionId).catch((e) => String(e));
          failureEvidence.status =
            envelope && typeof envelope === "object" ? unwrapAgentStatus(envelope) : envelope;
        } catch (dumpError) {
          failureEvidence.dumpError = String(dumpError);
        }
        throw error;
      } finally {
        // Always release the held provider stream and let the held turn
        // settle before stopping the desktop, so a failure path never
        // strands the gate (secondary timeout) or an unhandled
        // rejection from the held prompt.
        holdGate.release();
        if (holdPromptPromise) await holdPromptPromise.catch(() => undefined);
        await driver.stop();
      }
    });
  } catch (error) {
    // Evidence was captured inside the driver lifetime (see the inner
    // catch); the desktop is stopped by now, so no driver reads here.
    const dump = failureEvidence ?? { error: String(error?.stack ?? error) };
    if (evidenceModel) dump.modelErrors = evidenceModel.state.errors.map(String);
    console.error(`DEBUG queued-anchored failure evidence=${JSON.stringify(dump)}`);
    throw error;
  } finally {
    removeTaskflowWorkspace(paths);
  }
}
