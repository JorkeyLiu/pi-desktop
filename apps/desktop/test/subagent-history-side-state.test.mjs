/**
 * Evicted delegate chains retain no side state in the history runtime.
 *
 * The entry buckets are capped globally (`SUBAGENT_HISTORY_LIMIT`), so the
 * runtime's per-chain chain caches and read generations — keyed by
 * session/tab in the same closure — must retire with their entry. A chain
 * cursor pins the full evidence array it last resolved, so an evicted chain
 * keeping its cursor is a second, unbounded cache beside the bounded one.
 * Generations may only retire once no in-flight read for that chain can
 * still commit, and a retired generation number is never reused, so a late
 * answer for a superseded or deleted view still cannot land on a reopened
 * chain that happens to share its key.
 *
 * These tests drive the real runtime with a fake store and a mocked
 * transport, observing side-state sizes only through the factory's
 * injectable retirement hook.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSubagentHistoryRuntime } = await import(
  "../src/stores/runtime/subagent-history-runtime.ts"
);
const { SUBAGENT_HISTORY_LIMIT, findSubagentHistoryEntry } = await import(
  "../src/lib/subagent-history.ts"
);

const stamp = (index) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
const taskRow = (callId, delegationId) => ({
  id: `${callId}-row`,
  role: "tool",
  toolName: "Task",
  toolCallId: callId,
  toolArgs: { prompt: "delegate" },
  toolResult: { delegationId },
  content: "delegated",
  createdAt: stamp(1),
});
const childRow = (index, parentToolCallId, id = `child-${index}`) => ({
  id,
  role: "tool",
  toolName: "Read",
  toolCallId: `read-${index}`,
  parentToolCallId,
  toolArgs: { path: `file-${index}.ts` },
  content: `read file-${index}`,
  createdAt: stamp(index),
});
const pageFor = (sessionId, scopeId, rows, callId = `call-${scopeId}`) => ({
  session: {
    id: sessionId,
    title: "Conversation",
    messages: rows,
    messageStart: 10,
    messageCount: 5000,
    historyScope: { kind: "delegation", id: scopeId },
    historyContext: [taskRow(callId, scopeId)],
  },
});

function makeRuntime(read) {
  let state = { subagentHistory: {}, activeSessionId: null, messages: [] };
  const snapshots = [];
  const runtime = createSubagentHistoryRuntime(
    {
      get: () => state,
      set: (update) => {
        const partial = typeof update === "function" ? update(state) : update;
        state = { ...state, ...partial };
      },
    },
    read,
    { onSideStateRetired: (sizes) => snapshots.push({ ...sizes }) },
  );
  return {
    runtime,
    state: () => state,
    setState: (partial) => {
      state = { ...state, ...partial };
    },
    // What the store subscription does on every publication in production.
    ingest: () => runtime.ingest(state),
    sizes: () => snapshots.at(-1),
    entry: (sessionId, tabKey) =>
      findSubagentHistoryEntry(state.subagentHistory, sessionId, tabKey),
    liveEntries: () =>
      Object.values(state.subagentHistory).reduce(
        (total, bucket) => total + Object.keys(bucket).length,
        0,
      ),
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("chains evicted by the global cap retain no chain cursor or generation", async () => {
  const reads = [];
  const read = async (id, options) => {
    const scopeId = options.historyScope.id;
    reads.push(scopeId);
    return pageFor(id, scopeId, [childRow(10, `call-${scopeId}`)]);
  };
  const h = makeRuntime(read);
  const open = (sessionId, tabKey) =>
    h.runtime.actions.ensureSubagentHistory({ sessionId, tabKey });

  for (let index = 1; index <= 6; index += 1) await open("sess-a", `a${index}`);
  h.setState({ activeSessionId: "sess-a", messages: [] });
  h.ingest();
  assert.deepEqual(h.sizes(), { chainCaches: 6, generations: 6 });

  for (let index = 1; index <= 8; index += 1) await open("sess-b", `b${index}`);
  h.setState({ activeSessionId: "sess-b", messages: [] });
  h.ingest();
  assert.equal(h.liveEntries(), SUBAGENT_HISTORY_LIMIT);

  await open("sess-a", "a7");
  await open("sess-a", "a8");
  h.setState({ activeSessionId: "sess-a", messages: [] });
  h.ingest();
  h.setState({ activeSessionId: "sess-b", messages: [] });
  h.ingest();

  assert.equal(h.liveEntries(), SUBAGENT_HISTORY_LIMIT);
  for (const evicted of ["a1", "a2", "a3", "a4"]) {
    assert.equal(h.entry("sess-a", evicted), undefined, `${evicted} was evicted`);
  }
  assert.deepEqual(
    h.sizes(),
    { chainCaches: SUBAGENT_HISTORY_LIMIT, generations: SUBAGENT_HISTORY_LIMIT },
    "evicted chains keep neither cursor nor generation; survivors keep both",
  );

  // A surviving finalized chain reopens with zero reads.
  const readsBefore = reads.length;
  await open("sess-a", "a8");
  assert.equal(reads.length, readsBefore, "finalized survivor costs no read");

  // An evicted chain reopens with a fresh read and full behavior.
  await open("sess-a", "a1");
  assert.equal(reads.length, readsBefore + 1, "evicted chain is read again");
  assert.equal(h.entry("sess-a", "a1")?.status, "ready");
  assert.ok(h.sizes().chainCaches <= SUBAGENT_HISTORY_LIMIT);
  assert.ok(h.sizes().generations <= SUBAGENT_HISTORY_LIMIT);
  h.setState({ activeSessionId: "sess-a", messages: [] });
  h.ingest();
  assert.equal(h.sizes().chainCaches, SUBAGENT_HISTORY_LIMIT);
});

test("a superseded late answer cannot commit after retirement, and the chain reopens", async () => {
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  let freshMode = false;
  const reads = [];
  const read = async (id, options) => {
    const scopeId = options.historyScope.id;
    reads.push(scopeId);
    if (scopeId === "g1" && !freshMode) return gate;
    return pageFor(id, scopeId, [childRow(20, "call-g1", "child-fresh")]);
  };
  const h = makeRuntime(read);
  const sessionId = "sess-late";

  const opening = h.runtime.actions.ensureSubagentHistory({ sessionId, tabKey: "g1" });
  await tick();
  h.setState({ activeSessionId: sessionId, messages: [] });
  h.ingest();
  assert.deepEqual(h.sizes(), { chainCaches: 1, generations: 1 });

  // The explicit tail jump supersedes the gated read and lands first.
  freshMode = true;
  await h.runtime.actions.loadLatestSubagentHistory({ sessionId, tabKey: "g1" });
  assert.deepEqual(
    h.entry(sessionId, "g1")?.messages.map((message) => message.id),
    ["child-fresh"],
  );

  // Evict the chain while the superseded gated answer is still physically
  // outstanding. It can no longer commit — its generation was superseded —
  // so the chain's generation retires with its entry instead of pinning a
  // slot for an answer that must be dropped either way.
  for (let index = 1; index <= SUBAGENT_HISTORY_LIMIT; index += 1) {
    await h.runtime.actions.ensureSubagentHistory({ sessionId, tabKey: `o${index}` });
  }
  assert.equal(h.entry(sessionId, "g1"), undefined, "g1 aged out of the cap");
  assert.ok(h.sizes().chainCaches <= SUBAGENT_HISTORY_LIMIT);
  assert.ok(h.sizes().generations <= SUBAGENT_HISTORY_LIMIT);

  // Reopening the same key reads again and lands its own page. Generation
  // numbers are monotonic across the runtime, so this read's token can
  // never equal the retired superseded request's token.
  const readsBefore = reads.length;
  await h.runtime.actions.ensureSubagentHistory({ sessionId, tabKey: "g1" });
  assert.equal(reads.length, readsBefore + 1);
  assert.deepEqual(
    h.entry(sessionId, "g1")?.messages.map((message) => message.id),
    ["child-fresh"],
  );

  // Only now does the gated answer arrive: it was issued for a view two
  // generations ago, and the reopened view stands untouched.
  releaseGate(pageFor(sessionId, "g1", [childRow(11, "call-g1", "child-stale")]));
  await opening;
  assert.deepEqual(
    h.entry(sessionId, "g1")?.messages.map((message) => message.id),
    ["child-fresh"],
    "the late answer never overwrites the view that superseded and reopened it",
  );
  assert.equal(reads.filter((scopeId) => scopeId === "g1").length, 3);
});

test("externally deleting a session retires its cursor now and its generation at settle", async () => {
  let releaseGate;
  const gate = new Promise((resolve) => {
    releaseGate = resolve;
  });
  let gated = true;
  const read = async (id, options) => {
    const scopeId = options.historyScope.id;
    if (scopeId === "h1" && gated) {
      gated = false;
      return gate;
    }
    return pageFor(id, scopeId, [childRow(10, `call-${scopeId}`)]);
  };
  const h = makeRuntime(read);
  const sessionId = "sess-delete";

  const opening = h.runtime.actions.ensureSubagentHistory({ sessionId, tabKey: "h1" });
  await tick();
  h.setState({ activeSessionId: sessionId, messages: [] });
  h.ingest();
  assert.deepEqual(h.sizes(), { chainCaches: 1, generations: 1 });

  // Session deletion removes the bucket outside the runtime (the project
  // slice), and the store subscription re-offers the state to ingest.
  h.setState({ subagentHistory: {} });
  h.ingest();
  assert.deepEqual(
    h.sizes(),
    { chainCaches: 0, generations: 1 },
    "the cursor retires at deletion; the generation survives only while in flight",
  );

  releaseGate(pageFor(sessionId, "h1", [childRow(10, "call-h1")]));
  await opening;
  assert.equal(h.entry(sessionId, "h1"), undefined, "the late answer resurrects nothing");
  assert.deepEqual(h.state().subagentHistory, {});
  assert.deepEqual(
    h.sizes(),
    { chainCaches: 0, generations: 0 },
    "once settled, no in-flight read can commit, so the generation retires too",
  );

  await h.runtime.actions.ensureSubagentHistory({ sessionId, tabKey: "h1" });
  assert.equal(h.entry(sessionId, "h1")?.status, "ready", "the same key reopens cleanly");
});

test("an alias-addressed chain retires every identity it was addressed by", async () => {
  const reads = [];
  const read = async (id, options) => {
    const scopeId = options.historyScope.id;
    reads.push(scopeId);
    if (scopeId.startsWith("o")) {
      return pageFor(id, scopeId, [childRow(10, `call-${scopeId}`)]);
    }
    // The backend resolves the older call id onto its canonical chain.
    return pageFor(id, "d-x1", [childRow(10, "call-x1")], "call-x1");
  };
  const h = makeRuntime(read);
  const sessionId = "sess-alias";

  await h.runtime.actions.ensureSubagentHistory({ sessionId, tabKey: "call-x1" });
  const entry = h.entry(sessionId, "call-x1");
  assert.equal(entry?.canonicalId, "d-x1");
  assert.equal(entry?.tabKey, "call-x1");

  // The canonical identity reuses the same entry with no second read.
  await h.runtime.actions.ensureSubagentHistory({ sessionId, tabKey: "d-x1" });
  assert.equal(reads.length, 1, "the alias reuse costs no read");
  assert.equal(h.entry(sessionId, "d-x1")?.tabKey, "call-x1");

  h.setState({ activeSessionId: sessionId, messages: [] });
  h.ingest();
  assert.deepEqual(h.sizes(), { chainCaches: 1, generations: 1 });

  for (let index = 1; index <= SUBAGENT_HISTORY_LIMIT; index += 1) {
    await h.runtime.actions.ensureSubagentHistory({ sessionId, tabKey: `o${index}` });
  }
  assert.equal(h.entry(sessionId, "d-x1"), undefined, "the alias entry aged out");
  assert.ok(h.sizes().chainCaches <= SUBAGENT_HISTORY_LIMIT);
  assert.ok(h.sizes().generations <= SUBAGENT_HISTORY_LIMIT);

  await h.runtime.actions.ensureSubagentHistory({ sessionId, tabKey: "d-x1" });
  assert.equal(h.entry(sessionId, "d-x1")?.status, "ready");
  assert.equal(reads.at(-1), "d-x1");
});
