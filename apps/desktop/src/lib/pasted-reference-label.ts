import {
  AUTO_PASTED_TEXT_SUBDIR,
  PASTED_FILES_DIR,
  type FsChatRefMatch,
} from "@pi-desktop/shared";

/**
 * The staging prefix composer-paste puts in front of every stored name:
 * `pasted-<uuid>-<sanitized original leaf>`.
 */
const STAGED_PASTE_NAME =
  /^pasted-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-([\p{L}\p{N}._-]+)$/u;

/** The host's answer for one reference, reduced to what a label may trust. */
type ResolvedPasteRef = Pick<
  FsChatRefMatch,
  "root" | "sessionScratch" | "relativePath"
>;

/**
 * The original clipboard leaf name of an app-staged paste, or null.
 *
 * Only the host resolver may establish this: the file must be a regular file
 * the resolver matched inside this session's own scratch root, under the
 * composer's `pasted/` (or auto-text `pasted/text/`) directory, and its leaf
 * must carry the exact staging prefix. A user file that merely looks like a
 * paste is never stripped, because its resolver match is not a scratch paste
 * directory; the name pattern alone is never enough.
 */
export function stagedPasteDisplayName(
  match: ResolvedPasteRef | null | undefined,
): string | null {
  if (!match || match.root !== "scratch" || match.sessionScratch !== true) {
    return null;
  }
  const segments = match.relativePath.split("/").filter(Boolean);
  if (segments.length < 2) return null;
  const leaf = segments.at(-1) ?? "";
  const parent = segments.slice(0, -1);
  const insidePasted =
    (parent.length === 1 && parent[0] === PASTED_FILES_DIR) ||
    (parent.length === 2 &&
      parent[0] === PASTED_FILES_DIR &&
      parent[1] === AUTO_PASTED_TEXT_SUBDIR);
  if (!insidePasted) return null;
  const recovered = STAGED_PASTE_NAME.exec(leaf)?.[1] ?? "";
  if (!recovered || /^\.+$/.test(recovered)) return null;
  return recovered;
}
