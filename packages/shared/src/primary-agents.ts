/**
 * Prompt-only primary Agent definitions.
 *
 * A primary Agent is a user-owned Markdown persona prompt. Definition fields
 * are only id, name, description, prompt, and scope — no tools, model,
 * permission, or thinking configuration. The builtin default id is `agent`;
 * project definitions shadow global ones, and user files shadow the builtin
 * by id.
 *
 * The host owns the catalog: it scans `~/.agents/agents/*.md` and
 * `<project>/.agents/agents/*.md`, derives each definition's id from the
 * Markdown file name it lives in, and resolves `primaryAgents.*` over the
 * host RPC. A frontmatter `name` is arbitrary display text and never
 * authoritative for identity. This module keeps the contract that crosses the
 * process boundary — public types plus the single id grammar both halves
 * validate — and deliberately carries no second parser or merge
 * implementation that could drift from the host.
 */
import { normalizeAgentId } from "./types/common.js";

export const BUILTIN_PRIMARY_AGENT_ID = "agent" as const;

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

/** Where a primary Agent definition comes from. */
export type PrimaryAgentScope = "builtin" | "global" | "project";

/** Read-only source metadata for a resolved definition. */
export type PrimaryAgentSource = {
  scope: PrimaryAgentScope;
  /** Absolute file path for file-backed definitions; absent for builtin. */
  path?: string;
};

/** A prompt-only primary Agent definition. */
export type PrimaryAgentDefinition = {
  id: string;
  name: string;
  description: string;
  /** Complete persona prompt: the Markdown body of the user file. */
  prompt: string;
  scope: PrimaryAgentScope;
  source?: PrimaryAgentSource;
  /**
   * Additional ids this definition answers to: ids an earlier build derived
   * from the frontmatter display name, plus references the host remembered
   * while a display name was edited in Settings. The host lists only ids that
   * stay unambiguous inside their own scope, so every alias resolves back to
   * this definition. A consumer resolving a stored session `agentId` must
   * check `aliases` as well as `id`.
   */
  aliases?: string[];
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
 * letters, digits, and hyphens, starting with a letter or digit. File stems
 * without ASCII word characters (Chinese names, punctuation-only names) get a
 * stable `agent-<hash>` handle from the host instead of a transliteration
 * here.
 *
 * The host also never emits — and rejects on create — the legacy session-mode
 * words `plan`, `goal`, and `chat`, because every stored-reference boundary
 * folds them onto the builtin `agent`. Display names may still be `Plan`; only
 * the identity is reserved. `agent` itself is not reserved: a user file with
 * that id overrides the builtin persona.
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
   * Optional on create (the host derives a stable, collision-resistant id from
   * the file name); required for update/remove/read as the reference to
   * resolve. An update may repeat the definition's own id or one of its
   * aliases but never renames it.
   */
  id?: string;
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

/** Why a resolution fell back to the builtin persona. */
export type PrimaryAgentFallbackReason = "missing" | "unavailable";

/** The persona a session launches with, resolved from the host catalog. */
export type PrimaryAgentResolution = {
  /** Effective primary Agent identity; the requested id when it resolved. */
  agentId: string;
  /** Explicit persona prompt: never omitted, never blank. */
  primaryAgentPrompt: string;
  /** Present only when the builtin persona replaced the requested identity. */
  fallbackReason?: PrimaryAgentFallbackReason;
};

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
 * - legacy ids (`plan`/`goal`/`chat`) normalize to the builtin `agent` before
 *   matching, so a stored legacy reference never outranks a real definition;
 * - a canonical id wins, then a catalog-listed alias, so every listed
 *   reference resolves to exactly one definition;
 * - on a healthy catalog the builtin row is matched like any other row, so a
 *   user file that shadows `agent` supplies the persona;
 * - an absent catalog (`unavailable`) and an id no row answers (`missing`)
 *   both fall back to the builtin id and the explicit builtin persona text,
 *   and neither ever returns a blank prompt.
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
  const matched =
    catalog.agents.find((agent) => agent.id === requested) ??
    catalog.agents.find((agent) => (agent.aliases ?? []).includes(requested));
  if (!matched) return fallback("missing");
  return {
    agentId: matched.id,
    primaryAgentPrompt: matched.prompt.trim() || BUILTIN_PRIMARY_AGENT_PROMPT,
  };
}
