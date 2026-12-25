/**
 * Model/user steering and scoped child-report delivery for delegations
 * (ADR 0337, ADR 0353), extracted from `runtime.ts` so the hotspot owns
 * only call sites. Every function operates on the delegation registry
 * through the host seam below; spawning still goes through the runtime's
 * single `Task` tool path (user continuation executes that tool), so no
 * second spawn path exists here.
 */

import { randomUUID } from "node:crypto";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type {
  AgentContinueSubagentRequest,
  AgentContinueSubagentResponse,
  AgentSteerSubagentRequest,
  AgentSteerSubagentResponse,
  AgentEventEnvelope,
  MessageAttachment,
  UiMessage,
} from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import {
  isUnconsumedReport,
  markAcceptedChildReportsDelivered,
} from "./delegation-ownership.js";
import { selectAutoSelection } from "./delegation-report-supersession.js";
import type { DelegationChainRegistry } from "./delegation-chain.js";
import { taskMessageSnapshot, taskRowLineage } from "./delegation-message.js";
import type { DelegationRecord } from "./runtime.js";
import { SUBAGENT_TOOL_NAME } from "./subagent.js";
import { applyValidatedSteer, validateSubagentSteer } from "./subagent-control.js";
import { assembleWaitResult, snapshotWaitRecord } from "./subagent-progress.js";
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

/** Runtime state the steering/report orchestration reads and mutates. */
export type DelegationSteerHost = {
  sessionId: string;
  disposed: boolean;
  delegations: Map<string, DelegationRecord>;
  mutationOwners: Map<string, string>;
  delegateToolCalls: Map<string, { name: string; args: unknown }>;
  delegateCallContexts: Map<string, () => readonly unknown[]>;
  delegationChains: Pick<DelegationChainRegistry, "lookup" | "getChain">;
  appliedContinueMessageIds: Map<string, string>;
  pendingContinues: Map<string, Promise<AgentContinueSubagentResponse>>;
  /** In-flight user resumes per parent chain, reserved before async spawn work. */
  pendingParentReservations: Map<string, Set<Promise<void>>>;
  transcriptHistory: UiMessage[];
  appendDelegationRow: (record: DelegationRecord, envelope: AgentEventEnvelope, row: UiMessage) => void;
  emit: (envelope: AgentEventEnvelope) => void;
  subagentToolError: (toolCallId: string, text: string) => AgentToolResult<unknown>;
  directChildrenOf: (parent: DelegationRecord) => DelegationRecord[];
  runningDelegationIds: () => ReadonlySet<string>;
  getTaskTool: () => AgentTool | undefined;
  /**
   * The one per-spawn context an in-flight user-direct continue hands to
   * its single `Task` spawn, keyed by the synthetic call id: the direct
   * parent run resolved by this route (absent for a root-owned chain) and
   * any images the continuation carries. Set before the spawn executes
   * and cleared when it returns; never a session-global truth.
   */
  setPendingUserSpawn: (
    toolCallId: string,
    spawn: { parentDelegationId?: string; images?: ImageContent[] },
  ) => void;
  clearPendingUserSpawn: (toolCallId: string) => void;
};

/** Coded rejection for the user-direct subagent input route (ADR 0353). */
export function delegationInputError(message: string, errorCode: string): Error {
  return Object.assign(new Error(message), { errorCode });
}

/** Restored child-input image cap (historical subagent image path). */
export const MAX_CHILD_INPUT_IMAGES = 8;

/**
 * Image blocks one user-direct child input carries. Entries need a non-empty
 * `data` string and an `image/*` mime type; malformed entries are dropped.
 * Over the cap the whole input fails closed as INVALID_ARGUMENT.
 */
export function parseChildInputImages(value: unknown): ImageContent[] {
  if (!Array.isArray(value) || value.length === 0) return [];
  if (value.length > MAX_CHILD_INPUT_IMAGES) {
    throw delegationInputError("A subagent input carries too many images", "INVALID_ARGUMENT");
  }
  return value.flatMap((entry) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    const data = typeof record.data === "string" ? record.data.trim() : "";
    const mimeType = typeof record.mimeType === "string" ? record.mimeType.trim().toLowerCase() : "";
    if (!data || !mimeType.startsWith("image/")) return [];
    return [{ type: "image" as const, data, mimeType }];
  });
}

/**
 * Durable attachment refs one child input keeps on its transcript row.
 * `data` is deliberately dropped: rows render from the ref, and base64 never
 * belongs in persisted transcript state. A `ref` wins; a `path` entry (the
 * shared prompt-attachment shape) persists as its own ref.
 */
export function parseChildInputAttachments(value: unknown): MessageAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    const record = (entry ?? {}) as Record<string, unknown>;
    const kind = record.kind === "image" ? "image" : record.kind === "file" ? "file" : undefined;
    const name = typeof record.name === "string" ? record.name.trim() : "";
    const refRaw = typeof record.ref === "string" ? record.ref.trim() : typeof record.path === "string" ? record.path.trim() : "";
    if (!kind || !name || !refRaw) return [];
    const mimeType = typeof record.mimeType === "string" ? record.mimeType.trim() : "";
    const inlinePath = typeof record.inlinePath === "string" ? record.inlinePath.trim() : "";
    return [{
      kind,
      name,
      ref: refRaw,
      ...(mimeType ? { mimeType } : {}),
      ...(typeof record.size === "number" && Number.isFinite(record.size) ? { size: record.size } : {}),
      ...(inlinePath ? { inlinePath } : {}),
    }];
  });
}

 /**
  * Classify a `TaskSteer` caller for the ownership check. The parent
  * model's own calls carry no delegate attribution; any call a delegate's
  * scoped tool made carries its owner's delegation id (or, failing that,
  * membership in a delegate's in-flight set). A delegate caller is never
  * authorized: nested delegation tools stay denied, so it owns nothing
  * steerable.
  */
 export function classifyModelSteerCaller(host: DelegationSteerHost, toolCallId: string): ModelSteerCaller {
   const owner = host.mutationOwners.get(toolCallId);
   if (owner) {
     const record = host.delegations.get(owner);
     return {
       kind: "delegate",
       delegationId: owner,
       chainId: record?.delegateSessionId,
     };
   }
   if (host.delegateToolCalls.has(toolCallId) || host.delegateCallContexts.has(toolCallId)) {
     for (const record of host.delegations.values()) {
       if (record.pendingToolCallIds?.has(toolCallId)) {
         return { kind: "delegate", delegationId: record.delegationId };
       }
     }
     return { kind: "delegate" };
   }
   for (const record of host.delegations.values()) {
     if (record.pendingToolCallIds?.has(toolCallId)) {
       return { kind: "delegate", delegationId: record.delegationId };
     }
   }
   return { kind: "parent" };
 }


 /** Map a live record to the state the model-steer decision reads. */
 export function modelSteerTarget(host: DelegationSteerHost, delegationId: string): ModelSteerRecordState | undefined {
   const record = host.delegations.get(delegationId);
   if (!record) return undefined;
   return {
     delegationId: record.delegationId,
     parentToolCallId: record.parentToolCallId,
     agentName: record.agentName,
     status: record.status,
     stopRequested: record.stopRequested,
     settled: record.run?.isSettled?.() === true,
     hasLiveLoop: typeof record.run?.steer === "function",
     parentChainId: record.parentChainId,
   };
 }


 /**
  * Execute one `TaskSteer` call: authorize, validate liveness, queue, and
  * receipt. Coded rejections become the standard tool-error result
  * (`afterToolCall` marks `isError`); unexpected failures still throw.
  * Nothing is spawned, resumed, or stopped on any path.
  */
 export async function executeModelSteer(host: DelegationSteerHost, toolCallId: string, params: unknown) {
   const caller = classifyModelSteerCaller(host, toolCallId);
   const request = readModelSteerRequest(params);
   let validated: ValidatedModelSteer;
   try {
     validated = validateModelSteer(
       caller,
       (id) => modelSteerTarget(host, id),
       request,
     );
   } catch (error) {
     if (isCodedSteerError(error)) return host.subagentToolError(toolCallId, error.message);
     throw error;
   }
   if (validated.validated.outcome === "already-applied") {
     return modelSteerReceipt(validated.delegationId, validated.validated);
   }
   const target = host.delegations.get(validated.delegationId);
   // The liveness check above held a live loop; a settle in this gap is
   // retried as a coded rejection, never queued silently.
   if (!target || !target.run) {
     return host.subagentToolError(
       toolCallId,
       `Delegation "${validated.delegationId}" settled before the steering arrived; ` +
         `continue it with Task(resume: "${validated.delegationId}").`,
     );
   }
   const ownerTurnId = target.parentTurnId ?? target.taskTurnId;
   (target.steeredMessageIds ??= new Set());
   try {
     applyModelSteer(validated.validated, {
       sessionId: host.sessionId,
       ...(ownerTurnId ? { ownerTurnId } : {}),
       parentToolCallId: target.parentToolCallId,
       agentName: target.agentName,
      steerLoop: (text, images, rowId) => {
        try {
          target.run!.steer(text, images, rowId);
        } catch {
          throw delegationInputError(
            `Delegation "${validated.delegationId}" settled before the steering arrived; continue it with Task(resume: "${validated.delegationId}").`,
            "DELEGATION_NOT_RUNNING",
          );
        }
      },
       markSteered: (id) => {
         (target.steeredMessageIds as Set<string>).add(id);
       },
       appendRow: (envelope, message) => host.appendDelegationRow(target, envelope, message),
       emit: (envelope) => host.emit(envelope),
     });
   } catch (error) {
     if (isCodedSteerError(error)) return host.subagentToolError(toolCallId, error.message);
     throw error;
   }
  // No wake here: SubagentRun.steer() already woke the child's own
  // control at the successful pi enqueue, before the echo writes above.
  target.visibleHistory?.appendUserText(validated.validated.text);
  return modelSteerReceipt(validated.delegationId, validated.validated);
 }



/**
 * User-direct steering of a running delegation at any depth (ADR 0353).
 * Fail-closed on stale session, unknown delegation, non-running target, or
 * a mismatched expected turn. Delivery is idempotent by `messageId`: a
 * repeated id returns accepted without re-applying. The intervention is
 * persisted as the steering echo row and recorded on the target so the
 * owning parent sees it in its next completion/wait/list metadata.
 */
export async function steerSubagentDelegation(
host: DelegationSteerHost,
request: AgentSteerSubagentRequest,
): Promise<AgentSteerSubagentResponse> {
  if (!request || request.sessionId !== host.sessionId) {
    throw delegationInputError("Stale session for subagent steering.", "DELEGATION_SESSION_MISMATCH");
  }
  const delegationId = typeof request.delegationId === "string" ? request.delegationId.trim() : "";
  const content = typeof request.content === "string" ? request.content : "";
  const messageId = typeof request.messageId === "string" ? request.messageId.trim() : "";
  const images = parseChildInputImages((request as { attachments?: unknown }).attachments);
  const attachments = parseChildInputAttachments((request as { attachments?: unknown }).attachments);
  if (!delegationId) throw delegationInputError("delegationId required", "DELEGATION_NOT_FOUND");
  if (!content.trim() && images.length === 0) throw delegationInputError("Steering text required", "INVALID_ARGUMENT");
  if (!messageId) throw delegationInputError("messageId required", "INVALID_ARGUMENT");
  if (host.disposed) throw delegationInputError("The agent runtime is disposed.", "DELEGATION_NOT_RUNNING");
  const target = host.delegations.get(delegationId);
  if (!target) {
    throw delegationInputError(`Unknown delegation "${delegationId}".`, "DELEGATION_NOT_FOUND");
  }
  (target.steeredMessageIds ??= new Set());
  // Chain-scoped idempotency: the same caller message aimed at the next
  // segment of this chain was already applied to the chain, once.
  const chainApplied = [...host.delegations.values()].some(
    (record) => record.delegateSessionId === target.delegateSessionId && record.steeredMessageIds?.has(messageId),
  );
  if (chainApplied) {
    return { accepted: true, delegationId, ...(target.taskTurnId ? { turnId: target.taskTurnId } : {}) };
  }
  if (
    request.expectedTurnId &&
    target.taskTurnId &&
    request.expectedTurnId !== target.taskTurnId &&
    request.expectedTurnId !== target.parentTurnId
  ) {
    throw delegationInputError(
      `Stale turn "${request.expectedTurnId}" for delegation "${delegationId}".`,
      "DELEGATION_STALE_TURN",
    );
  }
  const state = modelSteerTarget(host, delegationId);
  const validated = validateSubagentSteer(state, { delegationId, text: content, messageId, images, attachments }, target.steeredMessageIds);
  if (validated.outcome === "already-applied") {
    return { accepted: true, delegationId, ...(target.taskTurnId ? { turnId: target.taskTurnId } : {}) };
  }
  const ownerTurnId = target.parentTurnId ?? target.taskTurnId;
  // Re-check liveness immediately before delivery: a settle in the gap
  // since validation is a coded rejection, never a silent queue onto a
  // dead loop (applyValidatedSteer maps a throwing loop the same way).
  if (target.status !== "running" || !target.run || target.run.isSettled?.() === true) {
    throw delegationInputError(
      `Delegation "${delegationId}" settled before the steering arrived; continue it with Task(resume: "${delegationId}").`,
      "DELEGATION_NOT_RUNNING",
    );
  }
  try {
    applyValidatedSteer(validated, {
      sessionId: host.sessionId,
      ...(ownerTurnId ? { ownerTurnId } : {}),
      parentToolCallId: target.parentToolCallId,
      agentName: target.agentName,
      steerLoop: (text, images, rowId) => target.run!.steer(text, images, rowId),
      markSteered: (id) => {
        (target.steeredMessageIds as Set<string>).add(id);
      },
      appendRow: (envelope, message) => host.appendDelegationRow(target, envelope, message),
      emit: (envelope) => host.emit(envelope),
    });
  } catch (error) {
    if (isCodedSteerError(error)) throw error;
    throw error;
  }
  // Applied exactly once (idempotent repeats returned above). No wake
  // here: SubagentRun.steer() woke the receiving run's control at enqueue.
  target.steeredMessageIds.add(messageId);
  (target.userInterventions ??= []).push({ messageId, text: content, at: Date.now(), kind: "steer" });
  target.visibleHistory?.appendUserText(content);
  return {
    accepted: true,
    delegationId,
    ...(target.taskTurnId ? { turnId: target.taskTurnId } : {}),
  };
}


/**
 * User-direct continuation of a settled delegation chain at any depth
 * (ADR 0353). Reuses the exact `Task` spawn path with `resume` and a
 * synthetic Task call id; emits the Task row envelopes so history and
 * restart recovery keep chain ownership. Never awakens an ended parent:
 * the new run's parent is its owning delegating chain or the user.
 * Idempotent by `messageId` (returns the spawned delegation again).
 */
export async function continueSubagentDelegation(
host: DelegationSteerHost,
request: AgentContinueSubagentRequest,
): Promise<AgentContinueSubagentResponse> {
  if (!request || request.sessionId !== host.sessionId) {
    throw delegationInputError("Stale session for subagent continuation.", "DELEGATION_SESSION_MISMATCH");
  }
  const delegationId = typeof request.delegationId === "string" ? request.delegationId.trim() : "";
  const content = typeof request.content === "string" ? request.content : "";
  const messageId = typeof request.messageId === "string" ? request.messageId.trim() : "";
  const images = parseChildInputImages((request as { attachments?: unknown }).attachments);
  const attachments = parseChildInputAttachments((request as { attachments?: unknown }).attachments);
  if (!delegationId) throw delegationInputError("delegationId required", "DELEGATION_NOT_FOUND");
  if (!content.trim() && images.length === 0) throw delegationInputError("Continuation text required", "INVALID_ARGUMENT");
  if (!messageId) throw delegationInputError("messageId required", "INVALID_ARGUMENT");
  if (host.disposed) throw delegationInputError("The agent runtime is disposed.", "DELEGATION_NOT_RUNNING");
  // Chain-scoped idempotency: the same caller message aimed at a different
  // chain is a different message; aimed at this chain again it joins or
  // returns the one spawn it already produced. The chain (stable identity:
  // delegateSessionId) is resolved synchronously before any await.
  const chain = host.delegationChains.lookup(delegationId);
  if (!chain) {
    throw delegationInputError(`Unknown delegation "${delegationId}".`, "DELEGATION_NOT_FOUND");
  }
  const scopedMessageKey = `${chain.delegateSessionId}:${messageId}`;
  const prior = host.appliedContinueMessageIds.get(scopedMessageKey);
  if (prior) {
    const existing = host.delegations.get(prior);
    return {
      accepted: true,
      delegationId: prior,
      ...(existing?.taskTurnId ? { turnId: existing.taskTurnId } : {}),
    };
  }
  // A parallel duplicate of this same user message joins the in-flight
  // spawn and answers with its delegation instead of forking the chain
  // a second time (ADR 0353 atomic admission).
  const pending = host.pendingContinues.get(scopedMessageKey);
  if (pending) return pending;
  let resolvePending!: (response: AgentContinueSubagentResponse) => void;
  let rejectPending!: (error: unknown) => void;
  const pendingPromise = new Promise<AgentContinueSubagentResponse>((resolve, reject) => {
    resolvePending = resolve;
    rejectPending = reject;
  });
  pendingPromise.catch(() => {});
  host.pendingContinues.set(scopedMessageKey, pendingPromise);
  let releaseParentReservation: (() => void) | undefined;
  try {
  if (chain.latestDelegationId && host.runningDelegationIds().has(chain.latestDelegationId)) {
    throw delegationInputError(
      `Delegation "${delegationId}" is still running; steer it instead of continuing it.`,
      "DELEGATION_RUNNING",
    );
  }
  const latestRecord = chain.latestDelegationId
    ? host.delegations.get(chain.latestDelegationId)
    : undefined;
  if (
    request.expectedTurnId &&
    latestRecord?.taskTurnId &&
    request.expectedTurnId !== latestRecord.taskTurnId &&
    request.expectedTurnId !== latestRecord.parentTurnId
  ) {
    throw delegationInputError(
      `Stale turn "${request.expectedTurnId}" for delegation "${delegationId}".`,
      "DELEGATION_STALE_TURN",
    );
  }
  const taskTool = host.getTaskTool();
  if (!taskTool) {
    throw delegationInputError("Subagent delegation is unavailable in this session.", "DELEGATION_NOT_RUNNING");
  }
  const syntheticToolCallId = randomUUID();
  // The parent run running NOW, when the parent chain has one: it takes
  // the reservation below and owns this continuation directly.
  const runningParent = chain.parentChainId
    ? [...host.delegations.values()].find(
        (record) => record.delegateSessionId === chain.parentChainId && record.status === "running",
      )
    : undefined;
  // Reserve ownership synchronously, before any async spawn work: a parent
  // that is running at this instant accepts the resumed child into its
  // scope, and its finalization waits for the reservation instead of
  // settling past a child that has not registered yet. A parent already
  // finished reserves nothing: independent semantics, never a dangling
  // child and never an ancestor wake.

  if (runningParent && chain.parentChainId) {
    let resolveReservation!: () => void;
    const reservation = new Promise<void>((resolve) => (resolveReservation = resolve));
    const reservations = host.pendingParentReservations.get(chain.parentChainId) ?? new Set();
    reservations.add(reservation);
    host.pendingParentReservations.set(chain.parentChainId, reservations);
    releaseParentReservation = () => {
      reservations.delete(reservation);
      if (reservations.size === 0) host.pendingParentReservations.delete(chain.parentChainId!);
      resolveReservation();
    };
  }
  // One direct-parent attribution for this continuation, resolved once
  // here and consumed unchanged by the synthetic row, the emitted
  // envelopes, and the new run's record (through the per-spawn context
  // below) — never re-derived per surface:
  // - a parent run running now (the reservation above) is the direct
  //   parent: its id, its own spawn call, and its agent name;
  // - otherwise the parent run that dispatched this chain's latest
  //   segment, addressed by the chain's recorded `parentDelegationId`
  //   (the stable chain id alone never impersonates a run): that run's
  //   own spawn call and agent name, read from its live record when it
  //   is retained, else from the latest child Task row itself, by its
  //   explicit delegation id, after a restart or eviction alike.
  // A root-owned chain (no parent chain) stays unattributed. Nothing is
  // guessed from names, activity, or a settled-run catalog.
  const latestTaskRow = chain.latestDelegationId
    ? [...host.transcriptHistory]
        .reverse()
        .find(
          (candidate) =>
            candidate.role === "tool" &&
            isRecord(candidate.toolResult) &&
            isRecord(candidate.toolResult.details) &&
            candidate.toolResult.details.delegationId === chain.latestDelegationId,
        )
    : undefined;
  const latestRowLineage = latestTaskRow
    ? taskRowLineage(latestTaskRow)
    : latestRecord?.taskMessage
      ? taskRowLineage(latestRecord.taskMessage)
      : undefined;
  const endedParentRecord = chain.parentDelegationId
    ? host.delegations.get(chain.parentDelegationId)
    : undefined;
  const attribution = runningParent && chain.parentChainId
    ? {
        parentDelegationId: runningParent.delegationId,
        parentChainId: chain.parentChainId,
        parentToolCallId: runningParent.parentToolCallId,
        agentName: runningParent.agentName,
      }
    : chain.parentChainId && chain.parentDelegationId
      ? {
          parentDelegationId: chain.parentDelegationId,
          parentChainId: chain.parentChainId,
          parentToolCallId: endedParentRecord?.parentToolCallId ?? latestRowLineage?.parentToolCallId,
          agentName: endedParentRecord?.agentName ?? latestRowLineage?.agentName,
        }
      : undefined;
  const turnId = latestRecord?.taskTurnId ?? runningParent?.taskTurnId;
  const emitSynthetic = (event: AgentEventEnvelope["event"]) =>
    host.emit({
      sessionId: host.sessionId,
      ...(turnId ? { turnId } : {}),
      ts: Date.now(),
      event,
      ...(attribution?.parentToolCallId ? { parentToolCallId: attribution.parentToolCallId } : {}),
      ...(attribution?.agentName ? { agentName: attribution.agentName } : {}),
    });
  // `Task` addresses agents by id, never by display name: the chain's
  // recorded id (or its latest record's) is the only valid address; the
  // display name remains solely as the fallback for chains rebuilt from
  // legacy rows whose persisted identity already reads as an id slug.
  const agentForContinue = chain.agentId ?? latestRecord?.agentId ?? chain.agentName;
  const args = { agent: agentForContinue, task: content, resume: delegationId, source: "user", ...(attachments.length ? { attachments } : {}) };
  emitSynthetic({ type: "tool_start", toolCallId: syntheticToolCallId, toolName: SUBAGENT_TOOL_NAME, args });
  host.setPendingUserSpawn(syntheticToolCallId, {
    parentDelegationId: attribution?.parentDelegationId,
    ...(images.length > 0 ? { images } : {}),
  });
  let result: AgentToolResult<unknown>;
  try {
    result = await taskTool.execute(syntheticToolCallId, {
      agent: agentForContinue,
      task: content,
      resume: delegationId,
    }, undefined, undefined);
  } finally {
    releaseParentReservation?.();
    host.clearPendingUserSpawn(syntheticToolCallId);
  }
  emitSynthetic({ type: "tool_end", toolCallId: syntheticToolCallId, result, isError: false });
  const details = isRecord(result) && isRecord(result.details) ? result.details : undefined;
  const newDelegationId = typeof details?.delegationId === "string" ? details.delegationId : "";
  if (!newDelegationId || typeof details?.error === "string") {
    const message = typeof details?.error === "string" ? details.error : "The continuation could not start.";
    throw delegationInputError(message, "DELEGATION_NOT_RUNNING");
  }
  const record = host.delegations.get(newDelegationId);
  if (!record) {
    throw delegationInputError("The continuation could not start.", "DELEGATION_NOT_RUNNING");
  }
  // The synthetic Task row joins history directly: a later resume or a
  // restart rebuild reads the same chain ownership the model path writes.
  const taskMessage = taskMessageSnapshot({
    toolCallId: syntheticToolCallId,
    toolName: SUBAGENT_TOOL_NAME,
    args,
    startedAt: record.startedAt,
    endedAt: Date.now(),
    result,
    owner: attribution
      ? {
          parentToolCallId: attribution.parentToolCallId,
          agentName: attribution.agentName,
        }
      : undefined,
  });
  record.taskMessage = taskMessage;
  if (!host.transcriptHistory.some((row) => row.id === syntheticToolCallId)) {
    host.transcriptHistory.push(record.taskMessage);
  }
  host.appliedContinueMessageIds.set(scopedMessageKey, newDelegationId);
  (record.userInterventions ??= []).push({ messageId, text: content, at: Date.now(), kind: "continue" });
  record.visibleHistory?.appendUserText(content);
  const response: AgentContinueSubagentResponse = {
    accepted: true,
    delegationId: newDelegationId,
    ...(record.taskTurnId ? { turnId: record.taskTurnId } : {}),
  };
  resolvePending(response);
  return response;
  } catch (error) {
    releaseParentReservation?.();
    rejectPending(error);
    throw error;
  } finally {

    host.pendingContinues.delete(scopedMessageKey);
  }
}

/**
 * Next undelivered direct-child report batch for a delegating run
 * (ADR 0353): waits for the first pending child to settle, then assembles
 * every settled-undelivered direct child (with user-intervention notes).
 * Resolves `undefined` when no child is running or undelivered, or when
 * the delegating run aborts. Assembly never marks delivery; the caller
 * marks the batch delivered only after the run consumed it.
 */
/** The chain registry's lookup, called through the registry object so its
 * own maps stay authoritative. Chain order never comes from the records. */
function chainLookupForHost(host: DelegationSteerHost) {
  return (delegationId: string) => host.delegationChains.lookup(delegationId);
}

export async function nextChildReportForDelegation(
host: DelegationSteerHost,
parent: DelegationRecord,
  signal: AbortSignal,
): Promise<{ text: string; childIds: readonly string[] } | undefined> {
  const abortRace = () => new Promise<boolean>((resolve) => {
    if (signal.aborted) resolve(false);
    else signal.addEventListener("abort", () => resolve(false), { once: true });
  });
  for (;;) {
    if (signal.aborted || parent.status !== "running") return undefined;
    const children = host.directChildrenOf(parent);
    const lookupChain = chainLookupForHost(host);
    // Supersession was applied at the acceptance boundary itself (explicit
    // TaskWait acceptance, or markChildReportsDelivered below): an accepted
    // successful descendant already dispositioned its unconsumed ancestors
    // for this direct owner. Nothing is re-derived here.
    // The shared automatic selection: never assemble a stale ancestor
    // alongside (or ahead of) a newer successful run on its chain, and
    // wait for a newer still-running run instead of delivering the
    // ancestor. Explicit by-id reads bypass this selection entirely.
    const settled = selectAutoSelection(
      children.filter(
        (child) => child.status === "running" || isUnconsumedReport(child),
      ),
      lookupChain,
    ).filter((child) => child.status !== "running" && isUnconsumedReport(child));
    if (settled.length > 0) {
      // Assemble WITHOUT marking: delivery is marked by
      // markChildReportsDelivered only after the delegating run actually
      // The batch is claimed at selection: an idless TaskWait in the same
      // consumption turn must not re-inject it (F2). The claim clears on
      // consumption (markChildReportsDelivered) or abandonment (release).
      // consumed this batch (prompted to idle), never at assembly.
      const assembled = assembleWaitResult(settled.map(snapshotWaitRecord));
      for (const child of settled) child.childReportClaimed = true;
      const interventions = settled.flatMap((child) =>
        (child.userInterventions ?? []).map(
          (entry) => `- ${child.agentName} (${child.delegationId}): ${entry.text}`,
        ),
      );
      return {
        text: interventions.length > 0
          ? `User intervention during the delegation(s) below:\n${interventions.join("\n")}\n\n${assembled.text}`
          : assembled.text,
        childIds: settled.map((child) => child.delegationId),
      };
    }
    // A reserved user resume has not registered its record yet; wait for
    // the reservation to settle (the child then appears above) instead of
    // finalizing the parent past an accepted child.
    const reservations = host.pendingParentReservations.get(parent.delegateSessionId);
    if (reservations && reservations.size > 0) {
      const proceeded = await Promise.race([
        Promise.all([...reservations]).then(() => true),
        abortRace(),
      ]);
      if (!proceeded) return undefined;
      continue;
    }
    const running = children.filter((child) => child.status === "running");
    if (running.length === 0) return undefined;
    const settledEarly = await Promise.race([
      Promise.all(running.map((child) => child.completion)).then(() => true),
      abortRace(),
    ]);
    if (!settledEarly) return undefined;
  }
}

/** Mark a consumed child-report batch delivered (once per result identity). */
export function markChildReportsDelivered(host: DelegationSteerHost, childIds: readonly string[]): void {
  // Consumption is an acceptance. This entry point owns its claim lifecycle:
  // every existing record's claim clears here. It also owns owner policy —
  // only truthy direct owners supersede (per owner, via the shared
  // consequence); root-owned (`undefined`) and empty-string owners are
  // marked `deliveredToParent` only, never superseded, exactly as before.
  // The explicit receipt path differs deliberately: it passes its record's
  // `delegateSessionId` verbatim, empty string included. `reportDelivered`
  // is never set here — no program receipt vouched for this batch.
  // Already-delivered ancestors are never rewritten.
  const accepted: string[] = [];
  for (const id of childIds) {
    const child = host.delegations.get(id);
    if (child) {
      child.childReportClaimed = false;
      accepted.push(id);
    }
  }
  if (accepted.length === 0) return;
  const lookupChain = chainLookupForHost(host);
  const owners = new Set(
    accepted.flatMap((id) => {
      const owner = host.delegations.get(id)?.parentChainId;
      return owner ? [owner] : [];
    }),
  );
  for (const id of accepted) {
    const child = host.delegations.get(id);
    if (child && !child.parentChainId) child.deliveredToParent = true;
  }
  for (const ownerParentChainId of owners) {
    markAcceptedChildReportsDelivered(
      host.delegations,
      accepted.filter((id) => host.delegations.get(id)?.parentChainId === ownerParentChainId),
      ownerParentChainId,
      lookupChain,
    );
  }
}

/** Release an unconsumed claimed batch (abort/error mid-consumption) so a later idle turn can deliver it again. */
export function releaseChildReportClaims(host: DelegationSteerHost, childIds: readonly string[]): void {
  for (const id of childIds) {
    const child = host.delegations.get(id);
    if (child && !child.deliveredToParent) child.childReportClaimed = false;
  }
}

