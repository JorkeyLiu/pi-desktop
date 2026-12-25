import { describe, expect, it } from "vitest";
import {
  settledDelegationMessage,
  taskMessageSnapshot,
  taskRowLineage,
} from "./delegation-message.js";

/**
 * The Task snapshot row is the single owner record for every later refresh:
 * created with the calling run's lineage, it survives settlement rewrites,
 * and the emitted envelope derives its lineage from the row itself.
 */
describe("taskMessageSnapshot owner lineage", () => {
  const base = {
    toolCallId: "task-1",
    toolName: "Task",
    args: { agent: "explorer", task: "Search." },
    startedAt: 1_000,
    endedAt: 2_500,
    result: { content: [{ type: "text", text: "started" }], details: { delegationId: "d-1", status: "running" } },
  };

  it("carries the direct owner given at creation, nestedParent included", () => {
    const row = taskMessageSnapshot({
      ...base,
      owner: {
        parentToolCallId: "root-task-1",
        agentName: "nexus",
        nestedParentToolCallId: "outer-call",
      },
    });
    expect(row.parentToolCallId).toBe("root-task-1");
    expect(row.agentName).toBe("nexus");
    expect(row.nestedParentToolCallId).toBe("outer-call");
    expect(taskRowLineage(row)).toEqual({
      parentToolCallId: "root-task-1",
      agentName: "nexus",
      nestedParentToolCallId: "outer-call",
    });
  });

  it("root snapshots carry no owner fields at all", () => {
    const row = taskMessageSnapshot(base);
    expect(row.parentToolCallId).toBeUndefined();
    expect(row.agentName).toBeUndefined();
    expect(row.nestedParentToolCallId).toBeUndefined();
    expect(taskRowLineage(row)).toEqual({});
  });

  it("settlement rewrites keep the creation owner (the row is the source)", () => {
    const row = taskMessageSnapshot({
      ...base,
      owner: { parentToolCallId: "root-task-1", agentName: "nexus" },
    });
    const settled = settledDelegationMessage(row, { delegationId: "d-1", status: "completed" });
    expect(settled.parentToolCallId).toBe("root-task-1");
    expect(settled.agentName).toBe("nexus");
    expect(taskRowLineage(settled)).toEqual({
      parentToolCallId: "root-task-1",
      agentName: "nexus",
    });
  });

  it("partial owners never materialize empty lineage fields", () => {
    const row = taskMessageSnapshot({
      ...base,
      owner: { parentToolCallId: "root-task-1", agentName: undefined },
    });
    expect(row.parentToolCallId).toBe("root-task-1");
    expect(row.agentName).toBeUndefined();
    expect(taskRowLineage(row)).toEqual({ parentToolCallId: "root-task-1" });
  });
});
