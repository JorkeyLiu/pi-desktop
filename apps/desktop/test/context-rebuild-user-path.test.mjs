import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

// The task-context rebuild user path, rendered in a real DOM against the real
// store, the real inspector, and the real transcript projection. The host is a
// recording stub: every assertion about "one request", "queued", "applied",
// "failed", "stale session", and "newest marker only" is made on observable UI
// and store state, never on a source regex.
// Screenshots are captured per step into CONTEXT_REBUILD_SHOT_DIR when the
// runner provides it, otherwise into a temporary directory outside the repo.

const root = repositoryRoot();
const shotDir = process.env.CONTEXT_REBUILD_SHOT_DIR;
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { contextCompactionMark, IPC } from "@pi-desktop/shared";
import "../../apps/desktop/src/styles/tokens.css";
import "../../apps/desktop/src/styles/base.css";
import "../../apps/desktop/src/styles/messages.css";
import "../../apps/desktop/src/styles/ui-kit.css";
import { ContextUsageInspector } from "../../apps/desktop/src/components/ContextUsageInspector";
import { TranscriptHistory } from "../../apps/desktop/src/features/chat/transcript/AssistantTurn";
import { buildTranscriptEntries } from "../../apps/desktop/src/lib/assistant-turns";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const enCatalog = flattenCatalog(catalogs.en);
const zhCatalog = flattenCatalog(catalogs["zh-CN"]);
await i18n.use(initReactI18next).init({
  lng: "en",
  keySeparator: false,
  fallbackLng: "en",
  resources: {
    en: { translation: enCatalog },
    "zh-CN": { translation: zhCatalog },
  },
  interpolation: { escapeValue: false },
});

const at = "2020-01-01T00:00:00Z";
const calls = [];
const toasts = [];
let replyMode = "accept";
let deferredReply = null;
window.piDesktop = {
  platform: "linux",
  on() { return function () {}; },
  invoke(channel, payload) {
    calls.push({ channel: channel, payload: payload });
    if (channel === IPC.invoke.agentRebuildContext) {
      if (replyMode === "defer") {
        return new Promise(function (resolve) { deferredReply = resolve; });
      }
      if (replyMode === "reject") return Promise.resolve({ ok: true, data: { accepted: false } });
      if (replyMode === "throw") {
        return Promise.resolve({ ok: false, error: { code: "REBUILD_FAILED", message: "host refused" } });
      }
      return Promise.resolve({ ok: true, data: { accepted: true } });
    }
    return Promise.resolve({ ok: true, data: { entries: [] } });
  },
};

const frame = () => new Promise(requestAnimationFrame);
async function settle() {
  await frame();
  await frame();
  await frame();
}
function check(condition, message) {
  if (!condition) throw new Error(message);
}
const rebuildCalls = () => calls.filter((call) => call.channel === IPC.invoke.agentRebuildContext);
const toastTexts = () => toasts.map((entry) => entry.message);
const lastToast = () => toasts[toasts.length - 1];

useAppStore.setState({
  showToast: (message, options) => { toasts.push({ message: message, variant: options && options.variant }); },
  refreshQueuedPrompts: async () => {},
  refreshSessions: async () => {},
});

const session = (id, extra) => Object.assign({
  id: id, title: "Task " + id, messageCount: 3, agentId: "agent", mode: "agent",
  thinkingLevel: "medium", permissionMode: "default", createdAt: at, updatedAt: at,
}, extra || {});
const message = (id, role, content) => ({ id: id, role: role, content: content, createdAt: at });
const usage = {
  inputTokens: 1200, outputTokens: 320, cacheReadTokens: 800, cacheWriteTokens: 0,
  reasoningTokens: 40, totalTokens: 1520,
};
const stats = (overrides) => Object.assign({
  version: 1, sourceMessages: 8, projectedMessages: 6, preservedUsers: 3,
  preservedAssistants: 3, droppedThinking: 2, toolReceipts: 1, hostedSearchReceipts: 0,
  delegations: 1, skillCalls: 0, askToolCalls: 0, todoWrites: 0, droppedMessages: 1,
  truncatedReceipts: 0,
}, overrides || {});
const taskFlowMark = (id, generation, overrides) => Object.assign({
  id: id, throughMessageId: "m3", generation: generation, summaryTokens: 0,
  summarized: false, strategy: "task_flow", taskFlow: stats(),
}, overrides || {});

const rootNode = createRoot(document.getElementById("root"));
const transcriptHost = document.createElement("section");
transcriptHost.className = "chat-transcript";
transcriptHost.id = "transcript";
document.body.appendChild(transcriptHost);
const transcriptRoot = createRoot(transcriptHost);

const inspector = () => document.querySelector(".context-inspector-rebuild");
const action = () => document.querySelector(".context-inspector-rebuild-action");
const rebuildRows = () => Array.from(document.querySelectorAll(".transcript-rebuild-row"));
const compactionRows = () => Array.from(document.querySelectorAll(".transcript-compaction-row"));

function mountInspector() {
  flushSync(function () {
    rootNode.render(React.createElement(ContextUsageInspector, {
      usage: usage, turnUsage: usage, contextWindow: 128000, tools: [],
    }));
  });
  // The inspector is click-toggled: open it once, and never toggle it closed
  // on a later remount for another session.
  if (!document.querySelector(".context-inspector-popover")) {
    const trigger = document.querySelector(".context-inspector-trigger");
    check(trigger, "context inspector trigger missing");
    flushSync(function () { trigger.click(); });
  }
  check(document.querySelector(".context-inspector-popover"), "inspector popover did not open");
}

function renderTranscript() {
  const state = useAppStore.getState();
  const projected = buildTranscriptEntries(state.messages, state.sessionCompactions[state.activeSessionId] || []);
  flushSync(function () {
    transcriptRoot.render(React.createElement(TranscriptHistory, {
      entries: projected.entries, isRunning: false,
    }));
  });
}

async function seed(locale) {
  window.__probeLocale = locale;
  calls.length = 0;
  toasts.length = 0;
  replyMode = "accept";
  deferredReply = null;
  await i18n.changeLanguage(locale);
  await settle();
  useAppStore.setState({
    activeSessionId: "s1",
    sessions: [session("s1")],
    messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
    sessionCompactions: {},
    pendingContextRebuilds: {},
    runningSessions: {},
    isRunning: false,
    sessionHistory: {},
    agentStatuses: {},
    latestTurnResults: {},
    sessionOutcomes: {},
  });
  mountInspector();
  renderTranscript();
  check(inspector(), "rebuild action must be present for a local session");
  check(action().disabled === false, "idle local session must allow a rebuild");
  check(action().textContent === i18n.t("chat.contextRebuildAction"), "action label must be localized");
  check(action().getAttribute("title") === i18n.t("chat.contextRebuildActionTitle"), "action title must be localized");
  check(action().getAttribute("aria-label") === i18n.t("chat.contextRebuildActionTitle"), "action aria-label must be localized");
  check(inspector().getAttribute("data-rebuild-state") === "idle", "idle state expected");
  return { label: action().textContent, state: inspector().getAttribute("data-rebuild-state") };
}

function ensureInspector(where) {
  if (!inspector()) mountInspector();
  check(
    inspector(),
    "inspector missing after " + where + " for " + (window.__probeLocale || "?") +
      "; pending=" + JSON.stringify(useAppStore.getState().pendingContextRebuilds),
  );
  return inspector();
}
async function clickRebuildFromInspector() {
  if (!action()) mountInspector();
  check(action(), "rebuild action missing");
  flushSync(function () { action().click(); });
  await settle();
  await settle();
}

const probe = {
  seed,
  async queued() {
    // Streaming must not block the click: the runtime queues to its own safe
    // boundary, and the renderer must not pre-empt that with a busy gate.
    useAppStore.setState({
      isRunning: true,
      runningSessions: { s1: true },
    });
    await clickRebuildFromInspector();
    const requests = rebuildCalls();
    check(requests.length === 1, "exactly one rebuild request expected, saw " + requests.length);
    check(requests[0].payload.sessionId === "s1", "request must carry the active session id");
    check(lastToast().message === i18n.t("contextRebuild.queued"), "queued toast expected: " + JSON.stringify(toastTexts()));
    check(!toastTexts().includes(i18n.t("contextRebuild.completed")), "the reply must not report success");
    check(ensureInspector("queued").getAttribute("data-rebuild-state") === "queued", "queued state expected");
    check(useAppStore.getState().pendingContextRebuilds.s1.phase === "queued", "store pending phase must be queued");
    // Double invocation: the public action refuses locally, no second request.
    await useAppStore.getState().rebuildContext();
    check(rebuildCalls().length === 1, "a second click must not reach the host");
    check(lastToast().message === i18n.t("contextRebuild.alreadyPending"), "already-pending toast expected");
    return ensureInspector("queued-return").getAttribute("data-rebuild-state");
  },
  async applying() {
    useAppStore.getState().handleAgentEvent({
      sessionId: "s1", ts: Date.now(),
      event: { type: "compaction_start", reason: "manual", strategy: "task_flow" },
    });
    await settle();
    check(ensureInspector("applying").getAttribute("data-rebuild-state") === "applying", "applying state expected");
    const pending = useAppStore.getState().pendingContextRebuilds.s1;
    check(pending.phase === "applying", "store phase must be applying");
    check(pending.ownsRun === false, "a rebuild inside a live turn must not own the run state");
    check(useAppStore.getState().runningSessions.s1 === true, "the live turn must keep running");
    return ensureInspector("applying-return").getAttribute("data-rebuild-state");
  },
  async applied(withEvidence) {
    const mark = taskFlowMark("cp1", 1);
    useAppStore.getState().handleAgentEvent({
      sessionId: "s1", ts: Date.now(),
      event: { type: "compaction_end", reason: "manual", ok: true, strategy: "task_flow", mark: mark, willRetry: false },
    });
    await settle();
    check(useAppStore.getState().pendingContextRebuilds.s1 === undefined, "settlement must clear pending");
    check(lastToast().message === i18n.t("contextRebuild.completed"), "completed toast expected: " + JSON.stringify(toastTexts()));
    check(!toastTexts().some((text) => text.indexOf("Context compacted") === 0), "ordinary compaction copy must not fire for a rebuild");
    check(useAppStore.getState().runningSessions.s1 === true, "the rebuild in a live turn must not end the turn");
    renderTranscript();
    const rows = rebuildRows();
    check(rows.length === 1, "exactly one rebuild marker expected, saw " + rows.length);
    check(rows[0].getAttribute("data-checkpoint-id") === "cp1", "marker must name the installed checkpoint");
    check(rows[0].querySelector(".transcript-rebuild-label").textContent === i18n.t("chat.contextRebuildRow"), "marker label must be localized");
    check(!rows[0].querySelector(".transcript-rebuild-body"), "marker starts collapsed");
    check(!document.body.textContent.includes("Task flow checkpoint"), "the fixed marker must never read as a task narrative");
    if (withEvidence) {
      rows[0].scrollIntoView({ block: "center" });
      await settle();
      const headRect = rows[0].getBoundingClientRect();
      check(headRect.width > 0 && headRect.height > 0, "the collapsed marker must occupy layout");
      check(headRect.bottom > 0 && headRect.top < window.innerHeight, "the collapsed marker must be inside the viewport");
    }
    return rows.length;
  },
  async expanded() {
    const head = rebuildRows()[0].querySelector(".transcript-rebuild-head");
    flushSync(function () { head.click(); });
    const body = rebuildRows()[0].querySelector(".transcript-rebuild-body");
    check(body, "expanded body missing");
    check(head.getAttribute("aria-expanded") === "true", "aria-expanded must follow the disclosure");
    const fact = (key) => body.querySelector('[data-fact="' + key + '"]');
    check(fact("boundary"), "boundary fact expected");
    check(fact("sourceMessages").textContent === new Intl.NumberFormat(i18n.language).format(8), "source message count expected");
    check(fact("preservedUsers").textContent === new Intl.NumberFormat(i18n.language).format(3), "preserved user count expected");
    check(fact("preservedAssistants"), "preserved assistant count expected");
    check(fact("toolReceipts"), "tool receipt count expected");
    check(fact("delegations"), "delegation count expected when nonzero");
    check(!fact("truncated"), "receipt-only counts must not read as truncated original content");
    check(!body.textContent.includes("truncated"), "no truncation copy in the expanded marker");
    body.scrollIntoView({ block: "center" });
    await settle();
    const bodyRect = body.getBoundingClientRect();
    check(bodyRect.width > 0 && bodyRect.height > 0, "the expanded counts must occupy layout");
    const hit = document.elementFromPoint(bodyRect.left + bodyRect.width / 2, bodyRect.top + 12);
    check(hit && body.contains(hit), "the expanded counts must be visible where they are laid out");
    check(getComputedStyle(body.querySelector(".transcript-rebuild-facts")).display === "grid", "the fact grid must use the real stylesheet");
    return {
      facts: Array.from(body.querySelectorAll("dd")).map((node) => node.getAttribute("data-fact")),
      rect: { width: bodyRect.width, height: bodyRect.height },
      label: head.textContent,
    };
  },
  async failure() {
    mountInspector();
    replyMode = "accept";
    await clickRebuildFromInspector();
    check(rebuildCalls().length === 2, "second rebuild request expected");
    useAppStore.getState().handleAgentEvent({
      sessionId: "s1", ts: Date.now(),
      event: { type: "compaction_start", reason: "manual", strategy: "task_flow" },
    });
    useAppStore.getState().handleAgentEvent({
      sessionId: "s1", ts: Date.now(),
      event: { type: "compaction_end", reason: "manual", ok: false, strategy: "task_flow", willRetry: false,
        error: { code: "CONTEXT_COMPACTION_FAILED", message: "rebuild exploded" } },
    });
    await settle();
    check(useAppStore.getState().pendingContextRebuilds.s1 === undefined, "failure must clear pending");
    check(lastToast().message === "rebuild exploded", "failure must surface the host message: " + JSON.stringify(toastTexts()));
    check(lastToast().variant === "error", "failure toast must be an error");
    return lastToast();
  },
  async plainCompaction() {
    replyMode = "accept";
    useAppStore.setState({ runningSessions: {}, isRunning: false });
    await clickRebuildFromInspector();
    check(useAppStore.getState().pendingContextRebuilds.s1.phase === "queued", "pending must be queued");
    // An ordinary /compact finishing beside the queued rebuild is a different
    // request: it must neither settle nor toast as this one.
    const ordinary = { id: "cp-ordinary", throughMessageId: "m3", generation: 2, summaryTokens: 120,
      summarized: true, strategy: "summary" };
    useAppStore.getState().handleAgentEvent({
      sessionId: "s1", ts: Date.now(),
      event: { type: "compaction_start", reason: "manual", strategy: "summary" },
    });
    useAppStore.getState().handleAgentEvent({
      sessionId: "s1", ts: Date.now(),
      event: { type: "compaction_end", reason: "manual", ok: true, strategy: "summary", mark: ordinary, willRetry: false },
    });
    toasts.length = 0;
    await settle();
    check(useAppStore.getState().pendingContextRebuilds.s1.phase === "queued", "an ordinary compaction must not settle the rebuild");
    check(!toastTexts().includes(i18n.t("contextRebuild.completed")), "no rebuild success from an ordinary compaction");
    renderTranscript();
    check(compactionRows().length >= 1, "ordinary compaction rows must still render");
    const summaryRow = compactionRows()[compactionRows().length - 1];
    check(summaryRow.querySelector(".transcript-compaction-label").textContent === i18n.t("chat.compactionRow", { times: 2 }),
      "ordinary compaction label text changed");
    check(summaryRow.querySelector(".transcript-compaction-detail").textContent.includes("120"), "ordinary summary detail changed");
    // Settle the queued rebuild through its own family.
    useAppStore.getState().handleAgentEvent({
      sessionId: "s1", ts: Date.now(),
      event: { type: "compaction_start", reason: "manual", strategy: "task_flow" },
    });
    useAppStore.getState().handleAgentEvent({
      sessionId: "s1", ts: Date.now(),
      event: { type: "compaction_end", reason: "manual", ok: true, strategy: "task_flow",
        mark: taskFlowMark("cp2", 3), willRetry: false },
    });
    await settle();
    return useAppStore.getState().pendingContextRebuilds;
  },
  async staleSession() {
    useAppStore.setState({
      activeSessionId: "s1",
      sessions: [session("s1"), session("s2")],
      messages: [message("m1", "user", "first")],
      runningSessions: {},
      isRunning: false,
    });
    replyMode = "defer";
    const before = toasts.length;
    const inFlight = useAppStore.getState().rebuildContext();
    await settle();
    check(rebuildCalls().length >= 1, "stale scenario needs a request");
    check(useAppStore.getState().pendingContextRebuilds.s1, "request must be pending while in flight");
    useAppStore.setState({ activeSessionId: "s2" });
    check(deferredReply, "reply resolver missing");
    deferredReply({ ok: true, data: { accepted: true } });
    await inFlight;
    await settle();
    check(useAppStore.getState().pendingContextRebuilds.s1 === undefined, "a reply for a closed view must not leave pending state");
    check(useAppStore.getState().pendingContextRebuilds.s2 === undefined, "no pending state may land on another session");
    check(toasts.length === before, "no toast may be attributed to the session that is now open");
    // An event for another session must not settle anything either.
    useAppStore.getState().handleAgentEvent({
      sessionId: "s2", ts: Date.now(),
      event: { type: "compaction_end", reason: "manual", ok: true, strategy: "task_flow",
        mark: taskFlowMark("cp-other", 1, { throughMessageId: "m2" }), willRetry: false },
    });
    await settle();
    check(useAppStore.getState().pendingContextRebuilds.s1 === undefined, "cross-session event must not create pending state");
    replyMode = "accept";
    return Object.keys(useAppStore.getState().pendingContextRebuilds);
  },
  async multipleRebuilds() {
    useAppStore.setState({
      activeSessionId: "s1",
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
    });
    const ordinary = { id: "cp0", throughMessageId: "m2", generation: 1, summaryTokens: 90, summarized: true, strategy: "summary" };
    useAppStore.setState({
      sessionCompactions: { s1: [ordinary, taskFlowMark("cpA", 2), taskFlowMark("cpB", 3)] },
      pendingContextRebuilds: {},
    });
    renderTranscript();
    const chain = useAppStore.getState().sessionCompactions.s1;
    check(chain.length === 3, "the store must keep the whole checkpoint chain");
    const rows = rebuildRows();
    check(rows.length === 1, "only the newest rebuild may render, saw " + rows.length);
    check(rows[0].getAttribute("data-checkpoint-id") === "cpB", "the newest rebuild must be the rendered one");
    check(compactionRows().length === 1, "ordinary compaction history must still render exactly once");
    return { chain: chain.length, rebuildRows: rows.length, compactionRows: compactionRows().length };
  },
  async reloadRestored() {
    const record = (id, generation, summary) => ({
      id: id, throughMessageId: "m3", summary: summary, retainedTail: [],
      details: { strategy: "task_flow", generation: generation, taskFlow: stats() },
      providerId: "p", modelId: "m", createdAt: at,
    });
    const restored = contextCompactionMark(record("cp-restored", 4, "Task flow checkpoint rebuilt"));
    check(restored.strategy === "task_flow", "a durable task-flow record must restore its strategy");
    check(restored.taskFlow && restored.taskFlow.sourceMessages === 8, "a durable record must restore its counts");
    check(typeof restored.summaryTokens === "number", "the mark must carry its own summary size");
    useAppStore.setState({
      sessionCompactions: { s1: [restored] },
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
    });
    renderTranscript();
    const rows = rebuildRows();
    check(rows.length === 1, "a restored checkpoint must render its marker");
    const head = rows[0].querySelector(".transcript-rebuild-head");
    flushSync(function () { head.click(); });
    const body = rows[0].querySelector(".transcript-rebuild-body");
    check(body.querySelector('[data-fact="sourceMessages"]'), "restored marker must expand its counts");
    check(!body.querySelector('[data-fact="truncated"]'), "restored marker must not render a receipt-only count");
    check(!document.body.textContent.includes("Task flow checkpoint rebuilt"), "the persisted fixed marker must not surface as a narrative");
    check(rebuildRows()[0].querySelector(".transcript-rebuild-label").textContent === i18n.t("chat.contextRebuildRow"),
      "restored marker label must be localized");
    return restored.summaryTokens;
  },
  async remoteSession() {
    useAppStore.setState({
      activeSessionId: "remote:s3",
      sessions: [session("remote:s3", { source: "remote", id: "remote:s3",
        capabilities: { canPrompt: true, canStop: true, canRefresh: true, canReadWorkspace: true } })],
      messages: [message("r1", "user", "remote prompt"), message("r2", "assistant", "remote answer")],
      sessionCompactions: {}, pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    mountInspector();
    check(inspector(), "a remote session with canPrompt must expose the rebuild control");
    const before = rebuildCalls().length;
    await clickRebuildFromInspector();
    const requests = rebuildCalls();
    check(requests.length === before + 1, "a remote rebuild must be routed to the host");
    check(requests[requests.length - 1].payload.sessionId === "remote:s3", "remote request must carry the remote session id");
    check(lastToast().message === i18n.t("contextRebuild.queued"), "remote queued toast expected");
    return requests[requests.length - 1];
  },
  async nativeSession() {
    useAppStore.setState({
      activeSessionId: "native:s4",
      sessions: [session("native:s4", { source: "pi-native", id: "native:s4", readOnlyReason: "native-owner" })],
      messages: [message("n1", "user", "native")],
      pendingContextRebuilds: {},
    });
    mountInspector();
    check(!inspector(), "a pi-native session must not expose a rebuild control");
    const before = rebuildCalls().length;
    toasts.length = 0;
    await useAppStore.getState().rebuildContext();
    check(rebuildCalls().length === before, "a pi-native session must not send a request");
    check(lastToast() && lastToast().message === i18n.t("contextRebuild.unsupported"), "unsupported toast expected");
    return lastToast();
  },
  async emptySession() {
    useAppStore.setState({
      activeSessionId: "s5",
      sessions: [session("s5", { id: "s5" })],
      messages: [],
      pendingContextRebuilds: {},
    });
    mountInspector();
    check(inspector(), "an empty local session keeps the control visible");
    check(action().disabled, "an empty transcript disables the control");
    const before = rebuildCalls().length;
    toasts.length = 0;
    await useAppStore.getState().rebuildContext();
    check(rebuildCalls().length === before, "an empty transcript must not send a request");
    check(lastToast() && lastToast().message === i18n.t("contextRebuild.nothingToRebuild"), "nothing-to-rebuild toast expected");
    return lastToast();
  },
};
window.probe = probe;
window.__shotReady = true;
`;

test("context rebuild user path: button, pending, applied marker, failure, plain compaction, stale session, newest-only, restore, remote, native, empty", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(root, "apps/desktop/.context-rebuild-ui-"));
  // Screenshots go to an OS temp directory unless the runner names one, so a
  // run without CONTEXT_REBUILD_SHOT_DIR never writes artifacts into the
  // checkout. The directory stays behind for inspection and is logged below.
  const shots = shotDir ?? (await mkdtemp(join(tmpdir(), "pi-desktop-context-rebuild-shots-")));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"),
      bundle: true,
      platform: "browser",
      format: "esm",
      jsx: "automatic",
      define: { "process.env.NODE_ENV": '"development"' },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        "@pi-desktop/shared-probe": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next"),
        "@pi-desktop/plugin-sdk": join(root, "packages/plugin-sdk/src"),
      },
      loader: { ".woff": "empty", ".woff2": "empty", ".ttf": "empty" },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(
      join(temp, "index.html"),
      '<!doctype html><meta charset="utf-8"><div id="root"></div><link rel="stylesheet" href="renderer.css"><script type="module" src="renderer.js"></script>',
    );
    console.log(`REBUILD_SHOTS_DIR ${shots}`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const { writeFile } = require("node:fs/promises");
const path = require("node:path");
const shotDir = ${JSON.stringify(shots)};
app.setPath("userData", path.join(__dirname, "profile"));
async function capture(win, name) {
  await win.webContents.executeJavaScript("new Promise(function (resolve) { requestAnimationFrame(function () { requestAnimationFrame(resolve); }); })");
  const image = await win.webContents.capturePage();
  await writeFile(path.join(shotDir, "context-rebuild-" + name + ".png"), image.toPNG());
}
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: true, width: 900, height: 760, x: -2000, y: 0,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const run = async (expression) => {
      try {
        return await win.webContents.executeJavaScript(expression);
      } catch (error) {
        throw new Error(expression.slice(0, 60) + " -> " + (error && error.message ? error.message : String(error)));
      }
    };
    const results = {};
    for (const locale of ["zh-CN", "en"]) {
      results[locale] = [];
      results[locale].push({ step: "idle", value: await run("window.probe.seed(" + JSON.stringify(locale) + ")") });
      await capture(win, locale + "-inspector-idle");
      results[locale].push({ step: "queued", value: await run("window.probe.queued()") });
      await capture(win, locale + "-inspector-queued");
      results[locale].push({ step: "applying", value: await run("window.probe.applying()") });
      await capture(win, locale + "-inspector-applying");
      if (locale === "en") {
        results[locale].push({ step: "applied", value: await run("window.probe.applied(true)") });
        await capture(win, locale + "-transcript-collapsed");
        results[locale].push({ step: "expanded", value: await run("window.probe.expanded()") });
        await capture(win, locale + "-transcript-expanded");
      } else {
        // The transcript marker itself is captured once; the other locale still
        // settles the rebuild so later steps start from a clean pending map.
        results[locale].push({ step: "applied", value: await run("window.probe.applied(false)") });
      }
    }
    results.failure = await run("window.probe.failure()");
    results.plain = await run("window.probe.plainCompaction()");
    results.stale = await run("window.probe.staleSession()");
    results.multi = await run("window.probe.multipleRebuilds()");
    results.restore = await run("window.probe.reloadRestored()");
    results.remote = await run("window.probe.remoteSession()");
    results.native = await run("window.probe.nativeSession()");
    results.empty = await run("window.probe.emptySession()");
    console.log("REBUILD_PROBE " + JSON.stringify({ passed: true, results: results }));
    app.exit(0);
  } catch (error) {
    console.error(error && error.stack ? error.stack : String(error));
    app.exit(1);
  }
});`);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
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
    } finally {
      clearTimeout(timer);
    }
    assert.equal(code, 0, output.slice(-8000));
    const line = output.split(/\r?\n/).find((entry) => entry.startsWith("REBUILD_PROBE "));
    assert.ok(line, output.slice(-8000));
    const report = JSON.parse(line.slice("REBUILD_PROBE ".length));
    assert.equal(report.passed, true);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
