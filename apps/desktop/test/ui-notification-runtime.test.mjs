/**
 * The UI notification scheduler in isolation, over a real zustand vanilla
 * store with a manual frame clock: raw state and raw subscribers stay
 * synchronous, UI subscribers coalesce to one latest delivery per frame,
 * and the last unsubscribe disconnects and cancels. The fallback clock
 * (no rAF) uses the same 16ms timer as the stream frame batcher.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createStore } = await import("zustand/vanilla");
const { create } = await import("zustand");
const {
  createUiNotificationScheduler,
  bindStoreToUiNotifications,
  globalFrameClock,
} = await import("../src/stores/runtime/ui-notification-runtime.ts");

function manualClock() {
  const queue = new Map();
  let seq = 0;
  return {
    schedule(callback) {
      const id = (seq += 1);
      queue.set(id, callback);
      return id;
    },
    cancel(id) {
      queue.delete(id);
    },
    runFrame() {
      const callbacks = [...queue.values()];
      queue.clear();
      callbacks.forEach((cb) => cb());
    },
    get size() {
      return queue.size;
    },
  };
}

test("multiple raw sets coalesce into one latest UI delivery per frame", () => {
  const store = createStore(() => ({ n: 0 }));
  const clock = manualClock();
  const scheduler = createUiNotificationScheduler(store, clock);

  const rawSeen = [];
  store.subscribe((s) => rawSeen.push(s.n));
  const uiSeen = [];
  const off = scheduler.subscribe((s) => uiSeen.push(s.n));

  store.setState({ n: 1 });
  store.setState({ n: 2 });
  store.setState({ n: 3 });

  assert.deepEqual(rawSeen, [1, 2, 3], "raw subscribers fire per set, synchronously");
  assert.deepEqual(uiSeen, [], "UI subscribers wait for the frame");
  assert.equal(store.getState().n, 3, "raw state is readable immediately");
  assert.equal(clock.size, 1, "at most one pending notification");
  assert.equal(scheduler.hasPendingNotification, true);
  assert.equal(scheduler.isConnectedToSource, true);

  clock.runFrame();
  assert.deepEqual(uiSeen, [3], "one delivery with the latest snapshot");
  assert.equal(scheduler.hasPendingNotification, false);
  off();
});

test("the last unsubscribe cancels the pending frame and disconnects", () => {
  const store = createStore(() => ({ n: 0 }));
  const clock = manualClock();
  const scheduler = createUiNotificationScheduler(store, clock);

  const seen = [];
  const offA = scheduler.subscribe((s) => seen.push(["a", s.n]));
  const offB = scheduler.subscribe((s) => seen.push(["b", s.n]));
  store.setState({ n: 1 });
  assert.equal(clock.size, 1);

  offA();
  assert.equal(scheduler.isConnectedToSource, true, "still connected while a subscriber remains");
  assert.equal(clock.size, 1, "pending frame survives a non-last unsubscribe");

  offB();
  assert.equal(scheduler.subscriberCount, 0);
  assert.equal(scheduler.hasPendingNotification, false);
  assert.equal(scheduler.isConnectedToSource, false, "source listener disconnected");
  assert.equal(clock.size, 0, "pending frame handle cancelled");

  store.setState({ n: 2 });
  assert.equal(clock.size, 0, "no scheduling while disconnected");
  clock.runFrame();
  assert.deepEqual(seen, []);

  // Resubscription reconnects and delivers the latest state on the next frame.
  const offC = scheduler.subscribe((s) => seen.push(["c", s.n]));
  assert.equal(scheduler.isConnectedToSource, true);
  store.setState({ n: 3 });
  clock.runFrame();
  assert.deepEqual(seen, [["c", 3]]);
  offC();
  offC();
  assert.equal(scheduler.isConnectedToSource, false, "double unsubscribe is a no-op");
});

test("a raw set during UI delivery schedules the next frame, never recurses", () => {
  const store = createStore(() => ({ n: 0 }));
  const clock = manualClock();
  const scheduler = createUiNotificationScheduler(store, clock);

  const seen = [];
  let reentered = false;
  const off = scheduler.subscribe((s) => {
    seen.push(s.n);
    if (!reentered) {
      reentered = true;
      store.setState({ n: s.n + 10 });
    }
  });

  store.setState({ n: 1 });
  clock.runFrame();
  assert.deepEqual(seen, [1]);
  assert.equal(scheduler.hasPendingNotification, true, "reentrant set queued one more frame");
  clock.runFrame();
  assert.deepEqual(seen, [1, 11]);
  assert.equal(scheduler.hasPendingNotification, false);
  off();
});

test("without requestAnimationFrame the global clock falls back to a 16ms timer", () => {
  const store = createStore(() => ({ n: 0 }));
  const scheduler = createUiNotificationScheduler(store, globalFrameClock);

  const originalRaf = globalThis.requestAnimationFrame;
  const originalSetTimeout = globalThis.setTimeout;
  const originalClearTimeout = globalThis.clearTimeout;
  const timers = new Map();
  let seq = 0;
  delete globalThis.requestAnimationFrame;
  globalThis.setTimeout = (cb, ms) => {
    const id = (seq += 1);
    timers.set(id, { cb, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => timers.delete(id);
  try {
    const seen = [];
    const off = scheduler.subscribe((s) => seen.push(s.n));
    store.setState({ n: 1 });
    store.setState({ n: 2 });
    assert.equal(timers.size, 1, "one pending timer");
    assert.equal([...timers.values()][0].ms, 16, "16ms fallback, matching the stream batcher");
    [...timers.values()].forEach(({ cb }) => cb());
    assert.deepEqual(seen, [2]);
    off();
  } finally {
    if (originalRaf) globalThis.requestAnimationFrame = originalRaf;
    globalThis.setTimeout = originalSetTimeout;
    globalThis.clearTimeout = originalClearTimeout;
  }
});

test("the global clock cancels a pending rAF handle on teardown", () => {
  const store = createStore(() => ({ n: 0 }));
  const scheduler = createUiNotificationScheduler(store, globalFrameClock);

  const originalRaf = globalThis.requestAnimationFrame;
  const originalCancel = globalThis.cancelAnimationFrame;
  const frames = new Map();
  const cancelled = [];
  let seq = 0;
  globalThis.requestAnimationFrame = (cb) => {
    const id = (seq += 1);
    frames.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    cancelled.push(id);
    frames.delete(id);
  };
  try {
    const off = scheduler.subscribe(() => {});
    store.setState({ n: 1 });
    assert.equal(frames.size, 1);
    off();
    assert.deepEqual(cancelled, [1], "cancelAnimationFrame receives the pending handle");
    assert.equal(frames.size, 0);
  } finally {
    if (originalRaf) globalThis.requestAnimationFrame = originalRaf;
    else delete globalThis.requestAnimationFrame;
    if (originalCancel) globalThis.cancelAnimationFrame = originalCancel;
    else delete globalThis.cancelAnimationFrame;
  }
});

test("bindStoreToUiNotifications keeps the raw static primitives", () => {
  const raw = create(() => ({ n: 0 }));
  const bound = bindStoreToUiNotifications(raw, manualClock());

  assert.equal(bound.getState, raw.getState);
  assert.equal(bound.setState, raw.setState);
  assert.equal(bound.getInitialState, raw.getInitialState);
  assert.equal(bound.subscribe, raw.subscribe, "programmatic subscribe stays raw/synchronous");
  assert.equal(bound.getInitialState().n, 0);

  let calls = 0;
  const off = bound.subscribe(() => {
    calls += 1;
  });
  bound.setState({ n: 1 });
  bound.setState({ n: 2 });
  assert.equal(calls, 2, "static subscribe fires per set, not per frame");
  assert.equal(bound.getState().n, 2);
  off();
});
