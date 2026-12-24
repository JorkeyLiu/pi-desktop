import { describe, expect, it } from "vitest";
import {
  acceptDelegationReceipts,
  directChildrenOfRecords,
  isDirectChildOfRecord,
  isPendingCurrentTurnDelegation,
  isUnconsumedReport,
  resolveAncestorWorktreeOwner,
  type AncestorWorktreeLookup,
} from "./delegation-ownership.js";
import {
  markChildReportsDelivered,
  nextChildReportForDelegation,
  releaseChildReportClaims,
  type DelegationSteerHost,
} from "./delegation-user-input.js";
import { executeTaskWait, type TaskWaitHost } from "./delegation-taskwait.js";
import { RunControl } from "./run-control.js";
import { DeliveryReceipts } from "./delivery-receipt.js";
import { createDelegationCoordinator } from "./delegation-coordinator.js";
import { createSubagentWakeState } from "./subagent-wakeup.js";
import { normalizeSubagentWakeupSettings } from "@pi-desktop/shared";
import type { DelegationRecord } from "./runtime.js";
import { rebuildChainsFromTranscript } from "./delegation-history.js";
import { delegationSummary } from "./subagent-progress.js";
import type { UiMessage } from "@pi-desktop/shared";

/** Minimal record with only the fields the selection predicates read. */
function reportRecord(overrides: Record<string, unknown> = {}) {
  return {
    delegationId: "child-1",
    delegateSessionId: "child-1",
    agentName: "leaf",
    status: "stopped",
    modelId: "test-model",
    thinkingLevel: "medium",
    startedAt: 1,
    completedAt: 2,
    turns: 1,
    toolCalls: 1,
    reportDelivered: false,
    stopRequested: true,
    result: {
      agentName: "leaf",
      status: "aborted",
      report: "The delegated task was aborted before it finished.",
      turns: 1,
      toolCalls: 1,
    },
    completion: Promise.resolve(),
    abort: () => {},
    ...overrides,
  } as never;
}

describe("implicit finalization report selection (F2)", () => {
  it("selects a stopped direct child for the delegating parent exactly once", async () => {
    const parent = reportRecord({
      delegationId: "parent-1",
      delegateSessionId: "parent-chain",
      status: "running",
      parentChainId: undefined,
    });
    const child = reportRecord({ parentChainId: "parent-chain" });
    const delegations = new Map<string, never>([
      ["parent-1", parent],
      ["child-1", child],
    ]);
    const host = {
      delegations,
      directChildrenOf: () => [child],
      pendingParentReservations: new Map(),
      delegationChains: { lookup: () => undefined },
    } as unknown as DelegationSteerHost;
    const signal = new AbortController().signal;

    const batch = await nextChildReportForDelegation(host, parent, signal);
    expect(batch?.childIds).toEqual(["child-1"]);
    expect(batch?.text).toContain("aborted");

    // Claimed at selection: a second implicit pass while the first batch is
    // still unconsumed must not re-deliver it.
    await expect(
      nextChildReportForDelegation(host, parent, signal),
    ).resolves.toBeUndefined();

    markChildReportsDelivered(host, batch!.childIds);
    // Delivered: never again, even on a later idle turn.
    await expect(
      nextChildReportForDelegation(host, parent, signal),
    ).resolves.toBeUndefined();
  });

  it("releases an abandoned claim so a later idle turn delivers the aborted report", async () => {
    const parent = reportRecord({
      delegationId: "parent-1",
      delegateSessionId: "parent-chain",
      status: "running",
      parentChainId: undefined,
    });
    const child = reportRecord({
      status: "aborted",
      parentChainId: "parent-chain",
    });
    const host = {
      delegations: new Map<string, never>([
        ["parent-1", parent],
        ["child-1", child],
      ]),
      directChildrenOf: () => [child],
      pendingParentReservations: new Map(),
      delegationChains: { lookup: () => undefined },
    } as unknown as DelegationSteerHost;
    const signal = new AbortController().signal;

    const first = await nextChildReportForDelegation(host, parent, signal);
    expect(first?.childIds).toEqual(["child-1"]);
    releaseChildReportClaims(host, first!.childIds);
    const second = await nextChildReportForDelegation(host, parent, signal);
    expect(second?.childIds).toEqual(["child-1"]);
  });

  it("shares the unconsumed predicate between explicit and implicit selection", () => {
    expect(isUnconsumedReport(reportRecord({ status: "stopped" }))).toBe(true);
    expect(isUnconsumedReport(reportRecord({ status: "aborted" }))).toBe(true);
    expect(
      isUnconsumedReport(reportRecord({ deliveredToParent: true })),
    ).toBe(false);
    expect(
      isUnconsumedReport(reportRecord({ childReportClaimed: true })),
    ).toBe(false);
    expect(
      isUnconsumedReport(reportRecord({ reportSupersededBy: "child-2" })),
    ).toBe(false);
  });

  it("keeps stopped and aborted root reports pending for implicit delivery", () => {
    for (const status of ["stopped", "aborted"] as const) {
      const record = reportRecord({
        status,
        parentChainId: undefined,
        parentTurnId: "turn-1",
        startedEpoch: 3,
      });
      expect(isPendingCurrentTurnDelegation(record, "turn-1", 3)).toBe(true);
    }
    const delivered = reportRecord({
      status: "stopped",
      parentChainId: undefined,
      parentTurnId: "turn-1",
      startedEpoch: 3,
      reportDelivered: true,
    });
    expect(isPendingCurrentTurnDelegation(delivered, "turn-1", 3)).toBe(false);
    const otherTurn = reportRecord({
      status: "stopped",
      parentChainId: undefined,
      parentTurnId: "turn-0",
      startedEpoch: 2,
    });
    expect(isPendingCurrentTurnDelegation(otherTurn, "turn-1", 3)).toBe(false);
  });
});

describe("ancestor worktree owner resolution (F1)", () => {
  const lookupFrom =
    (entries: Record<string, AncestorWorktreeLookup>) =>
    (chainId: string) =>
      entries[chainId];

  it("finds the nearest key on a live ancestor", () => {
    const lookup = lookupFrom({
      nexus: { parentChainId: "fixer" },
      fixer: { worktreeKey: "fixer", parentChainId: undefined },
    });
    expect(
      resolveAncestorWorktreeOwner({
        ancestorChainId: "nexus",
        lookupChain: lookup,
      }),
    ).toEqual({ kind: "owner", worktreeKey: "fixer" });
  });

  it("finds the key on the persisted chain after the live record was pruned", () => {
    // No live records at all (restart): only persisted chain entries answer.
    const lookup = lookupFrom({
      nexus: { parentChainId: "fixer" },
      fixer: { worktreeKey: "fixer" },
    });
    expect(
      resolveAncestorWorktreeOwner({
        ancestorChainId: "nexus",
        lookupChain: lookup,
      }),
    ).toEqual({ kind: "owner", worktreeKey: "fixer" });
  });

  it("is session-owned only when there is no delegation ancestor", () => {
    expect(
      resolveAncestorWorktreeOwner({
        ancestorChainId: undefined,
        lookupChain: () => undefined,
      }),
    ).toEqual({ kind: "session" });
  });

  it("is session-owned when an ancestor verifiably ran in the session workspace", () => {
    // A persisted-only coordinator carrying the session-workspace fact its
    // spawn recorded: anchoring its writable leaf there is verified, not
    // blind — the same fact a live record would carry in-process.
    const lookup = lookupFrom({
      nexus: { parentChainId: undefined, sessionWorktree: true },
    });
    expect(
      resolveAncestorWorktreeOwner({
        ancestorChainId: "nexus",
        lookupChain: lookup,
      }),
    ).toEqual({ kind: "session" });
  });

  it("fails closed when a delegation ancestor has no verifiable key", () => {
    const lookup = lookupFrom({
      nexus: { parentChainId: "fixer" },
      fixer: {},
    });
    expect(
      resolveAncestorWorktreeOwner({
        ancestorChainId: "nexus",
        lookupChain: lookup,
      }),
    ).toEqual({ kind: "unverified", ancestorChainId: "nexus" });
  });

  it("fails closed when an ancestor link is missing or cyclic", () => {
    expect(
      resolveAncestorWorktreeOwner({
        ancestorChainId: "nexus",
        lookupChain: lookupFrom({ nexus: { parentChainId: "ghost" } }),
      }),
    ).toEqual({ kind: "unverified", ancestorChainId: "ghost" });
    expect(
      resolveAncestorWorktreeOwner({
        ancestorChainId: "a",
        lookupChain: lookupFrom({
          a: { parentChainId: "b" },
          b: { parentChainId: "a" },
        }),
      }),
    ).toEqual({ kind: "unverified", ancestorChainId: "a" });
  });
});

describe("persisted worktree key (F1)", () => {
  const taskRow = (
    toolCallId: string,
    agent: string,
    delegationId: string,
    extra: Record<string, unknown> = {},
  ) =>
    ({
      id: `row-${toolCallId}`,
      role: "tool",
      content: "",
      toolCallId,
      toolName: "Task",
      toolArgs: { agent, task: "persisted work" },
      toolResult: {
        details: { delegationId, agent, status: "completed", ...extra },
      },
      toolStatus: "success",
      createdAt: new Date(1_700_000_000_000).toISOString(),
    }) as unknown as UiMessage;

  it("rebuilds the chain worktree key from the settled Task row", () => {
    const chains = rebuildChainsFromTranscript([
      taskRow("call-fixer", "fixer", "d-fixer", { worktreeKey: "d-fixer" }),
      taskRow("call-nexus", "nexus", "d-nexus", {
        parentChainId: "d-fixer",
      }),
    ]);
    const fixer = chains.find((chain) => chain.delegateSessionId === "d-fixer");
    expect(fixer?.worktreeKey).toBe("d-fixer");
    const nexus = chains.find((chain) => chain.delegateSessionId === "d-nexus");
    expect(nexus?.parentChainId).toBe("d-fixer");
    expect(nexus?.worktreeKey).toBeUndefined();
  });

  it("writes the worktree key into the delegation summary", () => {
    const summary = delegationSummary(
      reportRecord({ worktreeKey: "d-fixer", status: "completed" }) as never,
    );
    expect(summary.worktreeKey).toBe("d-fixer");
  });

  it("rebuilds the session-workspace fact from the settled Task row", () => {
    const chains = rebuildChainsFromTranscript([
      taskRow("call-nexus", "nexus", "d-nexus", { sessionWorktree: true }),
    ]);
    const nexus = chains.find((chain) => chain.delegateSessionId === "d-nexus");
    expect(nexus?.sessionWorktree).toBe(true);
    expect(nexus?.worktreeKey).toBeUndefined();
  });

  it("writes the session-workspace fact into the delegation summary", () => {
    const summary = delegationSummary(
      reportRecord({ sessionWorktree: true, status: "completed" }) as never,
    );
    expect(summary.sessionWorktree).toBe(true);
  });
});

describe("nested chain supersession after explicit TaskWait acceptance", () => {
  function chainRecord(
    delegationId: string,
    overrides: Record<string, unknown> = {},
    chainId = "leaf-chain",
  ): DelegationRecord {
    return reportRecord({
      delegationId,
      delegateSessionId: chainId,
      status: "completed",
      stopRequested: false,
      parentChainId: "nexus-chain",
      startedAt: { A: 10, B: 20, C: 30, D: 40 }[delegationId] ?? 50,
      wake: createSubagentWakeState(0),
      result: {
        agentName: "leaf",
        status: "completed",
        report: `report-${delegationId}`,
        turns: 1,
        toolCalls: 1,
      },
      completion: Promise.resolve(),
      ...overrides,
    }) as unknown as DelegationRecord;
  }

  function nexusRecord(): DelegationRecord {
    return reportRecord({
      delegationId: "nexus-1",
      delegateSessionId: "nexus-chain",
      status: "running",
      stopRequested: false,
      parentChainId: undefined,
      wake: createSubagentWakeState(0),
    }) as unknown as DelegationRecord;
  }

  function chainLookupFor(records: DelegationRecord[]) {
    return (id: string) => {
      const owner = records.find((entry) => entry.delegationId === id);
      if (!owner) return undefined;
      return {
        delegateSessionId: owner.delegateSessionId,
        delegationIds: records
          .filter((entry) => entry.delegateSessionId === owner.delegateSessionId)
          .map((entry) => entry.delegationId),
      };
    };
  }

  function steerHostFor(
    records: DelegationRecord[],
  ): { host: DelegationSteerHost; delegations: Map<string, DelegationRecord> } {
    const delegations = new Map(records.map((entry) => [entry.delegationId, entry]));
    const host = {
      delegations,
      directChildrenOf: (parent: DelegationRecord) =>
        directChildrenOfRecords(delegations.values(), parent),
      pendingParentReservations: new Map(),
      delegationChains: { lookup: chainLookupFor(records) },
    } as unknown as DelegationSteerHost;
    return { host, delegations };
  }

  function taskWaitHostFor(records: DelegationRecord[], nexus: DelegationRecord) {
    const delegations = new Map(records.map((entry) => [entry.delegationId, entry]));
    const receipts = new DeliveryReceipts();
    const registeredOwners: Array<string | undefined> = [];
    const coordinator = createDelegationCoordinator({
      getSelectedWake: () => normalizeSubagentWakeupSettings({ kind: "off" }),
      getRecords: (query) =>
        (query.ids ?? [])
          .map((id) => delegations.get(id))
          .filter((entry): entry is DelegationRecord => entry !== undefined) as never,
    });
    const host: TaskWaitHost = {
      delegations,
      callerRecordFor: () => nexus,
      isDirectChildOf: (record, caller) => isDirectChildOfRecord(record, caller),
      directChildrenOf: (parent) => directChildrenOfRecords(delegations.values(), parent),
      recordsForProgramWait: ({ ids }) =>
        (ids ?? []).map((id) => delegations.get(id)).filter(Boolean) as DelegationRecord[],
      lookupRecovered: () => undefined,
      programCoordinator: () => coordinator,
      beginDelegationWait: () => {},
      endDelegationWait: () => {},
      runControlFor: () => new RunControl({ hasPendingSteer: () => false }),
      registerWakeWaiter: () => () => {},
      lookupChain: chainLookupFor(records),
      runCancelled: () => false,
      disposed: () => false,
      turnHadError: () => false,
      expectWaitResult: (toolCallId, receipt, caller) => {
        // Per-owner logs in production; this host models one owner's log and
        // records which owner registered each receipt.
        registeredOwners.push(caller?.delegationId);
        receipts.expectWaitResult(toolCallId, receipt);
      },
    };
    return { host, delegations, receipts, registeredOwners };
  }

  /** The acceptance boundary a delegating run crosses on `message_end`. */
  function acceptToolResult(
    receipts: DeliveryReceipts,
    nexus: DelegationRecord,
    delegations: Map<string, DelegationRecord>,
    toolCallId: string,
    content: unknown,
  ): string[] {
    let marked: string[] = [];
    acceptDelegationReceipts(
      nexus,
      { role: "toolResult", toolCallId, content },
      delegations,
      (message) => {
        marked = receipts.accept(message);
        return marked;
      },
      chainLookupFor([...delegations.values()]),
    );
    return marked;
  }

  it("wakes Nexus with B through TaskWait and never again with stale A at finalization", async () => {
    const nexus = nexusRecord();
    const a = chainRecord("A", {
      userInterventions: [{ messageId: "m-a", text: "user note on A", at: 1, kind: "steer" }],
    });
    const b = chainRecord("B");
    const records = [nexus, a, b];
    const { host, delegations, receipts, registeredOwners } = taskWaitHostFor(records, nexus);
    const { host: steerHost } = steerHostFor(records);
    const signal = new AbortController().signal;

    const result = await executeTaskWait(host, "call-wait-b", { delegationIds: ["B"] }, undefined);
    // The receipt registered in the delegating caller's own owner log.
    expect(registeredOwners).toEqual(["nexus-1"]);
    const details = result.details as { delegations: Array<{ delegationId: string }> };
    expect(details.delegations.map((entry) => entry.delegationId)).toEqual(["B"]);
    // Assembly/execute returning is not acceptance: nothing is consumed yet.
    expect(b.deliveredToParent).toBeUndefined();
    expect(a.reportSupersededBy).toBeUndefined();

    const marked = acceptToolResult(receipts, nexus, delegations, "call-wait-b", result.content);
    expect(marked).toEqual(["B"]);
    // Business events, not text: B reached the parent, A is dispositioned.
    expect(b.deliveredToParent).toBe(true);
    expect(a.reportSupersededBy).toBe("B");
    expect(a.reportDelivered).toBe(false);

    // The delegating run now goes idle with no tool call: finalization must
    // not re-wake it with the superseded ancestor.
    await expect(nextChildReportForDelegation(steerHost, nexus, signal)).resolves.toBeUndefined();

    // Explicit history re-read by id still answers A, interventions intact.
    const reread = await executeTaskWait(host, "call-read-a", { delegationIds: ["A"] }, undefined);
    const rereadDetails = reread.details as {
      delegations: Array<{
        delegationId: string;
        userInterventions?: Array<{ text: string }>;
      }>;
    };
    expect(rereadDetails.delegations.map((entry) => entry.delegationId)).toEqual(["A"]);
    expect(rereadDetails.delegations[0]?.userInterventions?.map((entry) => entry.text)).toEqual([
      "user note on A",
    ]);
  });

  it("case 1 (unit layer): A accepted first is consumed, never superseded by B", async () => {
    const nexus = nexusRecord();
    const a = chainRecord("A");
    const b = chainRecord("B");
    const records = [nexus, a, b];
    const { host: steerHost, delegations } = steerHostFor(records);
    const signal = new AbortController().signal;
    const accept = (ids: string[]) =>
      acceptDelegationReceipts(
        nexus,
        { role: "toolResult" },
        delegations,
        () => ids,
        chainLookupFor(records),
      );

    accept(["A"]);
    expect(a.deliveredToParent).toBe(true);
    accept(["B"]);
    expect(b.deliveredToParent).toBe(true);
    // A reached the parent through its own acceptance: a receipt, not a
    // supersession disposition.
    expect(a.reportSupersededBy).toBeUndefined();
    await expect(nextChildReportForDelegation(steerHost, nexus, signal)).resolves.toBeUndefined();
  });

  it("leaves reports pending when pi replaces the TaskWait result before acceptance", async () => {
    const nexus = nexusRecord();
    const a = chainRecord("A");
    const b = chainRecord("B");
    const records = [nexus, a, b];
    const { host, delegations, receipts } = taskWaitHostFor(records, nexus);
    const { host: steerHost } = steerHostFor(records);
    const signal = new AbortController().signal;

    const result = await executeTaskWait(host, "call-wait-b", { delegationIds: ["B"] }, undefined);
    const marked = acceptToolResult(receipts, nexus, delegations, "call-wait-b", [
      { type: "text", text: "replaced by pi" },
    ]);
    expect(marked).toEqual([]);
    expect(b.deliveredToParent).toBeUndefined();
    expect(a.reportSupersededBy).toBeUndefined();

    // The still-unaccepted newest success is the next implicit batch; the
    // ancestor is never assembled alongside it.
    const batch = await nextChildReportForDelegation(steerHost, nexus, signal);
    expect(batch?.childIds).toEqual(["B"]);
    markChildReportsDelivered(steerHost, batch!.childIds);
    expect(a.reportSupersededBy).toBe("B");
    await expect(nextChildReportForDelegation(steerHost, nexus, signal)).resolves.toBeUndefined();
    expect(result.content).toBeDefined();
  });

  it("idless TaskWait selects only the newest successful run per chain", async () => {
    const nexus = nexusRecord();
    const a = chainRecord("A");
    const b = chainRecord("B");
    const records = [nexus, a, b];
    const { host, delegations, receipts } = taskWaitHostFor(records, nexus);
    const { host: steerHost } = steerHostFor(records);

    const result = await executeTaskWait(host, "call-wait-idless", {}, undefined);
    const details = result.details as { delegations: Array<{ delegationId: string }> };
    expect(details.delegations.map((entry) => entry.delegationId)).toEqual(["B"]);
    acceptToolResult(receipts, nexus, delegations, "call-wait-idless", result.content);
    expect(a.reportSupersededBy).toBe("B");
    await expect(
      nextChildReportForDelegation(steerHost, nexus, new AbortController().signal),
    ).resolves.toBeUndefined();
  });

  it("delivers A then B then C across rounds without ever re-delivering an ancestor", async () => {
    const nexus = nexusRecord();
    const a = chainRecord("A");
    const b = chainRecord("B");
    const c = chainRecord("C");
    const records = [nexus, a, b, c];
    const { host: steerHost, delegations } = steerHostFor(records);
    const signal = new AbortController().signal;

    // Round 1: B (the resume) is accepted explicitly before any implicit pass.
    acceptDelegationReceipts(
      nexus,
      { role: "toolResult" },
      delegations,
      () => ["B"],
      chainLookupFor(records),
    );
    expect(b.deliveredToParent).toBe(true);
    expect(a.reportSupersededBy).toBe("B");

    // Round 2: only C remains deliverable; B (already consumed) is untouched.
    const batch = await nextChildReportForDelegation(steerHost, nexus, signal);
    expect(batch?.childIds).toEqual(["C"]);
    markChildReportsDelivered(steerHost, batch!.childIds);
    expect(b.reportSupersededBy).toBeUndefined();
    await expect(nextChildReportForDelegation(steerHost, nexus, signal)).resolves.toBeUndefined();
  });

  it("keeps the earlier success when the continuation failed, aborted, or is blank", async () => {
    const variants: Array<Record<string, unknown>> = [
      {
        status: "failed",
        result: { agentName: "leaf", status: "failed", report: "boom-B", turns: 1, toolCalls: 1 },
      },
      {
        status: "aborted",
        result: { agentName: "leaf", status: "aborted", report: "aborted-B", turns: 1, toolCalls: 1 },
      },
      {
        status: "completed",
        result: { agentName: "leaf", status: "completed", report: "   ", turns: 1, toolCalls: 1 },
      },
    ];
    for (const variant of variants) {
      for (const accepted of [true, false]) {
        const nexus = nexusRecord();
        const a = chainRecord("A");
        const b = chainRecord("B", {
          ...variant,
        });
        const records = [nexus, a, b];
        const { host: steerHost, delegations } = steerHostFor(records);
        const signal = new AbortController().signal;
        if (accepted) {
          // B reached the parent through its acceptance boundary before
          // this finalization pass; a non-deliverable descendant still
          // never supersedes A.
          acceptDelegationReceipts(nexus, { role: "toolResult" }, delegations, () => ["B"], chainLookupFor(records));
          expect(b.deliveredToParent).toBe(true);
        }

        const batch = await nextChildReportForDelegation(steerHost, nexus, signal);
        expect(batch?.childIds).toEqual(["A"]);
        expect(a.reportSupersededBy).toBeUndefined();
        markChildReportsDelivered(steerHost, batch!.childIds);
        if (accepted) {
          // B already reached the parent: nothing remains, and A (now
          // delivered itself) is never rewritten as superseded.
          await expect(nextChildReportForDelegation(steerHost, nexus, signal)).resolves.toBeUndefined();
        } else {
          // Root parity: the failed continuation was not erased either —
          // it is delivered on its own, after A, never merged into A's batch.
          const next = await nextChildReportForDelegation(steerHost, nexus, signal);
          expect(next?.childIds).toEqual(["B"]);
          markChildReportsDelivered(steerHost, next!.childIds);
          await expect(nextChildReportForDelegation(steerHost, nexus, signal)).resolves.toBeUndefined();
        }
        expect(a.reportSupersededBy).toBeUndefined();
      }
    }
  });

  it("waits for a running newer descendant instead of delivering its settled ancestor", async () => {
    const nexus = nexusRecord();
    const a = chainRecord("A");
    let releaseB!: () => void;
    const bCompletion = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const b = chainRecord("B", { status: "running", result: undefined, completion: bCompletion });
    const records = [nexus, a, b];
    const { host: steerHost } = steerHostFor(records);
    const controller = new AbortController();

    const pending = nextChildReportForDelegation(steerHost, nexus, controller.signal);
    controller.abort();
    await expect(pending).resolves.toBeUndefined();
    expect(a.childReportClaimed).toBeFalsy();

    b.status = "completed";
    b.result = { agentName: "leaf", status: "completed", report: "report-B", turns: 1, toolCalls: 1 } as never;
    releaseB();
    const batch = await nextChildReportForDelegation(steerHost, nexus, new AbortController().signal);
    expect(batch?.childIds).toEqual(["B"]);
  });

  it("scopes supersession to the direct owner and leaves other chains selectable", async () => {
    const nexus = nexusRecord();
    const a = chainRecord("A");
    const b = chainRecord("B");
    const d = chainRecord("D", {}, "other-leaf-chain");
    const x = chainRecord("B", { delegationId: "X", parentChainId: "other-parent" }, "foreign-chain");
    // X replaces B's id slot in the helper's startedAt map only; keep ids unique.
    const records = [nexus, a, b, d, x];
    const { host: steerHost, delegations } = steerHostFor(records);
    const signal = new AbortController().signal;
    // B was accepted by its direct owner nexus at its acceptance boundary:
    // that acceptance supersedes A (same chain, same owner) and leaves the
    // foreign chain's X untouched.
    acceptDelegationReceipts(nexus, { role: "toolResult" }, delegations, () => ["B"], chainLookupFor(records));
    expect(b.deliveredToParent).toBe(true);

    const batch = await nextChildReportForDelegation(steerHost, nexus, signal);
    expect(batch?.childIds).toEqual(["D"]);
    expect(batch?.text).not.toContain("report-A");
    expect(a.reportSupersededBy).toBe("B");
    expect(x.reportSupersededBy).toBeUndefined();
    expect(x.deliveredToParent).toBeUndefined();
    markChildReportsDelivered(steerHost, batch!.childIds);
    await expect(nextChildReportForDelegation(steerHost, nexus, signal)).resolves.toBeUndefined();
  });

  it("isolates same-call-id receipts per owner across interleaved acceptance", () => {
    const nexus = nexusRecord();
    const other = reportRecord({
      delegationId: "other-nexus",
      delegateSessionId: "other-nexus-chain",
      status: "running",
      stopRequested: false,
      parentChainId: undefined,
      wake: createSubagentWakeState(0),
    }) as unknown as DelegationRecord;
    const a = chainRecord("A");
    const foreignChild = chainRecord("D", { parentChainId: "other-nexus-chain" }, "foreign-leaf-chain");
    const records = [nexus, other, a, foreignChild];
    const delegations = new Map(records.map((entry) => [entry.delegationId, entry]));
    const lookupChain = chainLookupFor(records);
    const nexusLog = new DeliveryReceipts();
    const otherLog = new DeliveryReceipts();
    // Both owners register a TaskWait result under the SAME tool call id.
    nexusLog.expectWaitResult("shared-call", {
      text: "report-A", records: [a], includedDelegationIds: new Set(["A"]),
    });
    otherLog.expectWaitResult("shared-call", {
      text: "report-D", records: [foreignChild], includedDelegationIds: new Set(["D"]),
    });

    // Clearing one owner's log (the root/agent_end analogue) drops only its
    // own pending receipt: A's report stays pending and unmarked, recoverable
    // by an explicit re-read, while the other owner's receipt survives.
    nexusLog.clear();
    acceptDelegationReceipts(nexus, { role: "toolResult", toolCallId: "shared-call", content: [{ type: "text", text: "report-A" }] }, delegations, (m) => nexusLog.accept(m), lookupChain);
    expect(a.deliveredToParent).toBeUndefined();
    expect(a.reportDelivered).toBe(false);

    // Interleaved acceptance in the other owner consumes only its own record.
    acceptDelegationReceipts(other, { role: "toolResult", toolCallId: "shared-call", content: [{ type: "text", text: "report-D" }] }, delegations, (m) => otherLog.accept(m), lookupChain);
    expect(foreignChild.deliveredToParent).toBe(true);
    expect(a.deliveredToParent).toBeUndefined();

    // Unclaimed recovery: A re-registers (explicit re-read registers a fresh
    // receipt under a new call id) and is accepted exactly once.
    nexusLog.expectWaitResult("re-read-call", {
      text: "report-A", records: [a], includedDelegationIds: new Set(["A"]),
    });
    acceptDelegationReceipts(nexus, { role: "toolResult", toolCallId: "re-read-call", content: [{ type: "text", text: "report-A" }] }, delegations, (m) => nexusLog.accept(m), lookupChain);
    expect(a.deliveredToParent).toBe(true);
    expect(a.reportDelivered).toBe(true);
  });
});

describe("acceptance consequence: dual flags stay distinct (phase 4 characterization)", () => {
  function chainRecord(
    delegationId: string,
    overrides: Record<string, unknown> = {},
    chainId = `${delegationId}-chain`,
    parentChainId: string | undefined = "nexus-chain",
  ): DelegationRecord {
    return reportRecord({
      delegationId,
      delegateSessionId: chainId,
      status: "completed",
      stopRequested: false,
      parentChainId,
      result: {
        agentName: "leaf",
        status: "completed",
        report: `report-${delegationId}`,
        turns: 1,
        toolCalls: 1,
      },
      completion: Promise.resolve(),
      ...overrides,
    }) as unknown as DelegationRecord;
  }

  function nexusRecord(): DelegationRecord {
    return reportRecord({
      delegationId: "nexus-1",
      delegateSessionId: "nexus-chain",
      status: "running",
      stopRequested: false,
      parentChainId: undefined,
      wake: createSubagentWakeState(0),
    }) as unknown as DelegationRecord;
  }

  function chainLookupFor(records: DelegationRecord[]) {
    return (id: string) => {
      const owner = records.find((entry) => entry.delegationId === id);
      if (!owner) return undefined;
      return {
        delegateSessionId: owner.delegateSessionId,
        delegationIds: records
          .filter((entry) => entry.delegateSessionId === owner.delegateSessionId)
          .map((entry) => entry.delegationId),
      };
    };
  }

  function steerHostFor(records: DelegationRecord[]) {
    const delegations = new Map(records.map((entry) => [entry.delegationId, entry]));
    const host = {
      delegations,
      directChildrenOf: (parent: DelegationRecord) =>
        directChildrenOfRecords(delegations.values(), parent),
      pendingParentReservations: new Map(),
      delegationChains: { lookup: chainLookupFor(records) },
    } as unknown as DelegationSteerHost;
    return { host, delegations };
  }

  it("implicit consumption sets only deliveredToParent, clears the claim, and supersedes ancestors", () => {
    const nexus = nexusRecord();
    const a = chainRecord("A", {}, "leaf-chain");
    const b = chainRecord("B", { childReportClaimed: true }, "leaf-chain");
    const { host } = steerHostFor([nexus, a, b]);

    markChildReportsDelivered(host, ["B"]);

    expect(b.deliveredToParent).toBe(true);
    // The implicit boundary is not a program receipt: reportDelivered stays false.
    expect(b.reportDelivered).toBe(false);
    expect(b.childReportClaimed).toBe(false);
    expect(a.reportSupersededBy).toBe("B");
    expect(isUnconsumedReport(b)).toBe(false);
  });

  it("implicit consumption never supersedes an already-read ancestor", () => {
    const nexus = nexusRecord();
    const a = chainRecord("A", { deliveredToParent: true }, "leaf-chain");
    const b = chainRecord("B", {}, "leaf-chain");
    const { host } = steerHostFor([nexus, a, b]);

    markChildReportsDelivered(host, ["B"]);

    expect(b.deliveredToParent).toBe(true);
    expect(a.reportSupersededBy).toBeUndefined();
  });

  it("implicit consumption marks root-owned and empty-owner records without superseding", () => {
    // parentChainId rides in overrides: the helper default would swallow an
    // explicit undefined argument.
    const rootA = chainRecord("RA", { parentChainId: undefined }, "root-chain");
    const rootB = chainRecord("RB", { parentChainId: undefined, childReportClaimed: true }, "root-chain");
    const emptyA = chainRecord("EA", {}, "empty-chain", "");
    const emptyB = chainRecord("EB", { childReportClaimed: true }, "empty-chain", "");
    const nexus = nexusRecord();
    const { host } = steerHostFor([nexus, rootA, rootB, emptyA, emptyB]);

    markChildReportsDelivered(host, ["RB", "EB"]);

    expect(rootB.deliveredToParent).toBe(true);
    expect(rootB.childReportClaimed).toBe(false);
    expect(rootB.reportDelivered).toBe(false);
    // No owner scope: marking happens, supersession does not.
    expect(rootA.reportSupersededBy).toBeUndefined();
    expect(emptyB.deliveredToParent).toBe(true);
    expect(emptyB.childReportClaimed).toBe(false);
    expect(emptyA.reportSupersededBy).toBeUndefined();
  });

  it("implicit consumption supersedes per owner across parents in one batch", async () => {
    const nexus = nexusRecord();
    const a = chainRecord("A", {}, "leaf-chain", "nexus-chain");
    const b = chainRecord("B", {}, "leaf-chain", "nexus-chain");
    const c = chainRecord("C", {}, "other-leaf-chain", "other-parent");
    const d = chainRecord("D", {}, "other-leaf-chain", "other-parent");
    const { host } = steerHostFor([nexus, a, b, c, d]);

    markChildReportsDelivered(host, ["B", "D"]);

    expect(a.reportSupersededBy).toBe("B");
    expect(c.reportSupersededBy).toBe("D");
    expect(b.reportDelivered).toBe(false);
    expect(d.reportDelivered).toBe(false);
  });

  it("explicit receipt acceptance sets both flags through the real receipt log and leaves the claim untouched", () => {
    const nexus = nexusRecord();
    const a = chainRecord("A", {}, "leaf-chain");
    const b = chainRecord("B", { childReportClaimed: true }, "leaf-chain");
    const records = [nexus, a, b];
    const delegations = new Map(records.map((entry) => [entry.delegationId, entry]));
    const receipts = new DeliveryReceipts();
    receipts.expectWaitResult("call-b", {
      text: "report-B",
      records: [b],
      includedDelegationIds: new Set(["B"]),
    });

    acceptDelegationReceipts(
      nexus,
      { role: "toolResult", toolCallId: "call-b", content: [{ type: "text", text: "report-B" }] },
      delegations,
      (message) => receipts.accept(message),
      chainLookupFor(records),
    );

    // receipt.accept -> markProgramDelivery: reportDelivered.
    expect(b.reportDelivered).toBe(true);
    // acceptDelegationReceipts: deliveredToParent.
    expect(b.deliveredToParent).toBe(true);
    // Explicit acceptance never clears an implicit claim; the claim lifecycle
    // belongs to the implicit batch that set it.
    expect(b.childReportClaimed).toBe(true);
    expect(a.reportSupersededBy).toBe("B");
    expect(a.reportDelivered).toBe(false);
  });

  it("explicit acceptance filters to direct children: a foreign id in the batch stays untouched", () => {
    const nexus = nexusRecord();
    const a = chainRecord("A", {}, "leaf-chain", "nexus-chain");
    const b = chainRecord("B", {}, "leaf-chain", "nexus-chain");
    const foreign = chainRecord("X", {}, "foreign-chain", "other-parent");
    const records = [nexus, a, b, foreign];
    const delegations = new Map(records.map((entry) => [entry.delegationId, entry]));

    acceptDelegationReceipts(
      nexus,
      { role: "toolResult" },
      delegations,
      () => ["B", "X"],
      chainLookupFor(records),
    );

    expect(b.deliveredToParent).toBe(true);
    expect(foreign.deliveredToParent).toBeUndefined();
    expect(foreign.reportSupersededBy).toBeUndefined();
    expect(a.reportSupersededBy).toBe("B");
  });

  it("init-failure premark survives implicit marking: reportDelivered already true, deliveredToParent joins it", () => {
    const nexus = nexusRecord();
    // runtime.ts initialization failure premarks reportDelivered=true (not a
    // receipt); the nested pool still treats the record as unconsumed because
    // deliveredToParent/childReportClaimed/reportSupersededBy are all unset.
    const premarked = chainRecord("P", {
      status: "failed",
      reportDelivered: true,
      childReportClaimed: true,
      result: { agentName: "leaf", status: "failed", report: "", turns: 0, toolCalls: 0 },
    }, "premarked-chain", "nexus-chain");
    const { host } = steerHostFor([nexus, premarked]);

    expect(isUnconsumedReport(premarked)).toBe(false); // claimed right now
    releaseChildReportClaims(host, ["P"]);
    expect(isUnconsumedReport(premarked)).toBe(true);

    markChildReportsDelivered(host, ["P"]);
    expect(premarked.deliveredToParent).toBe(true);
    expect(premarked.reportDelivered).toBe(true);
    expect(premarked.childReportClaimed).toBe(false);
    expect(premarked.reportSupersededBy).toBeUndefined();
  });
  it("explicit acceptance with an empty-string owner still supersedes (old explicit semantics retained)", () => {
    // The delegating record's delegateSessionId is the empty string: the old
    // explicit path scoped supersession to `ownerParentChainId: ""` and
    // accepted records whose parentChainId === "" took the consequence.
    // Implicit consumption of the same records never supersedes (pinned by
    // the root/empty-owner test above) — that asymmetry is entry policy.
    const emptyOwnerParent = reportRecord({
      delegationId: "empty-owner-nexus",
      delegateSessionId: "",
      status: "running",
      stopRequested: false,
      parentChainId: undefined,
      wake: createSubagentWakeState(0),
    }) as unknown as DelegationRecord;
    const a = chainRecord("A", {}, "leaf-chain", "");
    const b = chainRecord("B", {}, "leaf-chain", "");
    const foreign = chainRecord("X", {}, "foreign-chain", "other-parent");
    const records = [emptyOwnerParent, a, b, foreign];
    const delegations = new Map(records.map((entry) => [entry.delegationId, entry]));

    acceptDelegationReceipts(
      emptyOwnerParent,
      { role: "toolResult" },
      delegations,
      () => ["B"],
      chainLookupFor(records),
    );

    expect(b.deliveredToParent).toBe(true);
    expect(a.reportSupersededBy).toBe("B");
    expect(foreign.reportSupersededBy).toBeUndefined();
    expect(foreign.deliveredToParent).toBeUndefined();
  });
  it("nested implicit delivery excludes a deliveredToParent-only ancestor and delivers the failed descendant", async () => {
    // Selector contract (pinned in the supersession oracle): the selectors
    // never read deliveredToParent, so on the raw pool [A, B] they rank the
    // read success A latest. The nested caller excludes A before selection
    // via isUnconsumedReport (delegation-user-input.ts pool filter) — this
    // regression pins that stage contract on the implicit path: A is never
    // re-delivered and never rewritten, failed B arrives on its own.
    const nexus = nexusRecord();
    const a = chainRecord("A", { deliveredToParent: true }, "leaf-chain");
    const b = chainRecord("B", {
      status: "failed",
      result: { agentName: "leaf", status: "failed", report: "boom-B", turns: 1, toolCalls: 1 },
    }, "leaf-chain");
    const { host } = steerHostFor([nexus, a, b]);
    expect(isUnconsumedReport(a)).toBe(false);
    expect(isUnconsumedReport(b)).toBe(true);

    const batch = await nextChildReportForDelegation(host, nexus, new AbortController().signal);
    expect(batch?.childIds).toEqual(["B"]);
    expect(batch?.text).toContain("boom-B");
    expect(batch?.text).not.toContain("report-A");
    expect(a.reportSupersededBy).toBeUndefined();

    markChildReportsDelivered(host, batch!.childIds);
    expect(b.deliveredToParent).toBe(true);
    expect(b.reportDelivered).toBe(false);
    expect(a.reportSupersededBy).toBeUndefined();
    await expect(
      nextChildReportForDelegation(host, nexus, new AbortController().signal),
    ).resolves.toBeUndefined();
  });
});
