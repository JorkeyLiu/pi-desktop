/**
 * Session transcript cache byte budget: the count cap (20) stays, and the
 * same cache additionally tracks a transparent estimated-byte total so a
 * handful of heavy sessions cannot all stay resident. Eviction is soft
 * over protected entries (active / running / live-provenance) and strict
 * LRU over recoverable cold entries; a durable reload rehydrates an
 * evicted entry with its exact rows.
 *
 * Run: node --test apps/desktop/test/session-transcript-cache-bytes.test.mjs
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  createSessionRuntime,
  SESSION_TRANSCRIPT_CACHE_LIMIT,
  SESSION_TRANSCRIPT_CACHE_BYTE_BUDGET,
} = await import("../src/stores/runtime/session-runtime.ts");
const { estimateValueBytes, estimateTranscriptBytes } = await import(
  "../src/lib/session-transcript-cache-bytes.ts"
);
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
const {
  getSessionMessageSnapshot,
  registerSessionMessageAppend,
  registerSessionMessageInsert,
  registerSessionMessageReplacement,
  registerSessionMessageRewrite,
} = await import("../src/lib/session-transcript-updates.ts");

const BYTE_BUDGET = 64 * 1024 * 1024;
const AT = "2026-09-30T00:00:00Z";

/** One heavy row: a 64 KiB content string plus structured tool payloads. */
function heavyRows(id, { rows = 100, contentSize = 64 * 1024 } = {}) {
  const content = "x".repeat(contentSize);
  return Array.from({ length: rows }, (_, index) => ({
    id: `${id}-row-${index}`,
    role: index % 3 === 0 ? "tool" : "assistant",
    content,
    createdAt: AT,
    status: "complete",
    ...(index % 3 === 0
      ? {
          toolCallId: `${id}-call-${index}`,
          toolName: "Bash",
          toolArgs: { command: `cmd-${id}-${index}`, nested: { values: [index, "y".repeat(64)] } },
          toolResult: { stdout: "z".repeat(256), exitCode: 0 },
          toolStatus: "success",
        }
      : {}),
  }));
}

const smallRow = (id) => ({ id, role: "assistant", content: id, createdAt: AT, status: "complete" });

function harness(overrides = {}) {
  let runtime;
  let state = {
    activeSessionId: "active-session",
    messages: [],
    retainedSessionIds: ["active-session"],
    retainedTranscripts: { "active-session": [] },
    runningSessions: {},
    sessionHistory: {},
    pendingPermissions: {},
    pendingAsks: {},
    ...overrides,
  };
  const access = {
    get: () => state,
    set: (patch) => {
      const previous = state;
      const next = typeof patch === "function" ? patch(state) : patch;
      if (next === previous) return;
      state = { ...state, ...next };
      runtime?.syncTranscriptProjection(state, previous);
    },
  };
  runtime = createSessionRuntime(access);
  return { ...access, runtime, state: () => state };
}

test("heavy sessions below the count cap are byte-evicted LRU until the budget fits", () => {
  const h = harness();
  // Ten sessions: half the count cap, but each is a 100-row page whose
  // content strings alone estimate at 100 x 128 KiB (UTF-16) of bytes.
  for (let index = 0; index < 10; index++) {
    h.runtime.cacheSessionTranscript(`heavy-${index}`, heavyRows(`heavy-${index}`), {
      messageStart: 0,
      hasMoreBefore: false,
    });
  }
  const scalars = h.runtime.cacheScalars("heavy-9");
  assert.equal(scalars.byteBudget, BYTE_BUDGET, "budget is the finalized 64 MiB constant");
  assert.ok(
    scalars.entries < 10,
    `expected byte eviction below the count cap, still holding ${scalars.entries} entries`,
  );
  assert.ok(scalars.rows <= 20 * 100, "entries never exceed the count cap either");
  assert.ok(
    scalars.estimatedBytes <= BYTE_BUDGET,
    `estimatedBytes ${scalars.estimatedBytes} exceeds the ${BYTE_BUDGET} budget with nothing protected`,
  );
  assert.equal(scalars.includesSession, true, "the newest entry stays resident");
  assert.equal(scalars.byteBudget, SESSION_TRANSCRIPT_CACHE_BYTE_BUDGET);
  assert.equal(scalars.protectedEstimatedBytes, 0, "nothing is protected in an all-cold cache");
  assert.equal(scalars.entryEstimatedBytesDesc.length, scalars.entries);
  assert.equal(
    scalars.entryEstimatedBytesDesc.reduce((sum, bytes) => sum + bytes, 0),
    scalars.estimatedBytes,
    "per-entry fingerprints sum exactly to the maintained total",
  );
  for (let index = 1; index < scalars.entryEstimatedBytesDesc.length; index++) {
    assert.ok(
      scalars.entryEstimatedBytesDesc[index - 1] >= scalars.entryEstimatedBytesDesc[index],
      "entry fingerprints are sorted descending",
    );
  }
  assert.equal(h.runtime.sessionTranscriptCache.has("heavy-0"), false, "the oldest cold entry went first");
  // Paired history provenance leaves with the evicted entry.
  assert.equal(h.runtime.sessionHistoryCache.has("heavy-0"), false);
  assert.equal(h.runtime.sessionHistoryCache.has("heavy-9"), true);
});

test("an evicted heavy session rehydrates with exact content and structured tool values", () => {
  const h = harness();
  const original = heavyRows("reopen-me");
  h.runtime.cacheSessionTranscript("reopen-me", original, { messageStart: 0, hasMoreBefore: false });
  // Push it out with heavy cold neighbours (all recoverable durable reads).
  for (let index = 0; index < 10; index++) {
    h.runtime.cacheSessionTranscript(`filler-${index}`, heavyRows(`filler-${index}`));
  }
  assert.equal(h.runtime.sessionTranscriptCache.has("reopen-me"), false, "evicted under byte pressure");
  // Reopen path: selection re-reads durably and re-enters through the same
  // funnel. Fresh row objects (a real read never returns renderer objects)
  // must come back value-for-value.
  const durable = heavyRows("reopen-me");
  const committed = h.runtime.cacheSessionTranscript("reopen-me", durable, {
    messageStart: 0,
    hasMoreBefore: false,
  });
  assert.deepEqual(committed, durable);
  assert.deepEqual(
    committed.filter((row) => row.role === "tool").map((row) => row.toolResult),
    original.filter((row) => row.role === "tool").map((row) => row.toolResult),
    "structured tool results survive eviction and reopen exactly",
  );
  assert.equal(committed[1].content.length, 64 * 1024);
  assert.equal(h.runtime.cacheScalars("reopen-me").includesSession, true);
});

test("more than twenty protected entries survive the count cap until settlement repays to twenty", () => {
  const running = Object.fromEntries(
    Array.from({ length: 8 }, (_, i) => [`prot-running-${i}`, true]),
  );
  const h = harness({
    activeSessionId: "prot-active",
    selectingSessionId: "prot-selecting",
    runningSessions: running,
  });
  const ids = [
    "prot-active", // active session on screen
    "prot-selecting", // session being selected
    ...Object.keys(running), // streaming/running sessions
    ...Array.from({ length: 14 }, (_, i) => `prot-live-${i}`), // live provenance
    "prot-optimistic", // pending optimistic write below
  ];
  assert.equal(ids.length, 25);
  for (const [index, id] of ids.entries()) {
    // The optimistic entry's pending-write provenance exists before its
    // row is cached, exactly as insertOptimisticUserMessage pins live
    // provenance before remembering the updated entry.
    if (id.startsWith("prot-live-") || id === "prot-optimistic") h.runtime.liveSessionTranscripts.add(id);
    h.runtime.cacheSessionTranscript(id, [smallRow(id)], {
      messageStart: index * 100,
      hasMoreBefore: true,
    });
  }
  const optimistic = { id: "prot-optimistic-row", role: "user", content: "pending", createdAt: AT };
  h.runtime.insertOptimisticUserMessage("prot-optimistic", optimistic);

  // Every entry is safety-protected, so the count cap is soft here —
  // exactly like the byte budget — and nothing (rows, page cursor, or
  // live provenance) is discarded merely to reach twenty.
  const scalars = h.runtime.cacheScalars("prot-active");
  assert.equal(scalars.entries, ids.length, "all protected entries stay resident over the count cap");
  for (const id of ids) {
    assert.equal(h.runtime.sessionTranscriptCache.has(id), true, `${id} survives`);
  }
  assert.equal(h.runtime.sessionTranscriptCache.get("prot-optimistic").at(-1), optimistic);
  assert.equal(h.runtime.sessionHistoryCache.get("prot-live-3").messageStart, 1300);
  assert.equal(h.runtime.liveSessionTranscripts.has("prot-live-3"), true);
  assert.equal(h.runtime.liveSessionTranscripts.has("prot-optimistic"), true);
  assert.equal(scalars.protectedEstimatedBytes, scalars.estimatedBytes);

  // Terminal/durable settlement: the run ends, the selection lands on
  // another session, and durable reads have covered the live rows, so
  // provenance is legitimately cleared per entry. A publication whose
  // messages identity never changes then repays the whole pin to twenty.
  for (const id of ids) h.runtime.liveSessionTranscripts.delete(id);
  h.set({
    activeSessionId: "settled-active",
    selectingSessionId: undefined,
    runningSessions: {},
    messages: h.state().messages,
  });
  const settled = h.runtime.cacheScalars();
  assert.equal(settled.entries, SESSION_TRANSCRIPT_CACHE_LIMIT, "settlement repays to the count cap");
  assert.equal(h.runtime.sessionTranscriptCache.has("prot-active"), false, "oldest settled entry repaid first");
  assert.equal(h.runtime.sessionTranscriptCache.has("prot-optimistic"), true, "newest entry is the last repaid");
  assert.equal(h.runtime.sessionHistoryCache.has("prot-active"), false);
});

test("count cap of 20 is unchanged for small sessions", () => {
  const h = harness();
  for (let index = 0; index < 24; index++) {
    h.runtime.cacheSessionTranscript(`small-${index}`, [smallRow(`small-${index}`)]);
  }
  const scalars = h.runtime.cacheScalars();
  assert.equal(scalars.entries, SESSION_TRANSCRIPT_CACHE_LIMIT);
  assert.equal(h.runtime.sessionTranscriptCache.has("small-0"), false);
  assert.equal(h.runtime.sessionTranscriptCache.has("small-3"), false);
  assert.equal(h.runtime.sessionTranscriptCache.has("small-4"), true);
  assert.equal(h.runtime.sessionTranscriptCache.has("small-23"), true);
  assert.ok(scalars.estimatedBytes < BYTE_BUDGET);
});

test("active, running and live-provenance entries are pinned; repayment follows settlement", () => {
  const h = harness({
    activeSessionId: "pinned-active",
    runningSessions: { "pinned-running": true },
  });
  const active = heavyRows("pinned-active");
  h.runtime.cacheSessionTranscript("pinned-active", active);
  h.runtime.cacheSessionTranscript("pinned-running", heavyRows("pinned-running"));
  h.runtime.liveSessionTranscripts.add("pinned-live");
  // Oversized on its own (600 heavy rows): protected, so the soft budget
  // must yield rather than discard it.
  h.runtime.cacheSessionTranscript("pinned-live", heavyRows("pinned-live", { rows: 600 }));
  // Fill well past the budget with cold durable entries. The three pinned
  // entries are the oldest, so LRU alone would take them first.
  for (let index = 0; index < 10; index++) {
    h.runtime.cacheSessionTranscript(`cold-${index}`, heavyRows(`cold-${index}`));
  }
  for (const id of ["pinned-active", "pinned-running", "pinned-live"]) {
    assert.equal(h.runtime.sessionTranscriptCache.has(id), true, `${id} stays pinned over budget`);
  }
  const over = h.runtime.cacheScalars("pinned-live");
  assert.ok(over.estimatedBytes > BYTE_BUDGET, "pinned working set may exceed the soft budget");
  assert.ok(over.sessionEstimatedBytes > 64 * 1024 * 1024 / 10, "per-session estimate is reported");

  // Terminal settlement alone does not drop live provenance: the running
  // session stops running but its not-yet-durable rows stay protected.
  h.set({ runningSessions: { "pinned-running": false } });
  h.runtime.cacheSessionTranscript("trigger-1", heavyRows("trigger-1"));
  assert.equal(
    h.runtime.sessionTranscriptCache.has("pinned-live"),
    true,
    "live provenance is not cleared merely to evict",
  );

  // Once provenance legitimately settles (durable cover cleared the live
  // flag, as the selection commit does), a reconsideration with unchanged
  // messages repays the pin. Publication through set() is that trigger.
  h.runtime.liveSessionTranscripts.delete("pinned-live");
  h.runtime.liveSessionTranscripts.delete("pinned-running");
  h.set({ messages: h.state().messages });
  assert.equal(
    h.runtime.sessionTranscriptCache.has("pinned-live"),
    false,
    "settled pin is repaid even though messages identity never changed",
  );
  assert.equal(
    h.runtime.sessionTranscriptCache.has("pinned-active"),
    true,
    "the active session is never repaid",
  );
});

test("optimistic insert and retract in a background entry keep byte accounting exact", () => {
  const h = harness();
  const background = [smallRow("bg-1"), smallRow("bg-2")];
  h.runtime.cacheSessionTranscript("background", background);
  const before = h.runtime.cacheScalars("background").sessionEstimatedBytes;
  assert.ok(Number.isFinite(before) && before > 0);

  const optimistic = {
    id: "optimistic-1",
    role: "user",
    content: "o".repeat(4096),
    createdAt: AT,
  };
  h.runtime.insertOptimisticUserMessage("background", optimistic);
  const inserted = h.runtime.cacheScalars("background").sessionEstimatedBytes;
  assert.ok(inserted > before, "the optimistic row is accounted in the entry estimate");
  assert.equal(
    h.runtime.liveSessionTranscripts.has("background"),
    true,
    "a pending optimistic row pins its entry against byte eviction",
  );
  assert.equal(h.runtime.sessionTranscriptCache.get("background").at(-1), optimistic);

  h.runtime.retractOptimisticUserMessage("background", optimistic);
  const retracted = h.runtime.cacheScalars("background").sessionEstimatedBytes;
  assert.equal(retracted, before, "retracting the row restores the exact prior estimate");
  assert.equal(h.runtime.sessionTranscriptCache.get("background").length, 2);
  assert.equal(
    h.runtime.liveSessionTranscripts.has("background"),
    false,
    "retracting the only optimistic row releases the pin it added",
  );
});
test("retracting a failed background optimistic row releases only its self-added live pin", () => {
  const h = harness();
  const background = [smallRow("bg-pin-1"), smallRow("bg-pin-2")];
  h.runtime.cacheSessionTranscript("background-pin", background);
  const before = h.runtime.cacheScalars("background-pin").sessionEstimatedBytes;
  assert.equal(h.runtime.liveSessionTranscripts.has("background-pin"), false, "starts non-live");

  const optimistic = { id: "optimistic-pin-1", role: "user", content: "pending", createdAt: AT };
  h.runtime.insertOptimisticUserMessage("background-pin", optimistic);
  assert.equal(h.runtime.liveSessionTranscripts.has("background-pin"), true, "insert pins the pending row");

  h.runtime.retractOptimisticUserMessage("background-pin", optimistic);
  assert.equal(
    h.runtime.liveSessionTranscripts.has("background-pin"),
    false,
    "retract releases the pin this optimistic row itself added",
  );
  const restored = h.runtime.sessionTranscriptCache.get("background-pin");
  assert.equal(restored.length, 2, "only the optimistic row was removed");
  assert.equal(restored[0], background[0]);
  assert.equal(restored[1], background[1]);
  assert.equal(h.runtime.cacheScalars("background-pin").sessionEstimatedBytes, before);
});

test("background failed-send cycles stay within the count cap (>20 sessions, running cleared after retract)", () => {
  const h = harness();
  for (let index = 0; index < 30; index++) {
    const id = `failed-cycle-${index}`;
    h.runtime.cacheSessionTranscript(id, [smallRow(id)]);
    // Ordinary-send catch order (queue-slice): running is set before the
    // optimistic insert and cleared only after the retract.
    h.set({ runningSessions: { [id]: true } });
    const optimistic = { id: `failed-cycle-row-${index}`, role: "user", content: "pending", createdAt: AT };
    h.runtime.insertOptimisticUserMessage(id, optimistic);
    assert.equal(h.runtime.liveSessionTranscripts.has(id), true, `${id} pinned while pending`);
    h.runtime.retractOptimisticUserMessage(id, optimistic);
    assert.equal(
      h.runtime.liveSessionTranscripts.has(id),
      false,
      `${id} self-pin released at retract (running still true here)`,
    );
    h.set({ runningSessions: { [id]: false } });
  }
  const scalars = h.runtime.cacheScalars();
  assert.ok(
    scalars.entries <= SESSION_TRANSCRIPT_CACHE_LIMIT,
    `failed-only cycles must not accumulate past the cap, holding ${scalars.entries}`,
  );
  assert.equal(h.runtime.liveSessionTranscripts.size, 0, "no failed cycle leaves a live pin behind");
});

test("retract before running=false releases the self-pin while running still protects the entry", () => {
  const h = harness({ runningSessions: { "catch-order": true } });
  h.runtime.cacheSessionTranscript("catch-order", [smallRow("catch-order-1")]);
  const optimistic = { id: "catch-order-row", role: "user", content: "pending", createdAt: AT };
  h.runtime.insertOptimisticUserMessage("catch-order", optimistic);
  h.runtime.retractOptimisticUserMessage("catch-order", optimistic);
  assert.equal(h.runtime.liveSessionTranscripts.has("catch-order"), false, "self-pin released at retract time");
  assert.equal(
    h.runtime.sessionTranscriptCache.get("catch-order").length,
    1,
    "the entry itself stays resident while running protects it",
  );
  h.set({ runningSessions: { "catch-order": false } });
  assert.equal(h.runtime.liveSessionTranscripts.has("catch-order"), false);
});

test("a preexisting live pin is never released by an optimistic retract", () => {
  const h = harness();
  h.runtime.cacheSessionTranscript("prelive", [smallRow("prelive-1")]);
  h.runtime.liveSessionTranscripts.add("prelive");
  const optimistic = { id: "prelive-row", role: "user", content: "pending", createdAt: AT };
  h.runtime.insertOptimisticUserMessage("prelive", optimistic);
  h.runtime.retractOptimisticUserMessage("prelive", optimistic);
  assert.equal(h.runtime.liveSessionTranscripts.has("prelive"), true, "preexisting provenance survives retract");
  assert.equal(h.runtime.sessionTranscriptCache.get("prelive").includes(optimistic), false, "row still retracted");
});

test("an intervening no-op live add retains the pin even when the cached array is untouched", () => {
  const h = harness();
  h.runtime.cacheSessionTranscript("noop-add", [smallRow("noop-add-1")]);
  const optimistic = { id: "noop-add-row", role: "user", content: "pending", createdAt: AT };
  h.runtime.insertOptimisticUserMessage("noop-add", optimistic);
  const cachedAfterInsert = h.runtime.sessionTranscriptCache.get("noop-add");
  // A concurrent writer re-asserts live provenance for the same session:
  // membership does not change, but ownership of the pin is no longer
  // provably the optimistic row's alone.
  h.runtime.liveSessionTranscripts.add("noop-add");
  h.runtime.retractOptimisticUserMessage("noop-add", optimistic);
  assert.equal(h.runtime.sessionTranscriptCache.get("noop-add").includes(optimistic), false, "row still retracted");
  assert.notEqual(h.runtime.sessionTranscriptCache.get("noop-add"), cachedAfterInsert);
  assert.equal(h.runtime.liveSessionTranscripts.has("noop-add"), true, "intervening add keeps the pin");
});

test("an intervening real cache update retains the pin after retract", () => {
  const h = harness();
  h.runtime.cacheSessionTranscript("real-update", [smallRow("real-update-1")]);
  const optimistic = { id: "real-update-row", role: "user", content: "pending", createdAt: AT };
  h.runtime.insertOptimisticUserMessage("real-update", optimistic);
  const realRow = { id: "real-update-live", role: "assistant", content: "streamed", createdAt: AT, status: "streaming" };
  h.runtime.cacheSessionTranscript("real-update", [...h.runtime.sessionTranscriptCache.get("real-update"), realRow]);
  h.runtime.liveSessionTranscripts.add("real-update");
  h.runtime.retractOptimisticUserMessage("real-update", optimistic);
  const cached = h.runtime.sessionTranscriptCache.get("real-update");
  assert.equal(cached.includes(optimistic), false, "optimistic row retracted");
  assert.equal(cached.includes(realRow), true, "real row untouched");
  assert.equal(h.runtime.liveSessionTranscripts.has("real-update"), true, "concurrent writer keeps the pin");
});

test("exact persisted-object replacement leaves the pin and the persisted copy untouched", () => {
  const h = harness();
  h.runtime.cacheSessionTranscript("persisted", [smallRow("persisted-1")]);
  const optimistic = { id: "persisted-row", role: "user", content: "pending", createdAt: AT };
  h.runtime.insertOptimisticUserMessage("persisted", optimistic);
  const persistedOptimistic = { ...optimistic, status: "complete" };
  const persisted = h.runtime.sessionTranscriptCache.get("persisted")
    .map((row) => (row === optimistic ? persistedOptimistic : { ...row }));
  h.runtime.cacheSessionTranscript("persisted", persisted);
  h.runtime.retractOptimisticUserMessage("persisted", optimistic);
  const cached = h.runtime.sessionTranscriptCache.get("persisted");
  assert.equal(cached.includes(persistedOptimistic), true, "persisted copy is not the retracted object");
  assert.equal(h.runtime.liveSessionTranscripts.has("persisted"), true, "replaced pin is retained");
});

test("an unknown claim never releases live provenance", () => {
  const h = harness();
  const existing = smallRow("unknown-1");
  h.runtime.cacheSessionTranscript("unknown-claim", [existing]);
  h.runtime.liveSessionTranscripts.add("unknown-claim");
  h.runtime.retractOptimisticUserMessage("unknown-claim", { id: "never-inserted", role: "user", content: "x", createdAt: AT });
  assert.equal(h.runtime.liveSessionTranscripts.has("unknown-claim"), true, "absent object releases nothing");
  // Present in the cache but never inserted through the optimistic path:
  // still no provable ownership, so the pin must survive.
  h.runtime.retractOptimisticUserMessage("unknown-claim", existing);
  assert.equal(h.runtime.liveSessionTranscripts.has("unknown-claim"), true, "unclaimed object releases nothing");
});

test("multiple pending optimistic rows fail conservative: neither retract releases the pin", () => {
  const h = harness();
  h.runtime.cacheSessionTranscript("multi-optimistic", [smallRow("multi-1")]);
  const first = { id: "multi-row-a", role: "user", content: "a", createdAt: AT };
  const second = { id: "multi-row-b", role: "user", content: "b", createdAt: AT };
  h.runtime.insertOptimisticUserMessage("multi-optimistic", first);
  h.runtime.insertOptimisticUserMessage("multi-optimistic", second);
  h.runtime.retractOptimisticUserMessage("multi-optimistic", first);
  assert.equal(h.runtime.liveSessionTranscripts.has("multi-optimistic"), true, "first retract keeps the pin");
  assert.equal(h.runtime.sessionTranscriptCache.get("multi-optimistic").includes(second), true);
  h.runtime.retractOptimisticUserMessage("multi-optimistic", second);
  assert.equal(h.runtime.liveSessionTranscripts.has("multi-optimistic"), true, "second retract keeps the pin");
  assert.equal(h.runtime.sessionTranscriptCache.get("multi-optimistic").length, 1);
});

test("a selecting transition between insert and retract retains the pin", () => {
  const h = harness();
  h.runtime.cacheSessionTranscript("selecting", [smallRow("selecting-1")]);
  const optimistic = { id: "selecting-row", role: "user", content: "pending", createdAt: AT };
  h.runtime.insertOptimisticUserMessage("selecting", optimistic);
  h.set({ selectingSessionId: "selecting" });
  h.runtime.retractOptimisticUserMessage("selecting", optimistic);
  assert.equal(h.runtime.sessionTranscriptCache.get("selecting").includes(optimistic), false, "row still retracted");
  assert.equal(h.runtime.liveSessionTranscripts.has("selecting"), true, "selection in flight keeps the pin");
});

test("a retained-transcript change between insert and retract retains the pin", () => {
  const h = harness();
  h.runtime.cacheSessionTranscript("retained-change", [smallRow("retained-1")]);
  const optimistic = { id: "retained-row", role: "user", content: "pending", createdAt: AT };
  h.runtime.insertOptimisticUserMessage("retained-change", optimistic);
  h.set({
    retainedTranscripts: {
      ...h.state().retainedTranscripts,
      "retained-change": [...h.runtime.sessionTranscriptCache.get("retained-change")],
    },
  });
  h.runtime.retractOptimisticUserMessage("retained-change", optimistic);
  assert.equal(h.runtime.sessionTranscriptCache.get("retained-change").includes(optimistic), false, "row still retracted");
  assert.equal(h.runtime.liveSessionTranscripts.has("retained-change"), true, "retained change keeps the pin");
});

test("explicit cached-entry deletion removes its bytes and paired history", () => {
  const h = harness();
  h.runtime.cacheSessionTranscript("doomed", heavyRows("doomed"), {
    messageStart: 0,
    hasMoreBefore: false,
  });
  const before = h.runtime.cacheScalars("doomed");
  assert.equal(before.includesSession, true);
  h.runtime.deleteCachedSessionTranscript("doomed");
  const after = h.runtime.cacheScalars();
  assert.equal(after.entries, before.entries - 1);
  assert.equal(after.estimatedBytes, 0, "total returns to zero: no accounting drift after delete");
  assert.equal(h.runtime.sessionHistoryCache.has("doomed"), false);
  assert.equal(h.runtime.cacheScalars("doomed").sessionEstimatedBytes, null);
});

function withFrames(run) {
  const originalRequest = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const pending = new Map();
  let id = 0;
  globalThis.requestAnimationFrame = (callback) => { pending.set(++id, callback); return id; };
  globalThis.cancelAnimationFrame = (handle) => pending.delete(handle);
  try {
    run(() => {
      const callbacks = [...pending.values()];
      pending.clear();
      callbacks.forEach((callback) => callback(0));
    });
    assert.equal(pending.size, 0, "each synthetic frame is drained");
  } finally {
    if (originalRequest) globalThis.requestAnimationFrame = originalRequest;
    else delete globalThis.requestAnimationFrame;
    if (originalCancel) globalThis.cancelAnimationFrame = originalCancel;
    else delete globalThis.cancelAnimationFrame;
  }
}

test("stream deltas do not rescan unchanged historical payloads for byte accounting", () => withFrames((flush) => {
  const reads = { content: 0, toolResult: 0, toolArgs: 0 };
  const history = Array.from({ length: 2000 }, (_, index) => ({
    id: `old-${index}`,
    role: "tool",
    createdAt: AT,
    toolCallId: `old-call-${index}`,
    toolName: "Bash",
    toolStatus: "success",
    status: "complete",
    get content() { reads.content++; return `historical ${index}`; },
    get toolResult() { reads.toolResult++; return { stdout: "s".repeat(512), index }; },
    get toolArgs() { reads.toolArgs++; return { command: `c-${index}` }; },
  }));
  history.push({ id: "live", role: "assistant", content: "", createdAt: AT, status: "streaming" });

  let runtime;
  let state = {
    activeSessionId: "active",
    messages: history,
    retainedSessionIds: ["active"],
    retainedTranscripts: { active: history },
    runningSessions: { active: true },
    sessionHistory: {},
    pendingPermissions: {},
    pendingAsks: {},
  };
  const access = {
    get: () => state,
    set: (patch) => {
      const previous = state;
      const next = typeof patch === "function" ? patch(state) : patch;
      if (next === previous) return;
      state = { ...state, ...next };
      runtime?.syncTranscriptProjection(state, previous);
    },
  };
  runtime = createSessionRuntime(access);
  runtime.cacheSessionTranscript("active", history);
  Object.assign(state, createEventsSlice({ ...access, runtime }));

  const bytesBefore = runtime.cacheScalars("active").sessionEstimatedBytes;
  assert.ok(Number.isFinite(bytesBefore));
  reads.content = 0; reads.toolResult = 0; reads.toolArgs = 0;

  for (let index = 0; index < 10; index++) {
    state.handleAgentEvent({
      sessionId: "active",
      ts: 1,
      event: {
        type: "message_update",
        stream: "delta",
        message: { id: "live", role: "assistant", content: "", createdAt: AT, status: "streaming" },
        deltaText: "ab",
      },
    });
    flush();
  }

  assert.deepEqual(reads, { content: 0, toolResult: 0, toolArgs: 0 },
    "unchanged historical payloads are never re-read for accounting on stream appends");
  assert.equal(state.messages.at(-1).content, "ab".repeat(10));
  const bytesAfter = runtime.cacheScalars("active").sessionEstimatedBytes;
  assert.ok(bytesAfter > bytesBefore, "the grown live row is accounted");
  assert.ok(
    bytesAfter - bytesBefore < 4096,
    `growth ${bytesAfter - bytesBefore} is the live delta (20 chars), not a history rescan`,
  );
}));

test("estimator prices strings in UTF-16 code units plus documented overhead", () => {
  assert.equal(estimateValueBytes(""), 32);
  assert.equal(estimateValueBytes("abcd"), 32 + 2 * 4);
  assert.equal(estimateValueBytes(42), 16);
  assert.equal(estimateValueBytes(null), 8);
  assert.equal(estimateValueBytes(undefined), 8);
  // A structured tool payload costs more than its key names alone:
  // nested strings and numbers are all priced.
  const toolRow = {
    id: "t1",
    role: "tool",
    content: "out",
    toolArgs: { command: "ls -la", nested: { values: [1, 2, 3] } },
    toolResult: { stdout: "s".repeat(1024), exitCode: 0 },
  };
  const bytes = estimateValueBytes(toolRow);
  assert.ok(bytes > 32 + 2 * 1024, "structured fields are priced beyond the largest string");
  assert.equal(estimateValueBytes(toolRow), bytes, "identity memo returns the same estimate");
});

test("estimator never re-reads an unchanged nested payload and survives cycles", () => {
  let nestedReads = 0;
  const sharedResult = {
    get stdout() { nestedReads++; return "s".repeat(2048); },
    exitCode: 0,
  };
  const row = { id: "r1", role: "tool", content: "", toolResult: sharedResult };
  const first = estimateValueBytes(row);
  const readsAfterFirst = nestedReads;
  assert.ok(readsAfterFirst > 0, "the first estimate walks the payload once");
  // A replacement row object reusing the same nested payload object is a
  // memo hit for the payload: no recursive re-traversal.
  const replaced = { ...row, content: "changed" };
  estimateValueBytes(replaced);
  assert.equal(nestedReads, readsAfterFirst, "unchanged nested payload is not re-read");
  assert.ok(first > 0);

  const cyclic = { name: "loop" };
  cyclic.self = cyclic;
  const cyclicBytes = estimateValueBytes(cyclic);
  assert.ok(Number.isFinite(cyclicBytes) && cyclicBytes > 0, "cycles terminate with a finite estimate");
  assert.ok(
    estimateTranscriptBytes([row, replaced]) > 0,
    "transcript estimates price every row identity encountered",
  );
});

test("snapshot estimated bytes always equal the one-pass estimate across lineage edits", () => {
  const shared = { stdout: "s".repeat(512), values: [1, 2, 3] };
  const cyclic = { id: "cyc", role: "assistant", content: "", createdAt: AT, status: "complete" };
  cyclic.self = cyclic;
  const base = [
    { id: "a", role: "tool", content: "", createdAt: AT, status: "complete", toolResult: shared },
    { id: "b", role: "tool", content: "", createdAt: AT, status: "complete", toolResult: shared },
    cyclic,
    { id: "a", role: "assistant", content: "duplicate id", createdAt: AT, status: "complete" },
  ];
  const expectEqual = (messages, label) => {
    assert.equal(
      getSessionMessageSnapshot(messages).estimatedTranscriptBytes,
      estimateTranscriptBytes(messages),
      `${label}: snapshot scalar equals the full one-pass estimate`,
    );
  };
  expectEqual(base, "build (cyclic + shared + duplicate-id rows)");

  // Rewrite path (removal): full rebuild seeds the scalar.
  const removed = [base[0], base[2]];
  registerSessionMessageRewrite(base, removed);
  expectEqual(removed, "rewrite/removal");

  // Straight-line lineage on a unique-id array.
  const unique = [
    { id: "u0", role: "assistant", content: "zero", createdAt: AT, status: "complete" },
    { id: "u1", role: "tool", content: "", createdAt: AT, status: "complete", toolResult: shared },
    { id: "u2", role: "assistant", content: "two", createdAt: AT, status: "complete" },
  ];
  getSessionMessageSnapshot(unique);
  expectEqual(unique, "unique build");

  const replacedNext = unique.slice();
  replacedNext[1] = { ...unique[1], toolResult: { stdout: "changed", values: [9] } };
  registerSessionMessageReplacement(unique, replacedNext, 1);
  expectEqual(replacedNext, "replacement delta");

  const appendedNext = [...replacedNext, { id: "u3", role: "assistant", content: "three", createdAt: AT, status: "complete" }];
  registerSessionMessageAppend(replacedNext, appendedNext);
  expectEqual(appendedNext, "append delta");

  const insertedNext = [
    appendedNext[0],
    { id: "u-ins", role: "assistant", content: "inserted", createdAt: AT, status: "complete" },
    ...appendedNext.slice(1),
  ];
  registerSessionMessageInsert(appendedNext, insertedNext, 1);
  expectEqual(insertedNext, "insert delta");

  // The same row object twice: counted per referring row in both totals.
  const twice = [unique[0], unique[0], cyclic];
  expectEqual(twice, "duplicate row identity");
  // Unregistered plain arrays still price through the fallback pass.
  assert.equal(
    estimateTranscriptBytes(unique),
    getSessionMessageSnapshot(unique).estimatedTranscriptBytes,
    "fallback pass and snapshot scalar agree on unregistered reads",
  );
});

test("registered lineage pricing visits O(changed) row references, never the whole array", () => {
  const COUNT = 2000;
  const rows = Array.from({ length: COUNT }, (_, index) => ({
    id: `row-${index}`,
    role: "assistant",
    content: `row ${index}`,
    createdAt: AT,
    status: "complete",
  }));
  let rowReferenceVisits = 0;
  const counted = new Proxy(rows, {
    get(target, property, receiver) {
      if (property === Symbol.iterator || (typeof property === "string" && /^\\d+$/.test(property))) {
        rowReferenceVisits++;
      }
      return Reflect.get(target, property, receiver);
    },
  });
  getSessionMessageSnapshot(counted);

  const h = harness({ activeSessionId: "streamed" });
  h.runtime.cacheSessionTranscript("streamed", counted);
  const initialBytes = h.runtime.cacheScalars("streamed").sessionEstimatedBytes;
  assert.ok(Number.isFinite(initialBytes));

  // Replacement generation over the registered lineage: the registry
  // prices only the before/after rows, and the cache funnel reads the
  // snapshot scalar without touching row references again.
  const replaced = rows.slice();
  replaced[COUNT - 1] = { ...rows[COUNT - 1], content: "tail changed" };
  rowReferenceVisits = 0;
  registerSessionMessageReplacement(counted, replaced, COUNT - 1);
  h.runtime.cacheSessionTranscript("streamed", replaced);
  assert.ok(
    rowReferenceVisits < 50,
    `replacement pricing visited ${rowReferenceVisits} row references over ${COUNT} rows`,
  );
  assert.equal(
    h.runtime.cacheScalars("streamed").sessionEstimatedBytes,
    getSessionMessageSnapshot(replaced).estimatedTranscriptBytes,
    "cache total is the snapshot scalar",
  );

  // Append generation likewise prices one row.
  const appended = [...replaced, { id: "row-tail", role: "assistant", content: "new tail", createdAt: AT, status: "complete" }];
  rowReferenceVisits = 0;
  registerSessionMessageAppend(replaced, appended);
  h.runtime.cacheSessionTranscript("streamed", appended);
  assert.ok(
    rowReferenceVisits < 50,
    `append pricing visited ${rowReferenceVisits} row references over ${COUNT + 1} rows`,
  );
  assert.equal(
    h.runtime.cacheScalars("streamed").sessionEstimatedBytes,
    estimateTranscriptBytes(appended),
    "append total still equals the one-pass estimate",
  );
});
