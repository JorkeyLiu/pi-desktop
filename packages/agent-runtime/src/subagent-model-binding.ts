import { accountModelStream, type UsageObserver } from "./request-usage.js";
import {
  buildProviderModel,
  copilotRequestHeaders,
  createProviderModels,
  providerRequestFetch,
  providerRequestKey,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import {
  openCodeEndpointFromProvider,
  withOpenCodeSessionHeaders,
} from "./opencode-session-headers.js";
import { withSessionAffinityOptions } from "./session-affinity.js";
import { mergeProviderHeaders, withProviderHeaders } from "./provider-headers.js";
import { clampOutputToContext } from "./output-cap.js";
import {
  agentThinkingLevel as agentThinkingLevelFor,
  omitThinkingModel as withOmittedThinking,
} from "./thinking-level.js";
import { captureProviderResponse, carriesRetryDelayHeaders, createProviderRetryStream } from "./provider-retry.js";
import type { AgentOptions } from "@earendil-works/pi-agent-core";
import type { AgentThinkingLevel } from "@pi-desktop/shared";
import type { ClassifiedAgentError } from "./agent-errors.js";
import type { ProviderFetchFailure } from "./provider-transport-recovery.js";

export type SubagentProviderRetryState = {
  headers?: Record<string, string>;
  status?: number;
  failure?: ProviderFetchFailure;
  claim: (error: ClassifiedAgentError, phase: "request" | "stream") => number | undefined;
};

/**
 * Layer a definition's explicit output cap onto a built provider model.
 * Shared by the delegate binding below and the root runtime, so a root
 * definition's `maxTokens` caps its requests exactly like a delegate's.
 * Absent a cap the built model (and the catalog limit it carries) stands.
 */
export function applyDefinitionMaxTokens<T extends { maxTokens: number }>(
  model: T,
  maxTokens: number | undefined,
): T {
  return maxTokens !== undefined ? { ...model, maxTokens } : model;
}

/** Transport and credentials for one exact provider/model; replace together on fallback. */
export function subagentModelBinding(opts: {
  provider: RuntimeProviderConfig;
  thinkingLevel: AgentThinkingLevel;
  sessionId: string;
  maxTokens?: number;
  onUsage?: UsageObserver;
}, retry: SubagentProviderRetryState) {
  // A definition may cap the delegate's own output (issue #171). The
  // catalog's published limit keeps applying otherwise, so this is an
  // override on the built model, never a substituted default. The adapters
  // derive max_tokens / max_completion_tokens / max_output_tokens from this
  // field, which is why the sibling `thinkingLevelMap` override below can
  // share the same object.
  const builtModel = buildProviderModel(opts.provider);
  // The built model already advertises image input for every binding
  // (provider-binding.ts), so a delegate's user-supplied pictures reach the
  // child endpoint exactly like the parent chat's. Only the definition's
  // explicit output cap is layered here.
  const model = applyDefinitionMaxTokens(builtModel, opts.maxTokens);
  const models = createProviderModels(opts.provider, model);
  const omitThinking = opts.thinkingLevel === "omit";
  const agentThinkingLevel = agentThinkingLevelFor(opts.thinkingLevel);
  // The Responses adapter's low-level stream still uses a model-level
  // `off` mapping as its fallback. Null it only for the omit path so the
  // provider receives no synthesized reasoning setting at all.
  const omitThinkingModel = omitThinking ? withOmittedThinking(model) : model;
  const requestKey = providerRequestKey(opts.provider);
  return {
    model,
    agentThinkingLevel,
    streamFn: (m, context, options) => {
      retry.headers = undefined;
      retry.status = undefined;
      retry.failure = undefined;
      const requestOptions = withProviderHeaders(
        withOpenCodeSessionHeaders(
          {
            ...options,
            // Same request-side output cap as the parent runtime: the
            // `omit` branch hits pi-ai's low-level `stream` which never
            // re-derives max_tokens (issue B).
            maxTokens: clampOutputToContext(m, context, options?.maxTokens),
            maxRetries: 0,
            sessionId: opts.sessionId,
            // The delegate shares the parent's session id for gateway
            // affinity, so it must not continue or replace the parent's
            // server-side message thread, which pi-ai keys by session id.
            disableContinuation: true,
            fetch: providerRequestFetch(
              m.api,
              captureProviderResponse(options?.fetch, (response, _bytes, failure) => {
                retry.failure = failure;
                retry.status = response?.status;
                retry.headers = carriesRetryDelayHeaders(
                  response?.status,
                )
                  ? response?.headers
                  : undefined;
              }),
              opts.provider.authKind,
            ),
          },
          {
            ...openCodeEndpointFromProvider(opts.provider, m),
            sessionId: opts.sessionId,
          },
        ),
        mergeProviderHeaders(
          copilotRequestHeaders(opts.provider, context),
          opts.provider.headers,
        ),
        m.api,
      );
      // The conversation key rides the same options object the retry stream
      // reuses, so every attempt of this delegate carries the parent session's
      // id rather than only the first.
      const sessionOptions = withSessionAffinityOptions(requestOptions, {
        provider: opts.provider,
        api: m.api,
        baseUrl: m.baseUrl,
        sessionId: opts.sessionId,
      });
      return createProviderRetryStream(
        m,
        context,
        sessionOptions,
        (retryOptions) => accountModelStream(m, () =>
          omitThinking
            ? models.stream(omitThinkingModel, context, retryOptions)
            : models.streamSimple(m, context, retryOptions), {
              providerId: opts.provider.id,
              nativeCost: opts.provider.modelConfig?.nativeCost,
              onUsage: opts.onUsage,
            }),
        {
          claim: (error, phase) => retry.claim(error, phase),
          headers: () => retry.headers,
          status: () => retry.status,
          failure: () => retry.failure,
        },
      );
    },
    getApiKey: async () => requestKey || undefined,
  } satisfies Pick<AgentOptions, "streamFn" | "getApiKey"> & {
    model: typeof model;
    agentThinkingLevel: typeof agentThinkingLevel;
  };
}
