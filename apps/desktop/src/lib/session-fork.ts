import type { SessionDetail, SessionSummary, UiMessage } from "@pi-desktop/shared";
import type { SessionHistoryWindow } from "../stores/app-state";
import { TRANSCRIPT_CONTENT_LIMIT, TRANSCRIPT_PAGE_SIZE } from "./transcript-reading";

/**
 * The bounds the desktop asks for when it opens a branch.
 *
 * They mirror the ordinary transcript read exactly, so a branch lands on the
 * frame a normal open would produce and older history stays reachable through
 * `session.get`.
 */
export const FORK_INITIAL_WINDOW = {
  messageLimit: TRANSCRIPT_PAGE_SIZE,
  contentLimit: TRANSCRIPT_CONTENT_LIMIT,
} as const;

/**
 * A fork answer's transcript window when the request carried no bounds.
 *
 * The legacy answer is the child's complete transcript, so the window is whole:
 * there is nothing older to page toward. Native imports and older hosts cannot
 * scope a fork response; every desktop request now asks for bounds.
 */
export const FORKED_SESSION_WINDOW = {
  messageStart: 0,
  hasMoreBefore: false,
} as const;

/**
 * The answer bounds a fork request asked for.
 *
 * A field left out is uncapped, which is the legacy whole-transcript answer.
 */
export type ForkRequestBounds = { contentLimit?: number };

/**
 * The transcript window a fork answer covers, for the bounds it was asked with.
 *
 * The host stores the child whole; the answer carries at most its newest page,
 * and `messageStart` / `hasMoreBefore` name that page. `contentLimit` also caps
 * each field's text, and a capped field can sit in a message that is inside the
 * page — or in a short transcript that needs no paging at all. So the window
 * records `contentLimited` whenever the request asked for a cap, whatever the
 * page count: the same rule `session-runtime.loadSessionDetail` applies to its
 * own reads, and what `prepareTranscriptAction` reads before an edit or retry
 * target is treated as canonical. A request without bounds is the legacy
 * whole-transcript answer and stays closed.
 */
export function forkedSessionWindow(
  session: Pick<SessionDetail, "messageStart" | "hasMoreBefore">,
  bounds: ForkRequestBounds = {},
): SessionHistoryWindow {
  const paged = session.hasMoreBefore === true;
  return {
    messageStart: paged ? session.messageStart ?? 0 : FORKED_SESSION_WINDOW.messageStart,
    hasMoreBefore: paged,
    ...(bounds.contentLimit === undefined ? {} : { contentLimited: true }),
  };
}

export type ForkCommitInput<TSession extends { id: string }> = {
  /** Sessions currently listed in the sidebar. */
  sessions: TSession[];
  /** History entries recorded so far, and the index being viewed. */
  navStack: Array<{ page: string; sessionId?: string }>;
  navIndex: number;
};

export type ForkCommitResult<TSession extends { id: string }> = {
  sessions: TSession[];
  navStack: Array<{ page: string; sessionId?: string }>;
  navIndex: number;
  /** Whether the child becomes the visible session. */
  activated: boolean;
};

/**
 * Decide how a freshly forked child enters renderer state.
 *
 * The child is durable on the host as soon as `session.fork` returns, so it is
 * always inserted into the session list -- even when a newer navigation has
 * taken over the view. Only the visible switch and the history entry depend on
 * this fork still owning the navigation. Committing both together is what let a
 * branch exist on disk while the sidebar never showed it.
 */
export function commitForkedSessionState<TSession extends { id: string }>(
  current: ForkCommitInput<TSession>,
  child: TSession,
  options: { activate: boolean },
): ForkCommitResult<TSession> {
  const sessions = [
    child,
    ...current.sessions.filter((session) => session.id !== child.id),
  ];
  if (!options.activate) {
    return {
      sessions,
      navStack: current.navStack,
      navIndex: current.navIndex,
      activated: false,
    };
  }
  const stack = current.navStack.slice(0, current.navIndex + 1);
  const navStack = [...stack, { page: "chat", sessionId: child.id }].slice(-50);
  return {
    sessions,
    navStack,
    navIndex: navStack.length - 1,
    activated: true,
  };
}

/**
 * Messages a forked session starts with: the frame the answer carried, which
 * may be one page of a longer stored child. A missing array means an empty
 * conversation, never "load it later".
 */
export function forkedSessionMessages(
  session: SessionSummary & { messages?: UiMessage[] },
): UiMessage[] {
  return session.messages ?? [];
}
