#!/usr/bin/env node
// E2E-REBUILD-task-flow-user-path: the real Desktop build, preload IPC, Host
// SQLite and agent sidecar, with one loopback OpenAI-compatible SSE fixture as
// the only model boundary. Nothing here talks to a real provider, a paid
// account, the user's running desktop, or the network.
//
// What this proves:
//   1. `pi-desktop/agent/rebuildContext` is a real channel on the built app and
//      answers admission (`{ accepted: true }`) — never installation.
//   2. The applied evidence is the compaction event: `compaction_start` with
//      `reason: "manual"` and `strategy: "task_flow"`, then `compaction_end`
//      whose `mark.id` is the durable checkpoint the session now carries.
//   3. `/rebuild` typed by the user reaches the same runtime path, and a second
//      rebuild installs a *new* checkpoint id instead of replaying the first.
//   4. A rebuild requested while an answer streams is queued: the transport
//      answers immediately, no `compaction_start` arrives before the turn
//      settles, and the checkpoint installs at the safe boundary.
//   5. The rebuild issues no model request, and the next turn's provider
//      request carries the deterministic projection: user turns verbatim, the
//      ordinary tool pair folded into a historical record, the latest committed
//      checklist, delegation and Skill/asktool pairs preserved as the contract
//      states.
//   6. After a full quit and relaunch on the same data and profile, the newest
//      checkpoint is still the installed one and the continuation replays it.
//
// Environment requirements (the runner refuses to run against an unbuilt tree
// instead of reporting a fake pass):
//   - a JS build of the Desktop at `apps/desktop/out/{main,renderer}`;
//   - the Electron binary resolved by `scripts/e2e/boot.mjs` (`PI_ELECTRON_BINARY`
//     overrides it for a worktree that only borrows another checkout's binary);
//   - the Rust host binary (`target/debug/pi-desktop-host-core`, or
//     `PI_DESKTOP_HOST_BIN`);
//   - a temporary data dir, `--user-data-dir` profile, HOME, and project, all
//     created under a fresh temp root. No user profile, socket, or running
//     desktop instance is touched.
// Launch: `node scripts/e2e-taskflow-rebuild.mjs` from the repository root.
// `PI_TASKFLOW_KEEP=1` keeps the temp root for inspection; `PI_TASKFLOW_BASE_REF`
// pins the reported base. The run prints one `RESULT {...}` JSON line with the
// tested source, base, build hashes, host identity, and phase evidence.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { assertDesktopBuild, repositoryRoot, resolveElectronBinary } from "./e2e/boot.mjs";
import { Host, resolveHostBinary } from "./e2e/host.mjs";
import { waitFor } from "./e2e/wait.mjs";

const SCENARIO = "E2E-REBUILD-task-flow-user-path";
/** Phase evidence, printed with the final RESULT line. */
const runResult = { scenario: SCENARIO, phases: {} };
const root = repositoryRoot();
const keep = process.env.PI_TASKFLOW_KEEP === "1";
const tempRoot = mkdtempSync(join(tmpdir(), "pi-taskflow-rebuild-e2e-"));
const dataDir = join(tempRoot, "data");
const projectDir = join(tempRoot, "project");
const profileDir = join(tempRoot, "profile");
const homeDir = join(tempRoot, "home");
for (const dir of [dataDir, projectDir, profileDir, homeDir]) mkdirSync(dir, { recursive: true });

/** Fixture markers the projection must either carry or fold. */
const EARLY_USER = "EARLY-USER: start the rebuild fixture and read notes.txt.";
const SECOND_USER = "SECOND-USER: continue the fixture task.";
const ASSISTANT_TEXT = "The first task segment is done.";
const ORDINARY_RESULT = "ORDINARY-RESULT-BODY";
const STALE_TODO = "STALE-TODO must not survive the rebuild";
const COMMITTED_TODO = "Wire the rebuild channel";
const TODO_PENDING = "Verify repeated markers";
const SKILL_BODY = "SKILL-BODY-MARKER: deterministic rebuild instructions.";
const ASKTOOL_ANSWER = "ASKTOOL-ANSWER-MARKER: main";
const DELEGATION_ID = "tf-delegation-1";
const calls = {
  ordinary: "tf-call-read",
  staleTodo: "tf-call-todo-stale",
  todo: "tf-call-todo-committed",
  skill: "tf-call-skill",
  ask: "tf-call-ask",
  task: "tf-call-task",
};

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

/** The exact source, build, and host identity this run executes against. */
function captureProvenance(electronBinary, hostBinary) {
  const head = git(["rev-parse", "HEAD"]);
  const candidates = [process.env.PI_TASKFLOW_BASE_REF, "origin/main", "origin/jorkey/integration", "jorkey/integration"].filter(Boolean);
  let base = head;
  let baseRef = "HEAD (no comparison ref resolved)";
  for (const ref of candidates) {
    try {
      execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: root, stdio: "ignore" });
      const merged = git(["merge-base", "HEAD", ref]);
      if (merged) {
        base = merged;
        baseRef = ref;
        break;
      }
    } catch {
      // A missing local comparison ref is not fatal; try the next one.
    }
  }
  const status = git(["status", "--short"]).split("\n").filter(Boolean).length;
  const diff = execFileSync("git", ["diff", "--binary"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const appDir = join(root, "apps", "desktop");
  return {
    scenario: SCENARIO,
    head,
    base,
    baseRef,
    worktreeStatusEntries: status,
    worktreeDiffSha256: sha256(diff),
    mainSha256: sha256(readFileSync(join(appDir, "out/main/index.js"))),
    rendererIndexSha256: sha256(readFileSync(join(appDir, "out/renderer/index.html"))),
    hostBinary,
    hostSha256: sha256(readFileSync(hostBinary)),
    electronBinary,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    dataDir,
    profileDir,
    projectDir,
  };
}

/**
 * Boot prerequisites. A tree without the Desktop build, the Electron binary, or
 * the Rust host cannot run this scenario; saying so is the honest result.
 */
function requireRunnableTree() {
  const built = assertDesktopBuild(root);
  const { appDir, electronBinary } = resolveElectronBinary(root);
  const hostBinary = resolveHostBinary();
  return { appDir, electronBinary, hostBinary, mainPath: built.mainPath };
}

// --------------------------------------------------------------- model fixture
const requests = [];
let holdNext = false;
let releaseHeldStream = null;
const fixtureFailures = [];

const modelServer = createServer(async (req, res) => {
  try {
    if (req.method === "GET" && req.url.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "taskflow-fixture", object: "model" }] }));
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(payload);
    const hold = holdNext;
    holdNext = false;
    res.writeHead(200, { "content-type": "text/event-stream" });
    const base = { id: `taskflow-${requests.length}`, object: "chat.completion.chunk", created: 1, model: payload.model };
    const emit = (delta, finish = null) =>
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    emit({ role: "assistant", content: "Fixture answer for the rebuild session." });
    if (hold) {
      // A held stream is how the runner keeps a turn active long enough to
      // request a rebuild from the middle of it.
      await new Promise((release) => {
        releaseHeldStream = release;
      });
    }
    emit({}, "stop");
    res.end("data: [DONE]\n\n");
  } catch (error) {
    fixtureFailures.push(String(error));
    if (!res.headersSent) res.writeHead(500);
    res.end();
  }
});
await new Promise((done) => modelServer.listen(0, "127.0.0.1", done));
const modelBaseUrl = `http://127.0.0.1:${modelServer.address().port}/v1`;

// ------------------------------------------------------------------- seed data
function isoNow(offsetMs = 0) {
  return new Date(1_760_000_000_000 + offsetMs).toISOString();
}

/** One transcript row, in the shape the Host persists and the runtime reloads. */
function row(id, role, content, extra = {}) {
  return { id, role, content, createdAt: isoNow(0), status: "complete", ...extra };
}

function toolRow(id, toolName, toolCallId, toolArgs, toolResult) {
  return row(id, "tool", "", {
    toolName,
    toolCallId,
    toolStatus: "success",
    toolArgs,
    toolResult,
  });
}

/**
 * The fixture transcript the ADR scenarios describe: two user turns, an answer,
 * an ordinary tool pair, two checklist writes whose last one committed, a
 * successful Skill load, a successful asktool answer, and one completed
 * delegation. Everything is a real persisted row, so the rebuild reads the same
 * transcript a user session would.
 */
const fixtureRows = [
  row("tf-user-1", "user", EARLY_USER, { createdAt: isoNow(1_000) }),
  toolRow("tf-row-read", "Read", calls.ordinary, { path: "notes.txt" }, { content: [{ type: "text", text: ORDINARY_RESULT }] }),
  toolRow(
    "tf-row-todo-stale",
    "TodoWrite",
    calls.staleTodo,
    { todos: [{ content: STALE_TODO, status: "pending", priority: "low" }] },
    { details: { todos: [{ content: STALE_TODO, status: "pending", priority: "low" }] } },
  ),
  toolRow(
    "tf-row-todo-committed",
    "TodoWrite",
    calls.todo,
    {
      todos: [
        { content: COMMITTED_TODO, status: "completed", priority: "high" },
        { content: TODO_PENDING, status: "pending", priority: "medium" },
      ],
    },
    {
      details: {
        todos: [
          { content: COMMITTED_TODO, status: "completed", priority: "high" },
          { content: TODO_PENDING, status: "pending", priority: "medium" },
        ],
      },
    },
  ),
  row("tf-assistant-1", "assistant", ASSISTANT_TEXT, { createdAt: isoNow(2_000) }),
  toolRow("tf-row-skill", "Skill", calls.skill, { name: "taskflow-demo" }, { content: [{ type: "text", text: SKILL_BODY }] }),
  toolRow(
    "tf-row-ask",
    "asktool",
    calls.ask,
    { question: "Which branch should the fixture use?" },
    { content: [{ type: "text", text: ASKTOOL_ANSWER }], details: { answers: [["main"]] } },
  ),
  toolRow(
    "tf-row-task",
    "Task",
    calls.task,
    { agent: "explorer", description: "Trace the rebuild path", task: "Trace how the rebuild reads the transcript." },
    { details: { delegationId: DELEGATION_ID, agent: "explorer", status: "completed", startedAt: 1_000, completedAt: 42_000 } },
  ),
  row("tf-user-2", "user", SECOND_USER, { createdAt: isoNow(3_000) }),
];

async function seedData(hostBinary) {
  const host = new Host(hostBinary, dataDir, { quiet: true });
  await host.start();
  try {
    const { provider } = await host.call("providers.create", {
      name: "Task-flow rebuild fixture",
      vendorKey: "custom",
      type: "openai_compatible",
      protocol: "openai_compatible",
      baseUrl: modelBaseUrl,
      authKind: "none",
      defaultModelId: "taskflow-fixture",
      apiStyle: "chat_completions",
    });
    await host.call("settings.set", {
      language: "en",
      theme: "dark",
      defaultProviderId: provider.id,
      defaultModelId: "taskflow-fixture",
      defaultMode: "agent",
      defaultPermissionMode: "auto",
      autoGenerateTitle: false,
    });
    await host.call("workspace.set", { path: projectDir });
    // `session.import` creates the row itself; a prior `session.create` would
    // make the import a no-op and the fixture transcript would never land.
    const sessionId = randomUUID();
    const imported = await host.call("session.import", {
      session: {
        id: sessionId,
        title: "Task-flow rebuild fixture",
        messageCount: 0,
        projectPath: projectDir,
        modelId: "taskflow-fixture",
        providerId: provider.id,
        agentId: "agent",
        mode: "agent",
        thinkingLevel: "off",
        permissionMode: "auto",
        updatedAt: isoNow(4_000),
        createdAt: isoNow(0),
        scheduledRun: false,
      },
      messages: fixtureRows,
    });
    assert.equal(imported.imported, true, "fixture transcript imported");
    const detail = await host.call("session.get", { id: sessionId });
    assert.equal(detail.session.messageCount, fixtureRows.length, "fixture rows persisted");
    return { sessionId, providerId: provider.id };
  } finally {
    await host.stop();
  }
}

// ------------------------------------------------------------------ desktop run
let child = null;
let childOutput = "";
let cdp = null;
let cdpPort = 0;

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  server.close();
  return port;
}

async function launchDesktop(tree) {
  cdpPort = await freePort();
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PI_DESKTOP_DATA_DIR: dataDir,
    PI_DESKTOP_HOST_BIN: tree.hostBinary,
    PI_DESKTOP_MCP_CONTROL: "0",
    PI_DESKTOP_START_MAXIMIZED: "0",
    ELECTRON_RENDERER_URL: "",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    ALL_PROXY: "",
    NO_PROXY: "127.0.0.1,localhost",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  childOutput = "";
  child = spawn(
    tree.electronBinary,
    [
      `--remote-debugging-port=${cdpPort}`,
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      `--user-data-dir=${profileDir}`,
      ".",
    ],
    { cwd: tree.appDir, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" },
  );
  for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (childOutput += chunk));
  cdp = await connect(cdpPort);
  await waitFor(
    () => cdp.evaluate('Boolean(window.__PI_DESKTOP__ && window.piDesktop && !document.querySelector(".app-shell.is-booting"))'),
    120_000,
    `desktop shell ready (output: ${childOutput.slice(-600)})`,
  );
}

async function stopDesktop() {
  try {
    cdp?.ws.close();
  } catch {
    // The process teardown below is the authoritative cleanup.
  }
  cdp = null;
  if (!child) return;
  const dying = child;
  child = null;
  const exited = new Promise((done) => dying.once("exit", done));
  dying.kill("SIGTERM");
  await Promise.race([exited, delay(8_000)]);
  if (dying.exitCode === null) {
    dying.kill("SIGKILL");
    await Promise.race([exited, delay(3_000)]);
  }
}

/** Minimal CDP client: evaluate + input events over the renderer page. */
async function connect(port) {
  const listTargets = async () =>
    (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json());
  const findPage = (list) =>
    list.find(
      (entry) => entry.type === "page" && entry.url.includes("index.html") && !entry.url.includes("plugin"),
    );
  await waitFor(
    async () => {
      try {
        return Boolean(findPage(await listTargets()));
      } catch {
        return false;
      }
    },
    120_000,
    `desktop CDP target on port ${port}`,
  );
  const target = findPage(await listTargets());
  if (!target?.webSocketDebuggerUrl) {
    throw new Error(`desktop CDP target on port ${port} has no debugger url`);
  }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await once(ws, "open");
  let sequence = 0;
  const pending = new Map();
  const exceptions = [];
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") {
      exceptions.push(message.params.exceptionDetails.exception?.description ?? message.params.exceptionDetails.text);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolveCall, rejectCall) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectCall(new Error(`CDP timeout ${method}`));
      }, 90_000);
      pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Runtime.enable");
  await send("Page.enable");
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description ?? result.exceptionDetails.text ?? "renderer evaluation failed");
    }
    return result.result.value;
  };
  return { ws, send, evaluate, exceptions };
}

/** Invoke one renderer-facing IPC channel through the real preload envelope. */
async function invoke(channelExpression, payload) {
  const expression = payload === undefined ? `${channelExpression}` : `${channelExpression}, ${JSON.stringify(payload)}`;
  return cdp.evaluate(`(async () => {
    const bridge = window.piDesktop;
    const result = await bridge.invoke(${expression});
    if (!result.ok) {
      const error = new Error(result.error.message);
      error.code = result.error.code;
      throw error;
    }
    return result.data;
  })()`);
}

async function sessionDetail(sessionId) {
  const detail = await invoke("window.piDesktop.channels.invoke.sessionGet", { id: sessionId });
  assert.ok(detail?.session, "session/get returned a session");
  return detail.session;
}

/**
 * Record compaction lifecycle events on the real renderer event channel. This
 * is the "applied" evidence: the IPC acknowledgement is only admission.
 */
async function installCompactionRecorder(sessionId) {
  await cdp.evaluate(`(() => {
    window.__TASKFLOW_EVENTS__ = [];
    try { window.__TASKFLOW_UNSUB__?.(); } catch {}
    window.__TASKFLOW_UNSUB__ = window.piDesktop.on(
      window.piDesktop.channels.event.agentMessage,
      (envelope) => {
        if (!envelope || envelope.sessionId !== ${JSON.stringify(sessionId)}) return;
        const event = envelope.event || {};
        if (event.type !== "compaction_start" && event.type !== "compaction_end") return;
        window.__TASKFLOW_EVENTS__.push({
          at: Date.now(),
          type: event.type,
          reason: event.reason || null,
          strategy: event.strategy || null,
          ok: event.type === "compaction_end" ? event.ok === true : null,
          mark: event.mark
            ? {
                id: event.mark.id,
                strategy: event.mark.strategy || null,
                throughMessageId: event.mark.throughMessageId || null,
                taskFlow: event.mark.taskFlow || null,
              }
            : null,
          error: event.error || null,
        });
      },
    );
    return true;
  })()`);
}

async function compactionEvents() {
  return cdp.evaluate("window.__TASKFLOW_EVENTS__ || []");
}

async function selectSession(sessionId) {
  await cdp.evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(sessionId)})`);
}

const composerReady = '.composer-input[contenteditable="true"]';

async function focusComposer() {
  await waitFor(() => cdp.evaluate(`Boolean(document.querySelector(${JSON.stringify(composerReady)}))`), 30_000, "composer ready");
  await cdp.evaluate(`document.querySelector(${JSON.stringify(composerReady)}).focus()`);
}

async function pressEnter() {
  await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
  await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
}

async function typeInComposer(text) {
  await focusComposer();
  await cdp.send("Input.insertText", { text });
}

/**
 * The documented user path: type `/rebuild` in the composer. The first Enter
 * belongs to the slash menu (it accepts the palette entry), so the submit is
 * the second one — a composer that already submitted ignores an empty Enter.
 */
async function runRebuildCommand() {
  await typeInComposer("/rebuild");
  await pressEnter();
  await delay(250);
  await pressEnter();
}

async function sendPrompt(text) {
  await typeInComposer(text);
  await pressEnter();
}

/** Wait for a task-flow compaction end that records a checkpoint. */
async function awaitTaskFlowCheckpoint(sinceIndex, label, timeoutMs = 60_000) {
  let seen;
  await waitFor(
    async () => {
      const events = await compactionEvents();
      seen = events.slice(sinceIndex);
      return seen.some((event) => event.type === "compaction_end" && event.strategy === "task_flow" && event.ok && event.mark?.id);
    },
    timeoutMs,
    label,
  );
  const events = await compactionEvents();
  const slice = events.slice(sinceIndex);
  const start = slice.find((event) => event.type === "compaction_start" && event.strategy === "task_flow");
  const end = slice.find((event) => event.type === "compaction_end" && event.strategy === "task_flow" && event.ok && event.mark?.id);
  assert.ok(start, `${label}: compaction_start reported the task-flow strategy`);
  assert.equal(start.reason, "manual", `${label}: the rebuild is a manual compaction`);
  assert.equal(end.reason, "manual", `${label}: the rebuild end is a manual compaction`);
  assert.ok(end.mark, `${label}: the applied event carries the installed mark`);
  return { start, end, mark: end.mark };
}

/** Wire-level text of one provider request, flattened for marker assertions. */
function requestText(payload) {
  return JSON.stringify(payload.messages ?? []);
}

function toolCalls(payload) {
  return (payload.messages ?? [])
    .filter((message) => message.role === "assistant" && Array.isArray(message.tool_calls))
    .flatMap((message) => message.tool_calls);
}

function toolCallIds(payload) {
  return toolCalls(payload).map((call) => call.id);
}

/**
 * The projection contract on the wire: every user turn and every parent answer
 * keeps its order and role, tool-only activity is folded into labelled records,
 * one committed checklist survives, and Skill/asktool pairs stay executable.
 */
function assertProjectedRequest(payload, label) {
  const text = requestText(payload);
  assert.ok(text.includes(EARLY_USER), `${label}: the earliest user turn survives verbatim`);
  assert.ok(text.includes(SECOND_USER), `${label}: the later user turn survives verbatim`);
  assert.ok(text.includes(ASSISTANT_TEXT), `${label}: the assistant answer survives verbatim`);
  assert.ok(
    text.includes(`[historical tool record] callId=${calls.ordinary}`) && text.includes("tool=Read"),
    `${label}: the ordinary tool pair is folded into a historical record`,
  );
  assert.ok(
    !toolCallIds(payload).includes(calls.ordinary),
    `${label}: no raw ordinary tool call survives`,
  );
  assert.ok(text.includes("[historical delegation record]"), `${label}: the delegation becomes a historical record`);
  assert.ok(text.includes(`delegationId=${DELEGATION_ID}`), `${label}: the delegation record names the delegation`);
  assert.ok(!toolCallIds(payload).includes(calls.task), `${label}: no raw delegation call survives`);
  assert.ok(text.includes("[historical todo list]"), `${label}: the committed checklist survives as a record`);
  assert.ok(text.includes(COMMITTED_TODO), `${label}: the latest committed checklist item survives`);
  assert.ok(text.includes(TODO_PENDING), `${label}: the committed checklist keeps its pending item`);
  assert.ok(!text.includes(STALE_TODO), `${label}: the superseded checklist write does not survive`);
  assert.ok(!toolCallIds(payload).includes(calls.staleTodo), `${label}: no raw superseded checklist call survives`);
  assert.ok(toolCallIds(payload).includes(calls.skill), `${label}: the Skill call stays an executable pair`);
  assert.ok(text.includes(SKILL_BODY), `${label}: the loaded skill document survives verbatim`);
  assert.ok(toolCallIds(payload).includes(calls.ask), `${label}: the asktool call stays an executable pair`);
  assert.ok(text.includes(ASKTOOL_ANSWER), `${label}: the real asktool answer survives verbatim`);
}

async function main() {
  const tree = requireRunnableTree();
  const seeded = await seedData(tree.hostBinary);
  const { sessionId } = seeded;
  runResult.seeded = { sessionId };
  const result = runResult;

  const rendererExceptions = [];
  await launchDesktop(tree);
  try {
    await selectSession(sessionId);
    await waitFor(
      () =>
        cdp.evaluate(
          `Boolean(document.querySelector(${JSON.stringify(`[data-sidebar-session-row="${sessionId}"]`)}) || document.querySelector('[data-scroll-owner="transcript"]'))`,
        ),
      60_000,
      "session selected in the renderer",
    );
    await installCompactionRecorder(sessionId);

    const commands = await invoke("window.piDesktop.channels.invoke.composerCommands");
    const rebuildCommand = (commands?.commands ?? []).find((command) => command.name === "rebuild");
    assert.ok(rebuildCommand, "/rebuild is offered by the composer command service");
    assert.equal(rebuildCommand.id, "builtin.agent.rebuildContext", "/rebuild is the builtin rebuild command");
    result.phases.palette = { commandId: rebuildCommand.id, title: rebuildCommand.title };

    // ------------------------------------------------- A. channel on an idle session
    const requestsBeforeA = requests.length;
    const eventsBeforeA = (await compactionEvents()).length;
    const acceptedA = await invoke("window.piDesktop.channels.invoke.agentRebuildContext", { sessionId });
    assert.equal(typeof acceptedA?.accepted, "boolean", "the channel answers an admission flag");
    assert.equal(acceptedA.accepted, true, "an idle rebuild is admitted");
    // The acknowledgement is admission. Applied evidence is the event below,
    // and the durable checkpoint is asserted only after that event arrives.
    const checkpointA = await awaitTaskFlowCheckpoint(eventsBeforeA, "first rebuild");
    const settledA = await sessionDetail(sessionId);
    assert.equal(settledA.compaction?.id, checkpointA.mark.id, "the installed mark is the durable checkpoint");
    assert.equal(requests.length, requestsBeforeA, "the rebuild issued no model request");
    const idA = checkpointA.mark.id;

    // --------------------------------------- B. the user command path, second marker
    const eventsBeforeB = (await compactionEvents()).length;
    const requestsBeforeB = requests.length;
    await runRebuildCommand();
    const checkpointB = await awaitTaskFlowCheckpoint(eventsBeforeB, "second rebuild from the inspector action");
    const settledB = await sessionDetail(sessionId);
    assert.equal(settledB.compaction?.id, checkpointB.mark.id, "the inspector action installed its own checkpoint");
    assert.notEqual(checkpointB.mark.id, idA, "a repeated rebuild installs a new checkpoint id");
    assert.equal(requests.length, requestsBeforeB, "the repeated rebuild issued no model request");
    result.phases.command = {
      requestedVia: "/rebuild",
      slashCommand: rebuildCommand.id,
      firstMark: idA,
      secondMark: checkpointB.mark.id,
      generations: settledB.compactions?.length ?? null,
    };

    // ------------------------------- B2. a rebuild requested inside a live turn
    holdNext = true;
    await sendPrompt("Start a fixture turn that stays open.");
    await waitFor(() => typeof releaseHeldStream === "function", 30_000, "fixture stream opened");
    const release = releaseHeldStream;
    releaseHeldStream = null;
    const eventsBeforeQueue = (await compactionEvents()).length;
    // A composer that refuses input mid-stream must not weaken the scenario:
    // the channel is the same handler the command calls.
    const queued = await invoke("window.piDesktop.channels.invoke.agentRebuildContext", { sessionId });
    assert.equal(queued.accepted, true, "a rebuild requested mid-stream is admitted");
    // No checkpoint may install while the answer is still streaming.
    await delay(1_500);
    const during = (await compactionEvents()).slice(eventsBeforeQueue);
    assert.equal(
      during.filter((event) => event.type === "compaction_end" && event.strategy === "task_flow").length,
      0,
      "a queued rebuild installs nothing before the turn settles",
    );
    release();
    const checkpointQueue = await awaitTaskFlowCheckpoint(eventsBeforeQueue, "queued rebuild after the turn settled");
    const settledQueue = await sessionDetail(sessionId);
    assert.equal(settledQueue.compaction?.id, checkpointQueue.mark.id, "the queued rebuild installed at the boundary");
    result.phases.queued = {
      requestedVia: "channel (mid-stream)",
      mark: checkpointQueue.mark.id,
    };

    // ----------------------------- C. the next turn carries the projection
    const requestsBeforeC = requests.length;
    await sendPrompt("Continue the rebuild fixture task.");
    await waitFor(() => requests.length > requestsBeforeC, 60_000, "next turn reached the model fixture");
    const projectionRequest = requests[requestsBeforeC];
    assertProjectedRequest(projectionRequest, "next request after the rebuilds");
    result.phases.projection = {
      messages: (projectionRequest.messages ?? []).length,
      toolCalls: toolCallIds(projectionRequest),
    };
    rendererExceptions.push(...(cdp?.exceptions ?? []));
  } finally {
    await stopDesktop();
  }

  // -------------------------------- D. relaunch on the same data and profile
  await launchDesktop(tree);
  try {
    await installCompactionRecorder(sessionId);
    await selectSession(sessionId);
    const restored = await sessionDetail(sessionId);
    const markBeforeRestart = result.phases.queued.mark;
    assert.equal(restored.compaction?.id, markBeforeRestart, "the newest checkpoint survives the restart");
    const strategies = (restored.compactions ?? []).map((record) => record.details?.strategy ?? null);
    const requestsBeforeRestart = requests.length;
    await sendPrompt("Continue after the restart.");
    await waitFor(() => requests.length > requestsBeforeRestart, 60_000, "restored turn reached the model fixture");
    assertProjectedRequest(requests[requestsBeforeRestart], "request after relaunch");
    result.phases.restart = {
      checkpoint: restored.compaction?.id,
      records: (restored.compactions ?? []).length,
      newestRecordStrategy: strategies.at(-1) ?? null,
    };
    rendererExceptions.push(...(cdp?.exceptions ?? []));
  } finally {
    await stopDesktop();
  }

  assert.deepEqual(rendererExceptions, [], "the renderer raised no exception during the run");
  assert.equal(fixtureFailures.length, 0, "the model fixture saw no request it could not answer");
}

main()
  .then(() => {
    console.log(
      `RESULT ${JSON.stringify({
        ...captureProvenance(requireRunnableTree().electronBinary, resolveHostBinary()),
        status: "PASS",
        evidence: runResult,
      })}`,
    );
  })
  .catch((error) => {
    const failure = error?.stack ? error.stack.split("\n").slice(0, 5).join(" | ") : String(error);
    console.error(
      `RESULT ${JSON.stringify({ scenario: SCENARIO, status: "FAIL", reason: failure, phases: runResult.phases })}`,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await stopDesktop();
    } catch {
      // A failed teardown must not mask the run result.
    }
    modelServer.closeAllConnections?.();
    await new Promise((done) => modelServer.close(done)).catch(() => undefined);
    // Only an opted-in run keeps the temp root; a failed run must not leave
    // data, profile, and project trees behind.
    if (!keep) rmSync(tempRoot, { recursive: true, force: true });
  });
