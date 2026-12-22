/**
 * Unified agent definitions and organization — entry compat barrel.
 *
 * Implementation lives in responsibility-sized siblings, re-exported here
 * unchanged so existing import paths keep working:
 *
 * - `./agent-definition-types.js` — contract types + `agents.*` RPC surface
 * - `./agent-tools.js` — id grammar, enablement, ordinary-tool resolution
 * - `./agent-definition-parse.js` — document parsing
 * - `./agent-organization.js` — parent-forest validation and descendants
 * - `./agent-launch.js` — builtins + launch resolution
 *
 * Contract summary: one `AgentDefinition` shape for every agent; `id` is
 * stable machine identity and `name` is display-only; `tools` selects
 * ordinary tools only (`"*"` | explicit list | `[]`); delegation and its
 * candidacy derive from the separate single-parent `AgentOrganization`
 * forest, never from definition fields; permissions are the environment's
 * effective session value. Provenance follows the primary-catalog seam
 * (`~/.agents/agents`, `<project>/.agents/agents`). Nothing here reads or
 * writes user files. Old primary/subagent exports stay until their
 * consumers migrate (see ADR 0354); no permanent compatibility layer.
 */
export * from "./agent-definition-types.js";
export * from "./agent-tools.js";
export * from "./agent-definition-parse.js";
export * from "./agent-organization.js";
export * from "./agent-launch.js";
