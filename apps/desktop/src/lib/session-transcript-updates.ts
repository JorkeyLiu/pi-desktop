import type { UiMessage } from "@pi-desktop/shared";

export const SESSION_MESSAGE_BLOCK_SIZE = 64;

export type SessionMessageSnapshot = {
  readonly owner: object;
  readonly generation: number;
  readonly blocks: readonly (readonly UiMessage[])[];
  /** First physical position for each id; duplicate arrays are not indexed updates. */
  readonly positions: ReadonlyMap<string, number>;
  readonly unique: boolean;
};

type TrackedSessionMessages = {
  snapshot: SessionMessageSnapshot;
  // All physical rows are indexed, regardless of role/status. Tool events
  // historically match toolCallId even when it differs from the row id.
  toolPositions: ReadonlyMap<string, readonly number[]>;
};

// Array identity is the ownership boundary. Values contain no predecessor or
// source array, so abandoned renders do not keep an update history alive.
const snapshots = new WeakMap<UiMessage[], TrackedSessionMessages>();
const EMPTY_TOOL_POSITIONS: readonly number[] = Object.freeze([]);

function buildSnapshot(messages: UiMessage[], owner: object, generation: number): TrackedSessionMessages {
  const positions = new Map<string, number>();
  const toolPositions = new Map<string, number[]>();
  let unique = true;
  for (let index = 0; index < messages.length; index++) {
    const { id, toolCallId } = messages[index];
    if (positions.has(id)) unique = false;
    else positions.set(id, index);
    if (toolCallId !== undefined) {
      const indices = toolPositions.get(toolCallId);
      if (indices) indices.push(index);
      else toolPositions.set(toolCallId, [index]);
    }
  }
  for (const indices of toolPositions.values()) Object.freeze(indices);
  const blocks: (readonly UiMessage[])[] = [];
  for (let index = 0; index < messages.length; index += SESSION_MESSAGE_BLOCK_SIZE) {
    blocks.push(Object.freeze(messages.slice(index, index + SESSION_MESSAGE_BLOCK_SIZE)));
  }
  return {
    snapshot: Object.freeze({ owner, generation, positions, unique, blocks: Object.freeze(blocks) }),
    toolPositions,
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
export function getSessionToolMessagePositions(messages: UiMessage[], toolCallId: string): readonly number[] {
  return getTrackedMessages(messages).toolPositions.get(toolCallId) ?? EMPTY_TOOL_POSITIONS;
}

function replaceToolPositions(
  positions: ReadonlyMap<string, readonly number[]>,
  previous: UiMessage[],
  next: UiMessage[],
  indices: readonly number[],
): ReadonlyMap<string, readonly number[]> {
  let updated: Map<string, readonly number[]> | undefined;
  for (const index of new Set(indices)) {
    const oldCall = previous[index].toolCallId;
    const newCall = next[index].toolCallId;
    if (oldCall === newCall) continue;
    updated ??= new Map(positions);
    if (oldCall !== undefined) {
      const remaining = (updated.get(oldCall) ?? []).filter((position) => position !== index);
      if (remaining.length) updated.set(oldCall, Object.freeze(remaining));
      else updated.delete(oldCall);
    }
    if (newCall !== undefined) {
      updated.set(newCall, Object.freeze([...(updated.get(newCall) ?? []), index].sort((a, b) => a - b)));
    }
  }
  return updated ?? positions;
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
  const { snapshot, toolPositions } = getTrackedMessages(previous);
  if (
    !snapshot.unique || previous.length !== next.length ||
    indices.some((index) => !next[index] || snapshot.positions.get(next[index].id) !== index)
  ) return registerSessionMessageRewrite(previous, next);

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
    }),
    toolPositions: replaceToolPositions(toolPositions, previous, next, indices),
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
 */
export function registerSessionMessageInsert(
  previous: UiMessage[],
  next: UiMessage[],
  index: number,
): UiMessage[] {
  const { snapshot, toolPositions } = getTrackedMessages(previous);
  const inserted = next[index];
  if (
    !snapshot.unique || next.length !== previous.length + 1 ||
    !inserted || snapshot.positions.has(inserted.id) ||
    next.some((message, position) => position !== index && message.id === inserted.id)
  ) return registerSessionMessageRewrite(previous, next);

  const positions = new Map<string, number>();
  for (const [id, position] of snapshot.positions) {
    positions.set(id, position >= index ? position + 1 : position);
  }
  positions.set(inserted.id, index);

  const nextToolPositions = new Map<string, readonly number[]>();
  for (const [toolCallId, indices] of toolPositions) {
    const shifted = indices.map((position) => (position >= index ? position + 1 : position));
    let merged = shifted;
    if (toolCallId === inserted.toolCallId) {
      merged = [...shifted, index].sort((a, b) => a - b);
    }
    nextToolPositions.set(toolCallId, Object.freeze(merged));
  }
  if (inserted.toolCallId !== undefined && !nextToolPositions.has(inserted.toolCallId)) {
    nextToolPositions.set(inserted.toolCallId, Object.freeze([index]));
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
      positions,
      unique: true,
      blocks: Object.freeze(blocks),
    }),
    toolPositions: nextToolPositions,
  });
  return next;
}

/** Register a single append without rereading historical message identities. */
export function registerSessionMessageAppend(previous: UiMessage[], next: UiMessage[]): UiMessage[] {
  const { snapshot, toolPositions } = getTrackedMessages(previous);
  const appended = next[previous.length];
  if (
    !snapshot.unique || next.length !== previous.length + 1 ||
    !appended || snapshot.positions.has(appended.id)
  ) return registerSessionMessageRewrite(previous, next);

  const positions = new Map(snapshot.positions);
  positions.set(appended.id, previous.length);
  const blocks = snapshot.blocks.slice();
  const blockIndex = Math.floor(previous.length / SESSION_MESSAGE_BLOCK_SIZE);
  blocks[blockIndex] = Object.freeze(next.slice(blockIndex * SESSION_MESSAGE_BLOCK_SIZE));
  let nextToolPositions = toolPositions;
  if (appended.toolCallId !== undefined) {
    const updated = new Map(toolPositions);
    updated.set(appended.toolCallId, Object.freeze([
      ...(toolPositions.get(appended.toolCallId) ?? []), previous.length,
    ]));
    nextToolPositions = updated;
  }
  snapshots.set(next, {
    snapshot: Object.freeze({
      owner: snapshot.owner,
      generation: snapshot.generation + 1,
      positions,
      unique: true,
      blocks: Object.freeze(blocks),
    }),
    toolPositions: nextToolPositions,
  });
  return next;
}
