import { IPC, announcementAllocator, ensureAnnouncementInputHydrated, tagMessageAnnounceOrder, type AgentEventEnvelope, type AnnouncementHydrateRow, type UiMessage } from "@pi-desktop/shared";
import {
  findSubagentProviderSource,
  modelConfigWithBinding,
  loadInstructionChain,
  subagentProviderLookupError,
  classifySidecarCrash,
  sidecarCrashErrorCode,
} from "@pi-desktop/agent-runtime";
import {
  assertBuiltinSkillEnabled,
  loadBuiltinSkillBody,
} from "../builtin-skills";
import { createImageGenerationTool } from "../services/image-generation-service";
import { registerPluginDevTools } from "../plugin-dev-tools";
import { resolveLocalFile } from "../browser-view";
import { catalogModelConfigFor } from "../models-dev-catalog";
import { AgentSidecar } from "../agent-sidecar";
import { relaxedNetworkPolicyEnabled } from "../endpoint-policy";
import { OAUTH_AUTH_KIND, type VendorOAuth } from "../oauth";
import type { AgentExtensionBridge } from "../agent-extensions";
import type { BrowserHost } from "../browser-host";
import type { InflightCheckpointer } from "@pi-desktop/host-runtime";
import { summarizeToolResult, type Logger } from "../logger";
import type { ModelsDevCatalog } from "../models-dev-catalog";
import type { PluginRuntime } from "../plugin-runtime";
import type { RuntimeState } from "./context";
import type { PersistenceOutbox } from "../persistence-outbox";
import { wrapHostForCapture, type SessionEnqueueTracker } from "./capture-fence";
import type { FinishTurn } from "./plans";
import { formatSkillToolContent, type LoadedSkillDocument } from "../skill-document";
import { currentSystemProxyRelayUrl } from "../network-proxy";
import {
  emptyAgentStatus,
  takeExecutingDelegationSessions,
  trackExecutingDelegations,
} from "./sidecar-crash-settlement";

export type SidecarRuntimeDependencies = {
  runtimeState: RuntimeState;
  steeringReplies: Set<string>;
  logger: Logger;
  sendToRenderer: (channel: string, payload: unknown) => void;
  persistAgentEvent: (envelope: AgentEventEnvelope) => UiMessage | undefined;
  /**
   * The capture fence's dependencies. Optional so existing constructions
   * keep working (the sidecar then hands the bare host, as before);
   * production always passes them.
   */
  captureFence?: {
    tracker: SessionEnqueueTracker;
    persistenceOutbox: PersistenceOutbox;
  };
  activeTurns: Map<string, string>;
  inflightCheckpointer: InflightCheckpointer;
  finishTurn: FinishTurn;
  superviseRestart: (kind: "host" | "sidecar") => Promise<void>;
  /**
   * Terminal identity, shared with the persistence pass. A terminal event for a
   * turn that no longer owns its session must not clear the current turn's state
   * in Agent Host or the renderer.
   */
  isStaleTerminalEvent: (envelope: AgentEventEnvelope) => boolean;
  isQuitting: () => boolean;
  dataDir: string;
  agentExtensions: AgentExtensionBridge;
  vendorOAuth: VendorOAuth;
  listRuntimeProviders: (includeDisabled?: boolean) => Promise<any[]>;
  modelsDevCatalog: ModelsDevCatalog;
  effectiveSubagentModelConfig: (...args: any[]) => any;
  browserHost: BrowserHost;
  plugins: PluginRuntime;
  sessionProjects: Map<string, string | null>;
  loadUserSkillBody: (
    id: string,
    projectPath: string | null,
  ) => Promise<LoadedSkillDocument | null>;
  activeUserSkills: (projectPath: string | undefined) => Promise<any[]>;
  disabledBuiltinSkills: () => Promise<string[]>;
  pluginActiveInProject: (pluginId: string, projectPath: string | null | undefined) => boolean;
  currentNetworkProxy: () => any;
};

/**
 * Hooks for the single announce+emit entry shared by the sidecar event path
 * and the locally-originated prompt path. The two paths persist at different
 * moments — the sidecar event path announces to the renderer first and then
 * enqueues its durable write, while a prompt's own user row must be durable
 * (through the admission fence) before it is announced — so the entry takes
 * one hook on each side of the emit instead of two implementations.
 */
export type AnnounceAndEmitOptions = {
  /**
   * Stamp the envelope coordinate onto `event.message` before persist/emit.
   * Only the prompt path sets this: that caller durable-appends the row
   * itself, so the persisted row must carry the coordinate. The sidecar
   * event path leaves it off; `persistAgentEvent` and the renderer derive
   * stamped rows from the envelope coordinate, exactly as before.
   */
  stampEventMessage?: boolean;
  /**
   * Runs after attach (and stamping) and before emit. May be async: the
   * entry awaits a returned promise before emitting, and stays synchronous
   * when the hook is synchronous.
   */
  persist?: (announced: AgentEventEnvelope) => void | Promise<void>;
  /** Runs after emit, e.g. to persist and replay a completed row. */
  afterEmit?: (announced: AgentEventEnvelope) => void;
};

export function createSidecarRuntime({
  runtimeState,
  steeringReplies,
  logger,
  sendToRenderer,
  persistAgentEvent,
  captureFence,
  activeTurns,
  inflightCheckpointer,
  finishTurn,
  isStaleTerminalEvent,
  superviseRestart,
  isQuitting,
  dataDir,
  agentExtensions,
  vendorOAuth,
  listRuntimeProviders,
  modelsDevCatalog,
  effectiveSubagentModelConfig,
  browserHost,
  plugins,
  sessionProjects,
  loadUserSkillBody,
  activeUserSkills,
  disabledBuiltinSkills,
  pluginActiveInProject,
  currentNetworkProxy,
}: SidecarRuntimeDependencies): {
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  /**
   * Wait until this session's already-received envelopes have run the
   * announce chain, so their `persistAgentEvent` enqueues are visible to the
   * capture fence's tracker.
   */
  drainSessionEvents: (sessionId: string) => Promise<void>;
  announceAndEmit: (
    envelope: AgentEventEnvelope,
    options?: AnnounceAndEmitOptions,
  ) => Promise<AgentEventEnvelope>;
  wireSidecar: (sidecar: AgentSidecar) => void;
  startSidecar: () => Promise<void>;
} {
  const emitAgentEvent = (envelope: AgentEventEnvelope) => {
    // A terminal event for a turn that no longer owns its session must not clear
    // the current turn's state in Agent Host or the renderer. Persistence is a
    // separate call, so dropping it here still archives it as history.
    if (isStaleTerminalEvent(envelope)) return;
    runtimeState.agentHostBridge?.ingest(envelope);
    sendToRenderer(IPC.event.agentMessage, envelope);
  };
  /**
   * Single-writer invariant: this process is the sole runtime instance owning
   * a session in a supported deployment (see the module head of
   * `@pi-desktop/shared`'s announcement-order), so its allocator coordinates
   * never race another writer on the same data directory.
   *
   * The one announce+emit entry: attach the allocator coordinate, run the
   * caller's pre-emit persistence hook when it has one, emit through
   * `emitAgentEvent` (so the stale-terminal check above applies to every
   * path exactly as before — it only ever fires for `agent_end`/`error`),
   * then run the post-emit hook. A synchronous pre-emit hook keeps the
   * whole sequence synchronous; only an async hook (the prompt path's
   * durable append) defers the emit behind its promise.
   */
  /** Per-session serial chain for envelopes deferred behind a by-id input
   * hydration lookup, so first-announcement order stays arrival order. */
  const inputHydrationChains = new Map<string, Promise<unknown>>();

  const announceAndEmitNow = async (
    envelope: AgentEventEnvelope,
    options?: AnnounceAndEmitOptions,
  ): Promise<AgentEventEnvelope> => {
    // On-demand input hydration: a frozen identity this process never
    // registered (restart, or the row fell out of the row cache) is looked
    // up by id in the host transcript BEFORE attach, never fabricated.
    const frozenInputId = envelope.contextInputId;
    if (
      frozenInputId &&
      announcementAllocator.isSeeded(envelope.sessionId) &&
      !announcementAllocator.hasInput(envelope.sessionId, frozenInputId)
    ) {
      const host = runtimeState.host;
      if (host) {
        try {
          await ensureAnnouncementInputHydrated(announcementAllocator, envelope.sessionId, frozenInputId, async (rowId) => {
            const detail = await host.call<{ session?: { messages?: AnnouncementHydrateRow[] } | null }>("session.get", {
              id: envelope.sessionId,
              messageAround: rowId,
              messageLimit: 20,
            });
            return { messages: detail?.session?.messages ?? [] };
          });
        } catch (error) {
          logger.app("runtime", "error", "announcement input hydration lookup failed; attach decides", {
            sessionId: envelope.sessionId,
            data: { contextInputId: frozenInputId, error: error instanceof Error ? error.message : String(error) },
          });
        }
      }
    }
    // `attach` throws when the envelope's frozen `contextInputId` names an
    // identity this process never stamped. On a seeded session that is a
    // producer contract violation, not a degradable condition: frame order
    // is seed → input echo stamp → generation freeze, so it propagates to
    // the caller instead of being masked by an anchorless envelope. The
    // one sanctioned degrade is the legacy unseeded entry (seed call
    // failed): log it and continue with the original unstamped envelope
    // (host-core's append fallback assigns a durable stamp; the causal
    // anchor is absent, never fabricated) so the turn itself still runs.
    let announced: AgentEventEnvelope;
    try {
      announced = announcementAllocator.attach(envelope);
    } catch (error) {
      if (announcementAllocator.isSeeded(envelope.sessionId)) throw error;
      logger.app("runtime", "error", "announcement allocator: unseeded session, envelope unstamped", {
        sessionId: envelope.sessionId,
        event: envelope.event.type,
        data: {
          contextInputId: envelope.contextInputId ?? null,
          error: error instanceof Error ? error.message : String(error),
        },
      });
      announced = envelope;
    }
    if (options?.stampEventMessage) {
      const event = announced.event;
      if (
        event.type === "message_start" ||
        event.type === "message_update" ||
        event.type === "message_end" ||
        event.type === "user_message_persisted"
      ) {
        announced = {
          ...announced,
          event: {
            ...event,
            message: tagMessageAnnounceOrder(event.message, announced),
          },
        };
      }
    }
    const persisted = options?.persist?.(announced);
    if (
      persisted &&
      typeof (persisted as Promise<void>).then === "function"
    ) {
      await persisted;
    }
    emitAgentEvent(announced);
    options?.afterEmit?.(announced);
    return announced;
  };
  /**
   * Serializing wrapper: an envelope whose frozen input needs a by-id
   * hydration lookup defers behind the session chain, and every later
   * envelope of that session queues behind it — first-announcement order
   * stays arrival order. Already-registered identities run synchronously.
   */
  const announceAndEmit = (
    envelope: AgentEventEnvelope,
    options?: AnnounceAndEmitOptions,
  ): Promise<AgentEventEnvelope> => {
    const frozenInputId = envelope.contextInputId;
    const previous = inputHydrationChains.get(envelope.sessionId);
    const needsHydration =
      frozenInputId &&
      announcementAllocator.isSeeded(envelope.sessionId) &&
      !announcementAllocator.hasInput(envelope.sessionId, frozenInputId) &&
      runtimeState.host;
    if (!previous && !needsHydration) return announceAndEmitNow(envelope, options);
    const run = (previous ?? Promise.resolve()).catch(() => undefined).then(() => announceAndEmitNow(envelope, options));
    const tracked = run.finally(() => {
      if (inputHydrationChains.get(envelope.sessionId) === tracked) {
        inputHydrationChains.delete(envelope.sessionId);
      }
    });
    inputHydrationChains.set(envelope.sessionId, tracked);
    return tracked;
  };
  /**
   * The announce chain is the order owner between a sidecar stdout event and
   * its persistence: an envelope deferred behind a hydration lookup queues
   * behind `inputHydrationChains`, and its `persistAgentEvent` (afterEmit)
   * runs only when that chain reaches it. A capture must wait for that chain
   * to drain before it snapshots the tracker, or an already-received event
   * whose enqueue has not started yet would read as "nothing queued". The
   * chain is per-session, so this never waits on another session's work.
   */
  const drainSessionEvents = async (sessionId: string): Promise<void> => {
    for (;;) {
      const pending = inputHydrationChains.get(sessionId);
      if (!pending) return;
      await pending.catch(() => undefined);
    }
  };
  /**
   * The host link this sidecar runs against: fenced for compaction captures
   * when the fence is wired, the bare host otherwise. Rebuilt per host
   * generation by both setHost call sites, so a restart keeps the fence.
   */
  const fencedHostLink = (host: NonNullable<RuntimeState["host"]>) =>
    captureFence
      ? wrapHostForCapture(host, {
          tracker: captureFence.tracker,
          persistenceOutbox: captureFence.persistenceOutbox,
          getHost: () => runtimeState.host,
          drainSessionEvents,
        })
      : host;
  /** Turns already settled by `failAnnounce`: only the first fault claims it. */
  const protocolFaultTurns = new Set<string>();
  /**
   * Natural error boundary for the fire-and-forget sidecar event path: an
   * envelope whose frozen input cannot be stamped fails BEFORE emit and
   * persist (attach throws first), so nothing was claimed saved. Settle
   * the turn as an observable error through the existing finalizer, stop
   * that exact turn's sidecar execution by identity, and fan out an
   * `error` envelope — never a silent drop. Nothing is awaited here: the
   * stopped run's terminal frames re-enter `announceAndEmit` on the same
   * per-session chain, so awaiting settlement would deadlock. The
   * `agent.abort` call is identity-checked in the sidecar and
   * `finishTurn` refuses a turn that no longer owns the session, so a
   * faulted child frame can never stop the parent's newer turn.
   */
  const failAnnounce = (envelope: AgentEventEnvelope, error: unknown): void => {
    const message = error instanceof Error ? error.message : String(error);
    const turnId = envelope.turnId ?? activeTurns.get(envelope.sessionId);
    const faultKey = turnId ? `${envelope.sessionId}:${turnId}` : undefined;
    logger.app("runtime", "error", "announcement stamping failed; turn settled as error, frame not persisted", {
      sessionId: envelope.sessionId,
      ...(turnId ? { turnId } : {}),
      event: envelope.event.type,
      data: {
        contextInputId: envelope.contextInputId ?? null,
        parentToolCallId: envelope.parentToolCallId ?? null,
        error: message,
      },
    });
    if (!turnId || !faultKey || protocolFaultTurns.has(faultKey)) return;
    if (isStaleTerminalEvent(envelope)) return;
    protocolFaultTurns.add(faultKey);
    void finishTurn(envelope.sessionId, "error", "ANNOUNCEMENT_PROTOCOL", { turnId }).catch(
      (finishError: unknown) => {
        logger.app("runtime", "warn", "protocol-fault turn finalization failed", {
          sessionId: envelope.sessionId,
          data: finishError instanceof Error ? finishError.message : String(finishError),
        });
      },
    );
    const sidecar = runtimeState.sidecar;
    if (sidecar) {
      void sidecar.call("agent.abort", { sessionId: envelope.sessionId, turnId }).catch((abortError: unknown) => {
        logger.app("runtime", "warn", "protocol-fault turn was not stopped in the agent sidecar", {
          sessionId: envelope.sessionId,
          data: abortError instanceof Error ? abortError.message : String(abortError),
        });
      });
    }
    emitAgentEvent({
      sessionId: envelope.sessionId,
      turnId,
      ts: envelope.ts,
      ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
      ...(envelope.nestedParentToolCallId ? { nestedParentToolCallId: envelope.nestedParentToolCallId } : {}),
      ...(envelope.agentName ? { agentName: envelope.agentName } : {}),
      event: {
        type: "error",
        error: { code: "ANNOUNCEMENT_PROTOCOL", message, retriable: false, traceId: "" },
      },
    });
  };
  /** Latest runtime-authoritative executing delegations per session (sidecar-crash-settlement). */
  const executingDelegations = new Map<string, Set<string>>();
  const activeToolCalls = new Map<
    string,
    {
      sessionId: string;
      toolCallId: string;
      toolName: string;
      startedAt: number;
      turnId?: string;
      parentToolCallId?: string;
      nestedParentToolCallId?: string;
      agentName?: string;
    }
  >();
  const toolKey = (sessionId: string, toolCallId: string) => `${sessionId}:${toolCallId}`;
  /**
   * A crashed turn whose session moved on can never finalize: the newer turn's
   * teardown is not this cleanup's to run, and the crashed turn's records must
   * not be left behind. The finalizer refuses the settlement for a turn that no
   * longer owns the session and drops exactly those records.
   */
  // The sidecar is dead, so this release path can never be reached while the
  // crashed sidecar's tail is unknown: callers pass the classified code down.
  const releaseCrashedTurn = (sessionId: string, crashedTurnId: string, errorCode: string) =>
    finishTurn(sessionId, "aborted", errorCode, {
      turnId: crashedTurnId,
    });

  /**
   * Unwind one session after the agent sidecar exited unexpectedly. Its own
   * function so the ownership re-check after each await is explicit: the session
   * can start a newer turn while this cleanup is suspended.
   */
  const settleCrashedSession = async (
    sessionId: string,
    crashedTurnId: string,
    // Classified by the caller from the dead sidecar's stderr tail: the
    // durable turn row names the real failure instead of an unrelated
    // plan-approval code (issue #1077).
    errorCode: string,
  ): Promise<void> => {
    // A newer turn may own the session by now; this cleanup is the old one's.
    // It must still not leave the crashed turn's records behind.
    if (activeTurns.get(sessionId) !== crashedTurnId) {
      await releaseCrashedTurn(sessionId, crashedTurnId, errorCode);
      return;
    }
    // No final row is coming from a dead sidecar: keep whatever the reply had
    // streamed so far as an aborted transcript row (D299).
    await inflightCheckpointer.flush(sessionId);
    // The flush awaits too, so a newer turn can have started and checkpointed
    // while it ran. `settle` discards the session's pending checkpoint outright,
    // so it is reached only for the turn that still owns the session, and it is
    // called synchronously right after this check: no await in between.
    if (activeTurns.get(sessionId) !== crashedTurnId) {
      await releaseCrashedTurn(sessionId, crashedTurnId, errorCode);
      return;
    }
    inflightCheckpointer.settle(sessionId);
    await finishTurn(sessionId, "aborted", errorCode, {
      recoverInflight: true,
      turnId: crashedTurnId,
    });
  };
  const wireSidecar = (s: AgentSidecar) => {

  s.onNotification((method, params) => {
    // A superseded instance's late frames must not resurrect execution
    // state the replacement has already settled.
    if (runtimeState.sidecar && runtimeState.sidecar !== s) return;
    if (method === "native.agent.event") {
      // Native AgentSession already persisted the event to its canonical Pi
      // JSONL. It owns neither the Desktop outbox nor Host queue/turn state.
      sendToRenderer(IPC.event.agentMessage, params as AgentEventEnvelope);
      return;
    }
    if (method === "agent.event") {
      const envelope = params as AgentEventEnvelope;
      const event = envelope.event;
      trackExecutingDelegations(executingDelegations, envelope);
      if (event.type === "tool_start") {
        activeToolCalls.set(toolKey(envelope.sessionId, event.toolCallId), {
          sessionId: envelope.sessionId,
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          startedAt: envelope.ts,
          turnId: envelope.turnId,
          parentToolCallId: envelope.parentToolCallId,
          nestedParentToolCallId: envelope.nestedParentToolCallId,
          agentName: envelope.agentName,
        });
      } else if (event.type === "tool_end") {
        const key = toolKey(envelope.sessionId, event.toolCallId);
        const started = activeToolCalls.get(key);
        activeToolCalls.delete(key);
        const result = summarizeToolResult(event.result);
        const resultCode =
          typeof result.errorCode === "string"
            ? result.errorCode
            : typeof result.code === "string"
              ? result.code
              : undefined;
        logger.app(
          "tool",
          event.isError ? "error" : "info",
          event.isError ? "tool execution failed" : "tool execution completed",
          {
            sessionId: envelope.sessionId,
            turnId: envelope.turnId ?? started?.turnId,
            toolCallId: event.toolCallId,
            parentToolCallId: started?.parentToolCallId,
            nestedParentToolCallId: started?.nestedParentToolCallId,
            agentName: started?.agentName,
            ...(resultCode ? { code: resultCode } : {}),
            data: {
              toolName: started?.toolName ?? "unknown",
              outcome: event.isError ? "error" : "success",
              durationMs: started
                ? Math.max(0, envelope.ts - started.startedAt)
                : undefined,
              result,
            },
          },
        );
      }
      // Announce through the shared entry: attach, emit, then persist and
      // replay a completed row — the order this path has always used. The
      // entry runs synchronously here because the post-emit hook is sync.
      void announceAndEmit(envelope, {
        afterEmit: (announced) => {
          const persistedMessage = persistAgentEvent(announced);
          if (persistedMessage) {
            // The renderer may have reloaded while a long-running tool was open.
            // Replay the completed row through the existing message_end contract so
            // it can append the row when the original tool_start is no longer in
            // the in-memory transcript.
            emitAgentEvent({
              ...announced,
              event: { type: "message_end", message: persistedMessage },
            } satisfies AgentEventEnvelope);
          }
        },
      }).catch((error: unknown) => failAnnounce(envelope, error));
    }
    if (method === "agent.diagnostic") {
      const diagnostic = params as {
        kind?: unknown;
        sessionId?: unknown;
        turnId?: unknown;
        requestId?: unknown;
        data?: unknown;
      };
      if (
        (diagnostic.kind === "compaction_failure" || diagnostic.kind === "compaction_shape") &&
        typeof diagnostic.sessionId === "string" &&
        typeof diagnostic.requestId === "string" &&
        diagnostic.data && typeof diagnostic.data === "object"
      ) {
        const isFailure = diagnostic.kind === "compaction_failure";
        logger.app(
          "session",
          isFailure ? "warn" : "info",
          isFailure ? "context compaction failed" : "context compaction request shape",
          {
            sessionId: diagnostic.sessionId,
            ...(typeof diagnostic.turnId === "string" ? { turnId: diagnostic.turnId } : {}),
            requestId: diagnostic.requestId,
            event: isFailure ? "session.compaction.failed" : "session.compaction.request_shape",
            data: diagnostic.data,
          },
        );
      }
      return;
    }
    // permissions.request reaches the renderer once, via wireHost; the
    // sidecar no longer relays it (agent-sidecar.setHost filters it out).
  });
  s.onExit(({ code, signal, intentional, stderrTail }) => {
    if (runtimeState.sidecar !== s) return;
    logger.flushChild("agent");
    const interruptedToolCalls = [...activeToolCalls.values()];
    activeToolCalls.clear();
    const executingSessions = takeExecutingDelegationSessions(executingDelegations);
    runtimeState.sidecar = null;
    steeringReplies.clear();
    if (intentional || isQuitting()) return;
    for (const tool of interruptedToolCalls) {
      logger.app("tool", "error", "tool execution interrupted", {
        sessionId: tool.sessionId,
        turnId: tool.turnId,
        toolCallId: tool.toolCallId,
        parentToolCallId: tool.parentToolCallId,
        nestedParentToolCallId: tool.nestedParentToolCallId,
        agentName: tool.agentName,
        data: {
          toolName: tool.toolName,
          outcome: "interrupted",
          durationMs: Math.max(0, Date.now() - tool.startedAt),
          reason: "agent_sidecar_exit",
          exitCode: code,
          signal,
        },
      });
    }
    // Classify the exit once, from the child's own stderr tail, and carry the
    // verdict into every settlement and log line below: a heap-exhaustion death
    // must not read as an unrelated plan-approval interruption (issue #1077).
    const crash = classifySidecarCrash(stderrTail);
    const crashErrorCode = sidecarCrashErrorCode(crash.kind);
    // A sidecar crash closes live approval waiters before the replacement
    // sidecar starts. This prevents an old renderer response from waking a
    // dead runtime and records the durable turn as interrupted.
    for (const sessionId of [...activeTurns.keys()]) {
      // Snapshot the turn this cleanup belongs to before the awaits below: the
      // session can start a new turn while this one is still unwinding, and a
      // late cleanup must not settle or abort that newer turn.
      const crashedTurnId = activeTurns.get(sessionId);
      if (!crashedTurnId) continue;
      void settleCrashedSession(sessionId, crashedTurnId, crashErrorCode).catch((error: unknown) => {
        // The crash handler cannot await this and the sidecar is already gone:
        // log the failure instead of leaving the rejection unhandled.
        logger.app("runtime", "warn", "crashed-turn settlement failed", {
          sessionId,
          data: String(error),
        });
      });
    }
    // Delegations executing without a root turn (an independent user
    // continuation) died with the sidecar too, but settleCrashedSession
    // cannot reach them: no turn row exists to abort. Reset each tracked
    // session to the authoritative empty status so no ghost execution
    // survives the restart; nothing durable is forged or deleted — the
    // leaf transcript and any unsettled delegate worktree stay as-is.
    for (const sessionId of executingSessions) {
      emitAgentEvent({
        sessionId,
        ts: Date.now(),
        event: { type: "status", status: emptyAgentStatus(sessionId) },
      } satisfies AgentEventEnvelope);
    }
    logger.app("runtime", "error", "agent sidecar exited unexpectedly", {
      data: {
        exitCode: code,
        signal,
        stderrTail,
        crashKind: crash.kind,
        ...(crash.marker ? { crashMarker: crash.marker } : {}),
      },
    });
    sendToRenderer(IPC.event.hostStatus, {
      ok: false,
      component: "sidecar",
      restarting: true,
    });
    void superviseRestart("sidecar");
  });
  };
  const startSidecar = async (): Promise<void> => {

  const s = new AgentSidecar((text) => logger.child("agent", text));
  wireSidecar(s);
  // The directory a session's file tools work in: its isolated worktree
  // (ADR 0329), resolved by host-core from its own registry, or its project.
  const sessionFileRoot = async (sessionId: string): Promise<string | null> => {
    const host = runtimeState.host;
    if (!host) return null;
    const res = await host.call<{
      session: { projectPath?: string; worktree?: unknown } | null;
    }>("session.get", { id: sessionId });
    if (res?.session?.worktree) {
      const location = await host.call<{ path?: string }>("worktree.location", { sessionId });
      return location.path?.trim() || null;
    }
    return res?.session?.projectPath?.trim() || null;
  };
  s.setProjectInstructionResolver(async ({ sessionId, projectPath, path }) => {
    // The root is registered by Electron main from the host-owned session
    // record. The sidecar can provide a target path, never an arbitrary root.
    const instructions = projectPath?.startsWith("remote-project:")
      ? await loadInstructionChain(undefined) : await loadInstructionChain(projectPath, path);
    if (!projectPath || !runtimeState.host) return instructions;
    // An isolated session registers its worktree as the root (ADR 0329); the
    // group context stays keyed by the session's project, and the group's
    // other roots are not advertised inside the worktree.
    const project = sessionProjects.get(sessionId) ?? projectPath;
    const isolated = project !== projectPath;
    try {
      const result = await runtimeState.host.call<{
        context?: {
          roots?: Array<{ path?: string }>;
          instructions?: string;
        } | null;
      }>("project.group.context", { path: project });
      const roots = result.context?.roots ?? [];
      const rootGuide = !isolated && roots.length > 1
        ? [
            `Primary root: ${roots[0]?.path ?? projectPath}`,
            ...roots.slice(1).map((root) => `Additional root: ${root.path ?? ""}`),
            "Use an absolute path when reading or editing an additional root.",
          ].join("\n")
        : "";
      const groupInstructions = result.context?.instructions?.trim();
      if (!rootGuide && !groupInstructions) return instructions;
      return {
        entries: [
          ...(instructions?.entries ?? []),
          ...(rootGuide
            ? [{ source: "ChatGPT Project folders", content: rootGuide }]
            : []),
          ...(groupInstructions
            ? [{ source: "ChatGPT Project instructions", content: groupInstructions }]
            : []),
        ],
      };
    } catch {
      return instructions;
    }
  });
    // Request auth for a vendor account (ADR 0098). The sidecar names a provider
  // row it was launched with; main resolves that row's account and returns a
  // short-lived `ModelAuth`. The refresh token never crosses this boundary.
  s.setTrustedExtensionBridge({
    publishCommands: (params) =>
      agentExtensions.publishCommands(
        String(params.sessionId ?? ""),
        Array.isArray(params.commands) ? (params.commands as any[]) : [],
      ),
    publishDiagnostics: (params) =>
      agentExtensions.publishDiagnostics(
        String(params.sessionId ?? ""),
        Array.isArray(params.diagnostics) ? (params.diagnostics as any[]) : [],
        Array.isArray(params.reports) ? (params.reports as any[]) : [],
      ),
    requestUi: (params) => agentExtensions.requestUi(params as any),
    configureModel: async (params) => {
      if (!runtimeState.host) throw new Error("host unavailable");
      const sessionId = String(params.sessionId ?? "").trim();
      const result = await runtimeState.host.call<{ session?: {
        providerId?: string;
        modelId?: string;
        thinkingLevel?: string;
      } | null }>("session.configure", {
        id: sessionId,
        mode: String(params.mode ?? "agent"),
        providerId: String(params.providerId ?? ""),
        modelId: String(params.modelId ?? ""),
        thinkingLevel: typeof params.thinkingLevel === "string" ? params.thinkingLevel : undefined,
      });
      if (result.session) {
        plugins.broadcastEvent("session:modelChanged", [{
          sessionId,
          modelKey: result.session.providerId && result.session.modelId
            ? `${result.session.providerId}/${result.session.modelId}`
            : null,
          thinkingLevel: result.session.thinkingLevel,
        }]);
      }
      return { ok: Boolean(result.session), session: result.session ?? null };
    },
    queuePush: async (params) => {
      if (!runtimeState.agentHostBridge) throw new Error("agent host unavailable");
      return runtimeState.agentHostBridge.queue.push({
        sessionId: String(params.sessionId ?? ""),
        content: String(params.content ?? ""),
        ...(typeof params.idempotencyKey === "string" ? { idempotencyKey: params.idempotencyKey } : {}),
      });
    },
    queuePrioritize: async (params) => {
      if (!runtimeState.agentHostBridge) throw new Error("agent host unavailable");
      await runtimeState.agentHostBridge.queue.prioritize(String(params.id ?? ""));
      return { ok: true };
    },
  });
  s.setVendorAuthResolver(async ({ providerId }) =>
    vendorOAuth.resolveAuth(providerId),
  );
  s.setSubagentModelResolver(async (key: string) => {
    const slash = key.indexOf("/");
    if (slash < 1) throw new Error("invalid model key");
    const providerPart = key.slice(0, slash);
    const modelId = key.slice(slash + 1);
    if (!modelId) throw new Error("empty model id");

    const allProviders = await listRuntimeProviders(false);
    const provider = findSubagentProviderSource(providerPart, allProviders);
    if (!provider) {
      throw new Error(subagentProviderLookupError(providerPart, allProviders));
    }

    // Check if the model has availableForSubagents enabled
    const binding = provider.models?.find(
      (m: any) => m.id === modelId || m.id.toLowerCase() === modelId.toLowerCase(),
    );
    if (!binding?.availableForSubagents) {
      throw new Error(
        `model "${modelId}" on provider "${provider.name}" is not enabled for delegation`,
      );
    }

    const isVendorAccount = provider.authKind === OAUTH_AUTH_KIND;
    let apiKey = "";
    if (!isVendorAccount && provider.authKind !== "none") {
      const secret = await runtimeState.host!.call<{ value?: string }>(
        "providers.getSecret",
        { id: provider.id },
      );
      apiKey = secret?.value ?? "";
      if (!apiKey) throw new Error(`provider "${provider.name}" has no API key`);
    }

    await modelsDevCatalog.ensureLoaded();
    modelsDevCatalog.configureAccount(provider);
    let catalogModelConfig: Parameters<typeof modelConfigWithBinding>[0];
    if (isVendorAccount) {
      const vendorBinding = await vendorOAuth.bindingFor(provider.id, modelId);
      if (!vendorBinding) throw new Error(`vendor "${provider.name}" does not offer "${modelId}"`);
      catalogModelConfig =
        vendorBinding.modelConfig ?? catalogModelConfigFor(modelsDevCatalog, {
          providerId: provider.id,
          vendorKey: provider.vendorKey,
          baseUrl: vendorBinding.baseUrl ?? provider.baseUrl,
          apiStyle: vendorBinding.apiStyle ?? provider.apiStyle,
          modelId,
        });
    } else {
      catalogModelConfig = catalogModelConfigFor(modelsDevCatalog, {
        providerId: provider.id,
        vendorKey: provider.vendorKey,
        baseUrl: provider.baseUrl,
        apiStyle: provider.apiStyle,
        modelId,
      });
    }
    const { modelConfig, capabilities } = effectiveSubagentModelConfig(
      provider,
      modelId,
      catalogModelConfig,
    );

    return {
      id: provider.id,
      name: provider.name,
      ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}),
      modelId,
      apiKey,
      ...(provider.authKind ? { authKind: provider.authKind } : {}),
      ...(provider.apiStyle ? { apiStyle: provider.apiStyle } : {}),
      supportsReasoning: capabilities.supportsReasoning,
      supportedThinkingLevels: [...capabilities.supportedThinkingLevels],
      ...(modelConfig ? { modelConfig } : {}),
    };
  });
  // Agent-driven work panel preview (D100): open a workspace HTML file in
  // the embedded browser; live reload keeps it current through later edits.
  s.setLocalTool("GenerateImages", createImageGenerationTool({
    dataDir,
    getHost: () => runtimeState.host,
    resolveAuth: providerId => vendorOAuth.resolveAuth(providerId),
    resolveImageModel: async (provider, modelId) => {
      await modelsDevCatalog.ensureLoaded();
      return modelsDevCatalog.findModelOfType("image", {
        providerId: provider.id, vendorKey: provider.vendorKey, baseUrl: provider.baseUrl, modelId,
      });
    },
    // Fake-IP tolerance belongs to the network policy, not to the proxy switch.
    allowFakeIp: () => relaxedNetworkPolicyEnabled(),
  }));
  s.setLocalTool("BrowserPreview", async ({ args, sessionId }) => {
    const raw = String((args as { path?: unknown })?.path ?? "").trim();
    if (!raw) {
      return {
        ok: false,
        isError: true,
        content: "BrowserPreview: `path` is required.",
      };
    }
    let roots: readonly string[];
    try {
      roots = await browserHost.getFileRoots(sessionId);
    } catch (error) {
      return {
        ok: false,
        isError: true,
        content: `BrowserPreview: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const file = roots.map((root) => resolveLocalFile(raw, root)).find((path) => path !== null);
    if (!file) {
      return {
        ok: false,
        isError: true,
        content: `BrowserPreview: "${raw}" does not resolve to an existing file inside this session's project or scratch directory.`,
      };
    }
    const preview = await browserHost.previewFile();
    if (!preview.ok) {
      return {
        ok: false,
        isError: true,
        content: preview.content,
      };
    }
    sendToRenderer(IPC.event.browserPreview, {
      sessionId,
      path: file,
    });
    return {
      ok: true,
      content: `Opened ${raw} in the Browser panel, reusing the tab when the page is already previewing. Live reload updates the page when the file or sibling assets change.`,
    };
  });
  // Plugin skills (D174): the model loads a declared skill document by id.
  // Served in main because the plugin runtime — and the plugin directories —
  // live here, not in host-core.
  s.setLocalTool("Skill", async ({ args, sessionId }) => {
    const id = String((args as { id?: unknown })?.id ?? "").trim();
    if (!id) {
      return {
        ok: false,
        isError: true,
        content: "Skill: `id` is required. Use an id from the Skills section.",
      };
    }
    const projectPath = sessionProjects.get(sessionId) ?? null;
    try {
      await assertBuiltinSkillEnabled(id, disabledBuiltinSkills);
      // Bundled skills answer first; they are not owned by any plugin. A user
      // skill is looked up next, and only then a plugin's — the ids cannot
      // collide, since a plugin skill id always carries a `<pluginId>/` prefix.
      const skill: LoadedSkillDocument =
        loadBuiltinSkillBody(id) ??
        (await loadUserSkillBody(id, projectPath)) ??
        plugins.loadSkillBody(id);
      return {
        ok: true,
        content: formatSkillToolContent(skill),
      };
    } catch (error) {
      const userIds = (await activeUserSkills(projectPath ?? undefined)).map(
        (skill) => skill.id,
      );
      const pluginIds = plugins
        .getSkills()
        .filter((skill) => pluginActiveInProject(skill.pluginId, projectPath))
        .map((skill) => skill.id);
      const available = [...userIds, ...pluginIds].join(", ");
      return {
        ok: false,
        isError: true,
        content: `Skill: ${error instanceof Error ? error.message : String(error)}.${
          available ? ` Available skills: ${available}.` : ""
        }`,
      };
    }
  });
  // Plugin authoring (D171): scaffold, validate and package a plugin without
  // leaving the session. Paths stay inside the open workspace.
  registerPluginDevTools(s, {
    resolveWorkspace: async (sessionId) => {
      try {
        return await sessionFileRoot(sessionId);
      } catch {
        return null;
      }
    },
    registerDevPlugin: async (path) => {
      if (!runtimeState.host) throw new Error("host unavailable");
      const loaded = await runtimeState.host.call<{ plugin?: { permissions?: string[] } }>(
        "plugins.loadDev",
        { path },
      );
      return loaded.plugin?.permissions ?? [];
    },
    loadPlugin: async (path, permissions) => {
      const manifest = await plugins.loadFromPath(path, permissions ?? [], {
        development: true,
      });
      plugins.watchDevPlugin(manifest.id);
      for (const toast of plugins.drainToasts()) {
        sendToRenderer(IPC.event.toast, { message: toast });
      }
      sendToRenderer(IPC.event.pluginChanged,{ reason: "scaffold" });
    },
  });
  runtimeState.sidecar = s;
  if (runtimeState.host) s.setHost(fencedHostLink(runtimeState.host));
  await s.call("sidecar.configure", {
    hostBinary: runtimeState.host?.binaryPath,
    dataDir,
    networkProxy: currentNetworkProxy(),
    systemProxyRelayUrl: currentSystemProxyRelayUrl(),
  });
  logger.app("runtime", "info", "agent sidecar configured");
  };
  return { emitAgentEvent, announceAndEmit, drainSessionEvents, wireSidecar, startSidecar };
}
