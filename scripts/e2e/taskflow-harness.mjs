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
import { seedSessionRows, verifySeededSession } from "./session-seed.mjs";
import { Host, resolveHostBinary } from "./host.mjs";
import { stopChildProcess } from "./harness-lifecycle.mjs";
import { waitFor } from "./wait.mjs";
/** Production bounds, preserved exactly; injectable only for focused tests. */
export const DESKTOP_CDP_TIMEOUT_MS = 120_000;
export const DESKTOP_SHELL_TIMEOUT_MS = 120_000;
export const DESKTOP_STOP_TIMEOUTS = Object.freeze({ termTimeoutMs: 8_000, killTimeoutMs: 3_000 });

/**
 * Track one spawned Desktop child: its exit (code/signal) or spawn error,
 * and a promise settling on either. Listeners are removed on settle so a
 * dead child never leaks them. The failure diagnostic carries only the
 * exit code/signal or spawn error code — never spawn messages, arguments,
 * or captured output, which may contain paths or other arbitrary text.
 */
export function trackDesktopChild(childProc) {
  const tracker = {
    child: childProc,
    pid: childProc?.pid ?? null,
    exited: false,
    code: null,
    signal: null,
    spawnError: null,
    promise: null,
  };
  let settle;
  tracker.promise = new Promise((resolveSettle) => {
    settle = resolveSettle;
  });
  const cleanup = () => {
    childProc.removeListener?.("exit", onExit);
    childProc.removeListener?.("error", onError);
    childProc.removeListener?.("close", onClose);
  };
  const finish = (code, signal) => {
    if (tracker.exited) return;
    tracker.exited = true;
    tracker.code = code ?? childProc.exitCode ?? null;
    tracker.signal = signal ?? childProc.signalCode ?? null;
    cleanup();
    settle(tracker);
  };
  const onExit = (code, signal) => finish(code, signal);
  const onClose = (code, signal) => finish(code, signal);
  const onError = (error) => {
    if (!tracker.spawnError) tracker.spawnError = error;
    // A failed spawn may never emit `exit`; settle now (a following
    // `close` is ignored by the `exited` guard).
    finish(childProc.exitCode, childProc.signalCode);
  };
  childProc.once("exit", onExit);
  childProc.once("error", onError);
  childProc.once("close", onClose);
  return tracker;
}

/** Diagnostic Error for a dead Desktop child, or null while it is alive. */
export function desktopChildFailure(tracker) {
  if (!tracker) return null;
  if (tracker.spawnError) {
    return new Error(`desktop process spawn failed code=${tracker.spawnError.code ?? "unknown"}`);
  }
  if (tracker.exited) {
    return new Error(
      `desktop process exited code=${tracker.code ?? "null"} signal=${tracker.signal ?? "none"}`,
    );
  }
  return null;
}

/** True once the tracked child is confirmed exited or failed to spawn. */
export function desktopChildIsDead(tracker) {
  return Boolean(tracker && (tracker.exited || tracker.spawnError));
}

/**
 * Same-profile relaunch guard: a prior Desktop child that has not been
 * confirmed exited must never share `--user-data-dir` with a new launch.
 */
export function assertDesktopChildExited(tracker) {
  if (tracker && !desktopChildIsDead(tracker)) {
    throw new Error(
      `refusing to relaunch desktop on the same profile: prior desktop process pid=${tracker.pid ?? "unknown"} has not exited`,
    );
  }
}

const SEED_STAGES = new Set([
  "host-start",
  "providers.create",
  "settings.set",
  "workspace.set",
  "seed-rows",
  "verify-seed",
]);

/**
 * Tag a seeding failure with its allowlisted stage name. Only the stage
 * and the original error message are carried — never call parameters,
 * rows, arguments, or captured logs, which may hold secrets.
 */
export function withSeedStage(error, stage) {
  if (!SEED_STAGES.has(stage)) throw new Error(`unknown seed stage ${JSON.stringify(stage)}`);
  if (error && typeof error === "object" && error.seedStage) return error;
  const wrapped = new Error(`seed stage "${stage}" failed: ${error?.message ?? String(error)}`, { cause: error });
  wrapped.seedStage = stage;
  if (error?.code) wrapped.code = error.code;
  return wrapped;
}


/**
 * The one manual-rebuild projection: there is no mode chooser any more, so
 * manual rebuild calls omit `mode` entirely and the installed checkpoint
 * must record this value explicitly in its mark/details `rebuildMode`
 * (the checkpoint family stays `strategy: "task_flow"`). Manual callers
 * pass this constant to `awaitCheckpoint` so the expectation lives in one
 * place; legacy `task_flow`/`message_flow` rebuildMode values remain valid
 * only on already-filed records and on the preserved self-handoff path.
 * This mirrors the shared runtime constant
 * `MANUAL_CONTEXT_REBUILD_MODE` (`packages/shared/src/context-compaction.ts`);
 * the boundary notice is `HYBRID_BOUNDARY_NOTICE` in
 * `packages/agent-runtime/src/context-checkpoint-preparation.ts`.
 */
export const MANUAL_HYBRID_REBUILD_MODE = "hybrid";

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
  // Opt-in chunked streaming (additive; runners that never queue a plan keep
  // the single-chunk behaviour above exactly). Each queued plan is consumed
  // by one chat request, in FIFO order: `{ text, delayMs }` pieces written
  // as separate SSE deltas, `delayMs` waited before that piece. Every SSE
  // body written to a chat response is recorded in `writes` for runners
  // that need the provider-side boundary of a stream pipeline measurement.
  const streamPlans = [];
  const writes = [];
  let writeSequence = 0;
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
      const requestIndex = requests.length - 1;
      let chunkIndex = 0;
      const emit = (delta, finish = null) => {
        const body = `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        const record = {
          seq: ++writeSequence,
          at: Date.now(),
          bytes: Buffer.byteLength(body),
          requestIndex,
          chunkIndex: finish === null ? chunkIndex++ : null,
          kind: finish === null ? "chunk" : "finish",
        };
        writes.push(record);
        res.write(body);
        return record;
      };
      const plan = streamPlans.shift() ?? null;
      if (plan) {
        for (const [index, piece] of plan.entries()) {
          if (piece.delayMs) await delay(piece.delayMs);
          emit(index === 0 ? { role: "assistant", content: piece.text } : { content: piece.text });
        }
      } else {
        emit({ role: "assistant", content: answer });
      }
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
    writes,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    holdNext() {
      holdNext = true;
    },
    /**
     * Opt-in: the next chat request streams `plan` (`[{ text, delayMs }]`)
     * as separate SSE deltas instead of the single default chunk. Plans are
     * consumed FIFO; runners that queue none keep the default behaviour.
     */
    queueStream(plan) {
      streamPlans.push(plan.map((piece) => ({ text: String(piece.text), delayMs: piece.delayMs ?? 0 })));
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
  const { dataDir, projectDir, modelBaseUrl, title, rows, contextWindow, hostOptions } = paths;
  const host = new Host(hostBinary, dataDir, {
    quiet: true,
    // Test seam only (short handshake bound); production callers omit it
    // and keep the 45s HOST_HANDSHAKE_TIMEOUT_MS default.
    ...(hostOptions?.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: hostOptions.handshakeTimeoutMs } : {}),
    ...(hostOptions?.args !== undefined ? { args: hostOptions.args } : {}),
  });
  // `start()` is inside the try: a handshake failure after spawn must
  // still reach `host.stop()` in the finally, never leak the child.
  // `stage` names the current seeding step (allowlist in withSeedStage)
  // so a quiet handshake timeout identifies where seeding stopped,
  // without ever printing call parameters or captured logs.
  let stage = "host-start";
  try {
    await host.start();
    stage = "providers.create";
    const { provider } = await host.call("providers.create", {
      name: `${title} fixture`,
      vendorKey: "custom",
      type: "openai_compatible",
      protocol: "openai_compatible",
      baseUrl: modelBaseUrl,
      authKind: "none",
      defaultModelId: "taskflow-fixture",
      apiStyle: "chat_completions",
      // Optional configured model window, written the way the
      // production Settings UI writes it (`updateBinding` in
      // ModelSelectionPanes): a concrete `models[]` binding for the
      // fixture model carrying `contextWindow` plus
      // `contextWindowSource: "user"`. The provider-level
      // `contextWindow` field is NOT this path: with no `models[]`
      // the host synthesises the default 128k binding the runtime
      // actually resolves, so a provider-level pin never reaches
      // the percent denominator. Absent keeps the default exactly
      // as before (no `models[]`, generic 128k seed).
      ...(contextWindow !== undefined
        ? {
            models: [
              {
                id: "taskflow-fixture",
                contextWindow,
                contextWindowSource: "user",
                maxTokens: 8192,
                thinkingLevels: [],
                defaultThinkingLevel: null,
              },
            ],
          }
        : {}),
    });
    stage = "settings.set";
    await host.call("settings.set", {
      language: "en",
      theme: "dark",
      defaultProviderId: provider.id,
      defaultModelId: "taskflow-fixture",
      defaultMode: "agent",
      defaultPermissionMode: "auto",
      autoGenerateTitle: false,
    });
    stage = "workspace.set";
    await host.call("workspace.set", { path: projectDir });
    // `session.import` creates the row itself; a prior `session.create` would
    // make the import a no-op and the fixture transcript would never land.
    const sessionId = randomUUID();
    const session = {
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
    };
    // Bounded seeding: a payload that fits the test budget keeps the exact
    // original single `session.import` (same session object, same rows
    // array). Only an over-budget payload splits by whole rows into a
    // bounded import prefix + sequential appends. Verification below is
    // bounded too: `messageLimit: 1` summary count, never a full read.
    stage = "seed-rows";
    const seed = await seedSessionRows({
      call: (method, params) => host.call(method, params),
      sessionId,
      session,
      rows,
    });
    stage = "verify-seed";
    const verified = await verifySeededSession({
      call: (method, params) => host.call(method, params),
      dataDir,
      sessionId,
      expectedRows: rows.length,
    });
    assert.equal(verified.messageCount, rows.length, "fixture rows persisted");
    // Observed binding as the host persisted it (not the caller's
    // intent): percent scenarios assert/report from this, so a seed
    // that the runtime would not resolve cannot pass silently.
    const modelBinding = provider.models?.find((m) => m.id === "taskflow-fixture") ?? null;
    return { sessionId, providerId: provider.id, seed, verified, modelBinding, providerContextWindow: provider.contextWindow ?? null };
  } catch (error) {
    throw withSeedStage(error, stage);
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
function createCdp(port, { fetchImpl = null } = {}) {
  let cdp = null;
  let failPending = null;
  let detachSocket = null;
  const doFetch = fetchImpl ?? ((...args) => fetch(...args));
  // Confirmed process death/spawn failure aborts the wait immediately
  // (the 120s bound still applies to a process that stays alive). The
  // diagnostic carries only exit code/signal or spawn code — from
  // desktopChildFailure — never output or arguments. Every wait takes
  // the launch's captured tracker explicitly: a relaunch that replaces
  // the driver's shared tracker must not redirect an in-flight connect
  // onto the new process.
  const failureFor = (tracker) => (tracker ? desktopChildFailure(tracker) : null);
  const throwIfDead = (context, tracker) => {
    const failure = failureFor(tracker);
    if (failure) {
      throw new Error(`${context}: ${failure.message}`, { cause: failure });
    }
  };
  async function waitForOpen(ws, tracker) {
    const deathPromise = tracker?.promise ?? null;
    let onOpen;
    let onError;
    let onClose;
    // Built-in WebSocket API only (the harness runs on the global
    // WebSocket); no EventEmitter-style fallback branches.
    const opened = new Promise((resolveOpen, rejectOpen) => {
      onOpen = () => resolveOpen();
      onError = (event) => rejectOpen(new Error(`desktop CDP websocket error before open${event?.message ? `: ${event.message}` : ""}`));
      onClose = () => rejectOpen(new Error("desktop CDP websocket closed before open"));
      ws.addEventListener("open", onOpen, { once: true });
      ws.addEventListener("error", onError, { once: true });
      ws.addEventListener("close", onClose, { once: true });
    });
    const cleanup = () => {
      ws.removeEventListener("open", onOpen);
      ws.removeEventListener("error", onError);
      ws.removeEventListener("close", onClose);
    };
    try {
      if (deathPromise) {
        // The death branch resolves with a sentinel instead of
        // rejecting: if the socket opens first, a later process death
        // must not surface as a pending unhandled rejection.
        const DEAD = Symbol("desktop-died-before-open");
        const winner = await Promise.race([
          opened,
          deathPromise.then(() => DEAD),
        ]);
        if (winner === DEAD) {
          const failure = failureFor(tracker);
          throw new Error(
            failure
              ? `desktop CDP websocket: ${failure.message}`
              : "desktop CDP websocket: desktop process died before open",
            failure ? { cause: failure } : undefined,
          );
        }
      } else {
        await opened;
      }
    } finally {
      cleanup();
      if (failureFor(tracker)) {
        try {
          ws.close();
        } catch {
          // The process teardown is the authoritative cleanup.
        }
      }
    }
  }
  return {
    get current() {
      return cdp;
    },
    async connect(tracker = null) {
      const listTargets = async () =>
        (await (await doFetch(`http://127.0.0.1:${port}/json/list`)).json());
      const findPage = (list) =>
        list.find(
          (entry) => entry.type === "page" && entry.url.includes("index.html") && !entry.url.includes("plugin"),
        );
      await waitFor(
        async () => {
          throwIfDead("desktop CDP target wait", tracker);
          try {
            return Boolean(findPage(await listTargets()));
          } catch (error) {
            throwIfDead("desktop CDP target wait", tracker);
            if (error?.cause && failureFor(tracker)) throw error;
            return false;
          }
        },
        DESKTOP_CDP_TIMEOUT_MS,
        `desktop CDP target on port ${port}`,
      );
      throwIfDead("desktop CDP target wait", tracker);
      const target = findPage(await listTargets());
      if (!target?.webSocketDebuggerUrl) {
        throw new Error(`desktop CDP target on port ${port} has no debugger url`);
      }
      const ws = new WebSocket(target.webSocketDebuggerUrl);
      await waitForOpen(ws, tracker);
      let sequence = 0;
      const pending = new Map();
      const exceptions = [];
      const failAllPending = (reason) => {
        for (const entry of pending.values()) {
          clearTimeout(entry.timer);
          entry.reject(new Error(reason));
        }
        pending.clear();
      };
      failPending = failAllPending;
      const onSocketClose = () => failAllPending("CDP connection closed");
      ws.addEventListener("close", onSocketClose);
      ws.addEventListener("error", onSocketClose);
      detachSocket = () => {
        ws.removeEventListener("close", onSocketClose);
        ws.removeEventListener("error", onSocketClose);
      };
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
          try {
            ws.send(JSON.stringify({ id, method, params }));
          } catch (error) {
            clearTimeout(timer);
            pending.delete(id);
            rejectCall(error);
          }
        });
      try {
        await send("Runtime.enable");
        await send("Page.enable");
      } catch (error) {
        failAllPending("CDP connection closed during enable");
        detachSocket?.();
        try {
          ws.close();
        } catch {
          // The process teardown is the authoritative cleanup.
        }
        throwIfDead("desktop CDP enable", tracker);
        throw error;
      }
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
      // Reject pending CDP calls and clear their timers (never leave a
      // 90s timer/promise dangling), detach listeners, then close.
      try {
        failPending?.("CDP disconnected by harness");
      } catch {
        // The process teardown below is the authoritative cleanup.
      }
      failPending = null;
      try {
        detachSocket?.();
      } catch {
        // The process teardown below is the authoritative cleanup.
      }
      detachSocket = null;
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
 * Unwrap and validate the real `agent.getStatus` response.
 *
 * The channel resolves to the sidecar's `{ status }` envelope
 * (`AgentStatus` in `packages/shared`); `isRunning` lives INSIDE it.
 * Reading the wrapper's `isRunning` yields `undefined` forever — the
 * exact defect this guards: a busy session must never be coerced to
 * idle, and a malformed answer must fail explicitly, not poll.
 */
export function unwrapAgentStatus(envelope) {
  const status = envelope?.status;
  assert.ok(status && typeof status === "object", "agent.getStatus must return a {status} envelope");
  assert.equal(typeof status.sessionId, "string", "AgentStatus.sessionId must be a string");
  assert.equal(typeof status.isRunning, "boolean", "AgentStatus.isRunning must be a boolean");
  return status;
}

/**
 * The built Desktop as a driver: launch/quit on the same data and profile,
 * evaluate in the renderer, invoke through the real preload envelope, drive the
 * composer, and record compaction lifecycle events per session.
 */
export async function createDesktopDriver({ tree, paths, windowKey = "TASKFLOW", evaluateImpl = null, visible = null, spawnImpl = null, fetchImpl = null, stopTimeouts = null }) {
  // Bounded explicit visible opt-in: only a caller that states the native
  // assertion needing a real window may show it (`visible: { reason }`).
  // Default remains hidden; `e2eEnv()` re-validates the reason at launch
  // and strips any inherited `PI_E2E_SHOW` otherwise.
  if (visible !== null && visible !== undefined) {
    if (typeof visible !== "object" || typeof visible.reason !== "string" || visible.reason.trim() === "") {
      throw new Error("createDesktopDriver visible opt-in must state a non-empty reason (bounded explicit visible run)");
    }
  }
  // Test seams at the true outer boundaries (process spawn, CDP fetch,
  // stop bounds): production passes none of them and keeps the real
  // spawn/fetch and DESKTOP_STOP_TIMEOUTS (8s SIGTERM + 3s SIGKILL).
  const resolvedStopTimeouts = {
    termTimeoutMs: stopTimeouts?.termTimeoutMs ?? DESKTOP_STOP_TIMEOUTS.termTimeoutMs,
    killTimeoutMs: stopTimeouts?.killTimeoutMs ?? DESKTOP_STOP_TIMEOUTS.killTimeoutMs,
  };
  for (const [name, value] of Object.entries(resolvedStopTimeouts)) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new Error(`createDesktopDriver stopTimeouts.${name} must be a positive finite number`);
    }
  }
  const visibleReason = visible ? visible.reason.trim() : null;
  const port = await freePort();
  let childTracker = null;
  const cdp = createCdp(port, {
    fetchImpl,
  });
  let child = null;
  let output = "";
  /** The exact child environment this driver spawned, for the hidden policy. */
  let childEnv = null;
  const exceptions = [];
  /** Hidden-window evidence gathered at each launch, printed by the runner. */
  const hiddenEvidence = {};
  /** Window evidence for every launch (hidden evidence is its hidden-mode subset). */
  const windowEvidence = {};

  async function launch() {
    // Same-profile relaunch guard: never spawn a second Desktop while a
    // prior child on this profile has not been confirmed exited. A
    // confirmed-dead prior child (exit or spawn failure) is pruned.
    if (child) {
      assertDesktopChildExited(childTracker);
      child = null;
      // `childTracker` is intentionally retained (see stop()): an
      // in-flight launch from the prior child still polls it through
      // the CDP wait. It is replaced when the new child spawns below.
    }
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
    }, visible ? { visible: { reason: visibleReason } } : {});
    delete env.ELECTRON_RUN_AS_NODE;
    output = "";
    childEnv = env;
    child = (spawnImpl ?? spawn)(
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
    childTracker = trackDesktopChild(child);
    // Capture this launch's tracker: stop() may clear only `child` once
    // exit is verified, but an in-flight launch racing that stop must
    // still observe the death through its own captured tracker.
    const tracker = childTracker;
    for (const stream of [child.stdout, child.stderr]) stream?.on("data", (chunk) => (output += chunk));
    await cdp.connect(tracker);
    await waitFor(
      async () => {
        const failure = desktopChildFailure(tracker);
        if (failure) throw new Error(`desktop shell wait: ${failure.message}`, { cause: failure });
        return evaluate('Boolean(window.__PI_DESKTOP__ && window.piDesktop && !document.querySelector(".app-shell.is-booting"))');
      },
      DESKTOP_SHELL_TIMEOUT_MS,
      `desktop shell ready (output: ${output.slice(-600)})`,
    );
    // Every scenario in this harness drives a window the OS never showed and
    // never focused. The launcher policy (`e2eEnv`) and the renderer's own
    // visibility state are both read here, so a suite cannot silently depend on
    // a user's visible desktop.
    if (visible) {
      windowEvidence.startup = await assertVisibleWindow("desktop startup");
      hiddenEvidence.startup = null;
    } else {
      hiddenEvidence.startup = await assertHiddenWindow("desktop startup");
      windowEvidence.startup = hiddenEvidence.startup;
    }
  }

  async function stop() {
    cdp.disconnect();
    if (!child) return;
    const dying = child;
    const tracker = childTracker;
    // Already confirmed dead (exit or spawn failure): verified no-op.
    // Clear only `child` — `childTracker` stays retained so the CDP
    // wait of an in-flight launch racing this stop still observes the
    // confirmed death (clearing it would make that wait poll a null
    // tracker for the full 120s). The next launch replaces it.
    if (desktopChildIsDead(tracker) || dying.exitCode !== null || dying.signalCode !== null) {
      if (child === dying) child = null;
      return;
    }
    try {
      await stopChildProcess(dying, resolvedStopTimeouts);
    } catch (error) {
      // Retain `child`/`childTracker`: the handle is the only proof a
      // later relaunch (or stop retry) can verify exit against. Losing
      // it here is what let a second process share the profile.
      throw new Error(
        `desktop process pid=${dying.pid ?? tracker?.pid ?? "unknown"} did not exit during stop: ${error.message}`,
        { cause: error },
      );
    }
    // Exit verified by stopChildProcess. Clear only `child` (tracker
    // retained per above) so a racing in-flight launch fails promptly.
    if (child === dying) child = null;
  }

  async function evaluate(expression) {
    // Test seam at the true outer boundary (CDP evaluate in the renderer):
    // production always uses the CDP client; tests may inject a fake renderer
    // so the real driver logic runs without launching Electron.
    if (evaluateImpl) return evaluateImpl(expression);
    if (!cdp.current) throw new Error("desktop is not running");
    return cdp.current.evaluate(expression);
  }

  /**
   * The renderer's own state, plus the launch policy that gates native reveal.
   *
   * Measured, not self-proving: this driver deliberately disables Chromium
   * renderer backgrounding (`--disable-backgrounding-occluded-windows`,
   * `--disable-renderer-backgrounding`) so timers and CDP keeps working in a
   * window the OS never showed. The consequence is that the renderer reports
   * `visibilityState: "visible"` even though no native window is on screen:
   * only an actual native hide/minimize flips it (`scripts/e2e-window-controls.mjs`
   * observes that transition). Native `isVisible()`/`isFocused()` proof lives in
   * the production visibility fixture (`scripts/e2e-electron-boot.mjs`,
   * `BOOT_PROBE.windowVisibility`: show/focus event counters plus native
   * snapshots at startup, activate and second-instance).
   */
  async function windowVisibility() {
    const observed = await evaluate(`(() => ({
      visibilityState: document.visibilityState,
      documentHidden: document.hidden === true,
      hasFocus: document.hasFocus() === true,
    }))()`);
    return {
      ...observed,
      automation: childEnv?.PI_E2E ?? null,
      shown: childEnv?.PI_E2E_SHOW === "1",
    };
  }

  /**
   * Assert the two hidden-window facts this driver can prove: the child
   * environment left the production reveal path gated (`PI_E2E=1`, no
   * `PI_E2E_SHOW` — exactly the input to `shouldRevealMainWindow`), and the
   * renderer never held keyboard focus. `visibilityState`/`document.hidden` are
   * recorded as measured evidence only; see `windowVisibility` for why they
   * cannot assert native hiddenness in this driver.
   */
  async function assertHiddenWindow(label) {
    const state = await windowVisibility();
    assert.equal(state.automation, "1", `${label}: the launcher marked this run automated (PI_E2E=1)`);
    assert.equal(state.shown, false, `${label}: no launcher opt-in showed the window (PI_E2E_SHOW is absent)`);
    assert.equal(state.hasFocus, false, `${label}: the renderer never held keyboard focus`);
    return state;
  }

  /**
   * Assert the explicit visible opt-in took effect: automation is marked,
   * the launcher showed the window (`PI_E2E_SHOW=1` via `e2eEnv`), and the
   * stated reason is carried into the evidence. Focus is not asserted
   * either way — a real visible window may or may not hold it.
   */
  async function assertVisibleWindow(label) {
    assert.ok(visibleReason, `${label}: visible assertion requires the explicit opt-in reason`);
    const state = await windowVisibility();
    assert.equal(state.automation, "1", `${label}: the launcher marked this run automated (PI_E2E=1)`);
    assert.equal(state.shown, true, `${label}: explicit visible opt-in showed the window (PI_E2E_SHOW=1)`);
    return { ...state, visibleReason };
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
    return unwrapAgentStatus(await invoke("window.piDesktop.channels.invoke.agentGetStatus", sessionId));
  }

  /**
   * Polling read seam — the single entry every busy/idle poll must use.
   * A failed invoke yields an explicit null (the turn lifecycle is async,
   * so polls retry); a contract validation failure propagates immediately
   * instead of being swallowed as null/idle by a consumer-side catch.
   */
  async function agentStatusOrNull(sessionId) {
    try {
      return await agentStatus(sessionId);
    } catch (error) {
      if (error?.code === "ERR_ASSERTION") throw error;
      return null;
    }
  }

  /**
   * Wait until the session reports no active turn. A fixture only sees that a
   * prompt reached the model when its request arrives; the turn itself keeps
   * running afterwards, and `/compact` (which is refused on a busy session)
   * must not be typed into a renderer that still believes the turn is open.
   *
   * Idle means the validated `AgentStatus.isRunning === false` — never
   * the absence of a field. A failed invoke keeps polling until the
   * deadline (the turn lifecycle is genuinely async); a malformed
   * envelope fails the unwrap assertion immediately instead of being
   * coerced to idle.
   */
  async function waitForIdle(sessionId, label = "session idle") {
    let lastStatus = null;
    try {
      await waitFor(
        async () => {
          lastStatus = await agentStatusOrNull(sessionId);
          return lastStatus?.isRunning === false;
        },
        60_000,
        label,
      );
    } catch (error) {
      if (error?.code === "ERR_ASSERTION") throw error;
      // A timeout must name the status it timed out on (phase/activity/
      // delegations), never a bare label — the difference between a
      // harness gate error and a stuck-runner product state is in it.
      throw new Error(`${label}: last AgentStatus=${JSON.stringify(lastStatus)}`, { cause: error });
    }
  }

  async function selectSession(sessionId) {
    await evaluate(`window.__PI_DESKTOP__.selectSession(${JSON.stringify(sessionId)})`);
  }

  /**
   * The renderer ownership state every session-open wait must read honestly:
   * which secondary-window plate is presented (retained plates stay mounted
   * but never presented), whether the chat composer exists and is the
   * *visible* one, whether the transcript is mounted, and the sidebar row
   * for `sessionId` (mounted only once its project group lists the session).
   * Node presence alone also matches the inert chat retained underneath a
   * still-presented settings window, which is exactly the false positive
   * that let a prompt be typed into a covered composer.
   */
  async function sessionOwnership(sessionId) {
    const rowSelector = `[data-sidebar-session-row="${sessionId}"]`;
    return evaluate(`(() => {
      const presented = document.querySelector(".secondary-window-layer .secondary-window.is-active");
      const composer = document.querySelector(".composer-input[contenteditable='true']");
      const row = document.querySelector(${JSON.stringify(rowSelector)});
      return {
        presentedPlate: presented?.getAttribute("data-secondary-window-root") ?? null,
        composerPresent: Boolean(composer),
        composerVisible: composer
          ? composer.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })
          : false,
        transcriptPresent: Boolean(document.querySelector('[data-scroll-owner="transcript"]')),
        sessionRowPresent: Boolean(row),
        sessionRowActive: row ? row.classList.contains("active") : false,
        activeElement: document.activeElement && document.activeElement !== document.body
          ? String(document.activeElement.tagName) + "." + String(document.activeElement.className)
          : null,
      };
    })()`);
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
                  // The projection rides in the mark: every rebuild checkpoint
                  // shares the same strategy family, so rebuildMode is the
                  // field that tells the installed projection apart (manual
                  // installs record MANUAL_HYBRID_REBUILD_MODE).
                  rebuildMode: event.mark.rebuildMode || null,
                  throughMessageId: event.mark.throughMessageId || null,
                  taskFlow: event.mark.taskFlow || null,
                  contextUsage: event.mark.contextUsage || null,
                  generation: event.mark.generation ?? null,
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

  /**
   * Real browser input through CDP (`Input.dispatchMouseEvent` /
   * `dispatchKeyEvent`), the same Chromium input path
   * `webContents.sendInputEvent` feeds. Coordinates are CSS pixels in the
   * renderer viewport, exactly what `getBoundingClientRect` reports, so a
   * caller clicks where an element actually is — a clipped or off-viewport
   * target receives no press on itself, unlike a programmatic `.click()`.
   */
  async function dispatchInput(method, params) {
    const send = cdp.current?.send;
    if (!send) throw new Error("desktop is not running");
    await send(method, params);
  }

  /** Hover move without a press (reveals hover-only affordances). */
  async function moveMouse(x, y) {
    await dispatchInput("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  }

  /** Real wheel ticks at a viewport point (drives production scroll/paging). */
  async function realWheel(x, y, deltaY) {
    await dispatchInput("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await dispatchInput("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY });
  }

  async function realClick(x, y) {
    await dispatchInput("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
    await dispatchInput("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await dispatchInput("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
  }

  /**
   * Real press-drag-release through CDP: stepped moves with the left
   * button held, so Chromium's HTML5 drag initiation (threshold +
   * intermediate moves) sees the same input sequence a desktop user
   * produces. Used by the organization tree, where parent edits are
   * drag-only (no per-row dropdown exists in production).
   */
  async function realDrag(x1, y1, x2, y2) {
    await dispatchInput("Input.dispatchMouseEvent", { type: "mouseMoved", x: x1, y: y1 });
    await dispatchInput("Input.dispatchMouseEvent", { type: "mousePressed", x: x1, y: y1, button: "left", clickCount: 1 });
    const steps = 16;
    for (let i = 1; i <= steps; i += 1) {
      const x = Math.round(x1 + ((x2 - x1) * i) / steps);
      const y = Math.round(y1 + ((y2 - y1) * i) / steps);
      await dispatchInput("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    await dispatchInput("Input.dispatchMouseEvent", { type: "mouseReleased", x: x2, y: y2, button: "left", clickCount: 1 });
  }

  const KEY_CODES = {
    Escape: { code: "Escape", windowsVirtualKeyCode: 27, keyCode: 27 },
    ArrowDown: { code: "ArrowDown", windowsVirtualKeyCode: 40, keyCode: 40 },
    ArrowUp: { code: "ArrowUp", windowsVirtualKeyCode: 38, keyCode: 38 },
    Home: { code: "Home", windowsVirtualKeyCode: 36, keyCode: 36 },
    End: { code: "End", windowsVirtualKeyCode: 35, keyCode: 35 },
    Enter: { code: "Enter", windowsVirtualKeyCode: 13, keyCode: 13 },
    Tab: { code: "Tab", windowsVirtualKeyCode: 9, keyCode: 9 },
  };

  async function realKey(key) {
    const preset = KEY_CODES[key];
    if (!preset) throw new Error(`realKey: unsupported key ${JSON.stringify(key)}`);
    // Enter must carry the text/native code or Chromium will not run the
    // native button activation a real Enter press produces.
    const down = key === "Enter" ? { ...preset, nativeVirtualKeyCode: 13, text: "\r" } : preset;
    await dispatchInput("Input.dispatchKeyEvent", { type: "keyDown", key, ...down });
    await dispatchInput("Input.dispatchKeyEvent", { type: "keyUp", key, ...preset });
  }
  async function setViewport(width, height) {
    if (width == null || height == null) {
      await dispatchInput("Emulation.clearDeviceMetricsOverride", {});
      return;
    }
    await dispatchInput("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  }

  /** PNG screenshot of the renderer viewport via CDP; returns raw bytes. */
  async function captureScreenshot() {
    const { data } = await cdp.current.send("Page.captureScreenshot", { format: "png" });
    return Buffer.from(data, "base64");
  }

  async function typeInComposer(text) {
    await focusComposer();
    const send = cdp.current?.send;
    if (!send) throw new Error("desktop is not running");
    await send("Input.insertText", { text });
  }

  /**
   * Raw CDP `Input.insertText` at the CURRENT focus, with no focus
   * management of its own. Callers that must target a specific editor
   * (e.g. the main composer rather than a panel composer) focus it
   * themselves first; `typeInComposer` above remains the focusing path.
   * The resulting input events are trusted (isTrusted=true) but are a
   * single batch insertion, NOT physical per-key input (no synthesized
   * keydown/keyup sequence) — callers must not label it per-key typing.
   */
  async function insertText(text) {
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

  const inspectorTrigger = ".context-inspector-trigger";

  /** Open the context usage inspector through its real trigger. */
  async function openContextInspector() {
    await waitFor(
      () => evaluate(`Boolean(document.querySelector(${JSON.stringify(inspectorTrigger)}))`),
      30_000,
      "context usage inspector rendered",
    );
    await evaluate(`(() => {
      const inspector = document.querySelector(".context-inspector");
      if (inspector?.getAttribute("data-open") !== "true") {
        document.querySelector(${JSON.stringify(inspectorTrigger)})?.click();
      }
    })()`);
    await waitFor(
      () =>
        evaluate(
          `document.querySelector(".context-inspector")?.getAttribute("data-open") === "true"`,
        ),
      15_000,
      "context usage inspector open",
    );
  }

  /** Close the inspector the same way a user does, so a reopen is observable. */
  async function closeContextInspector() {
    await evaluate(`(() => {
      if (document.querySelector(".context-inspector")?.getAttribute("data-open") === "true") {
        document.querySelector(${JSON.stringify(inspectorTrigger)})?.click();
      }
    })()`);
    await waitFor(
      () => evaluate(`document.querySelector(".context-inspector")?.getAttribute("data-open") !== "true"`),
      15_000,
      "context usage inspector closed",
    );
  }

  /**
   * The context panel as the user sees it: whether the actions are
   * available, and — for the no-chooser assertion — whether any rebuild-mode
   * control is rendered at all. Manual rebuild is a single hybrid action, so
   * `chooserPresent` must read false and `mode` stays null on a current
   * panel; a non-null `mode` can only come from a legacy panel build.
   */
  async function contextModePanel() {
    return evaluate(`(() => {
      const wrapper = document.querySelector(".context-inspector-mode");
      const items = Array.from(wrapper?.querySelectorAll(".settings-segment-item") ?? []);
      const rebuild = document.querySelector(".context-inspector-rebuild-action");
      const undo = document.querySelector(".context-inspector-undo-action");
      return {
        open: document.querySelector(".context-inspector")?.getAttribute("data-open") ?? null,
        // No manual-rebuild chooser exists any more: a current panel renders
        // neither the mode wrapper nor its segment items.
        chooserPresent: wrapper !== null && wrapper !== undefined,
        segmentCount: items.length,
        mode: wrapper?.getAttribute("data-rebuild-mode") ?? null,
        // SegmentedControl renders aria-pressed for an unroled group and
        // aria-checked only for an explicit radio/tab role, so accept either.
        checked: items.map(
          (node) =>
            node.getAttribute("aria-checked") === "true" ||
            node.getAttribute("aria-pressed") === "true",
        ),
        hint: wrapper?.querySelector(".context-inspector-mode-hint")?.textContent?.trim() ?? null,
        rebuildDisabled: rebuild?.disabled === true,
        rebuildTitle: rebuild?.getAttribute("title") ?? null,
        undoDisabled: undo?.disabled === true,
        status: document.querySelector(".context-inspector-actions-status")?.textContent?.trim() ?? null,
      };
    })()`);
  }

  /**
   * Assert the open panel offers no rebuild-mode chooser.
   *
   * Manual rebuild is a single hybrid action: there is nothing to select,
   * so a manual caller proves the absence instead of choosing — no mode
   * wrapper, no segment items, and no selected mode. Returns the panel
   * read so callers can also pin action availability from the same sample.
   */
  async function assertNoContextRebuildChooser(label) {
    const panel = await contextModePanel();
    assert.equal(panel.chooserPresent, false, `${label}: the context panel renders no rebuild-mode chooser`);
    assert.equal(panel.segmentCount, 0, `${label}: the context panel renders no projection options`);
    assert.equal(panel.mode, null, `${label}: the context panel reports no selected rebuild mode`);
    return panel;
  }

  /** The user's rebuild action: the same channel `/rebuild` reaches. It sends no mode — manual rebuild is the single hybrid projection. */
  async function rebuildFromContextPanel() {
    await evaluate(`(() => {
      const action = document.querySelector(".context-inspector-rebuild-action");
      if (!action) throw new Error("context rebuild action is not rendered");
      action.click();
    })()`);
  }

  /** The rendered rebuild marker rows, newest first as the transcript draws them. */
  async function rebuildRows() {
    return evaluate(`Array.from(document.querySelectorAll(".transcript-rebuild-row")).map((node) => ({
      checkpointId: node.getAttribute("data-checkpoint-id"),
      mode: node.getAttribute("data-rebuild-mode"),
      savings: node.getAttribute("data-estimate-savings"),
      label: node.querySelector(".transcript-rebuild-label")?.textContent?.trim() ?? null,
    }))`);
  }

  /** The installed estimate the panel reports for the current context. */
  async function contextEstimatePanel() {
    return evaluate(`(() => {
      const inspector = document.querySelector(".context-inspector");
      return {
        present: inspector?.getAttribute("data-estimate") === "true",
        after: inspector?.getAttribute("data-estimate-after") ?? null,
      };
    })()`);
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
    // Real-input path (CDP Input events, not DOM dispatch).
    moveMouse,
    realWheel,
    realClick,
    realDrag,
    realKey,
    setViewport,
    captureScreenshot,
    insertText,
    agentStatus,
    agentStatusOrNull,
    waitForIdle,
    // Hidden-window evidence and the context-inspector user path.
    hiddenEvidence,
    windowEvidence,
    visibleReason,
    windowVisibility,
    assertHiddenWindow,
    assertVisibleWindow,
    // Session ownership for harnesses that must prove the chat — not a
    // retained secondary-window plate over it — is what the renderer shows.
    sessionOwnership,
    openContextInspector,
    closeContextInspector,
    contextModePanel,
    assertNoContextRebuildChooser,
    rebuildFromContextPanel,
    rebuildRows,
    contextEstimatePanel,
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
 *
 * A rebuild and its undo share one strategy family, so a caller may also name
 * `mode`: the installed mark must record that projection. Manual rebuild
 * callers pass `MANUAL_HYBRID_REBUILD_MODE` (their calls omit `mode` on the
 * wire, so the explicit hybrid stamp is the only evidence). Without `mode`,
 * the same checkpoint family for another projection would satisfy the wait.
 */
export async function awaitCheckpoint(
  driver,
  { sinceIndex, strategy, label, timeoutMs = 60_000, reason = "manual", mode },
) {
  const matches = (event) =>
    event.type === "compaction_end" &&
    event.strategy === strategy &&
    event.ok === true &&
    Boolean(event.mark?.id) &&
    (mode === undefined || event.mark?.rebuildMode === mode);
  // A terminal failure for this strategy (and mode, when the failed
  // event carries a mark) ends the wait immediately: the operation
  // will never install a checkpoint, so waiting out the deadline
  // only disguises a fast, explicit refusal as slowness. The thrown
  // error carries the event's code/message so callers that declare
  // an expected specific refusal can match it exactly; every other
  // caller fails fast instead of silently timing out.
  const terminalFailure = (event) =>
    event.type === "compaction_end" &&
    event.ok === false &&
    event.strategy === strategy &&
    (mode === undefined || !event.mark?.rebuildMode || event.mark.rebuildMode === mode);
  await waitFor(
    async () => {
      const slice = (await driver.compactionEvents()).slice(sinceIndex);
      const failed = slice.find(terminalFailure);
      if (failed && !slice.some(matches)) {
        const code = failed.error?.code ?? "unknown";
        const message = failed.error?.message ?? "compaction failed without an error message";
        const error = new Error(`${label}: compaction_end ok:false strategy=${strategy} code=${code} message=${message}`);
        error.code = "CHECKPOINT_FAILED";
        error.failureCode = code;
        error.failureMessage = message;
        error.failureEvent = failed;
        throw error;
      }
      return slice.some(matches);
    },
    timeoutMs,
    label,
  );
  const slice = (await driver.compactionEvents()).slice(sinceIndex);
  const start = slice.find((event) => event.type === "compaction_start" && event.strategy === strategy);
  const end = slice.find(matches);
  assert.ok(start, `${label}: compaction_start reported the ${strategy} strategy`);
  assert.equal(start.reason, reason, `${label}: the start is a ${reason} compaction`);
  assert.equal(end.reason, reason, `${label}: the end is a ${reason} compaction`);
  assert.ok(end.mark, `${label}: the applied event carries the installed mark`);
  if (mode !== undefined) {
    assert.equal(end.mark.rebuildMode, mode, `${label}: the installed checkpoint records the ${mode} projection`);
  }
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
