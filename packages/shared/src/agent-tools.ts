/**
 * Agent identity helpers and ordinary-tool resolution: id grammar, display
 * name, enablement, tool-name sets (`"*"` expansion excludes delegation and
 * position-bound tools), and the defensive numeric bounds the parser
 * materializes. No document parsing or topology here.
 */
import type { AgentCatalog, AgentDefinition } from "./agent-definition-types.js";

/** Builtin instance ids. Only `default` and `general` ship as builtins. */
export const BUILTIN_DEFAULT_AGENT_ID = "default" as const;
export const BUILTIN_GENERAL_AGENT_ID = "general" as const;

/**
 * Builtin default persona text: the single fallback prompt a launch uses
 * when the catalog has no usable definition for the requested identity.
 * Every entrypoint (Desktop, headless Host, RACP) resolves the fallback
 * from this one constant; the host carries the same literal in
 * `crates/host-core/src/agents.rs` so a host-side resolve needs no TS call,
 * and `agent-definition.test.ts` pins the two copies together.
 */
export const BUILTIN_DEFAULT_AGENT_PROMPT =
  "You are PI-Desktop, a coding agent. Answer in the user's language. Be concise, direct, and actionable.";

/**
 * Canonical agent id grammar:
 * lowercase ASCII letters, digits, and hyphens, starting with a letter or
 * digit, at most 64 chars. Declared, never derived from name or file name.
 */
export const AGENT_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;

export const MAX_AGENTS = 64;
export const MAX_AGENT_BYTES = 32 * 1024;

/**
 * Legacy session-mode words stay reserved as ids: stored references fold
 * them onto the builtin `default` (`normalizeAgentId`), so a definition
 * could never be addressed by one. Display names are unrestricted.
 */
const RESERVED_AGENT_IDS = new Set(["plan", "goal", "chat"]);

export function isValidAgentId(id: string): boolean {
  return AGENT_ID_PATTERN.test(id) && !RESERVED_AGENT_IDS.has(id);
}

/** Display name for a definition: its `name`, or the id when blank. */
export function agentDisplayName(definition: Pick<AgentDefinition, "id" | "name">): string {
  return definition.name.trim() || definition.id;
}

/** Only an explicit `false` disables; absent means enabled. */
export function isAgentEnabled(agent: Pick<AgentDefinition, "enabled">): boolean {
  return agent.enabled !== false;
}

/**
 * The definitions available in the current project. Availability is the
 * only listing rule: the user may start a session from any enabled agent,
 * and delegation candidacy is computed separately from organization.
 */
export function availableAgents(
  catalog: Pick<AgentCatalog, "agents"> | undefined,
): AgentDefinition[] {
  return (catalog?.agents ?? []).filter(isAgentEnabled);
}

/** Delegation lifecycle tools, derived from organization — never selected. */
export const AGENT_DELEGATION_TOOLS: readonly string[] = [
  "Task",
  "TaskWait",
  "TaskList",
  "TaskStop",
  "TaskSteer",
];

/**
 * Tools that are never ordinary work tools: delegation plus tools bound to
 * a running position (mode switches, user ask, runtime search/context
 * mutation). `"*"` excludes them, and an explicit list naming one is
 * stripped at resolve time; the runtime grants them from position, not
 * from the definition.
 */
export const AGENT_NON_ORDINARY_TOOLS: readonly string[] = [
  ...AGENT_DELEGATION_TOOLS,
  "EnterPlanMode",
  "EnterGoalMode",
  "TodoWrite",
  "asktool",
  "new_context",
  "ToolSearch",
  // Runtime-owned, main-session only: granted by position when the
  // main self-handoff trigger is enabled, never by a definition's tool
  // selection, so a delegate can never inherit it through `"*"` or an
  // explicit list.
  "MainHandoff",
];

/**
 * Resolve a definition's ordinary tools against the environment's offered
 * tool names. `"*"` expands to the offered set minus non-ordinary tools;
 * an explicit list is kept as declared (the runtime still checks each name
 * exists). Non-ordinary names and `excludedToolNames` are always removed.
 */
export function resolveAgentToolNames(
  definition: Pick<AgentDefinition, "tools">,
  environmentToolNames: readonly string[],
  options?: { excludedToolNames?: readonly string[] },
): string[] {
  const excluded = new Set<string>([
    ...AGENT_NON_ORDINARY_TOOLS,
    ...(options?.excludedToolNames ?? []),
  ]);
  const source = definition.tools === "*" ? environmentToolNames : definition.tools;
  const resolved: string[] = [];
  for (const name of source) {
    if (excluded.has(name) || resolved.includes(name)) continue;
    resolved.push(name);
  }
  return resolved;
}

/** Compact `tools:` label for catalogs and diagnostics. */
export function agentToolsLabel(definition: Pick<AgentDefinition, "tools">): string {
  return definition.tools === "*" ? "*" : definition.tools.join(", ") || "none";
}

/** Defensive bounds mirrored from the former subagent parser. */
export const MAX_AGENT_MAX_TOKENS = 200_000;
export const MIN_AGENT_MAX_TOKENS = 1;
export const DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS = 300;
export const MIN_AGENT_IDLE_TIMEOUT_SECONDS = 10;
export const MAX_AGENT_IDLE_TIMEOUT_SECONDS = 21_600;
export const DEFAULT_AGENT_MAX_DURATION_SECONDS = 21_600;
export const MIN_AGENT_MAX_DURATION_SECONDS = 60;
export const MAX_AGENT_MAX_DURATION_SECONDS = 21_600;
