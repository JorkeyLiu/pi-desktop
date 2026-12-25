/**
 * Per-run execution identity for one delegate's tool calls.
 *
 * A provider may re-issue the same raw tool-call id in another run, or in a
 * later turn of this run, for a different call (Responses composite ids are
 * the observed case). The raw id therefore cannot key anything execution
 * side: rows, owner/permission/worktree/context maps, receipts,
 * `afterToolCall`, and nested `Task` parentage all spoke raw ids and could
 * alias two different calls.
 *
 * This registry is the run's single authority: the first time a call is
 * named — a preparation frame, execution start, or the scoped tool call
 * itself — it mints one fresh opaque execution id and binds the pair. Every
 * later frame of that call resolves back through the binding. The binding
 * stays active until the run's next assistant turn begins
 * (`resetActiveTurn`, driven from the run's `message_start` handling):
 * pi emits every `tool_execution_end` of a parallel batch first and only
 * then pushes each result message in order, so the active binding must
 * survive `tool_end` for the accepted-message translation that follows it.
 * The execution-to-provider reverse lookup is retained for the run's whole
 * life (a settled call's receipt and row stay resolvable); only the
 * provider-to-execution direction resets, so the next turn's reuse of the
 * raw id mints a new execution id instead of reviving the old call.
 *
 * Two calls sharing one raw id inside a single turn remain unsupported —
 * that is the provider protocol's own limit, unchanged by this registry.
 * Nothing here rewrites a provider message, tool result, or plugin return:
 * the raw ids, signatures, and objects in the live conversation pass
 * through untouched, and the raw id reaches persisted rows only as the
 * trusted top-level `providerToolCallId`.
 */
import { randomUUID } from "node:crypto";

/** One delegate run's tool-call identity authority. */
export type SubagentToolIdentity = {
  /**
   * The execution id for one provider call, minted on first naming and
   * stable for the rest of the turn. Repeated calls with one raw id in
   * later turns mint fresh execution ids.
   */
  executionIdFor(providerToolCallId: string): string;
  /**
   * The execution id for a streamed call identified by its content-block
   * index. A provider may backfill or correct the raw id between the first
   * preparation pulse and the ready frame; the position keeps its execution
   * id and the recorded provider id follows the correction.
   */
  executionIdForContentIndex(
    contentIndex: number,
    providerToolCallId: string,
  ): string;
  /** The active execution id currently bound to a raw provider id, if any. */
  activeExecutionIdFor(providerToolCallId: string): string | undefined;
  /**
   * The raw provider id an execution id was minted for. Retained after the
   * call settles and after its turn resets, for the run's whole life.
   */
  providerIdFor(executionId: string): string | undefined;
  /**
   * Forget every provider-to-execution binding of the finished turn. The
   * next turn's calls mint fresh execution ids even for reused raw ids;
   * reverse lookups stay available.
   */
  resetActiveTurn(): void;
};

type ContentBinding = { executionId: string; providerToolCallId: string };

export function createSubagentToolIdentity(): SubagentToolIdentity {
  /** Execution id -> raw provider id, retained for the run's life. */
  const providerByExecution = new Map<string, string>();
  /** Raw provider id -> execution id, active for the current turn only. */
  const executionByProvider = new Map<string, string>();
  /** Content-block index -> its binding, active for the current turn only. */
  const byContentIndex = new Map<number, ContentBinding>();

  const mint = (providerToolCallId: string): string => {
    const executionId = randomUUID();
    providerByExecution.set(executionId, providerToolCallId);
    executionByProvider.set(providerToolCallId, executionId);
    return executionId;
  };

  return {
    executionIdFor(providerToolCallId) {
      if (!providerToolCallId) return providerToolCallId;
      return executionByProvider.get(providerToolCallId) ?? mint(providerToolCallId);
    },
    executionIdForContentIndex(contentIndex, providerToolCallId) {
      const known = byContentIndex.get(contentIndex);
      if (known) {
        if (known.providerToolCallId !== providerToolCallId) {
          // The provider corrected this block's id mid-stream: keep the
          // position's execution id, move both bindings to the final raw id.
          if (executionByProvider.get(known.providerToolCallId) === known.executionId) {
            executionByProvider.delete(known.providerToolCallId);
          }
          known.providerToolCallId = providerToolCallId;
          providerByExecution.set(known.executionId, providerToolCallId);
          executionByProvider.set(providerToolCallId, known.executionId);
        }
        return known.executionId;
      }
      const executionId = this.executionIdFor(providerToolCallId);
      byContentIndex.set(contentIndex, { executionId, providerToolCallId });
      return executionId;
    },
    activeExecutionIdFor(providerToolCallId) {
      return executionByProvider.get(providerToolCallId);
    },
    providerIdFor(executionId) {
      return providerByExecution.get(executionId);
    },
    resetActiveTurn() {
      executionByProvider.clear();
      byContentIndex.clear();
    },
  };
}
