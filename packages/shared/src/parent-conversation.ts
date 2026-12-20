/**
 * Shared contract for the delegate-only `ReadParentConversation` tool
 * result (formatVersion 2).
 *
 * One call returns at most {@link PARENT_CONVERSATION_RESULT_MAX_BYTES}
 * UTF-8 bytes of serialized JSON (the whole payload, including metadata,
 * JSON escaping, and any continuation cursor). Nothing is dropped: when a
 * single message does not fit whole, the page carries one code-point-safe
 * `fragment` of it and `nextCursor` continues from the next fragment, so
 * concatenating fragments reproduces the original message verbatim.
 * `truncated`/`contentTruncated` stay `false` in v2 because no content is
 * discarded; continuation is expressed by `hasMore`/`nextCursor` (and
 * `nextOffset` at message boundaries).
 */

/**
 * Maximum UTF-8 bytes of the serialized JSON payload returned by one
 * `ReadParentConversation` call. This matches the 128 KiB search-result
 * byte class (`BUDGET_SEARCH`) as a per-tool-class budget; it is not a
 * global cap for all tools.
 */
export const PARENT_CONVERSATION_RESULT_MAX_BYTES = 128 * 1024;

/**
 * Legacy v1 result cap in serialized JS characters. Retained only so the
 * renderer can interpret historical (pre-v2) tool results already stored
 * in transcripts; producers always emit v2.
 */
export const LEGACY_PARENT_CONVERSATION_MAX_RESULT_CHARS = 50_000;

/**
 * A code-point-safe slice of an original message, in UTF-16 indices into
 * the original `content`: `end - start === content.length` of the
 * returned (fragment) content and `total` is the original message length.
 * Present only on messages returned as part of a fragment page; complete
 * messages carry no `fragment`.
 */
export type ParentConversationFragment = {
  start: number;
  end: number;
  total: number;
};

/** One message in a v2 page: role, content, optional fragment coordinates. */
export type ParentConversationMessage = {
  role: "user" | "assistant";
  content: string;
  fragment?: ParentConversationFragment;
};

/** Structured v2 payload serialized as the `ReadParentConversation` result. */
export type ParentConversationPage = {
  formatVersion: 2;
  messages: ParentConversationMessage[];
  /** Effective message offset used for this page. */
  offset: number;
  /** Effective limit used for this page (after clamping to the maximum). */
  limit: number;
  /** Number of messages actually returned in this page. */
  returned: number;
  /** Whether more fragments or older matching messages remain readable. */
  hasMore: boolean;
  /**
   * Message offset for the next older page at a message boundary, or
   * `null` at the end / while a message fragment continues. Prefer
   * `nextCursor` for continuation.
   */
  nextOffset: number | null;
  /**
   * Opaque continuation cursor while `hasMore` is true, else `null`.
   * Feed it back as `cursor` (with the same `query`) for the next page.
   */
  nextCursor: string | null;
  /** Always `false` in v2: continuation replaces content loss. */
  truncated: false;
  /** Always `false` in v2: continuation replaces content loss. */
  contentTruncated: false;
  note: string;
};
