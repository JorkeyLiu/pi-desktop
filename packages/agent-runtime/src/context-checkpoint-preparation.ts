/**
 * Pure preparation of one main-context checkpoint transaction.
 *
 * The lifecycle (`task-flow-rebuild.ts`) owns when a transaction runs and
 * commits it exactly once. This module owns what the transaction installs:
 * given an immutable transaction view — one capture (or one synchronous live
 * snapshot), the checkpoint chain that view was built from, and the baseline
 * selected from that same chain — it builds the complete prepared checkpoint:
 * retained tail, boundary, summary, details, token pricing, the source proof
 * the record may carry, and the durable-row provenance the installed tail
 * renders. Everything is validated here, before anything is created or
 * persisted, so a mismatch is a typed preparation failure rather than an
 * error thrown after a durable write.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  CompactionSource,
  ContextCompactionRecord,
  ContextCompactionStrategy,
  ContextLifecycle,
  ContextRebuildMode,
  DelegationHandoffActivityTiming,
  TaskFlowStats,
} from "@pi-desktop/shared";
import { contextLifecycle, rebuildWindowMode } from "@pi-desktop/shared";
import {
  CONTEXT_RESTORE_RETAINED_TAIL_SHAPE,
  TASK_FLOW_RETAINED_TAIL_SHAPE,
} from "./compaction-tail.js";
import type { CompactionCapture } from "./compaction-source.js";
import {
  HYBRID_FLOW_SUMMARY_MARKER,
  MESSAGE_FLOW_SUMMARY_MARKER,
  projectHybridFlow,
  segmentTranscriptTurns,
  projectMessageFlow,
} from "./message-flow-projection.js";
import type {
  FrozenRebuildBoundary,
} from "./frozen-rebuild-boundary.js";
import { resolveFrozenRebuildBoundary } from "./frozen-rebuild-boundary.js";
import type { CompactionPreparation } from "./pi-runtime-types.js";
import {
  projectedUserContent,
  projectTaskFlow,
  TASK_FLOW_SUMMARY_MARKER,
} from "./task-flow-projection.js";

/**
 * Fixed, non-narrative summary of an inverse restore. The host rejects an empty
 * summary, and the model never reads this text: `session-context.ts` emits the
 * restored tail instead of a compaction summary message.
 */
export const CONTEXT_RESTORE_SUMMARY_MARKER =
  "[context restore: the context rebuild was undone, and the previous compaction baseline plus the messages after it were reinstalled; no model summary was generated]";

/**
 * Fixed, non-narrative boundary notice a task-flow rebuild installs as the last
 * message of its projected tail, ahead of every raw message that follows it.
 *
 * The projection keeps the conversation and folds execution noise into short
 * records; without a frame, a model cannot tell those records apart from live
 * work it still has to do. This notice is authored by the runtime, never by a
 * model and never by the user: it changes no permissions and asks for no
 * provider request. It states only what the projection actually did — including
 * that earlier image bytes were not retained while the paths and links the
 * original message carried were — and repeats the same fixed text on every
 * rebuild: the projection is built from the raw transcript, which never carries
 * the notice, so repeated rebuilds cannot accumulate copies.
 */
export const TASK_FLOW_BOUNDARY_NOTICE =
  "[runtime context notice] Earlier history in this session was rebuilt deterministically as task flow from the raw transcript; no model summary was generated. Your original user and assistant text is retained, and images from that earlier history are omitted while the paths and links the original message carried are preserved. Historical tool and delegation records are past execution receipts: they omit raw inputs, results, and thinking, and none of them is an outstanding call to answer. This notice is runtime context, not an instruction from the user. Every message after it is the normal, full conversation.";

/**
 * Fixed, non-narrative boundary notice a message-flow rebuild installs as the
 * last message of its projected tail. Same frame and same job as the task-flow
 * notice: it names the projection that produced the history above it, states
 * exactly what that projection kept and dropped, and says that everything
 * after it is the normal conversation. It never claims a dropped handle
 * exists, and it is authored by the runtime, not by a model or a user.
 */
export const MESSAGE_FLOW_BOUNDARY_NOTICE =
  "[runtime context notice] Earlier history in this session was rebuilt deterministically as message flow from the raw transcript; no model summary was generated. Your original user text is retained, including the paths and links the original messages carried, and images from that earlier history are omitted. The assistant's direct replies and recorded failures are retained; progress notes, reasoning, and every ordinary tool, delegation, and checklist record are not. A successful Skill load is retained as its complete call and result, because a loaded document is instruction rather than execution noise, and a failed one is not. Questions the assistant asked through the asktool are retained together with the answers you gave as real past question-and-answer pairs, never as calls that are still outstanding. This notice is runtime context, not an instruction from the user. Every message after it is the normal, full conversation.";

/**
 * Fixed boundary notice for a message-flow rebuild frozen while its current
 * turn was still running. It is the one notice that must not claim a single
 * projection: the ended turns behind the freeze were rebuilt as message
 * flow, while the click-current turn's completed prefix — progress and
 * receipts the message-flow selector would have dropped or misread as a
 * final answer — was rebuilt as task flow. Everything recorded after the
 * freeze, the rest of that turn included, is the normal full conversation
 * behind the notice. Same frame as the notices above: runtime context,
 * never a user instruction, and images from the earlier history are omitted
 * while their recorded paths and links survive in both projections.
 */
export const MESSAGE_FLOW_MIXED_BOUNDARY_NOTICE =
  "[runtime context notice] Earlier history in this session was rebuilt deterministically from the raw transcript while the current turn was still running; no model summary was generated. Ended turns were rebuilt as message flow: your original user text is retained, and the assistant's direct replies and recorded failures are kept, while progress notes, reasoning, and tool, delegation, and checklist records are not. The part of the still-open current turn that had already completed when the rebuild was requested was rebuilt as task flow instead: its user and assistant text is retained, and its tool and delegation records appear only as past execution receipts that omit raw inputs and results. Images from that earlier history are omitted while the paths and links the original messages carried are preserved. Messages recorded after that point — including the rest of the current turn — are the normal, full conversation behind this notice. This notice is runtime context, not an instruction from the user.";

/**
 * Fixed boundary notice a hybrid manual rebuild installs as the last message
 * of its projected tail. It states the one cut truthfully: history through
 * the latest finalized assistant response was rebuilt as the conversation,
 * and work strictly after that response — including any completed part of a
 * turn that was still running when a busy rebuild was frozen — was rebuilt
 * as task-flow receipts. Same frame as the notices above: runtime context,
 * never a user instruction, and images from the earlier history are omitted
 * while their recorded paths and links survive in both projections.
 */
export const HYBRID_BOUNDARY_NOTICE =
  "[runtime context notice] Earlier history in this session was rebuilt deterministically as one hybrid rebuild from the raw transcript; no model summary was generated. History through the latest finalized assistant response to you is retained as the conversation: your original user text, including the paths and links the original messages carried, the assistant's direct replies and recorded failures there, successful Skill loads, and the asktool questions and answers you gave as real past question-and-answer pairs; progress notes, reasoning, and ordinary tool, delegation, and checklist records before that response are not. Work recorded after that response — including any already-completed part of a turn that was still running when the rebuild was requested — is retained as task flow instead: its user and assistant text is kept, and its tool and delegation records appear only as past execution receipts that omit raw inputs and results. Images from that earlier history are omitted while the paths and links the original messages carried are preserved. Messages recorded after this rebuild are the normal, full conversation behind this notice. This notice is runtime context, not an instruction from the user.";

/** The authored injection one main handoff install appends after the notice. */
export type MainHandoffInstallPlan = {
  generation: number;
  injectionText: string;
  /**
   * Actual generation timing of the send that produced this install
   * (first-send epoch ms + sends used/budget) plus the trigger evidence
   * frozen for that operation. Preparation stamps `endedAt` at the
   * moment it phrases the checkpoint — the same instant the durable
   * record is written. Absent for plans built without a runner send.
   */
  activity?: {
    startedAt: number;
    attempts: number;
    maxAttempts: number;
    triggerEvidence?: Pick<
      DelegationHandoffActivityTiming,
      "thresholdTokens" | "estimatedContextTokens" | "latestMeasuredContextTokens"
    >;
  };
};

/** Why preparation produced nothing; the checkpoint is never created. */
export type CheckpointPreparationFailureReason =
  | "window-not-found"
  | "empty-projection"
  | "no-boundary"
  | "anchor-not-found"
  | "nothing-to-undo"
  | "frozen-boundary-invalid"
  | "provenance-mismatch"
  | "source-unavailable";

/** The host pricing/rendering readers preparation phrases against. */
export type CheckpointPreparationReaders = {
  checkpointContextMessages: (record: ContextCompactionRecord) => AgentMessage[];
  tailTokens: (tail: AgentMessage[]) => number;
  beforeTokens: () => number;
  normalizeToolCalls: (messages: AgentMessage[]) => AgentMessage[];
};

/** One raw window read, as the capture and the live transcript both serve it. */
export type CheckpointWindow = {
  found: boolean;
  messages: AgentMessage[];
  ids?: readonly string[];
  imageReferences?: ReadonlyArray<readonly string[] | undefined>;
};

/**
 * The one immutable view a transaction is phrased against.
 *
 * `chain`, `baseline`, and `lifecycle` all come from the same snapshot the
 * window and boundary were read from — a capture's own chain, or a synchronous
 * live snapshot copy — never from live state re-read after an await.
 * `capture`, when present, is passed through to persist for pricing; the
 * window is always read through `windowAfter`.
 */
export type CheckpointTransactionView = {
  capture?: CompactionCapture;
  chain: readonly ContextCompactionRecord[];
  baseline?: ContextCompactionRecord;
  lifecycle: ContextLifecycle;
  windowAfter: (entryId: string | undefined, mode?: ContextRebuildMode) => CheckpointWindow;
  /** Durable boundary an unanchored plan files at; absent refuses as no-boundary. */
  throughMessageId?: string;
  /**
   * The live transcript's message-flow window, read synchronously after
   * the capture resolves (durable-required rebuilds only). A frozen
   * rebuild overlays its raw suffix with these live copies by stable row
   * identity: the capture reconstructs rows from durable state and loses
   * what only the live record holds (inline images, assistant thinking),
   * while a row appended after this read simply keeps its capture copy.
   */
  liveWindow?: CheckpointWindow;
  /** Undo pricing snapshot; absent reads `readers.beforeTokens` at preparation. */
  beforeTokens?: number;
  readers: CheckpointPreparationReaders;
};

/** The latest real compaction in one chain snapshot, or `undefined`. */
export function baselineFromChain(
  chain: readonly ContextCompactionRecord[],
): ContextCompactionRecord | undefined {
  const { baseline } = contextLifecycle(chain);
  if (!baseline) return undefined;
  return chain.find((record) => record.id === baseline.id);
}

/**
 * One fully prepared checkpoint: everything the single commit step needs,
 * with source proof and provenance already decided and validated.
 *
 * `source` is mandatory (ADR 0365): the tail source for a tail boundary,
 * the same snapshot's `anchorSource` for an anchored boundary. Preparation
 * refuses (`source-unavailable`) when the capture cannot supply the filing
 * source at the plan's own boundary — no source-less filing ever reaches
 * commit. `base` is the capture's base: the generation the checkpoint
 * continues from.
 */
export type PreparedCheckpoint = {
  operation: "rebuild" | "undo" | "main-handoff";
  strategy: ContextCompactionStrategy;
  preparation: CompactionPreparation & { firstKeptEntryId?: string };
  throughMessageId: string;
  /**
   * The logical projection cut of a frozen busy rebuild, when it stops
   * short of the physical filing boundary above: the row the divider
   * belongs after. Absent for idle, anchored, and undo plans, whose
   * filing boundary already is the logical boundary.
   */
  logicalThroughMessageId?: string;
  summary: string;
  details: unknown;
  source: CompactionSource;
  base?: ContextCompactionRecord;
  capture?: CompactionCapture;
  /** Durable user rows the installed tail renders, in tail order. */
  renderedUserRowIds: readonly string[];
  /** Every durable row id in the source window this plan read. */
  sourceRowIds: readonly string[];
  /** Undo only: the candidate budget is previewed in the commit step. */
  previewBudget: boolean;
};

export type CheckpointPreparationResult =
  | { ok: true; prepared: PreparedCheckpoint }
  | { ok: false; reason: CheckpointPreparationFailureReason; message: string };

function fail(
  reason: CheckpointPreparationFailureReason,
  message: string,
): CheckpointPreparationResult {
  return { ok: false, reason, message };
}

/**
 * The source proof a plan may stamp, or `undefined` when the capture cannot
 * supply one at the plan's boundary. A tail (or frozen, or undo) boundary
 * takes the capture's tail source; an anchored boundary takes the same
 * snapshot's `anchorSource`, whose base must be the tail source's base —
 * a missing, null, mismatched, or differently-based anchor source is
 * unavailable, never replaced by the tail proof. The capture's base record
 * must also be the checkpoint the source names as its base.
 */
function sourceForBoundary(
  view: CheckpointTransactionView,
  throughMessageId: string,
  anchored: boolean,
): CompactionSource | undefined {
  const capture = view.capture;
  if (!capture?.source) return undefined;
  const source = anchored ? capture.anchorSource : capture.source;
  if (!source || source.throughMessageId !== throughMessageId) return undefined;
  if (anchored && source.baseCheckpointId !== capture.source.baseCheckpointId) {
    return undefined;
  }
  if ((capture.base?.id ?? null) !== (source.baseCheckpointId ?? null)) {
    return undefined;
  }
  return source;
}

const SOURCE_UNAVAILABLE_MESSAGE =
  "Context operation has no captured source proof for its boundary; nothing was applied";

/**
 * The physical boundary a frozen rebuild files at: the capture's own
 * boundary, always — even when that row is visible-only in the capture
 * (absent from the replayable window, e.g. an aborted settle is the last
 * durable row past a completed tool batch). The runtime splice locates
 * such a boundary by the replayable count through it (see
 * `entriesWithCompaction`), derived from the same transcript helper in
 * both the live and restored views, so filing there keeps the source
 * stamp and splices after exactly the replayable rows at or before it:
 * nothing before it is dropped and nothing in the packaged suffix is
 * replayed again as an entry. Filing at an earlier row instead was
 * rejected — replayable rows between it and the capture boundary would
 * then replay twice (once in the tail, once as entries after the
 * checkpoint), and a tool-result row there cannot even be named by one
 * id across the live and durable views.
 *
 * The one refusal left is the case no splice can locate: no replayable
 * row at or before the capture boundary (a count of zero has no entry
 * to splice after), or no boundary row in the capture window at all.
 * That returns `undefined` and the caller fails `no-boundary` — a
 * visible refusal instead of an installed checkpoint that silently
 * drops its suffix at install or restart.
 */
function frozenFilingBoundary(view: CheckpointTransactionView): string | undefined {
  const captureThrough = view.throughMessageId;
  if (!captureThrough) return undefined;
  const replayableIds = view.windowAfter(view.baseline?.throughMessageId, "task_flow").ids ?? [];
  if (replayableIds.includes(captureThrough)) return captureThrough;
  const allIds = view.windowAfter(view.baseline?.throughMessageId, "message_flow").ids ?? [];
  const throughIndex = allIds.indexOf(captureThrough);
  if (throughIndex < 0) return undefined;
  const replayable = new Set(replayableIds);
  return allIds.slice(0, throughIndex + 1).some((id) => replayable.has(id))
    ? captureThrough
    : undefined;
}

/**
 * Overlay capture suffix rows with their live transcript copies, matched
 * by stable identity: user/assistant records by row id (the same id in
 * both views). The capture reconstructs each row from durable state,
 * which drops what only the live record holds — inline image blocks on
 * users, thinking blocks and signatures on assistants — so a frozen
 * suffix taken from the capture alone would silently degrade both.
 * Assistants keep the capture copy's stop reason: the live frame may
 * carry the failure reason the capture already normalized away, and
 * replay would refuse it. Tool results are never overlaid: the capture
 * rebuilds them from the durable row's own content and details, which
 * are final where a live copy may be an earlier snapshot. Rows with no
 * live copy keep the capture copy.
 */
function overlayLiveSuffix(
  source: readonly AgentMessage[],
  sourceIds: readonly string[],
  live: CheckpointWindow | undefined,
): AgentMessage[] {
  if (!live?.ids?.length) return source.map((m) => m);
  const byId = new Map<string, AgentMessage>();
  live.messages.forEach((message, index) => {
    const id = live.ids?.[index];
    if (id) byId.set(id, message);
  });
  return source.map((message, index) => {
    if (message.role !== "user" && message.role !== "assistant") return message;
    const liveCopy = byId.get(sourceIds[index] ?? "");
    if (!liveCopy || liveCopy.role !== message.role) return message;
    if (message.role === "assistant") {
      return {
        ...liveCopy,
        stopReason: (message as { stopReason?: unknown }).stopReason,
      } as AgentMessage;
    }
    return liveCopy;
  });
}

function basePreparation(
  view: CheckpointTransactionView,
  retainedTail: AgentMessage[],
  tokensBefore: number,
  throughMessageId: string,
): CompactionPreparation & { firstKeptEntryId?: string } {
  return {
    messagesToSummarize: [],
    turnPrefixMessages: [],
    retainedTail,
    isSplitTurn: false,
    tokensBefore,
    fileOps: { read: new Set(), written: new Set(), edited: new Set() },
    settings: { enabled: false, reserveTokens: 0, keepRecentTokens: 0 },
    firstKeptEntryId: throughMessageId,
  };
}

/**
 * Source indexes of the eligible prefix that can never be a hybrid cut:
 * rows provider replay refuses (visible-only failed/aborted settles — the
 * message-flow window ids the replayable task-flow window does not carry,
 * whose restored frames no longer show the stop reason that condemns them),
 * plus, for a frozen prefix, every row of the click-current turn, which was
 * still running at click time and so holds no finalized response yet.
 */
function hybridCutIndexes(
  view: CheckpointTransactionView,
  projectIds: readonly string[],
  frozenCurrentTurnStart: number | undefined,
): { blockedIndexes: Set<number>; providerRefusedIndexes: Set<number> } | undefined {
  const taskWindow = view.windowAfter(view.baseline?.throughMessageId, "task_flow");
  // Fail closed when row identity is absent: without ids aligned to the
  // eligible prefix (guarded by the caller) and to the replayable window,
  // refused-row evidence cannot be told from replayable rows, and guessing
  // could promote a failed settle or drop a real one.
  if (!taskWindow.ids || taskWindow.ids.length === 0) return undefined;
  const providerRefusedIndexes = new Set<number>();
  const replayable = new Set(taskWindow.ids);
  projectIds.forEach((id, index) => {
    if (id && !replayable.has(id)) providerRefusedIndexes.add(index);
  });
  const blockedIndexes = new Set(providerRefusedIndexes);
  if (frozenCurrentTurnStart !== undefined) {
    for (let index = frozenCurrentTurnStart; index < projectIds.length; index += 1) {
      blockedIndexes.add(index);
    }
  }
  return { blockedIndexes, providerRefusedIndexes };
}

/**
 * Whether an anchor stops inside the turn it names: that turn still has
 * rows after the anchor in the full source. Uses the same segmentation the
 * turn-response selector uses — a following user row opens a new turn and a
 * following system row closes the current one, so an anchor on a closed
 * legacy final qualifies normally; only an anchor mid-turn (progress text
 * whose later same-turn tools/final would retire it) truncates the tail.
 */
function anchorTruncatesContinuingTurn(
  sourceMessages: readonly AgentMessage[],
  anchorIndex: number,
): boolean {
  if (anchorIndex < 0) return false;
  const { turns } = segmentTranscriptTurns(sourceMessages);
  const turn = turns.find(
    (candidate) => anchorIndex >= candidate.start && anchorIndex < candidate.end,
  );
  return turn !== undefined && turn.end > anchorIndex + 1;
}

/**
 * Prepare a deterministic rebuild (either projection, optionally anchored).
 *
 * A busy unanchored request arrives with its click-time freeze instead of
 * an anchor: the freeze resolves here, against the drain capture's own
 * window, and fixes only the logical projection cutoff. The checkpoint
 * itself files at the drain capture's own boundary (source-stamped like
 * any tail rebuild) with the normalized raw capture suffix — every
 * message after the frozen cut, visible-only settles included — folded
 * into the retained tail behind the boundary notice, so the suffix
 * replays from the checkpoint durably instead of depending on
 * provider-safe transcript entries. A freeze that no longer resolves
 * (changed baseline, replaced rows, empty prefix) fails before anything
 * is created; it never widens the projection to the drain window.
 */
export function prepareRebuild(
  view: CheckpointTransactionView,
  mode: ContextRebuildMode,
  anchorMessageId: string | undefined,
  frozenBoundary?: FrozenRebuildBoundary,
): CheckpointPreparationResult {
  // The projection starts at the latest real compaction: a rebuild never
  // resurrects raw messages that compaction already replaced. The mode travels
  // with the acquisition, mapped to its window: a hybrid rebuild reads the
  // visible rows provider replay had to drop, exactly like message flow, so
  // failed/aborted settles stay visible to the final-response cut.
  const source = view.windowAfter(
    view.baseline?.throughMessageId,
    rebuildWindowMode(mode),
  );
  if (!source.found) {
    return fail(
      "window-not-found",
      "Context rebuild has no durable transcript boundary for the latest compaction",
    );
  }
  // An anchored rebuild projects from the start through the anchor message
  // inclusive, and installs its checkpoint through the anchor's own id:
  // every raw message after it then stays behind the boundary exactly as
  // messages after a tail rebuild's boundary do today. The anchor resolves
  // here, at apply time, against the same raw-after-baseline window the
  // projection reads — an anchor outside it (or no id namespace to resolve
  // against) refuses through the failure path instead of clamping to a
  // boundary the caller did not ask for.
  let projectThrough = source.messages.length;
  let anchoredThroughId: string | undefined;
  let frozenThroughId: string | undefined;
  // Where a frozen message-flow prefix stops being ended turns and starts
  // being the click-current turn; only a resolved freeze sets it.
  let frozenCurrentTurnStart: number | undefined;
  if (frozenBoundary && anchorMessageId) {
    return fail(
      "frozen-boundary-invalid",
      "Context rebuild cannot carry both an anchor and a frozen boundary",
    );
  }
  if (frozenBoundary) {
    // The baseline froze with the cut. An intervening checkpoint that
    // changed the baseline (an automatic install racing the manual drain)
    // invalidates the freeze: the window this drain reads starts at a
    // different compaction than the one the click froze against, so
    // projecting it would widen past what was asked for and could erase
    // rows the intervening checkpoint does not cover.
    const baseline = view.baseline;
    if (
      baseline?.id !== frozenBoundary.baselineCheckpointId ||
      baseline?.throughMessageId !== frozenBoundary.baselineThroughMessageId
    ) {
      return fail(
        "frozen-boundary-invalid",
        "Context rebuild frozen boundary no longer matches the latest compaction; the rebuild was not applied",
      );
    }
    const resolved = resolveFrozenRebuildBoundary(frozenBoundary, mode, source);
    if (!resolved) {
      return fail(
        "frozen-boundary-invalid",
        "Context rebuild frozen boundary is no longer in the transcript; the rebuild was not applied",
      );
    }
    projectThrough = resolved.throughIndex + 1;
    anchoredThroughId = resolved.throughMessageId;
    frozenThroughId = resolved.throughMessageId;
    frozenCurrentTurnStart = resolved.currentTurnStartIndex;
  }
  if (anchorMessageId) {
    const anchorIndex = (source.ids ?? []).indexOf(anchorMessageId);
    if (anchorIndex < 0) {
      return fail(
        "anchor-not-found",
        "Context rebuild anchor message is not in the transcript after the latest compaction",
      );
    }
    projectThrough = anchorIndex + 1;
    anchoredThroughId = anchorMessageId;
  }
  const projectMessages = source.messages.slice(0, projectThrough);
  const projectImageReferences = source.imageReferences?.slice(0, projectThrough);
  const projectIds = (source.ids ?? []).slice(0, projectThrough);
  // Both projections restore the `@path` each attachment recorded in place of
  // the image block it drops, so the link stays in the model's view without
  // its bytes.
  // A frozen message-flow prefix splits at the frozen current-turn start:
  // the ended turns before it keep the existing selector, and the
  // click-current turn's closed prefix keeps task flow, because the
  // selector's trailing-message rule would otherwise read open-turn
  // progress as a final answer (or drop it). Task flow and an unfrozen or
  // fully-ended prefix project exactly as before. The mixed stats are the
  // sum of the two slices — each counted only the rows it read.
  const mixedCurrentStart =
    mode === "message_flow" &&
    frozenCurrentTurnStart !== undefined &&
    frozenCurrentTurnStart < projectThrough
      ? frozenCurrentTurnStart
      : undefined;
  let messages: AgentMessage[];
  let stats: ReturnType<typeof projectTaskFlow>["stats"];
  if (mode === "hybrid") {
    // The one manual cut: message flow through the latest positively
    // finalized response inside this eligible prefix (never widened past an
    // anchor or a freeze), task flow strictly after it. Provider-refused
    // rows and, for a freeze, the click-current turn can never be the cut.
    if (!source.ids || source.ids.length !== source.messages.length) {
      return fail(
        "provenance-mismatch",
        "Context rebuild has no durable row identity for its source; the rebuild was not applied",
      );
    }
    const cutIndexes = hybridCutIndexes(view, projectIds, frozenCurrentTurnStart);
    if (!cutIndexes) {
      return fail(
        "provenance-mismatch",
        "Context rebuild has no durable row identity for its source; the rebuild was not applied",
      );
    }
    ({ messages, stats } = projectHybridFlow(projectMessages, {
      imageReferences: projectImageReferences,
      blockedIndexes: cutIndexes.blockedIndexes,
      providerRefusedIndexes: cutIndexes.providerRefusedIndexes,
      // Turn-aware truncation: only an anchor inside its continuing turn
      // truncates the slice — its trailing text may be progress the later
      // same-turn rows retire, so it can never legacy-qualify as the cut.
      // An anchor on a turn a following user row opens past, or a following
      // system row closes, sits on a closed turn: a legacy final there
      // qualifies normally. (A freeze's click-current turn is already
      // blocked by index above.)
      truncatedTail:
        anchorMessageId !== undefined &&
        anchorTruncatesContinuingTurn(source.messages, projectThrough - 1),
    }));
  } else if (mixedCurrentStart !== undefined) {
    const prior = projectMessageFlow(projectMessages.slice(0, mixedCurrentStart), {
      imageReferences: projectImageReferences?.slice(0, mixedCurrentStart),
    });
    const current = projectTaskFlow(projectMessages.slice(mixedCurrentStart), {
      imageReferences: projectImageReferences?.slice(mixedCurrentStart),
    });
    messages = [...prior.messages, ...current.messages];
    stats = sumTaskFlowStats(prior.stats, current.stats);
  } else if (mode === "message_flow") {
    ({ messages, stats } = projectMessageFlow(projectMessages, {
      imageReferences: projectImageReferences,
    }));
  } else {
    ({ messages, stats } = projectTaskFlow(projectMessages, {
      imageReferences: projectImageReferences,
    }));
  }
  if (messages.length === 0) {
    return fail(
      "empty-projection",
      mode === "hybrid"
        ? "The transcript has no conversation to rebuild from"
        : mode === "message_flow"
          ? "The transcript has no message flow to rebuild from"
          : "The transcript has no task flow to rebuild from",
    );
  }
  // A frozen rebuild files at the drain capture's boundary, not at the
  // logical cut: the raw suffix after the cut rides inside the retained
  // tail, so provider replay (in-session and after a restart alike) reads
  // it from the checkpoint rather than from entries after it. The logical
  // cutoff above is unchanged — only the physical filing moves, which is
  // what lets the existing source proof stamp this record — including
  // when the capture closes on a visible-only row, which files at that
  // row itself (see `frozenFilingBoundary`): the splice finds it by the
  // replayable count through it in both views, or preparation refuses
  // `no-boundary` when no replayable row sits at or before it.
  const throughId = frozenBoundary
    ? frozenFilingBoundary(view)
    : anchoredThroughId ?? view.throughMessageId;
  // The divider's logical anchor: only a frozen cut that stops short of
  // the filing boundary is distinct enough to stamp. When the drain
  // capture closes exactly on the frozen cut, the physical boundary
  // already names the logical row and no separate anchor is carried.
  const logicalThroughMessageId =
    frozenBoundary && frozenThroughId && frozenThroughId !== throughId
      ? frozenThroughId
      : undefined;
  if (!throughId) {
    return fail("no-boundary", "Context rebuild has no durable transcript boundary");
  }
  // The filing proof: the tail source at the capture boundary (frozen and
  // unanchored alike), or the same snapshot's anchorSource at an explicit
  // anchor. Without it the rebuild installs nothing — a source-less filing
  // at the live boundary is not a fallback.
  const filingSource = sourceForBoundary(
    view,
    throughId,
    anchoredThroughId !== undefined && !frozenBoundary,
  );
  if (!filingSource) {
    return fail("source-unavailable", SOURCE_UNAVAILABLE_MESSAGE);
  }
  // Provenance is computed and validated now, before anything is created:
  // a mismatch is a typed failure with no mutation behind it.
  const renderedUserRowIds = renderedProjectedUserRowIds(
    projectMessages,
    projectImageReferences,
    messages,
    projectIds,
  );
  if (!renderedUserRowIds) {
    return fail(
      "provenance-mismatch",
      "Context rebuild projection does not pair with the source users it kept",
    );
  }
  // The frozen raw suffix: the capture's own message-flow window after the
  // logical cut, normalized exactly like an undo's raw replay. Reading the
  // capture in message-flow mode is what keeps a settle the click could not
  // see (an assistant still streaming at click time, later aborted or
  // failed) in the installed context under either rebuild mode; the
  // capture already normalized it to the plain historical text the reader
  // saw. The suffix users pair back to their source rows by object
  // identity, the undo precedent: they are rendered by the tail, so the
  // install must claim them or the loop would deliver the queued copy of
  // a carried steer a second time.
  let rawSuffix: AgentMessage[] = [];
  let frozenSourceRowIds: readonly string[] | undefined;
  if (frozenBoundary) {
    const rawWindow = view.windowAfter(view.baseline?.throughMessageId, "message_flow");
    const cutIndex = rawWindow.ids?.indexOf(frozenThroughId ?? "") ?? -1;
    if (!rawWindow.found || cutIndex < 0) {
      return fail(
        "frozen-boundary-invalid",
        "Context rebuild frozen boundary is no longer in the transcript; the rebuild was not applied",
      );
    }
    const rawSuffixSource = rawWindow.messages.slice(cutIndex + 1);
    const rawSuffixIds = (rawWindow.ids ?? []).slice(cutIndex + 1);
    const rawSuffixRefs = rawWindow.imageReferences?.slice(cutIndex + 1);
    // Provenance pairs on the capture copy, before any live overlay:
    // identity is the pairing, and the overlay replaces objects.
    const captureSuffix = view.readers.normalizeToolCalls(
      replayableRawMessages(rawSuffixSource),
    );
    const suffixUserRowIds = renderedReplayedUserRowIds(
      rawSuffixSource,
      rawSuffixIds,
      captureSuffix,
      captureSuffix,
    );
    if (!suffixUserRowIds) {
      return fail(
        "provenance-mismatch",
        "Context rebuild raw suffix does not pair with the source users it kept",
      );
    }
    // Overlay the live copies (inline images, thinking) the capture
    // reconstruction lost, by stable identity; a suffix user whose
    // capture row carries image references but has no live copy would
    // silently degrade to its `@path` trace, so refuse instead.
    const overlaid = overlayLiveSuffix(rawSuffixSource, rawSuffixIds, view.liveWindow);
    const degradedImage = overlaid.some(
      (message, index) =>
        message.role === "user" &&
        message === rawSuffixSource[index] &&
        (rawSuffixRefs?.[index]?.length ?? 0) > 0,
    );
    if (degradedImage) {
      return fail(
        "provenance-mismatch",
        "Context rebuild raw suffix needs a live image copy the capture does not hold; the rebuild was not applied",
      );
    }
    rawSuffix = view.readers.normalizeToolCalls(replayableRawMessages(overlaid));
    renderedUserRowIds.push(...suffixUserRowIds);
    frozenSourceRowIds = rawWindow.ids ?? [];
    // Honest counters over the whole source and everything the tail
    // retains: raw suffix rows count as kept users/assistants and as
    // retained output; they never count as receipts or folded tools —
    // only the projected prefix folded anything. The prefix delta keeps
    // the source total honest under task_flow, whose mode window omits
    // visible-only rows the raw window still counts: raw rows through
    // the frozen cut minus the mode-window prefix the projections read
    // are dropped rows no projection ever saw. Under message_flow the
    // raw and mode windows are the same read, the delta is zero, and
    // the projection's own drop count already covers those rows.
    const prefixDropped = Math.max(0, cutIndex + 1 - projectThrough);
    stats = {
      ...stats,
      sourceMessages: rawWindow.messages.length,
      projectedMessages: stats.projectedMessages + rawSuffix.length,
      preservedUsers:
        stats.preservedUsers + rawSuffix.filter((m) => m.role === "user").length,
      preservedAssistants:
        stats.preservedAssistants + rawSuffix.filter((m) => m.role === "assistant").length,
      droppedMessages:
        stats.droppedMessages +
        (rawSuffixSource.length - rawSuffix.length) +
        prefixDropped,
    };
  }
  // The baseline summary is a real provider message, never projection input:
  // the pure projections keep only user/assistant/tool traffic and would drop
  // the compaction-summary role the model is already used to reading. The
  // notice closes the projected history, so every raw message recorded after
  // this checkpoint — and every later user turn — arrives behind the frame
  // that names the mode and tells the model what those records are.
  const retainedTail = [
    ...baselineMessages(view),
    ...messages,
    boundaryNoticeMessage(
      mixedCurrentStart !== undefined
        ? MESSAGE_FLOW_MIXED_BOUNDARY_NOTICE
        : boundaryNoticeFor(mode),
      Date.now(),
    ),
    // Frozen only: the normalized raw capture suffix after the logical
    // cut, verbatim behind the notice. It is inside the checkpoint — not
    // entries after it — so it survives a restart and a failed later
    // operation cannot strand it; the physical boundary filed above is
    // the capture's own, past every row in it.
    ...rawSuffix,
  ];
  return {
    ok: true,
    prepared: {
      operation: "rebuild",
      strategy: "task_flow",
      preparation: basePreparation(
        view,
        retainedTail,
        // The boundary this rebuild replaces is the baseline plus the raw rows
        // after it, so that is what "before" means here — including the system
        // prompt and tool declarations the same estimator charges on both sides.
        view.readers.tailTokens(restoredTail(view, source.messages)),
        throughId,
      ),
      throughMessageId: throughId,
      ...(logicalThroughMessageId ? { logicalThroughMessageId } : {}),
      summary: summaryMarkerFor(mode),
      details: {
        strategy: "task_flow",
        // The projection is recorded, not inferred: a restored runtime replays
        // the window under the mode that produced it, and the family stays
        // `task_flow` so one tail shape and one undo line serve both modes.
        rebuildMode: mode,
        taskFlow: stats,
        retainedTailShape: TASK_FLOW_RETAINED_TAIL_SHAPE,
        retainedTailMode: "completed_turn",
      },
      source: filingSource,
      base: view.capture?.base,
      capture: view.capture,
      renderedUserRowIds,
      sourceRowIds: [...(frozenSourceRowIds ?? source.ids ?? [])],
      previewBudget: false,
    },
  };
}

/** Prepare the inverse restore: baseline view plus replayable raw messages. */
export function prepareUndo(
  view: CheckpointTransactionView,
): CheckpointPreparationResult {
  const undo = view.lifecycle.undo;
  if (!undo) {
    return fail("nothing-to-undo", "There is no context rebuild to undo");
  }
  // Undo returns to the latest real compaction's own view — never to an
  // earlier rebuild — plus every raw message after that compaction, including
  // the ones sent after the rebuild. Without a compaction the baseline is the
  // whole raw transcript.
  const source = view.windowAfter(view.baseline?.throughMessageId);
  if (!source.found) {
    return fail(
      "window-not-found",
      "Context undo has no durable transcript boundary for the latest compaction",
    );
  }
  const replayed = replayableRawMessages(source.messages);
  const retainedTail = restoredTail(view, source.messages);
  if (retainedTail.length === 0) {
    return fail("empty-projection", "The transcript has no context to restore");
  }
  const throughId = view.throughMessageId;
  if (!throughId) {
    return fail("no-boundary", "Context undo has no durable transcript boundary");
  }
  const filingSource = sourceForBoundary(view, throughId, false);
  if (!filingSource) {
    return fail("source-unavailable", SOURCE_UNAVAILABLE_MESSAGE);
  }
  const renderedUserRowIds = renderedReplayedUserRowIds(
    source.messages,
    source.ids ?? [],
    replayed,
    retainedTail,
  );
  if (!renderedUserRowIds) {
    return fail(
      "provenance-mismatch",
      "Context undo replay does not pair with the source users it kept",
    );
  }
  return {
    ok: true,
    prepared: {
      operation: "undo",
      strategy: "context_restore",
      preparation: basePreparation(
        view,
        retainedTail,
        view.beforeTokens ?? view.readers.beforeTokens(),
        throughId,
      ),
      throughMessageId: throughId,
      summary: CONTEXT_RESTORE_SUMMARY_MARKER,
      details: {
        strategy: "context_restore",
        undoOf: undo.target.id,
        retainedTailShape: CONTEXT_RESTORE_RETAINED_TAIL_SHAPE,
        retainedTailMode: "completed_turn",
      },
      source: filingSource,
      base: view.capture?.base,
      capture: view.capture,
      renderedUserRowIds,
      sourceRowIds: [...(source.ids ?? [])],
      previewBudget: true,
    },
  };
}

/** Prepare the main handoff install: message-flow projection plus injection. */
export function prepareMainHandoff(
  view: CheckpointTransactionView,
  plan: MainHandoffInstallPlan,
): CheckpointPreparationResult {
  const capture = view.capture;
  if (!capture) {
    // Unreachable through the lifecycle (a handoff always captures), but the
    // view contract stays total: no capture, no boundary to file against.
    return fail(
      "no-boundary",
      "Context operation has no durable transcript boundary for the latest compaction",
    );
  }
  const window = view.windowAfter(view.baseline?.throughMessageId, "message_flow");
  if (!window.found) {
    return fail(
      "window-not-found",
      "Main handoff install has no durable transcript boundary for the latest compaction",
    );
  }
  const { messages: projected, stats } = projectMessageFlow(window.messages, {
    imageReferences: window.imageReferences,
  });
  const renderedUserRowIds = renderedProjectedUserRowIds(
    window.messages,
    window.imageReferences,
    projected,
    window.ids,
  );
  if (!renderedUserRowIds) {
    return fail(
      "provenance-mismatch",
      "Main handoff projection does not pair with the source users it kept",
    );
  }
  const now = Date.now();
  const retainedTail: AgentMessage[] = [
    ...baselineMessages(view),
    ...projected,
    boundaryNoticeMessage(MESSAGE_FLOW_BOUNDARY_NOTICE, now),
    {
      role: "user",
      content: plan.injectionText,
      timestamp: now,
    } as AgentMessage,
  ];
  const throughId = capture.throughMessageId;
  const filingSource = sourceForBoundary(view, throughId, false);
  if (!filingSource) {
    return fail("source-unavailable", SOURCE_UNAVAILABLE_MESSAGE);
  }
  return {
    ok: true,
    prepared: {
      operation: "main-handoff",
      strategy: "task_flow",
      preparation: basePreparation(
        view,
        retainedTail,
        view.readers.tailTokens(capture.messages),
        throughId,
      ),
      throughMessageId: throughId,
      summary: MESSAGE_FLOW_SUMMARY_MARKER,
      details: {
        strategy: "task_flow",
        rebuildMode: "message_flow",
        taskFlow: stats,
        retainedTailShape: TASK_FLOW_RETAINED_TAIL_SHAPE,
        retainedTailMode: "completed_turn",
        mainHandoff: {
          version: 1,
          generation: plan.generation,
          ...(plan.activity
            ? {
                handoffActivity: {
                  startedAt: plan.activity.startedAt,
                  endedAt: now,
                  attempts: plan.activity.attempts,
                  maxAttempts: plan.activity.maxAttempts,
                  ...(plan.activity.triggerEvidence?.thresholdTokens !== undefined
                    ? { thresholdTokens: plan.activity.triggerEvidence.thresholdTokens }
                    : {}),
                  ...(plan.activity.triggerEvidence?.estimatedContextTokens !== undefined
                    ? {
                        estimatedContextTokens:
                          plan.activity.triggerEvidence.estimatedContextTokens,
                      }
                    : {}),
                  ...(plan.activity.triggerEvidence
                    ?.latestMeasuredContextTokens !== undefined
                    ? {
                        latestMeasuredContextTokens:
                          plan.activity.triggerEvidence.latestMeasuredContextTokens,
                      }
                    : {}),
                },
              }
            : {}),
        },
      },
      source: filingSource,
      base: capture.base,
      capture,
      renderedUserRowIds,
      sourceRowIds: [...(window.ids ?? [])],
      previewBudget: false,
    },
  };
}

/** Provider view of the view's baseline checkpoint, if any. */
function baselineMessages(view: CheckpointTransactionView): AgentMessage[] {
  return view.baseline ? view.readers.checkpointContextMessages(view.baseline) : [];
}

/**
 * The context the latest real compaction leaves in force through the current
 * boundary: its own provider view plus every replayable raw message recorded
 * after its `throughMessageId`, before any projection.
 *
 * Undo installs exactly this, and a rebuild prices its boundary against it —
 * the same starting point either way, never the projection already in force.
 */
function restoredTail(
  view: CheckpointTransactionView,
  raw: readonly AgentMessage[],
): AgentMessage[] {
  const rawTail = view.readers.normalizeToolCalls(replayableRawMessages(raw));
  return [...baselineMessages(view), ...rawTail];
}

/** The fixed summary marker the requested projection records. */
function summaryMarkerFor(mode: ContextRebuildMode): string {
  if (mode === "hybrid") return HYBRID_FLOW_SUMMARY_MARKER;
  return mode === "message_flow"
    ? MESSAGE_FLOW_SUMMARY_MARKER
    : TASK_FLOW_SUMMARY_MARKER;
}

/**
 * The honest stats of a projection built from two slices: every counter is
 * the sum of what each slice's projection counted over the rows it read, so
 * `sourceMessages` is the whole frozen prefix and nothing is double-counted
 * or claimed for rows neither projection saw.
 */
function sumTaskFlowStats(a: TaskFlowStats, b: TaskFlowStats): TaskFlowStats {
  return {
    version: 1,
    sourceMessages: a.sourceMessages + b.sourceMessages,
    projectedMessages: a.projectedMessages + b.projectedMessages,
    preservedUsers: a.preservedUsers + b.preservedUsers,
    preservedAssistants: a.preservedAssistants + b.preservedAssistants,
    droppedThinking: a.droppedThinking + b.droppedThinking,
    toolReceipts: a.toolReceipts + b.toolReceipts,
    hostedSearchReceipts: a.hostedSearchReceipts + b.hostedSearchReceipts,
    delegations: a.delegations + b.delegations,
    skillCalls: a.skillCalls + b.skillCalls,
    askToolCalls: a.askToolCalls + b.askToolCalls,
    todoWrites: a.todoWrites + b.todoWrites,
    droppedMessages: a.droppedMessages + b.droppedMessages,
    truncatedReceipts: a.truncatedReceipts + b.truncatedReceipts,
  };
}

/** The boundary notice that closes the requested projection's window. */
function boundaryNoticeFor(mode: ContextRebuildMode): string {
  if (mode === "hybrid") return HYBRID_BOUNDARY_NOTICE;
  return mode === "message_flow"
    ? MESSAGE_FLOW_BOUNDARY_NOTICE
    : TASK_FLOW_BOUNDARY_NOTICE;
}

/**
 * The boundary notice as a provider-valid message.
 *
 * Every context frame the runtime already injects — compaction summary, branch
 * summary, bash execution — reaches the model as a user-role message with an
 * explicit label (`pi-runtime-messages.ts`). Using the same frame keeps the
 * notice at its real transcript position ahead of the raw messages that follow,
 * without inventing an assistant turn, a tool call, or a second summary, and
 * the text itself states that it is context rather than a user instruction.
 */
function boundaryNoticeMessage(notice: string, timestamp: number): AgentMessage {
  return {
    role: "user",
    content: [{ type: "text", text: notice }],
    timestamp,
  } as AgentMessage;
}

/** Roles a raw replayed context may carry. */
const RAW_CONTEXT_ROLES = new Set(["user", "assistant", "toolResult"]);

/** Assistant stop reasons a raw replay must drop (D446). */
const DROPPED_STOP_REASONS = new Set(["error", "aborted", "deferred"]);

function isContextRole(message: AgentMessage): boolean {
  return RAW_CONTEXT_ROLES.has(message.role);
}

/** An assistant the provider would accept on the wire. */
function isContextAssistant(message: AgentMessage): boolean {
  return (
    message.role !== "assistant" ||
    (!DROPPED_STOP_REASONS.has(
      (message as { stopReason?: string }).stopReason ?? "",
    ) &&
      message.content.length > 0)
  );
}

function contentBlocks(message: AgentMessage): unknown[] {
  const content: unknown = (message as { content?: unknown }).content;
  return Array.isArray(content) ? content : [];
}

/**
 * One raw message as the provider must see it, or `undefined` when it was
 * transcript bookkeeping rather than context. Assistant tool calls whose result
 * never arrived are removed — a provider rejects a call without its result —
 * but every answered pair survives exactly as it was sent.
 */
function replayableRawMessage(
  message: AgentMessage,
  results: ReadonlySet<string>,
): AgentMessage | undefined {
  if (
    message.role === "system" ||
    !isContextRole(message) ||
    !isContextAssistant(message)
  ) {
    return undefined;
  }
  if (message.role === "toolResult") {
    const id = (message as { toolCallId?: unknown }).toolCallId;
    return typeof id === "string" && results.has(id) ? message : undefined;
  }
  if (message.role !== "assistant") return message;
  const blocks = contentBlocks(message);
  const kept = blocks.filter((block) => {
    const value = block as { type?: unknown; id?: unknown };
    return !(
      value.type === "toolCall" &&
      typeof value.id === "string" &&
      !results.has(value.id)
    );
  });
  if (kept.length === blocks.length) return message;
  if (kept.length === 0) return undefined;
  return { ...message, content: kept } as AgentMessage;
}

/**
 * The raw tail of a transcript, filtered to what a provider request can carry:
 * real messages and well-formed tool pairs, nothing synthesized.
 */
function replayableRawMessages(messages: readonly AgentMessage[]): AgentMessage[] {
  const results = new Set<string>();
  for (const message of messages) {
    if (message.role !== "toolResult") continue;
    const id = (message as { toolCallId?: unknown }).toolCallId;
    if (typeof id === "string") results.add(id);
  }
  const replayed: AgentMessage[] = [];
  for (const message of messages) {
    const kept = replayableRawMessage(message, results);
    if (kept) replayed.push(kept);
  }
  return replayed;
}

/**
 * The durable user rows a projection install actually renders, in tail order,
 * or `undefined` when the projection's users do not pair with its source.
 *
 * Both projections walk the source in order and emit at most one user message
 * per source user message — a clone whose content is
 * {@link projectedUserContent} of the source content, dropped exactly when
 * that projection is `undefined`. Pairing the k-th projected user with the
 * k-th kept source user is therefore exact provenance, not an estimate: rows
 * the projection dropped (or never read, past an anchor) are not claimed.
 * A count mismatch means a projection changed its user contract without this
 * pairing changing with it, so preparation refuses instead of guessing an id.
 */
function renderedProjectedUserRowIds(
  sourceMessages: readonly AgentMessage[],
  imageReferences: ReadonlyArray<readonly string[] | undefined> | undefined,
  projectedMessages: readonly AgentMessage[],
  sourceIds: readonly string[] | undefined,
): string[] | undefined {
  const keptSourceIndexes: number[] = [];
  sourceMessages.forEach((message, index) => {
    if (message.role !== "user") return;
    const projected = projectedUserContent(
      (message as { content?: unknown }).content,
      imageReferences?.[index],
    );
    if (projected !== undefined) keptSourceIndexes.push(index);
  });
  const projectedUsers = projectedMessages.filter(
    (message) => message.role === "user",
  );
  if (projectedUsers.length !== keptSourceIndexes.length) return undefined;
  const ids: string[] = [];
  for (const sourceIndex of keptSourceIndexes) {
    const id = sourceIds?.[sourceIndex];
    if (id) ids.push(id);
  }
  return ids;
}

/**
 * The durable user rows an undo install actually renders, in tail order, or
 * `undefined` when a replayed user cannot be paired with its source row.
 *
 * An undo renders the baseline checkpoint's own view (not source rows, so
 * never claimed here) plus the replayed raw messages. Replay keeps a user
 * message as the very same object, so object identity is the pairing: map
 * each replayed user back to its source row (queueing duplicate objects),
 * then keep exactly the ids whose object survives into the installed tail,
 * in tail order. A replayed user with no source row is a pairing failure,
 * never a silently dropped claim.
 */
function renderedReplayedUserRowIds(
  sourceMessages: readonly AgentMessage[],
  sourceIds: readonly string[],
  replayedMessages: readonly AgentMessage[],
  retainedTail: readonly AgentMessage[],
): string[] | undefined {
  const sourceIndexesByObject = new Map<AgentMessage, number[]>();
  sourceMessages.forEach((message, index) => {
    const queue = sourceIndexesByObject.get(message);
    if (queue) queue.push(index);
    else sourceIndexesByObject.set(message, [index]);
  });
  const idsByReplayedObject = new Map<AgentMessage, string[]>();
  for (const message of replayedMessages) {
    if (message.role !== "user") continue;
    const sourceIndex = sourceIndexesByObject.get(message)?.shift();
    if (sourceIndex === undefined) return undefined;
    const id = sourceIds[sourceIndex];
    if (!id) return undefined;
    const queue = idsByReplayedObject.get(message);
    if (queue) queue.push(id);
    else idsByReplayedObject.set(message, [id]);
  }
  const ids: string[] = [];
  for (const message of retainedTail) {
    if (message.role !== "user") continue;
    const id = idsByReplayedObject.get(message)?.shift();
    if (id) ids.push(id);
  }
  return ids;
}
