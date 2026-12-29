/**
 * Shared scenario harness for main-session self-handoff lifecycle tests.
 *
 * This is the one fake-provider/durable-line harness the main-handoff suites
 * drive: a scripted `streamSimple` stands in for the conversational
 * provider and a scripted `completeSimple` stands in for the runtime-owned
 * handoff's isolated summary request, while the host fake stands in for the
 * durable transcript/checkpoint line -- so a scenario exercises the real
 * runtime lifecycle (boundary attempt -> summary -> install/rebuild/undo,
 * provider retry, restart replay) rather than a re-implementation of it.
 * The durable line is the same array the runtime was constructed with, so
 * a fresh runtime over the same arrays models a restart.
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
import {
  DesktopAgentRuntime,
  type RuntimePrompt,
  type RuntimeProviderConfig,
} from "./runtime.js";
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
  /**
   * Prompt through the Electron ingress: durable-append the user row
   * first (main persists it before dispatching agent.prompt), then call
   * runtime.prompt with the caller's arguments unchanged. Prefer this
   * over runtime.prompt directly in any scenario a checkpoint capture
   * reads the durable line.
   */
  prompt: (
    input: string | RuntimePrompt,
    userMessageId?: string,
    durableTurnId?: string,
  ) => Promise<{ turnId: string }>;
  messages: UiMessage[];
  compactions: ContextCompactionRecord[];
  appendedMessages: UiMessage[];
  failHandoffCheckpoint: { current: boolean };
  /** While current, the durable compaction-source read throws (host down). */
  failCompactionSource: { current: boolean };
  /** How many durable compaction-source reads the runtime has started. */
  compactionSourceReads: { current: number };
  /** How many durable compaction appends the runtime has started. */
  compactionAppendReads: { current: number };
  requests: Array<{
    texts: string[];
    tools: string[];
    modelId?: string;
    contextWindow?: number;
  }>;
  /** Every isolated summary request the runtime-owned handoff sent. */
  summaryRequests: Array<{
    texts: string[];
    tools: string[];
    disableContinuation?: boolean;
    cacheRetention?: string;
    signal?: AbortSignal;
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
  /**
   * Scripted isolated-summary replies, consumed in order by the
   * runtime-owned handoff. An `Error` entry makes that send throw. When
   * exhausted, the default reply is `HANDOFF SUMMARY DEFAULT`.
   */
  summaryReplies?: Array<AssistantMessage | Error>;
  messages?: UiMessage[];
  compactions?: ContextCompactionRecord[];
  /** Fired synchronously inside the fake summary send (the old ask hook). */
  onAsk?: (runtime: DesktopAgentRuntime) => void;
  /**
   * When set, the durable compaction-source read at this 0-based count is
   * held until the promise resolves (its snapshot is taken after the hold,
   * so a delayed read observes rows appended meanwhile -- the delayed
   * capture the frozen-boundary contract must still phrase against).
   */
  holdCompactionSourceIndex?: number;
  holdCompactionSourcePromise?: Promise<unknown>;
  /** Fired when the durable compaction-source read at this count starts. */
  onCompactionSourceRead?: (count: number) => void;
  /** Fired synchronously inside the fake stream for every request, with its 0-based index. */
  onRequest?: (index: number, runtime: DesktopAgentRuntime) => void;
  /**
   * Fired synchronously inside the runtime's preparation reader
   * (`contextCheckpoints.tailTokens`) -- i.e. inside `prepareMainHandoff`,
   * after the transaction's cancel generation was snapshotted and BEFORE
   * its post-preparation cancel check. A test may synchronously call
   * `runtime.abort()` here to land an explicit user cancel in that exact
   * precommit window, deterministically, with no sleeps. Fires on EVERY
   * preparation reader call (manual rebuild/undo preparations price their
   * tails through the same reader), so tests gate on their own one-shot
   * flag. The return value feeds nothing; the real reader still runs.
   */
  onCheckpointPreparationRead?: (runtime: DesktopAgentRuntime) => void;
  /**
   * When set, the durable compaction append at this 0-based count is held
   * until the promise resolves (its row is filed only after the hold, so
   * a cancel landing during the hold races an in-flight append -- the
   * postcommit window, where the transaction still reports the installed
   * checkpoint exactly as persisted).
   */
  holdCompactionAppendIndex?: number;
  holdCompactionAppendPromise?: Promise<unknown>;
  /** Fired synchronously when the durable compaction append at this count starts. */
  onCompactionAppend?: (count: number) => void;
  /**
   * When set, the first summary request's reply is held until this promise
   * resolves: the boundary attempt stays in flight while the test cancels,
   * steers, or queues against the running turn, with no timers.
   */
  holdAskRequest?: Promise<unknown>;
  /**
   * Hold the summary send at this 0-based index in `summaryRequests`
   * until the promise resolves (instead of the first summary send).
   */
  holdSummaryIndex?: number;
  holdSummaryPromise?: Promise<unknown>;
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
  const compactionSourceReads = { current: 0 };
  const compactionAppendReads = { current: 0 };
  let indexedHoldUsed = false;
  let compactionAppendHoldUsed = false;
  const requests: Harness["requests"] = [];
  const summaryRequests: Harness["summaryRequests"] = [];
  const replies = [...(opts.replies ?? [])];
  const summaryReplies = [...(opts.summaryReplies ?? [])];
  const summaryHoldUsed = { current: false };
  const events: unknown[] = [];
  const toolStarts = new Map<string, { toolName: string; args: unknown }>();

  const call = vi.fn(async (method: string, params: Record<string, unknown>) => {
    if (method === COMPACTION_SOURCE_METHOD) {
      const readIndex = compactionSourceReads.current;
      compactionSourceReads.current += 1;
      opts.onCompactionSourceRead?.(readIndex);
      if (
        opts.holdCompactionSourceIndex !== undefined &&
        readIndex === opts.holdCompactionSourceIndex
      ) {
        await (opts.holdCompactionSourcePromise ?? opts.holdAskRequest);
      }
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
      const appendIndex = compactionAppendReads.current;
      compactionAppendReads.current += 1;
      opts.onCompactionAppend?.(appendIndex);
      const heldAppend =
        opts.holdCompactionAppendIndex !== undefined &&
        !compactionAppendHoldUsed &&
        appendIndex === opts.holdCompactionAppendIndex;
      if (opts.holdCompactionAppendIndex !== undefined && appendIndex === opts.holdCompactionAppendIndex) {
        compactionAppendHoldUsed = true;
      }
      if (heldAppend) await (opts.holdCompactionAppendPromise ?? opts.holdAskRequest);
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
    // The fake host serves its validated chain, provenance echo included.
    compactionProvenance: true,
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

  /**
   * The Electron prompt ingress, modelled on agent-ipc: main
   * durable-appends the user row (session.appendMessage, awaited)
   * BEFORE dispatching agent.prompt, and the runtime never re-emits
   * prompt user messages (main owns that echo -- see the message_start
   * case in runtime.ts), so onEvent above can never land this row.
   * Without it the live transcript carries a `user:<id>` the durable
   * capture lacks, and a busy rebuild's frozen boundary (exact-prefix
   * over live keys) correctly refuses frozen-boundary-invalid at the
   * drain. The row lands synchronously, ahead of every row this turn
   * settles, under the caller-supplied id; arguments then pass through
   * unchanged. A call with no userMessageId mints no row: the runtime
   * mints that identity itself, so no durable row could carry it.
   */
  const prompt = async (
    input: string | RuntimePrompt,
    userMessageId?: string,
    durableTurnId?: string,
  ): Promise<{ turnId: string }> => {
    if (userMessageId) {
      const attachments =
        typeof input === "string"
          ? undefined
          : input.attachments?.map((attachment) => ({
              name: attachment.name,
              ref: attachment.path,
              kind: attachment.kind,
              ...(attachment.mimeType ? { mimeType: attachment.mimeType } : {}),
              ...(attachment.text ? { text: attachment.text } : {}),
              ...(attachment.data ? { data: attachment.data } : {}),
              ...(attachment.inlinePath ? { inlinePath: attachment.inlinePath } : {}),
            }));
      const row: UiMessage = {
        id: userMessageId,
        role: "user",
        content: typeof input === "string" ? input : (input.visibleText ?? input.text),
        createdAt: new Date().toISOString(),
        status: "complete",
        ...(attachments?.length ? { attachments } : {}),
      };
      const at = messages.findIndex((m) => m.id === row.id);
      if (at >= 0) messages[at] = row;
      else messages.push(row);
    }
    return runtime.prompt(input, userMessageId, durableTurnId);
  };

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
      opts.onRequest?.(requests.length - 1, runtime);
      const reply = replies.shift() ?? textReply("done");
      const stream = createAssistantMessageEventStream();
      const held =
        opts.holdRequestIndex !== undefined &&
        !indexedHoldUsed &&
        requests.length - 1 === opts.holdRequestIndex;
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
    completeSimple: async (
      _model: unknown,
      context: { messages?: unknown[]; tools?: Array<{ name?: string }> },
      options?: {
        signal?: AbortSignal;
        disableContinuation?: boolean;
        cacheRetention?: string;
      },
    ) => {
      const texts = (context.messages ?? []).map((message) => {
        const m = message as { role?: string; content?: unknown };
        if (typeof m.content === "string") return `${m.role}: ${m.content}`;
        if (Array.isArray(m.content)) {
          return `${m.role}: ${m.content
            .map((block) => {
              const b = block as { type?: string; text?: string };
              return b.type === "text" ? (b.text ?? "") : "";
            })
            .join(" ")}`;
        }
        return `${m.role}:`;
      });
      summaryRequests.push({
        texts,
        tools: (context.tools ?? []).map((tool) => String(tool.name ?? "")),
        disableContinuation: options?.disableContinuation,
        cacheRetention: options?.cacheRetention,
        signal: options?.signal,
      });
      opts.onAsk?.(runtime);
      const summaryIndex = summaryRequests.length - 1;
      if (opts.holdSummaryIndex !== undefined) {
        if (summaryIndex === opts.holdSummaryIndex) {
          await (opts.holdSummaryPromise ?? opts.holdAskRequest);
        }
      } else if (opts.holdAskRequest !== undefined && !summaryHoldUsed.current) {
        summaryHoldUsed.current = true;
        await opts.holdAskRequest;
      }
      if (options?.signal?.aborted) {
        return assistantMessage({
          content: [],
          stopReason: "aborted",
          ...( { errorMessage: "aborted" } as Partial<AssistantMessage>),
        });
      }
      const next = summaryReplies.shift();
      if (next instanceof Error) throw next;
      return next ?? textReply("HANDOFF SUMMARY DEFAULT");
    },
  };
  // Scripted-failure suites pin the handoff backoff to zero (the
  // providerRetryHeaders precedent in main-handoff-provider-retry).
  (runtime as unknown as { handoffRetryDelayMs?: (a: number) => number }).handoffRetryDelayMs =
    () => 0;
  if (opts.onCheckpointPreparationRead) {
    (runtime as unknown as { checkpointPreparationReadHook?: () => void }).checkpointPreparationReadHook =
      () => opts.onCheckpointPreparationRead?.(runtime);
  }
  Object.defineProperty(runtime as unknown as Record<string, unknown>, "models", {
    configurable: true,
    get: () => fakeModels,
    set: () => undefined,
  });

  return {
    runtime,
    prompt,
    messages,
    compactions,
    appendedMessages,
    failHandoffCheckpoint,
    failCompactionSource,
    compactionSourceReads,
    compactionAppendReads,
    requests,
    summaryRequests,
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
