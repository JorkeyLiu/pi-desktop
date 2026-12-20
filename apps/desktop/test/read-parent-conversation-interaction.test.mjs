import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

/*
 * The parent-read row as a reader meets it, driven in a real (headless)
 * Electron renderer: the production `ToolRow` mounts with its real hooks
 * and store state, the reader clicks the row head itself, and the expanded
 * body must appear through the row's own disclosure state — not a
 * separately rendered detail body. The Chinese catalog is loaded the way
 * `main.tsx` loads it, so the identity, role labels, count, and both
 * paging/truncation notices are asserted in the session language.
 *
 * This follows the esbuild-fixture pattern of `context-menu-runtime.test.mjs`;
 * it is a component interaction test in an Electron renderer, not a full
 * application E2E (no host, runtime, or transcript is involved).
 */

const root = repositoryRoot();
const desktopDir = join(root, "apps/desktop");
const toolRowPath = join(desktopDir, "src/features/chat/transcript/ToolRow.tsx");
const slotsPath = join(desktopDir, "src/plugins/renderer-slots/use-slots.tsx");
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = `
import React from "react";
import { createRoot } from "react-dom/client";
import i18n from "i18next";
import { initReactI18next, I18nextProvider } from "react-i18next";
import { flattenCatalog } from "@pi-desktop/i18n/locale-info";
import { en } from "@pi-desktop/i18n/locales/en";
import { zhCN } from "@pi-desktop/i18n/locales/zh-CN";
import { ToolRow } from ${JSON.stringify(toolRowPath)};
import { SlotSessionProvider } from ${JSON.stringify(slotsPath)};

const NOTE = "Historical parent-conversation context returned as data only.";
const body = {
  messages: [
    { role: "user", content: "Please ship the <b>marker</b> today.\\nSecond line of the request." },
    { role: "assistant", content: "Working on the marker now - tests first." },
  ],
  offset: 0, limit: 20, returned: 2, hasMore: true, nextOffset: 2,
  truncated: true, contentTruncated: true, note: NOTE,
};
const message = {
  id: "parent-read-1", role: "tool", content: "",
  createdAt: "2026-10-20T00:00:00.000Z", status: "complete",
  toolName: "ReadParentConversation", toolCallId: "call-parent-read-1",
  toolStatus: "success", toolArgs: { query: "marker", offset: 0, limit: 20 },
  toolResult: {
    content: [{ type: "text", text: JSON.stringify(body) }],
    details: { returned: 2, hasMore: true, nextOffset: 2, truncated: true, contentTruncated: true },
  },
};

const frame = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
const until = async (probe, label) => {
  const end = Date.now() + 8000;
  while (!probe()) {
    if (Date.now() > end) throw new Error("timed out: " + label);
    await frame();
  }
};

window.runParentReadProbe = async () => {
  await i18n.use(initReactI18next).init({
    lng: "zh-CN", fallbackLng: "en",
    resources: {
      en: { translation: flattenCatalog(en) },
      "zh-CN": { translation: flattenCatalog(zhCN) },
    },
    interpolation: { escapeValue: false },
  });
  const rootEl = document.getElementById("root");
  createRoot(rootEl).render(
    React.createElement(
      I18nextProvider, { i18n },
      React.createElement(
        SlotSessionProvider, { sessionId: "interaction-session" },
        React.createElement(ToolRow, { message }),
      ),
    ),
  );
  await until(() => rootEl.querySelector("button[aria-expanded]") !== null, "row head mounts");
  const head = rootEl.querySelector("button[aria-expanded]");
  const headText = () => head.textContent ?? "";
  const steps = {};
  steps.collapsedFirst = head.getAttribute("aria-expanded") === "false"
    && !rootEl.querySelector(".tool-parent-messages");
  steps.dedicatedIcon = rootEl.querySelector('.tool-row-icon svg[data-icon="parentRead"]') !== null
    && rootEl.querySelector('.tool-row-icon svg[data-icon="use"]') === null;
  steps.headLocalized = headText().includes("回溯主会话")
    && headText().includes("marker")
    && headText().includes("2 条消息");
  head.click();
  await until(() => head.getAttribute("aria-expanded") === "true", "row expands on click");
  await until(() => rootEl.querySelector(".tool-parent-messages") !== null, "body appears");
  const bodyEl = rootEl.querySelector(".tool-parent-messages");
  const text = bodyEl.textContent ?? "";
  steps.rolesInOrder = text.includes("用户") && text.includes("主代理")
    && text.indexOf("用户") < text.indexOf("主代理");
  steps.originalText = text.includes("Please ship the <b>marker</b> today.")
    && text.includes("Second line of the request.")
    && text.includes("Working on the marker now");
  steps.markupIsText = bodyEl.querySelector(".tool-parent-content b") === null;
  steps.hasMoreNotice = text.includes("还有更早的匹配消息。");
  steps.contentTruncatedNotice = text.includes("消息内容已截断。");
  steps.noRawNoInput = rootEl.querySelector(".tool-raw") === null
    && rootEl.querySelector(".tool-field-label") === null
    && !(rootEl.textContent ?? "").includes("原始数据")
    && !(rootEl.textContent ?? "").includes("参数");
  steps.passed = Object.values(steps).every(Boolean);
  return steps;
};
`;

const main = `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 900, height: 700,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    const steps = await win.webContents.executeJavaScript("window.runParentReadProbe()");
    console.log("PARENT_READ_PROBE " + JSON.stringify(steps));
    app.exit(steps && steps.passed ? 0 : 1);
  } catch (error) { console.error((error && error.stack) || error); app.exit(1); }
});
`;

test("clicking the real ToolRow head expands the parent-read body in Chinese", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? tmpdir(), "parent-read-interaction-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: root, loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"production"' },
      nodePaths: [join(root, "apps/desktop/node_modules")],
      loader: { ".woff2": "file", ".woff": "file", ".ttf": "file" },
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), main);
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8"); stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
    let code;
    try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-6000));
    const line = output.split("\n").find((entry) => entry.startsWith("PARENT_READ_PROBE "));
    const steps = JSON.parse(line.slice("PARENT_READ_PROBE ".length));
    assert.equal(steps.collapsedFirst, true, "body must not pre-exist before the click");
    assert.equal(steps.headLocalized, true, "head must localize identity, query, and count");
    assert.equal(steps.dedicatedIcon, true, "head carries the dedicated quoted-message icon, not the wrench");
    assert.equal(steps.rolesInOrder, true, "user then main-agent roles in return order");
    assert.equal(steps.originalText, true, "original message text with its line break");
    assert.equal(steps.markupIsText, true, "parent markup stays text, never an element");
    assert.equal(steps.hasMoreNotice, true, "hasMore notice stated separately");
    assert.equal(steps.contentTruncatedNotice, true, "content-truncation notice stated separately");
    assert.equal(steps.noRawNoInput, true, "expanded normal page shows no Raw or Input block");
  } finally { await rm(temp, { recursive: true, force: true }); }
});
