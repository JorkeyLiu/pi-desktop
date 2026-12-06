import {
  selectTurnResponseIndexes,
  type MessageUsage,
  type TurnPartShape,
  type UiMessage,
} from "@pi-desktop/shared";
import type {
  AssistantActivityItem,
  AssistantTurnEntry,
  AssistantTurnPart,
} from "./assistant-turns";
const contentFacts = new WeakMap<UiMessage, { trimmedContent: string; hasContent: boolean }>();

/** Renderer snapshots are immutable; a same-id replacement is a new cache key. */
export function messageContentFacts(message: UiMessage) {
  let facts = contentFacts.get(message);
  if (!facts) {
    const trimmedContent = (message.content || "").trim();
    facts = { trimmedContent, hasContent: Boolean(trimmedContent) };
    contentFacts.set(message, facts);
  }
  return facts;
}
/**
 * What one part reports to the shared response-selection rule.
 *
 * The rule needs no message objects: a part says whether it is work or text,
 * and a text part says whether it carries content and whether it records an
 * error. The content facts come from the same cache the rest of the summary
 * reads, so the split costs no extra join over the text.
 */
export function turnPartShape(part: AssistantTurnPart): TurnPartShape {
  if (part.kind === "activity") return { kind: "activity" };
  const facts = messageContentFacts(part.message);
  return {
    kind: "message",
    hasContent: facts.hasContent,
    hasError: Boolean(part.message.error),
  };
}

export type AssistantTurnSummary = {
  messages: UiMessage[];
  tools: UiMessage[];
  activityItems: AssistantActivityItem[];
  toolItems: Extract<AssistantActivityItem, { kind: "tool" }>[];
  generatedImages: UiMessage[];
  actionMessage?: UiMessage;
  metaMessage?: UiMessage;
  latestUsageMessage?: UiMessage;
  usage?: MessageUsage;
  hasError: boolean;
  streaming: boolean;
  hasContent: boolean;
  process: AssistantTurnPart[];
  responses: Extract<AssistantTurnPart, { kind: "message" }>[];
};

const summaries = new WeakMap<readonly AssistantTurnPart[], AssistantTurnSummary>();

/**
 * Share content facts between the transcript and composer without joining the
 * reply on a stream tick. A changed turn still scans references/metadata, not
 * old text. Key by the immutable parts snapshot, not a mutable "latest turn",
 * so deferred and retained panes can safely request older snapshots.
 */
export function getAssistantTurnSummary(entry: AssistantTurnEntry): AssistantTurnSummary {
  const cached = summaries.get(entry.parts);
  if (cached) return cached;
  const result: AssistantTurnSummary = {
    messages: [], tools: [], activityItems: [], toolItems: [], generatedImages: [],
    hasError: false, streaming: false,
    hasContent: false, process: [], responses: [],
  };
  const responseIndexes = new Set(
    selectTurnResponseIndexes(entry.parts.map(turnPartShape)),
  );
  for (let index = 0; index < entry.parts.length; index += 1) {
    const part = entry.parts[index]!;
    if (part.kind === "activity") {
      result.process.push(part);
      for (const item of part.items) {
        result.activityItems.push(item);
        if (item.kind !== "tool") continue;
        result.toolItems.push(item);
        result.tools.push(item.message);
        if (item.message.toolName === "GenerateImages") result.generatedImages.push(item.message);
      }
      continue;
    }
    const message = part.message;
    result.messages.push(message);
    if (responseIndexes.has(index)) result.responses.push(part);
    else result.process.push(part);
    if (messageContentFacts(message).hasContent) {
      result.actionMessage = message;
      result.hasContent = true;
    }
    if (message.modelId || message.usage) {
      result.metaMessage = message;
    }
    result.hasError ||= Boolean(message.error);
    result.streaming ||= message.status === "streaming";
    if (message.usage) {
      result.latestUsageMessage = message;
      const usage = result.usage ??= { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
      usage.inputTokens += message.usage.inputTokens ?? 0;
      usage.outputTokens += message.usage.outputTokens ?? 0;
      usage.totalTokens += message.usage.totalTokens ?? 0;
      for (const key of ["cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const) {
        if (message.usage[key] !== undefined) usage[key] = (usage[key] ?? 0) + (message.usage[key] ?? 0);
      }
    }
  }
  summaries.set(entry.parts, result);
  return result;
}

/** Do not retain duplicated reply text in the session-wide projection cache. */
export function getAssistantTurnContent(entry: AssistantTurnEntry): string {
  return getAssistantTurnSummary(entry).messages
    .map((message) => messageContentFacts(message).trimmedContent)
    .filter(Boolean)
    .join("\n\n");
}

/** Preserve a derived input when only unrelated text/thinking items changed. */
export function reuseReferences<T>(previous: readonly T[] | undefined, next: T[]): T[] {
  if (previous === next) return next;
  return previous && previous.length === next.length && previous.every((item, index) => item === next[index])
    ? previous as T[] : next;
}
