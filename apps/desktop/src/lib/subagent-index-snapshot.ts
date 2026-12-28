import type { UiMessage } from "@pi-desktop/shared";
import { isUserOriginTaskMarker } from "./subagent-actions";
import { isSettledSubagentCall } from "./assistant-turns";
import {
  createRelevantRowsCache,
  peekSessionMessageSnapshot,
  relevantRowsIncremental,
  type RelevantRowsCache,
  type SessionMessageSnapshot,
} from "./session-transcript-updates";
import { sameChainFacts, sameChildRunFacts } from "./subagent-chain-facts";
import {
  delegateChainDescription,
  delegateTaskAgent,
  delegateTaskTitle,
} from "./subagent-task-call";

/**
 * The single snapshot owner of the subagent transcript index.
 *
 * `subagentTranscriptIndex` is where every consumer's question lands, so it
 * is also the one place that decides whether a new messages array needs a
 * new analysis. The decision trusts only the source snapshot the store
 * already registered for the array (`peekSessionMessageSnapshot` — never
 * builds one): same owner, later generation, and a block-by-block diff in
 * which every changed row provably cannot move a delegation fact. Anything
 * else — an unregistered array, another owner, a stale generation read out
 * of order, a rewrite with no proven change-set, any row the judgements
 * below cannot prove inert — takes the full analysis. No consumer keeps a
 * cursor of its own, so there is exactly one inert rule and exactly one
 * index object per source revision for every consumer to share.
 *
 * A relevant change still rebuilds, but only over the rows that can move a
 * delegation fact: for a registered source the rebuild input is the derived
 * relevant-row view of the same array (see `isIndexRelevantRow`), kept per
 * source owner in the entry below and re-filtered only for blocks whose
 * identity changed. The view is a subsequence in original order holding the
 * original row objects, so the analysis over it answers exactly as the
 * analysis over the whole array — relative order among the rows it read is
 * unchanged, and the index exposes rows and ids, never positions. It is
 * never persisted and carries no identity of its own; lives and dies with
 * the owner entry. An unregistered array keeps the plain full analysis as
 * its independent path.
 *
 * Two WeakMaps point at the same entry: by array (the identity a caller
 * hands over) and by snapshot owner (the latest entry for that
 * conversation). The owner pointer only moves forward: a read of an older
 * generation builds its own correct answer for that array but never
 * rewinds the pointer, so out-of-order reads cannot make a newer revision
 * reuse an older branch. Entries are immutable once published — reuse
 * returns the previous entry's index object untouched, and a relevant
 * change publishes a new entry — so a held index keeps answering for its
 * own revision forever.
 */
type IndexEntry<TIndex> = {
  index: TIndex;
  snapshot: SessionMessageSnapshot | undefined;
  /** Call ids whose `Task` row is settled: a first child row cannot re-judge acceptance. */
  settledCallIds: ReadonlySet<string>;
  /** Call ids with a recorded first executed agent name: a later child row cannot rename them. */
  namedCallIds: ReadonlySet<string>;
  /**
   * This owner's derived relevant-row view cursor, shared by every entry of
   * the owner so a rebuild re-filters only blocks whose identity changed.
   * The cursor's own owner check re-filters everything on an owner switch;
   * an out-of-order older read re-filters its differing blocks and the next
   * newer read re-filters back — wasteful, never wrong.
   */
  relevantCache: RelevantRowsCache;
};

export type SubagentIndexSnapshotStore = {
  resolve<TIndex extends { taskRowsByDelegationId: ReadonlyMap<string, readonly UiMessage[]>; executedAgentByCallId?: ReadonlyMap<string, string> }>(
    messages: readonly UiMessage[],
    build: (messages: readonly UiMessage[]) => TIndex,
  ): TIndex;
};

/**
 * Derive the settled call ids from a built index: the accepted `Task` rows
 * that carry a delegation handle are exactly the rows whose acceptance no
 * child row can change (`isSettledSubagentCall`), and `taskRowsByDelegationId`
 * already holds them grouped by that handle. Rows still spawning without a
 * handle are deliberately absent — appending their first child is relevant.
 */
function settledCallIdsOf(index: {
  taskRowsByDelegationId: ReadonlyMap<string, readonly UiMessage[]>;
}): ReadonlySet<string> {
  const settled = new Set<string>();
  for (const rows of index.taskRowsByDelegationId.values()) {
    for (const row of rows) {
      if (row.toolCallId && isSettledSubagentCall(row)) settled.add(row.toolCallId);
    }
  }
  return settled;
}

/**
 * Derive the call ids that already carry a first executed agent name from a
 * built index: an appended child row naming one of these parents cannot
 * change the recorded name (the first name per call already stands), while
 * the first such row under any other parent is late identity evidence that
 * must rebuild.
 */
function namedCallIdsOf(index: {
  executedAgentByCallId?: ReadonlyMap<string, string>;
}): ReadonlySet<string> {
  return new Set(index.executedAgentByCallId?.keys() ?? []);
}

export function createSubagentIndexSnapshotStore(): SubagentIndexSnapshotStore {
  const byArray = new WeakMap<readonly UiMessage[], IndexEntry<unknown>>();
  const byOwner = new WeakMap<object, IndexEntry<unknown>>();

  const publish = <TIndex>(
    messages: readonly UiMessage[],
    entry: IndexEntry<TIndex>,
  ): TIndex => {
    byArray.set(messages, entry as IndexEntry<unknown>);
    const snapshot = entry.snapshot;
    if (snapshot) {
      const current = byOwner.get(snapshot.owner);
      // The owner pointer moves only forward in generation. An equal or
      // older generation building here is an out-of-order or branched read:
      // its own array still answers correctly above, but the conversation's
      // latest entry stays the newer one.
      if (
        !current?.snapshot ||
        snapshot.generation >= current.snapshot.generation
      ) {
        byOwner.set(snapshot.owner, entry as IndexEntry<unknown>);
      }
    }
    return entry.index;
  };

  return {
    resolve(messages, build) {
      const prior = byArray.get(messages);
      if (prior) return prior.index as ReturnType<typeof build>;

      const snapshot = peekSessionMessageSnapshot(messages);
      const owned = snapshot ? byOwner.get(snapshot.owner) : undefined;
      if (snapshot && owned && canReuse(owned, snapshot)) {
        return publish(messages, {
          index: owned.index,
          snapshot,
          settledCallIds: owned.settledCallIds,
          namedCallIds: owned.namedCallIds,
          relevantCache: owned.relevantCache,
        }) as ReturnType<typeof build>;
      }

      // A registered source rebuilds over its derived relevant-row view; the
      // snapshot is known to exist (`peek` above), so deriving the view
      // never builds a registration for an array nobody registered. An
      // unregistered array keeps the plain full analysis untouched.
      const relevantCache =
        snapshot && owned?.snapshot?.owner === snapshot.owner
          ? owned.relevantCache
          : createRelevantRowsCache();
      const built = snapshot
        ? build(relevantRowsIncremental(messages, isIndexRelevantRow, relevantCache))
        : build(messages);
      const entry: IndexEntry<typeof built> = {
        index: built,
        snapshot,
        settledCallIds: snapshot ? settledCallIdsOf(built) : EMPTY_SETTLED,
        namedCallIds: snapshot ? namedCallIdsOf(built) : EMPTY_SETTLED,
        relevantCache,
      };
      return publish(messages, entry);
    },
  };
}

const EMPTY_SETTLED: ReadonlySet<string> = new Set();

/**
 * Whether the analysis can read any delegation fact from this row — the one
 * relevance rule for the derived rebuild view, stated as the presence of
 * exactly the fields the builder's own gates test, so the rule cannot drift
 * into a second interpretation of a payload:
 *
 * - every `tool` row: the builder's tool branch (segment snapshots,
 *   lifecycle rosters, the fallback rows) and the resume-link walk both
 *   read tool rows, `Task` and ordinary alike;
 * - any row carrying the host chain-title fact (`chainDescription`): a
 *   bounded page's retained `Task` row speaks through it even when the
 *   chain's root row is not on the page;
 * - any row with a parent call id: the child-presence evidence both walks
 *   collect (`childParents`), and the parent a child usage report folds
 *   under;
 * - any row with an agent name: the executed identity the recorded-name
 *   rule reads for its parent call;
 * - any row with a call id: the first-description gate, plus the tool-row
 *   and resume identities keyed by it;
 * - any row carrying usage, tool args or a tool result: the child-report
 *   gate (`isValidChildAssistant`) and the parsed dispatch/result facts —
 *   retained on presence alone, never re-interpreted here, so an unknown
 *   payload shape stays in the view and the builder judges it.
 *
 * A row failing every test is a plain text row: the builder's per-row reads
 * of it (`role`, `toolCallId`, `parentToolCallId`) all come back absent and
 * contribute nothing, so dropping it cannot change any answer. The view is
 * the rows passing this test in original order — a subsequence, so every
 * session-order comparison among retained rows keeps its verdict.
 */
function isIndexRelevantRow(message: UiMessage): boolean {
  if (message.role === "tool") return true;
  if (message.childRunFacts !== undefined) return true;
  if (message.chainDescription !== undefined) return true;
  if (message.parentToolCallId !== undefined) return true;
  if (message.agentName !== undefined) return true;
  if (message.toolCallId !== undefined) return true;
  if (message.usage !== undefined) return true;
  if (message.toolArgs !== undefined) return true;
  if (message.toolResult !== undefined) return true;
  return false;
}

/**
 * Whether every row that differs between the owner's previous snapshot and
 * `next` is provably inert for the index, reading only changed blocks:
 * blocks are 64-row slices whose identity the source registration
 * preserves, so an unchanged block's rows cannot have been touched, and a
 * changed block is compared row-by-row by position (replacements) or
 * against absence (appends past the previous block end). A shorter array,
 * a non-unique snapshot, or rows appearing anywhere but the append
 * positions fall back. The comparison is against the owner's latest
 * snapshot only, which is what makes skipped renders safe: the diff is
 * cumulative from that snapshot, never a chain of per-consumer cursors.
 */
function canReuse(
  previous: IndexEntry<unknown>,
  next: SessionMessageSnapshot,
): boolean {
  const prev = previous.snapshot;
  if (!prev || prev.owner !== next.owner) return false;
  if (next.generation <= prev.generation || !next.unique) return false;
  const prevBlocks = prev.blocks;
  const nextBlocks = next.blocks;
  if (nextBlocks.length < prevBlocks.length) return false;
  for (let blockIndex = 0; blockIndex < nextBlocks.length; blockIndex += 1) {
    const nextBlock = nextBlocks[blockIndex];
    const prevBlock = prevBlocks[blockIndex];
    if (prevBlock === nextBlock) continue;
    if (!prevBlock) {
      for (const row of nextBlock) {
        if (!isInertAppend(row, previous.settledCallIds, previous.namedCallIds)) return false;
      }
      continue;
    }
    if (nextBlock.length < prevBlock.length) return false;
    for (let position = 0; position < nextBlock.length; position += 1) {
      const after = nextBlock[position];
      if (position >= prevBlock.length) {
        if (!isInertAppend(after, previous.settledCallIds, previous.namedCallIds)) return false;
        continue;
      }
      const before = prevBlock[position];
      if (before !== after && !isInertReplacement(before, after)) return false;
    }
  }
  return true;
}

/**
 * A replaced row whose every index-readable fact is unchanged: the chain
 * facts `sameChainFacts` judges (identity, tool, call/parent ids, status,
 * the host `chainDescription` title fact the title resolution reads,
 * resume and delegation identities), the usage object by reference (a
 * valid child report folds it; a streamed text edit keeps the reference,
 * a new report is not this row's inert edit), the tool result by reference
 * (segment counters and lifecycle rosters are parsed from it), and every
 * parsed `toolArgs` fact when the args object itself was rebuilt. Text,
 * thinking, timestamps and status are never read by the analysis, so a
 * row differing only there reuses.
 */
function isInertReplacement(previous: UiMessage, next: UiMessage): boolean {
  if (previous.id !== next.id) return false;
  if (!sameChainFacts(previous, next)) return false;
  if (delegateChainDescription(previous) !== delegateChainDescription(next)) return false;
  if (previous.agentName !== next.agentName) return false;
  if (!sameChildRunFacts(previous, next)) return false;
  if (previous.usage !== next.usage) return false;
  if (previous.toolResult !== next.toolResult) return false;
  if (previous.toolArgs !== next.toolArgs) {
    if (delegateTaskTitle(previous) !== delegateTaskTitle(next)) return false;
    if (delegateTaskAgent(previous) !== delegateTaskAgent(next)) return false;
    if (
      isUserOriginTaskMarker({ toolArgs: previous.toolArgs }) !==
      isUserOriginTaskMarker({ toolArgs: next.toolArgs })
    ) {
      return false;
    }
  }
  return true;
}

/**
 * An appended row that cannot seed, extend or retarget a chain and carries
 * nothing the fold reads: not a tool row (any tool row — `Task`, lifecycle
 * or ordinary — rebuilds, conservatively), no call id, no tool payload and
 * no usage. A child row (`parentToolCallId` set, which the per-consumer
 * cursor used to reject outright) is inert only when its parent call is
 * settled, because for an unsettled call the first child row is the very
 * evidence that can accept it (`isAcceptedSubagentCall` with a child run).
 * An agent name on the appended row is likewise inert only once its parent
 * call already has a recorded executed name (`namedCallIds`); before that
 * it is the late identity evidence that renames the chain.
 */
function isInertAppend(
  message: UiMessage,
  settledCallIds: ReadonlySet<string>,
  namedCallIds: ReadonlySet<string>,
): boolean {
  if (message.role !== "assistant" && message.role !== "user") return false;
  if (message.childRunFacts !== undefined) return false;
  if (message.toolCallId !== undefined) return false;
  if (message.toolArgs !== undefined || message.toolResult !== undefined) return false;
  if (message.usage !== undefined) return false;
  const parent = message.parentToolCallId;
  // An executed agent name is late identity evidence only until its parent
  // call has one recorded: the first named child row can rename the chain,
  // later ones cannot move the first-per-call name the index already holds.
  if (
    message.agentName !== undefined &&
    parent !== undefined &&
    !namedCallIds.has(parent)
  ) {
    return false;
  }
  if (parent !== undefined && !settledCallIds.has(parent)) return false;
  return true;
}
