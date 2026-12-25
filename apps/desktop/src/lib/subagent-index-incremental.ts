import type { UiMessage } from "@pi-desktop/shared";
import { sameChainFacts } from "./subagent-chain-facts";
import { subagentTranscriptIndex } from "./subagent-index";
import { isDelegationStartTool } from "./tool-display";

/**
 * Chain membership over freshly concatenated evidence arrays.
 *
 * This cursor answers a narrower question than the canonical index — which
 * `Task` call ids belong to one delegation's chain — over evidence arrays
 * the history paths assemble per frame (`[...context, ...messages, ...live]`),
 * which are not a registered source snapshot. It therefore keeps its own
 * per-consumer reuse judgement (`sameChainFacts` per replaced row), but it
 * holds no index snapshot of its own: a miss resolves through the canonical
 * `subagentTranscriptIndex`. The full-index reuse rule lives only in
 * `subagent-index-snapshot.ts`; this file no longer second-guesses it.
 */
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

function isChainInertAppend(message: UiMessage): boolean {
  return message.parentToolCallId === undefined &&
    !(message.role === "tool" && isDelegationStartTool(message.toolName));
}
