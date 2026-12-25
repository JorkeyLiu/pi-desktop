#!/usr/bin/env node
// E2E-REBUILD-task-flow-user-path: the real Desktop build, preload IPC, Host
// SQLite and agent sidecar, with one loopback OpenAI-compatible SSE fixture as
// the only model boundary. Nothing here talks to a real provider, a paid
// account, the user's running desktop, or the network.
//
// What this proves:
//   1. `pi-desktop/agent/rebuildContext` is a real channel on the built app and
//      answers admission (`{ accepted: true }`) — never installation.
//   2. The applied evidence is the compaction event: `compaction_start` with
//      `reason: "manual"` and `strategy: "task_flow"`, then `compaction_end`
//      whose `mark.id` is the durable checkpoint the session now carries.
//   3. `/rebuild` typed by the user reaches the same runtime path, and a second
//      rebuild installs a *new* checkpoint id instead of replaying the first.
//   4. A rebuild requested while an answer streams is queued: the transport
//      answers immediately, no `compaction_start` arrives before the turn
//      settles, and the checkpoint installs at the safe boundary.
//   5. The rebuild issues no model request, and the next turn's provider
//      request carries the ONE manual hybrid projection (legacy file/scenario
//      names kept stable — this now validates hybrid, and manual calls omit
//      `mode` on the wire): message flow through the latest positively
//      finalized assistant answer inclusive (user turns verbatim, the final
//      answer, Skill/asktool pairs; progress, tool bodies and receipts before
//      it dropped), then task flow strictly after it (ordinary/delegation
//      receipts, the latest committed checklist — scoped to that tail slice,
//      no cross-cut synthesis), behind the one hybrid boundary notice.
//   6. After a full quit and relaunch on the same data and profile, the newest
//      checkpoint is still the installed one and the continuation replays it.
//
// The inverse of this feature is covered by `scripts/e2e-taskflow-undo.mjs`.
//
// Environment requirements (the runner refuses to run against an unbuilt tree
// instead of reporting a fake pass):
//   - a JS build of the Desktop at `apps/desktop/out/{main,renderer}`;
//   - the Electron binary resolved by `scripts/e2e/boot.mjs` (`PI_ELECTRON_BINARY`
//     overrides it for a worktree that only borrows another checkout's binary);
//   - the Rust host binary (`target/debug/pi-desktop-host-core`, or
//     `PI_DESKTOP_HOST_BIN`);
//   - a temporary data dir, `--user-data-dir` profile, HOME, and project, all
//     created under a fresh temp root. No user profile, socket, or running
//     desktop instance is touched.
// Launch: `node scripts/e2e-taskflow-rebuild.mjs` from the repository root.
// `PI_TASKFLOW_KEEP=1` keeps the temp root for inspection; `PI_TASKFLOW_BASE_REF`
// pins the reported base. The run prints one `RESULT {...}` JSON line with the
// tested source, base, build hashes, host identity, and phase evidence.
import assert from "node:assert/strict";

import { repositoryRoot } from "./e2e/boot.mjs";
import { waitFor } from "./e2e/wait.mjs";
import {
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  MANUAL_HYBRID_REBUILD_MODE,
  awaitCheckpoint,
  removeTaskflowWorkspace,
  requestText,
  requireRunnableTree,
  row,
  seedSession,
  startModelFixture,
  toolCallIds,
  toolRow,
} from "./e2e/taskflow-harness.mjs";

const SCENARIO = "E2E-REBUILD-task-flow-user-path";
const TASK_FLOW = "task_flow";
/** Phase evidence, printed with the final RESULT line. */
const runResult = { scenario: SCENARIO, phases: {} };
const root = repositoryRoot();
const keep = process.env.PI_TASKFLOW_KEEP === "1";
const paths = createTaskflowWorkspace("pi-taskflow-rebuild", keep);

/** Fixture markers the projection must either carry or fold. */
const EARLY_USER = "EARLY-USER: start the rebuild fixture and read notes.txt.";
const SECOND_USER = "SECOND-USER: continue the fixture task.";
const ASSISTANT_TEXT = "The first task segment is done.";
const FINAL_ANSWER = "FINAL-ANSWER: the fixture conversation is settled.";
const ORDINARY_HEAD_RESULT = "ORDINARY-HEAD-RESULT-BODY";
const ORDINARY_RESULT = "ORDINARY-RESULT-BODY";
const STALE_TODO = "STALE-TODO must not survive the rebuild";
const COMMITTED_TODO = "Wire the rebuild channel";
const TODO_PENDING = "Verify repeated markers";
const SKILL_BODY = "SKILL-BODY-MARKER: deterministic rebuild instructions.";
const ASKTOOL_ANSWER = "ASKTOOL-ANSWER-MARKER: main";
const DELEGATION_ID = "tf-delegation-1";
const calls = {
  ordinary: "tf-call-read",
  ordinaryHead: "tf-call-read-head",
  staleTodo: "tf-call-todo-stale",
  todo: "tf-call-todo-committed",
  skill: "tf-call-skill",
  ask: "tf-call-ask",
  task: "tf-call-task",
};

/**
 * The fixture transcript the ADR scenarios describe: two user turns, progress
 * and an ordinary tool pair before a positively finalized answer, a successful
 * Skill load and asktool answer kept with that answer in the message-flow
 * head, then — strictly after the cut — an unanswered tail carrying an
 * ordinary tool pair, two checklist writes whose last one committed, and one
 * completed delegation as task-flow receipts. Everything is a real persisted
 * row, so the rebuild reads the same transcript a user session would.
 */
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
  row("tf-user-1", "user", EARLY_USER, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  // Progress before the finalized answer: stamped non_final, so it can never
  // be the cut and never survives as a reply (message-flow head drops it).
  row("tf-assistant-1", "assistant", ASSISTANT_TEXT, { createdAt: new Date(1_760_000_002_000).toISOString(), responseFinality: "non_final" }),
  // Ordinary work BEFORE the cut: dropped whole by the message-flow head —
  // no receipt is synthesized for it there.
  carrier("tf-assistant-read-head"),
  toolRow("tf-row-read-head", "Read", calls.ordinaryHead, { path: "head-notes.txt" }, { content: [{ type: "text", text: ORDINARY_HEAD_RESULT }] }),
  carrier("tf-assistant-skill"),
  toolRow("tf-row-skill", "Skill", calls.skill, { name: "taskflow-demo" }, { content: [{ type: "text", text: SKILL_BODY }] }),
  carrier("tf-assistant-ask"),
  toolRow(
    "tf-row-ask",
    "asktool",
    calls.ask,
    { question: "Which branch should the fixture use?" },
    { content: [{ type: "text", text: ASKTOOL_ANSWER }], details: { answers: [["main"]] } },
  ),
  // The positively finalized answer: the hybrid cut lands HERE inclusive.
  // Explicit `final` stamp (`responseFinality` ⇄ meta `responseFinality` in
  // host-core; the core reads it via `explicitFinality`).
  row("tf-assistant-final", "assistant", FINAL_ANSWER, { createdAt: new Date(1_760_000_004_000).toISOString(), responseFinality: "final" }),
  // ---- unanswered tail strictly after the cut: task-flow receipts ----
  carrier("tf-assistant-read-tail"),
  toolRow("tf-row-read", "Read", calls.ordinary, { path: "notes.txt" }, { content: [{ type: "text", text: ORDINARY_RESULT }] }),
  carrier("tf-assistant-todo-stale"),
  toolRow(
    "tf-row-todo-stale",
    "TodoWrite",
    calls.staleTodo,
    { todos: [{ content: STALE_TODO, status: "pending" }] },
    { details: { todos: [{ content: STALE_TODO, status: "pending" }] } },
  ),
  carrier("tf-assistant-todo-committed"),
  toolRow(
    "tf-row-todo-committed",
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
  carrier("tf-assistant-task"),
  toolRow(
    "tf-row-task",
    "Task",
    calls.task,
    { agent: "explorer", description: "Trace the rebuild path", task: "Trace how the rebuild reads the transcript." },
    { details: { delegationId: DELEGATION_ID, agent: "explorer", status: "completed", startedAt: 1_000, completedAt: 42_000 } },
  ),
  row("tf-user-2", "user", SECOND_USER, { createdAt: new Date(1_760_000_003_000).toISOString() }),
];

/**
 * The hybrid projection contract on the wire, split at the one hybrid
 * boundary notice (`HYBRID_NOTICE` phrase from `HYBRID_BOUNDARY_NOTICE`):
 * everything before the notice is the projected prefix — message-flow head
 * through the finalized answer, then the task-flow tail strictly after it.
 * Head facts are scoped there; no receipt may appear for head work.
 */
const HYBRID_NOTICE = "rebuilt deterministically as one hybrid rebuild";
function assertProjectedRequest(payload, label) {
  const text = requestText(payload);
  const noticeIndex = text.indexOf(HYBRID_NOTICE);
  assert.ok(noticeIndex >= 0, `${label}: the request carries the one hybrid boundary notice`);
  assert.equal(text.split(HYBRID_NOTICE).length - 1, 1, `${label}: exactly one hybrid boundary notice`);
  assert.ok(!text.includes("rebuilt deterministically as task flow"), `${label}: no legacy task-flow notice on a manual rebuild`);
  assert.ok(!text.includes("rebuilt deterministically as message flow"), `${label}: no legacy message-flow notice on a manual rebuild`);
  const projected = text.slice(0, noticeIndex);
  // Message-flow head (through the finalized answer inclusive):
  assert.ok(projected.includes(EARLY_USER), `${label}: the earliest user turn survives verbatim in the head`);
  assert.ok(projected.includes(FINAL_ANSWER), `${label}: the positively finalized answer survives inclusive in the head`);
  assert.ok(!projected.includes(ASSISTANT_TEXT), `${label}: pre-final progress (stamped non_final) is dropped from the head`);
  assert.ok(!projected.includes(ORDINARY_HEAD_RESULT), `${label}: the pre-cut ordinary tool body is dropped from the head`);
  assert.ok(!projected.includes(`[historical tool record] callId=${calls.ordinaryHead}`), `${label}: no receipt is synthesized for pre-cut work in the head`);
  assert.ok(toolCallIds(payload).includes(calls.skill), `${label}: the Skill call stays an executable pair in the head`);
  assert.ok(projected.includes(SKILL_BODY), `${label}: the loaded skill document survives verbatim in the head`);
  assert.ok(toolCallIds(payload).includes(calls.ask), `${label}: the asktool call stays an executable pair in the head`);
  assert.ok(projected.includes(ASKTOOL_ANSWER), `${label}: the real asktool answer survives verbatim in the head`);
  // Task-flow tail (strictly after the cut, scoped to the pre-notice prefix):
  assert.ok(projected.includes(SECOND_USER), `${label}: the later user turn survives verbatim in the tail`);
  assert.ok(
    projected.includes(`[historical tool record] callId=${calls.ordinary}`) && projected.includes("tool=Read"),
    `${label}: the tail ordinary tool pair is folded into a historical record`,
  );
  assert.ok(!toolCallIds(payload).includes(calls.ordinary), `${label}: no raw tail ordinary tool call survives`);
  assert.ok(!projected.includes(ORDINARY_RESULT), `${label}: the tail receipt carries no raw ordinary result body`);
  assert.ok(projected.includes("[historical delegation record]"), `${label}: the tail delegation becomes a historical record`);
  assert.ok(projected.includes(`delegationId=${DELEGATION_ID}`), `${label}: the tail delegation record names the delegation`);
  assert.ok(!toolCallIds(payload).includes(calls.task), `${label}: no raw tail delegation call survives`);
  assert.ok(projected.includes("[historical todo list]"), `${label}: the tail committed checklist survives as a record`);
  assert.ok(projected.includes(COMMITTED_TODO), `${label}: the latest tail committed checklist item survives`);
  assert.ok(projected.includes(TODO_PENDING), `${label}: the tail committed checklist keeps its pending item`);
  assert.ok(!projected.includes(STALE_TODO), `${label}: the superseded tail checklist write does not survive`);
  assert.ok(!toolCallIds(payload).includes(calls.staleTodo), `${label}: no raw superseded checklist call survives`);
}

let tree = null;
let fixture = null;
let driver = null;

async function main() {
  tree = requireRunnableTree();
  fixture = await startModelFixture({ answer: "Fixture answer for the rebuild session." });
  const { sessionId } = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Task-flow rebuild fixture",
    rows: fixtureRows,
  });
  runResult.seeded = { sessionId };
  const requests = fixture.requests;
  const result = runResult;
  const rendererExceptions = [];

  driver = await createDesktopDriver({ tree, paths });
  await driver.launch();
  try {
    await driver.selectSession(sessionId);
    await waitFor(
      () =>
        driver.evaluate(
          `Boolean(document.querySelector(${JSON.stringify(`[data-sidebar-session-row="${sessionId}"]`)}) || document.querySelector('[data-scroll-owner="transcript"]'))`,
        ),
      60_000,
      "session selected in the renderer",
    );
    await driver.installCompactionRecorder(sessionId);

    const commands = await driver.invoke("window.piDesktop.channels.invoke.composerCommands");
    const rebuildCommand = (commands?.commands ?? []).find((command) => command.name === "rebuild");
    assert.ok(rebuildCommand, "/rebuild is offered by the composer command service");
    assert.equal(rebuildCommand.id, "builtin.agent.rebuildContext", "/rebuild is the builtin rebuild command");
    result.phases.palette = { commandId: rebuildCommand.id, title: rebuildCommand.title };

    // ----------------------------------------------- A. channel on an idle session
    const requestsBeforeA = requests.length;
    const eventsBeforeA = (await driver.compactionEvents()).length;
    const acceptedA = await driver.invoke("window.piDesktop.channels.invoke.agentRebuildContext", { sessionId });
    assert.equal(typeof acceptedA?.accepted, "boolean", "the channel answers an admission flag");
    assert.equal(acceptedA.accepted, true, "an idle rebuild is admitted");
    // The acknowledgement is admission. Applied evidence is the event below,
    // and the durable checkpoint is asserted only after that event arrives.
    const checkpointA = await awaitCheckpoint(driver, { sinceIndex: eventsBeforeA, strategy: TASK_FLOW, mode: MANUAL_HYBRID_REBUILD_MODE, label: "first rebuild" });
    const settledA = await driver.sessionDetail(sessionId);
    assert.equal(settledA.compaction?.id, checkpointA.mark.id, "the installed mark is the durable checkpoint");
    assert.equal(settledA.compaction?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "durable details explicitly record the hybrid projection (no fallback)");
    assert.ok((settledA.compaction?.summary ?? "").includes("[hybrid rebuild:"), "the durable checkpoint carries the hybrid summary marker");
    assert.equal(requests.length, requestsBeforeA, "the rebuild issued no model request");
    const idA = checkpointA.mark.id;

    // ------------------------------------ B. the user command path, second marker
    const eventsBeforeB = (await driver.compactionEvents()).length;
    const requestsBeforeB = requests.length;
    await driver.runSlashCommand("rebuild");
    const checkpointB = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeB,
      strategy: TASK_FLOW,
      mode: MANUAL_HYBRID_REBUILD_MODE,
      label: "second rebuild from the inspector action",
    });
    const settledB = await driver.sessionDetail(sessionId);
    assert.equal(settledB.compaction?.id, checkpointB.mark.id, "the inspector action installed its own checkpoint");
    assert.equal(settledB.compaction?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "the second durable details explicitly record the hybrid projection");
    assert.notEqual(checkpointB.mark.id, idA, "a repeated rebuild installs a new checkpoint id");
    assert.equal(requests.length, requestsBeforeB, "the repeated rebuild issued no model request");
    result.phases.command = {
      requestedVia: "/rebuild",
      slashCommand: rebuildCommand.id,
      firstMark: idA,
      secondMark: checkpointB.mark.id,
      generations: settledB.compactions?.length ?? null,
    };

    // ---------------------------- B2. a rebuild requested inside a live turn
    fixture.holdNext();
    await driver.sendPrompt("Start a fixture turn that stays open.");
    const release = await fixture.heldRelease();
    const eventsBeforeQueue = (await driver.compactionEvents()).length;
    // A composer that refuses input mid-stream must not weaken the scenario:
    // the channel is the same handler the command calls.
    const queued = await driver.invoke("window.piDesktop.channels.invoke.agentRebuildContext", { sessionId });
    assert.equal(queued.accepted, true, "a rebuild requested mid-stream is admitted");
    // No checkpoint may install while the answer is still streaming.
    await new Promise((done) => setTimeout(done, 1_500));
    const during = (await driver.compactionEvents()).slice(eventsBeforeQueue);
    assert.equal(
      during.filter((event) => event.type === "compaction_end" && event.strategy === TASK_FLOW).length,
      0,
      "a queued rebuild installs nothing before the turn settles",
    );
    release();
    const checkpointQueue = await awaitCheckpoint(driver, {
      sinceIndex: eventsBeforeQueue,
      strategy: TASK_FLOW,
      mode: MANUAL_HYBRID_REBUILD_MODE,
      label: "queued rebuild after the turn settled",
    });
    const settledQueue = await driver.sessionDetail(sessionId);
    assert.equal(settledQueue.compaction?.id, checkpointQueue.mark.id, "the queued rebuild installed at the boundary");
    assert.equal(settledQueue.compaction?.details?.rebuildMode, MANUAL_HYBRID_REBUILD_MODE, "the queued durable details explicitly record the hybrid projection");
    result.phases.queued = { requestedVia: "channel (mid-stream)", mark: checkpointQueue.mark.id };

    // ----------------------------------- C. the next turn carries the projection
    const requestsBeforeC = requests.length;
    await driver.sendPrompt("Continue the rebuild fixture task.");
    await waitFor(() => requests.length > requestsBeforeC, 60_000, "next turn reached the model fixture");
    const projectionRequest = requests[requestsBeforeC];
    assertProjectedRequest(projectionRequest, "next request after the rebuilds");
    result.phases.projection = {
      messages: (projectionRequest.messages ?? []).length,
      toolCalls: toolCallIds(projectionRequest),
    };
    rendererExceptions.push(...driver.exceptions);
  } finally {
    await driver.stop();
  }

  // -------------------------------- D. relaunch on the same data and profile
  driver = await createDesktopDriver({ tree, paths });
  await driver.launch();
  try {
    await driver.installCompactionRecorder(sessionId);
    await driver.selectSession(sessionId);
    const restored = await driver.sessionDetail(sessionId);
    const markBeforeRestart = result.phases.queued.mark;
    assert.equal(restored.compaction?.id, markBeforeRestart, "the newest checkpoint survives the restart");
    const strategies = (restored.compactions ?? []).map((record) => record.details?.strategy ?? null);
    const requestsBeforeRestart = requests.length;
    await driver.sendPrompt("Continue after the restart.");
    await waitFor(() => requests.length > requestsBeforeRestart, 60_000, "restored turn reached the model fixture");
    assertProjectedRequest(requests[requestsBeforeRestart], "request after relaunch");
    result.phases.restart = {
      checkpoint: restored.compaction?.id,
      records: (restored.compactions ?? []).length,
      newestRecordStrategy: strategies.at(-1) ?? null,
    };
    rendererExceptions.push(...driver.exceptions);
  } finally {
    await driver.stop();
  }

  assert.deepEqual(rendererExceptions, [], "the renderer raised no exception during the run");
  assert.equal(fixture.failures.length, 0, "the model fixture saw no request it could not answer");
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
    // Only an opted-in run keeps the temp root; a failed run must not leave
    // data, profile, and project trees behind.
    removeTaskflowWorkspace(paths);
  });
