import type {
  ContextCompactionMark,
  ContextCompactionStrategy,
  SessionSummary,
  TaskFlowStats,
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

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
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
): ContextCompactionStrategy | undefined {
  const strategy = record(value)?.strategy;
  return strategy === "summary" ||
    strategy === "fresh_window" ||
    strategy === "task_flow"
    ? strategy
    : undefined;
}

/** Whether a checkpoint mark or compaction event is a task-flow rebuild. */
export function isTaskFlowCompaction(value: unknown): boolean {
  return checkpointStrategy(value) === TASK_FLOW_STRATEGY;
}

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
 * The marks the transcript projection draws.
 *
 * The store keeps every installed checkpoint, oldest first, so the context
 * inspector — and any later reader — still sees the whole chain. The transcript
 * shows ordinary compaction history exactly as before, but only the newest
 * rebuilt checkpoint: successive rebuilds describe the same earlier region, and
 * stacking one marker per rebuild adds nothing the newest one does not state.
 */
export function projectableCompactionMarks(
  marks: readonly ContextCompactionMark[],
): readonly ContextCompactionMark[] {
  let newestTaskFlow = -1;
  for (let index = 0; index < marks.length; index += 1) {
    if (isTaskFlowCompaction(marks[index])) newestTaskFlow = index;
  }
  if (newestTaskFlow < 0) return marks;
  return marks.filter(
    (mark, index) => index === newestTaskFlow || !isTaskFlowCompaction(mark),
  );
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

/** A rebuild the runtime accepted but has not reported an outcome for yet. */
export type ContextRebuildPending = {
  /**
   * Renderer request identity. A reply that arrives after this entry was
   * replaced or settled belongs to an older request and is ignored.
   */
  requestId: number;
  /** Accepted and waiting for a safe boundary, or the rebuild is applying. */
  phase: "queued" | "applying";
  /**
   * The compaction itself put the session into the running state, so its
   * outcome releases it again. False when the rebuild lands inside a running
   * turn, whose own lifecycle owns that state.
   */
  ownsRun?: boolean;
};

export type ContextRebuildPendingMap = Record<string, ContextRebuildPending>;

/** The pending request for one session, if any. */
export function pendingContextRebuild(
  pending: ContextRebuildPendingMap | undefined,
  sessionId: string | undefined,
): ContextRebuildPending | undefined {
  return sessionId ? pending?.[sessionId] : undefined;
}

export type ContextRebuildOutcome = "completed" | "failed";

/**
 * The outcome one agent event reports for the pending rebuild of its session,
 * or `undefined` when the event is not that request's settlement.
 *
 * Only the task-flow family settles a rebuild. The runtime stamps its strategy
 * on every start, end, and failure event, so an ordinary compaction finishing
 * beside a queued rebuild never clears it — a plain `manual` compaction is a
 * different request, and treating its completion as this one's would report a
 * success the rebuild has not reached.
 */
export function contextRebuildOutcome(
  event: unknown,
): ContextRebuildOutcome | undefined {
  const fields = record(event);
  if (!fields || fields.type !== "compaction_end") return undefined;
  if (!isTaskFlowCompaction(event)) return undefined;
  return fields.ok === true ? "completed" : "failed";
}

/**
 * Whether one agent event starts the pending rebuild's compaction.
 *
 * The start event is only emitted when the rebuild actually runs at its safe
 * boundary, so this is the queued -> applying transition; the reply to the
 * request itself never means the rebuild began.
 */
export function startsContextRebuild(
  event: unknown,
  pending: ContextRebuildPending | undefined,
): boolean {
  const fields = record(event);
  if (!pending || fields?.type !== "compaction_start") return false;
  return isTaskFlowCompaction(event);
}
