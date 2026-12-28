import {
  isDelegationHandoffCheckpoint,
  isValidHandoffTriggerSnapshot,
  mainHandoffCheckpointDetails,
  type ContextCompactionMark,
  type DelegationHandoffCheckpoint,
  type HandoffActivityStatus,
  type SessionHandoffSummary,
  type UiMessage,
} from "@pi-desktop/shared";
import { isDelegationStartTool } from "./tool-display";
import { delegationIdForMessage } from "./subagent-panel";
import { toolResultPayload } from "./tool-presentation";

/**
 * Pure validation and reduction for handoff visibility.
 *
 * Everything here is structural over untrusted wire/durable values: a frame,
 * mark, checkpoint, or summary that does not prove its identity is dropped,
 * never repaired into a plausible one. The renderer must not fabricate a
 * handoff row, generation, anchor, or summary body the data did not state.
 */

/** The validated main-handoff identity a mark carries, if it is a main handoff. */
export function mainHandoffOf(
  value: unknown,
): { version: 1; generation: number } | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  // A mark may carry the projected identity directly; a record details
  // object carries it nested. Both go through the one shared validator,
  // which also rejects a blank legacy `text` body.
  const direct = mainHandoffCheckpointDetails({
    mainHandoff: candidate.mainHandoff,
  });
  if (direct) return direct;
  return mainHandoffCheckpointDetails(candidate);
}

/** Whether this mark is an installed main-session handoff checkpoint. */
export function isMainHandoffMark(mark: ContextCompactionMark): boolean {
  // Main handoffs ride the task_flow strategy family (their rebuildMode is
  // the runtime's message_flow projection), so strategy alone must never
  // be the test — only the validated mainHandoff identity distinguishes
  // them, and it takes precedence over rebuildMode.
  if (mark.strategy !== "task_flow") return false;
  return mainHandoffOf(mark) !== undefined;
}

/** Whether a lazy summary read exactly answers the identity that was asked. */
export function isExactHandoffSummary(
  result: unknown,
  request: {
    checkpointId: string;
    generation: number;
    throughMessageId: string;
  },
): result is SessionHandoffSummary {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const summary = result as Record<string, unknown>;
  return (
    summary.checkpointId === request.checkpointId &&
    summary.generation === request.generation &&
    summary.throughMessageId === request.throughMessageId &&
    typeof summary.text === "string" &&
    summary.text.trim().length > 0
  );
}

const HANDOFF_PHASES = new Set(["generating", "retrying", "completed", "cancelled", "failed"]);
const HANDOFF_DISPOSITIONS = new Set(["installed", "failed", "cancelled", "stale", "disposed"]);
const TERMINAL_PHASES = new Set(["completed", "cancelled", "failed"]);

function isSafeCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}
/**
 * The optional trigger snapshot a frame may carry, named from the shared
 * status type (no second field definition): the resolved token threshold
 * that fired the attempt, the estimated next-request context at the
 * decision boundary, and the latest real provider measurement behind
 * that estimate. Each field is independently omittable (a non-token
 * trigger has no threshold; an unanchored estimate has no measurement).
 * The three are raw component readouts, frozen at the decision boundary
 * for the life of one operation — the renderer never sums or reconciles
 * them against each other.
 */
export type HandoffActivityTriggerSnapshot = Pick<
  HandoffActivityStatus,
  "thresholdTokens" | "estimatedContextTokens" | "latestMeasuredContextTokens"
>;

/**
 * The validated trigger snapshot of one status, or `undefined` when the
 * status carries no snapshot fields — or when the shared snapshot check
 * rejects a present field. A status built without going through
 * `parseHandoffActivityStatus` gets the same treatment here, so the row
 * never renders an unvalidated figure.
 */
export function handoffActivityTriggerSnapshot(
  status: HandoffActivityTriggerSnapshot,
): HandoffActivityTriggerSnapshot | undefined {
  if (!isValidHandoffTriggerSnapshot(status)) return undefined;
  const { thresholdTokens, estimatedContextTokens, latestMeasuredContextTokens } = status;
  if (
    thresholdTokens === undefined &&
    estimatedContextTokens === undefined &&
    latestMeasuredContextTokens === undefined
  ) {
    return undefined;
  }
  return {
    ...(thresholdTokens !== undefined ? { thresholdTokens } : {}),
    ...(estimatedContextTokens !== undefined ? { estimatedContextTokens } : {}),
    ...(latestMeasuredContextTokens !== undefined ? { latestMeasuredContextTokens } : {}),
  };
}

function sameTriggerSnapshot(
  a: HandoffActivityTriggerSnapshot,
  b: HandoffActivityTriggerSnapshot,
): boolean {
  return (
    a.thresholdTokens === b.thresholdTokens &&
    a.estimatedContextTokens === b.estimatedContextTokens &&
    a.latestMeasuredContextTokens === b.latestMeasuredContextTokens
  );
}

/**
 * Structural validation of one live handoff activity frame. Anything
 * malformed is rejected whole: an attempt counter, timestamp, or phase
 * the UI cannot state truthfully is worse than no activity row at all.
 */
export function parseHandoffActivityStatus(
  value: unknown,
): HandoffActivityStatus | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const s = value as Record<string, unknown>;
  if (typeof s.operationId !== "string" || !s.operationId.trim()) return undefined;
  if (s.owner !== "main" && s.owner !== "delegate") return undefined;
  if (typeof s.phase !== "string" || !HANDOFF_PHASES.has(s.phase)) return undefined;
  if (!isSafeCount(s.generation) || !isSafeCount(s.attempt) || !isSafeCount(s.maxAttempts)) {
    return undefined;
  }
  if (s.attempt > s.maxAttempts) return undefined;
  if (typeof s.startedAt !== "number" || !Number.isFinite(s.startedAt) || s.startedAt < 0) {
    return undefined;
  }
  if (typeof s.continued !== "boolean") return undefined;
  const terminal = TERMINAL_PHASES.has(s.phase);
  if (terminal) {
    if (typeof s.disposition !== "string" || !HANDOFF_DISPOSITIONS.has(s.disposition)) {
      return undefined;
    }
    if (
      typeof s.endedAt !== "number" ||
      !Number.isFinite(s.endedAt) ||
      s.endedAt < s.startedAt
    ) {
      return undefined;
    }
    // Truthful continuation: only an installed completion continues the run.
    if (s.phase === "completed" && !(s.continued === true && s.disposition === "installed")) {
      return undefined;
    }
    if (s.phase !== "completed" && s.continued === true) return undefined;
  } else if (s.continued === true) {
    return undefined;
  }
  if (s.errorCode !== undefined && typeof s.errorCode !== "string") return undefined;
  // The trigger snapshot is optional and independently omittable; its
  // three fields are validated by the one shared check. One malformed
  // field rejects the whole frame rather than rendering a partial figure.
  if (!isValidHandoffTriggerSnapshot(value)) return undefined;
  return value as HandoffActivityStatus;
}

/** Whether a status settles its operation (exactly one terminal per operation). */
export function isTerminalHandoffPhase(phase: string): boolean {
  return TERMINAL_PHASES.has(phase);
}

/** One stored activity frame plus the envelope identity it arrived under. */
export type StoredHandoffActivity = {
  status: HandoffActivityStatus;
  turnId?: string;
  parentToolCallId?: string;
  agentName?: string;
};

/**
 * Reduce one validated frame into a session's operations, keyed by
 * operationId. The first terminal frame wins: later frames for that
 * operation — a duplicate terminal, a non-terminal landing after the
 * commit point, or anything predating the terminal's start — are ignored,
 * so a stop racing the durable commit can never rewrite a completed
 * install as cancelled (or vice versa). The trigger snapshot is frozen at
 * the decision boundary: a non-terminal frame that disagrees with — or
 * invalidly restates — the snapshot already stored for this operation
 * is ignored whole, and a frame that merely omits the snapshot (an older
 * producer) keeps the stated one. A terminal frame is never dropped over
 * its snapshot values: same operation identity and a lawful terminal
 * phase settle the operation normally, retaining the snapshot the
 * operation first stated.
 *
 * Returns the same record object when the frame changes nothing.
 */
export function reduceHandoffActivity(
  operations: Readonly<Record<string, StoredHandoffActivity>> | undefined,
  stored: StoredHandoffActivity,
): Record<string, StoredHandoffActivity> {
  const current = operations?.[stored.status.operationId];
  if (current) {
    if (isTerminalHandoffPhase(current.status.phase)) return operations as Record<string, StoredHandoffActivity>;
    if (stored.status.startedAt !== current.status.startedAt) return operations as Record<string, StoredHandoffActivity>;
    if (stored.status.generation !== current.status.generation) return operations as Record<string, StoredHandoffActivity>;
    if (!isTerminalHandoffPhase(stored.status.phase) && stored.status.attempt < current.status.attempt) {
      return operations as Record<string, StoredHandoffActivity>;
    }
    const existing = handoffActivityTriggerSnapshot(current.status);
    const incoming = handoffActivityTriggerSnapshot(stored.status);
    const hasSnapshotFields =
      stored.status.thresholdTokens !== undefined ||
      stored.status.estimatedContextTokens !== undefined ||
      stored.status.latestMeasuredContextTokens !== undefined;
    const terminal = isTerminalHandoffPhase(stored.status.phase);
    if (!terminal && hasSnapshotFields) {
      // Non-terminal frames must restate the frozen snapshot exactly (or
      // omit it, keeping the stored one below); anything else is ignored.
      if (incoming === undefined) return operations as Record<string, StoredHandoffActivity>;
      if (existing !== undefined && !sameTriggerSnapshot(existing, incoming)) {
        return operations as Record<string, StoredHandoffActivity>;
      }
    }
    if (existing !== undefined && (incoming === undefined || !sameTriggerSnapshot(existing, incoming))) {
      // Omitted on this frame, or a terminal frame whose values differ:
      // settle/advance with the snapshot the operation first stated.
      // (A terminal frame reaches here only with same identity — checked
      // above — so its settlement is never dropped over snapshot values.)
      return {
        ...(operations ?? {}),
        [stored.status.operationId]: {
          ...stored,
          status: {
            ...stored.status,
            thresholdTokens: existing.thresholdTokens,
            estimatedContextTokens: existing.estimatedContextTokens,
            latestMeasuredContextTokens: existing.latestMeasuredContextTokens,
          },
        },
      };
    }
  }
  return { ...(operations ?? {}), [stored.status.operationId]: stored };
}

/** The run scope an agent lifecycle envelope names, for activity pruning. */
export type HandoffActivityRunScope = {
  turnId?: string;
  parentToolCallId?: string;
  agentName?: string;
};

function handoffActivityMatchesRun(
  entry: StoredHandoffActivity,
  scope: HandoffActivityRunScope,
): boolean {
  // The main scope has no stronger identity than its owner, so a new main
  // run's start must clear the previous run's terminal: a turnId mismatch
  // there would retain stale residue into the new run. Delegate scopes
  // keep the turn guard on top of their parent/agent identity.
  const delegateScoped = Boolean(scope.parentToolCallId || scope.agentName);
  if (delegateScoped && scope.turnId && entry.turnId && scope.turnId !== entry.turnId) return false;
  if (scope.parentToolCallId) return entry.parentToolCallId === scope.parentToolCallId;
  if (scope.agentName) {
    return entry.status.owner === "delegate" && entry.agentName === scope.agentName;
  }
  return entry.status.owner === "main" && !entry.parentToolCallId;
}

/**
 * Prune one run's activities without touching any other run's.
 *
 * A delegate's lifecycle events (they carry its `parentToolCallId`) must
 * never wipe a concurrent main or sibling-delegate attempt, and a main
 * run's events must never wipe delegate attempts: matching is by the
 * envelope's own scope. At a run's start (`start`) the scoped entries —
 * including a previous run's terminal — are cleared so a new attempt
 * starts clean; at its end (`end`) only scoped non-terminals are dropped
 * and scoped terminals are retained, so a completed/failed/cancelled
 * outcome stays truthfully displayed until that same scope next starts.
 * Returns the same record when nothing is pruned.
 */
export function pruneHandoffActivities(
  operations: Readonly<Record<string, StoredHandoffActivity>> | undefined,
  scope: HandoffActivityRunScope,
  mode: "start" | "end",
): Record<string, StoredHandoffActivity> | undefined {
  if (!operations) return operations;
  let changed = false;
  const next: Record<string, StoredHandoffActivity> = {};
  for (const [operationId, entry] of Object.entries(operations)) {
    const scoped = handoffActivityMatchesRun(entry, scope);
    const drop = scoped && (mode === "start" || !isTerminalHandoffPhase(entry.status.phase));
    if (drop) changed = true;
    else next[operationId] = entry;
  }
  return changed ? next : (operations as Record<string, StoredHandoffActivity>);
}

/** Main-session frames: owner `main` and no delegate parent on the envelope. */
export function mainHandoffActivities(
  operations: Readonly<Record<string, StoredHandoffActivity>> | undefined,
): StoredHandoffActivity[] {
  return Object.values(operations ?? {}).filter(
    (entry) => entry.status.owner === "main" && !entry.parentToolCallId,
  );
}

/**
 * Delegate frames belonging to this tab's chain: delegate-owned frames whose
 * envelope parent is one of the tab's `Task` call ids. A frame with no
 * parent identity can never be attributed to a delegate tab.
 */
export function delegateHandoffActivities(
  operations: Readonly<Record<string, StoredHandoffActivity>> | undefined,
  parentToolCallIds: ReadonlySet<string>,
): StoredHandoffActivity[] {
  return Object.values(operations ?? {}).filter(
    (entry) =>
      entry.status.owner === "delegate" &&
      entry.parentToolCallId !== undefined &&
      parentToolCallIds.has(entry.parentToolCallId),
  );
}

/**
 * The runtime handoff checkpoint one `Task` row carries, validated against
 * that row: the checkpoint's delegation must be the row's delegation (or a
 * caller-supplied chain alias), and its source call must be the row's own
 * call when the row names one. A mismatch is another delegation's record
 * and renders nothing.
 */
export function delegationHandoffCheckpointOf(
  message: UiMessage,
  allowedDelegationIds?: ReadonlySet<string>,
): DelegationHandoffCheckpoint | undefined {
  if (message.role !== "tool" || !isDelegationStartTool(message.toolName)) return undefined;
  const payload = toolResultPayload(message);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const checkpoint = (payload as Record<string, unknown>).handoffCheckpoint;
  if (!isDelegationHandoffCheckpoint(checkpoint)) return undefined;
  const rowDelegationId = delegationIdForMessage(message);
  if (
    checkpoint.delegationId !== rowDelegationId &&
    !allowedDelegationIds?.has(checkpoint.delegationId)
  ) {
    return undefined;
  }
  if (message.toolCallId && checkpoint.sourceToolCallId !== message.toolCallId) {
    return undefined;
  }
  return checkpoint;
}

/** One validated child runtime checkpoint ready to anchor in a transcript. */
export type RuntimeHandoffCheckpointView = {
  checkpoint: DelegationHandoffCheckpoint;
  /** Stable key for numbering/disclosure: delegation + generation + anchor. */
  key: string;
};

/**
 * Every genuine runtime checkpoint the given `Task` rows carry, deduped by
 * delegation/generation/anchor. The same Task row carries only its latest
 * record (the durable field is overwritten in place), so each row yields at
 * most one checkpoint; nothing is manufactured for a boundary no record
 * states. Callers anchor each view at its real `throughRowId` and skip any
 * whose anchor row is not loaded.
 */
export function runtimeHandoffCheckpoints(
  taskRows: readonly UiMessage[],
  allowedDelegationIds?: ReadonlySet<string>,
): RuntimeHandoffCheckpointView[] {
  const byKey = new Map<string, RuntimeHandoffCheckpointView>();
  for (const row of taskRows) {
    const checkpoint = delegationHandoffCheckpointOf(row, allowedDelegationIds);
    if (!checkpoint) continue;
    const key = `${checkpoint.delegationId}:${checkpoint.generation}:${checkpoint.throughRowId}`;
    byKey.set(key, { checkpoint, key });
  }
  return [...byKey.values()];
}
