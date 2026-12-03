/**
 * Live browser-pages entry: real shell seat probe under a hidden Electron
 * window.
 *
 * The window is hidden and never always-on-top: a routine run must not cover
 * the desktop or take focus. `backgroundThrottling` stays off so hidden paint
 * frames still fire and layout can settle. The probe itself resizes the real
 * window between passes, because the fixed chrome anchors to the window.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dependencyRoot = process.env.E2E_DEPENDENCY_ROOT || root;
const require = createRequire(join(dependencyRoot, "packages/agent-runtime/package.json"));
const { electronBinary } = resolveElectronBinary(dependencyRoot);
const temp = await mkdtemp(join(tmpdir(), "pi-browser-pages-header-"));
try {
  await require("esbuild").build({
    entryPoints: [join(root, "scripts/e2e/browser-pages-header-layout.tsx")],
    outfile: join(temp, "renderer.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    loader: {
      ".woff": "empty",
      ".woff2": "empty",
      ".ttf": "empty",
      ".png": "empty",
      ".svg": "empty",
    },
    alias: {
      "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
      react: join(root, "apps/desktop/node_modules/react"),
      "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
    },
    nodePaths: [join(root, "apps/desktop/node_modules")],
  });
  await writeFile(
    join(temp, "index.html"),
    '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><link rel="stylesheet" href="renderer.css"><title>Browser pages header seat</title><body><script src="renderer.js"></script>',
  );
  await writeFile(
    join(temp, "preload.cjs"),
    `
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("probeResize", (width) => ipcRenderer.invoke("probe:resize", width));
`,
  );
  await writeFile(
    join(temp, "main.cjs"),
    `
const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.disableHardwareAcceleration();
app.whenReady().then(async () => {
  const window = new BrowserWindow({
    show: false,
    frame: false,
    width: 1280,
    height: 800,
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      preload: path.join(__dirname, "preload.cjs"),
    },
  });
  window.webContents.on("console-message", (event) => console.error(event.message));
  ipcMain.handle("probe:resize", async (event, width) => {
    window.setContentSize(width, 800);
    await new Promise((resolve) => setTimeout(resolve, 80));
    return window.getContentSize()[0];
  });
  let status = 1;
  try {
    await window.loadFile(path.join(__dirname, "index.html"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const result = await window.webContents.executeJavaScript("globalThis.browserPagesHeaderProbe()");
    status = result?.ok === true ? 0 : 1;
    console.log("BROWSER_PAGES_HEADER_PROBE " + JSON.stringify(result));
    app.exit(status);
  } catch (error) {
    console.error("BROWSER_PAGES_HEADER_PROBE " + JSON.stringify({ ok: false, error: String(error) }));
    app.exit(1);
  }
});
`,
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBinary, [join(temp, "main.cjs")], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr])
    stream.on("data", (data) => {
      output += data;
    });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 90_000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timeout);
  }
  const line = output
    .split(/\r?\n/)
    .find((entry) => entry.startsWith("BROWSER_PAGES_HEADER_PROBE "));
  assert(line, `renderer returned no result (exit=${code}): ${output.slice(-4000)}`);
  console.log(line);
  const result = JSON.parse(line.slice("BROWSER_PAGES_HEADER_PROBE ".length));
  assert.equal(code, 0, output.slice(-6000));
  assert.equal(result.ok, true);
  for (const measurement of result.checks.filter((entry) => entry.startsWith("w="))) {
    console.log(`MEASURED ${measurement}`);
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
