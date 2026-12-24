/**
 * Shared scripted-provider fixture for causal-ownership loop tests.
 *
 * Only the provider transport is scripted (a localhost OpenAI-chat server);
 * every timing point is an explicit gate — a request held before its first
 * frame, a tool blocked until released — never a sleep.
 */
import { createServer, type Server } from "node:http";
import { vi } from "vitest";
import { Agent, type AgentTool, type AgentToolResult } from "@earendil-works/pi-agent-core";
import { DesktopAgentRuntime } from "./runtime.js";
import { BUILTIN_DEFAULT_AGENT } from "@pi-desktop/shared";
import type { RuntimeProviderConfig } from "./runtime.js";
import type {
  AgentEventEnvelope,
  CommandShellOption,
  AgentDefinition,
  UiMessage,
} from "@pi-desktop/shared";


export type ChatMessage = { role: string; content: unknown; tool_calls?: unknown };

export function sseText(
  res: import("node:http").ServerResponse,
  model: string,
  text: string,
) {
  const base = { id: "fixture", object: "chat.completion.chunk", created: 1, model };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }] })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

export function sseToolCall(
  res: import("node:http").ServerResponse,
  model: string,
  id: string,
  name: string,
  args: unknown,
) {
  const base = { id: "fixture", object: "chat.completion.chunk", created: 1, model };
  res.writeHead(200, { "content-type": "text/event-stream" });
  res.write(
    `data: ${JSON.stringify({
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id,
                type: "function",
                function: { name, arguments: JSON.stringify(args) },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    })}\n\n`,
  );
  res.write(
    `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\n`,
  );
  res.end("data: [DONE]\n\n");
}

export type Deferred = { promise: Promise<void>; resolve: () => void; entered: Promise<void> };
export function deferred(): Deferred {
  let resolve!: () => void;
  let enteredResolve!: () => void;
  return {
    promise: new Promise<void>((r) => {
      resolve = r;
    }),
    entered: new Promise<void>((r) => {
      enteredResolve = r;
    }),
    resolve: () => {
      enteredResolve();
      resolve();
    },
  };
}

export type Step =
  | { kind: "text"; text: string; gate?: Deferred }
  | { kind: "tool"; name: string; args: unknown; gate?: Deferred };

export class ScriptedProvider {
  requests: Array<{ model: string; messages: ChatMessage[] }> = [];
  private waiters: Array<{ n: number; resolve: () => void }> = [];
  constructor(private steps: Step[]) {}
  port = 0;
  server?: Server;

  async listen(): Promise<void> {
    this.server = createServer(async (req, res) => {
      let raw = "";
      for await (const part of req) raw += part;
      const body = JSON.parse(raw) as { model: string; messages: ChatMessage[] };
      const index = this.requests.length;
      this.requests.push(body);
      this.waiters = this.waiters.filter(({ n, resolve }) => {
        if (index + 1 >= n) {
          resolve();
          return false;
        }
        return true;
      });
      const step = this.steps[index] ?? { kind: "text", text: "done" } as Step;
      if (step.gate) await step.gate.promise;
      if (step.kind === "tool") {
        sseToolCall(res, body.model, `call_${index + 1}`, step.name, step.args);
      } else {
        sseText(res, body.model, step.text);
      }
    });
    await new Promise<void>((resolve) => this.server!.listen(0, "127.0.0.1", resolve));
    const address = this.server.address();
    if (!address || typeof address === "string") throw new Error("missing fixture address");
    this.port = (address as { port: number }).port;
  }

  whenRequest(n: number): Promise<void> {
    if (this.requests.length >= n) return Promise.resolve();
    return new Promise<void>((resolve) => this.waiters.push({ n, resolve }));
  }

  async close(): Promise<void> {
    if (!this.server) return;
    this.server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      this.server!.close((error) => (error ? reject(error) : resolve()));
    });
  }

  provider(): RuntimeProviderConfig {
    return {
      id: "fixture",
      name: "Fixture",
      baseUrl: `http://127.0.0.1:${this.port}/v1`,
      modelId: "fixture-model",
      apiKey: "fixture-key",
      authKind: "api_key_and_base_url",
      apiStyle: "openai-chat",
      supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    };
  }
}

export const providers: ScriptedProvider[] = [];
export async function closeTrackedProviders(): Promise<void> {
  for (const provider of providers.splice(0)) await provider.close();
}

export const commandShell: CommandShellOption = {
  id: "bash",
  label: "Bash",
  dialect: "posix",
  available: true,
  isDefault: true,
};

export const worker: AgentDefinition = {
  id: "worker",
  name: "worker",
  description: "Do the work and report back.",
  tools: ["Read"],
  prompt: "Do the work and report back.",
  scope: "builtin",
};

export function userRow(id: string, content: string): UiMessage {
  return {
    id,
    role: "user",
    content,
    createdAt: new Date().toISOString(),
    status: "complete",
  };
}

export function makeRuntime(
  provider: ScriptedProvider,
  envelopes: AgentEventEnvelope[],
  extra: { subagents?: AgentDefinition[]; history?: UiMessage[] } = {},
): DesktopAgentRuntime {
  return new DesktopAgentRuntime({
    host: { call: vi.fn(async () => ({})), onNotification: vi.fn(() => () => {}) } as never,
    sessionId: "session-causal",
    agentDefinition: BUILTIN_DEFAULT_AGENT,
    turnId: "turn-main",
    provider: provider.provider(),
    commandShell,
    thinkingLevel: "off",
    history: extra.history,
    agentCatalog: { agents: [BUILTIN_DEFAULT_AGENT, ...(extra.subagents ?? [])], organization: { parents: Object.fromEntries((extra.subagents ?? []).map((d) => [d.id, "default"])) }, diagnostics: [] },
    onEvent: (envelope) => envelopes.push(envelope),
  });
}

export function assistantAnchors(
  envelopes: AgentEventEnvelope[],
  parentToolCallId?: string,
): Array<string | undefined> {
  return envelopes
    .filter(
      (e) =>
        (parentToolCallId === undefined
          ? !e.parentToolCallId
          : e.parentToolCallId === parentToolCallId) &&
        e.event.type === "message_start" &&
        e.event.message?.role === "assistant",
    )
    .map((e) => e.contextInputId);
}

/**
 * The runtime's private pi agent, reached only by verified instance: the
 * heartbeat/resume and silent/progress recovery paths prompt it directly,
 * registering no new input, so causal tests drive that real internal path
 * instead of reaching through an untyped cast.
 */
export function runtimeAgent(runtime: DesktopAgentRuntime): Agent {
  const candidate: unknown = Reflect.get(runtime, "agent");
  if (!(candidate instanceof Agent)) {
    throw new Error("runtime agent is not a pi Agent instance");
  }
  return candidate;
}

export function registeredTool(runtime: DesktopAgentRuntime, name: string): AgentTool {
  const found = runtimeAgent(runtime).state.tools.find(
    (entry) => entry.name === name,
  );
  if (!found) throw new Error(`tool ${name} is not registered`);
  return found;
}

/** The runtime's private tool catalog, verified as a string-keyed map. */
export function toolCatalog(runtime: DesktopAgentRuntime): Map<string, AgentTool> {
  const candidate: unknown = Reflect.get(runtime, "toolCatalog");
  if (!(candidate instanceof Map)) {
    throw new Error("runtime toolCatalog is not a Map instance");
  }
  return candidate as Map<string, AgentTool>;
}

/** Number of steering messages still pending in the runtime's private map. */
export function pendingSteeringCount(runtime: DesktopAgentRuntime): number {
  const candidate: unknown = Reflect.get(runtime, "activeSteerLifecycle");
  // No active prompt run lifecycle (settled/disposed): nothing pending.
  if (candidate === undefined) return 0;
  const size = (candidate as { size?: unknown } | null)?.size;
  if (typeof size !== "number") {
    throw new Error("runtime activeSteerLifecycle has no numeric size");
  }
  return size;
}

/**
 * The `delegationId` a Task result minted, read from its typed details.
 * Returns `undefined` when the details carry no string id, so callers can
 * condition-wait on it instead of asserting a cast.
 */
export function delegationIdOf(result: AgentToolResult<unknown>): string | undefined {
  const details: unknown = result.details;
  if (typeof details !== "object" || details === null) return undefined;
  const delegationId: unknown = Reflect.get(details, "delegationId");
  return typeof delegationId === "string" && delegationId ? delegationId : undefined;
}
