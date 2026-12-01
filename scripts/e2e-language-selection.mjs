#!/usr/bin/env node
/**
 * Targeted E2E for the shipped shell language path.
 *
 * Runs the production language row, the production settings save path, the
 * production i18n bootstrap and the production locale registry in isolated
 * Electron with a temporary profile. The preload/host boundary is the only
 * stubbed collaborator: it echoes settings writes and reports a Traditional
 * Chinese OS locale. No network, no user application, no host binary.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const temp = await mkdtemp(join(root, "apps/desktop/.language-selection-e2e-"));
try {
  await build({
    entryPoints: [join(root, "scripts/e2e/language-selection.jsx")],
    outfile: join(temp, "renderer.js"),
    bundle: true,
    platform: "browser",
    format: "esm",
    jsx: "automatic",
    loader: { ".css": "css" },
    define: { "process.env.NODE_ENV": '"production"' },
    alias: {
      "@pi-desktop/i18n": join(root, "packages/i18n/src"),
      "@pi-desktop/shared": join(root, "packages/shared/src"),
      react: join(root, "apps/desktop/node_modules/react"),
      "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
      i18next: join(root, "apps/desktop/node_modules/i18next"),
      "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
    },
    nodePaths: [join(root, "apps/desktop/node_modules")],
  });
  await writeFile(
    join(temp, "index.html"),
    '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><link rel="stylesheet" href="renderer.css"></head><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>',
  );
  await writeFile(
    join(temp, "main.cjs"),
    `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1000, height: 720,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("LANGUAGE_EVIDENCE " + JSON.stringify(await win.webContents.executeJavaScript("window.languageProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});`,
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      output += chunk;
    });
  }
  const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timer);
  }
  assert.equal(code, 0, output.slice(-8000));
  const line = output.split(/\r?\n/).find((item) => item.startsWith("LANGUAGE_EVIDENCE "));
  assert.ok(line, output.slice(-8000));
  const evidence = JSON.parse(line.slice("LANGUAGE_EVIDENCE ".length));
  assert.deepEqual(evidence.failures, []);
  assert.equal(evidence.passed, true, JSON.stringify(evidence));
  console.log(`language E2E: ${JSON.stringify(evidence)}`);
} finally {
  await rm(temp, { recursive: true, force: true });
}
