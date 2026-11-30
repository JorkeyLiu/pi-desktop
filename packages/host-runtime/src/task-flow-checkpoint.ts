import { compactionRecordId } from "@pi-desktop/shared";

/**
 * The durable identity of the newest task-flow checkpoint, when the installed
 * checkpoint is one.
 *
 * A manual rebuild is queued and installed by the runtime at its own safe
 * boundary, so the request's answer reports admission only. Recovering from an
 * uncertain transport deadline is therefore the one place this id matters: a
 * changed id is evidence that the queued rebuild applied, while an ordinary
 * manual compaction or an automatic checkpoint must never be mistaken for it.
 * The strategy rides inside the checkpoint's opaque `details`, which host-core
 * persists verbatim, so no record schema changes for the distinction.
 */
export function taskFlowCheckpointId(session: unknown): string | null {
  const recordId = compactionRecordId(session);
  if (!recordId) return null;
  const details = (session as { compaction?: { details?: unknown } }).compaction?.details;
  if (typeof details !== "object" || details === null) return null;
  return (details as { strategy?: unknown }).strategy === "task_flow"
    ? recordId
    : null;
}
