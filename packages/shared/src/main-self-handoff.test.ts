import { describe, expect, it } from "vitest";
import {
  DEFAULT_MAIN_CONTEXT_WINDOW,
  DEFAULT_MAIN_HANDOFF_PERCENT,
  DEFAULT_MAIN_HANDOFF_TOKENS,
  DEFAULT_MAIN_SELF_HANDOFF_SETTINGS,
  MAX_MAIN_HANDOFF_PERCENT,
  MAX_MAIN_HANDOFF_TOKENS,
  MIN_MAIN_HANDOFF_PERCENT,
  MIN_MAIN_HANDOFF_TOKENS,
  isMainSelfHandoffSettings,
  mainHandoffKTokensToTokens,
  mainHandoffTokensToKTokens,
  mainHandoffCheckpointDetails,
  mainSelfHandoffBounds,
  mainSelfHandoffEnabled,
  mainSelfHandoffThresholdTokens,
  normalizeMainSelfHandoffSettings,
  resolveMainSelfHandoffContextWindow,
} from "./main-self-handoff.js";

describe("normalizeMainSelfHandoffSettings", () => {
  it("defaults to off, so every settings document written before this feature reads as disabled", () => {
    expect(normalizeMainSelfHandoffSettings(undefined)).toEqual({ kind: "off" });
    expect(normalizeMainSelfHandoffSettings(null)).toEqual({ kind: "off" });
    expect(normalizeMainSelfHandoffSettings({} as never)).toEqual({ kind: "off" });
    expect(DEFAULT_MAIN_SELF_HANDOFF_SETTINGS).toEqual({ kind: "off" });
  });

  it("keeps the triggers exclusive and off value-free", () => {
    expect(normalizeMainSelfHandoffSettings({ kind: "off" })).toEqual({ kind: "off" });
    expect(normalizeMainSelfHandoffSettings({ kind: "off", value: 5 } as never)).toEqual({
      kind: "off",
    });
    expect(
      normalizeMainSelfHandoffSettings({ kind: "context-tokens", value: 30_000 }),
    ).toEqual({ kind: "context-tokens", value: 30_000 });
    expect(
      normalizeMainSelfHandoffSettings({ kind: "context-percent", value: 85 }),
    ).toEqual({ kind: "context-percent", value: 85 });
  });

  it("applies the per-kind remembered default when a value is missing", () => {
    expect(normalizeMainSelfHandoffSettings({ kind: "context-tokens" })).toEqual({
      kind: "context-tokens",
      value: DEFAULT_MAIN_HANDOFF_TOKENS,
    });
    expect(normalizeMainSelfHandoffSettings({ kind: "context-percent" })).toEqual({
      kind: "context-percent",
      value: DEFAULT_MAIN_HANDOFF_PERCENT,
    });
    expect(DEFAULT_MAIN_HANDOFF_TOKENS).toBe(200_000);
    expect(DEFAULT_MAIN_HANDOFF_PERCENT).toBe(80);
  });

  it("resolves invalid enabled values to off, never to a near-zero threshold", () => {
    for (const value of [0, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, "80"]) {
      expect(
        normalizeMainSelfHandoffSettings({
          kind: "context-tokens",
          value: value as never,
        }),
      ).toEqual({ kind: "off" });
      expect(
        normalizeMainSelfHandoffSettings({
          kind: "context-percent",
          value: value as never,
        }),
      ).toEqual({ kind: "off" });
    }
  });

  it("clamps out-of-range positive values into the kind bounds", () => {
    expect(
      normalizeMainSelfHandoffSettings({ kind: "context-tokens", value: 1 }),
    ).toEqual({ kind: "context-tokens", value: MIN_MAIN_HANDOFF_TOKENS });
    expect(
      normalizeMainSelfHandoffSettings({ kind: "context-tokens", value: 9_999_999 }),
    ).toEqual({ kind: "context-tokens", value: MAX_MAIN_HANDOFF_TOKENS });
    expect(
      normalizeMainSelfHandoffSettings({ kind: "context-percent", value: 250 }),
    ).toEqual({ kind: "context-percent", value: MAX_MAIN_HANDOFF_PERCENT });
    expect(mainSelfHandoffBounds("context-percent")).toEqual([
      MIN_MAIN_HANDOFF_PERCENT,
      MAX_MAIN_HANDOFF_PERCENT,
    ]);
    expect(mainSelfHandoffBounds("off")).toBeNull();
  });
});

describe("isMainSelfHandoffSettings / enabled", () => {
  it("accepts canonical shapes and rejects mistyped values", () => {
    expect(isMainSelfHandoffSettings({ kind: "off" })).toBe(true);
    expect(isMainSelfHandoffSettings({ kind: "off", value: 1 })).toBe(false);
    expect(isMainSelfHandoffSettings({ kind: "context-percent", value: 90 })).toBe(true);
    expect(isMainSelfHandoffSettings({ kind: "context-percent" })).toBe(true);
    expect(isMainSelfHandoffSettings({ kind: "context-percent", value: "90" })).toBe(false);
    expect(isMainSelfHandoffSettings({ kind: "tool-calls", value: 1 })).toBe(false);
    expect(isMainSelfHandoffSettings(null)).toBe(false);
  });

  it("reports enabled only for the two triggers", () => {
    expect(mainSelfHandoffEnabled({ kind: "context-tokens" })).toBe(true);
    expect(mainSelfHandoffEnabled({ kind: "context-percent" })).toBe(true);
    expect(mainSelfHandoffEnabled({ kind: "off" })).toBe(false);
    expect(mainSelfHandoffEnabled(undefined)).toBe(false);
  });
});

describe("k-token conversions", () => {
  it("round-trip exactly", () => {
    expect(mainHandoffKTokensToTokens(200)).toBe(200_000);
    expect(mainHandoffTokensToKTokens(1_500)).toBe(1.5);
    expect(mainHandoffKTokensToTokens(mainHandoffTokensToKTokens(1_500))).toBe(1_500);
  });
});

describe("resolveMainSelfHandoffContextWindow", () => {
  it("uses the reported window rounded, with the shared 128k fallback", () => {
    expect(resolveMainSelfHandoffContextWindow({ contextWindow: 256_000 })).toBe(256_000);
    expect(resolveMainSelfHandoffContextWindow({ contextWindow: 0 })).toBe(
      DEFAULT_MAIN_CONTEXT_WINDOW,
    );
    expect(resolveMainSelfHandoffContextWindow({})).toBe(DEFAULT_MAIN_CONTEXT_WINDOW);
    expect(DEFAULT_MAIN_CONTEXT_WINDOW).toBe(128_000);
  });
});

describe("mainSelfHandoffThresholdTokens", () => {
  it("is null when off or absent", () => {
    expect(mainSelfHandoffThresholdTokens(undefined, { contextWindow: 128_000 })).toBeNull();
    expect(
      mainSelfHandoffThresholdTokens({ kind: "off" }, { contextWindow: 128_000 }),
    ).toBeNull();
  });

  it("returns the token value verbatim for the token kind", () => {
    expect(
      mainSelfHandoffThresholdTokens(
        { kind: "context-tokens", value: 42_000 },
        { contextWindow: 128_000 },
      ),
    ).toBe(42_000);
  });

  it("converts percent against the FULL window, rounding up to the first firing count", () => {
    // 80% of 128_000 divides evenly: exactly 102_400 fires (>= semantics).
    expect(
      mainSelfHandoffThresholdTokens(
        { kind: "context-percent", value: 80 },
        { contextWindow: 128_000 },
      ),
    ).toBe(102_400);
    // 33% of 1_000_000.
    expect(
      mainSelfHandoffThresholdTokens(
        { kind: "context-percent", value: 33 },
        { contextWindow: 1_000_000 },
      ),
    ).toBe(330_000);
    // Non-dividing window: ceil(1000 * 1 / 100) = 10, the smallest count >= 1%.
    expect(
      mainSelfHandoffThresholdTokens(
        { kind: "context-percent", value: 1 },
        { contextWindow: 999 },
      ),
    ).toBe(10);
    // 100% is the whole window.
    expect(
      mainSelfHandoffThresholdTokens(
        { kind: "context-percent", value: 100 },
        { contextWindow: 64_000 },
      ),
    ).toBe(64_000);
    // The common 60% setting over a 1M window: 600_000 of the FULL
    // window — output reservations shrink the hard limit, never this
    // denominator.
    expect(
      mainSelfHandoffThresholdTokens(
        { kind: "context-percent", value: 60 },
        { contextWindow: 1_000_000 },
      ),
    ).toBe(600_000);
    // Odd window at 60%: ceil(999_999 * 60 / 100) = 600_000, the first
    // firing count.
    expect(
      mainSelfHandoffThresholdTokens(
        { kind: "context-percent", value: 60 },
        { contextWindow: 999_999 },
      ),
    ).toBe(600_000);
  });

  it("uses the 128k fallback window for percent when the model reports none", () => {
    expect(
      mainSelfHandoffThresholdTokens({ kind: "context-percent", value: 50 }, {}),
    ).toBe(64_000);
    expect(
      mainSelfHandoffThresholdTokens(
        { kind: "context-percent", value: 50 },
        { contextWindow: 0 },
      ),
    ).toBe(64_000);
  });
});

describe("mainHandoffCheckpointDetails", () => {
  it("reads a new identity-only record (generation + version, no body)", () => {
    expect(
      mainHandoffCheckpointDetails({
        strategy: "task_flow",
        mainHandoff: { version: 1, generation: 3 },
      }),
    ).toEqual({ version: 1, generation: 3 });
  });

  it("still reads a legacy record that carries text, and never returns the text", () => {
    const legacy = mainHandoffCheckpointDetails({
      mainHandoff: {
        version: 1,
        generation: 2,
        text: "[main-session handoff 2] LEGACY INJECTION TEXT",
      },
    });
    expect(legacy).toEqual({ version: 1, generation: 2 });
    expect("text" in (legacy ?? {})).toBe(false);
  });

  it("rejects malformed records instead of rounding them into a seed", () => {
    const malformed: unknown[] = [
      undefined,
      null,
      {},
      { mainHandoff: null },
      { mainHandoff: "nope" },
      { mainHandoff: [] },
      { mainHandoff: { version: 2, generation: 1 } },
      { mainHandoff: { version: 1, generation: "x" } },
      { mainHandoff: { version: 1, generation: 0 } },
      { mainHandoff: { version: 1, generation: -1 } },
      { mainHandoff: { version: 1, generation: 1.5 } },
      { mainHandoff: { version: 1, generation: Number.MAX_SAFE_INTEGER + 1 } },
      // A legacy-shaped record whose body is not usable text is malformed,
      // exactly as the old parser judged it.
      { mainHandoff: { version: 1, generation: 1, text: 42 } },
      { mainHandoff: { version: 1, generation: 1, text: "   " } },
    ];
    for (const details of malformed) {
      expect(mainHandoffCheckpointDetails(details)).toBeUndefined();
    }
  });

  const activity = {
    startedAt: 1_700_000_000_000,
    endedAt: 1_700_000_001_500,
    attempts: 2,
    maxAttempts: 3,
    thresholdTokens: 100_000,
    estimatedContextTokens: 120_000,
    latestMeasuredContextTokens: 110_000,
  };

  it("returns a valid durable handoffActivity alongside the identity", () => {
    expect(
      mainHandoffCheckpointDetails({
        mainHandoff: { version: 1, generation: 4, handoffActivity: activity },
      }),
    ).toEqual({ version: 1, generation: 4, handoffActivity: activity });
  });

  it("never invalidates identity for corrupt optional handoffActivity", () => {
    // A malformed core (or non-object) degrades to identity-only.
    for (const bad of [
      "nope",
      null,
      { ...activity, attempts: 0 },
      { ...activity, endedAt: activity.startedAt - 1 },
    ]) {
      expect(
        mainHandoffCheckpointDetails({
          mainHandoff: { version: 1, generation: 4, handoffActivity: bad },
        }),
      ).toEqual({ version: 1, generation: 4 });
    }
    // One corrupt optional field is dropped; the rest survives.
    expect(
      mainHandoffCheckpointDetails({
        mainHandoff: {
          version: 1,
          generation: 4,
          handoffActivity: { ...activity, thresholdTokens: "100k" },
        },
      }),
    ).toEqual({
      version: 1,
      generation: 4,
      handoffActivity: {
        startedAt: activity.startedAt,
        endedAt: activity.endedAt,
        attempts: 2,
        maxAttempts: 3,
        estimatedContextTokens: 120_000,
        latestMeasuredContextTokens: 110_000,
      },
    });
  });

  it("salvages valid optional fields from a partially corrupt handoffActivity", () => {
    expect(
      mainHandoffCheckpointDetails({
        mainHandoff: {
          version: 1,
          generation: 4,
          handoffActivity: { ...activity, thresholdTokens: Number.NaN },
        },
      }),
    ).toEqual({
      version: 1,
      generation: 4,
      handoffActivity: {
        startedAt: activity.startedAt,
        endedAt: activity.endedAt,
        attempts: 2,
        maxAttempts: 3,
        estimatedContextTokens: 120_000,
        latestMeasuredContextTokens: 110_000,
      },
    });
  });

  it("keeps a legacy text record identity-only even when activity is present", () => {
    const parsed = mainHandoffCheckpointDetails({
      mainHandoff: {
        version: 1,
        generation: 2,
        text: "[main-session handoff 2] LEGACY BODY MUST NOT SURFACE",
        handoffActivity: activity,
      },
    });
    expect(parsed).toEqual({ version: 1, generation: 2, handoffActivity: activity });
    expect(JSON.stringify(parsed)).not.toContain("LEGACY BODY MUST NOT SURFACE");
  });
});
