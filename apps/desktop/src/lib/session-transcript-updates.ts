import type { UiMessage } from "@pi-desktop/shared";
import { isChildRunFactsMessage, isProjectedChildMessage } from "@pi-desktop/shared";
import {
  estimateTranscriptRowBytes,
  transcriptArrayBaseBytes,
} from "./session-transcript-cache-bytes";

export const SESSION_MESSAGE_BLOCK_SIZE = 64;

/**
 * The only positions lookup consumers use: first-occurrence index by id,
 * membership, entry count, and entry iteration in row order. A plain
 * `Map` satisfies it structurally; unique lineages publish a bounded view
 * (see BoundedMessagePositions) so registration never copies the index.
 */
export type MessagePositions = {
  readonly size: number;
  get(id: string): number | undefined;
  has(id: string): boolean;
  [Symbol.iterator](): IterableIterator<[string, number]>;
};

/**
 * The bounded, read-only sequence of physical rows for one toolCallId.
 * Consumers read the first match, probe by ordinal, search, or iterate —
 * nothing else. There is no array to mutate and no live view: answers are
 * fixed to the generation that produced them.
 */
export type ToolMessagePositions = {
  first(): number | undefined;
  at(index: number): number | undefined;
  find(predicate: (position: number) => boolean): number | undefined;
  toArray(): number[];
  [Symbol.iterator](): IterableIterator<number>;
};

export type SessionMessageSnapshot = {
  readonly owner: object;
  readonly generation: number;
  readonly blocks: readonly (readonly UiMessage[])[];
  /** First physical position for each id; duplicate arrays are not indexed updates. */
  readonly positions: MessagePositions;
  readonly unique: boolean;
  /** Exact physical count of rows `isProjectedChildMessage` selects in this generation. */
  readonly projectedChildCount: number;
  /** Exact physical count of rows `isChildRunFactsMessage` selects in this generation. */
  readonly childRunFactsCount: number;
  /**
   * Exact estimated bytes of this generation's rows (see
   * `session-transcript-cache-bytes`): array base plus every row's
   * estimate, seeded while indexing and advanced by changed rows only,
   * like the counts above. Equals a one-pass estimate of the same
   * array; readers must use it instead of re-scanning row references.
   */
  readonly estimatedTranscriptBytes: number;
};

/**
 * Whether a snapshot proves projected-child presence, absence, or neither.
 * `undefined` means the metadata cannot be trusted (no snapshot, or a count
 * that is not a non-negative integer) and callers must scan the rows
 * themselves; a registered snapshot alone is never trusted without its
 * exact count.
 */
export function snapshotHasProjectedChildRows(
  snapshot: Pick<SessionMessageSnapshot, "projectedChildCount"> | undefined,
): boolean | undefined {
  const count = snapshot?.projectedChildCount;
  return typeof count === "number" && Number.isInteger(count) && count >= 0
    ? count > 0
    : undefined;
}

/**
 * Whether a snapshot proves child-run-facts presence, absence, or neither —
 * the `snapshotHasProjectedChildRows` rule over `childRunFactsCount`.
 */
export function snapshotHasChildRunFactsRows(
  snapshot: Pick<SessionMessageSnapshot, "childRunFactsCount"> | undefined,
): boolean | undefined {
  const count = snapshot?.childRunFactsCount;
  return typeof count === "number" && Number.isInteger(count) && count >= 0
    ? count > 0
    : undefined;
}

type TrackedSessionMessages = {
  snapshot: SessionMessageSnapshot;
  // All physical rows are indexed, regardless of role/status. Tool events
  // historically match toolCallId even when it differs from the row id.
  toolIndex: ToolIndex;
  /** Row length this generation's tool answers are bounded to. */
  toolBound: number;
  // Present only for a unique-id lineage: the grow-only index behind the
  // published positions view. Null snapshots (duplicate ids) keep a plain
  // first-occurrence map and never take an indexed edit.
  idIndex: IdIndex | null;
};

// Array identity is the ownership boundary. A straight-line append lineage
// shares one grow-only index per owner (see IdIndex/ToolIndex below), so
// registering an append never copies the index: it adds one entry to the
// shared index and publishes a view bounded to the new length. A fork —
// appending from an older/branched prefix, an insertion, a rewrite, or a
// replacement that changes a toolCallId — builds a fresh index for the new
// lineage instead of mutating the shared one, so no published view ever
// changes its answers. Abandoned lineages stay reachable only from their
// own WeakMap entries; nothing here retains an update history.
// `estimatedTranscriptBytes` rides the same rule: each generation carries
// one scalar seeded at build and advanced by its changed rows only —
// never a retained per-row or per-generation history.
const snapshots = new WeakMap<UiMessage[], TrackedSessionMessages>();

/**
 * Grow-only id -> first-index index for one append lineage. Entries are
 * only ever added at the tail (a straight-line append of a not-yet-present
 * id), never overwritten: a duplicate id keeps its first position, matching
 * the plain-map semantics `buildSnapshot` establishes. `added` is the
 * number of entries ever inserted; a snapshot publishes a view bounded to
 * its row length, which for a unique lineage equals the entry count at
 * publication, so the view hides exactly the entries added later.
 */
class IdIndex {
  readonly positions = new Map<string, number>();
  added = 0;

  add(id: string, index: number): void {
    if (!this.positions.has(id)) {
      this.positions.set(id, index);
      this.added += 1;
    }
  }

  has(id: string): boolean {
    return this.positions.has(id);
  }
}

/**
 * A `MessagePositions` view of an `IdIndex` bounded to the first `bound`
 * entries. Publication never copies the index: reads consult the shared
 * map and hide entries whose position is at or past the bound, so a
 * retained view keeps answering for its own generation (`get`/`has`/
 * `size`/iteration) while the lineage grows. Iteration is insertion
 * order truncated at the bound, exactly the entries a per-generation map
 * copy would have held. Sound because a unique lineage's entries are the
 * rows 0..bound-1 in order, so position < bound iff the entry was
 * published.
 */
class BoundedMessagePositions implements MessagePositions {
  private readonly index: IdIndex;
  private readonly bound: number;

  constructor(index: IdIndex, bound: number) {
    this.index = index;
    this.bound = bound;
  }

  get size(): number {
    return this.bound;
  }

  get(key: string): number | undefined {
    const index = this.index.positions.get(key);
    return index !== undefined && index < this.bound ? index : undefined;
  }

  has(key: string): boolean {
    return this.get(key) !== undefined;
  }

  *[Symbol.iterator](): IterableIterator<[string, number]> {
    let seen = 0;
    for (const entry of this.index.positions) {
      if (seen >= this.bound) return;
      seen += 1;
      yield entry;
    }
  }
}

function viewFor(index: IdIndex, length: number): BoundedMessagePositions {
  return new BoundedMessagePositions(index, length);
}

/**
 * Grow-only toolCallId -> position-sequence index for one append lineage.
 * Sequences hold row indexes in ascending order and are only ever extended
 * at the tail by straight-line appends. A generation bounds its answers to
 * its own row length, so entries appended later (indexes at or past the
 * bound) are invisible to retained views. A fork clones the key map and
 * replaces only the sequences it changes; untouched sequences may be
 * shared with the predecessor lineage, which is safe because every answer
 * is bounded by row length, never by the live array.
 */
class ToolIndex {
  readonly sequences: Map<string, number[]>;

  constructor(sequences: Map<string, number[]> = new Map()) {
    this.sequences = sequences;
  }

  /** A key-map clone sharing untouched sequences (safe under the row bound). */
  fork(): ToolIndex {
    return new ToolIndex(new Map(this.sequences));
  }
  add(toolCallId: string, index: number): void {
    const existing = this.sequences.get(toolCallId);
    if (existing) existing.push(index);
    else this.sequences.set(toolCallId, [index]);
  }

  get(toolCallId: string, bound: number): ToolMessagePositions {
    const sequence = this.sequences.get(toolCallId);
    if (!sequence) return EMPTY_TOOL_POSITIONS;
    const count = countBelow(sequence, bound);
    if (count === 0) return EMPTY_TOOL_POSITIONS;
    return new BoundedToolPositions(sequence, count);
  }
}

/** Number of entries in an ascending sequence below `bound`. */
function countBelow(sequence: readonly number[], bound: number): number {
  let low = 0;
  let high = sequence.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (sequence[middle] < bound) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The first `count` entries of a shared grow-only sequence, as the narrow
 * query object consumers actually use. The count is captured at creation,
 * so later appends to the sequence stay invisible, and there is no array
 * surface for a caller to mutate.
 */
class BoundedToolPositions implements ToolMessagePositions {
  private readonly sequence: readonly number[];
  private readonly count: number;

  constructor(sequence: readonly number[], count: number) {
    this.sequence = sequence;
    this.count = count;
  }

  first(): number | undefined {
    return this.count > 0 ? this.sequence[0] : undefined;
  }

  at(index: number): number | undefined {
    return Number.isInteger(index) && index >= 0 && index < this.count ? this.sequence[index] : undefined;
  }

  find(predicate: (position: number) => boolean): number | undefined {
    for (let index = 0; index < this.count; index += 1) {
      const position = this.sequence[index];
      if (predicate(position)) return position;
    }
    return undefined;
  }

  toArray(): number[] {
    return this.sequence.slice(0, this.count);
  }

  *[Symbol.iterator](): IterableIterator<number> {
    for (let index = 0; index < this.count; index += 1) yield this.sequence[index];
  }
}

const EMPTY_TOOL_POSITIONS: ToolMessagePositions = new BoundedToolPositions([], 0);

function buildSnapshot(messages: UiMessage[], owner: object, generation: number): TrackedSessionMessages {
  const idIndex = new IdIndex();
  const toolIndex = new ToolIndex();
  let unique = true;
  let projectedChildCount = 0;
  let childRunFactsCount = 0;
  let estimatedTranscriptBytes = transcriptArrayBaseBytes(messages.length);
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index];
    const { id, toolCallId } = message;
    if (idIndex.positions.has(id)) unique = false;
    else idIndex.add(id, index);
    if (toolCallId !== undefined) toolIndex.add(toolCallId, index);
    if (isProjectedChildMessage(message)) projectedChildCount += 1;
    estimatedTranscriptBytes += estimateTranscriptRowBytes(message);
    if (isChildRunFactsMessage(message)) childRunFactsCount += 1;
  }
  const blocks: (readonly UiMessage[])[] = [];
  for (let index = 0; index < messages.length; index += SESSION_MESSAGE_BLOCK_SIZE) {
    blocks.push(Object.freeze(messages.slice(index, index + SESSION_MESSAGE_BLOCK_SIZE)));
  }
  return {
    snapshot: Object.freeze({
      owner,
      generation,
      positions: unique ? viewFor(idIndex, messages.length) : idIndex.positions,
      unique,
      projectedChildCount,
      childRunFactsCount,
      estimatedTranscriptBytes,
      blocks: Object.freeze(blocks),
    }),
    toolIndex,
    toolBound: messages.length,
    idIndex: unique ? idIndex : null,
  };
}

function getTrackedMessages(messages: UiMessage[]): TrackedSessionMessages {
  let tracked = snapshots.get(messages);
  if (!tracked) {
    tracked = buildSnapshot(messages, {}, 0);
    snapshots.set(messages, tracked);
  }
  return tracked;
}

/** Messages and published snapshots must be treated as immutable by callers. */
export function getSessionMessageSnapshot(messages: UiMessage[]): SessionMessageSnapshot {
  return getTrackedMessages(messages).snapshot;
}

/**
 * The already-registered snapshot for `messages`, if one exists. Never
 * builds one: registration scans the whole array, so a consumer that only
 * wants to reuse block identity must not pay that for an array nobody
 * registered. `undefined` means "no trusted block identity" — callers
 * fall back to reading the rows themselves.
 */
export function peekSessionMessageSnapshot(
  messages: readonly UiMessage[],
): SessionMessageSnapshot | undefined {
  return snapshots.get(messages as UiMessage[])?.snapshot;
}

/** Includes every matching physical row; callers filter the current tool status. */
export function getSessionToolMessagePositions(messages: UiMessage[], toolCallId: string): ToolMessagePositions {
  const tracked = getTrackedMessages(messages);
  return tracked.toolIndex.get(toolCallId, tracked.toolBound);
}

/**
 * The tool index after replacing the rows at `indices`, or the same index
 * when no replacement changed a toolCallId. A change forks: the key map is
 * cloned and only affected sequences are rebuilt; untouched sequences are
 * shared under the row-length bound (see ToolIndex).
 */
function replaceToolIndex(
  toolIndex: ToolIndex,
  previous: UiMessage[],
  next: UiMessage[],
  indices: readonly number[],
): ToolIndex {
  let forked: ToolIndex | undefined;
  // The fork is cloned exactly once, on first change: emptiness of the
  // key map is not an initialization signal (a batch may delete every
  // key and then add again; re-cloning would resurrect deleted rows).
  const fork = (): ToolIndex => {
    forked ??= toolIndex.fork();
    return forked;
  };
  for (const index of new Set(indices)) {
    const oldCall = previous[index].toolCallId;
    const newCall = next[index].toolCallId;
    if (oldCall === newCall) continue;
    const sequences = fork().sequences;
    if (oldCall !== undefined) {
      const remaining = (sequences.get(oldCall) ?? []).filter((position) => position !== index);
      if (remaining.length) sequences.set(oldCall, remaining);
      else sequences.delete(oldCall);
    }
    if (newCall !== undefined) {
      sequences.set(newCall, [...(sequences.get(newCall) ?? []), index].sort((a, b) => a - b));
    }
  }
  return forked ?? toolIndex;
}

/** Register a known structural edit. Unknown arrays otherwise start a new owner. */
export function registerSessionMessageRewrite(previous: UiMessage[], next: UiMessage[]): UiMessage[] {
  if (previous === next) return next;
  const snapshot = getSessionMessageSnapshot(previous);
  snapshots.set(next, buildSnapshot(next, snapshot.owner, snapshot.generation + 1));
  return next;
}

/** Register an array whose only changes are the supplied replacement positions. */
export function registerSessionMessageReplacements(
  previous: UiMessage[],
  next: UiMessage[],
  indices: readonly number[],
): UiMessage[] {
  if (previous === next) return next;
  const tracked = getTrackedMessages(previous);
  const { snapshot } = tracked;
  if (
    !snapshot.unique || previous.length !== next.length ||
    indices.some((index) => !next[index] || snapshot.positions.get(next[index].id) !== index)
  ) return registerSessionMessageRewrite(previous, next);

  let projectedChildCount = snapshot.projectedChildCount;
  let childRunFactsCount = snapshot.childRunFactsCount;
  let estimatedTranscriptBytes = snapshot.estimatedTranscriptBytes;
  for (const index of new Set(indices)) {
    const before = previous[index];
    const after = next[index];
    if (before && after) {
      estimatedTranscriptBytes +=
        estimateTranscriptRowBytes(after) - estimateTranscriptRowBytes(before);
    }
  }
  for (const index of new Set(indices)) {
    const before = previous[index];
    const after = next[index];
    if (before && after) {
      projectedChildCount += Number(isProjectedChildMessage(after)) - Number(isProjectedChildMessage(before));
      childRunFactsCount += Number(isChildRunFactsMessage(after)) - Number(isChildRunFactsMessage(before));
    }
  }
  const blocks = snapshot.blocks.slice();
  const changedBlocks = new Set(indices.map((index) => Math.floor(index / SESSION_MESSAGE_BLOCK_SIZE)));
  for (const blockIndex of changedBlocks) {
    const start = blockIndex * SESSION_MESSAGE_BLOCK_SIZE;
    blocks[blockIndex] = Object.freeze(next.slice(start, start + SESSION_MESSAGE_BLOCK_SIZE));
  }
  snapshots.set(next, {
    snapshot: Object.freeze({
      ...snapshot,
      generation: snapshot.generation + 1,
      blocks: Object.freeze(blocks),
      projectedChildCount,
      estimatedTranscriptBytes,
      childRunFactsCount,
    }),
    toolIndex: replaceToolIndex(tracked.toolIndex, previous, next, indices),
    toolBound: next.length,
    idIndex: tracked.idIndex,
  });
  return next;
}

export function registerSessionMessageReplacement(
  previous: UiMessage[],
  next: UiMessage[],
  index: number,
): UiMessage[] {
  return registerSessionMessageReplacements(previous, next, [index]);
}

/**
 * One consumer's cursor over the rows a predicate selects.
 *
 * The predicate must be stable for the life of the cursor (a module-level
 * function): the per-block selections are reused by block identity, so a
 * different predicate would need a fresh cursor.
 */
export type RelevantRowsCache = {
  owner?: object;
  blocks?: readonly (readonly UiMessage[])[];
  rowsByBlock?: readonly UiMessage[][];
  result?: UiMessage[];
};

export function createRelevantRowsCache(): RelevantRowsCache {
  return {};
}

/**
 * The rows `predicate` selects from `messages`, recomputed only for the
 * 64-row blocks whose identity changed since this cursor last ran.
 *
 * Streamed frames replace one tail row, so one block is re-filtered instead
 * of the whole transcript; a new owner (session switch, history rewrite)
 * re-filters every block once. The result is the selected rows in session
 * order, identical to a full filter of the same array.
 */
export function relevantRowsIncremental(
  messages: readonly UiMessage[],
  predicate: (message: UiMessage) => boolean,
  cache: RelevantRowsCache,
): UiMessage[] {
  const snapshot = getSessionMessageSnapshot(messages as UiMessage[]);
  const blocks = snapshot.blocks;
  const previousBlocks = cache.blocks;
  const previousRows = cache.rowsByBlock;
  const reusable = cache.owner === snapshot.owner && previousBlocks && previousRows;
  if (
    reusable &&
    cache.result &&
    previousBlocks.length === blocks.length &&
    blocks.every((block, index) => block === previousBlocks[index])
  ) {
    return cache.result;
  }
  const rowsByBlock = blocks.map((block, index) =>
    reusable && previousBlocks[index] === block
      ? previousRows[index]
      : block.filter(predicate),
  );
  const result = rowsByBlock.flat();
  cache.owner = snapshot.owner;
  cache.blocks = blocks;
  cache.rowsByBlock = rowsByBlock;
  cache.result = result;
  return result;
}

/**
 * Register one row inserted at a known position without rereading the
 * surrounding rows: the owner and every block before the insertion point keep
 * their identity, blocks from the insertion point onward are rebuilt from the
 * new array, and positions at or after the insertion point shift by one.
 * Anything the known-edit shape cannot prove (duplicate ids, a second copy of
 * the inserted id, a length that is not exactly one more) falls back to a
 * rewrite registration, which keeps the owner and rebuilds the index.
 *
 * An insertion forks the lineage indexes: shifted positions cannot be
 * expressed as tail growth, so the new generation builds fresh
 * first-occurrence maps from the shifted view and publishes its own index.
 * The predecessor's views are untouched.
 */
export function registerSessionMessageInsert(
  previous: UiMessage[],
  next: UiMessage[],
  index: number,
): UiMessage[] {
  const tracked = getTrackedMessages(previous);
  const { snapshot } = tracked;
  const inserted = next[index];
  if (
    !snapshot.unique || next.length !== previous.length + 1 ||
    !inserted || snapshot.positions.has(inserted.id) ||
    next.some((message, position) => position !== index && message.id === inserted.id)
  ) return registerSessionMessageRewrite(previous, next);

  // Forked indexes are built in row order: the bounded view's iteration
  // truncates the shared map by entry count, which is only the published
  // prefix when insertion order is row order. This is a rare fork, so a
  // full scan of the new array is the conservative construction.
  const idIndex = new IdIndex();
  const toolIndex = new ToolIndex();
  for (let position = 0; position < next.length; position++) {
    const { id, toolCallId } = next[position];
    idIndex.add(id, position);
    if (toolCallId !== undefined) toolIndex.add(toolCallId, position);
  }

  const firstBlock = Math.floor(index / SESSION_MESSAGE_BLOCK_SIZE);
  const blocks = snapshot.blocks.slice(0, firstBlock);
  for (let start = firstBlock * SESSION_MESSAGE_BLOCK_SIZE; start < next.length; start += SESSION_MESSAGE_BLOCK_SIZE) {
    blocks.push(Object.freeze(next.slice(start, start + SESSION_MESSAGE_BLOCK_SIZE)));
  }
  snapshots.set(next, {
    snapshot: Object.freeze({
      owner: snapshot.owner,
      generation: snapshot.generation + 1,
      positions: viewFor(idIndex, next.length),
      unique: true,
      projectedChildCount: snapshot.projectedChildCount + Number(isProjectedChildMessage(inserted)),
      childRunFactsCount: snapshot.childRunFactsCount + Number(isChildRunFactsMessage(inserted)),
      estimatedTranscriptBytes: snapshot.estimatedTranscriptBytes +
        (transcriptArrayBaseBytes(next.length) - transcriptArrayBaseBytes(previous.length)) +
        estimateTranscriptRowBytes(inserted),
      blocks: Object.freeze(blocks),
    }),
    toolIndex,
    toolBound: next.length,
    idIndex,
  });
  return next;
}

/**
 * Register a single append without rereading historical message identities.
 *
 * On the straight-line path — the previous array is the lineage's latest
 * unique generation — the append adds one entry to the shared id index and
 * one position to the shared tool index, then publishes a view bounded to
 * the new length. No index is copied and nothing is flattened; retained
 * snapshots keep answering for their own lengths while the lineage grows,
 * and lookup cost stays one probe into the shared map at any length.
 *
 * Anything else forks conservatively to a rewrite registration, which
 * builds fresh indexes for the new lineage: a duplicate id, a non-unique
 * predecessor, a length delta other than one, or an append from an older
 * or branched prefix (the shared index has already grown past the
 * predecessor's length, so its entries no longer describe that prefix).
 * Forks never mutate the predecessor's published views.
 */
export function registerSessionMessageAppend(previous: UiMessage[], next: UiMessage[]): UiMessage[] {
  const tracked = getTrackedMessages(previous);
  const { snapshot } = tracked;
  const appended = next[previous.length];
  if (
    !snapshot.unique || !tracked.idIndex || tracked.idIndex.added !== previous.length ||
    next.length !== previous.length + 1 ||
    !appended || tracked.idIndex.has(appended.id)
  ) return registerSessionMessageRewrite(previous, next);

  tracked.idIndex.add(appended.id, previous.length);
  if (appended.toolCallId !== undefined) tracked.toolIndex.add(appended.toolCallId, previous.length);
  const blocks = snapshot.blocks.slice();
  const blockIndex = Math.floor(previous.length / SESSION_MESSAGE_BLOCK_SIZE);
  blocks[blockIndex] = Object.freeze(next.slice(blockIndex * SESSION_MESSAGE_BLOCK_SIZE));
  snapshots.set(next, {
    snapshot: Object.freeze({
      owner: snapshot.owner,
      generation: snapshot.generation + 1,
      positions: viewFor(tracked.idIndex, next.length),
      unique: true,
      projectedChildCount: snapshot.projectedChildCount + Number(isProjectedChildMessage(appended)),
      childRunFactsCount: snapshot.childRunFactsCount + Number(isChildRunFactsMessage(appended)),
      estimatedTranscriptBytes: snapshot.estimatedTranscriptBytes +
        (transcriptArrayBaseBytes(next.length) - transcriptArrayBaseBytes(previous.length)) +
        estimateTranscriptRowBytes(appended),
      blocks: Object.freeze(blocks),
    }),
    toolIndex: tracked.toolIndex,
    toolBound: next.length,
    idIndex: tracked.idIndex,
  });
  return next;
}
