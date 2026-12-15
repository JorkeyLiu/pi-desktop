import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import i18n from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { resolveCurrentProjectPath, resolveFocusedSessionId } = await import(
  "../src/lib/session-panes.ts"
);
const { createProjectSlice } = await import(
  "../src/stores/slices/project-slice.ts"
);
const { createSessionSlice } = await import(
  "../src/stores/slices/session-slice.ts"
);
const { createSessionCoordination } = await import(
  "../src/stores/runtime/session-coordination.ts"
);
const { createSessionRuntime } = await import(
  "../src/stores/runtime/session-runtime.ts"
);

const read = (rel) =>
  readFile(new URL(rel, import.meta.url), "utf8");

function stubLocalStorage(t) {
  const values = new Map();
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  });
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key) => values.get(key) ?? null,
      setItem: (key, value) => values.set(key, value),
      removeItem: (key) => values.delete(key),
    },
  });
}

const session = (id, projectPath, extra = {}) => ({
  id,
  title: id,
  projectPath,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:00Z",
  ...extra,
});

// ---------- pure selector precedence ----------

test("selector: focused pane beats active session beats stored fallback", () => {
  const sessions = [
    session("in-a", "/work/a"),
    session("in-b", "/work/b"),
    session("in-c", "/work/c"),
  ];
  assert.equal(
    resolveCurrentProjectPath({
      sessions,
      retainedSessionIds: ["in-b"],
      activeSessionId: "in-c",
      activeProjectPath: "/work/a",
      workspace: { path: "/work/a" },
    }),
    "/work/b",
  );
  assert.equal(
    resolveCurrentProjectPath({
      sessions,
      activeSessionId: "in-c",
      activeProjectPath: "/work/a",
    }),
    "/work/c",
  );
  // No session on screen: stored workspace is the fallback (activeProjectPath
  // first, then the workspace object, matching the stage-1 dot behavior).
  assert.equal(
    resolveCurrentProjectPath({
      sessions,
      activeProjectPath: "/work/a/",
      workspace: { path: "/work/other" },
    }),
    "/work/a",
  );
  assert.equal(
    resolveCurrentProjectPath({ sessions, workspace: { path: "/work/w" } }),
    "/work/w",
  );
  assert.equal(resolveCurrentProjectPath({ sessions }), null);
});

test("selector: unknown focused id falls through; known temp/remote focused names no project", () => {
  const sessions = [
    session("in-b", "/work/b"),
    session("temp-1", undefined),
    session("remote:1", "/work/a", { source: "remote" }),
  ];
  // Focused id not in inventory (cold switch before the destination loads):
  // the active session decides.
  assert.equal(
    resolveCurrentProjectPath({
      sessions,
      retainedSessionIds: ["gone"],
      activeSessionId: "in-b",
      activeProjectPath: "/work/a",
    }),
    "/work/b",
  );
  // Focused temporary session + active local session: the session on
  // screen is temporary, so no project focus - stored/active must not leak.
  assert.equal(
    resolveCurrentProjectPath({
      sessions,
      retainedSessionIds: ["temp-1"],
      activeSessionId: "in-b",
      activeProjectPath: "/work/a",
      workspace: { path: "/work/a" },
    }),
    null,
  );
  assert.equal(
    resolveCurrentProjectPath({
      sessions,
      retainedSessionIds: ["remote:1"],
      activeSessionId: "in-b",
      activeProjectPath: "/work/a",
    }),
    null,
  );
  assert.equal(
    resolveFocusedSessionId({
      retainedSessionIds: ["temp-1"],
      activeSessionId: "in-b",
    }),
    "temp-1",
  );
  assert.equal(
    resolveFocusedSessionId({ retainedSessionIds: [], activeSessionId: "in-b" }),
    "in-b",
  );
});

// ---------- project slice harness (preserve, archive, close) ----------

function projectHarness(t, seed) {
  stubLocalStorage(t);
  let state = {
    workPanelContexts: {},
    workPanelTabs: [],
    activeWorkPanelTabId: null,
    workPanelFileRequest: null,
    ...seed,
  };
  let intentSeq = 0;
  const runtime = {
    beginNavigationIntent: () => ++intentSeq,
    navigationIntentIsCurrent: () => true,
    isSessionSelectionForIntent: () => false,
  };
  const slice = createProjectSlice({
    get: () => state,
    set: (update) => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    },
    runtime,
    withoutRecordKey: (record, key) => {
      const next = { ...record };
      delete next[key];
      return next;
    },
    withProjectDisplayName: (workspace) => workspace,
    retainProjectPath: (paths, path) =>
      paths.includes(path) ? paths : [...paths, path],
    removeProjectPath: (paths, path) => paths.filter((p) => p !== path),
    upsertWorkspace: (projects, workspace) => [
      ...projects.filter((p) => p.path !== workspace.path),
      workspace,
    ],
    persistCurrentSidebar: () => {},
  });
  return {
    slice,
    get state() {
      return state;
    },
  };
}

const ws = (path) => ({ path, name: path.split("/").pop() });

test("UI-only activation with a focused session keeps it open and updates only the stored fallback", async (t) => {
  const h = projectHarness(t, {
    sessions: [session("b1", "/work/b")],
    retainedSessionIds: ["b1"],
    retainedTranscripts: { b1: [{ id: "m1" }] },
    activeSessionId: "b1",
    selectingSessionId: undefined,
    messages: [{ id: "m1" }],
    isRunning: false,
    runningSessions: {},
    workspace: ws("/work/a"),
    activeProjectPath: "/work/a",
    openProjectPaths: ["/work/a"],
    openProjects: [ws("/work/a")],
    projectMeta: {},
    page: "settings",
  });
  const workspace = await h.slice.activateProject("/work/c", {
    preserveOpenSession: true,
  });
  assert.equal(workspace.path, "/work/c");
  assert.equal(h.state.activeSessionId, "b1", "open session not evicted");
  assert.deepEqual(h.state.retainedSessionIds, ["b1"]);
  assert.deepEqual(h.state.messages, [{ id: "m1" }]);
  assert.equal(h.state.workspace.path, "/work/c", "stored fallback moved");
  assert.equal(h.state.activeProjectPath, "/work/c");
  assert.deepEqual(h.state.openProjectPaths, ["/work/a", "/work/c"]);
  // Focus still derives from the open B session, not the new fallback.
  assert.equal(resolveCurrentProjectPath(h.state), "/work/b");
});

test("archiving the focused session's project falls focus to the next open pane, with no manufactured session", (t) => {
  const h = projectHarness(t, {
    sessions: [session("a1", "/work/a"), session("b1", "/work/b")],
    retainedSessionIds: ["b1", "a1"],
    retainedTranscripts: { b1: [{ id: "mb" }], a1: [{ id: "ma" }] },
    activeSessionId: "b1",
    selectingSessionId: undefined,
    messages: [{ id: "mb" }],
    isRunning: false,
    runningSessions: {},
    workspace: ws("/work/b"),
    activeProjectPath: "/work/b",
    openProjectPaths: ["/work/a", "/work/b"],
    openProjects: [ws("/work/a"), ws("/work/b")],
    projectMeta: {},
    page: "chat",
  });
  h.slice.archiveProject("/work/b");
  assert.equal(h.state.projectMeta["/work/b"].archived, true);
  assert.equal(h.state.activeSessionId, "a1", "next still-open session takes over");
  assert.deepEqual(h.state.retainedSessionIds, ["a1"]);
  assert.deepEqual(h.state.messages, [{ id: "ma" }]);
  assert.equal(h.state.workspace.path, "/work/a", "stored fallback moved off the archived project");
  assert.equal(resolveCurrentProjectPath(h.state), "/work/a");
});

test("archiving the focused project with no other pane leaves no focus and no blank session", (t) => {
  const h = projectHarness(t, {
    sessions: [session("b1", "/work/b")],
    retainedSessionIds: ["b1"],
    retainedTranscripts: { b1: [{ id: "mb" }] },
    activeSessionId: "b1",
    selectingSessionId: undefined,
    messages: [{ id: "mb" }],
    isRunning: false,
    runningSessions: {},
    workspace: ws("/work/b"),
    activeProjectPath: "/work/b",
    openProjectPaths: ["/work/b"],
    openProjects: [ws("/work/b")],
    projectMeta: {},
    page: "chat",
  });
  h.slice.archiveProject("/work/b");
  assert.equal(h.state.activeSessionId, undefined);
  assert.deepEqual(h.state.retainedSessionIds, []);
  assert.deepEqual(h.state.messages, []);
  assert.equal(h.state.workspace, null);
  assert.equal(h.state.activeProjectPath, undefined);
  assert.equal(resolveCurrentProjectPath(h.state), null);
});

test("archiving a non-focused project while a session is open leaves that session untouched", (t) => {
  const h = projectHarness(t, {
    sessions: [session("a1", "/work/a"), session("b1", "/work/b")],
    retainedSessionIds: ["b1"],
    retainedTranscripts: { b1: [{ id: "mb" }] },
    activeSessionId: "b1",
    selectingSessionId: undefined,
    messages: [{ id: "mb" }],
    isRunning: false,
    runningSessions: {},
    workspace: ws("/work/a"),
    activeProjectPath: "/work/a",
    openProjectPaths: ["/work/a", "/work/b"],
    openProjects: [ws("/work/a"), ws("/work/b")],
    projectMeta: {},
    page: "chat",
  });
  h.slice.archiveProject("/work/a");
  assert.equal(h.state.projectMeta["/work/a"].archived, true);
  assert.equal(h.state.activeSessionId, "b1");
  assert.deepEqual(h.state.retainedSessionIds, ["b1"]);
  assert.deepEqual(h.state.messages, [{ id: "mb" }]);
  assert.equal(resolveCurrentProjectPath(h.state), "/work/b");
});

test("closing the stored project tab while another session is focused does not disturb focus", async (t) => {
  const h = projectHarness(t, {
    sessions: [session("b1", "/work/b")],
    retainedSessionIds: ["b1"],
    retainedTranscripts: { b1: [{ id: "mb" }] },
    activeSessionId: "b1",
    selectingSessionId: undefined,
    messages: [{ id: "mb" }],
    isRunning: false,
    runningSessions: {},
    workspace: ws("/work/a"),
    activeProjectPath: "/work/a",
    openProjectPaths: ["/work/a", "/work/b"],
    openProjects: [ws("/work/a"), ws("/work/b")],
    projectMeta: {},
    page: "chat",
  });
  await h.slice.closeProjectPath("/work/a");
  assert.deepEqual(h.state.openProjectPaths, ["/work/b"]);
  assert.equal(h.state.activeSessionId, "b1");
  assert.deepEqual(h.state.retainedSessionIds, ["b1"]);
  assert.equal(resolveCurrentProjectPath(h.state), "/work/b");
  // The stored fallback moved off the closed tab (to the focused project)
  // so the sidebar cannot resurrect A as an open group.
  assert.equal(h.state.workspace.path, "/work/b");
  assert.equal(h.state.activeProjectPath, "/work/b");
});

test("closing the focused project under divergence releases its panes and falls to the next retained session", async (t) => {
  const h = projectHarness(t, {
    sessions: [session("a1", "/work/a"), session("b1", "/work/b")],
    retainedSessionIds: ["b1", "a1"],
    retainedTranscripts: { b1: [{ id: "mb" }], a1: [{ id: "ma" }] },
    activeSessionId: "b1",
    selectingSessionId: undefined,
    messages: [{ id: "mb" }],
    isRunning: true,
    runningSessions: { b1: true, a1: false },
    workspace: ws("/work/c"),
    activeProjectPath: "/work/c",
    openProjectPaths: ["/work/a", "/work/b", "/work/c"],
    openProjects: [ws("/work/a"), ws("/work/b"), ws("/work/c")],
    projectMeta: {},
    page: "chat",
    workPanelContexts: { b1: { tabs: [{ id: "file:/work/b/x", kind: "file", resource: "/work/b/x" }], activeTabId: "file:/work/b/x", fileRequest: null } },
    workPanelTabs: [{ id: "file:/work/b/x", kind: "file", resource: "/work/b/x" }],
    activeWorkPanelTabId: "file:/work/b/x",
  });
  await h.slice.closeProjectPath("/work/b");
  assert.deepEqual(h.state.openProjectPaths, ["/work/a", "/work/c"]);
  assert.deepEqual(h.state.retainedSessionIds, ["a1"], "B pane released, no orphan");
  assert.equal(h.state.retainedTranscripts.b1, undefined);
  assert.equal(h.state.activeSessionId, "a1");
  assert.deepEqual(h.state.messages, [{ id: "ma" }]);
  assert.equal(h.state.isRunning, false);
  assert.equal(resolveCurrentProjectPath(h.state), "/work/a");
  // Stored fallback C was not the closed tab: it stays named as fallback.
  assert.equal(h.state.workspace.path, "/work/c");
  // Work panel switched away from the released session's context.
  assert.deepEqual(h.state.workPanelTabs, []);
});

test("closing the focused project with no other pane leaves no focus and no orphan", async (t) => {
  const h = projectHarness(t, {
    sessions: [session("b1", "/work/b")],
    retainedSessionIds: ["b1"],
    retainedTranscripts: { b1: [{ id: "mb" }] },
    activeSessionId: "b1",
    selectingSessionId: undefined,
    messages: [{ id: "mb" }],
    isRunning: false,
    runningSessions: {},
    workspace: ws("/work/c"),
    activeProjectPath: "/work/c",
    openProjectPaths: ["/work/b", "/work/c"],
    openProjects: [ws("/work/b"), ws("/work/c")],
    projectMeta: {},
    page: "chat",
  });
  await h.slice.closeProjectPath("/work/b");
  assert.deepEqual(h.state.retainedSessionIds, []);
  assert.equal(h.state.activeSessionId, undefined);
  assert.deepEqual(h.state.messages, []);
  assert.equal(resolveCurrentProjectPath(h.state), "/work/c", "stored fallback remains the no-session target");
});

test("archiving releases a non-head active session and falls to the retained head", (t) => {
  const h = projectHarness(t, {
    sessions: [session("a1", "/work/a"), session("b1", "/work/b")],
    retainedSessionIds: ["a1", "b1"],
    retainedTranscripts: { b1: [{ id: "mb" }], a1: [{ id: "ma" }] },
    activeSessionId: "b1",
    selectingSessionId: undefined,
    messages: [{ id: "mb" }],
    isRunning: true,
    runningSessions: { b1: true, a1: false },
    workspace: ws("/work/b"),
    activeProjectPath: "/work/b",
    openProjectPaths: ["/work/a", "/work/b"],
    openProjects: [ws("/work/a"), ws("/work/b")],
    projectMeta: {},
    page: "chat",
    workPanelContexts: { b1: { tabs: [{ id: "file:/work/b/x", kind: "file", resource: "/work/b/x" }], activeTabId: "file:/work/b/x", fileRequest: null } },
    workPanelTabs: [{ id: "file:/work/b/x", kind: "file", resource: "/work/b/x" }],
    activeWorkPanelTabId: "file:/work/b/x",
  });
  h.slice.archiveProject("/work/b");
  assert.deepEqual(h.state.retainedSessionIds, ["a1"]);
  assert.equal(h.state.activeSessionId, "a1");
  assert.deepEqual(h.state.messages, [{ id: "ma" }]);
  assert.equal(h.state.isRunning, false);
  assert.deepEqual(h.state.workPanelTabs, [], "archived tabs do not render under the next session");
  assert.equal(resolveCurrentProjectPath(h.state), "/work/a");
});

test("archiving releases retained-later panes while the head session stays open", (t) => {
  const h = projectHarness(t, {
    sessions: [session("a1", "/work/a"), session("b1", "/work/b")],
    retainedSessionIds: ["a1", "b1"],
    retainedTranscripts: { b1: [{ id: "mb" }], a1: [{ id: "ma" }] },
    activeSessionId: "a1",
    selectingSessionId: undefined,
    messages: [{ id: "ma" }],
    isRunning: false,
    runningSessions: {},
    workspace: ws("/work/a"),
    activeProjectPath: "/work/a",
    openProjectPaths: ["/work/a", "/work/b"],
    openProjects: [ws("/work/a"), ws("/work/b")],
    projectMeta: {},
    page: "chat",
  });
  h.slice.archiveProject("/work/b");
  assert.deepEqual(h.state.retainedSessionIds, ["a1"], "later B pane released");
  assert.equal(h.state.retainedTranscripts.b1, undefined);
  assert.equal(h.state.activeSessionId, "a1");
  assert.deepEqual(h.state.messages, [{ id: "ma" }], "live projection untouched");
  assert.equal(resolveCurrentProjectPath(h.state), "/work/a");
});

test("archiving clears an in-flight selecting target belonging to the archived project", (t) => {
  const h = projectHarness(t, {
    sessions: [session("a1", "/work/a"), session("b1", "/work/b")],
    retainedSessionIds: ["a1"],
    retainedTranscripts: { a1: [{ id: "ma" }] },
    activeSessionId: "a1",
    selectingSessionId: "b1",
    messages: [{ id: "ma" }],
    isRunning: false,
    runningSessions: {},
    workspace: ws("/work/a"),
    activeProjectPath: "/work/a",
    openProjectPaths: ["/work/a", "/work/b"],
    openProjects: [ws("/work/a"), ws("/work/b")],
    projectMeta: {},
    page: "chat",
  });
  h.slice.archiveProject("/work/b");
  assert.equal(h.state.selectingSessionId, undefined);
  assert.equal(h.state.activeSessionId, "a1");
  assert.deepEqual(h.state.messages, [{ id: "ma" }]);
  assert.equal(resolveCurrentProjectPath(h.state), "/work/a");
});

// ---------- newSession / materialize target resolution ----------

function sessionSliceHarness(t, seed) {
  stubLocalStorage(t);
  let state = { ...seed };
  const captured = {};
  const runtime = {
    newSessionScopeKey: (projectPath) => projectPath ?? "<temporary>",
    pendingNewSessionRequests: new Map(),
    beginNavigationIntent: () => 1,
    navigationIntentIsCurrent: () => true,
    latestSessionInScope: () => null,
    liveMessageCountForSession: () => 0,
    submittedComposerDrafts: new Set(),
  };
  const slice = createSessionSlice({
    get: () => state,
    set: (update) => {
      state = {
        ...state,
        ...(typeof update === "function" ? update(state) : update),
      };
    },
    runtime,
    decorateSessions: (sessions) => sessions,
    withoutRecordKey: (record, key) => {
      const next = { ...record };
      delete next[key];
      return next;
    },
    rememberSessionCompactions: () => {},
    commitForkedSession: () => {},
    persistSessionAndSelect: async (options) => {
      captured.persistOptions = options;
      return "new-1";
    },
  });
  return {
    slice,
    runtime,
    captured,
    get state() {
      return state;
    },
    setState(next) {
      state = { ...state, ...next };
    },
  };
}

test("newSession() no-arg under divergent stored state targets the focused session's project", async (t) => {
  const activated = [];
  const h = sessionSliceHarness(t, {
    sessions: [session("b1", "/work/b")],
    retainedSessionIds: ["b1"],
    retainedTranscripts: {},
    activeSessionId: "b1",
    workspace: ws("/work/a"),
    activeProjectPath: "/work/a",
    runningSessions: {},
    sessionMeta: {},
    page: "chat",
    clearProject: async () => {},
    activateProject: async (path) => {
      activated.push(path);
      return ws(path);
    },
  });
  await h.slice.newSession();
  assert.equal(
    h.captured.persistOptions.projectPath,
    "/work/b",
    "creation target is the focused session's project, not stored A",
  );
  assert.deepEqual(activated, ["/work/b"]);
});

test("newSession() with no session open keeps the stored workspace as creation fallback", async (t) => {
  const h = sessionSliceHarness(t, {
    sessions: [session("b1", "/work/b")],
    retainedSessionIds: [],
    retainedTranscripts: {},
    activeSessionId: undefined,
    workspace: ws("/work/a"),
    activeProjectPath: "/work/a",
    runningSessions: {},
    sessionMeta: {},
    page: "chat",
    clearProject: async () => {},
    activateProject: async (path) => ws(path),
  });
  await h.slice.newSession();
  assert.equal(h.captured.persistOptions.projectPath, "/work/a");
});

test("newSession() with a temporary session focused targets no project", async (t) => {
  const h = sessionSliceHarness(t, {
    sessions: [session("temp-1", undefined)],
    retainedSessionIds: ["temp-1"],
    retainedTranscripts: {},
    activeSessionId: "temp-1",
    workspace: ws("/work/a"),
    activeProjectPath: "/work/a",
    runningSessions: {},
    sessionMeta: {},
    page: "chat",
    clearProject: async () => {},
    activateProject: async (path) => ws(path),
  });
  await h.slice.newSession();
  assert.equal(h.captured.persistOptions.projectPath, null);
});

test("newSession() with a remote session focused throws REMOTE_PROJECT_REQUIRED", async (t) => {
  const h = sessionSliceHarness(t, {
    // Remote session without a resolvable remote project target: the
    // focused-first lookup must still refuse instead of falling back to
    // the stored local workspace.
    sessions: [session("remote:1", "/work/a", { source: "remote" })],
    retainedSessionIds: ["remote:1"],
    retainedTranscripts: {},
    activeSessionId: "remote:1",
    workspace: ws("/work/a"),
    activeProjectPath: "/work/a",
    runningSessions: {},
    sessionMeta: {},
    page: "chat",
    clearProject: async () => {},
    activateProject: async (path) => ws(path),
  });
  // The slice throws the REMOTE_PROJECT_REQUIRED error (its localized
  // message is empty without an initialized i18n catalog in this harness);
  // the observable contract is the throw itself and no local creation.
  await assert.rejects(h.slice.newSession(), (error) => error instanceof Error);
  assert.equal(h.captured.persistOptions, undefined, "no local session created for a remote focus");
});

test("materializeDraftSession scopes the pending request by the derived current project", async (t) => {
  stubLocalStorage(t);
  const baseState = () => ({
    sessions: [session("b1", "/work/b")],
    retainedSessionIds: ["b1"],
    retainedTranscripts: { b1: [{ id: "mb" }] },
    activeSessionId: "b1",
    selectingSessionId: undefined,
    messages: [{ id: "mb" }],
    isRunning: false,
    runningSessions: {},
    sessionMeta: {},
    sessionHistory: {},
    draftConfiguration: null,
    settings: undefined,
    providers: [],
    providerModels: {},
    recentModels: [],
    navStack: [{ page: "chat", sessionId: "b1" }],
    navIndex: 0,
    page: "chat",
    error: null,
    errorCode: null,
    workPanelContexts: {},
    workPanelTabs: [],
    activeWorkPanelTabId: null,
    workPanelFileRequest: null,
    restorePendingPlan: async () => "terminal",
    restorePendingInteractive: async () => {},
    workspace: ws("/work/a"),
    activeProjectPath: "/work/a",
  });
  const makeCoordination = (state, runtime) =>
    createSessionCoordination({
      get: () => state,
      set: (update) => {
        Object.assign(
          state,
          typeof update === "function" ? update(state) : update,
        );
      },
      runtime,
      decorateSessions: (sessions) => sessions,
      withoutRecordKey: (record, key) => {
        const next = { ...record };
        delete next[key];
        return next;
      },
      untitledTaskTitle: () => "Untitled",
    });

  // Join branch with the REAL runtime scope key (no identity stub): the
  // pending request is seeded under the real key for B, and materialization
  // must derive B (not stored A) to find it.
  {
    const state = baseState();
    const runtime = createSessionRuntime({
      get: () => state,
      set: (update) => Object.assign(state, typeof update === "function" ? update(state) : update),
    });
    assert.equal(
      runtime.newSessionScopeKey("/work/b/"),
      runtime.newSessionScopeKey(resolveCurrentProjectPath(state)),
      "real scope key normalizes the derived project",
    );
    assert.notEqual(
      runtime.newSessionScopeKey("/work/a"),
      runtime.newSessionScopeKey(resolveCurrentProjectPath(state)),
    );
    runtime.pendingNewSessionRequests.set(
      runtime.newSessionScopeKey("/work/b"),
      Promise.resolve(),
    );
    const coordination = makeCoordination(state, runtime);
    assert.equal(await coordination.materializeDraftSession(1), "b1");
  }

  // Persist branch with the real runtime: no pending request, so the draft
  // materializes through api.createSession and must target B, not stored A.
  {
    const state = baseState();
    const runtime = createSessionRuntime({
      get: () => state,
      set: (update) => Object.assign(state, typeof update === "function" ? update(state) : update),
    });
    const previousWindow = globalThis.window;
    const captured = [];
    globalThis.window = {
      piDesktop: {
        invoke: async (channel, input) => {
          captured.push({ channel, input });
          return {
            ok: true,
            data: {
              session: session("new-1", "/work/b", {
                title: "Untitled",
                createdAt: "2026-01-01T00:00:00Z",
                updatedAt: "2026-01-01T00:00:00Z",
              }),
            },
          };
        },
      },
    };
    t.after(() => {
      globalThis.window = previousWindow;
    });
    const coordination = makeCoordination(state, runtime);
    // No explicit intent: the real runtime begins (and owns) its own.
    assert.equal(await coordination.materializeDraftSession(), "new-1");
    assert.equal(captured.length, 1, "exactly one createSession call");
    assert.equal(
      captured[0].input.projectPath,
      "/work/b",
      "send-time creation targets the focused session's project under divergence",
    );
  }
});

// ---------- divergent-state render: dot and topbar agree ----------

test("divergent stored state: sidebar dot and topbar label both follow the open session", async (t) => {
  const previousDocument = globalThis.document;
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(async () => {
    globalThis.document = previousDocument;
    await server.close();
  });
  const { Sidebar } = await server.ssrLoadModule("/src/components/Sidebar.tsx");
  const { ConversationTopbar } = await server.ssrLoadModule(
    "/src/components/ConversationTopbar.tsx",
  );
  const { useAppStore } = await server.ssrLoadModule("/src/stores/app-store.ts");
  await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
  Object.assign(useAppStore.getInitialState(), {
    sessions: [
      session("a-task", "/work/a"),
      session("b-task", "/work/b"),
    ],
    sessionMeta: {},
    projectMeta: {},
    openProjectPaths: ["/work/a", "/work/b"],
    openProjects: [ws("/work/a"), ws("/work/b")],
    workspace: { path: "/work/a", name: "AlphaStored" },
    activeProjectPath: "/work/a",
    activeSessionId: "b-task",
    retainedSessionIds: ["b-task"],
    retainedTranscripts: {},
    selectingSessionId: null,
    page: "chat",
    projectCollapsed: {},
    sessionView: { sort: "recent", archived: false },
  });
  // The shared selector itself is the system target resolver.
  assert.equal(resolveCurrentProjectPath(useAppStore.getState()), "/work/b");

  globalThis.document = { documentElement: { dataset: { theme: "light" } } };
  const sidebarHtml = renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(Sidebar, {
        collapsed: false,
        onToggle() {},
        sidebarWidth: 275,
        onWidthChange() {},
        onWidthCommit() {},
      }),
    ),
  );
  assert.match(
    sidebarHtml,
    /data-sidebar-project-group="\/work\/b" data-current-workspace="true"/,
    "dot follows the open B session, not stored A",
  );
  assert.doesNotMatch(
    sidebarHtml,
    /data-sidebar-project-group="\/work\/a" data-current-workspace="true"/,
  );

  const topbarHtml = renderToStaticMarkup(
    createElement(
      I18nextProvider,
      { i18n },
      createElement(ConversationTopbar, {
        sidebarCollapsed: false,
        workPanelOpen: false,
        onToggleSidebar() {},
        onNewTask() {},
        onOpenSearch() {},
      }),
    ),
  );
  assert.match(topbarHtml, /title="b · b-task"/, "topbar names the focused project");
  assert.doesNotMatch(topbarHtml, /AlphaStored/, "topbar never names the stored workspace");

  // Source-contract supplements: the remaining system-target surfaces read
  // the same selector instead of re-deriving from the stored workspace.
  const [switcher, chatSurface, composer, coordination] = await Promise.all([
    read("../src/components/HomeProjectSwitcher.tsx"),
    read("../src/components/ChatSurface.tsx"),
    read("../src/components/Composer.tsx"),
    read("../src/stores/runtime/session-coordination.ts"),
  ]);
  assert.match(switcher, /resolveCurrentProjectPath\(state\)/);
  assert.match(chatSurface, /path=\{isRemoteSession\(activeSession\) \? null : currentProjectPath\}/);
  assert.match(composer, /resolveCurrentProjectPath\(s\)/);
  assert.match(coordination, /resolveCurrentProjectPath\(state\)/);
  assert.match(coordination, /newSessionScopeKey\(resolveCurrentProjectPath\(state\)\)/);

  // Stage-3 F-A supplements (source-level; behavior is proven by the store
  // harnesses above because these surfaces are thin selector reads): every
  // remaining "current project" consumer resolves through the shared
  // selector instead of the stored workspace directly.
  const faSurfaces = [
    "../src/features/app/useAppShellRuntime.tsx",
    "../src/plugins/renderer-host/PluginRendererHost.tsx",
    "../src/components/workpanel/FilesTab.tsx",
    "../src/hooks/use-preview-target.ts",
    "../src/components/ToolDetails.tsx",
    "../src/components/Markdown.tsx",
    "../src/features/chat/transcript/MessageRow.tsx",
    "../src/features/chat/transcript/ToolRow.tsx",
    "../src/hooks/use-composer-autocomplete.ts",
    "../src/pages/ScheduledPage.tsx",
    "../src/features/plugins/usePluginsPage.ts",
    "../src/components/settings/AgentCapabilityLayout.tsx",
    "../src/lib/commands.ts",
  ];
  for (const rel of faSurfaces) {
    const source = await read(rel);
    assert.match(source, /resolveCurrentProjectPath/, `${rel} reads the derived selector`);
    assert.doesNotMatch(
      source,
      /useAppStore\(\(s\) => s\.workspace\?\./,
      `${rel} no longer roots at the stored workspace`,
    );
  }
});
