/**
 * Pure transcript helpers for user-origin `Task` rows (no React, no IPC).
 *
 * A direct user continuation of a delegate was retired: a child's conversation
 * transcripts written by earlier app versions still carry the marker such a
 * continuation wrote, so the renderer keeps recognizing it and renders the row
 * as history instead of a parent `Task` call.
 */

/**
 * Whether a recorded `Task` row is a user-origin continuation marker: an
 * earlier app version sent that continuation directly from the delegate tab
 * (`toolArgs.source === "user"` with a `resume` target).
 *
 * This is input provenance, not ownership. The child it started is an ordinary
 * child of its session: it appears in status, TaskList, TaskWait and result
 * history like any other run. Historical rows may carry a retired
 * `details.delivery` field; it is ignored.
 */
export function isUserOriginTaskMarker(input: { toolArgs?: unknown }): boolean {
  const args = input.toolArgs;
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const record = args as { source?: unknown; resume?: unknown };
  return (
    record.source === "user" &&
    typeof record.resume === "string" &&
    record.resume.trim().length > 0
  );
}
