#!/usr/bin/env node
// E2E-UNDO-task-flow-inverse-user-path: the real Desktop build, preload IPC,
// Host SQLite and agent sidecar, with one loopback OpenAI-compatible SSE
// fixture as the only model boundary. No real provider, paid account, user
// desktop instance, or user profile is touched.
//
// What this proves — the inverse of `scripts/e2e-taskflow-rebuild.mjs`, and
// the user-facing contract of `pi-desktop/agent/undoContextRebuild`:
//
//   1. `/undo-rebuild` is offered by the composer command service and the
//      channel is published on the built preload surface.
//   2. An undo with no rebuild in effect is refused (`accepted: false`); the
//      transport never claims a successful inverse.
//   3. Two rebuilds move ONE rebuild line. A single undo appends a `context_restore`
//      checkpoint whose `undoOf` is the *latest* rebuild, and the next provider
//      request carries the raw history again — never the first rebuild's
//      projection, and never a stack frame.
//   4. After that inverse there is nothing left to undo: a second undo answers
//      `accepted: false`, writes no checkpoint, and reports a failed
//      `context_restore` end event instead of a fabricated success.
//   5. An undo requested while an answer streams is queued: the transport answers
//      admission, no checkpoint installs while the turn is open, and the inverse
//      installs at the boundary.
//   6. After a full quit and relaunch on the same data and profile, the newest
//      checkpoint is still that inverse one; the rebuild marker is gone.
//   7. A successful compaction supersedes the rebuild line: an undo right after
//      `/compact` is refused, and a rebuild after that compaction never
//      resurrects the raw messages the compaction already replaced.
//   8. An undo issues no model request — no provider summary, ever.
//
// Environment requirements match the rebuild runner: a JS build of the Desktop,
// the Electron binary resolved by `scripts/e2e/boot.mjs`, the Rust host binary,
// and a fresh temp root holding its own data dir, profile, HOME, and project.
// Launch: `node scripts/e2e-taskflow-undo.mjs` from the repository root.
// `PI_TASKFLOW_KEEP=1` keeps the temp root; `PI_TASKFLOW_BASE_REF` pins the
// reported base. One `RESULT {...}` JSON line carries the tested source, base,
// build hashes, host identity, and phase evidence.
import assert from "node:assert/strict";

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

const SCENARIO = "E2E-UNDO-task-flow-inverse-user-path";
const TASK_FLOW = "task_flow";
const CONTEXT_RESTORE = "context_restore";
const UNDO_CHANNEL = "window.piDesktop.channels.invoke.agentUndoContextRebuild";
const REBUILD_CHANNEL = "window.piDesktop.channels.invoke.agentRebuildContext";
/** Phase evidence, printed with the final RESULT line. */
const runResult = { scenario: SCENARIO, phases: {} };
const root = repositoryRoot();
const keep = process.env.PI_TASKFLOW_KEEP === "1";
const paths = createTaskflowWorkspace("pi-taskflow-undo", keep);

/** Every answer this fixture gives, including the compaction "summary". */
const FIXTURE_ANSWER = "CONTEXT-FIXTURE-MARKER: deterministic fixture answer.";
/** The small session's markers, identical to the rebuild runner's fixture. */
const EARLY_USER = "EARLY-USER: start the rebuild fixture and read notes.txt.";
const SECOND_USER = "SECOND-USER: continue the fixture task.";
const ASSISTANT_TEXT = "The first task segment is done.";
const ORDINARY_RESULT = "ORDINARY-RESULT-BODY";
const COMMITTED_TODO = "Wire the rebuild channel";
const calls = { ordinary: "tf-call-read", todo: "tf-call-todo-committed" };
/** Where the small fixture's composite tool traffic lands on the wire. */
const ORDINARY_RECEIPT = `[historical tool record] callId=${calls.ordinary}`;

const smallRows = [
  row("tf-user-1", "user", EARLY_USER, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  toolRow("tf-row-read", "Read", calls.ordinary, { path: "notes.txt" }, { content: [{ type: "text", text: ORDINARY_RESULT }] }),
  toolRow(
    "tf-row-todo-committed",
    "TodoWrite",
    calls.todo,
    { todos: [{ content: COMMITTED_TODO, status: "completed", priority: "high" }] },
    { details: { todos: [{ content: COMMITTED_TODO, status: "completed", priority: "high" }] } },
  ),
  row("tf-assistant-1", "assistant", ASSISTANT_TEXT, { createdAt: new Date(1_760_000_002_000).toISOString() }),
  row("tf-user-2", "user", SECOND_USER, { createdAt: new Date(1_760_000_003_000).toISOString() }),
];

/**
 * The second session exists only to prove what a *real* compaction does to the
 * rebuild line, so its transcript has to give the summarizer something to
 * summarize: the fixture model window resolves to a ~22k-token retained tail,
 * and a prefix far behind that tail is what a post-compaction rebuild must never
 * resurrect. The filler sits after the marked rows, so those markers stay in
 * the summarized prefix; the total stays well under the automatic-compaction
 * threshold so no compaction fires by itself.
 */
const FILLER_UNIT = "FILLER-CONTEXT-BODY: retained window filler for the compaction boundary. ";
function fillerRow(index) {
  const body = FILLER_UNIT.repeat(Math.ceil(8_000 / FILLER_UNIT.length)).slice(0, 8_000);
  return row(`tf-large-filler-${index}`, "assistant", body);
}

/**
 * History added *after* the rebuild checkpoint. The runtime keeps the raw last
 * ~22k tokens and compresses the older part, so the post-rebuild turns must be
 * big enough to cross that retained tail — otherwise `/compact` correctly
 * refuses with "no new context is available to compact".
 */
const TAIL_UNIT = "COMPACTION-TAIL-BODY: post-boundary history the manual compaction must fold. ";
function tailTurn(index) {
  const body = TAIL_UNIT.repeat(Math.ceil(40_000 / TAIL_UNIT.length)).slice(0, 40_000);
  return `TAIL-TURN-${index}: continue the compaction fixture.\n${body}`;
}

const largeRows = [
  row("tf-large-user-1", "user", EARLY_USER, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  toolRow("tf-large-row-read", "Read", calls.ordinary, { path: "notes.txt" }, { content: [{ type: "text", text: ORDINARY_RESULT }] }),
  row("tf-large-assistant-1", "assistant", ASSISTANT_TEXT, { createdAt: new Date(1_760_000_002_000).toISOString() }),
  ...Array.from({ length: 20 }, (_, index) => fillerRow(index + 1)),
];

/** The full raw history is back: user text, and the tool result body itself. */
function assertRawHistoryRestored(payload, label) {
  const text = requestText(payload);
  assert.ok(text.includes(EARLY_USER), `${label}: the first user turn is back verbatim`);
  assert.ok(text.includes(SECOND_USER), `${label}: the later user turn is back verbatim`);
  assert.ok(text.includes(ORDINARY_RESULT), `${label}: the raw tool result body is back`);
  assert.ok(
    !text.includes(ORDINARY_RECEIPT),
    `${label}: the rebuild's folded receipt is gone — the projection it described was replaced`,
  );
}

/** A rebuild after a compaction projects from that compaction, never behind it. */
function assertNothingBehindTheCompaction(payload, label) {
  const text = requestText(payload);
  assert.ok(
    !text.includes(EARLY_USER),
    `${label}: the rebuild must not resurrect pre-compaction raw user text`,
  );
  assert.ok(
    !text.includes(ORDINARY_RESULT),
    `${label}: the rebuild must not resurrect a pre-compaction raw tool result`,
  );
  assert.ok(
    !text.includes(ORDINARY_RECEIPT),
    `${label}: the rebuild must not re-fold pre-compaction tool traffic`,
  );
}

let tree = null;
let fixture = null;
let driver = null;

async function eventsSince(index) {
  return (await driver.compactionEvents()).slice(index);
}

/**
 * Wait for `/compact` to reach a terminal event and report what it was: a
 * silent timeout would say nothing about why the compaction never landed, so a
 * failed end is returned immediately and the assertion prints every event the
 * fixture saw.
 */
async function awaitManualCompaction(sinceIndex, label, timeoutMs = 90_000, extra = null) {
  const terminal = async () => {
    const slice = await eventsSince(sinceIndex);
    return (
      slice.find(
        (event) =>
          event.type === "compaction_end" &&
          event.ok === true &&
          (event.strategy === "summary" || event.mark?.strategy === "summary"),
      ) ??
      slice.find((event) => event.type === "compaction_end" && event.ok === false && event.reason === "manual")
    );
  };
  try {
    await waitFor(async () => Boolean(await terminal()), timeoutMs, label);
  } catch (error) {
    const events = await eventsSince(sinceIndex);
    const diagnostics = extra ? await extra() : {};
    throw new Error(
      `${label}: no terminal compaction event within ${timeoutMs}ms | events: ${JSON.stringify(events)} | diagnostics: ${JSON.stringify(diagnostics)}`,
      { cause: error },
    );
  }
  const events = await eventsSince(sinceIndex);
  const end = await terminal();
  assert.ok(
    end?.ok === true,
    `${label}: the compaction installed a summary checkpoint (events: ${JSON.stringify(events)})`,
  );
  const start = events.find((event) => event.type === "compaction_start" && event.reason === "manual");
  assert.ok(start, `${label}: compaction_start reported a manual compaction`);
  return { start, end, events };
}

/**
 * Admission is not installation: wait for the failed terminal event a refused
 * undo must still report, so "nothing happened" is never mistaken for silence.
 */
async function awaitFailedUndo(sinceIndex, label) {
  await waitFor(
    async () =>
      (await eventsSince(sinceIndex)).some(
        (event) => event.type === "compaction_end" && event.strategy === CONTEXT_RESTORE && event.ok === false,
      ),
    30_000,
    label,
  );
}

/** The inverse is only real when a durable `context_restore` checkpoint lands. */
async function undoOnce({ sinceIndex, label, undoOf }) {
  const checkpoint = await awaitCheckpoint(driver, { sinceIndex, strategy: CONTEXT_RESTORE, label });
  const detail = await driver.sessionDetail(runResult.seeded.small.sessionId);
  assert.equal(detail.compaction?.id, checkpoint.mark.id, `${label}: the applied event is the durable checkpoint`);
  assert.equal(detail.compactions?.at(-1)?.id, checkpoint.mark.id, `${label}: the inverse is the newest record`);
  assert.equal(detail.compaction?.details?.strategy, CONTEXT_RESTORE, `${label}: the newest checkpoint is the inverse family`);
  assert.equal(detail.compaction?.details?.undoOf, undoOf, `${label}: the inverse reverts the latest rebuild, not an earlier one`);
  return checkpoint;
}

/** Select one fixture session and (re)start its event recorder. */
async function openSession(sessionId, label) {
  await driver.selectSession(sessionId);
  await waitFor(
    () =>
      driver.evaluate(
        `Boolean(document.querySelector(${JSON.stringify(`[data-sidebar-session-row="${sessionId}"]`)}) || document.querySelector('[data-scroll-owner="transcript"]'))`,
      ),
    60_000,
    `${label}: session selected in the renderer`,
  );
  await driver.installCompactionRecorder(sessionId);
}

async function main() {
  tree = requireRunnableTree();
  fixture = await startModelFixture({ answer: FIXTURE_ANSWER });
  const small = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Task-flow undo fixture",
    rows: smallRows,
  });
  const large = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: paths.dataDir,
    projectDir: paths.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Task-flow undo compaction fixture",
    rows: largeRows,
  });
  runResult.seeded = { small, large };
  const requests = fixture.requests;
  const result = runResult;
  const rendererExceptions = [];
  const smallId = small.sessionId;

  driver = await createDesktopDriver({ tree, paths });
  await driver.launch();

  // ------------------------------------------------------- A. the undo channel
  await openSession(smallId, "small session");
  const commands = await driver.invoke("window.piDesktop.channels.invoke.composerCommands");
  const undoCommand = (commands?.commands ?? []).find((command) => command.name === "undo-rebuild");
  assert.ok(
    undoCommand,
    "/undo-rebuild is offered by the composer command service (builtin.agent.undoContextRebuild)",
  );
  assert.equal(undoCommand.id, "builtin.agent.undoContextRebuild", "/undo-rebuild is the builtin undo command");
  result.phases.palette = { commandId: undoCommand.id, title: undoCommand.title };
  assert.equal(
    await driver.evaluate(`typeof ${UNDO_CHANNEL}`),
    "string",
    "the preload surface publishes the undo channel (packages/shared/src/protocol.ts IPC.invoke.agentUndoContextRebuild)",
  );

  // ---------------------------- B. nothing to undo must be refused, not faked
  const requestsBeforeNoop = requests.length;
  const eventsBeforeNoop = (await driver.compactionEvents()).length;
  const noop = await driver.invoke(UNDO_CHANNEL, { sessionId: smallId });
  assert.equal(noop?.accepted, false, "an undo with no rebuild in effect answers accepted:false");
  assert.ok(!(await driver.sessionDetail(smallId)).compaction, "the refused undo wrote no checkpoint");
  assert.equal(requests.length, requestsBeforeNoop, "the refused undo issued no model request");
  await awaitFailedUndo(eventsBeforeNoop, "the refused undo reported a failed context_restore end");
  result.phases.channel = { requestedVia: "channel", accepted: noop.accepted, channel: "agentUndoContextRebuild" };

  // ------------------------------- C. two rebuilds move ONE line, one unique
  const eventsBeforeR1 = (await driver.compactionEvents()).length;
  assert.equal((await driver.invoke(REBUILD_CHANNEL, { sessionId: smallId }))?.accepted, true, "the first rebuild is admitted");
  const r1 = await awaitCheckpoint(driver, { sinceIndex: eventsBeforeR1, strategy: TASK_FLOW, label: "first rebuild" });

  const eventsBeforeR2 = (await driver.compactionEvents()).length;
  await driver.runSlashCommand("rebuild");
  const r2 = await awaitCheckpoint(driver, { sinceIndex: eventsBeforeR2, strategy: TASK_FLOW, label: "second rebuild" });
  assert.notEqual(r2.mark.id, r1.mark.id, "a repeated rebuild installs a new checkpoint id");
  const afterR2 = await driver.sessionDetail(smallId);
  assert.equal(afterR2.compaction?.details?.strategy, TASK_FLOW, "the newest checkpoint is still a rebuild");
  result.phases.stack = { firstMark: r1.mark.id, secondMark: r2.mark.id };

  // --------------------- D. the user path: /undo-rebuild from the composer
  const requestsBeforeUndo = requests.length;
  const eventsBeforeUndo = (await driver.compactionEvents()).length;
  await driver.runSlashCommand("undo-rebuild");
  const undo = await undoOnce({ sinceIndex: eventsBeforeUndo, label: "undo from /undo-rebuild", undoOf: r2.mark.id });
  assert.equal(requests.length, requestsBeforeUndo, "the undo issued no model request (no provider summary)");
  result.phases.undo = { requestedVia: "/undo-rebuild", mark: undo.mark.id, undoOf: r2.mark.id };

  // ------------------------- E. the next turn carries the raw history again
  const requestsBeforeRaw = requests.length;
  await driver.sendPrompt("Continue after the undo.");
  await waitFor(() => requests.length > requestsBeforeRaw, 60_000, "post-undo turn reached the model fixture");
  await driver.waitForIdle(smallId, "post-undo turn settled");
  assertRawHistoryRestored(requests[requestsBeforeRaw], "request after the undone rebuild");
  result.phases.projection = {
    messages: (requests[requestsBeforeRaw].messages ?? []).length,
    toolCalls: toolCallIds(requests[requestsBeforeRaw]),
  };

  // ------------- F. the line is spent: a second undo is refused, not replayed
  const beforeSecondUndo = await driver.sessionDetail(smallId);
  const requestsBeforeSecond = requests.length;
  const eventsBeforeSecond = (await driver.compactionEvents()).length;
  const second = await driver.invoke(UNDO_CHANNEL, { sessionId: smallId });
  assert.equal(second?.accepted, false, "a second undo answers accepted:false");
  await awaitFailedUndo(eventsBeforeSecond, "the second undo reported a failed context_restore end");
  const afterSecond = await driver.sessionDetail(smallId);
  assert.equal(afterSecond.compaction?.id, beforeSecondUndo.compaction?.id, "the refused second undo wrote no checkpoint");
  assert.equal(afterSecond.compaction?.details?.strategy, CONTEXT_RESTORE, "the earlier rebuild marker never reappears");
  assert.equal(afterSecond.compactions?.length, beforeSecondUndo.compactions?.length, "no earlier marker was reinstated");
  assert.equal(requests.length, requestsBeforeSecond, "the refused second undo issued no model request");
  result.phases.second = { accepted: second.accepted, checkpoint: afterSecond.compaction?.id ?? null };

  // ----------------------------- G. an undo requested inside a live turn
  const eventsBeforeR3 = (await driver.compactionEvents()).length;
  assert.equal((await driver.invoke(REBUILD_CHANNEL, { sessionId: smallId }))?.accepted, true, "the third rebuild is admitted");
  const r3 = await awaitCheckpoint(driver, { sinceIndex: eventsBeforeR3, strategy: TASK_FLOW, label: "third rebuild" });

  fixture.holdNext();
  await driver.sendPrompt("Start a fixture turn that stays open.");
  const release = await fixture.heldRelease();
  const eventsBeforeQueue = (await driver.compactionEvents()).length;
  const queued = await driver.invoke(UNDO_CHANNEL, { sessionId: smallId });
  assert.equal(queued?.accepted, true, "an undo requested mid-stream is admitted");
  await new Promise((done) => setTimeout(done, 1_500));
  const during = await eventsSince(eventsBeforeQueue);
  assert.equal(
    during.filter((event) => event.type === "compaction_end" && event.strategy === CONTEXT_RESTORE).length,
    0,
    "a queued undo installs nothing before the turn settles",
  );
  release();
  const queuedUndo = await undoOnce({ sinceIndex: eventsBeforeQueue, label: "queued undo at the boundary", undoOf: r3.mark.id });
  result.phases.queued = { requestedVia: "channel (mid-stream)", mark: queuedUndo.mark.id };

  rendererExceptions.push(...driver.exceptions);
  await driver.stop();

  // -------------------------- H. relaunch on the same data and profile
  driver = await createDesktopDriver({ tree, paths });
  await driver.launch();
  await openSession(smallId, "small session after relaunch");
  const restored = await driver.sessionDetail(smallId);
  assert.equal(restored.compaction?.id, queuedUndo.mark.id, "the newest checkpoint survives the restart");
  assert.equal(restored.compaction?.details?.strategy, CONTEXT_RESTORE, "the inverse survived, the rebuild marker did not");
  assert.equal(restored.compactions?.at(-1)?.id, restored.compaction?.id, "the inverse is still the newest record");
  assert.equal(restored.compactions?.filter((record) => record.details?.strategy === TASK_FLOW).length, 3, "the rebuilds stay in the audit chain");
  result.phases.restart = {
    checkpoint: restored.compaction?.id ?? null,
    records: (restored.compactions ?? []).length,
    newestRecordStrategy: restored.compaction?.details?.strategy ?? null,
  };

  // --------------------------- I. a real compaction ends the rebuild line
  await openSession(large.sessionId, "compaction session");
  const largeId = large.sessionId;
  const eventsBeforeLargeR = (await driver.compactionEvents()).length;
  assert.equal((await driver.invoke(REBUILD_CHANNEL, { sessionId: largeId }))?.accepted, true, "the compaction fixture rebuild is admitted");
  const largeRebuild = await awaitCheckpoint(driver, { sinceIndex: eventsBeforeLargeR, strategy: TASK_FLOW, label: "rebuild before compaction" });
  // A compaction needs history *after* the boundary to summarize, and the
  // runtime keeps a ~22k-token retained tail, so one short turn is not enough:
  // a compression needs the raw history since the rebuild to exceed that tail.
  // Four ~40k-character turns put the cut point well below the end while staying
  // far under the automatic-compaction threshold, so `/compact` is the only
  // compaction in play.
  for (const index of [1, 2, 3, 4]) {
    const requestsBeforeTurn = requests.length;
    await driver.sendPrompt(tailTurn(index));
    await waitFor(
      () => requests.length > requestsBeforeTurn,
      60_000,
      `compaction-fixture turn ${index} reached the model fixture`,
    );
    await driver.waitForIdle(largeId, `compaction-fixture turn ${index} settled`);
  }

  const requestsBeforeCompact = requests.length;
  const eventsBeforeCompact = (await driver.compactionEvents()).length;
  await driver.runSlashCommand("compact");
  const compaction = await awaitManualCompaction(eventsBeforeCompact, "manual /compact", 60_000, () =>
    driver.evaluate(`(() => ({
      composer: document.querySelector('.composer-input')?.textContent ?? null,
      toasts: Array.from(document.querySelectorAll('.toast-message')).map((node) => node.textContent),
      progress: Array.from(document.querySelectorAll('[data-agent-status], .agent-status')).map((node) => node.textContent),
    })())`).then(
      (view) => ({ ...view, requests: requests.length - requestsBeforeCompact }),
      (error) => ({ diagnosticError: String(error) }),
    ));
  const compacted = await driver.sessionDetail(largeId);
  assert.notEqual(compacted.compaction?.id, largeRebuild.mark.id, "the compaction superseded the rebuild checkpoint");
  assert.equal(compacted.compaction?.details?.strategy, "summary", "the newest checkpoint is a real compaction");
  assert.ok(
    requests.length > requestsBeforeCompact,
    "the compaction asked the model for its summary",
  );
  result.phases.compact = {
    mark: compacted.compaction?.id ?? null,
    strategy: compacted.compaction?.details?.strategy ?? null,
    summaryRequests: requests.length - requestsBeforeCompact,
    events: compaction.events,
  };

  const requestsBeforeRefused = requests.length;
  const eventsBeforeRefused = (await driver.compactionEvents()).length;
  const refused = await driver.invoke(UNDO_CHANNEL, { sessionId: largeId });
  assert.equal(refused?.accepted, false, "an undo after a real compaction answers accepted:false");
  await awaitFailedUndo(eventsBeforeRefused, "the post-compaction undo reported a failed context_restore end");
  const stillCompacted = await driver.sessionDetail(largeId);
  assert.equal(stillCompacted.compaction?.id, compacted.compaction?.id, "the refused undo left the compaction checkpoint in place");
  assert.equal(requests.length, requestsBeforeRefused, "the refused post-compaction undo issued no model request");

  // ------------- J. a rebuild after the compaction stays behind the boundary
  // With nothing added since the compaction there is no task flow to fold, and
  // the rebuild says so instead of fabricating a checkpoint.
  const eventsBeforeEmptyR = (await driver.compactionEvents()).length;
  assert.equal(
    (await driver.invoke(REBUILD_CHANNEL, { sessionId: largeId }))?.accepted,
    false,
    "a rebuild with no post-compaction history is refused, not faked",
  );
  const emptyRefusal = (await eventsSince(eventsBeforeEmptyR)).find(
    (event) => event.type === "compaction_end" && event.ok === false && event.strategy === TASK_FLOW,
  );
  assert.ok(emptyRefusal, "the refused rebuild reported its own failed task_flow end");
  const stillCompactedAfterRebuild = await driver.sessionDetail(largeId);
  assert.equal(
    stillCompactedAfterRebuild.compaction?.id,
    compacted.compaction?.id,
    "the refused rebuild wrote no checkpoint",
  );

  // A post-compaction turn is the session's new raw history: its request carries
  // the summary plus that prompt, never the raw the compaction folded.
  const requestsBeforePostCompact = requests.length;
  await driver.sendPrompt("POST-COMPACTION-USER: continue after the compaction.");
  await waitFor(() => requests.length > requestsBeforePostCompact, 60_000, "post-compaction turn reached the model fixture");
  assertNothingBehindTheCompaction(requests[requestsBeforePostCompact], "request after the compaction");
  await driver.waitForIdle(largeId, "post-compaction turn settled");

  const eventsBeforeLargeR2 = (await driver.compactionEvents()).length;
  assert.equal(
    (await driver.invoke(REBUILD_CHANNEL, { sessionId: largeId }))?.accepted,
    true,
    "the post-compaction rebuild is admitted once there is new history",
  );
  const postCompactRebuild = await awaitCheckpoint(driver, {
    sinceIndex: eventsBeforeLargeR2,
    strategy: TASK_FLOW,
    label: "rebuild after the compaction",
  });
  const requestsAfterRebuild = requests.length;
  await driver.sendPrompt("POST-COMPACTION-REBUILD-USER: continue after the rebuild.");
  await waitFor(() => requests.length > requestsAfterRebuild, 60_000, "post-compaction rebuild turn reached the model fixture");
  assertNothingBehindTheCompaction(requests[requestsAfterRebuild], "request after the post-compaction rebuild");
  result.phases.postCompact = {
    refusedEmptyRebuild: emptyRefusal.error?.message ?? null,
    messages: (requests[requestsAfterRebuild].messages ?? []).length,
    rebuildMark: postCompactRebuild.mark.id,
  };

  rendererExceptions.push(...driver.exceptions);
  await driver.stop();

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
    removeTaskflowWorkspace(paths);
  });
