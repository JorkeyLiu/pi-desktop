export type WorkPanelTabKind =
  | "new"
  | "review"
  | "file"
  | "plugin"
  | "subagent";

export type WorkPanelTab = {
  id: string;
  /** Display name captured at open time, used by labels that have no resource. */
  label?: string;
  kind: WorkPanelTabKind;
  resource?: string;
  /**
   * User-link mode (ADR 0342): the file was opened by an explicit user click
   * on an absolute path outside every containment root. Only the chat
   * file-ref opener sets it; the files tab reads user-link channels for it.
   */
  userLink?: boolean;
  /** Guest URL or workspace path for the Browser plugin view (D333). */
  location?: string;
  /**
   * Exact host live-page identity this browser tab presents. Set only by the
   * user's View action, so the surface binds an existing page instead of
   * selecting a session presentation that may already have navigated.
   */
  pageId?: string;
  /** Stored attachment mimeType for extension-less `attachments/<sha256>` images. */
  mimeType?: string;
  /** Optional 1-based line/column for host file tabs (chat `path:line` refs). */
  line?: number;
  column?: number;
};

export type WorkPanelTabsState = {
  tabs: WorkPanelTab[];
  activeTabId: string | null;
};

/**
 * The resource state one conversation owns.
 *
 * Visibility is deliberately absent: whether the panel is on screen is shell
 * UI state (`AppState.workPanelOpen`), so a session switch swaps this content
 * without deciding open/closed. Only the user's toggle and an artifact that
 * targets the visible conversation change visibility.
 */
export type WorkPanelContext = WorkPanelTabsState & {
  fileRequest: {
    path: string;
    seq: number;
    mimeType?: string;
    line?: number;
    column?: number;
    /** Mirrors the opening file tab's user-link mode (ADR 0342). */
    userLink?: boolean;
  } | null;
};

/** Build the file-view request represented by an active file tab. */
export function createWorkPanelFileRequest(
  tab: WorkPanelTab,
  seq: number,
): WorkPanelContext["fileRequest"] {
  if (tab.kind !== "file" || !tab.resource) return null;
  return {
    path: tab.resource,
    seq,
    ...(tab.mimeType ? { mimeType: tab.mimeType } : {}),
    ...(tab.line != null ? { line: tab.line } : {}),
    ...(tab.column != null ? { column: tab.column } : {}),
    ...(tab.userLink ? { userLink: true as const } : {}),
  };
}
/**
 * One monotonic sequence for file-view requests.
 *
 * The counter lives here rather than inside a store slice because both the
 * slice and restart restoration build requests, and the rendering file view
 * consumes a request exactly once per sequence value. A restored request must
 * therefore be newer than anything this renderer already handled.
 */
let workPanelFileRequestSeq = 0;

export function nextWorkPanelFileRequestSeq(): number {
  workPanelFileRequestSeq += 1;
  return workPanelFileRequestSeq;
}

let newWorkPanelTabSequence = 0;

export function emptyWorkPanelContext(): WorkPanelContext {
  return { tabs: [], activeTabId: null, fileRequest: null };
}

/**
 * Swap the visible conversation's panel *content* while retaining the previous
 * conversation's. Visibility is not part of the answer: the destination always
 * inherits whatever open state the shell already has, so a closed panel stays
 * closed and an open panel stays open across select/new/fork/project changes.
 */
export function switchWorkPanelContextState(
  contexts: Record<string, WorkPanelContext>,
  currentSessionId: string | undefined,
  currentVisible: WorkPanelContext,
  nextSessionId: string | undefined,
): { contexts: Record<string, WorkPanelContext>; visible: WorkPanelContext } {
  const sanitizeContext = (context: WorkPanelContext): WorkPanelContext => {
    const sanitized = sanitizeWorkPanelTabsState(context);
    return {
      ...context,
      tabs: sanitized.tabs,
      activeTabId: sanitized.activeTabId,
    };
  };
  // A background artifact can update the retained context while an async
  // session selection still renders the older projection. Retained state wins.
  const retainedCurrent = currentSessionId
    ? sanitizeContext(contexts[currentSessionId] ?? currentVisible)
    : sanitizeContext(currentVisible);
  const nextContexts = currentSessionId
    ? { ...contexts, [currentSessionId]: retainedCurrent }
    : contexts;
  return {
    contexts: nextContexts,
    visible: nextSessionId
      ? sanitizeContext(nextContexts[nextSessionId] ?? emptyWorkPanelContext())
      : emptyWorkPanelContext(),
  };
}

export function toolWorkPanelTab(
  kind: Exclude<WorkPanelTabKind, "new" | "file" | "plugin" | "subagent">,
): WorkPanelTab {
  return { id: kind, kind };
}

/**
 * A temporary launcher page created by the panel's `+` action. Its id is
 * intentionally unique so each click creates a real, independently closable
 * tab instead of toggling a shared menu or reusing one blank state.
 */
export function newWorkPanelTab(): WorkPanelTab {
  newWorkPanelTabSequence += 1;
  return {
    id: `new:${Date.now().toString(36)}-${newWorkPanelTabSequence.toString(36)}`,
    kind: "new",
  };
}

/**
 * A plugin-contributed view (ADR 0104).
 *
 * Keyed by `<pluginId>/<viewId>` so two plugins may ship a view with the same
 * local id, and so re-opening the same view reuses its tab instead of stacking
 * duplicates. Like the tool singletons, a view is a *tool* rather than a
 * transcript resource — see `isToolWorkPanelTab`.
 */
export function pluginWorkPanelTab(pluginId: string, viewId: string): WorkPanelTab {
  const resource = `${pluginId}/${viewId}`;
  return { id: `plugin:${resource}`, kind: "plugin", resource };
}

/**
 * A subagent transcript tab (ADR 0062 delegations).
 *
 * Keyed by the delegation id, so re-opening the same delegate reuses its tab;
 * the store opens through `existingSubagentWorkPanelTab`, so a continuation's
 * own delegation id reuses its chain's tab too, while parallel delegates
 * coexist as independent tabs. The task title is
 * captured at open time so the strip can label the tab before the delegate
 * produced any row; a delegation without one is labelled by the role that ran
 * it, and the strip falls back to its own localized name after that.
 */
export function subagentWorkPanelTab(
  delegationId: string,
  title?: string,
): WorkPanelTab {
  return {
    id: `subagent:${delegationId}`,
    kind: "subagent",
    resource: delegationId,
    ...(title ? { label: title } : {}),
  };
}

/**
 * An already-open tab of the same logical subagent, if the strip has one.
 *
 * One delegation chain reaches the strip under several identities: the
 * dispatch's delegation id, each `Task(resume …)` continuation's own id, and
 * the bare call id a card carries before its handle lands. They are one child,
 * so an open request for any of them reuses the tab the chain already has
 * instead of stacking a second tab that would show the same conversation.
 * `sameDelegate` is the caller's chain resolution — this stays a tab-strip
 * rule, not a transcript read.
 */
export function existingSubagentWorkPanelTab(
  tabs: readonly WorkPanelTab[],
  resource: string | undefined,
  sameDelegate: (left: string, right: string) => boolean,
): WorkPanelTab | undefined {
  const target = resource?.trim();
  if (!target) return undefined;
  return tabs.find((tab) => {
    const held = tab.kind === "subagent" ? tab.resource?.trim() : undefined;
    return held ? sameDelegate(held, target) : false;
  });
}

/**
 * Focus a tab the user asked for that is already open.
 *
 * The tab keeps its own identity — id, resource, and strip position — because
 * the surface mounted for it is that tab's surface: retargeting the tab to the
 * identity just opened would remount the view and drop its local state (an
 * unsent draft, staged images, scroll position) for a conversation the strip
 * was already showing.
 *
 * The captured label is display metadata a later open can improve, so it is
 * filled when the tab never got one and refreshed when the same identity is
 * opened again and carries a newer title. A different identity of the same
 * chain states that chain's later prompt, which is not what the tab is named
 * for, so it never renames the work the chain already named.
 */
export function focusWorkPanelTabState(
  state: WorkPanelTabsState,
  tabId: string,
  fresh?: WorkPanelTab,
): WorkPanelTabsState {
  const index = state.tabs.findIndex((item) => item.id === tabId);
  if (index < 0) return fresh ? openWorkPanelTabState(state, fresh) : state;
  const existing = state.tabs[index];
  const label =
    fresh?.label && (!existing.label || fresh.id === existing.id)
      ? fresh.label
      : existing.label;
  if (label === existing.label) {
    return state.activeTabId === tabId ? state : { ...state, activeTabId: tabId };
  }
  const tabs = [...state.tabs];
  tabs[index] = { ...existing, ...(label === undefined ? {} : { label }) };
  return { tabs, activeTabId: tabId };
}

export const BROWSER_PLUGIN_TAB = {
  pluginId: "pi.browser",
  viewId: "browser",
} as const;

export function browserPluginTab(
  location?: string,
  pageId?: string,
  label?: string,
): WorkPanelTab {
  const base = pluginWorkPanelTab(BROWSER_PLUGIN_TAB.pluginId, BROWSER_PLUGIN_TAB.viewId);
  const target = location?.trim() ?? "";
  if (!target && !pageId) return base;
  // A page-bound tab keeps one id per host page, so a second View focuses the
  // same surface instead of stacking another tab for the same live page.
  const id = pageId
    ? `${base.id}:page-${pageId}`
    : `${base.id}:${Date.now().toString(36)}-${++newWorkPanelTabSequence}`;
  const caption = label?.trim();
  return {
    ...base,
    id,
    ...(target ? { location: target } : {}),
    ...(pageId ? { pageId } : {}),
    ...(target ? { label: caption || browserTabLabel(target) } : caption ? { label: caption } : {}),
  };
}

export function browserPluginTabForReveal(
  tabs: WorkPanelTab[],
  activeTabId: string | null,
  preferredTabId?: string,
): WorkPanelTab {
  const isBrowserTab = (tab: WorkPanelTab) =>
    tab.kind === "plugin" && tab.resource === `${BROWSER_PLUGIN_TAB.pluginId}/${BROWSER_PLUGIN_TAB.viewId}`;
  const preferred = preferredTabId
    ? tabs.find((tab) => tab.id === preferredTabId && isBrowserTab(tab))
    : undefined;
  const active = tabs.find((tab) => tab.id === activeTabId && isBrowserTab(tab));
  const latest = [...tabs].reverse().find(isBrowserTab);
  return preferred ?? active ?? latest ?? browserPluginTab();
}

export function browserTabLabel(location: string): string {
  try { return new URL(location).host || location; } catch { return location.split(/[\\/]/).at(-1) || location; }
}

/**
 * Align page-bound tabs with the pages the host still owns.
 *
 * Two endings look the same from a snapshot but are different decisions.
 *
 * A page the user closed explicitly is in `releasedPageIds`: its tab goes
 * away, because the user asked for the page, not for a blank viewer, and a
 * retained tab would only resurrect the identity on the next conversation
 * switch. A page that vanished on its own — its plugin crashed, reloaded, or
 * unloaded — is simply no longer live: the tab stays where it is and drops
 * only the `pageId`, so the ordinary session/tab restore path shows the
 * location again instead of binding an identity that can only fail.
 *
 * The returned array is the input array when nothing changed, so the caller
 * can publish it only when it differs.
 */
export function reconcilePageBoundTabs(
  tabs: WorkPanelTab[],
  livePageIds: ReadonlySet<string>,
  releasedPageIds: ReadonlySet<string>,
): { tabs: WorkPanelTab[]; changed: boolean } {
  let changed = false;
  const next: WorkPanelTab[] = [];
  for (const tab of tabs) {
    if (!tab.pageId) {
      next.push(tab);
      continue;
    }
    if (releasedPageIds.has(tab.pageId)) {
      changed = true;
      continue;
    }
    if (livePageIds.has(tab.pageId)) {
      next.push(tab);
      continue;
    }
    changed = true;
    const { pageId: _dropped, ...restored } = tab;
    next.push(restored);
  }
  return changed ? { tabs: next, changed } : { tabs, changed };
}

/**
 * Compare key for one agent-previewed page.
 *
 * A preview event carries an absolute workspace file path while the tab's
 * current location is the committed `file://` URL after load (or a URL the
 * page navigated to since), so both sides normalize through the same file
 * canonicalization before comparing. `file:` URLs decode to their local
 * path: a `/C:/…` drive prefix meets the raw `C:/…` spelling, the drive
 * letter folds case, and the remainder keeps its case. A `file:` URL naming
 * another machine keeps its authority in the key, so it never meets the
 * local path with the same remainder. Anything else — notably `http(s)`
 * URLs — compares verbatim, so distinct query/hash pairs never collapse
 * into one tab.
 */
export function normalizeBrowserPreviewLocation(location: string): string {
  const trimmed = location.trim();
  if (/^file:/i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.protocol.toLowerCase() !== "file:") return trimmed;
      const host = url.hostname.toLowerCase();
      const key = `${normalizePreviewFilePath(decodeURIComponent(url.pathname))}${url.search}${url.hash}`;
      if (host && host !== "localhost") {
        return `//${host}${key.startsWith("/") ? key : `/${key}`}`;
      }
      return key;
    } catch {
      return trimmed;
    }
  }
  if (/^\\\\/.test(trimmed) || /^\/\//.test(trimmed)) {
    return normalizePreviewUncPath(trimmed);
  }
  if (/^\//.test(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed) || /^\/[A-Za-z]:\//.test(trimmed)) {
    return normalizePreviewFilePath(trimmed);
  }
  return trimmed;
}

/**
 * Local file path compare key: separators and `.`/`..` canonicalize through
 * the shared helper, a `file:`-URL `/C:/…` drive prefix meets the raw
 * `C:/…` spelling, and only the drive letter folds case.
 */
function normalizePreviewFilePath(path: string): string {
  const withSeparators = path.replace(/\\/g, "/");
  const withoutDriveSlash = withSeparators.replace(/^\/([A-Za-z]:)/, "$1");
  const withDriveCase = withoutDriveSlash.replace(/^([A-Za-z]:)/, (drive) => drive.toUpperCase());
  return normalizeWorkPanelFilePath(withDriveCase);
}

/**
 * UNC compare key: the server keeps authority in the key (folded case, like
 * a `file:` host), while share and path keep their case.
 */
function normalizePreviewUncPath(path: string): string {
  const withoutLeading = path.replace(/\\/g, "/").replace(/^\/+/, "");
  const separator = withoutLeading.indexOf("/");
  const server = (separator < 0 ? withoutLeading : withoutLeading.slice(0, separator)).toLowerCase();
  const rest = separator < 0 ? "" : withoutLeading.slice(separator + 1);
  const normalizedRest = normalizeWorkPanelFilePath(rest);
  return `//${server}/${normalizedRest}`;
}

/** The session's browser tab already showing `location`, if one is open. */
export function findBrowserPreviewTab(
  tabs: readonly WorkPanelTab[],
  location: string | undefined,
): WorkPanelTab | undefined {
  const target = (location ?? "").trim();
  if (!target) return undefined;
  const key = normalizeBrowserPreviewLocation(target);
  const resource = `${BROWSER_PLUGIN_TAB.pluginId}/${BROWSER_PLUGIN_TAB.viewId}`;
  return tabs.find((tab) => {
    if (tab.kind !== "plugin" || tab.resource !== resource || !tab.location) return false;
    return normalizeBrowserPreviewLocation(tab.location) === key;
  });
}

/**
 * Open state for one agent preview: activate the tab already showing the page
 * (identity, metadata, and host page untouched — live reload covers edits),
 * otherwise append a new browser tab. The generic manual factory is unchanged.
 */
export function openBrowserPreviewTabState(
  state: WorkPanelTabsState,
  location: string | undefined,
): WorkPanelTabsState {
  const existing = findBrowserPreviewTab(state.tabs, location);
  if (existing) {
    return state.activeTabId === existing.id ? state : { ...state, activeTabId: existing.id };
  }
  return openWorkPanelTabState(state, browserPluginTab(location));
}

/**
 * The bundled file view (ADR 0241). A chat file reference prefers it, because
 * the file belongs beside the conversation that named it and the view can edit
 * as well as read.
 *
 * Named here exactly as `BROWSER_PLUGIN_TAB` names the side browser. The id is
 * not privileged: when the plugin is absent its view is simply missing from the
 * launcher list, and callers fall back to the host file tab.
 */
export const FILE_MANAGER_PLUGIN_TAB = {
  pluginId: "pi.file-manager",
  viewId: "manager",
} as const;

/** The file view, asked to show one file. */
export function fileManagerPluginTab(location: string): WorkPanelTab {
  return {
    ...pluginWorkPanelTab(
      FILE_MANAGER_PLUGIN_TAB.pluginId,
      FILE_MANAGER_PLUGIN_TAB.viewId,
    ),
    location,
  };
}

/** The identity of one plugin-contributed view, as tabs and manifests key it. */
export type PluginViewRef = { pluginId: string; viewId: string };

/** Whether that view is currently launchable in the work panel. */
export function hasPluginView(
  views: readonly PluginViewRef[],
  target: PluginViewRef,
): boolean {
  return views.some(
    (view) => view.pluginId === target.pluginId && view.viewId === target.viewId,
  );
}

/**
 * The tab the host opens a project file in when the host, not the user, chose
 * the file: the bundled file view whenever it is launchable, and the host file
 * tab otherwise — the same preference and fallback a chat file reference
 * already uses, so a plan or goal artifact lands where the user's other file
 * work lives. The bundle is never required: an absent view leaves the host tab.
 */
export function preferredFileWorkPanelTab(
  path: string,
  pluginViews: readonly PluginViewRef[],
): WorkPanelTab {
  return hasPluginView(pluginViews, FILE_MANAGER_PLUGIN_TAB)
    ? fileManagerPluginTab(path)
    : fileWorkPanelTab(path);
}

export function parsePluginViewRef(
  resource: string | undefined,
): { pluginId: string; viewId: string } | null {
  if (!resource) return null;
  // A plugin id may itself contain dots but never a slash, and a view id is
  // slash-free by manifest validation, so the first separator splits cleanly.
  const separator = resource.indexOf("/");
  if (separator <= 0 || separator === resource.length - 1) return null;
  return {
    pluginId: resource.slice(0, separator),
    viewId: resource.slice(separator + 1),
  };
}

/**
 * Runtime state can briefly outlive a renderer update. Unknown tab kinds must
 * be ignored rather than handed to a component lookup that expects a known
 * icon and renderer.
 */
export function isKnownWorkPanelTab(tab: WorkPanelTab): boolean {
  return (
    Boolean(tab) &&
    (tab.kind === "new" || tab.kind === "review" ||
      tab.kind === "file" || tab.kind === "plugin" ||
      tab.kind === "subagent")
  );
}

export function sanitizeWorkPanelTabsState(
  state: WorkPanelTabsState,
): WorkPanelTabsState {
  const tabs = state.tabs.filter(isKnownWorkPanelTab);
  if (tabs.length === state.tabs.length) return state;
  if (
    state.activeTabId === null ||
    tabs.some((tab) => tab.id === state.activeTabId)
  ) {
    return { tabs, activeTabId: state.activeTabId };
  }

  const activeIndex = state.tabs.findIndex(
    (tab) => tab.id === state.activeTabId,
  );
  return {
    tabs,
    activeTabId:
      tabs[Math.min(Math.max(activeIndex, 0), tabs.length - 1)]?.id ?? null,
  };
}

/**
 * Only plugin-contributed views are launchable tools. Review and file tabs
 * are transcript resources even though their tab ids are singleton-shaped, so
 * they remain visible in the opened-resource section.
 */
export function isToolWorkPanelTab(tab: WorkPanelTab): boolean {
  return tab.kind === "plugin";
}

export function normalizeWorkPanelFilePath(path: string): string {
  const normalizedSeparators = path.replace(/\\/g, "/");
  const absolute = normalizedSeparators.startsWith("/");
  const segments: string[] = [];

  for (const segment of normalizedSeparators.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      const previous = segments.at(-1);
      if (previous && previous !== "..") {
        segments.pop();
      } else if (!absolute) {
        segments.push(segment);
      }
      continue;
    }
    segments.push(segment);
  }

  const normalized = segments.join("/");
  return absolute ? `/${normalized}` : normalized;
}

/**
 * A Windows-absolute spelling: drive-absolute (`C:\…` / `C:/…`) or UNC
 * (`\\host\share…`, optionally already slash-folded to `//host/share…`).
 * Used only to keep a user-link tab's address byte-identical (F-01, ADR 0342):
 * segment normalization would fold a UNC `\\` prefix into a broken path.
 */
export function isWindowsAbsolutePath(path: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(path) || path.startsWith("\\\\") || path.startsWith("//");
}

export function fileWorkPanelTab(
  path: string,
  mimeType?: string,
  position?: { line?: number; column?: number },
  options?: { userLink?: boolean },
): WorkPanelTab {
  // A user-link tab keeps a Windows-absolute spelling verbatim so a UNC
  // prefix survives; every other tab normalizes segments as before.
  const resource = options?.userLink && isWindowsAbsolutePath(path) ? path : normalizeWorkPanelFilePath(path);
  return {
    id: `file:${resource}`,
    kind: "file",
    resource,
    ...(mimeType ? { mimeType } : {}),
    ...(position?.line != null ? { line: position.line } : {}),
    ...(position?.column != null ? { column: position.column } : {}),
    ...(options?.userLink ? { userLink: true as const } : {}),
  };
}

export function openWorkPanelTabState(
  state: WorkPanelTabsState,
  tab: WorkPanelTab,
): WorkPanelTabsState {
  const index = state.tabs.findIndex((item) => item.id === tab.id);
  if (index === -1) {
    return { tabs: [...state.tabs, tab], activeTabId: tab.id };
  }
  const tabs = [...state.tabs];
  tabs[index] = tab;
  return { tabs, activeTabId: tab.id };
}

/** Replace a launcher tab with its selected destination, reusing an open tab. */
export function replaceWorkPanelTabState(
  state: WorkPanelTabsState,
  sourceTabId: string,
  tab: WorkPanelTab,
): WorkPanelTabsState {
  const sourceIndex = state.tabs.findIndex((item) => item.id === sourceTabId);
  if (sourceIndex < 0) return openWorkPanelTabState(state, tab);
  if (sourceTabId === tab.id) return { ...state, activeTabId: tab.id };

  const existingIndex = state.tabs.findIndex(
    (item) => item.id === tab.id && item.id !== sourceTabId,
  );
  if (existingIndex >= 0) {
    return {
      tabs: state.tabs.filter((_, index) => index !== sourceIndex),
      activeTabId: tab.id,
    };
  }

  const tabs = [...state.tabs];
  tabs[sourceIndex] = tab;
  return { tabs, activeTabId: tab.id };
}

export function activateWorkPanelTabState(
  state: WorkPanelTabsState,
  tabId: string,
): WorkPanelTabsState {
  return state.tabs.some((tab) => tab.id === tabId)
    ? { ...state, activeTabId: tabId }
    : state;
}

/** Move one tab before or after another without changing the active tab. */
export function reorderWorkPanelTabsState(
  state: WorkPanelTabsState,
  sourceTabId: string,
  targetTabId: string,
  insertAfter: boolean,
): WorkPanelTabsState {
  const sourceIndex = state.tabs.findIndex((tab) => tab.id === sourceTabId);
  const targetIndex = state.tabs.findIndex((tab) => tab.id === targetTabId);
  if (
    sourceIndex < 0 ||
    targetIndex < 0 ||
    sourceTabId === targetTabId
  ) {
    return state;
  }

  const tabs = [...state.tabs];
  const [source] = tabs.splice(sourceIndex, 1);
  const nextTargetIndex = tabs.findIndex((tab) => tab.id === targetTabId);
  if (!source || nextTargetIndex < 0) return state;
  tabs.splice(nextTargetIndex + (insertAfter ? 1 : 0), 0, source);
  return { tabs, activeTabId: state.activeTabId };
}

export function closeWorkPanelTabState(
  state: WorkPanelTabsState,
  tabId: string,
): WorkPanelTabsState {
  const index = state.tabs.findIndex((tab) => tab.id === tabId);
  if (index === -1) return state;

  const tabs = state.tabs.filter((tab) => tab.id !== tabId);
  if (state.activeTabId !== tabId) return { tabs, activeTabId: state.activeTabId };
  return {
    tabs,
    activeTabId: tabs[Math.min(index, tabs.length - 1)]?.id ?? null,
  };
}

/** Which tabs a strip menu action removes, in strip order. */
export type WorkPanelTabCloseScope = "others" | "right" | "all";

export function workPanelTabCloseTargets(
  tabs: readonly WorkPanelTab[],
  anchorTabId: string,
  scope: WorkPanelTabCloseScope,
): string[] {
  const anchorIndex = tabs.findIndex((tab) => tab.id === anchorTabId);
  if (anchorIndex < 0) return [];
  const closing =
    scope === "all"
      ? tabs
      : scope === "others"
        ? tabs.filter((_, index) => index !== anchorIndex)
        : tabs.slice(anchorIndex + 1);
  return closing.map((tab) => tab.id);
}

/**
 * Close a whole set in one pass. The survivors keep their strip order, and
 * when the active tab is among the closed ones the nearest surviving tab at or
 * after its old position takes selection, falling back to the tab before it —
 * the same rule a single close already applies.
 */
export function closeWorkPanelTabsState(
  state: WorkPanelTabsState,
  tabIds: readonly string[],
): WorkPanelTabsState {
  if (!tabIds.length) return state;
  const closing = new Set(tabIds);
  const tabs = state.tabs.filter((tab) => !closing.has(tab.id));
  if (tabs.length === state.tabs.length) return state;
  if (state.activeTabId === null) return { tabs, activeTabId: null };
  if (!closing.has(state.activeTabId)) return { tabs, activeTabId: state.activeTabId };

  const activeIndex = state.tabs.findIndex((tab) => tab.id === state.activeTabId);
  const anchor = Math.max(activeIndex, 0);
  const nearestAfter = tabs.find(
    (tab) => state.tabs.findIndex((item) => item.id === tab.id) >= anchor,
  );
  const nearestBefore = tabs.at(-1);
  return { tabs, activeTabId: (nearestAfter ?? nearestBefore)?.id ?? null };
}

/**
 * Display labels for the subagent tabs in strip order.
 *
 * Delegates with the same agent name would otherwise render identical tab
 * labels, so a repeated base label gains a 1-based `#n` suffix within its
 * label group; a label that occurs once stays unnumbered. Other tab kinds are
 * unique by construction and are not passed here.
 */
export function subagentTabDisplayLabels(
  baseLabels: readonly string[],
): string[] {
  const counts = new Map<string, number>();
  for (const label of baseLabels) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const seen = new Map<string, number>();
  return baseLabels.map((label) => {
    if ((counts.get(label) ?? 0) <= 1) return label;
    const index = (seen.get(label) ?? 0) + 1;
    seen.set(label, index);
    return `${label}#${index}`;
  });
}
