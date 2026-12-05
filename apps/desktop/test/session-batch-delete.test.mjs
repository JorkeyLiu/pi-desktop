/**
 * Batch delete is one host round-trip per row plus one reconciliation, not one
 * list read per row. A failed row keeps its place. An individual delete settles
 * as soon as the host accepted it; the list reconciliation it starts runs on its
 * own and reports its own failure, so it can neither fail the delete nor hold
 * the caller's fallback navigation.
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
  const selected = [];
  const persisted = [];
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
    persistSessionAndSelect: async (options) => {
      persisted.push(options);
      return null;
    },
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
    selectSession: async (id) => {
      selected.push(id);
      live = { ...live, activeSessionId: id };
    },
  };
  return {
    delete: projectSlice.deleteSession,
    refresh: sessionSlice.refreshSessions,
    newSession: sessionSlice.newSession,
    selected,
    persisted,
    commits,
    get state() {
      return live;
    },
  };
}

/** A host whose inventory drops every delete that succeeded. */
function host(t, { rows = [0, 1, 2, 3, 4, 5], emptyRows = [], failures = [], deferReads = false } = {}) {
  const deletes = [];
  const reads = [];
  const failed = new Set(failures);
  const inventory = rows.map((index) => ({
    ...session(index),
    ...(emptyRows.includes(index) ? { messageCount: 0, projectPath: null } : {}),
  }));
  // Reads the test releases by hand: no clocks, no sleeps, and each read answers
  // with the inventory it saw when it was requested, like a real list response.
  const pendingReads = [];
  const readWaiters = [];
  const announceRead = () => readWaiters.splice(0).forEach((check) => check());
  const deferred = deferReads ? () => new Promise((resolve) => pendingReads.push(resolve)) : null;
  t.mock.method(api, "deleteSession", async (id) => {
    deletes.push(id);
    if (failed.has(id)) throw new Error(`host refused ${id}`);
  });
  t.mock.method(api, "pluginViewClose", async () => undefined);
  t.mock.method(api, "listSessions", async () => {
    const removed = new Set(deletes.filter((id) => !failed.has(id)));
    const snapshot = inventory.filter((entry) => !removed.has(entry.id));
    reads.push(snapshot.map((entry) => entry.id));
    announceRead();
    if (deferred) await deferred();
    return { sessions: snapshot };
  });
  /** Resolves once the `count`-th list request has registered, so its gate is known. */
  const whenReads = (count) =>
    reads.length >= count
      ? Promise.resolve()
      : new Promise((resolve) => {
          const check = () => {
            if (reads.length >= count) resolve();
            else readWaiters.push(check);
          };
          readWaiters.push(check);
        });
  return { deletes, reads, releaseRead: () => pendingReads.shift()?.(), whenReads };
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

test("an individual delete settles before its list reconciliation lands", async (t) => {
  const transport = host(t, { deferReads: true });
  const h = harness(baseState(helpers.decorateSessions([0, 1, 2, 3, 4, 5].map(session), {})));

  // The durable deletion is already done; the row is gone from local state while
  // the sidebar list read is still open, so a fallback navigation need not wait.
  await h.delete("s3");
  assert.equal(transport.deletes.length, 1);
  assert.equal(transport.reads.length, 1, "the reconciliation started on its own");
  assert.deepEqual(
    h.state.sessions.map((entry) => entry.id),
    ["s0", "s1", "s2", "s4", "s5"],
  );

  // The read the delete started, then the read the caller asks for after it.
  transport.releaseRead();
  const trailing = h.refresh();
  await transport.whenReads(2);
  transport.releaseRead();
  await trailing;
  assert.deepEqual(
    h.state.sessions.map((entry) => entry.id),
    ["s0", "s1", "s2", "s4", "s5"],
    "the published list agrees once it lands",
  );
});

test("an in-flight list read never resurrects a deleted session for the next task", async (t) => {
  // The sidebar opened a list read before the delete and the host answers with
  // the inventory it had at request time. That snapshot must not be published
  // over the local removal, or the fallback "new task" would find the deleted
  // empty session and select a row that no longer exists.
  const transport = host(t, { rows: [0, 1], emptyRows: [0], deferReads: true });
  const rows = [
    { ...session(0), messageCount: 0, projectPath: null, updatedAt: "2026-09-02T00:00:00.000Z" },
    { ...session(1), projectPath: null },
  ];
  const h = harness(
    baseState(helpers.decorateSessions(rows, {}), { activeSessionId: "s1" }),
  );

  const stale = h.refresh();
  await h.delete("s0");
  const trailing = h.refresh();
  assert.equal(transport.reads.length, 1, "one read is open; the reconciliation joined it");
  assert.ok(!h.state.sessions.some((entry) => entry.id === "s0"));

  // The pre-delete snapshot lands now. The deleted row stays gone, and the
  // following read is the one allowed to publish.
  transport.releaseRead();
  await stale;
  assert.ok(
    !h.state.sessions.some((entry) => entry.id === "s0"),
    "a list read requested before the delete cannot resurrect the row",
  );
  assert.equal(h.state.activeSessionId, "s1");

  await h.newSession({ projectPath: null });
  assert.deepEqual(h.selected, [], "the deleted row is never selected");
  assert.equal(h.persisted.length, 1, "the next task creates its own session instead of reusing");
  assert.ok(
    h.state.sessions.some((entry) => entry.id === h.state.activeSessionId),
    "the active identity is a listed session",
  );

  await transport.whenReads(2);
  transport.releaseRead();
  await trailing;
  assert.deepEqual(
    h.state.sessions.map((entry) => entry.id),
    ["s1"],
    "the trailing read publishes the authoritative inventory",
  );
  assert.equal(h.state.activeSessionId, "s1");
});

test("a failed reconciliation is reported, not reported as a failed delete", async (t) => {
  const transport = host(t);
  const toasts = [];
  const h = harness(
    baseState(helpers.decorateSessions([0, 1, 2, 3, 4, 5].map(session), {}), {
      showToast: (message, options) => {
        toasts.push({ message, options });
      },
    }),
  );
  t.mock.method(api, "listSessions", async () => {
    throw new Error("inventory unavailable");
  });

  await h.delete("s3");

  assert.equal(transport.deletes.length, 1);
  assert.ok(
    !h.state.sessions.some((entry) => entry.id === "s3"),
    "the deleted row stays gone",
  );
  assert.deepEqual(
    toasts.map((toast) => [toast.message, toast.options?.variant]),
    [["inventory unavailable", "error"]],
    "the reconciliation failure is observable on its own",
  );
});

test("two delete requests for one row share one durable delete", async (t) => {
  const transport = host(t, { rows: [0, 1, 2] });
  const h = harness(baseState(helpers.decorateSessions([0, 1, 2].map(session), {})));
  let releaseDelete = () => {};
  const deleteGate = new Promise((resolve) => {
    releaseDelete = resolve;
  });
  t.mock.method(api, "deleteSession", async (id) => {
    transport.deletes.push(id);
    await deleteGate;
  });

  const first = h.delete("s1");
  const second = h.delete("s1");
  assert.equal(transport.deletes.length, 1, "a duplicate request joins the running delete");
  releaseDelete();
  await Promise.all([first, second]);
  assert.equal(transport.deletes.length, 1);
  assert.ok(!h.state.sessions.some((entry) => entry.id === "s1"));

  // A settled guard must not block a later delete of another row.
  await h.delete("s2", { refresh: false });
  assert.deepEqual(transport.deletes, ["s1", "s2"]);
});

test("a refused delete keeps the row and propagates", async (t) => {
  const transport = host(t, { rows: [0, 1, 2], failures: ["s1"] });
  const h = harness(baseState(helpers.decorateSessions([0, 1, 2].map(session), {})));

  await assert.rejects(async () => h.delete("s1"), /host refused s1/);
  assert.equal(transport.deletes.length, 1);
  assert.equal(transport.reads.length, 0, "a failed delete starts no reconciliation");
  assert.equal(h.state.activeSessionId, "s1", "the active row is still the active row");
  assert.ok(h.state.sessions.some((entry) => entry.id === "s1"));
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

