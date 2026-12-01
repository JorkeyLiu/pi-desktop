/**
 * Primary-agent IPC behavior, executed against the real channel handlers.
 *
 * Two behaviors matter to the user and are pinned here:
 *
 * 1. `projectPath: null` is an explicit global catalog request. The settings
 *    default row asks for it while a project is open; if the channel fell back
 *    to the active workspace root, the "default agent" list would offer
 *    project-only definitions that do not apply to new sessions elsewhere.
 * 2. A write carries the record's own scope and project path verbatim, and the
 *    catalog event it emits is the primary-Agent event — not the broad
 *    `pluginChanged` event, which made unrelated capability pages refetch.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";
import { IPC, IPC_WHITELIST } from "../../../packages/shared/src/protocol.ts";

function load(relative, imports, globals = {}) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", ...Object.keys(globals), outputText)((id) => {
    assert.ok(Object.hasOwn(imports, id), `unexpected IPC dependency: ${id}`);
    return imports[id];
  }, module.exports, module, ...Object.values(globals));
  return module.exports;
}

const shared = { IPC, IPC_WHITELIST };
const { registerPrimaryAgentIpc } = load("../electron/main/ipc/primary-agent-ipc.ts", {
  electron: { shell: { showItemInFolder: () => undefined } },
  "node:fs": fs,
  "node:path": path,
  "@pi-desktop/shared": shared,
});

/**
 * Registry stub with the host's answer shapes: catalog echoes the project it
 * resolved, create/update answer the definition they wrote, remove answers
 * `{ok}`, read answers a definition with its file path.
 */
function harness({ root = "/active/project", removeOk = true } = {}) {
  const handlers = new Map();
  const calls = [];
  const events = [];
  registerPrimaryAgentIpc({
    registrar: {
      handle(channel, fn) {
        handlers.set(channel, fn);
      },
    },
    getHost: () => ({
      call: async (method, input) => {
        calls.push({ method, input });
        if (method === "primaryAgents.catalog") {
          return {
            agents: [
              {
                id: "default",
                name: "Default",
                description: "Builtin",
                prompt: "builtin prompt",
                scope: "builtin",
              },
              {
                id: "reviewer",
                name: "Reviewer",
                description: "Global",
                prompt: "global prompt",
                scope: "global",
              },
            ],
            diagnostics: [],
          };
        }
        if (method === "primaryAgents.create" || method === "primaryAgents.update") {
          return { agent: input.agent ?? null };
        }
        if (method === "primaryAgents.remove") return { ok: removeOk };
        if (method === "primaryAgents.read") {
          return {
            agent: {
              id: input.id,
              name: "Reviewer",
              description: "",
              prompt: "read",
              scope: "global",
              source: { scope: "global", path: "/agents/reviewer.md" },
            },
          };
        }
        return { agent: null };
      },
    }),
    optionalWorkspaceRoot: async () => root,
    stripWinLongPrefix: (value) => value,
    sendToRenderer: (channel, payload) => events.push({ channel, payload }),
    logger: { app: () => undefined },
  });
  const invoke = (channel, payload) => handlers.get(channel)(payload);
  return { calls, events, invoke, handlers };
}

test("the primary-agent catalog event is a distinct channel in the IPC whitelist", () => {
  assert.equal(IPC.event.primaryAgentChanged, "pi-desktop/primaryAgent/event/changed");
  assert.ok(IPC_WHITELIST.has(IPC.event.primaryAgentChanged));
  assert.notEqual(IPC.event.primaryAgentChanged, IPC.event.pluginChanged);
});

test("projectPath: null asks for the global catalog and never the active project", async () => {
  const { calls, invoke } = harness({ root: "/active/project" });
  const catalog = await invoke(IPC.invoke.primaryAgentCatalog, { projectPath: null });
  const call = calls.find((entry) => entry.method === "primaryAgents.catalog");
  assert.deepEqual(call.input, {}, "explicit global must not forward a project path");
  assert.equal(catalog.projectPath, null);
});

test("an omitted projectPath keeps resolving against the active workspace root", async () => {
  const { calls, invoke } = harness({ root: "/active/project" });
  const catalog = await invoke(IPC.invoke.primaryAgentCatalog, {});
  const call = calls.find((entry) => entry.method === "primaryAgents.catalog");
  assert.deepEqual(call.input, { projectPath: "/active/project" });
  assert.equal(catalog.projectPath, "/active/project");
});

test("a selected project is forwarded verbatim", async () => {
  const { calls, invoke } = harness({ root: "/active/project" });
  await invoke(IPC.invoke.primaryAgentCatalog, { projectPath: " /picked " });
  const call = calls.find((entry) => entry.method === "primaryAgents.catalog");
  assert.deepEqual(call.input, { projectPath: "/picked" });
});

test("create forwards the chosen scope and captured project, then emits the agent event", async () => {
  const { calls, events, invoke } = harness();
  const result = await invoke(IPC.invoke.primaryAgentCreate, {
    name: "Reviewer",
    description: "Reviews",
    prompt: "You review.",
    scope: "project",
    projectPath: "/picked/project",
  });
  assert.equal(result.agent.scope, "project");
  const call = calls.find((entry) => entry.method === "primaryAgents.create");
  assert.equal(call.input.agent.name, "Reviewer");
  assert.equal(call.input.agent.scope, "project");
  assert.equal(call.input.agent.projectPath, "/picked/project");
  assert.deepEqual(events, [
    { channel: IPC.event.primaryAgentChanged, payload: { reason: "primaryAgent" } },
  ]);
});

test("update forwards the stored scope and project path unchanged", async () => {
  const { calls, events, invoke } = harness();
  await invoke(IPC.invoke.primaryAgentUpdate, {
    targetId: "reviewer",
    id: "reviewer",
    name: "Reviewer",
    description: "Reviews",
    prompt: "edited",
    scope: "project",
    projectPath: "/picked/project",
  });
  const call = calls.find((entry) => entry.method === "primaryAgents.update");
  assert.deepEqual(call.input, {
    targetId: "reviewer",
    agent: {
      id: "reviewer",
      name: "Reviewer",
      description: "Reviews",
      prompt: "edited",
      scope: "project",
      projectPath: "/picked/project",
    },
  });
  assert.deepEqual(events.map((entry) => entry.channel), [IPC.event.primaryAgentChanged]);
});

test("a global update states global explicitly instead of inheriting the open project", async () => {
  const { calls, invoke } = harness({ root: "/active/project" });
  await invoke(IPC.invoke.primaryAgentUpdate, {
    targetId: "reviewer",
    id: "reviewer",
    name: "Reviewer",
    prompt: "edited",
    scope: "global",
    projectPath: null,
  });
  const call = calls.find((entry) => entry.method === "primaryAgents.update");
  assert.deepEqual(call.input.agent, {
    id: "reviewer",
    name: "Reviewer",
    prompt: "edited",
    scope: "global",
    projectPath: null,
  });
});

test("a global read and remove target the global registry, not the open project", async () => {
  const { calls, invoke } = harness({ root: "/active/project" });
  await invoke(IPC.invoke.primaryAgentRead, { id: "reviewer", projectPath: null });
  await invoke(IPC.invoke.primaryAgentRemove, {
    id: "reviewer",
    scope: "global",
    projectPath: null,
  });
  const read = calls.find((entry) => entry.method === "primaryAgents.read");
  const remove = calls.find((entry) => entry.method === "primaryAgents.remove");
  assert.deepEqual(read.input, { id: "reviewer" });
  assert.deepEqual(remove.input, { id: "reviewer", scope: "global" });
});

test("remove reports the host failure through ok and still announces the catalog", async () => {
  const { events, invoke } = harness({ removeOk: false });
  const result = await invoke(IPC.invoke.primaryAgentRemove, {
    id: "reviewer",
    scope: "global",
    projectPath: null,
  });
  assert.equal(result.ok, false, "a file the host could not delete is not a success");
  assert.deepEqual(events.map((entry) => entry.channel), [IPC.event.primaryAgentChanged]);
});

test("primary-agent mutations never emit the broad pluginChanged event", async () => {
  const { events, invoke } = harness();
  await invoke(IPC.invoke.primaryAgentCreate, { id: "a", name: "A", prompt: "p", scope: "global" });
  await invoke(IPC.invoke.primaryAgentUpdate, {
    targetId: "a",
    id: "a",
    prompt: "p2",
    scope: "global",
  });
  await invoke(IPC.invoke.primaryAgentRemove, {
    id: "a",
    scope: "global",
    projectPath: null,
  });
  assert.equal(events.length, 3);
  assert.ok(
    events.every((entry) => entry.channel === IPC.event.primaryAgentChanged),
    `unexpected catalog event: ${events.map((entry) => entry.channel).join(", ")}`,
  );
});
