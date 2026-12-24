import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BUILTIN_DEFAULT_AGENT_ID,
  BUILTIN_DEFAULT_AGENT_PROMPT,
  DEFAULT_SUBAGENT_WAKEUP_TIME_SECONDS,
  agentModelKey,
  type AgentDefinition,
} from "@pi-desktop/shared";
import { describe, expect, it } from "vitest";

import { createHeadlessLaunchResolver, type HostProviderRecord } from "./launch-resolver.js";
import {
  isExplicitModelSelection,
  resolveModelSelectionSource,
} from "./agent-catalog.js";

type Call = { method: string; params: Record<string, unknown> };

type HostOptions = {
  /** Effective Agent catalog rows; the builtin row by default. */
  agents?: AgentDefinition[];
  organization?: { parents: Record<string, string> };
  /** Throw this host error code from `agents.catalog` instead. */
  catalogError?: string;
  /** Return a malformed catalog (agents not an array) instead. */
  catalogMalformed?: boolean;
};

const builtinAgent: AgentDefinition = {
  id: BUILTIN_DEFAULT_AGENT_ID,
  name: "Agent",
  description: "Default primary agent.",
  prompt: BUILTIN_DEFAULT_AGENT_PROMPT,
  tools: "*",
  scope: "builtin",
};

function hostWith(
  providers: HostProviderRecord[],
  secrets: Record<string, string> = {},
  options: HostOptions = {},
) {
  const calls: Call[] = [];
  return {
    calls,
    host: {
      async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
        calls.push({ method, params });
        switch (method) {
          case "commandShells.list":
            return {
              configuredId: null,
              effective: { id: "bash", label: "bash", available: true, dialect: "posix", isDefault: true },
              fallback: true,
              choices: [{ id: "bash", label: "bash", available: true, dialect: "posix", isDefault: true }],
            } as T;
          case "providers.list":
            return { providers } as T;
          case "providers.getSecret":
            return { value: secrets[String(params.id)] } as T;
          case "skills.active":
            return { skills: [{ id: "review", name: "Review", enabled: true, description: "Review code" }] } as T;
          case "project.group.context":
            return { context: null } as T;
          case "project.memory.get":
            return { memory: { content: "remember me" } } as T;
          case "agents.catalog":
            if (options.catalogError) {
              throw Object.assign(new Error("catalog failed"), { errorCode: options.catalogError });
            }
            if (options.catalogMalformed) {
              return { agents: "nope", organization: { parents: {} } } as T;
            }
            return {
              agents: options.agents ?? [builtinAgent],
              organization: options.organization ?? { parents: {} },
              diagnostics: [],
            } as T;
          default:
            throw new Error(`unexpected ${method}`);
        }
      },
    },
  };
}

const provider: HostProviderRecord = {
  id: "p1",
  name: "OpenAI",
  vendorKey: "openai",
  baseUrl: "https://api.openai.com/v1",
  models: [
    { id: "gpt-a", contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: ["off"], defaultThinkingLevel: null, availableForSubagents: false },
  ],
  authKind: "api_key",
  hasSecret: true,
  enabled: true,
};

describe("createHeadlessLaunchResolver", () => {
  it("resolves the session's provider, its secret, the shell, skills and project memory", async () => {
    const { host, calls } = hostWith([provider], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a", projectPath: "/work/project" },
      { defaultMode: "agent", mainSelfHandoff: { kind: "context-percent", value: 250 } },
    );
    expect(launch.providerId).toBe("p1");
    expect(launch.modelId).toBe("gpt-a");
    expect(launch.projectPath).toBe("/work/project");
    expect(launch.sidecarParams.provider.apiKey).toBe("sk-test");
    expect(launch.sidecarParams.provider.modelConfig?.name).toBe("gpt-a");
    expect(launch.sidecarParams.scratchDir).toBe("/data/scratch/s1");
    expect(launch.sidecarParams.pluginSkills).toEqual([{ id: "review", name: "Review", description: "Review code" }]);
    expect(launch.sidecarParams.pluginTools).toEqual([]);
    expect(launch.sidecarParams.projectMemory).toBe("remember me");
    expect(launch.sidecarParams.commandShell).toMatchObject({ id: "bash" });
    expect(launch.sidecarParams.infiniteProviderRetry).toBe(false);
    // Main self-handoff is normalized once at launch (250% clamps to 100).
    expect(launch.sidecarParams.mainSelfHandoff).toEqual({
      kind: "context-percent",
      value: 100,
    });
    expect(calls.some((call) => call.method === "providers.getSecret")).toBe(true);
  });

  it("uses only the full wire ID binding for a routed model, retaining its request ID", async () => {
    const routedId = "proxy/model";
    const row: HostProviderRecord = {
      ...provider,
      models: [
        { id: "model", contextWindow: 16_000, contextWindowSource: "user", maxTokens: 2_048, thinkingLevels: ["off"], defaultThinkingLevel: "off" },
        { id: " PROXY/MODEL ", contextWindow: 32_000, contextWindowSource: "user", maxTokens: 4_096, thinkingLevels: ["high"], defaultThinkingLevel: "high" },
      ],
    };
    const { host } = hostWith([row], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const routed = await resolver.resolve("s1", { providerId: "p1", modelId: routedId }, {});
    expect(routed.modelId).toBe(routedId);
    expect(routed.sidecarParams.provider.modelId).toBe(routedId);
    expect(routed.sidecarParams.provider.modelConfig).toMatchObject({ name: routedId, contextWindow: 32_000, maxTokens: 4_096 });
    expect(routed.sidecarParams.thinkingLevel).toBe("high");

    const plain = await resolver.resolve("s1", { providerId: "p1", modelId: "model" }, {});
    expect(plain.sidecarParams.provider.modelConfig).toMatchObject({ name: "model", contextWindow: 16_000, maxTokens: 2_048 });
    expect(plain.sidecarParams.thinkingLevel).toBe("off");

    row.models = [row.models![0]];
    const unbound = await resolver.resolve("s1", { providerId: "p1", modelId: routedId }, {});
    expect(unbound.sidecarParams.provider.modelConfig).toMatchObject({ name: routedId, contextWindow: 128_000, maxTokens: 8_192 });
    expect(unbound.sidecarParams.thinkingLevel).toBe("off");
    expect(unbound.sidecarParams.provider.modelId).toBe(routedId);
  });

  it("carries an explicitly selected thinking level for a model with no catalog claim", async () => {
    const routedId = "proxy/model";
    const row: HostProviderRecord = {
      ...provider,
      models: [
        { id: "model", contextWindow: 16_000, contextWindowSource: "user", maxTokens: 2_048, thinkingLevels: ["off"] },
      ],
    };
    const { host } = hostWith([row], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });

    const selected = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: routedId, thinkingLevel: "high" },
      {},
    );
    expect(selected.sidecarParams.thinkingLevel).toBe("high");
    expect(selected.sidecarParams.provider.supportsReasoning).toBe(true);
    expect(selected.sidecarParams.provider.supportedThinkingLevels).toEqual(["high"]);
    expect(selected.sidecarParams.provider.modelConfig).toMatchObject({
      name: routedId,
      reasoning: true,
      supportedThinkingLevels: ["high"],
    });

    // No selection keeps the persisted operational default.
    const unselected = await resolver.resolve("s1", { providerId: "p1", modelId: routedId }, {});
    expect(unselected.sidecarParams.thinkingLevel).toBe("off");
    expect(unselected.sidecarParams.provider.supportsReasoning).toBe(false);
    expect(unselected.sidecarParams.provider.modelConfig?.reasoning).toBe(false);
  });

  it("forwards the opt-in infinite provider retry setting", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a" },
      { defaultMode: "agent", infiniteProviderRetry: true },
    );
    expect(launch.sidecarParams.infiniteProviderRetry).toBe(true);
  });

  it("normalizes configured subagent wake defaults into the sidecar params", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a" },
      { defaultMode: "agent", subagentWakeup: { kind: "tool-calls", value: 5 } },
    );
    expect(launch.sidecarParams.subagentWakeup).toEqual({
      kind: "tool-calls",
      value: 5,
    });
    const fallback = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a" },
      { defaultMode: "agent" },
    );
    expect(fallback.sidecarParams.subagentWakeup).toEqual({
      kind: "time",
      value: DEFAULT_SUBAGENT_WAKEUP_TIME_SECONDS,
    });
    // Legacy persisted shapes still read compatibly into canonical.
    const legacy = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a" },
      { defaultMode: "agent", subagentWakeup: { toolCalls: 5 } as never },
    );
    expect(legacy.sidecarParams.subagentWakeup).toEqual({
      kind: "tool-calls",
      value: 5,
    });
  });

  it("ignores a legacy subagentContinueOnText setting instead of forwarding it", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    for (const legacy of [true, "not-a-boolean", 1]) {
      const launch = await resolver.resolve(
        "s1",
        { providerId: "p1", modelId: "gpt-a" },
        { defaultMode: "agent", subagentContinueOnText: legacy } as never,
      );
      expect(launch.sidecarParams).not.toHaveProperty("subagentContinueOnText");
    }
  });

  it("falls back to the default provider and refuses a provider without a secret", async () => {
    const { host } = hostWith([provider, { ...provider, id: "p2", name: "Other", hasSecret: false }], { p1: "sk" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", {}, { defaultProviderId: "p1", defaultModelId: "gpt-a" });
    expect(launch.providerId).toBe("p1");
    await expect(resolver.resolve("s1", { providerId: "p2", modelId: "gpt-a" }, {})).rejects.toMatchObject({
      errorCode: "PROVIDER_SECRET_MISSING",
    });
  });

  it("refuses vendor accounts and plugin agents, which need the desktop", async () => {
    const { host } = hostWith([{ ...provider, authKind: "oauth" }]);
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    await expect(resolver.resolve("s1", { providerId: "p1" }, {})).rejects.toMatchObject({ errorCode: "MODEL_NOT_CONFIGURED" });
    await expect(resolver.resolve("s1", { providerId: "extension-agent:plugin.x%2Fagent" }, {})).rejects.toMatchObject({
      errorCode: "MODEL_NOT_CONFIGURED",
    });
  });

  it("fails with a typed error when no provider exists or the host is gone", async () => {
    const { host } = hostWith([]);
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    await expect(resolver.resolve("s1", {}, {})).rejects.toMatchObject({ errorCode: "MODEL_NOT_CONFIGURED" });
    const offline = createHeadlessLaunchResolver({ getHost: () => null, dataDir: "/data", log: () => undefined });
    await expect(offline.resolve("s1", {}, {})).rejects.toMatchObject({ errorCode: "HOST_UNAVAILABLE" });
  });
});

describe("headless primary Agent identity", () => {
  const researcher: AgentDefinition = {
    id: "researcher",
    name: "Researcher",
    description: "Finds primary sources.",
    prompt: "You are a careful researcher.",
    tools: "*",
    scope: "global",
  };

  async function withWorkspace(files: Record<string, string>): Promise<{
    root: string;
    cleanup: () => Promise<void>;
  }> {
    const root = await mkdtemp(join(tmpdir(), "pi-headless-agent-"));
    for (const [name, content] of Object.entries(files)) {
      const target = join(root, name);
      await mkdir(join(target, ".."), { recursive: true });
      await writeFile(target, content);
    }
    return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
  }

  it("resolves a custom Agent from the catalog and passes its persona explicitly", async () => {
    const { host, calls } = hostWith([provider], { p1: "sk-test" }, { agents: [builtinAgent, researcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a", agentId: "researcher" }, {});
    expect(launch.sidecarParams.agentId).toBe("researcher");
    expect(launch.sidecarParams.agentDefinition.prompt).toBe("You are a careful researcher.");
    expect(calls.find((call) => call.method === "agents.catalog")?.params).toEqual({});
  });

  it("honors a user definition that shadows the builtin id", async () => {
    const shadow: AgentDefinition = {
      id: BUILTIN_DEFAULT_AGENT_ID,
      name: "House style",
      description: "",
      prompt: "You are the team's own agent.",
      tools: "*",
      scope: "project",
    };
    const { host } = hostWith([provider], { p1: "sk-test" }, { agents: [shadow, researcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a" }, {});
    expect(launch.sidecarParams.agentId).toBe(BUILTIN_DEFAULT_AGENT_ID);
    expect(launch.sidecarParams.agentDefinition.prompt).toBe("You are the team's own agent.");
  });

  it("falls back to the explicit builtin persona when no definition matches", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" }, { agents: [builtinAgent, researcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a", agentId: "gone" }, {});
    expect(launch.sidecarParams.agentId).toBe(BUILTIN_DEFAULT_AGENT_ID);
    expect(launch.sidecarParams.agentDefinition.prompt).toBe(BUILTIN_DEFAULT_AGENT_PROMPT);
  });

  it("falls back to the explicit builtin persona when the catalog cannot be read", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" }, { catalogError: "INTERNAL" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a", agentId: "researcher" }, {});
    expect(launch.sidecarParams.agentId).toBe(BUILTIN_DEFAULT_AGENT_ID);
    expect(launch.sidecarParams.agentDefinition.prompt).toBe(BUILTIN_DEFAULT_AGENT_PROMPT);
  });

  it("keeps the session's stored identity over a legacy mode override", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" }, { agents: [builtinAgent, researcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a", agentId: "researcher", mode: "plan" },
      { defaultMode: "goal" },
      { mode: "goal" },
    );
    expect(launch.sidecarParams.agentId).toBe("researcher");
    expect(launch.sidecarParams.agentDefinition.prompt).toBe("You are a careful researcher.");
  });

  it("applies the configured default Agent when the session stores none", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" }, { agents: [builtinAgent, researcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a" },
      { defaultAgentId: "researcher" },
    );
    expect(launch.sidecarParams.agentId).toBe("researcher");
    expect(launch.sidecarParams.agentDefinition.prompt).toBe("You are a careful researcher.");
  });

  it("carries APPEND_SYSTEM.md and AGENTS.md alongside the resolved persona", async () => {
    const workspace = await withWorkspace({
      "AGENTS.md": "Project rule: cite every source.",
      ".pi/APPEND_SYSTEM.md": "Always answer in the user's language.",
    });
    try {
      const { host } = hostWith([provider], { p1: "sk-test" }, { agents: [builtinAgent, researcher] });
      const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
      const launch = await resolver.resolve(
        "s1",
        { providerId: "p1", modelId: "gpt-a", agentId: "researcher", projectPath: workspace.root },
        {},
      );
      expect(launch.sidecarParams.agentDefinition.prompt).toBe("You are a careful researcher.");
      expect(launch.sidecarParams.appendSystemPrompt).toBe("Always answer in the user's language.");
      expect(
        (launch.sidecarParams.projectInstructions as { entries: Array<{ source: string; content: string }> })
          .entries.some((entry) => entry.content === "Project rule: cite every source."),
      ).toBe(true);
    } finally {
      await workspace.cleanup();
    }
  });
});

describe("model selection source precedence", () => {
  const pinProvider: HostProviderRecord = {
    ...provider,
    id: "p2",
    name: "PinCo",
    models: [
      { id: "gpt-b", contextWindow: 128_000, maxTokens: 8_192, thinkingLevels: ["off"], defaultThinkingLevel: null, availableForSubagents: false },
    ],
  };

  const pinnedResearcher: AgentDefinition = {
    id: "researcher",
    name: "Researcher",
    description: "Finds primary sources.",
    prompt: "You are a careful researcher.",
    tools: "*",
    scope: "global",
    model: { providerId: "p2", modelId: "gpt-b" },
  };

  it("lets an explicit user choice (modelSelectionSource 'user') beat the agent pin", async () => {
    const { host } = hostWith([provider, pinProvider], { p1: "sk-1", p2: "sk-2" }, { agents: [builtinAgent, pinnedResearcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a", modelSelectionSource: "user", agentId: "researcher" },
      {},
    );
    expect(launch.providerId).toBe("p1");
    expect(launch.modelId).toBe("gpt-a");
    expect(launch.sidecarParams.agentDefinition.model).toEqual({ providerId: "p2", modelId: "gpt-b" });
  });

  it("does not let a per-turn provider/model override without a source marker beat the agent pin", async () => {
    const { host } = hostWith([provider, pinProvider], { p1: "sk-1", p2: "sk-2" }, { agents: [builtinAgent, pinnedResearcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p2", modelId: "gpt-b", agentId: "researcher" },
      {},
      { providerId: "p1", modelId: "gpt-a" },
    );
    expect(launch.providerId).toBe("p2");
    expect(launch.modelId).toBe("gpt-b");
  });

  it("lets a per-turn override carrying modelSelectionSource 'user' beat the agent pin", async () => {
    const { host } = hostWith([provider, pinProvider], { p1: "sk-1", p2: "sk-2" }, { agents: [builtinAgent, pinnedResearcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p2", modelId: "gpt-b", agentId: "researcher" },
      {},
      { providerId: "p1", modelId: "gpt-a", modelSelectionSource: "user" },
    );
    expect(launch.providerId).toBe("p1");
    expect(launch.modelId).toBe("gpt-a");
  });

  it("does not let a per-turn override with source 'agent' beat the agent pin", async () => {
    const { host } = hostWith([provider, pinProvider], { p1: "sk-1", p2: "sk-2" }, { agents: [builtinAgent, pinnedResearcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p2", modelId: "gpt-b", agentId: "researcher" },
      {},
      { providerId: "p1", modelId: "gpt-a", modelSelectionSource: "agent" },
    );
    expect(launch.providerId).toBe("p2");
    expect(launch.modelId).toBe("gpt-b");
  });

  it("apply the agent pin over an automatic stored session model with no source marker", async () => {
    const { host } = hostWith([provider, pinProvider], { p1: "sk-1", p2: "sk-2" }, { agents: [builtinAgent, pinnedResearcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a", agentId: "researcher" },
      { defaultProviderId: "p1", defaultModelId: "gpt-a" },
    );
    expect(launch.providerId).toBe("p2");
    expect(launch.modelId).toBe("gpt-b");
  });

  it("uses the pin's fallbackModels when the pin provider has no enabled row", async () => {
    const fallbackResearcher: AgentDefinition = {
      ...pinnedResearcher,
      model: { providerId: "gone", modelId: "gpt-z" },
      fallbackModels: [{ providerId: "p2", modelId: "gpt-b" }],
    };
    const { host } = hostWith([provider, pinProvider], { p1: "sk-1", p2: "sk-2" }, { agents: [builtinAgent, fallbackResearcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { agentId: "researcher" }, { defaultProviderId: "p1", defaultModelId: "gpt-a" });
    expect(launch.providerId).toBe("p2");
    expect(launch.modelId).toBe("gpt-b");
  });

  it("skips a delisted root pin for the next fallbackModels entry", async () => {
    const delisted: AgentDefinition = {
      ...pinnedResearcher,
      model: { providerId: "p2", modelId: "gpt-gone" },
      fallbackModels: [{ providerId: "p1", modelId: "gpt-a" }],
    };
    const { host } = hostWith([provider, pinProvider], { p1: "sk-1", p2: "sk-2" }, { agents: [builtinAgent, delisted] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { agentId: "researcher" }, { defaultProviderId: "p1", defaultModelId: "gpt-a" });
    expect(launch.providerId).toBe("p1");
    expect(launch.modelId).toBe("gpt-a");
  });

  it("fails diagnosably when every root pin is delisted", async () => {
    const delisted: AgentDefinition = {
      ...pinnedResearcher,
      model: { providerId: "p2", modelId: "gpt-gone" },
      fallbackModels: [{ providerId: "p1", modelId: "gpt-also-gone" }],
    };
    const { host } = hostWith([provider, pinProvider], { p1: "sk-1", p2: "sk-2" }, { agents: [builtinAgent, delisted] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    await expect(
      resolver.resolve("s1", { agentId: "researcher" }, { defaultProviderId: "p1", defaultModelId: "gpt-a" }),
    ).rejects.toMatchObject({ errorCode: "MODEL_NOT_CONFIGURED" });
  });

  it("accepts a root pin when the provider model list is unknown", async () => {
    const unknownList: HostProviderRecord = { ...pinProvider, models: undefined };
    const { host } = hostWith([provider, unknownList], { p1: "sk-1", p2: "sk-2" }, { agents: [builtinAgent, pinnedResearcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { agentId: "researcher" }, {});
    expect(launch.providerId).toBe("p2");
    expect(launch.modelId).toBe("gpt-b");
  });

  it("resolves a delegate child's own pin without rewriting the root's explicit choice", async () => {
    const scout: AgentDefinition = {
      id: "scout",
      name: "Scout",
      description: "Looks around.",
      prompt: "You scout.",
      tools: ["read"],
      scope: "global",
      model: { providerId: "p2", modelId: "gpt-b" },
    };
    const { host } = hostWith(
      [provider, pinProvider],
      { p1: "sk-1", p2: "sk-2" },
      { agents: [builtinAgent, scout], organization: { parents: { scout: "default" } } },
    );
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve(
      "s1",
      { providerId: "p1", modelId: "gpt-a", modelSelectionSource: "user" },
      {},
    );
    expect(launch.providerId).toBe("p1");
    expect(launch.modelId).toBe("gpt-a");
    const catalog = launch.sidecarParams.agentCatalog as { agents: AgentDefinition[] };
    expect(catalog.agents.find((row) => row.id === "scout")?.model).toEqual({ providerId: "p2", modelId: "gpt-b" });
    const providers = launch.sidecarParams.subagentProviders as Record<string, { id: string; modelId: string }>;
    expect(providers[agentModelKey({ providerId: "p2", modelId: "gpt-b" })]).toMatchObject({ id: "p2", modelId: "gpt-b" });
  });
});

describe("canonical catalog in the launch params", () => {
  function agent(id: string, extra: Partial<AgentDefinition> = {}): AgentDefinition {
    return {
      id,
      name: id,
      description: "",
      prompt: `You are ${id}.`,
      tools: "*",
      scope: "global",
      ...extra,
    };
  }

  async function launchCatalog(agents: AgentDefinition[], organization: { parents: Record<string, string> }) {
    const { host } = hostWith([provider], { p1: "sk-test" }, { agents, organization });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a" }, {});
    return launch.sidecarParams;
  }

  it("passes the catalog through unchanged and sends no legacy subagents field", async () => {
    const agents = [builtinAgent, agent("general"), agent("leaf")];
    const organization = { parents: { general: "default", leaf: "general" } };
    const params = await launchCatalog(agents, organization);
    expect(params.agentCatalog).toEqual({ agents, organization, diagnostics: [] });
    expect("subagents" in params).toBe(false);
    expect("primaryAgentPrompt" in params).toBe(false);
  });

  it("keeps a disabled agent row in the catalog (availability is derived, not filtered here)", async () => {
    const params = await launchCatalog(
      [builtinAgent, agent("general", { enabled: false }), agent("leaf")],
      { parents: { general: "default", leaf: "general" } },
    );
    const catalog = params.agentCatalog as { agents: Array<{ id: string }> };
    expect(catalog.agents.map((row) => row.id)).toEqual(["default", "general", "leaf"]);
  });

  it("keeps an empty-tools agent in the catalog as-is", async () => {
    const params = await launchCatalog(
      [builtinAgent, agent("quiet", { tools: [] }), agent("loud", { tools: "*" })],
      { parents: {} },
    );
    const catalog = params.agentCatalog as { agents: AgentDefinition[] };
    expect(catalog.agents.find((row) => row.id === "quiet")?.tools).toEqual([]);
    expect(catalog.agents.find((row) => row.id === "loud")?.tools).toBe("*");
  });
});

describe("catalog failure degradation", () => {
  it("falls back to the shipped builtin catalog, never an empty fake one", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" }, { catalogError: "INTERNAL" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a", agentId: "researcher" }, {});
    const catalog = launch.sidecarParams.agentCatalog as {
      agents: Array<{ id: string }>;
      organization: { parents: Record<string, string> };
    };
    expect(catalog.agents.map((row) => row.id)).toEqual(["default", "general"]);
    // A read failure never revives the builtin organization edges.
    expect(catalog.organization).toEqual({ parents: {} });
    expect(launch.sidecarParams.agentDefinition.id).toBe("default");
    expect(launch.sidecarParams.agentDefinition.prompt).toBe(BUILTIN_DEFAULT_AGENT_PROMPT);
  });

  it("degrades identically on a malformed catalog answer", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" }, { catalogMalformed: true });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a", agentId: "researcher" }, {});
    const catalog = launch.sidecarParams.agentCatalog as {
      agents: Array<{ id: string }>;
      organization: { parents: Record<string, string> };
    };
    expect(catalog.agents.map((row) => row.id)).toEqual(["default", "general"]);
    expect(catalog.organization).toEqual({ parents: {} });
    expect(launch.sidecarParams.agentDefinition.id).toBe("default");
  });
});

describe("resolveModelSelectionSource", () => {
  it("does not count a per-turn provider/model alone as a user choice", () => {
    expect(resolveModelSelectionSource({}, { providerId: "p1" })).toBeUndefined();
    expect(resolveModelSelectionSource({ modelSelectionSource: "agent" }, { modelId: "m" })).toBe("agent");
    expect(isExplicitModelSelection({}, { providerId: "p1", modelId: "m" })).toBe(false);
  });

  it("lets an override source marker win over the stored marker", () => {
    expect(resolveModelSelectionSource({ modelSelectionSource: "agent" }, { modelSelectionSource: "user" })).toBe("user");
    expect(resolveModelSelectionSource({ modelSelectionSource: "user" }, { modelSelectionSource: "default" })).toBe("default");
    expect(resolveModelSelectionSource({ modelSelectionSource: "user" }, { modelSelectionSource: "user", providerId: "p1" })).toBe("user");
  });

  it("reads a known stored marker and treats anything else as automatic", () => {
    expect(resolveModelSelectionSource({ modelSelectionSource: "user" })).toBe("user");
    expect(resolveModelSelectionSource({ modelSelectionSource: "agent" })).toBe("agent");
    expect(resolveModelSelectionSource({ modelSelectionSource: "default" })).toBe("default");
    expect(resolveModelSelectionSource({ modelSelectionSource: "garbage" })).toBeUndefined();
    expect(resolveModelSelectionSource({})).toBeUndefined();
    expect(resolveModelSelectionSource({ modelSelectionSource: null })).toBeUndefined();
    expect(isExplicitModelSelection({ modelSelectionSource: "agent" })).toBe(false);
    expect(isExplicitModelSelection({ modelSelectionSource: "user" })).toBe(true);
  });
});
