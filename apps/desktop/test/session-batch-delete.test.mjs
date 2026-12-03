/**
 * Batch delete is one host round-trip per row plus one reconciliation, not one
 * list read per row. A failed row keeps its place, and an individual delete
 * still reconciles immediately.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createProjectSlice } = await import(
  "../src/stores/slices/project-slice.ts"
);
const { createSessionSlice } = await import(
  "../src/stores/slices/session-slice.ts"
);
const { createSessionRuntime } = await import(
  "../src/stores/runtime/session-runtime.ts"
);
const helpers = await import("../src/stores/helpers/store-helpers.ts");
const { api } = await import("../src/lib/api.ts");

const AT = "2026-09-01T00:00:00.000Z";

function session(index) {
  return {
    id: `s${index}`,
    title: `Session ${index}`,
    mode: "agent",
    agentId: "agent",
    permissionMode: "ask",
    thinkingLevel: "off",
    messageCount: 3,
    projectPath: `/project-${index % 2}`,
    createdAt: AT,
    updatedAt: AT,
  };
}

function baseState(sessions, overrides = {}) {
  return {
    sessions,
    sessionMeta: {},
    activeSessionId: "s1",
    messages: [],
    page: "chat",
    runningSessions: {},
    agentStatuses: {},
    sessionOutcomes: {},
    latestTurnResults: {},
    queuedPrompts: {},
    pendingPermissions: {},
    pendingAsks: {},
    planningStates: {},
    pendingPlans: {},
    planCheckpoints: {},
    sessionCompactions: {},
    sessionHistory: {},
    subagentHistory: {},
    retainedSessionIds: [],
    retainedTranscripts: {},
    selectingSessionId: undefined,
    navStack: [{ page: "chat" }],
    navIndex: 0,
    isRunning: false,
    showToast: () => {},
    resetWorkPanelContext: () => {},
    ...overrides,
  };
}

/**
 * The sidebar's batch loop: delete row by row through the store action, then
 * reconcile the list once. Only the transport and the persistence side effects
 * are outside the real slices.
 */
function harness(state) {
  const commits = [];
  const access = {
    get: () => live,
    set: (update) => {
      const patch = typeof update === "function" ? update(live) : update;
      if (!patch || patch === live) return;
      commits.push(patch);
      live = { ...live, ...patch };
    },
  };
  let live = state;
  const runtime = createSessionRuntime(access);
  const sessionSlice = createSessionSlice({
    ...access,
    runtime,
    decorateSessions: helpers.decorateSessions,
    withoutRecordKey: helpers.withoutRecordKey,
    rememberSessionCompactions: () => {},
    commitForkedSession: () => {},
    persistSessionAndSelect: async () => null,
  });
  const projectSlice = createProjectSlice({
    ...access,
    runtime,
    withoutRecordKey: helpers.withoutRecordKey,
    withProjectDisplayName: helpers.withProjectDisplayName,
    retainProjectPath: helpers.retainProjectPath,
    removeProjectPath: helpers.removeProjectPath,
    upsertWorkspace: helpers.upsertWorkspace,
    persistCurrentSidebar: () => {},
  });
  live = {
    ...live,
    refreshSessions: sessionSlice.refreshSessions,
  };
  return {
    delete: projectSlice.deleteSession,
    refresh: sessionSlice.refreshSessions,
    commits,
    get state() {
      return live;
    },
  };
}

/** A host whose inventory drops every delete that succeeded. */
function host(t, { rows = [0, 1, 2, 3, 4, 5], failures = [] } = {}) {
  const deletes = [];
  const reads = [];
  const failed = new Set(failures);
  const inventory = rows.map(session);
  t.mock.method(api, "deleteSession", async (id) => {
    deletes.push(id);
    if (failed.has(id)) throw new Error(`host refused ${id}`);
  });
  t.mock.method(api, "pluginViewClose", async () => undefined);
  t.mock.method(api, "listSessions", async () => {
    reads.push(Date.now());
    const removed = new Set(deletes.filter((id) => !failed.has(id)));
    return { sessions: inventory.filter((entry) => !removed.has(entry.id)) };
  });
  return { deletes, reads };
}

test("a batch delete reconciles the list once, not once per row", async (t) => {
  const transport = host(t);
  const h = harness(baseState(helpers.decorateSessions([0, 1, 2, 3, 4, 5].map(session), {})));

  for (const id of ["s0", "s2", "s4"]) {
    await h.delete(id, { refresh: false });
  }
  await h.refresh();

  assert.equal(transport.deletes.length, 3);
  assert.equal(transport.reads.length, 1, "one list read for the whole batch");
  assert.deepEqual(
    h.state.sessions.map((entry) => entry.id),
    ["s1", "s3", "s5"],
  );
});

test("a failed row survives the reconciliation and the others do not", async (t) => {
  const transport = host(t, { failures: ["s2"] });
  const h = harness(baseState(helpers.decorateSessions([0, 1, 2, 3, 4, 5].map(session), {})));

  const errors = [];
  for (const id of ["s0", "s2", "s4"]) {
    try {
      await h.delete(id, { refresh: false });
    } catch (error) {
      errors.push(error.message);
    }
  }
  await h.refresh();

  assert.deepEqual(errors, ["host refused s2"]);
  assert.equal(transport.reads.length, 1);
  assert.deepEqual(
    h.state.sessions.map((entry) => entry.id),
    ["s1", "s2", "s3", "s5"],
    "the row the host kept is back on the list",
  );
});

test("an individual delete still reconciles immediately", async (t) => {
  const transport = host(t);
  const h = harness(baseState(helpers.decorateSessions([0, 1, 2, 3, 4, 5].map(session), {})));

  await h.delete("s3");

  assert.equal(transport.deletes.length, 1);
  assert.equal(transport.reads.length, 1);
  assert.deepEqual(
    h.state.sessions.map((entry) => entry.id),
    ["s0", "s1", "s2", "s4", "s5"],
  );
});

test("deleting the active session clears it before the reconciliation", async (t) => {
  host(t, { rows: [0, 1, 2] });
  const h = harness(baseState(helpers.decorateSessions([0, 1, 2].map(session), {})));

  await h.delete("s1", { refresh: false });

  assert.equal(h.state.activeSessionId, undefined);
  assert.equal(h.state.messages.length, 0);
  assert.ok(!h.state.sessions.some((entry) => entry.id === "s1"));

  await h.refresh();
  assert.ok(!h.state.sessions.some((entry) => entry.id === "s1"));
  assert.equal(h.state.sessions.length, 2);
});

test("the sidebar batch loop is the shape the slices were checked against", async () => {
  const { readFile } = await import("node:fs/promises");
  const sidebar = await readFile(
    new URL("../src/components/Sidebar.tsx", import.meta.url),
    "utf8",
  );
  const start = sidebar.indexOf("const batchDeleteSessions = async () => {");
  const end = sidebar.indexOf("const batchArchiveSessions = async () => {");
  assert.ok(start > 0 && end > start, "the batch delete loop stays where it is");
  const loop = sidebar.slice(start, end);
  assert.match(loop, /deleteSessionAction\(session\.id, \{ refresh: false \}\)/);
  assert.doesNotMatch(
    loop,
    /deleteSessionAction\(session\.id\)/,
    "a batch row must not reload the list on its own",
  );
  assert.equal(
    loop.match(/await refreshSessions\(\)/g)?.length,
    1,
    "the batch reloads the list once",
  );
});

