// Shared plumbing for the task-flow rebuild E2E runners.
//
// One runner drives the rebuild itself (`scripts/e2e-taskflow-rebuild.mjs`); the
// other drives its inverse (`scripts/e2e-taskflow-undo.mjs`). Both need the same
// real boundaries — a temporary data/provider/project tree, one loopback
// OpenAI-compatible SSE fixture, the built Desktop with preload IPC, the Rust
// host, and the agent sidecar — so that machinery lives here once instead of
// drifting between two 800-line scripts.
//
// Nothing in this module talks to a real provider, a paid account, the user's
// running desktop, or the network beyond 127.0.0.1.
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

import { assertDesktopBuild, repositoryRoot, resolveElectronBinary } from "./boot.mjs";
import { e2eEnv } from "./visibility.mjs";
import { Host, resolveHostBinary } from "./host.mjs";
import { waitFor } from "./wait.mjs";

export function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function git(root, args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).trim();
}

/**
 * Boot prerequisites. A tree without the Desktop build, the Electron binary, or
 * the Rust host cannot run these scenarios; saying so is the honest result.
 */
export function requireRunnableTree(root = repositoryRoot()) {
  const built = assertDesktopBuild(root);
  const { appDir, electronBinary } = resolveElectronBinary(root);
  const hostBinary = resolveHostBinary();
  return { appDir, electronBinary, hostBinary, mainPath: built.mainPath };
}

/** A temp root with its own data, project, profile, and HOME trees. */
export function createTaskflowWorkspace(prefix, keep = false) {
  const tempRoot = mkdtempSync(join(tmpdir(), `${prefix}-e2e-`));
  const paths = {
    tempRoot,
    keep,
    dataDir: join(tempRoot, "data"),
    projectDir: join(tempRoot, "project"),
    profileDir: join(tempRoot, "profile"),
    homeDir: join(tempRoot, "home"),
  };
  for (const dir of [paths.dataDir, paths.projectDir, paths.profileDir, paths.homeDir]) {
    mkdirSync(dir, { recursive: true });
  }
  return paths;
}

export function removeTaskflowWorkspace(paths) {
  if (!paths.keep) rmSync(paths.tempRoot, { recursive: true, force: true });
}

/**
 * One loopback OpenAI-compatible SSE endpoint. It serves `/models`, answers
 * every chat request with a streaming assistant reply, and can hold one stream
 * open so a runner can act while a turn is genuinely active.
 */
export async function startModelFixture({ answer }) {
  const requests = [];
  let holdNext = false;
  let releaseHeldStream = null;
  const failures = [];
  const server = createServer(async (req, res) => {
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
      emit({ role: "assistant", content: answer });
      if (hold) {
        await new Promise((release) => {
          releaseHeldStream = release;
        });
      }
      emit({}, "stop");
      res.end("data: [DONE]\n\n");
    } catch (error) {
      failures.push(String(error));
      if (!res.headersSent) res.writeHead(500);
      res.end();
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    server,
    requests,
    failures,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    holdNext() {
      holdNext = true;
    },
    /** Resolves when the held stream is open; returns the release function. */
    async heldRelease() {
      await waitFor(() => typeof releaseHeldStream === "function", 30_000, "fixture stream opened");
      const release = releaseHeldStream;
      releaseHeldStream = null;
      return release;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done)).catch(() => undefined);
    },
  };
}

export function isoNow(offsetMs = 0) {
  return new Date(1_760_000_000_000 + offsetMs).toISOString();
}

/** One transcript row, in the shape the Host persists and the runtime reloads. */
export function row(id, role, content, extra = {}) {
  return { id, role, content, createdAt: isoNow(0), status: "complete", ...extra };
}

export function toolRow(id, toolName, toolCallId, toolArgs, toolResult) {
  return row(id, "tool", "", {
    toolName,
    toolCallId,
    toolStatus: "success",
    toolArgs,
    toolResult,
  });
}

/**
 * Persist one provider plus the fixture session and its rows through host-core,
 * so the runtime reads the same durable transcript a user session would.
 */
export async function seedSession({ hostBinary, ...paths }) {
  const { dataDir, projectDir, modelBaseUrl, title, rows } = paths;
  const host = new Host(hostBinary, dataDir, { quiet: true });
  await host.start();
  try {
    const { provider } = await host.call("providers.create", {
      name: `${title} fixture`,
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
        title,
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
      messages: rows,
    });
    assert.equal(imported.imported, true, "fixture transcript imported");
    const detail = await host.call("session.get", { id: sessionId });
    assert.equal(detail.session.messageCount, rows.length, "fixture rows persisted");
    return { sessionId, providerId: provider.id };
  } finally {
    await host.stop();
  }
}

async function freePort() {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  server.close();
  return port;
}

/**
 * Minimal CDP client: evaluate + input events over the renderer page. The
 * driver also owns Desktop lifecycle so a runner can quit and relaunch on the
 * same data and profile.
 */
function createCdp(port) {
  let cdp = null;
  return {
    get current() {
      return cdp;
    },
    async connect() {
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
      cdp = { ws, send, evaluate, exceptions };
      return cdp;
    },
    disconnect() {
      try {
        cdp?.ws.close();
      } catch {
        // The process teardown below is the authoritative cleanup.
      }
      cdp = null;
    },
  };
}


/**
 * The built Desktop as a driver: launch/quit on the same data and profile,
 * evaluate in the renderer, invoke through the real preload envelope, drive the
 * composer, and record compaction lifecycle events per session.
 */
export async function createDesktopDriver({ tree, paths, windowKey = "TASKFLOW" }) {
  const port = await freePort();
  const cdp = createCdp(port);
  let child = null;
  let output = "";
  const exceptions = [];

  async function launch() {
    const env = e2eEnv({
      ...process.env,
      HOME: paths.homeDir,
      USERPROFILE: paths.homeDir,
      PI_DESKTOP_DATA_DIR: paths.dataDir,
      PI_DESKTOP_HOST_BIN: tree.hostBinary,
      PI_DESKTOP_MCP_CONTROL: "0",
      PI_DESKTOP_START_MAXIMIZED: "0",
      ELECTRON_RENDERER_URL: "",
      HTTP_PROXY: "",
      HTTPS_PROXY: "",
      ALL_PROXY: "",
      NO_PROXY: "127.0.0.1,localhost",
    });
    delete env.ELECTRON_RUN_AS_NODE;
    output = "";
    child = spawn(
      tree.electronBinary,
      [
        `--remote-debugging-port=${port}`,
        "--disable-backgrounding-occluded-windows",
        "--disable-renderer-backgrounding",
        `--user-data-dir=${paths.profileDir}`,
        ".",
      ],
      { cwd: tree.appDir, env, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" },
    );
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += chunk));
    await cdp.connect();
    await waitFor(
      () => evaluate('Boolean(window.__PI_DESKTOP__ && window.piDesktop && !document.querySelector(".app-shell.is-booting"))'),
      120_000,
      `desktop shell ready (output: ${output.slice(-600)})`,
    );
  }

  async function stop() {
    cdp.disconnect();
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

  async function evaluate(expression) {
    if (!cdp.current) throw new Error("desktop is not running");
    return cdp.current.evaluate(expression);
  }

  /** Invoke one renderer-facing IPC channel through the real preload envelope. */
  async function invoke(channelExpression, payload) {
    const expression = payload === undefined ? `${channelExpression}` : `${channelExpression}, ${JSON.stringify(payload)}`;
    return evaluate(`(async () => {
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

  /** The exact windowed main-scope read a session switch performs in the renderer. */
  async function windowedMainSessionDetail(sessionId) {
    const detail = await invoke("window.piDesktop.channels.invoke.sessionGet", {
      id: sessionId,
      messageLimit: 100,
      contentLimit: 64 * 1024,
      historyScope: { kind: "main" },
    });
    assert.ok(detail?.session, "windowed session/get returned a session");
    return detail.session;
  }
  /** The runtime's own status for one session, through the real channel. */
  async function agentStatus(sessionId) {
    return invoke("window.piDesktop.channels.invoke.agentGetStatus", sessionId);
  }

  /**
   * Wait until the session reports no active turn. A fixture only sees that a
   * prompt reached the model when its request arrives; the turn itself keeps
   * running afterwards, and `/compact` (which is refused on a busy session)
   * must not be typed into a renderer that still believes the turn is open.
   */
  async function waitForIdle(sessionId, label = "session idle") {
    await waitFor(
      async () => {
        const status = await agentStatus(sessionId).catch(() => null);
        return status ? status.isRunning !== true : false;
      },
      60_000,
      label,
    );
  }

  async function selectSession(sessionId) {
    await evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(sessionId)})`);
  }

  /**
   * Record compaction lifecycle events on the real renderer event channel. This
   * is the "applied" evidence: the IPC acknowledgement is only admission.
   */
  async function installCompactionRecorder(sessionId) {
    await evaluate(`(() => {
      window.__${windowKey}_EVENTS__ = [];
      try { window.__${windowKey}_UNSUB__?.(); } catch {}
      window.__${windowKey}_UNSUB__ = window.piDesktop.on(
        window.piDesktop.channels.event.agentMessage,
        (envelope) => {
          if (!envelope || envelope.sessionId !== ${JSON.stringify(sessionId)}) return;
          const event = envelope.event || {};
          if (event.type !== "compaction_start" && event.type !== "compaction_end") return;
          window.__${windowKey}_EVENTS__.push({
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
    return evaluate(`window.__${windowKey}_EVENTS__ || []`);
  }

  const composerReady = '.composer-input[contenteditable="true"]';

  async function focusComposer() {
    await waitFor(() => evaluate(`Boolean(document.querySelector(${JSON.stringify(composerReady)}))`), 30_000, "composer ready");
    await evaluate(`document.querySelector(${JSON.stringify(composerReady)}).focus()`);
  }

  async function pressEnter() {
    const send = cdp.current?.send;
    if (!send) throw new Error("desktop is not running");
    await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 });
  }

  async function typeInComposer(text) {
    await focusComposer();
    const send = cdp.current?.send;
    if (!send) throw new Error("desktop is not running");
    await send("Input.insertText", { text });
  }

  /**
   * The documented user path: type a slash command in the composer. The first
   * Enter belongs to the slash menu (it accepts the palette entry), so the
   * submit is the second one — a composer that already submitted ignores an
   * empty Enter.
   */
  async function runSlashCommand(alias) {
    await typeInComposer(`/${alias}`);
    await pressEnter();
    await delay(250);
    await pressEnter();
  }

  async function sendPrompt(text) {
    await typeInComposer(text);
    await pressEnter();
  }

  return {
    exceptions,
    launch,
    stop,
    evaluate,
    invoke,
    sessionDetail,
    windowedMainSessionDetail,
    selectSession,
    installCompactionRecorder,
    compactionEvents,
    runSlashCommand,
    sendPrompt,
    agentStatus,
    waitForIdle,
  };
}

/** Wire-level text of one provider request, flattened for marker assertions. */
export function requestText(payload) {
  return JSON.stringify(payload.messages ?? []);
}

export function toolCalls(payload) {
  return (payload.messages ?? [])
    .filter((message) => message.role === "assistant" && Array.isArray(message.tool_calls))
    .flatMap((message) => message.tool_calls);
}

export function toolCallIds(payload) {
  return toolCalls(payload).map((call) => call.id);
}

/**
 * Wait for a compaction end of the expected strategy that records a checkpoint.
 * The acknowledgement is admission; this event is the installation.
 */
export async function awaitCheckpoint(driver, { sinceIndex, strategy, label, timeoutMs = 60_000, reason = "manual" }) {
  await waitFor(
    async () => {
      const events = await driver.compactionEvents();
      return events
        .slice(sinceIndex)
        .some((event) => event.type === "compaction_end" && event.strategy === strategy && event.ok && event.mark?.id);
    },
    timeoutMs,
    label,
  );
  const slice = (await driver.compactionEvents()).slice(sinceIndex);
  const start = slice.find((event) => event.type === "compaction_start" && event.strategy === strategy);
  const end = slice.find((event) => event.type === "compaction_end" && event.strategy === strategy && event.ok && event.mark?.id);
  assert.ok(start, `${label}: compaction_start reported the ${strategy} strategy`);
  assert.equal(start.reason, reason, `${label}: the start is a ${reason} compaction`);
  assert.equal(end.reason, reason, `${label}: the end is a ${reason} compaction`);
  assert.ok(end.mark, `${label}: the applied event carries the installed mark`);
  return { start, end, mark: end.mark };
}

/** The exact source, build, and host identity one run executes against. */
export function captureProvenance({ scenario, root, tree, paths }) {
  const head = git(root, ["rev-parse", "HEAD"]);
  const candidates = [process.env.PI_TASKFLOW_BASE_REF, "origin/main", "origin/jorkey/integration", "jorkey/integration"].filter(Boolean);
  let base = head;
  let baseRef = "HEAD (no comparison ref resolved)";
  for (const ref of candidates) {
    try {
      execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], { cwd: root, stdio: "ignore" });
      const merged = git(root, ["merge-base", "HEAD", ref]);
      if (merged) {
        base = merged;
        baseRef = ref;
        break;
      }
    } catch {
      // A missing local comparison ref is not fatal; try the next one.
    }
  }
  const status = git(root, ["status", "--short"]).split("\n").filter(Boolean).length;
  const diff = execFileSync("git", ["diff", "--binary"], { cwd: root, maxBuffer: 64 * 1024 * 1024 });
  const appDir = join(root, "apps", "desktop");
  return {
    scenario,
    head,
    base,
    baseRef,
    worktreeStatusEntries: status,
    worktreeDiffSha256: sha256(diff),
    mainSha256: sha256(readFileSync(join(appDir, "out/main/index.js"))),
    rendererIndexSha256: sha256(readFileSync(join(appDir, "out/renderer/index.html"))),
    hostBinary: tree.hostBinary,
    hostSha256: sha256(readFileSync(tree.hostBinary)),
    electronBinary: tree.electronBinary,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    dataDir: paths.dataDir,
    profileDir: paths.profileDir,
    projectDir: paths.projectDir,
  };
}
