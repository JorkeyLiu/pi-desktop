import type { AppSettings, UiMessage } from "@pi-desktop/shared";
import { selectTurnResponseIndexes } from "@pi-desktop/shared";
import type { AssistantTurnEntry, AssistantTurnPart } from "./assistant-turns";
import { activityItemHasIssue } from "./activity-summary";
import { turnPartShape } from "./transcript-summary";

type ThinkingDisplayMode = NonNullable<AppSettings["thinkingDisplayMode"]>;

export function resolveThinkingDisplayMode(value: unknown): ThinkingDisplayMode {
  return value === "compact" ? "compact" : "detailed";
}

/**
 * Whether one thinking row owns the breathing dot.
 *
 * The block-level `thinkingStatus` the runtime emits is authoritative: an
 * explicit `complete` stops the indicator even while the assistant message
 * itself still streams (tools, text, or nothing following), and an explicit
 * `streaming` breathes while the turn is active. Rows that predate the phase
 * field — restored history, legacy frames — keep the documented fallback of
 * the previous rule: a streaming, content-free row breathes. Renderer
 * position (later tools, text, or thoughts) never decides the phase.
 */
export function isThinkingActive(message: UiMessage, active: boolean): boolean {
  if (message.thinkingStatus === "complete") return false;
  if (message.thinkingStatus === "streaming") return active;
  return active && message.status === "streaming" && !message.content.trim();
}

export function isTurnThinking(
  parts: readonly AssistantTurnPart[],
  active: boolean,
): boolean {
  const latestPart = parts.at(-1);
  const latestActivity =
    latestPart?.kind === "activity" ? latestPart.items.at(-1) : undefined;
  return (
    latestActivity?.kind === "thinking" &&
    isThinkingActive(latestActivity.message, active)
  );
}


export function processContainsMessage(
  parts: readonly AssistantTurnPart[],
  messageId: string,
): boolean {
  return parts.some((part) => {
    if (part.kind === "message") return part.message.id === messageId;
    return part.items.some((item) => {
      if (item.message.id === messageId) return true;
      return (
        item.kind === "tool" &&
        Boolean(item.delegate?.items.some((row) => row.message.id === messageId))
      );
    });
  });
}

export function hasFailedProcessTool(parts: readonly AssistantTurnPart[]): boolean {
  return parts.some(
    (part) =>
      part.kind === "activity" &&
      part.items.some(activityItemHasIssue),
  );
}

/** Both presentation modes expose the same process hierarchy. */
export function shouldGroupTurnProcess(mode: ThinkingDisplayMode): boolean {
  return mode === "detailed" || mode === "compact";
}

/**
 * The turn's reply group and its work group, by the shared split rule.
 *
 * Only a trailing text can be the answer: text followed by tools is progress,
 * and the stream carries no final-answer marker, so a live trailing text stays
 * visible until a later activity establishes that it was intermediate. Errors
 * remain outside the disclosure even when more activity follows them. The
 * rule itself lives in the shared package so the transcript summary, this
 * projection, and the rebuild's message-flow projection cannot drift apart.
 */
export function projectTurnProcess(entry: AssistantTurnEntry) {
  const responseIndexes = new Set(
    selectTurnResponseIndexes(entry.parts.map(turnPartShape)),
  );
  const process: AssistantTurnPart[] = [];
  const responses: Extract<AssistantTurnPart, { kind: "message" }>[] = [];
  for (let index = 0; index < entry.parts.length; index += 1) {
    const part = entry.parts[index]!;
    if (part.kind === "message" && responseIndexes.has(index)) {
      responses.push(part);
    } else {
      process.push(part);
    }
  }
  return { process, responses };
}

export function visibleProcessSteps(
  parts: readonly AssistantTurnPart[],
  mode: ThinkingDisplayMode,
  active: boolean,
): number {
  let count = 0;
  for (const part of parts) {
    if (part.kind === "message") {
      if (part.message.content.trim()) count += 1;
      continue;
    }
    for (const item of part.items) {
      if (
        item.kind !== "thinking" ||
        mode === "detailed" ||
        isThinkingActive(item.message, active)
      ) {
        count += 1;
      }
    }
  }
  return count;
}

/** Use recorded message/tool timing for history; elapsed live time is UI-only. */
export function turnProcessTiming(parts: readonly AssistantTurnPart[]) {
  const messages = parts.flatMap((part) =>
    part.kind === "message" ? [part.message] : part.items.map((item) => item.message),
  );
  const starts = messages
    .map((message) => Date.parse(message.createdAt))
    .filter(Number.isFinite);
  if (starts.length === 0) return { startedAt: undefined, endedAt: undefined };
  const startedAt = Math.min(...starts);
  const endedAt = Math.max(
    startedAt,
    ...messages.map((message) => {
      const createdAt = Date.parse(message.createdAt);
      if (!Number.isFinite(createdAt)) return startedAt;
      const duration =
        message.role === "tool" ? message.toolDurationMs : message.responseDurationMs;
      const recordedEnd = Date.parse(message.toolCompletedAt ?? "");
      return Number.isFinite(recordedEnd)
        ? recordedEnd
        : createdAt +
            (typeof duration === "number" && Number.isFinite(duration)
              ? Math.max(0, duration)
              : 0);
    }),
  );
  return { startedAt, endedAt };
}
