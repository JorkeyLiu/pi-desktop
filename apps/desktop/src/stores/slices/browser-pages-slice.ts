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
 *
 * Panel tabs that carry a `pageId` are bound to one host page; every applied
 * snapshot is measured against the pages the host still owns, so a closed or
 * disposed page can never be presented again from a retained conversation.
 */
export function createBrowserPagesSlice({ get, set }: StoreAccess): Pick<
  AppState,
  | "browserPages"
  | "browserPagesRevision"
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
    browserPagesRevision: -1,
    browserManagerOpen: false,

    setBrowserPages: (snapshot) => {
      const { pages, revision } = normalizeBrowserPages(snapshot);
      // A read can return after a newer change was already published, and the
      // older answer still names pages the host has since released. The
      // generation, not the arrival order, decides what the mirror shows.
      if (revision < get().browserPagesRevision) return;
      set({ browserPages: pages, browserPagesRevision: revision });
      get().reconcilePageBindings(pages.map((page) => page.pageId));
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
      // Re-read first: the manager can stand for a while, and a page that the
      // user closed in the meantime must not be attached from a stale row.
      await get().refreshBrowserPages();
      const page = get().browserPages.find((entry) => entry.pageId === pageId);
      if (!page) {
        get().showToast(i18n.t("panel.browser.pageGone"), { variant: "error" });
        return;
      }
      // Switching conversations is an async user action that can be superseded
      // by another selection. Nothing about the host page may be published
      // until the owning conversation is actually the one on screen.
      if (get().activeSessionId !== page.sessionId) {
        await get().selectSession(page.sessionId);
      }
      if (get().activeSessionId !== page.sessionId) return;
      if (!get().browserPages.some((entry) => entry.pageId === pageId)) {
        get().showToast(i18n.t("panel.browser.pageGone"), { variant: "error" });
        return;
      }
      // The binding itself happens when this tab mounts: PluginViewTab opens
      // the browser view with `pageId`, and the host attaches that exact
      // retained page. That keeps a single creation path and means a page that
      // died between the refresh and the mount fails there instead of leaving
      // a foreign conversation's page active here.
      const tab = browserPluginTab(page.url, pageId, page.title);
      get().openWorkPanelTab(tab);
      if (get().activeWorkPanelTabId !== tab.id) return;
      get().openWorkPanel();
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
        // The host refused, so the page may still exist; re-read rather than
        // guess and never remove a tab for a page that survived.
        await get().refreshBrowserPages();
        return;
      }
      // Explicit Close is a user decision, so the bound tabs go with the page
      // in every conversation, including ones that are off screen. This runs
      // from the identity the user acted on, not from a later snapshot, so the
      // visible projection cannot keep a tab the host no longer owns.
      get().releasePageBoundTabs([pageId]);
      await get().refreshBrowserPages();
    },
  };
}
