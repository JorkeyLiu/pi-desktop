import type { ContextCompactionRecord } from "@pi-desktop/shared";
import { describe, expect, it } from "vitest";
import {
  assertTrustedCompactionChain,
  assertTrustedStartupCompaction,
  compactionProvenanceForRead,
  hasCompactionProvenance,
} from "./compaction-trust.js";

const DIGEST = `sha256:${"a".repeat(64)}`;
const MAIN_DIGEST = `sha256-main-v1:${"b".repeat(64)}`;

function record(
  id: string,
  throughMessageId: string,
  baseCheckpointId: string | null,
  options: { source?: boolean; prefixDigest?: string; sourceThrough?: string } = {},
): ContextCompactionRecord {
  return {
    id,
    summary: `summary-${id}`,
    throughMessageId,
    tokensBefore: 10,
    createdAt: "2026-12-29T00:00:00.000Z",
    ...(options.source === false
      ? {}
      : {
          source: {
            throughMessageId: options.sourceThrough ?? throughMessageId,
            prefixDigest: options.prefixDigest ?? DIGEST,
            baseCheckpointId,
          },
        }),
  } as ContextCompactionRecord;
}


describe("compactionProvenanceForRead", () => {
  it("opts in only on the literal true", () => {
    expect(compactionProvenanceForRead({ compactionProvenance: true })).toBe(true);
    expect(compactionProvenanceForRead({ compactionProvenance: false })).toBeUndefined();
    expect(compactionProvenanceForRead({ compactionProvenance: "true" })).toBeUndefined();
    expect(compactionProvenanceForRead({})).toBeUndefined();
  });
});

describe("hasCompactionProvenance", () => {
  it("accepts only the literal true echo", () => {
    expect(hasCompactionProvenance({ compactionProvenance: true })).toBe(true);
    expect(hasCompactionProvenance({ compactionProvenance: false })).toBe(false);
    expect(hasCompactionProvenance({ compactionProvenance: "true" })).toBe(false);
    expect(hasCompactionProvenance({})).toBe(false);
  });
});

describe("assertTrustedCompactionChain", () => {
  it("allows an empty chain", () => {
    expect(() => assertTrustedCompactionChain([])).not.toThrow();
  });

  it("allows a single sourced first checkpoint based on null", () => {
    expect(() =>
      assertTrustedCompactionChain([record("c1", "m2", null)]),
    ).not.toThrow();
  });

  it("allows a tail chain where each later base is the previous record", () => {
    expect(() =>
      assertTrustedCompactionChain(
        [record("c1", "m2", null), record("c2", "m5", "c1", { prefixDigest: MAIN_DIGEST })],
      ),
    ).not.toThrow();
  });

  it("refuses an anchored capture based on an older checkpoint instead of the previous record", () => {
    // Settled contract: anchorSource carries the same base as a tail
    // capture. A capture taken before the current base (c2 at m5) must
    // reject rather than naming the older checkpoint in force at its
    // boundary (c1 at m2).
    expect(() =>
      assertTrustedCompactionChain([
        record("c1", "m2", null),
        record("c2", "m5", "c1"),
        record("c3", "m3", "c1"),
      ]),
    ).toThrow(/base/);
  });

  it("refuses a record that skips its immediate predecessor", () => {
    // Naming an earlier record than the previous one is a skipped
    // predecessor, even when that earlier record is in the chain.
    expect(() =>
      assertTrustedCompactionChain([
        record("c1", "m2", null),
        record("c2", "m3", "c1"),
        record("c3", "m5", "c1"),
      ]),
    ).toThrow(/previous record/);
    // Naming a predecessor that is not in the chain at all.
    expect(() =>
      assertTrustedCompactionChain([
        record("c1", "m2", null),
        record("c3", "m5", "c2"),
      ]),
    ).toThrow(/previous record/);
  });

  it("refuses a source-less record instead of filtering it", () => {
    expect(() =>
      assertTrustedCompactionChain([record("c1", "m2", null, { source: false })]),
    ).toThrow(/source/);
  });

  it("refuses a sourced record dependent on a source-less predecessor", () => {
    expect(() =>
      assertTrustedCompactionChain(
        [
          record("c1", "m2", null, { source: false }),
          record("c2", "m5", "c1"),
        ],
      ),
    ).toThrow();
  });

  it("refuses a first record whose base is not null", () => {
    expect(() =>
      assertTrustedCompactionChain([record("c1", "m2", "c0")]),
    ).toThrow(/base/);
  });

  it("refuses a later record whose base skips or invents a predecessor", () => {
    expect(() =>
      assertTrustedCompactionChain(
        [record("c1", "m2", null), record("c2", "m5", "cX")],
      ),
    ).toThrow(/base/);
    expect(() =>
      assertTrustedCompactionChain(
        [record("c1", "m2", null), record("c2", "m5", null)],
      ),
    ).toThrow(/base/);
  });

  it("refuses a record whose source boundary disagrees with its own boundary", () => {
    expect(() =>
      assertTrustedCompactionChain(
        [record("c1", "m2", null, { sourceThrough: "m3" })],
      ),
    ).toThrow(/through/);
  });

  it("refuses a record with an unrecognised digest tag or empty digest body", () => {
    expect(() =>
      assertTrustedCompactionChain(
        [record("c1", "m2", null, { prefixDigest: "md5:abc" })],
      ),
    ).toThrow(/digest/);
    expect(() =>
      assertTrustedCompactionChain(
        [record("c1", "m2", null, { prefixDigest: "sha256:" })],
      ),
    ).toThrow(/digest/);
    expect(() =>
      assertTrustedCompactionChain(
        [record("c1", "m2", null, { prefixDigest: "" })],
      ),
    ).toThrow(/digest/);
  });

  it("refuses a malformed record shape rather than trusting it", () => {
    expect(() =>
      assertTrustedCompactionChain(
        [{ id: "", throughMessageId: "m2" } as unknown as ContextCompactionRecord],
      ),
    ).toThrow();
  });

  it("does not silently drop a valid prefix before the tail", () => {
    // A chain whose second record is invalid must fail closed as a whole:
    // silently keeping only the valid prefix would install a summary the
    // durable line has since superseded.
    const chain = [record("c1", "m2", null), record("c2", "m5", "missing")];
    expect(() => assertTrustedCompactionChain(chain)).toThrow();
    // The refusal must not mutate the caller's chain.
    expect(chain.map((entry) => entry.id)).toEqual(["c1", "c2"]);
  });

  it("refuses when the active compaction disagrees with the chain tail", () => {
    const chain = [record("c1", "m2", null), record("c2", "m5", "c1")];
    expect(() =>
      assertTrustedCompactionChain(chain, {
        activeCompaction: record("c1", "m2", null),
      }),
    ).toThrow(/active/);
    expect(() =>
      assertTrustedCompactionChain(chain, {
        activeCompaction: chain[1],
      }),
    ).not.toThrow();
  });

  it("refuses an active compaction when the chain is empty", () => {
    expect(() =>
      assertTrustedCompactionChain([], {
        activeCompaction: record("c1", "m2", null),
      }),
    ).toThrow();
  });
});

describe("assertTrustedStartupCompaction", () => {
  it("allows an empty chain with no echo (old host, complete raw history)", () => {
    expect(() =>
      assertTrustedStartupCompaction({
        compactions: [],
        compactionProvenance: undefined,
      }),
    ).not.toThrow();
    expect(() =>
      assertTrustedStartupCompaction({
        compactions: undefined,
        compaction: undefined,
        compactionProvenance: undefined,
      }),
    ).not.toThrow();
  });

  it("refuses an explicitly defined non-array compactions instead of treating it as empty", () => {
    // A lengthless object (or null) has no `.length`, so a length-based
    // chain derivation would read it as an empty chain and boot on raw
    // history while the constructor receives the malformed raw value.
    // `compactions` is optional-only in the declared input: an undefined
    // field is the empty case, anything defined must be an array.
    for (const compactions of [{}, null, "c1"] as unknown[]) {
      expect(() =>
        assertTrustedStartupCompaction({
          compaction: undefined,
          compactions: compactions as never,
          compactionProvenance: true,
        }),
      ).toThrow(/not an array/);
    }
    // Even beside a valid single active compaction, a defined
    // non-array `compactions` refuses rather than falling back to it.
    const c1 = record("c1", "m2", null);
    expect(() =>
      assertTrustedStartupCompaction({
        compaction: c1,
        compactions: {} as never,
        compactionProvenance: true,
      }),
    ).toThrow(/not an array/);
  });

  it("allows a valid sourced chain with the provenance echo", () => {
    const c1 = record("c1", "m2", null);
    expect(() =>
      assertTrustedStartupCompaction({
        compaction: c1,
        compactions: [c1],
        compactionProvenance: true,
      }),
    ).not.toThrow();
  });

  it("refuses a sourced chain when the echo is missing (old Host, unsafe cache)", () => {
    const c1 = record("c1", "m2", null);
    expect(() =>
      assertTrustedStartupCompaction({
        compaction: c1,
        compactions: [c1],
        compactionProvenance: undefined,
      }),
    ).toThrow(/provenance/);
  });

  it("refuses a sourced chain on a malformed echo", () => {
    const c1 = record("c1", "m2", null);
    for (const echo of [false, "true", 1, null] as const) {
      expect(() =>
        assertTrustedStartupCompaction({
          compaction: c1,
          compactions: [c1],
          compactionProvenance: echo,
        }),
      ).toThrow(/provenance/);
    }
  });

  it("refuses a source-less chain even with the echo (echo never authenticates shape)", () => {
    expect(() =>
      assertTrustedStartupCompaction({
        compactions: [record("c1", "m2", null, { source: false })],
        compactionProvenance: true,
      }),
    ).toThrow(/source/);
  });

  it("refuses a dependent chain even with the echo", () => {
    expect(() =>
      assertTrustedStartupCompaction({
        compactions: [
          record("c1", "m2", null),
          record("c2", "m5", "cX"),
        ],
        compactionProvenance: true,
      }),
    ).toThrow();
  });

  it("refuses when only the legacy single compaction is present without echo", () => {
    expect(() =>
      assertTrustedStartupCompaction({
        compaction: record("c1", "m2", null),
        compactionProvenance: undefined,
      }),
    ).toThrow(/provenance/);
  });

  it("refuses when the active compaction is not the chain tail", () => {
    const c1 = record("c1", "m2", null);
    const c2 = record("c2", "m5", "c1");
    expect(() =>
      assertTrustedStartupCompaction({
        compaction: c1,
        compactions: [c1, c2],
        compactionProvenance: true,
      }),
    ).toThrow(/active/);
  });

  it("preserves the sourced prefix in the refusal: no silent truncation to a valid prefix", () => {
    // History may already be prefix-truncated behind c1; dropping c2 and
    // booting on c1 would resurrect a superseded summary. Fail closed.
    const c1 = record("c1", "m2", null);
    const bad = record("c2", "m5", "c1", { prefixDigest: "sha256:" });
    const chain = [c1, bad];
    expect(() =>
      assertTrustedStartupCompaction({
        compaction: bad,
        compactions: chain,
        compactionProvenance: true,
      }),
    ).toThrow();
    expect(chain.map((entry) => entry.id)).toEqual(["c1", "c2"]);
  });
});
