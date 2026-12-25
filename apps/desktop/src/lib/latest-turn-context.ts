import type {
  ContextCompactionMark,
  MessageUsage,
  ModelInfo,
  ProviderPublic,
  UiMessage,
} from "@pi-desktop/shared";
import {
  currentContextEstimate,
  type ContextRebuildEstimate,
} from "./context-rebuild";
import {
  DEFAULT_CONTEXT_WINDOW,
  resolveContextWindow,
} from "./context-usage";
import type { SessionModelRef } from "./session-model";
import { getSessionMessageSnapshot } from "./session-transcript-updates";
import { getTranscriptProjection } from "./transcript-projection";
import { getAssistantTurnSummary } from "./transcript-summary";

export type LatestTurnContextInspector = {
  /** The last provider measurement, or a stable empty object for an estimate. */
  usage: MessageUsage;
  turnUsage: MessageUsage;
  contextWindow: number;
  tools: UiMessage[];
  /** The checkpoint estimate governing the current request, when installed. */
  estimate?: ContextRebuildEstimate;
};

const EMPTY_USAGE: MessageUsage = {
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
};

const inspectors = new WeakMap<object, LatestTurnContextInspector>();

function sameUsage(previous: MessageUsage, next: MessageUsage): boolean {
  return previous === next || (
    Object.keys(previous).length === Object.keys(next).length &&
    Object.keys(next).every((key) => previous[key as keyof MessageUsage] === next[key as keyof MessageUsage])
  );
}

function sameEstimate(
  previous: ContextRebuildEstimate | undefined,
  next: ContextRebuildEstimate | undefined,
): boolean {
  if (previous === next) return true;
  if (!previous || !next) return false;
  return (
    previous.markId === next.markId &&
    previous.generation === next.generation &&
    previous.boundaryMessageId === next.boundaryMessageId &&
    previous.version === next.version &&
    previous.measurement === next.measurement &&
    previous.beforeTokens === next.beforeTokens &&
    previous.afterTokens === next.afterTokens &&
    previous.savingsPercent === next.savingsPercent
  );
}
/**
 * The window the inspector's leading figure is measured against.
 *
 * A checkpoint estimate describes the request the session is about to send,
 * so the denominator must be the window of the model that request will use —
 * the current session binding — not the model of the last measured turn, which
 * the user may have switched away from. Once the provider reports a newer
 * measurement, that measurement's own model supplies the denominator again.
 * A session with no known binding falls back to the measured turn, and only
 * then to the default window.
 */
function inspectorContextWindow(
  usageMessage: UiMessage | undefined,
  estimate: ContextRebuildEstimate | undefined,
  sessionModel: SessionModelRef | undefined,
  providerModels: Record<string, ModelInfo[]>,
  providers: ProviderPublic[],
): number {
  const binding =
    sessionModel?.providerId || sessionModel?.modelId ? sessionModel : undefined;
  if (estimate && binding) {
    return resolveContextWindow(
      binding.providerId,
      binding.modelId,
      providerModels,
      providers,
    );
  }
  if (usageMessage) {
    return resolveContextWindow(
      usageMessage.providerId,
      usageMessage.modelId,
      providerModels,
      providers,
    );
  }
  return binding
    ? resolveContextWindow(binding.providerId, binding.modelId, providerModels, providers)
    : DEFAULT_CONTEXT_WINDOW;
}

/**
 * The composer mirrors the newest parent turn with usage, not a later live turn
 * without totals. A rebuilt checkpoint can also supply the current request's
 * own estimate before the provider has measured it, so the inspector exists
 * even with no usage-bearing message yet. It shares the transcript projection
 * instead of rebuilding it.
 *
 * `sessionModel` is the session's current binding: the model its next request
 * will use. It supplies the denominator of a leading estimate, so switching
 * model and then rebuilding reads against the model that is actually in force.
 */
export function latestTurnContextInspector(
  messages: UiMessage[],
  providerModels: Record<string, ModelInfo[]>,
  providers: ProviderPublic[],
  compactions?: readonly ContextCompactionMark[],
  sessionModel?: SessionModelRef,
): LatestTurnContextInspector | undefined {
  const estimate = currentContextEstimate(messages, compactions);
  let latestUsageMessage: UiMessage | undefined;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (!message.parentToolCallId && message.usage) {
      latestUsageMessage = message;
      break;
    }
  }
  const latestUsage = latestUsageMessage?.usage;
  if (!latestUsage && !estimate) return undefined;

  const { entries } = getTranscriptProjection(messages, compactions);
  let latestTurn: ReturnType<typeof getAssistantTurnSummary> | undefined;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries.at(index);
    if (!entry || entry.kind !== "assistant-turn") continue;
    const summary = getAssistantTurnSummary(entry);
    latestTurn ??= summary;
    if (summary.usage) {
      latestTurn = summary;
      break;
    }
  }
  const result: LatestTurnContextInspector = {
    usage: latestUsage ?? EMPTY_USAGE,
    turnUsage: latestTurn?.usage ?? latestUsage ?? EMPTY_USAGE,
    contextWindow: inspectorContextWindow(
      latestUsageMessage,
      estimate,
      sessionModel,
      providerModels,
      providers,
    ),
    tools: latestTurn?.tools ?? [],
    estimate,
  };
  const owner = getSessionMessageSnapshot(messages).owner;
  const previous = inspectors.get(owner);
  if (previous && previous.usage === result.usage &&
    sameUsage(previous.turnUsage, result.turnUsage) &&
    previous.contextWindow === result.contextWindow &&
    previous.tools.length === result.tools.length &&
    previous.tools.every((tool, index) => tool === result.tools[index]) &&
    sameEstimate(previous.estimate, result.estimate)
  ) return previous;
  inspectors.set(owner, result);
  return result;
}
