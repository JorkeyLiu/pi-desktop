import { describe, expect, it } from "vitest";
import {
  markSupersededAncestors,
  selectAutoDeliveryCandidates,
  selectAutoWaitTargets,
  type SupersessionRecord,
} from "./delegation-report-supersession.js";

const chain = {
  delegateSessionId: "chain-1",
  delegationIds: ["A", "B", "C"],
};

function lookup(id: string) {
  return chain.delegationIds.includes(id) ? chain : undefined;
}

function record(
  delegationId: string,
  overrides: Partial<SupersessionRecord> = {},
): SupersessionRecord {
  return {
    delegationId,
    delegateSessionId: chain.delegateSessionId,
    status: "completed",
    reportDelivered: false,
    result: { report: `report-${delegationId}` },
    ...overrides,
  };
}

describe("delegation report supersession", () => {
  it("marks only undelivered ancestors when a successful descendant is accepted", () => {
    const a = record("A");
    const b = record("B");
    const c = record("C");
    const marked = markSupersededAncestors(["B"], [a, b, c], lookup);

    expect(marked).toEqual(["A"]);
    expect(a.reportSupersededBy).toBe("B");
    expect(a.reportDelivered).toBe(false);
    expect(b.reportSupersededBy).toBeUndefined();
    expect(c.reportSupersededBy).toBeUndefined();
    expect(markSupersededAncestors(["B"], [a, b, c], lookup)).toEqual([]);
  });

  it("keeps the earlier success usable when the continuation has no final report", () => {
    for (const descendant of [
      { status: "failed", result: { report: "failed after one turn" } },
      { status: "aborted", result: { report: "aborted" } },
      { status: "stopped", result: { report: "stopped" } },
      { status: "completed", result: { report: "   " } },
      { status: "completed", result: undefined },
    ]) {
      const a = record("A");
      const b = record("B", descendant);

      expect(markSupersededAncestors(["B"], [a, b], lookup)).toEqual([]);
      expect(a.reportSupersededBy).toBeUndefined();
      // The newest run owns the next wait, but it never displaces the earlier
      // successful report when the settled batch is assembled.
      expect(selectAutoWaitTargets([a, b], lookup)).toEqual([b]);
      expect(selectAutoDeliveryCandidates([a, b], lookup)).toEqual([a]);
    }
  });

  it("waits for the newest chain run so a late success cannot lose to its ancestor", () => {
    const a = record("A");
    const running = record("B", { status: "running", result: undefined });
    const completed = record("B");

    expect(selectAutoWaitTargets([a, running], lookup)).toEqual([running]);
    expect(selectAutoDeliveryCandidates([a, completed], lookup)).toEqual([
      completed,
    ]);
  });

  it("keeps unrelated chains and already delivered records untouched", () => {
    const a = record("A");
    const b = record("B", { reportDelivered: true });
    const other = record("other", {
      delegateSessionId: "chain-2",
      result: { report: "other report" },
    });
    const otherLookup = (id: string) =>
      id === "other"
        ? { delegateSessionId: "chain-2", delegationIds: ["other"] }
        : lookup(id);

    expect(selectAutoDeliveryCandidates([a, b, other], otherLookup)).toEqual([
      a,
      other,
    ]);
    expect(
      markSupersededAncestors(["other"], [a, b, other], otherLookup),
    ).toEqual([]);
    expect(a.reportSupersededBy).toBeUndefined();
  });
});
