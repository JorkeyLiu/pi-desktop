/**
 * Unified agent definition contract types and the `agents.*` RPC surface:
 * the single definition shape, organization/catalog types, upsert inputs,
 * RPC params/results, and the change-event payload. Pure types plus the
 * RPC method-name table; no parsing, topology, or launch logic lives here.
 */
import type {
  AgentCapabilityMove,
  AgentCapabilityQuery,
} from "./types/capabilities.js";
import type { AgentId, AgentThinkingLevel } from "./types.js";

/** Where an agent definition comes from (the catalog scopes). */
export type AgentScope = "builtin" | "global" | "project";

/** Read-only source metadata for a resolved definition. */
export type AgentDefinitionSource = {
  scope: AgentScope;
  /** Absolute file path for file-backed definitions; absent for builtin. */
  path?: string;
};

/** How a global definition's `enabled` resolved for one project. */
export type AgentEnabledSource = "inherited" | "override";

/** Provider/model preference declared by a definition. */
export type AgentModelPin = {
  providerId: string;
  modelId: string;
};

/**
 * Ordinary-tool selection: `"*"` for every applicable ordinary tool the
 * current environment offers, or an explicit tool-name list (`[]` = none).
 * Never includes delegation or other position-exclusive tools; see
 * {@link AGENT_NON_ORDINARY_TOOLS}.
 */
export type AgentToolsSelection = "*" | string[];

/** The one unified agent definition. */
export type AgentDefinition = {
  id: AgentId;
  /** Display name; surfaces fall back to `id` when this is blank. */
  name: string;
  description: string;
  /** Complete persona prompt: the Markdown body of the document. */
  prompt: string;
  /** Ordinary tools only; delegation follows from organization. */
  tools: AgentToolsSelection;
  /** Stored model preference; a session's explicit choice outranks it. */
  model?: AgentModelPin;
  /** Ordered alternatives after a provider failure of `model`. */
  fallbackModels?: AgentModelPin[];
  thinkingLevel?: AgentThinkingLevel;
  /** Per-response output cap; omitted follows the model's own limit. */
  maxTokens?: number;
  /** Transitional runtime policy (parser-materialized), not identity. */
  idleTimeoutSeconds?: number;
  /** Transitional runtime policy (parser-materialized), not identity. */
  maxDurationSeconds?: number;
  scope: AgentScope;
  source?: AgentDefinitionSource;
  /** Owning project root, present for `scope: "project"` definitions. */
  projectPath?: string;
  /**
   * Whether this definition is available in the current project. Absent
   * means enabled (definitions default on); stored outside the document.
   */
  enabled?: boolean;
  /** Resolved-enable provenance for a global row under a project context. */
  enabledSource?: AgentEnabledSource;
  /** The global default behind `enabled`; present alongside `enabledSource`. */
  globalEnabled?: boolean;
  /** Validation notes that did not fail the definition. */
  diagnostics?: string[];
};

/**
 * The user-owned organization: at most one direct parent per agent id.
 * Roots are simply absent keys. Dangling references (child or parent not
 * currently present) are legal state, not errors; only self-parentage and
 * cycles are invalid.
 */
export type AgentOrganization = {
  parents: Record<AgentId, AgentId>;
};

/** Diagnostic for a definition file that could not be adopted. */
export type AgentDiagnostic = {
  path?: string;
  scope?: AgentScope;
  agentId?: string;
  message: string;
};

/** Resolved catalog for one project context: definitions plus organization. */
export type AgentCatalog = {
  agents: AgentDefinition[];
  organization: AgentOrganization;
  diagnostics: AgentDiagnostic[];
};

/** Scope query for list/catalog/read; `null` projectPath means global. */
export type AgentScopeQuery = {
  projectPath?: string | null;
};

/** Addressing one stored definition at its own level. */
export type AgentTarget = AgentScopeQuery & {
  scope?: "global" | "project";
};

/** Enable-toggle query; same shape as the other capability toggles. */
export type AgentEnabledQuery = AgentCapabilityQuery;

/** A move of one definition between global and project levels. */
export type AgentMove = AgentCapabilityMove;

/**
 * Create/update fields. On update an absent field preserves the stored
 * value; `model`/`fallbackModels`/`thinkingLevel`/`maxTokens` set to `null`
 * clears the preference. `tools` is always written explicitly by editors.
 */
export type AgentUpsertInput = {
  /**
   * Desired identity. A create requires a valid explicit id, never derived
   * from name or file name. On update, absent/blank keeps the current id;
   * the addressed document is named separately by `targetId`.
   */
  id?: string;
  name?: string;
  description?: string;
  prompt?: string;
  tools?: AgentToolsSelection;
  model?: AgentModelPin | null;
  fallbackModels?: AgentModelPin[] | null;
  thinkingLevel?: AgentThinkingLevel | null;
  maxTokens?: number | null;
  idleTimeoutSeconds?: number;
  maxDurationSeconds?: number;
  scope?: "global" | "project";
  /** `null` states the global level explicitly; absent keeps context default. */
  projectPath?: string | null;
};

/** Create payload: identity is explicit, never derived. */
export type AgentCreateInput = AgentUpsertInput & { id: string };

/** Update payload: addressed by current id, carries the desired fields. */
export type AgentUpdatePayload = AgentUpsertInput & { targetId: string };

/** Params/results of the unified `agents.*` host RPC family. */
export type AgentListParams = AgentScopeQuery;
export type AgentListResult = { agents: AgentDefinition[] };
export type AgentCatalogParams = AgentScopeQuery;
export type AgentCatalogResult = AgentCatalog;
export type AgentReadParams = { id: string } & AgentScopeQuery;
export type AgentReadResult = { agent: AgentDefinition | null; body: string | null };
/**
 * Reveal one definition file in the host file manager. Electron resolves
 * the file from the authoritative `agents.read` source and checks the path
 * before calling `showItemInFolder`; there is no agents.* reveal RPC and
 * the renderer never sends a path.
 */
export type AgentRevealParams = { id: string } & AgentTarget;
export type AgentRevealResult = { ok: boolean };
export type AgentCreateParams = AgentCreateInput;
export type AgentCreateResult = { agent: AgentDefinition };
export type AgentUpdateParams = AgentUpdatePayload;
export type AgentUpdateResult = { agent: AgentDefinition };
export type AgentRemoveParams = { id: string } & AgentTarget;
export type AgentRemoveResult = { ok: boolean };
export type AgentSetEnabledParams = { id: string; enabled: boolean } & AgentEnabledQuery;
export type AgentSetEnabledResult = { agent: AgentDefinition };
export type AgentResetEnabledParams = { id: string } & AgentEnabledQuery;
export type AgentResetEnabledResult = { agent: AgentDefinition };
export type AgentTransferParams = AgentMove;
export type AgentTransferResult = { agent: AgentDefinition };
export type AgentOrganizationGetParams = Record<string, never>;
export type AgentOrganizationGetResult = { organization: AgentOrganization };
export type AgentOrganizationSetParams = { organization: AgentOrganization };
export type AgentOrganizationSetResult = { organization: AgentOrganization };

/** The unified host RPC method names. No legacy dual-family methods. */
export const AGENT_RPC_METHODS = {
  catalog: "agents.catalog",
  list: "agents.list",
  read: "agents.read",
  create: "agents.create",
  update: "agents.update",
  remove: "agents.remove",
  setEnabled: "agents.setEnabled",
  resetEnabled: "agents.resetEnabled",
  transfer: "agents.transfer",
  organizationGet: "agents.organization.get",
  organizationSet: "agents.organization.set",
} as const;
export type AgentRpcMethod = (typeof AGENT_RPC_METHODS)[keyof typeof AGENT_RPC_METHODS];

/** Payload of the agent-definition change event (definition or organization). */
export type AgentDefinitionChangeEvent = {
  kind: "definition" | "organization";
};
