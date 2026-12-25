import {
  activeTaskFlowRebuild,
  canUndoContextRebuild as sharedCanUndoContextRebuild,
  checkpointGeneration,
  contextLifecycle,
  contextRebuildMode,
  type ContextCompactionMark,
  type ContextCompactionStrategy,
  type ContextRebuildMode,
  type SessionSummary,
  type TaskFlowStats,
  type UiMessage,
} from "@pi-desktop/shared";
import { sessionAllows } from "./remote-session-safety";

/**
 * The checkpoint strategy the runtime stamps on a checkpoint rebuilt from the
 * task flow rather than summarized from the earlier transcript.
 *
 * A rebuilt checkpoint is deterministic: its summary is a fixed marker, and
 * everything behind the boundary was replaced with counted task-flow facts.
 * The transcript therefore renders it in its own row instead of the summary or
 * fallback rows, and never presents the fixed marker as an authored summary.
 */
export const TASK_FLOW_STRATEGY = "task_flow";

/**
 * The checkpoint strategy the runtime stamps when a rebuild is undone.
 *
 * The undo appends an inverse record instead of rewriting history, so the
 * durable chain keeps both the rebuild and its reversal. It is bookkeeping,
 * never a user-visible compaction row: projection drops it (see
 * `projectableCompactionMarks`), and only the resulting active rebuild marker
 * changes.
 */
export const CONTEXT_RESTORE_STRATEGY = "context_restore";

/**
 * The strategy families this renderer can observe, from the shared contract.
 *
 * Kept as one local name so every renderer reader asks the same question of a
 * checkpoint mark or a live compaction event without widening the shared type
 * at each call site.
 */
export type ContextCheckpointStrategy = ContextCompactionStrategy;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** A recorded rebuild projection, read structurally, including hybrid. */
export type CheckpointRebuildMode = ContextRebuildMode;

function stringField(value: unknown, field: string): string | undefined {
  const candidate = record(value)?.[field];
  return typeof candidate === "string" ? candidate : undefined;
}

/** The strategy fields a checkpoint mark or a live event carried, outer first. */
function strategyFields(value: unknown): string[] {
  const outer = record(value);
  const mark = record(outer?.mark);
  return [outer?.strategy, mark?.strategy].filter(
    (strategy): strategy is string => typeof strategy === "string",
  );
}

/**
 * The strategy recorded with a checkpoint or carried by a live compaction
 * event, when one was recorded.
 *
 * It is read structurally: a checkpoint or event from a runtime that predates
 * the stamp carries none, and an absent strategy means an ordinary compaction.
 */
export function checkpointStrategy(
  value: unknown,
): ContextCheckpointStrategy | undefined {
  const strategy = strategyFields(value)[0];
  return strategy === "summary" ||
    strategy === "fresh_window" ||
    strategy === TASK_FLOW_STRATEGY ||
    strategy === CONTEXT_RESTORE_STRATEGY
    ? strategy
    : undefined;
}

/**
 * The rebuild projection a checkpoint mark, compaction event, or persisted
 * details object recorded, read structurally (`task_flow`, `message_flow`, or
 * the hybrid projection manual rebuilds now install). `undefined` when none
 * was recorded — legacy checkpoints keep their own reading in the display
 * helpers below; this never invents a default.
 */
export function checkpointRebuildMode(
  value: unknown,
): CheckpointRebuildMode | undefined {
  const outer = record(value);
  const candidates = [
    outer,
    record(outer?.mark),
    record(outer?.details),
    record(record(outer?.mark)?.details),
  ];
  for (const candidate of candidates) {
    const mode = stringField(candidate, "rebuildMode");
    if (mode === "task_flow" || mode === "message_flow" || mode === "hybrid") {
      return mode;
    }
  }
  // A future hybrid strategy name records the projection by itself.
  return strategyFields(value).includes("hybrid") ? "hybrid" : undefined;
}

/**
 * Whether a checkpoint mark or compaction event belongs to the manual-rebuild
 * family — a legacy `task_flow` rebuild or the hybrid rebuild that replaced
 * the manual mode choice. Hybrid is recognized by its recorded projection or
 * strategy so its events settle and render without any caller-chosen mode.
 */
export function isRebuildCompaction(value: unknown): boolean {
  return (
    strategyFields(value).includes(TASK_FLOW_STRATEGY) ||
    checkpointRebuildMode(value) === "hybrid"
  );
}

/**
 * Whether a checkpoint mark or compaction event is a manual rebuild. The
 * name is the legacy family name kept for existing readers; hybrid rebuilds
 * are the same family (see `isRebuildCompaction`).
 */
export function isTaskFlowCompaction(value: unknown): boolean {
  return isRebuildCompaction(value);
}

/** Whether a checkpoint mark or compaction event reverts a manual rebuild. */
export function isContextRestore(value: unknown): boolean {
  return strategyFields(value).includes(CONTEXT_RESTORE_STRATEGY);
}

/**
 * The legacy projections a stored checkpoint may have recorded.
 *
 * `task_flow` rebuilds the boundary from the whole task flow: the execution
 * process together with its responses. `message_flow` keeps the user messages
 * and the direct replies and omits the execution process. Manual rebuilds no
 * longer choose between them — every new manual request is the single hybrid
 * action and sends no mode — but checkpoints written under either legacy
 * projection keep their reading and their row label. The renderer renames the
 * type here so a reader of this module does not have to reach across packages.
 */
export type { ContextRebuildMode };

/**
 * Which projection a checkpoint installed, by the shared rule: a mark that
 * recorded none — including every checkpoint persisted before the mode existed
 * — is the default projection, never a guess at a newer one. Kept for legacy
 * readers; the rebuild row reads `checkpointRebuildMode` instead so a hybrid
 * checkpoint is never defaulted into a false legacy projection.
 */
export { contextRebuildMode };

/**
 * The deterministic counts a rebuilt checkpoint recorded, or `undefined` when
 * it recorded none. The mark carries only counts — never conversation text —
 * and every surface states the same numbers for the same checkpoint.
 */
export function contextRebuildStats(
  mark: ContextCompactionMark,
): TaskFlowStats | undefined {
  return isTaskFlowCompaction(mark) ? mark.taskFlow : undefined;
}

/** Whether two rebuilt checkpoints recorded the same counts. */
export function sameContextRebuildStats(
  previous: ContextCompactionMark,
  next: ContextCompactionMark,
): boolean {
  const left = contextRebuildStats(previous);
  const right = contextRebuildStats(next);
  if (!left || !right) return left === right;
  return (Object.keys(left) as (keyof TaskFlowStats)[]).every(
    (field) => left[field] === right[field],
  );
}

/**
 * The additive checkpoint metric the runtime records for the context that is
 * actually installed now. It is an estimate from the same token estimator as
 * the before/after request input, never a provider usage report.
 */
export type ContextRebuildMetric = {
  version: 1;
  beforeTokens: number;
  afterTokens: number;
  measurement: "estimate";
};

export type ContextRebuildEstimate = ContextRebuildMetric & {
  /** Checkpoint identity, so equal token counts from another mark are distinct. */
  markId: string;
  generation: number;
  /** Persisted request boundary the checkpoint was filed against. */
  boundaryMessageId: string;
  /** Rounded savings only when the checkpoint actually recorded a reduction. */
  savingsPercent?: number;
};

function positiveFinite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

/** Read the metric structurally: older records and malformed JSON have none. */
export function contextRebuildMetric(
  mark: ContextCompactionMark,
): ContextRebuildMetric | undefined {
  if (!isRebuildCompaction(mark) && !isContextRestore(mark)) {
    return undefined;
  }
  const value = record(mark)?.contextUsage;
  if (typeof value !== "object" || value === null) return undefined;
  const metric = value as Record<string, unknown>;
  if (metric.version !== 1 || metric.measurement !== "estimate") return undefined;
  const beforeTokens = positiveFinite(metric.beforeTokens);
  const afterTokens = positiveFinite(metric.afterTokens);
  if (!beforeTokens || !afterTokens) return undefined;
  return { version: 1, beforeTokens, afterTokens, measurement: "estimate" };
}

/** Whether two marks carry the same current-context metric. */
export function sameContextRebuildMetrics(
  previous: ContextCompactionMark,
  next: ContextCompactionMark,
): boolean {
  const left = contextRebuildMetric(previous);
  const right = contextRebuildMetric(next);
  if (!left || !right) return left === right;
  return (
    left.beforeTokens === right.beforeTokens &&
    left.afterTokens === right.afterTokens
  );
}

/**
 * Round the checkpoint's own before/after estimate to a whole percent. No
 * figure is invented for an old, malformed, equal, or worse metric.
 */
export function contextRebuildSavingsPercent(
  metric: ContextRebuildMetric,
): number | undefined {
  if (metric.beforeTokens <= metric.afterTokens) return undefined;
  const ratio = 1 - metric.afterTokens / metric.beforeTokens;
  return Math.max(0, Math.min(100, Math.round(ratio * 100)));
}

/**
 * The checkpoint whose estimate governs the current model request.
 *
 * A real compaction starts a new baseline and clears any earlier rebuild or
 * undo. A rebuild moves the current line; its undo installs the inverse record
 * that restores the previous context. Only the newest of those two families
 * may supply a figure, so a newer ordinary compaction can never leave an old
 * rebuild estimate shadowing the window it replaced.
 */
function currentCheckpointMark(
  marks: readonly ContextCompactionMark[] | undefined,
): ContextCompactionMark | undefined {
  let candidate: ContextCompactionMark | undefined;
  for (const mark of marks ?? []) {
    if (isRebuildCompaction(mark) || isContextRestore(mark)) {
      candidate = mark;
      continue;
    }
    candidate = undefined;
  }
  return candidate;
}

/**
 * Whether a provider measurement is newer than the checkpoint boundary.
 *
 * The boundary is the persisted message id the checkpoint was filed against.
 * When it is still in the visible window, a usage-bearing message at or before
 * that index predates the installed context and the estimate must win. When
 * the boundary has aged out of the window, every retained message is newer
 * than it, so a provider measurement may take over again; a stale metric can
 * never permanently shadow later usage just because it is still in the chain.
 */
function providerUsageAfterCheckpoint(
  messages: readonly UiMessage[],
  mark: ContextCompactionMark,
): boolean {
  let usageIndex = -1;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (!message.parentToolCallId && message.usage) {
      usageIndex = index;
      break;
    }
  }
  if (usageIndex < 0) return false;
  const boundaryIndex = messages.findIndex(
    (message) => message.id === mark.throughMessageId,
  );
  return boundaryIndex < 0 || usageIndex > boundaryIndex;
}

/** The estimate currently governing the composer ring and context panel. */
export function currentContextEstimate(
  messages: readonly UiMessage[] | undefined,
  marks: readonly ContextCompactionMark[] | undefined,
): ContextRebuildEstimate | undefined {
  const mark = currentCheckpointMark(marks);
  if (!mark || providerUsageAfterCheckpoint(messages ?? [], mark)) {
    return undefined;
  }
  const metric = contextRebuildMetric(mark);
  if (!metric) return undefined;
  return {
    ...metric,
    markId: mark.id,
    generation: checkpointGeneration(mark),
    boundaryMessageId: mark.throughMessageId,
    savingsPercent: contextRebuildSavingsPercent(metric),
  };
}

/**
 * The mark carrying a node of the shared lifecycle, or `undefined`.
 *
 * The shared lifecycle works on checkpoint identities; the renderer needs the
 * mark it received (counts, fallback, boundary) to draw anything, so it looks
 * the selected id back up in the chain it passed in.
 */
function markForNode<Mark extends ContextCompactionMark>(
  marks: readonly Mark[] | undefined,
  node: { id: string } | undefined,
): Mark | undefined {
  return node ? marks?.find((mark) => mark.id === node.id) : undefined;
}

/**
 * The rebuilt checkpoint currently in force, or `undefined` when a window
 * compaction or an undo removed it.
 *
 * The rules live in the shared `contextLifecycle`: one linear scan where a real
 * compaction resets and ends the line, a `task_flow` checkpoint moves the same
 * line rather than pushing a new one, and a `context_restore` inverse record
 * ends it. The inspector offers undo only while this mark exists, and the
 * transcript draws it as the rebuild row — one row, the same row, however many
 * rebuilds moved it.
 */
export function activeContextRebuildMark<Mark extends ContextCompactionMark>(
  marks: readonly Mark[] | undefined,
): Mark | undefined {
  return markForNode(marks, activeTaskFlowRebuild(marks));
}

/** Whether one undo would find a rebuild in force for this session. */
export function canUndoContextRebuild(
  marks: readonly ContextCompactionMark[] | undefined,
): boolean {
  return sharedCanUndoContextRebuild(marks);
}

/**
 * The newest real compaction checkpoint, or `undefined` when the session has
 * never compacted normally.
 *
 * This is the baseline the shared lifecycle selects, the checkpoint a rebuild
 * projects from and an undo returns to, and the one whose occupancy the
 * inspector reports. A rebuild and its inverse are operations over that
 * baseline, not compactions of it, so neither replaces this mark.
 */
export function latestWindowCompactionMark<Mark extends ContextCompactionMark>(
  marks: readonly Mark[] | undefined,
): Mark | undefined {
  return markForNode(marks, contextLifecycle(marks).baseline);
}

/**
 * The marks the transcript projection draws.
 *
 * The store keeps every installed checkpoint, oldest first, so the context
 * inspector — and any later reader — still sees the whole chain. The transcript
 * shows ordinary compaction history exactly as before, but only the single
 * rebuild currently in force: repeated rebuilds move the same line, one marker
 * is all that line ever draws, and a rebuild that a later compaction or undo
 * ended must stop reading as the context in force. Inverse `context_restore`
 * records are never rows of their own — they only end the active marker — so
 * they are dropped even when no rebuild remains.
 */
export function projectableCompactionMarks<Mark extends ContextCompactionMark>(
  marks: readonly Mark[],
): readonly Mark[] {
  const active = activeContextRebuildMark(marks);
  return marks.filter((mark) => {
    if (isContextRestore(mark)) return false;
    if (isTaskFlowCompaction(mark)) return mark === active;
    return true;
  });
}

/**
 * Whether a session can have its context rebuilt from its own task flow.
 *
 * A rebuild is a host-side checkpoint install, so it needs the same prompt
 * permission that starting a turn needs: a pi-native session is a read-only
 * projection of someone else's transcript, and a remote session is allowed
 * only when its advertised capabilities include `canPrompt`. An empty
 * transcript has nothing behind the boundary to project.
 */
export type ContextRebuildAvailability = "available" | "unsupported" | "empty";

export function contextRebuildAvailability(
  session: Pick<SessionSummary, "id" | "source" | "capabilities"> | undefined,
  sessionId: string | undefined,
  hasMessages: boolean,
): ContextRebuildAvailability {
  if (!sessionId) return "unsupported";
  const view = session ?? { id: sessionId };
  if (view.source === "pi-native") return "unsupported";
  if (!sessionAllows(view, "canPrompt")) return "unsupported";
  return hasMessages ? "available" : "empty";
}

/** The user-invoked context operation a pending record belongs to. */
export type ContextOperation = "rebuild" | "undo";

/** A context operation the runtime accepted but has not reported an outcome for. */
export type ContextRebuildPending = {
  /**
   * Renderer request identity. A reply that arrives after this entry was
   * replaced or settled belongs to an older request and is ignored.
   */
  requestId: number;
  /** Which operation this record waits on: a rebuild or its undo. */
  operation: ContextOperation;
  /** Accepted and waiting for a safe boundary, or the operation is applying. */
  phase: "queued" | "applying";
  /**
   * The compaction itself put the session into the running state, so its
   * outcome releases it again. False when the operation lands inside a running
   * turn, whose own lifecycle owns that state.
   */
  ownsRun?: boolean;
};

export type ContextRebuildPendingMap = Record<string, ContextRebuildPending>;

/** The pending operation for one session, if any. */
export function pendingContextOperation(
  pending: ContextRebuildPendingMap | undefined,
  sessionId: string | undefined,
): ContextRebuildPending | undefined {
  return sessionId ? pending?.[sessionId] : undefined;
}

/**
 * The family whose `compaction_end` settles one pending operation.
 *
 * Only the matching family settles it: an ordinary summary compaction finishing
 * beside a queued rebuild or undo is a different request and leaves the record
 * waiting, and a rebuild must never be settled by the undo's inverse record.
 * Manual rebuilds carry no caller mode any more, so the rebuild family is
 * recognized structurally (legacy `task_flow` or the hybrid projection)
 * rather than matched against a requested mode or a single strategy string.
 */
function operationFamilyMatches(
  event: unknown,
  operation: ContextOperation,
): boolean {
  return operation === "undo" ? isContextRestore(event) : isRebuildCompaction(event);
}

export type ContextRebuildOutcome = "completed" | "failed";

/**
 * The outcome one agent event reports for the pending operation of its session,
 * or `undefined` when the event is not that request's settlement.
 */
export function contextOperationOutcome(
  event: unknown,
  operation: ContextOperation,
): ContextRebuildOutcome | undefined {
  const fields = record(event);
  if (!fields || fields.type !== "compaction_end") return undefined;
  if (!operationFamilyMatches(event, operation)) {
    return undefined;
  }
  return fields.ok === true ? "completed" : "failed";
}

/**
 * Whether one agent event starts the pending operation's compaction.
 *
 * The start event is only emitted when the operation actually runs at its safe
 * boundary, so this is the queued -> applying transition; the reply to the
 * request itself never means the operation began.
 */
export function startsContextOperation(
  event: unknown,
  pending: ContextRebuildPending | undefined,
): boolean {
  const fields = record(event);
  if (!pending || fields?.type !== "compaction_start") return false;
  return operationFamilyMatches(event, pending.operation);
}
