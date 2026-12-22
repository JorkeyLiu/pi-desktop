import { describe, expect, it } from "vitest";
import {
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
