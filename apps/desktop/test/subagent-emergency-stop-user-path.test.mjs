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
 * Behavioral user path for the per-child emergency stop: the three real
 * surfaces (task card, transcript-tab footer, dock row) are rendered in a
 * real Electron renderer against the real store, each stop button is
 * clicked, and the captured IPC payload must name exactly that surface's
 * own delegation id — never a sibling's, never a list. The tab step uses a
 * resumed chain so the footer must send the chain-latest id, not the id the
 * tab was opened with. A final step proves an unconfirmed pending stop is
 * owned by the store (it survives unmounting the card) and clears once the
 * child settles.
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
import { SubagentTaskCard } from "../../apps/desktop/src/features/chat/transcript/SubagentTaskCard";
import { SubagentChainKeyProvider } from "../../apps/desktop/src/lib/subagent-chain-provider";
import { SubagentTranscriptTab } from "../../apps/desktop/src/components/workpanel/SubagentTranscriptTab";
import { SubagentDock } from "../../apps/desktop/src/components/SubagentDock";
import { SlotSessionProvider } from "../../apps/desktop/src/plugins/renderer-slots/use-slots";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const stopCalls = [];
let openCalls = 0;
let nextPending = [];
window.piDesktop = {
  platform: "linux",
  on() { return () => {}; },
  async invoke(channel, payload) {
    if (channel === IPC.invoke.agentStopSubagents) {
      stopCalls.push(JSON.parse(JSON.stringify(payload)));
      return { ok: true, data: { pending: nextPending } };
    }
    return { ok: true, data: {} };
  },
};

const AT = "2026-10-13T00:00:00.000Z";
function taskMessage(id, callId, delegationId, status, { agent = "explorer", description = "Investigate the cache" } = {}) {
  return { id, role: "tool", content: "", createdAt: AT, toolName: "Task", toolCallId: callId,
    toolStatus: status === "running" ? "running" : "success",
    toolArgs: { agent, task: "Investigate the cache", ...(description ? { description } : {}) },
    toolResult: { details: { delegationId, agent, status, startedAt: Date.parse(AT) - 1000, modelId: "test-model", thinkingLevel: "high", toolCalls: 1, turns: 1 } } };
}
function childAnswer(id, callId, content) {
  return { id, role: "assistant", content, createdAt: AT, parentToolCallId: callId, agentName: "explorer", status: "complete" };
}
function resumeMarker(id, callId, resume, delegationId) {
  return { id, role: "tool", content: "", createdAt: AT, toolName: "Task", toolCallId: callId, toolStatus: "success",
    toolArgs: { agent: "explorer", task: "Continue", resume, source: "user" },
    toolResult: { details: { delegationId, agent: "explorer", status: "running", startedAt: Date.parse(AT) - 500, modelId: "test-model", thinkingLevel: "high", toolCalls: 1, turns: 1 } } };
}

function seed(messages) {
  useAppStore.setState({
    activeSessionId: "s1",
    sessions: [{ id: "s1", source: "local", title: "fixture" }],
    messages,
    agentStatuses: { s1: { currentTurnId: "turn-parent" } },
    runningSessions: { s1: true },
    isRunning: true,
    settings: { enterToSend: true },
    workPanelTabs: [],
    activeWorkPanelTabId: undefined,
    openSubagentTab: () => { openCalls += 1; },
  });
}

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
async function settle() { await frame(); await frame(); await new Promise((r) => setTimeout(r, 30)); await frame(); }
function check(condition, message) { if (!condition) throw new Error(message); }

let host = null;
let rootNode = null;
function mount(element) {
  unmount();
  host = document.createElement("div");
  document.body.append(host);
  rootNode = createRoot(host);
  flushSync(() => rootNode.render(
    React.createElement(I18nextProvider, { i18n },
      React.createElement(SlotSessionProvider, { sessionId: "s1" }, element))));
}
function unmount() {
  if (rootNode) { flushSync(() => rootNode.unmount()); rootNode = null; }
  if (host) { host.remove(); host = null; }
}
const cardFor = (message) => React.createElement(SubagentChainKeyProvider,
  { messages: useAppStore.getState().messages },
  React.createElement(SubagentTaskCard, { message }));
const stopButtons = () => [...document.querySelectorAll("button.stop-btn")];

window.subagentStopProbe = async () => {
  const steps = {};

  // 1) Card: its own running child only, and stopping never opens the tab.
  const running1 = taskMessage("t1", "call-1", "d1", "running");
  seed([running1, childAnswer("a1", "call-1", "working")]);
  mount(cardFor(running1));
  await settle();
  const cardStop = document.querySelector("button.subagent-stop-button");
  check(cardStop, "card stop button did not render for a running child");
  steps.cardLabel = cardStop.getAttribute("aria-label");
  flushSync(() => cardStop.click());
  await settle();
  steps.afterCard = [...stopCalls];
  steps.cardOpenCalls = openCalls;

  // 2) Tab footer: opened on d1, but the chain's latest run is d2 — the
  // footer stop must send d2.
  seed([
    taskMessage("t1", "call-1", "d1", "completed"),
    childAnswer("a1", "call-1", "done"),
    resumeMarker("t2", "call-2", "d1", "d2"),
    childAnswer("a2", "call-2", "second run"),
  ]);
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d1" }));
  await settle();
  const tabStop = document.querySelector('[data-testid="subagent-panel-footer"] button.stop-btn');
  check(tabStop, "tab footer stop button did not render for the running latest run");
  flushSync(() => tabStop.click());
  await settle();
  steps.afterTab = [...stopCalls];

  // 3) Dock rows: each row's stop sends that row's own id.
  seed([
    taskMessage("t1", "call-1", "d1", "running", { description: "Review auth flow" }),
    taskMessage("t2", "call-2", "d2", "running", { agent: "auditor", description: "Audit dependencies" }),
  ]);
  mount(React.createElement(SubagentDock, { sessionId: "s1" }));
  await settle();
  // The dock starts collapsed; expand it through its disclosure header.
  const header = document.querySelector(".subagent-dock-header");
  if (header && !document.querySelector(".subagent-dock-row .stop-btn")) {
    flushSync(() => header.click());
    await settle();
  }
  const dockStops = stopButtons();
  steps.dockStopCount = dockStops.length;
  check(dockStops.length === 2, "expected one stop button per running dock row");
  flushSync(() => dockStops[1].click());
  await settle();
  const dockStopsAgain = stopButtons();
  flushSync(() => dockStopsAgain[0].click());
  await settle();
  steps.afterDock = [...stopCalls];

  // 4) Pending is store-owned: an unconfirmed stop survives unmounting the
  // card (still disabled/stopping after remount) and clears once the child
  // settles.
  nextPending = ["d1"];
  seed([running1, childAnswer("a1", "call-1", "working")]);
  mount(cardFor(running1));
  await settle();
  flushSync(() => document.querySelector("button.subagent-stop-button").click());
  await settle();
  unmount();
  mount(cardFor(running1));
  await settle();
  const remounted = document.querySelector("button.subagent-stop-button");
  steps.pendingAfterUnmount = remounted && remounted.disabled ? remounted.getAttribute("aria-label") : null;
  const settled1 = taskMessage("t1", "call-1", "d1", "completed");
  seed([settled1]);
  mount(cardFor(settled1));
  await settle();
  steps.settledHasStop = Boolean(document.querySelector("button.subagent-stop-button"));
  seed([running1, childAnswer("a1", "call-1", "working")]);
  mount(cardFor(running1));
  await settle();
  const afterSettle = document.querySelector("button.subagent-stop-button");
  steps.stopAfterSettle = afterSettle ? { disabled: afterSettle.disabled, label: afterSettle.getAttribute("aria-label") } : null;

  // 5) Empty name falls back to the localized unnamed label.
  const unnamed = taskMessage("t9", "call-9", "d9", "running", { agent: "", description: "" });
  seed([unnamed, childAnswer("a9", "call-9", "working")]);
  mount(cardFor(unnamed));
  await settle();
  const unnamedStop = document.querySelector("button.subagent-stop-button");
  steps.unnamedLabel = unnamedStop ? unnamedStop.getAttribute("aria-label") : null;

  steps.passed =
    JSON.stringify(steps.afterCard) === JSON.stringify([{ sessionId: "s1", delegationIds: ["d1"] }]) &&
    steps.cardOpenCalls === 0 &&
    steps.afterTab.length === 2 && steps.afterTab[1].sessionId === "s1" &&
    JSON.stringify(steps.afterTab[1].delegationIds) === JSON.stringify(["d2"]) &&
    steps.afterDock.length === 4 &&
    JSON.stringify(steps.afterDock[2].delegationIds) === JSON.stringify(["d2"]) &&
    JSON.stringify(steps.afterDock[3].delegationIds) === JSON.stringify(["d1"]) &&
    steps.pendingAfterUnmount !== null &&
    steps.settledHasStop === false &&
    steps.stopAfterSettle !== null && steps.stopAfterSettle.disabled === false &&
    steps.unnamedLabel === "Stop Unnamed subagent";
  return steps;
};
`;

const main = `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1100, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("STOP_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.subagentStopProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`;

test("each emergency-stop surface sends only its own delegation id", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".subagent-stop-ui-"));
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
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), main);
    const env = { ...process.env };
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
    const line = output.split(/\r?\n/).find((item) => item.startsWith("STOP_PROBE "));
    assert.ok(line, output.slice(-9000));
    const result = JSON.parse(line.slice("STOP_PROBE ".length));
    assert.equal(result.passed, true, JSON.stringify(result, null, 2));
    assert.deepEqual(result.afterCard, [{ sessionId: "s1", delegationIds: ["d1"] }]);
    assert.equal(result.cardOpenCalls, 0);
    assert.deepEqual(result.afterTab[1], { sessionId: "s1", delegationIds: ["d2"] });
    assert.deepEqual(result.afterDock[2], { sessionId: "s1", delegationIds: ["d2"] });
    assert.deepEqual(result.afterDock[3], { sessionId: "s1", delegationIds: ["d1"] });
    assert.equal(result.settledHasStop, false);
    assert.equal(result.stopAfterSettle.disabled, false);
    assert.equal(result.unnamedLabel, "Stop Unnamed subagent");
  } finally { await rm(temp, { recursive: true, force: true }); }
});
