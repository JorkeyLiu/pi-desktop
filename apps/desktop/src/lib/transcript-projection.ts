import type { ContextCompactionMark, UiMessage } from "@pi-desktop/shared";
import {
  buildTranscriptEntries,
  compactionPlacement,
  createTranscriptAppender,
  delegateRunItems,
  delegateRowHasRunFacts,
  chainLatestCalls,
  effectiveTranscriptCoord,
  isSettledSubagentCall,
  isTranscriptRow,
  messageThinking,
  reuseTranscriptEntries,
  stampTranscriptActivityEnds,
  type AssistantActivityItem,
  type AssistantTurnEntry,
  type AssistantTurnPart,
  type SubagentRun,
  type TranscriptEntry,
} from "./assistant-turns";
import { isUserOriginTaskMarker } from "./subagent-actions";
import { sameChainFacts, sameChildRunFacts } from "./subagent-chain-facts";
import {
  getSessionMessageSnapshot,
  SESSION_MESSAGE_BLOCK_SIZE,
} from "./session-transcript-updates";
import { isDelegationStartTool } from "./tool-display";
import { isChildRunFactsMessage, positionOf } from "@pi-desktop/shared";
import { messageContentFacts } from "./transcript-summary";
import {
  snapshotMapOf,
  snapshotSequenceOf,
  type SnapshotMap,
  type SnapshotSequence,
} from "./snapshot-collections";

/**
 * One immutable snapshot root per generation: `entries` and `visible` are
 * persistent sequences (append/set path-copy O(log n) nodes, retained
 * generations keep answering for themselves), and `history` is the O(1)
 * range view `[0, length-1)` of the same `entries` root — never a copied
 * array. Materialization (`toArray`) happens only at explicit cold/window
 * boundaries in consumers and tests.
 */
export type TranscriptProjection = {
  entries: SnapshotSequence<TranscriptEntry>;
  visible: SnapshotSequence<UiMessage>;
  history: SnapshotSequence<TranscriptEntry>;
};

type Location = {
  entry: number;
  part?: number;
  item?: number;
  delegateItem?: number;
};

type MessageShape = {
  visible: boolean;
  thinking: boolean;
  content: boolean;
  answer: boolean;
};

/** Facts of one announced call an appended delegate row may attach to. */
type CallFacts = {
  /** The exact published row object. */
  row: UiMessage;
  /** Whether acceptance is settled without child evidence. */
  settled: boolean;
};

type ProjectionState = {
  source: ReturnType<typeof getSessionMessageSnapshot>;
  messages: UiMessage[];
  compactions: readonly ContextCompactionMark[];
  projection: TranscriptProjection;
  locations: SnapshotMap<readonly Location[]>;
  visiblePositions: SnapshotMap<number>;
  /** Tool call ids historical delegate rows hang from; an appended tool row with one of these ids may carry delegate runs and must rebuild. */
  parentCallIds: SnapshotMap<true>;
  /** Whether any visible row carries a coordinate; coord-placed marks switch placement rules when the first one arrives. */
  hasDefinedCoord: boolean;
  /**
   * Where a delegate row naming this call id attaches: the entry/part/item of
   * the tool card that carries its run in the current projection. Only calls
   * whose card exists and whose chain head is stable are present; an appended
   * row naming an absent id falls back to the full builder.
   */
  delegateTargets: SnapshotMap<Location>;
  /** Each announced call id mapped to the latest call of its resume chain. */
  latestByCall: SnapshotMap<string>;
  /** Settled-acceptance facts per announced call id, for append gating. */
  callFacts: SnapshotMap<CallFacts | undefined>;
};

const NO_COMPACTIONS: readonly ContextCompactionMark[] = [];
const shapes = new WeakMap<UiMessage, MessageShape>();
const owners = new WeakMap<object, ProjectionState>();
const snapshots = new WeakMap<UiMessage[], WeakMap<readonly ContextCompactionMark[], TranscriptProjection>>();

function shape(message: UiMessage): MessageShape {
  const cached = shapes.get(message);
  if (cached) return cached;
  const content = messageContentFacts(message).hasContent;
  const thinking = Boolean(messageThinking(message));
  const value = {
    content,
    thinking,
    visible: !(message.role === "system" && message.modelSystem) &&
      (message.role !== "assistant" || content || thinking || Boolean(message.hostedSearch || message.error)),
    answer: message.parentToolCallId
      ? content || Boolean(message.error)
      : content || !thinking || Boolean(message.error),
  };
  shapes.set(message, value);
  return value;
}

function samePosition(previous: UiMessage, next: UiMessage): boolean {
  const before = positionOf(previous);
  const after = positionOf(next);
  if (!before || !after) return before === after;
  return before.anchor === after.anchor && before.local === after.local;
}

function canReplace(previous: UiMessage, next: UiMessage): boolean {
  if (
    previous.id !== next.id || previous.role !== next.role ||
    previous.parentToolCallId !== next.parentToolCallId ||
    previous.agentName !== next.agentName || previous.createdAt !== next.createdAt ||
    previous.toolCallId !== next.toolCallId || previous.toolName !== next.toolName ||
    previous.hostedSearch !== next.hostedSearch || Boolean(previous.modelSystem) !== Boolean(next.modelSystem)
  ) return false;
  // Delegation-start rows seed chain identity through args/result, status,
  // and the content fallback inside delegationIdForMessage. A replacement
  // may reuse the previous projection only when every fact those rules read
  // is unchanged — the shared chain-facts predicate (identity, status,
  // resume, both delegation-id extractions), the user-origin marker that
  // hides the row, and the coordinates compaction placement reads. Any
  // change to those facts can flip the authoritative accepted verdict (a
  // running resume settling to error rejects its edge), so it falls back to
  // the full builder. Progress text, usage and result counters that keep
  // them are metadata: the row keeps its one activity slot and its card.
  if (isDelegationStartTool(previous.toolName) && (
    !sameChainFacts(previous, next) ||
    isUserOriginTaskMarker({ toolArgs: previous.toolArgs }) !==
      isUserOriginTaskMarker({ toolArgs: next.toolArgs }) ||
    effectiveTranscriptCoord(previous) !== effectiveTranscriptCoord(next) ||
    !samePosition(previous, next) ||
    !sameChildRunFacts(previous, next)
  )) return false;
  // Tool rows always occupy one activity slot, including their first output.
  // Parent user/system rows likewise do not split when their text changes.
  if (previous.role === "tool" || (!previous.parentToolCallId &&
    (previous.role === "user" || previous.role === "system"))) return true;
  const before = shape(previous);
  const after = shape(next);
  return before.visible === after.visible && before.thinking === after.thinking &&
    before.content === after.content && before.answer === after.answer;
}

function indexProjection(projection: TranscriptProjection) {
  // Cold build only: fill an unpublished native draft, then publish one
  // immutable root. Hot updates keep using persistent `set` path copies.
  const draftLocations = new Map<string, Location[]>();
  const add = (message: UiMessage, location: Location) => {
    const existing = draftLocations.get(message.id);
    if (existing) existing.push(location);
    else draftLocations.set(message.id, [location]);
  };
  projection.entries.toArray().forEach((entry, entryIndex) => {
    if (entry.kind === "message") add(entry.message, { entry: entryIndex });
    if (entry.kind !== "assistant-turn") return;
    entry.parts.forEach((part, partIndex) => {
      if (part.kind === "message") {
        add(part.message, { entry: entryIndex, part: partIndex });
        return;
      }
      part.items.forEach((item, itemIndex) => {
        const location = { entry: entryIndex, part: partIndex, item: itemIndex };
        add(item.message, location);
        if (item.kind === "tool") item.delegate?.items.forEach((child, delegateItem) => {
          add(child.message, { ...location, delegateItem });
        });
      });
    });
  });
  const draftVisible = new Map<string, number>();
  projection.visible.toArray().forEach((message, index) => {
    if (!draftVisible.has(message.id)) draftVisible.set(message.id, index);
  });
  return {
    locations: snapshotMapOf(draftLocations),
    visiblePositions: snapshotMapOf(draftVisible),
  };
}

/**
 * The card each announced call id's delegate rows attach to, and each call's
 * chain head, read from one full projection. A target exists only where the
 * projection already carries the call's card; heads come from the shared
 * `chainLatestCalls` (the same `delegationChainMaps` walk the full builder
 * uses), never a second extraction. Both are rebuilt only on the full path
 * and extended only by appends that provably keep them valid, so a delegate
 * append never re-walks the history to rediscover them. Repeated call ids
 * overwrite, exactly as the plain Map did — latest card/chain head wins.
 */
function delegateIndexOf(
  messages: readonly UiMessage[],
  projection: TranscriptProjection,
): { delegateTargets: SnapshotMap<Location>; latestByCall: SnapshotMap<string> } {
  const draftTargets = new Map<string, Location>();
  projection.entries.toArray().forEach((entry, entryIndex) => {
    if (entry.kind !== "assistant-turn") return;
    entry.parts.forEach((part, partIndex) => {
      if (part.kind !== "activity") return;
      part.items.forEach((item, itemIndex) => {
        if (item.kind !== "tool" || !item.message.toolCallId) return;
        draftTargets.set(item.message.toolCallId, { entry: entryIndex, part: partIndex, item: itemIndex });
      });
    });
  });
  const latestCall = chainLatestCalls(messages);
  const draftLatest = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "tool" && message.toolCallId) {
      draftLatest.set(message.toolCallId, latestCall(message.toolCallId));
    }
  }
  return {
    delegateTargets: snapshotMapOf(draftTargets),
    latestByCall: snapshotMapOf(draftLatest),
  };
}

function parentCallIdsOf(messages: readonly UiMessage[]): SnapshotMap<true> {
  const draft = new Map<string, true>();
  for (const message of messages) {
    if (message.parentToolCallId) draft.set(message.parentToolCallId, true);
  }
  return snapshotMapOf(draft);
}

function hasDefinedCoordOf(messages: readonly UiMessage[]): boolean {
  return messages.some((message) => isTranscriptRow(message) && effectiveTranscriptCoord(message) !== undefined);
}

/**
 * Path-copy the changed turn/part/item slots over the previous snapshot
 * sequences; cold entries are never copied. Previously published snapshots
 * stay immutable because sequences and turn objects are replaced, not
 * mutated (draft turn clones below are unpublished until referenced by the
 * returned sequence).
 */
function replaceMessages(state: ProjectionState, changes: UiMessage[]): TranscriptProjection {
  const previous = state.projection;
  let entries = previous.entries;
  let visible = previous.visible;
  let historyChanged = false;
  const turns = new Map<number, AssistantTurnEntry>();
  const parts = new Map<AssistantTurnPart, AssistantTurnPart>();
  const items = new Map<AssistantActivityItem, AssistantActivityItem>();
  for (const message of changes) {
    const visibleIndex = state.visiblePositions.get(message.id);
    if (visibleIndex !== undefined) visible = visible.set(visibleIndex, message);
    for (const location of state.locations.get(message.id) ?? []) {
      const original = previous.entries.at(location.entry);
      if (!original) continue;
      historyChanged ||= location.entry < entries.length - 1;
      if (original.kind === "message") {
        entries = entries.set(location.entry, { ...original, message });
        continue;
      }
      if (original.kind !== "assistant-turn" || location.part === undefined) continue;
      let turn = turns.get(location.entry);
      if (!turn) {
        turn = { ...original, parts: original.parts.slice() };
        turns.set(location.entry, turn);
        entries = entries.set(location.entry, turn);
      }
      const originalPart = original.parts[location.part];
      if (originalPart.kind === "message") {
        turn.parts[location.part] = { ...originalPart, message };
        continue;
      }
      if (location.item === undefined) continue;
      let part = parts.get(originalPart);
      if (!part) {
        part = { ...originalPart, items: originalPart.items.slice() };
        parts.set(originalPart, part);
        turn.parts[location.part] = part;
      }
      if (part.kind !== "activity") continue;
      const originalItem = originalPart.items[location.item];
      let item = items.get(originalItem);
      if (!item) {
        item = originalItem.kind === "tool" && originalItem.delegate
          ? { ...originalItem, delegate: { ...originalItem.delegate, items: originalItem.delegate.items.slice() } }
          : { ...originalItem };
        items.set(originalItem, item);
        part.items[location.item] = item;
      }
      if (location.delegateItem !== undefined) {
        if (item.kind === "tool" && item.delegate) {
          item.delegate.items[location.delegateItem] = {
            ...item.delegate.items[location.delegateItem], message,
          };
        }
      } else {
        item.message = message;
      }
    }
  }
  const unchanged = !turns.size && entries === previous.entries;
  return {
    entries: unchanged ? previous.entries : entries,
    visible,
    history: historyChanged ? entries.range(0, entries.length - 1) : previous.history,
  };
}

type TransitionResult = {
  projection: TranscriptProjection;
  locations: SnapshotMap<readonly Location[]>;
  visiblePositions: SnapshotMap<number>;
  parentCallIds: SnapshotMap<true>;
  hasDefinedCoord: boolean;
  delegateTargets: SnapshotMap<Location>;
  latestByCall: SnapshotMap<string>;
  callFacts: SnapshotMap<CallFacts | undefined>;
};

/**
 * Apply everything one source snapshot changed over the previous projection
 * in a single coherent pass: safe in-place replacements in the retained
 * prefix, then the appended tail, grouped over the replaced base. The UI
 * coalesces a frame's edits before anyone reads a projection (a tool row
 * settling and its delegate's next row landing in the same publication),
 * so a transition with both halves must not fall back to a full rebuild
 * just because neither half fits a single-purpose shape.
 *
 * Prefix provenance comes from snapshot blocks, not a row scan: blocks are
 * frozen slices retained by the registration helpers only when every row in
 * them is unchanged (see session-transcript-updates), so an identical block
 * at the same index proves those rows identical, and only blocks that
 * differ are compared row by row. A changed row must pass `canReplace`;
 * anything else — a prefix insertion or rewrite shifting rows, an unsafe
 * shape change, a shrinking or duplicate-id source — returns undefined and
 * the caller rebuilds. That keeps an arbitrary array that merely has a
 * longer length from being trusted: its blocks are fresh, every prefix row
 * is compared, and a shifted row fails the identity checks.
 */
function mixedTransition(
  state: ProjectionState,
  source: ProjectionState["source"],
): TransitionResult | undefined {
  if (!source.unique || !state.source.unique) return undefined;
  const previousLength = state.messages.length;
  if (source.positions.size < previousLength) return undefined;
  const changes: UiMessage[] = [];
  for (let blockIndex = 0; blockIndex < state.source.blocks.length; blockIndex++) {
    const block = source.blocks[blockIndex];
    const previousBlock = state.source.blocks[blockIndex];
    if (!block) return undefined;
    if (block === previousBlock) continue;
    // Bound by the previous block: the new block may also carry appended
    // tail rows, which are not replacements.
    for (let offset = 0; offset < previousBlock.length; offset++) {
      const next = block[offset];
      const previous = previousBlock[offset];
      if (previous === next) continue;
      if (!next || !canReplace(previous, next)) return undefined;
      changes.push(next);
    }
  }
  let effectiveState = state;
  let callFacts = state.callFacts;
  if (changes.length) {
    // A replaced announcement row publishes its new object in the projection,
    // so the append gate's call facts must point at that object too.
    // canReplace kept every chain fact, so settled verdicts carry over; only
    // the row reference moves. The map is copied only when an announced
    // call changed.
    for (const message of changes) {
      if (message.role !== "tool" || !message.toolCallId || !callFacts.has(message.toolCallId)) continue;
      callFacts = callFacts.set(message.toolCallId, { row: message, settled: isSettledSubagentCall(message) });
    }
    effectiveState = {
      ...state,
      projection: replaceMessages(state, changes),
      callFacts,
    };
  }
  if (source.positions.size === previousLength) {
    return {
      projection: effectiveState.projection,
      locations: effectiveState.locations,
      visiblePositions: effectiveState.visiblePositions,
      parentCallIds: effectiveState.parentCallIds,
      hasDefinedCoord: effectiveState.hasDefinedCoord,
      delegateTargets: effectiveState.delegateTargets,
      latestByCall: effectiveState.latestByCall,
      callFacts: effectiveState.callFacts,
    };
  }
  const appended: UiMessage[] = [];
  const firstBlock = Math.floor(previousLength / SESSION_MESSAGE_BLOCK_SIZE);
  for (let blockIndex = firstBlock; blockIndex < source.blocks.length; blockIndex++) {
    const block = source.blocks[blockIndex];
    const from = blockIndex === firstBlock ? previousLength - blockIndex * SESSION_MESSAGE_BLOCK_SIZE : 0;
    for (let offset = from; offset < block.length; offset++) appended.push(block[offset]);
  }
  return appendTail(effectiveState, appended);
}

function callFactsOf(messages: readonly UiMessage[]): SnapshotMap<CallFacts | undefined> {
  const draft = new Map<string, CallFacts | undefined>();
  for (const message of messages) {
    if (message.role === "tool" && message.toolCallId) {
      draft.set(message.toolCallId, {
        row: message,
        settled: isSettledSubagentCall(message),
      });
    }
  }
  return snapshotMapOf(draft);
}

/** Whether appending `row` can change any chain edge or acceptance verdict. */
function canChangeChain(
  row: UiMessage,
  facts: SnapshotMap<CallFacts | undefined>,
  appendedCallIds: ReadonlySet<string>,
): boolean {
  if (row.role !== "tool" || !isDelegationStartTool(row.toolName)) return false;
  const args = row.toolArgs;
  const resume =
    args && typeof args === "object" && !Array.isArray(args)
      ? (args as { resume?: unknown }).resume
      : undefined;
  // A Task row naming a resume target may create or redirect a chain edge.
  if (typeof resume === "string" && resume.trim()) return true;
  // A settled call's own identity is fixed: its handle, status and child
  // evidence cannot flip its acceptance, and it carries no resume edge.
  if (row.toolCallId && facts.has(row.toolCallId)) return false;
  // A brand-new pending call seeds its own head only; it cannot retarget an
  // existing chain. Its first child row, however, is first evidence (handled
  // at the child row), so the call row itself stays chain-inert here.
  if (row.toolCallId && !appendedCallIds.has(row.toolCallId)) return false;
  return true;
}

/** Whether a user-origin Task marker (hidden ledger row) may append in place. */
function isAppendableUserContinueMarker(row: UiMessage): boolean {
  return row.role === "tool" && isDelegationStartTool(row.toolName) &&
    isUserOriginTaskMarker({ toolArgs: row.toolArgs });
}

/**
 * Group an in-order tail append over the previous projection instead of rebuilding
 * entries for the whole history. The caller has already established the prefix
 * provenance (see mixedTransition: retained blocks prove the prefix rows, and
 * any replacements were applied to `state.projection` first, so delegate
 * targets and call facts here read the replaced base). Every appended row must
 * be one the full builder would group without consulting delegate runs or
 * compaction anchors beyond the gates below; anything else returns undefined
 * and the caller falls back to the full builder. Grouping itself is the
 * builder's own append step, seeded with a clone of the turn the previous rows
 * left open, so published snapshots and unaffected turns keep their identity.
 * Only the appended tail is materialized as a draft array; cold entries enter
 * the result through O(log n) sequence append/set, and every index advances by
 * O(log n) persistent map updates — no full clones.
 */
function appendTail(
  state: ProjectionState,
  appended: UiMessage[],
): TransitionResult | undefined {
  if (appended.length === 0) return undefined;
  // Delegate rows of an announced call (or a batch carrying both) can attach to a
  // historical or same-batch call card. An orphan child whose call has not been
  // announced attaches to nothing yet and is handled below without regrouping.
  const appendedCallIds = new Set<string>();
  for (const row of appended) {
    if (row.role === "tool" && row.toolCallId) appendedCallIds.add(row.toolCallId);
  }
  const visibleAppended = appended.filter(isTranscriptRow);
  // A coord-placed mark keeps its placement only when no appended visible row
  // could become its predecessor: its coordinate must sit strictly behind every
  // defined coord among the appended rows. With no defined historical coord the
  // placement rules themselves switch when the first defined coord arrives.
  const coordMarks = state.compactions
    .map((mark) => compactionPlacement(mark).coord)
    .filter((coord): coord is number => coord !== undefined);
  if (coordMarks.length > 0) {
    if (!state.hasDefinedCoord) return undefined;
    const minThroughCoord = Math.min(...coordMarks);
    for (const row of visibleAppended) {
      const coord = effectiveTranscriptCoord(row);
      if (coord !== undefined && coord <= minThroughCoord) return undefined;
    }
  }
  // Tuple-placed marks get the same guard on the causal tuple: an appended
  // row at or before the earliest placement position could become the
  // mark's predecessor, so the incremental placement no longer holds.
  for (const mark of state.compactions) {
    const through = compactionPlacement(mark).position;
    if (
      !through ||
      !Number.isSafeInteger(through.anchor) ||
      through.anchor <= 0 ||
      !Number.isSafeInteger(through.local) ||
      through.local < 0
    ) {
      continue;
    }
    for (const row of visibleAppended) {
      const position = positionOf(row);
      if (position === undefined) continue;
      if (
        position.anchor < through.anchor ||
        (position.anchor === through.anchor && position.local <= through.local)
      ) {
        return undefined;
      }
    }
  }
  // Facts about announced calls are read from the state the full builder
  // published; appended rows are judged against them without re-walking the
  // history. A delegate row may extend a run in place only when its target
  // card exists, the whole chain head is settled, and no appended row can
  // change a chain edge. Anything else — a first child row that would accept
  // a pending call, a resume edge, an unannounced parent, a same-batch call
  // — takes the full builder, which re-derives the chain from scratch.
  const callFacts = state.callFacts;
  const delegateAppended: UiMessage[] = [];
  for (const row of appended) {
    if (state.compactions.some((mark) => compactionPlacement(mark).anchorId === row.id)) return undefined;
    if (row.parentToolCallId) {
      const parent = row.parentToolCallId;
      // A nested facts-carrying `Task` also seeds its OWN run (chain-mapped
      // in the full collector via `applyChildRunFacts`), which this tail
      // cannot reach: the extension below only extends the outer run the
      // row hangs from, and that run must never take the nested facts. Cold
      // and structural, so it takes the explicit safe rebuild; its
      // children's ordinary deltas then register without one (below).
      if (isChildRunFactsMessage(row) && isDelegationStartTool(row.toolName)) {
        return undefined;
      }
      // Orphan delegate row: its call has not been announced, so the full
      // builder attaches it to nothing yet. It changes no grouping now; the
      // call's later arrival (or a same-batch call below) re-runs the builder.
      if (!state.latestByCall.has(parent) && !appendedCallIds.has(parent)) {
        continue;
      }
      const head = state.latestByCall.get(parent);
      const facts = callFacts.get(parent);
      const headFacts = head ? callFacts.get(head) : undefined;
      if (!head || !state.delegateTargets.has(head)) {
        // The parent call is announced but its run has no visible card here
        // — a nested delegation whose rows never surface in the main
        // projection. The full builder attaches them to that unseen run, so
        // they change no entry now: register-only (the tail state below
        // records the call) instead of rebuilding per delta. An unsettled
        // parent still rebuilds, since its first rows may accept it.
        if (facts?.settled) continue;
        return undefined;
      }
      if (!facts?.settled || !headFacts?.settled) {
        return undefined;
      }
      delegateAppended.push(row);
      continue;
    }
    if (row.role === "tool") {
      if (isAppendableUserContinueMarker(row)) continue;
      if (canChangeChain(row, callFacts, appendedCallIds)) return undefined;
      if (isDelegationStartTool(row.toolName)) return undefined;
      if (row.toolCallId && state.parentCallIds.has(row.toolCallId)) return undefined;
      if (row.toolCallId && appendedCallIds.has(row.toolCallId) && delegateAppended.some((d) => d.parentToolCallId === row.toolCallId)) {
        return undefined;
      }
    }
  }
  // A batch that both announces a call and carries its delegate rows, or that
  // announces a resume call, changes grouping the tail cannot prove.
  for (const row of appended) {
    if (row.parentToolCallId && appendedCallIds.has(row.parentToolCallId)) return undefined;
    if (canChangeChain(row, callFacts, appendedCallIds)) return undefined;
  }

  const previous = state.projection;
  if (visibleAppended.length === 0 && delegateAppended.length === 0) {
    for (const row of appended) shape(row);
    let parentCallIds = state.parentCallIds;
    for (const row of appended) {
      if (row.parentToolCallId) parentCallIds = parentCallIds.set(row.parentToolCallId, true);
    }
    let nextFacts = callFacts;
    for (const row of appended) {
      if (row.role === "tool" && row.toolCallId) {
        nextFacts = nextFacts.set(row.toolCallId, { row, settled: isSettledSubagentCall(row) });
      }
    }
    return {
      projection: previous,
      locations: state.locations,
      visiblePositions: state.visiblePositions,
      parentCallIds,
      hasDefinedCoord: state.hasDefinedCoord,
      delegateTargets: state.delegateTargets,
      latestByCall: state.latestByCall,
      callFacts: nextFacts,
    };
  }

  const previousEntryCount = previous.entries.length;
  const lastEntry = previous.entries.at(-1);
  let seededTurn: AssistantTurnEntry | undefined;
  let seededPartCount = 0;
  let seededTurnCloned = false;
  if (visibleAppended.length > 0 && lastEntry?.kind === "assistant-turn") {
    seededTurn = lastEntry;
    // A user/system row only closes the seeded turn, so it keeps its identity;
    // any other visible row groups into it, which mutates parts/items and needs
    // the clone so the published snapshot stays immutable.
    const firstAppended = visibleAppended[0];
    if (firstAppended.role !== "user" && firstAppended.role !== "system") {
      seededTurn = { ...lastEntry, parts: lastEntry.parts.slice() };
      const lastPart = seededTurn.parts[seededTurn.parts.length - 1];
      if (lastPart?.kind === "activity") {
        seededTurn.parts[seededTurn.parts.length - 1] = {
          ...lastPart,
          items: lastPart.items.slice(),
        };
      }
      seededPartCount = lastEntry.parts.length;
      seededTurnCloned = true;
    }
  }
  // The appender groups only the appended tail into a draft array; the
  // seeded (already-published) turn participates by reference/clone, exactly
  // as when it was seeded into a full entries copy.
  const draftTail: TranscriptEntry[] = [];
  if (visibleAppended.length > 0) {
    const appender = createTranscriptAppender({ entries: draftTail, turn: seededTurn });
    for (const row of visibleAppended) appender.appendMessage(row);
  }
  for (const row of appended) shape(row);

  let entries = previous.entries;
  if (seededTurnCloned && seededTurn) {
    entries = entries.set(previousEntryCount - 1, seededTurn);
  }
  for (const entry of draftTail) entries = entries.append(entry);

  // Extend delegate runs in place. Each appended delegate row contributes
  // exactly the items the full collector would add, appended to the run its
  // settled chain head already carries. Only the path to that run is cloned,
  // so the published snapshot and every other entry keep their identity.
  const delegateLocations: { id: string; location: Location }[] = [];
  if (delegateAppended.length > 0) {
    const clonedTurns = new Map<number, AssistantTurnEntry>();
    const clonedParts = new Map<AssistantTurnPart, { kind: "activity"; items: AssistantActivityItem[]; endedAt?: string }>();
    const clonedItems = new Map<AssistantActivityItem, Extract<AssistantActivityItem, { kind: "tool" }>>();
    const clonedRuns = new Map<string, SubagentRun>();
    const publishedEntryAt = (index: number): AssistantTurnEntry | undefined => {
      const entry = previous.entries.at(index);
      return entry?.kind === "assistant-turn" ? entry : undefined;
    };
    let nextEntries = entries;
    for (const row of delegateAppended) {
      const head = state.latestByCall.get(row.parentToolCallId!)!;
      const target = state.delegateTargets.get(head)!;
      const currentEntry = nextEntries.at(target.entry);
      if (!currentEntry || currentEntry.kind !== "assistant-turn" || target.part === undefined || target.item === undefined) {
        return undefined;
      }
      let turn = clonedTurns.get(target.entry);
      if (!turn) {
        turn = currentEntry === previous.entries.at(target.entry)
          ? { ...currentEntry, parts: currentEntry.parts.slice() }
          : currentEntry;
        clonedTurns.set(target.entry, turn);
        nextEntries = nextEntries.set(target.entry, turn);
      }
      const sourcePart = turn.parts[target.part];
      if (!sourcePart || sourcePart.kind !== "activity") return undefined;
      let part = clonedParts.get(sourcePart);
      if (!part) {
        const publishedPart = publishedEntryAt(target.entry)?.parts[target.part];
        part = publishedPart === sourcePart
          ? { ...sourcePart, items: sourcePart.items.slice() }
          : sourcePart;
        if (part !== sourcePart) turn.parts[target.part] = part;
        clonedParts.set(sourcePart, part);
      }
      const sourceItem = part.items[target.item];
      if (!sourceItem || sourceItem.kind !== "tool") return undefined;
      let item = clonedItems.get(sourceItem);
      if (!item) {
        const publishedPart = publishedEntryAt(target.entry)?.parts[target.part];
        const publishedItem = publishedPart?.kind === "activity" ? publishedPart.items[target.item] : undefined;
        if (publishedItem === sourceItem || !sourceItem.delegate) {
          const delegate: SubagentRun = sourceItem.delegate
            ? { ...sourceItem.delegate, items: sourceItem.delegate.items.slice() }
            : { items: [] };
          item = { ...sourceItem, delegate };
        } else {
          item = { ...sourceItem, delegate: { ...sourceItem.delegate, items: sourceItem.delegate.items.slice() } };
        }
        part.items[target.item] = item;
        clonedItems.set(sourceItem, item);
      }
      let run = clonedRuns.get(head);
      if (!run) {
        run = item.delegate ?? { items: [] };
        if (!item.delegate) {
          item = { ...item, delegate: run };
          part.items[target.item] = item;
          clonedItems.set(sourceItem, item);
        }
        clonedRuns.set(head, run);
      }
      // Only the child-row contribution lands here (items, agent name, run
      // presence — the collector's child path). A nested row's own facts
      // belong to its own run, never this outer one; the gate above rebuilds
      // those rows instead of seeding them here.
      const runItems = delegateRunItems(row);
      for (const runItem of runItems) {
        delegateLocations.push({
          id: row.id,
          location: { entry: target.entry, part: target.part, item: target.item, delegateItem: run.items.length },
        });
        run.items.push(runItem);
      }
      if (row.agentName && !run.agentName) run.agentName = row.agentName;
      if (!run.hasChildRows && delegateRowHasRunFacts(row)) run.hasChildRows = true;
    }
    entries = nextEntries;
  }

  // Stamp activity ends only where grouping may have changed part pairs: the seeded
  // turn's previously-last part onward (earlier pairs were stamped when that turn
  // was built), and every turn this append created.
  const affectedFrom = seededTurnCloned ? previousEntryCount - 1 : previousEntryCount;
  for (let index = affectedFrom; index < entries.length; index++) {
    const entry = entries.at(index);
    if (!entry || entry.kind !== "assistant-turn") continue;
    if (entry === seededTurn) {
      stampTranscriptActivityEnds([
        { ...entry, parts: entry.parts.slice(Math.max(0, seededPartCount - 1)) },
      ]);
    } else {
      stampTranscriptActivityEnds([entry]);
    }
  }

  let locations = state.locations;
  const affectedIds = new Set<string>();
  for (let index = affectedFrom; index < entries.length; index++) {
    const entry = entries.at(index);
    if (!entry) continue;
    if (entry.kind === "message") {
      affectedIds.add(entry.message.id);
    } else if (entry.kind === "assistant-turn") {
      for (const part of entry.parts) {
        if (part.kind === "message") {
          affectedIds.add(part.message.id);
        } else {
          for (const item of part.items) {
            affectedIds.add(item.message.id);
            if (item.kind === "tool") {
              for (const child of item.delegate?.items ?? []) affectedIds.add(child.message.id);
            }
          }
        }
      }
    }
  }
  // Locations inside the seeded turn may have moved (trailing thinking splits into
  // its own part), so re-derive them from the new entries; ids are unique across
  // the messages, so no affected id also lives in an earlier entry.
  for (const id of affectedIds) locations = locations.delete(id);
  const addLocation = (id: string, location: Location) => {
    const existing = locations.get(id);
    locations = locations.set(id, existing ? [...existing, location] : [location]);
  };
  for (let index = affectedFrom; index < entries.length; index++) {
    const entry = entries.at(index);
    if (!entry) continue;
    if (entry.kind === "message") {
      addLocation(entry.message.id, { entry: index });
      continue;
    }
    if (entry.kind !== "assistant-turn") continue;
    entry.parts.forEach((part, partIndex) => {
      if (part.kind === "message") {
        addLocation(part.message.id, { entry: index, part: partIndex });
        return;
      }
      part.items.forEach((item, itemIndex) => {
        addLocation(item.message.id, { entry: index, part: partIndex, item: itemIndex });
        if (item.kind === "tool") item.delegate?.items.forEach((child, delegateItem) => {
          addLocation(child.message.id, { entry: index, part: partIndex, item: itemIndex, delegateItem });
        });
      });
    });
  }

  for (const { id, location } of delegateLocations) {
    const existing = locations.get(id);
    locations = locations.set(id, existing ? [...existing, location] : [location]);
  }

  let visiblePositions = state.visiblePositions;
  let visibleIndex = previous.visible.length;
  for (const row of visibleAppended) {
    visiblePositions = visiblePositions.set(row.id, visibleIndex);
    visibleIndex += 1;
  }

  let parentCallIds = state.parentCallIds;
  for (const row of appended) {
    if (row.parentToolCallId) parentCallIds = parentCallIds.set(row.parentToolCallId, true);
  }
  let latestByCall = state.latestByCall;
  for (const row of appended) {
    if (row.role === "tool" && row.toolCallId && !row.parentToolCallId) {
      latestByCall = latestByCall.set(row.toolCallId, row.toolCallId);
    }
  }
  // New visible Task-tool items group through the appender without a run;
  // register their cards so later delegate appends can attach in place. A
  // Task row appended here carries no resume edge (the gate rejected those),
  // so it seeds its own head.
  let delegateTargets = state.delegateTargets;
  if (visibleAppended.length > 0) {
    const from = seededTurnCloned ? previousEntryCount - 1 : previousEntryCount;
    for (let index = from; index < entries.length; index++) {
      const entry = entries.at(index);
      if (!entry || entry.kind !== "assistant-turn") continue;
      entry.parts.forEach((part, partIndex) => {
        if (part.kind !== "activity") return;
        part.items.forEach((item, itemIndex) => {
          if (item.kind === "tool" && item.message.toolCallId &&
            visibleAppended.some((row) => row === item.message)) {
            delegateTargets = delegateTargets.set(item.message.toolCallId, { entry: index, part: partIndex, item: itemIndex });
          }
        });
      });
    }
  }
  let hasDefinedCoord = state.hasDefinedCoord;
  if (!hasDefinedCoord) {
    for (const row of visibleAppended) {
      if (effectiveTranscriptCoord(row) !== undefined) { hasDefinedCoord = true; break; }
    }
  }
  const changedEntry = delegateAppended.length > 0
    ? Math.min(...delegateAppended.map((row) => state.delegateTargets.get(state.latestByCall.get(row.parentToolCallId!)!)!.entry))
    : Number.POSITIVE_INFINITY;
  const history = entries.length === previousEntryCount && changedEntry >= entries.length - 1
    ? previous.history
    : entries.range(0, entries.length - 1);

  let nextFacts = callFacts;
  for (const row of appended) {
    if (row.role === "tool" && row.toolCallId) {
      nextFacts = nextFacts.set(row.toolCallId, { row, settled: isSettledSubagentCall(row) });
    }
  }
  let visible = previous.visible;
  for (const row of visibleAppended) visible = visible.append(row);
  return {
    projection: {
      entries,
      visible,
      history,
    },
    locations,
    visiblePositions,
    parentCallIds,
    hasDefinedCoord,
    delegateTargets,
    latestByCall,
    callFacts: nextFacts,
  };
}

/**
 * The exact source snapshot owns reuse. Comparing immutable blocks also handles
 * skipped/deferred React renders without retaining a chain of prior updates.
 * Structural changes use the full builder; ordinary deltas never revisit old
 * content or grouping. Entries/visible/history are persistent snapshot
 * sequences and every index is a persistent snapshot map, so an ordinary
 * replacement or tail append path-copies only O(log n) nodes of each.
 */
/**
 * The projection already built for this exact array + compactions slice,
 * if any. Never builds, registers, or transitions: diagnostics that only
 * count what render already paid for use this instead of
 * `getTranscriptProjection` (which would build on a miss).
 */
export function peekTranscriptProjection(
  messages: UiMessage[],
  compactions: readonly ContextCompactionMark[] = NO_COMPACTIONS,
): TranscriptProjection | undefined {
  return snapshots.get(messages)?.get(compactions);
}
export function getTranscriptProjection(
  messages: UiMessage[],
  compactions: readonly ContextCompactionMark[] = NO_COMPACTIONS,
): TranscriptProjection {
  const cached = snapshots.get(messages)?.get(compactions);
  if (cached) return cached;
  const source = getSessionMessageSnapshot(messages);
  const previous = owners.get(source.owner);
  const matching = previous?.compactions === compactions;
  const transitioned = matching ? mixedTransition(previous, source) : undefined;
  let projection = transitioned?.projection;
  let locations = transitioned?.locations ?? previous?.locations;
  let visiblePositions = transitioned?.visiblePositions ?? previous?.visiblePositions;
  let parentCallIds: SnapshotMap<true> | undefined = transitioned?.parentCallIds ?? previous?.parentCallIds;
  let hasDefinedCoord: boolean | undefined = transitioned?.hasDefinedCoord ?? previous?.hasDefinedCoord;
  let delegateTargets: SnapshotMap<Location> | undefined = transitioned?.delegateTargets ?? previous?.delegateTargets;
  let latestByCall: SnapshotMap<string> | undefined = transitioned?.latestByCall ?? previous?.latestByCall;
  let callFacts: SnapshotMap<CallFacts | undefined> | undefined = transitioned?.callFacts ?? previous?.callFacts;
  if (!projection) {
    const built = buildTranscriptEntries(messages, compactions);
    const reused = reuseTranscriptEntries(
      matching ? previous.projection.entries.toArray() : undefined,
      built.entries,
    );
    const entries = snapshotSequenceOf(reused);
    projection = {
      entries,
      visible: snapshotSequenceOf(built.visible),
      history: entries.range(0, entries.length - 1),
    };
    ({ locations, visiblePositions } = indexProjection(projection));
    parentCallIds = parentCallIdsOf(messages);
    hasDefinedCoord = hasDefinedCoordOf(messages);
    ({ delegateTargets, latestByCall } = delegateIndexOf(messages, projection));
    callFacts = callFactsOf(messages);
    for (const message of messages) shape(message);
  }
  // Old deferred inputs may be queried after newer ones. They can be cached,
  // but must not move the current owner's cursor backwards.
  if (!previous || source.generation >= previous.source.generation) {
    owners.set(source.owner, {
      source, messages, compactions, projection,
      locations: locations!, visiblePositions: visiblePositions!,
      parentCallIds: parentCallIds ?? parentCallIdsOf(messages),
      hasDefinedCoord: hasDefinedCoord ?? hasDefinedCoordOf(messages),
      delegateTargets: delegateTargets ?? delegateIndexOf(messages, projection).delegateTargets,
      latestByCall: latestByCall ?? delegateIndexOf(messages, projection).latestByCall,
      callFacts: callFacts ?? callFactsOf(messages),
    });
  }
  let byCompactions = snapshots.get(messages);
  if (!byCompactions) {
    byCompactions = new WeakMap();
    snapshots.set(messages, byCompactions);
  }
  byCompactions.set(compactions, projection);
  return projection;
}
