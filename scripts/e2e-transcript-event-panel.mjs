#!/usr/bin/env node
/**
 * Delegate panel mounted-row regression check.
 *
 * Bundles `scripts/e2e/transcript-event-panel.tsx` against the working
 * checkout with the application's real stylesheet (Vite + Tailwind, the same
 * pattern as `e2e-composer-agent-layout.mjs`) and runs it in an isolated
 * hidden 1400x900 Electron window. Synthetic events only.
 *
 * Usage:
 *   node scripts/e2e-transcript-event-panel.mjs [--page-rows 500|3500] [--json <path>]
 *
 * Assertions (structural, no time thresholds):
 *   - loaded history stays the full scoped page (probe frame + launcher DOM);
 *   - rows ACTUALLY mounted inside `.subagent-transcript-list` (production
 *     selector `.message-row, .tool-row`) stay <= MAX_MOUNTED_ROWS at both
 *     page sizes — the same fixed cap for 500 and 3500, so mounted DOM cannot
 *     grow with history length;
 *   - the selector must actually observe rows: no list, zero rows, or a
 *     missing live tail fails instead of passing vacuously;
 *   - current tail readable in the finite panel viewport; sibling stream
 *     isolation; main transcript stays virtualized.
 * Per-scenario frame/CDP numbers are reported for comparison, never gated.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveElectronBinary } from "./e2e/boot.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const desktop = join(root, "apps/desktop");
const require = createRequire(join(root, "packages/agent-runtime/package.json"));
const desktopRequire = createRequire(join(desktop, "package.json"));
const { build } = require("esbuild");
const { electronBinary } = resolveElectronBinary(root);
const vite = await import(pathToFileURL(desktopRequire.resolve("vite")).href);
const { default: tailwind } = await import(pathToFileURL(desktopRequire.resolve("@tailwindcss/vite")).href);

const rowsIndex = process.argv.indexOf("--page-rows");
const pageRows = Number(rowsIndex === -1 ? 500 : process.argv[rowsIndex + 1]);
assert([500, 3500].includes(pageRows), `--page-rows must be 500 or 3500, got ${pageRows}`);
const jsonIndex = process.argv.indexOf("--json");
const jsonPath = jsonIndex === -1 ? undefined : process.argv[jsonIndex + 1];

/** Fixed mounted-row cap for the ~761px panel viewport, same at both scales. */
const MAX_MOUNTED_ROWS = 200;
/** Production row roots rendered by SubagentTranscriptRows inside the list. */
const ROW_SELECTOR = ".message-row, .tool-row";
const EXPECTED_LOADED_MIN = pageRows + 2;
const BACKGROUND_ROWS = 1427;

// Temporary artifacts stay under the session scratch dir when one is set.
const scratchBase = process.env.PI_SCRATCH_DIR ?? tmpdir();
await mkdir(scratchBase, { recursive: true });
const temp = await mkdtemp(join(scratchBase, "pi-transcript-event-panel-"));
try {
  const styles = await vite.build({
    configFile: false,
    root: desktop,
    logLevel: "error",
    plugins: [tailwind()],
    build: { write: false, rollupOptions: { input: join(desktop, "src/styles/globals.css") } },
  });
  const outputs = (Array.isArray(styles) ? styles : [styles]).flatMap((result) => result.output);
  const cssAssets = outputs.filter((entry) => entry.type === "asset" && entry.fileName.endsWith(".css"));
  assert(cssAssets.length > 0, "Production CSS was not compiled");
  const realCss = cssAssets.map((entry) => entry.source).join("\n").replace(/<\/style/gi, "<\\/style");
  assert(
    realCss.includes(".thread-scroll") && realCss.includes(".subagent-transcript-scroll") && realCss.includes(".work-panel"),
    "compiled CSS missing key scroll/panel rules",
  );

  await build({
    entryPoints: [join(root, "scripts/e2e/transcript-event-panel.tsx")],
    outfile: join(temp, "renderer.js"),
    bundle: true,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.env": '{"DEV":false,"MODE":"production"}',
      __PAGE_ROWS__: String(pageRows),
    },
    loader: { ".css": "empty", ".svg": "empty", ".png": "empty" },
    alias: {
      "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
      "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
      react: join(desktop, "node_modules/react"),
      "react-dom": join(desktop, "node_modules/react-dom"),
      i18next: join(desktop, "node_modules/i18next"),
      "react-i18next": join(desktop, "node_modules/react-i18next"),
    },
    nodePaths: [join(desktop, "node_modules"), join(root, "node_modules")],
    plugins: [
      {
        name: "local-url-assets",
        setup(builder) {
          builder.onResolve({ filter: /\?url$/ }, ({ path, resolveDir }) => ({
            path: join(resolveDir, path.slice(0, -4)),
            namespace: "local-url-asset",
          }));
          builder.onLoad({ filter: /.*/, namespace: "local-url-asset" }, async ({ path }) => ({
            contents: await readFile(path),
            loader: "file",
          }));
        },
      },
    ],
  });

  await writeFile(
    join(temp, "index.html"),
    `<!doctype html><meta charset="utf-8"><title>Transcript event panel</title><style>html,body{margin:0;padding:0;background:#111}</style><style id="real-globals">${realCss}</style><body><script src="renderer.js"></script></body>`,
  );
  await writeFile(
    join(temp, "main.cjs"),
    `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
const round4 = (v) => Math.round(v * 10000) / 10000;
app.whenReady().then(async () => {
  const window = new BrowserWindow({ show: false, width: 1400, height: 900, webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  const wc = window.webContents;
  const cdp = wc.debugger;
  const perfGet = async () => {
    const { metrics: list } = await cdp.sendCommand("Performance.getMetrics");
    const by = {};
    for (const e of list) by[e.name] = e.value;
    return {
      taskDurationS: round4(by.TaskDuration ?? 0),
      scriptDurationS: round4(by.ScriptDuration ?? 0),
      layoutDurationS: round4(by.LayoutDuration ?? 0),
      recalcStyleDurationS: round4(by.RecalcStyleDuration ?? 0),
      jsHeapUsedBytes: Math.round(by.JSHeapUsedSize ?? 0),
      nodes: Math.round(by.Nodes ?? 0),
    };
  };
  const diff = (a, b) => ({
    taskDurationS: round4(b.taskDurationS - a.taskDurationS),
    scriptDurationS: round4(b.scriptDurationS - a.scriptDurationS),
    layoutDurationS: round4(b.layoutDurationS - a.layoutDurationS),
    recalcStyleDurationS: round4(b.recalcStyleDurationS - a.recalcStyleDurationS),
    jsHeapDeltaBytes: b.jsHeapUsedBytes - a.jsHeapUsedBytes,
    nodesDelta: b.nodes - a.nodes,
  });
  wc.on("console-message", (event) => console.error(event.message));
  try {
    await window.loadFile(path.join(__dirname, "index.html"));
    await cdp.attach("1.3");
    await cdp.sendCommand("Performance.enable");
    await wc.executeJavaScript("window.addEventListener('error', event => console.error(event.error?.stack ?? event.message)); window.addEventListener('unhandledrejection', event => console.error(event.reason?.stack ?? String(event.reason)))");
    const scenarios = [];
    for (let index = 0; index < 5; index += 1) {
      const before = await perfGet();
      const result = await wc.executeJavaScript("globalThis.transcriptEventPanelProbe.runScenario(" + index + ")");
      const after = await perfGet();
      // Independent launcher-side DOM sample with the production selector.
      const dom = await wc.executeJavaScript("(() => { const list = document.querySelector('.subagent-transcript-list'); const panel = document.querySelector('.work-panel'); const rows = list ? list.querySelectorAll('.message-row, .tool-row') : []; const tail = document.querySelector('.subagent-transcript-list .message-row.assistant[data-message-id=\\"sel-live\\"]'); const scroller = document.querySelector('.subagent-transcript-scroll'); return { listPresent: !!list, mountedRows: rows.length, messageRows: list ? list.querySelectorAll('.message-row').length : 0, toolRows: list ? list.querySelectorAll('.tool-row').length : 0, tailPresent: !!tail, tailTextHasText: !!(tail && tail.textContent && tail.textContent.trim().length), loadedAttr: list ? list.getAttribute('data-hydration-loaded') : null, mountedAttr: list ? list.getAttribute('data-hydration-mounted') : null, panelPresent: !!panel, panelScrollClientHeight: scroller ? scroller.clientHeight : 0, mainRenderedRows: document.querySelectorAll('.thread-scroll .message-row, .thread-scroll .tool-row').length, allElements: document.querySelectorAll('*').length }; })()");
      scenarios.push({ ...result, dom, cdp: diff(before, after) });
    }
    const summary = await wc.executeJavaScript("globalThis.transcriptEventPanelProbe.teardown()");
    console.log("TRANSCRIPT_EVENT_PANEL " + JSON.stringify({ ok: summary.ok, pageRows: ${pageRows}, maxMountedRows: ${MAX_MOUNTED_ROWS}, failures: summary.failures, scenarios }));
    app.quit();
  } catch (error) {
    console.error("TRANSCRIPT_EVENT_PANEL " + JSON.stringify({ ok: false, error: error?.stack ?? String(error) }));
    app.exit(1);
  }
});
`,
  );

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (d) => { output += d; });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 300_000);
  let code;
  try {
    code = await new Promise((resolve, reject) => {
      child.once("error", reject);
      child.once("close", resolve);
    });
  } finally {
    clearTimeout(timeout);
  }
  const line = output.split(/\r?\n/).find((entry) => entry.startsWith("TRANSCRIPT_EVENT_PANEL "));
  assert(line, `renderer returned no panel result (exit=${code}): ${output.slice(-6000)}`);
  const result = JSON.parse(line.slice("TRANSCRIPT_EVENT_PANEL ".length));
  const failures = [...(result.failures ?? [])];
  for (const s of result.scenarios ?? []) {
    failures.push(...(s.failures ?? []), ...((s.errors ?? []).length ? [`${s.label}: render errors: ${s.errors[0]}`] : []));
    if (s.panelOpen) {
      const g = s.geometry ?? {};
      if (!(g.clientHeight > 0 && g.clientHeight < 872)) failures.push(`${s.label}: panel viewport not finite (${JSON.stringify(g)})`);
      if (!(s.loadedRowsAttr == null || s.loadedRowsAttr >= EXPECTED_LOADED_MIN)) {
        failures.push(`${s.label}: loaded history dropped below page: ${s.loadedRowsAttr} < ${EXPECTED_LOADED_MIN}`);
      }
      if (!(s.tailReadable?.present && s.tailReadable?.atBottom && s.tailReadable?.intersects && s.tailReadable?.bottomWithin)) {
        failures.push(`${s.label}: current tail not readable: ${JSON.stringify(s.tailReadable)}`);
      }
      // Fixed cap on REAL mounted rows. Unobservable (no list / 0 rows / no
      // tail) is a failure, never a pass.
      if (!s.dom?.listPresent) failures.push(`${s.label}: .subagent-transcript-list not found`);
      if (!(s.dom?.mountedRows > 0)) failures.push(`${s.label}: mounted-row selector observed 0 rows (blank panel)`);
      if (!s.dom?.tailPresent || !s.dom?.tailTextHasText) failures.push(`${s.label}: live tail row not observable in DOM`);
      if (s.dom?.mountedRows > MAX_MOUNTED_ROWS) {
        failures.push(`${s.label}: mountedRows=${s.dom.mountedRows} exceeds fixed cap ${MAX_MOUNTED_ROWS} (loaded=${s.dom.loadedAttr})`);
      }
    }
    if (!(s.dom?.mainRenderedRows < BACKGROUND_ROWS)) {
      failures.push(`${s.label}: main transcript not virtualized (${s.dom?.mainRenderedRows} rows)`);
    }
    console.log(
      `TRANSCRIPT_EVENT_PANEL scenario=${s.label} frameMeanMs=${s.frame?.meanMs} p95Ms=${s.frame?.p95Ms} cdpTaskS=${s.cdp?.taskDurationS} mountedRows=${s.dom?.mountedRows} loadedAttr=${s.dom?.loadedAttr} mainRows=${s.dom?.mainRenderedRows} panelMutations=${s.panelMutations} readsDelta=${s.readsDelta}`,
    );
  }
  const openSibling = (result.scenarios ?? []).find((s) => s.label === "open-sibling");
  if (openSibling && !(openSibling.panelMutations === 0 && openSibling.readsDelta === 0)) {
    failures.push(`open-sibling: sibling stream touched panel (mutations=${openSibling.panelMutations}, reads=${openSibling.readsDelta})`);
  }
  result.invariants = {
    fixedMountedCap: MAX_MOUNTED_ROWS,
    loadedStaysFullPage: (result.scenarios ?? []).filter((s) => s.panelOpen).every((s) => s.loadedRowsAttr == null || s.loadedRowsAttr >= EXPECTED_LOADED_MIN),
    mountedRowsBoundedFixedCap: (result.scenarios ?? []).filter((s) => s.panelOpen).every((s) => s.dom?.listPresent && s.dom?.mountedRows > 0 && s.dom?.mountedRows <= MAX_MOUNTED_ROWS),
    tailObservableAndReadable: (result.scenarios ?? []).filter((s) => s.panelOpen).every((s) => s.dom?.tailPresent && s.dom?.tailTextHasText && s.tailReadable?.atBottom && s.tailReadable?.intersects && s.tailReadable?.bottomWithin),
    mainVirtualized: (result.scenarios ?? []).every((s) => s.dom?.mainRenderedRows < BACKGROUND_ROWS),
    siblingIsolated: !!openSibling && openSibling.panelMutations === 0 && openSibling.readsDelta === 0,
  };
  result.ok = code === 0 && failures.length === 0;
  result.failures = failures;
  if (jsonPath) await writeFile(jsonPath, `${JSON.stringify(result, null, 2)}\n`);
  console.log(`TRANSCRIPT_EVENT_PANEL_RESULT ok=${result.ok} pageRows=${pageRows} invariants=${JSON.stringify(result.invariants)}`);
  assert.equal(code, 0, output.slice(-8000));
  assert.deepEqual(failures, [], "panel mounted-row check failed");
} finally {
  await rm(temp, { recursive: true, force: true });
}
