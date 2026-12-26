import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

/*
 * Dock render isolation for inert message revisions, driven through the
 * real mount: the real store, `useSubagentDock`, `collectDockSubagents`
 * structural sharing and the real `SubagentDock` rows.
 *
 * Contract under test:
 * 1. An inert streamed-text revision (ordinary root text appended through
 *    the registered source entry) re-executes no row's metrics
 *    formatting — while collapsed and while expanded. Executions are
 *    counted at the real `subagentMetricsParts` module boundary, which
 *    every row calls exactly once per render and nothing else in the
 *    mounted subtree calls.
 * 2. A relevant update to child A alone (its later usage report) moves
 *    A's figures to the canonical fold while B's row does not execute
 *    again: exactly one new execution, and it is A's.
 * 3. Language switching re-renders both rows in the new language and
 *    back (memoization must not freeze localized presentation).
 * 4. The shared tick advances both durations; collapsing stops it and
 *    the first re-expansion after a long idle states the true elapsed
 *    time, then ticks with the clock.
 *    Clock activation is not a second prepaint commit: expanding after
 *    a sub-second clock advance (stated durations unchanged) executes
 *    no row and commits the dock subtree once, and re-expanding after
 *    a long idle (stated durations moved) re-executes each row exactly
 *    once in that same single commit.
 * 5. Real row actions keep working after inert revisions: opening B's
 *    row opens only B's chain, and A's stop sends only A's id.
 * 6. The same mounted dock survives emptiness transitions — mounted with
 *    no live workers, the first workers appear, all settle (dock gone),
 *    workers appear again — with no render error (React #310) and with
 *    expansion/open/stop still working afterwards. Hooks must run
 *    unconditionally, before the empty early return.
 *
 * On the pre-fix code (1) and (2) are RED: `collectDockSubagents` built
 * fresh row and metrics objects per revision and the rows were unmemoized
 * with fresh callbacks, so every token re-rendered and re-formatted
 * every row.
 */
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next, I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { SubagentDock } from "../../apps/desktop/src/components/SubagentDock";
import { SlotSessionProvider } from "../../apps/desktop/src/plugins/renderer-slots/use-slots";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { getSessionMessageSnapshot, registerSessionMessageAppend } from "../../apps/desktop/src/lib/session-transcript-updates";
import { subagentTranscriptIndex } from "../../apps/desktop/src/lib/subagent-index";
import { subagentMetricsLine } from "../../apps/desktop/src/lib/subagent-ui-metrics";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: {
    en: { translation: flattenCatalog(catalogs.en) },
    "zh-CN": { translation: flattenCatalog(catalogs["zh-CN"]) },
  },
  interpolation: { escapeValue: false } });

const stopCalls = [];
const openCalls = [];
window.piDesktop = {
  platform: "linux",
  on() { return () => {}; },
  async invoke(channel, payload) {
    if (channel === IPC.invoke.agentStopSubagents) {
      stopCalls.push(JSON.parse(JSON.stringify(payload)));
      return { ok: true, data: { pending: [] } };
    }
    return { ok: true, data: {} };
  },
};

const AT = "2026-10-18T00:00:00.000Z";
function task(id, delegationId, description, agent, metrics) {
  return { id, role: "tool", content: "", createdAt: AT, toolName: "Task",
    toolCallId: "call-" + id, toolStatus: "success",
    toolArgs: { agent, description, task: "a long brief that is never a title" },
    toolResult: { details: { delegationId, agent, status: "running",
      startedAt: Date.parse(AT) - 30_000, ...(metrics ?? {}) } } };
}
const childUsage = (id, usage) => ({ id, role: "assistant", content: "child reporting",
  createdAt: AT, parentToolCallId: "call-t1", agentName: "explorer", usage });
const rootText = (id, content) => ({ id, role: "assistant", content, createdAt: AT });

const baseMessages = [
  { id: "u1", role: "user", content: "go", createdAt: AT },
  { id: "a1", role: "assistant", content: "Delegating.", createdAt: AT },
];
const populatedMessages = [
  ...baseMessages,
  task("t1", "d1", "Review auth flow", "explorer", {
    turns: 3, toolCalls: 5, usage: { totalTokens: 8_400 },
  }),
  childUsage("c1", { inputTokens: 6_800, outputTokens: 900, totalTokens: 7_700 }),
  { id: "a2", role: "assistant", content: "Delegating another.", createdAt: AT },
  task("t2", "d2", "Audit dependencies", "auditor", {
    turns: 7, toolCalls: 9, contextTokens: 12_000, usage: { totalTokens: 3_400 },
  }),
];
let current = populatedMessages;

function seed() {
  useAppStore.setState({
    activeSessionId: "s1",
    sessions: [{ id: "s1", source: "local", title: "fixture" }],
    messages: current,
    isRunning: true,
    settings: { enterToSend: true },
    workPanelTabs: [],
    activeWorkPanelTabId: undefined,
    openSubagentTab: (delegationId, title) => { openCalls.push([delegationId, title]); },
  });
}
const applyNext = (next) => {
  const registered = registerSessionMessageAppend(current, next);
  flushSync(() => useAppStore.setState({ messages: registered }));
  current = registered;
};

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
async function settle() { await frame(); await frame(); await new Promise((r) => setTimeout(r, 30)); await frame(); }
function check(condition, message) { if (!condition) throw new Error(message); }

const metricsCalls = () => window.__dockMetricsCalls ?? 0;
const metricsCallsA = () => window.__dockMetricsCallsA ?? 0;
const dockCommits = () => window.__dockCommits ?? 0;
const rowEl = (key) => document.querySelector('[data-dock-row-key="' + key + '"]');
const metricsText = (key) => rowEl(key)?.querySelector(".subagent-dock-row-metrics")?.textContent ?? null;
const durationText = (key) => rowEl(key)?.querySelector(".subagent-dock-row-duration")?.textContent ?? null;
const canonicalLine = (delegationId, language) =>
  subagentMetricsLine(subagentTranscriptIndex(current).metrics(delegationId), i18n.getFixedT(language), language);

let host = null;
let rootNode = null;
function mount() {
  host = document.createElement("div");
  host.id = "root";
  document.body.append(host);
  rootNode = createRoot(host);
  flushSync(() => rootNode.render(
    React.createElement(I18nextProvider, { i18n },
      React.createElement(SlotSessionProvider, { sessionId: "s1" },
        React.createElement(React.Profiler, {
          id: "dock",
          onRender: () => { window.__dockCommits = (window.__dockCommits ?? 0) + 1; },
        }, React.createElement(SubagentDock, { sessionId: "s1" }))))));
}

window.dockIsolationProbe = async () => {
  const steps = {};
  const realDateNow = Date.now;
  let fakeNow = Date.parse(AT);
  Date.now = () => fakeNow;
  const realSetInterval = window.setInterval.bind(window);
  const realClearInterval = window.clearInterval.bind(window);
  const liveIntervals = new Set();
  const intervalCallbacks = new Map();
  window.setInterval = (...args) => { const id = realSetInterval(...args); liveIntervals.add(id); intervalCallbacks.set(id, args[0]); return id; };
  window.clearInterval = (id) => { liveIntervals.delete(id); intervalCallbacks.delete(id); return realClearInterval(id); };

  seed();
  // The same source registration the store publish path performs, before
  // the first canonical read: one owner for every revision that follows.
  getSessionMessageSnapshot(current);
  mount();
  await settle();
  const baselineIntervalIds = new Set(liveIntervals);
  const dockTick = () => {
    for (const id of liveIntervals) {
      if (!baselineIntervalIds.has(id)) return intervalCallbacks.get(id);
    }
    return undefined;
  };
  const snapshot = (label) => {
    steps[label] = {
      calls: metricsCalls(),
      commits: dockCommits(),
      callsA: metricsCallsA(),
      textA: metricsText("delegation:d1"),
      textB: metricsText("delegation:d2"),
      durationA: durationText("delegation:d1"),
      durationB: durationText("delegation:d2"),
    };
  };
  snapshot("mount");
  steps.mountCanonicalA = canonicalLine("d1", "en");
  steps.mountCanonicalB = canonicalLine("d2", "en");

  // 1a) Inert revisions while collapsed: no row re-executes.
  applyNext([...current, rootText("bg1", "background prose one")]);
  await settle();
  applyNext([...current, rootText("bg2", "background prose two")]);
  await settle();
  snapshot("afterInertCollapsed");

  // Expansion after a sub-second clock advance: the stated durations
  // (whole seconds) are unchanged, so expansion itself must execute no
  // row and must commit the dock subtree exactly once — the clock
  // activation must not schedule a second, prepaint update whose only
  // effect is a millisecond elapsed change no label can state.
  fakeNow += 500;
  const header = document.querySelector(".subagent-dock-toggle");
  check(header, "dock disclosure did not render");
  flushSync(() => header.click());
  await settle();
  snapshot("afterExpand");
  steps.expandCommits = steps.afterExpand.commits - steps.afterInertCollapsed.commits;

  // 1b) Inert revisions while expanded: still no row re-executes.
  applyNext([...current, rootText("bg3", "background prose three")]);
  await settle();
  applyNext([...current, rootText("bg4", "background prose four")]);
  await settle();
  snapshot("afterInertExpanded");

  // 2) Child A's later usage report moves only A's occupancy.
  applyNext([...current, childUsage("c2", { inputTokens: 15_000, outputTokens: 5_000, totalTokens: 20_000 })]);
  await settle();
  snapshot("afterRelevant");
  steps.afterRelevantCanonicalA = canonicalLine("d1", "en");

  // 3) Language switch there and back re-renders both rows each way.
  await i18n.changeLanguage("zh-CN");
  await settle();
  snapshot("afterZh");
  steps.afterZhCanonicalA = canonicalLine("d1", "zh-CN");
  steps.afterZhCanonicalB = canonicalLine("d2", "zh-CN");
  await i18n.changeLanguage("en");
  await settle();
  snapshot("afterEnBack");

  // 4a) The shared tick advances both stated durations.
  fakeNow += 5_000;
  const tick = dockTick();
  check(typeof tick === "function", "expanded dock must register its tick callback");
  flushSync(() => tick());
  await settle();
  snapshot("afterTick");

  // 5) Actions after inert revisions: B opens only B; A stop sends only A.
  flushSync(() => rowEl("delegation:d2")?.querySelector(".subagent-dock-row-main")?.click());
  await settle();
  steps.afterOpenB = [...openCalls];
  flushSync(() => rowEl("delegation:d1")?.querySelector("button.stop-btn")?.click());
  await settle();
  steps.afterStopA = stopCalls.map((c) => c.delegationIds);
  steps.openCallsAfterStop = [...openCalls];

  // 4b) Collapse stops the tick; a long idle then first re-expansion
  // states the true elapsed time and ticks on from there.
  flushSync(() => header.click());
  await settle();
  steps.liveIntervalsCollapsed = liveIntervals.size;
  snapshot("afterCollapse");
  fakeNow = Date.parse(AT) + 3_725_000;
  flushSync(() => header.click());
  await settle();
  snapshot("afterReopen");
  const tick2 = dockTick();
  steps.reopenCommits = steps.afterReopen.commits - steps.afterCollapse.commits;
  check(typeof tick2 === "function", "re-expanded dock must register its tick callback again");
  fakeNow += 5_000;
  flushSync(() => tick2());
  await settle();
  snapshot("afterReopenTick");

  flushSync(() => rootNode.unmount());
  await settle();
  steps.liveIntervalsAfterUnmount = liveIntervals.size;
  steps.baselineIntervalCount = baselineIntervalIds.size;
  Date.now = realDateNow;
  window.setInterval = realSetInterval;
  window.clearInterval = realClearInterval;

  const A_EN = steps.mount.textA;
  steps.passed =
    steps.mount.calls === 2 &&
    steps.mount.textA === steps.mountCanonicalA &&
    steps.mount.textB === steps.mountCanonicalB &&
    // 1a) inert while collapsed: zero new executions, figures unchanged.
    steps.afterInertCollapsed.calls === steps.mount.calls &&
    steps.afterInertCollapsed.textA === A_EN &&
    // Expansion after +500ms (same stated second): duration text is
    // unchanged, no row executes, and the commit is a single one.
    steps.afterExpand.durationA === steps.mount.durationA &&
    steps.afterExpand.calls === steps.afterInertCollapsed.calls &&
    steps.expandCommits === 1 &&
    // 1b) inert while expanded: zero new executions.
    steps.afterInertExpanded.calls === steps.mount.calls &&
    steps.afterInertExpanded.textA === A_EN &&
    steps.afterInertExpanded.textB === steps.mount.textB &&
    // 2) relevant: exactly one execution, A's, at the new canonical fold;
    // B's figures and execution count do not move.
    steps.afterRelevant.calls === steps.afterInertExpanded.calls + 1 &&
    steps.afterRelevant.callsA === steps.afterInertExpanded.callsA + 1 &&
    steps.afterRelevant.textA === steps.afterRelevantCanonicalA &&
    steps.afterRelevant.textA !== A_EN &&
    steps.afterRelevant.textB === steps.mount.textB &&
    // 3) language: both rows re-present in zh-CN, then back in en.
    steps.afterZh.calls === steps.afterRelevant.calls + 2 &&
    steps.afterZh.textA === steps.afterZhCanonicalA &&
    steps.afterZh.textB === steps.afterZhCanonicalB &&
    steps.afterZh.textB !== steps.mount.textB &&
    steps.afterEnBack.calls === steps.afterZh.calls + 2 &&
    steps.afterEnBack.textA === steps.afterRelevant.textA &&
    steps.afterEnBack.textB === steps.mount.textB &&
    // 4a) tick: both durations advance from 30s to 35s.
    steps.afterTick.durationA === "35s" &&
    steps.afterTick.durationB === "35s" &&
    // 5) actions: B's row opens B only; A's stop sends A only, opens nothing.
    JSON.stringify(steps.afterOpenB) === JSON.stringify([["d2", "Audit dependencies"]]) &&
    JSON.stringify(steps.afterStopA) === JSON.stringify([["d1"]]) &&
    JSON.stringify(steps.openCallsAfterStop) === JSON.stringify([["d2", "Audit dependencies"]]) &&
    // 4b) reopen after long idle states true elapsed in the single
    // expanding commit (each row executes exactly once there), then ticks.
    steps.afterReopen.calls === steps.afterCollapse.calls + 2 &&
    steps.reopenCommits === 1 &&
    steps.afterReopen.durationA === "1h 2m 35s" &&
    steps.afterReopenTick.durationA === "1h 2m 40s" &&
    steps.liveIntervalsCollapsed === steps.baselineIntervalCount &&
    steps.liveIntervalsAfterUnmount === steps.baselineIntervalCount;
  return steps;
};
window.dockLifecycleProbe = async () => {
  const steps = {};
  const errors = [];
  window.addEventListener("error", (event) => errors.push(String(event.message ?? event.error ?? "error")));
  const dockEl = () => document.querySelector(".subagent-dock");
  const headerText = () => document.querySelector(".subagent-dock-toggle")?.textContent ?? null;
  // Mounted empty: no live workers, the dock renders nothing.
  current = baseMessages;
  seed();
  getSessionMessageSnapshot(current);
  mount();
  await settle();
  steps.emptyMount = { dock: !!dockEl(), calls: metricsCalls() };
  check(!steps.emptyMount.dock, "dock must render nothing while no worker is live");

  // First workers go live in the same mounted component.
  applyNext(populatedMessages);
  await settle();
  steps.populated = { dock: !!dockEl(), header: headerText(), textA: metricsText("delegation:d1"), calls: metricsCalls() };
  check(steps.populated.dock, "dock did not appear when the first workers went live");

  // Every worker settles: the dock disappears again.
  applyNext(baseMessages);
  await settle();
  steps.emptyAgain = { dock: !!dockEl(), calls: metricsCalls() };
  check(!steps.emptyAgain.dock, "dock must disappear when the last worker settles");

  // Workers go live again in the same mounted component.
  applyNext(populatedMessages);
  await settle();
  steps.repopulated = { dock: !!dockEl(), header: headerText(), textA: metricsText("delegation:d1"), calls: metricsCalls() };
  steps.repopulatedCanonicalA = canonicalLine("d1", "en");
  check(steps.repopulated.dock, "dock did not reappear when workers went live again");

  // Normal interactions still work after the emptiness transitions:
  // expand the disclosure, open B's row only, stop A only.
  const header = document.querySelector(".subagent-dock-toggle");
  check(header, "dock disclosure did not render after repopulation");
  flushSync(() => header.click());
  await settle();
  steps.expandedRows = document.querySelectorAll("[data-dock-row-key]").length;
  flushSync(() => rowEl("delegation:d2")?.querySelector(".subagent-dock-row-main")?.click());
  await settle();
  steps.afterOpenB = [...openCalls];
  flushSync(() => rowEl("delegation:d1")?.querySelector("button.stop-btn")?.click());
  await settle();
  steps.afterStopA = stopCalls.map((c) => c.delegationIds);
  steps.errors = [...errors];
  steps.passed =
    !steps.emptyMount.dock &&
    steps.populated.dock &&
    !steps.emptyAgain.dock &&
    steps.repopulated.dock &&
    steps.repopulated.textA === steps.repopulatedCanonicalA &&
    steps.repopulated.header === steps.populated.header &&
    steps.expandedRows === 2 &&
    JSON.stringify(steps.afterOpenB) === JSON.stringify([["d2", "Audit dependencies"]]) &&
    JSON.stringify(steps.afterStopA) === JSON.stringify([["d1"]]) &&
    steps.errors.length === 0 &&
    !!dockEl();
  return steps;
};
`;

const main = `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 640,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const result = await win.webContents.executeJavaScript("window.dockIsolationProbe()");
    console.log("DOCK_ISOLATION_PROBE " + JSON.stringify(result));
    app.exit(result && result.passed ? 0 : 1);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`;

test("inert token revisions execute no dock row; relevant, language and tick changes do", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
  timeout: 180_000,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".subagent-dock-isolation-"));
  try {
    // Test-only instrumentation at the real module boundary: the rows'
    // one formatting entry is wrapped with a counter. The source module
    // is imported by absolute path inside the wrapper, so the counted
    // namespace never re-enters this plugin (its path ends in `.ts`, the
    // filter does not match), and every other export passes through.
    // Child A is the turns-3/tool-calls-5 row, so its executions can be
    // told apart from B's.
    const realUiMetrics = JSON.stringify(join(root, "apps/desktop/src/lib/subagent-ui-metrics.ts"));
    const countViewPlugin = {
      name: "count-dock-row-formatting",
      setup(buildApi) {
        buildApi.onResolve({ filter: /subagent-ui-metrics$/ }, () => ({
          path: "subagent-ui-metrics-counted",
          namespace: "counted-dock-metrics",
        }));
        buildApi.onLoad({ filter: /.*/, namespace: "counted-dock-metrics" }, () => ({
          contents: [
            `export * from ${realUiMetrics};`,
            `import { subagentMetricsParts as countedOriginal } from ${realUiMetrics};`,
            "export function subagentMetricsParts(...args) {",
            "  globalThis.__dockMetricsCalls = (globalThis.__dockMetricsCalls ?? 0) + 1;",
            "  const m = args[0];",
            "  if (m && m.turns === 3 && m.toolCalls === 5) {",
            "    globalThis.__dockMetricsCallsA = (globalThis.__dockMetricsCallsA ?? 0) + 1;",
            "  }",
            "  return countedOriginal(...args);",
            "}",
          ].join("\n"),
          loader: "js",
          resolveDir: root,
        }));
      },
    };
    await build({
      plugins: [countViewPlugin],
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"development"' },
      loader: { ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".otf": "empty", ".css": "empty", ".svg": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next/dist/es"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), main);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    } finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-9000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("DOCK_ISOLATION_PROBE "));
    assert.ok(line, output.slice(-9000));
    const result = JSON.parse(line.slice("DOCK_ISOLATION_PROBE ".length));
    assert.equal(result.passed, true, JSON.stringify(result, null, 2));
    // The counts that carry the contract, stated independently of the
    // fixture's own `passed` conjunction.
    assert.equal(result.afterInertCollapsed.calls, result.mount.calls);
    assert.equal(result.afterInertExpanded.calls, result.mount.calls);
    assert.equal(result.afterRelevant.calls, result.afterInertExpanded.calls + 1);
    assert.equal(result.afterRelevant.callsA, result.afterInertExpanded.callsA + 1);
    assert.equal(result.afterZh.calls, result.afterRelevant.calls + 2);
    assert.equal(result.afterEnBack.calls, result.afterZh.calls + 2);
    assert.equal(result.afterRelevant.textB, result.mount.textB);
    assert.notEqual(result.afterRelevant.textA, result.mount.textA);
    assert.deepEqual(result.afterOpenB, [["d2", "Audit dependencies"]]);
    assert.deepEqual(result.afterStopA, [["d1"]]);
    assert.equal(result.liveIntervalsCollapsed, result.baselineIntervalCount);
    assert.equal(result.liveIntervalsAfterUnmount, result.baselineIntervalCount);
    assert.equal(result.afterReopen.durationA, "1h 2m 35s");
    assert.equal(result.afterExpand.durationA, result.mount.durationA);
    assert.equal(result.afterExpand.calls, result.afterInertCollapsed.calls);
    assert.equal(result.expandCommits, 1);
    assert.equal(result.afterReopen.calls, result.afterCollapse.calls + 2);
    assert.equal(result.reopenCommits, 1);
    assert.equal(result.afterReopenTick.durationA, "1h 2m 40s");
  } finally { await rm(temp, { recursive: true, force: true }); }
});

const mainLifecycle = `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 640,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const result = await win.webContents.executeJavaScript("window.dockLifecycleProbe()");
    console.log("DOCK_LIFECYCLE_PROBE " + JSON.stringify(result));
    app.exit(result && result.passed ? 0 : 1);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`;

test("mounted empty -> populated -> empty -> populated dock transitions do not throw", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
  timeout: 180_000,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".subagent-dock-isolation-"));
  try {
    // Test-only instrumentation at the real module boundary: the rows'
    // one formatting entry is wrapped with a counter. The source module
    // is imported by absolute path inside the wrapper, so the counted
    // namespace never re-enters this plugin (its path ends in `.ts`, the
    // filter does not match), and every other export passes through.
    // Child A is the turns-3/tool-calls-5 row, so its executions can be
    // told apart from B's.
    const realUiMetrics = JSON.stringify(join(root, "apps/desktop/src/lib/subagent-ui-metrics.ts"));
    const countViewPlugin = {
      name: "count-dock-row-formatting",
      setup(buildApi) {
        buildApi.onResolve({ filter: /subagent-ui-metrics$/ }, () => ({
          path: "subagent-ui-metrics-counted",
          namespace: "counted-dock-metrics",
        }));
        buildApi.onLoad({ filter: /.*/, namespace: "counted-dock-metrics" }, () => ({
          contents: [
            `export * from ${realUiMetrics};`,
            `import { subagentMetricsParts as countedOriginal } from ${realUiMetrics};`,
            "export function subagentMetricsParts(...args) {",
            "  globalThis.__dockMetricsCalls = (globalThis.__dockMetricsCalls ?? 0) + 1;",
            "  const m = args[0];",
            "  if (m && m.turns === 3 && m.toolCalls === 5) {",
            "    globalThis.__dockMetricsCallsA = (globalThis.__dockMetricsCallsA ?? 0) + 1;",
            "  }",
            "  return countedOriginal(...args);",
            "}",
          ].join("\n"),
          loader: "js",
          resolveDir: root,
        }));
      },
    };
    await build({
      plugins: [countViewPlugin],
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"development"' },
      loader: { ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".otf": "empty", ".css": "empty", ".svg": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next/dist/es"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), mainLifecycle);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    } finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-9000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("DOCK_LIFECYCLE_PROBE "));
    assert.ok(line, output.slice(-9000));
    const result = JSON.parse(line.slice("DOCK_LIFECYCLE_PROBE ".length));
    assert.equal(result.passed, true, JSON.stringify(result, null, 2));
    // The emptiness transitions themselves, stated independently of the
    // fixture's own `passed` conjunction: absent while empty, present
    // with the same header and figures on both populated renders.
    assert.equal(result.emptyMount.dock, false);
    assert.equal(result.populated.dock, true);
    assert.equal(result.emptyAgain.dock, false);
    assert.equal(result.repopulated.dock, true);
    assert.equal(result.repopulated.textA, result.repopulatedCanonicalA);
    assert.equal(result.repopulated.header, result.populated.header);
    assert.equal(result.expandedRows, 2);
    assert.deepEqual(result.afterOpenB, [["d2", "Audit dependencies"]]);
    assert.deepEqual(result.afterStopA, [["d1"]]);
    assert.deepEqual(result.errors, []);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
