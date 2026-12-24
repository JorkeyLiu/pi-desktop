import { describe, expect, it } from "vitest";
import {
  markSupersededAncestors,
  selectAutoDeliveryCandidates,
  selectAutoSelection,
  selectAutoWaitTargets,
  type SupersessionChainLookup,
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

/**
 * Fixed pre-refactor oracle for the three automatic selectors. Each case
 * pins the ids/order the old per-selector rank loops produced, so the
 * shared per-group analysis kernel must reproduce them exactly. Cases
 * cover rank vs input order, rank ties (first wins), deliverable success
 * vs failed/blank/stopped/aborted, running newest, consumed/superseded
 * filtering (`groupPending` vs `selectAutoSelection` includeConsumed),
 * the init-failure premark (`reportDelivered` true but
 * `deliveredToParent` unset) entering only the nested pool, and a
 * missing chain lookup falling back to input order.
 */
describe("automatic selectors: fixed oracle (phase 4 characterization)", () => {
  const ids = (records: readonly SupersessionRecord[]) =>
    records.map((entry) => entry.delegationId);

  function oracleLookup(chains: Array<{ delegateSessionId: string; delegationIds: string[] }>): SupersessionChainLookup {
    return (id) => chains.find((entry) => entry.delegationIds.includes(id));
  }

  type Case = {
    name: string;
    records: SupersessionRecord[];
    lookup: SupersessionChainLookup;
    wait: string[];
    delivery: string[];
    nested: string[];
  };

  const CHAIN3 = { delegateSessionId: "chain-1", delegationIds: ["A", "B", "C"] };
  const noLookup: SupersessionChainLookup = () => undefined;
  const failedB: Partial<SupersessionRecord> = { status: "failed", result: { report: "boom-B" } };
  const blankB: Partial<SupersessionRecord> = { status: "completed", result: { report: "   " } };
  const abortedB: Partial<SupersessionRecord> = { status: "aborted", result: { report: "aborted-B" } };
  const stoppedB: Partial<SupersessionRecord> = { status: "stopped", result: { report: "stopped-B" } };
  const runningB: Partial<SupersessionRecord> = { status: "running", result: undefined };

  const cases: Case[] = [
    {
      name: "all-success chain keeps newest wait target and newest success for delivery/nested",
      records: [record("A"), record("B"), record("C")],
      lookup: oracleLookup([CHAIN3]),
      wait: ["C"], delivery: ["C"], nested: ["C"],
    },
    {
      name: "input order does not beat chain rank",
      records: [record("C"), record("A"), record("B")],
      lookup: oracleLookup([CHAIN3]),
      wait: ["C"], delivery: ["C"], nested: ["C"],
    },
    {
      name: "failed newest descendant: wait newest, delivery/nested keep earlier success",
      records: [record("A"), record("B", failedB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["B"], delivery: ["A"], nested: ["A"],
    },
    {
      name: "blank completed descendant never hides earlier success",
      records: [record("A"), record("B", blankB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["B"], delivery: ["A"], nested: ["A"],
    },
    {
      name: "aborted descendant never hides earlier success",
      records: [record("A"), record("B", abortedB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["B"], delivery: ["A"], nested: ["A"],
    },
    {
      name: "stopped descendant never hides earlier success",
      records: [record("A"), record("B", stoppedB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["B"], delivery: ["A"], nested: ["A"],
    },
    {
      name: "no deliverable success keeps the whole group in every selector",
      records: [record("A", failedB), record("B", blankB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["A", "B"], delivery: ["A", "B"], nested: ["A", "B"],
    },
    {
      name: "running newest with earlier success: wait/nested wait on running run, delivery keeps earlier success",
      records: [record("A"), record("B", runningB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["B"], delivery: ["A"], nested: ["B"],
    },
    {
      name: "running newest with no deliverable success keeps whole group in every selector (wait narrows only when a success exists)",
      records: [record("A", failedB), record("B", runningB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["A", "B"], delivery: ["A", "B"], nested: ["A", "B"],
    },
    {
      // Distinguishing: failed B means root pools (groupPending excludes the
      // reportDelivered A) keep [B], while the nested includeConsumed pool
      // still groups A and ranks its success latest -> [A].
      name: "reportDelivered ancestor leaves root pools; nested pool still ranks it latest success over failed B",
      records: [record("A", { reportDelivered: true }), record("B", failedB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["B"], delivery: ["B"], nested: ["A"],
    },
    {
      name: "superseded success leaves groupPending; nested pool still ranks it as latest success",
      records: [record("A", { reportSupersededBy: "B" }), record("B", failedB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["B"], delivery: ["B"], nested: ["A"],
    },
    {
      // Distinguishing: init-failure premark (reportDelivered=true, not a
      // receipt) + failed B -> root pools keep only [B]; the nested
      // includeConsumed pool keeps the whole no-success group [A, B].
      name: "init-failure premark leaves root pools, stays in nested no-success group over failed B",
      records: [record("A", { reportDelivered: true, status: "failed", result: { report: "" } }), record("B", failedB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["B"], delivery: ["B"], nested: ["A", "B"],
    },
    {
      // Structural: selectors never read deliveredToParent. A read ancestor
      // (deliveredToParent only) still ranks as latest success here; the
      // nested caller excludes it via isUnconsumedReport before selection
      // (pinned in delegation-report-selection.test.ts).
      name: "deliveredToParent-only ancestor still ranks latest success (selector does not read that flag)",
      records: [record("A", { deliveredToParent: true }), record("B", failedB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["B"], delivery: ["A"], nested: ["A"],
    },
    {
      // Structural: selectors never read childReportClaimed either. The
      // field is not on SupersessionRecord, hence the assertion cast; the
      // nested caller excludes claimed records via isUnconsumedReport.
      name: "claimed ancestor still ranks latest success (selector does not read the claim flag)",
      records: [record("A", { childReportClaimed: true } as Partial<SupersessionRecord>), record("B", failedB)],
      lookup: oracleLookup([CHAIN3]),
      wait: ["B"], delivery: ["A"], nested: ["A"],
    },
    {
      name: "missing chain lookup falls back to delegateSessionId grouping and input-order rank",
      records: [record("A"), record("B")],
      lookup: noLookup,
      wait: ["B"], delivery: ["B"], nested: ["B"],
    },
    {
      name: "missing lookup and no success keeps input order",
      records: [record("B", failedB), record("A", blankB)],
      lookup: noLookup,
      wait: ["B", "A"], delivery: ["B", "A"], nested: ["B", "A"],
    },
    {
      name: "empty input selects nothing",
      records: [],
      lookup: oracleLookup([CHAIN3]),
      wait: [], delivery: [], nested: [],
    },
    {
      name: "independent chains never merge: each contributes its own pick, original order preserved",
      records: [
        record("A"),
        record("other-1", { delegateSessionId: "chain-2", result: { report: "other-1" } }),
        record("B"),
        record("other-2", { delegateSessionId: "chain-2", result: { report: "other-2" } }),
      ],
      lookup: oracleLookup([
        CHAIN3,
        { delegateSessionId: "chain-2", delegationIds: ["other-1", "other-2"] },
      ]),
      wait: ["B", "other-2"], delivery: ["B", "other-2"], nested: ["B", "other-2"],
    },
  ];

  for (const entry of cases) {
    it(entry.name, () => {
      expect(ids(selectAutoWaitTargets(entry.records, entry.lookup))).toEqual(entry.wait);
      expect(ids(selectAutoDeliveryCandidates(entry.records, entry.lookup))).toEqual(entry.delivery);
      expect(ids(selectAutoSelection(entry.records, entry.lookup))).toEqual(entry.nested);
    });
  }

  it("rank tie keeps the first maximal record in every selector", () => {
    // Two distinct records share delegationId B (rank tie via chain index):
    // strict `>` comparison must keep the first encountered maximum.
    const firstB = record("B");
    const secondB = record("B", { result: { report: "report-B-second" } });
    const records = [record("A"), firstB, secondB];
    const lookup = oracleLookup([CHAIN3]);
    expect(selectAutoWaitTargets(records, lookup)).toEqual([firstB]);
    expect(selectAutoDeliveryCandidates(records, lookup)).toEqual([firstB]);
    expect(selectAutoSelection(records, lookup)).toEqual([firstB]);
  });

  it("selectors never mutate records", () => {
    const records = [record("A"), record("B", runningB), record("C", { reportDelivered: true })];
    const before = records.map((entry) => ({ ...entry }));
    const lookup = oracleLookup([CHAIN3]);
    selectAutoWaitTargets(records, lookup);
    selectAutoDeliveryCandidates(records, lookup);
    selectAutoSelection(records, lookup);
    expect(records).toEqual(before);
  });
});
