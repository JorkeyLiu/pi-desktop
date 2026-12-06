import { describe, expect, it } from "vitest";

import { admitTaskFlowRebuild, parseContextRebuildMode } from "./sidecar-rebuild-admission.js";

describe("context rebuild admission mode", () => {
  it("keeps an absent mode on the durable task-flow default", () => {
    expect(parseContextRebuildMode(undefined)).toBe("task_flow");
    expect(parseContextRebuildMode(null)).toBe("task_flow");
    expect(parseContextRebuildMode("task_flow")).toBe("task_flow");
    expect(parseContextRebuildMode("message_flow")).toBe("message_flow");
  });

  it("refuses a mode it cannot build instead of downgrading it", () => {
    // A silent downgrade would install a projection the caller never asked for,
    // so an unknown mode is an invalid-params refusal.
    expect(() => parseContextRebuildMode("historical")).toThrow(/unknown context rebuild mode/);
    try {
      parseContextRebuildMode("historical");
      throw new Error("expected a refusal");
    } catch (error) {
      expect(error).toMatchObject({ rpcCode: -32602, errorCode: "INVALID_ARGUMENT" });
    }
  });
});

describe("task-context rebuild admission", () => {
  it("queues the requested projection on the live runtime", async () => {
    const modes: Array<string | undefined> = [];
    const runtime = {
      rebuildContext: async (mode?: string) => {
        modes.push(mode);
        return true;
      },
    };
    const runtimes = new Map<string, typeof runtime>([["s1", runtime]]);
    const create = async () => {
      throw new Error("rebuild admission must not relaunch the runtime");
    };

    const admitted = await admitTaskFlowRebuild(runtimes, "s1", create, "message_flow");
    expect(admitted.accepted).toBe(true);
    expect(admitted.runtime).toBe(runtime);
    // The live runtime is reused rather than replaced, mid-turn included.
    expect(runtimes.get("s1")).toBe(runtime);
    expect(modes).toEqual(["message_flow"]);

    // An absent mode reaches the runtime as the default, never as undefined.
    await admitTaskFlowRebuild(runtimes, "s1", create);
    expect(modes).toEqual(["message_flow", "task_flow"]);
  });

  it("creates a runtime for a session that never launched, carrying its mode", async () => {
    const modes: Array<string | undefined> = [];
    const created = {
      rebuildContext: async (mode?: string) => {
        modes.push(mode);
        return true;
      },
    };

    const admitted = await admitTaskFlowRebuild(
      new Map<string, typeof created>(),
      "s2",
      async () => created,
      "message_flow",
    );
    expect(admitted.accepted).toBe(true);
    expect(admitted.runtime).toBe(created);
    expect(modes).toEqual(["message_flow"]);
  });
});
