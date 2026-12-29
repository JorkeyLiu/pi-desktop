/**
 * Cold-start runtime projection + lazy resume fetch, through the real
 * `DesktopAgentRuntime` and its real `Task` tool (only the delegate loop is
 * replaced by a recorder, as in `runtime.test.ts`).
 *
 * The cold seed carries a delegate's `Read` as a marked shell
 * (`childPayloadSummary`, body excluded, `readResultLineCount` preserved).
 * Everything that reads preserved facts keeps working from that seed with
 * no host fetch: the resumable listing's read statistics, the recovered
 * report (final assistant row), and the visible parent history a nested
 * delegate's `ReadParentConversation` serves. Resuming the chain is the
 * consumer that needs the body: it must fetch the chain's full rows over
 * the scoped `session.get` wire before seeding, and a failed fetch must
 * refuse the resume instead of seeding from the stripped shell.
 */
import { describe, expect, it, vi } from "vitest";
import type {
  AgentDefinition,
  CommandShellOption,
  UiMessage,
} from "@pi-desktop/shared";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";
import { compactionSourceResponder } from "./compaction-source-test-fixture.js";
import { COMPACTION_SOURCE_METHOD } from "./compaction-source.js";

const subagentRuns = vi.hoisted(() => ({
  calls: [] as any[],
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
      steer() {}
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
          });
        }
        return Promise.resolve({
          agentName: "explorer",
          status: "completed",
          report: "done",
          turns: 1,
          toolCalls: 0,
        });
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
  scope: "global",
};

const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;

function parentUser(): UiMessage {
  return {
    id: "p-user",
    role: "user",
    content: "Explore the parser, please.",
    createdAt: at(0),
    status: "complete",
  };
}

function parentAssistant(): UiMessage {
  return {
    id: "p-assistant",
    role: "assistant",
    content: "Delegating the exploration now.",
    createdAt: at(1),
    status: "complete",
  };
}

function taskRow(): UiMessage {
  return {
    id: "task-row-1",
    role: "tool",
    content: "",
    createdAt: at(2),
    toolCallId: "task-1",
    toolName: "Task",
    toolArgs: { agent: "explorer", task: "Explore the parser." },
    toolResult: {
      details: { delegationId: "del-1", agent: "explorer", status: "completed" },
    },
    toolStatus: "success",
  };
}

function childAssistant(id: string, content: string, second: number): UiMessage {
  return {
    id,
    role: "assistant",
    content,
    createdAt: at(second),
    status: "complete",
    parentToolCallId: "task-1",
    agentName: "explorer",
  };
}

function fullReadRow(): UiMessage {
  return {
    id: "read-row",
    role: "tool",
    content: "",
    createdAt: at(4),
    toolCallId: "read-1",
    toolName: "Read",
    toolArgs: { path: "src/app.ts" },
    toolResult: { content: [{ type: "text", text: "one\ntwo" }] },
    toolStatus: "success",
    parentToolCallId: "task-1",
    agentName: "explorer",
  };
}

function projectedReadRow(): UiMessage {
  return {
    ...fullReadRow(),
    toolResult: undefined,
    childPayloadSummary: {
      hasContent: true,
      hasThinking: false,
      readResultLineCount: 2,
    },
  };
}

function coldHistory(projected: boolean): UiMessage[] {
  return [
    parentUser(),
    parentAssistant(),
    taskRow(),
    childAssistant("a-1", "reading src/app.ts", 3),
    projected ? projectedReadRow() : fullReadRow(),
    childAssistant("a-final", "final report body", 5),
  ];
}

type HostScript = {
  /** Answer for the delegation-scoped session.get, or undefined to throw. */
  scoped?: unknown | Error;
};

function createRuntime(
  history: UiMessage[],
  script: HostScript,
  options: {
    independentDelegationRunsBoot?: boolean;
    delegationRunHistory?: Array<{
      callId: string;
      childCount: number;
      readFiles: string[];
      readLineCount: number;
      lastRowAt?: number;
    }>;
    compaction?: any;
    compactions?: any[];
  } = {},
) {
  const durable = compactionSourceResponder({ messages: history, compactions: [] });
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    calls.push({ method, params });
    if (method === COMPACTION_SOURCE_METHOD) return durable(method, params);
    if (method === "session.get") {
      if (script.scoped instanceof Error) throw script.scoped;
      return script.scoped;
    }
    return undefined;
  });
  const runtime = new DesktopAgentRuntime({
    host: {
      call,
      onNotification: vi.fn(() => () => {}),
    } as never,
    sessionId: "session-1",
    agentCatalog: {
      agents: [
        {
          id: "default",
          name: "default",
          description: "root",
          tools: ["Read"],
          prompt: "root",
          scope: "global",
        } as AgentDefinition,
        explorer,
      ],
      organization: { parents: { explorer: "default" } },
      diagnostics: [],
    },
    provider,
    commandShell,
    thinkingLevel: "medium",
    history,
    ...(options.independentDelegationRunsBoot
      ? { historyFromIndependentDelegationRuns: true as const }
      : {}),
    ...(options.delegationRunHistory
      ? { delegationRunHistory: options.delegationRunHistory }
      : {}),
    ...(options.compaction ? { compaction: options.compaction } : {}),
    ...(options.compactions?.length ? { compactions: options.compactions } : {}),
    ...(options.compaction || options.compactions?.length
      ? { compactionProvenance: true as const }
      : {}),
    onEvent: vi.fn(),
  });
  (runtime as any).mintMainRunControl();
  return { runtime, calls };
}

function taskTool(runtime: DesktopAgentRuntime) {
  return (runtime as any).agent.state.tools.find(
    (tool: any) => tool.name === "Task",
  );
}

function scopedCalls(calls: Array<{ method: string; params: Record<string, unknown> }>) {
  return calls.filter(
    (entry) =>
      entry.method === "session.get" &&
      (entry.params.historyScope as { kind?: unknown } | undefined)?.kind ===
        "delegation",
  );
}

const fullScopedAnswer = () => ({
  session: {
    messages: [
      childAssistant("a-1", "reading src/app.ts", 3),
      fullReadRow(),
      childAssistant("a-final", "final report body", 5),
    ],
    historyScope: { kind: "delegation", id: "del-1" },
    historyContext: [taskRow()],
  },
});

describe("runtime projection cold seed", () => {
  it("preserves read stats, the recovered report, and parent history with no fetch", async () => {
    const { runtime, calls } = createRuntime(coldHistory(true), {});
    const internals = runtime as any;

    const chain = internals.delegationChains.lookup("del-1");
    expect(chain.readFiles).toEqual(["src/app.ts"]);
    expect(chain.readLineCount).toBe(2);

    const recovered = internals.recoveredDelegations.lookup("del-1");
    expect(recovered.report).toBe("final report body");
    expect(recovered.reportSource).toBe("delegate-message");

    // The parent assistant before the Task row is turn progress, retired by
    // the Task tool activity under the shared turn-response rule; the user
    // ask is the visible parent entry, and no child row leaks into it.
    expect(
      internals.visibleParentHistory.snapshot().map((entry: any) => entry.content),
    ).toEqual(["Explore the parser, please."]);

    expect(scopedCalls(calls)).toHaveLength(0);
    await runtime.dispose();
  });

  it("fetches the full chain on resume and seeds the real tool pair", async () => {
    const { runtime, calls } = createRuntime(coldHistory(true), {
      scoped: fullScopedAnswer(),
    });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = true;
    try {
      const started = await taskTool(runtime).execute("task-2", {
        agent: "explorer",
        task: "Now cover the lexer.",
        resume: "del-1",
      });
      expect((started.details as any).error).toBeUndefined();
      expect((started.details as any).resumedFrom).toBe("del-1");
    } finally {
      subagentRuns.deferred = false;
    }

    expect(scopedCalls(calls)).toEqual([
      {
        method: "session.get",
        params: {
          id: "session-1",
          historyScope: { kind: "delegation", id: "del-1" },
        },
      },
    ]);

    expect(subagentRuns.calls).toHaveLength(1);
    const initial = subagentRuns.calls[0].initialMessages as any[];
    const toolResult = initial.find((message) => message.role === "toolResult");
    expect(toolResult?.content).toEqual([{ type: "text", text: "one\ntwo" }]);
    expect(
      initial.some(
        (message) =>
          message.role === "assistant" &&
          message.content.some(
            (block: any) => block.type === "toolCall" && block.name === "Read",
          ),
      ),
    ).toBe(true);

    // The merge upgraded the in-memory transcript: shells are gone.
    const internals = runtime as any;
    expect(
      internals.transcriptHistory
        .filter((row: UiMessage) => row.parentToolCallId === "task-1")
        .every((row: UiMessage) => row.childPayloadSummary === undefined),
    ).toBe(true);

    await runtime.dispose();
  });

  it("shares one fetch across parallel resumes and never overwrites live rows", async () => {
    // Controlled promise: both resumes are in flight when the host answer
    // is released, and the transcript moves underneath the fetch — a row
    // settles to newer live wording and a new live row is appended (the
    // host snapshot therefore predates both). Exactly one resume may
    // spawn; the other must refuse as still-running, and the merge must
    // keep the live rows while upgrading the projected shell.
    let resolveFetch!: (value: unknown) => void;
    const fetchPromise = new Promise<unknown>((resolve) => {
      resolveFetch = resolve;
    });
    const { runtime, calls } = createRuntime(coldHistory(true), {
      scoped: fetchPromise,
    });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = true;
    const tool = taskTool(runtime);
    const first = tool.execute("task-2", {
      agent: "explorer",
      task: "Now cover the lexer.",
      resume: "del-1",
    });
    const second = tool.execute("task-3", {
      agent: "explorer",
      task: "Now cover the lexer.",
      resume: "del-1",
    });
    let results: any[];
    try {
      await vi.waitFor(() => {
        expect(scopedCalls(calls)).toHaveLength(1);
      });
      const internals = runtime as any;
      const index = internals.transcriptHistory.findIndex(
        (row: UiMessage) => row.id === "a-1",
      );
      internals.transcriptHistory[index] = {
        ...internals.transcriptHistory[index],
        content: "live newest wording",
      };
      internals.transcriptHistory.push(
        childAssistant("a-live", "appended live during fetch", 6),
      );
      resolveFetch(fullScopedAnswer());
      results = await Promise.all([first, second]);
    } finally {
      subagentRuns.deferred = false;
    }

    // One fetch (single-flight), one spawn, one still-running refusal.
    expect(scopedCalls(calls)).toHaveLength(1);
    expect(subagentRuns.calls).toHaveLength(1);
    const errors = results!.map((result) => (result.details as any).error as string | undefined);
    expect(errors.filter((error) => error === undefined)).toHaveLength(1);
    expect(errors.filter((error) => error?.includes("still running"))).toHaveLength(1);

    // The merge upgraded the shell but preserved both live mutations.
    const internals = runtime as any;
    const byId = new Map<string, UiMessage>(
      internals.transcriptHistory.map((row: UiMessage) => [row.id, row]),
    );
    expect(byId.get("a-1")?.content).toBe("live newest wording");
    expect(byId.get("a-live")?.content).toBe("appended live during fetch");
    expect(byId.get("read-row")?.childPayloadSummary).toBeUndefined();
    expect(byId.get("read-row")?.toolResult).toEqual({
      content: [{ type: "text", text: "one\ntwo" }],
    });

    // The winner seeded from the live transcript, not the older snapshot.
    const seeded = JSON.stringify(subagentRuns.calls[0].initialMessages);
    expect(seeded).toContain("live newest wording");
    expect(seeded).toContain("appended live during fetch");
    expect(seeded).not.toContain("reading src/app.ts");

    await runtime.dispose();
  });

  it("refuses the resume when the full history cannot be loaded, keeping the chain", async () => {
    const { runtime } = createRuntime(coldHistory(true), {
      scoped: new Error("disk unavailable"),
    });
    subagentRuns.calls.length = 0;
    const result = await taskTool(runtime).execute("task-2", {
      agent: "explorer",
      task: "Now cover the lexer.",
      resume: "del-1",
    });
    const error = String((result.details as any).error);
    expect(error).toContain("cannot be resumed yet");
    expect(error).toContain("full recorded history could not be loaded");
    expect(subagentRuns.calls).toHaveLength(0);
    // Not dropped: the chain stays resumable once the host recovers.
    expect((runtime as any).delegationChains.lookup("del-1")).toBeDefined();
    await runtime.dispose();
  });

  it("never fetches for a full (legacy-host) seed", async () => {
    const { runtime, calls } = createRuntime(coldHistory(false), {
      scoped: new Error("must not be called"),
    });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = true;
    try {
      const started = await taskTool(runtime).execute("task-2", {
        agent: "explorer",
        task: "Now cover the lexer.",
        resume: "del-1",
      });
      expect((started.details as any).error).toBeUndefined();
    } finally {
      subagentRuns.deferred = false;
    }
    expect(scopedCalls(calls)).toHaveLength(0);
    expect(subagentRuns.calls).toHaveLength(1);
    await runtime.dispose();
  });
});

/**
 * Independent delegation-run boot: the host omitted every non-structural
 * child row (no shells), keeping main rows, the structural `Task` row,
 * and the run's final assistant row. Recovery reads the retained final
 * row with no fetch; resume still owes the authoritative scoped chain,
 * because zero shells in memory cannot prove the recorded history is
 * complete.
 */
function independentBootHistory(): UiMessage[] {
  return [
    parentUser(),
    parentAssistant(),
    taskRow(),
    childAssistant("a-final", "final report body", 5),
  ];
}

/** Host summaries for the one call in `independentBootHistory` (3 child rows). */
const runHistoryFor = () => [
  {
    callId: "task-1",
    childCount: 3,
    readFiles: ["src/app.ts"],
    readLineCount: 2,
    lastRowAt: Date.parse(at(7)),
  },
];

describe("independent delegation-run boot seed", () => {
  it("recovers the report with no fetch, then lazy-fetches the chain on resume", async () => {
    const { runtime, calls } = createRuntime(independentBootHistory(), {
      scoped: fullScopedAnswer(),
    }, { independentDelegationRunsBoot: true, delegationRunHistory: runHistoryFor() });
    const internals = runtime as any;

    const recovered = internals.recoveredDelegations.lookup("del-1");
    expect(recovered.report).toBe("final report body");
    expect(recovered.reportSource).toBe("delegate-message");
    expect(scopedCalls(calls)).toHaveLength(0);

    subagentRuns.calls.length = 0;
    subagentRuns.deferred = true;
    try {
      const started = await taskTool(runtime).execute("task-2", {
        agent: "explorer",
        task: "Now cover the lexer.",
        resume: "del-1",
      });
      expect((started.details as any).error).toBeUndefined();
      expect((started.details as any).resumedFrom).toBe("del-1");
    } finally {
      subagentRuns.deferred = false;
    }

    expect(scopedCalls(calls)).toEqual([
      {
        method: "session.get",
        params: {
          id: "session-1",
          historyScope: { kind: "delegation", id: "del-1" },
        },
      },
    ]);
    const initial = subagentRuns.calls[0].initialMessages as any[];
    const toolResult = initial.find((message) => message.role === "toolResult");
    expect(toolResult?.content).toEqual([{ type: "text", text: "one\ntwo" }]);

    // The fetched rows merged at their physical positions after the Task.
    expect(
      internals.transcriptHistory
        .filter((row: UiMessage) => row.parentToolCallId === "task-1")
        .map((row: UiMessage) => row.id),
    ).toEqual(["a-1", "read-row", "a-final"]);
    // Pending cleared: read stats now come from the full rows.
    expect(internals.delegationChains.lookup("del-1").readLineCount).toBe(2);

    await runtime.dispose();
  });

  it("fetches even when the projected run contains zero child rows", async () => {
    const history = [parentUser(), parentAssistant(), taskRow()];
    const { runtime, calls } = createRuntime(history, {
      scoped: fullScopedAnswer(),
    }, { independentDelegationRunsBoot: true, delegationRunHistory: runHistoryFor() });

    subagentRuns.calls.length = 0;
    subagentRuns.deferred = true;
    try {
      const started = await taskTool(runtime).execute("task-2", {
        agent: "explorer",
        task: "Now cover the lexer.",
        resume: "del-1",
      });
      expect((started.details as any).error).toBeUndefined();
    } finally {
      subagentRuns.deferred = false;
    }
    expect(scopedCalls(calls)).toHaveLength(1);
    const initial = subagentRuns.calls[0].initialMessages as any[];
    expect(
      initial.some((message) => message.role === "toolResult"),
    ).toBe(true);

    await runtime.dispose();
  });

  it("keeps live appends across the fetch and never overwrites them", async () => {
    let resolveFetch!: (value: unknown) => void;
    const fetchPromise = new Promise<unknown>((resolve) => {
      resolveFetch = resolve;
    });
    const { runtime, calls } = createRuntime(independentBootHistory(), {
      scoped: fetchPromise,
    }, { independentDelegationRunsBoot: true, delegationRunHistory: runHistoryFor() });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = true;
    const pending = taskTool(runtime).execute("task-2", {
      agent: "explorer",
      task: "Now cover the lexer.",
      resume: "del-1",
    });
    try {
      await vi.waitFor(() => {
        expect(scopedCalls(calls)).toHaveLength(1);
      });
      const internals = runtime as any;
      internals.transcriptHistory.push(
        childAssistant("a-live", "appended live during fetch", 6),
      );
      resolveFetch(fullScopedAnswer());
      const started = await pending;
      expect((started.details as any).error).toBeUndefined();
    } finally {
      subagentRuns.deferred = false;
    }
    const seeded = JSON.stringify(subagentRuns.calls[0].initialMessages);
    expect(seeded).toContain("appended live during fetch");
    expect(seeded).toContain("one\\ntwo");

    await runtime.dispose();
  });

  it("refuses the resume on fetch failure and retries cleanly once the host recovers", async () => {
    const script: HostScript = { scoped: new Error("disk unavailable") };
    const { runtime } = createRuntime(independentBootHistory(), script, {
      independentDelegationRunsBoot: true,
      delegationRunHistory: runHistoryFor(),
    });
    subagentRuns.calls.length = 0;
    const refused = await taskTool(runtime).execute("task-2", {
      agent: "explorer",
      task: "Now cover the lexer.",
      resume: "del-1",
    });
    const error = String((refused.details as any).error);
    expect(error).toContain("cannot be resumed yet");
    expect(error).toContain("full recorded history could not be loaded");
    expect(subagentRuns.calls).toHaveLength(0);
    expect((runtime as any).delegationChains.lookup("del-1")).toBeDefined();

    script.scoped = fullScopedAnswer();
    subagentRuns.deferred = true;
    try {
      const started = await taskTool(runtime).execute("task-3", {
        agent: "explorer",
        task: "Retry the lexer.",
        resume: "del-1",
      });
      expect((started.details as any).error).toBeUndefined();
    } finally {
      subagentRuns.deferred = false;
    }
    expect(subagentRuns.calls).toHaveLength(1);

    await runtime.dispose();
  });

  it("never fetches for a legacy full seed without the independent boot flag", async () => {
    const { runtime, calls } = createRuntime(independentBootHistory(), {
      scoped: new Error("must not be called"),
    });
    subagentRuns.calls.length = 0;
    subagentRuns.deferred = true;
    try {
      const started = await taskTool(runtime).execute("task-2", {
        agent: "explorer",
        task: "Now cover the lexer.",
        resume: "del-1",
      });
      expect((started.details as any).error).toBeUndefined();
    } finally {
      subagentRuns.deferred = false;
    }
    expect(scopedCalls(calls)).toHaveLength(0);
    expect(subagentRuns.calls).toHaveLength(1);

    await runtime.dispose();
  });
});

/**
 * Coordinated `delegationRunHistory` summaries (auditor B1–B4): the host
 * sends one entry per independently shortened call on the independent
 * runtime response. The runtime seeds read stats and last-activity from
 * them exactly as the legacy shell seed did, validates the lazy fetch
 * against the expected distinct counts before clearing pending, and
 * never accepts an independent bootstrap whose echo lacks metadata.
 */

describe("independent boot with delegationRunHistory summaries", () => {
  it("seeds read stats and last-activity from the summary before any fetch (B1)", async () => {
    const { runtime, calls } = createRuntime(independentBootHistory(), {}, {
      independentDelegationRunsBoot: true,
      delegationRunHistory: runHistoryFor(),
    });
    const internals = runtime as any;
    const chain = internals.delegationChains.lookup("del-1");
    expect(chain.readFiles).toEqual(["src/app.ts"]);
    expect(chain.readLineCount).toBe(2);
    const recovered = internals.recoveredDelegations.lookup("del-1");
    expect(recovered.lastActivityAt).toBeGreaterThanOrEqual(Date.parse(at(7)));
    expect(recovered.completedAt).toBeGreaterThanOrEqual(Date.parse(at(7)));
    expect(scopedCalls(calls)).toHaveLength(0);
    await runtime.dispose();
  });

  it("refuses the resume on a partial-but-valid scoped fetch and keeps pending (B2)", async () => {
    const partial = {
      session: {
        messages: [childAssistant("a-1", "reading src/app.ts", 3)],
        historyScope: { kind: "delegation", id: "del-1" },
        historyContext: [taskRow()],
      },
    };
    const script: HostScript = { scoped: partial };
    const { runtime, calls } = createRuntime(independentBootHistory(), script, {
      independentDelegationRunsBoot: true,
      delegationRunHistory: runHistoryFor(),
    });
    subagentRuns.calls.length = 0;
    const refused = await taskTool(runtime).execute("task-2", {
      agent: "explorer",
      task: "Now cover the lexer.",
      resume: "del-1",
    });
    expect(String((refused.details as any).error)).toContain("cannot be resumed yet");
    expect(subagentRuns.calls).toHaveLength(0);
    expect(scopedCalls(calls)).toHaveLength(1);

    script.scoped = fullScopedAnswer();
    subagentRuns.deferred = true;
    try {
      const started = await taskTool(runtime).execute("task-3", {
        agent: "explorer",
        task: "Retry the lexer.",
        resume: "del-1",
      });
      expect((started.details as any).error).toBeUndefined();
    } finally {
      subagentRuns.deferred = false;
    }
    expect(scopedCalls(calls)).toHaveLength(2);
    await runtime.dispose();
  });

  it("refuses a wrongly attributed scope history before merging or clearing pending, then retries with the correct history", async () => {
    const renamedScoped = {
      session: {
        messages: [
          { ...childAssistant("a-1", "reading src/app.ts", 3), agentName: "Explorer (renamed)" },
          { ...fullReadRow(), agentName: "Explorer (renamed)" },
          { ...childAssistant("a-final", "final report body", 5), agentName: "Explorer (renamed)" },
        ],
        historyScope: { kind: "delegation", id: "del-1" },
        historyContext: [taskRow()],
      },
    };
    const script: HostScript = { scoped: renamedScoped };
    const { runtime, calls } = createRuntime(independentBootHistory(), script, {
      independentDelegationRunsBoot: true,
      delegationRunHistory: runHistoryFor(),
    });
    const internals = runtime as any;
    const before = [...internals.transcriptHistory];
    subagentRuns.calls.length = 0;
    const refused = await taskTool(runtime).execute("task-2", {
      agent: "explorer",
      task: "Now cover the lexer.",
      resume: "del-1",
    });
    expect(String((refused.details as any).error)).toContain("cannot be resumed yet");
    expect(subagentRuns.calls).toHaveLength(0);
    expect(internals.transcriptHistory).toEqual(before);
    expect(internals.pendingIndependentDelegationHistory.has("del-1")).toBe(true);
    expect(scopedCalls(calls)).toHaveLength(1);

    script.scoped = fullScopedAnswer();
    subagentRuns.deferred = true;
    try {
      const started = await taskTool(runtime).execute("task-3", {
        agent: "explorer",
        task: "Retry the lexer.",
        resume: "del-1",
      });
      expect((started.details as any).error).toBeUndefined();
    } finally {
      subagentRuns.deferred = false;
    }
    expect(scopedCalls(calls)).toHaveLength(2);
    expect(internals.pendingIndependentDelegationHistory.has("del-1")).toBe(false);
    const seeded = JSON.stringify(subagentRuns.calls[0].initialMessages);
    expect(seeded).toContain("reading src/app.ts");
    await runtime.dispose();
  });

  it("refuses an empty-history bootstrap when independent omissions are claimed", () => {
    expect(() =>
      createRuntime(independentBootHistory(), {}, {
        independentDelegationRunsBoot: true,
        delegationRunHistory: [],
      }),
    ).toThrow(/delegationRunHistory|independent/);
  });

  it("refuses a summary naming an unknown callId", () => {
    expect(() =>
      createRuntime(independentBootHistory(), {}, {
        independentDelegationRunsBoot: true,
        delegationRunHistory: [
          { callId: "task-ghost", childCount: 1, readFiles: [], readLineCount: 0 },
        ],
      }),
    ).toThrow(/unknown|delegationRunHistory|independent/);
  });

  it("accepts an unknown summary callId when a compaction record is present (accounted for by compaction)", async () => {
    const { runtime } = createRuntime(independentBootHistory(), {}, {
      independentDelegationRunsBoot: true,
      delegationRunHistory: [
        ...runHistoryFor(),
        { callId: "task-ghost", childCount: 1, readFiles: [], readLineCount: 0 },
      ],
      compactions: [{
        id: "comp-1",
        summary: "earlier work summarized",
        throughMessageId: "task-row-1",
        source: {
          throughMessageId: "task-row-1",
          prefixDigest: `sha256:${"a".repeat(64)}`,
          baseCheckpointId: null,
        },
        tokensBefore: 4096,
        retainedTail: [],
        details: { strategy: "summary", generation: 1 },
        providerId: "local",
        modelId: "local-model",
        createdAt: at(8),
      }],
    });
    await runtime.dispose();
  });

  it("mixed legacy and independent calls in one chain do not double count or tear down unrelated chains on a refused fetch", async () => {
    const mixedHistory: UiMessage[] = [
      parentUser(),
      parentAssistant(),
      taskRow(),
      { ...fullReadRow(), childPayloadSummary: { hasContent: true, hasThinking: false, readResultLineCount: 2 }, toolResult: undefined },
      childAssistant("a-final", "final report body", 5),
      {
        id: "task-row-2",
        role: "tool",
        content: "",
        createdAt: at(6),
        toolCallId: "task-2",
        toolName: "Task",
        toolArgs: { agent: "explorer", task: "Continue the parser.", resume: "del-1" },
        toolResult: { details: { delegationId: "del-2", agent: "explorer", status: "completed" } },
        toolStatus: "success",
      },
      { ...childAssistant("b-final", "second final report", 7), parentToolCallId: "task-2" },
      {
        id: "task-row-other",
        role: "tool",
        content: "",
        createdAt: at(8),
        toolCallId: "task-other",
        toolName: "Task",
        toolArgs: { agent: "explorer", task: "Unrelated chain." },
        toolResult: { details: { delegationId: "del-other", agent: "explorer", status: "completed" } },
        toolStatus: "success",
      },
      { ...childAssistant("other-final", "unrelated final", 9), parentToolCallId: "task-other" },
    ];
    const wrongScoped = {
      session: {
        messages: [
          { ...childAssistant("a-1", "reading src/app.ts", 3), agentName: "Explorer (renamed)" },
          { ...fullReadRow(), agentName: "Explorer (renamed)" },
          { ...childAssistant("a-final", "final report body", 5), agentName: "Explorer (renamed)" },
          { ...childAssistant("b-1", "reading src/lexer.ts", 6), parentToolCallId: "task-2", agentName: "Explorer (renamed)" },
          { ...childAssistant("b-final", "second final report", 7), parentToolCallId: "task-2", agentName: "Explorer (renamed)" },
        ],
        historyScope: { kind: "delegation", id: "del-1" },
        historyContext: [taskRow()],
      },
    };
    const script: HostScript = { scoped: wrongScoped };
    const { runtime } = createRuntime(mixedHistory, script, {
      independentDelegationRunsBoot: true,
      delegationRunHistory: [
        { callId: "task-2", childCount: 2, readFiles: ["src/lexer.ts"], readLineCount: 5, lastRowAt: Date.parse(at(10)) },
      ],
    });
    const internals = runtime as any;
    const chainBefore = internals.delegationChains.lookup("del-1");
    expect(chainBefore.readFiles).toEqual(["src/app.ts", "src/lexer.ts"]);
    expect(chainBefore.readLineCount).toBe(7);
    const otherBefore = internals.delegationChains.lookup("del-other");
    subagentRuns.calls.length = 0;
    const refused = await taskTool(runtime).execute("task-3", {
      agent: "explorer",
      task: "Retry the parser.",
      resume: "del-2",
    });
    expect(String((refused.details as any).error)).toContain("cannot be resumed yet");
    expect(subagentRuns.calls).toHaveLength(0);
    expect(internals.pendingIndependentDelegationHistory.has("del-1")).toBe(true);
    expect(internals.delegationChains.lookup("del-1")).toEqual(chainBefore);
    expect(internals.delegationChains.lookup("del-other")).toEqual(otherBefore);
    await runtime.dispose();
  });

  it("refuses an independent bootstrap that echoes delegationRuns without summaries", () => {
    expect(() =>
      createRuntime(independentBootHistory(), {}, {
        independentDelegationRunsBoot: true,
      }),
    ).toThrow(/delegationRunHistory|independent/);
  });
});
