import { addThroughputTotals } from "@pi-desktop/shared";
import type { GenerationThroughputTotals, MessageUsage, SessionGetStatisticsResult, SessionTimingStatsRow, UiMessage } from "@pi-desktop/shared";
import { sumOwnSessionThroughput } from "./generation-throughput";
import {
  foldUsageRows,
  mergeSessionUsageSelections,
  selectSessionUsage,
  type SessionUsageSelection,
} from "./session-usage";

export type SessionTimingMessage = Pick<
  UiMessage,
  | "id"
  | "role"
  | "responseDurationMs"
  | "providerWaitMs"
  | "modelStreamDurationMs"
  | "toolDurationMs"
  | "toolCompletedAt"
  | "toolStatus"
  | "parentToolCallId"
  | "nestedParentToolCallId"
  | "status"
  | "throughput"
  | "usage"
  | "createdAt"
>;

export type SessionTimingPage = {
  messages?: SessionTimingMessage[];
  messageStart?: number;
  hasMoreBefore?: boolean;
};

export type SessionTiming = {
  elapsedMs: number;
  modelResponseMs: number;
  hasModelResponse: boolean;
  modelResponsePercent?: number;
};

/**
 * Authoritative model-response figure from an already-computed single fold
 * (the statistics path): when supplied, `calculateSessionTiming` reports
 * it verbatim instead of re-summing live rows, so the timing contract and
 * the breakdown can never disagree over the prefix.
 */
export type ComputedModelResponse = {
  modelResponseMs: number;
  hasModelResponse: boolean;
};

export type SessionTimingTotals = {
  providerWaitMs: number;
  hasProviderWait: boolean;
  modelResponseMs: number;
  hasModelResponse: boolean;
  toolMessageCount: number;
  toolTimingCount: number;
  toolIntervals: Array<{ start: number; end: number }>;
  unplacedToolDurationMs: number;
  /**
   * The session's own generation throughput: every settled complete own
   * assistant turn's exact provider output over its complete-request
   * dispatch-to-response-end span, folded additively. Totals on the retired
   * first-content basis never join. Child-stream rows belong to child sessions
   * and never join; error, aborted, in-flight, and usage-less turns never join.
   * Absent when no row carries a usable figure — never an invented zero.
   */
  throughput?: GenerationThroughputTotals;
  /**
   * The session's own cumulative provider usage over these rows: every own
   * request folded through the shared operation-deduping aggregation, child
   * rows excluded. Combining page totals re-unions operations, so a page
   * replayed across history and the live window counts once.
   */
  usage?: MessageUsage;
  /** Chronological session/turn selection for these rows, seam-aware. */
  usageSelection?: SessionUsageSelection;
};

export type SessionTimingBreakdown = {
  networkRequestMs?: number;
  networkRequestPercent?: number;
  modelResponseMs?: number;
  modelResponsePercent?: number;
  toolCallMs?: number;
  toolCallPercent?: number;
};

const SESSION_TIMING_PAGE_SIZE = 1_000;
const SESSION_TIMING_CONTENT_LIMIT = 256;

/** Sum completed top-level model responses. Delegate calls can overlap. */
export function sumModelResponseDuration(
  messages: readonly SessionTimingMessage[],
): number {
  return messages.reduce((total, message) => {
    if (
      message.role !== "assistant" ||
      message.parentToolCallId ||
      message.nestedParentToolCallId
    ) {
      return total;
    }
    const duration = message.responseDurationMs;
    return typeof duration === "number" && Number.isFinite(duration) && duration > 0
      ? total + duration
      : total;
  }, 0);
}

function finiteDuration(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function emptySessionTimingTotals(): SessionTimingTotals {
  return {
    providerWaitMs: 0,
    hasProviderWait: false,
    modelResponseMs: 0,
    hasModelResponse: false,
    toolMessageCount: 0,
    toolTimingCount: 0,
    toolIntervals: [],
    unplacedToolDurationMs: 0,
  };
}

function selectionOf(totals: SessionTimingTotals): SessionUsageSelection | undefined {
  if (totals.usageSelection) return totals.usageSelection;
  if (!totals.usage) return undefined;
  return { sessionUsage: totals.usage, startsWithBoundary: true };
}

export function combineSessionTimingTotals(
  left: SessionTimingTotals,
  right: SessionTimingTotals,
): SessionTimingTotals {
  // Chronological (earlier, later): usage selections merge seam-aware, so a
  // turn spanning the page boundary keeps both sides; session figures
  // re-union by operation identity through the batch builder.
  const usageSelection = mergeSessionUsageSelections(selectionOf(left), selectionOf(right));
  return {
    providerWaitMs: left.providerWaitMs + right.providerWaitMs,
    hasProviderWait: left.hasProviderWait || right.hasProviderWait,
    modelResponseMs: left.modelResponseMs + right.modelResponseMs,
    hasModelResponse: left.hasModelResponse || right.hasModelResponse,
    toolMessageCount: left.toolMessageCount + right.toolMessageCount,
    toolTimingCount: left.toolTimingCount + right.toolTimingCount,
    toolIntervals: [...left.toolIntervals, ...right.toolIntervals],
    unplacedToolDurationMs:
      left.unplacedToolDurationMs + right.unplacedToolDurationMs,
    throughput: addThroughputTotals(left.throughput, right.throughput),
    usage: usageSelection.sessionUsage,
    usageSelection,
  };
}

/** Sum persisted timing signals without double-counting nested delegate work. */
export function sumSessionTiming(
  messages: readonly SessionTimingMessage[],
  now = Date.now(),
): SessionTimingTotals {
  const totals = emptySessionTimingTotals();

  for (const message of messages) {
    const isNested =
      Boolean(message.parentToolCallId) || Boolean(message.nestedParentToolCallId);
    if (isNested) continue;

    if (message.role === "assistant") {
      const providerWaitMs = finiteDuration(message.providerWaitMs);
      if (providerWaitMs !== undefined) {
        totals.providerWaitMs += providerWaitMs;
        totals.hasProviderWait = true;
      }

      const modelResponseMs =
        finiteDuration(message.modelStreamDurationMs) ??
        finiteDuration(message.responseDurationMs);
      if (modelResponseMs !== undefined) {
        totals.modelResponseMs += modelResponseMs;
        totals.hasModelResponse = true;
      }

      if (message.status === "streaming") {
        const startedAt = Date.parse(message.createdAt);
        if (Number.isFinite(startedAt)) {
          totals.modelResponseMs += Math.max(0, now - startedAt);
          totals.hasModelResponse = true;
        }
      }
      continue;
    }

    if (message.role !== "tool") continue;
    totals.toolMessageCount += 1;
    const storedDurationMs = finiteDuration(message.toolDurationMs);
    const startedAt = Date.parse(message.createdAt);
    const isRunning = message.toolStatus === "running" || message.status === "streaming";
    const durationMs =
      isRunning && Number.isFinite(startedAt)
        ? Math.max(storedDurationMs ?? 0, now - startedAt)
        : storedDurationMs;
    if (durationMs === undefined) continue;

    totals.toolTimingCount += 1;
    if (Number.isFinite(startedAt)) {
      const completedAt = message.toolCompletedAt
        ? Date.parse(message.toolCompletedAt)
        : Number.NaN;
      totals.toolIntervals.push({
        start: startedAt,
        end:
          Number.isFinite(completedAt) && completedAt >= startedAt
            ? completedAt
            : startedAt + durationMs,
      });
    } else {
      totals.unplacedToolDurationMs += durationMs;
    }
  }

  // The session's own settled generation throughput folds through the one
  // shared implementation, so the timing totals and the inspector's
  // live-window figure can never disagree on eligibility.
  totals.throughput = sumOwnSessionThroughput(messages);
  // Cumulative own provider usage, same fold the inspector renders: earlier
  // pages and the live window combine through operation identity, never a
  // per-page sum that would double-count a replayed page.
  totals.usageSelection = selectSessionUsage(messages);
  totals.usage = totals.usageSelection.sessionUsage;

  return totals;
}

function unionDurationMs(intervals: readonly { start: number; end: number }[]): number {
  const sorted = intervals
    .filter((interval) => Number.isFinite(interval.start) && interval.end > interval.start)
    .slice()
    .sort((left, right) => left.start - right.start);
  if (sorted.length === 0) return 0;

  let total = 0;
  let start = sorted[0].start;
  let end = sorted[0].end;
  for (const interval of sorted.slice(1)) {
    if (interval.start <= end) {
      end = Math.max(end, interval.end);
    } else {
      total += end - start;
      start = interval.start;
      end = interval.end;
    }
  }
  return total + end - start;
}

export function calculateSessionTimingBreakdown({
  elapsedMs,
  messages,
  now,
  earlierTotals = emptySessionTimingTotals(),
  activeNetworkRequestStartedAt,
}: {
  elapsedMs: number;
  messages: readonly SessionTimingMessage[];
  now: number;
  earlierTotals?: SessionTimingTotals;
  activeNetworkRequestStartedAt?: number;
}): SessionTimingBreakdown {
  const totals = combineSessionTimingTotals(
    earlierTotals,
    sumSessionTiming(messages, now),
  );
  const activeNetworkWaitMs =
    typeof activeNetworkRequestStartedAt === "number" &&
    Number.isFinite(activeNetworkRequestStartedAt)
      ? Math.max(0, now - activeNetworkRequestStartedAt)
      : 0;
  const networkRequestMs = totals.providerWaitMs + activeNetworkWaitMs;
  const hasNetworkRequest = totals.hasProviderWait || activeNetworkWaitMs > 0;
  const toolCallMs =
    totals.toolMessageCount === 0 ||
    totals.toolTimingCount === totals.toolMessageCount
      ? unionDurationMs(totals.toolIntervals) + totals.unplacedToolDurationMs
      : undefined;
  const percent = (durationMs: number | undefined) =>
    durationMs !== undefined && elapsedMs > 0
      ? Math.round((durationMs / elapsedMs) * 100)
      : undefined;

  return {
    ...(hasNetworkRequest
      ? {
          networkRequestMs,
          networkRequestPercent: percent(networkRequestMs),
        }
      : {}),
    ...(totals.hasModelResponse
      ? {
          modelResponseMs: totals.modelResponseMs,
          modelResponsePercent: percent(totals.modelResponseMs),
        }
      : {}),
    ...(toolCallMs !== undefined
      ? {
          toolCallMs,
          toolCallPercent: percent(toolCallMs),
        }
      : {}),
  };
}

/**
 * Read earlier transcript pages for the response durations omitted from the
 * renderer's bounded transcript window. The callback keeps this helper
 * independent of the IPC transport and easy to test.
 */
export async function loadEarlierModelResponseDuration(
  messageBefore: number,
  readPage: (options: {
    messageBefore: number;
    messageLimit: number;
    contentLimit: number;
  }) => Promise<SessionTimingPage | null>,
  signal?: AbortSignal,
): Promise<number> {
  let before = messageBefore;
  let total = 0;

  while (before > 0) {
    if (signal?.aborted) return total;
    const page = await readPage({
      messageBefore: before,
      messageLimit: SESSION_TIMING_PAGE_SIZE,
      contentLimit: SESSION_TIMING_CONTENT_LIMIT,
    });
    if (signal?.aborted) return total;
    if (!page) throw new Error("Session timing history is unavailable");

    total += sumModelResponseDuration(page.messages ?? []);
    if (page.hasMoreBefore !== true) return total;

    const nextBefore = page.messageStart;
    if (
      typeof nextBefore !== "number" ||
      !Number.isInteger(nextBefore) ||
      nextBefore < 0 ||
      nextBefore >= before
    ) {
      throw new Error("Session timing history did not advance");
    }
    before = nextBefore;
  }

  return total;
}

export async function loadEarlierSessionTiming(
  messageBefore: number,
  readPage: (options: {
    messageBefore: number;
    messageLimit: number;
    contentLimit: number;
  }) => Promise<SessionTimingPage | null>,
  signal?: AbortSignal,
): Promise<SessionTimingTotals> {
  let before = messageBefore;
  // Pages arrive newest-first (each cursor walks backwards); collect them
  // and fold oldest-to-newest so usage turn segments join chronologically
  // across page seams. Additive timing fields are order-insensitive.
  const pageTotals: SessionTimingTotals[] = [];
  const foldPages = (): SessionTimingTotals => {
    let totals = emptySessionTimingTotals();
    for (let index = pageTotals.length - 1; index >= 0; index -= 1) {
      totals = combineSessionTimingTotals(totals, pageTotals[index]);
    }
    return totals;
  };

  while (before > 0) {
    if (signal?.aborted) return foldPages();
    const page = await readPage({
      messageBefore: before,
      messageLimit: SESSION_TIMING_PAGE_SIZE,
      contentLimit: SESSION_TIMING_CONTENT_LIMIT,
    });
    if (signal?.aborted) return foldPages();
    if (!page) throw new Error("Session timing history is unavailable");

    pageTotals.push(sumSessionTiming(page.messages ?? []));
    if (page.hasMoreBefore !== true) return foldPages();

    const nextBefore = page.messageStart;
    if (
      typeof nextBefore !== "number" ||
      !Number.isInteger(nextBefore) ||
      nextBefore < 0 ||
      nextBefore >= before
    ) {
      throw new Error("Session timing history did not advance");
    }
    before = nextBefore;
  }

  return foldPages();
}

/** A backend that cannot serve session statistics at all (explicit unsupported). */
export class StatisticsUnavailableError extends Error {
  constructor(message = "Session statistics are unavailable on this backend") {
    super(message);
    this.name = "StatisticsUnavailableError";
  }
}

export type SessionStatisticsPage = SessionGetStatisticsResult;

export type SessionTimingLoader = {
  readPage: (options: {
    messageBefore: number;
    messageLimit: number;
    contentLimit: number;
  }) => Promise<SessionTimingPage | null>;
  readStatistics?: (
    messageBefore: number,
    boundaryMessageId?: string,
  ) => Promise<SessionStatisticsPage>;
};

export class InvalidSessionStatisticsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidSessionStatisticsError";
  }
}

function invalidStatisticsResponse(reason: string): InvalidSessionStatisticsError {
  return new InvalidSessionStatisticsError(`invalid session statistics response: ${reason}`);
}

const STATISTICS_ROW_KEYS = new Set<string>([
  "id",
  "role",
  "status",
  "createdAt",
  "responseDurationMs",
  "providerWaitMs",
  "modelStreamDurationMs",
  "toolStatus",
  "toolCompletedAt",
  "toolDurationMs",
  "parentToolCallId",
  "nestedParentToolCallId",
  "throughput",
  "usage",
]);

/**
 * Validate one host statistics envelope against the frozen required shape
 * and strip unknown optional row fields. The host guarantees canonical ids
 * are unique (keep-last content at the first slot), so a repeated id — or a
 * missing/non-string required `id`/`role`/`createdAt`, a non-boolean
 * `startsWithBoundary`, or a `rows` that is neither an array nor null — is a
 * protocol error here, never a row to drop, synthesize, or clamp. An empty
 * string id remains canonical-legal. Returns clean rows with only known
 * keys, values carried exactly as received.
 */
export function validateSessionStatisticsResponse(
  response: unknown,
): SessionGetStatisticsResult {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    throw invalidStatisticsResponse("envelope is not an object");
  }
  const envelope = response as Record<string, unknown>;
  if (envelope.supported === false) return { supported: false };
  if (envelope.supported !== true) {
    throw invalidStatisticsResponse("supported must be a boolean");
  }
  if (typeof envelope.startsWithBoundary !== "boolean") {
    throw invalidStatisticsResponse("startsWithBoundary must be a boolean");
  }
  if (envelope.rows === null) {
    return {
      supported: true,
      rows: null,
      startsWithBoundary: envelope.startsWithBoundary,
    };
  }
  if (!Array.isArray(envelope.rows)) {
    throw invalidStatisticsResponse("rows must be an array or null");
  }
  const seenIds = new Set<string>();
  const rows: SessionTimingStatsRow[] = [];
  for (const rawRow of envelope.rows) {
    if (!rawRow || typeof rawRow !== "object" || Array.isArray(rawRow)) {
      throw invalidStatisticsResponse("row is not an object");
    }
    const record = rawRow as Record<string, unknown>;
    const { id, role, createdAt } = record;
    if (typeof id !== "string") {
      throw invalidStatisticsResponse("row id must be a string");
    }
    if (seenIds.has(id)) {
      throw invalidStatisticsResponse(`duplicate row id ${JSON.stringify(id)}`);
    }
    seenIds.add(id);
    if (typeof role !== "string" || !role) {
      throw invalidStatisticsResponse("row role must be a non-empty string");
    }
    if (typeof createdAt !== "string") {
      throw invalidStatisticsResponse("row createdAt must be a string");
    }
    const row: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (STATISTICS_ROW_KEYS.has(key) && value !== undefined) row[key] = value;
    }
    rows.push(row as SessionTimingStatsRow);
  }
  return { supported: true, rows, startsWithBoundary: envelope.startsWithBoundary };
}

/**
 * Fold one validated statistics prefix exactly once, through the same JS
 * folds the paged path uses. No deduplication happens here: canonical id
 * uniqueness is the host's guarantee, enforced by
 * `validateSessionStatisticsResponse` before this runs.
 */
export function mergeSessionTimingSequences(
  prefixRows: readonly SessionTimingStatsRow[],
  liveMessages: readonly UiMessage[],
): SessionTimingMessage[] {
  const liveById = new Map<string, UiMessage>();
  for (const message of liveMessages) liveById.set(message.id, message);
  const seen = new Set<string>();
  const merged: SessionTimingMessage[] = [];
  const push = (row: SessionTimingMessage) => {
    if (seen.has(row.id)) return;
    seen.add(row.id);
    // The live copy wins at the prefix slot: a retained older live row that
    // also sits in the physical prefix must fold once, with its current
    // facts, never as two rows across the seam.
    merged.push(liveById.get(row.id) ?? row);
  };
  for (const row of prefixRows) push(row);
  for (const row of liveMessages) push(row);
  return merged;
}

/**
 * Fold the host prefix together with the current live window as ONE
 * chronological sequence through the same `sumSessionTiming` pass the
 * paged path uses per window — never a prefix totals fold merged with a
 * live totals fold, which would lose the user-turn boundary at the seam
 * and double-count any row present on both sides. The host's seam is the
 * full physical prefix's first row; the merged sequence's own first row
 * may differ (a live-only row folded ahead of the prefix rows, or a
 * boundary row carrying no timing facts), so the returned seam wins.
 */
export function foldSessionTimingStatisticsWithLive(
  rows: readonly SessionTimingStatsRow[],
  liveMessages: readonly UiMessage[],
  startsWithBoundary: boolean,
  now = Date.now(),
): SessionTimingTotals {
  const totals = sumSessionTiming(mergeSessionTimingSequences(rows, liveMessages), now);
  totals.usageSelection = {
    ...totals.usageSelection,
    startsWithBoundary,
  };
  return totals;
}

/**
 * What one earlier-history load resolved to. The statistics arm carries the
 * validated narrow rows (the caller's active model, folded against the
 * live window on every render, never cached across sessions); the legacy
 * arm carries the paged fold's totals, the only arm the cross-session
 * cache may keep.
 */
export type EarlierSessionTimingLoad =
  | { kind: "statistics"; rows: SessionTimingStatsRow[]; startsWithBoundary: boolean }
  | { kind: "legacy"; totals: SessionTimingTotals };

/**
 * Load earlier timing in one statistics request when the backend supports
 * it, falling back to the legacy 1000/256 pager only on an explicit
 * unsupported answer. Every other failure (malformed response, decode, IO,
 * permission, timeout, and a supported `rows: null` for an unknown session)
 * propagates to the caller's error state — never a silent fallback. An
 * abort arriving while the statistics request is in flight discards its
 * result, mirroring the pager's partial-fold return.
 */
export async function loadEarlierSessionTimingWithStatistics(
  messageBefore: number,
  readStatistics: (
    messageBefore: number,
    boundaryMessageId?: string,
  ) => Promise<SessionStatisticsPage>,
  readPage: SessionTimingLoader["readPage"],
  signal?: AbortSignal,
  boundaryMessageId?: string,
): Promise<EarlierSessionTimingLoad> {
  const discarded = (): EarlierSessionTimingLoad => ({
    kind: "legacy",
    totals: sumSessionTiming([]),
  });
  if (signal?.aborted) return discarded();
  let statistics: SessionStatisticsPage;
  try {
    statistics = validateSessionStatisticsResponse(
      await readStatistics(messageBefore, boundaryMessageId),
    );
  } catch (error) {
    if (signal?.aborted) return discarded();
    if (error instanceof StatisticsUnavailableError) {
      return { kind: "legacy", totals: await loadEarlierSessionTiming(messageBefore, readPage, signal) };
    }
    throw error;
  }
  if (signal?.aborted) return discarded();
  if (!statistics.supported) {
    return { kind: "legacy", totals: await loadEarlierSessionTiming(messageBefore, readPage, signal) };
  }
  if (!statistics.rows) {
    throw new Error("Session timing history is unavailable");
  }
  return {
    kind: "statistics",
    rows: statistics.rows,
    startsWithBoundary: statistics.startsWithBoundary,
  };
}

export function calculateSessionTiming({
  createdAt,
  updatedAt,
  isRunning,
  messages,
  now,
  earlierModelResponseMs = 0,
  activeModelRequestStartedAt,
  computedModelResponse,
}: {
  createdAt: string;
  updatedAt: string;
  isRunning: boolean;
  messages: readonly SessionTimingMessage[];
  now: number;
  earlierModelResponseMs?: number;
  activeModelRequestStartedAt?: number;
  computedModelResponse?: ComputedModelResponse;
}): SessionTiming | undefined {
  const startedAt = Date.parse(createdAt);
  if (!Number.isFinite(startedAt)) return undefined;

  const updatedAtMs = Date.parse(updatedAt);
  const endedAt = isRunning || !Number.isFinite(updatedAtMs) ? now : updatedAtMs;
  const elapsedMs = Math.max(0, endedAt - startedAt);
  const streamingMessageStartedAt = [...messages]
    .reverse()
    .find(
      (message) =>
        message.role === "assistant" &&
        !message.parentToolCallId &&
        !message.nestedParentToolCallId &&
        message.status === "streaming",
    )?.createdAt;
  const streamingStartedAt = streamingMessageStartedAt
    ? Date.parse(streamingMessageStartedAt)
    : Number.NaN;
  const activeStartedAt = Number.isFinite(activeModelRequestStartedAt)
    ? activeModelRequestStartedAt
    : streamingStartedAt;
  const activeModelResponseMs =
    isRunning &&
    typeof activeStartedAt === "number" &&
    Number.isFinite(activeStartedAt)
      ? Math.max(0, now - activeStartedAt)
      : 0;
  const modelResponseMs = computedModelResponse
    ? Math.max(0, computedModelResponse.modelResponseMs)
    : Math.max(0, earlierModelResponseMs) +
      sumModelResponseDuration(messages) +
      activeModelResponseMs;
  const hasModelResponse = computedModelResponse
    ? computedModelResponse.hasModelResponse
    : modelResponseMs > 0;

  return {
    elapsedMs,
    modelResponseMs,
    hasModelResponse,
    modelResponsePercent:
      elapsedMs > 0 ? Math.round((modelResponseMs / elapsedMs) * 100) : undefined,
  };
}
