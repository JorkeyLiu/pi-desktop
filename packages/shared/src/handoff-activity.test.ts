import { describe, expect, it } from "vitest";
import {
  isDelegationHandoffActivityTiming,
  isValidHandoffTriggerSnapshot,
  sanitizeDelegationHandoffActivityTiming,
} from "./handoff-activity.js";

const MAX = Number.MAX_SAFE_INTEGER;

describe("isValidHandoffTriggerSnapshot", () => {
  it("accepts {} (all three snapshot fields optional)", () => {
    expect(isValidHandoffTriggerSnapshot({})).toBe(true);
  });

  it("accepts a snapshot with all three fields at valid values", () => {
    expect(
      isValidHandoffTriggerSnapshot({
        thresholdTokens: 100_000,
        estimatedContextTokens: 120_000,
        latestMeasuredContextTokens: 110_000,
      }),
    ).toBe(true);
  });

  it("accepts each field independently and the exact lower bounds", () => {
    expect(isValidHandoffTriggerSnapshot({ thresholdTokens: 1 })).toBe(true);
    expect(isValidHandoffTriggerSnapshot({ estimatedContextTokens: 0 })).toBe(true);
    expect(isValidHandoffTriggerSnapshot({ latestMeasuredContextTokens: 1 })).toBe(true);
  });

  it("accepts MAX_SAFE_INTEGER for each field", () => {
    expect(isValidHandoffTriggerSnapshot({ thresholdTokens: MAX })).toBe(true);
    expect(isValidHandoffTriggerSnapshot({ estimatedContextTokens: MAX })).toBe(true);
    expect(isValidHandoffTriggerSnapshot({ latestMeasuredContextTokens: MAX })).toBe(true);
    expect(
      isValidHandoffTriggerSnapshot({
        thresholdTokens: MAX,
        estimatedContextTokens: MAX,
        latestMeasuredContextTokens: MAX,
      }),
    ).toBe(true);
  });

  it("ignores existing/non-snapshot fields entirely", () => {
    expect(
      isValidHandoffTriggerSnapshot({
        operationId: "op-1",
        owner: "main",
        phase: "generating",
        generation: 1,
        attempt: 1,
        maxAttempts: 3,
        startedAt: 1_000,
        continued: false,
        anythingElse: "ignored",
        nested: { thresholdTokens: "not checked" },
      }),
    ).toBe(true);
    // Even a full older-producer frame (no snapshot fields) is valid.
    expect(
      isValidHandoffTriggerSnapshot({
        thresholdTokens: 1_000,
        estimatedContextTokens: 1_500,
      }),
    ).toBe(true);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["array", []],
    ["array with snapshot", [{ thresholdTokens: 1 }]],
    ["number scalar", 42],
    ["string scalar", "snapshot"],
    ["boolean scalar", true],
  ])("rejects non-object input: %s", (_label, value) => {
    expect(isValidHandoffTriggerSnapshot(value)).toBe(false);
  });

  it.each([
    ["thresholdTokens: 0 (below floor)", { thresholdTokens: 0 }],
    ["thresholdTokens: -1", { thresholdTokens: -1 }],
    ["estimatedContextTokens: -1 (below floor)", { estimatedContextTokens: -1 }],
    ["latestMeasuredContextTokens: 0 (below floor)", { latestMeasuredContextTokens: 0 }],
    ["latestMeasuredContextTokens: -5", { latestMeasuredContextTokens: -5 }],
    ["thresholdTokens: NaN", { thresholdTokens: Number.NaN }],
    ["estimatedContextTokens: Infinity", { estimatedContextTokens: Number.POSITIVE_INFINITY }],
    ["latestMeasuredContextTokens: -Infinity", { latestMeasuredContextTokens: Number.NEGATIVE_INFINITY }],
    ["thresholdTokens: fractional", { thresholdTokens: 10.2 }],
    ["estimatedContextTokens: fractional", { estimatedContextTokens: 0.5 }],
    ["latestMeasuredContextTokens: fractional", { latestMeasuredContextTokens: 1.5 }],
    ["thresholdTokens: MAX_SAFE_INTEGER + 1", { thresholdTokens: MAX + 1 }],
    ["estimatedContextTokens: MAX_SAFE_INTEGER + 1", { estimatedContextTokens: MAX + 1 }],
    ["latestMeasuredContextTokens: MAX_SAFE_INTEGER + 1", { latestMeasuredContextTokens: MAX + 1 }],
    ["thresholdTokens: string", { thresholdTokens: "100000" }],
    ["estimatedContextTokens: string", { estimatedContextTokens: "120000" }],
    ["latestMeasuredContextTokens: string", { latestMeasuredContextTokens: "5" }],
    ["thresholdTokens: null (present, not absent)", { thresholdTokens: null }],
    ["one bad field among valid ones", { thresholdTokens: 1, estimatedContextTokens: -1, latestMeasuredContextTokens: 1 }],
  ])("rejects %s", (_label, value) => {
    expect(isValidHandoffTriggerSnapshot(value)).toBe(false);
  });
});

describe("DelegationHandoffActivityTiming optional trigger evidence", () => {
  const core = { startedAt: 1_700_000_000_000, endedAt: 1_700_000_001_500, attempts: 2, maxAttempts: 3 };

  it("still accepts an older timing record with no trigger evidence", () => {
    expect(isDelegationHandoffActivityTiming(core)).toBe(true);
    expect(sanitizeDelegationHandoffActivityTiming(core)).toEqual(core);
  });

  it("accepts timing with each valid optional field independently", () => {
    expect(isDelegationHandoffActivityTiming({ ...core, thresholdTokens: 100_000 })).toBe(true);
    expect(isDelegationHandoffActivityTiming({ ...core, estimatedContextTokens: 0 })).toBe(true);
    expect(isDelegationHandoffActivityTiming({ ...core, latestMeasuredContextTokens: 1 })).toBe(true);
    expect(
      isDelegationHandoffActivityTiming({
        ...core,
        thresholdTokens: 100_000,
        estimatedContextTokens: 120_000,
        latestMeasuredContextTokens: 110_000,
      }),
    ).toBe(true);
  });

  it.each([
    ["thresholdTokens: 0", { thresholdTokens: 0 }],
    ["estimatedContextTokens: -1", { estimatedContextTokens: -1 }],
    ["latestMeasuredContextTokens: 0", { latestMeasuredContextTokens: 0 }],
    ["thresholdTokens: fractional", { thresholdTokens: 1.5 }],
    ["estimatedContextTokens: string", { estimatedContextTokens: "120000" }],
    ["latestMeasuredContextTokens: null", { latestMeasuredContextTokens: null }],
    ["thresholdTokens: unsafe", { thresholdTokens: Number.MAX_SAFE_INTEGER + 1 }],
  ])("strict guard rejects present-but-invalid optional: %s", (_label, extra) => {
    expect(isDelegationHandoffActivityTiming({ ...core, ...extra })).toBe(false);
  });

  it("sanitize drops only the invalid optional fields and keeps a valid core", () => {
    expect(
      sanitizeDelegationHandoffActivityTiming({
        ...core,
        thresholdTokens: "corrupt",
        estimatedContextTokens: 120_000,
        latestMeasuredContextTokens: -3,
      }),
    ).toEqual({ ...core, estimatedContextTokens: 120_000 });
  });

  it.each([
    ["null", null],
    ["string", "timing"],
    ["attempts above budget", { ...core, attempts: 4 }],
    ["endedAt before startedAt", { ...core, endedAt: core.startedAt - 1 }],
    ["attempts 0", { ...core, attempts: 0 }],
  ])("sanitize rejects a malformed core: %s", (_label, value) => {
    expect(sanitizeDelegationHandoffActivityTiming(value)).toBeUndefined();
    expect(isDelegationHandoffActivityTiming(value)).toBe(false);
  });
});
