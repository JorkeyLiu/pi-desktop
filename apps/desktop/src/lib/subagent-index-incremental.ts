import type { UiMessage } from "@pi-desktop/shared";
import { delegationIdForMessage } from "./subagent-panel";
import {
  subagentTranscriptIndex,
  type SubagentTranscriptIndex,
} from "./subagent-index";
import { resumeArgOf } from "./subagent-task-call";
import { isDelegationStartTool } from "./tool-display";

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

/**
 * A cursor for one consumer that only asks chain-membership questions.
 *
 * Membership is a narrower fact than the index: it cannot see titles, usage
 * or metrics, so a streamed child row — which the full-index cursor must
 * rebuild for because its usage may move a fold — leaves membership
 * untouched while its chain facts stay put. The history paths that route
 * live rows into a delegate entry ask only this question, several times per
 * streamed frame over freshly concatenated evidence arrays, so they share
 * this cursor instead of rebuilding the whole analysis per question.
 */
export type SubagentChainCache = {
  messages?: readonly UiMessage[];
  delegationId?: string;
  chain?: ReadonlySet<string>;
};

export function createSubagentChainCache(): SubagentChainCache {
  return {};
}

/**
 * The `Task` call ids of `delegationId`'s chain, reused from the previous
 * evidence array while every row keeps the facts membership reads.
 *
 * A replaced row reuses only when ids and chain facts match the row it
 * replaces; an appended row reuses only when it cannot seed, extend or
 * accept a chain — it is not a `Task` call and carries no parent call, so
 * it names no child run either. Anything else, including a shorter array,
 * falls back to the full analysis of the new array.
 */
export function incrementalSubagentChainCallIds(
  messages: readonly UiMessage[],
  delegationId: string,
  cache: SubagentChainCache,
): Set<string> {
  const previous = cache.messages;
  if (
    previous &&
    cache.chain &&
    cache.delegationId === delegationId &&
    canReuseChain(previous, messages)
  ) {
    cache.messages = messages;
    return new Set(cache.chain);
  }
  const chain = new Set(subagentTranscriptIndex(messages).chainCallIds(delegationId));
  cache.messages = messages;
  cache.delegationId = delegationId;
  cache.chain = chain;
  return new Set(chain);
}

function canReuseChain(
  previous: readonly UiMessage[],
  next: readonly UiMessage[],
): boolean {
  if (next.length < previous.length) return false;
  for (let position = 0; position < previous.length; position += 1) {
    const before = previous[position];
    const after = next[position];
    if (before === after) continue;
    if (!sameChainFacts(before, after)) return false;
  }
  for (let position = previous.length; position < next.length; position += 1) {
    if (!isChainInertAppend(next[position])) return false;
  }
  return true;
}

/**
 * Every field chain membership reads from a row: whether it is a `Task`
 * call, the call and parent identities, the run state acceptance judges,
 * and the resume/delegation identities the edges are built from. Text,
 * thinking, usage and tool output are never read by membership.
 */
function sameChainFacts(previous: UiMessage, next: UiMessage): boolean {
  return previous.id === next.id &&
    previous.role === next.role &&
    previous.toolName === next.toolName &&
    previous.toolCallId === next.toolCallId &&
    previous.parentToolCallId === next.parentToolCallId &&
    previous.toolStatus === next.toolStatus &&
    resumeArgOf(previous) === resumeArgOf(next) &&
    delegationIdForMessage(previous) === delegationIdForMessage(next) &&
    detailsDelegationId(previous) === detailsDelegationId(next);
}

/**
 * The `details.delegationId` the resume-link map is built from
 * (`delegationChainMaps`): a different extraction than
 * `delegationIdForMessage`, which also reads a top-level envelope field.
 * Both must match, or a shape change between the two payload forms could
 * reuse a chain the full analysis would resolve differently.
 */
function detailsDelegationId(message: UiMessage): string | undefined {
  const result = message.toolResult;
  const details =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as { details?: unknown }).details
      : undefined;
  const delegationId =
    details && typeof details === "object" && !Array.isArray(details)
      ? (details as { delegationId?: unknown }).delegationId
      : undefined;
  return typeof delegationId === "string" && delegationId ? delegationId : undefined;
}

function isChainInertAppend(message: UiMessage): boolean {
  return message.parentToolCallId === undefined &&
    !(message.role === "tool" && isDelegationStartTool(message.toolName));
}
