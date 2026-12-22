/**
 * Remembered-agent preference (renderer only).
 *
 * Persisted field names stay the stored-history compatibility seam
 * (`lastPrimaryAgentId`, per-project `primaryAgentId`): an older saved
 * choice keeps resolving after the unified rename, and resolution never
 * overwrites a stored id the catalog no longer offers.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  composerAgentId,
  preferredAgentId,
} = await import("../src/lib/agent-preferences.ts");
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

test("selected global agent survives draft reset and preference reload", (t) => {
  const h = harness(t);
  h.slice.rememberAgent(nexus, "/work/one");
  assert.equal(preferredAgentId(h.state, "/work/one/"), "nexus");
  assert.equal(preferredAgentId(h.state, "/work/two"), "nexus");
  const restored = { ...h.state, ...loadSidebarPreferences() };
  assert.equal(preferredAgentId(restored, "/work/one"), "nexus");
  assert.equal(preferredAgentId(restored, null), "nexus");
});

test("project agent is remembered only in its own workspace", (t) => {
  const h = harness(t);
  h.slice.rememberAgent(nexus);
  h.slice.rememberAgent(local, "/work/one/");
  const restored = { ...h.state, ...loadSidebarPreferences() };
  assert.equal(preferredAgentId(restored, "/work/one"), "review");
  assert.equal(preferredAgentId(restored, "/work/two"), "nexus");
  assert.equal(preferredAgentId(restored, null), "nexus");
  h.slice.rememberAgent({ ...nexus, id: "default", scope: "builtin" }, "/work/one");
  assert.equal(preferredAgentId(h.state, "/work/one"), "default");
});

test("missing preferences preserve the configured default and invalid storage is ignored", (t) => {
  const h = harness(t);
  assert.equal(preferredAgentId(h.state, null), "default");
  assert.equal(preferredAgentId({ ...h.state, settings: { defaultAgentId: "configured" } }, null), "configured");
  globalThis.localStorage.setItem("pi.desktop.sidebarPreferences", JSON.stringify({
    lastPrimaryAgentId: 42, projectMeta: { "/work/one": { primaryAgentId: {} } },
  }));
  const restored = { ...h.state, ...loadSidebarPreferences() };
  assert.equal(preferredAgentId(restored, "/work/one"), "default");
});

test("a later explicit global choice in the same project wins over its old project choice", (t) => {
  const h = harness(t);
  h.slice.rememberAgent(local, "/work/one");
  h.slice.rememberAgent(nexus, "/work/one");
  assert.equal(preferredAgentId(h.state, "/work/one"), "nexus");
  assert.equal(h.state.projectMeta["/work/one"]?.primaryAgentId, undefined);
  const restored = { ...h.state, ...loadSidebarPreferences() };
  assert.equal(preferredAgentId(restored, "/work/one"), "nexus");
});

test("explicit default change clears remembered global and project choices", (t) => {
  const h = harness(t);
  h.slice.rememberAgent(local, "/work/one");
  h.slice.rememberAgent(nexus, null);
  h.update({
    settings: { defaultAgentId: "configured" },
    projectMeta: { ...h.state.projectMeta, "/work/two": { name: "Two", pinned: true } },
  });
  h.slice.resetAgentDefaults();
  assert.equal(preferredAgentId(h.state, "/work/one"), "configured");
  assert.equal(preferredAgentId(h.state, "/work/two"), "configured");
  assert.equal(preferredAgentId(h.state, null), "configured");
  assert.deepEqual(h.state.projectMeta["/work/two"], { name: "Two", pinned: true });
  assert.deepEqual(h.state.projectMeta["/work/one"], undefined);
});

test("a saved id that the catalog no longer offers is not overwritten by resolution", (t) => {
  const h = harness(t);
  h.slice.rememberAgent({ ...local, id: "deleted-agent" }, "/work/one");
  assert.equal(preferredAgentId(h.state, "/work/one"), "deleted-agent");
  const restored = { ...h.state, ...loadSidebarPreferences() };
  assert.equal(preferredAgentId(restored, "/work/one"), "deleted-agent");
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
  assert.equal(preferredAgentId({ ...h.state, ...restored }, "/work/one"), "default");
});

test("an existing session keeps its agent over draft and remembered picks", (t) => {
  const h = harness(t);
  h.slice.rememberAgent(nexus, "/work/one");
  assert.equal(composerAgentId("review", "default", h.state, "/work/one"), "review");
  assert.equal(composerAgentId(undefined, "default", h.state, "/work/one"), "default");
  assert.equal(composerAgentId(undefined, undefined, h.state, "/work/one"), "nexus");
});

test("a builtin choice clears the project pick but keeps other project metadata", (t) => {
  const h = harness(t);
  h.slice.rememberAgent(local, "/work/one");
  h.update({ projectMeta: { ...h.state.projectMeta, "/work/one": { name: "One", pinned: true, primaryAgentId: "review" } } });
  h.slice.rememberAgent({ id: "default", scope: "builtin" }, "/work/one");
  assert.equal(preferredAgentId(h.state, "/work/one"), "default");
  assert.deepEqual(h.state.projectMeta["/work/one"], { name: "One", pinned: true });
});
