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
 * P1 UI notification boundary, driven through the real AppStore in an
 * isolated Electron renderer. Raw state and programmatic subscribers stay
 * synchronous; only the React hook notification coalesces to one latest
 * snapshot per frame. The frame clock is manual (one drain = one frame),
 * so no assertion sleeps on the batch window. The only fake is the preload
 * IPC boundary (session list/detail reads).
 */
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";

const AT = "2026-09-01T00:00:00.000Z";
const AT_MS = Date.parse(AT);

// --- manual frame clock: one drain is one animation frame -----------------
const rafQueue = new Map();
let rafSeq = 0;
window.requestAnimationFrame = (cb) => { const id = (rafSeq += 1); rafQueue.set(id, cb); return id; };
window.cancelAnimationFrame = (id) => { rafQueue.delete(id); };
const drainFrame = () => {
  const cbs = [...rafQueue.values()];
  rafQueue.clear();
  cbs.forEach((cb) => cb(AT_MS));
};
const drainAndFlush = () => flushSync(() => { drainFrame(); });

// --- preload IPC fake -------------------------------------------------------
const s1Detail = {
  id: "s1", source: "local", title: "fixture-one", createdAt: AT, updatedAt: AT,
  mode: "agent", thinkingLevel: "off", messageCount: 2, messages: [],
  permissionMode: "inherit", providerId: "provider-1", modelId: "model-1",
};
const s2Detail = {
  id: "s2", source: "local", title: "fixture-two", createdAt: AT, updatedAt: AT,
  mode: "agent", thinkingLevel: "off", messageCount: 1,
  messages: [{ id: "s2-msg", role: "assistant", content: "s2 hello", createdAt: AT, status: "complete" }],
  permissionMode: "inherit", providerId: "provider-1", modelId: "model-1",
};
window.piDesktop = {
  platform: "darwin",
  on() { return () => {}; },
  async invoke(channel, first) {
    const data = channel.includes("session/list") ? { sessions: [s1Detail, s2Detail] }
      : channel.includes("session/get") ? { session: first?.id === "s2" ? s2Detail : s1Detail }
      : channel.includes("queue") ? { entries: [] }
      : {};
    return { ok: true, data };
  },
};

function seed() {
  useAppStore.setState({
    activeSessionId: "s1",
    sessions: [s1Detail, s2Detail],
    messages: [
      { id: "answer", role: "assistant", content: "", status: "streaming", createdAt: AT },
      { id: "call-1", role: "tool", toolCallId: "call-1", toolName: "Read", toolStatus: "running", status: "streaming", content: "", createdAt: AT },
    ],
    runningSessions: { s1: true },
    isRunning: true,
    agentStatuses: {},
    pendingPermissions: {},
    error: null,
    settings: { enterToSend: true },
  });
}

const renders = { main: 0, late: 0, errorOnly: 0 };
function MainProbe(props) {
  renders.main += 1;
  const text = useAppStore((s) => s.messages.map((m) => m.content).join("/"));
  const running = useAppStore((s) => s.isRunning);
  const perms = useAppStore((s) => (s.activeSessionId ? (s.pendingPermissions[s.activeSessionId]?.length ?? 0) : 0));
  const error = useAppStore((s) => s.error);
  const active = useAppStore((s) => s.activeSessionId);
  return React.createElement("div", { id: props?.id ?? "main" }, text + "#" + String(running) + "#" + perms + "#" + (error ?? "") + "#" + (active ?? ""));
}
function LateProbe() {
  renders.late += 1;
  const text = useAppStore((s) => s.messages.map((m) => m.content).join("/"));
  return React.createElement("div", { id: "late" }, text);
}
function ErrorProbe() {
  renders.errorOnly += 1;
  const error = useAppStore((s) => s.error);
  return React.createElement("div", { id: "erronly" }, error ?? "none");
}
function mountInto(id, element) {
  const host = document.createElement("div");
  host.id = id;
  document.body.append(host);
  const node = createRoot(host);
  flushSync(() => node.render(element));
  return { host, node };
}
const text = (id) => document.getElementById(id)?.textContent ?? "";
const macrotask = () => new Promise((r) => setTimeout(r, 0));

async function runProbe() {
  const steps = {};
  const store = () => useAppStore.getState();

  seed();
  const main = mountInto("main-host", React.createElement(MainProbe));
  steps.mountText = text("main");
  steps.mountRenders = renders.main;

  // Raw programmatic observer: must fire synchronously per raw set.
  let rawCalls = 0;
  const offRaw = useAppStore.subscribe(() => { rawCalls += 1; });
  const rawBefore = rawCalls;

  // Representative path: delta -> tool_end -> permission -> message_end ->
  // agent_end. A macrotask between events lets React flush any synchronous
  // notification it received, so intermediate DOM can only stay at the
  // mounted snapshot if UI notifications wait for the (manual) frame.
  const ev = (event) => store().handleAgentEvent({ sessionId: "s1", ts: AT_MS, event });
  ev({ type: "message_update", stream: "delta", deltaText: "partial", message: { id: "answer", role: "assistant", content: "", status: "streaming", createdAt: AT } });
  await macrotask();
  ev({ type: "tool_end", toolCallId: "call-1", result: "tool-done", isError: false });
  await macrotask();
  steps.domMidFrame = text("main");
  steps.rendersMidFrame = renders.main;
  ev({ type: "tool_permission_request", request: { requestId: "perm-1", sessionId: "s1", toolCallId: "tc-2", toolName: "Read", argsPreview: "file", risk: "low", reason: "fixture" } });
  steps.statePermsAfterPermission = store().pendingPermissions["s1"]?.length ?? 0;
  await macrotask();
  ev({ type: "message_end", message: { id: "answer", role: "assistant", content: "final", status: "complete", createdAt: AT } });
  await macrotask();
  ev({ type: "agent_end" });

  steps.rawCallsDuringEvents = rawCalls - rawBefore;
  steps.stateFinalBeforeFrame = store().messages.map((m) => m.content).join("/");
  steps.stateRunningBeforeFrame = store().isRunning;
  steps.statePermsBeforeFrame = store().pendingPermissions["s1"]?.length ?? 0;
  steps.turnResultBeforeFrame = store().latestTurnResults["s1"]?.status ?? null;
  steps.toolStatusBeforeFrame = store().messages.find((m) => m.toolCallId === "call-1")?.toolStatus ?? null;
  steps.domBeforeFrame = text("main");
  steps.rendersBeforeFrame = renders.main;
  steps.pendingFramesBeforeDrain = rafQueue.size;

  // A component mounting mid-frame reads the latest state immediately.
  const late = mountInto("late-host", React.createElement(LateProbe));
  steps.lateMountText = text("late");

  drainAndFlush();
  await macrotask();
  steps.domAfterFrame = text("main");
  steps.rendersAfterFrameDelta = renders.main - steps.rendersBeforeFrame;

  // Unrelated selector: error-only probe in its own root must not render
  // when only messages change.
  const errRoot = mountInto("err-host", React.createElement(ErrorProbe));
  const errBefore = renders.errorOnly;
  const mainBeforeUnrelated = renders.main;
  useAppStore.setState((s) => ({
    messages: s.messages.map((m, i) => (i === 0 ? { ...m, content: "final-v2" } : m)),
  }));
  drainAndFlush();
  await macrotask();
  steps.unrelatedDom = text("main");
  steps.unrelatedErrorRendersDelta = renders.errorOnly - errBefore;
  steps.unrelatedMainRendersDelta = renders.main - mainBeforeUnrelated;

  // Reentrancy: a business observer sets state from inside a raw
  // notification; the UI still coalesces to one frame with the latest value.
  let reentered = false;
  const offReenter = useAppStore.subscribe((s) => {
    if (s.error === "outer" && !reentered) {
      reentered = true;
      useAppStore.setState({ error: "inner" });
    }
  });
  const mainBeforeReenter = renders.main;
  useAppStore.setState({ error: "outer" });
  steps.reenterStateBeforeFrame = store().error;
  drainAndFlush();
  await macrotask();
  steps.reenterDom = text("main");
  steps.reenterRendersDelta = renders.main - mainBeforeReenter;
  offReenter();

  // Error/stop path: a TURN_ABORTED error settles the streaming row and
  // stops the run immediately in raw state, one UI frame later in the DOM.
  const mainBeforeError = renders.main;
  useAppStore.setState((s) => ({
    isRunning: true,
    messages: [...s.messages, { id: "err-row", role: "assistant", content: "partial-err", status: "streaming", createdAt: AT }],
  }));
  ev({ type: "error", error: { code: "TURN_ABORTED", message: "fixture boom" } });
  steps.errorStateStatus = store().messages.find((m) => m.id === "err-row")?.status ?? null;
  steps.errorStateRunning = store().isRunning;
  drainAndFlush();
  await macrotask();
  steps.errorDom = text("main");
  steps.errorRendersDelta = renders.main - mainBeforeError;

  // Session switch through the real action (external api mocked).
  const mainBeforeSwitch = renders.main;
  steps.domBeforeSwitch = text("main");
  await store().selectSession("s2");
  steps.switchStateActive = store().activeSessionId;
  steps.switchStateText = store().messages.map((m) => m.content).join("/");
  steps.switchDomBeforeFrame = text("main");
  drainAndFlush();
  await macrotask();
  steps.switchDomAfterFrame = text("main");
  steps.switchRendersDelta = renders.main - mainBeforeSwitch;

  // Teardown: unmounting the last React subscriber cancels the pending
  // frame and disconnects; later raw sets schedule nothing and render nothing.
  useAppStore.setState({ error: "pre-unmount" });
  steps.pendingBeforeUnmount = rafQueue.size;
  flushSync(() => { late.node.unmount(); });
  flushSync(() => { errRoot.node.unmount(); });
  flushSync(() => { main.node.unmount(); });
  steps.pendingAfterUnmount = rafQueue.size;
  const mainAfterUnmount = renders.main;
  useAppStore.setState({ error: "after-unmount" });
  useAppStore.setState({ error: "after-unmount-2" });
  drainAndFlush();
  await macrotask();
  steps.rendersAfterUnmountDelta = renders.main - mainAfterUnmount;
  steps.pendingAfterUnmountSets = rafQueue.size;

  // Remount reads the latest state immediately, no stale snapshot.
  const remounted = mountInto("remount-host", React.createElement(MainProbe, { id: "remounted" }));
  steps.remountText = text("remounted");
  flushSync(() => { remounted.node.unmount(); });
  offRaw();

  steps.passed =
    steps.mountText.startsWith("/") &&
    steps.rawCallsDuringEvents >= 3 &&
    steps.domMidFrame === steps.mountText &&
    steps.rendersMidFrame === steps.mountRenders &&
    steps.statePermsAfterPermission === 1 &&
    steps.stateFinalBeforeFrame === "final/tool-done" &&
    steps.stateRunningBeforeFrame === false &&
    steps.statePermsBeforeFrame === 0 &&
    steps.turnResultBeforeFrame === "completed" &&
    steps.toolStatusBeforeFrame === "success" &&
    steps.domBeforeFrame === steps.mountText &&
    steps.rendersBeforeFrame === steps.mountRenders &&
    steps.pendingFramesBeforeDrain >= 1 &&
    steps.lateMountText === "final/tool-done" &&
    steps.domAfterFrame.startsWith("final/tool-done#false#0") &&
    steps.rendersAfterFrameDelta === 1 &&
    steps.unrelatedDom.startsWith("final-v2/tool-done") &&
    steps.unrelatedErrorRendersDelta === 0 &&
    steps.unrelatedMainRendersDelta === 1 &&
    steps.reenterStateBeforeFrame === "inner" &&
    steps.reenterDom.includes("#inner#") &&
    steps.reenterRendersDelta === 1 &&
    steps.errorStateStatus === "aborted" &&
    steps.errorStateRunning === false &&
    steps.errorDom.includes("partial-err") &&
    steps.errorRendersDelta === 1 &&
    steps.switchDomBeforeFrame === steps.domBeforeSwitch &&
    steps.switchStateActive === "s2" &&
    steps.switchStateText === "s2 hello" &&
    steps.switchRendersDelta === 1 &&
    steps.switchDomAfterFrame.startsWith("s2 hello#") &&
    steps.pendingAfterUnmount === 0 &&
    steps.rendersAfterUnmountDelta === 0 &&
    steps.pendingAfterUnmountSets === 0 &&
    steps.remountText.includes("#after-unmount-2#");
  return steps;
};
window.uiNotifyProbe = async () => {
  try { return await runProbe(); }
  catch (e) { return { probeError: String(e?.stack ?? e) }; }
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
    console.log("UI_NOTIFY_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.uiNotifyProbe()")));
    app.exit(0);
  } catch (error) { console.error("UI_NOTIFY_ERROR " + JSON.stringify({ message: String(error?.message ?? error), stack: String(error?.stack ?? "") })); app.exit(1); }
});
`;

test("React notifications coalesce to one latest snapshot per frame while raw state stays immediate", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".ui-notify-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      loader: { ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".otf": "empty", ".css": "empty", ".svg": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/i18next/react-i18next/dist/es"),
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
      code = await new Promise((resolve, reject) => {
        child.once("error", reject); child.once("close", resolve);
      });
    } finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-12000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("UI_NOTIFY_PROBE "));
    assert.ok(line, output.slice(-12000));
    const result = JSON.parse(line.slice("UI_NOTIFY_PROBE ".length));
    assert.equal(result.passed, true, JSON.stringify(result, null, 2));
  } finally { await rm(temp, { recursive: true, force: true }); }
});
