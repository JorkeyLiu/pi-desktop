import { estimateVisibleResponseOutputTokens } from "./response-token-estimate.js";
import { Type } from "typebox";
import {
  MAX_MUTATION_RECOVERY_FAILURES,
  BASH_PATCH_FAILURE_KEY,
  RECOVERABLE_MUTATION_ERROR_CODES,
  mutationFailureKey,
  isPatchCommand,
  mutationTerminationAdvice,
  mutationTerminationMessage,
  } from "./mutation-recovery.js";
import {
  ContextInputTracker,
  generationContextInputId,
  messageContextInputId,
  } from "./context-input-tracker.js";
import { resolveMcpToolSelection } from "./mcp-tool-selection.js";
import { TOOL_ACTIVATION_SECTION,
  toolDeclarationPolicy,
  toolActivationSection,
  restoredToolActivation,
  syncToolActivation,
  type ToolDeclarationPolicy } from "./fixed-tool-declarations.js";
import { SystemTranscriptJournal } from "./system-transcript-journal.js";
import { accountModelStream } from "./request-usage.js";
import { requestExtensionUi } from "./extensions/ui-request.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import { imageGenerationDescription,
  imageGenerationParameters } from "./image-generation/tool.js";
import { todoWriteDescription,
  todoWriteParameters } from "./todo-tool.js";
import { createJevClassifierTool } from "./jev-classifier-tool.js";
import { scheduledToolParameters,
  scheduledToolDescriptions } from "./scheduled-tools.js";
import { withPiFileOpToolNames } from "./pi-file-ops.js";
import { remoteMutationIdentity } from "./remote-workspace.js";
import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { taskMessageSnapshot } from "./delegation-message.js";
import {
  Agent,
  type AgentContext,
  type AgentEvent,
  type AgentLoopTurnUpdate,
  type AgentMessage,
  type AgentTool,
  type AgentToolResult,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type BeforeToolCallContext,
  type BeforeToolCallResult,
  type PrepareNextTurnContext,
  } from "@earendil-works/pi-agent-core";
import {
  cleanupSessionResources,
  isContextOverflow,
  getCurrentTools,
  getToolStateChanges,
  toToolDeclaration,
  type Api,
  type AssistantMessage,
  type AssistantMessageEvent,
  type ImageContent,
  type Model,
  type Models,
  type SimpleStreamOptions,
  type Usage,
  type UserMessage,
  } from "@earendil-works/pi-ai";
import {
  BUILTIN_AGENT_ORGANIZATION,
  BUILTIN_DEFAULT_AGENT,
  builtinAgentDefinitions,
  DEFAULT_COMMAND_TIMEOUT_MS,
  OAUTH_AUTH_KIND,
  type TrustedExtensionCommand,
  type TrustedExtensionDiagnostic,
  type TrustedExtensionSpec,
  type TrustedExtensionUiResponse,
  } from "@pi-desktop/shared";
import type {
  TrustedExtensionRunner,
  RegisteredTrustedExtensionAgent,
  TrustedExtensionBridge,
  } from "./extensions/runner.js";
import type {
  AgentActivity,
  AgentActivityAgentPhase,
  AgentActivityError,
  AgentEventEnvelope,
  AgentStatus,
  AgentPromptAttachment,
  AskToolQuestion,
  AskToolRequest,
  AskToolResolution,
  ContextCompactionFallback,
  CompactionSource,
  CommandShellOption,
  ContextCompactionReason,
  ContextCompactionStrategy,
  ContextCompactionRecord,
  DelegationRunHistorySummary,
  ContextCompactionSettings,
  ContextRebuildMode,
  ContextUsageEstimate,
  MessageUsage,
  MessageAttachment,
  AgentId,
  SessionMessageOrigin,
  Risk,
  AgentDefinition,
  AgentCatalog,
  SubagentRunStatus,
  SessionThinkingLevel,
  AgentThinkingLevel,
  ThinkingLevel,
  ToolTokenUsage,
  UiMessage,
  } from "@pi-desktop/shared";
import {
  CONTEXT_COMPACTION_RETIRED_MESSAGE,
  ErrorCodes,
  addUsage,
  checkpointGeneration,
  contextCompactionMark,
  cumulativeDelta,
  askToolOptionLabel,
  attachmentReferenceText,
  formatPromptPathText,
  inlinePlacementMarker,
  findPromptPathMarkers,
  formatAskToolOutput,
  formatSessionMessage,
  hostedSearchFromMessage,
  isCommandShellOption,
  isAskToolQuestionWithinLimit,
  isToolsOutputParams,
  MAX_ASK_TOOL_QUESTION_CHARS,
  normalizeAgentId,
  normalizeAskToolOption,
  resolveAgentToolNames,
  agentToolsLabel,
  AGENT_DELEGATION_TOOLS,
  splitInlineContent,
  agentModelKey,
  normalizeSubagentSelfHandoffSettings,
  normalizeMainSelfHandoffSettings,
  mainSelfHandoffThresholdTokens,
  mainHandoffCheckpointDetails,
  normalizeSubagentWakeupSettings,
  type DelegationHandoffDirective,
  type DelegationHandoffCheckpoint,
  type ResolvedSubagentSelfHandoffSettings,
  type ResolvedSubagentWakeupSettings,
  type GlobalPermissionMode,
  type SubagentSelfHandoffSettings,
  type MainSelfHandoffSettings,
  type ResolvedMainSelfHandoffSettings,
  type SubagentWakeReason,
  type SubagentWakeupSettings,
  type AgentSteerSubagentRequest,
  type AgentSteerSubagentResponse,
  type AgentContinueSubagentRequest,
  type AgentContinueSubagentResponse,
  } from "@pi-desktop/shared";
import { createStreamCoalescer,
  type StreamCoalescer } from "./stream-coalescer.js";
import { createToolArgsPreparation } from "./tool-args-preparation.js";
import type { RuntimeHost } from "./host-client.js";
import { classifyAgentError } from "./agent-errors.js";
import { replayedAttachmentCopyName } from "./attachment-history.js";
import {
  assistantContent,
  assistantReplayFields,
  isRecord,
  nowIso,
  timestampMs,
  toJsonObject,
  toJsonValue,
  truncateTextWithMarker,
  rawProviderOutputTokens,
  usageFromPi,
  usageToPi,
  } from "./agent-messages.js";
import { withExplicitRequired } from "./tool-schema.js";
import {
  buildSessionContext,
  sessionEntryToContextMessages,
  } from "./session-context.js";
import {
  captureFromSnapshot,
  insertCheckpointEntry,
  isCompactionSourceSnapshot,
  readCompactionSourceSnapshot,
  type CompactionCapture,
  type CompactionCaptureConsumer,
  type CompactionCaptureResult,
  } from "./compaction-source.js";
import { assertTrustedStartupCompaction } from "./compaction-trust.js";
import {
  ESTIMATED_TEXT_CHARS_PER_TOKEN,
  estimateContextTokens,
  estimateTokens,
  } from "./pi-runtime-estimates.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import type {
  CompactionEntry,
  CompactionPreparation,
  CompactionSettings,
  Entry,
  } from "./pi-runtime-types.js";
import {
  initialSystemTranscript,
  syncSystemSections,
  systemTranscriptCheckpoint,
  removeTrailingAssistantMessages,
  rebuildSystemTranscript,
  replaceSystemPrompt,
  systemPromptContent,
  } from "./system-transcript.js";
import {
  dedupeToolCallMessages,
  reportDuplicateToolCallDrop,
  } from "./tool-call-dedupe.js";
import {
  apiBindingForProviderModel,
  buildProviderModel,
  copilotRequestHeaders,
  createExtensionAgentModels,
  createProviderModels,
  DEFAULT_CONTEXT_WINDOW,
  providerRequestFetch,
  providerRequestKey,
  type RuntimeProviderConfig,
  } from "./provider-binding.js";
import {
  contextBudgetFor,
  type ContextBudget,
  } from "./context-budget.js";
import { PathMutex } from "./path-lock.js";
import { DelegationChainRegistry } from "./delegation-chain.js";
import {
  extractReadFiles,
  rebuildChainsFromTranscript,
  selectChainRows,
  type DelegationChain,
  } from "./delegation-history.js";
import {
  chainNeedsFullHistory,
  chainRowsNeedFullHistory,
  fetchFullDelegationRows,
  mergeFetchedDelegationRows,
  validateFetchedDelegationCompleteness,
  } from "./delegation-history-fetch.js";
import { hydrateAttachmentHistory } from "./attachment-history.js";
import {
  clampOutputToContext,
  effectiveModelContextWindow,
  estimateOutputCapInputTokens,
  } from "./output-cap.js";
import { applyDefinitionMaxTokens } from "./subagent-model-binding.js";
 import {
   composeSubagentSystemPrompt,
  SubagentRun,
  SUBAGENT_LIST_TOOL_NAME,
  SUBAGENT_STEER_TOOL_NAME,
  SUBAGENT_STOP_TOOL_NAME,
  SUBAGENT_TOOL_NAME,
  SUBAGENT_WAIT_TOOL_NAME,
  type SubagentRunResult,
  type SubagentToolOutcome,
  } from "./subagent.js";
import { clearSelfHandoffRequest } from "./self-handoff-protocol.js";
import {
  createSubagentHandoffState,
  decideSubagentHandoff,
  renderMainHandoffSummary,
  type InstalledSubagentHandoff,
  type MainHandoffPayload,
  type SubagentHandoffPersistenceError,
  type SubagentHandoffSnapshot,
  type SubagentHandoffState,
  } from "./subagent-handoff.js";
import {
  createRuntimeHandoffRunner,
  type RuntimeHandoffInstallResult,
  type RuntimeHandoffTriggerEvidence,
  type RuntimeHandoffRunner,
  } from "./runtime-handoff.js";
import { withCompactionRequestHeaders } from "./compaction-request.js";
import { compactionSummaryInputLimit } from "./compaction-summary-input.js";
import { writeInstalledHandoffCheckpoint } from "./subagent-handoff-persistence.js";
import {
  createDelegationCoordinator,
  type CoordinatorRecord,
  } from "./delegation-coordinator.js";
import { DeliveryReceipts } from "./delivery-receipt.js";
import {
  markSupersededAncestors,
  selectAutoDeliveryCandidates,
  selectAutoWaitTargets,
  } from "./delegation-report-supersession.js";
import {
  createSubagentWakeState,
  createWakeWaiterRegistry,
  type SubagentWakeState,
  type WakeWaitOutcome,
  } from "./subagent-wakeup.js";
import {
  appendDelegationRow,
  assembleWaitResult,
  beginDelegationWait,
  delegationSummary,
  endDelegationWait,
  formatDelegationHeartbeat,
  progressSnapshotEvent,
  refreshDelegationProgress,
  refreshDelegationWait,
  settlementSnapshotEvent,
  snapshotWaitRecord,
  toolRowFromEnvelope,
  type DelegationRowHost,
  type DelegationWaitHost,
  type UserIntervention,
  } from "./subagent-progress.js";
import {
  classifyModelSteerCaller,
  continueSubagentDelegation,
  executeModelSteer,
  modelSteerTarget,
  nextChildReportForDelegation,
  markChildReportsDelivered, releaseChildReportClaims,
  steerSubagentDelegation,
  type DelegationSteerHost,
} from "./delegation-user-input.js";
import {
  resolveSpawnAuthorityAtAdmission, acceptDelegationReceipts, directParentConversationRows, initialHandoffDirectiveRecords,
  captureDelegatingActivity,
  executeScopedTaskList,
  abortRunningDirectChildren,
  settledDelegationInputFromRecord,
  spawnParentFields,
  stopScopedDelegations,
  resolveSpawnCaller,
  resumeScopeErrorText,
  isDescendantOfRecord,
  createSpawnAdmissionState,
  tryReserveSpawn,
  releaseSpawnReservation,
  pruneFinishedDelegationRecords,
  executingDelegationIds,
  recordsForProgramWaitQuery,
  abortStaleTurnDelegationRecords,
  abortRunningDelegationRecords,
  DelegationScope,
  currentTurnDelegationRecords,
  pendingCurrentTurnDelegationRecords,
  resolveAncestorWorktreeOwner,
} from "./delegation-ownership.js";
import { buildDelegationHandoffSnapshot } from "./delegation-handoff-snapshot.js";
import { decideIdleBoundary, type IdleBoundaryDecision } from "./idle-boundary.js";
import {
  agentDefinitionsById,
  enabledAgentIds,
  executionCycleErrorText,
  mayDelegateTo,
  reachableDescendantIds,
  tryAdmitWorkingSpawn,
  workingCapErrorText,
  workingDelegationCount,
} from "./agent-organization.js";
import {
  executeTaskWait,
  type TaskWaitHost,
} from "./delegation-taskwait.js";
import { RunControl, SteerLifecycle } from "./run-control.js";
import { createThinkingPhaseTracker } from "./thinking-phase.js";
import { GenerationThroughputSampler } from "./generation-throughput.js";
import {
  applyDelegationActivity,
  applyValidatedSteer,
  finalizeWaitResult,
  listDelegationRecords,
  settleDelegationRecord,
  stopSubagentRecords,
  validateSubagentSteer,
} from "./subagent-control.js";
import {
  buildRecoveredDelegations,
  mergeDelegationViews,
  recoveredWaitNote,
  RecoveredDelegationCatalog,
  snapshotRecoveredDelegation,
  type RecoveredDelegation,
} from "./delegation-recovery.js";
import {
  noHistoryResumeErrorMessage,
  resolveResumeChain,
  resumedChainProvider,
  seedResumedDelegateContext,
  type ResumeModelContext,
} from "./subagent-resume.js";
import { delegateNeedsWorktree, scopeDelegateTools } from "./subagent-scope.js";
import {
  createSubagentToolIdentity,
  type SubagentToolIdentity,
} from "./subagent-tool-identity.js";
import {
  createReadParentConversationTool,
  READ_PARENT_CONVERSATION_TOOL_NAME,
} from "./parent-conversation.js";
import {
  VisibleParentHistory,
  parentRowHasDisqualifier,
  visibleParentTextFromRow,
  visibleUserTextFromPrompt,
} from "./parent-visible-history.js";
import {
  promotedFinalRow,
  type FinalityCandidate,
} from "./response-finality.js";
 import {
   applyModelSteer,
   isCodedSteerError,
   modelSteerReceipt,
   readModelSteerRequest,
   validateModelSteer,
   type ModelSteerCaller,
   type ModelSteerRecordState,
   type ValidatedModelSteer,
 } from "./subagent-steer.js";
import {
  composeAgentSystemPrompt,
  DEFAULT_RUNTIME_SYSTEM_PROMPT,
} from "./mode-prompts.js";
import { agentThinkingLevel, clampThinkingLevel, omitThinkingModel } from "./thinking-level.js";
import {
  capabilitiesFromModelConfig,
  genericModelConfig,
  resolveThinkingIntent,
} from "./model-capabilities.js";
import type { ProjectInstructions } from "./project-instructions.js";
import { projectInstructionsPrompt } from "./project-instructions-prompt.js";
import { projectMemoryPrompt } from "./project-memory-prompt.js";
import {
  pluginSkillsPrompt,
  pluginSkillsPromptSections,
  SKILL_TOOL_NAME,
  type PluginSkillDef,
} from "./plugin-skills-prompt.js";
import { pluginSkillsDigest } from "./plugin-skills.js";
import { repeatedSkillNotice, SameBatchSkillLoads } from "./skill-context.js";
import {
  openCodeEndpointFromProvider,
  withOpenCodeSessionHeaders,
} from "./opencode-session-headers.js";
import { withSessionAffinityOptions } from "./session-affinity.js";
import {
  CHECKPOINT_TRUNCATION_MARKER,
  CONTEXT_RESTORE_RETAINED_TAIL_SHAPE,
  replayRetainedTail,
  replayedTailAcceptsMarkerMessages,
  replayedTailShape,
} from "./compaction-tail.js";
import {
  CONTEXT_RESTORE_SUMMARY_MARKER,
  ContextCheckpointLifecycle,
  type ContextCheckpointTransactionOutcome,
} from "./task-flow-rebuild.js";
import {
  SessionTranscript,
  type TranscriptAssistantFrame,
  type TranscriptRowReaders,
} from "./session-transcript.js";
import {
  TOOL_SEARCH_NAME,
  isMissingToolResultPlaceholder,
  safeJson,
  toolNameList,
  toolResultFromUi,
  toolSearchActivatedNames,
} from "./transcript-row-messages.js";
import {
  mergeProviderHeaders,
  providerHeadersEqual,
  withProviderHeaders,
} from "./provider-headers.js";
import {
  captureProviderResponse,
  classifyProviderError,
  createProviderRetryStream,
  delayWithAbort,
  PROVIDER_RATE_LIMIT_MAX_RETRIES,
  PROVIDER_TRANSIENT_MAX_RETRIES,
  carriesRetryDelayHeaders,
  isTransientProviderRetryCode,
  providerRateLimitDelayMs,
  providerSetupRetryDelayMs,
  streamIdleTimeoutMs,
  withStreamIdleTimeout,
} from "./provider-retry.js";

import {
  ContextEstimateCalibration,
  type ContextCalibration,
} from "./context-calibration.js";

import { rebuildNodeNetworkTransport } from "./node-proxy.js";
import {
  createProviderTransportHealth,
  explainsProviderFetchFailure,
  withProviderFetchFailure,
  type ProviderFetchFailure,
  type ProviderTransportHealth,
} from "./provider-transport-recovery.js";

export type { RuntimeProviderConfig } from "./provider-binding.js";

export type RuntimePromptAttachment = Omit<AgentPromptAttachment, "kind"> & {
  /**
   * `session` is written by Electron main for a resolved
   * `pi-desktop://session/<id>` reference; the renderer never sends it.
   */
  kind: AgentPromptAttachment["kind"] | "session";
  /** Base64 payload is transient and only crosses the sidecar for this turn. */
  data?: string;
  /** Bounded excerpt of a referenced conversation (`kind: "session"`). */
  text?: string;
};

export type RuntimePrompt = {
  text: string;
  /**
   * The user's visible words for this prompt, forwarded by the caller when
   * they differ from the model-bound `text` (e.g. a session reference was
   * appended for the model). The delegate-visible parent history records
   * these words; absent means `text` itself is what the user saw.
   */
  visibleText?: string;
  /** Explicit user selection, resolved against the host-provided tool catalog. */
  mcpServerIds?: string[];
  mcpToolNames?: string[];
  sessionMessage?: SessionMessageOrigin;
  attachments?: RuntimePromptAttachment[];
};

/**
 * Model binding a steer carries into the running turn. Electron main resolves
 * it from the renderer's send-time selection; the runtime adopts it at the
 * next provider-request boundary of the same durable turn.
 */
export type SteerModelBinding = {
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
};

/**
 * The user's own words plus one quoted block per referenced conversation. The
 * visible prompt is never rewritten: references are additive, and the model
 * must receive this text — a reference accounted for by compaction but absent
 * from the provider request would be context the user never got.
 */
function promptText(input: RuntimePrompt): string {
  const references = (input.attachments ?? [])
    .map((attachment) => sessionReferenceBlock(attachment))
    .filter((block): block is string => block !== null);
  return references.length
    ? `${input.text}\n\n${references.join("\n\n")}`.trim()
    : input.text;
}

/** One provider image block for an attachment whose bytes crossed this turn. */
function promptImageBlock(attachment: RuntimePromptAttachment): ImageContent {
  return {
    type: "image" as const,
    data: attachment.data!,
    mimeType: attachment.mimeType || "image/png",
  };
}

/** Attachments carrying image bytes this call may inline for the model. */
function promptImages(input: RuntimePrompt): RuntimePromptAttachment[] {
  return (input.attachments ?? []).filter(
    (attachment) =>
      attachment.kind === "image" &&
      typeof attachment.data === "string" &&
      attachment.data.length > 0,
  );
}

/**
 * The `@path` text of every image block this prompt produces, in the order
 * `promptContent` emits them.
 *
 * One entry per image attachment that carries bytes — exactly the attachments
 * that become provider image blocks — named the way the message named it: the
 * placement the row recorded, or the text its own path serializes to. The order
 * comes from the same split the prompt build uses, so an inline placement and a
 * trailing image can never trade references. A rebuild reads this to put the
 * reference back where it removes the block; it never derives a path from the
 * image data.
 */
/**
 * The `@path` reference an image attachment recorded, or "" when it
 * recorded none usable. A missing or whitespace-only path/placement has
 * no reference: naming it would invent a lone `@` from a blank path.
 * The computed reference is validated as a real `@…` token (a placement
 * marker, or the serialization of a non-blank path) before it may be
 * put back where the image block stood; anything else reads as no
 * reference and the block stays behind the omission marker.
 */
function recordedImageReference(attachment: {
  path?: string;
  inlinePath?: string;
}): string {
  const placement = inlinePlacementMarker(attachment.inlinePath);
  if (placement) return placement;
  const path = attachment.path;
  if (!path || !path.trim()) return "";
  const reference = attachmentReferenceText({
    path,
    inlinePath: attachment.inlinePath,
  });
  return inlinePlacementMarker(reference) ? reference : "";
}

function imageBlockReferences(input: RuntimePrompt): string[] {
  const images = promptImages(input);
  if (!images.length) return [];
  const { parts, trailing } = splitInlineContent(promptText(input), images);
  const emitted = [
    ...parts.flatMap((part) =>
      part.kind === "attachment" ? [part.attachment] : [],
    ),
    ...trailing,
  ];
  // An attachment that recorded neither a usable placement nor a usable
  // path has no reference to put back; its image block is omitted behind
  // the marker instead (see `recordedImageReference`).
  return emitted.map((attachment) => recordedImageReference(attachment));
}

/**
 * The prompt the model receives. An image the user placed between words carries
 * the `@path` the Composer serialized, so it becomes a block at that position
 * instead of following every text block (the pre-placement behavior, which is
 * still what an image without an `inlinePath` gets).
 */
function promptContent(input: string | RuntimePrompt): UserMessage["content"] {
  if (typeof input === "string") return input;
  const text = promptText(input);
  const images = promptImages(input);
  if (!images.length) return text;
  const { parts, trailing } = splitInlineContent(text, images);
  const blocks: Array<{ type: "text"; text: string } | ImageContent> = parts.flatMap(
    (part): Array<{ type: "text"; text: string } | ImageContent> =>
      part.kind === "text"
        ? part.text
          ? [{ type: "text" as const, text: part.text }]
          : []
        : [promptImageBlock(part.attachment)],
  );
  blocks.push(...trailing.map(promptImageBlock));
  return blocks;
}

function runtimeAttachmentFromMessage(
  attachment: MessageAttachment,
  data?: string,
): RuntimePromptAttachment {
  return {
    path: attachment.ref,
    name: attachment.name,
    kind: attachment.kind,
    ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
    ...(attachment.size !== undefined ? { size: attachment.size } : {}),
    ...(attachment.text ? { text: attachment.text } : {}),
    // Recorded placement: the message content names this image at that spot, so
    // the restored prompt keeps the block there too.
    ...(attachment.inlinePath ? { inlinePath: attachment.inlinePath } : {}),
    ...(data ? { data } : {}),
  };
}

/**
 * Whether prompt text already names this attachment under an equivalent path.
 * History hydration appends the canonical (possibly replayed-copy) path, so a
 * resumed row can name the same file without containing the storage ref's
 * serialization: exact, suffix-aligned (relative ref vs canonical absolute
 * and back), the replayed-copy name, or a same-basename marker on the
 * trailing path-only line hydration appends. A same-basename mention in the
 * user's own words does not count.
 */
function promptNamesAttachment(
  text: string,
  attachment: RuntimePromptAttachment,
): boolean {
  const path = attachment.path;
  if (!path) return false;
  const basenameOf = (value: string) => value.split("/").at(-1) ?? "";
  const basename = basenameOf(path);
  const replayed = path.startsWith("attachments/")
    ? replayedAttachmentCopyName({ name: attachment.name, ref: path })
    : undefined;
  const markers = findPromptPathMarkers(text);
  const trailingStart = text.lastIndexOf("\n") + 1;
  const trailingMarkers = markers.filter(
    (marker) => marker.start >= trailingStart,
  );
  let trailingIsPaths = false;
  if (trailingMarkers.length > 0) {
    let rest = text.slice(trailingStart);
    for (const marker of trailingMarkers) {
      rest =
        rest.slice(0, marker.start - trailingStart) +
        rest.slice(marker.end - trailingStart);
    }
    trailingIsPaths = rest.trim() === "";
  }
  return markers.some((marker) => {
    const candidate = marker.path;
    if (
      candidate === path ||
      candidate.endsWith(`/${path}`) ||
      path.endsWith(`/${candidate}`)
    ) {
      return true;
    }
    if (replayed && basenameOf(candidate) === replayed) return true;
    return Boolean(
      trailingIsPaths &&
        basename &&
        marker.start >= trailingStart &&
        basenameOf(candidate) === basename,
    );
  });
}

/** Attribute-safe text: a session title may contain quotes or angle brackets. */
function escapeAttribute(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * A referenced conversation travels with the user's message as one delimited
 * block: it is quoted context, not the user's own words (a session link in the
 * draft produced it), so the model reads it as reference material.
 */
export function sessionReferenceBlock(attachment: RuntimePromptAttachment): string | null {
  const text = attachment.text?.trim();
  if (!text) return null;
  const title = escapeAttribute(attachment.name || attachment.path);
  return `<session_reference name="${title}" session="${escapeAttribute(attachment.path)}">\n${text}\n</session_reference>`;
}

// pi-ai's adapter retry is disabled here so setup and mid-stream 429s share
// one runtime-owned budget instead of multiplying nested retry loops.
const PROVIDER_REQUEST_MAX_RETRIES = 0;
/** The on-demand catalog's search tool; its rows carry activation markers. */
export { TOOL_SEARCH_NAME, toolResultFromUi };

export const ASK_TOOL_NAME = "asktool";
/**
 * Delegation lifecycle (ADR 0089): `Task` starts a subagent in the background
 * and returns immediately; `TaskWait` converges on running delegations;
 * `TaskList` reports on them; `TaskStop` stops them. Records are kept for the
 * session's lifetime (bounded by pruning below), so a settled delegation can
 * be re-read by id without re-running it.
 */
const MAX_RETAINED_DELEGATIONS = 100;
const DELEGATION_MODEL_OPT_IN_GUIDANCE =
  'To authorize a model override, open Settings → Models, edit the service or account, expand its model Advanced settings, enable "Available for AI delegation", and save. Use an exact key from the delegation catalog; never guess a provider/model key.';
const DELEGATION_DEFAULT_MODEL_GUIDANCE =
  "Omit the `model` parameter on Task to use the definition's default model, or inherit the parent conversation's selected model when no default is pinned. Repeating the definition's own Default model key is the same as omitting `model`.";
export type DelegationStatus =
  | "running"
  | SubagentRunStatus
  | "stopped";

/**
 * One background delegation owned by the session runtime. `completion`
 * resolves when the delegate settles; `abort` stops the delegate's agent.
 */
export type DelegationRecord = {
  delegationId: string;
  /**
   * Chain id under which host-core keeps this Write/Edit subagent's own git
   * worktree in an isolated session (ADR 0329); absent otherwise.
   */
  worktreeKey?: string;
  /** This run verifiably executed in the session workspace (no worktree of
   * its own); persisted into the Task-row details so owner resolution after
   * a restart reads the same fact as it did live. */
  sessionWorktree?: boolean;
  /** Original Task transcript snapshot, available after its immediate result. */
  taskMessage?: UiMessage;
  taskTurnId?: string;
  /** `Task` tool call that spawned this delegate; owns its transcript rows. */
  parentToolCallId: string;
  agentName: string;
  modelId: string;
  thinkingLevel: AgentThinkingLevel;
  status: DelegationStatus;
  startedAt: number;
  completedAt?: number;
  result?: SubagentRunResult;
  completion: Promise<void>;
  resolveCompletion: () => void;
  abort: () => void;
  /**
   * Retained live handle of the delegate loop. Powers live progress reads
   * (context occupancy) and child steering; never outlives the record.
   * Absent only for records rebuilt without a live run.
   */
  run?: SubagentRun;
  /**
   * The run's single steering-wake control (see `run-control.ts`): the
   * live run's own control while it runs, disposed at its settlement.
   * Absent for recovered records that never had a live loop.
   */
  runControl?: RunControl;
  /**
   * The run's tool identity authority: minted once per run at spawn and
   * shared with its scoped tools, so execution-side lookups (an execution
   * id during the call, its raw provider id at any later point of the
   * run) resolve through this run alone.
   */
  toolIdentity?: SubagentToolIdentity;
  /** True when `TaskStop` asked for this stop, so an aborted run reads as
   * `stopped` rather than `aborted`. */
  stopRequested: boolean;
  /** System interruption preserves resume eligibility; explicit Stop wins. */
  parentErrorInterrupted?: boolean;
  turns: number;
  toolCalls: number;
  /** Cumulative billed spend reported by the delegate's provider requests,
   * merged by physical operation identity (never double-charged). */
  usage?: MessageUsage;
  /** Current estimated context occupancy of the delegate, when known.
   * An estimate, not spend: it says how full the child's window is. */
  contextTokens?: number;
  /** Live streamed content already folded into `contextTokens`: the
   * mid-stream re-read runs on content growth, never once per token. */
  streamedProgressChars?: number;
  /** Wake watermarks shared by consecutive waits, so a re-wait cannot fire
   * on progress a previous wait already reported. */
  wake: SubagentWakeState;
  lastToolName?: string;
  lastPhase?: AgentActivityAgentPhase;
  lastActivityAt: number;
  /** `prompt()` generation that started this run.
   * Resume-after-idle only waits for the current turn's delegates (D352). */
  startedEpoch: number;
  /** The settled report reached the parent's context once: through a
   * `TaskWait` result or the resume-after-idle prompt. Auto-delivery is a
   * single shot per record. */
  reportDelivered: boolean;
  /** Accepted successful descendant whose final report replaced this still
   * undelivered report for automatic delivery. Explicit disposition: this is
   * not a receipt, so `reportDelivered` stays false. */
  reportSupersededBy?: string;
  /** Stable chain identity; never appears in a tool parameter (ADR 0279). */
  delegateSessionId: string;
  /** Prior `delegationId` this run continues, when `Task.resume` was set. */
  resumedFrom?: string;
  /** Model the run kept before the resume could not re-resolve it (ADR 0279
   * §4): recorded so the parent can see that the delegate's binding moved. */
  modelChangedFrom?: string;
  /** `toolCallId`s of this run's calls that have not ended yet: dropped when the
   * run settles, so an aborted call cannot pin its captured arguments. */
  pendingToolCallIds?: Set<string>;
  /**
   * Newest installed self-handoff boundary of this run, once its checkpoint
   * write succeeded. Included in every later `Task` row snapshot, so a settled
   * row still names the boundary the chain honours.
   */
  handoffCheckpoint?: DelegationHandoffCheckpoint;
  /**
   * An installed boundary whose durable write failed. Kept on the record so
   * the live `Task` row and `TaskWait` report the fallback, not only the run
   * result that no snapshot reads yet.
   */
  handoffCheckpointError?: SubagentHandoffPersistenceError;
  /**
   * Delivered instructions this run was given, as durable records. The next
   * installed checkpoint carries them forward, so a later resume restores
   * every `Task` directive instead of only the ones with a child row.
   */
  handoffDirectiveRecords?: DelegationHandoffDirective[];
  /** Accepted child-steer message ids: a retried id is already applied. */
  steeredMessageIds?: Set<string>;
  /**
   * Live parent turn that receives this run's report, captured once at spawn
   * from the turn whose `Task` call started it. A run never wakes, joins, or
   * bills any other turn.
   */
  parentTurnId?: string;
  /** Immediate delegating parent run id; absent for root-owned runs. */
  parentDelegationId?: string;
  /** Parent delegation chain id (stable across the parent's resumes). */
  parentChainId?: string;
  /** Unified definition id this run executes. */
  agentId: string;
  /**
   * Ancestor agent ids of this execution, root first, excluding this
   * run's own agent: the dynamic cycle guard for nested spawns.
   */
  ancestorAgentIds?: readonly string[];
  /**
   * Effective session permission scope resolved at admission. New runs
   * always carry the current session value; the field is never written
   * from a definition or an ancestor record.
   */
  permissionScope?: GlobalPermissionMode;
  /** True while this run is blocked waiting for direct-child reports. */
  awaitingChildReports?: boolean;
  /** User-direct interventions delivered to this run, in delivery order. */
  userInterventions?: UserIntervention[];
  deliveredToParent?: boolean;
  childReportClaimed?: boolean; // in-flight implicit-consumption claim (ADR 0353)
  /**
   * Visible user/assistant text of a delegating run, held as the same
   * incremental direct-reply projection the root uses, for its children's
   * direct-parent `ReadParentConversation` (ADR 0353).
   */
  visibleHistory?: VisibleParentHistory;
};



function agentActivityEqual(
  left?: AgentActivity,
  right?: AgentActivity,
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

const DELEGATION_RESUME_PROMPT =
  "The following subagents have finished. Integrate their reports and continue the user's original task. Call TaskStop only if you have decided a still-running delegate should not continue.";
export const COMPACTION_FALLBACK_MARKER =
  "[automatic context recovery: older context was omitted after summary generation failed]";
/** Path-scoped rules are best-effort and must not stall a file tool turn. */
export const PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS = 2_000;
const PATH_SCOPED_INSTRUCTION_TOOLS = new Set([
  "Read",
  "Write",
  "Edit",
  "BrowserPreview",
]);
/** Tools whose `path` argument is rewritten, and which therefore must not run
 * concurrently against the same file (see `PathMutex`). */
const PATH_MUTATING_TOOLS = new Set(["Write", "Edit"]);
const CHAT_CORE_TOOL_NAMES = new Set(["Read", "Glob", "Grep", ASK_TOOL_NAME]);
const AGENT_CORE_TOOL_NAMES = new Set([
  "Read",
  "Glob",
  "Grep",
  "Write",
  "Edit",
  "Bash",
  ASK_TOOL_NAME,
  // The agent prompt mandates the session checklist for multi-step work, so
  // TodoWrite ships with the first request: a capability the model has to go
  // looking for is one it will not use.
  "TodoWrite",
  // The slash menu answers a user-invoked `/skill:<skill-id>` with an instruction to
  // call `Skill { id }` on the first turn (ADR 0219), and a capability the
  // model has to go looking for is one it will not use. Registration keeps its
  // own gate: the tool only exists when the catalog is non-empty.
  SKILL_TOOL_NAME,
]);
const MAX_ON_DEMAND_TOOL_PROMPT_ENTRIES = 64;
const MAX_TOOL_SEARCH_RESULT_NAMES = 24;


type ToolCatalogEntry = {
  name: string;
  description: string;
};

type PathInstructionResolution = {
  instructions?: ProjectInstructions;
  fallback: boolean;
};

function pathInstructionScope(path: string): string {
  const normalized = path.replaceAll("\\", "/");
  const slash = normalized.lastIndexOf("/");
  return slash >= 0 ? normalized.slice(0, slash) || "/" : ".";
}

/**
 * The single owner of one delegate's path-scoped instruction chain.
 *
 * A delegate starts from the project BASE chain — never the current nested
 * chain of whichever agent spawned it — and a resolved path replaces only
 * this owner's chain, visible on the child's next request. Generations make
 * stale resolutions inert: each claim takes the next generation, and a
 * result may apply only while its generation is still current and the owner
 * is alive. Disposal (settlement or cancellation) kills any in-flight claim.
 */
type DelegateInstructionOwner = {
  /** The chain currently promised to the child; starts as the BASE chain. */
  instructions: ProjectInstructions | undefined;
  generation: number;
  disposed: boolean;
  /** Recompose the child's system prompt from `instructions`, if given. */
  apply: ((instructions: ProjectInstructions | undefined) => void) | undefined;
};

/**
 * Appended for one automatic re-run after a turn that produced nothing the
 * user can see. Two shapes were observed: a wholly empty response, and a
 * finished conclusion written into reasoning while the visible text stayed
 * empty. The same nudge covers both, because both need the same next move.
 */
const SILENT_TURN_NUDGE = [
  "<no_output_recovery>",
  "Your previous turn ended with no visible text and no tool call, so the user saw nothing happen.",
  "Your reasoning is never shown to the user. If you already reached the answer, state it now in plain text.",
  "Otherwise continue the unfinished work, starting with one sentence about what you are doing.",
  "</no_output_recovery>",
].join("\n");

/**
 * Autonomous execution: collaboration prompts ask the model to
 * narrate progress ("Writing it now.") then call a tool. Models often emit
 * that narration as a finished assistant message with `finish_reason: stop`
 * and no toolCall, so the runtime treats it as the final answer and ends the
 * run mid-task (#43). One automatic continue with this nudge, then stop.
 */
const PROGRESS_TURN_NUDGE = [
  "<progress_only_recovery>",
  "Your last message announced next steps but contained no tool call, so the autonomous run would have stopped mid-task.",
  "Continue the task now: either call the tools for the work you just described, or write the final self-contained completion report.",
  "Do not announce intent without a tool call in the same message.",
  "</progress_only_recovery>",
].join("\n");

/**
 * Some OpenAI-style models emit their internal parallel-call wrapper as
 * assistant text (`to=multi_tool_use.parallel code:{"tool_uses":[…]}`) instead
 * of real tool calls. PI-Desktop has no such tool, so the whole batch lands as
 * prose and silently does nothing — the turn looks finished while no work ran.
 * Rare (2 occurrences across 255 recorded sessions) but indistinguishable from
 * a stuck agent when it happens.
 */
export function looksLikePseudoToolCall(text: string): boolean {
  return (
    text.includes("multi_tool_use.parallel") || text.includes('{"tool_uses":')
  );
}

/**
 * Automatic protection is on unless a caller explicitly disables it. The token
 * thresholds carried by the legacy settings shape are ignored: they are derived
 * from the active model's context window in `contextBudget`, because no single
 * configured number fits both a 32K and a 1M window.
 */
/** An abort the error classifier recognizes structurally, not by message. */
function turnAbortedError(message: string): Error {
  const error = new Error(message);
  error.name = "AbortError";
  return error;
}

/** Terminal, actionable text for a true hard-limit stop (ADR 0355). */
const CONTEXT_TOO_LARGE_MESSAGE =
  "This conversation exceeds the safe model context budget and no request was sent. Run Rebuild context (/rebuild, or the context inspector) to shrink the context, then continue: your history and pending message are preserved.";

export type PluginToolDef = {
  /** Present only on tools resolved from a user MCP server by Electron main. */
  mcpServerId?: string;
  /** Full exposed name (`plugin_<pluginIdSafe>_<toolName>`, D015). */
  name: string;
  description?: string;
  /** JSON schema for arguments (manifest agentTools[].schema). */
  parameters?: unknown;
  /** Declared plugin risk, when the plugin supplied a bounded value. */
  risk?: Risk;
  /**
   * @deprecated No longer consulted: the single open harness exposes every
   * plugin tool. Kept so older launch payloads still typecheck.
   */
  planSafeActions?: readonly string[];
};

export type AgentRuntimeOptions = {
  host: RuntimeHost;
  sessionId: string;
  /**
   * Resolved root agent definition (ADR 0354): the agent the user starts
   * this session from, already resolved by the launcher (any enabled
   * definition may root a session). Its `prompt` is the persona block and
   * its `tools` select the root's ordinary tools. Absent falls back to
   * the builtin `default` definition.
   */
  agentDefinition?: AgentDefinition;
  /**
   * Snapshot of the unified catalog (definitions + organization) this
   * execution tree runs under. Frozen for the session: descendants
   * inherit it unchanged, so organization edits cannot reparent running
   * work; a relaunch resolves a fresh one. Absent means the builtin
   * catalog (`default` + `general`, `general -> default`).
   */
  agentCatalog?: AgentCatalog;
  /** Durable host turn ID for the current prompt. */
  turnId?: string;
  sessionPermissionScope?: GlobalPermissionMode; // Session ceiling seeded at launch; absent = none known.
  resolveSessionPermissionScope?: () => Promise<GlobalPermissionMode | undefined>; // Current-session authority read at admission.
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  /** Persisted opt-in for retrying transient provider failures until success. */
  infiniteProviderRetry?: boolean;
  /** TypeSafe Jev credential, resolved by Electron main only when enabled. */
  jevApiKey?: string;
  /**
   * Additive user instructions from `APPEND_SYSTEM.md`, resolved by the
   * launcher. They sit after the platform/operational rules and before the
   * project instruction chain. `SYSTEM.md` is retired: it is never read here,
   * and the persona comes only from `agentDefinition.prompt`.
   */
  appendSystemPrompt?: string;
  /** Session-bound workspace root used for path-scoped instruction requests. */
  projectPath?: string;
  /** Remote tool root. Model requests and runtime state remain on this machine. */
  remoteWorkspace?: { hostKey: string; path: string };
  /**
   * An isolated session's git worktree (ADR 0329). Files, the extension cwd,
   * and edit bookkeeping use it; `projectPath` stays the project identity.
   */
  workspaceRoot?: string;
  /** Instructions resolved from the session's workspace. */
  projectInstructions?: ProjectInstructions;
  /** Durable project context loaded from host-owned project memory. */
  projectMemory?: string;
  /** Persisted transcript to seed the agent with (session isolation: each
   * session's agent carries only its own history). */
  history?: UiMessage[];
  /**
   * True only when `history` was served by the host's independent
   * delegation-run path (the sidecar boot opted in and the answer echoed
   * `delegationRuns: true`): non-structural child rows were omitted with
   * no shells, so every chain rebuilt from this seed still owes its full
   * recorded history and must lazy-fetch it before a resume seeds from
   * it — even a chain with zero child rows in memory. Absent/false keeps
   * the legacy rules (shell-marked rows, or a full older-host seed).
   */
  historyFromIndependentDelegationRuns?: boolean;
  /**
   * Per-call summaries the host sent for the calls this independent seed
   * shortened (`SessionDetail.delegationRunHistory`). Required whenever
   * `historyFromIndependentDelegationRuns` is true: the constructor
   * refuses an independent bootstrap without them, seeds each chain's
   * read statistics exactly as the legacy shell seed did, and validates
   * the lazy scoped fetch against each summary's distinct child count
   * before a shortened call's pending hydration may clear.
   */
  delegationRunHistory?: DelegationRunHistorySummary[];
  /** Latest host-owned checkpoint used only to rebuild model context. */
  compaction?: ContextCompactionRecord;
  /**
   * Whether the host serving `compaction`/`compactions` declared, on the
   * same read, that the chain is the validated chain (the startup
   * `compactionProvenance` echo through the sidecar gate). A non-empty
   * sourced chain without this declaration is refused at construction;
   * an empty/absent chain needs none because the complete raw history
   * serves instead (ADR 0365).
   */
  compactionProvenance?: boolean;
  /**
   * Every host-owned checkpoint, oldest first. The lifecycle selector needs the
   * whole chain to know the latest real compaction, whether a rebuild is in
   * effect, and whether an undo is available; `compaction` alone is legacy.
   */
  compactions?: ContextCompactionRecord[];
  compactionSettings?: ContextCompactionSettings;
  /**
   * Persistent delegation-wake defaults (AppSettings.subagentWakeup, already
   * normalized by the launcher). Seeds the session base every wait kind
   * shares before the first call; later launches refresh it through
   * `setSubagentWakeup`.
   */
  subagentWakeup?: SubagentWakeupSettings;
  /**
   * Persistent delegate self-handoff trigger (AppSettings.subagentSelfHandoff,
   * already normalized by the launcher). Absent means off; the live setter
   * refreshes it when the user saves settings.
   */
  subagentSelfHandoff?: SubagentSelfHandoffSettings;
  /**
   * Main-session auto self-handoff trigger (AppSettings.mainSelfHandoff,
   * already normalized by the launcher). Absent means off. Captured for the
   * life of this runtime: a settings save takes effect at the next prompt's
   * launch, which recreates the runtime through `matches` — an in-flight run
   * keeps the threshold it started with, exactly like a provider switch.
   * Delegates never inherit this setting.
   */
  mainSelfHandoff?: MainSelfHandoffSettings;
  /** Plugin agent tools to expose to the model this session. */
  pluginTools?: PluginToolDef[];
  /** Plugin skills advertised in the system prompt and loaded via `Skill`. */
  pluginSkills?: PluginSkillDef[];
  /** Trusted extensions enabled for this session (D387); loaded by
   * `loadTrustedExtensions()` before the first prompt. */
  trustedExtensions?: TrustedExtensionSpec[];
  /** Effective command shell selected by host-core for this session. */
  commandShell: CommandShellOption;
  /** Absolute per-session scratch directory for temporary files (D114).
   * Advertised to the model in the system prompt; host-core enforces it as
   * a second containment root. */
  scratchDir?: string;
  /** Content-addressed attachment blobs the host stored for this session.
   * Read only to replay a delegate's own image input; no new file boundary. */
  attachmentsDir?: string;
  onEvent: (envelope: AgentEventEnvelope) => void;
  /** Bounded diagnostics routed to the Electron logger, never the transcript. */
  onDiagnostic?: (diagnostic: AgentRuntimeDiagnostic) => void;
  /**
   * Provider resolved for each definition that pins one, keyed by its model
   * key. Main owns credential lookup, so a pinned provider that is missing
   * here is unavailable and the delegate must fail loudly rather than
   * silently run on the session's model.
   */
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Resolved keys explicitly opted into Task.model selection; pins alone grant no override. */
  subagentModelKeys?: string[];
};

export type AgentRuntimeDiagnostic = {
  kind: "compaction_failure" | "compaction_shape";
  sessionId: string;
  turnId?: string;
  requestId: string;
  data: Record<string, unknown>;
};

export type RuntimeMatchConfig = {
  /** Resolved root definition; compared by id + prompt + tools. */
  agentDefinition?: AgentDefinition;
  /** Catalog snapshot; compared in full (organization edits retire the runtime). */
  agentCatalog?: AgentCatalog;
  provider: RuntimeProviderConfig;
  thinkingLevel: SessionThinkingLevel;
  jevApiKey?: string;
  pluginTools?: PluginToolDef[];
  pluginSkills?: PluginSkillDef[];
  trustedExtensions?: TrustedExtensionSpec[];
  appendSystemPrompt?: string;
  projectInstructions?: ProjectInstructions;
  projectMemory?: string;
  projectPath?: string;
  /** Remote tool root. Model requests and runtime state remain on this machine. */
  remoteWorkspace?: { hostKey: string; path: string };
  workspaceRoot?: string;
  commandShell: CommandShellOption;
  subagentProviders?: Record<string, RuntimeProviderConfig>;
  /** Resolved keys explicitly opted into Task.model selection; pins alone grant no override. */
  subagentModelKeys?: string[];
  /**
   * Main-session auto self-handoff trigger. Compared like the provider: a
   * changed threshold retires the runtime so the next prompt captures it,
   * while an in-flight run is untouched.
   */
  mainSelfHandoff?: MainSelfHandoffSettings;
};

/** Tool calls ride in the assistant content array as `type: "toolCall"`. A
 * message that requested any is never a silent turn: the loop keeps going and
 * the user sees the tool activity. */
function trustedExtensionIds(specs: TrustedExtensionSpec[]): string {
  return specs.map((spec) => spec.id).sort().join("\n");
}

function messageRequestsTools(message: unknown): boolean {
  const content = isRecord(message) ? message.content : undefined;
  return (
    Array.isArray(content) &&
    content.some((part) => isRecord(part) && part.type === "toolCall")
  );
}

const PROGRESS_FORWARD_INTENT_PATTERNS = [
  /\b(?:about to|going to|will|next|then|still(?: need| have to)?|remaining|left to|working on|writing|reading|updating|implementing|checking|running|creating|fixing|reviewing|proceed(?:ing)?|continu(?:e|ing)|starting|moving on)\b/i,
  /(?:接下来|下一步|还需要|仍需|剩下|正在|将要|继续|开始)/i,
];
const PROGRESS_TERMINAL_LEAD =
  /^(?:done|all done|complete(?:d)?|finished|implemented|resolved|verified|successful(?:ly)?|the (?:approved )?(?:plan|goal) is complete)\b/i;

function hasProgressForwardIntent(text: string): boolean {
  return PROGRESS_FORWARD_INTENT_PATTERNS.some((pattern) => pattern.test(text));
}

/** Clearly forward-looking visible assistant text without a toolCall. */
export function isProgressOnlyAssistantTurn(message: unknown): boolean {
  if (!isRecord(message) || message.role !== "assistant") return false;
  if (messageRequestsTools(message)) return false;
  const content = isRecord(message) ? message.content : undefined;
  const text = assistantContent(content).text.trim();
  if (!text || !hasProgressForwardIntent(text)) return false;
  if (!PROGRESS_TERMINAL_LEAD.test(text)) return true;

  // A report can mention a completed step and still announce the next one.
  // Only recover a terminal-looking lead when a later clause carries the
  // forward intent that distinguishes it from a normal final report.
  return hasProgressForwardIntent(text.replace(PROGRESS_TERMINAL_LEAD, ""));
}

type CheckpointPersistResult = "persisted" | "oversized" | "failed";

type CompactionRetentionMode = "active_turn" | "completed_turn";

/**
 * A pi preparation plus the anchor the checkpoint is filed against.
 *
 * pi 0.84 dropped `firstKeptEntryId` from `CompactionPreparation`: the
 * compaction entry it writes *is* the boundary, so nothing needs to name the
 * first kept entry. We still record ours — it becomes
 * `ContextCompactionRecord.firstKeptMessageId`, which is persisted and reported
 * on `compaction_end` — so the Codex-shaped reshape below carries it alongside
 * pi's fields.
 */
type ShapedPreparation = CompactionPreparation & {
  firstKeptEntryId?: string;
};

function compactionRetentionMode(details: unknown): CompactionRetentionMode {
  // Checkpoints written before the task-boundary fix did not record whether
  // their retained users belonged to an in-progress turn. Treat those
  // records as active, but still reduce them to one latest user message so a
  // restart cannot restore a sequence of executable-looking old requests.
  return isRecord(details) && details.retainedTailMode === "completed_turn"
    ? "completed_turn"
    : "active_turn";
}

/**
 * The messages a stored checkpoint replays as real context after its summary.
 *
 * A checkpoint that recorded {@link COMPACTION_RETAINED_TAIL_SHAPE} keeps the
 * whole window it stored: it is a failed compaction's only record of the range
 * behind it, so narrowing the tail back to one user message would reinstate
 * exactly the amnesia the window fixes (#827). Records written before that
 * marker existed — and every successful checkpoint — keep the older
 * normalization: at most the latest user message, and none at all once the turn
 * is complete, so a restart cannot restore a sequence of executable-looking old
 * requests.
 */
function retainedTailForContext(
  value: unknown,
  details?: unknown,
): AgentMessage[] | undefined {
  if (!Array.isArray(value)) return undefined;
  // Both replayed shapes keep their whole persisted window: the recent window
  // of a failed summary, and a task-flow projection that already decided every
  // message in it.
  if (replayedTailShape(details)) {
    return (
      replayRetainedTail(value, {
        acceptMarkerMessages: replayedTailAcceptsMarkerMessages(details),
      }) ?? []
    );
  }
  const messages = value
    .filter(isRecord)
    .filter((message) => message.role === "user") as unknown as AgentMessage[];
  if (compactionRetentionMode(details) === "completed_turn") return [];
  const latestUser = messages.at(-1);
  return latestUser ? [latestUser] : [];
}

/**
 * The stable identity one replayed tail message keeps across the clones a
 * projection and a restart produce: role, timestamp, and content. Projections
 * clone user messages but preserve those fields, and a persisted tail
 * round-trips them through JSON unchanged, so the fingerprint matches a tail
 * copy against the checkpoint that owns it without matching a genuinely new
 * prompt that merely repeats an earlier text (which carries its own
 * timestamp). Used only to tell replayed context from raw input at the
 * absorb boundary; the transcript's own record identity stays object-based.
 */
function replayFingerprint(message: {
  role: string;
  timestamp: number;
  content?: unknown;
}): string {
  return `${message.role}\n${message.timestamp}\n${JSON.stringify(message.content ?? null)}`;
}

const MIN_COMMAND_TIMEOUT_SECONDS = 1;
/** Host safety bound so every spawn still has a finite deadline (D329). */
const MAX_COMMAND_TIMEOUT_SECONDS = 21_600;
/**
 * Schema ceiling for `Bash.timeout`, not an honoured duration. It has to admit
 * millisecond values models send, then the runtime reads those as seconds and
 * clamps to {@link MAX_COMMAND_TIMEOUT_SECONDS} (D273 / D329).
 */
const MAX_ACCEPTED_COMMAND_TIMEOUT = 100_000_000;
/**
 * Argument names models reach for instead of ours, mapped to the canonical
 * name. Every strong model has `file_path`/`query` burned in from pretraining
 * and sends them regardless of what the schema says, so the schema accepts both
 * spellings and {@link normalizeToolParams} folds the alias away before the
 * host sees the call (D273). Weaker models — issue #454 pinned longcat 2.0 —
 * reach for `filepath` / `filename` / `filePath` / `file` instead; folding
 * those the same way rescues the turn before the model gives up on the tool
 * and silently falls back to Bash.
 */
const PATH_ARG_ALIASES = {
  file_path: "path",
  filepath: "path",
  filePath: "path",
  filename: "path",
  fileName: "path",
  file: "path",
} as const;
const TOOL_PARAM_ALIASES: Record<string, Record<string, string>> = {
  Read: { ...PATH_ARG_ALIASES },
  Write: { ...PATH_ARG_ALIASES },
  Edit: { ...PATH_ARG_ALIASES },
  BrowserPreview: { ...PATH_ARG_ALIASES },
  Glob: { query: "pattern" },
  Grep: { query: "pattern" },
};
const TOOL_OUTPUT_UPDATE_THROTTLE_MS = 100;
const MAX_TOOL_PROGRESS_CHARS = 64 * 1024;
const TOOL_PROGRESS_TRUNCATION_MARKER =
  "\n\n[tool output progress truncated]\n\n";

function shellScratchVariable(shell: CommandShellOption): string {
  switch (shell.dialect) {
    case "powershell":
      return "$env:PI_SCRATCH_DIR";
    case "cmd":
      return "%PI_SCRATCH_DIR%";
    case "posix":
      return "$PI_SCRATCH_DIR";
  }
}

function shellSyntaxGuidance(shell: CommandShellOption): string {
  switch (shell.dialect) {
    case "powershell":
      return "Use native Windows PowerShell syntax and Windows paths such as `C:\\work\\file.txt` or `.\\file.txt`.";
    case "cmd":
      return "Use native cmd.exe syntax and Windows paths such as `C:\\work\\file.txt` or `.\\file.txt`.";
    case "posix":
      return "Use native POSIX shell syntax and forward-slash paths such as `/work/file.txt` or `./file.txt`.";
  }
}

export function formatScratchDirForShell(
  shell: CommandShellOption,
  scratchDir?: string,
): string | undefined {
  if (!scratchDir) return undefined;
  if (shell.dialect === "posix") {
    // POSIX shells (including Git Bash on Windows) require forward slashes.
    return scratchDir.replaceAll("\\", "/");
  }
  return scratchDir;
}

export function commandShellGuidance(
  shell: CommandShellOption,
  scratchDir?: string,
): string {
  const scratchVariable = shellScratchVariable(shell);
  const formattedScratch = formatScratchDirForShell(shell, scratchDir);
  const scratch = formattedScratch
    ? `The session scratch directory is \`${formattedScratch}\`; use ${scratchVariable} for it and keep temporary files there.`
    : `When PI_SCRATCH_DIR is available, use ${scratchVariable} for the session scratch directory and keep temporary files there.`;
  return [
    `Shell commands run through ${shell.label} (${shell.id}). The protocol tool remains named Bash for compatibility, even when the active shell is PowerShell or cmd.`,
    shellSyntaxGuidance(shell),
    scratch,
  ].join(" ");
}

/**
 * The `description` argument is display metadata the user sees in place of the
 * raw command. It is kept optional in the schema so providers, logs, and older
 * callers that only send `command` keep working, and it never reaches the
 * runner: execution, permissions, timeout, output, and safety checks are
 * unaffected by whether a call carries it.
 */
const BASH_DESCRIPTION_PARAM_GUIDANCE =
  'Short, active-voice title of the command\'s user-facing purpose, for example "Install dependencies". Display metadata only: the command still runs exactly as written and every permission and safety check applies unchanged.';

/**
 * The `description` argument of an asktool call is display metadata: the user
 * sees it in the collapsed transcript row instead of the raw first question. It
 * is advertised as optional so callers that send only `questions` keep working,
 * and it never reaches the ask request, the card, or the recorded answers.
 */
const ASK_TOOL_DESCRIPTION_PARAM_GUIDANCE =
  'Optional short, user-facing, task-focused summary of what the questions are about, for example "Choose the deployment target". Display metadata only: the questions, their options, the answers the user gives, and every permission and execution rule are unchanged by it.';

function commandShellToolDescription(
  shell: CommandShellOption,
  scratchDir?: string,
): string {
  const formattedScratch = formatScratchDirForShell(shell, scratchDir);
  return [
    `Run a non-interactive command through ${shell.label} in the workspace root.`,
    "The protocol tool remains named Bash for compatibility; write commands for the active shell dialect.",
    shellSyntaxGuidance(shell),
    `The session scratch directory variable is ${shellScratchVariable(shell)}.`,
    `An optional timeout from 1 to ${MAX_COMMAND_TIMEOUT_SECONDS} seconds may be supplied; without it, the command defaults to a 60-second timeout.`,
    'Describe a command the user will care about with `description`: a short, active-voice title of its user-facing purpose, for example "Install dependencies", so the interface shows intent instead of the raw command text. It labels the command for the user; it never replaces or alters the command that runs, its permissions, its timeout, or any safety check.',
    ...(formattedScratch ? [`The session scratch directory is ${formattedScratch}.`] : []),
  ].join(" ");
}

/**
 * A canonical argument that an alias can stand in for. It has to be optional in
 * the schema — the alias satisfies it — so {@link requireAliasedParams} enforces
 * "exactly one spelling" after {@link normalizeToolParams} has run.
 */
function pathParam(description: string) {
  return Type.Optional(Type.String({ description }));
}

/** The alias spelling of `canonical`, accepted but never advertised as first choice. */
function aliasParam(canonical: string) {
  return Type.Optional(
    Type.String({ description: `Alias for \`${canonical}\`.` }),
  );
}

/**
 * Fails a call that named neither the canonical argument nor its alias. Without
 * this the now-optional canonical argument would reach the host as `undefined`
 * and surface as a confusing host-side error instead of a schema one.
 */
function requireAliasedParams(toolName: string, params: unknown): void {
  const aliases = TOOL_PARAM_ALIASES[toolName];
  if (!aliases || !isRecord(params)) return;
  for (const canonical of new Set(Object.values(aliases))) {
    if (params[canonical] !== undefined) continue;
    // A weaker model that keeps hitting this error gives up on the tool and
    // silently switches to Bash (issue #454). Naming the accepted spellings and
    // showing a minimal example lets the next call self-correct instead of the
    // whole turn falling back to shell.
    const acceptedAliases = Object.keys(aliases).filter(
      (alias) => aliases[alias] === canonical,
    );
    const aliasHint =
      acceptedAliases.length > 0
        ? ` (the alias${acceptedAliases.length > 1 ? "es" : ""} ${acceptedAliases
            .map((name) => `\`${name}\``)
            .join(", ")} ${acceptedAliases.length > 1 ? "are" : "is"} also accepted)`
        : "";
    throw Object.assign(
      new Error(
        `Invalid arguments for ${toolName}: \`${canonical}\` is required${aliasHint}. Example: {"${canonical}": "..."}.`,
      ),
      { errorCode: "INVALID_ARGUMENT" },
    );
  }
}

/**
 * Folds aliased argument names onto the canonical ones and reads a Bash
 * `timeout` that arrived in milliseconds as seconds (D273). Both rewrites are
 * silent: the call succeeds as the model intended rather than costing a turn on
 * a validation error the model cannot see. Returns `params` unchanged when
 * there is nothing to rewrite so the common path allocates nothing.
 */
function normalizeToolParams(toolName: string, params: unknown): unknown {
  if (!isRecord(params)) return params;
  const aliases = TOOL_PARAM_ALIASES[toolName];
  // A value above the honoured seconds ceiling is the millisecond habit (D273 /
  // D329). In-range values, including 600 and 1800, are seconds the agent chose.
  const timeoutIsMs =
    toolName === "Bash" &&
    typeof params.timeout === "number" &&
    Number.isFinite(params.timeout) &&
    params.timeout > MAX_COMMAND_TIMEOUT_SECONDS;
  const aliased = aliases
    ? Object.keys(aliases).filter((alias) => params[alias] !== undefined)
    : [];
  if (aliased.length === 0 && !timeoutIsMs) return params;
  const next = { ...params };
  for (const alias of aliased) {
    const canonical = aliases![alias];
    // The canonical spelling wins if a call carries both; either way the alias
    // is dropped so the host and the transcript never see it.
    if (next[canonical] === undefined) next[canonical] = next[alias];
    delete next[alias];
  }
  if (timeoutIsMs) {
    // Above the honoured seconds ceiling is milliseconds (D273 / D329).
    next.timeout = Math.min(
      MAX_COMMAND_TIMEOUT_SECONDS,
      Math.max(
        MIN_COMMAND_TIMEOUT_SECONDS,
        Math.round((params.timeout as number) / 1000),
      ),
    );
  }
  return next;
}

function commandTimeoutMs(params: unknown): number {
  const timeout = isRecord(params) ? params.timeout : undefined;
  if (timeout === undefined) return DEFAULT_COMMAND_TIMEOUT_MS;
  if (
    typeof timeout !== "number" ||
    !Number.isFinite(timeout) ||
    timeout < MIN_COMMAND_TIMEOUT_SECONDS
  ) {
    throw Object.assign(
      new Error(
        `Invalid timeout: must be a finite number of seconds between ${MIN_COMMAND_TIMEOUT_SECONDS} and ${MAX_COMMAND_TIMEOUT_SECONDS}`,
      ),
      { errorCode: "INVALID_ARGUMENT" },
    );
  }
  if (timeout > MAX_COMMAND_TIMEOUT_SECONDS) {
    throw Object.assign(
      new Error(
        `Invalid timeout: maximum is ${MAX_COMMAND_TIMEOUT_SECONDS} seconds`,
      ),
      { errorCode: "INVALID_ARGUMENT" },
    );
  }
  const timeoutMs = Math.ceil(timeout * 1000);
  return timeoutMs;
}

function appendToolProgress(current: string, chunk: string): string {
  const combined = `${current}${chunk}`;
  if (combined.length <= MAX_TOOL_PROGRESS_CHARS) return combined;
  const codePoints = Array.from(combined);
  const marker = Array.from(TOOL_PROGRESS_TRUNCATION_MARKER);
  const remaining = Math.max(0, MAX_TOOL_PROGRESS_CHARS - marker.length);
  const head = Math.ceil(remaining * 0.6);
  const tail = remaining - head;
  return `${codePoints.slice(0, head).join("")}${TOOL_PROGRESS_TRUNCATION_MARKER}${
    tail > 0 ? codePoints.slice(-tail).join("") : ""
  }`;
}

/**
 * Model-visible text for one host tool content block. Besides plain `text`
 * blocks, MCP servers return file bodies as embedded text resources and large
 * payloads as resource links (github-mcp-server `get_file_contents` sends a
 * status line plus one of these), so dropping them next to a sibling text
 * block hides the actual result from the model. Binary resources and other
 * block kinds have no text to show and stay out of the text channel.
 */
function hostContentBlockText(block: unknown): string | undefined {
  if (!isRecord(block)) return undefined;
  if (block.type === "text" && typeof block.text === "string") return block.text;
  if (
    block.type === "resource" &&
    isRecord(block.resource) &&
    typeof block.resource.text === "string"
  ) {
    return block.resource.text;
  }
  if (block.type === "resource_link" && typeof block.uri === "string") {
    const name = typeof block.name === "string" && block.name.trim()
      ? `${block.name.trim()}: `
      : "";
    return `[resource link] ${name}${block.uri}`;
  }
  return undefined;
}

/**
 * JSON text fallback for a host result that produced no text blocks. Image
 * `data` and resource `blob` bytes stay off the text channel; type, mimeType,
 * and uri remain so the model still sees what was attached.
 */
function withoutInlineBinary(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((entry) => withoutInlineBinary(entry));
  if (!isRecord(value)) return value;
  const next: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (key === "data" && value.type === "image") continue;
    if (key === "resource" && value.type === "resource" && isRecord(entry)) {
      const resource: Record<string, unknown> = {};
      for (const [resourceKey, resourceValue] of Object.entries(entry)) {
        if (resourceKey === "blob") continue;
        resource[resourceKey] = withoutInlineBinary(resourceValue);
      }
      next.resource = resource;
      continue;
    }
    next[key] = withoutInlineBinary(entry);
  }
  return next;
}

function estimateToolTokenUsage(
  model: Model<Api>,
  toolCallId: string,
  toolName: string,
  args: unknown,
  result: unknown,
  isError: boolean,
  timestamp: number,
): ToolTokenUsage {
  const toolCall = {
    role: "assistant" as const,
    content: [
      {
        type: "toolCall" as const,
        id: toolCallId,
        name: toolName,
        arguments: toJsonObject(isRecord(args) ? args : { value: args }),
      },
    ],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: usageToPi(undefined),
    stopReason: "toolUse" as const,
    timestamp,
  } satisfies AssistantMessage;
  const toolRow = {
    id: toolCallId,
    role: "tool" as const,
    content: safeJson(result),
    createdAt: new Date(timestamp).toISOString(),
    toolCallId,
    toolName,
    toolResult: result,
    toolStatus: isError ? ("error" as const) : ("success" as const),
    isError,
  } satisfies UiMessage;
  const resultMessage = toolResultFromUi(toolRow, timestamp);
  const argumentTokens = estimateTokens(toolCall);
  const resultTokens = estimateTokens(resultMessage);

  return {
    argumentTokens,
    resultTokens,
    totalTokens: argumentTokens + resultTokens,
    estimated: true,
  };
}

/** host-core's `worktree.delegate.settle` result (ADR 0329). */
export type DelegateWorktreeSettlement =
  | { result: "none" }
  | { result: "noChanges" }
  | { result: "merged"; commits: number }
  | { result: "conflict"; files: string[] }
  | { result: "notMerged"; reason: string }
  | { result: "kept" };

/** The line appended to a delegate's report about its worktree. */
export function delegateWorktreeNote(settlement: DelegateWorktreeSettlement, resume: string): string {
  switch (settlement.result) {
    case "merged":
      return `Isolated worktree: merged ${settlement.commits} commit(s) into the session workspace.`;
    case "noChanges":
      return "Isolated worktree: no file changes; the worktree was removed.";
    case "conflict":
      return `Isolated worktree: NOT merged. These files conflict with the session workspace: ${settlement.files.join(", ")}. Continue with ${resume} to resolve them in the subagent's worktree; the merge is retried when it ends.`;
    case "notMerged":
      return `Isolated worktree: not merged yet (${settlement.reason}). Continue with ${resume} to retry.`;
    case "kept":
      return `Isolated worktree: the run did not complete, so its changes were kept unmerged. Continue with ${resume} to finish them.`;
    default:
      return "";
  }
}

/**
 * System-prompt rules for an isolated session (ADR 0329): the workspace is a
 * separate git worktree that the user merges from the app.
 */
export function isolatedWorkspaceGuidance(): string {
  return [
    "Isolated session: the advertised workspace is a separate git worktree on its own branch; the user's main project checkout is outside it.",
    "Edit, build, and test only inside this workspace and never change files in the main checkout.",
    "The worktree is a fresh checkout, so install dependencies first when a build or test needs them.",
    "Start dev servers only on the 10 ports beginning at the PI_PORT environment variable.",
    "Do not switch branches, rebase, or reset in this worktree; the user merges its branch into the project from the app.",
    "To resolve a merge conflict here, remove the conflict markers from text files, and stage binary or deleted files with git add or git rm.",
    "MCP tools act on the main project, not on this workspace.",
    "Subagents that can Write or Edit work in their own worktrees and are merged back when they finish; their report states the merge result.",
  ].join(" ");
}

export class DesktopAgentRuntime {
  private agent: Agent;
  private models: Models;
  private model: Model<Api>;
  private turnId?: string;
  private disposed = false;
  readonly sessionId: string;
  private agentId: AgentId;
  /** Resolved root definition (ADR 0354); `agentId` mirrors its id. */
  private agentDefinition: AgentDefinition;
  /** Catalog snapshot frozen for this execution tree. */
  private agentCatalog: AgentCatalog;
  private provider: RuntimeProviderConfig;
  private thinkingLevel: SessionThinkingLevel;
  private host: RuntimeHost;
  private onEvent: (envelope: AgentEventEnvelope) => void;
  private onDiagnostic: (diagnostic: AgentRuntimeDiagnostic) => void;
  private streamSink: StreamCoalescer;
  private baseSystemPrompt: string;
  private appendSystemPrompt?: string;
  private currentAssistant?: UiMessage;
  /**
   * The last settled root assistant row of this run, held as the finality
   * promotion candidate until tool activity retires it or the terminal
   * boundary promotes it. Reset per run; never a persisted reference.
   */
  private finalityCandidate?: FinalityCandidate;
  /** Calls whose identity settled while their arguments were still streaming. */
  private readonly toolArgsPreparation = createToolArgsPreparation();
  /** Block-level thinking phase for the live assistant bubble. */
  private readonly thinkingPhase = createThinkingPhaseTracker();
  private pluginTools: PluginToolDef[];
  private pluginSkills: PluginSkillDef[];
  private trustedExtensionSpecs: TrustedExtensionSpec[];
  private extensionRunner?: TrustedExtensionRunner;
  private trustedExtensionLoad?: Promise<void>;
  private extensionSessionName?: string;
  private extensionTurnIndex = 0;
  /** Headers an extension edited in `before_provider_headers` for the current turn. */
  private extensionProviderHeaders?: Record<string, string>;
  /** Snapshot definitions by id (ADR 0354). */
  private definitionsById: Map<string, AgentDefinition>;
  /** Enabled definition ids in the snapshot. */
  private enabledIds: Set<string>;
  private subagentProviders: Record<string, RuntimeProviderConfig>;
  private subagentModelKeys: Set<string>;
  /** On-demand Task.model grants; never mixed into launch opt-in matching. */
  private subagentOverrideProviders: Record<string, RuntimeProviderConfig>;
  /**
   * Background delegations of this session (ADR 0089). `Task` starts one and
   * returns; `TaskWait`/`TaskList`/`TaskStop` drive it afterwards.
   */
  private delegations = new Map<string, DelegationRecord>();
  /**
   * Per-spawn context for in-flight user-direct continues, keyed by the
   * synthetic Task call id: the direct parent run the continue route
   * resolved for that spawn (absent for a root-owned chain) and any
   * images it carries. Lives only while that spawn executes — there is
   * no session-global pending-parent truth.
   */
  private readonly pendingUserSpawns = new Map<string, { parentDelegationId?: string; images?: ImageContent[] }>();
  private pendingParentReservations = new Map<string, Set<Promise<void>>>();
  /** Idempotency ledger for user-direct input: messageId -> new delegationId. */
  private readonly appliedContinueMessageIds = new Map<string, string>();
  /** Atomic spawn admission reservations (ADR 0353): slots held between
   * the cap check and record registration, plus chains already claimed
   * by an in-flight resume, so parallel spawns cannot race past either. */
  private readonly spawnAdmission = createSpawnAdmissionState();
  /** In-flight cold-seed history fetches by chain id: parallel resumes of
   * one chain join the same fetch/merge instead of racing two snapshots
   * into the transcript (the loser re-validates the fresh chain after). */
  private readonly delegationHistoryFetches = new Map<string, Promise<void>>();
  /**
   * Chains rebuilt from an independent delegation-run boot seed whose full
   * recorded history has not been fetched yet, keyed by delegate session
   * id. The boot omitted their non-structural child rows without leaving
   * shells, so shell detection alone cannot tell these chains owe a fetch
   * — membership here is the proof, and a chain stays a member until a
   * fetch merges its authoritative rows. Live rows appended after boot
   * never clear membership (the snapshot predates them; the merge keeps
   * them). Empty on every legacy boot.
   */
  private readonly pendingIndependentDelegationHistory = new Set<string>();
  /**
   * Expected completeness floors for pending independent-boot chains,
   * from the host's `delegationRunHistory` summaries: per delegate
   * session, the shortened calls with their distinct child counts and
   * the boot-retained row ids attributing them. A pending chain clears
   * only when the validated fetch meets every floor; absent here means
   * the chain never shortened anything (or the boot was legacy).
   */
  private readonly expectedIndependentDelegationHistory = new Map<
    string,
    Array<{ callId: string; childCount: number; retainedIds: string[] }>
  >();
  /** In-flight user continues by messageId: parallel duplicates join the
   * same spawn instead of forking the chain a second time (ADR 0353). */
  private readonly pendingContinues = new Map<
    string,
    Promise<AgentContinueSubagentResponse>
  >();
  /**
   * Delegations rebuilt from persisted history. Read-only: they have no run
   * handle, timer, or completion promise, and only answer `TaskList`/`TaskWait`.
   */
  private readonly recoveredDelegations = new RecoveredDelegationCatalog();
  /**
   * Report batches waiting for the acceptance boundary: a `TaskWait` result or
   * the idle resume prompt counts as delivered only once pi accepts the
   * complete message into the parent transcript.
   */
  private readonly deliveryReceipts = new DeliveryReceipts();
  /**
   * Receipt logs owned by delegating runs, keyed by the owning record's
   * delegationId. A nested run's TaskWait batches register here — never in
   * the root log — so identical tool call ids in sibling runs never consume
   * each other, and a root `clear()` (agent_end/dispose) drops no nested
   * run's pending receipt: an unclaimed report stays pending for its owner.
   * An entry lives exactly as long as its run; settlement drops it unmarked.
   */
  private readonly runDeliveryReceipts = new Map<string, DeliveryReceipts>();
  /** Resumable chains rebuilt from the transcript and updated as Task settles. */
  private readonly delegationChains = new DelegationChainRegistry();
  /** Transcript rows used to rebuild a resumed delegate's context (ADR 0279):
   * the seed history at launch plus every row this session's delegates emit.
   * Chain replay selects rows by `parentToolCallId`, so parent rows never
   * enter a resumed delegate's seed. Live parent text is NOT recorded here:
   * it lives in the separate append-only visible projection below, so this
   * array's existing consumers see exactly what they saw before. */
  private readonly transcriptHistory: UiMessage[];
  /** Visible parent user/assistant text for `ReadParentConversation`:
   * seeded from the launch history under the shared eligibility rule, then
   * appended only at real ingress (prompt, user steering) and at the
   * settled-assistant publish boundary. Never compacted, never derived
   * from model messages. */
  private readonly visibleParentHistory: VisibleParentHistory;
  /** Row ids already in `transcriptHistory` from live delegate events, so a
   * retried stream appends once. */
  private readonly appendedDelegationRowIds = new Set<string>();
  /** Name and arguments of a delegate's in-flight call: `tool_end` carries the
   * result only, and the row a resume replays needs both. */
  private readonly delegateToolCalls = new Map<
    string,
    { name: string; args: unknown }
  >();
  /** The prompt this runtime composed last, so a mid-turn refresh can tell its
   * own prompt from a transient variant it must not clobber. */
  private composedSystemPrompt?: string;
  /** Set when a refresh was skipped because a transient prompt variant owned the
   * live prompt; that variant's cleanup applies it once the prompt is restored. */
  private resumablePromptStale = false;
  /** Set by `abort` / `dispose` so a finishing delegate cannot restart the parent. */
  private runCancelled = false;
  /**
   * Permission scope of the delegate currently executing one tool call,
   * keyed by tool call id (ADR 0089). The host reads it on `tools.execute` and
   * resolves the delegate's permission under it instead of the session identity.
   */
  private delegatePermissionScopes = new Map<string, GlobalPermissionMode>();
  private sessionPermissionScope?: GlobalPermissionMode; private resolveSessionPermissionScope?: AgentRuntimeOptions["resolveSessionPermissionScope"];
  /** Worktree key of the delegate executing one tool call (ADR 0329). */
  private delegateWorktrees = new Map<string, string>();
  /** Serializes same-path mutations across the parent and its delegates. */
  private writeLocks = new PathMutex();
  /** Complete tool registry; only the active subset is sent to the provider. */
  private toolCatalog = new Map<string, AgentTool>();
  /** Tools intentionally omitted from the initial provider request. */
  private deferredToolNames = new Set<string>();
  /** Deferred tools activated for this runtime and declaration epoch. */
  private activeDeferredToolNames = new Set<string>();
  private declarationPolicy?: ToolDeclarationPolicy;
  private trackToolActivation = false;
  private activationHydrated = false;
  private scratchDir?: string;
  private projectPath?: string;
  private attachmentsDir?: string;
  private remoteWorkspace?: { hostKey: string; path: string };
  /** Set only for an isolated session; see `RuntimeConfig.workspaceRoot`. */
  private workspaceRoot?: string;
  private commandShell: CommandShellOption;
  private baseProjectInstructions?: ProjectInstructions;
  private projectInstructions?: ProjectInstructions;
  private projectMemory?: string;
  /** Per-prompt claims prevent repeated path-resolution RPCs for one directory. */
  private pathInstructionClaims = new Map<
    string,
    Promise<PathInstructionResolution>
  >();
  /**
   * Per-delegate path-instruction owners, keyed by delegation id. Each entry
   * is the single owner of one child's instruction chain: it starts from the
   * project BASE chain, is replaced only by that child's own resolved paths,
   * and dies with the delegation. It never touches the root's chain.
   */
  private delegateInstructionOwners = new Map<string, DelegateInstructionOwner>();
  /* Timing anchors (D137). `requestStartedAt` marks the moment the agent is
   * free to issue the next provider request — turn start, or the last tool
   * result coming back — so `providerWaitMs` below is the model's own latency
   * rather than the whole turn. With parallel tool calls the last one wins,
   * which is the correct anchor: the request goes out once all have resolved. */
  private requestStartedAt?: number;
  private streamStartedAt?: number;
  /**
   * One generation-throughput sampler for the whole parent session. The
   * same collector the child runs use, so both sessions measure the identical
   * figure: settled-only, exact provider output (reasoning included) over one
   * complete request's full invocation-to-completion span, consumed
   * single-shot by a settled complete `message_end`.
   */
  private readonly generationThroughput = new GenerationThroughputSampler();
  private agentActivity?: AgentActivity;
  /** Targets of the in-flight parent wait; live snapshots refresh this set. */
  private delegationWaitTargets?: DelegationRecord[];
  /**
   * Wake configuration the session's waits use. Replaced only by launch
   * options and `setSubagentWakeup` (live settings change). It exclusively
   * owns wait timing for `TaskWait`, `TaskList`, and the idle resume alike;
   * no per-call control can shadow or rewrite it.
   */
  private sessionWakeup: ResolvedSubagentWakeupSettings =
    normalizeSubagentWakeupSettings(undefined);
  /**
   * Self-handoff trigger every delegate of this session inherits at spawn.
   * Replaced only by launch options and `setSubagentSelfHandoff`; a run that
   * already started keeps the trigger it was spawned with.
   */
  private sessionSelfHandoff: ResolvedSubagentSelfHandoffSettings =
    normalizeSubagentSelfHandoffSettings(undefined);
  /**
   * Main-session auto self-handoff trigger captured at launch. Unlike the
   * delegate trigger there is no live setter: `matches` compares it, so a
   * saved change retires this runtime at the next prompt boundary and the
   * replacement captures the new value.
   */
  private sessionMainSelfHandoff: ResolvedMainSelfHandoffSettings =
    normalizeMainSelfHandoffSettings(undefined);
  /**
   * Main-session self-handoff bookkeeping: the very counters a delegate
   * run keeps (`subagent-handoff.ts`), driven here with a context-tokens
   * snapshot whose threshold is the resolved main trigger. Sharing the
   * state type and the decision function keeps the unanswered, invalid
   * submission, and no-progress safeguards — and the two-tool-call rearm
   * after a rollover that left the threshold satisfied — identical for
   * both owners instead of forking a second state machine.
   */
  private mainHandoffState: SubagentHandoffState = createSubagentHandoffState(Date.now());
  /**
   * The runtime-owned handoff runner for this session: decides, sends the
   * isolated no-tool summary on the current model, validates the reply,
   * installs through the callback below, and settles the shared protocol
   * counters. One runner for the session's lifetime (boundaries are
   * serialized by the agent loop); cancelled per-turn, disposed with the
   * runtime. Its failure fingerprint replaces the old install-write
   * fingerprint: after a failed attempt the identical boundary waits.
   */
  private readonly mainHandoffRunner: RuntimeHandoffRunner =
    createRuntimeHandoffRunner();
  /**
   * Bumped by abort/dispose/run-reset so an attempt decided under an older
   * turn identity can never install after cancellation, even if its
   * provider request settles late. The runner's own cancel signal aborts
   * the request; this epoch is the install-side freshness proof.
   */
  private mainHandoffAttemptEpoch = 0;
  /** One-shot listeners re-evaluating an in-flight wake-aware wait. */
  private readonly wakeWaiters: ReturnType<typeof createWakeWaiterRegistry>;
  private delegationCoordinator?: ReturnType<typeof createDelegationCoordinator>;
  private providerResponseStatus?: number;
  private providerRetryHeaders?: Record<string, string>;
  /**
   * Test seam (same precedent as `providerRetryHeaders` above): scripted
   * summary-failure suites pin the handoff retry backoff to zero instead
   * of sleeping through real transient backoff. Production never sets
   * this; the runner's bounded default applies.
   */
  private handoffRetryDelayMs?: (retryAttempt: number) => number;
  /**
   * Test seam (same precedent as `handoffRetryDelayMs` above): fired
   * synchronously at the top of the checkpoint preparation reader
   * (`tailTokens`), i.e. inside a transaction's preparation and before
   * its post-preparation cancel check. Fixture tests land an explicit
   * `abort()` in that exact precommit window deterministically instead
   * of racing sleeps. Production never sets this.
   */
  private checkpointPreparationReadHook?: () => void;
  /**
   * Size and message count of the provider attempt in flight. A failed request
   * has to be correlatable with how much context it carried, and on a network
   * failure the request never returns a response to read it from (issue #234).
   */
  private providerRequestBytes?: number;
  private providerRequestMessages?: number;
  /**
   * The estimate that describes the provider attempt in flight, parked by
   * `streamFn` and consumed when that attempt settles with a usage report.
   * Without the pair there is nothing to measure the estimator against.
   */
  private inFlightContextEstimate?: ContextCalibration;
  private readonly contextCalibration = new ContextEstimateCalibration();
  /**
   * Transport cause of the last provider attempt that rejected before any
   * response arrived, captured where the original Error still exists. pi-ai
   * only forwards a flattened `errorMessage`, so without this the real errno is
   * gone before classification and `fetch failed` reaches the log as
   * `networkCategory: "unknown"` (issue #234).
   */
  private providerFetchFailure?: ProviderFetchFailure;
  /**
   * Consecutive-failure policy for the shared undici pool. Rebuilding the pool
   * is a process-wide action, so the evidence stays per session and the pool is
   * rebuilt only when the same origin keeps failing unanswered (issue #234).
   */
  private readonly providerTransportHealth: ProviderTransportHealth =
    createProviderTransportHealth();
  private pendingProviderRetry?: ReturnType<typeof classifyAgentError>;
  /** Non-429 setup + stream failures since the last successful response. */
  private providerTransientRetryAttempt = 0;
  /** Shared OpenCode-style 429 retry count across setup and stream phases. */
  private providerRateLimitRetryAttempt = 0;
  /** Opt-in mode removes only the retry-count ceiling; abort and backoff stay intact. */
  private infiniteProviderRetry = false;
  private jevApiKey?: string;
  private activeProviderRetryAttempt = 0;
  private providerRetryInProgress = false;
  private suppressProviderRetryRunEnd = false;
  private providerRetryAbort?: AbortController;
  /* Silent-turn recovery: a turn that ends with no tool call and no visible
   * text is invisible to the user. 15 of 255 recorded sessions ended a turn
   * that way, and every one of them was followed by the user typing "继续".
   * One automatic re-run per prompt, then the failure becomes visible. */
  private pendingSilentTurnRerun = false;
  private silentTurnRerunAttempted = false;
  /**
   * The first settled reply to a current Host-ledger completion notice may
   * need no acknowledgement (D446). Spent by that reply, and revoked as soon
   * as accepted user steering enters the model context.
   */
  private allowSilentCompletion = false;
  private silentTurnRerunInProgress = false;
  private suppressSilentTurnRunEnd = false;
  /** Autonomous plan/goal execution: one progress-only continue (#43). */
  private autonomousExecution = false;
  private pendingProgressTurnRerun = false;
  private progressTurnRerunAttempted = false;
  private progressTurnRerunInProgress = false;
  private suppressProgressTurnRunEnd = false;
  private activeToolCalls = new Map<
    string,
    { toolName: string; args: unknown; startedAt: number }
  >();
  private pendingAskTools = new Map<
    string,
    {
      request: AskToolRequest;
      resolve: (answers: Array<string[] | null>) => void;
    }
  >();
  /** Host failures need to reach pi-agent-core's tool error channel without
   * discarding the structured diagnostics returned in `details`. */
  private failedHostToolCalls = new Set<string>();
  /** Per-prompt mutation failures provide one recovery attempt, then stop. */
  private mutationFailureCounts = new Map<string, number>();
  /** `<failure key> <error code>` pairs that already spent their free retry. */
  private mutationRecoveryGraces = new Set<string>();
  /** Tool-call ownership keeps concurrent delegates' mutation budgets apart. */
  private mutationOwners = new Map<string, string>();
  /** Caller-scope views over the live delegation registry (ADR 0353). */
  private readonly delegationScope = new DelegationScope(this.delegations, this.mutationOwners);
  /**
   * The model context that owns each running delegate tool call. A delegate
   * owns its own conversation (ADR 0062), so a context-derived decision inside
   * a tool — the repeated `Skill` load is the first — reads the delegate's
   * messages through this entry instead of this runtime's. Absent for the
   * session runtime's own calls.
   */
  private readonly delegateCallContexts = new Map<
    string,
    () => readonly AgentMessage[]
  >();
  /** Same-message Skill calls share source-order duplicate suppression. */
  private readonly skillBatches = new WeakMap<AgentMessage, SameBatchSkillLoads>();

  /** Why the recovery guard ended the turn, pending its visible error row. */
  private pendingMutationTermination?: {
    kind: "edit" | "patch-command";
    target: string;
    lastErrorCode?: string;
  };
  private terminatingToolCalls = new Set<string>();
  private delegateMutationTerminations = new Map<string, { code: string; message: string }>();
  /**
   * The session transcript: the ordered records every context view reads, and
   * the provider-safe entry view derived from them. This runtime supplies only
   * how a persisted row becomes the message it stands for — prompt content, the
   * system journal, tool results, the bound model frame — while ordering,
   * failure rules, tool pairing, and window reads belong to the transcript;
   * see `session-transcript.ts`.
   */
  private readonly transcript = new SessionTranscript(this.transcriptReaders());
  private readonly systemJournal = new SystemTranscriptJournal();
  /**
   * The boundary the last captured checkpoint was filed at, with its position
   * among replayable entries.
   *
   * Installing a checkpoint splices its entry into the live transcript, which
   * may name the same durable row differently (a tool result is recorded under
   * the provider's call id there). The captured position is what lets an
   * install find that boundary again without guessing.
   */
  private durableBoundary?: { throughMessageId: string; ordinal: number };
  private composedSections: Record<string, string> = {};
  private activeCompaction?: ContextCompactionRecord;
  /**
   * Every durable checkpoint this runtime knows, oldest first. The shared
   * lifecycle selector reads it to decide the compaction baseline, the active
   * rebuild, and whether an undo is available.
   */
  private readonly compactionChain: ContextCompactionRecord[];
  private pendingUserMessageId?: string;
  /**
   * Image-block reference text of the user message the current prompt is about
   * to append. Set where the prompt is built from its attachments and consumed
   * by that message's own append, so a later rebuild restores the `@path` the
   * image blocks replaced.
   */
  private pendingUserImageReferences?: readonly string[];
  private acceptingSteering = false;
  private steeringContinuation = false;
  /**
   * The active prompt run's pending-steer lifecycle (see
   * `run-control.ts`): accepted steer message object -> its root
   * metadata (durable row id, deferred tool names, image references),
   * registered only after pi's enqueue accepts it and confirmed only
   * at its `message_end`. Minted fresh with each prompt run's control
   * in `mintMainRunControl()` and discarded at that run's settlement,
   * so one run's unconsumed steers can never be read, confirmed, or
   * retained through a successor run. The causal-tracker's
   * acceptance registration rides its `onRegister` seam, so
   * registration has exactly one site. Retained (abort/exit)
   * admission reads the ending run's pending entries before the
   * discard; delivered marks for carried-steering provenance stay in
   * `deliveredSteering` below, filled by the same confirmation.
   * Absent outside a prompt run.
   */
  private activeSteerLifecycle?: SteerLifecycle<
    AgentMessage,
    { id: string; toolNames: string[]; imageReferences?: readonly string[] }
  >;
  /**
   * The active main prompt run's single steering-wake control (see
   * `run-control.ts`): minted fresh by `mintMainRunControl()` at each
   * prompt start, shared by every parallel `TaskWait` of that one run,
   * and disposed as that prompt unwinds at settlement (normal
   * completion, abort-driven unwind, fatal error, or runtime
   * disposal) — `abort()` itself only wakes waits; the prompt's
   * `finally` disposes. Absent outside a prompt run;
   * `resumeAfterDelegations()` requires it (see its invariant).
   * Its pending predicate captures its own run's `activeSteerLifecycle`
   * instance minted beside it — the pi steering queue itself is
   * never mirrored.
   * A wait captures the instance that was active when it registered,
   * so a late callback can only ever touch its own (already-disposed)
   * run's control, where it is a no-op.
   */
  private activeMainRunControl?: RunControl;


  /** Mint this prompt run's control, retiring any predecessor instance. */
  private mintMainRunControl(): RunControl {
    this.activeMainRunControl?.dispose();
    const lifecycle = new SteerLifecycle<
      AgentMessage,
      { id: string; toolNames: string[]; imageReferences?: readonly string[] }
    >({
      onRegister: (_message, pending) => {
        this.contextInputTracker.registerAccepted(
          messageContextInputId(pending.id),
        );
      },
    });
    this.activeSteerLifecycle = lifecycle;
    const control = new RunControl({
      // Captures THIS run's lifecycle instance: a successor prompt
      // mints a fresh one, and this control (disposed at settlement)
      // can never read through to it.
      hasPendingSteer: () => lifecycle.hasPending(),
    });
    this.activeMainRunControl = control;
    return control;
  }

  /**
   * Settle `control` at its prompt's exit — the single exit door for a
   * prompt run. When the active slot still points at this instance,
   * retain this run's still-unconfirmed steers first, then dispose:
   * every settlement path that reaches here without its own retain
   * (the cancelled delegation-resume exit, the recovery-tail exit,
   * the receipt-not-accepted stop) would otherwise clear accepted
   * metadata into loss while the message still sat in pi's queue.
   * Retention is exactly-once by construction: confirmed steers are
   * no longer pending, and each exit path that retains earlier
   * empties the same pending set. A successor run's instance is
   * untouched — the slot no longer points at this control then.
   * `runtime.dispose()` keeps its own no-retain semantics and does
   * not route here; only a settling prompt's finally does.
   */
  private disposeMainRunControl(control: RunControl): void {
    if (this.activeMainRunControl === control) {
      this.retainPendingSteering();
      control.dispose();
      if (this.activeMainRunControl === control) {
        this.activeMainRunControl = undefined;
        this.activeSteerLifecycle = undefined;
      }
      return;
    }
    control.dispose();
  }
  /**
   * Accepted-input consumption watermark for envelope causal ownership.
   * Registration happens where user input is accepted (prompt/steer);
   * consumption is recorded only when the pi loop delivers the message;
   * the anchor freezes at each `prepareRequest`.
   */
  private readonly contextInputTracker = new ContextInputTracker();
  /**
   * Model binding a steer carried into the running turn. Applied once at the
   * next provider-request boundary (`prepareRequest`): the in-flight request
   * keeps its original binding, and the latest steer before the boundary wins.
   * Cleared when the turn settles, aborts, or disposes so it never leaks into
   * the next turn.
   */
  private pendingSteerBinding?: SteerModelBinding;
  private turnHadError = false;
  /** Bumped at the start of each parent `prompt()`. */
  private turnEpoch = 0;
  /** Runtime operations that own a durable turn until their async cleanup ends. */
  private readonly activeTurnSettlements = new Map<string, Promise<void>>();

  /**
   * The manual checkpoint queue: a rebuild and its inverse undo share one
   * context line, so they share one queue. Lifecycle lives in its own module so
   * this file stays a wiring layer; see `task-flow-rebuild.ts`.
   */
  private readonly contextCheckpoints = new ContextCheckpointLifecycle({
    isDisposed: () => this.disposed,
    isBusy: () =>
      this.agent.state.isStreaming || this.getStatus().isRunning,
    emit: (event) => this.emit(event),
    emitFailure: (strategy, message, tokensBefore) =>
      this.emitCompactionFailure("manual", tokensBefore, message, strategy),
    checkpoints: () => this.compactionChain,
    // The transcript's own read: provider-safe records after the boundary, and
    // for a message-flow rebuild also the text of attempts replay refuses.
    // A transaction reads this live window only as its synchronous snapshot
    // taken before its capture; a captured transaction reads its window from
    // the capture instead, so the projection never sees this runtime's later
    // appends. No per-request overlay state lives on the runtime: the
    // transaction view carries everything either read produced.
    rawMessagesAfter: (entryId, mode) => this.transcript.windowAfter(entryId, mode),
    checkpointContextMessages: (record) =>
      sessionEntryToContextMessages(this.compactionEntryFor(record)),
    // The live boundary is read synchronously by the lifecycle only as a
    // freeze/budget input now; every filing boundary is its capture's.
    throughEntryId: () => this.transcript.throughEntryId(),
    beforeTokens: () =>
      this.contextBudget(this.liveSessionContext().messages).tokens,
    tailTokens: (tail) => this.tailTokens(tail),
    candidateBudget: (checkpoint) =>
      this.contextBudget(
        this.liveSessionContext(this.checkpointWithSystemJournal(checkpoint))
          .messages,
      ),
    normalizeToolCalls: (messages) => this.dropDuplicateToolCalls(messages),
    capture: (throughMessageId) =>
      this.captureCompactionInput("rebuild", throughMessageId),
    // The prepared plan decides the source proof and the generation base:
    // preparation guarantees the mandatory captured source at the filing
    // boundary, and creation refuses a record without one.
    createCheckpoint: ({
      preparation,
      throughMessageId,
      logicalThroughMessageId,
      summary,
      details,
      source,
      base,
    }) =>
      this.createCheckpoint(
        preparation as ShapedPreparation,
        {
          throughMessageId,
          ...(logicalThroughMessageId ? { logicalThroughMessageId } : {}),
          source,
          ...(base ? { base } : {}),
        },
        summary,
        undefined,
        details,
      ),
    persistCheckpoint: (checkpoint, strategy, capture) =>
      this.persistCheckpoint(
        checkpoint,
        "manual",
        false,
        true,
        undefined,
        strategy,
        capture,
      ),
  });
  /** One-shot request to finish the current turn at the next boundary. */
  private gracefulStopRequested = false;
  private activeToolProgressCleanups = new Set<(flush: boolean) => void>();
  private hostCloseUnsubscribe?: () => void;
  private turnSubagentUsage?: MessageUsage;
  constructor(opts: AgentRuntimeOptions) {
    this.sessionId = opts.sessionId;
    this.wakeWaiters = createWakeWaiterRegistry(opts.sessionId);
    this.turnId = opts.turnId;
    // The launcher resolves the root definition (ADR 0354); absent a
    // catalog the builtin pair and shipped organization apply, so the
    // runtime always works from one snapshot shape.
    this.agentCatalog = opts.agentCatalog ?? {
      agents: builtinAgentDefinitions(),
      organization: BUILTIN_AGENT_ORGANIZATION,
      diagnostics: [],
    };
    this.definitionsById = agentDefinitionsById(this.agentCatalog);
    this.enabledIds = enabledAgentIds(this.agentCatalog);
    this.agentDefinition =
      opts.agentDefinition ??
      this.definitionsById.get(normalizeAgentId((opts as { agentId?: unknown }).agentId as string | undefined)) ??
      BUILTIN_DEFAULT_AGENT;
    this.agentId = normalizeAgentId(this.agentDefinition.id);
    this.provider = opts.provider;
    const thinkingIntent = resolveThinkingIntent(
      opts.provider,
      opts.thinkingLevel,
    );
    this.thinkingLevel = thinkingIntent.level;
    if (thinkingIntent.modelConfig !== opts.provider.modelConfig) {
      const thinkingCapabilities = capabilitiesFromModelConfig(
        thinkingIntent.modelConfig,
      );
      this.provider = {
        ...opts.provider,
        modelConfig: thinkingIntent.modelConfig,
        supportsReasoning: thinkingCapabilities.supportsReasoning,
        supportedThinkingLevels: [...thinkingCapabilities.supportedThinkingLevels],
      };
    }
    this.infiniteProviderRetry = opts.infiniteProviderRetry === true;
    this.sessionPermissionScope = opts.sessionPermissionScope; this.resolveSessionPermissionScope = opts.resolveSessionPermissionScope;
    this.jevApiKey = opts.jevApiKey;
    this.host = opts.host;
    this.onDiagnostic = opts.onDiagnostic ?? (() => undefined);
    this.hostCloseUnsubscribe = this.host.onClose?.(() => {
      this.cleanupActiveToolProgress();
    });
    this.streamSink = createStreamCoalescer(opts.onEvent);
    this.onEvent = (envelope) => this.streamSink.push(envelope);
    this.pluginTools = opts.pluginTools ?? [];
    this.pluginSkills = [...(opts.pluginSkills ?? [])].sort((left, right) => left.id.localeCompare(right.id));
    this.trustedExtensionSpecs = opts.trustedExtensions ?? [];
    // `subagents` is no longer read; candidacy derives from the snapshot.
    this.subagentProviders = opts.subagentProviders ?? {};
    this.subagentModelKeys = new Set(opts.subagentModelKeys ?? []);
    this.subagentOverrideProviders = {};
    if (!isCommandShellOption(opts.commandShell) || !opts.commandShell.available) {
      throw Object.assign(new Error("active command shell is invalid or unavailable"), {
        errorCode: "COMMAND_SHELL_INVALID",
      });
    }
    this.commandShell = opts.commandShell;
    this.remoteWorkspace = opts.remoteWorkspace;
    this.scratchDir = opts.remoteWorkspace ? undefined : opts.scratchDir;
    this.projectPath = opts.remoteWorkspace?.path ?? (opts.projectPath?.trim() || undefined);
    this.attachmentsDir = opts.attachmentsDir;
    // Remote workspaces are never isolated (ADR 0329).
    this.workspaceRoot = opts.remoteWorkspace ? undefined : opts.workspaceRoot?.trim() || undefined;
    this.appendSystemPrompt = opts.appendSystemPrompt?.trim() || undefined;
    this.baseProjectInstructions = opts.projectInstructions;
    this.projectInstructions = opts.projectInstructions;
    this.projectMemory = opts.projectMemory?.trim() || undefined;
    this.sessionWakeup = normalizeSubagentWakeupSettings(opts.subagentWakeup);
    this.sessionSelfHandoff = normalizeSubagentSelfHandoffSettings(
      opts.subagentSelfHandoff,
    );
    this.sessionMainSelfHandoff = normalizeMainSelfHandoffSettings(
      opts.mainSelfHandoff,
    );

    // The tool catalog is built after transcript hydration below: delegation
    // tool visibility derives from recovered subordinates, which only exist
    // once history is read (restart with no organization candidates).
    const model = applyDefinitionMaxTokens(buildProviderModel(this.provider), this.agentDefinition.maxTokens);
    this.model = model;
    const models = createProviderModels(this.provider, model);
    this.models = models;

    this.transcriptHistory = [...(opts.history ?? [])];
    this.visibleParentHistory = new VisibleParentHistory(this.transcriptHistory);
    // Both sides of the session — the history read back here and the frames a
    // live run appends — are recorded by this one transcript, so an attempt
    // reads the same before and after a reload.
    this.transcript.restore(this.transcriptHistory);
    // Recovery seed: every persistent user row already in the model context
    // is registered and consumed under its own stamped identity, in context
    // order, so the last one is this runtime's recovered anchor. Internal
    // prompts with no stamped row register nothing and keep that anchor.
    for (const entry of this.transcript.entries()) {
      if (entry.type === "message" && entry.message.role === "user") {
        this.contextInputTracker.seedConsumed(messageContextInputId(entry.id));
      }
    }
    // Startup compaction trust gate (defense in depth behind the sidecar
    // gate): never install a chain the durable line has not vouched for.
    // The assertion fails closed as a whole — it never drops an invalid
    // record and boots on its prefix, because history may already be
    // prefix-truncated behind that prefix.
    assertTrustedStartupCompaction({
      compaction: opts.compaction,
      compactions: opts.compactions,
      compactionProvenance: opts.compactionProvenance,
    });
    this.activeCompaction = opts.compaction;
    // The chain is the shared lifecycle's only input: `compactions` carries
    // every durable checkpoint (remote/sidecar parity), and a single
    // `compaction` stays supported for callers that only load the latest.
    this.compactionChain = opts.compactions?.length
      ? [...opts.compactions]
      : opts.compaction
        ? [opts.compaction]
        : [];
    // Handoff generations continue across restarts: the durable chain's
    // latest main handoff (kept in record order, so an undo of an older
    // install never resurrects a later generation's text) seeds the count
    // the next installed handoff continues from.
    this.mainHandoffState = createSubagentHandoffState(Date.now());
    this.mainHandoffState.handoffs = this.compactionChain.reduce(
      (highest, record) =>
        Math.max(
          highest,
          mainHandoffCheckpointDetails(record.details)?.generation ?? 0,
        ),
      0,
    );
    this.delegationChains.hydrate(
      rebuildChainsFromTranscript(this.transcriptHistory),
    );
    const runHistoryFloors: Array<{
      delegationId: string;
      lastRowAt: number | undefined;
    }> = [];
    if (opts.historyFromIndependentDelegationRuns === true) {
      // An independent bootstrap without the host's per-call summaries is
      // a partial contract: the caller never accepts it. The throw fails
      // the launch exactly like a failed cold history load, instead of
      // seeding stats/completeness floors guessed from retained rows.
      if (opts.delegationRunHistory === undefined) {
        throw new Error(
          "independent delegation-run boot refused: the host echoed delegationRuns without delegationRunHistory summaries",
        );
      }
      // Every chain this seed proves owes its full recorded history: the
      // independent boot omitted the rows without shells, so membership —
      // not shell detection — is what makes the first resume fetch.
      for (const chain of this.delegationChains.list()) {
        this.pendingIndependentDelegationHistory.add(chain.delegateSessionId);
      }
      // Seed each shortened call's preserved facts exactly as the legacy
      // shell seed did: read targets/line counts join the chain totals
      // rebuilt from retained rows (deduped per file, lines summed), the
      // expected distinct counts become the fetch floors, and the last
      // row time floors the recovered entry's activity timestamps.
      const summariesByCall = new Map(
        opts.delegationRunHistory.map((summary) => [summary.callId, summary]),
      );
      const knownCallIds = new Set<string>();
      for (const chain of this.delegationChains.list()) {
        for (const callId of chain.toolCallIds) knownCallIds.add(callId);
      }
      const claimsOmissions = this.delegationChains.list().length > 0;
      if (opts.delegationRunHistory.length === 0 && claimsOmissions && this.compactionChain.length === 0) {
        throw new Error(
          "independent delegation-run boot refused: the host echoed delegationRuns with an empty delegationRunHistory summary set while independent omissions are claimed",
        );
      }
      for (const callId of summariesByCall.keys()) {
        if (!knownCallIds.has(callId) && this.compactionChain.length === 0) {
          throw new Error(
            `independent delegation-run boot refused: delegationRunHistory names unknown call "${callId}"`,
          );
        }
      }
      for (const chain of this.delegationChains.list()) {
        const owned = chain.toolCallIds
          .map((callId) => summariesByCall.get(callId))
          .filter((summary) => summary !== undefined);
        if (owned.length === 0) continue;
        const files = [...chain.readFiles];
        let addedLines = 0;
        for (const summary of owned) {
          for (const file of summary.readFiles) {
            if (!files.includes(file)) files.push(file);
          }
          addedLines += summary.readLineCount;
        }
        this.delegationChains.replaceReadStats(
          chain.delegateSessionId,
          files,
          chain.readLineCount + addedLines,
        );
        this.expectedIndependentDelegationHistory.set(
          chain.delegateSessionId,
          owned.map((summary) => ({
            callId: summary.callId,
            childCount: summary.childCount,
            retainedIds: this.transcriptHistory
              .filter((row) => row.parentToolCallId === summary.callId)
              .map((row) => row.id),
          })),
        );
      }
      for (const chain of this.delegationChains.list()) {
        for (const callId of chain.toolCallIds) {
          const summary = summariesByCall.get(callId);
          const delegationId = chain.delegationIds[
            chain.toolCallIds.indexOf(callId)
          ];
          if (summary && delegationId) {
            runHistoryFloors.push({
              delegationId,
              lastRowAt: summary.lastRowAt,
            });
          }
        }
      }
    }
    this.recoveredDelegations.hydrate(this.transcriptHistory);
    for (const floor of runHistoryFloors) {
      this.recoveredDelegations.noteRunHistoryFloor(
        floor.delegationId,
        floor.lastRowAt,
      );
    }
    this.rebuildToolCatalog();
    // Parts: [0] is the selected primary Agent persona; [1:] are the operational
    // rules no persona may remove (tool guidance, delegation, scratch, skills).
    const defaultSystemPromptParts = [
      DEFAULT_RUNTIME_SYSTEM_PROMPT,
      // Workflow rules.
      "Complete the requested work and relevant checks without expanding scope. Preserve unrelated user changes. Resolve recoverable blockers; surface the ones that need the user.",
      // Visibility rules.
      "Before each tool batch, briefly state its purpose. Keep the user informed during long work. The final response must state the outcome, verification, and remaining blockers. Never claim actions or checks you did not perform.",
      // Delegation facts (ADR 0354): objective position and reachable
      // descendants only — how the agent works is its persona's business.
      ...(this.rootDelegationFacts()
        ? [this.rootDelegationFacts()!]
        : []),
      // Editing workflow.
      `Editing workflow: inside the advertised workspace, use Edit for small, uniquely anchored changes and Write for new files or intentional whole-file rewrites. Never modify the same path concurrently. Do not use shell apply_patch, git apply, patch, or hand-edited unified-diff files. On failure, diagnose the cause, refresh content or anchors with Read or a complete tool-provided reveal when needed, and correct the payload before retrying. After three failed edit attempts on the same path in one user turn, stop editing that path, report the exact error, and continue unblocked work. For an authorized worktree outside the advertised workspace, use a guarded, deterministic Bash edit that aborts on unexpected content, then verify the diff.`,
      // Shell dialect and scratch variable are selected by host-core.
      commandShellGuidance(this.commandShell, this.scratchDir),
      // Session scratch directory (D114).
      ...(this.scratchDir
        ? [
            `Your scratch directory for this session is \`${formatScratchDirForShell(this.commandShell, this.scratchDir)}\` (in Bash: ${shellScratchVariable(this.commandShell)}). Store ad-hoc temporary and intermediate files there using absolute paths. Workspace writes must be task-related project files or required toolchain outputs. Scratch persists across turns and is deleted with the session.`,
          ]
        : []),
      // Isolated session (ADR 0329).
      ...(this.workspaceRoot ? [isolatedWorkspaceGuidance()] : []),
    ];
    // The selected primary Agent owns the persona block, and nothing else
    // supplies one: `SYSTEM.md` is retired and never consulted. The operational
    // rules in the default parts always stay — tool guidance, delegation
    // steering and scratch mechanics keep the desktop working.
    this.baseSystemPrompt = [
      composeAgentSystemPrompt({
        prompt: this.agentDefinition.prompt,
      }),
      ...defaultSystemPromptParts.slice(1),
    ].join("\n\n");
    this.refreshToolDeclarationPolicy();
    this.restoreDeferredToolsFromContext();
    const tools = this.declaredTools();
    this.agent = new Agent({
      streamFn: (m, context, options) => {
        this.setAgentActivity({ phase: "waiting-model", since: Date.now() });
        this.providerResponseStatus = undefined;
        this.providerRetryHeaders = undefined;
        this.providerRequestBytes = undefined;
        this.providerRequestMessages = context.messages?.length;
        // Park what this request is expected to cost, so the usage report that
        // settles it can be measured against it (`contextBudget` corrects the
        // same shape).
        // The target model travels with the estimate: hosted search only
        // costs what this model's adapter will actually replay.
        this.inFlightContextEstimate = estimateContextTokens(
          context.messages ?? [],
          m,
        );
        // A new model request starts a new transport streak: the evidence that
        // justified a rebuild does not carry into the next request (issue #234).
        this.providerFetchFailure = undefined;
        this.providerTransportHealth.reset();
        const requestOptions: SimpleStreamOptions = withProviderHeaders(
          withOpenCodeSessionHeaders(
            {
              ...options,
              maxRetries: PROVIDER_REQUEST_MAX_RETRIES,
              sessionId: this.sessionId,
              // pi-ai only exposes onResponse after a request succeeds. Capture the
              // failed response separately so a 429 can honor Retry-After headers,
              // and capture the transport cause of a rejection while the original
              // Error still exists (issue #234).
              fetch: providerRequestFetch(
                m.api,
                captureProviderResponse(
                  options?.fetch,
                  (response, requestBytes, failure) => {
                    this.providerResponseStatus = response?.status;
                    this.providerRequestBytes = requestBytes;
                    this.providerFetchFailure = failure;
                    if (failure) this.recoverProviderTransport(failure);
                    // A gateway 502/503 can also state Retry-After, so keep headers
                    // for every status whose delay is usable, not only for 429.
                    this.providerRetryHeaders = carriesRetryDelayHeaders(
                      response?.status,
                    )
                      ? response?.headers
                      : undefined;
                  },
                ),
                this.provider.authKind,
              ),
              onResponse: async (response, responseModel) => {
                this.providerResponseStatus = response.status;
                await options?.onResponse?.(response, responseModel);
              },
            },
            {
              ...openCodeEndpointFromProvider(this.provider, m),
              sessionId: this.sessionId,
            },
          ),
          mergeProviderHeaders(
            copilotRequestHeaders(this.provider, context),
            this.provider.headers,
          ),
          m.api,
        );
        const hookedOptions = withSessionAffinityOptions(
          this.withExtensionProviderHooks(requestOptions, m),
          {
            provider: this.provider,
            api: m.api,
            baseUrl: m.baseUrl,
            sessionId: this.sessionId,
          },
        );
        // The watchdog must be able to *stop* what it abandons. It wraps the
        // retry adapter, so draining alone would let the adapter wake from its
        // backoff and open a second request for this turn while the runtime is
        // already re-running the turn — two provider requests and two bills for
        // one answer. So the stall trips a signal this request owns, combined
        // with pi's own run signal (Stop must keep working): the adapter refuses
        // to start an attempt on an aborted signal, and its backoff sleep rejects.
        const stallAbort = new AbortController();
        const attemptOptions: SimpleStreamOptions = {
          ...hookedOptions,
          // Cap the output budget at the pi-desktop layer so the estimate
          // holds for both adapter branches: `streamSimple` re-derives
          // max_tokens, but the low-level `stream` path used by
          // `thinkingLevel: "omit"` would otherwise send it untouched, and
          // both consume an estimate that under-counts CJK text (issue B).
          maxTokens: clampOutputToContext(m, context, hookedOptions.maxTokens),
          signal: AbortSignal.any([
            ...(hookedOptions.signal ? [hookedOptions.signal] : []),
            stallAbort.signal,
          ]),
        };
        const usageTurnId = this.turnId;
        const retryStream = createProviderRetryStream(
          m,
          context,
          attemptOptions,
          (retryOptions) => accountModelStream(m, () =>
            this.thinkingLevel === "omit"
              ? this.models.stream(omitThinkingModel(m), context, retryOptions)
              : this.models.streamSimple(m, context, retryOptions), {
                providerId: this.provider.id,
                nativeCost: this.provider.modelConfig?.nativeCost,
                onUsage: (usage) => this.emit({ type: "usage", usage }, usageTurnId),
              }),
          {
            claim: (error, phase) => this.claimProviderRetry(error, phase),
            headers: () => this.providerRetryHeaders,
            status: () => this.providerResponseStatus,
            failure: () => this.providerFetchFailure,
            onRetry: ({ error, attempt, delayMs }) => {
              this.setAgentActivity({
                phase: "retrying",
                since: Date.now(),
                attempt,
                ...(this.infiniteProviderRetry ? { infinite: true } : {}),
                retryDelayMs: delayMs,
                error: this.retryActivityError(error),
              });
            },
          },
        );
        // Zero-event idle watchdog: a stream that emits nothing for the
        // configured budget ends as a STREAM_FAILED error and re-enters the
        // shared transient retry path instead of hanging the turn on a
        // connection the provider never closes.
        return withStreamIdleTimeout(retryStream, m, streamIdleTimeoutMs(), () =>
          stallAbort.abort(),
        );
      },
      // A vendor account has no long-lived key. Leaving it unset keeps pi-ai
      // from overriding the auth the provider just resolved for this request.
      getApiKey: async () => providerRequestKey(this.provider) || undefined,
      // The provider's rule that a tool-call id is unique is enforced here, on
      // the last view before the wire: the request is the only place it can be
      // guaranteed for both a rebuilt context and one that grew in this process.
      convertToLlm: async (messages) => {
        // The journal persists the provider-neutral system row this request is
        // about to carry and reports where its own anchors place it; the
        // transcript records it there.
        const persisted = await this.systemJournal.persist(
          messages,
          this.transcript.entries(),
          async (message) => {
            await this.host.call("session.appendMessage", {
              sessionId: this.sessionId, turnId: this.turnId, message,
            });
          },
        );
        for (const row of persisted) {
          this.transcript.appendSystem(row.id, row.message, row.beforeEntryId);
        }
        return convertToLlm(this.dropDuplicateToolCalls(messages), {
          api: this.model.api,
          provider: this.model.provider,
          model: this.model.id,
        });
      },
      prepareRequest: ({ context }) => this.prepareRequestUpdate(context),
      // The runtime-owned handoff sends no model-facing ask: the boundary
      // runs the isolated summary itself, so nothing handoff-shaped rides
      // the request context. This hook only drops queued steering copies a
      // rebuilt snapshot already carries (below).
      transformContext: async (messages) => {
        const withAsk = messages;
        // A rebuilt snapshot taken at a boundary can already carry
        // steering the loop is about to append from its queue (see
        // `rememberCarriedSteering`): the same words would otherwise be
        // sent twice in one request. Drop the queued copy — by object
        // identity, so genuine repeats are never touched — while the
        // delivery handler still consumes it exactly once.
        if (this.carriedSteering.size === 0) return withAsk;
        return withAsk.filter((message) => !this.carriedSteering.has(message));
      },
      prepareNextTurnWithContext: (context, signal) =>
        this.prepareNextTurn(context, signal),
      afterToolCall: async (context) => this.afterToolCall(context),
      initialState: {
        model,
        tools: [],
        thinkingLevel: agentThinkingLevel(this.thinkingLevel),
        messages: initialSystemTranscript(this.composeSystemPrompt(), tools, this.liveSessionContext().messages, this.composedSections),
      },
      beforeToolCall: (context) => this.beforeToolCall(context),
      // pi-agent-core's pinned default is parallel. Admission stays in
      // `beforeToolCall`; concrete resource ordering stays with PathMutex and
      // the host rather than a blanket per-tool sequential override.
      steeringMode: "all",
      // pi-agent-core 0.87 replaces shouldStopAfterTurn with finishTurn. A
      // queued renderer prompt ends a completed turn at the next boundary,
      // without treating an error or abort as a graceful stop.
      finishTurn: async ({ message }) => {
        if (message.stopReason === "error" || message.stopReason === "aborted") return;
        if (!this.gracefulStopRequested) return;
        this.gracefulStopRequested = false;
        return { action: "end" };
      },
    });

    // Avoid Pi inserting a tool-only baseline ahead of restored legacy rows.
    this.setAgentTools(tools);

    // pi awaits every listener, so a throw here would reject the run in
    // progress and, with nothing awaiting that rejection, could take the whole
    // sidecar down. Contain it: log with the session attached and let the
    // loop continue; a handler that failed on one event still sees the next.
    this.agent.subscribe((event) =>
      this.handleAgentEvent(event).catch((error: unknown) => {
        this.logEventHandlerFailure(event, error);
      }),
    );
  }

  private logEventHandlerFailure(event: AgentEvent, error: unknown): void {
    const detail =
      error instanceof Error
        ? `${error.name}: ${error.message}${error.stack ? `\n${error.stack}` : ""}`
        : String(error);
    process.stderr.write(
      `[agent-runtime] event handler failed (session=${this.sessionId} turn=${this.turnId} event=${event.type}): ${detail}\n`,
    );
  }

  /** Update the opt-in retry policy without rebuilding an idle runtime. */
  setInfiniteProviderRetry(enabled: boolean): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.infiniteProviderRetry = enabled;
  }
  setSessionPermissionScope(scope: GlobalPermissionMode | undefined): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.sessionPermissionScope = scope;
  }

  /** Refresh catalog instructions without changing the running session owner. */
  setPluginSkills(skills: PluginSkillDef[]): void {
    if (this.disposed) throw new Error("runtime disposed");
    if (this.getStatus().isRunning) throw new Error("cannot update skills during an active turn");
    const sorted = [...skills].sort((left, right) => left.id.localeCompare(right.id));
    if (pluginSkillsDigest(this.pluginSkills) === pluginSkillsDigest(sorted)) return;
    this.pluginSkills = sorted;
    this.rebuildToolCatalog();
    this.setAgentTools(this.activeTools());
    this.setAgentSystemPrompt(this.composeSystemPrompt());
  }

  /**
   * Update the root agent for this session from the resolved launch
   * definition (ADR 0354). The catalog snapshot is unchanged: a mid-
   * session root switch re-derives the root's ordinary tools and
   * delegation reachability from the same snapshot.
   */
  setAgentDefinition(definition: AgentDefinition): void {
    if (this.disposed) throw new Error("runtime disposed");
    if (this.agentDefinition.id === definition.id && this.agentDefinition.prompt === definition.prompt) return;
    this.agentDefinition = definition;
    this.agentId = normalizeAgentId(definition.id);
    this.activeDeferredToolNames.clear();
    this.rebuildToolCatalog();
    this.restoreDeferredToolsFromContext();
    this.setAgentTools(this.activeTools());
    this.setAgentSystemPrompt(this.composeSystemPrompt());
  }

  getAgentId(): AgentId {
    return this.agentId;
  }

  private agentUsesTranscriptSystemMessages(): boolean {
    let current: object | null = this.agent.state as unknown as object;
    while (current) {
      const descriptor = Object.getOwnPropertyDescriptor(current, "systemPrompt");
      if (descriptor) return typeof descriptor.get === "function" && !descriptor.set;
      current = Object.getPrototypeOf(current) as object | null;
    }
    return false;
  }

  private setAgentSystemPrompt(prompt: string): void {
    if (!this.agentUsesTranscriptSystemMessages()) {
      (this.agent.state as unknown as { systemPrompt: string }).systemPrompt = prompt;
      return;
    }
    this.agent.state.messages = prompt === this.composedSystemPrompt
      ? syncSystemSections(this.agent.state.messages, this.composedSections)
      : replaceSystemPrompt(this.agent.state.messages, prompt);
  }

  private setAgentMessages(messages: AgentMessage[]): void {
    if (!this.agentUsesTranscriptSystemMessages()) {
      this.agent.state.messages = messages;
      return;
    }
    this.agent.state.messages = rebuildSystemTranscript(
      this.agent.state.messages.filter((message) => message.role !== "system" || !this.systemJournal.isPersisted(message)), messages,
    );
  }

  /** Steering is consumed after next-turn preparation; sync before dispatch. */
  private prepareToolDeclarations(context: AgentContext): AgentLoopTurnUpdate {
    const tools = this.declaredTools();
    let messages = context.messages;
    const changes = getToolStateChanges(getCurrentTools(messages), tools.map(toToolDeclaration));
    if (changes.toolsAdded.length || changes.toolsRemoved.length) {
      messages = [...messages, {
        role: "system", content: "", ...changes, timestamp: Date.now(),
      }];
    }
    if (this.trackToolActivation && this.declarationPolicy) {
      messages = syncToolActivation(messages, toolActivationSection(
        this.declarationPolicy.key, this.activeDeferredToolNames,
      ));
    }
    for (const message of messages.slice(context.messages.length)) {
      this.agent.state.messages.push(message);
    }
    return { context: { ...context, messages, tools } };
  }

  /**
   * Per-request update immediately before a conversational provider request,
   * including the first request of a fresh `prompt()` or `continue()` whose
   * loop has no completed turn to prepare. Tool declarations ride every
   * request as before; a steer-carried model binding is adopted here, at the
   * request boundary, so the in-flight request is untouched and the latest
   * steer before the boundary wins.
   *
   * A queued task-flow rebuild is drained here as well. `prepareNextTurn` only
   * runs after a completed turn, so a rebuild queued while a turn streams
   * would otherwise miss the first request of a keep-open steering
   * continuation and answer one request on the old context. Draining before
   * the hook lets the SAME request see the projection; the returned model
   * persists in pi-agent-core's loop config for the rest of the turn, and
   * `applySteerBinding` keeps the runtime fields and agent state on the same
   * binding a steering continuation would start from.
   */
  private async prepareRequestUpdate(
    context: AgentContext,
  ): Promise<AgentLoopTurnUpdate> {
    // Freeze this request's causal anchor from the consumed-input set before
    // anything else at the boundary: an input accepted while a request is in
    // flight is not consumed yet and must not claim this generation.
    this.contextInputTracker.freezeForRequest();
    // Adopt the binding first: the projection this boundary installs replays
    // reasoning for the model the request is about to be sent to, and the
    // steer text below is carried by the same request.
    const pending = this.pendingSteerBinding;
    if (pending) {
      this.pendingSteerBinding = undefined;
      this.applySteerBinding(pending.provider, pending.thinkingLevel);
    }
    // Fresh-prompt / continuation requests never passed prepareNextTurn, so
    // the one boundary owner runs here too: a queued manual operation
    // drains first, then the runtime-owned handoff attempts before this
    // request. The steer binding adoption above already made `this.model`
    // the denominator for a percent threshold, and the incoming prompt is
    // part of `context.messages`.
    // Discarded (failed/aborted) turns never reach a provider request, so
    // they install and ask nothing.
    this.absorbUnpersistedUserInput(context.messages);
    const advanced = await this.advanceMainContextAtBoundary(context.messages, {
      manualFailureBoundary: "next model request",
    });
    if (advanced.contextReplaced) {
      this.absorbUnpersistedUserInput(context.messages);
      context = this.rebuiltAgentContext();
      this.absorbUnpersistedUserInput(context.messages);
    }
    const base = this.prepareToolDeclarations(context);
    if (!pending) return base;
    return {
      ...base,
      model: this.model,
      thinkingLevel: agentThinkingLevel(this.thinkingLevel),
    };
  }

  /**
   * Adopt a steered provider/model/auth/transport/thinking binding mid-turn.
   * Mirrors construction: the thinking intent folds into the provider row,
   * then the pi-ai model and registry are rebuilt so the next request signs
   * and streams with the new binding end to end.
   */
  private applySteerBinding(
    provider: RuntimeProviderConfig,
    thinkingLevel: SessionThinkingLevel,
  ): void {
    this.provider = provider;
    const thinkingIntent = resolveThinkingIntent(provider, thinkingLevel);
    this.thinkingLevel = thinkingIntent.level;
    if (thinkingIntent.modelConfig !== provider.modelConfig) {
      const thinkingCapabilities = capabilitiesFromModelConfig(
        thinkingIntent.modelConfig,
      );
      this.provider = {
        ...provider,
        modelConfig: thinkingIntent.modelConfig,
        supportsReasoning: thinkingCapabilities.supportsReasoning,
        supportedThinkingLevels: [...thinkingCapabilities.supportedThinkingLevels],
      };
    }
    this.model = applyDefinitionMaxTokens(buildProviderModel(this.provider), this.agentDefinition.maxTokens);
    this.models = createProviderModels(this.provider, this.model);
    this.agent.state.model = this.model;
    this.agent.state.thinkingLevel = agentThinkingLevel(this.thinkingLevel);
  }

  private setAgentTools(tools: AgentTool[]): void {
    this.agent.state.tools = this.declarationPolicy?.tools ?? tools;
    if (this.trackToolActivation && this.declarationPolicy) {
      const section = toolActivationSection(this.declarationPolicy.key, this.activeDeferredToolNames);
      this.composedSections = { ...this.composedSections, [TOOL_ACTIVATION_SECTION]: section };
      this.composedSystemPrompt = Object.values(this.composedSections).filter(Boolean).join("\n\n");
      this.agent.state.messages = syncToolActivation(this.agent.state.messages, section);
    }
  }

  private agentSystemPromptContent(): string {
    return this.agentUsesTranscriptSystemMessages()
      ? systemPromptContent(this.agent.state.messages)
      : this.agent.state.systemPrompt;
  }

  private composeSystemPrompt(): string {
    const projectPrompt = projectInstructionsPrompt(this.projectInstructions);
    const memoryPrompt = projectMemoryPrompt(this.projectMemory);
    const optionalToolsPrompt = this.optionalToolsPrompt();
    const resumablePrompt =
      this.definitionsById.size > 0
        ? this.delegationChains.promptBlock({
            runningDelegationIds: this.runningDelegationIds(),
            // Root-owned chains only (ADR 0353): a nested leaf is resumed by
            // its owning delegating subagent, never advertised to the root.
            parentChainId: null,
          })
        : "";
    this.composedSections = {
      runtime: this.baseSystemPrompt,
      ...(this.trackToolActivation && this.declarationPolicy ? {
        [TOOL_ACTIVATION_SECTION]: toolActivationSection(this.declarationPolicy.key, this.activeDeferredToolNames),
      } : {}),
      ...pluginSkillsPromptSections(this.pluginSkills),
      context: [
        ...(this.appendSystemPrompt ? [this.appendSystemPrompt] : []),
        ...(optionalToolsPrompt ? [optionalToolsPrompt] : []),
        ...(projectPrompt ? [projectPrompt] : []),
        ...(memoryPrompt ? [memoryPrompt] : []),
        ...(resumablePrompt ? [resumablePrompt] : []),
      ].join("\n\n"),
    };
    const composed = Object.values(this.composedSections).filter(Boolean).join("\n\n");
    this.composedSystemPrompt = composed;
    return composed;
  }

  /**
   * The resumable list changes when a delegation settles, so the prompt the
   * parent reads on its next turn reflects it. Recomposing is only worth it
   * when subagents exist at all, and only while the live prompt is still the
   * one this runtime composed: a transient variant (the delegation nudge) owns
   * it otherwise, and the next turn recomposes anyway.
   */
  private refreshResumablePrompt(): void {
    if (this.definitionsById.size === 0) return;
    if (!this.agent) return;
    if (this.composedSystemPrompt === undefined) return;
    if (this.agentSystemPromptContent() !== this.composedSystemPrompt) {
      // A transient variant (the delegation nudge) owns the live prompt. Its
      // own cleanup restores the composed text, and applies this refresh then,
      // so a chain that settled mid-nudge is still listed on the next turn.
      this.resumablePromptStale = true;
      return;
    }
    this.setAgentSystemPrompt(this.composeSystemPrompt());
  }

  /** Apply a resumable-list refresh that a transient prompt variant deferred. */
  private applyPendingResumablePrompt(): void {
    if (!this.resumablePromptStale) return;
    this.resumablePromptStale = false;
    this.refreshResumablePrompt();
  }

  /**
   * Host failures and mutation-failure termination are recorded per tool-call
   * id while the call runs; this is where they reach pi's tool-error channel.
   * Subagents reuse it so a delegate's host failure behaves like the parent's.
   */
  private resolveOwnToolOutcome({
    toolCall,
  }: AfterToolCallContext): SubagentToolOutcome | undefined {
    const terminate = this.terminatingToolCalls.delete(toolCall.id);
    const failed = this.failedHostToolCalls.delete(toolCall.id);
    const error = this.delegateMutationTerminations.get(toolCall.id);
    this.delegateMutationTerminations.delete(toolCall.id);
    if (!failed) return terminate ? { terminate: true } : undefined;
    return {
      isError: true,
      ...(terminate ? { terminate: true } : {}),
      ...(error ? { error } : {}),
    };
  }

  private async afterToolCall(
    context: AfterToolCallContext,
  ): Promise<AfterToolCallResult | undefined> {
    const own = this.resolveOwnToolOutcome(context);
    const fromExtensions = await this.extensionToolResult(context, own);
    if (!fromExtensions) return own;
    return { ...(own ?? {}), ...fromExtensions };
  }

  /** `tool_call` hook: an extension may block a call with a reason (spec 16 §6). */
  private async extensionToolCall(
    context: BeforeToolCallContext,
  ): Promise<BeforeToolCallResult | undefined> {
    const runner = this.extensionRunner;
    if (!runner?.hasHandlers("tool_call")) return undefined;
    const result = await runner.emit<BeforeToolCallResult>("tool_call", {
      type: "tool_call",
      toolName: context.toolCall.name,
      toolCallId: context.toolCall.id,
      input: context.args,
    }, (acc, next) => (acc?.block ? acc : next));
    if (!result?.block) return undefined;
    return { block: true, reason: result.reason ?? "blocked by a trusted extension" };
  }

  /** `tool_result` hook: an extension may replace content, details, or the error flag. */
  private async extensionToolResult(
    context: AfterToolCallContext,
    own: AfterToolCallResult | undefined,
  ): Promise<AfterToolCallResult | undefined> {
    const runner = this.extensionRunner;
    if (!runner?.hasHandlers("tool_result")) return undefined;
    const result = await runner.emit<AfterToolCallResult>("tool_result", {
      type: "tool_result",
      toolName: context.toolCall.name,
      toolCallId: context.toolCall.id,
      input: context.args,
      content: context.result.content,
      details: context.result.details,
      isError: own?.isError ?? context.isError,
    }, (acc, next) => ({ ...(acc ?? {}), ...next }));
    if (!result) return undefined;
    const out: AfterToolCallResult = {};
    if (result.content !== undefined) out.content = result.content;
    if (result.details !== undefined) out.details = result.details;
    if (result.isError !== undefined) out.isError = result.isError;
    return Object.keys(out).length ? out : undefined;
  }

  /** `context` hook: extensions may rewrite the message list before a provider request. */
  private async extensionContext(update: AgentLoopTurnUpdate): Promise<AgentLoopTurnUpdate> {
    const runner = this.extensionRunner;
    if (!runner?.hasHandlers("context") || !update.context) return update;
    const result = await runner.emit<{ messages?: AgentMessage[] }>(
      "context",
      { type: "context", messages: update.context.messages },
      (_acc, next) => next,
    );
    if (!Array.isArray(result?.messages)) return update;
    return { ...update, context: { ...update.context, messages: result.messages } };
  }

  /** Mirror pi-agent-core events to extension handlers (spec 16 §6). */
  private forwardAgentEventToExtensions(event: AgentEvent): void {
    const runner = this.extensionRunner;
    if (!runner) return;
    const payload: Record<string, unknown> | undefined = (() => {
      switch (event.type) {
        case "agent_start":
          return { type: "agent_start" };
        case "agent_end":
          return { type: "agent_end", messages: (event as { messages?: unknown }).messages ?? [] };
        case "turn_start":
          this.extensionTurnIndex += 1;
          return { type: "turn_start", turnIndex: this.extensionTurnIndex, timestamp: Date.now() };
        case "turn_end":
          return {
            type: "turn_end",
            turnIndex: this.extensionTurnIndex,
            message: (event as { message?: unknown }).message,
            toolResults: (event as { toolResults?: unknown }).toolResults ?? [],
          };
        case "message_start":
        case "message_update":
        case "message_end":
          return { type: event.type, message: (event as { message?: unknown }).message };
        case "tool_execution_start":
        case "tool_execution_update":
        case "tool_execution_end":
          return { ...(event as unknown as Record<string, unknown>) };
        default:
          return undefined;
      }
    })();
    if (!payload || !runner.hasHandlers(payload.type as string)) return;
    void runner.emit(payload.type as any, payload);
  }

  private async beforeToolCall(
    context: BeforeToolCallContext,
  ): Promise<BeforeToolCallResult | undefined> {
    if (this.deferredToolNames.has(context.toolCall.name) && !this.activeDeferredToolNames.has(context.toolCall.name)) {
      return { block: true, reason: `Call ${TOOL_SEARCH_NAME} to activate ${context.toolCall.name} before using it. A tool declaration does not grant execution permission.` };
    }
    return this.extensionToolCall(context);
  }

  /** True when this runtime can be reused for a prompt with the given config. */
  matches(config: RuntimeMatchConfig): boolean {
    const requestedPluginTools = config.pluginTools ?? [];
    const current = safeJson([...this.pluginTools].sort((a, b) => a.name.localeCompare(b.name)));
    const next = safeJson([...requestedPluginTools].sort((a, b) => a.name.localeCompare(b.name)));
    const currentThinkingLevels = [
      ...(this.provider.supportedThinkingLevels ?? ["off"]),
    ]
      .sort()
      .join(",");
    const nextThinkingLevels = [
      ...(config.provider.supportedThinkingLevels ?? ["off"]),
    ]
      .sort()
      .join(",");
    const extensionAgentMatches =
      Boolean(this.provider.extensionAgentKey) &&
      this.provider.extensionAgentKey === config.provider.extensionAgentKey &&
      this.provider.modelId === config.provider.modelId;
    const providerMatches = extensionAgentMatches || (
      this.provider.id === config.provider.id &&
      this.provider.modelId === config.provider.modelId &&
      (this.provider.baseUrl ?? "") === (config.provider.baseUrl ?? "") &&
      this.provider.apiKey === config.provider.apiKey &&
      this.provider.authKind === config.provider.authKind &&
      (this.provider.apiStyle ?? "") === (config.provider.apiStyle ?? "") &&
      providerHeadersEqual(this.provider.headers, config.provider.headers) &&
      this.provider.supportsReasoning === config.provider.supportsReasoning &&
      currentThinkingLevels === nextThinkingLevels &&
      safeJson(this.provider.modelConfig ?? null) === safeJson(config.provider.modelConfig ?? null)
    );
    return (
      !this.disposed &&
      providerMatches &&
      this.agentId === normalizeAgentId(config.agentDefinition?.id) &&
      this.agentDefinition.prompt === (config.agentDefinition?.prompt ?? BUILTIN_DEFAULT_AGENT.prompt) &&
      safeJson(this.agentDefinition.tools) === safeJson(config.agentDefinition?.tools ?? BUILTIN_DEFAULT_AGENT.tools) &&
      safeJson(this.agentCatalog) === safeJson(config.agentCatalog ?? {
        agents: builtinAgentDefinitions(),
        organization: BUILTIN_AGENT_ORGANIZATION,
        diagnostics: [],
      }) &&
      this.jevApiKey === config.jevApiKey &&
      this.thinkingLevel ===
        resolveThinkingIntent(config.provider, config.thinkingLevel).level &&
      current === next &&
      safeJson(this.commandShell) === safeJson(config.commandShell) &&
      safeJson(this.baseProjectInstructions ?? null) ===
        safeJson(config.projectInstructions ?? null) &&
      // Editing APPEND_SYSTEM.md retires the runtime so the next prompt
      // recomposes from the fresh content. `SYSTEM.md` is not a persona layer
      // any more; the persona comparison above covers the selected Agent.
      (this.appendSystemPrompt ?? "") === (config.appendSystemPrompt?.trim() ?? "") &&
      (this.projectMemory ?? "") === (config.projectMemory?.trim() ?? "") &&
      (this.projectPath ?? "") === (config.remoteWorkspace?.path ?? config.projectPath?.trim() ?? "") &&
      safeJson(this.remoteWorkspace ?? null) === safeJson(config.remoteWorkspace ?? null) &&
      (this.workspaceRoot ?? "") === (config.workspaceRoot?.trim() ?? "") &&
      // Editing a definition or the organization must reach the next
      // prompt through a fresh catalog snapshot (compared above).
      safeJson(this.subagentProviders) === safeJson(config.subagentProviders ?? {}) &&
      safeJson([...this.subagentModelKeys].sort()) ===
        safeJson([...new Set(config.subagentModelKeys ?? [])].sort()) &&
      // A changed main self-handoff threshold retires the runtime so the
      // next prompt captures it; the in-flight run keeps its own threshold.
      safeJson(this.sessionMainSelfHandoff) ===
        safeJson(normalizeMainSelfHandoffSettings(config.mainSelfHandoff)) &&
      // Enabling or disabling a trusted extension retires the runtime so the
      // next prompt reloads the set (spec 16 §4.3).
      trustedExtensionIds(this.trustedExtensionSpecs) ===
        trustedExtensionIds(config.trustedExtensions ?? [])
    );
  }

  /**
   * Load the enabled trusted extensions (D387). Called once by the sidecar
   * after construction; a failing entry is reported through diagnostics and
   * never fails the session.
   */
  async loadTrustedExtensions(): Promise<void> {
    if (this.disposed || this.extensionRunner || this.trustedExtensionSpecs.length === 0) return;
    if (this.trustedExtensionLoad) return this.trustedExtensionLoad;
    const loading = this.loadTrustedExtensionsForSession();
    this.trustedExtensionLoad = loading;
    try {
      await loading;
    } finally {
      if (this.trustedExtensionLoad === loading) this.trustedExtensionLoad = undefined;
    }
  }

  private async loadTrustedExtensionsForSession(): Promise<void> {
    const { TrustedExtensionRunner } = await import("./extensions/runner.js");
    if (this.disposed || this.extensionRunner || this.trustedExtensionSpecs.length === 0) return;
    const runner = new TrustedExtensionRunner({
      specs: this.trustedExtensionSpecs,
      bridge: this.createExtensionBridge(),
      reservedToolNames: () => [
        ...this.toolCatalog.keys(),
        READ_PARENT_CONVERSATION_TOOL_NAME,
      ],
    });
    this.extensionRunner = runner;
    await runner.load();
    if (this.disposed) return;
    this.rebuildToolCatalog();
    this.setAgentTools(this.activeTools());
  }

  /** Run a registered extension slash command in this session (spec 16 §8). */
  async runTrustedExtensionCommand(name: string, args: string): Promise<{ handled: boolean }> {
    if (!this.extensionRunner) return { handled: false };
    return { handled: await this.extensionRunner.runCommand(name, args) };
  }

  private extensionProviderFor(agent: RegisteredTrustedExtensionAgent, model: Model<Api>): RuntimeProviderConfig {
    const supportedThinkingLevels: ThinkingLevel[] = model.reasoning
      ? ["off", "low", "medium", "high"]
      : ["off"];
    return {
      id: agent.providerId,
      name: agent.name,
      modelId: model.id,
      apiKey: "",
      authKind: "none",
      extensionAgentKey: agent.key,
      supportsReasoning: model.reasoning,
      supportedThinkingLevels,
      modelConfig: genericModelConfig(model.id, ""),
    };
  }

  private applyExtensionAgent(agent: RegisteredTrustedExtensionAgent, model: Model<Api>): void {
    this.provider = this.extensionProviderFor(agent, model);
    this.model = model;
    this.models = createExtensionAgentModels({
      providerId: agent.providerId,
      providerName: agent.name,
      model,
      stream: { stream: agent.stream, streamSimple: agent.stream },
    });
    this.thinkingLevel = clampThinkingLevel(this.provider, this.thinkingLevel);
    this.agent.state.model = model;
    this.agent.state.thinkingLevel = agentThinkingLevel(this.thinkingLevel);
  }

  async activateTrustedExtensionAgent(agentKey: string, modelId: string): Promise<boolean> {
    const found = this.extensionRunner?.findAgent(agentKey, modelId);
    if (!found) return false;
    this.applyExtensionAgent(found.agent, found.model);
    return true;
  }

  private async setExtensionModel(model: unknown, signal?: AbortSignal): Promise<boolean> {
    if (!this.extensionRunner || !this.isIdle()) return false;
    const agent = this.extensionRunner.findAgentModel(model);
    if (!agent) return false;
    const modelId = model && typeof model === "object" && typeof (model as { id?: unknown }).id === "string"
      ? (model as { id: string }).id
      : "";
    const candidate = agent.models.find((item) => item.id === modelId);
    if (!candidate) return false;
    try {
      const result = await this.host.call<{ ok?: boolean }>("extensions.model.configure", {
        sessionId: this.sessionId,
        agentId: this.agentId,
        providerId: agent.providerId,
        modelId: candidate.id,
        thinkingLevel: this.thinkingLevel,
      });
      if (signal?.aborted || this.disposed || result?.ok === false) return false;
      this.applyExtensionAgent(agent, candidate);
      return true;
    } catch {
      return false;
    }
  }

  private isIdle(): boolean {
    return !this.agent.state.isStreaming;
  }

  private extensionModelRegistry(): Record<string, unknown> {
    const getRunner = () => this.extensionRunner;
    const models = () => [this.model, ...(getRunner()?.getAgentModels() ?? [])];
    const hasConfiguredProvider = (providerId: string) =>
      providerId === this.provider.id ||
      providerId === this.model.provider ||
      (getRunner()?.getAgents().some((agent) => agent.providerId === providerId) ?? false);
    return {
      getAll: () => [...new Map(models().map((model) => [`${model.provider}/${model.id}`, model])).values()],
      getAvailable: () => [...new Map(models().map((model) => [`${model.provider}/${model.id}`, model])).values()],
      find: (providerId: string, modelId: string) =>
        models().find((model) => model.provider === providerId && model.id === modelId),
      getProviderDisplayName: (providerId: string) =>
        getRunner()?.getAgents().find((agent) => agent.providerId === providerId)?.name ??
        (providerId === this.provider.id ? this.provider.name : providerId),
      getProviderAuthStatus: (providerId: string) => ({
        configured: hasConfiguredProvider(providerId),
        source: "plugin",
      }),
      hasConfiguredAuth: (model: { provider?: string }) =>
        typeof model.provider === "string" && hasConfiguredProvider(model.provider),
    };
  }

  getTrustedExtensionReports() {
    return this.extensionRunner?.getLoadReports() ?? [];
  }
  /**
   * The working directory extensions see: the project root, or the session
   * scratch for a temporary session. Scratch is otherwise created lazily by the
   * first host tool call (D114), so it is created here; a failure leaves the
   * path in place, because loading extensions must not fail the session.
   */
  private extensionCwd(): string {
    const root = this.workspaceRoot ?? this.projectPath;
    if (root) return root;
    if (!this.scratchDir) return process.cwd();
    try {
      mkdirSync(this.scratchDir, { recursive: true });
    } catch {
      // pi.exec reports the missing directory itself.
    }
    return this.scratchDir;
  }

  private createExtensionBridge(): TrustedExtensionBridge {
    const runtime = this;
    return {
      sessionId: this.sessionId,
      cwd: this.extensionCwd(),
      remoteWorkspace: Boolean(this.remoteWorkspace),
      getModel: () => runtime.model,
      setModel: (model, signal) => runtime.setExtensionModel(model, signal),
      modelRegistry: runtime.extensionModelRegistry(),
      getThinkingLevel: () => agentThinkingLevel(runtime.thinkingLevel),
      setThinkingLevel: (level) => {
        runtime.thinkingLevel = clampThinkingLevel(runtime.provider, level as ThinkingLevel);
      },
      isIdle: () => !runtime.agent.state.isStreaming,
      abort: () => {
        void runtime.abort();
      },
      hasPendingMessages: () => false,
      getContextUsage: () => {
        const budget = runtime.contextBudget(runtime.agent.state.messages);
        return {
          tokens: budget.tokens,
          contextWindow: budget.hardLimit,
          percent: budget.hardLimit > 0 ? Math.round((budget.tokens / budget.hardLimit) * 100) : null,
        };
      },
      compact: () => {
        throw Object.assign(new Error(CONTEXT_COMPACTION_RETIRED_MESSAGE), {
          errorCode: ErrorCodes.CONTEXT_COMPACTION_RETIRED,
        });
      },
      getSystemPrompt: () => runtime.agent.state.systemPrompt,
      getActiveTools: () => runtime.activeTools().map((tool) => tool.name),
      getAllTools: () => {
        const active = new Set(runtime.activeTools().map((tool) => tool.name));
        return [...runtime.toolCatalog.values()].map((tool) => ({
          name: tool.name,
          description: tool.description,
          active: active.has(tool.name),
        }));
      },
      setActiveTools: (names) => {
        const wanted = new Set(names);
        for (const name of runtime.deferredToolNames) {
          if (wanted.has(name)) runtime.activeDeferredToolNames.add(name);
          else runtime.activeDeferredToolNames.delete(name);
        }
        runtime.setAgentTools(runtime.activeTools());
      },
      getSessionName: () => runtime.extensionSessionName,
      setSessionName: async (name, signal) => {
        await runtime.host.call("session.rename", { id: runtime.sessionId, title: name });
        if (signal?.aborted || runtime.disposed) return;
        runtime.extensionSessionName = name;
        void runtime.extensionRunner?.emit("session_info_changed", {
          type: "session_info_changed",
          name,
        });
      },
      sendUserMessage: async (content, options, signal) => {
        const text = Array.isArray(content)
          ? content
              .map((part) => (isRecord(part) && typeof part.text === "string" ? part.text : ""))
              .join("")
          : String(content);
        // Host-owned queue (D386): Electron main routes this to the Agent
        // Host module, which drains it at the next turn boundary, or right
        // away when the session is idle. `steer` moves it to the head.
        const pushed = await runtime.host.call<{ id?: string }>("session.queuePush", {
          sessionId: runtime.sessionId,
          idempotencyKey: randomUUID(),
          content: text,
        });
        if (!signal?.aborted && !runtime.disposed && options?.deliverAs === "steer" && pushed?.id) {
          await runtime.host
            .call("session.queuePrioritize", { sessionId: runtime.sessionId, id: pushed.id })
            .catch(() => undefined);
        }
      },
      waitForIdle: () => runtime.agent.waitForIdle(),
      newSession: async () => {
        try {
          await runtime.host.call("session.create", {
            projectPath: runtime.projectPath,
            agentId: runtime.agentId,
          });
          return { cancelled: false };
        } catch {
          return { cancelled: true };
        }
      },
      fork: async (entryId) => {
        try {
          await runtime.host.call("session.fork", {
            sessionId: runtime.sessionId,
            throughMessageId: entryId || undefined,
          });
          return { cancelled: false };
        } catch {
          return { cancelled: true };
        }
      },
      requestUi: (extension, request, signal) => requestExtensionUi(
        (envelope) => runtime.host.call<TrustedExtensionUiResponse>("extensions.ui.request", envelope), {
          sessionId: runtime.sessionId,
          extensionId: extension.id,
          extensionLabel: extension.label,
          request,
        }, signal),
      publishCommands: (commands: TrustedExtensionCommand[]) => {
        void runtime.host
          .call("extensions.commands.publish", { sessionId: runtime.sessionId, commands })
          .catch(() => undefined);
      },
      publishDiagnostics: (diagnostics: TrustedExtensionDiagnostic[]) => {
        void runtime.host
          .call("extensions.diagnostics.publish", {
            sessionId: runtime.sessionId,
            diagnostics,
            reports: runtime.extensionRunner?.getLoadReports() ?? [],
          })
          .catch(() => undefined);
      },
    };
  }

  /**
   * A user row as the message the model reads: the prompt text it recorded
   * plus every attachment, and the `@path` text each image block replaced.
   * `undefined` when the row held no context at all.
   */
  private restoredUserRow(
    row: UiMessage,
    timestamp: number,
  ): { message: AgentMessage; imageReferences: readonly string[] } | undefined {
    const attachments = (row.attachments ?? []).map((attachment) =>
      runtimeAttachmentFromMessage(attachment, attachment.data),
    );
    let text = row.sessionMessage
      ? formatSessionMessage(row.content, row.sessionMessage)
      : row.content;
    const prompt: RuntimePrompt = { text, attachments };
    // An attachment is evidence whose narrative trace survives even when the
    // row carries no text and no bytes: keep the row so a rebuild can leave
    // its `@path` behind instead of dropping the turn.
    if (!(text || "").trim() && attachments.length === 0) {
      return undefined;
    }
    // References for image blocks, in prompt order. An image without bytes
    // never becomes a block, so name every image attachment instead.
    const imageAttachments = attachments.filter((a) => a.kind === "image");
    const imageReferences =
      imageAttachments.length > 0 &&
      imageAttachments.some((a) => !a.data)
        ? imageAttachments.map((a) => recordedImageReference(a))
        : imageBlockReferences(prompt);
    // A non-image file the prompt did not place inline was named only in the
    // model copy Main built at send time; the durable row holds just the
    // attachment. Restore that one reference so every source names it once.
    for (const attachment of attachments) {
      if (attachment.kind !== "file") continue;
      const refText = formatPromptPathText(attachment.path);
      if (!refText || text.includes(refText)) continue;
      if (promptNamesAttachment(text, attachment)) continue;
      if (attachment.inlinePath === refText) continue;
      text = text ? `${text}\n${refText}` : refText;
      prompt.text = text;
    }
    const content = promptContent(prompt);
    const blank =
      typeof content === "string"
        ? !content.trim()
        : !content.some(
            (block) =>
              block.type === "image" ||
              (typeof block.text === "string" && Boolean(block.text.trim())),
          );
    if (blank) {
      // No text and no image block: the recorded references are the whole
      // message. Leaving an empty user content here would send one verbatim
      // on resume, undo, and compaction tails alike.
      const refs = [...new Set(imageReferences.filter((r) => r.trim()))];
      if (refs.length === 0) return undefined;
      return {
        message: {
          role: "user",
          content: refs.map((text) => ({ type: "text" as const, text })),
          timestamp,
        },
        imageReferences,
      };
    }
    return {
      message: { role: "user", content, timestamp },
      // Keep the `@path` each image block replaced, so a rebuild can put the
      // reference back where it drops the bytes.
      imageReferences,
    };
  }

  /**
   * The provider frame a persisted or settled assistant row is written in.
   *
   * Hosted search persists the adapter's raw content parts on
   * `hostedSearch.replay` so Anthropic/Responses can ground later turns after
   * a restart; losing them (the pre-D120 tool behavior) collapsed a reseeded
   * session to bare chat text.
   */
  private restoredAssistantFrame(): TranscriptAssistantFrame {
    const api = apiBindingForProviderModel(this.provider).api;
    return {
      api,
      // Persisted providerId identifies a local account; Pi compares its vendor
      // identity to decide whether native thinking can be replayed. Keep known
      // account/model switches distinct; legacy rows have no source identity
      // and retain the existing current-model fallback. The same identity
      // serves a row the session can still see and one only a rebuild reads.
      providerFor: (row) =>
        !row.providerId || row.providerId === this.provider.id
          ? this.model.provider
          : row.providerId,
      modelFor: (row) => row.modelId || this.model.id,
      provider: this.model.provider,
      model: this.model.id,
    };
  }

  /**
   * A `tool_use` id has to be unique across the request: Anthropic-family
   * endpoints (DeepSeek's included) reject the whole turn with "tool_use ids
   * must be unique" (issue #718), and a session that hits that 400 cannot
   * continue. Every message the next request carries passes through here, so
   * this is the one place that can guarantee the provider's rule for both a
   * rebuilt context and one that grew during this process.
   *
   * The transcript is append-only and tolerates a retried append, so the same
   * call can reach the request twice: under the same row id (which the host's
   * keep-last dedupe already collapses) or a new one (which it cannot). The
   * first occurrence wins, and a later call *or* a later result for that id is
   * dropped, so the pair the provider validates stays well-formed — one call,
   * one result. What was dropped is logged with its ids, because the next
   * report of this should name the writer instead of only the provider's
   * sentence.
   */
  private dropDuplicateToolCalls(messages: AgentMessage[]): AgentMessage[] {
    const drop = dedupeToolCallMessages(messages);
    reportDuplicateToolCallDrop(this.sessionId, drop);
    return drop.messages;
  }

  /** How this runtime turns one persisted row into the message it stands for. */
  private transcriptReaders(): TranscriptRowReaders {
    return {
      systemRow: (row) => this.systemJournal.restore(row),
      userRow: (row, timestamp) => this.restoredUserRow(row, timestamp),
      toolRow: (row, timestamp) => toolResultFromUi(row, timestamp),
      assistantFrame: () => this.restoredAssistantFrame(),
    };
  }

  /**
   * The live provider view with one checkpoint spliced in at its boundary.
   *
   * The boundary is the durable row the checkpoint was filed against. When the
   * live transcript names that same row differently — a tool result recorded
   * under the provider's call id, a row that arrived before its durable id —
   * the replayable count through that boundary in this transcript is used,
   * with the position captured with the source as fallback, instead of
   * dropping the checkpoint and replaying history it already replaced.
   */
  private entriesWithCompaction(
    checkpoint: ContextCompactionRecord | undefined = this.activeCompaction,
  ): Entry[] {
    const entries: Entry[] = [...this.transcript.entries()];
    if (!checkpoint) return entries;
    if (isRecord(checkpoint.details) && checkpoint.details.systemMessageJson) {
      this.systemJournal.rememberCheckpoint(checkpoint.details.systemMessageJson);
    }
    // The splice is by row id first (exact when both views agree). On a
    // miss, the ordinal is the replayable count through the boundary in
    // this same transcript: a visible-only boundary row (an aborted
    // settle) is a record here in both the live and restored views, so
    // the count locates it after a restart too, when no in-memory
    // capture ordinal survives. Only a positive count that fits the
    // entry line is used; the capture ordinal captured at install is
    // the fallback for the one namespace this transcript cannot name —
    // a durable tool-result row id, which the live transcript records
    // under the provider call id instead.
    const derivedOrdinal = this.transcript.replayableCountThrough(
      checkpoint.throughMessageId,
    );
    const durable = this.durableBoundary;
    const ordinal =
      derivedOrdinal !== undefined && derivedOrdinal > 0 && derivedOrdinal <= entries.length
        ? derivedOrdinal
        : durable && durable.throughMessageId === checkpoint.throughMessageId
          ? durable.ordinal
          : undefined;
    const anchor = {
      throughMessageId: checkpoint.throughMessageId,
      ...(ordinal !== undefined ? { ordinal } : {}),
    };
    const spliced = insertCheckpointEntry(
      entries,
      checkpoint,
      anchor,
      (record, seq) => this.compactionEntryFor(record, seq),
    );
    return spliced ?? entries;
  }

  /**
   * The `Entry` one checkpoint compiles to, used both when splicing it into the
   * live path and when replaying its own provider view (a rebuild's baseline,
   * an undo's restored source).
   */
  private compactionEntryFor(
    checkpoint: ContextCompactionRecord,
    seq = 0,
  ): CompactionEntry {
    return {
      type: "compaction",
      id: checkpoint.id,
      seq,
      parentId: checkpoint.throughMessageId,
      timestamp: timestampMs(checkpoint.createdAt),
      summary: checkpoint.summary,
      tokensBefore: checkpoint.tokensBefore,
      // pi 0.84 dereferences `retainedTail` unconditionally when it finds a
      // previous compaction entry, so a checkpoint restored without a usable
      // tail has to read as empty rather than absent.
      retainedTail:
        retainedTailForContext(checkpoint.retainedTail, checkpoint.details) ??
        [],
      details: toJsonValue(checkpoint.details),
      // Desktop-owned checkpoints are not pi extension-hook compactions.
      fromHook: false,
      usage: checkpoint.usage as Usage | undefined,
    };
  }
  private buildToolDefinitions(): AgentTool[] {
    // With a scratch dir provisioned, file tools accept absolute paths into
    // it as a second root (D114); keep the wording in sync with host-core.
    const scratchPathHint = this.scratchDir
      ? " `path` is workspace-relative, or an absolute path inside the session scratch directory."
      : "";
    const externalPathHint =
      " An explicit path outside the workspace and session scratch roots requires permission unless the effective mode is Auto.";
    const describe = (toolName: string): string => {
      if (toolName === "GenerateImages") return imageGenerationDescription;
      if (scheduledToolDescriptions[toolName]) return scheduledToolDescriptions[toolName];
      switch (toolName) {
        case "BrowserPreview":
          return "Open an HTML file in PI-Desktop's built-in browser panel. `path` may be relative to a project folder or this session's scratch directory, or an absolute path inside those roots. No project is required for scratch previews. The preview live-reloads on later edits to the file or its sibling assets, so call once per page.";
        case "Read":
          return (
            "Read a bounded window from an existing regular text file, never a directory. " +
            "The result always includes `totalLines` so you know the file\'s scale upfront. " +
            "`content` is line-numbered (`N:`) under a `[path#TAG]` header; `tag` is the whole-file 4-hex Edit anchor. " +
            "`truncated` is true only when this window was cut short, not merely because the file continues. " +
            "For files beyond the default window, use Grep to locate the target content first, then Read " +
            "the relevant range with `offset` and `limit`. Activate and use Glob " +
            "when a directory must be listed or the file name is uncertain." +
            `${scratchPathHint}${externalPathHint}`
          );
        case "Glob":
          return (
            "List files by glob pattern, newest first. Use `path` to scope the " +
            "directory and `limit` to bound results; patterns use `/` as a " +
            "portable separator." +
            `${scratchPathHint}${externalPathHint}`
          );
        case "Grep":
          return (
            "Search file contents with a Rust-compatible regex. `path` may name one file " +
            "or a directory tree. Use `path` and " +
            "`include` to narrow the scan, `headLimit` to bound results, and " +
            'outputMode: "filesWithMatches" or "count" when content is unnecessary; ' +
            "`path` accepts portable relative paths." +
            `${scratchPathHint}${externalPathHint}`
          );
        case "Write":
          return `Create or overwrite a file. Deliverables go into the workspace; temporary/intermediate files go into the scratch directory.${scratchPathHint}${externalPathHint}`;
        case "Edit":
          return `Replace, insert, or delete lines in an existing file. Names positions and supplies new content only — never old_string. Required: path, tag (4 hex from the latest Read/Grep/Write/Edit), ops. Ops: PUT N.=M: replace inclusive lines N–M; PUT <N: insert before N; PUT >N: insert after N; PUT >$: append; CUT N.=M delete; REM delete the file; MV DEST rename after other ops. Body rows are + plus the final line text. Every PUT with body rows must include the trailing colon, for example PUT 48.=48:; PUT 48.=48 followed by + rows is invalid. A colonless PUT is only for a register paste such as PUT <1 @name. No -old or context rows. Ranges name only the lines being changed. Re-ground on the tag returned by every successful write. After one failed Edit, classify the error: Read the live file for a stale tag or unseen lines (or retry unchanged on a complete EDIT_LINES_UNSEEN reveal), but correct syntax or range errors directly; do not guess. Do not edit the same path concurrently.${scratchPathHint}${externalPathHint}`;
        case "Bash":
          return `${commandShellToolDescription(this.commandShell, this.scratchDir)} Use Edit or Write instead of apply_patch, git apply, or patch; do not retry a failed shell patch command repeatedly.`;
        case "TodoWrite":
          return todoWriteDescription;
        case ASK_TOOL_NAME:
          return `Ask the user one or more questions. Keep each question to ${MAX_ASK_TOOL_QUESTION_CHARS} characters or fewer. Use Markdown in question text and option labels when formatting helps (for example, emphasis, inline code, or lists); the desktop card renders it safely. Plain strings and existing { label, description? } options are accepted; descriptions remain plain text and answers return the selected source label. The card always provides a custom user-input option. Give the call an optional \`description\`: a short, user-facing, task-focused summary of what the questions are about, for example "Choose the deployment target", so the collapsed transcript row shows the ask's intent instead of one of its questions.`;
        case "PluginScaffold":
          return "Create a PI-Desktop plugin from a template and load it for development. `directory` is workspace-relative and must be empty or new; `template` is one of panel-basic, agent-tool-basic, skill-pack, full-demo. Use this instead of hand-writing plugin files.";
        case "PluginCheck":
          return "Validate a PI-Desktop plugin directory against every rule the installer enforces (manifest, entry file, panel, skills, permissions, package limits). `directory` is workspace-relative. Run this before packaging.";
        case "PluginPack":
          return "Package a PI-Desktop plugin directory into an installable dist/<id>-<version>.piplug. `directory` is workspace-relative. Runs the same validation as PluginCheck first and refuses to package a plugin with errors. Never build a .piplug with shell tools — the installer only accepts uncompressed archives.";
        default:
          return `${toolName} tool via PI-Desktop host-core`;
      }
    };
    // One entry per tool: the shapes diverge enough that a chain of ternaries
    // stopped being readable.
    const parameters: Record<string, Parameters<typeof Type.Object>[0]> = {
      GenerateImages: imageGenerationParameters,
      TodoWrite: todoWriteParameters,
      Read: {
        path: pathParam(
          "Existing regular file only, never a directory; workspace-relative or explicitly approved.",
        ),
        file_path: aliasParam("path"),
        offset: Type.Optional(
          Type.Number({ minimum: 0, description: "0-based line offset; defaults to 0." }),
        ),
        limit: Type.Optional(
          Type.Number({ minimum: 1, description: "Maximum lines to return; defaults to 2000." }),
        ),
      },
      BrowserPreview: {
        path: pathParam("File to preview inside the session's project folders or scratch directory."),
        file_path: aliasParam("path"),
      },
      Glob: {
        pattern: pathParam("Glob pattern, for example **/*.ts."),
        query: aliasParam("pattern"),
        path: Type.Optional(
          Type.String({
            description:
              "Directory to search; defaults to the workspace root and accepts an absolute scratch path.",
          }),
        ),
        limit: Type.Optional(
          Type.Number({ minimum: 1, description: "Maximum entries; defaults to 100." }),
        ),
      },
      Grep: {
        pattern: pathParam("Rust-compatible regex matched per line."),
        query: aliasParam("pattern"),
        path: Type.Optional(
          Type.String({
            description:
              "File or directory to search; defaults to the workspace root and accepts an absolute scratch path.",
          }),
        ),
        include: Type.Optional(
          Type.String({ description: "Glob filter, for example **/*.{ts,tsx}." }),
        ),
        outputMode: Type.Optional(
          Type.Union([
            Type.Literal("content"),
            Type.Literal("filesWithMatches"),
            Type.Literal("count"),
          ]),
        ),
        headLimit: Type.Optional(
          Type.Number({ minimum: 1, description: "Maximum matches or files; defaults to 200." }),
        ),
        caseInsensitive: Type.Optional(Type.Boolean()),
      },
      Write: {
        path: pathParam("File to write; workspace-relative."),
        file_path: aliasParam("path"),
        content: Type.String(),
      },
      Edit: {
        path: pathParam("File to edit; workspace-relative."),
        file_path: aliasParam("path"),
        tag: Type.Optional(
          Type.String({
            description:
              "4 uppercase hex from the latest Read, Grep, Write, or Edit for this path. Required unless legacy old_string/new_string is used.",
          }),
        ),
        ops: Type.Optional(
          Type.String({
            description:
              "One or more operation headers with + body rows, newline separated. A PUT with body rows must end its header with `:` (for example, `PUT 48.=48:`); `PUT 48.=48` followed by + rows is invalid. A colonless PUT is only for a register paste such as `PUT <1 @name`. Required unless legacy old_string/new_string is used.",
          }),
        ),
        old_string: Type.Optional(
          Type.String({
            description:
              "Legacy text replacement: exact text to be replaced (must match exactly once in the target file).",
          }),
        ),
        new_string: Type.Optional(
          Type.String({
            description:
              "Legacy text replacement: new text to replace old_string with.",
          }),
        ),
      },
      Bash: {
        command: Type.String(),
        timeout: Type.Optional(
          Type.Number({
            minimum: MIN_COMMAND_TIMEOUT_SECONDS,
            // Models routinely send milliseconds; a wider schema bound lets the
            // runtime read the intent instead of burning the turn (D273 / D329).
            maximum: MAX_ACCEPTED_COMMAND_TIMEOUT,
            description:
              `Optional command timeout in seconds from 1 to ${MAX_COMMAND_TIMEOUT_SECONDS}; defaults to 60 seconds.`,
          }),
        ),
        // Optional display metadata (see BASH_DESCRIPTION_PARAM_GUIDANCE):
        // absent on calls from older providers, callers, and replays.
        description: Type.Optional(
          Type.String({ description: BASH_DESCRIPTION_PARAM_GUIDANCE }),
        ),
      },
      PluginScaffold: {
        template: Type.String(),
        directory: Type.String(),
        id: Type.Optional(Type.String()),
        name: Type.Optional(Type.String()),
      },
      PluginCheck: { directory: Type.String() },
      PluginPack: { directory: Type.String() },
    };
    const exec = (toolName: string): AgentTool => {
      const run = async (
        toolCallId: string,
        params: unknown,
        signal?: AbortSignal,
        onUpdate?: Parameters<AgentTool["execute"]>[3],
        skillBatch?: SameBatchSkillLoads,
      ): Promise<AgentToolResult<unknown>> => {
        const mutationPath = PATH_MUTATING_TOOLS.has(toolName) && isRecord(params) && typeof params.path === "string"
          ? this.remoteWorkspace
            ? remoteMutationIdentity(this.remoteWorkspace, params.path)
            : await mutationFailureKey(
                params.path,
                this.workspaceRoot ?? this.projectPath ?? this.scratchDir,
              )
          : undefined;
        await this.loadPathInstructionsForCall(toolName, params, toolCallId);
        const isBash = toolName === "Bash";
        const timeoutMs = isBash ? commandTimeoutMs(params) : undefined;
        let progress = "";
        let progressDirty = false;
        let progressTimer: ReturnType<typeof setTimeout> | undefined;
        let settled = false;
        let abortRequested = false;
        let cleaned = false;
        let abortError: unknown;
        let abortPromise: Promise<void> | undefined;
        let cleanup: (flush: boolean) => void = () => undefined;
        const flushProgress = () => {
          progressTimer = undefined;
          if (!onUpdate || !progress || !progressDirty) return;
          progressDirty = false;
          try {
            onUpdate({
              content: [{ type: "text", text: progress }],
              details: { output: progress },
            });
          } catch {
            // Progress is advisory; a renderer callback must not fail the tool.
          }
        };
        const scheduleProgress = () => {
          if (!onUpdate || progressTimer || settled) return;
          progressTimer = setTimeout(flushProgress, TOOL_OUTPUT_UPDATE_THROTTLE_MS);
        };
        const unsubscribeOutput = isBash && this.host.onNotification
          ? this.host.onNotification((method, params) => {
              if (
                settled ||
                method !== "tools.output" ||
                !isToolsOutputParams(params) ||
                params.sessionId !== this.sessionId ||
                params.toolCallId !== toolCallId ||
                params.commandShellId !== this.commandShell.id
              ) {
                return;
              }
              progress = appendToolProgress(progress, params.chunk);
              progressDirty = true;
              scheduleProgress();
            })
          : undefined;
        const abort = () => {
          // Every host-bound call is cancellable on its own identity: the host
          // keys on (sessionId, toolCallId), so no turn or tool name decides
          // whether a stop can reach this call.
          if (abortRequested || settled) return;
          abortRequested = true;
          abortPromise = this.host
            .call("tools.abort", {
              sessionId: this.sessionId,
              toolCallId,
            })
            .then(
              () => undefined,
              (error) => {
                abortError = error;
              },
            );
          cleanup(true);
        };

        cleanup = (flush: boolean) => {
          if (cleaned) return;
          cleaned = true;
          settled = true;
          if (progressTimer) clearTimeout(progressTimer);
          if (flush) flushProgress();
          unsubscribeOutput?.();
          signal?.removeEventListener("abort", abort);
          this.activeToolProgressCleanups.delete(cleanup);
        };
        this.activeToolProgressCleanups.add(cleanup);
        if (signal?.aborted) {
          cleanup(false);
          throw Object.assign(new Error("tool execution aborted before it started"), {
            errorCode: "TOOL_ABORTED",
          });
        }
        if (signal) {
          signal.addEventListener("abort", abort, { once: true });
        }

        let result: {
          ok: boolean;
          content: unknown;
          isError?: boolean;
          errorCode?: string;
          denied?: boolean;
        } | undefined;
        let executionError: unknown;
        let executionFailed = false;
        try {
          result = await this.host.call<{
              ok: boolean;
              content: unknown;
              isError?: boolean;
              errorCode?: string;
              denied?: boolean;
            }>("tools.execute", {
              sessionId: this.sessionId,
              turnId: this.turnId,
              toolCallId,
              toolName,
              args: params,
              agentId: this.agentId,
              ...(isBash
                ? {
                    expectedCommandShellId: this.commandShell.id,
                    expectedCommandShellDialect: this.commandShell.dialect,
                    timeoutMs,
                  }
                : {}),
              ...(toolName.startsWith("plugin_")
                ? {
                    declaredRisk: this.pluginTools.find(
                      (tool) => tool.name === toolName,
                    )?.risk,
                  }
                : {}),
              // A delegate's tool call carries its definition's permission
              // scope (ADR 0089); the host resolves the call under that scope
              // instead of the session identity. Parent calls never carry it.
              ...(this.delegatePermissionScopes.has(toolCallId)
                ? { permissionScope: this.delegatePermissionScopes.get(toolCallId) }
                : {}),
              // A Write/Edit delegate of an isolated session runs in its own
              // worktree; host-core resolves the key against its registry.
              ...(this.delegateWorktrees.has(toolCallId)
                ? { delegationId: this.delegateWorktrees.get(toolCallId) }
                : {}),
            });
        } catch (error) {
          executionFailed = true;
          executionError = error;
        } finally {
          this.delegatePermissionScopes.delete(toolCallId);
          cleanup(true);
        }
        if (abortPromise) await abortPromise;
        if (abortError) throw abortError;
        if (executionFailed) throw executionError;
        if (!result) throw new Error("tool execution returned no result");
        const recordParams = isRecord(params) ? params : undefined;
        // A cancelled call is not a failed mutation: the user's stop must not
        // spend the recovery budget, and it must not end the turn as an
        // exhausted retry budget. The result is left exactly as the host
        // reported it, so an abort stays distinguishable from a failure.
        const cancelledToolExecution = abortRequested || result.errorCode === "TOOL_ABORTED";
        const failedToolExecution =
          !result.ok && result.denied !== true && !cancelledToolExecution;
        const failedEditPath =
          toolName === "Edit" &&
          failedToolExecution &&
          typeof recordParams?.path === "string"
            ? recordParams.path
            : undefined;
        const failedPatchCommand =
          toolName === "Bash" &&
          failedToolExecution &&
          isPatchCommand(recordParams?.command);
        const mutationOwner = this.mutationOwners.get(toolCallId);
        const targetKey = failedEditPath
          ? mutationPath
          : failedPatchCommand
            ? BASH_PATCH_FAILURE_KEY
            : undefined;
        const failureKey = targetKey
          ? `${mutationOwner ?? "parent"}\0${targetKey}`
          : undefined;
        const mutationFailureKind = failedEditPath
          ? "edit"
          : failedPatchCommand
            ? "patch-command"
            : undefined;
        // A recoverable code is forgiven once per path, not once per call: a
        // stale tag followed by unseen lines is two different honest failures,
        // while the same code twice on the same path is a model that ignored
        // what the first error told it.
        const graceKey =
          failureKey !== undefined &&
          typeof result.errorCode === "string" &&
          RECOVERABLE_MUTATION_ERROR_CODES.has(result.errorCode)
            ? `${failureKey}\u0000${result.errorCode}`
            : undefined;
        const grantedRecoveryGrace =
          graceKey !== undefined && !this.mutationRecoveryGraces.has(graceKey);
        if (graceKey !== undefined && grantedRecoveryGrace) {
          this.mutationRecoveryGraces.add(graceKey);
        }
        const mutationFailureAttempt =
          failureKey && !grantedRecoveryGrace
            ? (this.mutationFailureCounts.get(failureKey) ?? 0) + 1
            : undefined;
        const terminateAfterMutationFailure =
          mutationFailureAttempt !== undefined &&
          mutationFailureAttempt >= MAX_MUTATION_RECOVERY_FAILURES;
        if (failureKey && mutationFailureAttempt !== undefined) {
          this.mutationFailureCounts.set(failureKey, mutationFailureAttempt);
        }
        // The guard counts consecutive failures. A write that landed is
        // progress, so it clears that path's history instead of leaving one
        // stale strike to terminate the next unrelated failure.
        if (!failureKey && result.ok) {
          const succeededTarget =
            PATH_MUTATING_TOOLS.has(toolName) && typeof recordParams?.path === "string"
              ? mutationPath
              : toolName === "Bash" && isPatchCommand(recordParams?.command)
                ? BASH_PATCH_FAILURE_KEY
                : undefined;
          const succeededKey = succeededTarget
            ? `${mutationOwner ?? "parent"}\0${succeededTarget}`
            : undefined;
          if (succeededKey !== undefined) {
            this.mutationFailureCounts.delete(succeededKey);
            for (const key of this.mutationRecoveryGraces) {
              if (key.startsWith(`${succeededKey}\u0000`)) {
                this.mutationRecoveryGraces.delete(key);
              }
            }
          }
        }
        if (terminateAfterMutationFailure) {
          this.terminatingToolCalls.add(toolCallId);
          // The loop stops after this batch, so nothing downstream would
          // explain why. Hold the reason for agent_end to turn into a visible
          // row instead of a turn that just ends.
          if (!mutationOwner) {
            this.pendingMutationTermination = {
              kind: mutationFailureKind ?? "edit",
              target: failedEditPath ?? "the patch command",
              ...(typeof result.errorCode === "string"
                ? { lastErrorCode: result.errorCode }
                : {}),
            };
          } else {
            const kind = mutationFailureKind ?? "edit";
            this.delegateMutationTerminations.set(toolCallId, {
              code: "MUTATION_RETRY_BUDGET_EXHAUSTED",
              message: mutationTerminationMessage(
                kind,
                failedEditPath ?? "the patch command",
                result.errorCode,
              ),
            });
          }
        }
        const rawContent = result.content;
        const imageBlocks: Array<{ type: "image"; data: string; mimeType: string }> = [];
        let text: string;
        let details: unknown = rawContent;
        // Collect image blocks from a content-block array; only well-formed
        // image entries ({ type, data, mimeType }) are accepted. Tool output
        // travels the same way as the user's own attachments: the transport
        // always advertises image input, so capability metadata must not
        // silently discard a picture the tool actually produced.
        const collectImageBlocks = (blocks: unknown[]): void => {
          for (const block of blocks) {
            if (
              isRecord(block) &&
              block.type === "image" &&
              typeof block.data === "string" &&
              typeof block.mimeType === "string"
            ) {
              imageBlocks.push({
                type: "image",
                data: block.data,
                mimeType: block.mimeType,
              });
            }
          }
        };
        if (typeof rawContent === "string") {
          text = rawContent;
        } else if (Array.isArray(rawContent)) {
          // Plugin tools may return a bare content-block array
          // ([{ type: "text" }, { type: "image" }]); render the text blocks
          // and hand images to the model instead of stringifying (#1360).
          const textParts: string[] = [];
          for (const block of rawContent) {
            const blockText = hostContentBlockText(block);
            if (blockText !== undefined) textParts.push(blockText);
          }
          collectImageBlocks(rawContent);
          text =
            textParts.join("\n") ||
            JSON.stringify(withoutInlineBinary(rawContent), null, 2);
          details = { blocks: rawContent, imageCount: imageBlocks.length };
        } else if (isRecord(rawContent) && Array.isArray(rawContent.content)) {
          // MCP tools return `content: [{ type: "image" | "text", ... }]`.
          const contentBlocks = rawContent.content;
          const textParts: string[] = [];
          for (const block of contentBlocks) {
            const blockText = hostContentBlockText(block);
            if (blockText !== undefined) textParts.push(blockText);
          }
          collectImageBlocks(contentBlocks);
          text =
            textParts.join("\n") ||
            JSON.stringify(withoutInlineBinary(rawContent), null, 2);
          details = { ...rawContent, imageCount: imageBlocks.length };
        } else if (isRecord(rawContent) && Array.isArray(rawContent.images)) {
          text =
            typeof rawContent.text === "string"
              ? rawContent.text
              : JSON.stringify(
                  { ...rawContent, images: undefined },
                  null,
                  2,
                );
          for (const image of rawContent.images) {
            if (
              !isRecord(image) ||
              typeof image.data !== "string" ||
              typeof image.mimeType !== "string"
            ) {
              continue;
            }
            imageBlocks.push({
              type: "image",
              data: image.data,
              mimeType: image.mimeType,
            });
          }
          const { images: _images, ...rest } = rawContent;
          details = {
            ...rest,
            ...(typeof rawContent.path === "string" ? { path: rawContent.path } : {}),
            imageCount: imageBlocks.length,
          };
        } else {
          text = JSON.stringify(rawContent, null, 2);
        }
        // A skill document the model already holds in full is not worth
        // sending again: the body is the largest result it can ask for. The
        // decision is read from the context that owns this call
        // (skill-context.ts): this runtime's own for a session call, the
        // delegate's for a delegated one. An evicted, revised, or
        // never-delivered document still loads.
        if (toolName === SKILL_TOOL_NAME && result.ok && result.isError !== true) {
          skillBatch?.settle(toolCallId, text);
          const contextMessages =
            this.delegateCallContexts.get(toolCallId)?.() ??
            this.liveSessionContext().messages;
          const earlierBatchDocuments = skillBatch
            ? await skillBatch.documentsBefore(toolCallId)
            : [];
          const reused = repeatedSkillNotice(
            contextMessages,
            text,
            typeof recordParams?.id === "string" ? recordParams.id : "",
            earlierBatchDocuments,
          );
          if (reused !== undefined) {
            // The result details are what main persists and what a restored
            // context replays: they must carry what the model actually saw, so
            // the expanded Skill row and the replayed body agree.
            text = reused;
            details = reused;
          }
        }
        if (!result.ok) this.failedHostToolCalls.add(toolCallId);
        return {
          content: [{ type: "text", text }, ...imageBlocks],
          details,
          ...(terminateAfterMutationFailure ? { terminate: true } : {}),
          isError: result.isError === true || result.ok === false,
        };
      };
      return {
        name: toolName,
        label: toolName,
        description: describe(toolName),
        parameters: Type.Object(
          scheduledToolParameters[toolName] ?? parameters[toolName] ?? { command: Type.String() },
        ),
        // Normalizing here, above the write lock, means every consumer below
        // this line — the lock key, the host call, the transcript record — sees
        // canonical argument names only (D273).
        execute: async (toolCallId, rawParams, signal, onUpdate) => {
          const params = normalizeToolParams(toolName, rawParams);
          requireAliasedParams(toolName, params);
          const skillBatch = toolName === SKILL_TOOL_NAME
            ? this.skillBatchFor(toolCallId)
            : undefined;
          try {
            return await (PATH_MUTATING_TOOLS.has(toolName)
              ? this.writeLocks.run(
                  isRecord(params) ? String(params.path ?? "") : "",
                  () => run(toolCallId, params, signal, onUpdate, skillBatch),
                )
              : run(toolCallId, params, signal, onUpdate, skillBatch));
          } finally {
            // Release later duplicate checks even when admission, host transport,
            // or cancellation ends this call before a document is available.
            skillBatch?.settle(toolCallId);
          }
        },
      };
    };

    const askTool: AgentTool = {
      name: ASK_TOOL_NAME,
      label: "Ask questions",
      description: describe(ASK_TOOL_NAME),
      parameters: Type.Object({
        // Display metadata for the collapsed transcript row: optional, never
        // part of the request, and never part of the recorded result.
        description: Type.Optional(
          Type.String({ description: ASK_TOOL_DESCRIPTION_PARAM_GUIDANCE }),
        ),
        questions: Type.Array(
          Type.Object({
            question: Type.String({ maxLength: MAX_ASK_TOOL_QUESTION_CHARS }),
            options: Type.Array(
              Type.Union([
                Type.String(),
                Type.Object({
                  label: Type.String(),
                  description: Type.Optional(Type.String()),
                }),
              ]),
            ),
            multiSelect: Type.Optional(Type.Boolean()),
          }),
        ),
      }),
      execute: async (toolCallId, params, signal) => {
        const questions = this.normalizeAskQuestions(params);
        if (!questions) {
          return {
            content: [
              {
                type: "text",
                text: `${ASK_TOOL_NAME} requires 1–20 questions. Each question must contain 1–${MAX_ASK_TOOL_QUESTION_CHARS} characters and at least one option.`,
              },
            ],
            details: { errorCode: "ASKTOOL_INVALID_ARGUMENT" },
            isError: true,
          };
        }
        const request: AskToolRequest = {
          requestId: randomUUID(),
          sessionId: this.sessionId,
          toolCallId,
          questions,
        };
        const answers = await this.waitForAskTool(request, signal);
        const text = formatAskToolOutput(questions, answers);
        return {
          content: [{ type: "text", text }],
          details: { questions, answers },
        };
      },
    };

    // The single open harness declares every builtin tool, including the
    // mutating ones: approval and permission policy are enforced by the host
    // at execution time, not by hiding declarations.
    const tools = [
      "Read",
      "Bash",
      "Edit",
      "Write",
      "Glob",
      "Grep",
      "BrowserPreview",
      "PluginCheck",
      "TodoWrite",
      "PluginScaffold",
      "PluginPack",
      "GenerateImages",
      ...Object.keys(scheduledToolParameters),
    ];
    const builtins = tools.map(exec);
    const jevTools: AgentTool[] = this.jevApiKey
      ? [createJevClassifierTool(this.jevApiKey)]
      : [];

    // Every plugin tool is declared; the host enforces per-action
    // restrictions at execute time.
    const pluginTools: AgentTool[] = this.pluginTools.map((def) => {
      const description =
        def.description || `${def.name} plugin tool`;
      return {
        name: def.name,
        label: def.name,
        description,
        parameters: (def.parameters ??
          Type.Object({})) as AgentTool["parameters"],
        execute: exec(def.name).execute,
      };
    });
    // Only offered when a plugin actually taught a skill; Electron main serves
    // it locally (host-core never sees the skill documents).
    const skillTools: AgentTool[] = this.pluginSkills.length
      ? [
          {
            name: SKILL_TOOL_NAME,
            label: "Skill",
            description:
              "Load the full instructions of one skill listed in the Skills section of your system prompt. Pass its exact id (for example \"demo.hello/release-notes\"). Returns the skill document; follow it for the current task.",
            parameters: Type.Object({
              id: Type.String({
                description: "Skill id exactly as listed in the Skills section.",
              }),
            }),
            execute: exec(SKILL_TOOL_NAME).execute,
          },
        ]
      : [];
    // Delegation declarations are always published; publishing a schema
    // never grants delegation permission by itself.
    const subagentTools =
      this.rootDelegationToolsVisible()
        ? [
             this.buildSubagentTool(),
             this.buildSubagentWaitTool(),
             this.buildSubagentListTool(),
             this.buildSubagentStopTool(),
             this.buildSubagentSteerTool(),
          ]
        : [];
    // No main-handoff tool: the runtime-owned handoff is decided and
    // summarized by the runtime at safe boundaries and offers the model no
    // handoff surface at all (ADR 0357). Historical `MainHandoff` rows in
    // transcripts still replay and render; nothing new is declared.
    // Trusted extension tools are non-core: the per-mode allowlist and
    // ToolSearch deferral treat them like plugin tools (spec 16 §7).
    const extensionTools = this.extensionRunner?.getAgentTools() ?? [];
    return [
      ...builtins,
      ...jevTools,
      askTool,
      ...pluginTools,
      ...skillTools,
      ...subagentTools,
            ...extensionTools,
    ];
  }

  /**
   * Build the complete registry before selecting fixed or on-demand
   * declarations. Execution activation and Host permissions remain separate
   * from the provider-visible schemas.
   */
  private rebuildToolCatalog(): void {
    const catalog = new Map<string, AgentTool>();
    for (const tool of this.buildToolDefinitions()) {
      // `ReadParentConversation` is runtime-owned and child-only: the name
      // is reserved, so no plugin or extension tool may enter the parent
      // catalog under it (a delegate's copy is created fresh at spawn).
      if (tool.name === READ_PARENT_CONVERSATION_TOOL_NAME) continue;
      // The provider-facing schema is settled here, at the single origin of
      // every tool, so the session agent and a delegated `Task` run send the
      // same declaration (#864). Execution uses pi's parallel default; tools
      // that own a real resource constraint enforce it at that resource.
      catalog.set(tool.name, withExplicitRequired(tool));
    }
    this.toolCatalog = catalog;
    this.deferredToolNames = new Set(
      [...this.toolCatalog.keys()].filter(
        (name) => !this.isCoreTool(name) && name !== TOOL_SEARCH_NAME,
      ),
    );
    for (const name of this.activeDeferredToolNames) {
      if (!this.deferredToolNames.has(name)) {
        this.activeDeferredToolNames.delete(name);
      }
    }
    if (this.deferredToolNames.size > 0) {
      this.toolCatalog.set(
        TOOL_SEARCH_NAME,
        withExplicitRequired(this.buildToolSearchTool()),
      );
    }
    if (this.model) this.refreshToolDeclarationPolicy();
  }

  private refreshToolDeclarationPolicy(): void {
    const previous = this.declarationPolicy;
    const policy = toolDeclarationPolicy(this.model, this.rootVisibleTools(), new Set([...this.deferredToolNames].filter((name) => this.rootOrdinaryToolNames().has(name))), this.composeSystemPrompt(), this.provider.id);
    if (previous && previous.key !== policy.key && this.trackToolActivation) {
      this.activeDeferredToolNames.clear();
      this.activationHydrated = true;
    }
    this.declarationPolicy = policy;
    this.trackToolActivation ||= Boolean(policy.tools || policy.fallback);
    if (policy.fallback && (previous?.key !== policy.key || previous.fallback !== policy.fallback)) {
      process.stderr.write(`[agent-runtime] fixed tool declarations unavailable (${policy.fallback}); using on-demand declarations; ToolSearch cache stability is not guaranteed.\n`);
    }
  }

  /** Tools the root may actually use: definition-selected ordinary tools,
   * position tools, and delegation lifecycle tools when derived-visible. */
  private rootVisibleTools(): AgentTool[] {
    const ordinary = this.rootOrdinaryToolNames();
    const delegationVisible = this.rootDelegationToolsVisible();
    return [...this.toolCatalog.values()].filter((tool) => {
      const name = tool.name;
      if (AGENT_DELEGATION_TOOLS.includes(name)) return delegationVisible;
      if (name === TOOL_SEARCH_NAME) return true;
      if (name === ASK_TOOL_NAME || name === "TodoWrite") {
        return true;
      }
      return ordinary.has(name);
    });
  }

  private declaredTools(): AgentTool[] {
    return this.declarationPolicy?.tools ?? this.activeTools();
  }

  private isCoreTool(name: string): boolean {
    return (
      // The whole delegation lifecycle stays in the core set rather than the
      // on-demand catalog: a capability the model has to go looking for is one
      // it will not use, and delegation is worth the extra schemas per request.
      name === SUBAGENT_TOOL_NAME ||
      name === SUBAGENT_WAIT_TOOL_NAME ||
      name === SUBAGENT_LIST_TOOL_NAME ||
      name === SUBAGENT_STOP_TOOL_NAME ||
      name === SUBAGENT_STEER_TOOL_NAME ||
      AGENT_CORE_TOOL_NAMES.has(name)
    );
  }

  /** Ordinary tool names the root agent definition selects from the environment catalog. */
  private rootOrdinaryToolNames(): Set<string> {
    return new Set(resolveAgentToolNames(this.agentDefinition, [...this.toolCatalog.keys()]));
  }

  /** Strict organization descendants of an agent id in the frozen catalog. */
  private reachableDescendantsOf(agentId: string): string[] {
    return reachableDescendantIds(this.agentCatalog, agentId, this.enabledIds);
  }

  /**
   * Persisted direct subordinates of one execution parent chain, attributed
   * by actual `parentChainId` — never by the organization. Recovered
   * delegations and hydrated chains both count: either proves this parent
   * once owned the child, so lifecycle visibility survives a restart even
   * when the organization no longer offers the branch as spawn candidates.
   * Visibility only — Task creation admission still checks the organization
   * per spawn, and a persisted child of another branch never matches.
   */
  private hasPersistedDirectChildren(parentChainId: string): boolean {
    return (
      this.recoveredDelegations.list().some((entry) => entry.parentChainId === parentChainId) ||
      this.delegationChains.list().some((chain) => chain.parentChainId === parentChainId)
    );
  }

  /** Whether recovered/hydrated history proves root-owned subordinates. */
  private hasPersistedRootDelegations(): boolean {
    return (
      this.recoveredDelegations.list().some((entry) => !entry.parentChainId) ||
      this.delegationChains.list().some((chain) => !chain.parentChainId)
    );
  }

  /**
   * Whether the root currently sees the Task lifecycle tools: it has
   * organization descendants it may spawn, or existing subordinates (live,
   * or persisted across a restart) whose lifecycle tools must not vanish
   * because the new-run candidate set changed. Derived at catalog build;
   * execution admission re-checks organization per spawn.
   */
  private rootDelegationToolsVisible(): boolean {
    return (
      this.reachableDescendantsOf(this.agentId).length > 0 ||
      [...this.delegations.values()].some((record) => !record.parentChainId) ||
      this.hasPersistedRootDelegations()
    );
  }

  /** Factual delegation block for the root system prompt (no harness doctrine). */
  private rootDelegationFacts(): string | undefined {
    const descendants = this.reachableDescendantsOf(this.agentId);
    const owned =
      [...this.delegations.values()].some((record) => !record.parentChainId) ||
      this.hasPersistedRootDelegations();
    if (descendants.length === 0 && !owned) return undefined;
    const lines = [
      "## Delegation",
      "You may delegate work with the Task tool. Delegation is available to any agent that has subordinates in the organization; spawning starts the named agent in the background, and TaskWait converges on its report.",
    ];
    if (descendants.length > 0) {
      const names = descendants
        .map((id) => {
          const definition = this.definitionsById.get(id);
          return definition ? `${id} (${definition.name})` : id;
        })
        .join(", ");
      lines.push(`Agents you may spawn in this session (address by id): ${names}.`);
    }
    if (owned) {
      lines.push("You already have subordinates in this session; their reports arrive through TaskWait/TaskList.");
    }
    return lines.join("\n");
  }

  private activeTools(): AgentTool[] {
    const ordinary = this.rootOrdinaryToolNames();
    const delegationVisible = this.rootDelegationToolsVisible();
    return [...this.toolCatalog.entries()]
      .filter(([name]) => {
        if (AGENT_DELEGATION_TOOLS.includes(name)) return delegationVisible;
        if (name === TOOL_SEARCH_NAME) return true;
        // Harness-position tools (ask, checklist) are
        // granted by position, not by the definition's ordinary selection.
        if (name === ASK_TOOL_NAME || name === "TodoWrite") {
          return this.isCoreTool(name);
        }
        return ordinary.has(name) && (this.isCoreTool(name) || this.activeDeferredToolNames.has(name));
      })
      .map(([, tool]) => tool);
  }

  private optionalToolsPrompt(): string {
    const ordinary = this.rootOrdinaryToolNames();
    const entries: ToolCatalogEntry[] = [...this.deferredToolNames]
      .filter((name) => ordinary.has(name))
      .map((name) => this.toolCatalog.get(name))
      .filter((tool): tool is AgentTool => tool !== undefined)
      .map((tool) => ({
        name: tool.name,
        description: this.toolCatalogDescription(tool),
      }));
    if (entries.length === 0) return "";

    const visibleEntries = entries.slice(0, MAX_ON_DEMAND_TOOL_PROMPT_ENTRIES);
    const lines = visibleEntries.map(
      (entry) => `- ${entry.name}: ${this.compactToolDescription(entry.description)}`,
    );
    if (entries.length > visibleEntries.length) {
      lines.push(
        `- ... ${entries.length - visibleEntries.length} more; search by exact name or capability`,
      );
    }
    return [
      "# On-demand tools",
      `The following capabilities are available on demand. Call ${TOOL_SEARCH_NAME} with an exact tool name or a short capability description before using an on-demand tool that has not been activated. A visible schema is not activation; the tool_activation section, when present, records active names.`,
      ...lines,
    ].join("\n");
  }

  private compactToolDescription(description: string): string {
    const compact = description.replace(/\s+/g, " ").trim();
    return compact.length <= 120 ? compact : `${compact.slice(0, 117)}...`;
  }

  private toolCatalogDescription(tool: AgentTool): string {
    switch (tool.name) {
      case "BrowserPreview":
        return "Preview an HTML file in the built-in browser panel.";
      case "PluginCheck":
        return "Validate a PI-Desktop plugin directory.";
      case "PluginScaffold":
        return "Create a PI-Desktop plugin from a template.";
      case "PluginPack":
        return "Validate and package a PI-Desktop plugin.";
      default:
        return this.compactToolDescription(tool.description);
    }
  }

  private buildToolSearchTool(): AgentTool {
    return {
      name: TOOL_SEARCH_NAME,
      label: "Tool Search",
      description:
        "Find and activate an on-demand tool by exact name or capability. Use this before calling an inactive tool listed under On-demand tools, even when its schema is already visible. Activation does not bypass approval.",
      parameters: Type.Object({
        query: Type.String({
          description:
            "Exact tool name or a short capability description, for example `BrowserPreview` or `validate plugin`.",
        }),
      }),
      execute: async (toolCallId, params) => {
        const query =
          isRecord(params) && typeof params.query === "string"
            ? params.query.trim()
            : "";
        const matches = this.findDeferredTools(query);
        const activated = this.activateDeferredTools(matches);
        const available = [...this.deferredToolNames].filter((name) => this.rootOrdinaryToolNames().has(name));
        const availablePreview = available.slice(0, MAX_TOOL_SEARCH_RESULT_NAMES);
        const remaining = available.length - availablePreview.length;
        const text =
          activated.length > 0
            ? `Activated on-demand tools: ${activated.join(", ")}. They are available on the next model turn.`
            : matches.length > 0
              ? `These tools are already active: ${matches.join(", ")}.`
              : `No matching on-demand tool. Available names: ${availablePreview.join(", ")}${remaining > 0 ? `, and ${remaining} more` : ""}.`;
        return {
          content: [{ type: "text", text }],
          details: {
            query,
            matches,
            activated,
            ...(activated.length > 0 ? { addedToolNames: activated } : {}),
          },
        };
      },
    };
  }

  /** Provider a delegate runs on: the definition's pin resolved by Electron
   * main, or the session's own provider when it pins nothing. */
  private subagentProvider(
    definition: AgentDefinition,
  ): RuntimeProviderConfig | undefined {
    if (!definition.model) return this.provider;
    return this.subagentProviders[agentModelKey(definition.model)];
  }

  /**
   * An explicit override that names the session's own provider/model is
   * semantically the same as omitting `Task.model`. Models sometimes echo the
   * current model id even when the delegation catalog is empty; accepting this
   * exact inheritance case avoids turning that harmless echo into a false
   * "model is not available" tool error while keeping other overrides gated.
   */
  private isSessionModelOverride(key: string): boolean {
    const slash = key.indexOf("/");
    if (slash < 1) return false;
    const requestedProvider = key
      .slice(0, slash)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    const requestedModel = key.slice(slash + 1).trim().toLowerCase();
    if (!requestedProvider || requestedModel !== this.provider.modelId.toLowerCase()) {
      return false;
    }
    return [this.provider.id, this.provider.vendorKey, this.provider.name]
      .filter((value): value is string => Boolean(value))
      .some(
        (value) =>
          value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "") ===
          requestedProvider,
      );
  }

  /**
   * Repeating the target definition's own pin is omit, not an override. The
   * Task catalog prints that key, and models copy it back into `model`.
   */
  private isDefinitionPinOverride(
    definition: AgentDefinition,
    key: string,
  ): boolean {
    if (!definition.model) return false;
    if (key === agentModelKey(definition.model)) return true;
    const slash = key.indexOf("/");
    if (slash < 1) return false;
    const requestedProvider = key
      .slice(0, slash)
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    const requestedModel = key.slice(slash + 1).trim().toLowerCase();
    const pinProvider = definition.model.providerId
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "");
    return (
      Boolean(requestedProvider) &&
      requestedProvider === pinProvider &&
      requestedModel === definition.model.modelId.toLowerCase()
    );
  }

  /**
   * On-demand model resolution for Task-time model overrides. Asks Electron
   * main to authorize and resolve a `providerId/modelId` key outside the
   * opted-in launch catalog. Grants live in a separate cache so they cannot
   * rewrite definition pins or change launch-time reuse matching. Each new
   * parent turn replaces the cache so revoked grants must be authorized again.
   */
  private async resolveSubagentModel(
    key: string,
  ): Promise<RuntimeProviderConfig | undefined> {
    const grants = this.subagentOverrideProviders;
    const cached = grants[key];
    if (cached) return cached;
    try {
      const result = await (this.host as any).call(
        "provider.resolveSubagentModel",
        { key },
      );
      // A late response cannot authorize work in a newer turn or after disposal.
      if (this.disposed || grants !== this.subagentOverrideProviders) return undefined;
      if (result && typeof result === "object" && "modelId" in result) {
        const provider = result as RuntimeProviderConfig;
        const pinned = this.subagentProviders[key];
        if (pinned && pinned.id !== provider.id) {
          // Another account's opt-in must use its exact provider-id key.
          return undefined;
        }
        // Vendor-account (OAuth) providers need a resolveAuth callback so
        // pi-ai can obtain short-lived credentials per request. The JSON-RPC
        // result does not carry the callback, so we attach one that calls
        // back to Electron main — the same pattern sidecar.ts uses at launch.
        if (provider.authKind === OAUTH_AUTH_KIND) {
          provider.resolveAuth = () =>
            (this.host as any).call("provider.resolveAuth", {
              sessionId: this.sessionId,
              providerId: provider.id,
            });
        }
        grants[key] = provider;
        return provider;
      }
    } catch {
      // Host does not support on-demand resolution or the key is invalid.
    }
    return undefined;
  }

  /**
   * Keys explicitly enabled for Task.model at launch or authorized by main
   * on demand. A binding resolved only for a definition pin is not an opt-in.
   */
  private availableSubagentModelKeys(): string[] {
    const keys = new Set<string>();
    for (const key of this.subagentModelKeys) {
      if (this.subagentProviders[key] || this.subagentOverrideProviders[key]) {
        keys.add(key);
      }
    }
    for (const key of Object.keys(this.subagentOverrideProviders)) keys.add(key);
    return [...keys];
  }

  /**
   * Build a markdown summary of models available for delegation, so the parent
   * agent can make informed model choices for Task.model overrides.
   */
  private subagentModelSummary(): string | undefined {
    const keys = this.availableSubagentModelKeys();
    if (keys.length === 0) {
      return [
        "No delegation model overrides are configured.",
        DELEGATION_DEFAULT_MODEL_GUIDANCE,
        DELEGATION_MODEL_OPT_IN_GUIDANCE,
      ].join(" ");
    }
    const lines: string[] = [
      "Available models for delegation (pass as `model` parameter on Task):\n",
    ];
    for (const key of keys) {
      const provider =
        this.subagentProviders[key] ?? this.subagentOverrideProviders[key];
      if (!provider) continue;
      const reasoning = provider.supportsReasoning ? "reasoning" : "standard";
      const levels = provider.supportedThinkingLevels?.length
        ? provider.supportedThinkingLevels.join("/")
        : "none";
      lines.push(
        `- \`${key}\` — ${provider.name}, ${reasoning}, thinking: ${levels}`,
      );
    }
    lines.push(
      "",
      "Pick cheaper/faster models for simple searches and read-only reviews. Reserve expensive reasoning models for complex multi-step analysis.",
    );
    return lines.join("\n");
  }

  /**
   * Session facts a delegate needs and cannot discover: the shell dialect, the
   * scratch directory, and the project's own instruction chain. The parent's
   * collaboration rules are deliberately left out — a delegate has no user to
   * talk to, and its report format is set by `composeSubagentSystemPrompt`.
   */
  private subagentGuidance(
    definition: AgentDefinition,
    instructions: ProjectInstructions | undefined = this.baseProjectInstructions,
  ): string[] {
    const tools = new Set(
      resolveAgentToolNames(definition, [...this.toolCatalog.keys()]),
    );
    const blocks: string[] = [];
    if (tools.has("Read") || tools.has("Grep") || tools.has("Glob")) {
      blocks.push(
        "Searching and reading: prefer Read, Grep, and Glob over shell text utilities. Read accepts only an existing regular text file, never a directory. If a file name is uncertain or a directory must be listed, use Glob when it is available; otherwise use a bounded available search or listing tool instead of guessing a file name or reading the directory. Scope every call — Grep takes a file-or-directory `path` plus `include`, `outputMode`, and `headLimit`; Glob takes a directory `path` and `limit`; Read takes `offset` and `limit` and always reports `totalLines`; use Grep to locate content in large files before reading a targeted range. Use `outputMode: \"filesWithMatches\"` or `\"count\"` when contents are not needed. Grep uses the system's `rg` when installed and an in-process searcher otherwise — call Grep rather than shelling out to `rg`. Your context is finite too: an unscoped search over the whole workspace costs the tokens you need to finish.",
      );
    }
    if (tools.has("Edit") || tools.has("Write")) {
      blocks.push(
        "Editing: use Edit for one small unique replacement and Write for a coherent whole-file rewrite. Treat a failed edit as stale content — Read the file once, regenerate the change, and if it fails again report the exact mismatch instead of looping. Never write a file the task did not ask you to change; another agent may be working in the same tree.",
      );
    }
    if (tools.has("Bash")) {
      blocks.push(commandShellGuidance(this.commandShell, this.scratchDir));
    }
    if (this.scratchDir && (tools.has("Bash") || tools.has("Write"))) {
      blocks.push(
        `Write temporary and intermediate files into the session scratch directory \`${formatScratchDirForShell(this.commandShell, this.scratchDir)}\` (in Bash: ${shellScratchVariable(this.commandShell)}) using absolute paths, never into the workspace.`,
      );
    }
    if (tools.has(SKILL_TOOL_NAME)) {
      const skillsPrompt = pluginSkillsPrompt(this.pluginSkills);
      if (skillsPrompt) blocks.push(skillsPrompt);
    }
    // Every delegate starts from the project BASE chain — never the root's
    // (or a parent delegate's) current path-scoped chain.
    const projectPrompt = projectInstructionsPrompt(instructions);
    if (projectPrompt) blocks.push(projectPrompt);
    return blocks;
  }

  /**
   * A `Task` call that never reached a delegate. pi ignores an `isError` field
   * on a tool result — only a thrown error or `afterToolCall` marks one — so
   * the failure is registered the same way host tool failures are, and throwing
   * is avoided to keep the explanation in the result the model reads.
   */
  private subagentToolError(
    toolCallId: string,
    text: string,
  ): AgentToolResult<unknown> {
    this.failedHostToolCalls.add(toolCallId);
    return {
      content: [{ type: "text", text }],
      details: { error: text },
    };
  }

  private runningDelegationIds(): Set<string> {
    return new Set(executingDelegationIds(this.delegations.values()));
  }

  /** Whether this chain still owes its authoritative full history: a
   * shell in memory, or pending independent-boot hydration (rows omitted
   * without shells). The pending set is keyed by the stable chain id, so
   * live appends and chain-object replacement never clear it early. */
  private chainNeedsFullHistory(chain: DelegationChain): boolean {
    return chainNeedsFullHistory(
      this.transcriptHistory,
      chain,
      this.pendingIndependentDelegationHistory,
    );
  }

  /**
   * Single-flight front door for the fetch below: parallel resumes of one
   * chain share one host snapshot and one merge. A joiner may hold an older
   * chain object than the fetch used, so callers must re-validate the fresh
   * chain after this resolves (the Task resume path does, before seeding);
   * the entry is dropped as the fetch settles, so a later retry re-reads.
   */
  private ensureFullDelegationHistory(chain: DelegationChain): Promise<void> {
    if (!this.chainNeedsFullHistory(chain)) {
      return Promise.resolve();
    }
    const key = chain.delegateSessionId;
    const existing = this.delegationHistoryFetches.get(key);
    if (existing) return existing;
    const promise = this.fetchAndMergeDelegationHistory(chain);
    this.delegationHistoryFetches.set(key, promise);
    const release = () => {
      if (this.delegationHistoryFetches.get(key) === promise) {
        this.delegationHistoryFetches.delete(key);
      }
    };
    void promise.then(release, release);
    return promise;
  }

  /**
   * Upgrade a chain's in-memory rows from a projected cold seed to their
   * full recorded bodies before a resume replays them. A chain whose rows
   * are already full (live-built, or an older host that ignored the
   * projection flag) never reaches the host; a chain pending independent-
   * boot hydration always does, shells or not. Any fetch failure throws: the
   * caller refuses the resume rather than seeding a run from stripped tool
   * bodies, and the chain stays registered for a later retry.
   */
  private async fetchAndMergeDelegationHistory(chain: DelegationChain): Promise<void> {
    if (!this.chainNeedsFullHistory(chain)) return;
    const fetched = await fetchFullDelegationRows(
      {
        call: (method, params) => this.host.call(method, params),
      },
      this.sessionId,
      chain,
    );
    const hydrated = fetched.rows.some((row) => row.attachments?.length)
      ? await hydrateAttachmentHistory(fetched.rows, {
          scratchDir: this.scratchDir,
          projectPath: this.remoteWorkspace ? undefined : this.projectPath,
          attachmentsDir: this.attachmentsDir,
        })
      : fetched.rows;
    // An independent-boot chain proves completeness against the host's
    // boot summaries before anything merges: a validly scoped but empty
    // or partial answer must not clear pending or seed the resume.
    // Legacy shell chains carry no floors and skip this check entirely.
    const expected = this.expectedIndependentDelegationHistory.get(
      chain.delegateSessionId,
    );
    if (expected) {
      validateFetchedDelegationCompleteness(hydrated, expected, chain.agentName);
    }
    mergeFetchedDelegationRows(this.transcriptHistory, hydrated, chain);
    if (chainRowsNeedFullHistory(this.transcriptHistory, chain)) {
      throw new Error(
        "the host returned no full rows to replace the reduced delegation history",
      );
    }
    // The authoritative scoped chain is merged: this chain no longer owes
    // a fetch. Clearing happens only here — after a validated fetch and a
    // shell-free merge — so a failed or partial fetch keeps the chain
    // pending and the next resume retries instead of seeding degraded.
    this.pendingIndependentDelegationHistory.delete(chain.delegateSessionId);
    // The merge restores the exact statistics and report evidence the
    // compact seed could only carry in preserved form: recompute the read
    // totals from the full rows and refresh this chain's recovered entries
    // (live-run entries are never downgraded by the upsert).
    const stored = this.delegationChains.getChain(chain.delegateSessionId);
    if (stored) {
      const reads = extractReadFiles(selectChainRows(this.transcriptHistory, stored));
      this.delegationChains.replaceReadStats(
        stored.delegateSessionId,
        reads.files,
        reads.lineCount,
      );
    }
    const calls = new Set(chain.toolCallIds);
    for (const entry of buildRecoveredDelegations(this.transcriptHistory)) {
      if (calls.has(entry.toolCallId)) {
        this.recoveredDelegations.upsertRecovered(entry);
      }
    }
  }

  /** Model bindings a resumed run may keep (ADR 0279 §4). */
  private resumeModelContext(): ResumeModelContext {
    return {
      definitionKeys: (definition) => {
        const keys = new Set<string>();
        if (definition.model) keys.add(agentModelKey(definition.model));
        for (const pin of definition.fallbackModels ?? []) {
          keys.add(agentModelKey(pin));
        }
        return keys;
      },
      availableOverrideKeys: () => this.availableSubagentModelKeys(),
      bindingFor: (key) =>
        this.subagentProviders[key] ?? this.subagentOverrideProviders[key],
      definitionProvider: (definition) => this.subagentProvider(definition),
      sessionProvider: this.provider,
      resolveModel: (key) => this.resolveSubagentModel(key),
    };
  }

  /** The delegation-model key a resolved binding is registered under, if any. */
  private delegationModelKeyFor(
    provider: RuntimeProviderConfig,
  ): string | undefined {
    for (const [key, candidate] of Object.entries(this.subagentProviders)) {
      if (candidate === provider) return key;
    }
    for (const [key, candidate] of Object.entries(
      this.subagentOverrideProviders,
    )) {
      if (candidate === provider) return key;
    }
    return undefined;
  }

  /**
   * `Task`: delegate one bounded piece of work to a subagent (ADR 0062).
   *
   * The catalog of definitions rides in this tool's description rather than in
   * the system prompt, because the two change together: a project adding an
   * agent file changes the tool, and nothing else about the prompt.
   */
  private buildSubagentTool(): AgentTool {
    const descendantIds = this.reachableDescendantsOf(this.agentId);
    const descendantDefs = descendantIds
      .map((id) => this.definitionsById.get(id))
      .filter((definition): definition is AgentDefinition => definition !== undefined);
    const names = descendantDefs.map((definition) => definition.id);
    // Agents are addressed by stable id only; the display name is shown for
    // humans but never accepted as a Task `agent` value.
    const catalog = descendantDefs
      .map((definition) => {
        const defaultModel = definition.model
          ? `${agentModelKey(definition.model)}; omit model or repeat this key to keep this default.`
          : "inherits the session.";
        return `- ${definition.id} (${definition.name}; tools: ${agentToolsLabel(definition)}): ${definition.description} Default model: ${defaultModel}`;
      })
      .join("\n");
    return {
      name: SUBAGENT_TOOL_NAME,
      label: "Task",
      description: [
        "Start one subagent in the background and return immediately; it runs while you keep working, and TaskWait converges on its report when you need it. The named agent runs in its own context with its own final tool set (listed below); this call starts that run — it does not copy your context or your tools into it.",
        "A subagent cannot ask the user a question or propose a plan on your behalf; work that needs the user stays with you.",
        ...(this.availableSubagentModelKeys().length
          ? [
              "Only pass `model` when deliberately overriding the definition default with a listed delegation model; otherwise omit it. Repeating the definition's own Default model key, or the exact parent provider/model, is the same as omitting `model`.",
            ]
          : [
              `No delegation model overrides are configured. ${DELEGATION_DEFAULT_MODEL_GUIDANCE} ${DELEGATION_MODEL_OPT_IN_GUIDANCE}`,
            ]),
        "Give the delegate a self-contained `task` with the goal, relevant facts, any necessary paths, and the expected report. It can consult the parent discussion via ReadParentConversation. Use TaskSteer to message a running delegate and Task with `resume` to continue a settled one.",
        "To run delegates concurrently, emit several Task calls in one assistant message. Task and ordinary tools in the same message start together; use later model turns when one call depends on another's result. You may keep working or talk to the user while delegates run; the runtime delivers their reports when they finish. Call TaskStop only to cancel.",
        "To continue a previous subagent, pass its `resume` id (the `delegationId` returned by Task). Saying \"reuse\" in prose is not enough. Do not pass `model` when resuming; start a new delegation to change models.",
        `Available agents:\n${catalog}`,
      ].join("\n\n"),
      parameters: Type.Object({
        agent: Type.String({
          description: `Agent id to run: ${names.join(", ")}. Address agents by id, never by display name.`,
        }),
        task: Type.String({
          description:
            "The complete brief: goal, context the delegate cannot infer, and the exact report you want back.",
        }),
        description: Type.Optional(
          Type.String({
            description:
              "Short label for this delegation (3-6 words), shown to the user.",
          }),
        ),
        model: Type.Optional(
          Type.String({
            description:
              "Override the delegate's model for this run, e.g. 'anthropic/claude-sonnet-4-20250514'. Omit to use the subagent's default. Repeating the definition's own Default model key is the same as omitting this parameter. Only choose a different override from the available delegation model catalog. Forbidden when `resume` is set.",
          }),
        ),
        resume: Type.Optional(
          Type.String({
            description:
              "delegationId of a settled subagent in this conversation to continue. Omit to start a new session.",
          }),
        ),
      }),
      execute: async (toolCallId, params) => {
        // The parent-conversation window freezes here, at Task receipt: rows
        // appended while authorization or seeding awaits belong to a later
        // run (a resume captures a fresh bound; TaskSteer never does).
        const parentConversationBound = this.visibleParentHistory.bound();
        // Bounded nested delegation (ADR 0353): who is spawning? A scoped
        // delegate tool records its owner in `mutationOwners` for the call;
        // a user-direct continue carries its synthetic id instead. Neither
        // is the root turn, and the immediate `Task` call id stays this
        // call's own id either way.
        const spawnCaller = resolveSpawnCaller({
          toolCallId,
          pendingUserSpawn: this.pendingUserSpawns.get(toolCallId),
          mutationOwners: this.mutationOwners,
          delegations: this.delegations,
        });
        const userSpawn = spawnCaller.userSpawn;
        const callerOwnerId = spawnCaller.callerOwnerId;
        const callerRecord = spawnCaller.callerRecord;
        // A nested spawn freezes the caller's visible window at this same
        // receipt point, exactly like the root bound above; reads during
        // authorization/seeding awaits must not widen it.
        const callerVisibleBound = callerRecord?.visibleHistory?.bound();
        const requested = isRecord(params) ? String(params.agent ?? "") : "";
        const requestedId = requested.trim();
        const definition = this.definitionsById.get(requestedId);
        if (!definition) {
          const displayMatch = [...this.definitionsById.values()].find(
            (candidate) => candidate.name === requestedId,
          );
          return this.subagentToolError(
            toolCallId,
            displayMatch
              ? `Unknown agent id "${requested}". "${requestedId}" is a display name, not an agent id; address agents by id. Available: ${names.join(", ")}.`
              : `Unknown agent "${requested}". Available: ${names.join(", ")}.`,
          );
        }
        if (spawnCaller.staleCallerError) {
          return this.subagentToolError(toolCallId, spawnCaller.staleCallerError);
        }
        const callerAgentId = callerRecord?.agentId ?? this.agentId;
        const isResumeSpawn = isRecord(params) && typeof params.resume === "string" && params.resume.trim() !== "";
        // Enabled admission applies to every dispatch, resume and
        // user-direct continue included: a disabled definition must never
        // start new execution, whatever ownership the chain already has.
        if ((userSpawn || isResumeSpawn) && !this.enabledIds.has(definition.id)) {
          return this.subagentToolError(
            toolCallId,
            `Agent "${definition.name}" (${definition.id}) is disabled, so it cannot be resumed or continued. Re-enable it before continuing this work; no execution was started.`,
          );
        }
        // Organization admission (model path, new spawns): the target must
        // be a strict, availability-reachable descendant of the caller's
        // agent. Resume and user-direct continue ride execution ownership,
        // not the organization, so an org edit can never strand them.
        if (!userSpawn && !isResumeSpawn) {
          if (!mayDelegateTo(this.agentCatalog, callerAgentId, definition.id, this.enabledIds)) {
            const reachable = this.reachableDescendantsOf(callerAgentId).join(", ");
            return this.subagentToolError(
              toolCallId,
              `Agent "${definition.name}" (${definition.id}) is not a subordinate of "${callerAgentId}" in the organization. Available: ${reachable || "none"}.`,
            );
          }
          const cycleError = executionCycleErrorText({
            callerAgentId,
            targetAgentId: definition.id,
            ancestorAgentIds: callerRecord?.ancestorAgentIds ?? [],
          });
          if (cycleError) return this.subagentToolError(toolCallId, cycleError);
        }
        const task =
          isRecord(params) && typeof params.task === "string"
            ? params.task.trim()
            : "";
        const claimedImages = this.pendingUserSpawns.get(toolCallId)?.images;
        const resume =
          isRecord(params) && typeof params.resume === "string"
            ? params.resume.trim()
            : "";
        // Model override: Task.model > definition.model pin > session model.
        const modelOverride =
          isRecord(params) && typeof params.model === "string"
            ? params.model.trim()
            : "";
        // Resume keeps the chain's model; a new delegation is the way to switch.
        if (resume && modelOverride) {
          return this.subagentToolError(
            toolCallId,
            `Resuming a subagent cannot change its model. Omit \`model\` to continue ${resume}, or start a new delegation to pick a different model.`,
          );
        }
        if (!task && !(userSpawn && claimedImages?.length)) {
          return this.subagentToolError(
            toolCallId,
            `Delegating to ${definition.name} needs a non-empty \`task\` brief.`,
          );
        }
        let provider: RuntimeProviderConfig | undefined;
        if (modelOverride) {
          if (this.isDefinitionPinOverride(definition, modelOverride)) {
            provider = this.subagentProvider(definition);
            if (!provider) {
              return this.subagentToolError(
                toolCallId,
                `The ${definition.name} subagent pins ${definition.model?.providerId}/${definition.model?.modelId}, which is not configured in PI-Desktop. Do this work yourself or delegate to another subagent.`,
              );
            }
          } else if (this.isSessionModelOverride(modelOverride)) {
            provider = this.provider;
          } else {
            provider = this.subagentModelKeys.has(modelOverride)
              ? this.subagentProviders[modelOverride]
              : this.subagentOverrideProviders[modelOverride];
            if (!provider) {
              try {
                provider = await this.resolveSubagentModel(modelOverride);
              } catch {
                // Resolution failed; fall through to the error below.
              }
            }
          }
          if (!provider) {
            const available = this.availableSubagentModelKeys();
            const hint = available.length
              ? ` Available: ${available.join(", ")}.`
              : ` No delegation model overrides are configured. ${DELEGATION_DEFAULT_MODEL_GUIDANCE} ${DELEGATION_MODEL_OPT_IN_GUIDANCE}`;
            return this.subagentToolError(
              toolCallId,
              `Model "${modelOverride}" is not available for delegation.${hint}`,
            );
          }
        } else {
          provider = this.subagentProvider(definition);
          if (!provider) {
            return this.subagentToolError(
              toolCallId,
              `The ${definition.name} subagent pins ${definition.model?.providerId}/${definition.model?.modelId}, which is not configured in PI-Desktop. Do this work yourself or delegate to another subagent.`,
            );
          }
        }
        const declaredToolNames = resolveAgentToolNames(
          definition,
          [...this.toolCatalog.keys()],
        );
        const ordinaryTools = declaredToolNames
          .map((name) => this.toolCatalog.get(name))
          .filter((tool): tool is AgentTool => tool !== undefined);
        // Empty ordinary tools is legal: a pure coordinator/reasoner run
        // still works (lifecycle tools attach below when derived).
        const startedAt = Date.now();
        // The delegate runs in the background (ADR 0089): `Task` returns
        // immediately with a delegation id, and TaskWait converges later.
        const resumeLookup = resume
          ? resolveResumeChain(
              this.delegationChains,
              this.runningDelegationIds(),
              resume,
              definition.id,
            )
          : undefined;
        if (resume && resumeLookup && !resumeLookup.ok) {
          return this.subagentToolError(toolCallId, resumeLookup.message);
        }
        let resumedChain = resumeLookup?.ok ? resumeLookup.chain : undefined;
        // Direct-parent resume scope (ADR 0353), on the model path only: the
        // root resumes root-owned chains; a delegating subagent resumes its
        // own direct children. User-direct continue (any chain) is exempt
        // and validated by its own route.
        if (resumedChain && resumeLookup?.ok) {
          const resumeScopeError = resumeScopeErrorText({
            resumedParentChainId: resumedChain.parentChainId,
            callerRecord,
            callerOwnerId,
            userSpawn,
            resumeId: resume,
          });
          if (resumeScopeError) return this.subagentToolError(toolCallId, resumeScopeError);
        }
        // A resume keeps the chain's own binding (ADR 0279 §4): changing the
        // parent's session model must not strand a chain, and a delegate must
        // never swap models by accident. When the recorded binding is gone the
        // run continues on the definition's current one and says so in its
        // lifecycle details, because refusing would strand the chain forever.
        const resumeEpoch = this.turnEpoch;
        // Single staleness predicate for every admission yield: a nested
        // spawn is guarded by its caller record's liveness (it may outlive
        // the root turn), a root spawn by the current turn's epoch.
        const isSpawnStale = () =>
          this.disposed ||
          (callerRecord
            ? !this.delegations.has(callerRecord.delegationId) ||
              callerRecord.status !== "running"
            : !userSpawn &&
              (this.runCancelled || this.turnHadError || resumeEpoch !== this.turnEpoch));
        const resumedProvider = resumedChain
          ? await resumedChainProvider(
              resumedChain,
              definition,
              this.resumeModelContext(),
            )
          : undefined;
        // A spawn belongs to the parent turn that issued it: if that turn was
        // cancelled, errored, or replaced while authorization yielded, the
        // spawn is refused rather than started under a turn that is gone.
        if (isSpawnStale()) {
          return this.subagentToolError(toolCallId, "The parent turn ended before delegation could resume.");
        }
        // Authorization may yield while a parallel Task starts this chain.
        if (resume) {
          const current = resolveResumeChain(
            this.delegationChains,
            this.runningDelegationIds(),
            resume,
            definition.id,
          );
          if (!current.ok) return this.subagentToolError(toolCallId, current.message);
        }
        if (
          tryAdmitWorkingSpawn({
            records: this.delegations.values(),
            reservations: this.spawnAdmission.reservations,
            childPerformsWork: true,
          }) === "cap"
        ) {
          return this.subagentToolError(toolCallId, workingCapErrorText());
        }
        if (resumedProvider) provider = resumedProvider;
        const modelChangedFrom =
          resumedChain?.latestModelId && !resumedProvider
            ? resumedChain.latestModelId
            : undefined;
        if (resumedChain) {
          // A cold-projected seed withholds the tool bodies a resume must
          // replay: fetch this chain's full rows first (only here, never at
          // launch). Failure refuses the resume with the chain intact —
          // seeding from stripped bodies would silently degrade the run.
          //
          // The fetch awaits, and parallel resumes of the same chain share
          // it (single-flight), so the chain resolved above may no longer
          // be the chain in the registry when it settles: a parallel resume
          // may have registered a running segment or extended this chain.
          // Re-resolve immediately after the await and seed only from the
          // fresh chain; if the fresh chain still carries projected rows
          // (it grew during the fetch), fetch again for it. Bounded so a
          // perpetually changing chain refuses instead of livelocking —
          // live appends are full rows, so growth stops in practice.
          // The atomic spawn reservation below remains the final fence:
          // at most one parallel resume holds the chain at spawn time.
          try {
            for (let attempt = 0; ; attempt += 1) {
              await this.ensureFullDelegationHistory(resumedChain);
              if (isSpawnStale()) {
                return this.subagentToolError(toolCallId, "The parent turn ended before delegation could resume.");
              }
              if (!resume) break;
              const fresh = resolveResumeChain(
                this.delegationChains,
                this.runningDelegationIds(),
                resume,
                definition.id,
              );
              if (!fresh.ok) {
                return this.subagentToolError(toolCallId, fresh.message);
              }
              if (fresh.chain.delegateSessionId !== resumedChain.delegateSessionId) {
                return this.subagentToolError(
                  toolCallId,
                  `Delegation "${resume}" cannot be resumed yet: its recorded chain changed while its history was loading. No run was started; retry the resume.`,
                );
              }
              resumedChain = fresh.chain;
              if (!this.chainNeedsFullHistory(resumedChain)) break;
              if (attempt >= 2) {
                throw new Error(
                  "the delegation history kept changing while it was loading",
                );
              }
            }
          } catch (error) {
            if (isSpawnStale()) {
              return this.subagentToolError(toolCallId, "The parent turn ended before delegation could resume.");
            }
            return this.subagentToolError(
              toolCallId,
              `Delegation "${resume}" cannot be resumed yet: its full recorded history could not be loaded (${error instanceof Error ? error.message : String(error)}). No run was started; retry the resume once the history can be loaded.`,
            );
          }
        }
        const resumedContext = resumedChain
          ? await seedResumedDelegateContext(this.transcriptHistory, resumedChain, provider, {
              scratchDir: this.scratchDir,
              projectPath: this.remoteWorkspace ? undefined : this.projectPath,
              attachmentsDir: this.attachmentsDir,
            })
          : undefined;
        const initialMessages = resumedContext?.replay;
        if (resume && !initialMessages) {
          // The chain resolved but its original brief is gone from the
          // transcript (a truncated or malformed branch), so nothing can seed
          // the continued run. Drop it so the prompt stops advertising an id
          // that can never be continued, and report the drop without listing
          // that same id as reusable.
          if (resumedChain) {
            this.delegationChains.drop(resumedChain.delegateSessionId);
            this.refreshResumablePrompt();
          }
          return this.subagentToolError(
            toolCallId,
            noHistoryResumeErrorMessage(
              this.delegationChains,
              this.runningDelegationIds(),
              resume,
            ),
          );
        }
        // Seeding a resumed chain reads persisted rows and can yield. A
        // parallel `Task(resume)` on the same chain may have registered its
        // run while this one was reading, so the chain is re-resolved once
        // more before the spawn that would make it a second live run.
        if (resume) {
          const current = resolveResumeChain(
            this.delegationChains,
            this.runningDelegationIds(),
            resume,
            definition.id,
          );
          if (!current.ok) return this.subagentToolError(toolCallId, current.message);
        }
        // Atomic admission (ADR 0353): reserve synchronously so parallel
        // spawns still awaiting worktree creation cannot race past the
        // session cap or fork one resumed chain twice. The reservation
        // is released at registration below, or on any downstream
        // refusal, so a refused spawn leaves no slot or chain held.
        const spawnChainKey = resumedChain?.delegateSessionId;
        if (
          tryAdmitWorkingSpawn({
            records: this.delegations.values(),
            reservations: this.spawnAdmission.reservations,
            childPerformsWork: true,
          }) === "cap"
        ) {
          return this.subagentToolError(toolCallId, workingCapErrorText());
        }
        const admission = tryReserveSpawn(
          this.spawnAdmission,
          this.runningDelegations().length,
          Number.MAX_SAFE_INTEGER,
          spawnChainKey,
        );
        if (admission === "chain") {
          return this.subagentToolError(
            toolCallId,
            `Delegation ${resumedChain?.latestDelegationId ?? resume} is still running. To steer it while it runs, call TaskSteer with its delegationId; TaskWait converges with it when it finishes. Resuming a running delegation is not queued.`,
          );
        }
        if (admission === "cap") {
          return this.subagentToolError(toolCallId, workingCapErrorText());
        }
        const delegationId = randomUUID();
        // A nested leaf's worktree branches from its owning worktree, keyed
        // by the owner chain (ADR 0353); host-core merges it back there.
        // The merge owner is this run's actual execution parent's worktree:
        // the caller record's own key, else (when the caller is a pure
        // coordinator with no worktree of its own) the nearest execution
        // ancestor that has one, else the resumed chain's parent chain.
        // A Task-only coordinator (ordinary tools []) therefore still
        // anchors a writable subordinate's isolated worktree — ordinary
        // tools [] never breaks the workspace chain.
        // Walk the execution ancestor chain through live records and the
        // persisted chain registry alike, so a restart or a pruned live
        // record cannot blind the walk into a session-root fallback. A
        // delegation ancestor with no verifiable worktree key resolves
        // `unverified` and is refused below when this run needs a worktree.
        const ancestorWorktreeResolution = resolveAncestorWorktreeOwner({
          ancestorChainId: callerRecord?.delegateSessionId ?? resumedChain?.parentChainId,
          lookupChain: (chainId) => {
            const live = [...this.delegations.values()].filter(
              (record) => record.delegateSessionId === chainId,
            );
            const liveWithKey = live.find((record) => record.worktreeKey);
            const liveRecord = liveWithKey ?? live[live.length - 1];
            const chain = this.delegationChains.getChain(chainId);
            if (!liveRecord && !chain) return undefined;
            const key = liveWithKey?.worktreeKey ?? chain?.worktreeKey;
            return {
              ...(key ? { worktreeKey: key } : {}),
              parentChainId: chain?.parentChainId ?? liveRecord?.parentChainId,
              ...(chain?.sessionWorktree ?? liveRecord?.sessionWorktree
                ? { sessionWorktree: true }
                : {}),
            };
          },
        });
        const ownerWorktreeKey =
          ancestorWorktreeResolution.kind === "owner"
            ? ancestorWorktreeResolution.worktreeKey
            : undefined;
        const authority = await resolveSpawnAuthorityAtAdmission({
          callerRecord, resumedChain, delegations: this.delegations.values(), agentName: definition.name,
          getChain: (id) => this.delegationChains.getChain(id), transcriptHistory: this.transcriptHistory,
          sessionPermissionScope: this.sessionPermissionScope,
          resolveCurrentSessionPermissionScope: this.resolveSessionPermissionScope,
        });
        if (!authority.ok) { releaseSpawnReservation(this.spawnAdmission, spawnChainKey); return this.subagentToolError(toolCallId, authority.error); }
        const { logicalParentRecord, effectivePermissionScope, parentVisibleEntries } = authority.authority as { logicalParentRecord?: DelegationRecord; effectivePermissionScope?: GlobalPermissionMode; parentVisibleEntries?: Array<{ role: "user" | "assistant"; content: string }> };
        // ADR 0329: in an isolated session a delegate that can write files gets
        // its own worktree, keyed by its chain so a resume reuses it.
        const worktreeKey = delegateNeedsWorktree(this.workspaceRoot, declaredToolNames)
          ? resumedChain?.delegateSessionId ?? delegationId
          : undefined;
        const sessionWorktree =
          ancestorWorktreeResolution.kind === "session" && !worktreeKey;
        if (worktreeKey && ancestorWorktreeResolution.kind === "unverified") {
          releaseSpawnReservation(this.spawnAdmission, spawnChainKey);
          return this.subagentToolError(
            toolCallId,
            `Could not prepare an isolated worktree for the ${definition.name} subagent: lineage_unverified — the delegating ancestor chain has no verifiable worktree owner, so the worktree cannot be anchored without guessing. No work was started.`,
          );
        }
        if (worktreeKey) {
          try {
            await this.host.call("worktree.delegate.create", {
              sessionId: this.sessionId,
              delegationId: worktreeKey,
              ...(ownerWorktreeKey ? { ownerDelegationId: ownerWorktreeKey } : {}),
            });
          } catch (error) {
            releaseSpawnReservation(this.spawnAdmission, spawnChainKey);
            return this.subagentToolError(
              toolCallId,
              `Could not prepare an isolated worktree for the ${definition.name} subagent: ${
                error instanceof Error ? error.message : String(error)
              }. No work was started.`,
            );
          }
        }
        const controller = new AbortController();
        // An absent capability claim is not a claim of non-reasoning: a level
        // the user selected, or one the delegate inherits from the session,
        // reaches this run instead of being replaced by `off`.
        const thinkingLevel: AgentThinkingLevel =
          definition.thinkingLevel === "omit"
            ? "omit"
            : resolveThinkingIntent(
                provider,
                definition.thinkingLevel ?? this.thinkingLevel,
              ).level;
        // Only TaskStop, user Stop, dispose, and a parent fatal error abort a
        // delegate (D328 / D352). The Task tool call returns immediately; tying
        // the background run to that call's signal would kill it when the parent
        // loop idled.
        const abortSignal = controller.signal;
        let resolveCompletion: () => void = () => {};
        const completion = new Promise<void>((resolve) => {
          resolveCompletion = resolve;
        });
        const objective =
          isRecord(params) && typeof params.description === "string"
            ? params.description.trim()
            : task;
        const providerKey = this.delegationModelKeyFor(provider);
        // Unified creation-window recheck on every path (worktree or not):
        // admission authority and worktree creation both yielded, so the
        // parent turn / caller may be gone before registration. Settle any
        // created worktree without merging and release the slot; nothing is
        // registered or started for a stale spawn.
        if (isSpawnStale()) {
          if (worktreeKey) void this.settleDelegateWorktree(worktreeKey, false, delegationId);
          releaseSpawnReservation(this.spawnAdmission, spawnChainKey);
          return this.subagentToolError(toolCallId, "The parent turn ended before delegation could start.");
        }
        const chain = this.delegationChains.start({
          delegateSessionId: resumedChain?.delegateSessionId ?? delegationId,
          delegationId,
          toolCallId,
          agentName: definition.name,
          agentId: definition.id,
          originalTask: resumedChain?.originalTask ?? task,
          objective,
          latestModelId: provider.modelId,
          ...(providerKey ? { latestModelKey: providerKey } : {}),
          resumedFrom: resumedChain,
          ...spawnParentFields(callerRecord, resumedChain, spawnCaller.userParentDelegationId),
          ...(worktreeKey ? { worktreeKey } : {}),
          ...(sessionWorktree ? { sessionWorktree: true } : {}),
        });
        // Derived lifecycle capability: organization descendants now, or
        // existing direct execution children when resuming a chain.
        const childDelegates =
          this.reachableDescendantsOf(definition.id).length > 0 ||
          (resumedChain?.delegateSessionId !== undefined &&
            ([...this.delegations.values()].some(
              (existing) => existing.parentChainId === resumedChain.delegateSessionId,
            ) ||
              this.hasPersistedDirectChildren(resumedChain.delegateSessionId)));
        // Rows this run writes are attributed to the live parent turn that
        // issued this `Task` call.
        const rowTurnId = this.turnId;
        const record: DelegationRecord = {
          delegationId,
          parentToolCallId: toolCallId,
          taskTurnId: rowTurnId,
          agentName: definition.name,
          modelId: provider.modelId,
          thinkingLevel,
          status: "running",
          startedAt,
          completion,
          resolveCompletion,
          abort: () => controller.abort(),
          stopRequested: false,
          turns: 0,
          toolCalls: 0,
          wake: createSubagentWakeState(0),
          lastActivityAt: startedAt,
          lastPhase: "waiting-model",
          startedEpoch: this.turnEpoch,
          reportDelivered: false,
          // The run reports to the turn whose `Task` call started it. A
          // nested or user-continued run has no live parent turn to wake:
          // its report belongs to its owning delegating parent (or the user).
          parentTurnId: callerRecord || userSpawn ? undefined : this.turnId,
          ...spawnParentFields(callerRecord, resumedChain, spawnCaller.userParentDelegationId),
          agentId: definition.id,
          ancestorAgentIds: callerRecord
            ? [this.agentId, ...(callerRecord.ancestorAgentIds ?? [])]
            : [],
          ...(childDelegates
            ? {
                visibleHistory: (() => {
                  const history = new VisibleParentHistory();
                  history.appendUserText(task || undefined);
                  return history;
                })(),
              }
            : {}),
          delegateSessionId: chain.delegateSessionId,
          ...(worktreeKey ? { worktreeKey } : {}),
          ...(sessionWorktree ? { sessionWorktree: true } : {}),
          ...(resumedChain ? { resumedFrom: resume } : {}),
          ...(modelChangedFrom ? { modelChangedFrom } : {}),
        };
        this.delegations.set(delegationId, record);
        // The record now counts as running, so the admission slot is freed.
        releaseSpawnReservation(this.spawnAdmission, spawnChainKey);
        // Name the new run in live-truth status at once (ADR 0353).
        if (!this.disposed) this.emit({ type: "status", status: this.getStatus() });
        record.handoffDirectiveRecords = initialHandoffDirectiveRecords(
          toolCallId,
          task,
          resumedContext?.directiveRecords,
        );
        let subagentRun: SubagentRun;
        // This child's singular instruction owner: starts from the project
        // BASE chain, replaced only by this child's own resolved paths, and
        // disposed at settlement. Declared beside the run so the apply binding
        // after construction can reach it. `apply` is bound below.
        const instructionOwner: DelegateInstructionOwner = {
          instructions: this.baseProjectInstructions,
          generation: 0,
          disposed: false,
          apply: undefined,
        };
        this.delegateInstructionOwners.set(delegationId, instructionOwner);
        let toolNamesForRun: string[] = [];
        try {
          // Direct parent only (ADR 0353): a nested leaf reads its owning
          // delegating subagent's visible text, frozen at this spawn — the
          // logical parent for a user resume, the caller otherwise.
          // Frozen at Task receipt like the root window: the receipt caller
          // reads its receipt bound; a logical parent that is not the
          // receipt caller (user resume) freezes at closure creation here.
          // Recovered rows are reversed once, here — never per query.
          const logicalParentBound = logicalParentRecord?.visibleHistory
            ? logicalParentRecord === callerRecord && callerVisibleBound !== undefined
              ? callerVisibleBound
              : logicalParentRecord.visibleHistory.bound()
            : undefined;
          const recoveredParentRows = parentVisibleEntries?.length
            ? [...parentVisibleEntries].reverse()
            : undefined;
          const parentConversationRows = () =>
            directParentConversationRows(
              logicalParentRecord,
              logicalParentBound,
              () =>
                recoveredParentRows ??
                (resumedChain?.parentChainId || callerRecord
                  ? []
                  : this.visibleParentHistory.rowsThrough(parentConversationBound)),
            );
          // Runtime-owned and child-only, registered at this single point
          // before scoping: attached to every delegate run regardless of
          // its definition's tool list. The reserved name never enters the
          // parent catalog, so no resolved tool can already carry it.
          const lifecycleTools = childDelegates
            ? AGENT_DELEGATION_TOOLS.map((name) => this.toolCatalog.get(name)).filter(
                (tool): tool is AgentTool => tool !== undefined,
              )
            : [];
          const toolsForRun = [
            ...ordinaryTools,
            ...lifecycleTools,
            withExplicitRequired(
              createReadParentConversationTool(parentConversationRows),
            ),
          ];
          const toolIdentity = createSubagentToolIdentity();
          record.toolIdentity = toolIdentity;
          toolNamesForRun = toolsForRun.map((tool) => tool.name);
          const scopedTools = scopeDelegateTools(
            toolsForRun,
            delegationId,
            worktreeKey,
            {
              mutationOwners: this.mutationOwners,
              permissionScopes: this.delegatePermissionScopes,
              worktrees: this.delegateWorktrees,
              callContexts: this.delegateCallContexts,
              toolIdentity,
              ...(effectivePermissionScope
                ? { permissionScope: effectivePermissionScope }
                : {}),
              // The run is constructed below, and this callback is read only
              // while one of its calls is executing, so it always observes the
              // child that owns the call — never a sibling or the parent.
              contextMessages: () => subagentRun?.contextMessages() ?? [],
            },
          );
          subagentRun = new SubagentRun({
            definition,
            sessionId: this.sessionId,
            turnId: rowTurnId,
            parentToolCallId: toolCallId,
            delegationId: record.delegationId,
            scratchDir: this.scratchDir,
            task,
            provider,
            infiniteProviderRetry: this.infiniteProviderRetry,
            thinkingLevel,
            fallbackModels: (definition.fallbackModels ?? []).map((pin) => ({
              key: agentModelKey(pin),
              provider: this.subagentProviders[agentModelKey(pin)],
            })),
            inheritedThinkingLevel: this.thinkingLevel,
            onModelChange: (next, level) => {
              record.modelId = next.modelId;
              record.thinkingLevel = level;
              this.delegationChains.retarget(record.delegateSessionId, {
                modelKey: this.delegationModelKeyFor(next),
                modelId: next.modelId,
              });
              this.publishDelegationSettlement(record);
            },
            systemPrompt: composeSubagentSystemPrompt({
              definition,
              guidance: this.subagentGuidance(definition, instructionOwner.instructions),
              toolNames: toolsForRun.map((tool) => tool.name),
              canDelegateNow: childDelegates,
              ownerAgentId: callerRecord?.agentId ?? logicalParentRecord?.agentId ?? this.agentId,
            }),
            tools: scopedTools,
            toolIdentity,
            onEvent: (envelope) => {
              this.noteDelegationActivity(record, envelope);
              this.onEvent(envelope);
            },
            // Internal acceptance only (never an emitted event): this run's
            // own non-assistant message_end means pi already pushed the
            // message into this run's history, so a TaskWait result it
            // carries is delivered to this run here and nowhere earlier.
            // The run's log is created with the run and dropped at its
            // settlement, so sibling runs sharing a tool call id can never
            // consume each other's receipts.
            onAcceptedMessage: (message) => {
              // No log means this run registered no wait-result receipt
              // (a leaf, or a result already consumed): nothing to accept.
              const log = this.runDeliveryReceipts.get(record.delegationId);
              if (!log) return;
              acceptDelegationReceipts(
                record,
                message,
                this.delegations,
                (m) => log.accept(m),
                (delegationId) => this.delegationChains.lookup(delegationId),
              );
            },
            // A host failure inside a delegate reaches its tool-error channel
            // through the same bookkeeping the parent uses.
            resolveToolOutcome: (context) => this.resolveOwnToolOutcome(context),
            signal: abortSignal,
            selfHandoff: this.sessionSelfHandoff,
            // A continuation keeps the chain's handoff numbering, so one chain
            // never restarts its generations at 1 after a resume.
            handoffGenerationBase: Math.max(
              0,
              ...(chain.handoffCheckpoints ?? []).map((entry) => entry.generation),
            ),
            // The fixed header a rollover rebuilds from: delivered directives
            // only, never the replayed summary or its post-checkpoint tail.
            handoffDirectives: resumedContext?.directives ?? [],
            onHandoffInstalled: (installed) =>
              this.persistInstalledHandoffCheckpoint(record, chain, installed),
            handoffDelegationSnapshot: () => this.delegationHandoffSnapshotFor(record),
            ...(initialMessages ? { initialMessages } : {}),
            ...(claimedImages?.length ? { initialImages: claimedImages } : {}),
            ...(childDelegates
              ? { pendingChildReports: () => nextChildReportForDelegation(this.steerHost(), record, abortSignal),
                  onChildReportsConsumed: (ids) => markChildReportsDelivered(this.steerHost(), ids), onChildReportsAbandoned: (ids) => releaseChildReportClaims(this.steerHost(), ids) }
              : {}),
          });
        } catch {
          // A constructor/scope failure happens after registry allocation. Make
          // it terminal before returning or idle auto-resume will await a
          // completion promise for a worker that never existed.
          record.reportDelivered = true;
          if (worktreeKey) void this.settleDelegateWorktree(worktreeKey, false, delegationId);
          this.settleDelegation(record, {
            agentName: definition.name,
            modelId: provider.modelId,
            thinkingLevel,
            status: "failed",
            report: "",
            turns: 0,
            toolCalls: 0,
            error: {
              code: "SUBAGENT_INITIALIZATION_FAILED",
              message: "The subagent runtime could not be initialized.",
            },
          });
          return this.subagentToolError(
            toolCallId,
            `Could not initialize the ${definition.name} subagent. No work was started.`,
          );
        }

        let runPromise: Promise<SubagentRunResult>;
        try {
          // Retained on the record: live progress reads and child steering
          // reach the loop through this handle, never through a second agent.
          record.run = subagentRun;
          // Bind the child's instruction owner to its own run: a resolved
          // path recomposes only this child's prompt, from the BASE guidance
          // framing with the owner's current chain swapped in.
          if (typeof subagentRun.updateSystemPrompt === "function") {
            instructionOwner.apply = (instructions) => {
            subagentRun.updateSystemPrompt(
              composeSubagentSystemPrompt({
                definition,
                guidance: this.subagentGuidance(definition, instructions),
                toolNames: toolNamesForRun,
                canDelegateNow: childDelegates,
                ownerAgentId: callerRecord?.agentId ?? logicalParentRecord?.agentId ?? this.agentId,
              }),
            );
          };
          }
          // The live run's own control (every real run constructs one);
          // mirrored here only so the wait host can reach the caller's
          // instance. Disposed at settlement. Test doubles without one
          // simply leave this undefined — no runtime-side substitute
          // control is ever created for them.
          record.runControl = subagentRun.runControl;
          runPromise = subagentRun.run();
        } catch (error) {
          runPromise = Promise.reject(error);
        }
        void runPromise
          .then((result) => this.finishDelegation(record, result))
          .catch((error: unknown) => {
            void this.finishDelegation(record, {
              agentName: definition.name,
              modelId: provider.modelId,
              thinkingLevel,
              status: "failed",
              report: "",
              turns: 0,
              toolCalls: 0,
              error: {
                code: "UNEXPECTED_DELEGATION_REJECTION",
                message:
                  error instanceof Error ? error.message : "unknown error",
              },
            });
          });

        const label =
          isRecord(params) && typeof params.description === "string"
            ? params.description.trim()
            : "";
        return {
          content: [
            {
              type: "text",
              text: `Delegation ${delegationId} started: the ${definition.name} subagent is working in the background${label ? ` (${label})` : ""}. Continue your own independent work, then call TaskWait with this delegationId to converge, or TaskStop to stop it.`,
            },
          ],
          details: {
            delegationId,
            agent: definition.name,
            agentId: definition.id,
            status: "running",
            startedAt,
            modelId: provider.modelId,
            thinkingLevel,
            toolCalls: 0,
            turns: 0,
            ...(resumedChain ? { resumedFrom: resume } : {}),
            ...(record.parentDelegationId
              ? { parentDelegationId: record.parentDelegationId }
              : {}),
            ...(record.parentChainId ? { parentChainId: record.parentChainId } : {}),
            ...(worktreeKey ? { worktreeKey } : {}),
            ...(sessionWorktree ? { sessionWorktree: true } : {}),
          },
        };
      },
    };
  }

  /**
   * Settle a delegate's worktree before its report is published: a completed
   * run is merged back into the session worktree, anything else is kept for a
   * resume. The outcome is appended to the report the parent reads.
   */
  private async finishDelegation(
    record: DelegationRecord,
    result: SubagentRunResult,
  ): Promise<void> {
    if (record.worktreeKey && record.status === "running") {
      const note = await this.settleDelegateWorktree(
        record.worktreeKey,
        result.status === "completed",
        record.delegationId,
      );
      if (note) result = { ...result, report: result.report ? `${result.report}\n\n${note}` : note };
    }
    // Fold the live loop's final counters before publishing: the run's own
    // result may predate the last streamed usage row, and settlement must not
    // lose live turns/tool calls/spend or the closing context estimate.
    refreshDelegationProgress(record);
    if (record.turns > (result.turns ?? 0)) result = { ...result, turns: record.turns };
    if (record.toolCalls > (result.toolCalls ?? 0)) {
      result = { ...result, toolCalls: record.toolCalls };
    }
    if (record.usage && !result.usage) result = { ...result, usage: record.usage };
    this.settleDelegation(record, result);
  }

  /** Ask host-core to settle a delegate worktree; returns a report note. */
  private async settleDelegateWorktree(
    worktreeKey: string,
    merge: boolean,
    delegationId: string,
  ): Promise<string> {
    const resume = `Task(resume: "${delegationId}")`;
    try {
      const { settlement } = await this.host.call<{ settlement: DelegateWorktreeSettlement }>(
        "worktree.delegate.settle",
        { sessionId: this.sessionId, delegationId: worktreeKey, merge },
      );
      return delegateWorktreeNote(settlement, resume);
    } catch (error) {
      return `Isolated worktree: merge-back failed (${
        error instanceof Error ? error.message : String(error)
      }); the subagent's changes are kept. Continue with ${resume} to retry.`;
    }
  }

  /** Records a settled run and wakes every TaskWait waiting on it. */
  private settleDelegation(
    record: DelegationRecord,
    result: SubagentRunResult,
  ): void {
    // The delegating run's forwarded events carry no public turn end, so
    // its settlement is the provable terminus that publishes a still-
    // trailing direct-reply candidate to its children's history.
    record.visibleHistory?.settleTurn();
    settleDelegationRecord(record, result, {
      sessionId: this.sessionId,
      addTurnUsage: (usage) => {
        // Only a live parent turn is billed by its child's spend. An
        // independent run's spend stays on its own Task history and never
        // charges a closed or unrelated turn.
        if (record.parentTurnId !== undefined && record.parentTurnId === this.turnId) {
          this.turnSubagentUsage = addUsage(this.turnSubagentUsage, usage);
        }
      },
      settleChain: (delegateSessionId, status) =>
        this.delegationChains.settle(delegateSessionId, status),
      dropPendingToolCalls: (toolCallIds) => {
        for (const toolCallId of toolCallIds) {
          this.delegateToolCalls.delete(toolCallId);
          this.delegateMutationTerminations.delete(toolCallId);
        }
      },
      publishSettlement: () => this.publishDelegationSettlement(record),
      clearMutationRecovery: (delegationId) =>
        this.clearMutationRecovery(delegationId),
      refreshWait: () => this.refreshDelegationWait(),
      refreshPrompt: () => this.refreshResumablePrompt(),
      prune: () => this.pruneFinishedDelegations(),
      notifyWaiters: () => this.wakeWaiters.notify(),
    });
    // The run is over: its receipt log dies with it, unmarked. A report a
    // replaced/dropped result never accepted stays pending for its owner
    // (explicit re-read or a later run on the chain), exactly once.
    this.runDeliveryReceipts.delete(record.delegationId);
    // The child's instruction owner dies with the run: any resolution still
    // in flight becomes inert instead of applying to a settled prompt.
    const instructionOwner = this.delegateInstructionOwners.get(record.delegationId);
    if (instructionOwner) {
      instructionOwner.disposed = true;
      instructionOwner.apply = undefined;
      this.delegateInstructionOwners.delete(record.delegationId);
    }
    // The run's steering control dies with it: a late wake aimed at the
    // settled run is a no-op and cannot fire into a successor run.
    record.runControl?.dispose();
    record.runControl = undefined;
    // Hold the settled run as plain data, so the live retention cap cannot
    // make a delegation this session already listed unreadable.
    this.recoveredDelegations.noteSettled(settledDelegationInputFromRecord(record));
    abortRunningDirectChildren(this.delegations.values(), record);
  }

  private publishDelegationSettlement(record: DelegationRecord): void {
    const emission = settlementSnapshotEvent(record);
    if (emission) this.emit(emission.event, emission.turnId, Date.now(), undefined, emission.lineage);
    // Refresh live-truth status with the settlement (ADR 0353).
    if (!this.disposed) this.emit({ type: "status", status: this.getStatus() });
  }

  /**
   * Turn one installed handoff into the chain's durable boundary.
   *
   * Called by the delegate BEFORE it replaces its in-memory context
   * (durable-first): the resolved write is the commit point the run then
   * installs against, synchronously and without a further gate, so the
   * record always describes the context that follows it. The boundary, the
   * instruction records, and the `Task`-row append live in
   * `subagent-handoff-persistence.ts`; this method owns the live record and the
   * chain registry.
   *
   * A failed write is thrown back to the run, which retains its original
   * context, reports the failure on its result, and may retry at a later
   * boundary; it is also kept on the record so live snapshots and
   * `TaskWait` name it until an acknowledged write clears it. The chain
   * keeps its previous checkpoint (or none).
   */
  private async persistInstalledHandoffCheckpoint(
    record: DelegationRecord,
    chain: DelegationChain,
    installed: InstalledSubagentHandoff,
  ): Promise<void> {
    const previous = record.handoffCheckpoint;
    try {
      const written = await writeInstalledHandoffCheckpoint({
        host: this.host,
        sessionId: this.sessionId,
        transcriptHistory: this.transcriptHistory,
        chain,
        task: {
          delegationId: record.delegationId,
          sourceToolCallId: record.parentToolCallId,
          turnId: record.taskTurnId,
          ...(record.taskMessage ? { taskMessage: record.taskMessage } : {}),
          details: delegationSummary(record),
        },
        recorded: record.handoffDirectiveRecords ?? [],
        installed,
      });
      record.handoffCheckpoint = written.checkpoint;
      record.taskMessage = written.taskMessage;
      record.handoffCheckpointError = undefined;
      this.delegationChains.noteHandoffCheckpoint(
        chain.delegateSessionId,
        written.checkpoint,
      );
    } catch (error) {
      record.handoffCheckpoint = previous;
      record.handoffCheckpointError = {
        code: "SUBAGENT_HANDOFF_CHECKPOINT_FAILED",
        message:
          error instanceof Error && error.message
            ? error.message
            : "The installed handoff boundary could not be saved.",
      };
      throw error;
    }
  }

  /** Cap retained history so a long session cannot grow the registry forever.
   * Finished records are dropped oldest-first; running ones never are. */
  private pruneFinishedDelegations(): void {
    pruneFinishedDelegationRecords(this.delegations, MAX_RETAINED_DELEGATIONS);
  }

  private runningDelegations(): DelegationRecord[] {
    return [...this.delegations.values()].filter(
      (record) => record.status === "running",
    );
  }

  /** Any live delegate (dispose/factory guards, user Stop). */
  hasRunningDelegations(): boolean {
    return this.runningDelegations().length > 0;
  }

  /**
   * Abort running delegations. `onlyCurrentTurn` limits it to the children
   * attached to the live parent turn, so a parent failure cannot cancel a
   * run an earlier turn started; user Stop and dispose pass no filter because
   * they mean every child.
   */
  private abortRunningDelegations(
    parentErrorInterrupted = false,
    onlyCurrentTurn = false,
  ): void {
    abortRunningDelegationRecords(this.delegations.values(), { parentErrorInterrupted, onlyCurrentTurn, turnId: this.turnId });
  }

  /** Running delegates attached to the live parent turn. */
  private currentTurnDelegations(): DelegationRecord[] {
    return currentTurnDelegationRecords(this.delegations.values(), this.turnId, this.turnEpoch);
  }

  /**
   * Current-turn children whose report the parent has not seen yet: still
   * running, or settled (completed, stopped, or aborted) before the parent
   * idled and never read through `TaskWait` (#226). Implicit delivery uses
   * the same unconsumed-report predicate as explicit `TaskWait`, so every
   * settled status is consumed exactly once; an earlier turn's run never
   * pends here.
   */
  private pendingCurrentTurnDelegations(): DelegationRecord[] {
    return pendingCurrentTurnDelegationRecords(this.delegations.values(), this.turnId, this.turnEpoch);
  }

  /**
   * Fresh read-only direct-child facts for one isolated handoff summary
   * request: root scope when `caller` is omitted (the live parent
   * turn), else that exact delegating record's scope. A pure read over
   * the live registry — no wait, claim, or delivery, and no mutation;
   * consecutive attempts rebuild it, so facts never go stale.
   */
  private delegationHandoffSnapshotFor(caller?: DelegationRecord) {
    return buildDelegationHandoffSnapshot({
      records: this.delegations.values(),
      caller,
      rootTurnId: this.turnId,
      rootTurnEpoch: this.turnEpoch,
      lookupChain: (delegationId) => this.delegationChains.lookup(delegationId),
    });
  }

  /**
   * The coordinator's record view for one wait query — the single place
   * that maps a query to runs, so the outer `TaskWait` snapshot and the
   * inner wait always name the same targets. Explicit ids resolve through
   * the live registry whichever turn or input started the run (a settled
   * current-turn pending set, so another turn's runs never leak into the
   * default wait or the idle auto-resume.
   */

  private recordsForProgramWait(query: { ids?: readonly string[] }): DelegationRecord[] {
    return recordsForProgramWaitQuery(
      this.delegations.values(),
      this.pendingCurrentTurnDelegations(),
      query,
    );
  }

  private abortDelegationsFromPreviousTurns(): void {
    abortStaleTurnDelegationRecords(this.delegations.values(), this.turnId);
  }

  /**
   * Parent fatal error: abort the children attached to this turn so the
   * session can go idle and Continue is not rejected as `AGENT_BUSY` (D352).
   * Runs an earlier turn left behind survive — a parent failure is not their
   * failure.
   */
  private terminateParentTurn(): void {
    this.turnHadError = true;
    this.acceptingSteering = false;
    this.activeMainRunControl?.wakeWaiters();
    this.retainPendingSteering();
    this.abortRunningDelegations(!this.runCancelled && !this.disposed, true);
    this.delegationWaitTargets = undefined;
    this.clearAgentActivity();
  }

  /** D328 keeps the turn open on parent idle, not on a fatal parent error. */
  private keepTurnOpenForDelegates(): boolean {
    return (
      (this.currentTurnDelegations().length > 0 ||
        this.pendingCurrentTurnDelegations().length > 0) &&
      !this.runCancelled &&
      !this.turnHadError
    );
  }

  /**
   * The one pending-steer liveness predicate shared by every main-run
   * idle boundary: an accepted steer is still unconsumed and the run is
   * neither cancelled nor errored. It carries no `acceptingSteering`
   * term — that gate belongs only to "executable input" below.
   */
  private hasLivePendingSteer(): boolean {
    return (
      this.activeSteerLifecycle?.hasPending() === true &&
      !this.runCancelled &&
      !this.turnHadError
    );
  }

  /**
   * The main run's idle-boundary snapshot for the shared pure decision
   * (`idle-boundary.ts`): executable input is a live pending steer
   * (`hasLivePendingSteer()`) the run is still accepting steering for;
   * a delegation boundary exists exactly when
   * `keepTurnOpenForDelegates()` holds. The delegation lists are scanned
   * (at most once, via `keepTurnOpenForDelegates`) whenever there is no
   * executable input — including when the pending steer is dead only
   * because acceptance was withdrawn. Callers keep their suppress
   * guards outside this snapshot — this only reads.
   */
  private mainIdleBoundaryDecision(): IdleBoundaryDecision {
    const hasExecutableInput = this.hasLivePendingSteer() && this.acceptingSteering;
    return decideIdleBoundary({
      hasExecutableInput,
      canResolveDelegations: hasExecutableInput ? false : this.keepTurnOpenForDelegates(),
    });
  }

  private noteDelegationActivity(record: DelegationRecord, envelope: AgentEventEnvelope): void {
    captureDelegatingActivity(record, envelope, {
      delegateToolCalls: this.delegateToolCalls, delegations: this.delegations,
      publishDelegationSettlement: (child) => this.publishDelegationSettlement(child),
    });
    applyDelegationActivity(
      {
        touchPhase: (target, phase, toolName) =>
          this.touchDelegationPhase(target, phase, toolName),
        delegateToolCalls: this.delegateToolCalls,
        appendRow: (target, envelope, message) =>
          this.appendDelegationRow(target, envelope, message),
        toolRow: (envelope) => this.toolRowFromEnvelope(envelope),
        publishProgress: (target) => {
          const emission = progressSnapshotEvent(target);
          if (emission) this.emit(emission.event, emission.turnId, Date.now(), undefined, emission.lineage);
        },
        notifyWaiters: () => this.wakeWaiters.notify(),
      },
      record,
      envelope,
    );
  }

  /**
   * Keep `transcriptHistory` current with what a delegate produced, so a later
   * `Task.resume` in the same session replays the chain without waiting on
   * persistence (ADR 0276). A retried stream reuses the row id and appends once.
   */
  private rowHost(): DelegationRowHost {
    return {
      appendedRowIds: this.appendedDelegationRowIds,
      transcriptHistory: this.transcriptHistory,
      delegateToolCalls: this.delegateToolCalls,
      noteReads: (delegateSessionId, files, lineCount) =>
        this.delegationChains.noteReads(delegateSessionId, files, lineCount),
    };
  }

  private appendDelegationRow(
    record: DelegationRecord,
    envelope: AgentEventEnvelope,
    row: UiMessage,
  ): void {
    appendDelegationRow(this.rowHost(), record, envelope, row);
  }

  private toolRowFromEnvelope(envelope: AgentEventEnvelope): UiMessage {
    return toolRowFromEnvelope(this.rowHost(), envelope);
  }

  private touchDelegationPhase(
    record: DelegationRecord,
    phase: AgentActivityAgentPhase,
    toolName?: string,
  ): void {
    const nextTool = toolName ?? record.lastToolName;
    if (record.lastPhase === phase && record.lastToolName === nextTool) return;
    record.lastPhase = phase;
    if (toolName) record.lastToolName = toolName;
    this.refreshDelegationWait();
  }

  private waitHost(): DelegationWaitHost {
    return {
      getTargets: () => this.delegationWaitTargets,
      setTargets: (targets) => {
        this.delegationWaitTargets = targets;
      },
      getActivity: () => this.agentActivity,
      setActivity: (activity) => this.setAgentActivity(activity),
      clearActivity: () => this.clearAgentActivity(),
    };
  }

  private beginDelegationWait(targets: DelegationRecord[]): void {
    beginDelegationWait(this.waitHost(), targets);
  }

  private refreshDelegationWait(): void {
    refreshDelegationWait(this.waitHost());
  }

  private endDelegationWait(): void {
    endDelegationWait(this.waitHost());
  }

  /**
   * Keep the parent turn open until running delegates finish, then feed their
   * reports back so the main agent can continue (D328). User Stop / dispose
   * set `runCancelled` and abort the delegates instead. A parent fatal error
   * aborts leftover delegates and returns without a resume prompt (D352).
   *
   * The idle wait reuses the shared program checkpoint: the same
   * `programCoordinator.waitForProgramTargets` as explicit `TaskWait` with an
   * `any` query (`minCompleted: 1`), so any attached completed report hands
   * to the parent immediately without waiting for all. No independent
   * deadline or transient period of its own. Completion always delivers
   * exactly once. With no pending delegates the wait resolves immediately
   * and never auto-prompts.
   */
  private async resumeAfterDelegations(): Promise<void> {
    if (this.disposed || this.runCancelled || this.turnHadError) {
      if (this.turnHadError) this.terminateParentTurn();
      return;
    }
    // Internal invariant: the sole production caller is `promptTurn`,
    // which mints this run's control before any wait can register, so
    // an active control always exists here. Without one there is no
    // owning run to wake or resume for — return (tests that drive
    // this path directly must mint one in their fixture first).
    if (!this.activeMainRunControl) return;
    const epoch = this.turnEpoch;
    while (
      !this.disposed &&
      !this.runCancelled &&
      !this.turnHadError &&
      epoch === this.turnEpoch &&
      this.pendingCurrentTurnDelegations().length > 0
    ) {
      const targets = selectAutoWaitTargets(
        this.pendingCurrentTurnDelegations(),
        (delegationId) => this.delegationChains.lookup(delegationId),
      );
      this.beginDelegationWait(targets);
      const waitAbort = new AbortController();
      // Capture THIS run's control instance: a successor prompt mints a
      // fresh one, and this wait must never be woken through it.
      const control = this.activeMainRunControl;
      const unregisterSteerWake = control.registerWakeWaiter(() =>
        waitAbort.abort(),
      );
      let wakeReason: SubagentWakeReason | undefined;
      let timedOut = false;
      try {
        if (!control.hasPendingSteer()) {
          // Same shared checkpoint as TaskWait: query `any/min1` on the
          // selected chain targets so a stale ancestor cannot settle this wait
          // before a newer continuation reports.
          const outcome = await this.programCoordinator().waitForProgramTargets(
            {
              ids: targets.map((record) => record.delegationId),
              mode: "any",
              minCompleted: 1,
            },
            {
              registerWakeWaiter: (listener) => this.wakeWaiters.register(listener),
              signal: waitAbort.signal,
            },
          );
          wakeReason =
            outcome.wakeReason ??
            (outcome.timedOut && outcome.deadlineKind === "time" ? "time" : undefined);
          timedOut = outcome.timedOut && !outcome.wakeReason;
        }
      } finally {
        unregisterSteerWake();
        this.endDelegationWait();
      }
      // Reconcile, not executable input: a still-live pending steer must
      // pass through waitForIdleAndSteering first, whose entry guard may
      // only retain/consume it without running it (accepting withdrawn
      // mid-continuation). That reconciliation duty is resume's alone;
      // agent_end/wait gate on accepting instead. Same liveness
      // predicate, different boundary — no execution decision is made here.
      if (this.hasLivePendingSteer()) {
        await this.waitForIdleAndSteering();
        if (!(await this.runPendingRecoveries())) return;
        continue;
      }
      if (
        this.disposed ||
        this.runCancelled ||
        this.turnHadError ||
        epoch !== this.turnEpoch
      ) {
        if (this.turnHadError) this.terminateParentTurn();
        return;
      }
      if (wakeReason === "tool-calls" || wakeReason === "context-tokens" || wakeReason === "time") {
        // Interim progress, not a completion: heartbeat through the existing
        // turn owner, deliver nothing, keep waiting.
        const still = this.currentTurnDelegations();
        if (still.length === 0) continue;
        const text = [
          wakeReason === "tool-calls"
            ? "Subagent progress update: a delegate made more tool calls. This is not a completion — keep waiting for their reports, which arrive when they finish."
            : wakeReason === "context-tokens"
              ? "Subagent progress update: a delegate's context estimate crossed its threshold. This is not a completion — keep waiting for their reports, which arrive when they finish."
              : "Subagent progress update: delegates are still working. This is not a completion — keep waiting for their reports, which arrive when they finish.",
          still.map(formatDelegationHeartbeat).join("\n"),
        ].join("\n\n");
        this.requestStartedAt = Date.now();
        await this.agent.prompt(text);
        await this.waitForIdleAndSteering();
        if (!(await this.runPendingRecoveries())) return;
        if (this.turnHadError || epoch !== this.turnEpoch) {
          if (this.turnHadError) this.terminateParentTurn();
          return;
        }
        continue;
      }
      const settled = selectAutoDeliveryCandidates(
        targets.filter(
          (record) =>
            record.status !== "running" &&
            !record.reportDelivered &&
            !record.reportSupersededBy,
        ),
        (delegationId) => this.delegationChains.lookup(delegationId),
      );
      if (settled.length === 0) {
        // A pure time heartbeat resolved without progress or settlement:
        // loop again rather than prompting on an empty pass. With nothing
        // pending the loop guard above already returned.
        if (timedOut) continue;
        return;
      }
      const assembled = assembleWaitResult(settled.map(snapshotWaitRecord));
      const still = this.currentTurnDelegations();
      const heartbeat =
        still.length > 0
          ? `Still running:\n${still.map(formatDelegationHeartbeat).join("\n")}`
          : "";
      const text = [
        DELEGATION_RESUME_PROMPT,
        assembled.text,
        heartbeat,
      ]
        .filter((part) => part.trim())
        .join("\n\n");
      this.requestStartedAt = Date.now();
      // The batch is consumed by acceptance, not by this prompt call: a prompt
      // rejected before pi takes the message (busy agent, abort, disposal)
      // leaves the reports pending for a later batch.
      const receipt = this.deliveryReceipts.expectAutoResume({
        text,
        records: settled,
        includedDelegationIds: assembled.includedDelegationIds,
      });
      try {
        await this.agent.prompt(text);
      } finally {
        receipt.cancel();
      }
      if (!receipt.accepted()) {
        // The prompt returned without the report reaching history. Repeating it
        // would spin or replay, so stop here: the batch stays pending and the
        // next idle turn picks it up.
        return;
      }
      await this.waitForIdleAndSteering();
      if (!(await this.runPendingRecoveries())) return;
      if (this.turnHadError || epoch !== this.turnEpoch) {
        if (this.turnHadError) this.terminateParentTurn();
        return;
      }
    }
  }


  /** The receipt log owned by one delegating run, created with that run and
   * dropped at its settlement (`settleDelegation`). */
  private deliveryReceiptsForRun(delegationId: string): DeliveryReceipts {
    let log = this.runDeliveryReceipts.get(delegationId);
    if (!log) {
      log = new DeliveryReceipts();
      this.runDeliveryReceipts.set(delegationId, log);
    }
    return log;
  }

  /** Host seam for the extracted scoped `TaskWait` orchestration. */
  private waitToolHost(): TaskWaitHost {
    return {
      delegations: this.delegations,
      callerRecordFor: (toolCallId) => this.delegationScope.callerRecordFor(toolCallId),
      isDirectChildOf: (record, caller) => this.delegationScope.isDirectChildOf(record, caller),
      directChildrenOf: (parent) => this.delegationScope.directChildrenOf(parent),
      recordsForProgramWait: (query) => this.recordsForProgramWait(query),
      lookupRecovered: (id) => this.recoveredDelegations.lookup(id),
      programCoordinator: () => this.programCoordinator(),
      beginDelegationWait: (targets) => this.beginDelegationWait(targets),
      endDelegationWait: () => this.endDelegationWait(),
      runControlFor: (caller) => (caller ? caller.runControl : this.activeMainRunControl),
      interruptGuard: (caller) =>
        caller
          ? caller.status === "running" && !caller.stopRequested
          : !this.runCancelled && !this.disposed && !this.turnHadError,
      registerWakeWaiter: (listener) => this.wakeWaiters.register(listener),
      lookupChain: (delegationId) => this.delegationChains.lookup(delegationId),
      runCancelled: () => this.runCancelled,
      disposed: () => this.disposed,
      turnHadError: () => this.turnHadError,
      expectWaitResult: (toolCallId, receipt, caller) =>
        (caller ? this.deliveryReceiptsForRun(caller.delegationId) : this.deliveryReceipts).expectWaitResult(
          toolCallId,
          receipt,
        ),
    };
  }

  /** `TaskWait`: converge on running delegations (ADR 0089). */
  private buildSubagentWaitTool(): AgentTool {
    return {
      name: SUBAGENT_WAIT_TOOL_NAME,
      label: "Task Wait",
      description:
        "Wait for one or more subagents started by Task and return their reports; the program wait returns with the reports, never an immediate poll. `delegationIds` defaults to every pending subagent; use mode \"any\" with `minCompleted` to converge as soon as the first (or first N) finish. Settled delegations return immediately, so re-reading a report by id is cheap. New user input interrupts the wait without canceling delegates; handle it before waiting again. Timing follows the session subagent wakeup; completion always delivers exactly once.",
      parameters: Type.Object({
        delegationIds: Type.Optional(
          Type.Array(
            Type.String({ description: "Delegation ids returned by Task." }),
            { description: "Defaults to all pending subagents." },
          ),
        ),
        mode: Type.Optional(
          Type.Union([Type.Literal("all"), Type.Literal("any")], {
            description: "Wait for every target (all) or the first to finish (any).",
          }),
        ),
        minCompleted: Type.Optional(
          Type.Number({
            minimum: 1,
            description: "With mode \"any\": wait until at least this many finished.",
          }),
        ),
      }),
      execute: async (toolCallId, params, signal) => {
        const caller = this.delegationScope.callerRecordFor(toolCallId);
        if (caller) caller.awaitingChildReports = true;
        try {
          return await executeTaskWait(this.waitToolHost(), toolCallId, params, signal);
        } finally {
          if (caller) caller.awaitingChildReports = false;
        }
      },
    };
  }

  /**
   * `TaskList`: report the session's delegations (ADR 0089). Looking is one
   * round trip: the call answers the current snapshot even while children
   * still run, never waits, and leaves the children untouched. Convergence
   * stays `TaskWait`'s job; this read touches no program checkpoint and
   * neither stops nor consumes a delegate.
   */
  private buildSubagentListTool(): AgentTool {
    return {
      name: SUBAGENT_LIST_TOOL_NAME,
      label: "Task List",
      description:
        "List the subagents started by Task in this session with their status and live progress. Returns the current snapshot immediately, even while subagents run, and never waits; call TaskWait to converge on their reports. Use it to check progress, or before TaskStop to choose what to stop.",
      parameters: Type.Object({}),
      execute: async (toolCallId) =>
        executeScopedTaskList({
          callerRecord: this.delegationScope.callerRecordFor(toolCallId),
          liveRecords: [...this.delegations.values()],
          recoveredRecords: this.recoveredDelegations.list(),
        }),
    };
  }

  /**
   * Shared cancellation path for `TaskStop` and the user stop route.
   * A model caller is scoped to its direct children (ADR 0353); the user
   * route passes no caller and may stop any chain (cascade included).
   */
  async stopSubagents(ids: string[] = [], caller?: DelegationRecord) {
    return stopScopedDelegations({
      records: [...this.delegations.values()],
      ids,
      caller,
    });
  }

  private isDescendantOf(record: DelegationRecord, ancestor: DelegationRecord): boolean {
    return isDescendantOfRecord(this.delegations.values(), record, ancestor);
  }

  /** `TaskStop`: stop running delegations (ADR 0089). */
  private buildSubagentStopTool(): AgentTool {
    return {
      name: SUBAGENT_STOP_TOOL_NAME,
      label: "Task Stop",
      description:
        "Request cancellation for one or more running subagents. `delegationIds` defaults to every running subagent. A subagent is reported as stopped only after it confirms termination; an unresponsive subagent remains running.",
      parameters: Type.Object({
        delegationIds: Type.Optional(
          Type.Array(
            Type.String({ description: "Delegation ids returned by Task." }),
            { description: "Defaults to all running subagents." },
          ),
        ),
      }),
      execute: async (toolCallId, params) => {
        const ids =
          isRecord(params) && Array.isArray(params.delegationIds)
            ? params.delegationIds.map(String)
            : [];
        return this.stopSubagents(ids, this.delegationScope.callerRecordFor(toolCallId));
      },
    };
  }
   /**
    * `TaskSteer`: queue one follow-up message into a running delegation the
    * parent model started itself. The call only queues: the message reaches
    * the child at its next turn boundary without interrupting its current
    * tool batch, and the receipt says `queued`, never `consumed`. Settled,
    * stopping, unknown, or foreign targets fail with a structured error and
    * no side effect — they are never resumed, spawned, or stopped here.
    */
   private buildSubagentSteerTool(): AgentTool {
     return {
       name: SUBAGENT_STEER_TOOL_NAME,
       label: "Task Steer",
       description:
         "Queue a follow-up for a running subagent you started in this session. The message waits for the next turn boundary without interrupting the current tool batch. Success confirms only that the message was queued.",
       parameters: Type.Object({
         delegationId: Type.String({
           description: "delegationId returned by Task for the running subagent to steer. Exactly one target.",
         }),
         message: Type.String({
           description: "Follow-up direction to queue into the child's conversation at its next turn boundary.",
         }),
       }),
       execute: async (toolCallId, params) => this.executeModelSteer(toolCallId, params),
     };
   }

  private classifyModelSteerCaller(toolCallId: string): ModelSteerCaller {
    return classifyModelSteerCaller(this.steerHost(), toolCallId);
  }

  private modelSteerTarget(delegationId: string): ModelSteerRecordState | undefined {
    return modelSteerTarget(this.steerHost(), delegationId);
  }

  private async executeModelSteer(toolCallId: string, params: unknown) {
    return executeModelSteer(this.steerHost(), toolCallId, params);
  }

  /** Host seam for the extracted steering/report orchestration module. */
  private steerHost(): DelegationSteerHost {
    return {
      sessionId: this.sessionId,
      disposed: this.disposed,
      delegations: this.delegations,
      mutationOwners: this.mutationOwners,
      delegateToolCalls: this.delegateToolCalls,
      delegateCallContexts: this.delegateCallContexts,
      delegationChains: this.delegationChains,
      appliedContinueMessageIds: this.appliedContinueMessageIds,
      pendingContinues: this.pendingContinues,
      pendingParentReservations: this.pendingParentReservations,
      transcriptHistory: this.transcriptHistory,
      appendDelegationRow: (record, envelope, row) => this.appendDelegationRow(record, envelope, row),
      emit: (envelope) => this.onEvent(envelope),
      subagentToolError: (toolCallId, text) => this.subagentToolError(toolCallId, text),
      directChildrenOf: (parent) => this.delegationScope.directChildrenOf(parent),
      runningDelegationIds: () => this.runningDelegationIds(),
      getTaskTool: () => this.toolCatalog.get(SUBAGENT_TOOL_NAME),
      setPendingUserSpawn: (toolCallId, spawn) => { this.pendingUserSpawns.set(toolCallId, spawn); },
      clearPendingUserSpawn: (toolCallId) => { this.pendingUserSpawns.delete(toolCallId); },
    };
  }

  async steerSubagent(
    request: AgentSteerSubagentRequest,
  ): Promise<AgentSteerSubagentResponse> {
    return steerSubagentDelegation(this.steerHost(), request);
  }

  async continueSubagent(
    request: AgentContinueSubagentRequest,
  ): Promise<AgentContinueSubagentResponse> {
    return continueSubagentDelegation(this.steerHost(), request);
  }


  private selectedMcpTools(input: string | RuntimePrompt): string[] {
    return resolveMcpToolSelection(
      typeof input === "string" ? undefined : input.mcpServerIds,
      this.pluginTools,
      name => this.toolCatalog.has(name),
      typeof input === "string" ? undefined : input.mcpToolNames,
    );
  }

  private activateDeferredTools(names: readonly string[]): string[] {
    const ordinary = this.rootOrdinaryToolNames();
    const activated = names.filter(name => this.deferredToolNames.has(name)
      && ordinary.has(name)
      && !this.activeDeferredToolNames.has(name));
    for (const name of activated) this.activeDeferredToolNames.add(name);
    return activated;
  }

  private findDeferredTools(query: string): string[] {
    const normalizedQuery = query.toLowerCase();
    if (!normalizedQuery) return [];
    const terms = normalizedQuery.split(/[\s,;|/]+/).filter(Boolean);
    const ordinary = this.rootOrdinaryToolNames();
    return [...this.deferredToolNames]
      .filter((name) => ordinary.has(name))
      .map((name) => {
        const tool = this.toolCatalog.get(name);
        const normalizedName = name.toLowerCase();
        const description = tool?.description.toLowerCase() ?? "";
        let score = 0;
        if (normalizedName === normalizedQuery) score += 10_000;
        else if (normalizedName.includes(normalizedQuery)) score += 2_000;
        for (const term of terms) {
          if (normalizedName.includes(term)) score += 300;
          if (description.includes(term)) score += 25;
        }
        return { name, score };
      })
      .filter((candidate) => candidate.score > 0)
      .sort((left, right) => right.score - left.score)
      .slice(0, 4)
      .map((candidate) => candidate.name);
  }

  private resetDeferredToolsForPrompt(): void {
    // Sticky activation (#1225): on-demand tools stay active for the whole
    // session instead of being reset at every prompt. A context-only restore
    // drops the activation whenever the announcing rows fall out of the window
    // (compaction, long turns), and the next direct call then fails with
    // "Tool <name> not found" at name resolution — the intermittent 0 ms
    // rejection on Windows. `rebuildToolCatalog` still prunes names that left
    // the catalog (mode switches, extension reloads), so the set cannot
    // outlive the tools it names.
    this.restoreDeferredToolsFromContext();
    this.setAgentTools(this.activeTools());
  }

  /**
   * Re-activates the on-demand tools whose successful activation the model
   * can still see. The context keeps every ToolSearch result that announced
   * "Activated on-demand tools: X" and every result X itself produced, so
   * starting a turn with an empty set while those rows remain leaves the
   * model calling tools that are missing from the schema (#225). Only
   * successful results count, and only for names still in the deferred
   * catalog, which `rebuildToolCatalog` rebuilds on extension reloads.
   */
  private restoreDeferredToolsFromContext(): void {
    if (this.deferredToolNames.size === 0) return;
    if (this.trackToolActivation && this.activationHydrated) return;
    const { messages } = this.liveSessionContext();
    const restored = this.declarationPolicy && restoredToolActivation(messages, this.declarationPolicy.key);
    if (restored !== undefined) {
      this.trackToolActivation = true;
      for (const name of restored.active) {
        if (this.deferredToolNames.has(name)) this.activeDeferredToolNames.add(name);
      }
    }
    this.activationHydrated = true;
    const lastSystem = restored ? restored.replayFrom - 1 : messages.map((message) => message.role).lastIndexOf("system");
    if (!restored && lastSystem >= 0) {
      for (const tool of getCurrentTools(messages)) {
        if (this.deferredToolNames.has(tool.name)) this.activeDeferredToolNames.add(tool.name);
      }
    }
    // Legacy histories lack declarations. For current histories, only results
    // after the last declaration can represent an activation not yet declared.
    for (const message of messages.slice(lastSystem + 1)) {
      if (restored && (message.role !== "toolResult" || message.toolName !== TOOL_SEARCH_NAME)) continue;
      if (message.role !== "toolResult" || message.isError) continue;
      if (isMissingToolResultPlaceholder(message.content)) continue;
      const names =
        message.toolName === TOOL_SEARCH_NAME
          ? toolSearchActivatedNames(
              message.details,
              (message as unknown as { addedToolNames?: unknown }).addedToolNames,
            )
          : [message.toolName];
      for (const name of names) {
        if (this.deferredToolNames.has(name)) {
          this.activeDeferredToolNames.add(name);
        }
      }
    }
  }

  private normalizeAskQuestions(params: unknown): AskToolQuestion[] | undefined {
    if (!isRecord(params) || !Array.isArray(params.questions)) return undefined;
    const questions: AskToolQuestion[] = [];
    for (const raw of params.questions) {
      if (!isRecord(raw)) return undefined;
      const question = typeof raw.question === "string" ? raw.question.trim() : "";
      if (!question || !isAskToolQuestionWithinLimit(question)) return undefined;
      const options: AskToolQuestion["options"] = [];
      const seenLabels = new Set<string>();
      if (Array.isArray(raw.options)) {
        for (const rawOption of raw.options) {
          const option = normalizeAskToolOption(rawOption);
          if (!option) continue;
          const label = askToolOptionLabel(option);
          if (seenLabels.has(label)) continue;
          seenLabels.add(label);
          options.push(option);
        }
      }
      if (options.length === 0) return undefined;
      questions.push({
        question,
        options,
        ...(raw.multiSelect === true ? { multiSelect: true } : {}),
      });
    }
    return questions.length > 0 && questions.length <= 20 ? questions : undefined;
  }

  private waitForAskTool(
    request: AskToolRequest,
    signal?: AbortSignal,
  ): Promise<Array<string[] | null>> {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (answers: Array<string[] | null>) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", abort);
        this.pendingAskTools.delete(request.requestId);
        resolve(answers);
      };
      const abort = () => finish(request.questions.map(() => null));
      this.pendingAskTools.set(request.requestId, { request, resolve: finish });
      this.emit({ type: "asktool_request", request });
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  }

  resolveAskTool(resolution: AskToolResolution): { ok: boolean } {
    if (resolution.sessionId !== this.sessionId) {
      throw Object.assign(new Error("asktool session mismatch"), {
        errorCode: "ASKTOOL_NOT_FOUND",
      });
    }
    const pending = this.pendingAskTools.get(resolution.requestId);
    if (!pending) {
      throw Object.assign(new Error("asktool request is no longer pending"), {
        errorCode: "ASKTOOL_NOT_FOUND",
      });
    }
    if (!Array.isArray(resolution.answers) || resolution.answers.length !== pending.request.questions.length) {
      throw Object.assign(new Error("asktool answer count does not match questions"), {
        errorCode: "ASKTOOL_INVALID_ARGUMENT",
      });
    }
    const answers = resolution.answers.map((answer, index) => {
      if (answer === null) return null;
      if (!Array.isArray(answer)) {
        throw Object.assign(new Error(`asktool answer ${index + 1} must be an array or null`), {
          errorCode: "ASKTOOL_INVALID_ARGUMENT",
        });
      }
      const values = answer
        .filter((value): value is string => typeof value === "string")
        .map((value) => value.trim())
        .filter(Boolean);
      if (!pending.request.questions[index].multiSelect && values.length > 1) {
        throw Object.assign(new Error(`asktool question ${index + 1} accepts one answer`), {
          errorCode: "ASKTOOL_INVALID_ARGUMENT",
        });
      }
      return [...new Set(values)];
    });
    pending.resolve(answers);
    return { ok: true };
  }

  private resolvePendingAskTools(): void {
    const pending = [...this.pendingAskTools.values()];
    this.pendingAskTools.clear();
    for (const entry of pending) {
      entry.resolve(entry.request.questions.map(() => null));
    }
  }

  /**
   * Route one tool call's path-scoped instructions to the agent that owns the
   * call. The root agent keeps its existing behavior; a delegate's call —
   * identified by the mutation Owner its scoped wrapper recorded for this
   * execution id — resolves against and replaces only that delegate's own
   * instruction owner, so a child can never rewrite the root's or a sibling's
   * system prompt.
   */
  private async loadPathInstructionsForCall(
    toolName: string,
    params: unknown,
    toolCallId: string,
  ): Promise<void> {
    const ownerId = this.mutationOwners.get(toolCallId);
    const owner = ownerId
      ? this.delegateInstructionOwners.get(ownerId)
      : undefined;
    if (!owner) {
      await this.loadPathInstructions(toolName, params);
      return;
    }
    if (this.remoteWorkspace || !PATH_SCOPED_INSTRUCTION_TOOLS.has(toolName)) {
      return;
    }
    const path = isRecord(params) && typeof params.path === "string"
      ? params.path.trim()
      : "";
    if (!path) return;
    const generation = ++owner.generation;
    const resolved = await this.resolvePathInstructions(path);
    // Stale/cancel guard: a newer claim on this owner, settlement, or
    // cancellation while the resolution was in flight makes it inert. The
    // tool call itself still proceeds with the prompt the child already had.
    if (owner.disposed || owner.generation !== generation) return;
    owner.instructions = resolved.fallback
      ? this.baseProjectInstructions
      : resolved.instructions;
    owner.apply?.(owner.instructions);
  }

  /**
   * The shared read-only per-directory resolution cache. The promise is
   * cached, never the application: each agent applies the resolved chain to
   * its own prompt under its own generation guard.
   */
  private resolvePathInstructions(path: string): Promise<PathInstructionResolution> {
    const key = `${this.projectPath ?? ""}\u0000${pathInstructionScope(path)}`;
    let resolution = this.pathInstructionClaims.get(key);
    if (!resolution) {
      resolution = this.host
        .call<ProjectInstructions | undefined>(
          "project.instructions.resolve",
          {
            sessionId: this.sessionId,
            path,
            ...(this.projectPath ? { projectPath: this.projectPath } : {}),
          },
          PATH_INSTRUCTION_RESOLUTION_TIMEOUT_MS,
        )
        .then((instructions) => ({ instructions, fallback: false }))
        .catch(() => ({
          // Path-scoped rules are best-effort. Do not carry a sibling path's
          // rules into this tool call when the resolver or host is unavailable.
          instructions: undefined,
          fallback: true,
        }));
      this.pathInstructionClaims.set(key, resolution);
    }
    return resolution;
  }

  private async loadPathInstructions(
    toolName: string,
    params: unknown,
  ): Promise<void> {
    if (this.remoteWorkspace || !PATH_SCOPED_INSTRUCTION_TOOLS.has(toolName)) {
      return undefined;
    }
    const path = isRecord(params) && typeof params.path === "string"
      ? params.path.trim()
      : "";
    if (!path) return undefined;

    const resolved = await this.resolvePathInstructions(path);
    // Rules are scoped to the file currently being accessed. Rebuild the
    // complete chain so sibling-directory rules never leak into one another
    // and edits to an existing instruction file take effect immediately.
    this.applyProjectInstructions(
      resolved.fallback ? this.baseProjectInstructions : resolved.instructions,
    );
  }

  private applyProjectInstructions(resolved: ProjectInstructions | undefined): void {
    this.projectInstructions = resolved;
    this.setAgentSystemPrompt(this.composeSystemPrompt());
  }

  private emit(
    event: AgentEventEnvelope["event"],
    turnId?: string,
    ts = Date.now(),
    // `null` forces no anchor (accepted-user echoes); `undefined` derives the
    // anchor from the frozen generation for generation-attributable events.
    contextInputIdOverride?: string | null,
    // Owner lineage for a root-emitted refresh of a nested Task row: the
    // row's own lineage, stamped at creation. Absent for genuine root
    // events, whose envelopes keep carrying no owner.
    lineage?: { parentToolCallId?: string; nestedParentToolCallId?: string; agentName?: string },
  ) {
    // The single publish boundary for parent assistant text: a settled
    // (`complete`) assistant row becomes the turn's pending direct-reply
    // candidate, but publishes only at the public `agent_end` that proves
    // the turn finished — never at `message_end` or `turn_end` alone, since
    // intermediate text followed by tool activity is progress. Tool events
    // retire the candidate; streaming, failed, and aborted rows feed the
    // selector with blocked text so they retire it without publishing.
    // Eligibility is decided on the row itself (settled, no child/synthetic
    // origin), independently of which part the selector picks.
    const candidate = event as unknown as { type?: unknown; message?: UiMessage };
    // A `final` row is the metadata-only re-announcement of a row already
    // fed to the selector below: it must not feed the turn parts twice, and
    // it must not re-arm the promotion candidate it just discharged.
    const isFinalPromotion =
      candidate.type === "message_end" &&
      candidate.message?.role === "assistant" &&
      candidate.message.responseFinality === "final";
    if (
      !isFinalPromotion &&
      candidate.type === "message_end" &&
      candidate.message?.role === "assistant" &&
      !parentRowHasDisqualifier(candidate.message)
    ) {
      this.visibleParentHistory.appendAssistantRow(
        candidate.message,
        visibleParentTextFromRow(candidate.message, "assistant"),
      );
      // Held for the terminal boundary's finality promotion; the settle
      // site records the provider stop reason beside it.
      this.finalityCandidate = { row: candidate.message, activityAfter: false };
    } else if (
      !isFinalPromotion &&
      candidate.type === "message_end" &&
      candidate.message?.role === "assistant"
    ) {
      // A disqualified trailing row retires any earlier candidate: the run
      // no longer ends on the row it settled.
      this.finalityCandidate = undefined;
    } else if (
      candidate.type === "tool_start" ||
      candidate.type === "tool_end" ||
      candidate.type === "tool_prepare"
    ) {
      this.visibleParentHistory.noteActivity();
      if (this.finalityCandidate) this.finalityCandidate.activityAfter = true;
    } else if (candidate.type === "agent_end") {
      this.visibleParentHistory.settleTurn();
      this.finalityCandidate = undefined;
    }
    const contextInputId =
      contextInputIdOverride !== undefined
        ? contextInputIdOverride ?? undefined
        : generationContextInputId(event, this.contextInputTracker);
    this.onEvent({
      sessionId: this.sessionId,
      turnId: turnId ?? this.turnId,
      ts,
      event,
      ...(contextInputId ? { contextInputId } : {}),
      ...(lineage?.parentToolCallId ? { parentToolCallId: lineage.parentToolCallId } : {}),
      ...(lineage?.nestedParentToolCallId
        ? { nestedParentToolCallId: lineage.nestedParentToolCallId }
        : {}),
      ...(lineage?.agentName ? { agentName: lineage.agentName } : {}),
    });
  }

  private setAgentActivity(activity: AgentActivity): void {
    if (agentActivityEqual(this.agentActivity, activity)) return;
    this.agentActivity = activity;
    this.emit({ type: "status", status: this.getStatus() });
  }

  private retryActivityError(
    error: ReturnType<typeof classifyAgentError>,
  ): AgentActivityError {
    const detailStatus = isRecord(error.details)
      ? error.details.providerStatus
      : undefined;
    const detailNetworkCode = isRecord(error.details)
      ? error.details.networkCode
      : undefined;
    const providerStatus =
      typeof detailStatus === "number"
        ? detailStatus
        : this.providerResponseStatus;
    return {
      code: error.code,
      message: error.message,
      ...(typeof providerStatus === "number" ? { providerStatus } : {}),
      // While the turn is still retrying, the transport errno is the only thing
      // that tells a DNS failure from a TLS failure from a dropped socket; the
      // localized summary cannot (issue #234).
      ...(typeof detailNetworkCode === "string"
        ? { networkCode: detailNetworkCode }
        : {}),
    };
  }

  private clearAgentActivity(): void {
    if (!this.agentActivity) return;
    this.agentActivity = undefined;
    this.emit({ type: "status", status: this.getStatus() });
  }

  /**
   * Claim a retry without exposing an intermediate error to the user. Rate
   * limits use one shared ten-retry budget across request setup and stream
   * recovery. Other transient failures — upstream gateway 5xx, dropped sockets,
   * timeouts, truncated streams — share their own bounded budget across both
   * phases, so a flapping gateway is retried instead of surfacing an error
   * after a single attempt.
   */
  private claimProviderRetry(
    error: ReturnType<typeof classifyAgentError>,
    phase: "request" | "stream",
  ): number | undefined {
    if (!error.retriable || error.details?.origin === "local") return undefined;
    const infinite = this.infiniteProviderRetry;
    if (error.code === "PROVIDER_RATE_LIMITED") {
      if (
        !infinite &&
        this.providerRateLimitRetryAttempt >=
        PROVIDER_RATE_LIMIT_MAX_RETRIES
      ) {
        return undefined;
      }
      const attempt = ++this.providerRateLimitRetryAttempt;
      this.activeProviderRetryAttempt = attempt;
      return attempt;
    }

    // Request setup and stream delivery share this counter. An upstream
    // gateway that fails before headers on one attempt and mid-stream on the
    // next must not multiply the budget or reset it by changing phase.
    void phase;
    if (!isTransientProviderRetryCode(error.code)) return undefined;
    if (
      !infinite &&
      this.providerTransientRetryAttempt >= PROVIDER_TRANSIENT_MAX_RETRIES
    ) {
      return undefined;
    }
    const attempt = ++this.providerTransientRetryAttempt;
    this.activeProviderRetryAttempt = attempt;
    return attempt;
  }

  private providerErrorWithDiagnostics(
    error: ReturnType<typeof classifyAgentError>,
    phase: "request" | "stream",
    providerWaitMs?: number,
    streamMs?: number,
  ): ReturnType<typeof classifyAgentError> {
    // Local preparation never reached the provider: keep its phase and cause
    // instead of attaching stale HTTP status or a synthetic stream phase.
    if (error.details?.origin === "local") return error;
    const explained = withProviderFetchFailure(error, this.providerFetchFailure);
    const existingDetails = explained.details ?? {};
    const retryAttempt = error.code === "PROVIDER_RATE_LIMITED"
      ? this.providerRateLimitRetryAttempt
      : isTransientProviderRetryCode(error.code) ? this.providerTransientRetryAttempt : 0;
    // A capture exists only for an attempt that rejected before any response, so
    // it is also the honest phase: whatever the message lifecycle that surfaced
    // the failure looks like, this request never reached the provider, and
    // pi-agent-core's synthetic `message_start` must not read as a started
    // stream (issue #234).
    const captured =
      this.providerFetchFailure !== undefined &&
      explainsProviderFetchFailure(error.code)
        ? this.providerFetchFailure
        : undefined;
    return {
      ...explained,
      details: {
        ...existingDetails,
        phase: captured ? "request" : phase,
        // Correlation for a failure that produced no response to inspect: how
        // much context and how many bytes the attempt carried, and which
        // compaction generation the session was on (issue #234). Counts, flags
        // and sizes only — never message content.
        ...(this.providerRequestMessages !== undefined
          ? { requestMessages: this.providerRequestMessages }
          : {}),
        ...(this.providerRequestBytes !== undefined
          ? { requestBytes: this.providerRequestBytes }
          : {}),
        ...(this.activeCompaction
          ? {
              compactionGeneration: checkpointGeneration(
                this.activeCompaction.details,
              ),
            }
          : {}),
        ...(providerWaitMs !== undefined ? { providerWaitMs } : {}),
        ...(streamMs !== undefined ? { streamMs } : {}),
        ...(this.providerResponseStatus !== undefined &&
        existingDetails.providerStatus === undefined
          ? { providerStatus: this.providerResponseStatus }
          : {}),
        ...(retryAttempt > 0 ? { retryAttempt } : {}),
      },
    };
  }

  /**
   * Rebuild the shared provider transport once the same origin has failed
   * repeatedly without ever answering (issue #234).
   *
   * A rejection that produced no response is the only transport event that says
   * the connection itself never worked, so `createProviderTransportHealth`
   * counts them per origin and asks for a rebuild after the second one. The
   * rebuild swaps a dispatcher every session shares, which is safe precisely
   * because the swap is not a teardown: undici resolves the global dispatcher per
   * dispatch, in-flight requests keep finishing on the pool they started on, and
   * the replaced pool is closed gracefully by its owner in `node-proxy.ts`. A
   * process-wide throttle there bounds how often any session can spend that cost,
   * and the capture is reported either way, so a rebuild that does not help
   * still leaves an accurate record.
   */
  private recoverProviderTransport(failure: ProviderFetchFailure): void {
    if (!this.providerTransportHealth.observeFailure(failure)) return;
    const result = rebuildNodeNetworkTransport();
    process.stderr.write(
      `[agent-runtime] provider transport ${
        result.rebuilt ? "rebuilt after" : "rebuild skipped within throttling for"
      } a ${failure.category} failure (session=${this.sessionId} route=${result.route})\n`,
    );
  }

  private clearMutationRecovery(owner: string): void {
    const prefix = `${owner}\0`;
    for (const key of this.mutationFailureCounts.keys()) {
      if (key.startsWith(prefix)) this.mutationFailureCounts.delete(key);
    }
    for (const key of this.mutationRecoveryGraces) {
      if (key.startsWith(prefix)) this.mutationRecoveryGraces.delete(key);
    }
  }

  /**
   * Clear the per-run recovery state that every entry point driving the agent
   * loop must start from. Each recovery arms itself mid-run by setting a
   * `pending*` flag and suppressing that run's end events; a flag left behind
   * suppresses the *next* run's `turn_end` and `agent_end` instead, so the
   * following turn ends invisibly even though nothing went wrong in it.
   */
  private resetRunRecoveryState(): void {
                this.pendingProviderRetry = undefined;
    this.providerTransientRetryAttempt = 0;
    this.providerRateLimitRetryAttempt = 0;
    this.providerRetryHeaders = undefined;
    this.providerFetchFailure = undefined;
    this.providerTransportHealth.reset();
    this.activeProviderRetryAttempt = 0;
    this.providerRetryInProgress = false;
    this.suppressProviderRetryRunEnd = false;
    this.pendingSilentTurnRerun = false;
    this.silentTurnRerunAttempted = false;
    this.allowSilentCompletion = false;
    this.silentTurnRerunInProgress = false;
    this.suppressSilentTurnRunEnd = false;
    this.pendingProgressTurnRerun = false;
    this.progressTurnRerunAttempted = false;
    this.progressTurnRerunInProgress = false;
    this.suppressProgressTurnRunEnd = false;
    this.providerRetryAbort?.abort();
    this.providerRetryAbort = undefined;
    // A fresh run starts a fresh handoff identity: an attempt from the
    // previous run may not install into this one. The runner itself is
    // session-scoped and keeps its budgets/fingerprint across runs.
    this.mainHandoffRunner.cancel();
    this.mainHandoffAttemptEpoch += 1;
    this.clearMutationRecovery("parent");
    this.pendingMutationTermination = undefined;
    this.turnHadError = false;
    this.finalityCandidate = undefined;
  }

  private async retryPendingProviderFailure(): Promise<void> {
    if (!this.pendingProviderRetry) return;
    const retryError = this.pendingProviderRetry;
    // Fall back to the budget the error actually draws from. Hardcoding 1 here
    // under-reported `retryAttempt` once non-429 failures gained a multi-attempt
    // budget, so a third 502 was diagnosed as if it were the first.
    const retryAttempt =
      this.activeProviderRetryAttempt ||
      (retryError.code === "PROVIDER_RATE_LIMITED"
        ? this.providerRateLimitRetryAttempt
        : this.providerTransientRetryAttempt || 1);
    this.activeProviderRetryAttempt = retryAttempt;
    this.pendingProviderRetry = undefined;

    const messages = [...this.agent.state.messages];
    if (messages.at(-1)?.role !== "assistant") {
      throw new Error("Cannot retry a provider stream without its failed assistant message");
    }
    // A failed stream can be represented by more than one trailing assistant
    // message after a tool round. Remove the whole failed suffix before
    // continuing; pi-agent-core rejects any assistant-terminated transcript.
    while (messages.at(-1)?.role === "assistant") messages.pop();
    this.setAgentMessages(messages);

    this.providerRetryInProgress = true;
    this.requestStartedAt = Date.now();
    this.providerRetryAbort = new AbortController();
    try {
      const delayMs =
        retryError.code === "PROVIDER_RATE_LIMITED"
          ? providerRateLimitDelayMs(
              retryAttempt || this.providerRateLimitRetryAttempt,
              this.providerRetryHeaders,
            )
          : // The same 1s/2s/4s/8s schedule as a setup retry, so a fault that
            // moves between phases keeps one predictable rhythm. A
            // server-stated delay still wins outright.
            providerSetupRetryDelayMs(
              retryAttempt,
              undefined,
              this.providerRetryHeaders,
            );
      this.setAgentActivity({
        phase: "retrying",
        since: Date.now(),
        attempt: retryAttempt,
        ...(this.infiniteProviderRetry ? { infinite: true } : {}),
        retryDelayMs: delayMs,
        error: this.retryActivityError(retryError),
      });
      await delayWithAbort(delayMs, this.providerRetryAbort.signal);
      if (this.disposed) throw new Error("runtime disposed");
      // The failed attempt has already finished. Only its lifecycle events
      // are suppressed; the retry must close the visible run normally.
      this.suppressProviderRetryRunEnd = false;
      await this.agent.continue();
      await this.waitForIdleAndSteering();
    } finally {
      this.providerRetryAbort = undefined;
      this.activeProviderRetryAttempt = 0;
      this.providerRetryInProgress = false;
      this.suppressProviderRetryRunEnd = false;
    }
  }

  /**
   * Re-run the request that came back silent, once, with SILENT_TURN_NUDGE
   * appended. The nudge goes on `agent.state.systemPrompt` rather than through
   * `prepareNextTurn`, because that hook only shapes turns inside a live run
   * and this run has already ended; `continue()` rebuilds its context from
   * state. It is restored afterwards unless a path-scoped instruction reload
   * rewrote the prompt in the meantime — that rebuild is newer, so it wins.
   */
  private async rerunSilentTurn(): Promise<void> {
    if (!this.pendingSilentTurnRerun) return;
    this.pendingSilentTurnRerun = false;
    this.suppressSilentTurnRunEnd = false;

    // agentLoopContinue refuses a transcript ending in an assistant message,
    // and this one carries nothing worth resending anyway.
    const messages = removeTrailingAssistantMessages(this.agent.state.messages);
    this.setAgentMessages(messages);

    const promptBefore = this.agentSystemPromptContent();
    const promptWithNudge = `${promptBefore}\n\n${SILENT_TURN_NUDGE}`;
    this.setAgentSystemPrompt(promptWithNudge);
    this.silentTurnRerunInProgress = true;
    this.requestStartedAt = Date.now();
    this.setAgentActivity({ phase: "recovering", since: Date.now() });
    try {
      if (this.disposed) throw new Error("runtime disposed");
      await this.agent.continue();
      await this.waitForIdleAndSteering();
    } finally {
      if (this.agentSystemPromptContent() === promptWithNudge) {
        this.setAgentSystemPrompt(promptBefore);
      }
      this.applyPendingResumablePrompt();
      this.silentTurnRerunInProgress = false;
      this.suppressSilentTurnRunEnd = false;
    }
  }

  /**
   * Run whatever recovery the finished loop armed for itself. Overflow, a
   * retriable provider stream failure, a silent turn, and an autonomous
   * progress-only turn all suppress their run's `turn_end` / `agent_end`
   * inside `message_end` and leave a `pending*` flag for the caller to act on
   * once the loop is idle. An entry point that skips this leaves the run with
   * no end events, no error, and no recovery — the turn simply stops, which is
   * exactly how an approved plan execution used to die on a silent turn.
   *
   * Returns false when overflow recovery could not create a checkpoint and the
   * caller must stop; the error event is already emitted.
   */
  private async runPendingRecoveries(): Promise<boolean> {
    while (
      this.pendingProviderRetry ||
      this.pendingSilentTurnRerun ||
      this.pendingProgressTurnRerun
    ) {
      if (this.pendingProviderRetry) {
        await this.retryPendingProviderFailure();
        continue;
      }
      if (this.pendingSilentTurnRerun) {
        await this.rerunSilentTurn();
        continue;
      }
      await this.rerunProgressOnlyTurn();
    }
    return true;
  }

  /**
   * Continue once after an autonomous progress-only assistant message
   * (text, no toolCall). Mirrors `rerunSilentTurn` but keeps the visible
   * text and only appends PROGRESS_TURN_NUDGE (#43).
   */
  private async rerunProgressOnlyTurn(): Promise<void> {
    if (!this.pendingProgressTurnRerun) return;
    this.pendingProgressTurnRerun = false;
    this.suppressProgressTurnRunEnd = false;

    // pi-agent-core refuses `continue()` when the transcript ends in an
    // assistant message. The progress text is already visible in the reused
    // bubble, so it must not be sent back as model context.
    const messages = removeTrailingAssistantMessages(this.agent.state.messages);
    this.setAgentMessages(messages);

    const promptBefore = this.agentSystemPromptContent();
    const promptWithNudge = `${promptBefore}\n\n${PROGRESS_TURN_NUDGE}`;
    this.setAgentSystemPrompt(promptWithNudge);
    this.progressTurnRerunInProgress = true;
    this.requestStartedAt = Date.now();
    this.setAgentActivity({ phase: "recovering", since: Date.now() });
    try {
      if (this.disposed) throw new Error("runtime disposed");
      this.suppressProgressTurnRunEnd = false;
      await this.agent.continue();
      await this.waitForIdleAndSteering();
    } finally {
      if (this.agentSystemPromptContent() === promptWithNudge) {
        this.setAgentSystemPrompt(promptBefore);
      }
      this.applyPendingResumablePrompt();
      this.progressTurnRerunInProgress = false;
      this.suppressProgressTurnRunEnd = false;
    }
  }

  private cleanupActiveToolProgress(): void {
    for (const cleanup of [...this.activeToolProgressCleanups]) cleanup(false);
    this.activeToolProgressCleanups.clear();
  }

  /**
   * Accepted for launch-payload compatibility and ignored: automatic/manual
   * summary compaction is retired, so persisted settings can neither disable
   * nor re-enable a guard that no longer exists (ADR 0355).
   */
  setCompactionSettings(_settings?: ContextCompactionSettings): void {}

  /**
   * Replace the session's configured wake base and re-evaluate in-flight
   * waits against it. The session base exclusively owns wait timing, so a
   * live change governs every in-flight `TaskWait`, `TaskList`, and idle wait.
   */
  setSubagentWakeup(input?: SubagentWakeupSettings | null): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.sessionWakeup = normalizeSubagentWakeupSettings(input ?? undefined);
    this.programCoordinator().handleSelectedWakeUpdate();
    this.wakeWaiters.notify();
  }

  /**
   * Replace the session's delegate self-handoff trigger. Delegates spawned
   * after this call inherit it; runs already in flight keep the trigger they
   * started with, so a settings save never rewrites the rules of a context
   * operation half-way through.
   */
  setSubagentSelfHandoff(input?: SubagentSelfHandoffSettings | null): void {
    if (this.disposed) throw new Error("runtime disposed");
    this.sessionSelfHandoff = normalizeSubagentSelfHandoffSettings(input ?? undefined);
  }

  private programCoordinator(): ReturnType<typeof createDelegationCoordinator> {
    this.delegationCoordinator ??= createDelegationCoordinator({
      getSelectedWake: () => this.sessionWakeup,
      getRecords: (query) => this.recordsForProgramWait(query) as CoordinatorRecord[],
    });
    return this.delegationCoordinator;
  }

  private contextBudget(messages: AgentMessage[]): ContextBudget {
    const budget = contextBudgetFor(this.model, messages);
    // Calibration learns from message usage; the output-cap estimator adds the
    // active system prompt and tool schemas that the provider also receives.
    // Taking the larger full-request estimate avoids double-counting overhead
    // once unanchored calibration has learned it, while keeping that overhead as
    // a hard floor before the first usable sample.
    const calibratedMessageTokens = this.contextCalibration.correct(
      estimateContextTokens(messages, this.model),
    );
    // The request floor must price the system journal the way THIS model's
    // preparation sends it: folded once, or every delta mid-conversation.
    // When the transcript carries system rows, the estimator reads them
    // raw (its folded/mid branches own that semantics, compat-resolved
    // centrally); only a transcript without any system row falls back to
    // the live prompt string + declared tools as the once-only overhead.
    const hasSystemRow = messages.some((message) => message.role === "system");
    const requestTokens = estimateOutputCapInputTokens(
      hasSystemRow
        ? {
            messages: messages.filter(
              (message): message is Extract<AgentMessage, { content: unknown }> =>
                "content" in message,
            ),
          }
        : {
            messages: messages.filter(
              (message): message is Extract<AgentMessage, { content: unknown }> =>
                message.role !== "system" && "content" in message,
            ),
            ...(typeof this.agent.state.systemPrompt === "string"
              ? { systemPrompt: this.agent.state.systemPrompt }
              : {}),
            tools: this.declaredTools(),
          },
      this.model,
    );
    return {
      ...budget,
      tokens: Math.max(calibratedMessageTokens, requestTokens),
    };
  }

  /**
   * Fold one provider report into the estimate calibration.
   *
   * Only a completed, non-aborted response is a measurement: a failed stream
   * never carried the request, and counting one would teach the estimator from
   * a request the provider rejected. The pair is recorded against the estimate
   * parked by `streamFn`, which describes the same context.
   *
   * The measured value is the request side only (`input + cacheRead +
   * cacheWrite`): the response's own output is not in the projection the parked
   * estimate described, and it becomes part of the *next* request's anchor.
   */
  private recordContextCalibration(
    usage: MessageUsage | undefined,
    unusable: boolean,
  ): void {
    const estimate = this.inFlightContextEstimate;
    this.inFlightContextEstimate = undefined;
    if (!estimate || unusable || !usage) return;
    const realRequestTokens =
      usage.inputTokens +
      (usage.cacheReadTokens ?? 0) +
      (usage.cacheWriteTokens ?? 0);
    if (realRequestTokens <= 0) return;
    const anchored =
      estimate.lastUsageIndex !== null && estimate.usageTokens > 0;
    if (anchored) {
      this.contextCalibration.recordAnchored(
        estimate.usageTokens,
        estimate.trailingTokens,
        realRequestTokens,
      );
    } else {
      this.contextCalibration.recordUnanchored(
        Math.max(0, Math.round(estimate.tokens)),
        realRequestTokens,
      );
    }
  }

  private contextExceedsHardLimit(
    additionalMessages: AgentMessage[] = [],
  ): boolean {
    const context = this.liveSessionContext();
    const messages = [...context.messages, ...additionalMessages];
    const budget = this.contextBudget(messages);
    return budget.tokens >= budget.hardLimit;
  }

  /**
   * User messages in `messages` whose pending-steering registration the
   * loop will still deliver as a queued copy after this boundary.
   *
   * A steering accepted while a request was in flight reaches the durable
   * transcript through its acceptance echo, so a boundary that rebuilds
   * the context from the transcript (a manual rebuild drain, a handoff
   * install) snapshots it BEFORE the loop appends its queued copy — the
   * same user words would otherwise land twice in one request. The match
   * is the absorb boundary's multiset fingerprint (role/timestamp/
   * content): a fresh steer repeating an earlier text carries its own
   * timestamp and is never mistaken for the carried copy. The delivery
   * handler consumes a queued copy found here without re-appending it or
   * leaving it in loop state; its registrations still count as delivered.
   */
  /**
   * Steering registrations a rebuilt snapshot already carries, keyed by
   * the queued message object.
   *
   * A steering accepted while a request was in flight reaches the durable
   * transcript through its acceptance echo under its registration id, so
   * a boundary that rebuilds the context from the transcript (a manual
   * rebuild drain, a handoff install) snapshots it BEFORE the loop
   * appends its queued copy — the same input would otherwise land twice
   * in one request. The match is by origin, never by content: the
   * snapshot is the same input exactly when the checkpoints it installed
   * rendered the registration's own durable row (`carriedRowIds`, fed
   * from each install's captured window and from a rebuild drain's
   * capture), whatever shape (string vs text blocks, bytes vs an
   * `@path` reference) or timestamp the loop's queued copy carries. A
   * fresh steer repeating an earlier text under a new id is a distinct
   * input: no installed snapshot rendered its row, so it is never
   * marked — even when an older row carries the same words, and even
   * when its image-taking copy is the faithful one a degraded tail
   * projection must not replace.
   *
   * The set is per-boundary: captured at snapshot time, consumed by
   * `transformContext` for the request that follows, and scoped to the
   * run by `retainPendingSteering`. Objects enter it only from that
   * boundary's own snapshot, so nothing accumulates across rebuilds and
   * a stale mark can never suppress a later steer.
   */
  private carriedSteering = new Set<AgentMessage>();
  // Registration ids the loop has delivered this run, keyed by the
  // delivered message object. A boundary that runs after delivery (a
  // handoff install at the request hook) finds its registration already
  // confirmed out of the run's lifecycle, so the pending lifecycle alone
  // cannot name the queued copy then; this map can. Scoped to the run:
  // cleared by `retainPendingSteering` wherever the lifecycle clears
  // unconsumed input, so a delivered object is only ever a candidate at
  // boundaries of its own run.
  private deliveredSteering = new Map<AgentMessage, string>();
  // Durable row ids the installed snapshots of this run have rendered
  // (a handoff install's captured window, a rebuild drain's capture).
  // Provenance for `rememberCarriedSteering`: a registration is carried
  // exactly when its own row id is in here. Scoped to the run like the
  // maps above; a fresh run re-derives it from its own installs, and a
  // row rendered by a previous run's checkpoint reaches this run's
  // boundary proof through that checkpoint's tail, never by id match.
  private carriedRowIds = new Set<string>();

  private rememberCarriedSteering(): void {
    if (!this.activeSteerLifecycle?.hasPending() && this.deliveredSteering.size === 0) return;
    for (const [message, pending] of this.activeSteerLifecycle?.entries() ?? []) {
      if (this.carriedRowIds.has(pending.id)) this.carriedSteering.add(message);
    }
    for (const [message, id] of this.deliveredSteering) {
      if (this.carriedRowIds.has(id)) this.carriedSteering.add(message);
    }
  }

  private rebuiltAgentContext(): AgentContext {
    const messages = this.liveSessionContext().messages;
    const tools = this.declaredTools();
    this.setAgentMessages(messages);
    this.setAgentTools(tools);
    this.rememberCarriedSteering();
    return {
      // The loop owns its context array. pi appends every streamed assistant
      // message and every tool result to the context it was handed, and its own
      // `message_end` listener appends the same message object to
      // `state.messages`; handing over the live array makes both land in one
      // array, so every message of a run's later iterations is stored twice.
      // The next turn is then built from that array, and the duplicate of an
      // assistant message that carries text plus a tool call survives the
      // request guard as a text-only clone sitting between the call and the
      // result answering it. pi-ai then closes the still-pending call with a
      // synthesized "No result provided" output next to the real one — two
      // outputs for one call id, which the provider rejects (D620).
      // `createContextSnapshot()` copies for the same reason.
      messages: [...this.agent.state.messages],
      tools,
      systemPrompt: this.agent.state.systemPrompt,
    } as AgentContext;
  }

  /**
   * Shape the next in-run assistant turn. pi 0.84.4+ calls this only after
   * `shouldStopAfterTurn` and queued-message checks decide the loop will start
   * another assistant turn, including between a tool batch and the follow-up
   * model request. A new user prompt reaches the same hard-limit guard in
   * `prompt()`, because that first turn does not go through this hook.
   */
  private async prepareNextTurn(
    turn: PrepareNextTurnContext,
    signal?: AbortSignal,
  ): Promise<AgentLoopTurnUpdate> {
    return this.extensionContext(await this.prepareNextTurnWithoutExtensions(turn, signal));
  }

  private async prepareNextTurnWithoutExtensions(
    turn: PrepareNextTurnContext,
    signal?: AbortSignal,
  ): Promise<AgentLoopTurnUpdate> {
    // The one boundary owner, before the extension context hook: a queued
    // manual operation drains first, then the runtime-owned handoff runs
    // its attempt, so the rebuilt context is what the next provider request
    // is shaped from. Below the true hard limit the turn simply continues;
    // at the limit it stops with an actionable error (the handoff attempt
    // itself sends nothing there). Extensions transform that request
    // context afterwards and cannot cancel an installed checkpoint, exactly
    // as with a manual rebuild.
    await this.advanceMainContextAtBoundary(this.liveSessionContext().messages, {
      manualFailureBoundary: "next model request",
      signal,
    });
    const context = this.rebuiltAgentContext();
    const budget = this.contextBudget(context.messages);
    if (budget.tokens >= budget.hardLimit) {
      throw new Error(`CONTEXT_TOO_LARGE: ${CONTEXT_TOO_LARGE_MESSAGE}`);
    }
    return { context };
  }

  /**
   * Request a deterministic rebuild of this session's model context, optionally
   * naming the projection.
   *
   * The reply reports acceptance only; the queue installs the checkpoint at
   * the next safe boundary and reports progress with `strategy: "task_flow"`.
   * An omitted mode is the default task-flow projection, so every caller
   * written before the mode existed keeps the behavior it requested. An
   * anchor names the last message projected (inclusive); everything raw
   * after it stays behind the installed boundary.
   */
  async requestTaskFlowRebuild(
    mode?: ContextRebuildMode,
    anchorMessageId?: string,
  ): Promise<boolean> {
    // One owner for every timing: the lifecycle queues while busy and, when
    // idle, runs its transaction immediately — capturing the durable line
    // once (so an idle rebuild projects the same compact `@path` traces a
    // busy queued rebuild reads) and falling back to its synchronous live
    // snapshot only when the host cannot serve that read.
    return this.contextCheckpoints.request("rebuild", mode, anchorMessageId);
  }

  /**
   * Retained name for the same operation: a caller that only ever rebuilt task
   * flow keeps working, and it accepts a mode when the caller names one.
   */
  async rebuildContext(
    mode?: ContextRebuildMode,
    anchorMessageId?: string,
  ): Promise<boolean> {
    return this.requestTaskFlowRebuild(mode, anchorMessageId);
  }

  /**
   * Undo the current task-flow rebuild.
   *
   * The inverse checkpoint reinstalls the latest real compaction's own view plus
   * every raw message after it — never an earlier rebuild, because there is only
   * one rebuild line. `strategy: "context_restore"` reports the operation, and
   * the reply again means accepted, not applied.
   */
  async undoContextRebuild(): Promise<boolean> {
    return this.contextCheckpoints.request("undo");
  }

  /**
   * Drain the queued manual operation through its one lifecycle transaction
   * and return the typed outcome. An install records exactly the durable
   * user rows its retained tail rendered as carried-steering provenance —
   * a queued copy of one of those rows is a duplicate at the next request,
   * and a row the transaction did not render (outside its window, past its
   * anchor, or dropped by its projection) is not.
   */
  private async drainPendingContextOperation(): Promise<ContextCheckpointTransactionOutcome> {
    const outcome = await this.contextCheckpoints.drainIfPending();
    if (outcome.kind === "installed") {
      for (const id of outcome.renderedUserRowIds) this.carriedRowIds.add(id);
    }
    return outcome;
  }

  /** Whether a queued manual operation installed at this drain. */
  private async applyPendingContextOperation(): Promise<boolean> {
    return (await this.drainPendingContextOperation()).kind === "installed";
  }

  /**
   * The one boundary owner for every main-context mutation.
   *
   * Manual priority is structural, not per-caller choice: a queued manual
   * operation (rebuild or undo) drains through its lifecycle transaction
   * before any automatic handoff work at this boundary, at every boundary
   * alike — `prepareRequest`, `prepareNextTurn`, and the terminal
   * `agent_end`. A queued undo that fails to install keeps that priority:
   * the handoff does not advance over it at this boundary. A failed queued
   * rebuild is reported by the lifecycle itself; at a provider-request
   * boundary (`manualFailureBoundary`) a context still at the hard limit
   * stops with the actionable error, exactly as the manual drain always
   * has. The terminal boundary never throws for a manual failure.
   *
   * Only after the manual queue drains does the main handoff advance: one
   * runtime-owned attempt at this boundary (deferred while steering is
   * pending, except at the terminal boundary). Returns whether the
   * boundary replaced the live context and whether the handoff itself
   * installed, so each caller switches its context view exactly as before.
   */
  private async advanceMainContextAtBoundary(
    messages: AgentMessage[],
    options: {
      terminal?: boolean;
      manualFailureBoundary?: string;
      /** Terminal gate the caller computed; request boundaries leave it on. */
      handoffEnabled?: boolean;
      /** Loop signal for the isolated summary request, when the boundary has one. */
      signal?: AbortSignal;
    } = {},
  ): Promise<{ contextReplaced: boolean; handoffInstalled: boolean }> {
    const queuedBefore = this.contextCheckpoints.queuedOperation;
    const drained = await this.drainPendingContextOperation();
    let contextReplaced = drained.kind === "installed";
    if (drained.kind === "failed" && options.manualFailureBoundary) {
      const rebuilt = this.contextBudget(this.liveSessionContext().messages);
      if (rebuilt.tokens >= rebuilt.hardLimit) {
        throw new Error(
          `CONTEXT_TOO_LARGE: a queued context rebuild could not create a checkpoint before the ${options.manualFailureBoundary}. ${CONTEXT_TOO_LARGE_MESSAGE}`,
        );
      }
    }
    if (drained.kind === "failed" && queuedBefore === "undo") {
      return { contextReplaced, handoffInstalled: false };
    }
    let handoffInstalled = false;
    if (this.sessionMainSelfHandoff.kind !== "off" && options.handoffEnabled !== false) {
      // A manual install at this drain replaced the live context: the
      // caller's `messages` snapshot predates it (callers read the live
      // context before entering the boundary). Re-read so the handoff
      // decision, occupancy/fingerprint, and summary input all phrase
      // against the projection that is actually live now -- never the
      // stale pre-drain view. No drain install -> the caller's view is
      // current and is kept as-is.
      const handoffMessages =
        drained.kind === "installed" ? this.liveSessionContext().messages : messages;
      handoffInstalled = await this.advanceMainSelfHandoff(handoffMessages, options.signal);
    }
    if (handoffInstalled) contextReplaced = true;
    return { contextReplaced, handoffInstalled };
  }


  /**
   * Advance the runtime-owned main-session handoff at one safe boundary:
   * when the measured occupancy crosses the resolved trigger, the shared
   * runner sends one isolated no-tool summary on the current model and
   * installs it through the checkpoint transaction below.
   *
   * The trigger arithmetic is shared, not forked:
   * `mainSelfHandoffThresholdTokens` resolves the configured kind (tokens,
   * or percent of the full active model window) to the token threshold for
   * the model adopted at this boundary, and the runner drives the shared
   * protocol counters exactly as a delegate boundary does. Returns true
   * only when a checkpoint was installed, so request hooks rebuild their
   * context view from the new projection.
   *
   * Manual-queue priority is owned one level up by
   * `advanceMainContextAtBoundary`, which drains the manual queue before
   * this advance runs; the queued-undo guard below stays as a belt so this
   * method alone never overwrites one either. Pending steering defers the
   * attempt to after that input lands, so the summary and projection never
   * race ahead of a direction the user already sent.
   */
  private async advanceMainSelfHandoff(
    messages: AgentMessage[],
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (this.sessionMainSelfHandoff.kind === "off") return false;
    if (this.contextCheckpoints.queuedOperation === "undo") return false;
    // Pending steering defers the attempt until that input has landed, so
    // the summary/projection never races ahead of a direction the user
    // already sent. (The terminal boundary defers too: its callers gate on
    // steering before `agent_end` processing, and a steered continuation
    // re-enters through the request boundary with the input included.)
    if (this.activeSteerLifecycle?.hasPending()) return false;
    const threshold = mainSelfHandoffThresholdTokens(
      this.sessionMainSelfHandoff,
      this.model,
    );
    if (threshold === null) return false;
    const budget = this.contextBudget(messages);
    // Trigger evidence anchor (narrow seam): the latest real provider
    // usage participating in this decision's estimate, read once here.
    // `budget.tokens` already consumed the same estimator inside
    // `contextBudget`; this second read only surfaces its raw anchor
    // (`usageTokens` when a last-usage anchor exists), never widening
    // `ContextBudget`. Absent when there is no anchor. The value is
    // frozen into the snapshot; the runner freezes it again per operation.
    const triggerEstimate = estimateContextTokens(messages, this.model);
    const latestMeasuredContextTokens =
      triggerEstimate.lastUsageIndex !== null && triggerEstimate.usageTokens > 0
        ? triggerEstimate.usageTokens
        : undefined;
    const snapshot: SubagentHandoffSnapshot = {
      contextTokens: budget.tokens,
      ...(latestMeasuredContextTokens !== undefined
        ? { latestMeasuredContextTokens }
        : {}),
      segmentElapsedMs: Math.max(
        0,
        Date.now() - this.mainHandoffState.segmentStartedAt,
      ),
      toolCalls: this.mainHandoffState.toolCalls,
      turns: this.mainHandoffState.turns,
    };
    // Freshness identity for this attempt: the launch-captured threshold
    // settings, the adopted model binding, and the turn epoch. A steer
    // adopting a new binding, an abort/dispose/run-reset bumping the epoch,
    // or a settings change retiring the runtime (matches()) all make the
    // attempt stale -- the runner discards its summary and installs
    // nothing. The summary request itself goes to the model adopted HERE:
    // the same provider/model the next conversational request will use,
    // through `withCompactionRequestHeaders` on the live collection (so an
    // extension agent's models work too), with usage emitted exactly once
    // and never fed to context calibration.
    const epoch = this.mainHandoffAttemptEpoch;
    const identity = safeJson({
      settings: this.sessionMainSelfHandoff,
      providerId: this.provider.id,
      modelId: this.model.id,
      api: this.model.api,
      baseUrl: this.model.baseUrl ?? null,
      contextWindow: this.model.contextWindow,
      epoch,
    });
    // External arrivals after this snapshot -- steering admitted, or a
    // manual rebuild/undo queued -- invalidate this attempt's frozen
    // boundary exactly like a model-binding change: the runner's
    // freshness probe settles them as stale-identity, uncharged, so
    // legitimate user input during a summary can never spend the
    // consecutive-failure budget and lock the segment out of handoff.
    // (Both were empty when the attempt was admitted -- the guards above
    // -- so any growth since the snapshot is an arrival, never a
    // pre-existing queue miscounted as one.)
    const pendingSteeringAtAttempt = this.activeSteerLifecycle?.size ?? 0;
    const queuedOperationAtAttempt = this.contextCheckpoints.queuedOperation;
    const externallyInvalidated = (): boolean =>
      (this.activeSteerLifecycle?.size ?? 0) > pendingSteeringAtAttempt ||
      this.contextCheckpoints.queuedOperation !== queuedOperationAtAttempt;
    const isCurrent = (): boolean =>
      !externallyInvalidated() &&
      this.mainHandoffAttemptEpoch === epoch &&
      safeJson({
        settings: this.sessionMainSelfHandoff,
        providerId: this.provider.id,
        modelId: this.model.id,
        api: this.model.api,
        baseUrl: this.model.baseUrl ?? null,
        contextWindow: this.model.contextWindow,
        epoch: this.mainHandoffAttemptEpoch,
      }) === identity;
    const turnId = this.turnId;
    // One frozen durable capture phrases both halves of this attempt: the
    // isolated summary below is generated from `capture.messages`, and the
    // install callback files the checkpoint at `capture`'s own boundary.
    // The shared trigger decision runs first, exactly as the runner runs
    // it, so a boundary the runner would wait on (below threshold,
    // awaiting submission, failure/no-progress budgets spent) never pays
    // for a durable read; a capture that cannot be taken sends no summary
    // and installs nothing -- phrasing a summary against the live line and
    // filing it against a later read is the unseen-history defect the
    // compaction-source invariant exists to prevent. Rows appended after
    // the capture stay outside the checkpoint boundary and re-enter through
    // the live transcript at the next boundary.
    const settings = normalizeSubagentSelfHandoffSettings({
      kind: "context-tokens",
      value: threshold,
    });
    const decision = decideSubagentHandoff({
      settings,
      state: this.mainHandoffState,
      snapshot,
    });
    if (decision.action !== "request") {
      clearSelfHandoffRequest(this.mainHandoffState);
      return false;
    }
    const captured = await this.captureCompactionInput("summary");
    if (!captured.ok) return false;
    const capture = captured.capture;
    const installCaptured = await this.compactionInstallCapture(capture);
    if (!installCaptured.ok) return false;
    const installCapture = installCaptured.capture;
    const delegationSnapshot = this.delegationHandoffSnapshotFor();
    const outcome = await this.mainHandoffRunner.attemptHandoff({
      settings,
      state: this.mainHandoffState,
      snapshot,
      messages: capture.messages,
      models: withCompactionRequestHeaders(
        this.models,
        this.provider,
        this.sessionId,
        (usage) => this.emit({ type: "usage", usage }, turnId),
      ),
      model: this.model,
      thinkingLevel: agentThinkingLevel(this.thinkingLevel),
      reserveTokens: budget.requestHeadroom,
      // Guard-only full occupancy (same measure as the snapshot's):
      // the helper prefers the snapshot value; this keeps the main
      // owner explicit and always measurable.
      measuredContextTokens: budget.tokens,
      ...(delegationSnapshot.length ? { delegationSnapshot } : {}),
      ...(this.handoffRetryDelayMs
        ? { retryDelayMs: this.handoffRetryDelayMs }
        : {}),
      owner: "main",
      onActivity: (status) => this.emit({ type: "handoff_activity", status }, turnId),
      hardLimit: budget.hardLimit,
      summaryInputLimit: compactionSummaryInputLimit({
        hardLimit: budget.hardLimit,
        requestHeadroom: budget.requestHeadroom,
        modelMaxTokens: this.model.maxTokens > 0 ? this.model.maxTokens : undefined,
      }),
      signal,
      isCurrent,
      fingerprint: JSON.stringify({
        messages: messages.length,
        tokens: budget.tokens,
        threshold,
        model: `${this.provider.id}/${this.model.id}`,
      }),
      install: async ({ payload, generation, startedAt, attempts, maxAttempts, triggerEvidence }) =>
        this.installMainHandoffNow(payload, generation, installCapture, {
          startedAt,
          attempts,
          maxAttempts,
          ...(triggerEvidence ? { triggerEvidence } : {}),
        }),
    });
    return outcome.kind === "installed";
  }

  /**
   * Install one validated runtime handoff through the lifecycle's one
   * main-context transaction: system + a message-flow projection of the raw
   * transcript after the latest real compaction + the boundary notice +
   * exactly the latest injection, persisted durable-before-install. The
   * caller is the boundary owner, which has already drained any queued
   * manual operation.
   *
   * A failure is soft: nothing was installed, the run continues on the
   * context it had, and the runner's identical-boundary fingerprint keeps a
   * persistently failing host from spinning installs. The checkpoint
   * records generation identity only -- the injection body lives solely in
   * the retained tail, its one authority. The shared protocol settles in
   * the runner after this install reports, with the no-progress outcome
   * measured on the context just installed (returned as occupancy).
   */
  private async installMainHandoffNow(
    payload: MainHandoffPayload,
    generation: number,
    capture: CompactionCapture,
    activity?: {
      startedAt: number;
      attempts: number;
      maxAttempts: number;
      triggerEvidence?: RuntimeHandoffTriggerEvidence;
    },
  ): Promise<RuntimeHandoffInstallResult> {
    // Manual priority and steering priority at install time are belt
    // guards behind the attempt's freshness probe: an operation queued,
    // or steering admitted, while the isolated summary was in flight
    // already settled the attempt as stale-identity there (uncharged),
    // so this callback is not reached for it. Reaching here means nothing
    // external arrived; these checks stay as the last line before the
    // durable commit, refusing soft rather than ever installing over a
    // queued manual operation or ahead of admitted steering.
    if (this.contextCheckpoints.queuedOperation !== undefined) return false;
    if (this.activeSteerLifecycle?.hasPending()) return false;
    const injectionText = renderMainHandoffSummary({ payload, generation });
    // The install phrases against the attempt's own frozen capture -- the
    // same read the summary was generated from -- never a boundary re-read
    // after it. Rows appended since the capture are outside this
    // checkpoint's boundary by construction and stay in the live
    // transcript for the next boundary.
    const outcome = await this.contextCheckpoints.installMainHandoff(
      {
        generation,
        injectionText,
        ...(activity ? { activity } : {}),
      },
      capture,
    );
    if (outcome.kind !== "installed") {
      // Preserve the transaction's OWN typed cancellation: its
      // failed/cancelled outcome means an explicit abort/dispose landed
      // before the commit point and nothing was created or appended.
      // Carry it to the runner as an explicit cancelled install result
      // so the attempt settles cancelled (uncharged, streak unreset)
      // instead of being collapsed into a charged install failure.
      // Every other non-installed outcome (capture/persist/preparation/
      // oversized failures) stays plain `false` -- a genuine failure,
      // even one racing an abort, must never masquerade as cancellation.
      // A disposed runtime reports `disposed` upstream of this same
      // typed outcome (the transaction's isCancelled includes disposal).
      if (outcome.kind === "failed" && outcome.reason === "cancelled") {
        return {
          installed: false,
          reason: this.disposed ? "disposed" : "cancelled",
        };
      }
      return false;
    }
    // Provenance for carried-steering suppression: exactly the durable
    // user rows this install's tail rendered -- never the whole captured
    // window. A steer whose echo had not reached the durable line at
    // capture is not among them and is not suppressed.
    for (const id of outcome.renderedUserRowIds) this.carriedRowIds.add(id);
    return {
      installed: true,
      occupancyAfterInstall: this.contextBudget(
        this.liveSessionContext().messages,
      ).tokens,
    };
  }

  /**
   * A request hook is the last chance to include input the transcript does not
   * hold yet. User rows pi already appended always reached the transcript first
   * through its `message_end` event; anything left here was admitted without
   * that event and must still be part of the checkpoint this boundary installs.
   * Matching is by object identity, so a row already persisted is never
   * replayed twice.
   *
   * The live context also carries the active checkpoint's replayed tail —
   * projected clones of history the checkpoint already covers, the boundary
   * notice, and a main handoff's injected text. None of those are raw input:
   * absorbing them would record the projection as new history, and the next
   * rebuild would project its own frame as source (duplicating users and
   * notices, and persisting the handoff injection as a fake user row). So a
   * user message whose stable fingerprint matches a replayed tail message of
   * the checkpoint chain is skipped here, at the one boundary that decides
   * what becomes raw history. The match is a multiset: a fresh prompt that
   * repeats a tail text is still absorbed once the tail's own copy is
   * accounted for, and its own timestamp keeps it distinct in the transcript.
   */
  private absorbUnpersistedUserInput(messages: readonly AgentMessage[]): void {
    const replayed = new Map<string, number>();
    for (const checkpoint of this.compactionChain) {
      for (const tailMessage of retainedTailForContext(
        checkpoint.retainedTail,
        checkpoint.details,
      ) ?? []) {
        if (tailMessage.role !== "user") continue;
        const key = replayFingerprint(tailMessage);
        replayed.set(key, (replayed.get(key) ?? 0) + 1);
      }
    }
    for (const message of messages) {
      if (message.role !== "user") continue;
      if (this.transcript.hasMessage(message)) continue;
      const key = replayFingerprint(message);
      const replayCount = replayed.get(key) ?? 0;
      if (replayCount > 0) {
        replayed.set(key, replayCount - 1);
        continue;
      }
      const id = this.activeSteerLifecycle?.get(message)?.id ?? randomUUID();
      this.transcript.appendMessage(id, message);
    }
  }

  /**
   * Read the line a checkpoint will cover, before anything awaits.
   *
   * The host answers with the durable rows, the checkpoint chain, and the
   * boundary they were read at. A host that does not serve that read cannot
   * produce a checkpoint: the runtime holds no durable prefix to file it
   * against, and a source-less record would replace history the host has no
   * way to verify. Every other unusable reply is refused the same way, so a
   * checkpoint is only ever written from a snapshot that names its boundary.
   *
   * Nothing here re-reads the boundary after the summary request, and nothing
   * installs a checkpoint from a later read than the one its summary was
   * generated from.
   */
  /**
   * The install-side view of one already-frozen summary capture: the same
   * durable snapshot (one host read, taken before the summary send), built
   * in the compact consumer form a message-flow install projects its tail
   * from -- image bytes dropped for their recorded `@path`, pasted bodies
   * kept as their references -- exactly as the lifecycle's own install
   * capture has always read it. Boundary, source proof, base checkpoint,
   * and ordinal are the summary capture's own, so the checkpoint files at
   * the boundary the summary was phrased against; only the rows' rendered
   * form differs. A capture without a snapshot (a legacy host) has no
   * second form to build and is used as-is.
   */
  private async compactionInstallCapture(
    capture: CompactionCapture,
  ): Promise<CompactionCaptureResult> {
    if (!capture.snapshot) return { ok: true, capture };
    const rebuilt = await captureFromSnapshot(
      capture.snapshot,
      this.transcriptReaders(),
      (record, seq) => this.compactionEntryFor(record, seq),
      {
        consumer: "rebuild",
        attachmentContext: {
          scratchDir: this.scratchDir,
          projectPath: this.remoteWorkspace ? undefined : this.projectPath,
          attachmentsDir: this.attachmentsDir,
        },
      },
    );
    // Same snapshot, same boundary identity by construction -- but never
    // fail open: a failed rebuild of the identical read abandons this
    // attempt (the caller sends no summary and installs nothing) rather
    // than installing the hydrated summary form as a rebuild tail, and
    // never falls back to a fresh durable read or a reused summary.
    return rebuilt;
  }

  private async captureCompactionInput(
    consumer: CompactionCaptureConsumer = "rebuild",
    throughMessageId?: string,
  ): Promise<CompactionCaptureResult> {
    let reply: unknown;
    try {
      reply = await readCompactionSourceSnapshot(
        this.host,
        this.sessionId,
        throughMessageId,
      );
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof Error
            ? error.message
            : "Compaction source could not be read from the host",
        recoverable: false,
      };
    }
    if (reply === undefined) {
      return {
        ok: false,
        message: "This host cannot provide the durable transcript a checkpoint is filed against",
        recoverable: false,
      };
    }
    if (!isCompactionSourceSnapshot(reply)) {
      return {
        ok: false,
        message: "Compaction source is not a readable durable transcript",
        recoverable: false,
      };
    }
    return captureFromSnapshot(
      reply,
      this.transcriptReaders(),
      (record, seq) => this.compactionEntryFor(record, seq),
      {
        consumer,
        attachmentContext: {
          scratchDir: this.scratchDir,
          projectPath: this.remoteWorkspace ? undefined : this.projectPath,
          attachmentsDir: this.attachmentsDir,
        },
        ...(throughMessageId !== undefined ? { throughMessageId } : {}),
      },
    );
  }

  private emitCompactionFailure(
    reason: ContextCompactionReason,
    tokensBefore: number | undefined,
    message: string,
    strategy?: ContextCompactionStrategy,
  ): void {
    this.emit({
      type: "compaction_end",
      reason,
      ok: false,
      ...(strategy ? { strategy } : {}),
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
      willRetry: false,
      error: { code: "CONTEXT_COMPACTION_FAILED", message },
    });
  }

  private skillBatchFor(toolCallId: string): SameBatchSkillLoads | undefined {
    // A delegate call arrives under its execution id; the live provider
    // message still names the block by its raw provider id. Resolve
    // through the owning run's identity authority (the owner map is
    // registered under the same execution id for the call's duration).
    const providerToolCallId =
      this.toolIdentityProviderIdFor(toolCallId) ?? toolCallId;
    const messages = this.delegateCallContexts.get(toolCallId)?.() ?? this.liveSessionContext().messages;
    let assistant: AgentMessage | undefined;
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const message = messages[index];
      if (message?.role !== "assistant") continue;
      if (!message.content.some((block) => block.type === "toolCall" && block.id === providerToolCallId)) {
        return undefined;
      }
      assistant = message;
      break;
    }
    if (!assistant) return undefined;
    let batch = this.skillBatches.get(assistant);
    if (!batch) {
      batch = new SameBatchSkillLoads();
      this.skillBatches.set(assistant, batch);
    }
    batch.register(toolCallId);
    return batch;
  }

  /**
   * The raw provider id bound to one execution id, through the owning
   * run's identity authority. Root calls have no binding and keep their
   * own id; a stale or foreign execution id likewise passes through.
   */
  private toolIdentityProviderIdFor(executionId: string): string | undefined {
    const owner = this.mutationOwners.get(executionId);
    const record = owner ? this.delegations.get(owner) : undefined;
    return record?.toolIdentity?.providerIdFor(executionId);
  }

  private liveSessionContext(
    checkpoint: ContextCompactionRecord | undefined = this.activeCompaction,
  ): { messages: AgentMessage[] } {
    return buildSessionContext(
      this.entriesWithCompaction(checkpoint),
    );
  }

  /**
   * Build the durable record of one checkpoint.
   *
   * `boundary` is the captured read this checkpoint is filed against: the row
   * it covers, the source the host verifies, and the checkpoint that was in
   * force there — which is also the generation it continues from.
   */
  private createCheckpoint(
    preparation: ShapedPreparation,
    boundary: {
      throughMessageId: string;
      logicalThroughMessageId?: string;
      source: CompactionSource;
      base?: ContextCompactionRecord;
    },
    summary: string,
    usage?: Usage,
    details?: unknown,
  ): ContextCompactionRecord {
    if (!boundary.source) {
      // A checkpoint is only ever created from a captured source proof
      // (ADR 0365): no caller may stamp a live boundary, an id alone, or
      // nothing at all as the proof for history it did not capture.
      throw new Error("Checkpoint requires a captured source proof");
    }
    return {
      id: randomUUID(),
      summary,
      firstKeptMessageId: preparation.firstKeptEntryId,
      throughMessageId: boundary.throughMessageId,
      ...(boundary.logicalThroughMessageId
        ? { logicalThroughMessageId: boundary.logicalThroughMessageId }
        : {}),
      source: boundary.source,
      tokensBefore: preparation.tokensBefore,
      ...(usage ? { usage } : {}),
      retainedTail: preparation.retainedTail,
      details: this.checkpointDetailsWithGeneration(
        details,
        boundary.base ?? this.activeCompaction,
      ),
      providerId: this.provider.id,
      modelId: this.provider.modelId,
      createdAt: nowIso(),
    };
  }

  /**
   * Stamp the checkpoint with its generation so the context inspector can show
   * how many times a session has been compacted. A non-object `details` value
   * is nested rather than dropped: it belongs to whoever produced it.
   *
   * The count continues from the checkpoint in force at the captured boundary,
   * not from whichever checkpoint this runtime happens to have installed while
   * the summary request was waiting.
   */
  private checkpointDetailsWithGeneration(
    details: unknown,
    previous: ContextCompactionRecord | undefined,
  ): unknown {
    const base =
      details && typeof details === "object" && !Array.isArray(details)
        ? (details as Record<string, unknown>)
        : details === undefined
          ? {}
          : { value: details };
    return {
      ...base,
      generation: previous ? checkpointGeneration(previous.details) + 1 : 1,
    };
  }

  /**
   * Fold this turn's live system transcript into the checkpoint's details.
   *
   * Both the install path and the undo budget preview need the same folded
   * shape: the system journal the projection skipped has to be part of the
   * provider view the budget is measured on.
   */
  private checkpointWithSystemJournal(
    checkpoint: ContextCompactionRecord,
  ): ContextCompactionRecord {
    const systemMessage = systemTranscriptCheckpoint(this.agent.state.messages);
    if (!systemMessage) return checkpoint;
    return {
      ...checkpoint,
      details: {
        ...(isRecord(checkpoint.details) ? checkpoint.details : {}),
        systemMessageJson: JSON.stringify(systemMessage),
      },
    };
  }

  /**
   * Attach the opaque before/after estimate without mutating the caller's
   * record. A failed append must leave no metric behind: nothing was installed.
   */
  private withContextUsageEstimate(
    checkpoint: ContextCompactionRecord,
    contextUsage: ContextUsageEstimate,
  ): ContextCompactionRecord {
    const base = isRecord(checkpoint.details)
      ? checkpoint.details
      : checkpoint.details === undefined
        ? {}
        : { value: checkpoint.details };
    return {
      ...checkpoint,
      details: { ...base, contextUsage },
    };
  }

  /**
   * Estimated tokens of exactly this tail once installed, priced in the frame a
   * checkpoint is measured in: the same system journal, the same replay shape,
   * the same provider estimator and declared tools.
   *
   * A rebuild needs this because the context in force is its own previous
   * projection. Rendering the candidate tail through the install path keeps the
   * before/after pair comparable instead of charging two different frames.
   */
  private tailTokens(tail: AgentMessage[]): number {
    this.checkpointPreparationReadHook?.();
    return this.contextBudget(
      this.liveSessionContext(
        this.checkpointWithSystemJournal(this.contextTailProbe(tail)),
      ).messages,
    ).tokens;
  }

  /**
   * A measurement-only checkpoint: a restored tail and nothing of its own.
   *
   * It is never persisted, installed, or emitted — it exists only so the tail
   * below is read through `sessionContext` exactly as an installed checkpoint
   * would be. Its summary marker is the restore family's, so no summary row is
   * ever rendered for it.
   */
  private contextTailProbe(tail: AgentMessage[]): ContextCompactionRecord {
    return {
      id: "context-tail-probe",
      summary: CONTEXT_RESTORE_SUMMARY_MARKER,
      throughMessageId: this.transcript.throughEntryId() ?? "",
      tokensBefore: 0,
      retainedTail: tail,
      details: {
        strategy: "context_restore",
        retainedTailShape: CONTEXT_RESTORE_RETAINED_TAIL_SHAPE,
        retainedTailMode: "completed_turn",
      },
      providerId: this.provider.id,
      modelId: this.provider.modelId,
      createdAt: nowIso(),
    };
  }

  /**
   * Append one checkpoint to the durable session line.
   *
   * `capture` is the read the checkpoint was generated from. Its boundary is
   * what the record already carries; the captured view prices the context the
   * checkpoint replaces, so the reported saving describes the line the summary
   * saw rather than a line that moved while the request was in flight.
   *
   * A refused append is the end of this operation. The checkpoint was generated
   * for a prefix the host no longer holds, and filing a new one against whatever
   * the transcript says now would install a summary of history it never saw —
   * the failure this source exists to make impossible — so nothing is installed
   * and the active checkpoint stays exactly as it was.
   */
  private async persistCheckpoint(
    checkpoint: ContextCompactionRecord,
    reason: ContextCompactionReason,
    willRetry: boolean,
    mustFitSafeBudget: boolean,
    fallback?: ContextCompactionFallback,
    strategy?: ContextCompactionStrategy,
    capture?: CompactionCapture,
  ): Promise<CheckpointPersistResult> {
    // Source-proof gate (ADR 0365): a checkpoint files only against the
    // captured source it was generated from — the capture's tail source
    // at its boundary, or its anchor source at an anchored boundary.
    // A missing proof, or a proof that is not the capture's own, refuses
    // before the budget derivation and before the host append: nothing
    // is filed, nothing is installed, and the active checkpoint stays.
    const filedSource = checkpoint.source;
    const expectedSource = capture
      ? checkpoint.throughMessageId === capture.throughMessageId
        ? capture.source
        : capture.anchorSource
      : undefined;
    const sourceMatchesCapture =
      !!filedSource &&
      filedSource.throughMessageId === checkpoint.throughMessageId &&
      (!capture ||
        (!!expectedSource &&
          filedSource.prefixDigest === expectedSource.prefixDigest &&
          (filedSource.baseCheckpointId ?? null) ===
            (expectedSource.baseCheckpointId ?? null)));
    if (!sourceMatchesCapture) {
      this.emitCompactionFailure(
        reason,
        checkpoint.tokensBefore,
        "Compaction has no captured source proof for its boundary",
        strategy,
      );
      return "failed";
    }
    checkpoint = this.checkpointWithSystemJournal(checkpoint);
    // The candidate context is derived here for the budget, exactly as the
    // pre-settlement code did — it prices what the append would install,
    // and doubles as the fallback view if the post-append refresh below
    // ever faults. It is NOT what gets installed on the normal path: the
    // install re-derives from the live transcript after the append, so
    // rows recorded while the durable write was in flight are included.
    // Nothing shared is mutated for this derivation (no tentative boundary
    // across the append await), so a fault here simply propagates as a
    // genuine pre-commit failure with no state to restore.
    const candidateMessages = this.liveSessionContext(checkpoint).messages;
    const compactedBudget = this.contextBudget(candidateMessages);
    if (
      mustFitSafeBudget &&
      compactedBudget.tokens >= compactedBudget.hardLimit
    ) {
      return "oversized";
    }
    // Both readings come from this runtime's current estimator: the context in
    // force, and the candidate about to replace it. Provider usage and
    // message counts are never substitutes for either number.
    //
    // A rebuild's boundary is not the view in force: that view is the previous
    // projection, and pricing it would report only the last rebuild's delta.
    // The operation measured the baseline plus the raw messages after it when
    // it built this record, so its own `tokensBefore` is the savings baseline.
    // A captured read prices the same way for the same reason: it is the line
    // the checkpoint was generated from, not the one installed meanwhile.
    const beforeBudget =
      strategy === "task_flow"
        ? { tokens: checkpoint.tokensBefore }
        : this.contextBudget(capture?.messages ?? this.liveSessionContext().messages);
    checkpoint = this.withContextUsageEstimate(checkpoint, {
      version: 1,
      beforeTokens: beforeBudget.tokens,
      afterTokens: compactedBudget.tokens,
      measurement: "estimate",
    });
    // The success mark is likewise computed before the append, from the
    // record about to be filed; a host stamp adopted below only recomputes
    // it when coordinates actually arrive (see the install).
    const candidateMark = contextCompactionMark(checkpoint);
    // Ancillary post-commit faults are reported, never thrown: the
    // diagnostic sink is a logging boundary, and its own failure must not
    // become a second (failure) settlement for a checkpoint that already
    // committed. Sanitized by construction — stage and safe code only,
    // never the thrown text.
    const reportInstallFault = (code: string): void => {
      try {
        this.onDiagnostic({
          kind: "compaction_failure",
          sessionId: this.sessionId,
          turnId: this.turnId,
          requestId: randomUUID(),
          data: { stage: "install", code },
        });
      } catch {
        // The diagnostic channel itself is unavailable; the committed
        // checkpoint's outcome below is the truthful report either way.
      }
    };
    let stampedAdopted = false;
    try {
      const appended = await this.host.call("session.appendCompaction", {
        sessionId: this.sessionId,
        compaction: checkpoint,
      });
      // Host is stamp authority: build live state/mark from returned record
      // when it carries the stamp. Old host/plain {ok:true} => keep local.
      // The stamp carries coordinates only, so the precomputed candidate
      // stands as the fallback either way; the mark is recomputed only
      // when a stamp was adopted, and the live refresh below reads the
      // adopted record through the installed boundary.
      const returned = (appended as { compaction?: ContextCompactionRecord } | undefined)?.compaction;
      if (returned && typeof returned === "object" && returned.id === checkpoint.id) {
        // Adoption is proof-checked, not id-checked: the host-returned
        // record may differ only in host-stamped coordinates. A record
        // whose source is missing or names a different boundary, digest,
        // or base than the captured proof is never adopted or installed;
        // the local checkpoint stays uninstalled and the refusal is the
        // operation's one settlement. (The durable append already
        // happened host-side — refusing here keeps this runtime from
        // serving a record its capture never vouched for.)
        const returnedSource = returned.source;
        const adoptionMatches =
          !!returnedSource &&
          returned.throughMessageId === checkpoint.throughMessageId &&
          returnedSource.throughMessageId === checkpoint.source!.throughMessageId &&
          returnedSource.prefixDigest === checkpoint.source!.prefixDigest &&
          (returnedSource.baseCheckpointId ?? null) ===
            (checkpoint.source!.baseCheckpointId ?? null);
        if (!adoptionMatches) {
          this.emitCompactionFailure(
            reason,
            checkpoint.tokensBefore,
            "Host returned a checkpoint that does not match the captured source proof",
            strategy,
          );
          return "failed";
        }
        checkpoint = returned;
        stampedAdopted = true;
      }
    } catch (error) {
      // A refused append is a genuine pre-commit failure: nothing was
      // filed or installed, and the failure below is the only settlement.
      const message = error instanceof Error ? error.message : String(error);
      this.emitCompactionFailure(
        reason,
        checkpoint.tokensBefore,
        message,
        strategy,
      );
      return "failed";
    }

    // The durable append above is the commit point. Installation follows
    // the original order — boundary, active checkpoint, chain — and the
    // live context is refreshed from the transcript, so rows recorded
    // while the append was in flight are part of the installed view. That
    // refresh is the one fallible step left after the commit: if it
    // faults, the precomputed candidate is installed instead and the
    // fault is reported through the sanitized diagnostic — still one
    // success end, never a failure for a checkpoint that committed.
    // Ancillary bookkeeping is isolated the same way so its faults cannot
    // suppress that end, and the end itself is attempted exactly once
    // with no retry: a throwing sink is reported, never re-emitted.
    // The fallback ordinal must count through this checkpoint's own
    // boundary: the tail ordinal paired with an anchored checkpoint
    // would splice it after the tail row, hiding every row between the
    // anchor and the tail until a restart re-derives the splice.
    const captureOrdinal =
      capture && checkpoint.source
        ? checkpoint.throughMessageId === capture.source?.throughMessageId
          ? capture.boundaryOrdinal
          : capture.anchorSource &&
              checkpoint.throughMessageId === capture.anchorSource.throughMessageId
            ? capture.anchorBoundaryOrdinal
            : undefined
        : undefined;
    if (checkpoint.source && captureOrdinal !== undefined) {
      this.durableBoundary = {
        throughMessageId: checkpoint.throughMessageId,
        ordinal: captureOrdinal,
      };
    }
    this.activeCompaction = checkpoint;
    const existing = this.compactionChain.findIndex(
      (record) => record.id === checkpoint.id,
    );
    if (existing >= 0) this.compactionChain.splice(existing, 1);
    this.compactionChain.push(checkpoint);
    let installedMessages = candidateMessages;
    try {
      installedMessages = this.liveSessionContext().messages;
    } catch {
      reportInstallFault("CONTEXT_CHECKPOINT_INSTALL_FAILED");
    }
    this.agent.state.messages = installedMessages;
    try {
      for (const message of installedMessages) {
        if (message.role === "system") this.systemJournal.remember(message, checkpoint.id);
      }
    } catch {
      reportInstallFault("CONTEXT_CHECKPOINT_JOURNAL_FAILED");
    }
    let mark = candidateMark;
    if (stampedAdopted) {
      try {
        mark = contextCompactionMark(checkpoint);
      } catch {
        // The full precomputed mark already carries strategy, generation,
        // and usage for this same checkpoint id; only the stamp's
        // coordinates are absent. Report, and keep it whole.
        reportInstallFault("CONTEXT_CHECKPOINT_MARK_FAILED");
      }
    }
    try {
      this.emit({
        type: "compaction_end",
        reason,
        ok: true,
        ...(strategy ? { strategy } : {}),
        tokensBefore: checkpoint.tokensBefore,
        firstKeptMessageId: checkpoint.firstKeptMessageId,
        willRetry,
        ...(fallback ? { fallback } : {}),
        mark,
      });
    } catch {
      reportInstallFault("CONTEXT_CHECKPOINT_INSTALL_FAILED");
    }
    return "persisted";
  }

  /**
   * Legacy manual compaction, retained only as a compatibility surface:
   * it never summarizes, never aliases a rebuild, and mutates nothing.
   * The actionable retired error is the whole answer (ADR 0355).
   */
  async compactManually(): Promise<void> {
    if (this.disposed) throw new Error("runtime disposed");
    throw Object.assign(new Error(CONTEXT_COMPACTION_RETIRED_MESSAGE), {
      errorCode: ErrorCodes.CONTEXT_COMPACTION_RETIRED,
    });
  }

  /**
   * Fold pi-ai hostedSearch content blocks and message citations into the
   * current assistant bubble as `UiMessage.hostedSearch`, emitting a
   * full-frame message_update when the normalized state actually changed.
   * Search state transitions are low frequency, so a full frame costs less
   * than teaching every delta path about the field.
   */
  private applyHostedSearch(message: AssistantMessage): void {
    if (!this.currentAssistant) return;
    const next = hostedSearchFromMessage({
      content: message.content,
      citations: message.hostedSearchCitations,
    });
    if (!next) return;
    const previous = this.currentAssistant.hostedSearch;
    if (previous && JSON.stringify(previous) === JSON.stringify(next)) return;
    this.currentAssistant = {
      ...this.currentAssistant,
      hostedSearch: next,
    };
    this.emit({ type: "message_update", message: this.currentAssistant });
  }

  /**
   * Hand the renderer the identity of every call the model has named but not
   * finished writing. Nothing executes here: the row exists only so the call
   * appears at its chronological position, and `tool_start` replaces it in
   * place once the arguments are complete.
   */
  private prepareToolCalls(event: AssistantMessageEvent | undefined): void {
    // A synthetic or truncated update carries no provider frame: there is
    // nothing to learn from it, and nothing to prepare.
    if (!event) return;
    for (const call of this.toolArgsPreparation.observe(event)) {
      this.emit({
        type: "tool_prepare",
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        ...(call.taskTitle ? { taskTitle: call.taskTitle } : {}),
        ...(call.ready ? { ready: true } : {}),
      });
    }
  }

  private async handleAgentEvent(event: AgentEvent) {
    this.forwardAgentEventToExtensions(event);
    switch (event.type) {
      case "agent_start":
        if (this.steeringContinuation) break;
        if (
          this.providerRetryInProgress ||
          this.silentTurnRerunInProgress ||
          this.progressTurnRerunInProgress
        ) {
          break;
        }
        this.emit({ type: "agent_start" });
        break;
      case "turn_start":
        if (
          this.providerRetryInProgress ||
          this.silentTurnRerunInProgress ||
          this.progressTurnRerunInProgress
        ) {
          break;
        }
        this.mainHandoffState.turns += 1;
        this.emit({ type: "turn_start" });
        break;
      case "message_start": {
        if (event.message.role === "assistant") {
          this.clearAgentActivity();
          this.streamStartedAt = Date.now();
          const content = assistantContent((event.message as any).content);
          const retryingAssistant =
            this.providerRetryInProgress ||
              this.silentTurnRerunInProgress ||
            this.progressTurnRerunInProgress
              ? this.currentAssistant
              : undefined;
          const requestWaitMs =
            this.requestStartedAt !== undefined
              ? Math.max(0, Date.now() - this.requestStartedAt)
              : undefined;
          const cumulativeProviderWaitMs =
            requestWaitMs !== undefined ||
            retryingAssistant?.providerWaitMs !== undefined
              ? (retryingAssistant?.providerWaitMs ?? 0) + (requestWaitMs ?? 0)
              : undefined;
          const initialText =
            content.hasText && content.text.length > 0
              ? content.text
              : this.progressTurnRerunInProgress
                ? retryingAssistant?.content ?? ""
                : content.text;
          this.toolArgsPreparation.reset();
          // A rerun keeps the same bubble but a new provider attempt: the
          // previous attempt's thinking generation ends here, and only a real
          // thinking frame in the new attempt starts it again.
          const attemptThinking = retryingAssistant
            ? this.thinkingPhase.finish()
            : undefined;
          const carriedThinking = attemptThinking ?? retryingAssistant?.thinkingStatus;
          if (!retryingAssistant) this.thinkingPhase.reset();
          this.currentAssistant = {
            id: retryingAssistant?.id ?? randomUUID(),
            role: "assistant",
            content: initialText,
            ...(content.hasThinking && content.thinking
              ? { thinking: content.thinking }
              : {}),
            ...assistantReplayFields(content),
            ...(carriedThinking !== undefined
              ? { thinkingStatus: carriedThinking }
              : {}),
            createdAt: nowIso(),
            status: "streaming",
            modelId: this.provider.modelId,
            providerId: this.provider.id,
            // Born non-final: a settled bubble alone never proves this was
            // the response. Only the terminal boundary may promote it.
            responseFinality: "non_final",
            ...(retryingAssistant?.modelStreamDurationMs !== undefined
              ? { modelStreamDurationMs: retryingAssistant.modelStreamDurationMs }
              : {}),
            ...(cumulativeProviderWaitMs !== undefined
              ? { providerWaitMs: cumulativeProviderWaitMs }
              : {}),
          };
          if (retryingAssistant) {
            // Keep one visible assistant bubble across the bounded retry. The
            // failed partial response is replaced instead of leaving a
            // duplicate error row when the second request succeeds. The same
            // applies to a silent-turn re-run: one bubble, no empty row.
            this.providerRetryInProgress = false;
                        this.silentTurnRerunInProgress = false;
            this.progressTurnRerunInProgress = false;
            this.emit({ type: "message_update", message: this.currentAssistant });
          } else {
            this.emit({ type: "message_start", message: this.currentAssistant });
          }
          this.applyHostedSearch(event.message);
        }
        // User messages are echoed and persisted by the desktop main process
        // (agentPrompt handler); re-emitting them here would duplicate the
        // bubble in the transcript since each emit mints a fresh id.
        break;
      }
      case "message_update": {
        if (this.currentAssistant && event.message.role === "assistant") {
          this.applyHostedSearch(event.message);
          const content = assistantContent((event.message as any).content);
          const typed = event.assistantMessageEvent;
          const previousText = this.currentAssistant.content;
          const previousThinking = this.currentAssistant.thinking ?? "";
          const nextText = content.hasText ? content.text : previousText;
          const nextThinking = content.hasThinking
            ? content.thinking
            : previousThinking;
          const textDelta = content.hasText
            ? cumulativeDelta(previousText, content.text)
            : { delta: "", reset: false };
          const thinkingDelta = content.hasThinking
            ? cumulativeDelta(previousThinking, content.thinking)
            : { delta: "", reset: false };
          // The phase reports what the model is generating right now, so it
          // follows the latest typed frame: a thinking frame keeps the row
          // breathing, and a real text or tool-call frame stops it even when
          // the thinking block never ends. Only streams without typed frames
          // fall back to a real thinking delta.
          const phaseChange = typed
            ? this.thinkingPhase.observe(typed)
            : thinkingDelta.delta
              ? this.thinkingPhase.noteThinkingDelta()
              : undefined;
          this.currentAssistant = {
            ...this.currentAssistant,
            content: nextText,
            ...(nextThinking
              ? { thinking: nextThinking }
              : content.hasThinking
                ? { thinking: undefined }
                : {}),
            ...assistantReplayFields(content),
            ...(phaseChange !== undefined ? { thinkingStatus: phaseChange } : {}),
            status: "streaming",
          };
          if (
            textDelta.delta ||
            thinkingDelta.delta ||
            textDelta.reset ||
            thinkingDelta.reset ||
            phaseChange !== undefined
          ) {
            this.emit({
              type: "message_update",
              message: this.currentAssistant,
              ...(textDelta.delta ? { deltaText: textDelta.delta } : {}),
              ...(thinkingDelta.delta ? { deltaThinking: thinkingDelta.delta } : {}),
              ...(textDelta.reset ? { resetText: true } : {}),
              ...(thinkingDelta.reset ? { resetThinking: true } : {}),
            });
          }
          // Tool preparation becomes a visible row, so it is queued after the
          // phase update: the dot must stop before the tool row appears.
          this.prepareToolCalls(typed);
        }
        break;
      }
      case "message_end": {
        // pi pushes an accepted message into `state.messages` before awaiting
        // listeners, so this is the delivery acceptance boundary: a report
        // batch is consumed here and nowhere earlier. The pure identity
        // confirmation of a user steer moves FIRST, ahead of the receipt
        // acceptance and every other callback below: the steer is
        // delivered the moment this boundary runs, and a throwing
        // callback must never strand it pending. Receipt semantics are
        // unchanged — acceptance below still marks exactly the same
        // batches; only the identity removal precedes it.
        const steering =
          event.message.role === "user"
            ? this.activeSteerLifecycle?.confirm(event.message)
            : undefined;
        const marked = this.deliveryReceipts.accept(event.message);
        if (marked.length > 0) {
          markSupersededAncestors(
            marked,
            [...this.delegations.values()],
            (delegationId) => this.delegationChains.lookup(delegationId),
          );
        }
        if (event.message.role === "user") {
          // `steering` was confirmed at the head of this case (see
          // above); draining pi's queue ahead of this event confirmed
          // nothing.
          const id = steering?.id ?? this.pendingUserMessageId ?? randomUUID();
          // Consumption boundary: the loop delivered this user message into
          // the model context. Only a registered identity counts — an
          // unregistered one is an internal runtime prompt (delegation
          // resume/heartbeat) with no stamped row, so it never anchors.
          this.contextInputTracker.recordConsumed(messageContextInputId(id));
          if (steering) {
            if (steering.toolNames.length) {
              this.activateDeferredTools(steering.toolNames);
              this.setAgentTools(this.activeTools());
            }
            this.deliveredSteering.set(event.message, id);
            // User input is now part of the model context: whatever the model
            // says next answers the user, not a completion notice, so the
            // ordinary response contract applies again.
            this.allowSilentCompletion = false;
          } else {
            this.pendingUserMessageId = undefined;
          }
          // The `@path` an image block replaced travels with the row, so a
          // rebuild can restore the link without the bytes. A prompt's
          // references are consumed once, by its own message.
          this.transcript.appendMessage(
            id,
            event.message,
            steering ? steering.imageReferences : this.pendingUserImageReferences,
          );
          if (!steering) this.pendingUserImageReferences = undefined;
          break;
        }
        if (event.message.role === "toolResult") {
          this.transcript.appendMessage(event.message.toolCallId || randomUUID(), event.message);
          break;
        }
        if (this.currentAssistant && event.message.role === "assistant") {
          const assistantId = this.currentAssistant.id;
          const content = assistantContent((event.message as any).content);
          // pi-agent-core encodes stream failures in the final message
          // (stopReason "error"/"aborted" + errorMessage) and resolves the
          // prompt normally, so this is where provider/model errors surface.
          const stopReason = event.message.stopReason;
          const localError = readLocalRequestErrorDetails(event.message);
          const overflow = !localError && isContextOverflow(
            event.message,
            effectiveModelContextWindow(this.model) || DEFAULT_CONTEXT_WINDOW,
          );
          const aborted = stopReason === "aborted" || localError?.causeName === "AbortError";
          const failed = !aborted && (stopReason === "error" || overflow);
          const errorMessage =
            failed &&
            typeof (event.message as any).errorMessage === "string" &&
            (event.message as any).errorMessage
              ? ((event.message as any).errorMessage as string)
              : failed
                ? "provider stream failed"
                : undefined;
          let classifiedError = overflow
            ? errorMessage
              ? classifyAgentError(errorMessage)
              : {
                  code: "CONTEXT_TOO_LARGE",
                  message:
                    "The provider rejected or truncated an oversized model context",
                  retriable: false,
                }
            : errorMessage
              ? classifyProviderError(event.message, this.providerResponseStatus)
              : undefined;
          const nextText = content.hasText
            ? content.text
            : this.currentAssistant.content;
          const nextThinking = content.hasThinking
            ? content.thinking
            : this.currentAssistant.thinking ?? "";
          // `nextText` may include text retained in a reused assistant bubble
          // from an earlier recovery attempt. Recovery classification must
          // inspect only the response that just ended, or a silent retry after
          // progress text would look non-silent forever.
          const responseText = content.hasText ? content.text : "";
          if (looksLikePseudoToolCall(nextText)) {
            // The visible text is a lost tool batch, not an answer. Logging it
            // separates "the model went quiet" from "the model tried to act and
            // the call never reached the host" when a session is reviewed.
            process.stderr.write(
              `[agent-runtime] assistant emitted a tool call as text (session=${this.sessionId} turn=${this.turnId})\n`,
            );
          }
          const usage = usageFromPi((event.message as any).usage as Usage | undefined);
          // Measure the estimator against this request: the parked estimate
          // describes the same context, and only a settled, non-aborted
          // response actually carried the request. Consumed either way, so a
          // failed attempt cannot pair with a later usage report.
          this.recordContextCalibration(usage, failed || aborted);
          const hostedSearch = hostedSearchFromMessage({
            content: event.message.content,
            citations: event.message.hostedSearchCitations,
          });
          if (hostedSearch) {
            const terminal = failed || aborted ? "failed" : "completed";
            for (const round of hostedSearch.rounds) {
              if (round.status === "searching") round.status = terminal;
            }
            hostedSearch.status = hostedSearch.rounds.some(
              (round) => round.status === "failed",
            )
              ? "failed"
              : "completed";
          }
          const endedAt = Date.now();
          const providerWaitMs =
            this.requestStartedAt !== undefined &&
            this.streamStartedAt !== undefined
              ? this.streamStartedAt - this.requestStartedAt
              : undefined;
          const streamMs =
            this.streamStartedAt !== undefined
              ? Math.max(0, endedAt - this.streamStartedAt)
              : undefined;
          const modelStreamDurationMs =
            (this.currentAssistant.modelStreamDurationMs ?? 0) +
            (streamMs ?? 0);
          if (classifiedError) {
            classifiedError = this.providerErrorWithDiagnostics(
              classifiedError,
              "stream",
              providerWaitMs,
              streamMs,
            );
          }
          // Only a completed response replenishes both budgets. Headers and
          // partial output must not let a repeatedly broken stream retry forever.
          if (!failed && !aborted) {
            this.providerTransientRetryAttempt = 0;
            this.providerRateLimitRetryAttempt = 0;
          }
          // Re-run an invisible answer once before surfacing a finished turn.
          const silence =
            !failed &&
            !aborted &&
            responseText.trim().length === 0 &&
            !messageRequestsTools(event.message);
          // A completion notice needs no acknowledgement, so its own reply may
          // stay silent (D446). The exception covers exactly that reply: the
          // first settled response spends it, whether silent, textual, or a
          // tool batch, so later replies in the same run answer tool results
          // or user input under the ordinary contract. A provider failure
          // keeps it for the retried attempt.
          const exemptSilence = silence && this.allowSilentCompletion;
          if (!failed && !aborted) this.allowSilentCompletion = false;
          const silentTurn = silence && !exemptSilence;
          if (silentTurn && !this.silentTurnRerunAttempted) {
            this.silentTurnRerunAttempted = true;
            this.pendingSilentTurnRerun = true;
            this.suppressSilentTurnRunEnd = true;
            // Hold the bubble open. The re-run streams into this same one, so
            // a recovered turn leaves no empty message behind in the
            // transcript and the user never learns it happened.
            // The attempt ends here even though its bubble stays open: thinking
            // still generating stops, and the re-run reopens it only on a real
            // thinking frame.
            const silentAttemptThinking = this.thinkingPhase.finish();
            this.currentAssistant = {
              ...this.currentAssistant,
              content: nextText,
              ...(nextThinking
                ? { thinking: nextThinking }
                : content.hasThinking
                  ? { thinking: undefined }
                  : {}),
              ...(silentAttemptThinking !== undefined
                ? { thinkingStatus: silentAttemptThinking }
                : {}),
              status: "streaming",
              modelId: this.provider.modelId,
              providerId: this.provider.id,
              ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
              ...(usage ? { usage } : {}),
            };
            this.emit({ type: "message_update", message: this.currentAssistant });
            this.streamStartedAt = undefined;
            break;
          }
          if (silentTurn) {
            // The re-run came back silent too. Stop guessing and say so: an
            // error row with a retriable code gives the UI its "continue"
            // affordance instead of leaving the user to invent one.
            classifiedError = this.providerErrorWithDiagnostics(
              {
                code: "EMPTY_MODEL_RESPONSE",
                message:
                  "The model ended its turn without producing any output",
                retriable: true,
              },
              "stream",
              providerWaitMs,
              streamMs,
            );
          }
          // Autonomous plan/goal: clearly forward-looking text without a tool
          // call is probably progress, not a final answer. Nudge once (#43).
          const progressOnlyTurn =
            !failed &&
            !aborted &&
            !silentTurn &&
            this.autonomousExecution &&
            !this.silentTurnRerunAttempted &&
            !this.progressTurnRerunAttempted &&
            isProgressOnlyAssistantTurn(event.message);
          if (progressOnlyTurn) {
            this.progressTurnRerunAttempted = true;
            this.pendingProgressTurnRerun = true;
            this.suppressProgressTurnRunEnd = true;
            // Same attempt boundary as the silent re-run: the progress re-run
            // must not inherit a breathing phase from this attempt.
            const progressAttemptThinking = this.thinkingPhase.finish();
            this.currentAssistant = {
              ...this.currentAssistant,
              content: nextText,
              ...(nextThinking
                ? { thinking: nextThinking }
                : content.hasThinking
                  ? { thinking: undefined }
                  : {}),
              ...(progressAttemptThinking !== undefined
                ? { thinkingStatus: progressAttemptThinking }
                : {}),
              status: "streaming",
              modelId: this.provider.modelId,
              providerId: this.provider.id,
              ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
              ...(usage ? { usage } : {}),
            };
            this.emit({ type: "message_update", message: this.currentAssistant });
            this.streamStartedAt = undefined;
            break;
          }
          const emptyResponse = silentTurn;
          const diagnosticError = classifiedError;
          const retryProviderAttempt =
            !overflow &&
            diagnosticError !== undefined &&
            diagnosticError.details?.origin !== "local"
              ? this.claimProviderRetry(diagnosticError, "stream")
              : undefined;
          if (
            retryProviderAttempt !== undefined &&
            diagnosticError !== undefined
          ) {
            this.pendingProviderRetry = diagnosticError;
            this.suppressProviderRetryRunEnd = true;
            // A provider retry is a new attempt on the same bubble: this
            // attempt's thinking generation stops before the delay.
            const retryAttemptThinking = this.thinkingPhase.finish();
            this.currentAssistant = {
              ...this.currentAssistant,
              content: nextText,
              ...(nextThinking
                ? { thinking: nextThinking }
                : content.hasThinking
                  ? { thinking: undefined }
                  : {}),
              ...(retryAttemptThinking !== undefined
                ? { thinkingStatus: retryAttemptThinking }
                : {}),
              status: "streaming",
              modelId: this.provider.modelId,
              providerId: this.provider.id,
              ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
              ...(usage ? { usage } : {}),
            };
            this.emit({ type: "message_update", message: this.currentAssistant });
            this.streamStartedAt = undefined;
            break;
          }
          // Pi 1.1.0 measures from request start with a monotonic clock. Keep the
          // sidecar stopwatch for stopped and older streams that have no final message.
          const piDurationMs = event.message.durationMs;
          const responseDurationMs =
            typeof piDurationMs === "number" &&
            Number.isFinite(piDurationMs) &&
            piDurationMs > 0
              ? piDurationMs
              : this.streamStartedAt !== undefined
                ? Math.max(0, endedAt - this.streamStartedAt)
                : undefined;
          const responseOutputTokens =
            aborted && (!usage || usage.outputTokens <= 0)
              ? estimateVisibleResponseOutputTokens({
                  content: nextText,
                  thinking: nextThinking,
                })
              : undefined;
          // Settle-only generation throughput: a completed request commits one
          // sample from the provider's full output (reasoning included, never
          // added twice) over the same message's monotonic request span. The
          // count is the RAW provider report, not the display-normalized
          // `usage` above: rounding/clamping must never fabricate a sample
          // from a malformed count. Failed, aborted, and retried attempts
          // never contribute: the early-break re-run paths above return
          // before this terminal block, and a missing span is not a
          // measurement. Stream chunks are never observed. Shares the
          // child's sampler, so both sessions measure one figure.
          const throughput =
            !failed && !aborted
              ? this.generationThroughput.commitRowSample(
                  rawProviderOutputTokens(event.message.usage),
                  piDurationMs,
                )
              : undefined;
          // The stream settles here with or without a thinking_end frame:
          // still-open thinking completes at this terminal boundary.
          const terminalThinking = this.thinkingPhase.finish();
          this.currentAssistant = {
            ...this.currentAssistant,
            content: nextText,
            ...(nextThinking
              ? { thinking: nextThinking }
              : content.hasThinking
                ? { thinking: undefined }
                : {}),
            ...assistantReplayFields(content),
            ...(terminalThinking !== undefined
              ? { thinkingStatus: terminalThinking }
              : {}),
            status: failed || emptyResponse
              ? "error"
              : aborted
                ? "aborted"
                : "complete",
            modelId: this.provider.modelId,
            providerId: this.provider.id,
            ...(usage ? { usage } : {}),
            ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
            ...(streamMs !== undefined ? { modelStreamDurationMs } : {}),
            ...(responseOutputTokens !== undefined
              ? { responseOutputTokens }
              : {}),
            ...(throughput ? { throughput } : {}),
            ...(classifiedError
              ? { error: classifiedError, isError: true }
              : {}),
            ...(hostedSearch ? { hostedSearch } : {}),
          };
          this.emit({ type: "message_end", message: this.currentAssistant });
          // The promotion candidate recorded by the emit above keeps the
          // provider stop reason beside the row: `length`/`toolUse`/error
          // endings settle complete bubbles that must never promote.
          if (this.finalityCandidate?.row.id === assistantId) {
            this.finalityCandidate.stopReason =
              typeof stopReason === "string" ? stopReason : undefined;
          }
          this.activeProviderRetryAttempt = 0;
          this.streamStartedAt = undefined;
          // Settled with a frame nothing may replay: the row stays in the
          // transcript for the reader, and a message-flow rebuild may keep the
          // text it carried. Hold the row until the branch below decides.
          const settledAssistant = this.currentAssistant;
          this.currentAssistant = undefined;
          if (exemptSilence) {
            // Accepted silence is still nothing worth resending: keep it out
            // of the runtime entries, exactly as a restored transcript would,
            // and out of pi's transcript state so the next request carries no
            // empty assistant message. pi appends the message before it
            // notifies listeners; the identity check keeps this from touching
            // anything else should that order ever change.
            const messages = this.agent.state.messages;
            if (messages.at(-1) === event.message) {
              this.setAgentMessages(messages.slice(0, -1));
            }
          } else if (!failed && !aborted && !emptyResponse) {
            // A complete frame is this turn's history, and the row it settled
            // as says so.
            if (settledAssistant) {
              this.transcript.appendAssistant(assistantId, event.message, settledAssistant);
            } else {
              this.transcript.appendMessage(assistantId, event.message);
            }
          } else {
            this.turnHadError = true;
            // Failed, interrupted or empty: the transcript keeps the text the
            // row showed and nothing provider replay may carry.
            if (settledAssistant) {
              this.transcript.appendAssistant(assistantId, event.message, settledAssistant);
            }
          }
          if (diagnosticError) {
            this.terminateParentTurn();
            this.emit({ type: "error", error: diagnosticError });
          }
        }
        break;
      }
      case "tool_execution_start": {
        const startedAt = Date.now();
        this.mainHandoffState.toolCalls += 1;
        this.clearAgentActivity();
        this.activeToolCalls.set(event.toolCallId, {
          toolName: event.toolName,
          args: event.args,
          startedAt,
        });
        this.emit({
          type: "tool_start",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        }, undefined, startedAt);
        break;
      }
      case "tool_execution_update":
        this.emit({
          type: "tool_update",
          toolCallId: event.toolCallId,
          partialResult: event.partialResult,
        });
        break;
      case "tool_execution_end":
        // The agent issues the follow-up provider request as soon as the tool
        // results are in, so this is the anchor for the next providerWaitMs.
        {
          const endedAt = Date.now();
          const activeTool = this.activeToolCalls.get(event.toolCallId);
          this.activeToolCalls.delete(event.toolCallId);
          if (
            this.activeToolCalls.size === 0 &&
            !this.disposed &&
            !this.runCancelled &&
            this.agentActivity?.phase !== "waiting-subagents"
          ) {
            this.setAgentActivity({ phase: "preparing", since: Date.now() });
          }
          const toolUsage = activeTool
            ? estimateToolTokenUsage(
                this.model,
                event.toolCallId,
                activeTool.toolName,
                activeTool.args,
                event.result,
                event.isError,
                endedAt,
              )
            : undefined;
          this.requestStartedAt = endedAt;
          this.emit({
            type: "tool_end",
            toolCallId: event.toolCallId,
            result: event.result,
            isError: event.isError,
            ...(toolUsage ? { toolUsage } : {}),
          }, undefined, endedAt);
          if (activeTool?.toolName === SUBAGENT_TOOL_NAME && isRecord(event.result)) {
            const details = event.result.details;
            const record = isRecord(details) && typeof details.delegationId === "string"
              ? this.delegations.get(details.delegationId)
              : undefined;
            if (record) {
              const snapshot = taskMessageSnapshot({
                ...activeTool,
                toolCallId: event.toolCallId,
                result: event.result,
                endedAt,
                ...(toolUsage ? { toolUsage } : {}),
              });
              record.taskMessage = snapshot;
              // A fast delegate may settle before its Task tool_end arrives.
              this.publishDelegationSettlement(record);
            }
          }
        }
        break;
      case "turn_end":
        if (
                    this.suppressProviderRetryRunEnd ||
          this.suppressSilentTurnRunEnd ||
          this.suppressProgressTurnRunEnd ||
          this.keepTurnOpenForDelegates()
        )
          break;
        const subagentUsage = this.turnSubagentUsage;
        this.turnSubagentUsage = undefined;
        this.emit({
          type: "turn_end",
          ...(subagentUsage ? { subagentUsage } : {}),
        });
        break;
      case "agent_end":
        // Nothing more can reach history in this run: a receipt still pending
        // here answers a result the loop replaced, dropped, or aborted. Drop it
        // unmarked so the report stays pending.
        this.deliveryReceipts.clear();
        // Input admitted after pi's last queue poll still belongs to this turn.
        // Continue after the current run settles; never wake the follow-up FIFO.
        // The boundary decision is evaluated once here; suppression below
        // still wins over a delegation resolution, exactly as before.
        const boundaryDecision = this.mainIdleBoundaryDecision();
        if (boundaryDecision === "continue") break;
        if (
                    this.suppressProviderRetryRunEnd ||
          this.suppressSilentTurnRunEnd ||
          this.suppressProgressTurnRunEnd ||
          boundaryDecision === "resolve-delegations"
        )
          break;
        // Positive finality settlement, before any boundary capture: the
        // queued-rebuild drain and the handoff below read the durable line
        // through the host, which fences that read to durability — and the
        // promotion frame precedes the capture request on the same ordered
        // sidecar pipe, so the fence waits for this row's append first.
        // Every gate above (continuation, suppression, delegation
        // resolution) has already proven this `agent_end` is the real end.
        this.promoteFinalAssistantResponse();
        // The terminal boundary runs the one boundary owner while the
        // session is still idle-safe: a queued manual operation drains
        // first — a request accepted mid-turn must not wait for an
        // unrelated later prompt, and a manually queued operation always
        // beats the automatic handoff below — then the runtime-owned
        // handoff runs its one attempt at this last safe boundary. This
        // runs inside the awaited `agent_end` listener, which the vendor
        // delivers before `finishRun()` clears `isStreaming`; no further
        // loop event can follow, so the run flag is not a gate here. An
        // installed handoff replaces the live context in place; the run
        // then ends normally — there is no model-facing ask to answer and
        // no continuation to force.
        {
          const handoffEnabled =
            !this.turnHadError &&
            !this.runCancelled &&
            this.sessionMainSelfHandoff.kind !== "off";
          await this.advanceMainContextAtBoundary(
            this.liveSessionContext().messages,
            { terminal: true, handoffEnabled },
          );
        }
        this.acceptingSteering = false;
        // The durable turn settled: a steer-carried binding must not leak
        // into the next turn. (The `break` continuation path above keeps the
        // turn open, so pending input there still applies mid-turn.)
        this.pendingSteerBinding = undefined;
        this.retainPendingSteering();
        this.autonomousExecution = false;
        this.clearAgentActivity();
        this.reportMutationTermination();
        this.emit({
          type: "agent_end",
          messageIds: [],
        });
        break;
      default:
        break;
    }
  }

  /**
   * Settle the run's last assistant row as its durable final response.
   *
   * Called only from the terminal `agent_end` arm, after the continuation
   * decision and every run-end suppression (provider retry, silent rerun,
   * progress rerun, delegation resolution) have passed — that arm is the
   * one place a bare pi `agent_end` becomes proof the execution really
   * ended. Promotion re-emits the candidate row byte-identical except
   * `responseFinality: "final"` (same id, content, usage, timestamps), so
   * the host applies it as the narrow same-row metadata transition it is;
   * the local transcript frame promotes in place. Both happen before the
   * boundary below drains a queued rebuild or captures a handoff, whose
   * durable read is fenced by the host until this append lands.
   */
  private promoteFinalAssistantResponse(): void {
    const candidate = this.finalityCandidate;
    this.finalityCandidate = undefined;
    if (!candidate) return;
    if (this.runCancelled || this.turnHadError || this.pendingMutationTermination) return;
    const promoted = promotedFinalRow(candidate);
    if (!promoted) return;
    this.emit({ type: "message_end", message: promoted });
    this.transcript.promoteAssistantFinality(promoted.id);
  }

  /**
   * The recovery guard stops the agent loop by terminating the tool batch, so
   * the turn would otherwise end on a failed tool card with nothing said. Give
   * it the same visible, retriable error row an empty response gets: the user
   * learns the agent stopped on purpose, and the UI keeps its continue
   * affordance (spec 18-line-anchored-edit-contract §9.3).
   */
  private reportMutationTermination(): void {
    const termination = this.pendingMutationTermination;
    if (!termination) return;
    this.pendingMutationTermination = undefined;
    const recovery = mutationTerminationAdvice(
      termination.kind,
      termination.lastErrorCode,
    );
    const message = mutationTerminationMessage(
      termination.kind,
      termination.target,
      termination.lastErrorCode,
    );
    const error = {
      code: "MUTATION_RETRY_BUDGET_EXHAUSTED",
      message,
      retriable: true,
      details: {
        kind: termination.kind,
        ...(termination.lastErrorCode
          ? { lastErrorCode: termination.lastErrorCode }
          : {}),
        recovery,
      },
    };
    this.terminateParentTurn();
    this.finalizeCurrentAssistant("error", error);
    this.emit({ type: "error", error });
  }

  /** Resolve a bubble left in "streaming" when the run dies without a
   * message_end (rejected prompt), so the transcript never sticks mid-stream. */
  private finalizeCurrentAssistant(
    status: "error" | "aborted",
    error?: ReturnType<typeof classifyAgentError>,
  ) {
    if (!this.currentAssistant) {
      if (status !== "error" || !error) return;
      this.currentAssistant = {
        id: randomUUID(),
        role: "assistant",
        content: "",
        createdAt: nowIso(),
        status,
        modelId: this.provider.modelId,
        providerId: this.provider.id,
        error,
        responseFinality: "non_final",
        isError: true,
      };
      this.emit({ type: "message_start", message: this.currentAssistant });
    } else {
      const responseDurationMs =
        this.streamStartedAt !== undefined
          ? Math.max(0, Date.now() - this.streamStartedAt)
          : undefined;
      const modelStreamDurationMs =
        (this.currentAssistant.modelStreamDurationMs ?? 0) +
        (responseDurationMs ?? 0);
      const responseOutputTokens =
        status === "aborted"
          ? estimateVisibleResponseOutputTokens(this.currentAssistant)
          : undefined;
      // The run died without message_end; the terminal boundary still ends
      // active thinking so the bubble never sticks mid-stream.
      const terminalThinking = this.thinkingPhase.finish();
      this.currentAssistant = {
        ...this.currentAssistant,
        status,
        ...(terminalThinking !== undefined
          ? { thinkingStatus: terminalThinking }
          : {}),
        ...(responseDurationMs !== undefined ? { responseDurationMs } : {}),
        ...(responseDurationMs !== undefined
          ? { modelStreamDurationMs }
          : {}),
        ...(responseOutputTokens !== undefined
          ? { responseOutputTokens }
          : {}),
        ...(error ? { error, isError: true } : {}),
      };
    }
    this.emit({ type: "message_end", message: this.currentAssistant });
    // The failure path is where a slow turn matters most: a provider that
    // burns its retries before giving up shows here as a large providerWaitMs.
    this.streamStartedAt = undefined;
    this.currentAssistant = undefined;
  }

  /** Keep a pre-flight user message in context so a reused runtime and the
   * next turn both see it, even though no provider request was made. */
  private keepPreflightUserMessage(incomingUserMessage: AgentMessage): void {
    const userMessageId = this.pendingUserMessageId || randomUUID();
    this.pendingUserMessageId = undefined;
    // The pre-flight message keeps its own image references: it is real
    // context even though no provider request carried it.
    this.transcript.appendMessage(
      userMessageId,
      incomingUserMessage,
      this.pendingUserImageReferences,
    );
    this.pendingUserImageReferences = undefined;
    this.setAgentMessages(this.liveSessionContext().messages);
  }
  private failCurrentPreflight(
    error: ReturnType<typeof classifyAgentError>,
  ): void {
    this.terminateParentTurn();
    this.finalizeCurrentAssistant("error", error);
    this.emit({ type: "error", error });
  }

  private failBeforeProviderRequest(
    incomingUserMessage: AgentMessage,
    error: ReturnType<typeof classifyAgentError>,
  ): void {
    this.keepPreflightUserMessage(incomingUserMessage);
    this.failCurrentPreflight(error);
  }

  async prompt(
    input: string | RuntimePrompt,
    userMessageId?: string,
    durableTurnId?: string,
  ): Promise<{ turnId: string }> {
    if (this.disposed) throw new Error("runtime disposed");
    this.assertNotRunning();
    const turnId = durableTurnId?.trim() || randomUUID();
    return this.trackTurnOperation(turnId, () =>
      this.promptTurn(input, userMessageId, turnId),
    );
  }

  private async promptTurn(
    input: string | RuntimePrompt,
    userMessageId: string | undefined,
    durableTurnId: string,
  ): Promise<{ turnId: string }> {
    // Record the user's own visible words at the real prompt ingress,
    // before any preflight, wrapping, or model call, and whether or not a
    // user message id was supplied: a delegate spawned by this turn — even
    // if this start then fails — reads exactly what the user wrote. Prompts
    // refused before entry (disposed or busy) are never recorded.
    this.visibleParentHistory.appendUserText(visibleUserTextFromPrompt(input));
    const selectedTools = this.selectedMcpTools(input);
    const modelInput = typeof input !== "string" && input.sessionMessage
      ? { ...input, text: formatSessionMessage(input.text, input.sessionMessage), sessionMessage: undefined }
      : input;
    this.retainPendingSteering();
    const nextTurnId = durableTurnId;
    this.turnId = nextTurnId;
    this.acceptingSteering = true;
    this.gracefulStopRequested = false;
    this.runCancelled = false;
    this.turnSubagentUsage = undefined;
    // Capabilities and path-scoped instruction claims belong to one prompt.
    this.subagentOverrideProviders = {};
    this.resetDeferredToolsForPrompt();
    if (selectedTools.length) {
      this.activateDeferredTools(selectedTools);
      this.setAgentTools(this.activeTools());
    }
    this.refreshResumablePrompt();
    this.pathInstructionClaims.clear();
    // Mint the row identity at acceptance when the caller supplied none, so
    // the registered anchor and the transcript row share one stable id
    // instead of diverging between acceptance and delivery.
    this.pendingUserMessageId = userMessageId ?? randomUUID();
    this.contextInputTracker.registerAccepted(
      messageContextInputId(this.pendingUserMessageId),
    );
    // The prompt's attachments become image blocks in the message the agent
    // appends; keep the `@path` each of them replaced for a later rebuild.
    this.pendingUserImageReferences =
      typeof modelInput === "string"
        ? undefined
        : imageBlockReferences(modelInput);
    this.resetRunRecoveryState();
    this.autonomousExecution = false;
    // Main resolves this provenance from the Host ledger. Never infer it from
    // prompt text, model output, extension content, or restored history.
    const origin = typeof input === "string" ? undefined : input.sessionMessage;
    this.allowSilentCompletion = origin?.kind === "completion" &&
      origin.targetSessionId === this.sessionId &&
      Boolean(origin.messageId?.trim() && origin.replyToMessageId?.trim());
    this.turnEpoch += 1;
    this.abortDelegationsFromPreviousTurns();
    this.requestStartedAt = Date.now();
    this.setAgentActivity({ phase: "starting", since: Date.now() });
    // This prompt run's own steering control, minted before any wait of
    // the run can register; disposed in the finally below on every exit
    // (normal completion, early return, abort, fatal error).
    const runControl = this.mintMainRunControl();
    try {
      const content = promptContent(modelInput);
      const incomingUserMessage: AgentMessage = {
        role: "user",
        content,
        timestamp: Date.now(),
      };
      if (this.contextExceedsHardLimit([incomingUserMessage])) {
        this.failBeforeProviderRequest(incomingUserMessage, {
          code: "CONTEXT_TOO_LARGE",
          message: CONTEXT_TOO_LARGE_MESSAGE,
          retriable: false,
        });
        return { turnId: this.turnId };
      }
      await this.extensionBeforeAgentStart(modelInput);
      if (this.runCancelled || this.disposed) {
        this.keepPreflightUserMessage(incomingUserMessage);
        throw turnAbortedError("Turn aborted during extension hooks");
      }
      if (typeof modelInput === "string") {
        await this.agent.prompt(modelInput);
      } else {
        // pi's `(text, images)` form appends every image after the text; the
        // message form keeps an inline image block where the user placed it,
        // which is the same content `promptContent` already built above.
        await this.agent.prompt(incomingUserMessage);
      }
      await this.waitForIdleAndSteering();
      void this.extensionRunner?.emit("agent_settled", { type: "agent_settled" });

      if (!(await this.runPendingRecoveries())) return { turnId: this.turnId };
      if (this.turnHadError) {
        this.terminateParentTurn();
        return { turnId: this.turnId };
      }
      await this.resumeAfterDelegations();
    } catch (err) {
      const classifiedError = classifyAgentError(err);
      const diagnosticError =
        classifiedError.code === "TURN_ABORTED"
          ? classifiedError
          : this.providerErrorWithDiagnostics(
              classifiedError,
              "request",
              this.requestStartedAt !== undefined
                ? Math.max(0, Date.now() - this.requestStartedAt)
                : undefined,
            );
      this.terminateParentTurn();
      this.finalizeCurrentAssistant(
        classifiedError.code === "TURN_ABORTED" ? "aborted" : "error",
        classifiedError.code === "TURN_ABORTED" ? undefined : diagnosticError,
      );
      if (classifiedError.code === "TURN_ABORTED") throw err;
      throw Object.assign(new Error(diagnosticError.message), diagnosticError);
    } finally {
      this.disposeMainRunControl(runControl);
    }
    return { turnId: this.turnId };
  }

  private async extensionBeforeAgentStart(input: string | RuntimePrompt): Promise<void> {
    const runner = this.extensionRunner;
    if (!runner) return;
    this.extensionProviderHeaders = undefined;
    if (runner.hasHandlers("before_provider_headers")) {
      // Handlers edit the headers object in place, as they do in the pi CLI.
      const headers: Record<string, string> = { ...(this.provider.headers ?? {}) };
      await runner.emit("before_provider_headers", { type: "before_provider_headers", headers });
      if (this.runCancelled || this.disposed) return;
      this.extensionProviderHeaders = { ...headers };
    }
    if (!runner.hasHandlers("before_agent_start")) return;
    const base = this.composeSystemPrompt();
    const prompt = await runner.emitBeforeAgentStart(
      typeof input === "string" ? input : input.text,
      base,
    );
    this.setAgentSystemPrompt(prompt ?? base);
  }
  /**
   * `before_provider_request` rides pi-ai's `onPayload`, `after_provider_response`
   * its `onResponse`, and the per-turn `before_provider_headers` result merges
   * into the request headers (spec 16 §6).
   */
  private withExtensionProviderHooks(
    options: SimpleStreamOptions,
    model: Model<any>,
  ): SimpleStreamOptions {
    const runner = this.extensionRunner;
    if (!runner) return options;
    const next: SimpleStreamOptions = { ...options };
    if (this.extensionProviderHeaders) {
      next.headers = mergeProviderHeaders(options.headers, this.extensionProviderHeaders);
    }
    if (runner.hasHandlers("before_provider_request")) {
      next.onPayload = async (payload, payloadModel) => {
        const base = await options.onPayload?.(payload, payloadModel);
        const current = base ?? payload;
        const replaced = await runner.emit<unknown>(
          "before_provider_request",
          { type: "before_provider_request", payload: current },
          (_acc, value) => value,
        );
        return replaced ?? base;
      };
    }
    if (runner.hasHandlers("after_provider_response")) {
      next.onResponse = async (response, responseModel) => {
        await options.onResponse?.(response, responseModel);
        void runner.emit("after_provider_response", {
          type: "after_provider_response",
          response,
          model: model as unknown,
        });
      };
    }
    return next;
  }

  /**
   * Same rejection the sidecar gives a second `agent.prompt` while a turn is
   * active, raised before any turn state is touched. pi's own busy check
   * would throw later, after `turnId`/`turnEpoch` had already moved on, and
   * that throw finalized the running assistant message as an error.
   */
  private assertNotRunning(): void {
    if (!this.getStatus().isRunning) return;
    throw Object.assign(new Error("session already has an active turn"), {
      rpcCode: -32000,
      errorCode: "AGENT_BUSY",
    });
  }

  /** Resolve attachments against the configuration of the running turn. */
  steeringContext(expectedTurnId: string): { projectPath?: string; remoteWorkspace?: { hostKey: string; path: string } } {
    if (
      this.disposed || !this.acceptingSteering || this.runCancelled ||
      this.turnHadError || !this.getStatus().isRunning ||
      !expectedTurnId || expectedTurnId !== this.turnId
    ) {
      throw Object.assign(new Error("The target turn is no longer accepting input"), {
        errorCode: "TURN_NOT_FOUND",
      });
    }
    return { projectPath: this.projectPath, ...(this.remoteWorkspace ? { remoteWorkspace: this.remoteWorkspace } : {}) };
  }

  steer(input: RuntimePrompt, expectedTurnId: string, message: UiMessage, binding?: SteerModelBinding): { accepted: boolean; turnId: string } {
    this.steeringContext(expectedTurnId);
    // A steer may carry the send-time model selection resolved by Electron
    // main. Stash it for the next provider-request boundary of this same
    // durable turn: the in-flight request keeps its binding, the latest steer
    // before the boundary wins, and steering mechanics are untouched.
    if (binding && typeof binding.provider?.modelId === "string" && binding.provider.modelId.length > 0) {
      this.pendingSteerBinding = binding;
    }
    const queued: AgentMessage = { role: "user", content: promptContent(input), timestamp: Date.now() };
    const toolNames = this.selectedMcpTools(input);
    // Every fallible preparation is computed BEFORE the enqueue: the
    // metadata, the image references (a steer is real user input like
    // any prompt: keep the `@path` its image blocks replaced, so a
    // rebuild restores the reference, not only the bytes it drops),
    // and the visible row text.
    const imageReferences = imageBlockReferences(input);
    const visibleText = visibleParentTextFromRow(message, "user");
    // Enqueue first: pi's acceptance is the steer becoming real. If it
    // throws, nothing is registered — no pending entry, no causal
    // registration, no wake, no echo — so a failed enqueue can never
    // strand a ghost pending steer. A failure AFTER this point leaves
    // the steer accepted and queued in pi, still unconsumed; it is
    // never re-enqueued.
    this.agent.steer(queued);
    // pi accepted the message: register it in the run's pending
    // lifecycle FIRST (the causal registration rides its seam), with
    // the wake in `finally` so even a throwing registration callback
    // cannot strand this run's waits. Consumption is recorded only
    // when the loop delivers it, never at this echo.
    const lifecycle = this.activeSteerLifecycle;
    try {
      lifecycle?.register(queued, {
        id: message.id,
        toolNames,
        imageReferences,
      });
    } finally {
      // Accepted and enqueued: wake every TaskWait of THIS run (and
      // no other run's) through its single control. Rejected steers
      // threw in `steeringContext` above and never reach here.
      this.activeMainRunControl?.wakeWaiters();
    }
    // Record the steered words from the durable row the caller persisted
    // for this steer, at this validated ingress. The row is authoritative
    // even when blank or disqualified (e.g. a sessionMessage steer): the
    // steer input's model text can carry `@path`/paste expansions the
    // visible row does not, so it must never substitute for the row.
    this.visibleParentHistory.append(visibleText);
    // Main persists this echo through the same outbox as assistant messages.
    // The echo is acceptance only: it carries no generation anchor and does
    // not advance consumption.
    this.emit({ type: "message_start", message }, undefined, undefined, null);
    this.emit(
      {
        type: "message_end", message,
        ...(this.currentAssistant?.status === "streaming"
          ? { precedingAssistant: { ...this.currentAssistant } } : {}),
      },
      undefined,
      undefined,
      null,
    );
    return { accepted: true, turnId: this.turnId! };
  }

  private retainPendingSteering(): void {
    this.agent.clearSteeringQueue();
    const lifecycle = this.activeSteerLifecycle;
    for (const [message, pending] of [...(lifecycle?.entries() ?? [])]) {
      // Retention is this input's admission into the model context: the
      // loop will never deliver it (its run is ending), so record
      // consumption here, in acceptance order, before the map clears. The
      // tracker watermark only moves forward, so an older retained steer
      // can never pull the anchor back behind a newer consumed input.
      this.contextInputTracker.recordConsumed(messageContextInputId(pending.id));
      if (!this.agent.state.messages.includes(message)) this.setAgentMessages([...this.agent.state.messages, message]);
      this.transcript.appendMessage(pending.id, message, pending.imageReferences);
    }
    lifecycle?.clear();
    // Retained input is admitted into the transcript above, so its queued
    // objects are consumed at this boundary; delivered marks belong to
    // this run only. Marks are never carried into the next run, whose
    // first rebuild re-derives them from provenance.
    this.carriedSteering.clear();
    this.deliveredSteering.clear();
    this.carriedRowIds.clear();
  }
  private async waitForIdleAndSteering(): Promise<void> {
    await this.agent.waitForIdle();
    if (!this.acceptingSteering || this.runCancelled || this.turnHadError) {
      this.retainPendingSteering();
      return;
    }
    // Recovery owns the next request when the previous response failed. Its
    // continuation will consume steering after repairing the context/backoff.
    if (this.suppressProviderRetryRunEnd ||
        this.suppressSilentTurnRunEnd || this.suppressProgressTurnRunEnd) return;
    while (this.mainIdleBoundaryDecision() === "continue") {
      this.steeringContinuation = true;
      try {
        await this.agent.continue();
        await this.agent.waitForIdle();
        // The steering continuation may itself finish with a recoverable
        // provider/silent/overflow/progress failure. Let runPendingRecoveries
        // repair that assistant tail before another steering continuation.
        if (
                    this.suppressProviderRetryRunEnd ||
          this.suppressSilentTurnRunEnd ||
          this.suppressProgressTurnRunEnd
        ) return;
      } finally {
        this.steeringContinuation = false;
      }
    }
  }

  async abort(): Promise<void> {
    // A queued rebuild would otherwise wait for a turn that never resumes.
    this.contextCheckpoints.cancel();
    const turnId = this.turnId;
    const settlement = turnId
      ? this.activeTurnSettlements.get(turnId)
      : undefined;
    this.acceptingSteering = false;
    this.pendingSteerBinding = undefined;
    this.gracefulStopRequested = false;
    // Explicit user cancellation aborts any in-flight handoff summary and
    // fences off its install: the next prompt must not install a handoff
    // the user cancelled. A checkpoint already durably installed is
    // unaffected — it was persisted before this abort and never rolls back.
    this.mainHandoffRunner.cancel();
    this.mainHandoffAttemptEpoch += 1;
    this.runCancelled = true;
    // Wake first; disposal is NOT synchronous here — the settling
    // prompt's `finally` (`disposeMainRunControl`) disposes as the
    // turn unwinds, after `await settlement` below.
    this.activeMainRunControl?.wakeWaiters();
    this.extensionRunner?.cancelPending();
    this.resolvePendingAskTools();
    this.abortRunningDelegations();
    this.turnSubagentUsage = undefined;
    this.agent.abort();
    this.providerRetryAbort?.abort();
    await settlement;
  }

  private trackTurnOperation<T>(
    turnId: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    let settle!: () => void;
    const settlement = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.activeTurnSettlements.set(turnId, settlement);
    let result: Promise<T>;
    try {
      result = operation();
    } catch (error) {
      if (this.activeTurnSettlements.get(turnId) === settlement) {
        this.activeTurnSettlements.delete(turnId);
      }
      settle();
      throw error;
    }
    return result.finally(() => {
      if (this.activeTurnSettlements.get(turnId) === settlement) {
        this.activeTurnSettlements.delete(turnId);
      }
      settle();
    });
  }

  /** Ask pi-agent-core to stop after the current assistant/tool turn. */
  requestGracefulStop(): { requested: boolean } {
    if (this.disposed || !this.agent.state.isStreaming) {
      return { requested: false };
    }
    this.acceptingSteering = false;
    this.gracefulStopRequested = true;
    return { requested: true };
  }

  getStatus(): AgentStatus {
    return {
      sessionId: this.sessionId,
      isRunning:
        this.agent.state.isStreaming || this.agentActivity !== undefined,
      currentTurnId: this.turnId,
      modelId: this.provider.modelId,
      pendingToolConfirmations: 0,
      // Live-truth seam (ADR 0353): persisted `running` markers are genuine only while named here.
      executingDelegationIds: [...this.runningDelegationIds()],
      ...(this.agentActivity ? { activity: this.agentActivity } : {}),
    };
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    const runner = this.extensionRunner;
    this.extensionRunner = undefined;
    const closingExtensions = runner?.dispose();
    // Emit the queued rebuild's terminal event while the sink is still open.
    this.contextCheckpoints.cancel();
    this.streamSink.dispose();
    this.disposed = true;
    this.acceptingSteering = false;
    this.pendingSteerBinding = undefined;
    this.runCancelled = true;
    this.activeMainRunControl?.wakeWaiters();
    this.activeMainRunControl?.dispose();
    this.activeMainRunControl = undefined;
    this.activeSteerLifecycle?.clear();
    this.activeSteerLifecycle = undefined;
    for (const record of this.delegations.values()) record.runControl?.dispose();
    this.resolvePendingAskTools();
    this.abortRunningDelegations();
    this.delegationWaitTargets = undefined;
    this.wakeWaiters.clear();
    this.deliveryReceipts.clear();
    this.pathInstructionClaims.clear();
    this.failedHostToolCalls.clear();
    this.mutationFailureCounts.clear();
    this.mutationRecoveryGraces.clear();
    this.mutationOwners.clear();
    this.delegateCallContexts.clear();
    this.delegateMutationTerminations.clear();
    this.pendingMutationTermination = undefined;
    this.terminatingToolCalls.clear();
    this.delegateToolCalls.clear();
    this.appendedDelegationRowIds.clear();
    this.mainHandoffRunner.dispose();
    this.mainHandoffAttemptEpoch += 1;
    this.gracefulStopRequested = false;
    this.hostCloseUnsubscribe?.();
    this.hostCloseUnsubscribe = undefined;
    this.agent.abort();
    this.providerRetryAbort?.abort();
    this.cleanupActiveToolProgress();
    await closingExtensions;
    // Release pi-ai's per-session provider state (Anthropic message-thread
    // continuation, strict-tool downgrades) once nothing can send for it.
    cleanupSessionResources(this.sessionId);
  }
}
