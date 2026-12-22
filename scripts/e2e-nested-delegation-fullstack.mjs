#!/usr/bin/env node
/**
 * Fullstack nested-delegation E2E (ADR 0353/0354) — evidence Level 2.
 *
 * Real Rust host-core (NDJSON/SQLite) -> production AgentSidecar ->
 * real DesktopAgentRuntime -> loopback scripted model. The HostProcess
 * and AgentSidecar transports are the production @pi-desktop/host-runtime
 * classes (no hand-written spawn/rpc or arbitrary host.proxy forwarding);
 * the harness binds them through a recording link so scenarios can assert
 * on the exact host methods the sidecar proxied. Production Main IPC
 * registration (`registerAgentIpc`) and the AgentHost bridge are the real
 * modules (same wiring seam as scripts/e2e-send-now-subagents.mjs); only
 * the model transport and launch configuration are fixtures. Data is a
 * throwaway HOME/data/git project. No Electron window, no user's app, no
 * real provider/paid API, no verify:ui:*.
 *
 * Agents here are fixture-defined (`launchCatalog` below) under the ADR
 * 0354 unified AgentDefinition/AgentCatalog contract: identity is the
 * declared `id`, `name` is display-only, `tools: []` makes a pure
 * coordinator, delegation follows the organization forest, and there is
 * no per-definition permission — the environment session value is the
 * only permission input. This is NOT Product E2E: the product suite
 * (scripts/e2e-agent-organization-product.mjs, owned separately) creates
 * agents through the UI.
 *
 * This is NOT the same evidence level as scripts/e2e-nested-delegation.mjs
 * (Level 1: runtime + fixture host boundary). Here tool execution and
 * permission enforcement cross the real host filesystem/SQLite boundary.
 *
 * Env: PI_NESTED_DELEGATION_HOST_BIN (optional override; must be built from
 * the source under test for a valid gate), PI_ELECTRON_BINARY unused.
 * Without a worktree-built host binary the suite records NOT RUN and exits 0.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { IPC } from "../packages/shared/dist/index.js";
import { AgentSidecar, HostProcess } from "../packages/host-runtime/dist/index.js";
import { resolveHostBinary } from "./e2e/host.mjs";
import { fixtureAgentCatalog, hasOnlyUnifiedDefinitionFields, runtimeAgentFields } from "./e2e/unified-agent-fixture.mjs";
if (process.platform === "win32") {
  throw new Error("Fullstack nested-delegation E2E requires Linux/macOS HOME isolation; no Host writes were attempted.");
}

let hostBinary = null;
try { hostBinary = process.env.PI_NESTED_DELEGATION_HOST_BIN?.trim() || resolveHostBinary(); }
catch { hostBinary = null; }
if (!hostBinary || !existsSync(hostBinary)) {
  console.log("NOT RUN [FULLSTACK] no host-core binary built from this source tree (target/debug absent); build host-core (cargo build -p host-core) or set PI_NESTED_DELEGATION_HOST_BIN to a same-source binary, then rerun pnpm test:e2e:nested-delegation:fullstack");
  process.exit(0);
}
console.log(`host binary: ${hostBinary}`);

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createAgentHostBridge } = await import("../apps/desktop/electron/main/agent-host-bridge.ts");
const { registerAgentIpc } = await import("../apps/desktop/electron/main/ipc/agent-ipc.ts");
const { createSessionCoordination } = await import("../apps/desktop/electron/main/runtime/session-coordination.ts");
const { PersistenceOutbox } = await import("../apps/desktop/electron/main/persistence-outbox.ts");
const { createEventPersistence } = await import("../apps/desktop/electron/main/runtime/event-persistence.ts");
const { InflightCheckpointer } = await import("../packages/host-runtime/src/inflight-checkpoint.ts");

const root = mkdtempSync(join(tmpdir(), "pi-nested-fullstack-"));
const dataDir = join(root, "data");
const homeDir = join(root, "home");
const projectPath = join(root, "project");
for (const path of [dataDir, homeDir, projectPath]) mkdirSync(path);
execFileSync("git", ["init", "-q", "-b", "main"], { cwd: projectPath });
execFileSync("git", ["config", "user.email", "e2e@test"], { cwd: projectPath });
execFileSync("git", ["config", "user.name", "E2E"], { cwd: projectPath });
writeFileSync(join(projectPath, "notes.md"), "alpha finding\n");
execFileSync("git", ["add", "."], { cwd: projectPath });
execFileSync("git", ["commit", "-qm", "base"], { cwd: projectPath });

const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, PI_DESKTOP_DATA_DIR: dataDir,
  HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", NO_PROXY: "127.0.0.1,localhost" };
// Production transport (not the scripts/e2e fixture Host): the same
// HostProcess Electron Main embeds, so its isAvailable()/call surface is
// exactly what PersistenceOutbox and the agent IPC drive in production.
// `runtimeState` is a mutable holder because createEventPersistence reads
// `runtimeState.host` dynamically across the F3 host restart.
function createHostProcess() {
  return new HostProcess({
    binaryPath: hostBinary,
    dataDir,
    env,
    onStderr: (text) => { if (process.env.DEBUG_HOST) process.stderr.write(text); },
  });
}
let host = createHostProcess();
const runtimeState = { host };

const results = [];
function check(id, label, ok, detail = "") {
  results.push({ id, label, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  [${id}] ${label}${detail ? ` — ${String(detail).slice(0, 400)}` : ""}`);
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const FS_ONLY = new Set((process.env.PI_NESTED_DELEGATION_FS_ONLY ?? "").split(",").map((x) => x.trim()).filter(Boolean));
const only = (id) => !FS_ONLY.size || FS_ONLY.has(id);

// --- scripted loopback model (mutable per scenario) ---
const requests = [];
let script = () => ({ text: "fixture final" });
let seq = 0;
function reply(res, model, calls, text) {
  res.writeHead(200, { "content-type": "text/event-stream" });
  const chunk = (delta, finish_reason) => res.write(`data: ${JSON.stringify({
    id: `nested-fs-${++seq}`, object: "chat.completion.chunk", created: 1, model,
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`);
  chunk(calls?.length
    ? { role: "assistant", tool_calls: calls.map((c, i) => ({ index: i, id: c.id, type: "function", function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) } })) }
    : { role: "assistant", content: text ?? "Finished" }, null);
  chunk({}, calls?.length ? "tool_calls" : "stop");
  res.end("data: [DONE]\n\n");
}
const modelServer = createServer(async (req, res) => {
  try {
    let raw = "";
    for await (const part of req) raw += part;
    const payload = JSON.parse(raw);
    const record = { model: payload.model, messages: payload.messages ?? [], raw: JSON.stringify(payload.messages ?? []) };
    requests.push(record);
    const action = await script(record);
    if (action?.hold) await action.hold;
    if (!res.writableEnded) reply(res, payload.model, action?.calls, action?.text);
  } catch (error) {
    if (!res.headersSent) res.writeHead(500);
    if (!res.writableEnded) res.end(String(error));
  }
});

// --- sidecar plumbing (mutable across restart) ---
// Production AgentSidecar (packages/host-runtime), not a hand-written
// spawn/rpc loop: the class owns stdio framing, reverse host.proxy
// dispatch against its allowlist, and disposal. The harness only binds
// it to the production HostProcess through a recording link so scenarios
// can assert on the exact host methods the sidecar proxied (and prove
// worktree create/settle crossed the real sidecar, never a direct
// host.call impersonation).
let sidecar = null; let stderr = "";
const proxiedCalls = [];
const events = [];
const observers = new Set();
let eventError = null;
const changed = () => { for (const checkFn of [...observers]) checkFn(); };
function until(predicate, label, ms = 30_000) {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { observers.delete(checkFn); reject(new Error(`${label}\n${stderr.slice(-2000)}\nLast request: ${requests.at(-1)?.raw?.slice(-2000)}`)); }, ms);
    const checkFn = () => { if (eventError) { clearTimeout(timer); observers.delete(checkFn); reject(eventError); } else if (predicate()) { clearTimeout(timer); observers.delete(checkFn); resolve(); } };
    observers.add(checkFn); checkFn();
  });
}
async function startSidecar() {
  sidecar = new AgentSidecar({
    launch: {
      command: process.execPath,
      args: [fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url))],
      env,
    },
    onStderr: (text) => { stderr = (stderr + text).slice(-8000); },
  });
  const link = {
    call: async (method, params) => {
      if (method === "tools.execute") {
        const tp = params ?? {};
        console.log(`hostreq tools.execute sessionId=${tp.sessionId} permissionScope=${tp.permissionScope} tool=${tp.toolName} delegationId=${tp.delegationId} toolCallId=${tp.toolCallId}`);
      }
      const result = await host.call(method, params);
      proxiedCalls.push({ method, params, result });
      return result;
    },
    onNotification: (handler) => host.onNotification(handler),
    onExit: (handler) => host.onExit(handler),
  };
  sidecar.setHost(link);
  sidecar.onNotification((method, envelope) => {
    if (method !== "agent.event") return;
    eventWork = eventWork.then(() => ingest(envelope)).catch((error) => { eventError = error; changed(); });
  });
  await sidecar.call("sidecar.configure", { hostBinary, dataDir });
}
async function stopSidecar() {
  const current = sidecar;
  sidecar = null;
  await current?.dispose();
}

const activeTurns = new Map();
const handlers = new Map();
let bridge = null;
let eventWork = Promise.resolve();
const coordination = createSessionCoordination({ activeTurns, getMainWindow: () => null, getViewingSessionId: () => null });
// Real production transcript persistence, wired exactly as Main does
// (apps/desktop/electron/main/index.ts): a real PersistenceOutbox over the
// fixture dataDir plus createEventPersistence fed by the same coordination
// helpers. wireSidecar calls persistAgentEvent from announceAndEmit's
// afterEmit hook for every sidecar envelope; ingest() below mirrors that
// call. Without it the bridge only live-emits and no tool/assistant row
// ever reaches Host SQLite — which is precisely what left the post-restart
// runtime with no Task rows to rebuild delegation chains from (F3).
const persistenceOutbox = new PersistenceOutbox(dataDir, (level, message, data) => {
  if (level === "warn" || level === "error") console.log(`persistence-outbox ${level}: ${message} ${JSON.stringify(data ?? "")}`);
});
const inflightCheckpointer = new InflightCheckpointer(async (checkpoint) => {
  await host.call("session.saveInflightMessage", { sessionId: checkpoint.sessionId, turnId: checkpoint.turnId, message: checkpoint.message }, 5_000);
});
const activeToolCalls = new Map();
const { persistAgentEvent, flush: flushEventPersistence } = createEventPersistence({
  runtimeState,
  steeringReplies: new Set(),
  activeTurns,
  activeToolCalls,
  activeToolCallKey: coordination.activeToolCallKey,
  inflightCheckpointer,
  persistenceOutbox,
  addActiveTurnUsage: coordination.addActiveTurnUsage,
  logger: { app: (_category, level, message, data) => { if (level === "warn" || level === "error") console.log(`event-persistence: ${message} ${JSON.stringify(data ?? "")}`); } },
  finishTurn,
  isStaleTerminalEvent: coordination.isStaleTerminalEvent,
  emitAgentEvent: (envelope) => bridge?.ingest(envelope),
});
async function finishTurn(id, reason, _code, options = {}) {
  const turnId = options.turnId ?? activeTurns.get(id);
  if (!turnId || activeTurns.get(id) !== turnId) return;
  await host.call("session.endTurn", { turnId, status: reason, createNotification: false });
  activeTurns.delete(id);
  bridge?.agentHost.endTurn(id, turnId, reason === "aborted" ? "interrupted" : reason === "error" ? "failed" : "completed");
  changed();
}
async function ingest(envelope) {
  events.push(envelope);
  // No fixture-only steering append: persistAgentEvent below enqueues the
  // steering user row (and its preceding assistant snapshot) exactly as
  // production wireSidecar does via announceAndEmit's afterEmit hook.
  if (!envelope.parentToolCallId && envelope.event.type === "agent_end") {
    await finishTurn(envelope.sessionId, "completed", undefined, { turnId: envelope.turnId });
  } else {
    bridge?.ingest(envelope);
  }
  // Production persistence for every announced envelope (see the
  // createEventPersistence wiring above). The tool_end persisted-message
  // replay wireSidecar emits after this is skipped: the bridge already
  // received the live tool_end above; only the durable append matters here.
  try { persistAgentEvent(envelope); }
  catch (error) { console.log(`persistAgentEvent failed: ${error?.stack ?? error}`); }
  changed();
}
const invoke = (channel, args) => {
  const handler = handlers.get(channel);
  assert.equal(typeof handler, "function", `Missing production Main handler: ${channel}`);
  return handler(...args);
};

// Launch fixture: one unified catalog per scenario. Definitions carry no
// permission field at all; F2/F4-F8 vary only the environment session value.
let launchCatalog = fixtureAgentCatalog([], {});
// Sessions this fixture launches as isolated (ADR 0329): production's
// launch resolver seeds `workspaceRoot` from the Host-owned session
// worktree; the fixture mirrors that from the same Host record.
const isolatedSessions = new Set();
const providerFor = (modelId) => ({ id: "fixture", name: "Fixture", modelId,
  baseUrl: `http://127.0.0.1:${modelServer.address().port}/v1`,
  apiKey: "", authKind: "none", apiStyle: "openai-chat", supportsReasoning: false, supportedThinkingLevels: ["off"] });

function gate() { let release; const promise = new Promise((r) => { release = r; }); return { promise, release }; }
function toolResults(record, name) {
  // Raw provider messages carry no toolName on tool results; correlate each
  // result to its call by id from the assistant tool_calls in the same
  // history, so a name filter distinguishes e.g. a Day-1 Write result from
  // a Day-2 ReadParentConversation result (F3). Without the filter the
  // Day-2 worker mistook the Day-1 Write result for the RPC result and
  // never called ReadParentConversation at all.
  const nameByCallId = new Map();
  for (const m of record.messages ?? []) {
    for (const c of m.tool_calls ?? []) {
      if (c?.id) nameByCallId.set(c.id, c.function?.name ?? c.name);
    }
  }
  return (record.messages ?? [])
    .filter((m) => m.role === "tool")
    .filter((m) => !name || (m.toolName ?? nameByCallId.get(m.tool_call_id ?? m.toolCallId)) === name)
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
    .join("\n");
}
function delegationIdsFromEvents() {
  const ids = [];
  for (const e of events) {
    const d = e.event?.result?.details?.delegationId;
    if (e.event?.type === "tool_end" && d) ids.push({ id: d, parentToolCallId: e.parentToolCallId ?? null, toolCallId: e.event.toolCallId });
  }
  return ids;
}

try {
  await host.handshake();
  await new Promise((r) => modelServer.listen(0, "127.0.0.1", r));
  await startSidecar();
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => bridge,
    logger: { app() {} }, dataDir, activeTurns, activeTurnUsages: new Map(),
    vendorOAuth: { async resolveAuth() { throw new Error("Fixture does not use OAuth"); } },
    agentExtensions: { cancelPrompts() {} }, cancelSessionTools() {},
    persistenceOutbox,
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    acquireSessionOperation: coordination.acquireSessionOperation, isTurnDispatchable: coordination.isTurnDispatchable,
    lockAbortReason: coordination.lockAbortReason, finishTurn,
    async resolveAgentRuntimeLaunch(id, session) {
      const persistedMode = session?.permissionMode;
      const sessionPermissionScope = ["ask", "accept-edits", "auto"].includes(persistedMode) ? persistedMode : undefined;
      // Isolated sessions only: files follow the session worktree while
      // projectPath stays the project identity (production launch seed).
      const workspaceRoot = isolatedSessions.has(id)
        ? (await host.call("worktree.location", { sessionId: id }))?.path
        : undefined;
      console.log(`launch seed session=${id} persistedMode=${persistedMode} -> ${sessionPermissionScope} workspaceRoot=${workspaceRoot ?? "-"}`);
      return { providerId: "fixture", modelId: "parent", projectPath, ...(workspaceRoot ? { workspaceRoot } : {}),
        sidecarParams: { sessionId: id, mode: "agent", ...(sessionPermissionScope ? { sessionPermissionScope } : {}), ...(workspaceRoot ? { workspaceRoot } : {}), provider: providerFor("parent"), projectPath, thinkingLevel: "off",
          commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
          subagentProviders: { "fixture/nexus": providerFor("nexus"), "fixture/worker": providerFor("worker") },
          ...runtimeAgentFields(launchCatalog) } };
    },
    emitAgentEvent: (envelope) => bridge?.ingest(envelope),
    announceAndEmit: async (envelope, options) => {
      if (options?.persist) await options.persist(envelope);
      bridge?.ingest(envelope);
      options?.afterEmit?.(envelope);
      return envelope;
    },
    setNotificationViewingSessionId() {},
    async optionalWorkspaceRoot() { return projectPath; },
    composerCommandService: { async buildComposerCommands() { return []; } },
    async loadComposerTemplatesCached() { return []; },
    async finishApprovedExecution() {}, async dispatchApprovedPlan() {}, async dispatchExecutionForProposal() {},
  });
  bridge = createAgentHostBridge({ channels: IPC.invoke, getHost: () => host, invoke,
    isSessionBusy: coordination.isSessionBusy, log() {}, onQueueChange: () => {} });
  await bridge.agentHost.start();

  // Test assembly only: a user-defined global coordinator (tools: [] —
  // delegation tools come from the forest position, never from the tool
  // selection) and its leaf, in one catalog. Organization: default ->
  // nexus -> explorer. There is no shipped nexus/main builtin.
  const nexusDef = { id: "nexus", name: "Nexus", description: "Coordinates leaves", tools: [],
    prompt: "Delegate and synthesize.", scope: "global",
    model: { providerId: "fixture", modelId: "nexus" } };
  const leafDef = { id: "explorer", name: "Explorer", description: "Writes findings", tools: ["Write", "Read"],
    prompt: "Do the leaf task.", scope: "global",
    model: { providerId: "fixture", modelId: "worker" } };
  const catalogFor = (agents) => fixtureAgentCatalog(agents, { nexus: "default", explorer: "nexus" });

  // ---------- F1: implicit finalization across real Host boundary ----------
  if (only("F1")) {
    launchCatalog = catalogFor([nexusDef, leafDef]);
    const leafGate = gate();
    let nexusStage = 0; let parentStage = 0;
    script = async (record) => {
      if (record.model === "worker") {
        await leafGate.promise;
        if (toolResults(record, "Write")) return { text: "LEAF-F1 done" };
        return { calls: [{ id: "f1-write", name: "Write", args: { path: "leaf-f1.txt", content: "leaf f1\n" } }] };
      }
      if (record.model === "nexus") {
        if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "f1-task", name: "Task", args: { agent: "explorer", task: "write leaf-f1.txt" } }] }; }
        if (nexusStage === 1) {
          nexusStage = 2;
          queueMicrotask(() => leafGate.release());
          return { text: "PRELIMINARY-F1" };
        }
        if (record.raw.includes("leaf f1") || record.raw.includes("LEAF-F1")) return { text: "synthesis NEXUS-SYNTH-F1" };
        return { text: "PRELIMINARY-F1" };
      }
      if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "f1-ptask", name: "Task", args: { agent: "nexus", task: "coordinate F1" } }] }; }
      if (parentStage === 1 && toolResults(record, "Task")) { parentStage = 2; return { calls: [{ id: "f1-wait", name: "TaskWait", args: {} }] }; }
      return { text: "final F1" };
    };
    const sessionId = (await host.call("session.create", { title: "F1 implicit", mode: "agent", projectPath })).session.id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
    await invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Coordinate F1 to completion." }]);
    await until(() => !activeTurns.has(sessionId), "F1 turn did not settle", 45_000);
    await eventWork;
    const parentReqs = requests.filter((r) => r.model === "parent");
    const synthSeen = parentReqs.some((r) => r.raw.includes("NEXUS-SYNTH-F1"));
    const preliminaryReported = parentReqs.some((r) => r.raw.includes("PRELIMINARY-F1") && !r.raw.includes("NEXUS-SYNTH-F1"));
    const synthDeliveryIds = new Set();
    for (const r of parentReqs) for (const m of r.messages ?? []) {
      if (m.role === "tool" && m.tool_call_id && JSON.stringify(m.content ?? "").includes("NEXUS-SYNTH-F1")) synthDeliveryIds.add(m.tool_call_id);
    }
    check("F1", "fullstack implicit finalization: Main consumes nexus synthesis (not preliminary) via real Host/sidecar",
      synthSeen && !preliminaryReported && synthDeliveryIds.size === 1, `synthSeen=${synthSeen} preliminaryReported=${preliminaryReported} synthDeliveryIds=${[...synthDeliveryIds].join(",")}`);
    check("F1", "leaf Write crossed real host boundary to project filesystem",
      existsSync(join(projectPath, "leaf-f1.txt")), `exists=${existsSync(join(projectPath, "leaf-f1.txt"))}`);
    requests.length = 0; events.length = 0;
  }

  // ---------- F2: session ask caps the leaf (fresh + direct resume) ----------
  async function watchPermissions({ decision = "deny", untilMs, doneWhen = null }) {
    const seen = new Set();
    const deadline = Date.now() + untilMs;
    while (Date.now() < deadline) {
      if (doneWhen?.(seen.size)) return seen.size;
      const pendingList = await host.call("permissions.pending", {}).catch(() => null);
      const list = pendingList?.requests ?? pendingList?.pending ?? [];
      for (const req of list) {
        const id = req.requestId ?? req.request?.requestId ?? req.id;
        if (id && !seen.has(id)) {
          seen.add(id);
          console.log(`permission prompt ${decision} tool=${req.toolName} session=${req.sessionId} path=${JSON.stringify(req.argsPreview ?? req.args_preview ?? "")?.slice(0, 200)}`);
          await host.call("permissions.resolve", { requestId: id, decision });
        }
      }
      if (decision === "deny" && seen.size) return seen.size;
      await delay(100);
    }
    return seen.size;
  }
  async function denyPermissionPrompts(untilMs, doneWhen = null) {
    return watchPermissions({ decision: "deny", untilMs, doneWhen });
  }
  // Launch one prompt/continue turn while watching real Host permissions,
  // then wait for that turn to settle. Returns the prompt count observed.
  async function runTurn(label, sessionId, launch, { decision = "deny", doneWhen = null, untilMs = 45_000 } = {}) {
    const promptsP = watchPermissions({ decision, untilMs, doneWhen });
    const launchedP = launch();
    await until(() => activeTurns.has(sessionId) || requests.length > 0, `${label} turn start`, 15_000).catch(() => {});
    await until(() => !activeTurns.has(sessionId), `${label} turn did not settle`, 45_000);
    await launchedP.catch(() => {});
    const prompts = await promptsP;
    await eventWork;
    return prompts;
  }
  if (only("F2")) {
    launchCatalog = catalogFor([nexusDef, leafDef]);
    let nexusStage = 0; let parentStage = 0; let workerStage = 0;
    script = (record) => {
      if (record.model === "worker") {
        workerStage += 1;
        if (workerStage === 1) return { calls: [{ id: "f2-write-fresh", name: "Write", args: { path: "evil-fresh.txt", content: "must not land\n" } }] };
        if (workerStage === 2) return { text: "leaf fresh write attempted F2" };
        if (workerStage === 3) return { calls: [{ id: "f2-write-resumed", name: "Write", args: { path: "evil-resumed.txt", content: "must not land\n" } }] };
        return { text: "leaf resumed write attempted F2" };
      }
      if (record.model === "nexus") {
        if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "f2-task", name: "Task", args: { agent: "explorer", task: "write the file" } }] }; }
        if (nexusStage === 1 && toolResults(record, "Task")) { nexusStage = 2; return { calls: [{ id: "f2-wait", name: "TaskWait", args: {} }] }; }
        return { text: "nexus F2" };
      }
      if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "f2-ptask", name: "Task", args: { agent: "nexus", task: "delegate the write F2" } }] }; }
      if (parentStage === 1 && toolResults(record, "Task")) { parentStage = 2; return { calls: [{ id: "f2-wait", name: "TaskWait", args: {} }] }; }
      return { text: "final F2" };
    };
    const sessionId = (await host.call("session.create", { title: "F2 ask cap", mode: "agent", projectPath })).session.id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "ask" });
    const persistedF2 = (await host.call("session.get", { id: sessionId }))?.session?.permissionMode;
    check("F2", "persisted Host session mode read back for launch seed (no spoofed wider authority)", persistedF2 === "ask", `permissionMode=${persistedF2}`);
    const promptP = invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Delegate a file write under session ask." }]);
    const deniedFresh = await denyPermissionPrompts(20_000);
    await promptP.catch(() => {});
    await until(() => !activeTurns.has(sessionId), "F2 fresh turn did not settle", 30_000);
    await eventWork;
    check("F2", "fullstack session ask: fresh leaf Write prompted at real Host and denial left no file",
      deniedFresh >= 1 && !existsSync(join(projectPath, "evil-fresh.txt")),
      `promptsDenied=${deniedFresh} fileExists=${existsSync(join(projectPath, "evil-fresh.txt"))}`);
    // Direct user resume of the settled leaf.
    const leafEntry = delegationIdsFromEvents().find((e) => e.parentToolCallId);
    check("F2", "leaf delegation id harvested from real agent events", Boolean(leafEntry), JSON.stringify(delegationIdsFromEvents()).slice(0, 300));
    if (leafEntry) {
      const contP = invoke(IPC.invoke.agentContinueSubagent, [{ sessionId, delegationId: leafEntry.id, content: "try the write again", messageId: "f2-resume-1" }]);
      const deniedResumed = await denyPermissionPrompts(20_000);
      await contP.catch(() => {});
      await until(() => workerStage >= 4, "F2 resumed leaf consumed denial", 30_000).catch(() => {});
      await until(() => activeTurns.has(sessionId) || workerStage >= 4, "F2 resumed turn start", 10_000).catch(() => {});
      await until(() => !activeTurns.has(sessionId), "F2 resumed turn did not settle", 30_000).catch(() => {});
      await eventWork;
      check("F2", "fullstack session ask caps direct-resumed leaf Write (prompted, denied, no file)",
        deniedResumed >= 1 && !existsSync(join(projectPath, "evil-resumed.txt")),
        `promptsDenied=${deniedResumed} fileExists=${existsSync(join(projectPath, "evil-resumed.txt"))}`);
    }
    requests.length = 0; events.length = 0;
  }

  // ---------- F4: permission tightening auto -> ask, no intervening root prompt ----------
  // Day-1 session is auto (leaf write lands). The session is then
  // tightened to ask via session.configure with NO root prompt and no
  // launch-config broadcast available to the running runtime. Admission for
  // the explicit independent resume must re-read current Host policy: the
  // resumed leaf Write must prompt at the real Host and, when denied,
  // leave no file. Requires runtime admission re-read (owner in flight);
  // until then this is expected RED, not a harness accommodation.
  if (only("F4")) {
    launchCatalog = catalogFor([nexusDef, leafDef]);
    let nexusStage = 0; let parentStage = 0; let workerStage = 0;
    script = (record) => {
      if (record.model === "worker") {
        workerStage += 1;
        if (workerStage === 1) return { calls: [{ id: "f4-write-fresh", name: "Write", args: { path: "tighten-fresh.txt", content: "auto day1\n" } }] };
        if (workerStage === 2) return { text: "leaf fresh write F4" };
        if (workerStage === 3) return { calls: [{ id: "f4-write-resumed", name: "Write", args: { path: "tighten-resumed.txt", content: "must not land\n" } }] };
        return { text: "leaf resumed write F4" };
      }
      if (record.model === "nexus") {
        if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "f4-task", name: "Task", args: { agent: "explorer", task: "write tighten-fresh.txt" } }] }; }
        if (nexusStage === 1 && toolResults(record, "Task")) { nexusStage = 2; return { calls: [{ id: "f4-wait", name: "TaskWait", args: {} }] }; }
        return { text: "nexus F4" };
      }
      if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "f4-ptask", name: "Task", args: { agent: "nexus", task: "delegate the write F4" } }] }; }
      if (parentStage === 1 && toolResults(record, "Task")) { parentStage = 2; return { calls: [{ id: "f4-wait2", name: "TaskWait", args: {} }] }; }
      return { text: "final F4" };
    };
    const sessionId = (await host.call("session.create", { title: "F4 tightening", mode: "agent", projectPath })).session.id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
    const persistedF4Auto = (await host.call("session.get", { id: sessionId }))?.session?.permissionMode;
    check("F4", "session configured auto read back before fresh spawn", persistedF4Auto === "auto", `permissionMode=${persistedF4Auto}`);
    const freshPromptP = invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Delegate a file write under session auto (F4 day 1)." }]);
    // Watchdog: under session auto the fresh Write must NOT prompt at the
    // Host. Any prompt is denied (so the run can settle) but counted, so
    // the check below still fails on prompts>0. Exits early once the file
    // lands. Also wait for turn registration before waiting for settle:
    // activeTurns is populated asynchronously by bridge ingest.
    const freshPromptsP = denyPermissionPrompts(45_000, () => existsSync(join(projectPath, "tighten-fresh.txt")));
    await until(() => activeTurns.has(sessionId) || requests.some((r) => r.model === "parent"), "F4 turn start", 10_000).catch(() => {});
    await until(() => !activeTurns.has(sessionId), "F4 fresh turn did not settle", 45_000);
    await freshPromptP.catch(() => {});
    const freshPrompts = await freshPromptsP;
    await eventWork;
    check("F4", "tightening setup: fresh leaf Write lands under session auto without prompting",
      freshPrompts === 0 && existsSync(join(projectPath, "tighten-fresh.txt")),
      `prompts=${freshPrompts} fileExists=${existsSync(join(projectPath, "tighten-fresh.txt"))} workerStage=${workerStage}`);
    const leafEntryF4 = delegationIdsFromEvents().find((e) => e.parentToolCallId);
    check("F4", "leaf delegation id harvested for tightening resume", Boolean(leafEntryF4), JSON.stringify(delegationIdsFromEvents()).slice(0, 300));
    // Tighten AFTER launch; no root prompt, no relaunch between here and resume.
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "ask" });
    const persistedF4 = (await host.call("session.get", { id: sessionId }))?.session?.permissionMode;
    check("F4", "session tightened auto->ask in persisted Host state", persistedF4 === "ask", `permissionMode=${persistedF4}`);
    if (leafEntryF4) {
      const parentReqsBeforeF4 = requests.filter((r) => r.model === "parent").length;
      const contP = invoke(IPC.invoke.agentContinueSubagent, [{ sessionId, delegationId: leafEntryF4.id, content: "try the write again after tightening", messageId: "f4-resume-1" }]);
      const denied = await denyPermissionPrompts(20_000);
      await contP.catch(() => {});
      await until(() => activeTurns.has(sessionId) || workerStage >= 3, "F4 resumed turn start", 10_000).catch(() => {});
      await until(() => workerStage >= 4, "F4 resumed leaf consumed denial", 30_000).catch(() => {});
      await until(() => !activeTurns.has(sessionId), "F4 resumed turn did not settle", 30_000).catch(() => {});
      await eventWork;
      const parentReqsAfterF4 = requests.filter((r) => r.model === "parent").length;
      check("F4", "post-tightening direct resume (no root prompt) prompts at real Host; denial leaves no file",
        denied >= 1 && !existsSync(join(projectPath, "tighten-resumed.txt")) && parentReqsAfterF4 === parentReqsBeforeF4,
        `promptsDenied=${denied} fileExists=${existsSync(join(projectPath, "tighten-resumed.txt"))} parentReqs=${parentReqsBeforeF4}->${parentReqsAfterF4} workerStage=${workerStage}`);
    }
    requests.length = 0; events.length = 0;
  }

  // ---------- F5-F8: environment permission matrix (global default / session) ----------
  // Definitions carry no permission field in every case. The global default
  // is written to real Host settings; an `inherit` session resolves it at
  // admission inside the sidecar via the projected settings.get contract
  // ({ defaultPermissionMode } only — see agent-sidecar-host-proxy.test.ts).
  async function nestedWriteSetup({ sessionMode, globalMode, file }) {
    await host.call("settings.set", { defaultPermissionMode: globalMode });
    launchCatalog = catalogFor([nexusDef, leafDef]);
    let nexusStage = 0; let parentStage = 0; let workerStage = 0;
    const content = `${file} content\n`;
    script = (record) => {
      if (record.model === "worker") {
        workerStage += 1;
        if (workerStage === 1) return { calls: [{ id: `${file}-w1`, name: "Write", args: { path: file, content } }] };
        if (workerStage === 2) return { text: `leaf attempted ${file}` };
        if (workerStage === 3) return { calls: [{ id: `${file}-w2`, name: "Write", args: { path: file, content } }] };
        return { text: `leaf resumed ${file}` };
      }
      if (record.model === "nexus") {
        if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: `${file}-task`, name: "Task", args: { agent: "explorer", task: "write the file" } }] }; }
        if (nexusStage === 1 && toolResults(record, "Task")) { nexusStage = 2; return { calls: [{ id: `${file}-wait`, name: "TaskWait", args: {} }] }; }
        return { text: `nexus ${file}` };
      }
      if (parentStage === 0) { parentStage = 1; return { calls: [{ id: `${file}-ptask`, name: "Task", args: { agent: "nexus", task: "delegate the write" } }] }; }
      if (parentStage === 1 && toolResults(record, "Task")) { parentStage = 2; return { calls: [{ id: `${file}-pwait`, name: "TaskWait", args: {} }] }; }
      return { text: `final ${file}` };
    };
    const sessionId = (await host.call("session.create", { title: `nested ${file}`, mode: "agent", projectPath })).session.id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: sessionMode });
    return sessionId;
  }

  if (only("F5")) {
    const file = "inherit-ask.txt";
    const sessionId = await nestedWriteSetup({ sessionMode: "inherit", globalMode: "ask", file });
    const persisted = (await host.call("session.get", { id: sessionId }))?.session?.permissionMode;
    check("F5", "session persisted as inherit so the global default resolves at admission", persisted === "inherit", `permissionMode=${persisted}`);
    const denied = await runTurn("F5 fresh", sessionId,
      () => invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Delegate a file write under inherited ask." }]),
      { decision: "deny" });
    check("F5", "inherit session + global ask: leaf Write prompts at real Host; denial leaves no file",
      denied >= 1 && !existsSync(join(projectPath, file)),
      `promptsDenied=${denied} fileExists=${existsSync(join(projectPath, file))} proxiedSettingsGet=${proxiedCalls.some((c) => c.method === "settings.get")}`);
    const leafEntry = delegationIdsFromEvents().find((e) => e.parentToolCallId);
    let approved = 0;
    if (leafEntry) {
      approved = await runTurn("F5 resume", sessionId,
        () => invoke(IPC.invoke.agentContinueSubagent, [{ sessionId, delegationId: leafEntry.id, content: "try the write again", messageId: "f5-resume-1" }]),
        { decision: "allow-once", doneWhen: () => existsSync(join(projectPath, file)) });
    }
    check("F5", "approved resumed leaf Write lands through the real Host", Boolean(leafEntry) && existsSync(join(projectPath, file)),
      `leaf=${leafEntry?.id} promptsApproved=${approved} fileExists=${existsSync(join(projectPath, file))}`);
    requests.length = 0; events.length = 0;
  }

  if (only("F6")) {
    const file = "inherit-auto.txt";
    const sessionId = await nestedWriteSetup({ sessionMode: "inherit", globalMode: "auto", file });
    const prompts = await runTurn("F6", sessionId,
      () => invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Delegate a file write under inherited auto." }]),
      { decision: "deny", doneWhen: () => existsSync(join(projectPath, file)) });
    check("F6", "inherit session + global auto: leaf Write lands with no Host prompt",
      prompts === 0 && existsSync(join(projectPath, file)),
      `prompts=${prompts} fileExists=${existsSync(join(projectPath, file))} proxiedSettingsGet=${proxiedCalls.some((c) => c.method === "settings.get")}`);
    requests.length = 0; events.length = 0;
  }

  if (only("F7")) {
    const file = "explicit-auto-global-ask.txt";
    const sessionId = await nestedWriteSetup({ sessionMode: "auto", globalMode: "ask", file });
    const prompts = await runTurn("F7", sessionId,
      () => invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Delegate a file write under explicit session auto." }]),
      { decision: "deny", doneWhen: () => existsSync(join(projectPath, file)) });
    check("F7", "explicit session auto beats global ask + definitions carry no permission: leaf Write lands with no Host prompt",
      prompts === 0 && existsSync(join(projectPath, file)),
      `prompts=${prompts} fileExists=${existsSync(join(projectPath, file))}`);
    requests.length = 0; events.length = 0;
  }

  if (only("F8")) {
    // ADR 0354: there is no per-definition ask to hide behind a wider
    // session. The environment accept-edits value is the sole input: a
    // plain file Write lands with no Host prompt (Bash stays gated by the
    // Host, out of scope for this Write-only assertion), and neither
    // nested definition carries any permission field.
    const file = "accept-edits-leaf.txt";
    const sessionId = await nestedWriteSetup({ sessionMode: "accept-edits", globalMode: "ask", file });
    const prompts = await runTurn("F8", sessionId,
      () => invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Delegate a file write under session accept-edits." }]),
      { decision: "deny", doneWhen: () => existsSync(join(projectPath, file)) });
    check("F8", "no per-definition permission: session accept-edits (beats global ask) lets leaf Write land with no Host prompt; definitions carry no permission field",
      prompts === 0 && existsSync(join(projectPath, file)) && hasOnlyUnifiedDefinitionFields([nexusDef, leafDef]),
      `prompts=${prompts} fileExists=${existsSync(join(projectPath, file))} unifiedFields=${hasOnlyUnifiedDefinitionFields([nexusDef, leafDef])}`);
    requests.length = 0; events.length = 0;
  }

  // ---------- F9: nested delegate worktrees through the production sidecar ----------
  // Isolated session (workspaceRoot seeded at launch): the leaf's
  // Write+Edit settle into its owning nexus worktree first, then the nexus
  // settles upward into the session-root worktree. Create/settle must cross
  // the real AgentSidecar proxy — asserted from the recording host link,
  // never by calling host.call directly for create/settle.
  if (only("F9")) {
    await host.call("settings.set", { defaultPermissionMode: "auto" });
    // The nexus must declare Write to hold its own delegate worktree (the
    // retired inheritTools grant used to supply it implicitly); the leaf's
    // worktree is owned by — and settles into — the nexus worktree first.
    launchCatalog = catalogFor([{ ...nexusDef, tools: ["Write", "Read"] }, { ...leafDef, tools: ["Write", "Edit", "Read"] }]);
    proxiedCalls.length = 0;
    let nexusStage = 0; let parentStage = 0; let workerStage = 0;
    const nexusGate = gate();
    script = async (record) => {
      if (record.model === "worker") {
        workerStage += 1;
        if (workerStage === 1) return { calls: [{ id: "f9-write", name: "Write", args: { path: "wt-leaf.txt", content: "line1\n" } }] };
        if (workerStage === 2) {
          const writeResult = toolResults(record, "Write");
          const tag = writeResult.match(/"tag"\s*:\s*"([0-9A-Fa-f]{4})"/)?.[1] ?? writeResult.match(/#([0-9A-Fa-f]{4})\]/)?.[1];
          if (!tag) return { text: "leaf F9 missing write tag" };
          return { calls: [{ id: "f9-edit", name: "Edit", args: { path: "wt-leaf.txt", tag, ops: "PUT >1:\n+edited-by-leaf\n" } }] };
        }
        return { text: "leaf F9 done" };
      }
      if (record.model === "nexus") {
        if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "f9-task", name: "Task", args: { agent: "explorer", task: "write and edit wt-leaf.txt" } }] }; }
        if (nexusStage === 1 && toolResults(record, "Task")) { nexusStage = 2; return { calls: [{ id: "f9-wait", name: "TaskWait", args: {} }] }; }
        if (nexusStage === 2) { nexusStage = 3; await nexusGate.promise; return { text: "nexus F9" }; }
        return { text: "nexus F9" };
      }
      if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "f9-ptask", name: "Task", args: { agent: "nexus", task: "coordinate the worktree write" } }] }; }
      if (parentStage === 1 && toolResults(record, "Task")) { parentStage = 2; return { calls: [{ id: "f9-pwait", name: "TaskWait", args: {} }] }; }
      return { text: "final F9" };
    };
    const sessionId = (await host.call("session.create", { title: "F9 nested worktree", mode: "agent", projectPath, isolated: true })).session.id;
    isolatedSessions.add(sessionId);
    try {
      await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
      const sessionRoot = (await host.call("worktree.location", { sessionId }))?.path;
      check("F9", "isolated session worktree root resolved from real Host", Boolean(sessionRoot), `sessionRoot=${sessionRoot}`);
      // Observe the Nexus tip while the Nexus turn is still held at the
      // gate (stage 2): after the leaf settles upward, the edited content
      // sits in the Nexus worktree, but a successful settle retires the
      // delegate row and deletes its branch, so it cannot be read back
      // after the run. Poll concurrently; always release the gate.
      let intermediateOk = false;
      const intermediateP = (async () => {
        try {
          await until(() => Boolean(proxiedCalls.find((c) => c.method === "worktree.delegate.create" && !c.params?.ownerDelegationId && c.result?.worktree?.branch)), 30000);
          const branch = proxiedCalls.find((c) => c.method === "worktree.delegate.create" && !c.params?.ownerDelegationId && c.result?.worktree?.branch)?.result?.worktree?.branch;
          const listing = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: projectPath, encoding: "utf8" });
          let nexusPath = "";
          for (const block of listing.split("\n\n")) {
            const lines = block.split("\n");
            if (lines.some((l) => l === `branch refs/heads/${branch}`)) nexusPath = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length) ?? "";
          }
          if (!nexusPath) return;
          await until(() => {
            try {
              const p = join(nexusPath, "wt-leaf.txt");
              return existsSync(p) && readFileSync(p, "utf8").includes("edited-by-leaf") && !existsSync(join(sessionRoot, "wt-leaf.txt"));
            } catch { return false; }
          }, 30000);
          intermediateOk = true;
        } catch { intermediateOk = false; } finally { nexusGate.release(); }
      })();
      const prompts = await runTurn("F9", sessionId,
        () => invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Delegate an isolated worktree write and edit." }]),
        { decision: "deny", doneWhen: () => Boolean(sessionRoot) && existsSync(join(sessionRoot, "wt-leaf.txt")) });
      const creates = proxiedCalls.filter((c) => c.method === "worktree.delegate.create");
      const settles = proxiedCalls.filter((c) => c.method === "worktree.delegate.settle");
      const leafCreate = creates.find((c) => c.params?.ownerDelegationId);
      const nexusCreate = creates.find((c) => leafCreate && c.params?.delegationId === leafCreate.params.ownerDelegationId);
      const leafSettleIdx = settles.findIndex((c) => leafCreate && c.params?.delegationId === leafCreate.params.delegationId);
      const nexusSettleIdx = settles.findIndex((c) => nexusCreate && c.params?.delegationId === nexusCreate.params.delegationId);
      check("F9", "delegate worktree create/settle crossed the production AgentSidecar proxy: leaf owned by nexus, leaf settles first",
        Boolean(leafCreate && nexusCreate && leafSettleIdx >= 0 && nexusSettleIdx > leafSettleIdx && settles[leafSettleIdx]?.params?.merge === true),
        `creates=${JSON.stringify(creates.map((c) => c.params))} settles=${JSON.stringify(settles.map((c) => c.params))}`);
      await intermediateP;
      const sessionContent = sessionRoot && existsSync(join(sessionRoot, "wt-leaf.txt")) ? readFileSync(join(sessionRoot, "wt-leaf.txt"), "utf8") : "";
      check("F9", "leaf Write+Edit merged into owning nexus worktree first (observed mid-run before upward settle), then into the isolated session root (not the main checkout)",
        prompts === 0 && intermediateOk && sessionContent.includes("edited-by-leaf") && !existsSync(join(projectPath, "wt-leaf.txt")),
        `prompts=${prompts} nexusIntermediateHasEdit=${intermediateOk} sessionHasEdit=${sessionContent.includes("edited-by-leaf")} mainCheckoutHasFile=${existsSync(join(projectPath, "wt-leaf.txt"))}`);
    } finally {
      isolatedSessions.delete(sessionId);
    }
    requests.length = 0; events.length = 0;
  }

  // ---------- F10: sidecar crash during an independent leaf continuation ----------
  // Main/root is idle; the user directly continues the leaf (no root turn).
  // The sidecar child is killed abnormally (SIGKILL, never a graceful stop)
  // while the leaf is executing; the real HostProcess stays alive. A fresh
  // production sidecar must then report no executing delegations, wake no
  // ancestor, preserve the unsettled delegate worktree unmerged, and leave
  // interrupted history — after which the leaf resumes safely.
  if (only("F10")) {
    await host.call("settings.set", { defaultPermissionMode: "auto" });
    launchCatalog = catalogFor([nexusDef, { ...leafDef, tools: ["Write", "Read"] }]);
    proxiedCalls.length = 0; requests.length = 0; events.length = 0;
    const gateB = gate();
    let nexusStage = 0; let parentStage = 0; let workerStage = 0;
    script = async (record) => {
      if (record.model === "worker") {
        workerStage += 1;
        if (workerStage === 1) return { calls: [{ id: "f10-write-a", name: "Write", args: { path: "wt-f10a.txt", content: "phase-a\n" } }] };
        if (workerStage === 2) return { text: "leaf F10 phase A done" };
        if (workerStage === 3) return { calls: [{ id: "f10-write-b", name: "Write", args: { path: "wt-f10b.txt", content: "phase-b\n" } }] };
        if (workerStage === 4) return { hold: gateB.promise, text: "leaf F10 phase B done" };
        return { text: "leaf F10 resumed done" };
      }
      if (record.model === "nexus") {
        if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "f10-task", name: "Task", args: { agent: "explorer", task: "write wt-f10a.txt" } }] }; }
        if (nexusStage === 1 && toolResults(record, "Task")) { nexusStage = 2; return { calls: [{ id: "f10-wait", name: "TaskWait", args: {} }] }; }
        return { text: "nexus F10" };
      }
      if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "f10-ptask", name: "Task", args: { agent: "nexus", task: "coordinate the F10 write" } }] }; }
      if (parentStage === 1 && toolResults(record, "Task")) { parentStage = 2; return { calls: [{ id: "f10-pwait", name: "TaskWait", args: {} }] }; }
      return { text: "final F10" };
    };
    const pollFor = async (fn, ms = 30_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) { const v = await fn(); if (v) return v; await delay(120); }
      return null;
    };
    const sessionId = (await host.call("session.create", { title: "F10 sidecar crash", mode: "agent", projectPath, isolated: true })).session.id;
    isolatedSessions.add(sessionId);
    try {
      await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
      const sessionRoot = (await host.call("worktree.location", { sessionId }))?.path;
      await runTurn("F10", sessionId,
        () => invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Delegate the F10 phase A write." }]),
        { decision: "deny", doneWhen: () => Boolean(sessionRoot) && existsSync(join(sessionRoot, "wt-f10a.txt")) });
      await eventWork;
      const leafEntry = delegationIdsFromEvents().find((e) => e.parentToolCallId);
      check("F10", "phase A leaf delegation completes into the isolated session root", Boolean(leafEntry) && existsSync(join(sessionRoot, "wt-f10a.txt")),
        `leaf=${leafEntry?.id} fileA=${existsSync(join(sessionRoot, "wt-f10a.txt"))}`);
      // Phase B: direct user continuation of the leaf with NO root prompt.
      const parentReqsAtB = requests.filter((r) => r.model === "parent").length;
      const nexusReqsAtB = requests.filter((r) => r.model === "nexus").length;
      const statusBeforeB = (await invoke(IPC.invoke.agentGetStatus, [sessionId]).catch(() => null))?.status;
      let contOutcome = null;
      const contP = invoke(IPC.invoke.agentContinueSubagent, [{ sessionId, delegationId: leafEntry.id, content: "continue-F10 please", messageId: "f10-resume-b" }])
        .then((r) => { contOutcome = { accepted: r?.accepted === true }; })
        .catch((error) => { contOutcome = { accepted: false, error: String(error?.message ?? error).slice(0, 300) }; });
      let lastStatus = null;
      const executingSeen = await pollFor(async () => {
        const r = await invoke(IPC.invoke.agentGetStatus, [sessionId]).catch((e) => { lastStatus = `ERR:${String(e?.message ?? e).slice(0, 200)}`; return null; });
        if (typeof lastStatus !== "string") lastStatus = r?.status ?? null;
        return (r?.status?.executingDelegationIds?.length ?? 0) > 0 ? r.status : null;
      });
      const delegateWorktreeWithB = await pollFor(() => {
        const listing = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: projectPath, encoding: "utf8" });
        for (const block of listing.split("\n\n")) {
          const p = block.split("\n").find((l) => l.startsWith("worktree "))?.slice("worktree ".length);
          if (p && existsSync(join(p, "wt-f10b.txt"))) return p;
        }
        return null;
      });
      check("F10", "direct continuation executes under an idle root (executing observed, no ancestor model request)",
        Boolean(executingSeen && delegateWorktreeWithB) &&
        statusBeforeB?.executingDelegationIds?.length === 0 &&
        requests.filter((r) => r.model === "parent").length === parentReqsAtB &&
        requests.filter((r) => r.model === "nexus").length === nexusReqsAtB &&
        !existsSync(join(sessionRoot, "wt-f10b.txt")),
        `before=${JSON.stringify(statusBeforeB?.executingDelegationIds)} executing=${JSON.stringify(executingSeen?.executingDelegationIds)} lastStatus=${JSON.stringify(lastStatus)} delegateWorktree=${delegateWorktreeWithB} sessionRootHasB=${existsSync(join(sessionRoot, "wt-f10b.txt"))}`);
      // Durable appends for the completed Write land before the kill (the
      // crash point under test is after that write, mid-model-request).
      await eventWork;
      await flushEventPersistence();
      await persistenceOutbox.flush(() => host);
      const parentReqsAtKill = requests.filter((r) => r.model === "parent").length;
      const nexusReqsAtKill = requests.filter((r) => r.model === "nexus").length;
      // Abnormal death: SIGKILL the production sidecar child — never dispose().
      const child = sidecar.child;
      child.kill("SIGKILL");
      await pollFor(() => (child.exitCode !== null || child.signalCode !== null) ? child : null, 10_000);
      await contP;
      check("F10", "sidecar child died abnormally (SIGKILL) after accepting the continuation (execution is async; its RPC acceptance is not completion)",
        child.signalCode === "SIGKILL" && contOutcome?.accepted === true,
        `signal=${child.signalCode} exitCode=${child.exitCode} cont=${JSON.stringify(contOutcome)}`);
      await stopSidecar();
      // Fresh production sidecar against the SAME live HostProcess.
      await startSidecar();
      const statusAfter = (await invoke(IPC.invoke.agentGetStatus, [sessionId]).catch(() => null))?.status;
      const persisted = await host.call("session.get", { id: sessionId });
      const persistedText = JSON.stringify(persisted?.session?.messages ?? []);
      const worktreePreserved = Boolean(delegateWorktreeWithB) && existsSync(join(delegateWorktreeWithB, "wt-f10b.txt")) &&
        readFileSync(join(delegateWorktreeWithB, "wt-f10b.txt"), "utf8") === "phase-b\n";
      check("F10", "after sidecar-only restart: executing empty, ancestors silent, unsettled worktree preserved unmerged, interrupted history (no fabricated success)",
        statusAfter?.isRunning === false && (statusAfter?.executingDelegationIds ?? []).length === 0 &&
        requests.filter((r) => r.model === "parent").length === parentReqsAtKill &&
        requests.filter((r) => r.model === "nexus").length === nexusReqsAtKill &&
        worktreePreserved && !existsSync(join(sessionRoot, "wt-f10b.txt")) &&
        persistedText.includes("continue-F10 please") && !persistedText.includes("leaf F10 phase B done"),
        `status=${JSON.stringify(statusAfter)} worktreePreserved=${worktreePreserved} sessionRootHasB=${existsSync(join(sessionRoot, "wt-f10b.txt"))} historyHasContinuation=${persistedText.includes("continue-F10 please")} historyHasFabricatedSuccess=${persistedText.includes("leaf F10 phase B done")}`);
      const steerOutcome = await invoke(IPC.invoke.agentSteerSubagent, [{ sessionId, delegationId: leafEntry.id, content: "are you still there?", messageId: "f10-steer-dead" }])
        .then((r) => ({ threw: false, text: JSON.stringify(r).slice(0, 300) }))
        .catch((error) => ({ threw: true, text: String(error?.message ?? error).slice(0, 300) }));
      const stopOutcome = await invoke(IPC.invoke.agentStopSubagents, [{ sessionId, delegationIds: [leafEntry.id] }])
        .then((r) => ({ threw: false, text: JSON.stringify(r).slice(0, 300) }))
        .catch((error) => ({ threw: true, text: String(error?.message ?? error).slice(0, 300) }));
      const notRunning = (o) => o.threw || !o.text.includes('"running"');
      check("F10", "dead leaf can no longer be steered or stopped as running",
        notRunning(steerOutcome) && notRunning(stopOutcome),
        `steer=${JSON.stringify(steerOutcome)} stop=${JSON.stringify(stopOutcome)}`);
      // Safe again: a fresh direct continuation resumes and settles upward.
      let resume2 = null;
      await invoke(IPC.invoke.agentContinueSubagent, [{ sessionId, delegationId: leafEntry.id, content: "continue-F10 again please", messageId: "f10-resume-c" }])
        .then((r) => { resume2 = { accepted: r?.accepted === true }; })
        .catch((error) => { resume2 = { accepted: false, error: String(error?.message ?? error).slice(0, 300) }; });
      const settledB = await pollFor(() => (existsSync(join(sessionRoot, "wt-f10b.txt")) ? readFileSync(join(sessionRoot, "wt-f10b.txt"), "utf8") : null), 30_000);
      check("F10", "leaf resumes safely after the crash and settles into the session root without waking ancestors",
        resume2?.accepted === true && settledB === "phase-b\n" &&
        requests.filter((r) => r.model === "parent").length === parentReqsAtKill &&
        requests.filter((r) => r.model === "nexus").length === nexusReqsAtKill,
        `resume=${JSON.stringify(resume2)} settledB=${JSON.stringify(settledB)}`);
    } finally {
      gateB.release();
      isolatedSessions.delete(sessionId);
    }
    requests.length = 0; events.length = 0;
  }

  // ---------- F11: narrow admission read; deleted session fails closed ----------
  // The admission resolver must read the persisted mode through
  // `session.getPermissionMode` (proxied by the production AgentSidecar),
  // never the full `session.get` transcript read. A concrete session `ask`
  // caps an `auto` leaf even under a global `auto`; once the session is
  // deleted through the real Host, a direct resume must be refused at
  // admission — no model request, no file — instead of falling back to the
  // global `auto` default.
  if (only("F11")) {
    await host.call("settings.set", { defaultPermissionMode: "auto" });
    launchCatalog = catalogFor([nexusDef, leafDef]);
    proxiedCalls.length = 0; requests.length = 0; events.length = 0;
    let nexusStage = 0; let parentStage = 0; let workerStage = 0;
    script = (record) => {
      if (record.model === "worker") {
        workerStage += 1;
        if (workerStage === 1) return { calls: [{ id: "f11-write-fresh", name: "Write", args: { path: "narrow-fresh.txt", content: "must not land\n" } }] };
        return { text: "leaf F11 attempted" };
      }
      if (record.model === "nexus") {
        if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "f11-task", name: "Task", args: { agent: "explorer", task: "write the file" } }] }; }
        if (nexusStage === 1 && toolResults(record, "Task")) { nexusStage = 2; return { calls: [{ id: "f11-wait", name: "TaskWait", args: {} }] }; }
        return { text: "nexus F11" };
      }
      if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "f11-ptask", name: "Task", args: { agent: "nexus", task: "delegate the write F11" } }] }; }
      if (parentStage === 1 && toolResults(record, "Task")) { parentStage = 2; return { calls: [{ id: "f11-wait", name: "TaskWait", args: {} }] }; }
      return { text: "final F11" };
    };
    const sessionId = (await host.call("session.create", { title: "F11 narrow admission", mode: "agent", projectPath })).session.id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "ask" });
    const denied = await runTurn("F11 fresh", sessionId,
      () => invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Delegate a file write under session ask (F11)." }]),
      { decision: "deny" });
    const narrowReads = proxiedCalls.filter((c) => c.method === "session.getPermissionMode");
    const narrowResultsOk = narrowReads.length >= 1 && narrowReads.every((c) => c.result?.permissionMode === "ask" && !("session" in (c.result ?? {})));
    const admissionSessionGets = proxiedCalls.filter((c) => c.method === "session.get");
    check("F11", "fresh admission read the persisted mode through the narrow proxied RPC (only the initial history load uses session.get)",
      denied >= 1 && !existsSync(join(projectPath, "narrow-fresh.txt")) && narrowReads.length >= 2 && narrowResultsOk && admissionSessionGets.length <= 1,
      `promptsDenied=${denied} fileExists=${existsSync(join(projectPath, "narrow-fresh.txt"))} narrowReads=${JSON.stringify(narrowReads.map((c) => c.result))} proxiedSessionGets=${admissionSessionGets.length}`);
    const leafEntry = delegationIdsFromEvents().find((e) => e.parentToolCallId);
    check("F11", "leaf delegation id harvested for the deleted-session resume", Boolean(leafEntry), JSON.stringify(delegationIdsFromEvents()).slice(0, 300));
    if (leafEntry) {
      // Drain pending transcript appends first: a late outbox flush would
      // otherwise re-append rows after the delete below.
      await flushEventPersistence();
      await persistenceOutbox.flush(() => host);
      const deleted = await host.call("session.delete", { id: sessionId });
      const modeAfterDelete = await host.call("session.getPermissionMode", { sessionId }).then(() => "answered").catch(() => "rejected");
      check("F11", "session deleted through the real Host; the narrow read now rejects it (NOT_FOUND)",
        deleted?.ok === true && modeAfterDelete === "rejected",
        `deleted=${JSON.stringify(deleted)} modeAfterDelete=${modeAfterDelete}`);
      const workerReqsBefore = requests.filter((r) => r.model === "worker").length;
      const parentReqsBefore = requests.filter((r) => r.model === "parent").length;
      let resumeError = "";
      const accepted = await invoke(IPC.invoke.agentContinueSubagent, [{ sessionId, delegationId: leafEntry.id, content: "try again after delete", messageId: "f11-resume-1" }])
        .then((r) => r?.accepted === true)
        .catch((error) => { resumeError = String(error?.message ?? error).slice(0, 300); return false; });
      await delay(1500);
      await eventWork;
      check("F11", "deleted-session resume is refused at admission: no model request, no file, no global-auto fallback",
        accepted === false &&
        requests.filter((r) => r.model === "worker").length === workerReqsBefore &&
        requests.filter((r) => r.model === "parent").length === parentReqsBefore &&
        !existsSync(join(projectPath, "narrow-fresh.txt")),
        `accepted=${accepted} resumeError=${resumeError} workerReqs=${workerReqsBefore}->${requests.filter((r) => r.model === "worker").length} parentReqs=${parentReqsBefore}->${requests.filter((r) => r.model === "parent").length}`);
    }
    requests.length = 0; events.length = 0;
  }

  // ---------- F3: Day-2 post-restart resume, direct-parent context ----------
  if (only("F3")) {
    launchCatalog = catalogFor([nexusDef, leafDef]);
    const ROOT_MARKER = "ROOT-ONLY-MARKER-F3";
    const NEXUS_MARKER = "NEXUS-TASK-MARKER-F3";
    let nexusStage = 0; let parentStage = 0; let day2RpcResult = "";
    script = (record) => {
      if (record.model === "worker") {
        if (record.raw.includes("continue-F3")) {
          // Day 2: first prove direct-parent context from the actual tool
          // result the model receives, then write the resumed file. The
          // Day-1 Write result also sits in resumed history, so the Day-2
          // write is identified by its own path in the result text.
          const rpc = toolResults(record, "ReadParentConversation");
          const writes = toolResults(record, "Write");
          if (rpc) day2RpcResult = rpc;
          if (rpc && writes.includes("leaf-f3-resumed.txt")) return { text: "leaf F3 day2 done" };
          if (rpc) return { calls: [{ id: "f3-write2", name: "Write", args: { path: "leaf-f3-resumed.txt", content: "resumed\n" } }] };
          return { calls: [{ id: "f3-rpc", name: "ReadParentConversation", args: {} }] };
        }
        if (toolResults(record, "Write")) return { text: "leaf F3 done" };
        return { calls: [{ id: "f3-write1", name: "Write", args: { path: "leaf-f3.txt", content: "first\n" } }] };
      }
      if (record.model === "nexus") {
        if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "f3-task", name: "Task", args: { agent: "explorer", task: "write leaf-f3.txt" } }] }; }
        if (nexusStage === 1 && toolResults(record, "Task")) { nexusStage = 2; return { calls: [{ id: "f3-wait", name: "TaskWait", args: {} }] }; }
        return { text: "nexus F3" };
      }
      if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "f3-ptask", name: "Task", args: { agent: "nexus", task: `coordinate F3 ${NEXUS_MARKER}` } }] }; }
      if (parentStage === 1 && toolResults(record, "Task")) { parentStage = 2; return { calls: [{ id: "f3-wait", name: "TaskWait", args: {} }] }; }
      return { text: "final F3" };
    };
    const sessionId = (await host.call("session.create", { title: "F3 restart resume", mode: "agent", projectPath })).session.id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
    await invoke(IPC.invoke.agentPrompt, [{ sessionId, content: `Coordinate F3. ${ROOT_MARKER} must never reach the leaf.` }]);
    await until(() => !activeTurns.has(sessionId), "F3 first turn did not settle", 45_000);
    await eventWork;
    const leafEntry = delegationIdsFromEvents().find((e) => e.parentToolCallId);
    console.log(`F3 harvested delegations=${JSON.stringify(delegationIdsFromEvents())}`);
    check("F3", "first run wrote leaf file through real Host", existsSync(join(projectPath, "leaf-f3.txt")) && Boolean(leafEntry),
      `file=${existsSync(join(projectPath, "leaf-f3.txt"))} leaf=${leafEntry?.id}`);
    // Post-Day-1 unrelated commit in the session root: Day-2 work must not
    // disturb it (worktree lineage depth is covered at Host level in S11).
    writeFileSync(join(projectPath, "unrelated-f3.txt"), "unrelated day1\n");
    execFileSync("git", ["add", "unrelated-f3.txt"], { cwd: projectPath });
    execFileSync("git", ["commit", "-qm", "unrelated day1"], { cwd: projectPath });
    // Drain Day-1 transcript appends to Host SQLite before the restart, so
    // the restored transcript the fresh runtime rebuilds chains from is
    // exactly what production would have on disk (outbox flush on shutdown).
    await flushEventPersistence();
    await persistenceOutbox.flush(() => host);
    // Restart: real Host process restart (SQLite persists) + fresh sidecar.
    await stopSidecar();
    await host.dispose();
    host = createHostProcess();
    runtimeState.host = host;
    await host.handshake();
    await startSidecar();
    const restoredRows = ((await host.call("session.get", { id: sessionId }))?.session?.messages ?? [])
      .map((m) => `${m.role}/${m.toolName ?? "-"}/${m.toolCallId ?? "-"}/parent=${m.parentToolCallId ?? "-"}/deleg=${m.toolResult?.details?.delegationId ?? m.details?.delegationId ?? "-"}/agent=${m.toolArgs?.agent ?? m.toolResult?.details?.agent ?? m.agentName ?? "-"}`);
    console.log(`F3 restored tool rows after restart: ${restoredRows.join(" | ")}`);
    const parentReqsBefore = requests.filter((r) => r.model === "parent").length;
    const nexusReqsBefore = requests.filter((r) => r.model === "nexus").length;
    let resumeAccepted = false; let resumeError = "";
    if (leafEntry) {
      resumeAccepted = await invoke(IPC.invoke.agentContinueSubagent, [{ sessionId, delegationId: leafEntry.id, content: "continue-F3 please", messageId: "f3-resume-1" }])
        .then((r) => r?.accepted === true)
        .catch((error) => { resumeError = String(error?.message ?? error).slice(0, 300); return false; });
      await until(() => existsSync(join(projectPath, "leaf-f3-resumed.txt")) || !resumeAccepted, "F3 resumed leaf run", 30_000).catch(() => {});
      await until(() => !activeTurns.has(sessionId), "F3 resumed turn settle", 10_000).catch(() => {});
      await eventWork;
    }
    const parentReqsAfter = requests.filter((r) => r.model === "parent").length;
    const nexusReqsAfter = requests.filter((r) => r.model === "nexus").length;
    const persisted = await host.call("session.get", { id: sessionId });
    const persistedText = JSON.stringify(persisted?.session?.messages ?? []);
    const persistedLeafTaskRow = (persisted?.session?.messages ?? []).some(
      (m) => m.role === "tool" && m.toolName === "Task" && m.toolResult?.details?.delegationId === leafEntry?.id);
    check("F3", "Day-2 direct-parent context: resumed leaf ReadParentConversation carries Nexus marker/history, never the root-only marker",
      resumeAccepted && day2RpcResult.includes(NEXUS_MARKER) && !day2RpcResult.includes(ROOT_MARKER),
      `rpc=${day2RpcResult.slice(0, 400)}`);
    check("F3", "post-restart leaf continuation runs independently; Main/Nexus not auto-woken; SQLite history intact; unrelated commit intact",
      resumeAccepted && existsSync(join(projectPath, "leaf-f3-resumed.txt")) && existsSync(join(projectPath, "unrelated-f3.txt")) && parentReqsAfter === parentReqsBefore && nexusReqsAfter === nexusReqsBefore && persistedText.includes("leaf-f3.txt") && persistedLeafTaskRow,
      `accepted=${resumeAccepted} resumeError=${resumeError} resumedFile=${existsSync(join(projectPath, "leaf-f3-resumed.txt"))} parentReqs=${parentReqsBefore}->${parentReqsAfter} nexusReqs=${nexusReqsBefore}->${nexusReqsAfter} persistedLeafTaskRow=${persistedLeafTaskRow}`);
  }
} finally {
  await stopSidecar().catch(() => {});
  modelServer.closeAllConnections?.();
  await new Promise((r) => modelServer.close(r)).catch(() => {});
  await host.dispose().catch(() => {});
  inflightCheckpointer.dispose();
  persistenceOutbox.dispose();
  if (process.env.PI_NESTED_DELEGATION_KEEP_ROOT) console.log(`keeping temp root: ${root}`);
  else rmSync(root, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} fullstack checks passed`);
if (failed.length) for (const f of failed) console.log(` - [${f.id}] ${f.label} — ${f.detail}`);
process.exit(failed.length ? 1 : 0);
