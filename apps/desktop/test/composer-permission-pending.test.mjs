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
 * Mid-run permission picks are staged, not live: while a turn runs, choosing
 * a permission mode must not make the chip claim the new level is executing.
 * The picker shows a visible "next turn" marker plus an accessible hint
 * ("applies next turn; the current run keeps its current permission level")
 * for exactly as long as the store holds the staged permission mode. The
 * idle flush on turn end clears it; a failed flush keeps it. A staged model
 * pick alone never shows the permission marker. Driven through the real
 * store (`configureActiveSession` staging + `handleAgentEvent` idle flush)
 * and the real picker in an isolated Electron renderer; the only fake is
 * the preload IPC boundary, which records configure calls and can be armed
 * to fail them. No real desktop, settings, or provider is touched.
 */
const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import i18n from "i18next";
import { initReactI18next } from "react-i18next";
import { I18nextProvider, useTranslation } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { resolveEffectivePermissionMode } from "@pi-desktop/shared";
import { ComposerPermissionPicker } from "../../apps/desktop/src/features/chat/composer/ComposerPermissionPicker";
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import * as storeModule from "../../apps/desktop/src/stores/app-store";

await i18n.use(initReactI18next).init({ lng: "en", keySeparator: false,
  resources: { en: { translation: flattenCatalog(catalogs.en) } },
  interpolation: { escapeValue: false } });

const AT = "2026-10-13T00:00:00.000Z";
let persisted = null;
let failConfigure = false;
const configureCalls = [];

function seed({ running = true, permissionMode = "inherit" } = {}) {
  persisted = {
    id: "s1", source: "local", title: "fixture", createdAt: AT, updatedAt: AT,
    mode: "agent", thinkingLevel: "off", messageCount: 0, messages: [],
    permissionMode, providerId: "provider-1", modelId: "model-1",
  };
  useAppStore.setState({
    activeSessionId: "s1",
    sessions: [persisted],
    messages: [],
    runningSessions: { s1: running },
    isRunning: running,
    agentStatuses: {},
    settings: { enterToSend: true, defaultPermissionMode: "auto" },
  });
}

window.piDesktop = {
  platform: "linux",
  on() { return () => {}; },
  async invoke(channel, first, second) {
    if (channel === "pi-desktop/session/configure") {
      configureCalls.push({ id: first, config: second });
      if (failConfigure) throw new Error("simulated configure failure");
      persisted = {
        ...persisted,
        ...(second?.permissionMode ? { permissionMode: second.permissionMode } : {}),
        ...(second?.modelId ? { modelId: second.modelId } : {}),
      };
      return { ok: true, data: { session: persisted } };
    }
    if (channel === "pi-desktop/session/list") {
      return { ok: true, data: { sessions: [persisted] } };
    }
    if (channel.includes("queue")) return { ok: true, data: { entries: [] } };
    return { ok: true, data: {} };
  },
};

const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
async function settle() { await frame(); await frame(); await new Promise((r) => setTimeout(r, 30)); await frame(); }
function check(condition, message) { if (!condition) throw new Error(message); }

function PickerProbe() {
  const { t } = useTranslation();
  const sessions = useAppStore((state) => state.sessions);
  const activeSessionId = useAppStore((state) => state.activeSessionId);
  const settings = useAppStore((state) => state.settings);
  const [open, setOpen] = React.useState(false);
  const session = sessions.find((candidate) => candidate.id === activeSessionId);
  const pendingMode = storeModule.pendingPermissionModeFor?.(activeSessionId);
  return React.createElement(ComposerPermissionPicker, {
    t,
    composerPermissionMode: resolveEffectivePermissionMode(
      session?.permissionMode, settings?.defaultPermissionMode),
    permissionOpen: open,
    setPermissionOpen: setOpen,
    controlsBlocked: false,
    onCloseOtherMenus: () => {},
    onSelect: async (mode) => {
      await useAppStore.getState().configureActiveSession({ permissionMode: mode });
    },
    permissionModePending: pendingMode !== undefined,
  });
}

let host = null; let rootNode = null;
function mount() {
  if (rootNode) { flushSync(() => rootNode.unmount()); rootNode = null; }
  if (host) host.remove();
  host = document.createElement("div");
  document.body.append(host);
  rootNode = createRoot(host);
  flushSync(() => rootNode.render(
    React.createElement(I18nextProvider, { i18n }, React.createElement(PickerProbe))));
}
const chip = () => document.querySelector(".composer-permission .mode-chip");
const chipText = () => chip()?.textContent ?? "";
const chipLabel = () => chip()?.getAttribute("aria-label") ?? "";
const staged = () => storeModule.pendingPermissionModeFor?.("s1") ?? null;

window.permissionPendingProbe = async () => {
  const steps = {};
  const store = () => useAppStore.getState();

  // 1) inherit + global auto (settings.defaultPermissionMode): the chip
  //    presents the effective mode and no pending marker exists yet.
  seed({ running: true, permissionMode: "inherit" });
  mount();
  await settle();
  steps.initialChip = chipText();
  steps.initialPending = staged();
  steps.initialBadge = chipText().includes("Next turn");

  // 2) A staged MODEL pick while running must not be mislabeled as a
  //    pending permission change.
  await store().configureActiveSession({ modelId: "model-2" });
  await settle();
  steps.afterModelStageConfigureCalls = configureCalls.length;
  steps.afterModelStageBadge = chipText().includes("Next turn");
  steps.afterModelStagePending = staged();

  // 3) A permission pick while running is staged (no host configure call),
  //    optimistically shown, and marked "next turn" with an accessible hint
  //    that the current run's permission level is unchanged.
  await store().configureActiveSession({ permissionMode: "ask" });
  await settle();
  steps.afterPermissionStageConfigureCalls = configureCalls.length;
  steps.afterPermissionStagePending = staged();
  steps.afterPermissionStageBadge = chipText().includes("Next turn");
  steps.afterPermissionStageChip = chipText();
  steps.afterPermissionStageLabel = chipLabel();

  // 4) Turn end idles the session: the staged configuration flushes to the
  //    host and the marker disappears.
  store().handleAgentEvent({ sessionId: "s1", turnId: "t1", ts: Date.now(), event: { type: "agent_end" } });
  await settle();
  steps.afterFlushConfigureCalls = configureCalls.length;
  steps.afterFlushFlushedMode = configureCalls.at(-1)?.config?.permissionMode ?? null;
  steps.afterFlushBadge = chipText().includes("Next turn");
  steps.afterFlushPending = staged();

  // 5) A failed idle flush keeps the staged mode (and its marker) instead
  //    of pretending the run now uses it.
  seed({ running: true, permissionMode: "ask" });
  mount();
  await settle();
  await store().configureActiveSession({ permissionMode: "auto" });
  await settle();
  steps.restagedBadge = chipText().includes("Next turn");
  failConfigure = true;
  store().handleAgentEvent({ sessionId: "s1", turnId: "t2", ts: Date.now(), event: { type: "agent_end" } });
  await settle();
  steps.afterFailedFlushBadge = chipText().includes("Next turn");
  steps.afterFailedFlushPending = staged();
  failConfigure = false;

  // 6) An idle permission pick applies immediately: no staged marker.
  seed({ running: false, permissionMode: "ask" });
  mount();
  await settle();
  await store().configureActiveSession({ permissionMode: "accept-edits" });
  await settle();
  steps.idleBadge = chipText().includes("Next turn");
  steps.idlePending = staged();

  steps.passed =
    steps.initialPending === null &&
    steps.initialBadge === false &&
    steps.afterModelStageConfigureCalls === 0 &&
    steps.afterModelStageBadge === false &&
    steps.afterModelStagePending === null &&
    steps.afterPermissionStageConfigureCalls === 0 &&
    steps.afterPermissionStagePending === "ask" &&
    steps.afterPermissionStageBadge === true &&
    steps.afterPermissionStageLabel.includes("current run") &&
    steps.afterFlushConfigureCalls === 1 &&
    steps.afterFlushFlushedMode === "ask" &&
    steps.afterFlushBadge === false &&
    steps.afterFlushPending === null &&
    steps.restagedBadge === true &&
    steps.afterFailedFlushBadge === true &&
    steps.afterFailedFlushPending === "auto" &&
    steps.idleBadge === false &&
    steps.idlePending === null;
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
    console.log("PERMISSION_PENDING_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.permissionPendingProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`;

test("a mid-run permission pick is visibly staged until the idle flush", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".permission-pending-"));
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
    const line = output.split(/\r?\n/).find((item) => item.startsWith("PERMISSION_PENDING_PROBE "));
    assert.ok(line, output.slice(-9000));
    const result = JSON.parse(line.slice("PERMISSION_PENDING_PROBE ".length));
    assert.equal(result.passed, true, JSON.stringify(result, null, 2));
    assert.equal(result.afterPermissionStagePending, "ask");
    assert.equal(result.afterFlushFlushedMode, "ask");
    assert.equal(result.afterFailedFlushPending, "auto");
  } finally { await rm(temp, { recursive: true, force: true }); }
});
