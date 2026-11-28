import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

test("session launch resolves the selected primary Agent prompt, falling back to builtin", async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.primary-agent-launch-test-"));
  const priorHome = process.env.HOME;
  process.env.HOME = temp;
  try {
    const bundle = join(temp, "session-launch.mjs");
    await build({
      entryPoints: [join(root, "apps/desktop/electron/main/runtime/session-launch.ts")],
      outfile: bundle,
      bundle: true,
      platform: "node",
      format: "esm",
      packages: "external",
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    const { createSessionLaunchRuntime } = await import(pathToFileURL(bundle).href);
    const provider = {
      id: "fixture-provider",
      name: "Fixture provider",
      authKind: "none",
      apiStyle: "openai-completions",
      baseUrl: "http://127.0.0.1:11434/v1",
      enabled: true,
      defaultModelId: "fixture-model",
      models: [],
    };
    const logs = [];
    const catalogCalls = [];
    let catalogBehavior = "custom";
    const host = {
      isAvailable: () => true,
      async call(method, input) {
        if (method === "commandShells.list") {
          const shell = {
            id: "bash",
            label: "Bash",
            dialect: "posix",
            available: true,
            isDefault: true,
          };
          return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        }
        if (method === "providers.list") return { providers: [provider] };
        if (method === "providers.getSecret") return { value: "" };
        if (method === "skills.disabledBuiltins") return { disabled: [] };
        if (method === "skills.active") return { skills: [] };
        if (method === "mcp.active") return { servers: [] };
        if (method === "agents.active") return { subagents: [] };
        if (method === "agents.disabledBuiltins") return { disabled: [] };
        if (method === "secrets.getForRuntime") return { value: "" };
        if (method === "primaryAgents.catalog") {
          catalogCalls.push(input);
          if (catalogBehavior === "unavailable") throw new Error("catalog down");
          return {
            agents: [
              {
                id: "custom-reviewer",
                name: "Reviewer",
                description: "Reviews code.",
                prompt: "You are a meticulous reviewer.",
                scope: "project",
              },
            ],
            diagnostics: [],
          };
        }
        throw new Error("Unexpected fixture Host method: " + method);
      },
    };
    const dependencies = {
      runtimeState: {
        host,
        sidecar: { setVendorAuthBindings() {} },
        agentHostBridge: null,
      },
      logger: { app(...args) { logs.push(args); } },
      userMcp: { setRecords() {}, async toolsForProject() { return []; } },
      plugins: {
        getTools: () => [],
        getSkills: () => [],
        listLoaded: () => [],
        getAgentExtensions: () => [],
      },
      sessionProjects: new Map(),
      dataDir: temp,
      vendorOAuth: { async bindingFor() { return undefined; } },
      modelsDevCatalog: {
        async ensureLoaded() {},
        configureAccount() {},
        findModel() { return undefined; },
      },
      getWorkspacePath: () => null,
      pluginActiveInProject: () => true,
      bindingForModel: () => undefined,
      effectiveSubagentModelConfig: () => ({ modelConfig: undefined, capabilities: {} }),
      normalizeThinkingLevel: () => "off",
    };
    const launchRuntime = createSessionLaunchRuntime(dependencies);
    const launch = (session, settings) =>
      launchRuntime.resolveAgentRuntimeLaunch(
        "session-fixture",
        { providerId: provider.id, modelId: provider.defaultModelId, ...session },
        {
          defaultProviderId: provider.id,
          defaultModelId: provider.defaultModelId,
          jevEnabled: false,
          ...settings,
        },
      );

    const baseSettings = { defaultAgentId: "custom-reviewer" };
    const selected = await launch({ projectPath: "/proj" }, baseSettings);
    assert.equal(selected.sidecarParams.agentId, "custom-reviewer");
    // Deprecated echo for older runners; new code reads `agentId`.
    assert.equal(selected.sidecarParams.mode, "custom-reviewer");
    assert.equal(selected.sidecarParams.primaryAgentPrompt, "You are a meticulous reviewer.");
    assert.deepEqual(catalogCalls, [{ projectPath: "/proj" }]);

    catalogCalls.length = 0;
    const missing = await launch({ projectPath: "/proj" }, { defaultAgentId: "deleted-agent" });
    assert.equal(missing.sidecarParams.agentId, "agent");
    assert.equal("primaryAgentPrompt" in missing.sidecarParams, false);
    assert.ok(
      logs.some(
        (entry) =>
          entry[2] === "primary agent not found; using builtin agent" &&
          entry[3]?.data?.agentId === "deleted-agent",
      ),
      "a missing selection falls back to builtin with a diagnostic",
    );

    logs.length = 0;
    catalogBehavior = "unavailable";
    const offline = await launch({ projectPath: "/proj" }, baseSettings);
    assert.equal(offline.sidecarParams.agentId, "agent");
    assert.equal("primaryAgentPrompt" in offline.sidecarParams, false);
    assert.ok(
      logs.some((entry) => entry[2] === "primary agent catalog unavailable; using builtin agent"),
      "an unreadable catalog falls back to builtin with a diagnostic",
    );

    catalogCalls.length = 0;
    const builtin = await launch({ projectPath: "/proj" }, { defaultAgentId: "agent" });
    assert.equal(builtin.sidecarParams.agentId, "agent");
    assert.equal("primaryAgentPrompt" in builtin.sidecarParams, false);
    assert.deepEqual(catalogCalls, [], "the builtin agent launches without a catalog read");
  } finally {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    await rm(temp, { recursive: true, force: true });
  }
});
