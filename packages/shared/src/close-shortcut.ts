import type { CloseShortcutSource } from "./protocol.js";

/**
 * The macOS close chord (`Cmd+W`), routed per focused surface.
 *
 * The application menu deliberately carries no accelerator for this chord:
 * a menu accelerator is consumed by the menu system before any web
 * contents sees the key, so the native work-panel guests could never
 * report it. Each surface instead watches its own `before-input-event`
 * (shell renderer, browser guest, plugin guest), names the surface that
 * held focus, and this module decides what the chord means there. Every
 * platform keeps its own close entry; this helper only ever matches on
 * macOS.
 */

export type CloseShortcutInput = {
  type?: string;
  code?: string;
  meta?: boolean;
  control?: boolean;
  alt?: boolean;
  shift?: boolean;
};

/** True only for an unmodified `Cmd+W` keydown on macOS. */
export function isMacCloseShortcut(
  input: CloseShortcutInput,
  platform: string,
): boolean {
  return (
    platform === "darwin" &&
    input.type === "keyDown" &&
    input.code === "KeyW" &&
    input.meta === true &&
    input.control !== true &&
    input.alt !== true &&
    input.shift !== true
  );
}

/**
 * The source a native guest reports: its own kind only while it is the
 * visible active work-panel surface, otherwise the plain other-surface
 * source that keeps the close-window meaning.
 */
export function guestCloseSource(
  kind: "browserGuest" | "pluginGuest",
  isVisibleActive: boolean,
): CloseShortcutSource {
  return isVisibleActive ? kind : "otherGuest";
}

/**
 * Strong identity for a native guest report, so a guest can only ever
 * close the tab it actually presents. The browser host knows its page's
 * tab id and its stable page id (the host map key, published to the
 * renderer as `BrowserPageInfo.pageId`); the plugin host knows its
 * visible view key (`pluginId/viewId`, the same string a plugin tab
 * carries as its resource). The two browser identities apply to
 * different tab kinds and never both at once: a page-bound tab (created
 * from the page list's View action) is matched strictly by page id —
 * its WorkPanel tab id derives from the page id (`...:page-<pageId>`)
 * and its `pageId` field carries that identity, while the host page
 * keeps the tab id it was created under, so `focusedTabId` alone can
 * never match it, and a tab-id coincidence must not override a page-id
 * mismatch. A session-bound tab carries no page id and is matched by
 * tab id alone. A report whose applicable identity no longer matches
 * the shell's active tab — a session switch raced the keypress — falls
 * back to closing the window instead of closing whatever tab happens
 * to be active.
 */
export type CloseShortcutDetails = {
  focusedTabId?: string | null;
  focusedPageId?: string | null;
  guestResource?: string | null;
};

export type CloseShortcutFacts = CloseShortcutDetails & {
  source: CloseShortcutSource;
  /** Renderer document focus sits inside the work panel (shell surface only). */
  domFocusInWorkPanel: boolean;
  /** The shell store holds an active work-panel tab. */
  hasActiveTab: boolean;
  /** Whether the work panel itself is open; a hidden panel never closes a tab. */
  workPanelOpen: boolean;
  /** The store's active tab id, when one exists. */
  activeTabId?: string | null;
  /** The store's active tab resource (`pluginId/viewId` for plugin tabs). */
  activeTabResource?: string | null;
  /**
   * The store's active tab host page id (`WorkPanelTab.pageId`), set only
   * for page-bound browser tabs created from the page list's View action.
   */
  activeTabPageId?: string | null;
};

export type CloseShortcutAction = "closeTab" | "closeWindow";

/**
 * Decide the chord. The panel must be open with an active tab, and the
 * reporting surface must be that tab's own surface: shell DOM focus
 * inside the panel, the browser guest whose page tab is active — by
 * strict page id for page-bound tabs (whose WorkPanel tab id derives
 * from the page id), by tab id for session-bound tabs — or the plugin
 * guest whose view the active tab presents. Everything else —
 * shell focus elsewhere, a hidden panel, no active tab, an inactive
 * guest, or a guest identity that no longer matches the active tab —
 * keeps the plain close-window meaning. Closing the last tab is still
 * `closeTab`: the panel stays open and empty, exactly like the tab
 * strip's close button.
 */
export function decideCloseShortcutAction(
  facts: CloseShortcutFacts,
): CloseShortcutAction {
  if (!facts.workPanelOpen || !facts.hasActiveTab) return "closeWindow";
  switch (facts.source) {
    case "browserGuest":
      // A page-bound active tab is matched by strict page identity only:
      // a tab-id match must never override a page-id mismatch (the two
      // identities describe different tabs in that conflict). Session-bound
      // tabs carry no page id and fall back to the tab-id identity.
      if (facts.activeTabPageId) {
        return facts.focusedPageId &&
          facts.activeTabPageId === facts.focusedPageId
          ? "closeTab"
          : "closeWindow";
      }
      return facts.focusedTabId &&
        facts.activeTabId === facts.focusedTabId
        ? "closeTab"
        : "closeWindow";
    case "pluginGuest":
      return facts.guestResource &&
        facts.activeTabResource === facts.guestResource
        ? "closeTab"
        : "closeWindow";
    case "renderer":
      return facts.domFocusInWorkPanel ? "closeTab" : "closeWindow";
    case "otherGuest":
      return "closeWindow";
    default: {
      const unhandled: never = facts.source;
      void unhandled;
      return "closeWindow";
    }
  }
}

/**
 * Whether the document's focused element is inside the work panel. The
 * panel aside is the landmark; only the shell renderer's own focus is
 * judged this way — native guests report their surface directly and the
 * shell document focus is stale while a guest owns the keyboard.
 */
export function isDomFocusInWorkPanel(doc: {
  activeElement?: {
    closest?: (selector: string) => unknown;
  } | null;
}): boolean {
  const active = doc.activeElement;
  if (!active || typeof active.closest !== "function") return false;
  return active.closest('[data-testid="work-panel"]') !== null;
}
