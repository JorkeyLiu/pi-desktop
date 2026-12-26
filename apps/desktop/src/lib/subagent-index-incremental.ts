import { isChildRunFactsMessage, type UiMessage } from "@pi-desktop/shared";
import { sameChainFacts, sameChildRunFacts } from "./subagent-chain-facts";
import { isSettledSubagentCall } from "./assistant-turns";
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
 * The two arrays are aligned in order rather than by position: a replaced
 * row reuses only when ids, chain facts and credited child-run facts match
 * the row it replaces, and an inserted row reuses only when it cannot seed,
 * extend or accept a chain — it is not a `Task` call, carries no child-run
 * facts (a facts row's own call id is child-presence evidence for that
 * call), and either it carries no parent call or its parent is a settled
 * `Task` call in the previous evidence (the same settled rule the
 * registered-snapshot store applies in `isInertAppend`), so for an
 * unsettled parent its first child row still takes the full analysis.
 * Alignment, not position, is what lets a grown held segment
 * (`entry.messages` routed in between the context and the live tail) reuse
 * instead of shifting every later row into a mismatch. Anything else,
 * including a shorter array or a previous row with no match in order,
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
    canReuseChain(previous, messages, cache.chain)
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
  chain: ReadonlySet<string>,
): boolean {
  if (next.length < previous.length) return false;
  let settledCallIds: ReadonlySet<string> | undefined;
  const settledParents = (): ReadonlySet<string> => {
    settledCallIds ??= settledCallIdsOf(previous);
    return settledCallIds;
  };
  let before = 0;
  let after = 0;
  while (before < previous.length) {
    if (after >= next.length) return false;
    const prior = previous[before];
    const current = next[after];
    if (prior === current || sameChainFacts(prior, current)) {
      // A facts-only change on a matched row can flip acceptance (its own
      // `hasRunFacts` accepts a failed `Task`; its call id accepts the call
      // it aliases), so it rebuilds rather than skipping the row as an
      // insertion — the snapshot store judges replacements the same way.
      if (!sameChildRunFacts(prior, current)) return false;
      before += 1;
      after += 1;
      continue;
    }
    if (isChainInertInsertion(current, settledParents, chain)) {
      after += 1;
      continue;
    }
    return false;
  }
  for (; after < next.length; after += 1) {
    if (!isChainInertInsertion(next[after], settledParents, chain)) return false;
  }
  return true;
}

/**
 * The call ids whose `Task` row in `previous` is settled: a first child row
 * under such a call cannot move its acceptance, so it cannot move any
 * resume edge — judged by the one predicate the index owner derives its
 * settled set with, never a gate-local derivation.
 */
function settledCallIdsOf(previous: readonly UiMessage[]): ReadonlySet<string> {
  const settled = new Set<string>();
  for (const row of previous) {
    if (row.toolCallId && isSettledSubagentCall(row)) settled.add(row.toolCallId);
  }
  return settled;
}

function isChainInertInsertion(
  message: UiMessage,
  settledParents: () => ReadonlySet<string>,
  chain: ReadonlySet<string>,
): boolean {
  if (message.role === "tool" && isDelegationStartTool(message.toolName)) return false;
  // Any facts-carrying row rebuilds: with `hasRunFacts` its own call id is
  // child-presence evidence for that call (and acceptance evidence on a
  // `Task` row), however settled its parent is. An ordinary row's own call
  // id names no parent and accepts nothing, so it stays inert here.
  if (isChildRunFactsMessage(message)) return false;
  const parent = message.parentToolCallId;
  if (parent === undefined) return true;
  return chain.has(parent) || settledParents().has(parent);
}
