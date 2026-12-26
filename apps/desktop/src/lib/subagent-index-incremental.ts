import { isChildRunFactsMessage, type UiMessage } from "@pi-desktop/shared";
import { sameChainFacts, sameChildRunFacts } from "./subagent-chain-facts";
import { isAcceptedSubagentCall } from "./assistant-turns";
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
 * call), and either it carries no parent call or no `Task` row for its
 * parent call id in the previous evidence was unaccepted there (see
 * `unacceptedCallIdsOf`: chain membership is not settlement, and one
 * settled duplicate row does not prove a conflicting sibling row for the
 * same call accepted), so a first child under a previously unaccepted call
 * takes the full analysis.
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
  let unacceptedCallIds: ReadonlySet<string> | undefined;
  const unacceptedParents = (): ReadonlySet<string> => {
    unacceptedCallIds ??= unacceptedCallIdsOf(previous);
    return unacceptedCallIds;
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
    if (isChainInertInsertion(current, unacceptedParents)) {
      after += 1;
      continue;
    }
    return false;
  }
  for (; after < next.length; after += 1) {
    if (!isChainInertInsertion(next[after], unacceptedParents)) return false;
  }
  return true;
}

/**
 * The call ids that carry at least one `Task` row in `previous` the
 * canonical analysis did not accept there — judged by the one acceptance
 * predicate every surface shares (`isAcceptedSubagentCall`), with the
 * child evidence `previous` already held.
 *
 * An inserted ordinary child row adds exactly one fact to that analysis:
 * its parent call id joins the child-parent set. That can move membership
 * only by accepting a same-call `Task` row that was unaccepted before —
 * seeding it, or letting its resume edge appear — so reuse requires the
 * parent to be absent from this set. Three consequences the old
 * settled/chain rule got wrong, in both directions:
 *
 * - a parent can sit in the cached chain yet be unaccepted (reached only
 *   backward along another call's bare resume edge): its first child
 *   accepts it and retargets the chain, so it rebuilds;
 * - a parent with no `Task` row at all in `previous` (a dangling resume
 *   name) cannot gain acceptance, so its inserted child reuses;
 * - duplicate rows for one call id are judged per row: a settled sibling
 *   does not prove a conflicting failed sibling accepted.
 *
 * Child evidence here is previous rows' `parentToolCallId` only — the
 * smaller of the two sets the canonical gates consult (the bare-edge walk
 * in `subagentResumeLinks` uses only parent links, while the
 * delegation-form walk also credits facts rows' own call ids), so
 * acceptance proven against it holds under both, and a row only the
 * larger set accepts simply rebuilds. A row whose own facts carry
 * `hasRunFacts`, a distinct delegation handle, or a non-failure status is
 * accepted intrinsically by the predicate and never lands in this set.
 */
function unacceptedCallIdsOf(previous: readonly UiMessage[]): ReadonlySet<string> {
  const childParents = new Set<string>();
  for (const row of previous) {
    if (row.parentToolCallId) childParents.add(row.parentToolCallId);
  }
  const unaccepted = new Set<string>();
  for (const row of previous) {
    if (!row.toolCallId) continue;
    if (unaccepted.has(row.toolCallId)) continue;
    if (row.role !== "tool" || !isDelegationStartTool(row.toolName)) continue;
    if (!isAcceptedSubagentCall(row, childParents.has(row.toolCallId))) {
      unaccepted.add(row.toolCallId);
    }
  }
  return unaccepted;
}

function isChainInertInsertion(
  message: UiMessage,
  unacceptedParents: () => ReadonlySet<string>,
): boolean {
  if (message.role === "tool" && isDelegationStartTool(message.toolName)) return false;
  // Any facts-carrying row rebuilds: with `hasRunFacts` its own call id is
  // child-presence evidence for that call (and acceptance evidence on a
  // `Task` row), however settled its parent is. An ordinary row's own call
  // id names no parent and accepts nothing, so it stays inert here.
  if (isChildRunFactsMessage(message)) return false;
  const parent = message.parentToolCallId;
  if (parent === undefined) return true;
  return !unacceptedParents().has(parent);
}
