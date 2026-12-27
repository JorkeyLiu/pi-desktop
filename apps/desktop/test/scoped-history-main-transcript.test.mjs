/**
 * The main conversation reads its own scope.
 *
 * A long delegation chain can fill an entire physical transcript with rows that
 * belong under a `Task` card. The reader's page budget must therefore count the
 * conversation's own top-level records, not the delegate's child rows, and the
 * selection must not walk the window backwards looking for a renderable row when
 * the answer already is one scoped page.
 *
 * A backend without scoped history omits the echo and keeps the legacy physical
 * behavior the walk exists for; that fallback is asserted here explicitly.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { useAppStore } = await import("../src/stores/app-store.ts");
const { api, normalizeSessionHistoryReadOptions } = await import("../src/lib/api.ts");
const { MAIN_HISTORY_SCOPE } = await import("@pi-desktop/shared");
const { buildTranscriptEntries } = await import("../src/lib/assistant-turns.ts");
const { findSubagentHistoryEntry } = await import("../src/lib/subagent-history.ts");

const stamp = (index) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();

const userRow = (index) => ({
  id: `u-${index}`,
  role: "user",
  content: `request ${index}`,
  createdAt: stamp(index),
});

const assistantRow = (index) => ({
  id: `a-${index}`,
  role: "assistant",
  content: `answer ${index}`,
  createdAt: stamp(index),
});

const taskRow = (index, toolCallId = `task-${index}`) => ({
  id: toolCallId,
  role: "tool",
  toolName: "Task",
  toolCallId,
  toolArgs: { prompt: "delegate" },
  content: "delegated",
  createdAt: stamp(index),
});

const childRow = (index, parentToolCallId = "task-1") => ({
  id: `child-${index}`,
  role: "tool",
  toolName: "Read",
  toolCallId: `read-${index}`,
  parentToolCallId,
  toolArgs: { path: `file-${index}.ts` },
  content: `read file-${index}`,
  createdAt: stamp(index),
});

const mainPage = (id, messages, options = {}) => ({
  session: {
    id,
    title: "Conversation",
    messages,
    messageStart: options.messageStart ?? 0,
    messageEnd: options.messageEnd,
    hasMoreBefore: options.hasMoreBefore === true,
    hasMoreAfter: options.hasMoreAfter === true,
    // The physical transcript is thousands of records long; the scoped page is
    // a hundred of the conversation's own rows.
    messageCount: options.messageCount ?? 5000,
    ...(options.historyScope ? { historyScope: options.historyScope } : {}),
    ...(options.historyContext ? { historyContext: options.historyContext } : {}),
    ...(options.navigationParent ? { navigationParent: options.navigationParent } : {}),
  },
});

function seedStore(id) {
  useAppStore.setState({
    sessions: [
      {
        id,
        title: "Conversation",
        mode: "agent",
        providerId: "p",
        modelId: "m",
        messageCount: 5000,
      },
    ],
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
    runningSessions: {},
    selectingSessionId: undefined,
    isRunning: false,
    page: "chat",
    workspace: null,
    activeProjectPath: undefined,
    draftConfiguration: null,
    navStack: [{ page: "chat", sessionId: id }],
    navIndex: 0,
    providers: [{ id: "p", enabled: true, authKind: "none", models: [{ id: "m" }] }],
    settings: { defaultProviderId: "p", defaultModelId: "m", defaultMode: "agent" },
    restorePendingPlan: async () => {},
    restorePendingInteractive: async () => {},
  });
}

test("a main-scoped open reads one bounded page of the conversation's own rows", async (t) => {
  const id = "topic-scoped-main";
  seedStore(id);
  const calls = [];
  // Thousands of child records sit physically behind this page; a scoped read
  // answers with the conversation's own top-level tail only.
  const tail = Array.from({ length: 98 }, (_, index) => assistantRow(4900 + index));
  tail.splice(40, 0, taskRow(2940));
  tail.splice(80, 0, userRow(4980));
  t.mock.method(api, "getSession", async (sessionId, options) => {
    calls.push({ id: sessionId, options });
    return mainPage(id, tail, {
      messageStart: 4900,
      messageEnd: 5000,
      hasMoreBefore: true,
      hasMoreAfter: false,
      historyScope: MAIN_HISTORY_SCOPE,
    });
  });

  await useAppStore.getState().selectSession(id);
  const state = useAppStore.getState();
  assert.equal(calls.length, 1, "the main open is one bounded read, not a walk");
  assert.deepEqual(calls[0].options.historyScope, { kind: "main" });
  assert.equal(calls[0].options.messageLimit, 100);
  assert.equal(calls[0].options.messageBefore, undefined);
  assert.equal(state.messages.length, 100, "the page is bounded");
  assert.equal(
    state.messages.filter((message) => message.parentToolCallId).length,
    0,
    "delegate child rows never enter the main page",
  );
  assert.deepEqual(state.sessionHistory[id], {
    messageStart: 4900,
    hasMoreBefore: true,
    contentLimited: true,
    scope: { kind: "main" },
  });
  // Visible-row count is the scoped page size: child rows folded under a
  // Task card are not transcript rows, so retaining any that the live cache
  // already holds does not change what the reader counts as rows.
  assert.equal(
    buildTranscriptEntries(state.messages).visible.length,
    100,
    "the visible transcript rows are exactly the scoped page",
  );
});

test("older main paging keeps the main scope and the physical cursor", async (t) => {
  const id = "topic-scoped-main-paging";
  seedStore(id);
  const calls = [];
  t.mock.method(api, "getSession", async (sessionId, options) => {
    calls.push({ id: sessionId, options });
    if (options?.messageBefore === undefined) {
      return mainPage(id, [assistantRow(20)], {
        messageStart: 20,
        messageEnd: 20,
        hasMoreBefore: true,
        historyScope: MAIN_HISTORY_SCOPE,
      });
    }
    return mainPage(id, [assistantRow(10), taskRow(11)], {
      messageStart: 10,
      hasMoreBefore: false,
      historyScope: MAIN_HISTORY_SCOPE,
    });
  });

  await useAppStore.getState().selectSession(id);
  await useAppStore.getState().loadTranscriptPage(id, "before");
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].options.historyScope, { kind: "main" });
  assert.equal(calls[1].options.messageBefore, 20, "the window cursor is the physical start");
  const state = useAppStore.getState();
  const view = state.transcriptViews[id];
  assert.equal(view.scope?.kind, "main", "the range keeps reading its scope");
  assert.equal(view.messageStart, 10, "the older page moves the reading edge");
  assert.equal(view.hasMoreBefore, false, "the older page owns the head flag");
  assert.equal(
    view.messages.filter((message) => message.parentToolCallId).length,
    0,
    "paging never pulls delegate rows into the main range",
  );
});

test("search navigation stays a legacy physical read and keeps its navigation parent", async (t) => {
  const id = "topic-scoped-main-search";
  seedStore(id);
  const calls = [];
  const parent = {
    id: "task-9",
    role: "tool",
    toolName: "Task",
    toolCallId: "task-9",
    content: "delegated",
    createdAt: stamp(9),
  };
  t.mock.method(api, "getSession", async (sessionId, options) => {
    calls.push({ id: sessionId, options });
    if (options?.messageAround) {
      return mainPage(id, [childRow(30, "task-9")], {
        messageStart: 29,
        messageEnd: 31,
        navigationParent: parent,
      });
    }
    // A backend without scoped history: the main page still answers the
    // physical transcription, so the child row navigates inline as it always
    // did.
    return mainPage(id, [assistantRow(1)], {
      messageStart: 1,
      hasMoreBefore: false,
    });
  });

  await useAppStore.getState().selectSession(id);
  await useAppStore.getState().navigateTranscript({
    sessionId: id,
    messageId: "child-30",
    query: "file-30",
  });
  const search = calls.find((call) => call.options?.messageAround);
  assert.ok(search, "search issues an around read");
  assert.equal(
    search.options.historyScope,
    undefined,
    "search must not scope away the child row it is looking for",
  );
  const view = useAppStore.getState().transcriptViews[id];
  assert.equal(view.focus?.messageId, "child-30");
  assert.equal(view.parentMessage?.id, "task-9");
  assert.ok(
    view.messages.some((message) => message.id === "child-30"),
    "the search target stays visible",
  );
});

test("a backend without the scope echo keeps the legacy physical behavior", async (t) => {
  const id = "topic-legacy-host";
  seedStore(id);
  const calls = [];
  // A child-only tail: nothing the transcript draws, so the legacy walk runs.
  const tail = Array.from({ length: 100 }, (_, index) => childRow(400 + index));
  t.mock.method(api, "getSession", async (sessionId, options) => {
    calls.push({ id: sessionId, options });
    if (options?.messageBefore === undefined) {
      return mainPage(id, tail, {
        messageStart: 400,
        messageEnd: 499,
        hasMoreBefore: true,
      });
    }
    return mainPage(id, [userRow(0), taskRow(1)], { messageStart: 0, hasMoreBefore: false });
  });

  await useAppStore.getState().selectSession(id);
  const state = useAppStore.getState();
  assert.equal(calls.length, 2, "the legacy walk still widens a child-only tail");
  assert.deepEqual(calls[0].options.historyScope, { kind: "main" }, "the request carries the scope");
  assert.equal(
    calls[1].options.messageBefore,
    400,
    "an unanswered scope leaves the physical pagination intact",
  );
  assert.equal(
    state.messages.filter((message) => message.parentToolCallId).length,
    100,
    "a legacy answer is never filtered locally",
  );
  assert.deepEqual(state.sessionHistory[id], {
    messageStart: 0,
    hasMoreBefore: false,
    contentLimited: true,
  });
});

test("a scoped child search opens the delegate's own view and keeps the main range", async (t) => {
  const id = "topic-scoped-main-child-search";
  seedStore(id);
  const calls = [];
  const parent = taskRow(9, "task-9");
  t.mock.method(api, "getSession", async (sessionId, options) => {
    calls.push({ id: sessionId, options });
    if (options?.messageAround) {
      // The physical answer locates the child row and names its chain.
      return mainPage(id, [childRow(30, "task-9")], {
        messageStart: 29,
        messageEnd: 31,
        navigationParent: parent,
      });
    }
    if (options?.historyScope?.kind === "delegation") {
      return mainPage(id, [childRow(30, "task-9")], {
        messageStart: 30,
        historyScope: options.historyScope,
        historyContext: [parent],
      });
    }
    return mainPage(id, [assistantRow(1)], {
      messageStart: 1,
      hasMoreBefore: false,
      historyScope: MAIN_HISTORY_SCOPE,
    });
  });

  await useAppStore.getState().selectSession(id);
  await useAppStore.getState().navigateTranscript({
    sessionId: id,
    messageId: "child-30",
    query: "file-30",
  });
  // The delegate read is dispatched without blocking the navigation action.
  await new Promise((resolve) => setTimeout(resolve, 0));

  const state = useAppStore.getState();
  assert.equal(
    state.transcriptViews[id],
    undefined,
    "the main range is not replaced with a physical child window",
  );
  assert.equal(state.workPanelOpen, true, "the delegate's own view opens");
  assert.ok(
    state.workPanelTabs.some((tab) => tab.kind === "subagent" && tab.resource === "task-9"),
    "the tab is keyed by the chain identity behind the child row",
  );
  const delegationCall = calls.find((call) => call.options?.historyScope?.kind === "delegation");
  assert.ok(delegationCall, "the delegate view read its own scope");
  assert.deepEqual(delegationCall.options.historyScope, { kind: "delegation", id: "task-9" });
  assert.equal(delegationCall.options.messageAround, "child-30", "the target is centered");
  const entry = state.subagentHistory[id]["task-9"];
  assert.equal(entry.focus?.messageId, "child-30", "the target focus is kept");
  assert.equal(entry.focus?.query, "file-30");
});
const deferred = () => {
  let resolve; let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)); };
function seedMismatch(id) {
  seedStore(id);
  useAppStore.setState({
    sessions: [{ id, title: "Conversation", mode: "agent", providerId: "p", modelId: "m", messageCount: 2, projectPath: "/other" }],
    activeProjectPath: "/mine",
  });
}
function captureOpenTiming(t) {
  const lines = [];
  t.mock.method(console, "debug", (...args) => { if (args[0] === "[session-open timing]") lines.push(args[1]); });
  return lines;
}

test("behavior: cached detail commits before workspace alignment completes (F4)", async (t) => {
  const id = "topic-open-cached-before-align";
  seedMismatch(id);
  const detailGate = deferred();
  const alignGate = deferred();
  t.mock.method(api, "getSession", async () => detailGate.promise);
  useAppStore.setState({ activateProject: async () => alignGate.promise });
  const opening = useAppStore.getState().selectSession(id);
  detailGate.resolve(mainPage(id, [assistantRow(1), assistantRow(2)], { messageStart: 0, messageEnd: 2, hasMoreBefore: false, historyScope: MAIN_HISTORY_SCOPE }));
  await flush();
  const during = useAppStore.getState();
  assert.equal(during.activeSessionId, id, "cached content is visible while alignment is still pending");
  assert.deepEqual(during.messages.map((m) => m.id), ["a-1", "a-2"]);
  alignGate.resolve({ path: "/other" });
  await opening;
  const after = useAppStore.getState();
  assert.equal(after.selectingSessionId, undefined);
  assert.deepEqual(after.messages.map((m) => m.id), ["a-1", "a-2"]);
});

test("behavior: alignment failure does not break the open (F3, stage-2 convergence)", async (t) => {
  const id = "topic-open-align-fails-late-detail";
  seedMismatch(id);
  const detailGate = deferred();
  t.mock.method(api, "getSession", async () => detailGate.promise);
  useAppStore.setState({ activateProject: async () => null });
  const opening = useAppStore.getState().selectSession(id);
  await flush();
  // Alignment returned null (host sync failed): the open must not reject
  // or settle early. It proceeds to the detail read and commits normally;
  // project focus is derived from the open session, not the alignment.
  detailGate.resolve(mainPage(id, [assistantRow(7)], { messageStart: 0, messageEnd: 1, hasMoreBefore: false, historyScope: MAIN_HISTORY_SCOPE }));
  await opening;
  const state = useAppStore.getState();
  assert.equal(state.activeSessionId, id, "selection commits despite failed alignment");
  assert.equal(state.selectingSessionId, undefined, "selecting cleared after the open settles");
  assert.ok(state.messages.some((m) => m.id === "a-7"), "detail content committed");
});

test("behavior: opening emits exactly one timing line, cached offset precedes the post-alignment repeat (F1/F5)", async (t) => {
  const id = "topic-open-timing-single";
  seedMismatch(id);
  const lines = captureOpenTiming(t);
  const alignGate = deferred();
  t.mock.method(api, "getSession", async () => mainPage(id, [assistantRow(3)], { messageStart: 0, messageEnd: 1, hasMoreBefore: false, historyScope: MAIN_HISTORY_SCOPE }));
  useAppStore.setState({ activateProject: async () => { await new Promise((r) => setTimeout(r, 15)); return alignGate.promise; } });
  const opening = useAppStore.getState().selectSession(id);
  await flush();
  alignGate.resolve({ path: "/other" });
  await opening;
  assert.equal(lines.length, 1, "exactly one session-open timing line");
  assert.equal(lines[0].intentCurrentAtEmit, true);
  assert.equal(lines[0].alignBranch, "mismatch");
  assert.equal(typeof lines[0].commits.cached, "number", "first cached commit is recorded");
  assert.equal(typeof lines[0].commits.cachedAgain, "number", "post-alignment repeat uses its own label");
  assert.ok(lines[0].commits.cached < lines[0].commits.cachedAgain, "cached offset is not overwritten by the later repeat");
  assert.equal(typeof lines[0].commits.final, "number");
});

test("behavior: a superseded intent never commits its cached detail and its timing line says intentCurrentAtEmit=false", async (t) => {
  const idA = "topic-open-superseded-a";
  const idB = "topic-open-replacing-b";
  seedMismatch(idA);
  useAppStore.setState({
    sessions: [
      ...useAppStore.getState().sessions,
      { id: idB, title: "Conversation B", mode: "agent", providerId: "p", modelId: "m", messageCount: 1, projectPath: "/other" },
    ],
  });
  const lines = captureOpenTiming(t);
  const detailGateA = deferred();
  const alignGate = deferred();
  t.mock.method(api, "getSession", async (sessionId) => {
    if (sessionId === idA) return detailGateA.promise;
    return mainPage(idB, [assistantRow(50)], { messageStart: 0, messageEnd: 1, hasMoreBefore: false, historyScope: MAIN_HISTORY_SCOPE });
  });
  useAppStore.setState({ activateProject: async () => alignGate.promise });
  const openingA = useAppStore.getState().selectSession(idA);
  const openingB = useAppStore.getState().selectSession(idB);
  await flush();
  assert.equal(useAppStore.getState().activeSessionId, idB, "the replacing open paints its cached row");
  assert.deepEqual(useAppStore.getState().messages.map((m) => m.id), ["a-50"]);
  // A's detail lands late, after B superseded A's intent: the cache fills
  // but the guarded cached commit must stay silent.
  detailGateA.resolve(mainPage(idA, [assistantRow(1)], { messageStart: 0, messageEnd: 1, hasMoreBefore: false, historyScope: MAIN_HISTORY_SCOPE }));
  await flush();
  const during = useAppStore.getState();
  assert.equal(during.activeSessionId, idB, "superseded intent does not reclaim the pane");
  assert.deepEqual(during.messages.map((m) => m.id), ["a-50"], "superseded cached rows never commit");
  alignGate.resolve({ path: "/other" });
  await Promise.all([openingA, openingB]);
  const after = useAppStore.getState();
  assert.equal(after.activeSessionId, idB);
  assert.deepEqual(after.messages.map((m) => m.id), ["a-50"]);
  const lineA = lines.find((line) => line.sessionId === idA);
  const lineB = lines.find((line) => line.sessionId === idB);
  assert.equal(lines.length, 2, "one timing line per open");
  assert.equal(lineA.intentCurrentAtEmit, false, "superseded open labels its timing line");
  assert.equal(lineA.commits.cached, undefined, "superseded intent recorded no cached commit");
  assert.equal(lineB.intentCurrentAtEmit, true);
  assert.equal(typeof lineB.commits.cached, "number");
});

test("behavior: a detail settling before the cache fills (empty window not cached) commits nothing and errors nothing until alignment lands", async (t) => {
  const id = "topic-open-empty-window-detail";
  seedMismatch(id);
  const alignGate = deferred();
  let calls = 0;
  t.mock.method(api, "getSession", async () => {
    calls += 1;
    if (calls === 1) {
      // Suspiciously empty unscoped window: messageCount 5000 (mainPage
      // default) with no messages and no scope echo, so the runtime keeps
      // it out of the cache (#795 guard) and the cached commit no-ops.
      return mainPage(id, [], { messageStart: 0, messageEnd: 0, hasMoreBefore: false });
    }
    return mainPage(id, [assistantRow(8), assistantRow(9)], { messageStart: 0, messageEnd: 2, hasMoreBefore: false, historyScope: MAIN_HISTORY_SCOPE });
  });
  useAppStore.setState({ activateProject: async () => alignGate.promise });
  const opening = useAppStore.getState().selectSession(id);
  await flush();
  const during = useAppStore.getState();
  assert.notEqual(during.activeSessionId, id, "nothing cached means nothing to paint early");
  assert.equal(during.messages.length, 0);
  assert.equal(during.selectingSessionId, id, "the open is still in flight behind alignment");
  alignGate.resolve({ path: "/other" });
  await opening;
  // Post-alignment the empty-looking read re-reads once and commits the
  // recovered rows; the silent cached no-op left no error behind.
  const after = useAppStore.getState();
  assert.equal(after.activeSessionId, id);
  assert.deepEqual(after.messages.map((m) => m.id), ["a-8", "a-9"]);
  assert.equal(after.selectingSessionId, undefined);
  assert.equal(calls, 2, "exactly the first read plus the empty-window re-read");
});

test("behavior: live-ingested and cold-opened (Rust span-page shape) windows project identical visible ids and delegate items", async (t) => {
  const makeRows = () => [
    userRow(1),
    taskRow(3),
    childRow(4, "task-3"),
    childRow(5, "task-3"),
    assistantRow(6),
  ];
  const delegateItems = (entries) => entries.flatMap((entry) =>
    (entry.parts ?? []).flatMap((part) =>
      (part.items ?? [])
        .filter((item) => item.delegate)
        .flatMap((item) => item.delegate.items.map((child) => ({ kind: child.kind, id: child.message.id })))));
  // Cold open: stub shaped like the bounded Rust MAIN page — counting rows
  // are the top-level [u-1, task-3, a-6], return set widened with the span
  // children child-4/child-5 in physical order.
  const coldId = "topic-open-cold-span";
  seedStore(coldId);
  t.mock.method(api, "getSession", async () => mainPage(coldId, makeRows(), {
    messageStart: 0, messageEnd: 6, hasMoreBefore: false, historyScope: MAIN_HISTORY_SCOPE,
  }));
  await useAppStore.getState().selectSession(coldId);
  const cold = buildTranscriptEntries(useAppStore.getState().messages);
  // Live ingestion of the same rows through the agent-event path.
  const liveId = "topic-open-live-span";
  seedStore(liveId);
  useAppStore.setState({ activeSessionId: liveId, messages: [] });
  makeRows().forEach((row, index) => {
    useAppStore.getState().handleAgentEvent({
      sessionId: liveId, ts: index + 1,
      event: { type: "message_start", message: row },
    });
    useAppStore.getState().handleAgentEvent({
      sessionId: liveId, ts: index + 1,
      event: { type: "message_end", message: row },
    });
  });
  const live = buildTranscriptEntries(useAppStore.getState().messages);
  assert.deepEqual(live.visible.map((m) => m.id), cold.visible.map((m) => m.id), "visible ids match across live and cold paths");
  assert.deepEqual(live.visible.map((m) => m.id), ["u-1", "task-3", "a-6"]);
  assert.deepEqual(delegateItems(live.entries), delegateItems(cold.entries), "delegate items match across live and cold paths");
  assert.deepEqual(delegateItems(cold.entries), [
    { kind: "tool", id: "child-4" },
    { kind: "tool", id: "child-5" },
  ]);
});

const taggedChildRow = (index, parentToolCallId = "task-3") => ({
  ...childRow(index, parentToolCallId),
  content: "",
  childPayloadSummary: { hasContent: true, hasThinking: false },
});

const spanPage = (id, messages) =>
  mainPage(id, messages, {
    messageStart: 0,
    messageEnd: 5000,
    hasMoreBefore: false,
    historyScope: MAIN_HISTORY_SCOPE,
  });

test("reopening an idle session on a reduced read never downgrades its committed rows", async (t) => {
  const id = "topic-reopen-projected";
  const otherId = "topic-reopen-other";
  seedStore(id);
  useAppStore.setState({
    sessions: [
      ...useAppStore.getState().sessions,
      { id: otherId, title: "Other", mode: "agent", providerId: "p", modelId: "m", messageCount: 1 },
    ],
  });
  const fullPage = [userRow(1), taskRow(3), childRow(4, "task-3"), childRow(5, "task-3"), assistantRow(6)];
  const projectedPage = [
    userRow(1),
    taskRow(3),
    taggedChildRow(4),
    taggedChildRow(5),
    assistantRow(6),
  ];
  let page = fullPage;
  const calls = [];
  t.mock.method(api, "getSession", async (sessionId, options) => {
    calls.push({ id: sessionId, options });
    if (sessionId === otherId) return spanPage(otherId, [assistantRow(50)]);
    return spanPage(id, page);
  });
  // Selection restores an unknown run state from agent.getStatus before the
  // detail read; this fixture is the idle case, so answer idle explicitly
  // (the reduced opt-in below requires a known idle state) and restore the
  // real method in cleanup.
  const getStatusMock = t.mock.method(api, "getStatus", async (sessionId) => ({
    status: { sessionId, isRunning: false, pendingToolConfirmations: 0 },
  }));
  t.after(() => getStatusMock.mock.restore());

  await useAppStore.getState().selectSession(id);
  let state = useAppStore.getState();
  assert.equal(
    state.messages.find((m) => m.id === "child-4")?.content,
    "read file-4",
    "the first open commits the full child rows",
  );

  await useAppStore.getState().selectSession(otherId);
  page = projectedPage;
  await useAppStore.getState().selectSession(id);
  state = useAppStore.getState();

  const reopenCalls = calls.filter((c) => c.id === id);
  assert.equal(
    reopenCalls.at(-1)?.options.projectChildPayloads,
    true,
    "the reopen is a cold bounded main read carrying the opt-in",
  );
  for (const childId of ["child-4", "child-5"]) {
    const committed = state.messages.find((m) => m.id === childId);
    assert.equal(committed?.content, `read file-${childId.slice(6)}`, `${childId} stays full in the renderer`);
    assert.equal(committed?.childPayloadSummary, undefined, `${childId} carries no reduced tag`);
    assert.equal(
      state.retainedTranscripts[id]?.find((m) => m.id === childId)?.content,
      committed.content,
      `${childId} stays full in the retained rows`,
    );
  }
  assert.equal(
    state.sessionHistory[id]?.childPayloadProjected,
    undefined,
    "the committed window marker describes the committed (full) rows",
  );
});

test("a mixed reopen restores known full children and keeps the marker for genuinely reduced ones", async (t) => {
  const id = "topic-reopen-mixed";
  const otherId = "topic-reopen-mixed-other";
  seedStore(id);
  useAppStore.setState({
    sessions: [
      ...useAppStore.getState().sessions,
      { id: otherId, title: "Other", mode: "agent", providerId: "p", modelId: "m", messageCount: 1 },
    ],
  });
  let page = [userRow(1), taskRow(3), childRow(4, "task-3"), assistantRow(6)];
  t.mock.method(api, "getSession", async (sessionId) => {
    if (sessionId === otherId) return spanPage(otherId, [assistantRow(50)]);
    return spanPage(id, page);
  });

  await useAppStore.getState().selectSession(id);
  await useAppStore.getState().selectSession(otherId);
  // child-4 is known-full in the cache; child-9 arrives reduced with no
  // full counterpart anywhere.
  page = [userRow(1), taskRow(3), taggedChildRow(4), taggedChildRow(9), assistantRow(6)];
  await useAppStore.getState().selectSession(id);
  const state = useAppStore.getState();

  const known = state.messages.find((m) => m.id === "child-4");
  assert.equal(known?.content, "read file-4", "the known child is restored to its full row");
  assert.equal(known?.childPayloadSummary, undefined);
  const reducedRow = state.messages.find((m) => m.id === "child-9");
  assert.deepEqual(reducedRow?.childPayloadSummary, { hasContent: true, hasThinking: false });
  assert.equal(
    state.retainedTranscripts[id]?.find((m) => m.id === "child-4")?.content,
    "read file-4",
    "retained rows match the committed selection",
  );
  assert.equal(
    state.sessionHistory[id]?.childPayloadProjected,
    true,
    "the marker stays set while a genuinely reduced row is committed",
  );
});

const mockIdleStatus = (t) =>
  t.mock.method(api, "getStatus", async (sessionId) => ({
    status: { sessionId, isRunning: false, pendingToolConfirmations: 0 },
  }));

test("an idle local open sends delegationRuns together with projectChildFacts", async (t) => {
  const id = "topic-delegation-runs-idle-open";
  seedStore(id);
  mockIdleStatus(t);
  const calls = [];
  t.mock.method(api, "getSession", async (sessionId, options) => {
    calls.push({ id: sessionId, options });
    return mainPage(id, [assistantRow(1)], {
      messageStart: 0,
      messageEnd: 1,
      messageCount: 1,
      hasMoreBefore: false,
      historyScope: MAIN_HISTORY_SCOPE,
    });
  });

  await useAppStore.getState().selectSession(id);
  assert.equal(calls.length, 1, "the open is one bounded read");
  assert.equal(calls[0].options.projectChildFacts, true, "the facts opt-in rides the open");
  assert.equal(calls[0].options.delegationRuns, true, "delegationRuns rides the clamped facts opt-in");
  assert.deepEqual(useAppStore.getState().messages.map((m) => m.id), ["a-1"], "the page commits");
});

test("a running or unknown-state open sends neither opt-in", async (t) => {
  const runningId = "topic-delegation-runs-running";
  seedStore(runningId);
  useAppStore.setState({ runningSessions: { [runningId]: true } });
  const runningCalls = [];
  t.mock.method(api, "getSession", async (sessionId, options) => {
    runningCalls.push({ id: sessionId, options });
    return mainPage(runningId, [assistantRow(1)], {
      messageStart: 0, messageEnd: 1, messageCount: 1, hasMoreBefore: false,
      historyScope: MAIN_HISTORY_SCOPE,
    });
  });
  await useAppStore.getState().selectSession(runningId);
  assert.equal(runningCalls[0].options.projectChildFacts, undefined, "running sessions get no facts opt-in");
  assert.equal(runningCalls[0].options.delegationRuns, undefined, "running sessions get no delegationRuns");

  const unknownId = "topic-delegation-runs-unknown";
  seedStore(unknownId);
  // The status restore answers nothing usable, so the run state stays
  // unknown and the open must take the safe full read. A getStatus that
  // resolves at all still beats the restore budget, so no timer is spent.
  t.mock.method(api, "getStatus", async () => ({ status: undefined }));
  const unknownCalls = [];
  t.mock.method(api, "getSession", async (sessionId, options) => {
    unknownCalls.push({ id: sessionId, options });
    return mainPage(unknownId, [assistantRow(1)], {
      messageStart: 0, messageEnd: 1, messageCount: 1, hasMoreBefore: false,
      historyScope: MAIN_HISTORY_SCOPE,
    });
  });
  await useAppStore.getState().selectSession(unknownId);
  assert.equal(unknownCalls[0].options.projectChildFacts, undefined, "unknown run state gets no facts opt-in");
  assert.equal(unknownCalls[0].options.delegationRuns, undefined, "unknown run state gets no delegationRuns");
});

test("hover prefetch sends delegationRuns only for an idle local session", async (t) => {
  const idleId = "topic-delegation-runs-prefetch-idle";
  seedStore(idleId);
  useAppStore.setState({ runningSessions: { [idleId]: false } });
  const calls = [];
  t.mock.method(api, "getSession", async (sessionId, options) => {
    calls.push({ id: sessionId, options });
    return mainPage(idleId, [assistantRow(1)], {
      messageStart: 0, messageEnd: 1, messageCount: 1, hasMoreBefore: false,
      historyScope: MAIN_HISTORY_SCOPE,
    });
  });
  await useAppStore.getState().prefetchSession(idleId);
  assert.equal(calls[0].options.projectChildFacts, true, "prefetch carries the facts opt-in");
  assert.equal(calls[0].options.delegationRuns, true, "prefetch carries delegationRuns with it");

  for (const [label, id] of [["native", "native-pi:local-1"], ["remote", "remote:host-1:sess-1"]]) {
    seedStore(id);
    calls.length = 0;
    await useAppStore.getState().prefetchSession(id);
    assert.equal(calls[0].options.projectChildFacts, undefined, `${label} prefetch has no facts opt-in`);
    assert.equal(calls[0].options.delegationRuns, undefined, `${label} prefetch has no delegationRuns`);
  }
});

test("older paging and delegation detail reads never carry delegationRuns", async (t) => {
  const id = "topic-delegation-runs-paging";
  seedStore(id);
  mockIdleStatus(t);
  const calls = [];
  t.mock.method(api, "getSession", async (sessionId, options) => {
    calls.push({ id: sessionId, options });
    if (options?.historyScope?.kind === "delegation") {
      return mainPage(id, [childRow(10, "task-1"), childRow(11, "task-1")], {
        messageStart: 10,
        messageCount: 5000,
        historyScope: options.historyScope,
        historyContext: [taskRow(1)],
      });
    }
    if (options?.messageBefore === undefined) {
      return mainPage(id, [assistantRow(20)], {
        messageStart: 20, messageEnd: 20, hasMoreBefore: true,
        historyScope: MAIN_HISTORY_SCOPE,
      });
    }
    return mainPage(id, [assistantRow(10), taskRow(11)], {
      messageStart: 10, hasMoreBefore: false, historyScope: MAIN_HISTORY_SCOPE,
    });
  });

  await useAppStore.getState().selectSession(id);
  await useAppStore.getState().loadTranscriptPage(id, "before");
  const pageCall = calls.at(-1);
  assert.equal(pageCall.options.messageBefore, 20, "the older page keeps its physical cursor");
  assert.equal(pageCall.options.delegationRuns, undefined, "older pages never omit child rows");
  assert.equal(pageCall.options.projectChildFacts, undefined, "older pages carry no facts opt-in");

  await useAppStore.getState().ensureSubagentHistory({ sessionId: id, tabKey: "task-1" });
  const detailCall = calls.find((call) => call.options?.historyScope?.kind === "delegation");
  assert.ok(detailCall, "the delegation detail read happened");
  assert.equal(detailCall.options.delegationRuns, undefined, "delegation detail reads never omit runs");
  assert.equal(detailCall.options.projectChildFacts, undefined, "delegation detail reads carry no facts opt-in");
  const entry = findSubagentHistoryEntry(useAppStore.getState().subagentHistory, id, "task-1");
  assert.deepEqual(
    entry?.messages.map((m) => m.id),
    ["child-10", "child-11"],
    "no delegation row is omitted from the delegation detail",
  );
});

test("an older host answering without the delegationRuns echo commits the legacy span", async (t) => {
  const id = "topic-delegation-runs-legacy-host";
  seedStore(id);
  mockIdleStatus(t);
  const calls = [];
  t.mock.method(api, "getSession", async (sessionId, options) => {
    calls.push({ id: sessionId, options });
    // Legacy answer: full span rows, no delegationRuns echo, no facts
    // projection marker.
    return mainPage(id, [userRow(1), taskRow(3), childRow(4, "task-3"), assistantRow(6)], {
      messageStart: 0, messageEnd: 6, messageCount: 4, hasMoreBefore: false,
      historyScope: MAIN_HISTORY_SCOPE,
    });
  });

  await useAppStore.getState().selectSession(id);
  assert.equal(calls[0].options.delegationRuns, true, "the app opted in");
  const state = useAppStore.getState();
  assert.deepEqual(
    state.messages.map((m) => m.id),
    ["u-1", "task-3", "child-4", "a-6"],
    "the legacy full rows commit unchanged",
  );
  assert.equal(
    state.sessionHistory[id]?.childRunFactsProjected,
    undefined,
    "a legacy answer leaves no facts-projected marker behind",
  );
});

test("the API boundary keeps delegationRuns only on an eligible carrier read", () => {
  const factsCarrier = {
    delegationRuns: true,
    projectChildFacts: true,
    historyScope: MAIN_HISTORY_SCOPE,
    messageLimit: 100,
  };
  assert.equal(
    normalizeSessionHistoryReadOptions(factsCarrier).delegationRuns,
    true,
    "the facts carrier keeps delegationRuns",
  );
  // A `runtimeProjection` companion is not a carrier on the renderer path
  // (the sidecar cold boot uses its own host proxy): even the exact
  // cold-boot shape drops `delegationRuns`, and `runtimeProjection` itself
  // never survives normalization — not via the input, not via the spread.
  const dropped = [
    { delegationRuns: true },
    { delegationRuns: true, runtimeProjection: true },
    { ...factsCarrier, delegationRuns: "true" },
    { ...factsCarrier, historyScope: { kind: "delegation", id: "task-1" } },
    { ...factsCarrier, messageBefore: 40 },
    { ...factsCarrier, messageAround: "a-1" },
    { ...factsCarrier, announceOrder: true },
    { delegationRuns: true, projectChildPayloads: true, historyScope: MAIN_HISTORY_SCOPE, messageLimit: 100 },
    { delegationRuns: true, runtimeProjection: true, contentLimit: 100 },
  ];
  for (const options of dropped) {
    const normalized = normalizeSessionHistoryReadOptions(options);
    assert.equal(normalized.delegationRuns, undefined, JSON.stringify(options));
    assert.equal(normalized.runtimeProjection, undefined, `runtimeProjection stripped: ${JSON.stringify(options)}`);
  }
  const withRuntime = normalizeSessionHistoryReadOptions({ ...factsCarrier, runtimeProjection: true });
  assert.equal(withRuntime.delegationRuns, true, "the facts carrier still carries delegationRuns beside a stray runtimeProjection");
  assert.equal(withRuntime.runtimeProjection, undefined, "runtimeProjection never leaks through the spread");
});
