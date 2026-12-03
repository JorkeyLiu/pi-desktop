/**
 * User path: a background page exists without a work-panel tab. The renderer
 * only mirrors the host inventory; the tool must never open/activate a panel.
 * Every management action targets the host's exact page identity, and View
 * switches conversation first without ever calling browserNavigate.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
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
const {
  BrowserPagesManager,
  BrowserPagesToolbarButton,
} = await vite.ssrLoadModule("/src/components/BrowserPagesManager.tsx");
const { normalizeBrowserPages } = await vite.ssrLoadModule("/src/lib/browser-pages.ts");

const toolPage = {
  pageId: JSON.stringify(["parent", null]),
  sessionId: "parent",
  tabId: null,
  url: "http://fixture.invalid/background",
  title: "Background audio",
  isLoading: false,
  muted: true,
  audioPlaying: true,
  createdBy: "tool",
};
const manualPage = {
  pageId: JSON.stringify(["parent", "plugin:pi.browser/browser"]),
  sessionId: "parent",
  tabId: "plugin:pi.browser/browser",
  url: "http://fixture.invalid/manual",
  title: "Manual tab",
  isLoading: false,
  muted: false,
  audioPlaying: false,
  createdBy: "manual",
};

function seedState(partial) {
  useAppStore.setState(partial);
  // Server rendering reads the store's initial snapshot, not the live state.
  Object.assign(useAppStore.getInitialState(), partial);
}

function seedStore(activeSessionId = "other") {
  const session = (id, title) => ({ id, title, mode: "agent", providerId: "p", modelId: "m" });
  seedState({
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
    workPanelOpen: false,
    workPanelTabs: [],
    activeWorkPanelTabId: null,
    workPanelFileRequest: null,
    workPanelContexts: {},
    providers: [{ id: "p", enabled: true, authKind: "none", models: [{ id: "m" }] }],
    settings: { defaultProviderId: "p", defaultModelId: "m", defaultMode: "agent" },
    restorePendingPlan: async () => {},
    restorePendingInteractive: async () => {},
    browserPages: [],
    browserPagesRevision: -1,
    browserManagerOpen: false,
  });
}

let revision = 0;

function stubApi(calls) {
  const originals = {};
  for (const name of ["browserListPages", "browserSetPageMuted", "browserClosePage"]) {
    originals[name] = api[name];
  }
  revision += 1;
  api.browserListPages = async () => ({ pages: [toolPage, manualPage], revision });
  api.browserSetPageMuted = async (pageId, muted) => { calls.push(["mute", pageId, muted]); };
  api.browserClosePage = async (pageId) => { calls.push(["close", pageId]); };
  return () => { for (const [name, value] of Object.entries(originals)) api[name] = value; };
}

test.after(async () => { await vite.close(); });

test("an unknown background page is mirrored without opening or activating a panel", async () => {
  const calls = [];
  const restore = stubApi(calls);
  seedStore();
  try {
    await useAppStore.getState().refreshBrowserPages();
    const state = useAppStore.getState();
    assert.deepEqual(state.browserPages.map((page) => page.pageId), [toolPage.pageId, manualPage.pageId]);
    assert.equal(state.workPanelOpen, false, "a tool page never activates the work panel");
    assert.deepEqual(state.workPanelTabs, [], "a tool page never creates a work-panel tab");
    assert.deepEqual(calls, []);
  } finally { restore(); }
});

test("host snapshots replace the mirror and drop malformed entries", () => {
  seedStore();
  revision += 1;
  useAppStore.getState().setBrowserPages({
    pages: [toolPage, { pageId: 7, sessionId: "parent" }, { ...manualPage, url: 42 }],
    revision,
  });
  assert.deepEqual(useAppStore.getState().browserPages.map((page) => page.pageId), [toolPage.pageId]);
  revision += 1;
  useAppStore.getState().setBrowserPages({ pages: [manualPage], revision });
  assert.deepEqual(useAppStore.getState().browserPages.map((page) => page.pageId), [manualPage.pageId]);
  assert.deepEqual(
    normalizeBrowserPages({ pages: [{ ...toolPage, muted: "yes" }] }).pages[0].muted,
    false,
    "invalid muted values fall back to unmuted",
  );
});

test("View binds the exact page, switches conversation first, and never navigates", async () => {
  const calls = [];
  const restore = stubApi(calls);
  seedStore();
  const selectSession = async (id) => {
    calls.push(["select", id]);
    useAppStore.setState({ activeSessionId: id });
  };
  const originalSelect = useAppStore.getState().selectSession;
  useAppStore.setState({ selectSession });
  const originalNavigate = api.browserNavigate;
  api.browserNavigate = () => { throw new Error("View must reuse the existing host page"); };
  try {
    await useAppStore.getState().refreshBrowserPages();
    calls.length = 0;
    await useAppStore.getState().viewBrowserPage(toolPage.pageId);
    assert.deepEqual(calls, [
      ["select", "parent"],
    ], "the owning conversation is switched before any page is shown");
    const state = useAppStore.getState();
    assert.equal(state.activeSessionId, "parent");
    assert.equal(state.workPanelOpen, true);
    const tab = state.workPanelTabs.find((entry) => entry.resource === "pi.browser/browser");
    assert.ok(tab, "View opens the browser surface");
    assert.equal(tab.pageId, toolPage.pageId, "the tab carries the exact host page identity");
    assert.equal(state.browserManagerOpen, false, "the manager closes after a successful View");
  } finally {
    api.browserNavigate = originalNavigate;
    useAppStore.setState({ selectSession: originalSelect });
    restore();
  }
});

test("View aborts on a stale session switch instead of showing a stranger's page", async () => {
  const calls = [];
  const restore = stubApi(calls);
  seedStore();
  const originalSelect = useAppStore.getState().selectSession;
  useAppStore.setState({ selectSession: async () => { calls.push(["select", "parent"]); } });
  try {
    await useAppStore.getState().refreshBrowserPages();
    calls.length = 0;
    await useAppStore.getState().viewBrowserPage(toolPage.pageId);
    assert.deepEqual(calls, [["select", "parent"]], "no page is bound for a superseded switch");
    assert.equal(useAppStore.getState().workPanelOpen, false, "no panel for a stale switch");
    assert.deepEqual(useAppStore.getState().workPanelTabs, []);
  } finally {
    useAppStore.setState({ selectSession: originalSelect });
    restore();
  }
});

test("Mute and Close target explicit identity regardless of the visible session", async () => {
  const calls = [];
  const restore = stubApi(calls);
  seedStore();
  let snapshots = 0;
  api.browserListPages = async () => {
    snapshots += 1;
    revision += 1;
    return { pages: snapshots === 1 ? [toolPage, manualPage] : [manualPage], revision };
  };
  try {
    await useAppStore.getState().refreshBrowserPages();
    await useAppStore.getState().toggleBrowserPageAudio(toolPage.pageId);
    assert.deepEqual(calls, [["mute", toolPage.pageId, false]]);
    await useAppStore.getState().closeBrowserPage(toolPage.pageId);
    assert.deepEqual(calls.at(-1), ["close", toolPage.pageId]);
    assert.deepEqual(useAppStore.getState().browserPages.map((page) => page.pageId), [manualPage.pageId]);
  } finally { restore(); }
});

const render = (element) => renderToStaticMarkup(createElement(I18nextProvider, { i18n }, element));

test("the always-available toolbar button keeps the live count in its tooltip and the playing cue", () => {
  seedStore();
  seedState({ browserPages: [toolPage, manualPage] });
  const markup = render(createElement(BrowserPagesToolbarButton));
  assert.match(markup, /data-testid="browser-pages-toggle"/, "the shell entry is globally discoverable");
  assert.match(markup, /aria-label="Browser pages · 2 live pages · playing"/, "the live count stays in the tooltip and accessible name");
  assert.doesNotMatch(markup, /app-browser-pages-toggle-count/, "no numeric badge is painted on the icon");
  assert.match(markup, /playing/);
  seedState({ browserPages: [] });
  const emptyMarkup = render(createElement(BrowserPagesToolbarButton));
  assert.doesNotMatch(emptyMarkup, /app-browser-pages-toggle-count/);
  assert.doesNotMatch(emptyMarkup, /1 live page/);
});

test("the manager lists owning conversations and offers View, Mute, Close", () => {
  seedStore();
  seedState({ browserPages: [toolPage, manualPage], browserManagerOpen: true });
  const markup = render(createElement(BrowserPagesManager));
  assert.match(markup, /role="dialog"/);
  assert.match(markup, /Parent conversation/, "the owner is the conversation, not an invented delegate");
  assert.match(markup, /data-action="view"/);
  assert.match(markup, /data-action="mute"/);
  assert.match(markup, /data-action="close"/);
  assert.match(markup, /playing/, "audible pages show a playing cue");
  assert.match(markup, /Background audio/);
});
