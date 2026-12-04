/**
 * macOS runtime evidence for the native Close Window menu role.
 *
 * The production `application-menu` module is bundled and installed into an
 * isolated Electron process with a temporary profile. The script then:
 *   1. asserts the File menu carries the native `close` role and that its
 *      runtime key equivalent is Cmd+W,
 *   2. closes the focused window through the native selector the role
 *      dispatches to, and asserts the window is destroyed while the process
 *      stays alive,
 *   3. clicks the window-toggle item and asserts it dispatches
 *      `toggleMainWindow` without destroying the window.
 *
 * This is close-role evidence, not a physical key injection: synthesizing a
 * real Cmd+W key event needs OS accessibility permissions, so
 * `physical Cmd+W injection` is NOT RUN here. It never touches a running user
 * instance and needs no renderer build.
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
  console.log("SKIP: the native close role is macOS-only");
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

  const toggleLabel = catalogs[resolveLocale("en")].menu.toggleWindow;
  await writeFile(
    join(temp, "runner.cjs"),
    `
const { app, BrowserWindow, Menu } = require("electron");
app.setPath("userData", ${JSON.stringify(join(temp, "profile"))});
// A real app keeps the process alive after its last window closes; assert the
// close role does not turn into a process exit.
app.on("window-all-closed", () => {});
const { installApplicationMenu } = require("./menu.cjs");
const native = [];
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
    const closeItems = findAll(menu.items, (item) => item.role === "close");
    if (closeItems.length !== 1) throw new Error("expected one close role, got " + closeItems.length);
    const closeItem = closeItems[0];
    const toggleItems = findAll(menu.items, (item) => item.label === ${JSON.stringify(toggleLabel)});
    if (toggleItems.length !== 1) throw new Error("expected one toggle item, got " + toggleItems.length);
    const toggleItem = toggleItems[0];

    // Electron resolves a role's default accelerator at menu build time. Fail
    // rather than skip when it is unavailable: this script is the only
    // runtime evidence that the role owns Cmd+W.
    const closeAccelerator = closeItem.accelerator;
    if (!closeAccelerator) {
      throw new Error("close role has no runtime accelerator; cannot prove Cmd+W");
    }
    if (!/^(CommandOrControl|Command|Cmd)\\+W$/.test(closeAccelerator)) {
      throw new Error("close role does not resolve to Cmd+W: " + closeAccelerator);
    }

    const win = new BrowserWindow({ show: true, width: 320, height: 240 });
    await wait(300);
    win.focus();
    await wait(300);

    // The native selector is what Cmd+W dispatches to for the close role. If
    // the window survives it, the suite fails: there is no click fallback.
    Menu.sendActionToFirstResponder("performClose:");
    await wait(500);
    if (!win.isDestroyed()) {
      throw new Error("performClose: did not destroy the window");
    }
    if (native.length !== 0) throw new Error("close role dispatched a native action: " + native.join(","));

    const second = new BrowserWindow({ show: true, width: 320, height: 240 });
    await wait(300);
    toggleItem.click(undefined, second, second.webContents);
    await wait(200);
    if (second.isDestroyed()) throw new Error("window toggle destroyed the window");
    if (native.join(",") !== "toggleMainWindow") throw new Error("toggle did not dispatch toggleMainWindow: " + native.join(","));

    console.log("PASS: close role (runtime accelerator " + closeAccelerator +
      ") destroyed the focused window via performClose:, process alive; " +
      "toggle dispatched toggleMainWindow without closing. " +
      "physical Cmd+W injection NOT RUN (needs OS accessibility permission).");
    second.destroy();
    app.exit(0);
  } catch (error) {
    console.error(error);
    app.exit(1);
  }
});`,
  );

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(
    resolveElectronBinary(root).electronBinary,
    [join(temp, "runner.cjs")],
    { env, stdio: "inherit" },
  );
  const timeout = setTimeout(() => child.kill(), 60_000);
  const code = await new Promise((resolve, reject) => {
    child.on("exit", resolve);
    child.on("error", reject);
  });
  clearTimeout(timeout);
  assert.equal(code, 0, "macOS close-role runtime regression");
} finally {
  await rm(temp, { recursive: true, force: true });
}
