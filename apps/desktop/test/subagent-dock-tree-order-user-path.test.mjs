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
 * Screenshot regression, rendered for real: launch order is Nexus, direct
 * M1, direct M2, then Nexus's children M3 and I (five active rows, so the
 * header reads "5 subagents running"). The expanded dock must read as one
 * continuous tree — Nexus, M3, I, M1, M2 — with M3/I visually indented under
 * Nexus, Nexus's branch toggle folding exactly its subtree while keeping
 * Nexus's "2 running below" count, and each row's open/stop actions still
 * targeting that row's own delegation. Runs in an isolated Electron profile
 * against the real store, component and stylesheets; no desktop attaches.
 */
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { IPC } from "@pi-desktop/shared";
import { SubagentDock } from "../../apps/desktop/src/components/SubagentDock";
import { SlotSessionProvider } from "../../apps/desktop/src/plugins/renderer-slots/use-slots";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import "../../apps/desktop/src/styles/tokens.css";
import "../../apps/desktop/src/styles/base.css";
import "../../apps/desktop/src/styles/composer.css";
import "../../apps/desktop/src/styles/ui-kit.css";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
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

const AT = "2026-10-13T00:00:00.000Z";
function taskMessage(id, callId, delegationId, { agent = "explorer", description, parentDelegationId } = {}) {
  return { id, role: "tool", content: "", createdAt: AT, toolName: "Task", toolCallId: callId,
    toolStatus: "running",
    toolArgs: { agent, task: "brief that is never a title", description },
    toolResult: { details: { delegationId, agent, status: "running", startedAt: Date.parse(AT) - 1000,
      ...(parentDelegationId ? { parentDelegationId } : {}) } } };
}
const messages = [
  { id: "u1", role: "user", content: "go", createdAt: AT },
  { id: "a1", role: "assistant", content: "Delegating.", createdAt: AT },
  taskMessage("t-nexus", "call-nexus", "d-nexus", { agent: "nexus", description: "Nexus coordinator" }),
  taskMessage("t-m1", "call-m1", "d-m1", { agent: "mapper", description: "Direct M1" }),
  taskMessage("t-m2", "call-m2", "d-m2", { agent: "mapper", description: "Direct M2" }),
  taskMessage("t-m3", "call-m3", "d-m3", { agent: "explorer", description: "Nexus child M3", parentDelegationId: "d-nexus" }),
  taskMessage("t-i", "call-i", "d-i", { agent: "inspector", description: "Nexus child I", parentDelegationId: "d-nexus" }),
];

function seed() {
  useAppStore.setState({
    activeSessionId: "s1",
    sessions: [{ id: "s1", source: "local", title: "fixture" }],
    messages,
    isRunning: true,
    settings: { enterToSend: true },
    workPanelTabs: [],
    activeWorkPanelTabId: undefined,
    openSubagentTab: (delegationId, title) => { openCalls.push([delegationId, title]); },
  });
}
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
async function settle() { await frame(); await frame(); await new Promise((r) => setTimeout(r, 30)); await frame(); }
function check(condition, message) { if (!condition) throw new Error(message); }

let host = null; let rootNode = null;
function mount() {
  // Mount inside #root: base.css gives it height:100%, so a body-level host
  // would sit below the fold and outside every capturePage frame.
  host = document.getElementById("root") ?? document.body;
  rootNode = createRoot(host);
  flushSync(() => rootNode.render(
    React.createElement(I18nextProvider, { i18n },
      React.createElement(SlotSessionProvider, { sessionId: "s1" },
        React.createElement(SubagentDock, { sessionId: "s1" })))));
}
const rows = () => [...document.querySelectorAll(".subagent-dock-row")];
const rowTitles = () => rows().map((row) => row.querySelector(".subagent-dock-row-title")?.textContent);
const rowMain = (title) => rows().find((row) => row.querySelector(".subagent-dock-row-title")?.textContent === title)
  ?.querySelector(".subagent-dock-row-main");
const rowStop = (title) => rows().find((row) => row.querySelector(".subagent-dock-row-title")?.textContent === title)
  ?.querySelector("button.stop-btn");

window.dockTreeProbe = async () => {
  const steps = {};
  // Clock probe: a controllable Date.now plus a live-interval census, so the
  // collapsed-idle gating is observed on the real component path (mount,
  // header clicks, unmount) rather than assumed. Counts are taken relative
  // to the collapsed baseline, so unrelated timers cannot skew them.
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
  mount();
  await settle();
  steps.liveIntervalsCollapsed = liveIntervals.size;
  const baselineIntervalIds = new Set(liveIntervals);
  // The dock's own tick is the sole live interval beyond the collapsed
  // baseline; invoking it directly is the explicit sync point for the tick
  // assertion below (no waiting on real time).
  const dockTick = () => {
    for (const id of liveIntervals) {
      if (!baselineIntervalIds.has(id)) return intervalCallbacks.get(id);
    }
    return undefined;
  };
  steps.summary = document.querySelector(".subagent-dock-header-text")?.textContent ?? null;
  const header = document.querySelector(".subagent-dock-toggle");
  check(header, "dock disclosure did not render");
  flushSync(() => header.click());
  await settle();
  steps.liveIntervalsExpanded = liveIntervals.size;

  // Five rows, one continuous tree: Nexus's subtree directly under Nexus,
  // then the remaining roots in launch order. Nothing swallowed or doubled.
  steps.titles = rowTitles();
  steps.depths = rows().map((row) => row.getAttribute("data-depth"));
  check(rows().length === 5, "expected five dock rows, got " + rows().length);
  check(JSON.stringify(steps.titles) === JSON.stringify(
    ["Nexus coordinator", "Nexus child M3", "Nexus child I", "Direct M1", "Direct M2"]),
    "tree order wrong: " + JSON.stringify(steps.titles));
  check(JSON.stringify(steps.depths) === JSON.stringify(["0", "1", "1", "0", "0"]),
    "depths wrong: " + JSON.stringify(steps.depths));

  // Real indentation: computed layout, not just data attributes.
  const rects = rows().map((row) => row.getBoundingClientRect());
  steps.margins = rows().map((row) => Math.round(parseFloat(getComputedStyle(row).marginLeft)) || 0);
  steps.lefts = rects.map((row) => Math.round(row.left));
  check(steps.margins[1] > steps.margins[0] && steps.margins[2] > steps.margins[0],
    "children not indented by computed margin: " + JSON.stringify(steps.margins));
  check(steps.lefts[1] > steps.lefts[0] && steps.lefts[3] === steps.lefts[0],
    "children not shifted right in layout: " + JSON.stringify(steps.lefts));
  check(Math.abs(steps.margins[1] - steps.margins[2]) < 0.5, "siblings indent equally");

  // Nexus states exactly its two active descendants; the summary count is
  // the five active rows (no ancestor inflation — all five are active here).
  const nexus = rows()[0];
  steps.nexusInfo = nexus.querySelector(".subagent-dock-row-info")?.textContent ?? "";
  check(nexus.textContent.includes("2 running below"), "Nexus must state 2 running below: " + nexus.textContent);
  check(/5 subagents running/.test(steps.summary ?? ""), "summary must count five active: " + steps.summary);

  // Branch fold: only M3 and I hide; Nexus stays with its count, aria state flips.
  const branchToggle = nexus.querySelector(".subagent-dock-branch-toggle");
  check(branchToggle, "Nexus branch toggle did not render");
  steps.branchLabelBefore = branchToggle.getAttribute("aria-label");
  steps.branchExpandedBefore = branchToggle.getAttribute("aria-expanded");
  flushSync(() => branchToggle.click());
  await settle();
  steps.afterCollapseTitles = rowTitles();
  check(JSON.stringify(steps.afterCollapseTitles) === JSON.stringify(
    ["Nexus coordinator", "Direct M1", "Direct M2"]),
    "collapse must hide exactly the Nexus subtree: " + JSON.stringify(steps.afterCollapseTitles));
  const toggleAfter = rows()[0].querySelector(".subagent-dock-branch-toggle");
  steps.branchLabelAfter = toggleAfter?.getAttribute("aria-label");
  steps.branchExpandedAfter = toggleAfter?.getAttribute("aria-expanded");
  check(rows()[0].textContent.includes("2 running below"), "collapsed Nexus keeps its below count");
  flushSync(() => toggleAfter.click());
  await settle();
  steps.afterExpandTitles = rowTitles();
  check(steps.afterExpandTitles.length === 5, "re-expanding restores the subtree");

  // Click target: M3's row opens M3's chain (latest segment id), nothing else.
  flushSync(() => rowMain("Nexus child M3").click());
  await settle();
  steps.openCalls = [...openCalls];
  check(JSON.stringify(openCalls) === JSON.stringify([["d-m3", "Nexus child M3"]]),
    "M3 click opened the wrong chain: " + JSON.stringify(openCalls));

  // Stop target: I's stop sends only I's id, and does not open anything.
  const stop = rowStop("Nexus child I");
  check(stop, "I row carries no stop control");
  flushSync(() => stop.click());
  await settle();
  steps.stopCalls = [...stopCalls];
  check(JSON.stringify(stopCalls.map((c) => c.delegationIds)) === JSON.stringify([["d-i"]]),
    "I stop sent the wrong id: " + JSON.stringify(stopCalls));
  check(openCalls.length === 1, "stopping must not open a tab");

  // Clock gating on the real path: expanding adds exactly the dock's one
  // interval over the collapsed baseline; collapsing removes it.
  check(steps.liveIntervalsExpanded === steps.liveIntervalsCollapsed + 1,
    "expansion must start exactly one dock interval: " + JSON.stringify(steps));
  flushSync(() => header.click());
  await settle();
  steps.liveIntervalsAfterCollapse = liveIntervals.size;
  check(steps.liveIntervalsAfterCollapse === steps.liveIntervalsCollapsed,
    "collapse must clear the dock interval: " + JSON.stringify(steps));
  // Long idle while collapsed, then first expansion: the stated duration is
  // the true elapsed time in that same expansion (startedAt is AT-1s), not a
  // stale mount-time value repainted a tick later.
  fakeNow = Date.parse(AT) + 3_725_000;
  flushSync(() => header.click());
  await settle();
  steps.liveIntervalsAfterReexpand = liveIntervals.size;
  check(steps.liveIntervalsAfterReexpand === steps.liveIntervalsCollapsed + 1,
    "re-expansion must restart exactly one dock interval: " + JSON.stringify(steps));
  steps.durationAfterLongIdle = rows()[0].querySelector(".subagent-dock-row-duration")?.textContent ?? null;
  check(steps.durationAfterLongIdle === "1h 2m 6s",
    "first expansion after long idle must state true elapsed: " + steps.durationAfterLongIdle);
  // While expanded the shared tick advances the stated duration with the
  // clock: advance the fake clock, then invoke the dock's registered tick
  // callback directly as the explicit sync point (no real-time waiting).
  fakeNow += 5_000;
  const tick = dockTick();
  check(typeof tick === "function", "expanded dock must register exactly its tick callback");
  flushSync(() => tick());
  await settle();
  steps.durationAfterTick = rows()[0].querySelector(".subagent-dock-row-duration")?.textContent ?? null;
  check(steps.durationAfterTick === "1h 2m 11s",
    "expanded tick must advance the stated duration: " + steps.durationAfterTick);
  // Unmount clears the interval: no timer outlives the dock.
  flushSync(() => rootNode.unmount());
  await settle();
  steps.liveIntervalsAfterUnmount = liveIntervals.size;
  check(steps.liveIntervalsAfterUnmount === steps.liveIntervalsCollapsed,
    "unmount must clear the dock interval: " + JSON.stringify(steps));
  Date.now = realDateNow;
  window.setInterval = realSetInterval;
  window.clearInterval = realClearInterval;

  // Remount expanded so the harness screenshot after this probe still paints
  // the expanded dock it expects.
  mount();
  await settle();
  flushSync(() => document.querySelector(".subagent-dock-toggle")?.click());
  await settle();
  steps.passed = true;
  return steps;
};
`;

const main = `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, x: 0, y: 0, width: 760, height: 640,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    if (win.isVisible()) throw new Error("dock fixture window must stay hidden");
    const result = await win.webContents.executeJavaScript("window.dockTreeProbe()");
    console.log("DOCK_TREE_PROBE " + JSON.stringify(result));
    // Screenshot evidence of the expanded tree. The first capture can land
    // on an unpainted surface, so wait for the stylesheet and frames and
    // require actual ink before saving; a blank frame fails the run.
    const { writeFile } = require("node:fs/promises");
    // "Painted" means variance from the surface's own background (the first
    // sampled pixel), not darkness: this fixture's page bg is itself dark.
    const painted = (image) => {
      const bitmap = image.toBitmap ? image.toBitmap() : image.getBitmap();
      const stride = 4 * 97;
      let sampled = 0; let inked = 0;
      const bg = [bitmap[0], bitmap[1], bitmap[2]];
      for (let index = 0; index + 2 < bitmap.length; index += stride) {
        sampled += 1;
        if (Math.abs(bitmap[index] - bg[0]) + Math.abs(bitmap[index + 1] - bg[1]) + Math.abs(bitmap[index + 2] - bg[2]) > 24) inked += 1;
      }
      return sampled > 0 && inked / sampled > 0.005;
    };
    let image = await win.webContents.capturePage();
    for (let attempt = 0; attempt < 20 && !(painted(image) && image.toPNG().length > 8000); attempt += 1) {
      await win.webContents.executeJavaScript("new Promise(function (resolve) { requestAnimationFrame(function () { requestAnimationFrame(resolve); }); })");
      image = await win.webContents.capturePage();
      if (!painted(image)) await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!painted(image)) throw new Error("dock tree screenshot never painted");
    await writeFile(process.env.DOCK_TREE_SHOT, image.toPNG());
    console.log("DOCK_TREE_SHOT " + process.env.DOCK_TREE_SHOT + " bytes=" + image.toPNG().length);
    app.exit(result && result.passed ? 0 : 1);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`;

test("the Nexus subgroup sits under Nexus: tree order, real indent, fold count, click and stop targets", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
  timeout: 180_000,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".subagent-dock-tree-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      loader: { ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".otf": "empty" },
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
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><div id="root"></div><link rel="stylesheet" href="renderer.css"><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), main);
    const env = { ...process.env, DOCK_TREE_SHOT: join(temp, "dock-tree.png") };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    } finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-9000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("DOCK_TREE_PROBE "));
    assert.ok(line, output.slice(-9000));
    const result = JSON.parse(line.slice("DOCK_TREE_PROBE ".length));
    assert.equal(result.passed, true, JSON.stringify(result, null, 2));
    assert.match(result.summary, /5 subagents running · Nexus coordinator/);
    assert.deepEqual(result.titles, ["Nexus coordinator", "Nexus child M3", "Nexus child I", "Direct M1", "Direct M2"]);
    assert.deepEqual(result.depths, ["0", "1", "1", "0", "0"]);
    assert.ok(result.margins[1] > result.margins[0], `child indent missing: ${result.margins}`);
    assert.ok(result.lefts[1] > result.lefts[0], `child layout shift missing: ${result.lefts}`);
    assert.deepEqual(result.afterCollapseTitles, ["Nexus coordinator", "Direct M1", "Direct M2"]);
    assert.equal(result.branchExpandedBefore, "true");
    assert.equal(result.branchExpandedAfter, "false");
    assert.deepEqual(result.openCalls, [["d-m3", "Nexus child M3"]]);
    assert.deepEqual(result.stopCalls, [{ sessionId: "s1", delegationIds: ["d-i"] }]);
    // Clock gating: collapsed idle starts no dock interval, expansion starts
    // exactly one, collapse and unmount clear it, and the first expansion
    // after a long idle states the true elapsed time (then ticks with it).
    assert.equal(result.liveIntervalsExpanded, result.liveIntervalsCollapsed + 1);
    assert.equal(result.liveIntervalsAfterCollapse, result.liveIntervalsCollapsed);
    assert.equal(result.liveIntervalsAfterReexpand, result.liveIntervalsCollapsed + 1);
    assert.equal(result.liveIntervalsAfterUnmount, result.liveIntervalsCollapsed);
    assert.equal(result.durationAfterLongIdle, "1h 2m 6s");
    assert.equal(result.durationAfterTick, "1h 2m 11s");
    // A screenshot artifact proves the flush happened in a real window; its
    // absence fails here even if the probe passed.
    assert.match(output, /DOCK_TREE_SHOT /);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
