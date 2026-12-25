import { createHash } from "node:crypto";
import { usageForEvent, ownsUsageTurn, applyMessageUpdate, tagMessageAnnounceOrder, tagMessageToolLineage, toolCallLineage, trustedProviderToolCallId, type AgentEventEnvelope, type UiMessage } from "@pi-desktop/shared";
import { announcementAllocator } from "./announcement-order";
import type { FinishTurn } from "./plans";
import type { RuntimeState } from "./context";
import type { InflightCheckpointer } from "@pi-desktop/host-runtime";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import { createSessionEnqueueTracker, type SessionEnqueueTracker } from "./capture-fence";

export type EventPersistenceDependencies = {
  runtimeState: RuntimeState;
  steeringReplies: Set<string>;
  activeTurns: Map<string, string>;
  activeToolCalls: Map<string, any>;
  activeToolCallKey: (sessionId: string, toolCallId: string) => string;
  inflightCheckpointer: InflightCheckpointer;
  persistenceOutbox: PersistenceOutbox;
  /**
   * Noted-enqueue ledger for the capture fence. Optional so existing
   * constructions keep working; production always passes the shared tracker
   * the fence reads.
   */
  sessionEnqueueTracker?: SessionEnqueueTracker;
  addActiveTurnUsage: (sessionId: string, usage: any) => void;
  logger: Logger;
  finishTurn: FinishTurn;
  /**
   * Terminal identity, shared with the event fan-out. Persistence is a separate
   * call, so a stale terminal event must be blocked here as well: the caller
   * returning early does not stop this function from running.
   */
  isStaleTerminalEvent: (envelope: AgentEventEnvelope) => boolean;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
};

export function createEventPersistence({
  runtimeState,
  steeringReplies,
  activeTurns,
  activeToolCalls,
  activeToolCallKey,
  inflightCheckpointer,
  persistenceOutbox,
  sessionEnqueueTracker,
  addActiveTurnUsage,
  logger,
  finishTurn,
  isStaleTerminalEvent,
  emitAgentEvent,
}: EventPersistenceDependencies): {
  subagentTagged: (message: UiMessage, envelope: AgentEventEnvelope) => UiMessage;
  persistAgentEvent: (envelope: AgentEventEnvelope) => UiMessage | undefined;
  flush: () => Promise<void>;
  /** The noted-enqueue ledger the capture fence reads. */
  sessionEnqueueTracker: SessionEnqueueTracker;
} {
  const inflightSnapshots = new Map<string, UiMessage>();
  const pendingWrites = new Set<Promise<void>>();
  function trackWrite(write: Promise<void>): void {
    pendingWrites.add(write);
    void write.then(
      () => pendingWrites.delete(write),
      () => pendingWrites.delete(write),
    );
  }
  // The capture fence's ledger. Noted here, at the one place enqueues start,
  // so the fence sees a write from the moment this process calls enqueue —
  // before `await loaded` pushes it into the outbox queue.
  const enqueueTracker = sessionEnqueueTracker ?? createSessionEnqueueTracker();
  function enqueue(entry: Parameters<PersistenceOutbox["enqueue"]>[0]): Promise<void> {
    const write = persistenceOutbox.enqueue(entry, () => runtimeState.host);
    enqueueTracker.note(entry.sessionId, write);
    return write;
  }
  async function flush(): Promise<void> {
    while (pendingWrites.size > 0) {
      await Promise.allSettled([...pendingWrites]);
    }
  }
function subagentTagged(message: UiMessage, envelope: AgentEventEnvelope): UiMessage {
  return tagMessageAnnounceOrder(tagMessageToolLineage(message, envelope), envelope);
}


function persistAgentEvent(envelope: AgentEventEnvelope): UiMessage | undefined {
  const event = envelope.event;
  const turnId = activeTurns.get(envelope.sessionId);
  const usage = usageForEvent(envelope);
  if (usage) {
    if (ownsUsageTurn(envelope, turnId)) addActiveTurnUsage(envelope.sessionId, usage);
    const usageTurnId = envelope.turnId ?? turnId;
    if (usageTurnId && (usage.operationId || usage.operations?.length)) {
      void enqueue({
        key: `usage:${envelope.sessionId}:${usageTurnId}:${createHash("sha256").update(JSON.stringify(usage)).digest("hex")}`,
        sessionId: envelope.sessionId, turnId: usageTurnId, usage,
      }).catch((error: unknown) => {
        logger.app("persistence", "warn", "usage enqueue failed", { sessionId: envelope.sessionId, data: String(error) });
      });
    }
  }

  if (
    event.type === "message_start" &&
    event.message.role === "assistant" &&
    !envelope.parentToolCallId
  ) {
    inflightSnapshots.set(envelope.sessionId, event.message);
  }
  if (event.type === "message_update" && event.message.role === "assistant") {
    // Checkpoint only the session's own reply (D299). Delegate rows stream in
    // parallel with the parent's and would thrash a per-session checkpoint;
    // their loss on a crash is bounded to the Task call's activity.
    if (!envelope.parentToolCallId) {
      const message = applyMessageUpdate(
        inflightSnapshots.get(envelope.sessionId),
        event,
      );
      inflightSnapshots.set(envelope.sessionId, message);
      inflightCheckpointer.observe({
        sessionId: envelope.sessionId,
        turnId: envelope.turnId ?? turnId,
        message,
      });
    }
    return;
  }
  if (event.type === "tool_start") {
    activeToolCalls.set(activeToolCallKey(envelope.sessionId, event.toolCallId), {
      toolName: event.toolName,
      args: event.args,
      createdAt: new Date(envelope.ts).toISOString(),
      turnId: envelope.turnId ?? turnId,
      ...toolCallLineage(envelope),
      announceOrder: envelope.announceOrder,
      contextAnchor: envelope.contextAnchor,
    });
  }
  if (event.type === "error") {
    // Async provider failures must close the durable turn / scheduled run the
    // same way agent_end does; otherwise they stay 'running' in the DB.
    logger.app("session", "error", "agent turn failed", {
      sessionId: envelope.sessionId,
      code: event.error.code,
      data: {
        message: event.error.message,
        retriable: event.error.retriable,
        details: event.error.details,
      },
    });
    // The event fan-out blocks a stale terminal event from Agent Host and the
    // renderer, but persistence is a separate call: without this check the
    // finalizer below would still settle a turn this event does not own.
    if (isStaleTerminalEvent(envelope)) return;
    const turnFinalization = finishTurn(
      envelope.sessionId,
      event.error.code === "TURN_ABORTED" ? "aborted" : "error",
      event.error.code,
      { turnId: envelope.turnId ?? "" },
    );
    trackWrite(turnFinalization.catch((error: unknown) => {
        logger.app("persistence", "warn", "turn finalization failed", {
          sessionId: envelope.sessionId,
          data: String(error),
        });
      }));
    return;
  }
  if (event.type === "agent_end") {
    // A late terminal event must not close a newer turn, nor restate the
    // regenerate branch archive below on its behalf.
    if (isStaleTerminalEvent(envelope)) return;
    const turnFinalization = finishTurn(envelope.sessionId, "completed", undefined, {
      turnId: envelope.turnId ?? "",
    });
    // The finalizer's promise can reject — its body attempts the durable end and
    // its release handler no longer swallows a throwing body — so the chain is
    // observed even when no approved execution follows this turn.
    trackWrite(turnFinalization.catch((error: unknown) => {
        logger.app("persistence", "warn", "turn finalization failed", {
          sessionId: envelope.sessionId,
          data: String(error),
        });
      }));
    // Persist the completed branch as the active regenerate revision when the
    // latest user turn carries revision metadata (ChatGPT-style history).
    trackWrite((async () => {
      try {
        if (!runtimeState.host) return;
        // The turn's final assistant message may still be in the outbox. Archive
        // a branch that is missing it and the answer is missing from the restored
        // branch forever, so wait for this session's queued appends first and
        // skip the archive if they cannot be written right now. The yield lets a
        // message_end enqueued in this same event-loop turn reach the queue
        // before the fence snapshots it. The fence is session-scoped: the
        // archive needs this session's final row on disk, and an unrelated
        // conversation's backlog — or a pause waiting on one — is not what
        // decides whether this branch can be saved.
        await new Promise<void>((resolve) => setImmediate(resolve));
        const fence = await persistenceOutbox.waitForSession(
          envelope.sessionId,
          () => runtimeState.host,
        );
        if (fence.remaining > 0 || fence.failed > 0) {
          logger.app("persistence", "warn", "skipped regenerate branch archive", {
            sessionId: envelope.sessionId,
            data: {
              pending: fence.remaining,
              failed: fence.failed,
              paused: fence.paused,
            },
          });
          return;
        }
        // One host call does the read, the archive and the pager stamp under the
        // RPC lock. The read-modify-write this replaced raced the append above
        // and wrote a stale transcript back over the final message.
        const saved = await runtimeState.host.call<{
          saved?: { root?: any } | null
        }>("session.saveActiveRevision", { sessionId: envelope.sessionId });
        const root = saved.saved?.root;
        if (!root) return;
        // The archived root is a full historical message, and the visible
        // transcript may be a bounded page with a rewritten id. Publishing it
        // as message_end would append that old body after the finished answer.
        // Only the host's stamped revision fields are new information here.
        if (
          typeof root.id !== "string" ||
          typeof root.revisionRootId !== "string" ||
          !Number.isInteger(root.revisionCount) ||
          !Number.isInteger(root.activeRevision)
        ) return;
        emitAgentEvent({
          sessionId: envelope.sessionId,
          ts: Date.now(),
          event: {
            type: "message_revision_updated",
            messageId: root.id,
            revisionRootId: root.revisionRootId,
            revisionCount: root.revisionCount,
            activeRevision: root.activeRevision,
          },
        } satisfies AgentEventEnvelope);
      } catch (error) {
        logger.app("persistence", "warn", "save active regenerate branch failed", {
          sessionId: envelope.sessionId,
          data: String(error),
        });
      }
    })());
    return;
  }
  if (event.type === "message_end" && event.message.role === "user" && envelope.parentToolCallId) {
    // Child steer/continuation echo: a user turn inside a delegate,
    // attributed by `parentToolCallId`/`agentName`. Persisted for the delegate
    // transcript and chain replay; the parent's model rebuild skips tagged
    // rows, so it never enters the parent context.
    void enqueue({
      key: `message:${envelope.sessionId}:${event.message.id}`,
      sessionId: envelope.sessionId,
      message: subagentTagged(event.message, envelope),
      turnId: envelope.turnId ?? turnId,
    }).catch((error) => {
      logger.app("persistence", "warn", "child steering transcript enqueue failed", {
        sessionId: envelope.sessionId, data: String(error),
      });
    });
    return;
  }
  if (event.type === "message_end" && event.message.role === "user" && !envelope.parentToolCallId) {
    // Reserve the current reply before persisting input accepted during its stream.
    const preceding = event.precedingAssistant?.role === "assistant"
      ? event.precedingAssistant : undefined;
    if (preceding) steeringReplies.add(preceding.id);
    for (const message of [preceding, event.message]) {
      if (!message) continue;
      // The steering user row carries this envelope's coordinate, the same
      // one the live projection stamps, so a reopen sorts it identically.
      // The preceding assistant snapshot keeps its own frame's coordinate:
      // this envelope belongs to the user row, never to the reserved reply.
      // The preceding snapshot is an unstamped object; stamp it by its own
      // identity (bound at its message_start attach) so it reuses its own
      // coordinate and anchor — the user envelope's freeze must not leak
      // onto the reserved reply.
      const stamped = message === event.message
        ? tagMessageAnnounceOrder(message, envelope)
        : announcementAllocator.stampMessage(envelope.sessionId, message);
      void enqueue({
        key: `message:${envelope.sessionId}:${message.id}`,
        sessionId: envelope.sessionId, message: stamped, turnId: envelope.turnId ?? turnId,
      }).catch((error) => {
        logger.app("persistence", "warn", "steering transcript enqueue failed", {
          sessionId: envelope.sessionId, data: String(error),
        });
      });
    }
  }
  if (event.type === "message_end" && event.message.role === "assistant") {
    // Checkpoint the finished snapshot before the outbox append (D327).
    // Settling first dropped the last interval of text, and endTurn used to
    // delete the host file while the final row was still queued.
    if (!envelope.parentToolCallId) {
      const sessionId = envelope.sessionId;
      inflightSnapshots.delete(sessionId);
      const finalId = event.message.id;
      inflightCheckpointer.observe({
        sessionId,
        turnId: envelope.turnId ?? turnId,
        message: event.message,
      });
      void inflightCheckpointer.flush(sessionId).finally(() => {
        inflightCheckpointer.settleIf(sessionId, finalId);
      });
    }
    // Empty aborted bubbles are not useful transcript rows. Structured
    // provider failures remain durable assistant messages so their details
    // stay attached to the failed turn after reload.
    const failed =
      event.message.status === "error" || event.message.status === "aborted";
    const empty =
      !(event.message.content || "").trim() &&
      !(event.message.thinking || "").trim();
    const reservedForSteering = steeringReplies.delete(event.message.id);
    if (failed && empty && !event.message.error && !reservedForSteering) return;
    // An explicit envelope turn owns this row — a detached child's
    // execution turn must never fold into whatever parent turn is active.
    void enqueue(
        {
          key: `message:${envelope.sessionId}:${event.message.id}`,
          sessionId: envelope.sessionId,
          message: subagentTagged(event.message, envelope),
          turnId: envelope.turnId ?? turnId,
        },
      )
      .catch((e) =>
        logger.app("persistence", "warn", "assistant message persistence enqueue failed", {
          sessionId: envelope.sessionId,
          data: String(e),
        }),
      );
  }
  // Runtime settlement refreshes the original Task row through the existing
  // full-message event; persist it as well as updating the live renderer.
  if (event.type === "message_end" && event.message.role === "tool") {
    void enqueue(
        {
          key: `message:${envelope.sessionId}:${event.message.id}`,
          sessionId: envelope.sessionId,
          message: subagentTagged(event.message, envelope),
          turnId: envelope.turnId ?? turnId,
        },
      )
      .catch((error) =>
        logger.app("persistence", "warn", "tool snapshot persistence enqueue failed", {
          sessionId: envelope.sessionId,
          data: String(error),
        }),
      );
  }
  if (event.type === "tool_end") {
    const key = activeToolCallKey(envelope.sessionId, event.toolCallId);
    const started = activeToolCalls.get(key);
    activeToolCalls.delete(key);
    const providerToolCallId = trustedProviderToolCallId(event);
    const message = tagMessageAnnounceOrder(
      {
        id: event.toolCallId,
        role: "tool",
        content:
          typeof event.result === "string"
            ? event.result
            : JSON.stringify(event.result),
        createdAt: started?.createdAt ?? new Date(envelope.ts).toISOString(),
        toolCallId: event.toolCallId,
        // Top-level only, from the trusted Runtime's event — never from
        // the tool-provided result. Absent unless the Runtime stamped it.
        ...(providerToolCallId ? { providerToolCallId } : {}),
        toolName: started?.toolName,
        toolArgs: started?.args,
        toolStatus: event.isError ? "error" : "success",
        toolResult: event.result,
        ...(event.toolUsage ? { toolUsage: event.toolUsage } : {}),
        toolCompletedAt: new Date(envelope.ts).toISOString(),
        toolDurationMs: started
          ? Math.max(0, envelope.ts - Date.parse(started.createdAt))
          : undefined,
        isError: event.isError,
        status: "complete",
        ...toolCallLineage(started ?? {}, envelope),
      },
      {
        ...envelope,
        announceOrder: envelope.announceOrder ?? started?.announceOrder,
        contextAnchor: envelope.contextAnchor ?? started?.contextAnchor,
      },
    );
    void enqueue(
        {
          key: `message:${envelope.sessionId}:${event.toolCallId}`,
          sessionId: envelope.sessionId,
          message,
          // A late tool_end belongs to the turn that started the tool, even if
          // another prompt has already opened a newer turn for this session.
          turnId: started?.turnId ?? envelope.turnId ?? turnId,
        },
      )
      .catch((e) =>
        logger.app("persistence", "warn", "tool message persistence enqueue failed", {
          sessionId: envelope.sessionId,
          toolCallId: (event as any).toolCallId,
          data: String(e),
        }),
      );
    return message;
  }
}
  return { subagentTagged, persistAgentEvent, flush, sessionEnqueueTracker: enqueueTracker };
}
