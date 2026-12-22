import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BUILTIN_AGENT_ORGANIZATION,
  BUILTIN_DEFAULT_AGENT_ID,
  BUILTIN_GENERAL_AGENT_ID,
  DEFAULT_AGENT_IDLE_TIMEOUT_SECONDS,
  MAX_AGENT_PINNED_PROVIDERS,
  builtinAgentDefinitions,
  resolveAgentToolNames,
  type AgentDefinition,
} from "@pi-desktop/shared";
import {
  agentDefinitionDir,
  findSubagentProviderSource,
  loadAgentCatalog,
  resolveAgentProviders,
  subagentProviderLookupError,
  type SubagentProviderSource,
} from "./subagent-definitions.js";
import {
  capabilitiesFromModelConfig,
  genericModelConfig,
} from "./model-capabilities.js";

describe("builtin agent catalog", () => {
  it("ships default (root) and general (delegate) with the builtin organization", async () => {
    // Isolated from the developer's real ~/.agents: an empty global dir and
    // a nonexistent organization file leave exactly the shipped rows.
    const emptyDir = await mkdtemp(join(tmpdir(), "pi-agents-empty-"));
    try {
    const catalog = await loadAgentCatalog(null, {
      overrideDir: emptyDir,
      organizationPath: join(emptyDir, "no-organization.json"),
    });

    expect(catalog.diagnostics).toEqual([]);
    expect(catalog.agents.map((d) => d.id)).toEqual([
      BUILTIN_DEFAULT_AGENT_ID,
      BUILTIN_GENERAL_AGENT_ID,
    ]);
    const general = catalog.agents.find((d) => d.id === BUILTIN_GENERAL_AGENT_ID)!;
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
    expect(catalog.organization).toEqual(BUILTIN_AGENT_ORGANIZATION);
    expect(catalog.organization.parents[BUILTIN_GENERAL_AGENT_ID]).toBe(BUILTIN_DEFAULT_AGENT_ID);
    // builtinAgentDefinitions() is the same shipped rows the loader merges.
    const shipped = builtinAgentDefinitions();
    expect(shipped.map((d) => d.id)).toEqual(catalog.agents.map((d) => d.id));
    expect(shipped.find((d) => d.id === BUILTIN_GENERAL_AGENT_ID)?.prompt).toBe(general.prompt);
    } finally {
      await rm(emptyDir, { recursive: true, force: true });
    }
  });

  it("loads a user-defined coordinator; retired keys warn and do not delegate", async () => {
    // A delegating `nexus` is the user's own definition (scope "global").
    // Delegation authority is NOT a definition property: the retired
    // `canDelegate`/`inheritTools` keys are ignored with warnings, and the
    // organization decides who may spawn whom.
    const catalog = await loadAgentCatalog(null, {
      userDocuments: [
        {
          id: "nexus",
          document:
            "---\nid: nexus\nname: nexus\ndescription: User coordinator.\ntools: []\ncanDelegate: true\ninheritTools: true\npermission: auto\n---\nDelegate and synthesize.\n",
        },
      ],
      organization: { parents: { nexus: "default", general: "nexus" } },
    });
    const nexus = catalog.agents.find((d) => d.id === "nexus")!;
    expect(nexus.scope).toBe("global");
    expect(nexus.tools).toEqual([]);
    expect("canDelegate" in nexus).toBe(false);
    expect("inheritTools" in nexus).toBe(false);
    expect("permission" in nexus).toBe(false);
    expect(catalog.organization.parents.nexus).toBe("default");
    expect(catalog.organization.parents.general).toBe("nexus");
    // The shared parser matches frontmatter keys case-insensitively and
    // reports the lowercased key name.
    expect(catalog.diagnostics.map((d) => d.message).join("\n")).toContain("ignoring retired `candelegate` key");
    expect(catalog.diagnostics.map((d) => d.message).join("\n")).toContain("ignoring retired `inherittools` key");
    expect(catalog.diagnostics.map((d) => d.message).join("\n")).toContain("ignoring retired `permission` key");
  });

  it("reads project definitions and lets project shadow global by id", async () => {
    const catalog = await loadAgentCatalog("/work/project", {
      userDocuments: [
        {
          id: "explorer",
          document: "---\nid: explorer\ndescription: Global explorer.\ntools: [Read]\n---\nSearch our way.\n",
        },
      ],
      projectDocuments: [
        {
          id: "explorer",
          document: "---\nid: explorer\ndescription: Project explorer.\ntools: [Read, Grep]\n---\nSearch locally.\n",
        },
      ],
    });

    const explorers = catalog.agents.filter((d) => d.id === "explorer");
    expect(explorers).toHaveLength(1);
    expect(explorers[0].scope).toBe("project");
    expect(explorers[0].tools).toEqual(["Read", "Grep"]);
    expect(explorers[0].projectPath).toBe("/work/project");
  });
});

describe("loadAgentCatalog", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "pi-agents-"));
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("loads global definitions from disk (id declared in the document)", async () => {
    await writeFile(
      join(dir, "explorer.md"),
      "---\nid: explorer\ndescription: Global explorer.\ntools: [Read]\n---\nSearch our way.\n",
      "utf8",
    );
    await writeFile(
      join(dir, "migrator.md"),
      "---\nid: migrator\ndescription: Apply a migration.\ntools: [Read, Edit]\n---\nMigrate.\n",
      "utf8",
    );

    const catalog = await loadAgentCatalog(null, { overrideDir: dir });

    expect(catalog.diagnostics).toEqual([]);
    const explorer = catalog.agents.find((d) => d.id === "explorer")!;
    expect(explorer.scope).toBe("global");
    expect(explorer.tools).toEqual(["Read"]);
    expect(catalog.agents.filter((d) => d.id === "explorer")).toHaveLength(1);
    // A user `explorer` is its own agent now; the builtins stay beside it.
    expect(catalog.agents.map((d) => d.id)).toContain(BUILTIN_GENERAL_AGENT_ID);
    expect(catalog.agents.map((d) => d.id)).toContain(BUILTIN_DEFAULT_AGENT_ID);
  });

  it("rejects a document without a declared id instead of deriving one from the file name", async () => {
    await writeFile(
      join(dir, "explorer.md"),
      "---\ndescription: No id here.\ntools: [Read]\n---\nSearch.\n",
      "utf8",
    );

    const catalog = await loadAgentCatalog(null, { overrideDir: dir });

    expect(catalog.agents.map((d) => d.id)).not.toContain("explorer");
    expect(catalog.diagnostics.map((d) => d.message).join("\n")).toContain("missing `id`");
  });

  it("drops a switched-off builtin from the catalog and keeps it as a builtin row", async () => {
    const catalog = await loadAgentCatalog(null, {
      disabledBuiltins: [BUILTIN_GENERAL_AGENT_ID],
    });

    expect(catalog.diagnostics).toEqual([]);
    expect(catalog.agents.map((d) => d.id)).not.toContain(BUILTIN_GENERAL_AGENT_ID);
    // Settings needs the row back: its switch is the only way on again, and a
    // builtin has no document to delete.
    expect(catalog.builtins.map((d) => d.id)).toContain(BUILTIN_GENERAL_AGENT_ID);
    expect(catalog.builtins.every((d) => d.scope === "builtin")).toBe(true);
  });

  it("lets a user document shadow a builtin id the user switched the builtin off", async () => {
    const catalog = await loadAgentCatalog(null, {
      userDocuments: [
        {
          id: "general",
          document: "---\nid: general\nname: general\ndescription: Mine.\ntools: [Read]\n---\nMine.\n",
          filePath: "/home/.agents/agents/general.md",
        },
      ],
      disabledBuiltins: ["general"],
    });

    expect(catalog.agents.find((d) => d.id === "general")?.scope).toBe("global");
    expect(catalog.builtins.map((d) => d.id)).not.toContain("general");
  });

  it("reports a malformed document without losing the others", async () => {
    await writeFile(join(dir, "broken.md"), "---\nid: broken\ntools: [Read]\n---\n\n", "utf8");
    await writeFile(
      join(dir, "good.md"),
      "---\nid: good\ndescription: Fine.\ntools: [Read, Task, Nope]\n---\nWork.\n",
      "utf8",
    );

    const catalog = await loadAgentCatalog(null, { overrideDir: dir });
    const messages = catalog.diagnostics.map((d) => d.message).join("\n");

    expect(catalog.agents.map((d) => d.id)).toContain("good");
    expect(catalog.agents.map((d) => d.id)).not.toContain("broken");
    expect(messages).toContain("missing `description`");
    // Non-ordinary tools are stripped with a warning, never honored.
    expect(messages).toContain('ignoring non-ordinary tool "Task"');
    const good = catalog.agents.find((d) => d.id === "good")!;
    expect(good.tools).toEqual(["Read", "Nope"]);
  });

  it("reads project directories only under a project context", async () => {
    await writeFile(
      join(dir, "project-only.md"),
      "---\nid: project-only\ndescription: Project agent.\ntools: [Read]\n---\nIgnore me.\n",
      "utf8",
    );

    // Isolated global dir: the assertion is "no project rows without a
    // project context", and the developer's real ~/.agents must not leak in.
    const emptyDir = await mkdtemp(join(tmpdir(), "pi-agents-empty-"));
    const withoutProject = await loadAgentCatalog(null, {
      overrideDir: emptyDir,
      organizationPath: join(emptyDir, "no-organization.json"),
    });
    await rm(emptyDir, { recursive: true, force: true });
    expect(agentDefinitionDir(dir)).toBe(join(homedir(), ".agents", "agents"));
    expect(withoutProject.agents.every((d) => d.scope === "builtin")).toBe(true);
    expect(withoutProject.agents.map((d) => d.id)).not.toContain("project-only");
    expect(withoutProject.diagnostics).toEqual([]);

    const withProject = await loadAgentCatalog("/work/project", {
      projectOverrideDir: dir,
    });
    const projectOnly = withProject.agents.find((d) => d.id === "project-only")!;
    expect(projectOnly.scope).toBe("project");
    expect(projectOnly.projectPath).toBe("/work/project");
  });

  it("orders global documents before builtins with each scope intact", async () => {
    const catalog = await loadAgentCatalog(null, {
      userDocuments: [
        {
          id: "explorer",
          document:
            "---\nid: explorer\nname: explorer\ndescription: My explorer.\ntools: [Read, Grep]\n---\nMine.\n",
          filePath: "/home/.agents/agents/explorer.md",
        },
        {
          id: "test-runner",
          document:
            "---\nid: test-runner\nname: test-runner\ndescription: My runner.\ntools: [Bash]\n---\nRun it.\n",
          filePath: "/home/.agents/agents/test-runner.md",
        },
        {
          id: "note-taker",
          document:
            "---\nid: note-taker\nname: note-taker\ndescription: Take notes.\ntools: [Read, Write]\n---\nWrite notes.\n",
          filePath: "/home/.agents/agents/note-taker.md",
        },
      ],
    });

    expect(catalog.diagnostics).toEqual([]);
    const byId = new Map(catalog.agents.map((d) => [d.id, d]));
    expect(byId.get("explorer")!.scope).toBe("global");
    expect(byId.get("test-runner")!.scope).toBe("global");
    expect(byId.get("test-runner")!.source?.path).toBe("/home/.agents/agents/test-runner.md");
    expect(byId.get("note-taker")!.tools).toEqual(["Read", "Write"]);
    expect(byId.get("general")!.scope).toBe("builtin");
    expect(catalog.agents.filter((d) => d.id === "explorer")).toHaveLength(1);
  });

  it("reports a malformed user document without losing the others", async () => {
    const catalog = await loadAgentCatalog(null, {
      userDocuments: [
        { id: "broken", document: "---\nid: broken\ntools: [Read]\n---\n\n" },
        {
          id: "fine",
          document: "---\nid: fine\ndescription: Fine.\ntools: [Read]\n---\nWork.\n",
        },
      ],
    });
    const messages = catalog.diagnostics.map((d) => d.message).join("\n");

    expect(catalog.agents.map((d) => d.id)).toContain("fine");
    expect(catalog.agents.map((d) => d.id)).not.toContain("broken");
    expect(messages).toContain('agent document "broken"');
    expect(messages).toContain("missing `description`");
    // The builtin is untouched by one bad registry entry.
    expect(catalog.agents.map((d) => d.id)).toContain("general");
  });

  it("falls back to the builtin organization when the saved one is invalid", async () => {
    const catalog = await loadAgentCatalog(null, {
      organization: { parents: { general: "general" } },
    });

    expect(catalog.diagnostics.map((d) => d.message).join("\n")).toContain("organization:");
    expect(catalog.organization).toEqual(BUILTIN_AGENT_ORGANIZATION);
  });

  it("returns handed-in user documents alongside the winning builtins, with no diagnostics", async () => {
    const catalog = await loadAgentCatalog(null, {
      userDocuments: [
        {
          id: "explorer",
          document: "---\nid: explorer\ndescription: Mine.\ntools: [Read]\n---\nMine.\n",
        },
      ],
    });

    expect(catalog.agents.map((d) => d.id)).toContain("explorer");
    expect(catalog.builtins.map((d) => d.id)).toContain("general");
    expect(catalog.diagnostics).toEqual([]);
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
