/**
 * Deleting a message is host-owned: the renderer sends the two ids only, removes
 * the visible turn optimistically, keeps the visible window metadata, and never
 * lets a late reply or failure overwrite newer rows or another session.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createTranscriptSlice } = await import("../src/stores/slices/transcript-slice.ts");
const { api } = await import("../src/lib/api.ts");

const message = (id, role) => ({
  id,
  role,
  content: id,
  createdAt: "2026-10-01T00:00:00.000Z",
});
const user = (id) => message(id, "user");
const assistant = (id) => message(id, "assistant");
const tool = (id) => message(id, "tool");
const ids = (rows) => rows.map((row) => row.id);

const transcript = [
  user("u1"),
  assistant("a1"),
  user("u2"),
  tool("t2"),
  assistant("a2"),
  user("u3"),
  assistant("a3"),
];
const window = {
  messageStart: 2,
  hasMoreBefore: true,
  contentLimited: true,
};

function harness({
  activeSessionId = "s1",
  messages = transcript,
  sessions = [{ id: "s1", title: "One" }, { id: "s2", title: "Two" }],
  history = { s1: { ...window } },
} = {}) {
  const cache = new Map();
  const windows = new Map(Object.entries(history));
  let state = {
    activeSessionId,
    sessions,
    messages,
    retainedTranscripts: Object.fromEntries(cache),
    sessionHistory: { ...history },
    isRunning: false,
    error: null,
    errorCode: null,
  };
  const runtime = {
    cacheSessionTranscript: (id, rows, nextWindow) => {
      cache.set(id, rows);
      if (nextWindow) windows.set(id, nextWindow);
    },
  };
  const publish = (id, rows, nextWindow = state.sessionHistory[id]) => {
    runtime.cacheSessionTranscript(id, rows, nextWindow);
    state.retainedTranscripts = { ...state.retainedTranscripts, [id]: rows };
    if (state.activeSessionId === id) state.messages = rows;
  };
  const set = (update) => {
    const before = state;
    const patch = typeof update === "function" ? update(state) : update;
    state = { ...state, ...patch };
    const id = state.activeSessionId;
    if (id && state.messages !== before.messages) {
      state.retainedTranscripts = {
        ...state.retainedTranscripts,
        [id]: state.messages,
      };
      runtime.cacheSessionTranscript(id, state.messages, state.sessionHistory[id]);
    }
  };
  return {
    get: () => state,
    set,
    runtime,
    cache,
    windows,
    publish,
    switchTo: (id, rows) => {
      runtime.cacheSessionTranscript(id, rows, state.sessionHistory[id]);
      state.activeSessionId = id;
      state.messages = rows;
      state.retainedTranscripts = { ...state.retainedTranscripts, [id]: rows };
    },
    slice: () =>
      createTranscriptSlice({
        get: () => state,
        set,
        runtime,
        promptAttachmentsFromMessage: () => [],
        viewingSessionIdForPrompt: () => null,
        flushPendingSessionConfiguration: async () => undefined,
      }),
  };
}

function stubDelete(handler) {
  const original = api.deleteSessionMessages;
  const calls = [];
  api.deleteSessionMessages = (...args) => {
    calls.push(args);
    return handler(...args);
  };
  return {
    calls,
    restore: () => {
      api.deleteSessionMessages = original;
    },
  };
}

const deletedTurn = {
  ok: true,
  sessionId: "s1",
  deletedIds: ["u2", "t2", "a2"],
  keptCount: 4,
  lastSeq: 4,
};

test("a user deletion removes exactly its visible turn and keeps the following conversation", async () => {
  const h = harness();
  const stub = stubDelete(async () => deletedTurn);
  try {
    await h.slice().deleteMessage("u2");
    assert.deepEqual(stub.calls, [["s1", "u2"]], "only the session and message ids cross the API");
    assert.deepEqual(ids(h.get().messages), ["u1", "a1", "u3", "a3"]);
    assert.deepEqual(ids(h.cache.get("s1")), ["u1", "a1", "u3", "a3"]);
    assert.deepEqual(h.windows.get("s1"), window, "the visible window is preserved");
    assert.deepEqual(h.get().sessionHistory.s1, window);
  } finally {
    stub.restore();
  }
});

test("a non-user deletion removes only that row", async () => {
  const h = harness();
  const stub = stubDelete(async () => ({
    ...deletedTurn,
    deletedIds: ["a2"],
    keptCount: 6,
    lastSeq: 6,
  }));
  try {
    await h.slice().deleteMessage("a2");
    assert.deepEqual(ids(h.get().messages), ["u1", "a1", "u2", "t2", "u3", "a3"]);
    assert.deepEqual(ids(h.cache.get("s1")), ["u1", "a1", "u2", "t2", "u3", "a3"]);
  } finally {
    stub.restore();
  }
});

test("a failed deletion restores the optimistic rows and reports the host code", async () => {
  const h = harness();
  const stub = stubDelete(async () => {
    throw Object.assign(new Error("session messages cannot be deleted"), {
      code: "PERMISSION_DENIED",
    });
  });
  try {
    await h.slice().deleteMessage("u2");
    assert.deepEqual(ids(h.get().messages), ids(transcript));
    assert.deepEqual(ids(h.cache.get("s1")), ids(transcript));
    assert.deepEqual(h.windows.get("s1"), window);
    assert.equal(h.get().error, "session messages cannot be deleted");
    assert.equal(h.get().errorCode, "PERMISSION_DENIED");
  } finally {
    stub.restore();
  }
});

test("a deletion reply from another session leaves the new session untouched", async () => {
  const h = harness();
  let resolveDelete;
  const stub = stubDelete(
    () => new Promise((resolve) => {
      resolveDelete = resolve;
    }),
  );
  try {
    const pending = h.slice().deleteMessage("u2");
    assert.deepEqual(ids(h.get().messages), ["u1", "a1", "u3", "a3"]);
    h.switchTo("s2", [user("s2-u1"), assistant("s2-a1")]);
    resolveDelete(deletedTurn);
    await pending;
    assert.deepEqual(ids(h.get().messages), ["s2-u1", "s2-a1"]);
    assert.deepEqual(ids(h.cache.get("s2")), ["s2-u1", "s2-a1"]);
    assert.deepEqual(ids(h.cache.get("s1")), ["u1", "a1", "u3", "a3"]);
    assert.deepEqual(h.windows.get("s1"), window);
  } finally {
    stub.restore();
  }
});

test("a failure from another session rolls back only the deleted session", async () => {
  const h = harness();
  let rejectDelete;
  const stub = stubDelete(
    () => new Promise((_resolve, reject) => {
      rejectDelete = reject;
    }),
  );
  try {
    const pending = h.slice().deleteMessage("u2");
    h.switchTo("s2", [user("s2-u1"), assistant("s2-a1")]);
    rejectDelete(Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" }));
    await pending;
    assert.deepEqual(ids(h.get().messages), ["s2-u1", "s2-a1"]);
    assert.deepEqual(ids(h.cache.get("s2")), ["s2-u1", "s2-a1"]);
    assert.deepEqual(ids(h.cache.get("s1")), ids(transcript));
    assert.equal(h.get().errorCode, "PERMISSION_DENIED");
  } finally {
    stub.restore();
  }
});

test("a late failure does not restore rows newer than the optimistic deletion", async () => {
  const h = harness();
  let rejectDelete;
  const stub = stubDelete(
    () => new Promise((_resolve, reject) => {
      rejectDelete = reject;
    }),
  );
  try {
    const pending = h.slice().deleteMessage("u2");
    const newer = [...transcript, user("u4"), assistant("a4")];
    h.publish("s1", newer);
    rejectDelete(Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" }));
    await pending;
    assert.deepEqual(ids(h.get().messages), ids(newer));
    assert.deepEqual(ids(h.cache.get("s1")), ids(newer));
    assert.deepEqual(h.windows.get("s1"), window);
    assert.equal(h.get().errorCode, "PERMISSION_DENIED");
  } finally {
    stub.restore();
  }
});

test("a late success does not replace rows newer than the optimistic deletion", async () => {
  const h = harness();
  let resolveDelete;
  const stub = stubDelete(
    () => new Promise((resolve) => {
      resolveDelete = resolve;
    }),
  );
  try {
    const pending = h.slice().deleteMessage("u2");
    const newer = [...transcript, user("u4"), assistant("a4")];
    h.publish("s1", newer);
    resolveDelete(deletedTurn);
    await pending;
    assert.deepEqual(ids(h.get().messages), ids(newer));
    assert.deepEqual(ids(h.cache.get("s1")), ids(newer));
  } finally {
    stub.restore();
  }
});

test("native and read-only sessions never reach the deletion API", async () => {
  for (const session of [
    { id: "s1", source: "pi-native", capabilities: { canEditMessages: false } },
    { id: "s1", source: "desktop", capabilities: { canEditMessages: false } },
  ]) {
    const h = harness({ sessions: [session] });
    const stub = stubDelete(async () => {
      assert.fail("a guarded session must not call deleteSessionMessages");
    });
    try {
      await h.slice().deleteMessage("u2");
      assert.equal(stub.calls.length, 0);
      assert.deepEqual(ids(h.get().messages), ids(transcript));
    } finally {
      stub.restore();
    }
  }
});

test("the renderer sends only messageId and never reads or rewrites a full transcript", async () => {
  const h = harness();
  const stub = stubDelete(async () => deletedTurn);
  const originalGet = api.getSession;
  const originalReplace = api.replaceSessionMessages;
  api.getSession = () => assert.fail("deletion must not read the full session");
  api.replaceSessionMessages = () => assert.fail("deletion must not upload the transcript");
  try {
    await h.slice().deleteMessage("u2");
    assert.equal(stub.calls.length, 1);
    assert.equal(stub.calls[0].length, 2);
    assert.equal(stub.calls[0][0], "s1");
    assert.equal(stub.calls[0][1], "u2");
  } finally {
    api.getSession = originalGet;
    api.replaceSessionMessages = originalReplace;
    stub.restore();
  }
});
