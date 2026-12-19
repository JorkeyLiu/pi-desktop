import { addThroughputTotals } from "@pi-desktop/shared";
import type { GenerationThroughputTotals, MessageUsage, UiMessage } from "@pi-desktop/shared";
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
  modelResponsePercent?: number;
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

export function calculateSessionTiming({
  createdAt,
  updatedAt,
  isRunning,
  messages,
  now,
  earlierModelResponseMs = 0,
  activeModelRequestStartedAt,
}: {
  createdAt: string;
  updatedAt: string;
  isRunning: boolean;
  messages: readonly SessionTimingMessage[];
  now: number;
  earlierModelResponseMs?: number;
  activeModelRequestStartedAt?: number;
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
  const modelResponseMs =
    Math.max(0, earlierModelResponseMs) +
    sumModelResponseDuration(messages) +
    activeModelResponseMs;

  return {
    elapsedMs,
    modelResponseMs,
    modelResponsePercent:
      elapsedMs > 0 ? Math.round((modelResponseMs / elapsedMs) * 100) : undefined,
  };
}
