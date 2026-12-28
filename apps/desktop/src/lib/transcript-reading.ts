import type { SessionDetail, SessionHistoryScope, UiMessage } from "@pi-desktop/shared";
import { preserveAnnounceOrder, sortMessagesByAnnouncementOrder } from "@pi-desktop/shared";
import { mergePageWindow, type PageWindow, type PageWindowPage } from "./page-window";
import {
  dedupeSessionMessages,
  mergeLiveSessionMessages,
  preserveChainDescription,
  upsertLiveSessionMessage,
} from "./session-transcript";
import {
  getSessionMessageSnapshot,
  registerSessionMessageReplacement,
  registerSessionMessageReplacements,
  type SessionMessageSnapshot,
} from "./session-transcript-updates";

export type TranscriptSearchTarget = {
  sessionId: string;
  messageId: string;
  query: string;
  requestId: number;
};

/** One renderer reading range, shared by ordinary history and search navigation. */
export type TranscriptView = {
  messages: UiMessage[];
  messageStart: number;
  messageEnd?: number;
  hasMoreBefore: boolean;
  hasMoreAfter: boolean;
  parentMessage?: UiMessage;
  focus: TranscriptSearchTarget | null;
  /** A bookmarked historical range, without search navigation/highlighting. */
  restored?: boolean;
  /**
   * A later page failed. The reader must retry explicitly: an automatic
   * scroll trigger would otherwise repeat a failing read on every frame the
   * window stays near the bottom.
   */
  laterFailed?: boolean;
  loading: "target" | "before" | "after" | null;
  /**
   * The scope this range was read with. Absent is the legacy full physical
   * transcript. A scope never changes while a range lives: paging, restore, and
   * search keep reading the scope they opened with, so a main page and a
   * physical search window are never merged into one another.
   */
  scope?: SessionHistoryScope;
};

export const EMPTY_TRANSCRIPT: UiMessage[] = [];
export const TRANSCRIPT_PAGE_SIZE = 100;
export const TRANSCRIPT_SEARCH_PAGE_SIZE = 60;
export const TRANSCRIPT_CONTENT_LIMIT = 64 * 1024;

export function transcriptViewFromSession(
  session: SessionDetail,
  focus: TranscriptSearchTarget | null = null,
): TranscriptView {
  // The echo is authoritative: a backend without scoped history omits it, and
  // the range stays the legacy full physical transcript.
  const scope = session.historyScope;
  return {
    // One ordering point for every window entering the reading view: the
    // shared announcement comparator, exactly as a full reload orders its
    // rows. The sorting promise covers fully stamped windows only: a window
    // with any coordinateless row keeps the host/physical order verbatim
    // (the comparator's documented no-op). The extend path below preserves
    // coordinates across duplicates so a stamped window stays stamped.
    messages: sortMessagesByAnnouncementOrder(session.messages ?? []),
    messageStart: session.messageStart ?? 0,
    messageEnd: session.messageEnd,
    hasMoreBefore: session.hasMoreBefore === true,
    hasMoreAfter: session.hasMoreAfter === true,
    parentMessage: session.navigationParent,
    focus,
    loading: null,
    ...(scope ? { scope } : {}),
  };
}

type ReadingProjection = {
  source: SessionMessageSnapshot;
  messages: UiMessage[];
};

// One current projection per reading view/live owner, not a linked generation
// history. Replacing/evicting a view releases its cache. A new live owner or
// structural edit takes the full merge path; skipped renders compare blocks.
const readingProjections = new WeakMap<TranscriptView, WeakMap<object, ReadingProjection>>();

function withNavigationParent(messages: UiMessage[], parent?: UiMessage): UiMessage[] {
  if (!parent) return messages;
  const snapshot = getSessionMessageSnapshot(messages);
  const index = snapshot.positions.get(parent.id);
  if (index === undefined) return [parent, ...messages];
  if (messages[index] === parent) return messages;
  // A neighboring page may contain an earlier physical copy of the Task.
  if (!snapshot.unique) return messages.map((message) => message.id === parent.id ? parent : message);
  const next = messages.slice();
  next[index] = parent;
  return registerSessionMessageReplacement(messages, next, index);
}

function replaceReadingOverlap(
  cached: ReadingProjection,
  source: SessionMessageSnapshot,
  parent?: UiMessage,
): UiMessage[] | undefined {
  if (!source.unique || source.positions !== cached.source.positions) return undefined;
  if (source === cached.source) return cached.messages;
  const output = getSessionMessageSnapshot(cached.messages);
  let next: UiMessage[] | undefined;
  const changed: number[] = [];
  for (let blockIndex = 0; blockIndex < source.blocks.length; blockIndex++) {
    const block = source.blocks[blockIndex];
    const previous = cached.source.blocks[blockIndex];
    if (block === previous) continue;
    for (let index = 0; index < block.length; index++) {
      const message = block[index];
      if (message === previous[index]) continue;
      // Timestamp corrections can move live-only rows across the durable
      // window. Content/status/role updates cannot change that merge ordering.
      if (message.createdAt !== previous[index].createdAt) return undefined;
      if (parent && message.id === parent.id) continue;
      const position = output.positions.get(message.id);
      if (position === undefined) return undefined;
      if (cached.messages[position] === message) continue;
      next ??= cached.messages.slice();
      next[position] = message;
      changed.push(position);
    }
  }
  return next ? registerSessionMessageReplacements(cached.messages, next, changed) : cached.messages;
}

/** Live output remains authoritative outside an explicit historical search. */
export function transcriptViewMessages(live: UiMessage[], view?: TranscriptView): UiMessage[] {
  if (!view) return live;
  // Search deliberately holds its historical snapshot. Do not index or merge
  // the live transcript when it cannot contribute anything to this view.
  if (view.focus || view.restored) return withNavigationParent(view.messages, view.parentMessage);

  // The live array is the one authority for the window, child rows included:
  // `buildTranscriptEntries` folds rows carrying `parentToolCallId` under
  // their Task card and excludes them from visible transcript rows, so
  // keeping them here costs no page budget and lets a completed historical
  // run render its body without waiting for a fresh live event. The delegate
  // tab still reads its own scope as the separate authority for its page.
  const normalized = dedupeSessionMessages(live);
  const source = getSessionMessageSnapshot(normalized);
  let projections = readingProjections.get(view);
  if (!projections) {
    projections = new WeakMap();
    readingProjections.set(view, projections);
  }
  const cached = projections.get(source.owner);
  let messages = cached && replaceReadingOverlap(cached, source, view.parentMessage);
  if (!messages) {
    messages = withNavigationParent(
      mergeLiveSessionMessages(view.messages, normalized).map((message) => {
        // A stale reading snapshot must not outrank the canonical row, even
        // when a previously streaming row has just completed.
        const index = source.positions.get(message.id);
        return index === undefined ? message : normalized[index];
      }),
      view.parentMessage,
    );
    getSessionMessageSnapshot(messages);
  }
  projections.set(source.owner, { source, messages });
  return messages;
}

/**
 * Dedupe by id keeping the last copy's content at the first copy's position,
 * but preserve an announcement coordinate from any copy: if the kept copy is
 * unstamped while an earlier copy was stamped, the whole window would fall
 * back to physical order. Mirrors `upsertLiveSessionMessage`. The same
 * same-id/same-call carry (`preserveChainDescription`) keeps a bounded
 * page's host chain-title fact when an overlapping later page copy arrives
 * without it — in the 'after' direction that newer copy is the kept one.
 */
function dedupePreservingCoordinates(messages: UiMessage[]): UiMessage[] {
  const positions = new Map<string, number>();
  const next: UiMessage[] = [];
  for (const message of messages) {
    const previous = positions.get(message.id);
    if (previous === undefined) {
      positions.set(message.id, next.length);
      next.push(message);
    } else {
      next[previous] = preserveChainDescription(
        preserveAnnounceOrder(message, next[previous]),
        next[previous],
      );
    }
  }
  return next.length === messages.length ? messages : next;
}

export function extendTranscriptView(
  view: TranscriptView,
  session: SessionDetail,
  direction: "before" | "after",
): TranscriptView {
  // The joined window is ordered by the shared announcement coordinates,
  // never by the physical concatenation of two pages.
  const merged = sortMessagesByAnnouncementOrder(
    dedupePreservingCoordinates(
      direction === "before"
        ? [...session.messages, ...view.messages]
        : [...view.messages, ...session.messages],
    ),
  );
  const focused = view.messages.find((message) => message.id === view.focus?.messageId);
  const messages = focused ? upsertLiveSessionMessage(merged, focused) : merged;
  // A forward page that reaches the newest physical message ends the reason the
  // view was frozen: from here the window is the tail, so live output must be
  // merged again instead of staying behind a historical snapshot. A search
  // snapshot keeps its own contract and is never thawed this way.
  const atTail = direction === "after" && session.hasMoreAfter !== true && !view.focus;
  // The main window keeps every page it read (no row budget), so the shared
  // page-window arithmetic only decides its cursors and flags: they are the
  // union of the range the view held and the page this answer added.
  const heldPage: PageWindowPage = {
    start: view.messageStart,
    end: view.messageEnd ?? 0,
    ids: view.messages.map((message) => message.id),
  };
  const page: PageWindowPage = {
    start: session.messageStart ?? 0,
    end: session.messageEnd ?? 0,
    ids: session.messages.map((message) => message.id),
    hasMoreBefore: session.hasMoreBefore === true,
    hasMoreAfter: session.hasMoreAfter === true,
  };
  const window: PageWindow = {
    pages: [heldPage],
    hasMoreBefore: view.hasMoreBefore,
    hasMoreAfter: view.hasMoreAfter,
  };
  const windowed = mergePageWindow({ window, page, direction });
  return {
    ...view,
    messages,
    messageStart: windowed.messageStart,
    messageEnd: windowed.messageEnd,
    hasMoreBefore: windowed.hasMoreBefore,
    hasMoreAfter: windowed.hasMoreAfter,
    restored: atTail ? undefined : view.restored,
    loading: null,
  };
}

/** Hydrating or appending is safe; a canonical rewrite invalidates older snapshots. */
export function transcriptWasRewritten(previous: UiMessage[], next: UiMessage[]): boolean {
  const current = new Map(next.map((message) => [message.id, message]));
  return previous.some((message) => {
    const replacement = current.get(message.id);
    return (
      !replacement ||
      replacement.content !== message.content ||
      replacement.activeRevision !== message.activeRevision
    );
  });
}
