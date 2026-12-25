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
 * Single-clock transcript projection, driven through the real hook entry
 * (`useTranscriptScroll`) wired to the real app store exactly as
 * ChatTranscript wires it: messages and compactions arrive through the UI
 * notification boundary, and the hook's rendered entries are the visible
 * result. The frame clock is manual (one drain = one animation frame), so
 * the assertion after a publish reads the DOM synchronously inside the
 * same frame commit — no sleep, no waiting for a later lane to catch up.
 * On the old code the whole-projection `useDeferredValue` rendered the
 * previous projection in that commit, so the new body/status only appeared
 * after React flushed the deferred lane; the synchronous assertions below
 * fail there and pass once the projection has the one UI-publish clock.
 * The only fake is the preload IPC boundary the store import touches.
 */
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { useTranscriptScroll } from "../../apps/desktop/src/features/chat/transcript/hooks/useTranscriptScroll";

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
const macrotask = () => new Promise((r) => setTimeout(r, 0));

// --- preload IPC fake -------------------------------------------------------
window.piDesktop = {
  platform: "darwin",
  on() { return () => {}; },
  async invoke() { return { ok: true, data: {} }; },
};

const msgText = (m) => (m ? m.id + ":" + (m.content ?? "") + ":" + (m.status ?? "") : "");
function entryText(entry) {
  if (!entry) return "";
  if (entry.kind === "message") return msgText(entry.message);
  if (entry.kind === "compaction") return "compaction:" + entry.mark.id;
  if (entry.kind === "assistant-turn") {
    const parts = [];
    for (const part of entry.parts) {
      if (part.kind === "message") parts.push(msgText(part.message));
      else for (const item of part.items ?? []) parts.push(msgText(item.message));
    }
    return parts.join("|");
  }
  return "";
}

// The probe is the seam ChatTranscript drives: store messages/compactions in,
// the hook's mounted entries out as visible text. The scroll refs attach to
// real divs so the hook's layout effects run against a real scroller.
function TranscriptProbe({ sessionId }) {
  const messages = useAppStore((s) => s.messages);
  const compactions = useAppStore((s) => (sessionId ? s.sessionCompactions[sessionId] : undefined));
  const isRunning = useAppStore((s) => s.isRunning);
  const hook = useTranscriptScroll({
    sessionId,
    messages,
    compactions,
    hasMoreBefore: false,
    isRunning,
    askPending: false,
    paneVisible: true,
    searchTarget: null,
    readingWindow: false,
    hasMoreAfter: false,
    loadingLater: false,
    laterFailed: false,
  });
  const visible = [...hook.historyEntries, hook.tailEntry].map(entryText).filter(Boolean).join(";;");
  return React.createElement(
    "div",
    { ref: hook.wrapRef },
    React.createElement(
      "div",
      { ref: hook.scrollRef, onScroll: hook.handleScroll, style: { height: "400px", overflowY: "auto" } },
      React.createElement(
        "div",
        { ref: hook.contentRef },
        React.createElement("div", { ref: hook.historyBoundaryRef }),
        React.createElement("div", { id: "visible" }, visible),
        React.createElement("div", { ref: hook.laterBoundaryRef }),
      ),
    ),
  );
}

// Keyed by session, mirroring SessionPane: a switch mounts a fresh pane.
function ProbeRoot() {
  const active = useAppStore((s) => s.activeSessionId);
  return React.createElement(TranscriptProbe, { key: active ?? "", sessionId: active });
}

const text = () => document.getElementById("visible")?.textContent ?? "";

async function runProbe() {
  const steps = {};
  const store = () => useAppStore.getState();

  useAppStore.setState({
    activeSessionId: "s1",
    messages: [
      { id: "q1", role: "user", content: "question one", createdAt: AT },
      { id: "a1", role: "assistant", content: "draft-1", status: "streaming", createdAt: AT },
    ],
    sessionCompactions: {},
    runningSessions: { s1: true },
    isRunning: true,
    agentStatuses: {},
    pendingPermissions: {},
    error: null,
    settings: { enterToSend: true },
  });

  const host = document.createElement("div");
  host.id = "host";
  document.body.append(host);
  const node = createRoot(host);
  flushSync(() => node.render(React.createElement(ProbeRoot)));
  drainAndFlush();
  await macrotask();
  drainAndFlush();
  await macrotask();
  steps.mountText = text();

  // The representative publish: the same assistant message's body and status
  // change together in one raw publication. The UI frame delivers it; the
  // DOM captured synchronously after that frame must already show the new
  // body with the new status — the projection has no second clock to wait on.
  useAppStore.setState((s) => ({
    messages: s.messages.map((m) => (m.id === "a1" ? { ...m, content: "final-2", status: "complete" } : m)),
  }));
  steps.stateAfterPublish = store().messages.map(msgText).join(";;");
  steps.domBeforeFrame = text();
  drainAndFlush();
  steps.domAfterPublishSync = text();
  await macrotask();
  drainAndFlush();
  await macrotask();
  steps.domAfterSettle = text();

  // A compaction boundary published the same way lands in the same commit.
  const mark = { id: "cmp-1", throughMessageId: "q1", generation: 1, summaryTokens: 0, summarized: true };
  useAppStore.setState({ sessionCompactions: { s1: [mark] } });
  drainAndFlush();
  steps.domAfterCompactionSync = text();

  // Session switch: a fresh keyed pane shows the destination session's rows
  // in message order, with nothing of the previous session left visible.
  useAppStore.setState({
    activeSessionId: "s2",
    messages: [
      { id: "s2q", role: "user", content: "s2 question", createdAt: AT },
      { id: "s2a", role: "assistant", content: "s2-final", status: "complete", createdAt: AT },
    ],
    sessionCompactions: { s2: [] },
    isRunning: false,
  });
  drainAndFlush();
  steps.domAfterSwitchSync = text();
  await macrotask();
  drainAndFlush();
  steps.domAfterSwitchSettle = text();

  flushSync(() => node.unmount());

  const switchText = steps.domAfterSwitchSync;
  steps.passed =
    steps.mountText.includes("a1:draft-1:streaming") &&
    steps.mountText.includes("q1:question one:") &&
    steps.stateAfterPublish.includes("a1:final-2:complete") &&
    steps.domBeforeFrame.includes("a1:draft-1:streaming") &&
    steps.domAfterPublishSync.includes("a1:final-2:complete") &&
    !steps.domAfterPublishSync.includes("draft-1") &&
    steps.domAfterPublishSync.indexOf("q1:") < steps.domAfterPublishSync.indexOf("a1:") &&
    steps.domAfterSettle.includes("a1:final-2:complete") &&
    steps.domAfterCompactionSync.includes("compaction:cmp-1") &&
    steps.domAfterCompactionSync.includes("a1:final-2:complete") &&
    switchText.includes("s2a:s2-final:complete") &&
    !switchText.includes("final-2") &&
    switchText.indexOf("s2q:") < switchText.indexOf("s2a:") &&
    steps.domAfterSwitchSettle.includes("s2a:s2-final:complete");
  return steps;
}
window.transcriptPublishProbe = async () => {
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
    console.log("TRANSCRIPT_PUBLISH_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.transcriptPublishProbe()")));
    app.exit(0);
  } catch (error) { console.error("TRANSCRIPT_PUBLISH_ERROR " + JSON.stringify({ message: String(error?.message ?? error), stack: String(error?.stack ?? "") })); app.exit(1); }
});
`;

test("a UI publish shows the new body and status in the same commit, with no deferred projection behind it", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".transcript-publish-"));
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
    const line = output.split(/\r?\n/).find((item) => item.startsWith("TRANSCRIPT_PUBLISH_PROBE "));
    assert.ok(line, output.slice(-12000));
    const result = JSON.parse(line.slice("TRANSCRIPT_PUBLISH_PROBE ".length));
    assert.equal(result.passed, true, JSON.stringify(result, null, 2));
  } finally { await rm(temp, { recursive: true, force: true }); }
});
