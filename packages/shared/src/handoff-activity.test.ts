import { describe, expect, it } from "vitest";
import { isValidHandoffTriggerSnapshot } from "./handoff-activity.js";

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
