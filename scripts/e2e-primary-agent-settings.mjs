#!/usr/bin/env node
/**
 * Real Agent settings UI (AgentPrimaryAgentsPage + DefaultAgentRow) with only
 * the host IPC boundary as a fixture. Runs in an isolated Electron profile and
 * never attaches to the user's app, providers, network, or database.
 *
 * Fixture semantics mirror the host closely enough to catch the audited defects:
 * - catalog: `projectPath: null` means "global only"; a missing key falls back to
 *   the active project, so a regression that omits the project retargets the list;
 * - update/remove: an omitted scope writes the global record, so a regression
 *   retargets the write and the probe's record assertions fail;
 * - traps: a delayed read, a null update answer, and a `ok:false` remove answer.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktop = join(root, "apps/desktop");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = require("esbuild");
const interactive = process.argv.includes("--interactive");
const cache = join(root, ".cache/primary-agent-settings");
await mkdir(cache, { recursive: true });
const temp = await mkdtemp(join(cache, "run-"));

await build({
  entryPoints: [join(root, "scripts/e2e/primary-agent-settings.tsx")],
  outfile: join(temp, "renderer.js"),
  bundle: true,
  platform: "browser",
  format: "esm",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  alias: {
    "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
    react: join(desktop, "node_modules/react"),
    "react-dom": join(desktop, "node_modules/react-dom"),
  },
  nodePaths: [join(desktop, "node_modules")],
});

const stylePartials = [
  "tokens",
  "base",
  "ui-kit",
  "overlays",
  "settings",
  "extensions",
  "projects",
];
await writeFile(
  join(temp, "styles.css"),
  (
    await Promise.all(
      stylePartials.map((name) =>
        readFile(join(root, `apps/desktop/src/styles/${name}.css`), "utf8"),
      ),
    )
  )
    .join("\n")
    .replace(/@theme(?: inline)?/g, ":root") +
    `
  body { margin: 0; background: #f7f7f7; }
  .fixture-page { padding: 96px 48px 30px; height: 100vh; overflow: auto; display: grid; gap: 32px; }
  .fixture-controls { position: fixed; z-index: 2147483647; inset: 0 0 auto;
    display: flex; align-items: center; gap: 18px; padding: 14px 24px;
    background: #171717; color: white; font: 13px system-ui; }
  .fixture-controls small { margin-left: auto; color: #ccc; }
`,
);

await writeFile(
  join(temp, "index.html"),
  `<!doctype html><html lang="en"><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:">
<link rel="stylesheet" href="styles.css"><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>`,
);

await writeFile(
  join(temp, "preload.cjs"),
  `const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('piDesktop', {
  invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
});`,
);

await writeFile(
  join(temp, "main.cjs"),
  `const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs');

app.setPath('userData', path.join(__dirname, 'profile'));
app.setPath('crashDumps', path.join(__dirname, 'crashes'));
app.disableHardwareAcceleration();

const ACTIVE_PROJECT = '/fixture/project-a';
const BUILTIN = {
  id: 'agent',
  name: 'Agent',
  scope: 'builtin',
  description: 'Built-in general agent.',
  prompt: 'You are the general agent.',
};
let records = {
  global: [
    { id: 'reviewer', name: 'Global reviewer', scope: 'global', description: 'Global description', prompt: 'Global prompt' },
    { id: 'planner', name: 'Global planner', scope: 'global', description: 'Global planning', prompt: 'Global plan prompt' },
  ],
  projects: {
    '/fixture/project-a': [
      { id: 'reviewer', name: 'Project reviewer', scope: 'project', description: 'Project description', prompt: 'Project prompt' },
    ],
    '/fixture/project-b': [],
  },
};
const traps = { readDelay: {}, updateNullFor: null, removeOk: true };
const requests = { catalog: [], create: [], update: [], read: [], remove: [], reveal: [] };
const hasKey = (payload, key) => Object.prototype.hasOwnProperty.call(payload, key);

const merged = (projectPath) => {
  const projectRows = records.projects[projectPath] || [];
  const shadowed = new Set(projectRows.map((agent) => agent.id));
  return [BUILTIN, ...records.global.filter((agent) => !shadowed.has(agent.id)), ...projectRows];
};

// Host-style scope resolution: an explicit null asks for the global level, a
// string names a project, and an omitted key falls back to the active project.
const readTarget = (payload) => {
  if (hasKey(payload, 'projectPath')) {
    if (payload.projectPath === null) return { scope: 'global', projectPath: null };
    if (typeof payload.projectPath === 'string' && payload.projectPath) {
      return { scope: 'project', projectPath: payload.projectPath };
    }
  }
  return { scope: 'project', projectPath: ACTIVE_PROJECT };
};

const listFor = (scope, projectPath) =>
  scope === 'global' ? records.global : records.projects[projectPath] || [];

// The stored record decides where a write lands. A missing scope keeps the
// global record so a regression that drops it corrupts the wrong file.
const writeTarget = (payload) => {
  if (payload.scope === 'project') {
    return { scope: 'project', projectPath: payload.projectPath || ACTIVE_PROJECT };
  }
  return { scope: 'global', projectPath: null };
};

const clone = (value) => JSON.parse(JSON.stringify(value));

ipcMain.handle('pi-desktop/primaryAgent/catalog', (_event, payload) => {
  const request = payload || {};
  requests.catalog.push(clone(request));
  if (hasKey(request, 'projectPath') && request.projectPath === null) {
    return { ok: true, data: { agents: [BUILTIN, ...records.global], diagnostics: [], projectPath: null } };
  }
  const target = readTarget(request);
  return {
    ok: true,
    data: { agents: merged(target.projectPath), diagnostics: [], projectPath: target.projectPath },
  };
});

ipcMain.handle('pi-desktop/primaryAgent/read', async (_event, payload) => {
  const request = payload || {};
  requests.read.push(clone(request));
  const target = readTarget(request);
  const delay = traps.readDelay[target.scope + ':' + request.id] || 0;
  if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
  const agent = listFor(target.scope, target.projectPath).find((entry) => entry.id === request.id);
  return { ok: true, data: { agent: agent ? clone(agent) : null, body: agent ? agent.prompt : undefined } };
});

ipcMain.handle('pi-desktop/primaryAgent/create', (_event, payload) => {
  const request = payload || {};
  requests.create.push(clone(request));
  const target = writeTarget(request);
  const list = listFor(target.scope, target.projectPath);
  const name = String(request.name || '').trim();
  const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-') || 'agent';
  if (list.some((entry) => entry.id === id || entry.name === name)) {
    return { ok: false, error: { code: 'PRIMARY_AGENT_INVALID', message: 'an agent with that name already exists' } };
  }
  const record = { id, name, scope: target.scope, description: request.description || '', prompt: request.prompt || '' };
  list.push(record);
  return { ok: true, data: { agent: clone(record) } };
});

ipcMain.handle('pi-desktop/primaryAgent/update', (_event, payload) => {
  const request = payload || {};
  requests.update.push(clone(request));
  if (traps.updateNullFor && request.id === traps.updateNullFor) {
    return { ok: true, data: { agent: null } };
  }
  const target = writeTarget(request);
  const record = listFor(target.scope, target.projectPath).find((entry) => entry.id === request.id);
  if (!record) return { ok: true, data: { agent: null } };
  if (typeof request.name === 'string') record.name = request.name;
  if (typeof request.description === 'string') record.description = request.description;
  if (typeof request.prompt === 'string') record.prompt = request.prompt;
  return { ok: true, data: { agent: clone(record) } };
});

ipcMain.handle('pi-desktop/primaryAgent/remove', (_event, payload) => {
  const request = payload || {};
  requests.remove.push(clone(request));
  if (traps.removeOk === false) return { ok: true, data: { ok: false } };
  const target = writeTarget(request);
  const list = listFor(target.scope, target.projectPath);
  const index = list.findIndex((entry) => entry.id === request.id);
  if (index === -1) return { ok: true, data: { ok: false } };
  list.splice(index, 1);
  return { ok: true, data: { ok: true } };
});

ipcMain.handle('pi-desktop/primaryAgent/reveal', (_event, payload) => {
  requests.reveal.push(clone(payload || {}));
  return { ok: true, data: { ok: true } };
});

ipcMain.handle('pi-desktop/project/list', () => ({
  ok: true,
  data: {
    projects: [
      { path: '/fixture/project-a', name: 'Project A', lastOpenedAt: 2, pinned: false },
      { path: '/fixture/project-b', name: 'Project B', lastOpenedAt: 1, pinned: false },
    ],
  },
}));

ipcMain.handle('fixture/state', () => ({ ok: true, data: { requests: clone(requests), records: clone(records) } }));
ipcMain.handle('fixture/trap', (_event, patch) => {
  for (const key of Object.keys(patch || {})) traps[key] = patch[key];
  return { ok: true, data: { traps: clone(traps) } };
});

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    title: 'Primary agent settings regression',
    width: 1280,
    height: 900,
    show: ${interactive},
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.webContents.on('console-message', (event) => console.error(event.message));
  try {
    await win.loadFile(path.join(__dirname, 'index.html'));
    const probe = await win.webContents.executeJavaScript('globalThis.primaryAgentSettingsProbe()');
    fs.writeFileSync(path.join(__dirname, 'result.json'), JSON.stringify(probe, null, 2));
    console.log('PRIMARY_AGENT_SETTINGS_PROBE ' + JSON.stringify(probe));
    app.exit(probe && probe.ok ? 0 : 1);
  } catch (error) {
    console.error(error && error.stack || error);
    app.exit(1);
  }
});
app.on('window-all-closed', () => app.quit());
`,
);

const electronBinary =
  process.env.PI_DESKTOP_ELECTRON_BIN ??
  resolveElectronBinary(root).electronBinary;
const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(electronBinary, [join(temp, "main.cjs")], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
for (const stream of [child.stdout, child.stderr]) {
  stream.on("data", (data) => {
    output += data;
    if (interactive) process.stdout.write(data);
  });
}
const timeout = interactive ? null : setTimeout(() => child.kill("SIGTERM"), 90_000);
const code = await new Promise((resolve, reject) => {
  child.once("error", reject);
  child.once("close", resolve);
});
if (timeout) clearTimeout(timeout);

if (interactive) {
  console.log(`PRIMARY_AGENT_SETTINGS_INTERACTIVE ${temp}`);
} else {
  const line = output
    .split(/\r?\n/)
    .find((entry) => entry.startsWith("PRIMARY_AGENT_SETTINGS_PROBE "));
  assert(line, `No probe result (exit ${code}): ${output.slice(-4000)}`);
  const result = JSON.parse(line.slice("PRIMARY_AGENT_SETTINGS_PROBE ".length));
  await writeFile(join(temp, "result.json"), JSON.stringify(result, null, 2));
  console.log(
    JSON.stringify(
      {
        ok: result.ok,
        failed: result.failed,
        checks: result.checks,
        artifacts: temp,
      },
      null,
      2,
    ),
  );
  assert.equal(result.ok, true, `Failed checks: ${(result.failed ?? []).join(", ")}\n${JSON.stringify(result.notes, null, 2)}`);
  assert.equal(code, 0, output.slice(-4000));
}
