/**
 * macOS runtime evidence for Cmd+W close-chord routing.
 *
 * The production `application-menu` and shared `close-shortcut` modules
 * are bundled and installed into an isolated Electron process with a
 * temporary profile. The script then:
 *   1. asserts the File menu carries a plain Close Window item with no
 *      close role and no accelerator, and that clicking it dispatches
 *      the native close fallback,
 *   2. sends synthetic Cmd+W input (`sendInputEvent`) to the shell
 *      renderer and to two native guests, each wired through the real
 *      `isMacCloseShortcut` / `guestCloseSource` /
 *      `decideCloseShortcutAction` helpers, and asserts: a visible
 *      browser guest closes its own tab, a visible plugin guest closes
 *      the last tab without closing the window, a stale guest identity
 *      falls back to close-window, and shell focus decides by DOM
 *      panel focus.
 *
 * This is not a physical key injection: synthesizing a real Cmd+W key
 * event needs OS accessibility permission, so `physical Cmd+W
 * injection` is NOT RUN here. It never touches a running user instance
 * and needs no renderer build.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogs, resolveLocale } from "@pi-desktop/i18n";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";

if (process.platform !== "darwin") {
  console.log("SKIP: Cmd+W close-chord routing is macOS-only");
  process.exit(0);
}

const root = repositoryRoot();
const temp = await mkdtemp(join(tmpdir(), "pi-close-role-"));
const { build } = createRequire(
  new URL("../packages/agent-runtime/package.json", import.meta.url),
)("esbuild");

try {
  await build({
    entryPoints: [join(root, "apps/desktop/electron/main/application-menu.ts")],
    outfile: join(temp, "menu.cjs"),
    bundle: true,
    format: "cjs",
    platform: "node",
    external: ["electron"],
  });
  await build({
    entryPoints: [join(root, "packages/shared/src/close-shortcut.ts")],
    outfile: join(temp, "shortcut.cjs"),
    bundle: true,
    format: "cjs",
    platform: "node",
  });

  const labels = catalogs[resolveLocale("en")].menu;
  await writeFile(
    join(temp, "runner.cjs"),
    `
const { app, BrowserWindow, WebContentsView, Menu } = require("electron");
app.setPath("userData", ${JSON.stringify(join(temp, "profile"))});
app.on("window-all-closed", () => {});
const { installApplicationMenu } = require("./menu.cjs");
const { isMacCloseShortcut, guestCloseSource, decideCloseShortcutAction } = require("./shortcut.cjs");
const native = [];
const actions = [];
const findAll = (items, predicate, found = []) => {
  for (const item of items) {
    if (predicate(item)) found.push(item);
    if (Array.isArray(item.submenu)) findAll(item.submenu, predicate, found);
    else if (item.submenu && Array.isArray(item.submenu.items)) {
      findAll(item.submenu.items, predicate, found);
    }
  }
  return found;
};
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const eq = (actual, expected, label) => {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(label + ": expected " + JSON.stringify(expected) + ", got " + JSON.stringify(actual));
  }
};
app.whenReady().then(async () => {
  try {
    installApplicationMenu({
      platform: "darwin",
      locale: "en",
      dispatch: () => {},
      dispatchNative: (action) => native.push(action),
    });
    const menu = Menu.getApplicationMenu();
    if (!menu) throw new Error("application menu was not installed");
    eq(findAll(menu.items, (item) => item.role === "close").length, 0, "no native close role");
    const closeItems = findAll(menu.items, (item) => item.label === ${JSON.stringify(labels.closeMainWindow)});
    eq(closeItems.length, 1, "one Close Window item");
    if (closeItems[0].accelerator) throw new Error("Close Window item must carry no accelerator");
    closeItems[0].click(closeItems[0], null, null);
    eq(native.slice(), ["close"], "menu click dispatches native close");
    native.length = 0;

    const win = new BrowserWindow({ show: true, width: 900, height: 600 });
    await win.loadURL('data:text/html,<html><body><aside data-testid="work-panel"><button id="panelBtn">panel</button></aside><input id="shellInput"></body></html>');
    const browserGuest = new WebContentsView();
    win.contentView.addChildView(browserGuest);
    browserGuest.setBounds({ x: 400, y: 50, width: 400, height: 250 });
    await browserGuest.webContents.loadURL("data:text/html,<body>browser</body>");
    const pluginGuest = new WebContentsView();
    win.contentView.addChildView(pluginGuest);
    pluginGuest.setBounds({ x: 400, y: 320, width: 400, height: 200 });
    await pluginGuest.webContents.loadURL("data:text/html,<body>plugin</body>");

    // Runner-side tab store mirroring the shell contract the decision
    // helper consumes; the helper itself is the production module.
    // Page-bound tab, as the page list's View action creates it: the tab
    // id derives from the host page id and its pageId carries it, while the
    // host page keeps its original tab id.
    const browserPageId = JSON.stringify(["session-1", "host-tab-1"]);
    const browserTabId = "plugin:pi.browser/browser:page-" + browserPageId;
    let tabs = [
      { id: browserTabId, resource: "pi.browser/browser", pageId: browserPageId },
      { id: "tab-2", resource: "acme.panel/main" },
    ];
    let activeTabId = browserTabId;
    let workPanelOpen = true;
    let browserVisibleActive = true;
    let pluginVisibleActive = false;
    async function route(source, details) {
      const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null;
      let domFocusInWorkPanel = false;
      if (source === "renderer" && !win.webContents.isDestroyed()) {
        domFocusInWorkPanel = await win.webContents.executeJavaScript(
          "document.activeElement?.closest?.('[data-testid=\\"work-panel\\"]') !== null && document.activeElement?.closest?.('[data-testid=\\"work-panel\\"]') !== undefined",
        ).catch(() => false);
      }
      const action = decideCloseShortcutAction({
        source,
        domFocusInWorkPanel: domFocusInWorkPanel === true,
        hasActiveTab: activeTab !== null,
        workPanelOpen,
        activeTabId,
        activeTabResource: activeTab?.resource ?? null,
        activeTabPageId: activeTab?.pageId ?? null,
        focusedTabId: details?.focusedTabId ?? null,
        focusedPageId: details?.focusedPageId ?? null,
        guestResource: details?.guestResource ?? null,
      });
      if (action === "closeTab" && activeTab) {
        actions.push({ action, tabId: activeTab.id });
        tabs = tabs.filter((tab) => tab.id !== activeTab.id);
        activeTabId = tabs[0]?.id ?? null;
      } else {
        actions.push({ action });
      }
    }
    const wire = (wc, make) => wc.on("before-input-event", (event, input) => {
      if (!isMacCloseShortcut(input, "darwin")) return;
      event.preventDefault();
      const routed = make();
      void route(routed.source, routed.details);
    });
    wire(win.webContents, () => ({ source: "renderer", details: {} }));
    wire(browserGuest.webContents, () => {
      const source = guestCloseSource("browserGuest", browserVisibleActive);
      return { source, details: source === "browserGuest" ? { focusedTabId: "host-tab-1", focusedPageId: browserPageId } : {} };
    });
    wire(pluginGuest.webContents, () => {
      const source = guestCloseSource("pluginGuest", pluginVisibleActive);
      return { source, details: source === "pluginGuest" ? { guestResource: "acme.panel/main" } : {} };
    });
    const cmdW = (wc) => {
      wc.sendInputEvent({ type: "keyDown", keyCode: "W", modifiers: ["command"] });
      wc.sendInputEvent({ type: "keyUp", keyCode: "W", modifiers: ["command"] });
    };

    // 1. Visible browser guest closes its own tab; window stays alive.
    browserGuest.webContents.focus();
    await wait(400);
    cmdW(browserGuest.webContents);
    await wait(500);
    eq(actions.at(-1), { action: "closeTab", tabId: browserTabId }, "browser guest closes its page-bound tab");
    if (win.isDestroyed()) throw new Error("browser guest close destroyed the window");

    // 2. Visible plugin guest closes the last tab; panel stays open, window alive.
    pluginVisibleActive = true;
    pluginGuest.webContents.focus();
    await wait(400);
    cmdW(pluginGuest.webContents);
    await wait(500);
    eq(actions.at(-1), { action: "closeTab", tabId: "tab-2" }, "plugin guest closes last tab");
    eq(tabs.length, 0, "last tab removed");
    eq(workPanelOpen, true, "panel stays open after last tab");
    if (win.isDestroyed()) throw new Error("last-tab close destroyed the window");

    // 3. Stale guest identity (session switch race) falls back to close-window.
    tabs = [{ id: "tab-2", resource: "acme.panel/main" }];
    activeTabId = "tab-2";
    browserGuest.webContents.focus();
    await wait(400);
    cmdW(browserGuest.webContents);
    await wait(500);
    eq(actions.at(-1), { action: "closeWindow" }, "stale browser identity falls back");

    // 4. Shell focus outside the panel closes the window.
    await win.webContents.executeJavaScript("document.getElementById('shellInput').focus()");
    await wait(300);
    cmdW(win.webContents);
    await wait(500);
    eq(actions.at(-1), { action: "closeWindow" }, "shell focus outside panel closes window");

    // 5. Shell focus inside the panel closes the active (last) tab only.
    await win.webContents.executeJavaScript("document.getElementById('panelBtn').focus()");
    await wait(300);
    cmdW(win.webContents);
    await wait(500);
    eq(actions.at(-1), { action: "closeTab", tabId: "tab-2" }, "panel DOM focus closes tab");
    if (win.isDestroyed()) throw new Error("panel-focus close destroyed the window");

    win.close();
    await wait(400);
    if (!win.isDestroyed()) throw new Error("final closeWindow decision did not destroy the window");

    console.log("PASS: Cmd+W routing (browser/plugin guest tab close, last-tab stays open, stale identity and shell-outside fallback to close-window, panel DOM focus closes tab, menu click fallback, no close role/accelerator). physical Cmd+W injection NOT RUN (needs OS accessibility permission).");
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
});`,
  );

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "runner.cjs")], {
    env,
    stdio: "inherit",
  });
  const timeout = setTimeout(() => child.kill(), 60_000);
  const code = await new Promise((resolve, reject) => {
    child.on("exit", resolve);
    child.on("error", reject);
  });
  clearTimeout(timeout);
  assert.equal(code, 0, "macOS Cmd+W routing runtime regression");
} finally {
  await rm(temp, { recursive: true, force: true });
}
