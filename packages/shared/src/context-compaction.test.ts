import { describe, expect, it } from "vitest";
import type { ContextCompactionRecord } from "./types.js";
import {
  checkpointFallback,
  checkpointGeneration,
  compactionRecordId,
  checkpointSummarized,
  contextCompactionMark,
  contextUsageEstimate,
  estimateSummaryTokens,
  contextCompactionStrategy,
  contextRebuildMode,
  DEFAULT_CONTEXT_REBUILD_MODE,
  isContextRebuildMode,
  MANUAL_CONTEXT_REBUILD_MODE,
  rebuildWindowMode,
  taskFlowStats,
} from "./context-compaction.js";

function record(
  overrides: Partial<ContextCompactionRecord> = {},
): ContextCompactionRecord {
  return {
    id: "checkpoint-1",
    summary: "a".repeat(400),
    throughMessageId: "m9",
    tokensBefore: 120_000,
    createdAt: "2026-08-06T00:00:00.000Z",
    ...overrides,
  };
}

describe("checkpointGeneration", () => {
  it("reads the counter stamped inside the opaque details value", () => {
    expect(checkpointGeneration({ generation: 4 })).toBe(4);
  });

  it("treats a checkpoint without a counter as the first one", () => {
    expect(checkpointGeneration(undefined)).toBe(1);
    expect(checkpointGeneration(null)).toBe(1);
    expect(checkpointGeneration({})).toBe(1);
    expect(checkpointGeneration({ generation: 0 })).toBe(1);
    expect(checkpointGeneration({ generation: "3" })).toBe(1);
    expect(checkpointGeneration("details")).toBe(1);
  });
});

describe("checkpointSummarized", () => {
  it("only the fresh-window family reports an unsummarized rollover", () => {
    expect(checkpointSummarized({ strategy: "fresh_window" })).toBe(false);
    expect(checkpointSummarized({ strategy: "summary" })).toBe(true);
    expect(checkpointSummarized(undefined)).toBe(true);
    expect(checkpointSummarized("details")).toBe(true);
  });
});

describe("contextCompactionStrategy", () => {
  it("defaults records written before the marker to the summary family", () => {
    expect(contextCompactionStrategy(undefined)).toBe("summary");
    expect(contextCompactionStrategy({ generation: 2 })).toBe("summary");
    expect(contextCompactionStrategy("details")).toBe("summary");
  });

  it("reads the stamped families and rejects unknown ones", () => {
    expect(contextCompactionStrategy({ strategy: "fresh_window" })).toBe(
      "fresh_window",
    );
    expect(contextCompactionStrategy({ strategy: "task_flow" })).toBe(
      "task_flow",
    );
    expect(contextCompactionStrategy({ strategy: "invented" })).toBe("summary");
  });

  it("treats a task-flow checkpoint as carrying no model summary", () => {
    expect(checkpointSummarized({ strategy: "task_flow" })).toBe(false);
  });
});

describe("taskFlowStats", () => {
  const stats = {
    version: 1,
    sourceMessages: 10,
    projectedMessages: 6,
    preservedUsers: 3,
    preservedAssistants: 3,
    droppedThinking: 2,
    toolReceipts: 4,
    hostedSearchReceipts: 1,
    delegations: 2,
    skillCalls: 1,
    askToolCalls: 1,
    todoWrites: 1,
    droppedMessages: 1,
    truncatedReceipts: 0,
  };

  it("returns the counts of a well-formed task_flow record", () => {
    expect(taskFlowStats({ strategy: "task_flow", taskFlow: stats })).toEqual(
      stats,
    );
  });

  it("refuses a malformed or foreign stats object", () => {
    expect(taskFlowStats({ strategy: "summary", taskFlow: stats })).toEqual(
      stats,
    );
    expect(taskFlowStats(undefined)).toBeUndefined();
    expect(taskFlowStats({ taskFlow: "stats" })).toBeUndefined();
    expect(taskFlowStats({ taskFlow: { ...stats, version: 2 } })).toBeUndefined();
    expect(
      taskFlowStats({ taskFlow: { ...stats, toolReceipts: -1 } }),
    ).toBeUndefined();
    expect(
      taskFlowStats({ taskFlow: { ...stats, truncatedReceipts: undefined } }),
    ).toBeUndefined();
    // A record still using the removed field name is not a valid stats object.
    const legacy = { ...stats } as Record<string, unknown>;
    delete legacy.truncatedReceipts;
    legacy.truncated = 0;
    expect(taskFlowStats({ taskFlow: legacy })).toBeUndefined();
  });
});

describe("contextUsageEstimate", () => {
  const usage = {
    version: 1,
    beforeTokens: 90_000,
    afterTokens: 30_000,
    measurement: "estimate",
  } as const;

  it("reads a well-formed estimate from opaque details", () => {
    expect(
      contextUsageEstimate({ strategy: "task_flow", contextUsage: usage }),
    ).toEqual(usage);
  });

  it("omits missing, legacy, and malformed estimates instead of inventing values", () => {
    expect(contextUsageEstimate(undefined)).toBeUndefined();
    expect(contextUsageEstimate({ strategy: "task_flow" })).toBeUndefined();
    expect(contextUsageEstimate("details")).toBeUndefined();
    expect(contextUsageEstimate({ contextUsage: null })).toBeUndefined();
    expect(
      contextUsageEstimate({ contextUsage: { ...usage, version: 2 } }),
    ).toBeUndefined();
    expect(
      contextUsageEstimate({
        contextUsage: { ...usage, measurement: "billed" },
      }),
    ).toBeUndefined();
    expect(
      contextUsageEstimate({ contextUsage: { ...usage, beforeTokens: -1 } }),
    ).toBeUndefined();
    expect(
      contextUsageEstimate({
        contextUsage: { ...usage, afterTokens: Number.NaN },
      }),
    ).toBeUndefined();
    expect(
      contextUsageEstimate({
        contextUsage: { ...usage, beforeTokens: "90000" },
      }),
    ).toBeUndefined();
  });

  it("carries a valid estimate through the mark for rebuild and undo", () => {
    expect(
      contextCompactionMark(
        record({ details: { strategy: "task_flow", contextUsage: usage } }),
      ).contextUsage,
    ).toEqual(usage);
    const restore = contextCompactionMark(
      record({
        details: {
          strategy: "context_restore",
          contextUsage: { ...usage, beforeTokens: 30_000, afterTokens: 90_000 },
        },
      }),
    );
    expect(restore.contextUsage).toEqual({
      version: 1,
      beforeTokens: 30_000,
      afterTokens: 90_000,
      measurement: "estimate",
    });
    expect(
      contextCompactionMark(record({ details: { strategy: "task_flow" } })),
    ).not.toHaveProperty("contextUsage");
    expect(
      contextCompactionMark(
        record({
          details: {
            strategy: "task_flow",
            contextUsage: { ...usage, version: 2 },
          },
        }),
      ),
    ).not.toHaveProperty("contextUsage");
  });
});

describe("contextCompactionMark for task flow", () => {
  it("stamps the strategy and the deterministic counts", () => {
    const mark = contextCompactionMark(
      record({
        summary: "[task-flow rebuild]",
        details: {
          generation: 4,
          strategy: "task_flow",
          taskFlow: {
            version: 1,
            sourceMessages: 10,
            projectedMessages: 6,
            preservedUsers: 3,
            preservedAssistants: 3,
            droppedThinking: 2,
            toolReceipts: 4,
            hostedSearchReceipts: 1,
            delegations: 2,
            skillCalls: 1,
            askToolCalls: 1,
            todoWrites: 1,
            droppedMessages: 1,
            truncatedReceipts: 0,
          },
        },
      }),
    );

    expect(mark.strategy).toBe("task_flow");
    expect(mark.summarized).toBe(false);
    expect(mark.generation).toBe(4);
    expect(mark.taskFlow).toMatchObject({ preservedUsers: 3, droppedThinking: 2 });
  });

  it("omits malformed counts rather than passing them to the renderer", () => {
    expect(
      contextCompactionMark(
        record({ details: { strategy: "task_flow", taskFlow: { version: 1 } } }),
      ),
    ).not.toHaveProperty("taskFlow");
  });
});

describe("contextCompactionMark throughCoord", () => {
  it("copies throughCoord from record to mark", () => {
    expect(contextCompactionMark(record({ throughCoord: 42 })).throughCoord).toBe(42);
  });
  it("omits throughCoord on legacy records", () => {
    expect(contextCompactionMark(record())).not.toHaveProperty("throughCoord");
  });
  it("copies throughPosition from record to mark", () => {
    expect(
      contextCompactionMark(record({ throughPosition: { anchor: 3, local: 1 } }))
        .throughPosition,
    ).toEqual({ anchor: 3, local: 1 });
  });
  it("omits throughPosition on legacy records", () => {
    expect(contextCompactionMark(record())).not.toHaveProperty("throughPosition");
  });
  it("copies the logical anchor coordinates from record to mark", () => {
    const mark = contextCompactionMark(
      record({
        throughCoord: 42,
        throughPosition: { anchor: 9, local: 2 },
        logicalThroughMessageId: "m4",
        logicalThroughCoord: 17,
        logicalThroughPosition: { anchor: 4, local: 1 },
      }),
    );
    expect(mark.logicalThroughMessageId).toBe("m4");
    expect(mark.logicalThroughCoord).toBe(17);
    expect(mark.logicalThroughPosition).toEqual({ anchor: 4, local: 1 });
  });
  it("omits logical anchor fields on records filed without a distinct logical cut", () => {
    const mark = contextCompactionMark(record());
    expect(mark).not.toHaveProperty("logicalThroughMessageId");
    expect(mark).not.toHaveProperty("logicalThroughCoord");
    expect(mark).not.toHaveProperty("logicalThroughPosition");
  });
});

describe("contextCompactionMark", () => {
  it("describes one compaction for its transcript row and the inspector", () => {
    expect(contextCompactionMark(record({ details: { generation: 3 } }))).toEqual({
      id: "checkpoint-1",
      throughMessageId: "m9",
      generation: 3,
      summaryTokens: 100,
      summarized: true,
      strategy: "summary",
    });
  });

  it("marks a rollover checkpoint as carrying no real summary", () => {
    expect(
      contextCompactionMark(record({ details: { strategy: "fresh_window" } }))
        .summarized,
    ).toBe(false);
  });

  it("flags the retained-tail recovery so the row does not present it as a summary", () => {
    const mark = contextCompactionMark(
      record({
        details: {
          generation: 2,
          fallback: "retained_tail",
          failureCode: "CONTEXT_COMPACTION_FAILED",
        },
      }),
    );
    expect(mark.fallback).toBe("retained_tail");
    expect(mark.generation).toBe(2);
    // Any other value stays absent rather than leaking into the event.
    expect(
      contextCompactionMark(record({ details: { fallback: "something_else" } })),
    ).not.toHaveProperty("fallback");
    expect(contextCompactionMark(record({ details: { generation: 1 } }))).not.toHaveProperty(
      "fallback",
    );
  });
});

describe("checkpointFallback", () => {
  it("only recognizes the retained-tail recovery family", () => {
    expect(checkpointFallback({ fallback: "retained_tail" })).toBe("retained_tail");
    expect(checkpointFallback({ fallback: "other" })).toBeUndefined();
    expect(checkpointFallback({})).toBeUndefined();
    expect(checkpointFallback(undefined)).toBeUndefined();
    expect(checkpointFallback("details")).toBeUndefined();
  });
});

describe("estimateSummaryTokens", () => {
  it("rounds up so a short summary never estimates to zero", () => {
    expect(estimateSummaryTokens("")).toBe(0);
    expect(estimateSummaryTokens("ab")).toBe(1);
    expect(estimateSummaryTokens("abcde")).toBe(2);
  });
});

describe("compactionRecordId", () => {
  it("identifies the checkpoint governing the next model request", () => {
    expect(compactionRecordId({ compaction: record({ id: "checkpoint-9" }) })).toBe(
      "checkpoint-9",
    );
  });

  it("reports no identity for a session that never compacted", () => {
    expect(compactionRecordId({ id: "s1" })).toBeNull();
    expect(compactionRecordId({ compaction: null })).toBeNull();
    expect(compactionRecordId(null)).toBeNull();
    expect(compactionRecordId(undefined)).toBeNull();
    expect(compactionRecordId("s1")).toBeNull();
  });

  it("ignores a malformed durable record instead of matching it", () => {
    expect(compactionRecordId({ compaction: {} })).toBeNull();
    expect(compactionRecordId({ compaction: { id: 7 } })).toBeNull();
    expect(compactionRecordId({ compaction: [] })).toBeNull();
  });
});

describe("contextRebuildMode", () => {
  it("reads the projection mode a rebuild checkpoint recorded", () => {
    expect(
      contextRebuildMode({ strategy: "task_flow", rebuildMode: "task_flow" }),
    ).toBe("task_flow");
    expect(
      contextRebuildMode({ strategy: "task_flow", rebuildMode: "message_flow" }),
    ).toBe("message_flow");
    expect(
      contextRebuildMode({ strategy: "task_flow", rebuildMode: "hybrid" }),
    ).toBe("hybrid");
  });

  it("reads every checkpoint written before the mode existed as task flow", () => {
    expect(contextRebuildMode({ strategy: "task_flow" })).toBe(
      DEFAULT_CONTEXT_REBUILD_MODE,
    );
    expect(contextRebuildMode({ strategy: "task_flow", rebuildMode: "future" })).toBe(
      DEFAULT_CONTEXT_REBUILD_MODE,
    );
    expect(contextRebuildMode({ strategy: "task_flow", rebuildMode: 7 })).toBe(
      DEFAULT_CONTEXT_REBUILD_MODE,
    );
    expect(contextRebuildMode(undefined)).toBe(DEFAULT_CONTEXT_REBUILD_MODE);
    expect(contextRebuildMode(null)).toBe(DEFAULT_CONTEXT_REBUILD_MODE);
    expect(contextRebuildMode("details")).toBe(DEFAULT_CONTEXT_REBUILD_MODE);
  });

  it("only admits the known modes from untrusted input", () => {
    expect(isContextRebuildMode("task_flow")).toBe(true);
    expect(isContextRebuildMode("message_flow")).toBe(true);
    expect(isContextRebuildMode("hybrid")).toBe(true);
    expect(MANUAL_CONTEXT_REBUILD_MODE).toBe("hybrid");
    expect(rebuildWindowMode("hybrid")).toBe("message_flow");
    expect(rebuildWindowMode("task_flow")).toBe("task_flow");
    expect(isContextRebuildMode("summary")).toBe(false);
    expect(isContextRebuildMode(undefined)).toBe(false);
    expect(isContextRebuildMode({ mode: "message_flow" })).toBe(false);
  });
});

describe("contextCompactionMark rebuild mode", () => {
  it("stamps an explicit message-flow rebuild on its mark", () => {
    const mark = contextCompactionMark(
      record({
        details: {
          strategy: "task_flow",
          rebuildMode: "message_flow",
          taskFlow: {
            version: 1,
            sourceMessages: 4,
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
            droppedMessages: 1,
            truncatedReceipts: 0,
          },
        },
      }),
    );
    expect(mark.strategy).toBe("task_flow");
    expect(mark.rebuildMode).toBe("message_flow");
  });

  it("defaults a task-flow record without a mode to task flow", () => {
    expect(
      contextCompactionMark(record({ details: { strategy: "task_flow" } }))
        .rebuildMode,
    ).toBe("task_flow");
  });

  it("carries no mode on families that are not rebuilds", () => {
    expect(
      contextCompactionMark(record({ details: { strategy: "summary" } })),
    ).not.toHaveProperty("rebuildMode");
    expect(
      contextCompactionMark(record({ details: { strategy: "context_restore" } })),
    ).not.toHaveProperty("rebuildMode");
    expect(contextCompactionMark(record({ details: { generation: 2 } }))).not.toHaveProperty(
      "rebuildMode",
    );
  });
});

describe("contextCompactionMark main handoff identity", () => {
  const mainHandoff = { strategy: "task_flow", rebuildMode: "message_flow", mainHandoff: { version: 1, generation: 3 } };

  it("projects an effective mainHandoff record onto the mark unchanged", () => {
    const mark = contextCompactionMark(record({ details: mainHandoff }));
    expect(mark.mainHandoff).toEqual({ version: 1, generation: 3 });
  });

  it("accepts a legacy record carrying text but projects identity only", () => {
    const mark = contextCompactionMark(
      record({
        details: {
          ...mainHandoff,
          mainHandoff: { version: 1, generation: 2, text: "legacy body must not project" },
        },
      }),
    );
    expect(mark.mainHandoff).toEqual({ version: 1, generation: 2 });
    expect(JSON.stringify(mark)).not.toContain("legacy body must not project");
  });

  it("projects a valid handoffActivity and salvages identity from a corrupt one", () => {
    const activity = {
      startedAt: 1_700_000_000_000,
      endedAt: 1_700_000_001_500,
      attempts: 1,
      maxAttempts: 3,
      thresholdTokens: 80_000,
      estimatedContextTokens: 90_000,
    };
    expect(
      contextCompactionMark(
        record({ details: { ...mainHandoff, mainHandoff: { version: 1, generation: 3, handoffActivity: activity } } }),
      ).mainHandoff,
    ).toEqual({ version: 1, generation: 3, handoffActivity: activity });
    expect(
      contextCompactionMark(
        record({
          details: {
            ...mainHandoff,
            mainHandoff: { version: 1, generation: 3, handoffActivity: { ...activity, attempts: 99 } },
          },
        }),
      ).mainHandoff,
    ).toEqual({ version: 1, generation: 3 });
  });

  it("never labels an ordinary rebuild, undo, or malformed identity as a handoff", () => {
    for (const details of [
      { strategy: "task_flow", rebuildMode: "message_flow" },
      { strategy: "task_flow", rebuildMode: "hybrid" },
      { strategy: "context_restore", undoOf: "checkpoint-0", mainHandoff: { version: 1, generation: 3 } },
      { strategy: "task_flow", mainHandoff: { version: 2, generation: 3 } },
      { strategy: "task_flow", mainHandoff: { version: 1, generation: 0 } },
      { strategy: "task_flow", mainHandoff: { version: 1, generation: 1.5 } },
      { strategy: "task_flow", mainHandoff: { version: 1, generation: "3" } },
      { strategy: "task_flow", mainHandoff: { version: 1, generation: 3, text: " " } },
      { strategy: "task_flow", mainHandoff: "nope" },
    ]) {
      expect(contextCompactionMark(record({ details }))).not.toHaveProperty("mainHandoff");
    }
  });
});
