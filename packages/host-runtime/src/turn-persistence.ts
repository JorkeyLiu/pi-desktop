import {
  ErrorCodes,
  createAnnouncementAllocator,
  type AnnouncementAllocator,
  type MessageUsage,
  type UiMessage,
} from "@pi-desktop/shared";

import type { HostRpc } from "./host-ports.js";

export type TurnPersistenceLogger = (
  level: "warn" | "error",
  message: string,
  data?: Record<string, unknown>,
) => void;

export type MessageAppend = {
  sessionId: string;
  message?: UiMessage;
  usage?: MessageUsage;
  turnId?: string;
  /**
   * Frozen consumed-input identity (`message:<id>` / `tool:<parentToolCallId>`)
   * carried by the envelope that produced this row. The allocator resolves it
   * to that input's raw stamp and binds it as the row's `contextAnchor`.
   */
  contextInputId?: string;
};

type HostAvailability = HostRpc & { isAvailable?(): boolean };

/** Bounded wait between retries while host-core is restarting. */
const RETRY_DELAYS_MS = [100, 250, 500, 1_000, 2_000, 4_000, 8_000] as const;

function isHostUnavailable(error: unknown): boolean {
  return (error as { errorCode?: string } | null)?.errorCode === ErrorCodes.HOST_UNAVAILABLE;
}

function isDuplicateMessageIdError(error: unknown): boolean {
  return /UNIQUE constraint failed: messages\.id/i.test(String(error));
}

/**
 * Transcript appends for the headless Host. Rows of one session are written
 * in order, a write that only failed because host-core was restarting is
 * retried with a bounded backoff, and a duplicate message id counts as
 * written (the host already has the row). The queue is process memory: the
 * desktop keeps a file-backed outbox because a window can close mid-turn,
 * whereas a `pi-host` process ends only with its supervisor.
 *
 * This is the one persistence exit of the host-runtime domain, so it is also
 * where every message row is stamped with its announcement coordinate:
 * `append` stamps synchronously (call order is first-announcement order and
 * retries reuse the stamped row) under the message's identity key — the same
 * `message:`/`tool:` keys the shared allocator derives from envelopes. The
 * allocator is seeded from host-core (`session.announceSeed`) by the
 * RuntimeService before a session's first write; the seed is the primary
 * defense. Without a seed the row is passed through unstamped (no
 * coordinate), so host-core's append-time max+1 fallback assigns it a
 * durably correct position instead of a locally minted small number that
 * write-once would preserve. Usage-only appends carry no message and are
 * never stamped.
 */
export class TurnPersistence {
  private readonly chains = new Map<string, Promise<void>>();
  private pendingCount = 0;
  private disposed = false;
  private readonly allocator: AnnouncementAllocator;

  constructor(
    private readonly deps: {
      getHost: () => HostAvailability | null;
      log: TurnPersistenceLogger;
      sleep?: (ms: number) => Promise<void>;
      /** Shared with the RuntimeService user row; one allocator per process. */
      allocator?: AnnouncementAllocator;
    },
  ) {
    this.allocator = deps.allocator ?? createAnnouncementAllocator();
  }

  /** The allocator stamping this queue's rows (seeded by the RuntimeService). */
  get announcementAllocator(): AnnouncementAllocator {
    return this.allocator;
  }

  /** Number of appends not yet acknowledged by host-core. */
  size(): number {
    return this.pendingCount;
  }

  /** Queue one append behind the session's earlier ones; resolves once it landed or was given up. */
  append(entry: MessageAppend): Promise<void> {
    if (this.disposed) return Promise.resolve();
    // Stamp at enqueue: call order is first-announcement order in this
    // domain, and a retried write must carry the same coordinate.
    if (entry.message && !entry.usage) {
      // An unresolvable `contextInputId` throws inside the allocator. On a
      // seeded session that is a protocol failure, not a degradable
      // condition: the frame order is seed (startTurn) → tool_start
      // pre-bind → child first frame, so a seeded miss means the producer
      // violated the freeze contract. It propagates to the pipeline's
      // caller instead of being masked by an anchorless durable row. The
      // one sanctioned degrade is the legacy unseeded entry (seed call
      // failed in startTurn): there the row passes unstamped and
      // host-core's append fallback assigns its position — logged once
      // per row so the gap stays attributable.
      let stamped: UiMessage;
      try {
        stamped = this.allocator.stampMessage(
          entry.sessionId,
          entry.message,
          entry.contextInputId,
        );
      } catch (error) {
        if (this.allocator.isSeeded(entry.sessionId)) throw error;
        this.deps.log("error", "announcement allocator: unseeded session, row appended unstamped", {
          sessionId: entry.sessionId,
          messageId: entry.message.id,
          role: entry.message.role,
          contextInputId: entry.contextInputId ?? null,
          error: error instanceof Error ? error.message : String(error),
        });
        stamped = entry.message;
      }
      entry = { ...entry, message: stamped };
    }
    this.pendingCount += 1;
    const previous = this.chains.get(entry.sessionId) ?? Promise.resolve();
    const run = previous
      .then(() => this.write(entry))
      .finally(() => {
        this.pendingCount -= 1;
        if (this.chains.get(entry.sessionId) === run) this.chains.delete(entry.sessionId);
      });
    this.chains.set(entry.sessionId, run);
    return run;
  }

  /** Wait until every queued append has been attempted. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.chains.values()]);
  }

  dispose(): void {
    this.disposed = true;
  }

  private async write(entry: MessageAppend): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      if (this.disposed) return;
      const host = this.deps.getHost();
      if (host && (host.isAvailable?.() ?? true)) {
        try {
          await host.call(entry.usage ? "session.recordUsage" : "session.appendMessage", {
            sessionId: entry.sessionId,
            ...(entry.usage ? { usage: entry.usage } : { message: entry.message }),
            ...(entry.turnId ? { turnId: entry.turnId } : {}),
          });
          return;
        } catch (error) {
          if (isDuplicateMessageIdError(error)) return;
          if (!isHostUnavailable(error)) {
            this.deps.log("warn", "transcript append failed", {
              sessionId: entry.sessionId,
              messageId: entry.message?.id,
              error: String(error),
            });
            return;
          }
        }
      }
      const delay = RETRY_DELAYS_MS[Math.min(attempt, RETRY_DELAYS_MS.length - 1)];
      if (attempt >= RETRY_DELAYS_MS.length * 2) {
        this.deps.log("error", "transcript append abandoned: host unavailable", {
          sessionId: entry.sessionId,
          messageId: entry.message?.id,
        });
        return;
      }
      await (this.deps.sleep ?? defaultSleep)(delay);
    }
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
