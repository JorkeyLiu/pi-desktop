/**
 * A fresh renderer starts with no run state, so opening a session whose turn
 * the sidecar never stopped must restore that run from the read-only
 * `agent.getStatus` answer BEFORE the opening detail read is issued.
 *
 * Two visible failures hang on the same unknown key:
 *  - `runningSessions[id]`/`isRunning` stay false until the next live event,
 *    so the parent turn reads as ended and `collectDelegationStatuses`
 *    reconstructs every still-running child as `aborted`;
 *  - the cold-read clamp (`coldReadProjectChildPayloads` + the runtime
 *    request-time re-check) sees "not running" and opts into reduced child
 *    payloads, leaving projected rows (`childPayloadProjected`) under a live
 *    turn. A genuinely idle session keeps that optimization; a session whose
 *    run state this renderer already knows costs no status roundtrip.
 *
 * Stale replies never overwrite live truth: a terminal/start/status event, a
 * session switch, a deletion, or a newer overlapping restore that lands
 * while the status read is in flight wins over the reply.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { useAppStore } = await import("../src/stores/app-store.ts");
const { api } = await import("../src/lib/api.ts");
const { MAIN_HISTORY_SCOPE, isProjectedChildMessage } = await import("@pi-desktop/shared");
const { collectDelegationStatuses, subagentOutcome } = await import("../src/lib/subagent-topology.ts");

const stamp = (index) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();

const taskRow = {
  id: "task-1",
  role: "tool",
  toolName: "Task",
  toolCallId: "task-1",
  toolArgs: { prompt: "audit" },
  toolResult: { details: { delegationId: "d1", status: "running" } },
  content: "delegated",
  createdAt: stamp(2),
};

const fullRows = () => [
  { id: "u-1", role: "user", content: "Delegate please", createdAt: stamp(1) },
  { ...taskRow },
  {
    id: "child-a",
    role: "assistant",
    content: "child answer so far",
    thinking: "looking",
    parentToolCallId: "task-1",
    agentName: "code-reviewer",
    createdAt: stamp(3),
  },
];

const reducedRows = () =>
  fullRows().map((row) =>
    row.parentToolCallId
      ? {
          ...row,
          content: "",
          thinking: undefined,
          childPayloadSummary: { hasContent: true, hasThinking: true },
        }
      : row,
  );

const runningStatus = (id, activity) => ({
  status: {
    sessionId: id,
    isRunning: true,
    currentTurnId: "turn-1",
    pendingToolConfirmations: 0,
    ...(activity ? { activity } : {}),
  },
});

function seedStore(ids, extra = {}, sessionFields = {}) {
  const list = Array.isArray(ids) ? ids : [ids];
  useAppStore.setState({
    sessions: list.map((id) => ({
      id,
      title: "Conversation",
      mode: "agent",
      providerId: "p",
      modelId: "m",
      messageCount: 3,
      ...sessionFields,
    })),
    activeSessionId: null,
    messages: [],
    sessionHistory: {},
    transcriptViews: {},
    subagentHistory: {},
    workPanelContexts: {},
    workPanelTabs: [],
    activeWorkPanelTabId: undefined,
    workPanelOpen: false,
    retainedSessionIds: [],
    retainedTranscripts: {},
    sessionMeta: {},
    sessionCompactions: {},
    planningStates: {},
    pendingPlans: {},
    notifications: [],
    sessionOutcomes: {},
    latestTurnResults: {},
    agentStatuses: {},
    runningSessions: {},
    selectingSessionId: undefined,
    isRunning: false,
    page: "chat",
    workspace: null,
    activeProjectPath: undefined,
    draftConfiguration: null,
    navStack: [{ page: "chat", sessionId: list[0] }],
    navIndex: 0,
    providers: [{ id: "p", enabled: true, authKind: "none", models: [{ id: "m" }] }],
    settings: { defaultProviderId: "p", defaultModelId: "m", defaultMode: "agent" },
    ...extra,
  });
}

/**
 * Records every `session.get`; the fake host projects child rows exactly
 * when the renderer opts in, mirroring the ADR 0335 wire shape.
 */
function mockReads(t, id, statusImpl, getSessionImpl) {
  const reads = [];
  const statusCalls = [];
  t.mock.method(api, "getSession", async (sessionId, options) => {
    reads.push({ id: sessionId, options });
    if (getSessionImpl) return getSessionImpl(sessionId, options);
    const projected = options?.projectChildPayloads === true;
    return {
      session: {
        id,
        title: "Conversation",
        messages: projected ? reducedRows() : fullRows(),
        messageStart: 0,
        hasMoreBefore: false,
        messageCount: 3,
        historyScope: MAIN_HISTORY_SCOPE,
      },
    };
  });
  t.mock.method(api, "getStatus", async (sessionId) => {
    statusCalls.push(sessionId);
    return statusImpl(sessionId);
  });
  t.mock.method(api, "pendingInteractive", async () => ({ asks: [], permissions: [] }));
  t.mock.method(api, "listQueuedPrompts", async () => ({ entries: [] }));
  t.mock.method(api, "listSessions", async () => ({ sessions: useAppStore.getState().sessions }));
  t.mock.method(api, "configureSession", async (sessionId) => ({
    session: useAppStore.getState().sessions.find((session) => session.id === sessionId),
  }));
  return { reads, statusCalls };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(condition, label) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (condition()) return;
    await new Promise((done) => setImmediate(done));
  }
  assert.fail(`timed out waiting for ${label}`);
}

const fire = (sessionId, event) =>
  useAppStore.getState().handleAgentEvent({ sessionId, ts: Date.now(), event });

test("reload: a still-running session restores run state and reads full child rows before any live event", async (t) => {
  const id = "reload-running";
  const activity = { phase: "waiting-model", since: Date.now() };
  seedStore(id);
  const { reads, statusCalls } = mockReads(t, id, async () => runningStatus(id, activity));

  await useAppStore.getState().selectSession(id);

  const state = useAppStore.getState();
  assert.deepEqual(statusCalls, [id], "selection spends exactly one status read on the selected session");
  assert.equal(state.runningSessions[id], true, "the restored run is visible in the sidebar run map");
  assert.equal(state.isRunning, true, "the parent turn reads live, not ended");
  assert.deepEqual(state.agentStatuses[id]?.activity, activity, "the restored activity rides along");
  assert.equal(state.agentStatuses[id]?.currentTurnId, "turn-1");

  // Downstream: with the restored parent liveness the running child stays
  // running; the old false derivation aborted it.
  const items = state.messages
    .filter((message) => message.role === "tool")
    .map((message) => ({ kind: "tool", message }));
  const liveOutcome = subagentOutcome(taskRow, collectDelegationStatuses(items, { turnLive: state.isRunning }));
  const deadOutcome = subagentOutcome(taskRow, collectDelegationStatuses(items, { turnLive: false }));
  assert.equal(liveOutcome, "running", "the child is not reconstructed as aborted under a live parent");
  assert.equal(deadOutcome, "aborted", "contrast: the pre-fix false parent aborted the same child");

  // The opening read must not be the reduced-child cold read: knowing the
  // run before issuing it keeps full child rows under the live turn.
  assert.equal(reads.length, 1);
  assert.equal(reads[0].options.projectChildPayloads, undefined, "no projected opt-in for a restored running session");
  const child = state.messages.find((message) => message.id === "child-a");
  assert.equal(child.content, "child answer so far", "live child detail is not replaced by a reduced row");
  assert.equal(isProjectedChildMessage(child), false);
  assert.equal(state.sessionHistory[id]?.childPayloadProjected, undefined, "no projected marker is left on the window");
});

test("reload: a genuinely stopped session stays stopped and keeps the reduced cold read", async (t) => {
  const id = "reload-idle";
  seedStore(id);
  const { reads, statusCalls } = mockReads(t, id, async () => ({
    status: { sessionId: id, isRunning: false, pendingToolConfirmations: 0 },
  }));

  await useAppStore.getState().selectSession(id);

  const state = useAppStore.getState();
  assert.deepEqual(statusCalls, [id]);
  assert.equal(state.runningSessions[id], false, "an idle answer never flips a stopped session to running");
  assert.equal(state.isRunning, false);
  assert.equal(state.agentStatuses[id], undefined, "an idle answer carries no stale activity");
  assert.equal(reads[0].options.projectChildPayloads, true, "the idle cold optimization is preserved");
  const child = state.messages.find((message) => message.id === "child-a");
  assert.equal(isProjectedChildMessage(child), true, "the idle read really did project");
  assert.equal(state.sessionHistory[id]?.childPayloadProjected, true);
});

test("known run state costs no status roundtrip and still drives the cold-read clamp", async (t) => {
  const id = "reload-known-idle";
  seedStore(id, { runningSessions: { [id]: false } });
  const { reads, statusCalls } = mockReads(t, id, async () => {
    throw new Error("status must not be read when the renderer already knows");
  });
  await useAppStore.getState().selectSession(id);
  assert.deepEqual(statusCalls, [], "known-idle selection spends no status read");
  assert.equal(reads[0].options.projectChildPayloads, true, "known idle keeps the projected read");

  const runningId = "reload-known-running";
  seedStore([runningId], { runningSessions: { [runningId]: true } });
  const second = mockReads(t, runningId, async () => {
    throw new Error("status must not be read when the renderer already knows");
  });
  await useAppStore.getState().selectSession(runningId);
  assert.deepEqual(second.statusCalls, [], "known-running selection spends no status read");
  assert.equal(second.reads[0].options.projectChildPayloads, undefined, "known running reads full rows");
  assert.equal(useAppStore.getState().isRunning, true);
});

test("a terminal event landing during the status read beats a stale running reply", async (t) => {
  const id = "reload-terminal-race";
  seedStore(id);
  const gate = deferred();
  const { statusCalls } = mockReads(t, id, () => gate.promise);

  const opening = useAppStore.getState().selectSession(id);
  await waitFor(() => statusCalls.length === 1, "the status read to be issued");
  fire(id, { type: "agent_end" });
  gate.resolve(runningStatus(id));
  await opening;

  const state = useAppStore.getState();
  assert.equal(state.runningSessions[id], false, "the live terminal event is not resurrected by the stale reply");
  assert.equal(state.isRunning, false);
  assert.equal(state.agentStatuses[id], undefined);
});

test("a new run landing during the status read beats a stale idle reply", async (t) => {
  const id = "reload-new-run-race";
  seedStore(id);
  const gate = deferred();
  const { statusCalls } = mockReads(t, id, () => gate.promise);

  const opening = useAppStore.getState().selectSession(id);
  await waitFor(() => statusCalls.length === 1, "the status read to be issued");
  fire(id, { type: "agent_start" });
  gate.resolve({ status: { sessionId: id, isRunning: false, pendingToolConfirmations: 0 } });
  await opening;

  const state = useAppStore.getState();
  assert.equal(state.runningSessions[id], true, "the live start is not cleared by the stale idle reply");
  assert.equal(state.isRunning, true);
});

test("a live status event during the read keeps its activity while the reply restores the run flag", async (t) => {
  const id = "reload-live-activity";
  seedStore(id);
  const gate = deferred();
  const { statusCalls } = mockReads(t, id, () => gate.promise);
  const liveActivity = { phase: "compacting", since: Date.now(), reason: "manual" };

  const opening = useAppStore.getState().selectSession(id);
  await waitFor(() => statusCalls.length === 1, "the status read to be issued");
  fire(id, {
    type: "status",
    status: { sessionId: id, isRunning: true, currentTurnId: "turn-live", pendingToolConfirmations: 0, activity: liveActivity },
  });
  gate.resolve(runningStatus(id, { phase: "starting", since: Date.now() }));
  await opening;

  const state = useAppStore.getState();
  assert.equal(state.runningSessions[id], true, "the reply still restores the run flag the status event does not carry");
  assert.deepEqual(state.agentStatuses[id]?.activity, liveActivity, "the older reply activity never overwrites the live one");
  assert.equal(state.agentStatuses[id]?.currentTurnId, "turn-live");
});

test("switching away during the read applies the run to the background session only", async (t) => {
  const first = "reload-switch-a";
  const second = "reload-switch-b";
  seedStore([first, second]);
  const gate = deferred();
  const { statusCalls } = mockReads(t, first, async (sessionId) =>
    sessionId === first ? gate.promise : { status: { sessionId, isRunning: false, pendingToolConfirmations: 0 } },
  );

  const openingFirst = useAppStore.getState().selectSession(first);
  await waitFor(() => statusCalls.includes(first), "the first status read to be issued");
  await useAppStore.getState().selectSession(second);
  gate.resolve(runningStatus(first));
  await openingFirst;

  const state = useAppStore.getState();
  assert.equal(state.activeSessionId, second);
  assert.equal(state.isRunning, false, "the stale selection never flips the visible session's run flag");
  assert.equal(state.runningSessions[first], true, "the background session still learns its true run state");
  assert.equal(state.runningSessions[second], false);
});

test("a reply for a session deleted during the read does not resurrect its run entry", async (t) => {
  const id = "reload-deleted-race";
  seedStore(id);
  const gate = deferred();
  const { statusCalls } = mockReads(t, id, () => gate.promise);

  const opening = useAppStore.getState().selectSession(id);
  await waitFor(() => statusCalls.length === 1, "the status read to be issued");
  // Mirror the project slice's deletion commit for this session's run state.
  useAppStore.setState((state) => {
    const runningSessions = { ...state.runningSessions };
    delete runningSessions[id];
    const agentStatuses = { ...state.agentStatuses };
    delete agentStatuses[id];
    return {
      sessions: state.sessions.filter((session) => session.id !== id),
      runningSessions,
      agentStatuses,
      selectingSessionId: undefined,
    };
  });
  gate.resolve(runningStatus(id));
  await opening;

  const state = useAppStore.getState();
  assert.equal(state.sessions.some((session) => session.id === id), false);
  assert.equal(state.runningSessions[id], undefined, "no run entry is resurrected for a deleted session");
  assert.equal(state.agentStatuses[id], undefined);
});

test("an older overlapping restore never overwrites a newer selection's answer", async (t) => {
  const id = "reload-overlap-race";
  seedStore(id);
  const gate = deferred();
  let calls = 0;
  const { statusCalls } = mockReads(t, id, async () => {
    calls += 1;
    return calls === 1 ? gate.promise : runningStatus(id);
  });

  const openingFirst = useAppStore.getState().selectSession(id);
  await waitFor(() => statusCalls.length === 1, "the first status read to be issued");
  await useAppStore.getState().selectSession(id);
  assert.equal(useAppStore.getState().runningSessions[id], true, "the newer restore already applied");
  gate.resolve({ status: { sessionId: id, isRunning: false, pendingToolConfirmations: 0 } });
  await openingFirst;

  const state = useAppStore.getState();
  assert.equal(state.runningSessions[id], true, "the superseded reply is ignored entirely");
  assert.equal(state.isRunning, true);
});

test("a failed status read is diagnosable without error details and selection still lands a full read", async (t) => {
  const id = "reload-status-error";
  seedStore(id);
  const logged = [];
  t.mock.method(console, "error", (...args) => {
    logged.push(args);
  });
  const { reads } = mockReads(t, id, async () => {
    throw Object.assign(new Error("sidecar unavailable"), {
      code: "UNAVAILABLE",
      details: { secret: "hunter2-secret" },
    });
  });

  await useAppStore.getState().selectSession(id);

  const state = useAppStore.getState();
  assert.equal(state.activeSessionId, id, "selection still lands");
  assert.equal(state.messages.length, 3, "the transcript still opens");
  assert.equal(state.runningSessions[id], undefined, "no guessed run state is written");
  assert.equal(state.isRunning, false);
  assert.equal(
    reads[0].options.projectChildPayloads,
    undefined,
    "still-unknown run state takes the safe full read, preserving the cold optimization only for known idle",
  );
  const failures = logged.filter((args) => String(args[0]).includes("running status restore failed"));
  assert.equal(failures.length, 1, "the rejected read is reported exactly once");
  const rendered = JSON.stringify(failures);
  assert.match(rendered, new RegExp(id));
  assert.match(rendered, /UNAVAILABLE/);
  assert.match(rendered, /sidecar unavailable/);
  assert.equal(rendered.includes("hunter2-secret"), false, "error details never reach the log");
});

test("a newer live idle status defeats a stale running reply (and vice versa)", async (t) => {
  const idleId = "reload-live-idle-wins";
  seedStore(idleId);
  const idleGate = deferred();
  const first = mockReads(t, idleId, () => idleGate.promise);
  const openingIdle = useAppStore.getState().selectSession(idleId);
  await waitFor(() => first.statusCalls.length === 1, "the status read to be issued");
  fire(idleId, {
    type: "status",
    status: { sessionId: idleId, isRunning: false, pendingToolConfirmations: 0 },
  });
  idleGate.resolve(runningStatus(idleId));
  await openingIdle;
  let state = useAppStore.getState();
  assert.equal(state.runningSessions[idleId], false, "the live idle status, not the stale running reply, sets the run flag");
  assert.equal(state.isRunning, false);
  assert.equal(state.agentStatuses[idleId]?.isRunning, false, "the live status object is kept");

  const runningId = "reload-live-running-wins";
  seedStore(runningId);
  const runningGate = deferred();
  const second = mockReads(t, runningId, () => runningGate.promise);
  const liveActivity = { phase: "waiting-model", since: Date.now() };
  const openingRunning = useAppStore.getState().selectSession(runningId);
  await waitFor(() => second.statusCalls.length === 1, "the second status read to be issued");
  fire(runningId, {
    type: "status",
    status: { sessionId: runningId, isRunning: true, currentTurnId: "turn-live", pendingToolConfirmations: 0, activity: liveActivity },
  });
  runningGate.resolve({ status: { sessionId: runningId, isRunning: false, pendingToolConfirmations: 0 } });
  await openingRunning;
  state = useAppStore.getState();
  assert.equal(state.runningSessions[runningId], true, "the live running status defeats the stale idle reply");
  assert.equal(state.isRunning, true);
  assert.deepEqual(state.agentStatuses[runningId]?.activity, liveActivity);
});

test("selection waits at most the UI budget, then a still-valid late reply restores the run", async (t) => {
  const id = "reload-budget-race";
  seedStore(id);
  const gate = deferred();
  const { reads, statusCalls } = mockReads(t, id, () => gate.promise);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clearTimeoutCalls = 0;
  const realClearTimeout = globalThis.clearTimeout;
  globalThis.clearTimeout = (...args) => {
    clearTimeoutCalls += 1;
    return realClearTimeout(...args);
  };
  try {
    const opening = useAppStore.getState().selectSession(id);
    await waitFor(() => statusCalls.length === 1, "the status read to be issued");
    assert.equal(reads.length, 0, "no detail read is issued while the bounded wait is pending");
    t.mock.timers.tick(250);
    await opening;
    const opened = useAppStore.getState();
    assert.equal(opened.activeSessionId, id, "selection proceeded at the budget instead of stalling");
    assert.equal(reads.length, 1);
    assert.equal(reads[0].options.projectChildPayloads, undefined, "unknown run state takes the safe full read");
    assert.equal(opened.runningSessions[id], undefined, "the late reply has not landed yet");
    assert.ok(clearTimeoutCalls >= 1, "the budget timer is cleaned up when the wait settles");
    gate.resolve(runningStatus(id, { phase: "waiting-model", since: Date.now() }));
    await waitFor(() => useAppStore.getState().runningSessions[id] === true, "the late reply to restore the run");
    const restored = useAppStore.getState();
    assert.equal(restored.isRunning, true, "the still-valid late reply restores the visible run state");
    assert.equal(restored.agentStatuses[id]?.currentTurnId, "turn-1");
    t.mock.timers.tick(60_000);
    assert.equal(useAppStore.getState().runningSessions[id], true, "no stray timer reapplies or clears state");
  } finally {
    globalThis.clearTimeout = realClearTimeout;
    t.mock.timers.reset();
  }
});

test("a remote session restores through the same status read", async (t) => {
  const id = "remote:host-1:session-1";
  seedStore(id, {}, { source: "remote" });
  const { reads, statusCalls } = mockReads(t, id, async () => runningStatus(id));

  await useAppStore.getState().selectSession(id);

  const state = useAppStore.getState();
  assert.deepEqual(statusCalls, [id], "the store passes the remote id unchanged to api.getStatus (bare string arg)");
  assert.equal(state.runningSessions[id], true);
  assert.equal(state.isRunning, true);
  assert.equal(reads[0].options.projectChildPayloads, undefined, "remote reads never take the local projected opt-in");
});

test("hover prefetch spends no status read and never previews projected rows for a restored running session", async (t) => {
  const id = "reload-prefetch-preview";
  seedStore(id);
  const detailGate = deferred();
  const { reads, statusCalls } = mockReads(t, id, async () => runningStatus(id), async (sessionId, options) => {
    if (options?.projectChildPayloads === true) {
      return {
        session: {
          id,
          title: "Conversation",
          messages: reducedRows(),
          messageStart: 0,
          hasMoreBefore: false,
          messageCount: 3,
          historyScope: MAIN_HISTORY_SCOPE,
        },
      };
    }
    await detailGate.promise;
    return {
      session: {
        id,
        title: "Conversation",
        messages: fullRows(),
        messageStart: 0,
        hasMoreBefore: false,
        messageCount: 3,
        historyScope: MAIN_HISTORY_SCOPE,
      },
    };
  });

  await useAppStore.getState().prefetchSession(id);
  assert.deepEqual(statusCalls, [], "hover spends no status read");
  assert.equal(reads[0].options.projectChildPayloads, true, "hover keeps the cheap projected read");

  const opening = useAppStore.getState().selectSession(id);
  await waitFor(() => reads.length === 2, "the selection detail read to be issued");
  const previewing = useAppStore.getState();
  assert.equal(
    previewing.messages.some((message) => isProjectedChildMessage(message)),
    false,
    "the projected hover cache is not committed as a preview under a running session",
  );
  assert.equal(reads[1].options.projectChildPayloads, undefined, "the real selection reads full rows when running");
  detailGate.resolve();
  await opening;

  const state = useAppStore.getState();
  assert.deepEqual(statusCalls, [id], "exactly one status read, spent at selection");
  assert.equal(state.isRunning, true);
  const child = state.messages.find((message) => message.id === "child-a");
  assert.equal(child.content, "child answer so far", "the full read replaced the hover cache");
  assert.equal(isProjectedChildMessage(child), false);
  assert.equal(state.sessionHistory[id]?.childPayloadProjected, undefined, "no projected marker survives selection");
});
test("empty-window reread rechecks run state: still unknown at reread takes the full read, never projected under running", async (t) => {
  const id = "reload-reread-unknown";
  seedStore(id);
  t.mock.method(console, "error", () => {});
  let calls = 0;
  const { reads, statusCalls } = mockReads(
    t,
    id,
    async () => {
      throw Object.assign(new Error("sidecar unavailable"), { code: "UNAVAILABLE" });
    },
    async (sessionId, options) => {
      calls += 1;
      if (calls === 1) {
        return { session: { id, title: "Conversation", messages: [], messageStart: 0, hasMoreBefore: false, messageCount: 3 } };
      }
      fire(id, { type: "agent_start" });
      const projected = options?.projectChildPayloads === true;
      return {
        session: {
          id,
          title: "Conversation",
          messages: projected ? reducedRows() : fullRows(),
          messageStart: 0,
          hasMoreBefore: false,
          messageCount: 3,
          historyScope: MAIN_HISTORY_SCOPE,
        },
      };
    },
  );
  await useAppStore.getState().selectSession(id);
  const state = useAppStore.getState();
  assert.deepEqual(statusCalls, [id], "status was unknown at the opening read (read failed)");
  assert.equal(reads.length, 2, "the empty first read triggers exactly one reread");
  assert.equal(reads[0].options.projectChildPayloads, undefined, "unknown run state takes the safe full opening read");
  assert.equal(reads[1].options.projectChildPayloads, undefined, "reread rechecks at reread time: still-unknown (or running) never opts into projected rows");
  assert.equal(state.runningSessions[id], true, "the run that landed during the reread is known by commit time");
  assert.equal(state.isRunning, true);
  const child = state.messages.find((message) => message.id === "child-a");
  assert.equal(child?.content, "child answer so far", "committed child rows are full, not projected under running");
  assert.equal(isProjectedChildMessage(child), false);
  assert.equal(state.sessionHistory[id]?.childPayloadProjected, undefined, "no projected marker is left on the window");
});

test("empty-window recovery never commits a projected cache under a running session", async (t) => {
  const id = "reload-reread-recovered";
  seedStore(id);
  t.mock.method(console, "error", () => {});
  let calls = 0;
  const { reads } = mockReads(
    t,
    id,
    async () => {
      throw Object.assign(new Error("sidecar unavailable"), { code: "UNAVAILABLE" });
    },
    async (sessionId, options) => {
      calls += 1;
      if (calls === 1) {
        return {
          session: {
            id,
            title: "Conversation",
            messages: reducedRows(),
            messageStart: 0,
            hasMoreBefore: false,
            messageCount: 3,
            historyScope: MAIN_HISTORY_SCOPE,
          },
        };
      }
      if (calls === 2) {
        fire(id, { type: "agent_start" });
        return { session: { id, title: "Conversation", messages: [], messageStart: 0, hasMoreBefore: false, messageCount: 3 } };
      }
      return { session: { id, title: "Conversation", messages: [], messageStart: 0, hasMoreBefore: false, messageCount: 3 } };
    },
  );
  await useAppStore.getState().prefetchSession(id);
  await useAppStore.getState().selectSession(id);
  const state = useAppStore.getState();
  assert.equal(reads.length, 3, "prefetch + opening + reread");
  assert.equal(reads[2].options.projectChildPayloads, undefined, "reread takes no projected opt-in once running is known/unknown");
  assert.equal(state.runningSessions[id], true);
  assert.equal(state.messages.some((message) => isProjectedChildMessage(message)), false, "neither the retained preview nor the recovered commit lands projected rows under running");
});

test("known-idle empty-window reread keeps the projected cold read", async (t) => {
  const id = "reload-reread-known-idle";
  seedStore(id);
  let calls = 0;
  const { reads } = mockReads(
    t,
    id,
    async () => ({ status: { sessionId: id, isRunning: false, pendingToolConfirmations: 0 } }),
    async (sessionId, options) => {
      calls += 1;
      if (calls === 1) {
        return { session: { id, title: "Conversation", messages: [], messageStart: 0, hasMoreBefore: false, messageCount: 3 } };
      }
      const projected = options?.projectChildPayloads === true;
      return {
        session: {
          id,
          title: "Conversation",
          messages: projected ? reducedRows() : fullRows(),
          messageStart: 0,
          hasMoreBefore: false,
          messageCount: 3,
          historyScope: MAIN_HISTORY_SCOPE,
        },
      };
    },
  );
  await useAppStore.getState().selectSession(id);
  const state = useAppStore.getState();
  assert.equal(reads.length, 2);
  assert.equal(state.runningSessions[id], false, "known idle at reread time");
  assert.equal(reads[1].options.projectChildPayloads, true, "known idle keeps the reread projection optimization");
  const child = state.messages.find((message) => message.id === "child-a");
  assert.equal(isProjectedChildMessage(child), true, "the idle reread really did project");
  assert.equal(state.sessionHistory[id]?.childPayloadProjected, true);
});

test("reload: an idle answer carrying an authoritative empty executing set keeps it", async (t) => {
  const id = "reload-idle-executing-empty";
  seedStore(id);
  mockReads(t, id, async () => ({
    status: { sessionId: id, isRunning: false, pendingToolConfirmations: 0, executingDelegationIds: [] },
  }));
  await useAppStore.getState().selectSession(id);
  const state = useAppStore.getState();
  assert.equal(state.runningSessions[id], false);
  assert.deepEqual(state.agentStatuses[id]?.executingDelegationIds, [], "authoritative [] is preserved, not deleted as unknown");
});

test("reload: an idle parent answer naming an executing leaf keeps the leaf authority", async (t) => {
  const id = "reload-idle-executing-leaf";
  seedStore(id);
  mockReads(t, id, async () => ({
    status: { sessionId: id, isRunning: false, pendingToolConfirmations: 0, executingDelegationIds: ["d-leaf"] },
  }));
  await useAppStore.getState().selectSession(id);
  const state = useAppStore.getState();
  assert.equal(state.runningSessions[id], false, "the parent turn itself is idle");
  assert.deepEqual(state.agentStatuses[id]?.executingDelegationIds, ["d-leaf"], "the independently resumed leaf stays known-executing");
});
