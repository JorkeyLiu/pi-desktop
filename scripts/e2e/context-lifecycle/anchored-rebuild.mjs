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
  toolRow,
} from "../taskflow-harness.mjs";
import { openSession } from "../main-handoff-ui.mjs";
import {
  assertClean,
  SCENARIO,
  count,
  MESSAGE_NOTICE,
  NOTICE_OPEN,
  noticeIndexes,
  promptAndSettle,
  REBUILD_CHANNEL,
  TASK_NOTICE,
  waitForRequest,
  withServer,
} from "./fixture.mjs";

export async function runAnchoredRebuild({ keep, modeArg }) {
  const paths = createTaskflowWorkspace("pi-ctx-anchored", keep);
  const runResult = { scenario: SCENARIO, mode: modeArg, phases: {} };
  const ANCHOR_ID = "anchor-t2";
  const RAW_TAIL_TEXT = "Log inspected: all clear.";
  const RAW_AFTER_TEXT = "thanks, summarize";
  const RAW_LOG_BODY = "raw log body line";
  const seedRows = [
    row("anchor-u1", "user", "older task context", { createdAt: new Date(1_760_000_000_000).toISOString() }),
    row("anchor-a1", "assistant", "older answer", { createdAt: new Date(1_760_000_001_000).toISOString() }),
    row("anchor-u2", "user", "now inspect the log", { createdAt: new Date(1_760_000_002_000).toISOString() }),
    row("anchor-a2", "assistant", "Checking the log now.", { createdAt: new Date(1_760_000_003_000).toISOString() }),
    toolRow(ANCHOR_ID, "Read", "anchor-call-raw", { path: "app.log" }, { content: [{ type: "text", text: RAW_LOG_BODY }] }),
    row("anchor-a3", "assistant", RAW_TAIL_TEXT, { createdAt: new Date(1_760_000_005_000).toISOString() }),
    row("anchor-u3", "user", RAW_AFTER_TEXT, { createdAt: new Date(1_760_000_006_000).toISOString() }),
  ];
  function respond() {
    return { text: "ANCHOR-CONTINUATION-REPLY: continuing after the anchored rebuild." };
  }

  let tree = null;
  let driver = null;
  try {
    return await withServer(respond, async ({ model, baseUrl }) => {
      tree = requireRunnableTree();
      const seeded = await seedSession({ hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir, modelBaseUrl: baseUrl, title: "Anchored rebuild fixture", rows: seedRows });
      const sessionId = seeded.sessionId;
      runResult.seeded = seeded;

      driver = await createDesktopDriver({ tree, paths, windowKey: "CTXAN" });
      await driver.launch();
      try {
        await openSession(driver, sessionId, "anchored rebuild session");
        const perMode = {};
        for (const mode of ["task_flow", "message_flow"]) {
          const notice = mode === "task_flow" ? TASK_NOTICE : MESSAGE_NOTICE;
          const before = model.state.requests.length;
          const accepted = await driver.invoke(REBUILD_CHANNEL, { sessionId, mode, anchorMessageId: ANCHOR_ID });
          assert.equal(accepted?.accepted, true, `${mode}: anchored rebuild admitted`);
          // Installation evidence: the compaction_end mark (via the
          // recorder installed by openSession) plus the durable checkpoint.
          let mark = null;
          await waitFor(
            async () => {
              const events = await driver.compactionEvents();
              const end = [...events].reverse().find((e) => e.type === "compaction_end" && e.ok === true && e.mark?.throughMessageId === ANCHOR_ID);
              mark = end?.mark ?? null;
              return Boolean(mark);
            },
            60_000,
            `${mode}: anchored checkpoint installed through the anchor`,
          );
          assert.equal(mark.rebuildMode ?? "task_flow", mode === "task_flow" ? "task_flow" : "message_flow", `${mode}: the installed mark records its projection`);
          const detail = await driver.sessionDetail(sessionId);
          const checkpoint = detail.compaction;
          assert.equal(checkpoint?.throughMessageId, ANCHOR_ID, `${mode}: durable checkpoint files throughMessageId at the anchor (inclusive)`);
          assert.equal(checkpoint?.details?.rebuildMode ?? "task_flow", mode === "task_flow" ? "task_flow" : "message_flow", `${mode}: durable details record the projection`);
          const tailJson = JSON.stringify(checkpoint?.retainedTail ?? []);
          assert.ok(tailJson.includes("older task context"), `${mode}: retained tail projects the head from the start`);
          assert.ok(tailJson.includes("now inspect the log"), `${mode}: retained tail projects through the anchor turn inclusive`);
          if (mode === "task_flow") {
            assert.ok(tailJson.includes("[historical tool record]"), `${mode}: the anchor turn folds to a historical tool receipt in the tail`);
          } else {
            // message_flow keeps no tool receipts at all: the anchor turn
            // is dropped, not receipted (toolReceipts: 0).
            assert.ok(!tailJson.includes("[historical tool record]"), `${mode}: message_flow retains no historical tool receipt`);
            assert.ok(!tailJson.includes("Checking the log now."), `${mode}: message_flow drops the anchor turn narration from the tail`);
          }
          assert.ok(!tailJson.includes(RAW_LOG_BODY), `${mode}: the anchor turn's raw tool body is folded, not retained raw`);
          assert.ok(!(checkpoint?.retainedTail ?? []).some((m) => m.role === "toolResult"), `${mode}: the retained tail carries no raw toolResult role`);
          assert.ok(!tailJson.includes('"toolCall"'), `${mode}: the retained tail carries no raw tool call`);
          assert.ok(!tailJson.includes(RAW_TAIL_TEXT), `${mode}: rows after the anchor are not in the persisted tail`);
          assert.ok(!tailJson.includes(RAW_AFTER_TEXT), `${mode}: the later user row is not in the persisted tail`);
          const tailNotices = (checkpoint?.retainedTail ?? []).filter((m) => JSON.stringify(m).includes(NOTICE_OPEN));
          assert.equal(tailNotices.length, 1, `${mode}: exactly one boundary notice ends the retained tail`);

          // The next provider request: projected head through the anchor
          // inclusive (the anchor IS the tool-result row, so its turn folds
          // to a "[historical tool record]" receipt — the raw body appears
          // as neither a toolResult nor a toolCall there), one notice, then
          // the rows strictly after the anchor VERBATIM raw. The suffix
          // therefore contains no unmatched tool result: the anchor's pair
          // is inside the projection. Per that contract we assert the
          // suffix's verbatim rows, not an absence the contract does not
          // promise for user-preserved raw tail data.
          await promptAndSettle(driver, model, sessionId, `ANCHOR-${mode.toUpperCase()}-TURN: continue after the anchored rebuild.`, `anchored ${mode} turn`);
          const req = await waitForRequest(model, (r) => r.index >= before && requestText(r.body).includes(notice), `${mode}: anchored request reached the model`, before);
          const notices = noticeIndexes(req);
          assert.equal(notices.length, 1, `${mode}: exactly one boundary notice in the provider request`);
          assert.equal(count(requestText(req.body), NOTICE_OPEN), 1, `${mode}: one notice text in the provider request`);
          const headJson = JSON.stringify((req.messages ?? []).slice(0, notices[0]));
          const suffix = (req.messages ?? []).slice(notices[0] + 1);
          const suffixJson = JSON.stringify(suffix);
          assert.ok(headJson.includes("older task context"), `${mode}: provider head keeps the original user text verbatim`);
          assert.ok(headJson.includes("older answer"), `${mode}: provider head keeps the earlier direct reply`);
          if (mode === "task_flow") {
            assert.ok(headJson.includes("[historical tool record]"), `${mode}: provider head shows the folded historical receipt for the anchor turn`);
          } else {
            assert.ok(!headJson.includes("[historical tool record]"), `${mode}: provider head carries no historical receipt (message_flow)`);
          }
          assert.ok(!headJson.includes(RAW_LOG_BODY), `${mode}: provider head folds the anchor turn (no raw tool body)`);
          if (mode === "task_flow") {
            assert.ok(headJson.includes("Checking the log now."), "task_flow: the anchor turn's narration survives as a process record");
          } else {
            assert.ok(!headJson.includes("Checking the log now."), "message_flow: pre-tool narration is dropped by the generic final-answer rule");
            assert.ok(!suffixJson.includes("Checking the log now."), "message_flow: the narration is not in the raw tail either (it precedes the anchor)");
          }
          assert.ok(suffixJson.includes(RAW_TAIL_TEXT), `${mode}: the first row after the anchor reaches the provider verbatim`);
          assert.ok(suffixJson.includes(RAW_AFTER_TEXT), `${mode}: the later raw user row reaches the provider verbatim`);
          assert.ok(!suffixJson.includes("[historical tool record]"), `${mode}: the historical receipt stays in the head, not the raw suffix`);
          assert.ok(!suffixJson.includes(RAW_LOG_BODY), `${mode}: the raw suffix carries no folded tool body`);
          assert.ok(!suffix.some((m) => m.role === "toolResult"), `${mode}: the raw suffix has no dangling tool result (the anchor's pair is folded in the head)`);
          perMode[mode] = { checkpointId: checkpoint.id, requestIndex: req.index, notices: notices.length };
        }
        runResult.phases.anchored = perMode;
        // Raw transcript untouched by either anchored install.
        const detail = await driver.sessionDetail(sessionId);
        const rawIds = (detail.messages ?? []).map((m) => m.id);
        for (const seededRow of seedRows) {
          assert.ok(rawIds.includes(seededRow.id), `raw transcript still holds ${seededRow.id} after anchored rebuilds`);
        }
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
