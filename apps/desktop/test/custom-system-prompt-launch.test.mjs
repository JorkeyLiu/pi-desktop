import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSessionLaunchRuntime } = await import("../electron/main/runtime/session-launch.ts");

// User-owned instructions are additive only: `APPEND_SYSTEM.md` reaches the
// launch as its own layer, while `SYSTEM.md` is retired and reaches nothing.
// The persona comes from the primary Agent catalog, so the Host response is
// modelled here instead of left to the resolver's failure path.
//
// Both layers are synthetic: `HOME` points at a temp directory, so the
// developer's real `~/.pi/agent` is never read.
const home = mkdtempSync(join(tmpdir(), "pi-append-home-"));
const workspace = mkdtempSync(join(tmpdir(), "pi-append-ws-"));
const priorHome = process.env.HOME;
process.env.HOME = home;

test.after(() => {
  if (priorHome === undefined) delete process.env.HOME;
  else process.env.HOME = priorHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(workspace, { recursive: true, force: true });
});

mkdirSync(join(home, ".pi", "agent"), { recursive: true });
writeFileSync(join(home, ".pi", "agent", "APPEND_SYSTEM.md"), "MARKER-APPEND-GLOBAL");
writeFileSync(join(home, ".pi", "agent", "SYSTEM.md"), "MARKER-RETIRED-SYSTEM-GLOBAL");

const shell = { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true };
const provider = {
  id: "fixture-provider", vendorKey: "fixture", name: "Fixture", enabled: true,
  authKind: "none", baseUrl: "http://127.0.0.1:1/v1", apiStyle: "openai-chat",
  models: [{ id: "parent", thinkingLevels: ["off"] }],
};

function launchRuntime() {
  const catalogCalls = [];
  const runtime = createSessionLaunchRuntime({
    runtimeState: { host: {
      isAvailable: () => true,
      call: async (method, input) => {
        if (method === "commandShells.list") return { configuredId: "bash", effective: shell, fallback: false, choices: [shell] };
        if (method === "providers.list") return { providers: [provider] };
        if (method === "providers.getSecret") return {};
        if (method === "skills.disabledBuiltins") return { disabled: [] };
        if (method === "skills.active") return { skills: [] };
        if (method === "mcp.active") return { servers: [] };
        if (method === "project.memory.get") return {};
        if (method === "project.group.context") return { context: { roots: [] } };
        if (method === "agents.catalog") {
          catalogCalls.push(input);
          return {
            agents: [
              {
                id: "custom-reviewer",
                name: "Reviewer",
                description: "Reviews code.",
                prompt: "You are a meticulous reviewer.",
                scope: "global",
              },
            ],
            organization: { parents: {} },
            diagnostics: [],
          };
        }
        throw new Error(`Unexpected host call ${method}`);
      },
    } },
    logger: { app() {} }, userMcp: { setRecords() {}, toolsForProject: async () => [] },
    plugins: { listLoaded: () => [], getSkills: () => [], getTools: () => [], getAgentExtensions: () => [] },
    sessionProjects: new Map(), dataDir: workspace, vendorOAuth: {},
    modelsDevCatalog: { configureAccount: () => {}, ensureLoaded: async () => {}, findModel: () => undefined },
    getWorkspacePath: () => workspace, pluginActiveInProject: () => true,
    bindingForModel: (row, id) => row.models.find((m) => m.id === id),
    effectiveSubagentModelConfig: () => ({}),
    normalizeThinkingLevel: () => "off",
  });
  return { runtime, catalogCalls };
}

async function launchParams(runtime) {
  const launch = await runtime.resolveAgentRuntimeLaunch("session", {
    providerId: provider.id, modelId: "parent", projectPath: workspace,
  }, { defaultAgentId: "custom-reviewer" });
  return launch.sidecarParams;
}

test("launch reads the Agent catalog and carries APPEND_SYSTEM.md without SYSTEM.md", async () => {
  const { runtime, catalogCalls } = launchRuntime();

  // Only the global additive layer exists: it applies, the persona comes from
  // the selected definition, and the catalog was actually asked.
  const globalOnly = await launchParams(runtime);
  assert.deepEqual(catalogCalls[0], { projectPath: workspace }, "the launch resolves the Agent catalog");
  assert.equal(globalOnly.agentDefinition.prompt, "You are a meticulous reviewer.");
  assert.equal(globalOnly.appendSystemPrompt, "MARKER-APPEND-GLOBAL");

  // Project .pi/APPEND_SYSTEM.md wins the additive layer over the global file.
  mkdirSync(join(workspace, ".pi"), { recursive: true });
  writeFileSync(join(workspace, ".pi", "APPEND_SYSTEM.md"), "MARKER-PROJECT-APPEND");
  const projectAppend = await launchParams(runtime);
  assert.equal(projectAppend.appendSystemPrompt, "MARKER-PROJECT-APPEND");

  // A project .pi/SYSTEM.md is retired: it reaches no launch parameter at any
  // level, and the persona is untouched by it.
  writeFileSync(join(workspace, ".pi", "SYSTEM.md"), "MARKER-RETIRED-SYSTEM-PROJECT");
  const retired = await launchParams(runtime);
  assert.equal(retired.appendSystemPrompt, "MARKER-PROJECT-APPEND");
  assert.equal(retired.agentDefinition.prompt, "You are a meticulous reviewer.");
  assert.equal("customSystemPrompt" in retired, false, "SYSTEM.md has no launch carrier");
  assert.equal("systemPrompt" in retired, false, "SYSTEM.md has no launch carrier");
  const serialized = JSON.stringify(retired);
  assert.ok(!serialized.includes("MARKER-RETIRED-SYSTEM"), "SYSTEM.md never reaches a launch");

  // Deleting the project files reverts to the global additive layer.
  rmSync(join(workspace, ".pi"), { recursive: true, force: true });
  const backToGlobal = await launchParams(runtime);
  assert.equal(backToGlobal.appendSystemPrompt, "MARKER-APPEND-GLOBAL");
});
