import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");

const [protocol, ipc, register, api, preload] = await Promise.all([
  read("../../../packages/shared/src/protocol.ts"),
  read("../electron/main/ipc/primary-agent-ipc.ts"),
  read("../electron/main/ipc/register.ts"),
  read("../src/lib/api.ts"),
  read("../electron/preload/index.ts"),
]);

const channels = {
  primaryAgentList: "pi-desktop/primaryAgent/list",
  primaryAgentCatalog: "pi-desktop/primaryAgent/catalog",
  primaryAgentCreate: "pi-desktop/primaryAgent/create",
  primaryAgentUpdate: "pi-desktop/primaryAgent/update",
  primaryAgentRead: "pi-desktop/primaryAgent/read",
  primaryAgentRemove: "pi-desktop/primaryAgent/remove",
  primaryAgentReveal: "pi-desktop/primaryAgent/reveal",
};

test("primary Agent channels exist in the protocol and ride the preload whitelist", () => {
  for (const [key, channel] of Object.entries(channels)) {
    assert.ok(
      protocol.includes(`${key}: "${channel}"`),
      `${key} should map to ${channel}`,
    );
  }
  // The preload asserts every invoke against one shared whitelist, so new
  // invoke channels are exposed without per-channel preload edits.
  assert.match(protocol, /\.\.\.Object\.values\(IPC\.invoke\)/);
  assert.match(preload, /IPC_WHITELIST\.has\(channel\)/);
});

test("main registers every primary Agent channel and forwards to the host registry", () => {
  assert.match(register, /registerPrimaryAgentIpc\(\{/);
  for (const key of Object.keys(channels)) {
    assert.match(ipc, new RegExp(`handle\\(\\s*IPC\\.invoke\\.${key}`), `${key} should be handled`);
  }
  assert.match(ipc, /host\.call\("primaryAgents\.list"/);
  assert.match(ipc, /host\.call[\s\S]{0,160}?\("primaryAgents\.catalog"/);
  assert.match(ipc, /host\.call\("primaryAgents\.create"/);
  assert.match(ipc, /host\.call\("primaryAgents\.update"/);
  assert.match(ipc, /host\.call[\s\S]{0,160}?\("primaryAgents\.read"/);
  assert.match(ipc, /host\.call\("primaryAgents\.remove"/);
});

test("renderer api wrappers call the matching channels", () => {
  assert.match(api, /listPrimaryAgents:[\s\S]*?IPC\.invoke\.primaryAgentList/);
  assert.match(api, /primaryAgentCatalog:[\s\S]*?IPC\.invoke\.primaryAgentCatalog/);
  assert.match(api, /createPrimaryAgent:[\s\S]*?IPC\.invoke\.primaryAgentCreate/);
  assert.match(api, /updatePrimaryAgent:[\s\S]*?IPC\.invoke\.primaryAgentUpdate/);
  assert.match(api, /readPrimaryAgent:[\s\S]*?IPC\.invoke\.primaryAgentRead/);
  assert.match(api, /removePrimaryAgent:[\s\S]*?IPC\.invoke\.primaryAgentRemove/);
  assert.match(api, /revealPrimaryAgent:[\s\S]*?IPC\.invoke\.primaryAgentReveal/);
});

test("id-bearing channels reject an empty id before touching the host", () => {
  const guards = ipc.match(/primary agent id required/g) ?? [];
  // update, read, remove, reveal.
  assert.equal(guards.length, 4);
});

test("reveal never hands a renderer-supplied path to the shell", () => {
  // The path always comes back from the host registry's read.
  assert.match(ipc, /const path = res\.agent\?\.path/);
  assert.match(ipc, /shell\.showItemInFolder\(stripWinLongPrefix\(path\)\)/);
  assert.doesNotMatch(ipc, /showItemInFolder\((payload|query|input|args)/);
});
