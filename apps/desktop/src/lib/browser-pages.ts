import type { BrowserPageInfo, BrowserPagesSnapshot } from "@pi-desktop/shared";

/**
 * Validate the host's live-page snapshot before it reaches the mirror.
 *
 * The host is the only owner of the inventory; the renderer stores exactly
 * what the host published. A malformed entry is dropped instead of being
 * repaired into a page the host does not own, and an absent audio/mute value
 * reads as "not muted", so nothing in this layer can silence a page the host
 * is playing.
 */
export function normalizeBrowserPages(value: unknown): BrowserPagesSnapshot {
  const pages = Array.isArray((value as { pages?: unknown } | null)?.pages)
    ? ((value as { pages: unknown[] }).pages)
    : [];
  // A snapshot without a usable generation cannot be ordered against the one
  // the mirror already applied, so it never displaces a known generation. The
  // host always sends one; this only keeps a malformed read harmless.
  const revision = (value as { revision?: unknown } | null)?.revision;
  return {
    pages: pages.flatMap(normalizePage),
    revision:
      typeof revision === "number" && Number.isFinite(revision) ? revision : -1,
  };
}

function normalizePage(entry: unknown): BrowserPageInfo[] {
  if (!entry || typeof entry !== "object") return [];
  const record = entry as Record<string, unknown>;
  const pageId = typeof record.pageId === "string" ? record.pageId : "";
  const sessionId = typeof record.sessionId === "string" ? record.sessionId : "";
  if (!pageId || !sessionId) return [];
  const url = typeof record.url === "string" ? record.url : "";
  if (!url) return [];
  return [{
    pageId,
    sessionId,
    tabId: typeof record.tabId === "string" ? record.tabId : null,
    url,
    title: typeof record.title === "string" ? record.title : "",
    isLoading: record.isLoading === true,
    ...(typeof record.loadError === "string" ? { loadError: record.loadError } : {}),
    muted: record.muted === true,
    audioPlaying: record.audioPlaying === true,
    createdBy: record.createdBy === "tool" ? "tool" : "manual",
  }];
}

/** The page's owning conversation label; the delegate identity is not invented. */
export function browserPageOwnerLabel(
  page: BrowserPageInfo,
  sessions: readonly { id: string; title: string }[],
  fallback: string,
): string {
  const title = sessions.find((session) => session.id === page.sessionId)?.title?.trim();
  return title || fallback;
}
