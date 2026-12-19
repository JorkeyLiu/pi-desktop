import type { UiMessage } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { isRemoteSession } from "../../lib/remote-session-safety";
import { EMPTY_TRANSCRIPT, transcriptViewMessages } from "../../lib/transcript-reading";
import { subagentHistoryMessages } from "../../lib/subagent-history";
import {
  subagentChainSameDelegateIn,
  type SubagentChainEvidence,
} from "../../lib/subagent-chain";
import {
  activateWorkPanelTabState,
  browserPluginTab,
  browserTabLabel,
  closeWorkPanelTabState,
  closeWorkPanelTabsState,
  createWorkPanelFileRequest,
  emptyWorkPanelContext,
  existingSubagentWorkPanelTab,
  fileWorkPanelTab,
  focusWorkPanelTabState,
  newWorkPanelTab,
  nextWorkPanelFileRequestSeq,
  openBrowserPreviewTabState,
  openWorkPanelTabState,
  reconcilePageBoundTabs,
  reorderWorkPanelTabsState,
  replaceWorkPanelTabState,
  sanitizeWorkPanelTabsState,
  subagentWorkPanelTab,
  switchWorkPanelContextState,
  type WorkPanelContext,
  type WorkPanelTab,
} from "../../lib/work-panel-tabs";
import { WORK_PANEL_COMPACT_MIN_WIDTH } from "../../lib/work-panel-resize";
import { restoreWorkPanelTabs } from "../../lib/work-panel-persistence";
import type { AppState } from "../app-state";
import type { StoreAccess } from "./types";

export function currentWorkPanelContext(state: AppState): WorkPanelContext {
  const tabs = sanitizeWorkPanelTabsState({
    tabs: state.workPanelTabs,
    activeTabId: state.activeWorkPanelTabId,
  });
  return {
    tabs: tabs.tabs,
    activeTabId: tabs.activeTabId,
    fileRequest: state.workPanelFileRequest,
  };
}

/**
 * The transcript evidence a session's delegation identities resolve over.
 *
 * The panel and the cards read the session's *effective* transcript — the
 * reading view when one is open, its merge with the live tail otherwise — so
 * identity resolution reads the same rows instead of an unrelated array.
 *
 * Only one array in the store holds a conversation's rows: `messages` belongs
 * to `activeSessionId`, and every update that moves `activeSessionId` moves
 * `messages` with it (selection commit, fork, create, clear), so an equal id is
 * proof of ownership. Any other conversation — including one whose selection is
 * still loading — is read from its own retained pane, never from the rows the
 * outgoing conversation left behind. That is what keeps two conversations'
 * delegation chains from merging into one tab.
 *
 * A focused or restored reading view freezes its snapshot. A resume link issued
 * after that snapshot was taken exists only in the live tail, and a `Task` row
 * the tail has already dropped exists only in the snapshot. Neither may replace
 * the other, so both stay evidence.
 */
function subagentChainEvidence(
  state: AppState,
  sessionId: string,
): SubagentChainEvidence {
  const view = state.transcriptViews[sessionId];
  const live =
    state.activeSessionId === sessionId
      ? state.messages
      : state.retainedTranscripts[sessionId] ?? EMPTY_TRANSCRIPT;
  const evidence: UiMessage[][] = [];
  const displayed = transcriptViewMessages(live, view);
  if (displayed.length) evidence.push(displayed);
  if (live.length && (view?.focus || view?.restored)) evidence.push(live);
  // A delegate page read under its own scope holds the `Task` rows that identify
  // its chain; the main window may no longer carry them. Keeping that page as
  // evidence lets the panel resolve a chain identity without loading every
  // delegate's children into the parent conversation.
  for (const entry of Object.values(state.subagentHistory[sessionId] ?? {})) {
    const rows = subagentHistoryMessages(entry, EMPTY_TRANSCRIPT);
    if (rows.length) evidence.push(rows);
  }
  return evidence;
}

/**
 * Follow the active conversation with its retained panel content.
 *
 * Visibility is intentionally not returned: `workPanelOpen` is shell state the
 * user owns, so selecting, creating, forking into, or resetting a conversation
 * changes which resources the panel shows and never whether the panel is on
 * screen. A closed panel therefore stays closed when the destination's retained
 * context used to be open, and an open panel survives the transitional
 * no-conversation phases those transitions pass through.
 */
export function switchWorkPanelSession(
  state: AppState,
  nextSessionId?: string,
): Pick<
  AppState,
  | "workPanelContexts"
  | "workPanelTabs"
  | "activeWorkPanelTabId"
  | "workPanelFileRequest"
> {
  const switched = switchWorkPanelContextState(
    state.workPanelContexts,
    state.activeSessionId,
    currentWorkPanelContext(state),
    nextSessionId,
  );
  return {
    workPanelContexts: switched.contexts,
    workPanelTabs: switched.visible.tabs,
    activeWorkPanelTabId: switched.visible.activeTabId,
    workPanelFileRequest: switched.visible.fileRequest,
  };
}

/**
 * One conversation's durable resource state, validated for rendering.
 *
 * The same sanitizer the live panel uses repairs the active id and drops
 * unknown kinds, so a record written by an older version can never hand a
 * component a tab it cannot render.
 */
function restoredContext(context: WorkPanelContext): WorkPanelContext {
  const tabs = restoreWorkPanelTabs(context.tabs, context.activeTabId);
  return { tabs: tabs.tabs, activeTabId: tabs.activeTabId, fileRequest: null };
}

/**
 * Project the persisted panel preference onto the sessions that still exist.
 *
 * This runs once, after the host snapshot has selected the startup
 * conversation. The panel opens only while that conversation is a supported
 * existing session, so an empty home never shows a standalone dock. Contexts
 * for deleted, remote, or empty sessions are dropped instead of carried
 * forward, and the restored active file tab receives a fresh request sequence
 * so the file view reloads instead of treating the request as already handled.
 */
export function restoreWorkPanelState(
  state: AppState,
  sessionIds: ReadonlySet<string>,
  persistedOpen: boolean,
): Pick<
  AppState,
  | "workPanelContexts"
  | "workPanelTabs"
  | "activeWorkPanelTabId"
  | "workPanelFileRequest"
  | "workPanelOpen"
> {
  const contexts: Record<string, WorkPanelContext> = {};
  for (const [sessionId, context] of Object.entries(state.workPanelContexts)) {
    if (!sessionIds.has(sessionId) || sessionId.startsWith("remote:")) continue;
    const restored = restoredContext(context);
    if (restored.tabs.length) contexts[sessionId] = restored;
  }
  const visibleId = state.activeSessionId;
  const visible = visibleId
    ? contexts[visibleId] ?? emptyWorkPanelContext()
    : emptyWorkPanelContext();
  const activeTab = visible.tabs.find((tab) => tab.id === visible.activeTabId);
  const fileRequest =
    activeTab && activeTab.kind === "file" && activeTab.resource
      ? createWorkPanelFileRequest(activeTab, nextWorkPanelFileRequestSeq())
      : null;
  if (visibleId && visible.tabs.length) {
    contexts[visibleId] = { ...visible, fileRequest };
  }
  return {
    workPanelContexts: contexts,
    workPanelTabs: visible.tabs,
    activeWorkPanelTabId: visible.activeTabId,
    workPanelFileRequest: fileRequest,
    workPanelOpen:
      state.workPanelOpen ||
      (persistedOpen && Boolean(visibleId && contexts[visibleId])),
  };
}

export type WorkPanelSliceDependencies = StoreAccess & {
  isSessionSelectionPending: (sessionId: string) => boolean;
};

/** The empty side of either invalidation: nothing live, nothing released. */
const EMPTY_PAGE_IDS: ReadonlySet<string> = new Set();

export function createWorkPanelSlice({
  get,
  set,
  isSessionSelectionPending,
}: WorkPanelSliceDependencies): Pick<
  AppState,
  "openSubagentTab"
  | "openWorkPanel"
  | "toggleWorkPanel"
  | "openWorkPanelTab"
  | "openNewWorkPanelTab"
  | "replaceWorkPanelTab"
  | "openWorkPanelTabForSession"
  | "openBrowserPreviewTabForSession"
  | "activateWorkPanelTab"
  | "reorderWorkPanelTabs"
  | "closeWorkPanelTab"
  | "closeWorkPanelTabs"
  | "collapseWorkPanel"
  | "resetWorkPanelContext"
  | "setWorkPanelWidth"
  | "openFileInWorkPanel"
  | "openUrlInWorkPanel"
  | "updateBrowserWorkPanelTab"
  | "releasePageBoundTabs"
  | "reconcilePageBindings"
> {
  const nextFileRequest = (tab?: WorkPanelTab): WorkPanelContext["fileRequest"] => {
    if (!tab || tab.kind !== "file" || !tab.resource) return null;
    return createWorkPanelFileRequest(tab, nextWorkPanelFileRequestSeq());
  };

  /**
   * Algebra shared by the two invalidation entries below: every retained
   * conversation, plus the projection on screen, is measured against the pages
   * the host still owns.
   *
   * A released page is a user decision and takes its tab with it, using the
   * ordinary close fallback so the strip never keeps a dead active id. A page
   * that merely disappeared keeps its tab and loses only the runtime identity.
   * File-request sequencing follows the active tab exactly as a close does.
   *
   * Returns `{}` when no context changed, so a snapshot cannot republish an
   * equal state and re-render the panel.
   */
  const pageBindings = (
    state: AppState,
    livePageIds: ReadonlySet<string>,
    releasedPageIds: ReadonlySet<string>,
  ) => {
    const reconcileContext = (
      context: WorkPanelContext,
    ): WorkPanelContext => {
      const releasedHere = releasedPageIds.size
        ? context.tabs
            .filter((tab) => tab.pageId && releasedPageIds.has(tab.pageId))
            .map((tab) => tab.id)
        : [];
      const base =
        releasedHere.length > 0
          ? closeWorkPanelTabsState(
              { tabs: context.tabs, activeTabId: context.activeTabId },
              releasedHere,
            )
          : { tabs: context.tabs, activeTabId: context.activeTabId };
      const reconciled = reconcilePageBoundTabs(
        base.tabs,
        livePageIds,
        releasedPageIds,
      );
      if (!reconciled.changed && base.tabs === context.tabs) return context;
      const activeTab = reconciled.tabs.find(
        (tab) => tab.id === base.activeTabId,
      );
      const fileRequest = nextFileRequest(activeTab) ?? context.fileRequest;
      return {
        tabs: reconciled.tabs,
        activeTabId: base.activeTabId,
        fileRequest,
      };
    };

    const visible = currentWorkPanelContext(state);
    const visibleNext = reconcileContext(visible);
    const contexts: Record<string, WorkPanelContext> = {};
    let changed = visibleNext !== visible;
    for (const [sessionId, context] of Object.entries(state.workPanelContexts)) {
      const next = reconcileContext(context);
      if (next !== context) changed = true;
      contexts[sessionId] = next;
    }
    if (!changed) return {};
    return {
      workPanelTabs: visibleNext.tabs,
      activeWorkPanelTabId: visibleNext.activeTabId,
      workPanelFileRequest: visibleNext.fileRequest,
      workPanelContexts: contexts,
    };
  };

  return {
  openSubagentTab: (delegationId, title) => {
    const id = delegationId.trim();
    if (!id) return;
    get().openWorkPanelTab(subagentWorkPanelTab(id, title || undefined));
  },

  openWorkPanel: () => {
    // Visibility is shell state, not conversation state: revealing the panel
    // never rewrites the active conversation's retained resources.
    if (!get().activeSessionId) return;
    set({ workPanelOpen: true });
  },

  toggleWorkPanel: () => {
    const state = get();
    if (state.workPanelOpen) {
      state.collapseWorkPanel();
      return;
    }
    state.openWorkPanel();
  },

  openWorkPanelTabForSession: (sessionId, tab) => {
    if (!sessionId) return;
    if (isRemoteSession(get().sessions.find((session) => session.id === sessionId)) || sessionId.startsWith("remote:")) return;
    // The pending eager read for the landed subagent tab, captured during the
    // set below so the history read can start in this same action (see after
    // the set). The holder keeps the assignment inside the updater visible to
    // the outer control flow.
    const pendingRead: {
      value: {
        tabId: string;
        tabKey: string;
        context: WorkPanelContext;
      } | null;
    } = { value: null };
    set((state) => {
      const affectsVisibleSession =
        state.activeSessionId === sessionId &&
        (!isSessionSelectionPending(sessionId));
      const context = affectsVisibleSession
        ? currentWorkPanelContext(state)
        : state.workPanelContexts[sessionId] ?? emptyWorkPanelContext();
      const evidence = subagentChainEvidence(state, sessionId);
      // One child session reaches the strip under several delegation ids, so an
      // open request for any identity of a chain already open lands in that
      // tab. The tab keeps its own id and resource: the surface mounted for it
      // is the same conversation, and retargeting it would remount the view and
      // discard the user's unsent draft, staged images, and scroll position.
      const existing = existingSubagentWorkPanelTab(
        context.tabs,
        tab.kind === "subagent" ? tab.resource : undefined,
        (left, right) => subagentChainSameDelegateIn(evidence, left, right),
      );
      const strip = {
        tabs: context.tabs,
        activeTabId: context.activeTabId,
      };
      const next = existing
        ? focusWorkPanelTabState(strip, existing.id, tab)
        : openWorkPanelTabState(strip, tab);
      const fileRequest = nextFileRequest(tab) ?? context.fileRequest;
      const nextContext: WorkPanelContext = {
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest,
      };
      if (affectsVisibleSession && tab.kind === "subagent") {
        const landed = next.tabs.find((candidate) => candidate.id === next.activeTabId);
        const landedTabId = landed?.kind === "subagent" ? landed.id : null;
        const landedTabKey = landed?.kind === "subagent" ? landed.resource ?? null : null;
        // Only a transition that mounts the landed tab's surface gets the
        // eager read: a new tab, a switch onto the tab, or opening the closed
        // panel. Focusing the tab that is already on screen — a chain alias
        // or a repeated open — leaves the mounted surface untouched, so the
        // tab's own effect remains its only reader.
        const needsMount =
          landedTabId !== null &&
          landedTabKey !== null &&
          !(
            state.workPanelOpen &&
            existing?.id === landedTabId &&
            context.activeTabId === landedTabId
          );
        if (needsMount) {
          pendingRead.value = {
            tabId: landedTabId,
            tabKey: landedTabKey,
            context: nextContext,
          };
        }
      }
      return {
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
        ...(affectsVisibleSession
          ? {
              workPanelOpen: true,
              workPanelTabs: next.tabs,
              activeWorkPanelTabId: next.activeTabId,
              workPanelFileRequest: fileRequest,
            }
          : {}),
      };
    });
    // Start the landed tab's canonical history read now, in the click's own
    // action, instead of waiting for the newly mounted tab's effect: panel
    // mount, chunk load, and the main pane's relayout at its new width all
    // sit between the click and that effect, and the read can fly underneath
    // them. This is the same `ensureSubagentHistory` the tab effect calls,
    // keyed by the tab's own resource, so the effect joins this read in
    // flight (or finds its finished entry) instead of issuing a second.
    // Only a transition that mounts the surface asks for it: focusing a tab
    // already on screen spends nothing. A tab opened for a session that is not
    // on screen keeps the mount-time read: its surface is not being shown
    // yet. The kick is deferred one macrotask so a caller that focuses a
    // search hit in the wake of opening (transcript navigation performs its
    // physical read first, then ensures the focused range) starts its focused
    // read first and this plain read joins it, never the other way around.
    // The deferred recheck drops the kick if the panel closed, the session
    // switched or selection became pending, or the tab's retained context was
    // replaced by any later open, close, or tab switch before this task ran.
    const kick = pendingRead.value;
    if (kick) {
      const { tabId, tabKey, context } = kick;
      setTimeout(() => {
        const state = get();
        if (!state.workPanelOpen) return;
        if (state.activeSessionId !== sessionId) return;
        if (isSessionSelectionPending(sessionId)) return;
        if (state.workPanelContexts[sessionId] !== context) return;
        if (context.activeTabId !== tabId) return;
        const landed = context.tabs.find((tab) => tab.id === tabId);
        if (landed?.kind !== "subagent" || landed.resource !== tabKey) return;
        void state.ensureSubagentHistory({ sessionId, tabKey });
      }, 0);
    }
  },
  openBrowserPreviewTabForSession: (sessionId, location) => {
    if (!sessionId) return;
    if (isRemoteSession(get().sessions.find((session) => session.id === sessionId)) || sessionId.startsWith("remote:")) return;
    // One atomic update: the match reads the latest retained or visible
    // context inside `set`, so a navigation landing between the preview event
    // and this open cannot interleave a duplicate tab.
    set((state) => {
      const affectsVisibleSession =
        state.activeSessionId === sessionId &&
        (!isSessionSelectionPending(sessionId));
      const context = affectsVisibleSession
        ? currentWorkPanelContext(state)
        : state.workPanelContexts[sessionId] ?? emptyWorkPanelContext();
      const strip = {
        tabs: context.tabs,
        activeTabId: context.activeTabId,
      };
      const next = (location ?? "").trim()
        ? openBrowserPreviewTabState(strip, location)
        : openWorkPanelTabState(strip, browserPluginTab());
      const nextContext: WorkPanelContext = {
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest: context.fileRequest,
      };
      return {
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
        ...(affectsVisibleSession
          ? {
              workPanelOpen: true,
              workPanelTabs: next.tabs,
              activeWorkPanelTabId: next.activeTabId,
              workPanelFileRequest: context.fileRequest,
            }
          : {}),
      };
    });
  },
  openWorkPanelTab: (tab) => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    get().openWorkPanelTabForSession(sessionId, tab);
  },
  openNewWorkPanelTab: () => {
    const sessionId = get().activeSessionId;
    if (!sessionId) return;
    get().openWorkPanelTabForSession(sessionId, newWorkPanelTab());
  },
  replaceWorkPanelTab: (sourceTabId, tab) => {
    set((state) => {
      const sessionId = state.activeSessionId;
      if (!sessionId) return {};
      if (isRemoteSession(state.sessions.find((session) => session.id === sessionId)) || sessionId.startsWith("remote:")) return {};
      const next = replaceWorkPanelTabState(
        {
          tabs: state.workPanelTabs,
          activeTabId: state.activeWorkPanelTabId,
        },
        sourceTabId,
        tab,
      );
      const activeTab = next.tabs.find((item) => item.id === next.activeTabId);
      const fileRequest = nextFileRequest(activeTab) ?? state.workPanelFileRequest;
      const nextContext: WorkPanelContext = {
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest,
      };
      return {
        workPanelOpen: true,
        workPanelTabs: next.tabs,
        activeWorkPanelTabId: next.activeTabId,
        workPanelFileRequest: fileRequest,
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
      };
    });
  },
  activateWorkPanelTab: (tabId) => {
    set((state) => {
      const sessionId = state.activeSessionId;
      if (!sessionId) return {};
      const next = activateWorkPanelTabState(
        {
          tabs: state.workPanelTabs,
          activeTabId: state.activeWorkPanelTabId,
        },
        tabId,
      );
      const activeTab = next.tabs.find((tab) => tab.id === next.activeTabId);
      const fileRequest = nextFileRequest(activeTab) ?? state.workPanelFileRequest;
      const nextContext: WorkPanelContext = {
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest,
      };
      return {
        activeWorkPanelTabId: next.activeTabId,
        workPanelFileRequest: fileRequest,
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
      };
    });
  },
  reorderWorkPanelTabs: (sourceTabId, targetTabId, insertAfter) => {
    set((state) => {
      const sessionId = state.activeSessionId;
      if (!sessionId) return {};
      const next = reorderWorkPanelTabsState(
        {
          tabs: state.workPanelTabs,
          activeTabId: state.activeWorkPanelTabId,
        },
        sourceTabId,
        targetTabId,
        insertAfter,
      );
      if (next.tabs === state.workPanelTabs) return {};
      const nextContext: WorkPanelContext = {
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest: state.workPanelFileRequest,
      };
      return {
        workPanelTabs: next.tabs,
        activeWorkPanelTabId: next.activeTabId,
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
      };
    });
  },
  closeWorkPanelTab: (tabId) => {
    const current = get();
    const closing = current.activeSessionId
      ? current.workPanelTabs.find((tab) => tab.id === tabId && tab.resource === "pi.browser/browser")
      : undefined;
    if (current.activeSessionId && closing) {
      void api.pluginViewClose("pi.browser", "browser", {
        sessionId: current.activeSessionId,
        tabId,
        ...(closing.pageId ? { pageId: closing.pageId } : {}),
      }).catch((error) => get().showToast(String(error), { variant: "error" }));
    }
    set((state) => {
      const sessionId = state.activeSessionId;
      if (!sessionId) return {};
      const next = closeWorkPanelTabState(
        {
          tabs: state.workPanelTabs,
          activeTabId: state.activeWorkPanelTabId,
        },
        tabId,
      );
      const activeTab = next.tabs.find((tab) => tab.id === next.activeTabId);
      const fileRequest = nextFileRequest(activeTab) ?? state.workPanelFileRequest;
      const nextContext: WorkPanelContext = {
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest,
      };
      return {
        workPanelTabs: next.tabs,
        activeWorkPanelTabId: next.activeTabId,
        workPanelFileRequest: fileRequest,
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
      };
    });
  },

  closeWorkPanelTabs: (tabIds) => {
    const closingTabIds = [...new Set(tabIds)];
    if (!closingTabIds.length) return;
    const current = get();
    const sessionId = current.activeSessionId;
    if (!sessionId) return;
    const closingTabs = current.workPanelTabs.filter((tab) =>
      closingTabIds.includes(tab.id),
    );
    if (!closingTabs.length) return;
    // Native views are released per tab exactly like a single close. A tab
    // close only removes the view: no runtime, turn, or delegation is stopped.
    for (const tab of closingTabs) {
      if (tab.resource !== "pi.browser/browser") continue;
      void api
        .pluginViewClose("pi.browser", "browser", {
          sessionId,
          tabId: tab.id,
          ...(tab.pageId ? { pageId: tab.pageId } : {}),
        })
        .catch((error) => get().showToast(String(error), { variant: "error" }));
    }
    set((state) => {
      const next = closeWorkPanelTabsState(
        {
          tabs: state.workPanelTabs,
          activeTabId: state.activeWorkPanelTabId,
        },
        closingTabIds,
      );
      if (next.tabs === state.workPanelTabs) return {};
      const activeTab = next.tabs.find((tab) => tab.id === next.activeTabId);
      const fileRequest =
        nextFileRequest(activeTab) ?? state.workPanelFileRequest;
      const nextContext: WorkPanelContext = {
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        fileRequest,
      };
      return {
        workPanelTabs: next.tabs,
        activeWorkPanelTabId: next.activeTabId,
        workPanelFileRequest: fileRequest,
        workPanelContexts: {
          ...state.workPanelContexts,
          [sessionId]: nextContext,
        },
      };
    });
  },
  collapseWorkPanel: () => {
    // The user closes the panel, not a conversation. No active conversation is
    // not a reason to ignore the request: an open panel can outlive one during
    // the transitional phases a select/new/fork/delete passes through.
    if (!get().workPanelOpen) return;
    set({ workPanelOpen: false });
  },
  resetWorkPanelContext: () => {
    set((state) => switchWorkPanelSession(state));
  },
  setWorkPanelWidth: (width) => {
    const committedWidth = Math.round(width);
    // Width is one field of the same durable panel preference the store
    // subscriber writes; the committed value is what persists.
    set({
      workPanelWidth: Math.max(
        WORK_PANEL_COMPACT_MIN_WIDTH,
        committedWidth,
      ),
    });
  },

  openFileInWorkPanel: (path, mimeType, position, options) => {
    get().openWorkPanelTab(fileWorkPanelTab(path, mimeType, position, options));
  },
  updateBrowserWorkPanelTab: (event) => {
    const sessionId = event.sessionId;
    if (!sessionId || !event.tabId || !event.url) return;
    set((state) => {
      const visible = state.activeSessionId === sessionId && !isSessionSelectionPending(sessionId);
      const context = visible ? currentWorkPanelContext(state) : state.workPanelContexts[sessionId];
      if (!context || !context.tabs.some((tab) => tab.id === event.tabId && tab.resource === "pi.browser/browser")) return {};
      const tabs = context.tabs.map((tab) => tab.id === event.tabId
        ? { ...tab, location: event.url, label: !event.isLoading && !event.loadError && event.title ? event.title : browserTabLabel(event.url) }
        : tab);
      return { ...(visible ? { workPanelTabs: tabs } : {}),
        workPanelContexts: { ...state.workPanelContexts, [sessionId]: { ...context, tabs } } };
    });
  },
  openUrlInWorkPanel: (url) => {
    if (isRemoteSession(get().sessions.find((session) => session.id === get().activeSessionId))) return;
    const hasBrowser = get().pluginViews.some(
      (view) => view.pluginId === "pi.browser" && view.viewId === "browser",
    );
    if (!hasBrowser) {
      if (/^https?:\/\//i.test(url.trim())) {
        void api.browserOpenExternal(url.trim());
      }
      return;
    }
    get().openWorkPanelTab(browserPluginTab(url));
  },
  releasePageBoundTabs: (pageIds) => {
    if (!pageIds.length) return;
    set((state) =>
      pageBindings(state, EMPTY_PAGE_IDS, new Set(pageIds)),
    );
  },
  reconcilePageBindings: (livePageIds) => {
    const live = new Set(livePageIds);
    set((state) => pageBindings(state, live, EMPTY_PAGE_IDS));
  },
  };
}
