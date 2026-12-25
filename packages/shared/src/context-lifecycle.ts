/**
 * Context lifecycle selection.
 *
 * A session's model context is governed by the checkpoint chain the host
 * persists (`session.compactions`), and that chain has three kinds of
 * checkpoint:
 *
 * - `summary` / `fresh_window`: an ordinary compaction.
 * - `task_flow`: a deterministic rebuild of the context from the conversation.
 * - `context_restore`: the inverse checkpoint an undo appends.
 *
 * There is exactly one rebuild line per session, never a stack. A rebuild
 * replaces the whole model context, so a second rebuild moves that same line:
 * the earlier rebuild is neither active nor a restore target any more. A
 * successful compaction supersedes the line entirely, and an inverse restore
 * ends it — after an undo there is nothing further to undo until a new rebuild
 * is installed.
 *
 * This module is the single source of truth for what that chain currently
 * means: the latest real compaction (the baseline a rebuild projects from and
 * an undo returns to), whether a rebuild is in effect, and whether an undo is
 * available. The runtime resolves checkpoint sources from it and every surface
 * decides its active-rebuild marker and undo action from it, so neither side
 * re-derives the rules.
 *
 * Selection is linear over the chain and deliberately carries no owner ids:
 * nothing here points from one checkpoint to another. A host fork reissues
 * checkpoint ids, so a relationship stored in a record's opaque `details` must
 * never be required to decide what the session's current context is. The only
 * stored id is `undoOf` on an inverse restore, kept purely for audit.
 *
 * Unlike `context-compaction.ts` this accepts either durable records or stream
 * marks: both arrive through the same API surface, and both must select the
 * same lifecycle.
 */

import type {
  ContextCompactionFallback,
  ContextCompactionMark,
  ContextCompactionRecord,
  ContextCompactionStrategy,
  ContextRebuildMode,
  TaskFlowStats,
} from "./types.js";
import {
  checkpointFallback,
  checkpointGeneration,
  checkpointSummarized,
  checkpointUndoOf,
  contextRebuildMode,
  isContextRebuildMode,
  contextCompactionStrategy,
  taskFlowStats,
} from "./context-compaction.js";

/** One checkpoint in the chain. */
export type ContextCheckpointNode = {
  id: string;
  strategy: ContextCompactionStrategy;
  /** True only for a model summary; a rebuild or restore is not summarized. */
  summarized: boolean;
  fallback?: ContextCompactionFallback;
  generation: number;
  throughMessageId: string;
  /** Deterministic rebuild counts, present only for a `task_flow` checkpoint. */
  taskFlow?: TaskFlowStats;
  /**
   * Which projection the rebuild installed (`task_flow` family only),
   * decoded exactly as recorded — legacy modes included. Absent on records
   * that named none (they read as the default) and on non-rebuild nodes.
   */
  rebuildMode?: ContextRebuildMode;
  /**
   * `context_restore` only: the rebuild this inverse restore reverted. Audit
   * metadata — the restore target itself is the compaction baseline, never an
   * earlier rebuild.
   */
  undoOf?: string;
};

/** What the chain means right now. */
export type ContextLifecycle = {
  /** Every checkpoint, oldest first. */
  chain: ContextCheckpointNode[];
  /**
   * Latest real compaction (`summary` / `fresh_window`, fallback included).
   * A rebuild projects from it and an undo returns to it; `undefined` means the
   * session has never compacted normally and the baseline is the raw history.
   */
  baseline?: ContextCheckpointNode;
  /**
   * The rebuild currently in effect: the latest `task_flow` after the baseline.
   * Absent after a compaction supersedes it, after an inverse restore, or when
   * no rebuild was ever installed.
   */
  rebuild?: ContextCheckpointNode;
  /** The undo available next: revert `target` back to the compaction baseline. */
  undo?: { target: ContextCheckpointNode };
};

function isMark(
  value: ContextCompactionRecord | ContextCompactionMark,
): value is ContextCompactionMark {
  return typeof (value as { summarized?: unknown }).summarized === "boolean";
}

function nodeFromMark(mark: ContextCompactionMark): ContextCheckpointNode {
  return {
    id: mark.id,
    strategy: mark.strategy ?? "summary",
    summarized: mark.summarized,
    ...(mark.fallback ? { fallback: mark.fallback } : {}),
    generation: mark.generation,
    throughMessageId: mark.throughMessageId,
    ...(mark.taskFlow ? { taskFlow: mark.taskFlow } : {}),
    ...(mark.rebuildMode ? { rebuildMode: mark.rebuildMode } : {}),
    ...(typeof mark.undoOf === "string" ? { undoOf: mark.undoOf } : {}),
  };
}

function nodeFromRecord(record: ContextCompactionRecord): ContextCheckpointNode {
  const strategy = contextCompactionStrategy(record.details);
  const fallback = checkpointFallback(record.details);
  const taskFlow =
    strategy === "task_flow" ? taskFlowStats(record.details) : undefined;
  const undoOf = strategy === "context_restore" ? checkpointUndoOf(record.details) : undefined;
  const recordedMode = (record.details as { rebuildMode?: unknown } | null | undefined)
    ?.rebuildMode;
  const rebuildMode =
    strategy === "task_flow" && isContextRebuildMode(recordedMode)
      ? contextRebuildMode(record.details)
      : undefined;
  return {
    id: record.id,
    strategy,
    summarized: checkpointSummarized(record.details),
    ...(fallback ? { fallback } : {}),
    generation: checkpointGeneration(record.details),
    throughMessageId: record.throughMessageId,
    ...(taskFlow ? { taskFlow } : {}),
    ...(rebuildMode ? { rebuildMode } : {}),
    ...(undoOf ? { undoOf } : {}),
  };
}

function isCompact(node: ContextCheckpointNode): boolean {
  return node.strategy === "summary" || node.strategy === "fresh_window";
}

/** The chain as nodes, in persisted order. */
export function contextCheckpointChain(
  recordsOrMarks:
    | readonly (ContextCompactionRecord | ContextCompactionMark)[]
    | undefined,
): ContextCheckpointNode[] {
  const chain: ContextCheckpointNode[] = [];
  for (const value of recordsOrMarks ?? []) {
    if (!value || typeof value.id !== "string") continue;
    chain.push(isMark(value) ? nodeFromMark(value) : nodeFromRecord(value));
  }
  return chain;
}

/**
 * What the chain means right now.
 *
 * One linear scan: a real compaction resets the baseline and ends the rebuild
 * line, a task-flow checkpoint starts (or moves) that line, and an inverse
 * restore ends it.
 */
export function contextLifecycle(
  recordsOrMarks:
    | readonly (ContextCompactionRecord | ContextCompactionMark)[]
    | undefined,
): ContextLifecycle {
  const chain = contextCheckpointChain(recordsOrMarks);
  let baselineIndex = -1;
  let rebuildIndex = -1;

  for (let index = 0; index < chain.length; index += 1) {
    const node = chain[index]!;
    if (isCompact(node)) {
      baselineIndex = index;
      rebuildIndex = -1;
      continue;
    }
    if (node.strategy === "task_flow") {
      rebuildIndex = index;
      continue;
    }
    if (node.strategy === "context_restore") {
      rebuildIndex = -1;
    }
  }

  const baseline = baselineIndex >= 0 ? chain[baselineIndex] : undefined;
  const rebuild = rebuildIndex >= 0 ? chain[rebuildIndex] : undefined;
  return {
    chain,
    ...(baseline ? { baseline } : {}),
    ...(rebuild ? { rebuild } : {}),
    ...(rebuild ? { undo: { target: rebuild } } : {}),
  };
}

/**
 * The task-flow rebuild currently in effect, or `undefined` when a compaction
 * superseded it, an inverse restore ended it, or none was installed. Surfaces
 * render the rebuild marker from this, never from "the last record was a
 * rebuild".
 */
export function activeTaskFlowRebuild(
  recordsOrMarks:
    | readonly (ContextCompactionRecord | ContextCompactionMark)[]
    | undefined,
): ContextCheckpointNode | undefined {
  return contextLifecycle(recordsOrMarks).rebuild;
}

/**
 * Whether an undo is available: the rebuild line is in effect, i.e. the latest
 * checkpoint since the latest real compaction is a task-flow rebuild. A
 * compaction that landed after the rebuild supersedes it, and an inverse
 * restore already applied leaves nothing to undo again.
 */
export function canUndoContextRebuild(
  recordsOrMarks:
    | readonly (ContextCompactionRecord | ContextCompactionMark)[]
    | undefined,
): boolean {
  return contextLifecycle(recordsOrMarks).undo !== undefined;
}
