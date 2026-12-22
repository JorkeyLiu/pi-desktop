import { describe, expect, it, vi } from "vitest";
import {
  BUILTIN_AGENT_ORGANIZATION,
  BUILTIN_DEFAULT_AGENT_ID,
  BUILTIN_GENERAL_AGENT_ID,
  DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS,
  MAX_AGENT_PINNED_PROVIDERS,
  builtinAgentDefinitions,
  parseAgentDefinition,
  resolveAgentToolNames,
  type AgentDefinition,
} from "@pi-desktop/shared";
import {
  findSubagentProviderSource,
  resolveAgentProviders,
  subagentProviderLookupError,
  type SubagentProviderSource,
} from "./subagent-definitions.js";
import {
  capabilitiesFromModelConfig,
  genericModelConfig,
} from "./model-capabilities.js";

describe("builtin agent catalog", () => {
  it("ships default (root) and general (delegate) with the builtin organization", () => {
    const agents = builtinAgentDefinitions();

    expect(agents.map((d) => d.id)).toEqual([
      BUILTIN_DEFAULT_AGENT_ID,
      BUILTIN_GENERAL_AGENT_ID,
    ]);
    const general = agents.find((d) => d.id === BUILTIN_GENERAL_AGENT_ID)!;
    expect(general.scope).toBe("builtin");
    expect(general.description.length).toBeGreaterThan(20);
    expect(general.prompt.length).toBeGreaterThan(50);
    // `tools: "*"` with no model/thinking pin: the delegate runs with the
    // environment's ordinary tools (non-ordinary excluded at resolve time),
    // the session model, and the inherited thinking level.
    expect(general.tools).toBe("*");
    expect(general.model).toBeUndefined();
    expect(general.thinkingLevel).toBeUndefined();
    expect(resolveAgentToolNames(general, ["Read", "Task", "asktool", "ToolSearch"])).toEqual(["Read"]);
    expect("maxTurns" in general).toBe(false);
    expect(general.idleTimeoutSeconds).toBe(DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS);
    expect(general.maxDurationSeconds).toBe(21_600);
    // The shipped organization parents general under default.
    expect(BUILTIN_AGENT_ORGANIZATION.parents[BUILTIN_GENERAL_AGENT_ID]).toBe(BUILTIN_DEFAULT_AGENT_ID);
  });

  it("parses a user-defined coordinator; retired keys warn and do not delegate", () => {
    // A delegating `nexus` is the user's own definition. Delegation
    // authority is NOT a definition property: the retired
    // `canDelegate`/`inheritTools` keys are ignored with warnings, and the
    // organization decides who may spawn whom. Catalog assembly (scope
    // assignment, shadowing) is host-core's scan; the shared parser is
    // what remains here.
    const parsed = parseAgentDefinition(
      "---\nid: nexus\nname: nexus\ndescription: User coordinator.\ntools: []\ncanDelegate: true\ninheritTools: true\npermission: auto\n---\nDelegate and synthesize.\n",
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.definition.tools).toEqual([]);
    expect("canDelegate" in parsed.definition).toBe(false);
    expect("inheritTools" in parsed.definition).toBe(false);
    expect("permission" in parsed.definition).toBe(false);
    // The shared parser matches frontmatter keys case-insensitively and
    // reports the lowercased key name.
    const warnings = parsed.warnings.join("\n");
    expect(warnings).toContain("ignoring retired `candelegate` key");
    expect(warnings).toContain("ignoring retired `inherittools` key");
    expect(warnings).toContain("ignoring retired `permission` key");
  });

  it("parses a project document's declared tools", () => {
    const parsed = parseAgentDefinition(
      "---\nid: explorer\ndescription: Project explorer.\ntools: [Read, Grep]\n---\nSearch locally.\n",
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.definition.id).toBe("explorer");
    expect(parsed.definition.tools).toEqual(["Read", "Grep"]);
  });
});


describe("resolveAgentProviders", () => {
  const providers: SubagentProviderSource[] = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      name: "Anthropic",
      vendorKey: "anthropic",
      baseUrl: "https://api.anthropic.com",
      authKind: "apiKey",
      apiStyle: "anthropic_messages",
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      name: "Local Ollama",
      vendorKey: "custom",
      baseUrl: "http://127.0.0.1:11434/v1",
      authKind: "none",
    },
  ];

  function definition(
    id: string,
    pin: { providerId: string; modelId: string } | undefined,
  ): AgentDefinition {
    return {
      id,
      name: id,
      description: `Delegate ${id}.`,
      tools: ["Read"],
      ...(pin ? { model: pin } : {}),
      prompt: "Do the thing.",
      scope: "global",
    };
  }

  const getSecret = async (id: string) =>
    id === providers[0].id ? "sk-test" : undefined;

  it("resolves a pin by vendor key, display name or stored id", async () => {
    const { providers: resolved, diagnostics } = await resolveAgentProviders({
      definitions: [
        definition("a", { providerId: "anthropic", modelId: "claude-haiku-4-5" }),
        definition("b", { providerId: "local ollama", modelId: "qwen3" }),
        definition("c", { providerId: providers[0].id, modelId: "claude-opus-4-5" }),
      ],
      providers,
      getSecret,
      resolveModel: async (provider, modelId) => {
        const modelConfig = {
          ...genericModelConfig(modelId, provider.baseUrl ?? ""),
          source: "models.dev" as const,
          reasoning: provider.vendorKey === "anthropic",
          supportedThinkingLevels: provider.vendorKey === "anthropic"
            ? (["low", "medium", "high"] as const)
            : [],
        };
        return {
          modelConfig,
          capabilities: capabilitiesFromModelConfig(modelConfig),
        };
      },
    });

    expect(diagnostics).toEqual([]);
    expect(Object.keys(resolved).sort()).toEqual(
      [
        "anthropic/claude-haiku-4-5",
        `${providers[0].id}/claude-opus-4-5`,
        "local ollama/qwen3",
      ].sort(),
    );
    const haiku = resolved["anthropic/claude-haiku-4-5"];
    expect(haiku.id).toBe(providers[0].id);
    expect(haiku.modelId).toBe("claude-haiku-4-5");
    expect(haiku.apiKey).toBe("sk-test");
    expect(haiku.apiStyle).toBe("anthropic_messages");
    // Capabilities come from the main-supplied models.dev record, not the session's.
    expect(haiku.supportsReasoning).toBe(true);
    expect(haiku.modelConfig?.source).toBe("models.dev");
    // An `authKind: none` provider needs no secret.
    expect(resolved["local ollama/qwen3"].apiKey).toBe("");
  });

  it("does not guess when a vendor alias matches multiple account rows", async () => {
    const duplicate = {
      ...providers[0],
      id: "33333333-3333-4333-8333-333333333333",
    };
    const { providers: resolved, diagnostics } = await resolveAgentProviders({
      definitions: [definition("ambiguous", { providerId: "anthropic", modelId: "claude-haiku-4-5" })],
      providers: [...providers, duplicate],
      getSecret,
    });

    expect(resolved).toEqual({});
    expect(diagnostics).toEqual([
      'ambiguous: no enabled provider matches "anthropic"',
    ]);
  });

  it("matches a unique display name after an ambiguous vendor alias", () => {
    const other = { ...providers[0], id: "33333333-3333-4333-8333-333333333333", name: "Other" };
    expect(findSubagentProviderSource("anthropic", [...providers, other])?.id).toBe(providers[0].id);
    expect(findSubagentProviderSource(other.id, [...providers, other])?.id).toBe(other.id);
  });

  it("does not guess when vendor and display name both collide", () => {
    const other = { ...providers[0], id: "33333333-3333-4333-8333-333333333333" };
    expect(findSubagentProviderSource("anthropic", [...providers, other])).toBeUndefined();
    expect(subagentProviderLookupError("anthropic", [...providers, other])).toBe(
      'provider alias "anthropic" matches multiple accounts; use the exact provider id',
    );
  });

  it("resolves each distinct pin once and reuses the secret lookup", async () => {
    const spy = vi.fn(getSecret);
    const { providers: resolved } = await resolveAgentProviders({
      definitions: [
        definition("a", { providerId: "anthropic", modelId: "claude-haiku-4-5" }),
        definition("b", { providerId: "anthropic", modelId: "claude-haiku-4-5" }),
        definition("c", { providerId: "anthropic", modelId: "claude-opus-4-5" }),
        definition("d", undefined),
      ],
      providers,
      getSecret: spy,
    });

    expect(Object.keys(resolved)).toHaveLength(2);
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("omits a pin it cannot resolve rather than substituting a provider", async () => {
    const { providers: resolved, diagnostics } = await resolveAgentProviders({
      definitions: [
        definition("a", { providerId: "openai", modelId: "gpt-5" }),
        definition("b", { providerId: "anthropic", modelId: "claude-haiku-4-5" }),
      ],
      providers,
      getSecret: async () => undefined,
    });

    expect(resolved).toEqual({});
    expect(diagnostics).toEqual([
      'a: no enabled provider matches "openai"',
      'b: provider "Anthropic" has no API key',
    ]);
  });

  it("stops after the pinned-provider cap", async () => {
    const many: SubagentProviderSource[] = Array.from(
      { length: MAX_AGENT_PINNED_PROVIDERS + 2 },
      (_, index) => ({
        id: `provider-${index}`,
        name: `Provider ${index}`,
        vendorKey: "custom",
        authKind: "none",
      }),
    );
    const { providers: resolved, diagnostics } = await resolveAgentProviders({
      definitions: many.map((provider, index) =>
        definition(`agent-${index}`, {
          providerId: provider.id,
          modelId: "local-model",
        }),
      ),
      providers: many,
      getSecret: async () => undefined,
    });

    expect(Object.keys(resolved)).toHaveLength(MAX_AGENT_PINNED_PROVIDERS);
    expect(diagnostics).toHaveLength(2);
    expect(diagnostics[0]).toContain("too many pinned providers");
  });

  it("survives a failing secret lookup", async () => {
    const { providers: resolved, diagnostics } = await resolveAgentProviders({
      definitions: [definition("a", { providerId: "anthropic", modelId: "claude-haiku-4-5" })],
      providers,
      getSecret: async () => {
        throw new Error("keychain locked");
      },
    });

    expect(resolved).toEqual({});
    expect(diagnostics[0]).toContain("has no API key");
  });
});


it("resolves definition-scoped fallback pins with their own credentials", async () => {
  const { providers, diagnostics } = await resolveAgentProviders({
    definitions: [{ id: "worker", name: "worker", description: "Fixture", tools: ["Read"], prompt: "Finish", scope: "global",
      model: { providerId: "primary", modelId: "one" },
      fallbackModels: [{ providerId: "other", modelId: "two" }, { providerId: "missing", modelId: "three" }],
    }],
    providers: [{ id: "primary", name: "Primary" }, { id: "other", name: "Other", headers: { "x-fixture": "backup" } }],
    getSecret: async (id) => `fixture-${id}`,
  });
  expect(providers["primary/one"].apiKey).toBe("fixture-primary");
  expect(providers["other/two"].apiKey).toBe("fixture-other");
  expect(providers["other/two"].headers).toEqual({ "x-fixture": "backup" });
  expect(providers["missing/three"]).toBeUndefined();
  expect(diagnostics).toEqual(['worker: no enabled provider matches "missing"']);
});

it("never resolves a disabled fallback provider", async () => {
  const resolved = await resolveAgentProviders({
    definitions: [{ id: "worker", name: "worker", description: "Fixture", tools: ["Read"], prompt: "Finish", scope: "global",
      fallbackModels: [{ providerId: "disabled", modelId: "private" }],
    }],
    providers: [{ id: "disabled", name: "Disabled", enabled: false, authKind: "none" }],
    getSecret: async () => { throw new Error("disabled credentials must not be read"); },
  });
  expect(resolved.providers).toEqual({});
  expect(resolved.diagnostics).toHaveLength(1);
});
