/**
 * Main-session auto self-handoff: the primary session rolling its own model
 * context over, on the user's configured threshold, without ending the turn
 * or the session.
 *
 * This is deliberately NOT summary compaction (retired for the main session)
 * and is the main-session twin of the delegate self-handoff in
 * `subagent-handoff.ts`: when the effective context — system prompt, tool
 * schemas, and the currently installed messages, exactly as the hard-limit
 * gate estimates them — reaches the configured threshold at a safe
 * turn/step boundary, the runtime transiently asks the model for a handoff
 * while it still has the full context. The model answers with one
 * free-form `MainHandoff` submission; at the next safe boundary the runtime
 * installs a deterministic message-flow rebuild checkpoint
 * (`strategy: "task_flow"`, `rebuildMode: "message_flow"`) whose retained
 * tail is the generic message-flow projection of the raw transcript plus
 * exactly the latest handoff injection, and the same run continues on that
 * context — same task, delegations, and resources, no restart. The user
 * can undo it like any manual rebuild; the threshold is opt-in, so absent
 * settings keep the pre-feature behavior (run to the hard limit, then stop
 * with an actionable error) and no `MainHandoff` tool exists at all.
 *
 * Shape is one setting, mirroring the subagent rows:
 * - `kind: "context-tokens"` — hand off at or above N estimated tokens.
 * - `kind: "context-percent"` — hand off at or above N percent of the
 *   effective model's full context window (not of the derived hard limit).
 * - `kind: "off"` — no automatic handoff (the product default).
 *
 * Canonical stored units: tokens for `context-tokens`, whole percent for
 * `context-percent`. Only the settings UI converts tokens to the k-token
 * figure a person edits; percent is edited as-is. The conversions and the
 * threshold arithmetic live here so the runtime, the renderer, and the
 * settings validators cannot drift apart.
 */

import {
  sanitizeDelegationHandoffActivityTiming,
  type DelegationHandoffActivityTiming,
} from "./handoff-activity.js";

/** `context-tokens` is an occupancy estimate, so the floor stays coarse. */
export const MIN_MAIN_HANDOFF_TOKENS = 1_000;
export const MAX_MAIN_HANDOFF_TOKENS = 1_000_000;
/**
 * Remembered default when the token kind is selected: 200k tokens, the same
 * figure the subagent rows use.
 */
export const DEFAULT_MAIN_HANDOFF_TOKENS = 200_000;
/** The settings UI edits token thresholds in thousands of tokens. */
export const MAIN_HANDOFF_TOKENS_PER_K = 1_000;

/** Percent thresholds are whole percents of the full model window. */
export const MIN_MAIN_HANDOFF_PERCENT = 1;
export const MAX_MAIN_HANDOFF_PERCENT = 100;
/**
 * Remembered default when the percent kind is selected: 80% of the full
 * window. On the common 128k-class windows the derived hard limit sits near
 * 87% of the window, so 80% fires just before the old 90%-of-hard trigger
 * would have, with margin for one turn of growth; on million-token windows
 * (hard limit near 95%) it still leaves a fifth of the window unused rather
 * than riding the guard. A percent above the hard limit for a small window
 * simply never fires — the hard-limit error remains the guard there.
 */
export const DEFAULT_MAIN_HANDOFF_PERCENT = 80;

/**
 * Window assumed when the effective model reports none (or zero): the same
 * 128k fallback `contextBudgetLimitsFor` applies in the agent runtime, so
 * the percent denominator and the hard-limit numerator agree.
 */
export const DEFAULT_MAIN_CONTEXT_WINDOW = 128_000;

/** The single selectable main-session auto self-handoff trigger. */
export type MainSelfHandoffKind = "off" | "context-tokens" | "context-percent";

/** Canonical stored shape. `off` carries no value; every other kind requires one. */
export type MainSelfHandoffSettings = {
  kind: MainSelfHandoffKind;
  value?: number;
};

/** Canonical with every default applied. */
export type ResolvedMainSelfHandoffSettings = {
  kind: MainSelfHandoffKind;
  value?: number;
};

/** Product default: auto self-handoff off (opt-in). */
export const DEFAULT_MAIN_SELF_HANDOFF_SETTINGS: MainSelfHandoffSettings = {
  kind: "off",
};

function clampInt(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, Math.floor(value)));
}

function isMainSelfHandoffKind(value: unknown): value is MainSelfHandoffKind {
  return value === "off" || value === "context-tokens" || value === "context-percent";
}

/** Per-kind default used when a kind is selected without a value. */
export function defaultMainSelfHandoffValue(
  kind: MainSelfHandoffKind,
): number | undefined {
  if (kind === "context-tokens") return DEFAULT_MAIN_HANDOFF_TOKENS;
  if (kind === "context-percent") return DEFAULT_MAIN_HANDOFF_PERCENT;
  return undefined;
}

/** Bounds for one kind: `[min, max]` in that kind's stored unit. */
export function mainSelfHandoffBounds(
  kind: MainSelfHandoffKind,
): readonly [number, number] | null {
  if (kind === "context-tokens") {
    return [MIN_MAIN_HANDOFF_TOKENS, MAX_MAIN_HANDOFF_TOKENS] as const;
  }
  if (kind === "context-percent") {
    return [MIN_MAIN_HANDOFF_PERCENT, MAX_MAIN_HANDOFF_PERCENT] as const;
  }
  return null;
}

function clampHandoffValue(kind: MainSelfHandoffKind, value: number): number {
  const bounds = mainSelfHandoffBounds(kind);
  if (!bounds) return DEFAULT_MAIN_HANDOFF_TOKENS;
  return clampInt(value, bounds[0], bounds[1]);
}

/**
 * Apply defaults and bounds to a stored or incoming section.
 *
 * Anything that is not a well-shaped enabled kind — absent, `null`, an
 * unknown shape, a mistyped value, or a non-positive number — resolves to
 * `off`: an automatic rebuild the user never asked for is the costly
 * surprise, while a disabled one only costs the feature. A kind selected
 * with no value at all takes its remembered default (the settings UI always
 * writes a value; this covers hand-edited or legacy documents). Out-of-range
 * positive values clamp into the kind's bounds, matching the subagent rows.
 */
export function normalizeMainSelfHandoffSettings(
  input?: MainSelfHandoffSettings | null,
): ResolvedMainSelfHandoffSettings {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { kind: "off" };
  }
  const candidate = input as Record<string, unknown>;
  if (!isMainSelfHandoffKind(candidate.kind)) return { kind: "off" };
  if (candidate.kind === "off") return { kind: "off" };
  const value = candidate.value;
  if (value === undefined) {
    const fallback = defaultMainSelfHandoffValue(candidate.kind);
    return {
      kind: candidate.kind,
      value: clampHandoffValue(candidate.kind, fallback ?? 0),
    };
  }
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return { kind: candidate.kind, value: clampHandoffValue(candidate.kind, value) };
  }
  return { kind: "off" };
}

/**
 * Shape check for a stored or incoming section (settings writes, IPC).
 *
 * Types only: range clamping stays with the normalizer, so a write that is
 * merely out of range still lands and reads back clamped, while a value of
 * the wrong type is rejected at the boundary.
 */
export function isMainSelfHandoffSettings(
  value: unknown,
): value is MainSelfHandoffSettings {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (!isMainSelfHandoffKind(candidate.kind)) return false;
  if (candidate.kind === "off") return candidate.value === undefined;
  if (candidate.value !== undefined) {
    if (typeof candidate.value !== "number" || !Number.isFinite(candidate.value)) {
      return false;
    }
  }
  return true;
}

/** Whether the section enables either automatic trigger. */
export function mainSelfHandoffEnabled(
  settings: Pick<MainSelfHandoffSettings, "kind"> | null | undefined,
): boolean {
  return settings?.kind !== undefined && settings.kind !== "off";
}

/** Stored tokens → the k-token figure the settings UI edits. */
export function mainHandoffTokensToKTokens(tokens: number): number {
  return tokens / MAIN_HANDOFF_TOKENS_PER_K;
}

/** The k-token figure the settings UI edits → stored tokens. */
export function mainHandoffKTokensToTokens(kTokens: number): number {
  return Math.round(kTokens * MAIN_HANDOFF_TOKENS_PER_K);
}

/**
 * The window a percent threshold divides: the model's own `contextWindow`,
 * rounded like `contextBudgetLimitsFor`, with the shared 128k fallback when
 * the model reports none or zero. Deliberately the FULL window, not the
 * derived hard limit — the setting means "share of the model's window".
 */
export function resolveMainSelfHandoffContextWindow(model: {
  contextWindow?: number;
}): number {
  const reported = model.contextWindow;
  if (typeof reported === "number" && Number.isFinite(reported) && reported > 0) {
    return Math.max(1, Math.round(reported));
  }
  return DEFAULT_MAIN_CONTEXT_WINDOW;
}

/**
 * The token threshold a resolved setting fires at for one model window, or
 * `null` when off.
 *
 * Percent conversion rounds UP (`ceil`): a context of exactly N% has
 * `tokens === ceil(window * N / 100)` on windows that divide evenly, and on
 * windows that do not, the first firing count is the smallest whole token
 * count that is genuinely at least N% of the window. Firing is
 * `tokens >= threshold` at the evaluating boundary, so the boundary count
 * itself fires and one token below it does not.
 */
export function mainSelfHandoffThresholdTokens(
  settings: MainSelfHandoffSettings | null | undefined,
  model: { contextWindow?: number },
): number | null {
  const resolved = normalizeMainSelfHandoffSettings(settings);
  if (resolved.kind === "off" || resolved.value === undefined) return null;
  if (resolved.kind === "context-tokens") return resolved.value;
  const window = resolveMainSelfHandoffContextWindow(model);
  return Math.max(1, Math.ceil((window * resolved.value) / 100));
}

/**
 * The durable record one installed main-session handoff rides in its
 * checkpoint's opaque `details` — the same verbatim-persisted home the
 * checkpoint generation and rebuild mode already use, so no record schema
 * changes (`details: Option<Value>` on the host) and older hosts simply
 * carry identity they do not read.
 *
 * Identity only: `generation` + `version`, never the handoff body. The
 * injection text already lives exactly once in the checkpoint's retained
 * tail (and, as ordinary assistant prose, in the raw transcript a later
 * rebuild reprojects). It is never authority — a rebuild always reads the
 * retained tail, never this record — so duplicating the body here would
 * only double durable text and invite a hostile or stale copy to be
 * trusted. The record's one production job is seeding the generation
 * count after a restart.
 *
 * Backwards compatibility: version 1 records written before this shape
 * carried a `text` field. The parser below still accepts those records
 * (and ignores the text); new writers omit it. An older app reading a new
 * record may fail to recognize it and restart its generation count at 1 —
 * the retained tail, and therefore the replayed context, is unaffected.
 */
export type MainHandoffCheckpointDetails = {
  version: 1;
  /** 1-based count of installed main handoffs in this session. */
  generation: number;
  /**
   * Lightweight generation timing of the send that produced this install,
   * with the frozen trigger evidence it actually ran under — the same
   * optional shape a delegate checkpoint persists as `handoffActivity`.
   * Display metadata only: absent on records written before it existed,
   * and a corrupt value never invalidates the identity above.
   */
  handoffActivity?: DelegationHandoffActivityTiming;
};

/**
 * Read the durable handoff record from a checkpoint's `details`, or
 * `undefined` for any checkpoint that is not a main self-handoff install.
 * Returns the identity (`version` + `generation`) plus, when valid, the
 * salvaged optional `handoffActivity` display record; a legacy record's
 * `text`, when present, is accepted and deliberately not returned. A
 * corrupt `handoffActivity` degrades to identity-only and never rejects
 * the record.
 * Structural validation only: `details` comes back from the host as opaque
 * JSON, and a malformed value must never seed a generation count.
 */
export function mainHandoffCheckpointDetails(
  details: unknown,
): MainHandoffCheckpointDetails | undefined {
  const value = (details as { mainHandoff?: unknown } | null | undefined)
    ?.mainHandoff;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const candidate = value as Record<string, unknown>;
  if (
    candidate.version !== 1 ||
    // A generation is a count: fractional or beyond-safe-integer values
    // are malformed records, never rounded into a plausible one.
    typeof candidate.generation !== "number" ||
    !Number.isSafeInteger(candidate.generation) ||
    candidate.generation < 1
  ) {
    return undefined;
  }
  // A legacy `text`, when present, keeps the old shape's validation — a
  // non-string or blank body is a malformed record, not a new-shape one.
  // Its content is never returned or trusted either way.
  if (
    candidate.text !== undefined &&
    (typeof candidate.text !== "string" || candidate.text.trim().length === 0)
  ) {
    return undefined;
  }
  // `handoffActivity` is display metadata, never identity or restore
  // authority: it is salvaged per-field and a corrupt record degrades to
  // identity-only (never returned as-is, never rejecting the record).
  const handoffActivity = sanitizeDelegationHandoffActivityTiming(
    candidate.handoffActivity,
  );
  return {
    version: 1,
    generation: candidate.generation,
    ...(handoffActivity ? { handoffActivity } : {}),
  };
}
