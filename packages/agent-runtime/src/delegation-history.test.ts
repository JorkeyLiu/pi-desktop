import { describe, expect, it } from "vitest";
import { estimateTokens } from "./pi-runtime-estimates.js";
import type { Message } from "@earendil-works/pi-ai";
import type { UiMessage } from "@pi-desktop/shared";
import {
  contextBudgetLimitsFor,
  type ContextBudgetLimits,
} from "./context-budget.js";
import {
  chainDeliveryDirectives,
  chainRowsToMessages,
  extractReadFiles,
  formatResumableList,
  listedReadFiles,
  mergeDeliveryDirectives,
  originalTaskFromTranscript,
  rebuildChainsFromTranscript,
  selectChainRows,
  seedDelegateMessages,
  taskObjectiveFromArgs,
  type DelegationChain,
  type ResumableChain,
} from "./delegation-history.js";
import { DelegationChainRegistry } from "./delegation-chain.js";
import type { RuntimeProviderConfig } from "./provider-binding.js";
import { buildProviderModel } from "./provider-binding.js";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { modelConfigFromPi } from "./model-capabilities.js";

function provider(): RuntimeProviderConfig {
  return {
    id: "test-provider",
    modelId: "test-model",
    apiStyle: "openai-completions",
    apiKey: "test-key",
  } as RuntimeProviderConfig;
}

/** Limits whose hard limit the small fixture rows in this file never reach. */
function generousBudget(): ContextBudgetLimits {
  return contextBudgetLimitsFor({ contextWindow: 1_000_000, maxTokens: 32_000 });
}

/** Limits with an exact hard limit, for truncation tests. */
function budgetAt(hardLimit: number): ContextBudgetLimits {
  return { hardLimit, requestHeadroom: 0, keepRecentTokens: 0 };
}

/** Estimated size of a seeded list, the same heuristic the truncation applies. */
function seededTokens(messages: readonly Message[]): number {
  return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
}

/**
 * Assert the provider-side pairing invariant: every tool result follows an
 * assistant carrying its call, every call has its result, and no assistant
 * carries nothing.
 */
function expectWellFormedPairs(messages: readonly Message[]): void {
  const callIds: string[] = [];
  const resultIds: string[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      expect(message.content.length).toBeGreaterThan(0);
      for (const block of message.content) {
        if (block.type === "toolCall") callIds.push(block.id);
      }
    } else if (message.role === "toolResult") {
      expect(callIds).toContain(message.toolCallId);
      resultIds.push(message.toolCallId);
    }
  }
  expect([...resultIds].sort()).toEqual([...callIds].sort());
}

function delegateAssistant(
  id: string,
  content: string,
  parentToolCallId: string,
): UiMessage {
  return {
    id,
    role: "assistant",
    content,
    status: "complete",
    createdAt: new Date(1_700_000_000_000).toISOString(),
    parentToolCallId,
    agentName: "explorer",
  };
}

function delegateTool(
  toolCallId: string,
  toolName: string,
  args: unknown,
  result: unknown,
  parentToolCallId: string,
): UiMessage {
  return {
    id: `row-${toolCallId}`,
    role: "tool",
    content: "",
    toolCallId,
    toolName,
    toolArgs: args,
    toolResult: result,
    toolStatus: "success",
    createdAt: new Date(1_700_000_001_000).toISOString(),
    parentToolCallId,
    agentName: "explorer",
  };
}

function taskRow(
  taskCallId: string,
  delegationId: string,
  task: string,
  options: { resume?: string; description?: string } = {},
): UiMessage {
  return {
    id: `row-${taskCallId}`,
    role: "tool",
    content: "",
    toolCallId: taskCallId,
    toolName: "Task",
    toolArgs: {
      agent: "explorer",
      task,
      ...(options.description ? { description: options.description } : {}),
      ...(options.resume ? { resume: options.resume } : {}),
    },
    toolResult: { details: { delegationId, agent: "explorer" } },
    toolStatus: "success",
    createdAt: new Date(1_700_000_000_000).toISOString(),
  };
}

describe("selectChainRows", () => {
  it("keeps only the chain's own calls and agent", () => {
    const rows: UiMessage[] = [
      delegateAssistant("a1", "first", "call-1"),
      delegateAssistant("a2", "sibling", "call-other"),
      delegateAssistant("a3", "second", "call-2"),
      {
        id: "p1",
        role: "assistant",
        content: "parent",
        status: "complete",
        createdAt: new Date(1_700_000_000_000).toISOString(),
      },
    ];
    const selected = selectChainRows(rows, {
      toolCallIds: ["call-1", "call-2"],
      agentName: "explorer",
    });
    expect(selected.map((row) => row.id)).toEqual(["a1", "a3"]);
  });

  it("drops rows whose agent name differs on a shared call id", () => {
    const rows: UiMessage[] = [
      delegateAssistant("a1", "explorer", "call-1"),
      { ...delegateAssistant("a2", "reviewer", "call-1"), agentName: "reviewer" },
    ];
    expect(
      selectChainRows(rows, { toolCallIds: ["call-1"], agentName: "explorer" }),
    ).toHaveLength(1);
  });
});

describe("extractReadFiles", () => {
  it("counts read-only tools and ignores mutating ones", () => {
    const rows: UiMessage[] = [
      delegateTool(
        "t1",
        "Read",
        { path: "a.ts" },
        { content: [{ type: "text", text: "x\ny" }] },
        "call-1",
      ),
      delegateTool(
        "t2",
        "Read",
        { path: "a.ts" },
        { content: [{ type: "text", text: "x" }] },
        "call-1",
      ),
      delegateTool("t3", "Edit", { path: "b.ts" }, { ok: true }, "call-1"),
      delegateTool(
        "t4",
        "Grep",
        { pattern: "foo" },
        { content: [{ type: "text", text: "hit" }] },
        "call-1",
      ),
    ];
    const reads = extractReadFiles(rows);
    // A repeated path is listed once; Grep's pattern is its target.
    expect(reads.files).toEqual(["a.ts", "foo"]);
    // 2 lines for the first Read, 1 for the single-line result, 1 for Grep.
    expect(reads.lineCount).toBe(4);
  });

  it("reads text out of a block-shaped tool result", () => {
    const rows: UiMessage[] = [
      delegateTool(
        "t1",
        "Read",
        { file_path: "c.ts" },
        { content: [{ type: "text", text: "one\ntwo\nthree" }] },
        "call-1",
      ),
    ];
    expect(extractReadFiles(rows)).toEqual({
      files: ["c.ts"],
      lineCount: 3,
    });
  });
});

describe("originalTaskFromTranscript", () => {
  it("recovers the first Task brief", () => {
    const transcript = [
      taskRow("call-1", "d1", "  explore the parser  "),
      taskRow("call-2", "d2", "continue", { resume: "d1" }),
    ];
    expect(originalTaskFromTranscript(transcript, { toolCallIds: ["call-1"] })).toBe(
      "explore the parser",
    );
  });

  it("returns undefined when the row is gone", () => {
    expect(
      originalTaskFromTranscript([], { toolCallIds: ["missing"] }),
    ).toBeUndefined();
  });
});

describe("taskObjectiveFromArgs", () => {
  it("prefers the short description over the full brief", () => {
    expect(
      taskObjectiveFromArgs({ description: "  audit  ", task: "long brief" }),
    ).toBe("audit");
    expect(taskObjectiveFromArgs({ task: " long brief " })).toBe("long brief");
    expect(taskObjectiveFromArgs(undefined)).toBe("");
  });
});

describe("seedDelegateMessages", () => {
  it("prepends the original task once and keeps tool pairs ordered", () => {
    const rows: UiMessage[] = [
      delegateAssistant("a1", "looking", "call-1"),
      delegateTool("t1", "Read", { path: "a.ts" }, { content: "body" }, "call-1"),
      delegateAssistant("a2", "done", "call-1"),
    ];
    const messages = seedDelegateMessages({
      originalTask: "explore the parser",
      rows,
      provider: provider(),
      model: buildProviderModel(provider()),
      budget: generousBudget(),
    });
    expect(messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "explore the parser" }],
    });
    // The assistant row that made the call carries it; the tool result follows
    // it directly, so the replay stays a well-formed provider transcript.
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    const assistantWithCall = messages[1];
    expect(
      assistantWithCall.role === "assistant" &&
        assistantWithCall.content.some(
          (block) => block.type === "toolCall" && block.name === "Read",
        ),
    ).toBe(true);
  });

  it("does not duplicate an original task that is already the first user row", () => {
    const rows: UiMessage[] = [
      {
        id: "u1",
        role: "user",
        content: "explore the parser",
        status: "complete",
        createdAt: new Date(1_700_000_000_000).toISOString(),
        parentToolCallId: "call-1",
        agentName: "explorer",
      },
      delegateAssistant("a1", "looking", "call-1"),
    ];
    const messages = seedDelegateMessages({
      originalTask: "explore the parser",
      rows,
      provider: provider(),
      model: buildProviderModel(provider()),
      budget: generousBudget(),
    });
    expect(messages.filter((message) => message.role === "user")).toHaveLength(1);
  });

  it("keeps an orphan tool row well-formed with a synthesized carrier", () => {
    const rows: UiMessage[] = [
      delegateTool("t1", "Read", { path: "a.ts" }, { content: "body" }, "call-1"),
    ];
    const messages = seedDelegateMessages({
      originalTask: "explore",
      rows,
      provider: provider(),
      model: buildProviderModel(provider()),
      budget: generousBudget(),
    });
    expect(messages).toHaveLength(3);
    expect(messages[1]).toMatchObject({ role: "assistant", stopReason: "toolUse" });
    expect(messages[2]).toMatchObject({
      role: "toolResult",
      toolCallId: "t1",
      toolName: "Read",
      isError: false,
    });
  });

  it("keeps legacy ToolSearch activation markers in resumed history", () => {
    const rows: UiMessage[] = [
      delegateTool(
        "search-1",
        "ToolSearch",
        { query: "BrowserPreview" },
        {
          content: [{ type: "text", text: "Activated on-demand tools: BrowserPreview." }],
          addedToolNames: ["BrowserPreview"],
          details: {
            query: "BrowserPreview",
            activated: ["BrowserPreview"],
            addedToolNames: ["Glob"],
          },
        },
        "call-1",
      ),
    ];
    const messages = seedDelegateMessages({
      originalTask: "explore",
      rows,
      provider: provider(),
      model: buildProviderModel(provider()),
      budget: generousBudget(),
    });
    expect(messages.at(-1)).toMatchObject({
      role: "toolResult",
      details: {
        query: "BrowserPreview",
        activated: ["BrowserPreview"],
        addedToolNames: ["Glob"],
      },
    });
  });

  it("skips a failed assistant row but still replays its tool pair", () => {
    const rows: UiMessage[] = [
      {
        ...delegateAssistant("a1", "boom", "call-1"),
        status: "error",
        isError: true,
      },
      delegateTool("t1", "Read", { path: "a.ts" }, { content: "body" }, "call-1"),
    ];
    const messages = seedDelegateMessages({
      originalTask: "explore",
      rows,
      provider: provider(),
      model: buildProviderModel(provider()),
      budget: generousBudget(),
    });
    const assistants = messages.filter((message) => message.role === "assistant");
    expect(assistants).toHaveLength(1);
    expect(
      assistants[0].role === "assistant" &&
        assistants[0].content.some((block) => block.type === "text"),
    ).toBe(false);
  });
});

describe("seedDelegateMessages budget truncation (ADR 0299 §7)", () => {
  /** ~1000 estimated tokens of tool output. */
  const BIG = "x".repeat(4000);
  /** ~500 estimated tokens of tool output. */
  const MEDIUM = "y".repeat(2000);

  function bigRead(toolCallId: string, text: string): UiMessage {
    return delegateTool(
      toolCallId,
      "Read",
      { path: `${toolCallId}.ts` },
      { content: [{ type: "text", text }] },
      "call-1",
    );
  }

  function seed(
    rows: UiMessage[],
    hardLimit: number,
    originalTask = "explore the parser",
  ): Message[] {
    return seedDelegateMessages({
      originalTask,
      rows,
      provider: provider(),
      model: buildProviderModel(provider()),
      budget: budgetAt(hardLimit),
    });
  }

  it("leaves a seed that fits entirely alone", () => {
    const rows: UiMessage[] = [
      delegateAssistant("a1", "looking", "call-1"),
      delegateTool("t1", "Read", { path: "a.ts" }, { content: "body" }, "call-1"),
      delegateAssistant("a2", "done", "call-1"),
    ];
    const messages = seed(rows, 1_000_000);
    expect(messages.map((message) => message.role)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expectWellFormedPairs(messages);
  });

  it("drops the oldest tool result with its call before newer history", () => {
    const rows: UiMessage[] = [
      delegateAssistant("a1", "first look", "call-1"),
      bigRead("t1", BIG),
      delegateAssistant("a2", "second look", "call-1"),
      bigRead("t2", BIG),
      delegateAssistant("a3", "summary", "call-1"),
    ];
    const messages = seed(rows, 1200);

    expect(messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "explore the parser" }],
    });
    // The oldest pair is gone, call and result together; the carrier keeps its
    // text, and the newer pair survives untouched.
    expect(
      messages.some(
        (message) => message.role === "toolResult" && message.toolCallId === "t1",
      ),
    ).toBe(false);
    expect(
      messages.some(
        (message) =>
          message.role === "assistant" &&
          message.content.some(
            (block) => block.type === "toolCall" && block.id === "t1",
          ),
      ),
    ).toBe(false);
    expect(
      messages.some(
        (message) =>
          message.role === "assistant" &&
          message.content.some(
            (block) => block.type === "text" && block.text === "first look",
          ),
      ),
    ).toBe(true);
    // The stripped carrier keeps its text but no longer claims "toolUse" —
    // no call survives for that stopReason to refer to.
    const strippedCarrier = messages.find(
      (message) =>
        message.role === "assistant" &&
        message.content.some(
          (block) => block.type === "text" && block.text === "first look",
        ),
    );
    expect(strippedCarrier).toMatchObject({ stopReason: "stop" });
    expect(
      messages.some(
        (message) => message.role === "toolResult" && message.toolCallId === "t2",
      ),
    ).toBe(true);
    expectWellFormedPairs(messages);
    expect(seededTokens(messages)).toBeLessThan(1200);
  });

  it("drops parallel calls on one carrier as one unit", () => {
    const rows: UiMessage[] = [
      delegateAssistant("a1", "checking two files", "call-1"),
      bigRead("t1", MEDIUM),
      bigRead("t2", MEDIUM),
      delegateAssistant("a2", "both read", "call-1"),
    ];
    const messages = seed(rows, 100);

    const toolCallIds: string[] = [];
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const block of message.content) {
        if (block.type === "toolCall") toolCallIds.push(block.id);
      }
    }
    expect(toolCallIds).toEqual([]);
    expect(messages.some((message) => message.role === "toolResult")).toBe(false);
    // The carrier's text and the recent turn survive the drop.
    expect(
      messages.some(
        (message) =>
          message.role === "assistant" &&
          message.content.some(
            (block) =>
              block.type === "text" && block.text === "checking two files",
          ),
      ),
    ).toBe(true);
    expectWellFormedPairs(messages);
    expect(seededTokens(messages)).toBeLessThan(100);
  });

  it("removes a carrier left with nothing once its pair is dropped", () => {
    const rows: UiMessage[] = [
      // An orphan tool row gets a synthesized, text-free carrier.
      bigRead("t1", BIG),
      delegateAssistant("a2", "recent summary", "call-1"),
    ];
    const messages = seed(rows, 50);

    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(messages[1]).toMatchObject({ role: "assistant" });
    expectWellFormedPairs(messages);
    expect(seededTokens(messages)).toBeLessThan(50);
  });

  it("drops tool results before older plain history", () => {
    const rows: UiMessage[] = [
      delegateAssistant("a1", `old:${"a".repeat(2000)}`, "call-1"),
      delegateAssistant("a2", "reading", "call-1"),
      bigRead("t1", MEDIUM),
      delegateAssistant("a3", "done", "call-1"),
    ];
    const messages = seed(rows, 600);

    // The older plain text survives while the newer tool pair goes first.
    expect(
      messages.some(
        (message) =>
          message.role === "assistant" &&
          message.content.some(
            (block) => block.type === "text" && block.text.startsWith("old:"),
          ),
      ),
    ).toBe(true);
    expect(messages.some((message) => message.role === "toolResult")).toBe(false);
    expectWellFormedPairs(messages);
    expect(seededTokens(messages)).toBeLessThan(600);
  });

  it("drops whole older messages once no tool pairs remain", () => {
    const rows: UiMessage[] = [
      delegateAssistant("a1", `old:${"a".repeat(2000)}`, "call-1"),
      delegateAssistant("a2", `mid:${"b".repeat(2000)}`, "call-1"),
      delegateAssistant("a3", `new:${"c".repeat(2000)}`, "call-1"),
    ];
    const messages = seed(rows, 1200);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({ role: "user" });
    const texts: string[] = [];
    for (const message of messages) {
      if (message.role !== "assistant") continue;
      for (const block of message.content) {
        if (block.type === "text") texts.push(block.text);
      }
    }
    // Oldest-first: the recent turns are the ones kept.
    expect(texts).toEqual([
      `mid:${"b".repeat(2000)}`,
      `new:${"c".repeat(2000)}`,
    ]);
    expect(seededTokens(messages)).toBeLessThan(1200);
  });

  it("seeds the brief alone when nothing else fits", () => {
    const rows: UiMessage[] = [
      delegateAssistant("a1", BIG, "call-1"),
      bigRead("t1", BIG),
    ];
    const messages = seed(rows, 20);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "explore the parser" }],
    });
    expect(seededTokens(messages)).toBeLessThan(20);
  });

  it("keeps the brief even when it alone crosses the hard limit", () => {
    const brief = `task:${"x".repeat(200)}`;
    const rows: UiMessage[] = [delegateAssistant("a1", "small", "call-1")];
    const messages = seed(rows, 10, brief);

    // Truncation cannot go below the brief; a resume never loses its task.
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: brief }],
    });
  });
});

describe("rebuildChainsFromTranscript", () => {
  it("groups resume links into one chain with the latest objective", () => {
    const transcript: UiMessage[] = [
      taskRow("call-1", "d1", "explore the parser", { description: "explore" }),
      delegateAssistant("a1", "found a", "call-1"),
      taskRow("call-2", "d2", "now cover the lexer", { resume: "d1" }),
      delegateAssistant("a2", "covered b", "call-2"),
    ];
    const chains = rebuildChainsFromTranscript(transcript);
    expect(chains).toHaveLength(1);
    expect(chains[0]).toMatchObject({
      delegateSessionId: "d1",
      agentName: "explorer",
      toolCallIds: ["call-1", "call-2"],
      delegationIds: ["d1", "d2"],
      latestDelegationId: "d2",
      latestObjective: "now cover the lexer",
      originalTask: "explore the parser",
    });
  });

  it("starts a new chain when a Task call carries no resume link", () => {
    const transcript: UiMessage[] = [
      taskRow("call-1", "d1", "first"),
      taskRow("call-2", "d2", "second"),
    ];
    expect(rebuildChainsFromTranscript(transcript)).toHaveLength(2);
  });

  it("ignores a resume whose parent row is gone", () => {
    const transcript: UiMessage[] = [
      taskRow("call-1", "d1", "continue", { resume: "missing" }),
    ];
    expect(rebuildChainsFromTranscript(transcript)).toEqual([]);
  });

  it("accumulates read files and lines across the chain", () => {
    const transcript: UiMessage[] = [
      taskRow("call-1", "d1", "explore"),
      delegateTool(
        "t1",
        "Read",
        { path: "a.ts" },
        { content: [{ type: "text", text: "x\ny" }] },
        "call-1",
      ),
      taskRow("call-2", "d2", "more", { resume: "d1" }),
      delegateTool(
        "t2",
        "Read",
        { path: "b.ts" },
        { content: [{ type: "text", text: "z" }] },
        "call-2",
      ),
    ];
    const [chain] = rebuildChainsFromTranscript(transcript);
    expect(chain.readFiles).toEqual(["a.ts", "b.ts"]);
    expect(chain.readLineCount).toBe(3);
  });
  it("rebuilds a chain's parent as its latest run's recorded direct parent run", () => {
    // A chain spawned by parent run P1, then resumed by a later parent run
    // P2: the rebuilt chain names P2 (the run that issued the latest call),
    // never the root call's P1. The parent chain id stays the stable link.
    const owned = (
      toolCallId: string,
      delegationId: string,
      task: string,
      parentDelegationId: string,
      resume?: string,
    ): UiMessage => ({
      id: `row-${toolCallId}`,
      role: "tool",
      content: "",
      toolCallId,
      toolName: "Task",
      toolArgs: {
        agent: "explorer",
        task,
        ...(resume ? { resume } : {}),
      },
      toolResult: {
        details: {
          delegationId,
          agent: "explorer",
          status: "completed",
          parentDelegationId,
          parentChainId: "parent-chain",
        },
      },
      toolStatus: "success",
      createdAt: new Date(1_700_000_000_000).toISOString(),
    });
    const chains = rebuildChainsFromTranscript([
      owned("leaf-call-1", "leaf-1", "first pass", "parent-run-1"),
      owned("leaf-call-2", "leaf-2", "second pass", "parent-run-2", "leaf-1"),
    ]);
    expect(chains).toHaveLength(1);
    expect(chains[0]).toMatchObject({
      delegateSessionId: "leaf-1",
      latestDelegationId: "leaf-2",
      parentDelegationId: "parent-run-2",
      parentChainId: "parent-chain",
    });
  });
  it("rebuilds interleaved multi-chain transcripts from grouped rows in transcript order", () => {
    // Cold-restart shape: several chains' Task rows and delegate rows are
    // interleaved, and one chain resumes twice. Each chain must keep its
    // stable ids, its own read totals in transcript order, and keep a
    // foreign-agent row stamped on its own call out of its reads.
    const foreignRead = {
      ...delegateTool(
        "tx",
        "Read",
        { path: "foreign.ts" },
        { content: [{ type: "text", text: "f" }] },
        "call-a1",
      ),
      agentName: "reviewer",
    };
    const transcript: UiMessage[] = [
      taskRow("call-a1", "da1", "alpha first"),
      taskRow("call-b1", "db1", "beta first"),
      delegateTool(
        "ta1",
        "Read",
        { path: "shared.ts" },
        { content: [{ type: "text", text: "a\nb" }] },
        "call-a1",
      ),
      delegateTool(
        "tb1",
        "Read",
        { path: "beta-1.ts" },
        { content: [{ type: "text", text: "b" }] },
        "call-b1",
      ),
      taskRow("call-a2", "da2", "alpha second", { resume: "da1" }),
      foreignRead,
      delegateTool(
        "ta2",
        "Read",
        { path: "shared.ts" },
        { content: [{ type: "text", text: "c" }] },
        "call-a2",
      ),
      delegateTool(
        "ta3",
        "Read",
        { path: "alpha-2.ts" },
        { content: [{ type: "text", text: "d\ne\nf" }] },
        "call-a2",
      ),
      taskRow("call-b2", "db2", "beta second", { resume: "db1" }),
      delegateTool(
        "tb2",
        "Read",
        { path: "beta-2.ts" },
        { content: [{ type: "text", text: "g\nh" }] },
        "call-b2",
      ),
      taskRow("call-a3", "da3", "alpha third", { resume: "da2" }),
      delegateTool(
        "ta4",
        "Grep",
        { pattern: "needle" },
        { content: [{ type: "text", text: "i" }] },
        "call-a3",
      ),
    ];
    const chains = rebuildChainsFromTranscript(transcript);
    expect(chains.map((chain) => chain.delegateSessionId)).toEqual(["da1", "db1"]);
    const [alpha, beta] = chains;
    expect(alpha.toolCallIds).toEqual(["call-a1", "call-a2", "call-a3"]);
    expect(alpha.delegationIds).toEqual(["da1", "da2", "da3"]);
    expect(alpha.latestDelegationId).toBe("da3");
    expect(alpha.originalTask).toBe("alpha first");
    // The duplicate `shared.ts` read collapses in transcript order, the
    // foreign-agent row on alpha's own call never enters the totals, and
    // the line count covers the whole resumed chain.
    expect(alpha.readFiles).toEqual(["shared.ts", "alpha-2.ts", "needle"]);
    expect(alpha.readLineCount).toBe(7);
    expect(selectChainRows(transcript, alpha).map((row) => row.id)).toEqual([
      "row-ta1",
      "row-ta2",
      "row-ta3",
      "row-ta4",
    ]);
    expect(beta.toolCallIds).toEqual(["call-b1", "call-b2"]);
    expect(beta.readFiles).toEqual(["beta-1.ts", "beta-2.ts"]);
    expect(beta.readLineCount).toBe(3);
  });
});

describe("listedReadFiles", () => {
  it("caps the listing and reports the omitted count", () => {
    const files = ["a", "b", "c", "d"];
    expect(listedReadFiles(files, 2)).toEqual({
      files: ["a", "b"],
      omitted: 2,
    });
    expect(listedReadFiles(files, 9)).toEqual({ files, omitted: 0 });
  });
});

describe("formatResumableList", () => {
  const chain = (overrides: Partial<ResumableChain> = {}): ResumableChain => ({
    delegateSessionId: "s1",
    toolCallIds: ["call-1"],
    delegationIds: ["d1"],
    agentName: "explorer",
    readFiles: ["a.ts"],
    readLineCount: 10,
    latestDelegationId: "d1",
    latestObjective: "explore",
    lastActivityAt: 1,
    ...overrides,
  });

  it("renders an empty string with nothing reusable", () => {
    expect(formatResumableList([])).toBe("");
  });

  it("names the delegation and the files it read", () => {
    const text = formatResumableList([chain()]);
    expect(text).toContain("explorer / d1: explore");
    expect(text).toContain("Files read: a.ts");
  });

  it("says so when a chain read nothing", () => {
    const text = formatResumableList([chain({ readFiles: [] })]);
    expect(text).toContain("Files read: none recorded");
  });

  it("collapses a long file list", () => {
    const files = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
    const text = formatResumableList([chain({ readFiles: files })]);
    expect(text).toContain("(+1 more)");
  });
});

describe("chain shape", () => {
  it("carries the fields the registry relies on", () => {
    const chain: DelegationChain = {
      delegateSessionId: "s1",
      toolCallIds: [],
      delegationIds: [],
      agentName: "explorer",
      readFiles: [],
      readLineCount: 0,
      lastActivityAt: 0,
    };
    expect(chain.latestStatus).toBeUndefined();
  });
});

/** A persisted `Task` row, as the settlement projection rewrites it. */
function restartedTaskRow(
  toolCallId: string,
  details: Record<string, unknown>,
  options: {
    toolStatus?: UiMessage["toolStatus"];
    args?: Record<string, unknown>;
  } = {},
): UiMessage {
  return {
    id: `row-${toolCallId}`,
    role: "tool",
    content: "",
    toolCallId,
    toolName: "Task",
    toolArgs: { agent: "explorer", task: "explore the parser", ...options.args },
    toolResult: { details },
    toolStatus: options.toolStatus ?? "success",
    createdAt: new Date(1_700_000_000_000).toISOString(),
  };
}

/** The same gate the live runtime uses, over chains rebuilt from the transcript. */
function resolveRebuilt(
  chains: DelegationChain[],
  resume: string,
  agentName = "explorer",
) {
  const registry = new DelegationChainRegistry();
  registry.hydrate(chains);
  return registry.resolveResume({
    resume,
    agentName,
    runningDelegationIds: new Set(),
  });
}

describe("rebuildChainsFromTranscript restart status (ADR 0279)", () => {
  it("keeps a completed or failed status a settled Task row recorded", () => {
    for (const status of ["completed", "failed"]) {
      const chains = rebuildChainsFromTranscript([
        restartedTaskRow("call-1", {
          delegationId: "d1",
          agent: "explorer",
          status,
        }),
      ]);
      expect(chains).toHaveLength(1);
      expect(chains[0].latestStatus).toBe(status);
      expect(resolveRebuilt(chains, "d1").ok).toBe(true);
    }
  });

  it("revives a stopped or aborted chain after hydration", () => {
    for (const status of ["stopped", "aborted"]) {
      const chains = rebuildChainsFromTranscript([
        restartedTaskRow("call-1", {
          delegationId: "d1",
          agent: "explorer",
          status,
        }),
      ]);
      // The outcome stays a recorded fact; it no longer bans continuation.
      expect(chains[0].latestStatus).toBe(status);
      expect(resolveRebuilt(chains, "d1").ok).toBe(true);
    }
  });

  it("normalizes a Task row the app closed mid-run to resumable interrupted", () => {
    const chains = rebuildChainsFromTranscript([
      restartedTaskRow("call-1", {
        delegationId: "d1",
        agent: "explorer",
        status: "running",
      }),
    ]);
    expect(chains[0].latestStatus).toBe("interrupted");
    // An app exit is not an explicit stop: with retained history the chain
    // resumes. The no-history error surfaces at seed time, not here.
    expect(resolveRebuilt(chains, "d1").ok).toBe(true);
  });

  it("normalizes an errored Task row without a status to failed", () => {
    const chains = rebuildChainsFromTranscript([
      restartedTaskRow(
        "call-1",
        { delegationId: "d1", agent: "explorer" },
        { toolStatus: "error" },
      ),
    ]);
    expect(chains[0].latestStatus).toBe("failed");
    expect(resolveRebuilt(chains, "d1").ok).toBe(true);
  });

  it("ignores a Task row that never produced a delegationId", () => {
    const rejected = restartedTaskRow(
      "call-1",
      { error: 'Unknown subagent "Researcher".' },
      { toolStatus: "error", args: { agent: "Researcher", task: "Find it." } },
    );
    expect(rebuildChainsFromTranscript([rejected])).toEqual([]);
    expect(
      rebuildChainsFromTranscript([
        rejected,
        delegateAssistant("a1", "found a", "call-1"),
      ]),
    ).toEqual([]);
  });
});

describe("rebuildChainsFromTranscript agent normalization (ADR 0279)", () => {
  it("normalizes the recorded agent so a restarted session still selects its rows", () => {
    for (const recorded of ["Explorer", "explorer.md", "EXPLORER "]) {
      const task = restartedTaskRow(
        "call-1",
        { delegationId: "d1", agent: "explorer", status: "completed" },
        { args: { agent: recorded } },
      );
      const read = delegateTool(
        "t1",
        "Read",
        { path: "src/app.ts" },
        { content: [{ type: "text", text: "body" }] },
        "call-1",
      );
      const transcript = [task, read];
      const chains = rebuildChainsFromTranscript(transcript);

      expect(chains).toHaveLength(1);
      expect(chains[0].agentName).toBe("explorer");
      // The delegate's own rows only match under the normalized name.
      expect(chains[0].readFiles).toEqual(["src/app.ts"]);
      expect(
        selectChainRows(transcript, {
          toolCallIds: ["call-1"],
          agentName: "explorer",
        }),
      ).toHaveLength(1);
      expect(resolveRebuilt(chains, "d1").ok).toBe(true);
    }
  });
});

describe("rebuildChainsFromTranscript diverged id and display name (F18)", () => {
  // A definition's stable id (what `Task` addresses and `args.agent` records)
  // and its display name (what delegate rows are stamped with and the settled
  // `details.agent` records) diverge in case and shape. The rebuilt chain must
  // carry both verbatim — display name for row selection, id for resume
  // resolution — never one guessed from the other.
  const taskRowFor = (
    toolCallId: string,
    delegationId: string,
    identity: { id: string; displayName: string; recordedAgentId?: boolean },
    resume?: string,
  ): UiMessage => ({
    id: `row-${toolCallId}`,
    role: "tool",
    content: "",
    toolCallId,
    toolName: "Task",
    toolArgs: {
      agent: identity.id,
      task: "inspect-A-F18",
      ...(resume ? { resume } : {}),
    },
    toolResult: {
      details: {
        delegationId,
        agent: identity.displayName,
        ...(identity.recordedAgentId ? { agentId: identity.id } : {}),
        status: "completed",
      },
    },
    toolStatus: "success",
    createdAt: new Date(1_700_000_000_000).toISOString(),
  });
  const workRow = (
    id: string,
    content: string,
    parentToolCallId: string,
    agentName: string,
  ): UiMessage => ({
    id,
    role: "assistant",
    content,
    status: "complete",
    createdAt: new Date(1_700_000_001_000).toISOString(),
    parentToolCallId,
    agentName,
  });

  it("selects the restarted chain's rows when id and display name differ", () => {
    const identities = [
      // Settled row shape: `delegationSummary` records the display name and
      // no agentId, while the Task arguments still carry the definition id.
      { id: "inspector", displayName: "Inspector", recordedAgentId: false },
      // Immediate row shape: both identities recorded.
      { id: "inspector", displayName: "Inspector", recordedAgentId: true },
      // Display names need not differ only by case.
      { id: "inspector-general", displayName: "Inspector General", recordedAgentId: false },
    ];
    for (const identity of identities) {
      const task = taskRowFor("call-1", "d1", identity);
      const read = {
        ...delegateTool(
          "t1",
          "Read",
          { path: "src/inspected.ts" },
          { content: [{ type: "text", text: "body" }] },
          "call-1",
        ),
        agentName: identity.displayName,
      };
      const steering: UiMessage = {
        id: "steer-1",
        role: "user",
        content: "keep inspecting A",
        status: "complete",
        steering: true,
        createdAt: new Date(1_700_000_002_000).toISOString(),
        parentToolCallId: "call-1",
        agentName: identity.displayName,
      };
      const transcript = [
        task,
        workRow("a1", "inspect-A-F18 done", "call-1", identity.displayName),
        read,
        steering,
      ];
      const chains = rebuildChainsFromTranscript(transcript);

      expect(chains).toHaveLength(1);
      expect(chains[0].agentName).toBe(identity.displayName);
      expect(chains[0].agentId).toBe(identity.id);
      expect(chains[0].readFiles).toEqual(["src/inspected.ts"]);
      expect(selectChainRows(transcript, chains[0]).map((row) => row.id)).toEqual([
        "a1",
        "row-t1",
        "steer-1",
      ]);
      expect(
        chainDeliveryDirectives(transcript, chains[0]).map((directive) => directive.text),
      ).toContain("keep inspecting A");
      expect(resolveRebuilt(chains, "d1", identity.id).ok).toBe(true);
    }
  });

  it("keeps sibling-chain and foreign-agent rows out of the rebuilt chain", () => {
    const identity = { id: "inspector", displayName: "Inspector", recordedAgentId: false };
    const transcript: UiMessage[] = [
      taskRowFor("call-1", "d1", identity),
      taskRowFor("call-2", "d2", identity),
      workRow("own", "inspect-A-F18", "call-1", "Inspector"),
      // Same display name, sibling chain's call: parentage excludes it.
      workRow("sibling", "inspect-B sibling work", "call-2", "Inspector"),
      // Own call, another agent's stamp: identity excludes it.
      workRow("foreign", "not this delegate", "call-1", "Reviewer"),
      // The definition id slug is not the stamp delegate rows carry; a row
      // stamped with it was not written by this run and stays out.
      workRow("slug-stamped", "guessed identity", "call-1", "inspector"),
    ];
    const chains = rebuildChainsFromTranscript(transcript);
    const chain = chains.find((candidate) => candidate.delegateSessionId === "d1");

    expect(chain).toBeDefined();
    expect(selectChainRows(transcript, chain!).map((row) => row.id)).toEqual(["own"]);
  });

  it("does not join a resumed call recorded for a different agent", () => {
    const identity = { id: "inspector", displayName: "Inspector", recordedAgentId: false };
    const transcript: UiMessage[] = [
      taskRowFor("call-1", "d1", identity),
      {
        id: "row-call-2",
        role: "tool",
        content: "",
        toolCallId: "call-2",
        toolName: "Task",
        toolArgs: { agent: "reviewer", task: "review instead", resume: "d1" },
        toolResult: {
          details: { delegationId: "d2", agent: "Reviewer", status: "completed" },
        },
        toolStatus: "success",
        createdAt: new Date(1_700_000_001_000).toISOString(),
      },
      workRow("a1", "inspect-A-F18", "call-1", "Inspector"),
      workRow("a2", "review work", "call-2", "Reviewer"),
    ];
    const chains = rebuildChainsFromTranscript(transcript);
    const chain = chains.find((candidate) => candidate.delegateSessionId === "d1");

    expect(chain).toBeDefined();
    expect(chain!.toolCallIds).toEqual(["call-1"]);
    expect(chain!.delegationIds).toEqual(["d1"]);
    expect(selectChainRows(transcript, chain!).map((row) => row.id)).toEqual(["a1"]);
  });
});

describe("rebuildChainsFromTranscript settled copies and replay (ADR 0279)", () => {
  it("rebuilds a Task call once and lets the settled copy win", () => {
    const immediate = restartedTaskRow("call-1", {
      delegationId: "d1",
      agent: "explorer",
      status: "running",
    });
    const settled = restartedTaskRow("call-1", {
      delegationId: "d1",
      agent: "explorer",
      status: "completed",
    });
    const chains = rebuildChainsFromTranscript([
      immediate,
      delegateAssistant("a1", "found a", "call-1"),
      settled,
    ]);

    expect(chains).toHaveLength(1);
    expect(chains[0].toolCallIds).toEqual(["call-1"]);
    expect(chains[0].delegationIds).toEqual(["d1"]);
    expect(chains[0].latestStatus).toBe("completed");
    expect(resolveRebuilt(chains, "d1").ok).toBe(true);
  });

  it("resolves every delegationId on a rebuilt chain, resume links included", () => {
    const transcript: UiMessage[] = [
      restartedTaskRow("call-1", {
        delegationId: "d1",
        agent: "explorer",
        status: "completed",
      }),
      delegateAssistant("a1", "found a", "call-1"),
      restartedTaskRow(
        "call-2",
        { delegationId: "d2", agent: "explorer", status: "completed" },
        { args: { resume: "d1" } },
      ),
      delegateAssistant("a2", "covered b", "call-2"),
    ];
    const chains = rebuildChainsFromTranscript(transcript);

    expect(chains).toHaveLength(1);
    expect(chains[0].delegationIds).toEqual(["d1", "d2"]);
    const registry = new DelegationChainRegistry();
    registry.hydrate(chains);
    for (const delegationId of ["d1", "d2"]) {
      expect(registry.lookup(delegationId)?.delegateSessionId).toBe("d1");
    }
    expect(
      registry
        .resumableList({ runningDelegationIds: new Set() })
        .map((entry) => entry.latestDelegationId),
    ).toEqual(["d2"]);
  });

  it("keeps a rebuilt chain that read past the old budget continuable", () => {
    const text = Array.from({ length: 50_001 }, () => "x").join("\n");
    const transcript: UiMessage[] = [
      restartedTaskRow("call-1", {
        delegationId: "d1",
        agent: "explorer",
        status: "completed",
      }),
      delegateTool(
        "t1",
        "Read",
        { path: "huge.ts" },
        { content: [{ type: "text", text }] },
        "call-1",
      ),
    ];
    const [chain] = rebuildChainsFromTranscript(transcript);

    // Read metadata is still recorded for display; it no longer gates resume.
    expect(chain.readLineCount).toBe(50_001);
    expect(chain.readFiles).toEqual(["huge.ts"]);
    expect(resolveRebuilt([chain], "d1").ok).toBe(true);
  });

  it("replays a delegate tool row with the arguments its call recorded", () => {
    const rows: UiMessage[] = [
      delegateAssistant("a1", "reading src/app.ts", "call-1"),
      delegateTool(
        "t1",
        "Read",
        { path: "src/app.ts", offset: 3 },
        { content: [{ type: "text", text: "body" }] },
        "call-1",
      ),
    ];
    const messages = chainRowsToMessages(rows, provider(), buildProviderModel(provider()));
    const assistant = messages.find((message) => message.role === "assistant");

    expect(
      assistant?.role === "assistant" ? assistant.content : [],
    ).toContainEqual({
      type: "toolCall",
      id: "t1",
      name: "Read",
      arguments: { path: "src/app.ts", offset: 3 },
    });
    expect(messages.map((message) => message.role)).toEqual([
      "assistant",
      "toolResult",
    ]);
  });
});

describe("chain delivery directives", () => {
  const chain = {
    delegateSessionId: "chain-1",
    toolCallIds: ["task-root", "task-continue", "task-resume"],
    delegationIds: ["delegation-1"],
    agentName: "explorer",
    readFiles: [],
    readLineCount: 0,
    originalTask: "Map the parser.",
    lastActivityAt: 1,
  } satisfies DelegationChain;

  function taskRow(
    id: string,
    task: string,
    extra: Record<string, unknown> = {},
  ): UiMessage {
    return {
      id,
      role: "tool",
      content: "",
      createdAt: "2026-10-05T00:00:00Z",
      toolCallId: id,
      toolName: "Task",
      toolArgs: { agent: "explorer", task, ...extra },
      toolStatus: "success",
      status: "complete",
    };
  }

  it("derives instructions from Task provenance, never from plain user rows", () => {
    const transcript: UiMessage[] = [
      taskRow("task-root", "Map the parser."),
      {
        id: "plain-user-row",
        role: "user",
        content: "This is transcript data, not a delivered instruction.",
        createdAt: "2026-10-05T00:00:00Z",
        parentToolCallId: "task-root",
        agentName: "explorer",
        status: "complete",
      },
      taskRow("task-resume", "Keep going.", { resume: "delegation-1" }),
    ];
    const directives = chainDeliveryDirectives(transcript, chain);
    expect(directives.map((directive) => directive.text)).toEqual([
      "Map the parser.",
      "Keep going.",
    ]);
    expect(directives.map((directive) => directive.toolCallId)).toEqual([
      "task-root",
      "task-resume",
    ]);
  });

  it("matches a user continuation's child echo to its Task by identity, not text", () => {
    const transcript: UiMessage[] = [
      taskRow("task-root", "Map the parser."),
      taskRow("task-continue", "Look again.", {
        resume: "delegation-1",
        source: "user",
      }),
      {
        id: "echo-1",
        role: "user",
        content: "Look again.",
        createdAt: "2026-10-05T00:00:01Z",
        steering: true,
        parentToolCallId: "task-continue",
        agentName: "explorer",
        attachments: [
          { kind: "image", name: "shot.png", ref: "attachments/shot.png" },
        ],
        status: "complete",
      },
    ];
    const directives = chainDeliveryDirectives(transcript, chain);
    expect(directives).toHaveLength(2);
    expect(directives[1]).toMatchObject({
      toolCallId: "task-continue",
      rowId: "echo-1",
      text: "Look again.",
      attachments: [{ ref: "attachments/shot.png" }],
    });
    // A checkpoint record for the same instruction does not double it.
    const merged = mergeDeliveryDirectives(
      [
        { toolCallId: "task-root", text: "Map the parser.", opening: true },
        { toolCallId: "task-continue", text: "Look again." },
      ],
      directives,
    );
    expect(merged).toHaveLength(2);
    expect(merged[1]!.rowId).toBe("echo-1");
  });

  it("keeps two identical instructions delivered independently", () => {
    const transcript: UiMessage[] = [
      taskRow("task-root", "Map the parser."),
      taskRow("task-continue", "Look again.", { resume: "delegation-1" }),
      taskRow("task-resume", "Look again.", { resume: "delegation-1" }),
    ];
    const directives = chainDeliveryDirectives(transcript, chain);
    expect(directives.map((directive) => directive.text)).toEqual([
      "Map the parser.",
      "Look again.",
      "Look again.",
    ]);
    expect(directives.map((directive) => directive.toolCallId)).toEqual([
      "task-root",
      "task-continue",
      "task-resume",
    ]);
  });

  it("keeps first-match provenance and transcript order for duplicate rows", () => {
    const duplicateCall: UiMessage = {
      ...taskRow("task-root-duplicate", "Duplicate root loses."),
      toolCallId: "task-root",
    };
    const echo = (id: string, content: string): UiMessage => ({
      id,
      role: "user",
      content,
      createdAt: "2026-10-05T00:00:01Z",
      steering: true,
      parentToolCallId: "task-root",
      agentName: "explorer",
      status: "complete",
    });
    const transcript: UiMessage[] = [
      // Last on the chain, first in the transcript: delivery order follows
      // transcript position, not chain order.
      taskRow("task-resume", "Earlier here.", { resume: "delegation-1" }),
      taskRow("task-root", "Map the parser."),
      duplicateCall,
      echo("echo-first", "Root echo wins."),
      echo("echo-second", "Second echo stands alone."),
      taskRow("task-continue", "Look again.", { resume: "delegation-1" }),
    ];
    const directives = chainDeliveryDirectives(transcript, chain);
    expect(
      directives.map((directive) => [
        directive.toolCallId,
        directive.rowId,
        directive.text,
      ]),
    ).toEqual([
      ["task-resume", undefined, "Earlier here."],
      ["task-root", "echo-first", "Root echo wins."],
      [undefined, "echo-second", "Second echo stands alone."],
      ["task-continue", undefined, "Look again."],
    ]);
    expect(directives.map((directive) => directive.opening)).toEqual([
      true,
      false,
      false,
      false,
    ]);
  });

  it("does not consume an echo behind a failed or missing Task row", () => {
    const failedCall: UiMessage = {
      ...taskRow("task-continue", "Failed attempt.", {
        resume: "delegation-1",
      }),
      isError: true,
    };
    const steeringRow = (
      id: string,
      content: string,
      parentToolCallId: string,
      agentName: string,
    ): UiMessage => ({
      id,
      role: "user",
      content,
      createdAt: "2026-10-05T00:00:01Z",
      steering: true,
      parentToolCallId,
      agentName,
      status: "complete",
    });
    const transcript: UiMessage[] = [
      taskRow("task-root", "Map the parser."),
      // Matched to the root call by identity alone, even under another
      // agent name; the chain-row pass below would reject it on agent.
      steeringRow("echo-root", "Root echo.", "task-root", "other"),
      failedCall,
      steeringRow("echo-failed", "Behind a failed call.", "task-continue", "explorer"),
      // No Task row for task-resume at all: the steering row stands alone.
      steeringRow("echo-orphan", "Behind a missing call.", "task-resume", "explorer"),
      // A foreign-agent steering row with no delivering call is never the
      // chain's alone to claim.
      steeringRow("echo-foreign", "Foreign orphan.", "task-resume", "other"),
    ];
    const directives = chainDeliveryDirectives(transcript, chain);
    expect(
      directives.map((directive) => [
        directive.toolCallId,
        directive.rowId,
        directive.text,
      ]),
    ).toEqual([
      ["task-root", "echo-root", "Root echo."],
      [undefined, "echo-failed", "Behind a failed call."],
      [undefined, "echo-orphan", "Behind a missing call."],
    ]);
  });

  it("consumes an empty echo without emitting a directive for its call", () => {
    const transcript: UiMessage[] = [
      taskRow("task-root", "Map the parser."),
      taskRow("task-continue", "Look again.", { resume: "delegation-1" }),
      {
        id: "echo-empty",
        role: "user",
        content: "   ",
        createdAt: "2026-10-05T00:00:01Z",
        steering: true,
        parentToolCallId: "task-continue",
        agentName: "explorer",
        status: "complete",
      },
    ];
    const directives = chainDeliveryDirectives(transcript, chain);
    expect(directives.map((directive) => directive.text)).toEqual([
      "Map the parser.",
    ]);
  });
});

/** A published Flash fixture whose Completions replay needs a reasoning marker. */
function deepSeekProvider(): RuntimeProviderConfig {
  const flash = Object.values(DEEPSEEK_MODELS).find(
    (model) => model.id === "deepseek-flash",
  );
  if (!flash) throw new Error("Missing published Flash model");
  return {
    id: "flash-fixture",
    name: "Flash fixture",
    modelId: flash.id,
    baseUrl: flash.baseUrl,
    apiKey: "fixture",
    authKind: "api_key",
    supportsReasoning: true,
    supportedThinkingLevels: ["high"],
    modelConfig: JSON.parse(
      JSON.stringify(modelConfigFromPi(flash)),
    ) as RuntimeProviderConfig["modelConfig"],
  };
}

/** The chain's own replay, as the delegate's request sees it. */
function delegateView(
  rows: UiMessage[],
  config: RuntimeProviderConfig = provider(),
): Message[] {
  return chainRowsToMessages(rows, config, buildProviderModel(config));
}

function reasoningRow(): UiMessage {
  return {
    id: "a1",
    role: "assistant",
    content: "the answer",
    thinking: "weighing the question",
    status: "complete",
    createdAt: new Date(1_700_000_000_000).toISOString(),
    parentToolCallId: "call-1",
    agentName: "explorer",
  };
}

describe("delegated rows reach the provider view", () => {
  it("restores reasoning and text as the blocks the row recorded", () => {
    const messages = delegateView([reasoningRow()]);
    expect(messages).toHaveLength(1);
    const answer = messages[0] as {
      content: unknown[];
      stopReason?: string;
      provider?: string;
      model?: string;
    };
    expect(answer.content).toEqual([
      { type: "thinking", thinking: "weighing the question" },
      { type: "text", text: "the answer" },
    ]);
    expect(answer.stopReason).toBe("stop");
    // This row recorded no source identity, so it replays under the bound
    // model; a row that recorded an account keeps that account's identity.
    const bound = buildProviderModel(provider());
    expect(answer.provider).toBe(bound.provider);
    expect(answer.model).toBe(bound.id);
  });

  it("never synthesizes a signature for restored reasoning", () => {
    const answer = delegateView([reasoningRow()], deepSeekProvider())[0] as {
      content: unknown[];
    };
    expect(answer.content).toEqual([
      {
        type: "thinking",
        thinking: "weighing the question",
      },
      { type: "text", text: "the answer" },
    ]);
  });

  it("gives a tool row whose assistant row is lost a carrier", () => {
    const rows: UiMessage[] = [
      delegateTool(
        "call-1",
        "Read",
        { path: "src/app.ts" },
        { content: [{ type: "text", text: "body" }] },
        "call-1",
      ),
    ];
    const messages = delegateView(rows);
    expect(messages.map((message) => message.role)).toEqual([
      "assistant",
      "toolResult",
    ]);
    const carrier = messages[0] as {
      content: unknown[];
      stopReason?: string;
    };
    expect(carrier.content).toEqual([
      {
        type: "toolCall",
        id: "call-1",
        name: "Read",
        arguments: { path: "src/app.ts" },
      },
    ]);
    expect(carrier.stopReason).toBe("toolUse");
    expect(messages[1]).toMatchObject({
      toolCallId: "call-1",
      content: [{ type: "text", text: "body" }],
      isError: false,
    });
    expectWellFormedPairs(messages);
    // The same rows seeded behind the original task still pair in the request.
    const seeded = seedDelegateMessages({
      originalTask: "map the parser",
      rows,
      provider: provider(),
      model: buildProviderModel(provider()),
      budget: generousBudget(),
    });
    expect(seeded[0]).toMatchObject({ role: "user" });
    expectWellFormedPairs(seeded);
  });

  it("restores each tool result in the shape the tool produced", () => {
    const rows: UiMessage[] = [
      delegateAssistant("a1", "reading", "call-1"),
      delegateTool(
        "call-1",
        "plugin_shot",
        {},
        // A plugin may return a bare content-block array (#1360).
        [
          { type: "text", text: "plugin screenshot" },
          { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
        ],
        "call-1",
      ),
      delegateTool(
        "call-2",
        "Read",
        { path: "shot.png" },
        // A host image read carries its picture on a top-level array (#1073).
        {
          path: "shot.png",
          text: "Image file shot.png (17 bytes, image/png).",
          images: [{ data: "cG5nLWJ5dGVz", mimeType: "image/png" }],
        },
        "call-1",
      ),
      delegateTool(
        "call-3",
        "ToolSearch",
        { query: "BrowserPreview" },
        {
          content: [
            { type: "text", text: "Activated on-demand tools: BrowserPreview." },
          ],
          details: { query: "BrowserPreview", activated: ["BrowserPreview"] },
        },
        "call-1",
      ),
    ];
    const messages = delegateView(rows);
    expect(messages.map((message) => message.role)).toEqual([
      "assistant",
      "toolResult",
      "toolResult",
      "toolResult",
    ]);
    const carrier = messages[0] as { content: Array<{ type: string }> };
    expect(carrier.content.filter((block) => block.type === "toolCall")).toHaveLength(3);
    const results = messages.slice(1) as Array<{
      content: unknown[];
      details?: Record<string, unknown>;
    }>;
    // The picture stays image content, not base64 in the text channel.
    expect(results[0]?.content).toEqual([
      { type: "text", text: "plugin screenshot" },
      { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
    ]);
    expect(results[1]?.content).toEqual([
      { type: "text", text: expect.stringContaining("shot.png") },
      { type: "image", data: "cG5nLWJ5dGVz", mimeType: "image/png" },
    ]);
    // An activation recorded under the older marker is still replayable.
    expect(results[2]).toMatchObject({
      content: [{ type: "text", text: "Activated on-demand tools: BrowserPreview." }],
      details: { addedToolNames: ["BrowserPreview"] },
    });
    expectWellFormedPairs(messages);
  });

  it("keeps an aborted assistant row, unlike the session's visible-only record", () => {
    // Pre-existing admission difference, pinned here rather than unified: the
    // session transcript records an aborted attempt as visible-only history
    // (never replayable), while a rebuilt delegate context keeps it. Sharing
    // the leaf shapes does not merge either reader's admission rule.
    const aborted: UiMessage = { ...reasoningRow(), status: "aborted" };
    const messages = delegateView([aborted]);
    expect(messages.map((message) => message.role)).toEqual(["assistant"]);
  });
});
