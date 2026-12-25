/**
 * Delegation control: the guard, routing, settlement-transition, and
 * stop/list decisions for background delegates.
 *
 * Kept out of `runtime.ts` so the hotspot owns only thin call sites. Every
 * function here is either pure over its inputs or drives an explicit effects
 * interface; the runtime implements the effects against its own state. Error
 * identities (`errorCode`) are part of the contract: the sidecar and Electron
 * main surface them to the UI without reinterpreting the text.
 */

import { randomUUID } from "node:crypto";
import {
  addUsage,
  isUuid,
  type AgentActivityAgentPhase,
  type AgentEventEnvelope,
  type MessageAttachment,
  type MessageUsage,
  type SubagentWakeReason,
  type SubagentWaitStatus,
  type UiMessage,
} from "@pi-desktop/shared";
import type { ImageContent } from "@earendil-works/pi-ai";
import { nowIso } from "./agent-messages.js";
import type { SubagentRunResult, SubagentRunStatus } from "./subagent.js";
import {
  assembleWaitResult,
  delegationSummary,
  formatDelegationHeartbeat,
  refreshDelegationProgress,
  snapshotWaitRecord,
  STREAM_PROGRESS_EVALUATION_CHARS,
  type DelegationView,
  type WaitResultSnapshot,
} from "./subagent-progress.js";
import type {
  DelegationRecord,
  DelegationStatus,
} from "./runtime.js";
import type { DeliveryBatch } from "./delivery-receipt.js";

function codedError(message: string, errorCode: string): Error {
  return Object.assign(new Error(message), { errorCode });
}

/** The record fields a child steer decision reads. */
export type SteerTargetState = {
  delegationId: string;
  parentToolCallId: string;
  agentName: string;
  status: DelegationStatus;
  stopRequested: boolean;
  /** Whether the retained loop already settled (race with settlement). */
  settled: boolean;
  /** Whether a live loop handle exists to receive the steer. */
  hasLiveLoop: boolean;
  /** Owning delegation chain when spawned by a delegating subagent (ADR 0353). */
  parentChainId?: string;
};

export type SteerInput = {
  delegationId: unknown;
  text: unknown;
  messageId?: unknown;
  /** Durable refs the echoed child row keeps; never carries bytes. */
  attachments?: MessageAttachment[];
  /** Image blocks the child loop receives for this input. */
  images?: ImageContent[];
};

export type ValidatedSubagentSteer =
  | {
      outcome: "steer";
      delegationId: string;
      text: string;
      images: ImageContent[];
      message: UiMessage;
    }
  | { outcome: "already-applied"; delegationId: string };

/**
 * Decide one child steer without touching any loop.
 *
 * Guards, in order: identity, then the child's own liveness (a settled
 * delegate names its `Task(resume)` even after the parent turn ended). The
 * user's intervention is authorized by itself and validated against the live
 * run — never against a parent turn, which may have ended long before the
 * child did. The echo id keeps a caller-provided UUID and otherwise mints
 * runtime identity (D288-style); a repeated id for the same delegation reports
 * `already-applied` so the child executes the steer exactly once and the echo
 * is emitted exactly once. Throws coded rejections otherwise.
 */
export function validateSubagentSteer(
  record: SteerTargetState | undefined,
  request: SteerInput,
  seenMessageIds?: Set<string>,
): ValidatedSubagentSteer {
  const delegationId =
    typeof request.delegationId === "string" ? request.delegationId.trim() : "";
  if (!delegationId) {
    throw codedError("delegationId required", "DELEGATION_NOT_FOUND");
  }
  if (!record) {
    throw codedError(
      `Unknown delegation "${delegationId}". Call TaskList to see them.`,
      "DELEGATION_NOT_FOUND",
    );
  }
  const rawText = typeof request.text === "string" ? request.text : "";
  const images = request.images ?? [];
  // An image-only steer is a real input: the user picked a picture and wrote
  // nothing, and the child still has to see it.
  if (!rawText.trim() && images.length === 0) {
    throw codedError("Steering text required", "INVALID_ARGUMENT");
  }
  if (
    record.status !== "running" ||
    record.stopRequested ||
    record.settled ||
    !record.hasLiveLoop
  ) {
    throw codedError(
      record.stopRequested
        ? `Delegation "${delegationId}" is stopping; start a new delegation or resume it after it settles with Task(resume: "${delegationId}").`
        : `Delegation "${delegationId}" already settled; continue it with Task(resume: "${delegationId}").`,
      "DELEGATION_NOT_RUNNING",
    );
  }
  const candidateId =
    typeof request.messageId === "string" ? request.messageId.trim() : "";
  const messageId = isUuid(candidateId) ? candidateId : randomUUID();
  // Idempotency keys are caller-chosen (user-direct input, ADR 0353) and need
  // not be UUIDs: a repeat of the same caller id is already-applied even
  // though its echo row carries a minted UUID.
  if (seenMessageIds?.has(messageId) || (candidateId !== "" && seenMessageIds?.has(candidateId))) {
    return { outcome: "already-applied", delegationId };
  }
  const message: UiMessage = {
    id: messageId,
    role: "user",
    content: rawText,
    createdAt: nowIso(),
    status: "complete",
    steering: true,
    ...(request.attachments?.length ? { attachments: request.attachments } : {}),
    parentToolCallId: record.parentToolCallId,
    agentName: record.agentName,
  };
  return { outcome: "steer", delegationId, text: rawText, images, message };
}

/**
 * Cancellation path behind `TaskStop`.
 * Mutates only the target records; the caller awaits their completion.
 */
export async function stopSubagentRecords(
  records: DelegationRecord[],
  ids: string[] = [],
): Promise<{
  content: [{ type: "text"; text: string }];
  details: {
    stopped: Array<Record<string, unknown>>;
    stopPending?: Array<Record<string, unknown>>;
    settled?: Array<Record<string, unknown>>;
  };
}> {
  const targets = ids.length
    ? [...new Set(ids)]
        .map((id) => records.find((record) => record.delegationId === id))
        .filter(
          (record): record is DelegationRecord =>
            record !== undefined && record.status === "running",
        )
    : records.filter((record) => record.status === "running");
  // Cascade (ADR 0353): stopping a delegating run stops its whole subtree.
  // Descendants are matched by parent chain id, iteratively, so a stopped
  // coordinator never leaves a running leaf behind.
  const targetChainIds = new Set(targets.map((record) => record.delegateSessionId));
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const record of records) {
      if (
        record.status === "running" &&
        !targets.includes(record) &&
        record.parentChainId !== undefined &&
        targetChainIds.has(record.parentChainId)
      ) {
        targets.push(record);
        targetChainIds.add(record.delegateSessionId);
        expanded = true;
      }
    }
  }
  for (const record of targets) {
    record.stopRequested = true;
    record.abort();
  }
  // Cancellation is cooperative: bound the wait so a worker that ignores
  // abort cannot wedge the caller. Still-running workers are
  // explicitly returned as pending, never mislabeled as stopped.
  let stopTimeout: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.all(targets.map((record) => record.completion)),
    new Promise<void>((resolve) => {
      stopTimeout = setTimeout(resolve, 5_000);
    }),
  ]);
  if (stopTimeout !== undefined) clearTimeout(stopTimeout);
  const pending = targets.filter((record) => record.status === "running");
  const stopped = targets.filter((record) => record.status === "stopped");
  const settled = targets.filter(
    (record) => record.status !== "running" && record.status !== "stopped",
  );
  const text =
    targets.length === 0
      ? "No matching running subagents to stop."
      : pending.length > 0
        ? `Cancellation requested for ${targets.length} subagent${targets.length === 1 ? "" : "s"}; ${pending.length} have not confirmed termination and remain running.`
        : settled.length > 0
          ? `Cancellation settled for ${targets.length} subagent${targets.length === 1 ? "" : "s"}: ${stopped.length} stopped and ${settled.length} had already finished.`
          : `Stopped ${stopped.length} subagent${stopped.length === 1 ? "" : "s"}.`;
  return {
    content: [{ type: "text" as const, text }],
    details: {
      stopped: stopped.map(delegationSummary),
      ...(pending.length > 0
        ? { stopPending: pending.map(delegationSummary) }
        : {}),
      ...(settled.length > 0
        ? { settled: settled.map(delegationSummary) }
        : {}),
    },
  };
}

/**
 * Apply an accepted steer: drive the retained loop, then persist and emit
 * the attributed echo exactly once. A loop that settled in the race reads
 * as `DELEGATION_NOT_RUNNING` (the caller continues with `Task(resume)`).
 */
export function applyValidatedSteer(
  validated: Extract<ValidatedSubagentSteer, { outcome: "steer" }>,
  deps: {
    sessionId: string;
    /** Turn the echo is attributed to; absent leaves it to the emitter. */
    ownerTurnId?: string;
    parentToolCallId: string;
    agentName: string;
    /** Hands the input to the child loop: text plus any image blocks. */
    /** Hands the input to the child loop: text, image blocks, and echo row id. */
    steerLoop: (
      text: string,
      images: readonly ImageContent[],
      rowId: string,
    ) => void;
    markSteered: (messageId: string) => void;
    appendRow: (envelope: AgentEventEnvelope, message: UiMessage) => void;
    emit: (envelope: AgentEventEnvelope) => void;
  },
): void {
  const envelope = (event: AgentEventEnvelope["event"]): AgentEventEnvelope => ({
    sessionId: deps.sessionId,
    ...(deps.ownerTurnId ? { turnId: deps.ownerTurnId } : {}),
    ts: Date.now(),
    event,
    parentToolCallId: deps.parentToolCallId,
    agentName: deps.agentName,
  });
  try {
    deps.steerLoop(validated.text, validated.images, validated.message.id);
  } catch {
    throw codedError(
      `Delegation "${validated.delegationId}" settled before the steering arrived; continue it with Task(resume: "${validated.delegationId}").`,
      "DELEGATION_NOT_RUNNING",
    );
  }
  deps.markSteered(validated.message.id);
  // Chain replay, not parent model context: the row is tagged, so the
  // parent's rebuild skips it while `selectChainRows` finds it for resume.
  deps.appendRow(envelope({ type: "message_end", message: validated.message }), validated.message);
  deps.emit(envelope({ type: "message_start", message: validated.message }));
  deps.emit(envelope({ type: "message_end", message: validated.message }));
}

export type DelegationActivityHost = {
  touchPhase: (
    record: DelegationRecord,
    phase: AgentActivityAgentPhase,
    toolName?: string,
  ) => void;
  delegateToolCalls: Map<string, { name: string; args: unknown }>;
  appendRow: (
    record: DelegationRecord,
    envelope: AgentEventEnvelope,
    row: UiMessage,
  ) => void;
  toolRow: (envelope: AgentEventEnvelope) => UiMessage;
  publishProgress: (record: DelegationRecord) => void;
  notifyWaiters: () => void;
};

/** Route one delegate event into counters, history, metrics, and waiters. */
export function applyDelegationActivity(
  host: DelegationActivityHost,
  record: DelegationRecord,
  envelope: AgentEventEnvelope,
): void {
  routeDelegationEvent(record, envelope, {
    touchActivity: () => {
      record.lastActivityAt = Date.now();
    },
    touchPhase: (phase, toolName) => host.touchPhase(record, phase, toolName),
    trackToolCall: (toolCallId, name, args) => {
      host.delegateToolCalls.set(toolCallId, { name, args });
      (record.pendingToolCallIds ??= new Set()).add(toolCallId);
    },
    appendAssistant: (message) => host.appendRow(record, envelope, message),
    appendToolResult: (toolEnvelope) => {
      host.appendRow(record, toolEnvelope, host.toolRow(toolEnvelope));
      const toolCallId = (toolEnvelope.event as { toolCallId: string }).toolCallId;
      host.delegateToolCalls.delete(toolCallId);
      record.pendingToolCallIds?.delete(toolCallId);
    },
    mergeUsage: (usage) => {
      record.usage = addUsage(record.usage, usage);
    },
    refreshProgress: () => refreshDelegationProgress(record),
    publishProgress: () => host.publishProgress(record),
    notifyWaiters: () => host.notifyWaiters(),
  });
}

/**
 * Read-only delegation listing for the parent model's `TaskList`: the current
 * snapshot, answered without waiting. Every delegation in the session is a
 * normal child in this listing — whether the parent model started it or the
 * user asked for it directly — so a later parent turn reads the same list.
 * The list is a union of live records and entries recovered from persisted
 * history; the caller resolves a duplicate id live-first, and a recovered
 * entry says on its own line that nothing runs for it here.
 */
export function listDelegationRecords(records: DelegationView[]): {
  content: [{ type: "text"; text: string }];
  details: { delegations: Array<Record<string, unknown>> };
} {
  const sorted = [...records].sort((left, right) => left.startedAt - right.startedAt);
  const text =
    sorted.length === 0
      ? "No subagents have been started in this session."
      : sorted.map((record) => `- ${formatDelegationHeartbeat(record)}`).join("\n");
  return {
    content: [{ type: "text" as const, text }],
    details: { delegations: sorted.map(delegationSummary) },
  };
}

/** Narrow view of the `tool_start` agent event; the envelope carries the rest. */
type ToolStartEvent = {
  type: "tool_start";
  toolCallId: string;
  toolName: string;
  args?: unknown;
};

/** Runtime-owned side effects behind delegation event routing. */
export type DelegationActivityEffects = {
  touchActivity: () => void;
  touchPhase: (phase: AgentActivityAgentPhase, toolName?: string) => void;
  trackToolCall: (toolCallId: string, name: string, args: unknown) => void;
  appendAssistant: (message: UiMessage) => void;
  appendToolResult: (envelope: AgentEventEnvelope) => void;
  mergeUsage: (usage: MessageUsage) => void;
  refreshProgress: () => void;
  publishProgress: () => void;
  notifyWaiters: () => void;
};

/**
 * Route one delegate event into counters, transcript history, live metrics,
 * and wake re-evaluation. Mirrors the parent's turn-boundary accounting:
 * `turn_start` counts, `tool_start` counts and pins arguments for replay,
 * `tool_end` releases them, `usage`/`message_end` merge spend by operation
 * identity and refresh the persisted Task snapshot, and a streaming
 * assistant row keeps the occupancy estimate — and therefore the
 * `context-tokens` wake — current inside one long response.
 */
export function routeDelegationEvent(
  record: {
    lastActivityAt: number;
    turns: number;
    toolCalls: number;
    pendingToolCallIds?: Set<string>;
    /**
     * Live loop handle, when the record still holds one. Its streamed-row size
     * is the only place growth inside a streamed tool-call argument is visible:
     * the transcript row a frame carries holds text and thinking only, while
     * the estimator also charges tool names and arguments.
     */
    run?: { streamedChars?: () => number } | null;
    /**
     * Streamed size already reflected in the record's occupancy estimate.
     * Bounds mid-stream re-reads to content growth, so one long response cannot
     * re-estimate the whole context per token.
     */
    streamedProgressChars?: number;
  },
  envelope: AgentEventEnvelope,
  effects: DelegationActivityEffects,
): void {
  effects.touchActivity();
  const event = envelope.event;
  if (event.type === "turn_start") {
    record.turns += 1;
    effects.touchPhase("waiting-model");
    effects.notifyWaiters();
    return;
  }
  if (event.type === "tool_start") {
    record.toolCalls += 1;
    effects.touchPhase("tool", event.toolName);
    // The row a later `resume` replays needs the call's arguments, and
    // `tool_end` carries only the result (ADR 0279 §3).
    effects.trackToolCall(
      event.toolCallId,
      event.toolName,
      (envelope.event as ToolStartEvent).args,
    );
    (record.pendingToolCallIds ??= new Set()).add(event.toolCallId);
    effects.notifyWaiters();
    return;
  }
  if (event.type === "tool_end") {
    effects.touchPhase("waiting-model");
    effects.appendToolResult(envelope);
    record.pendingToolCallIds?.delete(event.toolCallId);
    effects.notifyWaiters();
    return;
  }
  if (event.type === "usage") {
    // A compaction summary spent a real provider request: merge it into the
    // record by operation identity, so a re-report never double-charges.
    if (event.usage) effects.mergeUsage(event.usage);
    effects.notifyWaiters();
    return;
  }
  if (event.type === "message_end" && event.message.role === "assistant") {
    effects.appendAssistant(event.message);
    if (event.message.usage) {
      effects.mergeUsage(event.message.usage);
    }
    effects.refreshProgress();
    // One Task snapshot per child turn: the persisted row carries live
    // metrics without waiting for settlement.
    effects.publishProgress();
    effects.notifyWaiters();
  }
  if (
    (event.type === "message_start" || event.type === "message_update") &&
    event.message.role === "assistant"
  ) {
    const thinking = Boolean(
      event.message.thinking?.trim() ||
        (event.type === "message_update" && event.deltaThinking),
    );
    const text = Boolean(
      event.message.content?.trim() ||
        (event.type === "message_update" && event.deltaText),
    );
    if (thinking && !text) effects.touchPhase("thinking");
    // Mid-stream occupancy. The running response lives in the run's
    // `streamingMessage` and enters `messages` only at `message_end`, so a
    // single long streamed response would otherwise hide its context growth
    // from every waiter until the next event: a `context-tokens` threshold it
    // crossed would stay unobserved for the rest of the response. Re-read the
    // estimate and re-evaluate the waiters on growth only (a shrinking row
    // re-baselines instead of stalling), never per token.
    //
    // The live loop's own size is the measure whenever the record holds one:
    // it covers the streamed text, the thinking, and the tool-call arguments
    // the estimator charges, which the transcript row a frame carries does not.
    // The row itself is the fallback for a record without a live run. Wire-
    // slimmed `stream: "delta"` updates never reach here (the runtime routes
    // the in-process envelopes a delegate run emits, and the slimming happens
    // only on the way to the renderer), so the fallback cannot be driven per
    // event by a row that carries no cumulative content.
    const streamed =
      record.run?.streamedChars?.() ??
      (event.message.content?.length ?? 0) + (event.message.thinking?.length ?? 0);
    const evaluated = record.streamedProgressChars ?? 0;
    if (streamed < evaluated || streamed - evaluated >= STREAM_PROGRESS_EVALUATION_CHARS) {
      record.streamedProgressChars = streamed;
      effects.refreshProgress();
      effects.notifyWaiters();
    }
  }
}

/** Runtime-owned side effects behind delegation settlement. */
export type DelegationSettleEffects = {
  sessionId: string;
  addTurnUsage: (usage?: MessageUsage) => void;
  settleChain: (delegateSessionId: string, status: string) => void;
  dropPendingToolCalls: (toolCallIds: Set<string>) => void;
  publishSettlement: () => void;
  clearMutationRecovery: (delegationId: string) => void;
  refreshWait: () => void;
  refreshPrompt: () => void;
  prune: () => void;
  notifyWaiters: () => void;
};

/** Map a settled run onto its registry status. */
export function nextDelegationStatus(
  stopRequested: boolean,
  resultStatus: SubagentRunStatus,
): DelegationStatus {
  return stopRequested && resultStatus === "aborted" ? "stopped" : resultStatus;
}

/**
 * Record a settled run: resolve first so no side effect strands `TaskWait`
 * or the idle resume, then fold spend (idempotently), settle the chain,
 * publish, and refresh every wait that reads this record.
 */
export function settleDelegationRecord(
  record: DelegationRecord,
  result: SubagentRunResult,
  effects: DelegationSettleEffects,
): void {
  if (record.status !== "running") return;
  let settled = result;
  if (result.status === "aborted" && record.parentErrorInterrupted && !record.stopRequested) {
    const message = `The parent turn failed and interrupted this delegation. Continue it with Task(resume: "${record.delegationId}").`;
    settled = {
      ...result,
      status: "failed",
      report: `${message}\n\n${result.report}`,
      error: { code: "SUBAGENT_PARENT_FAILED", message, resumeId: record.delegationId },
    };
  }
  record.status = nextDelegationStatus(record.stopRequested, settled.status);
  record.result = settled;
  record.completedAt = Date.now();
  // Resolve before event publication or bookkeeping: none of those side
  // effects may strand TaskWait or the parent's idle auto-resume.
  record.resolveCompletion();
  try {
    if (settled.usage) {
      effects.addTurnUsage(settled.usage);
    }
    // Authoritative final spend, merged by operation identity over whatever
    // the live path already reported: re-reports collapse, never duplicate.
    record.usage = addUsage(record.usage, settled.usage);
    refreshDelegationProgress(record);
    effects.settleChain(record.delegateSessionId, record.status);
    // An aborted call never sends `tool_end`, so a settled run drops whatever
    // its calls left behind rather than pinning those arguments for the session.
    if (record.pendingToolCallIds) {
      effects.dropPendingToolCalls(record.pendingToolCallIds);
    }
    record.pendingToolCallIds = undefined;
    effects.publishSettlement();
  } catch {
    process.stderr.write(
      `[agent-runtime] delegation settlement side effect failed (session=${effects.sessionId} delegation=${record.delegationId})\n`,
    );
  } finally {
    effects.clearMutationRecovery(record.delegationId);
    effects.refreshWait();
    effects.refreshPrompt();
    effects.prune();
    effects.notifyWaiters();
  }
}

/** Plain-data inputs for one wait's model-facing note. */
export type WaitNoteInput = {
  interrupted: boolean;
  timedOut: boolean;
  /** Configured progress-wait seconds when a periodic wake returned. */
  deadlineSeconds: number | null;
  wakeReason?: SubagentWakeReason;
  wakeDelegationIds: string[];
  mode: "all" | "any";
  settledCount: number;
  targetCount: number;
  unknownIds: string[];
  /** Live per-running-delegate lines accompanying a progress wait note. */
  runningHeartbeats: string[];
};

/**
 * Compose one wait's note: interruption, cancellation, still-running
 * heartbeat, threshold wakes, and unknown ids. Completion always delivers,
 * so there is no held-report branch. A progress-wait note carries the
 * still-running per-delegate heartbeat lines so the parent sees who is left
 * without another `TaskList` round trip.
 */
export function buildWaitNote(input: WaitNoteInput): string | undefined {
  const wakeNote =
    input.wakeReason === "tool-calls"
      ? `Woke after more tool calls (${input.wakeDelegationIds.join(", ")}). Unfinished delegates keep working; wait again to converge.`
      : input.wakeReason === "context-tokens"
        ? `Woke as delegate context estimates crossed the threshold (${input.wakeDelegationIds.join(", ")}). Unfinished delegates keep working; wait again to converge.`
        : undefined;
  const runningNote =
    input.timedOut && input.deadlineSeconds === null
      ? "The wait ended before its delegates settled (stopped or cancelled). Settle or re-wait to converge; settled reports stay durable."
      : input.timedOut
        ? [
            `Still running after ${input.deadlineSeconds}s: ${input.settledCount}/${input.targetCount} finished. This is not a failure — unfinished delegates keep working and the runtime will deliver their reports when they finish. Call TaskStop only to cancel.`,
            ...input.runningHeartbeats,
          ].join("\n")
        : undefined;
  const unknownNote =
    input.unknownIds.length > 0
      ? `Unknown delegation ids (not found in this session): ${input.unknownIds.join(", ")}.`
      : undefined;
  const base =
    runningNote ??
    wakeNote ??
    // No live target means nothing converged: a read of settled history alone
    // never claims a wait finished.
    (input.mode === "any" && input.targetCount > 0
      ? `Converged after ${input.settledCount} of ${input.targetCount} finished.`
      : undefined);
  const note = input.interrupted
    ? "Interrupted by new user input. Unfinished subagents keep working; handle the user's message before waiting again."
    : base;
  return (
    [note, unknownNote].filter(Boolean).join("\n") ||
    undefined
  );
}

/**
 * Finish one wait: bounded note, assembled result, the delivery batch the
 * accepted result may consume, and the result status. Assembly never marks
 * delivery by itself — the caller hands the batch to the acceptance boundary
 * (a `toolResult` message accepted into the parent transcript). Omitted
 * reports stay pending; running delegates keep their future report.
 *
 * `historicalSnapshots` are settled entries recovered from persisted history.
 * They ride the same batch so one read can answer live and historical ids at
 * once, but they are never part of `receipt.records`: history has no delivery
 * boundary here, so reading it can neither mark nor re-deliver a report.
 */
export function finalizeWaitResult(options: {
  targets: DelegationRecord[];
  snapshots: WaitResultSnapshot[];
  interrupted: boolean;
  timedOut: boolean;
  deadlineSeconds: number | null;
  wakeReason?: SubagentWakeReason;
  wakeDelegationIds: string[];
  mode: "all" | "any";
  unknownIds: string[];
  /** Settled snapshots recovered from persisted history: read, never waited. */
  historicalSnapshots?: WaitResultSnapshot[];
  /** Header explaining the historical snapshots above are not live runs. */
  historicalNote?: string;
}): {
  content: [{ type: "text"; text: string }];
  details: {
    status: SubagentWaitStatus;
    wakeReason?: SubagentWakeReason;
    wakeDelegationIds?: string[];
    unknownIds?: string[];
    /** Ids answered from persisted history rather than a live record. */
    recoveredDelegationIds?: string[];
    /**
    /** The delegations this exact result body carried a block for, in body
     * order: a settled report, a finished-without-a-report placeholder, a live
     * heartbeat, or a read of persisted history. The delivery receipt marks
     * only the subset already settled when this body was assembled, and this
     * set is not the roster the call was issued
     * with — a body that deferred a report past the batch budget does not name
     * it. A reader that needs delivered results intersects this with the
     * settled entries of `delegations`; nothing here redefines delivery.
     */
    includedDelegationIds: string[];
    delegations: Array<WaitResultSnapshot & { metrics: string }>;
  };
  /** The assembled report batch, waiting for acceptance into history. */
  receipt: DeliveryBatch;
}
{
  const allTargetsStopped =
    options.targets.length > 0 &&
    options.targets.every(
      (record) => record.status === "stopped" || record.status === "aborted",
    );
  // With no wake reason the only evidence that reports were assembled is the
  // target records themselves: a non-empty all-settled set means completion,
  // an empty or still-running set is a neutral wakeup.
  const noTargets = options.targets.length === 0;
  const allTargetsSettled = !noTargets && options.targets.every((record) => record.status !== "running");
  // A stopped read reports an ended wait: keep stale wake/timeout/convergence
  // inputs out of both the note and the model-facing details.
  const wakeReason = allTargetsStopped ? undefined : options.wakeReason;
  const settledCount = options.snapshots.filter(
    (snapshot) => snapshot.status !== "running",
  ).length;
  const liveNote = buildWaitNote({
    interrupted: options.interrupted,
    timedOut: allTargetsStopped ? false : options.timedOut,
    deadlineSeconds: options.deadlineSeconds,
    ...(wakeReason ? { wakeReason } : {}),
    wakeDelegationIds: options.wakeDelegationIds,
    mode: allTargetsStopped ? "all" : options.mode,
    settledCount,
    targetCount: options.targets.length,
    unknownIds: options.unknownIds,
    runningHeartbeats: options.targets
      .filter((record) => record.status === "running")
      .map(formatDelegationHeartbeat),
  });
  const historical = options.historicalSnapshots ?? [];
  const note =
    [liveNote, options.historicalNote].filter(Boolean).join("\n") || undefined;
  const assembled = assembleWaitResult([...options.snapshots, ...historical], note);
  const status = subagentWaitStatus({
    interrupted: options.interrupted,
    timedOut: options.timedOut,
    ...(wakeReason ? { wakeReason } : {}),
    allTargetsStopped,
    noTargets,
    allTargetsSettled,
  });
  const recoveredIds = historical.map((snapshot) => snapshot.delegationId);
  return {
    content: [{ type: "text" as const, text: assembled.text }],
    details: {
      status,
      ...(wakeReason ? { wakeReason } : {}),
      ...(options.wakeDelegationIds.length > 0 && !options.interrupted
        ? { wakeDelegationIds: options.wakeDelegationIds }
        : {}),
      ...(options.unknownIds.length ? { unknownIds: options.unknownIds } : {}),
      ...(recoveredIds.length ? { recoveredDelegationIds: recoveredIds } : {}),
      includedDelegationIds: [...assembled.includedDelegationIds],
      delegations: assembled.delegations,
    },
    receipt: {
      text: assembled.text,
      records: options.targets,
      // Only reports settled when this batch was assembled may be consumed
      // by accepting it: a delegate still running here rides along as a
      // heartbeat block, and if it settles before acceptance its real
      // report has still never reached the parent, so it stays pending.
      includedDelegationIds: new Set(
        options.snapshots
          .filter(
            (snapshot) =>
              snapshot.status !== "running" &&
              assembled.includedDelegationIds.has(snapshot.delegationId),
          )
          .map((snapshot) => snapshot.delegationId),
      ),
    },
  };
}

/**
 * Explicitly map one wait's outcome onto its `TaskWait` result status. The
 * order is significant: a stopped read and a timeout are never completion,
 * and a missing wake reason describes the target facts instead of defaulting
 * to completion.
 */
export function subagentWaitStatus(input: {
  interrupted: boolean;
  timedOut: boolean;
  wakeReason?: SubagentWakeReason;
  allTargetsStopped?: boolean;
  noTargets: boolean;
  allTargetsSettled: boolean;
}): SubagentWaitStatus {
  if (input.interrupted) return "interrupted";
  if (input.allTargetsStopped) return "stopped";
  if (input.timedOut) return "wakeup";
  if (input.wakeReason === "completion") return "completed";
  if (input.wakeReason !== undefined) return "wakeup";
  if (input.noTargets) return "wakeup";
  if (input.allTargetsSettled) return "completed";
  return "wakeup";
}
