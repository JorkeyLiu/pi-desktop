// Anchored rebuild (real host): the manual call omits `mode` and anchors
// through an earlier tool row. Manual rebuild is the single hybrid
// projection, so the installed checkpoint must record the hybrid mode
// explicitly. The head through the anchor inclusive splits hybrid:
// the ended turn before it keeps its positively finalized answer as a
// message projection, while the anchor turn — unanswered within the head,
// its answer sits after the anchor — folds to task receipts. Rows strictly
// after the anchor are not in the persisted tail and reach the next
// provider request verbatim raw behind the one boundary notice.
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
} from "../taskflow-harness.mjs";
import { openSession } from "../main-handoff-ui.mjs";
import {
  assertClean,
  SCENARIO,
  count,
  HYBRID_NOTICE,
  NOTICE_OPEN,
  noticeIndexes,
  promptAndSettle,
  REBUILD_CHANNEL,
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
    // `responseFinality` is the core finalized-response stamp
    // (`ResponseFinality` in shared session types): "older answer" is the
    // positively finalized response the hybrid cut lands on (inclusive).
    row("anchor-a1", "assistant", "older answer", { createdAt: new Date(1_760_000_001_000).toISOString(), responseFinality: "final" }),
    row("anchor-u2", "user", "now inspect the log", { createdAt: new Date(1_760_000_002_000).toISOString() }),
    row("anchor-a2", "assistant", "Checking the log now.", { createdAt: new Date(1_760_000_003_000).toISOString(), responseFinality: "non_final" }),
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
        const before = model.state.requests.length;
        // No `mode` on the wire: the single manual hybrid projection owns this.
        const accepted = await driver.invoke(REBUILD_CHANNEL, { sessionId, anchorMessageId: ANCHOR_ID });
        assert.equal(accepted?.accepted, true, "anchored rebuild admitted");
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
          "anchored checkpoint installed through the anchor",
        );
        assert.equal(mark.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "the installed mark explicitly records the hybrid projection (no fallback)");
        const detail = await driver.sessionDetail(sessionId);
        const checkpoint = detail.compaction;
        assert.equal(checkpoint?.throughMessageId, ANCHOR_ID, "durable checkpoint files throughMessageId at the anchor (inclusive)");
        assert.equal(checkpoint?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "durable details explicitly record the hybrid projection");
        assert.ok((checkpoint?.summary ?? "").includes("[hybrid rebuild:"), "durable checkpoint carries the hybrid summary marker (no fallback summary)");
        const tailJson = JSON.stringify(checkpoint?.retainedTail ?? []);
        // Hybrid head: the ended first turn keeps its direct reply.
        assert.ok(tailJson.includes("older task context"), "retained tail projects the head from the start");
        assert.ok(tailJson.includes("older answer"), "retained tail keeps the ended turn's finalized answer (message head)");
        assert.ok(tailJson.includes("now inspect the log"), "retained tail projects through the anchor turn inclusive");
        // Hybrid tail within the head: the anchor turn has no finalized
        // answer inside the head, so it folds to task receipts — narration
        // kept as process, the tool pair as a receipt, neither raw.
        assert.ok(tailJson.includes("Checking the log now."), "the unanswered anchor turn's narration survives as a process record (task tail)");
        assert.ok(tailJson.includes("[historical tool record]"), "the unanswered anchor turn folds to a historical tool receipt in the tail");
        assert.ok(!tailJson.includes(RAW_LOG_BODY), "the anchor turn's raw tool body is folded, not retained raw");
        assert.ok(!(checkpoint?.retainedTail ?? []).some((m) => m.role === "toolResult"), "the retained tail carries no raw toolResult role");
        assert.ok(!tailJson.includes('"toolCall"'), "the retained tail carries no raw tool call");
        assert.ok(!tailJson.includes(RAW_TAIL_TEXT), "rows after the anchor are not in the persisted tail");
        assert.ok(!tailJson.includes(RAW_AFTER_TEXT), "the later user row is not in the persisted tail");
        const tailNotices = (checkpoint?.retainedTail ?? []).filter((m) => JSON.stringify(m).includes(NOTICE_OPEN));
        assert.equal(tailNotices.length, 1, "exactly one boundary notice ends the retained tail");

        // The next provider request: projected head through the anchor
        // inclusive (ended turn as message projection; the unanswered
        // anchor turn as task receipts — the raw body appears as neither a
        // toolResult nor a toolCall there), one notice, then the rows
        // strictly after the anchor VERBATIM raw (the anchor suffix). The
        // suffix therefore contains no unmatched tool result: the anchor's
        // pair is inside the projection.
        await promptAndSettle(driver, model, sessionId, "ANCHOR-HYBRID-TURN: continue after the anchored rebuild.", "anchored hybrid turn");
        const req = await waitForRequest(model, (r) => r.index >= before && requestText(r.body).includes(HYBRID_NOTICE), "anchored request reached the model", before);
        const notices = noticeIndexes(req);
        assert.equal(notices.length, 1, "exactly one boundary notice in the provider request");
        assert.equal(count(requestText(req.body), NOTICE_OPEN), 1, "one notice text in the provider request");
        const headJson = JSON.stringify((req.messages ?? []).slice(0, notices[0]));
        const suffix = (req.messages ?? []).slice(notices[0] + 1);
        const suffixJson = JSON.stringify(suffix);
        assert.ok(headJson.includes("older task context"), "provider head keeps the original user text verbatim");
        assert.ok(headJson.includes("older answer"), "provider head keeps the earlier direct reply (message head)");
        assert.ok(headJson.includes("[historical tool record]"), "provider head shows the folded historical receipt for the unanswered anchor turn (task tail)");
        assert.ok(headJson.includes("Checking the log now."), "provider head keeps the anchor turn's narration as a process record");
        assert.ok(!headJson.includes(RAW_LOG_BODY), "provider head folds the anchor turn (no raw tool body)");
        assert.ok(suffixJson.includes(RAW_TAIL_TEXT), "the first row after the anchor reaches the provider verbatim (raw anchor suffix)");
        assert.ok(suffixJson.includes(RAW_AFTER_TEXT), "the later raw user row reaches the provider verbatim");
        assert.ok(!suffixJson.includes("[historical tool record]"), "the historical receipt stays in the head, not the raw suffix");
        assert.ok(!suffixJson.includes(RAW_LOG_BODY), "the raw suffix carries no folded tool body");
        assert.ok(!suffix.some((m) => m.role === "toolResult"), "the raw suffix has no dangling tool result (the anchor's pair is folded in the head)");
        runResult.phases.anchored = { checkpointId: checkpoint.id, throughMessageId: ANCHOR_ID, rebuildMode: MANUAL_HYBRID_REBUILD_MODE, requestIndex: req.index, notices: notices.length };
        // Raw transcript untouched by the anchored install.
        const settled = await driver.sessionDetail(sessionId);
        const rawIds = (settled.messages ?? []).map((m) => m.id);
        for (const seededRow of seedRows) {
          assert.ok(rawIds.includes(seededRow.id), `raw transcript still holds ${seededRow.id} after the anchored rebuild`);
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
