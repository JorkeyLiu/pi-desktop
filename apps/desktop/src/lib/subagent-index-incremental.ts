import type { UiMessage } from "@pi-desktop/shared";
import {
  subagentTranscriptIndex,
  type SubagentTranscriptIndex,
} from "./subagent-index";

/**
 * A cursor for one consumer of the subagent index.
 *
 * It is deliberately not module-global: a composer can switch sessions, and a
 * shared "last seen" cursor would make one transcript pay for another's
 * rebuilds. Each hook owns one cursor, and the index is reused only while the
 * difference between its two message arrays cannot change a delegation chain.
 */
export type SubagentIndexCache = {
  messages?: readonly UiMessage[];
  index?: SubagentTranscriptIndex;
};

export function createSubagentIndexCache(): SubagentIndexCache {
  return {};
}

/**
 * The same index `subagentTranscriptIndex` would build, updated without
 * re-reading a long transcript on a streamed text delta.
 *
 * A store update hands over a new messages array. Rows before the tail must be
 * the very same objects, so their contribution to the index cannot have
 * changed; a replaced middle row always takes the full path. The tail is the
 * row a streamed delta replaces, and appended rows are newly published: both
 * may reuse the previous answer only when neither version is index-relevant —
 * text, thinking, status and timestamps are never read by the chain analysis.
 * Everything else (a delegation row added or settled, a child usage row, a
 * removed row, a row carrying a call id or a parent) falls back to the full
 * analysis, which itself is cached by the messages array.
 */
export function incrementalSubagentTranscriptIndex(
  messages: readonly UiMessage[],
  cache: SubagentIndexCache,
): SubagentTranscriptIndex {
  if (cache.messages === messages && cache.index) return cache.index;
  const previous = cache.messages;
  const previousIndex = cache.index;
  if (previous && previousIndex && canReuse(previous, messages)) {
    cache.messages = messages;
    return previousIndex;
  }
  const index = subagentTranscriptIndex(messages);
  cache.messages = messages;
  cache.index = index;
  return index;
}

function canReuse(
  previous: readonly UiMessage[],
  next: readonly UiMessage[],
): boolean {
  if (next.length < previous.length) return false;
  const shared = previous.length;
  for (let position = 0; position < shared - 1; position += 1) {
    if (previous[position] !== next[position]) return false;
  }
  if (shared > 0) {
    const last = shared - 1;
    if (
      previous[last] !== next[last] &&
      (!isInert(previous[last]) || !isInert(next[last]))
    ) return false;
  }
  for (let position = shared; position < next.length; position += 1) {
    if (!isInert(next[position])) return false;
  }
  return true;
}

/**
 * Rows the chain analysis never reads: no call id to seed or extend a chain,
 * no parent it could attribute usage to, and no tool payload a fold could
 * parse. Their role is not `tool`, so lifecycle and Task predicates cannot
 * match either. Everything else, including a changed row identity, takes the
 * full path.
 */
function isInert(message: UiMessage): boolean {
  return message.role !== "tool" &&
    message.toolCallId === undefined &&
    message.parentToolCallId === undefined &&
    message.toolArgs === undefined &&
    message.toolResult === undefined;
}
