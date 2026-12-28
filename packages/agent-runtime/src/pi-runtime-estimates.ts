import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  calculateContextTokens,
  estimateMessageTokens as estimateProviderMessageTokens,
  getLastAssistantUsageInfo,
} from "@earendil-works/pi-ai/utils/estimate";
import { LocalRequestError } from "@earendil-works/pi-ai/utils/local-request-error";
import { validateHostedSearchMessages } from "@earendil-works/pi-ai/utils/hosted-search";
import {
  getCurrentSystemMessage,
  type Api,
  type Message,
  type Model,
} from "@earendil-works/pi-ai";

/** Keep character caps aligned with pi-ai 1.1.0's text-token estimator. */
export const ESTIMATED_TEXT_CHARS_PER_TOKEN = 3.5;

/** Per-image character charge pi-ai's estimator applies to an image block. */
export const ESTIMATED_IMAGE_CHARS = 4_800;

export type ContextUsageEstimate = {
  tokens: number;
  usageTokens: number;
  trailingTokens: number;
  lastUsageIndex: number | null;
};

function textAndImageChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (Reflect.get(block, "type") === "text") {
      const text = Reflect.get(block, "text");
      if (typeof text === "string") chars += text.length;
    } else if (Reflect.get(block, "type") === "image") {
      chars += ESTIMATED_IMAGE_CHARS;
    }
  }
  return chars;
}

/** Provider messages use pi-ai's estimator; desktop-only rows keep their legacy heuristic. */
export function estimateTokens(
  message: AgentMessage,
  model?: Model<Api>,
): number {
  switch (message.role) {
    case "system":
    case "user":
    case "assistant":
    case "toolResult":
      return estimateProviderMessageTokens(message as unknown as Message, model);
    case "custom":
      return Math.ceil(textAndImageChars((message as { content?: unknown }).content) / 4);
    case "bashExecution": {
      const value = message as { command: string; output: string };
      return Math.ceil((value.command.length + value.output.length) / 4);
    }
    case "branchSummary":
    case "compactionSummary": {
      const summary = (message as { summary?: unknown }).summary;
      return typeof summary === "string" ? Math.ceil(summary.length / 4) : 0;
    }
    default:
      throw new LocalRequestError("context-validation");
  }
}


/**
 * Whether the target model accepts system messages mid-conversation. Only a
 * model carrying compat can prove it; a window-only model without compat
 * stays on the folded path — the preparation most providers use and the one
 * where retained journal rows must not be charged additively. The read is
 * structural (full `Model` or a compat-carrying partial), resolved here in
 * one place so no caller gate can silently drop a carried compat.
 */
export type MidConvoCompatCarrier = {
  compat?: { supportsMidConvoSystemMessages?: boolean } & Record<string, unknown>;
};

function supportsMidConvoSystem(
  model?: Model<Api> | MidConvoCompatCarrier,
): boolean {
  if (!model?.compat || !("supportsMidConvoSystemMessages" in model.compat)) return false;
  return Reflect.get(model.compat, "supportsMidConvoSystemMessages") === true;
}

/**
 * Whether an assistant row was produced by the target model itself, by its
 * (api, provider, model) identity triple. Identity equality is the ONLY
 * switch fact the journal proves: it establishes that the anchor's usage
 * was measured under the same model — and therefore the same preparation —
 * as the next request. A different triple proves the previous compat is
 * UNKNOWN (never guess folded/mid from an api string); that case is handled
 * by the conservative floor in `estimateContextTokens`, not by inventing
 * the old model's semantics.
 */
function isSameModelIdentity(
  message: AgentMessage,
  model?: Model<Api>,
): boolean {
  if (!model || message.role !== "assistant") return false;
  const row = message as unknown as {
    api?: unknown;
    provider?: unknown;
    model?: unknown;
  };
  return (
    row.api === model.api &&
    row.provider === model.provider &&
    row.model === model.id
  );
}

/**
 * What the prefix (rows up to and including the anchor) costs as the CURRENT
 * model will send it: every non-system row priced, plus the system journal
 * under the current protocol (folded once, or every delta mid-conversation).
 * This is a serialized lower bound computed from the retained journal — the
 * floor a foreign anchor's usage is raised to, never a replacement for it.
 */
function prefixCostUnderCurrentProtocol(
  prefix: readonly AgentMessage[],
  model?: Model<Api> | MidConvoCompatCarrier,
): number {
  let tokens = 0;
  if (supportsMidConvoSystem(model)) {
    for (const message of prefix) tokens += estimateTokens(message, model as Model<Api>);
    return tokens;
  }
  tokens += foldedSystemTokens(prefix);
  for (const message of prefix) {
    if (message.role === "system") continue;
    tokens += estimateTokens(message, model as Model<Api>);
  }
  return tokens;
}

/**
 * Tokens one folded leading system message carries: pi-ai's own estimator
 * over the replayed current system message (content map, patched sections,
 * resolved tool declarations), exactly what a folded request sends.
 */
function foldedSystemTokens(messages: readonly unknown[]): number {
  const folded = getCurrentSystemMessage(messages as Parameters<typeof getCurrentSystemMessage>[0]);
  if (!folded) return 0;
  return estimateProviderMessageTokens(folded as unknown as Message);
}

/** Preserve the provider-usage anchor, estimating only messages after it. */
export function estimateContextTokens(
  messages: AgentMessage[],
  model?: Model<Api>,
): ContextUsageEstimate {
  const providerMessages: Message[] = [];
  const providerMessageIndices: number[] = [];
  messages.forEach((message, index) => {
    if (
      message.role !== "system" &&
      message.role !== "user" &&
      message.role !== "assistant" &&
      message.role !== "toolResult"
    ) return;
    providerMessages.push(message as Message);
    providerMessageIndices.push(index);
  });
  validateHostedSearchMessages(providerMessages);
  const usageInfo = getLastAssistantUsageInfo(providerMessages);
  if (!usageInfo) {
    // No anchor: charge what the next request actually sends. Folded, that
    // is the non-system rows plus the one replayed leading system message;
    // mid-conversation, every row as before.
    if (supportsMidConvoSystem(model)) {
      const tokens = messages.reduce((sum, message) => sum + estimateTokens(message, model), 0);
      return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
    }
    let tokens = foldedSystemTokens(messages);
    for (const message of messages) {
      if (message.role === "system") continue;
      tokens += estimateTokens(message, model);
    }
    return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
  }
  const lastUsageIndex = providerMessageIndices[usageInfo.index]!;
  const usageTokens = calculateContextTokens(usageInfo.usage);
  let trailingTokens = 0;
  for (let index = lastUsageIndex + 1; index < messages.length; index++) {
    const message = messages[index]!;
    // Folded: post-anchor system rows are not sent individually. Their
    // effect is the folded current system minus the folded system already
    // inside the anchored usage, charged once below. When no system row
    // existed at the anchor, that baseline is unknown and the whole
    // current folded prompt is charged once instead of manufacturing it.
    if (!supportsMidConvoSystem(model) && message.role === "system") continue;
    trailingTokens += estimateTokens(message, model);
  }
  if (!supportsMidConvoSystem(model)) {
    const prefix = messages.slice(0, lastUsageIndex + 1);
    const currentSystem = foldedSystemTokens(messages);
    const baselineSystem = prefix.some((message) => message.role === "system")
      ? foldedSystemTokens(prefix)
      : 0;
    trailingTokens += Math.max(0, currentSystem - baselineSystem);
  }
  let tokens = usageTokens + trailingTokens;
  // Cross-model switch: when the anchor row's identity triple differs from
  // the current model, its usage measured the prefix under an UNKNOWN
  // preparation (the triple does not prove the old compat). The usage is
  // never discarded, but it is floored at what the prefix costs as the
  // CURRENT model will send it: a folded-era anchor under a now-mid model
  // would otherwise undercount every prefix delta the next request really
  // sends. The reverse (mid-era anchor, folded now) keeps the full usage —
  // conservative by at most the dropped-intermediate deltas — until the
  // next anchor under the current model resets it. Same-triple anchors
  // keep today's exact arithmetic untouched.
  const anchorMessage = messages[lastUsageIndex];
  if (model && anchorMessage && !isSameModelIdentity(anchorMessage, model)) {
    const prefix = messages.slice(0, lastUsageIndex + 1);
    const floor = prefixCostUnderCurrentProtocol(prefix, model) + trailingTokens;
    tokens = Math.max(tokens, floor);
  }
  return {
    tokens,
    usageTokens,
    trailingTokens,
    lastUsageIndex,
  };
}

/**
 * Estimate for the committed transcript plus the assistant row pi is still
 * streaming.
 *
 * The in-flight row must not be read as a usage anchor. A provider reports
 * usage before the body arrives — Anthropic sets input tokens at
 * `message_start` — and pi leaves `stopReason: "pending"` on that row until the
 * message stops, which `getLastAssistantUsageInfo` accepts. Anchoring on it
 * would freeze the estimate at the tokens reported before the body started
 * arriving and never charge the streamed content, so the anchor stays the last
 * committed one and the live row is charged as trailing content.
 *
 * Committed usage is untouched: once the row commits, its settled usage is the
 * anchor exactly as before.
 */
export function estimateLiveContextTokens(
  committed: AgentMessage[],
  live: AgentMessage | undefined,
  model?: Model<Api>,
): ContextUsageEstimate {
  const estimate = estimateContextTokens(committed, model);
  if (!live) return estimate;
  const liveTokens = estimateTokens(live, model);
  return {
    tokens: estimate.tokens + liveTokens,
    usageTokens: estimate.usageTokens,
    trailingTokens: estimate.trailingTokens + liveTokens,
    lastUsageIndex: estimate.lastUsageIndex,
  };
}
