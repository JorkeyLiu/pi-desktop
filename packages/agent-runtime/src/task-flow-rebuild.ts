/**
 * The manual context checkpoint lifecycle: deterministic rebuild, and the undo
 * that reverses it.
 *
 * A rebuild is accepted immediately and runs either right away (idle session)
 * or at the next safe turn boundary (streaming, compacting, or an active run).
 * The replay itself is a pure projection owned by `task-flow-projection.ts`
 * (task flow) and `message-flow-projection.ts` (message flow); the inverse
 * snapshot is the latest real compaction's own view plus the raw messages after
 * it. What one transaction installs is prepared purely by
 * `context-checkpoint-preparation.ts`; this module owns only the lifecycle:
 * when either operation runs, when a duplicate is coalesced, when a request is
 * cancelled, and which terminal event a surface sees.
 *
 * Rebuild and undo share one queue on purpose. They mutate the same single
 * context line, so a rebuild and an undo must never interleave: a duplicate of
 * the queued operation coalesces into it, a different operation is refused
 * while one is queued or applying. Both projections are the same checkpoint
 * family, so one queue, one checkpoint line, and one undo serve them too — the
 * mode is a recorded property of that line, never a second line.
 *
 * Every main-context mutation commits through the one transaction below: it
 * resolves one immutable view (a durable capture, or — for the idle entry
 * only — a synchronous live snapshot), prepares one checkpoint against that
 * view, and commits it through the single commit step. A rebuild, an undo, and
 * a main handoff install differ only in their typed plan and in how a failure
 * is reported.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AgentEvent,
  CompactionSource,
  ContextCompactionRecord,
  ContextCompactionStrategy,
  ContextRebuildMode,
} from "@pi-desktop/shared";
import {
  contextLifecycle,
  MANUAL_CONTEXT_REBUILD_MODE,
  rebuildWindowMode,
} from "@pi-desktop/shared";
import type { CompactionCapture, CompactionCaptureResult } from "./compaction-source.js";
import {
  baselineFromChain,
  prepareMainHandoff,
  prepareRebuild,
  prepareUndo,
  type CheckpointPreparationFailureReason,
  type CheckpointTransactionView,
  type MainHandoffInstallPlan,
  type PreparedCheckpoint,
} from "./context-checkpoint-preparation.js";
import type { CompactionPreparation } from "./pi-runtime-types.js";
import {
  freezeBusyRebuildBoundary,
  type FrozenRebuildBoundary,
} from "./frozen-rebuild-boundary.js";

export {
  CONTEXT_RESTORE_SUMMARY_MARKER,
  HYBRID_BOUNDARY_NOTICE,
  MESSAGE_FLOW_BOUNDARY_NOTICE,
  MESSAGE_FLOW_MIXED_BOUNDARY_NOTICE,
  TASK_FLOW_BOUNDARY_NOTICE,
  type MainHandoffInstallPlan,
} from "./context-checkpoint-preparation.js";
export type {
  FrozenRebuildBoundary,
  FrozenWindow,
  ResolvedFrozenBoundary,
} from "./frozen-rebuild-boundary.js";

/** What installing the checkpoint did. Mirrors the runtime persist result. */
export type ContextCheckpointPersistResult = "persisted" | "oversized" | "failed";

/**
 * Which operation owns the shared queue. `rebuild` projects the conversation;
 * `undo` reinstalls the compaction baseline plus the raw messages after it.
 */
export type ContextCheckpointOperation = "rebuild" | "undo";

/**
 * Where one transaction reads its source window. The drain entry refuses when
 * the durable capture cannot be taken (a queued operation must never guess a
 * boundary); the idle immediate entry may fall back to the live transcript,
 * which is the pre-existing idle behavior callers already rely on.
 */
export type ContextCheckpointSourceMode = "durable-required" | "live-fallback";

/** Why a transaction produced nothing. */
export type ContextCheckpointFailureReason =
  | CheckpointPreparationFailureReason
  | "capture-failed"
  | "cancelled"
  | "oversized"
  | "persist-failed"
  /** Preparation itself threw instead of returning a typed refusal. */
  | "unexpected-failure";

/** The actual outcome of one committed transaction, in durable-row terms. */
export type ContextCheckpointTransactionOutcome =
  | {
      kind: "installed";
      operation: ContextCheckpointOperation | "main-handoff";
      checkpoint: ContextCompactionRecord;
      /**
       * Durable row ids whose user messages the installed retained tail
       * renders, in tail order. The runtime uses exactly this to know which
       * queued steering copies its snapshot already carries — never the
       * whole captured window.
       */
      renderedUserRowIds: readonly string[];
      /** Every durable row id in the source window this transaction read. */
      sourceRowIds: readonly string[];
    }
  | { kind: "failed"; reason: ContextCheckpointFailureReason; message: string }
  | { kind: "no-op" };

/** One typed transaction plan: the projection, the restore, or the handoff. */
type ContextTransactionPlan =
  | {
      operation: "rebuild";
      mode: ContextRebuildMode;
      anchorMessageId?: string;
      /** Click-time freeze of a busy unanchored request; absent otherwise. */
      frozenBoundary?: FrozenRebuildBoundary;
    }
  | { operation: "undo" }
  | {
      operation: "main-handoff";
      plan: MainHandoffInstallPlan;
      /**
       * The caller-frozen capture the summary was phrased against. When
       * present the transaction never re-reads the durable line: the
       * checkpoint files at this capture's boundary even if the host moved
       * on while the summary was in flight.
       */
      capture?: CompactionCapture;
    };

/**
 * Everything the lifecycle needs from the runtime that owns it. Deliberately
 * explicit: no runtime import, so this module cannot form a cycle with it.
 */
export type ContextCheckpointHost = {
  /** True once the runtime is disposed; a request is refused, not queued. */
  isDisposed: () => boolean;
  /** True while a turn is streaming, compacting, or otherwise running. */
  isBusy: () => boolean;
  /** Emit one runtime event to the session's stream. */
  emit: (event: AgentEvent) => void;
  /** Emit the failure `compaction_end` for one operation. */
  emitFailure: (
    strategy: ContextCompactionStrategy,
    message: string,
    tokensBefore?: number,
  ) => void;
  /** Every durable checkpoint, oldest first. */
  checkpoints: () => ContextCompactionRecord[];
  /**
   * Raw transcript messages after `entryId`, or the whole raw transcript when
   * it is `undefined`. `found: false` means the anchor is gone from the
   * transcript, so a projection must not guess where the baseline ended.
   *
   * `mode` names the projection that will read the acquisition. Provider
   * replay cannot carry a failed assistant frame, so the raw entries alone
   * leave that visible text out; a message-flow rebuild keeps what the session
   * said and must still see it. Absent, the acquisition is exactly the
   * provider-replay view task flow and undo have always read.
   */
  rawMessagesAfter: (entryId: string | undefined, mode?: ContextRebuildMode) => {
    found: boolean;
    messages: AgentMessage[];
    /**
     * Durable row id per message, aligned with `messages`. An anchored
     * rebuild resolves its anchor against this namespace (the same ids
     * `throughMessageId` is filed in), so the boundary it installs names a
     * row the host holds.
     */
    ids?: readonly string[];
    /**
     * `@path` reference text per image block, aligned with `messages`:
     * `imageReferences[i]` describes `messages[i]` and is `undefined` when that
     * message carried no reference. The rebuild restores it where the
     * projection removes the image block, so a recorded link survives without
     * its bytes; no path is ever derived from image data.
     */
    imageReferences?: ReadonlyArray<readonly string[] | undefined>;
  };
  /** Provider view of one checkpoint's own context: summary, tail, journal. */
  checkpointContextMessages: (record: ContextCompactionRecord) => AgentMessage[];
  /** Durable last-entry id the checkpoint is filed against. */
  throughEntryId: () => string | undefined;
  /**
   * Estimated tokens a context made of exactly this tail would occupy, measured
   * in the same system/tool frame an installed checkpoint is measured in.
   *
   * A rebuild prices the boundary it replaces with this: the latest real
   * compaction plus the replayable raw messages after it, before any projection.
   * Measuring the projected view already in force would report only the delta
   * of the last rebuild instead of the savings at this boundary.
   */
  tailTokens: (tail: AgentMessage[]) => number;
  /** Estimated context size before this operation installed anything. */
  beforeTokens: () => number;
  /** Budget the candidate checkpoint would install. */
  candidateBudget: (checkpoint: ContextCompactionRecord) => {
    tokens: number;
    hardLimit: number;
  };
  /** Provider-safe duplicate-tool-call removal for replayed raw messages. */
  normalizeToolCalls: (messages: AgentMessage[]) => AgentMessage[];
  /**
   * Capture the durable line one transaction is phrased against. The
   * lifecycle calls this exactly once per transaction and phrases the window,
   * boundary, chain, and append against the returned capture when it succeeds
   * — so they agree by construction instead of by a runtime-held view flag.
   * A live-fallback transaction whose capture fails reads its one synchronous
   * live snapshot instead; a durable-required transaction refuses.
   */
  capture: () => Promise<CompactionCaptureResult>;
  createCheckpoint: (input: {
    preparation: CompactionPreparation & { firstKeptEntryId?: string };
    throughMessageId: string;
    /**
     * The logical projection cut of a frozen busy rebuild, distinct from
     * `throughMessageId` (the drain filing boundary). The host derives
     * its coordinates; absent means the filing boundary is the anchor.
     */
    logicalThroughMessageId?: string;
    summary: string;
    details: unknown;
    /**
     * The source proof preparation decided this record may carry: the
     * capture's source only when the record files at the capture's own
     * boundary, absent (a legacy anchor-only record) otherwise.
     */
    source?: CompactionSource;
    /**
     * The checkpoint in force at the captured boundary, which the record's
     * generation continues from even when no source is stamped.
     */
    base?: ContextCompactionRecord;
  }) => ContextCompactionRecord;
  persistCheckpoint: (
    checkpoint: ContextCompactionRecord,
    strategy: ContextCompactionStrategy,
    capture?: CompactionCapture,
  ) => Promise<ContextCheckpointPersistResult>;
};

/**
 * One accepted request: the operation that owns the queue plus, for a rebuild,
 * the projection it asked for. The mode and the anchor travel with the request
 * so a rebuild that is still queued — or one requested again while it waits —
 * installs exactly the projection the last accepted request named.
 */
type QueuedContextOperation = {
  operation: ContextCheckpointOperation;
  /** Projection the rebuild installs; absent on an undo. */
  mode?: ContextRebuildMode;
  /**
   * Durable id of the last message the rebuild projects (inclusive); absent
   * on an undo and on an unanchored rebuild, which projects everything.
   */
  anchorMessageId?: string;
  /**
   * Click-time frozen boundary of a busy unanchored rebuild: the maximum
   * safe completed prefix when the request was accepted, resolved against
   * the drain capture at apply time. Absent on an undo, on an explicit
   * anchor, and on an idle request that runs at once.
   */
  frozenBoundary?: FrozenRebuildBoundary;
};

/**
 * One queued operation per session.
 *
 * The request reply means "accepted", never "applied": the start event is
 * emitted only when the operation actually runs, and exactly one end event
 * follows every accepted request — applied, failed, or cancelled.
 */
export class ContextCheckpointLifecycle {
  private pending?: QueuedContextOperation;
  private inFlight?: QueuedContextOperation;
  /**
   * Bumped by every {@link cancel}. A transaction snapshots it on entry and
   * refuses to commit once it has moved (or the runtime is disposed): an
   * abort or dispose that lands while the capture is in flight cancels the
   * transaction before anything is written, while a checkpoint already
   * appended by the host is never rolled back or reported as failed.
   */
  private cancelGeneration = 0;

  constructor(private readonly host: ContextCheckpointHost) {}

  /** True while an operation waits for its boundary. */
  get queued(): boolean {
    return this.pending !== undefined;
  }

  /** The operation waiting for its boundary, when one is queued. */
  get queuedOperation(): ContextCheckpointOperation | undefined {
    return this.pending?.operation;
  }

  /**
   * The projection a queued rebuild will install, or `undefined` when nothing
   * is queued or the queued operation is an undo.
   */
  get queuedRebuildMode(): ContextRebuildMode | undefined {
    return this.pending?.operation === "rebuild"
      ? this.pending.mode
      : undefined;
  }

  /** The anchor a queued rebuild will project through, when it named one. */
  get queuedRebuildAnchor(): string | undefined {
    return this.pending?.operation === "rebuild"
      ? this.pending.anchorMessageId
      : undefined;
  }

  /**
   * The click-time frozen boundary a queued busy rebuild carries, when it
   * froze one. An anchored or idle-queued rebuild carries none.
   */
  get queuedFrozenBoundary(): FrozenRebuildBoundary | undefined {
    return this.pending?.operation === "rebuild"
      ? this.pending.frozenBoundary
      : undefined;
  }

  /**
   * Freeze one busy request against the live transcript window, read
   * synchronously at request time — before any capture await and never
   * from live agent state, which also carries the still-streaming
   * assistant the freeze must exclude. The baseline freezes with the cut,
   * so an intervening checkpoint invalidates rather than widens it.
   */
  private freezeNow(mode: ContextRebuildMode): FrozenRebuildBoundary {
    const baseline = baselineFromChain(this.host.checkpoints());
    const window = this.host.rawMessagesAfter(
      baseline?.throughMessageId,
      rebuildWindowMode(mode),
    );
    return freezeBusyRebuildBoundary({ mode, baseline, window });
  }

  /**
   * Accept one operation, optionally asking a rebuild for a projection. A
   * duplicate of the queued or applying operation is coalesced into it; a
   * different operation is refused so rebuild and undo can never interleave on
   * the same context line.
   *
   * Coalescing keeps the newest requested mode and anchor together: the
   * queued rebuild has not run yet, so the projection it installs is the one
   * the last accepted request named. A newest request without an anchor
   * clears a queued one, so the pair wanted by the last caller always wins.
   *
   * An idle request runs its transaction immediately on the live-fallback
   * source: an idle session may phrase against its live transcript when the
   * durable read is unavailable, exactly as it always has. A queued request
   * runs later through the drain, which requires the durable capture. A
   * duplicate of an applying operation coalesces into it — only one
   * transaction ever runs at a time on this line.
   */
  async request(
    operation: ContextCheckpointOperation,
    mode?: ContextRebuildMode,
    anchorMessageId?: string,
  ): Promise<boolean> {
    if (this.host.isDisposed()) return false;
    if (this.inFlight) return this.inFlight.operation === operation;
    const busy = this.host.isBusy();
    // One deterministic manual rebuild: a caller-supplied mode (including
    // the legacy values, or none) is accepted for source compatibility and
    // ignored on this new request. Historical checkpoints keep the mode they
    // recorded; only new manual requests install `hybrid`.
    void mode;
    const requestedMode =
      operation === "rebuild" ? MANUAL_CONTEXT_REBUILD_MODE : undefined;
    // A busy unanchored rebuild freezes the maximum safe completed prefix
    // now, synchronously, before anything is awaited: the queued drain
    // later installs exactly that prefix and replays the rest raw. An
    // explicit anchor and an idle immediate run keep their existing
    // behavior and carry no freeze.
    const frozenBoundary =
      operation === "rebuild" && !anchorMessageId && busy && requestedMode
        ? this.freezeNow(requestedMode)
        : undefined;
    const requested: QueuedContextOperation =
      operation === "rebuild"
        ? {
            operation,
            mode: requestedMode ?? MANUAL_CONTEXT_REBUILD_MODE,
            ...(anchorMessageId ? { anchorMessageId } : {}),
            ...(frozenBoundary ? { frozenBoundary } : {}),
          }
        : { operation };
    if (this.pending) {
      if (this.pending.operation !== operation) return false;
      if (requested.mode) this.pending.mode = requested.mode;
      this.pending.anchorMessageId = requested.anchorMessageId;
      // The freeze travels with the unanchored request it froze for: an
      // anchor clears it, a fresh freeze replaces it, and a coalesced
      // request that could not freeze (not busy at that instant) refreezes
      // against the newest click rather than keeping a stale one phrased
      // for a superseded mode.
      if (anchorMessageId) {
        this.pending.frozenBoundary = undefined;
      } else if (operation === "rebuild") {
        this.pending.frozenBoundary =
          frozenBoundary ??
          this.freezeNow(requestedMode ?? MANUAL_CONTEXT_REBUILD_MODE);
      }
      return true;
    }
    this.pending = requested;
    if (busy) return true;
    const outcome = await this.applyPendingInternal("live-fallback");
    return outcome.kind === "installed";
  }

  /**
   * Run the queued operation through the drain: the durable capture is
   * required, so a queued operation never guesses a boundary. Returns the
   * typed outcome; the boolean form below is for callers that only need to
   * know whether something installed.
   */
  async drainIfPending(): Promise<ContextCheckpointTransactionOutcome> {
    return this.applyPendingInternal("durable-required");
  }

  /** Run the queued operation; true only when a checkpoint installed. */
  async applyIfPending(): Promise<boolean> {
    return (await this.drainIfPending()).kind === "installed";
  }

  /**
   * Install the parked main-session handoff submission through the same
   * transaction the manual queue uses: durable capture, baseline window,
   * message-flow projection, boundary notice, the authored injection, then
   * one durable-before-install checkpoint write. No manual queue event is
   * emitted for an automatic install — the persist still reports its own
   * `compaction_end` — and a failure is a typed soft outcome the caller
   * keeps parked, never a manual failure event.
   *
   * Arbitration is the caller's one boundary owner: it must call this only
   * after the manual queue has drained (or holds nothing). The lifecycle
   * itself never decides that order.
   */
  async installMainHandoff(
    plan: MainHandoffInstallPlan,
    capture?: CompactionCapture,
  ): Promise<ContextCheckpointTransactionOutcome> {
    return this.runTransaction(
      { operation: "main-handoff", plan, capture },
      "durable-required",
    );
  }

  /**
   * Drop a queued operation that will never run, emitting its terminal event so
   * a surface does not wait forever. An operation already applying is left to
   * finish its report for itself — but the generation bump below means it
   * refuses to commit anything it has not already appended.
   */
  cancel(): void {
    this.cancelGeneration += 1;
    const request = this.pending;
    this.pending = undefined;
    if (!request || this.inFlight) return;
    this.emitCancelled(request.operation);
  }

  private emitCancelled(operation: ContextCheckpointOperation): void {
    // The operation never ran (or was refused before its commit): its terminal
    // event carries the turn-abort error code and the operation's own
    // strategy, so a surface can tell cancel from failure and from a normal
    // compaction.
    this.host.emit({
      type: "compaction_end",
      reason: "manual",
      ok: false,
      strategy: strategyOf(operation),
      willRetry: false,
      error: {
        code: "TURN_ABORTED",
        message:
          operation === "undo"
            ? "Context undo was cancelled"
            : "Context rebuild was cancelled",
      },
    });
  }

  private async applyPendingInternal(
    sourceMode: ContextCheckpointSourceMode,
  ): Promise<ContextCheckpointTransactionOutcome> {
    const request = this.pending;
    if (!request) return { kind: "no-op" };
    this.pending = undefined;
    this.inFlight = request;
    try {
      return await this.runTransaction(
        request.operation === "undo"
          ? { operation: "undo" }
          : {
              operation: "rebuild",
              mode: request.mode ?? MANUAL_CONTEXT_REBUILD_MODE,
              anchorMessageId: request.anchorMessageId,
              frozenBoundary: request.frozenBoundary,
            },
        sourceMode,
      );
    } finally {
      this.inFlight = undefined;
    }
  }

  private start(operation: ContextCheckpointOperation): void {
    this.host.emit({
      type: "compaction_start",
      reason: "manual",
      strategy: strategyOf(operation),
    });
  }

  /**
   * The host pricing/rendering readers preparation phrases against. The host
   * functions themselves are stable registrations; only their readings are
   * snapshotted into the view.
   */
  private preparationReaders(): CheckpointTransactionView["readers"] {
    return {
      checkpointContextMessages: (record) => this.host.checkpointContextMessages(record),
      tailTokens: (tail) => this.host.tailTokens(tail),
      beforeTokens: () => this.host.beforeTokens(),
      normalizeToolCalls: (messages) => this.host.normalizeToolCalls(messages),
    };
  }

  /**
   * Resolve the one immutable view a transaction is phrased against.
   *
   * The live reads are taken synchronously first — one chain copy, the window
   * after its baseline for this plan's mode, the live boundary, and (for an
   * undo) the before-pricing — so nothing in the live view can drift across
   * the capture await. The capture is then taken exactly once. A captured
   * view phrases everything against the capture: its chain (falling back to
   * the live snapshot only when a legacy capture carries none), its window
   * reader, and its boundary. The idle undo is the one exception: it keeps
   * its live snapshot even when a capture succeeds, exactly as the idle entry
   * has always read the live transcript for an inverse restore. An unanchored
   * idle rebuild likewise keeps its live snapshot, but carries the capture's
   * source proof when the capture provably describes that same snapshot
   * (chain sequence, boundary, and window ids — see the live-fallback return).
   */
  private async resolveView(
    plan: ContextTransactionPlan,
    sourceMode: ContextCheckpointSourceMode,
  ): Promise<CheckpointTransactionView> {
    const liveChain = [...this.host.checkpoints()];
    const liveBaseline = baselineFromChain(liveChain);
    const liveMode =
      plan.operation === "rebuild"
        ? rebuildWindowMode(plan.mode)
        : plan.operation === "main-handoff"
          ? "message_flow"
          : undefined;
    const liveWindow = this.host.rawMessagesAfter(liveBaseline?.throughMessageId, liveMode);
    // The replayable row ids of the same synchronous live read, for the idle
    // view below: a hybrid cut must tell provider-refused rows (visible in
    // the message-flow acquisition, absent here) from replayable ones even
    // though their restored frames no longer carry a condemning stop reason.
    const liveTaskIds =
      plan.operation === "rebuild"
        ? new Set(
            this.host.rawMessagesAfter(liveBaseline?.throughMessageId, "task_flow")
              .ids ?? [],
          )
        : undefined;
    // The same synchronous read in message-flow ids, for the alignment
    // proof below: the capture is compared against this frozen list, never
    // against a live read taken after the capture await.
    const liveMessageFlowIds =
      plan.operation === "rebuild"
        ? this.host.rawMessagesAfter(liveBaseline?.throughMessageId, "message_flow").ids
        : undefined;
    const liveThrough = this.host.throughEntryId();
    const liveBeforeTokens =
      plan.operation === "undo" ? this.host.beforeTokens() : undefined;

    const readers = this.preparationReaders();
    // A main-handoff plan may carry the capture its summary was phrased
    // against, frozen before the summary send. That capture IS the
    // transaction's one read: re-reading the durable line here would file
    // the checkpoint at a boundary the summary never saw. Rows appended
    // since the capture stay outside the boundary and in the live lines
    // the runtime re-derives after install.
    if (plan.operation === "main-handoff" && plan.capture) {
      const capture = plan.capture;
      const chain = capture.snapshot?.compactions ?? liveChain;
      return {
        capture,
        chain,
        baseline: baselineFromChain(chain),
        lifecycle: contextLifecycle(chain),
        windowAfter: (entryId, mode) => capture.windowAfter(entryId, mode),
        throughMessageId: capture.throughMessageId,
        readers,
      };
    }
    const captured = await this.host.capture();
    // A durable-required transaction (every drain and handoff install)
    // phrases entirely against its capture. The idle live-fallback entry
    // keeps its pre-existing phrasing: the synchronous live snapshot, with —
    // for a rebuild only — the capture's durable user rows overlaid by id
    // (the compact `@path` form a busy queued rebuild reads, where the live
    // record holds the model copy). The overlay lives in this transaction's
    // view, never on the runtime, so concurrent idle requests cannot
    // overwrite each other's reads across the capture await.
    const useCapture = captured.ok && sourceMode === "durable-required";
    if (useCapture) {
      const capture = (captured as Extract<typeof captured, { ok: true }>).capture;
      const chain = capture.snapshot?.compactions ?? liveChain;
      const baseline = baselineFromChain(chain);
      // A frozen rebuild's raw suffix is folded into the checkpoint tail,
      // so preparation overlays it with live copies (inline images,
      // thinking) the capture reconstruction loses. Read the live window
      // again now — after the capture await, synchronously, before
      // preparation — so rows settled while the capture was in flight are
      // covered too; rows appended after this read are past the capture
      // boundary and replay as ordinary entries, untouched.
      const liveWindow =
        plan.operation === "rebuild"
          ? this.host.rawMessagesAfter(baseline?.throughMessageId, "message_flow")
          : undefined;
      return {
        capture,
        chain,
        baseline,
        lifecycle: contextLifecycle(chain),
        windowAfter: (entryId, mode) => capture.windowAfter(entryId, mode),
        throughMessageId: capture.throughMessageId,
        ...(liveWindow ? { liveWindow } : {}),
        readers,
      };
    }
    const liveIds = liveWindow.ids ?? [];
    const liveImageReferences = liveWindow.imageReferences ?? [];
    // The idle snapshot honors the requested window: a `task_flow` read of
    // it keeps only replayable rows, so preparation's refused-row evidence
    // agrees with the durable capture's view of the same rows.
    const asWindow = (
      window: typeof liveWindow,
      mode: ContextRebuildMode | undefined,
    ): typeof liveWindow => {
      if (mode !== "task_flow" || !liveTaskIds || !window.ids) return window;
      const messages: AgentMessage[] = [];
      const ids: string[] = [];
      const imageReferences: (readonly string[] | undefined)[] = [];
      window.messages.forEach((message, index) => {
        const id = window.ids?.[index];
        if (!id || !liveTaskIds.has(id)) return;
        messages.push(message);
        ids.push(id);
        imageReferences.push(window.imageReferences?.[index]);
      });
      return { ...window, messages, ids, imageReferences };
    };
    let windowAfter: CheckpointTransactionView["windowAfter"] = (_entryId, mode) =>
      asWindow(liveWindow, mode);
    if (captured.ok && plan.operation === "rebuild") {
      const overlayMode = rebuildWindowMode(plan.mode);
      const durableUsers = new Map<
        string,
        { message: AgentMessage; imageReferences?: readonly string[] }
      >();
      const durableWindow = captured.capture.windowAfter(undefined, overlayMode);
      durableWindow.messages.forEach((message, index) => {
        if (message.role !== "user") return;
        const id = durableWindow.ids[index];
        if (!id) return;
        durableUsers.set(id, {
          message,
          imageReferences: durableWindow.imageReferences[index],
        });
      });
      windowAfter = (_entryId, mode) => {
        const messages = liveWindow.messages.map((message, index) => {
          if (message.role !== "user") return message;
          return durableUsers.get(liveIds[index] ?? "")?.message ?? message;
        });
        const imageReferences = liveImageReferences.map((refs, index) => {
          if (liveWindow.messages[index]?.role !== "user") return refs;
          const hit = durableUsers.get(liveIds[index] ?? "");
          return hit ? hit.imageReferences : refs;
        });
        return asWindow({ ...liveWindow, messages, imageReferences }, mode);
      };
    }
    // An unanchored idle rebuild may still carry the proof this transaction
    // already took — but only when the capture provably describes the same
    // line the live snapshot phrases against. Through-id equality alone is
    // not that proof: the live prefix could differ under the same ids'
    // boundary, and stamping a mismatched source would file a checkpoint
    // the host must refuse (or worse, one phrased against rows the
    // projection never read). Every check below compares the capture with
    // the synchronous live read taken before the capture await; any
    // mismatch — or an anchored/frozen/undo plan, whose boundary is not
    // the capture's own tail — keeps the pre-existing source-less filing.
    // The capture's base is the checkpoint in force at its boundary (any
    // kind, e.g. a prior rebuild), never liveBaseline, which is only the
    // latest real compaction; chain-id sequence equality is what makes
    // that base the live chain's own record.
    const alignedCapture: CompactionCapture | undefined = (() => {
      if (!captured.ok || plan.operation !== "rebuild") return undefined;
      if (plan.anchorMessageId || plan.frozenBoundary) return undefined;
      const capture = captured.capture;
      const source = capture.source;
      if (!source || !liveThrough) return undefined;
      if (source.throughMessageId !== liveThrough || capture.throughMessageId !== liveThrough) {
        return undefined;
      }
      if ((capture.base?.id ?? null) !== (source.baseCheckpointId ?? null)) return undefined;
      const captureChain = capture.snapshot?.compactions;
      if (!captureChain || captureChain.length !== liveChain.length) return undefined;
      if (captureChain.some((record, index) => record.id !== liveChain[index]?.id)) {
        return undefined;
      }
      const captureIds = capture.windowAfter(liveBaseline?.throughMessageId, "message_flow").ids;
      if (!captureIds || !liveMessageFlowIds || captureIds.length !== liveMessageFlowIds.length) {
        return undefined;
      }
      if (captureIds.some((id, index) => id !== liveMessageFlowIds[index])) return undefined;
      return capture;
    })();
    return {
      ...(alignedCapture ? { capture: alignedCapture } : {}),
      chain: liveChain,
      baseline: liveBaseline,
      lifecycle: contextLifecycle(liveChain),
      windowAfter,
      throughMessageId: liveThrough,
      beforeTokens: liveBeforeTokens,
      readers,
    };
  }

  /**
   * The one transaction every main-context mutation commits through.
   *
   * A manual rebuild/undo (queued through {@link request} or drained by a
   * boundary) and a main handoff install all resolve one immutable view,
   * prepare one checkpoint against it (pure preparation owns the tail, the
   * boundary, the source proof, and the provenance), and persist it
   * durable-before-install through the single commit step. They differ only
   * in the typed plan and in how a failure is reported: manual operations
   * emit their failure event here; a handoff install reports a typed soft
   * failure to its caller and emits nothing.
   *
   * A cancel/dispose that lands while the capture is in flight refuses the
   * commit before anything is created or appended; a cancel that lands while
   * the host append itself is in flight cannot revoke the durable write, and
   * the outcome reports the installed checkpoint exactly as persisted.
   *
   * An unexpected exception in any stage settles the same terminal pair
   * exactly once instead of escaping: resolution (the live reads and the
   * capture) as `capture-failed`, preparation as `unexpected-failure`, and
   * the commit (create, budget preview, durable write) as `persist-failed`.
   * The failure message is always that stage's safe fallback wording — the
   * thrown text is never reported to a surface, so no freeform (possibly
   * sensitive) content from an unexpected fault reaches the renderer. A
   * cancel that landed while the stage ran outranks the throw, and nothing
   * past the durable commit can turn an installed checkpoint into a
   * reported failure (the runtime owns that boundary: its post-append
   * faults are reported through its sanitized diagnostic channel, not as
   * a lifecycle failure). A main-handoff install keeps its soft contract:
   * the typed outcome is returned and no manual event is emitted.
   */
  private async runTransaction(
    plan: ContextTransactionPlan,
    sourceMode: ContextCheckpointSourceMode,
  ): Promise<ContextCheckpointTransactionOutcome> {
    const manual = plan.operation !== "main-handoff";
    const strategy: ContextCompactionStrategy =
      plan.operation === "undo" ? "context_restore" : "task_flow";
    if (manual) this.start(plan.operation as ContextCheckpointOperation);
    const generation = this.cancelGeneration;

    const cancelled = (): ContextCheckpointTransactionOutcome => {
      if (manual) {
        this.emitCancelled(plan.operation as ContextCheckpointOperation);
      }
      return {
        kind: "failed",
        reason: "cancelled",
        message:
          plan.operation === "undo"
            ? "Context undo was cancelled"
            : plan.operation === "rebuild"
              ? "Context rebuild was cancelled"
              : "Main handoff install was cancelled",
      };
    };
    const fail = (
      reason: ContextCheckpointFailureReason,
      message: string,
      tokensBefore?: number,
    ): ContextCheckpointTransactionOutcome => {
      if (manual) this.host.emitFailure(strategy, message, tokensBefore);
      return { kind: "failed", reason, message };
    };

    // The one terminal settlement an unexpected throw receives, per stage.
    // A cancel/dispose that landed while the stage ran outranks the throw:
    // the operation was aborted, not failed. A throw after the durable
    // commit is never caught here — the installed outcome already reported
    // itself — so no failure can follow a successful install.
    const isCancelled = (): boolean =>
      generation !== this.cancelGeneration || this.host.isDisposed();
    const captureFailMessage =
      plan.operation === "undo"
        ? "Context undo has no durable transcript boundary for the latest compaction"
        : plan.operation === "rebuild"
          ? "Context rebuild has no durable transcript boundary for the latest compaction"
          : "Context operation has no durable transcript boundary for the latest compaction";
    // The thrown value is deliberately not read: its text can carry
    // freeform (possibly sensitive) content, and the failure a surface sees
    // is the stage's safe fallback wording only.
    const settleThrown = (
      reason: ContextCheckpointFailureReason,
      fallbackMessage: string,
    ): ContextCheckpointTransactionOutcome => {
      if (isCancelled()) return cancelled();
      return fail(reason, fallbackMessage);
    };

    let view: CheckpointTransactionView;
    try {
      view = await this.resolveView(plan, sourceMode);
    } catch {
      return settleThrown("capture-failed", captureFailMessage);
    }
    if (isCancelled()) {
      return cancelled();
    }
    if (sourceMode === "durable-required" && !view.capture) {
      return fail("capture-failed", captureFailMessage);
    }

    let preparation: ReturnType<typeof prepareUndo>;
    try {
      preparation =
        plan.operation === "undo"
          ? prepareUndo(view)
          : plan.operation === "rebuild"
            ? prepareRebuild(view, plan.mode, plan.anchorMessageId, plan.frozenBoundary)
            : prepareMainHandoff(view, plan.plan);
    } catch {
      return settleThrown("unexpected-failure", "Context operation failed");
    }
    if (!preparation.ok) {
      return fail(preparation.reason, preparation.message);
    }
    if (isCancelled()) {
      return cancelled();
    }
    const prepared = preparation.prepared;
    let committed: Awaited<ReturnType<typeof this.commitCheckpoint>>;
    try {
      committed = await this.commitCheckpoint(prepared);
    } catch {
      return settleThrown("persist-failed", "Context operation could not be persisted");
    }
    if (committed.kind === "installed") {
      return {
        kind: "installed",
        operation: prepared.operation,
        checkpoint: committed.checkpoint,
        renderedUserRowIds: prepared.renderedUserRowIds,
        sourceRowIds: prepared.sourceRowIds,
      };
    }
    if (committed.kind === "preview-oversized") {
      return fail(
        "oversized",
        "Context undo was refused: the restored context would exceed the safe model budget; run a context rebuild first",
        committed.tokensBefore,
      );
    }
    if (committed.persisted === "oversized" && prepared.operation === "rebuild") {
      // `persistCheckpoint` reports a failed write itself; an oversized
      // checkpoint has to be reported here or the request would look accepted.
      return fail(
        "oversized",
        "Context rebuild could not reduce the transcript below the safe model budget",
        committed.tokensBefore,
      );
    }
    return {
      kind: "failed",
      reason: committed.persisted === "oversized" ? "oversized" : "persist-failed",
      message:
        prepared.operation === "undo"
          ? "Context undo could not be persisted"
          : prepared.operation === "rebuild"
            ? "Context rebuild could not be persisted"
            : "Main handoff install could not be persisted",
    };
  }

  /**
   * The single commit step: create the prepared checkpoint, preview an undo's
   * restored budget before anything is appended, and persist
   * durable-before-install. Reporting differences between operations stay in
   * {@link runTransaction}; this step only creates and persists.
   */
  private async commitCheckpoint(
    prepared: PreparedCheckpoint,
  ): Promise<
    | { kind: "installed"; checkpoint: ContextCompactionRecord }
    | { kind: "preview-oversized"; tokensBefore: number }
    | { kind: "not-persisted"; persisted: "oversized" | "failed"; tokensBefore: number }
  > {
    const checkpoint = this.host.createCheckpoint({
      preparation: prepared.preparation,
      throughMessageId: prepared.throughMessageId,
      ...(prepared.logicalThroughMessageId
        ? { logicalThroughMessageId: prepared.logicalThroughMessageId }
        : {}),
      summary: prepared.summary,
      details: prepared.details,
      source: prepared.source,
      base: prepared.base,
    });
    if (prepared.previewBudget) {
      // Preview what the restored view would cost before anything is appended
      // or installed: only the true hard limit refuses an undo now that
      // automatic summary compaction is retired, so a restore above the former
      // trigger but below the limit still installs. An over-limit restore is
      // refused and the current view stays exactly as it is.
      const budget = this.host.candidateBudget(checkpoint);
      if (budget.tokens >= budget.hardLimit) {
        return { kind: "preview-oversized", tokensBefore: checkpoint.tokensBefore };
      }
    }
    const persisted = await this.host.persistCheckpoint(
      checkpoint,
      prepared.strategy,
      prepared.capture,
    );
    if (persisted !== "persisted") {
      return {
        kind: "not-persisted",
        persisted,
        tokensBefore: checkpoint.tokensBefore,
      };
    }
    return { kind: "installed", checkpoint };
  }
}

function strategyOf(
  operation: ContextCheckpointOperation,
): ContextCompactionStrategy {
  return operation === "undo" ? "context_restore" : "task_flow";
}
