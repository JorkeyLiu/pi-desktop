import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

// The task-context rebuild user path — its undo, and the single rebuild line —
// rendered in a real DOM against the real store, the real inspector, and the
// real transcript projection. The host is a recording stub: every assertion
// about "one request", "queued", "applied", "failed", "stale session", "marker
// cleared", "nothing left to undo", "one row however many rebuilds" is made on
// observable UI and store state, never on a source regex.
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
import { contextCompactionMark, contextRebuildMode, formatCompactTokenCount, IPC } from "@pi-desktop/shared";
import "../../apps/desktop/src/styles/tokens.css";
import "../../apps/desktop/src/styles/base.css";
import "../../apps/desktop/src/styles/providers.css";
import "../../apps/desktop/src/styles/messages.css";
import "../../apps/desktop/src/styles/ui-kit.css";
import { ContextUsageInspector } from "../../apps/desktop/src/components/ContextUsageInspector";
import { TranscriptHistory } from "../../apps/desktop/src/features/chat/transcript/AssistantTurn";
import { buildTranscriptEntries } from "../../apps/desktop/src/lib/assistant-turns";
import { snapshotSequenceOf } from "../../apps/desktop/src/lib/snapshot-collections";
import { latestTurnContextInspector } from "../../apps/desktop/src/lib/latest-turn-context";
import { runPaletteCommand } from "../../apps/desktop/src/lib/commands";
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

// The undo channel is not published in the shared IPC map yet, so the fixture
// names the literal the renderer sends. When the contract lands this becomes
// IPC.invoke.agentUndoContextRebuild with the same value.
const REBUILD_CHANNEL = IPC.invoke.agentRebuildContext;
const UNDO_CHANNEL = "pi-desktop/agent/undoContextRebuild";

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
    if (channel === REBUILD_CHANNEL || channel === UNDO_CHANNEL) {
      if (replyMode === "defer") {
        return new Promise(function (resolve) { deferredReply = resolve; });
      }
      if (replyMode === "reject") return Promise.resolve({ ok: true, data: { accepted: false } });
      if (replyMode === "throw") {
        return Promise.resolve({ ok: false, error: { code: "CONTEXT_OPERATION_FAILED", message: "host refused" } });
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
// Bounded condition wait: polls the predicate once per rendered frame and
// only proceeds when the real DOM state satisfies it — never after a fixed
// number of frames. The deadline uses performance.now() so a frozen or
// mocked Date clock cannot stall or short-circuit the wait. On timeout the
// caller-supplied description reports the expected target and the actual UI.
async function waitForCondition(predicate, describeTimeout, timeoutMs) {
  const budgetMs = typeof timeoutMs === "number" ? timeoutMs : 10000;
  const deadline = performance.now() + budgetMs;
  for (;;) {
    let ready = false;
    try { ready = predicate() === true; } catch { ready = false; }
    if (ready) return;
    if (performance.now() >= deadline) throw new Error(describeTimeout());
    await frame();
  }
}
function check(condition, message) {
  if (!condition) throw new Error(message);
}
const rebuildCalls = () => calls.filter((call) => call.channel === REBUILD_CHANNEL);
const undoCalls = () => calls.filter((call) => call.channel === UNDO_CHANNEL);
const toastsText = () => toasts.map((entry) => entry.message);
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
const emptyUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
const stats = (overrides) => Object.assign({
  version: 1, sourceMessages: 8, projectedMessages: 6, preservedUsers: 3,
  preservedAssistants: 3, droppedThinking: 2, toolReceipts: 1, hostedSearchReceipts: 0,
  delegations: 1, skillCalls: 0, askToolCalls: 0, todoWrites: 0, droppedMessages: 1,
  truncatedReceipts: 0,
}, overrides || {});
const contextEstimate = (beforeTokens, afterTokens, overrides) => Object.assign({
  version: 1, beforeTokens: beforeTokens, afterTokens: afterTokens, measurement: "estimate",
}, overrides || {});
const rebuiltMetric = contextEstimate(100000, 72000);
const restoredMetric = contextEstimate(100000, 98000);
const taskFlowMark = (id, generation, overrides) => Object.assign({
  id: id, throughMessageId: "m3", generation: generation, summaryTokens: 0,
  summarized: false, strategy: "task_flow", taskFlow: stats(), contextUsage: rebuiltMetric,
}, overrides || {});
// The same checkpoint family, recorded with the projection it installed. A
// message-flow rebuild is one rebuild: one line, one undo, one chain.
const messageFlowMark = (id, generation, overrides) =>
  Object.assign(taskFlowMark(id, generation, overrides), { rebuildMode: "message_flow" });
const summaryMark = (id, generation, summaryTokens) => ({
  id: id, throughMessageId: "m3", generation: generation,
  summaryTokens: summaryTokens, summarized: true, strategy: "summary",
});
// An undo appends one inverse checkpoint. The renderer must never draw it as a
// compaction row, and the only thing it changes is whether a rebuild is in
// effect.
const restoreMark = (id, generation, undoOf) => ({
  id: id, throughMessageId: "m3", generation: generation, summaryTokens: 0,
  summarized: false, strategy: "context_restore", undoOf: undoOf,
  contextUsage: restoredMetric,
});

const commandRoot = document.getElementById("root");
const rootNode = createRoot(document.getElementById("root"));
const transcriptHost = document.createElement("section");
transcriptHost.className = "chat-transcript";
transcriptHost.id = "transcript";
document.body.appendChild(transcriptHost);
const transcriptRoot = createRoot(transcriptHost);

const footer = () => document.querySelector(".context-inspector-actions");
const rebuildBtn = () => document.querySelector(".context-inspector-rebuild-action");
const undoBtn = () => document.querySelector(".context-inspector-undo-action");
const statusLine = () => document.querySelector(".context-inspector-actions-status");
const rebuildRows = () => Array.from(document.querySelectorAll(".transcript-rebuild-row"));
const compactionRows = () => Array.from(document.querySelectorAll(".transcript-compaction-row"));
// The projection choice above the two actions. One shared segmented control
// names what a rebuild keeps: both options are the same request with a
// different mode, so the row states whichever one the panel currently offers.
const modeRow = () => document.querySelector(".context-inspector-mode");
const modeSegment = () => document.querySelector(".context-inspector-mode-segment");
const modeItems = () => Array.from(document.querySelectorAll(".context-inspector-mode-item"));
const modeHint = () => document.querySelector(".context-inspector-mode-hint");
const selectedMode = () => (modeRow() ? modeRow().getAttribute("data-rebuild-mode") : "missing");
function modeItemLabel(mode) {
  return i18n.t(mode === "message_flow" ? "chat.contextRebuildModeMessageFlow" : "chat.contextRebuildModeTaskFlow");
}
function modeItem(mode) {
  const label = modeItemLabel(mode);
  return modeItems().find((item) => item.textContent === label);
}
function modeHintText(mode) {
  return i18n.t(mode === "message_flow" ? "chat.contextRebuildModeMessageFlowHint" : "chat.contextRebuildModeTaskFlowHint");
}
// Everything the choice must say: which mode is offered, that both options are
// named and translated, that exactly one is checked, that the hint explains the
// offered mode, and that the rebuild itself is titled by it.
function expectMode(mode) {
  check(modeRow(), "the rebuild mode choice must be present");
  check(selectedMode() === mode, "the panel must offer " + mode + ", saw " + selectedMode());
  check(modeSegment(), "the mode choice must be one shared segmented control");
  check(modeSegment().getAttribute("role") === "radiogroup", "the mode choice must be a radio group");
  check(modeSegment().getAttribute("aria-label") === i18n.t("chat.contextRebuildModeLabel"),
    "the mode group must be labelled: " + modeSegment().getAttribute("aria-label"));
  const items = modeItems();
  check(items.length === 2, "two modes expected, saw " + items.length);
  check(items[0].textContent === modeItemLabel("task_flow"), "the task-flow option must be translated: " + items[0].textContent);
  check(items[1].textContent === modeItemLabel("message_flow"), "the message-flow option must be translated: " + items[1].textContent);
  check(items.every((item) => item.getAttribute("role") === "radio"), "both options must be radios");
  check(items.filter((item) => item.getAttribute("aria-checked") === "true").length === 1,
    "exactly one mode must be checked");
  check(modeItem(mode) && modeItem(mode).getAttribute("aria-checked") === "true",
    "the offered mode must be the checked one: " + mode);
  check(modeHint(), "the choice must explain itself");
  check(modeHint().textContent === modeHintText(mode), "the hint must describe the offered mode: " + modeHint().textContent);
  const expectedTitle = i18n.t(mode === "message_flow"
    ? "chat.contextRebuildActionTitleMessageFlow"
    : "chat.contextRebuildActionTitle");
  check(rebuildBtn().getAttribute("title") === expectedTitle, "the rebuild title must follow the mode: " + rebuildBtn().getAttribute("title"));
  check(rebuildBtn().getAttribute("aria-label") === expectedTitle, "the rebuild aria must follow the mode");
  return modeHint().textContent;
}
const state = () => (footer() ? footer().getAttribute("data-rebuild-state") : "missing");
// The inspector is mounted with a fixed 128k window, so the estimate figures
// below are the numbers the shared estimator derives from that window.
const INSPECTOR_WINDOW = 128000;
const estimateLabel = () => document.querySelector(".context-inspector-estimate");
const inspectorRoot = () => document.querySelector(".context-inspector");
const ringValue = () => document.querySelector(".context-inspector-ring-value").textContent;
const windowPercent = () => document.querySelector(".context-inspector-window-percent").textContent;
const providerValues = () => document.querySelector(".context-inspector-summary-values[data-provider-measured]");
// Operable-ready for a checkpoint the fixture just installed straight into
// the store: the transcript rebuild row for that checkpoint has rendered,
// the inspector's undo control is actually enabled (its accessible title is
// the can-undo one), and the inspector publishes that checkpoint's estimate.
// All three are real committed DOM, so the wait ends exactly when a user
// could act — whenever the frame-coalesced React subscription next renders.
async function waitForUndoableRebuild(checkpointId, afterTokens) {
  const ready = () => {
    const rows = rebuildRows();
    const undo = undoBtn();
    const root = inspectorRoot();
    return rows.length === 1
      && rows[0].getAttribute("data-checkpoint-id") === checkpointId
      && !!undo && undo.disabled === false
      && undo.getAttribute("title") === i18n.t("chat.contextUndoActionTitle")
      && !!root && root.getAttribute("data-estimate") === "true"
      && Number(root.getAttribute("data-estimate-after")) === afterTokens;
  };
  const describe = () => {
    const rows = rebuildRows();
    const undo = undoBtn();
    const root = inspectorRoot();
    const chain = (useAppStore.getState().sessionCompactions.s1 || []).map(function (mark) {
      return [mark.id, mark.strategy, mark.contextUsage && mark.contextUsage.afterTokens];
    });
    return "undoable rebuild never became operable: expected row checkpoint="
      + checkpointId + " with undo enabled and estimate-after=" + afterTokens
      + "; actual rows=" + JSON.stringify(rows.map(function (row) { return row.getAttribute("data-checkpoint-id"); }))
      + " undoDisabled=" + (undo ? String(undo.disabled) : "missing")
      + " undoTitle=" + (undo ? undo.getAttribute("title") : "missing")
      + " inspectorEstimate=" + (root && root.getAttribute("data-estimate"))
      + " inspectorEstimateAfter=" + (root && root.getAttribute("data-estimate-after"))
      + " rawChain=" + JSON.stringify(chain);
  };
  await waitForCondition(ready, describe);
}

// One shared reading of what the leading figures must say for an installed
// estimate: the panel is labelled as an estimate, the trigger ring and the
// window row lead with the checkpoint's after value, and the provider
// breakdown is untouched.
function expectEstimate(afterTokens) {
  const root = inspectorRoot();
  check(root, "inspector root missing");
  if (afterTokens === null) {
    check(root.getAttribute("data-estimate") === "false",
      "no estimate may be marked absent: " + root.getAttribute("data-estimate")
      + " after=" + root.getAttribute("data-estimate-after")
      + " marks=" + JSON.stringify((useAppStore.getState().sessionCompactions.s1 || []).map(function (mark) {
        return [mark.id, mark.strategy, mark.contextUsage];
      })));
    check(!estimateLabel(), "an estimate label must never appear without an estimate");
    return;
  }
  check(root.getAttribute("data-estimate") === "true",
    "the estimate must be marked installed, saw " + root.getAttribute("data-estimate")
    + " marks=" + JSON.stringify((useAppStore.getState().sessionCompactions.s1 || []).map(function (mark) {
      return [mark.id, mark.strategy, mark.contextUsage];
    })));
  check(Number(root.getAttribute("data-estimate-after")) === afterTokens,
    "the estimate must carry the checkpoint after value, saw " + root.getAttribute("data-estimate-after"));
  check(estimateLabel() && estimateLabel().textContent === i18n.t("chat.usageRebuildEstimate"),
    "the panel must say the leading figure is estimated: " + (estimateLabel() && estimateLabel().textContent));
  const usedPercent = Math.round((afterTokens / INSPECTOR_WINDOW) * 100);
  check(ringValue() === (100 - usedPercent) + "%",
    "the ring must show the estimated remaining capacity, saw " + ringValue());
  check(windowPercent() === usedPercent + "%",
    "the window row must show the estimated usage, saw " + windowPercent());
  // The trigger's accessible sentence names the estimate instead of passing the
  // checkpoint figure off as a provider measurement.
  const expectedAria = i18n.t("chat.usageContextAriaEstimated", {
    percent: 100 - usedPercent,
    count: formatCompactTokenCount(INSPECTOR_WINDOW - afterTokens),
    state: i18n.t("chat.usageContextAriaRemaining"),
  });
  check(document.querySelector(".context-inspector-trigger").getAttribute("aria-label") === expectedAria,
    "the trigger aria must name the estimate: " + document.querySelector(".context-inspector-trigger").getAttribute("aria-label"));
}

// The rebuild trace is one centred static line: no disclosure, no caret, no
// checkpoint marker, and the rounded saving only when the checkpoint recorded
// an improved estimate.
function expectStaticMarker(savings) {
  const rows = rebuildRows();
  check(rows.length === 1, "exactly one rebuild line expected, saw " + rows.length);
  const row = rows[0];
  check(row.getAttribute("role") === "separator", "the rebuild line must be a static separator");
  check(!row.querySelector("button"), "the rebuild line must expose no control");
  check(!row.querySelector("[aria-expanded]"), "the rebuild line must expose no disclosure state");
  check(!row.querySelector(".transcript-rebuild-caret, .transcript-rebuild-head, .transcript-rebuild-body"),
    "the rebuild line must not keep the old disclosure surfaces");
  const label = row.querySelector(".transcript-rebuild-label");
  check(label, "the rebuild line must keep its label");
  check(label.textContent.indexOf("#") < 0, "the rebuild line must not print a checkpoint number: " + label.textContent);
  check(label.textContent === (savings === null
    ? i18n.t("chat.contextRebuildRow")
    : i18n.t("chat.contextRebuildSavings", { percent: savings })),
    "marker label must read " + (savings === null ? "the plain row" : savings + "% savings") + ": " + label.textContent);
  check(row.getAttribute("data-estimate-savings") === (savings === null ? null : String(savings)),
    "marker must record the rounded saving it printed, saw " + row.getAttribute("data-estimate-savings"));
  return label.textContent;
}


function mountInspector(measuredUsage) {
  const shownUsage = measuredUsage || usage;
  flushSync(function () {
    rootNode.render(React.createElement(ContextUsageInspector, {
      usage: shownUsage, turnUsage: shownUsage, contextWindow: 128000, tools: [],
    }));
  });
  // A marker-only screenshot hides the inspector host and its app root; every
  // later mount brings both back before reading anything.
  commandRoot.style.display = "";
  const host = document.querySelector(".context-inspector");
  if (host) host.style.display = "";
  // Click-toggled: open once, and never toggle it closed on a later remount for
  // another session.
  if (!document.querySelector(".context-inspector-popover")) {
    const trigger = document.querySelector(".context-inspector-trigger");
    check(trigger, "context inspector trigger missing");
    flushSync(function () { trigger.click(); });
  }
  check(document.querySelector(".context-inspector-popover"), "inspector popover did not open");
}

function renderTranscript() {
  const snapshot = useAppStore.getState();
  const projected = buildTranscriptEntries(
    snapshot.messages,
    snapshot.sessionCompactions[snapshot.activeSessionId] || [],
  );
  flushSync(function () {
    transcriptRoot.render(React.createElement(TranscriptHistory, {
      entries: snapshotSequenceOf(projected.entries), isRunning: false,
    }));
  });
}

async function click(node) {
  check(node, "control missing");
  check(!node.disabled, "control must be enabled before clicking");
  flushSync(function () { node.click(); });
  await settle();
  await settle();
}

function send(sessionId, event) {
  useAppStore.getState().handleAgentEvent({ sessionId: sessionId, ts: Date.now(), event: event });
}

function expectStatus(key, argumentsObject) {
  check(statusLine(), "status line missing");
  check(statusLine().textContent === i18n.t(key, argumentsObject),
    "status must read " + key + ": " + statusLine().textContent);
}

function expectBothDisabled(reason) {
  check(rebuildBtn().disabled, "rebuild must be disabled while " + reason);
  check(undoBtn().disabled, "undo must be disabled while " + reason);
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
  // Both controls are always reachable in the panel footer, outside the chat
  // stream, whatever the transcript shows.
  check(footer(), "context action footer must be present for a local session");
  check(rebuildBtn(), "rebuild control missing");
  check(undoBtn(), "undo control missing");
  check(document.getElementById("transcript")
    .querySelectorAll(".context-inspector-rebuild-action, .context-inspector-undo-action").length === 0,
  "the inspector footer controls (.context-inspector-rebuild-action / .context-inspector-undo-action) may never live inside the transcript; the per-message anchored rebuild entry (MessageRebuildMenu) is the sanctioned exception and is covered by transcript-rebuild-menu.test.mjs");
  check(rebuildBtn().textContent === i18n.t("chat.contextRebuildAction"), "rebuild label must be localized");
  check(undoBtn().textContent === i18n.t("chat.contextUndoAction"), "undo label must be localized");
  check(rebuildBtn().getAttribute("title") === i18n.t("chat.contextRebuildActionTitle"), "rebuild title must be localized");
  // The projection choice sits with the two actions and states the default:
  // the panel has no setting, so an installed chain with no mode means the
  // original task-flow rebuild.
  check(modeRow(), "the rebuild mode choice must be present for a local session");
  const taskFlowHintText = expectMode("task_flow");
  check(taskFlowHintText === i18n.t("chat.contextRebuildModeTaskFlowHint"),
    "the default hint must describe the task flow: " + taskFlowHintText);
  check(modeItems().every((item) => item.disabled === false), "both modes must be selectable while idle");
  // Nothing to undo before a rebuild: the control explains itself instead of
  // disappearing.
  check(undoBtn().disabled, "undo must start disabled");
  check(undoBtn().getAttribute("title") === i18n.t("chat.contextUndoUnavailable"), "disabled undo must explain why");
  check(undoBtn().getAttribute("aria-label") === i18n.t("chat.contextUndoUnavailable"), "disabled undo aria must explain why");
  check(!statusLine(), "idle status line is hidden when nothing is undoable");
  check(footer().getAttribute("aria-label") === null && footer().getAttribute("role") === null,
    "aria group belongs to the row, not the footer wrapper");
  check(rebuildBtn().disabled === false, "idle local session must allow a rebuild");
  const row = document.querySelector(".context-inspector-actions-row");
  check(row && row.getAttribute("role") === "group", "actions must be one labelled group");
  check(row.getAttribute("aria-label") === i18n.t("chat.contextActionsLabel"), "group label must be localized");
  // Statistics stay above the footer, and the footer is visually separated.
  check(document.querySelectorAll(".context-inspector-kpis").length >= 1, "statistics must stay in the panel");
  check(document.querySelector(".context-inspector-window"), "context window row missing");
  const footerStyle = getComputedStyle(footer());
  check(footerStyle.borderTopWidth === "1px", "footer divider must be one pixel: " + footerStyle.borderTopWidth);
  check(footerStyle.paddingTop !== "0px", "footer must separate its controls from the statistics");
  const rebuildRect = rebuildBtn().getBoundingClientRect();
  const undoRect = undoBtn().getBoundingClientRect();
  check(rebuildRect.width > 90 && undoRect.width > 90, "controls must be wide enough to read");
  check(Math.abs(rebuildRect.width - undoRect.width) <= 1,
    "controls must share one width: " + rebuildRect.width + " vs " + undoRect.width);
  check(undoRect.left > rebuildRect.left, "undo follows rebuild");
  const popover = document.querySelector(".context-inspector-popover");
  const popRect = popover.getBoundingClientRect();
  check(popRect.left <= rebuildRect.left && undoRect.right <= popRect.right,
    "both controls must stay inside the panel");
  check(popover.scrollWidth <= popover.clientWidth + 1, "footer must not overflow the panel");
  check(state() === "idle", "idle state expected, saw " + state());
  // The choice lives inside the panel as one compact row: the pair sized to its
  // own labels, the hint taking the rest of the row, and neither pushing the
  // popover wider or taller.
  const modeRect = modeRow().getBoundingClientRect();
  const modeItemRects = modeItems().map((item) => item.getBoundingClientRect());
  check(modeRect.left >= popRect.left - 1 && modeRect.right <= popRect.right + 1,
    "the mode choice must stay inside the panel");
  check(modeRow().scrollWidth <= modeRow().clientWidth + 1,
    "the mode choice must not overflow its row: " + modeRow().scrollWidth + " / " + modeRow().clientWidth);
  check(modeItemRects.length === 2, "two mode options expected, saw " + modeItemRects.length);
  check(modeItemRects.every((rect) => rect.width > 0 && rect.height > 0), "both modes must be laid out");
  check(modeItemRects[0].right <= modeItemRects[1].left, "the two modes must not overlap");
  check(modeSegment().getBoundingClientRect().right <= popRect.right + 1, "the mode pair must stay inside the panel");
  check(modeRect.height <= 30, "the mode choice must stay one compact row: " + Math.round(modeRect.height));
  check(modeHint().getBoundingClientRect().height <= 24,
    "the hint must stay one line: " + Math.round(modeHint().getBoundingClientRect().height));
  check(modeHint().getBoundingClientRect().right <= popRect.right + 1, "the hint must stay inside the panel");
  return { label: rebuildBtn().textContent, undo: undoBtn().textContent, width: Math.round(rebuildRect.width), mode: selectedMode(), modeHeight: Math.round(modeRect.height) };
}

const probe = {
  seed,
  async rebuildQueued() {
    // Streaming must not block the click: the runtime queues to its own safe
    // boundary, and the renderer must not pre-empt that with a busy gate.
    useAppStore.setState({ isRunning: true, runningSessions: { s1: true } });
    await click(rebuildBtn());
    const requests = rebuildCalls();
    check(requests[0].payload.sessionId === "s1", "the rebuild request must name the session");
    check(lastToast().message === i18n.t("contextRebuild.queued"), "queued toast expected: " + JSON.stringify(toastsText()));
    check(!toastsText().includes(i18n.t("contextRebuild.completed")), "the reply must not report success");
    check(state() === "queued", "queued state expected, saw " + state());
    check(useAppStore.getState().pendingContextRebuilds.s1.phase === "queued", "store pending phase must be queued");
    check(useAppStore.getState().pendingContextRebuilds.s1.operation === "rebuild", "pending must name its operation");
    expectBothDisabled("a rebuild is queued");
    expectStatus("chat.contextRebuildQueued");
    // Double invocation: the public actions refuse locally, no second request.
    await useAppStore.getState().rebuildContext();
    check(rebuildCalls().length === 1, "a second rebuild must not reach the host");
    check(lastToast().message === i18n.t("contextRebuild.alreadyPending"), "already-pending toast expected");
    await useAppStore.getState().undoContextRebuild();
    check(undoCalls().length === 0, "an undo must not reach the host while a rebuild is queued");
    check(lastToast().message === i18n.t("contextRebuild.alreadyPending"), "undo must refuse while rebuild pending");
    return state();
  },
  async rebuildApplying() {
    send("s1", { type: "compaction_start", reason: "manual", strategy: "task_flow" });
    await settle();
    check(state() === "applying", "applying state expected, saw " + state());
    check(useAppStore.getState().pendingContextRebuilds.s1.phase === "applying", "store phase must be applying");
    check(useAppStore.getState().pendingContextRebuilds.s1.ownsRun === false,
      "a rebuild inside a live turn must not own the run state");
    check(useAppStore.getState().runningSessions.s1 === true, "the live turn must keep running");
    expectBothDisabled("a rebuild is applying");
    expectStatus("chat.contextRebuildApplying");
    return state();
  },
  async rebuildApplied(withEvidence) {
    send("s1", { type: "compaction_end", reason: "manual", ok: true, strategy: "task_flow",
      mark: taskFlowMark("cp1", 1), willRetry: false });
    await settle();
    check(useAppStore.getState().pendingContextRebuilds.s1 === undefined, "settlement must clear pending");
    check(lastToast().message === i18n.t("contextRebuild.completed"), "completed toast expected: " + JSON.stringify(toastsText()));
    check(!toastsText().some((text) => text.indexOf(i18n.t("contextCompaction.longThreadWarning")) === 0),
      "ordinary compaction copy must not fire for a rebuild");
    check(useAppStore.getState().runningSessions.s1 === true, "the rebuild in a live turn must not end the turn");
    renderTranscript();
    // The installed checkpoint's own estimate governs the ring and the panel
    // immediately, before the next provider measurement arrives.
    expectStaticMarker(28);
    expectEstimate(72000);
    check(providerValues() && providerValues().getAttribute("data-provider-measured") === "true",
      "the provider breakdown must stay the provider's own measurement");
    check(providerValues().textContent.indexOf(formatCompactTokenCount(usage.inputTokens)) >= 0,
      "the provider input figure must survive the estimate: " + providerValues().textContent);
    check(providerValues().textContent.indexOf(i18n.t("chat.usageCacheRead")) >= 0,
      "the provider cache statistics must survive the estimate: " + providerValues().textContent);
    // A rebuild in effect is exactly what makes undo available.
    check(undoBtn().disabled === false, "undo must be available after a rebuild");
    check(undoBtn().getAttribute("title") === i18n.t("chat.contextUndoActionTitle"), "undo title must be localized");
    expectStatus("chat.contextUndoAvailable");
    check(rebuildBtn().disabled === false, "a new rebuild stays available");
    if (withEvidence) {
      const row = rebuildRows()[0];
      const rowRect = row.getBoundingClientRect();
      check(rowRect.width > 0 && rowRect.height > 0, "the static marker must occupy layout");
      // Centred: the label sits in the middle of the transcript column.
      const labelRect = row.querySelector(".transcript-rebuild-label").getBoundingClientRect();
      const rowCenter = rowRect.left + rowRect.width / 2;
      check(Math.abs(labelRect.left + labelRect.width / 2 - rowCenter) <= 2,
        "the rebuild label must be centred in the row");
      const footerRect = footer().getBoundingClientRect();
      check(footerRect.width > 0 && footerRect.height > 0, "the footer must occupy layout");
      const undoRect = undoBtn().getBoundingClientRect();
      check(undoRect.width >= 90 && undoRect.height >= 24,
        "the undo control must be laid out at a usable size: " + undoRect.width + "x" + undoRect.height);
      const popover = document.querySelector(".context-inspector-popover");
      const popRect = popover.getBoundingClientRect();
      const rebuildRect = rebuildBtn().getBoundingClientRect();
      const hit = document.elementFromPoint(undoRect.left + undoRect.width / 2,
        undoRect.top + undoRect.height / 2);
      check(hit && undoBtn().contains(hit),
        "the undo control must be visible where it is laid out: undo "
        + JSON.stringify({ top: Math.round(undoRect.top), bottom: Math.round(undoRect.bottom) })
        + " hit " + (hit ? hit.className || hit.tagName : "none")
        + " panel " + JSON.stringify({ top: Math.round(popRect.top), bottom: Math.round(popRect.bottom), height: Math.round(popRect.height) })
        + " content " + popover.scrollHeight + " box " + popover.clientHeight
        + " scrollTop " + popover.scrollTop + " viewport " + window.innerHeight);
      // Both actions must sit inside the visible box too, not merely inside its
      // scrolled content: a panel may scroll its figures, never its controls.
      check(rebuildRect.bottom <= popRect.bottom + 1 && undoRect.bottom <= popRect.bottom + 1,
        "the actions must fit the visible panel: actions " + Math.round(rebuildRect.bottom)
        + "/" + Math.round(undoRect.bottom) + " panel " + Math.round(popRect.bottom)
        + " content " + popover.scrollHeight + " box " + popover.clientHeight);
    }
    return expectStaticMarker(28);
  },
  async undoQueued() {
    await click(undoBtn());
    const requests = undoCalls();
    check(requests.length === 1, "exactly one undo request expected, saw " + requests.length);
    check(requests[0].payload.sessionId === "s1", "undo must carry the active session id");
    check(lastToast().message === i18n.t("contextRebuild.undoQueued"), "undo queued toast expected: " + JSON.stringify(toastsText()));
    check(!toastsText().includes(i18n.t("contextRebuild.undoCompleted")), "the reply must not report an undo");
    check(state() === "queued", "queued state expected, saw " + state());
    check(useAppStore.getState().pendingContextRebuilds.s1.operation === "undo", "pending must name the undo");
    expectBothDisabled("an undo is queued");
    expectStatus("chat.contextUndoQueued");
    // Neither action may race the queued undo.
    await useAppStore.getState().undoContextRebuild();
    check(undoCalls().length === 1, "a second undo must not reach the host");
    await useAppStore.getState().rebuildContext();
    check(rebuildCalls().length === 1, "a rebuild must not reach the host while an undo is queued");
    check(lastToast().message === i18n.t("contextRebuild.alreadyPending"), "a busy session refuses both actions");
    return state();
  },
  async undoApplying() {
    send("s1", { type: "compaction_start", reason: "manual", strategy: "context_restore" });
    await settle();
    check(state() === "applying", "applying state expected, saw " + state());
    check(useAppStore.getState().pendingContextRebuilds.s1.phase === "applying", "store phase must be applying");
    check(useAppStore.getState().pendingContextRebuilds.s1.ownsRun === false,
      "an undo inside a live turn must not own the run state");
    expectBothDisabled("an undo is applying");
    expectStatus("chat.contextUndoApplying");
    return state();
  },
  async undone() {
    send("s1", { type: "compaction_end", reason: "manual", ok: true, strategy: "context_restore",
      mark: restoreMark("cp2", 2, "cp1"), willRetry: false });
    await settle();
    check(useAppStore.getState().pendingContextRebuilds.s1 === undefined, "settlement must clear pending");
    check(lastToast().message === i18n.t("contextRebuild.undoCompleted"),
      "undo completed toast expected: " + JSON.stringify(toastsText()));
    check(!toastsText().some((text) => text.indexOf(i18n.t("contextCompaction.longThreadWarning")) === 0),
      "the inverse record must not speak the ordinary compaction copy");
    mountInspector();
    renderTranscript();
    check(rebuildRows().length === 0, "the rebuild line must be gone after undo");
    check(compactionRows().length === 0, "an inverse record must never render a compaction row");
    // The inverse checkpoint carries the restored context estimate, so the ring
    // and the panel return to it immediately instead of waiting for a provider.
    expectEstimate(98000);
    check(undoBtn().disabled, "undo must be unavailable once the line is gone");
    check(!statusLine(), "status line is hidden once undo is unavailable");
    check(rebuildBtn().disabled === false, "a fresh rebuild stays available after undo");
    return { rows: rebuildRows().length, undoDisabled: undoBtn().disabled,
      estimate: inspectorRoot().getAttribute("data-estimate-after") };
  },
  async undoFailure() {
    // A failed undo keeps the rebuild: the runtime wrote no inverse checkpoint.
    mountInspector();
    await click(rebuildBtn());
    check(rebuildCalls().length === 2, "second rebuild request expected");
    send("s1", { type: "compaction_start", reason: "manual", strategy: "task_flow" });
    send("s1", { type: "compaction_end", reason: "manual", ok: true, strategy: "task_flow",
      mark: taskFlowMark("cp3", 3), willRetry: false });
    await settle();
    check(undoBtn().disabled === false, "undo must be available again");
    await click(undoBtn());
    check(undoCalls().length === 2, "second undo request expected");
    send("s1", { type: "compaction_start", reason: "manual", strategy: "context_restore" });
    send("s1", { type: "compaction_end", reason: "manual", ok: false, strategy: "context_restore",
      willRetry: false, error: { code: "CONTEXT_COMPACTION_FAILED", message: "undo exploded" } });
    await settle();
    check(useAppStore.getState().pendingContextRebuilds.s1 === undefined, "failure must clear pending");
    check(lastToast().message === "undo exploded", "failure must surface the host message: " + JSON.stringify(toastsText()));
    check(lastToast().variant === "error", "failure toast must be an error");
    renderTranscript();
    check(rebuildRows().length === 1 && rebuildRows()[0].getAttribute("data-checkpoint-id") === "cp3",
      "a failed undo must keep the rebuild in effect");
    expectStaticMarker(28);
    expectEstimate(72000);
    check(undoBtn().disabled === false, "a failed undo leaves the control available");
    return lastToast();
  },
  async plainCompaction() {
    replyMode = "accept";
    useAppStore.setState({ runningSessions: {}, isRunning: false });
    await click(rebuildBtn());
    check(rebuildCalls().length === 3, "third rebuild request expected");
    check(useAppStore.getState().pendingContextRebuilds.s1.phase === "queued", "pending must be queued");
    // An ordinary /compact finishing beside the queued rebuild is a different
    // request: it must neither settle nor toast as this one — but it does replace
    // the context, so the rebuild line it supersedes stops being in effect.
    send("s1", { type: "compaction_start", reason: "manual", strategy: "summary" });
    send("s1", { type: "compaction_end", reason: "manual", ok: true, strategy: "summary",
      mark: summaryMark("cp-ordinary", 4, 120), willRetry: false });
    toasts.length = 0;
    await settle();
    check(useAppStore.getState().pendingContextRebuilds.s1.phase === "queued",
      "an ordinary compaction must not settle the rebuild");
    check(!toastsText().includes(i18n.t("contextRebuild.completed")), "no rebuild success from an ordinary compaction");
    renderTranscript();
    check(rebuildRows().length === 0, "a successful compaction supersedes the rebuild line");
    check(undoBtn().disabled, "undo follows the rebuild line, which the compaction ended");
    check(compactionRows().length >= 1, "ordinary compaction rows must still render");
    const summaryRow = compactionRows()[compactionRows().length - 1];
    check(summaryRow.querySelector(".transcript-compaction-label").textContent === i18n.t("chat.compactionRow", { times: 4 }),
      "ordinary compaction label text changed");
    check(summaryRow.querySelector(".transcript-compaction-detail").textContent.includes("120"),
      "ordinary summary detail changed");
    // The ordinary checkpoint replaced the rebuilt window, so its estimate must
    // not survive as an override: the provider measurement leads again.
    expectEstimate(null);
    check(providerValues() && providerValues().getAttribute("data-provider-measured") === "true",
      "the provider breakdown returns after an ordinary compaction");
    check(ringValue() === "98%", "the ring must lead with the provider measurement again, saw " + ringValue());
    // Settle the queued rebuild through its own family.
    send("s1", { type: "compaction_start", reason: "manual", strategy: "task_flow" });
    send("s1", { type: "compaction_end", reason: "manual", ok: true, strategy: "task_flow",
      mark: taskFlowMark("cp4", 5), willRetry: false });
    await settle();
    check(useAppStore.getState().pendingContextRebuilds.s1 === undefined, "the rebuild must settle on its own event");
    renderTranscript();
    check(rebuildRows().length === 1 && rebuildRows()[0].getAttribute("data-checkpoint-id") === "cp4",
      "the settled rebuild must be the one in effect");
    expectStaticMarker(28);
    expectEstimate(72000);
    check(undoBtn().disabled === false, "undo is available again");
    return useAppStore.getState().pendingContextRebuilds;
  },
  async failedCompactionKeeps() {
    // A failed compaction writes no checkpoint, so it is not a boundary: the
    // rebuild line and its undo stay exactly as they were.
    send("s1", { type: "compaction_start", reason: "manual", strategy: "summary" });
    send("s1", { type: "compaction_end", reason: "manual", ok: false, strategy: "summary",
      willRetry: false, error: { code: "CONTEXT_COMPACTION_FAILED", message: "summary exploded" } });
    await settle();
    renderTranscript();
    expectStaticMarker(28);
    expectEstimate(72000);
    check(rebuildRows().length === 1 && rebuildRows()[0].getAttribute("data-checkpoint-id") === "cp4",
      "a failed compaction must keep the rebuild line");
    check(undoBtn().disabled === false, "a failed compaction must keep undo available");
    check(useAppStore.getState().pendingContextRebuilds.s1 === undefined, "no pending operation may appear");
    return { rows: rebuildRows().length, undoDisabled: undoBtn().disabled };
  },
  async multipleRebuilds() {
    useAppStore.setState({
      activeSessionId: "s1",
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { s1: [summaryMark("cp0", 1, 90), taskFlowMark("cpA", 2), taskFlowMark("cpB", 3)] },
      pendingContextRebuilds: {},
    });
    renderTranscript();
    // The inspector reads the store through the frame-coalesced React
    // subscription: wait until its committed DOM is the operable state for
    // cpB (row rendered, undo enabled, estimate published), not a frame count.
    await waitForUndoableRebuild("cpB", 72000);
    const chain = useAppStore.getState().sessionCompactions.s1;
    check(chain.length === 3, "the store must keep the whole checkpoint chain");
    const rows = rebuildRows();
    check(rows.length === 1, "repeated rebuilds move one line, saw " + rows.length);
    check(rows[0].getAttribute("data-checkpoint-id") === "cpB", "the newest rebuild is the line");
    check(compactionRows().length === 1, "ordinary compaction history must still render exactly once");
    check(undoBtn().disabled === false, "the line is undoable");
    expectStaticMarker(28);
    expectEstimate(72000);
    // One undo ends the line at the compaction baseline: the earlier rebuild is
    // not a level to walk back to, so it must never resurface.
    send("s1", { type: "compaction_start", reason: "manual", strategy: "context_restore" });
    send("s1", { type: "compaction_end", reason: "manual", ok: true, strategy: "context_restore",
      mark: restoreMark("cpC", 4, "cpB"), willRetry: false });
    await settle();
    renderTranscript();
    check(rebuildRows().length === 0, "undo must remove the line, not walk back to an earlier rebuild");
    check(compactionRows().length === 1, "the compaction baseline stays as history");
    check(undoBtn().disabled, "a second undo must be unavailable with nothing in effect");
    expectEstimate(98000);
    const before = undoCalls().length;
    toasts.length = 0;
    await useAppStore.getState().undoContextRebuild();
    check(undoCalls().length === before, "an undo with no rebuild in effect must not reach the host");
    check(lastToast().message === i18n.t("contextRebuild.nothingToUndo"), "nothing-to-undo toast expected");
    return { chain: chain.length, rows: rebuildRows().length, compactionRows: compactionRows().length };
  },
  async reloadRestored() {
    const record = {
      id: "cp-restored", throughMessageId: "m3", summary: "Task flow checkpoint rebuilt", retainedTail: [],
      details: { strategy: "task_flow", generation: 6, taskFlow: stats(), contextUsage: rebuiltMetric },
      providerId: "p", modelId: "m", createdAt: at,
    };
    const restored = contextCompactionMark(record);
    check(restored.strategy === "task_flow", "a durable task-flow record must restore its strategy");
    check(restored.taskFlow && restored.taskFlow.sourceMessages === 8, "a durable record must restore its counts");
    // The mapper must carry the persisted details.contextUsage onto the mark.
    check(restored.contextUsage && restored.contextUsage.afterTokens === 72000,
      "a durable record must restore its context estimate: " + JSON.stringify(restored.contextUsage));
    useAppStore.setState({
      activeSessionId: "s1",
      sessionCompactions: { s1: [summaryMark("cp-base", 5, 90), restored] },
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      pendingContextRebuilds: {},
    });
    renderTranscript();
    // Same committed-DOM ready condition as multipleRebuilds: the restored
    // checkpoint's row rendered and the inspector's undo is operable.
    await waitForUndoableRebuild("cp-restored", 72000);
    check(rebuildRows().length === 1, "a restored checkpoint must render its line");
    expectStaticMarker(28);
    expectEstimate(72000);
    check(undoBtn().disabled === false, "availability must be restored from the persisted chain");
    // Close and reopen the panel: the same mapping decides, so the control and
    // the estimate come back exactly as the chain says.
    flushSync(function () { document.querySelector(".context-inspector-trigger").click(); });
    check(!document.querySelector(".context-inspector-popover"), "the panel must close");
    mountInspector();
    renderTranscript();
    check(rebuildRows().length === 1, "reopening must not drop the rebuild line");
    check(undoBtn().disabled === false, "reopening must keep undo available");
    expectEstimate(72000);
    check(!document.body.textContent.includes("Task flow checkpoint rebuilt"),
      "the persisted fixed marker must not surface as a narrative");
    return { rows: rebuildRows().length, undoDisabled: undoBtn().disabled,
      savings: rebuildRows()[0].getAttribute("data-estimate-savings") };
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
    check(footer(), "a remote session with canPrompt must expose the context controls");
    const before = rebuildCalls().length;
    await click(rebuildBtn());
    const requests = rebuildCalls();
    check(requests.length === before + 1, "a remote rebuild must be routed to the host");
    check(requests[requests.length - 1].payload.sessionId === "remote:s3", "remote request must carry the remote session id");
    check(lastToast().message === i18n.t("contextRebuild.queued"), "remote queued toast expected");
    send("remote:s3", { type: "compaction_start", reason: "manual", strategy: "task_flow" });
    send("remote:s3", { type: "compaction_end", reason: "manual", ok: true, strategy: "task_flow",
      mark: taskFlowMark("cp-remote", 7), willRetry: false });
    await settle();
    const beforeUndo = undoCalls().length;
    await click(undoBtn());
    const undo = undoCalls();
    check(undo.length === beforeUndo + 1, "a remote undo must be routed to the host");
    check(undo[undo.length - 1].payload.sessionId === "remote:s3", "remote undo must carry the remote session id");
    check(lastToast().message === i18n.t("contextRebuild.undoQueued"), "remote undo toast expected");
    send("remote:s3", { type: "compaction_start", reason: "manual", strategy: "context_restore" });
    send("remote:s3", { type: "compaction_end", reason: "manual", ok: true, strategy: "context_restore",
      mark: restoreMark("cp-remote-restore", 8, "cp-remote"), willRetry: false });
    await settle();
    return undo[undo.length - 1];
  },
  async nativeSession() {
    useAppStore.setState({
      activeSessionId: "native:s4",
      sessions: [session("native:s4", { source: "pi-native", id: "native:s4", readOnlyReason: "native-owner" })],
      messages: [message("n1", "user", "native")],
      sessionCompactions: {}, pendingContextRebuilds: {},
    });
    mountInspector();
    // The footer stays (the controls exist for every session), but nothing is
    // offered for a read-only projection.
    check(footer(), "the footer is not session-dependent");
    check(rebuildBtn().disabled, "a pi-native session must disable the rebuild");
    check(undoBtn().disabled, "a pi-native session must disable undo");
    expectStatus("contextRebuild.unsupported");
    // The choice belongs to a rebuild that this projection cannot offer, so it
    // is visible and locked rather than absent.
    check(modeRow(), "the mode choice stays visible for a read-only projection");
    check(modeItems().every((item) => item.disabled), "a pi-native session must lock both modes");
    const before = rebuildCalls().length + undoCalls().length;
    toasts.length = 0;
    await useAppStore.getState().rebuildContext();
    await useAppStore.getState().undoContextRebuild();
    check(rebuildCalls().length + undoCalls().length === before, "a pi-native session must send no request");
  check(toastsText()[0] === i18n.t("contextRebuild.unsupported"),
    "unsupported toast expected: " + JSON.stringify(toastsText()));
    check(toastsText().includes(i18n.t("contextRebuild.undoUnsupported")), "undo speaks its own unsupported copy");
    return toasts.slice(-1)[0];
  },
  async emptySession() {
    useAppStore.setState({
      activeSessionId: "s5",
      sessions: [session("s5", { id: "s5" })],
      messages: [],
      sessionCompactions: {}, pendingContextRebuilds: {},
    });
    mountInspector();
    check(footer(), "an empty local session keeps the controls visible");
    check(rebuildBtn().disabled, "an empty transcript disables the rebuild");
    check(undoBtn().disabled, "an empty transcript has nothing to undo");
    expectStatus("contextRebuild.nothingToRebuild");
    check(modeItems().every((item) => item.disabled), "an empty transcript locks both modes");
    const before = rebuildCalls().length + undoCalls().length;
    toasts.length = 0;
    await useAppStore.getState().rebuildContext();
    await useAppStore.getState().undoContextRebuild();
    check(rebuildCalls().length + undoCalls().length === before, "an empty transcript must send no request");
    check(lastToast().message === i18n.t("contextRebuild.nothingToUndo"), "nothing-to-undo toast expected");
    return lastToast();
  },
  // An old checkpoint, or one whose metric cannot be read, keeps the plain
  // label: no fabricated figure, no negative saving.
  async estimateFallback() {
    const baseMessages = [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")];
    useAppStore.setState({
      activeSessionId: "s1",
      sessions: [session("s1")],
      messages: baseMessages,
      sessionCompactions: { s1: [summaryMark("cp-base", 1, 90), taskFlowMark("cp-old", 2, { contextUsage: undefined })] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    renderTranscript();
    mountInspector();
    expectStaticMarker(null);
    expectEstimate(null);
    // Every way a persisted metric can be unreadable: another version, another
    // measurement, a negative or non-numeric count. None of them may leave a
    // number on the marker, and none may install an estimate.
    const unreadable = [
      { version: 2, beforeTokens: 100000, afterTokens: 72000, measurement: "estimate" },
      { version: 1, beforeTokens: 100000, afterTokens: 72000, measurement: "billed" },
      { version: 1, beforeTokens: 100000, afterTokens: -1, measurement: "estimate" },
      { version: 1, beforeTokens: "100000", afterTokens: 72000, measurement: "estimate" },
    ];
    const labels = [];
    for (const contextUsage of unreadable) {
      useAppStore.setState({
        sessionCompactions: { s1: [summaryMark("cp-base", 1, 90), taskFlowMark("cp-bad", 2, { contextUsage: contextUsage })] },
      });
      renderTranscript();
      mountInspector();
      labels.push(expectStaticMarker(null));
      expectEstimate(null);
    }
    check(labels.every((text) => text === i18n.t("chat.contextRebuildRow")),
      "every unreadable metric must keep the plain label: " + JSON.stringify(labels));
    // A readable pair that did not improve still describes the installed
    // context, so the panel may estimate it; the marker may never print an
    // equal or negative saving.
    const notImproved = [100000, 120000];
    for (const afterTokens of notImproved) {
      useAppStore.setState({
        sessionCompactions: { s1: [summaryMark("cp-base", 1, 90), taskFlowMark("cp-flat", 2,
          { contextUsage: contextEstimate(100000, afterTokens) })] },
      });
      renderTranscript();
      mountInspector();
      labels.push(expectStaticMarker(null));
      expectEstimate(afterTokens);
    }
    return { plain: labels[0], tried: labels.length };
  },
  // A rebuild can be the only thing the composer knows: no provider measurement
  // exists yet, so the ring and the panel lead with the checkpoint estimate and
  // the provider breakdown says it has nothing rather than borrowing it.
  async estimateWithoutProviderUsage() {
    useAppStore.setState({
      activeSessionId: "s1",
      sessions: [session("s1")],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { s1: [taskFlowMark("cp-only", 1)] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    renderTranscript();
    mountInspector(emptyUsage);
    expectStaticMarker(28);
    expectEstimate(72000);
    check(providerValues() && providerValues().getAttribute("data-provider-measured") === "false",
      "with no provider measurement the breakdown must say so");
    check(providerValues().textContent === i18n.t("chat.usageProviderUnavailable"),
      "the provider row must not be filled from the estimate: " + providerValues().textContent);
    // The composer's own inspector source exists for the estimate alone.
    const composer = latestTurnContextInspector(
      useAppStore.getState().messages,
      {},
      [],
      useAppStore.getState().sessionCompactions.s1,
    );
    check(composer && composer.estimate && composer.estimate.afterTokens === 72000,
      "the composer source must carry the estimate without provider usage");
    check(composer.usage.totalTokens === 0, "the composer source must not invent provider usage");
    return { ring: ringValue(), provider: providerValues().textContent };
  },
  // A provider measurement newer than the checkpoint boundary wins again, so an
  // installed estimate can never permanently shadow later usage.
  async newerProviderUsageSupersedes() {
    const measured = Object.assign({}, usage, { providerId: "p", modelId: "m" });
    useAppStore.setState({
      activeSessionId: "s1",
      sessions: [session("s1")],
      messages: [
        message("m1", "user", "first"),
        message("m2", "assistant", "answer"),
        message("m3", "user", "second"),
        Object.assign(message("m4", "assistant", "measured after the rebuild"), { usage: measured }),
      ],
      sessionCompactions: { s1: [taskFlowMark("cpU", 2)] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    renderTranscript();
    mountInspector(measured);
    expectStaticMarker(28);
    expectEstimate(null);
    check(ringValue() === "98%", "a newer provider measurement must lead again, saw " + ringValue());
    check(windowPercent() === "2%", "the window row must return to the measured usage, saw " + windowPercent());
    check(providerValues() && providerValues().getAttribute("data-provider-measured") === "true",
      "the provider breakdown must stay measured");
    // The boundary ages out of the visible window: every retained message is
    // then newer than the checkpoint, so the measurement still leads.
    useAppStore.setState({
      messages: [Object.assign(message("m5", "assistant", "measured after the rebuild"), { usage: measured })],
    });
    renderTranscript();
    mountInspector(measured);
    expectEstimate(null);
    check(ringValue() === "98%", "an aged-out boundary must let the measurement lead, saw " + ringValue());
    return { ring: ringValue(), estimate: inspectorRoot().getAttribute("data-estimate") };
  },
  // The provider row is the whole main session's fold (child rows excluded),
  // labelled as such, and the turn KPI is the latest usage-bearing turn.
  async sessionUsageScope() {
    const usageA2 = { inputTokens: 1000, outputTokens: 200, cacheReadTokens: 3000, cacheWriteTokens: 100, reasoningTokens: 50, totalTokens: 4350, operationId: "op-a", aggregation: "operation", costStatus: "reported" };
    const usageB2 = { inputTokens: 500, outputTokens: 100, cacheReadTokens: 2000, totalTokens: 2600, operationId: "op-b", aggregation: "operation" };
    const usageTurn = { inputTokens: 9000, outputTokens: 900, cacheReadTokens: 9000, totalTokens: 18900, costStatus: "estimated", aggregation: "aggregate", operations: [{ inputTokens: 4000, outputTokens: 400, cacheReadTokens: 4000, totalTokens: 8400, operationId: "op-c", costStatus: "estimated" }, { inputTokens: 5000, outputTokens: 500, cacheReadTokens: 5000, totalTokens: 10500, operationId: "op-d", costStatus: "estimated" }] };
    const withUsage = (id, role, content, u, extra) => Object.assign(message(id, role, content), { usage: u }, extra || {});
    useAppStore.setState({
      activeSessionId: "s1",
      sessions: [session("s1")],
      sessionHistory: { s1: { messageStart: 0, hasMoreBefore: false } },
      sessionCompactions: {}, pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
      messages: [
        message("u1", "user", "first"),
        withUsage("a1", "assistant", "a1", usageA2),
        withUsage("c1", "assistant", "child", { inputTokens: 999000, outputTokens: 999, totalTokens: 999999 }, { parentToolCallId: "task-1" }),
        withUsage("a2", "assistant", "a2", usageB2),
        message("u2", "user", "second"),
        withUsage("a3", "assistant", "a3", usageTurn),
      ],
    });
    mountInspector(usageTurn);
    await settle();
    const values = providerValues();
    check(values, "provider values missing");
    check(values.getAttribute("data-usage-scope") === "session",
      "the provider row must be marked session-complete, saw " + values.getAttribute("data-usage-scope"));
    const row = values.closest(".context-inspector-summary-row");
    check(row && row.querySelector("strong").textContent === i18n.t("chat.usageProviderUsageScope"),
      "the provider row must state its session scope: " + (row ? row.textContent : "missing"));
    check(values.textContent.indexOf(formatCompactTokenCount(10500)) >= 0,
      "cumulative session input must show: " + values.textContent);
    check(values.textContent.indexOf(formatCompactTokenCount(14000)) >= 0,
      "cumulative session cache read must show: " + values.textContent);
    check(values.textContent.indexOf("57%") >= 0,
      "cache hit rate must be reads over input+reads+writes: " + values.textContent);
    check(values.textContent.indexOf(formatCompactTokenCount(999000)) < 0,
      "child usage must never appear in the session row: " + values.textContent);
    const turnKpi = document.querySelectorAll(".context-inspector-kpis strong")[0];
    check(turnKpi && turnKpi.textContent === formatCompactTokenCount(18900),
      "the turn total must be the latest turn occupancy, saw " + (turnKpi ? turnKpi.textContent : "missing"));
    const turnTotalText = turnKpi.textContent;
    // Partial scope: earlier history exists but its page fails to load. The
    // row must say so visibly (localized partial label) and keep showing
    // only the live-window fold — never the session-complete label.
    const originalInvoke = window.piDesktop.invoke;
    window.piDesktop.invoke = function (channel, payload) {
      if (channel === IPC.invoke.sessionGet) {
        return Promise.resolve({ ok: true, data: { session: null } });
      }
      return originalInvoke.call(window.piDesktop, channel, payload);
    };
    useAppStore.setState({
      sessionHistory: { s1: { messageStart: 2, hasMoreBefore: true } },
    });
    mountInspector(usageTurn);
    for (let attempt = 0; attempt < 4; attempt += 1) { await settle(); }
    const partialValues = providerValues();
    check(partialValues, "provider values missing in partial scope");
    check(partialValues.getAttribute("data-usage-scope") === "partial",
      "a failed history page must mark the row partial, saw " + partialValues.getAttribute("data-usage-scope"));
    const partialRow = partialValues.closest(".context-inspector-summary-row");
    check(partialRow && partialRow.querySelector("strong").textContent === i18n.t("chat.usageProviderUsagePartial"),
      "the partial row label must be the localized partial scope: " + (partialRow ? partialRow.textContent : "missing"));
    check(partialValues.textContent.indexOf(formatCompactTokenCount(10500)) >= 0,
      "the partial row still shows the live-window fold: " + partialValues.textContent);
    window.piDesktop.invoke = originalInvoke;
    useAppStore.setState({
      sessionHistory: { s1: { messageStart: 0, hasMoreBefore: false } },
    });
    mountInspector(usageTurn);
    await settle();
    return { scope: values.getAttribute("data-usage-scope"), label: row.querySelector("strong").textContent, provider: values.textContent, turnTotal: turnTotalText, partialLabel: partialRow.querySelector("strong").textContent, partialScope: partialValues.getAttribute("data-usage-scope") };
  },
  // Two panel states behind the "compact visibility" screenshots: an ordinary
  // compaction succeeds and the rebuild line is gone, then a failed compaction
  // leaves the line and its undo exactly where they were.
  async compactedState() {
    useAppStore.setState({
      activeSessionId: "s1",
      sessions: [session("s1")],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { s1: [summaryMark("cpS", 2, 80)] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    mountInspector();
    renderTranscript();
    check(rebuildRows().length === 0, "a successful compaction leaves no rebuild line");
    check(compactionRows().length === 1, "the compaction row stays visible");
    check(undoBtn().disabled, "a successful compaction ends undo availability");
    check(!statusLine(), "status line is hidden once undo is unavailable");
    return { undoDisabled: undoBtn().disabled, compactionRows: compactionRows().length };
  },
  async failedCompactState() {
    useAppStore.setState({
      activeSessionId: "s1",
      sessions: [session("s1")],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { s1: [taskFlowMark("cpF", 3)] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    mountInspector();
    send("s1", { type: "compaction_start", reason: "manual", strategy: "summary", isTaskFlowRebuild: true });
    send("s1", { type: "compaction_end", reason: "manual", ok: false, strategy: "summary",
      willRetry: false, error: { code: "CONTEXT_COMPACTION_FAILED", message: "summary exploded" } });
    await settle();
    renderTranscript();
    check(rebuildRows().length === 1, "a failed compaction keeps the rebuild line");
    check(undoBtn().disabled === false, "a failed compaction keeps undo available");
    expectStatus("chat.contextUndoAvailable");
    return { undoDisabled: undoBtn().disabled, rebuildRows: rebuildRows().length };
  },
  async keyboardSetup() {
    useAppStore.setState({
      activeSessionId: "s1",
      sessions: [session("s1")],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { s1: [summaryMark("cp0", 1, 90), taskFlowMark("cpK", 2)] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    renderTranscript();
    mountInspector();
    toasts.length = 0;
    window.__keyboardBase = undoCalls().length;
    rebuildBtn().focus();
    check(document.activeElement === rebuildBtn(), "rebuild must take focus");
    return document.activeElement.textContent;
  },
  async keyboardFocused() {
    return { active: document.activeElement ? document.activeElement.textContent : null,
      isUndo: document.activeElement === undoBtn() };
  },
  async keyboardResult() {
    await settle();
    check(undoCalls().length === window.__keyboardBase + 1,
      "Enter on the focused undo must reach the host, saw " + (undoCalls().length - window.__keyboardBase));
    check(lastToast().message === i18n.t("contextRebuild.undoQueued"), "keyboard queue toast expected");
    send("s1", { type: "compaction_start", reason: "manual", strategy: "context_restore" });
    send("s1", { type: "compaction_end", reason: "manual", ok: false, strategy: "context_restore",
      willRetry: false, error: { code: "CONTEXT_COMPACTION_FAILED", message: "keyboard undo exploded" } });
    await settle();
    toasts.length = 0;
    return useAppStore.getState().pendingContextRebuilds;
  },
  async narrow() {
    useAppStore.setState({
      activeSessionId: "s1",
      sessions: [session("s1")],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { s1: [taskFlowMark("cpN", 1)] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    renderTranscript();
    mountInspector();
    const popover = document.querySelector(".context-inspector-popover");
    const popRect = popover.getBoundingClientRect();
    check(popRect.width <= window.innerWidth, "the panel must fit the viewport: " + popRect.width + " / " + window.innerWidth);
    check(popRect.left >= 0 && popRect.right <= window.innerWidth + 1, "the panel must stay on screen");
    check(popover.scrollWidth <= popover.clientWidth + 1,
      "the panel must not scroll horizontally: " + popover.scrollWidth + " / " + popover.clientWidth);
    check(document.documentElement.scrollWidth <= window.innerWidth + 1, "the page must not overflow horizontally");
    const rebuildRect = rebuildBtn().getBoundingClientRect();
    const undoRect = undoBtn().getBoundingClientRect();
    check(Math.abs(rebuildRect.width - undoRect.width) <= 1, "controls keep one width when narrow");
    check(rebuildRect.left >= popRect.left && undoRect.right <= popRect.right + 1,
      "both controls must stay inside the narrow panel");
    check(rebuildRect.right <= undoRect.left, "the controls must not overlap");
    check(statusLine().getBoundingClientRect().right <= popRect.right + 1, "the status line must stay inside the panel");
    check(undoBtn().disabled === false, "availability follows the chain, not the width");
    // The choice is compact enough for the same narrow popover: one row, the
    // pair inside the panel, and a hint that truncates instead of pushing the
    // panel wider.
    const modeRect = modeRow().getBoundingClientRect();
    const modeItemRects = modeItems().map((item) => item.getBoundingClientRect());
    check(modeRect.left >= popRect.left - 1 && modeRect.right <= popRect.right + 1,
      "the mode choice must stay inside the narrow panel");
    check(modeRow().scrollWidth <= modeRow().clientWidth + 1,
      "the mode row must not scroll sideways when narrow: " + modeRow().scrollWidth + " / " + modeRow().clientWidth);
    check(modeItemRects.every((rect) => rect.width > 0 && rect.height > 0), "both modes must be laid out when narrow");
    check(modeItemRects[0].right <= modeItemRects[1].left, "the modes must not overlap when narrow");
    check(modeRect.height <= 30, "the mode choice must stay one row when narrow: " + Math.round(modeRect.height));
    check(modeHint().getBoundingClientRect().right <= popRect.right + 1, "the hint must stay inside the narrow panel");
    return { width: Math.round(popRect.width), viewport: window.innerWidth,
      buttons: [Math.round(rebuildRect.width), Math.round(undoRect.width)] };
  },
  async commandPath() {
    useAppStore.setState({
      activeSessionId: "s1",
      sessions: [session("s1")],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { s1: [summaryMark("cp0", 1, 90), taskFlowMark("cpCmd", 2)] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    renderTranscript();
    // The panel is closed: the same command, run from the palette or the
    // composer slash registry, still queues and still reports through the toast.
    if (document.querySelector(".context-inspector-popover")) {
      flushSync(function () { document.querySelector(".context-inspector-trigger").click(); });
      check(!document.querySelector(".context-inspector-popover"), "the panel must close");
    }
    toasts.length = 0;
    const before = undoCalls().length;
    await runPaletteCommand("builtin.agent.undoContextRebuild");
    check(undoCalls().length === before + 1, "the command must reach the host");
    check(lastToast().message === i18n.t("contextRebuild.undoQueued"),
      "the command path reports through a toast: " + JSON.stringify(toastsText()));
    send("s1", { type: "compaction_start", reason: "manual", strategy: "context_restore" });
    send("s1", { type: "compaction_end", reason: "manual", ok: true, strategy: "context_restore",
      mark: restoreMark("cpCmdRestore", 3, "cpCmd"), willRetry: false });
    await settle();
    check(lastToast().message === i18n.t("contextRebuild.undoCompleted"), "undo completion toast expected");
    check(compressLabel(), "command label must exist");
    return lastToast();
  },
  // The marker scene puts the transcript line alone at the top of the page: the
  // inspector's own root container is hidden so the taller panel cannot push
  // the row below the fold, and the page is unscrolled so the measured viewport
  // rectangle is the rectangle to clip. Geometry travels back to the runner,
  // which captures exactly that region instead of a blank full-window frame.
  async markerScreenshot(locale) {
    await i18n.changeLanguage(locale);
    await settle();
    useAppStore.setState({
      activeSessionId: "s1",
      sessions: [session("s1")],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { s1: [summaryMark("cp-base", 1, 90), taskFlowMark("cp-shot", 2)] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    commandRoot.style.display = "none";
    document.scrollingElement.scrollTop = 0;
    renderTranscript();
    await settle();
    const label = expectStaticMarker(28);
    const row = rebuildRows()[0];
    const rect = row.getBoundingClientRect();
    check(rect.width > 0 && rect.height > 0, "the marker must occupy layout");
    check(rect.top >= 0 && rect.bottom <= window.innerHeight,
      "the marker scene must keep the row inside the viewport: " + JSON.stringify(rect));
    check(rebuildRows().length === 1, "the marker scene holds exactly one rebuild line");
    // The row is the whole subject, so the capture region is its own box plus a
    // few pixels of surrounding page.
    return {
      label: label,
      rect: {
        x: Math.max(0, Math.floor(rect.x) - 12),
        y: Math.max(0, Math.floor(rect.y) - 12),
        width: Math.min(window.innerWidth, Math.ceil(rect.width) + 24),
        height: Math.ceil(rect.height) + 24,
      },
      viewport: [window.innerWidth, window.innerHeight],
    };
  },
  // One panel, both projections, one chain. The choice travels with the queued
  // request, the checkpoint that lands decides the row wording, and changing
  // the mode never opens a second checkpoint chain or a second undo.
  async modeFlow() {
    const sessionId = "s-mode";
    useAppStore.setState({
      activeSessionId: sessionId,
      sessions: [session(sessionId)],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: {},
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    toasts.length = 0;
    renderTranscript();
    mountInspector();
    const requestBase = rebuildCalls().length;
    const undoBase = undoCalls().length;
    // A chain with no rebuild starts on the default projection.
    expectMode("task_flow");
    // Choosing is panel state only: nothing reaches the host.
    await click(modeItem("message_flow"));
    expectMode("message_flow");
    check(rebuildCalls().length === requestBase, "choosing a mode must not reach the host");
    check(rebuildBtn().disabled === false, "the chosen mode keeps the rebuild available");
    // The queued request names the chosen projection.
    await click(rebuildBtn());
    const request = rebuildCalls()[rebuildCalls().length - 1].payload;
    check(request.sessionId === sessionId, "the request must name the session");
    check(request.mode === "message_flow", "the request must carry the chosen mode: " + JSON.stringify(request));
    const queued = useAppStore.getState().pendingContextRebuilds[sessionId];
    check(queued.phase === "queued", "the pending record must be queued");
    check(queued.mode === "message_flow", "the queued record must keep the requested mode: " + JSON.stringify(queued));
    expectBothDisabled("a message-flow rebuild is queued");
    expectStatus("chat.contextRebuildQueued");
    // The choice is locked while the request is in flight, and the panel states
    // what is waiting rather than what the installed chain recorded.
    check(modeItems().every((item) => item.disabled), "the mode choice must lock while a rebuild is queued");
    expectMode("message_flow");
    send(sessionId, { type: "compaction_start", reason: "manual", strategy: "task_flow" });
    await settle();
    check(useAppStore.getState().pendingContextRebuilds[sessionId].mode === "message_flow",
      "the applying record must keep the requested mode");
    check(modeItems().every((item) => item.disabled), "the mode choice must lock while a rebuild is applying");
    expectMode("message_flow");
    // The event's own checkpoint names the projection that landed.
    send(sessionId, { type: "compaction_end", reason: "manual", ok: true, strategy: "task_flow",
      mark: messageFlowMark("cp-m1", 1), willRetry: false });
    await settle();
    renderTranscript();
    check(useAppStore.getState().sessionCompactions[sessionId].length === 1,
      "one rebuild is one checkpoint, saw " + useAppStore.getState().sessionCompactions[sessionId].length);
    check(rebuildRows().length === 1, "one rebuild line expected, saw " + rebuildRows().length);
    check(rebuildRows()[0].getAttribute("data-checkpoint-id") === "cp-m1", "the line must be the applied checkpoint");
    check(rebuildRows()[0].getAttribute("data-rebuild-mode") === "message_flow", "the line must name the message flow");
    const flowLabel = rebuildRows()[0].querySelector(".transcript-rebuild-label").textContent;
    check(flowLabel === i18n.t("chat.contextRebuildMessageFlowSavings", { percent: 28 }),
      "the message-flow line must read its own copy: " + flowLabel);
    check(undoBtn().disabled === false, "the message-flow rebuild is undoable");
    expectMode("message_flow");
    check(modeItems().every((item) => !item.disabled), "the mode choice reopens once the rebuild settled");
    // Switching is the same rebuild: one line moves, no second checkpoint, no
    // second undo.
    await click(modeItem("task_flow"));
    expectMode("task_flow");
    await click(rebuildBtn());
    const switched = rebuildCalls()[rebuildCalls().length - 1].payload;
    check(switched.mode === "task_flow", "the switched request must carry the task flow: " + JSON.stringify(switched));
    send(sessionId, { type: "compaction_start", reason: "manual", strategy: "task_flow" });
    send(sessionId, { type: "compaction_end", reason: "manual", ok: true, strategy: "task_flow",
      mark: taskFlowMark("cp-m2", 2), willRetry: false });
    await settle();
    renderTranscript();
    // The durable chain records each rebuild, as it always has; what must not
    // double is the user-visible rebuild: one line, one undo.
    check(useAppStore.getState().sessionCompactions[sessionId].length === 2,
      "each rebuild records one checkpoint, saw " + useAppStore.getState().sessionCompactions[sessionId].length);
    check(rebuildRows().length === 1, "one line however many rebuilds, saw " + rebuildRows().length);
    check(rebuildRows()[0].getAttribute("data-checkpoint-id") === "cp-m2", "the line must be the newest rebuild");
    const taskLabel = rebuildRows()[0].querySelector(".transcript-rebuild-label").textContent;
    check(taskLabel === i18n.t("chat.contextRebuildSavings", { percent: 28 }),
      "task-flow copy must stay unchanged: " + taskLabel);
    check(rebuildRows()[0].getAttribute("data-rebuild-mode") === "task_flow", "the line follows the checkpoint that landed");
    expectMode("task_flow");
    // One undo ends it, whichever mode installed it.
    await click(undoBtn());
    check(undoCalls().length === undoBase + 1, "one undo request expected, saw " + (undoCalls().length - undoBase));
    check(useAppStore.getState().pendingContextRebuilds[sessionId].operation === "undo", "the pending record must name the undo");
    check(useAppStore.getState().pendingContextRebuilds[sessionId].mode === undefined, "an undo carries no mode");
    check(modeItems().every((item) => item.disabled), "the mode choice locks while the undo is queued");
    send(sessionId, { type: "compaction_start", reason: "manual", strategy: "context_restore" });
    send(sessionId, { type: "compaction_end", reason: "manual", ok: true, strategy: "context_restore",
      mark: restoreMark("cp-m3", 3, "cp-m2"), willRetry: false });
    await settle();
    renderTranscript();
    check(rebuildRows().length === 0, "undo must remove the line");
    check(compactionRows().length === 0, "the inverse record must never render a compaction row");
    check(useAppStore.getState().sessionCompactions[sessionId].length === 3,
      "two rebuilds and one inverse, saw " + useAppStore.getState().sessionCompactions[sessionId].length);
    expectMode("task_flow");
    return { request: request, switched: switched, rows: rebuildRows().length,
      chain: useAppStore.getState().sessionCompactions[sessionId].length, label: flowLabel };
  },
  // A reopened panel starts on the projection the newest installed checkpoint
  // recorded, with no global setting involved, and a durable record that
  // recorded none still reads as the original rebuild.
  async persistedMode() {
    const record = {
      id: "cp-persist", throughMessageId: "m3", summary: "Message flow checkpoint rebuilt", retainedTail: [],
      details: { strategy: "task_flow", generation: 4, taskFlow: stats(), rebuildMode: "message_flow", contextUsage: rebuiltMetric },
      providerId: "p", modelId: "m", createdAt: at,
    };
    const restored = contextCompactionMark(record);
    check(restored.rebuildMode === "message_flow", "a durable record must restore its projection: " + JSON.stringify(restored));
    check(contextRebuildMode(restored) === "message_flow", "the mapped mark must read as the message flow");
    const legacy = contextCompactionMark(Object.assign({}, record, {
      id: "cp-legacy",
      details: { strategy: "task_flow", generation: 5, taskFlow: stats(), contextUsage: rebuiltMetric },
    }));
    // A record written before the choice existed carries no field of its own;
    // the contract still reads it as the default rebuild, never as a newer
    // projection.
    check(legacy.rebuildMode === "task_flow", "a legacy record must read as the default rebuild: " + JSON.stringify(legacy));
    check(contextRebuildMode(legacy) === "task_flow", "an absent projection reads as the default rebuild");
    const sessionId = "s-persist";
    useAppStore.setState({
      activeSessionId: sessionId,
      sessions: [session(sessionId)],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { [sessionId]: [summaryMark("cp-base", 3, 90), restored] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    renderTranscript();
    mountInspector();
    check(rebuildRows().length === 1, "a persisted rebuild must render its line");
    check(rebuildRows()[0].getAttribute("data-rebuild-mode") === "message_flow", "the line must name the persisted projection");
    const label = rebuildRows()[0].querySelector(".transcript-rebuild-label").textContent;
    check(label === i18n.t("chat.contextRebuildMessageFlowSavings", { percent: 28 }),
      "the reopened line must read the persisted projection: " + label);
    expectMode("message_flow");
    check(undoBtn().disabled === false, "a persisted rebuild stays undoable");
    // Closing and reopening derives the mode from the chain again: no choice is
    // remembered, so only the persisted projection can put the panel back on
    // the message flow.
    flushSync(function () { document.querySelector(".context-inspector-trigger").click(); });
    check(!document.querySelector(".context-inspector-popover"), "the panel must close");
    mountInspector();
    renderTranscript();
    expectMode("message_flow");
    check(undoBtn().disabled === false, "reopening must keep the persisted rebuild");
    return { mode: selectedMode(), label: label };
  },
  // The palette and the slash command take no choice: they send exactly the
  // request this feature has always sent, whatever the panel shows.
  async legacyMode() {
    const sessionId = "s1";
    useAppStore.setState({
      activeSessionId: sessionId,
      sessions: [session(sessionId)],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { s1: [summaryMark("cp0", 1, 90)] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    renderTranscript();
    mountInspector();
    // The panel is on the message flow, and the command still asks for the
    // original rebuild: a command that names no mode sends no mode.
    await click(modeItem("message_flow"));
    check(selectedMode() === "message_flow", "the panel must offer the message flow before the command runs");
    const before = rebuildCalls().length;
    toasts.length = 0;
    await runPaletteCommand("builtin.agent.rebuildContext");
    check(rebuildCalls().length === before + 1, "the command must reach the host");
    const request = rebuildCalls()[rebuildCalls().length - 1].payload;
    check(request.sessionId === sessionId, "the command must name the active session");
    check(request.mode === "task_flow", "a command without a choice must send the default rebuild: " + JSON.stringify(request));
    const queued = useAppStore.getState().pendingContextRebuilds[sessionId];
    check(queued.mode === "task_flow", "the queued record must keep the default rebuild: " + JSON.stringify(queued));
    check(lastToast().message === i18n.t("contextRebuild.queued"), "queued toast expected");
    send(sessionId, { type: "compaction_start", reason: "manual", strategy: "task_flow" });
    send(sessionId, { type: "compaction_end", reason: "manual", ok: true, strategy: "task_flow",
      mark: taskFlowMark("cp-legacy-palette", 2), willRetry: false });
    await settle();
    renderTranscript();
    check(rebuildRows().length === 1, "the command's rebuild must install its line");
    check(rebuildRows()[0].getAttribute("data-rebuild-mode") === "task_flow", "the command's line must be the default projection");
    return { request: request, mode: selectedMode() };
  },
  // The screenshot scene: an installed message-flow checkpoint with the panel
  // open, in the locale under test. The row and the panel rectangle travel back
  // to the runner, which captures exactly those regions.
  async modeScene(locale, sessionId) {
    await i18n.changeLanguage(locale);
    await settle();
    const persisted = contextCompactionMark({
      id: "cp-shot-flow", throughMessageId: "m3", summary: "Message flow checkpoint rebuilt", retainedTail: [],
      details: { strategy: "task_flow", generation: 3, taskFlow: stats(), rebuildMode: "message_flow", contextUsage: rebuiltMetric },
      providerId: "p", modelId: "m", createdAt: at,
    });
    useAppStore.setState({
      activeSessionId: sessionId,
      sessions: [session(sessionId)],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { [sessionId]: [summaryMark("cp-shot-base", 2, 90), persisted] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    commandRoot.style.display = "";
    document.scrollingElement.scrollTop = 0;
    renderTranscript();
    mountInspector();
    await settle();
    // The visible copy, not the key: both locales name the modes in the reader's
    // own language.
    const expectedTaskFlow = locale === "zh-CN" ? "任务流" : "Task flow";
    const expectedMessageFlow = locale === "zh-CN" ? "消息流" : "Message flow";
    check(modeItems()[0].textContent === expectedTaskFlow, "the task-flow option must be localized: " + modeItems()[0].textContent);
    check(modeItems()[1].textContent === expectedMessageFlow, "the message-flow option must be localized: " + modeItems()[1].textContent);
    const hint = expectMode("message_flow");
    check(rebuildRows().length === 1, "the scene holds one message-flow line");
    const label = rebuildRows()[0].querySelector(".transcript-rebuild-label").textContent;
    check(label === i18n.t("chat.contextRebuildMessageFlowSavings", { percent: 28 }),
      "the scene's line must read the message-flow copy: " + label);
    const popover = document.querySelector(".context-inspector-popover");
    // The open panel is fully painted before the region is measured.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const style = getComputedStyle(popover);
      if (style.visibility === "visible" && style.opacity === "1") break;
      await frame();
    }
    check(getComputedStyle(popover).opacity === "1", "the panel must be fully open before capture");
    return { locale: locale, hint: hint, label: label,
      panel: clipRect(popover, 6),
      viewport: [window.innerWidth, window.innerHeight] };
  },
  // The transcript line alone, in the locale under test: the panel's own root is
  // hidden so the row sits at the top of the page and is measured whole.
  async modeRowScene(locale, sessionId) {
    await i18n.changeLanguage(locale);
    await settle();
    const persisted = contextCompactionMark({
      id: "cp-shot-row", throughMessageId: "m3", summary: "Message flow checkpoint rebuilt", retainedTail: [],
      details: { strategy: "task_flow", generation: 3, taskFlow: stats(), rebuildMode: "message_flow", contextUsage: rebuiltMetric },
      providerId: "p", modelId: "m", createdAt: at,
    });
    useAppStore.setState({
      activeSessionId: sessionId,
      sessions: [session(sessionId)],
      messages: [message("m1", "user", "first"), message("m2", "assistant", "answer"), message("m3", "user", "second")],
      sessionCompactions: { [sessionId]: [summaryMark("cp-shot-base", 2, 90), persisted] },
      pendingContextRebuilds: {}, runningSessions: {}, isRunning: false,
    });
    commandRoot.style.display = "none";
    document.scrollingElement.scrollTop = 0;
    renderTranscript();
    await settle();
    check(rebuildRows().length === 1, "the row scene holds one message-flow line");
    const label = rebuildRows()[0].querySelector(".transcript-rebuild-label").textContent;
    check(label === i18n.t("chat.contextRebuildMessageFlowSavings", { percent: 28 }),
      "the row scene must read the message-flow copy: " + label);
    check(rebuildRows()[0].getAttribute("data-rebuild-mode") === "message_flow", "the row scene must name the message flow");
    const rect = rebuildRows()[0].getBoundingClientRect();
    check(rect.top >= 0 && rect.bottom <= window.innerHeight,
      "the row scene must keep the line inside the viewport: " + JSON.stringify(rect));
    return { locale: locale, label: label, rect: clipRect(rebuildRows()[0], 10) };
  },
};
function compressLabel() {
  return i18n.t("commands.undoRebuildContext");
}
// The viewport rectangle a screenshot may clip to: padding around the node,
// clamped to the window so a capture never asks for a region off the page.
function clipRect(node, pad) {
  check(node, "screenshot target missing");
  const rect = node.getBoundingClientRect();
  check(rect.width > 0 && rect.height > 0, "screenshot target must occupy layout");
  const left = Math.max(0, Math.floor(rect.left) - pad);
  const top = Math.max(0, Math.floor(rect.top) - pad);
  const right = Math.min(window.innerWidth, Math.ceil(rect.right) + pad);
  const bottom = Math.min(window.innerHeight, Math.ceil(rect.bottom) + pad);
  check(right > left && bottom > top,
    "screenshot target must be inside the viewport: " + JSON.stringify(rect));
  return { x: left, y: top, width: right - left, height: bottom - top };
}
window.probe = probe;
window.__shotReady = true;
`;

test("context rebuild user path: both controls, undo lifecycle, single rebuild line, projection choice, failure, compaction, command, keyboard, narrow", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
  timeout: 180_000,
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
      '<!doctype html><meta charset="utf-8"><script>window.__earlyErrors=[];window.addEventListener("unhandledrejection",function(e){var r=e.reason;window.__earlyErrors.push((r&&r.stack)||String(r));});</script><div id="root"></div><link rel="stylesheet" href="renderer.css"><script type="module" src="renderer.js"></script>',
    );
    console.log(`REBUILD_SHOTS_DIR ${shots}`);
    await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow } = require("electron");
const { writeFile } = require("node:fs/promises");
const path = require("node:path");
const shotDir = ${JSON.stringify(shots)};
app.setPath("userData", path.join(__dirname, "profile"));
// Whether a captured frame actually holds rendered content. An offscreen
// window can answer its first captures with an unpainted surface, so every
// screenshot is checked instead of silently saving a blank frame.
function painted(image) {
  const bitmap = image.toBitmap ? image.toBitmap() : image.getBitmap();
  const stride = 4 * 97;
  let sampled = 0;
  let inked = 0;
  for (let index = 0; index + 2 < bitmap.length; index += stride) {
    sampled += 1;
    if (bitmap[index] < 245 || bitmap[index + 1] < 245 || bitmap[index + 2] < 245) inked += 1;
  }
  return sampled > 0 && inked / sampled > 0.02;
}
async function capture(win, name) {
  // The first capture otherwise lands before the stylesheet is applied, so wait
  // for the sheet and two frames before trusting what is on screen.
  await win.webContents.executeJavaScript("new Promise(function (resolve) { var link = document.querySelector('link[rel=stylesheet]'); var ready = function () { requestAnimationFrame(function () { requestAnimationFrame(function () { resolve(1); }); }); }; if (!link || link.sheet) ready(); else link.addEventListener('load', ready); });");
  // The saved frame is always the one committed after this call's own style
  // and layout pass, never the frame that was on screen before it.
  let image = await win.webContents.capturePage();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await win.webContents.executeJavaScript("new Promise(function (resolve) { requestAnimationFrame(function () { requestAnimationFrame(resolve); }); })");
    image = await win.webContents.capturePage();
    if (painted(image) && image.toPNG().length > 20000) break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  if (!painted(image)) throw new Error("screenshot " + name + " never painted");
  await writeFile(path.join(shotDir, "context-rebuild-" + name + ".png"), image.toPNG());
}

// How many distinguishable tones the frame holds. A uniform app background is a
// single tone; rendered text and its antialiasing are many.
function toneCount(image) {
  const bitmap = image.toBitmap ? image.toBitmap() : image.getBitmap();
  const tones = new Set();
  for (let index = 0; index + 2 < bitmap.length; index += 4 * 13) {
    tones.add((bitmap[index] >> 4) + "/" + (bitmap[index + 1] >> 4) + "/" + (bitmap[index + 2] >> 4));
  }
  return tones.size;
}
// A clipped capture of one transcript line: the probe reports the row's viewport
// rectangle, so the frame holds exactly that region and is judged by content
// instead of by the app's background. Each attempt waits two animation frames,
// never a timer, so the frame that was measured is the frame that is saved.
async function captureClip(win, name, region) {
  let image = null;
  let tones = 0;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await win.webContents.executeJavaScript("new Promise(function (resolve) { requestAnimationFrame(function () { requestAnimationFrame(function () { resolve(1); }); }); })");
    image = await win.webContents.capturePage(region);
    tones = toneCount(image);
    if (tones >= 3 && image.toPNG().length > 1200) break;
  }
  if (tones < 3) throw new Error("screenshot " + name + " holds no rendered text (tones " + tones + ")");
  const png = image.toPNG();
  await writeFile(path.join(shotDir, "context-rebuild-" + name + ".png"), png);
  return { name: name, region: region, bytes: png.length, tones: tones };
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
app.whenReady().then(async () => {
  // Hidden on purpose: capturePage and the probes work without a native
  // window; an off-screen visible window is still a visible window.
  const win = new BrowserWindow({ show: false, width: 900, height: 760,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  // Every rendered error is evidence: a screen that logs an error is not a
  // passing screen. The one exception is the sandbox bootstrap rejecting a URL
  // promise before any page script runs; it reproduces on the untouched base
  // revision, so it belongs to the harness environment, not this UI.
  const consoleErrors = [];
  const BOOTSTRAP_NOISE = /Failed to construct 'URL': Invalid URL/;
  win.webContents.on("console-message", (event) => {
    if (event.level === "error" && !BOOTSTRAP_NOISE.test(event.message)) {
      consoleErrors.push(event.message);
    }
  });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    // An offscreen window paints its first frame late, so settle the compositor
    // before the first screenshot instead of saving a blank frame.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await win.webContents.capturePage();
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
      await capture(win, locale + "-idle");
      results[locale].push({ step: "rebuildQueued", value: await run("window.probe.rebuildQueued()") });
      results[locale].push({ step: "rebuildApplying", value: await run("window.probe.rebuildApplying()") });
      results[locale].push({ step: "rebuildApplied", value: await run("window.probe.rebuildApplied(true)") });
      await capture(win, locale + "-rebuilt");
      results[locale].push({ step: "undoQueued", value: await run("window.probe.undoQueued()") });
      results[locale].push({ step: "undoApplying", value: await run("window.probe.undoApplying()") });
      results[locale].push({ step: "undone", value: await run("window.probe.undone()") });
      await capture(win, locale + "-undo");
      // Leave the session clean for the next locale.
      await run("window.probe.multipleRebuilds()");
      // The static marker alone, centred, in each locale. The capture is clipped
      // to the row rectangle the probe measured, so the subject fills the image.
      const markerScene = await run("window.probe.markerScreenshot(" + JSON.stringify(locale) + ")");
      results[locale + ":marker"] = markerScene;
      results[locale + ":marker:capture"] = await captureClip(win, locale + "-marker", markerScene.rect);
    }
    results.undoFailure = await run("window.probe.undoFailure()");
    results.plain = await run("window.probe.plainCompaction()");
    results.failedCompaction = await run("window.probe.failedCompactionKeeps()");
    results.multi = await run("window.probe.multipleRebuilds()");
    results.restore = await run("window.probe.reloadRestored()");
    results.remote = await run("window.probe.remoteSession()");
    results.native = await run("window.probe.nativeSession()");
    results.empty = await run("window.probe.emptySession()");
    results.estimateOnly = await run("window.probe.estimateWithoutProviderUsage()");
    await capture(win, "estimate-only");
    results.fallback = await run("window.probe.estimateFallback()");
    await capture(win, "estimate-fallback");
    results.superseded = await run("window.probe.newerProviderUsageSupersedes()");
    results.sessionUsage = await run("window.probe.sessionUsageScope()");
    await capture(win, "estimate-superseded");
    results.keyboard = await run("window.probe.keyboardSetup()");
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Tab" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Tab" });
    await wait(150);
    results.keyboardFocus = await run("window.probe.keyboardFocused()");
    win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
    win.webContents.sendInputEvent({ type: "char", keyCode: "\\r" });
    win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
    await wait(200);
    results.keyboardResult = await run("window.probe.keyboardResult()");
    win.setContentSize(360, 640);
    await wait(200);
    results.narrow = await run("window.probe.narrow()");
    await capture(win, "narrow-undo");
    win.setContentSize(900, 760);
    await wait(200);
    results.command = await run("window.probe.commandPath()");
    results.compacted = await run("window.probe.compactedState()");
    await capture(win, "compacted");
    results.failedCompact = await run("window.probe.failedCompactState()");
    await capture(win, "compact-failed");
    // The projection choice: a chosen mode travels with the request, the
    // checkpoint that lands decides the row wording, a command that names no
    // mode sends the default, and a reopened panel starts on the persisted
    // projection.
    results.modeFlow = await run("window.probe.modeFlow()");
    results.persistedMode = await run("window.probe.persistedMode()");
    results.legacyMode = await run("window.probe.legacyMode()");
    // The choice and the line it installed, clipped to each region in both
    // languages so the captured copy is the localized one.
    const modeShots = {};
    for (const locale of ["zh-CN", "en"]) {
      const scene = await run("window.probe.modeScene(" + JSON.stringify(locale) + ", " + JSON.stringify("s-shot-panel-" + locale) + ")");
      results["mode:" + locale] = scene;
      results["mode:" + locale + ":panel"] = await captureClip(win, locale + "-mode-panel", scene.panel);
      const rowScene = await run("window.probe.modeRowScene(" + JSON.stringify(locale) + ", " + JSON.stringify("s-shot-row-" + locale) + ")");
      results["mode:" + locale + ":row"] = await captureClip(win, locale + "-mode-row", rowScene.rect);
      modeShots[locale] = {
        panel: path.join(shotDir, "context-rebuild-" + locale + "-mode-panel.png"),
        row: path.join(shotDir, "context-rebuild-" + locale + "-mode-row.png"),
      };
    }
    console.log("REBUILD_MODE_SHOTS " + JSON.stringify(modeShots));
    if (consoleErrors.length) throw new Error("renderer console errors: " + JSON.stringify(consoleErrors));
    console.log("REBUILD_PROBE " + JSON.stringify({ passed: true, consoleErrors: consoleErrors.length, results: results }));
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
    const timer = setTimeout(() => child.kill("SIGKILL"), 150_000);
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
    const metrics = {};
    for (const locale of ["zh-CN", "en"]) {
      const scene = report.results["mode:" + locale];
      assert.ok(scene, "mode screenshot scene missing for " + locale);
      metrics[locale] = {
        idle: report.results[locale].find((step) => step.step === "idle").value,
        mode: {
          hint: scene.hint,
          label: scene.label,
          panel: join(shots, "context-rebuild-" + locale + "-mode-panel.png"),
          row: join(shots, "context-rebuild-" + locale + "-mode-row.png"),
        },
      };
    }
    metrics.narrow = report.results.narrow;
    metrics.modeFlow = report.results.modeFlow;
    metrics.persistedMode = report.results.persistedMode;
    metrics.legacyMode = report.results.legacyMode;
    console.log("REBUILD_METRICS " + JSON.stringify(metrics));
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});
