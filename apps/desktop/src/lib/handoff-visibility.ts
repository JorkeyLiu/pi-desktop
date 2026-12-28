import {
  sanitizeDelegationHandoffActivityTiming,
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
  /**
   * Internal tombstone: the run that owned this operation has closed, so no
   * later frame for this operation may resurrect it. Retained only for dedup;
   * a closed entry is never user-visible. Bounded by
   * `HANDOFF_ACTIVITY_MAX_TOMBSTONES`.
   */
  closed?: boolean;
};

/** How long a failed/cancelled terminal stays on screen before it expires. */
export const HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS = 10_000;
/** Maximum closed/terminal dedup records retained per session. */
export const HANDOFF_ACTIVITY_MAX_TOMBSTONES = 50;

/**
 * Whether one stored activity is user-visible at `now`: live generating /
 * retrying attempts always; a failed/cancelled terminal only inside its
 * brief visible window; a completed terminal never (the durable checkpoint
 * row is its permanent trace), and a closed tombstone never.
 */
export function isHandoffActivityVisibleAt(
  entry: StoredHandoffActivity,
  now: number,
): boolean {
  if (entry.closed) return false;
  const phase = entry.status.phase;
  if (phase === "completed") return false;
  if (phase === "failed" || phase === "cancelled") {
    const endedAt = entry.status.endedAt;
    if (endedAt === undefined) return false;
    return now - endedAt < HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS;
  }
  return true;
}

/** The user-visible subset of stored activities at `now` (default: now). */
export function visibleHandoffActivities(
  entries: readonly StoredHandoffActivity[],
  now: number = Date.now(),
): StoredHandoffActivity[] {
  return entries.filter((entry) => isHandoffActivityVisibleAt(entry, now));
}

function isExpiredHandoffTerminal(entry: StoredHandoffActivity, now: number): boolean {
  const phase = entry.status.phase;
  if (phase !== "failed" && phase !== "cancelled") return false;
  const endedAt = entry.status.endedAt;
  return endedAt !== undefined && now - endedAt >= HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS;
}

function isHandoffTombstone(entry: StoredHandoffActivity, now: number): boolean {
  return (
    entry.closed === true ||
    entry.status.phase === "completed" ||
    isExpiredHandoffTerminal(entry, now)
  );
}

/**
 * Bound retained tombstones: when closed/terminal dedup records exceed the
 * cap, evict the oldest (by settle/start time, then operation id) so the
 * per-session record is finite. Live and still-visible failed/cancelled
 * entries are never evicted here. Returns the same record within the cap.
 */
function boundHandoffTombstones(
  operations: Record<string, StoredHandoffActivity>,
  now: number = Date.now(),
): Record<string, StoredHandoffActivity> {
  // Expired failed/cancelled terminals — in any scope, whether or not a
  // lifecycle prune ever reached them — normalize to closed tombstones so
  // they count toward the cap and keep deduping. Still-visible terminals
  // (inside their TTL at `now`) are untouched.
  let normalized = operations;
  for (const [id, entry] of Object.entries(operations)) {
    if (!entry.closed && isExpiredHandoffTerminal(entry, now)) {
      if (normalized === operations) normalized = { ...operations };
      normalized[id] = { ...entry, closed: true };
    }
  }
  operations = normalized;
  const tombstones = Object.entries(operations).filter(([, e]) => isHandoffTombstone(e, now));
  const excess = tombstones.length - HANDOFF_ACTIVITY_MAX_TOMBSTONES;
  if (excess <= 0) return operations;
  const evict = new Set(
    tombstones
      .sort(([aId, a], [bId, b]) => {
        const at = a.status.endedAt ?? a.status.startedAt;
        const bt = b.status.endedAt ?? b.status.startedAt;
        return at - bt || (aId < bId ? -1 : aId > bId ? 1 : 0);
      })
      .slice(0, excess)
      .map(([id]) => id),
  );
  const next: Record<string, StoredHandoffActivity> = {};
  for (const [id, entry] of Object.entries(operations)) {
    if (!evict.has(id)) next[id] = entry;
  }
  return next;
}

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
  options?: {
    now?: number;
    closedRuns?: Readonly<Record<string, number>>;
  },
): Record<string, StoredHandoffActivity> {
  // A frame whose run has already ended is late by definition — even when
  // it is the first frame ever seen for its operation (nothing to dedup
  // against) or its tombstone was already evicted at the cap. The closed
  // run registry is the freshness reject; a new run's frames carry a new
  // run identity and are unaffected.
  if (options?.closedRuns && isHandoffActivityRunClosed(options.closedRuns, stored)) {
    return operations as Record<string, StoredHandoffActivity>;
  }
  const now = options?.now ?? Date.now();
  const current = operations?.[stored.status.operationId];
  if (current) {
    // A closed tombstone (terminal, or closed by a run lifecycle prune)
    // accepts nothing further while retained: duplicate, out-of-order, or
    // late frames for that operation — including in a later resume run —
    // are ignored. Tombstones are cap-bounded; the closed-run registry
    // covers an evicted operation for its run while that record lives.
    if (current.closed || isTerminalHandoffPhase(current.status.phase)) {
      return operations as Record<string, StoredHandoffActivity>;
    }
    // Ownership isolation: the same operation id arriving under a different
    // owner, delegate parent, agent, or turn is another run's frame (e.g. a
    // stale T1 frame landing during its T2 resume) and is ignored whole.
    if (stored.status.owner !== current.status.owner) {
      return operations as Record<string, StoredHandoffActivity>;
    }
    if (stored.parentToolCallId !== current.parentToolCallId) {
      return operations as Record<string, StoredHandoffActivity>;
    }
    if (stored.agentName !== current.agentName) {
      return operations as Record<string, StoredHandoffActivity>;
    }
    if (
      stored.turnId !== undefined &&
      current.turnId !== undefined &&
      stored.turnId !== current.turnId
    ) {
      return operations as Record<string, StoredHandoffActivity>;
    }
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
      return boundHandoffTombstones({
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
      }, now);
    }
  }
  return boundHandoffTombstones({
    ...(operations ?? {}),
    [stored.status.operationId]: stored,
  }, now);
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
 * Close one run's activities without touching any other run's, retaining
 * dedup tombstones. Matching is by the envelope's own scope: a delegate's
 * lifecycle events must never wipe a concurrent main or sibling-delegate
 * attempt, and a main run's events must never wipe delegate attempts.
 *
 * Closing (`closed: true`) is not deletion: the entry stays as a tombstone
 * so a duplicate, out-of-order, or late frame for that operation — even one
 * arriving inside a later run of the same chain (a resume) — is ignored by
 * `reduceHandoffActivity` instead of resurrecting a footer. At a run's
 * start every scoped entry closes (a prior temporary failure therefore
 * leaves the screen with its run). At its end, scoped live entries close,
 * scoped completed entries close, and a scoped failed/cancelled terminal
 * stays open-but-expiring so the outcome is not swallowed by the run end
 * itself; it leaves visibility at its TTL (enforced by the selectors and
 * the activity list) and is closed by the next lifecycle prune after that.
 * Tombstones are bounded by `boundHandoffTombstones`.
 * Returns the same record when nothing is pruned or evicted.
 */
export function pruneHandoffActivities(
  operations: Readonly<Record<string, StoredHandoffActivity>> | undefined,
  scope: HandoffActivityRunScope,
  mode: "start" | "end",
  now: number = Date.now(),
): Record<string, StoredHandoffActivity> | undefined {
  if (!operations) return operations;
  let changed = false;
  const next: Record<string, StoredHandoffActivity> = {};
  for (const [operationId, entry] of Object.entries(operations)) {
    const scoped = handoffActivityMatchesRun(entry, scope);
    if (!scoped || entry.closed) {
      next[operationId] = entry;
      continue;
    }
    if (mode === "end" && (entry.status.phase === "failed" || entry.status.phase === "cancelled")) {
      const endedAt = entry.status.endedAt;
      if (endedAt !== undefined && now - endedAt < HANDOFF_ACTIVITY_TERMINAL_VISIBLE_MS) {
        next[operationId] = entry;
        continue;
      }
    }
    next[operationId] = { ...entry, closed: true };
    changed = true;
  }
  return boundHandoffTombstones(
    changed ? next : (operations as Record<string, StoredHandoffActivity>),
    now,
  );
}

/** Maximum closed-run freshness records retained per session. */
export const HANDOFF_ACTIVITY_MAX_CLOSED_RUNS = 50;

/** The run scope an activity frame or lifecycle envelope names. */
export type HandoffActivityRunScopeInput = HandoffActivityRunScope & {
  owner?: "main" | "delegate";
};

function handoffRunScopeBase(scope: HandoffActivityRunScopeInput): string {
  if (scope.parentToolCallId) return `delegate:${scope.parentToolCallId}`;
  if (scope.agentName) return `delegate-agent:${scope.agentName}`;
  if (scope.owner === "delegate") return "delegate:";
  return "main:";
}

/**
 * Whether a frame belongs to a run that has already ended. Keys are
 * envelope scope (`owner/parent/agent`) plus turn: `#<turn>` is a
 * turn-specific closure, bare `#` is a turnless closure that wildcards
 * every turn of the scope, and `@<turn>` is a reopen marker written by a
 * run start. A turn-carrying frame is closed by its specific key, else
 * open if its turn was reopened, else by the turnless wildcard. A
 * turnless frame is closed by the turnless key unless a later reopen in
 * the same scope superseded it. Prior turns' closures survive a later
 * turn's start, so a stale frame from T1 stays rejected during T2, while
 * T2's own reopened turn flows.
 */
export function isHandoffActivityRunClosed(
  closedRuns: Readonly<Record<string, number>> | undefined,
  stored: StoredHandoffActivity,
): boolean {
  if (!closedRuns) return false;
  const base = handoffRunScopeBase({
    owner: stored.status.owner,
    turnId: stored.turnId,
    parentToolCallId: stored.parentToolCallId,
    agentName: stored.agentName,
  });
  const turnlessClosed = closedRuns[`${base}#`];
  if (stored.turnId) {
    if (closedRuns[`${base}#${stored.turnId}`] !== undefined) return true;
    const reopenedAt = closedRuns[`${base}@${stored.turnId}`];
    if (reopenedAt !== undefined) {
      // A turnless end recorded after this turn reopened closes it again.
      return turnlessClosed !== undefined && turnlessClosed > reopenedAt;
    }
    return turnlessClosed !== undefined;
  }
  let lastClosure = turnlessClosed;
  for (const [key, at] of Object.entries(closedRuns)) {
    if (key.startsWith(`${base}#`) && (lastClosure === undefined || at > lastClosure)) {
      lastClosure = at;
    }
  }
  if (lastClosure === undefined) return false;
  const markerPrefix = `${base}@`;
  for (const [key, at] of Object.entries(closedRuns)) {
    if (key.startsWith(markerPrefix) && at > lastClosure) return false;
  }
  return true;
}

function boundClosedHandoffRuns(
  next: Record<string, number>,
): Record<string, number> {
  const excess = Object.keys(next).length - HANDOFF_ACTIVITY_MAX_CLOSED_RUNS;
  if (excess > 0) {
    const evict = new Set(
      Object.entries(next)
        .sort(([aKey, a], [bKey, b]) => a - b || (aKey < bKey ? -1 : aKey > bKey ? 1 : 0))
        .slice(0, excess)
        .map(([key]) => key),
    );
    for (const key of evict) delete next[key];
  }
  return next;
}

/**
 * Record a run-scope transition in the closed-run registry. `end` closes
 * its turn (specific key, superseding any reopen marker for that turn)
 * and the turnless wildcard. `start` reopens only its own turn (marker,
 * superseding the wildcard for that turn) or, when turnless, the turnless
 * compatibility lane — prior turns' specific closures are kept, so stale
 * frames of earlier runs stay rejected in the new run. The registry is
 * bounded oldest-first like the operation tombstones: revival protection
 * holds while the relevant record is retained, and ancient records are
 * eventually forgotten under the cap (finite memory by design).
 */
export function recordClosedHandoffRuns(
  closedRuns: Readonly<Record<string, number>> | undefined,
  scope: HandoffActivityRunScopeInput,
  mode: "start" | "end",
  now: number = Date.now(),
): Record<string, number> | undefined {
  const base = handoffRunScopeBase(scope);
  if (mode === "start") {
    if (!closedRuns) return closedRuns;
    const next: Record<string, number> = { ...closedRuns };
    let changed = false;
    if (scope.turnId) {
      const specific = `${base}#${scope.turnId}`;
      const marker = `${base}@${scope.turnId}`;
      const hasClosure = Object.keys(next).some((key) => key.startsWith(`${base}#`));
      if (specific in next) { delete next[specific]; changed = true; }
      if (hasClosure) {
        // Monotonic per registry: a reopen in the same millisecond as the
        // closure it supersedes must still order strictly after it.
        let tick = now;
        for (const at of Object.values(next)) if (at >= tick) tick = at + 1;
        if (next[marker] !== tick) { next[marker] = tick; changed = true; }
      }
    } else {
      const turnless = `${base}#`;
      if (turnless in next) { delete next[turnless]; changed = true; }
      for (const key of Object.keys(next)) {
        if (key.startsWith(`${base}@`)) { delete next[key]; changed = true; }
      }
    }
    return changed ? boundClosedHandoffRuns(next) : (closedRuns as Record<string, number>);
  }
  const next: Record<string, number> = { ...(closedRuns ?? {}) };
  let changed = false;
  // Monotonic per registry (see start): a closure in the same millisecond
  // as a reopen must still order strictly after it.
  let tick = now;
  for (const at of Object.values(next)) if (at >= tick) tick = at + 1;
  const turnless = `${base}#`;
  if (next[turnless] !== tick) { next[turnless] = tick; changed = true; }
  if (scope.turnId) {
    const specific = `${base}#${scope.turnId}`;
    if (next[specific] !== tick) { next[specific] = tick; changed = true; }
    const marker = `${base}@${scope.turnId}`;
    if (marker in next) { delete next[marker]; changed = true; }
  }
  if (!changed && closedRuns) return closedRuns as Record<string, number>;
  return boundClosedHandoffRuns(next);
}

/** Terminal delegation outcomes a settled `Task` row may carry. */
const TERMINAL_TASK_SETTLEMENT_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "aborted",
  "timed_out",
  "stopped",
]);

/**
 * The `Task` call id a terminal settlement `message_end` closes, if the
 * message proves itself one: a delegation-start tool row whose result
 * details are the delegation summary (`delegationId` + terminal `status`).
 * Running progress snapshots carry the same summary with a non-terminal
 * status and never close anything. The call id comes from the row itself —
 * never the envelope's parent, which for a settlement frame names the
 * upstream delegator (absent at root, another delegate when nested).
 */
export function terminalTaskSettlementParent(
  message: UiMessage,
): string | undefined {
  if (message.role !== "tool" || !isDelegationStartTool(message.toolName)) return undefined;
  if (!message.toolCallId) return undefined;
  const payload = toolResultPayload(message);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return undefined;
  const summary = payload as Record<string, unknown>;
  if (typeof summary.delegationId !== "string" || !summary.delegationId) return undefined;
  if (typeof summary.status !== "string" || !TERMINAL_TASK_SETTLEMENT_STATUSES.has(summary.status)) {
    return undefined;
  }
  return message.toolCallId;
}

/** Main-session frames: owner `main` and no delegate parent on the envelope. */
export function mainHandoffActivities(
  operations: Readonly<Record<string, StoredHandoffActivity>> | undefined,
  now: number = Date.now(),
): StoredHandoffActivity[] {
  return Object.values(operations ?? {}).filter(
    (entry) =>
      entry.status.owner === "main" &&
      !entry.parentToolCallId &&
      isHandoffActivityVisibleAt(entry, now),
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
  now: number = Date.now(),
): StoredHandoffActivity[] {
  return Object.values(operations ?? {}).filter(
    (entry) =>
      entry.status.owner === "delegate" &&
      entry.parentToolCallId !== undefined &&
      parentToolCallIds.has(entry.parentToolCallId) &&
      isHandoffActivityVisibleAt(entry, now),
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

/**
 * The expanded-only metadata one durable handoff checkpoint may carry.
 * Every field is optional and independently validated: a field the record
 * did not state (or stated malformed) is omitted, never fabricated from
 * current settings or neighbouring records. The collapsed row title states
 * none of this; it is shown only inside the expanded body.
 */
export type HandoffMetadataView = {
  durationMs?: number;
  attempts?: number;
  maxAttempts?: number;
  beforeTokens?: number;
  afterTokens?: number;
  savingsPercent?: number;
  thresholdTokens?: number;
  estimatedContextTokens?: number;
  latestMeasuredContextTokens?: number;
};

function handoffRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function metadataTokenCount(value: unknown, minimum: number): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum
    ? value
    : undefined;
}

function mergeHandoffMetadata(
  base: HandoffMetadataView,
  extra: HandoffMetadataView,
): HandoffMetadataView {
  return { ...extra, ...base };
}

/**
 * Read the metadata a timing record states, through the one shared
 * sanitizer (`sanitizeDelegationHandoffActivityTiming`): generation timing
 * plus its frozen trigger snapshot, salvaged per-field. A malformed core
 * contributes nothing. Usage figures are not read here — they live on the
 * checkpoint records themselves (the main mark's before/after estimate,
 * the delegate checkpoint's scheduled occupancy), handled by the callers
 * below.
 */
function handoffMetadataFromActivity(value: unknown): HandoffMetadataView {
  const out: HandoffMetadataView = {};
  // The one shared sanitizer: a valid timing core keeps its valid optional
  // trigger fields, a corrupt optional field drops independently, and a
  // malformed core yields nothing. Display metadata degrades per-field.
  const timing = sanitizeDelegationHandoffActivityTiming(value);
  if (!timing) return out;
  out.durationMs = timing.endedAt - timing.startedAt;
  out.attempts = timing.attempts;
  out.maxAttempts = timing.maxAttempts;
  if (timing.thresholdTokens !== undefined) out.thresholdTokens = timing.thresholdTokens;
  if (timing.estimatedContextTokens !== undefined) {
    out.estimatedContextTokens = timing.estimatedContextTokens;
  }
  if (timing.latestMeasuredContextTokens !== undefined) {
    out.latestMeasuredContextTokens = timing.latestMeasuredContextTokens;
  }
  return out;
}

/**
 * The expanded metadata one main-session mark states: its install-time
 * before/after estimate plus any timing/snapshot record carried beside the
 * main-handoff identity (directly, nested under the checkpoint details, or
 * merged into the identity record itself). Legacy marks state only what
 * they state — usually nothing beyond usage.
 */
export function mainHandoffMetadata(mark: unknown): HandoffMetadataView {
  const rec = handoffRecord(mark);
  if (!rec) return {};
  const mainHandoff = handoffRecord(rec.mainHandoff);
  const details = handoffRecord(rec.details);
  const detailsMain = details ? handoffRecord(details.mainHandoff) : undefined;
  let out: HandoffMetadataView = {};
  for (const candidate of [
    mainHandoff?.handoffActivity,
    detailsMain?.handoffActivity,
    rec.handoffActivity,
    mainHandoff,
    detailsMain,
  ]) {
    out = mergeHandoffMetadata(out, handoffMetadataFromActivity(candidate));
  }
  const usage = handoffRecord(rec.contextUsage);
  if (usage) {
    const beforeTokens = metadataTokenCount(usage.beforeTokens, 1);
    const afterTokens = metadataTokenCount(usage.afterTokens, 1);
    if (beforeTokens !== undefined && afterTokens !== undefined) {
      out.beforeTokens = beforeTokens;
      out.afterTokens = afterTokens;
      out.savingsPercent =
        beforeTokens > afterTokens
          ? Math.max(0, Math.min(100, Math.round((1 - afterTokens / beforeTokens) * 100)))
          : undefined;
      if (out.savingsPercent === undefined) delete out.savingsPercent;
    }
  }
  return out;
}

/**
 * The expanded metadata one delegate checkpoint states: its persisted
 * `handoffActivity` timing record (which may carry the trigger snapshot
 * and a before/after pair beside the timing), supplemented by any such
 * fields stated at the checkpoint top level. A legacy checkpoint without
 * the timing record states nothing here.
 */
export function delegateHandoffMetadata(checkpoint: unknown): HandoffMetadataView {
  const rec = handoffRecord(checkpoint);
  if (!rec) return {};
  const out = handoffMetadataFromActivity(rec.handoffActivity);
  // The checkpoint's own scheduled occupancy is the only usage figure a
  // delegate record states; there is no after figure and no savings to
  // derive from it, so it is stated alone (as the before figure) or omitted.
  const contextTokens = metadataTokenCount(rec.contextTokens, 1);
  if (contextTokens !== undefined && out.beforeTokens === undefined) {
    out.beforeTokens = contextTokens;
  }
  return out;
}
