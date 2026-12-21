/**
 * Scoped delegation ownership (ADR 0353): pure record predicates and
 * spawn/stop/list scoping extracted from `runtime.ts`. No runtime state
 * beyond the records passed in; the runtime owns the registry and calls.
 */

import type { AgentEventEnvelope } from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import type { SettledDelegationInput } from "./delegation-recovery.js";
import { mergeDelegationViews } from "./delegation-recovery.js";
import type { DelegationRecord } from "./runtime.js";
import { taskMessageSnapshot } from "./delegation-message.js";
import { SUBAGENT_TOOL_NAME } from "./subagent.js";
import { listDelegationRecords, stopSubagentRecords } from "./subagent-control.js";

/** Direct children of one delegating run, by parent chain identity. */
export function directChildrenOfRecords(
  records: Iterable<DelegationRecord>,
  parent: DelegationRecord,
): DelegationRecord[] {
  return [...records].filter((record) => record.parentChainId === parent.delegateSessionId);
}

/**
 * Whether a record sits below `ancestor` in the delegation chain
 * (ADR 0353 cascade scope). Walks parent links by chain identity.
 */
export function isDescendantOfRecord(
  records: Iterable<DelegationRecord>,
  record: DelegationRecord,
  ancestor: DelegationRecord,
): boolean {
  const all = [...records];
  const seen = new Set<string>();
  let chainId = record.parentChainId;
  while (chainId && !seen.has(chainId)) {
    if (chainId === ancestor.delegateSessionId) return true;
    seen.add(chainId);
    const parent = all.find((candidate) => candidate.delegateSessionId === chainId);
    chainId = parent?.parentChainId;
  }
  return false;
}

/** Whether a record is a direct child of the given caller scope. */
export function isDirectChildOfRecord(
  record: DelegationRecord,
  caller: DelegationRecord | undefined,
): boolean {
  return caller
    ? record.parentChainId === caller.delegateSessionId
    : record.parentChainId === undefined;
}

/**
 * Effective permission scope for a spawn (ADR 0353 ceiling): the stricter
 * of the delegating caller's scope and the definition's declared scope
 * (`ask` < `accept-edits` < `auto`); `inherit`/absent impose no ceiling.
 */
export function effectiveSpawnPermissionScope(
  callerScope: string | undefined,
  definitionScope: string | undefined,
): string | undefined {
  let effective: string | undefined;
  for (const candidate of [callerScope, definitionScope]) {
    if (!candidate || candidate === "inherit") continue;
    if (
      !effective ||
      candidate === "ask" ||
      (effective === "auto" && candidate === "accept-edits")
    ) {
      effective = candidate;
    }
  }
  return effective;
}

/**
 * Delegating-run activity capture (ADR 0353): fold a delegating record's
 * own settled assistant text into its visible entries (its children's
 * direct-parent history), and capture a settled nested `Task` row the same
 * way the root turn captures its own — otherwise a settled leaf row never
 * reaches history as a Task row owned by the delegating run.
 */
export function captureDelegatingActivity(
  record: DelegationRecord,
  envelope: AgentEventEnvelope,
  deps: {
    delegateToolCalls: Map<string, { name: string; args: unknown }>;
    delegations: Map<string, DelegationRecord>;
    publishDelegationSettlement: (child: DelegationRecord) => void;
  },
): void {
  if (record.visibleEntries && envelope.event.type === "message_end") {
    const message = envelope.event.message;
    // The root projection disqualifies delegate-attributed rows by design;
    // a delegating run's own settled assistant text is extracted directly.
    if (
      message?.role === "assistant" &&
      typeof message.content === "string" &&
      message.content.trim() !== "" &&
      message.status !== "streaming" &&
      message.status !== "error" &&
      !message.isError
    ) {
      record.visibleEntries.push({ role: "assistant", content: message.content });
    }
  }
  if (envelope.event.type === "tool_end" && envelope.event.toolCallId) {
    const tracked = deps.delegateToolCalls.get(envelope.event.toolCallId);
    if (tracked?.name === SUBAGENT_TOOL_NAME && isRecord(envelope.event.result)) {
      const details = envelope.event.result.details;
      const child = isRecord(details) && typeof details.delegationId === "string"
        ? deps.delegations.get(details.delegationId)
        : undefined;
      if (child && !child.taskMessage) {
        child.taskMessage = taskMessageSnapshot({
          toolCallId: envelope.event.toolCallId,
          toolName: SUBAGENT_TOOL_NAME,
          args: tracked.args,
          startedAt: child.startedAt,
          endedAt: Date.now(),
          result: envelope.event.result,
        });
        deps.publishDelegationSettlement(child);
      }
    }
  }
}

/** Who is spawning one `Task` call (ADR 0353): root, delegating caller, or user-direct continue. */
export type SpawnCallerResolution = {
  userSpawn: boolean;
  callerOwnerId?: string;
  callerRecord?: DelegationRecord;
  /** Tool-error text when the owning delegating caller is gone/stale. */
  staleCallerError?: string;
};

export function resolveSpawnCaller(deps: {
  toolCallId: string;
  pendingUserSpawnToolCallId: string | undefined;
  mutationOwners: Map<string, string>;
  delegations: Map<string, DelegationRecord>;
}): SpawnCallerResolution {
  const userSpawn = deps.pendingUserSpawnToolCallId === deps.toolCallId;
  const callerOwnerId = deps.mutationOwners.get(deps.toolCallId);
  const callerRecord = callerOwnerId
    ? deps.delegations.get(callerOwnerId)
    : undefined;
  return {
    userSpawn,
    ...(callerOwnerId ? { callerOwnerId } : {}),
    ...(callerRecord ? { callerRecord } : {}),
    ...(callerOwnerId && (!callerRecord || callerRecord.status !== "running")
      ? {
          staleCallerError:
            "The delegating subagent that owns this call is no longer running, so this delegation cannot start.",
        }
      : {}),
  };
}

/** Hard depth bound (ADR 0353): a delegating child spawns leaf definitions only. */
export function spawnDepthErrorText(
  callerRecord: DelegationRecord | undefined,
  definitionName: string,
  definitionCanDelegate: boolean | undefined,
): string | undefined {
  if (!callerRecord || !definitionCanDelegate) return undefined;
  return `The ${definitionName} subagent can delegate, and a delegating subagent may spawn only leaf subagents. Start a non-delegating subagent instead.`;
}

/**
 * Direct-parent resume scope (ADR 0353), model path only: the root resumes
 * root-owned chains; a delegating subagent resumes its own direct children.
 * User-direct continue (any chain) is exempt and validated by its own route.
 */
export function resumeScopeErrorText(options: {
  resumedParentChainId: string | undefined;
  callerRecord: DelegationRecord | undefined;
  callerOwnerId: string | undefined;
  userSpawn: boolean;
  resumeId: string;
}): string | undefined {
  if (options.userSpawn) return undefined;
  if (options.callerRecord) {
    return options.resumedParentChainId !== options.callerRecord.delegateSessionId
      ? `Delegation "${options.resumeId}" is not a direct child of this subagent, so it cannot be resumed from here.`
      : undefined;
  }
  return !options.callerOwnerId && options.resumedParentChainId !== undefined
    ? `Delegation "${options.resumeId}" belongs to a delegating subagent, not the main agent, so it cannot be resumed directly.`
    : undefined;
}

/**
 * Scoped `TaskList` read (ADR 0353): a delegating caller sees only its
 * direct children; the root sees only root-owned delegations.
 */
export function executeScopedTaskList(deps: {
  callerRecord: DelegationRecord | undefined;
  liveRecords: DelegationRecord[];
  recoveredRecords: Parameters<typeof mergeDelegationViews>[1];
}): ReturnType<typeof listDelegationRecords> {
  const views = mergeDelegationViews(deps.liveRecords, deps.recoveredRecords);
  const scoped = deps.callerRecord
    ? views.filter((view) => view.parentChainId === deps.callerRecord?.delegateSessionId)
    : views.filter((view) => view.parentDelegationId === undefined);
  return listDelegationRecords(scoped);
}

/**
 * Scoped stop (ADR 0353): a model caller stops only its own chain subtree;
 * the user route (no caller) may stop any chain, cascade included.
 */
export async function stopScopedDelegations(deps: {
  records: DelegationRecord[];
  ids: string[];
  caller?: DelegationRecord;
}): Promise<ReturnType<typeof stopSubagentRecords>> {
  const { records: all, ids, caller } = deps;
  if (!caller) return stopSubagentRecords(all, ids);
  const scoped = all.filter(
    (record) =>
      record.parentChainId === caller.delegateSessionId ||
      isDescendantOfRecord(all, record, caller),
  );
  const effectiveIds = ids.length
    ? ids.filter((id) => scoped.some((record) => record.delegationId === id))
    : scoped
        .filter((record) => record.parentChainId === caller.delegateSessionId)
        .map((record) => record.delegationId);
  return stopSubagentRecords(scoped, effectiveIds);
}

/** Parent-ownership fields for a new spawn record / chain start (ADR 0353). */
export function spawnParentFields(
  callerRecord: DelegationRecord | undefined,
  resumedChain:
    | { parentChainId?: string; parentDelegationId?: string }
    | undefined,
): { parentDelegationId: string; parentChainId: string } | Record<string, never> {
  if (callerRecord) {
    return {
      parentDelegationId: callerRecord.delegationId,
      parentChainId: callerRecord.delegateSessionId,
    };
  }
  if (resumedChain?.parentChainId) {
    return {
      parentDelegationId: resumedChain.parentDelegationId ?? resumedChain.parentChainId,
      parentChainId: resumedChain.parentChainId,
    };
  }
  return {};
}

/** Root-owned, current-turn, undelivered pending delegations (idle-resume set). */
export function isPendingCurrentTurnDelegation(
  record: DelegationRecord,
  turnId: string | undefined,
  turnEpoch: number,
): boolean {
  return (
    record.parentChainId === undefined &&
    record.parentTurnId === turnId &&
    record.startedEpoch === turnEpoch &&
    !record.reportDelivered &&
    !record.reportSupersededBy &&
    record.status !== "stopped" &&
    record.status !== "aborted"
  );
}

/** Root-owned delegations started by the current turn and still running. */
export function isCurrentTurnDelegation(
  record: DelegationRecord,
  turnId: string | undefined,
  turnEpoch: number,
): boolean {
  return (
    record.parentChainId === undefined &&
    record.parentTurnId === turnId &&
    record.startedEpoch === turnEpoch &&
    record.status === "running"
  );
}

/** Records of the live parent turn, still running (idle-resume gate). */
export function currentTurnDelegationRecords(
  records: Iterable<DelegationRecord>,
  turnId: string | undefined,
  turnEpoch: number,
): DelegationRecord[] {
  return [...records].filter((record) =>
    isCurrentTurnDelegation(record, turnId, turnEpoch),
  );
}

/** Current-turn children whose report the parent has not seen yet. */
export function pendingCurrentTurnDelegationRecords(
  records: Iterable<DelegationRecord>,
  turnId: string | undefined,
  turnEpoch: number,
): DelegationRecord[] {
  return [...records].filter((record) =>
    isPendingCurrentTurnDelegation(record, turnId, turnEpoch),
  );
}

/** Recovery-cache input held from one settled live record (ADR 0353 fields included). */
export function settledDelegationInputFromRecord(
  record: DelegationRecord,
): SettledDelegationInput {
  return {
    delegationId: record.delegationId,
    parentToolCallId: record.parentToolCallId,
    agentName: record.agentName,
    modelId: record.modelId,
    thinkingLevel: record.thinkingLevel,
    status: record.status,
    startedAt: record.startedAt,
    ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
    lastActivityAt: record.lastActivityAt,
    turns: record.result?.turns ?? record.turns,
    toolCalls: record.result?.toolCalls ?? record.toolCalls,
    ...(record.usage ? { usage: record.usage } : {}),
    ...(record.result?.throughput ? { throughput: record.result.throughput } : {}),
    ...(record.contextTokens !== undefined ? { contextTokens: record.contextTokens } : {}),
    ...(record.lastToolName ? { lastToolName: record.lastToolName } : {}),
    ...(record.resumedFrom ? { resumedFrom: record.resumedFrom } : {}),
    ...(record.parentDelegationId ? { parentDelegationId: record.parentDelegationId } : {}),
    ...(record.parentChainId ? { parentChainId: record.parentChainId } : {}),
    ...(record.userInterventions && record.userInterventions.length > 0
      ? { userInterventions: [...record.userInterventions] }
      : {}),
    ...(record.handoffCheckpoint ? { handoffCheckpoint: record.handoffCheckpoint } : {}),
    ...(record.handoffCheckpointError
      ? { handoffCheckpointError: record.handoffCheckpointError }
      : {}),
    ...(record.result?.error ? { error: record.result.error } : {}),
    ...(record.result?.report ? { report: record.result.report } : {}),
  };
}

/**
 * No-orphan cascade (ADR 0353): abort every still-running direct child of a
 * settling delegating run; each child's own settlement cascades in turn.
 */
export function abortRunningDirectChildren(
  records: Iterable<DelegationRecord>,
  parent: DelegationRecord,
): void {
  for (const child of records) {
    if (child.status === "running" && child.parentChainId === parent.delegateSessionId) {
      child.abort();
    }
  }
}

/**
 * Synchronous spawn admission (ADR 0353 fairness under parallel `Task`):
 * a spawn that is past every check but still awaiting seed/worktree
 * preparation holds a reservation, so the session concurrency cap and
 * the one-live-run-per-chain rule are decided atomically at reserve
 * time instead of racing the awaits that follow. The reservation is
 * released when the record registers (it then counts as running) or
 * when admission fails downstream (no record, no orphan worktree).
 */
export type SpawnAdmissionState = {
  reservations: number;
  chainKeys: Set<string>;
};

export function createSpawnAdmissionState(): SpawnAdmissionState {
  return { reservations: 0, chainKeys: new Set<string>() };
}

export function tryReserveSpawn(
  state: SpawnAdmissionState,
  runningCount: number,
  max: number,
  chainKey?: string,
): "ok" | "cap" | "chain" {
  if (chainKey && state.chainKeys.has(chainKey)) return "chain";
  if (runningCount + state.reservations >= max) return "cap";
  state.reservations += 1;
  if (chainKey) state.chainKeys.add(chainKey);
  return "ok";
}

export function releaseSpawnReservation(
  state: SpawnAdmissionState,
  chainKey?: string,
): void {
  if (state.reservations > 0) state.reservations -= 1;
  if (chainKey) state.chainKeys.delete(chainKey);
}

/** Drop oldest finished records past the retention cap; running stay. */
export function pruneFinishedDelegationRecords(
  records: Map<string, DelegationRecord>,
  maxRetained: number,
): void {
  const finished = [...records.values()]
    .filter((record) => record.status !== "running")
    .sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0));
  const excess = finished.length - maxRetained;
  for (const record of finished.slice(0, Math.max(0, excess))) {
    records.delete(record.delegationId);
  }
}

/** Ids of every delegation still working; a resume of one is a queueing attempt. */
export function executingDelegationIds(records: Iterable<DelegationRecord>): string[] {
  return [...records].filter((record) => record.status === "running").map((record) => record.delegationId);
}

/** Records a program wait may target: explicit ids, else the pending set. */
export function recordsForProgramWaitQuery(
  records: Iterable<DelegationRecord>,
  pendingCurrentTurn: DelegationRecord[],
  query: { ids?: readonly string[] },
): DelegationRecord[] {
  if (query.ids && query.ids.length > 0) {
    const wanted = new Set(query.ids.map(String));
    return [...records].filter((record) => wanted.has(record.delegationId));
  }
  return pendingCurrentTurn;
}

/**
 * Abort running records owned by a previous turn. A run with no
 * recorded parent turn cannot report anywhere; leave it rather than
 * aborting work this turn never owned.
 */
export function abortStaleTurnDelegationRecords(
  records: Iterable<DelegationRecord>,
  turnId: string | undefined,
): void {
  for (const record of records) {
    if (record.status !== "running") continue;
    if (record.parentTurnId === undefined) continue;
    if (record.parentTurnId !== turnId) record.abort();
  }
}

/**
 * Abort running delegations, optionally limited to the live parent
 * turn so a parent failure cannot cancel a run an earlier turn started.
 */
export function abortRunningDelegationRecords(
  records: Iterable<DelegationRecord>,
  opts: { parentErrorInterrupted: boolean; onlyCurrentTurn: boolean; turnId: string | undefined },
): void {
  for (const record of records) {
    if (record.status !== "running") continue;
    if (opts.onlyCurrentTurn && record.parentTurnId !== opts.turnId) continue;
    record.parentErrorInterrupted = opts.parentErrorInterrupted;
    record.abort();
  }
}

/**
 * Caller-scope views over the live registry (ADR 0353): the delegating
 * caller a scoped tool call belongs to, its direct children, and the
 * direct-child predicate. Holds the registry by reference, so views
 * always read current records.
 */
export class DelegationScope {
  constructor(
    private readonly delegations: Map<string, DelegationRecord>,
    private readonly mutationOwners: Map<string, string>,
  ) {}

  callerRecordFor(toolCallId: string): DelegationRecord | undefined {
    const owner = this.mutationOwners.get(toolCallId);
    return owner ? this.delegations.get(owner) : undefined;
  }

  directChildrenOf(parent: DelegationRecord): DelegationRecord[] {
    return directChildrenOfRecords(this.delegations.values(), parent);
  }

  isDirectChildOf(
    record: DelegationRecord,
    caller: DelegationRecord | undefined,
  ): boolean {
    return isDirectChildOfRecord(record, caller);
  }
}
