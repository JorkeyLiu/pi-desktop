import type {
  ContextCompactionFallback,
  ContextCompactionMark,
  ContextCompactionRecord,
  ContextCompactionStrategy,
  ContextRebuildMode,
  TaskFlowStats,
  ContextUsageEstimate,
} from "./types.js";
import { mainHandoffCheckpointDetails } from "./main-self-handoff.js";

/**
 * Identity of the checkpoint governing a session's next model request, or
 * `null` when the session has never compacted. A host that lost the reply to a
 * manual compaction compares it before and after the call: the sidecar persists
 * its checkpoint through host-core regardless, so a missing reply is not
 * evidence that the compaction failed (issue #795).
 */
export function compactionRecordId(session: unknown): string | null {
  if (typeof session !== "object" || session === null) return null;
  const compaction = (session as { compaction?: unknown }).compaction;
  if (typeof compaction !== "object" || compaction === null) return null;
  const id = (compaction as { id?: unknown }).id;
  return typeof id === "string" ? id : null;
}

/**
 * The generation counter rides inside the checkpoint's opaque `details` value:
 * the host persists that field verbatim, so it survives the transcript round
 * trip without a record schema change.
 */
export function checkpointGeneration(details: unknown): number {
  const value = (details as { generation?: unknown } | null | undefined)
    ?.generation;
  return typeof value === "number" && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : 1;
}

/** Same four-characters-per-token heuristic the runtime uses for estimates. */
export function estimateSummaryTokens(summary: string): number {
  return Math.ceil(summary.length / 4);
}

/**
 * Which compaction family wrote this checkpoint.
 *
 * Records written before the strategy was stamped into `details` carry no
 * marker at all; they were all model summaries, so `summary` is the tolerant
 * default rather than a guess about a newer family.
 */
export function contextCompactionStrategy(
  details: unknown,
): ContextCompactionStrategy {
  const value = (details as { strategy?: unknown } | null | undefined)?.strategy;
  return value === "fresh_window" ||
    value === "task_flow" ||
    value === "context_restore"
    ? value
    : "summary";
}

/**
 * The projection a rebuild request or checkpoint means when it names none.
 *
 * A request that omits the mode asked for the original rebuild, and a
 * checkpoint persisted before the mode existed was written by it. Both read
 * as `task_flow`, so old requests, old records, and an older host keep their
 * exact behavior. This default is a *decode* default for historical records;
 * it is never what a new manual rebuild installs (see
 * {@link MANUAL_CONTEXT_REBUILD_MODE}).
 */
export const DEFAULT_CONTEXT_REBUILD_MODE: ContextRebuildMode = "task_flow";

/**
 * The single projection every new manual rebuild installs. A request may
 * still carry an old mode (`task_flow` / `message_flow`) or none for source
 * compatibility; that selection is ignored for new manual requests and this
 * mode is installed instead. The installed checkpoint records `hybrid`
 * truthfully (same `task_flow` strategy family, same retained tail shape),
 * while records naming the old modes keep decoding as themselves.
 */
export const MANUAL_CONTEXT_REBUILD_MODE: ContextRebuildMode = "hybrid";

/** Whether a value from untrusted input is a known rebuild projection. */
export function isContextRebuildMode(
  value: unknown,
): value is ContextRebuildMode {
  return value === "task_flow" || value === "message_flow" || value === "hybrid";
}

/**
 * The transcript window a rebuild mode acquires rows through. Only the
 * replayable provider view (`task_flow`) is filtered; every other mode —
 * the legacy `message_flow` and the manual `hybrid` — must also see the
 * visible-only rows (failed/aborted settles) provider replay dropped, so
 * acquisition never loses evidence the projection has to classify.
 */
export function rebuildWindowMode(
  mode: ContextRebuildMode,
): "task_flow" | "message_flow" {
  return mode === "task_flow" ? "task_flow" : "message_flow";
}

/**
 * Which projection a rebuild checkpoint installed, read from the opaque
 * `details` the host persists verbatim. Every record that recorded nothing,
 * or recorded a value this build does not know, reads as the default mode
 * instead of guessing that a newer projection produced it.
 */
export function contextRebuildMode(details: unknown): ContextRebuildMode {
  const value = (details as { rebuildMode?: unknown } | null | undefined)
    ?.rebuildMode;
  return isContextRebuildMode(value) ? value : DEFAULT_CONTEXT_REBUILD_MODE;
}

/** Whether the checkpoint's summary came from the model. */
export function checkpointSummarized(details: unknown): boolean {
  return contextCompactionStrategy(details) === "summary";
}

const TASK_FLOW_COUNT_FIELDS = [
  "sourceMessages",
  "projectedMessages",
  "preservedUsers",
  "preservedAssistants",
  "droppedThinking",
  "toolReceipts",
  "hostedSearchReceipts",
  "delegations",
  "skillCalls",
  "askToolCalls",
  "todoWrites",
  "droppedMessages",
  "truncatedReceipts",
] as const;
/**
 * The deterministic rebuild counts of a `task_flow` checkpoint, or `undefined`
 * for any other record. Validation is structural because `details` comes back
 * from the host as opaque JSON, and a malformed value must not reach the UI as
 * a stats object.
 */
export function taskFlowStats(details: unknown): TaskFlowStats | undefined {
  const value = (details as { taskFlow?: unknown } | null | undefined)?.taskFlow;
  if (typeof value !== "object" || value === null) return undefined;
  const stats = value as Record<string, unknown>;
  if (stats.version !== 1) return undefined;
  for (const field of TASK_FLOW_COUNT_FIELDS) {
    const count = stats[field];
    if (typeof count !== "number" || !Number.isFinite(count) || count < 0) {
      return undefined;
    }
  }
  return value as TaskFlowStats;
}

/**
 * Before/after model-input context estimates of one checkpoint, read from the
 * opaque details the host persists verbatim. A missing or malformed value is
 * reported as absent: older checkpoints never carried this metric, and a
 * renderer must not turn that into a fabricated 0 or 0%.
 */
export function contextUsageEstimate(
  details: unknown,
): ContextUsageEstimate | undefined {
  const value = (details as { contextUsage?: unknown } | null | undefined)
    ?.contextUsage;
  if (typeof value !== "object" || value === null) return undefined;
  const usage = value as Record<string, unknown>;
  if (usage.version !== 1 || usage.measurement !== "estimate") return undefined;
  for (const field of ["beforeTokens", "afterTokens"] as const) {
    const tokens = usage[field];
    if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0) {
      return undefined;
    }
  }
  return value as ContextUsageEstimate;
}

/**
 * Whether the checkpoint is the retained-tail recovery written after summary
 * generation failed (ADR 0049). Its `summary` is a carried-forward earlier
 * summary plus a fixed recovery notice, never a fresh model summary.
 */
export function checkpointFallback(
  details: unknown,
): ContextCompactionFallback | undefined {
  const value = (details as { fallback?: unknown } | null | undefined)?.fallback;
  return value === "retained_tail" ? value : undefined;
}

/** A structured canonical position off the wire, or `undefined` when malformed. */
function validCanonicalPosition(value: unknown): { anchor: number; local: number } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { anchor, local } = value as { anchor?: unknown; local?: unknown };
  return typeof anchor === "number" &&
    Number.isSafeInteger(anchor) &&
    anchor > 0 &&
    typeof local === "number" &&
    Number.isSafeInteger(local) &&
    local >= 0
    ? { anchor, local }
    : undefined;
}

export function contextCompactionMark(
  record: ContextCompactionRecord,
): ContextCompactionMark {
  const fallback = checkpointFallback(record.details);
  const strategy = contextCompactionStrategy(record.details);
  const taskFlow = strategy === "task_flow" ? taskFlowStats(record.details) : undefined;
  const rebuildMode =
    strategy === "task_flow" ? contextRebuildMode(record.details) : undefined;
  const undoOf = strategy === "context_restore" ? checkpointUndoOf(record.details) : undefined;
  const contextUsage = contextUsageEstimate(record.details);
  // A main self-handoff install is a message-flow rebuild whose details
  // carry the durable `{version: 1, generation}` identity. Project it only
  // when that record is effective (`mainHandoffCheckpointDetails` is the
  // one structural validator, legacy `text` included): an ordinary
  // rebuild has no such record, and an undo restore never does, so neither
  // is ever relabelled a handoff. Identity only — a legacy record's body
  // text is accepted by the validator and deliberately not projected.
  const mainHandoff =
    strategy === "task_flow" ? mainHandoffCheckpointDetails(record.details) : undefined;
  return {
    id: record.id,
    throughMessageId: record.throughMessageId,
    generation: checkpointGeneration(record.details),
    summaryTokens: estimateSummaryTokens(record.summary ?? ""),
    summarized: checkpointSummarized(record.details),
    strategy,
    ...(taskFlow ? { taskFlow } : {}),
    ...(rebuildMode ? { rebuildMode } : {}),
    ...(undoOf ? { undoOf } : {}),
    ...(contextUsage ? { contextUsage } : {}),
    ...(mainHandoff ? { mainHandoff } : {}),
    ...(fallback ? { fallback } : {}),
    ...(typeof record.throughCoord === "number" && Number.isFinite(record.throughCoord)
      ? { throughCoord: record.throughCoord }
      : {}),
    ...(validCanonicalPosition(record.throughPosition)
      ? { throughPosition: validCanonicalPosition(record.throughPosition) }
      : {}),
    // The logical anchor rides only when the record carries a distinct
    // logical id; its coordinates are host-stamped projections of that id.
    ...(typeof record.logicalThroughMessageId === "string" && record.logicalThroughMessageId
      ? { logicalThroughMessageId: record.logicalThroughMessageId }
      : {}),
    ...(typeof record.logicalThroughMessageId === "string" &&
    record.logicalThroughMessageId &&
    typeof record.logicalThroughCoord === "number" &&
    Number.isFinite(record.logicalThroughCoord)
      ? { logicalThroughCoord: record.logicalThroughCoord }
      : {}),
    ...(typeof record.logicalThroughMessageId === "string" && record.logicalThroughMessageId
      ? validCanonicalPosition(record.logicalThroughPosition)
        ? { logicalThroughPosition: validCanonicalPosition(record.logicalThroughPosition) }
        : {}
      : {}),
  };
}

/**
 * `context_restore` only: the rebuild record this inverse checkpoint reverted.
 * Audit metadata; the restore target itself is always the latest real
 * compaction, so nothing depends on this id.
 */
export function checkpointUndoOf(details: unknown): string | undefined {
  const value = (details as { undoOf?: unknown } | null | undefined)?.undoOf;
  return typeof value === "string" && value ? value : undefined;
}
