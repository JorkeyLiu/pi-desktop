import { describe, expect, it, vi } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import {
  type CommandShellOption,
  type ContextCompactionRecord,
  contextCompactionMark,
  type SessionThinkingLevel,
  type UiMessage,
} from "@pi-desktop/shared";
import { DesktopAgentRuntime } from "./runtime.js";
import type { RuntimeProviderConfig } from "./runtime.js";
import {
  HYBRID_BOUNDARY_NOTICE,
  MESSAGE_FLOW_BOUNDARY_NOTICE,
} from "./task-flow-rebuild.js";
import {
  HYBRID_FLOW_SUMMARY_MARKER,
  MESSAGE_FLOW_SUMMARY_MARKER,
  projectMessageFlow,
} from "./message-flow-projection.js";
import {
  TASK_FLOW_IMAGE_OMISSION_MARKER,
  TASK_FLOW_SUMMARY_MARKER,
  projectTaskFlow,
} from "./task-flow-projection.js";
import { COMPACTION_SOURCE_METHOD } from "./compaction-source.js";
import { compactionSourceResponder } from "./compaction-source-test-fixture.js";
import { loadedSkillDocumentDigests, skillDocumentDigest } from "./skill-context.js";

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

/** One turn with progress chatter, a real tool pair, and a final answer. */
const history: UiMessage[] = [
  {
    id: "u1",
    role: "user",
    content: "list the files",
    createdAt: "2026-07-28T00:00:00Z",
    status: "complete",
  },
  {
    id: "a1",
    role: "assistant",
    content: "Let me check the workspace first.",
    createdAt: "2026-07-28T00:00:01Z",
    status: "complete",
  },
  {
    id: "t1",
    role: "tool",
    content: "file-a\nfile-b",
    toolCallId: "call-1",
    toolName: "Bash",
    toolArgs: { command: "ls" },
    createdAt: "2026-07-28T00:00:02Z",
    status: "complete",
  },
  {
    id: "t2",
    role: "tool",
    content: "",
    toolResult: [
      { type: "text", text: "skill document body" },
      { type: "image", data: "SKILLIMAGE", mimeType: "image/png" },
    ],
    toolCallId: "skill-1",
    toolName: "Skill",
    toolArgs: { id: "demo" },
    createdAt: "2026-07-28T00:00:02Z",
    status: "complete",
  },
  {
    id: "a2",
    role: "assistant",
    content: "There are two files.",
    createdAt: "2026-07-28T00:00:03Z",
    status: "complete",
  },
];

function createRuntime(
  overrides: {
    history?: UiMessage[];
    compaction?: ContextCompactionRecord;
    compactions?: ContextCompactionRecord[];
    host?: { call: ReturnType<typeof vi.fn> };
  } = {},
) {
  // Rebuilds read the durable line before they phrase a checkpoint, so a fake
  // host has to answer that read with the same rows it handed the runtime.
  // The durable line is the test's own copy: rows a scenario sends after
  // construction are persisted (pushed here) exactly when the runtime
  // transcript takes them, modeling Main's own write.
  const durableMessages = [...(overrides.history ?? history)];
  const durable = compactionSourceResponder({
    messages: durableMessages,
    persistSystemRows: true,
    compactions:
      overrides.compactions ??
      (overrides.compaction ? [overrides.compaction] : []),
  });
  const provided = overrides.host;
  let hostServesLine = false;
  const call = provided
    ? vi.fn(async (method: string, payload: Record<string, unknown>, ...rest: unknown[]) => {
        const result = await (provided.call as unknown as (
          method: string,
          payload: Record<string, unknown>,
          ...rest: unknown[]
        ) => Promise<unknown>)(method, payload, ...rest);
        if (method === COMPACTION_SOURCE_METHOD) {
          if (result !== undefined) hostServesLine = true;
          return result !== undefined ? result : durable(method, payload);
        }
        if (hostServesLine) return result;
        if (method === "session.appendMessage") {
          await durable(method, payload);
        }
        if (method === "session.appendCompaction") {
          await durable(method, payload);
        }
        return result;
      })
    : vi.fn(durable);
  const runtime = new DesktopAgentRuntime({
    host: {
      call,
      onNotification: vi.fn(() => () => {}),
    } as never,
    sessionId: "session-1",
    provider,
    commandShell,
    thinkingLevel: "medium" as SessionThinkingLevel,
    history: overrides.history ?? history,
    compaction: overrides.compaction,
    compactions: overrides.compactions,
    compactionProvenance: true,
    projectPath: undefined,
    workspaceRoot: undefined,
    scratchDir: undefined,
    onEvent: vi.fn(),
  });
  (runtime as any).durableMessagesForTest = durableMessages;
  return runtime;
}

function appendedCheckpoints(host: {
  call: ReturnType<typeof vi.fn>;
}): ContextCompactionRecord[] {
  return host.call.mock.calls
    .filter(([method]) => method === "session.appendCompaction")
    .map(([, payload]) => (payload as { compaction: ContextCompactionRecord }).compaction);
}

/** How many times the retained tail carries a fixed notice. */
function noticeCount(tail: readonly AgentMessage[], notice: string): number {
  return tail.filter((message) => JSON.stringify(message).includes(notice))
    .length;
}

describe("context rebuild mode", () => {
  it("installs the one hybrid rebuild by default", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.requestTaskFlowRebuild()).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    expect(checkpoint.summary).toBe(HYBRID_FLOW_SUMMARY_MARKER);
    expect(checkpoint.details).toMatchObject({
      strategy: "task_flow",
      rebuildMode: "hybrid",
      retainedTailShape: "task_flow_v1",
      retainedTailMode: "completed_turn",
    });
    // The history ends at its finalized answer, so the hybrid cut rebuilds
    // it wholly as message flow: no task-flow receipts survive.
    expect(JSON.stringify(checkpoint.retainedTail)).not.toContain(
      "[historical tool record]",
    );
    expect(
      noticeCount(
        checkpoint.retainedTail as AgentMessage[],
        HYBRID_BOUNDARY_NOTICE,
      ),
    ).toBe(1);
    await runtime.dispose();
  });

  it("ignores a legacy message_flow request and installs hybrid, recording its mode", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    const mark = contextCompactionMark(checkpoint);
    expect(checkpoint.summary).toBe(HYBRID_FLOW_SUMMARY_MARKER);
    expect(checkpoint.details).toMatchObject({
      strategy: "task_flow",
      rebuildMode: "hybrid",
      retainedTailShape: "task_flow_v1",
      retainedTailMode: "completed_turn",
    });
    expect(mark.strategy).toBe("task_flow");
    expect(mark.rebuildMode).toBe("hybrid");
    expect(mark.taskFlow).toMatchObject({
      version: 1,
      preservedUsers: 1,
      preservedAssistants: 2,
      toolReceipts: 0,
      delegations: 0,
      skillCalls: 1,
      todoWrites: 0,
      hostedSearchReceipts: 0,
    });

    const tail = JSON.stringify(checkpoint.retainedTail);
    // The conversation and a successful Skill document survive; the work that produced them does not.
    expect(tail).toContain("list the files");
    expect(tail).toContain("There are two files.");
    expect(tail).not.toContain("Let me check the workspace first.");
    expect(tail).not.toContain("file-a");
    expect(tail).not.toContain("call-1");
    expect(tail).not.toContain("[historical tool record]");
    // A successful Skill load is kept as a real pair, minus its image bytes:
    // the loaded digest still derives from the rebuilt context.
    expect(tail).toContain("skill document body");
    expect(tail).not.toContain("SKILLIMAGE");
    expect(noticeCount(checkpoint.retainedTail as AgentMessage[], HYBRID_BOUNDARY_NOTICE)).toBe(
      1,
    );
    await runtime.dispose();
  });

  it("ignores the requested mode of a queued rebuild: hybrid is queued", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });
    const lifecycle = (runtime as any).contextCheckpoints;
    (runtime as any).agent.state.isStreaming = true;

    expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
    expect(lifecycle.queuedOperation).toBe("rebuild");
    expect(lifecycle.queuedRebuildMode).toBe("hybrid");
    expect(host.call).not.toHaveBeenCalled();

    // A second accepted request for the same queued rebuild changes nothing
    // about the projection: every new manual request installs hybrid.
    expect(await runtime.requestTaskFlowRebuild("task_flow")).toBe(true);
    expect(lifecycle.queuedRebuildMode).toBe("hybrid");

    (runtime as any).agent.state.isStreaming = false;
    expect(await (runtime as any).applyPendingContextOperation()).toBe(true);

    const checkpoints = appendedCheckpoints(host);
    expect(checkpoints).toHaveLength(1);
    expect(checkpoints[0]!.details).toMatchObject({
      strategy: "task_flow",
      rebuildMode: "hybrid",
    });
    expect(lifecycle.queued).toBe(false);
    await runtime.dispose();
  });

  it("keeps one checkpoint line when rebuilds repeat under legacy mode requests", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.requestTaskFlowRebuild("task_flow")).toBe(true);
    expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
    expect(await runtime.requestTaskFlowRebuild("task_flow")).toBe(true);

    const modes = appendedCheckpoints(host).map(
      (checkpoint) => (checkpoint.details as { rebuildMode?: string }).rebuildMode,
    );
    expect(modes).toEqual(["hybrid", "hybrid", "hybrid"]);
    // One rebuild line: the undo still resolves, and nothing is stacked.
    expect((runtime as any).contextCheckpoints.queued).toBe(false);
    expect(await runtime.undoContextRebuild()).toBe(true);
    await runtime.dispose();
  });

  it("undoes a message-flow rebuild back to the raw context without its notice", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });

    expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
    expect(await runtime.undoContextRebuild()).toBe(true);

    const restore = appendedCheckpoints(host)[1]!;
    expect(restore.details).toMatchObject({
      strategy: "context_restore",
      retainedTailShape: "context_restore_v1",
    });
    expect(restore.details).not.toHaveProperty("rebuildMode");
    expect(contextCompactionMark(restore)).not.toHaveProperty("rebuildMode");
    expect(
      JSON.stringify(restore.retainedTail).includes(MESSAGE_FLOW_BOUNDARY_NOTICE),
    ).toBe(false);
    await runtime.dispose();
  });

  it("keeps the asktool Q&A, attachment paths, and a turn with no final answer", async () => {
    const askHistory: UiMessage[] = [
      {
        id: "ask-u1",
        role: "user",
        content: "which colour",
        createdAt: "2026-07-28T00:00:00Z",
        status: "complete",
      },
      {
        id: "ask-a1",
        role: "assistant",
        content: "One quick question first.",
        createdAt: "2026-07-28T00:00:01Z",
        status: "complete",
      },
      {
        id: "ask-t1",
        role: "tool",
        content: "",
        toolResult: "blue, please",
        toolCallId: "ask-1",
        toolName: "asktool",
        toolArgs: { question: "red or blue?" },
        createdAt: "2026-07-28T00:00:02Z",
        status: "complete",
      },
      {
        id: "ask-a2",
        role: "assistant",
        content: "blue it is",
        createdAt: "2026-07-28T00:00:03Z",
        status: "complete",
      },
      {
        id: "img-u1",
        role: "user",
        content: "look at @/scratch/shot.png",
        createdAt: "2026-07-28T00:00:04Z",
        status: "complete",
        attachments: [
          {
            kind: "image",
            name: "shot.png",
            ref: "attachments/shot",
            mimeType: "image/png",
            inlinePath: "@/scratch/shot.png",
            data: "BASE64IMAGE",
          },
        ],
      },
      {
        id: "img-t1",
        role: "tool",
        content: "",
        toolResult: "no more files",
        toolCallId: "call-img",
        toolName: "Read",
        toolArgs: { path: "shot.png" },
        createdAt: "2026-07-28T00:00:05Z",
        status: "complete",
      },
    ];
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host, history: askHistory });

    expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);

    const checkpoint = appendedCheckpoints(host)[0]!;
    const tail = JSON.stringify(checkpoint.retainedTail);
    // The real question and the real answer stay a pair; the chatter that
    // introduced them does not.
    expect(tail).toContain("which colour");
    expect(tail).toContain("red or blue?");
    expect(tail).toContain("blue, please");
    expect(tail).toContain("blue it is");
    expect(tail).not.toContain("One quick question first.");
    // Attachment paths survive without their bytes.
    expect(tail).toContain("@/scratch/shot.png");
    expect(tail).not.toContain("BASE64IMAGE");
    // The last turn ends in tool activity after the finalized answer, so it
    // rebuilds as task flow behind the cut: the user's own message and the
    // synthesized carrier's receipt survive there.
    expect(checkpoint.details).toMatchObject({
      strategy: "task_flow",
      rebuildMode: "hybrid",
    });
    expect((checkpoint.details as { taskFlow: { preservedAssistants: number } }).taskFlow.preservedAssistants).toBe(3);
    await runtime.dispose();
  });

  it("keeps one Skill pair when a message-flow rebuild runs twice", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });
    try {
      expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
      expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);

      const checkpoints = appendedCheckpoints(host);
      expect(checkpoints).toHaveLength(2);
      for (const checkpoint of checkpoints) {
        const tail = JSON.stringify(checkpoint.retainedTail);
        expect(tail.split("skill document body").length - 1).toBe(1);
        expect(tail).not.toContain("SKILLIMAGE");
        expect(
          (checkpoint.details as { taskFlow: { skillCalls: number } }).taskFlow
            .skillCalls,
        ).toBe(1);
      }
    } finally {
      await runtime.dispose();
    }
  });

  it("replays a kept Skill body from a reopened checkpoint and still detects the loaded digest", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host });
    let checkpoint: ContextCompactionRecord;
    try {
      expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
      checkpoint = appendedCheckpoints(host)[0]!;
    } finally {
      await runtime.dispose();
    }

    const reopened = createRuntime({
      history,
      compaction: checkpoint,
      compactions: [checkpoint],
    });
    try {
      const rows = (reopened as any).liveSessionContext()
        .messages as AgentMessage[];
      const serialized = JSON.stringify(rows);
      // The reopened context is the persisted projection, not the raw history.
      expect(serialized).toContain("skill document body");
      expect(serialized).not.toContain("SKILLIMAGE");
      expect(serialized).not.toContain("file-a");
      // The retained body is exactly what the loaded-skill rule derives
      // suppression from, so skill dedup keeps working after a reopen.
      expect(
        loadedSkillDocumentDigests(rows).has(
          skillDocumentDigest("skill document body"),
        ),
      ).toBe(true);
    } finally {
      await reopened.dispose();
    }
  });
});

describe("projectMessageFlow stays a pure function of the transcript", () => {
  it("derives the same prefix on repeated calls over the same source", () => {
    const source = [
      {
        role: "user",
        content: "hello",
        timestamp: 1,
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "hi there" }],
        timestamp: 2,
      },
    ] as unknown as AgentMessage[];

    const first = projectMessageFlow(source);
    const second = projectMessageFlow(source);
    expect(JSON.stringify(second.messages)).toBe(JSON.stringify(first.messages));
    expect(second.stats).toEqual(first.stats);
  });

  it("keeps no receipt and no process text that both projections disagree on", () => {
    const source = [
      {
        role: "user",
        content: "go",
        timestamp: 1,
      },
      {
        role: "assistant",
        content: [
          { type: "text", text: "working" },
          { type: "toolCall", id: "call-1", name: "Bash", arguments: { command: "ls" } },
        ],
        timestamp: 2,
        stopReason: "toolUse",
      },
      {
        role: "toolResult",
        toolCallId: "call-1",
        toolName: "Bash",
        content: [{ type: "text", text: "a\nb" }],
        isError: false,
        timestamp: 3,
      },
    ] as unknown as AgentMessage[];

    const messageFlow = projectMessageFlow(source);
    const taskFlow = projectTaskFlow(source);

    expect(JSON.stringify(messageFlow.messages)).not.toContain("working");
    expect(JSON.stringify(messageFlow.messages)).not.toContain("call-1");
    expect(JSON.stringify(taskFlow.messages)).toContain("[historical tool record]");
    expect(JSON.stringify(messageFlow.messages)).not.toContain(
      TASK_FLOW_IMAGE_OMISSION_MARKER,
    );
  });
});

/** A provider reply the fake model stream settles with. */
function streamedReply(
  text: string,
  stopReason: "stop" | "error" | "aborted",
  errorMessage?: string,
): AssistantMessage {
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
    ...(errorMessage ? { errorMessage } : {}),
    timestamp: 1_785_196_800_000,
  } as unknown as AssistantMessage;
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

/** Roles and content a rebuilt tail carries, with the boundary notice out. */
function visibleRows(
  tail: readonly AgentMessage[],
  notice: string,
): Array<{ role: string; content: string }> {
  return tail
    .filter((message) => !JSON.stringify(message).includes(notice))
    .map((message) => ({
      role: message.role,
      content: JSON.stringify((message as { content?: unknown }).content),
    }));
}

/** The persisted transcript rows of one turn whose response never completed. */
function unfinishedTurn(status: "error" | "aborted"): UiMessage[] {
  return [
    {
      // A live session journals its model declarations as a system row; the
      // restored transcript carries the same row, so both sides start equal.
      id: "fail-sys",
      role: "system",
      content: "",
      createdAt: "2026-07-28T00:00:00Z",
      modelSystem: {
        version: 1,
        messageJson: JSON.stringify({
          role: "system",
          content: "system rules",
          timestamp: 1,
        }),
        beforeMessageId: "fail-u1",
      },
    },
    {
      id: "fail-u1",
      role: "user",
      content: "explain",
      createdAt: "2026-07-28T00:00:00Z",
      status: "complete",
    },
    {
      id: "fail-a1",
      role: "assistant",
      content: "half an answer",
      createdAt: "2026-07-28T00:00:01Z",
      status,
      ...(status === "error" ? { isError: true } : {}),
    },
  ];
}

/**
 * The durable rows a live prompt + streamed reply settle as, mirroring
 * `unfinishedTurn` (system journal row first): Main persists exactly
 * these when the turn settles, so the capture reads them.
 */
function liveTurnRows(status: "error" | "aborted"): UiMessage[] {
  return [
    // No system row: the prompt's own request already journaled and
    // persisted it through `session.appendMessage` (the harness feeds
    // that to this line), so only the settled rows are added here.
    {
      id: "live-user",
      role: "user",
      content: "explain",
      createdAt: "2026-07-28T00:00:00Z",
      status: "complete",
    },
    {
      id: "live-answer",
      role: "assistant",
      content: "half an answer",
      createdAt: "2026-07-28T00:00:01Z",
      status,
      responseFinality: "non_final",
      ...(status === "error" ? { isError: true } : {}),
    },
  ];
}

describe("hybrid rebuild and the visible history provider replay drops", () => {
  it("keeps a live failed turn's visible text as plain history when no response ever finalized", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host, history: [] });
    installReply(runtime, streamedReply("half an answer", "error", "invalid api key"));

    try {
      await runtime.prompt({ text: "explain" }, "live-user", "turn-live");
      (runtime as any).durableMessagesForTest.push(...liveTurnRows("error"));

      expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);

      const checkpoint = appendedCheckpoints(host)[0]!;
      const tail = JSON.stringify(checkpoint.retainedTail);
      expect(tail).toContain("explain");
      // The failed frame is provider-refused and no response finalized, so
      // the whole history is the task slice. The slice never cuts at it, but
      // carries its visible text as plain history: the words the reader saw
      // survive, the failure that made the frame refused does not.
      expect(tail).toContain("half an answer");
      expect(tail).not.toContain("invalid api key");
      expect(
        (
          checkpoint.retainedTail as Array<{
            stopReason?: string;
            responseFinality?: string;
          }>
        ).some(
          (message) =>
            message.stopReason === "stop" &&
            message.responseFinality === "non_final",
        ),
      ).toBe(true);
      expect(
        (checkpoint.retainedTail as Array<{ stopReason?: string }>).some(
          (message) => message.stopReason === "error",
        ),
      ).toBe(false);
      // The journal's system row is carried by the checkpoint journal, not
      // counted by the task slice. The failed reply itself is preserved as
      // plain assistant history, so nothing the slice read is dropped.
      expect(
        (checkpoint.details as { taskFlow: Record<string, unknown> }).taskFlow,
      ).toMatchObject({
        sourceMessages: 3,
        projectedMessages: 2,
        preservedUsers: 1,
        preservedAssistants: 1,
        droppedMessages: 0,
      });
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps the same failed turn's visible text in the hybrid task slice", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    const runtime = createRuntime({ host, history: [] });
    installReply(runtime, streamedReply("half an answer", "error", "invalid api key"));

    try {
      await runtime.prompt({ text: "explain" }, "live-user", "turn-live");
      (runtime as any).durableMessagesForTest.push(...liveTurnRows("error"));
      expect(await runtime.requestTaskFlowRebuild()).toBe(true);

      const checkpoint = appendedCheckpoints(host)[0]!;
      const tail = JSON.stringify(checkpoint.retainedTail);
      expect(tail).toContain("explain");
      // No response finalized, so the whole history is the task slice. The
      // failed frame never becomes the cut, and its visible text rides the
      // slice as plain history instead of vanishing with the refused frame.
      expect(tail).toContain("half an answer");
      expect(
        (checkpoint.details as { taskFlow: { preservedAssistants: number } }).taskFlow
          .preservedAssistants,
      ).toBe(1);
    } finally {
      await runtime.dispose();
    }
  });

  it("rebuilds the same rows after a reload as it does before one", async () => {
    const liveHost = { call: vi.fn().mockResolvedValue(undefined) };
    const live = createRuntime({ host: liveHost, history: [] });
    installReply(live, streamedReply("half an answer", "error", "invalid api key"));
    let liveCheckpoint: ContextCompactionRecord;
    try {
      await live.prompt({ text: "explain" }, "live-user", "turn-live");
      (live as any).durableMessagesForTest.push(...liveTurnRows("error"));
      expect(await live.requestTaskFlowRebuild("message_flow")).toBe(true);
      liveCheckpoint = appendedCheckpoints(liveHost)[0]!;
    } finally {
      await live.dispose();
    }

    const reloadedHost = { call: vi.fn().mockResolvedValue(undefined) };
    const reloaded = createRuntime({ host: reloadedHost, history: unfinishedTurn("error") });
    let reloadedCheckpoint: ContextCompactionRecord;
    try {
      expect(await reloaded.requestTaskFlowRebuild("message_flow")).toBe(true);
      reloadedCheckpoint = appendedCheckpoints(reloadedHost)[0]!;
    } finally {
      await reloaded.dispose();
    }

    expect(
      visibleRows(reloadedCheckpoint.retainedTail as AgentMessage[], HYBRID_BOUNDARY_NOTICE),
    ).toEqual(
      visibleRows(liveCheckpoint.retainedTail as AgentMessage[], HYBRID_BOUNDARY_NOTICE),
    );
    expect((reloadedCheckpoint.details as { taskFlow: unknown }).taskFlow).toEqual(
      (liveCheckpoint.details as { taskFlow: unknown }).taskFlow,
    );
  });

  it("rebuilds the same aborted partial answer before and after a reload", async () => {
    const liveHost = { call: vi.fn().mockResolvedValue(undefined) };
    const live = createRuntime({ host: liveHost, history: [] });
    installReply(live, streamedReply("half an answer", "aborted"));
    let liveTail: string;
    let liveStats: unknown;
    try {
      await live.prompt({ text: "explain" }, "live-user", "turn-live");
      (live as any).durableMessagesForTest.push(...liveTurnRows("aborted"));
      expect(await live.requestTaskFlowRebuild("message_flow")).toBe(true);
      const checkpoint = appendedCheckpoints(liveHost)[0]!;
      liveTail = JSON.stringify(
        visibleRows(checkpoint.retainedTail as AgentMessage[], HYBRID_BOUNDARY_NOTICE),
      );
      liveStats = (checkpoint.details as { taskFlow: unknown }).taskFlow;
    } finally {
      await live.dispose();
    }

    const reloadedHost = { call: vi.fn().mockResolvedValue(undefined) };
    const reloaded = createRuntime({ host: reloadedHost, history: unfinishedTurn("aborted") });
    try {
      expect(await reloaded.requestTaskFlowRebuild("message_flow")).toBe(true);
      const checkpoint = appendedCheckpoints(reloadedHost)[0]!;
      expect(
        JSON.stringify(
          visibleRows(checkpoint.retainedTail as AgentMessage[], HYBRID_BOUNDARY_NOTICE),
        ),
      ).toBe(liveTail);
      expect((checkpoint.details as { taskFlow: unknown }).taskFlow).toEqual(liveStats);
      expect(JSON.stringify(checkpoint.retainedTail)).toContain("half an answer");
    } finally {
      await reloaded.dispose();
    }
  });

  it("keeps one copy of a failure whose row later became a real answer", async () => {
    const host = { call: vi.fn().mockResolvedValue(undefined) };
    // The default history stays in place; the retried row is new.
    const runtime = createRuntime({ host });
    // The attempt settles as a failure first: one row, recorded as the text it
    // showed. A retry reuses that row id, so the full answer replaces the
    // failure in the position it already held instead of being added twice.
    const failedRow = {
      id: "retried-row",
      role: "assistant",
      content: "half an answer",
      createdAt: "2026-07-28T00:00:00Z",
      status: "error",
      isError: true,
    } as UiMessage;
    (runtime as any).transcript.appendAssistant(
      "retried-row",
      { role: "assistant", content: [], timestamp: 1 } as unknown as AgentMessage,
      failedRow,
    );
    (runtime as any).durableMessagesForTest.push({
      id: "retried-row",
      role: "assistant",
      content: "the whole answer",
      createdAt: "2026-07-28T00:00:01Z",
      status: "complete",
    });
    (runtime as any).transcript.appendAssistant(
      "retried-row",
      {
        role: "assistant",
        content: [{ type: "text", text: "the whole answer" }],
        api: "openai-completions",
        provider: provider.id,
        model: provider.modelId,
        stopReason: "stop",
        timestamp: 2,
      } as unknown as AgentMessage,
      { ...failedRow, content: "the whole answer", status: "complete", isError: false },
    );

    try {
      expect(await runtime.requestTaskFlowRebuild("message_flow")).toBe(true);
      const tail = JSON.stringify(appendedCheckpoints(host)[0]!.retainedTail);
      expect(tail).toContain("the whole answer");
      expect(tail).not.toContain("half an answer");
    } finally {
      await runtime.dispose();
    }
  });
});
