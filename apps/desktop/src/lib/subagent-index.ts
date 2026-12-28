import { addThroughputTotals, addUsage } from "@pi-desktop/shared";
import type {
  MessageUsage,
  GenerationThroughputTotals,
  UiMessage,
} from "@pi-desktop/shared";
import { isChildRunFactsMessage } from "@pi-desktop/shared";
import { contextOccupancyTokens } from "./context-usage";
import { delegationLifecycleKind, isDelegationStartTool } from "./tool-display";
import { delegationIdForMessage } from "./subagent-panel";
import { toolResultPayload } from "./tool-presentation";
import {
  aggregateSubagentChainMetrics,
  asRecord,
  foldChainContextGauge,
  hasUsageIdentity,
  isValidChildAssistant,
  isTaskSegmentTool,
  parseSubagentMetrics,
  UNMEASURED_CONTEXT,
  type SubagentMetrics,
} from "./subagent-metrics-values";
import { isUserOriginTaskMarker } from "./subagent-actions";
import { isAcceptedSubagentCall } from "./assistant-turns";
import {
  delegateChainDescription,
  delegateConcreteAgentName,
  delegateTaskAgent,
  delegateTaskTitle,
  resumeArgOf,
  resumeTarget,
  subagentResumeLinks,
} from "./subagent-task-call";
import { createSubagentIndexSnapshotStore } from "./subagent-index-snapshot";
/**
 * One conversation's delegation chains, resolved once.
 *
 * A resume chain is a connected component of the `Task` calls a conversation
 * holds (ADR 0279), and every surface that draws one — the transcript's title,
 * chain-key and metrics providers, a delegation card, the child's panel header,
 * the composer's dock — asks about a chain by an identity that may be any of
 * its segments. Resolving that per question re-walked the whole transcript once
 * per chain, per rendered commit, which is what a long history with several
 * running children paid for on every streamed token.
 *
 * This module resolves the conversation once and answers every question from
 * that resolution: chain membership, the chain's original description, its
 * folded figures, the chain key each identity maps to, and the title/figures
 * maps the providers hand down. It is pure with respect to the messages array —
 * the only state it keeps is the resolved index, held by the snapshot store
 * keyed by the caller's array and, for a registered source, by that source's
 * owner — an inert later revision of the same owner reuses the same immutable
 * index instead of re-resolving. There is no clock and no persisted copy of a
 * derived figure.
 *
 * The resolution rules are the ones the surfaces already had, unchanged:
 *
 * - membership walks the resume edges forward from every `Task` call whose
 *   target is in the chain, and backward only along the edge the link map kept
 *   for that target, so a fork reaches every continuation from the parent and a
 *   sibling that no later call resumed stays on itself;
 * - only a `Task` call names a chain: it is the only row that seeds one, the
 *   only row that can be a chain's latest segment, and the only row that
 *   contributes an identity to the title and chain-key maps. An ordinary tool
 *   row can still be a chain member through a resume edge that names it, and
 *   still receives the chain's folded figures, but it opens no chain of its own;
 * - only an executed `Task` call seeds or extends one: a rejected resume with
 *   no handle, no spawn in flight and no child rows is a request attempt, not
 *   a segment, so the chain's latest segment stays on the last accepted call;
 * - a resume that names nothing resolvable still records its edge, so the
 *   dangling name is a chain member — malformed history stays readable exactly
 *   as before, and a cycle terminates;
 * - a bounded latest page may carry the host's `chainDescription` fact on a
 *   retained accepted `Task` row: normalized, it titles its chain ahead of
 *   the page-local derivation (whose root may be off-page), in the per-ID
 *   lookup and the batch map alike; absent — older hosts, other read shapes —
 *   the page-local derivation answers exactly as before. Only accepted calls
 *   with a unique call id may speak through the fact, so a stamped rejected
 *   or duplicate row reveals nothing;
 * - the earliest description titles the chain, a counter accumulates only over
 *   the segments that reported it, occupancy is the last reported figure with
 *   its own provenance, and spend folds through the shared operation ledger.
 */

/** One `Task` call of a conversation, with what the fold needs to know. */
type CallRow = {
  callId: string;
  /** The identity a row of this call is keyed by: its result's id, else the call id. */
  delegationId: string;
  /** Position in the transcript, which is the whole of "session order". */
  order: number;
  /** The call's own `Task` payload, parsed once. */
  snapshot: SubagentMetrics | null;
  /** Whether the call's tool name is one the segment fold reads. */
  segment: boolean;
  /** The row itself, for the description it was dispatched with. */
  message: UiMessage;
};

/**
 * The two aggregates a chain query asks about any alias: the latest
 * delegation call in its reachable set and that set's earliest description.
 * Both are min/max over the reachable set, so they combine over successors
 * and are resolved once per strongly connected component at build time.
 */
type ReachableFacts = {
  /** The last delegation call reachable from here, in session order. */
  latestCall: CallRow | null;
  /** The earliest description among the calls reachable from here. */
  titleEntry: { order: number; title: string } | null;
  /**
   * The earliest host `chainDescription` fact among the accepted calls
   * reachable from here, when any retained call carries one. It is the
   * host's full-history chain title, so it outranks the page-local
   * `titleEntry` (whose earliest row may be a continuation, not the root).
   */
  chainTitleEntry: { order: number; title: string } | null;
};

const EMPTY_CHAIN: ReadonlySet<string> = new Set();
const EMPTY_LIST: readonly string[] = [];

export type SubagentTranscriptIndex = {
  /** Every `Task` call id of the resume chain `delegationId` names. */
  chainCallIds: (delegationId: string) => ReadonlySet<string>;
  /** The chain's last `Task` call id in session order, or `null`. */
  latestCallId: (delegationId: string) => string | null;
  /** The chain-latest delegation identity, falling back to the entry id. */
  latestDelegationId: (delegationId: string) => string;
  /** The chain's earliest description; empty when no call carried one. */
  title: (delegationId: string) => string;
  /** The chain's folded figures, or `null` when no segment reported any. */
  metrics: (delegationId: string) => SubagentMetrics | null;
  /** Every `Task` call's title, keyed by the identity its row is keyed by. */
  titles: ReadonlyMap<string, string>;
  /** Every delegation's recorded agent name, keyed by the same identity as `titles`. */
  agents: ReadonlyMap<string, string>;

  /** First executed child agent name per parent call id, for recorded identity. */
  executedAgentByCallId: ReadonlyMap<string, string>;
  /** Every identity's chain key: the call id its component starts at. */
  chainKeys: ReadonlyMap<string, string>;
  /**
   * The user-origin `Task` rows themselves, in session order: the dock's
   * standalone candidates, so it never re-scans every message to find them.
   */
  userOriginMessages: readonly UiMessage[];
  /**
   * Every lifecycle row (`TaskWait`/`TaskList`/`TaskStop`), in session
   * order: the rows that carry delegation statuses and timings for the
   * topology derivation, kept so a consumer can restrict that derivation
   * to the delegations it actually shows.
   */
  lifecycleRows: readonly UiMessage[];
  /**
   * The accepted `Task` rows that carry a delegation id, keyed by that id
   * and in session order per id: a consumer resolving one ancestor reads
   * its own row here instead of searching the whole transcript.
   */
  taskRowsByDelegationId: ReadonlyMap<string, readonly UiMessage[]>;
  /**
   * The user-origin `Task` rows (direct user continuations): row set for the
   * dock, whose parent turn may be long settled or superseded. Chain order
   * is preserved; every consumer reads latest-per-chain itself.
   */
  userOriginRows: ReadonlySet<string>;
  /** Every segment's folded figures, keyed by `Task` call id. */
  metricsByCallId: ReadonlyMap<string, SubagentMetrics>;
};


/**
 * The analysis of one messages array.
 *
 * The snapshot store (see `subagent-index-snapshot.ts`) is the one owner of
 * reuse: an array answers from its own entry, and a later array of the same
 * source owner reuses the previously built index object only when its
 * block-by-block diff against that owner's latest snapshot cannot move a
 * delegation fact — otherwise the analysis runs over that owner's derived
 * relevant-row view (the rows this analysis can read a fact from, in order),
 * which answers exactly as the whole-array analysis does. An unregistered
 * array runs the plain whole-array analysis. There is no per-consumer
 * cursor and no second inert rule.
 */
const indexSnapshots = createSubagentIndexSnapshotStore();

/** The conversation's chain analysis for one source revision. */
export function subagentTranscriptIndex(
  messages: readonly UiMessage[],
): SubagentTranscriptIndex {
  return indexSnapshots.resolve(messages, build);
}

function build(messages: readonly UiMessage[]): SubagentTranscriptIndex {
  const { callByDelegationId, resumeLink } = subagentResumeLinks(messages);
  // A resume edge is walked forward from every `Task` call that names it, and
  // backward only from the single edge the link map kept for that target.
  const forward = new Map<string, string[]>();
  const backward = new Map<string, string[]>();
  for (const [prior, next] of resumeLink) {
    backward.set(next, [...(backward.get(next) ?? EMPTY_LIST), prior]);
  }

  const calls: CallRow[] = [];
  /** The `Task` calls: the only rows that name, seed, extend or retarget a chain. */
  const delegationCalls: CallRow[] = [];
  /** Every tool row with a call id, for the segment fold's fallback path. */
  const toolRows: UiMessage[] = [];
  /** Every lifecycle row, in session order, for topology-status consumers. */
  const lifecycleRows: UiMessage[] = [];
  /** First described call per call id, in session order. */
  const firstTitle = new Map<string, { order: number; title: string }>();
  /** Latest lifecycle roster entry per delegation id, in session order. */
  const lifecycle = new Map<string, SubagentMetrics>();
  /** First executed child agent name per parent call id, in session order. */
  const executedAgentByCallId = new Map<string, string>();
  /** Latest valid child assistant report per parent call id. */
  const childUsage = new Map<string, { occupancy: number; usage: MessageUsage }>();
  /** Latest valid child usage frozen onto each projected `Task` row, per call. */
  const factsChildUsage = new Map<string, { occupancy: number; usage: MessageUsage }>();

  // The child rows arrive after the call they belong to, so a call's acceptance
  // is judged after the pass; the stashed rows keep session order, so the
  // forward edges and the seed list read exactly as before for executed calls.
  const childParents = new Set<string>();
  const taskRows: CallRow[] = [];
  for (let order = 0; order < messages.length; order += 1) {
    const message = messages[order];
    const callId = message.toolCallId;
    if (message.parentToolCallId) {
      childParents.add(message.parentToolCallId);
      const executedName = message.agentName?.trim();
      if (executedName && !executedAgentByCallId.has(message.parentToolCallId)) {
        executedAgentByCallId.set(message.parentToolCallId, executedName);
      }
    }
    if (isChildRunFactsMessage(message) && message.childRunFacts!.hasRunFacts && callId) {
      childParents.add(callId);
    }
    if (callId) {
      const dispatchTitle = delegateTaskTitle(message);
      if (dispatchTitle && !firstTitle.has(callId)) {
        firstTitle.set(callId, { order, title: dispatchTitle });
      }
    }
    if (message.role === "assistant") {
      const parent = message.parentToolCallId;
      if (parent && isValidChildAssistant(message)) {
        const usage = message.usage as MessageUsage;
        childUsage.set(parent, { occupancy: contextOccupancyTokens(usage), usage });
      }
      continue;
    }
    if (message.role !== "tool") continue;
    if (callId) toolRows.push(message);
    if (delegationLifecycleKind(message.toolName)) {
      lifecycleRows.push(message);
      collectRosterMetrics(message, lifecycle);
      continue;
    }
    if (!callId) continue;
    // Frozen per-call facts usage: only used when no live valid child
    // assistant row for this call exists (live replaces, never unions).
    if (isChildRunFactsMessage(message) && message.childRunFacts!.latestUsage) {
      const usage = message.childRunFacts!.latestUsage!;
      const occupancy = contextOccupancyTokens(usage);
      if (occupancy > 0) factsChildUsage.set(callId, { occupancy, usage });
    }
    const row: CallRow = {
      callId,
      delegationId: delegationIdForMessage(message),
      order,
      snapshot: parseSubagentMetrics(toolResultPayload(message)),
      segment: isTaskSegmentTool(message),
      message,
    };
    calls.push(row);
    if (isDelegationStartTool(message.toolName)) taskRows.push(row);
  }
  // Only an executed call seeds or extends a chain: a rejected resume is a
  // request attempt with no run behind it, so it must neither move the
  // chain's latest segment nor open a chain.
  for (const row of taskRows) {
    if (!isAcceptedSubagentCall(row.message, childParents.has(row.callId))) continue;
    delegationCalls.push(row);
    const target = resumeTarget(resumeArgOf(row.message), callByDelegationId);
    if (target) forward.set(target, [...(forward.get(target) ?? EMPTY_LIST), row.callId]);
  }
  const userOriginRows = new Set<string>();
  const userOriginMessages: UiMessage[] = [];
  const taskRowsByDelegationId = new Map<string, UiMessage[]>();
  let hasChainDescriptionFact = false;
  for (const row of delegationCalls) {
    // `delegationIdForMessage` falls back to the call id when the row carries
    // no handle yet; only a payload id identifies a delegation row for the
    // keyed lookup, so a creating row never masquerades as its own ancestor.
    const payload = asRecord(toolResultPayload(row.message));
    if (typeof payload?.delegationId === "string" && payload.delegationId) {
      const rows = taskRowsByDelegationId.get(payload.delegationId);
      if (rows) rows.push(row.message);
      else taskRowsByDelegationId.set(payload.delegationId, [row.message]);
    }
    if (delegateChainDescription(row.message)) hasChainDescriptionFact = true;
    if (isUserOriginTaskMarker({ toolArgs: row.message.toolArgs })) {
      userOriginRows.add(row.message.id);
      userOriginMessages.push(row.message);
    }
  }

  // Host chain-title facts, keyed by call id, from accepted calls only: a
  // call id shared by another row in the page (accepted or not) cannot be
  // attributed by the page alone, mirroring the host's seed qualification,
  // and a rejected row's stamp never enters — it is not a chain segment.
  // The fact is read, never written back onto any row.
  const chainDescriptionByCallId = new Map<string, { order: number; title: string }>();
  // Fast path: a page with no fact at all (every ordinary read) builds no
  // stamp map and probes none below — the local derivation answers alone.
  if (hasChainDescriptionFact) {
    const rowsByCallId = new Map<string, number>();
    for (const message of messages) {
      if (message.toolCallId) {
        rowsByCallId.set(message.toolCallId, (rowsByCallId.get(message.toolCallId) ?? 0) + 1);
      }
    }
    const acceptedByCallId = new Map<string, number>();
    for (const row of delegationCalls) {
      acceptedByCallId.set(row.callId, (acceptedByCallId.get(row.callId) ?? 0) + 1);
    }
    for (const row of delegationCalls) {
      if (acceptedByCallId.get(row.callId) !== 1 || rowsByCallId.get(row.callId) !== 1) {
        continue;
      }
      const title = delegateChainDescription(row.message);
      if (title && !chainDescriptionByCallId.has(row.callId)) {
        chainDescriptionByCallId.set(row.callId, { order: row.order, title });
      }
    }
  }

  // Every alias a `Task` call answers to — its delegation id and its call id —
  // mapped once to the seed calls a query for it starts from, in session order.
  // This is the seed scan the chain walk used to repeat per alias, done once.
  const seedsByAlias = new Map<string, string[]>();
  /** The first delegation call's identity per call id, for `latestDelegationId`. */
  const firstDelegationIdByCallId = new Map<string, string>();
  for (const call of delegationCalls) {
    if (!firstDelegationIdByCallId.has(call.callId)) {
      firstDelegationIdByCallId.set(call.callId, call.delegationId);
    }
    for (const alias of [call.delegationId, call.callId]) {
      const seeds = seedsByAlias.get(alias);
      if (seeds) {
        if (!seeds.includes(call.callId)) seeds.push(call.callId);
      } else {
        seedsByAlias.set(alias, [call.callId]);
      }
    }
  }

  // The resume graph as directed reachability: forward edges from every
  // accepted resume, plus the kept resume-link edges walked backward. A chain
  // is what a seed reaches — a fork sibling no kept edge walks back from is
  // not in its reach, so membership is not an undirected component. The walk
  // itself stays per alias (its reachable set is the answer), but everything
  // the walk's callers used to re-derive from the whole transcript is resolved
  // once here: the seed scan above, the segment rows per call id below, and —
  // for the two aggregates a query can ask about any alias, the latest
  // delegation call and the earliest description — their values over every
  // node's reachable set, computed on the strongly connected condensation
  // (min/max over a reachable set combine over successors, so one post-order
  // pass over the condensation settles every alias in O(1)).
  const successorsByNode = new Map<string, string[]>();
  for (const [prior, nexts] of forward) successorsByNode.set(prior, [...nexts]);
  for (const [next, priors] of backward) {
    const succ = successorsByNode.get(next);
    if (succ) succ.push(...priors); else successorsByNode.set(next, [...priors]);
  }
  const predecessorsByNode = new Map<string, string[]>();
  for (const [from, succs] of successorsByNode) {
    for (const to of succs) {
      const pred = predecessorsByNode.get(to);
      if (pred) pred.push(from); else predecessorsByNode.set(to, [from]);
    }
  }
  const graphNodes: string[] = [];
  const seenGraphNode = new Set<string>();
  const addGraphNode = (id: string) => {
    if (!seenGraphNode.has(id)) { seenGraphNode.add(id); graphNodes.push(id); }
  };
  for (const call of delegationCalls) addGraphNode(call.callId);
  for (const [node, succs] of successorsByNode) { addGraphNode(node); for (const s of succs) addGraphNode(s); }
  /** The last delegation call per call id (duplicate rows keep the last). */
  const lastDelegationCallByCallId = new Map<string, CallRow>();
  for (const call of delegationCalls) lastDelegationCallByCallId.set(call.callId, call);
  /** Segment rows per call id, in session order, for the metrics fold. */
  const segmentRowsByCallId = new Map<string, CallRow[]>();
  for (const call of calls) {
    if (!call.segment) continue;
    const rows = segmentRowsByCallId.get(call.callId);
    if (rows) rows.push(call); else segmentRowsByCallId.set(call.callId, [call]);
  }

  // Kosaraju, iteratively: finishing order on the graph, then components on
  // the reversed graph. No recursion — a long resume chain is the deep case.
  const finished: string[] = [];
  const visitedNode = new Set<string>();
  for (const start of graphNodes) {
    if (visitedNode.has(start)) continue;
    visitedNode.add(start);
    const stack: { node: string; succs: readonly string[]; index: number }[] = [
      { node: start, succs: successorsByNode.get(start) ?? EMPTY_LIST, index: 0 },
    ];
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      if (frame.index < frame.succs.length) {
        const next = frame.succs[frame.index];
        frame.index += 1;
        if (!visitedNode.has(next)) {
          visitedNode.add(next);
          stack.push({ node: next, succs: successorsByNode.get(next) ?? EMPTY_LIST, index: 0 });
        }
      } else {
        finished.push(frame.node);
        stack.pop();
      }
    }
  }
  const sccOfNode = new Map<string, number>();
  const sccMembers: string[][] = [];
  for (let i = finished.length - 1; i >= 0; i -= 1) {
    const start = finished[i];
    if (sccOfNode.has(start)) continue;
    const id = sccMembers.length;
    const members: string[] = [];
    sccOfNode.set(start, id);
    const stack = [start];
    while (stack.length > 0) {
      const node = stack.pop() as string;
      members.push(node);
      for (const pred of predecessorsByNode.get(node) ?? EMPTY_LIST) {
        if (!sccOfNode.has(pred)) { sccOfNode.set(pred, id); stack.push(pred); }
      }
    }
    sccMembers.push(members);
  }
  // Reachable aggregates per component: each component's own latest call and
  // earliest description, then successors' aggregates folded in post-order
  // over the condensation DAG.
  const reachableFacts: ReachableFacts[] = sccMembers.map(() => ({
    latestCall: null, titleEntry: null, chainTitleEntry: null,
  }));
  sccMembers.forEach((members, id) => {
    const facts = reachableFacts[id];
    for (const node of members) {
      const row = lastDelegationCallByCallId.get(node);
      if (row && (!facts.latestCall || row.order > facts.latestCall.order)) facts.latestCall = row;
      const named = firstTitle.get(node);
      if (named && (!facts.titleEntry || named.order < facts.titleEntry.order)) facts.titleEntry = named;
      const stamped = chainDescriptionByCallId.size
        ? chainDescriptionByCallId.get(node)
        : undefined;
      if (stamped && (!facts.chainTitleEntry || stamped.order < facts.chainTitleEntry.order)) {
        facts.chainTitleEntry = stamped;
      }
    }
  });
  const sccSuccessors: number[][] = sccMembers.map((members, id) => {
    const succ = new Set<number>();
    for (const node of members) {
      for (const next of successorsByNode.get(node) ?? EMPTY_LIST) {
        const target = sccOfNode.get(next);
        if (target !== undefined && target !== id) succ.add(target);
      }
    }
    return [...succ];
  });
  const foldedScc = new Set<number>();
  for (let start = 0; start < sccMembers.length; start += 1) {
    if (foldedScc.has(start)) continue;
    const stack: { id: number; index: number }[] = [{ id: start, index: 0 }];
    const onStack = new Set<number>([start]);
    while (stack.length > 0) {
      const frame = stack[stack.length - 1];
      const succs = sccSuccessors[frame.id];
      if (frame.index < succs.length) {
        const next = succs[frame.index];
        frame.index += 1;
        if (!foldedScc.has(next) && !onStack.has(next)) {
          onStack.add(next);
          stack.push({ id: next, index: 0 });
        }
      } else {
        stack.pop();
        onStack.delete(frame.id);
        const facts = reachableFacts[frame.id];
        for (const next of succs) {
          const succFacts = reachableFacts[next];
          if (succFacts.latestCall && (!facts.latestCall || succFacts.latestCall.order > facts.latestCall.order)) {
            facts.latestCall = succFacts.latestCall;
          }
          if (succFacts.titleEntry && (!facts.titleEntry || succFacts.titleEntry.order < facts.titleEntry.order)) {
            facts.titleEntry = succFacts.titleEntry;
          }
          if (
            succFacts.chainTitleEntry &&
            (!facts.chainTitleEntry || succFacts.chainTitleEntry.order < facts.chainTitleEntry.order)
          ) {
            facts.chainTitleEntry = succFacts.chainTitleEntry;
          }
        }
        foldedScc.add(frame.id);
      }
    }
  }

  /** The reachable aggregates for every seed of `target` combined, or null. */
  const factsForAlias = (target: string): ReachableFacts | null => {
    const seeds = seedsByAlias.get(target);
    if (!seeds) return null;
    let latestCall: CallRow | null = null;
    let titleEntry: { order: number; title: string } | null = null;
    let chainTitleEntry: { order: number; title: string } | null = null;
    for (const seed of seeds) {
      const id = sccOfNode.get(seed);
      if (id === undefined) continue;
      const facts = reachableFacts[id];
      if (facts.latestCall && (!latestCall || facts.latestCall.order > latestCall.order)) latestCall = facts.latestCall;
      if (facts.titleEntry && (!titleEntry || facts.titleEntry.order < titleEntry.order)) titleEntry = facts.titleEntry;
      if (
        facts.chainTitleEntry &&
        (!chainTitleEntry || facts.chainTitleEntry.order < chainTitleEntry.order)
      ) {
        chainTitleEntry = facts.chainTitleEntry;
      }
    }
    return { latestCall, titleEntry, chainTitleEntry };
  };

  /** Folded figures per alias, as before. */
  const foldedMetrics = new Map<string, SubagentMetrics | null>();
  /** Reachable chains per alias, walked once per alias as before. */
  const chains = new Map<string, ReadonlySet<string>>();

  const chainCallIds = (delegationId: string): ReadonlySet<string> => {
    const target = delegationId.trim();
    if (!target) return EMPTY_CHAIN;
    const cached = chains.get(target);
    if (cached) return cached;
    const seeds = seedsByAlias.get(target);
    if (!seeds) return EMPTY_CHAIN;
    const chain = new Set<string>(seeds);
    const queue = [...seeds];
    for (let head = 0; head < queue.length; head += 1) {
      const current = queue[head];
      for (const id of forward.get(current) ?? EMPTY_LIST) {
        if (chain.has(id)) continue;
        chain.add(id);
        queue.push(id);
      }
      for (const id of backward.get(current) ?? EMPTY_LIST) {
        if (chain.has(id)) continue;
        chain.add(id);
        queue.push(id);
      }
    }
    chains.set(target, chain);
    return chain;
  };

  /**
   * Fallback rows per call id, built once on first need: the rows the fold
   * reads when no segment row is recognised (a namespaced `Task` variant),
   * keyed exactly as the old per-query tool-row scan collected them.
   */
  let fallbackByCallId: Map<string, CallRow[]> | null = null;
  const fallbackRowsByCallId = (): Map<string, CallRow[]> => {
    if (!fallbackByCallId) {
      const byCallId = new Map<string, CallRow[]>();
      for (let order = 0; order < toolRows.length; order += 1) {
        const message = toolRows[order];
        const callId = message.toolCallId;
        if (!callId) continue;
        const row: CallRow = {
          callId,
          delegationId: delegationIdForMessage(message),
          order,
          snapshot: parseSubagentMetrics(toolResultPayload(message)),
          segment: isTaskSegmentTool(message),
          message,
        };
        const rows = byCallId.get(callId);
        if (rows) rows.push(row); else byCallId.set(callId, [row]);
      }
      fallbackByCallId = byCallId;
    }
    return fallbackByCallId;
  };

  /**
   * The chain's own calls in session order: its segment rows gathered per
   * member call id, or the fallback rows when it has none.
   */
  const orderedRowsForChain = (chain: ReadonlySet<string>): CallRow[] => {
    const rows: CallRow[] = [];
    for (const id of chain) {
      const segments = segmentRowsByCallId.get(id);
      if (segments) rows.push(...segments);
    }
    if (rows.length > 0) return rows.sort((a, b) => a.order - b.order);
    const fallbackByCallIdBuilt = fallbackRowsByCallId();
    for (const id of chain) {
      const fallback = fallbackByCallIdBuilt.get(id);
      if (fallback) rows.push(...fallback);
    }
    return rows.sort((a, b) => a.order - b.order);
  };

  /**
   * The chain fold itself: snapshots first, lifecycle roster entries for the
   * segments that reported nothing, the child's own usage last, with spend
   * folded through the shared operation ledger and occupancy kept as a gauge.
   */
  const foldChain = (rows: readonly CallRow[]): SubagentMetrics | null => {
    const entries: SubagentMetrics[] = [];
    let snapshotSpend: MessageUsage | undefined;
    let childSpend: MessageUsage | undefined;
    let gauge = UNMEASURED_CONTEXT;
    // Canonical throughput per run segment, keyed by delegation: the latest
    // snapshot of one delegation replaces its totals (a re-report or replay
    // never adds a duplicate), and only distinct run segments sum.
    const totalsByDelegation = new Map<string, GenerationThroughputTotals>();
    for (const row of rows) {
      const lifecycleParsed = lifecycle.get(row.delegationId) ?? null;
      const segmentParsed = row.snapshot ?? lifecycleParsed;
      if (segmentParsed) {
        entries.push(segmentParsed);
        snapshotSpend = addUsage(snapshotSpend, segmentParsed.usage);
      }
      const totals = row.snapshot?.throughput ?? lifecycleParsed?.throughput;
      if (totals) totalsByDelegation.set(row.delegationId, totals);
      const child = childUsage.get(row.callId) ?? factsChildUsage.get(row.callId);
      if (child) childSpend = addUsage(childSpend, child.usage);
      const occupancy =
        row.snapshot?.contextTokens ?? lifecycleParsed?.contextTokens ?? child?.occupancy;
      const provenance =
        row.snapshot?.contextTokens !== undefined
          ? "snapshot"
          : lifecycleParsed?.contextTokens !== undefined
            ? "lifecycle"
            : child
              ? "child"
              : "unknown";
      gauge = foldChainContextGauge(gauge, occupancy, provenance, provenance === "child");
    }
    // Spend: snapshots first; fold child spend through the ledger when it
    // carries operation identity (dedup-safe), or when snapshots have no spend
    // at all (legacy fallback).
    let usage = snapshotSpend;
    if (childSpend) {
      if (hasUsageIdentity(childSpend)) {
        usage = addUsage(usage, childSpend);
      } else if (!usage) {
        usage = childSpend;
      }
    }
    const base = aggregateSubagentChainMetrics(entries);
    // One session's chain is one average: distinct run segments sum, and a
    // re-reported delegation keeps only its latest totals.
    let throughput: GenerationThroughputTotals | undefined;
    for (const totals of totalsByDelegation.values()) {
      throughput = addThroughputTotals(throughput, totals);
    }
    if (!base && !usage && gauge.tokens === undefined && !throughput) return null;
    return {
      ...(base?.toolCalls !== undefined ? { toolCalls: base.toolCalls } : {}),
      ...(base?.turns !== undefined ? { turns: base.turns } : {}),
      ...(gauge.tokens !== undefined ? { contextTokens: gauge.tokens } : {}),
      ...(usage ? { usage } : {}),
      ...(throughput ? { throughput } : {}),
      contextProvenance: gauge.provenance,
      ...(gauge.estimated ? { contextEstimated: true } : {}),
    };
  };


  const metricsOf = (delegationId: string): SubagentMetrics | null => {
    const target = delegationId.trim();
    if (!target) return null;
    const cached = foldedMetrics.get(target);
    if (cached !== undefined) return cached;
    const chain = chainCallIds(target);
    const result = chain.size === 0 ? null : foldChain(orderedRowsForChain(chain));
    foldedMetrics.set(target, result);
    return result;
  };

  const latestCallId = (delegationId: string): string | null => {
    const target = delegationId.trim();
    if (!target) return null;
    return factsForAlias(target)?.latestCall?.callId ?? null;
  };

  const title = (delegationId: string): string => {
    const target = delegationId.trim();
    if (!target) return "";
    const facts = factsForAlias(target);
    // The host fact, when a reachable accepted call carries one, is the
    // full-history chain title; the page-local earliest description is the
    // fallback for older hosts and reads that carry no fact.
    return facts?.chainTitleEntry?.title ?? facts?.titleEntry?.title ?? "";
  };

  const { titles, chainKeys, agents } = batchMaps(
    delegationCalls,
    resumeLink,
    executedAgentByCallId,
    chainDescriptionByCallId,
  );

  // One fold per chain, published under every call id the chain holds, so a card
  // of any segment reads the figures of the work it belongs to.
  const metricsByCallId = new Map<string, SubagentMetrics>();
  const seen = new Set<string>();
  for (const call of delegationCalls) {
    if (seen.has(call.callId)) continue;
    const chain = chainCallIds(call.delegationId);
    if (chain.size === 0) continue;
    for (const id of chain) seen.add(id);
    const aggregate = metricsOf(call.delegationId);
    if (!aggregate) continue;
    for (const id of chain) metricsByCallId.set(id, aggregate);
  }

  return {
    chainCallIds,
    latestCallId,
    latestDelegationId: (delegationId: string): string => {
      const latest = latestCallId(delegationId);
      if (!latest) return delegationId.trim() ? delegationId.trim() : delegationId;
      return firstDelegationIdByCallId.get(latest) ?? latest;
    },
    title,
    metrics: metricsOf,
    titles,
    agents,
    executedAgentByCallId,
    chainKeys,
    metricsByCallId,
    userOriginRows,
    userOriginMessages,
    lifecycleRows,
    taskRowsByDelegationId,
  };
}

function collectRosterMetrics(
  message: UiMessage,
  into: Map<string, SubagentMetrics>,
): void {
  const payload = asRecord(toolResultPayload(message));
  if (!payload) return;
  for (const key of ["delegations", "stopped"] as const) {
    const entries = payload[key];
    if (!Array.isArray(entries)) continue;
    for (const entry of entries) {
      const record = asRecord(entry);
      if (!record) continue;
      const id = record.delegationId;
      if (typeof id !== "string" || !id) continue;
      const parsed = parseSubagentMetrics(record);
      if (parsed) into.set(id, { ...parsed, contextProvenance: "lifecycle" });
    }
  }
}

/**
 * The batch maps the transcript providers hand down: every `Task` call's title
 * and requested agent, each keyed by the identity its row is keyed by, and
 * every identity's chain key.
 *
 * One chain is one child session however many `Task` rows opened it, so all
 * three maps name a chain by its earliest call: the resume edges point a
 * continuation at the call it continues, and walking to the earliest ancestor
 * names the component without re-reading the conversation once per call.
 *
 * The walk is resolved once per call and path-compressed: a call that reaches
 * an already-resolved ancestor takes that ancestor's root as its own. Resume
 * edges may also close into a cycle, which has no fixpoint ancestor; those
 * starts keep the bounded-walk answer keyed by their own call instead of
 * entering the compressed map, so one start's parity answer never becomes
 * another start's root.
 */
function batchMaps(
  calls: readonly CallRow[],
  resumeLink: ReadonlyMap<string, string>,
  executedAgentByCallId: ReadonlyMap<string, string>,
  chainDescriptionByCallId: ReadonlyMap<string, { order: number; title: string }>,
): {
  titles: ReadonlyMap<string, string>;
  agents: ReadonlyMap<string, string>;
  chainKeys: ReadonlyMap<string, string>;
} {
  const titles = new Map<string, string>();
  const agents = new Map<string, string>();
  const chainKeys = new Map<string, string>();
  if (calls.length === 0) return { titles, agents, chainKeys };
  const parentOf = new Map<string, string>();
  for (const [prior, next] of resumeLink) {
    if (!parentOf.has(next)) parentOf.set(next, prior);
  }
  // The bounded walk every compressed answer must agree with: an ancestor
  // chain that closes into a cycle stops after the same number of hops for
  // every start, so a cycle's answer depends on where the walk started.
  const walkRoot = (callId: string): string => {
    let root = callId;
    for (let guard = 0; guard <= calls.length; guard += 1) {
      const parent = parentOf.get(root);
      if (!parent || parent === root) break;
      root = parent;
    }
    return root;
  };
  const compressed = new Map<string, string>();
  const cycleRoots = new Map<string, string>();
  const rootOf = (callId: string): string => {
    const memoized = compressed.get(callId) ?? cycleRoots.get(callId);
    if (memoized !== undefined) return memoized;
    const path: string[] = [];
    const seen = new Set<string>();
    let node = callId;
    let root: string | undefined;
    while (root === undefined) {
      const known = compressed.get(node);
      if (known !== undefined) {
        root = known;
        break;
      }
      if (seen.has(node)) break; // a resume cycle has no earliest ancestor
      seen.add(node);
      const parent = parentOf.get(node);
      if (!parent || parent === node) {
        root = node;
        break;
      }
      path.push(node);
      node = parent;
    }
    if (root === undefined) {
      const bounded = walkRoot(callId);
      cycleRoots.set(callId, bounded);
      return bounded;
    }
    for (const step of path) compressed.set(step, root);
    compressed.set(callId, root);
    return root;
  };
  // Session order decides: the chain's first description is its title, and a
  // continuation's own description never replaces it. The recorded agent
  // name follows the same earliest rule, with the single fallback of
  // `delegateConcreteAgentName`: the chain's earliest concrete name (an
  // executed child name, projected facts, or the result's recorded name)
  // is the delegation's name however late in the chain it appears, and the
  // earliest requested id is only the fallback when no segment recorded a
  // concrete name. One chain therefore keeps one recorded name across the
  // full and projected reads, and its grouping never changes.
  const titleByRoot = new Map<string, string>();
  // The host fact titles the whole local root group ahead of its page-local
  // earliest description, exactly as the per-ID lookup resolves it: first
  // stamped call in session order wins, and calls arrive in session order.
  const chainTitleByRoot = new Map<string, string>();
  const concreteAgentByRoot = new Map<string, string>();
  const requestedAgentByRoot = new Map<string, string>();
  for (const call of calls) {
    const root = rootOf(call.callId);
    if (!titleByRoot.has(root)) {
      const dispatchTitle = delegateTaskTitle(call.message);
      if (dispatchTitle) titleByRoot.set(root, dispatchTitle);
    }
    if (!chainTitleByRoot.has(root) && chainDescriptionByCallId.size) {
      const stamped = chainDescriptionByCallId.get(call.callId)?.title;
      if (stamped) chainTitleByRoot.set(root, stamped);
    }
    if (!concreteAgentByRoot.has(root)) {
      const concrete = delegateConcreteAgentName(
        call.message,
        executedAgentByCallId.get(call.callId),
      );
      if (concrete) concreteAgentByRoot.set(root, concrete);
    }
    if (!requestedAgentByRoot.has(root)) {
      const dispatchAgent = delegateTaskAgent(call.message).trim();
      if (dispatchAgent) requestedAgentByRoot.set(root, dispatchAgent);
    }
  }
  for (const call of calls) {
    const key = rootOf(call.callId);
    chainKeys.set(call.callId, key);
    if (!chainKeys.has(call.delegationId)) chainKeys.set(call.delegationId, key);
    titles.set(
      call.delegationId,
      chainTitleByRoot.get(key) ?? titleByRoot.get(key) ?? "",
    );
    agents.set(
      call.delegationId,
      concreteAgentByRoot.get(key) ?? requestedAgentByRoot.get(key) ?? "",
    );
  }
  return { titles, agents, chainKeys };
}
