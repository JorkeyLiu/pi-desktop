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
 * Behavioral user path for nested delegation + the restored shared composer
 * surface, in a real Electron renderer against the real store (isolated
 * profile, no real desktop attached):
 * dock hierarchy -> leaf tab (parent idle, runtime executing the leaf) ->
 * steer with captured expectedTurnId, image paste/preview/remove and an
 * image-only steer -> a stale running marker under an authoritative empty
 * executing set continues instead of steering -> draft/request-lock races
 * (an older send settling late neither clears a newer draft nor unlocks
 * the newer request) -> tab switching never leaks drafts -> nested card.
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
const deferreds = [];
function deferNext() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  deferreds.push({ promise, resolve });
  return deferreds[deferreds.length - 1];
}
let loseNextAck = false;
window.piDesktop = {
  platform: "linux",
  on() { return () => {}; },
  async invoke(channel, payload) {
    if (channel === "pi-desktop/agent/steer-subagent" || channel === "pi-desktop/agent/continue-subagent") {
      calls.push({ channel, payload: JSON.parse(JSON.stringify(payload)) });
      // Simulated lost acknowledgement: the boundary executed and recorded
      // the request, but the reply never reaches the renderer, so the send
      // promise rejects while the draft survives for a user retry.
      if (loseNextAck) { loseNextAck = false; throw new Error("simulated lost acknowledgement"); }
      if (deferreds.length) return deferreds.shift().promise;
      return { ok: true, data: { accepted: true, delegationId: payload.delegationId } };
    }
    if (channel === "pi-desktop/composer/pasteFiles" || channel === "pi-desktop/composer/importFiles") {
      return { ok: true, data: { files: [{ path: "attachments/hash-shot", name: "shot.png", kind: "image", mimeType: "image/png", size: 8 }] } };
    }
    if (channel === "pi-desktop/composer/pickPhotos") {
      return { ok: true, data: { token: "tok-1", canceled: false } };
    }
    if (channel === "pi-desktop/fs/readImageDataUrl") {
      return { ok: true, data: { kind: "image", dataUrl: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=" } };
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
function seed(messages, { running = false, executing, currentTurnId } = {}) {
  useAppStore.setState({
    activeSessionId: "s1",
    sessions: [{ id: "s1", source: "local", title: "fixture" }],
    messages,
    agentStatuses: { s1: { sessionId: "s1", isRunning: running, pendingToolConfirmations: 0,
      ...(currentTurnId ? { currentTurnId } : {}),
      ...(executing !== undefined ? { executingDelegationIds: executing } : {}) } },
    runningSessions: running ? { s1: true } : { s1: false },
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
function wrap(element) {
  return React.createElement(I18nextProvider, { i18n },
    React.createElement(SlotSessionProvider, { sessionId: "s1" }, element));
}
function mount(element) {
  unmount();
  host = document.createElement("div");
  document.body.append(host);
  rootNode = createRoot(host);
  flushSync(() => rootNode.render(wrap(element)));
}
function rerender(element) {
  check(rootNode, "rerender without mount");
  flushSync(() => rootNode.render(wrap(element)));
}
function unmount() {
  if (rootNode) { flushSync(() => rootNode.unmount()); rootNode = null; }
  if (host) { host.remove(); host = null; }
}
const footerEl = () => document.querySelector('[data-testid="subagent-panel-footer"]');
const editorEl = () => footerEl()?.querySelector(".composer-input");
function setDraft(text) {
  const el = editorEl();
  check(el, "composer editor did not render");
  el.focus();
  document.execCommand("selectAll", false, null);
  document.execCommand("insertText", false, text);
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  return el;
}
function forceDraft(text) {
  const el = editorEl();
  check(el, "composer editor missing in forceDraft");
  el.textContent = text;
  el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
  return el;
}
const draftValue = () => editorEl()?.textContent.replace(/\n+$/, "") ?? null;
const sendButton = () => footerEl()?.querySelector(".send-btn");
const stopButton = () => footerEl()?.querySelector(".stop-btn");
const headerStatus = () => document.querySelector(".subagent-transcript-status")?.textContent;
async function pasteImage() {
  const el = editorEl();
  check(el, "composer editor missing for paste");
  el.focus();
  const file = new File([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], "shot.png", { type: "image/png" });
  const dt = new DataTransfer();
  dt.items.add(file);
  el.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: dt }));
  await settle();
}

window.directInputProbe = async () => {
  const steps = {};
  const nexusDone = taskMessage("t1", "call-nexus", "d-nexus", "completed", { agent: "nexus", description: "Coordinate the audit" });
  const leafRunning = taskMessage("t2", "call-leaf", "d-leaf", "running", { agent: "explorer", description: "Scan the cache module", parentDelegationId: "d-nexus" });
  const leafDone = taskMessage("t2", "call-leaf", "d-leaf", "completed", { agent: "explorer", description: "Scan the cache module", parentDelegationId: "d-nexus" });
  const both = (leaf) => [nexusDone, childAnswer("a1", "call-nexus", "coordinated"), leaf, childAnswer("a2", "call-leaf", "scanning")];

  // 1) Dock hierarchy: ancestor retained, leaf indented, summary counts active only.
  seed(both(leafRunning), { running: true, currentTurnId: "turn-parent" });
  mount(React.createElement(SubagentDock, { sessionId: "s1" }));
  await settle();
  const header = document.querySelector(".subagent-dock-header");
  check(header, "dock header did not render");
  steps.summary = document.querySelector(".subagent-dock-header-text")?.textContent;
  flushSync(() => header.click());
  await settle();
  const rows = [...document.querySelectorAll(".subagent-dock-row")];
  steps.rowDepths = rows.map((r) => r.getAttribute("data-depth") + ":" + r.getAttribute("data-kind"));
  check(rows.length === 2, "expected ancestor + leaf rows, got " + rows.length);
  const leafMain = [...document.querySelectorAll(".subagent-dock-row-main")].find((b) => b.textContent.includes("Scan the cache module"));
  check(leafMain, "leaf row open action did not render");
  flushSync(() => leafMain.click());
  await settle();
  steps.openCalls = [...openCalls];

  // 2) Running leaf tab while the parent is idle: the runtime executing set
  //    is the authority, so the tab reads Running, offers Stop on an empty
  //    draft, and steers with the captured expectedTurnId.
  seed(both(leafRunning), { running: false, executing: ["d-leaf"], currentTurnId: "turn-parent" });
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-leaf" }));
  await settle();
  steps.idleLeafHeader = headerStatus();
  steps.idleLeafStopPresent = Boolean(stopButton());
  steps.idleLeafPlaceholder = editorEl()?.getAttribute("aria-placeholder");
  setDraft("focus on the cache module");
  await settle();
  check(sendButton() && !sendButton().disabled, "send button not enabled with a draft");
  flushSync(() => sendButton().click());
  await settle();
  steps.afterSteerDraft = draftValue();

  // 3) Image paste -> strip preview -> viewer -> remove -> image-only steer.
  pasteImage();
  await settle();
  const tileImg = () => footerEl()?.querySelector(".composer-attachment-image");
  steps.tilePresent = Boolean(tileImg());
  steps.tileSrc = tileImg()?.getAttribute("src") || null;
  const tileOpen = footerEl()?.querySelector(".composer-attachment-open");
  check(tileOpen, "attachment tile open action missing");
  flushSync(() => tileOpen.click());
  await settle();
  const previewDialog = document.querySelector("dialog.composer-image-preview");
  steps.previewOpened = Boolean(previewDialog) &&
    previewDialog.querySelector("img")?.getAttribute("src") === steps.tileSrc;
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  previewDialog?.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true }));
  previewDialog?.querySelector("header button")?.click();
  await settle();
  flushSync(() => footerEl()?.querySelector(".composer-attachment-remove")?.click());
  await settle();
  steps.afterRemoveTiles = footerEl()?.querySelectorAll(".composer-attachment-tile").length ?? null;
  await pasteImage();
  await settle();
  steps.repasted = Boolean(tileImg());
  check(sendButton() && !sendButton().disabled, "image-only send not enabled");
  flushFlush();
  function flushFlush() { flushSync(() => sendButton().click()); }
  await settle();
  steps.afterImageSteerTiles = footerEl()?.querySelectorAll(".composer-attachment-tile").length ?? null;

  // 4) Stale running marker under an authoritative empty executing set:
  //    the tab reads settled and continues rather than steering.
  seed(both(leafRunning), { running: false, executing: [] });
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-leaf" }));
  await settle();
  steps.staleHeader = headerStatus();
  steps.stalePlaceholder = editorEl()?.getAttribute("aria-placeholder");
  setDraft("also check eviction");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  steps.afterContinueDraft = draftValue();

  // 5) Request-lock race: send #1 in flight, tab switches away and back,
  //    send #2 starts; send #1 settling late keeps draft #2 and its lock.
  seed(both(leafRunning), { running: false, executing: ["d-leaf"], currentTurnId: "turn-parent" });
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-leaf" }));
  await settle();
  const d1 = deferNext();
  setDraft("first");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  rerender(React.createElement(SubagentTranscriptTab, { delegationId: "d-nexus" }));
  await settle();
  rerender(React.createElement(SubagentTranscriptTab, { delegationId: "d-leaf" }));
  await settle();
  steps.switchedDraftBeforeSecond = draftValue();
  const d2 = deferNext();
  setDraft("second");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  d1.resolve({ ok: true, data: { accepted: true, delegationId: "d-leaf" } });
  await settle();
  steps.lateResponseDraft = draftValue();
  steps.lateResponseLocked = editorEl()?.getAttribute("contenteditable") === "false" || Boolean(sendButton()?.disabled);
  d2.resolve({ ok: true, data: { accepted: true, delegationId: "d-leaf" } });
  await settle();
  steps.afterSecondDraft = draftValue();

  // 5b) A newer edit during a send is kept when that send succeeds.
  const d3 = deferNext();
  setDraft("first");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  forceDraft("first plus more");
  await settle();
  d3.resolve({ ok: true, data: { accepted: true, delegationId: "d-leaf" } });
  await settle();
  steps.raceDraft = draftValue();

  // 5c) Lost acknowledgement: the boundary executed the send but the reply
  //     never arrived. Retrying the untouched draft must reuse the same
  //     request identity (messageId + expectedTurnId) so the runtime's
  //     messageId idempotency absorbs the retry instead of duplicating the
  //     steer. After a successful ack the same text is a new intent (new
  //     id), and editing the text after a loss is also a new intent.
  seed(both(leafRunning), { running: false, executing: ["d-leaf"], currentTurnId: "turn-parent" });
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-leaf" }));
  await settle();
  loseNextAck = true;
  setDraft("retry me");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  steps.lostAckDraft = draftValue();
  flushSync(() => sendButton().click());
  await settle();
  steps.afterRetryDraft = draftValue();
  setDraft("retry me");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  loseNextAck = true;
  setDraft("edited intent");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  steps.lostEditedDraft = draftValue();
  setDraft("edited intent more");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  steps.retrySameId =
    calls[7].payload.messageId === calls[6].payload.messageId &&
    calls[7].payload.expectedTurnId === calls[6].payload.expectedTurnId &&
    calls[7].payload.content === "retry me";
  steps.newIntentNewId = calls[8].payload.messageId !== calls[6].payload.messageId;
  steps.editedNewId = calls[10].payload.messageId !== calls[9].payload.messageId;

  // 5d) Lost ack crosses a background mode flip: the steer executed but its
  //     ack was lost, then the run ends (the detail auto-follows the settled
  //     chain) with the draft untouched. Retrying must replay the original
  //     steer identity — never silently become a continue that starts a new
  //     model run.
  seed(both(leafRunning), { running: false, executing: ["d-leaf"], currentTurnId: "turn-parent" });
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-leaf" }));
  await settle();
  loseNextAck = true;
  setDraft("steer retry me");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  steps.crossSteerLostDraft = draftValue();
  seed(both(leafDone), { running: false, executing: [], currentTurnId: "turn-2" });
  await settle();
  steps.crossSteerSettledHeader = headerStatus();
  flushSync(() => sendButton().click());
  await settle();
  steps.crossSteerPinned =
    calls[12].channel === "pi-desktop/agent/steer-subagent" &&
    calls[12].payload.messageId === calls[11].payload.messageId &&
    calls[12].payload.expectedTurnId === "turn-parent" &&
    calls[12].payload.delegationId === "d-leaf" &&
    calls[12].payload.content === "steer retry me";

  // 5e) Mirror image: a continue executed but its ack was lost, and the
  //     accepted continue started a new run (the view reads running).
  //     Retrying the untouched draft must replay the original continue
  //     identity — never steer the new run with the same text.
  seed(both(leafDone), { running: false, executing: [] });
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-leaf" }));
  await settle();
  loseNextAck = true;
  setDraft("continue retry me");
  await settle();
  flushSync(() => sendButton().click());
  await settle();
  steps.crossContinueLostDraft = draftValue();
  seed(both(leafRunning), { running: false, executing: ["d-leaf"], currentTurnId: "turn-parent" });
  await settle();
  steps.crossContinueRunningHeader = headerStatus();
  flushSync(() => sendButton().click());
  await settle();
  steps.crossContinuePinned =
    calls[14].channel === "pi-desktop/agent/continue-subagent" &&
    calls[14].payload.messageId === calls[13].payload.messageId &&
    calls[14].payload.expectedTurnId === undefined &&
    calls[14].payload.delegationId === "d-leaf" &&
    calls[14].payload.content === "continue retry me";

  // 6) Switching to another delegation never carries the draft across.
  rerender(React.createElement(SubagentTranscriptTab, { delegationId: "d-nexus" }));
  await settle();
  steps.switchedDraft = draftValue();

  // 7) Nexus's own Task row inside its scoped transcript is the leaf's task
  //    card, and clicking it opens the leaf's tab.
  const leafAsNexusChild = { ...leafRunning, parentToolCallId: "call-nexus", agentName: "nexus" };
  seed([nexusDone, childAnswer("a1", "call-nexus", "coordinated"), leafAsNexusChild, childAnswer("a2", "call-leaf", "scanning")], { running: true, executing: ["d-leaf"], currentTurnId: "turn-parent" });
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

  // 8) Sidecar-crash contract at the renderer: an authoritative empty
  //    status ({isRunning:false, executingDelegationIds:[]}) delivered as
  //    a status agent event retires the stale running snapshot — the dock
  //    hides, the detail reads Stopped (aborted) with no Stop/steer, even
  //    though the persisted Task marker still says running.
  seed(both(leafRunning), { running: true, executing: ["d-leaf"], currentTurnId: "turn-parent" });
  mount(React.createElement(SubagentDock, { sessionId: "s1" }));
  await settle();
  steps.crashDockBefore = Boolean(document.querySelector(".subagent-dock-header"));
  useAppStore.getState().handleAgentEvent({
    sessionId: "s1", turnId: "turn-crash", ts: Date.parse(AT),
    event: { type: "status", status: { sessionId: "s1", isRunning: false, pendingToolConfirmations: 0, executingDelegationIds: [] } },
  });
  await settle();
  steps.crashDockAfter = Boolean(document.querySelector(".subagent-dock-header"));
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-leaf" }));
  await settle();
  steps.crashHeader = headerStatus();
  steps.crashStopPresent = Boolean(stopButton());
  steps.crashPlaceholder = editorEl()?.getAttribute("aria-placeholder");

  steps.calls = calls;
  steps.passed =
    steps.summary.includes("1 subagent running") &&
    JSON.stringify(steps.openCalls) === JSON.stringify(["d-leaf"]) &&
    steps.idleLeafHeader === "Running" &&
    steps.idleLeafStopPresent === true &&
    (steps.idleLeafPlaceholder || "").includes("Message the running subagent") &&
    steps.afterSteerDraft === "" &&
    steps.tilePresent === true &&
    steps.tileSrc === "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR4nGNgAAIAAAUAAXpeqz8AAAAASUVORK5CYII=" &&
    steps.previewOpened === true &&
    steps.afterRemoveTiles === 0 &&
    steps.repasted === true &&
    steps.afterImageSteerTiles === 0 &&
    steps.staleHeader !== "Running" &&
    (steps.stalePlaceholder || "").includes("follow-up") &&
    steps.afterContinueDraft === "" &&
    steps.switchedDraftBeforeSecond === "" &&
    steps.lateResponseDraft === "second" &&
    steps.lateResponseLocked === true &&
    steps.afterSecondDraft === "" &&
    steps.raceDraft === "first plus more" &&
    steps.switchedDraft === "" &&
    steps.nestedCardText.includes("Scan the cache module") &&
    steps.nestedCardOpened === true &&
    calls.length === 15 &&
    steps.crossSteerLostDraft === "steer retry me" &&
    steps.crossSteerSettledHeader !== "Running" &&
    steps.crossSteerPinned === true &&
    steps.crossContinueLostDraft === "continue retry me" &&
    steps.crossContinueRunningHeader === "Running" &&
    steps.crossContinuePinned === true &&
    steps.crashDockBefore === true &&
    steps.crashDockAfter === false &&
    steps.crashHeader === "Stopped" &&
    steps.crashStopPresent === false &&
    (steps.crashPlaceholder || "").includes("follow-up") &&
    steps.lostAckDraft === "retry me" &&
    steps.afterRetryDraft === "" &&
    steps.retrySameId === true &&
    steps.newIntentNewId === true &&
    steps.lostEditedDraft === "edited intent" &&
    steps.editedNewId === true &&
    calls[0].channel === "pi-desktop/agent/steer-subagent" &&
    calls[0].payload.sessionId === "s1" && calls[0].payload.delegationId === "d-leaf" &&
    calls[0].payload.content === "focus on the cache module" &&
    calls[0].payload.expectedTurnId === "turn-parent" &&
    typeof calls[0].payload.messageId === "string" && calls[0].payload.messageId.length >= 32 &&
    calls[1].channel === "pi-desktop/agent/steer-subagent" &&
    calls[1].payload.content === "" &&
    Array.isArray(calls[1].payload.attachments) && calls[1].payload.attachments.length === 1 &&
    calls[1].payload.attachments[0].kind === "image" &&
    calls[2].channel === "pi-desktop/agent/continue-subagent" &&
    calls[2].payload.content === "also check eviction" &&
    calls[3].payload.content === "first" &&
    calls[4].payload.content === "second" &&
    calls[5].payload.content === "first";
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

test("nested dock row opens the leaf tab; shared composer steer/continue, images, and races behave", {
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
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; img-src \'self\' data:; style-src \'self\' \'unsafe-inline\'"><div id="root"></div><script type="module" src="renderer.js"></script>');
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
    assert.equal(result.calls[0].payload.expectedTurnId, "turn-parent");
    assert.equal(result.calls[1].payload.attachments.length, 1);
    assert.equal(result.calls[2].channel, "pi-desktop/agent/continue-subagent");
    assert.equal(result.lateResponseDraft, "second");
    assert.equal(result.raceDraft, "first plus more");
  } finally { await rm(temp, { recursive: true, force: true }); }
});
