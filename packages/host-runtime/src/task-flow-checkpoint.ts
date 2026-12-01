import { compactionRecordId } from "@pi-desktop/shared";

/** The checkpoint strategy a manual task-context rebuild installs. */
export const TASK_FLOW_STRATEGY = "task_flow" as const;
/** The checkpoint strategy an undoing rebuild installs (the rebuild's inverse). */
export const CONTEXT_RESTORE_STRATEGY = "context_restore" as const;

/**
 * The durable identity of the newest checkpoint the given strategy installed,
 * when the installed checkpoint is one.
 *
 * A manual rebuild and its undo are queued and installed by the runtime at its
 * own safe boundary, so the request's answer reports admission only.
 * Recovering from an uncertain transport deadline is therefore the one place
 * this id matters: a changed checkpoint of the expected strategy is evidence
 * that the queued request applied, while an ordinary manual compaction or an
 * automatic checkpoint must never be mistaken for it. The strategy rides
 * inside the checkpoint's opaque `details`, which host-core persists verbatim,
 * so no record schema changes for the distinction.
 */
function checkpointIdForStrategy(session: unknown, strategy: string): string | null {
  const recordId = compactionRecordId(session);
  if (!recordId) return null;
  const details = (session as { compaction?: { details?: unknown } }).compaction?.details;
  if (typeof details !== "object" || details === null) return null;
  return (details as { strategy?: unknown }).strategy === strategy
    ? recordId
    : null;
}

/** The newest task-flow rebuild checkpoint, or `null` when it is not one. */
export function taskFlowCheckpointId(session: unknown): string | null {
  return checkpointIdForStrategy(session, TASK_FLOW_STRATEGY);
}

/** The newest rebuild-undo checkpoint, or `null` when it is not one. */
export function contextRestoreCheckpointId(session: unknown): string | null {
  return checkpointIdForStrategy(session, CONTEXT_RESTORE_STRATEGY);
}
