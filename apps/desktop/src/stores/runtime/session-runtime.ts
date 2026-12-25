import type {
  AgentEventEnvelope,
  SessionDetail,
  SessionHistoryScope,
  SessionSummary,
  UiMessage,
} from "@pi-desktop/shared";
import {
  applyMessageUpdate,
  isGlobalPermissionMode,
  type GlobalPermissionMode,
  preparingToolMessage,
  sortMessagesByAnnouncementOrder,
  toolPreparationScope,
  isProjectedChildMessage,
  isChildRunFactsMessage,
  projectChildFactsForRead,
  projectChildPayloadsForRead,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { createNavigationIntentController } from "../../lib/navigation-intent";
import {
  applyPreparingTool,
  beginLiveToolExecution,
  clearLivePreparedTools,
  dedupeSessionMessages,
  durableCoversLiveSessionMessages,
  mergeLiveSessionMessages,
  projectMessageEnd,
  preserveFullChildRows,
  removeLiveSessionMessage,
  tagProjectedMessageAnnouncement,
  upsertLiveSessionMessage,
} from "../../lib/session-transcript";
import {
  getSessionMessageSnapshot,
  getSessionToolMessagePositions,
  peekSessionMessageSnapshot,
  snapshotHasProjectedChildRows,
  snapshotHasChildRunFactsRows,
} from "../../lib/session-transcript-updates";
import {
  mergeOlderTranscriptWindow,
  sessionReadIsScoped,
  sessionReadLooksEmpty,
  sessionWindowHasRenderableRow,
} from "../../lib/session-transcript-read";
import { sessionIsArchived, type SessionMeta } from "../../lib/sidebar-preferences";
import {
  normalizeProjectPath,
  sessionMatchesProject,
} from "../../lib/sidebar-session-groups";
import type { ComposerDraftSnapshot } from "../../lib/composer-smart-stop";
import type { ModelSelectionSource } from "../../lib/session-model";
import { formatToolValue } from "../../lib/tool-display";
import { recordPaneTranscript } from "../../lib/session-panes";
import type { AppState, SessionHistoryWindow } from "../app-state";
import type { StoreAccess } from "../slices/types";

export const SESSION_TRANSCRIPT_CACHE_LIMIT = 20;
export const SESSION_TRANSCRIPT_PAGE_SIZE = 100;
export const SESSION_TRANSCRIPT_CONTENT_LIMIT = 64 * 1024;

export type SubmittedComposerDraft = {
  messageCountBeforeSend: number;
  draft: ComposerDraftSnapshot;
  abortResolution?: Promise<boolean>;
  resolveAbort?: (restored: boolean) => void;
};

export type SessionConfiguration = Pick<
  SessionSummary,
  "agentId" | "providerId" | "modelId" | "thinkingLevel"
> &
  Partial<Pick<SessionSummary, "mode" | "permissionMode">> & {
    /** Provenance of providerId/modelId; absent/null = automatic. */
    modelSelectionSource?: ModelSelectionSource | null;
  };

export type SessionSelection = { id: string; intent: number };

export type SessionRuntime = {
  readonly pendingNewSessionRequests: Map<string, Promise<void>>;
  readonly sessionTranscriptCache: Map<string, UiMessage[]>;
  readonly liveSessionTranscripts: Set<string>;
  readonly sessionHistoryCache: Map<string, SessionHistoryWindow>;
  readonly submittedComposerDrafts: Map<string, SubmittedComposerDraft>;
  readonly pendingSessionConfigurations: Map<string, SessionConfiguration>;
  readonly sessionConfigurationFlushes: Map<string, Promise<void>>;
  beginNavigationIntent: () => number;
  navigationIntentIsCurrent: (intent: number) => boolean;
  newSessionScopeKey: (projectPath?: string | null) => string;
  latestSessionInScope: (
    sessions: SessionSummary[],
    projectPath: string | null,
    sessionMeta: Record<string, SessionMeta>,
  ) => SessionSummary | undefined;
  liveMessageCountForSession: (
    id: string,
    state: Pick<AppState, "activeSessionId" | "messages" | "retainedTranscripts">,
  ) => number;
  cacheSessionTranscript: (
    id: string,
    messages: UiMessage[],
    window?: SessionHistoryWindow,
  ) => UiMessage[];
  syncTranscriptProjection: (state: AppState, previous: AppState) => void;
  loadSessionDetail: (
    id: string,
    options?: {
      messageBefore?: number;
      messageLimit?: number;
      contentLimit?: number;
      historyScope?: SessionHistoryScope;
      announceOrder?: boolean;
      projectChildPayloads?: true;
    },
  ) => ReturnType<typeof api.getSession>;
  loadFullSessionMessages: (id: string, cache?: boolean) => Promise<UiMessage[] | null>;
  insertOptimisticUserMessage: (sessionId: string, message: UiMessage) => void;
  retractOptimisticUserMessage: (sessionId: string, message: UiMessage) => void;
  cacheBackgroundTranscriptEvent: (envelope: AgentEventEnvelope) => void;
  mergeSessionConfiguration: (
    current: SessionConfiguration | undefined,
    next: SessionConfiguration,
  ) => SessionConfiguration;
  pendingPermissionMode: (sessionId: string) => GlobalPermissionMode | undefined;
  queueWorkspaceAlignment: <T>(task: () => Promise<T>) => Promise<T>;
  beginSessionSelection: (id: string, intent: number) => SessionSelection;
  isCurrentSessionSelection: (selection: SessionSelection) => boolean;
  isSessionSelectionPending: (sessionId: string) => boolean;
  clearSessionSelection: (selection: SessionSelection) => void;
  isSessionSelectionForIntent: (intent: number) => boolean;
  recordToolStart: (
    toolCallId: string,
    value: {
      toolName: string;
      args: unknown;
      createdAt: string;
      parentToolCallId?: string;
      nestedParentToolCallId?: string;
      agentName?: string;
    },
  ) => void;
  getToolStart: (toolCallId: string) => {
    toolName: string;
    args: unknown;
    createdAt: string;
    parentToolCallId?: string;
    nestedParentToolCallId?: string;
    agentName?: string;
  } | undefined;
  removeToolStart: (toolCallId: string) => void;
  /**
   * The revision a session-list read has to match to publish its snapshot.
   * A local mutation that changes inventory bumps it, so a read requested
   * before that mutation can never resurrect the state it replaced.
   */
  sessionListRevision: () => number;
  invalidateSessionList: () => void;
  nextPlanSyncGeneration: (sessionId: string) => number;
  planSyncGeneration: (sessionId: string) => number;
  /**
   * Aggregate counts of the transcript cache (entries, retained rows,
   * and whether `sessionId` is cached). Read-only: the cached arrays
   * themselves never leave the runtime. `rows` sums array lengths over
   * at most SESSION_TRANSCRIPT_CACHE_LIMIT entries.
   */
  cacheScalars: (
    sessionId?: string | null,
  ) => { entries: number; rows: number; includesSession: boolean | null };
};

type ToolStart = NonNullable<ReturnType<SessionRuntime["getToolStart"]>>;

type SessionDetailRead = { session: SessionDetail | null };

/**
 * Legacy compatibility for unscoped physical windows.
 *
 * A bounded physical tail can open on nothing the transcript draws: a long
 * delegation chain fills the whole tail with rows that belong under a `Task`
 * card just before the window. That is the pre-scope read model, where delegate
 * rows share the parent's physical offsets. A main-scoped page excludes them by
 * definition, so it never needs this walk: its rows are top-level rows, and an
 * empty scoped answer is a real empty history, not a hidden `Task`.
 *
 * The widened window is still one continuous physical range: the tail read
 * remains authoritative for `messageEnd`/`hasMoreAfter`, while `messageStart`
 * and `hasMoreBefore` describe the older edge. A page that cannot move the
 * cursor ends the walk, and a failed older read keeps the valid tail instead of
 * turning a readable session into an error.
 */
async function readWindowWithRenderableRow(
  id: string,
  detail: SessionDetailRead,
  options: { messageLimit?: number; contentLimit?: number; historyScope?: SessionHistoryScope },
): Promise<SessionDetailRead> {
  let session = detail.session;
  if (!session || sessionReadIsScoped(session) || sessionWindowHasRenderableRow(session)) return detail;
  const messageLimit = options.messageLimit ?? SESSION_TRANSCRIPT_PAGE_SIZE;
  while (session.hasMoreBefore === true && (session.messageStart ?? 0) > 0) {
    let older: SessionDetailRead;
    try {
      older = await api.getSession(id, {
        messageBefore: session.messageStart ?? 0,
        messageLimit,
        contentLimit: options.contentLimit,
      });
    } catch {
      break;
    }
    const merged = mergeOlderTranscriptWindow(session, older.session);
    if (!merged) break;
    session = merged;
    if (sessionWindowHasRenderableRow(session)) break;
  }
  return { ...detail, session };
}

export function createSessionRuntime({ get, set }: StoreAccess): SessionRuntime {
  const navigationIntents = createNavigationIntentController();
  let pendingSessionSelection: SessionSelection | null = null;
  let sessionWorkspaceQueue: Promise<unknown> = Promise.resolve();

  const pendingNewSessionRequests = new Map<string, Promise<void>>();
  const sessionTranscriptCache = new Map<string, UiMessage[]>();
  const liveSessionTranscripts = new Set<string>();
  // Session inventory revisions: a list read publishes its snapshot only if no
  // local mutation changed inventory while it was in flight.
  let sessionListRevision = 0;
  const sessionHistoryCache = new Map<string, SessionHistoryWindow>();
  const submittedComposerDrafts = new Map<string, SubmittedComposerDraft>();
  const pendingSessionConfigurations = new Map<string, SessionConfiguration>();
  const sessionConfigurationFlushes = new Map<string, Promise<void>>();
  const sessionDetailLoads = new Map<string, ReturnType<typeof api.getSession>>();
  const toolStartsByCallId = new Map<string, ToolStart>();
  const planSyncGenerations = new Map<string, number>();

  function cacheSessionTranscript(
    id: string,
    messages: UiMessage[],
    window?: SessionHistoryWindow,
  ): UiMessage[] {
    // A stale reduced row never shadows the full copy this cache already
    // holds for the same id (see preserveFullChildRows). The normalized
    // array is returned so callers commit exactly what was cached.
    const normalized = dedupeSessionMessages(
      preserveFullChildRows(sessionTranscriptCache.get(id), messages),
    );
    sessionTranscriptCache.delete(id);
    sessionTranscriptCache.set(id, normalized);
    if (window) {
      // The stored marker describes the array actually cached: preservation
      // may have replaced every reduced row with its full counterpart (or
      // left a mixed array whose reduced rows have no full counterpart).
      const normalizedHasProjected =
        snapshotHasProjectedChildRows(peekSessionMessageSnapshot(normalized)) ??
        normalized.some(isProjectedChildMessage);
      const normalizedHasFacts =
        snapshotHasChildRunFactsRows(peekSessionMessageSnapshot(normalized)) ??
        normalized.some(isChildRunFactsMessage);
      // The host discriminator is honoured only when facts rows actually
      // landed: an older host that ignored the opt-in answers full rows and
      // the window stays a plain full window (legacy mode, no false bound).
      const factsProjected = normalizedHasFacts && window.childRunFactsProjected !== false;
      const nextWindow: SessionHistoryWindow = { ...window };
      if (normalizedHasProjected) nextWindow.childPayloadProjected = true;
      else delete nextWindow.childPayloadProjected;
      if (factsProjected) nextWindow.childRunFactsProjected = true;
      else delete nextWindow.childRunFactsProjected;
      sessionHistoryCache.set(id, nextWindow);
    }
    while (sessionTranscriptCache.size > SESSION_TRANSCRIPT_CACHE_LIMIT) {
      const oldestId = sessionTranscriptCache.keys().next().value;
      if (typeof oldestId !== "string") break;
      sessionTranscriptCache.delete(oldestId);
      sessionHistoryCache.delete(oldestId);
      liveSessionTranscripts.delete(oldestId);
    }
    return normalized;
  }

  function loadSessionDetail(
    id: string,
    options?: {
      messageBefore?: number;
      messageLimit?: number;
      contentLimit?: number;
      historyScope?: SessionHistoryScope;
      announceOrder?: boolean;
      projectChildPayloads?: true;
      projectChildFacts?: true;
    },
  ) {
    // The reduced-child opt-in is clamped here, at the one runtime boundary:
    // only an actual local-engine session that is not running at request
    // time, on an eligible bounded latest main read, may carry it. A session
    // that starts running between a caller's check and this read loses the
    // opt-in instead of receiving reduced rows under live output. The
    // child-run-facts opt-in clamps identically; an older host ignores it
    // and answers the legacy full span, and the window is only marked
    // facts-projected when the response actually carries facts rows (the
    // `mainDisplayProjection` discriminator), never on the request alone.
    const stateAtRequest = get();
    const summary = stateAtRequest.sessions.find((session) => session.id === id);
    const localEngine =
      !id.startsWith("native-pi:") &&
      !id.startsWith("remote:") &&
      summary?.source !== "remote" &&
      summary?.source !== "pi-native";
    const {
      projectChildPayloads: _rawProjectChildPayloads,
      projectChildFacts: _rawProjectChildFacts,
      ...baseOptions
    } = options ?? {};
    const idleLocal = localEngine && stateAtRequest.runningSessions[id] !== true;
    const projectChildPayloads: true | undefined =
      idleLocal && projectChildPayloadsForRead(options ?? {}) === true ? true : undefined;
    const projectChildFacts: true | undefined =
      idleLocal && projectChildFactsForRead(options ?? {}) === true ? true : undefined;
    const effectiveOptions = {
      ...baseOptions,
      ...(projectChildPayloads ? { projectChildPayloads: true as const } : {}),
      ...(projectChildFacts ? { projectChildFacts: true as const } : {}),
    };
    // In-flight identity includes the projection shape: a full read and a
    // reduced read for the same session must never join each other's promise.
    const loadKey = `${id}|${projectChildFacts ? "facts" : projectChildPayloads ? "projected" : "full"}`;
    const active = sessionDetailLoads.get(loadKey);
    if (active && options?.messageBefore === undefined) return active;
    const request = api.getSession(id, effectiveOptions).then(async (detail) => {
      if (options?.messageBefore === undefined && detail.session) {
        detail = await readWindowWithRenderableRow(id, detail, options ?? {});
      }
      if (detail.session && options?.messageBefore === undefined) {
        const state = get();
        const cachedLive =
          sessionTranscriptCache.get(id) ?? state.retainedTranscripts[id];
        // The cache is the one authority for the opened window: live child
        // rows merged here are folded under their Task card by the
        // transcript projection and never become visible rows, so a scoped
        // read must not strip them out of the main array.
        const liveMessages = cachedLive;
        const messages =
          (liveSessionTranscripts.has(id) || state.runningSessions[id]) &&
          liveMessages
            ? mergeLiveSessionMessages(detail.session.messages ?? [], liveMessages)
            : detail.session.messages ?? [];
        // Never cache a suspiciously empty window (issue #795): hover prefetch
        // would then re-serve that emptiness on every later open, and the
        // session could not recover without a restart.
        if (messages.length > 0 || !sessionReadLooksEmpty(detail.session)) {
          cacheSessionTranscript(id, messages, {
            messageStart: detail.session.messageStart ?? 0,
            hasMoreBefore: detail.session.hasMoreBefore === true,
            contentLimited: options?.contentLimit !== undefined,
            ...(messages.some(isProjectedChildMessage)
              ? { childPayloadProjected: true }
              : {}),
            ...(detail.session.mainDisplayProjection === "childRunFacts"
              ? { childRunFactsProjected: true }
              : {}),
            ...(detail.session.historyScope
              ? { scope: detail.session.historyScope }
              : {}),
          });
        }
      }
      return detail;
    });
    if (options?.messageBefore === undefined) sessionDetailLoads.set(loadKey, request);
    const clear = () => {
      if (
        options?.messageBefore === undefined &&
        sessionDetailLoads.get(loadKey) === request
      ) {
        sessionDetailLoads.delete(loadKey);
      }
    };
    void request.then(clear, clear);
    return request;
  }

  /** Every canonical writer (streaming, edits, retries) shares this cache boundary. */
  function syncTranscriptProjection(state: AppState, previous: AppState) {
    if (state.messages === previous.messages && state.activeSessionId === previous.activeSessionId) return;
    const id = state.activeSessionId;
    if (!id) return;
    if (state.runningSessions[id] || previous.runningSessions[id]) liveSessionTranscripts.add(id);
    cacheSessionTranscript(id, state.messages, state.sessionHistory[id]);
    if (state.retainedTranscripts[id] === state.messages) return;
    set((current) => current.activeSessionId === id
      ? recordPaneTranscript(current, id, current.messages) : {});
  }

  async function loadFullSessionMessages(id: string, cache = true): Promise<UiMessage[] | null> {
    const detail = await api.getSession(id);
    if (!detail.session) return null;
    // The single announcement coordinate orders a reload exactly as it
    // ordered the live inserts; a window with any coordinateless row keeps
    // the host's array order. Sorting stays inside this read window.
    const messages = sortMessagesByAnnouncementOrder(detail.session.messages ?? []);
    if (cache) cacheSessionTranscript(id, messages, {
        messageStart: 0,
        hasMoreBefore: false,
      });
    return messages;
  }

  function insertOptimisticUserMessage(sessionId: string, message: UiMessage): void {
    const state = get();
    if (state.activeSessionId === sessionId) {
      set((current) => ({
        messages: upsertLiveSessionMessage(current.messages, message),
      }));
      return;
    }
    const cached = sessionTranscriptCache.get(sessionId);
    if (cached) {
      sessionTranscriptCache.set(
        sessionId,
        upsertLiveSessionMessage(cached, message),
      );
    }
  }

  function retractOptimisticUserMessage(sessionId: string, message: UiMessage): void {
    const state = get();
    if (state.activeSessionId === sessionId) {
      set((current) =>
        current.messages.includes(message)
          ? { messages: removeLiveSessionMessage(current.messages, message.id) }
          : current,
      );
      return;
    }
    const cached = sessionTranscriptCache.get(sessionId);
    if (cached?.includes(message)) {
      sessionTranscriptCache.set(
        sessionId,
        removeLiveSessionMessage(cached, message.id),
      );
    }
  }

  function projectTranscriptEvent(current: UiMessage[], envelope: AgentEventEnvelope): UiMessage[] {
    const { event } = envelope;
    let next = current;
    switch (event.type) {
      case "message_start": {
        // A new assistant message ends the previous attempt: a call it
        // prepared but never executed is not history.
        const base =
          event.message.role === "assistant"
            ? clearLivePreparedTools(current, toolPreparationScope(envelope))
            : current;
        next = upsertLiveSessionMessage(base, tagProjectedMessageAnnouncement(event.message, envelope));
        break;
      }
      case "message_update": {
        const normalized = dedupeSessionMessages(current);
        const index = getSessionMessageSnapshot(normalized).positions.get(event.message.id);
        const previous = index === undefined ? undefined : normalized[index];
        next = upsertLiveSessionMessage(normalized, applyMessageUpdate(previous, {
          ...event,
          message: tagProjectedMessageAnnouncement(event.message, envelope),
        }));
        break;
      }
      case "message_end": {
        const projected = projectMessageEnd(current, {
          ...event,
          message: tagProjectedMessageAnnouncement(event.message, envelope),
        });
        next =
          event.message.role === "assistant" &&
          (event.message.status === "error" || event.message.status === "aborted")
            ? clearLivePreparedTools(projected, toolPreparationScope(envelope))
            : projected;
        break;
      }
      case "tool_prepare":
        next = applyPreparingTool(
          current,
          preparingToolMessage(envelope, event),
        );
        break;
      case "tool_start":
        // Executing continues the preparing row in place: same id, same
        // position, now with the call's real arguments.
        next = beginLiveToolExecution(current, {
          id: event.toolCallId,
          role: "tool",
          content: "",
          createdAt: new Date(envelope.ts).toISOString(),
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          toolArgs: event.args,
          toolStatus: "running",
          status: "streaming",
          ...(typeof envelope.announceOrder === "number" && envelope.announceOrder > 0
            ? { announceOrder: envelope.announceOrder }
            : {}),
          ...(typeof envelope.contextAnchor === "number" && envelope.contextAnchor > 0
            ? { contextAnchor: envelope.contextAnchor }
            : {}),
          ...(envelope.parentToolCallId
            ? { parentToolCallId: envelope.parentToolCallId }
            : {}),
          ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
          ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
        });
        break;
      case "tool_update": {
        if (event.partialResult === undefined) return current;
        const index = getSessionToolMessagePositions(current, event.toolCallId)
          .find((position) => current[position].toolStatus === "running");
        if (index === undefined) return current;
        const existing = current[index];
        next = upsertLiveSessionMessage(current, {
          ...existing,
          content:
            typeof event.partialResult === "string"
              ? event.partialResult
              : formatToolValue(event.partialResult),
          toolResult: event.partialResult,
        });
        break;
      }
      case "tool_end": {
        const toolStart = toolStartsByCallId.get(event.toolCallId);
        const completedAt = new Date(envelope.ts).toISOString();
        const completed: UiMessage = {
          id: event.toolCallId,
          role: "tool",
          content:
            typeof event.result === "string"
              ? event.result
              : JSON.stringify(event.result, null, 2),
          createdAt: toolStart?.createdAt ?? completedAt,
          toolCallId: event.toolCallId,
          ...(toolStart?.toolName ? { toolName: toolStart.toolName } : {}),
          ...(toolStart ? { toolArgs: toolStart.args } : {}),
          toolCompletedAt: completedAt,
          toolDurationMs: toolStart
            ? Math.max(0, envelope.ts - Date.parse(toolStart.createdAt))
            : 0,
          toolStatus: event.isError ? "error" : "success",
          toolResult: event.result,
          ...(event.toolUsage ? { toolUsage: event.toolUsage } : {}),
          status: "complete",
          isError: event.isError,
          ...(typeof envelope.announceOrder === "number" && envelope.announceOrder > 0
            ? { announceOrder: envelope.announceOrder }
            : {}),
          ...(typeof envelope.contextAnchor === "number" && envelope.contextAnchor > 0
            ? { contextAnchor: envelope.contextAnchor }
            : {}),
        };
        const existing = current.find(
          (message) => message.toolCallId === event.toolCallId,
        );
        next = existing
          ? upsertLiveSessionMessage(current, {
              ...existing,
              ...completed,
              toolName: existing.toolName ?? completed.toolName,
              toolArgs: existing.toolArgs ?? completed.toolArgs,
              createdAt: existing.createdAt || completed.createdAt,
            })
          : upsertLiveSessionMessage(current, completed);
        break;
      }
      case "turn_end":
      case "agent_end":
      case "error":
        // The attempt is over, so nothing it was still preparing will run.
        next = clearLivePreparedTools(current, toolPreparationScope(envelope));
        break;
      default:
        return current;
    }

    return next;
  }

  function cacheBackgroundTranscriptEvent(envelope: AgentEventEnvelope): void {
    const { sessionId } = envelope;
    const state = get();
    const current =
      sessionTranscriptCache.get(sessionId) ?? state.retainedTranscripts[sessionId];
    if (!current) return;

    const next = projectTranscriptEvent(current, envelope);
    if (next === current) return;
    liveSessionTranscripts.add(sessionId);
    cacheSessionTranscript(
      sessionId,
      next,
      sessionHistoryCache.get(sessionId) ?? state.sessionHistory[sessionId],
    );
  }

  function queueWorkspaceAlignment<T>(task: () => Promise<T>): Promise<T> {
    const next = sessionWorkspaceQueue.then(task, task);
    sessionWorkspaceQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  function recordToolStart(toolCallId: string, value: ToolStart): void {
    if (toolStartsByCallId.size >= 512) {
      const oldest = toolStartsByCallId.keys().next().value;
      if (oldest !== undefined) toolStartsByCallId.delete(oldest);
    }
    toolStartsByCallId.set(toolCallId, value);
  }

  return {
    pendingNewSessionRequests,
    sessionTranscriptCache,
    liveSessionTranscripts,
    sessionHistoryCache,
    syncTranscriptProjection,
    submittedComposerDrafts,
    pendingSessionConfigurations,
    sessionConfigurationFlushes,
    beginNavigationIntent: () => navigationIntents.begin(),
    navigationIntentIsCurrent: (intent) => navigationIntents.isCurrent(intent),
    newSessionScopeKey: (projectPath) =>
      normalizeProjectPath(projectPath) ?? "<temporary>",
    latestSessionInScope: (sessions, projectPath, sessionMeta) =>
      sessions
        .filter((session) => sessionMatchesProject(session, projectPath))
        .sort((a, b) => {
          const aUpdated = Date.parse(a.updatedAt);
          const bUpdated = Date.parse(b.updatedAt);
          const aTime = Number.isFinite(aUpdated) ? aUpdated : 0;
          const bTime = Number.isFinite(bUpdated) ? bUpdated : 0;
          return bTime - aTime || b.id.localeCompare(a.id);
        })
        .find((session) => !sessionIsArchived(session.id, sessionMeta)),
    liveMessageCountForSession: (id, state) =>
      state.activeSessionId === id
        ? state.messages.length
        : sessionTranscriptCache.get(id)?.length ??
          state.retainedTranscripts[id]?.length ??
          0,
    cacheSessionTranscript,
    loadSessionDetail,
    loadFullSessionMessages,
    insertOptimisticUserMessage,
    retractOptimisticUserMessage,
    cacheBackgroundTranscriptEvent,
    mergeSessionConfiguration: (current, next) => {
      if (!current) return next;
      const merged: Record<string, unknown> = { ...current };
      for (const [key, value] of Object.entries(next)) {
        if (value !== undefined) merged[key] = value;
      }
      return merged as SessionConfiguration;
    },
    pendingPermissionMode: (sessionId) => {
      const mode = pendingSessionConfigurations.get(sessionId)?.permissionMode;
      return isGlobalPermissionMode(mode) ? mode : undefined;
    },
    queueWorkspaceAlignment,
    beginSessionSelection: (id, intent) => {
      const selection = { id, intent };
      pendingSessionSelection = selection;
      return selection;
    },
    isCurrentSessionSelection: (selection) =>
      pendingSessionSelection === selection,
    isSessionSelectionPending: (sessionId) =>
      pendingSessionSelection?.id === sessionId,
    clearSessionSelection: (selection) => {
      if (pendingSessionSelection === selection) pendingSessionSelection = null;
    },
    isSessionSelectionForIntent: (intent) =>
      pendingSessionSelection?.intent === intent,
    recordToolStart,
    getToolStart: (toolCallId) => toolStartsByCallId.get(toolCallId),
    removeToolStart: (toolCallId) => toolStartsByCallId.delete(toolCallId),
    sessionListRevision: () => sessionListRevision,
    invalidateSessionList: () => {
      sessionListRevision += 1;
    },
    nextPlanSyncGeneration: (sessionId) => {
      const next = (planSyncGenerations.get(sessionId) ?? 0) + 1;
      planSyncGenerations.set(sessionId, next);
      return next;
    },
    planSyncGeneration: (sessionId) => planSyncGenerations.get(sessionId) ?? 0,
    cacheScalars: (sessionId) => {
      let rows = 0;
      for (const messages of sessionTranscriptCache.values()) rows += messages.length;
      return {
        entries: sessionTranscriptCache.size,
        rows,
        includesSession: sessionId ? sessionTranscriptCache.has(sessionId) : null,
      };
    },
  };
}

export function sessionMessagesCoverLiveTail(
  durable: UiMessage[],
  live: UiMessage[] | undefined,
): boolean {
  return durableCoversLiveSessionMessages(durable, live);
}
