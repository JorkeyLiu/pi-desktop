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
      const texts = responses.has(index)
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
