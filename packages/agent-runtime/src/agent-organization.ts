/**
 * Organization-derived delegation admission, working-slot accounting, and
 * ancestor guards (ADR 0354).
 *
 * One organization snapshot governs one execution tree: the catalog handed
 * to the root runtime at launch is frozen for the session, and every
 * descendant run inherits that same snapshot, so an organization edit mid-
 * execution can never reparent work that is already running. A new session
 * (or a relaunched runtime) resolves a fresh catalog.
 *
 * Delegation itself is never a definition property: a caller may spawn a
 * target iff the target is a strict, availability-reachable descendant of
 * the caller's agent id in the snapshot (`canAgentDelegateTo`). The actual
 * execution parent is still the live run that issued the `Task` call —
 * organization decides candidacy, execution records decide ownership.
 *
 * Concurrency counts work, not org chart depth. A running run occupies a
 * working slot only while it is doing its own work: a coordinator that
 * has launched children and is blocked waiting for their reports (in
 * `TaskWait`, or between turns awaiting child-report delivery) holds no
 * slot, so a chain of coordinators each waiting on one child never fills
 * the pool and starves the leaf that still needs to start. Admission is
 * checked synchronously at spawn time (atomic with the reservation that
 * follows), over-admission fails explicitly without queueing, and the
 * slot is released on settlement or cancellation.
 */

import {
  agentOrganizationDescendants,
  canAgentDelegateTo,
  isAgentEnabled,
  type AgentCatalog,
  type AgentDefinition,
} from "@pi-desktop/shared";

/** Running runs doing their own work at one moment, session-wide. */
export const MAX_PARALLEL_WORKING_DELEGATIONS = 10;

/** The agent ids currently enabled in the snapshot (root-launchable set). */
export function enabledAgentIds(
  catalog: Pick<AgentCatalog, "agents"> | undefined,
): Set<string> {
  return new Set((catalog?.agents ?? []).filter(isAgentEnabled).map((agent) => agent.id));
}

/** Definitions by id, first row wins (catalog rows are id-unique by construction). */
export function agentDefinitionsById(
  catalog: Pick<AgentCatalog, "agents"> | undefined,
): Map<string, AgentDefinition> {
  const byId = new Map<string, AgentDefinition>();
  for (const agent of catalog?.agents ?? []) {
    if (!byId.has(agent.id)) byId.set(agent.id, agent);
  }
  return byId;
}

/**
 * Strict descendants of `callerId` reachable in the snapshot: every node
 * on the path is present and enabled; a missing/disabled intermediate
 * blocks its whole subtree.
 */
export function reachableDescendantIds(
  catalog: Pick<AgentCatalog, "organization">,
  callerId: string,
  availableIds: ReadonlySet<string>,
): string[] {
  return agentOrganizationDescendants(catalog.organization, callerId, availableIds);
}

/** Whether `callerId` may spawn `targetId` under the snapshot. */
export function mayDelegateTo(
  catalog: Pick<AgentCatalog, "organization">,
  callerId: string,
  targetId: string,
  availableIds: ReadonlySet<string>,
): boolean {
  return canAgentDelegateTo(catalog.organization, callerId, targetId, availableIds);
}

/**
 * The ancestor agent ids of one execution, root first: the root agent,
 * then each delegating ancestor down to the direct execution parent.
 * Used as the dynamic guard: a spawn whose target already appears in
 * this chain would close a cycle in the execution tree even if a
 * (snapshot-external) organization edit rewrote the forest meanwhile.
 */
export function executionAncestorAgentIds(
  rootAgentId: string,
  ancestorAgentIds: readonly string[],
): string[] {
  return [rootAgentId, ...ancestorAgentIds];
}

/**
 * Guard one spawn against execution cycles: the target must not already
 * be an ancestor (or the caller itself) of this execution. Returns the
 * refusal text, or `undefined` when the spawn may proceed on this axis.
 * Availability/reachability is the caller's other predicate.
 */
export function executionCycleErrorText(options: {
  callerAgentId: string;
  targetAgentId: string;
  ancestorAgentIds: readonly string[];
}): string | undefined {
  const { callerAgentId, targetAgentId, ancestorAgentIds } = options;
  if (targetAgentId === callerAgentId || ancestorAgentIds.includes(targetAgentId)) {
    return (
      `Agent "${targetAgentId}" is already an ancestor of this execution, so spawning it ` +
      `from "${callerAgentId}" would close a delegation cycle. Choose a different agent.`
    );
  }
  return undefined;
}

/** Minimal record view working-slot accounting reads. */
export type WorkingSlotRecord = {
  delegationId: string;
  status: string;
  /** Parent chain id for direct-children matching; absent for root-owned. */
  parentChainId?: string;
  /** This run's own chain id, as its children name it. */
  delegateSessionId: string;
  /** True while the run is blocked waiting for direct-child reports. */
  awaitingChildReports?: boolean;
};

/**
 * Whether a running record currently occupies a working slot: it counts
 * once it is neither blocked on direct children nor merely a coordinator
 * whose direct children are all that is running beneath it. A run with
 * at least one running direct child is waiting on them (explicitly in
 * `TaskWait` or implicitly between turns); the flag covers the window
 * where children settled and their reports are undelivered.
 */
export function recordHoldsWorkingSlot(
  record: WorkingSlotRecord,
  runningChainIds: ReadonlySet<string>,
): boolean {
  if (record.status !== "running") return false;
  if (record.awaitingChildReports) return false;
  // Blocked on direct children: some running record names this run's
  // chain as its parent.
  return !runningChainIds.has(record.delegateSessionId);
}

/** Running records currently counted against the working-slot cap. */
export function workingDelegationCount(
  records: Iterable<WorkingSlotRecord>,
): number {
  const all = [...records];
  const runningChainIds = new Set(
    all
      .filter((record) => record.status === "running" && record.parentChainId !== undefined)
      .map((record) => record.parentChainId as string),
  );
  return all.filter((record) => recordHoldsWorkingSlot(record, runningChainIds)).length;
}

/**
 * Admission decision for one spawn, decided synchronously: a spawn
 * reserves a slot iff the current working count (live records plus
 * in-flight reservations) is below the cap. Every new run performs work
 * when it starts, so it reserves; once it blocks on its own children it
 * stops counting and its children take over the accounting. Refusal is
 * explicit — no queueing, no hidden depth limit.
 */
export function tryAdmitWorkingSpawn(options: {
  records: Iterable<WorkingSlotRecord>;
  reservations: number;
  maxWorking?: number;
  /** Whether the new run will itself do work now (vs. immediately wait). */
  childPerformsWork: boolean;
}): "ok" | "cap" {
  if (!options.childPerformsWork) return "ok";
  const max = options.maxWorking ?? MAX_PARALLEL_WORKING_DELEGATIONS;
  const used = workingDelegationCount(options.records) + options.reservations;
  return used >= max ? "cap" : "ok";
}

/** Explicit over-cap refusal text naming the working cap. */
export function workingCapErrorText(
  maxWorking: number = MAX_PARALLEL_WORKING_DELEGATIONS,
): string {
  return (
    `${maxWorking} delegations are already doing work in this session. ` +
    `Wait for some with TaskWait or stop them with TaskStop before delegating more.`
  );
}
