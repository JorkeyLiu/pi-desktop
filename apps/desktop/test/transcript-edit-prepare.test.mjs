/**
 * Opening a user-message editor reads only the target row and publishes
 * nothing into the view.
 *
 * The editor seeds from the canonical stored message (full body and
 * attachments), fetched with the bounded single-target query
 * `api.getSession(id, { messageAround, messageLimit: 1 })` — no content
 * limit, no child projection. Merely opening it — and cancelling out of it —
 * leaves the live transcript, its cache, the history window, any reading
 * view, and the retained pane exactly as they were. Submission (edit/retry)
 * keeps the existing full publishing preparation. These tests drive the
 * real transcript slice through its `prepareUserMessageEdit` /
 * `editUserMessage` entries; the two transport edges are `api.getSession`
 * (bounded target read) and the session runtime's full read (submit only).
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createTranscriptSlice } = await import(
  "../src/stores/slices/transcript-slice.ts"
);
const { api } = await import("../src/lib/api.ts");

const attachment = {
  ref: "attachments/abc123",
  name: "notes.txt",
  kind: "file",
  mimeType: "text/plain",
};
const user = (id, content, extra = {}) => ({
  id,
  role: "user",
  content,
  createdAt: "2026-09-13T00:00:00Z",
  ...extra,
});
const assistant = (id, content = "reply") => ({
  id,
  role: "assistant",
  content,
  createdAt: "2026-09-13T00:00:00Z",
});
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};

function harness(t, { history, live, full, bounded, allowFullRead = false } = {}) {
  const historyWindow = history ?? { messageStart: 120, hasMoreBefore: true };
  const liveRows = live ?? [user("old", "clipped body…"), user("tail", "tail")];
  const readingView = {
    messages: [user("reading-old", "reading copy")],
    messageStart: 40,
    hasMoreBefore: true,
    focus: null,
    loading: null,
  };
  let state = {
    activeSessionId: "s",
    selectingSessionId: undefined,
    isRunning: false,
    runningSessions: {},
    messages: liveRows,
    sessions: [{ id: "s", title: "Task s" }],
    sessionHistory: { s: historyWindow },
    transcriptViews: { s: readingView },
    retainedSessionIds: ["s"],
    retainedTranscripts: { s: liveRows },
    showToast: (message) => {
      state = { ...state, toasts: [...(state.toasts ?? []), message] };
    },
    returnToLatestTranscript: () => {},
  };
  const boundedReads = [];
  t.mock.method(api, "getSession", (id, options) => {
    boundedReads.push({ id, options });
    // `bounded` is the detail-answer producer for this test: a function
    // returning the `{ session }` answer (or a promise of it), or the
    // messages array / null session to wrap.
    if (typeof bounded === "function") return bounded(id, options);
    return Promise.resolve(
      bounded === null ? { session: null } : { session: { id, messages: bounded ?? [] } },
    );
  });
  const fullReads = [];
  const cacheCalls = [];
  const runtime = {
    loadFullSessionMessages: (id, cache) => {
      fullReads.push({ id, cache });
      assert.ok(allowFullRead, "opening an editor must not full-read history");
      return Promise.resolve(full ?? null);
    },
    cacheSessionTranscript: (id, messages, window) => {
      cacheCalls.push({ id, messages, window });
    },
  };
  const get = () => state;
  const set = (patch) => {
    state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  };
  const slice = createTranscriptSlice({
    get,
    set,
    runtime,
    promptAttachmentsFromMessage: () => [],
    viewingSessionIdForPrompt: () => null,
    flushPendingSessionConfiguration: async () => {},
  });
  return { slice, get, set, boundedReads, fullReads, cacheCalls, liveRows, historyWindow, readingView };
}

/** The live view a cancelled edit must leave untouched, by identity. */
function assertLiveViewUnchanged(h) {
  const state = h.get();
  assert.equal(state.messages, h.liveRows, "live messages identity unchanged");
  assert.equal(state.sessionHistory.s, h.historyWindow, "history window identity unchanged");
  assert.equal(state.transcriptViews.s, h.readingView, "reading view identity unchanged");
  assert.equal(state.retainedTranscripts.s, h.liveRows, "retained pane identity unchanged");
  assert.deepEqual(h.cacheCalls, [], "no transcript cache publication");
  assert.deepEqual(h.fullReads, [], "no full-history read");
}

const canonicalOld = (content = "complete original body") =>
  user("old", content, { attachments: [attachment] });

for (const [name, history] of [
  ["paged", { messageStart: 120, hasMoreBefore: true }],
  ["content-limited", { messageStart: 0, hasMoreBefore: false, contentLimited: true }],
  ["child-payload projected", { messageStart: 0, hasMoreBefore: false, childPayloadProjected: true }],
]) {
  test(`opening an edit on a ${name} transcript reads only the target row and publishes nothing`, async (t) => {
    const target = canonicalOld();
    const h = harness(t, { history, bounded: [target] });

    const prepared = await h.slice.prepareUserMessageEdit("old");

    assert.equal(prepared, target, "the editor seeds from the canonical stored row");
    assert.deepEqual(prepared.attachments, [attachment]);
    assert.deepEqual(
      h.boundedReads,
      [{ id: "s", options: { messageAround: "old", messageLimit: 1 } }],
      "exactly the bounded single-target query: no contentLimit, no projectChildPayloads",
    );
    assertLiveViewUnchanged(h);

    // Cancel is the MessageRow local path: it drops only its local edit seed
    // and calls nothing in the store. Dropping the returned row here must
    // therefore leave the same untouched live view.
    let editFull = prepared;
    editFull = null;
    assert.equal(editFull, null);
    assertLiveViewUnchanged(h);
  });
}

test("the bounded target read preserves a body longer than any display cap, uncapped", async (t) => {
  const body = `log ${"x".repeat(70_000)} tail`;
  const target = canonicalOld(body);
  const h = harness(t, { bounded: [target] });

  const prepared = await h.slice.prepareUserMessageEdit("old");

  assert.equal(prepared, target);
  assert.equal(prepared.content, body);
  assertLiveViewUnchanged(h);
});

test("opening an edit on an unwindowed transcript needs no host read", async (t) => {
  const liveTarget = user("only", "full body", { attachments: [attachment] });
  const h = harness(t, {
    history: { hasMoreBefore: false },
    live: [liveTarget],
    bounded: () => assert.fail("an unwindowed target must not re-read the host"),
  });

  const prepared = await h.slice.prepareUserMessageEdit("only");

  assert.equal(prepared, liveTarget);
  assert.deepEqual(h.boundedReads, []);
  assertLiveViewUnchanged(h);
});

test("a bounded answer with the exact id but a non-user role opens no editor", async (t) => {
  const h = harness(t, { bounded: [assistant("a1")] });

  assert.equal(await h.slice.prepareUserMessageEdit("a1"), null);
  assert.deepEqual(h.boundedReads, [
    { id: "s", options: { messageAround: "a1", messageLimit: 1 } },
  ]);
  assertLiveViewUnchanged(h);
});

test("a bounded answer for a different row (native latest-page fallback) opens no editor", async (t) => {
  const h = harness(t, { bounded: [user("latest", "someone else")] });

  assert.equal(await h.slice.prepareUserMessageEdit("old"), null);
  assertLiveViewUnchanged(h);
});

test("a bounded answer with no session opens no editor", async (t) => {
  const h = harness(t, { bounded: null });

  assert.equal(await h.slice.prepareUserMessageEdit("old"), null);
  assertLiveViewUnchanged(h);
});

test("a failed bounded read is observable and opens no editor", async (t) => {
  const h = harness(t, {
    bounded: () => Promise.reject(new Error("host read failed")),
  });

  assert.equal(await h.slice.prepareUserMessageEdit("old"), null);
  assert.deepEqual(h.get().toasts, ["host read failed"]);
  assertLiveViewUnchanged(h);
});

for (const [name, change] of [
  ["session switch", (h) => h.set({ activeSessionId: "other" })],
  ["running turn", (h) => h.set({ isRunning: true })],
  ["selection in flight", (h) => h.set({ selectingSessionId: "s" })],
  ["newer messages", (h) => h.set({ messages: [user("tail", "edited")] })],
]) {
  test(`a late ${name} during edit preparation returns no stale editor`, async (t) => {
    const pending = deferred();
    const h = harness(t, { bounded: () => pending.promise });
    const before = h.get();

    const request = h.slice.prepareUserMessageEdit("old");
    change(h);
    const afterChange = h.get();
    pending.resolve({ session: { id: "s", messages: [canonicalOld()] } });

    assert.equal(await request, null);
    assert.equal(h.get().messages, afterChange.messages, "the late read published nothing");
    assert.equal(h.get().sessionHistory, afterChange.sessionHistory);
    assert.equal(h.get().transcriptViews, before.transcriptViews);
    assert.equal(h.get().retainedTranscripts, before.retainedTranscripts);
    assert.deepEqual(h.cacheCalls, []);
    assert.deepEqual(h.fullReads, []);
  });
}

test("aborting a pending edit preparation returns no stale editor", async (t) => {
  const pending = deferred();
  const h = harness(t, { bounded: () => pending.promise });
  const controller = new AbortController();

  const request = h.slice.prepareUserMessageEdit("old", controller.signal);
  controller.abort();
  pending.resolve({ session: { id: "s", messages: [canonicalOld()] } });

  assert.equal(await request, null);
  assertLiveViewUnchanged(h);
});

test("submitting an edit still full-hydrates, publishes canonical input, and keeps the full prefix", async (t) => {
  const full = [
    user("first", "canonical first"),
    canonicalOld(),
    assistant("a1"),
    user("tail", "tail"),
  ];
  const h = harness(t, { full, allowFullRead: true, bounded: [canonicalOld()] });
  const prompts = [];
  t.mock.method(api, "prompt", async (request) => {
    prompts.push(request);
    return { ok: true };
  });

  assert.equal(await h.slice.editUserMessage("old", "replacement"), true);

  assert.deepEqual(h.fullReads, [{ id: "s", cache: false }], "submit full-hydrates exactly once");
  assert.deepEqual(h.boundedReads, [], "submit never takes the bounded editor read");
  assert.equal(h.cacheCalls.length, 1, "submission retains the publication seam");
  assert.equal(h.cacheCalls[0].messages, full);
  assert.deepEqual(h.get().sessionHistory.s, { messageStart: 0, hasMoreBefore: false });
  assert.equal(prompts.length, 1);
  assert.equal(prompts[0].truncateFromMessageId, "old", "the host truncates by id");
  assert.equal(prompts[0].content, "replacement");
  // The optimistic row replaces the target; rows before it are the canonical prefix.
  assert.equal(h.get().messages[0].content, "canonical first", "prefix rows are canonical");
  assert.equal(h.get().messages.at(-1).content, "replacement");
});
