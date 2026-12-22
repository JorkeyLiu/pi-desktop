/**
 * Builtin definitions and root/session launch resolution: the shipped
 * `default`/`general` rows, the initial organization (`general` answers to
 * `default`), and resolving a requested agent id against a catalog with
 * catalog fallback semantics (never by display name, never blank).
 */
import { normalizeAgentId } from "./types/common.js";
import {
  BUILTIN_DEFAULT_AGENT_ID,
  BUILTIN_DEFAULT_AGENT_PROMPT,
  BUILTIN_GENERAL_AGENT_ID,
  isAgentEnabled,
} from "./agent-tools.js";
import { parseAgentDefinition } from "./agent-definition-parse.js";
import type {
  AgentCatalog,
  AgentDefinition,
  AgentOrganization,
} from "./agent-definition-types.js";

/** The builtin `default` definition: the ambient, full-ordinary-tools agent. */
export const BUILTIN_DEFAULT_AGENT: AgentDefinition = {
  id: BUILTIN_DEFAULT_AGENT_ID,
  name: "Default",
  description: "The default PI-Desktop agent.",
  prompt: BUILTIN_DEFAULT_AGENT_PROMPT,
  tools: "*",
  scope: "builtin",
};

/** The shipped builtin `general` as a definition document. */
export const BUILTIN_GENERAL_AGENT_DOCUMENT = `---
id: general
name: General
description: A general-purpose agent.
tools: "*"
---

You are a general-purpose agent. Do the work your current assignment names,
read the files you will rely on or change first, keep changes scoped to the
assignment, and run the validation it names.
`;

/** Builtin definitions, parsed from the one shipped document. */
export function builtinAgentDefinitions(): AgentDefinition[] {
  const parsed = parseAgentDefinition(BUILTIN_GENERAL_AGENT_DOCUMENT);
  const general: AgentDefinition[] = parsed.ok
    ? [{ ...parsed.definition, scope: "builtin" }]
    : [];
  return [BUILTIN_DEFAULT_AGENT, ...general];
}

/**
 * The organization shipped with the builtins: `general` answers to
 * `default`, preserving the former ordinary root-to-general delegation.
 * An explicitly saved empty organization replaces this entirely.
 */
export const BUILTIN_AGENT_ORGANIZATION: AgentOrganization = {
  parents: { [BUILTIN_GENERAL_AGENT_ID]: BUILTIN_DEFAULT_AGENT_ID },
};

/**
 * The catalog both launch entries degrade to when the host catalog cannot
 * be read at all (RPC failure or malformed answer): the builtin
 * definitions with an EMPTY organization. Reviving the shipped builtin
 * organization is reserved for "no organization file exists", which the
 * Rust host answers authoritatively; a read failure must never invent
 * delegation edges the user may not have.
 */
export function degradedAgentCatalog(): AgentCatalog {
  return {
    agents: builtinAgentDefinitions(),
    organization: { parents: {} },
    diagnostics: [{ message: "agent catalog unavailable; using the builtin agents" }],
  };
}

export type AgentLaunchFallbackReason = "missing" | "disabled" | "unavailable";

/** The agent a root session launches with, resolved from the catalog. */
export type AgentLaunchResolution = {
  agentId: string;
  definition: AgentDefinition;
  /** Explicit persona prompt: never blank. */
  prompt: string;
  fallbackReason?: AgentLaunchFallbackReason;
};

/**
 * Resolve the root-launch agent against the unified catalog, preserving
 * the primary seam's semantics: legacy stored ids fold to `default`, only
 * the declared `id` matches (never a display or file name), a disabled or
 * missing definition falls back to the builtin `default`, and the prompt
 * is never blank. A user/project definition shadowing `default` supplies
 * the fallback definition when it is the enabled resolved row.
 */
export function resolveAgentLaunch(
  catalog: Pick<AgentCatalog, "agents"> | undefined,
  requestedId: string,
): AgentLaunchResolution {
  const requested = normalizeAgentId(requestedId);
  const builtinRow = catalog?.agents.find(
    (agent) => agent.id === BUILTIN_DEFAULT_AGENT_ID && isAgentEnabled(agent),
  );
  const fallbackDefinition = builtinRow ?? BUILTIN_DEFAULT_AGENT;
  const fallback = (fallbackReason: AgentLaunchFallbackReason): AgentLaunchResolution => ({
    agentId: BUILTIN_DEFAULT_AGENT_ID,
    definition: fallbackDefinition,
    prompt: fallbackDefinition.prompt.trim() || BUILTIN_DEFAULT_AGENT_PROMPT,
    fallbackReason,
  });
  if (!catalog) return fallback("unavailable");
  const matched = catalog.agents.find((agent) => agent.id === requested);
  if (!matched) return fallback("missing");
  if (matched.enabled === false) return fallback("disabled");
  return {
    agentId: matched.id,
    definition: matched,
    prompt: matched.prompt.trim() || BUILTIN_DEFAULT_AGENT_PROMPT,
  };
}
