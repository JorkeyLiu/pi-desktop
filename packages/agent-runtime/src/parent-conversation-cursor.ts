/**
 * Opaque continuation cursors for `ReadParentConversation` (formatVersion 2).
 *
 * A cursor is a small versioned base64url token binding three things: the
 * issuing tool instance (a fresh run nonce per `Task` run, so a resume that
 * recaptures the snapshot automatically rejects cursors from the old run),
 * the normalized query (by SHA-256 digest prefix, so a changed query is
 * rejected without echoing the query anywhere), and the page position
 * (message offset plus content offset within that message). Decoding is
 * stateless: no cursor store, TTL, or persisted lifecycle exists. The
 * cursor is not a permission credential — the source closure captured at
 * spawn is the authority boundary; the token only carries a position in
 * that already-authorized snapshot.
 */
import { createHash, randomUUID } from "node:crypto";

/** Maximum accepted cursor length in characters; issued cursors are ~120. */
export const PARENT_CONVERSATION_CURSOR_MAX_LENGTH = 512;

/** Fresh per-tool-instance run nonce. */
export function newParentConversationRunId(): string {
  return randomUUID();
}

/**
 * The submitted `query` shape: one literal keyword, a batch of literal
 * keywords matched with OR, or omitted (match everything).
 */
export type ParentConversationQuery = string | string[] | undefined;

export type NormalizedParentConversationQuery = {
  /**
   * Canonical keyword set: case-folded, deduplicated, and sorted by
   * UTF-16 code unit. Omitted, `""`, and any batch containing `""`
   * canonicalize to `[""]` and match every message.
   */
  keywords: string[];
  /** Whether every message matches (the set contains `""`). */
  matchesAll: boolean;
  /** Cursor-binding digest of the canonical set (see below). */
  digest: string;
};

function digestOf(serialized: string): string {
  return createHash("sha256").update(serialized, "utf8").digest("hex").slice(0, 16);
}

/**
 * The single normalization shared by filtering and cursor identity:
 * case-fold (never trim — spaces are literal), deduplicate, and sort, so
 * keyword order, case, and duplicates never change matching or cursor
 * scope. Callers must already have validated the submitted shape (see
 * `parseParams` in `parent-conversation.ts`): an empty array is invalid
 * there and never reaches this function from the tool.
 *
 * Digest compatibility: the pre-batch digests are preserved exactly —
 * omitted/`""` hash the JSON text `""`, and a single distinct keyword
 * hashes its JSON string — so cursors issued before batch support keep
 * resolving. A set containing `""` also hashes as `""` because it matches
 * everything, exactly like the omitted query. Two or more distinct
 * non-empty keywords hash the JSON text of the canonical array, which
 * cannot collide with the string forms above.
 */
export function normalizeParentConversationQuery(
  query: ParentConversationQuery,
): NormalizedParentConversationQuery {
  const entries = query === undefined ? [""] : Array.isArray(query) ? query : [query];
  const keywords = [...new Set(entries.map((entry) => entry.toLowerCase()))].sort(
    (a, b) => (a < b ? -1 : a > b ? 1 : 0),
  );
  const matchesAll = keywords.includes("");
  const digest = matchesAll
    ? digestOf(JSON.stringify(""))
    : keywords.length === 1
      ? digestOf(JSON.stringify(keywords[0]!))
      : digestOf(JSON.stringify(keywords));
  return { keywords: matchesAll ? [""] : keywords, matchesAll, digest };
}

/**
 * Digest identifying the normalized query for cursor binding. The query
 * is normalized exactly as the filter normalizes it — lowercased, never
 * trimmed — so a case-only change still continues (`alpha` issued,
 * `ALPHA` resumed), while added/removed surrounding whitespace does not.
 * `undefined` and `""` are the same full-match query and digest
 * identically. The normalized form is hashed as its JSON text, a
 * lossless UTF-8 representation: lone UTF-16 surrogates survive as
 * `\uXXXX` escapes instead of collapsing to U+FFFD, so distinct JS
 * query strings never share a digest binding.
 */
export function parentConversationQueryDigest(query: ParentConversationQuery): string {
  return normalizeParentConversationQuery(query).digest;
}

export function encodeParentConversationCursor(args: {
  runId: string;
  queryDigest: string;
  messageOffset: number;
  contentOffset: number;
}): string {
  const body = {
    v: 1,
    run: args.runId,
    q: args.queryDigest,
    m: args.messageOffset,
    c: args.contentOffset,
  };
  return Buffer.from(JSON.stringify(body), "utf8").toString("base64url");
}

export type DecodedParentConversationCursor = {
  messageOffset: number;
  contentOffset: number;
};

export type ParentConversationCursorRejection =
  | { ok: true; value: DecodedParentConversationCursor }
  | { ok: false; message: string };

function reject(message: string): ParentConversationCursorRejection {
  return { ok: false, message };
}

/**
 * Validate and decode a cursor against this tool instance and the
 * (re-supplied) query. Every rejection names its reason so a model can
 * recover by resending without a cursor.
 */
export function decodeParentConversationCursor(
  cursor: unknown,
  runId: string,
  queryDigest: string,
): ParentConversationCursorRejection {
  if (typeof cursor !== "string" || cursor.length === 0) {
    return reject("ReadParentConversation cursor must be a nonempty string.");
  }
  if (cursor.length > PARENT_CONVERSATION_CURSOR_MAX_LENGTH) {
    return reject(
      `ReadParentConversation cursor is too long (maximum ${PARENT_CONVERSATION_CURSOR_MAX_LENGTH} characters).`,
    );
  }
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
    return reject("ReadParentConversation cursor is malformed (not base64url).");
  }
  let decoded: unknown;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    if (bytes.toString("base64url") !== cursor) {
      return reject("ReadParentConversation cursor is malformed (non-canonical base64url).");
    }
    decoded = JSON.parse(bytes.toString("utf8"));
  } catch {
    return reject("ReadParentConversation cursor is malformed (unreadable payload).");
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) {
    return reject("ReadParentConversation cursor is malformed (payload is not an object).");
  }
  const body = decoded as Record<string, unknown>;
  const keys = Object.keys(body).sort();
  if (keys.join(",") !== "c,m,q,run,v") {
    return reject("ReadParentConversation cursor is malformed (unexpected fields).");
  }
  if (body.v !== 1) {
    return reject("ReadParentConversation cursor has an unsupported version.");
  }
  if (typeof body.run !== "string" || body.run.length === 0) {
    return reject("ReadParentConversation cursor is malformed (missing run scope).");
  }
  if (typeof body.q !== "string" || !/^[0-9a-f]{16}$/.test(body.q)) {
    return reject("ReadParentConversation cursor is malformed (missing query digest).");
  }
  if (
    typeof body.m !== "number" ||
    !Number.isSafeInteger(body.m) ||
    body.m < 0 ||
    typeof body.c !== "number" ||
    !Number.isSafeInteger(body.c) ||
    body.c < 0
  ) {
    return reject("ReadParentConversation cursor position is invalid (negative or non-integer).");
  }
  if (body.run !== runId) {
    return reject(
      "ReadParentConversation cursor was issued by a different run scope; it cannot continue this snapshot (a resume recaptures and rejects old cursors). Resend without cursor.",
    );
  }
  if (body.q !== queryDigest) {
    return reject(
      "ReadParentConversation cursor was issued for a different query; resupply the same query with the cursor, or resend without cursor.",
    );
  }
  return {
    ok: true,
    value: { messageOffset: body.m, contentOffset: body.c },
  };
}
