import type { RecentModel } from "../lib/recent-models";
import type { RemoteProjectTarget } from "../lib/remote-project-session";
import type {
  AgentEventEnvelope,
  BrowserState,
  BrowserPageInfo,
  AgentQueueChangedEvent,
  AgentStatus,
  AppNotification,
  AppSettings,
  AppVersionInfo,
  AskToolResolution,
  ContextCompactionMark,
  Mode,
  ModelInfo,
  OnboardingState,
  PermissionMode,
  PlanProposal,
  PlanningState,
  PluginSummary,
  PluginTheme,
  PluginViewMeta,
  ProjectWorkspace,
  ProviderPublic,
  ReviewFileRollbackResult,
  ReviewRollbackResult,
  SessionDeleteMessageOptionsResult,
  SessionHistoryScope,
  SessionSummary,
  SessionThinkingLevel,
  SessionTodoSnapshot,
  UiMessage,
} from "@pi-desktop/shared";
import type { SettingsTabId } from "../lib/settings-search";
import type { ModelSelectionSource } from "../lib/session-model";
import type { SubagentHistoryBuckets } from "../lib/subagent-history";
import type { SubagentHistoryActions } from "./runtime/subagent-history-runtime";
import type { TranscriptSearchTarget, TranscriptView } from "../lib/transcript-reading";
import type { TranscriptReadingPosition } from "../lib/transcript-reading-position";
import type { StoredHandoffActivity } from "../lib/handoff-visibility";
import type {
  ProjectMeta,
  ProjectSort,
  SessionMeta,
  SessionSort,
} from "../lib/sidebar-preferences";
import type { PermissionQueues } from "../lib/pending-permissions";
import type { AskQueues } from "../lib/pending-asks";
import type {
  ContextRebuildMode,
  ContextRebuildPendingMap,
} from "../lib/context-rebuild";
import type {
  QueuedPromptDirection,
  QueuedPrompts,
} from "../lib/queued-prompts";
import type {
  ComposerDraftSnapshot,
  ComposerPrefill,
} from "../lib/composer-smart-stop";
import type { SidebarSessionOutcome } from "../lib/sidebar-session-status";
import type { WorkPanelContext, WorkPanelTab } from "../lib/work-panel-tabs";

export type { WorkPanelTab } from "../lib/work-panel-tabs";

export type ToastVariant = "info" | "success" | "warning" | "error";

export type ToastItem = {
  id: number;
  message: string;
  variant: ToastVariant;
  /** Auto-dismiss delay in ms; 0 keeps the toast until dismissed. */
  duration: number;
  /** Notification chime is enabled by default. */
  sound: boolean;
};

export type ToastOptions = {
  variant?: ToastVariant;
  /** Override the variant default (4s, error 8s); 0 disables auto-dismiss. */
  duration?: number;
  /** Suppress the default soft chime when another notification surface already played it. */
  sound?: boolean;
};

export type AgentTurnResult = {
  status: "completed" | "failed";
  turnId: string;
  finishedAt: number;
  errorCode?: string;
};

export type PendingPlanRefreshResult = "pending" | "terminal" | "unavailable";

export type SessionHistoryWindow = {
  messageStart: number;
  hasMoreBefore: boolean;
  /**
   * Renderer-internal boundary anchor: the durable page's first row id at
   * physical `messageStart`, captured by `api.getSession` before any live
   * merge. Presence (empty string included) lets the timing statistics
   * load verify its prefix still ends at this window; absence (older
   * windows/hosts) keeps the unanchored clamp semantics. Cache-bound;
   * never persisted, never re-derived from the merged messages array.
   */
  statisticsBoundaryMessageId?: string;
  /**
   * Renderer-internal statistics fence carried with the window (see
   * `SessionDetailWithStatisticsBoundary`): `"legacy"` windows never issue
   * a statistics request; absent keeps older physical-window compatibility.
   */
  statisticsReadMode?: "physical" | "legacy";
  /**
   * The scope this window was read with; absent keeps the legacy physical
   * window. Paging the window keeps reading the same scope.
   */
  scope?: SessionHistoryScope;
  /** A display-capped tail is not canonical action input, even in a short chat. */
  contentLimited?: boolean;
  /**
   * True when this window's delegate child rows arrived reduced
   * (`childPayloadSummary` tagged, display-only). Canonical actions must
   * re-read the full transcript before using any row here as input.
   */
  childPayloadProjected?: boolean;
  /**
   * True when this window's cold delegate child rows were omitted under
   * `projectChildFacts` and their per-call facts ride on the retained `Task`
   * rows (`childRunFacts`, display-only). Like `childPayloadProjected`, such
   * a window is never a full transcript or a valid full action prefix:
   * canonical actions must re-read the full transcript first.
   */
  childRunFactsProjected?: boolean;
};

export type NavigationOptions = {
  /** Reuse an owning navigation's generation across nested async operations. */
  navigationIntent?: number;
  /**
   * UI-only project navigation (folder drops, ProjectsPage Open, clone/create
   * groups, plugin scaffolds, host syncs without a session selection):
   * update the stored workspace fallback WITHOUT evicting the open session
   * or moving project focus, and without calling the host's global
   * `workspace.set`/`workspace.clear` while a session is on screen. Focus
   * moves only when a session is opened/created/selected.
   */
  preserveOpenSession?: boolean;
};

/**
 * Project activation options. Activation never rewrites the retained-tab order,
 * whichever route the user took into the project, so the only options are the
 * owning navigation intent's.
 */
export type ActivateProjectOptions = NavigationOptions;

export type RefreshSessionsOptions = {
  /** Restore archived project presentation state for newly imported sessions. */
  revealImportedProjects?: boolean;
};

/** Toolbar selections retained on the unpersisted new-task draft. */
export type DraftSessionConfiguration = {
  agentId: string;
  thinkingLevel: SessionThinkingLevel;
  providerId?: string;
  modelId?: string;
  /** Provenance of providerId/modelId beside them; absent = automatic. */
  modelSelectionSource?: ModelSelectionSource | null;
  permissionMode?: PermissionMode;
  /** Deprecated wire echo; renderer code reads `agentId`. */
  mode?: Mode;
};


export type AppState = {
  ready: boolean;
  version?: AppVersionInfo;
  healthOk: boolean;
  settings?: AppSettings;
  /** Last builtin/global Agent explicitly selected in the composer. */
  lastPrimaryAgentId?: string;
  sessions: SessionSummary[];
  /** Renderer-owned conversation presentation metadata. */
  sessionMeta: Record<string, SessionMeta>;
  sessionView: SessionView;
  /** Open project tabs and the host's currently active workspace. */
  openProjects: ProjectWorkspace[];
  openProjectPaths: string[];
  createProjectDialogOpen: boolean;
  createProjectDialogRemoteHostKey?: string;
  activeProjectPath?: string;
  projectMeta: Record<string, ProjectMeta>;
  /** Kept as a flat map for lightweight consumers (Sidebar). */
  projectCollapsed: Record<string, boolean>;
  projectSort: ProjectSort;
  activeSessionId?: string;
  /** Composer toolbar choices retained on the draft while it has no session. */
  draftConfiguration: DraftSessionConfiguration | null;
  /** Latest user-selected session while its transcript/workspace is resolving. */
  selectingSessionId?: string;
  messages: UiMessage[];
  /** Renderer-only visibility overrides; never persisted with transcript messages. */
  dismissedAssistantErrorMessages: Record<string, true>;
  /** Session ids whose panes stay mounted, most recently visible first. */
  retainedSessionIds: string[];
  /** Last transcript each retained pane painted. */
  retainedTranscripts: Record<string, UiMessage[]>;
  /** Renderer-owned range metadata for the lazily loaded active transcript. */
  sessionHistory: Record<string, SessionHistoryWindow>;
  /** Reading ranges are separate from the live/runtime transcript projection. */
  transcriptViews: Record<string, TranscriptView>;
  /** Delegate detail pages read from their own scope, per session and chain. */
  subagentHistory: SubagentHistoryBuckets;
  isRunning: boolean;
  /** Run state per session id — sessions run independent agents. */
  runningSessions: Record<string, boolean>;
  /** Runtime-owned phase for explaining quiet intervals in active turns. */
  agentStatuses: Record<string, AgentStatus>;
  /** Latest in-memory result for each session, used by the active transcript. */
  latestTurnResults: Record<string, AgentTurnResult>;
  /** Latest terminal outcome per session for compact sidebar feedback. */
  sessionOutcomes: Record<string, SidebarSessionOutcome>;
  /** Every checkpoint a session has installed, oldest first. */
  sessionCompactions: Record<string, (ContextCompactionMark & { summary?: string })[]>;
  /** Live handoff generation attempts per session, keyed by operation id. */
  handoffActivities: Record<string, Record<string, StoredHandoffActivity>>;
  /**
   * Closed handoff run scopes per session (scope key -> close time): the
   * freshness registry that rejects a first-ever or tombstone-evicted
   * operation's frame when it arrives after its run ended.
   */
  handoffClosedRuns: Record<string, Record<string, number>>;
  /**
   * Rebuilds the runtime accepted that have not reported a task-flow
   * checkpoint outcome yet, keyed by session. A reply to the request only
   * marks the rebuild queued; that session's own compaction events settle it.
   */
  pendingContextRebuilds: ContextRebuildPendingMap;
  providers: ProviderPublic[];
  recentModels: RecentModel[];
  rememberModel: (model: { providerId?: string; modelId?: string }) => void;
  /** Discovered model lists per provider id (composer model menu). */
  providerModels: Record<string, ModelInfo[]>;
  workspace?: ProjectWorkspace | null;
  onboarding?: OnboardingState;
  plugins: PluginSummary[];
  /** Themes contributed by loaded plugins, with their sanitized CSS. */
  pluginThemes: PluginTheme[];
  /** Work panel views contributed by loaded plugins, in menu order. */
  pluginViews: PluginViewMeta[];
  /** Per-session permission queue, oldest first. */
  pendingPermissions: PermissionQueues;
  /** Inline asktool requests, queued per session without an expiry. */
  pendingAsks: AskQueues;
  /** Renderer-owned, in-memory prompt queue, isolated by session. */
  queuedPrompts: QueuedPrompts;
  /** Planning state is durable per session, including sessions outside view. */
  planningStates: Record<string, PlanningState>;
  /** Live host approval rows keyed by session; only pending rows form the gate. */
  pendingPlans: Record<string, PlanProposal>;
  /** Latest immutable Plan checkpoint/execution snapshot per session. */
  planCheckpoints: Record<string, PlanProposal>;
  /** Host-authoritative Todo snapshots keyed by session. */
  sessionTodos: Record<string, SessionTodoSnapshot>;
  applyTodosChanged: (snapshot: SessionTodoSnapshot) => void;
  toasts: ToastItem[];
  notifications: AppNotification[];
  unreadNotificationCount: number;
  /**
   * The one secondary window that is open, with `chat` meaning "none".
   *
   * Settings, Extensions, and Scheduled are in-app floating windows over the
   * chat shell, so this is a single slot rather than a route: at most one
   * window is presented, and switching destinations replaces its content.
   */
  page: "chat" | "scheduled" | "plugins" | "settings";
  /** Tab ids come from the shared settings index. */
  settingsTab: SettingsTabId;
  /** Pending row anchor (i18n key) to flash after landing on a settings tab. */
  settingsAnchor: string | null;
  /** Bumped by every setSettingsTab so a same-tab navigation is observable. */
  settingsTabNonce: number;
  /** Conversation history only; secondary windows are never history entries. */
  navStack: Array<{ page: AppState["page"]; sessionId?: string }>;
  navIndex: number;
  error?: string | null;
  errorCode?: string | null;
  /** Whether the current error is worth a one-click retry. */
  errorRetriable?: boolean | null;
  bootstrap: () => Promise<void>;
  refreshSessions: (options?: RefreshSessionsOptions) => Promise<void>;
  prefetchSession: (id: string) => Promise<void>;
  navigateTranscript: (target: Omit<TranscriptSearchTarget, "requestId">) => Promise<void>;
  /** Open (or reuse) a delegate's own scoped history; never the parent page. */
  ensureSubagentHistory: SubagentHistoryActions["ensureSubagentHistory"];
  loadOlderSubagentHistory: SubagentHistoryActions["loadOlderSubagentHistory"];
  /** Read one newer page of the chain at the panel's bottom boundary. */
  loadNewerSubagentHistory: SubagentHistoryActions["loadNewerSubagentHistory"];
  /** Read the chain's newest page: joined when adjacent, replaced when not. */
  loadLatestSubagentHistory: SubagentHistoryActions["loadLatestSubagentHistory"];
  retrySubagentHistory: SubagentHistoryActions["retrySubagentHistory"];
  restoreTranscriptReading: (sessionId: string, position: TranscriptReadingPosition, signal: AbortSignal) => Promise<boolean>;
  loadTranscriptPage: (sessionId: string, direction: "before" | "after") => Promise<void>;
  returnToLatestTranscript: (sessionId: string) => void;
  selectSession: (
    id: string,
    /**
     * `record` is the user's own navigation. `rememberSelection` defaults to it:
     * a session shown on the user's behalf, such as a restored pending Plan at
     * launch, must not replace the session the user last chose.
     */
    opts?: { record?: boolean; rememberSelection?: boolean } & NavigationOptions,
  ) => Promise<void>;
  newSession: (options?: {
    projectPath?: string | null;
    remoteProject?: RemoteProjectTarget;
    /** Create an isolated session in its own git worktree (ADR 0329). */
    isolated?: boolean;
  }) => Promise<void>;
  forkSession: (id: string) => Promise<void>;
  forkAssistantMessage: (messageId: string, sourceSessionId?: string) => Promise<void>;
  rememberAgent: (
    agent: Pick<import("@pi-desktop/shared").AgentDefinition, "id" | "scope">,
    projectPath?: string,
  ) => void;
  /** Forget remembered picks after an explicit Settings default change. */
  resetAgentDefaults: () => void;
  configureActiveSession: (config: {
    agentId: string;
    providerId?: string;
    modelId?: string;
    /** Provenance of providerId/modelId; only explicit picks send "user". */
    modelSelectionSource?: ModelSelectionSource | null;
    thinkingLevel: SessionThinkingLevel;
    permissionMode?: PermissionMode;
    /** Deprecated wire echo; renderer code passes `agentId`. */
    mode?: Mode;
  }) => Promise<void>;
  /** Returns true once accepted unless concurrent smart Stop restores it. */
  sendPrompt: (
    content: string,
    draft?: ComposerDraftSnapshot,
    targetSessionId?: string,
    onAccepted?: (sessionId: string) => void,
  ) => Promise<boolean>;
  steerPrompt: (content: string, draft?: ComposerDraftSnapshot) => Promise<boolean>;
  enqueuePrompt: (
    content: string,
    draft?: ComposerDraftSnapshot,
    sessionId?: string,
  ) => Promise<boolean>;
  removeQueuedPrompt: (promptId: string) => void;
  /** Move one waiting row past its neighbour; promoted rows stay locked. */
  moveQueuedPrompt: (
    promptId: string,
    direction: QueuedPromptDirection,
  ) => Promise<void>;
  /** Return one waiting row to the composer as an editable draft. */
  editQueuedPrompt: (promptId: string) => void;
  sendQueuedNow: (promptId: string) => Promise<void>;
  refreshQueuedPrompts: (sessionId: string) => Promise<void>;
  applyQueueChanged: (event: AgentQueueChangedEvent) => void;
  /**
   * Ask the runtime to rebuild this session's context (the single hybrid
   * manual action).
   *
   * The optional session is the one whose context is rebuilt (the active one
   * when omitted). The middle mode parameter is retained only for call-site
   * compatibility — callers pass `undefined` there — and is ignored: manual
   * rebuilds send no mode, the runtime owns the projection, and no pending,
   * error, or status state is derived from it. The optional anchor is the
   * inclusive end of an anchored rebuild; absent means the whole transcript
   * is projected.
   */
  rebuildContext: (
    sessionId?: string,
    mode?: ContextRebuildMode,
    anchorMessageId?: string,
  ) => Promise<void>;
  /**
   * Undo the context rebuild in force, restoring the context it replaced.
   * Queued like the rebuild: the inverse lands at the runtime's next safe
   * boundary, and is available only while a rebuild is in effect.
   */
  undoContextRebuild: () => Promise<void>;
  retryAssistantMessage: (messageId: string) => Promise<void>;
  /** Read canonical text before opening a user-message editor. */
  prepareUserMessageEdit: (messageId: string, signal?: AbortSignal) => Promise<UiMessage | null>;
  /** Replace a user prompt and regenerate from it. */
  editUserMessage: (
    messageId: string,
    content: string,
    attachments?: UiMessage["attachments"],
  ) => Promise<boolean>;
  retryLastPrompt: () => Promise<void>;
  clearError: () => void;
  dismissAssistantErrorMessage: (messageId: string) => void;
  activateMessageRevision: (rootUserId: string, revisionIndex: number) => Promise<void>;
  deleteMessage: (
    messageId: string,
    scope?: "turn" | "after" | "revision",
    expectedRevision?: number,
  ) => Promise<void>;
  loadDeleteMessageOptions: (
    messageId: string,
    signal?: AbortSignal,
  ) => Promise<SessionDeleteMessageOptionsResult | null>;
  rollbackWorkspaceChange: (
    messageId: string,
    snapshotId: string,
  ) => Promise<ReviewRollbackResult | null>;
  /** Restore one file to the bytes this conversation first recorded. */
  rollbackReviewFile: (
    sessionId: string,
    root: string | undefined,
    path: string,
  ) => Promise<ReviewFileRollbackResult | null>;
  abort: () => Promise<void>;
  openProject: (options?: { remoteHostKey?: string }) => Promise<void>;
  closeProjectDialog: () => void;
  createProjectFromRemote: (input: {
    name: string;
    hostKey: string;
    path: string;
  }) => Promise<void>;
  createProjectFromFolders: (input: {
    name: string;
    folders: string[];
    primaryPath: string;
  }) => Promise<void>;
  /** Clone a public git remote into a chosen folder, then create its project. */
  createProjectFromGit: (input: {
    name: string;
    url: string;
    parentPath: string;
  }) => Promise<void>;
  cloneProject: (url: string) => Promise<ProjectWorkspace | null>;
  /** Re-read the active workspace metadata without changing the visible project. */
  refreshProject: (path: string) => Promise<ProjectWorkspace | null>;
  activateProject: (
    path: string,
    opts?: ActivateProjectOptions,
  ) => Promise<ProjectWorkspace | null>;
  openProjectPath: (path: string) => Promise<ProjectWorkspace | null>;
  switchProjectPath: (path: string) => Promise<ProjectWorkspace | null>;
  closeProjectPath: (path: string) => Promise<void>;
  clearProject: (opts?: NavigationOptions) => Promise<void>;
  /**
   * Delete a project and its stored sessions on the host, then drop every
   * renderer-local record of it. A path the host has no durable row for is
   * still removed locally instead of being reported as missing. Host errors
   * (such as a path that belongs to a multi-folder project group) propagate to
   * the caller.
   */
  deleteProject: (path: string) => Promise<void>;
  toggleSessionPinned: (id: string) => void;
  toggleSessionArchived: (id: string) => void;
  /** Flip the device-local manual "still needs me" mark on one session row. */
  toggleSessionPending: (id: string) => void;
  archiveSession: (id: string) => void;
  restoreSession: (id: string) => void;
  renameSession: (id: string, title: string) => Promise<void>;
  /** Move an idle session into an already-known project, preserving history. */
  moveSessionProject: (id: string, projectPath: string) => Promise<boolean>;
  /** Persist a manual session order for one sidebar container. */
  reorderSessions: (orderedIds: string[]) => void;
  /**
   * Delete one session and reload the published list. A batch caller deletes
   * several rows with `refresh: false` and reloads once at the end.
   */
  deleteSession: (id: string, options?: { refresh?: boolean }) => Promise<void>;
  setSessionSort: (sort: SessionSort) => void;
  setSessionArchiveVisibility: (show: boolean) => void;
  setSessionView: (view: Partial<SessionView> | boolean) => void;
  setShowArchived: (show: boolean) => void;
  renameProject: (path: string, name: string) => void;
  toggleProjectPinned: (path: string, pinned?: boolean) => void;
  restoreProject: (path: string) => void;
  restoreProjects: (paths: string[]) => void;
  archiveProject: (path: string) => void;
  setProjectCollapsed: (path: string, collapsed?: boolean) => void;
  toggleProjectCollapsed: (path: string) => void;
  closeProject: (path: string) => Promise<void>;
  setProjectSort: (sort: ProjectSort) => void;
  reorderProjects: (paths: string[]) => void;
  getVisibleSessions: (options?: {
    projectPath?: string | null;
    includeArchived?: boolean;
  }) => SessionSummary[];
  getSortedProjects: () => ProjectWorkspace[];
  refreshProviders: () => Promise<void>;
  /** Load a provider's model list into the cache (no-op when cached). */
  loadProviderModels: (providerId: string) => Promise<void>;
  refreshPlugins: () => Promise<void>;
  /** Reload contributed themes. */
  refreshPluginThemes: () => Promise<void>;
  /** Reload contributed work panel views. */
  refreshPluginViews: () => Promise<void>;
  refreshNotifications: () => Promise<void>;
  /** Returns true only when this event was accepted as a new durable row. */
  receiveNotification: (notification: AppNotification) => boolean;
  markNotificationRead: (id: string) => Promise<void>;
  markAllNotificationsRead: () => Promise<void>;
  clearNotifications: () => Promise<void>;
  openNotification: (id: string) => Promise<void>;
  /** Drop a session's sidebar outcome badge and read its task notifications. */
  acknowledgeSessionOutcome: (sessionId: string) => Promise<void>;
  restorePendingPlan: (sessionId: string) => Promise<PendingPlanRefreshResult>;
  /** Re-read a session's open ask / permission cards from Main (reload recovery). */
  restorePendingInteractive: (sessionId: string) => Promise<void>;
  refreshInteractiveCards: () => Promise<void>;
  handleAgentEvent: (envelope: AgentEventEnvelope) => void;
  /** Open (or switch to) the one secondary window; `chat` closes it. */
  setPage: (page: AppState["page"]) => void;
  setSettingsTab: (tab: AppState["settingsTab"]) => void;
  setSettingsAnchor: (key: string | null) => void;
  /** Traverse conversation history; no-ops while a secondary window is open. */
  navBack: () => void;
  navForward: () => void;
  canNavBack: () => boolean;
  canNavForward: () => boolean;
  resolvePermission: (
    sessionId: string,
    requestId: string,
    decision: "allow-once" | "allow-session" | "deny",
  ) => Promise<void>;
  resolveAsk: (
    sessionId: string,
    resolution: AskToolResolution,
  ) => Promise<void>;
  showToast: (message: string, options?: ToastOptions) => void;
  dismissToast: (id: number) => void;
  composerPrefill: ComposerPrefill | null;
  clearComposerPrefill: () => void;
  workPanelOpen: boolean;
  workPanelTabs: WorkPanelTab[];
  activeWorkPanelTabId: string | null;
  /** Runtime-only work panel state owned by each conversation. */
  workPanelContexts: Record<string, WorkPanelContext>;
  workPanelWidth: number;
  /** Chat-initiated "preview this file" request consumed by the files viewer. */
  workPanelFileRequest: {
    path: string;
    seq: number;
    mimeType?: string;
    line?: number;
    column?: number;
    /** Mirrors the opening file tab's user-link mode (ADR 0342). */
    userLink?: boolean;
  } | null;
  /**
   * Open (or activate) the transcript tab of one delegated subagent, labelling
   * the tab with the task title the card states (role when it has none).
   */
  openSubagentTab: (delegationId: string, title?: string) => void;
  /** Abort one session's running turn, visible or not. */
  abortSession: (sessionId: string) => Promise<void>;
  openWorkPanel: () => void;
  toggleWorkPanel: () => void;
  openWorkPanelTab: (tab: WorkPanelTab) => void;
  /** Create and activate a new blank tool launcher page. */
  openNewWorkPanelTab: () => void;
  /** Open a tool from a blank launcher page, reusing an existing tool tab. */
  replaceWorkPanelTab: (sourceTabId: string, tab: WorkPanelTab) => void;
  openWorkPanelTabForSession: (sessionId: string, tab: WorkPanelTab) => void;
  /**
   * Agent preview open in one originating session: activate the tab already
   * showing `location`, otherwise open a new browser tab. Preview events for
   * a background session update only that session's retained context.
   */
  openBrowserPreviewTabForSession: (sessionId: string, location: string | undefined) => void;
  activateWorkPanelTab: (tabId: string) => void;
  reorderWorkPanelTabs: (
    sourceTabId: string,
    targetTabId: string,
    insertAfter: boolean,
  ) => void;
  closeWorkPanelTab: (tabId: string) => void;
  /**
   * Close several tabs through the same contract as one close: strip order is
   * preserved, a removed active tab hands selection to its nearest survivor,
   * and native/browser view cleanup runs per tab. Nothing stops a runtime.
   */
  closeWorkPanelTabs: (tabIds: readonly string[]) => void;
  collapseWorkPanel: () => void;
  /** Hide the visible panel while retaining its session-owned context. */
  resetWorkPanelContext: () => void;
  setWorkPanelWidth: (width: number) => void;
  openFileInWorkPanel: (
    path: string,
    mimeType?: string,
    position?: { line?: number; column?: number },
    options?: { userLink?: boolean },
  ) => void;
  openUrlInWorkPanel: (url: string) => void;
  updateBrowserWorkPanelTab: (state: BrowserState) => void;
  /** Drop every panel tab bound to a page the user closed explicitly. */
  releasePageBoundTabs: (pageIds: readonly string[]) => void;
  /** Align page-bound tabs with the host's live page identities. */
  reconcilePageBindings: (livePageIds: readonly string[]) => void;
  /** Host-owned live browser pages, mirrored from `browserPages` snapshots. */
  browserPages: BrowserPageInfo[];
  /**
   * Generation of the applied snapshot. A read answered before a later change
   * carries a lower number and is ignored instead of moving the mirror back.
   */
  browserPagesRevision: number;
  /** Whether the live-page manager surface is on screen. */
  browserManagerOpen: boolean;
  /** Pull the authoritative inventory. Read-only: never opens a panel. */
  refreshBrowserPages: () => Promise<void>;
  /** Replace the mirror with one host snapshot. */
  setBrowserPages: (snapshot: unknown) => void;
  openBrowserManager: () => void;
  closeBrowserManager: () => void;
  /** Bind the exact existing page; switches conversation before showing it. */
  viewBrowserPage: (pageId: string) => Promise<void>;
  /** Flip the page's mute choice by explicit identity, then re-read the host. */
  toggleBrowserPageAudio: (pageId: string) => Promise<void>;
  /** Release the exact page and re-read the host inventory. */
  closeBrowserPage: (pageId: string) => Promise<void>;
};

export type AppStateData = {
  [Key in keyof AppState as AppState[Key] extends (
    ...args: never[]
  ) => unknown
    ? never
    : Key]: AppState[Key];
};

export type SessionView = {
  sort: SessionSort;
  /** Alias retained for sidebar consumers that use the explicit name. */
  sortBy?: SessionSort;
  /** Whether archived sessions are included in sidebar queries. */
  archived: boolean;
  showArchived?: boolean;
};
