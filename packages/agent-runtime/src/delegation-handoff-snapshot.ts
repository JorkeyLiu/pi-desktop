/**
 * Read-only direct-child delegation facts for the isolated automatic
 * handoff summary request (main session and delegating subagents share
 * this one scope). Derived fresh from the live delegation records the
 * runtime already owns — never from recovered history — and purely:
 * building a snapshot calls no wait/list/claim/delivery path and
 * mutates no record, so a handoff can never consume a report, wake a
 * run, or strand a pending delegation.
 *
 * Eligibility mirrors the authoritative delivery pools:
 * - root caller: the current-turn pending set (`parentTurnId` +
 *   `startedEpoch`, undelivered and unconsumed), exactly the records
 *   idle-resume would deliver from;
 * - delegating caller: its direct children that are running or carry
 *   an unconsumed report, exactly the idless nested `TaskWait` /
 *   implicit-finalization pool.
 * In both scopes a settled record additionally needs an actual
 * nonblank `result.report` awaiting collection (stopped/aborted
 * reports count like completed ones); delivered, claimed, and
 * superseded rows are excluded everywhere. The survivors pass through
 * the existing pure supersession selection (`selectAutoSelection`),
 * so a stale ancestor on a resumed chain never leaks beside — or
 * ahead of — its newer run.
 *
 * Entries carry only agent, id, status, and — when the spawning
 * `Task` call recorded an actual short `description` — that trimmed
 * label. The full brief (`task`) and the report body never ride
 * along, and there is no objective fallback: a missing or oversized
 * description simply omits the field.
 */

import { isRecord } from "./agent-messages.js";
import {
  isDirectChildOfRecord,
  isPendingCurrentTurnDelegation,
  isUnconsumedReport,
} from "./delegation-ownership.js";
import {
  selectAutoSelection,
  type SupersessionChainLookup,
} from "./delegation-report-supersession.js";
import type { HandoffDelegationSnapshot } from "./pi-runtime-compaction-summary.js";
import type { DelegationRecord } from "./runtime.js";

/** Longest `description` still treated as the short label it is meant to be. */
export const DELEGATION_HANDOFF_DESCRIPTION_MAX_CHARS = 200;

function shortDescription(record: DelegationRecord): string | undefined {
  const toolArgs = record.taskMessage?.toolArgs;
  if (!isRecord(toolArgs)) return undefined;
  const raw = toolArgs.description;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > DELEGATION_HANDOFF_DESCRIPTION_MAX_CHARS) {
    return undefined;
  }
  return trimmed;
}

function hasAwaitingCollectionReport(record: DelegationRecord): boolean {
  return (
    typeof record.result?.report === "string" &&
    record.result.report.trim().length > 0
  );
}

export function buildDelegationHandoffSnapshot(input: {
  /** Live delegation records only (the runtime registry's current view). */
  records: Iterable<DelegationRecord>;
  /**
   * The delegating caller whose direct children are in scope. Omit for
   * the root (main session) scope, which additionally requires the
   * caller's current turn identity.
   */
  caller?: DelegationRecord;
  /** Root scope only: turn id of the live parent turn. */
  rootTurnId?: string;
  /** Root scope only: epoch of the live parent turn. */
  rootTurnEpoch?: number;
  /** Chain registry lookup for the pure supersession selection. */
  lookupChain: SupersessionChainLookup;
}): HandoffDelegationSnapshot {
  const pool = [...input.records].filter((record) => {
    if (!isDirectChildOfRecord(record, input.caller)) return false;
    if (record.reportDelivered) return false;
    if (!isUnconsumedReport(record)) return false;
    if (!input.caller) {
      if (
        !isPendingCurrentTurnDelegation(
          record,
          input.rootTurnId,
          input.rootTurnEpoch ?? -1,
        )
      ) {
        return false;
      }
    }
    if (record.status === "running") return true;
    return hasAwaitingCollectionReport(record);
  });
  return selectAutoSelection(pool, input.lookupChain).map((record) => {
    const description = shortDescription(record);
    return {
      agent: record.agentName,
      id: record.delegationId,
      status: record.status,
      ...(description ? { description } : {}),
    };
  });
}
