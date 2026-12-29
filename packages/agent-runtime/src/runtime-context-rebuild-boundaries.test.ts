import { describe, expect, it, vi, beforeEach } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  BUILTIN_DEFAULT_AGENT,
  type AgentDefinition,
  type CommandShellOption,
  type ContextCompactionRecord,
  type UiMessage,
} from "@pi-desktop/shared";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";
import { RunControl, SteerLifecycle } from "./run-control.js";
import { COMPACTION_SOURCE_METHOD } from "./compaction-source.js";
import {
  durableTranscriptSnapshot,
  verifyCheckpointAgainstLine,
} from "./compaction-source-test-fixture.js";

/**
 * Busy (unanchored) rebuild boundaries, driven through the real
 * DesktopAgentRuntime prompt loop. Only the external edges are doubled: the
 * model transport, the host persistence line, tool executions through the host, and
 * the SubagentRun delegate loop (gated on explicit deferreds, mirroring the
 * real run contract). Assertions read the actual provider requests the
 * scripted transport received and the durable checkpoints the host accepted.
 *
 * The contract under test: a rebuild clicked while busy is accepted without
 * starting, freezes its boundary at the maximum safely finished prefix at
 * click time, and drains at the original turn boundary. Everything after
 * that frozen prefix stays in the live suffix in full — including when the
 * click-time turn later settles, is steered, or aborts mid-stream.
 */

type MockInstance = {
  options: any;
  steerCalls: string[];
  steerLifecycle: SteerLifecycle<unknown, string | undefined>;
  settled: boolean;
  resolve: (r: unknown) => void;
  signal?: AbortSignal;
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
        this.runControl.wakeWaiters();
      }
      contextMessages() { return []; }
      run() {
        const inst = this.instance;
        return new Promise((resolve) => {
          inst.resolve = (r: unknown) => {
            if (!inst.settled) { inst.settled = true; this.runControl.dispose(); resolve(r); }
          };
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
  modelConfig: {
    source: "generic", name: "Local Catalog Model", baseUrl: "https://catalog.invalid/v1",
    reasoning: true, thinkingLevelMap: { minimal: null, xhigh: null, max: null },
    input: ["text", "image"], cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0.2 },
    contextWindow: 256_000, maxTokens: 32_000,
  },
};
const commandShell: CommandShellOption = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
const explorer: AgentDefinition = {
  id: "explorer", name: "explorer", description: "Search the workspace and report findings.",
  tools: ["Read", "Glob", "Grep"], prompt: "Report file paths and line numbers.", scope: "builtin",
};

const FULL_REPORT = `UNIQUE-REPORT-7f3a9-${"report-body-".repeat(40)}END`;
const SIBLING_FULL = `UNIQUE-SIBLING-9c1b-${"sibling-body-".repeat(30)}END`;

function deferred<T = void>() {
  let resolve!: (v: T | PromiseLike<T>) => void;
  let reject!: (e?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

let tsCounter = 1_700_000_000_000;
function assistantMessage(content: unknown[], stopReason = "stop"): AssistantMessage {
  tsCounter += 1_000;
  return {
    role: "assistant", api: "openai-completions", provider: "local", model: "local-model",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason, timestamp: tsCounter, content,
  } as unknown as AssistantMessage;
}

type RoundSpec =
  | { content: unknown[]; stopReason?: string }
  | { stream: ReturnType<typeof createAssistantMessageEventStream> };

function settleRun(index: number, report: string) {
  runs.instances[index]!.resolve({ agentName: "explorer", status: "completed", report, turns: 1, toolCalls: 0 });
}

type TranscriptRecordLike = {
  id: string;
  message: AgentMessage;
  replayable: boolean;
};

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : undefined;
}
function blocksOf(content: unknown): Record<string, unknown>[] {
  if (!Array.isArray(content)) return [];
  return content.flatMap((b) => {
    const r = recordOf(b);
    return r ? [r] : [];
  });
}
function blocksText(blocks: readonly Record<string, unknown>[]): string {
  return blocks
    .map((b) => (typeof b.text === "string" ? b.text : ""))
    .join("");
}

/**
 * The durable line Main would hold, derived record-by-record from the
 * runtime's transcript records — not the replayable `entries()` view. A
 * visible-only settle (the aborted streaming reply) keeps its row, its id,
 * and its aborted status, so a restart snapshot re-derives it exactly as a
 * restored launch would. Read-only derivation: nothing here mutates the
 * transcript.
 */
function durableRowsOf(runtime: DesktopAgentRuntime): UiMessage[] {
  const records = (
    runtime as unknown as {
      transcript: { records: readonly TranscriptRecordLike[] };
    }
  ).transcript.records;
  const rows: UiMessage[] = [];
  let lastCarrier: AgentMessage | undefined;
  for (const record of records) {
    const m = record.message;
    const content = (m as { content?: unknown }).content;
    const ts = (m as { timestamp?: unknown }).timestamp;
    const createdAt = new Date(
      typeof ts === "number" && Number.isFinite(ts) ? ts : 0,
    ).toISOString();
    if (m.role === "system") continue;
    if (m.role === "user") {
      rows.push({
        id: record.id, role: "user",
        content: typeof content === "string" ? content : blocksText(blocksOf(content)),
        createdAt, status: "complete",
      });
      lastCarrier = undefined;
    } else if (m.role === "assistant") {
      rows.push({
        id: record.id, role: "assistant",
        content: blocksOf(content)
          .filter((b) => b.type === "text")
          .map((b) => (typeof b.text === "string" ? b.text : ""))
          .join(""),
        createdAt,
        // A non-replayable assistant record is a failed/aborted settle; this
        // suite exercises the aborted settle, and the status must survive so
        // restore re-derives the same visible-only row.
        status: record.replayable ? "complete" : "aborted",
      });
      lastCarrier = m;
    } else if (m.role === "toolResult") {
      const tr = m as unknown as {
        toolCallId?: string; toolName?: string; details?: unknown; content?: unknown;
      };
      const call = lastCarrier
        ? blocksOf((lastCarrier as { content?: unknown }).content).find(
            (b) => b.type === "toolCall" && b.id === tr.toolCallId,
          )
        : undefined;
      rows.push({
        id: record.id, role: "tool",
        content: blocksText(blocksOf(tr.content)),
        toolResult: { content: tr.content, details: tr.details },
        toolCallId: tr.toolCallId, toolName: tr.toolName,
        toolArgs: call?.arguments,
        createdAt, status: "complete",
      } as unknown as UiMessage);
    }
  }
  return rows;
}

function createHarness(options: {
  pluginTools?: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  pluginExecute?: (params: any) => Promise<unknown>;
  failAppendCompaction?: boolean;
  history?: UiMessage[];
  compactions?: ContextCompactionRecord[];
} = {}) {
  const requests: AgentMessage[][] = [];
  const events: any[] = [];
  const compactions: ContextCompactionRecord[] = options.compactions ? [...options.compactions] : [];
  let runtime!: DesktopAgentRuntime;
  const responses: RoundSpec[] = [];

  const host = {
    call: vi.fn(async (method: string, params?: any) => {
      if (method === COMPACTION_SOURCE_METHOD) {
        return durableTranscriptSnapshot(
          { messages: durableRowsOf(runtime), compactions },
          typeof params?.throughMessageId === "string" ? params.throughMessageId : undefined,
        );
      }
      if (method === "session.appendCompaction") {
        if (options.failAppendCompaction) throw new Error("append failed (fixture)");
        const cp = params?.compaction as ContextCompactionRecord;
        const conflict = verifyCheckpointAgainstLine(durableRowsOf(runtime), compactions, cp);
        if (conflict) throw new Error(`CONFLICT: ${conflict}`);
        compactions.push(cp);
        return undefined;
      }
      if (method === "tools.execute") {
        if (options.pluginExecute) return options.pluginExecute(params);
        return { ok: true, content: { content: [{ type: "text", text: "plugin default output" }], details: {} } };
      }
      return undefined;
    }),
    onNotification: vi.fn(() => () => {}),
  };

  runtime = new DesktopAgentRuntime({
    host: host as never,
    sessionId: "session-1",
    turnId: "turn-1",
    provider,
    commandShell,
    thinkingLevel: "medium",
    agentCatalog: { agents: [BUILTIN_DEFAULT_AGENT, explorer], organization: { parents: { explorer: "default" } }, diagnostics: [] },
    subagentWakeup: { kind: "off" } as never,
    history: options.history ?? [],
    ...(options.compactions ? { compactions: options.compactions, compaction: options.compactions.at(-1) } : {}),
    // A restart serves the validated chain with the provenance echo.
    compactionProvenance: true,
    pluginTools: options.pluginTools as never,
    onEvent: ((envelope: any) => { if (envelope?.event) events.push(envelope.event); }) as never,
  });

  const fakeModels = {
    streamSimple: (_model: unknown, context: { messages: AgentMessage[] }) => {
      requests.push(JSON.parse(JSON.stringify(context.messages)) as AgentMessage[]);
      const round = requests.length;
      const spec: RoundSpec = responses[round - 1] ?? { content: [{ type: "text", text: `done-${round}` }] };
      if ("stream" in spec) return spec.stream;
      const message = assistantMessage(spec.content, spec.stopReason ?? "stop");
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: message.stopReason as never, message });
        stream.end(message);
      });
      return stream;
    },
  };
  // The runtime rebinds its model registry on steer/provider changes; keep
  // the scripted transport observable through the no-op setter.
  Object.defineProperty(runtime as any, "models", {
    configurable: true,
    get: () => fakeModels,
    set: () => undefined,
  });

  return {
    runtime, requests, events, compactions, responses,
    durableRows: () => durableRowsOf(runtime),
    starts: () => events.filter((e) => e.type === "compaction_start"),
  };
}

function noticeIndexes(messages: readonly AgentMessage[]): number[] {
  return messages.flatMap((m, i) => (JSON.stringify(m).includes("[runtime context notice]") ? [i] : []));
}
function occurrences(serialized: string, needle: string): number {
  return serialized.split(needle).length - 1;
}
/**
 * Split a checkpoint retained tail at its single boundary notice: the
 * projected frozen prefix before it, the raw suffix after it. The physical
 * location of a message inside retainedTail is packaging; the logical
 * cutoff is which side of the notice it sits on.
 */
function splitAtNotice(tail: readonly AgentMessage[]): {
  prefix: AgentMessage[];
  suffix: AgentMessage[];
} {
  const indexes = noticeIndexes(tail);
  expect(indexes).toHaveLength(1);
  const i = indexes[0]!;
  return { prefix: [...tail.slice(0, i)], suffix: [...tail.slice(i + 1)] };
}
function messagesContaining(messages: readonly AgentMessage[], needle: string): number {
  return messages.filter((m) => JSON.stringify(m).includes(needle)).length;
}
function assistantIndexOf(messages: readonly AgentMessage[], callId: string): number {
  return messages.findIndex((m) =>
    m.role === "assistant" &&
    ((m as any).content ?? []).some((b: any) => b?.type === "toolCall" && b.id === callId),
  );
}
function toolResultOf(messages: readonly AgentMessage[], callId: string): any {
  return messages.find((m) => m.role === "toolResult" && (m as any).toolCallId === callId);
}
const taskCall = (id: string) => ({ type: "toolCall", id, name: "Task", arguments: { agent: "explorer", task: "Inspect the fixture." } });
const taskWaitCall = (id: string) => ({ type: "toolCall", id, name: "TaskWait", arguments: {} });

beforeEach(() => { runs.calls.length = 0; runs.instances.length = 0; });

describe("busy rebuild boundaries (frozen at click)", () => {
  it("task_flow clicked during a gated TaskWait: accepted unstarted, frozen before the wait, full pair in the suffix after one notice; restart and undo keep it", async () => {
    const h = createHarness();
    const { runtime, requests } = h;
    h.responses.push(
      { content: [taskCall("call-task-1")], stopReason: "toolUse" },
      { content: [taskWaitCall("call-wait-1")], stopReason: "toolUse" },
      { content: [{ type: "text", text: "done after wait" }] },
    );
    const running = runtime.prompt("Start the inspection.", "initial-user", "turn-1");
    try {
      await vi.waitFor(() => {
        expect(h.events.some((e) => e.type === "tool_start" && e.toolName === "TaskWait")).toBe(true);
        expect(runs.instances.length).toBe(1);
      });
      const clickRows = h.durableRows();
      const safeRowId = clickRows.filter((r) => r.role === "tool" && r.toolName === "Task").at(-1)!.id;

      // Click twice: accepted, coalesced, and not started while busy.
      expect(await runtime.rebuildContext()).toBe(true);
      expect(await runtime.rebuildContext()).toBe(true);
      expect(h.starts()).toEqual([]);
      expect(h.compactions).toEqual([]);
      expect(requests).toHaveLength(2);

      settleRun(0, FULL_REPORT);
      await running;

      // The drain ran at the original boundary. Physical packaging: the
      // checkpoint files through the drain capture's tail (the TaskWait
      // result row). Logical cutoff: the frozen click prefix sits before
      // the notice; the exact raw wait pair sits after it.
      expect(h.starts()).toEqual([{ type: "compaction_start", reason: "manual", strategy: "task_flow" }]);
      expect(h.compactions).toHaveLength(1);
      const checkpoint = h.compactions[0]!;
      const waitRowId = h.durableRows().find(
        (r) => r.role === "tool" && r.toolCallId === "call-wait-1",
      )!.id;
      expect(checkpoint.throughMessageId).toBe(waitRowId);
      expect(checkpoint.throughMessageId).not.toBe(safeRowId);
      // The divider's logical anchor is the frozen click-time cut, while
      // the durable filing boundary above stays the drain capture tail.
      expect(checkpoint.logicalThroughMessageId).toBe(safeRowId);
      const { prefix, suffix } = splitAtNotice(checkpoint.retainedTail as AgentMessage[]);
      const prefixJson = JSON.stringify(prefix);
      expect(prefixJson).not.toContain(FULL_REPORT);
      expect(prefixJson).not.toContain("call-wait-1");
      expect(messagesContaining(suffix, FULL_REPORT)).toBe(1);
      const tailWaitIdx = assistantIndexOf(suffix, "call-wait-1");
      expect(tailWaitIdx).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(suffix[tailWaitIdx])).toContain('"name":"TaskWait"');
      const tailWaitResult = recordOf(suffix[tailWaitIdx + 1]);
      expect(tailWaitResult?.role).toBe("toolResult");
      expect(tailWaitResult?.toolCallId).toBe("call-wait-1");
      expect(recordOf(tailWaitResult?.details)?.status).toBe("completed");
      expect(JSON.stringify(suffix[tailWaitIdx + 1])).toContain(FULL_REPORT);
      expect(JSON.stringify(suffix)).not.toContain("[historical delegation record] callId=call-wait-1");

      // R3 (the request after the wait) carries the exact TaskWait pair,
      // report intact, once, after the single notice.
      expect(requests).toHaveLength(3);
      const r3 = requests[2]!;
      const serialized = JSON.stringify(r3);
      expect(messagesContaining(r3, FULL_REPORT)).toBe(1);
      expect(noticeIndexes(r3)).toHaveLength(1);
      const waitIdx = assistantIndexOf(r3, "call-wait-1");
      expect(waitIdx).toBeGreaterThan(noticeIndexes(r3)[0]!);
      expect((r3[waitIdx] as any).content).toContainEqual(taskWaitCall("call-wait-1"));
      const waitResult = r3[waitIdx + 1] as any;
      expect(waitResult.role).toBe("toolResult");
      expect(waitResult.toolCallId).toBe("call-wait-1");
      expect(waitResult.toolName).toBe("TaskWait");
      expect(waitResult.details?.status).toBe("completed");
      expect(serialized).not.toContain("[historical delegation record] callId=call-wait-1");
    } finally {
      var savedRows = h.durableRows();
      var savedCompactions = [...h.compactions];
      await runtime.dispose();
    }

    // Restart from the durable line + checkpoint chain: the same request
    // shape survives, then undo restores the raw pair with no notice.
    const h2 = createHarness({ history: savedRows, compactions: savedCompactions });
    try {
      h2.responses.push({ content: [{ type: "text", text: "after restart" }] });
      await h2.runtime.prompt("Continue after restart.", "restart-user", "turn-restart");
      const restarted = h2.requests[0]!;
      expect(noticeIndexes(restarted)).toHaveLength(1);
      expect(messagesContaining(restarted, FULL_REPORT)).toBe(1);
      const rwIdx = assistantIndexOf(restarted, "call-wait-1");
      expect(rwIdx).toBeGreaterThan(noticeIndexes(restarted)[0]!);
      expect(toolResultOf(restarted, "call-wait-1")?.details?.status).toBe("completed");

      expect(await h2.runtime.undoContextRebuild()).toBe(true);
      h2.responses.push({ content: [{ type: "text", text: "after undo" }] });
      await h2.runtime.prompt("Continue after undo.", "undo-user", "turn-undo");
      const undone = h2.requests[1]!;
      expect(noticeIndexes(undone)).toEqual([]);
      expect(messagesContaining(undone, FULL_REPORT)).toBe(1);
      expect(assistantIndexOf(undone, "call-wait-1")).toBeGreaterThanOrEqual(0);
    } finally {
      await h2.runtime.dispose();
    }
  }, 30_000);

  it("concurrent batch: a sibling that returns first does not split the batch at the frozen boundary", async () => {
    const siblingGate = deferred();
    const siblingStarted = deferred();
    const h = createHarness({
      pluginExecute: async () => {
        siblingStarted.resolve();
        await siblingGate.promise;
        return { ok: true, content: { content: [{ type: "text", text: SIBLING_FULL }], details: {} } };
      },
    });
    const { runtime, requests } = h;
    h.responses.push(
      { content: [taskCall("call-task-2")], stopReason: "toolUse" },
      {
        content: [
          { type: "toolCall", id: "call-sibling-2", name: "Bash", arguments: { command: "true" } },
          taskWaitCall("call-wait-2"),
        ],
        stopReason: "toolUse",
      },
      { content: [{ type: "text", text: "done after batch" }] },
    );
    const running = runtime.prompt("Start the batch.", "batch-user", "turn-1");
    try {
      await siblingStarted.promise;
      await vi.waitFor(() => expect(runs.instances.length).toBe(1));
      // Sibling returns first, while TaskWait is still gated: the click lands
      // with one result of the batch already finished.
      siblingGate.resolve();
      await vi.waitFor(() => {
        expect(h.events.some((e) =>
          e.type === "tool_end" && e.toolCallId === "call-sibling-2" &&
          JSON.stringify(e.result ?? "").includes(SIBLING_FULL),
        )).toBe(true);
      });
      const safeRowId = h.durableRows().filter((r) => r.role === "tool" && r.toolName === "Task").at(-1)!.id;

      expect(await runtime.rebuildContext()).toBe(true);
      expect(h.starts()).toEqual([]);
      expect(h.compactions).toEqual([]);

      settleRun(0, FULL_REPORT);
      await running;

      expect(h.compactions).toHaveLength(1);
      const checkpoint = h.compactions[0]!;
      // Physical packaging files through the drain capture tail (the last
      // batch result row); logically the whole batch is after the notice,
      // excluded from the projected prefix — not just the wait.
      const batchWaitRowId = h.durableRows().find(
        (r) => r.role === "tool" && r.toolCallId === "call-wait-2",
      )!.id;
      expect(checkpoint.throughMessageId).toBe(batchWaitRowId);
      expect(checkpoint.throughMessageId).not.toBe(safeRowId);
      const { prefix, suffix } = splitAtNotice(checkpoint.retainedTail as AgentMessage[]);
      const prefixJson = JSON.stringify(prefix);
      expect(prefixJson).not.toContain(FULL_REPORT);
      expect(prefixJson).not.toContain(SIBLING_FULL);
      expect(prefixJson).not.toContain("call-wait-2");
      expect(prefixJson).not.toContain("call-sibling-2");
      // The raw batch survives whole after the notice.
      const tailBatchIdx = assistantIndexOf(suffix, "call-wait-2");
      expect(tailBatchIdx).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(suffix[tailBatchIdx])).toContain('"name":"TaskWait"');
      expect(JSON.stringify(suffix[tailBatchIdx])).toContain('"name":"Bash"');
      const tailResults = [suffix[tailBatchIdx + 1], suffix[tailBatchIdx + 2]]
        .map((m) => recordOf(m));
      expect(tailResults.map((r) => r?.role)).toEqual(["toolResult", "toolResult"]);
      expect(new Set(tailResults.map((r) => r?.toolCallId))).toEqual(
        new Set(["call-wait-2", "call-sibling-2"]),
      );
      expect(JSON.stringify(suffix[tailBatchIdx + 1 + tailResults.findIndex((r) => r?.toolCallId === "call-wait-2")])).toContain(FULL_REPORT);
      expect(JSON.stringify(suffix[tailBatchIdx + 1 + tailResults.findIndex((r) => r?.toolCallId === "call-sibling-2")])).toContain(SIBLING_FULL);
      expect(JSON.stringify(suffix)).not.toContain("[historical delegation record] callId=call-wait-2");

      const r3 = requests[2]!;
      expect(messagesContaining(r3, FULL_REPORT)).toBe(1);
      expect(messagesContaining(r3, SIBLING_FULL)).toBe(1);
      expect(noticeIndexes(r3)).toHaveLength(1);
      const batchIdx = assistantIndexOf(r3, "call-wait-2");
      expect(batchIdx).toBeGreaterThan(noticeIndexes(r3)[0]!);
      // Both results stay attached to their one assistant message, verbatim.
      const results = [r3[batchIdx + 1], r3[batchIdx + 2]] as any[];
      expect(results.map((r) => r.role)).toEqual(["toolResult", "toolResult"]);
      expect(new Set(results.map((r) => r.toolCallId))).toEqual(new Set(["call-wait-2", "call-sibling-2"]));
      const waitResult = results.find((r) => r.toolCallId === "call-wait-2");
      expect(waitResult.details?.status).toBe("completed");
      expect(JSON.stringify(waitResult)).toContain(FULL_REPORT);
      const siblingResult = results.find((r) => r.toolCallId === "call-sibling-2");
      expect(JSON.stringify(siblingResult)).toContain(SIBLING_FULL);
    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it("message_flow clicked mid-current-turn: prior turn keeps final-reply selection, current closed portion keeps progress/receipts, suffix stays full, and a later steer cannot move the boundary", async () => {
    const h = createHarness({
      pluginExecute: async () => ({
        ok: true, content: { content: [{ type: "text", text: "PRIOR-RECEIPT-BODY" }], details: {} },
      }),
    });
    const { runtime, requests } = h;
    h.responses.push(
      // Prior ended turn: progress + receipt, then the final reply.
      {
        content: [
          { type: "text", text: "PRIOR-PROGRESS" },
          { type: "toolCall", id: "call-prior-probe", name: "Bash", arguments: { command: "true" } },
        ],
        stopReason: "toolUse",
      },
      { content: [{ type: "text", text: "PRIOR-FINAL" }] },
      // Current turn: progress, Task (closed portion), then gated TaskWait.
      {
        content: [
          { type: "text", text: "CURRENT-PROGRESS-1" },
          taskCall("call-task-mf"),
        ],
        stopReason: "toolUse",
      },
      {
        content: [
          { type: "text", text: "CURRENT-PROGRESS-2" },
          taskWaitCall("call-wait-mf"),
        ],
        stopReason: "toolUse",
      },
      { content: [{ type: "text", text: "done after steer" }] },
    );

    await runtime.prompt("Prior work please.", "prior-user", "turn-prior");
    const running = runtime.prompt("Current work please.", "current-user", "turn-current");
    try {
      await vi.waitFor(() => {
        expect(h.events.some((e) => e.type === "tool_start" && e.toolName === "TaskWait")).toBe(true);
      });
      const safeRowId = h.durableRows().filter((r) => r.role === "tool" && r.toolName === "Task").at(-1)!.id;

      expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
      expect(h.starts()).toEqual([]);
      expect(h.compactions).toEqual([]);

      // A steer admitted after the click wakes the wait; it must not pull
      // the frozen boundary forward to include itself or the wait result.
      const steerText = "STEER-AFTER-CLICK";
      const steer = runtime.steer(
        { text: steerText },
        "turn-current",
        {
          id: "steer-row-mf", role: "user", content: steerText,
          createdAt: new Date().toISOString(), steering: true,
        } as UiMessage,
      );
      expect(steer.accepted).toBe(true);

      // The steer wakes the wait (interrupted result); the delegate itself
      // keeps running until the turn-end auto-wait, so settle it only after
      // the post-steer request (R5) has been sent and captured.
      await vi.waitFor(() => expect(requests.length).toBe(5));
      settleRun(0, "late report after steer");
      await running;

      expect(requests).toHaveLength(6);
      const r5 = requests[4]!;
      const serialized = JSON.stringify(r5);

      // Prior ended turn: final reply only.
      expect(serialized).toContain("PRIOR-FINAL");
      expect(serialized).not.toContain("PRIOR-PROGRESS");
      expect(serialized).not.toContain("PRIOR-RECEIPT-BODY");
      // Current turn's safely closed portion: progress and the Task receipt.
      expect(serialized).toContain("CURRENT-PROGRESS-1");
      expect(serialized).toContain("[historical delegation record] callId=call-task-mf");
      // Suffix: the unfinished assistant (its progress text included) and
      // the full TaskWait pair, then the steer exactly once.
      expect(serialized).toContain("CURRENT-PROGRESS-2");
      expect(occurrences(serialized, steerText)).toBe(1);
      const waitIdx = assistantIndexOf(r5, "call-wait-mf");
      expect(waitIdx).toBeGreaterThan(0);
      const waitResult = r5[waitIdx + 1] as any;
      expect(waitResult.role).toBe("toolResult");
      expect(waitResult.toolCallId).toBe("call-wait-mf");
      expect(waitResult.details?.status).toBe("interrupted");
      const steerIdx = r5.findIndex((m) => JSON.stringify(m).includes(steerText));
      expect(steerIdx).toBeGreaterThan(waitIdx + 1);

      // Mixed behavior gets an accurate notice, not the blanket claim that
      // every progress note and receipt before the boundary was dropped.
      expect(noticeIndexes(r5)).toHaveLength(1);
      const noticeIdx = noticeIndexes(r5)[0]!;
      expect(noticeIdx).toBeLessThan(waitIdx);
      const noticeText = JSON.stringify(r5[noticeIdx]!);
      expect(noticeText).not.toContain("progress notes, reasoning, and every ordinary tool");
      expect(noticeText).not.toContain("every ordinary tool, delegation, and checklist record are not");

      // Physical packaging files through the drain capture tail (the steer
      // row or the wait-result row, whichever the capture closed on);
      // logically the frozen prefix sits before the notice.
      expect(h.compactions).toHaveLength(1);
      const checkpoint = h.compactions[0]!;
      const mfRows = h.durableRows();
      const mfWaitRowId = mfRows.find(
        (r) => r.role === "tool" && r.toolCallId === "call-wait-mf",
      )!.id;
      expect([ "steer-row-mf", mfWaitRowId ]).toContain(checkpoint.throughMessageId);
      expect(checkpoint.throughMessageId).not.toBe(safeRowId);
      expect(checkpoint.logicalThroughMessageId).toBe(safeRowId);
      expect(mfRows.findIndex((r) => r.id === checkpoint.throughMessageId))
        .toBeGreaterThan(mfRows.findIndex((r) => r.id === safeRowId));
      const { prefix, suffix } = splitAtNotice(checkpoint.retainedTail as AgentMessage[]);
      const prefixJson = JSON.stringify(prefix);
      // Before the notice: closed portions only — prior final reply and the
      // current turn's progress + Task receipt. No steer, no wait, no
      // current-turn progress past the Task call.
      expect(prefixJson).toContain("CURRENT-PROGRESS-1");
      expect(prefixJson).toContain("PRIOR-FINAL");
      expect(prefixJson).toContain("[historical delegation record] callId=call-task-mf");
      expect(prefixJson).not.toContain(steerText);
      expect(prefixJson).not.toContain("CURRENT-PROGRESS-2");
      expect(prefixJson).not.toContain("PRIOR-PROGRESS");
      expect(prefixJson).not.toContain("PRIOR-RECEIPT-BODY");
      expect(prefixJson).not.toContain("call-wait-mf");
      // After the notice: the raw unfinished assistant, the exact TaskWait
      // pair, and the steer exactly once.
      const suffixJson = JSON.stringify(suffix);
      expect(suffixJson).toContain("CURRENT-PROGRESS-2");
      const tailWaitIdx = assistantIndexOf(suffix, "call-wait-mf");
      expect(tailWaitIdx).toBeGreaterThanOrEqual(0);
      expect(JSON.stringify(suffix[tailWaitIdx])).toContain('"name":"TaskWait"');
      const tailWaitResult = recordOf(suffix[tailWaitIdx + 1]);
      expect(tailWaitResult?.role).toBe("toolResult");
      expect(tailWaitResult?.toolCallId).toBe("call-wait-mf");
      expect(recordOf(tailWaitResult?.details)?.status).toBe("interrupted");

    } finally {
      await runtime.dispose();
    }
  }, 30_000);

  it.each(["message_flow", "task_flow"] as const)(
    "%s clicked during unsettled streaming text: the settled (aborted) text survives raw in the suffix and across restart, never in the projected prefix",
    async (mode) => {
    const STREAMED_FULL = "STREAMED-UNSETTLED-TEXT-4d2e";
    const stream = createAssistantMessageEventStream();
    const h = createHarness();
    const { runtime, requests } = h;
    h.responses.push(
      { stream },
      { content: [{ type: "text", text: "after the stream" }] },
    );

    const running = runtime.prompt("Stream please.", "stream-user", "turn-stream");
    const settled = running.then(() => "settled", () => "rejected");
    try {
      await vi.waitFor(() => expect(requests.length).toBe(1));
      const partial = assistantMessage([{ type: "text", text: STREAMED_FULL }], "stop");
      stream.push({ type: "start", partial });
      stream.push({ type: "text_start", contentIndex: 0, partial } as never);
      stream.push({ type: "text_delta", contentIndex: 0, delta: STREAMED_FULL, partial });

      // Click while the reply is still streaming: accepted, unstarted.
      if (mode === "message_flow") {
        expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
      } else {
        expect(await runtime.rebuildContext()).toBe(true);
      }
      expect(h.starts()).toEqual([]);
      expect(h.compactions).toEqual([]);

      // The stream settles as aborted; the text it already produced is real
      // session history and must not vanish behind the frozen boundary.
      const final = assistantMessage([{ type: "text", text: STREAMED_FULL }], "aborted");
      stream.push({ type: "text_delta", contentIndex: 0, delta: "", partial: final });
      // An aborted stream terminates with an `error` event (reason
      // "aborted"), not `done`: that is the pi-ai event protocol shape.
      stream.push({ type: "error", reason: "aborted", error: final });
      stream.end(final);
      await settled;

      await runtime.prompt("Continue after the stream.", "after-stream-user", "turn-after-stream");
      expect(requests).toHaveLength(2);
      const r2 = requests[1]!;
      const serialized = JSON.stringify(r2);
      expect(occurrences(serialized, STREAMED_FULL)).toBe(1);
      expect(noticeIndexes(r2)).toHaveLength(1);
      const streamedIdx = r2.findIndex((m) => JSON.stringify(m).includes(STREAMED_FULL));
      expect(streamedIdx).toBeGreaterThan(noticeIndexes(r2)[0]!);

      expect(h.compactions).toHaveLength(1);
      const checkpoint = h.compactions[0]!;
      // Physical packaging files through the drain capture tail — the
      // visible-only aborted row itself, source-stamped against that same
      // boundary: the splice finds it by the replayable count through it
      // in both views, so no fallback filing at an earlier row is needed.
      // Logically the streamed text sits after the notice, never in the
      // projected prefix.
      const streamRows = h.durableRows();
      const abortedIdx = streamRows.findIndex((r) => r.status === "aborted");
      expect(abortedIdx).toBeGreaterThanOrEqual(0);
      expect(streamRows[abortedIdx]!.content).toContain(STREAMED_FULL);
      expect(checkpoint.throughMessageId).toBe(streamRows[abortedIdx]!.id);
      expect(checkpoint.source?.throughMessageId).toBe(streamRows[abortedIdx]!.id);
      const { prefix, suffix } = splitAtNotice(checkpoint.retainedTail as AgentMessage[]);
      expect(JSON.stringify(prefix)).not.toContain(STREAMED_FULL);
      expect(messagesContaining(suffix, STREAMED_FULL)).toBe(1);
    } finally {
      var savedRows = h.durableRows();
      var savedCompactions = [...h.compactions];
      await runtime.dispose();
    }

    // Restart from the durable line: the aborted row keeps its status, the
    // checkpoint replays its packaged suffix, and the next request carries
    // the streamed text exactly once, behind the single notice.
    const h2 = createHarness({ history: savedRows, compactions: savedCompactions });
    try {
      h2.responses.push({ content: [{ type: "text", text: "after restart" }] });
      await h2.runtime.prompt("Continue after restart.", "restart-stream-user", "turn-restart-stream");
      const restarted = h2.requests[0]!;
      expect(messagesContaining(restarted, STREAMED_FULL)).toBe(1);
      expect(noticeIndexes(restarted)).toHaveLength(1);
      const streamedIdx = restarted.findIndex((m) => JSON.stringify(m).includes(STREAMED_FULL));
      expect(streamedIdx).toBeGreaterThan(noticeIndexes(restarted)[0]!);
    } finally {
      await h2.runtime.dispose();
    }
    },
  );

  it.each(["message_flow", "task_flow"] as const)(
    "%s clicked during unsettled streaming after a completed tool batch: aborted settle is the final capture row, batch folds in the prefix, streamed text once after the notice in-session and after restart",
    async (mode) => {
    const STREAMED_FULL = "STREAMED-AFTER-BATCH-9b1c";
    const PROBE_BODY = "PROBE-BATCH-BODY-51aa";
    const stream = createAssistantMessageEventStream();
    const h = createHarness({
      pluginExecute: async () => ({
        ok: true,
        content: { content: [{ type: "text", text: PROBE_BODY }], details: {} },
      }),
    });
    const { runtime, requests } = h;
    h.responses.push(
      {
        content: [
          { type: "toolCall", id: "call-probe-batch", name: "Bash", arguments: { command: "true" } },
        ],
        stopReason: "toolUse",
      },
      { stream },
      { content: [{ type: "text", text: "after the stream" }] },
    );

    const running = runtime.prompt("Probe then stream please.", "batch-stream-user", "turn-batch-stream");
    const settled = running.then(() => "settled", () => "rejected");
    try {
      await vi.waitFor(() => expect(requests.length).toBe(2));
      const partial = assistantMessage([{ type: "text", text: STREAMED_FULL }], "stop");
      stream.push({ type: "start", partial });
      stream.push({ type: "text_start", contentIndex: 0, partial } as never);
      stream.push({ type: "text_delta", contentIndex: 0, delta: STREAMED_FULL, partial });

      if (mode === "message_flow") {
        expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
      } else {
        expect(await runtime.rebuildContext()).toBe(true);
      }
      expect(h.starts()).toEqual([]);
      expect(h.compactions).toEqual([]);

      const final = assistantMessage([{ type: "text", text: STREAMED_FULL }], "aborted");
      stream.push({ type: "text_delta", contentIndex: 0, delta: "", partial: final });
      stream.push({ type: "error", reason: "aborted", error: final });
      stream.end(final);
      await settled;

      await runtime.prompt("Continue after the stream.", "after-batch-stream-user", "turn-after-batch-stream");
      expect(requests).toHaveLength(3);
      const r3 = requests[2]!;
      const serialized = JSON.stringify(r3);
      expect(occurrences(serialized, STREAMED_FULL)).toBe(1);
      expect(noticeIndexes(r3)).toHaveLength(1);
      const streamedIdx = r3.findIndex((m) => JSON.stringify(m).includes(STREAMED_FULL));
      expect(streamedIdx).toBeGreaterThan(noticeIndexes(r3)[0]!);
      expect(serialized).toContain("[historical tool record] callId=call-probe-batch");
      expect(serialized).not.toContain(PROBE_BODY);
      expect(assistantIndexOf(r3, "call-probe-batch")).toBe(-1);

      expect(h.compactions).toHaveLength(1);
      const checkpoint = h.compactions[0]!;
      const abortedRowId = h.durableRows().find((r) => r.status === "aborted")!.id;
      expect(checkpoint.throughMessageId).toBe(abortedRowId);
      expect(checkpoint.source?.throughMessageId).toBe(abortedRowId);
      const { prefix, suffix } = splitAtNotice(checkpoint.retainedTail as AgentMessage[]);
      expect(JSON.stringify(prefix)).not.toContain(STREAMED_FULL);
      expect(JSON.stringify(prefix)).toContain("[historical tool record] callId=call-probe-batch");
      expect(messagesContaining(suffix, STREAMED_FULL)).toBe(1);
    } finally {
      var savedRows = h.durableRows();
      var savedCompactions = [...h.compactions];
      await runtime.dispose();
    }

    const h2 = createHarness({ history: savedRows, compactions: savedCompactions });
    try {
      h2.responses.push({ content: [{ type: "text", text: "after restart" }] });
      await h2.runtime.prompt("Continue after restart.", "restart-batch-stream-user", "turn-restart-batch-stream");
      const restarted = h2.requests[0]!;
      const restartedJson = JSON.stringify(restarted);
      expect(messagesContaining(restarted, STREAMED_FULL)).toBe(1);
      expect(noticeIndexes(restarted)).toHaveLength(1);
      const streamedIdx = restarted.findIndex((m) => JSON.stringify(m).includes(STREAMED_FULL));
      expect(streamedIdx).toBeGreaterThan(noticeIndexes(restarted)[0]!);
      expect(restartedJson).toContain("[historical tool record] callId=call-probe-batch");
      expect(restartedJson).not.toContain(PROBE_BODY);
      expect(assistantIndexOf(restarted, "call-probe-batch")).toBe(-1);
    } finally {
      await h2.runtime.dispose();
    }
    },
  );

  it("append failure at the drain leaves the live context unchanged: nothing installed, raw pair still served", async () => {
    const h = createHarness({ failAppendCompaction: true });
    const { runtime, requests } = h;
    h.responses.push(
      { content: [taskCall("call-task-f")], stopReason: "toolUse" },
      { content: [taskWaitCall("call-wait-f")], stopReason: "toolUse" },
      { content: [{ type: "text", text: "done after wait" }] },
    );
    const running = runtime.prompt("Start the inspection.", "fail-user", "turn-fail");
    try {
      await vi.waitFor(() => {
        expect(h.events.some((e) => e.type === "tool_start" && e.toolName === "TaskWait")).toBe(true);
        expect(runs.instances.length).toBe(1);
      });
      expect(await runtime.rebuildContext()).toBe(true);
      expect(h.starts()).toEqual([]);

      settleRun(0, FULL_REPORT);
      await running;

      // The drain attempted the rebuild and failed to append: no checkpoint
      // was accepted, and the turn's live context is the raw conversation.
      expect(h.events.some((e) => e.type === "compaction_end" && e.ok === false)).toBe(true);
      expect(h.compactions).toEqual([]);
      expect(requests).toHaveLength(3);
      const r3 = requests[2]!;
      expect(noticeIndexes(r3)).toEqual([]);
      expect(messagesContaining(r3, FULL_REPORT)).toBe(1);
      const waitIdx = assistantIndexOf(r3, "call-wait-f");
      expect(waitIdx).toBeGreaterThanOrEqual(0);
      expect(toolResultOf(r3, "call-wait-f")?.details?.status).toBe("completed");
    } finally {
      await runtime.dispose();
    }
  }, 30_000);
});
