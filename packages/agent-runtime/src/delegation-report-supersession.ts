/**
 * Supersession of undelivered delegation reports inside one resumed chain.
 *
 * A `Task(resume)` continuation is a new run on the same chain; creating it
 * never invalidates the ancestor's report. Only a successful descendant report
 * that the parent context actually accepts changes earlier reports' automatic
 * delivery eligibility, and even then the receipt stays truthful: the earlier
 * record is dispositioned as superseded, never marked `reportDelivered`.
 *
 * Chain ordering and identity come from the existing `DelegationChainRegistry`;
 * this module only reads a structural chain view and mutates the explicit
 * disposition field on the records it is given.
 */

export type SupersessionRecord = {
  delegationId: string;
  delegateSessionId?: string;
  /** Direct parent chain id; absent for root-owned records. */
  parentChainId?: string;
  status: string;
  reportDelivered: boolean;
  /** Nested acceptance receipt (ADR 0353): the owning delegating parent
   * accepted this report through its own `message_end` boundary. */
  deliveredToParent?: boolean;
  reportSupersededBy?: string;
  result?: { report?: string };
};

/** Structural view of an existing `DelegationChain`, oldest id first. */
export type SupersessionChain = {
  delegateSessionId: string;
  delegationIds: readonly string[];
};

export type SupersessionChainLookup = (
  delegationId: string,
) => SupersessionChain | undefined;

type RankedRecord<T extends SupersessionRecord> = {
  record: T;
  chain?: SupersessionChain;
  rank: number;
};

/** Only `completed` with a nonblank final report can replace an older report. */
export function hasDeliverableFinalReport(record: SupersessionRecord): boolean {
  return (
    record.status === "completed" &&
    typeof record.result?.report === "string" &&
    record.result.report.trim().length > 0
  );
}

function groupRecords<T extends SupersessionRecord>(
  records: readonly T[],
  lookupChain: SupersessionChainLookup,
  includeConsumed: boolean,
): RankedRecord<T>[][] {
  const groups = new Map<string, RankedRecord<T>[]>();
  records.forEach((record, order) => {
    if (
      !includeConsumed &&
      (record.reportDelivered || record.reportSupersededBy)
    ) {
      return;
    }
    const chain = lookupChain(record.delegationId);
    const key =
      chain?.delegateSessionId ??
      record.delegateSessionId ??
      record.delegationId;
    const index = chain?.delegationIds.indexOf(record.delegationId) ?? -1;
    const group = groups.get(key) ?? [];
    group.push({ record, chain, rank: index >= 0 ? index : order });
    groups.set(key, group);
  });
  return [...groups.values()];
}

function groupPending<T extends SupersessionRecord>(
  records: readonly T[],
  lookupChain: SupersessionChainLookup,
): RankedRecord<T>[][] {
  return groupRecords(records, lookupChain, false);
}

/**
 * One pass over a chain group: the newest record overall (`newest`) and the
 * newest record carrying a deliverable final report
 * (`latestDeliverableSuccess`), or undefined when the group has none.
 * Rank comparison is strict (`>`), so a rank tie keeps the first maximal
 * record encountered — the tie behaviour every selector had when each
 * computed its own maximum. Selectors differ only in which of these they
 * keep (see below); the rank/success arithmetic lives here alone.
 */
function analyzeGroup<T extends SupersessionRecord>(group: readonly RankedRecord<T>[]): {
  newest: RankedRecord<T>;
  latestDeliverableSuccess?: RankedRecord<T>;
} {
  let newest = group[0]!;
  let latestDeliverableSuccess: RankedRecord<T> | undefined;
  for (const entry of group) {
    if (entry.rank > newest.rank) newest = entry;
    if (
      hasDeliverableFinalReport(entry.record) &&
      (!latestDeliverableSuccess || entry.rank > latestDeliverableSuccess.rank)
    ) {
      latestDeliverableSuccess = entry;
    }
  }
  return { newest, latestDeliverableSuccess };
}

function keepAll<T extends SupersessionRecord>(group: readonly RankedRecord<T>[], kept: Set<T>): void {
  for (const entry of group) kept.add(entry.record);
}

/**
 * Narrow the idle wait for a chain that still has an unsuperseded successful
 * report: wait for its newest pending run, so a continuation finishing just
 * after the wait starts cannot let its stale ancestor win the race. Chains
 * without a deliverable success keep every pending run, so a failed, empty,
 * stopped, or aborted continuation never hides the earlier report.
 */
export function selectAutoWaitTargets<T extends SupersessionRecord>(
  records: readonly T[],
  lookupChain: SupersessionChainLookup,
): T[] {
  const kept = new Set<T>();
  for (const group of groupPending(records, lookupChain)) {
    const { newest, latestDeliverableSuccess } = analyzeGroup(group);
    if (!latestDeliverableSuccess) {
      keepAll(group, kept);
      continue;
    }
    kept.add(newest.record);
  }
  return records.filter((record) => kept.has(record));
}

/**
 * Narrow settled records at auto-assembly time. A pending chain with any
 * deliverable success contributes only its newest successful report: a stale
 * ancestor and a new successful descendant are never assembled together, and
 * a failed or empty descendant cannot suppress the earlier success.
 */
export function selectAutoDeliveryCandidates<T extends SupersessionRecord>(
  records: readonly T[],
  lookupChain: SupersessionChainLookup,
): T[] {
  const kept = new Set<T>();
  for (const group of groupPending(records, lookupChain)) {
    const { latestDeliverableSuccess } = analyzeGroup(group);
    if (!latestDeliverableSuccess) {
      keepAll(group, kept);
      continue;
    }
    kept.add(latestDeliverableSuccess.record);
  }
  return records.filter((record) => kept.has(record));
}

/**
 * The nested (delegating parent) automatic selection: implicit finalization
 * (`nextChildReportForDelegation`) and an idless nested `TaskWait` share
 * this. It is NOT the root idle resume, which keeps its own two-stage path
 * (`selectAutoWaitTargets` at wait time, then `selectAutoDeliveryCandidates`
 * at assembly). Callers pass the pending pool (running records plus
 * still-unconsumed settled ones); per chain: a deliverable success with a
 * newer still-running run keeps only that run (wait, never deliver the stale
 * ancestor), a settled chain keeps only its newest successful report, and a
 * chain with no deliverable success keeps every pending record so a failed,
 * empty, stopped, or aborted continuation never hides an earlier report.
 * Explicit by-id reads never pass through here and stay unaffected.
 */
export function selectAutoSelection<T extends SupersessionRecord>(
  records: readonly T[],
  lookupChain: SupersessionChainLookup,
): T[] {
  const kept = new Set<T>();
  for (const group of groupRecords(records, lookupChain, true)) {
    const { newest, latestDeliverableSuccess } = analyzeGroup(group);
    if (!latestDeliverableSuccess) {
      keepAll(group, kept);
      continue;
    }
    if (newest.record.status === "running") {
      kept.add(newest.record);
      continue;
    }
    kept.add(latestDeliverableSuccess.record);
  }
  return records.filter((record) => kept.has(record));
}

/**
 * Apply the acceptance consequence for one receipt batch. Only an accepted
 * successful report supersedes still-undelivered, unsuperseded ancestors on
 * its existing chain. `reportDelivered` is never touched here; the returned
 * ids are the records whose disposition changed. With `ownerParentChainId`
 * the disposition is limited to that direct parent's own children: an
 * accepted record or a candidate owned by anyone else is left untouched,
 * so one branch's acceptance can never erase another branch's report.
 */
export function markSupersededAncestors<T extends SupersessionRecord>(
  acceptedIds: readonly string[],
  records: readonly T[],
  lookupChain: SupersessionChainLookup,
  options?: { ownerParentChainId?: string },
): string[] {
  const byId = new Map(records.map((record) => [record.delegationId, record]));
  const marked: string[] = [];
  for (const acceptedId of acceptedIds) {
    const accepted = byId.get(acceptedId);
    if (!accepted || !hasDeliverableFinalReport(accepted)) continue;
    if (
      options &&
      accepted.parentChainId !== options.ownerParentChainId
    ) {
      continue;
    }
    const chain = lookupChain(acceptedId);
    if (!chain) continue;
    const acceptedIndex = chain.delegationIds.indexOf(acceptedId);
    if (acceptedIndex < 0) continue;
    for (const record of records) {
      if (
        record.delegationId === acceptedId ||
        record.reportDelivered ||
        record.deliveredToParent ||
        record.reportSupersededBy
      ) {
        continue;
      }
      if (options && record.parentChainId !== options.ownerParentChainId) {
        continue;
      }
      if (lookupChain(record.delegationId)?.delegateSessionId !== chain.delegateSessionId) {
        continue;
      }
      const index = chain.delegationIds.indexOf(record.delegationId);
      if (index >= 0 && index < acceptedIndex) {
        record.reportSupersededBy = acceptedId;
        marked.push(record.delegationId);
      }
    }
  }
  return marked;
}
