#!/usr/bin/env node
/**
 * Fullstack nested-delegation E2E (ADR 0353) — evidence Level 2.
 *
 * Real Rust host-core (NDJSON/SQLite) -> real agent sidecar -> real
 * DesktopAgentRuntime -> loopback scripted model. Production Main IPC
 * registration (`registerAgentIpc`) and the AgentHost bridge are the real
 * modules (same wiring seam as scripts/e2e-send-now-subagents.mjs); only
 * the model transport and launch configuration are fixtures. Data is a
 * throwaway HOME/data/git project. No Electron window, no user's app, no
 * real provider/paid API, no verify:ui:*.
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
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { randomUUID } from "node:crypto";
import { IPC, PROTOCOL_VERSION } from "../packages/shared/dist/index.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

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
const host = new Host(hostBinary, dataDir, { env });
// The fixture Host predates the production HostProcess surface the real
// PersistenceOutbox drives: it checks isAvailable() before appending.
// Bridge that one predicate onto the fixture's own liveness fields.
host.isAvailable = () => Boolean(host.child && !host.exited);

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
let child = null; let lines = null; let sidecar = null; let stderr = "";
const pending = new Map();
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
function send(message) { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); }
function rpc(method, params) {
  if (method === "agent.prompt" || method === "agent.continueSubagent") {
    console.log(`siderpc ${method} sessionId=${params?.sessionId} sessionPermissionScope=${params?.sessionPermissionScope ?? params?.permissionMode} delegationId=${params?.delegationId}`);
  }
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Timeout: ${method}\n${stderr}`)); }, 30_000);
    pending.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
}
async function startSidecar() {
  child = spawn(process.execPath, [fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url))], { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-8000); });
  lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method === "host.proxy") {
      if (message.params?.method === "tools.execute") {
        const tp = message.params.params ?? {};
        console.log(`hostreq tools.execute sessionId=${tp.sessionId} permissionScope=${tp.permissionScope} tool=${tp.toolName} delegationId=${tp.delegationId} toolCallId=${tp.toolCallId}`);
      }
      void host.call(message.params.method, message.params.params).then(
        (result) => send({ id: message.id, result }),
        (error) => send({ id: message.id, error: { code: -32000, message: error.message, data: { errorCode: error.errorCode } } }),
      );
    } else if (message.id != null) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id); clearTimeout(entry.timer);
      message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result);
    } else if (message.method === "agent.event") {
      eventWork = eventWork.then(() => ingest(message.params)).catch((error) => { eventError = error; changed(); });
    }
  });
  sidecar = { call: rpc, setProjectInstructionRoot() {}, clearProjectInstructionRoot() {}, clearVendorAuthBindings() {} };
}
async function stopSidecar() {
  for (const entry of pending.values()) { clearTimeout(entry.timer); entry.reject(new Error("sidecar stopped")); }
  pending.clear();
  lines?.close();
  if (child && child.exitCode === null) {
    const exited = new Promise((r) => child.once("exit", r));
    child.kill();
    await Promise.race([exited, delay(3_000)]);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
  child = null; sidecar = null;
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
  runtimeState: { host },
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

// Launch fixture: exact audit conditions live here — Nexus permission
// omitted (inherit), leaf permission explicitly "auto".
let launchDefs = [];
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
  await host.start(PROTOCOL_VERSION);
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
      console.log(`launch seed session=${id} persistedMode=${persistedMode} -> ${sessionPermissionScope}`);
      return { providerId: "fixture", modelId: "parent", projectPath,
        sidecarParams: { sessionId: id, mode: "agent", ...(sessionPermissionScope ? { sessionPermissionScope } : {}), provider: providerFor("parent"), projectPath, thinkingLevel: "off",
          commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
          subagentProviders: { "fixture/nexus": providerFor("nexus"), "fixture/worker": providerFor("worker") },
          subagents: launchDefs } };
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

  // Test assembly only: mimics a user-defined global delegating subagent
  // (isolated fixture, `canDelegate: true`) injected via launchDefs. The only
  // shipped builtin subagent is `general`; there is no shipped nexus/main.
  const nexusDef = { name: "nexus", description: "Coordinates leaves", tools: [], inheritTools: true,
    canDelegate: true, prompt: "Delegate and synthesize.", source: "user",
    model: { providerId: "fixture", modelId: "nexus" } }; // permission omitted on purpose
  const leafDef = { name: "explorer", description: "Writes findings", tools: ["Write", "Read"],
    permission: "auto", prompt: "Do the leaf task.", source: "user",
    model: { providerId: "fixture", modelId: "worker" } };

  // ---------- F1: implicit finalization across real Host boundary ----------
  if (only("F1")) {
    launchDefs = [nexusDef, { ...leafDef, permission: undefined }];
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

  // ---------- F2: session ask caps leaf auto (fresh + direct resume) ----------
  async function denyPermissionPrompts(untilMs, doneWhen = null) {
    const seen = new Set();
    const deadline = Date.now() + untilMs;
    while (Date.now() < deadline) {
      if (doneWhen?.()) return seen.size;
      const pendingList = await host.call("permissions.pending", {}).catch(() => null);
      const list = pendingList?.requests ?? pendingList?.pending ?? [];
      for (const req of list) {
        const id = req.requestId ?? req.request?.requestId ?? req.id;
        if (id && !seen.has(id)) {
          seen.add(id);
          console.log(`permission prompt denied tool=${req.toolName} session=${req.sessionId} path=${JSON.stringify(req.argsPreview ?? req.args_preview ?? "")?.slice(0, 200)}`);
          await host.call("permissions.resolve", { requestId: id, decision: "deny" });
        }
      }
      if (seen.size) return seen.size;
      await delay(100);
    }
    return seen.size;
  }
  if (only("F2")) {
    launchDefs = [nexusDef, leafDef]; // nexus permission omitted, leaf explicit auto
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
      check("F2", "fullstack session ask caps direct-resumed leaf auto Write (prompted, denied, no file)",
        deniedResumed >= 1 && !existsSync(join(projectPath, "evil-resumed.txt")),
        `promptsDenied=${deniedResumed} fileExists=${existsSync(join(projectPath, "evil-resumed.txt"))}`);
    }
    requests.length = 0; events.length = 0;
  }

  // ---------- F4: permission tightening auto -> ask, no intervening root prompt ----------
  // Day-1 session is auto (leaf auto write lands). The session is then
  // tightened to ask via session.configure with NO root prompt and no
  // launch-config broadcast available to the running runtime. Admission for
  // the explicit independent resume must re-read current Host policy: the
  // resumed leaf auto Write must prompt at the real Host and, when denied,
  // leave no file. Requires runtime admission re-read (owner in flight);
  // until then this is expected RED, not a harness accommodation.
  if (only("F4")) {
    launchDefs = [nexusDef, leafDef]; // leaf explicit auto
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
    check("F4", "tightening setup: fresh leaf auto Write lands under session auto without prompting",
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

  // ---------- F3: Day-2 post-restart resume, direct-parent context ----------
  if (only("F3")) {
    launchDefs = [nexusDef, { ...leafDef, permission: undefined }];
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
    await host.restart(PROTOCOL_VERSION);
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
  await host.stop().catch(() => {});
  inflightCheckpointer.dispose();
  persistenceOutbox.dispose();
  rmSync(root, { recursive: true, force: true });
}

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} fullstack checks passed`);
if (failed.length) for (const f of failed) console.log(` - [${f.id}] ${f.label} — ${f.detail}`);
process.exit(failed.length ? 1 : 0);
