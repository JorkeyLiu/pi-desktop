/**
 * Prompt-only primary Agent definitions.
 *
 * A primary Agent is a user-owned Markdown persona prompt. Definition fields
 * are only id, name, description, prompt, and scope — no tools, model,
 * permission, or thinking configuration. The builtin default instance id is
 * `default`; project definitions shadow global ones, and user files shadow
 * the builtin by id.
 *
 * The host owns the catalog: it scans `~/.agents/agents/*.md` and
 * `<project>/.agents/agents/*.md` and resolves `primaryAgents.*` over the
 * host RPC. Identity is the document's own frontmatter `id` and nothing else:
 * a file name is an arbitrary OS-valid `.md` name, and no display name, file
 * name, slug, hash, alias, or remembered mapping participates in resolution.
 * A document without a usable `id` is not adopted, silently. A frontmatter
 * `name` is optional display text; when absent, a surface shows the id.
 * This module keeps the contract that crosses the process boundary — public
 * types plus the single id grammar both halves validate — and deliberately
 * carries no second parser or merge implementation that could drift from the
 * host.
 */
import type {
  AgentCapabilityMove,
  AgentCapabilityQuery,
} from "./types/capabilities.js";
import { DEFAULT_PRIMARY_AGENT_ID, normalizeAgentId } from "./types/common.js";

/** Builtin default instance of the Agent type; one identity across surfaces. */
export const BUILTIN_PRIMARY_AGENT_ID = DEFAULT_PRIMARY_AGENT_ID;

/**
 * Builtin default persona text: the single product persona a launch falls back
 * to when the catalog has no definition for the requested identity.
 *
 * This is the runtime's original `DEFAULT_RUNTIME_SYSTEM_PROMPT` text, kept
 * here so every entrypoint — Desktop, headless Host, RACP — resolves the
 * fallback from one constant instead of carrying its own copy. The host's
 * `BUILTIN_PRIMARY_AGENT_PROMPT` in `crates/host-core/src/user_primary_agents.rs`
 * carries the same literal so a host-side catalog resolve needs no TS call;
 * `primary-agents.test.ts` pins the two copies together.
 */
export const BUILTIN_PRIMARY_AGENT_PROMPT =
  "You are PI-Desktop, a coding agent. Answer in the user's language. Be concise, direct, and actionable.";

/**
 * Builtin `main` persona: the root coordinator for multi-level delegation.
 *
 * Main owns global judgment (goal, approach, synthesis); Nexus owns local
 * judgment inside its branch; leaf subagents execute. Ordinary single tasks
 * still go directly to a leaf — `main` does not change the builtin default
 * (`default`) or any existing user persona/session selection, and a user
 * file with id `main` shadows this builtin like any other. The host carries
 * the same literal (`MAIN_PRIMARY_AGENT_PROMPT` in
 * `crates/host-core/src/user_primary_agents.rs`); `primary-agents.test.ts`
 * pins the two copies together.
 */
export const MAIN_PRIMARY_AGENT_ID = "main";
export const MAIN_PRIMARY_AGENT_NAME = "Main";
export const MAIN_PRIMARY_AGENT_DESCRIPTION =
  "Root coordinator: global judgment, delegates local coordination to Nexus and execution to leaf subagents.";
export const MAIN_PRIMARY_AGENT_PROMPT =
  "You are Main, the root coordinator in PI-Desktop. Own global judgment: understand the goal, decide the approach, and delegate execution. For multi-part work needing local judgment, delegate to Nexus, which coordinates its own branch; for ordinary single tasks, delegate directly to a leaf subagent. Leaves execute; you synthesize their reports, resolve conflicts, and answer the user. Answer in the user's language. Be concise, direct, and actionable.";

/** Where a primary Agent definition comes from. */
export type PrimaryAgentScope = "builtin" | "global" | "project";

/** Read-only source metadata for a resolved definition. */
export type PrimaryAgentSource = {
  scope: PrimaryAgentScope;
  /** Absolute file path for file-backed definitions; absent for builtin. */
  path?: string;
};

/** How a global definition's `enabled` resolved for one project. */
export type PrimaryAgentEnabledSource = "inherited" | "override";

/** A prompt-only primary Agent definition. */
export type PrimaryAgentDefinition = {
  id: string;
  /** Optional display name; absent means a surface shows the id instead. */
  name?: string;
  description: string;
  /** Complete persona prompt: the Markdown body of the user file. */
  prompt: string;
  scope: PrimaryAgentScope;
  source?: PrimaryAgentSource;
  /** Owning project root, present for `scope: "project"` definitions. */
  projectPath?: string;
  /**
   * Whether this definition is offered as an active persona. The toggle lives
   * outside the document, in the same capability state a skill uses; absent
   * means enabled (definitions default on), so only an explicit `false`
   * disables one.
   */
  enabled?: boolean;
  /**
   * How `enabled` resolved when a global definition is listed with a project
   * context: `override` when that project stores its own value, `inherited`
   * when the row follows the global default. Determined by stored-override
   * presence, never by comparing booleans. Absent on project-level rows and on
   * global rows listed without a project context.
   */
  enabledSource?: PrimaryAgentEnabledSource;
  /** The global default behind `enabled`; present alongside `enabledSource`. */
  globalEnabled?: boolean;
  /** Validation notes that did not fail the session launch. */
  diagnostics?: string[];
};

/** Diagnostic for a primary Agent file that could not be adopted. */
export type PrimaryAgentDiagnostic = {
  path: string;
  scope: PrimaryAgentScope;
  message: string;
};

/** Catalog result: resolved definitions plus per-file diagnostics. */
export type PrimaryAgentCatalog = {
  agents: PrimaryAgentDefinition[];
  diagnostics: PrimaryAgentDiagnostic[];
};

/**
 * Canonical primary Agent id grammar, mirrored by the host scanner in
 * `crates/host-core/src/user_primary_agents/identity.rs`: lowercase ASCII
 * letters, digits, and hyphens, starting with a letter or digit. A user id is
 * declared, never derived: nothing is generated or rewritten from a display
 * name or a file name.
 *
 * The host also rejects the legacy session-mode words `plan`, `goal`, and
 * `chat` as ids, because every stored-reference boundary folds them onto the
 * builtin `default` (`normalizeAgentId`), so a document claiming one of those
 * ids could never be addressed. Display names may still be `Plan`; only the
 * identity is reserved. `default` itself is not reserved: a user file with
 * that id overrides the builtin persona. `agent` is an ordinary user id.
 */
export const PRIMARY_AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const MAX_PRIMARY_AGENTS = 64;
/** Per-file bound matching the user-subagent file cap. */
export const MAX_PRIMARY_AGENT_BYTES = 32 * 1024;

export function isValidPrimaryAgentId(id: string): boolean {
  return PRIMARY_AGENT_ID_PATTERN.test(id);
}

/** RPC payloads for the host-owned `primaryAgents.*` catalog. */
export type PrimaryAgentUpsertInput = {
  /**
   * Identity of the document. A create requires a valid explicit id and never
   * derives one from the name or the file name. An update carries the
   * *desired* id: absent or blank keeps the current one, while the request
   * addresses the document through the separate `targetId`. The file itself is
   * never renamed by an id change.
   */
  id?: string;
  /**
   * Optional display text. Absent on update keeps whatever the document has
   * (including no `name` line); absent on create writes no name at all.
   * `""` on update removes the field. The host never generates one.
   */
  name?: string;
  description?: string;
  /** Markdown persona prompt (file body). */
  prompt?: string;
  /** Explicit scope for create; update addresses exactly this scope. */
  scope?: "global" | "project";
  /**
   * Project path selecting the project scope. `null` states the global level
   * explicitly so a write never inherits the open project; an absent key keeps
   * the current-context default.
   */
  projectPath?: string | null;
};

/** Create payload: identity is explicit, never derived. */
export type PrimaryAgentCreateInput = PrimaryAgentUpsertInput & { id: string };

/**
 * Update payload: the request addresses the document by its *current* id
 * (`targetId`) and carries the fields to write, including the desired new id
 * (`id`). Keeping the two separate is what lets an explicit save rename the
 * identity without ever being ambiguous about which document it edits.
 */
export type PrimaryAgentUpdatePayload = PrimaryAgentUpsertInput & { targetId: string };

/**
 * Scope of a primary Agent list/catalog/read request.
 *
 * `projectPath: null` is an explicit global request: the settings default row
 * asks this way while a project is open, so the channel must not substitute
 * the active workspace root. An absent key keeps the historical
 * "active workspace root" default the composer relies on.
 */
export type PrimaryAgentScopeQuery = {
  /** Project path, or `null` for the global level; absent = current context. */
  projectPath?: string | null;
};

/**
 * Addressing one stored definition: its own level plus the project that owns
 * it. Carrying both lets a remove/reveal target the definition the user picked
 * instead of resolving a same-id definition at the other level.
 */
export type PrimaryAgentTarget = PrimaryAgentScopeQuery & {
  scope?: "global" | "project";
};

/**
 * Query for one toggle: `level` selects the file directory, `projectPath`
 * carries the project context of a global row (or the owner of a project row).
 * Deliberately the same shape the skill toggle uses, so a settings page can
 * share one query helper between the two capability kinds.
 */
export type PrimaryAgentEnabledQuery = AgentCapabilityQuery;

/** A move between two capability directories; same shape as a skill move. */
export type PrimaryAgentMove = AgentCapabilityMove;

/** Why a resolution fell back to the builtin persona. */
export type PrimaryAgentFallbackReason = "missing" | "disabled" | "unavailable";

/** The persona a session launches with, resolved from the host catalog. */
export type PrimaryAgentResolution = {
  /** Effective primary Agent identity; the requested id when it resolved. */
  agentId: string;
  /** Explicit persona prompt: never omitted, never blank. */
  primaryAgentPrompt: string;
  /** Present only when the builtin persona replaced the requested identity. */
  fallbackReason?: PrimaryAgentFallbackReason;
};

export function isPrimaryAgentEnabled(
  agent: Pick<PrimaryAgentDefinition, "enabled">,
): boolean {
  return agent.enabled !== false;
}

/**
 * The definitions a picker or launcher may offer right now: the catalog minus
 * the ones the user switched off. One filter for every consumer, so a
 * management page (which lists everything, dimming disabled rows) and an
 * active surface cannot drift.
 */
export function availablePrimaryAgents(
  catalog: PrimaryAgentCatalog | undefined,
): PrimaryAgentDefinition[] {
  return (catalog?.agents ?? []).filter(isPrimaryAgentEnabled);
}

/**
 * Resolve the primary Agent a session launches with against the host catalog.
 *
 * This is the one launch-time identity contract shared by every surface: an
 * entrypoint normalizes whatever it stored (session `agentId`, settings
 * `defaultAgentId`, legacy mode fields), reads the catalog, and lets this
 * function decide the (id, persona) pair. It is pure and holds no second
 * registry — `catalog` comes from the host's `primaryAgents.catalog`.
 *
 * Contract:
 * - legacy ids (`plan`/`goal`/`chat`) normalize to the builtin `default` before
 *   matching, so a stored legacy reference never outranks a real definition;
 * - only the definition's own `id` is matched: there is no alias, display
 *   name, file name, or hash second pass that could resolve a stored reference
 *   to a different persona;
 * - on a healthy catalog the builtin row is matched like any other row, so a
 *   user file that shadows `default` supplies the persona;
 * - a definition the user switched off is not an active persona: it resolves
 *   like a missing id (`disabled`), falling back to the builtin id and its
 *   explicit persona text, exactly as a missing or deleted definition does;
 * - an absent catalog (`unavailable`) and an id no row answers (`missing`)
 *   both fall back to the builtin id and the explicit builtin persona text,
 *   and none ever returns a blank prompt.
 */
export function resolvePrimaryAgentFromCatalog(
  catalog: PrimaryAgentCatalog | undefined,
  requestedId: string,
): PrimaryAgentResolution {
  const requested = normalizeAgentId(requestedId);
  const fallback = (reason: PrimaryAgentFallbackReason): PrimaryAgentResolution => ({
    agentId: BUILTIN_PRIMARY_AGENT_ID,
    primaryAgentPrompt: BUILTIN_PRIMARY_AGENT_PROMPT,
    fallbackReason: reason,
  });
  if (!catalog) return fallback("unavailable");
  const matched = catalog.agents.find((agent) => agent.id === requested);
  if (!matched) return fallback("missing");
  // Only an explicit `false` disables: a catalog row without the field is an
  // enabled definition, which is what every non-catalog-owning surface sees.
  if (matched.enabled === false) return fallback("disabled");
  return {
    agentId: matched.id,
    primaryAgentPrompt: matched.prompt.trim() || BUILTIN_PRIMARY_AGENT_PROMPT,
  };
}
