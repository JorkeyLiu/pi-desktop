#!/usr/bin/env node
// E2E-REBUILD-message-flow-user-path: the real Desktop build, preload IPC, Host
// SQLite and agent sidecar, with one loopback OpenAI-compatible SSE fixture as
// the only model boundary. No real provider, paid account, user desktop
// instance, user profile, or network endpoint is touched.
//
// What this proves — the single manual hybrid projection on the same rebuild
// the task-flow scenario already covers (`scripts/e2e-taskflow-rebuild.mjs`).
// The legacy file/scenario names are kept stable for crosslinks; this runner
// now validates hybrid everywhere, and every manual call omits `mode`:
//
//   1. A session that has never been rebuilt opens the context panel with NO
//      mode chooser (no segment control at all), and its rebuild action
//      installs the one hybrid projection explicitly recorded in the mark and
//      durable details: message flow through the latest positively finalized
//      assistant answer inclusive, task flow strictly after it, behind the
//      one hybrid boundary notice.
//   2. The next provider request carries both slices scoped at the notice:
//      head — every original user turn verbatim, the finalized reply, a
//      successful `Skill` call and the real `asktool` pair, with progress,
//      the pre-cut ordinary tool body/receipt and the skill result's image
//      bytes dropped; tail — the post-cut ordinary/delegation/checklist rows
//      as historical receipts (latest committed checklist only). No receipt
//      is synthesized for pre-cut work, and no pair tears across the cut.
//   3. A second panel rebuild installs a NEW hybrid checkpoint; because the
//      intervening live turn's answer was positively finalized (promoted by
//      the runtime), the cut advances to it and the earlier tail is now
//      message-flow history: receipts and checklist payloads are gone.
//   4. The transcript draws exactly one rebuild marker for the line in force,
//      naming mode `hybrid` on the generic label with the checkpoint's own
//      recorded reduction percent (no legacy mode segment); the panel
//      reports the checkpoint's after-tokens estimate. The same recorded
//      percent is re-read from the durable checkpoint after relaunch.
//   5. Closing/reopening the panel — and quitting and relaunching on the same
//      data and profile — keeps showing no chooser; the installed checkpoint
//      still records hybrid.
//   6. Rebuilding again from the raw transcript (never from the previous
//      projection) re-derives the same hybrid line at the latest finalized
//      response.
//   7. Undoing the rebuild removes the marker entirely and the next request
//      carries the raw history again, with no projection notice at all.
//   8. `/compact` is retired (ADR 0355): after a hybrid rebuild it rejects
//      with CONTEXT_COMPACTION_RETIRED, issues no model request, writes no
//      checkpoint, and the marker plus undo survive intact.
//
//// Every assertion drives a hidden window. The harness builds the child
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
  MANUAL_HYBRID_REBUILD_MODE,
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
const ORDINARY_TAIL_RESULT = "ORDINARY-TAIL-RESULT-BODY: post-cut notes contents.";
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
  ordinary: "mf-call-read-head",
  ordinaryTail: "mf-call-read-tail",
  staleTodo: "mf-call-todo-stale",
  todo: "mf-call-todo-committed",
  skill: "mf-call-skill",
  ask: "mf-call-ask",
  task: "mf-call-task",
};
/** Text the task-flow projection writes and the message-flow projection never does. */
const ORDINARY_RECEIPT = `[historical tool record] callId=${calls.ordinary}`;
const TAIL_ORDINARY_RECEIPT = `[historical tool record] callId=${calls.ordinaryTail}`;
const TODO_RECEIPT = "[historical todo list]";
const DELEGATION_RECEIPT = "[historical delegation record]";
const NOTICE_OPEN = "[runtime context notice]";
const TASK_NOTICE = "rebuilt deterministically as task flow";
const MESSAGE_NOTICE = "rebuilt deterministically as message flow";
const HYBRID_NOTICE = "rebuilt deterministically as one hybrid rebuild";

/**
 * The fixture transcript the hybrid projection reads: two user turns; in the
 * message-flow head, progress (stamped `non_final`) and an ordinary tool pair
 * before a loaded skill, a real asktool answer, and the positively finalized
 * reply (stamped `final` — the cut lands there inclusive); in the unanswered
 * tail strictly after the cut, an ordinary tool pair, two checklist writes
 * whose last one committed, and one completed delegation. Everything is a
 * persisted row, so the runtime reads the same transcript a user session
 * would.
 */
/**
 * The token usage a real assistant turn reports. The composer's context ring —
 * and therefore the rebuild panel behind it — only renders for a session whose
 * transcript carries provider usage, so the fixture writes what a real turn
 * writes instead of waiting for a later live turn to create it.
 */
const FIXTURE_USAGE = { inputTokens: 12_000, outputTokens: 400, totalTokens: 12_400 };

/**
 * The empty assistant fragment that issued a tool call. A real transcript
 * persists that fragment as its own row ahead of the tool row, and restore
 * attaches the call to it; without it the call would merge into whichever
 * text assistant precedes it (progress before the cut, the finalized answer
 * after it) and corrupt both.
 */
function carrier(id) {
  return row(id, "assistant", "");
}

const fixtureRows = [
  row("mf-user-1", "user", EARLY_USER, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  // Progress, stamped non_final: never the cut, and dropped from the head.
  row("mf-assistant-progress", "assistant", PROGRESS_TEXT, { createdAt: new Date(1_760_000_001_500).toISOString(), responseFinality: "non_final" }),
  // Ordinary work BEFORE the cut: dropped whole by the head — no receipt.
  carrier("mf-assistant-read"),
  toolRow("mf-row-read", "Read", calls.ordinary, { path: "notes.txt" }, { content: [{ type: "text", text: ORDINARY_RESULT }] }),
  carrier("mf-assistant-skill"),
  toolRow("mf-row-skill", "Skill", calls.skill, { name: "messageflow-demo" }, { content: [{ type: "text", text: SKILL_BODY }, { type: "image", data: SKILL_IMAGE, mimeType: "image/png" }] }),
  carrier("mf-assistant-ask"),
  toolRow(
    "mf-row-ask",
    "asktool",
    calls.ask,
    { question: "Which branch should the fixture use?" },
    { content: [{ type: "text", text: ASKTOOL_ANSWER }], details: { answers: [["main"]] } },
  ),
  // The positively finalized answer (`responseFinality: "final"` ⇄ meta
  // `responseFinality` in host-core; read via `explicitFinality` in core):
  // the hybrid cut lands HERE inclusive.
  row("mf-assistant-final", "assistant", FINAL_ANSWER, { createdAt: new Date(1_760_000_002_900).toISOString(), usage: FIXTURE_USAGE, responseFinality: "final" }),
  // ---- unanswered tail strictly after the cut: task-flow receipts ----
  carrier("mf-assistant-read-tail"),
  toolRow("mf-row-read-tail", "Read", calls.ordinaryTail, { path: "tail-notes.txt" }, { content: [{ type: "text", text: ORDINARY_TAIL_RESULT }] }),
  carrier("mf-assistant-todo-stale"),
  toolRow(
    "mf-row-todo-stale",
    "TodoWrite",
    calls.staleTodo,
    { todos: [{ content: STALE_TODO, status: "pending" }] },
    { details: { todos: [{ content: STALE_TODO, status: "pending" }] } },
  ),
  carrier("mf-assistant-todo-committed"),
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
  carrier("mf-assistant-task"),
  toolRow(
    "mf-row-task",
    "Task",
    calls.task,
    { agent: "explorer", description: "Trace the rebuild path", task: "Trace how the rebuild reads the transcript." },
    { details: { delegationId: DELEGATION_ID, agent: "explorer", status: "completed", startedAt: 1_000, completedAt: 42_000 } },
  ),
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
        variant: excerpt.includes(HYBRID_NOTICE)
          ? "hybrid"
          : excerpt.includes(MESSAGE_NOTICE)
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

/**
 * Split one provider request at the one hybrid boundary notice. Returns the
 * flattened wire text before the notice (the projected prefix: message-flow
 * head, then the task-flow tail) and the whole text.
 */
function splitAtHybridNotice(payload, label) {
  const text = requestText(payload);
  const at = text.indexOf(HYBRID_NOTICE);
  assert.ok(at >= 0, `${label}: the request carries the hybrid boundary notice`);
  assert.equal(count(text, HYBRID_NOTICE), 1, `${label}: exactly one hybrid boundary notice`);
  assert.equal(count(text, NOTICE_OPEN), 1, `${label}: exactly one boundary notice closes the projected history`);
  assert.ok(!text.includes(TASK_NOTICE), `${label}: no legacy task-flow notice on a manual hybrid rebuild`);
  assert.ok(!text.includes(MESSAGE_NOTICE), `${label}: no legacy message-flow notice on a manual hybrid rebuild`);
  return { text, projected: text.slice(0, at) };
}

/** The message-flow head facts any hybrid request must carry (cut inclusive). */
function assertHybridHead(payload, label, { projected }) {
  assert.ok(projected.includes(EARLY_USER), `${label}: the earliest user turn survives verbatim in the head`);
  assert.ok(projected.includes(SECOND_USER), `${label}: the later user turn survives verbatim`);
  assert.ok(projected.includes(FINAL_ANSWER), `${label}: the positively finalized reply survives inclusive in the head`);
  assert.ok(!projected.includes(PROGRESS_TEXT), `${label}: the non_final progress note is dropped from the head`);
  assert.ok(!projected.includes(ORDINARY_RESULT), `${label}: the pre-cut raw tool result body is dropped from the head`);
  assert.ok(!projected.includes(ORDINARY_RECEIPT), `${label}: no receipt is synthesized for pre-cut work in the head`);
  assert.ok(toolCallIds(payload).includes(calls.skill), `${label}: the successful Skill call stays a real executable pair in the head`);
  assert.ok(projected.includes(SKILL_BODY), `${label}: the successful Skill document survives verbatim in the head`);
  assert.ok(!projected.includes(SKILL_IMAGE), `${label}: the Skill result's image bytes are dropped`);
  assert.ok(toolCallIds(payload).includes(calls.ask), `${label}: the asktool question stays a real executable pair in the head`);
  assert.ok(projected.includes(ASKTOOL_ANSWER), `${label}: the answer the user actually gave survives verbatim in the head`);
  assert.ok(!toolCallIds(payload).includes(calls.ordinary), `${label}: no raw pre-cut ordinary call survives`);
}

/**
 * The full hybrid contract with an unanswered tail after the cut: head facts
 * plus task-flow receipts scoped to the pre-notice projected prefix. Valid
 * only while the seeded finalized answer is still the latest final response
 * (the first rebuild, before any live turn finalizes a later answer).
 */
function assertHybridProjection(payload, label) {
  const split = splitAtHybridNotice(payload, label);
  const { projected } = split;
  assertHybridHead(payload, label, split);
  // Task-flow tail (strictly after the cut), scoped to the projected prefix:
  assert.ok(projected.includes(TAIL_ORDINARY_RECEIPT) && projected.includes("tool=Read"), `${label}: the tail ordinary tool pair is folded into a historical record`);
  assert.ok(!projected.includes(ORDINARY_TAIL_RESULT), `${label}: the tail receipt carries no raw tail result body`);
  assert.ok(!toolCallIds(payload).includes(calls.ordinaryTail), `${label}: no raw tail ordinary call survives`);
  assert.ok(projected.includes(TODO_RECEIPT), `${label}: the tail committed checklist survives as a record`);
  assert.ok(projected.includes(COMMITTED_TODO), `${label}: the latest tail committed checklist item survives`);
  assert.ok(projected.includes(TODO_PENDING), `${label}: the tail committed checklist keeps its pending item`);
  assert.ok(!projected.includes(STALE_TODO), `${label}: the superseded tail checklist write does not survive`);
  assert.ok(!toolCallIds(payload).includes(calls.todo) && !toolCallIds(payload).includes(calls.staleTodo), `${label}: no raw tail checklist call survives`);
  assert.ok(projected.includes(DELEGATION_RECEIPT), `${label}: the tail delegation becomes a historical record`);
  assert.ok(projected.includes(DELEGATION_ID), `${label}: the tail delegation record names the delegation`);
  assert.ok(!projected.includes(TASK_BRIEF), `${label}: the raw delegation brief is not carried by the tail receipt`);
  assert.ok(!toolCallIds(payload).includes(calls.task), `${label}: no raw tail delegation call survives`);
}

/**
 * The hybrid contract after the cut has advanced to a later live finalized
 * answer: the formerly-tail work is now message-flow history, so no receipt
 * or checklist payload survives anywhere in the projected prefix.
 */
function assertHybridAdvancedProjection(payload, label) {
  const split = splitAtHybridNotice(payload, label);
  const { projected } = split;
  assertHybridHead(payload, label, split);
  assert.ok(projected.includes(FIXTURE_ANSWER), `${label}: the latest finalized (live) answer is the inclusive cut`);
  assertNoHistoricalReceipts(projected, label);
  assert.ok(!projected.includes(ORDINARY_TAIL_RESULT), `${label}: the former tail tool body is dropped once the cut advances past it`);
  assert.ok(!projected.includes(COMMITTED_TODO), `${label}: the former tail checklist payload is dropped once the cut advances past it`);
  assert.ok(!projected.includes(TODO_PENDING), `${label}: the former tail checklist pending item is dropped`);
  assert.ok(!historyText(payload).includes(DELEGATION_ID), `${label}: the delegation record stays dropped from the conversation history`);
  assert.ok(!projected.includes(TASK_BRIEF), `${label}: the raw delegation brief stays dropped`);
}

/** The inverse: the raw transcript is back, with no projection notice at all. */
function assertRawHistory(payload, label) {
  const text = requestText(payload);
  assert.ok(text.includes(EARLY_USER), `${label}: the first user turn is back verbatim`);
  assert.ok(text.includes(SECOND_USER), `${label}: the later user turn is back verbatim`);
  assert.ok(text.includes(PROGRESS_TEXT), `${label}: the raw progress note is back`);
  assert.ok(text.includes(ORDINARY_RESULT), `${label}: the raw tool result body is back`);
  assert.ok(text.includes(ORDINARY_TAIL_RESULT), `${label}: the raw tail tool result body is back`);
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
  assert.equal(rows[0].mode, mode, `${label}: the marker names the ${mode} projection (hybrid rows carry no mode segment)`);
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

/**
 * Hybrid marker rows state the checkpoint's own recorded reduction on the
 * generic rebuild line: the visible label and `data-estimate-savings` carry
 * the same whole percent derived from `details.contextUsage`, and no legacy
 * mode segment is invented. This fixture records a real reduction, so a
 * missing figure is a failure here — never a tolerated plain label.
 */
function assertRecordedSavings(marker, usage, label) {
  assert.equal(usage?.version, 1, `${label}: the checkpoint recorded a v1 context estimate`);
  assert.equal(usage?.measurement, "estimate", `${label}: the recorded metric is an estimate`);
  assert.ok(
    typeof usage.beforeTokens === "number" && typeof usage.afterTokens === "number"
      && usage.beforeTokens > usage.afterTokens,
    `${label}: the fixture checkpoint recorded a real reduction (before=${usage?.beforeTokens}, after=${usage?.afterTokens})`,
  );
  const expected = Math.max(0, Math.min(100, Math.round((1 - usage.afterTokens / usage.beforeTokens) * 100)));
  assert.equal(marker.savings, String(expected), `${label}: the marker records the reduction its label states`);
  assert.ok(
    (marker.label ?? "").includes(`${expected}%`),
    `${label}: the visible label states the recorded reduction, saw ${marker.label}`,
  );
  assert.ok(
    !/message flow|task flow/i.test(marker.label ?? ""),
    `${label}: the hybrid label carries no legacy mode segment, saw ${marker.label}`,
  );
  return expected;
}

/**
 * The large fixture exists only to give a real compaction something to
 * summarize after a hybrid rebuild: the runtime keeps a ~22k-token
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
  let messageRebuild;
  try {
    await openSession(driver, sessionId, "mode session");
    result.phases.hidden = { startup: driver.hiddenEvidence.startup, beforeRun: await driver.assertHiddenWindow("after session open") };

    // ------------------- A. no chooser on a fresh session; hybrid default
    await driver.openContextInspector();
    const initialPanel = await driver.assertNoContextRebuildChooser("fresh-session panel");
    assert.equal(initialPanel.mode, null, "with no chooser the panel reports no selected mode");
    assert.deepEqual(initialPanel.checked, [], "no mode option is checked — there is no chooser");
    assert.equal(initialPanel.rebuildDisabled, false, "the rebuild action is available");
    result.phases.panelDefault = { chooserPresent: initialPanel.chooserPresent, segmentCount: initialPanel.segmentCount, mode: initialPanel.mode, checked: initialPanel.checked, status: initialPanel.status };

    const requestsBeforeDefault = requests.length;
    const eventsBeforeDefault = (await driver.compactionEvents()).length;
    await driver.rebuildFromContextPanel();
    const defaultRebuild = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeDefault,
      strategy: TASK_FLOW,
      label: "first manual rebuild (no mode on the wire)",
      mode: MANUAL_HYBRID_REBUILD_MODE,
    });
    const defaultDetail = await driver.sessionDetail(sessionId);
    assert.equal(defaultDetail.compaction?.id, defaultRebuild.mark.id, "the installed mark is the durable checkpoint");
    assert.equal(defaultDetail.compaction?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "the first rebuild explicitly records the hybrid projection (no fallback)");
    assert.ok((defaultDetail.compaction?.summary ?? "").includes("[hybrid rebuild:"), "the first checkpoint carries the hybrid summary marker");
    assert.equal(requests.length, requestsBeforeDefault, "the rebuild issued no model request");
    await assertSingleMarker(driver, {
      checkpointId: defaultRebuild.mark.id,
      mode: MANUAL_HYBRID_REBUILD_MODE,
      label: "first hybrid rebuild",
    });
    result.phases.defaultRebuild = { mark: defaultRebuild.mark.id, mode: DEFAULT_MODE_OF(defaultRebuild) };

    // --------------------- B. the hybrid projection reaches the model
    const defaultRequest = await promptAndRequest(
      driver,
      requests,
      "Continue the task-flow fixture task.",
      "turn after the first hybrid rebuild",
    );
    assertHybridProjection(defaultRequest, "request after the first hybrid rebuild");
    result.phases.defaultProjection = {
      messages: (defaultRequest.messages ?? []).length,
      toolCalls: toolCallIds(defaultRequest),
    };

    // --------------- C. no chooser; a second hybrid rebuild from the panel
    await driver.openContextInspector();
    const selected = await driver.assertNoContextRebuildChooser("panel before the second rebuild");
    assert.equal(selected.mode, null, "the panel reports no selected mode — there is no chooser");
    assert.deepEqual(selected.checked, [], "no mode option is checked before the second rebuild");
    assert.equal(selected.rebuildDisabled, false, "the absent chooser does not disable the rebuild action");

    const requestsBeforeMessage = requests.length;
    const eventsBeforeMessage = (await driver.compactionEvents()).length;
    await driver.rebuildFromContextPanel();
    messageRebuild = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeMessage,
      strategy: TASK_FLOW,
      label: "second hybrid rebuild from the panel",
      mode: MANUAL_HYBRID_REBUILD_MODE,
    });
    const messageDetail = await driver.sessionDetail(sessionId);
    assert.equal(messageDetail.compaction?.id, messageRebuild.mark.id, "the second hybrid mark is the durable checkpoint");
    assert.equal(
      messageDetail.compaction?.details?.rebuildMode,
      MANUAL_HYBRID_REBUILD_MODE,
      "the checkpoint explicitly records details.rebuildMode = hybrid (no fallback)",
    );
    assert.ok((messageDetail.compaction?.summary ?? "").includes("[hybrid rebuild:"), "the second checkpoint carries the hybrid summary marker");
    assert.equal(
      messageDetail.compaction?.details?.taskFlow?.skillCalls,
      1,
      "the checkpoint counts exactly one preserved Skill call",
    );
    assert.equal(requests.length, requestsBeforeMessage, "the second hybrid rebuild issued no model request");
    assert.notEqual(messageRebuild.mark.id, defaultRebuild.mark.id, "the second rebuild installed a new checkpoint");

    // ------------------- D. the marker, its recorded savings, and no mode segment
    const marker = await assertSingleMarker(driver, {
      checkpointId: messageRebuild.mark.id,
      mode: MANUAL_HYBRID_REBUILD_MODE,
      label: "second hybrid rebuild",
    });
    const savings = assertRecordedSavings(marker, messageDetail.compaction?.details?.contextUsage, "hybrid marker");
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

    // ----------------------- E. the advanced-cut hybrid contract on the wire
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
      "turn after the second hybrid rebuild",
    );
    assertHybridAdvancedProjection(messageRequest, "request after the second hybrid rebuild");
    result.phases.messageProjection = {
      messages: (messageRequest.messages ?? []).length,
      toolCalls: toolCallIds(messageRequest),
      // Where the delegation id legitimately remains: only the live system
      // prompt lists it as a resumable subagent session (history drops it).
      delegationIdInSystemPrompt: requestText({ messages: (messageRequest.messages ?? []).filter((message) => message.role === "system") }).includes(DELEGATION_ID),
      delegationIdInHistory: historyText(messageRequest).includes(DELEGATION_ID),
    };

    // ------------------------- F. the selection persists across a reopen
    await driver.closeContextInspector();
    await driver.openContextInspector();
    const reopened = await driver.assertNoContextRebuildChooser("reopened panel");
    assert.equal(reopened.mode, null, "reopening the panel still shows no chooser (installed mode is hybrid, not selectable)");
    assert.deepEqual(reopened.checked, [], "no mode option is checked on reopen");
    result.phases.reopen = { chooserPresent: reopened.chooserPresent, segmentCount: reopened.segmentCount, mode: reopened.mode, checked: reopened.checked };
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
    assert.equal(newest?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "the installed hybrid projection survives the restart (no fallback)");
    assert.ok((newest?.summary ?? "").includes("[hybrid rebuild:"), "the relaunched checkpoint still carries the hybrid summary marker");
    await driver.openContextInspector();
    const afterRestartPanel = await driver.assertNoContextRebuildChooser("panel after relaunch");
    assert.equal(afterRestartPanel.mode, null, "the reopened panel after relaunch still shows no chooser");
    assert.deepEqual(afterRestartPanel.checked, [], "no mode option is checked after relaunch");
    const restoredMarker = await assertSingleMarker(driver, {
      checkpointId: newest.id,
      mode: MANUAL_HYBRID_REBUILD_MODE,
      label: "after relaunch",
    });
    assertRecordedSavings(restoredMarker, newest?.details?.contextUsage, "relaunched hybrid marker");
    result.phases.relaunch = {
      checkpoint: newest.id,
      mode: newest.details?.rebuildMode ?? null,
      panelMode: afterRestartPanel.mode,
      markerMode: restoredMarker.mode,
      records: (restored.compactions ?? []).length,
      hidden,
    };

    // ---------------- H. rebuilding again recovers from the raw transcript
    const switched = await driver.assertNoContextRebuildChooser("panel before the raw-transcript recovery rebuild");
    assert.equal(switched.mode, null, "there is no mode to switch back to — the panel has no chooser");
    assert.deepEqual(switched.checked, [], "no mode option is checked before the recovery rebuild");
    const eventsBeforeTask = (await driver.compactionEvents()).length;
    const requestsBeforeTask = requests.length;
    await driver.rebuildFromContextPanel();
    const taskRebuild = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeTask,
      strategy: TASK_FLOW,
      label: "hybrid rebuild after the second hybrid one (raw-transcript recovery)",
      mode: MANUAL_HYBRID_REBUILD_MODE,
    });
    assert.equal(requests.length, requestsBeforeTask, "the recovery rebuild issued no model request");
    const taskDetail = await driver.sessionDetail(sessionId);
    assert.equal(taskDetail.compaction?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "the recovery checkpoint explicitly records the hybrid projection again");
    assert.notEqual(taskRebuild.mark.id, messageRebuild.mark.id, "the recovery rebuild installs a new checkpoint id");
    await assertSingleMarker(driver, {
      checkpointId: taskRebuild.mark.id,
      mode: MANUAL_HYBRID_REBUILD_MODE,
      label: "raw-transcript recovery rebuild",
    });
    const taskRequest = await promptAndRequest(
      driver,
      requests,
      "Continue the switch-back fixture task.",
      "turn after the raw-transcript recovery rebuild",
    );
    // Rebuilt from the raw transcript, not from the previous projection: the
    // cut re-derives at the latest finalized (live) answer, so the formerly
    // tail work stays message-flow history — no receipt is resurrected.
    assertHybridAdvancedProjection(taskRequest, "request after the raw-transcript recovery rebuild");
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
    await driver.assertNoContextRebuildChooser("compaction-fixture panel");
    const eventsBeforeLarge = (await driver.compactionEvents()).length;
    await driver.rebuildFromContextPanel();
    const largeRebuild = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeLarge,
      strategy: TASK_FLOW,
      label: "hybrid rebuild before the retired compact",
      mode: MANUAL_HYBRID_REBUILD_MODE,
    });
    await assertSingleMarker(driver, {
      checkpointId: largeRebuild.mark.id,
      mode: MANUAL_HYBRID_REBUILD_MODE,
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
    assert.equal(afterRetired.compaction?.id, largeRebuild.mark.id, "the refused compact wrote no checkpoint; the hybrid rebuild is still installed");
    assert.equal(afterRetired.compaction?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "the installed checkpoint still records the hybrid projection");
    const rowsAfterRetired = await assertSingleMarker(driver, {
      checkpointId: largeRebuild.mark.id,
      mode: MANUAL_HYBRID_REBUILD_MODE,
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
