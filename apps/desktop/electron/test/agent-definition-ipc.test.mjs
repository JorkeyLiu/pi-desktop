/**
 * Unit tests for the unified Agent definition IPC channels and the Electron
 * root-launch resolution. Handlers are thin forwarders to the host `agents.*`
 * RPC family plus change-event republication, so the tests drive them with a
 * stub registrar/host and assert the exact wire params and events. A real
 * host process never boots.
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));
const { registerAgentDefinitionIpc } = await import("../main/ipc/agent-definition-ipc.ts");
const { resolveSessionAgentLaunch } = await import("../main/runtime/agent-launch.ts");

function setup({ workspaceRoot = "/work/project", hostResult } = {}) {
  const handlers = new Map();
  const registrar = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
  const calls = [];
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      return hostResult ?? { agents: [], diagnostics: [] };
    },
  };
  const events = [];
  const revealed = [];
  registerAgentDefinitionIpc({
    registrar,
    getHost: () => host,
    optionalWorkspaceRoot: async () => workspaceRoot,
    stripWinLongPrefix: (path) => path,
    showItemInFolder: (path) => revealed.push(path),
    sendToRenderer: (channel, payload) => events.push({ channel, payload }),
  });
  return { handlers, calls, events, revealed };
}

const definition = (id, extra = {}) => ({
  id,
  name: id,
  description: "",
  prompt: `You are ${id}.`,
  tools: "*",
  scope: "global",
  ...extra,
});

test("catalog forwards agents.catalog with the resolved project and echoes it", async () => {
  const { handlers, calls } = setup();
  const result = await handlers.get("pi-desktop/agent/catalog")({});
  assert.deepEqual(calls, [{ method: "agents.catalog", params: { projectPath: "/work/project" } }]);
  assert.equal(result.projectPath, "/work/project");
});

test("catalog with projectPath null stays global (no workspace fallback)", async () => {
  const { handlers, calls } = setup();
  const result = await handlers.get("pi-desktop/agent/catalog")({ projectPath: null });
  assert.deepEqual(calls, [{ method: "agents.catalog", params: {} }]);
  assert.equal(result.projectPath, null);
});

test("create forwards flat params to agents.create and emits a definition change", async () => {
  const { handlers, calls, events } = setup({ hostResult: { agent: definition("scout") } });
  await handlers.get("pi-desktop/agent/create")({
    id: "scout",
    name: "Scout",
    prompt: "Look around.",
    tools: [],
    projectPath: null,
  });
  assert.deepEqual(calls, [
    {
      method: "agents.create",
      params: { id: "scout", name: "Scout", prompt: "Look around.", tools: [] },
    },
  ]);
  assert.deepEqual(events, [
    { channel: "pi-desktop/agent/event/changed", payload: { kind: "definition" } },
  ]);
});

test("update requires targetId and resolves scope with the workspace fallback", async () => {
  const { handlers, calls } = setup({ hostResult: { agent: definition("scout") } });
  await assert.rejects(
    () => handlers.get("pi-desktop/agent/update")({ id: "scout" }),
    /targetId required/,
  );
  await handlers.get("pi-desktop/agent/update")({ targetId: "scout", prompt: "New.", tools: ["read"] });
  assert.deepEqual(calls[0], {
    method: "agents.update",
    params: { targetId: "scout", prompt: "New.", tools: ["read"], projectPath: "/work/project" },
  });
});

test("update honors scope over projectPath (global drops it, project falls back to the workspace)", async () => {
  const { handlers, calls } = setup({ hostResult: { agent: definition("scout") } });
  await handlers.get("pi-desktop/agent/update")({ targetId: "scout", prompt: "P.", scope: "project" });
  assert.deepEqual(calls[0].params, {
    targetId: "scout",
    prompt: "P.",
    scope: "project",
    projectPath: "/work/project",
  });
  await handlers.get("pi-desktop/agent/update")({
    targetId: "scout",
    prompt: "G.",
    scope: "global",
    projectPath: "/x",
  });
  assert.deepEqual(calls[1].params, { targetId: "scout", prompt: "G.", scope: "global" });
});

test("reveals honor scope over projectPath", async () => {
  const hostResult = {
    agent: definition("scout", { source: { scope: "global", path: "/home/u/.agents/agents/scout.md" } }),
    body: "secret prompt",
  };
  const global = setup({ hostResult });
  await global.handlers.get("pi-desktop/agent/reveal")({ id: "scout", scope: "global", projectPath: "/somewhere" });
  assert.deepEqual(global.calls, [{ method: "agents.read", params: { id: "scout" } }]);
  const project = setup({ hostResult });
  await project.handlers.get("pi-desktop/agent/reveal")({ id: "scout", scope: "project" });
  assert.deepEqual(project.calls, [
    { method: "agents.read", params: { id: "scout", projectPath: "/work/project" } },
  ]);
});

test("remove resolves scope through the shared target-scope rule", async () => {
  const { handlers, calls } = setup({ hostResult: { ok: true } });
  await handlers.get("pi-desktop/agent/remove")({ id: "scout", scope: "project" });
  assert.deepEqual(calls[0].params, { id: "scout", scope: "project", projectPath: "/work/project" });
  await handlers.get("pi-desktop/agent/remove")({ id: "scout", scope: "global", projectPath: "/x" });
  assert.deepEqual(calls[1].params, { id: "scout", scope: "global" });
});

test("read requires an id", async () => {
  const { handlers } = setup();
  await assert.rejects(() => handlers.get("pi-desktop/agent/read")({}), /id required/);
});

test("setEnabled coerces enabled to a strict boolean", async () => {
  const { handlers, calls } = setup({ hostResult: { agent: definition("scout") } });
  await handlers.get("pi-desktop/agent/setEnabled")({ id: "scout", enabled: "yes" });
  assert.equal(calls[0].method, "agents.setEnabled");
  assert.equal(calls[0].params.enabled, false);
});

test("resetEnabled refuses anything but a global row with a projectPath", async () => {
  const { handlers, calls } = setup();
  await assert.rejects(
    () => handlers.get("pi-desktop/agent/resetEnabled")({ id: "scout", level: "project", projectPath: "/work/project" }),
    /global row/,
  );
  await assert.rejects(
    () => handlers.get("pi-desktop/agent/resetEnabled")({ id: "scout", level: "global" }),
    /global row/,
  );
  assert.deepEqual(calls, []);
});

test("organization get forwards agents.organization.get", async () => {
  const { handlers, calls } = setup({ hostResult: { organization: { parents: {} } } });
  await handlers.get("pi-desktop/agent/organization/get")();
  assert.deepEqual(calls, [{ method: "agents.organization.get", params: {} }]);
});

test("organization set rejects a cyclic forest before the host sees it", async () => {
  const { handlers, calls } = setup();
  await assert.rejects(
    () =>
      handlers.get("pi-desktop/agent/organization/set")({
        organization: { parents: { a: "c", b: "a", c: "b" } },
      }),
    /invalid agent organization/,
  );
  assert.deepEqual(calls, []);
});

test("organization set forwards a valid forest and emits an organization change", async () => {
  const { handlers, calls, events } = setup({
    hostResult: { organization: { parents: { scout: "default" } } },
  });
  await handlers.get("pi-desktop/agent/organization/set")({
    organization: { parents: { scout: "default" } },
  });
  assert.deepEqual(calls, [
    { method: "agents.organization.set", params: { organization: { parents: { scout: "default" } } } },
  ]);
  assert.deepEqual(events, [
    { channel: "pi-desktop/agent/event/changed", payload: { kind: "organization" } },
  ]);
});


test("reveal reads the definition and shows its host-reported source file", async () => {
  const { handlers, calls, revealed } = setup({
    hostResult: {
      agent: definition("scout", { source: { scope: "global", path: "/home/u/.agents/agents/scout.md" } }),
      body: "secret prompt",
    },
  });
  const result = await handlers.get("pi-desktop/agent/reveal")({ id: "scout", scope: "global", projectPath: null });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(revealed, ["/home/u/.agents/agents/scout.md"]);
  assert.deepEqual(calls, [{ method: "agents.read", params: { id: "scout" } }]);
});

test("reveal refuses a definition with no source file (builtin)", async () => {
  const { handlers, revealed } = setup({
    hostResult: { agent: definition("default", { scope: "builtin" }), body: null },
  });
  await assert.rejects(
    () => handlers.get("pi-desktop/agent/reveal")({ id: "default" }),
    /agent not found/,
  );
  assert.deepEqual(revealed, []);
});

test("reveal requires an id and never forwards a renderer path", async () => {
  const { handlers, calls, revealed } = setup();
  await assert.rejects(
    () => handlers.get("pi-desktop/agent/reveal")({ path: "/etc/passwd" }),
    /id required/,
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(revealed, []);
});

const silentLogger = { unavailable: () => {}, missing: () => {} };

test("root launch resolves a shadowing user definition from the catalog", async () => {
  const shadow = definition("default", { prompt: "House style.", scope: "project" });
  const catalog = { agents: [shadow], organization: { parents: {} }, diagnostics: [] };
  const resolved = await resolveSessionAgentLaunch({
    agentId: "default",
    projectPath: "/work/project",
    loadCatalog: async () => catalog,
    logger: silentLogger,
  });
  assert.equal(resolved.agentId, "default");
  assert.equal(resolved.agentDefinition.prompt, "House style.");
  assert.equal("primaryAgentPrompt" in resolved, false);
  assert.equal(resolved.agentCatalog, catalog);
});

test("root launch falls back to the builtin row for a disabled definition", async () => {
  const catalog = {
    agents: [definition("default", { prompt: "Builtin persona." }), definition("scout", { enabled: false })],
    organization: { parents: {} },
    diagnostics: [],
  };
  const resolved = await resolveSessionAgentLaunch({
    agentId: "scout",
    loadCatalog: async () => catalog,
    logger: silentLogger,
  });
  assert.equal(resolved.agentId, "default");
  assert.equal(resolved.agentDefinition.prompt, "Builtin persona.");
});

test("root launch with no catalog uses the shared degraded catalog (empty organization)", async () => {
  const resolved = await resolveSessionAgentLaunch({
    agentId: "scout",
    loadCatalog: async () => undefined,
    logger: silentLogger,
  });
  assert.equal(resolved.agentId, "default");
  assert.deepEqual(
    resolved.agentCatalog.agents.map((row) => row.id),
    ["default", "general"],
  );
  assert.deepEqual(resolved.agentCatalog.organization, { parents: {} });
  assert.equal(resolved.agentDefinition.prompt.length > 0, true);
});

test("root launch with a failing catalog load degrades identically", async () => {
  const resolved = await resolveSessionAgentLaunch({
    agentId: "scout",
    loadCatalog: async () => {
      throw new Error("host down");
    },
    logger: silentLogger,
  });
  assert.equal(resolved.agentId, "default");
  assert.deepEqual(
    resolved.agentCatalog.agents.map((row) => row.id),
    ["default", "general"],
  );
  assert.deepEqual(resolved.agentCatalog.organization, { parents: {} });
});
