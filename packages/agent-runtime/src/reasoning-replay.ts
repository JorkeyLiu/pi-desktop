/**
 * Preserve signed reasoning across context compaction (#296).
 *
 * Codex-shaped checkpoints drop assistant turns (and their thinking) from the
 * retained tail so tool calls cannot strand. A checkpoint may carry the last
 * few signed thinking turns in `details.retainedReasoning`; replay uses only
 * turns whose original provider signature survived. Unsigned turns are not
 * reconstructed: the signature cannot be invented without changing the wire.
 *
 * Each replayed assistant keeps the api/provider/model recorded on its own
 * turn. The shared request projection drops thinking from foreign models and
 * supplies a minimal body for signed thinking-only assistants just before the
 * provider call, so no identity rewriting or reasoning stand-in is needed here.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";

/** Cap how many pre-compaction thinking turns ride inside the checkpoint. */
export const MAX_RETAINED_REASONING_TURNS = 3;

/** Per-field character budget so a checkpoint cannot balloon on one long think. */
export const MAX_RETAINED_REASONING_FIELD_CHARS = 4_000;

export type RetainedReasoningTurn = {
  thinking: string;
  text: string;
  /** Original provider signature, preserved verbatim when one exists. */
  thinkingSignature?: string;
  /** Opaque/encrypted marker captured with the thinking block. */
  thinkingRedacted?: boolean;
  /** Identity recorded on the source assistant. */
  api?: AssistantMessage["api"];
  provider?: string;
  model?: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncateField(value: string): string {
  if (value.length <= MAX_RETAINED_REASONING_FIELD_CHARS) return value;
  return `${value.slice(0, MAX_RETAINED_REASONING_FIELD_CHARS)}…`;
}

function signatureOf(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function assistantThinkingText(message: AssistantMessage): {
  thinking: string;
  text: string;
  thinkingSignature?: string;
  thinkingRedacted?: boolean;
} {
  const thinking: string[] = [];
  const text: string[] = [];
  let thinkingSignature: string | undefined;
  let thinkingRedacted: boolean | undefined;
  for (const block of message.content) {
    if (block === null || typeof block !== "object") continue;
    if (block.type === "thinking" && typeof block.thinking === "string") {
      const value = block.thinking.trim();
      if (value) {
        thinking.push(value);
        if (thinkingSignature === undefined) {
          thinkingSignature = signatureOf(block.thinkingSignature);
        }
        if (thinkingRedacted === undefined && block.redacted === true) {
          thinkingRedacted = true;
        }
      }
    } else if (block.type === "text" && typeof block.text === "string") {
      const value = block.text.trim();
      if (value) text.push(value);
    }
  }
  return {
    thinking: thinking.join("\n"),
    text: text.join("\n"),
    ...(thinkingSignature ? { thinkingSignature } : {}),
    ...(thinkingRedacted ? { thinkingRedacted } : {}),
  };
}

/**
 * Collect the newest assistant turns that still carry thinking, newest-last,
 * for storage in checkpoint details. Tool-call blocks are dropped on purpose.
 */
export function harvestRetainedReasoning(
  messages: readonly AgentMessage[],
  limit = MAX_RETAINED_REASONING_TURNS,
): RetainedReasoningTurn[] {
  const selected: RetainedReasoningTurn[] = [];
  for (let index = messages.length - 1; index >= 0 && selected.length < limit; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== "assistant") continue;
    const assistant = message as AssistantMessage;
    const parts = assistantThinkingText(assistant);
    if (!parts.thinking) continue;
    selected.push({
      thinking: truncateField(parts.thinking),
      text: truncateField(parts.text),
      ...(parts.thinkingSignature ? { thinkingSignature: parts.thinkingSignature } : {}),
      ...(parts.thinkingRedacted ? { thinkingRedacted: parts.thinkingRedacted } : {}),
      ...(typeof assistant.api === "string" ? { api: assistant.api } : {}),
      ...(typeof assistant.provider === "string" && assistant.provider
        ? { provider: assistant.provider }
        : {}),
      ...(typeof assistant.model === "string" && assistant.model
        ? { model: assistant.model }
        : {}),
    });
  }
  return selected.reverse();
}

/**
 * Read `details.retainedReasoning` from a checkpoint without trusting shape.
 * A turn without an original signature cannot be replayed faithfully and is
 * omitted; its visible text was already part of the summary or tail.
 */
export function retainedReasoningFromDetails(
  details: unknown,
): RetainedReasoningTurn[] {
  if (!isRecord(details) || !Array.isArray(details.retainedReasoning)) return [];
  const turns: RetainedReasoningTurn[] = [];
  for (const entry of details.retainedReasoning) {
    if (!isRecord(entry)) continue;
    if (typeof entry.thinking !== "string" || !entry.thinking.trim()) continue;
    const thinkingSignature = signatureOf(entry.thinkingSignature);
    if (thinkingSignature === undefined) continue;
    turns.push({
      thinking: truncateField(entry.thinking.trim()),
      text:
        typeof entry.text === "string" && entry.text.trim()
          ? truncateField(entry.text.trim())
          : "",
      thinkingSignature,
      ...(entry.thinkingRedacted === true ? { thinkingRedacted: true } : {}),
      ...(typeof entry.api === "string" ? { api: entry.api as AssistantMessage["api"] } : {}),
      ...(typeof entry.provider === "string" && entry.provider
        ? { provider: entry.provider }
        : {}),
      ...(typeof entry.model === "string" && entry.model
        ? { model: entry.model }
        : {}),
    });
    if (turns.length >= MAX_RETAINED_REASONING_TURNS) break;
  }
  return turns;
}

/**
 * Rebuild signed reasoning assistants under the identity each turn recorded.
 * Unsigned or unidentified turns are skipped: replay must not synthesize a
 * signature, provider, or model. Thinking-only turns get their body stand-in
 * in the request projection, not here.
 */
export function retainedReasoningToMessages(
  turns: readonly RetainedReasoningTurn[],
  timestamp: number,
): AssistantMessage[] {
  const messages: AssistantMessage[] = [];
  for (const [index, turn] of turns.entries()) {
    const signature = signatureOf(turn.thinkingSignature);
    if (signature === undefined || !turn.api || !turn.provider || !turn.model) continue;
    const content: AssistantMessage["content"] = [
      {
        type: "thinking",
        thinking: turn.thinking,
        thinkingSignature: signature,
        ...(turn.thinkingRedacted === true ? { redacted: true } : {}),
      },
    ];
    if (turn.text.trim()) content.push({ type: "text", text: turn.text });
    messages.push({
      role: "assistant",
      content,
      api: turn.api,
      provider: turn.provider,
      model: turn.model,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: timestamp + index,
    } as AssistantMessage);
  }
  return messages;
}
