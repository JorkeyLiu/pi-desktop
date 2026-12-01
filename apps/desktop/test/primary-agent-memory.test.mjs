import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  composerPrimaryAgentId,
  preferredPrimaryAgentId,
} = await import("../src/lib/primary-agent-preferences.ts");
const { primaryAgentDisplayName } = await import("../src/lib/primary-agent-display.ts");
const { createSessionSlice } = await import("../src/stores/slices/session-slice.ts");
const { loadSidebarPreferences } = await import("../src/lib/sidebar-preferences.ts");

function harness(t) {
  const values = new Map();
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  t.after(() => {
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else delete globalThis.localStorage;
  });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  } });
  let state = {
    settings: { defaultAgentId: "default" },
    lastPrimaryAgentId: undefined,
    projectMeta: {}, sessionMeta: {}, projectSort: "recent",
    sessionView: { sort: "created", archived: false }, openProjectPaths: [],
  };
  const slice = createSessionSlice({
    get: () => state,
    set: (update) => { state = { ...state, ...(typeof update === "function" ? update(state) : update) }; },
  });
  return {
    slice,
    get state() { return state; },
    update(next) { state = { ...state, ...next }; },
  };
}

const nexus = { id: "nexus", name: "Nexus", scope: "global" };
const local = { id: "review", name: "Review", scope: "project" };

test("selected global Agent survives draft reset and preference reload", (t) => {
  const h = harness(t);
  h.slice.rememberPrimaryAgent(nexus, "/work/one");
  assert.equal(preferredPrimaryAgentId(h.state, "/work/one/"), "nexus");
  assert.equal(preferredPrimaryAgentId(h.state, "/work/two"), "nexus");
  const restored = { ...h.state, ...loadSidebarPreferences() };
  assert.equal(preferredPrimaryAgentId(restored, "/work/one"), "nexus");
  assert.equal(preferredPrimaryAgentId(restored, null), "nexus");
});

test("project Agent is remembered only in its own workspace", (t) => {
  const h = harness(t);
  h.slice.rememberPrimaryAgent(nexus);
  h.slice.rememberPrimaryAgent(local, "/work/one/");
  const restored = { ...h.state, ...loadSidebarPreferences() };
  assert.equal(preferredPrimaryAgentId(restored, "/work/one"), "review");
  assert.equal(preferredPrimaryAgentId(restored, "/work/two"), "nexus");
  assert.equal(preferredPrimaryAgentId(restored, null), "nexus");
  h.slice.rememberPrimaryAgent({ ...nexus, id: "default", scope: "builtin" }, "/work/one");
  assert.equal(preferredPrimaryAgentId(h.state, "/work/one"), "default");
});

test("missing preferences preserve the configured default and invalid storage is ignored", (t) => {
  const h = harness(t);
  assert.equal(preferredPrimaryAgentId(h.state, null), "default");
  assert.equal(preferredPrimaryAgentId({ ...h.state, settings: { defaultAgentId: "configured" } }, null), "configured");
  globalThis.localStorage.setItem("pi.desktop.sidebarPreferences", JSON.stringify({
    lastPrimaryAgentId: 42, projectMeta: { "/work/one": { primaryAgentId: {} } },
  }));
  const restored = { ...h.state, ...loadSidebarPreferences() };
  assert.equal(preferredPrimaryAgentId(restored, "/work/one"), "default");
});

test("builtin labels are localized without renaming user definitions", () => {
  for (const label of ["Default", "默认"]) {
    const t = (key) => { assert.equal(key, "primaryAgent.builtinName"); return label; };
    assert.equal(primaryAgentDisplayName({ id: "default", name: "Default", scope: "builtin" }, t), label);
    assert.equal(primaryAgentDisplayName({ id: "nexus", name: "Nexus", scope: "global" }, t), "Nexus");
    assert.equal(primaryAgentDisplayName({ id: "custom", name: "", scope: "project" }, t), "custom");
  }
});

test("a later explicit global choice in the same project wins over its old project choice", (t) => {
  const h = harness(t);
  h.slice.rememberPrimaryAgent(local, "/work/one");
  h.slice.rememberPrimaryAgent(nexus, "/work/one");
  assert.equal(preferredPrimaryAgentId(h.state, "/work/one"), "nexus");
  assert.equal(h.state.projectMeta["/work/one"]?.primaryAgentId, undefined);
  const restored = { ...h.state, ...loadSidebarPreferences() };
  assert.equal(preferredPrimaryAgentId(restored, "/work/one"), "nexus");
});

test("explicit default change clears remembered global and project choices", (t) => {
  const h = harness(t);
  h.slice.rememberPrimaryAgent(local, "/work/one");
  h.slice.rememberPrimaryAgent(nexus, null);
  h.update({
    settings: { defaultAgentId: "configured" },
    projectMeta: { ...h.state.projectMeta, "/work/two": { name: "Two", pinned: true } },
  });
  h.slice.resetPrimaryAgentDefaults();
  assert.equal(preferredPrimaryAgentId(h.state, "/work/one"), "configured");
  assert.equal(preferredPrimaryAgentId(h.state, "/work/two"), "configured");
  assert.equal(preferredPrimaryAgentId(h.state, null), "configured");
  assert.deepEqual(h.state.projectMeta["/work/two"], { name: "Two", pinned: true });
  assert.deepEqual(h.state.projectMeta["/work/one"], undefined);
});

test("a saved id that the catalog no longer offers is not overwritten by resolution", (t) => {
  const h = harness(t);
  h.slice.rememberPrimaryAgent({ ...local, id: "deleted-agent" }, "/work/one");
  assert.equal(preferredPrimaryAgentId(h.state, "/work/one"), "deleted-agent");
  const restored = { ...h.state, ...loadSidebarPreferences() };
  assert.equal(preferredPrimaryAgentId(restored, "/work/one"), "deleted-agent");
});

test("old saved sidebar preferences without agent memory still load", (t) => {
  const h = harness(t);
  globalThis.localStorage.setItem("pi.desktop.sidebarPreferences", JSON.stringify({
    sessionMeta: { s1: { pinned: true } },
    projectMeta: { "/work/one": { name: "One", pinned: true } },
    projectSort: "name",
    openProjectPaths: ["/work/one"],
  }));
  const restored = loadSidebarPreferences();
  assert.equal(restored.lastPrimaryAgentId, undefined);
  assert.deepEqual(restored.projectMeta["/work/one"], { name: "One", pinned: true });
  assert.equal(preferredPrimaryAgentId({ ...h.state, ...restored }, "/work/one"), "default");
});

test("an existing session keeps its Agent over draft and remembered picks", (t) => {
  const h = harness(t);
  h.slice.rememberPrimaryAgent(nexus, "/work/one");
  assert.equal(
    composerPrimaryAgentId("review", "default", h.state, "/work/one"),
    "review",
  );
  assert.equal(composerPrimaryAgentId(undefined, "default", h.state, "/work/one"), "default");
  assert.equal(
    composerPrimaryAgentId(undefined, undefined, h.state, "/work/one"),
    "nexus",
  );
});

test("a builtin choice clears the project pick but keeps other project metadata", (t) => {
  const h = harness(t);
  h.slice.rememberPrimaryAgent(local, "/work/one");
  h.update({ projectMeta: { ...h.state.projectMeta, "/work/one": { name: "One", pinned: true, primaryAgentId: "review" } } });
  h.slice.rememberPrimaryAgent({ id: "default", scope: "builtin" }, "/work/one");
  assert.equal(preferredPrimaryAgentId(h.state, "/work/one"), "default");
  assert.deepEqual(h.state.projectMeta["/work/one"], { name: "One", pinned: true });
  const restored = { ...h.state, ...loadSidebarPreferences() };
  assert.equal(preferredPrimaryAgentId(restored, "/work/one"), "default");
  assert.deepEqual(restored.projectMeta["/work/one"], { name: "One", pinned: true });
});

test("the explicit default reset is persisted without dropping project metadata", (t) => {
  const h = harness(t);
  h.slice.rememberPrimaryAgent(local, "/work/one");
  h.slice.rememberPrimaryAgent(nexus, null);
  h.update({ projectMeta: { ...h.state.projectMeta, "/work/two": { name: "Two", pinned: true } } });
  h.slice.resetPrimaryAgentDefaults();
  const stored = loadSidebarPreferences();
  assert.equal(stored.lastPrimaryAgentId, undefined);
  assert.deepEqual(stored.projectMeta, { "/work/two": { name: "Two", pinned: true } });
});
