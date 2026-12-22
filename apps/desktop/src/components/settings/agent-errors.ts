/**
 * Localized wording for unified agent failures.
 *
 * The host reports a failed registry operation with an internal reason
 * string; those reasons are diagnostics, not user copy. This module maps the
 * known reason shapes onto catalog keys and falls back to one localized
 * generic sentence, so no raw internal text ever reaches a toast. Unknown
 * failures keep their raw message only when they carry no known internal
 * prefix — the same rule as the other capability pages.
 */
export type AgentTranslate = (
  key: string,
  values?: Record<string, unknown>,
) => string;

type Reason = {
  match: RegExp;
  key: string;
  values?: (message: string) => Record<string, unknown> | null;
  fallbackKey?: string;
};

/** Internal reasons, matched in order; the first hit wins. */
const REASONS: readonly Reason[] = [
  {
    match: /already exists/i,
    key: "primaryAgent.errorDuplicate",
    values: (message) => {
      const name = message.match(/(?:named|with name)\s+"([^"]+)"/i)?.[1];
      if (name) return { name };
      const id = message.match(/with id\s+"([^"]+)"/i)?.[1];
      return id ? { name: id } : null;
    },
    fallbackKey: "primaryAgent.errorExists",
  },
  { match: /at most\s+\d+\s+(?:primary\s+)?agents/i, key: "primaryAgent.errorLimit" },
  { match: /prompt is required|body is empty/i, key: "primaryAgent.errorPromptRequired" },
  {
    match: /project ?path is required|project scope needs project ?path/i,
    key: "primaryAgent.errorProjectRequired",
  },
  { match: /document exceeds|too large/i, key: "primaryAgent.errorTooLarge" },
  {
    match: /created agent was not found|(?:agent|primary agent) not found/i,
    key: "primaryAgent.errorNotFound",
  },
  {
    match: /cycl|self[- ]parent|own parent/i,
    key: "agent.organizationCycle",
  },
  {
    match: /not usable|legacy session mode|no free id|name or id is required|id is required|invalid (?:agent )?id/i,
    key: "primaryAgent.errorNameRequired",
  },
];

export function agentMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  const message = (error as { message?: unknown } | null)?.message;
  return typeof message === "string" ? message : "";
}

/**
 * Localized sentence for a failed agent operation. Never returns an internal
 * prefix or an untranslated English reason: an unrecognized failure becomes
 * the catalog's generic sentence.
 */
export function agentErrorMessage(
  error: unknown,
  t: AgentTranslate,
): string {
  const raw = agentMessageOf(error);
  const message = raw
    .replace(/^[A-Z][A-Z0-9_]*_INVALID:\s*/, "")
    .replace(/^[A-Z][A-Z0-9_]*:\s*/, "")
    .trim();
  for (const reason of REASONS) {
    if (!reason.match.test(message)) continue;
    const values = reason.values?.(message);
    if (values) return t(reason.key, values);
    return t(reason.fallbackKey ?? reason.key);
  }
  return t("primaryAgent.errorGeneric");
}
