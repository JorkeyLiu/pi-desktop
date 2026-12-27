import type {
  DelegationRunHistorySummary,
  SessionHistoryScope,
} from "./types/sessions.js";

/**
 * The one history-scope contract shared by the renderer API surface, Electron
 * IPC forwarding, and the remote/native fallbacks.
 *
 * A read without a scope keeps the legacy meaning: the whole physical
 * transcript of the session. A scoped read selects the records of one
 * presentation scope — the main transcript's own top-level rows, or the child
 * rows of one delegation chain — so a history page never has to carry a
 * delegate's detail to render the main conversation, and a delegate's detail
 * never depends on the main transcript's viewport.
 */
export const MAIN_HISTORY_SCOPE: SessionHistoryScope = Object.freeze({ kind: "main" });

/** Stable delegation scope for one task chain identity. */
export function delegationHistoryScope(id: string): SessionHistoryScope {
  return { kind: "delegation", id };
}

const MAX_SCOPE_ID_LENGTH = 512;

/**
 * Normalize a scope arriving from untrusted input (renderer IPC, a plugin, a
 * remote host). An invalid scope resolves to `undefined`, which is the legacy
 * full-transcript meaning: never a silently filtered runtime transcript.
 */
export function normalizeSessionHistoryScope(
  value: unknown,
): SessionHistoryScope | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const kind = (value as { kind?: unknown }).kind;
  if (kind === "main") return MAIN_HISTORY_SCOPE;
  if (kind !== "delegation") return undefined;
  const id = (value as { id?: unknown }).id;
  if (typeof id !== "string") return undefined;
  const trimmed = id.trim();
  if (!trimmed || trimmed.length > MAX_SCOPE_ID_LENGTH) return undefined;
  return { kind: "delegation", id: trimmed };
}

/** Whether two scopes name the same reading range. */
export function sameHistoryScope(
  left: SessionHistoryScope | undefined,
  right: SessionHistoryScope | undefined,
): boolean {
  if (!left || !right) return left === right;
  // Ordinary `||` does not narrow, so compare the kinds before using an id.
  if (left.kind === "main" || right.kind === "main") return left.kind === right.kind;
  return left.id === right.id;
}

/**
/**
 * The one eligibility rule for a bounded latest main display read, shared by
 * every child-projection opt-in below: a `main` scope, a positive integer
 * `messageLimit`, and none of `messageBefore`, `messageAround`, or
 * `announceOrder`.
 */
function isBoundedLatestMainRead(options: {
  historyScope?: unknown;
  messageLimit?: unknown;
  messageBefore?: unknown;
  messageAround?: unknown;
  announceOrder?: unknown;
}): boolean {
  if (normalizeSessionHistoryScope(options.historyScope)?.kind !== "main") return false;
  if (
    typeof options.messageLimit !== "number" ||
    !Number.isInteger(options.messageLimit) ||
    options.messageLimit <= 0
  ) return false;
  if (options.messageBefore !== undefined && options.messageBefore !== null) return false;
  if (
    options.messageAround !== undefined &&
    options.messageAround !== null &&
    options.messageAround !== ""
  ) return false;
  if (options.announceOrder === true) return false;
  return true;
}

/**
 * The one eligibility rule for the reduced-child-payload opt-in, shared by
 * the renderer API surface, the runtime clamp, and Electron IPC forwarding.
 *
 * Only a bounded latest main read may carry it: the literal `true` plus the
 * bounded-latest-main shape above. Every other shape resolves to `undefined`
 * (full projection): older/newer pages, search targets, canonical reads,
 * delegation reads, and unbounded reads must never receive reduced rows, and
 * transports without the reduction (remote/native) drop the field before
 * the request leaves the main process regardless.
 */
export function projectChildPayloadsForRead(options: {
  projectChildPayloads?: unknown;
  historyScope?: unknown;
  messageLimit?: unknown;
  messageBefore?: unknown;
  messageAround?: unknown;
  announceOrder?: unknown;
}): true | undefined {
  if (options.projectChildPayloads !== true) return undefined;
  return isBoundedLatestMainRead(options) ? true : undefined;
}

/**
 * The one eligibility rule for the child-run-facts display projection: the
 * same bounded latest main shape as `projectChildPayloadsForRead`, gated on
 * the literal `projectChildFacts: true`. When honoured, the host omits the
 * eligible cold child rows of the page and attaches their per-call facts to
 * the retained `Task` rows; every other shape resolves to `undefined` (the
 * legacy full-span answer, byte-for-byte in contract terms).
 */
export function projectChildFactsForRead(options: {
  projectChildFacts?: unknown;
  historyScope?: unknown;
  messageLimit?: unknown;
  messageBefore?: unknown;
  messageAround?: unknown;
  announceOrder?: unknown;
}): true | undefined {
  if (options.projectChildFacts !== true) return undefined;
  return isBoundedLatestMainRead(options) ? true : undefined;
}

/**
 * The one eligibility rule for the runtime cold-start projection: only the
 * ordinary unbounded, unscoped `session.get` read may carry it — the
 * literal shape the sidecar cold-start load sends (an id and nothing else).
 * A `historyScope` (either kind), any page window (`messageLimit`,
 * `messageBefore`, `messageAround`), canonical ordering, or a content
 * limit resolves to `undefined` (the legacy full answer): those reads
 * either serve a bounded page whose cursors assume full rows or fetch the
 * very bodies the projection withholds, so they must never be reduced.
 */
export function runtimeProjectionForRead(options: {
  runtimeProjection?: unknown;
  historyScope?: unknown;
  messageLimit?: unknown;
  messageBefore?: unknown;
  messageAround?: unknown;
  announceOrder?: unknown;
  contentLimit?: unknown;
}): true | undefined {
  if (options.runtimeProjection !== true) return undefined;
  if (options.historyScope !== undefined && options.historyScope !== null) return undefined;
  if (options.messageLimit !== undefined && options.messageLimit !== null) return undefined;
  if (options.messageBefore !== undefined && options.messageBefore !== null) return undefined;
  if (
    options.messageAround !== undefined &&
    options.messageAround !== null &&
    options.messageAround !== ""
  ) {
    return undefined;
  }
  if (options.announceOrder === true) return undefined;
  if (options.contentLimit !== undefined && options.contentLimit !== null) return undefined;
  return true;
}

/**
 * The one eligibility rule for the independent delegation-run opt-in: the
 * literal `delegationRuns: true` plus exactly one of its two companions —
 * an eligible `runtimeProjection` cold boot (`runtimeProjectionForRead`) or
 * an eligible bounded latest main display read (`projectChildFactsForRead`).
 * Every other shape resolves to `undefined`: a bare `delegationRuns` flag,
 * a non-`true` value, or a companion on an ineligible read shape drops it,
 * so no scoped, windowed, ordered, or content-limited read can ever omit
 * child rows. When honoured, the host serves the independent path and
 * echoes `SessionDetail.delegationRuns`; absence after an opted-in read
 * means an older host answered with the legacy projection.
 */
export function delegationRunsForRead(options: {
  delegationRuns?: unknown;
  runtimeProjection?: unknown;
  projectChildFacts?: unknown;
  historyScope?: unknown;
  messageLimit?: unknown;
  messageBefore?: unknown;
  messageAround?: unknown;
  announceOrder?: unknown;
  contentLimit?: unknown;
}): true | undefined {
  if (options.delegationRuns !== true) return undefined;
  if (runtimeProjectionForRead(options) === true) return true;
  return projectChildFactsForRead(options);
}

/**
 * Whether a `session.get` answer was served by the host's independent
 * delegation-run path. Only the literal `true` on the detail counts; any
 * other value (absent, `false`, a string) is a legacy or malformed answer
 * and reads as absent. Callers combine this with their own proof that they
 * opted in (`delegationRunsForRead`): an unsolicited echo on a read that
 * never asked for the independent path must not change legacy handling.
 */
export function hasIndependentDelegationRuns(detail: {
  delegationRuns?: unknown;
}): boolean {
  return detail.delegationRuns === true;
}

function isDelegationRunHistorySummary(
  value: unknown,
): value is DelegationRunHistorySummary {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.callId !== "string" || entry.callId === "") return false;
  if (
    typeof entry.childCount !== "number" ||
    !Number.isInteger(entry.childCount) ||
    entry.childCount < 0
  ) {
    return false;
  }
  if (
    !Array.isArray(entry.readFiles) ||
    entry.readFiles.some((file) => typeof file !== "string")
  ) {
    return false;
  }
  if (
    typeof entry.readLineCount !== "number" ||
    !Number.isInteger(entry.readLineCount) ||
    entry.readLineCount < 0
  ) {
    return false;
  }
  if (
    entry.lastRowAt !== undefined &&
    (typeof entry.lastRowAt !== "number" ||
      !Number.isFinite(entry.lastRowAt) ||
      entry.lastRowAt < 0)
  ) {
    return false;
  }
  return true;
}

/**
 * The validated `delegationRunHistory` summaries of an independent
 * runtime answer, or `undefined` when the answer carries none that a
 * consumer may trust. Only a detail with the literal `delegationRuns:
 * true` echo may carry them, and then only a complete, well-formed array
 * (one entry per shortened call, no duplicate call ids) validates; an
 * absent, non-array, or malformed list resolves to `undefined` — the
 * caller must refuse the independent bootstrap instead of accepting a
 * partial one. An empty array is valid only as the explicit "no call was
 * shortened" answer paired with the echo.
 */
export function delegationRunHistoryForDetail(
  detail: { delegationRuns?: unknown; delegationRunHistory?: unknown },
): DelegationRunHistorySummary[] | undefined {
  if (detail.delegationRuns !== true) return undefined;
  const summaries = detail.delegationRunHistory;
  if (!Array.isArray(summaries)) return undefined;
  const callIds = new Set<string>();
  for (const summary of summaries) {
    if (!isDelegationRunHistorySummary(summary)) return undefined;
    if (callIds.has(summary.callId)) return undefined;
    callIds.add(summary.callId);
  }
  return summaries;
}
