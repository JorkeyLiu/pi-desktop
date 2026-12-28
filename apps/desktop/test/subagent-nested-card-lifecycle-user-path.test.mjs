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
 * Nested delegation card lifecycle in a real Electron renderer against the
 * real app store (isolated profile, no real desktop, no runtime under test):
 *
 * Owner-tagged rows enter through the store exactly as live rows do — a
 * Nexus `Task` in the main turn, Inspector `Task` rows parented to the Nexus
 * call inside the Nexus panel, and a Nexus `TaskWait` row that is the only
 * carrier of the Inspector's completed timing. The Inspector card inside
 * the panel must follow the same lifecycle as a card in the main transcript:
 * one card per delegation in the main turn, a running elapsed clock that
 * ticks, a settled status with a frozen completion duration after TaskWait,
 * per-segment durations across a resume (no cross-card stretch), and the
 * same reading after unmount/remount. A completed non-Task (Bash) row keeps
 * its own start duration (toolDurationMs/toolCompletedAt), never a
 * delegation timing.
 *
 * Clock discipline: Date.now is replaced by a controlled virtual clock
 * that the probe advances explicitly, so every displayed elapsed value is
 * an exact function of the fixture timeline, never of how long the host
 * happened to take between polls. Running ticks are awaited as DOM
 * conditions (the card's own 1s interval re-reads the virtual clock);
 * there are no fixed-duration waits. The completion timeline is monotone: the
 * Inspector is observed running at ~65s, the clock is advanced to its
 * completion at 90s, and TaskWait then settles it at 90s — a duration
 * clearly distinct from the Task call's own 800ms toolDurationMs and
 * never shorter than the running reading it follows.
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
import { ChatTranscript } from "../../apps/desktop/src/features/chat/transcript/ChatTranscript";
import { SubagentDock } from "../../apps/desktop/src/components/SubagentDock";
import { SlotSessionProvider } from "../../apps/desktop/src/plugins/renderer-slots/use-slots";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { turnProcessTiming } from "../../apps/desktop/src/lib/turn-process";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

window.piDesktop = {
  platform: "linux",
  on() { return () => {}; },
  async invoke() { return { ok: true, data: {} }; },
};

const iso = (t) => new Date(t).toISOString();
// Controlled clock: components read Date.now(), so elapsed displays are
// determined by explicit advanceVirtual() calls below. Real timers are
// untouched; condition waits poll on them with a deadline.
const realDateNow = Date.now.bind(Date);
let virtualNow = realDateNow();
Date.now = () => virtualNow;
function advanceVirtual(ms) { virtualNow += ms; }
const pollDelay = () => new Promise((r) => setTimeout(r, 10));
async function waitForCondition(label, predicate, timeoutMs = 10_000) {
  const deadline = realDateNow() + timeoutMs;
  for (;;) {
    let ok = false;
    try { ok = predicate(); } catch { ok = false; }
    if (ok) return;
    if (realDateNow() >= deadline) throw new Error("timed out waiting for: " + label);
    await pollDelay();
  }
}
function seed(messages, { running = false, executing } = {}) {
  useAppStore.setState({
    activeSessionId: "s1",
    sessions: [{ id: "s1", source: "local", title: "fixture" }],
    messages,
    agentStatuses: { s1: { sessionId: "s1", isRunning: running, pendingToolConfirmations: 0,
      ...(executing !== undefined ? { executingDelegationIds: executing } : {}) } },
    runningSessions: { s1: running },
    isRunning: running,
    settings: { enterToSend: true },
    workPanelTabs: [],
    activeWorkPanelTabId: undefined,
  });
}
const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
// Frame sync only: callers that need a value to appear wait for that DOM
// condition explicitly (waitForCondition), never for a fixed duration.
async function settle() { await frame(); await frame(); await frame(); }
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
function unmount() {
  if (rootNode) { flushSync(() => rootNode.unmount()); rootNode = null; }
  if (host) { host.remove(); host = null; }
}
function parseDuration(text) {
  if (!text) return null;
  const m = text.trim().match(/^(?:(\d+)h )?(?:(\d+)m )?(?:(\d+)s)?$/);
  if (!m || (m[1] === undefined && m[2] === undefined && m[3] === undefined)) return null;
  return Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0);
}
function card(messageId) {
  const el = document.querySelector('.subagent-task[data-message-id="' + messageId + '"]');
  if (!el) return null;
  return {
    outcome: el.getAttribute("data-outcome"),
    status: el.querySelector(".subagent-task-status")?.textContent ?? null,
    durationText: el.querySelector(".subagent-task-duration")?.textContent ?? null,
    seconds: parseDuration(el.querySelector(".subagent-task-duration")?.textContent ?? ""),
    text: el.textContent ?? "",
  };
}
const allCards = () => [...document.querySelectorAll(".subagent-task")];
function cardStop(messageId) {
  return Boolean(document.querySelector('.subagent-task[data-message-id="' + messageId + '"] .subagent-stop-button'));
}
function dockPresent() {
  return Boolean(document.querySelector(".subagent-dock"));
}
function dockRowStopPresent() {
  return Boolean(document.querySelector(".subagent-dock-row .stop-btn"));
}
function mountMainWithDock(messages, isRunning) {
  mount(React.createElement(React.Fragment, null,
    React.createElement(ChatTranscript, { sessionId: "s1", messages, isRunning }),
    React.createElement(SubagentDock, { sessionId: "s1" })));
}

function taskRow(id, callId, delegationId, status, opts) {
  const { agent, description, parentCallId, parentDelegationId, startedAt, completedAt, resume } = opts;
  return {
    id, role: "tool", content: "", createdAt: iso(startedAt),
    toolName: "Task", toolCallId: callId,
    toolStatus: status === "running" ? "running" : "success",
    ...(parentCallId ? { parentToolCallId: parentCallId, agentName: "nexus" } : {}),
    toolArgs: { agent, task: "brief for " + description, description, ...(resume ? { resume } : {}) },
    toolDurationMs: 800,
    toolResult: { details: {
      delegationId, agent, status, startedAt,
      ...(completedAt !== undefined ? { completedAt } : {}),
      ...(parentDelegationId ? { parentDelegationId } : {}),
      modelId: "test-model", thinkingLevel: "high", toolCalls: 1, turns: 1,
    } },
  };
}
function answerRow(id, parentCallId, agentName, content) {
  return { id, role: "assistant", content, createdAt: iso(Date.now()), parentToolCallId: parentCallId, agentName, status: "complete" };
}

window.cardLifecycleProbe = async () => {
  const steps = {};
  const boot = Date.now();

  // --- Main session: Nexus card only, running clock ticks. ---
  const nexusMainStart = boot - 90_900;
  const nexusMain = taskRow("nexus-main", "call-nexus-main", "d-nexus-main", "running", {
    agent: "nexus", description: "Coordinate the audit", startedAt: nexusMainStart,
  });
  const inspMain = taskRow("insp-main", "call-insp-main", "d-insp-main", "running", {
    agent: "inspector", description: "Inspect the cache", parentCallId: "call-nexus-main",
    parentDelegationId: "d-nexus-main", startedAt: boot - 65_900,
  });
  const mainMessages = [
    { id: "u1", role: "user", content: "Coordinate the audit", createdAt: iso(boot - 120_000) },
    nexusMain,
    answerRow("a-nexus-main", "call-nexus-main", "nexus", "coordinating"),
    inspMain,
    answerRow("a-insp-main", "call-insp-main", "inspector", "inspecting"),
  ];
  seed(mainMessages, { running: true, executing: ["d-nexus-main", "d-insp-main"] });
  mount(React.createElement(ChatTranscript, { sessionId: "s1", messages: mainMessages, isRunning: true }));
  await settle();
  steps.mainCardCount = allCards().length;
  steps.mainCardIds = allCards().map((el) => el.getAttribute("data-message-id"));
  const mainBefore = card("nexus-main");
  steps.mainBefore = mainBefore;
  advanceVirtual(2_000);
  await waitForCondition("main card tick", () => (card("nexus-main")?.seconds ?? -1) >= mainBefore.seconds + 1);
  const mainAfter = card("nexus-main");
  steps.mainAfter = mainAfter;
  steps.mainTicked = mainBefore && mainAfter ? mainAfter.seconds - mainBefore.seconds : null;

  // --- Nexus panel: Inspector card running, clock ticks from its start. ---
  const inspStart = Date.now() - 65_900;
  const nexusDone = taskRow("nexus-p", "call-nexus", "d-nexus", "completed", {
    agent: "nexus", description: "Coordinate the audit",
    startedAt: inspStart - 240_000, completedAt: inspStart - 180_000,
  });
  const inspRunning = taskRow("insp-1", "call-insp-1", "d-insp-1", "running", {
    agent: "inspector", description: "Inspect the cache", parentCallId: "call-nexus",
    parentDelegationId: "d-nexus", startedAt: inspStart,
  });
  const bashStart = inspStart + 5000;
  const bashRow = {
    id: "bash-insp", role: "tool", content: "ok", createdAt: iso(bashStart),
    toolName: "Bash", toolCallId: "call-bash-insp", toolStatus: "success",
    parentToolCallId: "call-insp-1", agentName: "inspector",
    toolArgs: { command: "ls" },
    toolResult: { content: "ok" },
    toolCompletedAt: iso(bashStart + 3000), toolDurationMs: 3000, status: "complete",
  };
  const panelRunning = [
    nexusDone,
    answerRow("a-nexus-p", "call-nexus", "nexus", "coordinating"),
    inspRunning,
    bashRow,
    answerRow("a-insp-1", "call-insp-1", "inspector", "inspecting"),
  ];
  seed(panelRunning, { running: true, executing: ["d-insp-1"] });
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-nexus" }));
  await settle();
  steps.panelCardCountRunning = allCards().length;
  const runBefore = card("insp-1");
  steps.panelRunningBefore = runBefore;
  advanceVirtual(2_000);
  await waitForCondition("panel card tick", () => (card("insp-1")?.seconds ?? -1) >= runBefore.seconds + 1);
  const runAfter = card("insp-1");
  steps.panelRunningAfter = runAfter;
  steps.panelTicked = runBefore && runAfter ? runAfter.seconds - runBefore.seconds : null;
  // The Bash row is the Inspector's own tool, not a Nexus row: it draws in
  // the Inspector panel, and its span is its own start + toolDurationMs.
  steps.bashInNexusPanel = Boolean(document.querySelector('[data-message-id="bash-insp"]'));
  const bashTiming = turnProcessTiming([{ kind: "message", message: bashRow }]);
  steps.bashSpanMs = bashTiming.startedAt !== undefined && bashTiming.endedAt !== undefined
    ? bashTiming.endedAt - bashTiming.startedAt : null;
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-insp-1" }));
  await settle();
  const bashEl = document.querySelector('[data-message-id="bash-insp"]');
  steps.bashRendered = Boolean(bashEl);
  steps.bashText = bashEl?.textContent ?? null;
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-nexus" }));
  await settle();

  // --- TaskWait settles the Inspector (Task row itself unchanged). ---
  // The completion duration (90s) is longer than every running reading
  // observed above (~65-67s) and far from the Task call's own 800ms
  // toolDurationMs. The virtual clock is advanced to the completion
  // instant first, so completedAt is never in the future and the
  // displayed duration never moves backwards.
  const COMPLETION_MS = 90_000;
  const completionAt = inspStart + COMPLETION_MS;
  if (virtualNow < completionAt) advanceVirtual(completionAt - virtualNow);
  const waitRow = {
    id: "wait-1", role: "tool", content: "", createdAt: iso(virtualNow),
    toolName: "TaskWait", toolCallId: "call-wait-1", toolStatus: "success",
    parentToolCallId: "call-nexus", agentName: "nexus",
    toolArgs: { delegationIds: ["d-insp-1"] },
    toolResult: { details: { status: "completed", delegations: [{
      delegationId: "d-insp-1", agent: "inspector", status: "completed",
      startedAt: inspStart, completedAt: completionAt,
    }] } },
  };
  const panelSettled = [...panelRunning, waitRow];
  seed(panelSettled, { running: false, executing: [] });
  await waitForCondition("panel card settles", () => card("insp-1")?.outcome === "completed");
  const settledBefore = card("insp-1");
  steps.panelSettledBefore = settledBefore;
  // Freeze proof: advance the clock 10s further and remount, so the card
  // is recomputed against the new now; a settled duration must not move.
  advanceVirtual(10_000);
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-nexus" }));
  await settle();
  const settledAfter = card("insp-1");
  steps.panelSettledAfter = settledAfter;

  // --- Resume segment: second card gets its own segment duration. ---
  const seg2Start = Date.now() - 5900;
  const inspResumed = taskRow("insp-2", "call-insp-2", "d-insp-2", "running", {
    agent: "inspector", description: "Inspect the cache", parentCallId: "call-nexus",
    parentDelegationId: "d-nexus", startedAt: seg2Start, resume: "d-insp-1",
  });
  const panelResumed = [...panelSettled, inspResumed,
    answerRow("a-insp-2", "call-insp-2", "inspector", "inspecting again")];
  seed(panelResumed, { running: true, executing: ["d-insp-2"] });
  await settle();
  steps.panelCardCountResumed = allCards().length;
  const seg1AfterResume = card("insp-1");
  const seg2Before = card("insp-2");
  steps.seg1AfterResume = seg1AfterResume;
  steps.seg2Before = seg2Before;
  advanceVirtual(2_000);
  await waitForCondition("resumed card tick", () => (card("insp-2")?.seconds ?? -1) >= seg2Before.seconds + 1);
  const seg2After = card("insp-2");
  steps.seg1AfterSeg2Tick = card("insp-1");
  steps.seg2After = seg2After;
  steps.seg2Ticked = seg2Before && seg2After ? seg2After.seconds - seg2Before.seconds : null;

  // --- Remount: settled stays frozen, running resumes from its start. ---
  mount(React.createElement(SubagentTranscriptTab, { delegationId: "d-nexus" }));
  await settle();
  steps.remountSeg1 = card("insp-1");
  steps.remountSeg2 = card("insp-2");
  steps.remountCardCount = allCards().length;

  // --- Main remount: still one card. ---
  seed(mainMessages, { running: true, executing: ["d-nexus-main", "d-insp-main"] });
  mount(React.createElement(ChatTranscript, { sessionId: "s1", messages: mainMessages, isRunning: true }));
  await settle();
  steps.mainRemountCount = allCards().length;
  steps.mainRemountCard = card("nexus-main");

  // --- Status convergence: the same visible dispatch id on the main card
  // and in the Dock follows the known executing authority together. [] is
  // known-empty (not unknown), [id] is known-executing, and an omitted
  // authority keeps the snapshot/turnLive fallback. ---
  const convStart = Date.now() - 30_900;
  const convTask = taskRow("conv-1", "call-conv-1", "d-conv-1", "running", {
    agent: "inspector", description: "Converge the statuses", startedAt: convStart,
  });
  const convMessages = [
    { id: "u-conv", role: "user", content: "Converge the statuses", createdAt: iso(convStart - 1000) },
    convTask,
    answerRow("a-conv-1", "call-conv-1", "inspector", "working"),
  ];
  // Live turn + known-empty authority: the card demotes with the Dock.
  seed(convMessages, { running: true, executing: [] });
  mountMainWithDock(convMessages, true);
  await settle();
  steps.convLiveEmptyCard = card("conv-1");
  steps.convLiveEmptyStop = cardStop("conv-1");
  steps.convLiveEmptyDock = dockPresent();
  steps.convLiveEmptyDockStop = dockRowStopPresent();
  // Idle turn + known-executing authority: the card runs with the Dock,
  // stop handles on both surfaces, and the card clock ticks.
  seed(convMessages, { running: false, executing: ["d-conv-1"] });
  mountMainWithDock(convMessages, false);
  await settle();
  steps.convIdleExecCard = card("conv-1");
  steps.convIdleExecStop = cardStop("conv-1");
  steps.convIdleExecDock = dockPresent();
  steps.convIdleExecDockStop = dockRowStopPresent();
  const convExecBefore = steps.convIdleExecCard;
  advanceVirtual(2_000);
  await waitForCondition("convergence card tick", () => (card("conv-1")?.seconds ?? -1) >= (convExecBefore?.seconds ?? 0) + 1);
  steps.convIdleExecCardAfter = card("conv-1");
  steps.convTicked = convExecBefore && steps.convIdleExecCardAfter
    ? steps.convIdleExecCardAfter.seconds - convExecBefore.seconds : null;
  // Unknown authority (omitted): the snapshot/turnLive fallback stands.
  seed(convMessages, { running: true });
  mountMainWithDock(convMessages, true);
  await settle();
  steps.convUnknownLiveCard = card("conv-1");
  steps.convUnknownLiveStop = cardStop("conv-1");
  seed(convMessages, { running: false });
  mountMainWithDock(convMessages, false);
  await settle();
  steps.convUnknownIdleCard = card("conv-1");
  steps.convUnknownIdleStop = cardStop("conv-1");
  // Transitions without a remount: known-executing -> known-empty ->
  // known-executing moves the mounted card and Dock together.
  seed(convMessages, { running: false, executing: ["d-conv-1"] });
  mountMainWithDock(convMessages, false);
  await settle();
  seed(convMessages, { running: true, executing: [] });
  await waitForCondition("convergence demotes", () => card("conv-1")?.outcome === "aborted" && !dockPresent());
  steps.convTransitionEmptyCard = card("conv-1");
  steps.convTransitionEmptyStop = cardStop("conv-1");
  seed(convMessages, { running: false, executing: ["d-conv-1"] });
  await waitForCondition("convergence promotes", () => card("conv-1")?.outcome === "running" && dockPresent());
  steps.convTransitionExecCard = card("conv-1");
  steps.convTransitionExecStop = cardStop("conv-1");
  steps.convTransitionDockStop = dockRowStopPresent();
  // Explicit recorded terminal outranks a transiently naming authority
  // on the actual card and Dock: a completed Task payload stays
  // completed (no stop, no Dock row) while the authority names its id.
  const convDoneStart = Date.now() - 20_900;
  const convDoneMessages = [
    { id: "u-conv-done", role: "user", content: "Settle explicitly", createdAt: iso(convDoneStart - 1000) },
    taskRow("conv-done", "call-conv-done", "d-conv-done", "completed", {
      agent: "inspector", description: "Settle explicitly",
      startedAt: convDoneStart, completedAt: convDoneStart + 10_000,
    }),
    answerRow("a-conv-done", "call-conv-done", "inspector", "done"),
  ];
  seed(convDoneMessages, { running: true, executing: ["d-conv-done"] });
  mountMainWithDock(convDoneMessages, true);
  await settle();
  steps.convNamedTerminalCard = card("conv-done");
  steps.convNamedTerminalStop = cardStop("conv-done");
  steps.convNamedTerminalDock = dockPresent();
  // Lifecycle-only explicit aborted (Task payload still running) also
  // outranks the naming authority on both surfaces.
  const convAbortStart = Date.now() - 15_900;
  const convAbortMessages = [
    { id: "u-conv-abort", role: "user", content: "Abort explicitly", createdAt: iso(convAbortStart - 1000) },
    taskRow("conv-abort", "call-conv-abort", "d-conv-abort", "running", {
      agent: "inspector", description: "Abort explicitly", startedAt: convAbortStart,
    }),
    {
      id: "wait-conv-abort", role: "tool", content: "", createdAt: iso(Date.now()),
      toolName: "TaskWait", toolCallId: "call-wait-conv-abort", toolStatus: "success",
      toolArgs: { delegationIds: ["d-conv-abort"] },
      toolResult: { details: { status: "completed", delegations: [{
        delegationId: "d-conv-abort", agent: "inspector", status: "aborted",
        startedAt: convAbortStart, completedAt: convAbortStart + 5_000,
      }] } },
    },
    answerRow("a-conv-abort", "call-conv-abort", "inspector", "aborted"),
  ];
  seed(convAbortMessages, { running: true, executing: ["d-conv-abort"] });
  mountMainWithDock(convAbortMessages, true);
  await settle();
  steps.convLifecycleAbortedCard = card("conv-abort");
  steps.convLifecycleAbortedStop = cardStop("conv-abort");
  steps.convLifecycleAbortedDock = dockPresent();

  steps.passed =
    steps.mainCardCount === 1 &&
    JSON.stringify(steps.mainCardIds) === JSON.stringify(["nexus-main"]) &&
    mainBefore?.outcome === "running" && mainBefore?.status === "Running" &&
    mainBefore?.seconds >= 90 && steps.mainTicked >= 1 &&
    steps.panelCardCountRunning === 1 &&
    runBefore?.outcome === "running" && runBefore?.status === "Running" &&
    runBefore?.seconds >= 65 && steps.panelTicked >= 1 &&
    steps.bashRendered === true && steps.bashSpanMs === 3000 &&
    settledBefore?.outcome === "completed" && settledBefore?.status === "Completed" &&
    settledBefore?.seconds === 90 &&
    settledAfter?.seconds === 90 && settledAfter?.status === "Completed" &&
    steps.panelCardCountResumed === 2 &&
    seg1AfterResume?.seconds === 90 && seg1AfterResume?.status === "Completed" &&
    steps.seg1AfterSeg2Tick?.seconds === 90 && steps.seg1AfterSeg2Tick?.status === "Completed" &&
    seg2Before?.outcome === "running" && seg2Before?.seconds >= 5 && seg2Before?.seconds < 20 &&
    steps.seg2Ticked >= 1 &&
    steps.remountSeg1?.seconds === 90 && steps.remountSeg1?.status === "Completed" &&
    steps.remountSeg2?.outcome === "running" &&
    steps.remountSeg2?.seconds >= seg2After?.seconds &&
    steps.remountCardCount === 2 &&
    steps.mainRemountCount === 1 &&
    steps.mainRemountCard?.outcome === "running" &&
    steps.convLiveEmptyCard?.outcome === "aborted" &&
    steps.convLiveEmptyStop === false &&
    steps.convLiveEmptyDock === false && steps.convLiveEmptyDockStop === false &&
    steps.convIdleExecCard?.outcome === "running" && steps.convIdleExecCard?.status === "Running" &&
    steps.convIdleExecStop === true &&
    steps.convIdleExecDock === true && steps.convIdleExecDockStop === true &&
    steps.convTicked >= 1 &&
    steps.convUnknownLiveCard?.outcome === "running" && steps.convUnknownLiveStop === true &&
    steps.convUnknownIdleCard?.outcome === "aborted" && steps.convUnknownIdleStop === false &&
    steps.convTransitionEmptyCard?.outcome === "aborted" && steps.convTransitionEmptyStop === false &&
    steps.convTransitionExecCard?.outcome === "running" && steps.convTransitionExecStop === true &&
    steps.convTransitionDockStop === true &&
    steps.convNamedTerminalCard?.outcome === "completed" &&
    steps.convNamedTerminalStop === false && steps.convNamedTerminalDock === false &&
    steps.convLifecycleAbortedCard?.outcome === "aborted" &&
    steps.convLifecycleAbortedStop === false && steps.convLifecycleAbortedDock === false;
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
    console.log("CARD_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.cardLifecycleProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`;

test("nested Inspector card in Nexus panel follows the main-session card lifecycle", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".subagent-card-lifecycle-"));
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
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    } finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-9000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("CARD_PROBE "));
    assert.ok(line, output.slice(-9000));
    const result = JSON.parse(line.slice("CARD_PROBE ".length));
    assert.equal(result.passed, true, JSON.stringify(result, null, 2));
    assert.equal(result.mainCardCount, 1);
    assert.deepEqual(result.mainCardIds, ["nexus-main"]);
    assert.ok(result.mainTicked >= 1, JSON.stringify(result));
    assert.ok(result.panelTicked >= 1, JSON.stringify(result));
    assert.equal(result.panelSettledAfter.seconds, 90);
    assert.equal(result.panelSettledAfter.status, "Completed");
    assert.equal(result.seg1AfterResume.seconds, 90);
    assert.equal(result.seg1AfterSeg2Tick.seconds, 90);
    assert.ok(result.seg2Before.seconds >= 5 && result.seg2Before.seconds < 20, JSON.stringify(result));
    assert.equal(result.bashSpanMs, 3000);
    assert.equal(result.remountSeg1.seconds, 90);
    assert.equal(result.mainRemountCount, 1);
    assert.equal(result.convLiveEmptyCard.outcome, "aborted", JSON.stringify(result));
    assert.equal(result.convLiveEmptyStop, false);
    assert.equal(result.convLiveEmptyDock, false);
    assert.equal(result.convIdleExecCard.outcome, "running", JSON.stringify(result));
    assert.equal(result.convIdleExecStop, true);
    assert.equal(result.convIdleExecDock, true);
    assert.equal(result.convIdleExecDockStop, true);
    assert.ok(result.convTicked >= 1, JSON.stringify(result));
    assert.equal(result.convUnknownLiveCard.outcome, "running");
    assert.equal(result.convUnknownIdleCard.outcome, "aborted");
    assert.equal(result.convTransitionEmptyCard.outcome, "aborted");
    assert.equal(result.convTransitionExecCard.outcome, "running");
    assert.equal(result.convTransitionDockStop, true);
    assert.equal(result.convNamedTerminalCard.outcome, "completed", JSON.stringify(result));
    assert.equal(result.convNamedTerminalStop, false);
    assert.equal(result.convNamedTerminalDock, false);
    assert.equal(result.convLifecycleAbortedCard.outcome, "aborted", JSON.stringify(result));
    assert.equal(result.convLifecycleAbortedStop, false);
    assert.equal(result.convLifecycleAbortedDock, false);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
