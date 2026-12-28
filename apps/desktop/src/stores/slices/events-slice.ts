import { projectPlanHistory } from "../../lib/plan-history";
import i18n from "i18next";
import {
  applyPreparingTool,
  beginLiveToolExecution,
  clearLivePreparedTools,
  completeLiveToolMessage,
  dedupeSessionMessages,
  projectMessageEnd,
  projectMessageRevisionUpdated,
  reconcilePersistedUserMessage,
  tagProjectedMessageAnnouncement,
  upsertLiveSessionMessage,
} from "../../lib/session-transcript";
import {
  getSessionMessageSnapshot,
  getSessionToolMessagePositions,
  registerSessionMessageReplacements,
} from "../../lib/session-transcript-updates";
import type {
  AgentEventEnvelope,
  PlanningStateEvent,
  PlanProposal,
  SessionTodoSnapshot,
  UiMessage,
} from "@pi-desktop/shared";
import {
  applyMessageUpdate,
  mergeAgentEventEnvelopes,
  preparingToolMessage,
  toolPreparationScope,
} from "@pi-desktop/shared";
import { createFrameBatcher } from "../../lib/frame-batcher";
import {
  isHandoffActivityRunClosed,
  parseHandoffActivityStatus,
  pruneHandoffActivities,
  recordClosedHandoffRuns,
  reduceHandoffActivity,
  terminalTaskSettlementParent,
} from "../../lib/handoff-visibility";
import {
  clearSessionAsks,
  enqueueAsk,
  removeAskForToolCall,
} from "../../lib/pending-asks";
import {
  clearSessionPermissions,
  enqueuePermission,
  removePermissionForToolCall,
} from "../../lib/pending-permissions";
import {
  isPendingPlan,
  mergePlanCheckpoint,
} from "../../lib/plan-mode-state";
import { formatToolValue } from "../../lib/tool-display";
import {
  contextOperationOutcome,
  isContextRestore,
  isTaskFlowCompaction,
  pendingContextOperation,
  startsContextOperation,
} from "../../lib/context-rebuild";
import type { AppState } from "../app-state";
import type { SessionRuntime } from "../runtime/session-runtime";
import type { StoreAccess } from "./types";

export type EventsSliceDependencies = StoreAccess & {
  runtime: SessionRuntime;
  withoutRecordKey: <T>(record: Record<string, T>, key: string) => Record<string, T>;
  openPlanArtifact: (
    proposal: NonNullable<AppState["pendingPlans"][string]>,
    openWorkPanelTabForSession: AppState["openWorkPanelTabForSession"],
    pluginViews: AppState["pluginViews"],
  ) => void;
  notifyInteractivePrompt: (
    sessionId: string,
    kind: "ask" | "permission" | "plan",
    payload?: { question?: string; toolName?: string },
  ) => void;
  flushPendingSessionConfiguration: (sessionId: string) => Promise<void>;
  assistantErrorMessage: (error: {
    code: string;
    message: string;
    retriable?: boolean;
  }) => UiMessage;
  withCompactionMark: (
    marks: AppState["sessionCompactions"][string] | undefined,
    mark: NonNullable<AppState["sessionCompactions"][string]>[number],
  ) => NonNullable<AppState["sessionCompactions"][string]>;
};
function isSessionTodoSnapshot(value: unknown): value is SessionTodoSnapshot {
  if (!value || typeof value !== "object") return false;
  const snapshot = value as SessionTodoSnapshot;
  if (
    typeof snapshot.sessionId !== "string" ||
    !Number.isInteger(snapshot.revision) ||
    snapshot.revision < 0 ||
    typeof snapshot.updatedAt !== "number" ||
    !Number.isFinite(snapshot.updatedAt) ||
    !Array.isArray(snapshot.todos)
  ) {
    return false;
  }
  return snapshot.todos.every((todo) => {
    if (!todo || typeof todo !== "object") return false;
    const item = todo as SessionTodoSnapshot["todos"][number];
    return (
      typeof item.content === "string" &&
      ["pending", "in_progress", "completed", "cancelled"].includes(item.status)
    );
  });
}

/**
 * Apply one coalesced stream frame to the transcript it targets.
 *
 * `messages` is the array this frame is building; returning it unchanged means
 * the frame added nothing to paint. The per-event projection is the same one
 * the unbatched path used, so a frame of several targets is one publication
 * instead of one per target.
 */
function applyStreamMessageEvent(
  messages: UiMessage[],
  envelope: AgentEventEnvelope,
): UiMessage[] {
  const event = envelope.event;
  if (event.type === "message_update") {
    const normalized = dedupeSessionMessages(messages);
    const index = getSessionMessageSnapshot(normalized).positions.get(event.message.id);
    const nextMessage = applyMessageUpdate(
      index === undefined ? undefined : normalized[index],
      { ...event, message: tagProjectedMessageAnnouncement(event.message, envelope) },
    );
    return upsertLiveSessionMessage(normalized, nextMessage);
  }
  if (event.type === "tool_update") {
    if (event.partialResult === undefined) return messages;
    const indices = getSessionToolMessagePositions(messages, event.toolCallId)
      .toArray()
      .filter((index) => messages[index].toolStatus === "running");
    if (indices.length === 0) return messages;
    const content = typeof event.partialResult === "string"
      ? event.partialResult
      : formatToolValue(event.partialResult);
    const next = messages.slice();
    for (const index of indices) {
      next[index] = { ...next[index], content, toolResult: event.partialResult };
    }
    return registerSessionMessageReplacements(messages, next, indices);
  }
  return messages;
}

export function createEventsSlice({
  get,
  set,
  runtime,
  withoutRecordKey,
  openPlanArtifact,
  notifyInteractivePrompt,
  flushPendingSessionConfiguration,
  assistantErrorMessage,
  withCompactionMark,
}: EventsSliceDependencies): Pick<
  AppState,
  "handleAgentEvent" | "applyTodosChanged"
> {
  // One frame publishes one transcript. Envelopes are already coalesced per
  // streaming target; the active session's targets are applied in first-enqueue
  // order to one array and committed together, and a background session's
  // targets only reach its own cached transcript. Terminal events flush this
  // frame first, so a settled row never waits behind the paint boundary.
  const streamUpdates = createFrameBatcher<AgentEventEnvelope>((envelopes) => {
    const activeSessionId = get().activeSessionId;
    for (const envelope of envelopes) {
      runtime.liveSessionTranscripts.add(envelope.sessionId);
      if (envelope.sessionId !== activeSessionId) {
        runtime.cacheBackgroundTranscriptEvent(envelope);
      }
    }
    set((state) => {
      let messages = state.messages;
      for (const envelope of envelopes) {
        if (envelope.sessionId !== activeSessionId) continue;
        messages = applyStreamMessageEvent(messages, envelope);
      }
      return messages === state.messages ? state : { messages };
    });
  });

  // Only full host proposals certify approval. The live approval bar's
  // legacy state-only fallbacks must not become authoritative history.
  const historyCheckpoints = new Map<string, PlanProposal>();
  const projectCheckpointHistory = (sessionId: string, proposal?: PlanProposal) => {
    if (!proposal || proposal.sessionId !== sessionId) return;
    const previous = historyCheckpoints.get(sessionId);
    if (previous && (previous.id === proposal.id
      ? previous.version > proposal.version ||
        (previous.version === proposal.version && previous.updatedAt > proposal.updatedAt)
      : previous.createdAt > proposal.createdAt)) return;
    historyCheckpoints.set(sessionId, proposal);
    runtime.liveSessionTranscripts.add(sessionId);
    const project = (messages: UiMessage[]) => projectPlanHistory(
      messages, [{ proposal, superseded: false }], sessionId,
    );
    const cached = runtime.sessionTranscriptCache.get(sessionId);
    if (cached) runtime.cacheSessionTranscript(sessionId, project(cached));
    set(state => ({
      ...(state.activeSessionId === sessionId ? { messages: project(state.messages) } : {}),
      ...(state.retainedTranscripts[sessionId] ? { retainedTranscripts: {
        ...state.retainedTranscripts, [sessionId]: project(state.retainedTranscripts[sessionId]),
      } } : {}),
    }));
  };

  return {
    applyTodosChanged: (snapshot: SessionTodoSnapshot) => {
      if (!isSessionTodoSnapshot(snapshot)) return;
      set((state) => {
        const current = state.sessionTodos[snapshot.sessionId];
        if (current && current.revision >= snapshot.revision) return state;
        return { sessionTodos: { ...state.sessionTodos, [snapshot.sessionId]: snapshot } };
      });
    },

    handleAgentEvent: (envelope) => {
      if (envelope.event.type === "message_end") {
        const checkpoint = historyCheckpoints.get(envelope.sessionId);
        if (checkpoint) {
          const [message] = projectPlanHistory(
            [envelope.event.message],
            [{ proposal: checkpoint, superseded: false }],
            envelope.sessionId,
          );
          envelope = { ...envelope, event: { ...envelope.event, message } };
        }
      }
      const event = envelope.event;
      if (event.type === "agent_end" || event.type === "error") {
        runtime.submittedComposerDrafts.delete(envelope.sessionId);
      }
      if (event.type === "message_update") {
        streamUpdates.enqueue(
          `message:${envelope.sessionId}:${event.message.id}`,
          envelope,
          mergeAgentEventEnvelopes,
        );
        return;
      }
      if (event.type === "tool_update") {
        streamUpdates.enqueue(
          `tool:${envelope.sessionId}:${event.toolCallId}`,
          envelope,
        );
        return;
      }
      // A terminal or state-bearing event never waits behind the paint
      // boundary: the frame it interrupts is published first.
      streamUpdates.flushNow();
      if (event.type === "user_message_persisted") {
        const sessionId = envelope.sessionId;
        const reconcile = (messages: UiMessage[]) =>
          reconcilePersistedUserMessage(
            messages,
            event.optimisticMessageId,
            tagProjectedMessageAnnouncement(event.message, envelope),
          );
        runtime.liveSessionTranscripts.add(sessionId);
        runtime.cacheSessionTranscript(sessionId, reconcile(
          runtime.sessionTranscriptCache.get(sessionId) ??
          get().retainedTranscripts[sessionId] ??
          (get().activeSessionId === sessionId ? get().messages : []),
        ));
        set((state) => ({
          ...(state.activeSessionId === sessionId ? { messages: reconcile(state.messages) } : {}),
          retainedTranscripts: state.retainedTranscripts[sessionId]
            ? { ...state.retainedTranscripts, [sessionId]: reconcile(state.retainedTranscripts[sessionId]) }
            : state.retainedTranscripts,
        }));
        return;
      }
      if (event.type === "message_revision_updated") {
        // Metadata-only archive stamp: patch every view that already holds the
        // row. An absent row stays absent; this event is not a live message, a
        // turn boundary, or a reason to claim transcript ownership.
        const sessionId = envelope.sessionId;
        const patch = (messages: UiMessage[]) =>
          projectMessageRevisionUpdated(messages, event);
        const cached = runtime.sessionTranscriptCache.get(sessionId);
        if (cached) {
          const nextCached = patch(cached);
          if (nextCached !== cached) runtime.cacheSessionTranscript(sessionId, nextCached);
        }
        set((state) => {
          const active = state.activeSessionId === sessionId;
          const retained = state.retainedTranscripts[sessionId];
          const nextActive = active ? patch(state.messages) : state.messages;
          const nextRetained = retained ? patch(retained) : retained;
          if (nextActive === state.messages && nextRetained === retained) return state;
          return {
            ...(nextActive === state.messages ? {} : { messages: nextActive }),
            ...(nextRetained === retained ? {} : {
              retainedTranscripts: { ...state.retainedTranscripts, [sessionId]: nextRetained },
            }),
          };
        });
        return;
      }
      if (event.type === "message_end" && event.replacesMessageId) {
        // Exact native stream re-key: the durable SDK entry replaces its own
        // provisional row in the caches a reselect can paint from, while a
        // generic Desktop completion never touches unrelated rows.
        const rekeyed = {
          ...event,
          message: tagProjectedMessageAnnouncement(event.message, envelope),
        };
        if (get().activeSessionId === envelope.sessionId) {
          const cached = runtime.sessionTranscriptCache.get(envelope.sessionId);
          if (cached) {
            runtime.cacheSessionTranscript(
              envelope.sessionId,
              projectMessageEnd(cached, rekeyed),
            );
          }
        }
        if (get().retainedTranscripts[envelope.sessionId]) {
          set((state) => ({
            retainedTranscripts: {
              ...state.retainedTranscripts,
              [envelope.sessionId]: projectMessageEnd(
                state.retainedTranscripts[envelope.sessionId],
                rekeyed,
              ),
            },
          }));
        }
      }
      // Stream deltas mark ownership when their frame flushes; every other
      // transcript-shaping event marks it as it arrives.
      if (
        event.type === "message_start" ||
        event.type === "message_end" ||
        event.type === "tool_start" ||
        event.type === "tool_end"
      ) {
        runtime.liveSessionTranscripts.add(envelope.sessionId);
      }
      if (event.type === "status") {
        set((state) => ({
          agentStatuses: {
            ...state.agentStatuses,
            [envelope.sessionId]: event.status,
          },
        }));
      }
      // One live activity stream for real handoff generation attempts,
      // main and delegate alike: validate the frame whole, then reduce it
      // per operation under its envelope identity. Lifecycle pruning is
      // scoped to the envelope's own run (its parentToolCallId for a
      // delegate, the main owner otherwise): a delegate's turn/agent
      // events never close a concurrent main or sibling attempt, a run's
      // start closes only its own scope, and its end closes only scoped
      // live attempts so a failed/cancelled outcome stays briefly visible
      // (completed never renders). Delegate lifecycle events are not
      // forwarded, so a delegate run closes at its terminal Task
      // settlement `message_end` (see that case below). Closed operations
      // remain as bounded tombstones, and ended runs as bounded closed-run
      // records, so late or duplicate frames — including ones landing in a
      // later resume run of the same chain — do not resurrect them while
      // those records are retained; the finite caps eventually forget
      // ancient records by design. No residue crosses sessions (keyed by
      // session) or runs of another scope.
      if (event.type === "handoff_activity") {
        const status = parseHandoffActivityStatus(event.status);
        if (status) {
          const stored = {
            status,
            ...(envelope.turnId ? { turnId: envelope.turnId } : {}),
            ...(envelope.parentToolCallId
              ? { parentToolCallId: envelope.parentToolCallId }
              : {}),
            ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
          };
          set((state) => {
            const closedRuns = state.handoffClosedRuns?.[envelope.sessionId];
            // Freshness reject: a frame from an already-ended run (first-ever
            // operation or tombstone-evicted) does not revive activity while
            // its closed-run record is retained.
            if (isHandoffActivityRunClosed(closedRuns, stored)) return state;
            const next = reduceHandoffActivity(
              state.handoffActivities[envelope.sessionId],
              stored,
              { now: Date.now(), closedRuns },
            );
            return next === state.handoffActivities[envelope.sessionId]
              ? state
              : {
                  handoffActivities: {
                    ...state.handoffActivities,
                    [envelope.sessionId]: next,
                  },
                };
          });
        }
      } else if (
        event.type === "turn_start" ||
        event.type === "agent_start" ||
        event.type === "agent_end" ||
        event.type === "error"
      ) {
        const mode =
          event.type === "agent_end" || event.type === "error" ? "end" : "start";
        set((state) => {
          const scope = {
            owner: (envelope.parentToolCallId || envelope.agentName
              ? "delegate"
              : "main") as "delegate" | "main",
            ...(envelope.turnId ? { turnId: envelope.turnId } : {}),
            ...(envelope.parentToolCallId
              ? { parentToolCallId: envelope.parentToolCallId }
              : {}),
            ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
          };
          const now = Date.now();
          // Record the closed-run transition even when no activity record
          // exists yet: that is exactly the case a late first frame needs.
          const nextClosedRuns = recordClosedHandoffRuns(
            state.handoffClosedRuns?.[envelope.sessionId],
            scope,
            mode,
            now,
          );
          const current = state.handoffActivities[envelope.sessionId];
          const next = current
            ? pruneHandoffActivities(current, scope, mode, now)
            : current;
          const closedRunsChanged =
            nextClosedRuns !== state.handoffClosedRuns?.[envelope.sessionId];
          if (next === current && !closedRunsChanged) return state;
          return {
            ...(next !== current
              ? {
                  handoffActivities: {
                    ...state.handoffActivities,
                    [envelope.sessionId]: next ?? {},
                  },
                }
              : {}),
            ...(closedRunsChanged
              ? {
                  handoffClosedRuns: {
                    ...(state.handoffClosedRuns ?? {}),
                    [envelope.sessionId]: nextClosedRuns ?? {},
                  },
                }
              : {}),
          };
        });
      }
      // A context operation the runtime accepted moves to "applying" on that
      // session's own start event for its own strategy — emitted when the
      // operation actually runs at its safe boundary — and settles on the end
      // event of the same strategy. The reply to the request only says
      // "queued": it never clears this state and never reports success.
      const contextPending = pendingContextOperation(
        get().pendingContextRebuilds,
        envelope.sessionId,
      );
      if (contextPending && startsContextOperation(event, contextPending)) {
        // An idle session's operation owns the run state it starts; one that
        // lands inside a live turn does not, so the turn keeps running.
        const ownsRun = get().runningSessions[envelope.sessionId] !== true;
        set((state) => {
          const pending = state.pendingContextRebuilds[envelope.sessionId];
          if (pending?.requestId !== contextPending.requestId) return state;
          if (pending.phase === "applying" && pending.ownsRun === ownsRun) {
            return state;
          }
          return {
            pendingContextRebuilds: {
              ...state.pendingContextRebuilds,
              [envelope.sessionId]: { ...pending, phase: "applying", ownsRun },
            },
          };
        });
      }
      // Only that operation's own strategy settles it: an ordinary compaction
      // finishing beside a queued rebuild or undo is a different request and
      // leaves it queued, and the undo's inverse record never settles a
      // rebuild.
      const contextOutcome = contextPending
        ? contextOperationOutcome(event, contextPending.operation)
        : undefined;
      if (contextPending && contextOutcome) {
        set((state) => {
          const pending = state.pendingContextRebuilds[envelope.sessionId];
          if (pending?.requestId !== contextPending.requestId) return state;
          const pendingContextRebuilds = withoutRecordKey(
            state.pendingContextRebuilds,
            envelope.sessionId,
          );
          if (pending.ownsRun === false) return { pendingContextRebuilds };
          return {
            pendingContextRebuilds,
            runningSessions: {
              ...state.runningSessions,
              [envelope.sessionId]: false,
            },
            ...(state.activeSessionId === envelope.sessionId
              ? { isRunning: false }
              : {}),
          };
        });
        const failure =
          event.type === "compaction_end" ? event.error : undefined;
        get().showToast(
          contextOutcome === "completed"
            ? i18n.t(
                contextPending.operation === "undo"
                  ? "contextRebuild.undoCompleted"
                  : "contextRebuild.completed",
              )
            : failure?.message ||
                i18n.t(
                  contextPending.operation === "undo"
                    ? "contextRebuild.undoFailed"
                    : "contextRebuild.failed",
                ),
          { variant: contextOutcome === "completed" ? "info" : "error" },
        );
      }
      if (
        event.type === "agent_start" ||
        event.type === "turn_start" ||
        event.type === "compaction_start"
      ) {
        set((state) => ({
          runningSessions: {
            ...state.runningSessions,
            [envelope.sessionId]: true,
          },
          sessionOutcomes: withoutRecordKey(
            state.sessionOutcomes,
            envelope.sessionId,
          ),
          latestTurnResults: withoutRecordKey(
            state.latestTurnResults,
            envelope.sessionId,
          ),
        }));
      } else if (
        event.type === "compaction_end" &&
        event.reason === "manual" &&
        // A rebuild or its inverse releases the run state it owns itself, and
        // when it lands inside a live turn that turn must keep running.
        !isTaskFlowCompaction(event) &&
        !isContextRestore(event)
      ) {
        set((state) => ({
          runningSessions: {
            ...state.runningSessions,
            [envelope.sessionId]: false,
          },
        }));
        void flushPendingSessionConfiguration(envelope.sessionId);
        void get().refreshQueuedPrompts(envelope.sessionId);
      } else if (event.type === "agent_end" || event.type === "error") {
        set((state) => ({
          runningSessions: {
            ...state.runningSessions,
            [envelope.sessionId]: false,
          },
          agentStatuses: withoutRecordKey(
            state.agentStatuses,
            envelope.sessionId,
          ),
          pendingPermissions: clearSessionPermissions(
            state.pendingPermissions,
            envelope.sessionId,
          ),
          pendingAsks: clearSessionAsks(
            state.pendingAsks,
            envelope.sessionId,
          ),
          latestTurnResults:
            event.type === "error" && event.error.code === "TURN_ABORTED"
              ? withoutRecordKey(state.latestTurnResults, envelope.sessionId)
              : event.type === "agent_end" &&
                  state.latestTurnResults[envelope.sessionId]?.status === "failed"
                ? state.latestTurnResults
                : {
                    ...state.latestTurnResults,
                    [envelope.sessionId]: {
                      status: event.type === "error" ? "failed" : "completed",
                      turnId:
                        envelope.turnId ?? `${envelope.sessionId}:${envelope.ts}`,
                      finishedAt: envelope.ts,
                      ...(event.type === "error"
                        ? { errorCode: event.error.code }
                        : {}),
                    },
                  },
        }));
        void flushPendingSessionConfiguration(envelope.sessionId);
        if (event.type === "agent_end") {
          void get().refreshQueuedPrompts(envelope.sessionId);
        }
      }
      if (event.type === "planning_state") {
        runtime.nextPlanSyncGeneration(envelope.sessionId);
        set((state) => {
          const checkpoint = mergePlanCheckpoint(
            state.planCheckpoints[envelope.sessionId],
            { ...event, sessionId: envelope.sessionId },
          );
          const activeProposal =
            event.state === "awaiting_approval" && isPendingPlan(checkpoint)
              ? checkpoint
              : undefined;
          return {
            planningStates: {
              ...state.planningStates,
              [envelope.sessionId]: event.state,
            },
            planCheckpoints: checkpoint
              ? { ...state.planCheckpoints, [envelope.sessionId]: checkpoint }
              : state.planCheckpoints,
            pendingPlans: activeProposal
              ? { ...state.pendingPlans, [envelope.sessionId]: activeProposal }
              : withoutRecordKey(state.pendingPlans, envelope.sessionId),
          };
        });
        projectCheckpointHistory(envelope.sessionId, event.proposal);
        if (event.state === "awaiting_approval") {
          const checkpoint = get().planCheckpoints[envelope.sessionId];
          if (isPendingPlan(checkpoint)) {
            openPlanArtifact(
              checkpoint,
              get().openWorkPanelTabForSession,
              get().pluginViews,
            );
          }
          void get().restorePendingPlan(envelope.sessionId);
          notifyInteractivePrompt(envelope.sessionId, "plan");
        }
        if (event.state !== "awaiting_approval") {
          void get().refreshQueuedPrompts(envelope.sessionId);
        }
      }

      if (event.type === "tool_start") {
        runtime.recordToolStart(event.toolCallId, {
          toolName: event.toolName,
          args: event.args,
          createdAt: new Date(envelope.ts).toISOString(),
          ...(envelope.parentToolCallId
            ? { parentToolCallId: envelope.parentToolCallId }
            : {}),
          ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
          ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
        });
      } else if (event.type === "tool_end") {
        // A tool result never opens or activates a work-panel tab: Review is a
        // user-opened surface (panel toggle or New launcher), so an agent edit
        // cannot reveal the panel even in its own session.
        set((state) => {
          const pendingPermissions = removePermissionForToolCall(
            state.pendingPermissions,
            envelope.sessionId,
            event.toolCallId,
          );
          const pendingAsks = removeAskForToolCall(
            state.pendingAsks,
            envelope.sessionId,
            event.toolCallId,
          );
          return pendingPermissions === state.pendingPermissions &&
            pendingAsks === state.pendingAsks
            ? {}
            : { pendingPermissions, pendingAsks };
        });
      }

      if (event.type === "compaction_end" && event.ok && event.mark) {
        const mark = event.mark;
        set((state) => ({
          sessionCompactions: {
            ...state.sessionCompactions,
            [envelope.sessionId]: withCompactionMark(
              state.sessionCompactions[envelope.sessionId],
              mark,
            ),
          },
        }));
        void flushPendingSessionConfiguration(envelope.sessionId);
      }

      if (envelope.sessionId !== get().activeSessionId) {
        runtime.cacheBackgroundTranscriptEvent(envelope);
        if (event.type === "tool_end") {
          runtime.removeToolStart(event.toolCallId);
        }
        if (event.type === "tool_permission_request") {
          set((state) => ({
            pendingPermissions: enqueuePermission(state.pendingPermissions, {
              ...event.request,
            }),
          }));
          notifyInteractivePrompt(envelope.sessionId, "permission", {
            toolName: event.request.toolName,
          });
        } else if (event.type === "asktool_request") {
          set((state) => ({
            pendingAsks: enqueueAsk(state.pendingAsks, event.request),
          }));
          notifyInteractivePrompt(envelope.sessionId, "ask", {
            question: event.request.questions?.[0]?.question,
          });
        } else if (event.type === "agent_end") {
          void get().refreshSessions();
        } else if (event.type === "planning_state") {
          void get().refreshSessions();
        }
        return;
      }

      switch (event.type) {
        case "agent_start":
        case "turn_start":
        case "compaction_start":
          set({ isRunning: true });
          break;
        case "compaction_end":
          // A rebuild and its inverse each own their pending state and their
          // own toasts; the ordinary compaction copy would contradict that
          // outcome.
          if (isTaskFlowCompaction(event)) break;
          if (event.reason === "manual") set({ isRunning: false });
          if (isContextRestore(event)) break;
          if (event.ok) {
            get().showToast(i18n.t("contextCompaction.longThreadWarning"), {
              variant: "warning",
            });
            if (event.fallback) {
              get().showToast(i18n.t("contextCompaction.recovered"), {
                variant: "warning",
              });
            } else if (event.reason === "overflow") {
              get().showToast(i18n.t("contextCompaction.retrying"), {
                variant: "warning",
              });
            } else if (event.reason === "manual") {
              get().showToast(i18n.t("contextCompaction.completed"), {
                variant: "info",
              });
            }
          } else if (event.reason === "manual") {
            get().showToast(
              event.error?.message || i18n.t("contextCompaction.failed"),
              { variant: "error" },
            );
          }
          break;
        case "agent_end":
          set((state) => ({
            isRunning: false,
            messages: clearLivePreparedTools(
              state.messages,
              toolPreparationScope(envelope),
            ),
          }));
          void get().refreshSessions();
          break;
        case "turn_end":
          // The turn closed without running whatever was still being prepared.
          set((state) => {
            const messages = clearLivePreparedTools(
              state.messages,
              toolPreparationScope(envelope),
            );
            return messages === state.messages ? state : { messages };
          });
          break;
        case "message_start": {
          // A new assistant message means the previous attempt is over: any
          // call it prepared but never executed is not history (a retry, a
          // re-run, or a new round).
          const scope = toolPreparationScope(envelope);
          set((state) => {
            const messages =
              event.message.role === "assistant"
                ? clearLivePreparedTools(state.messages, scope)
                : state.messages;
            if (getSessionMessageSnapshot(messages).positions.has(event.message.id)) {
              return messages === state.messages ? state : { messages };
            }
            return {
              messages: upsertLiveSessionMessage(
                messages,
                tagProjectedMessageAnnouncement(event.message, envelope),
              ),
            };
          });
          break;
        }
        case "message_end": {
          const settled = projectMessageEnd;
          const terminal = {
            ...event,
            message: tagProjectedMessageAnnouncement(event.message, envelope),
          };
          set((state) => {
            const next = settled(state.messages, terminal);
            if (
              event.message.role !== "assistant" ||
              (event.message.status !== "error" && event.message.status !== "aborted")
            ) {
              return { messages: next };
            }
            // The reply stopped before its calls could run, so nothing it
            // prepared will execute.
            return { messages: clearLivePreparedTools(next, toolPreparationScope(envelope)) };
          });
          // A delegate's lifecycle events are never forwarded, so its run
          // closes here: the terminal Task settlement snapshot. The scope
          // parent is the settled row's own tool call — never the envelope
          // parent, which names the upstream delegator for this frame —
          // and the turn is the envelope turn (the Task call's parent
          // turn, the same identity delegate handoff frames carry).
          // Running progress snapshots settle the same row with a
          // non-terminal status and close nothing. Pruning at `end` keeps
          // a fresh failed/cancelled delegate outcome briefly visible.
          const settlementParent = terminalTaskSettlementParent(event.message);
          if (settlementParent) {
            const runScope = {
              ...(envelope.turnId ? { turnId: envelope.turnId } : {}),
              parentToolCallId: settlementParent,
            };
            set((state) => {
              const now = Date.now();
              const nextClosedRuns = recordClosedHandoffRuns(
                state.handoffClosedRuns?.[envelope.sessionId],
                { owner: "delegate", ...runScope },
                "end",
                now,
              );
              const current = state.handoffActivities[envelope.sessionId];
              const next = current
                ? pruneHandoffActivities(current, runScope, "end", now)
                : current;
              const closedRunsChanged =
                nextClosedRuns !== state.handoffClosedRuns?.[envelope.sessionId];
              if (next === current && !closedRunsChanged) return state;
              return {
                ...(next !== current
                  ? {
                      handoffActivities: {
                        ...state.handoffActivities,
                        [envelope.sessionId]: next ?? {},
                      },
                    }
                  : {}),
                ...(closedRunsChanged
                  ? {
                      handoffClosedRuns: {
                        ...(state.handoffClosedRuns ?? {}),
                        [envelope.sessionId]: nextClosedRuns ?? {},
                      },
                    }
                  : {}),
              };
            });
          }
          break;
        }
        case "tool_prepare":
          set((state) => ({
            messages: applyPreparingTool(
              state.messages,
              preparingToolMessage(envelope, event),
            ),
          }));
          break;
        case "tool_start":
          // The call executes where its preparing row already stands: same id,
          // same position, now with its real arguments. A call that was never
          // prepared appends exactly as before.
          set((state) => ({
            messages: beginLiveToolExecution(state.messages, {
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
            }),
          }));
          break;
        case "tool_end":
          set((state) => {
            const toolStart = runtime.getToolStart(event.toolCallId);
            runtime.removeToolStart(event.toolCallId);
            const completedAt = new Date(envelope.ts).toISOString();
            const completed = {
              id: event.toolCallId,
              role: "tool" as const,
              content:
                typeof event.result === "string"
                  ? event.result
                  : JSON.stringify(event.result, null, 2),
              createdAt: toolStart?.createdAt ?? completedAt,
              toolCallId: event.toolCallId,
              ...(toolStart?.toolName ? { toolName: toolStart.toolName } : {}),
              ...(toolStart ? { toolArgs: toolStart.args } : {}),
              ...(toolStart?.parentToolCallId
                ? { parentToolCallId: toolStart.parentToolCallId }
                : {}),
              ...(toolStart?.nestedParentToolCallId ? { nestedParentToolCallId: toolStart.nestedParentToolCallId } : {}),
              ...(toolStart?.agentName ? { agentName: toolStart.agentName } : {}),
              toolCompletedAt: completedAt,
              toolDurationMs: toolStart
                ? Math.max(0, envelope.ts - Date.parse(toolStart.createdAt))
                : 0,
              toolStatus: event.isError ? ("error" as const) : ("success" as const),
              toolResult: event.result,
              ...(event.toolUsage ? { toolUsage: event.toolUsage } : {}),
              status: "complete" as const,
              isError: event.isError,
              ...(typeof envelope.announceOrder === "number" && envelope.announceOrder > 0
                ? { announceOrder: envelope.announceOrder }
                : {}),
              ...(typeof envelope.contextAnchor === "number" && envelope.contextAnchor > 0
                ? { contextAnchor: envelope.contextAnchor }
                : {}),
            } satisfies UiMessage;
            return { messages: completeLiveToolMessage(state.messages, completed) };
          });
          break;
        case "tool_permission_request":
          set((state) => ({
            pendingPermissions: enqueuePermission(state.pendingPermissions, {
              ...event.request,
            }),
          }));
          notifyInteractivePrompt(envelope.sessionId, "permission", {
            toolName: event.request.toolName,
          });
          break;
        case "asktool_request":
          set((state) => ({
            pendingAsks: enqueueAsk(state.pendingAsks, event.request),
          }));
          notifyInteractivePrompt(envelope.sessionId, "ask", {
            question: event.request.questions?.[0]?.question,
          });
          break;
        case "error": {
          const aborted = event.error.code === "TURN_ABORTED";
          set((state) => {
            const last = state.messages[state.messages.length - 1];
            const hasErrorMessage =
              last?.role === "assistant" &&
              (last.status === "error" || last.isError === true);
            const messages: UiMessage[] = clearLivePreparedTools(
              state.messages,
              toolPreparationScope(envelope),
            )
              .filter(
                (message) =>
                  !(
                    message.role === "assistant" &&
                    message.status === "aborted" &&
                    !message.content.trim() &&
                    !(message.thinking || "").trim()
                  ),
              )
              .map((message) =>
                message.role === "tool" && message.toolStatus === "running"
                  ? {
                      ...message,
                      toolStatus: "error" as const,
                      status: "error" as const,
                      isError: true,
                    }
                  : message.role === "assistant" &&
                      message.status === "streaming"
                    ? {
                        ...message,
                        status: aborted
                          ? ("aborted" as const)
                          : ("error" as const),
                      }
                    : message,
              );
            return {
              isRunning: false,
              error: null,
              errorCode: null,
              errorRetriable: null,
              messages:
                aborted || hasErrorMessage
                  ? messages
                  : [...messages, assistantErrorMessage(event.error)],
            };
          });
          break;
        }
        default:
          break;
      }
    },
  };
}
