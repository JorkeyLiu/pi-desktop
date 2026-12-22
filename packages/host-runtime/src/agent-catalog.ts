import {
  AGENT_RPC_METHODS,
  degradedAgentCatalog,
  isModelSelectionSource,
  type AgentCatalog,
  type AgentDefinition,
  type AgentModelPin,
  type ModelSelectionSource,
} from "@pi-desktop/shared";

export { isModelSelectionSource, type ModelSelectionSource } from "@pi-desktop/shared";

import type { HostRpc } from "./host-ports.js";

/**
 * Where a root session's model choice came from. `"user"` is an explicit
 * Composer choice by the user operating the session; anything else (an
 * absent field on sessions stored before the marker existed, `"agent"`, or
 * `"default"`) is an automatic value that must not outrank the launched
 * agent's own stored model preference. The renderer/shared owners persist
 * this marker on the session config; launchers only read it.
 */

export type ModelSelectionSourceInput = {
  modelSelectionSource?: unknown;
  providerId?: string;
  modelId?: string;
};

/**
 * Resolve the model-selection source for one launch. Only an explicit
 * `modelSelectionSource` counts: the per-turn override's marker when present,
 * otherwise the stored session marker. A per-turn provider/model alone is
 * NOT explicit — automatic send paths (e.g. the Composer queue) carry the
 * selected provider/model without a user choice behind them. Unknown or
 * absent markers resolve to `undefined` (automatic), so a pre-marker stored
 * model never masquerades as an explicit choice.
 */
export function resolveModelSelectionSource(
  session: ModelSelectionSourceInput | null | undefined,
  overrides?: ModelSelectionSourceInput | null,
): ModelSelectionSource | undefined {
  const stored = overrides?.modelSelectionSource ?? session?.modelSelectionSource;
  return isModelSelectionSource(stored) ? stored : undefined;
}

/** True only for an explicit user model choice (see ADR 0354 precedence). */
export function isExplicitModelSelection(
  session: ModelSelectionSourceInput | null | undefined,
  overrides?: ModelSelectionSourceInput | null,
): boolean {
  return resolveModelSelectionSource(session, overrides) === "user";
}

/**
 * The shipped catalog, used only when the host registry cannot be read at
 * all. It is the product's own builtin definitions with an empty
 * organization — never fabricated user definitions or delegation edges —
 * so an unreadable catalog degrades to the ordinary shipped agents
 * without inventing delegable permissions. (The builtin organization
 * itself is revived only by the Rust host when no organization file
 * exists; see `degradedAgentCatalog`.)
 */
export function fallbackAgentCatalog(): AgentCatalog {
  return degradedAgentCatalog();
}

function isAgentCatalog(value: unknown): value is AgentCatalog {
  if (!value || typeof value !== "object") return false;
  const catalog = value as { agents?: unknown; organization?: unknown };
  if (!Array.isArray(catalog.agents)) return false;
  const organization = catalog.organization as { parents?: unknown } | undefined;
  return (
    !!organization &&
    typeof organization === "object" &&
    !!organization.parents &&
    typeof organization.parents === "object" &&
    !Array.isArray(organization.parents)
  );
}

/**
 * Fetch the unified catalog for one project scope from the Host registry
 * (`agents.catalog`). Throws on any failure or malformed answer: callers
 * decide the degradation (the builtin fallback catalog) explicitly instead
 * of silently launching from an empty fake catalog.
 */
export async function fetchAgentCatalog(
  host: HostRpc,
  projectPath?: string,
): Promise<AgentCatalog> {
  const result = await host.call<AgentCatalog>(
    AGENT_RPC_METHODS.catalog,
    projectPath ? { projectPath } : {},
  );
  if (!isAgentCatalog(result)) {
    throw Object.assign(new Error("Host returned an invalid agent catalog"), {
      errorCode: "AGENT_CATALOG_INVALID",
    });
  }
  return {
    agents: result.agents,
    organization: result.organization,
    diagnostics: Array.isArray(result.diagnostics) ? result.diagnostics : [],
  };
}

/**
 * A definition's model preference candidates in order: its pin, then its
 * ordered fallbacks. Resolution against the configured providers belongs
 * to the launcher, which knows which rows exist and are enabled.
 */
export function agentModelCandidates(
  definition: Pick<AgentDefinition, "model" | "fallbackModels"> | undefined,
): AgentModelPin[] {
  if (!definition) return [];
  return [definition.model, ...(definition.fallbackModels ?? [])].filter(
    (pin): pin is AgentModelPin => !!pin?.providerId?.trim() && !!pin?.modelId?.trim(),
  );
}

/**
 * The model ids a provider row is known to offer, lowercased for
 * comparison, or `undefined` when the row's model list is absent/empty
 * (unknown — callers must not reject a pin against an unknown list).
 */
export function knownProviderModelIds(
  row: { models?: readonly { id?: unknown }[] } | null | undefined,
): ReadonlySet<string> | undefined {
  if (!row?.models?.length) return undefined;
  const ids = new Set<string>();
  for (const model of row.models) {
    if (typeof model?.id === "string" && model.id.trim()) ids.add(model.id.trim().toLowerCase());
  }
  return ids.size ? ids : undefined;
}

/**
 * A root definition's model pins ([model, ...fallbackModels], in order)
 * resolved to the provider rows they name, with each pin's providerId
 * replaced by the row id. Pins naming no resolvable row are omitted;
 * whether a resolved row still offers the pinned model is the caller's
 * check (`knownProviderModelIds`), since only launchers know vendor
 * account availability.
 */
export function rootAgentPinCandidates<R extends { id: string }>(
  definition: Pick<AgentDefinition, "model" | "fallbackModels"> | undefined,
  findRow: (providerId: string) => R | undefined,
): { pin: AgentModelPin; row: R }[] {
  const candidates: { pin: AgentModelPin; row: R }[] = [];
  for (const pin of agentModelCandidates(definition)) {
    const row = findRow(pin.providerId);
    if (row) candidates.push({ pin: { ...pin, providerId: row.id }, row });
  }
  return candidates;
}
