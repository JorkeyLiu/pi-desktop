import type { HostProcess } from "../host-process";
import type { PersistenceOutbox } from "../persistence-outbox";

/**
 * The host method a compaction/rebuild capture reads its durable line from.
 * Mirrors `COMPACTION_SOURCE_METHOD` in `@pi-desktop/agent-runtime`'s
 * compaction-source module; spelled out here so this Electron-local fence
 * does not pull the agent runtime into the main-process wiring.
 */
export const COMPACTION_SOURCE_METHOD = "session.getCompactionSource";

/**
 * Enqueue promises still in flight, noted by the event-persistence owner at
 * the moment it calls `PersistenceOutbox.enqueue`.
 *
 * `waitForSession` alone cannot fence a capture: `enqueue` only pushes its
 * entry after `await loaded` (and possibly a queue-full flush), so an event
 * the main process has already received may not be in the outbox yet when the
 * fence snapshots it. The tracker closes that gap for writes still in flight;
 * settled outcomes are the outbox's own ledger (`failuresForSession`), which
 * the fence reads after the in-flight writes settle. A write is tracked only
 * while its promise is pending — settled writes leave nothing behind here.
 */
export type SessionEnqueueTracker = {
  /** Record an in-flight enqueue (its caller already error-logs a rejection). */
  note: (sessionId: string, write: Promise<void>) => void;
  /** The session's writes that have been noted and not yet settled. */
  pending: (sessionId: string) => Promise<void>[];
};

export function createSessionEnqueueTracker(): SessionEnqueueTracker {
  const pendingBySession = new Map<string, Set<Promise<void>>>();
  return {
    note(sessionId, write) {
      let pending = pendingBySession.get(sessionId);
      if (!pending) {
        pending = new Set();
        pendingBySession.set(sessionId, pending);
      }
      pending.add(write);
      const forget = () => {
        pending.delete(write);
        if (pending.size === 0) pendingBySession.delete(sessionId);
      };
      void write.then(forget, forget);
    },
    pending(sessionId) {
      const pending = pendingBySession.get(sessionId);
      return pending ? [...pending] : [];
    },
  };
}

export type CaptureFenceDependencies = {
  tracker: SessionEnqueueTracker;
  persistenceOutbox: PersistenceOutbox;
  /** The live host, for the outbox drain behind `waitForSession`. */
  getHost: () => HostProcess | null;
  /**
   * Wait until every envelope this process has already received for the
   * session has run through the announce chain (hydration included), i.e.
   * until `persistAgentEvent` has been called for each of them and their
   * enqueues are visible to the tracker.
   */
  drainSessionEvents: (sessionId: string) => Promise<void>;
};

/**
 * Wait until the history this process had already received for the session is
 * durable: announce drain first (so late persists are noted), then every
 * in-flight enqueue settled (a rejected enqueue fails the fence — its caller
 * already logged it, and the capture must not read around it), then the
 * outbox's own session fence, then the outbox's failure ledger. The ledger
 * entry for a key survives until a write under that key is acknowledged
 * durable, so a failure already reported to an earlier capture still refuses
 * this one; entries still queued report as `remaining`/`paused` above.
 *
 * Snapshot semantics, like `waitForSession` itself: only writes noted before
 * the fence runs are waited on. Events received after the capture request
 * reached this process are not this read's to include — excluding them keeps
 * the capture boundary where the request was made, and waiting for a stream
 * that never pauses would starve the read instead. Nothing is retried here.
 */
export async function fenceCaptureSource(
  sessionId: string,
  { tracker, persistenceOutbox, getHost, drainSessionEvents }: CaptureFenceDependencies,
): Promise<void> {
  await drainSessionEvents(sessionId);
  const pending = tracker.pending(sessionId);
  if (pending.length > 0) {
    const settled = await Promise.allSettled(pending);
    const rejected = settled.find((result) => result.status === "rejected");
    if (rejected) throw rejected.reason;
  }
  const fence = await persistenceOutbox.waitForSession(sessionId, getHost);
  if (fence.remaining > 0 || fence.failed > 0 || fence.paused) {
    throw new Error(
      `session ${sessionId} history is not durable (pending ${fence.remaining}, failed ${fence.failed}, paused ${fence.paused}); compaction capture refused`,
    );
  }
  const failures = persistenceOutbox.failuresForSession(sessionId);
  if (failures.length > 0) {
    throw new Error(
      `session ${sessionId} history is not durable (${failures.length} append(s) failed: ${failures.map((failure) => failure.key).join(", ")}); compaction capture refused`,
    );
  }
}

/**
 * The `SidecarHostLink` the Electron main process hands to its sidecar: the
 * real host link with exactly one method intercepted. A
 * `session.getCompactionSource` call first fences the session's persistence
 * (see `fenceCaptureSource`) and only then reads; every other method passes
 * through untouched, so the protocol and the host-runtime public API are
 * unchanged. The wrapper is rebuilt for each host generation by the caller,
 * which keeps the fence in force across host restarts.
 */
export function wrapHostForCapture(
  host: HostProcess,
  dependencies: CaptureFenceDependencies,
): {
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>;
  onNotification: HostProcess["onNotification"];
  onExit: HostProcess["onExit"];
} {
  return {
    async call<T = unknown>(method: string, params?: unknown): Promise<T> {
      if (method !== COMPACTION_SOURCE_METHOD) return host.call<T>(method, params);
      const sessionId =
        params && typeof params === "object"
          ? (params as { sessionId?: unknown }).sessionId
          : undefined;
      if (typeof sessionId !== "string" || !sessionId) {
        throw new Error(
          "session.getCompactionSource without a sessionId; capture refused without a persistence fence",
        );
      }
      await fenceCaptureSource(sessionId, dependencies);
      return host.call<T>(method, params);
    },
    onNotification: (handler) => host.onNotification(handler),
    onExit: (handler) => host.onExit(handler),
  };
}
