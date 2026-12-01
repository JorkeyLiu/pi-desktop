/** Shared public types grouped by the owning application domain. */

/**
 * Identity of the primary Agent persona a session runs under.
 *
 * The open harness is the same for every session; only this user-owned
 * prompt identity varies. Agent is the product type; the builtin *instance*
 * of that type is `default`, whose visible name is "Default".
 */
export type PrimaryAgentId = string;

/**
 * Builtin default primary Agent instance id: one product identity, separate
 * from `agent`, which is the Agent type and an ordinary user definition id.
 */
export const DEFAULT_PRIMARY_AGENT_ID = "default" as const;

/**
 * @deprecated Legacy 3-value session mode. Plan and Goal were removed as
 * product concepts; every legacy value now means the Agent type, whose
 * builtin instance is `default`. Kept as a string alias so existing imports
 * keep compiling while call sites migrate to {@link PrimaryAgentId}.
 */
export type Mode = string;

/**
 * Legacy session-mode words. Plan and Goal were removed as product concepts,
 * so these stored values resolve to the builtin default instance. `agent` is
 * deliberately absent: it names the Agent type, and after the builtin id
 * became `default` it is an ordinary user definition id that normalization
 * must never rewrite.
 */
const LEGACY_AGENT_MODES = new Set(["plan", "goal", "chat"]);

/**
 * Normalize a persisted or scheduled primary Agent identity at compatibility
 * boundaries. Legacy `plan`/`goal`/`chat` values (and anything non-string)
 * resolve to the builtin default instance; any other non-empty string is a
 * user-defined primary Agent id and passes through unchanged — including
 * `agent`, which is an ordinary user id, not an alias of the builtin.
 */
export function normalizeAgentId(value: unknown, fallback: PrimaryAgentId = DEFAULT_PRIMARY_AGENT_ID): PrimaryAgentId {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (LEGACY_AGENT_MODES.has(trimmed)) return DEFAULT_PRIMARY_AGENT_ID;
  return trimmed;
}

/**
 * @deprecated Use {@link normalizeAgentId}. Maps the legacy mode words
 * plan/goal/chat to the builtin default instance and passes any other
 * non-empty string through.
 */
export function normalizeMode(value: unknown, fallback: Mode = DEFAULT_PRIMARY_AGENT_ID): Mode {
  return normalizeAgentId(value, fallback);
}
