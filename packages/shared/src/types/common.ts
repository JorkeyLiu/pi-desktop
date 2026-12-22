/** Shared public types grouped by the owning application domain. */

/**
 * Stable machine identity of an agent definition: the session's `agent_id`
 * and every stored reference to a definition use this one type. The open
 * harness is the same for every session; only the selected agent varies.
 * The builtin instance id is `default`; `agent` is an ordinary user
 * definition id, never an alias of the builtin.
 */
export type AgentId = string;

/** Builtin default agent instance id: one product identity, separate from `agent`, which is an ordinary user definition id. */
export const DEFAULT_AGENT_ID = "default" as const;

/**
 * Legacy 3-value session mode alias. Plan and Goal were removed as product
 * concepts; every legacy value now means the builtin default instance.
 * Kept as a string alias so stored legacy payloads keep parsing while
 * call sites migrate to {@link AgentId}.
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
export function normalizeAgentId(value: unknown, fallback: AgentId = DEFAULT_AGENT_ID): AgentId {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!trimmed) return fallback;
  if (LEGACY_AGENT_MODES.has(trimmed)) return DEFAULT_AGENT_ID;
  return trimmed;
}

/**
 * @deprecated Use {@link normalizeAgentId}. Maps the legacy mode words
 * plan/goal/chat to the builtin default instance and passes any other
 * non-empty string through.
 *
 * Retained deliberately for persisted-storage folding at session launch
 * (stored legacy `mode` values collapse to the primary agent id). That is
 * a storage-compat fold over old rows, not a second definition track:
 * runtime identity always comes from the resolved agent definition.
 */
export function normalizeMode(value: unknown, fallback: Mode = DEFAULT_AGENT_ID): Mode {
  return normalizeAgentId(value, fallback);
}
