/**
 * One animation frame carries several streaming targets. The renderer applies
 * them in a single transcript publication (and one projection) instead of one
 * commit per target, while keeping the coalescing, ordering, background-cache,
 * and terminal-flush semantics the frame batcher already provided.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createEventsSlice } = await import(
  "../src/stores/slices/events-slice.ts"
);
const { createSessionRuntime } = await import(
  "../src/stores/runtime/session-runtime.ts"
);
const helpers = await import("../src/stores/helpers/store-helpers.ts");

const AT = "2026-09-01T00:00:00.000Z";
const AT_MS = Date.parse(AT);

const message = (id, overrides = {}) => ({
  id,
  role: "assistant",
  content: id,
  createdAt: AT,
  ...overrides,
});
const streaming = (id) => message(id, { content: "", status: "streaming" });

const update = (sessionId, id, deltaText) => ({
  sessionId,
  ts: AT_MS,
  event: {
    type: "message_update",
    stream: "delta",
    deltaText,
    message: streaming(id),
  },
});
const toolUpdate = (sessionId, toolCallId, partialResult) => ({
  sessionId,
  ts: AT_MS,
  event: { type: "tool_update", toolCallId, partialResult },
});

function baseState(overrides = {}) {
  return {
    refreshQueuedPrompts: async () => {},
    refreshSessions: async () => {},
    showToast: () => {},
    activeSessionId: "active",
    messages: [],
    sessions: [],
    sessionMeta: {},
    sessionTodos: {},
    runningSessions: {},
    retainedSessionIds: ["active"],
    retainedTranscripts: {},
    agentStatuses: {},
    sessionOutcomes: {},
    latestTurnResults: {},
    pendingContextRebuilds: {},
    // Production initial state (initial-state.ts) always initializes these
    // records; events-slice reads `handoffActivities[sessionId]` unguarded.
    handoffActivities: {},
    handoffClosedRuns: {},
    pendingPlans: {},
    planCheckpoints: {},
    planningStates: {},
    pendingPermissions: {},
    pendingAsks: {},
    retainedTranscripts: {},
    sessionHistory: {},
    sessionCompactions: {},
    isRunning: false,
    ...overrides,
  };
}

/** Manual frame queue: one drain is one animation frame. */
function withFrames(run) {
  const originalRequest = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const pending = new Map();
  let handle = 0;
  globalThis.requestAnimationFrame = (callback) => {
    pending.set((handle += 1), callback);
    return handle;
  };
  globalThis.cancelAnimationFrame = (id) => pending.delete(id);
  const flush = () => {
    const callbacks = [...pending.values()];
    pending.clear();
    callbacks.forEach((callback) => callback(0));
  };
  try {
    return run(flush);
  } finally {
    if (originalRequest) globalThis.requestAnimationFrame = originalRequest;
    else delete globalThis.requestAnimationFrame;
    if (originalCancel) globalThis.cancelAnimationFrame = originalCancel;
    else delete globalThis.cancelAnimationFrame;
  }
}

/**
 * Zustand-shaped store with the production projection subscriber at the
 * publication boundary, counting the work this change targets.
 */
function harness(initial) {
  let runtime;
  let state = initial;
  const counters = { commits: 0, messageCommits: 0, projectionWrites: 0 };
  const messageHistory = [];
  const access = {
    get: () => state,
    set: (update_) => {
      const previous = state;
      const patch = typeof update_ === "function" ? update_(state) : update_;
      if (!patch || patch === state) return;
      state = { ...state, ...patch };
      counters.commits += 1;
      if (state.messages !== previous.messages) {
        counters.messageCommits += 1;
        messageHistory.push(state.messages);
      }
      const id = state.activeSessionId;
      const cachedBefore = id ? runtime.sessionTranscriptCache.get(id) : undefined;
      runtime.syncTranscriptProjection(state, previous);
      if (id && runtime.sessionTranscriptCache.get(id) !== cachedBefore) {
        counters.projectionWrites += 1;
      }
    },
  };
  runtime = createSessionRuntime(access);
  const events = createEventsSlice({
    ...access,
    runtime,
    withoutRecordKey: helpers.withoutRecordKey,
    openPlanArtifact: () => {},
    notifyInteractivePrompt: () => {},
    flushPendingSessionConfiguration: async () => {},
    assistantErrorMessage: helpers.assistantErrorMessage,
    withCompactionMark: helpers.withCompactionMark,
  });
  state = { ...state, ...events };
  return {
    get: access.get,
    set: access.set,
    runtime,
    counters,
    messageHistory,
  };
}

function resetCounters(counters) {
  counters.commits = 0;
  counters.messageCommits = 0;
  counters.projectionWrites = 0;
}

test("three stream targets in one frame publish one transcript commit", () =>
  withFrames((flush) => {
    const history = Array.from({ length: 40 }, (_, index) => message(`row-${index}`));
    const h = harness(baseState({ messages: history }));
    h.runtime.cacheSessionTranscript("active", history);
    resetCounters(h.counters);

    for (const id of ["lane-a", "lane-b", "lane-c"]) {
      h.get().handleAgentEvent(update("active", id, id));
    }
    flush();

    assert.equal(h.counters.messageCommits, 1, "one frame publishes one transcript");
    assert.equal(h.counters.projectionWrites, 1, "the projection follows that publication");
    // The message commit plus the pane projection commit it triggers.
    assert.equal(h.counters.commits, 2);
    const rows = h.get().messages;
    assert.deepEqual(
      rows.slice(history.length).map((row) => [row.id, row.content]),
      [["lane-a", "lane-a"], ["lane-b", "lane-b"], ["lane-c", "lane-c"]],
      "first-enqueue order survives the single commit",
    );
    assert.equal(h.runtime.sessionTranscriptCache.get("active"), rows);
  }));

test("repeated deltas on one target keep coalescing into one commit", () =>
  withFrames((flush) => {
    const h = harness(baseState({ messages: [streaming("lane")] }));
    h.runtime.cacheSessionTranscript("active", h.get().messages);
    resetCounters(h.counters);

    for (const text of ["a", "b", "c"]) {
      h.get().handleAgentEvent(update("active", "lane", text));
    }
    flush();

    assert.equal(h.counters.messageCommits, 1);
    assert.equal(h.counters.projectionWrites, 1);
    assert.equal(h.get().messages[0].content, "abc");
  }));

test("a frame with nothing to apply publishes nothing", () =>
  withFrames((flush) => {
    const settled = message("call-1", {
      role: "tool",
      toolCallId: "call-1",
      toolStatus: "success",
      content: "done",
    });
    const h = harness(baseState({ messages: [settled] }));
    const before = h.get().messages;
    resetCounters(h.counters);

    h.get().handleAgentEvent(toolUpdate("active", "call-1", "ignored"));
    h.get().handleAgentEvent({
      sessionId: "active",
      ts: AT_MS,
      event: { type: "tool_update", toolCallId: "call-1", partialResult: undefined },
    });
    flush();

    assert.equal(h.counters.commits, 0);
    assert.equal(h.get().messages, before, "no replacement is fabricated");
    assert.equal(h.get().messages[0].content, "done");
  }));

test("a terminal message end applies after the frame's stream updates", () =>
  withFrames((flush) => {
    const h = harness(baseState({ messages: [streaming("answer")] }));
    h.runtime.cacheSessionTranscript("active", h.get().messages);
    resetCounters(h.counters);

    h.get().handleAgentEvent(update("active", "answer", "partial"));
    assert.equal(h.counters.messageCommits, 0, "the frame stays pending");
    h.get().handleAgentEvent({
      sessionId: "active",
      ts: AT_MS,
      event: {
        type: "message_end",
        message: message("answer", { content: "final", status: "complete" }),
      },
    });

    assert.equal(h.counters.messageCommits, 2, "flush, then the settled row");
    assert.equal(h.counters.projectionWrites, 2);
    assert.equal(
      h.messageHistory[0][0].content,
      "partial",
      "the pending delta reaches the transcript first",
    );
    assert.equal(h.messageHistory[1][0].content, "final");
    assert.equal(h.get().messages[0].content, "final");
    assert.equal(h.get().messages[0].status, "complete");
  }));

test("agent end also flushes the frame it interrupts", () =>
  withFrames((flush) => {
    const h = harness(baseState({ messages: [streaming("answer")], isRunning: true }));
    resetCounters(h.counters);

    h.get().handleAgentEvent(update("active", "answer", "late"));
    h.get().handleAgentEvent({ sessionId: "active", ts: AT_MS, event: { type: "agent_end" } });

    assert.equal(h.get().isRunning, false);
    assert.equal(h.get().messages[0].content, "late");
    assert.equal(h.counters.messageCommits, 1, "the only transcript change is the delta");
  }));

test("background streams with several targets only update their own caches", () =>
  withFrames((flush) => {
    const activeRow = streaming("active-row");
    const h = harness(baseState({ messages: [activeRow], retainedSessionIds: ["active"] }));
    const before = h.get().messages;
    const workerA = [streaming("a-1"), streaming("a-2")];
    const workerB = [streaming("b-1")];
    h.runtime.cacheSessionTranscript("worker-a", workerA);
    h.runtime.cacheSessionTranscript("worker-b", workerB);
    resetCounters(h.counters);

    h.get().handleAgentEvent(update("worker-a", "a-1", "A1"));
    h.get().handleAgentEvent(update("worker-b", "b-1", "B1"));
    h.get().handleAgentEvent(update("worker-a", "a-2", "A2"));
    flush();

    assert.equal(h.counters.commits, 0, "a background frame does not publish");
    assert.equal(h.get().messages, before)
    const cachedA = h.runtime.sessionTranscriptCache.get("worker-a");
    const cachedB = h.runtime.sessionTranscriptCache.get("worker-b");
    assert.equal(cachedA[0].content, "A1");
    assert.equal(cachedA[1].content, "A2");
    assert.equal(cachedB[0].content, "B1");
    assert.ok(h.runtime.liveSessionTranscripts.has("worker-a"));
    assert.ok(h.runtime.liveSessionTranscripts.has("worker-b"));
  }));

test("one frame can mix an active target with background targets", () =>
  withFrames((flush) => {
    const h = harness(baseState({ messages: [streaming("active-row")] }));
    h.runtime.cacheSessionTranscript("active", h.get().messages);
    h.runtime.cacheSessionTranscript("worker", [streaming("worker-row")]);
    resetCounters(h.counters);

    h.get().handleAgentEvent(update("worker", "worker-row", "w"));
    h.get().handleAgentEvent(update("active", "active-row", "v"));
    h.get().handleAgentEvent(update("worker", "worker-row", "2"));
    flush();

    assert.equal(h.counters.messageCommits, 1);
    assert.equal(h.counters.projectionWrites, 1);
    assert.equal(h.get().messages[0].content, "v");
    assert.equal(h.runtime.sessionTranscriptCache.get("worker")[0].content, "w2");
  }));

test("tool partial results rewrite only the running rows in one commit", () =>
  withFrames((flush) => {
    const running = {
      id: "call-1",
      role: "tool",
      toolCallId: "call-1",
      toolStatus: "running",
      content: "",
      createdAt: AT,
    };
    const settled = { ...running, id: "call-1-settled", toolStatus: "success", content: "done" };
    const h = harness(baseState({ messages: [running, message("tail"), settled] }));
    resetCounters(h.counters);

    h.get().handleAgentEvent(toolUpdate("active", "call-1", { progress: 30 }));
    h.get().handleAgentEvent(toolUpdate("active", "call-1", { progress: 60 }));
    flush();

    assert.equal(h.counters.messageCommits, 1);
    const rows = h.get().messages;
    assert.equal(rows[0].toolStatus, "running");
    assert.equal(typeof rows[0].content, "string");
    assert.ok(rows[0].content.length > 0);
    assert.equal(rows[0].toolResult.progress, 60);
    assert.equal(rows[2].content, "done", "a settled row is never rewritten");
    assert.equal(rows[1].id, "tail");
  }));
