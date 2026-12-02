#!/usr/bin/env node
/**
 * Isolated Electron layout regression for the composer primary-Agent menu.
 *
 * The fixture mounts the real ComposerAgentPicker inside a composer toolbar in
 * an offscreen window and measures the portaled surface. It never attaches to
 * the user's app, providers, or network.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktop = join(root, "apps/desktop");
const require = createRequire(join(desktop, "package.json"));
const runtimeRequire = createRequire(join(root, "packages/agent-runtime/package.json"));
const { build } = runtimeRequire("esbuild");
const vite = await import(pathToFileURL(require.resolve("vite")).href);
const { default: tailwind } = await import(pathToFileURL(require.resolve("@tailwindcss/vite")).href);

const cache = join(root, ".cache/composer-agent-layout");
await mkdir(cache, { recursive: true });
const temp = await mkdtemp(join(cache, "run-"));

const styles = await vite.build({
  configFile: false,
  root: desktop,
  logLevel: "error",
  plugins: [tailwind()],
  build: {
    write: false,
    rollupOptions: { input: join(desktop, "src/styles/globals.css") },
  },
});
const outputs = (Array.isArray(styles) ? styles : [styles]).flatMap((result) => result.output);
const css = outputs.filter((entry) => entry.type === "asset" && entry.fileName.endsWith(".css"));
assert(css.length > 0, "Production CSS was not compiled");
await writeFile(join(temp, "styles.css"), css.map((entry) => entry.source).join("\n"));

const fixtureApi = join(root, "scripts/e2e/fixtures/composer-agent-layout-api.ts");
const fixtureStore = join(root, "scripts/e2e/fixtures/composer-agent-layout-store.ts");
await build({
  entryPoints: [join(root, "scripts/e2e/composer-agent-layout.tsx")],
  outfile: join(temp, "renderer.js"),
  bundle: true,
  platform: "browser",
  format: "iife",
  jsx: "automatic",
  define: { "process.env.NODE_ENV": '"production"' },
  alias: {
    react: join(desktop, "node_modules/react"),
    "react-dom": join(desktop, "node_modules/react-dom"),
  },
  nodePaths: [join(desktop, "node_modules")],
  plugins: [
    {
      name: "composer-agent-layout-bridges",
      setup(buildApi) {
        buildApi.onResolve({ filter: /lib\/api$/ }, () => ({ path: fixtureApi }));
        buildApi.onResolve({ filter: /stores\/app-store$/ }, () => ({ path: fixtureStore }));
      },
    },
  ],
});

await writeFile(
  join(temp, "index.html"),
  `<!doctype html><html lang="en" data-theme="dark"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'none'"><link rel="stylesheet" href="styles.css"><body><script src="renderer.js"></script></body></html>`,
);

await writeFile(
  join(temp, "main.cjs"),
  [
    "const { app, BrowserWindow } = require('electron');",
    "const path = require('node:path');",
    "const fs = require('node:fs');",
    "app.setPath('userData', path.join(__dirname, 'profile'));",
    "app.setPath('crashDumps', path.join(__dirname, 'crashes'));",
    "app.disableHardwareAcceleration();",
    "const capture = async (win, name) => {",
    "  const image = await win.webContents.capturePage();",
    "  fs.writeFileSync(path.join(__dirname, name), image.toPNG());",
    "};",
    "app.whenReady().then(async () => {",
    "  const win = new BrowserWindow({ show: false, width: 1040, height: 760, webPreferences: { offscreen: true, backgroundThrottling: false, sandbox: true, contextIsolation: true, nodeIntegration: false } });",
    "  const result = { ok: false, failures: [], cases: [], interaction: {} };",
    "  const fail = (message) => result.failures.push(message);",
    "  const resize = async (width, height) => {",
    "    win.setContentSize(width, height);",
    "    await new Promise((resolve) => setTimeout(resolve, 250));",
    "    await win.webContents.executeJavaScript('globalThis.composerAgentLayoutProbe.settle()');",
    "  };",
    "  try {",
    "    await win.loadFile(path.join(__dirname, 'index.html'));",
    "    const run = (code) => win.webContents.executeJavaScript(code);",
    "    const settle = () => run('globalThis.composerAgentLayoutProbe.settle()');",
    "    const snapshot = () => run('globalThis.composerAgentLayoutProbe.snapshot()');",
    "    const point = (selector, index) => run('globalThis.composerAgentLayoutProbe.point(' + JSON.stringify(selector) + ',' + (index || 0) + ')');",
    "    const click = async (selector, index) => {",
    "      const target = await point(selector, index);",
    "      win.webContents.sendInputEvent({ type: 'mouseMove', ...target });",
    "      win.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...target });",
    "      win.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...target });",
    "      await settle();",
    "    };",
    "    const pressEscape = async () => {",
    "      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });",
    "      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });",
    "      await settle();",
    "    };",
    "    const check = (name, condition, detail) => {",
    "      result.interaction[name] = { ok: Boolean(condition), detail };",
    "      if (!condition) fail('interaction/' + name + ': ' + detail);",
    "    };",
    "",
    "    result.cases.push(await run('globalThis.composerAgentLayoutProbe.runWide()'));",
    "    await capture(win, 'wide.png');",
    "",
    "    let state = await snapshot();",
    "    check('menu-opened-by-trigger', state.open && state.ariaExpanded === 'true', JSON.stringify(state.menu && { position: state.menu.position, width: state.menu.width }));",
    "    await click('.composer-agent-chip');",
    "    state = await snapshot();",
    "    check('trigger-closes', !state.open && state.ariaExpanded === 'false', JSON.stringify({ open: state.open, expanded: state.ariaExpanded }));",
    "    await click('.composer-agent-chip');",
    "    state = await snapshot();",
    "    check('trigger-reopens', state.open && state.ariaExpanded === 'true', JSON.stringify({ open: state.open }));",
    "    await click('[role=\"menuitemradio\"]', 1);",
    "    state = await snapshot();",
    "    const configured = state.configured[0] || {};",
    "    check('selection-configures-agent', state.configured.length === 1 && configured.agentId === 'reviewer', JSON.stringify(state.configured));",
    "    check('selection-preserves-model-permission', configured.providerId === 'fixture-provider' && configured.modelId === 'fixture-model' && configured.thinkingLevel === 'high' && !state.configurationsWithPermission, JSON.stringify(configured));",
    "    check('selection-closes-and-relabels', !state.open && state.ariaExpanded === 'false' && (state.chipLabel || '').includes('Reviewer'), JSON.stringify({ open: state.open, label: state.chipLabel }));",
    "    check('selection-restores-focus', state.focusOnTrigger, 'focusOnTrigger=' + state.focusOnTrigger);",
    "",
    "    await click('.composer-agent-chip');",
    "    await pressEscape();",
    "    state = await snapshot();",
    "    check('escape-closes', !state.open && state.ariaExpanded === 'false', JSON.stringify({ open: state.open }));",
    "    check('escape-restores-focus', state.focusOnTrigger, 'focusOnTrigger=' + state.focusOnTrigger);",
    "",
    "    await click('.composer-agent-chip');",
    "    const beforeMove = await snapshot();",
    "    await run('globalThis.composerAgentLayoutProbe.moveStack(40)');",
    "    await settle();",
    "    const afterMove = await snapshot();",
    "    const menuDelta = (afterMove.menu?.left ?? 0) - (beforeMove.menu?.left ?? 0);",
    "    const triggerDelta = (afterMove.trigger?.left ?? 0) - (beforeMove.trigger?.left ?? 0);",
    "    check('menu-follows-trigger', Math.abs(menuDelta - 40) < 1 && Math.abs(menuDelta - triggerDelta) < 1, JSON.stringify({ menuDelta, triggerDelta }));",
    "    check('menu-stays-above-trigger', (afterMove.trigger?.top ?? 0) - (afterMove.menu?.bottom ?? 0) >= 3, JSON.stringify({ menu: afterMove.menu, trigger: afterMove.trigger }));",
    "    await click('.composer-agent-chip');",
    "",
    "    await click('.composer-agent-chip');",
    "    await click('.composer-agent-manage');",
    "    state = await snapshot();",
    "    check('footer-manage-opens-agents-settings', !state.open && state.settingsTabs.includes('agents'), JSON.stringify({ open: state.open, tabs: state.settingsTabs }));",
    "    result.cases.push(await run('globalThis.composerAgentLayoutProbe.runLabelBeforeOpen()'));",
    "    const labelState = await run('globalThis.composerAgentLayoutProbe.showLabelCase()');",
    "    await capture(win, 'label-before-open.png');",
    "    check('label-before-open-captured', labelState.label === '代码审查专家' && !labelState.menuOpen, JSON.stringify(labelState));",
    "    result.cases.push(await run('globalThis.composerAgentLayoutProbe.runStaleProjectRace()'));",
    "    result.cases.push(await run('globalThis.composerAgentLayoutProbe.runCatalogEventRefresh()'));",
    "    result.cases.push(await run('globalThis.composerAgentLayoutProbe.runGlobalChoiceMemory()'));",
    "    result.cases.push(await run('globalThis.composerAgentLayoutProbe.runProjectChoiceMemory()'));",
    "    result.cases.push(await run('globalThis.composerAgentLayoutProbe.runHoverIdentity()'));",
    "    result.cases.push(await run('globalThis.composerAgentLayoutProbe.runUnansweredIdentity()'));",
    "    result.cases.push(await run('globalThis.composerAgentLayoutProbe.runShadowedBuiltinIdentity()'));",
    "",
    "    await resize(420, 620);",
    "    result.cases.push(await run('globalThis.composerAgentLayoutProbe.runNarrow()'));",
    "    await capture(win, 'narrow.png');",
    "    await resize(1040, 760);",
    "    result.cases.push(await run('globalThis.composerAgentLayoutProbe.runChinese()'));",
    "    await capture(win, 'chinese.png');",
    "",
    "    for (const item of result.cases) for (const failure of item.failures) fail(item.case + ': ' + failure);",
    "    result.ok = result.failures.length === 0;",
    "  } catch (error) {",
    "    result.failures.push('probe error: ' + String(error && error.stack || error));",
    "    result.ok = false;",
    "  }",
    "  fs.writeFileSync(path.join(__dirname, 'result.json'), JSON.stringify(result, null, 2));",
    "  console.log('COMPOSER_AGENT_LAYOUT_RESULT ' + JSON.stringify(result));",
    "  app.exit(result.ok ? 0 : 1);",
    "});",
  ].join("\n"),
);

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
  env,
  stdio: ["ignore", "pipe", "pipe"],
});
let output = "";
for (const stream of [child.stdout, child.stderr]) {
  stream.on("data", (data) => {
    output += data;
  });
}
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
const line = output.split(/\r?\n/).find((entry) => entry.startsWith("COMPOSER_AGENT_LAYOUT_RESULT "));
assert(line, `No layout result (exit ${code}): ${output.slice(-4000)}`);
const result = JSON.parse(line.slice("COMPOSER_AGENT_LAYOUT_RESULT ".length));
await writeFile(join(temp, "result.json"), JSON.stringify(result, null, 2));
const summary = {
  ok: result.ok,
  failures: result.failures,
  cases: result.cases.map((item) => ({
    case: item.case,
    failed: item.failures.length,
    measured: item.measurements.length,
  })),
  interaction: result.interaction,
  artifacts: temp,
};
console.log(JSON.stringify(summary));
assert.equal(result.ok, true, result.failures.join("\n"));
assert.equal(code, 0);
