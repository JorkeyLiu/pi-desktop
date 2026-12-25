import { useStore } from "zustand";
import type { UseBoundStore } from "zustand/react";
import type { StoreApi } from "zustand/vanilla";

/**
 * The UI notification boundary for a zustand store.
 *
 * The raw store stays the single authority: `getState`/`setState` and
 * programmatic `subscribe` listeners keep their synchronous semantics, so
 * business observers (including the app store's own derived-state
 * subscribers) run during the `set` that produced them, nested sets
 * included. Only React's `useSyncExternalStore` subscription is coalesced:
 * while at least one UI subscriber exists, the scheduler listens to the raw
 * store and publishes at most one pending notification per frame. The
 * notified snapshot is always read back through the raw `getState` at
 * delivery time, and `getSnapshot` on the bound hook reads the raw store
 * directly, so a mount (or any render) between raw sets never sees a stale
 * value. No snapshot copy of the data is kept; the only retained reference
 * is the previously delivered state object, passed as the listener's
 * `previousState` argument for API compatibility.
 */

export interface FrameClock {
  schedule(callback: () => void): unknown;
  cancel(handle: unknown): void;
}

type GlobalFrameHandle =
  | { kind: "raf"; id: number }
  | { kind: "timeout"; id: ReturnType<typeof setTimeout> };

/**
 * The renderer's frame clock: `requestAnimationFrame` when available, the
 * 16ms timer the stream frame batcher falls back to otherwise. The choice
 * is made per schedule, so a runtime that gains or loses `rAF` (hidden
 * window, headless renderer) is honored at the next publication.
 */
export const globalFrameClock: FrameClock = {
  schedule(callback) {
    if (typeof globalThis.requestAnimationFrame === "function") {
      const handle: GlobalFrameHandle = {
        kind: "raf",
        id: globalThis.requestAnimationFrame(() => callback()),
      };
      return handle;
    }
    const handle: GlobalFrameHandle = {
      kind: "timeout",
      id: globalThis.setTimeout(callback, 16),
    };
    return handle;
  },
  cancel(handle) {
    const token = handle as GlobalFrameHandle;
    if (token.kind === "raf") {
      globalThis.cancelAnimationFrame?.(token.id);
    } else {
      globalThis.clearTimeout(token.id);
    }
  },
};

export interface UiNotificationScheduler<T> {
  subscribe: StoreApi<T>["subscribe"];
  readonly subscriberCount: number;
  readonly hasPendingNotification: boolean;
  readonly isConnectedToSource: boolean;
}

/**
 * Coalesces raw store publications into one UI notification per frame.
 *
 * The scheduler connects to the raw store only while UI subscribers exist:
 * the first subscription connects, the last unsubscribe disconnects and
 * cancels any pending frame handle. Reentrant raw sets during delivery
 * schedule the next frame; they never recurse into listeners.
 */
export function createUiNotificationScheduler<T>(
  source: Pick<StoreApi<T>, "getState" | "subscribe">,
  clock: FrameClock = globalFrameClock,
): UiNotificationScheduler<T> {
  const listeners = new Set<Parameters<StoreApi<T>["subscribe"]>[0]>();
  let disconnectSource: (() => void) | null = null;
  let pendingHandle: unknown = null;
  let lastDeliveredState: T | null = null;

  const cancelPending = () => {
    if (pendingHandle === null) return;
    clock.cancel(pendingHandle);
    pendingHandle = null;
  };

  const flush = () => {
    pendingHandle = null;
    if (listeners.size === 0) return;
    const state = source.getState();
    const previous = lastDeliveredState ?? state;
    lastDeliveredState = state;
    for (const listener of [...listeners]) {
      if (!listeners.has(listener)) continue;
      listener(state, previous);
    }
  };

  const onSourceChange = () => {
    if (pendingHandle !== null) return;
    pendingHandle = clock.schedule(flush);
  };

  const subscribe: StoreApi<T>["subscribe"] = (listener) => {
    listeners.add(listener);
    if (disconnectSource === null) {
      disconnectSource = source.subscribe(onSourceChange);
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (!listeners.delete(listener)) return;
      if (listeners.size === 0) {
        cancelPending();
        disconnectSource?.();
        disconnectSource = null;
        lastDeliveredState = null;
      }
    };
  };

  return {
    subscribe,
    get subscriberCount() {
      return listeners.size;
    },
    get hasPendingNotification() {
      return pendingHandle !== null;
    },
    get isConnectedToSource() {
      return disconnectSource !== null;
    },
  };
}

/**
 * A `StoreApi` view of the raw store whose reads and writes are the raw
 * store's own, but whose `subscribe` is the coalescing UI subscription.
 * This is the api handed to zustand's `useStore`, so React subscribes
 * through the scheduler while `getSnapshot` still reads raw state.
 */
export function createUiStoreApi<T>(
  source: StoreApi<T>,
  scheduler: UiNotificationScheduler<T>,
): StoreApi<T> {
  return {
    getState: source.getState,
    setState: source.setState,
    getInitialState: source.getInitialState,
    subscribe: scheduler.subscribe,
  };
}

/**
 * Rebinds a bound zustand hook so hook calls subscribe through the UI
 * scheduler, while every static primitive on the returned hook
 * (`getState`, `setState`, `getInitialState`, and the programmatic
 * `subscribe`) remains the raw store's own, copied from the source bound
 * store. The selector API is zustand's `useStore` over the same store.
 */
export function bindStoreToUiNotifications<T>(
  boundStore: UseBoundStore<StoreApi<T>>,
  clock: FrameClock = globalFrameClock,
): UseBoundStore<StoreApi<T>> {
  const scheduler = createUiNotificationScheduler(boundStore, clock);
  const uiApi = createUiStoreApi(boundStore, scheduler);
  const identity = (state: T): T => state;
  const useUiBoundStore = ((selector?: (state: T) => unknown) =>
    useStore(uiApi, selector ?? identity)) as UseBoundStore<StoreApi<T>>;
  return Object.assign(useUiBoundStore, boundStore);
}
