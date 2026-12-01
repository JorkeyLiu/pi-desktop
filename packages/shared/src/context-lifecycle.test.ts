import { describe, expect, it } from "vitest";
import type {
  ContextCompactionRecord,
  TaskFlowStats,
} from "./types.js";
import { contextCompactionMark } from "./context-compaction.js";
import {
  activeTaskFlowRebuild,
  canUndoContextRebuild,
  contextLifecycle,
} from "./context-lifecycle.js";

const stats: TaskFlowStats = {
  version: 1,
  sourceMessages: 2,
  projectedMessages: 2,
  preservedUsers: 1,
  preservedAssistants: 1,
  droppedThinking: 0,
  toolReceipts: 0,
  hostedSearchReceipts: 0,
  delegations: 0,
  skillCalls: 0,
  askToolCalls: 0,
  todoWrites: 0,
  droppedMessages: 0,
  truncatedReceipts: 0,
};

function record(
  id: string,
  throughMessageId: string,
  details: unknown,
): ContextCompactionRecord {
  return {
    id,
    summary: "summary",
    throughMessageId,
    tokensBefore: 100,
    retainedTail: [],
    details,
    createdAt: "2026-07-28T00:00:00Z",
  };
}

function taskFlow(id: string, through = "m-1"): ContextCompactionRecord {
  return record(id, through, { strategy: "task_flow", taskFlow: stats });
}

function summary(id: string, through = "m-1", extra: object = {}): ContextCompactionRecord {
  return record(id, through, { strategy: "summary", ...extra });
}

function restore(id: string, through: string, undoOf: string): ContextCompactionRecord {
  return record(id, through, {
    strategy: "context_restore",
    undoOf,
    retainedTailShape: "context_restore_v1",
  });
}

describe("context lifecycle selection", () => {
  it("has nothing to show or undo for an empty or plain-summary session", () => {
    for (const chain of [[], [summary("s1")]]) {
      const lifecycle = contextLifecycle(chain);
      expect(lifecycle.rebuild).toBeUndefined();
      expect(lifecycle.undo).toBeUndefined();
      expect(canUndoContextRebuild(chain)).toBe(false);
    }
    expect(contextLifecycle([summary("s1")]).baseline?.id).toBe("s1");
  });

  it("keeps one rebuild line: a second rebuild replaces the first", () => {
    const chain = [taskFlow("r1"), taskFlow("r2", "m-2")];

    const lifecycle = contextLifecycle(chain);

    expect(lifecycle.rebuild?.id).toBe("r2");
    expect(lifecycle.undo?.target.id).toBe("r2");
    expect(lifecycle.baseline).toBeUndefined();
    expect(activeTaskFlowRebuild(chain)?.id).toBe("r2");
    expect(canUndoContextRebuild(chain)).toBe(true);
  });

  it("ends the rebuild line after an inverse restore, with no earlier level to undo", () => {
    const chain = [taskFlow("r1"), taskFlow("r2", "m-2"), restore("u1", "m-3", "r2")];

    const lifecycle = contextLifecycle(chain);

    expect(lifecycle.rebuild).toBeUndefined();
    expect(lifecycle.undo).toBeUndefined();
    expect(canUndoContextRebuild(chain)).toBe(false);
    // The inverse record is audit metadata only, not a summary baseline.
    expect(lifecycle.baseline).toBeUndefined();
    expect(lifecycle.chain.at(-1)?.undoOf).toBe("r2");
  });

  it("starts a fresh rebuild line after an inverse restore", () => {
    const chain = [
      taskFlow("r1"),
      restore("u1", "m-2", "r1"),
      taskFlow("r3", "m-3"),
    ];

    expect(activeTaskFlowRebuild(chain)?.id).toBe("r3");
    // The earlier rebuild is not a restore target any more.
    expect(contextLifecycle(chain).undo?.target.id).toBe("r3");
  });

  it("treats a real compaction as the baseline and invalidates earlier rebuilds", () => {
    const chain = [taskFlow("r1"), summary("s1", "m-1"), restore("u1", "m-2", "r1")];

    const lifecycle = contextLifecycle(chain);

    expect(lifecycle.baseline?.id).toBe("s1");
    expect(lifecycle.rebuild).toBeUndefined();
    expect(canUndoContextRebuild(chain)).toBe(false);
  });

  it("counts a retained-tail fallback summary as a real compaction", () => {
    const chain = [
      taskFlow("r1"),
      summary("s1", "m-1", { fallback: "retained_tail" }),
    ];

    const lifecycle = contextLifecycle(chain);

    expect(lifecycle.baseline?.id).toBe("s1");
    expect(lifecycle.rebuild).toBeUndefined();
  });

  it("selects a rebuild after a compaction from that compaction baseline", () => {
    const chain = [summary("s1", "m-1"), taskFlow("r1", "m-2")];

    const lifecycle = contextLifecycle(chain);

    expect(lifecycle.baseline?.id).toBe("s1");
    expect(lifecycle.rebuild?.id).toBe("r1");
    expect(canUndoContextRebuild(chain)).toBe(true);
  });

  it("reads legacy task-flow and restore records without any stored relationship", () => {
    // Records written before the inverse family stamped `undoOf`.
    const legacyRebuild = record("r1", "m-1", { strategy: "task_flow", taskFlow: stats });
    const legacyRestore = record("u1", "m-2", {
      strategy: "context_restore",
      retainedTailShape: "context_restore_v1",
    });

    expect(activeTaskFlowRebuild([legacyRebuild])?.id).toBe("r1");
    expect(activeTaskFlowRebuild([legacyRebuild, legacyRestore])).toBeUndefined();
    expect(canUndoContextRebuild([legacyRebuild, legacyRestore])).toBe(false);
  });

  it("selects the same lifecycle from stream marks as from durable records", () => {
    const cases = [
      [],
      [summary("s1")],
      [taskFlow("r1")],
      [taskFlow("r1"), taskFlow("r2", "m-2")],
      [taskFlow("r1"), taskFlow("r2", "m-2"), restore("u1", "m-3", "r2")],
      [taskFlow("r1"), summary("s1"), taskFlow("r2", "m-2")],
    ];

    for (const records of cases) {
      const marks = records.map((value) => contextCompactionMark(value));
      const fromRecords = contextLifecycle(records);
      const fromMarks = contextLifecycle(marks);
      expect(fromMarks.rebuild?.id).toBe(fromRecords.rebuild?.id);
      expect(fromMarks.baseline?.id).toBe(fromRecords.baseline?.id);
      expect(fromMarks.undo?.target.id).toBe(fromRecords.undo?.target.id);
      expect(canUndoContextRebuild(marks)).toBe(canUndoContextRebuild(records));
    }
  });

  it("keeps the rebuild active when a compaction attempt left no record", () => {
    // A failed or cancelled compaction never reaches the chain, so it cannot
    // invalidate the rebuild it tried to replace.
    const before = [taskFlow("r1")];
    const after = [taskFlow("r1")];

    expect(activeTaskFlowRebuild(before)?.id).toBe("r1");
    expect(canUndoContextRebuild(after)).toBe(true);
  });
});
