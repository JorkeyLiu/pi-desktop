/**
 * A fork answer is a page, not the whole child transcript.
 *
 * The host stores the child in full; the desktop asks for its newest page and
 * the response's window fields say which page arrived. These tests drive the
 * real session slice and the real coordination helper through the `api.forkSession`
 * edge, so the committed window, the duplicate-click guard, and the stale
 * navigation rule are all observed as the renderer would see them.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { createSessionCoordination } = await import(
  "../src/stores/runtime/session-coordination.ts"
);
const { createTranscriptSlice } = await import(
  "../src/stores/slices/transcript-slice.ts"
);
const { api } = await import("../src/lib/api.ts");
const { FORK_INITIAL_WINDOW } = await import("../src/lib/session-fork.ts");
const { default: i18next } = await import("i18next");
await i18next.init({
  lng: "en",
  resources: {
    en: {
      translation: {
        chat: { untitledTask: "Untitled", sessionTranscriptEmpty: "History unreadable" },
        nav: { branchTitle: "{{title}} (branch)" },
        errors: { sessionNotFound: "Session not found" },
      },
    },
  },
});

const user = (id, content) => ({ id, role: "user", content, status: "complete" });
/** The `api.forkSession` answer: the session plus the bounds the request asked for. */
const answer = (session) => ({ session, bounds: FORK_INITIAL_WINDOW });
const assistant = (id, content) => ({ id, role: "assistant", content, status: "complete" });

/** A fork answer the host buffered: one page of a long child transcript. */
const boundedChild = (sourceId, title) => ({
  id: `child-of-${sourceId}`,
  title,
  mode: "agent",
  agentId: "agent",
  messages: [user("c1", "newest page first row"), assistant("c2", "newest page last row")],
  messageStart: 3900,
  hasMoreBefore: true,
});

/** A legacy answer: the host shipped the child transcript in full. */
const fullChild = (sourceId, title) => ({
  id: `child-of-${sourceId}`,
  title,
  mode: "agent",
  agentId: "agent",
  messages: [user("c1", "first row"), assistant("c2", "last row")],
});

function harness(t, { activeId, panes, fork, canonical } = {}) {
  const sessions = Object.keys(panes).map((id) => ({ id, title: `Task ${id}`, mode: "agent" }));
  let state = {
    activeSessionId: activeId,
    selectingSessionId: undefined,
    isRunning: false,
    runningSessions: {},
    messages: [...panes[activeId]],
    sessions,
    sessionHistory: {},
    transcriptViews: {},
    sessionMeta: {},
    sessionCompactions: {},
    planningStates: {},
    retainedSessionIds: Object.keys(panes),
    retainedTranscripts: Object.fromEntries(
      Object.entries(panes).map(([id, rows]) => [id, [...rows]]),
    ),
    workPanelContexts: {},
    workPanelTabs: [],
    workPanelOpen: false,
    navStack: [{ page: "chat", sessionId: activeId }],
    navIndex: 0,
    toasts: [],
    showToast: (message, options) => {
      state = { ...state, toasts: [...state.toasts, { message, options }] };
    },
    error: null,
    errorCode: null,
    restorePendingPlan: async () => {},
    restorePendingInteractive: async () => {},
    returnToLatestTranscript: () => {},
  };
  let intent = 0;
  let invalidations = 0;
  const cached = new Map();
  const runtime = {
    beginNavigationIntent: () => ++intent,
    navigationIntentIsCurrent: (value) => value === intent,
    cacheSessionTranscript: (id, messages) => cached.set(id, messages),
    invalidateSessionList: () => {
      invalidations += 1;
    },
    // A capped branch must read the canonical transcript before a submit or
    // retry acts on it (opening an editor takes the bounded target read
    // instead); any other fork must not hydrate the source at all.
    loadFullSessionMessages: () =>
      canonical ? Promise.resolve(canonical) : assert.fail("a fork must not hydrate the source"),
  };
  const access = {
    get: () => state,
    set: (update) => {
      state = { ...state, ...(typeof update === "function" ? update(state) : update) };
    },
    runtime,
    decorateSessions: (list) => list,
    withoutRecordKey: (record, key) =>
      Object.fromEntries(Object.entries(record).filter(([id]) => id !== key)),
  };
  const coordination = createSessionCoordination(access);
  const slice = createSessionSlice({ ...access, ...coordination });
  const transcript = createTranscriptSlice({
    ...access,
    promptAttachmentsFromMessage: () => [],
    viewingSessionIdForPrompt: () => null,
    flushPendingSessionConfiguration: async () => {},
  });
  // The real store merges every slice into one state, and the transcript
  // actions reach each other through it.
  access.set({
    editUserMessage: (messageId, content, attachments) =>
      transcript.editUserMessage(messageId, content, attachments),
  });
  const calls = [];
  t.mock.method(api, "forkSession", (id, title, anchor) => {
    calls.push({ id, title, anchor });
    return fork
      ? fork(id, title, anchor, { calls, state })
      : Promise.resolve(answer(fullChild(id, title)));
  });
  return {
    slice,
    transcript,
    coordination,
    calls,
    cached,
    runtime,
    invalidations: () => invalidations,
    get: access.get,
    set: access.set,
  };
}

test("a bounded fork answer commits the page it carried", async (t) => {
  const h = harness(t, {
    activeId: "A",
    panes: { A: [user("u1", "hi"), assistant("a1", "reply")] },
    fork: (id, title) => Promise.resolve(answer(boundedChild(id, title))),
  });

  await h.slice.forkSession("A");

  assert.equal(h.calls.length, 1);
  assert.deepEqual(
    h.get().sessionHistory["child-of-A"],
    { messageStart: 3900, hasMoreBefore: true, contentLimited: true },
    "the committed window opens where the returned page starts",
  );
  assert.deepEqual(
    h.cached.get("child-of-A").map((message) => message.id),
    ["c1", "c2"],
    "the child paints from the page it arrived with",
  );
  assert.ok(
    h.get().sessions.some((session) => session.id === "child-of-A"),
    "the child is listed whichever navigation owns the view",
  );
});

test("a legacy answer with no requested bounds keeps the closed window", async (t) => {
  const h = harness(t, {
    activeId: "A",
    panes: { A: [user("u1", "hi")] },
    // A backend that cannot scope a fork answer (native import, older host)
    // returns the child whole and the desktop asked it for no bounds.
    fork: (id, title) => Promise.resolve({ session: fullChild(id, title) }),
  });

  await h.slice.forkSession("A");

  assert.deepEqual(
    h.get().sessionHistory["child-of-A"],
    { messageStart: 0, hasMoreBefore: false },
    "nothing older exists to page toward",
  );
});

test("a second branch click while the fork runs joins the first", async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness(t, {
    activeId: "A",
    panes: { A: [user("u1", "hi")] },
    fork: async (id, title) => {
      await gate;
      return answer(boundedChild(id, title));
    },
  });

  const first = h.slice.forkSession("A");
  const second = h.slice.forkSession("A");
  assert.equal(h.calls.length, 1, "one click reaches the host once");
  release();
  await Promise.all([first, second]);

  assert.equal(h.calls.length, 1);
  assert.equal(h.get().activeSessionId, "child-of-A");
  assert.equal(
    h.get().sessions.filter((session) => session.id === "child-of-A").length,
    1,
    "the child is published once",
  );

  // The guard is gone once the work settled, so an explicit re-branch works.
  await h.slice.forkSession("A");
  assert.equal(h.calls.length, 2);
});

test("a failed fork clears its guard and keeps the error observable", async (t) => {
  let rejectFirst = true;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness(t, {
    activeId: "A",
    panes: { A: [user("u1", "hi")] },
    fork: async (id, title) => {
      await gate;
      if (rejectFirst) throw new Error("host refused the branch");
      return answer(boundedChild(id, title));
    },
  });

  const first = h.slice.forkAssistantMessage("missing-anchor", "A");
  await first;
  assert.equal(h.calls.length, 0, "a stale reply anchor never reaches the host");

  const fork = h.slice.forkSession("A");
  release();
  await assert.rejects(fork, /host refused the branch/);
  assert.equal(h.calls.length, 1);

  // The next attempt is a new request, not a joined dead promise.
  rejectFirst = false;
  await h.slice.forkSession("A");
  assert.equal(h.calls.length, 2);
  assert.ok(h.get().sessions.some((session) => session.id === "child-of-A"));
});

test("a second reply-branch click while the fork runs joins the first", async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness(t, {
    activeId: "A",
    panes: { A: [user("u1", "hi"), assistant("a1", "reply")] },
    fork: async (id, title) => {
      await gate;
      return answer(boundedChild(id, title));
    },
  });

  const first = h.slice.forkAssistantMessage("a1");
  const second = h.slice.forkAssistantMessage("a1");
  assert.equal(h.calls.length, 1);
  release();
  await Promise.all([first, second]);
  assert.equal(h.calls.length, 1);
  assert.equal(h.get().activeSessionId, "child-of-A");
});

test("a fork answered after a newer navigation still lists the child", async (t) => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness(t, {
    activeId: "A",
    panes: { A: [user("u1", "hi")] },
    fork: async (id, title) => {
      await gate;
      return answer(boundedChild(id, title));
    },
  });

  const fork = h.slice.forkSession("A");
  // Another navigation takes over the view while the host is still working.
  h.runtime.beginNavigationIntent();
  h.set({
    activeSessionId: "B",
    navStack: [...h.get().navStack, { page: "chat", sessionId: "B" }],
    navIndex: 1,
  });
  release();
  await fork;

  assert.ok(
    h.get().sessions.some((session) => session.id === "child-of-A"),
    "the durable child must reach the sidebar",
  );
});

test("a short capped branch is canonical before an edit or retry can act on it", async (t) => {
  // A user pasted a long reference. The host stored it whole; the bounded answer
  // carries the display copy, and this child is short enough that no older page
  // exists. Paging is therefore not what makes the answer non-canonical.
  const original = `paste ${"x".repeat(70_000)}`;
  const capped = `${original.slice(0, 1_500)}…`;
  const child = (id, title) => ({
    id: `child-of-${id}`,
    title,
    mode: "agent",
    agentId: "agent",
    messages: [user("c1", capped), assistant("c2", "reply")],
  });
  const canonical = [user("c1", original), assistant("c2", "reply")];

  const editHarness = harness(t, {
    activeId: "A",
    panes: { A: [user("u1", "hi"), assistant("a1", "reply")] },
    fork: (id, title) => Promise.resolve(answer(child(id, title))),
    canonical,
  });
  await editHarness.slice.forkSession("A");

  assert.deepEqual(
    editHarness.get().sessionHistory["child-of-A"],
    { messageStart: 0, hasMoreBefore: false, contentLimited: true },
    "a capped short branch is a display frame, not canonical action input",
  );
  assert.equal(editHarness.get().messages[0].content, capped);
  assert.ok(editHarness.invalidations() > 0, "the fork invalidated in-flight list reads");

  // The real edit entry seeds the editor from the stored original through
  // the bounded single-target read — not the harness's full canonical read,
  // which stays reserved for submit/retry below — and publishes nothing into
  // the live view: merely opening (and cancelling) the editor leaves the
  // display copy and its marker untouched.
  const boundedReads = [];
  t.mock.method(api, "getSession", async (id, options) => {
    boundedReads.push({ id, options });
    return { session: { id, messages: [canonical[0]] } };
  });
  const prepared = await editHarness.transcript.prepareUserMessageEdit("c1");
  assert.deepEqual(boundedReads, [
    { id: "child-of-A", options: { messageAround: "c1", messageLimit: 1 } },
  ]);
  assert.equal(prepared?.content, original, "the editor opens on the stored original");
  assert.deepEqual(
    editHarness.get().sessionHistory["child-of-A"],
    { messageStart: 0, hasMoreBefore: false, contentLimited: true },
    "opening the editor does not clear the display-only marker",
  );
  assert.equal(editHarness.get().messages[0].content, capped, "the live view keeps the display copy");

  // The real retry path re-sends that same original, never the capped copy.
  const sent = [];
  t.mock.method(api, "prompt", async (request) => {
    sent.push(request.content);
    return { ok: true };
  });
  const retryHarness = harness(t, {
    activeId: "A",
    panes: { A: [user("u1", "hi"), assistant("a1", "reply")] },
    fork: (id, title) => Promise.resolve(answer(child(id, title))),
    canonical,
  });
  await retryHarness.slice.forkSession("A");
  await retryHarness.transcript.retryAssistantMessage("c2");

  assert.deepEqual(sent, [original], "the retry re-sends the stored original");
});
