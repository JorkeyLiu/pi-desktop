import type { UiMessage } from "@pi-desktop/shared";
import { delegationIdForMessage } from "./subagent-panel";
import { resumeArgOf } from "./subagent-task-call";

/**
 * The chain-fact comparison the incremental chain cursor applies to a
 * replaced row, extracted verbatim so a second consumer (the live gate's
 * owned-row patch) judges "the chain membership cannot have moved" by the
 * same fields instead of keeping a parallel copy that can drift.
 *
 * Every field chain membership reads from a row: whether it is a `Task`
 * call, the call and parent identities, the run state acceptance judges,
 * and the resume/delegation identities the edges are built from. Text,
 * thinking, usage and tool output are never read by membership.
 */
export function sameChainFacts(previous: UiMessage, next: UiMessage): boolean {
  return previous.id === next.id &&
    previous.role === next.role &&
    previous.toolName === next.toolName &&
    previous.toolCallId === next.toolCallId &&
    previous.parentToolCallId === next.parentToolCallId &&
    previous.toolStatus === next.toolStatus &&
    resumeArgOf(previous) === resumeArgOf(next) &&
    delegationIdForMessage(previous) === delegationIdForMessage(next) &&
    detailsDelegationId(previous) === detailsDelegationId(next);
}

/**
 * Whether two rows carry the same credited child-run facts. Compared field
 * by field (usage by reference, never serialized) so a facts-only change on
 * a retained `Task` row is visible to every reuse judgement that reads run
 * facts, while an unchanged facts object stays equal.
 */
export function sameChildRunFacts(previous: UiMessage, next: UiMessage): boolean {
  const a = previous.childRunFacts;
  const b = next.childRunFacts;
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.firstAgentName === b.firstAgentName &&
    a.hasRunFacts === b.hasRunFacts &&
    a.hasAnswer === b.hasAnswer &&
    a.latestUsage === b.latestUsage
  );
}

/**
 * The `details.delegationId` the resume-link map is built from
 * (`delegationChainMaps`): a different extraction than
 * `delegationIdForMessage`, which also reads a top-level envelope field.
 * Both must match, or a shape change between the two payload forms could
 * reuse a chain the full analysis would resolve differently.
 */
function detailsDelegationId(message: UiMessage): string | undefined {
  const result = message.toolResult;
  const details =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as { details?: unknown }).details
      : undefined;
  const delegationId =
    details && typeof details === "object" && !Array.isArray(details)
      ? (details as { delegationId?: unknown }).delegationId
      : undefined;
  return typeof delegationId === "string" && delegationId ? delegationId : undefined;
}
