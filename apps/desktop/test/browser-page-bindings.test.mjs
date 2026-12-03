/**
 * Live-page bindings: a work-panel tab that names a host page must stop
 * presenting that page as soon as the host no longer owns it.
 *
 * Two different endings need two different answers. A page the user closed
 * explicitly must take its tab with it, in every conversation, so switching
 * back can never resurrect it. A page that died with its plugin (crash,
 * reload, unload) is a lost guest, not a user decision: the tab stays and
 * recovers through the ordinary session/tab restore path, without a page
 * identity that can only fail.
 *
 * The host's snapshot also carries a revision, so an answer to an older read
 * can never move the mirror backwards or revive a released page.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { flattenCatalog, catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const vite = await createServer({
  root,
  configFile: false,
  server: { middlewareMode: true, hmr: false, ws: false },
  esbuild: { jsx: "automatic" },
  appType: "custom",
  optimizeDeps: { noDiscovery: true, include: [] },
});
const i18n = createInstance();
await i18n.init({
  lng: "en",
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
});
const { useAppStore } = await vite.ssrLoadModule("/src/stores/app-store.ts");
const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
const { browserPluginTab } = await vite.ssrLoadModule("/src/lib/work-panel-tabs.ts");
const { restoreWorkPanelTab } = await vite.ssrLoadModule("/src/lib/work-panel-persistence.ts");

const page = (sessionId, tabId, url, extra = {}) => ({
  pageId: JSON.stringify([sessionId, tabId ?? null]),
  sessionId,
  tabId: tabId ?? null,
  url,
  title: url,
  isLoading: false,
  muted: true,
  audioPlaying: false,
  createdBy: "tool",
  ...extra,
});

const otherPage = page("other", null, "http://fixture.invalid/other");
const parentPage = page("parent", null, "http://fixture.invalid/parent");
const parentTab = browserPluginTab(parentPage.url, parentPage.pageId, parentPage.title);
const otherTab = browserPluginTab(otherPage.url, otherPage.pageId, otherPage.title);

function seedStore(activeSessionId = "other") {
  const session = (id, title) => ({ id, title, mode: "agent", providerId: "p", modelId: "m" });
  useAppStore.setState({
    sessions: [session("other", "Another topic"), session("parent", "Parent conversation")],
    activeSessionId,
    messages: [],
    sessionHistory: {},
    retainedSessionIds: [],
    retainedTranscripts: {},
    sessionMeta: {},
    sessionCompactions: {},
    planningStates: {},
    pendingPlans: {},
    notifications: [],
    sessionOutcomes: {},
    runningSessions: {},
    selectingSessionId: undefined,
    isRunning: false,
    page: "chat",
    workspace: null,
    activeProjectPath: undefined,
    draftConfiguration: null,
    navStack: [{ page: "chat", sessionId: activeSessionId }],
    navIndex: 0,
    workPanelOpen: true,
    workPanelTabs: [browserPluginTab(otherPage.url, otherPage.pageId, otherPage.title)],
    activeWorkPanelTabId: otherTab.id,
    workPanelFileRequest: null,
    // The owning conversation is off screen: its retained context still holds
    // the tab the user opened earlier.
    workPanelContexts: { parent: { tabs: [parentTab], activeTabId: parentTab.id, fileRequest: null } },
    providers: [{ id: "p", enabled: true, authKind: "none", models: [{ id: "m" }] }],
    settings: { defaultProviderId: "p", defaultModelId: "m", defaultMode: "agent" },
    restorePendingPlan: async () => {},
    restorePendingInteractive: async () => {},
    browserPages: [],
    browserPagesRevision: -1,
    browserManagerOpen: false,
  });
}

function stubApi(overrides = {}) {
  const originals = {};
  for (const name of ["browserListPages", "browserSetPageMuted", "browserClosePage"]) {
    originals[name] = api[name];
    if (name in overrides) api[name] = overrides[name];
  }
  return () => Object.assign(api, originals);
}

test.after(async () => { await vite.close(); });

test("an explicit Close takes the page-bound tab from every conversation", async () => {
  seedStore("other");
  const closes = [];
  const restore = stubApi({
    browserListPages: async () => ({ pages: [parentPage, otherPage], revision: 4 }),
    browserClosePage: async (pageId) => { closes.push(pageId); },
  });
  try {
    await useAppStore.getState().refreshBrowserPages();
    await useAppStore.getState().closeBrowserPage(parentPage.pageId);
    assert.deepEqual(closes, [parentPage.pageId], "Close addresses the exact page identity");
    const state = useAppStore.getState();
    assert.deepEqual(
      state.workPanelContexts.parent.tabs.filter((tab) => tab.pageId),
      [],
      "the off-screen conversation keeps no tab bound to the closed page",
    );
    assert.deepEqual(
      state.workPanelTabs.filter((tab) => tab.pageId === parentPage.pageId),
      [],
      "the visible conversation keeps no tab bound to the closed page",
    );
    assert.equal(state.workPanelTabs.length, 1, "the visible conversation keeps its own tab");
  } finally { restore(); }
});

test("switching to the owning conversation after Close cannot reopen a ghost", async () => {
  seedStore("other");
  const calls = [];
  const restore = stubApi({
    browserListPages: async () => ({ pages: [parentPage, otherPage], revision: 1 }),
    browserClosePage: async (pageId) => { calls.push(["close", pageId]); },
  });
  const originalSelect = useAppStore.getState().selectSession;
  useAppStore.setState({
    selectSession: async (id) => {
      calls.push(["select", id]);
      const contexts = useAppStore.getState().workPanelContexts;
      const context = contexts[id] ?? { tabs: [], activeTabId: null, fileRequest: null };
      useAppStore.setState({
        activeSessionId: id,
        workPanelTabs: context.tabs,
        activeWorkPanelTabId: context.activeTabId,
      });
    },
  });
  try {
    await useAppStore.getState().refreshBrowserPages();
    await useAppStore.getState().closeBrowserPage(parentPage.pageId);
    await useAppStore.getState().selectSession("parent");
    assert.equal(useAppStore.getState().workPanelTabs.length, 0,
      "the closed page's tab is gone, so no page-bound view is requested");
    assert.deepEqual(calls.at(-1), ["select", "parent"]);
  } finally {
    useAppStore.setState({ selectSession: originalSelect });
    restore();
  }
});

test("a page lost with its plugin drops the identity but keeps the tab", async () => {
  seedStore("other");
  const restore = stubApi({ browserListPages: async () => ({ pages: [], revision: 9 }) });
  try {
    await useAppStore.getState().refreshBrowserPages();
    const state = useAppStore.getState();
    const tab = state.workPanelContexts.parent.tabs.find((entry) => entry.id === parentTab.id);
    assert.ok(tab, "the conversation keeps the page it was showing");
    assert.equal(tab.pageId, undefined, "the dead page identity is not presented again");
    assert.equal(tab.location, parentPage.url, "the tab recovers through its own address");
    assert.equal(state.browserPages.length, 0);
  } finally { restore(); }
});

test("a stale read cannot move the mirror backwards or revive a released page", async () => {
  seedStore("other");
  let reads = 0;
  const restore = stubApi({
    browserListPages: async () => {
      reads += 1;
      return reads === 1
        ? { pages: [otherPage], revision: 20 }
        : { pages: [otherPage, parentPage], revision: 12 };
    },
  });
  try {
    await useAppStore.getState().refreshBrowserPages();
    assert.equal(useAppStore.getState().browserPagesRevision, 20);
    await useAppStore.getState().refreshBrowserPages();
    assert.equal(useAppStore.getState().browserPages.length, 1,
      "an older revision is ignored instead of adding a page the host released");
    assert.equal(useAppStore.getState().browserPagesRevision, 20);
  } finally { restore(); }
});

test("a restored tab never carries a page identity across a relaunch", () => {
  const restored = restoreWorkPanelTab({ ...parentTab });
  assert.ok(restored);
  assert.equal(restored.pageId, undefined,
    "a page identity is runtime-only, so startup reconciliation cannot delete tabs");
});

test("the manager renders no ghost action for a page whose tab was recovered", async () => {
  seedStore("other");
  const restore = stubApi({ browserListPages: async () => ({ pages: [], revision: 2 }) });
  try {
    await useAppStore.getState().refreshBrowserPages();
    const markup = await vite.ssrLoadModule("/src/components/BrowserPagesManager.tsx").then((mod) =>
      import("react-dom/server").then(({ renderToStaticMarkup }) =>
        renderToStaticMarkup(
          createElement(I18nextProvider, { i18n },
            createElement(mod.BrowserPagesManager)),
        ),
      ),
    );
    assert.doesNotMatch(markup, /data-action="view"/, "no page is offered for a dead identity");
  } finally { restore(); }
});
