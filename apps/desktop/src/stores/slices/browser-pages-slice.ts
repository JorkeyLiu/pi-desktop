import { api } from "../../lib/api";
import { browserPluginTab } from "../../lib/work-panel-tabs";
import { normalizeBrowserPages } from "../../lib/browser-pages";
import i18n from "i18next";
import type { AppState } from "../app-state";
import type { StoreAccess } from "./types";

/**
 * The renderer half of live browser-page management.
 *
 * The host owns the inventory; this slice only mirrors the latest published
 * snapshot and forwards user actions by the host's opaque page identity. A
 * tool page therefore becomes reachable without any tab, and nothing here
 * ever creates, navigates, or activates a page on the agent's behalf.
 */
export function createBrowserPagesSlice({ get, set }: StoreAccess): Pick<
  AppState,
  | "browserPages"
  | "browserManagerOpen"
  | "refreshBrowserPages"
  | "setBrowserPages"
  | "openBrowserManager"
  | "closeBrowserManager"
  | "viewBrowserPage"
  | "toggleBrowserPageAudio"
  | "closeBrowserPage"
> {
  return {
    browserPages: [],
    browserManagerOpen: false,

    setBrowserPages: (snapshot) => {
      set({ browserPages: normalizeBrowserPages(snapshot).pages });
    },

    refreshBrowserPages: async () => {
      try {
        get().setBrowserPages(await api.browserListPages());
      } catch (error) {
        get().showToast(String(error), { variant: "error" });
      }
    },

    openBrowserManager: () => {
      set({ browserManagerOpen: true });
      void get().refreshBrowserPages();
    },

    closeBrowserManager: () => {
      set({ browserManagerOpen: false });
    },

    viewBrowserPage: async (pageId) => {
      const page = get().browserPages.find((entry) => entry.pageId === pageId);
      if (!page) {
        get().showToast(i18n.t("panel.browser.pageGone"), { variant: "error" });
        return;
      }
      try {
        // Bind the exact host page before any presentation changes, so View
        // never recreates a blank page or navigates the agent's page.
        await api.browserViewPage(pageId);
      } catch (error) {
        get().showToast(String(error), { variant: "error" });
        return;
      }
      if (get().activeSessionId !== page.sessionId) {
        await get().selectSession(page.sessionId);
      }
      const state = get();
      // A pending or superseded selection leaves a stale page behind: showing
      // the browser surface now would present another conversation's page.
      if (state.activeSessionId !== page.sessionId) return;
      if (!state.browserPages.some((entry) => entry.pageId === pageId)) return;
      state.openWorkPanelTab(browserPluginTab(page.url, pageId, page.title));
      get().closeBrowserManager();
    },

    toggleBrowserPageAudio: async (pageId) => {
      const page = get().browserPages.find((entry) => entry.pageId === pageId);
      if (!page) return;
      try {
        await api.browserSetPageMuted(pageId, !page.muted);
      } catch (error) {
        get().showToast(String(error), { variant: "error" });
      }
      await get().refreshBrowserPages();
    },

    closeBrowserPage: async (pageId) => {
      try {
        await api.browserClosePage(pageId);
      } catch (error) {
        get().showToast(String(error), { variant: "error" });
      }
      // A panel tab bound to this page would otherwise reopen a disposed page.
      const bound = get().workPanelTabs.find((tab) => tab.pageId === pageId);
      if (bound) get().closeWorkPanelTab(bound.id);
      await get().refreshBrowserPages();
    },
  };
}
