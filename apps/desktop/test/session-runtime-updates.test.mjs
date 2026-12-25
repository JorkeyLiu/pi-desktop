import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
const {
  getSessionMessageSnapshot, getSessionToolMessagePositions, registerSessionMessageAppend,
  registerSessionMessageInsert, registerSessionMessageReplacement, registerSessionMessageReplacements,
  registerSessionMessageRewrite,
} = await import("../src/lib/session-transcript-updates.ts");
const { getTranscriptProjection } = await import("../src/lib/transcript-projection.ts");
const seqArray = (sequence) => (Array.isArray(sequence) ? sequence : sequence.toArray());

const message = (id, overrides = {}) => ({
  id, role: "assistant", content: id, createdAt: "2026-09-30T00:00:00Z", ...overrides,
});
const envelope = (sessionId, id, deltaText) => ({
  sessionId, ts: 1,
  event: { type: "message_update", stream: "delta", message: message(id, { content: "", status: "streaming" }), deltaText },
});

function harness(messages, background = []) {
  let runtime;
  let writes = 0;
  let state = {
    activeSessionId: "active", messages,
    retainedSessionIds: ["active", "background"],
    retainedTranscripts: { active: messages, background },
    runningSessions: { active: true, background: true },
    sessionHistory: {},
    pendingPermissions: {},
    pendingAsks: {},
  };
  const access = {
    get: () => state,
    set: (patch) => {
      const previous = state;
      const next = typeof patch === "function" ? patch(state) : patch;
      if (next === state) return;
      writes++;
      state = { ...state, ...next };
      runtime?.syncTranscriptProjection(state, previous);
    },
  };
  runtime = createSessionRuntime(access);
  runtime.cacheSessionTranscript("active", messages);
  runtime.cacheSessionTranscript("background", background);
  Object.assign(state, createEventsSlice({ ...access, runtime }));
  return { ...access, runtime, writes: () => writes };
}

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

test("active frame updates and cache publication do not reread historical ids", () => withFrames((flush) => {
  let historicalReads = 0;
  const history = Array.from({ length: 10_000 }, (_, index) => ({
    ...message(`old-${index}`),
    get id() { historicalReads++; return `old-${index}`; },
  }));
  history.splice(2, 0, message("live", { content: "", status: "streaming" }));
  const h = harness(history);
  const initial = getSessionMessageSnapshot(history);
  historicalReads = 0;
  for (let index = 0; index < 10; index++) {
    h.get().handleAgentEvent(envelope("active", "live", "a"));
    h.get().handleAgentEvent(envelope("active", "live", "b"));
    flush();
  }
  assert.equal(historicalReads, 0);
  assert.equal(h.get().messages[2].content, "ab".repeat(10));
  assert.equal(h.get().messages.length, history.length);
  assert.equal(h.runtime.sessionTranscriptCache.get("active"), h.get().messages);
  assert.equal(h.get().retainedTranscripts.active, h.get().messages);
  const latest = getSessionMessageSnapshot(h.get().messages);
  assert.equal(latest.owner, initial.owner);
  assert.equal(latest.positions, initial.positions);
  assert.equal(latest.blocks[1], initial.blocks[1]);
  assert.equal(history[2].content, "");
}));

test("background deltas update only their cache and leave active and retained arrays unchanged", () => withFrames((flush) => {
  let historicalReads = 0;
  const background = Array.from({ length: 200 }, (_, index) => ({
    ...message(`background-${index}`),
    get id() { historicalReads++; return `background-${index}`; },
  }));
  background.push(message("live", { content: "", status: "streaming" }));
  const active = [message("live", { content: "other session" })];
  const h = harness(active, background);
  const retained = h.get().retainedTranscripts;
  historicalReads = 0;
  h.get().handleAgentEvent(envelope("background", "live", "delta"));
  flush();
  assert.equal(historicalReads, 0);
  assert.equal(h.writes(), 0);
  assert.equal(h.get().messages, active);
  assert.equal(h.get().retainedTranscripts, retained);
  assert.equal(h.get().retainedTranscripts.background, background);
  assert.equal(background.at(-1).content, "");
  const cached = h.runtime.sessionTranscriptCache.get("background");
  assert.equal(cached.at(-1).content, "delta");
  assert.equal(getSessionMessageSnapshot(cached).owner, getSessionMessageSnapshot(background).owner);
}));

test("active and background duplicate inputs apply deltas to the last value at the first position", () => withFrames((flush) => {
  const duplicates = () => [message("live", { content: "old" }), message("middle"), message("live", { content: "latest" })];
  const h = harness(duplicates(), duplicates());
  for (const sessionId of ["active", "background"]) h.get().handleAgentEvent(envelope(sessionId, "live", "+delta"));
  flush();
  for (const rows of [h.get().messages, h.runtime.sessionTranscriptCache.get("background")]) {
    assert.deepEqual(rows.map((row) => row.id), ["live", "middle"]);
    assert.equal(rows[0].content, "latest+delta");
    assert.equal(getSessionMessageSnapshot(rows).unique, true);
  }
}));

test("a delta before message_start appends once and terminal events flush the exact live row", () => withFrames((flush) => {
  const h = harness([message("historical")]);
  h.get().handleAgentEvent(envelope("active", "missing", "partial"));
  flush();
  const beforeTerminal = h.get().messages;
  h.get().handleAgentEvent({ sessionId: "active", ts: 2, event: { type: "message_start", message: message("missing", { content: "" }) } });
  assert.equal(h.get().messages, beforeTerminal, "late start does not reset a partial row");
  h.get().handleAgentEvent(envelope("active", "missing", "+queued"));
  h.get().handleAgentEvent({ sessionId: "active", ts: 3, event: { type: "message_end", message: message("missing", { content: "final", status: "complete" }) } });
  assert.deepEqual(h.get().messages.map((row) => row.id), ["historical", "missing"]);
  assert.equal(h.get().messages.at(-1).content, "final");
  assert.equal(beforeTerminal.at(-1).content, "partial");
}));

const announceEnvelope = (sessionId, event, announceOrder, parentToolCallId) => ({
  sessionId, ts: 1,
  ...(announceOrder === undefined ? {} : { announceOrder }),
  ...(parentToolCallId ? { parentToolCallId } : {}),
  event,
});

test("foreground assistant projections carry the envelope announcement coordinate", () => withFrames((flush) => {
  const h = harness([]);
  const row = () => h.get().messages.find((message) => message.id === "m1");
  h.get().handleAgentEvent(announceEnvelope("active", {
    type: "message_start", message: message("m1", { content: "", status: "streaming" }),
  }, 7));
  assert.equal(row().announceOrder, 7);
  h.get().handleAgentEvent(announceEnvelope("active", {
    type: "message_update", stream: "delta",
    message: message("m1", { content: "", status: "streaming" }), deltaText: "hello",
  }, 7));
  flush();
  assert.equal(row().announceOrder, 7, "a stream update keeps the row's coordinate");
  assert.equal(row().content, "hello");
  h.get().handleAgentEvent(announceEnvelope("active", {
    type: "message_end", message: message("m1", { content: "hello", status: "complete" }),
  }, 7));
  assert.equal(row().announceOrder, 7, "the terminal projection keeps the same coordinate");
  assert.equal(row().status, "complete");
  h.get().handleAgentEvent(announceEnvelope("active", {
    type: "message_end", message: message("m1", { content: "hello", status: "complete" }),
  }, 99));
  assert.equal(row().announceOrder, 7, "a later frame cannot move a stamped row");
}));

test("background assistant projections keep the envelope coordinate in the cache", () => withFrames((flush) => {
  const h = harness([message("active")], []);
  const cached = () => h.runtime.sessionTranscriptCache.get("background")?.find((message) => message.id === "m1");
  h.get().handleAgentEvent(announceEnvelope("background", {
    type: "message_start", message: message("m1", { content: "", status: "streaming" }),
  }, 3));
  h.get().handleAgentEvent(announceEnvelope("background", {
    type: "message_update", stream: "delta",
    message: message("m1", { content: "", status: "streaming" }), deltaText: "hi",
  }, 3));
  flush();
  h.get().handleAgentEvent(announceEnvelope("background", {
    type: "message_end", message: message("m1", { content: "hi", status: "complete" }),
  }, 3));
  assert.equal(cached().announceOrder, 3);
  assert.equal(cached().content, "hi");
}));

test("an owned child-steer user projection shares the envelope coordinate", () => withFrames(() => {
  const h = harness([]);
  h.get().handleAgentEvent(announceEnvelope("active", {
    type: "message_end",
    message: message("u1", {
      role: "user", content: "steer", parentToolCallId: "task-1", status: "complete",
    }),
  }, 11, "task-1"));
  const row = h.get().messages.find((entry) => entry.id === "u1");
  assert.equal(row.parentToolCallId, "task-1", "ownership comes from the row, never the envelope");
  assert.equal(row.announceOrder, 11);
}));

test("an unowned user projection keeps its native row", () => withFrames(() => {
  const h = harness([]);
  h.get().handleAgentEvent(announceEnvelope("active", {
    type: "message_end",
    message: message("u2", { role: "user", content: "hello", status: "complete" }),
  }, 12, "task-1"));
  const row = h.get().messages.find((entry) => entry.id === "u2");
  assert.equal(row.parentToolCallId, undefined, "an envelope parent does not attribute an ordinary user row");
  assert.equal(row.announceOrder, 12, "stamping the shared coordinate adds no ownership metadata");
}));

test("a withheld tool completion inserts by coordinate ahead of a later steering row", () => withFrames(() => {
  const h = harness([
    message("first-user", { role: "user", content: "work", announceOrder: 1 }),
    message("intro", { content: "waiting", announceOrder: 2 }),
  ]);
  h.get().handleAgentEvent(announceEnvelope("active", {
    type: "message_end",
    message: message("steer", { role: "user", content: "steer", status: "complete" }),
  }, 20));
  h.set({ pendingPermissions: {}, pendingAsks: {} });
  h.get().handleAgentEvent({
    sessionId: "active", ts: 2, announceOrder: 5,
    event: { type: "tool_end", toolCallId: "wait-call", result: "interrupted", isError: true },
  });
  assert.deepEqual(
    h.get().messages.map((entry) => entry.id),
    ["first-user", "intro", "wait-call", "steer"],
    "the tail-add branch places the earlier coordinate before the steering boundary",
  );
  assert.equal(h.get().messages[2].announceOrder, 5);
}));

test("a persisted child-steer user row keeps the envelope coordinate", () => withFrames(() => {
  const h = harness([message("optimistic", { role: "user", content: "steer" })]);
  h.get().handleAgentEvent(announceEnvelope("active", {
    type: "user_message_persisted",
    optimisticMessageId: "optimistic",
    message: message("durable", {
      role: "user", content: "steer", parentToolCallId: "task-1", status: "complete",
    }),
  }, 13, "task-1"));
  const row = h.get().messages.find((entry) => entry.id === "durable");
  assert.ok(row, "the persisted row replaces the optimistic identity");
  assert.equal(row.announceOrder, 13);
}));

const partialTool = (sessionId, toolCallId, partialResult) => ({
  sessionId, ts: 1, event: { type: "tool_update", toolCallId, partialResult },
});

test("warm foreground tool partials preserve tracked projection without historical identity or content reads", () => withFrames((flush) => {
  const reads = { id: 0, toolCallId: 0, content: 0 };
  const rows = Array.from({ length: 10_000 }, (_, index) => ({
    ...message(`old-${index}`, { role: index % 2 ? "assistant" : "user" }),
    get id() { reads.id++; return `old-${index}`; },
    get toolCallId() { reads.toolCallId++; return undefined; },
    get content() { reads.content++; return `Historical ${index}`; },
  }));
  rows.push(message("noncanonical-tool-row", {
    role: "tool", toolCallId: "live-call", toolName: "Bash", toolStatus: "running", content: "seed",
  }));
  const h = harness(rows);
  const source = getSessionMessageSnapshot(rows);
  const projection = getTranscriptProjection(rows);
  Object.assign(reads, { id: 0, toolCallId: 0, content: 0 });
  let projected;
  for (let index = 0; index < 10; index++) {
    h.get().handleAgentEvent(partialTool("active", "live-call", `partial ${index}`));
    flush();
    projected = getTranscriptProjection(h.get().messages);
  }
  assert.deepEqual(reads, { id: 0, toolCallId: 0, content: 0 });
  assert.equal(h.get().messages.at(-1).content, "partial 9");
  assert.equal(projected.visible.at(-1), h.get().messages.at(-1));
  assert.equal(projected.history, projection.history);
  assert.equal(getSessionMessageSnapshot(h.get().messages).owner, source.owner);
  assert.equal(getSessionMessageSnapshot(h.get().messages).positions, source.positions);
  assert.equal(getSessionMessageSnapshot(h.get().messages).blocks[0], source.blocks[0]);
  assert.equal(rows.at(-1).content, "seed");
}));

test("foreground tool partials replace all running call matches, including duplicate and non-tool rows", () => withFrames((flush) => {
  const rows = [
    message("duplicate", { role: "tool", toolCallId: "call", toolStatus: "running", content: "first" }),
    message("complete", { role: "tool", toolCallId: "call", toolStatus: "success", content: "done" }),
    message("duplicate", { role: "tool", toolCallId: "call", toolStatus: "running", content: "last" }),
    message("unusual", { role: "assistant", toolCallId: "call", toolStatus: "running" }),
    message("other", { role: "tool", toolCallId: "different", toolStatus: "running" }),
  ];
  const h = harness(rows);
  h.get().handleAgentEvent(partialTool("active", "call", { stdout: "partial" }));
  flush();
  assert.equal(h.get().messages.length, rows.length, "the foreground path does not dedupe physical rows");
  for (const index of [0, 2, 3]) {
    assert.notEqual(h.get().messages[index], rows[index]);
    assert.deepEqual(h.get().messages[index].toolResult, { stdout: "partial" });
    assert.match(h.get().messages[index].content, /partial/);
  }
  for (const index of [1, 4]) assert.equal(h.get().messages[index], rows[index]);
  const unchanged = h.get().messages;
  h.get().handleAgentEvent(partialTool("active", "missing", "ignored"));
  h.get().handleAgentEvent(partialTool("active", "call", undefined));
  flush();
  assert.equal(h.get().messages, unchanged);
}));

test("background tool partials stay cache-only and update the first running match without historical scans", () => withFrames((flush) => {
  let reads = 0;
  const background = Array.from({ length: 200 }, (_, index) => ({
    ...message(`old-${index}`),
    get id() { reads++; return `old-${index}`; },
    get toolCallId() { reads++; return undefined; },
    get content() { reads++; return "history"; },
  }));
  background.push(
    message("complete", { toolCallId: "call", toolStatus: "success" }),
    message("first", { toolCallId: "call", toolStatus: "running" }),
    message("second", { toolCallId: "call", toolStatus: "running" }),
  );
  const h = harness([message("active")], background);
  const retained = h.get().retainedTranscripts;
  reads = 0;
  h.get().handleAgentEvent(partialTool("background", "call", "partial"));
  flush();
  const updated = h.runtime.sessionTranscriptCache.get("background");
  assert.equal(reads, 0);
  assert.equal(updated.at(-2).content, "partial");
  assert.equal(updated.at(-1), background.at(-1));
  assert.equal(updated.at(-3), background.at(-3));
  assert.equal(h.get().retainedTranscripts, retained);
  assert.equal(h.writes(), 0);
}));

const toolEnd = (sessionId, toolCallId) => ({
  sessionId, ts: 5,
  event: { type: "tool_end", toolCallId, result: "done", isError: false },
});
const toolStart = (sessionId, toolCallId, toolName = "Bash") => ({
  sessionId, ts: 1,
  event: { type: "tool_start", toolCallId, toolName, args: { command: "ls" } },
});

test("warm foreground tool completion keeps the tracked owner without rereading historical ids", () => withFrames(() => {
  let historicalReads = 0;
  const rows = Array.from({ length: 10_000 }, (_, index) => ({
    ...message(`old-${index}`),
    get id() { historicalReads++; return `old-${index}`; },
  }));
  rows.push(message("live-call", {
    role: "tool", toolCallId: "live-call", toolName: "Bash",
    toolArgs: { command: "ls" }, toolStatus: "running", status: "streaming", content: "",
  }));
  const h = harness(rows);
  const source = getSessionMessageSnapshot(rows);
  const before = getTranscriptProjection(rows);
  historicalReads = 0;
  h.get().handleAgentEvent(toolStart("active", "live-call"));
  // tool_start records by id onto all calls already warm; only tool_end may
  // read the live row. Reset again so this assertion covers tool_end alone.
  historicalReads = 0;
  h.get().handleAgentEvent(toolEnd("active", "live-call"));
  assert.equal(historicalReads, 0, `tool completion reread ${historicalReads} historical ids`);
  const completed = h.get().messages.at(-1);
  assert.equal(completed.toolStatus, "success");
  assert.equal(completed.status, "complete");
  assert.equal(completed.content, "done");
  assert.equal(completed.toolName, "Bash");
  assert.deepEqual(completed.toolArgs, { command: "ls" });
  const after = getSessionMessageSnapshot(h.get().messages);
  assert.equal(after.owner, source.owner, "the completed array keeps the tracked owner");
  assert.equal(after.positions, source.positions);
  assert.deepEqual(getSessionToolMessagePositions(h.get().messages, "live-call").toArray(), [10_000]);
  const nonTailBlocksKept = after.blocks.slice(0, -1).every((block, index) => block === source.blocks[index]);
  assert.ok(nonTailBlocksKept, "untouched blocks are reused");
  const projected = getTranscriptProjection(h.get().messages);
  assert.equal(projected.entries.length, before.entries.length);
  const reused = seqArray(projected.entries).filter((entry, index) => entry === before.entries.at(index)).length;
  assert.equal(
    reused, before.entries.length - 1,
    "only the entry holding the completed call is rebuilt; every other entry keeps its identity",
  );
  assert.equal(projected.visible.at(-1), completed);
  assert.equal(rows.at(-1).toolStatus, "running", "the published source array is not mutated");
}));

test("foreground tool completion preserves every matching physical row, its coordinate and merged fields", () => withFrames(() => {
  const rows = [
    message("duplicate", {
      role: "tool", toolCallId: "call", toolName: "Bash",
      toolArgs: { command: "first" }, toolStatus: "running", status: "streaming",
      content: "", announceOrder: 3,
    }),
    message("other", { role: "tool", toolCallId: "different", toolStatus: "running", content: "" }),
    message("duplicate", {
      role: "tool", toolCallId: "call", toolName: "Bash",
      toolArgs: { command: "last" }, toolStatus: "running", status: "streaming",
      content: "", announceOrder: 8,
    }),
    message("unusual", {
      role: "assistant", toolCallId: "call", toolStatus: "running", content: "",
    }),
  ];
  const h = harness(rows);
  const source = getSessionMessageSnapshot(rows);
  h.get().handleAgentEvent({
    sessionId: "active", ts: 9, announceOrder: 99,
    event: { type: "tool_end", toolCallId: "call", result: { stdout: "out" }, isError: false },
  });
  const messages = h.get().messages;
  assert.equal(messages.length, rows.length, "completion never dedupes physical rows");
  assert.equal(getSessionMessageSnapshot(messages).owner, source.owner);
  assert.equal(getSessionMessageSnapshot(messages).unique, false, "duplicate ids stay duplicate");
  for (const index of [0, 2, 3]) {
    assert.notEqual(messages[index], rows[index]);
    assert.equal(messages[index].toolStatus, "success");
    assert.equal(messages[index].status, "complete");
    assert.deepEqual(messages[index].toolResult, { stdout: "out" });
    assert.equal(messages[index].content, JSON.stringify({ stdout: "out" }, null, 2));
  }
  assert.equal(messages[0].announceOrder, 3, "each row keeps its own write-once coordinate");
  assert.equal(messages[2].announceOrder, 8);
  assert.deepEqual(
    [messages[0].toolArgs, messages[2].toolArgs],
    [{ command: "first" }, { command: "last" }],
    "each row keeps its own arguments",
  );
  assert.equal(messages[1], rows[1]);
  assert.deepEqual(getSessionToolMessagePositions(messages, "call").toArray(), [0, 2, 3]);
}));

test("a foreground completion without tool_start merges from the row and still publishes tracked", () => withFrames(() => {
  const running = message("call-1", {
    role: "tool", toolCallId: "call-1", toolName: "Read",
    toolArgs: { path: "a.ts" }, toolStatus: "running", status: "streaming", content: "partial",
  });
  const rows = [message("intro"), running, message("tail")];
  const h = harness(rows);
  const source = getSessionMessageSnapshot(rows);
  h.get().handleAgentEvent({
    sessionId: "active", ts: 7,
    event: { type: "tool_end", toolCallId: "call-1", result: "contents", isError: true },
  });
  const completed = h.get().messages[1];
  assert.equal(completed.toolName, "Read");
  assert.deepEqual(completed.toolArgs, { path: "a.ts" });
  assert.equal(completed.toolStatus, "error");
  assert.equal(completed.isError, true);
  assert.equal(completed.content, "contents");
  assert.equal(completed.createdAt, running.createdAt, "the row keeps its start time");
  assert.equal(completed.toolDurationMs, 0);
  assert.equal(getSessionMessageSnapshot(h.get().messages).owner, source.owner);
  assert.equal(h.runtime.getToolStart("call-1"), undefined);
}));

test("a foreground completion with no live row appends at the tail and tracks the append", () => withFrames(() => {
  const rows = [message("first", { announceOrder: 1 }), message("second", { announceOrder: 2 })];
  const h = harness(rows);
  const source = getSessionMessageSnapshot(rows);
  h.get().handleAgentEvent({
    sessionId: "active", ts: 3,
    event: { type: "tool_end", toolCallId: "late-call", result: "ok", isError: false },
  });
  assert.deepEqual(h.get().messages.map((row) => row.id), ["first", "second", "late-call"]);
  const completed = h.get().messages.at(-1);
  assert.equal(completed.role, "tool");
  assert.equal(completed.toolCallId, "late-call");
  assert.equal(completed.toolStatus, "success");
  assert.equal(completed.toolDurationMs, 0);
  const after = getSessionMessageSnapshot(h.get().messages);
  assert.equal(after.owner, source.owner);
  assert.equal(after.positions.get("late-call"), 2);
  assert.deepEqual(getSessionToolMessagePositions(h.get().messages, "late-call").toArray(), [2]);
}));

test("a withheld foreground completion inserts by coordinate and reindexes the shifted tail", () => withFrames(() => {
  const h = harness([
    message("first-user", { role: "user", content: "work", announceOrder: 1 }),
    message("intro", { content: "waiting", announceOrder: 2 }),
  ]);
  h.get().handleAgentEvent(announceEnvelope("active", {
    type: "message_end",
    message: message("steer", { role: "user", content: "steer", status: "complete" }),
  }, 20));
  h.set({ pendingPermissions: {}, pendingAsks: {} });
  const source = getSessionMessageSnapshot(h.get().messages);
  h.get().handleAgentEvent({
    sessionId: "active", ts: 2, announceOrder: 5,
    event: { type: "tool_end", toolCallId: "wait-call", result: "interrupted", isError: true },
  });
  assert.deepEqual(
    h.get().messages.map((entry) => entry.id),
    ["first-user", "intro", "wait-call", "steer"],
    "the completion keeps its coordinate slot ahead of the steering boundary",
  );
  assert.equal(h.get().messages[2].announceOrder, 5);
  const after = getSessionMessageSnapshot(h.get().messages);
  assert.equal(after.owner, source.owner, "the inserted array keeps the tracked owner");
  assert.equal(after.positions.get("wait-call"), 2);
  assert.equal(after.positions.get("steer"), 3, "the shifted row is reindexed");
  assert.deepEqual(getSessionToolMessagePositions(h.get().messages, "wait-call").toArray(), [2]);
  const projected = getTranscriptProjection(h.get().messages);
  assert.ok(
    seqArray(projected.visible).some((row) => row.id === "wait-call"),
    "the inserted completion is visible in the projection",
  );
}));

test("ordinary appends preserve retained snapshots and copies of the positions index do not grow with history", () => {
  // The heap cost of registering an append is otherwise invisible to row
  // reads: rows are never reread, but the owner copies its id -> index map.
  // Count the entries the copy actually pulls out of the *previous* map's
  // iterator, per append, at two history sizes. This is an operation count
  // on the map reference itself, not a wall-clock assertion and not a row
  // property: `new Map(positions)` visits every entry of its source, and
  // any structure that answers .get/.has/.size without enumerating the
  // whole history reports only its own delta. The previous snapshot
  // object stays valid throughout, so wrapping its iterator does not
  // change what a retained consumer observes.
  const measureAppendCopies = (historySize) => {
    let rows = Array.from({ length: historySize }, (_, index) => message(`row-${index}`));
    // A tool row gives the tool index a second copy site on the same path.
    rows.push(message("tool-row", { role: "tool", toolCallId: "call-0", toolName: "Bash" }));
    const retained = getSessionMessageSnapshot(rows);
    assert.equal(retained.unique, true);
    assert.equal(retained.positions.size, rows.length);
    const retainedPositions = new Map(retained.positions);
    // Count entries yielded by a map's own iterator. Each append's source
    // is the previous snapshot's map, so arm that map immediately before
    // registering; iterations outside the registration window (retained
    // comparisons below) never enter the count.
    const armCounter = (positions) => {
      const originalIterator = positions[Symbol.iterator];
      let yielded = 0;
      positions[Symbol.iterator] = function* () {
        for (const entry of originalIterator.call(this)) {
          yielded += 1;
          yield entry;
        }
      };
      return () => yielded;
    };
    const appendedIds = ["appended-text", "appended-tool", "appended-tail"];
    let copied = 0;
    let current = rows;
    for (const [offset, id] of appendedIds.entries()) {
      const appended = offset === 1
        ? message(id, { role: "tool", toolCallId: "call-0", toolName: "Bash" })
        : message(id);
      const next = [...current, appended];
      const readCopied = armCounter(getSessionMessageSnapshot(current).positions);
      current = registerSessionMessageAppend(current, next);
      copied += readCopied();
      const snapshot = getSessionMessageSnapshot(current);
      assert.equal(snapshot.owner, retained.owner, "an ordinary append keeps the tracked owner");
      assert.equal(snapshot.blocks[0], retained.blocks[0], "unchanged prefix blocks keep identity");
      assert.equal(snapshot.positions.get(id), next.length - 1, "the appended id resolves to its index");
      assert.equal(snapshot.positions.get("row-0"), 0, "the first id still resolves through appends");
      assert.equal(snapshot.positions.get("tool-row"), rows.length - 1, "prefix indexes are unchanged");
      // The retained snapshot must keep answering for its own revision:
      // an ordinary append never mutates a published map.
      assert.deepEqual([...retained.positions], [...retainedPositions], "the retained snapshot is not mutated");
    }
    const final = getSessionMessageSnapshot(current);
    assert.deepEqual(
      getSessionToolMessagePositions(current, "call-0").toArray(),
      [rows.length - 1, rows.length + 1],
      "tool rows resolve through appends that reuse their call id",
    );
    assert.equal(final.positions.size, rows.length + appendedIds.length);
    // Duplicate ids abandon the fast path and must still resolve to the
    // first physical row without gaining a second index entry.
    const duplicated = registerSessionMessageAppend(current, [...current, message("row-0", { content: "duplicate" })]);
    const duplicateSnapshot = getSessionMessageSnapshot(duplicated);
    assert.equal(duplicateSnapshot.unique, false, "an appended duplicate marks the snapshot non-unique");
    assert.equal(duplicateSnapshot.positions.get("row-0"), 0, "a duplicate id resolves to its first row");
    assert.equal(duplicateSnapshot.positions.size, final.positions.size, "a duplicate adds no index entry");
    return { copied, rows: duplicated.length };
  };

  const small = measureAppendCopies(600);
  const large = measureAppendCopies(2400);
  const budget = 64;
  assert.ok(
    large.copied <= small.copied + budget,
    `append copied ${large.copied} positions entries at ${large.rows} rows vs ${small.copied} at ${small.rows}; ` +
      `copying the index must stay within O(1) slack (${budget}) of the appended delta, not grow with history`,
  );
  assert.ok(
    large.copied <= budget + 3 * 3,
    `append iterated ${large.copied} previous positions entries; expected at most the appended delta ` +
      `plus slack ${budget}, not one entry per historical row`,
  );
});

// Independent oracle: first-occurrence positions and tool sequences computed
// by scanning the rows directly, with no registration involved.
function oracleIndexes(rows) {
  const positions = new Map();
  const tools = new Map();
  rows.forEach((row, index) => {
    if (!positions.has(row.id)) positions.set(row.id, index);
    if (row.toolCallId !== undefined) {
      const list = tools.get(row.toolCallId) ?? [];
      list.push(index);
      tools.set(row.toolCallId, list);
    }
  });
  return { positions, tools };
}

// Everything a retained snapshot must keep answering for its own revision,
// checked against the oracle for the rows that generation was built from.
function assertSnapshotMatchesOracle(rows, snapshot, label) {
  const oracle = oracleIndexes(rows);
  const expectedUnique = oracle.positions.size === rows.length;
  assert.equal(snapshot.unique, expectedUnique, `${label}: unique flag`);
  assert.equal(snapshot.positions.size, oracle.positions.size, `${label}: positions size`);
  assert.deepEqual([...snapshot.positions], [...oracle.positions], `${label}: positions iteration`);
  for (const [id, index] of oracle.positions) {
    assert.equal(snapshot.positions.get(id), index, `${label}: get(${id})`);
    assert.equal(snapshot.positions.has(id), true, `${label}: has(${id})`);
  }
  assert.equal(snapshot.positions.has("absent-id"), false, `${label}: absent id`);
  // A retained iterator created after later lineage growth still yields
  // exactly this generation's entries.
  const seen = [];
  for (const entry of snapshot.positions) seen.push(entry);
  assert.deepEqual(seen, [...oracle.positions], `${label}: late iteration`);
}

function assertToolMatchesOracle(rows, tracked, toolCallId, label) {
  const oracle = oracleIndexes(rows);
  assert.deepEqual(
    [...getSessionToolMessagePositions(tracked, toolCallId)],
    oracle.tools.get(toolCallId) ?? [],
    `${label}: tool ${toolCallId}`,
  );
}

test("append lineage views stay generation-stable across branches, duplicates, replacements, inserts and rewrites", () => {
  const toolRow = (id, toolCallId) => message(id, { role: "tool", toolCallId, toolName: "Bash" });
  const base = [
    message("u0", { role: "user" }),
    toolRow("t0", "call-a"),
    message("m2"),
    toolRow("t3", "call-b"),
    message("m4"),
  ];
  const generations = [];
  const remember = (rows) => {
    generations.push({ rows, snapshot: getSessionMessageSnapshot(rows) });
    return rows;
  };
  remember(base);
  // Straight-line appends, one reusing an existing tool call id.
  const gen1 = remember(registerSessionMessageAppend(base, [...base, message("a5")]));
  const gen2 = remember(registerSessionMessageAppend(gen1, [...gen1, toolRow("a6", "call-a")]));
  // Replacement preserving ids and positions identity (existing contract).
  const gen2Positions = getSessionMessageSnapshot(gen2).positions;
  const replaced = gen2.map((row, index) => (index === 2 ? { ...row, content: "revised" } : row));
  const gen3 = remember(registerSessionMessageReplacement(gen2, replaced, 2));
  assert.equal(getSessionMessageSnapshot(gen3).positions, gen2Positions, "replacement keeps positions identity");
  // Straight-line appends continue after the replacement.
  const gen4 = remember(registerSessionMessageAppend(gen3, [...gen3, toolRow("a7", "call-b")]));
  const gen5 = remember(registerSessionMessageAppend(gen4, [...gen4, message("a8")]));
  // Insertion forks; shifted ids resolve at their new indexes.
  const inserted = [...gen5.slice(0, 3), toolRow("ins", "call-a"), ...gen5.slice(3)];
  const gen6 = remember(registerSessionMessageInsert(gen5, inserted, 3));
  assert.equal(getSessionMessageSnapshot(gen6).positions.get("t3"), 4, "insert shifts later ids");
  // Duplicate append forks to a first-occurrence index (no second entry).
  const gen7 = remember(registerSessionMessageAppend(gen6, [...gen6, message("u0", { content: "dup" })]));
  // Branch: append from an older prefix while the lineage has grown past it.
  const branch = remember(registerSessionMessageAppend(gen2, [...gen2, message("branch-1")]));
  assert.equal(getSessionMessageSnapshot(branch).positions.get("branch-1"), 7);
  assert.equal(getSessionMessageSnapshot(branch).positions.has("a7"), false, "branch does not see straight-line growth");
  // Rewrite forks again.
  const rewritten = [...gen6.map((row) => ({ ...row })), message("rw-tail")];
  const gen8 = remember(registerSessionMessageRewrite(gen6, rewritten));

  for (const { rows, snapshot } of generations) {
    assertSnapshotMatchesOracle(rows, snapshot, `generation ${snapshot.generation} len=${rows.length}`);
  }
  for (const { rows } of generations) {
    for (const toolCallId of ["call-a", "call-b", "absent"]) {
      assertToolMatchesOracle(rows, rows, toolCallId, `len=${rows.length}`);
    }
  }
  // Retained tool answers captured earlier do not grow with later appends.
  const earlyTool = getSessionToolMessagePositions(gen2, "call-a");
  assert.deepEqual([...earlyTool], [1, 6]);
  const lateTool = getSessionToolMessagePositions(gen5, "call-a");
  assert.deepEqual([...lateTool], [1, 6]);
  const afterInsertTool = getSessionToolMessagePositions(gen6, "call-a");
  assert.deepEqual([...afterInsertTool], [1, 3, 7]);
  assert.deepEqual([...earlyTool], [1, 6], "retained tool answer is stable after insert fork");
});

test("ordinary appends copy neither positions nor tool-key maps, even for repeated same-tool appends", () => {
  // Count every whole-map copy the append path performs, for both indexes:
  // a subclassed global Map records the source size of any construction
  // that copies an existing map-like. Building fresh maps from entries is
  // not a copy of a previous index and is not counted. No timing involved.
  const RealMap = globalThis.Map;
  const copiedSizes = [];
  class CountingMap extends RealMap {
    constructor(source) {
      if (source && typeof source === "object" && typeof source.size === "number") {
        copiedSizes.push(source.size);
      }
      super(source);
    }
  }
  const toolRow = (id) => message(id, { role: "tool", toolCallId: "call-x", toolName: "Bash" });
  const measure = (filler, repeats) => {
    const rows = Array.from({ length: filler }, (_, index) => message(`row-${index}`));
    rows.push(toolRow("seed-tool"));
    getSessionMessageSnapshot(rows);
    let current = rows;
    copiedSizes.length = 0;
    globalThis.Map = CountingMap;
    try {
      for (let index = 0; index < repeats; index++) {
        current = registerSessionMessageAppend(current, [...current, toolRow(`rep-${index}`)]);
      }
    } finally {
      globalThis.Map = RealMap;
    }
    return { current, copied: [...copiedSizes] };
  };
  const small = measure(600, 8);
  const large = measure(2400, 8);
  assert.deepEqual(small.copied, [], "small-history appends copy no whole map");
  assert.deepEqual(large.copied, [], "large-history appends copy no whole map");
  // Repeated same-tool appends: latest answer has every position, the
  // retained seed answer still has only its own.
  assert.deepEqual(
    [...getSessionToolMessagePositions(large.current, "call-x")],
    Array.from({ length: 9 }, (_, index) => 2400 + index),
  );
});

test("batch replacements migrating one call off then back keep only the final positions", () => {
  // prev calls [call-a, undefined, undefined]; next [undefined, undefined, call-a].
  // Forking once per batch matters: re-cloning from the predecessor after the
  // first removal resurrects row 0.
  const toolRow = (id, toolCallId) => message(id, { role: "tool", toolCallId, toolName: "Bash" });
  const prev = [toolRow("r0", "call-a"), message("r1"), message("r2")];
  getSessionMessageSnapshot(prev);
  const next = prev.map((row, index) => (
    index === 0 ? { ...row, toolCallId: undefined } : index === 2 ? toolRow(row.id, "call-a") : row
  ));
  const registered = registerSessionMessageReplacements(prev, next, [0, 2]);
  assert.deepEqual([...getSessionToolMessagePositions(registered, "call-a")], [2]);
  assert.deepEqual([...getSessionToolMessagePositions(prev, "call-a")], [0], "predecessor answer unchanged");
  // Remove-last-then-add-new in the same batch: predecessor held only call-a@0.
  const migrated = prev.map((row, index) => (
    index === 0 ? { ...row, toolCallId: undefined } : index === 1 ? toolRow(row.id, "call-b") : row
  ));
  const registered2 = registerSessionMessageReplacements(prev, migrated, [0, 1]);
  assert.deepEqual([...getSessionToolMessagePositions(registered2, "call-a")], []);
  assert.deepEqual([...getSessionToolMessagePositions(registered2, "call-b")], [1]);
});

test("iterators created before lineage growth stay bounded to their generation", () => {
  const toolRow = (id, toolCallId) => message(id, { role: "tool", toolCallId, toolName: "Bash" });
  const gen0 = [message("u0"), toolRow("t1", "call-a"), message("m2")];
  const snapshot0 = getSessionMessageSnapshot(gen0);
  const tool0 = getSessionToolMessagePositions(gen0, "call-a");
  const positionsIterator = snapshot0.positions[Symbol.iterator]();
  const toolIterator = tool0[Symbol.iterator]();
  const gen1 = registerSessionMessageAppend(gen0, [...gen0, toolRow("a3", "call-a")]);
  const gen2 = registerSessionMessageAppend(gen1, [...gen1, message("a4")]);
  assert.deepEqual([...positionsIterator], [["u0", 0], ["t1", 1], ["m2", 2]]);
  assert.deepEqual([...toolIterator], [1]);
  assert.equal(snapshot0.positions.size, 3);
  assert.equal(getSessionMessageSnapshot(gen2).positions.size, 5);
  // Narrowed consumed contract: no collection emulation beyond the query API.
  assert.equal("keys" in snapshot0.positions, false);
  assert.equal("values" in snapshot0.positions, false);
  assert.equal("forEach" in snapshot0.positions, false);
  assert.equal(Array.isArray(tool0), false);
  assert.equal(tool0.length, undefined);
  assert.equal("push" in tool0, false);
  assert.equal(typeof tool0.find, "function", "find is part of the narrowed query contract");
  assert.equal(tool0.first(), 1);
  assert.equal(tool0.at(0), 1);
  assert.equal(tool0.at(1), undefined);
});
