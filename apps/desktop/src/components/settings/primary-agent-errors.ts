/**
 * Localized wording for Primary-agent failures.
 *
 * The host reports a failed registry operation as `PRIMARY_AGENT_INVALID:
 * <reason>` (surfaced by the IPC wrapper as the error message). Those reason
 * strings are internal English diagnostics, not user copy: toasting them raw
 * leaks an internal prefix into the UI. This module maps the reasons the host
 * actually emits onto catalog keys and falls back to one localized generic
 * sentence, so no raw internal text ever reaches a toast.
 *
 * The reason texts are matched loosely (the host rewording a sentence must not
 * turn a "enter a name" into a generic failure) and are pinned by
 * `test/primary-agent-errors.test.mjs` against the strings in
 * `crates/host-core/src/user_primary_agents.rs`.
 */
export type PrimaryAgentTranslate = (
  key: string,
  values?: Record<string, unknown>,
) => string;

const REASON_PREFIX = "PRIMARY_AGENT_INVALID:";

type Reason = {
  match: RegExp;
  key: string;
  /** Values the copy needs; null means "cannot word this one, use fallbackKey". */
  values?: (message: string) => Record<string, unknown> | null;
  /** Copy for a match whose `values` returned null; defaults to `key`. */
  fallbackKey?: string;
};

/** Internal reasons, matched in order; the first hit wins. */
const REASONS: readonly Reason[] = [
  {
    // "a primary agent with id "x" already exists in this scope" and
    // "a name or id is required" both need the same "this agent exists" answer.
    match: /already exists/i,
    key: "primaryAgent.errorDuplicate",
    values: (message) => {
      const name = message.match(/(?:named|with name)\s+"([^"]+)"/i)?.[1];
      if (name) return { name };
      // The host names the id, which the user chose through the file name.
      const id = message.match(/with id\s+"([^"]+)"/i)?.[1];
      return id ? { name: id } : null;
    },
    // A file-level collision the host reports without any name to show.
    fallbackKey: "primaryAgent.errorExists",
  },
  { match: /at most\s+\d+\s+primary agents/i, key: "primaryAgent.errorLimit" },
  { match: /prompt is required/i, key: "primaryAgent.errorPromptRequired" },
  {
    match: /project ?path is required|project scope needs project ?path/i,
    key: "primaryAgent.errorProjectRequired",
  },
  { match: /document exceeds/i, key: "primaryAgent.errorTooLarge" },
  {
    match: /created agent was not found|(?:agent|primary agent) not found/i,
    key: "primaryAgent.errorNotFound",
  },
  {
    // "id \"x\" is not usable…", "id \"x\" is a legacy session mode…",
    // "no free id for this primary agent name", "a name or id is required",
    // "id is required".
    match:
      /not usable|legacy session mode|no free id|name or id is required|id is required/i,
    key: "primaryAgent.errorNameRequired",
  },
];

export function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : "";
}

/** True when the error carries a host-side primary Agent validation failure. */
export function isPrimaryAgentFailure(error: unknown): boolean {
  return messageOf(error).includes(REASON_PREFIX);
}

/**
 * Localized sentence for a failed Primary-agent operation. Never returns the
 * internal prefix or an untranslated English reason: an unrecognized failure
 * becomes the catalog's generic sentence.
 */
export function primaryAgentErrorMessage(
  error: unknown,
  t: PrimaryAgentTranslate,
): string {
  const message = messageOf(error).replace(REASON_PREFIX, "").trim();
  for (const reason of REASONS) {
    if (!reason.match.test(message)) continue;
    const values = reason.values?.(message);
    if (values) return t(reason.key, values);
    return t(reason.fallbackKey ?? reason.key);
  }
  return t("primaryAgent.errorGeneric");
}
