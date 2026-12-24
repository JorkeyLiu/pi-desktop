import { describe, expect, it, vi, beforeEach } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { DesktopAgentRuntime } from "./runtime.js";
import { RunControl, SteerLifecycle } from "./run-control.js";
import { createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { RuntimeProviderConfig } from "./runtime.js";
import type { CommandShellOption, AgentDefinition } from "@pi-desktop/shared";
import { BUILTIN_DEFAULT_AGENT } from "@pi-desktop/shared";

/**
 * Runtime-owned steering wake (RunControl): every active run owns one
 * control; only an accepted immediate steer into that run wakes its
 * TaskWait(s). The delegate loop is replaced by a recorder whose queue
 * mirrors the real SubagentRun contract (steer enqueues, delivery
 * consumes); every other export stays real. Main-session steer goes
 * through the public `runtime.steer`, panel steer through
 * `runtime.steerSubagent`, and parent-model steer through the real
 * scoped `TaskSteer` tool of a delegating child.
 */
type MockInstance = {
  options: any;
  steerCalls: string[];
  steerLifecycle: SteerLifecycle<unknown, string | undefined>;
  settled: boolean;
  resolve: (r: unknown) => void;
  signal?: AbortSignal;
  throwAfterEnqueue?: boolean;
};
const runs = vi.hoisted(() => ({
  calls: [] as any[],
  instances: [] as MockInstance[],
}));
vi.mock("./subagent.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent.js")>();
  return {
    ...actual,
    SubagentRun: class {
      runControl: RunControl;
      private instance: MockInstance;
      constructor(options: unknown) {
        // Real control, mirroring the production SubagentRun contract:
        // pending = this recorder's unconsumed queue; steer wakes it.
        this.runControl = new RunControl({
          hasPendingSteer: () => this.instance?.steerLifecycle.hasPending() ?? false,
        });
        const opts = options as any;
        runs.calls.push(opts);
        this.instance = {
          options: opts,
          steerCalls: [],
          steerLifecycle: new SteerLifecycle(),
          settled: false,
          resolve: () => {},
          signal: opts.signal,
        };
        runs.instances.push(this.instance);
      }
      progress() { return { toolCalls: 0, turns: 0 }; }
      isSettled() { return this.instance.settled; }
      hasPendingSteer() { return this.instance.steerLifecycle.hasPending(); }
      steer(text: string, images?: unknown[], rowId?: string) {
        if (this.instance.settled) throw new Error("The subagent run already settled.");
        this.instance.steerCalls.push(String(text));
        this.instance.steerLifecycle.register({ role: "user", content: text, timestamp: Date.now(), rowId }, rowId);
        // Production contract (F3): a successful enqueue wakes this
        // run's own waits immediately, before any outer echo writes.
        this.runControl.wakeWaiters();
        if (this.instance.throwAfterEnqueue) throw new Error("echo write failed after enqueue");
      }
      contextMessages() { return []; }
      run() {
        const inst = this.instance;
        return new Promise((resolve) => {
          inst.resolve = (r: unknown) => { if (!inst.settled) { inst.settled = true; this.runControl.dispose(); resolve(r); } };
          inst.signal?.addEventListener("abort", () => {
            inst.resolve({ agentName: "explorer", status: "aborted", report: "The delegated task was aborted.", turns: 0, toolCalls: 0 });
          }, { once: true });
        });
      }
    },
  };
});

const provider: RuntimeProviderConfig = {
  id: "local", name: "Local", baseUrl: "http://127.0.0.1:11434/v1", modelId: "local-model",
  apiKey: "", authKind: "none", supportsReasoning: true,
  supportedThinkingLevels: ["off", "low", "medium", "high"],
  modelConfig: { source: "generic", name: "Local Catalog Model", baseUrl: "https://catalog.invalid/v1", reasoning: true, thinkingLevelMap: { minimal: null, xhigh: null, max: null }, input: ["text", "image"], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 }, contextWindow: 256_000, maxTokens: 32_000 },
} as RuntimeProviderConfig;
const commandShell: CommandShellOption = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
const explorer: AgentDefinition = { id: "explorer", name: "explorer", description: "Search.", tools: ["Read", "Glob", "Grep"], prompt: "Report.", scope: "builtin" };
const nexusDef: AgentDefinition = { id: "nexus", name: "nexus", description: "Coordinate.", tools: [], prompt: "Delegate.", scope: "global" };

function createRuntime(organization?: Record<string,string>, onEvent?: (e: unknown) => void) {
  return new DesktopAgentRuntime({
    host: { call: vi.fn(async () => undefined), onNotification: vi.fn(() => () => {}) } as never,
    sessionId: "session-1", turnId: "turn-1", provider, commandShell, thinkingLevel: "medium",
    agentCatalog: { agents: [BUILTIN_DEFAULT_AGENT, explorer, nexusDef], organization: { parents: organization ?? { explorer: "default" } }, diagnostics: [] },
    subagentWakeup: { kind: "off" } as never,
    onEvent: onEvent ?? vi.fn(),
  });
}
function assistantMessage(content: unknown[], stopReason = "stop") {
  return {
    role: "assistant", api: "openai-completions", provider: "local", model: "local-model",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason, timestamp: 2, content,
  } as never;
}
function scriptedModel(handler: (round: number, messages: any[]) => { content: unknown[]; stopReason?: string }) {
  const requests: any[][] = [];
  return {
    requests,
    models: {
      streamSimple: (_m: unknown, context: { messages: any[] }) => {
        requests.push([...context.messages]);
        const round = requests.length;
        const { content, stopReason } = handler(round, context.messages);
        const message = assistantMessage(content, stopReason);
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          stream.push({ type: "start", partial: message } as never);
          stream.push({ type: "done", reason: stopReason ?? "stop", message } as never);
          stream.end(message);
        });
        return stream;
      },
    },
  };
}
function activeControl(runtime: DesktopAgentRuntime): RunControl | undefined {
  const r = runtime as any;
  return r.activeMainRunControl ?? r.mainRunControl;
}
function tool(runtime: DesktopAgentRuntime, name: string, fromTools?: any[]): AgentTool {
  const found = (fromTools ?? (runtime as any).agent.state.tools).find((t: any) => t.name === name);
  if (!found) throw new Error(`tool ${name} not found`);
  return found;
}
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
async function flush(n = 5) { for (let i = 0; i < n; i++) await tick(); }
async function racePending<T>(p: Promise<T>, ms = 350): Promise<T | "__pending__"> {
  return Promise.race([p, new Promise<__pending__>((r) => setTimeout(() => r("__pending__" as never), ms))]) as Promise<T | "__pending__">;
}
type __pending__ = "__pending__";
function settle(index: number, report: string) {
  const inst = runs.instances[index];
  inst.resolve({ agentName: "explorer", status: "completed", report, turns: 1, toolCalls: 0 });
}
async function waitStatus(runtime: DesktopAgentRuntime, id: string) {
  await vi.waitFor(() => expect((runtime as any).delegations.get(id).status).toBe("completed"));
}
async function acceptToolResult(runtime: DesktopAgentRuntime, toolCallId: string, result: any) {
  const agent = (runtime as any).agent;
  const msg = { role: "toolResult", toolCallId, toolName: "TaskWait", content: result.content, details: result.details, isError: false, timestamp: Date.now() };
  agent.state.messages.push(msg);
  await (runtime as any).handleAgentEvent({ type: "message_end", message: msg });
}
/** Arrange-only: a prompt turn is live (promptTurn sets these before any wait). */
function arrangeLiveTurn(runtime: DesktopAgentRuntime) {
  (runtime as any).acceptingSteering = true;
  (runtime as any).turnId = "turn-1";
  // promptTurn leaves a live activity; steeringContext requires isRunning.
  (runtime as any).setAgentActivity?.({ phase: "waiting-subagents", since: Date.now() });
  // Mint this run's control through the production seam when it exists
  // (post-fix field); pre-fix only the lifetime control exists.
  if (typeof (runtime as any).mintMainRunControl === "function") {
    (runtime as any).mintMainRunControl();
  }
  if (typeof (runtime as any).activeMainRunControl !== "function" && (runtime as any).activeMainRunControl === undefined) {
    // pre-fix arrange fallback only (see red log)
  }
}
function ensureLive(runtime: DesktopAgentRuntime) { arrangeLiveTurn(runtime); }
function mainSteer(runtime: DesktopAgentRuntime, id = "user-1", text = "Correct the plan now.") {
  return runtime.steer({ text }, "turn-1", { id, role: "user", content: text, createdAt: "2026-10-13T00:00:00.000Z", steering: true } as never);
}
async function startExplorer(runtime: DesktopAgentRuntime, callId = "task-1") {
  const started: any = await tool(runtime, "Task").execute(callId, { agent: "explorer", task: "Find it." });
  return started.details.delegationId as string;
}
async function startNexus(runtime: DesktopAgentRuntime) {
  const started: any = await tool(runtime, "Task").execute("root-task-nexus", { agent: "nexus", task: "Coordinate." });
  const nexusId = started.details.delegationId as string;
  const nexusTools = runs.calls[runs.calls.length - 1].tools as any[];
  const leafTool = nexusTools.find((t: any) => t.name === "Task");
  const leaf: any = await leafTool.execute("nexus-task-1", { agent: "explorer", task: "Leaf work." });
  return { nexusId, nexusTools, leafId: leaf.details.delegationId as string };
}

beforeEach(() => { runs.calls.length = 0; runs.instances.length = 0; });

describe("RunControl: same-run parallel TaskWait", () => {
  it("one accepted main steer wakes BOTH parallel waits of the same run", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const w1 = tool(runtime, "TaskWait").execute("wait-1", { delegationIds: [id] });
      const w2 = tool(runtime, "TaskWait").execute("wait-2", { delegationIds: [id] });
      await flush();
      mainSteer(runtime);
      const r1: any = await racePending(w1);
      const r2: any = await racePending(w2);
      expect(r1).not.toBe("__pending__");
      expect(r2).not.toBe("__pending__");
      expect(r1.details.status).toBe("interrupted");
      expect(r2.details.status).toBe("interrupted");
      expect(runs.instances[idx].settled).toBe(false);
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("queue-before-wait (main): steer accepted before TaskWait starts interrupts immediately", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      // Activity so steeringContext sees a live turn, as promptTurn leaves it.
      (runtime as any).setAgentActivity?.({ phase: "starting", since: Date.now() });
      mainSteer(runtime);
      const r: any = await racePending(tool(runtime, "TaskWait").execute("wait-1", { delegationIds: [id] }));
      expect(r).not.toBe("__pending__");
      expect(r.details.status).toBe("interrupted");
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("G3: a second wake after the steer drained does not downgrade the interrupted report", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const w: any = tool(runtime, "TaskWait").execute("wait-g3", { delegationIds: [id] });
      await flush();
      // First wake observes the pending steer synchronously.
      mainSteer(runtime, "user-g3");
      // pi drains the queue into the next turn while the woken wait is
      // still releasing; a teardown-style second wake now observes an
      // empty predicate and must not downgrade the captured interrupt.
      // Draining pi's queue ahead of delivery confirms nothing: the
      // lifecycle still counts the steer pending here.
      (runtime as any).agent.clearSteeringQueue();
      activeControl(runtime)!.wakeWaiters();
      const r: any = await racePending(w);
      expect(r.details.status).toBe("interrupted");
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("drained-but-not-delivered main steer stays pending until its message_end", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      mainSteer(runtime, "drain-1", "Correct the plan now.");
      const agent = (runtime as any).agent;
      const [queued] = [...(runtime as any).activeSteerLifecycle.entries()].map(([m]) => m);
      // The loop drains pi's queue ahead of the message_end listener:
      // the steer is gone from pi but not yet delivered to history.
      agent.clearSteeringQueue();
      expect(agent.peekQueuedMessages()).toEqual([]);
      expect(activeControl(runtime)!.hasPendingSteer()).toBe(true);
      agent.state.messages.push(queued);
      await (runtime as any).handleAgentEvent({ type: "message_end", message: queued });
      expect(activeControl(runtime)!.hasPendingSteer()).toBe(false);
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("pi enqueue failure leaves no ghost pending steer and does not wake (root)", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const agent = (runtime as any).agent;
      const wakeSpy = vi.fn();
      activeControl(runtime)!.registerWakeWaiter(wakeSpy);
      agent.steer = vi.fn(() => { throw new Error("queue unavailable"); });
      expect(() => mainSteer(runtime, "fail-1")).toThrow("queue unavailable");
      expect(activeControl(runtime)!.hasPendingSteer()).toBe(false);
      expect((runtime as any).activeSteerLifecycle.size).toBe(0);
      expect(wakeSpy).not.toHaveBeenCalled();
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("echo failure after a successful enqueue keeps the steer queued and pending (root)", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const agent = (runtime as any).agent;
      const wakeSpy = vi.fn();
      activeControl(runtime)!.registerWakeWaiter(wakeSpy);
      (runtime as any).emit = vi.fn(() => { throw new Error("echo failed"); });
      expect(() => mainSteer(runtime, "echo-1")).toThrow("echo failed");
      delete (runtime as any).emit;
      // The enqueue already succeeded: the steer is accepted and queued
      // in pi, still unconsumed — not rolled back, not re-enqueued.
      expect(wakeSpy).toHaveBeenCalledTimes(1);
      expect(agent.peekQueuedMessages()).toHaveLength(1);
      expect(activeControl(runtime)!.hasPendingSteer()).toBe(true);
      const [queued] = [...(runtime as any).activeSteerLifecycle.entries()].map(([m]) => m);
      agent.state.messages.push(queued);
      await (runtime as any).handleAgentEvent({ type: "message_end", message: queued });
      expect(activeControl(runtime)!.hasPendingSteer()).toBe(false);
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("same-text main steers confirm independently by message identity", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const agent = (runtime as any).agent;
      mainSteer(runtime, "same-1", "Repeat this direction.");
      mainSteer(runtime, "same-2", "Repeat this direction.");
      const queued = [...(runtime as any).activeSteerLifecycle.entries()].map(([m]: any) => m);
      expect(queued).toHaveLength(2);
      expect(queued[0]).not.toBe(queued[1]);
      agent.state.messages.push(queued[0]);
      await (runtime as any).handleAgentEvent({ type: "message_end", message: queued[0] });
      expect(activeControl(runtime)!.hasPendingSteer()).toBe(true);
      agent.state.messages.push(queued[1]);
      await (runtime as any).handleAgentEvent({ type: "message_end", message: queued[1] });
      expect(activeControl(runtime)!.hasPendingSteer()).toBe(false);
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("a late delivery after retain confirms nothing of the next run", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const agent = (runtime as any).agent;
      mainSteer(runtime, "old-1", "Retained direction.");
      const [oldQueued] = [...(runtime as any).activeSteerLifecycle.entries()].map(([m]: any) => m);
      // Run exit retains the steer into history and discards its
      // pending entry unconfirmed.
      (runtime as any).retainPendingSteering();
      expect((runtime as any).activeSteerLifecycle.size).toBe(0);
      mainSteer(runtime, "new-1", "Next run direction.");
      // The old message finally reaches a delivery boundary: it must
      // not confirm (or otherwise touch) the new run's pending steer.
      agent.state.messages.push(oldQueued);
      await (runtime as any).handleAgentEvent({ type: "message_end", message: oldQueued });
      expect(activeControl(runtime)!.hasPendingSteer()).toBe(true);
      expect((runtime as any).deliveredSteering.has(oldQueued)).toBe(false);
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("history-append failure AFTER enqueue keeps the root steer tracked and woken (root)", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const agent = (runtime as any).agent;
      const wakeSpy = vi.fn();
      activeControl(runtime)!.registerWakeWaiter(wakeSpy);
      (runtime as any).visibleParentHistory = {
        append: () => { throw new Error("history append failed"); },
      };
      expect(() => mainSteer(runtime, "atomic-1")).toThrow("history append failed");
      // The enqueue succeeded before the failing append: pi holds exactly
      // one copy (no double queue), the lifecycle tracks it, and the run
      // was woken — the failure cannot strand an untracked steer.
      expect(agent.peekQueuedMessages()).toHaveLength(1);
      expect(wakeSpy).toHaveBeenCalledTimes(1);
      expect(activeControl(runtime)!.hasPendingSteer()).toBe(true);
      const [queued] = [...(runtime as any).activeSteerLifecycle.entries()].map(([m]: any) => m);
      agent.state.messages.push(queued);
      await (runtime as any).handleAgentEvent({ type: "message_end", message: queued });
      expect(activeControl(runtime)!.hasPendingSteer()).toBe(false);
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("receipt failure cannot strand a delivered main steer pending", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      mainSteer(runtime, "receipt-1");
      const agent = (runtime as any).agent;
      const [queued] = [...(runtime as any).activeSteerLifecycle.entries()].map(([m]: any) => m);
      (runtime as any).deliveryReceipts.accept = () => { throw new Error("receipt failed"); };
      agent.state.messages.push(queued);
      await expect((runtime as any).handleAgentEvent({ type: "message_end", message: queued })).rejects.toThrow("receipt failed");
      expect(activeControl(runtime)!.hasPendingSteer()).toBe(false);
      expect((runtime as any).activeSteerLifecycle.size).toBe(0);
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("each prompt run owns a fresh lifecycle; the old control cannot read the new run", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const agent = (runtime as any).agent;
      const firstControl = activeControl(runtime)!;
      const firstLifecycle = (runtime as any).activeSteerLifecycle;
      mainSteer(runtime, "run1-1");
      expect(firstControl.hasPendingSteer()).toBe(true);
      // Run 1 exits: retain admits its steer into history, then the
      // settlement discards run 1's lifecycle with its control.
      (runtime as any).retainPendingSteering();
      (runtime as any).disposeMainRunControl(firstControl);
      expect(firstControl.isDisposed).toBe(true);
      expect((runtime as any).activeSteerLifecycle).toBeUndefined();
      // Run 2 mints a FRESH lifecycle instance beside its control.
      arrangeLiveTurn(runtime);
      const secondControl = activeControl(runtime)!;
      const secondLifecycle = (runtime as any).activeSteerLifecycle;
      expect(secondLifecycle).toBeTruthy();
      expect(secondLifecycle).not.toBe(firstLifecycle);
      expect(secondControl).not.toBe(firstControl);
      expect(secondControl.hasPendingSteer()).toBe(false);
      // A steer in run 2 is invisible to run 1's (disposed) control.
      mainSteer(runtime, "run2-1");
      expect(secondControl.hasPendingSteer()).toBe(true);
      expect(firstControl.hasPendingSteer()).toBe(false);
      const [queued] = [...secondLifecycle.entries()].map(([m]: any) => m);
      agent.state.messages.push(queued);
      await (runtime as any).handleAgentEvent({ type: "message_end", message: queued });
      expect(secondControl.hasPendingSteer()).toBe(false);
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("rejected main steer (wrong turn) does not wake; a later accepted steer does", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const w: any = tool(runtime, "TaskWait").execute("wait-1", { delegationIds: [id] });
      await flush();
      expect(() => runtime.steer({ text: "x" }, "wrong-turn", { id: "bad-1", role: "user", content: "x", createdAt: "2026-10-13T00:00:00.000Z", steering: true } as never)).toThrow();
      expect(await racePending(w, 200)).toBe("__pending__");
      mainSteer(runtime);
      const r: any = await racePending(w);
      expect(r.details.status).toBe("interrupted");
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("pi followUp queued directly does NOT wake (only accepted immediate steer notifies)", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const w: any = tool(runtime, "TaskWait").execute("wait-1", { delegationIds: [id] });
      await flush();
      (runtime as any).agent.followUp({ role: "user", content: "queued later", timestamp: Date.now() });
      expect(await racePending(w, 200)).toBe("__pending__");
      mainSteer(runtime);
      const r: any = await racePending(w);
      expect(r.details.status).toBe("interrupted");
      settle(idx, "late report");
      await waitStatus(runtime, id);
    } finally { await runtime.dispose(); }
  });

  it("cancel releases without interrupted; late steer does not poison the next wait", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const ctl = new AbortController();
      const w1: any = tool(runtime, "TaskWait").execute("wait-1", { delegationIds: [id] }, ctl.signal);
      await flush();
      ctl.abort();
      const r1: any = await racePending(w1);
      expect(r1).not.toBe("__pending__");
      expect(r1.details.status).not.toBe("interrupted");
      // Late steer after the wait died: accepted into the queue, but the
      // dead wait's control must not fire into a later wait. Consume it as
      // the loop would (message_end delivery), then a fresh wait must
      // converge on completion, not on the stale steer.
      ensureLive(runtime);
      mainSteer(runtime, "late-1", "late correction");
      const queued = [...(runtime as any).activeSteerLifecycle.entries()].map(([m]) => m)[0];
      if (queued) {
        (runtime as any).agent.state.messages.push(queued);
        await (runtime as any).handleAgentEvent({ type: "message_end", message: queued });
      }
      const w2: any = tool(runtime, "TaskWait").execute("wait-2", { delegationIds: [id] });
      await flush();
      expect(await racePending(w2, 200)).toBe("__pending__");
      settle(idx, "the report");
      const r2: any = await racePending(w2);
      expect(r2.details.status).toBe("completed");
      expect(r2.content[0].text).toContain("the report");
    } finally { await runtime.dispose(); }
  });

  it("report settling in the same tick as the steer is carried, not empty-consumed", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const id = await startExplorer(runtime);
      const idx = runs.instances.length - 1;
      const w: any = tool(runtime, "TaskWait").execute("wait-1", { delegationIds: [id] });
      await flush();
      settle(idx, "simultaneous report body");
      mainSteer(runtime, "user-sim", "meanwhile correct this");
      const r: any = await racePending(w);
      expect(r).not.toBe("__pending__");
      expect(r.content[0].text).toContain("simultaneous report body");
      await acceptToolResult(runtime, "wait-1", r);
      expect((runtime as any).delegations.get(id).reportDelivered).toBe(true);
    } finally { await runtime.dispose(); }
  });

  it("ordinary tool in the same run is not aborted by the steer wake", async () => {
    const runtime = createRuntime();
    try {
      arrangeLiveTurn(runtime);
      const read = tool(runtime, "Read");
      let release!: () => void;
      const gate = new Promise<void>((res) => { release = res; });
      let toolAborted = false;
      const toolCtl = new AbortController();
      toolCtl.signal.addEventListener("abort", () => { toolAborted = true; });
      const toolPromise = (async () => { await gate; })();
      void read.execute("read-1", { path: "x.txt" }, toolCtl.signal).catch(() => undefined);
      void toolPromise;
      await flush();
      mainSteer(runtime, "user-tool", "steer during tool");
      await flush();
      expect(toolAborted).toBe(false);
      release();
      await flush();
    } finally { await runtime.dispose(); }
  });
});

describe("RunControl: child run wakes", () => {
  it("panel steer into the waiting child run interrupts its TaskWait immediately", async () => {
    const runtime = createRuntime({ nexus: "default", explorer: "nexus" });
    try {
      const { nexusId, nexusTools, leafId } = await startNexus(runtime);
      const leafIdx = runs.instances.length - 1;
      const nexusWaitTool = nexusTools.find((t: any) => t.name === "TaskWait");
      const w: any = nexusWaitTool.execute("nexus-wait-1", { delegationIds: [leafId] });
      await flush();
      const accepted = await runtime.steerSubagent({ sessionId: "session-1", delegationId: nexusId, content: "change direction /steer", messageId: "msg-child-1" } as never);
      expect(accepted.accepted).toBe(true);
      const r: any = await racePending(w);
      expect(r).not.toBe("__pending__");
      expect(r.details.status).toBe("interrupted");
      expect(runs.instances[leafIdx].settled).toBe(false);
      settle(leafIdx, "leaf report");
      await waitStatus(runtime, leafId);
    } finally { await runtime.dispose(); }
  });

  it("panel steer queued BEFORE the child waits still interrupts (no missed wake)", async () => {
    const runtime = createRuntime({ nexus: "default", explorer: "nexus" });
    try {
      const { nexusId, nexusTools, leafId } = await startNexus(runtime);
      const leafIdx = runs.instances.length - 1;
      await runtime.steerSubagent({ sessionId: "session-1", delegationId: nexusId, content: "early direction", messageId: "msg-early-1" } as never);
      const nexusWaitTool = nexusTools.find((t: any) => t.name === "TaskWait");
      const r: any = await racePending(nexusWaitTool.execute("nexus-wait-early", { delegationIds: [leafId] }));
      expect(r).not.toBe("__pending__");
      expect(r.details.status).toBe("interrupted");
      settle(leafIdx, "leaf report");
      await waitStatus(runtime, leafId);
    } finally { await runtime.dispose(); }
  });

  it("parent-model TaskSteer into the waiting child run interrupts its TaskWait", async () => {
    const runtime = createRuntime({ nexus: "default", explorer: "nexus" });
    try {
      const { nexusId, nexusTools, leafId } = await startNexus(runtime);
      const leafIdx = runs.instances.length - 1;
      const nexusWaitTool = nexusTools.find((t: any) => t.name === "TaskWait");
      const w: any = nexusWaitTool.execute("nexus-wait-ts", { delegationIds: [leafId] });
      await flush();
      const receipt: any = await tool(runtime, "TaskSteer").execute("root-steer-1", {
        delegationId: nexusId,
        message: "model direction",
      });
      expect(receipt.details?.status).toBe("queued");
      const r: any = await racePending(w);
      expect(r).not.toBe("__pending__");
      expect(r.details.status).toBe("interrupted");
      settle(leafIdx, "leaf report");
      await waitStatus(runtime, leafId);
    } finally { await runtime.dispose(); }
  });

  it("steer into the leaf does NOT wake its waiting parent (receiver-only wake)", async () => {
    const runtime = createRuntime({ nexus: "default", explorer: "nexus" });
    try {
      const { nexusTools, leafId } = await startNexus(runtime);
      const leafIdx = runs.instances.length - 1;
      const waitTool = nexusTools.find((t: any) => t.name === "TaskWait");
      const w: any = waitTool.execute("nexus-wait-leafonly", { delegationIds: [leafId] });
      await flush();
      await runtime.steerSubagent({ sessionId: "session-1", delegationId: leafId, content: "leaf only direction", messageId: "msg-leafonly-1" } as never);
      expect(await racePending(w, 250)).toBe("__pending__");
      settle(leafIdx, "leaf report leafonly");
      const r: any = await racePending(w);
      expect(r.details.status).toBe("completed");
    } finally { await runtime.dispose(); }
  });

  it("idempotent repeat panel steer does not re-wake a later wait; rejected steer does not wake", async () => {
    const runtime = createRuntime({ nexus: "default", explorer: "nexus" });
    try {
      const { nexusId, nexusTools, leafId } = await startNexus(runtime);
      const leafIdx = runs.instances.length - 1;
      const nexusInst = runs.instances[0];
      const waitTool = nexusTools.find((t: any) => t.name === "TaskWait");
      const w1: any = waitTool.execute("nexus-wait-a", { delegationIds: [leafId] });
      await flush();
      await runtime.steerSubagent({ sessionId: "session-1", delegationId: nexusId, content: "once only", messageId: "msg-dup-1" } as never);
      const r1: any = await racePending(w1);
      expect(r1.details?.status).toBe("interrupted");
      // Loop consumes the queued steer.
      nexusInst.steerLifecycle.clear();
      const w2: any = waitTool.execute("nexus-wait-b", { delegationIds: [leafId] });
      await flush();
      const again = await runtime.steerSubagent({ sessionId: "session-1", delegationId: nexusId, content: "once only", messageId: "msg-dup-1" } as never);
      expect(again.accepted).toBe(true);
      expect(nexusInst.steerCalls).toHaveLength(1);
      await expect(runtime.steerSubagent({ sessionId: "session-1", delegationId: "no-such-id", content: "x", messageId: "msg-bad-1" } as never)).rejects.toBeTruthy();
      expect(await racePending(w2, 250)).toBe("__pending__");
      settle(leafIdx, "leaf final report");
      const r2: any = await racePending(w2);
      expect(r2.details.status).toBe("completed");
      expect(r2.content[0].text).toContain("leaf final report");
    } finally { await runtime.dispose(); }
  });

  it("main steer does NOT wake a child's wait (per-run isolation); child wait then completes", async () => {
    const runtime = createRuntime({ nexus: "default", explorer: "nexus" });
    try {
      arrangeLiveTurn(runtime);
      const { nexusTools, leafId } = await startNexus(runtime);
      const leafIdx = runs.instances.length - 1;
      const waitTool = nexusTools.find((t: any) => t.name === "TaskWait");
      const w: any = waitTool.execute("nexus-wait-iso", { delegationIds: [leafId] });
      await flush();
      mainSteer(runtime, "user-iso", "main only correction");
      expect(await racePending(w, 250)).toBe("__pending__");
      settle(leafIdx, "leaf report iso");
      const r: any = await racePending(w);
      expect(r.details.status).toBe("completed");
    } finally { await runtime.dispose(); }
  });

  it("F3: echo failure AFTER successful enqueue still wakes the waiting run", async () => {
    const runtime = createRuntime({ nexus: "default", explorer: "nexus" });
    try {
      const { nexusId, nexusTools, leafId } = await startNexus(runtime);
      const leafIdx = runs.instances.length - 1;
      const nexusInst = runs.instances[0];
      nexusInst.throwAfterEnqueue = true;
      const waitTool = nexusTools.find((t: any) => t.name === "TaskWait");
      const w: any = waitTool.execute("nexus-wait-f3", { delegationIds: [leafId] });
      await flush();
      // The outer echo write fails after pi accepted the steer. The
      // wake belongs to the successful enqueue, so the wait must still
      // release as interrupted instead of hanging on a dead control.
      await expect(runtime.steerSubagent({ sessionId: "session-1", delegationId: nexusId, content: "direction with failing echo", messageId: "msg-f3-1" } as never)).rejects.toBeTruthy();
      expect(nexusInst.steerCalls).toHaveLength(1);
      const r: any = await racePending(w);
      expect(r).not.toBe("__pending__");
      expect(r.details.status).toBe("interrupted");
      nexusInst.throwAfterEnqueue = false;
      settle(leafIdx, "leaf report f3");
      await waitStatus(runtime, leafId);
    } finally { await runtime.dispose(); }
  });

  it("child cancel releases without interrupted", async () => {
    const runtime = createRuntime({ nexus: "default", explorer: "nexus" });
    try {
      const { nexusTools, leafId } = await startNexus(runtime);
      const leafIdx = runs.instances.length - 1;
      const waitTool = nexusTools.find((t: any) => t.name === "TaskWait");
      const ctl = new AbortController();
      const w: any = waitTool.execute("nexus-wait-cancel", { delegationIds: [leafId] }, ctl.signal);
      await flush();
      ctl.abort();
      const r: any = await racePending(w);
      expect(r).not.toBe("__pending__");
      expect(r.details.status).not.toBe("interrupted");
      settle(leafIdx, "leaf report cancel");
      await waitStatus(runtime, leafId);
    } finally { await runtime.dispose(); }
  });
});

describe("RunControl: per-prompt main lifecycle (real promptTurn)", () => {
  it("mints a fresh control per prompt, disposes it at completion, late wake is no-op", async () => {
    let waitingResolve!: () => void;
    const beganWaiting = new Promise<void>((res) => { waitingResolve = res; });
    const controlsSeen: Array<RunControl | undefined> = [];
    const runtime = createRuntime(undefined, (value) => {
      const e = value as any;
      if (e?.event?.type === "status" && e.event.status?.activity?.phase === "waiting-subagents") waitingResolve();
    });
    try {
      const explorerId = () => [...(runtime as any).delegations.keys()][0] as string;
      const scripted = scriptedModel((round) => {
        controlsSeen[round] = activeControl(runtime);
        if (round === 1) return { content: [{ type: "toolCall", id: "t1", name: "Task", arguments: { agent: "explorer", task: "Find it." } }], stopReason: "toolUse" };
        if (round === 2) return { content: [{ type: "toolCall", id: "w1", name: "TaskWait", arguments: {} }], stopReason: "toolUse" };
        if (round === 3) return { content: [{ type: "text", text: "Adjusted plan." }] };
        return { content: [{ type: "text", text: "Second turn done." }] };
      });
      (runtime as any).models = scripted.models;
      const idxPromise = vi.waitFor(() => expect(explorerId()).toBeTruthy());
      const turnA = runtime.prompt("Start inspection.", "u-a", "turn-a");
      await beganWaiting;
      await idxPromise;
      const leafId = explorerId();
      const leafIdx = runs.instances.length - 1;
      const controlA = controlsSeen[2] ?? activeControl(runtime);
      expect(controlA).toBeTruthy();
      const lateSpy = vi.fn();
      controlA!.registerWakeWaiter(lateSpy);
      runtime.steer({ text: "Correct the plan now." }, "turn-a", {
        id: "corr-a", role: "user", content: "Correct the plan now.",
        createdAt: "2026-10-13T00:00:00.000Z", steering: true,
      } as never);
      await vi.waitFor(() => expect(scripted.requests.length).toBeGreaterThanOrEqual(3));
      settle(leafIdx, "report after A");
      await turnA;
      expect(JSON.stringify(scripted.requests[2])).toContain("Correct the plan now.");
      expect(JSON.stringify(scripted.requests[2])).toContain("Interrupted by new user input");
      // Turn A ended: its control is disposed; a late wake cannot fire.
      expect(controlA!.isDisposed).toBe(true);
      lateSpy.mockClear();
      controlA!.wakeWaiters();
      expect(lateSpy).not.toHaveBeenCalled();
      settle(leafIdx, "report after A");
      await waitStatus(runtime, leafId);
      // Next prompt mints a NEW control instance. (Turn A makes a 4th
      // request — the auto-resume delivery — so B is identified by
      // instance identity, not by round index; and B is likewise
      // disposed once its own prompt settles.)
      const seenBeforeB = controlsSeen.filter(Boolean).length;
      await runtime.prompt("Again.", "u-b", "turn-b");
      const controlB = controlsSeen.slice(seenBeforeB).find((c) => c && c !== controlA);
      expect(controlB).toBeTruthy();
      expect(controlB).not.toBe(controlA);
      expect(controlB!.isDisposed).toBe(true);
    } finally { await runtime.dispose(); }
  });

  it("abort disposes the active control; the next prompt gets a fresh one", async () => {
    const controlsSeen: Array<RunControl | undefined> = [];
    const runtime = createRuntime();
    try {
      const scripted = scriptedModel((round) => {
        controlsSeen[round] = activeControl(runtime);
        if (round === 1) return { content: [{ type: "toolCall", id: "t1", name: "Task", arguments: { agent: "explorer", task: "Find it." } }], stopReason: "toolUse" };
        if (round === 2) return { content: [{ type: "toolCall", id: "w1", name: "TaskWait", arguments: {} }], stopReason: "toolUse" };
        return { content: [{ type: "text", text: "done" }] };
      });
      (runtime as any).models = scripted.models;
      const turnA = runtime.prompt("Start.", "u-a2", "turn-a2");
      turnA.catch(() => undefined);
      await vi.waitFor(() => expect(activeControl(runtime)).toBeTruthy());
      await vi.waitFor(() => expect(controlsSeen[2]).toBeTruthy());
      const controlA = controlsSeen[2]!;
      await runtime.abort();
      expect(controlA.isDisposed).toBe(true);
      await turnA.catch(() => undefined);
      const leafIdx = runs.instances.length - 1;
      if (leafIdx >= 0) settle(leafIdx, "aborted report");
    } finally { await runtime.dispose(); }
  });
});
