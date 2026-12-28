import type { ThinkingLevel, UiMessage } from "@pi-desktop/shared";
import { THINKING_LEVELS } from "@pi-desktop/shared";
import type { SubagentRun } from "../../../lib/assistant-turns";
import { delegateRecordedAgentName } from "../../../lib/subagent-task-call";
import { toolResultPayload } from "../../../lib/tool-presentation";

/**
 * The recorded name this delegation ran under, by the one fallback rule in
 * `subagent-task-call`: the name the child's own rows folded into its run,
 * then projected child-run facts, then the name its `Task` result recorded,
 * then the requested `agent` id exactly as dispatched.
 */
export function delegateAgentName(
  message: UiMessage,
  delegate?: SubagentRun,
): string {
  return delegateRecordedAgentName(message, delegate?.agentName);
}

/** Effective model resolved for this delegation, recorded by the Task result. */
export function delegateModelId(message: UiMessage): string {
  const payload = toolResultPayload(message);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "";
  }
  const modelId = (payload as { modelId?: unknown }).modelId;
  return typeof modelId === "string" ? modelId.trim() : "";
}

/** Effective thinking level resolved for this delegation, from the Task result.
 * `off` and `omit` deliberately have no visible suffix. */
export function delegateThinkingLevel(message: UiMessage): ThinkingLevel | undefined {
  const payload = toolResultPayload(message);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return undefined;
  }
  const value = (payload as { thinkingLevel?: unknown }).thinkingLevel;
  if (
    typeof value !== "string" ||
    value === "off" ||
    !THINKING_LEVELS.includes(value as ThinkingLevel)
  ) {
    return undefined;
  }
  return value as ThinkingLevel;
}

/**
 * Copies a run row's command from its head. The expanded body holds only the
 * output, so this is the one place the command can be taken from (D226).
 */

/**
 * The delegation a `TaskSteer` row targets: the `delegationId` the model sent,
 * trimmed. A steer call carries only `delegationId` and `message` — never the
 * target's title or agent — so anything else on the row is not a target.
 */
export function steerTargetDelegationId(message: UiMessage): string {
  const args = message.toolArgs;
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const delegationId = (args as { delegationId?: unknown }).delegationId;
  return typeof delegationId === "string" ? delegationId.trim() : "";
}
