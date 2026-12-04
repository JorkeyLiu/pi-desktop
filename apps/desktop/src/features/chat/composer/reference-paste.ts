/**
 * Canonical reference text → the chips it stands for.
 *
 * A chip's readable text is the canonical `@path` / `@"path with spaces"` the
 * send path writes, and a sent message is parsed back into the same reference
 * from that text. When such a copy arrives as plain text — the structured
 * clipboard payload was dropped by an intermediate application, or the text was
 * copied from a surface that carries no chips — the Composer holds only the
 * text, and only the host can say whether an `@path` names an existing file.
 *
 * This module owns the parse and the placement math; the caller owns the host
 * verification and the draft:
 *
 * - A file token becomes a chip only for a path the host confirmed, so an
 *   arbitrary mention, an email-like `user@example.com`, an unresolvable path,
 *   and a positioned `@path:line` all stay exactly the text they were.
 * - The chip keeps the token's own path text, so the draft re-serializes to the
 *   canonical reference it was pasted as. It is a text reference: nothing is
 *   read, resolved into a different file, or staged as an attachment.
 * - Text around the references keeps its whitespace, newlines, and order, and
 *   a repeated path becomes a chip in each place it appears.
 */

import { fileReferenceLabel, formatFileInsert, sessionLinkSpans } from "@pi-desktop/shared";
import { unwrapAtFileRef } from "../../../lib/chat-links";
import {
  createChatLinkScanBudget,
  scanChatLinkCandidates,
} from "../../../lib/chat-link-scanner";
import type { ComposerPastePlan, ComposerPastePart } from "./clipboard";

/**
 * Most distinct file paths one paste asks the host about. A longer list keeps
 * its later references as text instead of turning a paste into a filesystem
 * walk.
 */
export const MAX_TEXT_REFERENCE_PATHS = 32;

/** One canonical reference in pasted text, covering the token's own characters. */
export type TextReferenceMention = {
  readonly kind: "file" | "session";
  readonly start: number;
  readonly end: number;
  /** The canonical file path, or the referenced conversation's id. */
  readonly path: string;
};

/**
 * The path a token names when the token is exactly the canonical spelling the
 * send path writes for it (`@path`, or `@"path with spaces"`), otherwise null.
 * A recognized token that spells something else — a `:line` position, an
 * escaped suffix, a home shorthand — stays the text it was, so a promoted chip
 * always re-serializes to the characters it replaced.
 */
function canonicalFileReference(raw: string): string | null {
  const path = unwrapAtFileRef(raw);
  if (!path) return null;
  return raw === formatFileInsert(path, "file").trim() ? path : null;
}

/**
 * One draft character is never two references: a file token that overlaps a
 * session link is dropped rather than placed twice.
 */
function referencesInOrder(
  mentions: TextReferenceMention[],
): TextReferenceMention[] {
  const ordered = [...mentions].sort((left, right) => left.start - right.start);
  const kept: TextReferenceMention[] = [];
  let covered = 0;
  for (const mention of ordered) {
    if (mention.start < covered) continue;
    kept.push(mention);
    covered = mention.end;
  }
  return kept;
}

/**
 * The canonical references this text carries, in the text's own order.
 *
 * Text recognition is the transcript's own: the bounded scanner applies the
 * same `@` grammar, quoting, and boundary rules a sent message is parsed with,
 * and a session link keeps the rule that its id must end the token. A file
 * token is reported only when it is the canonical spelling of the path it
 * names, so every promoted chip is the characters it replaced. Every other
 * token, URL, or bare path in prose stays text.
 */
export function textReferenceMentions(text: string): TextReferenceMention[] {
  if (!text) return [];
  const mentions: TextReferenceMention[] = [];
  for (const span of sessionLinkSpans(text)) {
    mentions.push({ kind: "session", start: span.start, end: span.end, path: span.id });
  }
  const { candidates } = scanChatLinkCandidates(
    text,
    createChatLinkScanBudget(),
    canonicalFileReference,
    // A bare path a message would read as prose is never promoted on a paste:
    // only an explicit canonical `@path` token is a reference candidate.
    () => "accept",
  );
  for (const candidate of candidates) {
    mentions.push({
      kind: "file",
      start: candidate.start,
      end: candidate.end,
      path: candidate.target,
    });
  }
  return referencesInOrder(mentions);
}

/**
 * The distinct file paths one paste may ask the host to confirm. Deduplicated,
 * so a repeated path costs one lookup, and bounded by
 * `MAX_TEXT_REFERENCE_PATHS`.
 */
export function filePathsToVerify(
  mentions: readonly TextReferenceMention[],
): string[] {
  const paths = new Set<string>();
  for (const mention of mentions) {
    if (mention.kind !== "file") continue;
    paths.add(mention.path);
    if (paths.size >= MAX_TEXT_REFERENCE_PATHS) break;
  }
  return [...paths];
}

export type TextReferenceResolution = {
  /** File paths the host confirmed name an existing file. */
  readonly verifiedPaths: ReadonlySet<string>;
  /**
   * Trusted display names for confirmed paths, when the host resolution
   * established one (an app-staged paste keeps its clipboard leaf name).
   * The reference path itself is never replaced.
   */
  readonly displayNames?: ReadonlyMap<string, string>;
  /** The chip label for one referenced conversation. */
  readonly sessionName: (sessionId: string) => string;
};

/**
 * The ordered text/reference parts one paste places.
 *
 * A confirmed file becomes a chip holding the token's own path; a session link
 * becomes its conversation chip. Everything else — an unconfirmed path, a
 * token past the lookup bound, and all surrounding text — stays the exact text
 * that was pasted, so a draft that cannot be shown as chips is still the draft
 * the user pasted.
 *
 * The draft keeps the pasted characters: no separator is invented between a
 * chip and the text around it, so a path followed directly by a comma or a
 * CJK character keeps that punctuation where it was. What happens at send time
 * is the existing canonical serialization, which separates a reference from a
 * following non-whitespace character — the same rule a sent message already
 * follows.
 */
export function planTextReferencePaste(
  text: string,
  mentions: readonly TextReferenceMention[],
  { verifiedPaths, displayNames, sessionName }: TextReferenceResolution,
): ComposerPastePlan {
  const parts: ComposerPastePart[] = [];
  let buffer = "";
  let referenceCount = 0;
  const flush = () => {
    if (!buffer) return;
    parts.push({ text: buffer });
    buffer = "";
  };
  let last = 0;
  for (const mention of mentions) {
    buffer += text.slice(last, mention.start);
    last = mention.end;
    if (mention.kind === "file" && !verifiedPaths.has(mention.path)) {
      // Unconfirmed: the token keeps the characters it was pasted with.
      buffer += text.slice(mention.start, mention.end);
      continue;
    }
    flush();
    parts.push({
      ref: mention.kind === "session"
        ? { kind: "session", path: mention.path, name: sessionName(mention.path) }
        : { kind: "file", path: mention.path, name: displayNames?.get(mention.path) ?? fileReferenceLabel(mention.path) },
    });
    referenceCount += 1;
  }
  buffer += text.slice(last);
  flush();
  return { parts, referenceCount };
}
