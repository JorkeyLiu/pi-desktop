import i18n from "i18next";
import type {
  PendingInteractiveRequests,
  SessionDetail,
  SessionSummary,
  UiMessage,
} from "@pi-desktop/shared";
import { BUILTIN_DEFAULT_AGENT_ID, isChildRunFactsMessage, isProjectedChildMessage, MAIN_HISTORY_SCOPE } from "@pi-desktop/shared";
import {
  EMPTY_SESSION_WINDOW,
  sessionIsReusableEmpty,
} from "../../lib/session-create";
import type { ForkRequestBounds } from "../../lib/session-fork";
import {
  pinnedSessionModelBinding,
  sessionNeedsModelPin,
} from "../../lib/session-model";
import {
  retainSessionPane,
  resolveCurrentProjectPath,
  resolveFocusedSessionId,
} from "../../lib/session-panes";
import {
  projectPathsForNewSessions,
  sessionMatchesProject,
} from "../../lib/sidebar-session-groups";
import {
  sessionIsArchived,
  sessionIsPinned,
  type SessionMeta,
} from "../../lib/sidebar-preferences";
import { saveLastSelectedSession } from "../../lib/workspace-preferences";
import { normalizeProjectPath, saveSidebarPreferences } from "../../lib/sidebar-preferences";
import { preferencesFromState } from "../helpers/store-helpers";
import {
  preferredAgentId,
  rememberAgentPreference,
  resetRememberedAgentDefaults,
} from "../../lib/agent-preferences";
import { api } from "../../lib/api";
import { isRemoteSession, safeSessionSummary, sessionAllows } from "../../lib/remote-session-safety";
import { createRefreshCoordinator } from "../../lib/refresh-coordinator";
import { openRemoteProjectSession, remoteProjectForSession } from "../../lib/remote-project-session";
import {
  applyOptimisticSessionConfiguration,
} from "../../lib/session-thinking";
import {
  durableCoversLiveSessionMessages,
  mergeLiveSessionMessages,
} from "../../lib/session-transcript";
import { sessionReadLooksEmpty } from "../../lib/session-transcript-read";
import { transcriptViewMessages } from "../../lib/transcript-reading";
import type {
  AppState,
  DraftSessionConfiguration,
  SessionHistoryWindow,
} from "../app-state";
import {
  type SessionRuntime,
} from "../runtime/session-runtime";
import type { StoreAccess } from "./types";
import { switchWorkPanelSession } from "./work-panel-slice";

export type SessionSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  decorateSessions: (
    sessions: SessionSummary[],
    meta: Record<string, SessionMeta>,
    previous?: SessionSummary[],
  ) => SessionSummary[];
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  rememberSessionCompactions: (
    sessionId: string,
    session:
      | {
          compaction?: import("@pi-desktop/shared").ContextCompactionRecord;
          compactions?: import("@pi-desktop/shared").ContextCompactionRecord[];
        }
      | null
      | undefined,
  ) => void;
  commitForkedSession: (
    session: SessionDetail,
    options: { activate: boolean; clearError?: boolean; bounds?: ForkRequestBounds },
  ) => void;
  persistSessionAndSelect: (options: {
    intent: number;
    projectPath?: string | null;
    draftConfiguration?: DraftSessionConfiguration | null;
  }) => Promise<string | null>;
};

function reconcilePendingQueue<T extends { requestId: string }>(
  current: T[],
  initialRequestIds: ReadonlySet<string>,
  restored: T[],
): T[] {
  const restoredById = new Map(
    restored.map((entry) => [entry.requestId, entry] as const),
  );
  const currentRequestIds = new Set<string>();
  const next = current.flatMap((entry) => {
    currentRequestIds.add(entry.requestId);
    if (
      initialRequestIds.has(entry.requestId) &&
      !restoredById.has(entry.requestId)
    ) {
      return [];
    }
    return [restoredById.get(entry.requestId) ?? entry];
  });
  const appendedRequestIds = new Set<string>();
  for (const entry of restored) {
    if (
      currentRequestIds.has(entry.requestId) ||
      initialRequestIds.has(entry.requestId) ||
      appendedRequestIds.has(entry.requestId)
    ) {
      continue;
    }
    next.push(entry);
    appendedRequestIds.add(entry.requestId);
  }
  return next;
}

function replacePendingQueue<T>(
  queues: Record<string, T[]>,
  sessionId: string,
  queue: T[],
): Record<string, T[]> {
  if (queue.length === 0) {
    if (!queues[sessionId]) return queues;
    const next = { ...queues };
    delete next[sessionId];
    return next;
  }
  if (queues[sessionId] === queue) return queues;
  return { ...queues, [sessionId]: queue };
}

/**
 * Whether a cold selection/prefetch read of this session may opt into
 * reduced delegate-child payloads: an actual local-engine session that is
 * not running when the read is issued. The runtime clamp re-checks both at
 * request time; this is the caller's intent.
 */
function coldReadProjectChildPayloads(
  state: Pick<AppState, "sessions" | "runningSessions">,
  id: string,
): true | undefined {
  if (state.runningSessions[id] === true) return undefined;
  if (id.startsWith("native-pi:") || id.startsWith("remote:")) return undefined;
  const summary = state.sessions.find((session) => session.id === id);
  if (summary && (isRemoteSession(summary) || summary.source === "pi-native")) return undefined;
  return true;
}

/**
 * The `projectChildFacts` twin of `coldReadProjectChildPayloads`: the same
 * bounded latest idle local main eligibility. Both opt-ins ride the same
 * cold reads; the host honours facts when it supports them and answers the
 * legacy span otherwise, so old hosts keep the reduced-payload behaviour.
 */
function coldReadProjectChildFacts(
  state: Pick<AppState, "sessions" | "runningSessions">,
  id: string,
): true | undefined {
  return coldReadProjectChildPayloads(state, id);
}

/**
 * The `delegationRuns` twin: it never rides alone. The caller sends it only
 * alongside a `projectChildFacts` cold read (same idle local eligibility),
 * and the runtime clamp re-checks at request time that the facts opt-in is
 * actually being sent on a bounded latest main read before forwarding it.
 * An older host ignores the field and answers the legacy span unchanged.
 */
function coldReadDelegationRuns(
  state: Pick<AppState, "sessions" | "runningSessions">,
  id: string,
): true | undefined {
  return coldReadProjectChildFacts(state, id);
}

export function createSessionSlice({
  get,
  set,
  runtime,
  decorateSessions,
  withoutRecordKey,
  rememberSessionCompactions,
  commitForkedSession,
  persistSessionAndSelect,
 }: SessionSliceDependencies): Pick<
   AppState,
   | "refreshSessions"
   | "restorePendingInteractive"
   | "restorePendingPlan"
  | "refreshInteractiveCards"
  | "prefetchSession"
  | "selectSession"
   | "newSession"
   | "forkSession"
   | "forkAssistantMessage"
   | "rememberAgent"
   | "resetAgentDefaults"
   | "configureActiveSession"
   | "abortSession"
 > {
  const pendingInteractiveRestoreGenerations = new Map<string, number>();
  const runningStatusRestoreGenerations = new Map<string, number>();
  /**
   * How long selection waits for the status answer before issuing its
   * detail read anyway. Local sidecar reads land in milliseconds; the
   * budget only bounds a wedged or slow (remote) read so opening a
   * conversation never stalls on it. A reply arriving after the budget is
   * still applied when it remains valid — by then the detail read has
   * taken the safe full shape (see the selection detail gate), so only the
   * run state itself is restored late.
   */
  const RUNNING_STATUS_RESTORE_BUDGET_MS = 250;

  /**
   * Restore one selected session's run state from the read-only
   * `agent.getStatus` answer. A fresh renderer starts with an empty
   * `runningSessions`, so a turn the runtime never stopped reads as ended
   * (and its running children reconstruct as aborted) until the next live
   * event. The read creates nothing: locally it reads the existing runtime
   * or answers idle, and for a remote session the backend router serves it
   * from the remote host's own session status. Selection awaits the answer
   * (bounded, above) before issuing the opening detail read so the
   * cold-read clamp sees the true run state; only the unknown case pays
   * the roundtrip — a run state this renderer already learned from the
   * live stream is authoritative and costs nothing. Hover prefetch never
   * spends this read; it keeps the cheap projected read and selection
   * upgrades from there.
   *
   * Live truth always wins over the reply: a terminal/start event that
   * moved `runningSessions[id]` in flight makes the reply stale (applies
   * nothing), and a newer live status event supplies the run flag itself —
   * a live idle status defeats a stale running reply and vice versa — while
   * its activity object is never overwritten. A session deleted in flight
   * is not resurrected, an older overlapping restore never overwrites a
   * newer one, and a failed read leaves selection exactly as it was while
   * reporting the failure (session, code, message — never error details).
   */
  async function restoreRunningStatus(id: string): Promise<void> {
    const before = get();
    if (before.runningSessions[id] !== undefined) return;
    const existedAtDispatch = before.sessions.some((session) => session.id === id);
    const generation = (runningStatusRestoreGenerations.get(id) ?? 0) + 1;
    runningStatusRestoreGenerations.set(id, generation);
    const runningAtDispatch = before.runningSessions[id];
    const statusAtDispatch = before.agentStatuses[id];
    let applied = false;
    const applyReply = (
      status: Awaited<ReturnType<typeof api.getStatus>>["status"],
    ): void => {
      if (applied) return;
      applied = true;
      if (!status || typeof status.isRunning !== "boolean") return;
      if (status.sessionId && status.sessionId !== id) return;
      if (runningStatusRestoreGenerations.get(id) !== generation) return;
      const current = get();
      if (
        existedAtDispatch &&
        !current.sessions.some((session) => session.id === id)
      ) {
        return;
      }
      if (current.runningSessions[id] !== runningAtDispatch) return;
      const liveStatus = current.agentStatuses[id];
      const liveStatusChanged = liveStatus !== statusAtDispatch;
      const effectiveRunning =
        liveStatusChanged &&
        liveStatus &&
        typeof liveStatus.isRunning === "boolean"
          ? liveStatus.isRunning
          : status.isRunning;
      if (effectiveRunning) runtime.liveSessionTranscripts.add(id);
      set((state) => ({
        runningSessions: { ...state.runningSessions, [id]: effectiveRunning },
        ...(liveStatusChanged
          ? {}
          : {
              // An idle parent may still carry live authority: a present
              // executing set (even the authoritative empty array) must
              // survive, or a resumed leaf and a known-empty runtime both
              // collapse back to unknown. Only an authority-less idle
              // answer deletes the status record.
              agentStatuses:
                status.isRunning || status.executingDelegationIds !== undefined
                  ? { ...state.agentStatuses, [id]: status }
                  : withoutRecordKey(state.agentStatuses, id),
            }),
        ...(state.activeSessionId === id ? { isRunning: effectiveRunning } : {}),
      }));
    };
    const reportFailure = (error: unknown): void => {
      const code = (error as { code?: unknown } | null)?.code;
      console.error("[session-open] running status restore failed; selection kept", {
        sessionId: id,
        code: typeof code === "string" ? code : undefined,
        message: error instanceof Error ? error.message : String(error),
      });
    };
    let reply: Promise<void>;
    try {
      reply = api.getStatus(id).then(({ status }) => applyReply(status), reportFailure);
    } catch (error) {
      reportFailure(error);
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const budget = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, RUNNING_STATUS_RESTORE_BUDGET_MS);
      });
      await Promise.race([reply, budget]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * One session-list reconciliation for the whole store.
   *
   * A snapshot is publishable only while no local mutation changed inventory:
   * the revision is captured before the read and compared after it. A delete or
   * a fork bumps the revision at its own commit boundary, so a list read that
   * was already in flight can never resurrect the deleted row (or drop the new
   * child) while local state is the authoritative projection. The mutation that
   * bumped it is the one that requests the following read, which the coordinator
   * runs as its trailing batch.
   */
  const refreshSessionList = createRefreshCoordinator(async () => {
    const revision = runtime.sessionListRevision();
    const result = await api.listSessions();
    if (revision !== runtime.sessionListRevision()) return result;
    set((state) => {
      const next = result.sessions.map(safeSessionSummary);
      const active = state.sessions.find((session) => session.id === state.activeSessionId);
      // A disconnected host may temporarily disappear from inventory; keep the
      // active identity fail-closed until an authoritative detail/list replaces it.
      if (active && isRemoteSession(active) && !next.some((session) => session.id === active.id)) next.push(safeSessionSummary(active));
      return { sessions: decorateSessions(next, state.sessionMeta, state.sessions) };
    });
    return result;
  });

  /**
   * Forks already running, keyed by source session and anchor. A second click on
   * the same branch control -- the row menu and the reply menu stay clickable
   * until the answer arrives -- joins the work in flight instead of publishing a
   * second child. The entry clears on settlement, so a failed fork can be
   * retried.
   */
  const forkedSessionRuns = new Map<string, Promise<void>>();

  function forkOnce(key: string, run: () => Promise<void>): Promise<void> {
    const running = forkedSessionRuns.get(key);
    if (running) return running;
    const work = run().finally(() => {
      if (forkedSessionRuns.get(key) === work) forkedSessionRuns.delete(key);
    });
    forkedSessionRuns.set(key, work);
    return work;
  }

  async function runSessionFork(id: string): Promise<void> {
    const intent = runtime.beginNavigationIntent();
    const state = get();
    if (state.runningSessions[id]) return;
    const source = state.sessions.find((session) => session.id === id);
    if (!source) throw new Error(i18n.t("errors.sessionNotFound"));
    if (!sessionAllows(source, "canEditMessages")) return;

    if (source.projectPath) {
      if (
        !sessionMatchesProject(
          { projectPath: state.activeProjectPath },
          source.projectPath,
        )
      ) {
        const workspace = await get().activateProject(source.projectPath, {
          navigationIntent: intent,
        });
        if (!runtime.navigationIntentIsCurrent(intent)) return;
        if (!workspace) throw new Error(i18n.t("errors.workspaceActivationFailed"));
      }
    } else if (state.workspace) {
      await get().clearProject({ navigationIntent: intent });
      if (!runtime.navigationIntentIsCurrent(intent)) return;
    }

    const sourceTitle = source.title.trim() || i18n.t("chat.untitledTask");
    const result = await api.forkSession(
      id,
      i18n.t("nav.branchTitle", { title: sourceTitle }),
    );
    commitForkedSession(result.session, {
      activate: runtime.navigationIntentIsCurrent(intent),
      bounds: result.bounds,
    });
  }

  async function runMessageFork(
    messageId: string,
    sourceSessionId: string | undefined,
  ): Promise<void> {
    const intent = runtime.beginNavigationIntent();
    // Fork needs only the anchor id: the host reads the canonical prefix.
    // Hydrating the source here would overwrite its concurrently streaming tail.
    const state = get();
    const sessionId = sourceSessionId || state.activeSessionId;
    if (!sessionId || state.selectingSessionId) return;
    // The click acts on what the transcript actually renders. A retained pane
    // keeps painting after another session takes over (and its menu outlives
    // that activation), and a reading view can hold a historical reply the live
    // rows no longer carry: resolve the anchor through the session's own
    // rendered transcript, never by silently looking up an unrelated active
    // transcript.
    const live = sessionId === state.activeSessionId
      ? state.messages
      : (state.retainedTranscripts[sessionId] ?? []);
    const transcript = transcriptViewMessages(live, state.transcriptViews[sessionId]);
    const message = transcript.find((candidate) => candidate.id === messageId);
    const source = state.sessions.find((session) => session.id === sessionId);
    if (!message || message.role !== "assistant" || !source) {
      if (sourceSessionId !== undefined) {
        get().showToast(i18n.t("chat.sessionTranscriptEmpty"), { variant: "error" });
      }
      return;
    }
    if (!sessionAllows(source, "canEditMessages")) return;

    try {
      const sourceTitle = source.title.trim() || i18n.t("chat.untitledTask");
      const result = await api.forkSession(
        sessionId,
        i18n.t("nav.branchTitle", { title: sourceTitle }),
        messageId,
      );
      commitForkedSession(result.session, {
        activate: runtime.navigationIntentIsCurrent(intent),
        clearError: true,
        bounds: result.bounds,
      });
    } catch (error) {
      set({
        error: error instanceof Error ? error.message : String(error),
        errorCode: (error as { code?: string })?.code ?? null,
      });
    }
  }

  return {
    refreshSessions: async (options) => {
      const previousSessions = get().sessions;
      const sessions = await refreshSessionList();
      if (options?.revealImportedProjects) {
        get().restoreProjects(
          projectPathsForNewSessions(previousSessions, sessions.sessions),
        );
      }
    },

    restorePendingPlan: async (sessionId) => {
      // Plan/Goal checkpoints were removed: there is no pending proposal to
      // restore, so every session reads as settled. The entry point stays so
      // existing callers keep compiling while they migrate off it.
      return sessionId ? "terminal" : "unavailable";
    },

    /**
     * Reconcile a session's decision cards with the Host-owned read.
     *
     * `pendingAsks` / `pendingPermissions` live in renderer memory only, so a
     * renderer reload forgets both. A successful read is authoritative for
     * requests that existed when the read started: answered or completed cards
     * are removed, while requests delivered during the read are preserved.
     * Failed reads remain non-destructive, and an older overlapping read cannot
     * overwrite a newer result.
     *
     * Only this desktop's own sessions have that read. `native-pi:` sessions
     * are read-mostly imports and remote sessions are driven over RACP-WS, so
     * both keep their own transports.
     */
    restorePendingInteractive: async (sessionId) => {
      if (!sessionId || sessionId.startsWith("native-pi:")) return;
      const session = get().sessions.find(
        (candidate) => candidate.id === sessionId,
      );
      if (!session) return;
      if (session.source === "pi-native" || session.source === "remote") return;

      const generation =
        (pendingInteractiveRestoreGenerations.get(sessionId) ?? 0) + 1;
      pendingInteractiveRestoreGenerations.set(sessionId, generation);
      const beforeRead = get();
      const initialAskIds = new Set(
        (beforeRead.pendingAsks[sessionId] ?? []).map((ask) => ask.requestId),
      );
      const initialPermissionIds = new Set(
        (beforeRead.pendingPermissions[sessionId] ?? []).map(
          (permission) => permission.requestId,
        ),
      );

      let pending: PendingInteractiveRequests;
      try {
        pending = await api.pendingInteractive(sessionId);
      } catch {
        // Silent and non-destructive: an unavailable Main leaves the queues
        // exactly as the live stream left them.
        return;
      }
      if (
        pendingInteractiveRestoreGenerations.get(sessionId) !== generation
      ) {
        return;
      }

      set((state) => {
        if (!state.sessions.some((candidate) => candidate.id === sessionId)) {
          return {};
        }
        const pendingAsks = reconcilePendingQueue(
          state.pendingAsks[sessionId] ?? [],
          initialAskIds,
          pending.asks,
        );
        const pendingPermissions = reconcilePendingQueue(
          state.pendingPermissions[sessionId] ?? [],
          initialPermissionIds,
          pending.permissions,
        );
        const nextPendingAsks = replacePendingQueue(
          state.pendingAsks,
          sessionId,
          pendingAsks,
        );
        const nextPendingPermissions = replacePendingQueue(
          state.pendingPermissions,
          sessionId,
          pendingPermissions,
        );
        if (
          nextPendingAsks === state.pendingAsks &&
          nextPendingPermissions === state.pendingPermissions
        ) {
          return {};
        }
        return {
          pendingAsks: nextPendingAsks,
          pendingPermissions: nextPendingPermissions,
        };
      });
    },

    refreshInteractiveCards: async () => {
      const sessionIds = get().sessions.map((session) => session.id);
      await Promise.allSettled(
        sessionIds.map(async (sessionId) => {
          // A sidecar restart or reload is when a forgotten card has to come
          // back.
          await get().restorePendingInteractive(sessionId);
        }),
      );
    },

    prefetchSession: async (id) => {
      if (!id || runtime.sessionTranscriptCache.has(id)) return;
      await runtime.loadSessionDetail(id, {
        messageLimit: 100,
        contentLimit: 64 * 1024,
        // Hover prefetch asks for the same page selection will: the main
        // conversation's own rows. A backend without scoped history ignores
        // the field and answers the legacy transcript unchanged.
        historyScope: MAIN_HISTORY_SCOPE,
        ...(coldReadProjectChildPayloads(get(), id) ? { projectChildPayloads: true as const } : {}),
        ...(coldReadProjectChildFacts(get(), id) ? { projectChildFacts: true as const } : {}),
        ...(coldReadDelegationRuns(get(), id) ? { delegationRuns: true as const } : {}),
      });
    },

    selectSession: async (id, opts) => {
      const intent = opts?.navigationIntent ?? runtime.beginNavigationIntent();
      const selection = runtime.beginSessionSelection(id, intent);
      const stateAtStart = get();
      let runningAtSelection = stateAtStart.runningSessions[id] === true;
      if (runningAtSelection) runtime.liveSessionTranscripts.add(id);
      if (stateAtStart.activeSessionId) {
        runtime.cacheSessionTranscript(
          stateAtStart.activeSessionId,
          stateAtStart.messages,
          stateAtStart.sessionHistory[stateAtStart.activeSessionId],
        );
      }
      set({ selectingSessionId: id, page: "chat" });
      const outcomeAcknowledgement = get().acknowledgeSessionOutcome(id);

      const commitSelection = (
        messages: UiMessage[],
        revalidating: boolean,
        historyWindow: SessionHistoryWindow =
          runtime.sessionHistoryCache.get(id) ??
          // The runtime window is an evictable mirror; the store window
          // below it is the retained pane's own paired cursor. When a
          // byte-evicted cache entry lost the mirror, the pane's cursor
          // still outranks inventing a complete window for a partial page.
          get().sessionHistory[id] ?? {
            messageStart: 0,
            hasMoreBefore: false,
          },
        // The label is passed explicitly by each call site, never inferred
        // from commit history: the first commit under a label wins, so the
        // post-alignment repeat cannot overwrite the first cached offset.
        commitLabel?: string,
      ): void => {
        if (commitLabel) {
          commitOffsets[commitLabel] ??= Math.round(performance.now() - openStartedAt);
        }
        const record = opts?.record !== false;
        if (record && opts?.rememberSelection !== false) saveLastSelectedSession(id);
        const commit = (state: AppState) => ({
          ...(state.activeSessionId === id ? {} : switchWorkPanelSession(state, id)),
          ...retainSessionPane(state, id, messages),
          activeSessionId: id,
          selectingSessionId: revalidating ? id : undefined,
          messages,
          sessionHistory: { ...state.sessionHistory, [id]: historyWindow },
          page: "chat" as const,
          isRunning: state.runningSessions[id] ?? false,
        });
        if (!record) {
          set(commit);
          return;
        }
        set((state) => {
          const stack = state.navStack.slice(0, state.navIndex + 1);
          const last = stack[stack.length - 1];
          const same = last?.page === "chat" && last?.sessionId === id;
          const nextStack = same ? stack : [...stack, { page: "chat" as const, sessionId: id }].slice(-50);
          return {
            ...commit(state),
            navStack: nextStack,
            navIndex: nextStack.length - 1,
          };
        });
      };

      // Opening-path timing: one structured line per selection, in the
      // console style this store already uses, so a slow open can be split
      // into alignment-queue wait vs detail-read vs snapshot landing.
      const openStartedAt = performance.now();
      let alignBranch: string | undefined;
      let alignQueuedMs: number | undefined;
      let detailSettledMs: number | undefined;
      let timingEmitted = false;
      let settled = false;
      const commitOffsets: Record<string, number> = {};
      const emitOpenTiming = () => {
        if (timingEmitted) return;
        timingEmitted = true;
        console.debug("[session-open timing]", {
          sessionId: id,
          totalMs: Math.round(performance.now() - openStartedAt),
          alignBranch,
          alignQueuedMs,
          detailMs: detailSettledMs,
          commits: { ...commitOffsets },
          intentCurrentAtEmit: runtime.navigationIntentIsCurrent(intent),
        });
      };
      const alignWorkspace = async (session?: SessionSummary | null) => {
        if (isRemoteSession(session)) {
          alignBranch = "remote";
          return runtime.navigationIntentIsCurrent(intent);
        }
        // Alignment only re-syncs the stored workspace/host context to the
        // session being opened. Project focus is derived from the open
        // session itself, so an alignment failure (host unavailable, null
        // workspace) must never roll back the preview already committed or
        // break the selection: it settles as a no-op and opening proceeds.
        try {
          const projectPath = session?.projectPath;
          if (projectPath) {
            if (
              !sessionMatchesProject(
                { projectPath: get().activeProjectPath },
                projectPath,
              )
            ) {
              alignBranch = "mismatch";
              // Opening a conversation aligns the project without moving it in
              // the sidebar: activation always keeps the retained-tab order.
              const workspace = await get().activateProject(projectPath, {
                navigationIntent: intent,
              });
              if (!workspace) alignBranch = "mismatch-failed";
            } else {
              alignBranch = "match";
            }
          } else if (get().workspace) {
            alignBranch = "none";
            await get().clearProject({ navigationIntent: intent });
          }
        } catch (error) {
          alignBranch = session?.projectPath ? "mismatch-failed" : "none-failed";
          // Alignment is host-sync only (focus derives from the session), so
          // the failure is logged for diagnosis and never rolls back the
          // selection already committed above.
          console.error(
            "[session-open] workspace alignment failed; selection kept",
            { sessionId: session?.id, projectPath: session?.projectPath, branch: alignBranch },
            error,
          );
        }
        return runtime.navigationIntentIsCurrent(intent);
      };

      try {
        if (!runtime.navigationIntentIsCurrent(intent)) return;
        const summary = get().sessions.find((session) => session.id === id);
        // Fresh-renderer run restore, awaited before the detail read is
        // issued: when the run state is still unknown the cold-read clamp
        // below would otherwise opt a still-running session into reduced
        // child rows. Known state resolves without a roundtrip.
        await restoreRunningStatus(id);
        if (!runtime.navigationIntentIsCurrent(intent)) return;
        runningAtSelection = get().runningSessions[id] === true;
        if (runningAtSelection) runtime.liveSessionTranscripts.add(id);
        // Rechecked at each preview/recovery commit below: run state can
        // become known after this snapshot (late status reply, live event
        // during a detail read), and a projected cache must never be
        // committed under a session running at commit time.
        const projectedPreviewBlocked = (messages: UiMessage[]): boolean =>
          (runningAtSelection || get().runningSessions[id] === true) &&
          messages.some(isProjectedChildMessage) || messages.some(isChildRunFactsMessage);
        // Opening a conversation reads its own main scope: the session's
        // top-level records only, so a long delegation chain cannot consume
        // the page budget the reader is browsing. The reduced-child opt-in
        // additionally requires a *known* idle run state: still-unknown
        // (status budget spent or read failed) takes the safe full read, and
        // a late status reply then restores only the run flag over
        // already-full rows. Hover prefetch keeps the cheaper unknown-state
        // convention; selection upgrades it here.
        const knownIdleForColdRead = get().runningSessions[id] === false;
        const detailPromise = runtime.loadSessionDetail(id, {
          messageLimit: 100,
          contentLimit: 64 * 1024,
          historyScope: MAIN_HISTORY_SCOPE,
          ...(knownIdleForColdRead && coldReadProjectChildPayloads(get(), id) ? { projectChildPayloads: true as const } : {}),
          ...(knownIdleForColdRead && coldReadProjectChildFacts(get(), id) ? { projectChildFacts: true as const } : {}),
          ...(knownIdleForColdRead && coldReadDelegationRuns(get(), id) ? { delegationRuns: true as const } : {}),
        });
        let detail: Awaited<typeof detailPromise> | undefined;
        const retainedMessages =
          runtime.sessionTranscriptCache.get(id) ?? get().retainedTranscripts[id];
        if (
          retainedMessages &&
          get().activeSessionId !== id &&
          summary &&
          // A hover-prefetch projected cache must not preview under a
          // restored running session; the full detail commit follows.
          !projectedPreviewBlocked(retainedMessages)
        ) {
          // Race (known, accepted): this retained preview commits before
          // detailPromise resolves, so a prompt arriving in that short
          // window is not yet gated by the sessionGet seed. A dense
          // retained window is covered by the insert guard; the window
          // closes when the detail read lands and seeds.
          commitSelection(retainedMessages, true, undefined, "retained");
        } else if (
          summary &&
          get().activeSessionId !== id &&
          sessionIsReusableEmpty(summary, {
            running: runningAtSelection,
            liveMessageCount: retainedMessages?.length ?? 0,
            submitted: runtime.submittedComposerDrafts.has(id),
          })
        ) {
          runtime.cacheSessionTranscript(id, [], EMPTY_SESSION_WINDOW);
          commitSelection([], true, EMPTY_SESSION_WINDOW, "retained");
        }
        // Invariant: cached content for this same session may land as soon
        // as the detail read fills the cache, without waiting for the
        // serialized workspace alignment queue. Alignment only decides
        // project ownership; it must finish before the final commit below,
        // but it never gates content the cache already holds for the exact
        // session this intent selected. The commit below is guarded by the
        // same navigation intent, so a superseded selection stays silent.
        const commitCachedSelection = (commitLabel: string) => {
          if (settled) return;
          const cachedMessages = runtime.sessionTranscriptCache.get(id);
          if (!cachedMessages || !runtime.navigationIntentIsCurrent(intent)) return;
          // A hover-prefetch projected cache is not a preview for a running
          // session either; the full detail commit replaces it.
          if (projectedPreviewBlocked(cachedMessages)) return;
          runtime.cacheSessionTranscript(
            id,
            cachedMessages,
            runtime.sessionHistoryCache.get(id),
          );
          commitSelection(
            cachedMessages,
            true,
            runtime.sessionHistoryCache.get(id),
            commitLabel,
          );
        };
        void detailPromise.then(
          () => {
            if (settled) return;
            detailSettledMs = Math.round(performance.now() - openStartedAt);
            commitCachedSelection("cached");
          },
          () => {
            if (settled) return;
            detailSettledMs = Math.round(performance.now() - openStartedAt);
          },
        );
        // The alignment window starts at the queue call itself: in the
        // no-summary branch the detail wait happens before it, so
        // alignQueuedMs never mixes in detail-read time.
        let alignStartedAt = performance.now();
        if (summary) {
          if (
            !(await runtime.queueWorkspaceAlignment(() =>
              alignWorkspace(summary),
            ))
          ) {
            return;
          }
        } else {
          detail = await detailPromise;
          if (!runtime.navigationIntentIsCurrent(intent)) return;
          alignStartedAt = performance.now();
          if (
            !(await runtime.queueWorkspaceAlignment(() =>
              alignWorkspace(detail?.session),
            ))
          ) {
            return;
          }
        }
        alignQueuedMs = Math.round(performance.now() - alignStartedAt);

        commitCachedSelection("cachedAgain");

        detail ??= await detailPromise;
        if (!runtime.navigationIntentIsCurrent(intent)) return;
        if (detail.session && sessionReadLooksEmpty(detail.session)) {
          // A window read that comes back empty for a session the sidebar
          // counts as having history is not an empty conversation (#795). Ask
          // once more, and if the transcript still reads empty keep whatever
          // the user already has and say so, instead of committing nothing and
          // leaving a blank pane behind.
          // Rechecked at reread time, like the opening read: run state may
          // have stayed unknown (budget spent / read failed, late reply not
          // yet landed) or become running during the first detail read, and
          // either way the reread must not opt into projected rows. Only a
          // session known idle now keeps the cold-read optimization.
          const knownIdleForReread = get().runningSessions[id] === false;
          const reread = await runtime.loadSessionDetail(id, {
            messageLimit: 100,
            contentLimit: 64 * 1024,
            historyScope: MAIN_HISTORY_SCOPE,
            ...(knownIdleForReread && coldReadProjectChildPayloads(get(), id) ? { projectChildPayloads: true as const } : {}),
            ...(knownIdleForReread && coldReadProjectChildFacts(get(), id) ? { projectChildFacts: true as const } : {}),
            ...(knownIdleForReread && coldReadDelegationRuns(get(), id) ? { delegationRuns: true as const } : {}),
          });
          if (!runtime.navigationIntentIsCurrent(intent)) return;
          if (reread.session && sessionReadLooksEmpty(reread.session)) {
            const retained =
              runtime.sessionTranscriptCache.get(id) ??
              get().retainedTranscripts[id];
            // Same running/projected guard as the preview commits: a
            // projected cache is never the recovered commit under a running
            // session (blocked here falls through to the unreadable toast).
            if (retained && retained.length > 0 && !projectedPreviewBlocked(retained)) {
              // Distinct label from the post-alignment "cachedAgain" repeat:
              // this is the empty-window recovery commit, and the timing
              // line must be able to tell the two apart.
              commitSelection(retained, true, undefined, "recovered");
            } else {
              get().showToast(i18n.t("chat.sessionTranscriptEmpty"), {
                variant: "error",
              });
            }
            return;
          }
          detail = reread;
        }
        // The window carries the scope its page was read with, so paging
        // never mixes a scoped main page with the legacy physical transcript.
        const historyWindow: SessionHistoryWindow = detail.session
          ? {
              messageStart: detail.session.messageStart ?? 0,
              hasMoreBefore: detail.session.hasMoreBefore === true,
              contentLimited: true,
              ...((detail.session.messages ?? []).some(isProjectedChildMessage)
                ? { childPayloadProjected: true }
                : {}),
              ...(detail.session.mainDisplayProjection === "childRunFacts"
                ? { childRunFactsProjected: true }
                : {}),
              ...(detail.session.historyScope
                ? { scope: detail.session.historyScope }
                : {}),
            }
          : { messageStart: 0, hasMoreBefore: false };
        const currentState = get();
        const retainedLive =
          (runningAtSelection ||
            currentState.runningSessions[id] === true ||
            runtime.liveSessionTranscripts.has(id))
            ? currentState.activeSessionId === id
              ? currentState.messages
              : runtime.sessionTranscriptCache.get(id) ??
                currentState.retainedTranscripts[id]
            : undefined;
        // The retained live array is committed whole: child rows are folded
        // under their Task card by the projection, never shown as rows.
        const liveMessages = retainedLive;
        const selectedMessages = detail.session
          ? liveMessages
            ? mergeLiveSessionMessages(detail.session.messages ?? [], liveMessages)
            : detail.session.messages ?? []
          : liveMessages ?? [];
        let committedMessages = selectedMessages;
        let committedWindow = historyWindow;
        if (detail.session) {
          if (isRemoteSession(detail.session)) {
          const { messages: _messages, ...summary } = detail.session;
          set((state) => ({ sessions: decorateSessions([
            safeSessionSummary(summary), ...state.sessions.filter((session) => session.id !== id),
          ], state.sessionMeta, state.sessions) }));
          }
          // The cache boundary preserves full rows over reduced copies; the
          // selection commits that normalized array (and its corrected
          // window marker), never the pre-preservation read, so reopening
          // an idle session cannot downgrade its renderer/retained rows.
          committedMessages = runtime.cacheSessionTranscript(id, selectedMessages, historyWindow);
          committedWindow = runtime.sessionHistoryCache.get(id) ?? historyWindow;
        }
        commitSelection(committedMessages, false, committedWindow, "final");
        if (
          currentState.runningSessions[id] !== true &&
          durableCoversLiveSessionMessages(detail.session?.messages ?? [], liveMessages)
        ) {
          runtime.liveSessionTranscripts.delete(id);
          // The durable page now covers the live rows, so the entry's
          // byte-budget pin is repaid at this same settlement — even
          // though no transcript identity changes after this point.
          runtime.trimSessionTranscriptCache();
        }
        rememberSessionCompactions(id, detail.session);
        // Opening a session is where its unanswered cards become visible again
        // after a renderer reload; the live stream only re-delivers new ones.
        void get().restorePendingInteractive(id);
        const selected = get().sessions.find((session) => session.id === id);
        if (
          selected &&
          sessionAllows(selected, "canConfigureModel") &&
          sessionNeedsModelPin(selected)
        ) {
          const pin = pinnedSessionModelBinding({
            session: selected,
            messages: committedMessages,
            settings: get().settings,
            providers: get().providers,
            recentModels: get().recentModels,
          });
          if (pin.providerId && pin.modelId) {
            set((state) => ({
              sessions: state.sessions.map((session) =>
                session.id === id
                  ? applyOptimisticSessionConfiguration(session, pin)
                  : session,
              ),
            }));
            if (get().activeSessionId === id) {
              void get().configureActiveSession({
                agentId: selected.agentId,
                providerId: pin.providerId,
                modelId: pin.modelId,
                thinkingLevel: selected.thinkingLevel,
              });
            } else {
              void api.configureSession(id, {
                agentId: selected.agentId,
                providerId: pin.providerId,
                modelId: pin.modelId,
              });
            }
          }
        }
      } finally {
        settled = true;
        emitOpenTiming();
        await outcomeAcknowledgement;
        if (runtime.isCurrentSessionSelection(selection)) {
          runtime.clearSessionSelection(selection);
          set((state) =>
            state.selectingSessionId === id
              ? { selectingSessionId: undefined }
              : {},
          );
        }
      }
    },

    newSession: async (options) => {
      // The no-arg default follows the session on screen (focused pane,
      // then active), exactly like the sidebar current project: an open
      // session's project is the creation target even while the stored
      // workspace still names another project, and a temporary/remote
      // session on screen names no local project. Only with no session
      // open does the stored workspace remain the creation fallback.
      const focusedSessionId = resolveFocusedSessionId(get());
      const activeSession =
        get().sessions.find((session) => session.id === focusedSessionId) ??
        get().sessions.find((session) => session.id === get().activeSessionId);
      const remoteProject = options?.remoteProject ?? (
        options && "projectPath" in options ? undefined
          : remoteProjectForSession(activeSession)
      );
      if (remoteProject) return openRemoteProjectSession({ get, set, runtime }, remoteProject);
      const remoteProbe = activeSession ?? (
        (focusedSessionId ?? get().activeSessionId)?.startsWith("remote:")
          ? { id: (focusedSessionId ?? get().activeSessionId)! }
          : undefined
      );
      if (!(options && "projectPath" in options) && isRemoteSession(remoteProbe)) throw new Error(i18n.t("remote:REMOTE_PROJECT_REQUIRED"));
      const requestedProjectPath =
        options && "projectPath" in options
          ? options.projectPath ?? null
          : resolveCurrentProjectPath(get());
      const isolated = options?.isolated === true;
      const scopeKey = `${runtime.newSessionScopeKey(requestedProjectPath)}${isolated ? "\u0000isolated" : ""}`;
      const pending = runtime.pendingNewSessionRequests.get(scopeKey);
      if (pending) {
        await pending;
        return;
      }

      const intent = runtime.beginNavigationIntent();
      const request = (async () => {
        if (
          requestedProjectPath &&
          !sessionMatchesProject(
            { projectPath: get().activeProjectPath },
            requestedProjectPath,
          )
        ) {
          const workspace = await get().activateProject(requestedProjectPath, {
            navigationIntent: intent,
          });
          if (!runtime.navigationIntentIsCurrent(intent)) return;
          if (!workspace) throw new Error(i18n.t("errors.workspaceActivationFailed"));
        }
        if (requestedProjectPath === null && get().workspace) {
          await get().clearProject({ navigationIntent: intent });
          if (!runtime.navigationIntentIsCurrent(intent)) return;
        }

        const latest = runtime.latestSessionInScope(
          get().sessions,
          requestedProjectPath,
          get().sessionMeta,
        );
        if (
          latest &&
          latest.agentId === preferredAgentId(get(), requestedProjectPath) &&
          sessionIsReusableEmpty(latest, {
            isolated,
            running: get().runningSessions[latest.id] === true,
            liveMessageCount: runtime.liveMessageCountForSession(latest.id, get()),
            submitted: runtime.submittedComposerDrafts.has(latest.id),
          })
        ) {
          if (get().activeSessionId === latest.id && get().page === "chat") return;
          await get().selectSession(latest.id, { navigationIntent: intent });
          return;
        }

        await persistSessionAndSelect({
          intent,
          projectPath: requestedProjectPath,
          draftConfiguration: null,
          ...(isolated ? { isolated: true } : {}),
        });
      })();
      runtime.pendingNewSessionRequests.set(scopeKey, request);
      try {
        await request;
      } finally {
        if (runtime.pendingNewSessionRequests.get(scopeKey) === request) {
          runtime.pendingNewSessionRequests.delete(scopeKey);
        }
      }
    },

    forkSession: (id) =>
      id
        ? forkOnce(`${id}:`, () => runSessionFork(id))
        : Promise.resolve(),

    forkAssistantMessage: (messageId, sourceSessionId) =>
      forkOnce(`${sourceSessionId ?? ""}:${messageId}`, () =>
        runMessageFork(messageId, sourceSessionId),
      ),

    rememberAgent: (agent, projectPath) => {
      set((state) => rememberAgentPreference(state, agent, projectPath));
      saveSidebarPreferences(preferencesFromState(get()));
    },

    resetAgentDefaults: () => {
      set((state) => resetRememberedAgentDefaults(state));
      saveSidebarPreferences(preferencesFromState(get()));
    },

    configureActiveSession: async (config) => {
      const sessionId = get().activeSessionId;
      if (!sessionId) {
        set((state) => ({
          draftConfiguration: {
            agentId: config.agentId ?? get().settings?.defaultAgentId ?? BUILTIN_DEFAULT_AGENT_ID,
            mode: config.mode,
            thinkingLevel: config.thinkingLevel,
            providerId:
              config.providerId ?? state.draftConfiguration?.providerId,
            modelId: config.modelId ?? state.draftConfiguration?.modelId,
            modelSelectionSource:
              config.modelSelectionSource ??
              state.draftConfiguration?.modelSelectionSource,
            permissionMode:
              config.permissionMode ?? state.draftConfiguration?.permissionMode,
          },
        }));
        return;
      }
      if (!sessionAllows(get().sessions.find((session) => session.id === sessionId), "canConfigureModel")) return;
      if (
        get().runningSessions[sessionId] ||
        runtime.sessionConfigurationFlushes.has(sessionId)
      ) {
        runtime.pendingSessionConfigurations.set(
          sessionId,
          runtime.mergeSessionConfiguration(
            runtime.pendingSessionConfigurations.get(sessionId),
            config,
          ),
        );
        set((state) => ({
          sessions: state.sessions.map((session) =>
            session.id === sessionId
              ? applyOptimisticSessionConfiguration(session, config)
              : session,
          ),
        }));
        return;
      }
      const payload = runtime.mergeSessionConfiguration(
        runtime.pendingSessionConfigurations.get(sessionId),
        config,
      );
      runtime.pendingSessionConfigurations.delete(sessionId);
      const result = await api.configureSession(sessionId, payload);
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
    },

    /** Abort one session's running turn, whether or not it is the visible one. */
    abortSession: async (sessionId) => {
      if (!sessionId) return;
      try {
        await api.abort(sessionId);
      } finally {
        set((state) => ({
          isRunning:
            state.activeSessionId === sessionId ? false : state.isRunning,
          runningSessions: { ...state.runningSessions, [sessionId]: false },
        }));
      }
    },
  };
}
