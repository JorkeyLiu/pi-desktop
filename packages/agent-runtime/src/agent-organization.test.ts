import { describe, expect, it } from "vitest";
import {
  MAX_PARALLEL_WORKING_DELEGATIONS,
  recordHoldsWorkingSlot,
  tryAdmitWorkingSpawn,
  workingDelegationCount,
  workingCapErrorText,
  type WorkingSlotRecord,
} from "./agent-organization.js";

function runningChain(depth: number): WorkingSlotRecord[] {
  // A linear chain of `depth` running coordinators plus one leaf: record 0
  // is root-owned (no parent chain), each next record names its parent's
  // chain, and the final record is the working leaf.
  const records: WorkingSlotRecord[] = [];
  for (let i = 0; i < depth; i += 1) {
    records.push({
      delegationId: `d${i}`,
      status: "running",
      delegateSessionId: `chain-${i}`,
      ...(i > 0 ? { parentChainId: `chain-${i - 1}` } : {}),
    });
  }
  records.push({
    delegationId: "leaf",
    status: "running",
    delegateSessionId: "chain-leaf",
    parentChainId: `chain-${depth - 1}`,
  });
  return records;
}

describe("working-slot accounting (ADR 0354)", () => {
  it("counts only the leaf in a >10-deep coordinator chain", () => {
    const records = runningChain(12);
    expect(records).toHaveLength(13);
    // Every coordinator is blocked on its direct child, so only the leaf
    // performs work: a long legal chain never fills the working pool.
    expect(workingDelegationCount(records)).toBe(1);
    expect(tryAdmitWorkingSpawn({ records, reservations: 0, childPerformsWork: true })).toBe("ok");
  });

  it("frees a coordinator's slot while it awaits child reports", () => {
    const records = runningChain(3);
    const chainIds = new Set(
      records.filter((r) => r.parentChainId !== undefined).map((r) => r.parentChainId as string),
    );
    expect(recordHoldsWorkingSlot(records[0], chainIds)).toBe(false);
    expect(recordHoldsWorkingSlot(records[2], chainIds)).toBe(false);
    expect(recordHoldsWorkingSlot(records[3], chainIds)).toBe(true);
    // The awaiting flag frees the slot even with no running child beneath.
    const waiting: WorkingSlotRecord = {
      delegationId: "w",
      status: "running",
      delegateSessionId: "chain-w",
      awaitingChildReports: true,
    };
    expect(recordHoldsWorkingSlot(waiting, new Set())).toBe(false);
    expect(workingDelegationCount([waiting])).toBe(0);
  });

  it("refuses admission explicitly at the cap, and releases on settlement", () => {
    const records: WorkingSlotRecord[] = Array.from(
      { length: MAX_PARALLEL_WORKING_DELEGATIONS },
      (_, i) => ({
        delegationId: `w${i}`,
        status: "running",
        delegateSessionId: `chain-w${i}`,
      }),
    );
    expect(workingDelegationCount(records)).toBe(MAX_PARALLEL_WORKING_DELEGATIONS);
    expect(tryAdmitWorkingSpawn({ records, reservations: 0, childPerformsWork: true })).toBe("cap");
    expect(workingCapErrorText()).toContain(
      `${MAX_PARALLEL_WORKING_DELEGATIONS} delegations are already doing work`,
    );
    // A settled or cancelled record no longer holds its slot.
    const settled = records.map((r, i) =>
      i === 0 ? { ...r, status: "completed" } : r,
    );
    expect(tryAdmitWorkingSpawn({ records: settled, reservations: 0, childPerformsWork: true })).toBe("ok");
    // In-flight reservations count against the cap too.
    expect(
      tryAdmitWorkingSpawn({ records: settled, reservations: 1, childPerformsWork: true }),
    ).toBe("cap");
    // A spawn that performs no work now never consumes a slot.
    expect(
      tryAdmitWorkingSpawn({ records, reservations: 0, childPerformsWork: false }),
    ).toBe("ok");
  });
});
