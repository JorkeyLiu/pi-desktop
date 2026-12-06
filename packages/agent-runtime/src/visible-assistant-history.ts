/**
 * The visible assistant history provider replay cannot carry.
 *
 * Replay drops a failed assistant frame: the entry path (`historyToEntries`)
 * skips a row marked `status: "error"`, `isError`, or `error`, and a live run
 * never appends a settled frame that failed, aborted, or came back empty. That
 * filter is right for the next provider request — none of those frames is
 * replayable — but a message-flow rebuild keeps what the session said, and the
 * text a reader could see on those rows is conversation.
 *
 * This module restores it in one direction only: a persisted row becomes a
 * plain historical assistant message carrying the blocks the row held and no
 * failure field, and it is put back at the transcript position the row
 * occupied. Ordinary provider replay never reads these messages; only a
 * message-flow acquisition does.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { UiMessage } from "@pi-desktop/shared";
import { restoreHostedSearchReplay } from "./hosted-search-replay.js";

/**
 * Assistant content one persisted row restores, in provider block order.
 * Shared with the transcript entry path so both produce the same blocks for the
 * same row.
 */
export function restoredAssistantBlocks(
  row: Pick<UiMessage, "content" | "thinking" | "hostedSearch">,
  options: { deepSeekCompletionsReplay: boolean },
): AssistantMessage["content"] {
  const content: AssistantMessage["content"] = [];
  if (row.thinking?.trim()) {
    // Completions DeepSeek replay needs thinkingSignature so convertMessages
    // maps the block to reasoning_content instead of dropping it (#296).
    content.push({
      type: "thinking",
      thinking: row.thinking,
      ...(options.deepSeekCompletionsReplay
        ? { thinkingSignature: "reasoning_content" as const }
        : {}),
    });
  }
  content.push(...restoreHostedSearchReplay(row.hostedSearch));
  if (row.content?.trim()) {
    content.push({ type: "text", text: row.content });
  }
  return content;
}

/**
 * One visible assistant row the entry path does not carry, as it stood when it
 * was recorded.
 */
export type VisibleAssistantRecord = {
  /** Durable transcript row id; the same row never arrives twice. */
  id: string;
  /** Entry id the row followed when it was recorded, if any followed it. */
  afterEntryId?: string;
  /** The row as a plain historical assistant message. */
  message: AgentMessage;
};

/**
 * One persisted assistant row as the historical message a rebuild may keep, or
 * `undefined` when the row restored nothing a reader could see.
 *
 * The row's failure field never travels: the kept text is an ordinary
 * historical assistant message, not a frame the next provider request would
 * refuse.
 */
export function visibleAssistantHistoryMessage(input: {
  row: UiMessage;
  /** Row time in epoch ms, resolved exactly as the entry path resolves it. */
  timestamp: number;
  api: AssistantMessage["api"];
  provider: string;
  model: string;
  usage: AssistantMessage["usage"];
  deepSeekCompletionsReplay: boolean;
}): AgentMessage | undefined {
  const content = restoredAssistantBlocks(input.row, input);
  if (content.length === 0) return undefined;
  return {
    role: "assistant",
    content,
    api: input.api,
    provider: input.provider,
    model: input.model,
    usage: input.usage,
    stopReason: "stop",
    timestamp: input.timestamp,
  } as AgentMessage;
}

/** One acquisition row: the message a rebuild reads plus the entry behind it. */
export type VisibleAssistantRow = {
  entryId: string;
  message: AgentMessage;
  imageReferences?: readonly string[];
};

/**
 * Last entry of a restored transcript a provider replay keeps — the anchor a
 * recorded row takes when no kept entry followed it. The entry path drops an
 * assistant that ends up with no content, so an anchor has to be resolved
 * against the surviving entries, never against the raw append order.
 */
export function lastSurvivingEntryId(
  entries: readonly { id: string; message: AgentMessage }[],
): string | undefined {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.message.role !== "assistant" || entry.message.content.length > 0) {
      return entry.id;
    }
  }
  return undefined;
}

/**
 * Put recorded rows back where they belong in an acquisition window.
 *
 * `startAnchorId` is the entry the window starts after (`undefined` when it
 * starts at the transcript head): a record anchored there is the window's first
 * row. A record anchored to an entry outside the window belongs before it and
 * stays out, and a record whose row later became a real entry is already
 * carried by that entry, so it is never replayed twice.
 */
export function insertVisibleAssistantRecords(
  rows: readonly VisibleAssistantRow[],
  records: readonly VisibleAssistantRecord[],
  startAnchorId: string | undefined,
): VisibleAssistantRow[] {
  if (records.length === 0) return [...rows];
  const entryIds = new Set(rows.map((row) => row.entryId));
  const leading: VisibleAssistantRecord[] = [];
  const following = new Map<string, VisibleAssistantRecord[]>();
  for (const record of records) {
    if (entryIds.has(record.id)) continue;
    const anchor = record.afterEntryId;
    if (anchor === undefined || anchor === startAnchorId) {
      leading.push(record);
      continue;
    }
    if (!entryIds.has(anchor)) continue;
    const bucket = following.get(anchor);
    if (bucket) bucket.push(record);
    else following.set(anchor, [record]);
  }
  const merged: VisibleAssistantRow[] = leading.map(recordRow);
  for (const row of rows) {
    merged.push(row);
    for (const record of following.get(row.entryId) ?? []) {
      merged.push(recordRow(record));
    }
  }
  return merged;
}

function recordRow(record: VisibleAssistantRecord): VisibleAssistantRow {
  return { entryId: record.id, message: record.message };
}
