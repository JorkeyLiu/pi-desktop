/**
 * Where unified agent definitions come from, and how a definition's model
 * pin turns into a usable provider binding (ADR 0354).
 *
 * Discovery follows the former primary-agent seam: builtin definitions,
 * the user's global `~/.agents/agents/*.md`, and the project's
 * `<project>/.agents/agents/*.md`, shadowing by `id` (project > global >
 * builtin). Electron main/host-core may instead hand already-scanned
 * documents in; this module keeps one parser and one merge for all sources.
 * The organization is stored separately (`~/.agents/organization.json`);
 * an absent file materializes the shipped builtin organization, and an
 * explicitly saved empty organization stays empty.
 *
 * Load failures degrade to diagnostics: a malformed document must not cost
 * the session its other agents, let alone its turn.
 */

import { readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  BUILTIN_AGENT_ORGANIZATION,
  MAX_AGENTS,
  OAUTH_AUTH_KIND,
  agentModelKey,
  builtinAgentDefinitions,
  parseAgentDefinition,
  validateAgentOrganization,
  type AgentCatalog,
  type AgentDefinition,
  type AgentOrganization,
  type AgentScope,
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

/** Global directory for user-owned definitions. */
export function agentDefinitionDir(_workspaceRoot?: string | null): string {
  return join(homedir(), ".agents", "agents");
}

/** Project directory for project-owned definitions. */
export function projectAgentDefinitionDir(projectPath: string): string {
  return join(projectPath, ".agents", "agents");
}

/** Organization file location next to the global definitions directory. */
export function agentOrganizationPath(): string {
  return join(homedir(), ".agents", "organization.json");
}

/** Definitions PI-Desktop ships (`default` and `general`), parsed afresh. */
export function builtinAgentCatalogDefinitions(): AgentDefinition[] {
  return builtinAgentDefinitions();
}

/**
 * One document from a registry scan. Electron main reads the registry —
 * host-core owns it — and hands the documents in.
 */
export type UserAgentDocument = {
  /** Registry id, for diagnostics only; identity comes from the document. */
  id: string;
  /** Raw document text, frontmatter included. */
  document: string;
  /** Absolute path, so a diagnostic and the UI can point at the same file. */
  filePath?: string;
  /** Owning level; absent defaults by source list (see load options). */
  scope?: AgentScope;
};

export type LoadAgentCatalogOptions = {
  /** Global directory override, primarily for isolated tests. */
  overrideDir?: string;
  /** Project directory override; defaults to `<project>/.agents/agents`. */
  projectOverrideDir?: string;
  /** Documents already scanned by host-core from the global directory. */
  userDocuments?: readonly UserAgentDocument[];
  /** Documents already scanned by host-core from the project directory. */
  projectDocuments?: readonly UserAgentDocument[];
  /** Definition ids whose shipped builtin row is switched off. */
  disabledBuiltins?: readonly string[];
  /** Organization override; absent reads the organization file, then builtin. */
  organization?: AgentOrganization;
  /** Organization file override; absent reads the default global path. */
  organizationPath?: string;
};

function parseDocuments(
  documents: readonly UserAgentDocument[],
  scope: AgentScope,
  projectPath: string | undefined,
): { definitions: AgentDefinition[]; diagnostics: string[] } {
  const definitions: AgentDefinition[] = [];
  const diagnostics: string[] = [];
  for (const entry of documents) {
    const label = entry.filePath ?? `agent document "${entry.id}"`;
    const parsed = parseAgentDefinition(entry.document);
    for (const warning of parsed.warnings) diagnostics.push(`${label}: ${warning}`);
    if (!parsed.ok) {
      diagnostics.push(`${label}: ${parsed.errors.join("; ")}`);
      continue;
    }
    definitions.push({
      ...parsed.definition,
      scope: entry.scope ?? scope,
      ...(entry.filePath ? { source: { scope: entry.scope ?? scope, path: entry.filePath } } : {}),
      ...(projectPath ? { projectPath } : {}),
    });
  }
  return { definitions, diagnostics };
}

async function loadDocumentDir(
  dir: string,
  scope: AgentScope,
  projectPath: string | undefined,
): Promise<{ definitions: AgentDefinition[]; diagnostics: string[] }> {
  let names: string[];
  try {
    names = (await readdir(dir)).filter((name) => /\.md$/i.test(name)).sort();
  } catch {
    // A missing directory is the common case, not an error.
    return { definitions: [], diagnostics: [] };
  }
  const documents: UserAgentDocument[] = [];
  const diagnostics: string[] = [];
  for (const name of names) {
    const filePath = join(dir, name);
    try {
      documents.push({ id: name, document: await readFile(filePath, "utf8"), filePath });
    } catch (err) {
      diagnostics.push(
        `${filePath}: unreadable (${err instanceof Error ? err.message : String(err)})`,
      );
    }
  }
  const parsed = parseDocuments(documents, scope, projectPath);
  return { definitions: parsed.definitions, diagnostics: [...diagnostics, ...parsed.diagnostics] };
}

async function loadOrganizationFile(
  path: string,
): Promise<AgentOrganization | undefined> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as { parents?: Record<string, string> } | null;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const parents = parsed.parents;
    if (!parents || typeof parents !== "object" || Array.isArray(parents)) return undefined;
    const clean: Record<string, string> = {};
    for (const [child, parent] of Object.entries(parents)) {
      if (typeof parent === "string") clean[child] = parent;
    }
    return { parents: clean };
  } catch {
    return undefined;
  }
}

/**
 * Resolve the catalog for one project context: builtin, global, and project
 * definitions shadowed by `id`, plus the organization. The returned
 * `builtins` carry every shipped definition that still wins its id, whether
 * or not it is switched on, so Settings can render an off builtin as a row;
 * `catalog.agents` is what a session may launch or delegate to.
 */
export async function loadAgentCatalog(
  workspaceRoot: string | null | undefined,
  options: LoadAgentCatalogOptions = {},
): Promise<AgentCatalog & { builtins: AgentDefinition[] }> {
  const diagnostics: string[] = [];
  const builtins = builtinAgentCatalogDefinitions();

  const globalDir = options.overrideDir ?? agentDefinitionDir(workspaceRoot);
  const projectDir =
    options.projectOverrideDir ??
    (workspaceRoot ? projectAgentDefinitionDir(workspaceRoot) : undefined);

  const diskGlobal =
    options.userDocuments === undefined
      ? await loadDocumentDir(globalDir, "global", undefined)
      : { definitions: [], diagnostics: [] };
  const handedGlobal = parseDocuments(options.userDocuments ?? [], "global", undefined);
  const diskProject =
    options.projectDocuments === undefined && projectDir
      ? await loadDocumentDir(projectDir, "project", workspaceRoot ?? undefined)
      : { definitions: [], diagnostics: [] };
  const handedProject = parseDocuments(
    options.projectDocuments ?? [],
    "project",
    workspaceRoot ?? undefined,
  );
  diagnostics.push(
    ...diskGlobal.diagnostics,
    ...handedGlobal.diagnostics,
    ...diskProject.diagnostics,
    ...handedProject.diagnostics,
  );

  // Shadowing by id: project > global > builtin. Inputs are ordered
  // seeded-first within each level, so the first row for an id wins.
  const byId = new Map<string, AgentDefinition>();
  const dropped: string[] = [];
  const offer = (definition: AgentDefinition) => {
    if (byId.has(definition.id)) return;
    if (byId.size >= MAX_AGENTS) {
      dropped.push(definition.id);
      return;
    }
    byId.set(definition.id, definition);
  };
  for (const definition of handedProject.definitions) offer(definition);
  for (const definition of diskProject.definitions) offer(definition);
  for (const definition of handedGlobal.definitions) offer(definition);
  for (const definition of diskGlobal.definitions) offer(definition);
  for (const definition of builtins) offer(definition);
  if (dropped.length > 0) {
    diagnostics.push(`dropped agents past the catalog cap: ${dropped.join(", ")}`);
  }

  const disabled = new Set(options.disabledBuiltins ?? []);
  const winningBuiltins = [...byId.values()].filter(
    (definition) => definition.scope === "builtin",
  );
  const agents = [...byId.values()].filter(
    (definition) => !(definition.scope === "builtin" && disabled.has(definition.id)),
  );

  let organization =
    options.organization ??
    (await loadOrganizationFile(options.organizationPath ?? agentOrganizationPath())) ??
    BUILTIN_AGENT_ORGANIZATION;
  const orgIssues = validateAgentOrganization(organization);
  if (orgIssues.length > 0) {
    for (const issue of orgIssues) diagnostics.push(`organization: ${issue.message}`);
    organization = BUILTIN_AGENT_ORGANIZATION;
  }

  return {
    agents,
    organization,
    diagnostics: diagnostics.map((message) => ({ message })),
    builtins: winningBuiltins,
  };
}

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
