import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { createEventsSlice } = await import("../src/stores/slices/events-slice.ts");
const { getSessionMessageSnapshot, getSessionToolMessagePositions } =
  await import("../src/lib/session-transcript-updates.ts");
const { getTranscriptProjection } = await import("../src/lib/transcript-projection.ts");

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
  assert.deepEqual(getSessionToolMessagePositions(h.get().messages, "live-call"), [10_000]);
  const nonTailBlocksKept = after.blocks.slice(0, -1).every((block, index) => block === source.blocks[index]);
  assert.ok(nonTailBlocksKept, "untouched blocks are reused");
  const projected = getTranscriptProjection(h.get().messages);
  assert.equal(projected.entries.length, before.entries.length);
  const reused = projected.entries.filter((entry, index) => entry === before.entries[index]).length;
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
  assert.deepEqual(getSessionToolMessagePositions(messages, "call"), [0, 2, 3]);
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
  assert.deepEqual(getSessionToolMessagePositions(h.get().messages, "late-call"), [2]);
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
  assert.deepEqual(getSessionToolMessagePositions(h.get().messages, "wait-call"), [2]);
  const projected = getTranscriptProjection(h.get().messages);
  assert.ok(
    projected.visible.some((row) => row.id === "wait-call"),
    "the inserted completion is visible in the projection",
  );
}));
