import type {
  SessionDeleteMessageOptionsResult,
  SessionDeleteMessagesScope,
} from "@pi-desktop/shared";

/** Canonical display/delete order for the scopes the host may offer. */
const SCOPE_ORDER: SessionDeleteMessagesScope[] = ["revision", "turn", "after"];

/**
 * Validate the host's delete-options answer before the transcript acts on
 * it. Anything malformed — a foreign session/message, an unknown or repeated
 * scope, a missing always-present `turn`, or a revision scope without a
 * coherent host-resolved active revision — returns `null` so the caller can
 * fail observably instead of guessing scopes locally.
 */
export function parseDeleteMessageOptions(
  value: unknown,
  sessionId: string,
  messageId: string,
): SessionDeleteMessageOptionsResult | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  if (record.ok !== true) return null;
  if (record.sessionId !== sessionId || record.messageId !== messageId) return null;
  if (!Array.isArray(record.scopes) || record.scopes.length === 0) return null;
  const offered = new Set<string>();
  for (const scope of record.scopes) {
    if (typeof scope !== "string" || !SCOPE_ORDER.includes(scope as SessionDeleteMessagesScope)) {
      return null;
    }
    if (offered.has(scope)) return null;
    offered.add(scope);
  }
  if (!offered.has("turn")) return null;
  const revisionCount = record.revisionCount;
  const activeRevision = record.activeRevision;
  if (typeof revisionCount !== "number" || !Number.isSafeInteger(revisionCount) || revisionCount < 1) {
    return null;
  }
  if (typeof activeRevision !== "number" || !Number.isSafeInteger(activeRevision) || activeRevision < 1) {
    return null;
  }
  if (offered.has("revision") && (revisionCount < 2 || activeRevision > revisionCount)) {
    return null;
  }
  return {
    ok: true,
    sessionId,
    messageId,
    scopes: SCOPE_ORDER.filter((scope) => offered.has(scope)),
    revisionCount,
    activeRevision,
  };
}
