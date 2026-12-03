/**
 * Real shell/header seat probe for the live browser-pages entry.
 *
 * The button is fixed to the window, so only the shipped shell can tell
 * whether it eats a neighbour's hit target. This mounts the real `app-shell`
 * topology with the real `ConversationTopbar`, the real `WorkPanel`, the real
 * fixed work-panel toggle, and the real browser-pages button, then hit-tests
 * every existing control with `elementFromPoint` in both panel states, at two
 * window widths, with and without live pages/audio.
 */
import "../../apps/desktop/src/styles/tokens.css";
import "../../apps/desktop/src/styles/base.css";
import "../../apps/desktop/src/styles/chrome.css";
import "../../apps/desktop/src/styles/chat-shell.css";
import "../../apps/desktop/src/styles/ui-kit.css";
import "../../apps/desktop/src/styles/work-panel.css";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { ConversationTopbar } from "../../apps/desktop/src/components/ConversationTopbar";
import { WorkPanel } from "../../apps/desktop/src/components/workpanel/WorkPanel";
import {
  BrowserPagesManager,
  BrowserPagesToolbarButton,
} from "../../apps/desktop/src/components/BrowserPagesManager";
import { TooltipButton } from "../../apps/desktop/src/components/ui";
import { IconPanel, IconPanelOpen } from "../../apps/desktop/src/components/icons";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

declare global {
  var browserPagesHeaderProbe: () => Promise<{ ok: true; checks: string[] }>;
}

const assert = (condition: unknown, message: string) => {
  if (!condition) throw new Error(message);
};
const frame = () =>
  new Promise<void>((resolve) =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
  );

const page = {
  pageId: JSON.stringify(["session-a", null]),
  sessionId: "session-a",
  tabId: null,
  url: "http://fixture.invalid/audio",
  title: "Audio fixture",
  isLoading: false,
  muted: true,
  audioPlaying: true,
  createdBy: "tool",
};

function seed(pages: unknown[], open: boolean) {
  useAppStore.setState({
    sessions: [
      { id: "session-a", title: "Owner conversation", mode: "agent", providerId: "p", modelId: "m" },
    ],
    activeSessionId: "session-a",
    workspace: { path: "/fixture/project", name: "project" },
    messages: [],
    workPanelOpen: open,
    workPanelWidth: 360,
    workPanelTabs: [],
    activeWorkPanelTabId: null,
    workPanelFileRequest: null,
    workPanelContexts: {},
    pluginViews: [
      { ref: "pi.browser/browser", pluginId: "pi.browser", viewId: "browser", title: "Browser", pluginName: "Browser" },
    ],
    browserPages: pages,
    browserPagesRevision: 1,
    browserManagerOpen: false,
    settings: { defaultProviderId: "p", defaultModelId: "m", defaultMode: "agent" },
    // The panel's own close button is inert here; only its geometry matters.
    closeWorkPanelTab: () => {},
  } as never);
}

function Shell({ open }: { open: boolean }) {
  return (
    <div className="app-shell" style={{ height: 700 }}>
      <div className="app-chat-shell">
        <section className="main-pane">
          <ConversationTopbar
            sidebarCollapsed={false}
            workPanelOpen={open}
            onToggleSidebar={() => {}}
            onNewTask={() => {}}
            onOpenSearch={() => {}}
          />
          <div className="chat-surface">
            <div style={{ flex: 1 }} />
          </div>
        </section>
        {open ? (
          <WorkPanel containerWidth={window.innerWidth} sidebarCollapsed={false} />
        ) : null}
        <TooltipButton
          type="button"
          className="app-work-panel-toggle no-drag"
          tooltip="Work panel"
          ariaLabel="Work panel"
          aria-pressed={open}
          onClick={() => {}}
        >
          <span className="app-work-panel-toggle-icon" aria-hidden>
            <IconPanel size={15} />
            <IconPanelOpen size={15} />
          </span>
        </TooltipButton>
        <BrowserPagesToolbarButton />
        <BrowserPagesManager />
      </div>
    </div>
  );
}

const rectOf = (element: Element) => element.getBoundingClientRect();
const overlaps = (left: DOMRect, right: DOMRect) =>
  left.left < right.right &&
  right.left < left.right &&
  left.top < right.bottom &&
  right.top < left.bottom;
const centerHits = (element: Element) => {
  const rect = rectOf(element);
  const hit = document.elementFromPoint(
    rect.left + rect.width / 2,
    rect.top + rect.height / 2,
  );
  return hit !== null && (hit === element || element.contains(hit));
};

const button = (root: ParentNode, selector: string) => {
  const element = root.querySelector<HTMLElement>(selector);
  assert(element, `missing ${selector}`);
  return element;
};

globalThis.browserPagesHeaderProbe = async () => {
  const checks: string[] = [];
  const check = (condition: unknown, message: string) => {
    assert(condition, message);
    checks.push(message);
  };
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    fallbackLng: "en",
    resources: { en: { translation: catalogs.en } },
    interpolation: { escapeValue: false },
  });
  (window as unknown as Record<string, unknown>).piDesktop = {
    platform: "darwin",
    invoke: async () => ({ ok: true, data: null }),
    on: () => () => {},
  };
  // The dock mounts with an entrance animation; this probe measures the
  // settled header where hit targets actually live.
  const calm = document.createElement("style");
  calm.textContent =
    ".work-panel { animation: none !important; } .conversation-topbar { transition: none !important; }";
  document.head.append(calm);

  const measurements: string[] = [];
  const run = async (width: number, open: boolean, pages: unknown[]) => {
    // Fixed-position chrome anchors to the window, so the narrow pass is a
    // real window resize, not a narrower shell inside the same viewport.
    await (globalThis as unknown as { probeResize: (width: number) => Promise<void> }).probeResize(width);
    await frame();
    seed(pages, open);
    const host = document.createElement("div");
    host.style.cssText = "position: fixed; inset: 0;";
    document.body.append(host);
    const root = createRoot(host);
    flushSync(() =>
      root.render(
        <I18nextProvider i18n={i18n}>
          <Shell open={open} />
        </I18nextProvider>,
      ),
    );
    await frame();
    if (open) await new Promise((resolve) => setTimeout(resolve, 120));

    const scope = host;
    const toggle = button(scope, '[data-testid="browser-pages-toggle"]');
    const workPanelToggle = button(scope, ".app-work-panel-toggle");
    const topbar = button(scope, ".conversation-topbar");
    const newTask = button(topbar, ".ct-actions .ct-icon-btn:nth-child(1)");
    const search = button(topbar, ".ct-actions .ct-icon-btn:nth-child(2)");
    const plus = open ? button(scope, ".work-panel-new-tab") : null;
    const maximize = open ? button(scope, ".work-panel-maximize") : null;

    const toggleRect = rectOf(toggle);
    const geometry = `toggle ${JSON.stringify({
      left: Math.round(toggleRect.left),
      right: Math.round(toggleRect.right),
      width: Math.round(toggleRect.width),
    })} in ${width}px, panel ${open ? "open" : "closed"}, ${pages.length} pages`;
    check(
      Math.round(toggleRect.width) === 28 && Math.round(toggleRect.height) === 28,
      `browser-pages entry keeps a 28px seat (${geometry})`,
    );
    check(centerHits(toggle), "the browser-pages entry centre hits itself");
    check(centerHits(workPanelToggle), "the work-panel toggle centre hits itself");
    check(centerHits(newTask), "New Task is clickable beside both fixed toggles");
    check(centerHits(search), "Search is clickable beside both fixed toggles");
    if (plus) check(centerHits(plus), "the panel's new-tab button is clickable");
    if (maximize) check(centerHits(maximize), "the panel's maximize button is clickable");

    for (const [name, element] of [
      ["work-panel toggle", workPanelToggle],
      ["New Task", newTask],
      ["Search", search],
      ["panel new-tab", plus],
      ["panel maximize", maximize],
    ] as const) {
      if (!element) continue;
      check(
        !overlaps(toggleRect, rectOf(element)),
        `${name} does not intersect the browser-pages seat (${geometry})`,
      );
    }

    const ordered = [newTask, search, plus, maximize, toggle, workPanelToggle]
      .filter((entry): entry is HTMLElement => entry !== null)
      .map((entry) => Math.round(rectOf(entry).right));
    measurements.push(
      `w=${width} panel=${open ? "open" : "closed"} pages=${pages.length} toggle=${JSON.stringify({
        left: Math.round(toggleRect.left),
        right: Math.round(toggleRect.right),
        width: Math.round(toggleRect.width),
      })} neighbours=${JSON.stringify(ordered)}`,
    );

    root.unmount();
    host.remove();
  };

  const silent: unknown[] = [];
  const audible = [page];
  for (const width of [1280, 900]) {
    for (const open of [false, true]) {
      for (const pages of [silent, audible]) await run(width, open, pages);
    }
  }

  return { ok: true, checks: [...checks, ...measurements] };
};
