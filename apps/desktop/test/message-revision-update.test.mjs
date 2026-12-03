import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { createEventPersistence } = await import(
  "../electron/main/runtime/event-persistence.ts"
);
const { PersistenceOutbox } = await import(
  "../electron/main/persistence-outbox.ts"
);
const { createSessionRuntime } = await import(
  "../src/stores/runtime/session-runtime.ts"
);
const { createEventsSlice } = await import(
  "../src/stores/slices/events-slice.ts"
);

const SESSION = "revision-session";
const OTHER = "other-session";
const STAMP = "2026-10-14T00:00:00.000Z";

const user = (id, overrides = {}) => ({
  id,
  role: "user",
  content: id,
  createdAt: STAMP,
  status: "complete",
  ...overrides,
});
const answer = (overrides = {}) => ({
  id: "finished-answer",
  role: "assistant",
  content: "The finished answer",
  createdAt: STAMP,
  status: "complete",
  ...overrides,
});

/**
 * Drive the real archive producer with a real persistence outbox, then feed the
 * event it emitted into the real renderer event slice. Only the Host RPC is
 * mocked: it is the external boundary that owns the revision archive.
 */
async function archiveAfterTurn(root, t) {
  const dataDir = await mkdtemp(join(tmpdir(), "pi-revision-event-"));
  t.after(async () => {
    outbox.dispose();
  });

  const emitted = [];
  const appended = [];
  const warnings = [];
  const host = {
    isAvailable: () => true,
    async call(method, params) {
      if (method === "session.appendMessage") {
        appended.push(params.message);
        return {};
      }
      if (method === "session.saveActiveRevision") {
        // The production archive waits for the outbox before asking the host
        // to stamp the root; this hook is the mocked external archive itself.
        return { saved: { root } };
      }
      throw new Error(`unexpected host call ${method}`);
    },
  };
  const outbox = new PersistenceOutbox(dataDir, () => undefined);
  const checkpointer = {
    observe() {},
    flush: async () => {},
    settleIf() {},
    dispose() {},
  };
  const persistence = createEventPersistence({
    runtimeState: { host },
    steeringReplies: new Set(),
    activeTurns: new Map([[SESSION, "completed-turn"]]),
    activeToolCalls: new Map(),
    activeToolCallKey: (sessionId, toolCallId) => `${sessionId}:${toolCallId}`,
    inflightCheckpointer: checkpointer,
    persistenceOutbox: outbox,
    addActiveTurnUsage() {},
    logger: { app(_area, level, event, data) {
      if (level === "warn") warnings.push({ event, data });
    } },
    finishTurn: async () => {},
    isStaleTerminalEvent: () => false,
    emitAgentEvent: (envelope) => emitted.push(envelope),
  });

  persistence.persistAgentEvent({
    sessionId: SESSION,
    turnId: "completed-turn",
    ts: 1,
    event: { type: "message_end", message: user("recent-user") },
  });
  persistence.persistAgentEvent({
    sessionId: SESSION,
    turnId: "completed-turn",
    ts: 2,
    event: { type: "message_end", message: answer() },
  });
  persistence.persistAgentEvent({
    sessionId: SESSION,
    turnId: "completed-turn",
    ts: 3,
    event: { type: "agent_end", messageIds: ["finished-answer"] },
  });
  await persistence.flush();
  assert.deepEqual(warnings, [], "the archive path completed without warnings");
  assert.equal(emitted.length, 1, "the archive publishes exactly one event");
  return emitted[0];
}

function renderer({ activeId, activeMessages, sessionMessages, running = false }) {
  let runtime;
  let state = {
    activeSessionId: activeId,
    messages: activeMessages,
    retainedSessionIds: activeId === SESSION ? [SESSION] : [activeId, SESSION],
    retainedTranscripts: { [activeId]: activeMessages },
    runningSessions: { [SESSION]: running },
    sessionHistory: {},
  };
  if (activeId !== SESSION) {
    state.retainedTranscripts[SESSION] = sessionMessages;
  }
  const access = {
    get: () => state,
    set: (patch) => {
      const previous = state;
      const next = typeof patch === "function" ? patch(state) : patch;
      if (next === state) return;
      state = { ...state, ...next };
      runtime?.syncTranscriptProjection(state, previous);
    },
  };
  runtime = createSessionRuntime(access);
  runtime.cacheSessionTranscript(activeId, activeMessages);
  if (activeId !== SESSION) runtime.cacheSessionTranscript(SESSION, sessionMessages);
  Object.assign(state, createEventsSlice({ ...access, runtime }));
  return {
    handle: (envelope) => state.handleAgentEvent(envelope),
    state: () => state,
    runtime,
  };
}

test("a late archive for a root outside the bounded window does not append it", async (t) => {
  const root = user("old-root", {
    content: "the original prompt",
    revisionRootId: "revision-family",
    revisionCount: 2,
    activeRevision: 2,
  });
  const envelope = await archiveAfterTurn(root, t);
  const visible = [user("recent-user"), answer()];
  const before = renderer({
    activeId: SESSION,
    activeMessages: visible,
    sessionMessages: visible,
    running: true,
  });
  const snapshotBefore = before.runtime.sessionTranscriptCache.get(SESSION);

  before.handle(envelope);

  const after = before.state();
  assert.deepEqual(
    after.messages.map((message) => message.id),
    ["recent-user", "finished-answer"],
    "the finished assistant stays last and the old root is not appended",
  );
  assert.equal(after.messages[0], visible[0]);
  assert.equal(after.messages[1], visible[1]);
  assert.equal(after.runningSessions[SESSION], true, "metadata does not settle a turn");
  assert.equal(
    before.runtime.sessionTranscriptCache.get(SESSION),
    snapshotBefore,
    "an absent root creates no new live-tail cache entry",
  );
  assert.equal(before.runtime.liveSessionTranscripts.has(SESSION), false);
  assert.equal(envelope.event.type, "message_revision_updated");
  assert.deepEqual(envelope.event, {
    type: "message_revision_updated",
    messageId: root.id,
    revisionRootId: root.revisionRootId,
    revisionCount: root.revisionCount,
    activeRevision: root.activeRevision,
  });
});

test("an exact root match patches revision metadata in place", async (t) => {
  const liveRoot = user("root", {
    content: "the prompt on screen",
    createdAt: "2026-10-14T00:01:00.000Z",
  });
  const rootFromHost = user("root", {
    content: "the durable prompt",
    createdAt: STAMP,
    revisionRootId: "revision-family",
    revisionCount: 3,
    activeRevision: 3,
  });
  const envelope = await archiveAfterTurn(rootFromHost, t);
  const visible = [liveRoot, answer()];
  const view = renderer({
    activeId: SESSION,
    activeMessages: visible,
    sessionMessages: visible,
  });

  view.handle(envelope);

  const messages = view.state().messages;
  assert.deepEqual(messages.map((message) => message.id), ["root", "finished-answer"]);
  assert.equal(messages[0].content, liveRoot.content, "the body is not replaced");
  assert.equal(messages[0].createdAt, liveRoot.createdAt, "the timestamp is not replaced");
  assert.equal(messages[0].status, liveRoot.status, "stream state is not replaced");
  assert.equal(messages[0].revisionRootId, "revision-family");
  assert.equal(messages[0].revisionCount, 3);
  assert.equal(messages[0].activeRevision, 3);
  assert.equal(messages[1], visible[1]);
  assert.equal(view.runtime.sessionTranscriptCache.get(SESSION), messages);
  assert.equal(view.state().retainedTranscripts[SESSION], messages);
});

test("a rewritten root id is matched by its stable revision family", async (t) => {
  const liveRoot = user("rewritten-user", {
    content: "edited prompt",
    revisionRootId: "revision-family",
    revisionCount: 1,
    activeRevision: 1,
  });
  const rootFromHost = user("original-user", {
    content: "original prompt",
    revisionRootId: "revision-family",
    revisionCount: 2,
    activeRevision: 2,
  });
  const envelope = await archiveAfterTurn(rootFromHost, t);
  const visible = [liveRoot, user("later-user"), answer()];
  const view = renderer({
    activeId: SESSION,
    activeMessages: visible,
    sessionMessages: visible,
  });

  view.handle(envelope);

  const messages = view.state().messages;
  assert.deepEqual(messages.map((message) => message.id), [
    "rewritten-user",
    "later-user",
    "finished-answer",
  ]);
  assert.equal(messages[0].content, "edited prompt");
  assert.equal(messages[0].revisionCount, 2);
  assert.equal(messages[0].activeRevision, 2);
  assert.equal(messages[1], visible[1]);
  assert.equal(messages[2], visible[2]);
});

test("background cache and retained transcript patch without touching the active session", async (t) => {
  const liveRoot = user("root", { revisionCount: 1, activeRevision: 1 });
  const rootFromHost = user("root", {
    revisionRootId: "revision-family",
    revisionCount: 2,
    activeRevision: 2,
  });
  const envelope = await archiveAfterTurn(rootFromHost, t);
  const sessionMessages = [liveRoot, answer()];
  const activeMessages = [user("active-user"), answer({ id: "active-answer" })];
  const view = renderer({
    activeId: OTHER,
    activeMessages,
    sessionMessages,
    running: true,
  });
  const cacheBefore = view.runtime.sessionTranscriptCache.get(SESSION);
  const retainedBefore = view.state().retainedTranscripts[SESSION];

  view.handle(envelope);

  const cached = view.runtime.sessionTranscriptCache.get(SESSION);
  const retained = view.state().retainedTranscripts[SESSION];
  for (const rows of [cached, retained]) {
    assert.deepEqual(rows.map((message) => message.id), ["root", "finished-answer"]);
    assert.equal(rows[0].revisionCount, 2);
    assert.equal(rows[0].activeRevision, 2);
    assert.equal(rows[0].content, liveRoot.content);
    assert.equal(rows[1], sessionMessages[1]);
  }
  assert.notEqual(cached, cacheBefore);
  assert.notEqual(retained, retainedBefore);
  assert.equal(view.state().messages, activeMessages);
  assert.equal(view.state().retainedTranscripts[OTHER], activeMessages);
  assert.equal(view.runtime.liveSessionTranscripts.has(SESSION), false);
  assert.equal(view.state().runningSessions[SESSION], true);
});
