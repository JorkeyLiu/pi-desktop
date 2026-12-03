import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { en } from "../../packages/i18n/src/index";
import { api } from "../../apps/desktop/src/lib/api";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import {
  BrowserPagesManager,
  BrowserPagesToolbarButton,
} from "../../apps/desktop/src/components/BrowserPagesManager";

const check = (ok: boolean, label: string) => {
  if (!ok) throw new Error(label);
};
const settle = async (predicate: () => boolean, label: string) => {
  for (let frame = 0; frame < 160; frame++) {
    if (predicate()) return;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  throw new Error(`Did not settle: ${label}`);
};
const dialogOf = () => document.querySelector<HTMLElement>('[data-testid="browser-pages-manager"]');
const rowsOf = () => Array.from(document.querySelectorAll<HTMLElement>(".browser-pages-row"));
const rowFor = (pageId: string) => {
  const row = rowsOf().find((entry) => entry.dataset.pageId === pageId);
  if (!row) throw new Error(`Missing row for ${pageId}`);
  return row;
};
const actionOf = (pageId: string, action: "view" | "mute" | "close") => {
  const button = rowFor(pageId).querySelector<HTMLButtonElement>(`[data-action="${action}"]`);
  if (!button) throw new Error(`Missing ${action} action for ${pageId}`);
  return button;
};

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
/** A page whose owning session keeps it but whose host page is already disposed. */
const disposedPage = {
  pageId: JSON.stringify(["parent", "panel"]),
  sessionId: "parent",
  tabId: "panel",
  url: "http://fixture.invalid/disposed",
  title: "",
  isLoading: false,
  muted: true,
  audioPlaying: false,
  createdBy: "tool",
};

function Probe() {
  return (
    <>
      <input aria-label="composer" />
      <BrowserPagesToolbarButton />
      <BrowserPagesManager />
    </>
  );
}

function seedStore(activeSessionId: string) {
  const session = (id: string, title: string) => ({ id, title, mode: "agent", providerId: "p", modelId: "m" });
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
  } as never);
}

Object.assign(globalThis, {
  browserLivePagesProbe: async () => {
    const i18n = createInstance();
    await i18n.init({ lng: "en", resources: { en: { translation: en } } });

    // Fixtures stop at the IPC boundary: every store action and component is
    // real. The exact-page binding is the production plugin-view handler's job
    // and is proven in the Electron runner; here a tab carrying the page id is
    // what the renderer must hand over.
    let revision = 1;
    let snapshot = { pages: [toolPage, manualPage], revision };
    const calls: unknown[][] = [];
    const originals = {
      browserListPages: api.browserListPages,
      browserSetPageMuted: api.browserSetPageMuted,
      browserClosePage: api.browserClosePage,
    };
    api.browserListPages = async () => snapshot;
    api.browserSetPageMuted = async (pageId: string, muted: boolean) => {
      calls.push(["mute", pageId, muted]);
      revision += 1;
      snapshot = {
        pages: snapshot.pages.map((page) => (page.pageId === pageId ? { ...page, muted } : page)),
        revision,
      };
    };
    api.browserClosePage = async (pageId: string) => {
      calls.push(["close", pageId]);
      revision += 1;
      snapshot = { pages: snapshot.pages.filter((page) => page.pageId !== pageId), revision };
    };
    api.browserNavigate = async () => {
      throw new Error("management must never navigate or recreate a page");
    };

    seedStore("other");
    const selectSession = async (id: string) => {
      calls.push(["select", id]);
      // A real conversation switch resolves asynchronously; keep the await in play.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      useAppStore.setState({ activeSessionId: id });
    };
    useAppStore.setState({ selectSession } as never);

    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <Probe />
        </I18nextProvider>,
      ),
    );
    await settle(() => !!document.querySelector('[data-testid="browser-pages-toggle"]'), "toolbar mount");

    // 1. A tool page arrives while the user is typing: mirrored, never activated.
    const composer = document.querySelector<HTMLInputElement>('input[aria-label="composer"]');
    check(!!composer, "composer input exists");
    composer.focus();
    check(document.activeElement === composer, "composer starts focused");
    useAppStore.getState().setBrowserPages(snapshot);
    await settle(() => dialogOf() === null && document.querySelector('[data-testid="browser-pages-toggle"]')?.getAttribute("aria-label")?.includes("2 live pages") === true, "count in accessible name");
    const stateAfterPush = useAppStore.getState();
    check(stateAfterPush.workPanelOpen === false, "a live page never opens the work panel");
    check(stateAfterPush.workPanelTabs.length === 0, "a live page never creates a work-panel tab");
    check(dialogOf() === null, "a live page never opens the manager by itself");
    check(document.activeElement === composer, "a live page never steals focus");

    // 2. The shell entry is reachable without the panel and shows count and playing cue.
    const toggle = document.querySelector<HTMLElement>('[data-testid="browser-pages-toggle"]');
    check(!!toggle, "the management entry is in the shell");
    check(toggle.getAttribute("aria-label")?.includes("2 live pages") === true, "the live count stays in the accessible name");
    check(toggle.querySelector(".app-browser-pages-toggle-audio") !== null, "a playing page is cued");
    toggle.click();
    await settle(() => dialogOf() !== null, "manager opens");
    check(rowsOf().length === 2, "both pages are listed");
    check(rowFor(toolPage.pageId).textContent?.includes("Parent conversation") === true,
      "the owning conversation is the label");
    check(rowFor(toolPage.pageId).textContent?.includes("playing") === true, "the row cues audio");
    check(rowFor(toolPage.pageId).textContent?.includes("Background audio") === true, "the row shows the title");

    // 3. Mute targets the explicit page and the mirror follows the host.
    actionOf(toolPage.pageId, "mute").click();
    await settle(
      () => calls.some((call) => call[0] === "mute") && actionOf(toolPage.pageId, "mute").getAttribute("aria-pressed") === "false",
      "mute applied",
    );
    check(JSON.stringify(calls.find((call) => call[0] === "mute")) === JSON.stringify(["mute", toolPage.pageId, false]),
      "mute toggles the exact page identity");
    check(useAppStore.getState().workPanelOpen === false, "mute never activates the panel");

    // 4. View binds that exact page and switches the conversation first.
    actionOf(toolPage.pageId, "view").click();
    await settle(() => useAppStore.getState().workPanelOpen, "view opens the browser surface");
    const afterView = useAppStore.getState();
    check(afterView.activeSessionId === "parent", "View switches to the owning conversation");
    check(JSON.stringify(calls.slice(-1)) === JSON.stringify([["select", "parent"]]),
      "the owner conversation is switched before anything is shown");
    const tab = afterView.workPanelTabs.find((entry) => entry.resource === "pi.browser/browser");
    check(!!tab, "View opens the browser surface");
    check(tab.pageId === toolPage.pageId, "the surface carries the exact host page identity");
    check(dialogOf() === null, "the manager closes after View");
    check(useAppStore.getState().browserManagerOpen === false, "manager state is cleared");

    // 5. A page that vanished while the manager stood never binds a tab.
    useAppStore.setState({ workPanelOpen: false, workPanelTabs: [], activeWorkPanelTabId: null });
    revision += 1;
    snapshot = { pages: [disposedPage], revision };
    useAppStore.getState().openBrowserManager();
    await settle(() => dialogOf() !== null && rowsOf().length === 1, "manager reopens");
    // The host released the page after the row was drawn.
    revision += 1;
    snapshot = { pages: [], revision };
    actionOf(disposedPage.pageId, "view").click();
    await settle(() => !useAppStore.getState().browserPages.length, "the vanished page is re-read away");
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    check(useAppStore.getState().workPanelOpen === false, "a vanished page never opens the panel");
    check(useAppStore.getState().workPanelTabs.length === 0, "a vanished page never binds a tab");
    check(dialogOf() !== null, "the manager stays open so the user can retry or close");

    // 6. Close releases the live page by identity and the list empties.
    revision += 1;
    snapshot = { pages: [toolPage], revision };
    useAppStore.getState().setBrowserPages(snapshot);
    await settle(() => rowsOf().length === 1, "a live page row is present again");
    actionOf(toolPage.pageId, "close").click();
    await settle(() => !rowsOf().length, "close empties the inventory");
    check(JSON.stringify(calls.at(-1)) === JSON.stringify(["close", toolPage.pageId]),
      "close targets the exact page identity");
    check(!!document.querySelector(".browser-pages-manager-empty"), "an empty inventory explains itself");

    // 7. Escape dismisses without leaving focus stranded.
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    await settle(() => dialogOf() === null, "Escape closes the manager");
    check(useAppStore.getState().browserManagerOpen === false, "Escape clears manager state");

    root.unmount();
    container.remove();
    Object.assign(api, originals);
    return `PASS: hidden tool page mirrored and cued without panel/focus change; manager lists owning conversation; Mute/View/Close target the exact page; View switched conversation before tabbing (${calls.length} IPC calls); vanished page never binds; Escape handled`;
  },
});
