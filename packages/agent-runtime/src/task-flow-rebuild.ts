/**
 * The manual task-flow rebuild queue.
 *
 * A rebuild request is accepted immediately and runs either right away (idle
 * session) or at the next safe turn boundary (streaming, compacting, or an
 * active run). The replay itself is a pure projection owned by
 * `task-flow-projection.ts`; this module owns only the lifecycle: when it
 * runs, when it is coalesced, when it is cancelled, and which terminal event a
 * surface sees. Keeping that lifecycle here is what leaves `runtime.ts` a
 * registration layer instead of a second workflow engine.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentEvent, ContextCompactionRecord } from "@pi-desktop/shared";
import type { CompactionPreparation } from "./pi-runtime-types.js";
import type { ReasoningReplayIdentity } from "./reasoning-replay.js";
import {
  normalizeTaskFlowReasoningReplay,
  projectTaskFlow,
  TASK_FLOW_SUMMARY_MARKER,
  TASK_FLOW_RETAINED_TAIL_SHAPE,
} from "./task-flow-projection.js";

/** What installing the checkpoint did. Mirrors the runtime persist result. */
export type TaskFlowPersistResult = "persisted" | "oversized" | "failed";

/**
 * Everything the queue needs from the runtime that owns it. Deliberately
 * explicit: no runtime import, so this module cannot form a cycle with it.
 */
export type TaskFlowRebuildHost = {
  /** True once the runtime is disposed; a request is refused, not queued. */
  isDisposed: () => boolean;
  /** True while a turn is streaming, compacting, or otherwise running. */
  isBusy: () => boolean;
  /** Emit one runtime event to the session's stream. */
  emit: (event: AgentEvent) => void;
  /** Emit the failure `compaction_end` for this rebuild. */
  emitFailure: (message: string, tokensBefore?: number) => void;
  /** Raw transcript messages; never a compacted projection. */
  rawMessages: () => AgentMessage[];
  /** Durable last-entry id the checkpoint is filed against. */
  throughEntryId: () => string | undefined;
  /** Estimated context size before this rebuild installed anything. */
  beforeTokens: () => number;
  isCompactionEnabled: () => boolean;
  reasoningIdentity: () => ReasoningReplayIdentity;
  createCheckpoint: (input: {
    preparation: CompactionPreparation & { firstKeptEntryId?: string };
    throughMessageId: string;
    summary: string;
    details: unknown;
  }) => ContextCompactionRecord;
  persistCheckpoint: (
    checkpoint: ContextCompactionRecord,
  ) => Promise<TaskFlowPersistResult>;
};

/**
 * One queued rebuild per session.
 *
 * The request reply means "accepted", never "applied": the start event is
 * emitted only when the projection actually runs, and exactly one end event
 * follows every accepted request — applied, failed, or cancelled. A surface can
 * therefore hold a queued state until its terminal event arrives.
 */
export class TaskFlowRebuildQueue {
  private pending = false;
  private inFlight = false;

  constructor(private readonly host: TaskFlowRebuildHost) {}

  /** True while a request waits for its boundary. */
  get queued(): boolean {
    return this.pending;
  }

  /**
   * Accept a rebuild. A duplicate request while one is queued or applying is
   * coalesced into that request rather than starting a second rebuild.
   */
  async request(): Promise<boolean> {
    if (this.host.isDisposed()) return false;
    if (this.pending || this.inFlight) return true;
    this.pending = true;
    if (this.host.isBusy()) return true;
    return this.applyIfPending();
  }

  /** Install the queued rebuild; false when it produced nothing. */
  async applyIfPending(): Promise<boolean> {
    if (!this.pending) return false;
    this.pending = false;
    this.inFlight = true;
    try {
      return await this.run();
    } finally {
      this.inFlight = false;
    }
  }

  /**
   * Drop a queued request that will never run, emitting its terminal event so
   * a surface does not wait forever. A request already applying is left to
   * finish and report for itself.
   */
  cancel(): void {
    const wasQueued = this.pending;
    this.pending = false;
    if (!wasQueued || this.inFlight) return;
    this.host.emit({
      type: "compaction_end",
      reason: "manual",
      ok: false,
      strategy: "task_flow",
      willRetry: false,
      error: { code: "TURN_ABORTED", message: "Context rebuild was cancelled" },
    });
  }

  private async run(): Promise<boolean> {
    this.host.emit({
      type: "compaction_start",
      reason: "manual",
      strategy: "task_flow",
    });
    const throughId = this.host.throughEntryId();
    const { messages, stats } = projectTaskFlow(this.host.rawMessages());
    if (messages.length === 0 || !throughId) {
      this.host.emitFailure(
        messages.length === 0
          ? "The transcript has no task flow to rebuild from"
          : "Context rebuild has no durable transcript boundary",
      );
      return false;
    }
    const replay = normalizeTaskFlowReasoningReplay(
      messages,
      this.host.reasoningIdentity(),
    );
    const checkpoint = this.host.createCheckpoint({
      preparation: {
        messagesToSummarize: [],
        turnPrefixMessages: [],
        retainedTail: replay,
        isSplitTurn: false,
        tokensBefore: this.host.beforeTokens(),
        fileOps: { read: new Set(), written: new Set(), edited: new Set() },
        settings: {
          enabled: this.host.isCompactionEnabled(),
          reserveTokens: 0,
          keepRecentTokens: 0,
        },
        firstKeptEntryId: throughId,
      },
      throughMessageId: throughId,
      summary: TASK_FLOW_SUMMARY_MARKER,
      details: {
        strategy: "task_flow",
        taskFlow: stats,
        retainedTailShape: TASK_FLOW_RETAINED_TAIL_SHAPE,
        retainedTailMode: "completed_turn",
      },
    });
    const persisted = await this.host.persistCheckpoint(checkpoint);
    if (persisted === "persisted") return true;
    if (persisted === "oversized") {
      // `persistCheckpoint` reports a failed write itself; an oversized
      // checkpoint has to be reported here or the request would look accepted.
      this.host.emitFailure(
        "Context rebuild could not reduce the transcript below the safe model budget",
        checkpoint.tokensBefore,
      );
    }
    return false;
  }
}
