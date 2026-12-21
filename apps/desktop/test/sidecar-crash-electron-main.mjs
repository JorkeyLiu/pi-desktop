/**
 * Production-wiring crash-settlement proof in a REAL Electron main process.
 *
 * Run (no installs, no user instance; userData redirected to a temp dir):
 *   ./node_modules/.bin/electron apps/desktop/test/sidecar-crash-electron-main.mjs
 *
 * Why Electron: `electron/main/runtime/sidecar.ts` transitively imports
 * `electron` APIs (`View` via browser-view) that plain Node cannot provide.
 * Running the production binary resolves them natively — no Electron mock.
 *
 * Chain under test (all production code, nothing reimplemented):
 *   real AgentSidecar child over stdio → wireSidecar handlers →
 *   crash-settlement tracker → onExit → emitAgentEvent → sendToRenderer
 *   capture, plus the existing renderer derivation
 *   (`subagent-execution-view.ts`) applied to the captured envelope.
 *
 * Only factory EDGE dependencies are recording stubs (renderer sink,
 * inflight checkpointer, finishTurn finalizer, restart supervisor). The
 * tracker, crash classification, settleCrashedSession routing and the
 * announce/emit path are the production implementations. The status frame
 * is delivered by a probe child over real stdio; death is a real SIGKILL.
 * Prints `ASSERT <name> PASS|FAIL` lines; exit code 0 iff all pass.
 */
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const root = new URL("../../..", import.meta.url).pathname.replace(/\/$/, "");
register(pathToFileURL(join(root, "apps/desktop/test/helpers/ts-import-hooks.mjs")));

const electron = await import("electron");
const { app } = electron;
app.setPath("userData", mkdtempSync(join(tmpdir(), "pi-sidecar-crash-electron-")));
app.disableHardwareAcceleration();

const results = [];
function assert(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`ASSERT ${name} ${ok ? "PASS" : "FAIL"}${detail ? " :: " + detail : ""}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(label, predicate, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await sleep(25);
  }
  console.log(`TIMEOUT waiting for ${label}`);
  return false;
}

// --- probe child: speaks the sidecar stdio protocol; on request it emits
// the notification frames named in params.frames, then answers the RPC.
const probeDir = mkdtempSync(join(tmpdir(), "pi-sidecar-probe-"));
const probePath = join(probeDir, "probe-sidecar.mjs");
writeFileSync(
  probePath,
  [
    'import { createInterface } from "node:readline";',
    "const rl = createInterface({ input: process.stdin });",
    "rl.on('line', (line) => {",
    "  let req; try { req = JSON.parse(line); } catch { return; }",
    "  for (const frame of req.params?.frames ?? []) process.stdout.write(JSON.stringify(frame) + '\\n');",
    "  if (req.id !== undefined && req.id !== null) process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { ok: true } }) + '\\n');",
    "});",
    "setInterval(() => {}, 60000);",
    "",
  ].join("\n"),
);

const { createSidecarRuntime } = await import(
  pathToFileURL(join(root, "apps/desktop/electron/main/runtime/sidecar.ts"))
);
const { createSessionCoordination } = await import(
  pathToFileURL(join(root, "apps/desktop/electron/main/runtime/session-coordination.ts"))
);
const { executingAuthorityFromStatus, delegationIsExecuting, resolveDelegationOutcome } =
  await import(pathToFileURL(join(root, "apps/desktop/src/lib/subagent-execution-view.ts")));
const { AgentSidecar } = await import("@pi-desktop/host-runtime");
const { IPC } = await import("@pi-desktop/shared");

// --- factory edge stubs (record only; no production logic replaced)
const sent = []; // {channel, payload} reaching the renderer sink
const finishTurnCalls = [];
const checkpointerCalls = [];
const restartCalls = [];
const activeTurns = new Map();
const runtimeState = { host: null, sidecar: null, agentHostBridge: null };
const coordination = createSessionCoordination({
  activeTurns,
  getMainWindow: () => null,
  getViewingSessionId: () => null,
});
const runtime = createSidecarRuntime({
  runtimeState,
  steeringReplies: new Set(),
  logger: {
    child: () => () => {},
    app: () => {},
    flushChild: () => {},
  },
  sendToRenderer: (channel, payload) => sent.push({ channel, payload }),
  persistAgentEvent: () => undefined,
  activeTurns,
  inflightCheckpointer: {
    flush: async (sessionId) => checkpointerCalls.push(`flush:${sessionId}`),
    settle: (sessionId) => checkpointerCalls.push(`settle:${sessionId}`),
  },
  finishTurn: async (...args) => finishTurnCalls.push(args),
  superviseRestart: async (kind) => restartCalls.push(kind),
  isStaleTerminalEvent: coordination.isStaleTerminalEvent,
  isQuitting: () => false,
  dataDir: probeDir,
  agentExtensions: {},
  vendorOAuth: {},
  listRuntimeProviders: async () => [],
  modelsDevCatalog: {},
  effectiveSubagentModelConfig: () => null,
  browserHost: {},
  plugins: {},
  sessionProjects: new Map(),
  loadUserSkillBody: async () => null,
  activeUserSkills: async () => [],
  disabledBuiltinSkills: () => [],
  pluginActiveInProject: () => false,
  currentNetworkProxy: () => null,
});

const agentFrames = () =>
  sent.filter((m) => m.channel === IPC.event.agentMessage).map((m) => m.payload);
const statusFrames = (sessionId) =>
  agentFrames().filter(
    (f) => f.sessionId === sessionId && f.event?.type === "status",
  );
const resetFrames = (sessionId) =>
  statusFrames(sessionId).filter(
    (f) =>
      f.event.status?.isRunning === false &&
      Array.isArray(f.event.status?.executingDelegationIds) &&
      f.event.status.executingDelegationIds.length === 0,
  );
const terminalFrames = (sessionId) =>
  agentFrames().filter(
    (f) =>
      f.sessionId === sessionId &&
      (f.event?.type === "error" || f.event?.type === "agent_end"),
  );

function statusFrame(sessionId, executingDelegationIds) {
  return {
    method: "agent.event",
    params: {
      sessionId,
      ts: Date.now(),
      event: {
        type: "status",
        status: {
          sessionId,
          isRunning: executingDelegationIds.length > 0,
          pendingToolConfirmations: 0,
          executingDelegationIds,
        },
      },
    },
  };
}

/** Real AgentSidecar over stdio, wired exactly as production startSidecar
 *  wires it (wireSidecar, then runtimeState.sidecar = s). Handler
 *  registration is instrumented only to capture production handlers for
 *  the late-frame case; the handlers themselves are production code. */
function startProbeSidecar() {
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: [probePath], env: process.env },
    onStderr: () => {},
  });
  const captured = { notifications: [], exits: [] };
  const realOnNotification = sidecar.onNotification.bind(sidecar);
  const realOnExit = sidecar.onExit.bind(sidecar);
  sidecar.onNotification = (h) => {
    captured.notifications.push(h);
    return realOnNotification(h);
  };
  sidecar.onExit = (h) => {
    captured.exits.push(h);
    return realOnExit(h);
  };
  runtime.wireSidecar(sidecar);
  runtimeState.sidecar = sidecar;
  return { sidecar, captured };
}

async function feedStatus(sidecar, sessionId, ids) {
  await sidecar.call("probe.emit", { frames: [statusFrame(sessionId, ids)] });
  const ok = await waitFor(`status frame ${sessionId}`, () =>
    statusFrames(sessionId).some((f) => f.event.status.executingDelegationIds.includes(ids[0])),
  );
  assert(`probe status delivered ${sessionId}`, ok);
}

function killSidecar(sidecar) {
  const pid = sidecar.child?.pid;
  if (!pid) throw new Error("probe sidecar has no child pid");
  process.kill(pid, "SIGKILL");
}

try {
  // ---- Case A: idle root, executing delegation, abnormal exit
  {
    const sessionId = "electron-idle-root";
    const { sidecar } = startProbeSidecar();
    await feedStatus(sidecar, sessionId, ["leaf-a"]);
    killSidecar(sidecar);
    const settled = await waitFor("idle reset", () => resetFrames(sessionId).length === 1);
    assert("A1 idle exit emits authoritative empty status", settled);
    assert(
      "A2 idle exit emits exactly one reset",
      resetFrames(sessionId).length === 1,
      `count=${resetFrames(sessionId).length}`,
    );
    assert(
      "A3 idle root gets no root error/agent_end envelope",
      terminalFrames(sessionId).length === 0,
    );
    assert(
      "A4 idle root turn is not forged/finished",
      !finishTurnCalls.some(([s]) => s === sessionId) &&
        !checkpointerCalls.some((c) => c.endsWith(sessionId)),
    );
    assert(
      "A5 hostStatus restarting announced",
      sent.some((m) => m.channel === IPC.event.hostStatus && m.payload?.restarting === true),
    );
    assert("A6 restart supervised", restartCalls.includes("sidecar"));

    // Renderer derivation on the captured reset (existing consumption contract):
    const reset = resetFrames(sessionId)[0]?.event.status;
    const authority = executingAuthorityFromStatus(reset);
    assert(
      "A7 captured reset is known authority (not undefined)",
      authority !== undefined && authority.size === 0,
    );
    assert(
      "A8 leaf no longer executing after reset",
      delegationIsExecuting("leaf-a", authority) === false,
    );
    assert(
      "A9 persisted running marker derives aborted (interrupted history)",
      resolveDelegationOutcome("running", "leaf-a", authority) === "aborted",
    );
    assert(
      "A10 settled snapshot keeps true outcome",
      resolveDelegationOutcome("completed", "leaf-a", authority) === "completed",
    );
  }

  // ---- Case B: active root turn, executing delegation, abnormal exit
  {
    const sessionId = "electron-active-root";
    const turnId = "turn-b1";
    activeTurns.set(sessionId, turnId);
    const { sidecar } = startProbeSidecar();
    await feedStatus(sidecar, sessionId, ["leaf-b"]);
    killSidecar(sidecar);
    const settled = await waitFor("active reset", () => resetFrames(sessionId).length === 1);
    assert("B1 active exit emits empty status reset", settled);
    const finished = await waitFor("active finishTurn", () =>
      finishTurnCalls.some(([s, , , opts]) => s === sessionId && opts?.turnId === turnId),
    );
    assert("B2 existing crashed-turn settlement finishes aborted", finished);
    assert(
      "B3 checkpointer flush+settle for crashed turn",
      checkpointerCalls.includes(`flush:${sessionId}`) &&
        checkpointerCalls.includes(`settle:${sessionId}`),
    );
    activeTurns.delete(sessionId);
  }

  // ---- Case C: replacement instance; old instance late frame + late exit
  {
    const sessionId = "electron-replaced-root";
    const oldS = startProbeSidecar();
    await feedStatus(oldS.sidecar, sessionId, ["leaf-c-old"]);
    killSidecar(oldS.sidecar);
    await waitFor("old reset", () => resetFrames(sessionId).length === 1);

    const newS = startProbeSidecar();
    await feedStatus(newS.sidecar, sessionId, ["leaf-c-new"]);

    const sentBefore = sent.length;
    const ghostSession = "electron-ghost-root";
    for (const h of oldS.captured.notifications) {
      h("agent.event", statusFrame(ghostSession, ["leaf-ghost"]).params);
    }
    for (const h of oldS.captured.exits) {
      h({ code: 137, signal: "SIGKILL", intentional: false, stderrTail: [] });
    }
    await sleep(150);
    assert(
      "C1 late frames from old instance emit nothing",
      sent.length === sentBefore,
      `sent ${sentBefore}->${sent.length}`,
    );

    killSidecar(newS.sidecar);
    const settled = await waitFor("replacement reset", () => resetFrames(sessionId).length === 2);
    assert("C2 replacement exit resets its own session once", settled);
    assert(
      "C3 ghost session from late frame never reset",
      resetFrames(ghostSession).length === 0 &&
        statusFrames(ghostSession).length === 0,
    );
    assert(
      "C4 no duplicate reset for replaced session",
      resetFrames(sessionId).length === 2,
      `count=${resetFrames(sessionId).length}`,
    );
  }
} catch (error) {
  console.log("HARNESS_ERROR " + String(error?.stack ?? error).slice(0, 2000));
  assert("harness completed without error", false);
}

const failed = results.filter((r) => !r.ok);
console.log(`RESULT ${failed.length === 0 ? "PASS" : "FAIL"} ${results.length - failed.length}/${results.length}`);
app.quit();
process.exit(failed.length === 0 ? 0 : 1);
