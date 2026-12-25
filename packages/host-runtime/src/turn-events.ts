import {
  addUsage,
  usageForEvent,
  ownsUsageTurn,
  applyMessageUpdate,
  type AgentEventEnvelope,
  type AnnouncementAllocator,
  type MessageUsage,
  type UiMessage,
  ensureAnnouncementInputHydrated,
  trustedProviderToolCallId,
  type AnnouncementHydrateRow,
} from "@pi-desktop/shared";

import { InflightCheckpointer } from "./inflight-checkpoint.js";
import { TurnPersistence } from "./turn-persistence.js";

export type TurnEventLogger = (
  level: "info" | "warn" | "error",
  message: string,
  data?: Record<string, unknown>,
) => void;

export type ActiveToolCall = {
  sessionId: string;
  toolCallId: string;
  toolName: string;
  args: unknown;
  createdAt: string;
  startedAtMs: number;
  turnId?: string;
  parentToolCallId?: string;
  nestedParentToolCallId?: string;
  agentName?: string;
};

/** What the pipeline needs to know about turn ownership; the runtime service owns it. */
export type TurnOwnership = {
  activeTurnId(sessionId: string): string | undefined;
  /** A root terminal event naming a turn that no longer owns its session. */
  isStaleTerminalEvent(envelope: AgentEventEnvelope): boolean;
  finishTurn(
    sessionId: string,
    status: "completed" | "aborted" | "error",
    errorCode: string | undefined,
    options: { turnId: string },
  ): Promise<void>;
  /**
   * Stop the sidecar execution of one turn by identity, without awaiting
   * its terminal event. `finishTurn` alone only releases ownership; the
   * run in the sidecar would keep executing (and its later frames would
   * join the already-claimed finalization). The implementation must be
   * fire-and-forget: the stopped run's own terminal frames arrive on this
   * same pipeline chain, so awaiting them here would deadlock. Identity
   * is enforced by the implementation (active-turn check / sidecar's own
   * check), so a newer turn is never stopped.
   */
  stopTurnExecution?(sessionId: string, turnId: string): void;
};

export type TurnEventPipelineOptions = {
  getHost: () => { call<T = unknown>(method: string, params?: unknown): Promise<T>; isAvailable?(): boolean } | null;
  ownership: TurnOwnership;
  /** Fan-out of every live event, after the stale-terminal guard. */
  emit: (envelope: AgentEventEnvelope) => void;
  log: TurnEventLogger;
  now?: () => number;
  checkpointIntervalMs?: number;
  /** Shared with the RuntimeService user row; one allocator per process. */
  allocator?: AnnouncementAllocator;
};

/**
 * The per-event pass of a headless Host: track tool calls, checkpoint the
 * streaming reply (D299), close the turn on its terminal event, and persist
 * every completed row through host-core. The desktop runs the same pass in
 * Electron Main against its file-backed outbox; here the outbox is process
 * memory with a bounded retry, because a `pi-host` ends only with its
 * supervisor.
 */
export class TurnEventPipeline {
  private readonly activeToolCalls = new Map<string, ActiveToolCall>();
  private readonly steeringReplies = new Set<string>();
  private readonly inflightSnapshots = new Map<string, UiMessage>();
  private readonly activeTurnUsages = new Map<string, MessageUsage>();
  /** Per-session serial chain for on-demand input hydration: a lookup
   * for one envelope completes before the next envelope of the same
   * session stamps, preserving first-announcement order. */
  private readonly inputHydrationChains = new Map<string, Promise<void>>();
  /** Turns already settled by `failFrame`: only the first fault of a turn
   * claims the finalization and emits the observable error; later frames
   * of the same dead turn join it silently (logging only). */
  private readonly protocolFaultTurns = new Set<string>();
  private readonly persistence: TurnPersistence;
  private readonly checkpointer: InflightCheckpointer;
  private readonly now: () => number;

  constructor(private readonly options: TurnEventPipelineOptions) {
    this.now = options.now ?? (() => Date.now());
    this.persistence = new TurnPersistence({
      getHost: () => options.getHost(),
      log: (level, message, data) => options.log(level, message, data),
      allocator: options.allocator,
    });
    this.checkpointer = new InflightCheckpointer(
      async (checkpoint) => {
        const host = options.getHost();
        if (!host) return;
        await host.call("session.saveInflightMessage", {
          sessionId: checkpoint.sessionId,
          ...(checkpoint.turnId ? { turnId: checkpoint.turnId } : {}),
          message: checkpoint.message,
        });
      },
      options.checkpointIntervalMs,
      this.now,
    );
  }

  /** The tool call a permission request refers to, if the sidecar announced it. */
  toolCall(sessionId: string, toolCallId: string): ActiveToolCall | undefined {
    return this.activeToolCalls.get(toolKey(sessionId, toolCallId));
  }

  /** Usage accumulated by the session's current turn, then forget it. */
  takeTurnUsage(sessionId: string): MessageUsage | undefined {
    const usage = this.activeTurnUsages.get(sessionId);
    this.activeTurnUsages.delete(sessionId);
    return usage;
  }

  resetTurnUsage(sessionId: string): void {
    this.activeTurnUsages.delete(sessionId);
  }

  /** Write the session's pending reply checkpoint now; the last text before a crash. */
  flushCheckpoint(sessionId: string): Promise<void> {
    return this.checkpointer.flush(sessionId);
  }

  settleCheckpoint(sessionId: string): void {
    this.checkpointer.settle(sessionId);
  }

  /**
   * A host tool can finish shortly after its turn was aborted. Keep the
   * metadata long enough for a late tool_end to persist a readable row, then
   * drop only the calls of that turn.
   */
  scheduleToolCallCleanup(sessionId: string, turnId: string, delayMs = 5 * 60 * 1000): void {
    const prefix = `${sessionId}:`;
    const timer = setTimeout(() => {
      for (const [key, call] of this.activeToolCalls) {
        if (key.startsWith(prefix) && call.turnId === turnId) this.activeToolCalls.delete(key);
      }
    }, delayMs);
    timer.unref?.();
  }

  /** The sidecar died: every open tool call is interrupted and no reply will finish. */
  onSidecarExit(): ActiveToolCall[] {
    const interrupted = [...this.activeToolCalls.values()];
    this.activeToolCalls.clear();
    this.steeringReplies.clear();
    return interrupted;
  }

  pendingWrites(): number {
    return this.persistence.size();
  }
  /**
   * Wait until every queued persistence append has been attempted.
   *
   * The capture fence the sidecar awaits before answering a durable-source
   * read (`session.getCompactionSource`): the runtime emits its terminal
   * finality promotion on the same ordered sidecar pipe ahead of any
   * boundary capture request, so by the time the fence runs the promotion
   * append is already queued on the per-session chain — flushing here is
   * what makes the capture read the promoted row instead of racing it.
   */
  async flushPersistence(): Promise<void> {
    // Loop to quiescence: an envelope deferred on the hydration chain
    // enqueues its append only when that chain settles, and an append
    // enqueued after a flush snapshot still counts in `size()` — either
    // signal keeps the fence waiting until the queue is truly drained.
    while (this.inputHydrationChains.size > 0 || this.persistence.size() > 0) {
      await Promise.allSettled([...this.inputHydrationChains.values()]);
      await this.persistence.flush();
    }
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.inputHydrationChains.values()]);
    await this.checkpointer.flushAll();
    this.checkpointer.dispose();
    await this.persistence.flush();
    this.persistence.dispose();
  }

  /**
   * On-demand input hydration: when an envelope freezes a consumed input
   * this process has not registered (restart, or the row fell out of the
   * allocator's row cache), look that one identity up by id in the host
   * transcript and hydrate it BEFORE any stamp of this envelope. The
   * lookup runs on a per-session serial chain, so envelopes of one
   * session keep first-announcement order; a still-unresolvable identity
   * reaches the stamp untouched and throws there (seeded) — the lookup
   * never fabricates an anchor and never catches a protocol failure.
   * Already-resolved identities stay on the synchronous path.
   */
  private ensureInput(envelope: AgentEventEnvelope): Promise<void> | undefined {
    const contextInputId = envelope.contextInputId;
    const allocator = this.persistence.announcementAllocator;
    const previous = this.inputHydrationChains.get(envelope.sessionId);
    if (!contextInputId?.trim()) {
      // Identity-less envelopes need no lookup, but must not overtake a
      // deferred predecessor on this session's chain: queue behind it so
      // first-announcement order stays the arrival order.
      if (!previous) return undefined;
      const queued = previous.then(() => this.handleNow(envelope));
      const trackedQueued = queued
        .catch((error: unknown) => {
          this.failFrame(envelope, error);
        })
        .finally(() => {
          if (this.inputHydrationChains.get(envelope.sessionId) === trackedQueued) {
            this.inputHydrationChains.delete(envelope.sessionId);
          }
        });
      this.inputHydrationChains.set(envelope.sessionId, trackedQueued);
      return trackedQueued;
    }
    if (!previous && allocator.hasInput(envelope.sessionId, contextInputId)) return undefined;
    const run = (previous ?? Promise.resolve())
      .then(async () => {
        if (allocator.hasInput(envelope.sessionId, contextInputId)) return;
        const host = this.options.getHost();
        if (!host) return;
        await ensureAnnouncementInputHydrated(allocator, envelope.sessionId, contextInputId, async (rowId) => {
          const detail = await host.call<{ session?: { messages?: AnnouncementHydrateRow[] } | null }>(
            "session.get",
            { id: envelope.sessionId, messageAround: rowId, messageLimit: 20 },
          );
          return { messages: detail?.session?.messages ?? [] };
        });
      })
      .then(() => this.handleNow(envelope));
    const tracked = run
      .catch((error: unknown) => {
        this.failFrame(envelope, error);
      })
      .finally(() => {
        if (this.inputHydrationChains.get(envelope.sessionId) === tracked) {
          this.inputHydrationChains.delete(envelope.sessionId);
        }
      });
    this.inputHydrationChains.set(envelope.sessionId, tracked);
    return tracked;
  }

  /** One event from the sidecar: fan it out, then apply its persistence effects. */
  handle(envelope: AgentEventEnvelope): void {
    if (this.ensureInput(envelope)) return;
    try {
      this.handleNow(envelope);
    } catch (error) {
      this.failFrame(envelope, error);
    }
  }

  /**
   * Controllable failure for one envelope that cannot be stamped: the
   * frame is NOT emitted as if saved and NOT persisted anchorless. The
   * turn it belongs to is settled as an observable error through the
   * existing ownership finalizer, an `error` envelope is fanned out, and
   * the session chain continues with later envelopes unpolluted. This is
   * the pipeline's existing error boundary — logging alone (the previous
   * catch) silently dropped the frame while the turn ran on misordered.
   */
  private failFrame(envelope: AgentEventEnvelope, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    this.options.log("error", "announcement stamping failed; turn settled as error, frame not persisted", {
      sessionId: envelope.sessionId,
      contextInputId: envelope.contextInputId ?? null,
      event: envelope.event.type,
      error: message,
    });
    const turnId = envelope.turnId ?? this.options.ownership.activeTurnId(envelope.sessionId);
    const faultKey = turnId ? `${envelope.sessionId}:${turnId}` : undefined;
    if (faultKey && this.protocolFaultTurns.has(faultKey)) return;
    if (faultKey) this.protocolFaultTurns.add(faultKey);
    if (turnId && !this.options.ownership.isStaleTerminalEvent(envelope)) {
      this.options
        .ownership.finishTurn(envelope.sessionId, "error", "ANNOUNCEMENT_PROTOCOL", { turnId })
        .catch((finishError: unknown) => {
          this.options.log("warn", "turn finalization failed", {
            sessionId: envelope.sessionId,
            error: finishError instanceof Error ? finishError.message : String(finishError),
          });
        });
      // Ownership release does not stop the sidecar run: ask it to stop
      // this exact turn (identity-checked there), fire-and-forget — the
      // run's terminal frames re-enter this pipeline and join the
      // finalization claimed above, so awaiting them here would deadlock.
      this.options.ownership.stopTurnExecution?.(envelope.sessionId, turnId);
      this.options.emit({
        sessionId: envelope.sessionId,
        turnId,
        ts: envelope.ts,
        ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
        ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
        ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
        event: {
          type: "error",
          error: { code: "ANNOUNCEMENT_PROTOCOL", message, retriable: false, traceId: "" },
        },
      });
    }
  }

  private handleNow(envelope: AgentEventEnvelope): void {
    const event = envelope.event;
    // A generation frame whose frozen input still does not resolve after
    // the hydration lookup must fail BEFORE any emit/persist side effect:
    // emitting it unstamped (the old order) is the silent misorder this
    // protocol exists to prevent. User-echo frames never bind a
    // generation anchor, so they are exempt. `failFrame` (the caller)
    // settles the turn with an observable error instead.
    if (envelope.contextInputId?.trim() && !envelopeIsUserEchoFrame(envelope)) {
      const allocator = this.persistence.announcementAllocator;
      if (!allocator.hasInput(envelope.sessionId, envelope.contextInputId)) {
        throw new Error(
          `announcement allocator: unresolvable contextInputId "${envelope.contextInputId}" for session "${envelope.sessionId}": no stamp minted for that input identity`,
        );
      }
    }
    if (event.type === "tool_start") {
      this.activeToolCalls.set(toolKey(envelope.sessionId, event.toolCallId), {
        sessionId: envelope.sessionId,
        toolCallId: event.toolCallId,
        toolName: event.toolName,
        args: event.args,
        createdAt: new Date(envelope.ts).toISOString(),
        startedAtMs: envelope.ts,
        turnId: envelope.turnId ?? this.options.ownership.activeTurnId(envelope.sessionId),
        ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
        ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
        ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      });
      // Pre-bind the Task row's identity (`tool:<id>`) at tool_start: a
      // child's first generation names this row as its `contextInputId`
      // while the Task is still executing, but the row itself is only
      // appended at tool_end. Stamping a synthetic row here binds the
      // identity to its raw stamp before any child envelope can arrive.
      // No catch: on a seeded session an unresolvable freeze here is a
      // producer contract violation and must surface to the caller, never
      // degrade into an anchorless row (the legacy unseeded entry inside
      // `stampMessage` itself already returns the row unstamped).
      this.persistence.announcementAllocator.stampMessage(
        envelope.sessionId,
        {
          id: event.toolCallId,
          role: "tool",
          content: "",
          createdAt: new Date(envelope.ts).toISOString(),
          toolCallId: event.toolCallId,
          status: "streaming",
        },
        envelope.contextInputId,
      );
    }
    // A terminal event for a turn that no longer owns its session must not
    // clear the current turn's state. Persistence is a separate pass, so the
    // event is still archived as history.
    if (!this.options.ownership.isStaleTerminalEvent(envelope)) this.options.emit(envelope);
    const persisted = this.persist(envelope);
    if (persisted) {
      // Replay the completed tool row through the message_end contract, so a
      // subscriber that missed the original tool_start still gets the row.
      this.options.emit({ ...envelope, event: { type: "message_end", message: persisted } });
    }
  }

  private persist(envelope: AgentEventEnvelope): UiMessage | undefined {
    const event = envelope.event;
    const sessionId = envelope.sessionId;
    const turnId = this.options.ownership.activeTurnId(sessionId);
    const usage = usageForEvent(envelope);
    if (usage) {
      if (ownsUsageTurn(envelope, turnId)) this.addTurnUsage(sessionId, usage);
      const usageTurnId = envelope.turnId ?? turnId;
      if (usageTurnId && (usage.operationId || usage.operations?.length)) {
        void this.persistence.append({ sessionId, turnId: usageTurnId, usage });
      }
    }

    const finish = (status: "completed" | "aborted" | "error", errorCode: string | undefined) =>
      this.options.ownership
        .finishTurn(sessionId, status, errorCode, { turnId: envelope.turnId ?? "" })
        .catch((error: unknown) => {
          this.options.log("warn", "turn finalization failed", { sessionId, error: String(error) });
        });
    switch (event.type) {
      case "message_start": {
        if (event.message.role === "assistant" && !envelope.parentToolCallId) {
          this.inflightSnapshots.set(sessionId, event.message);
        }
        // Bind the assistant identity at its first frame (mirrors the
        // Electron attach pass): a later steering echo carries the live
        // reply as an unstamped `precedingAssistant` object, and only this
        // binding lets its persistence append reuse the row's own anchor
        // instead of the user envelope's. The returned stamp is discarded;
        // the identity↔coordinate binding is the effect.
        if (event.message.role === "assistant") {
          this.persistence.announcementAllocator.stampMessage(
            sessionId,
            event.message,
            envelope.contextInputId,
          );
        }
        return;
      }
      case "message_update":
        if (event.message.role === "assistant" && !envelope.parentToolCallId) {
          const message = applyMessageUpdate(this.inflightSnapshots.get(sessionId), event);
          this.inflightSnapshots.set(sessionId, message);
          this.checkpointer.observe({ sessionId, turnId: envelope.turnId ?? turnId, message });
        }
        return;
      case "error":
        this.options.log("error", "agent turn failed", {
          sessionId,
          code: event.error.code,
          message: event.error.message,
          retriable: event.error.retriable,
        });
        if (this.options.ownership.isStaleTerminalEvent(envelope)) return;
        void finish(event.error.code === "TURN_ABORTED" ? "aborted" : "error", event.error.code);
        return;
      case "agent_end":
        if (this.options.ownership.isStaleTerminalEvent(envelope)) return;
        void finish("completed", undefined);
        return;
      case "turn_end":
        return;
      case "message_end":
        return this.persistMessageEnd(envelope, event.message, event.precedingAssistant, turnId);
      case "tool_end": {
        const key = toolKey(sessionId, event.toolCallId);
        const started = this.activeToolCalls.get(key);
        this.activeToolCalls.delete(key);
        this.options.log(
          event.isError ? "error" : "info",
          event.isError ? "tool execution failed" : "tool execution completed",
          {
            sessionId,
            turnId: envelope.turnId ?? started?.turnId,
            toolCallId: event.toolCallId,
            toolName: started?.toolName ?? "unknown",
            durationMs: started ? Math.max(0, envelope.ts - started.startedAtMs) : undefined,
          },
        );
        const providerToolCallId = trustedProviderToolCallId(event);
        const message: UiMessage = {
          id: event.toolCallId,
          role: "tool",
          content: typeof event.result === "string" ? event.result : JSON.stringify(event.result),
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
          toolDurationMs: started ? Math.max(0, envelope.ts - Date.parse(started.createdAt)) : undefined,
          isError: event.isError,
          status: "complete",
          ...(started?.parentToolCallId ? { parentToolCallId: started.parentToolCallId } : {}),
          ...(started?.nestedParentToolCallId ? { nestedParentToolCallId: started.nestedParentToolCallId } : {}),
          ...(started?.agentName ? { agentName: started.agentName } : {}),
        };
        void this.persistence.append({
          sessionId,
          message,
          // A late tool_end belongs to the turn that started the tool, even if
          // another prompt has already opened a newer turn for this session.
          turnId: started?.turnId ?? envelope.turnId ?? turnId,
          contextInputId: envelope.contextInputId,
        });
        return message;
      }
      default:
        return;
    }
  }

  private persistMessageEnd(
    envelope: AgentEventEnvelope,
    message: UiMessage,
    precedingAssistant: UiMessage | undefined,
    turnId: string | undefined,
  ): undefined {
    const sessionId = envelope.sessionId;
    if (message.role === "user" && envelope.parentToolCallId) {
      // Child steer echo: a user turn inside a delegate, attributed by
      // `parentToolCallId`/`agentName`. Persisted for the transcript and
      // chain replay; the parent's model rebuild skips tagged rows, so it
      // never enters the parent context.
      void this.persistence.append({
        sessionId,
        message: subagentTagged(message, envelope),
        turnId: envelope.turnId ?? turnId,
      });
      return;
    }
    if (message.role === "user" && !envelope.parentToolCallId) {
      // Steering input accepted during a stream: reserve the current reply
      // before persisting it, then the user row.
      const preceding = precedingAssistant?.role === "assistant" ? precedingAssistant : undefined;
      if (preceding) this.steeringReplies.add(preceding.id);
          // (no contextInputId: the user envelope's freeze is null/the
          // steer's own; the preceding reply reuses the anchor bound at
          // its message_start above)
      if (preceding) {
        void this.persistence.append({
          sessionId,
          message: preceding,
          turnId: envelope.turnId ?? turnId,
        });
      }
      // The user row is its own anchor: no `contextInputId` is forwarded,
      // so the allocator mints its plain stamp and binds no anchor.
      void this.persistence.append({ sessionId, message, turnId: envelope.turnId ?? turnId });
      return;
    }
    if (message.role === "assistant") {
      if (!envelope.parentToolCallId) {
        this.inflightSnapshots.delete(sessionId);
        const finalId = message.id;
        this.checkpointer.observe({ sessionId, turnId: envelope.turnId ?? turnId, message });
        void this.checkpointer.flush(sessionId).finally(() => this.checkpointer.settleIf(sessionId, finalId));
      }
      // Empty aborted bubbles are not useful transcript rows. Structured
      // provider failures remain durable so their details survive a reload.
      const failed = message.status === "error" || message.status === "aborted";
      const empty = !(message.content || "").trim() && !(message.thinking || "").trim();
      const reservedForSteering = this.steeringReplies.delete(message.id);
      if (failed && empty && !message.error && !reservedForSteering) return;
      // An explicit envelope turn owns this row — a detached child's
      // execution turn must never fold into whatever parent turn is active.
      void this.persistence.append({
        sessionId,
        message: subagentTagged(message, envelope),
        turnId: envelope.turnId ?? turnId,
        contextInputId: envelope.contextInputId,
      });
      return;
    }
    if (message.role === "tool") {
      void this.persistence.append({
        sessionId,
        message: subagentTagged(message, envelope),
        turnId: envelope.turnId ?? turnId,
        contextInputId: envelope.contextInputId,
      });
    }
    return;
  }

  private addTurnUsage(sessionId: string, usage: MessageUsage | undefined): void {
    if (!usage) return;
    const next = addUsage(this.activeTurnUsages.get(sessionId), usage);
    if (next) this.activeTurnUsages.set(sessionId, next);
  }
}

function toolKey(sessionId: string, toolCallId: string): string {
  return `${sessionId}:${toolCallId}`;
}

function subagentTagged(message: UiMessage, envelope: AgentEventEnvelope): UiMessage {
  if (!envelope.parentToolCallId && !envelope.nestedParentToolCallId) return message;
  return {
    ...message,
    parentToolCallId: envelope.parentToolCallId,
    nestedParentToolCallId: envelope.nestedParentToolCallId,
    ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
  };
}

/** Whether an envelope announces a user input row (never generation-anchored). */
function envelopeIsUserEchoFrame(envelope: AgentEventEnvelope): boolean {
  const event = envelope.event;
  if (
    event.type === "message_start" ||
    event.type === "message_update" ||
    event.type === "message_end" ||
    event.type === "user_message_persisted"
  ) {
    return event.message?.role === "user";
  }
  return false;
}
