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
import { IPC, degradedAgentCatalog } from "../packages/shared/dist/index.js";
import { AgentSidecar, HostProcess, fetchAgentCatalog } from "../packages/host-runtime/dist/index.js";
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
// Renderer transcript libs (real source through the same ts hooks): F17
// replays the captured live envelopes through the production live-merge and
// projection functions instead of trusting the Host overlay alone.
const { projectMessageEnd: f17ProjectMessageEnd, tagProjectedMessageAnnouncement: f17Tag,
  upsertLiveSessionMessage: f17Upsert, beginLiveToolExecution: f17Begin,
  completeLiveToolMessage: f17Complete, mergeLiveSessionMessages: f17Merge } =
  await import("../apps/desktop/src/lib/session-transcript.ts");
const { getTranscriptProjection: f17Projection } = await import("../apps/desktop/src/lib/transcript-projection.ts");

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
// The one recording link: the sidecar's host proxy and (in host-catalog
// mode) the launch catalog fetch both cross it, so a scenario can inject
// a counted `agents.catalog` failure at this seam — the same HostRpc the
// production launch resolver fetches through — without touching product
// code. Armed failures are consumed exactly once per count.
let catalogFailuresArmed = 0;
const recordingLink = {
  call: async (method, params) => {
    if (method === "agents.catalog" && catalogFailuresArmed > 0) {
      catalogFailuresArmed -= 1;
      proxiedCalls.push({ method, params, result: null, injectedFailure: true });
      throw Object.assign(new Error("injected agents.catalog failure (harness intercept)"), { errorCode: "AGENT_CATALOG_INJECTED_FAILURE" });
    }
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
async function startSidecar() {
  sidecar = new AgentSidecar({
    launch: {
      command: process.execPath,
      args: [fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url))],
      env,
    },
    onStderr: (text) => { stderr = (stderr + text).slice(-8000); },
  });
  sidecar.setHost(recordingLink);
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
// Host-catalog mode (F13/F14 only): the launch catalog is fetched fresh
// from the real Host on every launch through the recording link — the
// production session-launch seam (`agentCatalogForProject`, fetched fresh
// per launch) mirrored here — instead of the fixture `launchCatalog`.
// A fetch failure degrades exactly as production does
// (`resolveAgainstCatalog`: the shared degraded catalog), logged here and
// never written to the transcript. Default off: every other scenario
// keeps the fixture catalog untouched.
let catalogFromHost = false;
let lastResolvedCatalog = null;
let catalogFetchFailures = 0;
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
      let catalog = launchCatalog;
      if (catalogFromHost) {
        try {
          catalog = await fetchAgentCatalog(recordingLink, projectPath);
        } catch (error) {
          catalogFetchFailures += 1;
          console.log(`launch seed session=${id} agent catalog unreadable; using degraded builtin catalog: ${String(error?.message ?? error)}`);
          catalog = degradedAgentCatalog();
        }
        lastResolvedCatalog = catalog;
      }
      return { providerId: "fixture", modelId: "parent", projectPath, ...(workspaceRoot ? { workspaceRoot } : {}),
        sidecarParams: { sessionId: id, ...(sessionPermissionScope ? { sessionPermissionScope } : {}), ...(workspaceRoot ? { workspaceRoot } : {}), provider: providerFor("parent"), projectPath, thinkingLevel: "off",
          commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
          subagentProviders: { "fixture/nexus": providerFor("nexus"), "fixture/worker": providerFor("worker"), "fixture/inspector": providerFor("inspector"), "fixture/lead": providerFor("lead"),
            "fixture/l1": providerFor("l1"), "fixture/l2": providerFor("l2"), "fixture/l3": providerFor("l3"), "fixture/l4": providerFor("l4") },
          ...runtimeAgentFields(catalog) } };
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

  // ---------- F17: nested Task row keeps its direct owner (live vs persisted) ----------
  // Regression: root -> Nexus -> Inspector. The settlement/refresh
  // `message_end(tool)` for the nested Task row (and its persisted copy)
  // must retain the direct owner (Nexus's Task call). On the unfixed build
  // the refresh row arrives parentless, the live merge replaces the
  // attributed running row with it, and the Inspector Task leaks to the
  // top level next to the root Task. Assertions stay separate for live
  // replay, persisted Host rows, the durable/live merge, and a real Host
  // restart -- never the Host overlay alone.
  if (only("F17")) {
    const inspectorDef = { id: "inspector", name: "Inspector", description: "Inspects as the nested leaf", tools: ["Write", "Read"],
      prompt: "Inspect and report.", scope: "global", model: { providerId: "fixture", modelId: "inspector" } };
    launchCatalog = fixtureAgentCatalog([nexusDef, inspectorDef], { nexus: "default", inspector: "nexus" });
    let parentStage17 = 0; let nexusStage17 = 0;
    script = (record) => {
      if (record.model === "inspector") return { text: "INSPECTOR-REPORT-F17" };
      if (record.model === "nexus") {
        if (nexusStage17 === 0) { nexusStage17 = 1; return { calls: [{ id: "f17-ntask", name: "Task", args: { agent: "inspector", task: "inspect F17" } }] }; }
        if (nexusStage17 === 1 && toolResults(record, "Task")) { nexusStage17 = 2; return { calls: [{ id: "f17-nwait", name: "TaskWait", args: {} }] }; }
        return { text: "synthesis NEXUS-SYNTH-F17" };
      }
      if (parentStage17 === 0) { parentStage17 = 1; return { calls: [{ id: "f17-ptask", name: "Task", args: { agent: "nexus", task: "coordinate F17" } }] }; }
      if (parentStage17 === 1 && toolResults(record, "Task")) { parentStage17 = 2; return { calls: [{ id: "f17-pwait", name: "TaskWait", args: {} }] }; }
      return { text: "final F17" };
    };
    const sessionId17 = (await host.call("session.create", { title: "F17 nested owner", mode: "agent", projectPath })).session.id;
    await host.call("session.configure", { id: sessionId17, mode: "agent", permissionMode: "auto" });
    await invoke(IPC.invoke.agentPrompt, [{ sessionId: sessionId17, content: "Coordinate F17 nested inspection." }]);
    await until(() => !activeTurns.has(sessionId17), "F17 turn did not settle", 45_000);
    await eventWork;
    await flushEventPersistence();
    await persistenceOutbox.flush(() => host);
    await eventWork;

    // Execution-identity chain (main unchanged; model wire ids stay
    // original): derive both Task execution ids from their tool_start
    // envelopes by params+lineage, never from model-visible ids. Every
    // Task start in this session is enumerated, so a nested start that
    // lands top-level or under another parent fails here instead of
    // hiding behind a correct-parent filter.
    const f17Starts17 = events.filter((e) => e.sessionId === sessionId17 && e.event?.type === "tool_start" && e.event?.toolName === "Task");
    const f17RootStarts17 = f17Starts17.filter((e) => e.event.args?.agent === "nexus" && e.event.args?.task === "coordinate F17");
    const rootExec17 = f17RootStarts17.length === 1 ? f17RootStarts17[0].event.toolCallId : null;
    const f17NestedStarts17 = f17Starts17.filter((e) => e.event.args?.agent === "inspector" && e.event.args?.task === "inspect F17");
    const nestedExec17 = f17NestedStarts17.length === 1 ? f17NestedStarts17[0].event.toolCallId : null;
    const f17ChainOk17 = Boolean(rootExec17 && nestedExec17) && rootExec17 !== nestedExec17
      && f17Starts17.length === 2 && f17RootStarts17.length === 1
      && f17RootStarts17[0].parentToolCallId == null && !f17RootStarts17[0].agentName
      && f17NestedStarts17.length === 1 && f17NestedStarts17[0].parentToolCallId === rootExec17
      && f17NestedStarts17[0].agentName === "Nexus";

    // Live state: replay this session's real envelopes through the
    // production renderer merge/projection entry points (events-slice order).
    const liveRows17 = (() => {
      let rows = []; const starts = new Map();
      for (const envelope of events.filter((e) => e.sessionId === sessionId17)) {
        const event = envelope.event; if (!event?.type) continue;
        if (event.type === "message_start") {
          rows = f17Upsert(rows, f17Tag(event.message, envelope));
        } else if (event.type === "message_end") {
          rows = f17ProjectMessageEnd(rows, { ...event, message: f17Tag(event.message, envelope) });
        } else if (event.type === "tool_start") {
          starts.set(event.toolCallId, { createdAt: new Date(envelope.ts).toISOString(), toolName: event.toolName, args: event.args,
            ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
            ...(envelope.agentName ? { agentName: envelope.agentName } : {}) });
          rows = f17Begin(rows, { id: event.toolCallId, role: "tool", content: "", createdAt: new Date(envelope.ts).toISOString(),
            toolCallId: event.toolCallId, toolName: event.toolName, toolArgs: event.args, toolStatus: "running", status: "streaming",
            ...(envelope.parentToolCallId ? { parentToolCallId: envelope.parentToolCallId } : {}),
            ...(envelope.agentName ? { agentName: envelope.agentName } : {}) });
        } else if (event.type === "tool_end") {
          const started = starts.get(event.toolCallId); starts.delete(event.toolCallId);
          rows = f17Complete(rows, { id: event.toolCallId, role: "tool",
            content: typeof event.result === "string" ? event.result : JSON.stringify(event.result, null, 2),
            createdAt: started?.createdAt ?? new Date(envelope.ts).toISOString(), toolCallId: event.toolCallId,
            ...(started?.toolName ? { toolName: started.toolName } : {}), ...(started ? { toolArgs: started.args } : {}),
            ...(started?.parentToolCallId ? { parentToolCallId: started.parentToolCallId } : {}),
            ...(started?.agentName ? { agentName: started.agentName } : {}),
            toolCompletedAt: new Date(envelope.ts).toISOString(), toolStatus: event.isError ? "error" : "success",
            toolResult: event.result, status: "complete", isError: event.isError });
        }
      }
      return rows;
    })();

    const f17CallIdOf = (m) => m.toolCallId ?? m.id;
    const f17Topology = (rows) => {
      // Row-level enumeration first: EVERY Task tool row, whatever its
      // parent — a nested row leaked top-level or to another owner
      // inflates taskRows/topTasks here instead of being filtered away.
      const taskRows = (rows ?? []).filter((m) => m.role === "tool" && m.toolName === "Task");
      const topTasks = []; const nested = []; let rootDelegateChildren = [];
      for (const entry of f17Projection(rows).entries) {
        if (entry.kind !== "assistant-turn") continue;
        for (const part of entry.parts) {
          if (part.kind !== "activity") continue;
          for (const item of part.items) {
            if (item.kind !== "tool" || item.message.toolName !== "Task") continue;
            const call = f17CallIdOf(item.message);
            if (!item.message.parentToolCallId) topTasks.push(call);
            if (call === rootExec17) {
              rootDelegateChildren = (item.delegate?.items ?? []).map((c) => c.message);
              for (const child of rootDelegateChildren) {
                if (f17CallIdOf(child) === nestedExec17) nested.push(child);
              }
            }
          }
        }
      }
      const nestedRows = taskRows.filter((m) => f17CallIdOf(m) !== rootExec17);
      return { taskRows, topTasks, nested, nestedRows, rootDelegateChildren };
    };
    const f17TopologyOk = (topo) => {
      const n = topo.nestedRows[0];
      return f17ChainOk17 && topo.taskRows.length === 2
        && topo.topTasks.length === 1 && topo.topTasks[0] === rootExec17
        && topo.nestedRows.length === 1 && topo.nested.length === 1
        && f17CallIdOf(topo.nested[0]) === nestedExec17 && f17CallIdOf(n) === nestedExec17
        && n.parentToolCallId === rootExec17 && n.toolArgs?.agent === "inspector" && n.toolArgs?.task === "inspect F17"
        && Boolean(n?.createdAt) && Boolean(n?.toolCompletedAt) && Date.parse(n.toolCompletedAt) >= Date.parse(n.createdAt);
    };
    const f17Detail = (topo) => `top=${topo.topTasks.join(",")} nested=${topo.nestedRows.map((m) => `${m.id}:parent=${m.parentToolCallId ?? "-"}:${m.toolArgs?.task ?? "-"}:${m.createdAt ?? "-"}->${m.toolCompletedAt ?? "-"} delegChildren=${topo.rootDelegateChildren.map(f17CallIdOf).join(",")}`).join(",")}`;

    const refresh17 = events.filter((e) => e.sessionId === sessionId17 && e.event?.type === "message_end"
      && e.event.message?.role === "tool" && e.event.message?.toolName === "Task");
    const refreshNested17 = refresh17.filter((e) => e.event.message.toolArgs?.task === "inspect F17" || f17CallIdOf(e.event.message) === nestedExec17);
    const refreshRoot17 = refresh17.filter((e) => e.event.message.toolArgs?.task === "coordinate F17");
    const refreshOwner17 = refreshNested17.length > 0
      && refreshNested17.every((e) => f17CallIdOf(e.event.message) === nestedExec17
        && (e.event.message.parentToolCallId ?? e.parentToolCallId) === rootExec17
        && e.event.message.toolArgs?.agent === "inspector");
    const refreshRootOk17 = refreshRoot17.length > 0
      && refreshRoot17.every((e) => f17CallIdOf(e.event.message) === rootExec17 && !e.event.message.parentToolCallId && !e.parentToolCallId);
    const refreshPartition17 = refresh17.length === refreshNested17.length + refreshRoot17.length;
    const liveTopo17 = f17Topology(liveRows17);
    check("F17", "live: nested settlement refresh retains direct owner; only the root Task is top-level and the single nested row carries start/end",
      refreshOwner17 && refreshRootOk17 && refreshPartition17 && f17TopologyOk(liveTopo17),
      `refresh=${refresh17.length} nested=${refreshNested17.length}:${refreshNested17.map((e) => e.event.message.parentToolCallId ?? e.parentToolCallId ?? "-").join(",")} root=${refreshRoot17.length} rootExec=${rootExec17} nestedExec=${nestedExec17} ${f17Detail(liveTopo17)}`);

    const persisted17 = ((await host.call("session.get", { id: sessionId17 }))?.session?.messages ?? []);
    const persistedNested17 = persisted17.filter((m) => m.role === "tool" && m.toolName === "Task" && f17CallIdOf(m) === nestedExec17);
    const persistedTopo17 = f17Topology(persisted17);
    // `session.get` is the Host API view (post-overlay merge), kept distinct
    // from the raw transcript file asserted just below. The delegation
    // summary's own startedAt/completedAt are a second clock pair, distinct
    // from the tool row's createdAt/toolCompletedAt (they can differ by
    // milliseconds); both pairs must be present and ordered.
    const details17 = persistedNested17[0]?.toolResult?.details ?? {};
    check("F17", "persisted (session.get): exactly one nested Task row with direct owner, tool start/end, and delegation startedAt/completedAt; projection shows only the root Task on top",
      persistedNested17.length === 1 && persistedNested17[0].parentToolCallId === rootExec17
        && persistedNested17[0].toolArgs?.agent === "inspector" && persistedNested17[0].toolArgs?.task === "inspect F17"
        && Boolean(persistedNested17[0].createdAt) && Boolean(persistedNested17[0].toolCompletedAt)
        && Date.parse(persistedNested17[0].toolCompletedAt) >= Date.parse(persistedNested17[0].createdAt)
        && Number.isFinite(details17.startedAt) && Number.isFinite(details17.completedAt)
        && details17.completedAt >= details17.startedAt
        && f17TopologyOk(persistedTopo17),
      `rows=${persistedNested17.map((m) => `${m.id}:parent=${m.parentToolCallId ?? "-"}:${m.createdAt ?? "-"}->${m.toolCompletedAt ?? "-"} details=${details17.startedAt ?? "-"}->${details17.completedAt ?? "-"}`).join(",")} ${f17Detail(persistedTopo17)}`);
    // Raw storage: the transcript file line itself must carry the direct
    // owner in meta (not merely in the merged session.get view).
    const rawLines17 = readFileSync(join(dataDir, "sessions", `${sessionId17}.jsonl`), "utf8").split("\n").filter(Boolean)
      .map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
    const rawTask17 = rawLines17.filter((m) => (m.toolName ?? m.message?.toolName) === "Task");
    const rawNested17 = rawTask17.filter((m) => m.id === nestedExec17 || (m.toolArgs?.task ?? m.message?.toolArgs?.track) === "inspect F17");
    check("F17", "raw transcript file: stored nested Task line meta carries the direct owner (pre-overlay)",
      f17ChainOk17 && rawNested17.length >= 1
        && rawNested17.every((m) => m.id === nestedExec17 && m.meta?.parentToolCallId === rootExec17)
        && rawTask17.every((m) => m.id === rootExec17 || m.id === nestedExec17),
      `rawTask=${rawTask17.map((m) => m.id).join(",")} rawMeta=${JSON.stringify(rawNested17.map((m) => m.meta ?? null))}`);

    const mergedTopo17 = f17Topology(f17Merge(persisted17, liveRows17));
    // Real Host restart: persisted rows reloaded from SQLite must project identically.
    await stopSidecar();
    await host.dispose();
    host = createHostProcess();
    runtimeState.host = host;
    await host.handshake();
    await startSidecar();
    const persistedAfterRestart17 = ((await host.call("session.get", { id: sessionId17 }))?.session?.messages ?? []);
    const restartTopo17 = f17Topology(persistedAfterRestart17);
    check("F17", "merged live+durable and post-restart reload both keep only the root Task on top with the single timed nested row",
      f17TopologyOk(mergedTopo17) && f17TopologyOk(restartTopo17),
      `merged ${f17Detail(mergedTopo17)} | restarted ${f17Detail(restartTopo17)}`);
    // Recovery round through the formal path: a fresh prompt on the
    // restarted Host/sidecar rebuilds the root model request from
    // persisted history. The nested Task call/result and the leaf's
    // private report belong to Nexus's context, never the root's; the
    // legitimate superior report (Nexus synthesis via the root TaskWait
    // result) must survive.
    const requestsBeforeRound2_17 = requests.length;
    await invoke(IPC.invoke.agentPrompt, [{ sessionId: sessionId17, content: "Round2 after restart: confirm state." }]);
    await until(() => !activeTurns.has(sessionId17), "F17 recovery turn did not settle", 45_000);
    await eventWork;
    const round2Reqs17 = requests.slice(requestsBeforeRound2_17).filter((r) => r.model === "parent");
    const round2HasNested17 = round2Reqs17.some((r) => (r.messages ?? []).some((m) =>
      (m.tool_calls ?? []).some((c) => c.id === "f17-ntask" || c.id === nestedExec17)
      || (m.role === "tool" && (m.tool_call_id === "f17-ntask" || m.tool_call_id === nestedExec17))));
    const round2HasLeafText17 = round2Reqs17.some((r) => r.raw.includes("INSPECTOR-REPORT-F17"));
    const round2HasSynth17 = round2Reqs17.some((r) => r.raw.includes("NEXUS-SYNTH-F17"));
    check("F17", "post-restart recovery: root model request excludes nested Task call/result and leaf private text, retains Nexus synthesis",
      round2Reqs17.length >= 1 && !round2HasNested17 && !round2HasLeafText17 && round2HasSynth17,
      `round2ParentReqs=${round2Reqs17.length} nested=${round2HasNested17} leafText=${round2HasLeafText17} synth=${round2HasSynth17}`);
    requests.length = 0; events.length = 0;
  }

  // Root dispatches two nexus instances in parallel (distinct root Task ids,
  // cf. F15). Each nexus issues its nested Task with the SAME model-visible
  // id, and each inspector issues its ordinary Host Write with the SAME
  // model-visible id (different paths/contents). Cross-run reuse is legal;
  // reuse inside one agent is never introduced. Per branch the harness
  // verifies: root/nested task params, nested direct parent, delegation ids,
  // the branch's own successful Write (proxied result, live event, persisted
  // row), the Task started receipt (delegationId) vs the TaskWait inspector
  // report under their original ids — and that no nested id/inspector text
  // reaches any root request while both syntheses survive restart. RED on
  // the pre-fix dist (see the scenario doc evidence note).
  if (only("F18")) {
    const inspectorDef18 = { id: "inspector", name: "Inspector", description: "Inspects as the nested leaf", tools: ["Write", "Read"],
      prompt: "Inspect and report.", scope: "global", model: { providerId: "fixture", modelId: "inspector" } };
    launchCatalog = fixtureAgentCatalog([nexusDef, inspectorDef18], { nexus: "default", inspector: "nexus" });
    proxiedCalls.length = 0; requests.length = 0; events.length = 0;
    const gate18 = gate();
    const nexusStage18 = { A: 0, B: 0 };
    let parentStage18 = 0;
    const branchOf18 = (text) => (String(text ?? "").includes("-A-") ? "A" : String(text ?? "").includes("-B-") ? "B" : "?");
    script = async (record) => {
      if (record.model === "inspector") {
        const branch = branchOf18(record.raw.includes("inspect-A-F18") ? "inspect-A-F18" : record.raw.includes("inspect-B-F18") ? "inspect-B-F18" : "");
        if (!toolResults(record, "Write")) {
          await gate18.promise;
          return { calls: [{ id: "f18-write", name: "Write", args: { path: `f18-${branch.toLowerCase()}.txt`, content: `from-${branch}-F18\n` } }] };
        }
        return { text: `INSPECTOR-${branch}-F18 done` };
      }
      if (record.model === "nexus") {
        const branch = branchOf18(record.raw.includes("coordinate-A-F18") ? "coordinate-A-F18" : "coordinate-B-F18");
        const stage = nexusStage18[branch];
        if (stage === 0) { nexusStage18[branch] = 1; return { calls: [{ id: "f18-ntask", name: "Task", args: { agent: "inspector", task: `inspect-${branch}-F18` } }] }; }
        if (stage === 1 && toolResults(record, "Task")) { nexusStage18[branch] = 2; return { calls: [{ id: "f18-nwait", name: "TaskWait", args: {} }] }; }
        if (stage === 2 && toolResults(record, "TaskWait")) return { text: `SYNTH-${branch}-F18` };
        return { text: `PRELIM-${branch}-F18` };
      }
      if (parentStage18 === 0) { parentStage18 = 1; return { calls: [
        { id: "f18-ptask-a", name: "Task", args: { agent: "nexus", task: "coordinate-A-F18" } },
        { id: "f18-ptask-b", name: "Task", args: { agent: "nexus", task: "coordinate-B-F18" } }] }; }
      if (parentStage18 === 1 && toolResults(record, "Task")) { parentStage18 = 2; return { calls: [{ id: "f18-pwait", name: "TaskWait", args: {} }] }; }
      return { text: "final F18" };
    };
    const sessionId18 = (await host.call("session.create", { title: "F18 cross-run same ids", mode: "agent", projectPath })).session.id;
    await host.call("session.configure", { id: sessionId18, mode: "agent", permissionMode: "auto" });
    const prompt18 = invoke(IPC.invoke.agentPrompt, [{ sessionId: sessionId18, content: "Run both F18 branches in parallel." }]).catch(() => {});
    const bothInspectors18 = await (async () => {
      const deadline = Date.now() + 45_000;
      while (Date.now() < deadline) {
        if (requests.filter((r) => r.model === "inspector").length >= 2) return true;
        await delay(120);
      }
      return false;
    })();
    gate18.release();
    await prompt18;
    await until(() => !activeTurns.has(sessionId18), "F18 turn did not settle", 45_000).catch(() => {});
    await eventWork;
    await flushEventPersistence();
    await persistenceOutbox.flush(() => host);
    await eventWork;

    const f18CallId = (m) => m.toolCallId ?? m.id;
    const f18DelegationId = (m) => m.toolResult?.details?.delegationId ?? m.details?.delegationId;
    const f18TaskText = (m) => m.toolArgs?.task ?? "";
    // One branch predicate reused for live-persisted and post-restart rows:
    // root task param, nested task param + direct parent (root internal id),
    // distinct delegation ids, and the branch's own successful Write row
    // (parent = nested internal id, exact path/content, no error, tag/path
    // success payload — never mere non-emptiness).
    const f18Err = (x) => x?.errorCode ?? x?.error_code ?? x?.result?.errorCode ?? x?.result?.error_code ?? x?.toolResult?.errorCode;
    const f18WriteSuccess = (value, branch) => {
      const t = typeof value === "string" ? value : JSON.stringify(value ?? "");
      return /"tag"\s*:\s*"[0-9A-Fa-f]{4}"/.test(t) && t.includes(`f18-${branch.toLowerCase()}.txt`) && !t.includes("\"error\"");
    };
    const f18Branches = (rows) => {
      const tasks = (rows ?? []).filter((m) => m.role === "tool" && m.toolName === "Task");
      const roots = tasks.filter((m) => !m.parentToolCallId);
      const nested = tasks.filter((m) => m.parentToolCallId);
      const by = {};
      for (const b of ["A", "B"]) {
        const root = roots.find((m) => f18TaskText(m) === `coordinate-${b}-F18`);
        const nestedRow = nested.find((m) => root && m.parentToolCallId === f18CallId(root) && f18TaskText(m) === `inspect-${b}-F18`);
        const writes = (rows ?? []).filter((m) => m.role === "tool" && m.toolName === "Write"
          && nestedRow && m.parentToolCallId === f18CallId(nestedRow)
          && String(m.toolArgs?.path ?? "").endsWith(`f18-${b.toLowerCase()}.txt`)
          && m.toolArgs?.content === `from-${b}-F18\n` && m.isError !== true && m.toolStatus !== "error"
          && !f18Err(m) && f18WriteSuccess(m.toolResult ?? m.content, b));
        by[b] = { root, nestedRow, writes };
      }
      return { tasks, roots, nested, by, rootInternal: roots.map(f18CallId), nestedInternal: nested.map(f18CallId),
        rootDelegations: roots.map(f18DelegationId), nestedDelegations: nested.map(f18DelegationId) };
    };
    const f18BranchesOk = (topo) => topo.roots.length === 2 && topo.nested.length === 2
      && new Set(topo.rootInternal).size === 2 && new Set(topo.nestedInternal).size === 2
      && topo.rootDelegations.every(Boolean) && new Set(topo.rootDelegations).size === 2
      && topo.nestedDelegations.every(Boolean) && new Set(topo.nestedDelegations).size === 2
      && topo.rootDelegations.every((d) => !topo.nestedDelegations.includes(d))
      && ["A", "B"].every((b) => topo.by[b].root && topo.by[b].nestedRow && topo.by[b].writes.length === 1);
    const f18Detail = (topo) => ["A", "B"].map((b) => { const x = topo.by[b];
      return `${b}:root=${f18CallId(x.root ?? {})}:${f18TaskText(x.root ?? {})}:${f18DelegationId(x.root ?? {}) ?? "-"} nested=${f18CallId(x.nestedRow ?? {})}:parent=${x.nestedRow?.parentToolCallId ?? "-"}:${f18TaskText(x.nestedRow ?? {})}:${f18DelegationId(x.nestedRow ?? {}) ?? "-"} writes=${x.writes.map((w) => `${f18CallId(w)}:parent=${w.parentToolCallId}`).join(",")}`; }).join(" | ");
    // Root Task rows keep their original execution id (f18-ptask-a/b) and
    // never carry providerToolCallId; only subagent rows (nested Task, Write)
    // mint a new execution id and retain the provider id top-level. Rows
    // inspected here are settled/completion snapshots, so this also proves
    // the initial fields survive settlement. All six execution ids distinct.
    const f18ProviderOk = (topo) => ["A", "B"].every((b) => {
      const x = topo.by[b]; const w = x.writes?.[0];
      return Boolean(w) && f18CallId(x.root) === `f18-ptask-${b.toLowerCase()}`
        && x.root?.providerToolCallId === undefined
        && x.nestedRow?.providerToolCallId === "f18-ntask" && w.providerToolCallId === "f18-write"
        && f18CallId(x.nestedRow) !== x.nestedRow.providerToolCallId
        && f18CallId(w) !== w.providerToolCallId;
    }) && new Set(["A", "B"].flatMap((b) => [f18CallId(topo.by[b].root ?? {}), f18CallId(topo.by[b].nestedRow ?? {}), f18CallId(topo.by[b].writes?.[0] ?? {})])).size === 6;

    // Tool effect + proxied arguments (real Host boundary): success is the
    // Host result itself (ok, no errorCode, tag/path payload), not a call.
    const writes18 = proxiedCalls.filter((c) => c.method === "tools.execute" && c.params?.toolName === "Write");
    const writeOk18 = (branch) => writes18.filter((c) => String(c.params?.args?.path ?? "").endsWith(`f18-${branch.toLowerCase()}.txt`)
      && c.params?.args?.content === `from-${branch}-F18\n`)
      .some((c) => c.result?.ok === true && !f18Err(c.result) && f18WriteSuccess(c.result?.content ?? c.result, branch));
    const file18 = (branch) => {
      const p = join(projectPath, `f18-${branch.toLowerCase()}.txt`);
      return existsSync(p) ? readFileSync(p, "utf8") : null;
    };
    check("F18", "both inspector Writes proxied-ok (no errorCode) and land with exact per-branch contents",
      bothInspectors18 && writes18.length === 2 && writeOk18("A") && writeOk18("B")
        && file18("A") === "from-A-F18\n" && file18("B") === "from-B-F18\n",
      `bothGated=${bothInspectors18} proxiedWrites=${writes18.map((c) => `${c.params?.args?.path}:ok=${c.result?.ok}:err=${f18Err(c.result) ?? "-"}:${JSON.stringify(c.params?.args?.content)}`).join(",")} files=${JSON.stringify([file18("A"), file18("B")])}`);

    const persisted18 = ((await host.call("session.get", { id: sessionId18 }))?.session?.messages ?? []);
    const topo18 = f18Branches(persisted18);
    const liveNestedEnds18 = new Set(events.filter((e) => e.sessionId === sessionId18 && e.event?.type === "tool_end"
      && topo18.nestedInternal.includes(e.event.toolCallId)).map((e) => e.event.toolCallId));
    const liveWriteOk18 = ["A", "B"].every((b) => { const n = topo18.by[b].nestedRow;
      return n && events.some((e) => e.sessionId === sessionId18 && e.event?.type === "tool_end"
        && e.parentToolCallId === f18CallId(n) && e.event.isError !== true && f18WriteSuccess(e.event.result, b)); });
    check("F18", "live+persisted per branch: root/nested task params, nested direct parent=root internal id, distinct delegation ids, own successful Write row (parent=nested internal id)",
      f18BranchesOk(topo18) && liveNestedEnds18.size === 2 && liveWriteOk18,
      `liveNestedEnds=${[...liveNestedEnds18].join(",")} liveWriteOk=${liveWriteOk18} ${f18Detail(topo18)}`);

    // Real Host restart: rows reload from SQLite; same per-branch predicate
    // plus identical internal ids/delegation ids to pre-restart.
    await stopSidecar();
    await host.dispose();
    host = createHostProcess();
    runtimeState.host = host;
    await host.handshake();
    await startSidecar();
    const persistedAfter18 = ((await host.call("session.get", { id: sessionId18 }))?.session?.messages ?? []);
    const topoAfter18 = f18Branches(persistedAfter18);
    check("F18", "post-restart persisted per branch: same task params/parents/delegation ids/Write rows, internal+delegation ids identical to pre-restart, root execution ids preserved with no providerToolCallId, subagent provider ids retained verbatim with new distinct execution ids (six all distinct) in settled snapshots",
      f18BranchesOk(topoAfter18) && f18ProviderOk(topoAfter18)
        && ["A", "B"].every((b) => f18CallId(topoAfter18.by[b].root) === f18CallId(topo18.by[b].root)
        && f18CallId(topoAfter18.by[b].nestedRow) === f18CallId(topo18.by[b].nestedRow)
        && f18CallId(topoAfter18.by[b].writes[0]) === f18CallId(topo18.by[b].writes[0])
        && f18DelegationId(topoAfter18.by[b].root) === f18DelegationId(topo18.by[b].root)
        && f18DelegationId(topoAfter18.by[b].nestedRow) === f18DelegationId(topo18.by[b].nestedRow)),
      f18Detail(topoAfter18));

    // Separate the two nexus receipts: the Task result is the started
    // receipt carrying that branch's delegationId; only the TaskWait
    // result carries the inspector report. Verify each under the ORIGINAL
    // model-visible id, per branch (never the cross-branch text).
    const f18MsgText = (m) => (typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? ""));
    const f18CallArgs = (c) => { try { return JSON.parse(c.function?.arguments ?? c.arguments ?? "{}"); } catch { return {}; } };
    const f18HasCall = (r, id, name, argsOk) => (r.messages ?? []).some((m) => (m.tool_calls ?? []).some((c) => c.id === id
      && (c.function?.name ?? c.name) === name && argsOk(f18CallArgs(c))));
    const f18ResultText = (r, id) => (r.messages ?? []).filter((m) => m.role === "tool" && m.tool_call_id === id).map(f18MsgText).join("\n");
    const nexusTaskOk18 = (branch) => { const d = f18DelegationId(topo18.by[branch].nestedRow ?? {});
      return Boolean(d) && requests.some((r) => r.model === "nexus" && r.raw.includes(`coordinate-${branch}-F18`)
        && f18HasCall(r, "f18-ntask", "Task", (a) => a.task === `inspect-${branch}-F18`)
        && f18ResultText(r, "f18-ntask").includes(`Delegation ${d} started:`)
        && !f18ResultText(r, "f18-ntask").includes("INSPECTOR-")); };
    const nexusWaitOk18 = (branch) => requests.some((r) => r.model === "nexus" && r.raw.includes(`coordinate-${branch}-F18`)
      && f18HasCall(r, "f18-nwait", "TaskWait", () => true)
      && f18ResultText(r, "f18-nwait").includes(`INSPECTOR-${branch}-F18`)
      && !f18ResultText(r, "f18-nwait").includes(`INSPECTOR-${branch === "A" ? "B" : "A"}-F18`));
    const inspectorOk18 = (branch) => requests.some((r) => r.model === "inspector" && r.raw.includes(`inspect-${branch}-F18`)
      && f18HasCall(r, "f18-write", "Write", (a) => String(a.path ?? "").endsWith(`f18-${branch.toLowerCase()}.txt`) && a.content === `from-${branch}-F18\n`)
      && f18WriteSuccess(f18ResultText(r, "f18-write"), branch)
      && !f18ResultText(r, "f18-write").includes(`from-${branch === "A" ? "B" : "A"}-F18`));
    check("F18", "next requests per branch: Task started receipt (branch delegationId) under f18-ntask, TaskWait report under f18-nwait, inspector Write success under f18-write",
      nexusTaskOk18("A") && nexusTaskOk18("B") && nexusWaitOk18("A") && nexusWaitOk18("B") && inspectorOk18("A") && inspectorOk18("B"),
      `nexusTaskA=${nexusTaskOk18("A")} nexusTaskB=${nexusTaskOk18("B")} nexusWaitA=${nexusWaitOk18("A")} nexusWaitB=${nexusWaitOk18("B")} inspectorA=${inspectorOk18("A")} inspectorB=${inspectorOk18("B")}`);

    // Recovery round on the restarted Host/sidecar: root history stays clean.
    const parentReqsBefore18 = requests.filter((r) => r.model === "parent").length;
    script = () => ({ text: "final F18 round2" });
    await invoke(IPC.invoke.agentPrompt, [{ sessionId: sessionId18, content: "Round2 after restart: confirm state." }]);
    await until(() => !activeTurns.has(sessionId18), "F18 recovery turn did not settle", 45_000).catch(() => {});
    await eventWork;
    const parentReqs18 = requests.filter((r) => r.model === "parent");
    const nestedExec18 = ["A", "B"].flatMap((b) => [f18CallId(topoAfter18.by[b].nestedRow ?? {}), f18CallId(topoAfter18.by[b].writes?.[0] ?? {})]).filter(Boolean);
    const rootLeak18 = parentReqs18.some((r) => (r.messages ?? []).some((m) => (m.tool_calls ?? []).some((c) => c.id === "f18-ntask" || nestedExec18.includes(c.id))
      || (m.role === "tool" && (m.tool_call_id === "f18-ntask" || nestedExec18.includes(m.tool_call_id))))
      || r.raw.includes("INSPECTOR-A-F18") || r.raw.includes("INSPECTOR-B-F18")
      || r.raw.includes("inspect-A-F18") || r.raw.includes("inspect-B-F18")
      || nestedExec18.some((id) => r.raw.includes(id)));
    check("F18", "root model requests (phase 1 + post-restart round 2) contain no nested Task provider/execution id/call/result and no inspector text, retain both nexus syntheses",
      parentReqs18.length > parentReqsBefore18 && !rootLeak18
        && parentReqs18.some((r) => r.raw.includes("SYNTH-A-F18")) && parentReqs18.some((r) => r.raw.includes("SYNTH-B-F18")),
      `parentReqs=${parentReqsBefore18}->${parentReqs18.length} rootLeak=${rootLeak18} synthA=${parentReqs18.some((r) => r.raw.includes("SYNTH-A-F18"))} synthB=${parentReqs18.some((r) => r.raw.includes("SYNTH-B-F18"))}`);
    // Real direct resume of the settled branch-A inspector: its first
    // request replays that branch's own Write under the ORIGINAL
    // provider id f18-write (never an execution-id substitute), with
    // branch-A args/result and no branch-B call/result/args.
    const resumeA18 = topoAfter18.by.A;
    const resumeReqsBefore18 = requests.filter((r) => r.model === "inspector").length;
    script = (record) => (record.model === "inspector" ? { text: "INSPECTOR-A-F18 resumed" } : { text: "final F18 resume" });
    const resumeAccepted18 = await invoke(IPC.invoke.agentContinueSubagent, [{ sessionId: sessionId18,
      delegationId: f18DelegationId(resumeA18.nestedRow), content: "continue branch A F18", messageId: "f18-resume-a" }])
      .then((r) => r?.accepted === true).catch(() => false);
    await until(() => requests.filter((r) => r.model === "inspector").length > resumeReqsBefore18, "F18 inspector resume request did not arrive", 45_000).catch(() => {});
    await until(() => !activeTurns.has(sessionId18), "F18 resume turn did not settle", 45_000).catch(() => {});
    await eventWork;
    const resumeFirst18 = requests.filter((r) => r.model === "inspector").at(resumeReqsBefore18);
    const resumeExec18 = [f18CallId(resumeA18.nestedRow ?? {}), f18CallId(resumeA18.writes?.[0] ?? {}),
      f18CallId(topoAfter18.by.B.nestedRow ?? {}), f18CallId(topoAfter18.by.B.writes?.[0] ?? {})].filter(Boolean);
    const resumeWireExecLeak18 = Boolean(resumeFirst18) && (resumeFirst18.messages ?? []).some((m) => (m.tool_calls ?? []).some((c) => resumeExec18.includes(c.id)) || (m.role === "tool" && resumeExec18.includes(m.tool_call_id)));
    const resumeOk18 = Boolean(resumeFirst18) && resumeAccepted18 && !resumeWireExecLeak18
      && (resumeFirst18.messages ?? []).some((m) => (m.tool_calls ?? []).some((c) => c.id === "f18-write"
        && (c.function?.name ?? c.name) === "Write" && f18CallArgs(c).path === "f18-a.txt" && f18CallArgs(c).content === "from-A-F18\n"))
      && f18WriteSuccess(f18ResultText(resumeFirst18, "f18-write"), "A")
      && !resumeFirst18.raw.includes("f18-b.txt") && !resumeFirst18.raw.includes("from-B-F18")
      && !resumeExec18.some((id) => resumeFirst18.raw.includes(id));
    check("F18", "direct resume of settled branch-A inspector: first request replays own Write call+result under original f18-write with branch-A args, no branch-B/execution-id substitute",
      resumeOk18, `accepted=${resumeAccepted18} first=${resumeFirst18?.index} hasWrite=${Boolean(resumeFirst18) && f18HasCall(resumeFirst18, "f18-write", "Write", (a) => a.path === "f18-a.txt")} execLeak=${resumeFirst18 ? resumeExec18.some((id) => resumeFirst18.raw.includes(id)) : "n/a"}`);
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

  // ---------- F12: five-edge writable chain, leaf-to-root settle order ----------
  // root -> L1 -> L2 -> L3 -> L4 -> leaf through the real Host -> Sidecar ->
  // Runtime chain (create/settle only ever cross the production AgentSidecar
  // proxy; asserted from the recording link). Every layer writes its own
  // file in its own delegate worktree after its child settles into it.
  // Settlement must be strictly monotonic leaf -> root (generalizing F9's
  // two-level order assertion), the isolated session root must end with
  // all five files, and the main checkout must stay clean.
  if (only("F12")) {
    await host.call("settings.set", { defaultPermissionMode: "auto" });
    const layerDef = (n) => ({ id: `l${n}`, name: `L${n}`, description: `Layer ${n} coordinator`,
      tools: ["Write", "Read"], prompt: `Coordinate layer ${n} and write your file.`, scope: "global",
      model: { providerId: "fixture", modelId: `l${n}` } });
    launchCatalog = fixtureAgentCatalog(
      [layerDef(1), layerDef(2), layerDef(3), layerDef(4), { ...leafDef, tools: ["Write", "Read"] }],
      { l1: "default", l2: "l1", l3: "l2", l4: "l3", explorer: "l4" });
    proxiedCalls.length = 0; requests.length = 0; events.length = 0;
    const layerStage = {};
    let parentStage = 0; let workerStage = 0;
    const childOf = (n) => (n < 4 ? `l${n + 1}` : "explorer");
    script = (record) => {
      if (record.model === "worker") {
        workerStage += 1;
        if (workerStage === 1) return { calls: [{ id: "f12-leaf-write", name: "Write", args: { path: "wt-leaf-f12.txt", content: "leaf f12\n" } }] };
        return { text: "LEAF-F12 done" };
      }
      const layerMatch = /^l([1-4])$/.exec(record.model ?? "");
      if (layerMatch) {
        const n = Number(layerMatch[1]);
        const s = layerStage[n] ?? 0;
        if (s === 0) { layerStage[n] = 1; return { calls: [{ id: `f12-l${n}-task`, name: "Task", args: { agent: childOf(n), task: `coordinate layer ${n + 1}` } }] }; }
        if (s === 1 && toolResults(record, "Task")) { layerStage[n] = 2; return { calls: [{ id: `f12-l${n}-write`, name: "Write", args: { path: `wt-l${n}-f12.txt`, content: `layer ${n}\n` } }] }; }
        if (s === 2 && toolResults(record, "Write")) { layerStage[n] = 3; return { text: `L${n}-F12 done` }; }
        return { text: s >= 3 ? `L${n}-F12 done` : `PRELIM-L${n}-F12` };
      }
      if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "f12-ptask", name: "Task", args: { agent: "l1", task: "coordinate the five-layer chain" } }] }; }
      if (parentStage === 1 && toolResults(record, "Task")) { parentStage = 2; return { calls: [{ id: "f12-pwait", name: "TaskWait", args: {} }] }; }
      return { text: "final F12" };
    };
    const sessionId = (await host.call("session.create", { title: "F12 five-layer chain", mode: "agent", projectPath, isolated: true })).session.id;
    isolatedSessions.add(sessionId);
    try {
      await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
      const sessionRoot = (await host.call("worktree.location", { sessionId }))?.path;
      const expectedFiles = ["wt-l1-f12.txt", "wt-l2-f12.txt", "wt-l3-f12.txt", "wt-l4-f12.txt", "wt-leaf-f12.txt"];
      const prompts = await runTurn("F12", sessionId,
        () => invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Delegate the five-layer worktree chain." }]),
        { decision: "deny", doneWhen: () => Boolean(sessionRoot) && expectedFiles.every((f) => existsSync(join(sessionRoot, f))) });
      const creates = proxiedCalls.filter((c) => c.method === "worktree.delegate.create");
      const settles = proxiedCalls.filter((c) => c.method === "worktree.delegate.settle");
      // Walk the owner chain from the root-owned create down to the leaf.
      const chainIds = [];
      let ownerCursor = null;
      for (let depth = 0; depth < 5; depth += 1) {
        const next = creates.find((c) => (c.params?.ownerDelegationId ?? null) === ownerCursor && !chainIds.includes(c.params?.delegationId));
        if (!next) break;
        chainIds.push(next.params.delegationId);
        ownerCursor = next.params.delegationId;
      }
      const settleIdx = chainIds.map((id) => settles.findIndex((c) => c.params?.delegationId === id));
      const leafToRootOrder = [...settleIdx].reverse();
      const monotonic = settleIdx.every((v) => v >= 0)
        && leafToRootOrder.every((v, i) => i === 0 || v > leafToRootOrder[i - 1])
        && settles.every((c) => c.params?.merge === true);
      check("F12", "five-edge create chain root->L1->L2->L3->L4->leaf crossed the sidecar proxy and settles strictly leaf->root (merge, monotonic)",
        chainIds.length === 5 && monotonic && prompts === 0,
        `chain=${chainIds.join("->")} settleIdxRootToLeaf=${settleIdx.join(",")} settles=${settles.length} prompts=${prompts}`);
      const contentsOk = Boolean(sessionRoot) && expectedFiles.every((f) => {
        const p = join(sessionRoot, f);
        return existsSync(p) && readFileSync(p, "utf8").length > 0;
      });
      check("F12", "isolated session root ends with all five layer files",
        contentsOk,
        `sessionRoot=${sessionRoot} files=${expectedFiles.map((f) => `${f}:${existsSync(join(sessionRoot ?? "", f))}`).join(",")}`);
      check("F12", "main checkout has no intermediate layer files",
        expectedFiles.every((f) => !existsSync(join(projectPath, f))),
        `mainHas=${expectedFiles.filter((f) => existsSync(join(projectPath, f))).join(",") || "none"}`);
    } finally {
      isolatedSessions.delete(sessionId);
    }
    requests.length = 0; events.length = 0;
  }
  // ---------- F13 (F14-DYNAMIC-ORG-MIDRUN): organization edits mid-run ----------
  // Established semantics (code-verified): the catalog is fetched fresh at
  // every launch (session-launch `agentCatalogForProject`) and the sidecar
  // `matches()` compares it in full, so a changed catalog retires the idle
  // runtime at the NEXT launch; within a running execution tree the
  // snapshot is frozen — descendants inherit the root snapshot unchanged
  // (runtime.ts agentCatalog doc) and org edits cannot reparent running
  // work. This scenario runs in host-catalog mode: agents live in the real
  // Host registry and every launch re-fetches `agents.catalog` through the
  // recording link, exactly as production launch does. Org mutations cross
  // the real Host RPCs (`agents.setEnabled` / `agents.organization.set`).
  if (only("F13")) {
    await host.call("settings.set", { defaultPermissionMode: "auto" });
    catalogFromHost = true;
    const pollForF13 = async (fn, ms = 30_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) { const v = fn(); if (v) return v; await delay(100); }
      return null;
    };
    const deliveriesOf = (marker) => {
      const ids = new Set();
      for (const r of requests.filter((x) => x.model === "parent")) {
        for (const m of r.messages ?? []) {
          if (m.role === "tool" && m.tool_call_id && JSON.stringify(m.content ?? "").includes(marker)) ids.add(m.tool_call_id);
        }
      }
      return ids.size;
    };
    const hostCatalog = () => host.call("agents.catalog", { projectPath });
    try {
      const existing = await hostCatalog();
      const have = new Set((existing.agents ?? []).map((a) => a.id));
      const hostAgentDefs = [
        { id: "nexus", name: "Nexus", description: "Coordinates leaves", prompt: "Delegate and synthesize.", tools: [], model: { providerId: "fixture", modelId: "nexus" } },
        { id: "lead", name: "Lead", description: "Alternate coordinator", prompt: "Delegate and synthesize.", tools: [], model: { providerId: "fixture", modelId: "lead" } },
        { id: "explorer", name: "Explorer", description: "Writes findings", prompt: "Do the leaf task.", tools: ["Write", "Read"], model: { providerId: "fixture", modelId: "worker" } },
      ];
      for (const agent of hostAgentDefs) {
        if (!have.has(agent.id)) await host.call("agents.create", { agent });
      }
      const ORIGINAL_PARENTS = { nexus: "default", lead: "default", explorer: "nexus", general: "default" };
      const MUTATED_PARENTS = { nexus: "default", lead: "default", explorer: "lead", general: "default" };
      const setOrg = (parents) => host.call("agents.organization.set", { organization: { parents } });
      const setEnabled = (id, enabled) => host.call("agents.setEnabled", { id, enabled, level: "global" });
      await setEnabled("nexus", true);
      await setOrg(ORIGINAL_PARENTS);
      // Phase A: leaf gated in flight; org mutated under it via Host RPC.
      proxiedCalls.length = 0; requests.length = 0; events.length = 0;
      const leafGate = gate();
      let aParent = 0; let aNexus = 0;
      script = async (record) => {
        if (record.model === "worker") {
          await leafGate.promise;
          if (toolResults(record, "Write")) return { text: "LEAF-F13A done" };
          return { calls: [{ id: "f13a-write", name: "Write", args: { path: "leaf-f13a.txt", content: "f13a\n" } }] };
        }
        if (record.model === "nexus") {
          if (aNexus === 0) { aNexus = 1; return { calls: [{ id: "f13a-task", name: "Task", args: { agent: "explorer", task: "write leaf-f13a.txt" } }] }; }
          if (aNexus === 1 && toolResults(record, "Task")) { aNexus = 2; return { calls: [{ id: "f13a-wait", name: "TaskWait", args: {} }] }; }
          if (record.raw.includes("LEAF-F13A")) return { text: "NEXUS-SYNTH-F13A" };
          return { text: "nexus F13A" };
        }
        if (aParent === 0) { aParent = 1; return { calls: [{ id: "f13a-ptask", name: "Task", args: { agent: "nexus", task: "coordinate F13A" } }] }; }
        if (aParent === 1 && toolResults(record, "Task")) { aParent = 2; return { calls: [{ id: "f13a-pwait", name: "TaskWait", args: {} }] }; }
        return { text: "final F13A" };
      };
      const sessionA = (await host.call("session.create", { title: "F13 dynamic org", mode: "agent", projectPath })).session.id;
      await host.call("session.configure", { id: sessionA, mode: "agent", permissionMode: "auto" });
      const promptAP = invoke(IPC.invoke.agentPrompt, [{ sessionId: sessionA, content: "Coordinate F13A." }]).catch(() => {});
      const leafSeen = await pollForF13(() => requests.some((r) => r.model === "worker"));
      await setEnabled("nexus", false);
      await setOrg(MUTATED_PARENTS);
      const mutated = await hostCatalog();
      const mutatedOk = Boolean(leafSeen)
        && mutated.agents.find((a) => a.id === "nexus")?.enabled === false
        && mutated.organization?.parents?.explorer === "lead"
        && mutated.organization?.parents?.nexus === "default";
      leafGate.release();
      await promptAP;
      await until(() => !activeTurns.has(sessionA), "F13A turn did not settle", 45_000);
      await eventWork;
      const idsA = delegationIdsFromEvents();
      const rootChildA = idsA.find((e) => !e.parentToolCallId)?.id ?? null;
      const statusA = (await invoke(IPC.invoke.agentGetStatus, [sessionA]).catch(() => null))?.status;
      check("F13", "mid-run Host org edit (disable nexus, reparent explorer->lead) applies in the real catalog while the leaf is gated; the in-flight leaf still settles to its original nexus/root (file lands, synthesis consumed once, no executing orphans)",
        mutatedOk && existsSync(join(projectPath, "leaf-f13a.txt")) && deliveriesOf("NEXUS-SYNTH-F13A") === 1 && (statusA?.executingDelegationIds ?? []).length === 0,
        `leafSeen=${leafSeen} mutatedOk=${mutatedOk} file=${existsSync(join(projectPath, "leaf-f13a.txt"))} synthDeliveries=${deliveriesOf("NEXUS-SYNTH-F13A")} executing=${JSON.stringify(statusA?.executingDelegationIds)} rootChildA=${rootChildA}`);
      // Phase B: SAME root session, next prompt. The verified boundary:
      // the freeze ends at relaunch — the fresh fetch differs, matches()
      // retires the idle runtime, and the new dispatch follows the NEW org.
      requests.length = 0; events.length = 0;
      let bParent = 0; let bLead = 0; let bRefusal = "";
      script = (record) => {
        if (record.model === "worker") {
          if (toolResults(record, "Write")) return { text: "LEAF-F13B done" };
          return { calls: [{ id: "f13b-write", name: "Write", args: { path: "leaf-f13b.txt", content: "f13b\n" } }] };
        }
        if (record.model === "lead") {
          if (bLead === 0) { bLead = 1; return { calls: [{ id: "f13b-task", name: "Task", args: { agent: "explorer", task: "write leaf-f13b.txt" } }] }; }
          if (bLead === 1 && toolResults(record, "Task")) { bLead = 2; return { calls: [{ id: "f13b-wait", name: "TaskWait", args: {} }] }; }
          if (record.raw.includes("LEAF-F13B")) return { text: "LEAD-SYNTH-F13B" };
          return { text: "lead F13B" };
        }
        if (record.model === "nexus") return { text: "NEXUS-SHOULD-NOT-RUN-F13B" };
        if (bParent === 0) { bParent = 1; return { calls: [{ id: "f13b-ptask-nexus", name: "Task", args: { agent: "nexus", task: "coordinate via nexus F13B" } }] }; }
        if (bParent === 1) {
          const t = toolResults(record, "Task");
          if (t.includes("not a subordinate")) { bRefusal = t; bParent = 2; return { calls: [{ id: "f13b-ptask-lead", name: "Task", args: { agent: "lead", task: "coordinate via lead F13B" } }] }; }
          return { text: "final F13B (no refusal seen)" };
        }
        if (bParent === 2 && toolResults(record, "Task")) { bParent = 3; return { calls: [{ id: "f13b-pwait", name: "TaskWait", args: {} }] }; }
        return { text: "final F13B" };
      };
      await runTurn("F13B", sessionA,
        () => invoke(IPC.invoke.agentPrompt, [{ sessionId: sessionA, content: "Coordinate F13B in the same session." }]),
        { decision: "deny", doneWhen: () => existsSync(join(projectPath, "leaf-f13b.txt")) });
      check("F13", "same-session next launch follows the fresh catalog (freeze ends at relaunch): disabled nexus dispatch refused with zero nexus requests, lead->explorer under the new org works",
        bRefusal.includes('is not a subordinate of "default"') && requests.filter((r) => r.model === "nexus").length === 0 && existsSync(join(projectPath, "leaf-f13b.txt")) && deliveriesOf("LEAD-SYNTH-F13B") === 1,
        `refusal=${bRefusal.slice(0, 220)} nexusReqs=${requests.filter((r) => r.model === "nexus").length} file=${existsSync(join(projectPath, "leaf-f13b.txt"))} leadSynthDeliveries=${deliveriesOf("LEAD-SYNTH-F13B")}`);
      // Phase C: NEW root session under the mutated org. Dispatch cannot
      // penetrate the disabled nexus; the leaf is reachable from root via
      // the new lead edge, so a direct root->explorer dispatch is legal.
      requests.length = 0; events.length = 0;
      let cParent = 0; let cRefusal = "";
      script = (record) => {
        if (record.model === "worker") {
          if (toolResults(record, "Write")) return { text: "LEAF-F13C done" };
          return { calls: [{ id: "f13c-write", name: "Write", args: { path: "leaf-f13c.txt", content: "f13c\n" } }] };
        }
        if (record.model === "nexus") return { text: "NEXUS-SHOULD-NOT-RUN-F13C" };
        if (cParent === 0) { cParent = 1; return { calls: [{ id: "f13c-ptask-nexus", name: "Task", args: { agent: "nexus", task: "coordinate via nexus F13C" } }] }; }
        if (cParent === 1) {
          const t = toolResults(record, "Task");
          if (t.includes("not a subordinate")) { cRefusal = t; cParent = 2; return { calls: [{ id: "f13c-ptask-explorer", name: "Task", args: { agent: "explorer", task: "write leaf-f13c.txt directly" } }] }; }
          return { text: "final F13C (no refusal seen)" };
        }
        if (cParent === 2 && toolResults(record, "Task")) { cParent = 3; return { calls: [{ id: "f13c-pwait", name: "TaskWait", args: {} }] }; }
        return { text: "final F13C" };
      };
      const sessionC = (await host.call("session.create", { title: "F13 new session mutated org", mode: "agent", projectPath })).session.id;
      await host.call("session.configure", { id: sessionC, mode: "agent", permissionMode: "auto" });
      await runTurn("F13C", sessionC,
        () => invoke(IPC.invoke.agentPrompt, [{ sessionId: sessionC, content: "Coordinate F13C in a new session." }]),
        { decision: "deny", doneWhen: () => existsSync(join(projectPath, "leaf-f13c.txt")) });
      check("F13", "new root session under mutated org: no penetration through disabled nexus (refused, zero nexus requests); explorer reachable via the new lead edge dispatches directly from root",
        cRefusal.includes('is not a subordinate of "default"') && requests.filter((r) => r.model === "nexus").length === 0 && existsSync(join(projectPath, "leaf-f13c.txt")) && deliveriesOf("LEAF-F13C") === 1,
        `refusal=${cRefusal.slice(0, 220)} nexusReqs=${requests.filter((r) => r.model === "nexus").length} file=${existsSync(join(projectPath, "leaf-f13c.txt"))} leafDeliveriesToRoot=${deliveriesOf("LEAF-F13C")}`);
      // Phase D: restore the organization; a new launch in session A
      // dispatches through nexus again, and root TaskList still lists the
      // direct-child history built before the edits (phase A nexus).
      await setOrg(ORIGINAL_PARENTS);
      await setEnabled("nexus", true);
      requests.length = 0; events.length = 0;
      let dParent = 0; let dNexus = 0; let dListText = "";
      script = (record) => {
        if (record.model === "worker") {
          if (toolResults(record, "Write")) return { text: "LEAF-F13D done" };
          return { calls: [{ id: "f13d-write", name: "Write", args: { path: "leaf-f13d.txt", content: "f13d\n" } }] };
        }
        if (record.model === "nexus") {
          if (dNexus === 0) { dNexus = 1; return { calls: [{ id: "f13d-task", name: "Task", args: { agent: "explorer", task: "write leaf-f13d.txt" } }] }; }
          if (dNexus === 1 && toolResults(record, "Task")) { dNexus = 2; return { calls: [{ id: "f13d-wait", name: "TaskWait", args: {} }] }; }
          if (record.raw.includes("LEAF-F13D")) return { text: "NEXUS-SYNTH-F13D" };
          return { text: "nexus F13D" };
        }
        if (dParent === 0) { dParent = 1; return { calls: [{ id: "f13d-list", name: "TaskList", args: {} }] }; }
        if (dParent === 1) {
          const listed = toolResults(record, "TaskList");
          if (listed) { dListText = listed; dParent = 2; return { calls: [{ id: "f13d-ptask", name: "Task", args: { agent: "nexus", task: "coordinate via nexus F13D" } }] }; }
          return { text: "final F13D (no list seen)" };
        }
        if (dParent === 2 && toolResults(record, "Task")) { dParent = 3; return { calls: [{ id: "f13d-pwait", name: "TaskWait", args: {} }] }; }
        return { text: "final F13D" };
      };
      await runTurn("F13D", sessionA,
        () => invoke(IPC.invoke.agentPrompt, [{ sessionId: sessionA, content: "After restoring the organization, coordinate F13D." }]),
        { decision: "deny", doneWhen: () => existsSync(join(projectPath, "leaf-f13d.txt")) });
      check("F13", "restored org: new launch dispatches via nexus again (synthesis consumed once, file lands) and root TaskList still lists the pre-edit direct-child history",
        Boolean(rootChildA) && dListText.includes(rootChildA) && existsSync(join(projectPath, "leaf-f13d.txt")) && deliveriesOf("NEXUS-SYNTH-F13D") === 1,
        `rootChildA=${rootChildA} listHasRootChildA=${dListText.includes(rootChildA ?? "")} list=${dListText.slice(0, 300)} file=${existsSync(join(projectPath, "leaf-f13d.txt"))} synthDeliveries=${deliveriesOf("NEXUS-SYNTH-F13D")}`);
    } finally {
      catalogFromHost = false;
      catalogFailuresArmed = 0;
    }
    requests.length = 0; events.length = 0;
  }

  // ---------- F14 (F18-CATALOG-DEGRADE): agents.catalog failure degrades ----------
  // One injected `agents.catalog` failure at the recording link (the same
  // HostRpc seam production launch fetches through). Established degraded
  // semantics (`degradedAgentCatalog`): builtin definitions only
  // (`default` + `general`) with an EMPTY organization — the shipped
  // `general -> default` edge is NOT revived on a read failure — plus one
  // diagnostic that is logged, never transcripted.
  if (only("F14")) {
    await host.call("settings.set", { defaultPermissionMode: "auto" });
    catalogFromHost = true;
    proxiedCalls.length = 0; requests.length = 0; events.length = 0;
    const failuresBefore = catalogFetchFailures;
    catalogFailuresArmed = 1;
    script = (record) => (record.model === "parent" ? { text: "ROOT-OK-F14" } : { text: "unexpected delegate model F14" });
    const sessionId = (await host.call("session.create", { title: "F14 catalog degrade", mode: "agent", projectPath })).session.id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
    try {
      await runTurn("F14", sessionId,
        () => invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Answer directly without delegating (F14)." }]),
        { decision: "deny", doneWhen: () => requests.some((r) => r.model === "parent") });
      await flushEventPersistence();
      await persistenceOutbox.flush(() => host);
      const catalog = lastResolvedCatalog;
      const agentIds = (catalog?.agents ?? []).map((a) => a.id).sort();
      const parents = catalog?.organization?.parents ?? null;
      const injected = proxiedCalls.filter((c) => c.method === "agents.catalog" && c.injectedFailure).length;
      check("F14", "one injected agents.catalog failure degrades to the builtin catalog (default+general, empty organization — no invented general->default edge) and the root session still completes an ordinary turn",
        catalogFetchFailures === failuresBefore + 1 && injected === 1 && catalogFailuresArmed === 0
          && agentIds.join(",") === "default,general"
          && parents !== null && Object.keys(parents).length === 0
          && requests.some((r) => r.model === "parent")
          && requests.filter((r) => r.model !== "parent").length === 0,
        `failures=${catalogFetchFailures - failuresBefore} injected=${injected} armed=${catalogFailuresArmed} agents=${agentIds.join(",")} parents=${JSON.stringify(parents)} diagnostics=${JSON.stringify(catalog?.diagnostics)} parentReqs=${requests.filter((r) => r.model === "parent").length}`);
      const persisted = await host.call("session.get", { id: sessionId });
      const persistedText = JSON.stringify(persisted?.session?.messages ?? []);
      const diagnostic = catalog?.diagnostics?.[0]?.message ?? "agent catalog unavailable; using the builtin agents";
      const leaked = persistedText.includes(diagnostic) || persistedText.includes("injected agents.catalog failure") || requests.some((r) => r.raw.includes(diagnostic) || r.raw.includes("injected agents.catalog failure"));
      check("F14", "catalog diagnostic and injected failure stay out of the transcript and model requests; the ordinary reply is persisted",
        !leaked && persistedText.includes("ROOT-OK-F14"),
        `leaked=${leaked} persistedHasReply=${persistedText.includes("ROOT-OK-F14")} diagnostic=${diagnostic}`);
    } finally {
      catalogFromHost = false;
      catalogFailuresArmed = 0;
    }
    requests.length = 0; events.length = 0;
  }

  // ---------- F15 (A-ROADMAP): parallel investigation + mid-run tightening + restart ----------
  // Two coordinator instances run in parallel (S14 gate-forced order on the
  // real process chain), each with a gated leaf. Mid-run the session is
  // tightened auto->ask: in-flight leaves keep their captured auto scope
  // (their writes land unprompted), a NEW dispatch by branch A runs under
  // ask and is denied at the real Host (zero file, denial consumed by A),
  // branch B completes unaffected. After a full runtime+sidecar+Host
  // restart, root TaskList/history still name both branches incl. the
  // denied report, with no ghost execution.
  if (only("F15")) {
    await host.call("settings.set", { defaultPermissionMode: "auto" });
    launchCatalog = catalogFor([nexusDef, leafDef]);
    proxiedCalls.length = 0; requests.length = 0; events.length = 0;
    const gateA15 = gate(); const gateB15 = gate();
    let aStage15 = 0; let bStage15 = 0; let pStage15 = 0;
    script = async (record) => {
      if (record.model === "worker") {
        if (record.raw.includes("leaf-A2-roadmap")) {
          if (toolResults(record, "Write")) return { text: "LEAF-A2-DENIED-CONSUMED-F15" };
          return { calls: [{ id: "f15-a2-write", name: "Write", args: { path: "denied-roadmap.txt", content: "must not land\n" } }] };
        }
        if (record.raw.includes("leaf-A-roadmap")) {
          await gateA15.promise;
          if (toolResults(record, "Write")) return { text: "LEAF-A-DONE-F15" };
          return { calls: [{ id: "f15-a-write", name: "Write", args: { path: "a-roadmap.txt", content: "a captured\n" } }] };
        }
        await gateB15.promise;
        if (toolResults(record, "Write")) return { text: "LEAF-B-DONE-F15" };
        return { calls: [{ id: "f15-b-write", name: "Write", args: { path: "b-roadmap.txt", content: "b captured\n" } }] };
      }
      if (record.model === "nexus") {
        if (record.raw.includes("coordinate-A-roadmap")) {
          if (aStage15 === 0) { aStage15 = 1; return { calls: [{ id: "f15-a-task", name: "Task", args: { agent: "explorer", task: "leaf-A-roadmap investigate" } }] }; }
          if (aStage15 === 1 && toolResults(record, "Task")) { aStage15 = 2; return { calls: [{ id: "f15-a-wait", name: "TaskWait", args: {} }] }; }
          if (aStage15 === 2 && toolResults(record, "TaskWait")) { aStage15 = 3; return { calls: [{ id: "f15-a2-task", name: "Task", args: { agent: "explorer", task: "leaf-A2-roadmap write denied file" } }] }; }
          if (aStage15 === 3 && toolResults(record, "Task")) { aStage15 = 4; return { calls: [{ id: "f15-a2-wait", name: "TaskWait", args: {} }] }; }
          if (aStage15 === 4 && record.raw.includes("LEAF-A2-DENIED-CONSUMED-F15")) return { text: "SYNTH-A-ROADMAP-F15 consumed denial" };
          return { text: "PRELIM-A-ROADMAP-F15" };
        }
        if (bStage15 === 0) { bStage15 = 1; return { calls: [{ id: "f15-b-task", name: "Task", args: { agent: "explorer", task: "leaf-B-roadmap investigate" } }] }; }
        if (bStage15 === 1 && toolResults(record, "Task")) { bStage15 = 2; return { calls: [{ id: "f15-b-wait", name: "TaskWait", args: {} }] }; }
        if (record.raw.includes("LEAF-B-DONE-F15")) return { text: "SYNTH-B-ROADMAP-F15" };
        return { text: "PRELIM-B-ROADMAP-F15" };
      }
      if (pStage15 === 0) { pStage15 = 1; return { calls: [
        { id: "f15-ptask-a", name: "Task", args: { agent: "nexus", task: "coordinate-A-roadmap" } },
        { id: "f15-ptask-b", name: "Task", args: { agent: "nexus", task: "coordinate-B-roadmap" } }] }; }
      if (pStage15 === 1 && toolResults(record, "Task")) { pStage15 = 2; return { calls: [{ id: "f15-pwait", name: "TaskWait", args: {} }] }; }
      return { text: "final F15" };
    };
    const poll15 = async (fn, ms = 45_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) { const v = fn(); if (v) return v; await delay(120); }
      return null;
    };
    const sessionId = (await host.call("session.create", { title: "F15 roadmap parallel", mode: "agent", projectPath })).session.id;
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
    const denyP15 = denyPermissionPrompts(90_000);
    const promptP15 = invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Run the roadmap parallel investigation." }]).catch(() => {});
    const bothLeavesGated = await poll15(() => requests.filter((r) => r.model === "worker").length >= 2 ? true : null);
    await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "ask" });
    const tightenedMode = (await host.call("session.get", { id: sessionId }))?.session?.permissionMode;
    gateA15.release();
    const a2Seen = await poll15(() => requests.some((r) => r.model === "worker" && r.raw.includes("leaf-A2-roadmap")) ? true : null);
    const denied15 = await denyP15;
    gateB15.release();
    await promptP15;
    await until(() => !activeTurns.has(sessionId), "F15 turn did not settle", 45_000);
    await eventWork;
    const synthDeliveries15 = (marker) => {
      const ids = new Set();
      for (const r of requests.filter((x) => x.model === "parent")) for (const m of r.messages ?? []) {
        if (m.role === "tool" && m.tool_call_id && JSON.stringify(m.content ?? "").includes(marker)) ids.add(m.tool_call_id);
      }
      return ids.size;
    };
    const aConsumedDenial = requests.some((r) => r.model === "nexus" && r.raw.includes("coordinate-A-roadmap") && r.raw.includes("LEAF-A2-DENIED-CONSUMED-F15"));
    check("F15", "mid-run tightening auto->ask persisted while both leaves gated; in-flight leaves keep captured auto (A lands first, B completes after, both unprompted)",
      bothLeavesGated === true && tightenedMode === "ask" && denied15 === 1 && a2Seen === true
        && existsSync(join(projectPath, "a-roadmap.txt")) && readFileSync(join(projectPath, "a-roadmap.txt"), "utf8") === "a captured\n"
        && existsSync(join(projectPath, "b-roadmap.txt")) && readFileSync(join(projectPath, "b-roadmap.txt"), "utf8") === "b captured\n",
      `bothGated=${bothLeavesGated} tightened=${tightenedMode} promptsDenied=${denied15} a2Seen=${a2Seen} aFile=${existsSync(join(projectPath, "a-roadmap.txt"))} bFile=${existsSync(join(projectPath, "b-roadmap.txt"))}`);
    check("F15", "new dispatch under ask denied at the real Host: zero file, branch A consumed the denial, branch B synthesis unaffected (each root delivery once)",
      !existsSync(join(projectPath, "denied-roadmap.txt")) && aConsumedDenial
        && synthDeliveries15("SYNTH-A-ROADMAP-F15") === 1 && synthDeliveries15("SYNTH-B-ROADMAP-F15") === 1,
      `deniedFile=${existsSync(join(projectPath, "denied-roadmap.txt"))} aConsumed=${aConsumedDenial} synthA=${synthDeliveries15("SYNTH-A-ROADMAP-F15")} synthB=${synthDeliveries15("SYNTH-B-ROADMAP-F15")}`);
    const entries15 = delegationIdsFromEvents();
    const rootChildren15 = entries15.filter((e) => !e.parentToolCallId).map((e) => e.id);
    await flushEventPersistence();
    await persistenceOutbox.flush(() => host);
    await stopSidecar();
    await host.dispose();
    host = createHostProcess();
    runtimeState.host = host;
    await host.handshake();
    await startSidecar();
    const status15 = (await invoke(IPC.invoke.agentGetStatus, [sessionId]).catch(() => null))?.status;
    const countsAfterRestart15 = { parent: requests.filter((r) => r.model === "parent").length, nexus: requests.filter((r) => r.model === "nexus").length, worker: requests.filter((r) => r.model === "worker").length };
    await delay(1200);
    const ghostFree15 = requests.filter((r) => r.model === "parent").length === countsAfterRestart15.parent
      && requests.filter((r) => r.model === "nexus").length === countsAfterRestart15.nexus
      && requests.filter((r) => r.model === "worker").length === countsAfterRestart15.worker;
    let listText15 = "";
    script = (record) => {
      if (record.model === "parent") {
        if (!listText15 && toolResults(record, "TaskList")) { listText15 = toolResults(record, "TaskList"); return { text: "final F15 list" }; }
        if (!listText15) return { calls: [{ id: "f15-list", name: "TaskList", args: {} }] };
      }
      return { text: "final F15 list" };
    };
    await runTurn("F15 list", sessionId,
      () => invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "List the roadmap branches." }]),
      { decision: "deny", doneWhen: () => Boolean(listText15) });
    const persisted15 = JSON.stringify((await host.call("session.get", { id: sessionId }))?.session?.messages ?? []);
    check("F15", "after full restart: TaskList names both coordinator branches, history retains the denied report, executing empty and no ghost requests",
      rootChildren15.length === 2 && rootChildren15.every((id) => listText15.includes(id))
        && persisted15.includes("LEAF-A2-DENIED-CONSUMED-F15") && persisted15.includes("denied-roadmap.txt")
        && (status15?.executingDelegationIds ?? []).length === 0 && ghostFree15,
      `rootChildren=${rootChildren15.join(",")} listHasBoth=${rootChildren15.every((id) => listText15.includes(id))} executing=${JSON.stringify(status15?.executingDelegationIds)} ghostFree=${ghostFree15} list=${listText15.slice(0, 300)}`);
    requests.length = 0; events.length = 0;
  }

  // ---------- F16 (B-MULTIDOMAIN-GIT): three-domain real Git development ----------
  // Isolated session; root -> three domain coordinators -> writers in
  // delegate worktrees, settled stepwise into the session root. Phase 1:
  // domains B/C land under auto in parallel while coordinator A is held;
  // the session is then tightened to ask and A's fresh writer is denied
  // (zero file, B/C contents untouched). Phase 2: A's writer is TaskStop-
  // cancelled by its coordinator, a replacement leaf completes the same
  // task and merges. Phase 3: A/B writers write the SAME file; the later
  // settle must fail closed per delegate.rs (conflict stays in the loser
  // worktree, session root keeps the first version) — never silent
  // overwrite. Final tree is verified file-by-file by exact content.
  if (only("F16")) {
    await host.call("settings.set", { defaultPermissionMode: "auto" });
    const coordDef16 = (id, name, modelId) => ({ id, name, description: `${name} coordinator`, tools: ["Write", "Read"], prompt: "Coordinate and delegate.", scope: "global", model: { providerId: "fixture", modelId } });
    const writerDef16 = (id, name) => ({ id, name, description: "Writes the domain file", tools: ["Write", "Read"], prompt: "Write the file.", scope: "global", model: { providerId: "fixture", modelId: "worker" } });
    launchCatalog = fixtureAgentCatalog(
      [coordDef16("ca", "CoordA", "nexus"), coordDef16("cb", "CoordB", "lead"), coordDef16("cc", "CoordC", "l1"),
       writerDef16("wa", "WriterA"), writerDef16("wb", "WriterB"), writerDef16("wc", "WriterC")],
      { ca: "default", cb: "default", cc: "default", wa: "ca", wb: "cb", wc: "cc" });
    proxiedCalls.length = 0; requests.length = 0; events.length = 0;
    const poll16 = async (fn, ms = 45_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) { const v = fn(); if (v) return v; await delay(120); }
      return null;
    };
    const sessionId = (await host.call("session.create", { title: "F16 multidomain git", mode: "agent", projectPath, isolated: true })).session.id;
    isolatedSessions.add(sessionId);
    try {
      await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
      const sessionRoot16 = (await host.call("worktree.location", { sessionId }))?.path;
      const exact16 = (file, content) => Boolean(sessionRoot16) && existsSync(join(sessionRoot16, file)) && readFileSync(join(sessionRoot16, file), "utf8") === content;
      // Phase 1: parallel B/C under auto; A held, then ask-denied writer.
      const gateCA16 = gate();
      let caStage16 = 0; let cbStage16 = 0; let ccStage16 = 0; let pStage16 = 0;
      script = async (record) => {
        if (record.model === "worker") {
          if (record.raw.includes("denied-a-F16")) {
            if (toolResults(record, "Write")) return { text: "LEAF-A-DENIED-CONSUMED-F16" };
            return { calls: [{ id: "f16a-write", name: "Write", args: { path: "denied-a.txt", content: "must not land\n" } }] };
          }
          if (record.raw.includes("domain-c-F16")) {
            if (toolResults(record, "Write")) return { text: "LEAF-C-DONE-F16" };
            return { calls: [{ id: "f16c-write", name: "Write", args: { path: "domain-c.txt", content: "domain-c\n" } }] };
          }
          if (toolResults(record, "Write")) return { text: "LEAF-B-DONE-F16" };
          return { calls: [{ id: "f16b-write", name: "Write", args: { path: "domain-b.txt", content: "domain-b\n" } }] };
        }
        if (record.model === "nexus") {
          await gateCA16.promise;
          if (caStage16 === 0) { caStage16 = 1; return { calls: [{ id: "f16a-task", name: "Task", args: { agent: "wa", task: "denied-a-F16 write denied-a.txt" } }] }; }
          if (caStage16 === 1 && toolResults(record, "Task")) { caStage16 = 2; return { calls: [{ id: "f16a-wait", name: "TaskWait", args: {} }] }; }
          if (record.raw.includes("LEAF-A-DENIED-CONSUMED-F16")) return { text: "DOMAIN-A-DENIED-SYNTH-F16" };
          return { text: "PRELIM-A-F16" };
        }
        if (record.model === "lead") {
          if (cbStage16 === 0) { cbStage16 = 1; return { calls: [{ id: "f16b-task", name: "Task", args: { agent: "wb", task: "domain-b-F16 write domain-b.txt" } }] }; }
          if (cbStage16 === 1 && toolResults(record, "Task")) { cbStage16 = 2; return { calls: [{ id: "f16b-wait", name: "TaskWait", args: {} }] }; }
          if (record.raw.includes("LEAF-B-DONE-F16")) return { text: "DOMAIN-B-SYNTH-F16" };
          return { text: "PRELIM-B-F16" };
        }
        if (record.model === "l1") {
          if (ccStage16 === 0) { ccStage16 = 1; return { calls: [{ id: "f16c-task", name: "Task", args: { agent: "wc", task: "domain-c-F16 write domain-c.txt" } }] }; }
          if (ccStage16 === 1 && toolResults(record, "Task")) { ccStage16 = 2; return { calls: [{ id: "f16c-wait", name: "TaskWait", args: {} }] }; }
          if (record.raw.includes("LEAF-C-DONE-F16")) return { text: "DOMAIN-C-SYNTH-F16" };
          return { text: "PRELIM-C-F16" };
        }
        if (pStage16 === 0) { pStage16 = 1; return { calls: [
          { id: "f16-ptask-b", name: "Task", args: { agent: "cb", task: "coordinate-B-F16" } },
          { id: "f16-ptask-c", name: "Task", args: { agent: "cc", task: "coordinate-C-F16" } },
          { id: "f16-ptask-a", name: "Task", args: { agent: "ca", task: "coordinate-A-F16" } }] }; }
        if (pStage16 === 1 && toolResults(record, "Task")) { pStage16 = 2; return { calls: [{ id: "f16-pwait", name: "TaskWait", args: {} }] }; }
        return { text: "final F16 phase1" };
      };
      const denyP16 = denyPermissionPrompts(90_000);
      const promptP16 = invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Develop three domains in parallel (F16 phase 1)." }]).catch(() => {});
      const bcLanded16 = await poll16(() => exact16("domain-b.txt", "domain-b\n") && exact16("domain-c.txt", "domain-c\n") ? true : null);
      await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "ask" });
      const tightened16 = (await host.call("session.get", { id: sessionId }))?.session?.permissionMode;
      gateCA16.release();
      const denied16 = await denyP16;
      await promptP16;
      await until(() => !activeTurns.has(sessionId), "F16 phase1 turn did not settle", 45_000);
      await eventWork;
      check("F16", "parallel domains B/C merge stepwise writer->coordinator->session root with exact contents; A held until mid-run tightening",
        bcLanded16 === true && tightened16 === "ask" && exact16("domain-b.txt", "domain-b\n") && exact16("domain-c.txt", "domain-c\n"),
        `bcLanded=${bcLanded16} tightened=${tightened16} sessionRoot=${sessionRoot16}`);
      check("F16", "fresh writer under ask denied at the real Host: zero file anywhere, coordinator A consumed the denial, B/C files untouched",
        denied16 === 1 && !existsSync(join(sessionRoot16 ?? "", "denied-a.txt")) && !existsSync(join(projectPath, "denied-a.txt"))
          && requests.some((r) => r.model === "nexus" && r.raw.includes("LEAF-A-DENIED-CONSUMED-F16"))
          && exact16("domain-b.txt", "domain-b\n") && exact16("domain-c.txt", "domain-c\n"),
        `denied=${denied16} sessionDenied=${existsSync(join(sessionRoot16 ?? "", "denied-a.txt"))} mainDenied=${existsSync(join(projectPath, "denied-a.txt"))}`);
      // Phase 2: cancel a held writer (coordinator TaskStop), replacement merges.
      await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
      const gateCancel16 = gate();
      let ca2Stage16 = 0; let leafId16 = null; let p2Stage16 = 0;
      script = async (record) => {
        if (record.model === "worker") {
          if (record.raw.includes("replacement-F16")) {
            if (toolResults(record, "Write")) return { text: "LEAF-REPLACED-F16" };
            return { calls: [{ id: "f16-repl-write", name: "Write", args: { path: "domain-cancel.txt", content: "replacement\n" } }] };
          }
          await gateCancel16.promise;
          return { text: "LEAF-CANCELLED-F16" };
        }
        if (record.model === "nexus") {
          if (ca2Stage16 === 0) { ca2Stage16 = 1; return { calls: [{ id: "f16-cancel-task", name: "Task", args: { agent: "wa", task: "cancel-F16 held write" } }] }; }
          if (ca2Stage16 === 1 && toolResults(record, "Task")) {
            const taskText = toolResults(record, "Task");
            leafId16 = taskText.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)?.at(-1) ?? null;
            ca2Stage16 = 2;
            return { calls: [{ id: "f16-stop", name: "TaskStop", args: { delegationIds: [leafId16] } }] };
          }
          if (ca2Stage16 === 2 && toolResults(record, "TaskStop")) {
            ca2Stage16 = 3;
            queueMicrotask(() => gateCancel16.release());
            return { calls: [{ id: "f16-repl-task", name: "Task", args: { agent: "wa", task: "replacement-F16 write domain-cancel.txt" } }] };
          }
          if (ca2Stage16 === 3 && toolResults(record, "Task")) { ca2Stage16 = 4; return { calls: [{ id: "f16-repl-wait", name: "TaskWait", args: {} }] }; }
          if (record.raw.includes("LEAF-REPLACED-F16")) return { text: "DOMAIN-A-REPLACED-SYNTH-F16" };
          return { text: "PRELIM-A2-F16" };
        }
        if (p2Stage16 === 0) { p2Stage16 = 1; return { calls: [{ id: "f16-ptask2", name: "Task", args: { agent: "ca", task: "coordinate-replacement-F16" } }] }; }
        if (p2Stage16 === 1 && toolResults(record, "Task")) { p2Stage16 = 2; return { calls: [{ id: "f16-pwait2", name: "TaskWait", args: {} }] }; }
        return { text: "final F16 phase2" };
      };
      requests.length = 0; events.length = 0;
      await runTurn("F16 phase2", sessionId,
        () => invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Cancel the held writer and complete via a replacement (F16 phase 2)." }]),
        { decision: "deny", doneWhen: () => exact16("domain-cancel.txt", "replacement\n") });
      const caStopConsumed16 = requests.some((r) => r.model === "nexus" && /stopped/i.test(toolResults(r, "TaskStop")));
      check("F16", "cancelled writer replaced: coordinator consumed the TaskStop report, replacement leaf completed the same task and merged exact content",
        Boolean(leafId16) && caStopConsumed16 && exact16("domain-cancel.txt", "replacement\n")
          && requests.some((r) => r.model === "parent" && r.raw.includes("DOMAIN-A-REPLACED-SYNTH-F16")),
        `leafId=${leafId16} stopConsumed=${caStopConsumed16} content=${sessionRoot16 && existsSync(join(sessionRoot16, "domain-cancel.txt")) ? readFileSync(join(sessionRoot16, "domain-cancel.txt"), "utf8") : "<missing>"}`);
      // Phase 3: same-file conflict; first settle wins, loser preserved.
      const proxyStart16 = proxiedCalls.length;
      const gateSharedB16 = gate();
      let ca3Stage16 = 0; let cb3Stage16 = 0; let p3Stage16 = 0;
      script = async (record) => {
        if (record.model === "worker") {
          if (record.raw.includes("shared-from-B-F16")) {
            await gateSharedB16.promise;
            if (toolResults(record, "Write")) return { text: "LEAF-B-SHARED-DONE-F16" };
            return { calls: [{ id: "f16-shared-b-write", name: "Write", args: { path: "shared-f16.txt", content: "FROM-B\n" } }] };
          }
          if (toolResults(record, "Write")) return { text: "LEAF-A-SHARED-DONE-F16" };
          return { calls: [{ id: "f16-shared-a-write", name: "Write", args: { path: "shared-f16.txt", content: "FROM-A\n" } }] };
        }
        if (record.model === "nexus") {
          if (ca3Stage16 === 0) { ca3Stage16 = 1; return { calls: [{ id: "f16-sa-task", name: "Task", args: { agent: "wa", task: "shared-from-A-F16 write shared-f16.txt" } }] }; }
          if (ca3Stage16 === 1 && toolResults(record, "Task")) { ca3Stage16 = 2; return { calls: [{ id: "f16-sa-wait", name: "TaskWait", args: {} }] }; }
          if (record.raw.includes("LEAF-A-SHARED-DONE-F16")) return { text: "DOMAIN-A-SHARED-SYNTH-F16" };
          return { text: "PRELIM-A3-F16" };
        }
        if (record.model === "lead") {
          if (cb3Stage16 === 0) { cb3Stage16 = 1; return { calls: [{ id: "f16-sb-task", name: "Task", args: { agent: "wb", task: "shared-from-B-F16 write shared-f16.txt" } }] }; }
          if (cb3Stage16 === 1 && toolResults(record, "Task")) { cb3Stage16 = 2; return { calls: [{ id: "f16-sb-wait", name: "TaskWait", args: {} }] }; }
          if (record.raw.includes("LEAF-B-SHARED-DONE-F16")) return { text: "DOMAIN-B-SHARED-SYNTH-F16" };
          return { text: "PRELIM-B3-F16" };
        }
        if (p3Stage16 === 0) { p3Stage16 = 1; return { calls: [
          { id: "f16-ptask3a", name: "Task", args: { agent: "ca", task: "coordinate-shared-A-F16" } },
          { id: "f16-ptask3b", name: "Task", args: { agent: "cb", task: "coordinate-shared-B-F16" } }] }; }
        if (p3Stage16 === 1 && toolResults(record, "Task")) { p3Stage16 = 2; return { calls: [{ id: "f16-pwait3", name: "TaskWait", args: {} }] }; }
        return { text: "final F16 phase3" };
      };
      requests.length = 0; events.length = 0;
      const promptP316 = invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Both domains write the shared file (F16 phase 3)." }]).catch(() => {});
      const firstLanded16 = await poll16(() => exact16("shared-f16.txt", "FROM-A\n") ? true : null);
      // Parallel coordinator spawns race each other, so coordinator
      // identity is NOT read from create order: the loser is identified
      // from the conflict settlement itself below.
      gateSharedB16.release();
      await promptP316;
      await until(() => !activeTurns.has(sessionId), "F16 phase3 turn did not settle", 45_000);
      await eventWork;
      await flushEventPersistence();
      await persistenceOutbox.flush(() => host);
      const settles16 = proxiedCalls.slice(proxyStart16).filter((c) => c.method === "worktree.delegate.settle");
      const conflictSettle16 = settles16.find((c) => JSON.stringify(c.result ?? "").includes("conflict"));
      const loserCreate16 = proxiedCalls.slice(proxyStart16).find((c) => c.method === "worktree.delegate.create" && conflictSettle16 && c.params?.delegationId === conflictSettle16.params?.delegationId);
      const cbSettleText16 = JSON.stringify(conflictSettle16?.result ?? "");
      const parentSawConflict16 = requests.some((r) => r.model === "parent" && r.raw.includes("NOT merged") && r.raw.includes("shared-f16.txt"));
      check("F16", "same-file conflict fails closed: later settle reports conflict for shared-f16.txt, session root keeps the first merged version, parent sees the NOT-merged note",
        firstLanded16 === true && exact16("shared-f16.txt", "FROM-A\n")
          && cbSettleText16.includes("conflict") && cbSettleText16.includes("shared-f16.txt") && parentSawConflict16,
        `firstLanded=${firstLanded16} cbSettle=${cbSettleText16.slice(0, 300)} parentSawConflict=${parentSawConflict16} session=${sessionRoot16 && existsSync(join(sessionRoot16, "shared-f16.txt")) ? readFileSync(join(sessionRoot16, "shared-f16.txt"), "utf8") : "<missing>"}`);
      const loserBranch16 = loserCreate16?.result?.worktree?.branch ?? "";
      const branchList16 = execFileSync("git", ["branch", "--list"], { cwd: projectPath, encoding: "utf8" });
      const wtListing16 = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: projectPath, encoding: "utf8" });
      let loserPath16 = "";
      for (const block of wtListing16.split("\n\n")) {
        const lines = block.split("\n");
        if (loserBranch16 && lines.some((l) => l === `branch refs/heads/${loserBranch16}`)) loserPath16 = lines.find((l) => l.startsWith("worktree "))?.slice("worktree ".length) ?? "";
      }
      const loserContent16 = loserPath16 && existsSync(join(loserPath16, "shared-f16.txt")) ? readFileSync(join(loserPath16, "shared-f16.txt"), "utf8") : "";
      check("F16", "conflict loser is preserved discoverably: its branch and worktree still exist with the FROM-B content (not silently overwritten or deleted)",
        Boolean(loserBranch16) && branchList16.includes(loserBranch16) && Boolean(loserPath16) && loserContent16.includes("FROM-B"),
        `branch=${loserBranch16} branchListed=${branchList16.includes(loserBranch16)} loserPath=${loserPath16} loserHasFromB=${loserContent16.includes("FROM-B")}`);
      const expectedTree16 = [["domain-b.txt", "domain-b\n"], ["domain-c.txt", "domain-c\n"], ["domain-cancel.txt", "replacement\n"], ["shared-f16.txt", "FROM-A\n"]];
      check("F16", "final session-root tree verified file-by-file by exact content; denied file absent; main checkout untouched by all domain files",
        expectedTree16.every(([f, c]) => exact16(f, c))
          && !existsSync(join(sessionRoot16 ?? "", "denied-a.txt"))
          && expectedTree16.every(([f]) => !existsSync(join(projectPath, f))) && !existsSync(join(projectPath, "denied-a.txt")),
        `tree=${expectedTree16.map(([f, c]) => `${f}:${exact16(f, c)}`).join(",")} mainHas=${expectedTree16.filter(([f]) => existsSync(join(projectPath, f))).join(",") || "none"}`);
    } finally {
      isolatedSessions.delete(sessionId);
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
    // Day-3 extension (C-DAY2-SECOND-RESTART): a SECOND full restart
    // (runtime+sidecar+Host rebuilt exactly as Day-2 above), then the
    // same deep leaf is continued again. History must stay monotonic,
    // ancestors must stay silent across both restart and continuation,
    // and a FRESH ReadParentConversation on Day 3 must still see only
    // the direct parent (Nexus), never the root.
    {
      await flushEventPersistence();
      await persistenceOutbox.flush(() => host);
      const msgsBeforeRestart2 = (await host.call("session.get", { id: sessionId }))?.session?.messages ?? [];
      const countBeforeRestart2 = msgsBeforeRestart2.length;
      const textBeforeRestart2 = JSON.stringify(msgsBeforeRestart2);
      const parentReqsBeforeRestart2 = requests.filter((r) => r.model === "parent").length;
      const nexusReqsBeforeRestart2 = requests.filter((r) => r.model === "nexus").length;
      let day3RpcResult = ""; let day3Stage = 0;
      const prevScriptF3 = script;
      script = async (record) => {
        // Stage machine (same pattern as every other scenario here): the
        // Day-3 RPC is issued by stage 0 of THIS run, so the RPC result
        // consumed at stage 1 is fresh by construction — no counting of
        // results in a windowed rebuilt history, which evicts echoes.
        if (record.model === "worker" && (day3Stage > 0 || record.raw.includes("continue-F3-again"))) {
          if (day3Stage === 0) { day3Stage = 1; return { calls: [{ id: "f3-rpc2", name: "ReadParentConversation", args: {} }] }; }
          if (day3Stage === 1) {
            day3RpcResult = toolResults(record, "ReadParentConversation");
            day3Stage = 2;
            return { calls: [{ id: "f3-write3", name: "Write", args: { path: "leaf-f3-resumed2.txt", content: "resumed2\n" } }] };
          }
          return { text: "leaf F3 day3 done" };
        }
        return prevScriptF3(record);
      };
      await stopSidecar();
      await host.dispose();
      host = createHostProcess();
      runtimeState.host = host;
      await host.handshake();
      await startSidecar();
      const msgsAfterRestart2 = (await host.call("session.get", { id: sessionId }))?.session?.messages ?? [];
      const textAfterRestart2 = JSON.stringify(msgsAfterRestart2);
      const ancestorsSilentRestart2 = requests.filter((r) => r.model === "parent").length === parentReqsBeforeRestart2
        && requests.filter((r) => r.model === "nexus").length === nexusReqsBeforeRestart2;
      check("F3", "second full restart: persisted history is monotonic (no rows lost across restart2) and no ancestor is woken by the restart itself",
        msgsAfterRestart2.length >= countBeforeRestart2 && textAfterRestart2.includes("leaf-f3.txt") && textAfterRestart2.includes("leaf-f3-resumed.txt") && textBeforeRestart2.includes("leaf-f3-resumed.txt") && ancestorsSilentRestart2,
        `count=${countBeforeRestart2}->${msgsAfterRestart2.length} ancestorsSilent=${ancestorsSilentRestart2}`);
      let resume3Accepted = false; let resume3Error = "";
      if (leafEntry) {
        resume3Accepted = await invoke(IPC.invoke.agentContinueSubagent, [{ sessionId, delegationId: leafEntry.id, content: "continue-F3-again please", messageId: "f3-resume-2" }])
          .then((r) => r?.accepted === true)
          .catch((error) => { resume3Error = String(error?.message ?? error).slice(0, 300); return false; });
        await until(() => existsSync(join(projectPath, "leaf-f3-resumed2.txt")) || !resume3Accepted, "F3 day3 leaf run", 30_000).catch(() => {});
        await until(() => !activeTurns.has(sessionId), "F3 day3 turn settle", 10_000).catch(() => {});
        await eventWork;
        await flushEventPersistence();
        await persistenceOutbox.flush(() => host);
      }
      const msgsAfterDay3 = (await host.call("session.get", { id: sessionId }))?.session?.messages ?? [];
      const textAfterDay3 = JSON.stringify(msgsAfterDay3);
      check("F3", "deep leaf continues successfully after the second restart; ancestors still not auto-woken; history still monotonic with all prior files present",
        resume3Accepted && existsSync(join(projectPath, "leaf-f3-resumed2.txt")) && existsSync(join(projectPath, "leaf-f3-resumed.txt")) && existsSync(join(projectPath, "unrelated-f3.txt"))
          && requests.filter((r) => r.model === "parent").length === parentReqsBeforeRestart2
          && requests.filter((r) => r.model === "nexus").length === nexusReqsBeforeRestart2
          && msgsAfterDay3.length >= msgsAfterRestart2.length && textAfterDay3.includes("leaf-f3-resumed2.txt"),
        `accepted=${resume3Accepted} resume3Error=${resume3Error} resumed2=${existsSync(join(projectPath, "leaf-f3-resumed2.txt"))} parentReqs=${parentReqsBeforeRestart2}->${requests.filter((r) => r.model === "parent").length} nexusReqs=${nexusReqsBeforeRestart2}->${requests.filter((r) => r.model === "nexus").length} count=${msgsAfterRestart2.length}->${msgsAfterDay3.length}`);
      check("F3", "Day-3 fresh ReadParentConversation (second RPC result in leaf history) still carries only direct-parent Nexus context, never the root-only marker",
        resume3Accepted && day3Stage >= 2 && day3RpcResult.includes(NEXUS_MARKER) && !day3RpcResult.includes(ROOT_MARKER),
        `day3Stage=${day3Stage} rpc=${day3RpcResult.slice(0, 400)}`);
      requests.length = 0; events.length = 0;
    }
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
