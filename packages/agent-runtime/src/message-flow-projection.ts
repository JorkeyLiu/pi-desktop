/**
 * Deterministic message-flow projection.
 *
 * A message-flow rebuild keeps what was said and drops what was done. It is
 * the same deterministic rebuild as task flow — the same checkpoint family,
 * the same retained tail shape, the same replay — with a narrower filter over
 * the raw transcript:
 *
 * - Every user message survives with its own role, order, text, and the
 *   `@path` reference each attachment recorded. Original image bytes never
 *   survive, exactly as in task flow; the link the user placed between words
 *   does.
 * - An assistant's direct replies survive. "Direct reply" is the transcript's
 *   own rule, shared with the UI through `selectTurnResponseIndexes`: the
 *   content-bearing trailing message of a turn, plus every record of a
 *   failure. Text followed by more work was progress, and progress is
 *   dropped; so are thinking, hosted-search payloads, and every ordinary tool
 *   or delegation receipt.
 * - The pairs that are semantic input rather than work are a successful
 *   `Skill` load and a successful `asktool` question: the loaded document, the
 *   real question, and the real answer the user gave are kept together. A call
 *   is never kept without its result, and a result is never kept without its
 *   call, so the prefix stays provider-valid.
 *
 * There are no historical receipts here at all. A message-flow rebuild is for
 * a session whose value is the conversation: the checklist, the tool traffic,
 * and the delegation records are host state the next turn can re-read, not
 * something this projection restates. It never invents a receipt to stand in
 * for something it dropped.
 *
 * Validity: failed, aborted and deferred assistant frames are not replayable,
 * but the visible text an error record carried is. Such a message is replayed
 * as a plain historical assistant message rather than as a frame the next
 * provider request would refuse.
 *
 * The function reads no checkpoint and no previously projected tail, so
 * repeated rebuilds derive the same prefix from the same transcript.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
  selectTurnResponseIndexes,
  TurnResponseSelector,
  type TaskFlowStats,
  type TurnPartShape,
} from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import {
  contentBlocks,
  isPreservedPairTool,
  keptTextBlock,
  projectedCall,
  projectedToolResult,
  projectedUserContent,
  projectTaskFlow,
  SKILL_TOOL_NAME,
  type ProjectedCall,
} from "./task-flow-projection.js";

/**
 * Fixed, non-narrative checkpoint summary for a message-flow rebuild. The host
 * rejects an empty summary and the model never reads this text: the retained
 * tail is emitted instead of a compaction summary message, so the marker only
 * names what the checkpoint is.
 */
export const MESSAGE_FLOW_SUMMARY_MARKER =
  "[message-flow rebuild: the conversation was rebuilt deterministically from the raw transcript; no model summary was generated]";

/**
 * What the caller knows about the transcript beyond the provider messages.
 * Aligned with `source`: `imageReferences[i]` lists the `@path` text recorded
 * for each image block of `source[i]`, so the projection can put the reference
 * back where it drops the block. No path is ever derived from image data.
 */
export type MessageFlowProjectionOptions = {
  imageReferences?: ReadonlyArray<readonly string[] | undefined>;
  /**
   * Hybrid head only: honor the explicit finality stamp in both directions.
   * Drop the text of an assistant explicitly stamped `non_final`, even when
   * the structural selector reads it as its turn's trailing reply (a steer
   * or a new user turn ended that turn on progress); and retain the text of
   * an assistant explicitly stamped `final` even when later work in the
   * same turn retired it from structural selection — the stamp is
   * execution-end evidence, as the cut finder already reads it. Error
   * records and provider-refused visible-only settles keep their plain
   * text exactly as this projection always has.
   */
  suppressNonFinalTexts?: boolean;
  /** Source indexes whose visible text is retained despite a `non_final` stamp. */
  providerRefusedIndexes?: ReadonlySet<number>;
};

/**
 * One turn of the transcript: a user boundary plus the work that followed.
 * The one segmentation every transcript consumer shares — the message-flow
 * selector, and the busy-rebuild freeze that must split a window at the
 * same turn boundary the selector sees.
 */
export type TranscriptTurn = {
  /** First source index of the turn. */
  start: number;
  /** One past the last source index of the turn. */
  end: number;
  /** UI-equivalent parts, in the order the transcript presents them. */
  parts: TurnPartShape[];
  /** Source index of each part, in the order `parts` was built. */
  partIndexes: number[];
};

/**
 * Split a transcript into turns: every user message opens a turn, every
 * system message closes the turn it follows without opening one, and work
 * recorded before any user message still belongs to a turn of its own.
 * `openTurn` is the turn still in force at the window's end — the one a
 * later message could still join — or `undefined` when a system row (or an
 * empty window) left none open.
 */
export function segmentTranscriptTurns(source: readonly AgentMessage[]): {
  turns: TranscriptTurn[];
  openTurn?: TranscriptTurn;
} {
  const turns: TranscriptTurn[] = [];
  let turn: TranscriptTurn | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const message = source[index]!;
    if (message.role === "system") {
      turn = undefined;
      continue;
    }
    if (message.role === "user") {
      turn = { start: index, end: index + 1, parts: [], partIndexes: [] };
      turns.push(turn);
      continue;
    }
    if (!turn) {
      turn = { start: index, end: index + 1, parts: [], partIndexes: [] };
      turns.push(turn);
    }
    turn.end = index + 1;
    if (message.role === "toolResult") {
      turn.parts.push({ kind: "activity" });
      turn.partIndexes.push(index);
      continue;
    }
    if (message.role !== "assistant") continue;
    for (const part of assistantParts(message)) {
      turn.parts.push(part);
      turn.partIndexes.push(index);
    }
  }
  return { turns, openTurn: turn };
}

/** Whether the assistant message records a failure the user must still see. */
function assistantHasError(message: AgentMessage): boolean {
  const fields = message as { stopReason?: unknown; errorMessage?: unknown };
  return (
    fields.stopReason === "error" || typeof fields.errorMessage === "string"
  );
}

/**
 * Parts one assistant message contributes to its turn, in transcript order.
 *
 * This mirrors how the transcript groups an assistant fragment: thinking,
 * hosted-search rounds and tool calls are activity, and the text beside them is
 * a message. A fragment with no text and no work is never a reply, and a
 * failure is kept even when more activity follows it.
 */
function assistantParts(message: AgentMessage): TurnPartShape[] {
  const blocks = contentBlocks(message);
  const hasThinking = blocks.some(
    (block) => isRecord(block) && block.type === "thinking",
  );
  const hasHostedSearch = blocks.some(
    (block) => isRecord(block) && block.type === "hostedSearch",
  );
  const hasToolCall = blocks.some((block) => projectedCall(block) !== undefined);
  const hasContent = blocks.some((block) => keptTextBlock(block) !== undefined);
  const hasError = assistantHasError(message);
  const parts: TurnPartShape[] = [];
  if (hasThinking || hasHostedSearch || hasToolCall) {
    parts.push({ kind: "activity" });
  }
  if (hasContent || !hasThinking || hasError) {
    parts.push({ kind: "message", hasContent, hasError });
  }
  return parts;
}

/** The assistant message as a provider-valid reply, without failure fields. */
function projectedReply(
  message: AgentMessage,
  content: unknown[],
  stopReason: "stop" | "toolUse",
): AgentMessage {
  const base = { ...(message as unknown as Record<string, unknown>) };
  // The recorded frame was a failure or an interruption; the kept text is an
  // ordinary historical assistant message, so the fields that made it a
  // refused frame do not travel with it.
  delete base.error;
  delete base.errorMessage;
  return { ...base, content, stopReason } as unknown as AgentMessage;
}

/**
 * A provider-refused assistant row as the task slice carries it: the visible
 * text the reader saw, as plain history. Thinking blocks ride along only so
 * the task projection counts them as dropped; tool calls, hosted search and
 * images never travel, and the failure fields that made the frame refused
 * are stripped with the stop reason normalized — the same visible-only
 * handling the message-flow slice has always applied to such settles. A
 * row with no visible text projects to nothing under task flow.
 */
function plainRefusedHistory(message: AgentMessage): AgentMessage {
  const content = contentBlocks(message).filter(
    (block) =>
      keptTextBlock(block) !== undefined ||
      (isRecord(block) && block.type === "thinking"),
  );
  return projectedReply(message, content, "stop");
}

/**
 * Build the deterministic message-flow prefix from raw transcript messages.
 */
export function projectMessageFlow(
  source: readonly AgentMessage[],
  options: MessageFlowProjectionOptions = {},
): {
  messages: AgentMessage[];
  stats: TaskFlowStats;
} {
  const stats: TaskFlowStats = {
    version: 1,
    sourceMessages: source.length,
    projectedMessages: 0,
    preservedUsers: 0,
    preservedAssistants: 0,
    droppedThinking: 0,
    toolReceipts: 0,
    hostedSearchReceipts: 0,
    delegations: 0,
    skillCalls: 0,
    askToolCalls: 0,
    todoWrites: 0,
    droppedMessages: 0,
    truncatedReceipts: 0,
  };

  /** Every recorded result, by the call it answers. First record wins. */
  const results = new Map<string, ToolResultMessage>();
  for (const message of source) {
    if (message.role !== "toolResult") continue;
    const id = (message as { toolCallId?: unknown }).toolCallId;
    if (typeof id === "string" && id && !results.has(id)) {
      results.set(id, message as ToolResultMessage);
    }
  }

  // Turns split at every user and system message (see
  // `segmentTranscriptTurns`). The system declarations are carried by the
  // checkpoint's own journal, not by the projected tail, but they still end
  // the turn they precede so a later fragment cannot make the previous text
  // look like a final answer. The counts the segmentation used to carry
  // ride along here, over the same source rows.
  for (const message of source) {
    if (message.role === "assistant") {
      for (const block of contentBlocks(message)) {
        if (isRecord(block) && block.type === "thinking") {
          stats.droppedThinking += 1;
        }
      }
    } else if (
      message.role === "system" ||
      (message.role !== "user" && message.role !== "toolResult")
    ) {
      stats.droppedMessages += 1;
    }
  }
  const { turns } = segmentTranscriptTurns(source);

  /** Assistant messages that are direct replies to the user. */
  const responses = new Set<number>();
  /** The real `asktool` call pairs an assistant message carries. */
  const pairCalls = new Map<number, ProjectedCall[]>();
  for (const current of turns) {
    for (const position of selectTurnResponseIndexes(current.parts)) {
      responses.add(current.partIndexes[position]!);
    }
    for (let index = current.start; index < current.end; index += 1) {
      const message = source[index]!;
      if (message.role !== "assistant") continue;
      for (const block of contentBlocks(message)) {
        const call = projectedCall(block);
        if (!call || !isPreservedPairTool(call.name)) continue;
        const result = results.get(call.id);
        // A failed or skipped preserved call never becomes instruction, and
        // an unanswered one is an outstanding call, not history.
        if (!result || result.isError) continue;
        const calls = pairCalls.get(index);
        if (calls) calls.push(call);
        else pairCalls.set(index, [call]);
      }
    }
  }

  const messages: AgentMessage[] = [];
  /** Call ids whose result this projection kept as a real pair. */
  const pairResultIds = new Set<string>();

  for (const current of turns) {
    for (let index = current.start; index < current.end; index += 1) {
      const message = source[index]!;
      if (message.role === "user") {
        const content = projectedUserContent(
          (message as { content?: unknown }).content,
          options.imageReferences?.[index],
        );
        if (!content) {
          stats.droppedMessages += 1;
          continue;
        }
        messages.push({ ...message, content } as AgentMessage);
        stats.preservedUsers += 1;
        continue;
      }
      if (message.role === "toolResult") {
        const id = (message as { toolCallId?: unknown }).toolCallId;
        if (typeof id === "string" && pairResultIds.has(id)) {
          messages.push(projectedToolResult(message));
        } else {
          // A receipt, a delegation report, or a result whose call is gone:
          // nothing here is conversation, and an orphan result would be
          // rejected by the provider.
          stats.droppedMessages += 1;
        }
        continue;
      }
      if (message.role !== "assistant") {
        stats.droppedMessages += 1;
        continue;
      }
      const calls = pairCalls.get(index) ?? [];
      const suppressStampedProgress =
        options.suppressNonFinalTexts === true &&
        explicitFinality(message) === "non_final" &&
        !assistantHasError(message) &&
        !(options.providerRefusedIndexes?.has(index) ?? false);
      const retainStampedFinal =
        options.suppressNonFinalTexts === true &&
        explicitFinality(message) === "final" &&
        !assistantHasError(message) &&
        !(options.providerRefusedIndexes?.has(index) ?? false) &&
        !contentBlocks(message).some(
          (block) => isRecord(block) && block.type === "toolCall",
        );
      const texts =
        (responses.has(index) || retainStampedFinal) && !suppressStampedProgress
          ? contentBlocks(message).flatMap((block) => {
              const text = keptTextBlock(block);
              return text ? [text] : [];
            })
          : [];
      if (texts.length === 0 && calls.length === 0) {
        stats.droppedMessages += 1;
        continue;
      }
      const content: unknown[] = [...texts, ...calls.map((call) => ({
        type: "toolCall",
        id: call.id,
        name: call.name,
        arguments: call.arguments,
      }))];
      for (const call of calls) {
        pairResultIds.add(call.id);
        if (call.name === SKILL_TOOL_NAME) stats.skillCalls += 1;
        else stats.askToolCalls += 1;
      }
      messages.push(
        projectedReply(message, content, calls.length > 0 ? "toolUse" : "stop"),
      );
      stats.preservedAssistants += 1;
    }
  }

  stats.projectedMessages = messages.length;
  return { messages, stats };
}

/**
 * Fixed, non-narrative checkpoint summary for a hybrid manual rebuild. Same
 * role as the message-flow marker: the host rejects an empty summary and the
 * model never reads this text.
 */
export const HYBRID_FLOW_SUMMARY_MARKER =
  "[hybrid rebuild: the conversation was rebuilt deterministically from the raw transcript at the latest finalized response; no model summary was generated]";

/** Stop reasons that can never be a positively finalized response. */
const NON_FINAL_STOP_REASONS = new Set([
  "error",
  "length",
  "aborted",
  "deferred",
  "toolUse",
]);

/** Row statuses that can never be a positively finalized response. */
const NON_FINAL_STATUSES = new Set(["error", "aborted", "streaming"]);

/** The runtime's explicit finality stamp on one message, when it carries one. */
function explicitFinality(message: AgentMessage): "final" | "non_final" | undefined {
  const value = (message as { responseFinality?: unknown }).responseFinality;
  return value === "final" || value === "non_final" ? value : undefined;
}

/**
 * Whether one assistant message is positive evidence of a finalized
 * user-facing response, independent of where a turn boundary fell.
 *
 * An explicit `non_final` stamp is a hard no: it must never fall back to
 * structural selection. Every candidate — stamped or legacy — must carry
 * visible text, carry no tool calls, and carry no error/abort/length/tool-use
 * evidence in its stop reason, row status, or error fields. An explicit
 * `final` stamp then qualifies on its own; a legacy row (no stamp) qualifies
 * only as its turn's trailing response candidate, the existing structural
 * rule — never for being an error record, progress text, or a tool round.
 * Indexes the caller blocked (provider-refused visible-only rows, or the
 * still-open turn of a frozen prefix) never qualify under either rule.
 */
function isPositivelyFinalResponse(
  message: AgentMessage,
  structuralCandidate: boolean,
  blocked: boolean,
): boolean {
  if (blocked || message.role !== "assistant") return false;
  const finality = explicitFinality(message);
  if (finality === "non_final") return false;
  const fields = message as {
    stopReason?: unknown;
    status?: unknown;
    error?: unknown;
  };
  if (typeof fields.stopReason === "string" && NON_FINAL_STOP_REASONS.has(fields.stopReason)) {
    return false;
  }
  if (typeof fields.status === "string" && NON_FINAL_STATUSES.has(fields.status)) {
    return false;
  }
  if (assistantHasError(message) || fields.error !== undefined) return false;
  const blocks = contentBlocks(message);
  if (!blocks.some((block) => keptTextBlock(block) !== undefined)) return false;
  if (
    blocks.some(
      (block) => isRecord(block) && block.type === "toolCall",
    )
  ) {
    return false;
  }
  return finality === "final" || structuralCandidate;
}

/**
 * Index of the latest positively finalized user-facing assistant response in
 * one eligible history, or `undefined` when none qualifies. The search spans
 * every turn — a steer, a stop-and-continue, a topic change, an error, a
 * crash, or a retry after the final response does not retire it — and stops
 * at no user or turn boundary: the cut is the response itself.
 */
export function findLatestFinalResponseIndex(
  source: readonly AgentMessage[],
  options: {
    blockedIndexes?: ReadonlySet<number>;
    /**
     * The source is a prefix cut inside its last turn (an anchor or freeze
     * stopped there while the turn continued beyond the slice). The last
     * turn's trailing text is then only slice-trailing, not turn-trailing:
     * it may be progress the very next row retires, so it never legacy-
     * qualifies. An explicit `final` stamp in that turn still qualifies —
     * execution-end evidence does not depend on the slice boundary. Closed
     * earlier turns are unaffected. Bare legacy text at a true EOF with no
     * stamp and no stop-status evidence remains structurally ambiguous and
     * is read by the existing candidate rule; callers cut inside a turn
     * must say so via this flag instead of letting the slice impersonate
     * an ended turn.
     */
    truncatedTail?: boolean;
  } = {},
): number | undefined {
  const { turns } = segmentTranscriptTurns(source);
  const structuralCandidates = new Set<number>();
  for (const [position, turn] of turns.entries()) {
    if (options.truncatedTail && position === turns.length - 1) continue;
    const selector = new TurnResponseSelector();
    for (const part of turn.parts) selector.push(part);
    const candidate = selector.candidateIndex();
    if (candidate >= 0) structuralCandidates.add(turn.partIndexes[candidate]!);
  }
  let latest: number | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const message = source[index]!;
    if (message.role !== "assistant") continue;
    if (
      isPositivelyFinalResponse(
        message,
        structuralCandidates.has(index),
        options.blockedIndexes?.has(index) ?? false,
      )
    ) {
      latest = index;
    }
  }
  return latest;
}

/** Options of the hybrid projection: message-flow options plus blocked cut indexes. */
export type HybridFlowProjectionOptions = MessageFlowProjectionOptions & {
  /** Source indexes that can never be the cut (see `findLatestFinalResponseIndex`). */
  blockedIndexes?: ReadonlySet<number>;
  /** The slice ends inside its last turn; see `findLatestFinalResponseIndex`. */
  truncatedTail?: boolean;
  /**
   * Source indexes provider replay refuses (visible-only failed/aborted
   * settles). Neither slice may cut at them. The message-flow slice keeps
   * their visible text exactly as message flow always has, and the
   * task-flow slice keeps that same visible text as plain history — error
   * observability does not depend on which side of the cut a failure falls,
   * and a restored frame whose stop reason was normalized away reads the
   * same as the live frame it came from.
   */
  providerRefusedIndexes?: ReadonlySet<number>;
};

/** Honest summed counters of two slice projections over one source. */
function sumHybridStats(a: TaskFlowStats, b: TaskFlowStats): TaskFlowStats {
  return {
    version: 1,
    sourceMessages: a.sourceMessages + b.sourceMessages,
    projectedMessages: a.projectedMessages + b.projectedMessages,
    preservedUsers: a.preservedUsers + b.preservedUsers,
    preservedAssistants: a.preservedAssistants + b.preservedAssistants,
    droppedThinking: a.droppedThinking + b.droppedThinking,
    toolReceipts: a.toolReceipts + b.toolReceipts,
    hostedSearchReceipts: a.hostedSearchReceipts + b.hostedSearchReceipts,
    delegations: a.delegations + b.delegations,
    skillCalls: a.skillCalls + b.skillCalls,
    askToolCalls: a.askToolCalls + b.askToolCalls,
    todoWrites: a.todoWrites + b.todoWrites,
    droppedMessages: a.droppedMessages + b.droppedMessages,
    truncatedReceipts: a.truncatedReceipts + b.truncatedReceipts,
  };
}

/**
 * The single deterministic manual-rebuild projection: message flow through
 * the latest positively finalized response inclusive, task flow strictly
 * after it. No finalized response rebuilds the whole history as task flow;
 * a finalized response at the very end rebuilds it all as message flow. The
 * two slices are projected independently — no receipt, todo list, or pair is
 * synthesized across the cut — and tool pairs never tear, because each slice
 * keeps the existing projections' own pair rules over the rows it read.
 */
export function projectHybridFlow(
  source: readonly AgentMessage[],
  options: HybridFlowProjectionOptions = {},
): {
  messages: AgentMessage[];
  stats: TaskFlowStats;
} {
  const cut = findLatestFinalResponseIndex(source, {
    blockedIndexes: options.blockedIndexes,
    truncatedTail: options.truncatedTail,
  });
  const refused = options.providerRefusedIndexes ?? new Set<number>();
  /**
   * The task-flow rows of one slice. Provider-refused assistant rows ride
   * along as plain visible history (see `plainRefusedHistory`); every other
   * row passes through untouched, so the task projection counts each source
   * row exactly once.
   */
  const taskSlice = (
    from: number,
    to: number,
  ): { messages: AgentMessage[]; imageReferences?: (readonly string[] | undefined)[] } => {
    const messages: AgentMessage[] = [];
    const imageReferences: (readonly string[] | undefined)[] = [];
    for (let index = from; index < to; index += 1) {
      const message = source[index]!;
      messages.push(
        refused.has(index) && message.role === "assistant"
          ? plainRefusedHistory(message)
          : message,
      );
      imageReferences.push(options.imageReferences?.[index]);
    }
    return { messages, imageReferences };
  };
  if (cut === undefined) {
    const slice = taskSlice(0, source.length);
    return projectTaskFlow(slice.messages, {
      imageReferences: slice.imageReferences,
    });
  }
  if (cut >= source.length - 1) {
    return projectMessageFlow(source, {
      imageReferences: options.imageReferences,
      suppressNonFinalTexts: true,
      providerRefusedIndexes: refused,
    });
  }
  const prior = projectMessageFlow(source.slice(0, cut + 1), {
    imageReferences: options.imageReferences?.slice(0, cut + 1),
    suppressNonFinalTexts: true,
    providerRefusedIndexes: refused,
  });
  const slice = taskSlice(cut + 1, source.length);
  const current = projectTaskFlow(slice.messages, {
    imageReferences: slice.imageReferences,
  });
  return {
    messages: [...prior.messages, ...current.messages],
    stats: sumHybridStats(prior.stats, current.stats),
  };
}
