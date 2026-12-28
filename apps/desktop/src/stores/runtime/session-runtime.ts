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
import { api, type SessionDetailWithStatisticsBoundary } from "../../lib/api";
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
import {
  estimateTranscriptBytes,
  SESSION_TRANSCRIPT_CACHE_BYTE_BUDGET,
} from "../../lib/session-transcript-cache-bytes";

export { SESSION_TRANSCRIPT_CACHE_BYTE_BUDGET } from "../../lib/session-transcript-cache-bytes";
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
  /**
   * Remove one cached transcript and its paired history/live provenance,
   * settling its byte accounting. For the session-deletion purge only;
   * budget trimming never clears live provenance (see
   * `trimSessionTranscriptCache`).
   */
  deleteCachedSessionTranscript: (id: string) => void;
  /**
   * Reconsider both cache pressures now — the estimated-byte budget
   * and the count cap of twenty: evict least-recently-used cold
   * entries while either is exceeded, skipping protected entries
   * (active, selecting, running, or carrying not-yet-durable live
   * provenance). Soft only while every remaining entry is protected;
   * live provenance is never cleared merely to evict. Never touches
   * reading views, retained panes, or subagent history, which are
   * separate owners.
   */
  trimSessionTranscriptCache: () => void;
  loadSessionDetail: (
    id: string,
    options?: {
      messageBefore?: number;
      messageLimit?: number;
      contentLimit?: number;
      historyScope?: SessionHistoryScope;
      announceOrder?: boolean;
      projectChildPayloads?: true;
      projectChildFacts?: true;
      delegationRuns?: true;
      /** Never forwarded here: the sidecar cold boot uses its own host proxy. */
      runtimeProjection?: boolean;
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
   * Aggregate counts and estimated bytes of the transcript cache
   * (entries, retained rows, estimated total against the byte budget,
   * and whether `sessionId` is cached). Read-only: the cached arrays
   * themselves never leave the runtime. `rows` sums array lengths over
   * at most SESSION_TRANSCRIPT_CACHE_LIMIT entries; `estimatedBytes`
   * sums the per-entry estimates maintained at every cache write, and
   * `sessionEstimatedBytes` is the requested entry's own estimate
   * (`null` when absent or not requested).
   */
  cacheScalars: (
    sessionId?: string | null,
  ) => {
    entries: number;
    rows: number;
    includesSession: boolean | null;
    estimatedBytes: number;
    byteBudget: number;
    sessionEstimatedBytes: number | null;
    /** Estimated bytes over protected entries (the soft-budget floor). */
    protectedEstimatedBytes: number;
    /**
     * Per-entry estimates sorted descending. Anonymous size
     * fingerprints only — no ids — so diagnostics can prove a heavy
     * entry's residency without naming the session.
     */
    entryEstimatedBytesDesc: number[];
  };
};

type ToolStart = NonNullable<ReturnType<SessionRuntime["getToolStart"]>>;

type SessionDetailRead = { session: SessionDetailWithStatisticsBoundary | null };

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
  // Estimated bytes per cached entry, mirroring `sessionTranscriptCache`
  // key-for-key. Every mutation of the cache map goes through
  // `rememberCachedTranscript` / `forgetCachedTranscript` below so the
  // running total cannot drift from the entries actually held. This
  // accounting covers the cache map only: retained pane transcripts
  // (a separate presentation owner, at most three arrays) and reading
  // views keep their own references and are neither counted nor freed
  // by cache eviction.
  const sessionTranscriptCacheBytes = new Map<string, number>();
  let sessionTranscriptCacheEstimatedBytes = 0;
  // Live-provenance ownership, without changing the exposed Set contract:
  // every add/delete/clear through this collection — including a no-op
  // re-add of an already-live session — stamps that session with the next
  // value of one monotonic clock. The stamp map therefore holds at most
  // one scalar per currently-live session, and a stamp can never be
  // reused after its entry is deleted or cleared (the clock only moves
  // forward). A retract may roll back a pin only when the stamp it
  // recorded right after its own add is still the session's stamp, which
  // proves no other provenance writer touched this session in between.
  let liveProvenanceClock = 0;
  const liveRevisionBySession = new Map<string, number>();

  class LiveSessionTranscriptSet extends Set<string> {
    override add(value: string): this {
      liveProvenanceClock += 1;
      liveRevisionBySession.set(value, liveProvenanceClock);
      return super.add(value);
    }

    override delete(value: string): boolean {
      liveProvenanceClock += 1;
      liveRevisionBySession.delete(value);
      return super.delete(value);
    }

    override clear(): void {
      liveProvenanceClock += 1;
      liveRevisionBySession.clear();
      super.clear();
    }
  }

  const liveSessionTranscripts = new LiveSessionTranscriptSet();
  // Optimistic-only rollback claims, keyed by the exact row object. A
  // claim exists only when the background insert itself added the live
  // pin (the session was not live before, was not being selected, and
  // the upsert appended exactly one row). The WeakMap keeps the claim
  // bounded by the row's own lifetime: once the row is unreachable the
  // claim is collectable, and no history of past pins is retained.
  type OptimisticLiveClaim = {
    sessionId: string;
    revisionAfterAdd: number;
    cachedAfterInsert: UiMessage[];
    retainedAfterInsert: UiMessage[] | undefined;
  };
  const optimisticLiveClaims = new WeakMap<UiMessage, OptimisticLiveClaim>();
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

  /**
   * The only ways the cache map and its byte accounting change together.
   * `touch` moves the entry to the most-recently-used end (the funnel's
   * long-standing order); the optimistic writers pass `touch: false` to
   * keep the position their direct `set` always kept. Re-remembering the
   * identical array keeps its previous estimate untouched.
   */
  function rememberCachedTranscript(
    id: string,
    messages: UiMessage[],
    options: { touch: boolean },
  ): void {
    const previousBytes = sessionTranscriptCacheBytes.get(id) ?? 0;
    // Pricing reads the registered snapshot's maintained scalar — an
    // O(1) field read on the lineage, never a row-reference scan. Only
    // an array no snapshot was ever registered for pays the one-pass
    // fallback estimate (same total, by construction).
    const nextBytes =
      sessionTranscriptCache.get(id) === messages && sessionTranscriptCacheBytes.has(id)
        ? previousBytes
        : peekSessionMessageSnapshot(messages)?.estimatedTranscriptBytes ??
          estimateTranscriptBytes(messages);
    if (options.touch) sessionTranscriptCache.delete(id);
    sessionTranscriptCache.set(id, messages);
    sessionTranscriptCacheBytes.set(id, nextBytes);
    sessionTranscriptCacheEstimatedBytes += nextBytes - previousBytes;
  }

  function forgetCachedTranscript(id: string): void {
    const bytes = sessionTranscriptCacheBytes.get(id);
    if (bytes !== undefined) {
      sessionTranscriptCacheEstimatedBytes -= bytes;
      sessionTranscriptCacheBytes.delete(id);
    }
    sessionTranscriptCache.delete(id);
  }

  /**
   * An entry is protected while discarding it could lose state that no
   * durable read can simply re-serve: the session on screen, the session
   * being selected, a running/streaming session, or any session carrying
   * live provenance (not-yet-durable rows whose only full copy may be
   * this entry). Retained panes are deliberately not protection: the
   * pane presentation owns its own transcript reference and keeps
   * painting and reopening from it after a cache eviction.
   */
  function cachedTranscriptIsProtected(id: string): boolean {
    const state = get();
    return (
      id === state.activeSessionId ||
      id === state.selectingSessionId ||
      state.runningSessions?.[id] === true ||
      liveSessionTranscripts.has(id)
    );
  }

  /**
   * One trim for both pressures — the estimated-byte budget and the
   * long-standing count cap of twenty. Each round evicts the oldest
   * unprotected entry until both fit. The cap is soft ONLY in the same
   * case the budget is: every remaining entry is safety-protected
   * (active, selecting, running, or carrying live provenance), so
   * discarding any of them to hit the number could lose state no
   * durable read can re-serve. Live provenance is likewise never
   * cleared here merely to evict; it settles only through the
   * durable-cover path, after which a later trim repays the pin.
   */
  function trimSessionTranscriptCache(): void {
    while (
      sessionTranscriptCacheEstimatedBytes > SESSION_TRANSCRIPT_CACHE_BYTE_BUDGET ||
      sessionTranscriptCache.size > SESSION_TRANSCRIPT_CACHE_LIMIT
    ) {
      let victim: string | undefined;
      for (const id of sessionTranscriptCache.keys()) {
        if (!cachedTranscriptIsProtected(id)) {
          victim = id;
          break;
        }
      }
      if (victim === undefined) break;
      forgetCachedTranscript(victim);
      sessionHistoryCache.delete(victim);
    }
  }

  function deleteCachedSessionTranscript(id: string): void {
    forgetCachedTranscript(id);
    sessionHistoryCache.delete(id);
    liveSessionTranscripts.delete(id);
  }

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
    rememberCachedTranscript(id, normalized, { touch: true });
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
    // One unified trim over byte budget and count cap alike (see
    // `trimSessionTranscriptCache`): oldest unprotected first, soft
    // only while every remaining entry is safety-protected.
    trimSessionTranscriptCache();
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
      delegationRuns?: true;
      /** Never forwarded here: the sidecar cold boot uses its own host proxy. */
      runtimeProjection?: boolean;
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
      delegationRuns: _rawDelegationRuns,
      // Stripped so it can never leak into effectiveOptions via the spread:
      // the sidecar cold boot reaches the host through its own proxy.
      runtimeProjection: _rawRuntimeProjection,
      ...baseOptions
    } = options ?? {};
    const idleLocal = localEngine && stateAtRequest.runningSessions[id] !== true;
    const projectChildPayloads: true | undefined =
      idleLocal && projectChildPayloadsForRead(options ?? {}) === true ? true : undefined;
    const projectChildFacts: true | undefined =
      idleLocal && projectChildFactsForRead(options ?? {}) === true ? true : undefined;
    // `delegationRuns` rides the clamped facts opt-in: it is sent only when
    // the facts read itself is actually being sent (idle local session,
    // bounded latest main shape), never on its own. The host echo changes
    // no display state; the facts-projected window marker below still keys
    // on the response's `mainDisplayProjection` and facts rows alone.
    const delegationRuns: true | undefined =
      idleLocal && projectChildFacts === true && options?.delegationRuns === true
        ? true
        : undefined;
    const effectiveOptions = {
      ...baseOptions,
      ...(projectChildPayloads ? { projectChildPayloads: true as const } : {}),
      ...(projectChildFacts ? { projectChildFacts: true as const } : {}),
      ...(delegationRuns ? { delegationRuns: true as const } : {}),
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
            // The cache authority pairs the physical cursor with the
            // boundary token captured from this durable read; retained
            // live rows merged below never rewrite it.
            ...(detail.session.statisticsBoundaryMessageId !== undefined
              ? { statisticsBoundaryMessageId: detail.session.statisticsBoundaryMessageId }
              : {}),
            ...(detail.session.statisticsReadMode !== undefined
              ? { statisticsReadMode: detail.session.statisticsReadMode }
              : {}),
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
    const id = state.activeSessionId;
    if (id && (state.messages !== previous.messages || state.activeSessionId !== previous.activeSessionId)) {
      if (state.runningSessions[id] || previous.runningSessions[id]) liveSessionTranscripts.add(id);
      cacheSessionTranscript(id, state.messages, state.sessionHistory[id]);
      if (state.retainedTranscripts[id] !== state.messages) {
        set((current) => current.activeSessionId === id
          ? recordPaneTranscript(current, id, current.messages) : {});
      }
    }
    // Protection changes without any messages-identity change: a run
    // settles, a selection completes, or the durable-cover path clears
    // live provenance elsewhere. Reconsider the byte budget on every
    // publication so a settled pin is repaid promptly; the trim reads
    // only cached per-entry totals and set lookups, never payloads.
    trimSessionTranscriptCache();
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
      optimisticLiveClaims.delete(message);
      set((current) => ({
        messages: upsertLiveSessionMessage(current.messages, message),
      }));
      return;
    }
    const cached = sessionTranscriptCache.get(sessionId);
    if (cached) {
      // A pending optimistic row is not-yet-durable write state: pin the
      // entry with live provenance until the persisted reconciliation
      // (and a durable read covering it) settles it, and account the
      // row's bytes through the same settlement as every other writer.
      const wasLive = liveSessionTranscripts.has(sessionId);
      const selecting = state.selectingSessionId === sessionId;
      liveSessionTranscripts.add(sessionId);
      const next = upsertLiveSessionMessage(cached, message);
      rememberCachedTranscript(sessionId, next, { touch: false });
      // Rollback claim only for a pin this insert itself added: the
      // session was neither live nor being selected before, and the
      // upsert appended exactly this one row. Anything else keeps the
      // pin under the ordinary durable-cover settlement.
      const revisionAfterAdd = liveRevisionBySession.get(sessionId);
      if (
        !wasLive &&
        !selecting &&
        revisionAfterAdd !== undefined &&
        next.length === cached.length + 1
      ) {
        optimisticLiveClaims.set(message, {
          sessionId,
          revisionAfterAdd,
          cachedAfterInsert: next,
          retainedAfterInsert: state.retainedTranscripts[sessionId],
        });
      } else {
        optimisticLiveClaims.delete(message);
      }
      trimSessionTranscriptCache();
    }
  }

  function retractOptimisticUserMessage(sessionId: string, message: UiMessage): void {
    const state = get();
    if (state.activeSessionId === sessionId) {
      optimisticLiveClaims.delete(message);
      set((current) =>
        current.messages.includes(message)
          ? { messages: removeLiveSessionMessage(current.messages, message.id) }
          : current,
      );
      return;
    }
    const cached = sessionTranscriptCache.get(sessionId);
    if (cached?.includes(message)) {
      // Roll the live pin back only when this exact row provably added
      // it and nothing has touched the session since: the provenance
      // revision is still the one recorded right after this insert's
      // own add (any intervening add — even a membership no-op — any
      // delete, or a clear moves it), the cached array is still the
      // exact array that insert produced (any cache writer replaces
      // it), and no selection or retained-pane transition intervened.
      // Every other case — preexisting pin, unknown or absent claim,
      // concurrent writers, persisted-object replacement — keeps the
      // pin for the ordinary durable-cover settlement.
      const claim = optimisticLiveClaims.get(message);
      optimisticLiveClaims.delete(message);
      const releasesSelfPin =
        claim !== undefined &&
        claim.sessionId === sessionId &&
        claim.cachedAfterInsert === cached &&
        claim.revisionAfterAdd === liveRevisionBySession.get(sessionId) &&
        state.selectingSessionId !== sessionId &&
        state.retainedTranscripts[sessionId] === claim.retainedAfterInsert &&
        liveSessionTranscripts.has(sessionId);
      rememberCachedTranscript(
        sessionId,
        removeLiveSessionMessage(cached, message.id),
        { touch: false },
      );
      if (releasesSelfPin) liveSessionTranscripts.delete(sessionId);
      trimSessionTranscriptCache();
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
    deleteCachedSessionTranscript,
    trimSessionTranscriptCache,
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
        estimatedBytes: sessionTranscriptCacheEstimatedBytes,
        byteBudget: SESSION_TRANSCRIPT_CACHE_BYTE_BUDGET,
        sessionEstimatedBytes: sessionId
          ? sessionTranscriptCacheBytes.get(sessionId) ?? null
          : null,
        protectedEstimatedBytes: (() => {
          let total = 0;
          for (const [id, bytes] of sessionTranscriptCacheBytes) {
            if (cachedTranscriptIsProtected(id)) total += bytes;
          }
          return total;
        })(),
        entryEstimatedBytesDesc: [...sessionTranscriptCacheBytes.values()].sort(
          (a, b) => b - a,
        ),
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
