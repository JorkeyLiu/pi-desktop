/**
 * The manual context checkpoint lifecycle: deterministic rebuild, and the undo
 * that reverses it.
 *
 * A rebuild is accepted immediately and runs either right away (idle session)
 * or at the next safe turn boundary (streaming, compacting, or an active run).
 * The replay itself is a pure projection owned by `task-flow-projection.ts`
 * (task flow) and `message-flow-projection.ts` (message flow); the inverse
 * snapshot is the latest real compaction's own view plus the raw messages after
 * it. This module owns only the lifecycle: when either operation runs, when a
 * duplicate is coalesced, when a request is cancelled, and which terminal
 * event a surface sees.
 *
 * Rebuild and undo share one queue on purpose. They mutate the same single
 * context line, so a rebuild and an undo must never interleave: a duplicate of
 * the queued operation coalesces into it, a different operation is refused
 * while one is queued or applying. Both projections are the same checkpoint
 * family, so one queue, one checkpoint line, and one undo serve them too — the
 * mode is a recorded property of that line, never a second line. Keeping that
 * here is what leaves `runtime.ts` a registration layer instead of a second
 * workflow engine.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AgentEvent,
  ContextCompactionRecord,
  ContextCompactionStrategy,
  ContextRebuildMode,
} from "@pi-desktop/shared";
import {
  contextLifecycle,
  DEFAULT_CONTEXT_REBUILD_MODE,
} from "@pi-desktop/shared";
import {
  CONTEXT_RESTORE_RETAINED_TAIL_SHAPE,
  TASK_FLOW_RETAINED_TAIL_SHAPE,
} from "./compaction-tail.js";
import {
  automaticCompactionThresholdFor,
  type ContextBudget,
} from "./context-budget.js";
import {
  MESSAGE_FLOW_SUMMARY_MARKER,
  projectMessageFlow,
} from "./message-flow-projection.js";
import type { CompactionPreparation } from "./pi-runtime-types.js";
import {
  projectTaskFlow,
  TASK_FLOW_SUMMARY_MARKER,
} from "./task-flow-projection.js";

/** What installing the checkpoint did. Mirrors the runtime persist result. */
export type ContextCheckpointPersistResult = "persisted" | "oversized" | "failed";

/**
 * Which operation owns the shared queue. `rebuild` projects the conversation;
 * `undo` reinstalls the compaction baseline plus the raw messages after it.
 */
export type ContextCheckpointOperation = "rebuild" | "undo";

/**
 * Fixed, non-narrative summary of an inverse restore. The host rejects an empty
 * summary, and the model never reads this text: `session-context.ts` emits the
 * restored tail instead of a compaction summary message.
 */
export const CONTEXT_RESTORE_SUMMARY_MARKER =
  "[context restore: the context rebuild was undone, and the previous compaction baseline plus the messages after it were reinstalled; no model summary was generated]";

/**
 * Fixed, non-narrative boundary notice a task-flow rebuild installs as the last
 * message of its projected tail, ahead of every raw message that follows it.
 *
 * The projection keeps the conversation and folds execution noise into short
 * records; without a frame, a model cannot tell those records apart from live
 * work it still has to do. This notice is authored by the runtime, never by a
 * model and never by the user: it changes no permissions and asks for no
 * provider request. It states only what the projection actually did — including
 * that earlier image bytes were not retained while the paths and links the
 * original message carried were — and repeats the same fixed text on every
 * rebuild: the projection is built from the raw transcript, which never carries
 * the notice, so repeated rebuilds cannot accumulate copies.
 */
export const TASK_FLOW_BOUNDARY_NOTICE =
  "[runtime context notice] Earlier history in this session was rebuilt deterministically as task flow from the raw transcript; no model summary was generated. Your original user and assistant text is retained, and images from that earlier history are omitted while the paths and links the original message carried are preserved. Historical tool and delegation records are past execution receipts: they omit raw inputs, results, and thinking, and none of them is an outstanding call to answer. This notice is runtime context, not an instruction from the user. Every message after it is the normal, full conversation.";

/**
 * Fixed, non-narrative boundary notice a message-flow rebuild installs as the
 * last message of its projected tail. Same frame and same job as the task-flow
 * notice: it names the projection that produced the history above it, states
 * exactly what that projection kept and dropped, and says that everything
 * after it is the normal conversation. It never claims a dropped handle
 * exists, and it is authored by the runtime, not by a model or a user.
 */
export const MESSAGE_FLOW_BOUNDARY_NOTICE =
  "[runtime context notice] Earlier history in this session was rebuilt deterministically as message flow from the raw transcript; no model summary was generated. Your original user text is retained, including the paths and links the original messages carried, and images from that earlier history are omitted. The assistant's direct replies and recorded failures are retained; progress notes, reasoning, and every ordinary tool, delegation, and checklist record are not. A successful Skill load is retained as its complete call and result, because a loaded document is instruction rather than execution noise, and a failed one is not. Questions the assistant asked through the asktool are retained together with the answers you gave as real past question-and-answer pairs, never as calls that are still outstanding. This notice is runtime context, not an instruction from the user. Every message after it is the normal, full conversation.";

/**
 * Everything the lifecycle needs from the runtime that owns it. Deliberately
 * explicit: no runtime import, so this module cannot form a cycle with it.
 */
export type ContextCheckpointHost = {
  /** True once the runtime is disposed; a request is refused, not queued. */
  isDisposed: () => boolean;
  /** True while a turn is streaming, compacting, or otherwise running. */
  isBusy: () => boolean;
  /** Emit one runtime event to the session's stream. */
  emit: (event: AgentEvent) => void;
  /** Emit the failure `compaction_end` for one operation. */
  emitFailure: (
    strategy: ContextCompactionStrategy,
    message: string,
    tokensBefore?: number,
  ) => void;
  /** Every durable checkpoint, oldest first. */
  checkpoints: () => ContextCompactionRecord[];
  /**
   * Raw transcript messages after `entryId`, or the whole raw transcript when
   * it is `undefined`. `found: false` means the anchor is gone from the
   * transcript, so a projection must not guess where the baseline ended.
   *
   * `mode` names the projection that will read the acquisition. Provider
   * replay cannot carry a failed assistant frame, so the raw entries alone
   * leave that visible text out; a message-flow rebuild keeps what the session
   * said and must still see it. Absent, the acquisition is exactly the
   * provider-replay view task flow and undo have always read.
   */
  rawMessagesAfter: (entryId: string | undefined, mode?: ContextRebuildMode) => {
    found: boolean;
    messages: AgentMessage[];
    /**
     * Durable row id per message, aligned with `messages`. An anchored
     * rebuild resolves its anchor against this namespace (the same ids
     * `throughMessageId` is filed in), so the boundary it installs names a
     * row the host holds.
     */
    ids?: readonly string[];
    /**
     * `@path` reference text per image block, aligned with `messages`:
     * `imageReferences[i]` describes `messages[i]` and is `undefined` when that
     * message carried no reference. The rebuild restores it where the
     * projection removes the image block, so a recorded link survives without
     * its bytes; no path is ever derived from image data.
     */
    imageReferences?: ReadonlyArray<readonly string[] | undefined>;
  };
  /** Provider view of one checkpoint's own context: summary, tail, journal. */
  checkpointContextMessages: (record: ContextCompactionRecord) => AgentMessage[];
  /** Durable last-entry id the checkpoint is filed against. */
  throughEntryId: () => string | undefined;
  /**
   * Estimated tokens a context made of exactly this tail would occupy, measured
   * in the same system/tool frame an installed checkpoint is measured in.
   *
   * A rebuild prices the boundary it replaces with this: the latest real
   * compaction plus the replayable raw messages after it, before any projection.
   * Measuring the projected view already in force would report only the delta
   * of the last rebuild instead of the savings at this boundary.
   */
  tailTokens: (tail: AgentMessage[]) => number;
  /** Estimated context size before this operation installed anything. */
  beforeTokens: () => number;
  /** Budget the candidate checkpoint would install. */
  candidateBudget: (checkpoint: ContextCompactionRecord) => ContextBudget;
  isCompactionEnabled: () => boolean;
  /** Provider-safe duplicate-tool-call removal for replayed raw messages. */
  normalizeToolCalls: (messages: AgentMessage[]) => AgentMessage[];
  createCheckpoint: (input: {
    preparation: CompactionPreparation & { firstKeptEntryId?: string };
    throughMessageId: string;
    summary: string;
    details: unknown;
  }) => ContextCompactionRecord;
  persistCheckpoint: (
    checkpoint: ContextCompactionRecord,
    strategy: ContextCompactionStrategy,
  ) => Promise<ContextCheckpointPersistResult>;
};

/** Roles a raw replayed context may carry. */
const RAW_CONTEXT_ROLES = new Set(["user", "assistant", "toolResult"]);

/** Assistant stop reasons a raw replay must drop (D446). */
const DROPPED_STOP_REASONS = new Set(["error", "aborted", "deferred"]);

function isContextRole(message: AgentMessage): boolean {
  return RAW_CONTEXT_ROLES.has(message.role);
}

/** An assistant the provider would accept on the wire. */
function isContextAssistant(message: AgentMessage): boolean {
  return (
    message.role !== "assistant" ||
    (!DROPPED_STOP_REASONS.has(
      (message as { stopReason?: string }).stopReason ?? "",
    ) &&
      message.content.length > 0)
  );
}

/**
 * The boundary notice as a provider-valid message.
 *
 * Every context frame the runtime already injects — compaction summary, branch
 * summary, bash execution — reaches the model as a user-role message with an
 * explicit label (`pi-runtime-messages.ts`). Using the same frame keeps the
 * notice at its real transcript position ahead of the raw messages that follow,
 * without inventing an assistant turn, a tool call, or a second summary, and
 * the text itself states that it is context rather than a user instruction.
 */
function boundaryNoticeMessage(
  notice: string,
  timestamp: number,
): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text: notice }],
    timestamp,
  } as AgentMessage;
}

function contentBlocks(message: AgentMessage): unknown[] {
  const content: unknown = (message as { content?: unknown }).content;
  return Array.isArray(content) ? content : [];
}

/**
 * One raw message as the provider must see it, or `undefined` when it was
 * transcript bookkeeping rather than context. Assistant tool calls whose result
 * never arrived are removed — a provider rejects a call without its result —
 * but every answered pair survives exactly as it was sent.
 */
function replayableRawMessage(
  message: AgentMessage,
  results: ReadonlySet<string>,
): AgentMessage | undefined {
  if (
    message.role === "system" ||
    !isContextRole(message) ||
    !isContextAssistant(message)
  ) {
    return undefined;
  }
  if (message.role === "toolResult") {
    const id = (message as { toolCallId?: unknown }).toolCallId;
    return typeof id === "string" && results.has(id) ? message : undefined;
  }
  if (message.role !== "assistant") return message;
  const blocks = contentBlocks(message);
  const kept = blocks.filter((block) => {
    const value = block as { type?: unknown; id?: unknown };
    return !(
      value.type === "toolCall" &&
      typeof value.id === "string" &&
      !results.has(value.id)
    );
  });
  if (kept.length === blocks.length) return message;
  if (kept.length === 0) return undefined;
  return { ...message, content: kept } as AgentMessage;
}

/**
 * The raw tail of a transcript, filtered to what a provider request can carry:
 * real messages and well-formed tool pairs, nothing synthesized.
 */
function replayableRawMessages(messages: readonly AgentMessage[]): AgentMessage[] {
  const results = new Set<string>();
  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    const id = (message as { toolCallId?: unknown }).toolCallId;
    if (typeof id === "string") results.add(id);
  }
  const replayed: AgentMessage[] = [];
  for (const message of messages) {
    const kept = replayableRawMessage(message, results);
    if (kept) replayed.push(kept);
  }
  return replayed;
}

/**
 * One accepted request: the operation that owns the queue plus, for a rebuild,
 * the projection it asked for. The mode and the anchor travel with the request
 * so a rebuild that is still queued — or one requested again while it waits —
 * installs exactly the projection the last accepted request named.
 */
type QueuedContextOperation = {
  operation: ContextCheckpointOperation;
  /** Projection the rebuild installs; absent on an undo. */
  mode?: ContextRebuildMode;
  /**
   * Durable id of the last message the rebuild projects (inclusive); absent
   * on an undo and on an unanchored rebuild, which projects everything.
   */
  anchorMessageId?: string;
};

/**
 * One queued operation per session.
 *
 * The request reply means "accepted", never "applied": the start event is
 * emitted only when the operation actually runs, and exactly one end event
 * follows every accepted request — applied, failed, or cancelled.
 */
export class ContextCheckpointLifecycle {
  private pending?: QueuedContextOperation;
  private inFlight?: QueuedContextOperation;

  constructor(private readonly host: ContextCheckpointHost) {}

  /** True while an operation waits for its boundary. */
  get queued(): boolean {
    return this.pending !== undefined;
  }

  /** The operation waiting for its boundary, when one is queued. */
  get queuedOperation(): ContextCheckpointOperation | undefined {
    return this.pending?.operation;
  }

  /**
   * The projection a queued rebuild will install, or `undefined` when nothing
   * is queued or the queued operation is an undo.
   */
  get queuedRebuildMode(): ContextRebuildMode | undefined {
    return this.pending?.operation === "rebuild"
      ? this.pending.mode
      : undefined;
  }

  /** The anchor a queued rebuild will project through, when it named one. */
  get queuedRebuildAnchor(): string | undefined {
    return this.pending?.operation === "rebuild"
      ? this.pending.anchorMessageId
      : undefined;
  }

  /**
   * Accept one operation, optionally asking a rebuild for a projection. A
   * duplicate of the queued or applying operation is coalesced into it; a
   * different operation is refused so rebuild and undo can never interleave on
   * the same context line.
   *
   * Coalescing keeps the newest requested mode and anchor together: the
   * queued rebuild has not run yet, so the projection it installs is the one
   * the last accepted request named. A newest request without an anchor
   * clears a queued one, so the pair wanted by the last caller always wins.
   */
  async request(
    operation: ContextCheckpointOperation,
    mode?: ContextRebuildMode,
    anchorMessageId?: string,
  ): Promise<boolean> {
    if (this.host.isDisposed()) return false;
    if (this.inFlight) return this.inFlight.operation === operation;
    const requested: QueuedContextOperation =
      operation === "rebuild"
        ? {
            operation,
            mode: mode ?? DEFAULT_CONTEXT_REBUILD_MODE,
            ...(anchorMessageId ? { anchorMessageId } : {}),
          }
        : { operation };
    if (this.pending) {
      if (this.pending.operation !== operation) return false;
      if (requested.mode) this.pending.mode = requested.mode;
      this.pending.anchorMessageId = requested.anchorMessageId;
      return true;
    }
    this.pending = requested;
    if (this.host.isBusy()) return true;
    return this.applyIfPending();
  }

  /** Run the queued operation; false when it produced nothing. */
  async applyIfPending(): Promise<boolean> {
    const request = this.pending;
    if (!request) return false;
    this.pending = undefined;
    this.inFlight = request;
    try {
      return request.operation === "undo"
        ? await this.runUndo()
        : await this.runRebuild(
            request.mode ?? DEFAULT_CONTEXT_REBUILD_MODE,
            request.anchorMessageId,
          );
    } finally {
      this.inFlight = undefined;
    }
  }

  /**
   * Drop a queued operation that will never run, emitting its terminal event so
   * a surface does not wait forever. An operation already applying is left to
   * finish and report for itself.
   */
  cancel(): void {
    const request = this.pending;
    this.pending = undefined;
    if (!request || this.inFlight) return;
    const operation = request.operation;
    // The operation never ran: its terminal event carries the turn-abort error
    // code and the operation's own strategy, so a surface can tell cancel from
    // failure and from a normal compaction.
    this.host.emit({
      type: "compaction_end",
      reason: "manual",
      ok: false,
      strategy: strategyOf(operation),
      willRetry: false,
      error: {
        code: "TURN_ABORTED",
        message:
          operation === "undo"
            ? "Context undo was cancelled"
            : "Context rebuild was cancelled",
      },
    });
  }

  private start(operation: ContextCheckpointOperation): void {
    this.host.emit({
      type: "compaction_start",
      reason: "manual",
      strategy: strategyOf(operation),
    });
  }

  private finishFailure(
    strategy: ContextCompactionStrategy,
    message: string,
    tokensBefore?: number,
  ): false {
    this.host.emitFailure(strategy, message, tokensBefore);
    return false;
  }

  /**
   * The latest real compaction, resolved by the shared lifecycle selector: a
   * rebuild projects from it and an undo returns to it. `undefined` means the
   * session never compacted normally, so the source is the raw history.
   */
  private baselineRecord(): ContextCompactionRecord | undefined {
    const lifecycle = contextLifecycle(this.host.checkpoints());
    if (!lifecycle.baseline) return undefined;
    return this.host
      .checkpoints()
      .find((record) => record.id === lifecycle.baseline?.id);
  }

  /** Provider view of the baseline checkpoint's own context, if any. */
  private baselineMessages(baseline: ContextCompactionRecord | undefined): AgentMessage[] {
    return baseline ? this.host.checkpointContextMessages(baseline) : [];
  }

  /**
   * The context the latest real compaction leaves in force through the current
   * boundary: its own provider view plus every replayable raw message recorded
   * after its `throughMessageId`, before any projection.
   *
   * Undo installs exactly this, and a rebuild prices its boundary against it —
   * the same starting point either way, never the projection already in force.
   */
  private restoredTail(
    baseline: ContextCompactionRecord | undefined,
    raw: readonly AgentMessage[],
  ): AgentMessage[] {
    const rawTail = this.host.normalizeToolCalls(replayableRawMessages(raw));
    return [...this.baselineMessages(baseline), ...rawTail];
  }

  private async runRebuild(
    mode: ContextRebuildMode,
    anchorMessageId?: string,
  ): Promise<boolean> {
    const strategy = strategyOf("rebuild");
    this.start("rebuild");
    // The projection starts at the latest real compaction: a rebuild never
    // resurrects raw messages that compaction already replaced.
    const baseline = this.baselineRecord();
    // The mode travels with the acquisition: only a message-flow rebuild reads
    // the visible rows provider replay had to drop.
    const source = this.host.rawMessagesAfter(baseline?.throughMessageId, mode);
    if (!source.found) {
      return this.finishFailure(
        strategy,
        "Context rebuild has no durable transcript boundary for the latest compaction",
      );
    }
    // An anchored rebuild projects from the start through the anchor message
    // inclusive, and installs its checkpoint through the anchor's own id:
    // every raw message after it then stays behind the boundary exactly as
    // messages after a tail rebuild's boundary do today. The anchor resolves
    // here, at apply time, against the same raw-after-baseline window the
    // projection reads — an anchor outside it (or no id namespace to resolve
    // against) refuses through the failure path instead of clamping to a
    // boundary the caller did not ask for.
    let projectThrough = source.messages.length;
    let anchoredThroughId: string | undefined;
    if (anchorMessageId) {
      const anchorIndex = (source.ids ?? []).indexOf(anchorMessageId);
      if (anchorIndex < 0) {
        return this.finishFailure(
          strategy,
          "Context rebuild anchor message is not in the transcript after the latest compaction",
        );
      }
      projectThrough = anchorIndex + 1;
      anchoredThroughId = anchorMessageId;
    }
    const projectMessages = source.messages.slice(0, projectThrough);
    const projectImageReferences = source.imageReferences?.slice(0, projectThrough);
    // Both projections restore the `@path` each attachment recorded in place of
    // the image block it drops, so the link stays in the model's view without
    // its bytes.
    const { messages, stats } =
      mode === "message_flow"
        ? projectMessageFlow(projectMessages, {
            imageReferences: projectImageReferences,
          })
        : projectTaskFlow(projectMessages, {
            imageReferences: projectImageReferences,
          });
    if (messages.length === 0) {
      return this.finishFailure(
        strategy,
        mode === "message_flow"
          ? "The transcript has no message flow to rebuild from"
          : "The transcript has no task flow to rebuild from",
      );
    }
    const throughId = anchoredThroughId ?? this.host.throughEntryId();
    if (!throughId) {
      return this.finishFailure(
        strategy,
        "Context rebuild has no durable transcript boundary",
      );
    }
    // The baseline summary is a real provider message, never projection input:
    // the pure projections keep only user/assistant/tool traffic and would drop
    // the compaction-summary role the model is already used to reading. The
    // notice closes the projected history, so every raw message recorded after
    // this checkpoint — and every later user turn — arrives behind the frame
    // that names the mode and tells the model what those records are.
    const retainedTail = [
      ...this.baselineMessages(baseline),
      ...messages,
      boundaryNoticeMessage(boundaryNoticeFor(mode), Date.now()),
    ];
    const checkpoint = this.host.createCheckpoint({
      preparation: {
        messagesToSummarize: [],
        turnPrefixMessages: [],
        retainedTail,
        isSplitTurn: false,
        // The boundary this rebuild replaces is the baseline plus the raw rows
        // after it, so that is what "before" means here — including the system
        // prompt and tool declarations the same estimator charges on both sides.
        tokensBefore: this.host.tailTokens(
          this.restoredTail(baseline, source.messages),
        ),
        fileOps: { read: new Set(), written: new Set(), edited: new Set() },
        settings: {
          enabled: this.host.isCompactionEnabled(),
          reserveTokens: 0,
          keepRecentTokens: 0,
        },
        firstKeptEntryId: throughId,
      },
      throughMessageId: throughId,
      summary: summaryMarkerFor(mode),
      details: {
        strategy: "task_flow",
        // The projection is recorded, not inferred: a restored runtime replays
        // the window under the mode that produced it, and the family stays
        // `task_flow` so one tail shape and one undo line serve both modes.
        rebuildMode: mode,
        taskFlow: stats,
        retainedTailShape: TASK_FLOW_RETAINED_TAIL_SHAPE,
        retainedTailMode: "completed_turn",
      },
    });
    const persisted = await this.host.persistCheckpoint(checkpoint, strategy);
    if (persisted === "persisted") return true;
    if (persisted === "oversized") {
      // `persistCheckpoint` reports a failed write itself; an oversized
      // checkpoint has to be reported here or the request would look accepted.
      this.finishFailure(
        strategy,
        "Context rebuild could not reduce the transcript below the safe model budget",
        checkpoint.tokensBefore,
      );
    }
    return false;
  }

  private async runUndo(): Promise<boolean> {
    const strategy = strategyOf("undo");
    this.start("undo");
    const lifecycle = contextLifecycle(this.host.checkpoints());
    const undo = lifecycle.undo;
    if (!undo) {
      return this.finishFailure(strategy, "There is no context rebuild to undo");
    }
    // Undo returns to the latest real compaction's own view — never to an
    // earlier rebuild — plus every raw message after that compaction, including
    // the ones sent after the rebuild. Without a compaction the baseline is the
    // whole raw transcript.
    const baseline = this.baselineRecord();
    const source = this.host.rawMessagesAfter(baseline?.throughMessageId);
    if (!source.found) {
      return this.finishFailure(
        strategy,
        "Context undo has no durable transcript boundary for the latest compaction",
      );
    }
    const retainedTail = this.restoredTail(baseline, source.messages);
    if (retainedTail.length === 0) {
      return this.finishFailure(
        strategy,
        "The transcript has no context to restore",
      );
    }
    const throughId = this.host.throughEntryId();
    if (!throughId) {
      return this.finishFailure(
        strategy,
        "Context undo has no durable transcript boundary",
      );
    }
    const checkpoint = this.host.createCheckpoint({
      preparation: {
        messagesToSummarize: [],
        turnPrefixMessages: [],
        retainedTail,
        isSplitTurn: false,
        tokensBefore: this.host.beforeTokens(),
        fileOps: { read: new Set(), written: new Set(), edited: new Set() },
        settings: {
          enabled: this.host.isCompactionEnabled(),
          reserveTokens: 0,
          keepRecentTokens: 0,
        },
        firstKeptEntryId: throughId,
      },
      throughMessageId: throughId,
      summary: CONTEXT_RESTORE_SUMMARY_MARKER,
      details: {
        strategy: "context_restore",
        undoOf: undo.target.id,
        retainedTailShape: CONTEXT_RESTORE_RETAINED_TAIL_SHAPE,
        retainedTailMode: "completed_turn",
      },
    });
    // Preview what the restored view would cost before anything is appended or
    // installed: an undo that immediately trips automatic compaction would
    // replace one problem with another, so it is refused and the current view
    // stays exactly as it is.
    const budget = this.host.candidateBudget(checkpoint);
    if (budget.tokens >= automaticCompactionThresholdFor(budget)) {
      return this.finishFailure(
        strategy,
        "Context undo was refused: the restored context would immediately require automatic compaction",
        checkpoint.tokensBefore,
      );
    }
    const persisted = await this.host.persistCheckpoint(checkpoint, strategy);
    return persisted === "persisted";
  }
}

/** The fixed summary marker the requested projection records. */
function summaryMarkerFor(mode: ContextRebuildMode): string {
  return mode === "message_flow"
    ? MESSAGE_FLOW_SUMMARY_MARKER
    : TASK_FLOW_SUMMARY_MARKER;
}

/** The boundary notice that closes the requested projection's window. */
function boundaryNoticeFor(mode: ContextRebuildMode): string {
  return mode === "message_flow"
    ? MESSAGE_FLOW_BOUNDARY_NOTICE
    : TASK_FLOW_BOUNDARY_NOTICE;
}

function strategyOf(
  operation: ContextCheckpointOperation,
): ContextCompactionStrategy {
  return operation === "undo" ? "context_restore" : "task_flow";
}
