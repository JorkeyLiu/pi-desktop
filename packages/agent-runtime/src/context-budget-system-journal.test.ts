import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  Model,
  SystemMessage,
} from "@earendil-works/pi-ai";
import { contextBudgetFor, contextBudgetForStreaming } from "./context-budget.js";
import { ESTIMATED_TEXT_CHARS_PER_TOKEN } from "./pi-runtime-estimates.js";
import {
  createSubagentHandoffState,
  decideSubagentHandoff,
} from "./subagent-handoff.js";
import {
  clampOutputToContext,
  estimateOutputCapInputTokens,
  type OutputCapEstimateModel,
  type OutputCapModel,
} from "./output-cap.js";
import { delegateRequestTokens } from "./subagent-context.js";
import {
  rebuildSystemTranscript,
  systemTranscriptCheckpoint,
} from "./system-transcript.js";
import {
  buildContextEntries,
  sessionEntryToContextMessages,
} from "./session-context.js";
import type { Entry } from "./pi-runtime-types.js";

/**
 * Regression: a session whose provider usage anchored at ~23,953 tokens was
 * estimated at ~197,768 and crossed a 180,000 auto-handoff threshold.
 *
 * The transcript journal retains every `sections.context` rewrite: 19 updates
 * of ~31-33k chars (alternating A/B, 9 each, then a final C). What a request
 * actually sends depends on the model compat flag the provider preparation
 * reads (`resolveTranscript(context, supportsMidConvoSystemMessages)`):
 *
 * - folded (compat absent/false): pi-ai replays every system row into one
 *   leading message, so only the latest section values are sent. Past the
 *   provider-usage anchor — selected on the original committed journal —
 *   the charge is the folded current system contribution minus the folded
 *   system already inside the anchored usage. The known baseline is not
 *   charged twice and dropped intermediate values are not charged at all.
 * - mid-conversation (compat true): every delta is sent in place, so every
 *   update is genuinely charged and a true crossing still triggers.
 * - no historical system at the anchor: the baseline inside the usage figure
 *   is unknowable. The budget must not manufacture one from the current
 *   prompt; it charges the effective new prompt exactly once, conservatively.
 *
 * The raw journal history is never rewritten by these tests. Most cases
 * feed the journal through `contextBudgetFor` — the owner-shared estimator
 * seam delegates use, and the estimator the main owner's `contextBudget`
 * wraps — with a model carrying the compat flag, and through the shared
 * trigger decision (`decideSubagentHandoff`). The REAL `runtime.ts`
 * `contextBudget` max()-legs boundary is covered in
 * `main-handoff-thresholds.test.ts`.
 * The 3.5 chars/token heuristic and the 180,000 threshold are the existing
 * ones.
 */

const tokensForChars = (chars: number): number =>
  Math.ceil(chars / ESTIMATED_TEXT_CHARS_PER_TOKEN);

const A_CHARS = 33_426;
const B_CHARS = 30_722;
const C_CHARS = 30_988;
/** 9 alternating A/B rewrites, then a final C: 19 updates in total. */
const UPDATE_SIZES: readonly number[] = [
  ...Array.from({ length: 9 }, (_, index) => (index % 2 === 0 ? A_CHARS : B_CHARS)),
  ...Array.from({ length: 9 }, (_, index) => (index % 2 === 0 ? B_CHARS : A_CHARS)),
  C_CHARS,
];
const UPDATE_CHARS = ["a", "b"] as const;

const BASELINE_USAGE_TOKENS = 23_953;
const THRESHOLD_TOKENS = 180_000;

function model(midConvo: boolean): Model<"anthropic-messages"> {
  return {
    id: "test-model",
    name: "test",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "http://localhost",
    reasoning: false,
    input: ["text"],
    contextWindow: 262_144,
    maxTokens: 32_768,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { supportsMidConvoSystemMessages: midConvo },
  };
}

const everyUpdateTokens = UPDATE_SIZES.reduce(
  (sum, chars) => sum + tokensForChars(chars),
  0,
);
const latestUpdateTokens = tokensForChars(C_CHARS);
/** Folded baseline system at the anchor: "base-runtime" + "\n\n" + 7,000 chars. */
const foldedBaselineTokens = tokensForChars(12 + 2 + 7_000);
/** Folded current system: baseline runtime section + latest context value C. */
const foldedCurrentTokens = tokensForChars(12 + 2 + C_CHARS);
const foldedDeltaTokens = foldedCurrentTokens - foldedBaselineTokens;

function baselineSystem(timestamp = 1_000): SystemMessage {
  return {
    role: "system",
    content: "",
    sections: { runtime: "base-runtime", context: "x".repeat(7_000) },
    timestamp,
  };
}

function contextDelta(
  timestamp: number,
  char: string,
  chars: number,
): SystemMessage {
  return {
    role: "system",
    content: "",
    sections: { context: char.repeat(chars) },
    timestamp,
  };
}

function usageAssistant(timestamp: number, totalTokens: number): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "done" }],
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    stopReason: "stop",
    timestamp,
    usage: {
      input: totalTokens - 10,
      output: 10,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
  };
}

/** Baseline system at the anchor, then the 19 post-anchor context rewrites. */
function journal(usageTokens = BASELINE_USAGE_TOKENS): AgentMessage[] {
  return [
    baselineSystem(),
    usageAssistant(2_000, usageTokens),
    ...UPDATE_SIZES.map((chars, index) =>
      contextDelta(3_000 + index * 100, UPDATE_CHARS[index % 2]!, chars),
    ),
  ];
}

function singleUpdateJournal(usageTokens = BASELINE_USAGE_TOKENS): AgentMessage[] {
  return [
    baselineSystem(),
    usageAssistant(2_000, usageTokens),
    contextDelta(3_000, "c", C_CHARS),
  ];
}

function budgetTokens(messages: readonly AgentMessage[], midConvo: boolean): number {
  return contextBudgetFor(model(midConvo), [...messages]).tokens;
}

function decide(contextTokens: number, threshold = THRESHOLD_TOKENS) {
  return decideSubagentHandoff({
    settings: { kind: "context-tokens", value: threshold },
    state: createSubagentHandoffState(0),
    snapshot: { contextTokens, segmentElapsedMs: 0, toolCalls: 0, turns: 0 },
  });
}

describe("system journal rewrites x provider preparation (usage anchor 23,953)", () => {
  it("folded: charges only the effective delta past the anchor and does not trigger at 180k", () => {
    const tokens = budgetTokens(journal(), false);
    // The anchored usage already contains the folded baseline system; only
    // the growth of the folded current system past that baseline is new.
    // The 18 dropped intermediate values must not be charged at all.
    expect(tokens).toBe(BASELINE_USAGE_TOKENS + foldedDeltaTokens);
    expect(tokens).toBeLessThan(THRESHOLD_TOKENS);
    expect(decide(tokens)).toEqual({ action: "wait", reason: "below-threshold" });
  });

  it("folded: 19 rewrites ending in C estimate exactly like the single rewrite ending in C", () => {
    // Invariant behind the regression: intermediate folded-away values are
    // not sent, so their count cannot move the estimate.
    expect(budgetTokens(journal(), false)).toBe(
      budgetTokens(singleUpdateJournal(), false),
    );
    expect(budgetTokens(singleUpdateJournal(), false)).toBe(
      BASELINE_USAGE_TOKENS + foldedDeltaTokens,
    );
  });

  it("folded: a single baseline update is not double-charged", () => {
    const tokens = budgetTokens(singleUpdateJournal(), false);
    // Not usage + full C: the baseline system inside the anchored usage is
    // already paid for; only its growth to the current folded prompt is new.
    expect(tokens).toBe(BASELINE_USAGE_TOKENS + foldedDeltaTokens);
    expect(tokens).not.toBe(BASELINE_USAGE_TOKENS + latestUpdateTokens);
  });

  it("folded: with no historical system at the anchor, the new prompt is charged exactly once", () => {
    // The usage anchor predates any system row, so the baseline inside the
    // usage figure is unknown. The estimate must not manufacture the current
    // prompt as that baseline (which would charge a zero delta); it charges
    // the effective new prompt exactly once, conservatively.
    const messages: AgentMessage[] = [
      usageAssistant(2_000, BASELINE_USAGE_TOKENS),
      contextDelta(3_000, "c", C_CHARS),
    ];

    expect(budgetTokens(messages, false)).toBe(
      BASELINE_USAGE_TOKENS + latestUpdateTokens,
    );
  });

  it("mid-conversation: every truly sent update is charged and the true 180k crossing triggers", () => {
    const tokens = budgetTokens(journal(), true);
    expect(tokens).toBe(BASELINE_USAGE_TOKENS + everyUpdateTokens);
    expect(tokens).toBeGreaterThanOrEqual(THRESHOLD_TOKENS);
    expect(decide(tokens)).toEqual({ action: "request" });
  });

  it("mid-conversation: a genuinely large anchor plus all updates still triggers", () => {
    const tokens = budgetTokens(journal(170_000), true);
    expect(tokens).toBe(170_000 + everyUpdateTokens);
    expect(decide(tokens)).toEqual({ action: "request" });
  });

  it("folded: the same genuinely large anchor does not trigger when only the folded delta is new", () => {
    const tokens = budgetTokens(journal(170_000), false);
    expect(tokens).toBe(170_000 + foldedDeltaTokens);
    expect(tokens).toBeLessThan(THRESHOLD_TOKENS);
    expect(decide(tokens)).toEqual({ action: "wait", reason: "below-threshold" });
  });
});

describe("output-cap estimator system leg (must not charge journal rows additively)", () => {
  it("charges the folded current system once, independent of rewrite count", () => {
    // The main owner's max() leg reads this estimator. Feeding it raw journal
    // rows must charge the current folded system state once (its existing
    // chars/4 baseline), not once per retained rewrite.
    const outputCapMessages = (messages: AgentMessage[]) =>
      messages as unknown as Parameters<typeof estimateOutputCapInputTokens>[0]["messages"];
    const many = estimateOutputCapInputTokens({ messages: outputCapMessages(journal()) });
    const single = estimateOutputCapInputTokens({ messages: outputCapMessages(singleUpdateJournal()) });
    expect(many).toBe(single);
    const oneCharge = Math.ceil((12 + 2 + C_CHARS) / 4);
    // Slack covers the small "done" assistant row and JSON framing; it is
    // orders of magnitude below the old additive per-row charge (~150k).
    expect(many).toBeGreaterThanOrEqual(oneCharge);
    expect(many).toBeLessThan(oneCharge + 500);
  });
});

/** Rows as the output-cap estimator's structural context carries them. */
function outputCapMessages(
  messages: readonly AgentMessage[],
): Parameters<typeof estimateOutputCapInputTokens>[0]["messages"] {
  return messages as unknown as Parameters<
    typeof estimateOutputCapInputTokens
  >[0]["messages"];
}

/** A full-model-shaped output-cap target: compat nested, none top-level. */
function fullModelTarget(midConvo: boolean): OutputCapEstimateModel & {
  compat: { supportsMidConvoSystemMessages: boolean };
} {
  return {
    api: "anthropic-messages",
    provider: "anthropic",
    id: "test-model",
    compat: { supportsMidConvoSystemMessages: midConvo },
  };
}

describe("no-usage journals charge exactly what the next request sends", () => {
  const userRow: AgentMessage = {
    role: "user",
    content: "continue please",
    timestamp: 4_000,
  };

  it("folded: the 19-rewrite journal estimates like its single-rewrite twin", () => {
    const joined = [
      baselineSystem(),
      ...UPDATE_SIZES.map((chars, index) =>
        contextDelta(3_000 + index * 100, UPDATE_CHARS[index % 2]!, chars),
      ),
      userRow,
    ];
    const single: AgentMessage[] = [
      baselineSystem(),
      contextDelta(3_000, "c", C_CHARS),
      userRow,
    ];
    expect(budgetTokens(joined, false)).toBe(budgetTokens(single, false));
    expect(budgetTokens(single, false)).toBe(
      foldedCurrentTokens + tokensForChars("continue please".length),
    );
  });

  it("mid-conversation: every retained rewrite is charged, journal-length included", () => {
    const joined: AgentMessage[] = [
      baselineSystem(),
      ...UPDATE_SIZES.map((chars, index) =>
        contextDelta(3_000 + index * 100, UPDATE_CHARS[index % 2]!, chars),
      ),
      userRow,
    ];
    const single: AgentMessage[] = [
      baselineSystem(),
      contextDelta(3_000, "c", C_CHARS),
      userRow,
    ];
    expect(budgetTokens(joined, true)).toBeGreaterThan(
      budgetTokens(single, true),
    );
    expect(budgetTokens(joined, true)).toBe(
      foldedBaselineTokens + everyUpdateTokens + tokensForChars(15),
    );
  });
});

describe("restored/rebuilt journals keep the same effective charge", () => {
  it("folded: a checkpoint-restored journal estimates exactly like the original journal", () => {
    const original = journal();
    const checkpoint = systemTranscriptCheckpoint(original)!;
    // A compaction boundary restores the folded state as one row at the
    // checkpoint's covering timestamp (its last contributing update).
    const restored: AgentMessage[] = [
      checkpoint,
      usageAssistant(4_900, BASELINE_USAGE_TOKENS),
      contextDelta(5_000, "c", C_CHARS),
    ];
    // The restored lineage declares the current C state at the boundary,
    // so the prefix folded system already equals the current folded
    // system and the post-anchor rewrite to C is a no-op delta: the
    // estimate stays exactly at the anchored usage, charged once.
    expect(budgetTokens(restored, false)).toBe(BASELINE_USAGE_TOKENS);
  });

  it("folded: rebuildSystemTranscript over the journal preserves the anchored estimate", () => {
    const original = journal();
    const rebuilt = rebuildSystemTranscript(original, [
      original[0]!,
      original[1]!,
    ]);
    expect(rebuilt).toHaveLength(original.length);
    expect(rebuilt).toEqual(original);
    expect(budgetTokens(rebuilt, false)).toBe(budgetTokens(original, false));
    expect(budgetTokens(rebuilt, false)).toBe(
      BASELINE_USAGE_TOKENS + foldedDeltaTokens,
    );
  });

  it("folded: rebuild with no historical system at the anchor charges the current prompt once", () => {
    // Recovery shape: the usage row survives, no pre-anchor system row does,
    // and the current system state is re-declared after it. The baseline
    // inside the usage figure stays unknown, so the whole effective prompt
    // is charged exactly once — never manufactured-away as its own baseline.
    const recovered: AgentMessage[] = [
      usageAssistant(2_000, BASELINE_USAGE_TOKENS),
      baselineSystem(3_000),
      contextDelta(4_000, "c", C_CHARS),
    ];
    expect(budgetTokens(recovered, false)).toBe(
      BASELINE_USAGE_TOKENS + foldedCurrentTokens,
    );
  });
});

describe("streaming anchored estimates never anchor on the live row", () => {
  it("folded: live assistant output is trailing charge on top of the anchored folded estimate", () => {
    const committed = journal();
    const live: AssistantMessage = {
      role: "assistant",
      content: [{ type: "text", text: "streaming words here" }],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test-model",
      stopReason: "pending",
      timestamp: 9_000,
      usage: {
        input: 999_999,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 999_999,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const liveTokens = tokensForChars("streaming words here".length);
    const streaming = contextBudgetForStreaming(
      model(false),
      committed,
      live,
    ).tokens;
    // The pending row's pre-body-reported usage must not become the anchor:
    // the estimate stays the committed folded figure plus the streamed text.
    expect(streaming).toBe(BASELINE_USAGE_TOKENS + foldedDeltaTokens + liveTokens);
    expect(streaming).toBeLessThan(900_000);
  });
});

describe("exact threshold crossing and conservative shrink handling", () => {
  const exactUsage = THRESHOLD_TOKENS - foldedDeltaTokens;

  it("folded: usage + delta exactly at the threshold fires; one token below waits", () => {
    const at = budgetTokens(journal(exactUsage), false);
    expect(at).toBe(THRESHOLD_TOKENS);
    expect(decide(at)).toEqual({ action: "request" });
    const below = budgetTokens(journal(exactUsage - 1), false);
    expect(below).toBe(THRESHOLD_TOKENS - 1);
    expect(decide(below)).toEqual({ action: "wait", reason: "below-threshold" });
  });

  it("folded: a shrinking current system earns no credit against the anchored usage", () => {
    // Conservatism choice, pinned: a shrink past the anchor is charged
    // max(0, delta) = 0, so the estimate stays at the anchored usage rather
    // than crediting tokens the anchor never provably over-reported. This
    // is acceptable ONLY because the anchor is a true provider measurement
    // of the prefix request: crediting an unmeasured shrink would understate
    // occupancy, while keeping the measurement can only overstate it until
    // the next real usage anchor corrects downward. No threshold or
    // algorithm expansion rides on this choice.
    const shrinkDelta: SystemMessage = {
      role: "system",
      content: "",
      sections: { context: "tiny" },
      timestamp: 3_000,
    };
    const messages: AgentMessage[] = [
      baselineSystem(),
      usageAssistant(2_000, BASELINE_USAGE_TOKENS),
      shrinkDelta,
    ];
    expect(budgetTokens(messages, false)).toBe(BASELINE_USAGE_TOKENS);
  });
});

describe("output-cap estimator across every full-consumer target shape", () => {
  it("mid-conversation: a full model with nested compat charges every delta as sent", () => {
    const many = estimateOutputCapInputTokens(
      { messages: outputCapMessages(journal()) },
      fullModelTarget(true),
    );
    const single = estimateOutputCapInputTokens(
      { messages: outputCapMessages(singleUpdateJournal()) },
      fullModelTarget(true),
    );
    // True mid-conversation semantics: retained history really is sent, so
    // the 19-rewrite journal costs strictly more than its single twin.
    expect(many).toBeGreaterThan(single);
    const everyRowCharge = UPDATE_SIZES.reduce(
      (sum, chars) => sum + Math.ceil(chars / 4),
      0,
    );
    expect(many).toBeGreaterThanOrEqual(everyRowCharge);
    // Slack covers the baseline row's own sections and the small anchor row.
    expect(many).toBeLessThan(everyRowCharge + 3_000);
  });

  it("folded: a full model with nested compat absent charges the current system once", () => {
    const many = estimateOutputCapInputTokens(
      { messages: outputCapMessages(journal()) },
      fullModelTarget(false),
    );
    const single = estimateOutputCapInputTokens(
      { messages: outputCapMessages(singleUpdateJournal()) },
      fullModelTarget(false),
    );
    expect(many).toBe(single);
  });

  it("clamp: the nested-compat full model clamps output against the folded-once input", () => {
    const clampModel: OutputCapModel & {
      compat: { supportsMidConvoSystemMessages: false };
    } = {
      api: "anthropic-messages",
      provider: "anthropic",
      id: "test-model",
      contextWindow: 262_144,
      maxTokens: 32_768,
      compat: { supportsMidConvoSystemMessages: false },
    };
    const clampedMany = clampOutputToContext(
      clampModel,
      { messages: outputCapMessages(journal()) },
      32_768,
    );
    const clampedSingle = clampOutputToContext(
      clampModel,
      { messages: outputCapMessages(singleUpdateJournal()) },
      32_768,
    );
    expect(clampedMany).toBe(clampedSingle);
    // Folded-once input (~8k) leaves room for the full requested budget;
    // the old additive charge (~150k) would have clamped it far below.
    expect(clampedMany).toBe(32_768);
  });

  it("clamp: the nested-compat mid-conversation model clamps against every sent delta", () => {
    const clampModel: OutputCapModel & {
      compat: { supportsMidConvoSystemMessages: true };
    } = {
      api: "anthropic-messages",
      provider: "anthropic",
      id: "test-model",
      contextWindow: 180_000,
      maxTokens: 32_768,
      compat: { supportsMidConvoSystemMessages: true },
    };
    const clamped = clampOutputToContext(
      clampModel,
      { messages: outputCapMessages(journal()) },
      32_768,
    );
    // Every delta is really sent mid-conversation (~154k at chars/4), so
    // against a 180k window the clamp must bite below the requested 32,768.
    expect(clamped).toBeLessThan(32_768);
    expect(clamped).toBeGreaterThanOrEqual(1);
  });
});

describe("delegate consumer through delegateRequestTokens", () => {
  it("anchored folded journal: returns the anchored folded estimate and waits", () => {
    const tokens = delegateRequestTokens({
      messages: journal(),
      model: model(false),
    });
    expect(tokens).toBe(BASELINE_USAGE_TOKENS + foldedDeltaTokens);
    expect(decide(tokens)).toEqual({ action: "wait", reason: "below-threshold" });
  });

  it("unanchored folded journal: charges the folded current prompt once", () => {
    const messages: AgentMessage[] = [
      baselineSystem(),
      ...UPDATE_SIZES.map((chars, index) =>
        contextDelta(3_000 + index * 100, UPDATE_CHARS[index % 2]!, chars),
      ),
    ];
    const tokens = delegateRequestTokens({ messages, model: model(false) });
    const single = delegateRequestTokens({
      messages: [baselineSystem(), contextDelta(3_000, "c", C_CHARS)],
      model: model(false),
    });
    // The unanchored delegate leg prices the replayed folded prompt once
    // at output-cap's chars/4 baseline (~7.8k), never once per rewrite.
    expect(tokens).toBe(single);
    expect(tokens).toBeGreaterThan(7_000);
    expect(tokens).toBeLessThan(9_000);
  });
});

describe("cross-protocol model switch: anchor identity vs current model", () => {
  /** Anchor assistant stamped with a DIFFERENT (api, provider, model) triple. */
  function foreignUsageAssistant(
    timestamp: number,
    totalTokens: number,
  ): AssistantMessage {
    return {
      ...usageAssistant(timestamp, totalTokens),
      api: "openai-responses",
      provider: "other-provider",
      model: "other-model",
    };
  }

  /**
   * Journal whose 19 rewrites sit INSIDE the prefix (all timestamped before
   * the anchor, as the timestamp-prefix anchor rule requires).
   */
  function prefixJournal(usageTokens: number, foreign = true): AgentMessage[] {
    return [
      baselineSystem(),
      ...UPDATE_SIZES.map((chars, index) =>
        contextDelta(1_100 + index * 50, UPDATE_CHARS[index % 2]!, chars),
      ),
      foreign
        ? foreignUsageAssistant(2_500, usageTokens)
        : usageAssistant(2_500, usageTokens),
    ];
  }

  it("current mid + foreign folded-era anchor: floor charges the prefix as the current protocol sends it", () => {
    // The anchor's usage (23,953) measured the prefix under the OLD model's
    // protocol, where the 19 rewrites folded away. The next request goes to
    // the CURRENT mid-conversation model, which really sends every prefix
    // delta (~173,815 + baseline). Anchoring blindly on 23,953 would
    // undercount by ~150k and miss the true 180k crossing; the floor must
    // raise the estimate to at least the current-protocol prefix cost.
    const postAnchorUser: AgentMessage = {
      role: "user",
      content: "x".repeat(20_000),
      timestamp: 3_000,
    };
    const tokens = budgetTokens(
      [...prefixJournal(BASELINE_USAGE_TOKENS), postAnchorUser],
      true,
    );
    const prefixMidCost = foldedBaselineTokens + everyUpdateTokens;
    expect(tokens).toBeGreaterThanOrEqual(prefixMidCost);
    expect(tokens).toBeGreaterThanOrEqual(THRESHOLD_TOKENS);
    expect(tokens).toBeLessThan(prefixMidCost + 8_000);
    expect(decide(tokens)).toEqual({ action: "request" });
  });

  it("current folded + foreign mid-era anchor: usage is kept whole, never discarded or credited down", () => {
    // Reverse direction: the anchor measured every prefix delta under the
    // old mid protocol (usage already includes them). The current folded
    // model sends the prefix once, so true occupancy is lower — but the
    // exact reverse correction needs the OLD model's capability, which the
    // id triple alone does not prove (never guess folded/mid from an api
    // string). The estimate therefore keeps the full usage (conservative
    // overcount, quantified: at most the dropped-intermediate deltas,
    // ~164k here) until the next anchor under the current model resets it.
    // Safety property pinned: never below the measured usage.
    const midEraUsage = BASELINE_USAGE_TOKENS + everyUpdateTokens;
    const tokens = budgetTokens(prefixJournal(midEraUsage), false);
    expect(tokens).toBeGreaterThanOrEqual(midEraUsage);
    expect(tokens).toBeLessThan(midEraUsage + foldedDeltaTokens + 5_000);
  });

  it("same identity triple: anchoring is preserved exactly (no floor distortion)", () => {
    // usageAssistant is stamped openai-completions/local/local-model, which
    // is NOT model(false)'s triple (anthropic-messages/anthropic/test-model)
    // — so use a same-triple assistant to pin the compatible path: the
    // folded delta over the ORIGINAL journal stays usage + folded delta.
    const sameTriple: AssistantMessage = {
      ...usageAssistant(2_000, BASELINE_USAGE_TOKENS),
      api: "anthropic-messages",
      provider: "anthropic",
      model: "test-model",
    };
    const messages: AgentMessage[] = [
      baselineSystem(),
      sameTriple,
      ...UPDATE_SIZES.map((chars, index) =>
        contextDelta(3_000 + index * 100, UPDATE_CHARS[index % 2]!, chars),
      ),
    ];
    expect(budgetTokens(messages, false)).toBe(
      BASELINE_USAGE_TOKENS + foldedDeltaTokens,
    );
    expect(budgetTokens(messages, true)).toBe(
      BASELINE_USAGE_TOKENS + everyUpdateTokens,
    );
  });

  it("no-anchor switch journals price the whole journal under the current protocol only", () => {
    // No usage anywhere: there is no anchor to preserve, so a model switch
    // changes nothing but the current preparation — already pinned by the
    // no-usage folded/mid cases; restated here with a foreign-triple
    // usage-less assistant row present (it is ordinary trailing content).
    const foreignNoUsage: AssistantMessage = {
      ...foreignUsageAssistant(1_500, 0),
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const messages: AgentMessage[] = [
      baselineSystem(),
      foreignNoUsage,
      contextDelta(3_000, "c", C_CHARS),
    ];
    const folded = budgetTokens(messages, false);
    const mid = budgetTokens(messages, true);
    expect(folded).toBeLessThan(mid);
    expect(folded).toBeLessThan(foldedCurrentTokens + 5_000);
  });
});

describe("window-facts models preserve a carried compat (context-budget gate)", () => {
  const windowFactsMid = {
    contextWindow: 262_144,
    maxTokens: 32_768,
    compat: { supportsMidConvoSystemMessages: true },
  };
  const windowFactsFolded = {
    contextWindow: 262_144,
    maxTokens: 32_768,
  };

  it("a compat-carrying partial model charges mid-conversation like the full model", () => {
    expect(contextBudgetFor(windowFactsMid, journal()).tokens).toBe(
      BASELINE_USAGE_TOKENS + everyUpdateTokens,
    );
  });

  it("a compat-less partial model keeps the folded preparation", () => {
    expect(contextBudgetFor(windowFactsFolded, journal()).tokens).toBe(
      BASELINE_USAGE_TOKENS + foldedDeltaTokens,
    );
  });
});

describe("real replay path: compaction restore keeps journal order and baseline", () => {
  it("buildContextEntries + sessionEntryToContextMessages replay the journal without crossing the baseline", () => {
    const checkpoint = systemTranscriptCheckpoint(journal())!;
    const entry = (id: string, message: AgentMessage, seq: number): Entry => ({
      id,
      parentId: seq === 0 ? null : `e${seq - 1}`,
      seq,
      timestamp: message.timestamp,
      type: "message",
      message,
    });
    const entries: Entry[] = [
      {
        id: "c1",
        parentId: null,
        seq: 0,
        timestamp: 4_900,
        type: "compaction",
        summary: "earlier summary",
        retainedTail: [usageAssistant(2_000, 111)],
        tokensBefore: 111,
        details: {
          systemMessageJson: JSON.stringify(checkpoint),
        },
      },
      entry("e1", usageAssistant(4_900, BASELINE_USAGE_TOKENS), 1),
      entry("e2", contextDelta(5_000, "c", C_CHARS), 2),
    ];
    const replayed = buildContextEntries(entries).flatMap(
      sessionEntryToContextMessages,
    );
    expect(replayed[0]).toMatchObject({ role: "system" });
    // The retained tail's stale 111-token usage must not leak into the
    // replay as an anchor (task-flow restore strips projection usage), and
    // the post-boundary anchor at 23,953 with a no-op C rewrite prices
    // exactly at the anchor — the baseline is neither crossed nor credited.
    expect(budgetTokens(replayed, false)).toBe(BASELINE_USAGE_TOKENS);
  });
});
