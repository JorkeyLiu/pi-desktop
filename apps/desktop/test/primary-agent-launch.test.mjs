import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import {
  BUILTIN_DEFAULT_AGENT_PROMPT,
  resolveAgentLaunch,
} from "@pi-desktop/shared";
import { repositoryRoot } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

/**
 * Bundle one launch entry so the test drives the real `createSessionLaunchRuntime`
 * with only the host process and the filesystem as boundaries. The entry also
 * re-exports the remote-host bootstrap setter, so a remote launch can be
 * exercised with an injected adapter instead of a live SSH host.
 */
async function bundle(dir) {
  const entry = join(dir, "entry.ts");
  await writeFile(
    entry,
    [
      `export { createSessionLaunchRuntime } from ${JSON.stringify(join(root, "apps/desktop/electron/main/runtime/session-launch.ts"))};`,
      `export { setActiveRemoteHostsBoot } from ${JSON.stringify(join(root, "apps/desktop/electron/main/bootstrap/remote-hosts.ts"))};`,
    ].join("\n"),
  );
  const outfile = join(dir, "launch.mjs");
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    format: "esm",
    packages: "external",
    nodePaths: [join(root, "apps/desktop/node_modules")],
  });
  return import(pathToFileURL(outfile).href);
}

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

function harness({ module, remoteBoot } = {}) {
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
      if (method === "secrets.getForRuntime") return { value: "" };
      if (method === "settings.get") return { defaultAgentId: "default" };
      if (method === "project.group.context") return { context: { roots: [] } };
      if (method === "agents.catalog") {
        catalogCalls.push(input);
        if (catalogBehavior === "unavailable") throw new Error("catalog down");
        if (catalogBehavior === "builtin-only") {
          return {
            agents: [
              {
                id: "default",
                name: "Default",
                description: "Builtin",
                prompt: BUILTIN_DEFAULT_AGENT_PROMPT,
                scope: "builtin",
              },
            ],
            organization: { parents: {} },
            diagnostics: [],
          };
        }
        return {
          agents: [
            {
              id: "custom-reviewer",
              name: "Reviewer",
              description: "Reviews code.",
              prompt: "You are a meticulous reviewer.",
              scope: "project",
              aliases: ["code-reviewer"],
            },
            // A user definition shadowing the builtin id: the catalog is the
            // authority even for `agent`, so launch must not short-circuit it.
            {
              id: "default",
              name: "Release captain",
              description: "Ships releases.",
              prompt: "You are the release captain.",
              scope: "global",
            },
          ],
          organization: { parents: {} },
          diagnostics: [],
        };
      }
      throw new Error("Unexpected fixture Host method: " + method);
    },
  };
  const runtime = module.createSessionLaunchRuntime({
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
    dataDir: "/tmp/pi-desktop-launch-fixture",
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
  });
  if (remoteBoot && module.setActiveRemoteHostsBoot) module.setActiveRemoteHostsBoot(remoteBoot);
  return {
    logs,
    catalogCalls,
    setCatalogBehavior(value) {
      catalogBehavior = value;
    },
    launch: (session, settings) =>
      runtime.resolveAgentRuntimeLaunch(
        "session-fixture",
        { providerId: provider.id, modelId: provider.defaultModelId, ...session },
        {
          defaultProviderId: provider.id,
          defaultModelId: provider.defaultModelId,
          jevEnabled: false,
          ...settings,
        },
      ),
  };
}

test("session launch resolves the selected Agent and always states an explicit persona", async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.primary-agent-launch-test-"));
  const priorHome = process.env.HOME;
  process.env.HOME = temp;
  const personal = join(temp, "proj");
  await mkdir(join(personal, ".pi"), { recursive: true });
  await mkdir(join(temp, ".pi", "agent"), { recursive: true });
  // A retired SYSTEM.md must never reach a Desktop launch again, while the
  // additive APPEND_SYSTEM.md layer stays honoured.
  await writeFile(join(temp, ".pi", "agent", "SYSTEM.md"), "MARKER-RETIRED-SYSTEM-GLOBAL");
  await writeFile(join(temp, ".pi", "agent", "APPEND_SYSTEM.md"), "MARKER-APPEND-GLOBAL");
  await writeFile(join(personal, ".pi", "SYSTEM.md"), "MARKER-RETIRED-SYSTEM-PROJECT");
  await writeFile(join(personal, ".pi", "APPEND_SYSTEM.md"), "MARKER-APPEND-PROJECT");
  try {
    const module = await bundle(temp);

    // 1. A user definition shadowing the builtin id is honoured: the builtin
    //    id is not a short-circuit and the catalog is always read.
    {
      const h = harness({ module });
      const launch = await h.launch({ projectPath: personal }, { defaultAgentId: "default" });
      assert.equal(launch.sidecarParams.agentId, "default");
      assert.equal(launch.sidecarParams.agentDefinition.prompt, "You are the release captain.");
      assert.deepEqual(h.catalogCalls, [{ projectPath: personal }], "the builtin id reads the catalog");
    }

    // 2. A selected user definition resolves to its prompt, once.
    {
      const h = harness({ module });
      const launch = await h.launch({ projectPath: personal }, { defaultAgentId: "custom-reviewer" });
      assert.equal(launch.sidecarParams.agentId, "custom-reviewer");
      assert.equal(launch.sidecarParams.mode, "custom-reviewer");
      assert.equal(launch.sidecarParams.agentDefinition.prompt, "You are a meticulous reviewer.");
    }

    // 3. An id that used to be an alias is just an unknown id now: the explicit
    //    id stays in the selection and the builtin prompt is used, with no
    //    silent rewrite to another definition.
    {
      const h = harness({ module });
      const launch = await h.launch({ projectPath: personal }, { defaultAgentId: "code-reviewer" });
      assert.equal(launch.sidecarParams.agentId, "default");
      assert.equal(launch.sidecarParams.agentDefinition.id, "default");
      assert.equal(launch.sidecarParams.agentDefinition.prompt, "You are the release captain.");
      assert.ok(
        h.logs.some(
          (entry) =>
            entry[2] === "agent not found; using builtin agent" &&
            entry[3]?.data?.agentId === "code-reviewer",
        ),
        "an unknown id falls back to builtin while the stored id is reported",
      );
    }

    // 4. A deleted/unknown id states the original builtin product prompt
    //    explicitly — with SYSTEM.md on disk the persona is still the builtin.
    {
      const h = harness({ module });
      const launch = await h.launch({ projectPath: personal }, { defaultAgentId: "deleted-agent" });
      assert.equal(launch.sidecarParams.agentId, "default");
      assert.equal(launch.sidecarParams.agentDefinition.id, "default");
      assert.equal(launch.sidecarParams.agentDefinition.prompt, "You are the release captain.");
      assert.ok(
        h.logs.some(
          (entry) =>
            entry[2] === "agent not found; using builtin agent" &&
            entry[3]?.data?.agentId === "deleted-agent",
        ),
        "a missing selection falls back to builtin with a diagnostic",
      );
      for (const entry of h.logs) {
        const serialized = JSON.stringify(entry);
        assert.ok(!serialized.includes(BUILTIN_DEFAULT_AGENT_PROMPT), "logs never carry the prompt");
        assert.ok(!serialized.includes("You are the release captain."), "logs never carry the prompt");
        assert.ok(!serialized.includes("MARKER-RETIRED-SYSTEM"), "logs never name a context file");
      }
    }

    // 5. An unreadable catalog states the same explicit builtin prompt.
    {
      const h = harness({ module });
      h.setCatalogBehavior("unavailable");
      const launch = await h.launch({ projectPath: personal }, { defaultAgentId: "custom-reviewer" });
      assert.equal(launch.sidecarParams.agentId, "default");
      assert.equal(launch.sidecarParams.agentDefinition.prompt, BUILTIN_DEFAULT_AGENT_PROMPT);
      assert.ok(
        h.logs.some((entry) => entry[2] === "agent catalog unavailable; using builtin agent"),
        "an unreadable catalog falls back to builtin with a diagnostic",
      );
    }

    // 6. The appended layers are separate: retired SYSTEM.md content reaches
    //    nothing, project APPEND wins its kind, and the legacy keys are gone.
    {
      const h = harness({ module });
      const launch = await h.launch({ projectPath: personal }, { defaultAgentId: "custom-reviewer" });
      const params = launch.sidecarParams;
      assert.equal(params.appendSystemPrompt, "MARKER-APPEND-PROJECT");
      assert.equal("customSystemPrompt" in params, false, "no retired SYSTEM.md carrier");
      assert.equal("systemPrompt" in params, false, "no retired SYSTEM.md carrier");
      assert.equal("primaryAgentPrompt" in params, false, "no retired prompt-only echo");
      assert.deepEqual(
        params.agentCatalog.agents.map((agent) => agent.id),
        ["custom-reviewer", "default"],
        "the canonical catalog crosses alongside the definition",
      );
      const serialized = JSON.stringify(params);
      assert.ok(!serialized.includes("MARKER-RETIRED-SYSTEM"), "SYSTEM.md never reaches a launch");
      // The persona is exactly the selected prompt, never doubled or appended to.
      assert.equal(params.agentDefinition.prompt, "You are a meticulous reviewer.");
    }

    // 7. Without a project APPEND the global one still applies.
    {
      const h = harness({ module });
      const launch = await h.launch({ projectPath: "/nonexistent-project" }, { defaultAgentId: "default" });
      assert.equal(launch.sidecarParams.appendSystemPrompt, "MARKER-APPEND-GLOBAL");
      assert.ok(!JSON.stringify(launch.sidecarParams).includes("MARKER-RETIRED-SYSTEM"));
    }

    // 8. A remote workspace is never scanned as a local project directory: the
    //    Agent catalog resolves globally and APPEND uses the global layer even
    //    though the same path exists locally with its own `.pi` files.
    {
      const remotePath = join(temp, "remote-workspace");
      await mkdir(join(remotePath, ".pi"), { recursive: true });
      await writeFile(join(remotePath, ".pi", "APPEND_SYSTEM.md"), "MARKER-REMOTE-MUST-NOT-SCAN");
      await writeFile(join(remotePath, ".pi", "SYSTEM.md"), "MARKER-REMOTE-MUST-NOT-SCAN");
      const remoteBoot = {
        workspaceCommandShell: async () => ({
          id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true,
        }),
        workspaceFiles: async () => ({ entries: [] }),
      };
      const h = harness({ module, remoteBoot });
      const launch = await h.launch(
        {
          projectPath: remotePath,
          remoteWorkspace: { hostKey: "fixture-host", path: remotePath },
        },
        { defaultAgentId: "custom-reviewer" },
      );
      assert.deepEqual(h.catalogCalls, [{}], "a remote project reads the global Agent catalog");
      assert.equal(launch.sidecarParams.appendSystemPrompt, "MARKER-APPEND-GLOBAL");
      const serialized = JSON.stringify(launch.sidecarParams);
      assert.ok(!serialized.includes("MARKER-REMOTE-MUST-NOT-SCAN"), "a remote root is never scanned locally");
    }
  } finally {
    if (priorHome === undefined) delete process.env.HOME;
    else process.env.HOME = priorHome;
    await rm(temp, { recursive: true, force: true });
  }
});

test("the shared catalog resolution is the single authority for fallbacks", () => {
  // The Desktop launcher delegates to this exact function, so the fallback
  // contract is pinned once, next to the other launch assertions.
  const unavailable = resolveAgentLaunch(undefined, "custom");
  assert.equal(unavailable.agentId, "default");
  assert.equal(unavailable.prompt, BUILTIN_DEFAULT_AGENT_PROMPT);
  assert.equal(unavailable.definition.id, "default");
  assert.equal(unavailable.definition.scope, "builtin");
  assert.equal(unavailable.fallbackReason, "unavailable");
  const missing = resolveAgentLaunch({ agents: [], diagnostics: [] }, "custom");
  assert.equal(missing.agentId, "default");
  assert.equal(missing.prompt, BUILTIN_DEFAULT_AGENT_PROMPT);
  assert.equal(missing.definition.id, "default");
  assert.equal(missing.fallbackReason, "missing");
});
