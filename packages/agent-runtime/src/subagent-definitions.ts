/**
 * Where unified agent definitions come from, and how a definition's model
 * pin turns into a usable provider binding (ADR 0354).
 *
 * Catalog discovery/scanning (builtin + global + project documents
 * shadowed by `id`, plus the organization) is owned by host-core and
 * handed to the runtime as a frozen snapshot; this module only keeps
 * model-pin to provider-binding resolution. (The former in-runtime
 * `loadAgentCatalog` loader was removed: it had no production callers and
 * its merge/fallback semantics diverged from the host-core path.)
 */

import {
  OAUTH_AUTH_KIND,
  agentModelKey,
  type AgentDefinition,
} from "@pi-desktop/shared";
import {
  capabilitiesFromModelConfig,
  genericModelConfig,
} from "./model-capabilities.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import type { ModelConfig, ThinkingCapabilitySet } from "./thinking-level.js";

/**
 * What a signed-in vendor account says about one of its models. Resolved by
 * Electron main against the authenticated account collection. The account
 * collection supplies availability and wire identity; model configuration is
 * always supplied by the models.dev snapshot or the generic unknown-model
 * shape.
 */
export type VendorModelBinding = ThinkingCapabilitySet & {
  apiStyle: string;
  baseUrl: string;
  modelConfig: ModelConfig;
};



/** The stored-provider fields a pin can be resolved against. */
export type SubagentProviderSource = {
  id: string;
  enabled?: boolean;
  headers?: Record<string, string>;
  name: string;
  vendorKey?: string;
  baseUrl?: string;
  defaultModelId?: string;
  authKind?: string;
  apiStyle?: string;
};

/** Loose spelling used when matching a pin against a provider name. */
function providerAlias(value: string): string {
  return value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * Match a pin's `providerId` against configured providers.
 *
 * Stored provider ids are UUIDs, so a hand-written definition almost never
 * names one. The vendor key (`anthropic`) and the display name are what a
 * person actually writes, and both are accepted. Vendor or name aliases that
 * match more than one row are not guessed.
 */
export function findSubagentProviderSource<T extends SubagentProviderSource>(
  providerId: string,
  providers: readonly T[],
): T | undefined {
  const alias = providerAlias(providerId);
  const exact = providers.find((provider) => provider.id === providerId);
  if (exact) return exact;
  const vendorMatches = providers.filter(
    (provider) => providerAlias(provider.vendorKey ?? "") === alias,
  );
  if (vendorMatches.length === 1) return vendorMatches[0];
  const nameMatches = providers.filter(
    (provider) => providerAlias(provider.name) === alias,
  );
  return nameMatches.length === 1 ? nameMatches[0] : undefined;
}

/** Why `findSubagentProviderSource` returned nothing: missing vs ambiguous. */
export function subagentProviderLookupError(
  providerId: string,
  providers: readonly Pick<SubagentProviderSource, "id" | "name" | "vendorKey">[],
): string {
  const alias = providerAlias(providerId);
  const vendorMatches = providers.filter(
    (provider) => providerAlias(provider.vendorKey ?? "") === alias,
  );
  const nameMatches = providers.filter(
    (provider) => providerAlias(provider.name) === alias,
  );
  if (vendorMatches.length > 1 || nameMatches.length > 1) {
    return `provider alias "${providerId}" matches multiple accounts; use the exact provider id`;
  }
  return `no provider matches "${providerId}"`;
}

/** Distinct providers pinned across definitions, capped like the catalog. */
function pinnedProviders(definitions: readonly AgentDefinition[]): string[] {
  const providers: string[] = [];
  for (const definition of definitions) {
    for (const pin of [definition.model, ...(definition.fallbackModels ?? [])]) {
      const providerId = pin?.providerId;
      if (!providerId || providers.includes(providerId)) continue;
      if (providers.length >= 8) return providers;
      providers.push(providerId);
    }
  }
  return providers;
}

/**
 * Resolve every distinct model pin into a provider binding the sidecar can
 * use, keyed by `agentModelKey`.
 *
 * A pin that cannot be resolved is deliberately left out of the map instead of
 * falling back to the session provider: a definition that asks for a cheap
 * model must not silently start spending the expensive one. The runtime turns
 * the missing entry into a tool error naming the pin.
 */
export async function resolveAgentProviders(input: {
  definitions: readonly AgentDefinition[];
  providers: readonly SubagentProviderSource[];
  getSecret: (providerId: string) => Promise<string | undefined>;
  /** Per-model binding for a vendor-account row, resolved by Electron main. */
  resolveVendorBinding?: (
    provider: SubagentProviderSource,
    modelId: string,
  ) => Promise<VendorModelBinding | undefined>;
  /** Resolve non-OAuth model metadata from Electron's models.dev snapshot. */
  resolveModel?: (
    provider: SubagentProviderSource,
    modelId: string,
  ) => Promise<{ modelConfig: ModelConfig; capabilities: ThinkingCapabilitySet } | undefined>;
}): Promise<{
  providers: Record<string, RuntimeProviderConfig>;
  diagnostics: string[];
}> {
  const resolved: Record<string, RuntimeProviderConfig> = {};
  const diagnostics: string[] = [];
  const allowed = pinnedProviders(input.definitions);
  const secrets = new Map<string, string | undefined>();

  const pins = input.definitions.flatMap((definition) =>
    [definition.model, ...(definition.fallbackModels ?? [])]
      .flatMap((pin) => pin ? [{ name: definition.id, pin }] : []),
  );
  for (const { name, pin } of pins) {
    const key = agentModelKey(pin);
    if (resolved[key]) continue;
    if (!allowed.includes(pin.providerId)) {
      diagnostics.push(
        `${name}: too many pinned providers, ignoring "${key}"`,
      );
      continue;
    }
    const provider = findSubagentProviderSource(pin.providerId, input.providers);
    if (!provider || provider.enabled === false) {
      diagnostics.push(
        `${name}: no enabled provider matches "${pin.providerId}"`,
      );
      continue;
    }
    const isVendorAccount = provider.authKind === OAUTH_AUTH_KIND;
    if (!isVendorAccount && !secrets.has(provider.id)) {
      try {
        secrets.set(provider.id, await input.getSecret(provider.id));
      } catch {
        secrets.set(provider.id, undefined);
      }
    }
    const apiKey = secrets.get(provider.id) ?? "";
    if (!apiKey && !isVendorAccount && provider.authKind !== "none") {
      diagnostics.push(`${name}: provider "${provider.name}" has no API key`);
      continue;
    }
    // A vendor account resolves the pinned model against the signed-in
    // catalog: one account can span wire APIs, and a gateway's model list
    // does not exist in the builtin one at all.
    let binding: VendorModelBinding | undefined;
    if (isVendorAccount) {
      try {
        binding = await input.resolveVendorBinding?.(provider, pin.modelId);
      } catch {
        binding = undefined;
      }
      if (!binding) {
        diagnostics.push(
          `${name}: vendor account "${provider.name}" does not offer "${pin.modelId}"`,
        );
        continue;
      }
    }
    const resolvedModel = !isVendorAccount
      ? await input.resolveModel?.(provider, pin.modelId)
      : undefined;
    const modelConfig =
      binding?.modelConfig ??
      resolvedModel?.modelConfig ??
      genericModelConfig(pin.modelId, binding?.baseUrl ?? provider.baseUrl ?? "");
    const capabilities = binding ??
      resolvedModel?.capabilities ??
      capabilitiesFromModelConfig(modelConfig);
    const apiStyle = binding?.apiStyle ?? provider.apiStyle;
    resolved[key] = {
      id: provider.id,
      name: provider.name,
      ...(provider.vendorKey ? { vendorKey: provider.vendorKey } : {}),
      ...(provider.headers ? { headers: { ...provider.headers } } : {}),
      ...(binding?.baseUrl ?? provider.baseUrl
        ? { baseUrl: binding?.baseUrl ?? provider.baseUrl }
        : {}),
      modelId: pin.modelId,
      apiKey,
      ...(provider.authKind ? { authKind: provider.authKind } : {}),
      ...(apiStyle ? { apiStyle } : {}),
      supportsReasoning: capabilities.supportsReasoning,
      supportedThinkingLevels: [...capabilities.supportedThinkingLevels],
      ...(modelConfig ? { modelConfig } : {}),
    };
  }
  return { providers: resolved, diagnostics };
}
