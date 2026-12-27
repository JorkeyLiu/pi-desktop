/** Shared public types grouped by the owning application domain. */
import type { AppError } from "../errors.js";
import type { PlanExecution, PlanningStateEvent } from "./plans.js";
import type { ContextCompactionFallback, ContextCompactionMark, ContextCompactionReason, ContextCompactionStrategy, ContextRebuildMode } from "./sessions.js";
import type { HandoffActivityStatus } from "../handoff-activity.js";
import type { AgentStatus } from "./sessions.js";
import type { MessageUsage, ToolTokenUsage, UiMessage, VoiceOrigin } from "./messages.js";
import type { PermissionDecision, Risk } from "./permissions.js";
import type { ModelSelectionSource, SessionThinkingLevel, ThinkingLevel } from "./models.js";
import type { RacpPermissionMode } from "../racp.js";

export type AgentPromptRequest = {
  sessionId: string;
  content: string;
  /** Host-owned collaboration delivery; its durable record supplies the input. */
  sessionMessageId?: string;
  /** Attachments are resolved by Electron main and never trusted by the sidecar. */
  attachments?: AgentPromptAttachment[];
  /**
   * When set, truncate the durable transcript to this many leading messages
   * before appending the new user turn. Used by regenerate / edit-resend so
   * the branch replaces the tail instead of stacking a duplicate turn.
   *
   * Prefer `truncateFromMessageId`: a count is only correct when the renderer
   * holds the entire history, and it is kept for older callers.
   */
  truncateBefore?: number;
  /**
   * Identity of the first message to drop. The host resolves it against its own
   * transcript, so a bounded window or a deduplicated renderer array cannot
   * shift the cut. Takes precedence over `truncateBefore`.
   */
  truncateFromMessageId?: string;
  /**
   * Renderer-chosen id for the new user message (D288). The renderer inserts
   * the row under this id before the host round trip, and the host persists
   * and echoes the durable row under the same id so the echo replaces the
   * optimistic row in place instead of adding a second one. Must be a UUID
   * that is not already in the session; anything else is ignored and the host
   * mints its own.
   */
  messageId?: string;
  /** Main-trusted source metadata for a Live Voice work admission. */
  voiceOrigin?: VoiceOrigin;
  /**
   * Renderer snapshot of the chat session visible when the prompt was sent.
   * Electron installs it before asynchronous turn setup for notification
   * suppression; missing, null, or mismatched values fail safe.
   */
  viewingSessionId?: string | null;
  /**
   * Per-turn permission ceiling override (spec §7.3): the effective mode the
   * remote layer computed for this specific turn, which the runtime must apply
   * for tool decisions instead of the session's stored mode. Absent means the
   * session's stored mode is used. Accepted only when the requested mode is
   * narrower than or equal to the session's mode; a wider request is refused
   * before the turn starts. The bridge forwards this end-to-end so the
   * host-core scoping (still pending, R1 leftover) can enforce it turn-locally
   * once it lands.
   */
  permissionMode?: RacpPermissionMode;
};

export type AgentPromptAttachment = {
  path: string;
  name: string;
  kind: "image" | "file";
  mimeType?: string;
  size?: number;
  /**
   * The `@path` text this attachment occupies inline in `content`. Electron main
   * fills it for an attachment the user's draft placed between words, so the
   * runtime keeps the image block at that position instead of trailing the
   * prompt text. Absent for older callers and formatted messages.
   */
  inlinePath?: string;
};

export type AgentSteerRequest = Pick<
  AgentPromptRequest,
  "sessionId" | "content" | "attachments" | "messageId" | "voiceOrigin"
> & {
  expectedTurnId: string;
  /**
   * Renderer-observed model selection at send time. Electron main resolves a
   * changed selection to a full provider binding and delivers it with the
   * steer, so the running turn's next provider request uses it; an absent or
   * unchanged selection keeps the running binding. It never creates Host
   * queue rows and never changes queue configuration; the explicit queue path
   * and the queued next turn still follow the persisted selection.
   */
  modelSelection?: {
    providerId?: string;
    modelId?: string;
    /**
     * Origin of this selection, beside the model fields it describes
     * (`"user"` only for an explicit Composer choice). Absent/null/unknown
     * is automatic and never counts as `"user"`. See `ModelSelectionSource`.
     */
    modelSelectionSource?: ModelSelectionSource | null;
    thinkingLevel?: SessionThinkingLevel;
  };
};

export type AgentPromptResponse = {
  accepted: boolean;
  turnId: string;
};

export type AgentExecuteApprovedPlanRequest = {
  sessionId: string;
  turnId: string;
  execution: PlanExecution;
};

export type AgentExecuteApprovedPlanResponse = {
  accepted: boolean;
  turnId: string;
};

export type AgentAbortRequest = {
  sessionId: string;
  turnId?: string;
};

/** Request a stop at the next completed agent turn boundary. */
export type AgentStopRequest = {
  sessionId: string;
  turnId?: string;
};

export type AgentStopResponse = {
  requested: boolean;
};

/** One entry of the Host-owned turn queue as the renderer mirrors it (D386). */
export type QueuedTurnSummary = {
  id: string;
  sessionId: string;
  content: string;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  position: number;
  /** Set only for promoted entries; entries arrive in delivery order. */
  priority?: number;
  createdAt: string;
};

export type AgentQueuePushRequest = {
  sessionId: string;
  content: string;
  sessionMessageId?: string;
  userMessageId?: string;
  voiceOrigin?: VoiceOrigin;
  attachments?: AgentPromptAttachment[];
  idempotencyKey?: string;
};

export type AgentQueueChangedEvent = {
  sessionId: string;
  entries: QueuedTurnSummary[];
};

export type AgentCompactRequest = {
  sessionId: string;
};

export type AgentCompactResponse = {
  accepted: boolean;
};

/**
 * Ask the runtime to rebuild this session's model context deterministically
 * from the raw task flow, ignoring earlier checkpoints. The reply only reports
 * that the request was accepted and queued: the rebuild runs at the next safe
 * turn boundary, or immediately when the session is idle, and reports through
 * `compaction_start` / `compaction_end` with `strategy: "task_flow"`.
 *
 * `mode` selects the projection. Omitted means `task_flow`, so every caller
 * written before the mode existed keeps the behavior it requested.
 */
export type AgentRebuildContextRequest = {
  sessionId: string;
  mode?: ContextRebuildMode;
  /**
   * Durable id of the last message the rebuild projects. Messages from the
   * start through this one (inclusive) are rebuilt; every message after it
   * stays verbatim raw behind the checkpoint boundary. Absent means the
   * whole transcript is projected, exactly as before.
   */
  anchorMessageId?: string;
};

export type AgentRebuildContextResponse = {
  accepted: boolean;
};

/**
 * Undo the current task-flow rebuild. The reply reports acceptance, not
 * application: the inverse checkpoint installs at the next safe turn boundary,
 * or immediately when the session is idle, and reports through
 * `compaction_start` / `compaction_end` with `strategy: "context_restore"`.
 */
export type AgentUndoContextRebuildRequest = {
  sessionId: string;
};

export type AgentUndoContextRebuildResponse = {
  accepted: boolean;
};

export type ToolPermissionRequest = {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  argsPreview: unknown;
  risk: Risk;
  reason: string;
  /** Subagent that asked, when the call came from a delegate (ADR 0062). */
  agentName?: string;
  /** `Task` call that spawned the asking delegate. */
  parentToolCallId?: string;
  /** Immediate tool parent when this request came from nested execution. */
  nestedParentToolCallId?: string;
};

export type ToolPermissionResolution = {
  requestId: string;
  decision: PermissionDecision;
};

/** A selectable asktool answer: a plain label or a label with supporting copy. */
export type AskToolOption =
  | string
  | {
      label: string;
      description?: string;
    };

/** Maximum length of one asktool prompt, counted in Unicode code points. */
export const MAX_ASK_TOOL_QUESTION_CHARS = 300;

export function isAskToolQuestionWithinLimit(question: string): boolean {
  let characterCount = 0;
  for (const _character of question) {
    if (characterCount >= MAX_ASK_TOOL_QUESTION_CHARS) return false;
    characterCount += 1;
  }
  return true;
}

/** Normalize a model-provided asktool option and discard malformed/empty values. */
export function normalizeAskToolOption(value: unknown): AskToolOption | undefined {
  if (typeof value === "string") {
    const label = value.trim();
    return label || undefined;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const option = value as Record<string, unknown>;
  const label = typeof option.label === "string" ? option.label.trim() : "";
  if (!label) return undefined;
  const description =
    typeof option.description === "string" ? option.description.trim() : "";
  return description ? { label, description } : { label };
}

export function askToolOptionLabel(option: AskToolOption): string {
  return typeof option === "string" ? option : option.label;
}

export function askToolOptionDescription(
  option: AskToolOption,
): string | undefined {
  if (typeof option === "string") return undefined;
  const description = option.description?.trim();
  return description || undefined;
}

/** A model-created question shown in the inline asktool card. */
export type AskToolQuestion = {
  question: string;
  options: AskToolOption[];
  multiSelect?: boolean;
};

export type AskToolRequest = {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  questions: AskToolQuestion[];
};

/**
 * Every interactive request one session is currently waiting on. Host state,
 * not connection state: a renderer that reloaded reads this instead of holding
 * a card that no longer exists, and it stays empty for a session with nothing
 * pending.
 */
export type PendingInteractiveRequests = {
  asks: AskToolRequest[];
  permissions: ToolPermissionRequest[];
};

/** `null` means the user skipped that question or declined the whole prompt. */
export type AskToolResolution = {
  requestId: string;
  sessionId: string;
  answers: Array<string[] | null>;
};

/** Stable model-facing serialization for one asktool result. */
export function formatAskToolOutput(
  questions: AskToolQuestion[],
  answers: Array<string[] | null>,
): string {
  return questions
    .map((question, index) => {
      const answer = answers[index]?.join("、") ?? "";
      return `${question.question}：${answer}`;
    })
    .join("\n---\n");
}

export type AgentEvent =
  | { type: "agent_start" }
  | { type: "agent_end"; messageIds: string[] }
  | { type: "turn_start" }
  | { type: "usage"; usage: MessageUsage }
  | { type: "turn_end"; subagentUsage?: MessageUsage }
  | { type: "message_start"; message: UiMessage }
  | {
      type: "message_update";
      message: UiMessage;
      deltaText?: string;
      deltaThinking?: string;
      /**
       * Append-only streaming frame. Growing `content` / `thinking` are omitted
       * from `message`; apply `deltaText` / `deltaThinking` onto the live row.
       * Snapshot replacements omit this field and still carry a full `message`.
       */
      stream?: "delta";
      resetText?: boolean;
      resetThinking?: boolean;
    }
  | { type: "message_end"; message: UiMessage; precedingAssistant?: UiMessage; replacesMessageId?: string }
  | { type: "user_message_persisted"; optimisticMessageId: string; message: UiMessage }
  /**
   * Metadata-only update after a regenerate branch archive. The host stamps the
   * root message with its revision family and current revision; the renderer
   * patches an already visible row in place. It never carries a body, never
   * appends a row, and never changes message_end semantics.
   */
  | {
      type: "message_revision_updated";
      messageId: string;
      revisionRootId: string;
      revisionCount: number;
      activeRevision: number;
    }
  | { type: "tool_start"; toolCallId: string; toolName: string; args: unknown }
  /**
   * A transient, non-persisted report of one call's preparation: the model has
   * settled its identity, and possibly finished writing its arguments, while
   * nothing has run. The first frame for a call lets a renderer place its row at
   * the call's chronological position; the frame with `ready` ends argument
   * generation. `tool_start` follows once the call actually executes and carries
   * the real arguments, replacing that row in place.
   */
  | {
      type: "tool_prepare";
      toolCallId: string;
      toolName: string;
      /**
       * Bounded, whitespace-collapsed `description` parsed from the partial
       * arguments of a delegation start call, so its card can name the work
       * before the call executes. Never the raw streamed arguments.
       */
      taskTitle?: string;
      /**
       * The model finished writing this call's arguments. The call is fully
       * prepared but has not executed: the row stops its preparing pulse and
       * states no execution outcome. Omitted on the first frame.
       */
      ready?: boolean;
    }
  | { type: "tool_update"; toolCallId: string; partialResult?: unknown }
  | {
      type: "tool_end";
      toolCallId: string;
      result: unknown;
      isError?: boolean;
      toolUsage?: ToolTokenUsage;
      /**
       * Provider-issued id of this call, stamped by the trusted Runtime on
       * this internal event — never copied from the tool-provided `result`
       * (including any `details` inside it). Host persistence carries it to
       * the persisted tool row's top-level `providerToolCallId` only; it is
       * not execution identity and enters no tool body or plugin return.
       */
      providerToolCallId?: string;
    }
  | ({ type: "planning_state" } & Omit<PlanningStateEvent, "sessionId">)
  | { type: "tool_permission_request"; request: ToolPermissionRequest }
  | { type: "asktool_request"; request: AskToolRequest }
  | {
      type: "compaction_start";
      reason: ContextCompactionReason;
      /**
       * Compaction family this request belongs to. `task_flow` marks a
       * deterministic rebuild: the start event is emitted when the rebuild
       * actually runs at its safe boundary, never when the request is queued.
       */
      strategy?: ContextCompactionStrategy;
    }
  | {
      type: "compaction_end";
      reason: ContextCompactionReason;
      ok: boolean;
      /** Present whenever the start named a family; `task_flow` end failures
       * already carry it, so the renderer never leaves the queued state. */
      strategy?: ContextCompactionStrategy;
      tokensBefore?: number;
      firstKeptMessageId?: string;
      willRetry: boolean;
      fallback?: ContextCompactionFallback;
      /** Present when a checkpoint was installed: it feeds the transcript row
       * and the context inspector. */
      mark?: ContextCompactionMark;
      error?: { code: string; message: string };
    }
  | {
      /**
       * One transient frame of a real self-handoff generation attempt
       * (main or delegate). Emitted only while a summary send is actually
       * in flight or retrying, plus one terminal frame per operation;
       * never persisted as a transcript row and never carrying summary
       * text. The envelope carries session/delegation identity; the
       * status carries the stable `operationId`, candidate `generation`,
       * `attempt`/`maxAttempts`, the real `startedAt` origin, and on
       * terminal frames whether the run automatically continued.
       */
      type: "handoff_activity";
      status: HandoffActivityStatus;
    }
  | { type: "error"; error: AppError }
  | { type: "status"; status: AgentStatus };

export type AgentEventEnvelope = {
  sessionId: string;
  turnId?: string;
  ts: number;
  event: AgentEvent;
  /**
   * Set on every event emitted from inside a subagent (ADR 0062): the `Task`
   * tool call that owns the delegate. Main tags persisted rows with it and
   * skips the turn-lifecycle handling that belongs to the parent alone.
   */
  parentToolCallId?: string;
  /** Immediate nested-tool parent; never identifies subagent ownership. */
  nestedParentToolCallId?: string;
  /** Definition name of the emitting subagent. */
  agentName?: string;
  /**
   * Stable first-announcement coordinate stamped once by the owning agent
   * process. Every frame derived from the same logical row reuses it.
   */
  announceOrder?: number;
  /**
   * Identity of the user input frozen for the generation this envelope
   * belongs to, in the allocator's identity format: `message:<id>` for a
   * user row, `tool:<parentToolCallId>` for a child's first generation.
   * Resolved by the allocator to that input's own raw stamp (its anchor).
   * Absent on legacy producers and on input-echo envelopes.
   */
  contextInputId?: string;
  /**
   * The consumed input's own raw stamp, resolved by the announcement
   * allocator from `contextInputId` (its `contextAnchor` on derived rows).
   * Filled by the allocator at attach; a producer never sets it directly.
   * Absent on user-input echoes and on legacy envelopes.
   */
  contextAnchor?: number;
};

/**
 * Emergency stop of exactly one running subagent, requested directly by the
 * user from that child's task card, transcript-tab footer, or dock row.
 * There is no stop-all form (an omitted or multi-id list is rejected along
 * the whole route). The runtime kernel still stops only records that are
 * still running, so a settled or unknown id is a no-op rather than an
 * error. User-direct message input is separate: `agentSteerSubagent` for a
 * running delegation and `agentContinueSubagent` for a settled one.
 */
export type AgentStopSubagentsRequest = {
  sessionId: string;
  /** Exactly one delegation id: the running child to stop. */
  delegationIds: string[];
};

export type AgentStopSubagentsResponse = {
  /** Ids whose cancellation was requested but not yet confirmed. */
  pending: string[];
};


/**
 * User-direct text input to a running subagent at any depth of the
 * delegation chain (ADR 0353). `messageId` is the caller's idempotency key:
 * a repeated delivery with the same id is accepted without re-applying the
 * steering. `expectedTurnId`, when present, must match the target's owning
 * turn or the request fails closed as stale. `attachments` restores the
 * historical child image input: an image-only steer (empty `content` with at
 * least one valid image) is allowed; the runtime caps images per request.
 */
export type AgentSteerSubagentRequest = {
  sessionId: string;
  delegationId: string;
  content: string;
  messageId: string;
  expectedTurnId?: string;
  attachments?: AgentPromptAttachment[];
};

export type AgentSteerSubagentResponse = {
  accepted: true;
  delegationId: string;
  turnId?: string;
};

/**
 * User-direct text input that resumes a settled subagent chain (ADR 0353).
 * Spawns a fresh delegation on the settled chain through the normal
 * spawn/resume lifecycle; it never awakens an ended parent. Same
 * idempotency (`messageId`) and stale-turn (`expectedTurnId`) contract as
 * {@link AgentSteerSubagentRequest}.
 */
export type AgentContinueSubagentRequest = {
  sessionId: string;
  delegationId: string;
  content: string;
  messageId: string;
  expectedTurnId?: string;
  attachments?: AgentPromptAttachment[];
};

export type AgentContinueSubagentResponse = {
  accepted: true;
  /** The newly spawned delegation id (the resumed chain's next run). */
  delegationId: string;
  turnId?: string;
};
