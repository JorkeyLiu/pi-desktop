import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
  type CommandShellOption,
  type ContextCompactionRecord,
  type SessionThinkingLevel,
  type UiMessage,
} from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import type { RuntimeProviderConfig } from "./runtime.js";
import {
  MESSAGE_FLOW_BOUNDARY_NOTICE,
  TASK_FLOW_BOUNDARY_NOTICE,
} from "./task-flow-rebuild.js";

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

function createRuntime(
  history: UiMessage[],
  host: { call: ReturnType<typeof vi.fn> } = { call: vi.fn().mockResolvedValue(undefined) },
): DesktopAgentRuntime {
  return new DesktopAgentRuntime({
    host: host as never,
    sessionId: "session-1",
    provider,
    commandShell,
    thinkingLevel: "medium" as SessionThinkingLevel,
    history,
    projectPath: undefined,
    workspaceRoot: undefined,
    scratchDir: undefined,
    onEvent: vi.fn(),
  });
}

/** Point the runtime at one fake provider reply for the next request. */
function installReply(
  runtime: DesktopAgentRuntime,
  reply: AssistantMessage,
): void {
  const fakeModels = {
    streamSimple: () => {
      const stream = createAssistantMessageEventStream();
      queueMicrotask(() => {
        stream.push({ type: "start", partial: reply });
        stream.push({ type: "done", reason: reply.stopReason as never, message: reply });
        stream.end(reply);
      });
      return stream;
    },
  };
  Object.defineProperty(runtime as any, "models", {
    configurable: true,
    get: () => fakeModels,
    set: () => undefined,
  });
}

/** A provider reply the fake model stream settles with. */
function streamedReply(text: string, stopReason: AssistantMessage["stopReason"]): AssistantMessage {
  return {
    role: "assistant",
    content: text ? [{ type: "text", text }] : [],
    api: "openai-completions",
    provider: provider.id,
    model: provider.modelId,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: 1_785_196_800_000,
  } as unknown as AssistantMessage;
}

function appendedCheckpoints(host: { call: ReturnType<typeof vi.fn> }): ContextCompactionRecord[] {
  return host.call.mock.calls
    .filter(([method]) => method === "session.appendCompaction")
    .map(([, payload]) => (payload as { compaction: ContextCompactionRecord }).compaction);
}
/**
 * The projected rows of one rebuild tail, with the boundary notice out and the
 * wall-clock timestamp normalized away: a live row stamps `Date.now()` and the
 * same row reloaded stamps its `createdAt`, which is not a difference in what
 * the projection said.
 */
function projectedRows(tail: readonly AgentMessage[], notice: string): AgentMessage[] {
  const rows = tail.filter((message) => !JSON.stringify(message).includes(notice));
  return JSON.parse(
    JSON.stringify(rows, (key, value) => (key === "timestamp" ? undefined : value)),
  ) as AgentMessage[];
}

/** The persisted transcript rows of one turn whose response never completed. */
function unfinishedTurn(status: "error" | "aborted"): UiMessage[] {
  return [
    { id: "u1", role: "user", content: "explain", createdAt: "2026-07-28T00:00:00Z", status: "complete" },
    {
      id: "a1",
      role: "assistant",
      content: "half an answer",
      createdAt: "2026-07-28T00:00:01Z",
      status,
      ...(status === "error" ? { isError: true } : {}),
    },
  ];
}

describe("live and restored history are one transcript", () => {
  it("leaves an interrupted answer out of task flow on both sides", async () => {
    const liveHost = { call: vi.fn().mockResolvedValue(undefined) };
    const live = createRuntime([], liveHost);
    let liveTail: AgentMessage[];
    try {
      installReply(live, streamedReply("half an answer", "aborted"));
      await live.prompt({ text: "explain" }, "live-u1", "turn-1");
      expect(await live.requestTaskFlowRebuild()).toBe(true);
      liveTail = appendedCheckpoints(liveHost)[0]!.retainedTail as AgentMessage[];
    } finally {
      await live.dispose();
    }

    const reloadedHost = { call: vi.fn().mockResolvedValue(undefined) };
    const reloaded = createRuntime(unfinishedTurn("aborted"), reloadedHost);
    let reloadedTail: AgentMessage[];
    try {
      expect(await reloaded.requestTaskFlowRebuild()).toBe(true);
      reloadedTail = appendedCheckpoints(reloadedHost)[0]!.retainedTail as AgentMessage[];
    } finally {
      await reloaded.dispose();
    }

    // Task flow carries no interrupted frame, so the live turn leaves the text
    // out; the reloaded row is the same interruption and must read the same.
    expect(JSON.stringify(liveTail)).not.toContain("half an answer");
    expect(JSON.stringify(reloadedTail)).not.toContain("half an answer");
    // One projection of one history: both tails hold the same rows.
    expect(projectedRows(reloadedTail, TASK_FLOW_BOUNDARY_NOTICE)).toEqual(
      projectedRows(liveTail, TASK_FLOW_BOUNDARY_NOTICE),
    );
  });

  it("keeps a reloaded interrupted attempt's visible text as plain history", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    // The persisted row carries what the reader saw: the thinking it showed
    // before it streamed its text, and the interruption itself.
    const runtime = createRuntime(
      [
        {
          id: "u1",
          role: "user",
          content: "explain",
          createdAt: "2026-07-28T00:00:00Z",
          status: "complete",
        },
        {
          id: "a1",
          role: "assistant",
          content: "half an answer",
          thinking: "considering the question",
          createdAt: "2026-07-28T00:00:01Z",
          status: "aborted",
        },
        {
          id: "u2",
          role: "user",
          content: "continue",
          createdAt: "2026-07-28T00:00:02Z",
          status: "complete",
        },
      ],
      host,
    );
    try {
      expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
      const rows = projectedRows(
        appendedCheckpoints(host)[0]!.retainedTail as AgentMessage[],
        MESSAGE_FLOW_BOUNDARY_NOTICE,
      );
      const answer = rows.find((row) => row.role === "assistant");
      expect(JSON.stringify(answer)).toContain("half an answer");
      // The message flow keeps what a reader saw, not how the attempt ended:
      // the projection drops thinking, and the failure never travels.
      expect(JSON.stringify(answer)).not.toContain("considering the question");
      expect((answer as { content: unknown[] }).content).toEqual([
        { type: "text", text: "half an answer" },
      ]);
      expect((answer as { stopReason?: string }).stopReason).toBe("stop");
      // The row keeps the place it held between the two user turns, exactly
      // where the provider-safe view leaves it.
      expect(rows.map((row) => row.role)).toEqual(["user", "assistant", "user"]);
      expect(JSON.stringify(rows.at(-1))).toContain("continue");
    } finally {
      await runtime.dispose();
    }
  });

  it("records nothing for a failed attempt that showed nothing", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime(
      [
        {
          id: "u1",
          role: "user",
          content: "explain",
          createdAt: "2026-07-28T00:00:00Z",
          status: "complete",
        },
        {
          id: "a1",
          role: "assistant",
          content: "   ",
          createdAt: "2026-07-28T00:00:01Z",
          status: "error",
          isError: true,
        },
      ],
      host,
    );
    try {
      expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
      const rows = projectedRows(
        appendedCheckpoints(host)[0]!.retainedTail as AgentMessage[],
        MESSAGE_FLOW_BOUNDARY_NOTICE,
      );
      // An empty attempt is not history a reader could see, so neither the
      // message flow nor the provider view has anything to carry.
      expect(rows.map((row) => row.role)).toEqual(["user"]);
    } finally {
      await runtime.dispose();
    }
  });
});
