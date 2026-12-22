import { describe, expect, it, vi } from "vitest";
import type { AgentDefinition } from "@pi-desktop/shared";
import { DesktopAgentRuntime, type RuntimeProviderConfig } from "./runtime.js";

const commandShell = { id: "bash" as const, label: "Bash", dialect: "posix" as const, available: true, isDefault: true };

const responsesProvider: RuntimeProviderConfig = {
  id: "responses",
  name: "Responses",
  apiStyle: "responses",
  baseUrl: "https://example.invalid/v1",
  modelId: "responses-model",
  apiKey: "test-key",
  supportsReasoning: true,
  supportedThinkingLevels: ["off", "high"],
  modelConfig: {
    source: "generic",
    name: "Responses model",
    baseUrl: "https://example.invalid/v1",
    reasoning: true,
    thinkingLevelMap: { off: "none", high: "high" },
    input: ["text"],
    contextWindow: 128_000,
    maxTokens: 8_192,
  },
};

function rootDefinition(extra: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "default",
    name: "Default",
    description: "The default agent.",
    prompt: "You are the default agent.",
    tools: "*",
    scope: "builtin",
    ...extra,
  };
}

describe("root definition maxTokens", () => {
  it("caps the root model's request output at the definition's maxTokens", async () => {
    const definition = rootDefinition({ maxTokens: 1_234 });
    const runtime = new DesktopAgentRuntime({
      host: { call: vi.fn(async () => undefined) as never },
      sessionId: "root-max-tokens",
      agentDefinition: definition,
      agentCatalog: { agents: [definition], organization: { parents: {} }, diagnostics: [] },
      provider: responsesProvider,
      commandShell,
      thinkingLevel: "omit",
      onEvent: () => undefined,
    });
    try {
      const agent = (runtime as unknown as { agent: any }).agent;
      expect(agent.state.model.maxTokens).toBe(1_234);
      const requests: Record<string, unknown>[] = [];
      const fetch = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        requests.push(JSON.parse(typeof init?.body === "string" ? init.body : "{}"));
        return new Response("bad request", { status: 400 });
      });
      const stream = agent.streamFunction(
        agent.state.model,
        { systemPrompt: "system", messages: [], tools: [] },
        { fetch },
      );
      await stream.result();
      expect(requests).toHaveLength(1);
      expect(requests[0].max_output_tokens).toBe(1_234);
    } finally {
      await runtime.dispose();
    }
  });

  it("keeps the catalog maxTokens when the root definition declares none", async () => {
    const definition = rootDefinition();
    const runtime = new DesktopAgentRuntime({
      host: { call: vi.fn(async () => undefined) as never },
      sessionId: "root-no-max-tokens",
      agentDefinition: definition,
      agentCatalog: { agents: [definition], organization: { parents: {} }, diagnostics: [] },
      provider: responsesProvider,
      commandShell,
      thinkingLevel: "off",
      onEvent: () => undefined,
    });
    try {
      const agent = (runtime as unknown as { agent: any }).agent;
      expect(agent.state.model.maxTokens).toBe(8_192);
    } finally {
      await runtime.dispose();
    }
  });
});
