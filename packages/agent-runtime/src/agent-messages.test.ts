import { describe, expect, it } from "vitest";
import { rawProviderOutputTokens, toJsonObject, toJsonValue } from "./agent-messages.js";

describe("agent message JSON projections", () => {
  it("keeps JSON objects and rejects readonly arrays as object maps", () => {
    const values: readonly unknown[] = Object.freeze([{ nested: "value" }]);

    expect(toJsonObject({ details: values })).toEqual({ details: [{ nested: "value" }] });
    expect(toJsonObject(values)).toEqual({});
    expect(toJsonValue(values)).toEqual([{ nested: "value" }]);
  });
});

describe("raw provider output tokens for throughput", () => {
  const usage = (output: unknown) => ({ input: 10, output }) as never;

  it("accepts only a nonnegative integer raw provider output", () => {
    expect(rawProviderOutputTokens(usage(134))).toBe(134);
    // A genuinely reported zero over a positive request is a real count.
    expect(rawProviderOutputTokens(usage(0))).toBe(0);
  });

  it("rejects missing, NaN, negative, fractional, and infinite raw counts", () => {
    expect(rawProviderOutputTokens(usage(undefined))).toBeUndefined();
    expect(rawProviderOutputTokens(usage(Number.NaN))).toBeUndefined();
    expect(rawProviderOutputTokens(usage(-1))).toBeUndefined();
    expect(rawProviderOutputTokens(usage(12.5))).toBeUndefined();
    expect(rawProviderOutputTokens(usage(Number.POSITIVE_INFINITY))).toBeUndefined();
    expect(rawProviderOutputTokens(undefined)).toBeUndefined();
    expect(rawProviderOutputTokens(null)).toBeUndefined();
  });

  it("excludes the all-zero placeholder but keeps display normalization intact", () => {
    // The all-zero placeholder is not a reported count: no sample. This is
    // about the raw field only; usageFromPi keeps its own all-zero
    // exclusion and its rounding/clamping for display and persistence.
    expect(
      rawProviderOutputTokens({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 } as never),
    ).toBeUndefined();
  });
});
