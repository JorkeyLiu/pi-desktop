/**
 * Subagents: bounded delegate agent loops spawned by the `Task` tool (ADR 0062).
 *
 * A delegate is a second pi `Agent` inside the same sidecar process, with its
 * own system prompt, its own (possibly pinned) provider/model, and only the
 * tools its definition declares. It shares the session's host connection, so
 * every tool call it makes goes through the same host-core permission and
 * containment path as the parent's.
 *
 * Two boundaries define the design:
 * - The parent's model context only ever gains the delegate's final report
 *   (and a one-line heartbeat while it runs). Child messages and tool rows
 *   are emitted for the transcript and persisted for review, but the session
 *   runtime filters them out when it rebuilds model context.
 * - A delegate's lifecycle never reaches Electron main's turn handling. It
 *   runs in the background under the session runtime (ADR 0089 / D328):
 *   `Task` starts it and returns, `TaskWait` may converge early, and when it
 *   finishes the runtime delivers the report to the parent even if the parent
 *   already stopped calling tools. Only user Stop or `TaskStop` aborts it.
 */

import { estimateVisibleResponseOutputTokens } from "./response-token-estimate.js";
import { randomUUID } from "node:crypto";
import {
  Agent,
  type AfterToolCallContext,
  type AfterToolCallResult,
  type AgentEvent,
  type AgentLoopTurnUpdate,
  type AgentMessage,
  type AgentTool,
  type AgentTurnContext,
  type PrepareNextTurnContext,
} from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  AssistantMessageEvent,
  ImageContent,
  UserMessage,
} from "@earendil-works/pi-ai";
import { GenerationThroughputSampler } from "./generation-throughput.js";
import {
  addUsage,
  cumulativeDelta,
  isCertificateVerificationError,
  normalizeSubagentSelfHandoffSettings,
  subagentCanMutate,
  subagentToolsLabel,
  type AgentEventEnvelope,
  type MessageUsage,
  type ResolvedSubagentSelfHandoffSettings,
  type SubagentDefinition,
  type SubagentRunStatus as SharedSubagentRunStatus,
  type SubagentSelfHandoffSettings,
  type SubagentThinkingLevel,
  type GenerationThroughputTotals,
  type UiMessage,
} from "@pi-desktop/shared";
import { classifyAgentError } from "./agent-errors.js";
import { createToolArgsPreparation } from "./tool-args-preparation.js";
import { createThinkingPhaseTracker } from "./thinking-phase.js";
import { readLocalRequestErrorDetails } from "./local-request-errors.js";
import { withProviderFetchFailure } from "./provider-transport-recovery.js";
import {
  assistantContent,
  nowIso,
  usageFromPi,
} from "./agent-messages.js";
import {
  providerForThinkingIntent,
  type RuntimeProviderConfig,
} from "./provider-binding.js";
import { resolveThinkingIntent } from "./model-capabilities.js";
import { subagentModelBinding, type SubagentProviderRetryState } from "./subagent-model-binding.js";
import { contextBudgetFor, contextBudgetForStreaming, contextBudgetLimitsFor } from "./context-budget.js";
import { convertToLlm } from "./pi-runtime-messages.js";
import {
  delegateRequestTokens,
  delegateRetentionMode,
  delegateSummaryModels,
  prepareDelegateTurnContext,
  replaceContextMessages,
  subagentContextOverflowError,
  type DelegateTurnUpdate,
} from "./subagent-context.js";
import { STREAM_PROGRESS_EVALUATION_CHARS } from "./subagent-progress.js";
import {
  SUBAGENT_HANDOFF_TOOL_NAME,
  buildSubagentHandoffContext,
  createSubagentHandoffState,
  createSubagentHandoffTool,
  decideSubagentHandoff,
  handoffSteeringMessages,
  normalizeHandoffPayload,
  renderSubagentHandoffRequest,
  renderSubagentHandoffSummary,
  type SubagentHandoffPayload,
  type InstalledSubagentHandoff,
  type SubagentHandoffPersistenceError,
  type SubagentHandoffSnapshot,
  type SubagentHandoffState,
} from "./subagent-handoff.js";
import {
  MAX_SUBAGENT_REPORT_RECOVERY,
  SUBAGENT_REPORT_TOOL_NAME,
  rejectMixedSubagentReportBatch,
  createSubagentReportTool,
  normalizeSubagentReport,
  SUBAGENT_REPORT_CORRECTION,
  type SubagentReportSubmission,
} from "./subagent-report.js";
import {
  dedupeToolCallMessages,
  reportDuplicateToolCallDrop,
} from "./tool-call-dedupe.js";
import {
  classifyProviderError,
  delayWithAbort,
  PROVIDER_RATE_LIMIT_MAX_RETRIES,
  PROVIDER_TRANSIENT_MAX_RETRIES,
  isTransientProviderRetryCode,
  providerRateLimitDelayMs,
  providerSetupRetryDelayMs,
} from "./provider-retry.js";

export const SUBAGENT_TOOL_NAME = "Task";
/** Converge on running delegations and read their reports (ADR 0089). */
export const SUBAGENT_WAIT_TOOL_NAME = "TaskWait";
/** Report on the session's delegations without waiting (ADR 0089). */
export const SUBAGENT_LIST_TOOL_NAME = "TaskList";
 /** Stop running delegations (ADR 0089). */
 export const SUBAGENT_STOP_TOOL_NAME = "TaskStop";
 /** Queue one follow-up message into a running delegation from the parent model. */
 export const SUBAGENT_STEER_TOOL_NAME = "TaskSteer";

export type SubagentRunStatus = SharedSubagentRunStatus;

export type SubagentRunResult = {
  agentName: string;
  /** Provider/model used by this run after delegation resolution. */
  modelId: string;
  /** Thinking selection passed to the delegate after inheritance/clamping. */
  thinkingLevel: SubagentThinkingLevel;
  status: SubagentRunStatus;
  /** Text handed back to the parent model. */
  report: string;
  /** Provider requests the delegate spent. */
  turns: number;
  toolCalls: number;
  usage?: MessageUsage;
  /** Settled-only generation throughput totals; absent when no sample committed. */
  throughput?: GenerationThroughputTotals;
  modelFailures?: Array<{ model: string; code: string; message: string }>;
  /** In-memory context compactions the run needed (ADR 0299). */
  contextCompactions?: number;
  /** True when the run had to discard working history without a summary. */
  contextDegraded?: boolean;
  /** True when the delegate response hit the model's output token limit. */
  outputTruncated?: boolean;
  /**
   * Whether this run ended with an explicit report submission.
   *
   * Always written by the current runtime, including `false`, so a persisted
   * `Task` row distinguishes a new-runtime run from a legacy one that had no
   * submission action. Recovery must never treat arbitrary assistant prose as
   * a report for a run that carries `false`.
   */
  reportSubmitted?: boolean;
  /** Context handoffs this run performed on its own context. */
  handoffs?: number;
  /**
   * Set when a handoff was installed but its checkpoint could not be written.
   *
   * The context change stands — the delegate keeps working — while the durable
   * boundary does not. A later resume then falls back to the previous
   * checkpoint or the full history, and this reports that the boundary is
   * not what the run installed rather than claiming it was saved.
   */
  handoffCheckpointError?: SubagentHandoffPersistenceError;
  /**
   * Legacy optional pointer to a scratch copy of a report (ADR 0062).
   *
   * RETIRED with the report cap: this run never spills a report to a file, so
   * this runtime never sets it. The field stays in the result and snapshot
   * contracts so stored records, resumed chains, and existing consumers keep
   * loading; a value from an older record is still read as a historical
   * pointer, not as where the current report lives.
   */
  scratchReportPath?: string;
  error?: {
    code: string;
    message: string;
    resumeId?: string;
    charactersProduced?: number;
  };
};

export type SubagentToolOutcome = {
  isError?: boolean;
  terminate?: boolean;
  error?: { code: string; message: string };
};

export type SubagentRunOptions = {
  definition: SubagentDefinition;
  sessionId: string;
  /** Parent durable turn; child rows are attributed to the same turn. */
  turnId?: string;
  /** `Task` call that owns this delegate. */
  parentToolCallId: string;
  /** Delegation identifier issued by the runtime for this task run (ADR 0279). */
  delegationId?: string;
  /**
   * Session scratch workspace root.
   *
   * Accepted for call-site compatibility. Report delivery no longer depends on
   * it: a report is never spilled here, so a remote or scratch-less session
   * receives exactly the same text (ADR 0062 §5).
   */
  scratchDir?: string;
  /** The delegated instruction, written by the parent model. */
  task: string;
  /** Provider resolved by Electron main (the definition's pin, or the
   * session's provider when the definition pins nothing). */
  provider: RuntimeProviderConfig;
  /** Inherited session policy for retrying transient provider failures. */
  infiniteProviderRetry?: boolean;
  thinkingLevel: SubagentThinkingLevel;
  /** User-owned definition pins only, in configured order. Missing bindings fail visibly. */
  fallbackModels?: Array<{ key: string; provider?: RuntimeProviderConfig }>;
  /** Original parent thinking selection, before primary-model clamping. */
  inheritedThinkingLevel?: SubagentThinkingLevel;
  onModelChange?: (provider: RuntimeProviderConfig, thinkingLevel: SubagentThinkingLevel) => void;
  /** Fully composed child system prompt (see `composeSubagentSystemPrompt`). */
  systemPrompt: string;
  /** Host-backed tools, built by the session runtime so a delegate's calls
   * take the exact same path as the parent's. */
  tools: AgentTool[];
  onEvent: (envelope: AgentEventEnvelope) => void;
  /**
   * Result of the parent's own `afterToolCall` bookkeeping for one call, so a
   * host failure reaches the delegate's tool-error channel the same way it
   * reaches the parent's.
   */
  resolveToolOutcome?: (
    context: AfterToolCallContext,
  ) => SubagentToolOutcome | undefined;
  signal?: AbortSignal;
  /**
   * Prior chain messages that seed this run (ADR 0279). Omitted for a cold
   * start. The original `task` is still passed to `prompt()` as the new user
   * turn; these messages are everything that came before it.
   */
  initialMessages?: AgentMessage[];

  /**
   * Self-handoff trigger for this run (`AppSettings.subagentSelfHandoff`).
   * Absent or `off` attaches no handoff tool and changes nothing about the
   * run; every other kind adds one runtime-owned tool and one transient
   * request message at the turn boundaries that cross the threshold.
   */
  selfHandoff?: SubagentSelfHandoffSettings;

  /**
   * The fixed instruction header this run rebuilds a rollover from.
   *
   * Exactly the chain's delivered instructions — its original task and every
   * `Task`/steering direction delivered before this run — in delivery order,
   * each once, and nothing else. The run appends its own opening directive (the
   * current `Task` task) itself. This is a *different* list from the messages
   * `initialMessages` replays: a replayed summary and its post-checkpoint tail
   * are context for the first request only and are never pinned into a header.
   */
  handoffDirectives?: readonly AgentMessage[];
  /**
   * Persist one installed handoff boundary.
   *
   * Called only after this run has actually replaced its in-memory context, so
   * a durable checkpoint can never describe a rollover that did not happen. A
   * rejection means the boundary was not written: the run keeps working on the
   * context it installed, reports `handoffCheckpointError`, and a later resume
   * falls back to the previous checkpoint or the full history.
   */
  onHandoffInstalled?: (installed: InstalledSubagentHandoff) => Promise<void>;

  /**
   * Highest handoff generation already installed on this chain.
   *
   * A resumed run continues the chain's numbering instead of restarting at 1,
   * so a newer install always orders after the one it superseded and a reader
   * can see how many rollovers the conversation actually had.
   */
  handoffGenerationBase?: number;
};

/**
 * Compose the delegate's system prompt.
 *
 * The session runtime owns the shared parts (shell dialect, scratch
 * directory, project instruction chain) because it is the only place that
 * knows them; this function only decides the framing and the ordering, with
 * the definition body ahead of the workspace guidance so a project's own
 * instructions still have the last word.
 */
export function composeSubagentSystemPrompt(options: {
  definition: SubagentDefinition;
  /** Guidance blocks inherited from the session (shell, scratch, rules). */
  guidance?: string[];
  /** Spawn-time tool names after inherit resolution. */
  toolNames?: readonly string[];
}): string {
  const { definition } = options;
  const resolved = options.toolNames;
  const toolList =
    resolved && resolved.length > 0
      ? resolved.join(", ")
      : subagentToolsLabel(definition);
  const framing = [
    `You are the \"${definition.name}\" subagent inside PI-Desktop, working on one task delegated by the main agent.`,
    `You cannot see the user, ask questions, or delegate further. Finish the task with the tools you have: ${toolList}.`,
    subagentCanMutate(definition, resolved)
      ? "You may change files, but only the ones the task is about; leave everything else untouched. If the task asks you to write a file, write it."
      : "You have no tools that change files or run commands, so never report an edit you could not have made.",
    "The report the main agent receives must directly contain the result, the relevant evidence (what you did, what you found with exact paths and line numbers), and anything you could not finish; keep it concise and proportional to the task. Deliver it with the SubmitReport tool as the only tool call in that assistant turn: finish or handle any other tools first. Ordinary assistant text stays in the transcript and is never delivered as the report.",
    "Report findings, not narration, and never pad it with a summary of your own process.",
    "If you discover in the first few turns that you lack a tool essential to the task (e.g. no Bash when shell commands are needed), stop immediately with a one-sentence report naming the missing capability. Do not attempt workarounds or pad the report with unrelated reading.",
  ].join("\n");
  return [framing, definition.prompt, ...(options.guidance ?? [])]
    .filter((block) => block.trim().length > 0)
    .join("\n\n");
}

export { addUsage };

/** One user direction this run delivered through the child loop's `steer()`. */
type SubagentSteeringEntry = {
  message: AgentMessage;
  /** Id of the persisted child row that echoes it, when the caller had one. */
  rowId?: string;
};
/** One delegate execution. A resumed run is still a new instance; it is
 * seeded with the prior chain's messages rather than kept warm in memory. */
export class SubagentRun {
  private readonly agent: Agent;
  private readonly opts: SubagentRunOptions;
  private currentAssistant?: UiMessage;
  /** Calls whose identity settled while their arguments were still streaming. */
  private readonly toolArgsPreparation = createToolArgsPreparation();
  /** Block-level thinking phase for the live assistant bubble. */
  private readonly thinkingPhase = createThinkingPhaseTracker();
  /**
   * Estimate-relevant size of the assistant row this run is streaming: the text
   * and thinking the transcript shows plus the names and arguments of the tool
   * calls pi is writing into it.
   *
   * pi's estimator charges exactly those parts, so this number moves when this
   * delegate's context estimate can move. It is accumulated from deltas rather
   * than measured off the row: `JSON.stringify` of a half-written argument on
   * every frame would cost more than the estimate it gates.
   */
  private streamedRowChars = 0;
  /** Argument characters written into the streaming row's tool calls so far. */
  private streamedToolCallChars = 0;
  /** `streamedRowChars` at the last emitted frame: bounds argument-only frames. */
  private emittedRowChars = 0;
  private lastReportText = "";
  /**
   * The report the child submitted through `SubmitReport`.
   *
   * Once set it is the run's authoritative result: later assistant prose is
   * transcript only and never replaces it, and a second submission is refused.
   */
  private submittedReport?: string;
  /** Corrections already injected for a loop that would have ended without a report. */
  private reportRecoveryAttempts = 0;
  /**
   * A correction armed by `finishTurn` for the next provider request.
   *
   * Held outside `state.messages` like the handoff request: the transcript
   * records what the delegate did, not the runtime's prompts, and an
   * unanswered correction must not become permanent history. It is consumed
   * one-shot by `transformContext` on the first continuation request whose
   * tail still ends with the turn that armed it (see
   * `consumePendingReportCorrection`).
   */
  private pendingReportCorrection?: {
    turnMessage: AssistantMessage;
    toolResultIds: ReadonlySet<string>;
    tailRole: string;
    stopReason: string;
    /**
     * The canonical context `prepareNextTurn` installed at the armed
     * boundary after a same-segment compaction/degradation rewrite dropped
     * the armed turn itself. Bound there — where the rewrite and its kind
     * are known — so `transformContext` can still recognize the first
     * request of the same approved continuation: it must begin with exactly
     * these message objects. Never set across a self-handoff install (a new
     * segment) or an overflow; never written into any snapshot or history.
     */
    rewrittenContext?: readonly AgentMessage[];
  };
  /**
   * How many finalized results of each assistant turn terminated, tracked in
   * `afterToolCall` because pi's tool-result messages do not carry the
   * `terminate` flag. A batch whose every result terminates is a natural end
   * point for the loop, exactly like a turn with no tool calls.
   */
  private readonly toolBatchTerminations = new WeakMap<
    AssistantMessage,
    { terminated: number }
  >();
  private streamStartedAt?: number;
  /** One monotonic generation-throughput sampler for the whole run: settled-only, approximate streamed output over each complete request's first-to-last content span. Parent and child share this collector, so both sessions measure the identical figure. */
  private readonly throughputSampler = new GenerationThroughputSampler();
  private lastReportTruncated = false;
  private turns = 0;
  private toolCalls = 0;
  private usage?: MessageUsage;
  private streamError?: { code: string; message: string };
  private mutationTermination?: { code: string; message: string };
  /** The parent's bookkeeping ended this loop through a tool outcome. */
  private toolTermination = false;
  /** Set when a settled message reads as a cancel — `stopReason: "aborted"`, or
   * a local marker whose preserved cause name is `AbortError`. pi-ai can wrap
   * an abort that fired before the parent signal flipped, so this is the only
   * trace of the Stop and the run has to report `aborted` from it. */
  private turnAborted = false;
  private contextCompactions = 0;
  private contextDegraded = false;
  /** Set when the turn-boundary guard throws because even the degraded
   * context does not fit; the synthetic stream error keeps this code. */
  private pendingContextOverflow?: { code: "SUBAGENT_CONTEXT_OVERFLOW"; message: string };
  private pendingProviderRetry?: ReturnType<typeof classifyAgentError>;
  private providerRetryInProgress = false;
  private providerTransientRetryAttempt = 0;
  private providerRateLimitRetryAttempt = 0;
  private provider: RuntimeProviderConfig;
  private thinkingLevel: SubagentThinkingLevel;
  private fallbackIndex = 0;
  private readonly attemptedModels = new Set<string>();
  private readonly modelFailures: NonNullable<SubagentRunResult["modelFailures"]> = [];
  private readonly retryState: SubagentProviderRetryState = {
    claim: (error, phase) => this.claimProviderRetry(error, phase),
  };
  private readonly runAbortController = new AbortController();
  /** Set once `run()` settles; steering a settled run is a no-op rejection. */
  private finished = false;
  /** Resolved self-handoff trigger; `off` keeps the whole feature inert. */
  private readonly selfHandoff: ResolvedSubagentSelfHandoffSettings;
  private readonly handoffState: SubagentHandoffState;
  /** A validated submission waiting for the next safe turn boundary. */
  private pendingHandoff?: SubagentHandoffPayload;
  /**
   * The fixed instruction header a rollover rebuilds from: the chain's
   * delivered directives plus this run's opening task. Never a replayed
   * summary or execution history.
   */
  private handoffHeader?: AgentMessage[];
  /**
   * The rows this runtime authored through the child loop's `steer()`, in the
   * order the user sent them.
   *
   * This is the only record of which rows in the delegate's context are user
   * directions. A rollover rebuilds that context from scratch, so without this
   * ledger every direction the user sent after the dispatch turn would be
   * deleted at the first handoff — the delegate would keep working on a task
   * the user had already amended. Keeping the message objects makes retention
   * identity-based and duplicate-free; `handoffSteeringMessages` decides which
   * of them the current context actually holds.
   */
  private readonly steeringLedger: SubagentSteeringEntry[] = [];
  /**
   * Id of the last persisted transcript row this run emitted.
   *
   * This is the run-side half of a handoff boundary cursor: the runtime turns
   * it (plus the directions the boundary actually kept) into the persisted id
   * the checkpoint records, so the boundary is an identity over rows, never a
   * timestamp comparison.
   */
  private lastPersistedRowId?: string;
  /** Set when an install succeeded but its durable checkpoint did not. */
  private handoffCheckpointError?: SubagentHandoffPersistenceError;
  /** Highest handoff generation already installed on this chain. */
  private readonly handoffGenerationBase: number;
  /**
   * The transient request the next provider request carries.
   *
   * Held outside `state.messages` on purpose: the transcript records what the
   * delegate did, not the runtime's prompts, and an unanswered request must not
   * become permanent history. It is injected through `transformContext`, which
   * every provider request passes through — including the ones `agent.continue()`
   * issues after a provider retry or a model fallback.
   */
  private handoffRequest?: AgentMessage;

  constructor(opts: SubagentRunOptions) {
    this.opts = opts;
    this.provider = opts.provider;
    this.thinkingLevel = opts.thinkingLevel;
    this.selfHandoff = normalizeSubagentSelfHandoffSettings(opts.selfHandoff);
    this.handoffGenerationBase = Math.max(
      0,
      Math.floor(opts.handoffGenerationBase ?? 0),
    );
    this.handoffState = createSubagentHandoffState(Date.now());
    // A resumed run continues the chain's numbering; a cold start begins at 1
    // on its first rollover.
    this.handoffState.handoffs = this.handoffGenerationBase;
    const tools = this.toolsForRun(opts.tools);
    this.attemptedModels.add(`${opts.provider.id}/${opts.provider.modelId}`);
    const binding = this.modelBinding();
    this.agent = new Agent({
      streamFn: binding.streamFn,
      getApiKey: binding.getApiKey,
      convertToLlm: (messages) =>
        convertToLlm(this.dedupeToolCalls(messages)),
      // The runtime's own request context; the durable transcript is untouched.
      // See `withTransientRequests` for why the requests travel here rather than
      // through the boundary's returned context.
      transformContext: async (messages, signal) =>
        this.withTransientRequests(messages, signal),
      // Refuse a natural end that submitted nothing, inside this same loop:
      // see `finishTurn` for the ordering against tools, queues, and errors.
      finishTurn: async (turn, signal) => this.finishTurn(turn, signal),
      // The same turn-boundary context protection the session has (ADR 0299):
      // re-estimate at each boundary, compact before the next request, degrade
      // before failing. The budget derives from this run's resolved model.
      prepareNextTurnWithContext: (context, signal) =>
        this.prepareNextTurn(context, signal),
      afterToolCall: async (context) => this.afterToolCall(context),
      // The hook sees the provider's full finalized batch, so a report cannot
      // be accepted alongside other tools regardless of tool start order.
      beforeToolCall: async (context) => rejectMixedSubagentReportBatch(context),
      initialState: {
        systemPrompt: opts.systemPrompt,
        model: binding.model,
        tools,
        thinkingLevel: binding.agentThinkingLevel,
        messages: opts.initialMessages ? [...opts.initialMessages] : [],
      },
      // Same pinned pi-agent-core parallel default as the parent session.
    });
    this.agent.subscribe((event) => this.handleEvent(event));
  }

  async run(): Promise<SubagentRunResult> {
    const { signal } = this.opts;
    if (signal?.aborted) {
      this.finished = true;
      return this.result("aborted", "The delegated task was aborted before it started.");
    }
    const onAbort = () => {
      this.runAbortController.abort();
      this.agent.abort();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    let caughtError: ReturnType<typeof classifyAgentError> | undefined;
    try {
      const initialTaskMessage: AgentMessage = {
        role: "user",
        content: this.opts.task,
        timestamp: Date.now(),
      };
      const agentState = this.agent.state;
      const preflightModel = agentState?.model ?? this.modelBinding().model;
      const preflightMessages = (agentState?.messages ?? []).filter(
        (message) => message.role !== "system",
      );
      const preflightSystemPrompt =
        agentState?.systemPrompt ?? this.opts.systemPrompt;
      const preflightTools = agentState?.tools ?? this.opts.tools;
      const initialContext = await prepareDelegateTurnContext({
        messages: preflightMessages,
        additionalMessages: [initialTaskMessage],
        model: preflightModel,
        taskBrief: this.opts.task,
        retentionMode: "active_turn",
        summaryModels: () =>
          delegateSummaryModels(
            this.provider,
            preflightModel,
            this.opts.sessionId,
            usage => this.recordUsage(usage),
          ),
        systemPrompt: preflightSystemPrompt,
        tools: preflightTools,
        retainTaskBriefOnDegradation: false,
        thinkingLevel: agentState?.thinkingLevel ?? this.thinkingLevel,
        signal: this.runSignal(),
      });
      if (this.runSignal().aborted) {
        this.finished = true;
        return this.result("aborted", "The delegated task was aborted.");
      }
      if (initialContext.kind === "overflow") {
        return this.result(
          "failed",
          "",
          subagentContextOverflowError(this.provider.modelId),
        );
      }
      if (initialContext.kind !== "unchanged") {
        this.installContextOutcome(initialContext);
      }
      if (this.selfHandoff.kind !== "off") {
        // The fixed header is the delivered instructions only, plus this run's
        // own opening task. The context `initialMessages` replays is never
        // copied here: a resumed seed may begin with an older summary and the
        // execution tail after its checkpoint, and those are absorbed by this
        // run's first rollover exactly like any other history. Directions the
        // user sends to this run are carried by the steering ledger, which the
        // rebuild replays after the header.
        this.handoffHeader = [
          ...(this.opts.handoffDirectives ?? []),
          initialTaskMessage,
        ];
      }
      await this.agent.prompt(initialTaskMessage);
      await this.agent.waitForIdle();
      while (!signal?.aborted) {
        if (this.pendingProviderRetry) {
          await this.retryPendingProviderFailure();
        } else if (this.streamError && this.useNextModel()) {
          await this.agent.continue();
          await this.agent.waitForIdle();
        } else {
          break;
        }
      }
    } catch (error) {
      caughtError = classifyAgentError(error);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.finalizeCurrentAssistant();
      this.finished = true;
    }

    if (signal?.aborted) {
      return this.result("aborted", "The delegated task was aborted.");
    }

    // A cancel the settled message itself reported outranks any failure text:
    // pi-ai can wrap an AbortError that fired before the parent signal flipped,
    // and the marker's preserved cause name is the only trace of the Stop. The
    // session runtime reads that same marker as an aborted turn.
    if (this.turnAborted) {
      return this.result("aborted", "The delegated task was aborted.");
    }
    if (this.mutationTermination) {
      return this.result("failed", this.lastReportText, this.mutationTermination);
    }
    if (caughtError) {
      if (caughtError.code === "TURN_ABORTED") {
        return this.result("aborted", "The delegated task was aborted.");
      }
      return this.result("failed", "", this.terminalError(caughtError));
    }
    if (this.streamError) {
      return this.result("failed", "", this.terminalError(this.streamError));
    }
    if (this.submittedReport !== undefined) {
      return this.result("completed", this.submittedReport);
    }
    if (!this.lastReportText.trim()) {
      return this.result("failed", "", {
        code: "SUBAGENT_NO_REPORT",
        message: "The subagent finished without writing a report.",
      });
    }
    if (this.lastReportTruncated) {
      const produced = this.lastReportText.length;
      const stats = ` (${produced} characters produced before truncation)`;
      const hint = this.opts.delegationId
        ? ` Resume this delegation with Task(resume: "${this.opts.delegationId}").`
        : "";
      return this.result("failed", this.lastReportText, {
        code: "SUBAGENT_OUTPUT_TRUNCATED",
        message:
          `The subagent response exceeded the model's output token limit and was truncated${stats}.${hint}`,
        ...(this.opts.delegationId ? { resumeId: this.opts.delegationId } : {}),
        charactersProduced: produced,
      });
    }
    // Ordinary assistant prose is transcript, never the delivered report. A
    // run that ends without a submission fails instead of handing the parent a
    // stale progress line as if it were a finished answer.
    return this.result("failed", "", {
      code: "SUBAGENT_NO_REPORT",
      message:
        this.reportRecoveryAttempts > 0
          ? `The subagent ended without submitting a report after ${this.reportRecoveryAttempts} corrective continuation(s).`
          : "The subagent finished without submitting a report.",
    });
  }

  /**
   * pi-agent-core's finish-turn hook: keep this loop alive when it would end
   * naturally without an accepted report, and arm the correction for the
   * continuation request it buys.
   *
   * Ordering this relies on (pi-agent-core 1.1.0 agent-loop):
   * - The hook runs after the turn's tool results, before `turn_end`. On a
   *   normal turn `{ action: "continue" }` guarantees one more provider
   *   request, but only when nothing else schedules one: a non-terminating
   *   tool batch, queued steering, or a queued follow-up each satisfy that
   *   request instead and clear the decision. Arming only at a true natural
   *   end — a turn with no tool calls, or a batch whose every finalized
   *   result terminated — is what keeps ordinary work from spending a
   *   correction.
   * - Queued steering/follow-ups keep their priority: when either queue is
   *   non-empty the loop ends nothing here; it drains them first and the
   *   correction is spent later, only if that work also ends without a
   *   report. A queue that fills in the tiny window after this check is
   *   caught again in `transformContext`, which refuses to inject onto a
   *   request whose tail is no longer the armed turn.
   * - Error and aborted turns are hard exits whose decision the loop
   *   ignores, and a length-truncated end keeps its existing terminal
   *   outcome. Neither arms anything, so a failure, a cancel, or a
   *   provider-retry/fallback continuation never carries a stale correction.
   *
   * The pure-tool `terminate` of a batch is respected the same way the loop
   * respects it: a terminating batch is a natural end only when every call
   * terminated (tracked in `afterToolCall`). A solo accepted `SubmitReport`
   * terminates its batch too, but `submittedReport` already settles the run,
   * so it never arms a correction.
   *
   * The bound counts corrections actually injected (in `transformContext`),
   * not arms: an arm that a late steer displaces is dropped unspent, and the
   * next natural end re-arms if attempts remain. A same-segment compaction
   * or degradation rewrite at this boundary does not displace it — the
   * continuation was already approved, so `prepareNextTurn` binds the
   * rewritten context and the first request still carries the correction
   * once. A self-handoff install (a new segment) and an overflow boundary
   * do displace it: nothing crosses a segment, and an overflow never fires.
   */
  private finishTurn(turn: AgentTurnContext, signal?: AbortSignal) {
    try {
      const message = turn.message;
      const stopReason = message.stopReason;
      if (
        stopReason === "error" ||
        stopReason === "aborted" ||
        stopReason === "length"
      ) {
        return undefined;
      }
      if (signal?.aborted || this.runSignal().aborted || this.turnAborted) {
        return undefined;
      }
      if (
        this.submittedReport !== undefined ||
        this.mutationTermination ||
        this.streamError ||
        this.lastReportTruncated
      ) {
        return undefined;
      }
      if (this.reportRecoveryAttempts >= MAX_SUBAGENT_REPORT_RECOVERY) {
        return undefined;
      }
      if (this.agent.hasQueuedMessages()) return undefined;
      const toolCalls = message.content.filter(
        (block) => block.type === "toolCall",
      );
      if (toolCalls.length > 0) {
        const terminated =
          this.toolBatchTerminations.get(message)?.terminated ?? 0;
        if (terminated < toolCalls.length) return undefined;
      }
      this.pendingReportCorrection = {
        turnMessage: message,
        toolResultIds: new Set(turn.toolResults.map((result) => result.toolCallId)),
        tailRole: turn.toolResults.length > 0 ? "toolResult" : "assistant",
        stopReason: String(stopReason ?? "unknown"),
      };
      return { action: "continue" } as const;
    } catch {
      // The hook must never throw into the loop; an unexpected shape simply
      // preserves normal scheduling and the run's existing terminal outcome.
      return undefined;
    }
  }

  /**
   * Spend the armed correction, if any, on the request being built now.
   *
   * `transformContext` sees every provider request's messages after
   * `prepareNextTurn` and after queued steering/follow-ups have been
   * appended, but before `convertToLlm` — the one boundary that knows
   * whether this request is still the continuation the correction was armed
   * for. The correction is injected only when the tail still ends with the
   * armed turn and its own tool results: a steering or follow-up message
   * appended after it, a rewritten (compacted/handed-off) context that no
   * longer holds the turn, or an abort all disarm it unspent, so no stale
   * prompt can leak into another request and none can accumulate in history.
   *
   * Injection is the spend: the attempt counter and the sanitized diagnostic
   * move here, where the correction demonstrably reached a provider request.
   * A provider retry or fallback that resumes through `agent.continue()`
   * after this request failed therefore does not replay it; if that attempt
   * also ends without a report, `finishTurn` arms a fresh correction.
   */
  private consumePendingReportCorrection(
    messages: AgentMessage[],
    signal?: AbortSignal,
  ): UserMessage | undefined {
    const pending = this.pendingReportCorrection;
    if (!pending) return undefined;
    this.pendingReportCorrection = undefined;
    if (signal?.aborted || this.runSignal().aborted) return undefined;
    if (pending.rewrittenContext) {
      // Same approved continuation, rewritten by compaction/degradation at
      // its boundary: `prepareNextTurn` already proved this boundary is the
      // armed turn's own, so the identity to match is the rewritten context
      // it installed, not the dropped turn. The loop appends queued
      // steering/follow-ups after that boundary and before this hook, so
      // anything non-system past the rewritten prefix is a new user
      // instruction taking queue priority: disarm unspent, exactly as a
      // displaced armed tail does, and let the next natural end re-arm.
      const rewritten = pending.rewrittenContext;
      const isRewrittenPrefix =
        messages.length >= rewritten.length &&
        rewritten.every((message, index) => messages[index] === message);
      if (!isRewrittenPrefix) return undefined;
      const appended = messages.slice(rewritten.length);
      if (appended.some((message) => message.role !== "system")) {
        return undefined;
      }
    } else {
      const turnIndex = messages.indexOf(pending.turnMessage);
      if (turnIndex < 0) return undefined;
      const tail = messages.slice(turnIndex + 1);
      const isArmedTail = tail.every(
        (message) =>
          message.role === "toolResult" &&
          pending.toolResultIds.has(message.toolCallId),
      );
      if (!isArmedTail) return undefined;
    }
    this.reportRecoveryAttempts += 1;
    process.stderr.write(
      `[agent-runtime] subagent report correction attempt=${this.reportRecoveryAttempts}/${MAX_SUBAGENT_REPORT_RECOVERY} tail=${pending.tailRole} stop=${pending.stopReason} (session=${this.opts.sessionId})\n`,
    );
    return {
      role: "user",
      content: SUBAGENT_REPORT_CORRECTION,
      timestamp: Date.now(),
    };
  }

  private modelBinding() {
    return this.bindingFor(this.provider, this.thinkingLevel);
  }

  /** True once `run()` settled; steering afterwards must be rejected, not queued. */
  isSettled(): boolean {
    return this.finished;
  }

  /**
   * This delegate's live model context.
   *
   * A delegate owns its own conversation (ADR 0062), so a decision that asks
   * "has this agent already seen X" has to read these messages, not the
   * parent's. Read-only: callers observe context, they never rewrite it.
   */
  contextMessages(): readonly AgentMessage[] {
    return this.agent.state.messages;
  }

  /**
   * Feed one user turn into the live child conversation (child steer).
   *
   * The input enters only this delegate's agent loop: the runtime emits the
   * attributed transcript echo itself, so the parent's model context never
   * sees it. Tools are untouched — nested `Task` and `asktool` stay denied.
   * Images travel as blocks next to the text and are offered to this run's
   * endpoint as they are; the model's capability metadata is not a gate.
   * Throws when the run already settled, so a stale steer fails loudly
   * instead of queuing onto a dead loop.
   */
  steer(
    text: string,
    images: readonly ImageContent[] = [],
    /** Persisted echo row the runtime wrote for this direction. */
    rowId?: string,
  ): void {
    if (this.finished) {
      throw new Error("The subagent run already settled.");
    }
    const body = text.trim() ? text : "";
    const content: UserMessage["content"] = images.length
      ? [...(body ? [{ type: "text" as const, text: body }] : []), ...images]
      : body;
    const message: UserMessage = { role: "user", content, timestamp: Date.now() };
    this.agent.steer(message);
    // Recorded only after the loop accepted it: this row is now this runtime's
    // own user direction, and each rollover has to carry it forward. The
    // message object is the identity a later rebuild recognizes, so an
    // identical sentence sent twice stays two distinct directions; its row id
    // is the persisted identity a durable checkpoint records.
    this.steeringLedger.push(rowId ? { message, rowId } : { message });
  }

  /**
   * Live progress without touching the usage ledger.
   *
   * `contextTokens` is the current estimated occupancy of this run's model
   * context, computed with the same budget semantics the compaction guard
   * uses — an estimate, not spend. It covers the committed transcript plus the
   * live partial row: a single long streamed response reaches `messages` only
   * at `message_end`, and its growth must be visible while it streams. The
   * partial row is charged as content, never read as a usage anchor — its
   * reported usage is still in flight. `usage` is the cumulative billed spend
   * reported by this run's provider requests. Unknown estimator shapes (rows
   * the heuristic cannot score) leave occupancy unknown rather than failing the
   * read.
   */
  progress(): {
    toolCalls: number;
    turns: number;
    usage?: MessageUsage;
    throughput?: GenerationThroughputTotals;
    contextTokens?: number;
  } {
    let contextTokens: number | undefined;
    try {
      contextTokens = contextBudgetForStreaming(
        this.agent.state.model,
        this.agent.state.messages,
        this.agent.state.streamingMessage,
      ).tokens;
    } catch {
      contextTokens = undefined;
    }
    const throughput = this.throughputSampler.totals();
    return {
      toolCalls: this.toolCalls,
      ...(throughput ? { throughput } : {}),
      turns: this.turns,
      ...(this.usage ? { usage: this.usage } : {}),
      ...(contextTokens !== undefined ? { contextTokens } : {}),
    };
  }

  /**
   * Estimate-relevant size of the row this run is streaming, for readers that
   * gate on streamed growth (the `context-tokens` wake).
   *
   * The transcript row a frame carries holds text and thinking only, while the
   * estimate also charges tool-call names and arguments. A delegate writing one
   * long argument therefore grows its context without growing its visible row;
   * this counter is the measure that covers both.
   */
  streamedChars(): number {
    return this.streamedRowChars;
  }

  private dedupeToolCalls(messages: AgentMessage[]): AgentMessage[] {
    const drop = dedupeToolCallMessages(messages);
    reportDuplicateToolCallDrop(this.opts.sessionId, drop);
    return drop.messages;
  }

  private recordUsage(usage: MessageUsage): void {
    this.usage = addUsage(this.usage, usage);
    this.emit({ type: "usage", usage });
  }

  private bindingFor(
    provider: RuntimeProviderConfig,
    thinkingLevel: SubagentThinkingLevel,
  ) {
    // The level was already resolved at the decision site; this projects it
    // onto the model the adapter sends. A selected or inherited level is
    // adapter intent even when the target model claims no reasoning support, so
    // the projection enables exactly that level. A model that does state its
    // capability was clamped there and stays unprojected here.
    const intent = resolveThinkingIntent(provider, thinkingLevel);
    return subagentModelBinding({
      provider: providerForThinkingIntent(provider, intent),
      thinkingLevel,
      sessionId: this.opts.sessionId,
      maxTokens: this.opts.definition.maxTokens,
      onUsage: usage => this.recordUsage(usage),
    }, this.retryState);
  }

  private installContextOutcome(
    outcome: Extract<DelegateTurnUpdate, { kind: "compacted" | "degraded" }>,
  ): void {
    this.agent.state.messages = replaceContextMessages({
      messages: this.agent.state.messages,
      replacement: outcome.messages,
    });
    if (outcome.kind === "compacted") {
      this.contextCompactions += 1;
    } else {
      this.contextDegraded = true;
    }
  }

  /**
   * The runtime-owned tools, appended after the definition's own tools.
   *
   * `SubmitReport` is always attached: a delegate has one report relationship,
   * and only an explicit submission closes it. The handoff tool joins only when
   * a trigger is enabled, so a run with self-handoff off carries exactly the
   * tool list it carried before that feature. Neither reaches a host
   * capability: both record state in the run that owns them, which is why they
   * need no entry in the definition's assignable tool names and no permission
   * scope.
   */
  private toolsForRun(tools: AgentTool[]): AgentTool[] {
    return [
      ...tools,
      createSubagentReportTool({
        onSubmit: (args) => this.acceptReportSubmission(args),
      }),
      ...(this.selfHandoff.kind === "off"
        ? []
        : [
            createSubagentHandoffTool({
              onSubmit: (args) => this.acceptHandoffSubmission(args),
            }),
          ]),
    ];
  }

  /**
   * Record one final report.
   *
   * The first accepted submission wins for the rest of the run: a later call is
   * refused instead of silently replacing text the parent may already be
   * reading. An invalid call is a normal recoverable tool error, so the model
   * corrects it in the same conversation.
   */
  private acceptReportSubmission(args: unknown): SubagentReportSubmission {
    if (this.submittedReport !== undefined) {
      return {
        ok: false,
        error:
          "A final report was already submitted for this run and cannot be replaced. Do not call SubmitReport again.",
      };
    }
    const normalized = normalizeSubagentReport(args);
    if (!normalized.ok) return normalized;
    this.submittedReport = normalized.report;
    this.lastReportText = normalized.report;
    this.lastReportTruncated = false;
    return { ok: true, report: normalized.report };
  }

  /**
   * Validate one submission and hold it for the next safe boundary.
   *
   * Nothing is cleared here: the payload is parked and the replacement happens
   * in `installPendingHandoff`, so a run that never reaches another boundary
   * (or is aborted first) keeps the history it had. A rejected submission
   * returns its reason to the model verbatim and counts toward the failure
   * budget, which is what stops a delegate from retrying the same bad shape
   * for a whole segment.
   *
   * An invalid payload keeps the request outstanding, so the delegate can
   * correct it in the same turn (the tool error is the correction prompt); a
   * valid one closes the request and clears the transient message with it.
   */
  private acceptHandoffSubmission(
    args: unknown,
  ): { ok: true } | { ok: false; error: string } {
    if (this.pendingHandoff) {
      return {
        ok: false,
        error:
          "A handoff is already recorded for this boundary. Keep working until it is applied.",
      };
    }
    if (!this.handoffState.requested) {
      return {
        ok: false,
        error:
          "No handoff was requested. Keep working on the delegated task; the runtime asks for a handoff when it is needed.",
      };
    }
    // The request has been delivered and answered either way; it must not be
    // re-sent with the delegate's correction.
    this.handoffRequest = undefined;
    const normalized = normalizeHandoffPayload(args);
    if (!normalized.ok) {
      this.chargeInvalidHandoffSubmission();
      return { ok: false, error: normalized.error };
    }
    this.pendingHandoff = normalized.payload;
    this.handoffState.requested = false;
    this.handoffState.failures = 0;
    this.handoffState.unanswered = 0;
    this.handoffState.requestedAtToolCalls = 0;
    return { ok: true };
  }

  /**
   * Charge one invalid submission to the consecutive-failure budget.
   *
   * The runtime reaches this exactly once per rejected submission, whichever
   * layer refused it: `execute` when the text cannot be used, or the tool's
   * own argument schema before `execute` runs. A submission the runtime turns
   * down for its own reasons — nobody asked, or one is already recorded — is
   * not an invalid submission and never gets here.
   *
   * The parked request is spent either way: it was delivered and answered, so
   * it must not ride along with the delegate's correction. The failure resets
   * the unanswered streak, because the delegate did answer — badly.
   */
  private chargeInvalidHandoffSubmission(): void {
    this.handoffRequest = undefined;
    this.handoffState.failures += 1;
    this.handoffState.unanswered = 0;
  }

  /**
   * Charge a handoff submission that the argument schema refused.
   *
   * The schema (`minLength: 1`, no length maximum) is
   * enforced before a tool runs, so a call it rejects produces a tool error the
   * run never sees through `acceptHandoffSubmission`. pi-agent-core sets
   * `durationMs` only for a tool it actually executed, which is the loop's own
   * structural statement that `execute` was skipped — no provider error prose
   * is inspected to decide this.
   *
   * Charging here is what puts both layers in one budget: a submission the
   * schema rejects and one the runtime's own normalizer rejects cost the same,
   * once each, and a delegate that keeps re-sending either one stops being
   * asked at the same bound. Only a submission answered against an outstanding
   * request is charged; a call with none open, or one refused as a duplicate,
   * stays free.
   */
  private chargeSchemaRejectedHandoffSubmission(event: {
    toolName: string;
    isError: boolean;
    durationMs?: number;
  }): void {
    if (event.toolName !== SUBAGENT_HANDOFF_TOOL_NAME) return;
    if (!event.isError) return;
    if (event.durationMs !== undefined) return;
    if (!this.handoffState.requested) return;
    this.chargeInvalidHandoffSubmission();
  }

  /** Occupancy the next request would carry, or undefined when unmeasurable. */
  private measureRequestTokens(): number | undefined {
    try {
      return delegateRequestTokens({
        messages: this.agent.state.messages,
        model: this.agent.state.model,
        systemPrompt: this.agent.state.systemPrompt,
        tools: this.agent.state.tools,
      });
    } catch {
      return undefined;
    }
  }

  private handoffSnapshot(): SubagentHandoffSnapshot {
    const snapshot: SubagentHandoffSnapshot = {
      toolCalls: this.handoffState.toolCalls,
      turns: this.handoffState.turns,
      segmentElapsedMs: Math.max(
        0,
        Date.now() - this.handoffState.segmentStartedAt,
      ),
    };
    if (this.selfHandoff.kind === "context-tokens") {
      const contextTokens = this.measureRequestTokens();
      if (contextTokens !== undefined) snapshot.contextTokens = contextTokens;
    }
    return snapshot;
  }

  /**
   * Decide the trigger and park the request the next provider request carries.
   *
   * The snapshot is taken before any compaction pass, so a token threshold is
   * measured against the request the delegate would send on its own — the
   * context it still owns and can describe. Measuring after compaction would
   * hide every threshold at or above the compaction trigger, which is exactly
   * where a long-running delegate lives.
   *
   * A boundary that stops asking also drops the parked message: the request is
   * bound to the boundary that made it, so no stale instruction can leak into
   * a later request.
   */
  private scheduleHandoffRequest(snapshot: SubagentHandoffSnapshot): boolean {
    if (this.selfHandoff.kind === "off") return false;
    const decision = decideSubagentHandoff({
      settings: this.selfHandoff,
      state: this.handoffState,
      snapshot,
    });
    if (decision.action !== "request") {
      this.handoffRequest = undefined;
      return false;
    }
    this.handoffState.requested = true;
    this.handoffState.unanswered += 1;
    this.handoffState.requestedAtToolCalls = snapshot.toolCalls;
    this.handoffRequest = {
      role: "user",
      content: renderSubagentHandoffRequest({
        settings: this.selfHandoff,
        snapshot,
      }),
      timestamp: Date.now(),
    };
    return true;
  }

  /**
   * The transient requests the next provider request carries.
   *
   * They ride on `transformContext` rather than on the boundary's returned
   * context because a provider retry and a model fallback both resume through
   * `agent.continue()`, which rebuilds the loop's context from
   * `state.messages`. A message that only lived in the boundary's return value
   * would be lost exactly when the delegate still needs it, and a message
   * written into `state.messages` would become durable history the delegate
   * never wrote. This hook runs for every provider request and appends
   * nothing to either list.
   *
   * The handoff request stays parked until the delegate answers it; the
   * no-report correction is one-shot (see `consumePendingReportCorrection`)
   * and rides last, as the most recent instruction on that one request.
   */
  private withTransientRequests(
    messages: AgentMessage[],
    signal?: AbortSignal,
  ): AgentMessage[] {
    const correction = this.consumePendingReportCorrection(messages, signal);
    const withHandoff = this.handoffRequest
      ? [...messages, this.handoffRequest]
      : messages;
    return correction ? [...withHandoff, correction] : withHandoff;
  }

  /**
   * Whether the request the delegate would send now still fits the model's
   * safety boundary. When it does, the handoff request itself is the context
   * operation for this boundary and the lossy protection pass is skipped;
   * when it does not, safety comes first and the delegate is still asked.
   */
  private requestFitsWindow(snapshot: SubagentHandoffSnapshot): boolean {
    const tokens = snapshot.contextTokens ?? this.measureRequestTokens();
    if (tokens === undefined) return false;
    return tokens < contextBudgetLimitsFor(this.agent.state.model).hardLimit;
  }

  /**
   * Replace the previous handoff and the segment it absorbed with the one just
   * submitted, keeping the dispatch header and the user's directions verbatim.
   *
   * Rebuilding from the header — rather than splicing — is what keeps
   * generations from concatenating: exactly one summary row survives, whatever
   * its generation. The directions are selected by provenance from the rows the
   * delegate's context still holds (see `handoffSteeringMessages`), which is
   * also what keeps a direction pi has queued but not yet delivered out of the
   * replacement: that one arrives through the loop's own delivery right after
   * this boundary.
   */
  private async installPendingHandoff(): Promise<boolean> {
    const payload = this.pendingHandoff;
    if (!payload) return false;
    this.pendingHandoff = undefined;
    const now = Date.now();
    this.handoffState.handoffs += 1;
    const header = this.handoffHeader ?? this.dispatchHeader();
    const steering = handoffSteeringMessages({
      ledger: this.steeringLedger.map((entry) => entry.message),
      messages: this.agent.state.messages,
      header,
    });
    const summary = renderSubagentHandoffSummary({
      payload,
      generation: this.handoffState.handoffs,
    });
    // The context is replaced first, synchronously. Only an installed context
    // can have a boundary, so the durable checkpoint is attempted afterwards;
    // a persistence failure never rolls the delegate back to history it has
    // already been told is gone.
    this.agent.state.messages = replaceContextMessages({
      messages: this.agent.state.messages,
      replacement: buildSubagentHandoffContext({ header, steering, summary, now }),
    });
    this.handoffState.toolCalls = 0;
    this.handoffState.turns = 0;
    this.handoffState.segmentStartedAt = now;
    this.handoffState.requested = false;
    this.handoffState.unanswered = 0;
    this.handoffState.requestedAtToolCalls = 0;
    this.handoffState.failures = 0;
    // The request that produced this submission is spent; a new segment starts
    // without one.
    this.handoffRequest = undefined;
    // A rollover that leaves the context trigger satisfied means the fixed
    // dispatch header is already past the threshold: rearming then requires
    // real work, so no boundary can ask again immediately.
    const threshold = this.selfHandoff.value;
    const occupancy = this.measureRequestTokens();
    this.handoffState.noProgress =
      this.selfHandoff.kind === "context-tokens" &&
      typeof threshold === "number" &&
      typeof occupancy === "number" &&
      occupancy >= threshold
        ? this.handoffState.noProgress + 1
        : 0;
    await this.persistInstalledHandoff({
      generation: this.handoffState.handoffs,
      summary,
      absorbedRowIds: this.absorbedRowIds(steering),
      installedAt: now,
    });
    return true;
  }

  /**
   * The persisted rows the replaced context absorbed: the last row this run
   * wrote plus every delivered direction the boundary kept.
   *
   * The runtime resolves these into one boundary cursor by transcript order;
   * sending the whole set is what stops a direction that was already in the
   * context from being replayed a second time after the summary.
   */
  private absorbedRowIds(steering: readonly AgentMessage[]): string[] {
    const kept = new Set<AgentMessage>(steering);
    const ids: string[] = [];
    for (const entry of this.steeringLedger) {
      if (!entry.rowId || !kept.has(entry.message)) continue;
      if (ids.includes(entry.rowId)) continue;
      ids.push(entry.rowId);
    }
    // The header is not persisted here: the original task and the directions
    // are restored from their own provenance. A run-emitted row is the last
    // persisted identity of this segment.
    if (this.lastPersistedRowId) ids.push(this.lastPersistedRowId);
    return ids;
  }

  /**
   * Persist the installed boundary. A failure is reported on the run and never
   * silently treated as installed: the delegate keeps its new context, and a
   * later resume falls back to the previous checkpoint or full history.
   */
  private async persistInstalledHandoff(
    installed: InstalledSubagentHandoff,
  ): Promise<void> {
    if (!this.opts.onHandoffInstalled) return;
    try {
      await this.opts.onHandoffInstalled(installed);
    } catch (error) {
      this.handoffCheckpointError = {
        code: "SUBAGENT_HANDOFF_CHECKPOINT_FAILED",
        message:
          error instanceof Error && error.message
            ? error.message
            : "The installed handoff boundary could not be saved.",
      };
    }
  }

  /**
   * The fixed header for a boundary that ran before `run()` captured one.
   *
   * Used only by a caller driving a boundary directly (tests, a resumed run
   * that never started its loop). The delivered directives are the header; a
   * run without them falls back to the first user row of its seed, which is
   * always its opening task — never the whole context, so a replayed summary
   * and execution tail can never become the fixed header.
   */
  private dispatchHeader(): AgentMessage[] {
    const opening = this.agent.state.messages.find(
      (message) => message.role === "user",
    );
    this.handoffHeader = this.opts.handoffDirectives?.length
      ? [...this.opts.handoffDirectives]
      : opening
        ? [opening]
        : [];
    return this.handoffHeader;
  }

  /**
   * Shape the delegate's next in-run turn, mirroring the session's
   * `prepareNextTurn` (ADR 0299, decisions 2-4). A compaction rewrites only
   * this agent's in-memory messages; nothing is persisted anywhere.
   *
   * Order is the contract:
   *
   * 1. A validated handoff replaces the previous generation — the rollover the
   *    delegate already agreed to.
   * 2. The trigger is decided against the request the delegate would send now,
   *    before any protection pass rewrites it. A token threshold at or above
   *    the compaction trigger is otherwise invisible: the compaction would
   *    shrink the very occupancy that was supposed to cross it.
   * 3. Protection runs last, and only when it is still needed. While the
   *    boundary is asking and the request still fits the model window, the
   *    handoff *is* this boundary's context operation: compacting first would
   *    summarize away the segment the delegate is being asked to describe.
   *    A request that no longer fits is compacted or degraded first, exactly
   *    as before, and the delegate is asked anyway.
   */
  private async prepareNextTurn(
    turn: PrepareNextTurnContext,
    signal?: AbortSignal,
  ): Promise<AgentLoopTurnUpdate | undefined> {
    try {
      // Install first: a handoff that lands here changes the context the rest of
      // this boundary measures, compacts, and asks about.
      const handedOff = await this.installPendingHandoff();
      // A self-handoff install opens a new segment: an armed correction never
      // crosses it, whatever protection does to the new segment afterwards.
      if (handedOff) this.pendingReportCorrection = undefined;
      const snapshot = this.handoffSnapshot();
      const requested = this.scheduleHandoffRequest(snapshot);
      const outcome: DelegateTurnUpdate =
        requested && this.requestFitsWindow(snapshot)
          ? { kind: "unchanged" }
          : await prepareDelegateTurnContext({
              messages: this.agent.state.messages,
              systemPrompt: this.agent.state.systemPrompt,
              tools: this.agent.state.tools,
              model: this.agent.state.model,
              taskBrief: this.opts.task,
              retentionMode: delegateRetentionMode(turn),
              summaryModels: () =>
                delegateSummaryModels(
                  this.provider,
                  this.agent.state.model,
                  this.opts.sessionId,
                  usage => this.recordUsage(usage),
                ),
              thinkingLevel: this.agent.state.thinkingLevel,
              signal: signal ?? this.runSignal(),
            });
      if (outcome.kind === "overflow") {
        // The Agent wrapper converts this throw into the normal error/agent_end
        // sequence; `message_end` picks the pending overflow up so the run
        // surfaces SUBAGENT_CONTEXT_OVERFLOW instead of a classified provider
        // error, and `useNextModel` still gets its fallback pass first. The
        // parked request survives the throw, so a fallback attempt carries it.
        // An armed correction never fires on this boundary.
        this.pendingReportCorrection = undefined;
        this.pendingContextOverflow = subagentContextOverflowError(
          this.provider.modelId,
        );
        throw new Error(this.pendingContextOverflow.message);
      }
      if (outcome.kind !== "unchanged") this.installContextOutcome(outcome);
      const rewritten =
        outcome.kind === "compacted" || outcome.kind === "degraded";
      const pending = this.pendingReportCorrection;
      const aborted = signal?.aborted === true || this.runSignal().aborted;
      // Only the correction armed for this completed turn may be bound: the
      // hook receives that same turn (`lastCompletedTurn`), so identity of
      // its assistant message plus its tool-result ids is the match.
      const armedForThisTurn =
        pending !== undefined &&
        pending.turnMessage === turn.message &&
        pending.toolResultIds.size === turn.toolResults.length &&
        turn.toolResults.every((result) =>
          pending.toolResultIds.has(result.toolCallId),
        );
      if (pending && (aborted || (rewritten && !armedForThisTurn))) {
        this.pendingReportCorrection = undefined;
      }
      if (!handedOff && outcome.kind === "unchanged") return undefined;
      const messages = [...this.agent.state.messages];
      if (
        pending &&
        rewritten &&
        armedForThisTurn &&
        !aborted &&
        this.pendingReportCorrection === pending
      ) {
        // Bind an element-identical snapshot of the exact array handed back
        // to the loop. The loop appends queued steering/follow-ups to that
        // array before `transformContext`, so the snapshot must not alias
        // it: `consumePendingReportCorrection` compares the prefix by
        // identity and treats anything past it as queue priority.
        pending.rewrittenContext = [...messages];
      }
      return {
        context: {
          // The loop owns its context array: pi appends every streamed assistant
          // message and every tool result to the array it was handed, while its
          // own `message_end` listener appends the same message to
          // `state.messages`. Handing over the live array stores each message of
          // the run's later iterations twice, which doubles the estimate at the
          // next boundary and leaves `useNextModel` a trailing assistant row it
          // cannot resume from (D620). The handoff request travels through
          // `transformContext` instead, so no prompt ever enters this array.
          messages,
          tools: this.agent.state.tools,
        },
      };
    } catch (error) {
      // Any failure at this boundary clears an armed correction (an overflow
      // throw lands here too) while preserving the original error and the
      // run's natural terminal outcome.
      this.pendingReportCorrection = undefined;
      throw error;
    }
  }

  /** Continue the same agent at the failed request; never replay completed tools. */
  private useNextModel(): boolean {
    // An aborted turn never continues, whether the signal flipped yet or the
    // cancel was only visible on the settled message.
    if (this.runSignal().aborted || this.turnAborted || !this.streamError || this.streamError.code === "TURN_ABORTED") return false;
    if (!this.opts.fallbackModels?.length) return false;
    const failed = this.agent.state.messages.at(-1);
    // Only a provider's terminal assistant error permits fallback. Host/tool
    // failures, cancellation, and unexpected internal exceptions do not.
    if (failed?.role !== "assistant" || failed.stopReason !== "error") return false;
    if (readLocalRequestErrorDetails(failed)) return false;
    this.recordModelFailure(`${this.provider.id}/${this.provider.modelId}`, this.streamError);
    // What an alternative would actually carry: the current context minus the
    // failed assistant row (ADR 0299 decision 6 re-evaluates it against each
    // alternative's own window before switching).
    const carried = this.agent.state.messages.slice(0, -1);
    while (this.fallbackIndex < this.opts.fallbackModels.length) {
      const next = this.opts.fallbackModels[this.fallbackIndex++];
      if (!next.provider) {
        this.recordModelFailure(next.key, {
          code: "MODEL_NOT_CONFIGURED",
          message: "The configured fallback model could not be resolved.",
        });
        continue;
      }
      const identity = `${next.provider.id}/${next.provider.modelId}`;
      if (this.attemptedModels.has(identity)) continue;
      this.attemptedModels.add(identity);
      const requested = this.opts.definition.thinkingLevel ?? this.opts.inheritedThinkingLevel ?? this.opts.thinkingLevel;
      const intent = resolveThinkingIntent(next.provider, requested);
      const thinking = requested === "omit" ? "omit" : intent.level;
      const binding = this.bindingFor(next.provider, thinking);
      // An alternative whose window cannot hold the carried context would fail
      // identically to the model it replaces; skip it with the reason recorded
      // instead of burning the slot on the same overflow.
      const budget = contextBudgetFor(binding.model, carried);
      if (budget.tokens >= budget.hardLimit) {
        this.recordModelFailure(identity, {
          code: "SUBAGENT_CONTEXT_OVERFLOW",
          message: `The carried context (~${budget.tokens} tokens) does not fit this model's safe budget (${budget.hardLimit} tokens).`,
        });
        continue;
      }
      this.provider = next.provider;
      this.thinkingLevel = thinking;
      this.agent.state.model = binding.model;
      this.agent.state.thinkingLevel = binding.agentThinkingLevel;
      this.agent.streamFunction = binding.streamFn;
      this.agent.getApiKey = binding.getApiKey;
      this.agent.state.messages = carried;
      this.streamError = undefined;
      this.providerTransientRetryAttempt = 0;
      this.providerRateLimitRetryAttempt = 0;
      this.lastReportText = "";
      this.opts.onModelChange?.(this.provider, this.thinkingLevel);
      return !this.runSignal().aborted;
    }
    return false;
  }

  private recordModelFailure(model: string, error: { code: string; message: string }): void {
    this.modelFailures.push({ model, ...error });
    this.emit({
      type: "message_end",
      message: {
        ...this.newAssistantRow(),
        content: `Model ${model} failed (${error.code}): ${error.message}`,
        status: "error",
        isError: true,
      },
    });
  }

  private claimProviderRetry(
    error: ReturnType<typeof classifyAgentError>,
    phase: "request" | "stream",
  ): number | undefined {
    if (!error.retriable) return undefined;
    const infinite = this.opts.infiniteProviderRetry === true;
    if (error.code === "PROVIDER_RATE_LIMITED") {
      if (!infinite && this.providerRateLimitRetryAttempt >= PROVIDER_RATE_LIMIT_MAX_RETRIES) {
        return undefined;
      }
      return ++this.providerRateLimitRetryAttempt;
    }
    // Setup and stream failures share one bounded budget, exactly as the main
    // session does, so a delegate is not abandoned on a single gateway 502.
    void phase;
    if (!isTransientProviderRetryCode(error.code)) return undefined;
    if (!infinite && this.providerTransientRetryAttempt >= PROVIDER_TRANSIENT_MAX_RETRIES) {
      return undefined;
    }
    return ++this.providerTransientRetryAttempt;
  }

  private async retryPendingProviderFailure(): Promise<void> {
    const retryError = this.pendingProviderRetry;
    if (!retryError) return;
    this.pendingProviderRetry = undefined;
    const messages = [...this.agent.state.messages];
    if (messages.at(-1)?.role !== "assistant") {
      throw new Error("Cannot retry a subagent provider stream without its failed assistant message");
    }
    // A failed provider stream can leave more than one assistant row after a
    // tool round. Remove the entire failed suffix before continuing.
    while (messages.at(-1)?.role === "assistant") messages.pop();
    this.agent.state.messages = messages;
    this.providerRetryInProgress = true;
    try {
      const delayMs =
        retryError.code === "PROVIDER_RATE_LIMITED"
          ? providerRateLimitDelayMs(
              this.providerRateLimitRetryAttempt,
              this.retryState.headers,
            )
          : providerSetupRetryDelayMs(
              this.providerTransientRetryAttempt,
              undefined,
              this.retryState.headers,
            );
      await delayWithAbort(delayMs, this.runSignal());
      if (this.opts.signal?.aborted) return;
      await this.agent.continue();
      await this.agent.waitForIdle();
    } finally {
      this.providerRetryInProgress = false;
    }
  }

  /**
   * The failure the parent receives once no fallback can proceed. A provider
   * overflow is remapped to the actionable delegate code (ADR 0299, decision
   * 5) — but only here, after `useNextModel` had its chance, so a larger
   * fallback window still rescues the run.
   */
  private terminalError(error: { code: string; message: string }): { code: string; message: string } {
    if (error.code === "CONTEXT_TOO_LARGE" || error.code === "SUBAGENT_CONTEXT_OVERFLOW") {
      return subagentContextOverflowError(this.provider.modelId);
    }
    return error;
  }

  private result(
    status: SubagentRunStatus,
    report: string,
    error?: {
      code: string;
      message: string;
      resumeId?: string;
      charactersProduced?: number;
    },
  ): SubagentRunResult {
    const name = this.opts.definition.name;
    const body = report.trim();
    const text =
      status === "completed"
        ? body
        : status === "aborted"
          ? `The ${name} subagent was aborted after ${this.turns} turn(s).`
          : [
              `The ${name} subagent failed after ${this.turns} turn(s): ${error?.message ?? "unknown error"}.`,
              ...(body ? ["Its last output was:", body] : []),
            ].join("\n\n");
    // A degraded run must say so, or the parent would read a partial answer
    // as a complete one (ADR 0299, decision 4).
    const degradationNote = this.contextDegraded
      ? "Note: this subagent's context exceeded its model's window and older working history was discarded without a summary, so this report may be incomplete."
      : undefined;
    const preamble = [
      ...this.modelFailures.map(
        (failure) =>
          `Model ${failure.model} failed (${failure.code}): ${failure.message}`,
      ),
      ...(degradationNote ? [degradationNote] : []),
    ];
    // The parent gets the report itself — whole, whatever its length. No cap
    // clips it and no file pointer replaces it: the run's outcome, the failure
    // preamble, and the degradation note travel with the same text in every
    // status, on local and remote sessions alike.
    const finalReport = [...preamble, text].join("\n\n");
    const throughput = this.throughputSampler.totals();
    return {
      agentName: name,
      modelId: this.provider.modelId,
      thinkingLevel: this.thinkingLevel,
      status,
      report: finalReport,
      turns: this.turns,
      toolCalls: this.toolCalls,
      ...(this.usage ? { usage: this.usage } : {}),
      ...(this.modelFailures.length ? { modelFailures: [...this.modelFailures] } : {}),
      ...(throughput ? { throughput } : {}),
      ...(this.contextCompactions > 0 ? { contextCompactions: this.contextCompactions } : {}),
      ...(this.contextDegraded ? { contextDegraded: true } : {}),
      ...(this.lastReportTruncated ? { outputTruncated: true } : {}),
      // Always present on a current-runtime result: recovery uses the
      // distinction between `false` and a legacy row (field absent) to know
      // whether assistant prose may ever stand in for a report.
      reportSubmitted: this.submittedReport !== undefined,
      ...(this.handoffState.handoffs > this.handoffGenerationBase
        ? {
            handoffs: this.handoffState.handoffs - this.handoffGenerationBase,
          }
        : {}),
      ...(this.handoffCheckpointError
        ? { handoffCheckpointError: this.handoffCheckpointError }
        : {}),
      ...(error ? { error } : {}),
    };
  }

  /** Parent bookkeeping: host failures and a mutation-failure terminate. */
  private async afterToolCall(
    context: AfterToolCallContext,
  ): Promise<AfterToolCallResult | undefined> {
    const parent = this.opts.resolveToolOutcome?.(context);
    // Record this call's finalized terminate flag (our override wins over the
    // tool's own, exactly as the loop composes them) so `finishTurn` can tell
    // a terminating batch — a natural end — from ordinary continuing work.
    // Blocked calls never reach this hook; they do not terminate, so they
    // keep the batch non-terminating by omission.
    if (context.result?.terminate === true || parent?.terminate === true) {
      const entry = this.toolBatchTerminations.get(context.assistantMessage) ?? {
        terminated: 0,
      };
      entry.terminated += 1;
      this.toolBatchTerminations.set(context.assistantMessage, entry);
    }
    const terminate = parent?.terminate === true;
    if (terminate) this.toolTermination = true;
    if (!parent?.isError && !terminate) return undefined;
    if (terminate && parent?.error) this.mutationTermination = parent.error;
    return {
      ...(parent?.isError ? { isError: true } : {}),
      ...(terminate ? { terminate: true } : {}),
    };
  }

  /**
   * Idle and duration watchdogs are withdrawn (D328). Stopping a delegate is
   * the parent agent's `TaskStop` or the user's Stop, not a timer, so the
   * only abort sources are the parent's signal and this run's own controller.
   */
  private runSignal(): AbortSignal {
    return AbortSignal.any(
      this.opts.signal
        ? [this.opts.signal, this.runAbortController.signal]
        : [this.runAbortController.signal],
    );
  }

  private emit(event: AgentEventEnvelope["event"]): void {
    // The persisted-row cursor moves only on a row that was actually written:
    // a settled assistant row (`message_end`) or a tool row (`tool_end`).
    // Streaming frames and preparations are not rows the transcript keeps by
    // that identity, so they never move a handoff boundary. Both identities are
    // the ones the host actually persists — the assistant row's own id and the
    // bare tool call id — so a live transcript and a `session.get` replay locate
    // the same boundary row.
    if (event.type === "message_end" && event.message.id) {
      this.lastPersistedRowId = event.message.id;
    } else if (event.type === "tool_end" && event.toolCallId) {
      this.lastPersistedRowId = event.toolCallId;
    }
    this.opts.onEvent({
      sessionId: this.opts.sessionId,
      turnId: this.opts.turnId,
      ts: Date.now(),
      event,
      parentToolCallId: this.opts.parentToolCallId,
      agentName: this.opts.definition.name,
    });
  }

  private newAssistantRow(): UiMessage {
    return {
      id: randomUUID(),
      role: "assistant",
      content: "",
      createdAt: nowIso(),
      status: "streaming",
      modelId: this.provider.modelId,
      providerId: this.provider.id,
      parentToolCallId: this.opts.parentToolCallId,
      agentName: this.opts.definition.name,
    };
  }

  /**
   * Tell the parent transcript which calls this delegate has named but not yet
   * finished writing. The rows are transient and execution-neutral: they only
   * put each call where it happened, and `tool_start` replaces it in place.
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
        ...(call.reportPreview !== undefined ? { reportPreview: call.reportPreview } : {}),
        ...(call.ready ? { ready: true } : {}),
      });
    }
  }

  /**
   * Charge tool-call arguments as they are written.
   *
   * Arguments exist only as stream frames: by the time the call is in the row
   * it is settled, and measuring them then would `JSON.stringify` a
   * half-written argument on every frame. Deltas are the increment, so the
   * accounting stays O(delta) instead of O(arguments).
   */
  private trackStreamedToolCalls(event: AssistantMessageEvent | undefined): void {
    if (!event) return;
    if (event.type === "toolcall_delta") {
      this.streamedToolCallChars += event.delta.length;
      return;
    }
    // Some providers emit the whole call at once and never send a delta: the
    // block is already written when it first appears.
    if (event.type !== "toolcall_start") return;
    const block = event.partial.content[event.contentIndex];
    if (block?.type !== "toolCall") return;
    this.streamedToolCallChars +=
      block.name.length + (JSON.stringify(block.arguments)?.length ?? 0);
  }

  /**
   * Translate delegate events into transcript events.
   *
   * Only message and tool events are forwarded. `agent_end`, `turn_end` and
   * error events stay inside: Electron main ends the durable turn on those,
   * and a delegate finishing must never end the parent's turn.
   */
  private handleEvent(event: AgentEvent): void {
    switch (event.type) {
      case "turn_start":
        this.turns += 1;
        this.handoffState.turns += 1;
        break;
      case "message_start": {
        if (event.message.role !== "assistant") break;
        const content = assistantContent((event.message as AssistantMessage).content);
        const retryingAssistant = this.providerRetryInProgress
          ? this.currentAssistant
          : undefined;
        this.streamStartedAt = Date.now();
        this.throughputSampler.resetAttempt();
        this.toolArgsPreparation.reset();
        // A retry keeps the same row but starts a new provider attempt: the
        // previous attempt's thinking generation ends here.
        const retryThinking = retryingAssistant
          ? this.thinkingPhase.finish()
          : undefined;
        const carriedThinking = retryThinking ?? retryingAssistant?.thinkingStatus;
        if (!retryingAssistant) this.thinkingPhase.reset();
        this.streamedRowChars = 0;
        this.streamedToolCallChars = 0;
        this.emittedRowChars = 0;
        this.currentAssistant = {
          ...(retryingAssistant ?? this.newAssistantRow()),
          content: content.text,
          ...(content.hasThinking && content.thinking
            ? { thinking: content.thinking }
            : {}),
          ...(carriedThinking !== undefined ? { thinkingStatus: carriedThinking } : {}),
          status: "streaming",
        };
        if (retryingAssistant) {
          this.providerRetryInProgress = false;
          this.emit({ type: "message_update", message: this.currentAssistant });
        } else {
          this.emit({ type: "message_start", message: this.currentAssistant });
        }
        break;
      }
      case "message_update": {
        if (!this.currentAssistant || event.message.role !== "assistant") break;
        const typed = event.assistantMessageEvent;
        this.throughputSampler.noteEvent(typed);
        this.trackStreamedToolCalls(typed);
        const content = assistantContent((event.message as AssistantMessage).content);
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
        // The phase follows the latest typed frame: thinking keeps the row
        // breathing, while real text or tool-call generation stops it even
        // when the thinking block never ends. Only streams without typed
        // frames fall back to a real thinking delta.
        const phaseChange = typed
          ? this.thinkingPhase.observe(typed)
          : thinkingDelta.delta
            ? this.thinkingPhase.noteThinkingDelta()
            : undefined;
        this.currentAssistant = {
          ...this.currentAssistant,
          content: nextText,
          ...(nextThinking ? { thinking: nextThinking } : {}),
          ...(phaseChange !== undefined ? { thinkingStatus: phaseChange } : {}),
          status: "streaming",
        };
        this.streamedRowChars =
          nextText.length + nextThinking.length + this.streamedToolCallChars;
        const growing =
          this.streamedRowChars - this.emittedRowChars >=
          STREAM_PROGRESS_EVALUATION_CHARS;
        // A frame carries visible growth, or — when only tool-call arguments
        // are being written — one frame per growth quantum. The base waker
        // charges arguments, so without that frame an argument stream long
        // enough to cross the `context-tokens` threshold would stay invisible
        // until `message_end`, which is the one event a long response delays.
        const visibleDelta = Boolean(
          textDelta.delta || thinkingDelta.delta || textDelta.reset || thinkingDelta.reset,
        );
        if (visibleDelta || growing || phaseChange !== undefined) {
          this.emittedRowChars = this.streamedRowChars;
          this.emit({
            type: "message_update",
            message: this.currentAssistant,
            ...(textDelta.delta ? { deltaText: textDelta.delta } : {}),
            ...(thinkingDelta.delta ? { deltaThinking: thinkingDelta.delta } : {}),
            ...(textDelta.reset ? { resetText: true } : {}),
            ...(thinkingDelta.reset ? { resetThinking: true } : {}),
            // A frame with no visible delta marks itself delta-shaped with an
            // empty `deltaText`: the wire slimmer and the stream coalescer then
            // treat it like every other append-only frame instead of
            // serializing the whole cumulative row for growth the renderer
            // already shows. The field is the existing one, so this adds no
            // protocol surface.
            ...(!visibleDelta ? { deltaText: "" } : {}),
          });
        }
        // Tool preparation becomes a visible row, so it is emitted after the
        // phase update: the dot stops before the tool row appears.
        this.prepareToolCalls(typed);
        break;
      }
      case "message_end": {
        if (event.message.role !== "assistant") break;
        const message = event.message as AssistantMessage;
        const content = assistantContent(message.content);
        const stopReason = message.stopReason as string | undefined;
        // Read the cancel off the settled message, the same way the session
        // runtime does: pi-ai wraps an AbortError that fired before the signal
        // flipped in a local marker whose preserved cause name is the only
        // trace of the Stop. An abort is not a failure, so it neither retries
        // nor produces an error row; other local errors stay terminal below.
        const localError = readLocalRequestErrorDetails(message);
        const aborted =
          stopReason === "aborted" || localError?.causeName === "AbortError";
        if (aborted) this.turnAborted = true;
        const failed = !aborted && stopReason === "error";
        let classifiedError: ReturnType<typeof classifyAgentError> | undefined;
        let retryAttempt: number | undefined;
        if (failed) {
          const overflow = this.pendingContextOverflow;
          this.pendingContextOverflow = undefined;
          if (overflow) {
            // The boundary guard threw after degradation still did not fit.
            // The synthetic failure message carries the thrown text; keep the
            // actionable code instead of classifying it as a provider error.
            this.streamError = overflow;
          } else {
            classifiedError = withProviderFetchFailure(
              classifyProviderError(message, this.retryState.status),
              this.retryState.failure,
            );
            retryAttempt = classifiedError.details?.origin === "local"
              ? undefined : this.claimProviderRetry(classifiedError, "stream");
            if (retryAttempt !== undefined) {
              this.pendingProviderRetry = classifiedError;
            } else {
              this.streamError = classifiedError.details?.origin === "local"
                ? classifiedError
                : { code: classifiedError.code, message: classifiedError.message };
            }
          }
        }
        if (!failed && !aborted) {
          this.providerTransientRetryAttempt = 0;
          this.providerRateLimitRetryAttempt = 0;
        }
        const messageUsage = usageFromPi(message.usage);
        this.usage = addUsage(this.usage, messageUsage);
        // The report is the last assistant text; a call-only turn has none and
        // must not clear the text an earlier turn already produced. After an
        // explicit submission the prose is transcript only: it can never
        // replace the authoritative report.
        if (
          this.submittedReport === undefined &&
          content.hasText &&
          content.text.trim() &&
          !failed
        ) {
          this.lastReportText = content.text;
          this.lastReportTruncated =
            stopReason === "length" || stopReason === "max_tokens";
        }
        if (retryAttempt !== undefined) {
          // A provider retry is a new attempt on the same row: this attempt's
          // thinking generation stops before the delay.
          const attemptThinking = this.thinkingPhase.finish();
          this.currentAssistant = {
            ...(this.currentAssistant ?? this.newAssistantRow()),
            content: content.hasText
              ? content.text
              : (this.currentAssistant?.content ?? ""),
            ...(content.hasThinking && content.thinking
              ? { thinking: content.thinking }
              : {}),
            ...(attemptThinking !== undefined
              ? { thinkingStatus: attemptThinking }
              : {}),
            status: "streaming",
            ...(messageUsage ? { usage: messageUsage } : {}),
          };
          this.emit({ type: "message_update", message: this.currentAssistant });
          break;
        }
        // Settle-only throughput: a completed request commits one sample
        // estimated from the content this client actually received. Final
        // usage never feeds it. Failed, aborted, and retried attempts never
        // contribute.
        if (!failed && !aborted) {
          this.throughputSampler.commitSample();
        }
        // The run settles here with or without a thinking_end frame:
        // still-open thinking completes at this terminal boundary.
        const terminalThinking = this.thinkingPhase.finish();
        const row: UiMessage = {
          ...(this.currentAssistant ?? this.newAssistantRow()),
          content: content.hasText
            ? content.text
            : (this.currentAssistant?.content ?? ""),
          ...(content.hasThinking && content.thinking
            ? { thinking: content.thinking }
            : {}),
          ...(terminalThinking !== undefined
            ? { thinkingStatus: terminalThinking }
            : {}),
          status: failed ? "error" : aborted ? "aborted" : "complete",
          ...(messageUsage ? { usage: messageUsage } : {}),
          ...(failed ? { isError: true } : {}),
          ...(classifiedError?.details?.origin === "local" ||
              isCertificateVerificationError(classifiedError?.details?.networkCode)
            ? { error: classifiedError } : {}),
        };
        const durationMs = this.streamStartedAt !== undefined
          ? Math.max(0, Date.now() - this.streamStartedAt)
          : undefined;
        const responseOutputTokens = aborted && (!messageUsage || messageUsage.outputTokens <= 0)
          ? estimateVisibleResponseOutputTokens({ content: row.content, thinking: row.thinking })
          : undefined;
        const settledRow: UiMessage = {
          ...row,
          ...(durationMs !== undefined ? { modelStreamDurationMs: durationMs } : {}),
          ...(aborted && durationMs !== undefined ? { responseDurationMs: durationMs } : {}),
          ...(responseOutputTokens !== undefined ? { responseOutputTokens } : {}),
        };
        this.streamStartedAt = undefined;
        this.currentAssistant = undefined;
        this.emit({ type: "message_end", message: settledRow });
        break;
      }
      case "tool_execution_start":
        this.toolCalls += 1;
        this.handoffState.toolCalls += 1;
        this.emit({
          type: "tool_start",
          toolCallId: event.toolCallId,
          toolName: event.toolName,
          args: event.args,
        });
        break;
      case "tool_execution_update":
        this.emit({
          type: "tool_update",
          toolCallId: event.toolCallId,
          partialResult: event.partialResult,
        });
        break;
      case "tool_execution_end":
        this.emit({
          type: "tool_end",
          toolCallId: event.toolCallId,
          result: event.result,
          isError: event.isError,
        });
        // A handoff submission the argument schema refused never reached
        // `execute`, so its rejection is charged from here.
        this.chargeSchemaRejectedHandoffSubmission(event);
        break;
      default:
        break;
    }
  }

  /** Close a bubble left streaming when the run died without a message_end. */
  private finalizeCurrentAssistant(): void {
    if (!this.currentAssistant) return;
    if (this.submittedReport === undefined && this.currentAssistant.content.trim()) {
      this.lastReportText = this.currentAssistant.content;
    }
    const terminalThinking = this.thinkingPhase.finish();
    const row: UiMessage = {
      ...this.currentAssistant,
      status: "aborted",
      ...(terminalThinking !== undefined
        ? { thinkingStatus: terminalThinking }
        : {}),
    };
    this.currentAssistant = undefined;
    this.emit({ type: "message_end", message: row });
  }
}
