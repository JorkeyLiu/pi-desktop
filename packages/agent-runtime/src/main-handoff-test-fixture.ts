/**
 * Shared scenario harness for main-session self-handoff lifecycle tests.
 *
 * This is the one fake-provider/durable-line harness the main-handoff suites
 * drive: a scripted `streamSimple` stands in for the provider, and the host
 * fake stands in for the durable transcript/checkpoint line, so a scenario
 * exercises the real runtime lifecycle (ask -> submit -> install/rebuild/
 * undo, provider retry, restart replay) rather than a re-implementation of
 * it. The durable line is the same array the runtime was constructed with,
 * so a fresh runtime over the same arrays models a restart.
 */
import { vi } from "vitest";
import {
  createAssistantMessageEventStream,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import type {
  CommandShellOption,
  ContextCompactionRecord,
  MainSelfHandoffSettings,
  SessionThinkingLevel,
  UiMessage,
} from "@pi-desktop/shared";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";
import { COMPACTION_SOURCE_METHOD } from "./compaction-source.js";
import {
  durableTranscriptSnapshot,
  verifyCheckpointAgainstLine,
} from "./compaction-source-test-fixture.js";

const commandShell: CommandShellOption = {
  id: "bash",
  label: "Bash",
  dialect: "posix",
  available: true,
  isDefault: true,
};

export function providerWithWindow(contextWindow: number): RuntimeProviderConfig {
  return {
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
      contextWindow,
      maxTokens: 32_000,
    },
  };
}

const baseProvider = providerWithWindow(256_000);

export function historyRows(): UiMessage[] {
  return [
    {
      id: "u1",
      role: "user",
      content: "list the files and tell me what you find",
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
      content: "a.txt\nb.txt",
      createdAt: "2026-07-28T00:00:02Z",
      status: "complete",
      toolCallId: "call-bash-1",
      toolName: "Bash",
    },
  ];
}

export type Harness = {
  runtime: DesktopAgentRuntime;
  messages: UiMessage[];
  compactions: ContextCompactionRecord[];
  appendedMessages: UiMessage[];
  failHandoffCheckpoint: { current: boolean };
  /** While current, the durable compaction-source read throws (host down). */
  failCompactionSource: { current: boolean };
  requests: Array<{
    texts: string[];
    tools: string[];
    modelId?: string;
    contextWindow?: number;
  }>;
  events: unknown[];
};

/** A promise with its release outside, for deterministic request gates. */
export function deferred<T = void>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export function assistantMessage(partial: Partial<AssistantMessage>): AssistantMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: baseProvider.id,
    model: baseProvider.modelId,
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: 1_785_196_800_000,
    ...partial,
  } as unknown as AssistantMessage;
}

const preStartErrorReplies = new WeakSet<object>();

/**
 * An error reply the stream emits before any `start` event: the shape a
 * pre-stream HTTP failure (429/5xx) takes, and the only shape the provider
 * retry adapter may retry in place. `errorReply` instead fails mid-stream.
 */
export function preStreamErrorReply(errorMessage: string): AssistantMessage {
  const reply = errorReply(errorMessage);
  preStartErrorReplies.add(reply);
  return reply;
}

export function errorReply(errorMessage: string): AssistantMessage {
  return assistantMessage({
    content: [],
    stopReason: "error",
    ...( { errorMessage } as Partial<AssistantMessage>),
  });
}

export function textReply(text: string): AssistantMessage {
  return assistantMessage({ content: [{ type: "text", text }] });
}

export function handoffReply(id: string, prose: string, handoff: string): AssistantMessage {
  return assistantMessage({
    content: [
      { type: "text", text: prose },
      { type: "toolCall", id, name: "MainHandoff", arguments: { handoff } },
    ],
    stopReason: "toolUse",
  });
}

export function createHarness(opts: {
  mainSelfHandoff?: MainSelfHandoffSettings;
  provider?: RuntimeProviderConfig;
  replies?: AssistantMessage[];
  messages?: UiMessage[];
  compactions?: ContextCompactionRecord[];
  /** Fired synchronously inside the fake stream when a request carried the ask. */
  onAsk?: (runtime: DesktopAgentRuntime) => void;
  /** Fired synchronously inside the fake stream for every request, with its 0-based index. */
  onRequest?: (index: number, runtime: DesktopAgentRuntime) => void;
  /**
   * When set, the first ask-carrying request's reply is held until this
   * promise resolves: the in-flight request stays open while the test
   * queues a rebuild/undo/steer against the running turn, with no timers.
   */
  holdAskRequest?: Promise<unknown>;
  /**
   * Hold the reply of the request at this 0-based index in `requests`
   * until the promise resolves (e.g. the continuation request after a
   * submission parked, while the test queues a rebuild/undo/steer).
   */
  holdRequestIndex?: number;
  holdRequestPromise?: Promise<unknown>;
}): Harness {
  const messages = opts.messages ?? historyRows();
  const compactions: ContextCompactionRecord[] = opts.compactions ?? [];
  const appendedMessages: UiMessage[] = [];
  const failHandoffCheckpoint = { current: false };
  const failCompactionSource = { current: false };
  let askHoldUsed = false;
  let indexedHoldUsed = false;
  const requests: Harness["requests"] = [];
  const replies = [...(opts.replies ?? [])];
  const events: unknown[] = [];
  const toolStarts = new Map<string, { toolName: string; args: unknown }>();

  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === COMPACTION_SOURCE_METHOD) {
      if (failCompactionSource.current) throw new Error("host down");
      return durableTranscriptSnapshot({ messages, compactions });
    }
    if (method === "session.appendMessage") {
      const message = params.message as UiMessage;
      appendedMessages.push(message);
      const existing = messages.findIndex((row) => row.id === message.id);
      if (existing >= 0) messages[existing] = message;
      else messages.push(message);
      return { ok: true };
    }
    if (method === "session.appendCompaction") {
      const compaction = params.compaction as ContextCompactionRecord;
      const details = compaction.details as { mainHandoff?: unknown } | undefined;
      if (failHandoffCheckpoint.current && details?.mainHandoff) {
        throw new Error("host down");
      }
      // The real host refuses a source that does not name this checkpoint's
      // own boundary/digest/base; the fake enforces the same edge so a
      // scenario cannot pass on a write the host would reject.
      const conflict = verifyCheckpointAgainstLine(messages, compactions, compaction);
      if (conflict) throw new Error(`CONFLICT: ${conflict}`);
      compactions.push(compaction);
      return { compaction };
    }
    return undefined;
  });

  const runtime = new DesktopAgentRuntime({
    host: { call, onNotification: vi.fn(() => () => {}) } as never,
    sessionId: "session-1",
    provider: opts.provider ?? baseProvider,
    commandShell,
    thinkingLevel: "medium" as SessionThinkingLevel,
    history: messages,
    // Mirror the sidecar's session read: the latest durable checkpoint is
    // the active one a restarted runtime installs its context from.
    compaction: compactions.at(-1),
    compactions: [...compactions],
    mainSelfHandoff: opts.mainSelfHandoff,
    onEvent: (envelope: unknown) => {
      events.push(envelope);
      // Model Electron's event persistence: the durable line these rows
      // land on is what a checkpoint capture reads, so the settled
      // assistant/tool/user rows must join it in event order.
      const event = (envelope as { event?: Record<string, unknown> }).event;
      if (!event) return;
      const upsert = (row: UiMessage) => {
        const at = messages.findIndex((m) => m.id === row.id);
        if (at >= 0) messages[at] = row;
        else messages.push(row);
      };
      if (event.type === "message_end") {
        const message = event.message as UiMessage | undefined;
        if (message?.id && message.role !== "system") upsert(message);
      } else if (event.type === "tool_start") {
        toolStarts.set(String(event.toolCallId), {
          toolName: String(event.toolName ?? ""),
          args: event.args,
        });
      } else if (event.type === "tool_end") {
        const result = event.result as { content?: unknown } | string | undefined;
        const content =
          typeof result === "string"
            ? result
            : Array.isArray(result?.content)
              ? result.content
                  .map((b) => ((b as { text?: string }).text ?? ""))
                  .join("")
              : JSON.stringify(result ?? "");
        upsert({
          id: String(event.toolCallId),
          role: "tool",
          content,
          createdAt: new Date().toISOString(),
          status: event.isError ? "error" : "complete",
          toolCallId: String(event.toolCallId),
          toolName: toolStarts.get(String(event.toolCallId))?.toolName,
          toolArgs: toolStarts.get(String(event.toolCallId))?.args as UiMessage["toolArgs"],
        } as UiMessage);
      }
    },
  });

  const fakeModels = {
    streamSimple: (model: unknown, context: { messages?: unknown[]; tools?: Array<{ name?: string }> }) => {
      const record = context as unknown as Record<string, unknown>;
      const texts = (context.messages ?? []).map((message) => {
        const m = message as { role?: string; content?: unknown; toolsAdded?: Array<{ name?: string }> };
        if (m.role === "system" && Array.isArray(m.toolsAdded)) {
          return `system-tools: ${m.toolsAdded.map((tool) => String(tool.name ?? "")).join(",")}`;
        }
        if (typeof m.content === "string") return `${m.role}: ${m.content}`;
        if (Array.isArray(m.content)) {
          return `${m.role}: ${m.content
            .map((block) => {
              const b = block as { type?: string; text?: string; name?: string };
              if (b.type === "text") return b.text ?? "";
              if (b.type === "toolCall") return `[call ${b.name}]`;
              return "";
            })
            .join(" ")}`;
        }
        return `${m.role}:`;
      });
      const modelRecord = model as { id?: unknown; contextWindow?: unknown } | undefined;
      requests.push({
        texts,
        tools: (context.tools ?? []).map((tool) => String(tool.name ?? "")),
        modelId: typeof modelRecord?.id === "string" ? modelRecord.id : undefined,
        contextWindow:
          typeof modelRecord?.contextWindow === "number"
            ? modelRecord.contextWindow
            : undefined,
      });
      if (opts.onAsk && texts.join("\n").includes("[Context handoff required]")) {
        opts.onAsk(runtime);
      }
      opts.onRequest?.(requests.length - 1, runtime);
      const reply = replies.shift() ?? textReply("done");
      const stream = createAssistantMessageEventStream();
      const held =
        (opts.holdAskRequest !== undefined &&
          !askHoldUsed &&
          texts.join("\n").includes("[Context handoff required]")) ||
        (opts.holdRequestIndex !== undefined &&
          !indexedHoldUsed &&
          requests.length - 1 === opts.holdRequestIndex);
      if (opts.holdAskRequest !== undefined && texts.join("\n").includes("[Context handoff required]")) {
        askHoldUsed = true;
      }
      if (opts.holdRequestIndex !== undefined && requests.length - 1 === opts.holdRequestIndex) {
        indexedHoldUsed = true;
      }
      queueMicrotask(async () => {
        if (held) await (opts.holdRequestPromise ?? opts.holdAskRequest);
        if (preStartErrorReplies.has(reply)) {
          stream.push({ type: "error", reason: "error", error: reply });
          stream.end(reply);
          return;
        }
        stream.push({ type: "start", partial: reply });
        if (reply.stopReason === "error") {
          stream.push({ type: "error", reason: "error", error: reply });
        } else {
          stream.push({
            type: "done",
            reason: reply.stopReason as never,
            message: reply,
          });
        }
        stream.end(reply);
      });
      return stream;
    },
  };
  Object.defineProperty(runtime as unknown as Record<string, unknown>, "models", {
    configurable: true,
    get: () => fakeModels,
    set: () => undefined,
  });

  return {
    runtime,
    messages,
    compactions,
    appendedMessages,
    failHandoffCheckpoint,
    failCompactionSource,
    requests,
    events,
  };
}

export function installedTokens(runtime: DesktopAgentRuntime): number {
  const r = runtime as unknown as {
    contextBudget: (m: unknown[]) => { tokens: number };
    liveSessionContext: () => { messages: unknown[] };
  };
  return r.contextBudget(r.liveSessionContext().messages).tokens;
}

export function handoffCheckpoints(h: Harness): ContextCompactionRecord[] {
  return h.compactions.filter((c) =>
    Boolean((c.details as { mainHandoff?: unknown } | undefined)?.mainHandoff),
  );
}
