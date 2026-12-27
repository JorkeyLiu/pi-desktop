import type {
  ContextCompactionRecord,
  SessionDetail,
  SessionSummary,
  UiMessage,
} from "@pi-desktop/shared";
import {
  contextCompactionMark,
  mainHandoffCheckpointDetails,
} from "@pi-desktop/shared";
import { api } from "../../lib/api";
import { preferredAgentId } from "../../lib/agent-preferences";
import { sameComposerModelId } from "../../lib/composer-models";
import { scheduleHomeDraftAdopt } from "../../lib/composer-draft-cache";
import { resolveModelThinkingLevel } from "../../lib/model-thinking-preferences";
import {
  commitForkedSessionState,
  forkedSessionMessages,
  forkedSessionWindow,
  type ForkRequestBounds,
} from "../../lib/session-fork";
import { EMPTY_SESSION_WINDOW } from "../../lib/session-create";
import { inheritedSessionModelBinding } from "../../lib/session-model";
import {
  clearSessionPanes,
  retainSessionPane,
  resolveCurrentProjectPath,
} from "../../lib/session-panes";
import {
  sessionIsArchived,
  sessionIsPinned,
} from "../../lib/sidebar-preferences";
import type { AppState, DraftSessionConfiguration } from "../app-state";
import type { SessionRuntime } from "./session-runtime";
import type { StoreAccess } from "../slices/types";
import { switchWorkPanelSession } from "../slices/work-panel-slice";

export type PersistSessionOptions = {
  intent?: number;
  projectPath?: string | null;
  draftConfiguration?: DraftSessionConfiguration | null;
  /** Run the new session in its own git worktree (ADR 0329). */
  isolated?: boolean;
};

export type SessionCoordination = {
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
  rememberSessionCompactions: (
    sessionId: string,
    session:
      | {
          compaction?: ContextCompactionRecord;
          compactions?: ContextCompactionRecord[];
        }
      | null
      | undefined,
  ) => void;
  commitForkedSession: (
    session: SessionDetail,
    options: { activate: boolean; clearError?: boolean; bounds?: ForkRequestBounds },
  ) => void;
  persistSessionAndSelect: (
    options?: PersistSessionOptions,
  ) => Promise<string | null>;
  materializeDraftSession: (intent?: number) => Promise<string | null>;
};

export type SessionCoordinationDependencies = StoreAccess & {
  runtime: SessionRuntime;
  decorateSessions: (
    sessions: SessionSummary[],
    meta: AppState["sessionMeta"],
    previous?: SessionSummary[],
  ) => SessionSummary[];
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  untitledTaskTitle: () => string;
};

export function createSessionCoordination({
  get,
  set,
  runtime,
  decorateSessions,
  withoutRecordKey,
  untitledTaskTitle,
}: SessionCoordinationDependencies): SessionCoordination {
  function flushPendingSessionConfiguration(sessionId: string): Promise<void> {
    const active = runtime.sessionConfigurationFlushes.get(sessionId);
    if (active) return active;
    if (get().runningSessions[sessionId]) return Promise.resolve();

    const flush = (async () => {
      let failed = false;
      while (!get().runningSessions[sessionId]) {
        const config = runtime.pendingSessionConfigurations.get(sessionId);
        if (!config) break;
        try {
          const result = await api.configureSession(sessionId, config);
          if (runtime.pendingSessionConfigurations.get(sessionId) === config) {
            runtime.pendingSessionConfigurations.delete(sessionId);
          }
          set((state) => ({
            sessions: state.sessions.map((session) =>
              session.id === sessionId
                ? {
                    ...result.session,
                    pinned: sessionIsPinned(sessionId, state.sessionMeta),
                    archived: sessionIsArchived(sessionId, state.sessionMeta),
                  }
                : session,
            ),
          }));
        } catch (error) {
          get().showToast(
            error instanceof Error ? error.message : String(error),
            { variant: "error" },
          );
          void get().refreshSessions();
          if (runtime.pendingSessionConfigurations.get(sessionId) !== config) {
            continue;
          }
          failed = true;
          break;
        }
      }
      return failed;
    })();
    const settled = flush.then(() => undefined);
    runtime.sessionConfigurationFlushes.set(sessionId, settled);
    void flush.then((failed) => {
      if (runtime.sessionConfigurationFlushes.get(sessionId) === settled) {
        runtime.sessionConfigurationFlushes.delete(sessionId);
      }
      if (
        !failed &&
        runtime.pendingSessionConfigurations.has(sessionId) &&
        !get().runningSessions[sessionId]
      ) {
        void flushPendingSessionConfiguration(sessionId);
      }
    });
    return settled;
  }

  function rememberSessionCompactions(
    sessionId: string,
    session:
      | {
          compaction?: ContextCompactionRecord;
          compactions?: ContextCompactionRecord[];
        }
      | null
      | undefined,
  ): void {
    const records =
      session?.compactions ??
      (session?.compaction ? [session.compaction] : []);
    const marks = records.map((record) => {
      const mark = contextCompactionMark(record);
      // Belt-and-braces: attach the validated main-handoff identity from the
      // record itself even if the shared projection predates it in this
      // build — the validator is the one authority either way.
      const mainHandoff = mark.mainHandoff ?? mainHandoffCheckpointDetails(record.details);
      return {
        ...mark,
        ...(mainHandoff ? { mainHandoff } : {}),
        summary: record.summary,
      };
    });
    set((state) => ({
      sessionCompactions:
        marks.length > 0
          ? { ...state.sessionCompactions, [sessionId]: marks }
          : withoutRecordKey(state.sessionCompactions, sessionId),
    }));
  }

  function commitForkedSession(
    session: SessionDetail,
    options: {
      activate: boolean;
      clearError?: boolean;
      /** The bounds the fork request asked for, so the commit knows the answer's limits. */
      bounds?: ForkRequestBounds;
    },
  ): void {
    const { messages: _forkedMessages, ...summary } = session;
    const messages = forkedSessionMessages(session);
    // The child is stored in full; the answer is a page of it, capped by the
    // bounds the request asked for. The committed window records exactly that,
    // so a later edit or retry sees it is not canonical input.
    const historyWindow = forkedSessionWindow(session, options.bounds);
    // The child is durable on the host and enters local state here, so a list
    // read that was already in flight when the fork ran must not replace it.
    runtime.invalidateSessionList();
    runtime.cacheSessionTranscript(summary.id, messages, historyWindow);
    set((current) => {
      const commit = commitForkedSessionState(current, summary, {
        activate: options.activate,
      });
      const shared: Partial<AppState> = {
        sessions: decorateSessions(commit.sessions, current.sessionMeta, current.sessions),
        sessionHistory: {
          ...current.sessionHistory,
          [summary.id]: historyWindow,
        },
        ...(options.clearError ? { error: null, errorCode: null } : {}),
      };
      if (!commit.activated) return shared;
      return {
        ...switchWorkPanelSession(current, summary.id),
        ...shared,
        ...retainSessionPane(current, summary.id, messages),
        activeSessionId: summary.id,
        messages,
        page: "chat" as const,
        isRunning: false,
        navStack: commit.navStack as AppState["navStack"],
        navIndex: commit.navIndex,
      };
    });
    rememberSessionCompactions(summary.id, session);
    void get().restorePendingPlan(summary.id);
    void get().restorePendingInteractive(summary.id);
  }

  function revealEmptyCreatingSession(intent: number): void {
    if (!runtime.navigationIntentIsCurrent(intent)) return;
    set((state) => {
      if (
        !state.activeSessionId &&
        state.page === "chat" &&
        state.messages.length === 0 &&
        state.retainedSessionIds.length === 0
      ) {
        return {};
      }
      return {
        ...switchWorkPanelSession(state, undefined),
        ...clearSessionPanes(),
        activeSessionId: undefined,
        selectingSessionId: undefined,
        messages: [],
        page: "chat" as const,
        isRunning: false,
      };
    });
  }

  function commitCreatedEmptySession(
    summary: SessionSummary,
    options: { activate: boolean },
  ): void {
    const messages: UiMessage[] = [];
    runtime.cacheSessionTranscript(summary.id, messages, EMPTY_SESSION_WINDOW);
    if (options.activate) scheduleHomeDraftAdopt(summary.id);
    set((current) => {
      const commit = commitForkedSessionState(current, summary, {
        activate: options.activate,
      });
      const shared: Partial<AppState> = {
        sessions: decorateSessions(commit.sessions, current.sessionMeta, current.sessions),
        sessionHistory: {
          ...current.sessionHistory,
          [summary.id]: EMPTY_SESSION_WINDOW,
        },
      };
      if (!commit.activated) return shared;
      return {
        ...switchWorkPanelSession(current, summary.id),
        ...shared,
        ...retainSessionPane(current, summary.id, messages),
        activeSessionId: summary.id,
        selectingSessionId: undefined,
        draftConfiguration: null,
        messages,
        page: "chat" as const,
        isRunning: current.runningSessions[summary.id] ?? false,
        navStack: commit.navStack as AppState["navStack"],
        navIndex: commit.navIndex,
      };
    });
  }

  async function persistSessionAndSelect(
    options: PersistSessionOptions = {},
  ): Promise<string | null> {
    const active = options.intent ?? runtime.beginNavigationIntent();
    const state = get();
    const settings = state.settings;
    // The default creation target is the current project derived from the
    // session on screen, not the stored workspace: a draft sent while a
    // session from another project is open materializes in that session's
    // project, and only the no-session state falls back to the stored
    // workspace inside the selector.
    const projectPath =
      options && "projectPath" in options
        ? options.projectPath
        : resolveCurrentProjectPath(state);
    const draftConfig =
      options && "draftConfiguration" in options
        ? options.draftConfiguration
        : state.draftConfiguration;
    const inherited = inheritedSessionModelBinding({
      draft: draftConfig,
      settings,
      providers: state.providers,
      recentModels: state.recentModels,
    });
    const defaultProvider = state.providers.find(
      (provider) => provider.id === inherited.providerId,
    );
    const inheritedBinding = defaultProvider?.models.find((candidate) =>
      sameComposerModelId(candidate.id, inherited.modelId ?? ""),
    );
    const catalogModel = inherited.providerId && inherited.modelId
      ? state.providerModels[inherited.providerId]?.find((candidate) =>
          sameComposerModelId(candidate.modelId, inherited.modelId ?? ""),
        )
      : undefined;
    // A model the user already chose an effort for starts there; otherwise the
    // model's own binding default decides, exactly as before.
    const inheritedThinkingLevel = resolveModelThinkingLevel({
      providerId: inherited.providerId,
      modelId: inherited.modelId,
      binding: inheritedBinding,
      catalogMatched: catalogModel?.catalogSource === "models.dev",
      fallbackLevels: defaultProvider?.supportedThinkingLevels,
    });
    const previousSessionId = state.activeSessionId;
    revealEmptyCreatingSession(active);
    let created: Awaited<ReturnType<typeof api.createSession>>;
    try {
      const createAgentId =
        draftConfig?.agentId ?? preferredAgentId(state, projectPath);
      created = await api.createSession({
        title: untitledTaskTitle(),
        agentId: createAgentId,
        mode: createAgentId,
        thinkingLevel: draftConfig?.thinkingLevel ?? inheritedThinkingLevel,
        permissionMode: draftConfig?.permissionMode,
        providerId: inherited.providerId,
        modelId: inherited.modelId,
        modelSelectionSource: inherited.modelSelectionSource,
        projectPath: projectPath ?? undefined,
        ...(options.isolated ? { isolated: true } : {}),
      });
    } catch (error) {
      if (previousSessionId && runtime.navigationIntentIsCurrent(active)) {
        void get().selectSession(previousSessionId, {
          navigationIntent: active,
        });
      }
      throw error;
    }
    const sessionId = created.session.id;
    if (!runtime.navigationIntentIsCurrent(active)) {
      commitCreatedEmptySession(created.session, { activate: false });
      return null;
    }
    commitCreatedEmptySession(created.session, { activate: true });
    return sessionId;
  }

  async function materializeDraftSession(
    intent?: number,
  ): Promise<string | null> {
    const state = get();
    const scopeKey = runtime.newSessionScopeKey(resolveCurrentProjectPath(state));
    const pending = runtime.pendingNewSessionRequests.get(scopeKey);
    if (pending) {
      await pending;
      const activeId = get().activeSessionId;
      if (activeId) return activeId;
    }
    return persistSessionAndSelect({ intent });
  }

  return {
    flushPendingSessionConfiguration,
    rememberSessionCompactions,
    commitForkedSession,
    persistSessionAndSelect,
    materializeDraftSession,
  };
}
