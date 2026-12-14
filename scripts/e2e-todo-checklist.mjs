#!/usr/bin/env node
/**
 * Real SQLite/stdiorpc host, the production agent runtime, and the production
 * `TodoWrite` card in an isolated Electron renderer.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { IPC } from "../packages/shared/dist/index.js";
import { repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { resolveHostBinary } from "./e2e/host.mjs";

const root = repositoryRoot();
const hostBinary = resolveHostBinary();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");
const temp = await mkdtemp(join(tmpdir(), "pi-todo-checklist-"));
try {
  await build({ entryPoints: [join(root, "scripts/e2e/todo-checklist.tsx")],
    outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env.DEV": "false" },
    // The card's stylesheet is the app's built one, linked below; the imported
    // CSS entry points would otherwise pull their font assets into the bundle.
    loader: { ".css": "empty" },
    alias: { "@pi-desktop/i18n": join(root, "packages/i18n/src/index.ts"),
      "@pi-desktop/shared": join(root, "packages/shared/src/index.ts"),
      react: join(root, "apps/desktop/node_modules/react"),
      "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
      i18next: join(root, "apps/desktop/node_modules/i18next"),
      "react-i18next": join(root, "apps/desktop/node_modules/react-i18next") },
    nodePaths: [join(root, "apps/desktop/node_modules")],
  });
  const renderer = join(root, "apps/desktop/out/renderer");
  const html = await readFile(join(renderer, "index.html"), "utf8");
  const css = [...html.matchAll(/href="([^" ]+\.css)"/g)].map((match) => match[1]);
  assert(css.length, "Run pnpm build:js before this test");
  await cp(join(renderer, "assets"), join(temp, "assets"), { recursive: true });
  await writeFile(join(temp, "index.html"), `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:">${css.map((path) => `<link rel="stylesheet" href="${path}">`).join("")}</head><body><div id="root"></div><script type="module" src="renderer.js"></script></body></html>`);
  await writeFile(join(temp, "preload.cjs"), `
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("piDesktop", {
  platform: process.platform,
  invoke: (channel, input) => ipcRenderer.invoke("fixture:invoke", channel, input),
  on: (channel, listener) => {
    const handler = (_event, payload) => listener(payload);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});
contextBridge.exposeInMainWorld("todoFixture", { action: (name, input) => ipcRenderer.invoke("fixture:action", name, input) });
`);
  await writeFile(join(temp, "main.cjs"), `
const { app, BrowserWindow, ipcMain } = require("electron");
const path = require("node:path");
const channels = ${JSON.stringify({ get: IPC.invoke.todosGet, changed: IPC.event.todosChanged, host: IPC.event.hostStatus })};
app.setPath("userData", path.join(__dirname, "profile"));
let DesktopAgentRuntime, createAssistantMessageEventStream, host, win, suppressEvents = false;
function forwardNotifications() {
  host.notifications.push = function (...notes) {
    for (const note of notes) if (!suppressEvents && note.method === "todos.changed") win.webContents.send(channels.changed, note.params);
    return Array.prototype.push.apply(this, notes);
  };
}
app.whenReady().then(async () => {
  try {
    const { Host } = await import(${JSON.stringify(pathToFileURL(join(root, "scripts/e2e/host.mjs")).href)});
    ({ DesktopAgentRuntime } = await import(${JSON.stringify(pathToFileURL(join(root, "packages/agent-runtime/dist/index.js")).href)}));
    ({ createAssistantMessageEventStream } = await import(${JSON.stringify(pathToFileURL(join(root, "packages/agent-runtime/node_modules/@earendil-works/pi-ai/dist/index.js")).href)}));
    host = new Host(${JSON.stringify(hostBinary)}, path.join(__dirname, "host-data"));
    await host.start();
    win = new BrowserWindow({ show: false, width: 1000, height: 720,
      webPreferences: { preload: path.join(__dirname, "preload.cjs"), sandbox: true,
        contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    win.webContents.on("console-message", (event) => console.error(event.message));
    forwardNotifications();
    // The renderer keeps only the snapshot contract (todos.changed); nothing in
    // the card reads a checklist back from the database.
    ipcMain.handle("fixture:invoke", async () => { throw new Error("The checklist card reads no snapshot"); });
    const todoArgs = (todos) => ({ todos });
    ipcMain.handle("fixture:action", async (_event, name, input) => {
      switch (name) {
        case "create": return (await host.call("session.create", { title: input, mode: "agent" }, 10000)).session.id;
        case "snapshot": return await host.call("todos.get", { sessionId: input }, 10000);
        case "write": {
          // One real Agent turn: the model calls TodoWrite directly on the
          // first round — it ships with the first request as a core tool.
          // Only the external model stream is replaced; argument validation,
          // host RPC, SQLite, notifications and result replay all run in
          // production code.
          const { turnId } = await host.call("session.beginTurn", { sessionId: input.sessionId }, 10000);
          const requests = [];
          let round = 0, started = null, ended = null, firstCall = null;
          const runtime = new DesktopAgentRuntime({ host, sessionId: input.sessionId, turnId, mode: "agent",
            provider: { id: "todo-fixture", name: "Deterministic Todo fixture", baseUrl: "http://127.0.0.1:1/v1",
              modelId: "local-model", apiKey: "", authKind: "none", supportsReasoning: false, supportedThinkingLevels: ["off"] },
            commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
            thinkingLevel: "off",
            onEvent: ({ event }) => {
              if (event.type === "tool_start" && event.toolName === "TodoWrite") started = event;
              if (event.type === "tool_end" && event.toolCallId === "write-todos") ended = event;
            },
          });
          runtime.models = { streamSimple: (_model, context) => {
            requests.push({ ...context, messages: [...context.messages] });
            round++;
            const toolCall = round === 1
              ? { type: "toolCall", id: "write-todos", name: "TodoWrite", arguments: todoArgs(input.todos) }
              : undefined;
            if (round === 1) firstCall = toolCall.name;
            const message = { role: "assistant", api: "openai-completions", provider: "todo-fixture", model: "local-model",
              content: toolCall ? [toolCall] : [{ type: "text", text: "Checklist updated." }],
              usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
              stopReason: toolCall ? "toolUse" : "stop", timestamp: round };
            const stream = createAssistantMessageEventStream();
            queueMicrotask(() => { stream.push({ type: "start", partial: message });
              stream.push({ type: "done", reason: toolCall ? "toolUse" : "stop", message }); stream.end(message); });
            return stream;
          } };
          try {
            await runtime.prompt("Track the requested implementation checklist.", "fixture-user-" + Date.now(), turnId);
            if (!started || !ended) throw new Error("The agent turn produced no TodoWrite call");
            if (firstCall !== "TodoWrite") throw new Error("The first model round did not call TodoWrite directly");
            const declared = runtime.agent.state.tools.map((tool) => tool.name);
            if (!declared.includes("TodoWrite")) throw new Error("The first model request did not declare TodoWrite");
            if (ended.isError) throw new Error("Agent TodoWrite did not replay a successful tool result: " + JSON.stringify(ended.result));
            const stored = await host.call("todos.get", { sessionId: input.sessionId }, 10000);
            return { snapshot: stored, toolArgs: started.args, toolResult: ended.result, isError: false };
          } finally {
            await runtime.dispose();
            await host.call("session.endTurn", { turnId, status: "completed", createNotification: false }, 10000);
          }
        }
        case "refuse": {
          // A write against a turn that belongs to another session: the host
          // refuses it because the call cannot be attributed to this session,
          // and nothing is committed or announced. A turn of this session that
          // already ended is deliberately not used here — that write commits.
          const other = (await host.call("session.create", { title: "todo-refusal", mode: "agent" }, 10000)).session.id;
          const { turnId } = await host.call("session.beginTurn", { sessionId: other }, 10000);
          const result = await host.call("tools.execute", {
            sessionId: input.sessionId, turnId, toolCallId: "refused-todos", toolName: "TodoWrite",
            args: todoArgs(input.todos), mode: "agent" }, 10000);
          // The throwaway turn and session are cleaned up so the scenario leaves
          // no extra session behind.
          await host.call("session.endTurn", { turnId, status: "completed", createNotification: false }, 10000);
          await host.call("session.delete", { id: other }, 10000);
          return { toolArgs: todoArgs(input.todos), isError: true,
            toolResult: { content: [{ type: "text", text: String(result.content?.error ?? result.errorCode) }],
              details: result.content, isError: true } };
        }
        case "write-settled": {
          // The same host write, issued from a turn that has already ended: the
          // round is over but the call is still this session's own, so it
          // commits. Nothing is reopened and no turn is left running.
          const { turnId } = await host.call("session.beginTurn", { sessionId: input.sessionId }, 10000);
          await host.call("session.endTurn", { turnId, status: "completed", createNotification: false }, 10000);
          const result = await host.call("tools.execute", {
            sessionId: input.sessionId, turnId, toolCallId: "settled-todos", toolName: "TodoWrite",
            args: todoArgs(input.todos), mode: "agent" }, 10000);
          const isError = result.ok === false;
          return { toolArgs: todoArgs(input.todos), isError,
            toolResult: { content: [{ type: "text", text: String(result.content?.text ?? result.content?.error ?? result.errorCode) }],
              details: result.content, isError } };
        }
        case "restart": await host.restart(); forwardNotifications(); return;
        case "event": win.webContents.send(channels.changed, input); return;
        case "suppressEvents": suppressEvents = input; return;
        default: throw new Error("Unknown action: " + name);
      }
    });
    const watchdog = setTimeout(async () => { console.error("Todo checklist scenario timed out"); await host.stop(); app.exit(1); }, 60000);
    await win.loadFile(path.join(__dirname, "index.html"));
    const result = await win.webContents.executeJavaScript("window.todoChecklistProbe()");
    console.log("TODO_CHECKLIST " + JSON.stringify(result));
    clearTimeout(watchdog);
    await host.stop(); app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); await host?.stop(); app.exit(1); }
});
`);
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { output += chunk; });
  const timer = setTimeout(() => child.kill("SIGKILL"), 90_000);
  let code;
  try { code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
  finally { clearTimeout(timer); }
  assert.equal(code, 0, output);
  const result = output.split(/\r?\n/).find((line) => line.startsWith("TODO_CHECKLIST "));
  assert(result, output);
  console.log(result);
} finally { await rm(temp, { recursive: true, force: true }); }
