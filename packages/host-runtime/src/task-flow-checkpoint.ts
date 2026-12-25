import {
  compactionRecordId,
  contextRebuildMode,
  DEFAULT_CONTEXT_REBUILD_MODE,
  type ContextRebuildMode,
} from "@pi-desktop/shared";

/** The checkpoint strategy a manual task-context rebuild installs. */
export const TASK_FLOW_STRATEGY = "task_flow" as const;
/** The checkpoint strategy an undoing rebuild installs (the rebuild's inverse). */
export const CONTEXT_RESTORE_STRATEGY = "context_restore" as const;

/**
 * The durable identity of the newest checkpoint the given strategy installed,
 * together with its opaque `details`, when the installed checkpoint is one.
 *
 * A manual rebuild and its undo are queued and installed by the runtime at its
 * own safe boundary, so the request's answer reports admission only.
 * Recovering from an uncertain transport deadline is therefore the one place
 * this identity matters: a changed checkpoint of the expected strategy is
 * evidence that the queued request applied, while an ordinary manual
 * compaction or an automatic checkpoint must never be mistaken for it. The
 * strategy rides inside the checkpoint's opaque `details`, which host-core
 * persists verbatim, so no record schema changes for the distinction.
 */
/**
 * The narrow checkpoint `session.getContextState` serves, either on its own
 * or as the `checkpoint` field of that answer: `{ id, strategy?,
 * rebuildMode? }` lifted from the record's `details`, with no summary or
 * retained tail. A direct candidate must carry `strategy` or `rebuildMode`
 * so a plain session header (which also has an `id`) is never mistaken for
 * a checkpoint.
 */
function narrowCheckpoint(
  value: unknown,
): { id: string; details: Record<string, unknown> } | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  const viaField = "checkpoint" in record;
  const inner = viaField ? record.checkpoint : record;
  if (typeof inner !== "object" || inner === null) return null;
  const candidate = inner as Record<string, unknown>;
  if (typeof candidate.id !== "string" || !candidate.id) return null;
  if (!viaField && !("strategy" in candidate) && !("rebuildMode" in candidate)) return null;
  return {
    id: candidate.id,
    details: { strategy: candidate.strategy, rebuildMode: candidate.rebuildMode },
  };
}

function checkpointForStrategy(
  session: unknown,
  strategy: string,
): { id: string; details: Record<string, unknown> } | null {
  const recordId = compactionRecordId(session);
  if (recordId) {
    const details = (session as { compaction?: { details?: unknown } }).compaction?.details;
    if (typeof details !== "object" || details === null) return null;
    const record = details as Record<string, unknown>;
    return record.strategy === strategy ? { id: recordId, details: record } : null;
  }
  const narrow = narrowCheckpoint(session);
  return narrow?.details.strategy === strategy ? narrow : null;
}

/**
 * The newest rebuild checkpoint of the requested mode, or `null` when the
 * installed checkpoint is not one.
 *
 * A rebuild and its undo share one checkpoint strategy; the projection inside
 * it is recorded in `details.rebuildMode` and read through the shared
 * normalizer, so a record that named no mode — or one this build does not
 * know — reads as the durable default instead of being promoted into a
 * projection it never declared.
 *
 * The mode is part of the identity: a checkpoint the same strategy installed
 * for another projection is not evidence that this request applied, so a
 * `message_flow` request never reconciles against the `task_flow` checkpoint
 * that was already on disk.
 */
export function taskFlowCheckpointId(
  session: unknown,
  mode: ContextRebuildMode = DEFAULT_CONTEXT_REBUILD_MODE,
): string | null {
  const checkpoint = checkpointForStrategy(session, TASK_FLOW_STRATEGY);
  if (!checkpoint) return null;
  return contextRebuildMode(checkpoint.details) === mode ? checkpoint.id : null;
}

/** The newest rebuild-undo checkpoint, or `null` when it is not one. */
export function contextRestoreCheckpointId(session: unknown): string | null {
  return checkpointForStrategy(session, CONTEXT_RESTORE_STRATEGY)?.id ?? null;
}
