/**
 * A delegate tab's history read starts on the transition that mounts its
 * surface: a new tab, a switch onto that tab, or opening the closed panel.
 * Focusing the tab that is already on screen — a chain alias, or a repeated
 * open — leaves the mounted surface untouched, so the mounted tab's own
 * effect remains the only reader.
 *
 * These cases drive the real store actions and the real delegate history
 * runtime; only the transport (`api.getSession`) is stubbed.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { useAppStore } = await import("../src/stores/app-store.ts");
const { api } = await import("../src/lib/api.ts");
const { createSubagentHistoryEntry } = await import(
  "../src/lib/subagent-history.ts"
);

const at = (second) => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString();

const taskRow = ({ id, callId, delegationId, resume }) => ({
  id,
  role: "tool",
  toolName: "Task",
  toolCallId: callId,
  toolArgs: {
    agent: "explorer",
    description: "Trace the cache",
    task: "Trace the cache",
    ...(resume ? { resume } : {}),
  },
  toolResult: {
    details: {
      delegationId,
      agent: "explorer",
      status: "completed",
      startedAt: Date.parse(at(1)),
      completedAt: Date.parse(at(2)),
    },
  },
  toolStatus: "success",
  status: "complete",
  content: "delegated",
  createdAt: at(2),
});

const childRow = (id, callId) => ({
  id,
  role: "assistant",
  content: "child answer",
  createdAt: at(3),
  parentToolCallId: callId,
  agentName: "explorer",
  status: "complete",
});

const rootTask = taskRow({
  id: "task-1-msg",
  callId: "call-1",
  delegationId: "delegation-1",
});
const resumedTask = taskRow({
  id: "task-2-msg",
  callId: "call-2",
  delegationId: "delegation-2",
  resume: "delegation-1",
});

function loadedEntry(sessionId, tabKey, finalized) {
  const entry = createSubagentHistoryEntry(sessionId, tabKey, 1);
  return {
    ...entry,
    status: "ready",
    messages: [childRow("child-1-0", "call-1")],
    context: [rootTask],
    messageStart: 10,
    messageEnd: 20,
    finalized,
    scoped: true,
    order: "announce",
  };
}

const subagentTab = (delegationId) => ({
  id: `subagent:${delegationId}`,
  kind: "subagent",
  resource: delegationId,
  label: "Trace the cache",
});

const reviewTab = { id: "review", kind: "review" };

function seedStore({
  activeSessionId = "s1",
  messages = [],
  tabs = [],
  activeTabId = null,
  panelOpen = true,
  subagentHistory = {},
} = {}) {
  const summary = (id) => ({
    id,
    title: id,
    mode: "agent",
    providerId: "p",
    modelId: "m",
  });
  useAppStore.setState({
    ready: true,
    sessions: [summary("s1"), summary("s2")],
    activeSessionId,
    messages,
    sessionHistory: {},
    retainedSessionIds: [],
    retainedTranscripts: {},
    transcriptViews: {},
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
    navStack: [{ page: "chat", sessionId: activeSessionId }],
    navIndex: 0,
    workPanelOpen: panelOpen,
    workPanelTabs: tabs,
    activeWorkPanelTabId: activeTabId,
    workPanelFileRequest: null,
    workPanelContexts: activeSessionId
      ? { [activeSessionId]: { tabs, activeTabId, fileRequest: null } }
      : {},
    subagentHistory,
    pluginViews: [],
    providers: [{ id: "p", enabled: true, authKind: "none", models: [{ id: "m" }] }],
    settings: { defaultProviderId: "p", defaultModelId: "m", defaultMode: "agent" },
    toasts: [],
  });
}

function stubScopedRead(t, calls) {
  t.mock.method(api, "getSession", async (id, options) => {
    calls.push({ id, options });
    return {
      session: {
        id,
        title: "fixture",
        messages: [childRow("child-1-0", "call-1")],
        messageStart: 10,
        messageEnd: 20,
        messageCount: 1,
        historyScope: options.historyScope,
        historyContext: [rootTask],
      },
    };
  });
}

const flushKick = () => new Promise((resolve) => setTimeout(resolve, 20));

test("an already-visible chain alias spends no panel read", async (t) => {
  const calls = [];
  stubScopedRead(t, calls);
  const tab = subagentTab("delegation-1");
  seedStore({
    messages: [rootTask, resumedTask],
    tabs: [tab],
    activeTabId: tab.id,
    subagentHistory: {
      s1: { "delegation-1": loadedEntry("s1", "delegation-1", false) },
    },
  });

  useAppStore.getState().openSubagentTab("delegation-2", "Trace the cache");
  assert.equal(
    useAppStore.getState().workPanelContexts.s1?.activeTabId,
    "subagent:delegation-1",
    "the alias resolves onto the open tab",
  );
  await flushKick();
  assert.equal(
    calls.length,
    0,
    "focusing the open tab's chain alias must not start an eager read",
  );
});

test("re-selecting the active delegate tab spends no panel read", async (t) => {
  const calls = [];
  stubScopedRead(t, calls);
  const tab = subagentTab("delegation-1");
  seedStore({
    messages: [rootTask],
    tabs: [tab],
    activeTabId: tab.id,
    subagentHistory: {
      s1: { "delegation-1": loadedEntry("s1", "delegation-1", false) },
    },
  });

  useAppStore.getState().openSubagentTab("delegation-1", "Trace the cache");
  await flushKick();
  assert.equal(calls.length, 0, "a repeated open of the visible tab reads nothing");
});

test("a fresh delegate tab still starts its canonical read once", async (t) => {
  const calls = [];
  stubScopedRead(t, calls);
  seedStore({
    messages: [rootTask],
    panelOpen: false,
  });

  useAppStore.getState().openSubagentTab("delegation-1", "Trace the cache");
  await flushKick();
  assert.equal(calls.length, 1, "a tab that mounts starts one canonical read");
  assert.deepEqual(calls[0].options.historyScope, {
    kind: "delegation",
    id: "delegation-1",
  });
  assert.equal(calls[0].options.messageLimit, 500);
  assert.equal(calls[0].options.contentLimit, 64 * 1024);
  assert.equal(calls[0].options.announceOrder, true);
});

test("reopening the closed panel on its retained tab starts one read", async (t) => {
  const calls = [];
  stubScopedRead(t, calls);
  const tab = subagentTab("delegation-1");
  seedStore({
    messages: [rootTask],
    tabs: [tab],
    activeTabId: tab.id,
    panelOpen: false,
    subagentHistory: {
      s1: { "delegation-1": loadedEntry("s1", "delegation-1", false) },
    },
  });

  useAppStore.getState().openSubagentTab("delegation-1", "Trace the cache");
  await flushKick();
  assert.equal(calls.length, 1, "reopening the panel mounts the surface and reads once");
});

test("switching onto a retained delegate tab starts one read", async (t) => {
  const calls = [];
  stubScopedRead(t, calls);
  const tab = subagentTab("delegation-1");
  seedStore({
    messages: [rootTask],
    tabs: [reviewTab, tab],
    activeTabId: reviewTab.id,
    subagentHistory: {
      s1: { "delegation-1": loadedEntry("s1", "delegation-1", false) },
    },
  });

  useAppStore.getState().openSubagentTab("delegation-1", "Trace the cache");
  await flushKick();
  assert.equal(calls.length, 1, "activating another tab mounts its surface and reads once");
});

test("a completed cached reopen reads nothing and keeps its rows", async (t) => {
  const calls = [];
  stubScopedRead(t, calls);
  seedStore({
    // No live rows for this chain in the main window: ingest must not touch
    // the finalized entry the reopen is about to read.
    subagentHistory: {
      s1: { "delegation-1": loadedEntry("s1", "delegation-1", true) },
    },
  });

  useAppStore.getState().openSubagentTab("delegation-1", "Trace the cache");
  await flushKick();
  assert.equal(calls.length, 0, "a finalized entry reopens cached");
  assert.equal(
    useAppStore.getState().subagentHistory.s1?.["delegation-1"]?.messages.length,
    1,
  );
});

test("a stale cached reopen spends exactly one tail page", async (t) => {
  const calls = [];
  stubScopedRead(t, calls);
  seedStore({
    messages: [rootTask],
    subagentHistory: {
      s1: { "delegation-1": loadedEntry("s1", "delegation-1", false) },
    },
  });

  useAppStore.getState().openSubagentTab("delegation-1", "Trace the cache");
  await flushKick();
  assert.equal(calls.length, 1, "a stale entry refreshes its tail once");
  assert.equal(calls[0].options.messageLimit, 500);
  assert.equal(calls[0].options.messageBefore, undefined);
  assert.equal(calls[0].options.messageAround, undefined);
});

test("a queued eager read is dropped when the panel closes first", async (t) => {
  const calls = [];
  stubScopedRead(t, calls);
  seedStore({ messages: [rootTask], panelOpen: false });

  useAppStore.getState().openSubagentTab("delegation-1", "Trace the cache");
  useAppStore.getState().collapseWorkPanel();
  await flushKick();
  assert.equal(calls.length, 0, "no read is spent for a surface that closed before mount");
});

test("a queued eager read never overrides a focused search read", async (t) => {
  const calls = [];
  stubScopedRead(t, calls);
  seedStore({ messages: [rootTask], panelOpen: false });

  useAppStore.getState().openSubagentTab("delegation-1", "Trace the cache");
  await useAppStore.getState().ensureSubagentHistory({
    sessionId: "s1",
    tabKey: "delegation-1",
    messageId: "child-1-0",
    query: "cache",
    requestId: 1,
  });
  await flushKick();
  assert.equal(calls.length, 1, "the focused read is the one read");
  assert.equal(calls[0].options.messageAround, "child-1-0");
  assert.equal(
    useAppStore.getState().subagentHistory.s1?.["delegation-1"]?.focus?.messageId,
    "child-1-0",
  );
});
