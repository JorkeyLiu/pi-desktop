import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  CommandShellOption,
  AgentDefinition,
  UiMessage,
} from "@pi-desktop/shared";
import { BUILTIN_DEFAULT_AGENT } from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import type { RuntimeProviderConfig } from "./runtime.js";
import {
  MAX_RECOVERED_DELEGATIONS,
  buildRecoveredDelegations,
  mergeDelegationViews,
  type RecoveredDelegation,
} from "./delegation-recovery.js";
import { rebuildChainsFromTranscript } from "./delegation-history.js";

/**
 * Historical TaskList/TaskWait reads: a restart rebuilds a read-only view of
 * the delegations the transcript proves, while live run state stays honest.
 * The delegate loop is replaced by a recorder (as in `taskwait-program.test.ts`);
 * every other export stays real.
 */
const subagentRuns = vi.hoisted(() => ({
  calls: [] as unknown[],
  result: undefined as unknown,
}));

vi.mock("./subagent.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./subagent.js")>();
  return {
    ...actual,
    SubagentRun: class {
      constructor(options: unknown) {
        subagentRuns.calls.push(options);
      }
      progress() {
        return { toolCalls: 0, turns: 0 };
      }
      isSettled() {
        return false;
      }
      run() {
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

const START = 1_700_000_000_000;

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** One persisted `Task` tool row: what a restart can still see of a spawn. */
function taskRow(options: {
  callId: string;
  delegationId: string;
  task?: string;
  status?: string;
  startedAt?: number;
  completedAt?: number;
  turns?: number;
  toolCalls?: number;
  channel?: "parent" | "user";
  steering?: boolean;
  resume?: string;
  parentDelegationId?: string;
  parentChainId?: string;
}): UiMessage {
  const startedAt = options.startedAt ?? START;
  return {
    id: `row-${options.callId}`,
    role: "tool",
    content: "",
    createdAt: iso(startedAt),
    ...(options.completedAt ? { toolCompletedAt: iso(options.completedAt) } : {}),
    toolCallId: options.callId,
    toolName: "Task",
    toolArgs: {
      agent: "explorer",
      task: options.task ?? "Map the parser.",
      ...(options.resume ? { resume: options.resume } : {}),
      ...(options.channel === "user" ? { source: "user" } : {}),
    },
    toolResult: {
      content: [{ type: "text", text: "" }],
      details: {
        delegationId: options.delegationId,
        agent: "explorer",
        status: options.status ?? "completed",
        startedAt,
        ...(options.completedAt ? { completedAt: options.completedAt } : {}),
        turns: options.turns ?? 2,
        toolCalls: options.toolCalls ?? 3,
        modelId: "local-model",
        thinkingLevel: "medium",
        ...(options.parentDelegationId ? { parentDelegationId: options.parentDelegationId } : {}),
        ...(options.parentChainId ? { parentChainId: options.parentChainId } : {}),
      },
    },
    toolStatus: "success",
    ...(options.steering ? { steering: true } : {}),
  };
}

/** One persisted settled `TaskWait` row: the exact batch the parent received. */
function waitRow(options: {
  callId: string;
  delegationId: string;
  report: string;
  status?: string;
  startedAt?: number;
  completedAt?: number;
}): UiMessage {
  const startedAt = options.startedAt ?? START;
  return {
    id: `row-${options.callId}`,
    role: "tool",
    content: "",
    createdAt: iso((options.completedAt ?? startedAt + 1_000) + 1_000),
    toolCallId: options.callId,
    toolName: "TaskWait",
    toolArgs: { delegationIds: [options.delegationId] },
    toolResult: {
      content: [{ type: "text", text: options.report }],
      details: {
        status: "completed",
        delegations: [
          {
            delegationId: options.delegationId,
            agent: "explorer",
            status: options.status ?? "completed",
            startedAt,
            ...(options.completedAt ? { completedAt: options.completedAt } : {}),
            turns: 2,
            toolCalls: 3,
            modelId: "local-model",
            thinkingLevel: "medium",
            report: options.report,
          },
        ],
      },
    },
    toolStatus: "success",
  };
}

/** The delegate's own final assistant row, owned by its `Task` call. */
function childRow(options: {
  id: string;
  callId: string;
  content: string;
  createdAt?: number;
}): UiMessage {
  return {
    id: options.id,
    role: "assistant",
    content: options.content,
    status: "complete",
    createdAt: iso(options.createdAt ?? START + 500),
    parentToolCallId: options.callId,
    agentName: "explorer",
  };
}

function createRuntime(history: UiMessage[] = []): DesktopAgentRuntime {
  return new DesktopAgentRuntime({
    host: { call: vi.fn(), onNotification: vi.fn(() => () => {}) } as never,
    sessionId: "session-1",
    turnId: "parent-turn",
    provider,
    commandShell,
    thinkingLevel: "medium",
    agentCatalog: { agents: [BUILTIN_DEFAULT_AGENT, explorer], organization: { parents: { explorer: "default" } }, diagnostics: [] },
    history,
    onEvent: vi.fn(),
  });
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

function recovered(runtime: DesktopAgentRuntime, id: string): RecoveredDelegation {
  return (runtime as any).recoveredDelegations.lookup(id);
}

async function settleStatus(runtime: DesktopAgentRuntime, delegationId: string) {
  await vi.waitFor(() => {
    expect((runtime as any).delegations.get(delegationId).status).toBe("completed");
  });
}

/**
 * pi-agent-core's acceptance step: an accepted message is pushed into
 * `state.messages` first, then `message_end` listeners run. A `TaskWait`
 * report batch is delivered there, never when the tool merely returns.
 */
async function acceptAcceptedMessage(runtime: DesktopAgentRuntime, message: unknown) {
  const agent = (runtime as any).agent;
  agent.state.messages.push(message);
  await (runtime as any).handleAgentEvent({ type: "message_end", message });
}

function toolResultMessage(
  toolCallId: string,
  result: { content: unknown; details?: unknown },
): unknown {
  return {
    role: "toolResult",
    toolCallId,
    toolName: "TaskWait",
    content: result.content,
    details: result.details,
    isError: false,
    timestamp: Date.now(),
  };
}

beforeEach(() => {
  subagentRuns.calls.length = 0;
  subagentRuns.result = undefined;
});

describe("buildRecoveredDelegations diverged id and display name", () => {
  // The recovered report gate reads the same persisted identity as the
  // rebuilt chains: the Task row's recorded display name (the stamp child
  // rows carry), not a slug folded from the definition id in the arguments.
  const taskRowFor = (
    callId: string,
    delegationId: string,
    identity: { id: string; displayName: string; recordedAgentId?: boolean },
  ): UiMessage => ({
    id: `row-${callId}`,
    role: "tool",
    content: "",
    createdAt: iso(START),
    toolCallId: callId,
    toolName: "Task",
    toolArgs: { agent: identity.id, task: "inspect-A-F18" },
    toolResult: {
      content: [{ type: "text", text: "" }],
      details: {
        delegationId,
        agent: identity.displayName,
        ...(identity.recordedAgentId ? { agentId: identity.id } : {}),
        status: "completed",
        startedAt: START,
        turns: 2,
        toolCalls: 3,
        modelId: "local-model",
      },
    },
    toolStatus: "success",
  });
  const assistantRow = (
    id: string,
    callId: string,
    content: string,
    agentName: string,
    at: number,
  ): UiMessage => ({
    id,
    role: "assistant",
    content,
    status: "complete",
    createdAt: iso(at),
    parentToolCallId: callId,
    agentName,
  });

  it("recovers the delegate-message report when id and display name differ", () => {
    const identities = [
      // Settled row shape: display recorded, agentId dropped, id in args.
      { id: "inspector", displayName: "Inspector", recordedAgentId: false },
      // Immediate row shape: both identities recorded.
      { id: "inspector", displayName: "Inspector", recordedAgentId: true },
      // Display names need not differ only by case.
      { id: "inspector-general", displayName: "Inspector General", recordedAgentId: false },
    ];
    for (const identity of identities) {
      const transcript = [
        taskRowFor("call-1", "del-1", identity),
        assistantRow("child-1", "call-1", "inspect-A-F18 report", identity.displayName, START + 500),
      ];
      const [entry] = buildRecoveredDelegations(transcript);
      const [chain] = rebuildChainsFromTranscript(transcript);

      expect(entry).toMatchObject({
        delegationId: "del-1",
        agentName: identity.displayName,
        report: "inspect-A-F18 report",
        reportSource: "delegate-message",
      });
      // History and recovery read one persisted identity, not two guesses.
      expect(chain.agentName).toBe(entry.agentName);
      expect(chain.agentId).toBe(identity.id);
    }
  });

  it("keeps a sibling chain's final row out of this delegation's report", () => {
    const identity = { id: "inspector", displayName: "Inspector" };
    const transcript = [
      taskRowFor("call-1", "del-1", identity),
      taskRowFor("call-2", "del-2", identity),
      assistantRow("own", "call-1", "report-A", "Inspector", START + 500),
      // Later and same display name, but owned by the sibling call.
      assistantRow("sibling", "call-2", "inspect-B sibling report", "Inspector", START + 900),
    ];
    const byId = new Map(buildRecoveredDelegations(transcript).map((entry) => [entry.delegationId, entry]));

    expect(byId.get("del-1")).toMatchObject({ report: "report-A", reportSource: "delegate-message" });
    expect(byId.get("del-2")).toMatchObject({
      report: "inspect-B sibling report",
      reportSource: "delegate-message",
    });
  });

  it("refuses a final row stamped by another agent or with the bare slug", () => {
    const identity = { id: "inspector", displayName: "Inspector" };
    const foreign = [
      taskRowFor("call-1", "del-1", identity),
      assistantRow("foreign", "call-1", "not this delegate", "Reviewer", START + 500),
    ];
    const [foreignEntry] = buildRecoveredDelegations(foreign);
    expect(foreignEntry).toMatchObject({ agentName: "Inspector", report: "", reportSource: "none" });

    const slugStamped = [
      taskRowFor("call-1", "del-1", identity),
      assistantRow("slug", "call-1", "guessed identity", "inspector", START + 500),
    ];
    const [slugEntry] = buildRecoveredDelegations(slugStamped);
    expect(slugEntry).toMatchObject({ agentName: "Inspector", report: "", reportSource: "none" });
  });
});

describe("buildRecoveredDelegations running TaskWait snapshots", () => {
  // Actual live snapshot shape (snapshotWaitRecord): a running entry's
  // `report` is a heartbeat line, never a delivered report. Recovery must
  // never let that heartbeat win over a later settled batch, a legacy
  // status-less batch, or the delegate's own final row.
  const heartbeat = "explorer (del-1) running, 3s, 1 turns, 0 tool calls";
  const runningWait = (callId: string): UiMessage =>
    waitRow({
      callId,
      delegationId: "del-1",
      report: heartbeat,
      status: "running",
      startedAt: START,
      completedAt: START + 3_000,
    });
  // Legacy batches predate the per-entry status field: report text with no
  // `status` on the snapshot. Those stay delivered evidence; only their
  // status stays with the Task row that recorded one.
  const legacyWait = (callId: string, report: string): UiMessage => {
    const row = waitRow({
      callId,
      delegationId: "del-1",
      report,
      startedAt: START,
      completedAt: START + 5_000,
    });
    const result = row.toolResult as {
      details?: { delegations?: Array<Record<string, unknown>> };
    };
    const batch = result.details?.delegations?.[0];
    if (batch) delete batch.status;
    return row;
  };

  it("recovers the completed batch after a running heartbeat through a restart", async () => {
    const history: UiMessage[] = [
      taskRow({ callId: "task-1", delegationId: "del-1", status: "running", startedAt: START }),
      runningWait("wait-running"),
      childRow({ id: "child-1", callId: "task-1", content: "Child final text.", createdAt: START + 4_000 }),
      // The settled Task row rewrites the spawn row, then the parent's
      // later TaskWait read delivers the completed batch.
      taskRow({ callId: "task-1", delegationId: "del-1", status: "completed", startedAt: START, completedAt: START + 5_000 }),
      waitRow({
        callId: "wait-done",
        delegationId: "del-1",
        report: "Completed batch report.",
        startedAt: START,
        completedAt: START + 5_000,
      }),
    ];
    const [entry] = buildRecoveredDelegations(history);
    expect(entry).toMatchObject({
      delegationId: "del-1",
      status: "completed",
      statusSource: "taskwait-result",
      report: "Completed batch report.",
      reportSource: "taskwait-result",
    });

    // The representative user path: cold hydrate, then a historical read.
    const runtime = createRuntime(history);
    try {
      expect(recovered(runtime, "del-1")).toMatchObject({
        status: "completed",
        report: "Completed batch report.",
        reportSource: "taskwait-result",
      });
      const waited = await waitTool(runtime).execute("wait-1", { delegationIds: ["del-1"] });
      const text = (waited.content[0] as { text: string }).text;
      expect(text).toContain("Completed batch report.");
      expect(text).not.toContain(heartbeat);
      expect((waited.details as any).delegations[0]).toMatchObject({
        delegationId: "del-1",
        status: "completed",
        report: "Completed batch report.",
      });
      expect((runtime as any).delegations.size).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  it("recovers a failed batch that follows a running heartbeat", () => {
    const [entry] = buildRecoveredDelegations([
      taskRow({ callId: "task-1", delegationId: "del-1", status: "running", startedAt: START }),
      runningWait("wait-running"),
      waitRow({
        callId: "wait-failed",
        delegationId: "del-1",
        report: "Failed batch report.",
        status: "failed",
        startedAt: START,
        completedAt: START + 5_000,
      }),
    ]);
    expect(entry).toMatchObject({
      delegationId: "del-1",
      status: "failed",
      statusSource: "taskwait-result",
      report: "Failed batch report.",
      reportSource: "taskwait-result",
    });
  });

  it("falls back to the child final row when only a running heartbeat survived", () => {
    const [entry] = buildRecoveredDelegations([
      taskRow({ callId: "task-1", delegationId: "del-1", status: "running", startedAt: START }),
      runningWait("wait-running"),
      childRow({ id: "child-1", callId: "task-1", content: "Partial child text.", createdAt: START + 4_000 }),
    ]);
    expect(entry).toMatchObject({
      delegationId: "del-1",
      status: "interrupted",
      statusSource: "task-row",
      report: "Partial child text.",
      reportSource: "delegate-message",
    });
  });

  it("reads running-only history with no child final row as interrupted with no report", () => {
    const [entry] = buildRecoveredDelegations([
      taskRow({ callId: "task-1", delegationId: "del-1", status: "running", startedAt: START }),
      runningWait("wait-running"),
    ]);
    expect(entry).toMatchObject({
      delegationId: "del-1",
      status: "interrupted",
      statusSource: "task-row",
      report: "",
      reportSource: "none",
    });
    expect(entry.completedAt).toBeUndefined();
  });

  it("keeps a legitimate settled batch when a stale running snapshot follows it", () => {
    const [entry] = buildRecoveredDelegations([
      taskRow({
        callId: "task-1",
        delegationId: "del-1",
        status: "completed",
        startedAt: START,
        completedAt: START + 5_000,
      }),
      waitRow({
        callId: "wait-done",
        delegationId: "del-1",
        report: "Settled batch report.",
        startedAt: START,
        completedAt: START + 5_000,
      }),
      runningWait("wait-stale-running"),
    ]);
    expect(entry).toMatchObject({
      delegationId: "del-1",
      status: "completed",
      statusSource: "taskwait-result",
      report: "Settled batch report.",
      reportSource: "taskwait-result",
    });
  });

  it("preserves legacy status-less batches, including after a running heartbeat", () => {
    const [legacyOnly] = buildRecoveredDelegations([
      taskRow({
        callId: "task-1",
        delegationId: "del-1",
        status: "completed",
        startedAt: START,
        completedAt: START + 5_000,
      }),
      legacyWait("wait-legacy", "Legacy batch report."),
    ]);
    expect(legacyOnly).toMatchObject({
      delegationId: "del-1",
      status: "completed",
      statusSource: "task-row",
      report: "Legacy batch report.",
      reportSource: "taskwait-result",
    });

    const [afterHeartbeat] = buildRecoveredDelegations([
      taskRow({
        callId: "task-1",
        delegationId: "del-1",
        status: "completed",
        startedAt: START,
        completedAt: START + 5_000,
      }),
      runningWait("wait-running"),
      legacyWait("wait-legacy", "Legacy after heartbeat."),
    ]);
    expect(afterHeartbeat).toMatchObject({
      delegationId: "del-1",
      report: "Legacy after heartbeat.",
      reportSource: "taskwait-result",
    });
  });
});

describe("historical TaskList after a restart", () => {
  it("hydrates interleaved multi-chain history in one cold pass with stable reports", async () => {
    // Several chains interleaved, one resumed twice, plus a delivered
    // TaskWait batch that must outrank the delegate-message evidence.
    // The cold hydrate inside the runtime constructor must rebuild every
    // entry with its own report, status source, and timestamps.
    const history: UiMessage[] = [
      taskRow({ callId: "call-a1", delegationId: "da1", startedAt: START + 1_000 }),
      taskRow({ callId: "call-b1", delegationId: "db1", startedAt: START + 1_500 }),
      childRow({ id: "child-a1", callId: "call-a1", content: "alpha one" }),
      childRow({ id: "child-b1", callId: "call-b1", content: "beta one" }),
      taskRow({
        callId: "call-a2",
        delegationId: "da2",
        resume: "da1",
        startedAt: START + 2_000,
      }),
      waitRow({
        callId: "wait-a2",
        delegationId: "da2",
        report: "alpha delivered batch",
        startedAt: START + 2_000,
        completedAt: START + 3_000,
      }),
      childRow({ id: "child-a2", callId: "call-a2", content: "alpha two stale" }),
      taskRow({
        callId: "call-b2",
        delegationId: "db2",
        resume: "db1",
        status: "running",
        startedAt: START + 4_000,
      }),
      childRow({ id: "child-b2", callId: "call-b2", content: "beta two" }),
    ];
    const runtime = createRuntime(history);
    try {
      const byId = new Map(
        buildRecoveredDelegations(history).map((entry) => [entry.delegationId, entry]),
      );
      expect(byId.get("da1")).toMatchObject({
        report: "alpha one",
        reportSource: "delegate-message",
        statusSource: "task-row",
      });
      expect(byId.get("da2")).toMatchObject({
        report: "alpha delivered batch",
        reportSource: "taskwait-result",
        statusSource: "taskwait-result",
      });
      expect(byId.get("db1")).toMatchObject({
        report: "beta one",
        reportSource: "delegate-message",
      });
      expect(byId.get("db2")).toMatchObject({
        report: "beta two",
        reportSource: "delegate-message",
        status: "interrupted",
        statusSource: "task-row",
      });
      // The real cold-start path: the constructor's hydrate reads the same
      // entries the pure builder derives from the same history.
      expect(recovered(runtime, "da2")).toMatchObject({
        report: "alpha delivered batch",
        reportSource: "taskwait-result",
      });
      expect(recovered(runtime, "db2")).toMatchObject({
        report: "beta two",
        status: "interrupted",
      });
      const listed = await listTool(runtime).execute("list-1", {});
      const ids = (listed.details.delegations as Array<Record<string, unknown>>).map(
        (entry) => entry.delegationId,
      );
      expect(ids).toEqual(expect.arrayContaining(["da1", "da2", "db1", "db2"]));
      expect((runtime as any).delegations.size).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });
  it("lists a settled delegation from history and keeps the live map empty", async () => {
    const runtime = createRuntime([
      taskRow({
        callId: "task-1",
        delegationId: "del-1",
        completedAt: START + 5_000,
      }),
      childRow({ id: "child-1", callId: "task-1", content: "Found it." }),
    ]);
    try {
      const listed = await listTool(runtime).execute("list-1", {});
      const text = (listed.content[0] as { text: string }).text;
      const entries = listed.details.delegations as Array<Record<string, unknown>>;
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        delegationId: "del-1",
        agent: "explorer",
        status: "completed",
        recovered: true,
        modelId: "local-model",
      });
      expect(text).toContain("explorer (del-1)");
      expect(text).toContain("recovered from history; not running in this process");
      // History answers reads only: no run handle was fabricated.
      expect((runtime as any).delegations.size).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps the empty listing text when nothing was delegated", async () => {
    const runtime = createRuntime([childRow({ id: "child-1", callId: "task-1", content: "x" })]);
    try {
      const listed = await listTool(runtime).execute("list-1", {});
      expect((listed.content[0] as { text: string }).text).toBe(
        "No subagents have been started in this session.",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("never lists or waits on user-channel Task rows", async () => {
    const runtime = createRuntime([
      taskRow({
        callId: "task-user",
        delegationId: "del-user",
        channel: "user",
        completedAt: START + 1_000,
      }),
    ]);
    try {
      const listed = await listTool(runtime).execute("list-1", {});
      expect((listed.content[0] as { text: string }).text).toBe(
        "No subagents have been started in this session.",
      );
      const waited = await waitTool(runtime).execute("wait-1", {
        delegationIds: ["del-user"],
      });
      expect((waited.content[0] as { text: string }).text).toContain(
        "None of the requested delegation ids exist in this session.",
      );
      expect((waited.details as any).unknownIds).toEqual(["del-user"]);
      expect((waited.details as any).status).toBe("wakeup");
    } finally {
      await runtime.dispose();
    }
  });

  it("recovers a user-continued run left running at restart as interrupted, latest in its chain", async () => {
    const history = [
      taskRow({
        callId: "task-1",
        delegationId: "del-1",
        completedAt: START + 1_000,
      }),
      taskRow({
        callId: "task-user-2",
        delegationId: "del-user-2",
        channel: "user",
        resume: "del-1",
        status: "running",
        startedAt: START + 2_000,
      }),
    ];
    // The chain rebuild counts the user continuation as the latest run.
    const [chain] = rebuildChainsFromTranscript(history);
    expect(chain?.latestDelegationId).toBe("del-user-2");
    expect(chain?.latestStatus).toBe("interrupted");

    const runtime = createRuntime(history);
    try {
      const listed = await listTool(runtime).execute("list-1", {});
      const text = (listed.content[0] as { text: string }).text;
      expect(text).toContain("del-user-2");
      expect(text).toContain("interrupted");
      expect(text).not.toContain("del-user-2), running");

      const waited = await waitTool(runtime).execute("wait-1", {
        delegationIds: ["del-user-2"],
      });
      const details = waited.details as any;
      expect(details.unknownIds).toBeUndefined();
      expect(details.delegations).toHaveLength(1);
      expect(details.delegations[0]).toMatchObject({
        delegationId: "del-user-2",
        status: "interrupted",
        recovered: true,
      });
      // Recovery is read-only: no live run was fabricated or woken.
      expect((runtime as any).delegations.size).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });
});

describe("historical TaskWait report reads", () => {
  it("returns the full stored report, flagged as recovered history", async () => {
    const report = `REPORT-${"x".repeat(60_000)}-END`;
    const runtime = createRuntime([
      taskRow({
        callId: "task-1",
        delegationId: "del-1",
        completedAt: START + 5_000,
      }),
      waitRow({
        callId: "wait-0",
        delegationId: "del-1",
        report,
        completedAt: START + 5_000,
      }),
    ]);
    try {
      const waited = await waitTool(runtime).execute("wait-1", {
        delegationIds: ["del-1"],
      });
      const text = (waited.content[0] as { text: string }).text;
      const details = waited.details as any;
      // A recovered-only read has no live wait target: nothing completed here.
      expect(details.status).toBe("wakeup");
      expect(details.recoveredDelegationIds).toEqual(["del-1"]);
      expect(details.delegations).toHaveLength(1);
      expect(details.delegations[0]).toMatchObject({
        delegationId: "del-1",
        status: "completed",
        recovered: true,
      });
      // Full text, not truncated by the live batch cap (50,000 chars).
      expect(details.delegations[0].report).toBe(report);
      expect(text).toContain(report);
      expect(text).toContain("Reports below are history, recovered from this session's transcript");
      // A pure historical read is not a delivery boundary.
      expect((runtime as any).deliveryReceipts.waitResults.size).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  it("falls back to the delegate's final child row when no TaskWait row survived", async () => {
    const runtime = createRuntime([
      taskRow({
        callId: "task-1",
        delegationId: "del-1",
        completedAt: START + 5_000,
      }),
      childRow({ id: "child-1", callId: "task-1", content: "The parser lives in src/parser.ts." }),
    ]);
    try {
      expect(recovered(runtime, "del-1").reportSource).toBe("delegate-message");
      const waited = await waitTool(runtime).execute("wait-1", {
        delegationIds: ["del-1"],
      });
      expect((waited.content[0] as { text: string }).text).toContain(
        "The parser lives in src/parser.ts.",
      );
    } finally {
      await runtime.dispose();
    }
  });

  it("reads a historical running row as interrupted and never hangs", async () => {
    const runtime = createRuntime([
      taskRow({ callId: "task-1", delegationId: "del-1", status: "running" }),
    ]);
    try {
      const listed = await listTool(runtime).execute("list-1", {});
      const entries = listed.details.delegations as Array<Record<string, unknown>>;
      expect(entries[0]).toMatchObject({ delegationId: "del-1", status: "interrupted" });
      expect(recovered(runtime, "del-1").status).toBe("interrupted");
      // The wait resolves on its own: no completion can arrive for history.
      const waited = await waitTool(runtime).execute("wait-1", {
        delegationIds: ["del-1"],
      });
      const text = (waited.content[0] as { text: string }).text;
      expect(text).toContain("Interrupted before settlement");
      expect(text).toContain('continue with Task.resume: "<id>"');
      expect(text).not.toContain("Interrupted by new user input");
      expect((waited.details as any).delegations[0].status).toBe("interrupted");
      expect((runtime as any).delegations.size).toBe(0);
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps truly unknown ids unknown", async () => {
    const runtime = createRuntime([
      taskRow({ callId: "task-1", delegationId: "del-1", completedAt: START + 1_000 }),
    ]);
    try {
      const waited = await waitTool(runtime).execute("wait-1", {
        delegationIds: ["ghost"],
      });
      expect((waited.content[0] as { text: string }).text).toBe(
        "None of the requested delegation ids exist in this session. Call TaskList to see them.",
      );
      expect((waited.details as any).unknownIds).toEqual(["ghost"]);
      expect((waited.details as any).status).toBe("wakeup");
      expect((waited.details as any).recoveredDelegationIds).toBeUndefined();
    } finally {
      await runtime.dispose();
    }
  });
});

describe("history and the live registry", () => {
  it("continues a recovered chain through Task.resume", async () => {
    const runtime = createRuntime([
      taskRow({ callId: "task-1", delegationId: "del-1", completedAt: START + 1_000 }),
    ]);
    try {
      subagentRuns.result = {
        agentName: "explorer",
        modelId: "local-model",
        thinkingLevel: "medium",
        status: "completed",
        report: "Continued.",
        turns: 1,
        toolCalls: 0,
      };
      const resumed = await taskTool(runtime).execute("task-r", {
        agent: "explorer",
        task: "Continue the parser review.",
        resume: "del-1",
      });
      expect((resumed.content[0] as { text: string }).text).not.toContain("Unknown");
      const resumedId = (resumed.details as any).delegationId as string;
      expect(resumedId).toBeTruthy();
      const record = (runtime as any).delegations.get(resumedId);
      expect(record.resumedFrom).toBe("del-1");
      const listed = await listTool(runtime).execute("list-1", {});
      const ids = (listed.details.delegations as Array<{ delegationId: string }>).map(
        (entry) => entry.delegationId,
      );
      expect(ids).toContain(resumedId);
      expect(ids).toContain("del-1");
      expect(ids).toHaveLength(2);
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps one entry per id when a settled live run outlives the prune cap", async () => {
    const runtime = createRuntime();
    try {
      const started = await taskTool(runtime).execute("task-1", {
        agent: "explorer",
        task: "Look around.",
      });
      const delegationId = (started.details as any).delegationId as string;
      await settleStatus(runtime, delegationId);
      const live = (runtime as any).delegations.get(delegationId);
      const before = await listTool(runtime).execute("list-1", {});
      expect((before.details.delegations as unknown[]).length).toBe(1);
      // Simulate the in-process retention cap dropping the live record: the
      // settled copy cached at settlement still answers the same read.
      (runtime as any).delegations.delete(delegationId);
      const after = await listTool(runtime).execute("list-2", {});
      const entries = after.details.delegations as Array<Record<string, unknown>>;
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({
        delegationId,
        status: "completed",
        recovered: true,
        turns: live.result.turns,
      });
    } finally {
      await runtime.dispose();
    }
  });

  it("marks only the live report delivered when a wait mixes live and historical ids", async () => {
    const runtime = createRuntime([
      taskRow({ callId: "task-old", delegationId: "del-old", completedAt: START + 1_000 }),
      waitRow({
        callId: "wait-old",
        delegationId: "del-old",
        report: "Old report.",
        completedAt: START + 1_000,
      }),
    ]);
    try {
      const started = await taskTool(runtime).execute("task-1", {
        agent: "explorer",
        task: "Look around.",
      });
      const delegationId = (started.details as any).delegationId as string;
      await settleStatus(runtime, delegationId);
      const waited = await waitTool(runtime).execute("wait-1", {
        delegationIds: [delegationId, "del-old"],
      });
      const text = (waited.content[0] as { text: string }).text;
      expect(text).toContain("Old report.");
      expect((waited.details as any).recoveredDelegationIds).toEqual(["del-old"]);
      await acceptAcceptedMessage(runtime, toolResultMessage("wait-1", waited));
      expect((runtime as any).delegations.get(delegationId).reportDelivered).toBe(true);
      // History is not a delivery boundary: reading it again stays a plain
      // read of the same stored report.
      const reread = await waitTool(runtime).execute("wait-2", {
        delegationIds: ["del-old"],
      });
      expect((reread.content[0] as { text: string }).text).toContain("Old report.");
      expect((reread.details as any).recoveredDelegationIds).toEqual(["del-old"]);
    } finally {
      await runtime.dispose();
    }
  });

  it("never lists a live id twice", () => {
    const live = { delegationId: "del-1", agentName: "explorer", status: "completed", startedAt: 1, lastActivityAt: 2, turns: 1, toolCalls: 0 };
    const stale: RecoveredDelegation = {
      ...live,
      recovered: true,
      toolCallId: "task-1",
      report: "old",
      reportSource: "taskwait-result",
      statusSource: "taskwait-result",
    };
    const merged = mergeDelegationViews([live], [stale]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toBe(live);
  });

  it("bounds the recovered view to the live retention cap", async () => {
    const history: UiMessage[] = [];
    for (let index = 0; index < MAX_RECOVERED_DELEGATIONS + 5; index += 1) {
      history.push(
        taskRow({
          callId: `task-${index}`,
          delegationId: `del-${index}`,
          startedAt: START + index,
          completedAt: START + index + 1,
        }),
      );
    }
    const runtime = createRuntime(history);
    try {
      const listed = await listTool(runtime).execute("list-1", {});
      const ids = (listed.details.delegations as Array<{ delegationId: string }>).map(
        (entry) => entry.delegationId,
      );
      expect(ids).toHaveLength(MAX_RECOVERED_DELEGATIONS);
      expect(ids).not.toContain("del-0");
      expect(ids).toContain(`del-${MAX_RECOVERED_DELEGATIONS + 4}`);
    } finally {
      await runtime.dispose();
    }
  });
});

describe("nested delegation history ownership", () => {
  it("recovered nested rows keep parentDelegationId and parentChainId", async () => {
    const runtime = createRuntime([
      taskRow({
        callId: "task-leaf",
        delegationId: "del-leaf",
        parentDelegationId: "del-nexus",
        parentChainId: "del-nexus",
        completedAt: START + 1_000,
      }),
    ]);
    try {
      const entry = recovered(runtime, "del-leaf");
      expect(entry.parentDelegationId).toBe("del-nexus");
      expect(entry.parentChainId).toBe("del-nexus");
    } finally {
      await runtime.dispose();
    }
  });
});
