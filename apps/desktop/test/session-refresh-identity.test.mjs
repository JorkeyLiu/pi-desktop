/**
 * A session-list refresh is a reconciliation, not a rebuild.
 *
 * The sidebar reads the whole published list, so re-deriving every row object
 * from an unchanged host payload re-renders every consumer for no reason. The
 * decorate step must keep the previous object (and the previous array) whenever
 * the semantic values did not change, while a real change still publishes a
 * new row.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionSlice } = await import(
  "../src/stores/slices/session-slice.ts"
);
const { createSessionRuntime } = await import(
  "../src/stores/runtime/session-runtime.ts"
);
const helpers = await import("../src/stores/helpers/store-helpers.ts");
const { api } = await import("../src/lib/api.ts");

const AT = "2026-09-01T00:00:00.000Z";

function session(index, overrides = {}) {
  return {
    id: `s${index}`,
    title: `Session ${index}`,
    mode: "agent",
    agentId: "agent",
    permissionMode: "ask",
    thinkingLevel: "off",
    messageCount: 3,
    projectPath: `/project-${index % 4}`,
    createdAt: AT,
    updatedAt: AT,
    ...overrides,
  };
}

/** A fresh host payload every read, like the transport hands over. */
const payload = (rows) => JSON.parse(JSON.stringify(rows));

function harness(initialSessions, meta = {}) {
  let state = {
    sessions: initialSessions,
    sessionMeta: meta,
    activeSessionId: "s0",
    messages: [],
    retainedTranscripts: {},
    sessionHistory: {},
    runningSessions: {},
    page: "chat",
  };
  const publications = [];
  const access = {
    get: () => state,
    set: (update) => {
      const patch = typeof update === "function" ? update(state) : update;
      if (!patch || patch === state) return;
      state = { ...state, ...patch };
      publications.push(patch);
    },
  };
  const runtime = createSessionRuntime(access);
  const slice = createSessionSlice({
    ...access,
    runtime,
    decorateSessions: helpers.decorateSessions,
    withoutRecordKey: helpers.withoutRecordKey,
    rememberSessionCompactions: () => {},
    commitForkedSession: () => {},
    persistSessionAndSelect: async () => null,
  });
  return {
    refresh: slice.refreshSessions,
    publications,
    get state() {
      return state;
    },
    updateState: (patch) => {
      state = { ...state, ...patch };
    },
  };
}

function sessions(count) {
  return Array.from({ length: count }, (_, index) => session(index));
}

test("a refresh that changes nothing keeps the list and every row published", async (t) => {
  const rows = sessions(40);
  const decorated = helpers.decorateSessions(rows, {});
  const host = t.mock.method(api, "listSessions", async () => ({
    sessions: payload(rows),
  }));
  const h = harness(decorated);
  const before = h.state.sessions;

  await h.refresh();
  await h.refresh();

  const after = h.state.sessions;
  assert.equal(host.mock.callCount(), 2);
  assert.equal(h.publications.length, 2, "each refresh still publishes the list");
  assert.equal(after, before, "an unchanged reconciliation reuses the array");
  assert.ok(
    after.every((entry, index) => entry === decorated[index]),
    "an unchanged row keeps its published object",
  );
  assert.deepEqual(after.map((entry) => entry.id), rows.map((row) => row.id));
});

test("only the row whose values changed takes a new object", async (t) => {
  const rows = sessions(40);
  const decorated = helpers.decorateSessions(rows, {});
  const changed = rows.map((row, index) =>
    index === 7
      ? session(index, { updatedAt: "2026-09-02T00:00:00.000Z", messageCount: 4 })
      : row,
  );
  t.mock.method(api, "listSessions", async () => ({ sessions: payload(changed) }));
  const h = harness(decorated);

  await h.refresh();

  const after = h.state.sessions;
  assert.notEqual(after, decorated, "a changed list is a new array");
  for (const index of after.keys()) {
    if (index === 7) {
      assert.notEqual(after[index], decorated[index]);
      assert.equal(after[index].updatedAt, "2026-09-02T00:00:00.000Z");
      assert.equal(after[index].messageCount, 4);
    } else {
      assert.equal(after[index], decorated[index]);
    }
  }
});

test("nested capability changes are not hidden behind object reuse", async (t) => {
  const rows = sessions(5).map((row, index) =>
    index === 2
      ? { ...row, capabilities: { canPrompt: true, canStop: true, canEditMessages: true } }
      : row,
  );
  const decorated = helpers.decorateSessions(rows, {});
  const changed = rows.map((row, index) =>
    index === 2
      ? { ...row, capabilities: { ...row.capabilities, canEditMessages: false } }
      : row,
  );
  t.mock.method(api, "listSessions", async () => ({ sessions: payload(changed) }));
  const h = harness(decorated);

  await h.refresh();

  const after = h.state.sessions;
  assert.notEqual(after[2], decorated[2]);
  assert.equal(after[2].capabilities.canEditMessages, false);
  assert.equal(after[0], decorated[0]);
  assert.equal(after[4], decorated[4]);
});

test("a sidebar preference change still reaches the published row", async (t) => {
  const rows = sessions(6);
  const decorated = helpers.decorateSessions(rows, {});
  t.mock.method(api, "listSessions", async () => ({ sessions: payload(rows) }));
  const h = harness(decorated);
  h.updateState({ sessionMeta: { s3: { pinned: true } } });

  await h.refresh();

  const after = h.state.sessions;
  assert.notEqual(after, decorated);
  assert.notEqual(after[3], decorated[3], "a newly pinned row is refreshed");
  assert.equal(after[3].pinned, true);
  assert.equal(after[0], decorated[0]);
});

test("a reordered list keeps row identity but never recycles the old order", async (t) => {
  const rows = sessions(4);
  const decorated = helpers.decorateSessions(rows, {});
  const byId = new Map(decorated.map((row) => [row.id, row]));
  const reordered = [...rows].reverse();
  t.mock.method(api, "listSessions", async () => ({ sessions: payload(reordered) }));
  const h = harness(decorated);

  await h.refresh();

  const after = h.state.sessions;
  assert.notEqual(after, decorated, "the published order changed");
  assert.deepEqual(after.map((row) => row.id), reordered.map((row) => row.id));
  for (const row of after) assert.equal(row, byId.get(row.id));
});
