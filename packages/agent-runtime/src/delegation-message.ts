import { toolCallLineage, type ToolCallLineage, type ToolTokenUsage, type UiMessage } from "@pi-desktop/shared";

/** Refresh the original Task row without repeating the tool or its token usage. */
export function settledDelegationMessage(
  message: UiMessage,
  summary: Record<string, unknown>,
): UiMessage {
  const result = {
    content: [
      { type: "text", text: `Delegation ${summary.delegationId}: ${summary.status}.` },
    ],
    details: summary,
  };
  return { ...message, content: JSON.stringify(result), toolResult: result };
}

/**
 * The owner lineage a Task row carries for its whole life, read back from
 * the row itself: the single source every later refresh (progress,
 * settlement, the settle-before-`tool_end` race) derives its envelope
 * lineage from, so no refresh re-derives ownership from the record, the
 * chain, or the emitting party. A root Task row carries no lineage.
 */
export function taskRowLineage(message: UiMessage): ToolCallLineage {
  return toolCallLineage(message);
}

/**
 * Retain the original, already completed Task call when its delegate starts.
 * `owner` is the calling run's lineage at creation — the delegating
 * subagent's envelope for a nested Task, absent for a root Task — stamped
 * onto the row once so every later rewrite of the row keeps it.
 */
export function taskMessageSnapshot({
  toolCallId,
  toolName,
  args,
  startedAt,
  endedAt,
  result,
  toolUsage,
  owner,
  providerToolCallId,
}: {
  toolCallId: string;
  toolName: string;
  args: unknown;
  startedAt: number;
  endedAt: number;
  result: unknown;
  toolUsage?: ToolTokenUsage;
  owner?: ToolCallLineage;
  /**
   * Raw provider id of this Task call, for a nested Task whose calling run
   * minted an execution id. Carried top-level (never inside the result)
   * so every later row rewrite preserves it for provider history rebuild;
   * absent for a root Task, whose execution id is the provider id itself.
   */
  providerToolCallId?: string;
}): UiMessage {
  return {
    id: toolCallId,
    role: "tool",
    content: JSON.stringify(result),
    createdAt: new Date(startedAt).toISOString(),
    toolCallId,
    ...(providerToolCallId ? { providerToolCallId } : {}),
    toolName,
    toolArgs: args,
    toolStatus: "success",
    toolResult: result,
    toolCompletedAt: new Date(endedAt).toISOString(),
    toolDurationMs: Math.max(0, endedAt - startedAt),
    ...(toolUsage ? { toolUsage } : {}),
    status: "complete",
    isError: false,
    ...toolCallLineage(owner ?? {}),
  };
}
