import { expandMcpInvocation } from "../composer-mcp";
import { IPC, ErrorCodes, compactionRecordId, findSkillMentions, isRpcTimeoutError, type AgentContinueSubagentRequest, type AgentContinueSubagentResponse, type AgentEventEnvelope, type AgentPromptRequest, type AgentSteerRequest, type AgentSteerSubagentRequest, type AgentSteerSubagentResponse, type UiMessage, type AgentQueuePushRequest, type AgentStopRequest, type AgentStopSubagentsRequest, type AskToolResolution, type MessageUsage, type PendingInteractiveRequests, type VoiceOrigin } from "@pi-desktop/shared";
import type { FinishTurn } from "../runtime/plans";
import { expandSlashInvocation, type ComposerTemplate } from "@pi-desktop/agent-runtime";
import {
  assembleTurnPrompt,
  durableUserMessageId,
  preparePromptAttachments,
  prepareSubagentPromptAttachments,
  promptContentForModel,
  type PreparedPromptAttachment,
  type PreparedSubagentAttachment,
} from "../prompt-attachments";
import { resolveSessionReferences } from "../session-references";
import { resolveSessionMessageInput, taskFlowCheckpointId } from "@pi-desktop/host-runtime";
import type { AgentExtensionBridge } from "../agent-extensions";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { ComposerCommandService } from "./composer-ipc";
import type { IpcRegistrar } from "./types";
import type { NativePiAgentPrompt } from "../runtime/primary-agent-launch";

export type AgentIpcDependencies = {
  registrar: IpcRegistrar;
  getHost: () => HostProcess | null;
  getSidecar: () => AgentSidecar | null;
  getAgentHostBridge: () => AgentHostBridge | null;
  logger: Pick<Logger, "app">;
  agentExtensions: AgentExtensionBridge;
  cancelSessionTools: (sessionId: string, reason?: string) => void;
  persistenceOutbox: PersistenceOutbox;
  dataDir: string;
  activeTurns: Map<string, string>;
  /** Whether the named turn can still start or steer host work. */
  isTurnDispatchable: (sessionId: string, turnId: string | null | undefined) => boolean;
  activeTurnUsages: Map<string, MessageUsage>;
  resolveAgentRuntimeLaunch: (...args: any[]) => Promise<any>;
  acquireSessionOperation: (sessionId: string) => Promise<() => void>;
  finishTurn: FinishTurn;
  /**
   * Record a cancellation before the cancel request is issued, so a terminal
   * event arriving while it is in flight cannot restate the abort as a
   * completion. A session without a live turn locks nothing.
   */
  lockAbortReason: (sessionId: string, turnId: string | null | undefined) => void;
  emitAgentEvent: (envelope: AgentEventEnvelope) => void;
  setNotificationViewingSessionId: (sessionId: string | null) => void;
  optionalWorkspaceRoot: () => Promise<string | null>;
  composerCommandService: Pick<ComposerCommandService, "buildComposerCommands">;
  loadComposerTemplatesCached: (root: string | null) => Promise<ComposerTemplate[]>;
  /**
   * Resolve the persona for a continued native (imported pi) session. A
   * native session has no Desktop row, so the caller passes the configured
   * default and the resolver answers with the global catalog's definition or
   * the explicit builtin product prompt — persona only: additive
   * `APPEND_SYSTEM.md` belongs to the host adapter, which resolves it from the
   * session's validated cwd. Kept as a dependency so the prompt IPC path never
   * reaches the filesystem or the pi SDK for a persona.
   */
  resolveNativeAgentPrompt: (configuredAgentId?: string) => Promise<NativePiAgentPrompt>;
};

/**
 * Refuse a new turn while this session's already-queued transcript appends have
 * not reached a final disposition.
 *
 * Assistant and tool rows reach the Host through the persistence outbox, while
 * a prompt's own user row is appended directly under a freshly opened turn.
 * When the outbox is paused — host restarting, a head in bounded retry — that
 * direct append used to overtake the previous turn's queued rows and write
 * them into the transcript after the user's next message. Wait for this
 * session's queued appends instead, and refuse the prompt when they have not
 * reached a final disposition: a prompt that cannot be ordered is refused
 * rather than stored in the wrong position. The fence is session-scoped, so an
 * unrelated conversation's queue neither blocks this prompt nor is appended
 * twice. A quarantined append is a real durable failure and is reported as
 * itself, not as "still saving".
 *
 * It runs at two checkpoints. The preflight runs before any turn exists, so a
 * backlog that is already visible refuses without leaving an orphaned running
 * turn. The admission checkpoint runs immediately before the direct user
 * append, because an older turn can still queue its last row while this
 * prompt awaits launch setup and `session.beginTurn`; a successful beginTurn
 * means the Host settled that older turn, so a row queued by now is its tail
 * and must be written ahead of this prompt's user row.
 */
async function assertSessionPersistenceReady(
  persistenceOutbox: PersistenceOutbox,
  logger: Pick<Logger, "app">,
  sessionId: string,
  getHost: () => HostProcess | null,
  stage: "preflight" | "admission",
): Promise<void> {
  const durability = await persistenceOutbox.waitForSession(sessionId, getHost);
  if (durability.failed > 0) {
    logger.app("persistence", "error", "queued transcript appends were quarantined; new turn refused", {
      sessionId,
      data: {
        failed: durability.failed,
        recovery: "session-message-outbox.dead-letter.json",
        stage,
      },
    });
    throw Object.assign(
      new Error("Queued transcript appends were refused by the host and quarantined"),
      { errorCode: ErrorCodes.PERSISTENCE_QUARANTINED },
    );
  }
  if (durability.remaining > 0) {
    logger.app("persistence", "warn", "queued transcript appends are not written; new turn refused", {
      sessionId,
      data: { pending: durability.remaining, paused: durability.paused, stage },
    });
    throw Object.assign(
      new Error("Queued transcript appends for this session have not been written yet"),
      { errorCode: ErrorCodes.PERSISTENCE_BACKLOG },
    );
  }
}

function rejectNativeAgentOperation(sessionId: string): void {
  if (sessionId.startsWith("native-pi:")) {
    throw Object.assign(new Error("Operation is unsupported for native Pi sessions"), { errorCode: "NATIVE_PI_UNSUPPORTED" });
  }
}

function parseVoiceOrigin(value: unknown): VoiceOrigin | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw Object.assign(new Error("voiceOrigin is invalid"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  const origin = value as Record<string, unknown>;
  const keys = Object.keys(origin);
  if (
    keys.length !== 2 ||
    !keys.includes("callId") ||
    !keys.includes("operationId") ||
    typeof origin.callId !== "string" || !origin.callId.trim() || origin.callId.length > 128 ||
    typeof origin.operationId !== "string" || !origin.operationId.trim() || origin.operationId.length > 128
  ) {
    throw Object.assign(new Error("voiceOrigin is invalid"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
  }
  return { callId: origin.callId, operationId: origin.operationId };
}

/** Register prompt, agent lifecycle, queue, approval and plan channels. */
export function registerAgentIpc({
  registrar,
  getHost,
  getSidecar,
  getAgentHostBridge,
  logger,
  agentExtensions,
  cancelSessionTools,
  persistenceOutbox,
  dataDir,
  activeTurns,
  isTurnDispatchable,
  activeTurnUsages,
  resolveAgentRuntimeLaunch,
  acquireSessionOperation,
  finishTurn,
  lockAbortReason,
  emitAgentEvent,
  setNotificationViewingSessionId,
  optionalWorkspaceRoot,
  composerCommandService,
  loadComposerTemplatesCached,
  resolveNativeAgentPrompt,
}: AgentIpcDependencies): void {
  let host: HostProcess | null = null;
  let sidecar: AgentSidecar | null = null;
  let agentHostBridge: AgentHostBridge | null = null;
  const handle = (channel: string, fn: (...args: any[]) => Promise<any>) => {
    registrar.handle(channel, async (...args) => {
      host = getHost();
      sidecar = getSidecar();
      agentHostBridge = getAgentHostBridge();
      return fn(...args);
    });
  };
  /**
   * The session's project root: one of the roots a child input may name.
   *
   * A remote workspace has no local root, so its paths stay confined to the
   * session scratch and the content-addressed attachments directory.
   */
  const childAttachmentProjectPath = async (sessionId: string): Promise<string | undefined> => {
    if (!host) return undefined;
    const detail = await host.call<{
      session?: { projectPath?: string; remoteWorkspace?: unknown };
    }>("session.get", { id: sessionId, messageLimit: 1 });
    const session = detail?.session;
    if (!session || session.remoteWorkspace) return undefined;
    const projectPath = typeof session.projectPath === "string" ? session.projectPath.trim() : "";
    return projectPath || undefined;
  };
  /** Image blocks for one child dispatch, built from the prepared bytes. */
  const childInputImages = (prepared: PreparedSubagentAttachment[]) =>
    prepared.map((attachment) => ({
      type: "image" as const,
      data: attachment.data,
      mimeType: attachment.message.mimeType ?? "image/png",
    }));
  handle(IPC.invoke.agentSteer, async (req: AgentSteerRequest) => {
    if (!host || !sidecar) throw new Error("backend unavailable");
    if (
      !req?.sessionId || typeof req.content !== "string" || !req.expectedTurnId ||
      (!req.content.trim() && !req.attachments?.length)
    ) {
      throw Object.assign(new Error("Steering input and expectedTurnId required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    // A steering input belongs to the turn it names: it is refused once that
    // turn was cancelled, has started finalizing, or no longer owns the session.
    if (!isTurnDispatchable(req.sessionId, req.expectedTurnId)) {
      throw Object.assign(new Error("The target turn has ended"), {
        errorCode: ErrorCodes.TURN_NOT_FOUND,
      });
    }
    const context = await sidecar.call<{ projectPath?: string; remoteWorkspace?: unknown }>(
      "agent.steeringContext", { sessionId: req.sessionId, expectedTurnId: req.expectedTurnId },
    );
    const localProjectPath = context.remoteWorkspace ? undefined : context.projectPath;
    const mcpExpansion = /^\/mcp:\S/.test(req.content)
      ? expandMcpInvocation(
          req.content,
          await composerCommandService.buildComposerCommands(localProjectPath ?? null),
          Boolean(req.attachments?.length),
        )
      : null;
    // The inline text the user's draft carried decides both what the message
    // shows and where each image block sits in the prompt.
    const steerContent = mcpExpansion?.expanded ?? req.content;
    const prepared = await preparePromptAttachments(
      dataDir, req.sessionId, localProjectPath, req.attachments ?? [],
      steerContent,
    );
    const session = await host.call<{ session?: { messages?: UiMessage[] } }>("session.get", {
      id: req.sessionId, messageLimit: 1,
    });
    const message: UiMessage = {
      id: durableUserMessageId(req.messageId, session.session?.messages ?? []),
      role: "user",
      content: steerContent,
      ...(mcpExpansion ? { command: mcpExpansion.command } : {}),
      status: "complete",
      createdAt: new Date().toISOString(),
      steering: true,
      ...(prepared.length ? { attachments: prepared.map((attachment) => attachment.message) } : {}),
      ...(voiceOrigin ? { voiceOrigin } : {}),
    };
    // The prompt the model receives: an auto-pasted text travels as its own
    // words, while the durable steering row above keeps the compact chip text.
    const steerModelContent = await promptContentForModel(
      dataDir,
      req.sessionId,
      steerContent,
      prepared,
    );
    // A steer carries the renderer's send-time model selection. When it
    // differs from the persisted session, resolve the full provider binding
    // (provider/model/auth/transport/thinking) so the running turn's next
    // provider request uses the newly selected binding. This never creates a
    // Host queue row and never changes queue configuration: the explicit
    // queue path and the queued next turn still follow the persisted
    // selection. A binding that cannot be resolved refuses this steer: the
    // message must never reach the running turn under the wrong binding.
    let steerBindingParams: { provider?: unknown; thinkingLevel?: unknown } | undefined;
    const steerSelection = req.modelSelection;
    if (
      steerSelection &&
      (steerSelection.providerId !== undefined ||
        steerSelection.modelId !== undefined ||
        steerSelection.thinkingLevel !== undefined)
    ) {
      try {
        const persistedSession = session.session as unknown as {
          providerId?: string;
          modelId?: string;
          thinkingLevel?: unknown;
        } | undefined;
        const differs =
          (steerSelection.providerId !== undefined && steerSelection.providerId !== persistedSession?.providerId) ||
          (steerSelection.modelId !== undefined && steerSelection.modelId !== persistedSession?.modelId) ||
          (steerSelection.thinkingLevel !== undefined && steerSelection.thinkingLevel !== persistedSession?.thinkingLevel);
        if (differs && persistedSession?.providerId && persistedSession?.modelId) {
          const settings = await host.call<any>("settings.get");
          const launch = await resolveAgentRuntimeLaunch(req.sessionId, session.session, settings, {
            ...(steerSelection.providerId !== undefined ? { providerId: steerSelection.providerId } : {}),
            ...(steerSelection.modelId !== undefined ? { modelId: steerSelection.modelId } : {}),
            ...(steerSelection.thinkingLevel !== undefined ? { thinkingLevel: steerSelection.thinkingLevel } : {}),
          });
          steerBindingParams = {
            provider: launch.sidecarParams.provider,
            thinkingLevel: launch.sidecarParams.thinkingLevel,
          };
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        logger.app("session", "warn", "steer model binding resolution failed; refusing steer", {
          sessionId: req.sessionId,
          data: reason,
        });
        // Fail closed: the running turn must never answer a message the user
        // addressed to a binding that could not be resolved. Refuse before
        // the sidecar takes the message, so nothing is injected into the
        // turn and the renderer keeps the draft via its undelivered path.
        throw Object.assign(
          new Error(`The selected model could not be used (${reason}); the message was not sent.`),
          { errorCode: ErrorCodes.MODEL_NOT_CONFIGURED },
        );
      }
    }
    // Revalidate inside the runtime after all file/host IO. A stale target must
    // never turn into a normal prompt or alter the next turn's configuration.
    return sidecar.call<{ accepted: boolean; turnId: string }>("agent.steer", {
      sessionId: req.sessionId, expectedTurnId: req.expectedTurnId, message,
      content: steerModelContent,
      ...(mcpExpansion ? { mcpServerIds: mcpExpansion.mcpServerIds, mcpToolNames: mcpExpansion.mcpToolNames } : {}),
      ...(steerBindingParams ?? {}),
      attachments: prepared.filter((attachment) => attachment.inlineData).map((attachment) => ({
        path: attachment.message.ref, name: attachment.message.name, kind: attachment.message.kind,
        mimeType: attachment.message.mimeType, size: attachment.message.size, data: attachment.inlineData,
        ...(attachment.message.inlinePath ? { inlinePath: attachment.message.inlinePath } : {}),
      })),
    });
  });

  handle(IPC.invoke.agentSteerSubagent, async (req: AgentSteerSubagentRequest) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    rejectNativeAgentOperation(req.sessionId);
    // An image-only steer is valid: the user attached a picture and wrote
    // nothing, and the child still has to receive it.
    const requested = Array.isArray(req?.attachments) ? req.attachments : [];
    if (
      !req?.sessionId || typeof req.delegationId !== "string" || !req.delegationId.trim() ||
      typeof req.content !== "string" ||
      (!req.content.trim() && requested.length === 0)
    ) {
      throw Object.assign(new Error("delegationId and content required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    // Only the delegation identifier is structurally bounded. Steer text is
    // freeform child input: the child's own context window is the real limit,
    // not an arbitrary transport byte count.
    if (req.delegationId.length > 128) {
      throw Object.assign(new Error("steerSubagent payload out of bounds"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const expectedTurnId =
      typeof req.expectedTurnId === "string" && req.expectedTurnId.trim()
        ? req.expectedTurnId.trim()
        : undefined;
    // The child's own liveness is the gate, revalidated by the sidecar after
    // dispatch. `expectedTurnId` is informational: an ended parent turn must
    // not block communicating with a child that is still working.
    // Resolve the child's own images against the session roots. This host does
    // not ask what the child model's capability metadata claims: every image is
    // inlined for the child endpoint, and a refusal is a provider error rather
    // than a silent text-only steer.
    const prepared = await prepareSubagentPromptAttachments(
      dataDir,
      req.sessionId,
      await childAttachmentProjectPath(req.sessionId),
      requested,
      req.content,
    );
    // The file IO above awaited: the sidecar still revalidates the live child
    // before steering, so a run that settled meanwhile is refused there.
    // The echo row keeps refs only; the base64 travels in `images` for this
    // dispatch and never reaches the transcript or a log line.
    return sidecar.call<AgentSteerSubagentResponse>("agent.steerSubagent", {
      sessionId: req.sessionId,
      delegationId: req.delegationId.trim(),
      ...(expectedTurnId ? { expectedTurnId } : {}),
      content: req.content,
      ...(prepared.length
        ? {
            images: childInputImages(prepared),
            attachments: prepared.map((attachment) => attachment.message),
          }
        : {}),
      ...(typeof req.messageId === "string" && req.messageId.trim() ? { messageId: req.messageId.trim() } : {}),
    });
  });

  handle(IPC.invoke.agentContinueSubagent, async (req: AgentContinueSubagentRequest) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    rejectNativeAgentOperation(req.sessionId);
    const delegationId = typeof req.delegationId === "string" ? req.delegationId.trim() : "";
    const content = typeof req.content === "string" ? req.content : "";
    const expectedTurnId = typeof req.expectedTurnId === "string" && req.expectedTurnId.trim()
      ? req.expectedTurnId.trim()
      : undefined;
    const requested = Array.isArray(req?.attachments) ? req.attachments : [];
    const messageId = typeof req.messageId === "string" && req.messageId.trim()
      ? req.messageId.trim()
      : undefined;
    // An image-only continuation is valid; requiring text would drop the user's
    // picture instead of continuing the chain from it.
    if (!req?.sessionId || !delegationId || (!content.trim() && requested.length === 0)) {
      throw Object.assign(new Error("delegationId and content required"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    if (delegationId.length > 128 || (expectedTurnId && expectedTurnId.length > 128)) {
      throw Object.assign(new Error("continueSubagent payload out of bounds"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    // Resolve the continuation's own images against the session roots before
    // any turn accounting: an input this host cannot deliver is refused here
    // rather than turned into a text-only continuation. The child endpoint is
    // the authority on what it accepts, never the model's capability label.
    const prepared = await prepareSubagentPromptAttachments(
      dataDir,
      req.sessionId,
      await childAttachmentProjectPath(req.sessionId),
      requested,
      content,
    );
    // Refs for the echoed child row, bytes for this dispatch only.
    const childImages = prepared.length
      ? {
          images: childInputImages(prepared),
          attachments: prepared.map((attachment) => attachment.message),
        }
      : {};
    // Serial admission with prompts, but no durable turn is opened: between
    // parent turns the child is an ordinary independent run, so the user's
    // followup never makes the next main prompt busy.
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
      const active = activeTurns.get(req.sessionId);
      if (active) {
        // A live parent turn: the sidecar decides from the child's own spawn
        // whether the run reports back to it. `expectedTurnId` is
        // informational — a stale one never rejects the user's intervention.
        return await sidecar.call<AgentContinueSubagentResponse>("agent.continueSubagent", {
          sessionId: req.sessionId,
          delegationId,
          ...(expectedTurnId ? { expectedTurnId } : {}),
          content,
          ...childImages,
          ...(messageId ? { messageId } : {}),
        });
      }
      if (!host) throw new Error("host unavailable");
      // Idle path: carry the normal launch preparation so a restarted sidecar
      // can hydrate an idle runtime from the persisted transcript/chain. No
      // parent prompt and no parent turn run here; the payload only binds the
      // same model, permissions and workspace the next prompt would use.
      const settings = await host.call<any>("settings.get");
      const detail = await host.call<{ session?: any }>("session.get", {
        id: req.sessionId,
        messageLimit: 1,
      });
      if (!detail.session) {
        throw Object.assign(new Error("Session not found"), {
          errorCode: ErrorCodes.NOT_FOUND,
        });
      }
      const launch = await resolveAgentRuntimeLaunch(
        req.sessionId,
        detail.session,
        settings,
      );
      sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);
      return await sidecar.call<AgentContinueSubagentResponse>("agent.continueSubagent", {
        ...launch.sidecarParams,
        sessionId: req.sessionId,
        delegationId,
        ...(expectedTurnId ? { expectedTurnId } : {}),
        content,
        ...childImages,
        ...(messageId ? { messageId } : {}),
      });
    } finally {
      releaseSessionOperation();
    }
  });

  handle(IPC.invoke.agentPrompt, async (req: AgentPromptRequest) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    const voiceOrigin = parseVoiceOrigin(req.voiceOrigin);
    if (req.sessionId.startsWith("native-pi:")) {
      // Desktop-managed MCP servers are not installed in native Pi sessions.
      if (/^\/mcp:\S/.test(req.content)) expandMcpInvocation(req.content, []);
      if (voiceOrigin) {
        throw Object.assign(new Error("Live Voice work is unsupported for native Pi sessions"), {
          errorCode: "NATIVE_PI_UNSUPPORTED",
        });
      }
      if (req.sessionMessageId || req.truncateFromMessageId || req.truncateBefore !== undefined || req.attachments?.length) {
        throw Object.assign(new Error("Native Pi continuation currently supports text prompts only"), {
          errorCode: ErrorCodes.INVALID_ARGUMENT,
        });
      }
      // A native session has no Desktop row, so there is no stored Agent
      // identity and no product Agent selector: the configured default applies,
      // resolved against the global catalog — its cwd is not a Desktop project
      // and is never scanned as a local directory. Only the persona crosses
      // this seam: the host adapter resolves additive `APPEND_SYSTEM.md` from
      // the session's validated cwd with its own project-over-global order,
      // so Desktop never supplies a global append value here.
      if (!host) throw new Error("host unavailable");
      const nativeSettings = await host
        .call<{ defaultAgentId?: unknown; defaultMode?: unknown }>("settings.get")
        .catch(() => undefined);
      const configuredAgentId =
        typeof nativeSettings?.defaultAgentId === "string"
          ? nativeSettings.defaultAgentId
          : typeof nativeSettings?.defaultMode === "string"
            ? nativeSettings.defaultMode
            : undefined;
      const nativeAgent = await resolveNativeAgentPrompt(configuredAgentId);
      setNotificationViewingSessionId(req.sessionId);
      return sidecar.call("agent.prompt", {
        sessionId: req.sessionId,
        content: req.content,
        userMessageId: req.messageId,
        agentId: nativeAgent.agentId,
        primaryAgentPrompt: nativeAgent.primaryAgentPrompt,
      });
    }
    if (!host) throw new Error("host unavailable");
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
    const sessionMessage = await resolveSessionMessageInput(host, req);
    // Install the renderer's prompt-time snapshot before any asynchronous
    // setup. This closes the gap where a fast completion could beat the
    // effect that reports the active chat session. Missing or mismatched
    // context is deliberately fail-safe.
    const requestedViewingSessionId =
      typeof req.viewingSessionId === "string" ? req.viewingSessionId.trim() : "";
    setNotificationViewingSessionId(
      requestedViewingSessionId && requestedViewingSessionId === req.sessionId
        ? requestedViewingSessionId
        : null,
    );
    const settings = await host.call<any>("settings.get");
    const sessionResult = await host.call<{ session?: any }>("session.get", {
      id: req.sessionId,
      messageLimit: 1,
    });
    let session = sessionResult.session;
    if (!session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    // Validate explicit MCP selection before a turn or history replacement.
    // Use the session's project, never the currently focused renderer project.
    const mcpExpansion = !sessionMessage && /^\/mcp:\S/.test(req.content)
      ? expandMcpInvocation(
          req.content,
          await composerCommandService.buildComposerCommands(
            !session.remoteWorkspace && typeof session.projectPath === "string" ? session.projectPath.trim() || null : null,
          ),
          Boolean(req.attachments?.length),
        )
      : null;

    // Preflight: a backlog that is already visible must refuse before this
    // prompt opens a turn, so the refusal cannot leave a running turn behind.
    // The admission checkpoint below covers rows queued while launch setup and
    // `session.beginTurn` are in flight.
    await assertSessionPersistenceReady(persistenceOutbox, logger, req.sessionId, () => host, "preflight");
    const truncateFromMessageId =
      typeof req.truncateFromMessageId === "string"
        ? req.truncateFromMessageId.trim()
        : "";
    const truncateBefore =
      typeof req.truncateBefore === "number" &&
      Number.isFinite(req.truncateBefore) &&
      req.truncateBefore >= 0
        ? Math.floor(req.truncateBefore)
        : undefined;
    if (truncateFromMessageId || truncateBefore !== undefined) {
      cancelSessionTools(req.sessionId, "Session turn was replaced");
      // Host-owned cut: the kept prefix never crosses the JSON-RPC pipe
      // (issue #211). Abort any leftover running turn first so beginTurn
      // cannot see AGENT_BUSY after a timed-out retry.
      //
      // Capture the target turn and lock the abort reason before the cancel
      // request, as the plain abort path does: a terminal event arriving while
      // the request is in flight must not restate this abort as a completion.
      const regenerateTurnId = activeTurns.get(req.sessionId);
      lockAbortReason(req.sessionId, regenerateTurnId);
      if (sidecar) {
        await sidecar
          .call("agent.abort", { sessionId: req.sessionId })
          .catch(() => undefined);
      }
      if (regenerateTurnId) {
        await finishTurn(req.sessionId, "aborted", "TURN_ABORTED", {
          turnId: regenerateTurnId,
        });
      }

      try {
        await persistenceOutbox.flush(() => host);
        const truncated = await host.call<{
          revision?: {
            rootUserId?: string;
            revisionCount?: number;
            activeRevision?: number;
          } | null;
        }>("session.truncateFrom", {
          sessionId: req.sessionId,
          ...(truncateFromMessageId ? { fromMessageId: truncateFromMessageId } : {}),
          ...(truncateBefore !== undefined ? { truncateBefore } : {}),
        });
        // Leftovers of the discarded branch are dropped only after the cut
        // lands: a failed truncate keeps the queue, so the retry still finds
        // the rows the fence admitted.
        await persistenceOutbox.dropSession(req.sessionId);
        const revision = truncated.revision;
        if (
          revision?.rootUserId &&
          typeof revision.revisionCount === "number" &&
          typeof revision.activeRevision === "number"
        ) {
          (req as any).__revisionMeta = {
            rootUserId: revision.rootUserId,
            revisionCount: revision.revisionCount,
            activeRevision: revision.activeRevision,
          };
        }
      } catch (error) {
        logger.app("persistence", "warn", "truncate regenerate transcript failed", {
          sessionId: req.sessionId,
          data: String(error),
        });
        throw error;
      }
      if (sidecar) {
        sidecar.clearProjectInstructionRoot(req.sessionId);
        sidecar.clearVendorAuthBindings(req.sessionId);
        await sidecar
          .call("agent.disposeSession", { sessionId: req.sessionId })
          .catch(() => undefined);
      }
      const refreshed = await host.call<{ session?: any }>("session.get", {
        id: req.sessionId,
        messageLimit: 1,
      });
      session = refreshed.session ?? session;
    }

    const launch = await resolveAgentRuntimeLaunch(
      req.sessionId,
      session,
      settings,
    );
    sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);

    // Open a durable turn row, then persist the user message under it.
    const turn = await host.call<{ turnId?: string }>("session.beginTurn", {
      sessionId: req.sessionId,
      providerId: launch.providerId,
      modelId: launch.modelId,
      ...(sessionMessage ? { sessionMessageId: sessionMessage.origin.messageId } : {}),
    });
    const durableTurnId = String(turn?.turnId ?? "").trim();
    if (!durableTurnId) {
      throw new Error("session.beginTurn returned no turn");
    }
    activeTurns.set(req.sessionId, durableTurnId);
    activeTurnUsages.delete(req.sessionId);

    // Slash expansion (D123, ADR 0024): templates expand before persistence
    // so reseed replays exactly what the model saw; the typed form rides along
    // as `command` for transcript display. Skill aliases are converted into a
    // short model instruction that makes the existing Skill tool call
    // explicit, while the typed form remains the visible transcript chip.
    // Builtin/plugin slash aliases never reach this channel, and unknown
    // /names stay literal text.
    let promptContent = mcpExpansion?.expanded ?? sessionMessage?.content ?? req.content;
    let slashCommand: string | undefined = mcpExpansion?.command;
    let skillMentions: UiMessage["skillMentions"];
    if (!sessionMessage && !mcpExpansion && /(^|\s)\/\S/.test(req.content)) {
      try {
        const root = await optionalWorkspaceRoot();
        const commandEnd = req.content.search(/\s/);
        const commandName = req.content.startsWith("/")
          ? req.content.slice(1, commandEnd === -1 ? undefined : commandEnd)
          : "";
        const commands = await composerCommandService.buildComposerCommands(
          session.remoteWorkspace ? null : launch.projectPath ?? root,
        );
        const command = commands.find((item) => item.name === commandName);
        const activeSkills = new Map(
          commands.flatMap((item) => item.kind === "skill" && item.skillId
            ? [[item.name, item.skillId] as const]
            : []),
        );
        const mentions = findSkillMentions(req.content, activeSkills);
        if (mentions.length > 0 && (!command || command.kind === "skill")) {
          let body = "";
          let end = 0;
          for (const mention of mentions) {
            body += req.content.slice(end, mention.start);
            end = mention.end;
          }
          body = (body + req.content.slice(end)).trim();
          const ids = [...new Set(mentions.map((mention) => mention.id))];
          promptContent = [
            `Call the \`Skill\` tool with each of these ids before answering this request, in order: ${ids.map((id) => JSON.stringify(id)).join(", ")}. Follow the loaded skill instructions.`,
            body,
          ]
            .filter(Boolean)
            .join("\n\n");
          slashCommand = req.content;
          skillMentions = mentions;
        } else if (req.content.startsWith("/")) {
          const templates = await loadComposerTemplatesCached(root);
          const expansion = expandSlashInvocation(req.content, templates);
          if (expansion) {
            promptContent = expansion.expanded;
            slashCommand = expansion.command;
          }
        }
      } catch (error) {
        logger.app("session", "warn", "slash expansion failed; sending literal text", {
          sessionId: req.sessionId,
          data: String(error),
        });
      }
    }

    let preparedAttachments: PreparedPromptAttachment[];
    let modelContent: string;
    try {
      const turnPrompt = await assembleTurnPrompt({
        dataRoot: dataDir,
        sessionId: req.sessionId,
        projectPath:
          !session.remoteWorkspace && typeof session.projectPath === "string" && session.projectPath.trim()
            ? session.projectPath.trim()
            : undefined,
        attachments: req.attachments ?? [],
        // The text the durable message will hold: an image chip the Composer
        // left inline keeps its place in the prompt and in the transcript, and
        // a long paste reaches the model as its text, not as a file path.
        promptContent,
      });
      preparedAttachments = turnPrompt.preparedAttachments;
      modelContent = turnPrompt.modelContent;
    } catch (error) {
      await finishTurn(req.sessionId, "error", (error as any)?.errorCode, {
        turnId: durableTurnId,
      });
      throw error;
    }
    // A `pi-desktop://session/<id>` link in the draft becomes a bounded excerpt
    // that travels with this message from now on (issue #1324). A skipped link
    // stays plain text; nothing else about the prompt changes.
    const sessionReferences = await resolveSessionReferences({
      host,
      logger,
      sessionId: req.sessionId,
      projectPath:
        typeof session.projectPath === "string" && session.projectPath.trim()
          ? session.projectPath.trim()
          : undefined,
      content: req.content,
    });
    // Persist user message
    const revisionMeta = (req as any).__revisionMeta as
      | {
          rootUserId?: string;
          revisionCount?: number;
          activeRevision?: number;
        }
      | undefined;
    // The renderer already shows this row under its own id (D288); persisting
    // and echoing under the same id lets the echo replace it in place.
    const userMessage = {
      id: durableUserMessageId(
        req.messageId,
        Array.isArray(session.messages) ? session.messages : [],
      ),

      role: "user" as const,
      content: promptContent,
      ...(sessionMessage ? { sessionMessage: sessionMessage.origin } : {}),
      createdAt: new Date().toISOString(),
      status: "complete" as const,
      ...(preparedAttachments.length || sessionReferences.length
        ? {
            attachments: [
              ...preparedAttachments.map((attachment) => attachment.message),
              ...sessionReferences,
            ],
          }
        : {}),
      ...(voiceOrigin ? { voiceOrigin } : {}),
      ...(slashCommand ? { command: slashCommand } : {}),
      ...(skillMentions ? { skillMentions } : {}),
      ...(revisionMeta?.revisionCount
        ? {
            revisionRootId: revisionMeta.rootUserId,
            revisionCount: revisionMeta.revisionCount,
            activeRevision: revisionMeta.activeRevision,
          }
        : {}),
    };
    try {
      // Admission checkpoint: an older turn can queue its final row while this
      // prompt awaits launch setup and `session.beginTurn`; that row is ahead of
      // this turn's user row and must be durable before it. Revalidate here,
      // inside this try, so a refusal closes the just-opened turn through the
      // existing error path and no user row or sidecar dispatch follows.
      await assertSessionPersistenceReady(persistenceOutbox, logger, req.sessionId, () => host, "admission");
      await host.call("session.appendMessage", {
        sessionId: req.sessionId,
        message: userMessage,
        turnId: durableTurnId,
      });
    } catch (error) {
      await finishTurn(
        req.sessionId,
        "error",
        (error as { data?: { errorCode?: string }; errorCode?: string })?.data
          ?.errorCode ??
          (error as { errorCode?: string })?.errorCode,
        { turnId: durableTurnId },
      );
      // A turn whose user message could not be appended must not be started:
      // restarting it here would run a prompt the transcript does not contain.
      throw error;
    }
    emitAgentEvent({
      sessionId: req.sessionId,
      ts: Date.now(),
      event: { type: "message_start", message: userMessage },
    } satisfies AgentEventEnvelope);
    emitAgentEvent({
      sessionId: req.sessionId,
      ts: Date.now(),
      event: { type: "message_end", message: userMessage },
    } satisfies AgentEventEnvelope);

    let result: { accepted: boolean; turnId: string };
    try {
      result = await sidecar.call<{ accepted: boolean; turnId: string }>(
        "agent.prompt",
        {
          ...launch.sidecarParams,
          // The host-created durable turn is the approval identity used by
          // Rust. The runtime must not replace it with a provider-local UUID.
          turnId: durableTurnId,
          content: modelContent,
          ...(mcpExpansion ? { mcpServerIds: mcpExpansion.mcpServerIds, mcpToolNames: mcpExpansion.mcpToolNames } : {}),
          ...(sessionMessage ? { sessionMessage: sessionMessage.origin } : {}),
          attachments: [
            ...preparedAttachments
              .filter((attachment) => attachment.inlineData)
              .map((attachment) => ({
                path: attachment.message.ref,
                name: attachment.message.name,
                kind: attachment.message.kind,
                mimeType: attachment.message.mimeType,
                size: attachment.message.size,
                data: attachment.inlineData,
                ...(attachment.message.inlinePath
                  ? { inlinePath: attachment.message.inlinePath }
                  : {}),
              })),
            // A referenced conversation crosses the sidecar as quoted text for
            // this turn; the durable record above keeps it for later turns.
            ...sessionReferences.map((attachment) => ({
              path: attachment.ref,
              name: attachment.name,
              kind: attachment.kind,
              text: attachment.text,
            })),
          ],
          userMessageId: userMessage.id,
          // Per-turn permission ceiling override (R1 leftover; spec §7.3). The
          // sidecar records it on the turn context; enforcement of a NARROWER
          // ceiling still routes through the session's stored mode until
          // host-core `session.beginTurn` accepts the scoped param.
          ...(req.permissionMode ? { permissionMode: req.permissionMode } : {}),
        },
      );
    } catch (e) {
      await finishTurn(req.sessionId, "error", (e as any)?.errorCode, {
        turnId: durableTurnId,
      });
      throw e;
    }
    logger.app("session", "info", "prompt accepted", {
      sessionId: req.sessionId,
      turnId: result.turnId,
      data: { providerId: launch.providerId, modelId: launch.modelId },
    });
    return result;
    } finally {
      releaseSessionOperation();
    }
  });

  handle(IPC.invoke.agentCompact, async (req: { sessionId: string }) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!host || !sidecar) throw new Error("backend unavailable");
    if (activeTurns.has(req.sessionId)) {
      throw Object.assign(new Error("Session already has an active turn"), {
        errorCode: ErrorCodes.AGENT_BUSY,
      });
    }
    const settings = await host.call<any>("settings.get");
    const detail = await host.call<{ session?: any }>("session.get", {
      id: req.sessionId,
    });
    if (!detail.session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    const launch = await resolveAgentRuntimeLaunch(
      req.sessionId,
      detail.session,
      settings,
    );
    sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);
    // A lost reply is not the sidecar's verdict: the sidecar keeps summarizing
    // and persists the checkpoint through host-core, so the durable record
    // decides whether this manual compaction succeeded (issue #795).
    const startedWith = compactionRecordId(detail.session);
    let result: unknown;
    try {
      result = await sidecar.call("agent.compact", launch.sidecarParams);
    } catch (error) {
      if (!isRpcTimeoutError(error)) throw error;
      const settled = await host.call<{ session?: unknown }>("session.get", {
        id: req.sessionId,
      });
      const landed = compactionRecordId(settled.session);
      if (landed === startedWith) throw error;
      logger.app("session", "warn", "manual compaction outlived its transport deadline; the checkpoint landed", {
        sessionId: req.sessionId,
        data: { compactionId: landed },
      });
      return { accepted: true };
    }
    logger.app("session", "info", "context compacted manually", {
      sessionId: req.sessionId,
      data: { providerId: launch.providerId, modelId: launch.modelId },
    });
    return result;
  });

  handle(IPC.invoke.agentRebuildContext, async (req: { sessionId: string }) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!host || !sidecar) throw new Error("backend unavailable");
    // No busy guard on purpose: the runtime queues the rebuild and installs
    // the checkpoint at its own safe boundary, so an active turn is never
    // preempted. `accepted` therefore reports admission only.
    const settings = await host.call<any>("settings.get");
    const detail = await host.call<{ session?: any }>("session.get", {
      id: req.sessionId,
    });
    if (!detail.session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    // The launch keeps the session's own project root and recorded permission
    // mode, exactly like a manual compaction; the rebuild changes neither.
    const launch = await resolveAgentRuntimeLaunch(
      req.sessionId,
      detail.session,
      settings,
    );
    sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);
    const startedWith = taskFlowCheckpointId(detail.session);
    let result: { accepted?: boolean };
    try {
      result = await sidecar.call("agent.rebuildContext", launch.sidecarParams);
    } catch (error) {
      if (!isRpcTimeoutError(error)) throw error;
      // Only an uncertain transport deadline may reconcile, and only against
      // a task-flow checkpoint: the request can be admitted long before its
      // checkpoint exists, so a matching id — never the acknowledgement — is
      // the evidence that the queued rebuild applied.
      const settled = await host.call<{ session?: unknown }>("session.get", {
        id: req.sessionId,
      });
      const landed = taskFlowCheckpointId(settled.session);
      if (landed === null || landed === startedWith) throw error;
      logger.app("session", "warn", "task-context rebuild outlived its transport deadline; the checkpoint landed", {
        sessionId: req.sessionId,
        data: { compactionId: landed },
      });
      return { accepted: true };
    }
    logger.app("session", "info", "task-context rebuild queued", {
      sessionId: req.sessionId,
      data: { providerId: launch.providerId, modelId: launch.modelId },
    });
    return { accepted: result?.accepted !== false };
  });
  handle(IPC.invoke.agentAbort, async (req: { sessionId: string; turnId?: string }) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    // Prompt admission holds this same session operation until the sidecar has
    // accepted the turn. Waiting here closes the startup window where the
    // renderer already shows Stop but activeTurns/runtime are not ready yet.
    // Without the wait, agent.abort can return successfully while finding no
    // runtime, and the prompt then starts after the user's first click.
    const releaseSessionOperation = await acquireSessionOperation(req.sessionId);
    try {
    const abortedTurnId = activeTurns.get(req.sessionId);
    if (req.turnId && abortedTurnId !== req.turnId) return { ok: false, aborted: false };
    logger.app("session", "info", "prompt aborted", { sessionId: req.sessionId });
    agentHostBridge?.markAborting(req.sessionId);
    // Lock the abort reason before the first await: the cancel RPC can take a
    // while, and a terminal event arriving in that window must not settle the
    // turn as completed.
    lockAbortReason(req.sessionId, abortedTurnId);
    let result: unknown;
    try {
      // An open extension prompt resolves with its abort value (spec 16 §9).
      agentExtensions.cancelPrompts(req.sessionId);
      cancelSessionTools(req.sessionId, "Session turn was aborted");
      result = await sidecar.call("agent.abort", {
        ...req,
        ...(abortedTurnId ? { turnId: abortedTurnId } : {}),
      });
    } finally {
      // A turn that already stopped owning the session is refused inside the
      // finalizer, so the identity captured above is the only one used here.
      if (abortedTurnId) {
        await finishTurn(req.sessionId, "aborted", "TURN_ABORTED", {
          turnId: abortedTurnId,
        });
      }
    }
    return result;
    } finally {
      releaseSessionOperation?.();
    }
  });

  handle(IPC.invoke.agentStopSubagents, async (req: AgentStopSubagentsRequest) => {
    if (!req || typeof req.sessionId !== "string" || !req.sessionId.trim() ||
      (req.delegationIds !== undefined && (!Array.isArray(req.delegationIds) ||
        req.delegationIds.length === 0 || req.delegationIds.length > 100 ||
        req.delegationIds.some(id => typeof id !== "string" || !id.trim())))) {
      throw new Error("Invalid subagent stop request");
    }
    rejectNativeAgentOperation(req.sessionId);
    if (!sidecar) throw new Error("sidecar unavailable");
    return sidecar.call("agent.stopSubagents", req);
  });

  handle(IPC.invoke.agentStop, async (req: AgentStopRequest) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    const activeTurnId = activeTurns.get(req.sessionId);
    if (req.turnId && activeTurnId !== req.turnId) {
      return { requested: false };
    }
    logger.app("session", "info", "prompt graceful stop requested", {
      sessionId: req.sessionId,
      ...(req.turnId ? { turnId: req.turnId } : {}),
    });
    // The runtime owns the boundary decision. Do not close the durable turn
    // here: agent_end must arrive after the current reply/tool batch completes
    // and finish it as a normal completed turn.
    return sidecar.call("agent.stop", req);
  });

  handle(IPC.invoke.agentGetStatus, async (sessionId: string) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    return sidecar.call("agent.getStatus", { sessionId });
  });

  // The Host-owned turn queue (D375 / D386). The renderer mirrors it; the
  // headless module admits, orders, and drains it.
  handle(IPC.invoke.agentQueuePush, async (req: AgentQueuePushRequest) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    return agentHostBridge.queue.push(req);
  });
  handle(IPC.invoke.agentQueueList, async (req: { sessionId: string }) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!agentHostBridge) throw new Error("agent host unavailable");
    return { entries: agentHostBridge.queue.list(req.sessionId) };
  });
  handle(IPC.invoke.agentQueueRemove, async (req: { turnId: string }) => {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await agentHostBridge.queue.remove(req.turnId);
    return { ok: true };
  });
  handle(IPC.invoke.agentQueuePrioritize, async (req: { turnId: string }) => {
    if (!agentHostBridge) throw new Error("agent host unavailable");
    await agentHostBridge.queue.prioritize(req.turnId);
    return { ok: true };
  });

  handle(
    IPC.invoke.agentQueueReorder,
    async (req: { turnId: string; direction: "up" | "down" }) => {
      if (!agentHostBridge) throw new Error("agent host unavailable");
      if (req.direction !== "up" && req.direction !== "down") {
        throw new Error(`unknown queue reorder direction: ${String(req.direction)}`);
      }
      return agentHostBridge.queue.reorder(req.turnId, req.direction);
    },
  );

  handle(IPC.invoke.toolResolvePermission, async (resolution: {
    requestId: string;
    decision: string;
  }) => {
    if (!host) throw new Error("host unavailable");
    logger.app("permission", "info", "permission resolved", {
      data: { requestId: resolution.requestId, decision: resolution.decision },
    });
    const resolved = await host.call("permissions.resolve", resolution);
    agentHostBridge?.settleApproval(resolution.requestId, {
      ...(resolution.decision === "allow-once" ||
      resolution.decision === "allow-session" ||
      resolution.decision === "deny"
        ? { decision: resolution.decision }
        : {}),
    });
    return resolved;
  });

  handle(IPC.invoke.askToolResolve, async (resolution: AskToolResolution) => {
    if (!sidecar) throw new Error("sidecar unavailable");
    const sessionId = String(resolution?.sessionId ?? "").trim();
    const requestId = String(resolution?.requestId ?? "").trim();
    if (!sessionId || !requestId) throw new Error("asktool resolution identity required");
    // Prefer the Host-owned input path when it still holds this ask: it
    // deletes the pending input before settling the sidecar, so switching
    // windows back to the session cannot resurrect the answered card via
    // `pendingInteractiveRequests`. Unknown requests keep the direct
    // sidecar resolve for compatibility.
    const settled = await agentHostBridge?.resolveAskByRequestId({
      ...resolution,
      sessionId,
      requestId,
    });
    if (settled) return settled;
    return sidecar.call("asktool.resolve", {
      ...resolution,
      sessionId,
      requestId,
    });
  });

  /**
   * Interactive cards a reloaded renderer rebuilds instead of losing: the ask
   * questions the current agent runtime still holds plus Host-owned permission
   * requests. Native Pi sessions own their own input path and answer empty.
   */
  handle(IPC.invoke.pendingInteractive, async (input: { sessionId?: string } = {}) => {
    const sessionId = String(input.sessionId ?? "").trim();
    if (!sessionId) {
      throw Object.assign(new Error("sessionId required"), { errorCode: ErrorCodes.INVALID_ARGUMENT });
    }
    const empty: PendingInteractiveRequests = { asks: [], permissions: [] };
    if (sessionId.startsWith("native-pi:")) return empty;
    const bridge = getAgentHostBridge();
    return bridge ? bridge.pendingInteractiveRequests(sessionId) : empty;
  });

}
