/**
 * Renderer working-set diagnostics: content-free scalars over the real
 * app store, read through the same lazy capture surface the product
 * harness polls (`window.__PI_DESKTOP__.getRendererWorkingSet`).
 *
 * The store is seeded synthetically through its public `setState`; the
 * only fake is the `window` global the gate itself reads.
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { register } from "node:module";
import test from "node:test";
import { createServer } from "vite";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const read = (path) => readFile(new URL(path, import.meta.url), "utf8");
const vite = await createServer({
  root: new URL("..", import.meta.url).pathname,
  configFile: false,
  logLevel: "silent",
  server: { middlewareMode: true, hmr: false, ws: false },
  esbuild: { jsx: "automatic" },
  appType: "custom",
  optimizeDeps: { noDiscovery: true, include: [] },
});
test.after(async () => {
  await vite.close();
});

globalThis.window = {};
test.after(() => {
  delete globalThis.window;
});

const { useAppStore, sessionTranscriptCacheScalars } = await vite.ssrLoadModule(
  "/src/stores/app-store.ts",
);
const { installRendererApi } = await vite.ssrLoadModule("/src/capture/renderer-api.ts");
const { readRendererWorkingSet } = await vite.ssrLoadModule("/src/capture/working-set.ts");
const { getTranscriptProjection, peekTranscriptProjection } = await vite.ssrLoadModule(
  "/src/lib/transcript-projection.ts",
);
const { api } = await vite.ssrLoadModule("/src/lib/api.ts");

const SECRET = "working-set-secret-body-that-must-not-leak";
const AT = "2026-10-13T00:00:00.000Z";
const msg = (id, content = "x") => ({
  id,
  role: "assistant",
  content,
  createdAt: AT,
  status: "complete",
});
const entry = (sessionId, tabKey, { messages = 0, context = 0, touched = 0 } = {}) => ({
  sessionId,
  tabKey,
  canonicalId: tabKey,
  aliases: [tabKey],
  status: "ready",
  messages: Array.from({ length: messages }, (_, i) => msg(`${tabKey}-m${i}`)),
  context: Array.from({ length: context }, (_, i) => msg(`${tabKey}-c${i}`)),
  runs: [],
  messageStart: 0,
  pages: [],
  hasMoreBefore: false,
  hasMoreAfter: false,
  livePending: [],
  finalized: true,
  refreshing: false,
  focus: null,
  scoped: true,
  touched,
});

function seed() {
  const active = [msg("a1", SECRET), msg("a2", "two"), msg("a3", "three")];
  useAppStore.setState({
    activeSessionId: "s-active",
    selectingSessionId: undefined,
    messages: active,
    retainedSessionIds: ["s-active", "s-other"],
    retainedTranscripts: {
      "s-active": active,
      "s-other": [msg("o1"), msg("o2")],
    },
    sessionHistory: {
      "s-active": { messageStart: 120, hasMoreBefore: true, contentLimited: true },
    },
    sessionCompactions: {},
    subagentHistory: {
      "s-active": {
        t1: entry("s-active", "t1", { messages: 5, context: 1, touched: 30 }),
        t2: entry("s-active", "t2", { messages: 2, context: 2, touched: 10 }),
      },
      "s-other": {
        t3: entry("s-other", "t3", { messages: 7, context: 0, touched: 20 }),
      },
    },
  });
  return active;
}

test("gate is closed by default and opens only for the harness flag", async () => {
  seed();
  const dispose = installRendererApi();
  try {
    const api = window.__PI_DESKTOP__;
    assert.equal(await api.getRendererWorkingSet(), undefined, "no flag: stub refuses");
    window.__PI_WORKING_SET__ = 1;
    const viaWorkingSet = await api.getRendererWorkingSet("s-active");
    assert.equal(viaWorkingSet.schema, "renderer-working-set/v1");
    assert.equal(viaWorkingSet.activeSessionMatches, true);
    // The expected-session probe doubles as cache-membership proof for
    // that one candidate: the seeded active session is a cache entry,
    // an unknown candidate is not, and no probe reports null.
    assert.equal(viaWorkingSet.sessionTranscriptCache.requestedSessionIncludes, true);
    assert.equal(
      typeof viaWorkingSet.sessionTranscriptCache.requestedSessionEstimatedBytes,
      "number",
    );
    const absent = await api.getRendererWorkingSet("s-absent-candidate");
    assert.equal(absent.sessionTranscriptCache.requestedSessionIncludes, false);
    assert.equal(absent.sessionTranscriptCache.requestedSessionEstimatedBytes, null);
    const unprobed = await api.getRendererWorkingSet();
    assert.equal(unprobed.sessionTranscriptCache.requestedSessionIncludes, null);
    assert.equal(unprobed.sessionTranscriptCache.requestedSessionEstimatedBytes, null);
    delete window.__PI_WORKING_SET__;
    window.__PI_CAPTURE__ = 1;
    assert.equal((await api.getRendererWorkingSet("s-active")).activeSessionMatches, true);
    delete window.__PI_CAPTURE__;
    assert.equal(
      await api.getRendererWorkingSet("s-active"),
      null,
      "loaded rig method still refuses without a gate flag",
    );
  } finally {
    dispose();
    delete window.__PI_WORKING_SET__;
    delete window.__PI_CAPTURE__;
  }
  assert.equal(window.__PI_DESKTOP__, undefined, "dispose removes the surface");
});

test("scalars report the seeded store without leaking content or ids", async () => {
  seed();
  window.__PI_WORKING_SET__ = 1;
  const dispose = installRendererApi();
  try {
    const api = window.__PI_DESKTOP__;
    const got = await api.getRendererWorkingSet("s-active");
    assert.equal(got.activeMessages, 3);
    assert.deepEqual(got.activeHistoryWindow, {
      messageStart: 120,
      hasMoreBefore: true,
      contentLimited: true,
      childPayloadProjected: false,
    });
    assert.equal(got.retainedPanes, 2);
    assert.equal(got.retainedTranscriptRows, 5);
    assert.equal(got.retainedTranscriptRowsExcludingActive, 2);
    assert.equal(got.subagentHistory.entries, 3);
    assert.equal(got.subagentHistory.messageRows, 14);
    assert.equal(got.subagentHistory.contextRows, 3);
    assert.equal(got.subagentHistory.limit, 12);
    assert.equal(got.subagentHistory.activeSessionEntries, 2);
    assert.deepEqual(got.subagentHistory.activeSessionEntryRows, [
      { messages: 5, context: 1 },
      { messages: 2, context: 2 },
    ]);
    assert.equal(got.bytes.status, "not-measured");
    assert.equal(got.bytes.sampledActiveContentRows, 3);
    assert.equal(
      got.bytes.sampledActiveContentUtf16CodeUnits,
      SECRET.length + "two".length + "three".length,
    );
    const wrong = await api.getRendererWorkingSet("s-other");
    assert.equal(wrong.activeSessionMatches, false);
    const serialized = JSON.stringify(got);
    for (const forbidden of [SECRET, "s-active", "s-other", "a1", "t1", "getState"]) {
      assert.ok(!serialized.includes(forbidden), `output must not contain ${forbidden}`);
    }
  } finally {
    dispose();
    delete window.__PI_WORKING_SET__;
  }
});

test("snapshots follow mutations and eviction; nothing is retained", async () => {
  const active = seed();
  const before = readRendererWorkingSet(useAppStore.getState());
  assert.equal(before.activeMessages, 3);
  // Store publication registered a session snapshot (index counts exist),
  // but no render built a transcript projection yet (zeroed, not forced).
  assert.equal(before.activeProjection.entries, 0);
  assert.ok(before.activeProjection.snapshotBlocks >= 1);

  // Mutate through the store: append a row, then drop the other pane.
  useAppStore.setState({ messages: [...active, msg("a4", "four")] });
  const afterAppend = readRendererWorkingSet(useAppStore.getState());
  assert.equal(afterAppend.activeMessages, 4);
  assert.equal(afterAppend.bytes.sampledActiveContentRows, 4);

  useAppStore.setState({
    retainedSessionIds: ["s-active"],
    retainedTranscripts: { "s-active": useAppStore.getState().messages },
    subagentHistory: {},
  });
  const afterEvict = readRendererWorkingSet(useAppStore.getState());
  assert.equal(afterEvict.retainedPanes, 1);
  assert.equal(afterEvict.retainedTranscriptRowsExcludingActive, 0);
  assert.equal(afterEvict.subagentHistory.entries, 0);
  assert.equal(afterEvict.subagentHistory.activeSessionEntries, 0);
  // Earlier snapshot is an immutable value, not a live view.
  assert.equal(before.activeMessages, 3);
  assert.equal(before.subagentHistory.entries, 3);
});

test("projection counts peek the built projection and never force one", () => {
  const active = seed();
  assert.equal(peekTranscriptProjection(active), undefined);
  const built = getTranscriptProjection(active);
  const got = readRendererWorkingSet(useAppStore.getState());
  assert.notEqual(got.activeProjection, null);
  assert.equal(got.activeProjection.entries, built.entries.length);
  assert.equal(got.activeProjection.visible, built.visible.length);
  assert.equal(got.activeProjection.history, built.history.length);
  assert.ok(got.activeProjection.snapshotBlocks >= 1);
  assert.equal(got.activeProjection.snapshotPositions, active.length);
  assert.equal(got.activeProjection.snapshotUnique, true);

  // A fresh array with no built projection stays unbuilt after a read.
  const fresh = [msg("f1"), msg("f2")];
  useAppStore.setState({ messages: fresh });
  const unfresh = readRendererWorkingSet(useAppStore.getState());
  assert.equal(unfresh.activeProjection.entries, 0, "projection still unbuilt");
  assert.equal(unfresh.activeProjection.snapshotPositions, 2);
  assert.equal(peekTranscriptProjection(fresh), undefined, "read did not build");
});

test("session transcript cache scalars come from the runtime seam", () => {
  seed();
  const scalars = sessionTranscriptCacheScalars("s-active");
  assert.equal(typeof scalars.entries, "number");
  assert.equal(scalars.includesSession, scalars.entries > 0);
  const got = readRendererWorkingSet(useAppStore.getState(), {
    cacheCounts: {
      entries: scalars.entries,
      rows: scalars.rows,
      includesActiveSession: scalars.includesSession,
      estimatedBytes: scalars.estimatedBytes,
      byteBudget: scalars.byteBudget,
      sessionEstimatedBytes: scalars.sessionEstimatedBytes,
      protectedEstimatedBytes: scalars.protectedEstimatedBytes,
      entryEstimatedBytesDesc: scalars.entryEstimatedBytesDesc,
      requestedSessionIncludes: scalars.includesSession,
      requestedSessionEstimatedBytes: scalars.sessionEstimatedBytes,
    },
  });
  assert.deepEqual(got.sessionTranscriptCache, {
    entries: scalars.entries,
    rows: scalars.rows,
    includesActiveSession: scalars.includesSession,
    estimatedBytes: scalars.estimatedBytes,
    byteBudget: scalars.byteBudget,
    activeSessionEstimatedBytes: scalars.sessionEstimatedBytes,
    protectedEstimatedBytes: scalars.protectedEstimatedBytes,
    entryEstimatedBytesDesc: scalars.entryEstimatedBytesDesc,
    requestedSessionIncludes: scalars.includesSession,
    requestedSessionEstimatedBytes: scalars.sessionEstimatedBytes,
  });
  assert.equal(scalars.byteBudget, 64 * 1024 * 1024, "the finalized 64 MiB budget is forwarded");
  assert.equal(typeof scalars.estimatedBytes, "number");
  assert.equal(typeof scalars.protectedEstimatedBytes, "number");
  assert.ok(Array.isArray(scalars.entryEstimatedBytesDesc));
  assert.equal(
    scalars.entryEstimatedBytesDesc.reduce((sum, bytes) => sum + bytes, 0),
    scalars.estimatedBytes,
    "anonymous per-entry fingerprints sum to the forwarded total",
  );
  assert.equal(
    readRendererWorkingSet(useAppStore.getState()).sessionTranscriptCache,
    null,
    "absent seam reports null, not zeros",
  );
});

test("production surface stays inert without the gate", async () => {
  const [rendererApi, captureRig] = await Promise.all([
    read("../src/capture/renderer-api.ts"),
    read("../src/capture/capture-rig.ts"),
  ]);
  assert.match(rendererApi, /import\("\.\/capture-rig"\)/);
  assert.doesNotMatch(rendererApi, /^import \{[^}]*\} from "\.\/capture-rig";/m);
  assert.match(captureRig, /getRendererWorkingSet: \(expectedSessionId\?: string\) => \{/);
  assert.match(
    captureRig,
    /if \(!window\.__PI_CAPTURE__ && !window\.__PI_WORKING_SET__\) return null;/,
  );
  // No raw-state escape hatch in the diagnostics module.
  const workingSet = await read("../src/capture/working-set.ts");
  assert.doesNotMatch(workingSet, /getState|window\.|globalThis/);
  assert.match(workingSet, /peekTranscriptProjection/);
  assert.match(workingSet, /peekSessionMessageSnapshot/);
  assert.doesNotMatch(workingSet, /getTranscriptProjection|getSessionMessageSnapshot/);
});

test("loading via __PI_WORKING_SET__ only leaves seed fixtures inert", async () => {
  const active = seed();
  const pluginsBefore = useAppStore.getState().plugins;
  const apiBefore = {
    listPluginServices: api.listPluginServices,
    marketSearch: api.marketSearch,
    marketGetDetail: api.marketGetDetail,
    listMcpServers: api.listMcpServers,
    listUserSkills: api.listUserSkills,
    agentCatalog: api.agentCatalog,
    listAgents: api.listAgents,
    listProjects: api.listProjects,
  };
  const refreshBefore = useAppStore.getState().refreshNotifications;
  window.__PI_WORKING_SET__ = 1;
  const dispose = installRendererApi();
  try {
    const surface = window.__PI_DESKTOP__;
    const got = await surface.getRendererWorkingSet("s-active");
    assert.equal(got.activeSessionMatches, true);
    surface.seedTranscript(5);
    surface.seedPlugins(2);
    assert.equal(useAppStore.getState().messages, active, "seedTranscript left messages reference untouched");
    assert.equal(useAppStore.getState().plugins, pluginsBefore, "seedPlugins left plugins reference untouched");
    for (const [name, fn] of Object.entries(apiBefore)) {
      assert.equal(api[name], fn, `api.${name} reference untouched`);
    }
    assert.equal(useAppStore.getState().refreshNotifications, refreshBefore);
    window.__PI_CAPTURE__ = 1;
    surface.seedTranscript(0);
    assert.deepEqual(useAppStore.getState().messages, []);
    surface.seedPlugins(0);
    assert.deepEqual(useAppStore.getState().plugins, []);
    for (const [name, fn] of Object.entries(apiBefore)) {
      assert.equal(api[name], fn, `api.${name} restored after capture seed`);
    }
  } finally {
    dispose();
    delete window.__PI_WORKING_SET__;
    delete window.__PI_CAPTURE__;
  }
});

test("dispose during a pending lazy load never resurrects the surface", async () => {
  seed();
  window.__PI_WORKING_SET__ = 1;
  const dispose = installRendererApi();
  const surface = window.__PI_DESKTOP__;
  const stubRefs = {
    getRendererWorkingSet: surface.getRendererWorkingSet,
    seedTranscript: surface.seedTranscript,
  };
  const pending = surface.getRendererWorkingSet("s-active");
  dispose();
  assert.equal(window.__PI_DESKTOP__, undefined, "dispose removes the surface immediately");
  const resolved = await pending;
  assert.equal(resolved?.schema, "renderer-working-set/v1", "in-flight call still resolves to the rig method");
  assert.equal(window.__PI_DESKTOP__, undefined, "late rig load does not resurrect the surface");
  assert.equal(surface.getRendererWorkingSet, stubRefs.getRendererWorkingSet, "rig methods are not copied onto the dead surface");
  assert.equal(surface.seedTranscript, stubRefs.seedTranscript);
  delete window.__PI_WORKING_SET__;
});
