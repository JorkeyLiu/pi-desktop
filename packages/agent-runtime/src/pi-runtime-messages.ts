import type { Message } from "@earendil-works/pi-ai";
import { hostedSearchReplayProjection } from "@earendil-works/pi-ai/utils/hosted-search";
import type { AgentMessage } from "@earendil-works/pi-agent-core";

export type CompactionSummaryMessage = {
  role: "compactionSummary";
  summary: string;
  tokensBefore: number;
  timestamp: number;
};

export type BranchSummaryMessage = {
  role: "branchSummary";
  summary: string;
  fromId: string | null;
  timestamp: number;
};

type BashExecutionMessage = {
  role: "bashExecution";
  command: string;
  output: string;
  exitCode?: number;
  cancelled: boolean;
  truncated: boolean;
  fullOutputPath?: string;
  timestamp: number;
  excludeFromContext?: boolean;
};

type CustomMessage = {
  role: "custom";
  content: string | Message["content"];
  timestamp: number;
};

type RuntimeMessage =
  | AgentMessage
  | CompactionSummaryMessage
  | BranchSummaryMessage
  | BashExecutionMessage
  | CustomMessage;

export const COMPACTION_SUMMARY_PREFIX =
  "The conversation history before this point was compacted into the following summary:\n\n<summary>\n";
export const COMPACTION_SUMMARY_SUFFIX = "\n</summary>";
export const BRANCH_SUMMARY_PREFIX =
  "The following is a summary of a branch that this conversation came back from:\n\n<summary>\n";
export const BRANCH_SUMMARY_SUFFIX = "</summary>";

function normalizeTimestamp(timestamp: string | number): number {
  return typeof timestamp === "number" ? timestamp : new Date(timestamp).getTime();
}

export function createCompactionSummaryMessage(
  summary: string,
  tokensBefore: number,
  timestamp: string | number,
): CompactionSummaryMessage {
  return {
    role: "compactionSummary",
    summary,
    tokensBefore,
    timestamp: normalizeTimestamp(timestamp),
  };
}

export function createBranchSummaryMessage(
  summary: string,
  fromId: string | null,
  timestamp: string | number,
): BranchSummaryMessage {
  return {
    role: "branchSummary",
    summary,
    fromId,
    timestamp: normalizeTimestamp(timestamp),
  };
}

export function bashExecutionToText(message: BashExecutionMessage): string {
  let text = `Ran \`${message.command}\`\n`;
  if (message.output) text += `\`\`\`\n${message.output}\n\`\`\``;
  else text += "(no output)";
  if (message.cancelled) text += "\n\n(command cancelled)";
  else if (message.exitCode !== undefined && message.exitCode !== 0) {
    text += `\n\nCommand exited with code ${message.exitCode}`;
  }
  if (message.truncated && message.fullOutputPath) {
    text += `\n\n[Output truncated. Full output: ${message.fullOutputPath}]`;
  }
  return text;
}

/**
 * Minimal non-empty assistant content for a signed reasoning-only turn.
 * The upstream adapter otherwise drops the whole message before it can put
 * `reasoning_details` / `reasoning_opaque` on the wire.
 */
export const REASONING_REPLAY_STANDIN = ".";

/** The api/provider/model triple pi-ai compares for same-model replay. */
export type RequestModelIdentity = {
  api: string;
  provider: string;
  model: string;
};

function isSameRequestModel(message: Message, identity: RequestModelIdentity): boolean {
  const row = message as { api?: unknown; provider?: unknown; model?: unknown };
  return row.api === identity.api && row.provider === identity.provider && row.model === identity.model;
}

/**
 * Provider-independent reasoning policy, applied immediately before the
 * request: a thinking block is model-local, so a different model loses it
 * whole (never as visible text). A same-model signed reasoning-only assistant
 * keeps a minimal body so the adapter cannot discard its replay metadata.
 * Tool-call `thoughtSignature` normalization stays with pi-ai's own
 * `transformMessages`, where the paired result IDs are known.
 */
export function projectReasoningForRequest(
  messages: readonly Message[],
  identity: RequestModelIdentity | undefined,
): Message[] {
  if (!identity) return [...messages];
  return messages.map((message) => {
    if (message.role !== "assistant" || isSameRequestModel(message, identity)) {
      return message;
    }
    const content = message.content as unknown[];
    if (!Array.isArray(content) || !content.some((block) =>
      Boolean(block) && typeof block === "object" &&
      (block as { type?: unknown }).type === "thinking",
    )) {
      return message;
    }
    return {
      ...message,
      content: content.filter((block) =>
        !block || typeof block !== "object" ||
        (block as { type?: unknown }).type !== "thinking",
      ),
    } as Message;
  }).map((message) => {
    if (message.role !== "assistant" || !isSameRequestModel(message, identity)) {
      return message;
    }
    const content = message.content as unknown[];
    if (!Array.isArray(content)) return message;
    const hasVisibleText = content.some((block) =>
      Boolean(block) && typeof block === "object" &&
      (block as { type?: unknown; text?: unknown }).type === "text" &&
      typeof (block as { text?: unknown }).text === "string" &&
      ((block as { text: string }).text).trim().length > 0,
    );
    const hasToolCall = content.some((block) =>
      Boolean(block) && typeof block === "object" &&
      (block as { type?: unknown }).type === "toolCall",
    );
    const hasSignedThinking = content.some((block) =>
      Boolean(block) && typeof block === "object" &&
      (block as { type?: unknown }).type === "thinking" &&
      typeof (block as { thinkingSignature?: unknown }).thinkingSignature === "string" &&
      ((block as { thinkingSignature: string }).thinkingSignature).length > 0,
    );
    if (hasVisibleText || hasToolCall || !hasSignedThinking) return message;
    return {
      ...message,
      content: [...content, { type: "text", text: REASONING_REPLAY_STANDIN }],
    } as Message;
  });
}

/** Convert desktop-only transcript rows into provider messages. */
export function convertToLlm(
  messages: AgentMessage[],
  identity?: RequestModelIdentity,
): Message[] {
  const converted: Message[] = [];
  for (const message of messages) {
    const runtimeMessage = message as RuntimeMessage;
    switch (runtimeMessage.role) {
      case "bashExecution":
        if (runtimeMessage.excludeFromContext) continue;
        converted.push(asProviderMessage({
          role: "user",
          content: [{ type: "text", text: bashExecutionToText(runtimeMessage) }],
          timestamp: runtimeMessage.timestamp,
        }));
        break;
      case "custom":
        converted.push(asProviderMessage({
          role: "user",
          content: typeof runtimeMessage.content === "string"
            ? [{ type: "text", text: runtimeMessage.content }]
            : runtimeMessage.content,
          timestamp: runtimeMessage.timestamp,
        }));
        break;
      case "branchSummary":
        converted.push(asProviderMessage({
          role: "user",
          content: [{
            type: "text",
            text: `${BRANCH_SUMMARY_PREFIX}${runtimeMessage.summary}${BRANCH_SUMMARY_SUFFIX}`,
          }],
          timestamp: runtimeMessage.timestamp,
        }));
        break;
      case "compactionSummary":
        converted.push(asProviderMessage({
          role: "user",
          content: [{
            type: "text",
            text: `${COMPACTION_SUMMARY_PREFIX}${runtimeMessage.summary}${COMPACTION_SUMMARY_SUFFIX}`,
          }],
          timestamp: runtimeMessage.timestamp,
        }));
        break;
      case "system":
      case "user":
      case "assistant":
      case "toolResult":
        converted.push(asProviderMessage(runtimeMessage));
        break;
      default:
        break;
    }
  }
  return projectReasoningForRequest(converted, identity);
}

function asProviderMessage(message: unknown): Message {
  // pi-agent-core and pi-ai may resolve separate copies of the same runtime
  // message declarations; hosted-search blocks also extend pi-ai's content union.
  return message as Message;
}

/** Match pi-ai's `contentText` projection while accepting hosted-search blocks. */
export function textFromContent(content: unknown, separator = "\n"): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((block: unknown) => {
    if (!block || typeof block !== "object") return [];
    if (Reflect.get(block, "type") !== "text") return [];
    const text = Reflect.get(block, "text");
    return typeof text === "string" ? [text] : [];
  }).join(separator);
}

export type ImageBlock = { type: "image"; data: string; mimeType: string };

/** Every image block carried by these messages, in order. */
export function imageBlocksFromMessages(messages: Message[]): ImageBlock[] {
  const blocks: ImageBlock[] = [];
  for (const message of messages) {
    if (!Array.isArray(message.content)) continue;
    for (const block of message.content) {
      if (!block || typeof block !== "object") continue;
      if (Reflect.get(block, "type") !== "image") continue;
      const data = Reflect.get(block, "data");
      const mimeType = Reflect.get(block, "mimeType");
      if (typeof data !== "string" || typeof mimeType !== "string") continue;
      blocks.push({ type: "image", data, mimeType });
    }
  }
  return blocks;
}

function imageMarkerLines(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  const markers: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (Reflect.get(block, "type") !== "image") continue;
    const mimeType = Reflect.get(block, "mimeType");
    markers.push(typeof mimeType === "string" && mimeType ? `[image: ${mimeType}]` : "[image]");
  }
  return markers;
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? "undefined";
  } catch {
    return "[unserializable]";
  }
}

function truncateForSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

/**
 * Stable plain-text representation used for summary request sizing and input.
 * The classic summary path keeps the historical defaults (tool results capped
 * at 2 000 characters). Callers that must carry complete tool text opt in
 * explicitly via `toolResultMaxChars` (or `serializeConversationComplete`);
 * no tool name gets an exception.
 */
export function serializeConversation(
  messages: Message[],
  options?: { toolResultMaxChars?: number },
): string {
  const toolResultMaxChars = options?.toolResultMaxChars ?? 2_000;
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const content = textFromContent(message.content, "");
      const markers = imageMarkerLines(message.content);
      const body = [content, ...markers].filter(Boolean).join("\n");
      if (body) parts.push(`[User]: ${body}`);
      continue;
    }
    if (message.role === "assistant") {
      const thinking: string[] = [];
      const toolCalls: string[] = [];
      const hostedSearch: string[] = [];
      for (const block of message.content) {
        if (block.type === "thinking") thinking.push(block.thinking);
        else if (block.type === "toolCall") {
          const args = Object.entries(block.arguments)
            .map(([key, value]) => `${key}=${safeJsonStringify(value)}`)
            .join(", ");
          toolCalls.push(`${block.name}(${args})`);
        } else if (block.type === "hostedSearch") {
          const projection = hostedSearchReplayProjection(block);
          if (projection !== undefined) hostedSearch.push(safeJsonStringify(projection));
        }
      }
      if (thinking.length) parts.push(`[Assistant thinking]: ${thinking.join("\n")}`);
      if (message.content.some((block) => block.type === "text")) {
        parts.push(`[Assistant]: ${textFromContent(message.content)}`);
      }
      if (toolCalls.length) parts.push(`[Assistant tool calls]: ${toolCalls.join("; ")}`);
      if (hostedSearch.length) parts.push(`[Assistant hosted search]: ${hostedSearch.join("\n")}`);
      continue;
    }
    if (message.role === "toolResult") {
      const content = textFromContent(message.content, "");
      const markers = imageMarkerLines(message.content);
      const body = [
        content ? truncateForSummary(content, toolResultMaxChars) : "",
        ...markers,
      ]
        .filter(Boolean)
        .join("\n");
      if (body) parts.push(`[Tool result]: ${body}`);
    }
  }
  return parts.join("\n\n");
}

/** Complete serialization for automatic handoffs: every tool result whole, no cap and no tool exceptions. */
export function serializeConversationComplete(messages: Message[]): string {
  return serializeConversation(messages, { toolResultMaxChars: Number.POSITIVE_INFINITY });
}
