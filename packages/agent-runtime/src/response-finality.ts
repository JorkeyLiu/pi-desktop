/**
 * Durable assistant-response finality: the birth stamp, the real-end
 * promotion rule, and the frame/row mirror that keeps a live transcript and
 * a restored one in agreement.
 *
 * Every assistant row a current writer persists is born `non_final` — at its
 * first `message_end` the execution may still retry, rerun, continue
 * automatically, call tools, or die, so nothing about a settled bubble alone
 * proves it was the response. Only the runtime's terminal boundary, reached
 * with every suppression and continuation gate behind it, may promote that
 * same row to `final`, and only when the row still is the trailing,
 * positively settled answer: complete, carrying text, no error, and the
 * provider stopped normally (`stopReason: "stop"` — never `length`,
 * `toolUse`, `error`, `aborted`, `pending`, or `deferred`). The field rides
 * on the message itself, so forks and revisions carry it with the row and
 * no global "final message" reference can drift from the transcript.
 *
 * Absent stays absent: legacy rows are never upgraded by a read, and a
 * missing field is distinct from both explicit states. Promotion is a
 * metadata-only transition (`non_final` -> `final`, every other field
 * byte-identical), which is what lets the host apply it file-first without
 * renumbering the row or invalidating a checkpoint filed against the same
 * content — the explicit states digest differently by design, so a capture
 * taken after promotion names `final` and one taken before names
 * `non_final`, and neither silently validates as the other.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ResponseFinality, UiMessage } from "@pi-desktop/shared";

/** The internal frame equivalent of `UiMessage.responseFinality`. */
export type FinalityAgentMessage = AgentMessage & {
  responseFinality?: ResponseFinality;
};

/**
 * The last settled assistant row of a run, as the promotion decision reads
 * it: the row itself, the provider stop reason its frame ended with (kept
 * off the durable row — promotion encodes the outcome), and whether tool
 * activity has retired it since it settled.
 */
export type FinalityCandidate = {
  row: UiMessage;
  stopReason?: string;
  activityAfter: boolean;
};

/**
 * Whether a settled assistant row may be promoted at the real end of
 * execution. Pure and row-local: run-level facts (suppression flags,
 * cancellation, a pending mutation termination) are the caller's guards and
 * arrive already applied to the candidate it hands over.
 */
export function isFinalEligibleAssistant(candidate: FinalityCandidate): boolean {
  const { row } = candidate;
  return (
    row.role === "assistant" &&
    row.responseFinality === "non_final" &&
    row.status === "complete" &&
    row.error === undefined &&
    row.isError !== true &&
    typeof row.content === "string" &&
    row.content.trim() !== "" &&
    candidate.stopReason === "stop" &&
    !candidate.activityAfter
  );
}

/**
 * The promoted row: the candidate byte-identical except for the finality
 * field, or `undefined` when the candidate is not eligible. Always a copy —
 * the settled row object is never mutated, because the same object may
 * already be queued on the host's persistence path as `non_final`.
 */
export function promotedFinalRow(candidate: FinalityCandidate): UiMessage | undefined {
  if (!isFinalEligibleAssistant(candidate)) return undefined;
  return { ...candidate.row, responseFinality: "final" };
}

/**
 * Carry a row's finality onto its agent frame when the frame does not hold
 * it yet. A copy, never a mutation: frames belong to pi's loop, and a
 * restored frame is built fresh from the row. Legacy rows (no field) leave
 * the frame untouched.
 */
export function withResponseFinality<T extends AgentMessage>(
  frame: T,
  row: Pick<UiMessage, "responseFinality">,
): T {
  if (row.responseFinality === undefined) return frame;
  if ((frame as FinalityAgentMessage).responseFinality === row.responseFinality) return frame;
  return { ...frame, responseFinality: row.responseFinality } as T;
}
