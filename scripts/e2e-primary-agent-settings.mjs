#!/usr/bin/env node
/**
 * Real Agent settings UI (AgentAgentsPage + DefaultAgentRow +
 * ComposerAgentPicker, ADR 0354) with only the host IPC boundary as a fixture.
 * The fixture registers ONLY the unified pi-desktop/agent/* channels the
 * current renderer calls (catalog/list/read/create/update/remove/
 * setEnabled/resetEnabled/transfer/reveal/organization); the deleted
 * legacy primary/subagent channels must not be faked here, so a missing
 * production handler fails loudly instead of being masked. Runs in an
 * isolated Electron profile and never attaches to the user's app, providers,
 * network, or database.
 *
 * Fixture semantics mirror the final host contract:
 * - the frontmatter `id` is the only identity; `name` is optional, and a write
 *   only carries it when the editor received a real user edit;
 * - update requests address the current document with `targetId` and carry the
 *   desired `id` separately, leaving the file path untouched;
 * - catalog lists disabled definitions for Settings but applies the shared
 *   active filter to pickers; a project context resolves global enablement from
 *   stored overrides;
 * - traps cover delayed reads, null records, refused removals, host-side
 *   duplicate rejection, and a failed toggle that must roll back locally.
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
  on: () => () => undefined,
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
const PROJECT_B = '/fixture/project-b';
const BUILTIN = {
  id: 'default',
  name: 'Default',
  scope: 'builtin',
  description: 'Built-in general agent.',
  prompt: 'You are the general agent.',
  tools: '*',
};
let records = {
  global: [
    {
      id: 'code-reviewer',
      scope: 'global',
      tools: ['Read', 'Grep'],
      model: { providerId: 'fixture', modelId: 'reviewer' },
      description: 'Global reviewer',
      prompt: 'Global reviewer body',
      source: { scope: 'global', path: '/fixture/global/code-reviewer.md' },
    },
    {
      id: 'planner',
      name: 'Global planner',
      scope: 'global',
      tools: [],
      description: 'Global planning',
      prompt: 'Global plan body',
      source: { scope: 'global', path: '/fixture/global/planner.md' },
    },
    {
      id: 'disabled-agent',
      name: 'Disabled agent',
      scope: 'global',
      tools: '*',
      enabled: false,
      description: 'Switched off in capability state',
      prompt: 'Disabled persona body',
      source: { scope: 'global', path: '/fixture/global/disabled-agent.md' },
    },
  ],
  projects: {
    '/fixture/project-a': [
      {
        id: 'code-reviewer',
        name: 'Project reviewer',
        scope: 'project',
        tools: ['Read', 'Grep', 'Write'],
        projectPath: '/fixture/project-a',
        description: 'Project reviewer description',
        prompt: 'Project reviewer body',
        source: { scope: 'project', path: '/fixture/project-a/.agents/agents/code-reviewer.md' },
      },
    ],
    [PROJECT_B]: [],
  },
};
let overrides = {
  '/fixture/project-a': { planner: false },
  [PROJECT_B]: {},
};
const traps = {
  readDelay: {},
  updateNullFor: null,
  removeOk: true,
  createDuplicateFor: null,
  setEnabledFailsFor: null,
};
const requests = {
  catalog: [], create: [], update: [], read: [], remove: [], reveal: [],
  setEnabled: [], resetEnabled: [], transfer: [], organizationGet: [], organizationSet: [],
};
// ADR 0354: the one global organization forest (child -> parent). The
// builtin organization is general under default; an explicitly saved
// empty map stays empty.
let organization = { parents: { general: 'default' } };
const PREF_FIELDS = ['tools', 'model', 'fallbackModels', 'thinkingLevel', 'maxTokens', 'idleTimeoutSeconds', 'maxDurationSeconds'];
const applyPrefFields = (record, request) => {
  for (const field of PREF_FIELDS) {
    if (!hasKey(request, field)) continue;
    if (request[field] === null) delete record[field];
    else record[field] = clone(request[field]);
  }
};
const skillRecords = {
  global: [
    { id: 'review-checklist', name: 'Review Checklist', scope: 'global', enabled: true,
      description: 'Global review skill', body: 'Check the diff.' },
    { id: 'disabled-skill', name: 'Disabled Skill', scope: 'global', enabled: false,
      description: 'Switched off skill', body: 'Do not run.' },
  ],
  projects: {
    [ACTIVE_PROJECT]: [
      { id: 'project-note', name: 'Project Note', scope: 'project', projectPath: ACTIVE_PROJECT,
        enabled: true, description: 'Project note skill', body: 'Note the project.' },
    ],
    [PROJECT_B]: [],
  },
};
const skillOverrides = { [ACTIVE_PROJECT]: {}, [PROJECT_B]: {} };
const skillRequests = {
  builtin: [], list: [], create: [], update: [], read: [], reveal: [],
  setEnabled: [], resetEnabled: [],
};
const hasKey = (payload, key) => Object.prototype.hasOwnProperty.call(payload, key);
const clone = (value) => JSON.parse(JSON.stringify(value));
const sourceFor = (scope, id, projectPath) => scope === 'project'
  ? { scope, path: projectPath + '/.agents/agents/' + id + '.md' }
  : { scope, path: '/fixture/global/' + id + '.md' };
const invalid = (message) => ({ ok: false, error: { code: 'AGENT_INVALID', message } });

const skillListFor = (payload) => payload.level === 'project'
  ? skillRecords.projects[payload.projectPath || ACTIVE_PROJECT] || []
  : skillRecords.global;
const skillDecorate = (record, payload) => {
  const out = clone(record);
  out.body = out.body || '';
  if (payload.level === 'global' && payload.projectPath) {
    const overrides = skillOverrides[payload.projectPath] || {};
    out.globalEnabled = record.enabled !== false;
    if (hasKey(overrides, record.id)) {
      out.enabledSource = 'override';
      out.enabled = Boolean(overrides[record.id]);
    } else {
      out.enabledSource = 'inherited';
      out.enabled = out.globalEnabled;
    }
  }
  return out;
};
const skillSlugFor = (value) => String(value || '').trim().toLocaleLowerCase()
  .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'skill';

ipcMain.handle('pi-desktop/skill/builtin/list', (_event, payload) => {
  skillRequests.builtin.push(clone(payload || {}));
  return { ok: true, data: { builtins: [] } };
});
ipcMain.handle('pi-desktop/skill/list', (_event, payload) => {
  const request = payload || {};
  skillRequests.list.push(clone(request));
  return {
    ok: true,
    data: { skills: skillListFor(request).map((record) => skillDecorate(record, request)) },
  };
});
ipcMain.handle('pi-desktop/skill/read', (_event, payload) => {
  const request = payload || {};
  skillRequests.read.push(clone(request));
  const record = skillListFor(request).find((entry) => entry.id === request.id);
  return {
    ok: true,
    data: record ? { skill: skillDecorate(record, request), body: record.body } : { skill: null },
  };
});
ipcMain.handle('pi-desktop/skill/create', (_event, payload) => {
  const request = payload || {};
  skillRequests.create.push(clone(request));
  const list = skillListFor(request);
  const id = skillSlugFor(request.name);
  const record = {
    id,
    name: request.name,
    scope: request.scope || 'global',
    enabled: request.enabled !== false,
    description: request.description || '',
    body: request.body || '',
  };
  if (request.level === 'project') {
    record.projectPath = request.projectPath || ACTIVE_PROJECT;
    record.scope = 'project';
  }
  list.push(record);
  return { ok: true, data: { skill: skillDecorate(record, request) } };
});
ipcMain.handle('pi-desktop/skill/update', (_event, payload) => {
  const request = payload || {};
  skillRequests.update.push(clone(request));
  const record = skillListFor(request).find((entry) => entry.id === request.id);
  if (!record) return { ok: true, data: { skill: null } };
  for (const field of ['name', 'description', 'body', 'enabled', 'scope']) {
    if (hasKey(request, field)) record[field] = request[field];
  }
  return { ok: true, data: { skill: skillDecorate(record, request) } };
});
ipcMain.handle('pi-desktop/skill/reveal', (_event, payload) => {
  skillRequests.reveal.push(clone(payload || {}));
  return { ok: true, data: { ok: true } };
});
ipcMain.handle('pi-desktop/skill/setEnabled', (_event, payload) => {
  const request = payload || {};
  skillRequests.setEnabled.push(clone(request));
  const record = skillListFor(request).find((entry) => entry.id === request.id);
  const next = Boolean(request.enabled);
  if (request.level === 'global' && request.projectPath) {
    const overrides = skillOverrides[request.projectPath] || {};
    if (record && next === (record.enabled !== false)) delete overrides[request.id];
    else overrides[request.id] = next;
    skillOverrides[request.projectPath] = overrides;
  } else if (record) {
    record.enabled = next;
  }
  return { ok: true, data: { skill: null } };
});
ipcMain.handle('pi-desktop/skill/resetEnabled', (_event, payload) => {
  const request = payload || {};
  skillRequests.resetEnabled.push(clone(request));
  const overrides = skillOverrides[request.projectPath || ACTIVE_PROJECT] || {};
  delete overrides[request.id];
  return { ok: true, data: { skill: null } };
});

const decorate = (record, projectPath) => {
  const out = clone(record);
  if (out.scope === 'builtin') {
    out.enabled = true;
    return out;
  }
  if (out.scope === 'global' && projectPath) {
    const projectOverrides = overrides[projectPath] || {};
    out.globalEnabled = out.enabled !== false;
    if (hasKey(projectOverrides, out.id)) {
      out.enabledSource = 'override';
      out.enabled = Boolean(projectOverrides[out.id]);
    } else {
      out.enabledSource = 'inherited';
      out.enabled = out.globalEnabled;
    }
  } else if (out.scope === 'project') {
    out.enabled = out.enabled !== false;
  }
  return out;
};

const merged = (projectPath) => {
  const projectRows = records.projects[projectPath] || [];
  const shadowed = new Set(projectRows.map((agent) => agent.id));
  return [
    BUILTIN,
    ...records.global
      .filter((agent) => !shadowed.has(agent.id))
      .map((agent) => decorate(agent, projectPath)),
    ...projectRows.map((agent) => decorate(agent, projectPath)),
  ];
};

// An explicit null is global; a string names a project; an omitted key falls
// back to the active project, like the host's scope query.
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
  scope === 'global' || scope === 'builtin'
    ? records.global
    : records.projects[projectPath] || [];

const writeTarget = (payload) => payload.scope === 'project'
  ? { scope: 'project', projectPath: payload.projectPath || ACTIVE_PROJECT }
  : { scope: 'global', projectPath: null };

const effectiveEnabled = (record, level, projectPath) => {
  if (level === 'project') return record.enabled !== false;
  if (projectPath && hasKey(overrides[projectPath] || {}, record.id)) {
    return Boolean(overrides[projectPath][record.id]);
  }
  return record.enabled !== false;
};

const catalogHandler = (_event, payload) => {
  const request = payload || {};
  requests.catalog.push(clone(request));
  if (hasKey(request, 'projectPath') && request.projectPath === null) {
    return { ok: true, data: { agents: [BUILTIN, ...records.global], organization: clone(organization), diagnostics: [], projectPath: null } };
  }
  const target = readTarget(request);
  return {
    ok: true,
    data: { agents: merged(target.projectPath), organization: clone(organization), diagnostics: [], projectPath: target.projectPath },
  };
};
ipcMain.handle('pi-desktop/agent/catalog', catalogHandler);

const readHandler = async (_event, payload) => {
  const request = payload || {};
  requests.read.push(clone(request));
  const target = readTarget(request);
  const delay = traps.readDelay[target.scope + ':' + request.id] || 0;
  if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
  const agent = listFor(target.scope, target.projectPath).find((entry) => entry.id === request.id);
  return { ok: true, data: { agent: agent ? clone(agent) : null, body: agent ? agent.prompt : undefined } };
};
ipcMain.handle('pi-desktop/agent/read', readHandler);

const createHandler = (_event, payload) => {
  const request = payload || {};
  requests.create.push(clone(request));
  const target = writeTarget(request);
  const list = listFor(target.scope, target.projectPath);
  const id = String(request.id || '').trim();
  if (!id) return invalid('an id is required');
  if (traps.createDuplicateFor === id) {
    return invalid('a primary agent with id "' + id + '" already exists in this scope');
  }
  if (list.some((entry) => entry.id === id)) {
    return invalid('a primary agent with id "' + id + '" already exists in this scope');
  }
  const record = {
    id,
    scope: target.scope,
    description: typeof request.description === 'string' ? request.description : '',
    prompt: typeof request.prompt === 'string' ? request.prompt : '',
    source: sourceFor(target.scope, id, target.projectPath),
  };
  if (hasKey(request, 'name')) record.name = request.name;
  applyPrefFields(record, request);
  if (target.scope === 'project') record.projectPath = target.projectPath;
  list.push(record);
  return { ok: true, data: { agent: decorate(record, null) } };
};
ipcMain.handle('pi-desktop/agent/create', createHandler);

const updateHandler = (_event, payload) => {
  const request = payload || {};
  requests.update.push(clone(request));
  const targetId = request.targetId || request.id;
  if (traps.updateNullFor === targetId) return { ok: true, data: { agent: null } };
  const target = writeTarget(request);
  const list = listFor(target.scope, target.projectPath);
  const record = list.find((entry) => entry.id === targetId);
  if (!record) return { ok: true, data: { agent: null } };
  const desiredId = typeof request.id === 'string' && request.id.trim() ? request.id.trim() : targetId;
  if (
    traps.createDuplicateFor === desiredId &&
    desiredId !== targetId
  ) {
    return invalid('a primary agent with id "' + desiredId + '" already exists in this scope');
  }
  if (desiredId !== targetId && list.some((entry) => entry.id === desiredId)) {
    return invalid('a primary agent with id "' + desiredId + '" already exists in this scope');
  }
  record.id = desiredId;
  // Absent name keeps the raw document's state; '' explicitly clears it.
  if (hasKey(request, 'name')) {
    if (request.name === '') delete record.name;
    else record.name = request.name;
  }
  if (typeof request.description === 'string') record.description = request.description;
  if (typeof request.prompt === 'string') record.prompt = request.prompt;
  applyPrefFields(record, request);
  return { ok: true, data: { agent: decorate(record, null) } };
};
ipcMain.handle('pi-desktop/agent/update', updateHandler);

const removeHandler = (_event, payload) => {
  const request = payload || {};
  requests.remove.push(clone(request));
  if (traps.removeOk === false) return { ok: true, data: { ok: false } };
  const target = writeTarget(request);
  const list = listFor(target.scope, target.projectPath);
  const index = list.findIndex((entry) => entry.id === request.id);
  if (index === -1) return { ok: true, data: { ok: false } };
  list.splice(index, 1);
  return { ok: true, data: { ok: true } };
};
ipcMain.handle('pi-desktop/agent/remove', removeHandler);

const revealHandler = (_event, payload) => {
  const request = payload || {};
  requests.reveal.push(clone(request));
  return { ok: true, data: { ok: true } };
};

ipcMain.handle('pi-desktop/agent/reveal', revealHandler);

const setEnabledHandler = (_event, payload) => {
  const request = payload || {};
  requests.setEnabled.push(clone(request));
  const { id, enabled, level } = request;
  const projectPath = typeof request.projectPath === 'string' ? request.projectPath : null;
  if (traps.setEnabledFailsFor === id) {
    return invalid('Could not change this agent availability.');
  }
  if (level === 'global') {
    const record = records.global.find((entry) => entry.id === id);
    if (projectPath) {
      if (!overrides[projectPath]) overrides[projectPath] = {};
      const globalEnabled = record ? record.enabled !== false : true;
      if (enabled === globalEnabled) delete overrides[projectPath][id];
      else overrides[projectPath][id] = Boolean(enabled);
    } else if (record) {
      record.enabled = Boolean(enabled);
    }
  } else if (level === 'project') {
    const record = (records.projects[projectPath] || []).find((entry) => entry.id === id);
    if (record) record.enabled = Boolean(enabled);
  }
  const updated = level === 'project'
    ? (records.projects[projectPath] || []).find((entry) => entry.id === id)
    : records.global.find((entry) => entry.id === id);
  return { ok: true, data: { agent: updated ? decorate(updated, projectPath) : null } };
};
ipcMain.handle('pi-desktop/agent/setEnabled', setEnabledHandler);

const resetEnabledHandler = (_event, payload) => {
  const request = payload || {};
  requests.resetEnabled.push(clone(request));
  const projectPath = typeof request.projectPath === 'string' ? request.projectPath : null;
  if (projectPath && overrides[projectPath]) delete overrides[projectPath][request.id];
  const restored = records.global.find((entry) => entry.id === request.id);
  return { ok: true, data: { agent: restored ? decorate(restored, projectPath) : null } };
};
ipcMain.handle('pi-desktop/agent/resetEnabled', resetEnabledHandler);

const transferHandler = (_event, payload) => {
  const move = payload || {};
  requests.transfer.push(clone(move));
  const from = move.from || {};
  const to = move.to || {};
  const fromPath = typeof from.projectPath === 'string' ? from.projectPath : null;
  const toPath = typeof to.projectPath === 'string' ? to.projectPath : null;
  const fromList = listFor(from.level, fromPath);
  const toList = listFor(to.level, toPath);
  const index = fromList.findIndex((entry) => entry.id === move.id);
  if (index === -1) return invalid('This agent no longer exists.');
  if (
    toList !== fromList &&
    toList.some((entry) => entry.id === move.id)
  ) {
    return invalid('An agent with that id already exists in the destination.');
  }
  const record = fromList.splice(index, 1)[0];
  record.enabled = effectiveEnabled(record, from.level, fromPath);
  for (const project of Object.keys(overrides)) delete overrides[project][move.id];
  record.scope = to.level === 'project' ? 'project' : 'global';
  if (record.scope === 'project') record.projectPath = toPath;
  else delete record.projectPath;
  record.source = sourceFor(record.scope, record.id, toPath);
  toList.push(record);
  return { ok: true, data: { agent: decorate(record, null) } };
};
ipcMain.handle('pi-desktop/agent/transfer', transferHandler);
ipcMain.handle('pi-desktop/agent/organization/get', (_event, payload) => {
  requests.organizationGet.push(clone(payload || {}));
  return { ok: true, data: { organization: clone(organization) } };
});
ipcMain.handle('pi-desktop/agent/organization/set', (_event, payload) => {
  const request = payload || {};
  requests.organizationSet.push(clone(request));
  const next = request.organization || request;
  const parents = next && typeof next === 'object' ? next.parents : null;
  if (!parents || typeof parents !== 'object' || Array.isArray(parents)) {
    return invalid('agent organization required');
  }
  for (const [child, parent] of Object.entries(parents)) {
    if (child === parent) return invalid('agent "' + child + '" cannot be its own parent');
  }
  for (const child of Object.keys(parents)) {
    const seen = new Set();
    let current = child;
    while (current && parents[current]) {
      if (seen.has(current)) return invalid('organization cycle: ' + child);
      seen.add(current);
      current = parents[current];
    }
  }
  organization = { parents: clone(parents) };
  return { ok: true, data: { organization: clone(organization) } };
});
ipcMain.handle('pi-desktop/agent/list', (_event, payload) => {
  const request = payload || {};
  const target = readTarget(request);
  return { ok: true, data: { agents: merged(target.projectPath) } };
});

ipcMain.handle('pi-desktop/project/list', () => ({
  ok: true,
  data: {
    projects: [
      { path: '/fixture/project-a', name: 'Project A', lastOpenedAt: 2, pinned: false },
      { path: PROJECT_B, name: 'Project B', lastOpenedAt: 1, pinned: false },
    ],
  },
}));

ipcMain.handle('fixture/state', () => ({
  ok: true,
  data: {
    requests: clone(requests), records: clone(records), overrides: clone(overrides), organization: clone(organization),
    skillRequests: clone(skillRequests), skillRecords: clone(skillRecords),
    skillOverrides: clone(skillOverrides),
  },
}));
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
    console.error('PROBE_ERROR ' + (error && error.message || String(error)) +
      ' keys=' + JSON.stringify(Object.getOwnPropertyNames(error || {})) +
      ' detail=' + JSON.stringify(error, Object.getOwnPropertyNames(error || {})));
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
    if (interactive || process.env.PI_E2E_VERBOSE) process.stdout.write(data);
  });
}
const timeout = interactive ? null : setTimeout(() => child.kill("SIGTERM"), 120_000);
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
