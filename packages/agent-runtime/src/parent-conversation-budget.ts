/**
 * Exact UTF-8 byte accounting for `ReadParentConversation` v2 pages.
 *
 * The page budget is measured in UTF-8 bytes of the serialized JSON
 * payload, so per-code-point costs are computed analytically:
 * JSON.stringify escapes `"` and `\` as two ASCII bytes, C0 controls as
 * `\n`-style (2) or `\u00XX` (6), lone surrogates as `\uXXXX` (6), and
 * every other code point as its literal UTF-8 length. Iterating with
 * `codePointAt` never splits a surrogate pair, so fragment boundaries are
 * code-point safe by construction. These helpers touch only the slices
 * they measure; no whole-history serialization is repeated.
 */
import type { ParentConversationFragment } from "@pi-desktop/shared";

/** UTF-8 byte length of `text` as JSON string content (without quotes). */
export function escapedContentUtf8Bytes(content: string): number {
  let bytes = 0;
  for (let index = 0; index < content.length; ) {
    const codePoint = content.codePointAt(index)!;
    bytes += escapedCodePointBytes(codePoint);
    index += codePoint > 0xffff ? 2 : 1;
  }
  return bytes;
}

function escapedCodePointBytes(codePoint: number): number {
  if (codePoint === 0x22 || codePoint === 0x5c) return 2; // " and backslash
  if (codePoint < 0x20) {
    return codePoint === 0x08 ||
      codePoint === 0x09 ||
      codePoint === 0x0a ||
      codePoint === 0x0c ||
      codePoint === 0x0d
      ? 2
      : 6;
  }
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 6; // lone surrogate
  if (codePoint < 0x80) return 1;
  if (codePoint < 0x800) return 2;
  if (codePoint < 0x10000) return 3;
  return 4;
}

/**
 * End index of the longest slice starting at `from` whose JSON-escaped
 * UTF-8 content fits `byteBudget`. The end always lands on a code-point
 * boundary; when the budget is too small for the first code point the
 * result is `from` itself (callers guarantee a usable budget).
 */
export function fitSliceEnd(content: string, from: number, byteBudget: number): number {
  let index = from;
  let used = 0;
  while (index < content.length) {
    const codePoint = content.codePointAt(index)!;
    const cost = escapedCodePointBytes(codePoint);
    if (used + cost > byteBudget) break;
    used += cost;
    index += codePoint > 0xffff ? 2 : 1;
  }
  return index;
}

/**
 * Move `end` backwards by whole code points until at least `excessBytes`
 * of escaped content are removed (or `start` is reached).
 */
export function shrinkSliceEnd(
  content: string,
  start: number,
  end: number,
  excessBytes: number,
): number {
  let index = end;
  let removed = 0;
  while (index > start && removed < excessBytes) {
    let step = 1;
    if (index >= 2 && index - step >= start) {
      const beforeLast = content.charCodeAt(index - 1);
      const beforeIt = content.charCodeAt(index - 2);
      const isLow = beforeLast >= 0xdc00 && beforeLast <= 0xdfff;
      const isHigh = beforeIt >= 0xd800 && beforeIt <= 0xdbff;
      if (isLow && isHigh) step = 2;
    }
    const codePoint = content.codePointAt(index - step)!;
    removed += escapedCodePointBytes(codePoint);
    index -= step;
  }
  return index;
}

/** Exact UTF-8 bytes of one serialized message object. */
export function serializedMessageBytes(message: {
  role: "user" | "assistant";
  content: string;
  fragment?: ParentConversationFragment;
}): number {
  const emptySkeleton = Buffer.byteLength(
    JSON.stringify({ role: message.role, content: "" }),
    "utf8",
  );
  let bytes = emptySkeleton + escapedContentUtf8Bytes(message.content);
  if (message.fragment) {
    const suffix = `,"fragment":${JSON.stringify(message.fragment)}`;
    bytes += Buffer.byteLength(suffix, "utf8");
  }
  return bytes;
}

/** True when UTF-16 index `offset` would split a surrogate pair in `content`. */
export function splitsSurrogatePair(content: string, offset: number): boolean {
  if (offset <= 0 || offset >= content.length) return false;
  const before = content.charCodeAt(offset - 1);
  const at = content.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && at >= 0xdc00 && at <= 0xdfff;
}
