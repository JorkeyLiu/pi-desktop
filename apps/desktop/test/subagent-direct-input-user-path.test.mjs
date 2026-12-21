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
 * Behavioral user path for nested delegation + direct text input, in a real
 * Electron renderer against the real store (isolated profile, no real
 * desktop attached): dock hierarchy (retained settled Nexus ancestor,
 * indented running leaf, branch collapse, summary counts active only) ->
 * click leaf row opens its tab -> steer a running leaf and continue a
 * settled one through the tab input (captured IPC payloads) -> a newer
 * draft edit made while a send is in flight is never cleared by that send,
 * and switching tabs never carries the draft across.
 */
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { SubagentTranscriptTab } from "../../apps/desktop/src/components/workpanel/SubagentTranscriptTab";
import { SubagentDock } from "../../apps/desktop/src/components/SubagentDock";
import { SlotSessionProvider } from "../../apps/desktop/src/plugins/renderer-slots/use-slots";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const calls = [];
const openCalls = [];
let deferred = null;
window.piDesktop = {
  platform: "linux",
  on() { return () => {}; },
  async invoke(channel, payload) {
    if (channel === "pi-desktop/agent/steer-subagent" || channel === "pi-desktop/agent/continue-subagent") {
      calls.push({ channel, payload: JSON.parse(JSON.stringify(payload)) });
      if (deferred) { const d = deferred; deferred = null; return d.promise; }
      return { ok: true, data: { accepted: true, delegationId: payload.delegationId } };
    }
    return { ok: true, data: {} };
  },
};

const AT = "2026-10-13T00:00:00.000Z";
function taskMessage(id, callId, delegationId, status, { agent = "explorer", description = "Investigate", parentDelegationId } = {}) {
  return { id, role: "tool", content: "", createdAt: AT, toolName: "Task", toolCallId: callId,
    toolStatus: status === "running" ? "running" : "success",
    toolArgs: { agent, task: "brief", description },
    toolResult: { details: { delegationId, agent, status, startedAt: Date.parse(AT) - 1000, modelId: "test-model", thinkingLevel: "high", toolCalls: 1, turns: 1, ...(parentDelegationId ? { parentDelegationId } : {}) } } };
}
function childAnswer(id, callId, content) {
  return { id, role: "assistant", content, createdAt: AT, parentToolCallId: callId, agentName: "explorer", status: "complete" };
}
function seed(messages, running) {
  useAppStore.setState({
    activeSessionId: "s1",
    sessions: [{ id: "s1", source: "local", title: "fixture" }],
    messages,
    agentStatuses: running ? { s1: { currentTurnId: "turn-parent" } } : {},
    runningSessions: running ? { s1: true } : {},
    isRunning: running,
    settings: { enterToSend: true },
    workPanelTabs: [],
    activeWorkPanelTabId: undefined,
    openSubagentTab: (delegationId) => { openCalls.push(delegationId); },
  });
}
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
async function settle() { await frame(); await frame(); await new Promise((r) => setTimeout(r, 30)); await frame(); }
function check(condition, message) { if (!condition) throw new Error(message); }

let host = null; let rootNode = null;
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
function setDraft(text) {
  const el = document.querySelector('[data-testid="subagent-direct-input"] textarea');
  check(el, "direct input textarea did not render");
  const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value").set;
  setter.call(el, text);
  el.dispatchEvent(new Event("input", { bubbles: true }));
  return el;
}
const draftValue = () => document.querySelector('[data-testid="subagent-direct-input"] textarea')?.value;
const sendButton = () => document.querySelector(".subagent-transcript-direct-send");

window.directInputProbe = async () => {
  const steps = {};
  const nexusDone = taskMessage("t1", "call-nexus", "d-nexus", "completed", { agent: "nexus", description: "Coordinate the audit" });
  const leafRunning = taskMessage("t2", "call-leaf", "d-leaf", "running", { agent: "explorer", description: "Scan the cache module", parentDelegationId: "d-nexus" });

  // 1) Dock hierarchy: ancestor retained, leaf indented, summary counts active only.
  seed([nexusDone, childAnswer("a1", "call-nexus", "coordinated"), leafRunning, childAnswer("a2", "call-leaf", "scanning")], true);
  mount(React.createElement(SubagentDock, { sessionId: "s1" }));
  await settle();
  const header = document.querySelector(".subagent-dock-header");
  check(header, "dock header did not render");
  steps.summary = document.querySelector(".subagent-dock-header-text")?.textContent;
  flushSync(() => header.click());
  await settle();
  const rows = [...document.querySelectorAll(".subagent-dock-row")];
  steps.rowDepths = rows.map((r) => r.getAttribute("data-depth") + ":" + r.getAttribute("data-kind"));
  steps.rowTitles = rows.map((r) => r.querySelector(".subagent-dock-row-title")?.textContent);
  check(rows.length === 2, "expected ancestor + leaf rows, got " + rows.length);
  // Branch collapse hides the leaf but keeps the ancestor row.
  const toggle = document.querySelector(".subagent-dock-branch-toggle");
  check(toggle, "branch toggle did not render on the ancestor");
  flushSync(() => toggle.click());
  await settle();
  steps.afterCollapseRows = document.querySelectorAll(".subagent-dock-row").length;
  flushSync(() => document.querySelector(".subagent-dock-branch-toggle").click());
  await settle();
  steps.afterExpandRows = document.querySelectorAll(".subagent-dock-row").length;
  // Clicking the leaf row (its open action) opens exactly that delegation's tab.
  const leafMain = [...document.querySelectorAll(".subagent-dock-row-main")].find((b) => b.textContent.includes("Scan the cache module"));
  check(leafMain, "leaf row open action did not render");
  flushSync(() => leafMain.click());
  await settle();
  steps.openCalls = [...openCalls];

  // 2) Running leaf tab: steer through the direct input; draft clears on success.
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-leaf" }));
  await settle();
  setDraft("focus on the cache module");
  await settle();
  check(sendButton() && !sendButton().disabled, "send button not enabled with a draft");
  flushSync(() => sendButton().click());
  await settle();
  steps.afterSteerDraft = draftValue();

  // 3) Settled leaf tab: continue through the direct input.
  const leafDone = taskMessage("t2", "call-leaf", "d-leaf", "completed", { agent: "explorer", description: "Scan the cache module", parentDelegationId: "d-nexus" });
  seed([nexusDone, childAnswer("a1", "call-nexus", "coordinated"), leafDone, childAnswer("a2", "call-leaf", "scanned")], false);
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-leaf" }));
  await settle();
  setDraft("also check eviction");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  steps.afterContinueDraft = draftValue();

  // 4) Draft race: a newer edit made while the send is in flight is kept.
  seed([nexusDone, childAnswer("a1", "call-nexus", "coordinated"), leafRunning, childAnswer("a2", "call-leaf", "scanning")], true);
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-leaf" }));
  await settle();
  let resolveDeferred;
  deferred = { promise: new Promise((resolve) => { resolveDeferred = resolve; }) };
  setDraft("first");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  setDraft("first plus more");
  await settle();
  resolveDeferred({ ok: true, data: { accepted: true, delegationId: "d-leaf" } });
  deferred = null;
  await settle();
  steps.raceDraft = draftValue();

  // 5) Switching to another delegation never carries the draft across.
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-nexus" }));
  await settle();
  steps.switchedDraft = draftValue();

  // 6) Nexus's own Task row inside its scoped transcript is the leaf's task
  // card (not a generic tool row), and clicking it opens the leaf's tab.
  const leafAsNexusChild = { ...leafRunning, parentToolCallId: "call-nexus", agentName: "nexus" };
  seed([nexusDone, childAnswer("a1", "call-nexus", "coordinated"), leafAsNexusChild, childAnswer("a2", "call-leaf", "scanning")], true);
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-nexus" }));
  await settle();
  const nestedCard = document.querySelector(".subagent-task-card");
  check(nestedCard, "Nexus tab did not render the leaf task card");
  steps.nestedCardText = nestedCard.textContent;
  const opensBefore = openCalls.length;
  flushSync(() => nestedCard.click());
  await settle();
  steps.nestedCardOpened =
    openCalls.length === opensBefore + 1 && openCalls[openCalls.length - 1] === "d-leaf";

  steps.calls = calls;
  steps.passed =
    steps.summary.includes("1 subagent running") &&
    JSON.stringify(steps.openCalls) === JSON.stringify(["d-leaf"]) &&
    steps.afterCollapseRows === 1 && steps.afterExpandRows === 2 &&
    steps.afterSteerDraft === "" && steps.afterContinueDraft === "" &&
    steps.raceDraft === "first plus more" &&
    steps.switchedDraft === "" &&
    steps.nestedCardText.includes("Scan the cache module") &&
    steps.nestedCardOpened === true &&
    calls.length === 3 &&
    calls[0].channel === "pi-desktop/agent/steer-subagent" &&
    calls[0].payload.sessionId === "s1" && calls[0].payload.delegationId === "d-leaf" &&
    calls[0].payload.content === "focus on the cache module" &&
    typeof calls[0].payload.messageId === "string" && calls[0].payload.messageId.length >= 32 &&
    calls[1].channel === "pi-desktop/agent/continue-subagent" &&
    calls[1].payload.content === "also check eviction" &&
    calls[2].payload.content === "first";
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
    console.log("DIRECT_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.directInputProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`;

test("nested dock row opens the leaf tab; steer, continue, and draft races behave", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".subagent-direct-ui-"));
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
    const line = output.split(/\r?\n/).find((item) => item.startsWith("DIRECT_PROBE "));
    assert.ok(line, output.slice(-9000));
    const result = JSON.parse(line.slice("DIRECT_PROBE ".length));
    assert.equal(result.passed, true, JSON.stringify(result, null, 2));
    assert.deepEqual(result.rowDepths, ["0:ancestor", "1:active"]);
    assert.ok(result.summary.includes("1 subagent running · Scan the cache module"), result.summary);
    assert.deepEqual(result.openCalls, ["d-leaf"]);
    assert.equal(result.calls[0].channel, "pi-desktop/agent/steer-subagent");
    assert.equal(result.calls[0].payload.delegationId, "d-leaf");
    assert.equal(result.calls[1].channel, "pi-desktop/agent/continue-subagent");
    assert.equal(result.raceDraft, "first plus more");
  } finally { await rm(temp, { recursive: true, force: true }); }
});
