import { projectPlanHistory } from "./plan-history";
import { guardRemoteInvocation } from "./remote-ipc-safety";
import { isRemoteSession, safeSessionSummary } from "./remote-session-safety";
import { FORK_INITIAL_WINDOW } from "./session-fork";
import type { ModelSelectionSource } from "./session-model";
import type {
  ConfigSyncTestInput,
  ConfigSyncTestResult,
  ScheduledTaskRun,
  ActivationScope,
  AgentCapabilityMove,
  AgentCapabilityQuery,
  AgentEventEnvelope,
  AgentRebuildContextRequest,
  AgentRebuildContextResponse,
  UiMessage,
  MessageRevisionSummary,
  SessionDeleteMessageOptionsResult,
  SessionDeleteMessagesResult,
  SessionDeleteMessagesScope,
  SessionDeleteTailFromResult,
  AgentPromptRequest,
  AgentPromptResponse,
  AgentSteerRequest,
  SpeechStatus,
  SpeechSynthesizeRequest,
  SpeechSynthesizeResult,
  SpeechTranscribeRequest,
  AgentStopResponse,
  AgentStopSubagentsResponse,
  AgentStopSubagentsRequest,
  AgentSteerSubagentRequest,
  AgentSteerSubagentResponse,
  AgentContinueSubagentRequest,
  AgentContinueSubagentResponse,
  AgentQueueChangedEvent,
  AgentQueuePushRequest,
  QueuedTurnSummary,
  AgentStatus,
  AskToolResolution,
  PendingInteractiveRequests,
  AgentInstructionFile,
  AppSettings,
  JevKeyCheckResult,
  CommandShellCatalog,
  AppVersionInfo,
  BrowserAction,
  BrowserState,
  BrowserPagesSnapshot,
  CommandItem,
  ComposerCommand,
  ComposerPasteFile,
  ComposerPastedFile,
  FsChatRefResolveResult,
  FsEntry,
  FsImageDataUrlResult,
  FsIndexResult,
  FsReadResult,
  HostHealth,
  HostStatusEvent,
  MarketSource,
  McpCatalogEntry,
  SkillCatalogEntry,
  ModelInfo,
  McpServerInput,
  McpServerRecord,
  McpServerStatus,
  McpOAuthLoginEvent,
  OnboardingState,
  OAuthLoginEvent,
  OAuthRespondInput,
  OAuthStartResult,
  OAuthVendor,
  PluginSummary,
  PluginPermissionReview,
  PluginSettingDefinition,
  PluginServiceStatus,
  PluginProviderCatalogMeta,
  PluginViewMeta,
  PluginScenicThemesDestinationMeta,
  PluginTheme,
  MarketPluginSummary,
  MarketPluginDetail,
  PluginInstallResult,
  PluginInstallProgress,
  ProjectRecord,
  ProjectGroupRecord,
  ProjectMemory,
  ProjectMemoryEntry,
  ProjectWorkspace,
  ScheduledTask,
  ProviderCreateInput,
  ProviderPublic,
  ProviderReorderInput,
  ProviderUpdateInput,
  Result,
  SessionDetail,
  SessionHistoryReadOptions,
  SessionHistoryScope,
  SessionSearchPage,
  SessionSearchContext,
  SessionSearchContextRequest,
  SessionSummary,
  SessionGetStatisticsResult,
  CreatedSessionWorktree,
  WorktreeMergeOutcome,
  WorktreeMergePreview,
  WorktreePendingWork,
  WorktreeSyncOutcome,
  WorktreeBehindCounts,
  WorktreeProbeResult,
  WorktreeSetupLog,
  SessionCollaborationSummary,
  SessionGetHandoffSummaryRequest,
  SessionGetHandoffSummaryResult,
  TraySessionPreferences,
  ToolPermissionResolution,
  BuiltinSkillRecord,
  UserSkillInput,
  UserSkillRecord,
  WorkspaceDiff,
  AppMenuCommand,
  CloseShortcutDetails,
  CloseShortcutSource,
  AppNotification,
  NativeMenuAction,
  NotificationListResult,
  ReviewFileChangeResult,
  ReviewFileRollbackResult,
  ReviewRollbackResult,
  AgentCatalog,
  AgentCreateInput,
  AgentDefinition,
  AgentDefinitionChangeEvent,
  AgentEnabledQuery,
  AgentMove,
  AgentOrganization,
  AgentScopeQuery,
  AgentTarget,
  AgentUpsertInput,
  RemoteHostProjectsResult,
  RemoteHostBrowseProjectsResult,
  RemoteHostRegisterProjectResult,
  RemoteHostSessionsResult,
  RemoteHostCreateSessionRequest,
  RemoteHostCreateSessionResult,
  RemoteHostSyncProvidersRequest,
  RemoteHostSyncProvidersResult,
  RemoteHostBootstrapRequest,
  RemoteHostBootstrapResult,
  RemoteHostPairRequest,
  RemoteHostPairResult,
  RemoteHostSummary,
  RemoteInteractionUpdate,
  UpdateState,
  WindowControlAction,
  CloseBehavior,
  ConfigSyncApprovalInput,
  ConfigSyncChangePasswordInput,
  ConfigSyncHistoryEntry,
  ConfigSyncMapProjectInput,
  ConfigSyncConfigureInput,
  ConfigSyncRestoreInput,
  ConfigSyncProgress,
  ConfigSyncState,
  TrustedExtensionStatusEvent,
  TrustedExtensionUiPrompt,
  TrustedExtensionUiPromptResponse,
  SessionTodoSnapshot,
  StorageInfo,
} from "@pi-desktop/shared";
import {
  defaultCommandShellForPlatform,
  CLOSE_SHORTCUT_SOURCES,
  IPC,
  isCommandShellId,
  normalizeLargePasteThreshold,
  normalizeAgentId,
  normalizeNetworkProxy,
  normalizeNetworkPolicy,
  normalizeSessionHistoryScope,
  projectChildPayloadsForRead,
  projectChildFactsForRead,
  resolveFontScale,
  normalizeChatContentMaxWidth,
  validateNetworkPolicy,
  validateNetworkProxy,
  validateSpeechSettings,
  JEV_API_KEY_SECRET_REF,
  hasIndependentDelegationRuns,
} from "@pi-desktop/shared";

export type ImportSource = "claude-code" | "opencode" | "codex" | "pi";
// One definition, owned by the shared package (the host and sidecar use the
// same shape); re-exported so existing renderer imports keep working.
import type {
  ModelConfigImportCandidate,
  ModelConfigImportSource,
} from "@pi-desktop/shared";
export type { ModelConfigImportCandidate, ModelConfigImportSource };

export interface ImportCandidate {
  source: ImportSource;
  externalId: string;
  title: string;
  projectPath: string | null;
  model: string | null;
  createdAt: string;
  updatedAt: string;
  /** null when the source file was too large to scan without sampling. */
  messageCount: number | null;
}

export interface ImportRunResult {
  imported: number;
  skipped: number;
  failed: number;
}

// --- External skill / MCP scan-and-import ---------------------------------
// Renderer-side mirrors of the electron-main scanner output so the panel does
// not have to import from `electron/`. Keep the field names in sync with
// `apps/desktop/electron/main/importers/agent-*-scan.ts`.

export type ExternalSkillSourceKind =
  | "claude-user"
  | "claude-project"
  | "pi-user"
  | "pi-project";

export interface ExternalSkillCandidate {
  source: ExternalSkillSourceKind;
  sourcePath: string;
  rootDir?: string;
  shape: "file" | "dir";
  id: string;
  name: string;
  description: string;
  bytes: number;
  warnings: string[];
}

export interface ExternalSkillSourceReport {
  kind: ExternalSkillSourceKind | "error";
  path: string;
  exists: boolean;
  error?: string;
  count: number;
}

export interface ExternalSkillScanResult {
  candidates: ExternalSkillCandidate[];
  sources: ExternalSkillSourceReport[];
}

export interface ExternalSkillImportItem {
  source: ExternalSkillSourceKind;
  sourcePath: string;
  shape: "file" | "dir";
  rootDir?: string;
  id: string;
  name: string;
  description?: string;
}

export interface ExternalSkillImportPayload {
  level: "global" | "project";
  projectPath?: string;
  mode?: "copy" | "link";
  items: ExternalSkillImportItem[];
}

export interface ExternalSkillImportRunResult {
  imported: Array<{ item: ExternalSkillImportItem; skill: UserSkillRecord }>;
  skipped: Array<{ item: ExternalSkillImportItem; reason: string }>;
  failed: Array<{ item: ExternalSkillImportItem; error: string }>;
}

export type ExternalMcpSourceKind =
  | "claude-desktop"
  | "claude-code"
  | "cursor-global"
  | "cursor-project"
  | "codex"
  | "opencode"
  | "chatgpt-desktop";

export interface ExternalMcpCandidate {
  source: ExternalMcpSourceKind;
  sourcePath: string;
  id: string;
  rawKey: string;
  label?: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
  warnings: string[];
}

export interface ExternalMcpSourceReport {
  kind: ExternalMcpSourceKind | "error";
  path: string;
  exists: boolean;
  error?: string;
  count: number;
}

export interface ExternalMcpScanResult {
  candidates: ExternalMcpCandidate[];
  sources: ExternalMcpSourceReport[];
}

export interface ExternalMcpImportItem {
  source: ExternalMcpSourceKind;
  sourcePath: string;
  id: string;
  rawKey: string;
  label?: string;
  description?: string;
  transport: "stdio" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  disabled?: boolean;
}

export interface ExternalMcpImportPayload {
  /** Defaults to global for existing callers. */
  level?: "global" | "project";
  projectPath?: string;
  items: ExternalMcpImportItem[];
}

export interface ExternalMcpImportRunResult {
  imported: Array<{ item: ExternalMcpImportItem; server: McpServerRecord }>;
  skipped: Array<{ item: ExternalMcpImportItem; reason: string }>;
  failed: Array<{ item: ExternalMcpImportItem; error: string }>;
}

declare global {
  interface Window {
    piDesktop?: {
      invoke: <T = unknown>(channel: string, ...args: unknown[]) => Promise<Result<T>>;
      on: (channel: string, listener: (...args: unknown[]) => void) => () => void;
      onLiveVoicePort?: () => () => void;
      channels: typeof IPC;
      platform: NodeJS.Platform;
      /** Authoritative OS locale passed from the main process at window creation. */
      locale?: string;
      /** Resolve a native dropped File to its source path. */
      getDroppedFilePath?: (file: File) => string | null;
    };
  }
}

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  guardRemoteInvocation(channel, args[0]);
  if (!window.piDesktop?.invoke) {
    throw new Error("piDesktop preload bridge unavailable");
  }
  const result = await window.piDesktop.invoke<T>(channel, ...args);
  if (!result.ok) {
    const error = new Error(result.error.message) as Error & {
      code?: string;
      details?: unknown;
    };
    error.code = result.error.code;
    error.details = result.error.details;
    throw error;
  }
  return result.data;
}

/** `session.create` input: summary fields plus the isolation switch. */
export type CreateSessionInput = Partial<SessionSummary> & {
  /** Run the session in its own git worktree (ADR 0329). */
  isolated?: boolean;
  /** Provenance of providerId/modelId beside them; absent/null = automatic. */
  modelSelectionSource?: ModelSelectionSource | null;
};

function normalizeSession(session: SessionSummary): SessionSummary {
  const raw = session as SessionSummary & { mode?: unknown };
  // Only the explicit field names a definition. A record that predates it
  // carries the deprecated generic mode echo, whose `agent` value is the Agent
  // type word and not a definition id, so the builtin default is the identity.
  const agentId = normalizeAgentId(raw.agentId);
  return {
    ...safeSessionSummary(session),
    source: isRemoteSession(session) ? "remote" : session.source ?? "desktop",
    agentId,
    mode: normalizeAgentId(raw.mode ?? agentId),
  };
}

function normalizeSessionDetailScope(
  detail: Pick<SessionDetail, "historyScope">,
): Pick<SessionDetail, "historyScope"> {
  const scope = normalizeSessionHistoryScope(detail.historyScope);
  return scope ? { historyScope: scope } : {};
}
function normalizeSessionDetailOrder(
  detail: Pick<SessionDetail, "order">,
): Pick<SessionDetail, "order"> {
  return detail.order === "announce" ? { order: "announce" } : {};
}
function normalizeSessionDetailProjection(
  detail: Pick<SessionDetail, "mainDisplayProjection">,
): Pick<SessionDetail, "mainDisplayProjection"> {
  return detail.mainDisplayProjection === "childRunFacts"
    ? { mainDisplayProjection: "childRunFacts" }
    : {};
}

function normalizeSessionDetailDelegationRuns(
  detail: Pick<SessionDetail, "delegationRuns">,
): Pick<SessionDetail, "delegationRuns"> {
  // Only the literal `true` echo survives normalization; anything else is
  // the legacy answer (an older host, no opt-in, or a malformed value) and
  // the field stays absent, exactly like an unhonoured facts read.
  return hasIndependentDelegationRuns(detail) ? { delegationRuns: true } : {};
}

/**
 * Renderer-internal boundary anchor for a `getSession` answer: the durable
 * page's first row id, captured from the raw detail before any live merge
 * can reorder rows. Presence (an empty-string id included) claims that the
 * row sits at the detail's physical `messageStart`; absence makes no claim.
 * Never persisted and never sent anywhere except the statistics call that
 * verifies the prefix still ends at this window.
 */
export type SessionDetailWithStatisticsBoundary = SessionDetail & {
  statisticsBoundaryMessageId?: string;
  /**
   * Renderer-internal fence for the statistics read: `"physical"` only for
   * a local MAIN latest physical read; `"legacy"` for every other new
   * read shape (announce/rank, delegation scope, paged cursors, remote).
   * Absence on an older cached window keeps the pre-fence physical
   * compatibility; a token alone never decides eligibility.
   */
  statisticsReadMode?: "physical" | "legacy";
};

function statisticsReadMode(
  detail: SessionDetail | null,
  options: SessionHistoryReadOptions | undefined,
): "physical" | "legacy" | undefined {
  if (!detail) return undefined;
  const isMainRead =
    options?.historyScope?.kind === "main" || detail.historyScope?.kind === "main";
  const isPhysical =
    !isRemoteSession(detail) &&
    isMainRead &&
    options?.announceOrder !== true &&
    detail.order !== "announce" &&
    options?.messageBefore === undefined &&
    options?.messageAround === undefined;
  return isPhysical ? "physical" : "legacy";
}

/**
 * The token exists only on the local MAIN latest physical read: no
 * `announceOrder` (canonical-rank reads are not physical windows), no
 * `messageBefore`/`messageAround` page cursor (older pages anchor to their
 * own reads, not this window's edge), and not a remote session (its cursors
 * are opaque host item coordinates). An empty page claims nothing.
 */
function statisticsBoundaryMessageId(
  detail: SessionDetail | null,
  options: SessionHistoryReadOptions | undefined,
): string | undefined {
  if (!detail || isRemoteSession(detail)) return undefined;
  if (options?.announceOrder === true || detail.order === "announce") return undefined;
  if (options?.messageBefore !== undefined || options?.messageAround !== undefined) {
    return undefined;
  }
  const isMainRead =
    options?.historyScope?.kind === "main" || detail.historyScope?.kind === "main";
  if (!isMainRead) return undefined;
  const first = detail.messages?.[0];
  return first ? first.id : undefined;
}

function normalizeSessionDetail(detail: SessionDetail | null): SessionDetail | null {
  if (!detail) return null;
  const raw = detail as SessionDetail & { mode?: unknown };
  // The summary's identity rule: the explicit id, never the legacy echo.
  const agentId = normalizeAgentId(raw.agentId);
  // The raw echo is re-added below only as the literal `true`; stripping it
  // from the spread keeps an untrusted non-boolean value out of the detail.
  const { delegationRuns: _rawDelegationRuns, ...sessionDetail } = detail;
  return {
    ...safeSessionSummary(sessionDetail),
    agentId,
    messages: projectPlanHistory(sessionDetail.messages, sessionDetail.planHistory ?? [], sessionDetail.id),
    mode: normalizeAgentId(raw.mode ?? agentId),
    // The echo is authoritative: an absent/invalid scope means the
    // transport served the legacy physical transcript, and the reader must
    // keep its legacy behavior rather than filter it locally.
    ...normalizeSessionDetailScope(detail),
    ...normalizeSessionDetailOrder(detail),
    ...normalizeSessionDetailProjection(detail),
    ...normalizeSessionDetailDelegationRuns(detail),
  };
}
// One definition, owned by the shared package (renderer, IPC, and remote
// routing validate the same shape); re-exported so renderer imports keep
// working unchanged.
export type { SessionHistoryReadOptions };
export function normalizeSessionHistoryReadOptions(
  options: SessionHistoryReadOptions,
): SessionHistoryReadOptions {
  const scope = normalizeSessionHistoryScope(options.historyScope);
  const {
    historyScope: _rawScope,
    announceOrder: _rawAnnounce,
    projectChildPayloads: _rawProjectChildPayloads,
    projectChildFacts: _rawProjectChildFacts,
    delegationRuns: _rawDelegationRuns,
    // Stripped so it can never leak via the spread below: the sidecar cold
    // boot reaches the host through its own proxy, never renderer IPC.
    runtimeProjection: _rawRuntimeProjection,
    ...rest
  } = options;
  return {
    ...rest,
    ...(options.announceOrder === true ? { announceOrder: true } : {}),
    ...(scope ? { historyScope: scope } : {}),
    ...(projectChildPayloadsForRead({ ...options, historyScope: scope })
      ? { projectChildPayloads: true as const }
      : {}),
    ...(projectChildFactsForRead({ ...options, historyScope: scope })
      ? { projectChildFacts: true as const }
      : {}),
    // `delegationRuns` only ever rides the carrier actually being sent on
    // this path: an eligible `projectChildFacts` bounded latest main read.
    // A `runtimeProjection` companion is not a carrier here (the sidecar
    // cold boot uses its own host proxy), every other read drops the flag
    // before IPC, so delegation detail reads and older/newer pages never
    // carry it.
    ...(options.delegationRuns === true &&
    projectChildFactsForRead({ ...options, historyScope: scope })
      ? { delegationRuns: true as const }
      : {}),
  };
}

export function normalizeSettings(settings: AppSettings): AppSettings {
  const raw = settings as AppSettings & { defaultMode?: unknown };
  // The default identity follows the same rule as a session: only the explicit
  // field names a definition; a settings record that predates it means the
  // builtin default, whatever generic mode word the echo still carries.
  const defaultAgentId = normalizeAgentId(raw.defaultAgentId);
  return {
    ...settings,
    defaultAgentId,
    defaultMode: normalizeAgentId(raw.defaultMode ?? defaultAgentId),
    infiniteProviderRetry:
      (settings as { infiniteProviderRetry?: unknown }).infiniteProviderRetry === true,
    jevEnabled: (settings as { jevEnabled?: unknown }).jevEnabled === true,
    defaultCommandShell: isCommandShellId(
      (settings as { defaultCommandShell?: unknown }).defaultCommandShell,
    )
      ? (settings as { defaultCommandShell: AppSettings["defaultCommandShell"] })
          .defaultCommandShell
      : defaultCommandShellForPlatform(window.piDesktop?.platform ?? ""),
    largePasteThreshold: normalizeLargePasteThreshold(
      (settings as { largePasteThreshold?: unknown }).largePasteThreshold,
    ),
    fontScale: resolveFontScale(settings),
    networkProxy: normalizeNetworkProxy(
      (settings as { networkProxy?: unknown }).networkProxy,
    ),
    networkPolicy: normalizeNetworkPolicy(
      (settings as { networkPolicy?: unknown }).networkPolicy,
    ),
  };
}

export function validateSettingsWrite(settings: AppSettings): AppSettings {
  // The default primary Agent is the write identity; the deprecated
  // `defaultMode` echo stays in sync for old hosts and readers.
  settings.defaultAgentId = normalizeAgentId(
    (settings as { defaultAgentId?: unknown }).defaultAgentId ??
      (settings as { defaultMode?: unknown }).defaultMode,
  );
  (settings as { defaultMode?: unknown }).defaultMode = settings.defaultAgentId;
  if (
    settings.thinkingDisplayMode !== undefined &&
    settings.thinkingDisplayMode !== "detailed" &&
    settings.thinkingDisplayMode !== "compact"
  ) {
    throw Object.assign(new Error("thinkingDisplayMode is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  const value = settings as AppSettings & {
    fastModelProviderId?: unknown;
    fastModelId?: unknown;
    defaultCommandShell?: unknown;
    largePasteThreshold?: unknown;
    fontScale?: unknown;
    chatContentMaxWidth?: unknown;
    infiniteProviderRetry?: unknown;
    jevEnabled?: unknown;
    smoothStreaming?: unknown;
    updatePreference?: unknown;
    lastNotifiedUpdateVersion?: unknown;
    networkProxy?: unknown;
    networkPolicy?: unknown;
  };
  for (const key of ["fastModelProviderId", "fastModelId"] as const) {
    const candidate = value[key];
    if (
      Object.prototype.hasOwnProperty.call(value, key) &&
      candidate !== undefined &&
      candidate !== null &&
      (typeof candidate !== "string" || candidate.trim().length === 0 || candidate.length > 256)
    ) {
      throw Object.assign(new Error(`${key} is invalid`), { errorCode: "INVALID_PARAMS" });
    }
  }
  const fastModelFields = [value.fastModelProviderId, value.fastModelId];
  const clearedFastModel = fastModelFields[0] === null && fastModelFields[1] === null;
  const unsetFastModel = fastModelFields[0] === undefined && fastModelFields[1] === undefined;
  const configuredFastModel = fastModelFields.every((field) => typeof field === "string" && field.trim().length > 0);
  if (!clearedFastModel && !unsetFastModel && !configuredFastModel) {
    throw Object.assign(new Error("fast model binding is incomplete"), { errorCode: "INVALID_PARAMS" });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "defaultCommandShell") &&
    !isCommandShellId(value.defaultCommandShell)
  ) {
    throw Object.assign(new Error("defaultCommandShell is invalid"), {
      errorCode: "COMMAND_SHELL_INVALID",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "largePasteThreshold") &&
    normalizeLargePasteThreshold(value.largePasteThreshold) !==
      value.largePasteThreshold
  ) {
    throw Object.assign(new Error("largePasteThreshold is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "fontScale") &&
    resolveFontScale({ fontScale: value.fontScale }) !== value.fontScale
  ) {
    throw Object.assign(new Error("fontScale is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (Object.prototype.hasOwnProperty.call(value, "chatContentMaxWidth")) {
    const next = normalizeChatContentMaxWidth(value.chatContentMaxWidth);
    if (next === undefined || next !== value.chatContentMaxWidth) {
      throw Object.assign(new Error("chatContentMaxWidth is invalid"), {
        errorCode: "INVALID_PARAMS",
      });
    }
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "infiniteProviderRetry") &&
    typeof value.infiniteProviderRetry !== "boolean"
  ) {
    throw Object.assign(new Error("infiniteProviderRetry is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "jevEnabled") &&
    typeof value.jevEnabled !== "boolean"
  ) {
    throw Object.assign(new Error("jevEnabled is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "smoothStreaming") &&
    typeof value.smoothStreaming !== "boolean"
  ) {
    throw Object.assign(new Error("smoothStreaming is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "updatePreference") &&
    value.updatePreference !== "automatic" &&
    value.updatePreference !== "manual"
  ) {
    throw Object.assign(new Error("updatePreference is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (
    Object.prototype.hasOwnProperty.call(value, "lastNotifiedUpdateVersion") &&
    (typeof value.lastNotifiedUpdateVersion !== "string" ||
      value.lastNotifiedUpdateVersion.trim().length === 0 ||
      value.lastNotifiedUpdateVersion.length > 128)
  ) {
    throw Object.assign(new Error("lastNotifiedUpdateVersion is invalid"), {
      errorCode: "INVALID_PARAMS",
    });
  }
  if (Object.prototype.hasOwnProperty.call(value, "networkProxy")) {
    const proxy = validateNetworkProxy(value.networkProxy);
    if (!proxy.ok) {
      throw Object.assign(new Error(proxy.error), {
        errorCode: "INVALID_ARGUMENT",
      });
    }
    value.networkProxy = proxy.value;
  }
  if (Object.prototype.hasOwnProperty.call(value, "networkPolicy")) {
    const policy = validateNetworkPolicy(value.networkPolicy);
    if (!policy.ok) {
      throw Object.assign(new Error(policy.error), {
        errorCode: "INVALID_ARGUMENT",
      });
    }
    value.networkPolicy = policy.value;
  }
  if (Object.prototype.hasOwnProperty.call(value, "speech")) {
    (value as AppSettings).speech = validateSpeechSettings(
      (value as { speech?: unknown }).speech,
    );
  }
  return settings;
}

/**
 * The channel on which the renderer asks the host to undo a context rebuild.
 *
 * The shared IPC contract does not publish it yet, so the renderer names the
 * channel here. `IPC.invoke.agentUndoContextRebuild` in `@pi-desktop/shared`
 * carries the same value and replaces this literal verbatim once the transport
 * lane publishes it.
 */
const AGENT_UNDO_CONTEXT_REBUILD = "pi-desktop/agent/undoContextRebuild";


/**
 * The wire copy of transcript rows for a durable write: only the read-only
 * host `chainDescription` title fact is removed, because the host rejects
 * rows carrying it — the fact is derived at read time and the durable row
 * underneath is complete history. `childRunFacts` / `childPayloadSummary`
 * markers are deliberately left untouched: those rows are partial data and
 * must keep failing at the host instead of being laundered into full rows.
 * Rows without the fact keep their identity; the input is never mutated.
 */
function withoutChainDescription(messages: readonly UiMessage[]): UiMessage[] {
  if (!messages.some((message) => message.chainDescription !== undefined)) {
    return messages as UiMessage[];
  }
  return messages.map((message) => {
    if (message.chainDescription === undefined) return message;
    const copy = { ...message };
    delete copy.chainDescription;
    return copy;
  });
}

export const api = {
  getVersion: () => invoke<AppVersionInfo>(IPC.invoke.appGetVersion),
  health: () => invoke<HostHealth>(IPC.invoke.appHealth),
  getOnboarding: () => invoke<OnboardingState>(IPC.invoke.appGetOnboarding),
  dismissOnboarding: () => invoke(IPC.invoke.appDismissOnboarding),
  updatesGetState: () => invoke<UpdateState>(IPC.invoke.updatesGetState),
  updatesCheck: () => invoke<UpdateState>(IPC.invoke.updatesCheck),
  updatesDownload: () => invoke<UpdateState>(IPC.invoke.updatesDownload),
  updatesInstall: () => invoke(IPC.invoke.updatesInstall),
  updatesOpenReleases: () => invoke(IPC.invoke.updatesOpenReleases),
  updatesDismiss: () => invoke(IPC.invoke.updatesDismiss),
  openFeedback: () => invoke(IPC.invoke.appOpenFeedback),
  listNotifications: (input?: { unreadOnly?: boolean; limit?: number }) =>
    invoke<NotificationListResult>(IPC.invoke.notificationList, input ?? {}),
  markNotificationRead: (id: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationMarkRead, { id }),
  markAllNotificationsRead: () =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationMarkAllRead),
  clearNotifications: () =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationClear),
  showNativeNotification: (input: {
    id: string;
    sessionId: string;
    kind: "task" | "interactive";
    title: string;
    body: string;
    /** Durable task timestamp used by Main to reject pre-dismissal replays. */
    createdAt?: string;
  }) => invoke<{ shown: boolean }>(IPC.invoke.notificationShowNative, input),
  setNotificationViewingSession: (sessionId: string | null) =>
    invoke<{ ok: boolean }>(IPC.invoke.notificationSetViewingSession, {
      sessionId,
    }),
  listSessions: () =>
    invoke<{ sessions: SessionSummary[] }>(IPC.invoke.sessionList).then((result) => ({
      ...result,
      sessions: result.sessions.map(normalizeSession),
    })),
  createSession: (input?: CreateSessionInput) =>
    invoke<{ session: SessionSummary; worktree?: CreatedSessionWorktree }>(
      IPC.invoke.sessionCreate,
      input ?? {},
    ).then((result) => ({ ...result, session: normalizeSession(result.session) })),
  /** Isolated sessions in git worktrees (ADR 0329). No call returns a path. */
  probeWorktree: (projectPath: string) =>
    invoke<WorktreeProbeResult>(IPC.invoke.worktreeProbe, { projectPath }),
  previewWorktreeMerge: (sessionId: string) =>
    invoke<WorktreeMergePreview>(IPC.invoke.worktreePreview, { sessionId }),
  mergeWorktree: (sessionId: string, previewToken: string) =>
    invoke<WorktreeMergeOutcome>(IPC.invoke.worktreeMerge, { sessionId, previewToken }),
  getWorktreeBehind: (sessionId: string) =>
    invoke<number>(IPC.invoke.worktreeBehind, { sessionId }),
  /** Project commits each isolated session lacks, keyed by session id. */
  getWorktreeBehindAll: () => invoke<WorktreeBehindCounts>(IPC.invoke.worktreeBehindAll),
  syncWorktree: (sessionId: string) =>
    invoke<WorktreeSyncOutcome>(IPC.invoke.worktreeSync, { sessionId }),
  getWorktreePendingWork: (sessionId: string) =>
    invoke<WorktreePendingWork>(IPC.invoke.worktreePendingWork, { sessionId }),
  getWorktreeSetupLog: (sessionId: string) =>
    invoke<WorktreeSetupLog>(IPC.invoke.worktreeSetupLog, { sessionId }),
  revealWorktree: (sessionId: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.worktreeReveal, { sessionId }),
  getWorktreeSetupCommand: (projectPath: string) =>
    invoke<{ command: string | null }>(IPC.invoke.worktreeSetupCommandGet, { projectPath }),
  setWorktreeSetupCommand: (projectPath: string, command: string | null) =>
    invoke<{ ok: boolean }>(IPC.invoke.worktreeSetupCommandSet, { projectPath, command }),
  /**
   * Open a branch of `sessionId`. The child is durable in full on the host; the
   * answer is bounded to the newest page and content cap of
   * `FORK_INITIAL_WINDOW`, so a long history does not cross IPC twice. The
   * returned `bounds` are the request this call made, so the renderer records
   * what the answer can and cannot be canonical for; older history stays
   * pageable through `getSession`.
   */
  forkSession: (sessionId: string, title?: string, throughMessageId?: string) =>
    invoke<{ session: SessionDetail }>(IPC.invoke.sessionFork, {
      sessionId,
      title,
      throughMessageId,
      ...FORK_INITIAL_WINDOW,
    }).then((result) => ({
      session: normalizeSessionDetail(result.session)!,
      bounds: FORK_INITIAL_WINDOW,
    })),
  searchSessions: (query: string, offset = 0) =>
    invoke<SessionSearchPage>(IPC.invoke.sessionSearch, { query, offset }),
  getSearchContext: (request: SessionSearchContextRequest) =>
    invoke<SessionSearchContext>(IPC.invoke.sessionSearchContext, request),
  getSession: (id: string, options?: SessionHistoryReadOptions) =>
    invoke<{ session: SessionDetail | null }>(IPC.invoke.sessionGet, {
      id,
      ...(options ? normalizeSessionHistoryReadOptions(options) : {}),
    }).then((result) => {
      const session = normalizeSessionDetail(result.session);
      // Capture the boundary token from this normalized durable answer now,
      // before runtime merges retained live rows around (or ahead of) the
      // page; later readers must carry the window's own metadata, never
      // re-derive it from a merged array.
      const statisticsBoundaryMessageIdValue = statisticsBoundaryMessageId(session, options);
      const statisticsReadModeValue = statisticsReadMode(session, options);
      const withBoundary: SessionDetailWithStatisticsBoundary | null = session
        ? {
            ...session,
            ...(statisticsBoundaryMessageIdValue !== undefined
              ? { statisticsBoundaryMessageId: statisticsBoundaryMessageIdValue }
              : {}),
            ...(statisticsReadModeValue !== undefined
              ? { statisticsReadMode: statisticsReadModeValue }
              : {}),
          }
        : session;
      return { ...result, session: withBoundary };
    }),
  getSessionStatistics: (id: string, messageBefore: number, boundaryMessageId?: string) =>
    invoke<SessionGetStatisticsResult>(IPC.invoke.sessionGetStatistics, {
      id,
      messageBefore,
      // Anchors the prefix to the live window's physical edge; absent keeps
      // the host's unanchored clamp semantics (older windows/hosts).
      ...(boundaryMessageId === undefined ? {} : { boundaryMessageId }),
    }),
  getSessionCollaboration: (sessionId: string) =>
    invoke<SessionCollaborationSummary>(IPC.invoke.sessionCollaboration, { sessionId }),
  getHandoffSummary: (request: SessionGetHandoffSummaryRequest) =>
    invoke<SessionGetHandoffSummaryResult>(IPC.invoke.sessionGetHandoffSummary, request),
  generateSessionTitle: (input: { sessionId: string; prompt: string; fallbackTitle: string }) =>
    invoke<{ updated: boolean }>(IPC.invoke.sessionTitleGenerate, input),
  deleteSession: (id: string) => invoke(IPC.invoke.sessionDelete, id),
  getSessionScratchPath: (sessionId: string) =>
    invoke<{ path: string }>(IPC.invoke.sessionGetScratchPath, { sessionId }),
  openSessionScratchPath: (sessionId: string) =>
    invoke<{ ok: boolean; path: string }>(IPC.invoke.sessionOpenScratchPath, {
      sessionId,
    }),
  openProjectFolder: (path: string) =>
    invoke<{ ok: boolean; path: string }>(IPC.invoke.projectOpenFolder, path),
  renameSession: (id: string, title: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.sessionRename, id, title),
  /** Ask the host for a first-prompt title; it refuses a renamed session. */
  deriveSessionTitle: (id: string, title: string) =>
    invoke<{ updated: boolean }>(IPC.invoke.sessionDeriveTitle, id, title),
  moveSessionProject: (sessionId: string, projectPath: string) =>
    invoke<{ session: SessionSummary }>(IPC.invoke.sessionMoveProject, {
      sessionId,
      projectPath,
    }).then((result) => ({ ...result, session: normalizeSession(result.session) })),
  configureSession: (
    id: string,
    config: Pick<SessionSummary, "agentId" | "providerId" | "modelId"> &
      Partial<Pick<SessionSummary, "mode" | "thinkingLevel" | "permissionMode">> & {
        /** Provenance of providerId/modelId; absent/null = automatic. */
        modelSelectionSource?: ModelSelectionSource | null;
      },
  ) =>
    invoke<{ session: SessionSummary }>(
      IPC.invoke.sessionConfigure,
      id,
      config,
    ).then((result) => ({ ...result, session: normalizeSession(result.session) })),
  scanImportSessions: () =>
    invoke<{
      sessions: ImportCandidate[];
      truncated?: Partial<Record<ImportSource, number>>;
    }>(IPC.invoke.sessionImportScan),

  runImportSessions: (items: ImportCandidate[]) =>
    invoke<ImportRunResult>(IPC.invoke.sessionImportRun, items),
  scanImportModelConfigs: () =>
    invoke<{ providers: ModelConfigImportCandidate[] }>(
      IPC.invoke.modelConfigImportScan,
    ),
  runImportModelConfigs: (items: ModelConfigImportCandidate[]) =>
    invoke<ImportRunResult>(IPC.invoke.modelConfigImportRun, items),
  getSettings: () => invoke<AppSettings>(IPC.invoke.settingsGet).then(normalizeSettings),
  getStorageInfo: () => invoke<StorageInfo>(IPC.invoke.storageGet),
  chooseStorageDirectory: () => invoke<string | null>(IPC.invoke.storageChoose),
  migrateStorage: (input: { path: string; language: string }) =>
    invoke<void>(IPC.invoke.storageMigrate, input),
  clearStorageCache: (input: { language: string }) =>
    invoke<void>(IPC.invoke.storageClearCache, input),
  removeStorageBackup: (input: { language: string }) =>
    invoke<void>(IPC.invoke.storageRemoveBackup, input),
  setSettings: (settings: AppSettings) =>
    invoke(IPC.invoke.settingsSet, validateSettingsWrite(settings)),
  /** Store the Jev key in Host secure storage; it is never returned to renderer state. */
  setJevApiKey: (value: string) =>
    invoke<void>(IPC.invoke.secretsSet, { secretRef: JEV_API_KEY_SECRET_REF, value }),
  deleteJevApiKey: () => invoke<void>(IPC.invoke.secretsDelete, JEV_API_KEY_SECRET_REF),
  hasJevApiKey: () =>
    invoke<{ has: boolean }>(IPC.invoke.secretsHas, JEV_API_KEY_SECRET_REF).then((result) => result.has),
  /**
   * Ask TypeSafe whether this key works, without storing anything. Jev keeps
   * a key only after this answered it; the check text is TypeSafe's own.
   */
  testJevApiKey: (value: string) =>
    invoke<JevKeyCheckResult>(IPC.invoke.jevTest, value),
  configSyncGetState: () => invoke<ConfigSyncState>(IPC.invoke.configSyncGetState),
  configSyncConfigure: (input: ConfigSyncConfigureInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncConfigure, input),
  configSyncTest: (input: ConfigSyncTestInput) =>
    invoke<ConfigSyncTestResult>(IPC.invoke.configSyncTest, input),
  configSyncSyncNow: () => invoke<ConfigSyncState>(IPC.invoke.configSyncSyncNow),
  configSyncPause: (paused: boolean) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncPause, { paused }),
  configSyncUnlock: (backupPassword: string) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncUnlock, { backupPassword }),
  configSyncApprove: (input: ConfigSyncApprovalInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncApprove, input),
  configSyncReject: (input: ConfigSyncApprovalInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncReject, input),
  configSyncMapProject: (input: ConfigSyncMapProjectInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncMapProject, input),
  configSyncListHistory: () =>
    invoke<ConfigSyncHistoryEntry[]>(IPC.invoke.configSyncListHistory),
  configSyncRestore: (input: ConfigSyncRestoreInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncRestore, input),
  configSyncChangePassword: (input: ConfigSyncChangePasswordInput) =>
    invoke<ConfigSyncState>(IPC.invoke.configSyncChangePassword, input),
  configSyncDisconnect: () => invoke<ConfigSyncState>(IPC.invoke.configSyncDisconnect),
  testNetworkProxy: (settings: unknown) =>
    invoke<{ ok: boolean; error?: string }>(IPC.invoke.networkProxyTest, settings),
  /** Installed system font families (Electron main, cached briefly). */
  listSystemFonts: () => invoke<string[]>(IPC.invoke.systemFontsList),
  listCommandShells: () =>
    invoke<CommandShellCatalog>(IPC.invoke.commandShellList),
  reorderProviders: (input: ProviderReorderInput) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersReorder, input),
  listProviders: () =>
    invoke<{ providers: ProviderPublic[] }>(IPC.invoke.providersList),
  createProvider: (input: ProviderCreateInput) =>
    invoke<{ provider: ProviderPublic }>(IPC.invoke.providersCreate, input),
  updateProvider: (input: ProviderUpdateInput) =>
    invoke<{ provider: ProviderPublic | null }>(
      IPC.invoke.providersUpdate,
      input,
    ),
  deleteProvider: (id: string) => invoke(IPC.invoke.providersDelete, id),
  /**
   * Set or clear one provider's API key. The only write a plugin-declared row
   * accepts from the user path, since `updateProvider` refuses it.
   */
  setProviderSecret: (input: { id: string; secretValue?: string }) =>
    invoke<{ provider: ProviderPublic | null }>(
      IPC.invoke.providersSetSecret,
      input,
    ),
  testProvider: (id: string) => invoke(IPC.invoke.providersTest, id),
  /**
   * Discover models from the provider's own endpoint. Saved providers pass
   * providerId (stored secret is reused); the setup form may pass raw config
   * before the provider exists.
   *
   * `source` reports where the list came from: `remote` is the service's own
   * answer, `catalog` means the endpoint published nothing and models.dev was
   * `source` reports where the list came from: `remote` is the service's own
   * answer, `catalog` means the endpoint published nothing and models.dev was
   * used instead, `cache` is the local table, `fallback` is just the configured
   * model id.
   *
   * The resolution fields let the form show what the probe actually did:
   * `effectiveBaseUrl` is the address that answered (which may be a completed
   * candidate rather than the typed URL), `discoveryStyle` is how it was asked,
   * and `evidence` is the reason the candidate was chosen.
   */
  listProviderModels: (input: {
    providerId?: string;
    baseUrl?: string;
    apiKey?: string;
    apiStyle?: string;
    headers?: Record<string, string>;
    source?: "cache" | "refresh";
  }) =>
    invoke<{
      models: ModelInfo[];
      source: "cache" | "remote" | "catalog" | "fallback";
      error?: string;
      effectiveBaseUrl?: string;
      discoveryStyle?: string;
      apiStyleHint?: string;
      evidence?: string;
    }>(IPC.invoke.providersListModels, input),
  /**
   * Look one hand-typed model id up in the local models.dev snapshot.
   *
   * The discovered list only describes ids a service already serves, so this is
   * the only way a custom id reaches its published limits before the provider
   * is saved. Snapshot read only: no provider network access and no host call.
   * `info` is null when the catalog does not publish the id.
   */
  lookupProviderModel: (input: {
    modelId: string;
    baseUrl?: string;
    providerId?: string;
    vendorKey?: string;
  }) =>
    invoke<{ info: ModelInfo | null }>(IPC.invoke.providersLookupModel, input),
  /** Force-refresh models.dev for the running process; release snapshots are bundled. */
  refreshModelCatalog: () =>
    invoke<{
      refreshed: boolean;
      status: {
        loaded: boolean;
        source: "bundled" | "remote" | "empty";
        catalogPath: string;
        fetchedAt?: string;
        providerCount: number;
        modelCount: number;
        lastError?: string;
      };
    }>(IPC.invoke.providersRefreshModelCatalog),
  /** models.dev snapshot status for the settings footer; performs no network I/O. */
  modelCatalogStatus: () =>
    invoke<{
      status: {
        loaded: boolean;
        source: "bundled" | "remote" | "empty";
        catalogPath: string;
        fetchedAt?: string;
        providerCount: number;
        modelCount: number;
        lastError?: string;
      };
    }>(IPC.invoke.providersModelCatalogStatus),
  /** Vendor catalog plus every locally configured account for each vendor. */
  listOauthVendors: () =>
    invoke<{ vendors: OAuthVendor[] }>(IPC.invoke.providersOauthVendors),
  /** Begin a login; progress arrives through `onOauthLogin`. */
  startOauthLogin: (vendorId: string) =>
    invoke<OAuthStartResult>(IPC.invoke.providersOauthStart, vendorId),
  /** Answer a prompt; omitting the value cancels the login. */
  respondOauthLogin: (input: OAuthRespondInput) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersOauthRespond, input),
  cancelOauthLogin: (loginId: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersOauthCancel, loginId),
  deleteOauthAccount: (providerId: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.providersOauthDelete, providerId),
  getProject: () =>
    invoke<{ workspace: ProjectWorkspace | null }>(IPC.invoke.projectGet),
  listProjects: () =>
    invoke<{ projects: ProjectRecord[] }>(IPC.invoke.projectList),
  listProjectGroups: () =>
    invoke<{ groups: ProjectGroupRecord[] }>(IPC.invoke.projectGroupList),
  createRemoteProjectGroup: (name: string, hostKey: string, path: string) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupCreateRemote, { name, hostKey, path }),
  createProjectGroup: (name: string, folders: string[]) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupCreate, { name, folders }),
  renameProjectGroup: (groupId: string, name: string) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupRename, { groupId, name }),
  // `primary` names the folder that becomes the group's primary root; the host
  // keeps the stored one when it is omitted.
  updateProjectGroup: (
    groupId: string,
    name: string,
    folders: string[],
    primary?: string,
  ) =>
    invoke<{ group: ProjectGroupRecord }>(IPC.invoke.projectGroupUpdate, {
      groupId,
      name,
      folders,
      ...(primary ? { primary } : {}),
    }),
  getProjectGroupMemory: (groupId: string) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectGroupMemoryGet, { groupId }),
  saveProjectGroupMemory: (groupId: string, entries: ProjectMemory["entries"]) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectGroupMemorySave, { groupId, entries }),
  getProjectGroupInstructions: (groupId: string) =>
    invoke<{ content: string }>(IPC.invoke.projectGroupInstructionsGet, { groupId }),
  saveProjectGroupInstructions: (groupId: string, content: string) =>
    invoke<{ content: string }>(IPC.invoke.projectGroupInstructionsSave, { groupId, content }),
  openProject: () =>
    invoke<{ workspace: ProjectWorkspace | null; canceled?: boolean }>(
      IPC.invoke.projectOpen,
    ),
  pickProjectFolders: () =>
    invoke<{ folders: string[]; canceled?: boolean }>(IPC.invoke.projectPickFolders),
  getProjectMemory: (projectPath: string) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectMemoryGet, { projectPath }),
  saveProjectMemory: (projectPath: string, entries: ProjectMemoryEntry[]) =>
    invoke<{ memory: ProjectMemory }>(IPC.invoke.projectMemorySave, {
      projectPath,
      entries,
    }),
  cloneProject: (url: string) =>
    invoke<{ workspace: ProjectWorkspace | null; canceled?: boolean }>(
      IPC.invoke.projectClone,
      { url },
    ),
  cloneProjectInto: (url: string, parentPath: string) =>
    invoke<{ path: string; name: string }>(IPC.invoke.projectCloneCheckout, {
      url,
      parentPath,
    }),
  pickFiles: () =>
    invoke<{ token: string | null; canceled?: boolean }>(IPC.invoke.composerPickFiles),
  getDroppedFilePath: (file: File) =>
    window.piDesktop?.getDroppedFilePath?.(file) ?? null,
  pickPhotos: () =>
    invoke<{ token: string | null; canceled?: boolean }>(IPC.invoke.composerPickPhotos),
  importFiles: (sessionId: string, token: string) =>
    invoke<{ files: ComposerPastedFile[] }>(IPC.invoke.composerImportFiles, {
      sessionId,
      token,
    }),
  pasteFiles: (sessionId: string, files: ComposerPasteFile[]) =>
    invoke<{ files: ComposerPastedFile[] }>(IPC.invoke.composerPasteFiles, {
      sessionId,
      files,
    }),
  recordClipboardPaste: (text: string) =>
    invoke<{ ok: boolean }>(IPC.invoke.clipboardRecordPaste, { text }),
  clearProject: () => invoke(IPC.invoke.projectClear),
  removeProject: (path: string) =>
    invoke<{ removed: boolean; sessionsRemoved: number }>(
      IPC.invoke.projectRemove,
      { path },
    ),
  setProject: (path: string) =>
    invoke<{ workspace: ProjectWorkspace | null }>(IPC.invoke.projectSet, path),
  listScheduled: () =>
    invoke<{ tasks: ScheduledTask[] }>(IPC.invoke.scheduledList),
  createScheduled: (input: {
    title?: string;
    prompt: string;
    cadence?: ScheduledTask["cadence"];
    enabled?: boolean;
    schedule?: ScheduledTask["schedule"];
    workspacePath?: string;
    permissionMode?: ScheduledTask["permissionMode"];
    thinkingLevel?: ScheduledTask["thinkingLevel"] | null;
    providerId?: string | null;
    modelId?: string | null;
  }) => invoke<{ task: ScheduledTask }>(IPC.invoke.scheduledCreate, input),
  updateScheduled: (
    input: Omit<Partial<ScheduledTask>, "providerId" | "modelId" | "thinkingLevel"> & {
      id: string;
      thinkingLevel?: ScheduledTask["thinkingLevel"] | null;
      providerId?: string | null;
      modelId?: string | null;
    },
  ) =>
    invoke<{ task: ScheduledTask }>(IPC.invoke.scheduledUpdate, input),
  deleteScheduled: (id: string) => invoke(IPC.invoke.scheduledDelete, id),
  executeScheduled: (id: string) => invoke<{ sessionId: string }>(IPC.invoke.scheduledExecute, id),
  listScheduledRuns: (options: {
    taskId?: string;
    limit?: number;
    /** One newest run per task, for the task column's own outcomes. */
    latestPerTask?: boolean;
  } = {}) => invoke<{ runs: ScheduledTaskRun[] }>(IPC.invoke.scheduledListRuns, options),
  runScheduled: (id: string) =>
    invoke<{ sessionId: string; prompt: string; task: ScheduledTask }>(
      IPC.invoke.scheduledRun,
      id,
    ),
  replaceSessionMessages: (sessionId: string, messages: UiMessage[]) =>
    invoke(IPC.invoke.sessionReplaceMessages, {
      sessionId,
      messages: withoutChainDescription(messages),
    }),
  deleteSessionTailFrom: (sessionId: string, anchorMessageId: string) =>
    invoke<SessionDeleteTailFromResult>(IPC.invoke.sessionDeleteTailFrom, {
      sessionId,
      anchorMessageId,
    }),
  deleteSessionMessageOptions: (sessionId: string, messageId: string) =>
    invoke<SessionDeleteMessageOptionsResult>(IPC.invoke.sessionDeleteMessageOptions, {
      sessionId,
      messageId,
    }),
  deleteSessionMessages: (
    sessionId: string,
    messageId: string,
    scope?: SessionDeleteMessagesScope,
    expectedRevision?: number,
  ) =>
    invoke<SessionDeleteMessagesResult>(IPC.invoke.sessionDeleteMessages, {
      sessionId,
      messageId,
      // Absent scope stays absent on the wire: only an explicit scope may ask
      // the host for non-legacy deletion behavior.
      ...(scope !== undefined ? { scope } : {}),
      ...(expectedRevision !== undefined ? { expectedRevision } : {}),
    }),
  saveSessionRevision: (input: {
    sessionId: string;
    rootUserId: string;
    messages: UiMessage[];
    makeActive?: boolean;
  }) =>
    invoke<{ revision: MessageRevisionSummary }>(IPC.invoke.sessionSaveRevision, {
      ...input,
      messages: withoutChainDescription(input.messages),
    }),
  listSessionRevisions: (sessionId: string, rootUserId: string) =>
    invoke<{ revisions: MessageRevisionSummary[] }>(IPC.invoke.sessionListRevisions, {
      sessionId,
      rootUserId,
    }),
  activateSessionRevision: (input: {
    sessionId: string;
    rootUserId: string;
    revisionIndex: number;
    prefix: UiMessage[];
  }) =>
    invoke<{ messages: UiMessage[] }>(IPC.invoke.sessionActivateRevision, {
      ...input,
      prefix: withoutChainDescription(input.prefix),
    }),
  steer: (req: AgentSteerRequest) =>
    invoke<AgentPromptResponse>(IPC.invoke.agentSteer, req),
  prompt: (req: AgentPromptRequest) =>
    invoke<AgentPromptResponse>(IPC.invoke.agentPrompt, req),
  speechStatus: () => invoke<SpeechStatus>(IPC.invoke.speechGetStatus),
  speechTranscribe: (req: SpeechTranscribeRequest) =>
    invoke<{ text: string }>(IPC.invoke.speechTranscribe, req),
  speechSynthesize: (req: SpeechSynthesizeRequest) =>
    invoke<SpeechSynthesizeResult>(IPC.invoke.speechSynthesize, req),
  /**
   * Ask the runtime to rebuild the session's context from the task flow.
   * `accepted` only means the request was queued for the next safe boundary;
   * the outcome arrives as the session's own task-flow compaction events.
   */
  rebuildContext: (req: AgentRebuildContextRequest) =>
    invoke<AgentRebuildContextResponse>(IPC.invoke.agentRebuildContext, req),
  /**
   * Ask the runtime to undo the context rebuild in force for this session.
   * `accepted` only means the request was queued for the next safe boundary;
   * the outcome arrives as that session's own `context_restore` compaction
   * events, and the inverse restores what the rebuild replaced.
   */
  undoContextRebuild: (req: AgentRebuildContextRequest) =>
    invoke<AgentRebuildContextResponse>(AGENT_UNDO_CONTEXT_REBUILD, req),
  abort: (sessionId: string) =>
    invoke(IPC.invoke.agentAbort, { sessionId }),
  /** Emergency stop of exactly one running subagent (its card/tab/dock stop handle). */
  stopSubagents: (req: AgentStopSubagentsRequest) =>
    invoke<AgentStopSubagentsResponse>(IPC.invoke.agentStopSubagents, req),
  /** Steer one running subagent with direct user text (its tab input). */
  steerSubagent: (req: AgentSteerSubagentRequest) =>
    invoke<AgentSteerSubagentResponse>(IPC.invoke.agentSteerSubagent, req),
  /** Continue one settled subagent with direct user text (its tab input). */
  continueSubagent: (req: AgentContinueSubagentRequest) =>
    invoke<AgentContinueSubagentResponse>(IPC.invoke.agentContinueSubagent, req),
  stop: (sessionId: string, turnId?: string) =>
    invoke<AgentStopResponse>(IPC.invoke.agentStop, { sessionId, ...(turnId ? { turnId } : {}) }),
  queuePrompt: (req: AgentQueuePushRequest) =>
    invoke<QueuedTurnSummary>(IPC.invoke.agentQueuePush, req),
  listQueuedPrompts: (sessionId: string) =>
    invoke<{ entries: QueuedTurnSummary[] }>(IPC.invoke.agentQueueList, { sessionId }),
  removeQueuedPrompt: (turnId: string) =>
    invoke(IPC.invoke.agentQueueRemove, { turnId }),
  prioritizeQueuedPrompt: (turnId: string) =>
    invoke(IPC.invoke.agentQueuePrioritize, { turnId }),
  reorderQueuedPrompt: (turnId: string, direction: "up" | "down") =>
    invoke<{ moved: boolean }>(IPC.invoke.agentQueueReorder, { turnId, direction }),
  getStatus: (sessionId: string) =>
    invoke<{ status: AgentStatus }>(IPC.invoke.agentGetStatus, sessionId),
  getAgentInstructions: (projectPath?: string) =>
    invoke<{ global: AgentInstructionFile; project?: AgentInstructionFile }>(
      IPC.invoke.agentInstructionsGet,
      projectPath === undefined ? {} : { projectPath },
    ),
  saveAgentInstructions: (
    scope: AgentInstructionFile["scope"],
    content: string,
    projectPath?: string,
  ) =>
    invoke<{ file: AgentInstructionFile }>(IPC.invoke.agentInstructionsSave, {
      scope,
      content,
      ...(projectPath === undefined ? {} : { projectPath }),
    }),
  resolvePermission: (resolution: ToolPermissionResolution) =>
    invoke(IPC.invoke.toolResolvePermission, resolution),
  resolveAskTool: (resolution: AskToolResolution) =>
    invoke(IPC.invoke.askToolResolve, resolution),
  pendingInteractive: (sessionId: string) =>
    invoke<PendingInteractiveRequests>(IPC.invoke.pendingInteractive, { sessionId }),
  listPlugins: () =>
    invoke<{ plugins: PluginSummary[] }>(IPC.invoke.pluginList),
  /** One renderer slot component asking its own plugin for one JSON answer. */
  pluginRendererCall: (pluginId: string, method: string, args?: unknown) =>
    invoke(IPC.invoke.pluginRendererCall, pluginId, method, args),
  /**
   * Picking a folder only reports what it declares; the load happens in
   * `confirmLoadDevPlugin` once the user has seen that.
   */
  loadDevPlugin: () =>
    invoke<{ canceled?: boolean; review?: PluginPermissionReview }>(
      IPC.invoke.pluginLoadDev,
    ),
  confirmLoadDevPlugin: (input: { path: string; grantedPermissions: string[] }) =>
    invoke(IPC.invoke.pluginLoadDevConfirm, input),
  /**
   * A manifest that asks for more than the current approval comes back as a
   * `review` instead of a reload, so the page asks before anything is granted.
   */
  reloadPlugin: (id: string) =>
    invoke<{ review?: PluginPermissionReview }>(IPC.invoke.pluginReload, id),
  confirmReloadPlugin: (input: { id: string; grantedPermissions: string[] }) =>
    invoke(IPC.invoke.pluginReloadConfirm, input),
  createPluginFromTemplate: (template: string) =>
    invoke<{
      canceled?: boolean;
      id?: string;
      name?: string;
      dir?: string;
      files?: string[];
      review?: PluginPermissionReview;
    }>(IPC.invoke.pluginCreateFromTemplate, { template }),
  installPluginFromPath: () => invoke(IPC.invoke.pluginInstallFromPath),
  installPluginFromPackage: () => invoke(IPC.invoke.pluginInstallFromPackage),
  enablePlugin: (id: string) => invoke(IPC.invoke.pluginEnable, id),
  disablePlugin: (id: string) => invoke(IPC.invoke.pluginDisable, id),
  uninstallPlugin: (id: string) => invoke(IPC.invoke.pluginUninstall, id),
  setPluginAutoUpdate: (id: string, enabled: boolean) =>
    invoke(IPC.invoke.pluginSetAutoUpdate, { id, enabled }),
  getPluginSettings: (id: string) =>
    invoke<{ settings: PluginSettingDefinition[] }>(IPC.invoke.pluginSettingsGet, id),
  runPluginComposerTransform: (input: {
    pluginId: string;
    id: string;
    text: string;
    modelKey?: string;
  }) => invoke<string>(IPC.invoke.pluginComposerTransform, input),
  setPluginSettings: (id: string, settings: Record<string, unknown>) =>
    invoke<{ settings: PluginSettingDefinition[] }>(IPC.invoke.pluginSettingsSet, {
      id,
      settings,
    }),
  /**
   * Where a plugin's contributions apply. Separate from enable/disable so
   * narrowing a plugin to two projects and then switching it off keeps the list.
   */
  setPluginScope: (id: string, scope: ActivationScope) =>
    invoke<{ plugin?: PluginSummary }>(IPC.invoke.pluginSetScope, { id, scope }),

  // --- MCP servers the user owns -------------------------------------------
  listMcpServers: (query?: AgentCapabilityQuery) =>
    invoke<{ servers: McpServerRecord[]; statuses: McpServerStatus[] }>(
      IPC.invoke.mcpList,
      query,
    ),
  /** Create or replace a server; the id decides which level-local file. */
  upsertMcpServer: (server: McpServerInput) =>
    invoke<{ server: McpServerRecord }>(IPC.invoke.mcpUpsert, server),
  removeMcpServer: (
    id: string,
    query?: Partial<AgentCapabilityQuery>,
  ) => invoke(IPC.invoke.mcpRemove, { id, ...query }),
  setMcpServerEnabled: (
    id: string,
    enabled: boolean,
    query?: Partial<AgentCapabilityQuery>,
  ) => invoke(IPC.invoke.mcpSetEnabled, { id, enabled, ...query }),
  setMcpServerScope: (id: string, scope: ActivationScope) =>
    invoke(IPC.invoke.mcpSetScope, { id, scope }),
  /**
   * Move one server to the other level. The document is moved, not copied, and
   * the response carries the id it ended up under: a destination that already
   * holds the same id or name renames the arriving server.
   */
  transferMcpServer: (move: AgentCapabilityMove) =>
    invoke<{ server: McpServerRecord }>(IPC.invoke.mcpTransfer, move),
  /** Force one handshake and report what happened, for the editor's test button. */
  testMcpServer: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke<{ status: McpServerStatus }>(IPC.invoke.mcpTest, { id, ...query }),
  /** Launch browser-based OAuth 2.1 authorization flow for an HTTP MCP server. */
  startMcpOAuth: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke<{ ok: boolean; loginId: string }>(IPC.invoke.mcpOauthStart, { id, ...query }),
  cancelMcpOAuth: (payload: { loginId?: string; id?: string }) =>
    invoke<{ ok: boolean }>(IPC.invoke.mcpOauthCancel, payload),
  /** Accept a pasted `mcpServers` block; bad entries are reported, not fatal. */
  importMcpServers: (text: string) =>
    invoke<{
      imported: McpServerRecord[];
      failed: Array<{ id: string; reason: string }>;
    }>(IPC.invoke.mcpImport, { text }),
  /**
   * Scan third-party AI-tool config files for MCP server definitions. The
   * scanner never throws; a source that failed to read is reported with an
   * `error` on its row and a zero count.
   */
  scanExternalMcp: (query?: { projectPath?: string }) =>
    invoke<ExternalMcpScanResult>(IPC.invoke.mcpImportScan, query ?? {}),
  /**
   * Import each candidate through `mcp.upsert` one at a time; a `disabled`
   * item is turned off with `mcp.setEnabled` after it is written. One failure
   * never aborts the batch.
   */
  runExternalMcpImport: (payload: ExternalMcpImportPayload) =>
    invoke<ExternalMcpImportRunResult>(IPC.invoke.mcpImportRun, payload),
  /** Query the configured market sources; `failedSources` names dead ones. */
  searchMcpMarketRegistry: (query: string, sources: MarketSource[], options?: { more?: boolean }) =>
    invoke<{ entries: McpCatalogEntry[]; failedSources?: string[]; exhausted?: boolean }>(
      IPC.invoke.mcpMarketSearch,
      { query, sources, ...options },
    ),

  // --- Skill market ----------------------------------------------------------
  searchSkillMarket: (query: string, sources: { id: string; name: string; url: string }[]) =>
    invoke<{
      entries: SkillCatalogEntry[];
      failedSources?: string[];
      /**
       * Why each named source failed, so the market can explain a policy/DNS
       * refusal instead of reporting every source as merely unreachable.
       */
      failureKinds?: Record<string, "policy" | "fake-ip" | "unresolved" | "network">;
      /**
       * The host, the address it resolved to, and the guard's own reason behind
       * each failed source. Without them the panel can say a source was refused
       * but not *what* was refused — and `198.18.0.1` is what tells a user their
       * proxy is in fake-IP mode. `route` adds which route the guard judged that
       * address on, so a fake-IP refusal on a direct route reads apart from one
       * on a proxied route (issue #419, ADR 0272).
       */
      failureDetails?: Record<
        string,
        { host?: string; address?: string; reason?: string; addressKind?: string; route?: string }
      >;
    }>(IPC.invoke.skillMarketSearch, { query, sources }),
  /** Fetch one catalog document (frontmatter split off) for preview/install. */
  fetchSkillMarketDocument: (entry: SkillCatalogEntry) =>
    invoke<{ name?: string; description?: string; body: string; resources?: Array<{ path: string; body: string }> }>(
      IPC.invoke.skillMarketFetch,
      { entry },
    ),

  // --- Skills the user owns -------------------------------------------------
  listBuiltinSkills: () =>
    invoke<{ builtins: BuiltinSkillRecord[] }>(IPC.invoke.skillBuiltinList),
  setBuiltinSkillEnabled: (id: string, enabled: boolean) =>
    invoke<{ id: string; enabled: boolean }>(IPC.invoke.skillBuiltinSetEnabled, { id, enabled }),
  listUserSkills: (query?: AgentCapabilityQuery) =>
    invoke<{ skills: UserSkillRecord[] }>(IPC.invoke.skillList, query),
  createUserSkill: (skill: UserSkillInput) =>
    invoke<{ skill: UserSkillRecord }>(IPC.invoke.skillCreate, skill),
  /**
   * Opens a native picker for one file or multiple skill folders.
   * Folder results report successful and failed imports independently.
   */
  importUserSkill: (
    query?: AgentCapabilityQuery & {
      sourceKind?: "file" | "dir";
      mode?: "copy" | "link";
    },
  ) => invoke<{
    canceled?: boolean;
    skill?: UserSkillRecord;
    imported?: UserSkillRecord[];
    failed?: Array<{ path: string; error: string }>;
  }>(IPC.invoke.skillImport, query),
  /**
   * Scan third-party AI-tool skill directories. The scanner never throws;
   * a source that failed to read is reported with an `error` on its row.
   */
  scanExternalSkills: (query?: { projectPath?: string }) =>
    invoke<ExternalSkillScanResult>(IPC.invoke.skillImportScan, query ?? {}),
  /**
   * Import each candidate through `skills.import` one at a time. `mode`
   * defaults to `"copy"`; a `dir` shape sends its `rootDir` as the source
   * path so host-core knows it is a `<name>/SKILL.md` skill.
   */
  runExternalSkillsImport: (payload: ExternalSkillImportPayload) =>
    invoke<ExternalSkillImportRunResult>(IPC.invoke.skillImportRun, payload),
  updateUserSkill: (id: string, skill: Omit<UserSkillInput, "id">) =>
    invoke<{ skill: UserSkillRecord }>(IPC.invoke.skillUpdate, { id, ...skill }),
  /** The record plus the document body, for the editor. */
  readUserSkill: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke<{ skill: UserSkillRecord | null; body?: string }>(IPC.invoke.skillRead, {
      id,
      ...query,
    }),
  removeUserSkill: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke(IPC.invoke.skillRemove, { id, ...query }),
  setUserSkillEnabled: (
    id: string,
    enabled: boolean,
    query?: Partial<AgentCapabilityQuery>,
  ) => invoke(IPC.invoke.skillSetEnabled, { id, enabled, ...query }),
  /**
   * Drop one project's stored toggle override for a global skill, restoring
   * inheritance of the global default. The global default and other projects
   * are untouched. Carries the level plus the project, like the other
   * project-context mutations.
   */
  resetUserSkillEnabled: (
    id: string,
    query: AgentCapabilityQuery,
  ) => invoke(IPC.invoke.skillResetEnabled, { id, ...query }),
  setUserSkillScope: (id: string, scope: ActivationScope) =>
    invoke(IPC.invoke.skillSetScope, { id, scope }),
  /**
   * Move one skill to the other level. The document is moved, not copied, and
   * the response carries the id it ended up under: a destination that already
   * holds the same id or display name renames the arriving skill.
   */
  transferUserSkill: (move: AgentCapabilityMove) =>
    invoke<{ skill: UserSkillRecord }>(IPC.invoke.skillTransfer, move),
  /**
   * Level and project must travel with the id: a project skill has no global
   * counterpart to fall back to, so resolving by id alone would miss it.
   */
  revealUserSkill: (id: string, query?: Partial<AgentCapabilityQuery>) =>
    invoke(IPC.invoke.skillReveal, { id, ...query }),

  // --- Agents the user owns (one unified definition family) -----------------
  // One catalog merges builtin + global + project definitions (project
  // shadows global shadows builtin) together with the separate organization
  // parent map. `projectPath` selects the project scope and falls back to
  // the active workspace root when omitted; `projectPath: null` asks for the
  // global catalog explicitly. Identity is the document's own `id`: an update
  // addresses the record by its current id (`targetId`) and carries the
  // desired id in the payload. The record's own stored scope still selects
  // the file. A host that returns no record is a failure.
  agentCatalog: (query?: AgentScopeQuery) =>
    invoke<AgentCatalog & { projectPath?: string | null }>(
      IPC.invoke.agentCatalog,
      query ?? {},
    ),
  listAgents: (query?: AgentScopeQuery) =>
    invoke<{ agents: AgentDefinition[] }>(IPC.invoke.agentList, query ?? {}),
  /** Create requires an explicit id; the host never derives one. */
  createAgent: (agent: AgentCreateInput) =>
    invoke<{ agent: AgentDefinition | null }>(IPC.invoke.agentCreate, agent),
  /**
   * Save one definition: `targetId` is the id it has now, `agent.id` the id
   * it should have after the write (absent keeps the current one).
   */
  updateAgent: (targetId: string, agent: AgentUpsertInput) =>
    invoke<{ agent: AgentDefinition | null }>(IPC.invoke.agentUpdate, {
      targetId,
      ...agent,
    }),
  /** The definition plus the Markdown persona prompt, for the editor. */
  readAgent: (id: string, query?: AgentScopeQuery) =>
    invoke<{ agent: AgentDefinition | null; body?: string | null }>(
      IPC.invoke.agentRead,
      { id, ...(query ?? {}) },
    ),
  removeAgent: (id: string, target?: AgentTarget) =>
    invoke<{ ok: boolean }>(IPC.invoke.agentRemove, { id, ...(target ?? {}) }),
  /**
   * Switch one definition on or off. Enablement is capability state, not
   * frontmatter: global rows default on, a global row may carry one
   * project's override, and a project row has one value for its own project.
   * The organization map is never touched by a toggle.
   */
  setAgentEnabled: (id: string, enabled: boolean, query: AgentEnabledQuery) =>
    invoke<{ agent: AgentDefinition | null }>(IPC.invoke.agentSetEnabled, {
      id,
      enabled,
      ...(query ?? {}),
    }),
  /** Drop one project's override of a global definition, restoring inheritance. */
  resetAgentEnabled: (id: string, query: AgentEnabledQuery) =>
    invoke<{ agent: AgentDefinition | null }>(IPC.invoke.agentResetEnabled, {
      id,
      ...query,
    }),
  /**
   * Move one definition to the other level. The document moves, keeping its
   * content and id; a destination that already declares the same id rejects
   * the move instead of overwriting a file.
   */
  transferAgent: (move: AgentMove) =>
    invoke<{ agent: AgentDefinition | null }>(IPC.invoke.agentTransfer, move),
  /** The one global organization parent map, independent of any project view. */
  agentOrganizationGet: () =>
    invoke<{ organization: AgentOrganization }>(IPC.invoke.agentOrganizationGet),
  /** Atomically replace the whole parent map; validation is the host's too. */
  agentOrganizationSet: (organization: AgentOrganization) =>
    invoke<{ organization: AgentOrganization }>(IPC.invoke.agentOrganizationSet, {
      organization,
    }),
  /** Reveal the definition file on the host side; no renderer path is sent. */
  agentReveal: (id: string, target?: AgentTarget) =>
    invoke<{ ok: boolean }>(IPC.invoke.agentReveal, { id, ...(target ?? {}) }),
  /** That a definition or the organization changed somewhere in the app. */
  onAgentDefinitionChanged: (listener: (event: AgentDefinitionChangeEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.agentChanged, (payload: unknown) =>
      listener(payload as AgentDefinitionChangeEvent),
    );
  },
  openPluginPanel: (id: string) => invoke(IPC.invoke.pluginOpenPanel, id),
  togglePluginLauncher: () => invoke(IPC.invoke.pluginLauncherToggle),
  dismissPluginLauncher: () => invoke(IPC.invoke.pluginLauncherDismiss),
  listPluginThemes: () => invoke<PluginTheme[]>(IPC.invoke.pluginThemes),
  listPluginProviderCatalog: () =>
    invoke<PluginProviderCatalogMeta[]>(IPC.invoke.pluginProviderCatalog),
  listPluginScenicThemesDestinations: () => invoke<PluginScenicThemesDestinationMeta[]>(IPC.invoke.pluginScenicThemesDestinations),
  setPluginScenicThemeBlur: (pluginId: string, themeId: string, blur: number) => invoke(IPC.invoke.pluginScenicThemesSetBlur, { pluginId, themeId, blur }),
  listPluginServices: () => invoke<PluginServiceStatus[]>(IPC.invoke.pluginServices),
  /**
   * Work panel views, already filtered by permission, activation scope, and
   * entry existence, with titles resolved for the active locale (ADR 0104).
   */
  listPluginViews: () => invoke<PluginViewMeta[]>(IPC.invoke.pluginViews),
  /** Create or reuse the view's web contents. Does not show it. */
  pluginViewOpen: (
    pluginId: string,
    viewId: string,
    extra?: { sessionId?: string; location?: string; tabId?: string; pageId?: string },
  ) => invoke(IPC.invoke.pluginViewOpen, { pluginId, viewId, ...extra }),
  pluginViewClose: (
    pluginId: string,
    viewId: string,
    extra?: { sessionId: string; tabId?: string; pageId?: string },
  ) =>
    invoke(IPC.invoke.pluginViewClose, { pluginId, viewId, ...extra }),
  pluginViewSetBounds: (bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => invoke(IPC.invoke.pluginViewSetBounds, bounds),
  pluginViewSetVisible: (
    pluginId: string,
    viewId: string,
    visible: boolean,
    sessionId?: string,
  ) =>
    invoke(IPC.invoke.pluginViewSetVisible, {
      pluginId,
      viewId,
      visible,
      sessionId,
    }),
  marketRefresh: (force = true) =>
    invoke<{
      providerId: string;
      name?: string;
      homepage?: string;
      updatedAt?: string;
      pluginCount: number;
      sourceUrl: string;
    }>(IPC.invoke.marketRefresh, { force }),
  marketSearch: (query = "", category = "") =>
    invoke<{
      plugins: MarketPluginSummary[];
      providerId: string;
      sourceUrl: string;
    }>(IPC.invoke.marketSearch, { query, category }),
  marketGetDetail: (id: string) =>
    invoke<{ plugin: MarketPluginDetail }>(IPC.invoke.marketGetDetail, id),
  marketInstall: (input: {
    id: string;
    version?: string;
    enable?: boolean;
    autoUpdate?: boolean;
    grantedPermissions?: string[];
  }) =>
    invoke<{ result: PluginInstallResult }>(IPC.invoke.marketInstall, input),
  marketCheckUpdates: (refreshRemote = true) =>
    invoke<{ updates: unknown[]; plugins: PluginSummary[] }>(
      IPC.invoke.marketCheckUpdates,
      { refreshRemote },
    ),
  marketApplyUpdates: (onlyAuto = true) =>
    invoke<{ results: PluginInstallResult[]; plugins: PluginSummary[] }>(
      IPC.invoke.marketApplyUpdates,
      { onlyAuto },
    ),
  /** Ask the running install to stop. Only a download can be interrupted. */
  marketCancelInstall: (id: string) =>
    invoke<{ cancelled: boolean; id: string }>(IPC.invoke.marketCancelInstall, { id }),
  /** Import a pi CLI extension file or directory as a development plugin (spec 16 §3). */
  importPiExtension: () =>
    invoke<
      | { canceled: true }
      | {
          canceled: false;
          id: string;
          path: string;
          entries: string[];
          dependencies:
            | { state: "skipped"; reason: "no-package-json" | "no-dependencies" }
            | { state: "installed" }
            | { state: "failed"; error: string; reason?: "npm-unavailable" };
        }
    >(IPC.invoke.pluginImportExtension),
  runExtensionCommand: (input: { sessionId: string; name: string; args: string }) =>
    invoke<{ ok: boolean }>(IPC.invoke.extensionsCommandRun, input),
  respondExtensionPrompt: (response: TrustedExtensionUiPromptResponse) =>
    invoke<{ ok: boolean }>(IPC.invoke.extensionsUiRespond, response),
  searchCommands: (query: string) =>
    invoke<{ commands: CommandItem[] }>(
      IPC.invoke.commandPaletteSearch,
      query,
    ),
  executeCommand: (commandId: string) =>
    invoke(IPC.invoke.commandPaletteExecute, commandId),
  openLogs: () => invoke(IPC.invoke.logOpenFolder),
  /**
   * Quit the application. Used by the surfaces that own the window before the
   * shell has data; the main process runs the same ordered shutdown as the Quit
   * menu item, so the answer may never arrive — callers must not depend on it.
   */
  quitApp: () => invoke<{ ok: boolean }>(IPC.invoke.appQuit),
  /** Toggles the devtools console; rejects unless developer mode is on. */
  toggleDevTools: (open?: boolean) =>
    invoke<{ open: boolean }>(IPC.invoke.devtoolsToggle, { open }),
  workspaceDiff: (sessionId?: string) => invoke<WorkspaceDiff>(IPC.invoke.workspaceDiff, { ...(sessionId ? { sessionId } : {}) }),
  workspaceReviewRollback: (input: {
    sessionId: string;
    snapshotId: string;
  }) => invoke<ReviewRollbackResult>(IPC.invoke.workspaceReviewRollback, input),
  workspaceReviewFiles: (input: { sessionId: string }) =>
    invoke<ReviewFileChangeResult>(IPC.invoke.workspaceReviewFiles, input),
  workspaceReviewRollbackFile: (input: {
    sessionId: string;
    root?: string;
    path: string;
  }) =>
    invoke<ReviewFileRollbackResult>(
      IPC.invoke.workspaceReviewRollbackFile,
      input,
    ),
  browserNavigate: (url: string, sessionId?: string) =>
    invoke<BrowserState>(IPC.invoke.browserNavigate, { url, sessionId }),
  browserAction: (action: BrowserAction) =>
    invoke(IPC.invoke.browserAction, { action }),
  browserSetBounds: (bounds: {
    x: number;
    y: number;
    width: number;
    height: number;
  }) => invoke(IPC.invoke.browserSetBounds, bounds),
  browserSetVisible: (visible: boolean) =>
    invoke(IPC.invoke.browserSetVisible, { visible }),
  browserOpenExternal: (url?: string) =>
    invoke(IPC.invoke.browserOpenExternal, url ? { url } : {}),
  browserGetState: () =>
    invoke<BrowserState | null>(IPC.invoke.browserGetState),
  browserListPages: () => invoke<BrowserPagesSnapshot>(IPC.invoke.browserListPages),
  browserSetPageMuted: (pageId: string, muted: boolean) =>
    invoke(IPC.invoke.browserSetPageMuted, { pageId, muted }),
  browserClosePage: (pageId: string) =>
    invoke(IPC.invoke.browserClosePage, { pageId }),
  fsList: (path?: string, sessionId?: string) =>
    invoke<{ entries: FsEntry[] }>(IPC.invoke.fsList, { path: path ?? "", ...(sessionId ? { sessionId } : {}) }),
  fsRead: (path: string, mimeType?: string, sessionId?: string) =>
    invoke<FsReadResult>(IPC.invoke.fsRead, {
      path,
      ...(mimeType ? { mimeType } : {}),
      ...(sessionId ? { sessionId } : {}),
    }),
  fsReadImageDataUrl: (ref: string, mimeType?: string, sessionId?: string) =>
    invoke<FsImageDataUrlResult>(IPC.invoke.fsReadImageDataUrl, {
      ref,
      ...(mimeType ? { mimeType } : {}),
      ...(sessionId ? { sessionId } : {}),
    }),
  fsReveal: (path: string, sessionId?: string) => invoke(IPC.invoke.fsReveal, { path, ...(sessionId ? { sessionId } : {}) }),
  fsOpen: (path: string, mimeType?: string, sessionId?: string) =>
    invoke(IPC.invoke.fsOpen, { path, mimeType, ...(sessionId ? { sessionId } : {}) }),
  fsSaveCopy: (path: string, sessionId?: string) =>
    invoke<{ ok: true; saved: boolean }>(IPC.invoke.fsSaveCopy, { path, ...(sessionId ? { sessionId } : {}) }),
  /**
   * Read one user-clicked absolute file outside every containment root
   * (ADR 0342). The click is the authorization; only the chat file-ref opener
   * calls this, never agent, plugin, or completion paths.
   */
  fsReadUserLink: (path: string, mimeType?: string, sessionId?: string) =>
    invoke<FsReadResult>(IPC.invoke.fsReadUserLink, {
      path,
      ...(mimeType ? { mimeType } : {}),
      ...(sessionId ? { sessionId } : {}),
    }),
  /** Save-a-copy for a user-link file; re-validates the source in main. */
  fsSaveCopyUserLink: (path: string, sessionId?: string) =>
    invoke<{ ok: true; saved: boolean }>(IPC.invoke.fsSaveCopyUserLink, { path, ...(sessionId ? { sessionId } : {}) }),
  fsIndex: (sessionId?: string) => invoke<FsIndexResult>(IPC.invoke.fsIndex, { ...(sessionId ? { sessionId } : {}) }),
  /**
   * Complete a file reference from chat text to a real file (D320 follow-up).
   * The main process owns the root order — project, session scratch,
   * attachments — because only it can see the scratch store.
   */
  fsResolveRef: (ref: string, sessionId?: string) =>
    invoke<FsChatRefResolveResult>(IPC.invoke.fsResolveRef, {
      ref,
      ...(sessionId ? { sessionId } : {}),
    }),
  composerCommands: () =>
    invoke<{ commands: ComposerCommand[] }>(IPC.invoke.composerCommands),
  setWorkPanelReservation: (width: number) =>
    invoke<{ requested: number; reserved: number }>(
      IPC.invoke.windowSetWorkPanelReservation,
      { width },
    ),
  setWorkPanelChatWidth: (width: number) =>
    invoke<{ requested: number; applied: number }>(
      IPC.invoke.windowSetWorkPanelChatWidth,
      { width },
    ),
  setWindowBackgroundColor: (theme: "light" | "dark", color?: string, cornerRadius?: number) =>
    invoke<{ applied: boolean; theme: "light" | "dark"; color?: string; cornerRadius?: number | null }>(
      IPC.invoke.windowSetBackgroundColor,
      { theme, color, cornerRadius },
    ),
  windowControl: (action: WindowControlAction) =>
    invoke<{ maximized: boolean }>(IPC.invoke.windowControl, { action }),
  getCloseBehavior: () =>
    invoke<{ behavior: CloseBehavior; supported: boolean }>(
      IPC.invoke.closeBehaviorGet,
    ),
  setCloseBehavior: (behavior: CloseBehavior) =>
    invoke<{ behavior: CloseBehavior }>(IPC.invoke.closeBehaviorSet, {
      behavior,
    }),
  getTokenUsageHistory: (query?: { startDate?: number; endDate?: number; bucket?: "day" | "week" | "month" }) =>
    invoke<import("@pi-desktop/shared").TokenUsageHistoryResult>(
      IPC.invoke.statsGetTokenUsageHistory,
      query,
    ),
  menuRendererReady: () =>
    invoke<{ ready: boolean }>(IPC.invoke.menuRendererReady),
  setTraySessionPreferences: (preferences: TraySessionPreferences) =>
    invoke<{ ok: boolean }>(IPC.invoke.traySetSessionPreferences, preferences),
  onTraySessionActivated: (listener: (sessionId: string | null) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.traySessionActivated, (payload) => {
      const sessionId = (payload as { sessionId?: unknown })?.sessionId;
      if (sessionId === null || (typeof sessionId === "string" && sessionId)) listener(sessionId);
    });
  },
  nativeMenuAction: (action: NativeMenuAction) =>
    invoke<{ maximized: boolean; fullScreen: boolean }>(
      IPC.invoke.nativeMenuAction,
      { action },
    ),
  onWindowMaximized: (listener: (event: { maximized: boolean }) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.windowMaximized, (payload) =>
      listener(payload as { maximized: boolean }),
    );
  },
  onWindowFullScreen: (listener: (event: { fullScreen: boolean }) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.windowFullScreen, (payload) =>
      listener(payload as { fullScreen: boolean }),
    );
  },
  onWorkPanelResize: (
    listener: (event: {
      phase: "preview" | "commit";
      panelWidth: number;
    }) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.windowWorkPanelResize, (payload) =>
      listener(
        payload as {
          phase: "preview" | "commit";
          panelWidth: number;
        },
      ),
    );
  },
  onMenuCommand: (
    listener: (
      command: AppMenuCommand,
      source?: CloseShortcutSource,
      details?: CloseShortcutDetails,
    ) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.menuCommand, (payload) => {
      const parsed = payload as {
        command: AppMenuCommand;
        source?: CloseShortcutSource;
        focusedTabId?: string | null;
        focusedPageId?: string | null;
        guestResource?: string | null;
      };
      const source = CLOSE_SHORTCUT_SOURCES.includes(
        parsed.source as CloseShortcutSource,
      )
        ? parsed.source
        : undefined;
      listener(parsed.command, source, {
        focusedTabId:
          typeof parsed.focusedTabId === "string" ? parsed.focusedTabId : null,
        focusedPageId:
          typeof parsed.focusedPageId === "string" ? parsed.focusedPageId : null,
        guestResource:
          typeof parsed.guestResource === "string" ? parsed.guestResource : null,
      });
    });
  },
  onBrowserState: (listener: (state: BrowserState) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.browserState, (payload) =>
      listener(payload as BrowserState),
    );
  },
  /** Authoritative live-page inventory pushes; replace the renderer mirror. */
  onBrowserPages: (listener: (snapshot: BrowserPagesSnapshot) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.browserPages, (payload) =>
      listener(payload as BrowserPagesSnapshot),
    );
  },
  onBrowserPreview: (
    listener: (event: {
      sessionId: string;
      path?: string;
      url?: string;
      tabId?: string;
      revealOnly?: boolean;
    }) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.browserPreview, (payload) =>
      listener(payload as {
        sessionId: string;
        path?: string;
        url?: string;
        tabId?: string;
        revealOnly?: boolean;
      }),
    );
  },
  onAgentEvent: (listener: (event: AgentEventEnvelope) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.agentMessage, (payload) =>
      listener(payload as AgentEventEnvelope),
    );
  },
  onAgentQueueChanged: (listener: (event: AgentQueueChangedEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.agentQueueChanged, (payload) =>
      listener(payload as AgentQueueChangedEvent),
    );
  },
  getTodos: (sessionId: string) =>
    invoke<SessionTodoSnapshot>(IPC.invoke.todosGet, { sessionId }),
  onTodosChanged: (listener: (snapshot: SessionTodoSnapshot) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.todosChanged, (payload) =>
      listener(payload as SessionTodoSnapshot),
    );
  },
  onOauthLogin: (listener: (event: OAuthLoginEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.providersOauth, (payload) =>
      listener(payload as OAuthLoginEvent),
    );
  },
  onMcpOAuth: (listener: (event: McpOAuthLoginEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.mcpOauth, (payload) =>
      listener(payload as McpOAuthLoginEvent),
    );
  },
  onExtensionPrompt: (listener: (prompt: TrustedExtensionUiPrompt) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.extensionsUiPrompt, (payload) =>
      listener(payload as TrustedExtensionUiPrompt),
    );
  },
  onExtensionStatus: (listener: (event: TrustedExtensionStatusEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.extensionsStatus, (payload) =>
      listener(payload as TrustedExtensionStatusEvent),
    );
  },
  onToast: (listener: (message: string) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.toast, (payload) =>
      listener((payload as { message: string }).message),
    );
  },
  onInsecureEndpointNotice: (listener: (payload: { host: string }) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.insecureEndpointNotice, (payload) =>
      listener(payload as { host: string }),
    );
  },
  onHostStatus: (listener: (status: HostStatusEvent) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.hostStatus, (payload) =>
      listener(payload as HostStatusEvent),
    );
  },
  onNotificationChanged: (
    listener: (notification: AppNotification) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.notificationChanged, (payload) =>
      listener((payload as { notification: AppNotification }).notification),
    );
  },
  onNotificationSound: (listener: () => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.notificationSound, () => listener());
  },

  // --- Remote hosts (R2b pairing UX) -----------------------------------------
  /** Paired remote `pi-host` list, redacted so no device token reaches here. */
  listRemoteHosts: () =>
    invoke<{ hosts: RemoteHostSummary[] }>(IPC.invoke.remoteHostList),
  /** Exchange `ppt1.` pairing token for a durable device token and connect. */
  pairRemoteHost: (request: RemoteHostPairRequest) =>
    invoke<RemoteHostPairResult>(IPC.invoke.remoteHostPair, request),
  /**
   * Install and pair a `pi-host` over SSH on a machine the user already
   * reaches, then bring it online (spec §5.2). Credentials come from the
   * user's own SSH configuration and agent.
   */
  bootstrapRemoteHost: (request: RemoteHostBootstrapRequest) =>
    invoke<RemoteHostBootstrapResult>(IPC.invoke.remoteHostBootstrap, request),
  /** Close and drop a paired host by its stable routing key. */
  removeRemoteHost: (hostKey: string) =>
    invoke<{ ok: true }>(IPC.invoke.remoteHostRemove, { hostKey }),
  reconnectRemoteHost: (hostKey: string) =>
    invoke<{ host: RemoteHostSummary }>(IPC.invoke.remoteHostReconnect, { hostKey }),
  remoteHostBrowseProjects: (hostKey: string, path?: string) =>
    invoke<RemoteHostBrowseProjectsResult>(IPC.invoke.remoteHostBrowseProjects, { hostKey, ...(path === undefined ? {} : { path }) }),
  remoteHostProjects: (hostKey: string) =>
    invoke<RemoteHostProjectsResult>(IPC.invoke.remoteHostProjects, { hostKey }),
  registerRemoteProject: (hostKey: string, path: string) =>
    invoke<RemoteHostRegisterProjectResult>(IPC.invoke.remoteHostRegisterProject, { hostKey, path }),
  remoteHostSessions: (hostKey: string) =>
    invoke<RemoteHostSessionsResult>(IPC.invoke.remoteHostSessions, { hostKey }),
  createRemoteSession: (request: RemoteHostCreateSessionRequest) =>
    invoke<RemoteHostCreateSessionResult>(IPC.invoke.remoteHostCreateSession, request),
  syncRemoteProviders: (request: RemoteHostSyncProvidersRequest) =>
    invoke<RemoteHostSyncProvidersResult>(IPC.invoke.remoteHostSyncProviders, request),
  remoteWorkspaceList: (sessionId: string, path = "") =>
    invoke<{ entries: FsEntry[] }>(IPC.invoke.fsList, { sessionId, path }),
  remoteWorkspaceRead: (sessionId: string, path: string) =>
    invoke<FsReadResult>(IPC.invoke.fsRead, { sessionId, path }),
  remoteWorkspaceDiff: (sessionId: string) =>
    invoke<WorkspaceDiff>(IPC.invoke.workspaceDiff, { sessionId }),
  onRemoteInteractions: (listener: (event: RemoteInteractionUpdate) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.remoteInteractions, (payload) => listener(payload as RemoteInteractionUpdate));
  },
  onSessionsChanged: (
    listener: (event: {
      reason?: string;
      pluginId?: string;
      projectPath?: string | null;
      selectSessionId?: string;
    }) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.sessionsChanged, (payload) =>
      listener(
        (payload ?? {}) as {
          reason?: string;
          pluginId?: string;
          projectPath?: string | null;
          selectSessionId?: string;
        },
      ),
    );
  },
  onNotificationActivated: (
    listener: (event: { id: string; sessionId: string }) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.notificationActivated, (payload) =>
      listener(payload as { id: string; sessionId: string }),
    );
  },
  onUpdateState: (listener: (state: UpdateState) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.updatesState, (payload) =>
      listener(payload as UpdateState),
    );
  },
  onPluginInstallProgress: (listener: (event: PluginInstallProgress) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.pluginInstallProgress, (payload) =>
      listener(payload as PluginInstallProgress),
    );
  },

  onPluginChanged: (
    listener: (event: { reason?: string; pluginId?: string }) => void,
  ) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.pluginChanged, (payload) =>
      listener((payload ?? {}) as { reason?: string; pluginId?: string }),
    );
  },
  onSettingsChanged: (listener: (patch: Record<string, unknown>) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.settingsChanged, (payload) =>
      listener((payload ?? {}) as Record<string, unknown>),
    );
  },
  onConfigSyncChanged: (listener: (state: ConfigSyncState) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.configSyncChanged, (payload) =>
      listener(payload as ConfigSyncState),
    );
  },
  onConfigSyncProgress: (listener: (progress: ConfigSyncProgress) => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.configSyncProgress, (payload) =>
      listener(payload as ConfigSyncProgress),
    );
  },
  onPluginLauncherShown: (listener: () => void) => {
    if (!window.piDesktop?.on) return () => undefined;
    return window.piDesktop.on(IPC.event.pluginLauncherShown, () => listener());
  },
};
