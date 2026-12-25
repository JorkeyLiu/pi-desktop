import { describe, expect, it, vi, beforeEach } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import { DesktopAgentRuntime } from "./runtime.js";
import type { RuntimeProviderConfig } from "./runtime.js";
import type {
  CommandShellOption,
  AgentDefinition,
} from "@pi-desktop/shared";
import { BUILTIN_DEFAULT_AGENT } from "@pi-desktop/shared";

/**
 * Program delegation routing: TaskWait -> idle share one coordinator time
 * checkpoint; TaskList answers the current delegation snapshot at once and
 * never waits; idle resumes via the same coordinator with an any/min1 query;
 * delivery marks only actually-included settled records; detached user runs
 * never list/deliver.
 */
const subagentRuns = vi.hoisted(() => ({
  calls: [] as any[],
  result: undefined as any,
  deferred: false,
  instances: [] as Array<{ resolve: (r: unknown) => void; settled: boolean }>,
  resolveRun: undefined as ((result: unknown) => void) | undefined,
}));
vi.mock("./subagent.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent.js")>();
  return {
    ...actual,
    SubagentRun: class {
      private signal?: AbortSignal;
      constructor(options: unknown) {
        subagentRuns.calls.push(options);
        this.signal = (options as { signal?: AbortSignal }).signal;
      }
      progress() {
        return { toolCalls: 0, turns: 0 };
      }
      isSettled() {
        return false;
      }
      run() {
        if (subagentRuns.deferred) {
          return new Promise((resolve) => {
            const instance = { resolve, settled: false };
            subagentRuns.instances.push(instance);
            subagentRuns.resolveRun = (result: unknown) => {
              const next = subagentRuns.instances.find((entry) => !entry.settled);
              if (next) {
                next.settled = true;
                next.resolve(result);
              }
            };
            this.signal?.addEventListener(
              "abort",
              () => {
                if (instance.settled) return;
                instance.settled = true;
                resolve({
                  agentName: "explorer",
                  status: "aborted",
                  report: "The delegated task was aborted.",
                  turns: 0,
                  toolCalls: 0,
                });
              },
              { once: true },
            );
          });
        }
        return Promise.resolve(
          subagentRuns.result ?? {
            agentName: "explorer",
            status: "completed",
            report: "done",
            turns: 1,
            toolCalls: 0,
          },
        );
      }
    },
  };
});

const provider: RuntimeProviderConfig = {
  id: "local",
  name: "Local",
  baseUrl: "http://127.0.0.1:11434/v1",
  modelId: "local-model",
  apiKey: "",
  authKind: "none",
  supportsReasoning: true,
  supportedThinkingLevels: ["off", "low", "medium", "high"],
  modelConfig: {
    source: "generic",
    name: "Local Catalog Model",
    baseUrl: "https://catalog.invalid/v1",
    reasoning: true,
    thinkingLevelMap: { minimal: null, xhigh: null, max: null },
    input: ["text", "image"],
    cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    contextWindow: 256_000,
    maxTokens: 32_000,
  },
};

const commandShell: CommandShellOption = {
  id: "bash",
  label: "Bash",
  dialect: "posix",
  available: true,
  isDefault: true,
};

const explorer: AgentDefinition = {
  id: "explorer",
  name: "explorer",
  description: "Search the workspace and report findings.",
  tools: ["Read", "Glob", "Grep"],
  prompt: "Report file paths and line numbers.",
  scope: "builtin",
};

function createRuntime(overrides: { subagentWakeup?: unknown } = {}) {
  const runtime = new DesktopAgentRuntime({
    host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
    sessionId: "session-1",
    turnId: "parent-turn",
    provider,
    commandShell,
    thinkingLevel: "medium",
    agentCatalog: { agents: [BUILTIN_DEFAULT_AGENT, explorer], organization: { parents: { explorer: "default" } }, diagnostics: [] },
    ...(overrides.subagentWakeup !== undefined
      ? { subagentWakeup: overrides.subagentWakeup as never }
      : {}),
    onEvent: vi.fn(),
  });
  // Fixture arrange: legal active-run state (minted main RunControl)
  // for the direct idle-resume drive below.
  (runtime as any).mintMainRunControl();
  return runtime;
}

function taskTool(runtime: DesktopAgentRuntime): AgentTool {
  return (runtime as any).agent.state.tools.find((tool: any) => tool.name === "Task");
}

function waitTool(runtime: DesktopAgentRuntime): AgentTool {
  return (runtime as any).agent.state.tools.find((tool: any) => tool.name === "TaskWait");
}

function listTool(runtime: DesktopAgentRuntime): AgentTool {
  return (runtime as any).agent.state.tools.find((tool: any) => tool.name === "TaskList");
}

function stopTool(runtime: DesktopAgentRuntime): AgentTool {
  return (runtime as any).agent.state.tools.find((tool: any) => tool.name === "TaskStop");
}

async function settleStatus(runtime: DesktopAgentRuntime, delegationId: string) {
  await vi.waitFor(() => {
    expect((runtime as any).delegations.get(delegationId).status).toBe("completed");
  });
}

function completedResult(report: string) {
  return { agentName: "explorer", status: "completed", report, turns: 1, toolCalls: 1 };
}

/**
 * pi-agent-core's acceptance step for a stubbed parent prompt: push the
 * caller's message into `state.messages`, then run `message_end` listeners.
 * A delegation report batch is delivered there, never at prompt-call time.
 */
async function acceptAcceptedMessage(runtime: DesktopAgentRuntime, message: unknown) {
  const agent = (runtime as any).agent;
  agent.state.messages.push(message);
  await (runtime as any).handleAgentEvent({ type: "message_end", message });
}

function stubAcceptedPrompt(runtime: DesktopAgentRuntime, prompts: string[]) {
  const prompt = vi.fn(async (text: string) => {
    prompts.push(text);
    await acceptAcceptedMessage(runtime, {
      role: "user",
      content: [{ type: "text", text }],
      timestamp: Date.now(),
    });
  });
  const agent = (runtime as any).agent;
  agent.prompt = prompt;
  agent.waitForIdle = vi.fn(async () => undefined);
  return prompt;
}

/** Accept one `TaskWait` result as history, as the loop does after executing it. */
async function acceptTaskWaitResult(
  runtime: DesktopAgentRuntime,
  toolCallId: string,
  result: { content: unknown; details?: unknown },
) {
  await acceptAcceptedMessage(runtime, {
    role: "toolResult",
    toolCallId,
    toolName: "TaskWait",
    content: result.content,
    details: result.details,
    isError: false,
    timestamp: Date.now(),
  });
}

beforeEach(() => {
  subagentRuns.calls.length = 0;
  subagentRuns.instances.length = 0;
  subagentRuns.resolveRun = undefined;
  subagentRuns.result = undefined;
  subagentRuns.deferred = false;
});

describe("program delegation routing", () => {
  it("TaskList answers the current snapshot while a delegate still runs", async () => {
    vi.useFakeTimers();
    const runtime = createRuntime({ subagentWakeup: { kind: "time", value: 900 } });
    (runtime as any).agent.prompt = vi.fn(async () => undefined);
    (runtime as any).agent.waitForIdle = vi.fn(async () => undefined);
    subagentRuns.deferred = true;
    try {
      const first = await taskTool(runtime).execute("task-1", { agent: "explorer", task: "A." });
      const second = await taskTool(runtime).execute("task-2", { agent: "explorer", task: "B." });
      const firstId = (first.details as any).delegationId as string;
      const secondId = (second.details as any).delegationId as string;
      // Looking is one round trip: pending children never turn the read into a
      // program wait, and the query itself moves no clock.
      const listing = listTool(runtime).execute("list-1", {});
      let listSettled = false;
      void listing.then(() => { listSettled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(listSettled).toBe(true);
      const listed = await listing;
      // Full roster in launch order with live progress: the same snapshot the
      // read already returned when nothing was pending.
      expect(listed.details.delegations.map((entry: any) => entry.delegationId)).toEqual([
        firstId,
        secondId,
      ]);
      expect(listed.details.delegations).toMatchObject([
        { status: "running", agent: "explorer" },
        { status: "running", agent: "explorer" },
      ]);
      // A snapshot is not a wait outcome: no lifecycle status, no wake reason.
      expect((listed.details as any).status).toBeUndefined();
      expect((listed.details as any).wakeReason).toBeUndefined();
      const text = (listed.content[0] as { text: string }).text;
      expect(text).toContain("running");
      expect(text).toContain(firstId);
      expect(text).toContain(secondId);
      // The read observes and never stops or consumes the children.
      for (const delegationId of [firstId, secondId]) {
        expect((runtime as any).delegations.get(delegationId).status).toBe("running");
        expect((runtime as any).delegations.get(delegationId).reportDelivered).toBe(false);
      }
      // The same turn can stop what the snapshot named without steering the
      // child, waiting for it to settle, or advancing the clock.
      const stopped = await stopTool(runtime).execute("stop-1", {
        delegationIds: [firstId],
      });
      expect(
        (stopped.details as any).stopped.map((entry: any) => entry.delegationId),
      ).toEqual([firstId]);
      expect((runtime as any).delegations.get(firstId).status).toBe("stopped");
      const afterStop = await listTool(runtime).execute("list-2", {});
      expect(afterStop.details.delegations).toMatchObject([
        { delegationId: firstId, status: "stopped" },
        { delegationId: secondId, status: "running" },
      ]);
    } finally {
      subagentRuns.deferred = false;
      await runtime.dispose();
      vi.useRealTimers();
    }
  });

  it("repeated TaskList reads neither hold nor move the shared TaskWait checkpoint", async () => {
    vi.useFakeTimers();
    const runtime = createRuntime({ subagentWakeup: { kind: "time", value: 900 } });
    (runtime as any).agent.prompt = vi.fn(async () => undefined);
    (runtime as any).agent.waitForIdle = vi.fn(async () => undefined);
    subagentRuns.deferred = true;
    try {
      const started = await taskTool(runtime).execute("task-1", { agent: "explorer", task: "A." });
      const delegationId = (started.details as any).delegationId as string;
      // Two reads at the same clock, both answered at once.
      await listTool(runtime).execute("list-1", {});
      await listTool(runtime).execute("list-2", {});
      const waiting = waitTool(runtime).execute("wait-1", { delegationIds: [delegationId] });
      let waitSettled = false;
      void waiting.then(() => { waitSettled = true; });
      // The configured 900 s cadence keeps its anchor: the reads neither
      // shortened it nor armed a checkpoint of their own.
      await vi.advanceTimersByTimeAsync(899_000);
      expect(waitSettled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      const woken = await waiting;
      expect(woken.details.status).toBe("wakeup");
      expect(woken.details.wakeReason).toBe("time");
      expect(woken.details.delegations[0].status).toBe("running");
      expect((runtime as any).delegations.get(delegationId).reportDelivered).toBe(false);
    } finally {
      subagentRuns.deferred = false;
      await runtime.dispose();
      vi.useRealTimers();
    }
  });

  it("fast child delivers through idle immediately while its sibling still runs", async () => {
    const runtime = createRuntime({ subagentWakeup: { kind: "off" } });
    const prompts: string[] = [];
    stubAcceptedPrompt(runtime, prompts);
    subagentRuns.deferred = true;
    try {
      const first = await taskTool(runtime).execute("task-1", { agent: "explorer", task: "A." });
      const second = await taskTool(runtime).execute("task-2", { agent: "explorer", task: "B." });
      const firstId = (first.details as any).delegationId as string;
      const secondId = (second.details as any).delegationId as string;
      subagentRuns.resolveRun!(completedResult("fast report src/fast.ts:1"));
      await settleStatus(runtime, firstId);
      // Idle keeps looping while the sibling runs, so observe the first
      // delivery prompt without awaiting full convergence.
      const idle = (runtime as any).resumeAfterDelegations();
      let idleSettled = false;
      void idle.then(() => { idleSettled = true; }, () => { idleSettled = true; });
      await vi.waitFor(() => {
        expect(prompts.length).toBeGreaterThanOrEqual(1);
      });
      expect((runtime as any).delegations.get(firstId).reportDelivered).toBe(true);
      expect((runtime as any).delegations.get(secondId).reportDelivered).toBe(false);
      expect(prompts[0]).toContain("fast report src/fast.ts:1");
      expect(idleSettled).toBe(false);
      await runtime.dispose();
      await idle;
    } finally {
      subagentRuns.deferred = false;
      await runtime.dispose();
    }
  });

  it("omitted settled report stays pending and stays readable through TaskList and TaskWait", async () => {
    const runtime = createRuntime({ subagentWakeup: { kind: "off" } });
    subagentRuns.deferred = true;
    try {
      const first = await taskTool(runtime).execute("task-1", { agent: "explorer", task: "A." });
      const second = await taskTool(runtime).execute("task-2", { agent: "explorer", task: "B." });
      const firstId = (first.details as any).delegationId as string;
      const secondId = (second.details as any).delegationId as string;
      subagentRuns.resolveRun!(completedResult("first report"));
      await settleStatus(runtime, firstId);
      subagentRuns.resolveRun!(completedResult("second report"));
      await settleStatus(runtime, secondId);
      // Wait on the first only: the omitted sibling stays pending.
      const waited = await waitTool(runtime).execute("wait-1", { delegationIds: [firstId] });
      await acceptTaskWaitResult(runtime, "wait-1", waited);
      expect(waited.details.status).toBe("completed");
      expect((runtime as any).delegations.get(firstId).reportDelivered).toBe(true);
      expect((runtime as any).delegations.get(secondId).reportDelivered).toBe(false);
      // The omitted settled report is visible through the ordinary interfaces
      // whichever input started the run: TaskList lists it and TaskWait reads
      // it by id without waking the parent.
      const listed = await listTool(runtime).execute("list-1", {});
      expect(
        (listed.details.delegations as any[]).map((entry) => entry.delegationId),
      ).toContain(secondId);
      const named = await waitTool(runtime).execute("wait-2", { delegationIds: [secondId] });
      expect((named.content[0] as { text: string }).text).toContain("second report");
      expect((named.details as { unknownIds?: string[] }).unknownIds).toBeUndefined();
      expect((runtime as any).delegations.get(secondId).reportDelivered).toBe(false);
    } finally {
      subagentRuns.deferred = false;
      await runtime.dispose();
    }
  });

  it("TaskList with no expected pending stays a cheap snapshot", async () => {
    const runtime = createRuntime({ subagentWakeup: { kind: "off" } });
    subagentRuns.deferred = true;
    try {
      // An empty session reads as an empty roster, answered at once.
      const none = await listTool(runtime).execute("list-0", {});
      expect(none.details.delegations).toEqual([]);
      expect((none.content[0] as { text: string }).text).toBe(
        "No subagents have been started in this session.",
      );
      const started = await taskTool(runtime).execute("task-1", { agent: "explorer", task: "A." });
      const delegationId = (started.details as any).delegationId as string;
      subagentRuns.resolveRun!(completedResult("done src/app.ts:9"));
      await settleStatus(runtime, delegationId);
      const waitedSingle = await waitTool(runtime).execute("wait-1", {
        delegationIds: [delegationId],
      });
      await acceptTaskWaitResult(runtime, "wait-1", waitedSingle);
      expect((runtime as any).delegations.get(delegationId).reportDelivered).toBe(true);
      const listed = await listTool(runtime).execute("list-1", {});
      expect(listed.details.delegations).toHaveLength(1);
      expect(listed.details.status).toBeUndefined();
    } finally {
      subagentRuns.deferred = false;
      await runtime.dispose();
    }
  });
});
