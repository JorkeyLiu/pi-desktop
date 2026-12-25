import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { HostProcess } from "./host-process";

type MessageAppend = {
  key: string;
  sessionId: string;
  message?: unknown;
  usage?: unknown;
  turnId?: string;
};

/**
 * An append the outbox gave up on. The payload is kept verbatim so a user (or
 * a later build) can replay it by hand; quarantined appends are never replayed
 * automatically.
 */
type QuarantinedAppend = MessageAppend & {
  quarantinedAt: string;
  reason: string;
};

type OutboxLogger = (level: "warn" | "error", message: string, data?: unknown) => void;

/**
 * One append this outbox could not make durable, by key. Recorded at the
 * outcome point (enqueue refused, or the drain dropped/quarantined the row),
 * kept until an append under the same key is acknowledged written, and
 * independent of the bounded dead-letter retention: evicting a dead letter
 * never makes its missing row readable again.
 */
export type FailedAppend = {
  sessionId: string;
  key: string;
  reason: string;
};

type OutboxOptions = {
  /** Current time in ms; a test seam for the retry backoff. */
  now?: () => number;
  /** Quarantined appends retained on disk, oldest discarded first. */
  maxDeadLetters?: number;
  /** Timer seam: the retry is scheduled by the outbox itself, not by a caller. */
  setTimer?: (callback: () => void, delayMs: number) => OutboxTimer;
  /** Timer seam matching `setTimer`. */
  clearTimer?: (handle: OutboxTimer) => void;
};

/** An opaque scheduled retry, owned and cleared by this outbox alone. */
type OutboxTimer = ReturnType<typeof setTimeout>;

/**
 * How one session-scoped read fence ended: the appends that session had queued
 * when the fence started, and whether the host paused the drain before they
 * were written. A reader reports a `remaining` count instead of hiding it.
 */
export type OutboxFence = {
  /** The session's appends that are still queued after the fence waited. */
  remaining: number;
  /** True when the drain paused on the host before the snapshot was written. */
  paused: boolean;
  /** Snapshot appends the host refused into the dead letters during the wait. */
  failed: number;
};

/** Why one drain pass stopped. */
type FlushEnd = "empty" | "paused" | "fenced";

/** A waiting session fence and its queue snapshot. */
type SessionFence = {
  keys: ReadonlySet<string>;
  /** A pass already stopped for this fence, so the next one continues. */
  consumed: boolean;
};
const MAX_ENTRIES = 1024;
/**
 * Consecutive unclassified failures allowed on one queued head before it is
 * quarantined. Bounded so an append the host rejects forever cannot starve
 * every later append from every session (#1560).
 */
const MAX_TRANSIENT_ATTEMPTS = 5;
/** First backoff step before the same head is retried; doubles per attempt. */
const RETRY_BACKOFF_MS = 5_000;
/** Upper bound for one backoff step. */
const MAX_RETRY_BACKOFF_MS = 60_000;
/** Quarantined appends retained for manual recovery. */
const MAX_DEAD_LETTERS = 256;

/**
 * Keeps transcript appends away from a dead host pipe. The file is an
 * application-owned outbox, while SQLite remains exclusively host-owned.
 * Message ids make replay idempotent after a host restart.
 */
export class PersistenceOutbox {
  private readonly path: string;
  private readonly tempPath: string;
  private readonly deadLetterPath: string;
  private readonly tempDeadLetterPath: string;
  private readonly logger: OutboxLogger;
  private readonly now: () => number;
  private readonly maxDeadLetters: number;
  private entries: MessageAppend[] = [];
  private deadLetters: QuarantinedAppend[] = [];
  /** Per-key write failures awaiting a durable supersede under the same key. */
  private failedAppends: FailedAppend[] = [];
  private flushing: Promise<FlushEnd> | null = null;
  private persistChain = Promise.resolve();
  private fence: SessionFence | null = null;
  /** Session fences run one at a time, in arrival order. */
  private fenceQueue: Promise<unknown> = Promise.resolve();
  private headRetry: {
    entry: MessageAppend;
    attempts: number;
    nextAttemptAt: number;
    host: HostProcess;
  } | null = null;
  private readonly setTimer: (callback: () => void, delayMs: number) => OutboxTimer;
  private readonly clearTimer: (handle: OutboxTimer) => void;
  /** The one owned retry timer; `null` when no transient retry is pending. */
  private retryTimer: OutboxTimer | null = null;
  /** Shutdown closed this outbox; it never schedules work or reports success. */
  private disposed = false;
  private readonly loaded: Promise<void>;

  constructor(dataDir: string, logger: OutboxLogger, options: OutboxOptions = {}) {
    this.path = join(dataDir, "session-message-outbox.json");
    this.tempPath = `${this.path}.tmp`;
    this.deadLetterPath = join(dataDir, "session-message-outbox.dead-letter.json");
    this.tempDeadLetterPath = `${this.deadLetterPath}.tmp`;
    this.logger = logger;
    this.now = options.now ?? Date.now;
    this.maxDeadLetters = options.maxDeadLetters ?? MAX_DEAD_LETTERS;
    this.setTimer = options.setTimer ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));
    this.loaded = this.load();
  }

  async enqueue(
    entry: MessageAppend,
    getHost: () => HostProcess | null,
  ): Promise<void> {
    await this.loaded;
    // Shutdown already closed this outbox: accepting the append would queue a
    // row nothing will drain and report a write that never happened.
    if (this.disposed) {
      this.noteAppendFailed(entry, new Error("session persistence outbox is disposed"));
      throw new Error("session persistence outbox is disposed");
    }
    const existing = this.entries.findIndex((item) => item.key === entry.key);
    if (existing >= 0) this.entries[existing] = entry;
    else {
      if (this.entries.length >= MAX_ENTRIES) await this.flush(getHost);
      if (this.entries.length >= MAX_ENTRIES) {
        this.logger("error", "session persistence outbox is full", {
          key: entry.key,
          sessionId: entry.sessionId,
          size: this.entries.length,
          max: MAX_ENTRIES,
        });
        this.noteAppendFailed(entry, new Error("session persistence outbox is full"));
        throw new Error("session persistence outbox is full");
      }
      this.entries.push(entry);
    }
    await this.persist();
    void this.flush(getHost);
  }

  async flush(getHost: () => HostProcess | null): Promise<void> {
    await this.loaded;
    // A disposed outbox is not a drained queue: report nothing as written and
    // leave the durable file for the next launch to drain.
    if (this.disposed) return;
    // A session fence may end a drain pass before the queue is empty; a caller
    // that asked for the whole queue keeps draining what the pass left behind.
    let end: FlushEnd;
    do {
      end = await this.drain(getHost);
    } while (end === "fenced");
  }

  /**
   * Stop scheduling retries for this outbox. Shutdown calls this after its
   * final flush so no timer outlives the window or the host it was waiting on;
   * a later enqueue is refused instead of queuing a row nothing will write.
   */
  dispose(): void {
    this.disposed = true;
    this.clearRetryTimer();
  }

  /**
   * Wait until the appends one session already had queued have been written.
   *
   * A scoped transcript read needs its own session's rows on disk, not the
   * whole application queue: this fence snapshots that session's queued keys and
   * ends the drain pass as soon as they are written, so a busy unrelated
   * conversation or a tail appended afterwards cannot extend the read. Work
   * queued ahead of the snapshot still drains first, because the queue writes in
   * order. The returned counts are the honest outcome — a paused host and a
   * quarantined append are reported instead of being hidden — and the rest of
   * the queue keeps draining on its own.
   */
  async waitForSession(
    sessionId: string,
    getHost: () => HostProcess | null,
  ): Promise<OutboxFence> {
    await this.loaded;
    const keys = new Set(
      this.entries.filter((entry) => entry.sessionId === sessionId).map((entry) => entry.key),
    );
    if (!keys.size) return { remaining: 0, paused: false, failed: 0 };
    if (this.disposed) return { remaining: keys.size, paused: true, failed: 0 };
    // One fence at a time: a second read waits for the first snapshot rather
    // than competing with it for the same single write pass.
    const run = this.fenceQueue.then(() => this.fenceSession(sessionId, keys, getHost));
    this.fenceQueue = run.catch(() => undefined);
    return run;
  }

  /** One drain pass; a fence may end it once its snapshot is written. */
  private drain(getHost: () => HostProcess | null): Promise<FlushEnd> {
    if (this.flushing) return this.flushing;
    const pass = (async () => {
      try {
        return await this.flushLoop(getHost);
      } finally {
        this.flushing = null;
      }
    })();
    this.flushing = pass;
    return pass;
  }

  private async fenceSession(
    sessionId: string,
    keys: ReadonlySet<string>,
    getHost: () => HostProcess | null,
  ): Promise<OutboxFence> {
    const satisfied = () => !this.entries.some((entry) => keys.has(entry.key));
    if (satisfied()) return { remaining: 0, paused: false, failed: 0 };
    this.fence = { keys, consumed: false };
    let end: FlushEnd;
    try {
      end = await this.drain(getHost);
    } finally {
      this.fence = null;
    }
    const remaining = this.entries.filter((entry) => keys.has(entry.key)).length;
    // A snapshot entry the host refused (quarantined or dropped) is a genuine
    // persistence failure; reporting it keeps a zero remaining count from
    // looking like a successful write.
    const failed = this.failedAppends.filter(
      (entry) => entry.sessionId === sessionId && keys.has(entry.key),
    ).length;
    // The tail this fence did not wait for continues on its own, exactly like
    // the drain every enqueue already schedules.
    void this.flush(getHost);
    return { remaining, paused: remaining > 0 && end !== "empty", failed };
  }

  /**
   * Drop queued appends for a session that the user deleted so a later
   * host-side stub recreate cannot resurrect it (D318). Its quarantined
   * appends go with it: they belong to the same deleted conversation.
   */
  async dropSession(sessionId: string): Promise<void> {
    await this.loaded;
    const next = this.entries.filter((entry) => entry.sessionId !== sessionId);
    const nextDeadLetters = this.deadLetters.filter((entry) => entry.sessionId !== sessionId);
    const nextFailures = this.failedAppends.filter((entry) => entry.sessionId !== sessionId);
    const entriesChanged = next.length !== this.entries.length;
    const deadLettersChanged = nextDeadLetters.length !== this.deadLetters.length;
    if (!entriesChanged && !deadLettersChanged && nextFailures.length === this.failedAppends.length) return;
    this.entries = next;
    this.deadLetters = nextDeadLetters;
    this.failedAppends = nextFailures;
    if (entriesChanged) await this.persist();
    if (deadLettersChanged) await this.persistDeadLetters();
  }

  /**
   * A transcript replacement must not be followed by an append that was
   * already in flight when its queued entries were dropped. Wait for this
   * session's snapshot to be written first, then remove any of its entries that
   * could not be written.
   *
   * The fence is session-scoped like every other transcript-read barrier: what
   * the replacement rewrites is this session's transcript, so an unrelated
   * conversation's backlog neither delays the rewrite nor belongs to the drop
   * that follows it. Rows this session queued ahead of the snapshot still drain
   * first, because the queue writes in order.
   */
  async prepareSessionReplacement(
    sessionId: string,
    getHost: () => HostProcess | null,
  ): Promise<void> {
    await this.waitForSession(sessionId, getHost);
    await this.dropSession(sessionId);
  }

  size(): number {
    return this.entries.length;
  }

  /**
   * The session's appends that never became durable and have not yet been
   * superseded by a successful write under the same key. A capture fence
   * refuses to read while this is non-empty: every entry here is a row the
   * durable source is missing, and none of them depends on how many dead
   * letters are still retained.
   */
  failuresForSession(sessionId: string): FailedAppend[] {
    return this.failedAppends
      .filter((entry) => entry.sessionId === sessionId)
      .map((entry) => ({ ...entry }));
  }

  /** Record that this append did not become durable (idempotent per key). */
  private noteAppendFailed(entry: MessageAppend, error: unknown): void {
    const existing = this.failedAppends.find(
      (item) => item.sessionId === entry.sessionId && item.key === entry.key,
    );
    const failure: FailedAppend = {
      sessionId: entry.sessionId,
      key: entry.key,
      reason: String(error),
    };
    if (existing) Object.assign(existing, failure);
    else this.failedAppends.push(failure);
  }

  /** A write was acknowledged durable: any earlier failure of its key is superseded. */
  private noteAppendWritten(entry: MessageAppend): void {
    this.failedAppends = this.failedAppends.filter(
      (item) => !(item.sessionId === entry.sessionId && item.key === entry.key),
    );
  }

  private async flushLoop(getHost: () => HostProcess | null): Promise<FlushEnd> {
    while (this.entries.length > 0) {
      // A waiting session fence ends this pass as soon as its snapshot is
      // written; the caller that asked for the pass decides whether the tail
      // keeps draining.
      if (this.fenceStop()) return "fenced";
      const current = this.entries[0];
      const currentHost = getHost();
      if (!currentHost || !currentHost.isAvailable()) {
        // A recheck that fires while the host is restarting, or a drain that
        // finds no host at all, must not end the outbox's autonomy: rearm the
        // same owned recheck so the queue drains once `getHost` hands back a
        // live host. It makes no RPC against a dead pipe, spends no transient
        // attempt, and quarantines nothing for host trouble; the bounded step
        // keeps it a recheck rather than a spin.
        this.armRetryTimer(getHost, RETRY_BACKOFF_MS);
        return "paused";
      }
      // Bounded backoff: a head that just failed is not retried on every
      // enqueue, so a struggling host is not hammered by a burst. A restarted
      // host is a new generation and retries at once (#1560).
      if (
        this.headRetry?.entry === current &&
        this.headRetry.host === currentHost &&
        this.headRetry.nextAttemptAt > this.now()
      ) {
        return "paused";
      }
      let durable = false;
      try {
        await currentHost.call(current.usage ? "session.recordUsage" : "session.appendMessage", {
          sessionId: current.sessionId,
          ...(current.usage ? { usage: current.usage } : { message: current.message }),
          turnId: current.turnId,
        });
        durable = true;
      } catch (error) {
        // A duplicate message id means the host already has the row; drop it
        // and keep draining (D318/#560).
        if (isDuplicateMessageIdError(error)) {
          durable = true;
          this.logger("warn", "session persistence flush skipped duplicate message id", {
            key: current.key,
            data: String(error),
          });
        } else if (isPoisonMessageError(error)) {
          this.noteAppendFailed(current, error);
          // The host will reject this row forever (provenance / permission
          // on this message). Drop only this entry and keep draining so one
          // poisoned head cannot starve later transcript rows (D597).
          this.logger("warn", "session persistence flush dropped poisoned message", {
            key: current.key,
            data: String(error),
          });
        } else if (isForeignKeyError(error)) {
          this.noteAppendFailed(current, error);
          // The parent row (session or turn) was lost — typically after a
          // sidecar crash that restarted before the outbox could drain.
          // The host will never accept a child row whose parent is gone,
          // so drop it and keep draining (#996).
          this.logger("warn", "session persistence flush dropped orphaned message", {
            key: current.key,
            data: String(error),
          });
        } else if (isInvalidPayloadError(error)) {
          // The host refused the payload itself (`INVALID_PARAMS`): this row
          // cannot become writable on any retry. Quarantine it on the first
          // refusal, with its reason and payload intact, instead of spending
          // the transient budget while every session waits behind the head.
          this.logger("error", "session persistence flush quarantined invalid payload", {
            key: current.key,
            sessionId: current.sessionId,
            code: errorCodeOf(error),
            file: this.deadLetterPath,
            data: String(error),
          });
          await this.quarantine(current, 1, error);
          continue;
        } else {
          const attempts = this.noteTransientFailure(current, currentHost);
          if (attempts < MAX_TRANSIENT_ATTEMPTS) {
            // Transient failure (host busy/overloaded/pipe dead). Keep the head
            // and retry it after this attempt's backoff. The outbox owns that
            // schedule so an idle session's queued rows still drain without a
            // new enqueue or renderer interaction.
            const retryInMs = this.headRetry ? this.headRetry.nextAttemptAt - this.now() : 0;
            this.armRetryTimer(getHost, retryInMs);
            this.logger("warn", "session persistence flush paused", {
              key: current.key,
              sessionId: current.sessionId,
              attempts,
              maxAttempts: MAX_TRANSIENT_ATTEMPTS,
              retryInMs,
              data: String(error),
            });
            return "paused";
          }
          // An error the outbox cannot classify as permanent or as a
          // duplicate recurs on every retry. Quarantine the head instead of
          // blocking the whole application queue behind it forever (#1560).
          await this.quarantine(current, attempts, error);
          continue;
        }
      }
      // Success, or a duplicate the host already held: the row is durable
      // and supersedes any earlier failure of its key. Poison/FK drops noted
      // in the catch above deliberately skip this.
      if (durable) this.noteAppendWritten(current);
      // A newer snapshot may have replaced this key while the host wrote it.
      // Only remove the exact entry acknowledged by that write.
      if (this.entries[0] === current) this.entries.shift();
      this.headRetry = null;
      this.clearRetryTimer();
      await this.persist();
    }
    this.clearRetryTimer();
    return "empty";
  }

  /**
   * Whether a waiting fence ends this pass: its snapshot is written and no
   * earlier pass already stopped for it. One stop per fence keeps a re-driven
   * full drain moving through the tail instead of stopping again immediately.
   */
  private fenceStop(): boolean {
    const fence = this.fence;
    if (!fence || fence.consumed) return false;
    for (const entry of this.entries) {
      if (fence.keys.has(entry.key)) return false;
    }
    fence.consumed = true;
    return true;
  }
  /** Count one failure of the given head and schedule its next attempt. */
  private noteTransientFailure(entry: MessageAppend, host: HostProcess): number {
    const attempts = (this.headRetry?.entry === entry ? this.headRetry.attempts : 0) + 1;
    const backoff = Math.min(RETRY_BACKOFF_MS * 2 ** (attempts - 1), MAX_RETRY_BACKOFF_MS);
    this.headRetry = { entry, attempts, nextAttemptAt: this.now() + backoff, host };
    return attempts;
  }

  /** Move a head the host keeps refusing into the dead-letter file. */
  private async quarantine(entry: MessageAppend, attempts: number, error: unknown): Promise<void> {
    this.noteAppendFailed(entry, error);
    this.deadLetters.push({
      ...entry,
      quarantinedAt: new Date(this.now()).toISOString(),
      reason: String(error),
    });
    while (this.deadLetters.length > this.maxDeadLetters) {
      const dropped = this.deadLetters.shift();
      this.logger("warn", "session persistence outbox dead letter discarded", {
        key: dropped?.key,
        sessionId: dropped?.sessionId,
        max: this.maxDeadLetters,
        file: this.deadLetterPath,
      });
    }
    this.logger("error", "session persistence flush quarantined entry", {
      key: entry.key,
      sessionId: entry.sessionId,
      attempts,
      file: this.deadLetterPath,
      data: String(error),
    });
    if (this.entries[0] === entry) this.entries.shift();
    this.headRetry = null;
    this.clearRetryTimer();
    await this.persist();
    await this.persistDeadLetters();
  }

  /**
   * Own the next retry of a paused head. One timer, replaced rather than
   * stacked, so a burst of failures cannot schedule parallel drains and a
   * shutdown can always cancel exactly one handle.
   */
  private armRetryTimer(getHost: () => HostProcess | null, delayMs: number): void {
    this.clearRetryTimer();
    if (this.disposed) return;
    const handle = this.setTimer(
      () => {
        this.retryTimer = null;
        if (this.disposed) return;
        void this.flush(getHost);
      },
      Math.max(1, Math.round(delayMs)),
    );
    // A queued drain is application work, not a reason to keep the process
    // alive: an idle window's recheck must never pin the event loop open.
    (handle as { unref?: () => void }).unref?.();
    this.retryTimer = handle;
  }

  private clearRetryTimer(): void {
    if (this.retryTimer === null) return;
    this.clearTimer(this.retryTimer);
    this.retryTimer = null;
  }

  private async load(): Promise<void> {
    await this.loadEntries();
    await this.loadDeadLetters();
  }

  private async loadEntries(): Promise<void> {
    try {
      const raw = await readFile(this.path, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.entries = parsed.filter((entry): entry is MessageAppend => {
          return (
            entry &&
            typeof entry.key === "string" &&
            typeof entry.sessionId === "string" &&
            ("message" in entry || ("usage" in entry && typeof entry.turnId === "string"))
          );
        });
      }
    } catch (error: any) {
      if (error?.code !== "ENOENT") {
        this.logger("warn", "session persistence outbox load failed", String(error));
      }
    }
  }

  private async loadDeadLetters(): Promise<void> {
    try {
      const raw = await readFile(this.deadLetterPath, "utf8");
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        this.deadLetters = parsed.filter((entry): entry is QuarantinedAppend => {
          return (
            entry &&
            typeof entry.key === "string" &&
            typeof entry.sessionId === "string" &&
            typeof entry.quarantinedAt === "string" &&
            ("message" in entry || ("usage" in entry && typeof entry.turnId === "string"))
          );
        });
      }
    } catch (error: any) {
      if (error?.code !== "ENOENT") {
        this.logger("warn", "session persistence outbox dead letter load failed", String(error));
      }
    }
  }

  private async persist(): Promise<void> {
    const write = this.persistChain.then(async () => {
      await mkdir(dirname(this.path), { recursive: true });
      if (this.entries.length === 0) {
        try {
          await writeFile(this.path, "[]\n", "utf8");
        } catch (error) {
          this.logger("warn", "session persistence outbox clear failed", String(error));
        }
        return;
      }
      await writeFile(this.tempPath, `${JSON.stringify(this.entries)}\n`, "utf8");
      await rename(this.tempPath, this.path);
    });
    this.persistChain = write.catch(() => undefined);
    await write;
  }

  private async persistDeadLetters(): Promise<void> {
    const write = this.persistChain.then(async () => {
      await mkdir(dirname(this.deadLetterPath), { recursive: true });
      if (this.deadLetters.length === 0) {
        try {
          await writeFile(this.deadLetterPath, "[]\n", "utf8");
        } catch (error) {
          this.logger("warn", "session persistence outbox dead letter clear failed", String(error));
        }
        return;
      }
      await writeFile(this.tempDeadLetterPath, `${JSON.stringify(this.deadLetters)}\n`, "utf8");
      await rename(this.tempDeadLetterPath, this.deadLetterPath);
    });
    this.persistChain = write.catch(() => undefined);
    await write;
  }
}

function isDuplicateMessageIdError(error: unknown): boolean {
  return /UNIQUE constraint failed: messages\.id/i.test(String(error));
}

/**
 * The typed RPC rejection code, read from the error the transport threw
 * (`host-runtime` copies `error.data.errorCode` onto it). Only an exact code
 * counts: a missing or unclassified failure stays transient, and host/pipe
 * trouble is never relabelled as a bad payload.
 */
function errorCodeOf(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return undefined;
  const direct = (error as { errorCode?: unknown }).errorCode;
  if (typeof direct === "string") return direct;
  const data = (error as { data?: { errorCode?: unknown } }).data;
  return data && typeof data.errorCode === "string" ? data.errorCode : undefined;
}

/**
 * The host parsed the request and refused the payload (`INVALID_PARAMS`, the
 * dispatch mapping for `serde_json::from_value` failures and missing params).
 * Retrying cannot change that outcome, so such a head is quarantined at once.
 */
function isInvalidPayloadError(error: unknown): boolean {
  return errorCodeOf(error) === "INVALID_PARAMS";
}

/**
 * The host will reject this message on every retry. Match the host-core
 * provenance prefix in the JSON-RPC message body (append maps those failures
 * as INTERNAL). Do not treat PLUGIN_PERMISSION_DENIED as poison — that is a
 * different surface.
 */
function isPoisonMessageError(error: unknown): boolean {
  return /(?<![A-Z_])PERMISSION_DENIED:/i.test(String(error));
}

/**
 * The parent row (session or turn) no longer exists. This happens after a
 * sidecar or host-core crash where the parent was deleted or never committed.
 * Retrying is pointless — the FK will never be satisfied.
 */
function isForeignKeyError(error: unknown): boolean {
  return /FOREIGN KEY constraint failed/i.test(String(error));
}
