/**
 * Behavioral coverage for the macOS Cmd+W close-chord routing.
 *
 * The shared decision module is pure, so it is imported directly: chord
 * matching per platform, the tab-vs-window decision (panel open, DOM
 * focus, guest identity match/mismatch including page-bound browser
 * tabs, no/last active tab), and the DOM landmark check. Wiring
 * assertions then pin the main-process
 * surfaces that report the chord and the no-listener fallback.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { register } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const {
  decideCloseShortcutAction,
  guestCloseSource,
  isDomFocusInWorkPanel,
  isMacCloseShortcut,
} = await import("../../../packages/shared/src/close-shortcut.ts");
const { browserPluginTab } = await import("../src/lib/work-panel-tabs.ts");

const cmdW = { type: "keyDown", code: "KeyW", meta: true };

test("only an unmodified Cmd+W keydown on macOS matches", () => {
  assert.equal(isMacCloseShortcut(cmdW, "darwin"), true);
  assert.equal(isMacCloseShortcut(cmdW, "win32"), false);
  assert.equal(isMacCloseShortcut(cmdW, "linux"), false);
  assert.equal(isMacCloseShortcut({ ...cmdW, type: "keyUp" }, "darwin"), false);
  assert.equal(isMacCloseShortcut({ ...cmdW, code: "KeyQ" }, "darwin"), false);
  assert.equal(isMacCloseShortcut({ ...cmdW, meta: false }, "darwin"), false);
  assert.equal(isMacCloseShortcut({ ...cmdW, shift: true }, "darwin"), false);
  assert.equal(isMacCloseShortcut({ ...cmdW, control: true }, "darwin"), false);
  assert.equal(isMacCloseShortcut({ ...cmdW, alt: true }, "darwin"), false);
});

const base = {
  source: "renderer",
  domFocusInWorkPanel: true,
  hasActiveTab: true,
  workPanelOpen: true,
  activeTabId: "tab-1",
  activeTabResource: "pi.browser/browser",
  activeTabPageId: null,
  focusedTabId: null,
  focusedPageId: null,
  guestResource: null,
};

test("shell focus inside an open panel closes the active tab, outside closes the window", () => {
  assert.equal(decideCloseShortcutAction(base), "closeTab");
  assert.equal(
    decideCloseShortcutAction({ ...base, domFocusInWorkPanel: false }),
    "closeWindow",
  );
});

test("a hidden panel always closes the window", () => {
  assert.equal(
    decideCloseShortcutAction({ ...base, workPanelOpen: false }),
    "closeWindow",
  );
  assert.equal(
    decideCloseShortcutAction({
      ...base,
      source: "browserGuest",
      focusedTabId: "tab-1",
      workPanelOpen: false,
    }),
    "closeWindow",
  );
});

test("no active tab closes the window", () => {
  assert.equal(
    decideCloseShortcutAction({ ...base, hasActiveTab: false, activeTabId: null }),
    "closeWindow",
  );
});

test("closing the last tab is still closeTab (panel stays open and empty)", () => {
  // hasActiveTab describes the state before the press: the last tab is
  // active, so the decision is closeTab and never a window close. The
  // renderer then closes only that tab, mirroring the strip close button.
  assert.equal(decideCloseShortcutAction(base), "closeTab");
});

test("browser guest closes only its own active tab", () => {
  const guest = { ...base, source: "browserGuest", domFocusInWorkPanel: false };
  assert.equal(
    decideCloseShortcutAction({ ...guest, focusedTabId: "tab-1" }),
    "closeTab",
  );
  // Session-switch race: the guest's tab is no longer the active one.
  assert.equal(
    decideCloseShortcutAction({ ...guest, focusedTabId: "tab-9" }),
    "closeWindow",
  );
  assert.equal(
    decideCloseShortcutAction({ ...guest, focusedTabId: null }),
    "closeWindow",
  );
});

test("browser guest closes a page-bound tab by strict page identity", () => {
  // The page list's View action creates the tab through the real factory:
  // its WorkPanel id derives from the host page id (`...:page-<pageId>`)
  // and `pageId` carries that identity, while the host page keeps the tab
  // id it was created under (`viewPage` records only the selection). So
  // `focusedTabId` alone mismatches the active tab id by construction.
  const hostPageId = JSON.stringify(["session-1", "host-tab-1"]);
  const pageTab = browserPluginTab("https://example.com/", hostPageId, "Example");
  assert.equal(pageTab.id, `plugin:pi.browser/browser:page-${hostPageId}`);
  assert.equal(pageTab.pageId, hostPageId);
  assert.equal(pageTab.resource, "pi.browser/browser");
  const guest = {
    ...base,
    source: "browserGuest",
    domFocusInWorkPanel: false,
    activeTabId: pageTab.id,
    activeTabPageId: pageTab.pageId,
  };
  // The guest reports its host page's original tab id (mismatch) plus the
  // strict page identity: only the page identity may close this tab.
  assert.equal(
    decideCloseShortcutAction({
      ...guest,
      focusedTabId: "host-tab-1",
      focusedPageId: hostPageId,
    }),
    "closeTab",
  );
  // Another page's identity (session-switch race) keeps close-window,
  // exactly like a tab-id mismatch — never an unconditional guest close.
  assert.equal(
    decideCloseShortcutAction({
      ...guest,
      focusedTabId: "host-tab-1",
      focusedPageId: JSON.stringify(["session-1", "host-tab-9"]),
    }),
    "closeWindow",
  );
  assert.equal(
    decideCloseShortcutAction({ ...guest, focusedTabId: "host-tab-1", focusedPageId: null }),
    "closeWindow",
  );
  // Reverse conflict: the tab id matches the active page-bound tab but
  // the page id names a different page. Page identity is authoritative
  // for page-bound tabs, so the tab-id match must not close this tab —
  // the two identities describe different tabs, and tab-id matching is
  // only for session-bound tabs (covered above, activeTabPageId null).
  assert.equal(
    decideCloseShortcutAction({
      ...guest,
      focusedTabId: pageTab.id,
      focusedPageId: JSON.stringify(["session-1", "host-tab-9"]),
    }),
    "closeWindow",
  );
  assert.equal(
    decideCloseShortcutAction({ ...guest, focusedTabId: pageTab.id, focusedPageId: null }),
    "closeWindow",
  );
});

test("plugin guest closes only the tab presenting its view", () => {
  const guest = {
    ...base,
    source: "pluginGuest",
    domFocusInWorkPanel: false,
    activeTabResource: "acme.panel/main",
  };
  assert.equal(
    decideCloseShortcutAction({ ...guest, guestResource: "acme.panel/main" }),
    "closeTab",
  );
  assert.equal(
    decideCloseShortcutAction({ ...guest, guestResource: "other.view/x" }),
    "closeWindow",
  );
  assert.equal(
    decideCloseShortcutAction({ ...guest, guestResource: null }),
    "closeWindow",
  );
});

test("other guest focus keeps the close-window meaning", () => {
  assert.equal(
    decideCloseShortcutAction({ ...base, source: "otherGuest" }),
    "closeWindow",
  );
  assert.equal(guestCloseSource("browserGuest", true), "browserGuest");
  assert.equal(guestCloseSource("browserGuest", false), "otherGuest");
  assert.equal(guestCloseSource("pluginGuest", true), "pluginGuest");
  assert.equal(guestCloseSource("pluginGuest", false), "otherGuest");
});

test("DOM focus is judged by the work-panel landmark", () => {
  const panel = { closest: (sel) => (sel.includes("work-panel") ? {} : null) };
  const shell = { closest: () => null };
  assert.equal(isDomFocusInWorkPanel({ activeElement: panel }), true);
  assert.equal(isDomFocusInWorkPanel({ activeElement: shell }), false);
  assert.equal(isDomFocusInWorkPanel({ activeElement: null }), false);
  assert.equal(isDomFocusInWorkPanel({}), false);
});

test("main-process surfaces report the chord and never swallow it without a listener", () => {
  const root = join(here, "..", "electron/main");
  const lifecycle = readFileSync(join(root, "bootstrap/app-lifecycle.ts"), "utf8");
  // No ready shell listener: the chord falls back to a direct window close.
  assert.match(lifecycle, /rendererReady/);
  assert.match(lifecycle, /focusedTabId: details\?\.focusedTabId/);
  assert.match(lifecycle, /focusedPageId: details\?\.focusedPageId/);
  const browserHost = readFileSync(join(root, "browser-host.ts"), "utf8");
  assert.match(browserHost, /focusedTabId: page\.tabId/);
  assert.match(browserHost, /focusedPageId: page\.key/);
  const pluginHost = readFileSync(join(root, "plugin-view-host.ts"), "utf8");
  assert.match(pluginHost, /guestResource: key/);
});
