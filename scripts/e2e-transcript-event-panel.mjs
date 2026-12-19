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
 *
 * Keyboard phase (after the 5 scenarios, panel open): for idle /
 * own-stream / sibling-stream / tool-intensive / interleaved-during-input,
 * the probe arms one sample
 * per char and asks (console line) for one real key; this launcher
 * dispatches it with `wc.sendInputEvent` (keyDown+char+keyUp) and stamps
 * wall time in the main process. The page stamps keydown-capture, first
 * visible rAF, and next rAF on its own performance timeline; wall visible
 * time is `performance.timeOrigin + visibleAt`, so main-issued -> visible
 * is a wall-clock delta across processes (same machine clock).
 * Process metrics: `app.getAppMetrics()` per phase (by Electron process
 * type: Browser/Renderer/Utility/...), CPU percent as reported by
 * Electron at sample instants and memory as reported (KiB) summed per
 * type, plus existing CDP Performance metrics for the renderer
 * (JS heap used is the renderer heap, not RSS). None of these numbers is
 * gated; only sample counts, ordering, typed-text equality, tool-event
 * application, and sibling isolation are asserted. The interleaved phase
 * additionally asserts (correctness only, no timing thresholds) that both
 * live rows applied their tokens, sent tool pairs are balanced and
 * materialized, no extra scoped read occurred, samples are ordered, and at
 * least some own/sibling/tool sends are evidenced inside the measured
 * keydown -> next-frame window across the phase; actual commit counts and
 * latencies are reported observationally.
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
const round2 = (v) => Math.round(v * 100) / 100;
/** Nearest-rank percentiles for launcher-merged keyboard samples. */
function percentileStats(values) {
  const nums = values.filter((v) => Number.isFinite(v));
  if (nums.length === 0) return { count: 0, p50Ms: null, p95Ms: null, p99Ms: null, minMs: null, maxMs: null, meanMs: null };
  const sorted = [...nums].sort((a, b) => a - b);
  const at = (f) => round2(sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(f * sorted.length) - 1))] ?? 0);
  return { count: sorted.length, p50Ms: at(0.5), p95Ms: at(0.95), p99Ms: at(0.99), minMs: round2(sorted[0]), maxMs: round2(sorted.at(-1) ?? 0), meanMs: round2(sorted.reduce((s, v) => s + v, 0) / sorted.length) };
}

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
  const issuedBySeq = new Map();
  const appMetricsByType = () => {
    const byType = {};
    for (const m of app.getAppMetrics()) {
      const t = m.type;
      if (!byType[t]) byType[t] = { count: 0, cpuPercentSum: 0, cpuPercentMax: 0, memoryKB: 0, workingSetSizeKB: 0 };
      const slot = byType[t];
      slot.count += 1;
      slot.cpuPercentSum += m.cpu?.percentCPUUsage ?? 0;
      slot.cpuPercentMax = Math.max(slot.cpuPercentMax, m.cpu?.percentCPUUsage ?? 0);
      slot.memoryKB += m.memory?.memoryKB ?? 0;
      slot.workingSetSizeKB += m.memory?.workingSetSize ?? 0;
    }
    for (const slot of Object.values(byType)) slot.cpuPercentMean = slot.count ? Math.round((slot.cpuPercentSum / slot.count) * 10000) / 10000 : 0;
    return byType;
  };
  wc.on("console-message", (event) => {
    const msg = event.message;
    if (msg.startsWith("PI_PANEL_KEYPHASE:")) {
      let spec = null;
      try { spec = JSON.parse(msg.slice("PI_PANEL_KEYPHASE:".length)); } catch { console.error(msg); return; }
      const issuedAtMs = Date.now();
      issuedBySeq.set(spec.seq, issuedAtMs);
      wc.sendInputEvent({ type: "keyDown", keyCode: spec.char });
      wc.sendInputEvent({ type: "char", keyCode: spec.char });
      wc.sendInputEvent({ type: "keyUp", keyCode: spec.char });
      return;
    }
    console.error(msg);
  });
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
    const timeOrigin = await wc.executeJavaScript("performance.timeOrigin");
    const keyboardPhases = [];
    for (const phaseName of ["idle", "own-stream", "sibling-stream", "tool-intensive", "interleaved-during-input"]) {
      const before = await perfGet();
      const metricsBefore = appMetricsByType();
      const result = await wc.executeJavaScript("globalThis.transcriptEventPanelProbe.runKeyboardPhase(" + JSON.stringify(phaseName) + ")");
      const after = await perfGet();
      const metricsAfter = appMetricsByType();
      const samples = (result.samples ?? []).map((s) => {
        const issuedAtMs = issuedBySeq.get(s.seq) ?? null;
        const visibleWallMs = s.visibleAt != null ? timeOrigin + s.visibleAt : null;
        return { ...s, issuedAtMs, visibleWallMs, issuedToVisibleMs: issuedAtMs != null && visibleWallMs != null ? Math.round((visibleWallMs - issuedAtMs) * 100) / 100 : null };
      });
      keyboardPhases.push({ ...result, samples, cdp: diff(before, after), appMetricsBefore: metricsBefore, appMetricsAfter: metricsAfter });
    }
    const summary = await wc.executeJavaScript("globalThis.transcriptEventPanelProbe.teardown()");
    console.log("TRANSCRIPT_EVENT_PANEL " + JSON.stringify({ ok: summary.ok, pageRows: ${pageRows}, maxMountedRows: ${MAX_MOUNTED_ROWS}, failures: summary.failures, scenarios, keyboardPhases, timeOrigin }));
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
  // Keyboard phases: deterministic correctness only; times are reported.
  result.keyboard = {};
  const expectedPhases = ["idle", "own-stream", "sibling-stream", "tool-intensive", "interleaved-during-input"];
  for (const phaseName of expectedPhases) {
    const phase = (result.keyboardPhases ?? []).find((p) => p.phase === phaseName);
    if (!phase) { failures.push(`keyboard/${phaseName}: phase missing`); continue; }
    failures.push(...(phase.failures ?? []), ...((phase.errors ?? []).length ? [`keyboard/${phaseName}: render errors: ${phase.errors[0]}`] : []));
    const samples = phase.samples ?? [];
    if (samples.length !== phase.chars?.length) failures.push(`keyboard/${phaseName}: sample count ${samples.length} != chars ${phase.chars?.length}`);
    for (const s of samples) {
      if (s.issuedAtMs == null) failures.push(`keyboard/${phaseName} seq=${s.seq}: no main-process issued stamp`);
      if (s.keydownSeenAt == null) failures.push(`keyboard/${phaseName} seq=${s.seq}: keydown never reached page`);
      if (s.visibleAt == null) failures.push(`keyboard/${phaseName} seq=${s.seq}: typed char never became visible`);
      if (s.nextFrameAt == null) failures.push(`keyboard/${phaseName} seq=${s.seq}: no next frame after visible`);
      if (!(s.visibleAt >= s.keydownSeenAt)) failures.push(`keyboard/${phaseName} seq=${s.seq}: visible before keydown (${s.keydownSeenAt} -> ${s.visibleAt})`);
      if (!(s.nextFrameAt > s.visibleAt)) failures.push(`keyboard/${phaseName} seq=${s.seq}: next frame not after visible`);
      if (s.issuedToVisibleMs != null && s.issuedToVisibleMs < 0) failures.push(`keyboard/${phaseName} seq=${s.seq}: negative issued->visible ${s.issuedToVisibleMs}`);
      if (!s.draftAtVisible?.includes(s.char)) failures.push(`keyboard/${phaseName} seq=${s.seq}: draft at visible lacks typed char`);
    }
    if (phase.finalDraft !== phase.chars) failures.push(`keyboard/${phaseName}: final draft ${JSON.stringify(phase.finalDraft)} != typed ${JSON.stringify(phase.chars)}`);
    if (phaseName === "own-stream" && phase.backgroundSent !== 60) failures.push(`keyboard/own-stream: backgroundSent=${phase.backgroundSent}, expected 60`);
    if (phaseName === "own-stream" && !phase.selfLiveHasBackground) failures.push(`keyboard/own-stream: selected live row lacks streamed background`);
    if (phaseName === "sibling-stream" && phase.backgroundSent !== 60) failures.push(`keyboard/sibling-stream: backgroundSent=${phase.backgroundSent}, expected 60`);
    if (phaseName === "sibling-stream" && !(phase.panelMutationsDelta === 0 && phase.readsDelta === 0)) failures.push(`keyboard/sibling-stream: sibling touched panel (mutations=${phase.panelMutationsDelta}, reads=${phase.readsDelta})`);
    if (phaseName === "tool-intensive" && !(phase.toolStarts === 20 && phase.toolEnds === 20)) failures.push(`keyboard/tool-intensive: toolStarts=${phase.toolStarts} toolEnds=${phase.toolEnds}, expected 20/20`);
    if (phaseName === "interleaved-during-input") {
      // Correctness only: no latency/commit thresholds. The probe already
      // records failures for missing tokens/unbalanced pairs/applied-count
      // mismatch/extra reads; here the launcher re-asserts the contract from
      // the reported fields so a probe-side gap cannot pass silently.
      if (!phase.ownLiveHasInterleaved) failures.push(`keyboard/interleaved-during-input: selected live row lacks interleaved token`);
      if (!phase.siblingLiveHasInterleaved) failures.push(`keyboard/interleaved-during-input: sibling live row lacks interleaved token`);
      if (!phase.tailHasOwnInterleaved) failures.push(`keyboard/interleaved-during-input: panel tail row lacks interleaved token`);
      if (!(phase.interleavedOwnSent > 0 && phase.interleavedSiblingSent > 0 && phase.interleavedToolPairsSent > 0)) {
        failures.push(`keyboard/interleaved-during-input: scheduler sent nothing (own=${phase.interleavedOwnSent} sibling=${phase.interleavedSiblingSent} toolPairs=${phase.interleavedToolPairsSent})`);
      }
      if (!(phase.toolStarts === phase.toolEnds && phase.toolStarts === phase.interleavedToolPairsSent)) {
        failures.push(`keyboard/interleaved-during-input: tool pairs unbalanced (starts=${phase.toolStarts} ends=${phase.toolEnds} pairsSent=${phase.interleavedToolPairsSent})`);
      }
      if (phase.interleavedToolAppliedCount !== phase.interleavedToolPairsSent) {
        failures.push(`keyboard/interleaved-during-input: applied tool messages ${phase.interleavedToolAppliedCount} != sent pairs ${phase.interleavedToolPairsSent}`);
      }
      if (phase.readsDelta !== 0) failures.push(`keyboard/interleaved-during-input: extra scoped reads=${phase.readsDelta}`);
      // Evidence that interleaving actually occurred inside the measured
      // window: at least some sends of each kind across the phase (20 keys)
      // fell between keydown capture and the following frame. Per-key and
      // keydown->visible splits are reported, not gated per key.
      const between = phase.interleavedBetweenKeydownAndNextFrame ?? {};
      if (!(between.own >= 1 && between.sibling >= 1 && between.toolPairs >= 1)) {
        failures.push(`keyboard/interleaved-during-input: no evidenced sends inside measured window (own=${between.own} sibling=${between.sibling} toolPairs=${between.toolPairs})`);
      }
      for (const s of samples) {
        if (!s.interleaved) failures.push(`keyboard/interleaved-during-input seq=${s.seq}: missing interleaved evidence`);
      }
    }
    result.keyboard[phaseName] = {
      issuedToVisible: percentileStats(samples.map((s) => s.issuedToVisibleMs)),
      keydownToVisible: phase.keydownToVisible ?? percentileStats([]),
      visibleToNextFrame: phase.visibleToNextFrame ?? percentileStats([]),
      backgroundSent: phase.backgroundSent,
      toolStarts: phase.toolStarts,
      toolEnds: phase.toolEnds,
      panelMutationsDelta: phase.panelMutationsDelta,
      readsDelta: phase.readsDelta,
      // Observational (interleaved phase; null elsewhere): actual store
      // commit count and scheduler send/evidence counts. Never gated on
      // magnitude beyond the >0 / inside-window evidence asserted above.
      commitsDelta: phase.commitsDelta ?? null,
      interleavedOwnSent: phase.interleavedOwnSent ?? null,
      interleavedSiblingSent: phase.interleavedSiblingSent ?? null,
      interleavedToolPairsSent: phase.interleavedToolPairsSent ?? null,
      interleavedToolAppliedCount: phase.interleavedToolAppliedCount ?? null,
      interleavedBetweenKeydownAndVisible: phase.interleavedBetweenKeydownAndVisible ?? null,
      interleavedBetweenKeydownAndNextFrame: phase.interleavedBetweenKeydownAndNextFrame ?? null,
      toolAttribution: phase.toolAttribution ?? null,
      cdpTaskDurationS: phase.cdp?.taskDurationS ?? null,
      rendererHeapDeltaBytes: phase.cdp?.jsHeapDeltaBytes ?? null,
      appMetricsByTypeAfter: phase.appMetricsAfter ?? null,
    };
    console.log(`TRANSCRIPT_EVENT_PANEL keyboard=${phaseName} issuedToVisibleP50=${result.keyboard[phaseName].issuedToVisible.p50Ms} p95=${result.keyboard[phaseName].issuedToVisible.p95Ms} p99=${result.keyboard[phaseName].issuedToVisible.p99Ms} n=${result.keyboard[phaseName].issuedToVisible.count}`);
  }
  result.source = { pageRows, electronBinary, entry: "scripts/e2e/transcript-event-panel.tsx", launcher: "scripts/e2e-transcript-event-panel.mjs" };
  result.invariants = {
    fixedMountedCap: MAX_MOUNTED_ROWS,
    loadedStaysFullPage: (result.scenarios ?? []).filter((s) => s.panelOpen).every((s) => s.loadedRowsAttr == null || s.loadedRowsAttr >= EXPECTED_LOADED_MIN),
    mountedRowsBoundedFixedCap: (result.scenarios ?? []).filter((s) => s.panelOpen).every((s) => s.dom?.listPresent && s.dom?.mountedRows > 0 && s.dom?.mountedRows <= MAX_MOUNTED_ROWS),
    tailObservableAndReadable: (result.scenarios ?? []).filter((s) => s.panelOpen).every((s) => s.dom?.tailPresent && s.dom?.tailTextHasText && s.tailReadable?.atBottom && s.tailReadable?.intersects && s.tailReadable?.bottomWithin),
    mainVirtualized: (result.scenarios ?? []).every((s) => s.dom?.mainRenderedRows < BACKGROUND_ROWS),
    siblingIsolated: !!openSibling && openSibling.panelMutations === 0 && openSibling.readsDelta === 0,
    keyboardAllPhasesPresent: expectedPhases.every((name) => (result.keyboardPhases ?? []).some((p) => p.phase === name)),
    keyboardTypedTextExact: expectedPhases.every((name) => { const p = (result.keyboardPhases ?? []).find((x) => x.phase === name); return !!p && p.finalDraft === p.chars; }),
    toolEventsApplied: (result.keyboardPhases ?? []).find((p) => p.phase === "tool-intensive")?.toolStarts === 20 && (result.keyboardPhases ?? []).find((p) => p.phase === "tool-intensive")?.toolEnds === 20,
    interleavedBothLiveApplied: (() => { const p = (result.keyboardPhases ?? []).find((x) => x.phase === "interleaved-during-input"); return !!p && p.ownLiveHasInterleaved === true && p.siblingLiveHasInterleaved === true && p.tailHasOwnInterleaved === true; })(),
    interleavedToolsBalancedApplied: (() => { const p = (result.keyboardPhases ?? []).find((x) => x.phase === "interleaved-during-input"); return !!p && p.toolStarts > 0 && p.toolStarts === p.toolEnds && p.toolStarts === p.interleavedToolPairsSent && p.interleavedToolAppliedCount === p.interleavedToolPairsSent; })(),
    interleavedInsideMeasuredWindow: (() => { const p = (result.keyboardPhases ?? []).find((x) => x.phase === "interleaved-during-input"); const b = p?.interleavedBetweenKeydownAndNextFrame ?? {}; return !!p && b.own >= 1 && b.sibling >= 1 && b.toolPairs >= 1 && p.readsDelta === 0; })(),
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
