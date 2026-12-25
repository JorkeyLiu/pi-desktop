/**
 * Deleting a message is host-owned: the renderer sends the two ids only, removes
 * the visible turn optimistically, keeps the visible window metadata, and never
 * lets a late reply or failure overwrite newer rows or another session. Explicit
 * turn/after deletions correct the loaded window from the host's deleted ids —
 * no guessed range, no full re-read. Revision deletions replace the branch
 * host-side, so they still reload authoritatively and never filter locally.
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
  isRunning = false,
  fullMessages = null,
  fullLoadError = null,
  transcriptViews = {},
} = {}) {
  const cache = new Map();
  const windows = new Map(Object.entries(history));
  let state = {
    activeSessionId,
    sessions,
    messages,
    retainedTranscripts: activeSessionId ? { [activeSessionId]: messages } : {},
    sessionHistory: { ...history },
    transcriptViews,
    isRunning,
    error: null,
    errorCode: null,
  };
  const fullLoads = [];
  const runtime = {
    cacheSessionTranscript: (id, rows, nextWindow) => {
      cache.set(id, rows);
      if (nextWindow) windows.set(id, nextWindow);
    },
    loadFullSessionMessages: async (id, cache = true) => {
      fullLoads.push({ id, cache });
      if (fullLoadError) throw fullLoadError;
      return fullMessages;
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
    fullLoads,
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
    assert.deepEqual(stub.calls, [["s1", "u2", undefined, undefined]], "only the session and message ids cross the API");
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
    assert.equal(stub.calls[0][0], "s1");
    assert.equal(stub.calls[0][1], "u2");
    assert.equal(stub.calls[0][2], undefined, "no scope is invented for a legacy delete");
    assert.equal(stub.calls[0][3], undefined);
  } finally {
    api.getSession = originalGet;
    api.replaceSessionMessages = originalReplace;
    stub.restore();
  }
});

const revised = [
  { ...user("u1") },
  { ...assistant("a1") },
  { ...user("u2"), revisionRootId: "u2", revisionCount: 2, activeRevision: 2 },
  { ...tool("t2") },
  { ...assistant("a2") },
  { ...user("u3") },
  { ...assistant("a3") },
];

test("scope after never previews a role-guessed cut, then corrects the loaded window from the host ids", async () => {
  const h = harness();
  let resolveDelete;
  const stub = stubDelete(
    () => new Promise((resolve) => { resolveDelete = resolve; }),
  );
  try {
    const pending = h.slice().deleteMessage("u2", "after");
    assert.deepEqual(ids(h.get().messages), ids(transcript), "no local range is guessed while the host decides");
    resolveDelete({
      // "after" keeps the anchor turn whole on the host, so u2/t2/a2 survive
      // even though a role-range guess from u2 would have dropped them; only
      // the host's deleted ids decide which loaded rows go.
      ok: true, sessionId: "s1",
      deletedIds: ["u3", "a3"], keptCount: 5, lastSeq: 5,
    });
    await pending;
    assert.deepEqual(stub.calls, [["s1", "u2", "after", undefined]]);
    assert.deepEqual(h.fullLoads, [], "turn/after deletion never re-reads the full session");
    assert.deepEqual(ids(h.get().messages), ["u1", "a1", "u2", "t2", "a2"]);
    assert.deepEqual(ids(h.cache.get("s1")), ["u1", "a1", "u2", "t2", "a2"]);
    assert.deepEqual(h.windows.get("s1"), window, "the pageable window metadata is preserved, not reset to a full read");
    assert.deepEqual(h.get().sessionHistory.s1, window);
  } finally {
    stub.restore();
  }
});

test("a failed after deletion leaves local rows untouched and reports the host error", async () => {
  const h = harness({ fullMessages: [user("u1")] });
  let rejectDelete;
  const stub = stubDelete(
    () => new Promise((_resolve, reject) => { rejectDelete = reject; }),
  );
  try {
    const pending = h.slice().deleteMessage("u2", "after");
    assert.deepEqual(ids(h.get().messages), ids(transcript));
    rejectDelete(Object.assign(new Error("denied"), { code: "PERMISSION_DENIED" }));
    await pending;
    assert.deepEqual(ids(h.get().messages), ids(transcript));
    assert.equal(h.cache.get("s1"), undefined, "no optimistic rows were cached before the failure");
    assert.deepEqual(h.fullLoads, []);
    assert.equal(h.get().errorCode, "PERMISSION_DENIED");
  } finally {
    stub.restore();
  }
});

test("explicit turn never previews a role-guessed cut and corrects the loaded window from the host ids", async () => {
  const h = harness();
  let resolveDelete;
  const stub = stubDelete(
    () => new Promise((resolve) => { resolveDelete = resolve; }),
  );
  try {
    const pending = h.slice().deleteMessage("u2", "turn");
    assert.deepEqual(ids(h.get().messages), ids(transcript), "no role-range guess for an explicit turn");
    resolveDelete({
      // The host owns an orphan tail after a2 that a role-range guess would
      // keep: a3 goes too, because the host's ids say so.
      ok: true, sessionId: "s1",
      deletedIds: ["u2", "t2", "a2", "a3"], keptCount: 3, lastSeq: 3,
    });
    await pending;
    assert.deepEqual(stub.calls, [["s1", "u2", "turn", undefined]]);
    assert.deepEqual(h.fullLoads, [], "turn/after deletion never re-reads the full session");
    assert.deepEqual(ids(h.get().messages), ["u1", "a1", "u3"]);
    assert.deepEqual(ids(h.cache.get("s1")), ["u1", "a1", "u3"]);
    assert.deepEqual(h.windows.get("s1"), window, "the pageable window metadata is preserved");
    assert.deepEqual(h.get().sessionHistory.s1, window);
  } finally {
    stub.restore();
  }
});

test("a failed explicit turn deletion changes nothing locally beyond the error", async () => {
  const h = harness({ fullMessages: [user("u1")] });
  const stub = stubDelete(async () => {
    throw Object.assign(new Error("method not found: session.deleteMessagesScoped"), {
      code: "METHOD_NOT_FOUND",
    });
  });
  try {
    await h.slice().deleteMessage("u2", "turn");
    assert.deepEqual(ids(h.get().messages), ids(transcript));
    assert.deepEqual(h.fullLoads, []);
    assert.equal(h.get().errorCode, "METHOD_NOT_FOUND");
  } finally {
    stub.restore();
  }
});

test("a legacy preview is corrected by the host's authoritative deleted ids", async () => {
  const h = harness();
  const stub = stubDelete(async () => ({
    ok: true, sessionId: "s1",
    deletedIds: ["u2", "t2", "a2", "a3"], keptCount: 3, lastSeq: 3,
  }));
  try {
    await h.slice().deleteMessage("u2");
    // The role-range preview kept u3/a3; the host's ids drop a3 as well, so
    // the visible rows and the cache both take the corrected cut.
    assert.deepEqual(ids(h.get().messages), ["u1", "a1", "u3"]);
    assert.deepEqual(ids(h.cache.get("s1")), ["u1", "a1", "u3"]);
    assert.deepEqual(h.windows.get("s1"), window);
  } finally {
    stub.restore();
  }
});

test("scope revision waits for the host, then reloads versions from the authoritative transcript", async () => {
  const authoritative = [
    user("u1"), assistant("a1"),
    { ...user("u3"), revisionCount: 1, activeRevision: 1 },
    assistant("a3"),
  ];
  const h = harness({ messages: revised, fullMessages: authoritative });
  let resolveDelete;
  const stub = stubDelete(
    () => new Promise((resolve) => { resolveDelete = resolve; }),
  );
  try {
    const pending = h.slice().deleteMessage("u2", "revision", 2);
    assert.deepEqual(ids(h.get().messages), ids(revised), "no role-range guess is previewed for a revision");
    resolveDelete({
      ok: true, sessionId: "s1",
      deletedIds: ["u2", "t2", "a2"], keptCount: 4, lastSeq: 4,
    });
    await pending;
    assert.deepEqual(stub.calls, [["s1", "u2", "revision", 2]]);
    assert.deepEqual(h.fullLoads, [{ id: "s1", cache: false }]);
    assert.deepEqual(ids(h.get().messages), ["u1", "a1", "u3", "a3"]);
    assert.equal(h.get().messages[2].revisionCount, 1, "survivor version fields come from the reload");
    assert.deepEqual(h.windows.get("s1"), { messageStart: 0, hasMoreBefore: false });
  } finally {
    stub.restore();
  }
});

test("a failed revision deletion changes nothing locally beyond the error", async () => {
  const h = harness({ messages: revised, fullMessages: [user("u1")] });
  const stub = stubDelete(async () => {
    throw Object.assign(new Error("stale revision"), { code: "CONFLICT" });
  });
  try {
    await h.slice().deleteMessage("u2", "revision", 2);
    assert.deepEqual(ids(h.get().messages), ids(revised));
    assert.deepEqual(h.fullLoads, []);
    assert.equal(h.get().errorCode, "CONFLICT");
  } finally {
    stub.restore();
  }
});

test("revision deletes require a current top-level user anchor and expectedRevision", async () => {
  const cases = [
    ["u2", "revision", undefined],
    ["u2", "revision", 1],
    ["u2", "revision", 0],
    ["u2", "revision", 2.5],
    ["a2", "revision", 2],
    ["u2", "turn", 2],
    ["u2", "after", 2],
    ["u2", "everything", undefined],
    ["", "after", undefined],
  ];
  for (const args of cases) {
    const h = harness({ messages: revised });
    const stub = stubDelete(async () => {
      assert.fail(`invalid delete must not call the API: ${JSON.stringify(args)}`);
    });
    try {
      await h.slice().deleteMessage(...args);
      assert.equal(stub.calls.length, 0, JSON.stringify(args));
      assert.deepEqual(ids(h.get().messages), ids(revised));
    } finally {
      stub.restore();
    }
  }
});

test("a running session never reaches a scoped deletion", async () => {
  const h = harness({ isRunning: true });
  const stub = stubDelete(async () => assert.fail("running deletion must not call the API"));
  try {
    await h.slice().deleteMessage("u2", "after");
    await h.slice().deleteMessage("u2", "turn");
    assert.equal(stub.calls.length, 0);
    assert.deepEqual(ids(h.get().messages), ids(transcript));
  } finally {
    stub.restore();
  }
});

test("a revision reply landing after newer rows for the same session does not reload over them", async () => {
  const h = harness({ messages: revised, fullMessages: [user("u1")] });
  let resolveDelete;
  const stub = stubDelete(
    () => new Promise((resolve) => { resolveDelete = resolve; }),
  );
  try {
    const pending = h.slice().deleteMessage("u2", "revision", 2);
    const newer = [...revised, user("u4"), assistant("a4")];
    h.publish("s1", newer);
    resolveDelete({
      ok: true, sessionId: "s1",
      deletedIds: ["u2", "t2", "a2"], keptCount: 4, lastSeq: 4,
    });
    await pending;
    assert.deepEqual(ids(h.get().messages), ids(newer));
    assert.deepEqual(h.fullLoads, [], "a superseded reply does not even reload");
  } finally {
    stub.restore();
  }
});

test("a revision completion for a session left mid-flight caches for that session only", async () => {
  const authoritative = [user("u1"), assistant("a1"), user("u3"), assistant("a3")];
  const h = harness({ messages: revised, fullMessages: authoritative });
  let resolveDelete;
  const stub = stubDelete(
    () => new Promise((resolve) => { resolveDelete = resolve; }),
  );
  try {
    const pending = h.slice().deleteMessage("u2", "revision", 2);
    h.switchTo("s2", [user("s2-u1"), assistant("s2-a1")]);
    resolveDelete({
      ok: true, sessionId: "s1",
      deletedIds: ["u2", "t2", "a2"], keptCount: 4, lastSeq: 4,
    });
    await pending;
    assert.deepEqual(ids(h.get().messages), ["s2-u1", "s2-a1"]);
    assert.deepEqual(ids(h.cache.get("s1")), ["u1", "a1", "u3", "a3"]);
  } finally {
    stub.restore();
  }
});

test("scope after completion for a session left mid-flight caches the correction only for that session", async () => {
  const h = harness();
  let resolveDelete;
  const stub = stubDelete(
    () => new Promise((resolve) => { resolveDelete = resolve; }),
  );
  try {
    const pending = h.slice().deleteMessage("u2", "after");
    h.switchTo("s2", [user("s2-u1"), assistant("s2-a1")]);
    resolveDelete({
      ok: true, sessionId: "s1",
      deletedIds: ["u3", "a3"], keptCount: 5, lastSeq: 5,
    });
    await pending;
    assert.deepEqual(h.fullLoads, [], "a switched-away turn/after completion never re-reads the full session");
    assert.deepEqual(ids(h.get().messages), ["s2-u1", "s2-a1"]);
    assert.deepEqual(ids(h.cache.get("s2")), ["s2-u1", "s2-a1"]);
    assert.deepEqual(ids(h.cache.get("s1")), ["u1", "a1", "u2", "t2", "a2"]);
    assert.deepEqual(h.windows.get("s1"), window);
    assert.deepEqual(h.get().sessionHistory.s1, window);
  } finally {
    stub.restore();
  }
});

test("a no-op after deletion keeps the loaded rows, cache, and window untouched without a full read", async () => {
  const h = harness();
  const stub = stubDelete(async () => ({
    ok: true, sessionId: "s1", deletedIds: [], keptCount: 7, lastSeq: 7,
  }));
  try {
    await h.slice().deleteMessage("u3", "after");
    assert.deepEqual(stub.calls, [["s1", "u3", "after", undefined]]);
    assert.deepEqual(h.fullLoads, []);
    assert.deepEqual(ids(h.get().messages), ids(transcript));
    assert.deepEqual(ids(h.cache.get("s1")), ids(transcript));
    assert.deepEqual(h.windows.get("s1"), window);
    assert.equal(h.get().error, null);
    assert.equal(h.get().errorCode, null);
  } finally {
    stub.restore();
  }
});

test("turn/after keep a scoped pageable window's flags and reading view", async () => {
  const scopedWindow = {
    messageStart: 40,
    hasMoreBefore: true,
    scope: { kind: "main" },
    contentLimited: true,
    childPayloadProjected: true,
  };
  const readingView = {
    messages: transcript,
    messageStart: 40,
    messageEnd: 47,
    hasMoreBefore: true,
    hasMoreAfter: false,
    focus: null,
    loading: null,
  };
  const h = harness({
    history: { s1: { ...scopedWindow } },
    transcriptViews: { s1: readingView },
  });
  const stub = stubDelete(async () => ({
    ok: true, sessionId: "s1",
    deletedIds: ["u2", "t2", "a2"], keptCount: 4, lastSeq: 4,
  }));
  try {
    await h.slice().deleteMessage("u2", "turn");
    assert.deepEqual(h.fullLoads, []);
    assert.deepEqual(ids(h.get().messages), ["u1", "a1", "u3", "a3"]);
    assert.deepEqual(ids(h.cache.get("s1")), ["u1", "a1", "u3", "a3"]);
    assert.deepEqual(h.windows.get("s1"), scopedWindow, "scope and pageable flags survive the correction");
    assert.deepEqual(h.get().sessionHistory.s1, scopedWindow);
    assert.equal(h.get().transcriptViews.s1, readingView, "the separate reading view is not rewritten by a live deletion");
  } finally {
    stub.restore();
  }
});

test("a revision reload failure leaves the previous rows untouched and surfaces the error instead of filtering", async () => {
  const h = harness({
    messages: revised,
    fullLoadError: Object.assign(new Error("session detail unavailable"), { code: "UNAVAILABLE" }),
  });
  const stub = stubDelete(async () => ({
    ok: true, sessionId: "s1",
    deletedIds: ["u2", "t2", "a2"], keptCount: 4, lastSeq: 4,
  }));
  try {
    await h.slice().deleteMessage("u2", "revision", 2);
    assert.deepEqual(h.fullLoads, [{ id: "s1", cache: false }], "revision deletion still reloads authoritatively");
    assert.deepEqual(ids(h.get().messages), ids(revised), "no filtered branch is invented from the pre-delete rows");
    assert.equal(h.get().messages[2].activeRevision, 2, "the previous revision fields stay as they were");
    assert.equal(h.cache.get("s1"), undefined, "nothing was cached over the previous rows");
    assert.deepEqual(h.windows.get("s1"), window);
    assert.equal(h.get().error, "session detail unavailable");
    assert.equal(h.get().errorCode, "UNAVAILABLE");
  } finally {
    stub.restore();
  }
});

test("a revision completion for a session left mid-flight whose reload fails caches nothing and leaves the new session's rows intact", async () => {
  const h = harness({
    messages: revised,
    fullLoadError: Object.assign(new Error("session detail unavailable"), { code: "UNAVAILABLE" }),
  });
  let resolveDelete;
  const stub = stubDelete(
    () => new Promise((resolve) => { resolveDelete = resolve; }),
  );
  try {
    const pending = h.slice().deleteMessage("u2", "revision", 2);
    h.switchTo("s2", [user("s2-u1"), assistant("s2-a1")]);
    resolveDelete({
      ok: true, sessionId: "s1",
      deletedIds: ["u2", "t2", "a2"], keptCount: 4, lastSeq: 4,
    });
    await pending;
    assert.deepEqual(h.fullLoads, [{ id: "s1", cache: false }]);
    assert.deepEqual(ids(h.get().messages), ["s2-u1", "s2-a1"]);
    assert.equal(h.cache.get("s1"), undefined, "the failed reload publishes no filtered branch for the left session");
    assert.deepEqual(ids(h.cache.get("s2")), ["s2-u1", "s2-a1"]);
    // Like a host-side delete failure landing after a switch, the reload
    // failure is reported in the shared error state; only rows are protected.
    assert.equal(h.get().error, "session detail unavailable");
    assert.equal(h.get().errorCode, "UNAVAILABLE");
  } finally {
    stub.restore();
  }
});

function stubOptions(handler) {
  const original = api.deleteSessionMessageOptions;
  const calls = [];
  api.deleteSessionMessageOptions = (...args) => {
    calls.push(args);
    return handler(...args);
  };
  return {
    calls,
    restore: () => {
      api.deleteSessionMessageOptions = original;
    },
  };
}

test("a delete-options answer landing after the row set changed is discarded, then a fresh query answers for the new rows", async () => {
  const h = harness({ messages: revised });
  let next;
  const stub = stubOptions(() => next);
  try {
    let resolveOptions;
    next = new Promise((resolve) => { resolveOptions = resolve; });
    const pending = h.slice().loadDeleteMessageOptions("u2");
    // Revision activation keeps the root id but publishes a new row set
    // with the anchor at a different active revision.
    const activated = revised.map((row) => (row.id === "u2" ? { ...row, activeRevision: 1 } : row));
    h.publish("s1", activated);
    resolveOptions({
      ok: true, sessionId: "s1", messageId: "u2",
      scopes: ["revision", "turn"], revisionCount: 2, activeRevision: 2,
    });
    assert.equal(await pending, null, "the pre-activation answer must not resolve for the new rows");
    assert.equal(h.get().error, null, "a discarded answer reports no error");
    assert.equal(h.get().errorCode, null);
    next = Promise.resolve({
      ok: true, sessionId: "s1", messageId: "u2",
      scopes: ["turn"], revisionCount: 1, activeRevision: 1,
    });
    const fresh = await h.slice().loadDeleteMessageOptions("u2");
    assert.deepEqual(fresh?.scopes, ["turn"], "a fresh query answers against the current rows");
    assert.equal(stub.calls.length, 2);
  } finally {
    stub.restore();
  }
});

test("a delete-options failure landing after the row set changed stays silent", async () => {
  const h = harness({ messages: revised });
  let rejectOptions;
  const stub = stubOptions(() => new Promise((_resolve, reject) => { rejectOptions = reject; }));
  try {
    const pending = h.slice().loadDeleteMessageOptions("u2");
    h.publish("s1", [...revised, user("u4"), assistant("a4")]);
    rejectOptions(Object.assign(new Error("method not found"), { code: "METHOD_NOT_FOUND" }));
    assert.equal(await pending, null);
    assert.equal(h.get().error, null, "a failure for superseded rows must not surface over the new transcript");
    assert.equal(h.get().errorCode, null);
  } finally {
    stub.restore();
  }
});
