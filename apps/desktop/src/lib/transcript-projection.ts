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
import {
  getSessionMessageSnapshot,
  SESSION_MESSAGE_BLOCK_SIZE,
} from "./session-transcript-updates";
import { isDelegationStartTool } from "./tool-display";
import { positionOf } from "@pi-desktop/shared";
import { messageContentFacts } from "./transcript-summary";

export type TranscriptProjection = {
  entries: TranscriptEntry[];
  visible: UiMessage[];
  history: TranscriptEntry[];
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
  locations: Map<string, Location[]>;
  visiblePositions: Map<string, number>;
  /** Tool call ids historical delegate rows hang from; an appended tool row with one of these ids may carry delegate runs and must rebuild. */
  parentCallIds: ReadonlySet<string>;
  /** Tool call ids of historical tool rows; a delegate row naming one attaches to its card on arrival. */
  announcedCallIds: ReadonlySet<string>;
  /** Whether any visible row carries a coordinate; coord-placed marks switch placement rules when the first one arrives. */
  hasDefinedCoord: boolean;
  /**
   * Where a delegate row naming this call id attaches: the entry/part/item of
   * the tool card that carries its run in the current projection. Only calls
   * whose card exists and whose chain head is stable are present; an appended
   * row naming an absent id falls back to the full builder.
   */
  delegateTargets: ReadonlyMap<string, Location>;
  /** Each announced call id mapped to the latest call of its resume chain. */
  latestByCall: ReadonlyMap<string, string>;
  /** Settled-acceptance facts per announced call id, for append gating. */
  callFacts: ReadonlyMap<string, CallFacts | undefined>;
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

function canReplace(previous: UiMessage, next: UiMessage): boolean {
  if (
    previous.id !== next.id || previous.role !== next.role ||
    previous.parentToolCallId !== next.parentToolCallId ||
    previous.agentName !== next.agentName || previous.createdAt !== next.createdAt ||
    previous.toolCallId !== next.toolCallId || previous.toolName !== next.toolName ||
    previous.hostedSearch !== next.hostedSearch || Boolean(previous.modelSystem) !== Boolean(next.modelSystem)
  ) return false;
  // Delegation-start rows seed chain identity through args/result, status,
  // and the content fallback inside delegationIdForMessage. Any change to
  // those facts can flip the authoritative accepted verdict (a running
  // resume settling to error rejects its edge), so never reuse the previous
  // chain state for them — fall back to the full builder.
  if (isDelegationStartTool(previous.toolName) && (
    previous.toolArgs !== next.toolArgs || previous.toolResult !== next.toolResult ||
    previous.toolStatus !== next.toolStatus || previous.content !== next.content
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
  const locations = new Map<string, Location[]>();
  const add = (message: UiMessage, location: Location) => {
    const existing = locations.get(message.id);
    if (existing) existing.push(location);
    else locations.set(message.id, [location]);
  };
  projection.entries.forEach((entry, entryIndex) => {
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
  const visiblePositions = new Map(projection.visible.map((message, index) => [message.id, index]));
  return { locations, visiblePositions };
}

/**
 * The card each announced call id's delegate rows attach to, and each call's
 * chain head, read from one full projection. A target exists only where the
 * projection already carries the call's card; heads come from the shared
 * `chainLatestCalls` (the same `delegationChainMaps` walk the full builder
 * uses), never a second extraction. Both are rebuilt only on the full path
 * and extended only by appends that provably keep them valid, so a delegate
 * append never re-walks the history to rediscover them.
 */
function delegateIndexOf(
  messages: readonly UiMessage[],
  projection: TranscriptProjection,
): { delegateTargets: Map<string, Location>; latestByCall: Map<string, string> } {
  const delegateTargets = new Map<string, Location>();
  projection.entries.forEach((entry, entryIndex) => {
    if (entry.kind !== "assistant-turn") return;
    entry.parts.forEach((part, partIndex) => {
      if (part.kind !== "activity") return;
      part.items.forEach((item, itemIndex) => {
        if (item.kind !== "tool" || !item.message.toolCallId) return;
        delegateTargets.set(item.message.toolCallId, { entry: entryIndex, part: partIndex, item: itemIndex });
      });
    });
  });
  const latestCall = chainLatestCalls(messages);
  const latestByCall = new Map<string, string>();
  for (const message of messages) {
    if (message.role === "tool" && message.toolCallId) {
      latestByCall.set(message.toolCallId, latestCall(message.toolCallId));
    }
  }
  return { delegateTargets, latestByCall };
}

function parentCallIdsOf(messages: readonly UiMessage[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.parentToolCallId) ids.add(message.parentToolCallId);
  }
  return ids;
}

function announcedCallIdsOf(messages: readonly UiMessage[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const message of messages) {
    if (message.role === "tool" && message.toolCallId) ids.add(message.toolCallId);
  }
  return ids;
}

function hasDefinedCoordOf(messages: readonly UiMessage[]): boolean {
  return messages.some((message) => isTranscriptRow(message) && effectiveTranscriptCoord(message) !== undefined);
}

/** Clone only changed paths; previously published render snapshots stay immutable. */
function replaceMessages(state: ProjectionState, changes: UiMessage[]): TranscriptProjection {
  const previous = state.projection;
  const entries = previous.entries.slice();
  let visible = previous.visible;
  let historyChanged = false;
  const turns = new Map<number, AssistantTurnEntry>();
  const parts = new Map<AssistantTurnPart, AssistantTurnPart>();
  const items = new Map<AssistantActivityItem, AssistantActivityItem>();
  for (const message of changes) {
    const visibleIndex = state.visiblePositions.get(message.id);
    if (visibleIndex !== undefined) {
      if (visible === previous.visible) visible = visible.slice();
      visible[visibleIndex] = message;
    }
    for (const location of state.locations.get(message.id) ?? []) {
      const original = previous.entries[location.entry];
      historyChanged ||= location.entry < entries.length - 1;
      if (original.kind === "message") {
        entries[location.entry] = { ...original, message };
        continue;
      }
      if (original.kind !== "assistant-turn" || location.part === undefined) continue;
      let turn = turns.get(location.entry);
      if (!turn) {
        turn = { ...original, parts: original.parts.slice() };
        turns.set(location.entry, turn);
        entries[location.entry] = turn;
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
  const unchanged = !turns.size && entries.every((entry, index) => entry === previous.entries[index]);
  return {
    entries: unchanged ? previous.entries : entries,
    visible,
    history: historyChanged ? entries.slice(0, -1) : previous.history,
  };
}

function incremental(state: ProjectionState, messages: UiMessage[], source: ProjectionState["source"]): TranscriptProjection | undefined {
  if (!source.unique || !state.source.unique || messages.length !== state.messages.length) return undefined;
  const changes: UiMessage[] = [];
  for (let blockIndex = 0; blockIndex < source.blocks.length; blockIndex++) {
    const block = source.blocks[blockIndex];
    if (block === state.source.blocks[blockIndex]) continue;
    for (let offset = 0; offset < block.length; offset++) {
      const next = block[offset];
      const previous = state.messages[blockIndex * SESSION_MESSAGE_BLOCK_SIZE + offset];
      if (previous === next) continue;
      if (!previous || !canReplace(previous, next)) return undefined;
      changes.push(next);
    }
  }
  return changes.length ? replaceMessages(state, changes) : state.projection;
}

function callFactsOf(messages: readonly UiMessage[]): Map<string, CallFacts | undefined> {
  const facts = new Map<string, CallFacts | undefined>();
  for (const message of messages) {
    if (message.role === "tool" && message.toolCallId) {
      facts.set(message.toolCallId, {
        row: message,
        settled: isSettledSubagentCall(message),
      });
    }
  }
  return facts;
}

/** Whether appending `row` can change any chain edge or acceptance verdict. */
function canChangeChain(
  row: UiMessage,
  facts: ReadonlyMap<string, CallFacts | undefined>,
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
 * entries for the whole history. The rows before the append must be the exact same
 * row objects in the same order, and every appended row must be a plain parentless
 * row the full builder would group without consulting delegate runs or compaction
 * anchors; anything else returns undefined and the caller falls back to the full
 * builder. Grouping itself is the builder's own append step, seeded with a clone of
 * the turn the previous rows left open, so published snapshots and unaffected turns
 * keep their identity.
 */
function appendEntries(
  state: ProjectionState,
  messages: UiMessage[],
  source: ProjectionState["source"],
): {
  projection: TranscriptProjection;
  locations: Map<string, Location[]>;
  visiblePositions: Map<string, number>;
  parentCallIds: ReadonlySet<string>;
  announcedCallIds: ReadonlySet<string>;
  hasDefinedCoord: boolean;
  delegateTargets: ReadonlyMap<string, Location>;
  latestByCall: ReadonlyMap<string, string>;
  callFacts: ReadonlyMap<string, CallFacts | undefined>;
} | undefined {
  if (!source.unique || !state.source.unique) return undefined;
  const previousLength = state.messages.length;
  if (messages.length <= previousLength) return undefined;
  for (let index = 0; index < previousLength; index++) {
    if (messages[index] !== state.messages[index]) return undefined;
  }
  const appended = messages.slice(previousLength);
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
      // Orphan delegate row: its call has not been announced, so the full
      // builder attaches it to nothing yet. It changes no grouping now; the
      // call's later arrival (or a same-batch call below) re-runs the builder.
      if (!state.latestByCall.has(parent) && !appendedCallIds.has(parent)) {
        continue;
      }
      const head = state.latestByCall.get(parent);
      const facts = callFacts.get(parent);
      const headFacts = head ? callFacts.get(head) : undefined;
      if (!head || !state.delegateTargets.has(head) || !facts?.settled || !headFacts?.settled) {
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
    const parentCallIds = new Set(state.parentCallIds);
    const announcedCallIds = new Set(state.announcedCallIds);
    for (const row of appended) {
      if (row.parentToolCallId) parentCallIds.add(row.parentToolCallId);
      if (row.role === "tool" && row.toolCallId) announcedCallIds.add(row.toolCallId);
    }
    const nextFacts = new Map(state.callFacts);
    for (const row of appended) {
      if (row.role === "tool" && row.toolCallId) {
        nextFacts.set(row.toolCallId, { row, settled: isSettledSubagentCall(row) });
      }
    }
    return {
      projection: previous,
      locations: state.locations,
      visiblePositions: state.visiblePositions,
      parentCallIds,
      announcedCallIds,
      hasDefinedCoord: state.hasDefinedCoord,
      delegateTargets: state.delegateTargets,
      latestByCall: state.latestByCall,
      callFacts: nextFacts,
    };
  }

  const entries = previous.entries.slice();
  const previousEntryCount = entries.length;
  const lastEntry = entries[entries.length - 1];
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
      entries[entries.length - 1] = seededTurn;
    }
  }
  if (visibleAppended.length > 0) {
    const appender = createTranscriptAppender({ entries, turn: seededTurn });
    for (const row of visibleAppended) appender.appendMessage(row);
  }
  for (const row of appended) shape(row);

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
      const entry = previous.entries[index];
      return entry?.kind === "assistant-turn" ? entry : undefined;
    };
    for (const row of delegateAppended) {
      const head = state.latestByCall.get(row.parentToolCallId!)!;
      const target = state.delegateTargets.get(head)!;
      const currentEntry = entries[target.entry];
      if (!currentEntry || currentEntry.kind !== "assistant-turn" || target.part === undefined || target.item === undefined) {
        return undefined;
      }
      let turn = clonedTurns.get(target.entry);
      if (!turn) {
        turn = currentEntry === previous.entries[target.entry]
          ? { ...currentEntry, parts: currentEntry.parts.slice() }
          : currentEntry;
        clonedTurns.set(target.entry, turn);
        entries[target.entry] = turn;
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
  }

  // Stamp activity ends only where grouping may have changed part pairs: the seeded
  // turn's previously-last part onward (earlier pairs were stamped when that turn
  // was built), and every turn this append created.
  const affectedFrom = seededTurnCloned ? previousEntryCount - 1 : previousEntryCount;
  for (let index = affectedFrom; index < entries.length; index++) {
    const entry = entries[index];
    if (entry.kind !== "assistant-turn") continue;
    if (entry === seededTurn) {
      stampTranscriptActivityEnds([
        { ...entry, parts: entry.parts.slice(Math.max(0, seededPartCount - 1)) },
      ]);
    } else {
      stampTranscriptActivityEnds([entry]);
    }
  }

  const locations = new Map(state.locations);
  const affectedIds = new Set<string>();
  for (let index = affectedFrom; index < entries.length; index++) {
    const entry = entries[index];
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
  for (const id of affectedIds) locations.delete(id);
  const addLocation = (id: string, location: Location) => {
    const existing = locations.get(id);
    if (existing) existing.push(location);
    else locations.set(id, [location]);
  };
  for (let index = affectedFrom; index < entries.length; index++) {
    const entry = entries[index];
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
    if (existing) existing.push(location);
    else locations.set(id, [location]);
  }

  const visiblePositions = new Map(state.visiblePositions);
  let visibleIndex = previous.visible.length;
  for (const row of visibleAppended) {
    visiblePositions.set(row.id, visibleIndex);
    visibleIndex++;
  }

  const parentCallIds = new Set(state.parentCallIds);
  const announcedCallIds = new Set(state.announcedCallIds);
  for (const row of appended) {
    if (row.parentToolCallId) parentCallIds.add(row.parentToolCallId);
    if (row.role === "tool" && row.toolCallId) announcedCallIds.add(row.toolCallId);
  }
  const delegateTargets = new Map(state.delegateTargets);
  const latestByCall = new Map(state.latestByCall);
  for (const row of appended) {
    if (row.role === "tool" && row.toolCallId && !row.parentToolCallId) {
      latestByCall.set(row.toolCallId, row.toolCallId);
    }
  }
  // New visible Task-tool items group through the appender without a run;
  // register their cards so later delegate appends can attach in place. A
  // Task row appended here carries no resume edge (the gate rejected those),
  // so it seeds its own head.
  if (visibleAppended.length > 0) {
    const from = seededTurnCloned ? previousEntryCount - 1 : previousEntryCount;
    for (let index = from; index < entries.length; index++) {
      const entry = entries[index];
      if (entry.kind !== "assistant-turn") continue;
      entry.parts.forEach((part, partIndex) => {
        if (part.kind !== "activity") return;
        part.items.forEach((item, itemIndex) => {
          if (item.kind === "tool" && item.message.toolCallId &&
            visibleAppended.some((row) => row === item.message)) {
            delegateTargets.set(item.message.toolCallId, { entry: index, part: partIndex, item: itemIndex });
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
    : entries.slice(0, -1);

  const nextFacts = new Map(state.callFacts);
  for (const row of appended) {
    if (row.role === "tool" && row.toolCallId) {
      nextFacts.set(row.toolCallId, { row, settled: isSettledSubagentCall(row) });
    }
  }
  return {
    projection: {
      entries,
      visible: visibleAppended.length ? [...previous.visible, ...visibleAppended] : previous.visible,
      history,
    },
    locations,
    visiblePositions,
    parentCallIds,
    announcedCallIds,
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
 * content or grouping. Array/block reference copies remain linear shallow work.
 */
export function getTranscriptProjection(
  messages: UiMessage[],
  compactions: readonly ContextCompactionMark[] = NO_COMPACTIONS,
): TranscriptProjection {
  const cached = snapshots.get(messages)?.get(compactions);
  if (cached) return cached;
  const source = getSessionMessageSnapshot(messages);
  const previous = owners.get(source.owner);
  const matching = previous?.compactions === compactions;
  let projection = matching ? incremental(previous, messages, source) : undefined;
  let locations = previous?.locations;
  let visiblePositions = previous?.visiblePositions;
  let parentCallIds: ReadonlySet<string> | undefined = previous?.parentCallIds;
  let announcedCallIds: ReadonlySet<string> | undefined = previous?.announcedCallIds;
  let hasDefinedCoord: boolean | undefined = previous?.hasDefinedCoord;
  let delegateTargets: ReadonlyMap<string, Location> | undefined = previous?.delegateTargets;
  let latestByCall: ReadonlyMap<string, string> | undefined = previous?.latestByCall;
  let callFacts: ReadonlyMap<string, CallFacts | undefined> | undefined = previous?.callFacts;
  if (!projection && matching) {
    const appended = appendEntries(previous, messages, source);
    if (appended) {
      projection = appended.projection;
      locations = appended.locations;
      visiblePositions = appended.visiblePositions;
      parentCallIds = appended.parentCallIds;
      announcedCallIds = appended.announcedCallIds;
      hasDefinedCoord = appended.hasDefinedCoord;
      delegateTargets = appended.delegateTargets;
      latestByCall = appended.latestByCall;
      callFacts = appended.callFacts;
    }
  }
  if (!projection) {
    const built = buildTranscriptEntries(messages, compactions);
    const entries = reuseTranscriptEntries(matching ? previous.projection.entries : undefined, built.entries);
    projection = { entries, visible: built.visible, history: entries.slice(0, -1) };
    ({ locations, visiblePositions } = indexProjection(projection));
    parentCallIds = parentCallIdsOf(messages);
    announcedCallIds = announcedCallIdsOf(messages);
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
      announcedCallIds: announcedCallIds ?? announcedCallIdsOf(messages),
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
