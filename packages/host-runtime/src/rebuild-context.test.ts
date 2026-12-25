import { describe, expect, it } from "vitest";

import type { LaunchResolver } from "./launch-resolver.js";
import {
  RuntimeService,
  type RuntimeHostLink,
  type RuntimeSidecarLink,
} from "./runtime-service.js";
import { contextRestoreCheckpointId, taskFlowCheckpointId } from "./task-flow-checkpoint.js";

class HostDouble implements RuntimeHostLink {
  session: Record<string, unknown> = {
    id: "s1",
    mode: "agent",
    permissionMode: "ask",
    providerId: "p1",
    modelId: "m1",
  };
  reads = 0;
  contextStateParams: Array<Record<string, unknown>> = [];

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (method === "settings.get") return {} as T;
    if (method === "session.get") {
      throw new Error("session.get forbidden: transcript body must not be fetched for rebuild/undo");
    }
    if (method === "session.getContextState") {
      this.reads += 1;
      this.contextStateParams.push({ ...params });
      const { compaction, ...session } = this.session;
      const details = (compaction as { details?: Record<string, unknown> } | undefined)?.details ?? {};
      const raw = compaction as { id?: unknown } | undefined;
      return {
        session: { ...session, id: params.id },
        checkpoint:
          raw && typeof raw.id === "string"
            ? {
                id: raw.id,
                ...(typeof details.strategy === "string" ? { strategy: details.strategy } : {}),
                ...(typeof details.rebuildMode === "string" ? { rebuildMode: details.rebuildMode } : {}),
              }
            : null,
      } as T;
    }
    throw new Error(`unexpected host call ${method}`);
  }
  isAvailable(): boolean {
    return true;
  }
  onNotification(): () => void {
    return () => undefined;
  }
  onExit(): () => void {
    return () => undefined;
  }
}

class SidecarDouble implements RuntimeSidecarLink {
  calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  error: Error | null = null;
  /** Runs inside the failing call, e.g. to persist a checkpoint first. */
  beforeCall: (() => void) | null = null;

  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    this.calls.push({ method, params });
    if (method !== "agent.rebuildContext" && method !== "agent.undoContextRebuild") throw new Error(`unexpected sidecar call ${method}`);
    this.beforeCall?.();
    if (this.error) throw this.error;
    return { accepted: true } as T;
  }
  onNotification(): () => void {
    return () => undefined;
  }
  onExit(): () => void {
    return () => undefined;
  }
  setProjectInstructionRoot(): void {}
  clearProjectInstructionRoot(): void {}
  clearVendorAuthBindings(): void {}
}

const launchSessions: Array<Record<string, unknown>> = [];

const launch: LaunchResolver = {
  async resolve(sessionId, session) {
    launchSessions.push(session as Record<string, unknown>);
    return {
      providerId: String(session.providerId ?? "p1"),
      modelId: String(session.modelId ?? "m1"),
      projectPath: "/work/project",
      sidecarParams: { sessionId },
    };
  },
};

function build() {
  launchSessions.length = 0;
  const host = new HostDouble();
  const sidecar = new SidecarDouble();
  const logs: Array<{ level: string; message: string }> = [];
  const service = new RuntimeService({
    getHost: () => host,
    getSidecar: () => sidecar,
    launch,
    log: (level, message) => logs.push({ level, message }),
    now: () => Date.parse("2026-09-18T00:00:00.000Z"),
  });
  service.attachHost(host);
  service.attachSidecar(sidecar);
  return { host, sidecar, service, logs };
}

const checkpoint = (id: string, strategy?: string, rebuildMode?: string) => ({
  id,
  summary: "s",
  throughMessageId: "m1",
  tokensBefore: 1,
  createdAt: "2026-09-18T00:00:00.000Z",
  ...(strategy ? { details: { strategy, ...(rebuildMode ? { rebuildMode } : {}) } } : {}),
});

describe("task-flow checkpoint identity", () => {
  it("ignores every checkpoint that is not a task-flow rebuild", () => {
    expect(taskFlowCheckpointId({})).toBeNull();
    expect(taskFlowCheckpointId({ compaction: checkpoint("c-1") })).toBeNull();
    expect(taskFlowCheckpointId({ compaction: checkpoint("c-2", "fresh_window") })).toBeNull();
    expect(taskFlowCheckpointId({ compaction: checkpoint("c-3", "task_flow") })).toBe("c-3");
  });

  it("recognizes the rebuild inverse and nothing else", () => {
    expect(contextRestoreCheckpointId({})).toBeNull();
    expect(contextRestoreCheckpointId({ compaction: checkpoint("c-1") })).toBeNull();
    expect(contextRestoreCheckpointId({ compaction: checkpoint("c-2", "task_flow") })).toBeNull();
    expect(contextRestoreCheckpointId({ compaction: checkpoint("c-3", "context_restore") })).toBe("c-3");
  });

  it("separates the projections a rebuild checkpoint recorded", () => {
    // A checkpoint with no recorded mode is a task-flow projection: every
    // rebuild written before the mode existed reads as the durable default.
    expect(taskFlowCheckpointId({ compaction: checkpoint("c-3", "task_flow") }, "task_flow")).toBe("c-3");
    expect(taskFlowCheckpointId({ compaction: checkpoint("c-3", "task_flow") }, "message_flow")).toBeNull();
    // The projection rides in `details.rebuildMode` inside the same strategy.
    expect(taskFlowCheckpointId({ compaction: checkpoint("c-4", "task_flow", "message_flow") }, "message_flow")).toBe("c-4");
    expect(taskFlowCheckpointId({ compaction: checkpoint("c-4", "task_flow", "message_flow") }, "task_flow")).toBeNull();
    // A mode no writer declared is not promoted into one this build honors.
    expect(taskFlowCheckpointId({ compaction: checkpoint("c-5", "task_flow", "unknown") }, "task_flow")).toBe("c-5");
    expect(taskFlowCheckpointId({ compaction: checkpoint("c-5", "task_flow", "unknown") }, "message_flow")).toBeNull();
  });

  it("reads the narrow getContextState checkpoint with the same defaults", () => {
    const narrow = (id: string, strategy?: string, rebuildMode?: string) => ({
      checkpoint: {
        id,
        ...(strategy ? { strategy } : {}),
        ...(rebuildMode ? { rebuildMode } : {}),
      },
    });
    expect(taskFlowCheckpointId(narrow("c-1"))).toBeNull();
    expect(taskFlowCheckpointId(narrow("c-2", "fresh_window"))).toBeNull();
    expect(taskFlowCheckpointId(narrow("c-3", "task_flow"))).toBe("c-3");
    expect(taskFlowCheckpointId(narrow("c-3", "task_flow"), "message_flow")).toBeNull();
    expect(taskFlowCheckpointId(narrow("c-4", "task_flow", "message_flow"), "message_flow")).toBe("c-4");
    expect(taskFlowCheckpointId(narrow("c-4", "task_flow", "message_flow"), "task_flow")).toBeNull();
    expect(taskFlowCheckpointId(narrow("c-5", "task_flow", "unknown"))).toBe("c-5");
    expect(taskFlowCheckpointId({ id: "c-3", strategy: "task_flow" })).toBe("c-3");
    expect(taskFlowCheckpointId({ id: "s1" })).toBeNull();
    expect(taskFlowCheckpointId({ session: { id: "s1" }, checkpoint: null })).toBeNull();
    expect(contextRestoreCheckpointId(narrow("c-3", "task_flow"))).toBeNull();
    expect(contextRestoreCheckpointId(narrow("c-6", "context_restore"))).toBe("c-6");
  });
});

describe("RuntimeService task-context rebuild", () => {
  it("queues the rebuild without a busy guard and reports admission only", async () => {
    const { host, sidecar, service } = build();
    await expect(service.rebuildContext("s1")).resolves.toEqual({ accepted: true });
    expect(sidecar.calls.map((call) => call.method)).toEqual(["agent.rebuildContext"]);
    // Admission is not installation: a single durable read identifies the
    // checkpoint the reconcile would compare, and no event is invented here.
    expect(host.reads).toBe(1);
    // Admission needs only the session header the launch resolver reads
    // plus the narrow checkpoint identity: the transcript stays behind the
    // host, so a long history never crosses into this process.
    expect(host.contextStateParams).toEqual([{ id: "s1" }]);
    expect(launchSessions).toHaveLength(1);
    expect(String(launchSessions[0].providerId)).toBe("p1");
    expect(String(launchSessions[0].modelId)).toBe("m1");
  });

  it("bounds the deadline reconcile read the same way", async () => {
    const { host, sidecar, service } = build();
    host.session = { ...host.session, compaction: checkpoint("c-old", "task_flow") };
    sidecar.error = new Error("sidecar RPC timeout: agent.rebuildContext");
    sidecar.beforeCall = () => {
      host.session = { ...host.session, compaction: checkpoint("c-new", "task_flow", "hybrid") };
    };
    await expect(service.rebuildContext("s1")).resolves.toEqual({ accepted: true });
    expect(host.contextStateParams).toEqual([
      { id: "s1" },
      { id: "s1" },
    ]);
  });

  it("reconciles an omitted-mode deadline against a newly landed hybrid checkpoint", async () => {
    const { host, sidecar, service, logs } = build();
    host.session = { ...host.session, compaction: checkpoint("c-old", "task_flow") };
    sidecar.error = new Error("sidecar RPC timeout: agent.rebuildContext");
    sidecar.beforeCall = () => {
      host.session = { ...host.session, compaction: checkpoint("c-new", "task_flow", "hybrid") };
    };
    await expect(service.rebuildContext("s1")).resolves.toEqual({ accepted: true });
    expect(logs).toContainEqual({
      level: "warn",
      message: "task-context rebuild outlived its transport deadline; the checkpoint landed",
    });
  });

  it("keeps reporting the timeout when another checkpoint landed", async () => {
    const { host, sidecar, service } = build();
    host.session = { ...host.session, compaction: checkpoint("c-old", "task_flow") };
    sidecar.error = new Error("sidecar RPC timeout: agent.rebuildContext");
    sidecar.beforeCall = () => {
      // A manual compaction installed after the deadline is not evidence that
      // the queued rebuild applied.
      host.session = { ...host.session, compaction: checkpoint("c-other", "codex") };
    };
    await expect(service.rebuildContext("s1")).rejects.toThrow("sidecar RPC timeout: agent.rebuildContext");
  });

  it("keeps reporting the timeout when the same checkpoint is still installed", async () => {
    const { host, sidecar, service } = build();
    host.session = { ...host.session, compaction: checkpoint("c-old", "task_flow") };
    sidecar.error = new Error("sidecar RPC timeout: agent.rebuildContext");
    await expect(service.rebuildContext("s1")).rejects.toThrow("sidecar RPC timeout: agent.rebuildContext");
  });

  it("forwards the requested projection as rebuildMode", async () => {
    const { sidecar, service } = build();
    await expect(service.rebuildContext("s1", "message_flow")).resolves.toEqual({ accepted: true });
    expect(sidecar.calls[0].params).toMatchObject({ rebuildMode: "message_flow" });
    expect(sidecar.calls[0].params).not.toHaveProperty("mode");
    const dflt = build();
    await expect(dflt.service.rebuildContext("s1")).resolves.toEqual({ accepted: true });
    expect(dflt.sidecar.calls[0].params).toMatchObject({ rebuildMode: "task_flow" });
  });

  it("never settles a new manual deadline on a historical task_flow checkpoint", async () => {
    const { host, sidecar, service } = build();
    // The task-flow checkpoint already on disk predates this request; a new
    // manual rebuild installs hybrid, so it cannot have produced it.
    host.session = { ...host.session, compaction: checkpoint("c-t1", "task_flow") };
    sidecar.error = new Error("sidecar RPC timeout: agent.rebuildContext");
    await expect(service.rebuildContext("s1", "message_flow")).rejects.toThrow(
      "sidecar RPC timeout: agent.rebuildContext",
    );
  });

  it("reconciles an old caller mode deadline against the landed hybrid checkpoint", async () => {
    const { host, sidecar, service, logs } = build();
    host.session = { ...host.session, compaction: checkpoint("c-m1", "task_flow", "message_flow") };
    sidecar.error = new Error("sidecar RPC timeout: agent.rebuildContext");
    sidecar.beforeCall = () => {
      host.session = { ...host.session, compaction: checkpoint("c-m2", "task_flow", "hybrid") };
    };
    await expect(service.rebuildContext("s1", "message_flow")).resolves.toEqual({ accepted: true });
    expect(logs).toContainEqual({
      level: "warn",
      message: "task-context rebuild outlived its transport deadline; the checkpoint landed",
    });
  });
});

describe("RuntimeService task-context rebuild undo", () => {
  it("queues the inverse without a busy guard and reports admission only", async () => {
    const { host, sidecar, service } = build();
    await expect(service.undoContextRebuild("s1")).resolves.toEqual({ accepted: true });
    expect(sidecar.calls.map((call) => call.method)).toEqual(["agent.undoContextRebuild"]);
    expect(host.reads).toBe(1);
    expect(host.contextStateParams).toEqual([{ id: "s1" }]);
    expect(launchSessions).toHaveLength(1);
  });

  it("bounds the undo deadline reconcile read the same way", async () => {
    const { host, sidecar, service } = build();
    host.session = { ...host.session, compaction: checkpoint("c-r2", "task_flow") };
    sidecar.error = new Error("sidecar RPC timeout: agent.undoContextRebuild");
    sidecar.beforeCall = () => {
      host.session = { ...host.session, compaction: checkpoint("c-u1", "context_restore") };
    };
    await expect(service.undoContextRebuild("s1")).resolves.toEqual({ accepted: true });
    expect(host.contextStateParams).toEqual([
      { id: "s1" },
      { id: "s1" },
    ]);
  });

  it("propagates the runtime's refusal instead of pretending the undo applied", async () => {
    const { sidecar, service } = build();
    // No installed rebuild is left to undo: the runtime answers `false`, and
    // the transport repeats it rather than inventing a success.
    sidecar.call = async <T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> => {
      sidecar.calls.push({ method, params });
      return { accepted: false } as T;
    };
    await expect(service.undoContextRebuild("s1")).resolves.toEqual({ accepted: false });
  });

  it("reconciles an uncertain deadline only against a newly landed inverse checkpoint", async () => {
    const { host, sidecar, service, logs } = build();
    host.session = { ...host.session, compaction: checkpoint("c-r2", "task_flow") };
    sidecar.error = new Error("sidecar RPC timeout: agent.undoContextRebuild");
    sidecar.beforeCall = () => {
      host.session = { ...host.session, compaction: checkpoint("c-u1", "context_restore") };
    };
    await expect(service.undoContextRebuild("s1")).resolves.toEqual({ accepted: true });
    expect(logs).toContainEqual({
      level: "warn",
      message: "task-context rebuild undo outlived its transport deadline; the checkpoint landed",
    });
  });

  it("keeps reporting the timeout when a task-flow checkpoint landed instead", async () => {
    const { host, sidecar, service } = build();
    host.session = { ...host.session, compaction: checkpoint("c-r1", "task_flow") };
    sidecar.error = new Error("sidecar RPC timeout: agent.undoContextRebuild");
    sidecar.beforeCall = () => {
      // A rebuild that landed after the deadline is not evidence that the
      // queued undo applied.
      host.session = { ...host.session, compaction: checkpoint("c-r2", "task_flow") };
    };
    await expect(service.undoContextRebuild("s1")).rejects.toThrow("sidecar RPC timeout: agent.undoContextRebuild");
  });

  it("keeps reporting the timeout when the same inverse checkpoint is still installed", async () => {
    const { host, sidecar, service } = build();
    host.session = { ...host.session, compaction: checkpoint("c-u1", "context_restore") };
    sidecar.error = new Error("sidecar RPC timeout: agent.undoContextRebuild");
    await expect(service.undoContextRebuild("s1")).rejects.toThrow("sidecar RPC timeout: agent.undoContextRebuild");
  });
});
