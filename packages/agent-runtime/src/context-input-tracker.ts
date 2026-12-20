/**
 * Causal ownership of accepted user input for one agent party (the parent
 * session runtime, or one subagent run).
 *
 * The wire identity is the allocator's existing stamped-row identity:
 * `message:<UiMessage.id>` for an ordinary or steering user row, and
 * `tool:<parentToolCallId>` for a subagent's initial Task input, whose anchor
 * is the already-emitted parent Task row itself.
 *
 * An accepted input is *consumed* only when the pi loop actually delivers it
 * (its `message_end` fires). Consumption is a monotonic watermark over
 * acceptance order: consuming an older pending input after a newer one can
 * never move the anchor backwards. At each provider request boundary
 * (`prepareRequest`, before the request is sent) the consumed input with the
 * greatest acceptance order is frozen as that request's generation anchor,
 * and every assistant frame and tool frame of that generation carries it.
 * A later freeze — a retry, a rerun, a steering continuation — recomputes
 * from the consumed set only, so an accepted-but-unconsumed input never
 * anchors anything.
 *
 * Each party owns an independent tracker instance; nested subagents never
 * share state with their parent or siblings.
 */

/** Wire identity of a user row: the allocator's `message:<id>` stamp. */
export function messageContextInputId(messageId: string): string {
  return `message:${messageId}`;
}

/** Wire identity of a subagent's initial Task input: the parent Task row. */
export function toolContextInputId(toolCallId: string): string {
  return `tool:${toolCallId}`;
}

export class ContextInputTracker {
  private acceptCounter = 0;
  private readonly acceptOrder = new Map<string, number>();
  private consumedWatermark = -1;
  private consumedAnchorId: string | undefined;
  private frozenAnchorId: string | undefined;
  /**
   * Source-generation anchor per tool call, bound when the call is first
   * named (`tool_prepare`/`tool_start`) under the then-frozen anchor. Late
   * frames — a `tool_update`/`tool_end` landing after a newer request has
   * frozen a newer anchor, a background Task progress snapshot re-emitted
   * long after its generation — resolve through this binding, never through
   * the current frozen anchor. Bindings are retained past `tool_end` so
   * those snapshots still resolve; a later call reusing an id rebinds.
   */
  private readonly toolAnchors = new Map<string, string | undefined>();

  /**
   * `initialConsumedId` seeds an input that is already part of this party's
   * context before its first request (a subagent's `tool:<parentToolCallId>`
   * anchor row). It takes the lowest acceptance order, so the first real
   * consumed user input supersedes it.
   */
  constructor(initialConsumedId?: string) {
    if (initialConsumedId) {
      const order = ++this.acceptCounter;
      this.acceptOrder.set(initialConsumedId, order);
      this.consumedWatermark = order;
      this.consumedAnchorId = initialConsumedId;
    }
  }

  /** Register an accepted input with its stable row identity. Idempotent. */
  registerAccepted(contextInputId: string): void {
    if (!this.acceptOrder.has(contextInputId)) {
      this.acceptOrder.set(contextInputId, ++this.acceptCounter);
    }
  }

  /**
   * Record that the loop delivered this input into the model context. Only a
   * registered identity can be consumed: registration happens exactly where
   * a stamped, resolvable row identity exists (an accepted prompt or steer).
   * An unregistered identity — an internal runtime prompt with no stamped
   * row — returns `false` and never moves the watermark, so it can never
   * fabricate an anchor the allocator cannot resolve. The watermark only
   * ever moves forward.
   */
  recordConsumed(contextInputId: string): boolean {
    const order = this.acceptOrder.get(contextInputId);
    if (order === undefined) return false;
    if (order > this.consumedWatermark) {
      this.consumedWatermark = order;
      this.consumedAnchorId = contextInputId;
    }
    return true;
  }

  /**
   * Freeze the anchor for the provider request about to be sent: the consumed
   * input with the greatest acceptance order. Returns `undefined` when no
   * input has been consumed yet — never a fabricated fallback.
   */
  freezeForRequest(): string | undefined {
    this.frozenAnchorId = this.consumedAnchorId;
    return this.frozenAnchorId;
  }

  /** The anchor frozen for the current generation, if any. */
  frozen(): string | undefined {
    return this.frozenAnchorId;
  }

  /**
   * Seed an input that is already in this party's model context when the
   * runtime (re)starts from persisted history: the caller registers and
   * consumes the persistent row's own identity, in history order, so the
   * last such row is the recovered anchor. No identity is minted here.
   */
  seedConsumed(contextInputId: string): void {
    this.registerAccepted(contextInputId);
    this.recordConsumed(contextInputId);
  }

  /**
   * Bind a tool call to the anchor frozen for its source generation. Called
   * when the call is first named; the binding is authoritative for every
   * later frame of that call and for its row snapshots.
   */
  bindToolAnchor(toolCallId: string): void {
    this.toolAnchors.set(toolCallId, this.frozenAnchorId);
  }

  /** The source-generation anchor bound for a tool call, if recorded. */
  toolAnchor(toolCallId: string): string | undefined {
    return this.toolAnchors.get(toolCallId);
  }

  /** Whether a tool call has a recorded source binding (bound to no anchor). */
  hasToolAnchor(toolCallId: string): boolean {
    return this.toolAnchors.has(toolCallId);
  }
}

/**
 * The envelope anchor for one outgoing event: the frozen input identity when
 * the event belongs to the generation the request produced (assistant
 * frames, tool frames, usage), and `undefined` for everything else — user
 * echoes, lifecycle, compaction, and errors. Tool frames resolve through
 * their source-generation binding; a Task-row snapshot (`message_end` with a
 * tool-role message naming a bound call) likewise carries its source
 * generation's anchor instead of whatever is frozen now.
 */
export function generationContextInputId(
  event: unknown,
  tracker: ContextInputTracker,
): string | undefined {
  const candidate = event as {
    type?: unknown;
    toolCallId?: unknown;
    message?: { role?: unknown; toolCallId?: unknown } | undefined;
  } | null;
  if (!candidate || typeof candidate.type !== "string") return undefined;
  const frozen = tracker.frozen();
  switch (candidate.type) {
    case "tool_prepare":
    case "tool_start": {
      if (typeof candidate.toolCallId !== "string") return frozen;
      tracker.bindToolAnchor(candidate.toolCallId);
      return tracker.toolAnchor(candidate.toolCallId);
    }
    case "tool_update":
    case "tool_end": {
      if (typeof candidate.toolCallId !== "string") return frozen;
      return tracker.hasToolAnchor(candidate.toolCallId)
        ? tracker.toolAnchor(candidate.toolCallId)
        : frozen;
    }
    case "usage":
      return frozen;
    case "message_start":
    case "message_update":
    case "message_end": {
      if (candidate.message?.role === "assistant") return frozen;
      if (
        candidate.type === "message_end" &&
        candidate.message?.role === "tool" &&
        typeof candidate.message.toolCallId === "string" &&
        tracker.hasToolAnchor(candidate.message.toolCallId)
      ) {
        return tracker.toolAnchor(candidate.message.toolCallId);
      }
      return undefined;
    }
    default:
      return undefined;
  }
}
