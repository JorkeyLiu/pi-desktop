import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { useAppStore } from "../stores/app-store";
import { browserPageOwnerLabel } from "../lib/browser-pages";
import { browserTabLabel } from "../lib/work-panel-tabs";
import { portalToBody } from "../lib/portal-visibility";
import { useBlockingOverlay } from "../lib/blocking-overlay";
import { Button, OverlayBackdrop, TooltipButton } from "./ui";
import { IconBrowser, IconClose, IconVolume } from "./icons";

/**
 * The always-available entry to live browser pages.
 *
 * A page a tool created has no work-panel tab, so the only way to find it was
 * to already know it existed. This sits beside the side-panel toggle on every
 * route, shows the live count and whether a page is audible, and opens the
 * manager without touching the work panel or the guest's focus.
 */
export function BrowserPagesToolbarButton() {
  const { t } = useTranslation();
  const pages = useAppStore((state) => state.browserPages);
  const managerOpen = useAppStore((state) => state.browserManagerOpen);
  const openManager = useAppStore((state) => state.openBrowserManager);
  const audioActive = pages.some((page) => page.audioPlaying);
  // The seat is one 28px square whatever is playing, so the count and the
  // audio cue are drawn inside it and stay in the accessible name instead of
  // widening the button into its neighbours.
  const label = [
    t("nav.browserPages"),
    pages.length > 0 ? t("panel.browser.pages", { count: pages.length }) : null,
    audioActive ? t("panel.browser.playing") : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <TooltipButton
      type="button"
      className="app-browser-pages-toggle no-drag"
      tooltip={label}
      ariaLabel={label}
      aria-pressed={managerOpen}
      data-testid="browser-pages-toggle"
      onClick={openManager}
    >
      <span className="app-browser-pages-toggle-icon" aria-hidden>
        <IconBrowser size={15} />
      </span>
      {pages.length > 0 ? (
        <span className="app-browser-pages-toggle-count" aria-hidden>
          {pages.length}
        </span>
      ) : null}
      {audioActive ? (
        <span className="app-browser-pages-toggle-audio" aria-hidden />
      ) : null}
    </TooltipButton>
  );
}

/** The manager surface, mounted only while it is on screen. */
export function BrowserPagesManager() {
  const open = useAppStore((state) => state.browserManagerOpen);
  if (!open) return null;
  return portalToBody(<BrowserPagesDialog />);
}

function BrowserPagesDialog() {
  const { t } = useTranslation();
  const pages = useAppStore((state) => state.browserPages);
  const sessions = useAppStore((state) => state.sessions);
  const close = useAppStore((state) => state.closeBrowserManager);
  const viewPage = useAppStore((state) => state.viewBrowserPage);
  const toggleAudio = useAppStore((state) => state.toggleBrowserPageAudio);
  const closePage = useAppStore((state) => state.closeBrowserPage);
  useBlockingOverlay();

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [close]);

  return (
    <OverlayBackdrop className="overlay browser-pages-overlay" onClick={close}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="browser-pages-title"
        className="dialog browser-pages-manager"
        data-testid="browser-pages-manager"
      >
        <header className="browser-pages-manager-header">
          <div className="browser-pages-manager-heading">
            <h2 className="browser-pages-manager-title" id="browser-pages-title">
              {t("panel.browser.title")}
            </h2>
            <span className="browser-pages-manager-count">
              {t("panel.browser.pages", { count: pages.length })}
            </span>
          </div>
          <TooltipButton
            type="button"
            className="browser-pages-manager-close"
            tooltip={t("panel.browser.closeManager")}
            ariaLabel={t("panel.browser.closeManager")}
            data-action="dismiss"
            onClick={close}
          >
            <IconClose size={14} />
          </TooltipButton>
        </header>
        {pages.length === 0 ? (
          <p className="browser-pages-manager-empty">
            {t("panel.browser.empty")}{" "}
            <span className="browser-pages-manager-empty-hint">
              {t("panel.browser.emptyHint")}
            </span>
          </p>
        ) : (
          <ul className="browser-pages-list">
            {pages.map((page) => {
              const owner = browserPageOwnerLabel(
                page,
                sessions,
                t("panel.browser.unknownOwner"),
              );
              const caption = page.title?.trim() || browserTabLabel(page.url);
              return (
                <li
                  key={page.pageId}
                  className="browser-pages-row"
                  data-page-id={page.pageId}
                >
                  <div className="browser-pages-row-copy">
                    <span className="browser-pages-row-title">{caption}</span>
                    <span className="browser-pages-row-url">{page.url}</span>
                    <span className="browser-pages-row-owner">
                      {t("panel.browser.owner")}: {owner}
                    </span>
                  </div>
                  {page.audioPlaying ? (
                    <span className="browser-pages-row-audio">
                      {t("panel.browser.playing")}
                    </span>
                  ) : null}
                  <div className="browser-pages-row-actions">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="browser-pages-action"
                      data-action="view"
                      onClick={() => {
                        void viewPage(page.pageId);
                      }}
                    >
                      {t("panel.browser.view")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="browser-pages-action"
                      data-action="mute"
                      aria-pressed={page.muted}
                      onClick={() => {
                        void toggleAudio(page.pageId);
                      }}
                    >
                      <IconVolume size={13} />
                      {page.muted
                        ? t("panel.browser.unmute")
                        : t("panel.browser.mute")}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      className="browser-pages-action"
                      data-action="close"
                      onClick={() => {
                        void closePage(page.pageId);
                      }}
                    >
                      {t("panel.browser.close")}
                    </Button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </OverlayBackdrop>
  );
}
