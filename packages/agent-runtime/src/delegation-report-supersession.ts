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
  status: string;
  reportDelivered: boolean;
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

function groupPending<T extends SupersessionRecord>(
  records: readonly T[],
  lookupChain: SupersessionChainLookup,
): RankedRecord<T>[][] {
  const groups = new Map<string, RankedRecord<T>[]>();
  records.forEach((record, order) => {
    if (record.reportDelivered || record.reportSupersededBy) return;
    const chain = lookupChain(record.delegationId);
    const key =
      chain?.delegateSessionId ??
      record.delegateSessionId ??
      `delegation:${record.delegationId}`;
    const index = chain?.delegationIds.indexOf(record.delegationId) ?? -1;
    const group = groups.get(key) ?? [];
    group.push({ record, chain, rank: index >= 0 ? index : order });
    groups.set(key, group);
  });
  return [...groups.values()];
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
    if (!group.some((entry) => hasDeliverableFinalReport(entry.record))) {
      for (const entry of group) kept.add(entry.record);
      continue;
    }
    let newest = group[0]!;
    for (const entry of group) {
      if (entry.rank > newest.rank) newest = entry;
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
    const successful = group.filter((entry) =>
      hasDeliverableFinalReport(entry.record),
    );
    if (successful.length === 0) {
      for (const entry of group) kept.add(entry.record);
      continue;
    }
    let latest = successful[0]!;
    for (const entry of successful) {
      if (entry.rank > latest.rank) latest = entry;
    }
    kept.add(latest.record);
  }
  return records.filter((record) => kept.has(record));
}

/**
 * Apply the acceptance consequence for one receipt batch. Only an accepted
 * successful report supersedes still-undelivered, unsuperseded ancestors on
 * its existing chain. `reportDelivered` is never touched here; the returned
 * ids are the records whose disposition changed.
 */
export function markSupersededAncestors<T extends SupersessionRecord>(
  acceptedIds: readonly string[],
  records: readonly T[],
  lookupChain: SupersessionChainLookup,
): string[] {
  const byId = new Map(records.map((record) => [record.delegationId, record]));
  const marked: string[] = [];
  for (const acceptedId of acceptedIds) {
    const accepted = byId.get(acceptedId);
    if (!accepted || !hasDeliverableFinalReport(accepted)) continue;
    const chain = lookupChain(acceptedId);
    if (!chain) continue;
    const acceptedIndex = chain.delegationIds.indexOf(acceptedId);
    if (acceptedIndex < 0) continue;
    for (const record of records) {
      if (
        record.delegationId === acceptedId ||
        record.reportDelivered ||
        record.reportSupersededBy
      ) {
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
