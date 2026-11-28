import type {
  PlanProposal,
  PlanningStateEvent,
} from "@pi-desktop/shared";

export function isPendingPlan(
  proposal: Pick<PlanProposal, "status"> | null | undefined,
): boolean {
  return proposal?.status === "pending";
}

/**
 * Host execution notifications may carry only the execution descriptor. Keep
 * that update attached to the last immutable proposal for its session so a
 * session switch never loses the latest Plan status.
 */
export function mergePlanCheckpoint(
  current: PlanProposal | undefined,
  event: PlanningStateEvent,
): PlanProposal | undefined {
  if (event.proposal) return event.proposal;
  if (!current) return undefined;
  if (event.proposalId && event.proposalId !== current.id) return current;

  const next: PlanProposal = { ...current };
  if (event.kind !== undefined) next.kind = event.kind;
  if (event.title !== undefined) next.title = event.title;
  if (event.question !== undefined) next.question = event.question;
  if (event.artifact !== undefined) next.artifact = event.artifact;
  if (event.version !== undefined) next.version = event.version;
  if (event.executionId !== undefined) next.executionId = event.executionId;
  if (event.executionState !== undefined) {
    next.executionState = event.executionState;
    if (current.status === "pending") {
      next.status = "approved";
      next.action = "approve";
    }
  }

  // A host state transition without a proposal still closes a pending row.
  // The exact terminal proposal is preferred whenever the host includes it.
  if (current.status === "pending" && event.state === "planning") {
    next.status = "interrupted";
  } else if (current.status === "pending" && event.state === "inactive") {
    next.status = "approved";
    next.action = "approve";
  }
  return next;
}
