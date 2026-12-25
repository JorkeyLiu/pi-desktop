import { expandMcpInvocation } from "../composer-mcp";
import { CONTEXT_COMPACTION_RETIRED_MESSAGE, IPC, ErrorCodes, compactionRecordId, findSkillMentions, isGlobalPermissionMode, isRpcTimeoutError, resolveEffectivePermissionMode, type AgentEventEnvelope, type AgentPromptRequest, type AgentSteerRequest, type UiMessage, type AgentQueuePushRequest, type AgentStopRequest, type AgentStopSubagentsRequest, type AgentStopSubagentsResponse, type AgentSteerSubagentRequest, type AgentSteerSubagentResponse, type AgentContinueSubagentRequest, type AgentContinueSubagentResponse, type AgentPromptAttachment, type AskToolResolution, type AgentRebuildContextRequest, type MessageUsage, type PendingInteractiveRequests, type VoiceOrigin } from "@pi-desktop/shared";
import type { FinishTurn } from "../runtime/plans";
import { expandSlashInvocation, type ComposerTemplate } from "@pi-desktop/agent-runtime";
import {
  assembleTurnPrompt,
  durableUserMessageId,
  preparePromptAttachments,
  prepareSubagentPromptAttachments,
  promptContentForModel,
  type PreparedPromptAttachment,
} from "../prompt-attachments";
import { resolveSessionReferences } from "../session-references";
import { contextRestoreCheckpointId, resolveSessionMessageInput } from "@pi-desktop/host-runtime";
import type { AgentExtensionBridge } from "../agent-extensions";
import type { AgentHostBridge } from "../agent-host-bridge";
import type { AgentSidecar } from "../agent-sidecar";
import type { HostProcess } from "../host-process";
import type { Logger } from "../logger";
import type { PersistenceOutbox } from "../persistence-outbox";
import type { ComposerCommandService } from "./composer-ipc";
import type { IpcRegistrar } from "./types";
import type { NativePiAgentLaunch } from "../runtime/agent-launch";
import type { AnnounceAndEmitOptions } from "../runtime/sidecar";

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
  announceAndEmit: (
    envelope: AgentEventEnvelope,
    options?: AnnounceAndEmitOptions,
  ) => Promise<AgentEventEnvelope>;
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
  resolveNativeAgentLaunch: (configuredAgentId?: string) => Promise<NativePiAgentLaunch>;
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

/**
 * The identity of the newest installed manual-rebuild checkpoint, or `null`.
 *
 * Manual rebuilds are the single hybrid action and send no caller mode, so
 * the deadline reconcile below recognizes the rebuild family structurally —
 * a legacy `task_flow` checkpoint or a hybrid one, by strategy or recorded
 * projection — independently of any mode an older caller may have put on the
 * request. Comparing this identity before and after the call is the evidence
 * that a queued rebuild landed; an unchanged identity proves nothing.
 */
function rebuildCheckpointId(session: unknown): string | null {
  const id = compactionRecordId(session);
  if (!id || typeof session !== "object" || session === null) return null;
  const details = (session as { compaction?: { details?: unknown } }).compaction?.details;
  if (typeof details !== "object" || details === null) return null;
  const record = details as Record<string, unknown>;
  return record.strategy === "task_flow" ||
    record.strategy === "hybrid" ||
    record.rebuildMode === "hybrid"
    ? id
    : null;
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
  announceAndEmit,
  setNotificationViewingSessionId,
  optionalWorkspaceRoot,
  composerCommandService,
  loadComposerTemplatesCached,
  resolveNativeAgentLaunch,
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
            // The selection's source rides along when the renderer sends
            // one. Only source "user" may outrank the agent pin — a bare
            // provider/model from an automatic path must not.
            ...(steerSelection.modelSelectionSource !== undefined
              ? { modelSelectionSource: steerSelection.modelSelectionSource }
              : {}),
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
      const nativeAgent = await resolveNativeAgentLaunch(configuredAgentId);
      setNotificationViewingSessionId(req.sessionId);
      return sidecar.call("agent.prompt", {
        sessionId: req.sessionId,
        content: req.content,
        userMessageId: req.messageId,
        agentId: nativeAgent.agentId,
        agentDefinition: nativeAgent.agentDefinition,
        agentCatalog: nativeAgent.agentCatalog,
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
        // The whole-queue drain is deliberate here, not a leftover of the
        // session-scoped fences the read paths use. The cut runs after an abort
        // whose terminal rows arrive asynchronously through the event
        // persistence path: a session snapshot taken now can be satisfied while
        // a discarded-branch row from that abort is still on its way into the
        // queue, and the drop below would then discard the row this drain
        // exists to write first (the archived discarded branch would lose it).
        // A longer drain is the safer barrier until that ordering is provable.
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
    // Announce + durable-append through the shared sidecar entry: it stamps
    // this row with the session allocator's coordinate before the pre-emit
    // hook appends it, so the persisted row and the live rows share the one
    // coordinate. This direct-append path otherwise fell back to the host's
    // own numbering — a second source a late tool_end (announced earlier,
    // persisted later) could invert or collide with. attach keys on the
    // message id and is idempotent, so a refused append retried under the
    // same id reuses this coordinate.
    let stampedUserMessage: UiMessage = userMessage;
    try {
      await announceAndEmit(
        {
          sessionId: req.sessionId,
          ts: Date.now(),
          event: { type: "message_start", message: userMessage },
        } satisfies AgentEventEnvelope,
        {
          stampEventMessage: true,
          persist: async (announced) => {
            if (announced.event.type === "message_start") {
              stampedUserMessage = announced.event.message;
            }
            // Admission checkpoint: an older turn can queue its final row while this
            // prompt awaits launch setup and `session.beginTurn`; that row is ahead of
            // this turn's user row and must be durable before it. Revalidate here,
            // inside this try, so a refusal closes the just-opened turn through the
            // existing error path and no user row or sidecar dispatch follows.
            const currentHost = host;
            if (!currentHost) throw new Error("backend unavailable");
            await assertSessionPersistenceReady(persistenceOutbox, logger, req.sessionId, () => currentHost, "admission");
            await currentHost.call("session.appendMessage", {
              sessionId: req.sessionId,
              message: stampedUserMessage,
              turnId: durableTurnId,
            });
          },
        },
      );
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
    await announceAndEmit({
      sessionId: req.sessionId,
      ts: Date.now(),
      event: { type: "message_end", message: stampedUserMessage },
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
          // The row persisted above holds `promptContent`; the model text can
          // differ from it (a trailing `@path` fallback, a restored
          // auto-paste). Forward the stored text beside the model text so the
          // runtime records the user's own words, not the expansion. Sent
          // only on a difference — an empty stored prompt still differs from
          // a non-empty model text and is forwarded as "".
          ...(promptContent !== modelContent ? { visibleText: promptContent } : {}),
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

  handle(IPC.invoke.agentCompact, async (_req: { sessionId: string }) => {
    // Retired compatibility surface (ADR 0355): the channel stays registered
    // so legacy callers get an explicit actionable error instead of a silent
    // no-op, a false success, or a summary. No host/sidecar/provider work runs.
    throw Object.assign(new Error(CONTEXT_COMPACTION_RETIRED_MESSAGE), {
      errorCode: ErrorCodes.CONTEXT_COMPACTION_RETIRED,
    });
  });

  handle(IPC.invoke.agentRebuildContext, async (req: AgentRebuildContextRequest) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!host || !sidecar) throw new Error("backend unavailable");
    // No busy guard on purpose: the runtime queues the rebuild and installs
    // the checkpoint at its own safe boundary, so an active turn is never
    // preempted. `accepted` therefore reports admission only.
    //
    // Every manual rebuild is the single hybrid action: no mode is read from
    // the request (an older caller's optional mode is ignored, never
    // defaulted) and none is forwarded — the runtime owns the projection.
    // A deadline therefore reconciles against any newly landed rebuild
    // checkpoint, hybrid included, never against a requested mode.
    // The anchor is optional; a present value that is not a string is
    // refused rather than coerced into a boundary.
    const anchorMessageId = req.anchorMessageId;
    if (
      anchorMessageId !== undefined &&
      (typeof anchorMessageId !== "string" || anchorMessageId.length === 0)
    ) {
      throw Object.assign(new Error("anchorMessageId must be a non-empty string"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    const settings = await host.call<any>("settings.get");
    // Bounded admission: the launch needs only the session row and the
    // installed checkpoint saturates a one-row tail, so the transcript
    // itself never crosses into the main process.
    const detail = await host.call<{ session?: any }>("session.get", {
      id: req.sessionId,
      messageLimit: 1,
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
    const startedWith = rebuildCheckpointId(detail.session);
    let result: { accepted?: boolean };
    try {
      result = await sidecar.call("agent.rebuildContext", {
        ...launch.sidecarParams,
        ...(anchorMessageId ? { rebuildAnchorMessageId: anchorMessageId } : {}),
      });
    } catch (error) {
      if (!isRpcTimeoutError(error)) throw error;
      // Only an uncertain transport deadline may reconcile, and only against
      // a newly landed rebuild checkpoint (hybrid included): the request can
      // be admitted long before its checkpoint exists, so a changed id —
      // never the acknowledgement — is the evidence that the queued rebuild
      // applied. No mode is matched: an older caller's mode on the request
      // must never make a landed hybrid checkpoint invisible here.
      const settled = await host.call<{ session?: unknown }>("session.get", {
        id: req.sessionId,
        messageLimit: 1,
      });
      const landed = rebuildCheckpointId(settled.session);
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

  handle(IPC.invoke.agentUndoContextRebuild, async (req: { sessionId: string }) => {
    rejectNativeAgentOperation(req.sessionId);
    if (!host || !sidecar) throw new Error("backend unavailable");
    // The rebuild's inverse gets the same queued semantics: no busy guard, so
    // the runtime restores the previous projection at its own safe boundary
    // instead of preempting an active turn. `accepted` is admission only.
    const settings = await host.call<any>("settings.get");
    // Bounded admission, exactly as the rebuild above.
    const detail = await host.call<{ session?: any }>("session.get", {
      id: req.sessionId,
      messageLimit: 1,
    });
    if (!detail.session) {
      throw Object.assign(new Error("Session not found"), {
        errorCode: ErrorCodes.NOT_FOUND,
      });
    }
    // An undo changes neither the session's project root nor its recorded
    // permission mode; the launch is the same one a manual rebuild uses.
    const launch = await resolveAgentRuntimeLaunch(
      req.sessionId,
      detail.session,
      settings,
    );
    sidecar.setProjectInstructionRoot(req.sessionId, launch.workspaceRoot ?? launch.projectPath);
    const startedWith = contextRestoreCheckpointId(detail.session);
    let result: { accepted?: boolean };
    try {
      result = await sidecar.call("agent.undoContextRebuild", launch.sidecarParams);
    } catch (error) {
      if (!isRpcTimeoutError(error)) throw error;
      // Only an uncertain transport deadline may reconcile, and only against
      // the undo's own checkpoint: the request is admitted long before its
      // checkpoint exists, so a matching `context_restore` id — never the
      // acknowledgement — is the evidence that the queued undo applied.
      const settled = await host.call<{ session?: unknown }>("session.get", {
        id: req.sessionId,
        messageLimit: 1,
      });
      const landed = contextRestoreCheckpointId(settled.session);
      if (landed === null || landed === startedWith) throw error;
      logger.app("session", "warn", "task-context rebuild undo outlived its transport deadline; the checkpoint landed", {
        sessionId: req.sessionId,
        data: { compactionId: landed },
      });
      return { accepted: true };
    }
    logger.app("session", "info", "task-context rebuild undo queued", {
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

  // Emergency per-child stop from the running child's card/tab footer/dock: exactly one
  // delegation id, local sessions only. There is deliberately no stop-all
  // form on this channel; user-direct message input has its own channels.
  handle(IPC.invoke.agentStopSubagents, async (req: AgentStopSubagentsRequest) => {
    if (!req || typeof req.sessionId !== "string" || !req.sessionId.trim() ||
      !Array.isArray(req.delegationIds) || req.delegationIds.length !== 1 ||
      req.delegationIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 128)) {
      throw Object.assign(new Error("Invalid subagent stop request"), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    rejectNativeAgentOperation(req.sessionId);
    // Main-process local-session gate, not just the renderer's remote guard.
    // The host's `session.get` shape is `{ session: SessionDetail }` and
    // SessionDetail carries no source field, so this gate does not judge by
    // source: local sessions are exactly the ones persisted in this host.
    // Native-Pi ids are rejected by prefix above, remote ids carry the
    // `remote:` prefix (refused here and by the renderer guard) and remote
    // sessions live on another host with no locally persisted row to find.
    // Requiring a persisted local session therefore fails closed for every
    // non-local id and never forwards an unverified stop to the sidecar.
    if (req.sessionId.startsWith("remote:")) {
      throw Object.assign(new Error("Subagent stop requires a local session"), {
        errorCode: ErrorCodes.CAPABILITY_UNAVAILABLE,
      });
    }
    if (!host) throw new Error("host unavailable");
    const detail = await host.call<{ session?: { id: string } | null }>("session.get", {
      id: req.sessionId,
    });
    if (!detail?.session) {
      throw Object.assign(new Error("Subagent stop requires a local session"), {
        errorCode: ErrorCodes.CAPABILITY_UNAVAILABLE,
      });
    }
    if (!sidecar) throw new Error("sidecar unavailable");
    return sidecar.call<AgentStopSubagentsResponse>("agent.stopSubagents", {
      sessionId: req.sessionId,
      delegationIds: [req.delegationIds[0].trim()],
    });
  });

  // User-direct subagent input (ADR 0353): steer a running delegation or
  // continue a settled one, at any depth. Same local-session gate as the
  // per-child stop above; the sidecar runtime owns liveness/idempotency.
  // The renderer stages images through the same pick/paste/import surface
  // as the main composer; main re-resolves every path against the session
  // roots before anything reaches the sidecar.
  type SubagentInputRequest =
    | AgentSteerSubagentRequest
    | AgentContinueSubagentRequest;
  const subagentAttachments = (req: SubagentInputRequest): AgentPromptAttachment[] =>
    Array.isArray(req.attachments) ? req.attachments : [];
  const validateSubagentInputRequest = (
    req: SubagentInputRequest,
    label: string,
  ) => {
    const attachments = Array.isArray(req?.attachments) ? req.attachments : undefined;
    const attachmentsValid =
      attachments === undefined ||
      attachments.every(
        (attachment) =>
          attachment &&
          typeof attachment.path === "string" &&
          attachment.path.trim().length > 0 &&
          attachment.path.length <= 4096 &&
          typeof attachment.name === "string" &&
          attachment.kind === "image",
      );
    if (
      !req || typeof req.sessionId !== "string" || !req.sessionId.trim() ||
      typeof req.delegationId !== "string" || !req.delegationId.trim() || req.delegationId.length > 128 ||
      typeof req.content !== "string" || req.content.length > 100_000 ||
      // An image-only input is valid; textless and imageless is not.
      (!req.content.trim() && !(attachments?.length)) ||
      !attachmentsValid ||
      typeof req.messageId !== "string" || !req.messageId.trim() || req.messageId.length > 128 ||
      (req.expectedTurnId !== undefined &&
        (typeof req.expectedTurnId !== "string" || req.expectedTurnId.length > 128))
    ) {
      throw Object.assign(new Error(`Invalid subagent ${label} request`), {
        errorCode: ErrorCodes.INVALID_ARGUMENT,
      });
    }
    rejectNativeAgentOperation(req.sessionId);
    if (req.sessionId.startsWith("remote:")) {
      throw Object.assign(new Error(`Subagent ${label} requires a local session`), {
        errorCode: ErrorCodes.CAPABILITY_UNAVAILABLE,
      });
    }
  };
  const requireLocalPersistedSession = async (sessionId: string) => {
    if (!host) throw new Error("host unavailable");
    const detail = await host.call<{ session?: { id: string; projectPath?: string; permissionMode?: unknown } | null }>("session.get", {
      id: sessionId,
    });
    if (!detail?.session) {
      throw Object.assign(new Error("Subagent input requires a local session"), {
        errorCode: ErrorCodes.CAPABILITY_UNAVAILABLE,
      });
    }
    return detail.session;
  };
  // The persisted session's permission ceiling, resolved exactly as launch
  // resolution resolves it (`inherit` -> the global default, fail-closed
  // `ask`). Sent with user-direct input so an independent resume after the
  // session was tightened observes the CURRENT ceiling, never the seed the
  // runtime launched with; the renderer never supplies this value.
  const sessionPermissionScopeFor = async (session: { permissionMode?: unknown }) => {
    if (isGlobalPermissionMode(session.permissionMode)) return session.permissionMode;
    if (!host) throw new Error("host unavailable");
    const settings = await host.call<{ defaultPermissionMode?: unknown }>("settings.get");
    return resolveEffectivePermissionMode(session.permissionMode, settings?.defaultPermissionMode);
  };
  // Resolve the child's images against the session roots on this host; the
  // sidecar receives refs plus the dispatch-only image bytes, never a raw
  // renderer path. A refusal here fails the send visibly instead of
  // degrading the user's picture to a filename.
  const prepareSubagentImages = async (
    req: SubagentInputRequest,
    projectPath: string | undefined,
  ) => {
    const prepared = await prepareSubagentPromptAttachments(
      dataDir,
      req.sessionId,
      projectPath,
      subagentAttachments(req),
      req.content,
    );
    return prepared.length
      ? {
          attachments: prepared.map((attachment) => ({
            path: attachment.message.ref,
            name: attachment.message.name,
            kind: "image" as const,
            ...(attachment.message.mimeType ? { mimeType: attachment.message.mimeType } : {}),
            ...(attachment.message.size !== undefined ? { size: attachment.message.size } : {}),
            ...(attachment.message.inlinePath ? { inlinePath: attachment.message.inlinePath } : {}),
          })),
          images: prepared.map((attachment) => ({
            data: attachment.data,
            mimeType: attachment.message.mimeType,
            name: attachment.message.name,
          })),
        }
      : {};
  };

  handle(IPC.invoke.agentSteerSubagent, async (req: SubagentInputRequest) => {
    validateSubagentInputRequest(req, "steer");
    const session = await requireLocalPersistedSession(req.sessionId);
    if (!sidecar) throw new Error("sidecar unavailable");
    const images = await prepareSubagentImages(req, session.projectPath);
    return sidecar.call<AgentSteerSubagentResponse>("agent.steerSubagent", {
      sessionPermissionScope: await sessionPermissionScopeFor(session),
      sessionId: req.sessionId,
      delegationId: req.delegationId.trim(),
      content: req.content,
      ...images,
      messageId: req.messageId,
      ...(req.expectedTurnId ? { expectedTurnId: req.expectedTurnId } : {}),
    });
  });

  handle(IPC.invoke.agentContinueSubagent, async (req: SubagentInputRequest) => {
    validateSubagentInputRequest(req, "continue");
    const session = await requireLocalPersistedSession(req.sessionId);
    if (!sidecar) throw new Error("sidecar unavailable");
    if (!host) throw new Error("host unavailable");
    const images = await prepareSubagentImages(req, session.projectPath);
    // Approved continuation must work on a dormant session (after a
    // Host+sidecar restart there is no runtime to address): resolve the
    // full production launch config from the CURRENT persisted session
    // and settings and hand it to the sidecar, which lazily initializes
    // the runtime from it. This opens no root turn and issues no root
    // prompt; the sidecar only builds the runtime the continuation
    // addresses. Steer never does this — it only ever addresses a live
    // runtime and must not resurrect one.
    const settings = await host.call<any>("settings.get");
    const launch = await resolveAgentRuntimeLaunch(req.sessionId, session, settings);
    return sidecar.call<AgentContinueSubagentResponse>("agent.continueSubagent", {
      ...launch.sidecarParams,
      delegationId: req.delegationId.trim(),
      content: req.content,
      ...images,
      messageId: req.messageId,
      ...(req.expectedTurnId ? { expectedTurnId: req.expectedTurnId } : {}),
    });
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
