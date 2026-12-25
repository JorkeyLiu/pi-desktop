/**
 * Scoped `TaskWait` execution (ADR 0353 caller scoping over the ADR 0089
 * wait machinery), extracted from `runtime.ts`. Waiting, delivery
 * receipts, and wait activity stay behind the host seam; this module owns
 * only target resolution and result finalization for one call.
 */

import type { AgentToolResult } from "@earendil-works/pi-agent-core";
import type { createDelegationCoordinator } from "./delegation-coordinator.js";
import type { DeliveryBatch } from "./delivery-receipt.js";
import {
  recoveredWaitNote,
  snapshotRecoveredDelegation,
  type RecoveredDelegation,
} from "./delegation-recovery.js";
import { isRecord } from "./agent-messages.js";
import { isUnconsumedReport } from "./delegation-ownership.js";
import {
  selectAutoSelection,
  type SupersessionChain,
} from "./delegation-report-supersession.js";
import type { DelegationRecord } from "./runtime.js";
import { finalizeWaitResult } from "./subagent-control.js";
import { snapshotWaitRecord } from "./subagent-progress.js";
import type { WakeWaitOutcome } from "./subagent-wakeup.js";
import type { RunControl } from "./run-control.js";

/** Runtime state the scoped `TaskWait` orchestration reads and mutates. */
export type TaskWaitHost = {
  delegations: Map<string, DelegationRecord>;
  callerRecordFor: (toolCallId: string) => DelegationRecord | undefined;
  isDirectChildOf: (record: DelegationRecord, caller: DelegationRecord | undefined) => boolean;
  directChildrenOf: (parent: DelegationRecord) => DelegationRecord[];
  recordsForProgramWait: (query: { ids?: readonly string[] }) => DelegationRecord[];
  lookupRecovered: (delegationId: string) => RecoveredDelegation | undefined;
  programCoordinator: () => ReturnType<typeof createDelegationCoordinator>;
  beginDelegationWait: (targets: DelegationRecord[]) => void;
  endDelegationWait: () => void;
  /**
   * The caller run's own steering control (see `run-control.ts`):
   * the live run's own instance for a delegating caller, the active
   * prompt's instance for the main run. Absent only when the caller
   * has no live run (a recovered record): pending-steer reads then
   * correctly report nothing pending, because a recovered run owns
   * no live lifecycle — there is no cross-run fallback predicate.
   */
  runControlFor?: (caller: DelegationRecord | undefined) => RunControl | undefined;
  /**
   * Whether a steering interrupt may be reported for this caller: the
   * root guard (not cancelled/disposed/errored) for the main run, the
   * caller run's own liveness for a delegating child. Cancellation
   * through the wait signal itself is guarded separately by the caller.
   */
  interruptGuard?: (caller: DelegationRecord | undefined) => boolean;
  registerWakeWaiter: (listener: () => void) => () => void;
  /** Chain view for automatic idless selection: the session's chain
   * registry lookup. Chain order always comes from the registry, never
   * from a lookup re-derived from the live records. */
  lookupChain: (delegationId: string) => SupersessionChain | undefined;
  runCancelled: () => boolean;
  disposed: () => boolean;
  turnHadError: () => boolean;
  /** Register a wait-result receipt in the caller's own owner log (the
   * root log when there is no delegating caller). */
  expectWaitResult: (toolCallId: string, receipt: DeliveryBatch, caller?: DelegationRecord) => void;
};

export async function executeTaskWait(
  host: TaskWaitHost,
  toolCallId: string,
  params: unknown,
  signal: AbortSignal | undefined,
): Promise<AgentToolResult<unknown>> {
const record = isRecord(params) ? params : {};
const ids = Array.isArray(record.delegationIds)
  ? record.delegationIds.map(String)
  : [];
const mode: "all" | "any" = record.mode === "any" ? "any" : "all";
const minCompleted =
  typeof record.minCompleted === "number" && Number.isFinite(record.minCompleted)
    ? Math.max(1, Math.floor(record.minCompleted))
    : 1;
// Caller scope (ADR 0353): root waits on its direct children;
// a delegating subagent waits only on its own direct children.
const callerRecord = host.callerRecordFor(toolCallId);
const scopedIds = ids.filter((id) => {
  const record = host.delegations.get(id);
  return record ? host.isDirectChildOf(record, callerRecord) : true;
});
const effectiveIds = callerRecord && !ids.length
  ? selectAutoSelection(
      host
        .directChildrenOf(callerRecord)
        .filter((child) => child.status === "running" || isUnconsumedReport(child)),
      host.lookupChain,
    ).map((child) => child.delegationId)
  : scopedIds;
const query = effectiveIds.length
  ? { ids: effectiveIds, mode, minCompleted }
  : { mode, minCompleted };
// An explicit id list whose every entry belongs to another parent must
// never degrade into an idless wait over this session's pending records:
// that would retarget the call at a sibling branch or the root's own
// current-turn delegations (ADR 0353 caller scope).
if (ids.length > 0 && scopedIds.length === 0) {
  return {
    content: [{ type: "text", text: "None of the requested delegation ids exist in this session. Call TaskList to see them." }],
    details: { status: "wakeup", delegations: [], unknownIds: [...ids] },
  };
}

// Every delegation in this session is a normal wait target, whichever
// input started it; a settled report stays cheap to re-read by id.
let targets: DelegationRecord[];
let unknownIds: string[] = [];
/**
 * Recovered history answers report reads only: it carries no run
 * handle, so it is never a wait target and never reaches the
 * coordinator or the delivery receipts.
 */
let historicalSnapshots: ReturnType<
  typeof snapshotRecoveredDelegation
>[] = [];
let historicalNote: string | undefined;
if (effectiveIds.length) {
  // The live half of the explicit mapping comes from the same entry
  // the coordinator waits on, so the snapshot and the wait cannot name
  // different runs; order and duplicates still follow the call's ids.
  const liveById = new Map(
    host.recordsForProgramWait({ ids: effectiveIds }).map(
      (entry) => [entry.delegationId, entry] as const,
    ),
  );
  const named = effectiveIds
    .map((id) => liveById.get(id))
    .filter((entry): entry is DelegationRecord => entry !== undefined);
  // Historical ids answer from the recovered catalog: the stored
  // report is readable, and nothing here is waiting or runnable. A
  // live record always wins over its recovered copy.
  const recovered: RecoveredDelegation[] = [];
  const seenRecovered = new Set<string>();
  for (const id of effectiveIds) {
    if (host.delegations.has(id)) continue;
    const entry = host.lookupRecovered(id);
    if (!entry || seenRecovered.has(id)) continue;
    // Recovered history owned by another branch is unowned here: a
    // caller reads only its own chain's recovered reports (ADR 0353).
    const owned = callerRecord
      ? entry.parentChainId === callerRecord.delegateSessionId
      : entry.parentChainId === undefined;
    if (!owned) continue;
    seenRecovered.add(id);
    recovered.push(entry);
  }
  // Unknown ids follow the caller's original request order: live
  // records owned by another parent and ids with no owned record at
  // all are both unowned for this caller.
  const requestedIds = ids.length ? ids : effectiveIds;
  unknownIds = requestedIds.filter((id) => {
    const live = host.delegations.get(id);
    if (live) return !host.isDirectChildOf(live, callerRecord);
    return !seenRecovered.has(id);
  });
  if (named.length === 0 && recovered.length === 0) {
    return {
      content: [{ type: "text", text: "None of the requested delegation ids exist in this session. Call TaskList to see them." }],
      details: { status: "wakeup", delegations: [], ...(unknownIds.length ? { unknownIds } : {}) },
    };
  }
  // Explicit settled re-reads (already delivered, stopped, or a prior
  // turn) stay a cheap read through the current view; the coordinator
  // waits only on the pending subset below.
  targets = named;
  historicalSnapshots = recovered.map(snapshotRecoveredDelegation);
  historicalNote = recoveredWaitNote(recovered);
} else if (callerRecord) {
  // A delegating caller's idless wait scopes to its own direct
  // children only; with none undelivered there is nothing to wait
  // on, and the root's pending set must not leak into this branch.
  return {
    content: [{ type: "text", text: "No subagents are currently running." }],
    details: { status: "wakeup", delegations: [] },
  };
} else {
  targets = host.programCoordinator().selectProgramTargets({
    mode,
    minCompleted,
  }) as DelegationRecord[];
  if (targets.length === 0) {
    return {
      content: [{ type: "text", text: "No subagents are currently running." }],
      details: { status: "wakeup", delegations: [] },
    };
  }
}
const hasRunning = targets.some((entry) => entry.status === "running");
// A recovered-only read tracks no wait: nothing here can complete, so
// no wait state is opened and no interruption is reported.
const tracksWait = targets.length > 0;
// Wait activity is parent-turn UI state; a delegating subagent's
// wait must not clobber it (ADR 0353).
if (tracksWait && !callerRecord) host.beginDelegationWait(targets);
// This run's own control wakes every parallel wait of the run: an
// accepted immediate steer into the caller run aborts each wait's
// local controller. The before-check (`hasPendingSteer`) covers input
// queued before this wait started, so no wake can be missed; the
// registered waiter covers input accepted while waiting. Both read
// the same pending predicate over the run's existing pi queue facts.
const control = host.runControlFor?.(callerRecord);
const hasPendingSteer = () => control?.hasPendingSteer() ?? false;
let wakeOutcome: WakeWaitOutcome = { timedOut: false, deadlineKind: null, wakeDelegationIds: [] };
let unregisterSteerWake: (() => void) | undefined;
// Captured synchronously inside the wake callback: pi drains its
// steering queue at the next turn boundary, which can run while this
// wait is still releasing/assembling, so the post-await predicate
// re-read alone would miss a steer that legitimately interrupted.
let steerWokeWait = false;
try {
  if (tracksWait && !hasPendingSteer() && hasRunning) {
    const waitAbort = new AbortController();
    unregisterSteerWake = control?.registerWakeWaiter(() => {
      steerWokeWait ||= hasPendingSteer();
      waitAbort.abort();
    });
    wakeOutcome = await host.programCoordinator().waitForProgramTargets(query, {
      registerWakeWaiter: (listener) => host.registerWakeWaiter(listener),
      signal: signal ? AbortSignal.any([signal, waitAbort.signal]) : waitAbort.signal,
    });
  }
} finally {
  unregisterSteerWake?.();
  if (tracksWait && !callerRecord) host.endDelegationWait();
}
// Cancellation guards outrank the steer report: a wait released by the
// caller's own abort signal, a cancelled/disposed/errored main turn, or
// a stopped/settled delegating caller is never misreported interrupted.
// A report that settled in the same tick is still assembled below and
// delivered through the receipt — the wake never empty-consumes it.
const steerInterruptible = host.interruptGuard
  ? host.interruptGuard(callerRecord)
  : !callerRecord && !host.runCancelled() && !host.disposed() && !host.turnHadError();
// The wake-time capture covers a steer pi already drained into the
// next turn while this wait was releasing (peek now reads empty);
// the live predicate covers a steer still queued at assembly time.
const interrupted =
  tracksWait &&
  (steerWokeWait || hasPendingSteer()) &&
  !signal?.aborted &&
  steerInterruptible;
const plan = host.programCoordinator().planProgramWait(query);
const effectiveKind = wakeOutcome.deadlineKind ?? plan.deadlineKind;
const effectiveSeconds =
  plan.wake.kind === "time" ? (plan.wake.value ?? null) : null;
const wakeReason = interrupted
  ? undefined
  : (wakeOutcome.wakeReason ??
    (wakeOutcome.timedOut && effectiveKind === "time" ? "time" : undefined));
const timedOut = !interrupted && wakeOutcome.timedOut;
const finalized = finalizeWaitResult({
  targets,
  snapshots: targets.map(snapshotWaitRecord),
  interrupted,
  timedOut,
  deadlineSeconds: effectiveSeconds ?? null,
  ...(wakeReason ? { wakeReason } : {}),
  wakeDelegationIds: wakeOutcome.wakeDelegationIds,
  mode,
  unknownIds,
  ...(historicalSnapshots.length ? { historicalSnapshots } : {}),
  ...(historicalNote ? { historicalNote } : {}),
});
// The result is not delivery yet: pi may replace or drop it before it
// reaches history, so the batch is consumed by the accepted
// `toolResult` message that echoes this exact text.
// Only a batch carrying live records can mark delivery; a read of
// recovered history registers no receipt and marks nothing.
// Same receipt seam for root and delegating callers: delivery is marked
// only when the accepted `toolResult` echoes this exact text, so a result
// pi drops or replaces leaves the report pending instead of marking a
// report that never arrived. The delegating parent's acceptance boundary
// marks `deliveredToParent` from the same receipt.
if (
  finalized.receipt.records.length > 0 &&
  finalized.receipt.includedDelegationIds.size > 0
) {
  host.expectWaitResult(toolCallId, finalized.receipt, callerRecord);
}
return { content: finalized.content, details: finalized.details };
}

