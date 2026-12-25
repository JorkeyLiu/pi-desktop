import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PersistenceOutbox } from "../electron/main/persistence-outbox.ts";
import {
  createSessionEnqueueTracker,
  wrapHostForCapture,
} from "../electron/main/runtime/capture-fence.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

// A fake host-core: appendMessage is gated by the test, capture reads are
// recorded, everything else passes through. This is the real outbox drain
// writing to it, not a mock of the unit under test.
function fakeHost({ appendGate, onAppend, onCapture } = {}) {
  const appended = [];
  return {
    appended,
    isAvailable: () => true,
    async call(method, params) {
      if (method === "session.appendMessage") {
        if (appendGate) await appendGate.promise;
        appended.push(params.message);
        onAppend?.(params.message);
        return {};
      }
      if (method === "session.getCompactionSource") {
        onCapture?.(params);
        return { messages: [...appended] };
      }
      return { ok: true, method };
    },
    onNotification: () => () => undefined,
    onExit: () => () => undefined,
  };
}

async function setup(t, hostOptions) {
  const dir = await mkdtemp(join(tmpdir(), "pi-capture-fence-"));
  const outbox = new PersistenceOutbox(dir, () => undefined);
  t.after(() => outbox.dispose());
  const tracker = createSessionEnqueueTracker();
  let currentHost = null;
  return {
    outbox,
    tracker,
    setHost: (host) => { currentHost = host; },
    wrap: (host, drainSessionEvents = async () => undefined) =>
      wrapHostForCapture(host, {
        tracker,
        persistenceOutbox: outbox,
        getHost: () => currentHost,
        drainSessionEvents,
      }),
    enqueue: (sessionId, id, host) => {
      const write = outbox.enqueue(
        { key: `message:${sessionId}:${id}`, sessionId, message: { id, role: "assistant", content: "hi" } },
        () => host,
      );
      tracker.note(sessionId, write);
      return write;
    },
  };
}

test("capture waits for a delayed enqueue+append before reading the source", async (t) => {
  const appendGate = deferred();
  const order = [];
  const host = fakeHost({
    appendGate,
    onAppend: () => order.push("append"),
    onCapture: () => order.push("capture"),
  });
  const { outbox, tracker, setHost, wrap, enqueue } = await setup(t, host);
  setHost(host);
  enqueue("s1", "m1", host);
  const linked = wrap(host);
  const capture = linked.call("session.getCompactionSource", { sessionId: "s1" });
  // Let enqueue/persist/drain run until the append is parked on the gate.
  for (let i = 0; i < 50 && order.length === 0; i++) await tick();
  assert.deepEqual(order, [], "capture read must not happen while the append is delayed");
  appendGate.resolve();
  const source = await capture;
  assert.deepEqual(order, ["append", "capture"]);
  assert.deepEqual(source.messages.map((m) => m.id), ["m1"]);
  assert.equal(tracker.pending("s1").length, 0);
  assert.equal(outbox.size(), 0);
});

test("capture proceeds immediately when nothing is queued, and other methods pass through", async (t) => {
  const host = fakeHost({});
  const { setHost, wrap } = await setup(t, host);
  setHost(host);
  const linked = wrap(host);
  const source = await linked.call("session.getCompactionSource", { sessionId: "empty" });
  assert.deepEqual(source, { messages: [] });
  const other = await linked.call("session.get", { id: "empty" });
  assert.deepEqual(other, { ok: true, method: "session.get" });
});

test("capture is blocked (and the host never read) when the append cannot drain", async (t) => {
  const host = fakeHost({});
  const { outbox, setHost, wrap, enqueue } = await setup(t, host);
  // No live host for the outbox drain: the entry stays queued.
  await enqueue("s1", "m1", null);
  assert.equal(outbox.size(), 1);
  let captured = false;
  const capturingHost = fakeHost({ onCapture: () => { captured = true; } });
  setHost(capturingHost);
  // The enqueue's own flush used a null host, but the capture fence drains
  // through the live one now; keep the head unwritable so the blocked
  // outcome is the fence's refusal, not a later successful drain.
  capturingHost.isAvailable = () => false;
  await assert.rejects(
    wrap(capturingHost).call("session.getCompactionSource", { sessionId: "s1" }),
    /not durable/,
  );
  assert.equal(captured, false);
});

test("capture is blocked when the append is quarantined as failed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-capture-fence-"));
  const outbox = new PersistenceOutbox(dir, () => undefined);
  t.after(() => outbox.dispose());
  const tracker = createSessionEnqueueTracker();
  const host = {
    isAvailable: () => true,
    async call(method) {
      if (method === "session.appendMessage") {
        throw Object.assign(new Error("bad payload"), { errorCode: "INVALID_PARAMS" });
      }
      return {};
    },
    onNotification: () => () => undefined,
    onExit: () => () => undefined,
  };
  let captured = false;
  const capturingHost = fakeHost({ onCapture: () => { captured = true; } });
  const write = outbox.enqueue(
    { key: "message:s1:m1", sessionId: "s1", message: { id: "m1" } },
    () => host,
  );
  tracker.note("s1", write);
  await assert.rejects(
    wrapHostForCapture(capturingHost, {
      tracker,
      persistenceOutbox: outbox,
      getHost: () => capturingHost,
      drainSessionEvents: async () => undefined,
    }).call("session.getCompactionSource", { sessionId: "s1" }),
    /not durable/,
  );
  assert.equal(captured, false);
});

test("capture waits for events still draining through the announce chain", async (t) => {
  // Simulates the real order owner: persistAgentEvent (and its enqueue note)
  // runs only after the per-session announce chain drains. The capture must
  // not snapshot the tracker before that drain completes.
  const appendGate = deferred();
  const order = [];
  const host = fakeHost({
    appendGate,
    onAppend: () => order.push("append"),
    onCapture: () => order.push("capture"),
  });
  const ctx = await setup(t, host);
  ctx.setHost(host);
  const announceGate = deferred();
  let announced = false;
  const drainSessionEvents = async () => {
    await announceGate.promise;
    if (!announced) {
      announced = true;
      ctx.enqueue("s1", "m1", host);
    }
  };
  const linked = ctx.wrap(host, drainSessionEvents);
  const capture = linked.call("session.getCompactionSource", { sessionId: "s1" });
  for (let i = 0; i < 20; i++) await tick();
  assert.deepEqual(order, [], "capture must wait for the announce drain");
  announceGate.resolve();
  for (let i = 0; i < 50 && order.length === 0; i++) await tick();
  assert.deepEqual(order, [], "capture must then wait for the append itself");
  appendGate.resolve();
  await capture;
  assert.deepEqual(order, ["append", "capture"]);
});

test("a rejected enqueue blocks capture instead of reading an incomplete source", async (t) => {
  const host = fakeHost({});
  const ctx = await setup(t, host);
  ctx.setHost(host);
  ctx.outbox.dispose();
  const write = ctx.outbox.enqueue(
    { key: "message:s1:m1", sessionId: "s1", message: { id: "m1" } },
    () => host,
  );
  ctx.tracker.note("s1", write);
  let captured = false;
  const capturingHost = fakeHost({ onCapture: () => { captured = true; } });
  await assert.rejects(
    ctx.wrap(capturingHost).call("session.getCompactionSource", { sessionId: "s1" }),
    /disposed/,
  );
  assert.equal(captured, false);
});

test("host restart keeps the fence: the replacement host link is still gated", async (t) => {
  const appendGate = deferred();
  const order = [];
  const host1 = fakeHost({ onCapture: () => order.push("capture-host1") });
  const host2 = fakeHost({
    appendGate,
    onAppend: () => order.push("append-host2"),
    onCapture: () => order.push("capture-host2"),
  });
  const ctx = await setup(t, host2);
  ctx.enqueue("s1", "m1", host2);
  ctx.setHost(host2);
  const capture = ctx.wrap(host2).call("session.getCompactionSource", { sessionId: "s1" });
  for (let i = 0; i < 50 && order.length === 0; i++) await tick();
  assert.deepEqual(order, [], "replacement host must not be read before the append lands");
  appendGate.resolve();
  await capture;
  assert.deepEqual(order, ["append-host2", "capture-host2"]);
  // The dead generation's link is never consulted by the new wrapper.
  assert.ok(!order.includes("capture-host1"));
});

test("F2 red: a second capture still refuses after a rejected enqueue was already reported once", async (t) => {
  // Outcome owner is the outbox: the same key keeps failing new captures
  // until that key is durably superseded — not only the capture that
  // happened to race the rejection.
  const dir = await mkdtemp(join(tmpdir(), "pi-capture-fence-"));
  const outbox = new PersistenceOutbox(dir, () => undefined);
  t.after(() => outbox.dispose());
  const tracker = createSessionEnqueueTracker();
  let captured = false;
  const host = fakeHost({ onCapture: () => { captured = true; } });
  const linked = wrapHostForCapture(host, {
    tracker, persistenceOutbox: outbox, getHost: () => host,
    drainSessionEvents: async () => undefined,
  });
  outbox.dispose();
  const write = outbox.enqueue(
    { key: "message:s1:m1", sessionId: "s1", message: { id: "m1" } }, () => host,
  );
  tracker.note("s1", write);
  await assert.rejects(write, /disposed/);
  await assert.rejects(
    linked.call("session.getCompactionSource", { sessionId: "s1" }), /not durable/);
  assert.equal(captured, false);
  // Second capture, long after the rejection settled: still refused.
  await assert.rejects(
    linked.call("session.getCompactionSource", { sessionId: "s1" }), /not durable/);
  assert.equal(captured, false);
});

test("F3 red: same key later written successfully clears the failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-capture-fence-"));
  const outbox = new PersistenceOutbox(dir, () => undefined);
  t.after(() => outbox.dispose());
  const tracker = createSessionEnqueueTracker();
  let mode = "invalid";
  const appended = [];
  const host = {
    isAvailable: () => true,
    async call(method, params) {
      if (method === "session.appendMessage") {
        if (mode === "invalid") {
          throw Object.assign(new Error("bad payload"), { errorCode: "INVALID_PARAMS" });
        }
        appended.push(params.message);
        return {};
      }
      if (method === "session.getCompactionSource") return { messages: [...appended] };
      return {};
    },
    onNotification: () => () => undefined,
    onExit: () => () => undefined,
  };
  const linked = wrapHostForCapture(host, {
    tracker, persistenceOutbox: outbox, getHost: () => host,
    drainSessionEvents: async () => undefined,
  });
  const first = outbox.enqueue(
    { key: "message:s1:m1", sessionId: "s1", message: { id: "m1", content: "v1" } }, () => host);
  tracker.note("s1", first);
  await assert.rejects(
    linked.call("session.getCompactionSource", { sessionId: "s1" }), /not durable/);
  // Same key, now writable: the append lands durably and supersedes the failure.
  mode = "ok";
  const second = outbox.enqueue(
    { key: "message:s1:m1", sessionId: "s1", message: { id: "m1", content: "v1" } }, () => host);
  tracker.note("s1", second);
  await second;
  const source = await linked.call("session.getCompactionSource", { sessionId: "s1" });
  assert.deepEqual(source.messages.map((m) => m.id), ["m1"]);
});

test("F1 red: successful writes never captured still leave nothing tracked", async (t) => {
  const host = fakeHost({});
  const ctx = await setup(t, host);
  ctx.setHost(host);
  for (let i = 0; i < 50; i++) await ctx.enqueue("s1", `m${i}`, host);
  for (let i = 0; i < 20; i++) await tick();
  assert.equal(ctx.outbox.size(), 0);
  // White-box: no per-key ledger may be retained for rows that succeeded —
  // the fence's own outcome must not need a tracked-key surface at all.
  assert.equal(ctx.tracker.snapshotKeys?.("s1"), undefined);
});

test("poison-dropped append refuses every capture until the session is dropped", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-capture-fence-"));
  const outbox = new PersistenceOutbox(dir, () => undefined);
  t.after(() => outbox.dispose());
  const tracker = createSessionEnqueueTracker();
  let captured = false;
  const host = {
    isAvailable: () => true,
    async call(method) {
      if (method === "session.appendMessage") throw new Error("PERMISSION_DENIED: provenance");
      if (method === "session.getCompactionSource") { captured = true; return { messages: [] }; }
      return {};
    },
    onNotification: () => () => undefined,
    onExit: () => () => undefined,
  };
  const linked = wrapHostForCapture(host, {
    tracker, persistenceOutbox: outbox, getHost: () => host,
    drainSessionEvents: async () => undefined,
  });
  const write = outbox.enqueue(
    { key: "message:s1:m1", sessionId: "s1", message: { id: "m1" } }, () => host);
  tracker.note("s1", write);
  await write;
  for (let i = 0; i < 20 && outbox.size() > 0; i++) await tick();
  assert.equal(outbox.size(), 0);
  await assert.rejects(linked.call("session.getCompactionSource", { sessionId: "s1" }), /not durable/);
  await assert.rejects(linked.call("session.getCompactionSource", { sessionId: "s1" }), /not durable/);
  assert.equal(captured, false);
  // Deleting the session drops its failure ledger with it (D318).
  await outbox.dropSession("s1");
  const source = await linked.call("session.getCompactionSource", { sessionId: "s1" });
  assert.deepEqual(source, { messages: [] });
  assert.equal(captured, true);
});

test("a failure outlives dead-letter eviction: evicting the letter does not allow the read", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-capture-fence-"));
  const outbox = new PersistenceOutbox(dir, () => undefined, { maxDeadLetters: 1 });
  t.after(() => outbox.dispose());
  const tracker = createSessionEnqueueTracker();
  const host = {
    isAvailable: () => true,
    async call(method) {
      if (method === "session.appendMessage") {
        throw Object.assign(new Error("bad payload"), { errorCode: "INVALID_PARAMS" });
      }
      return {};
    },
    onNotification: () => () => undefined,
    onExit: () => () => undefined,
  };
  let captured = false;
  const capturingHost = fakeHost({ onCapture: () => { captured = true; } });
  const linked = wrapHostForCapture(capturingHost, {
    tracker, persistenceOutbox: outbox, getHost: () => host,
    drainSessionEvents: async () => undefined,
  });
  for (const id of ["m1", "m2"]) {
    const write = outbox.enqueue(
      { key: `message:s1:${id}`, sessionId: "s1", message: { id } }, () => host);
    tracker.note("s1", write);
    await write;
    for (let i = 0; i < 20 && outbox.size() > 0; i++) await tick();
  }
  // m1's dead letter was evicted by m2 (cap 1); its row is still missing.
  await assert.rejects(
    linked.call("session.getCompactionSource", { sessionId: "s1" }), /not durable/);
  assert.equal(captured, false);
});
