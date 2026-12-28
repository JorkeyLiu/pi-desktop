import { loadRecentModels } from "../../lib/recent-models";
import type { AppState, AppStateData } from "../app-state";
import { projectWorkspaceFromPath } from "../../lib/sidebar-preferences";
import { loadSidebarPreferences } from "../../lib/sidebar-preferences";
import { loadWorkPanelSnapshot } from "../../lib/work-panel-persistence";

export const initialSidebarPreferences = loadSidebarPreferences();
/**
 * The durable right-panel preference. Contexts load before the host snapshot
 * arrives; the validated projection onto existing sessions, and the panel's
 * open flag, are applied once startup restores a conversation.
 */
export const initialWorkPanelSnapshot = loadWorkPanelSnapshot();


function withProjectDisplayName(
  workspace: NonNullable<AppState["workspace"]>,
  projectMeta: AppState["projectMeta"],
): NonNullable<AppState["workspace"]> {
  const name = projectMeta[workspace.path]?.name;
  return name ? { ...workspace, name } : workspace;
}

/** Values that are stable before the first host bootstrap response arrives. */
export function createInitialState(): AppStateData {
  return {
    ready: false,
    recentModels: loadRecentModels(),
    healthOk: false,
    sessions: [],
    sessionMeta: initialSidebarPreferences.sessionMeta,
    sessionView: {
      ...initialSidebarPreferences.sessionView,
      sortBy: initialSidebarPreferences.sessionView.sort,
      showArchived: initialSidebarPreferences.sessionView.archived,
    },
    openProjects: initialSidebarPreferences.openProjectPaths.map((path) =>
      withProjectDisplayName(
        projectWorkspaceFromPath(path),
        initialSidebarPreferences.projectMeta,
      ),
    ),
    openProjectPaths: initialSidebarPreferences.openProjectPaths,
    createProjectDialogOpen: false,
    createProjectDialogRemoteHostKey: undefined,
    activeProjectPath: undefined,
    lastPrimaryAgentId: initialSidebarPreferences.lastPrimaryAgentId,
    projectMeta: initialSidebarPreferences.projectMeta,
    projectCollapsed: Object.fromEntries(
      Object.entries(initialSidebarPreferences.projectMeta)
        .filter(([, meta]) => meta.collapsed === true)
        .map(([path]) => [path, true]),
    ),
    workPanelOpen: false,
    workPanelTabs: [],
    activeWorkPanelTabId: null,
    workPanelContexts: initialWorkPanelSnapshot.contexts,
    workPanelWidth: initialWorkPanelSnapshot.width,
    workPanelFileRequest: null,
    browserPages: [],
    browserPagesRevision: -1,
    browserManagerOpen: false,
    projectSort: initialSidebarPreferences.projectSort,
    messages: [],
    retainedSessionIds: [],
    dismissedAssistantErrorMessages: {},
    retainedTranscripts: {},
    transcriptViews: {},
    sessionHistory: {},
    subagentHistory: {},
    draftConfiguration: null,
    isRunning: false,
    runningSessions: {},
    agentStatuses: {},
    latestTurnResults: {},
    sessionOutcomes: {},
    sessionCompactions: {},
    handoffActivities: {},
    handoffClosedRuns: {},
    pendingContextRebuilds: {},
    providers: [],
    providerModels: {},
    plugins: [],
    pluginThemes: [],
    pluginViews: [],
    pendingPermissions: {},
    pendingAsks: {},
    queuedPrompts: {},
    planningStates: {},
    pendingPlans: {},
    planCheckpoints: {},
    sessionTodos: {},
    page: "chat",
    settingsTab: "general",
    settingsAnchor: null,
    settingsTabNonce: 0,
    navStack: [{ page: "chat" }],
    navIndex: 0,
    toasts: [],
    notifications: [],
    unreadNotificationCount: 0,
    composerPrefill: null,
    error: null,
    errorCode: null,
    errorRetriable: null,
  };
}
