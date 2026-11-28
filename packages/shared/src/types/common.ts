/** Shared public types grouped by the owning application domain. */

/**
 * Identity of the primary Agent persona a session runs under.
 *
 * The open harness is the same for every session; only this user-owned
 * prompt identity varies. The builtin default id is `'agent'`.
 */
export type PrimaryAgentId = string;

/** Builtin default primary Agent id. Legacy plan/goal/chat sessions map here. */
export const DEFAULT_PRIMARY_AGENT_ID = "agent" as const;

/**
 * @deprecated Legacy 3-value session mode. Plan and Goal were removed as
 * product concepts; every legacy value now means the ordinary Agent
 * (`'agent'`). Kept as a string alias so existing imports keep compiling
 * while call sites migrate to {@link PrimaryAgentId}.
 */
export type Mode = string;

/** Legacy mode values that map onto the ordinary Agent identity. */
const LEGACY_AGENT_MODES = new Set(["agent", "plan", "goal", "chat"]);

/**
 * Normalize a persisted or scheduled agent identity at compatibility
 * boundaries. Legacy `plan`/`goal`/`chat` values (and anything non-string)
 * resolve to the ordinary Agent fallback; any other non-empty string is a
 * user-defined primary Agent id and passes through unchanged.
 */
export function normalizeAgentId(value: unknown, fallback: PrimaryAgentId = DEFAULT_PRIMARY_AGENT_ID): PrimaryAgentId {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (LEGACY_AGENT_MODES.has(trimmed)) return DEFAULT_PRIMARY_AGENT_ID;
  return trimmed;
}

/**
 * @deprecated Use {@link normalizeAgentId}. Maps legacy plan/goal/chat
 * values to `'agent'` and passes any other non-empty string through.
 */
export function normalizeMode(value: unknown, fallback: Mode = DEFAULT_PRIMARY_AGENT_ID): Mode {
  return normalizeAgentId(value, fallback);
}
