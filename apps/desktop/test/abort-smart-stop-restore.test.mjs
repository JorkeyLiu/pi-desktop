/**
 * An unanswered Stop withdraws the just-sent user row and puts its draft back
 * in the composer — but only once the host committed that withdrawal. The
 * renderer used to publish the local undo first and swallow a failed transcript
 * rewrite, so the user saw a restored draft while the durable session still
 * held the message: reopening the session brought it back.
 *
 * This drives the real slice against stubbed IPC, where the stub owns the
 * durable transcript. Every published row set can therefore be compared with
 * what a later canonical read of the same session returns.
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
const assistant = (id) => message(id, "assistant");
const user = (id) => message(id, "user");
const ids = (rows) => rows.map((row) => row.id);

const FULL_WINDOW = { messageStart: 0, hasMoreBefore: false };
const DRAFT = {
  text: "inspect these\n@src/one/index.ts",
  fileReferences: [{ path: "src/one/index.ts", name: "index.ts" }],
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
};
async function until(check, label) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (check()) return;
    await flush();
  }
  assert.fail(`timed out waiting for ${label}`);
}
/** Reports whether a promise has already settled without awaiting it. */
const settlement = (promise) =>
  Promise.race([
    promise.then((value) => ({ state: "resolved", value })),
    Promise.resolve({ state: "pending" }),
  ]);

function harness({ durable = [assistant("a1"), user("u2")] } = {}) {
  // The host's own transcript: what a canonical read returns after any rewrite.
  const host = new Map([["s1", durable.map((row) => ({ ...row }))]]);
  const cached = new Map();
  const windows = new Map();
  // The send the Stop is answering: one trailing user row was appended.
  const draft = {
    messageCountBeforeSend: durable.length - 1,
    draft: {
      text: DRAFT.text,
      fileReferences: DRAFT.fileReferences.map((reference) => ({ ...reference })),
    },
  };
  let state = {
    activeSessionId: "s1",
    sessions: [
      { id: "s1", title: "One", source: "desktop" },
      { id: "s2", title: "Two", source: "desktop" },
    ],
    messages: durable.map((row) => ({ ...row })),
    retainedTranscripts: {},
    sessionHistory: { s1: { messageStart: 4, hasMoreBefore: true } },
    pendingPermissions: {},
    runningSessions: { s1: true },
    isRunning: true,
    composerPrefill: null,
    error: null,
    errorCode: null,
  };
  const runtime = {
    submittedComposerDrafts: new Map([["s1", draft]]),
    cacheSessionTranscript: (id, rows, window) => {
      cached.set(id, ids(rows));
      if (window) windows.set(id, window);
    },
    // A full canonical read caches what it returned: the runtime treats an
    // uncapped read as the session's new transcript window.
    loadFullSessionMessages: async (id) => {
      const rows = (host.get(id) ?? []).map((row) => ({ ...row }));
      runtime.cacheSessionTranscript(id, rows, FULL_WINDOW);
      return rows;
    },
  };
  const set = (update) => {
    const patch = typeof update === "function" ? update(state) : update;
    const next = { ...state, ...patch };
    if (patch.messages && next.activeSessionId) {
      runtime.cacheSessionTranscript(
        next.activeSessionId,
        patch.messages,
        next.sessionHistory?.[next.activeSessionId],
      );
    }
    state = next;
  };
  return {
    get: () => state,
    draft,
    runtime,
    /** The host commits the surviving rows: a durable rewrite. */
    commit: (sessionId, rows) => {
      host.set(sessionId, rows.map((row) => ({ ...row })));
    },
    /** What a canonical read of that session now returns. */
    canonical: (sessionId) => ids(host.get(sessionId) ?? []),
    cacheFor: (sessionId) => cached.get(sessionId),
    windowFor: (sessionId) => windows.get(sessionId),
    switchTo: (sessionId, rows) => {
      state = {
        ...state,
        activeSessionId: sessionId,
        messages: rows,
        sessionHistory: {
          ...state.sessionHistory,
          [sessionId]: { ...FULL_WINDOW },
        },
        isRunning: true,
      };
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

/** The IPC boundary the Stop crosses; `tail` and `replace` own the durable outcome. */
function stubApi(replace, tail = async () => {
  throw Object.assign(new Error("tail cut refused"), { code: "CONFLICT" });
}) {
  const original = {
    abort: api.abort,
    getSession: api.getSession,
    replace: api.replaceSessionMessages,
    tail: api.deleteSessionTailFrom,
  };
  const calls = [];
  api.abort = async (sessionId) => {
    calls.push(["abort", sessionId]);
    return { ok: true };
  };
  api.getSession = () => assert.fail("a stop must settle from its canonical read");
  api.replaceSessionMessages = (sessionId, rows) => {
    calls.push(["replace", sessionId, ids(rows)]);
    return replace(sessionId, rows);
  };
  api.deleteSessionTailFrom = (sessionId, anchorMessageId) => {
    calls.push(["tail", sessionId, anchorMessageId]);
    return tail(sessionId, anchorMessageId);
  };
  return {
    calls,
    replaced: () => calls.filter((call) => call[0] === "replace"),
    tailed: () => calls.filter((call) => call[0] === "tail"),
    restore: () => {
      api.abort = original.abort;
      api.getSession = original.getSession;
      api.replaceSessionMessages = original.replace;
      api.deleteSessionTailFrom = original.tail;
    },
  };
}

test("an unanswered stop refills the composer only after the durable rewrite lands", async () => {
  const h = harness();
  const gate = deferred();
  const stub = stubApi(async (sessionId, rows) => {
    await gate.promise;
    h.commit(sessionId, rows);
  });
  try {
    const pending = h.slice().abort();
    await until(() => stub.replaced().length === 1, "the durable rewrite to start");

    assert.deepEqual(stub.replaced(), [["replace", "s1", ["a1"]]], "the host is asked for the surviving rows");
    assert.deepEqual(ids(h.get().messages), ["a1", "u2"], "the withdrawn row waits for the host");
    assert.equal(h.get().composerPrefill, null, "no draft comes back before the rewrite lands");
    assert.deepEqual(
      h.cacheFor("s1"),
      ["a1", "u2"],
      "the cache still holds the full canonical read, not the withdrawn rows",
    );
    assert.equal(
      (await settlement(h.draft.abortResolution)).state,
      "pending",
      "the send keeps waiting instead of reporting a restore it does not have",
    );

    gate.resolve();
    await pending;

    assert.deepEqual(ids(h.get().messages), ["a1"]);
    assert.deepEqual(h.canonical("s1"), ["a1"], "durable and visible state agree");
    assert.deepEqual(h.cacheFor("s1"), ["a1"]);
    assert.deepEqual(h.windowFor("s1"), FULL_WINDOW, "the transcript window matches the full rewrite");
    assert.deepEqual(h.get().sessionHistory.s1, FULL_WINDOW);
    assert.deepEqual(h.get().composerPrefill, { ...h.draft.draft, sessionId: "s1" });
    assert.equal(await h.draft.abortResolution, true);
    assert.equal(h.runtime.submittedComposerDrafts.has("s1"), false);
    assert.equal(h.get().isRunning, false);
    assert.equal(h.get().runningSessions.s1, false);
  } finally {
    stub.restore();
  }
});

test("a failed durable rewrite keeps the send and restores no draft", async () => {
  const h = harness();
  const stub = stubApi(async () => {
    throw Object.assign(new Error("transcript rewrite refused"), { code: "INTERNAL" });
  });
  try {
    await h.slice().abort();

    assert.deepEqual(stub.replaced(), [["replace", "s1", ["a1"]]]);
    assert.deepEqual(ids(h.get().messages), ["a1", "u2"], "the user row stays in the transcript");
    assert.deepEqual(h.canonical("s1"), ["a1", "u2"], "the host kept the row the renderer shows");
    assert.deepEqual(h.cacheFor("s1"), ["a1", "u2"], "the cache keeps the surviving rows too");
    assert.equal(h.get().composerPrefill, null, "an undo that never committed restores nothing");
    assert.equal(await h.draft.abortResolution, false);
    assert.equal(h.runtime.submittedComposerDrafts.has("s1"), false);
    assert.equal(h.get().isRunning, false, "the run settles like any stop");
    assert.equal(h.get().runningSessions.s1, false);
  } finally {
    stub.restore();
  }
});

test("a rewrite that lands after a session switch publishes into the session it belongs to", async () => {
  const h = harness();
  const gate = deferred();
  const stub = stubApi(async (sessionId, rows) => {
    await gate.promise;
    h.commit(sessionId, rows);
  });
  try {
    const pending = h.slice().abort();
    await until(() => stub.replaced().length === 1, "the durable rewrite to start");
    h.switchTo("s2", [assistant("s2-a1")]);
    gate.resolve();
    await pending;

    assert.deepEqual(ids(h.get().messages), ["s2-a1"], "the visible session keeps its own transcript");
    assert.equal(h.get().isRunning, true, "the visible session keeps its own run state");
    assert.deepEqual(h.canonical("s1"), ["a1"], "the durable rewrite landed for the stopped session");
    assert.deepEqual(h.cacheFor("s1"), ["a1"]);
    assert.equal(h.get().composerPrefill?.sessionId, "s1", "the draft is restored where it was written");
    assert.equal(await h.draft.abortResolution, true);
    assert.equal(h.get().runningSessions.s1, false);
  } finally {
    stub.restore();
  }
});

test("a rewrite that fails after a session switch leaves the new session untouched", async () => {
  const h = harness();
  const gate = deferred();
  const stub = stubApi(async () => {
    await gate.promise;
    throw new Error("transcript rewrite refused");
  });
  try {
    const pending = h.slice().abort();
    await until(() => stub.replaced().length === 1, "the durable rewrite to start");
    h.switchTo("s2", [assistant("s2-a1")]);
    gate.resolve();
    await pending;

    assert.deepEqual(ids(h.get().messages), ["s2-a1"]);
    assert.equal(h.get().isRunning, true);
    assert.deepEqual(h.canonical("s1"), ["a1", "u2"], "the stopped session keeps the message");
    assert.equal(h.get().composerPrefill, null);
    assert.equal(await h.draft.abortResolution, false);
    assert.equal(h.runtime.submittedComposerDrafts.has("s1"), false);
    assert.equal(h.get().runningSessions.s1, false);
  } finally {
    stub.restore();
  }
});

test("a successful tail cut refills the composer without a full rewrite", async () => {
  const h = harness();
  const gate = deferred();
  const stub = stubApi(
    () => assert.fail("a successful tail cut must not rewrite the transcript"),
    async (sessionId, anchorMessageId) => {
      assert.equal(anchorMessageId, "u2", "the first withdrawn row names the cut");
      await gate.promise;
      h.commit(sessionId, [assistant("a1")]);
      return { ok: true, deletedIds: ["u2"] };
    },
  );
  try {
    const pending = h.slice().abort();
    await until(() => stub.tailed().length === 1, "the durable tail cut to start");
    assert.deepEqual(ids(h.get().messages), ["a1", "u2"], "the cut has not landed yet");
    assert.equal(h.get().composerPrefill, null, "no draft before the commit");
    gate.resolve();
    await pending;

    assert.deepEqual(stub.tailed(), [["tail", "s1", "u2"]]);
    assert.deepEqual(stub.replaced(), [], "the full rewrite is not needed");
    assert.deepEqual(ids(h.get().messages), ["a1"]);
    assert.deepEqual(h.canonical("s1"), ["a1"], "durable and visible state agree");
    assert.deepEqual(h.cacheFor("s1"), ["a1"]);
    assert.deepEqual(h.get().composerPrefill, { ...h.draft.draft, sessionId: "s1" });
    assert.equal(await h.draft.abortResolution, true);
  } finally {
    stub.restore();
  }
});

test("a refused tail cut falls back to a successful full rewrite", async () => {
  const h = harness();
  const stub = stubApi(
    async (sessionId, rows) => {
      h.commit(sessionId, rows);
    },
    async () => {
      throw Object.assign(new Error("checkpoint crosses the tail"), { code: "CONFLICT" });
    },
  );
  try {
    await h.slice().abort();

    assert.deepEqual(stub.tailed(), [["tail", "s1", "u2"]]);
    assert.deepEqual(stub.replaced(), [["replace", "s1", ["a1"]]]);
    assert.deepEqual(ids(h.get().messages), ["a1"]);
    assert.deepEqual(h.canonical("s1"), ["a1"]);
    assert.deepEqual(h.get().composerPrefill, { ...h.draft.draft, sessionId: "s1" });
    assert.equal(await h.draft.abortResolution, true);
  } finally {
    stub.restore();
  }
});

test("a refused tail cut and a failed full rewrite restore no draft", async () => {
  const h = harness();
  const stub = stubApi(
    async () => {
      throw Object.assign(new Error("transcript rewrite refused"), { code: "INTERNAL" });
    },
    async () => {
      throw Object.assign(new Error("checkpoint crosses the tail"), { code: "CONFLICT" });
    },
  );
  try {
    await h.slice().abort();

    assert.deepEqual(stub.tailed(), [["tail", "s1", "u2"]]);
    assert.deepEqual(stub.replaced(), [["replace", "s1", ["a1"]]]);
    assert.deepEqual(ids(h.get().messages), ["a1", "u2"]);
    assert.deepEqual(h.canonical("s1"), ["a1", "u2"]);
    assert.equal(h.get().composerPrefill, null);
    assert.equal(await h.draft.abortResolution, false);
  } finally {
    stub.restore();
  }
});

test("the durable-rewrite boundary strips only chainDescription, never mutating kept rows", async () => {
  const toolRow = {
    id: "t2",
    role: "tool",
    content: "",
    createdAt: "2026-10-01T00:00:00.000Z",
    toolName: "Task",
    toolCallId: "call-2",
    toolArgs: { description: "Continue the work" },
    chainDescription: "Fix the cache stampede",
  };
  const plain = assistant("a1");
  const kept = [plain, toolRow];
  const calls = [];
  const previousWindow = globalThis.window;
  globalThis.window = {
    piDesktop: {
      invoke: async (channel, payload) => {
        calls.push([channel, payload]);
        return { ok: true, data: {} };
      },
    },
  };
  try {
    await api.replaceSessionMessages("s1", kept);
  } finally {
    globalThis.window = previousWindow;
  }
  assert.equal(calls.length, 1);
  const sent = calls[0][1].messages;
  // The legitimate save lands: the read-only title fact is gone and every
  // other field of the durable row is byte-identical.
  assert.equal(sent[1].chainDescription, undefined);
  assert.deepEqual({ ...sent[1], chainDescription: toolRow.chainDescription }, toolRow);
  // Untouched rows keep their identity, and the caller's kept rows were
  // never mutated: the stamped copy still lives in the renderer.
  assert.equal(sent[0], plain);
  assert.equal(kept[1], toolRow);
  assert.equal(toolRow.chainDescription, "Fix the cache stampede");
});

test("the rewrite boundary never launders partial rows: host rejection markers stay", async () => {
  const factsRow = {
    id: "t3",
    role: "tool",
    content: "",
    createdAt: "2026-10-01T00:00:00.000Z",
    toolName: "Task",
    toolCallId: "call-3",
    chainDescription: "Fix the cache stampede",
    childRunFacts: { hasRunFacts: true, hasAnswer: false },
  };
  const projectedRow = {
    id: "t4",
    role: "tool",
    content: "",
    createdAt: "2026-10-01T00:00:00.000Z",
    toolName: "Task",
    toolCallId: "call-4",
    chainDescription: "Fix the cache stampede",
    childPayloadSummary: { summary: "reduced" },
  };
  const calls = [];
  const previousWindow = globalThis.window;
  globalThis.window = {
    piDesktop: {
      invoke: async (channel, payload) => {
        calls.push(payload);
        return { ok: true, data: {} };
      },
    },
  };
  try {
    await api.replaceSessionMessages("s1", [factsRow, projectedRow]);
    await api.saveSessionRevision({
      sessionId: "s1",
      rootUserId: "u1",
      messages: [factsRow],
    });
    await api.activateSessionRevision({
      sessionId: "s1",
      rootUserId: "u1",
      revisionIndex: 0,
      prefix: [projectedRow],
    });
  } finally {
    globalThis.window = previousWindow;
  }
  const sentRows = calls.flatMap((payload) => payload.messages ?? payload.prefix);
  // Only the title fact is removed on every message-writing method; the
  // partial-data markers pass through untouched, so the host still rejects
  // these writes exactly as before.
  for (const row of sentRows) assert.equal(row.chainDescription, undefined);
  assert.equal(sentRows[0].childRunFacts, factsRow.childRunFacts);
  assert.equal(sentRows[1].childPayloadSummary, projectedRow.childPayloadSummary);
  assert.equal(sentRows[2].childRunFacts, factsRow.childRunFacts);
  assert.equal(sentRows[3].childPayloadSummary, projectedRow.childPayloadSummary);
  assert.equal(factsRow.chainDescription, "Fix the cache stampede");
  assert.equal(projectedRow.chainDescription, "Fix the cache stampede");
});
