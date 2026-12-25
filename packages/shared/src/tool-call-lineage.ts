import type { AgentEventEnvelope, UiMessage } from "./types.js";

/** Task ownership and tool nesting are independent relationships. */
export type ToolCallLineage = Pick<
  AgentEventEnvelope,
  "parentToolCallId" | "nestedParentToolCallId" | "agentName"
>;

export function toolCallLineage(source: ToolCallLineage, fallback: ToolCallLineage = {}): ToolCallLineage {
  source = {
    parentToolCallId: source.parentToolCallId || fallback.parentToolCallId,
    nestedParentToolCallId: source.nestedParentToolCallId || fallback.nestedParentToolCallId,
    agentName: source.agentName || fallback.agentName,
  };
  return {
    ...(source.parentToolCallId ? { parentToolCallId: source.parentToolCallId } : {}),
    ...(source.nestedParentToolCallId
      ? { nestedParentToolCallId: source.nestedParentToolCallId }
      : {}),
    ...(source.agentName ? { agentName: source.agentName } : {}),
  };
}

/**
 * The provider-issued tool call id a persisted tool row may carry: only the
 * trusted Runtime's top-level `tool_end` field, verbatim. Anything else —
 * an absent or empty value, a non-string smuggled through untyped JSON, or a
 * same-named field inside the tool-provided result/`details` — yields
 * `undefined`, so a tool can never mint its own provider identity. The
 * execution identity remains the existing `toolCallId`, row id, and parent
 * chain; this value is a persistence aid only.
 */
export function trustedProviderToolCallId(event: {
  providerToolCallId?: unknown;
}): string | undefined {
  const value = event.providerToolCallId;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function tagMessageToolLineage(
  message: UiMessage,
  source: ToolCallLineage,
): UiMessage {
  if (!source.parentToolCallId && !source.nestedParentToolCallId && !source.agentName) {
    return message;
  }
  return { ...message, ...toolCallLineage(source) };
}
