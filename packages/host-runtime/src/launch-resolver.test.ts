import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  BUILTIN_PRIMARY_AGENT_ID,
  BUILTIN_PRIMARY_AGENT_PROMPT,
  DEFAULT_SUBAGENT_WAKEUP_TIME_SECONDS,
  type PrimaryAgentDefinition,
} from "@pi-desktop/shared";
import { describe, expect, it } from "vitest";

import { createHeadlessLaunchResolver, type HostProviderRecord } from "./launch-resolver.js";

type Call = { method: string; params: Record<string, unknown> };

type HostOptions = {
  /** Effective primary Agent catalog rows; the builtin row by default. */
  agents?: PrimaryAgentDefinition[];
  /** Throw this host error code from `primaryAgents.catalog` instead. */
  catalogError?: string;
};

const builtinAgent: PrimaryAgentDefinition = {
  id: BUILTIN_PRIMARY_AGENT_ID,
  name: "Agent",
  description: "Default primary agent.",
  prompt: BUILTIN_PRIMARY_AGENT_PROMPT,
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
          case "agents.active":
            return { subagents: [] } as T;
          case "agents.disabledBuiltins":
            return { disabled: [] } as T;
          case "project.group.context":
            return { context: null } as T;
          case "project.memory.get":
            return { memory: { content: "remember me" } } as T;
          case "primaryAgents.catalog":
            if (options.catalogError) {
              throw Object.assign(new Error("catalog failed"), { errorCode: options.catalogError });
            }
            return { agents: options.agents ?? [builtinAgent], diagnostics: [] } as T;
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
      { defaultMode: "agent" },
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
  const researcher: PrimaryAgentDefinition = {
    id: "researcher",
    name: "Researcher",
    description: "Finds primary sources.",
    prompt: "You are a careful researcher.",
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
    expect(launch.sidecarParams.mode).toBe("researcher");
    expect(launch.sidecarParams.primaryAgentPrompt).toBe("You are a careful researcher.");
    expect(calls.find((call) => call.method === "primaryAgents.catalog")?.params).toEqual({});
  });

  it("honors a user definition that shadows the builtin id", async () => {
    const shadow: PrimaryAgentDefinition = {
      id: BUILTIN_PRIMARY_AGENT_ID,
      name: "House style",
      description: "",
      prompt: "You are the team's own agent.",
      scope: "project",
    };
    const { host } = hostWith([provider], { p1: "sk-test" }, { agents: [shadow, researcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a" }, {});
    expect(launch.sidecarParams.agentId).toBe(BUILTIN_PRIMARY_AGENT_ID);
    expect(launch.sidecarParams.primaryAgentPrompt).toBe("You are the team's own agent.");
  });

  it("falls back to the explicit builtin persona when no definition matches", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" }, { agents: [builtinAgent, researcher] });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a", agentId: "gone" }, {});
    expect(launch.sidecarParams.agentId).toBe(BUILTIN_PRIMARY_AGENT_ID);
    expect(launch.sidecarParams.primaryAgentPrompt).toBe(BUILTIN_PRIMARY_AGENT_PROMPT);
  });

  it("falls back to the explicit builtin persona when the catalog cannot be read", async () => {
    const { host } = hostWith([provider], { p1: "sk-test" }, { catalogError: "INTERNAL" });
    const resolver = createHeadlessLaunchResolver({ getHost: () => host, dataDir: "/data", log: () => undefined });
    const launch = await resolver.resolve("s1", { providerId: "p1", modelId: "gpt-a", agentId: "researcher" }, {});
    expect(launch.sidecarParams.agentId).toBe(BUILTIN_PRIMARY_AGENT_ID);
    expect(launch.sidecarParams.primaryAgentPrompt).toBe(BUILTIN_PRIMARY_AGENT_PROMPT);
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
    expect(launch.sidecarParams.primaryAgentPrompt).toBe("You are a careful researcher.");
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
    expect(launch.sidecarParams.primaryAgentPrompt).toBe("You are a careful researcher.");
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
      expect(launch.sidecarParams.primaryAgentPrompt).toBe("You are a careful researcher.");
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
