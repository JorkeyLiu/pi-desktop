import { forgetTranscriptReadingState } from "../../lib/transcript-reading-position";
import i18n from "i18next";
import type { ProjectWorkspace } from "@pi-desktop/shared";
import { api } from "../../lib/api";
import {
  clearLastSelectedSession,
  loadLastSelectedSession,
} from "../../lib/workspace-preferences";
import {
  rememberProject,
  removeRecentProject,
  renameRecentProject,
  setProjectPinned,
} from "../../lib/recent-projects";
import {
  clearSessionPanes,
  releaseSessionPane,
  resolveCurrentProjectPath,
  resolveFocusedSessionId,
} from "../../lib/session-panes";
import {
  clearSessionAsks,
} from "../../lib/pending-asks";
import {
  clearSessionPermissions,
} from "../../lib/pending-permissions";
import {
  projectIsArchived,
  projectIsCollapsed,
  projectIsPinned,
  sessionIsArchived,
  sessionIsPinned,
  sessionIsPending,
  sortProjects,
  sortSessions,
  normalizeProjectName,
  projectWorkspaceFromPath,
  type ProjectMeta,
} from "../../lib/sidebar-preferences";
import {
  sessionPendingToggleAllowed,
} from "../../lib/sidebar-session-status";
import {
  sessionOrderRanks,
  withoutSessionOrder,
} from "../../lib/sidebar-session-order";
import {
  normalizeProjectPath,
  sessionMatchesProject,
} from "../../lib/sidebar-session-groups";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";
import type { StoreAccess } from "./types";
import { switchWorkPanelSession } from "./work-panel-slice";

export type ProjectSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  withProjectDisplayName: (
    workspace: ProjectWorkspace,
    projectMeta: Record<string, ProjectMeta>,
  ) => ProjectWorkspace;
  retainProjectPath: (paths: string[], path: string) => string[];
  removeProjectPath: (paths: string[], path: string) => string[];
  upsertWorkspace: (
    projects: ProjectWorkspace[],
    workspace: ProjectWorkspace,
  ) => ProjectWorkspace[];
  persistCurrentSidebar: (getState: () => AppState) => void;
};

/**
 * Create one logical project group from already-resolved folders and make
 * its primary root the stored fallback (UI-only: an open session keeps
 * focus). The Create project dialog reaches this through a local folder
 * pick and through a git checkout, so both sources share one semantics.
 */
async function createNamedProjectGroup(
  {
    get,
    set,
    runtime,
  }: Pick<ProjectSliceDependencies, "get" | "set" | "runtime">,
  {
    name,
    folders,
    primaryPath,
  }: { name: string; folders: string[]; primaryPath?: string },
): Promise<void> {
  const normalizedName = name.trim();
  if (!normalizedName) {
    throw new Error(i18n.t("errors.projectNameLength"));
  }
  const uniqueFolders = folders.filter(
    (path, index, all) =>
      Boolean(normalizeProjectPath(path)) &&
      all.findIndex(
        (candidate) => normalizeProjectPath(candidate) === normalizeProjectPath(path),
      ) === index,
  );
  if (uniqueFolders.length === 0) {
    throw new Error(i18n.t("project.createFolderRequired"));
  }
  const normalizedPrimary = normalizeProjectPath(primaryPath ?? uniqueFolders[0]);
  const primary =
    uniqueFolders.find((path) => normalizeProjectPath(path) === normalizedPrimary) ??
    uniqueFolders[0];
  const orderedFolders = [
    primary,
    ...uniqueFolders.filter(
      (path) => normalizeProjectPath(path) !== normalizeProjectPath(primary),
    ),
  ];
  const intent = runtime.beginNavigationIntent();
  // Closing a project only removes it from the sidebar. Its host-owned group
  // remains durable, so choosing that one folder again means reopen the group
  // instead of trying to create a duplicate owner for the same path.
  if (orderedFolders.length === 1) {
    const { groups } = await api.listProjectGroups();
    if (!runtime.navigationIntentIsCurrent(intent)) return;
    const selectedPath = normalizeProjectPath(orderedFolders[0]);
    const existing = groups.find((group) =>
      group.roots.some((root) => normalizeProjectPath(root.path) === selectedPath),
    );
    if (existing) {
      const existingPrimary = existing.primaryPath || orderedFolders[0];
      const workspace = await get().activateProject(existingPrimary, {
        navigationIntent: intent,
        preserveOpenSession: true,
      });
      if (!workspace || !runtime.navigationIntentIsCurrent(intent)) return;
      const onboarding = await api.getOnboarding();
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      set({ createProjectDialogOpen: false, createProjectDialogRemoteHostKey: undefined, onboarding, page: "chat" });
      return;
    }
  }
  const created = await api.createProjectGroup(normalizedName, orderedFolders);
  if (!runtime.navigationIntentIsCurrent(intent)) return;
  const groupPrimary = created.group.primaryPath || primary;
  const workspace = await get().activateProject(groupPrimary, {
    navigationIntent: intent,
    preserveOpenSession: true,
  });
  if (!workspace || !runtime.navigationIntentIsCurrent(intent)) return;
  // Keep the existing renderer-local metadata in sync so the sidebar can
  // render the group name immediately; the host group is authoritative on
  // the next archive refresh and for agent context.
  get().renameProject(groupPrimary, normalizedName);
  const onboarding = await api.getOnboarding();
  if (!runtime.navigationIntentIsCurrent(intent)) return;
  set({ createProjectDialogOpen: false, createProjectDialogRemoteHostKey: undefined, onboarding, page: "chat" });
}


/**
 * Release every open pane belonging to `releasedIds` (the archived or closed
 * project's sessions) from the retained order, wherever it sits — head,
 * later, or only reachable through `activeSessionId`/`selectingSessionId`
 * during a cold switch. When the active (or, with no active session, the
 * focused pane) was released, focus falls to the next still-retained pane or
 * to none, and the live transcript projection resets coherently. Sessions
 * outside the released set keep their panes, transcripts, and run state
 * untouched. `activeChanged` tells callers to switch the work-panel context
 * so the released session's tabs cannot render under the next session.
 */
function releaseProjectSessionsFromOpenState(
  state: AppState,
  releasedIds: ReadonlySet<string>,
): {
  retainedSessionIds: string[];
  retainedTranscripts: AppState["retainedTranscripts"];
  activeSessionId: string | undefined;
  selectingSessionId: string | undefined;
  messages: AppState["messages"];
  isRunning: boolean;
  activeChanged: boolean;
} {
  const retainedSessionIds = state.retainedSessionIds.filter(
    (id) => !releasedIds.has(id),
  );
  const retainedTranscripts = Object.fromEntries(
    Object.entries(state.retainedTranscripts ?? {}).filter(
      ([id]) => !releasedIds.has(id),
    ),
  ) as AppState["retainedTranscripts"];
  const activeReleased = Boolean(
    state.activeSessionId && releasedIds.has(state.activeSessionId),
  );
  const selectingReleased = Boolean(
    state.selectingSessionId && releasedIds.has(state.selectingSessionId),
  );
  const focusedId = resolveFocusedSessionId(state);
  const focusedReleased = Boolean(focusedId && releasedIds.has(focusedId));
  let activeSessionId = state.activeSessionId;
  let messages = state.messages;
  let isRunning = state.isRunning;
  let activeChanged = false;
  if (activeReleased || (!state.activeSessionId && focusedReleased)) {
    const next = retainedSessionIds[0];
    activeChanged = next !== state.activeSessionId;
    activeSessionId = next;
    messages = next ? (retainedTranscripts[next] ?? []) : [];
    isRunning = next ? (state.runningSessions?.[next] ?? false) : false;
  }
  return {
    retainedSessionIds,
    retainedTranscripts,
    activeSessionId,
    selectingSessionId: selectingReleased ? undefined : state.selectingSessionId,
    messages,
    isRunning,
    activeChanged,
  };
}

/**
 * Purge renderer-local state for one session whose durable row is already gone
 * (deleted directly, or removed together with its project). This never talks to
 * the host: records and transcripts are deleted before it runs.
 */
function clearLocalSessionState(
  {
    get,
    set,
    runtime,
    withoutRecordKey,
  }: Pick<
    ProjectSliceDependencies,
    "get" | "set" | "runtime" | "withoutRecordKey"
  >,
  id: string,
): void {
  forgetTranscriptReadingState(id);
  runtime.pendingSessionConfigurations.delete(id);
  // One purge owns the cached transcript, its paired history/live
  // provenance, and its byte accounting, so deletion cannot drift.
  runtime.deleteCachedSessionTranscript(id);
  if (get().activeSessionId === id) get().resetWorkPanelContext();
  set((state) => {
    const sessionMeta = { ...state.sessionMeta };
    delete sessionMeta[id];
    const sessions = state.sessions.filter((session) => session.id !== id);
    const runningSessions = { ...state.runningSessions };
    delete runningSessions[id];
    const agentStatuses = { ...state.agentStatuses };
    delete agentStatuses[id];
    const sessionOutcomes = { ...state.sessionOutcomes };
    delete sessionOutcomes[id];
    const queuedPrompts = withoutRecordKey(state.queuedPrompts, id);
    const workPanelContexts = withoutRecordKey(state.workPanelContexts, id);
    const pendingPermissions = clearSessionPermissions(
      state.pendingPermissions,
      id,
    );
    const pendingAsks = clearSessionAsks(state.pendingAsks, id);
    const latestTurnResults = withoutRecordKey(state.latestTurnResults, id);
    const planningStates = withoutRecordKey(state.planningStates, id);
    const pendingPlans = withoutRecordKey(state.pendingPlans, id);
    const planCheckpoints = withoutRecordKey(state.planCheckpoints, id);
    const sessionCompactions = withoutRecordKey(state.sessionCompactions, id);
    const handoffActivities = withoutRecordKey(state.handoffActivities, id);
    const handoffClosedRuns = withoutRecordKey(state.handoffClosedRuns, id);
    const sessionHistory = withoutRecordKey(state.sessionHistory, id);
    // Delegate pages are keyed per session/chain; a removed session releases
    // them with the rest of its renderer-local state.
    const subagentHistory = withoutRecordKey(state.subagentHistory, id);
    const retainedNav = state.navStack.filter(
      (entry) => entry.sessionId !== id,
    );
    const navStack =
      retainedNav.length > 0 ? retainedNav : [{ page: "chat" as const }];
    return {
      ...releaseSessionPane(state, id),
      sessionMeta,
      sessions,
      runningSessions,
      agentStatuses,
      sessionOutcomes,
      queuedPrompts,
      workPanelContexts,
      activeSessionId:
        state.activeSessionId === id ? undefined : state.activeSessionId,
      selectingSessionId:
        state.selectingSessionId === id ? undefined : state.selectingSessionId,
      messages: state.activeSessionId === id ? [] : state.messages,
      isRunning: state.activeSessionId === id ? false : state.isRunning,
      pendingPermissions,
      pendingAsks,
      latestTurnResults,
      planningStates,
      pendingPlans,
      planCheckpoints,
      sessionCompactions,
      handoffActivities,
      handoffClosedRuns,
      sessionHistory,
      subagentHistory,
      navStack,
      navIndex: Math.min(state.navIndex, navStack.length - 1),
    };
  });
}

export function createProjectSlice({
  get,
  set,
  runtime,
  withoutRecordKey,
  withProjectDisplayName,
  retainProjectPath,
  removeProjectPath,
  upsertWorkspace,
  persistCurrentSidebar,
}: ProjectSliceDependencies): Pick<
  AppState,
  | "activateProject"
  | "refreshProject"
  | "openProjectPath"
  | "switchProjectPath"
  | "closeProjectPath"
  | "closeProject"
  | "cloneProject"
  | "openProject"
  | "closeProjectDialog"
  | "createProjectFromFolders"
  | "createProjectFromRemote"
  | "createProjectFromGit"
  | "clearProject"
  | "deleteProject"
  | "toggleSessionPinned"
  | "toggleSessionArchived"
  | "toggleSessionPending"
  | "archiveSession"
  | "restoreSession"
  | "renameSession"
  | "moveSessionProject"
  | "deleteSession"
  | "setSessionSort"
  | "reorderSessions"
  | "setSessionArchiveVisibility"
  | "setSessionView"
  | "setShowArchived"
  | "archiveProject"
  | "toggleProjectPinned"
  | "renameProject"
  | "restoreProject"
  | "restoreProjects"
  | "setProjectCollapsed"
  | "toggleProjectCollapsed"
  | "setProjectSort"
  | "reorderProjects"
  | "getVisibleSessions"
  | "getSortedProjects"
> {
  /**
   * Durable deletes already running, keyed by session id. A second click on the
   * same row joins the work in flight instead of issuing a second destructive
   * call; the entry clears when that work settles, so a failed delete can still
   * be retried.
   */
  const sessionDeletes = new Map<string, Promise<void>>();

  /**
   * One row's durable delete, without the duplicate guard.
   *
   * The row leaves local state as soon as the host accepted the deletion, and
   * the sidebar list is reconciled afterwards on its own. A failed list read
   * reports itself: the deletion already succeeded, so a reconciliation failure
   * must never look like a delete failure or hold up the caller's fallback
   * navigation.
   */
  async function runSessionDelete(
    id: string,
    options?: { refresh?: boolean },
  ): Promise<void> {
    await api.deleteSession(id);
    // The row leaves inventory here. A list read requested before this point
    // still carries it, so its snapshot must not be published over the local
    // removal; the reconciliation below is the read that may publish.
    runtime.invalidateSessionList();
    void api.pluginViewClose("pi.browser", "browser", { sessionId: id })
      .catch((error) => get().showToast(String(error), { variant: "error" }));
    // Deleting the remembered session must not leave launch restoring a row
    // that no longer exists; deleting any other session keeps the preference.
    if (loadLastSelectedSession() === id) clearLastSelectedSession();
    clearLocalSessionState({ get, set, runtime, withoutRecordKey }, id);
    persistCurrentSidebar(get);
    // A caller that removes several rows in one action reloads the list once
    // afterwards, so it asks each row to skip this reconciliation.
    if (options?.refresh === false) return;
    void get()
      .refreshSessions()
      .catch((error) =>
        get().showToast(error instanceof Error ? error.message : String(error), {
          variant: "error",
        }),
      );
  }

  return {
    activateProject: async (path, opts) => {
      const intent = opts?.navigationIntent ?? runtime.beginNavigationIntent();
      const preserveOpenSession = opts?.preserveOpenSession === true;
      const preserveConversation =
        preserveOpenSession || runtime.isSessionSelectionForIntent(intent);
      const requestedPath = path.trim();
      if (!requestedPath) return null;
      // UI-only navigation while a session is on screen updates the stored
      // fallback locally. The host's `workspace.set` switches the single
      // global execution context (host WorkspaceState + persisted
      // currentProjectId + Electron currentWorkspacePath), so it must not
      // run under a focused session; session-driven alignment re-syncs it
      // when a session from that project is actually opened/created.
      const skipHostSet =
        preserveOpenSession && resolveFocusedSessionId(get()) !== undefined;
      let workspace: ProjectWorkspace | null;
      if (skipHostSet) {
        const known = get().openProjects.find(
          (project) =>
            normalizeProjectPath(project.path) ===
            normalizeProjectPath(requestedPath),
        );
        workspace = withProjectDisplayName(
          known ?? projectWorkspaceFromPath(requestedPath),
          get().projectMeta,
        );
      } else {
        const result = await api.setProject(requestedPath);
        if (!runtime.navigationIntentIsCurrent(intent)) return null;
        workspace = result.workspace
          ? withProjectDisplayName(result.workspace, get().projectMeta)
          : null;
      }
      if (!workspace?.path) return null;
      if (
        normalizeProjectPath(get().activeProjectPath) !==
          normalizeProjectPath(workspace.path) &&
        !preserveConversation
      ) {
        get().resetWorkPanelContext();
      }

      set((state) => {
        const switchesVisibleProject =
          normalizeProjectPath(state.activeProjectPath) !==
          normalizeProjectPath(workspace.path);
        // Activation never rewrites the retained-tab order: an existing project
        // keeps its place and only a project the user did not have yet is
        // appended as the newest tab.
        const openProjectPaths = retainProjectPath(
          state.openProjectPaths,
          workspace.path,
        );
        const openProjects = upsertWorkspace(state.openProjects, workspace);
        return {
          workspace,
          activeProjectPath: workspace.path,
          openProjectPaths,
          openProjects,
          page: "chat" as const,
          ...(switchesVisibleProject && !preserveConversation
            ? {
                ...clearSessionPanes(),
                activeSessionId: undefined,
                messages: [],
                isRunning: false,
              }
            : {}),
        };
      });
      rememberProject({
        ...(workspace.remote ? { remote: workspace.remote } : {}),
        path: workspace.path,
        name: workspace.name || workspace.path,
        branch: workspace.branch,
      });
      if (projectIsArchived(workspace.path, get().projectMeta)) {
        get().restoreProject(workspace.path);
      } else {
        persistCurrentSidebar(get);
      }
      return workspace;
    },

    refreshProject: async (path) => {
      const requestedKey = normalizeProjectPath(path);
      if (!requestedKey) return null;

      const result = await api.getProject();
      const workspace = result.workspace
        ? withProjectDisplayName(result.workspace, get().projectMeta)
        : null;
      if (
        !workspace?.path ||
        normalizeProjectPath(workspace.path) !== requestedKey
      ) {
        return null;
      }

      let applied = false;
      set((state) => {
        if (normalizeProjectPath(state.activeProjectPath) !== requestedKey) {
          return state;
        }
        applied = true;
        return {
          workspace,
          openProjects: upsertWorkspace(state.openProjects, workspace),
        };
      });
      return applied ? workspace : null;
    },

    // UI-only open (no session selection): adds the tab and updates the
    // stored fallback without evicting an open session.
    openProjectPath: async (path) =>
      get().activateProject(path, { preserveOpenSession: true }),
    switchProjectPath: async (path) => get().activateProject(path),

    closeProjectPath: async (path) => {
      const intent = runtime.beginNavigationIntent();
      const key = normalizeProjectPath(path);
      if (!key) return;
      const state = get();
      // Derived focus names the project only when a session on screen owns
      // it; with no session open the derived value is the stored workspace,
      // so the aligned case below preserves prior behavior exactly.
      const derivedFocus = resolveCurrentProjectPath(state);
      const isFocused = normalizeProjectPath(derivedFocus) === key;
      const isStoredFallback =
        normalizeProjectPath(state.activeProjectPath ?? state.workspace?.path) === key;
      const nextPaths = removeProjectPath(state.openProjectPaths, path);
      if (isFocused && isStoredFallback) {
        // Aligned close (focus and stored fallback agree, or no session is
        // open): activate the newest remaining tab or clear, as before.
        const fallbackPath = nextPaths[nextPaths.length - 1];
        if (fallbackPath) {
          await get().activateProject(fallbackPath, { navigationIntent: intent });
        } else {
          await get().clearProject({ navigationIntent: intent });
        }
        if (!runtime.navigationIntentIsCurrent(intent)) return;
        set((current) => ({
          openProjectPaths: removeProjectPath(current.openProjectPaths, path),
          openProjects: current.openProjects.filter(
            (project) => normalizeProjectPath(project.path) !== key,
          ),
        }));
      } else {
        // Divergent close — renderer-local only: no host call, focus and the
        // open session are preserved unless the closed project owns them.
        // Closing the stored fallback moves it to a still-open project (the
        // focused session's project first, else the newest remaining tab,
        // else clears) so the sidebar cannot resurrect the closed tab.
        // Closing the focused project releases its panes explicitly; focus
        // falls to the next retained pane or none and the stored fallback
        // (another still-open project) stays where it was.
        const closedSessionIds = new Set(
          state.sessions
            .filter((session) => normalizeProjectPath(session.projectPath) === key)
            .map((session) => session.id),
        );
        set((current) => {
          const released = releaseProjectSessionsFromOpenState(current, closedSessionIds);
          let workspace = current.workspace;
          let activeProjectPath = current.activeProjectPath;
          if (isStoredFallback) {
            const focusKey = normalizeProjectPath(resolveCurrentProjectPath(current));
            const fallbackCandidate =
              (focusKey &&
                nextPaths.find((candidate) => normalizeProjectPath(candidate) === focusKey)) ||
              nextPaths[nextPaths.length - 1];
            const fallbackWorkspace = fallbackCandidate
              ? withProjectDisplayName(
                  current.openProjects.find(
                    (project) =>
                      normalizeProjectPath(project.path) ===
                      normalizeProjectPath(fallbackCandidate),
                  ) ?? projectWorkspaceFromPath(fallbackCandidate),
                  current.projectMeta,
                )
              : null;
            workspace = fallbackWorkspace;
            activeProjectPath = fallbackWorkspace?.path;
          }
          return {
            openProjectPaths: removeProjectPath(current.openProjectPaths, path),
            openProjects: current.openProjects.filter(
              (project) => normalizeProjectPath(project.path) !== key,
            ),
            retainedSessionIds: released.retainedSessionIds,
            retainedTranscripts: released.retainedTranscripts,
            activeSessionId: released.activeSessionId,
            selectingSessionId: released.selectingSessionId,
            messages: released.messages,
            isRunning: released.isRunning,
            workspace,
            activeProjectPath,
            ...(released.activeChanged
              ? switchWorkPanelSession(current, released.activeSessionId)
              : {}),
          };
        });
      }
      persistCurrentSidebar(get);
    },
    closeProject: async (path) => get().closeProjectPath(path),

    cloneProject: async (url) => {
      const intent = runtime.beginNavigationIntent();
      const result = await api.cloneProject(url);
      if (!runtime.navigationIntentIsCurrent(intent)) return null;
      if (result.canceled || !result.workspace?.path) return null;
      // Clone adds the project group only; focus moves when a session is
      // created/opened in it, not by the clone itself.
      return get().activateProject(result.workspace.path, {
        navigationIntent: intent,
        preserveOpenSession: true,
      });
    },

    openProject: async (options) => {
      set({ createProjectDialogOpen: true, createProjectDialogRemoteHostKey: options?.remoteHostKey });
    },
    closeProjectDialog: () => {
      set({ createProjectDialogOpen: false, createProjectDialogRemoteHostKey: undefined });
    },
    createProjectFromFolders: async ({ name, folders, primaryPath }) =>
      createNamedProjectGroup(
        { get, set, runtime },
        { name, folders, primaryPath },
      ),
    createProjectFromRemote: async ({ name, hostKey, path }) => {
      const normalizedName = normalizeProjectName(name);
      if (!normalizedName) throw new Error(i18n.t("errors.projectNameLength"));
      const intent = runtime.beginNavigationIntent();
      const { group } = await api.createRemoteProjectGroup(normalizedName, hostKey, path);
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      const workspace = await get().activateProject(group.primaryPath, {
        navigationIntent: intent,
        preserveOpenSession: true,
      });
      if (!workspace || !runtime.navigationIntentIsCurrent(intent)) return;
      get().renameProject(group.primaryPath, normalizedName);
      const onboarding = await api.getOnboarding();
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      set({ createProjectDialogOpen: false, createProjectDialogRemoteHostKey: undefined, onboarding, page: "chat" });
    },
    createProjectFromGit: async ({ name, url, parentPath }) => {
      // Clone first, then create the project through the same group path, so a
      // checkout and a folder pick produce identical project semantics.
      const checkout = await api.cloneProjectInto(url, parentPath);
      await createNamedProjectGroup(
        { get, set, runtime },
        { name, folders: [checkout.path], primaryPath: checkout.path },
      );
    },

    clearProject: async (opts) => {
      const intent = opts?.navigationIntent ?? runtime.beginNavigationIntent();
      const preserveOpenSession = opts?.preserveOpenSession === true;
      const preserveConversation =
        preserveOpenSession || runtime.isSessionSelectionForIntent(intent);
      // Preserving the open session also preserves the host's global
      // workspace: clearing it would switch execution context under the
      // session on screen. The stored fallback clears locally only.
      if (
        !(preserveOpenSession && resolveFocusedSessionId(get()) !== undefined)
      ) {
        await api.clearProject();
      }
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      if (!preserveConversation) get().resetWorkPanelContext();
      set({
        workspace: null,
        activeProjectPath: undefined,
        ...(preserveConversation
          ? {}
          : {
              ...clearSessionPanes(),
              activeSessionId: undefined,
              messages: [],
              isRunning: false,
            }),
      });
      persistCurrentSidebar(get);
      if (!preserveConversation) clearLastSelectedSession();
      const onboarding = await api.getOnboarding();
      if (!runtime.navigationIntentIsCurrent(intent)) return;
      set({ onboarding });
    },

    deleteProject: async (path) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      const removedSessionIds = get()
        .sessions.filter(
          (session) => normalizeProjectPath(session.projectPath) === key,
        )
        .map((session) => session.id);
      // A path the host has no durable row for is not a failure: the local
      // records cleared below are the only thing that can keep such a row
      // visible, so an already-removed project still leaves the desktop.
      await api.removeProject(path);
      for (const id of removedSessionIds) {
        clearLocalSessionState(
          { get, set, runtime, withoutRecordKey },
          id,
        );
      }
      set((state) => {
        const projectMeta = { ...state.projectMeta };
        delete projectMeta[key];
        return { projectMeta };
      });
      try {
        removeRecentProject(path);
      } catch {
        // Recent projects are a best-effort renderer cache.
      }
      const isOpen =
        normalizeProjectPath(get().activeProjectPath) === key ||
        get().openProjectPaths.some(
          (openPath) => normalizeProjectPath(openPath) === key,
        );
      if (isOpen) await get().closeProjectPath(path);
      persistCurrentSidebar(get);
      await get().refreshSessions();
    },

    toggleSessionPinned: (id) => {
      if (!id) return;
      set((state) => {
        const pinned = !sessionIsPinned(id, state.sessionMeta);
        const sessionMeta = {
          ...state.sessionMeta,
          [id]: { ...(state.sessionMeta[id] || {}), pinned },
        };
        const sessions = state.sessions.map((session) =>
          session.id === id ? { ...session, pinned } : session,
        );
        return { sessionMeta, sessions };
      });
      persistCurrentSidebar(get);
    },

    toggleSessionArchived: (id) => {
      if (!id) return;
      set((state) => {
        const archived = !sessionIsArchived(id, state.sessionMeta);
        const sessionMeta = {
          ...state.sessionMeta,
          [id]: { ...(state.sessionMeta[id] || {}), archived },
        };
        const sessions = state.sessions.map((session) =>
          session.id === id ? { ...session, archived } : session,
        );
        return { sessionMeta, sessions };
      });
      persistCurrentSidebar(get);
    },

    // The manual pending mark is sidebar preference state only: flipping it
    // must never touch the session list, the host row, or a task outcome. The
    // action boundary repeats the rule the row control applies, so no caller
    // can flip the flag under live work, a permission, or an unread outcome,
    // can toggle an unselected row whose mark is not rendered, or invent
    // metadata for an id the sidebar does not hold. The selected check matches
    // the row's own selected state (only the chat page paints one).
    toggleSessionPending: (id) => {
      if (!id) return;
      const current = get();
      const allowed = sessionPendingToggleAllowed({
        known: current.sessions.some((session) => session.id === id),
        running: Boolean(current.runningSessions[id]),
        outcome: current.sessionOutcomes[id],
        pending: sessionIsPending(id, current.sessionMeta),
        hasPendingPermission: (current.pendingPermissions[id]?.length ?? 0) > 0,
        selected: current.page === "chat" && current.activeSessionId === id,
      });
      if (!allowed) return;
      set((state) => {
        const pending = !sessionIsPending(id, state.sessionMeta);
        return {
          sessionMeta: {
            ...state.sessionMeta,
            [id]: { ...(state.sessionMeta[id] || {}), pending },
          },
        };
      });
      persistCurrentSidebar(get);
    },

    archiveSession: (id) => {
      if (!id) return;
      set((state) => ({
        sessionMeta: {
          ...state.sessionMeta,
          [id]: { ...(state.sessionMeta[id] || {}), archived: true },
        },
        sessions: state.sessions.map((session) =>
          session.id === id ? { ...session, archived: true } : session,
        ),
      }));
      persistCurrentSidebar(get);
    },

    restoreSession: (id) => {
      if (!id) return;
      set((state) => ({
        sessionMeta: {
          ...state.sessionMeta,
          [id]: { ...(state.sessionMeta[id] || {}), archived: false },
        },
        sessions: state.sessions.map((session) =>
          session.id === id ? { ...session, archived: false } : session,
        ),
      }));
      persistCurrentSidebar(get);
    },

    renameSession: async (id, title) => {
      if (!id) return;
      const nextTitle = title.trim();
      if (!nextTitle) throw new Error(i18n.t("errors.sessionTitleEmpty"));
      const result = await api.renameSession(id, nextTitle);
      if (!result.ok) throw new Error(i18n.t("errors.sessionNotFound"));
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === id ? { ...session, title: nextTitle } : session,
        ),
      }));
      persistCurrentSidebar(get);
    },

    moveSessionProject: async (id, projectPath) => {
      const destinationKey = normalizeProjectPath(projectPath);
      const state = get();
      const session = state.sessions.find((item) => item.id === id);
      if (!id || !session || !destinationKey) return false;
      if (state.runningSessions[id]) return false;
      if (normalizeProjectPath(session.projectPath) === destinationKey) return true;
      if (
        !state.openProjectPaths.some(
          (path) => normalizeProjectPath(path) === destinationKey,
        )
      ) {
        return false;
      }
      const result = await api.moveSessionProject(id, projectPath);
      set((current) => ({
        sessions: current.sessions.map((item) =>
          item.id === id ? { ...item, ...result.session } : item,
        ),
        // A moved session joined a new group, so its old rank no longer means
        // anything there; without a rank it lands at the top of that group.
        sessionMeta: withoutSessionOrder(current.sessionMeta, id),
      }));
      persistCurrentSidebar(get);
      return true;
    },

    reorderSessions: (orderedIds) => {
      const ranks = sessionOrderRanks(orderedIds);
      const ids = Object.keys(ranks);
      if (ids.length < 2) return;
      set((state) => {
        const sessionMeta = { ...state.sessionMeta };
        for (const id of ids) {
          sessionMeta[id] = { ...(sessionMeta[id] ?? {}), order: ranks[id] };
        }
        // Dragging is an explicit order choice, exactly like dragging a project
        // title. It stays until the user picks another sort mode.
        return {
          sessionMeta,
          sessionView: { ...state.sessionView, sort: "manual", sortBy: "manual" },
        };
      });
      persistCurrentSidebar(get);
    },

    deleteSession: async (id, options) => {
      if (!id) return;
      // Two clicks on one row, or a row caught by both a batch and its own
      // action, share one durable delete.
      const running = sessionDeletes.get(id);
      if (running) return running;
      const work = runSessionDelete(id, options).finally(() => {
        if (sessionDeletes.get(id) === work) sessionDeletes.delete(id);
      });
      sessionDeletes.set(id, work);
      return work;
    },

    setSessionSort: (sort) => {
      set((state) => ({
        sessionView: { ...state.sessionView, sort, sortBy: sort },
      }));
      persistCurrentSidebar(get);
    },

    setSessionArchiveVisibility: (show) => {
      set((state) => ({
        sessionView: { ...state.sessionView, archived: show, showArchived: show },
      }));
      persistCurrentSidebar(get);
    },

    setSessionView: (view) => {
      if (typeof view === "boolean") {
        get().setSessionArchiveVisibility(view);
        return;
      }
      if (view.sort || view.sortBy) {
        get().setSessionSort(view.sort ?? view.sortBy ?? get().sessionView.sort);
      }
      if (view.archived !== undefined || view.showArchived !== undefined) {
        get().setSessionArchiveVisibility(
          view.archived ?? view.showArchived ?? false,
        );
      }
    },

    setShowArchived: (show) => {
      get().setSessionArchiveVisibility(show);
    },

    archiveProject: (path) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => {
        const projectMeta = {
          ...state.projectMeta,
          [key]: { ...(state.projectMeta[key] || {}), archived: true },
        };
        // Archiving the project that owns the session on screen removes
        // that session from being open; focus then falls to the next
        // still-open pane or to none. No other project is activated and
        // no blank session is manufactured elsewhere. Sessions of the
        // archived project leave the retained pane order; other retained
        // panes stay exactly as they were.
        const archivedSessionIds = new Set(
          state.sessions
            .filter(
              (session) =>
                normalizeProjectPath(session.projectPath) === key,
            )
            .map((session) => session.id),
        );
        // Every archived-project pane leaves the retained order, wherever
        // it sits; when the active (or, with no active session, the focused
        // pane, or an in-flight selecting target) was archived, focus falls
        // to the next still-retained pane or to none.
        const released = releaseProjectSessionsFromOpenState(state, archivedSessionIds);
        const {
          retainedSessionIds,
          retainedTranscripts,
          activeSessionId,
          selectingSessionId,
          messages,
          isRunning,
        } = released;
        // The stored fallback must not keep naming an archived project.
        // It moves silently (renderer-local only) to the newest remaining
        // open, non-archived tab, or clears; that is fallback naming, not
        // focus, and never activates a session.
        let workspace = state.workspace;
        let activeProjectPath = state.activeProjectPath;
        if (
          normalizeProjectPath(state.activeProjectPath ?? state.workspace?.path) ===
          key
        ) {
          const fallbackPath = [...state.openProjectPaths]
            .reverse()
            .find((candidate) => {
              const candidateKey = normalizeProjectPath(candidate);
              return (
                candidateKey !== key &&
                !(candidateKey && projectIsArchived(candidateKey, projectMeta))
              );
            });
          const fallbackWorkspace = fallbackPath
            ? withProjectDisplayName(
                state.openProjects.find(
                  (project) =>
                    normalizeProjectPath(project.path) ===
                    normalizeProjectPath(fallbackPath),
                ) ?? projectWorkspaceFromPath(fallbackPath),
                projectMeta,
              )
            : null;
          workspace = fallbackWorkspace;
          activeProjectPath = fallbackWorkspace?.path;
        }
        return {
          projectMeta,
          retainedSessionIds,
          retainedTranscripts,
          activeSessionId,
          selectingSessionId,
          messages,
          isRunning,
          workspace,
          activeProjectPath,
          // The released session's panel tabs must not render under the
          // session that takes focus.
          ...(released.activeChanged
            ? switchWorkPanelSession(state, released.activeSessionId)
            : {}),
        };
      });
      persistCurrentSidebar(get);
    },

    toggleProjectPinned: (path, requestedPinned) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => {
        const pinned = requestedPinned ?? !projectIsPinned(key, state.projectMeta);
        return {
          projectMeta: {
            ...state.projectMeta,
            [key]: { ...(state.projectMeta[key] || {}), pinned },
          },
        };
      });
      try {
        setProjectPinned(path, projectIsPinned(key, get().projectMeta));
      } catch {
        // The durable recent-project index is optional in restricted contexts.
      }
      persistCurrentSidebar(get);
    },

    renameProject: (path, name) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      const normalizedName = normalizeProjectName(name);
      if (!normalizedName) {
        throw new Error(i18n.t("errors.projectNameLength"));
      }
      set((state) => ({
        projectMeta: {
          ...state.projectMeta,
          [key]: { ...(state.projectMeta[key] || {}), name: normalizedName },
        },
        openProjects: state.openProjects.map((project) =>
          normalizeProjectPath(project.path) === key
            ? { ...project, name: normalizedName }
            : project,
        ),
        workspace:
          state.workspace && normalizeProjectPath(state.workspace.path) === key
            ? { ...state.workspace, name: normalizedName }
            : state.workspace,
      }));
      try {
        renameRecentProject(path, normalizedName);
      } catch {
        // Recent projects are a best-effort renderer cache.
      }
      persistCurrentSidebar(get);
    },

    restoreProject: (path) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => ({
        projectMeta: {
          ...state.projectMeta,
          [key]: { ...(state.projectMeta[key] || {}), archived: false },
        },
      }));
      persistCurrentSidebar(get);
    },

    restoreProjects: (paths) => {
      const keys = new Set<string>();
      for (const path of paths) {
        const key = normalizeProjectPath(path);
        if (key) keys.add(key);
      }
      const archivedKeys = [...keys].filter((key) =>
        projectIsArchived(key, get().projectMeta),
      );
      if (archivedKeys.length === 0) return;
      set((state) => {
        const projectMeta = { ...state.projectMeta };
        for (const key of archivedKeys) {
          projectMeta[key] = { ...(projectMeta[key] || {}), archived: false };
        }
        return { projectMeta };
      });
      persistCurrentSidebar(get);
    },

    setProjectCollapsed: (path, collapsed) => {
      const key = normalizeProjectPath(path);
      if (!key) return;
      set((state) => {
        const next = collapsed ?? !projectIsCollapsed(key, state.projectMeta);
        return {
          projectCollapsed: { ...state.projectCollapsed, [key]: next },
          projectMeta: {
            ...state.projectMeta,
            [key]: { ...(state.projectMeta[key] || {}), collapsed: next },
          },
        };
      });
      persistCurrentSidebar(get);
    },

    toggleProjectCollapsed: (path) => get().setProjectCollapsed(path),

    setProjectSort: (sort) => {
      set({ projectSort: sort });
      persistCurrentSidebar(get);
    },

    reorderProjects: (paths) => {
      const orderedKeys: string[] = [];
      const seen = new Set<string>();
      for (const path of paths) {
        const key = normalizeProjectPath(path);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        orderedKeys.push(key);
      }
      if (orderedKeys.length < 2) return;
      set((state) => {
        const projectMeta = { ...state.projectMeta };
        orderedKeys.forEach((key, index) => {
          projectMeta[key] = { ...(projectMeta[key] || {}), order: index };
        });
        return { projectMeta, projectSort: "manual" };
      });
      persistCurrentSidebar(get);
    },

    getVisibleSessions: (options) => {
      const state = get();
      const includeArchived = options?.includeArchived ?? state.sessionView.archived;
      const scoped =
        options && "projectPath" in options
          ? state.sessions.filter((session) =>
              sessionMatchesProject(session, options.projectPath),
            )
          : state.sessions;
      return sortSessions(
        scoped,
        state.sessionMeta,
        state.sessionView.sort,
        includeArchived,
      );
    },

    getSortedProjects: () => {
      const state = get();
      const projects = state.openProjects.filter(
        (project) => !projectIsArchived(project.path, state.projectMeta),
      );
      return sortProjects(projects, state.projectMeta, state.projectSort);
    },
  };
}
