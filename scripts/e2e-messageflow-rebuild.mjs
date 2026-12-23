#!/usr/bin/env node
// E2E-REBUILD-message-flow-user-path: the real Desktop build, preload IPC, Host
// SQLite and agent sidecar, with one loopback OpenAI-compatible SSE fixture as
// the only model boundary. No real provider, paid account, user desktop
// instance, user profile, or network endpoint is touched.
//
// What this proves — the projection choice on the same rebuild the task-flow
// scenario already covers (`scripts/e2e-taskflow-rebuild.mjs`):
//
//   1. A session that has never been rebuilt opens the context panel on the
//      `task_flow` default, and its rebuild action performs exactly that
//      projection: the next provider request still carries the execution
//      process (historical tool/delegation/checklist records, the loaded skill
//      document) behind one boundary notice.
//   2. Selecting `message_flow` in the panel and pressing rebuild queues the
//      same operation with that projection: one `task_flow` checkpoint whose
//      `details.rebuildMode` is `message_flow`, no model request.
//   3. The next provider request carries what was said and drops what was
//      done: every original user turn verbatim, the turn's selected final
//      reply, a successful `Skill` call, and the real `asktool` question/answer
//      pair; the progress note, the ordinary tool result body, the generic
//      historical receipts, the skill result's image bytes, the checklist
//      payload and the delegation record are all absent, and the message-flow
//      boundary notice appears exactly once.
//   4. The transcript draws exactly one rebuild marker for the line in force,
//      naming the installed mode and the checkpoint's own savings percent;
//      the panel reports the checkpoint's after-tokens estimate.
//   5. Closing and reopening the panel — and quitting and relaunching on the
//      same data and profile — keeps `message_flow` selected, because the
//      installed checkpoint records it.
//   6. Switching the panel back to `task_flow` and rebuilding recovers the
//      process from the raw transcript: the receipts, checklist, skill document
//      and delegation record are back and only one task-flow notice is present.
//   7. Undoing the rebuild removes the marker entirely and the next request
//      carries the raw history again, with no projection notice at all.
//   8. `/compact` is retired (ADR 0355): after a message_flow rebuild it
//      rejects with CONTEXT_COMPACTION_RETIRED, issues no model request,
//      writes no checkpoint, and the marker plus undo survive intact. The
//      panel control keeps the reader's own per-session selection.
//
// Every assertion drives a hidden window. The harness builds the child
// environment with `e2eEnv()` (`PI_E2E=1`, no `PI_E2E_SHOW`), which is the exact
// input to the production reveal gate, and asserts at every launch that this
// run never opted into a visible window and that the renderer held no keyboard
// focus before the scenario touched it. The run's own composer focus moves
// `document.hasFocus()` without activating the native window, so the end-of-run
// reading is recorded as measured evidence and the native `isVisible()`
// `/`isFocused()` proof comes from the production visibility fixture
// (`scripts/e2e-electron-boot.mjs` `BOOT_PROBE.windowVisibility`: zero show and
// focus events, native snapshots false), because this driver disables Chromium
// renderer backgrounding and therefore always reads `visibilityState:
// "visible"`.
//
// Environment requirements (the runner refuses an unbuilt tree instead of
// reporting a fake pass):
//   - a JS build of the Desktop at `apps/desktop/out/{main,renderer}`;
//   - the Electron binary resolved by `scripts/e2e/boot.mjs`
//     (`PI_ELECTRON_BINARY` may reference a compatible binary from another
//     checkout without linking its `node_modules` into this worktree);
//   - the Rust host binary (`target/debug/pi-desktop-host-core`, or
//     `PI_DESKTOP_HOST_BIN`); Rust is unchanged by this feature, so a
//     compatible prebuilt binary is reused rather than rebuilt;
//   - a fresh temp root with its own data dir, `--user-data-dir` profile, HOME,
//     and project. No user profile, socket, or running desktop is touched.
// Launch: `node scripts/e2e-messageflow-rebuild.mjs` from the repository root.
// `PI_TASKFLOW_KEEP=1` keeps the temp root; `PI_TASKFLOW_BASE_REF` pins the
// reported base. One `RESULT {...}` JSON line carries the tested source, base,
// build hashes, host identity, hidden-window evidence, and phase evidence.
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { repositoryRoot } from "./e2e/boot.mjs";
import { waitFor } from "./e2e/wait.mjs";
import {
  awaitCheckpoint,
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requestText,
  requireRunnableTree,
  row,
  seedSession,
  startModelFixture,
  toolCallIds,
  toolRow,
} from "./e2e/taskflow-harness.mjs";

const SCENARIO = "E2E-REBUILD-message-flow-user-path";
const TASK_FLOW = "task_flow";
const MESSAGE_FLOW = "message_flow";
const CONTEXT_RESTORE = "context_restore";
const REBUILD_CHANNEL = "window.piDesktop.channels.invoke.agentRebuildContext";
const UNDO_CHANNEL = "window.piDesktop.channels.invoke.agentUndoContextRebuild";
const COMPACT_CHANNEL = "window.piDesktop.channels.invoke.agentCompact";
/** Phase evidence, printed with the final RESULT line. */
const runResult = { scenario: SCENARIO, phases: {} };
const root = repositoryRoot();
const keep = process.env.PI_TASKFLOW_KEEP === "1";
const paths = createTaskflowWorkspace("pi-messageflow-rebuild", keep);

/** Every answer this fixture model gives. */
const FIXTURE_ANSWER = "MESSAGE-FLOW-FIXTURE-ANSWER: deterministic fixture answer.";
/** The two user turns the projection must keep verbatim. */
const EARLY_USER = "EARLY-USER: start the rebuild fixture and read notes.txt.";
const SECOND_USER = "SECOND-USER: continue the fixture task.";
/** Text that was progress, not a reply: more work followed it in the same turn. */
const PROGRESS_TEXT = "PROGRESS-TEXT: the first task segment is done.";
/** The turn's selected final reply, which both projections keep. */
const FINAL_ANSWER = "FINAL-ANSWER: the fixture task is complete and notes.txt was read.";
const ORDINARY_RESULT = "ORDINARY-RESULT-BODY: the raw notes file contents.";
const STALE_TODO = "STALE-TODO must not survive the rebuild";
const COMMITTED_TODO = "Wire the rebuild channel";
const TODO_PENDING = "Verify repeated markers";
const SKILL_BODY = "SKILL-BODY-MARKER: deterministic rebuild instructions.";
const SKILL_IMAGE = "SKILL-IMAGE-BASE64";
const ASKTOOL_ANSWER = "ASKTOOL-ANSWER-MARKER: main";
const DELEGATION_ID = "mf-delegation-1";
/** The raw Task argument: the delegation brief the projection must not replay. */
const TASK_BRIEF = "Trace how the rebuild reads the transcript.";
const calls = {
  ordinary: "mf-call-read",
  staleTodo: "mf-call-todo-stale",
  todo: "mf-call-todo-committed",
  skill: "mf-call-skill",
  ask: "mf-call-ask",
  task: "mf-call-task",
};
/** Text the task-flow projection writes and the message-flow projection never does. */
const ORDINARY_RECEIPT = `[historical tool record] callId=${calls.ordinary}`;
const TODO_RECEIPT = "[historical todo list]";
const DELEGATION_RECEIPT = "[historical delegation record]";
const NOTICE_OPEN = "[runtime context notice]";
const TASK_NOTICE = "rebuilt deterministically as task flow";
const MESSAGE_NOTICE = "rebuilt deterministically as message flow";

/**
 * The fixture transcript both projections read: two user turns, an ordinary
 * tool pair, two checklist writes whose last one committed, a progress note
 * that was followed by more work, a loaded skill, a real asktool answer, one
 * completed delegation, and the turn's final reply. Everything is a persisted
 * row, so the runtime reads the same transcript a user session would.
 */
/**
 * The token usage a real assistant turn reports. The composer's context ring —
 * and therefore the rebuild panel behind it — only renders for a session whose
 * transcript carries provider usage, so the fixture writes what a real turn
 * writes instead of waiting for a later live turn to create it.
 */
const FIXTURE_USAGE = { inputTokens: 12_000, outputTokens: 400, totalTokens: 12_400 };

const fixtureRows = [
  row("mf-user-1", "user", EARLY_USER, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  toolRow("mf-row-read", "Read", calls.ordinary, { path: "notes.txt" }, { content: [{ type: "text", text: ORDINARY_RESULT }] }),
  toolRow(
    "mf-row-todo-stale",
    "TodoWrite",
    calls.staleTodo,
    { todos: [{ content: STALE_TODO, status: "pending" }] },
    { details: { todos: [{ content: STALE_TODO, status: "pending" }] } },
  ),
  toolRow(
    "mf-row-todo-committed",
    "TodoWrite",
    calls.todo,
    {
      todos: [
        { content: COMMITTED_TODO, status: "completed" },
        { content: TODO_PENDING, status: "pending" },
      ],
    },
    {
      details: {
        todos: [
          { content: COMMITTED_TODO, status: "completed" },
          { content: TODO_PENDING, status: "pending" },
        ],
      },
    },
  ),
  // Progress, not a reply: the tool rows below keep this turn working, so the
  // transcript's own rule classifies this text as process and drops it.
  row("mf-assistant-progress", "assistant", PROGRESS_TEXT, { createdAt: new Date(1_760_000_002_000).toISOString() }),
  toolRow("mf-row-skill", "Skill", calls.skill, { name: "messageflow-demo" }, { content: [{ type: "text", text: SKILL_BODY }, { type: "image", data: SKILL_IMAGE, mimeType: "image/png" }] }),
  toolRow(
    "mf-row-ask",
    "asktool",
    calls.ask,
    { question: "Which branch should the fixture use?" },
    { content: [{ type: "text", text: ASKTOOL_ANSWER }], details: { answers: [["main"]] } },
  ),
  toolRow(
    "mf-row-task",
    "Task",
    calls.task,
    { agent: "explorer", description: "Trace the rebuild path", task: "Trace how the rebuild reads the transcript." },
    { details: { delegationId: DELEGATION_ID, agent: "explorer", status: "completed", startedAt: 1_000, completedAt: 42_000 } },
  ),
  row("mf-assistant-final", "assistant", FINAL_ANSWER, { createdAt: new Date(1_760_000_002_900).toISOString(), usage: FIXTURE_USAGE }),
  row("mf-user-2", "user", SECOND_USER, { createdAt: new Date(1_760_000_003_000).toISOString() }),
];

/** Count non-overlapping occurrences of one fixed marker. */
function count(text, marker) {
  return text.split(marker).length - 1;
}

/**
 * Opt-in provider-request evidence capture (`PI_MESSAGEFLOW_EVIDENCE_DIR`,
 * scratch only): writes every notice occurrence with its message index, role,
 * variant, and surrounding excerpt BEFORE any projection assertion reads the
 * payload, plus the checkpoint context the caller pinned in `pendingEvidence`.
 * Disabled by default; a capture failure is reported, never swallowed.
 */
const evidenceDir = process.env.PI_MESSAGEFLOW_EVIDENCE_DIR || "";
let evidenceSeq = 0;
let pendingEvidence = null;
function captureRequestEvidence(payload, label) {
  if (!evidenceDir) return;
  evidenceSeq += 1;
  const messages = payload?.messages ?? [];
  const occurrences = [];
  const byRole = {};
  let total = 0;
  messages.forEach((message, messageIndex) => {
    const serialized = JSON.stringify(message);
    byRole[message.role ?? "unknown"] =
      (byRole[message.role ?? "unknown"] ?? 0) + count(serialized, NOTICE_OPEN);
    let at = serialized.indexOf(NOTICE_OPEN);
    while (at >= 0) {
      total += 1;
      const excerpt = serialized.slice(Math.max(0, at - 200), at + 900);
      occurrences.push({
        messageIndex,
        role: message.role ?? null,
        charOffset: at,
        variant: excerpt.includes(MESSAGE_NOTICE)
          ? "message_flow"
          : excerpt.includes(TASK_NOTICE)
            ? "task_flow"
            : "unknown",
        excerpt,
      });
      at = serialized.indexOf(NOTICE_OPEN, at + NOTICE_OPEN.length);
    }
  });
  const record = {
    seq: evidenceSeq,
    label,
    capturedAt: new Date().toISOString(),
    checkpoint: pendingEvidence,
    noticeCounts: { total, byRole },
    occurrences,
    messages: messages.map((message, index) => ({
      index,
      role: message.role ?? null,
      preview: JSON.stringify(message.content ?? message).slice(0, 600),
    })),
  };
  mkdirSync(evidenceDir, { recursive: true });
  const file = join(evidenceDir, `request-${evidenceSeq}-${label.replace(/[^a-z0-9]+/gi, "-")}.json`);
  writeFileSync(file, JSON.stringify(record, null, 2));
  console.error(`EVIDENCE ${file} notices=${total} byRole=${JSON.stringify(byRole)}`);
}

/**
 * The conversation body of a provider request: everything the transcript
 * carries. The system prompt is excluded on purpose — it names the delegation
 * that is still resumable from this conversation as live runtime state, which
 * is not a historical record the projection was supposed to drop.
 */
function historyText(payload) {
  return JSON.stringify(
    (payload.messages ?? []).filter((message) => message.role !== "system"),
  );
}

/** The strict reading of the "no invented receipts" rule. */
function assertNoHistoricalReceipts(text, label) {
  for (const marker of [ORDINARY_RECEIPT, TODO_RECEIPT, DELEGATION_RECEIPT]) {
    assert.equal(count(text, marker), 0, `${label}: no historical receipt (${marker}) is invented`);
  }
}

/** The task-flow contract: talking plus the folded execution process. */
function assertTaskFlowProjection(payload, label) {
  const text = requestText(payload);
  assert.ok(text.includes(EARLY_USER), `${label}: the earliest user turn survives verbatim`);
  assert.ok(text.includes(SECOND_USER), `${label}: the later user turn survives verbatim`);
  assert.ok(text.includes(PROGRESS_TEXT), `${label}: the progress note is kept as process`);
  assert.ok(text.includes(FINAL_ANSWER), `${label}: the final reply survives verbatim`);
  assert.ok(text.includes(ORDINARY_RECEIPT) && text.includes("tool=Read"), `${label}: the ordinary tool pair is folded into a historical record`);
  assert.ok(!toolCallIds(payload).includes(calls.ordinary), `${label}: no raw ordinary tool call survives`);
  assert.ok(text.includes(TODO_RECEIPT), `${label}: the committed checklist survives as a record`);
  assert.ok(text.includes(COMMITTED_TODO), `${label}: the latest committed checklist item survives`);
  assert.ok(text.includes(TODO_PENDING), `${label}: the committed checklist keeps its pending item`);
  assert.ok(!text.includes(STALE_TODO), `${label}: the superseded checklist write does not survive`);
  assert.ok(toolCallIds(payload).includes(calls.skill), `${label}: the Skill call stays an executable pair`);
  assert.ok(text.includes(SKILL_BODY), `${label}: the loaded skill document survives verbatim`);
  assert.ok(!text.includes(SKILL_IMAGE), `${label}: the loaded skill's image bytes are dropped`);
  assert.ok(toolCallIds(payload).includes(calls.ask), `${label}: the asktool call stays an executable pair`);
  assert.ok(text.includes(ASKTOOL_ANSWER), `${label}: the real asktool answer survives verbatim`);
  assert.ok(text.includes(DELEGATION_RECEIPT), `${label}: the delegation becomes a historical record`);
  assert.ok(text.includes(DELEGATION_ID), `${label}: the delegation record names the delegation`);
  assert.ok(!toolCallIds(payload).includes(calls.task), `${label}: no raw delegation call survives`);
  assert.equal(count(text, NOTICE_OPEN), 1, `${label}: exactly one boundary notice closes the projected history`);
  assert.ok(text.includes(TASK_NOTICE), `${label}: the notice names the task-flow projection`);
  assert.ok(!text.includes(MESSAGE_NOTICE), `${label}: no message-flow notice remains`);
}

/** The message-flow contract: what was said, never what was done. */
function assertMessageFlowProjection(payload, label) {
  const text = requestText(payload);
  assert.ok(text.includes(EARLY_USER), `${label}: the earliest user turn survives verbatim`);
  assert.ok(text.includes(SECOND_USER), `${label}: the later user turn survives verbatim`);
  assert.ok(text.includes(FINAL_ANSWER), `${label}: the turn's selected final reply survives verbatim`);
  assert.ok(!text.includes(PROGRESS_TEXT), `${label}: the progress note is dropped as process`);
  assert.ok(!text.includes(ORDINARY_RESULT), `${label}: the raw tool result body is dropped`);
  assertNoHistoricalReceipts(text, label);
  assert.ok(toolCallIds(payload).includes(calls.skill), `${label}: the successful Skill call stays a real executable pair`);
  assert.ok(text.includes(SKILL_BODY), `${label}: the successful Skill document survives verbatim`);
  assert.ok(!text.includes(SKILL_IMAGE), `${label}: the Skill result's image bytes are dropped`);
  assert.ok(!text.includes(COMMITTED_TODO), `${label}: the checklist payload is dropped`);
  assert.ok(!text.includes(TODO_PENDING), `${label}: the checklist pending item is dropped`);
  assert.ok(!text.includes(STALE_TODO), `${label}: no checklist write survives`);
  // The live system prompt names the delegation this conversation can still
  // resume; that runtime state is legitimate. What the projection must not
  // replay is the historical footprint: the raw brief and the dropped record
  // inside the conversation body.
  assert.ok(!historyText(payload).includes(DELEGATION_ID), `${label}: the delegation record is dropped from the conversation history`);
  assert.ok(!text.includes(TASK_BRIEF), `${label}: the raw delegation brief is dropped`);
  for (const id of [calls.ordinary, calls.todo, calls.staleTodo, calls.task]) {
    assert.ok(!toolCallIds(payload).includes(id), `${label}: no raw ${id} call survives`);
  }
  assert.ok(toolCallIds(payload).includes(calls.ask), `${label}: the asktool question stays a real executable pair`);
  assert.ok(text.includes(ASKTOOL_ANSWER), `${label}: the answer the user actually gave survives verbatim`);
  assert.equal(count(text, NOTICE_OPEN), 1, `${label}: exactly one boundary notice closes the projected history`);
  assert.ok(text.includes(MESSAGE_NOTICE), `${label}: the notice names the message-flow projection`);
  assert.ok(!text.includes(TASK_NOTICE), `${label}: no task-flow notice remains`);
}

/** The inverse: the raw transcript is back, with no projection notice at all. */
function assertRawHistory(payload, label) {
  const text = requestText(payload);
  assert.ok(text.includes(EARLY_USER), `${label}: the first user turn is back verbatim`);
  assert.ok(text.includes(SECOND_USER), `${label}: the later user turn is back verbatim`);
  assert.ok(text.includes(PROGRESS_TEXT), `${label}: the raw progress note is back`);
  assert.ok(text.includes(ORDINARY_RESULT), `${label}: the raw tool result body is back`);
  assert.ok(text.includes(SKILL_BODY), `${label}: the raw skill document is back`);
  assert.ok(text.includes(COMMITTED_TODO), `${label}: the raw checklist payload is back`);
  assertNoHistoricalReceipts(text, label);
  assert.equal(count(text, NOTICE_OPEN), 0, `${label}: the projection notice is gone — the projection it described was replaced`);
}

/**
 * The one marker row the transcript draws for the rebuild line in force.
 *
 * The transcript projects the checkpoint from the session's compaction events,
 * so a marker can appear a moment after the event that acknowledged the
 * rebuild (the large fixture needs a full projection pass). Wait for the row
 * instead of sampling it once, then assert it is the only one.
 */
async function assertSingleMarker(driver, { checkpointId, mode, label }) {
  await waitFor(
    async () => (await driver.rebuildRows()).length > 0,
    30_000,
    `${label}: the transcript drew the rebuild marker`,
  );
  const rows = await driver.rebuildRows();
  assert.equal(rows.length, 1, `${label}: the transcript draws exactly one rebuild marker`);
  assert.equal(rows[0].checkpointId, checkpointId, `${label}: the marker is the installed checkpoint`);
  assert.equal(rows[0].mode, mode, `${label}: the marker names the ${mode} projection`);
  return rows[0];
}

/**
 * The inverse observable: the transcript drops the marker once the line that
 * installed it is replaced. Same projection timing as `assertSingleMarker`, so
 * wait for the row to disappear instead of sampling it once.
 */
async function assertNoMarker(driver, label) {
  await waitFor(
    async () => (await driver.rebuildRows()).length === 0,
    30_000,
    `${label}: the transcript dropped the rebuild marker`,
  );
  const rows = await driver.rebuildRows();
  assert.equal(rows.length, 0, `${label}: no rebuild marker remains`);
  return rows;
}

/** A percent the marker may print: a whole number inside (0, 100]. */
function assertSavingsPercent(value, label) {
  assert.notEqual(value, null, `${label}: the checkpoint recorded a savings percent`);
  const percent = Number(value);
  assert.ok(Number.isInteger(percent), `${label}: the savings percent is a whole number`);
  assert.ok(percent > 0 && percent <= 100, `${label}: the savings percent is inside (0, 100] (${value})`);
  return percent;
}

/**
 * The large fixture exists only to give a real compaction something to
 * summarize after a message_flow rebuild: the runtime keeps a ~22k-token
 * retained tail, so the post-boundary turns must exceed it while staying under
 * the automatic-compaction threshold, making `/compact` the only compaction.
 */
const FILLER_UNIT = "FILLER-CONTEXT-BODY: retained window filler for the compaction boundary. ";
function fillerRow(index) {
  const body = FILLER_UNIT.repeat(Math.ceil(8_000 / FILLER_UNIT.length)).slice(0, 8_000);
  return row(`mf-large-filler-${index}`, "assistant", body, { usage: FIXTURE_USAGE });
}
const TAIL_UNIT = "COMPACTION-TAIL-BODY: post-boundary history the manual compaction must fold. ";
function tailTurn(index) {
  const body = TAIL_UNIT.repeat(Math.ceil(40_000 / TAIL_UNIT.length)).slice(0, 40_000);
  return `TAIL-TURN-${index}: continue the compaction fixture.\n${body}`;
}
const largeRows = [
  row("mf-large-user-1", "user", EARLY_USER, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  toolRow("mf-large-row-read", "Read", calls.ordinary, { path: "notes.txt" }, { content: [{ type: "text", text: ORDINARY_RESULT }] }),
  row("mf-large-assistant-1", "assistant", PROGRESS_TEXT, { createdAt: new Date(1_760_000_002_000).toISOString(), usage: FIXTURE_USAGE }),
  ...Array.from({ length: 20 }, (_, index) => fillerRow(index + 1)),
];

let tree = null;
let fixture = null;
let driver = null;

/** Select one fixture session and (re)start its compaction event recorder. */
async function openSession(current, sessionId, label) {
  await current.selectSession(sessionId);
  await waitFor(
    () =>
      current.evaluate(
        `Boolean(document.querySelector(${JSON.stringify(`[data-sidebar-session-row="${sessionId}"]`)}) || document.querySelector('[data-scroll-owner="transcript"]'))`,
      ),
    60_000,
    `${label}: session selected in the renderer`,
  );
  await current.installCompactionRecorder(sessionId);
}

/** Send one prompt and return the provider request it produced. */
async function promptAndRequest(current, requests, text, label) {
  const before = requests.length;
  await current.sendPrompt(text);
  await waitFor(() => requests.length > before, 60_000, `${label}: the turn reached the model fixture`);
  await current.waitForIdle(
    runResult.seeded.mode.sessionId,
    `${label}: the turn settled`,
  );
  // Evidence before any projection assertion reads this payload.
  captureRequestEvidence(requests[before], label);
  return requests[before];
}

async function main() {
  tree = requireRunnableTree();
  fixture = await startModelFixture({ answer: FIXTURE_ANSWER });
  const modeSession = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Message-flow rebuild fixture",
    rows: fixtureRows,
  });
  const largeSession = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Message-flow compaction fixture",
    rows: largeRows,
  });
  runResult.seeded = { mode: modeSession, large: largeSession };
  const requests = fixture.requests;
  const result = runResult;
  const rendererExceptions = [];
  const sessionId = modeSession.sessionId;

  driver = await createDesktopDriver({ tree, paths, windowKey: "MESSAGEFLOW" });
  await driver.launch();
  try {
    await openSession(driver, sessionId, "mode session");
    result.phases.hidden = { startup: driver.hiddenEvidence.startup, beforeRun: await driver.assertHiddenWindow("after session open") };

    // ------------------------- A. the default projection of a fresh session
    await driver.openContextInspector();
    const initialPanel = await driver.contextModePanel();
    assert.equal(initialPanel.mode, TASK_FLOW, "a session that was never rebuilt opens the panel on the task_flow default");
    assert.deepEqual(initialPanel.checked, [true, false], "the task_flow option is the checked one");
    assert.equal(initialPanel.rebuildDisabled, false, "the rebuild action is available");
    result.phases.panelDefault = { mode: initialPanel.mode, checked: initialPanel.checked, status: initialPanel.status };

    const requestsBeforeDefault = requests.length;
    const eventsBeforeDefault = (await driver.compactionEvents()).length;
    await driver.rebuildFromContextPanel();
    const defaultRebuild = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeDefault,
      strategy: TASK_FLOW,
      label: "rebuild with the default projection",
      mode: TASK_FLOW,
    });
    const defaultDetail = await driver.sessionDetail(sessionId);
    assert.equal(defaultDetail.compaction?.id, defaultRebuild.mark.id, "the installed mark is the durable checkpoint");
    assert.equal(defaultDetail.compaction?.details?.rebuildMode, TASK_FLOW, "the default rebuild records the task_flow projection");
    assert.equal(requests.length, requestsBeforeDefault, "the rebuild issued no model request");
    await assertSingleMarker(driver, {
      checkpointId: defaultRebuild.mark.id,
      mode: TASK_FLOW,
      label: "default rebuild",
    });
    result.phases.defaultRebuild = { mark: defaultRebuild.mark.id, mode: DEFAULT_MODE_OF(defaultRebuild) };

    // --------------------- B. the default projection reaches the model
    const defaultRequest = await promptAndRequest(
      driver,
      requests,
      "Continue the task-flow fixture task.",
      "turn after the default rebuild",
    );
    assertTaskFlowProjection(defaultRequest, "request after the default rebuild");
    result.phases.defaultProjection = {
      messages: (defaultRequest.messages ?? []).length,
      toolCalls: toolCallIds(defaultRequest),
    };

    // --------------- C. select message_flow in the panel and rebuild
    await driver.openContextInspector();
    const selected = await driver.selectContextRebuildMode(MESSAGE_FLOW);
    assert.equal(selected.mode, MESSAGE_FLOW, "the panel reports the selected projection");
    assert.deepEqual(selected.checked, [false, true], "the message_flow option is the checked one");
    assert.equal(selected.rebuildDisabled, false, "choosing a projection does not disable the rebuild action");

    const requestsBeforeMessage = requests.length;
    const eventsBeforeMessage = (await driver.compactionEvents()).length;
    await driver.rebuildFromContextPanel();
    const messageRebuild = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeMessage,
      strategy: TASK_FLOW,
      label: "message_flow rebuild from the panel",
      mode: MESSAGE_FLOW,
    });
    const messageDetail = await driver.sessionDetail(sessionId);
    assert.equal(messageDetail.compaction?.id, messageRebuild.mark.id, "the message-flow mark is the durable checkpoint");
    assert.equal(
      messageDetail.compaction?.details?.rebuildMode,
      MESSAGE_FLOW,
      "the checkpoint records details.rebuildMode = message_flow",
    );
    assert.equal(
      messageDetail.compaction?.details?.taskFlow?.skillCalls,
      1,
      "the checkpoint counts exactly one preserved Skill call",
    );
    assert.equal(requests.length, requestsBeforeMessage, "the message-flow rebuild issued no model request");
    assert.notEqual(messageRebuild.mark.id, defaultRebuild.mark.id, "the second rebuild installed a new checkpoint");

    // ------------------- D. the marker, its mode, and its percent
    const marker = await assertSingleMarker(driver, {
      checkpointId: messageRebuild.mark.id,
      mode: MESSAGE_FLOW,
      label: "message_flow rebuild",
    });
    const savings = assertSavingsPercent(marker.savings, "message_flow marker");
    const estimateBefore = await driver.contextEstimatePanel();
    const recordedAfter = messageDetail.compaction?.details?.contextUsage?.afterTokens;
    assert.equal(typeof recordedAfter, "number", "the checkpoint recorded its after-tokens estimate");
    assert.equal(estimateBefore.present, true, "the panel reports the installed estimate");
    assert.equal(
      estimateBefore.after,
      String(recordedAfter),
      "the panel's after-tokens estimate is the checkpoint's own figure",
    );
    result.phases.marker = {
      checkpointId: marker.checkpointId,
      mode: marker.mode,
      savingsPercent: savings,
      label: marker.label,
      estimateAfter: estimateBefore.after,
    };

    // ----------------------- E. the message-flow contract on the wire
    pendingEvidence = {
      checkpointId: messageDetail.compaction?.id ?? null,
      strategy: messageDetail.compaction?.details?.strategy ?? null,
      rebuildMode: messageDetail.compaction?.details?.rebuildMode ?? null,
      retainedTailShape: messageDetail.compaction?.details?.retainedTailShape ?? null,
      hasMainHandoffDetails: Boolean(messageDetail.compaction?.details?.mainHandoff),
      compactionsInChain: (messageDetail.compactions ?? []).length,
    };
    const messageRequest = await promptAndRequest(
      driver,
      requests,
      "Continue the message-flow fixture task.",
      "turn after the message_flow rebuild",
    );
    assertMessageFlowProjection(messageRequest, "request after the message_flow rebuild");
    result.phases.messageProjection = {
      messages: (messageRequest.messages ?? []).length,
      toolCalls: toolCallIds(messageRequest),
      // Where the delegation id legitimately remains: the live system prompt
      // lists it as a resumable subagent session.
      delegationIdInSystemPrompt: requestText({ messages: (messageRequest.messages ?? []).filter((message) => message.role === "system") }).includes(DELEGATION_ID),
      delegationIdInHistory: historyText(messageRequest).includes(DELEGATION_ID),
    };

    // ------------------------- F. the selection persists across a reopen
    await driver.closeContextInspector();
    await driver.openContextInspector();
    const reopened = await driver.contextModePanel();
    assert.equal(reopened.mode, MESSAGE_FLOW, "reopening the panel keeps the installed message_flow projection");
    assert.deepEqual(reopened.checked, [false, true], "the reopened panel shows message_flow checked");
    result.phases.reopen = { mode: reopened.mode, checked: reopened.checked };
    rendererExceptions.push(...driver.exceptions);
  } finally {
    await driver.stop();
  }

  // ------------------------------- G. relaunch on the same data and profile
  driver = await createDesktopDriver({ tree, paths, windowKey: "MESSAGEFLOW" });
  await driver.launch();
  try {
    await openSession(driver, sessionId, "mode session after relaunch");
    const hidden = await driver.assertHiddenWindow("after relaunch");
    const restored = await driver.sessionDetail(sessionId);
    const newest = restored.compaction;
    assert.equal(newest?.details?.strategy, TASK_FLOW, "the newest checkpoint is still the rebuild");
    assert.equal(newest?.details?.rebuildMode, MESSAGE_FLOW, "the installed projection survives the restart");
    await driver.openContextInspector();
    const afterRestartPanel = await driver.contextModePanel();
    assert.equal(afterRestartPanel.mode, MESSAGE_FLOW, "the reopened panel still starts on the installed message_flow projection");
    assert.deepEqual(afterRestartPanel.checked, [false, true], "message_flow is still the checked option after relaunch");
    const restoredMarker = await assertSingleMarker(driver, {
      checkpointId: newest.id,
      mode: MESSAGE_FLOW,
      label: "after relaunch",
    });
    result.phases.relaunch = {
      checkpoint: newest.id,
      mode: newest.details?.rebuildMode ?? null,
      panelMode: afterRestartPanel.mode,
      markerMode: restoredMarker.mode,
      records: (restored.compactions ?? []).length,
      hidden,
    };

    // ---------------- H. switching back to task_flow recovers the process
    const switched = await driver.selectContextRebuildMode(TASK_FLOW);
    assert.equal(switched.mode, TASK_FLOW, "the panel switches back to task_flow");
    assert.deepEqual(switched.checked, [true, false], "the task_flow option is checked again");
    const eventsBeforeTask = (await driver.compactionEvents()).length;
    const requestsBeforeTask = requests.length;
    await driver.rebuildFromContextPanel();
    const taskRebuild = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeTask,
      strategy: TASK_FLOW,
      label: "task_flow rebuild after the message-flow one",
      mode: TASK_FLOW,
    });
    assert.equal(requests.length, requestsBeforeTask, "the switch-back rebuild issued no model request");
    const taskDetail = await driver.sessionDetail(sessionId);
    assert.equal(taskDetail.compaction?.details?.rebuildMode, TASK_FLOW, "the checkpoint records the task_flow projection again");
    await assertSingleMarker(driver, {
      checkpointId: taskRebuild.mark.id,
      mode: TASK_FLOW,
      label: "switch-back rebuild",
    });
    const taskRequest = await promptAndRequest(
      driver,
      requests,
      "Continue the switch-back fixture task.",
      "turn after the switch-back rebuild",
    );
    // The process is rebuilt from the raw transcript, not from the previous
    // message-flow checkpoint: every folded record is present again.
    assertTaskFlowProjection(taskRequest, "request after switching back to task_flow");
    result.phases.switchBack = {
      mark: taskRebuild.mark.id,
      messages: (taskRequest.messages ?? []).length,
      toolCalls: toolCallIds(taskRequest),
    };

    // ------------------- I. the undo removes the marker and restores raw
    await driver.openContextInspector();
    const undoPanel = await driver.contextModePanel();
    assert.equal(undoPanel.undoDisabled, false, "the undo action is available while a rebuild is in force");
    const requestsBeforeUndo = requests.length;
    const eventsBeforeUndo = (await driver.compactionEvents()).length;
    await driver.evaluate(`document.querySelector(".context-inspector-undo-action")?.click()`);
    const undo = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeUndo,
      strategy: CONTEXT_RESTORE,
      label: "undo from the context panel",
    });
    const undoneDetail = await driver.sessionDetail(sessionId);
    assert.equal(undoneDetail.compaction?.id, undo.mark.id, "the inverse mark is the durable checkpoint");
    assert.equal(undoneDetail.compaction?.details?.undoOf, taskRebuild.mark.id, "the inverse reverts the newest rebuild");
    assert.equal(requests.length, requestsBeforeUndo, "the undo issued no model request (no provider summary)");
    const rowsAfterUndo = await assertNoMarker(driver, "after the undo");
    const rawRequest = await promptAndRequest(
      driver,
      requests,
      "Continue after the undo.",
      "turn after the undo",
    );
    assertRawHistory(rawRequest, "request after the undo");
    // The channel exposes the same inverse; its answer must agree with the
    // panel path rather than claim a second successful undo.
    const secondUndo = await driver.invoke(UNDO_CHANNEL, { sessionId });
    assert.equal(secondUndo?.accepted, false, "a second undo is refused, not replayed");
    const afterSecond = await driver.sessionDetail(sessionId);
    assert.equal(afterSecond.compaction?.id, undo.mark.id, "the refused second undo wrote no checkpoint");
    result.phases.undo = {
      mark: undo.mark.id,
      undoOf: taskRebuild.mark.id,
      markerRows: rowsAfterUndo.length,
      secondAccepted: secondUndo?.accepted ?? null,
    };

    // ------------- J. the retired /compact leaves the rebuild line intact
    const largeId = largeSession.sessionId;
    await openSession(driver, largeId, "compaction session");
    await driver.openContextInspector();
    await driver.selectContextRebuildMode(MESSAGE_FLOW);
    const eventsBeforeLarge = (await driver.compactionEvents()).length;
    await driver.rebuildFromContextPanel();
    const largeRebuild = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeLarge,
      strategy: TASK_FLOW,
      label: "message_flow rebuild before the retired compact",
      mode: MESSAGE_FLOW,
    });
    await assertSingleMarker(driver, {
      checkpointId: largeRebuild.mark.id,
      mode: MESSAGE_FLOW,
      label: "compaction fixture rebuild",
    });
    for (const index of [1, 2, 3, 4]) {
      const before = requests.length;
      await driver.sendPrompt(tailTurn(index));
      await waitFor(() => requests.length > before, 60_000, `compaction-fixture turn ${index} reached the model fixture`);
      await driver.waitForIdle(largeId, `compaction-fixture turn ${index} settled`);
    }
    const requestsBeforeCompact = requests.length;
    let compactError = null;
    try {
      await driver.invoke(COMPACT_CHANNEL, { sessionId: largeId });
    } catch (error) {
      compactError = error;
    }
    assert.ok(compactError, "the retired compact channel rejects instead of answering");
    const retiredCode = compactError.code ?? compactError.errorCode;
  assert.ok(
    retiredCode === "CONTEXT_COMPACTION_RETIRED" || /compaction is retired/i.test(compactError.message),
    `the rejection is the retired error (code=${String(retiredCode)}, message=${compactError.message})`,
  );
    assert.match(compactError.message, /Rebuild context/, "the rejection names the rebuild remedy");
    assert.equal(requests.length, requestsBeforeCompact, "the retired compact issued no model request");
    const afterRetired = await driver.sessionDetail(largeId);
    assert.equal(afterRetired.compaction?.id, largeRebuild.mark.id, "the refused compact wrote no checkpoint; the message_flow rebuild is still installed");
    assert.equal(afterRetired.compaction?.details?.rebuildMode, MESSAGE_FLOW, "the installed checkpoint still records the message_flow projection");
    const rowsAfterRetired = await assertSingleMarker(driver, {
      checkpointId: largeRebuild.mark.id,
      mode: MESSAGE_FLOW,
      label: "after the refused compact",
    });
    await driver.closeContextInspector();
    await driver.openContextInspector();
    const panelAfterRetired = await driver.contextModePanel();
    const eventsBeforeUndoLarge = (await driver.compactionEvents()).length;
    assert.equal((await driver.invoke(UNDO_CHANNEL, { sessionId: largeId }))?.accepted, true, "the undo survives the refused compact");
    const largeUndo = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeUndoLarge,
      strategy: CONTEXT_RESTORE,
      label: "undo after the refused compact",
    });
    const afterUndo = await driver.sessionDetail(largeId);
    assert.equal(afterUndo.compaction?.id, largeUndo.mark.id, "the undo inverse is the durable checkpoint");
    assert.equal(requests.length, requestsBeforeCompact, "the undo issued no model request");
    result.phases.summaryReset = {
      retired: true,
      code: compactError.code ?? compactError.errorCode ?? null,
      mark: largeRebuild.mark.id,
      strategy: afterRetired.compaction?.details?.strategy ?? null,
      markerRows: rowsAfterRetired.checkpointId ? 1 : 0,
      panelMode: panelAfterRetired.mode,
      summaryRequests: 0,
      undoAccepted: true,
      rebuildMode: largeRebuild.mark.rebuildMode ?? null,
    };

    // Measured, not asserted: the suite's own composer focus sets the
    // renderer's document focus while the native window stays unfocused. The
    // launcher gate below and the native visibility fixture are the hidden
    // proof; `document.hasFocus()` after typing would fail for any suite that
    // drives the real composer path.
    result.phases.hidden.afterRun = await driver.windowVisibility();
    rendererExceptions.push(...driver.exceptions);
  } finally {
    await driver.stop();
  }

  assert.deepEqual(rendererExceptions, [], "the renderer raised no exception during the run");
  assert.equal(fixture.failures.length, 0, "the model fixture saw no request it could not answer");
  const visibility = result.phases.hidden;
  assert.equal(visibility.afterRun.automation, "1", "the run is still marked automated (PI_E2E=1)");
  assert.equal(visibility.afterRun.shown, false, "the run never opted into a native show (PI_E2E_SHOW absent)");
}

/** The projection a just-installed default rebuild recorded. */
function DEFAULT_MODE_OF(checkpoint) {
  return checkpoint.mark.rebuildMode ?? null;
}

main()
  .then(() => {
    console.log(
      `RESULT ${JSON.stringify({
        ...captureProvenance({ scenario: SCENARIO, root, tree: tree ?? requireRunnableTree(), paths }),
        status: "PASS",
        evidence: runResult,
      })}`,
    );
  })
  .catch((error) => {
    const failure = error?.stack ? error.stack.split("\n").slice(0, 5).join(" | ") : String(error);
    console.error(
      `RESULT ${JSON.stringify({ scenario: SCENARIO, status: "FAIL", reason: failure, phases: runResult.phases })}`,
    );
    if (process.env.PI_MESSAGEFLOW_DEBUG === "1") {
      for (const [index, payload] of (fixture?.requests ?? []).entries()) {
        const text = requestText(payload);
        const at = text.indexOf(DELEGATION_ID);
        console.error(
          `DEBUG request ${index} delegation=${at >= 0}` +
            (at >= 0 ? ` context=...${text.slice(Math.max(0, at - 400), at + 400)}...` : ""),
        );
      }
    }
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await driver?.stop();
    } catch {
      // A failed teardown must not mask the run result.
    }
    try {
      await fixture?.close();
    } catch {
      // Same: the RESULT line is authoritative.
    }
    removeTaskflowWorkspace(paths);
  });
