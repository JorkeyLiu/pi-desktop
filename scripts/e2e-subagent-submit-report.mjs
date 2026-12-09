#!/usr/bin/env node
/**
 * E2E-SUBAGENT-submit-report — full headless host journey.
 *
 * Real in this harness:
 *   - the Rust host-core binary over its NDJSON RPC (session.create, begin/end
 *     turn, appendMessage, get);
 *   - the built agent-runtime sidecar and its real parent `host.proxy` relay;
 *   - production Main `registerAgentIpc`, `AgentHostBridge`,
 *     `session-coordination`, `createEventPersistence` and `PersistenceOutbox`;
 *   - the real delegation run, SubmitReport tool, report recovery, TaskWait
 *     assembly and pi OpenAI-compatible SSE parser.
 *
 * Fixture-only: the loopback HTTP/SSE model, one local file read, temporary
 * HOME/data/project directories, and a stub inflight checkpointer (no renderer
 * is mounted, so there is no crash checkpoint to flush). No installed app,
 * running user instance, real provider, network, or account is used.
 *
 * Run: node scripts/e2e-subagent-submit-report.mjs
 * The Host binary comes from PI_DESKTOP_HOST_BIN or the usual worktree target.
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { IPC, PROTOCOL_VERSION } from "../packages/shared/dist/index.js";
import { Host, resolveHostBinary } from "./e2e/host.mjs";

register(new URL("../apps/desktop/test/helpers/ts-import-hooks.mjs", import.meta.url));
const { createAgentHostBridge } = await import("../apps/desktop/electron/main/agent-host-bridge.ts");
const { registerAgentIpc } = await import("../apps/desktop/electron/main/ipc/agent-ipc.ts");
const { createSessionCoordination } = await import("../apps/desktop/electron/main/runtime/session-coordination.ts");
const { createEventPersistence } = await import("../apps/desktop/electron/main/runtime/event-persistence.ts");
const { PersistenceOutbox } = await import("../apps/desktop/electron/main/persistence-outbox.ts");

// Rust's Windows known-folder lookup ignores HOME/USERPROFILE. Refuse before
// Host startup rather than risk touching real global agent documents.
if (process.platform === "win32") {
  throw new Error("Submit report E2E requires Linux/macOS HOME isolation; no Host or registry writes were attempted.");
}

const ROOT_TASK = "Find where the permission dialog is rendered and report the path.";
const PROGRESS = "Halfway: reading the fixture note.";
const DRAFT_1 = "Final report: dialog renderer";
const DRAFT_2 = "Final report: dialog renderer is PermissionDialog.tsx";
const FINAL_REPORT = `${DRAFT_2} line 42.`;
const READ_CALL_ID = "read-report-1";
const REPORT_CALL_ID = "report-call-1";
const TASK_CALL_ID = "task-report-1";
const WAIT_CALL_ID = "wait-report-1";
const PARENT_FINAL = "Done: the submitted report was delivered once.";
const Q = String.fromCharCode(34);

const root = mkdtempSync(join(tmpdir(), "pi-submit-report-e2e-"));
const dataDir = join(root, "data");
const homeDir = join(root, "home");
const projectPath = join(root, "project");
for (const path of [dataDir, homeDir, projectPath]) mkdirSync(path);
const notePath = join(projectPath, "notes.md");
writeFileSync(notePath, "fixture note: PermissionDialog.tsx renders the dialog.\n");
const env = {
  ...process.env, HOME: homeDir, USERPROFILE: homeDir, PI_DESKTOP_DATA_DIR: dataDir,
  HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", NO_PROXY: "127.0.0.1,localhost",
};

const host = new Host(resolveHostBinary(), dataDir, { env });
const hostAdapter = {
  call: (method, params, timeoutMs) => host.call(method, params, timeoutMs),
  isAvailable: () => Boolean(host.child) && !host.exited,
};
const outbox = new PersistenceOutbox(dataDir, () => {}, { setTimer: (fn) => setTimeout(fn, 60_000) });
const events = [];
const requests = [];
const fanout = [];
const timeline = [];
const requestSeq = new Map();
const activeTurns = new Map();
const handlers = new Map();
const pending = new Map();
const observers = new Set();
let child, lines, bridge, coordination, eventPersistence;
let sessionId;
let parentRound = 0;
let childRound = 0;
let seq = 0;
let eventError;
let stderr = "";
let eventWork = Promise.resolve();
let sidecarStopped = false;
const changed = () => { for (const check of [...observers]) check(); };
const mark = (entry) => {
  entry.seq = seq;
  seq += 1;
  timeline.push(entry);
  return entry;
};
const seqOf = (entry) => entry?.seq;

function until(predicate, label) {
  if (predicate()) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const finish = (error) => {
      clearTimeout(timer);
      observers.delete(check);
      error ? reject(error) : resolve();
    };
    const check = () => {
      if (eventError) finish(eventError);
      else if (predicate()) finish();
    };
    const timer = setTimeout(() => finish(new Error(
      `${label}\n${stderr}\nHost stderr: ${host.stderr}\n` +
      `Requests: ${JSON.stringify(requests.map((request) => ({ model: request.model, round: request.__round })))}\n` +
      `Events: ${JSON.stringify(timeline.filter((entry) => entry.kind === "event").slice(-30))}`,
    )), 30_000);
    observers.add(check);
    check();
  });
}

function send(message) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
}
function rpc(method, params) {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timeout: ${method}\n${stderr}`));
    }, 15_000);
    pending.set(id, { resolve, reject, timer });
    send({ id, method, params });
  });
}

const sseBase = { object: "chat.completion.chunk", created: 1, model: "fixture" };
function sseChunk(res, delta, finishReason = null, withUsage = false) {
  const choice = { index: 0, delta, finish_reason: finishReason };
  const payload = { ...sseBase, choices: [choice] };
  if (withUsage) payload.usage = { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 };
  res.write(`data: ${JSON.stringify(payload)}\n\n`);
}
function sseEnd(res) {
  sseChunk(res, {}, "stop", true);
  res.end("data: [DONE]\n\n");
}
function sseTools(res, calls) {
  sseChunk(res, { role: "assistant", tool_calls: calls });
  sseChunk(res, {}, "tool_calls", true);
  res.end("data: [DONE]\n\n");
}
function toolEntry(id, name, argumentsText, withIdentity = true) {
  return {
    index: 0,
    ...(withIdentity ? { id, type: "function", function: { name, arguments: argumentsText } } : {}),
    ...(withIdentity ? {} : { function: { arguments: argumentsText } }),
  };
}

async function respondModel(req, res) {
  let body = "";
  for await (const chunk of req) body += chunk;
  const payload = JSON.parse(body);
  const content = payload.messages.filter((message) => message.role === "user").at(-1)?.content;
  const lastUser = typeof content === "string"
    ? content
    : (content ?? []).map((part) => part.text ?? "").join("\n");
  requests.push(payload);
  const entry = mark({ kind: "request", model: payload.model, lastUser: lastUser.slice(0, 140) });
  requestSeq.set(payload, entry.seq);

  if (payload.model === "fixture") {
    parentRound += 1;
    payload.__round = parentRound;
    if (parentRound === 1) {
      sseTools(res, [toolEntry(TASK_CALL_ID, "Task", JSON.stringify({
        agent: "explorer", description: "Trace the dialog renderer", task: ROOT_TASK,
      }))]);
    } else if (parentRound === 2) {
      if (!payload.messages.some((message) => message.role === "tool")) {
        eventError = new Error("Parent requested TaskWait without the Task tool result");
        sseEnd(res);
        changed();
        return;
      }
      sseTools(res, [toolEntry(WAIT_CALL_ID, "TaskWait", JSON.stringify({}))]);
    } else if (parentRound === 3) {
      sseChunk(res, { role: "assistant", content: PARENT_FINAL });
      sseEnd(res);
    } else {
      eventError = new Error(`Fixture unexpectedly repeated the parent request: ${JSON.stringify(payload.messages).slice(-4000)}`);
      sseEnd(res);
    }
  } else if (payload.model === "delegate-fixture") {
    childRound += 1;
    payload.__round = childRound;
    if (childRound === 1) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      sseChunk(res, { role: "assistant", content: PROGRESS });
      sseChunk(res, { tool_calls: [toolEntry(READ_CALL_ID, "Read", JSON.stringify({ path: notePath }))] });
      sseChunk(res, {}, "tool_calls", true);
      res.end("data: [DONE]\n\n");
    } else if (childRound === 2) {
      // Premature end after a tool: no text and no report. The runtime must
      // correct this exact child run inside the same delegation.
      sseEnd(res);
    } else if (childRound === 3) {
      // Three frames under one call id: identity, first decoded draft, then a
      // distinct cumulative draft plus the final ready frame. The last frame's
      // completed arguments carry the report the tool actually receives.
      res.writeHead(200, { "content-type": "text/event-stream" });
      sseChunk(res, { tool_calls: [toolEntry(REPORT_CALL_ID, "SubmitReport", "")] });
      sseChunk(res, { tool_calls: [toolEntry(REPORT_CALL_ID, "SubmitReport", `{${Q}report${Q}:${Q}${DRAFT_1}`, false)] });
      sseChunk(res, { tool_calls: [toolEntry(REPORT_CALL_ID, "SubmitReport", `${DRAFT_2.slice(DRAFT_1.length)}`, false)] });
      sseChunk(res, { tool_calls: [toolEntry(REPORT_CALL_ID, "SubmitReport", `${FINAL_REPORT.slice(DRAFT_2.length)}${Q}}`, false)] });
      sseChunk(res, {}, "tool_calls", true);
      res.end("data: [DONE]\n\n");
    } else {
      eventError = new Error(`Fixture unexpectedly repeated the child request round ${childRound}`);
      sseEnd(res);
    }
  } else {
    eventError = new Error(`Unexpected model: ${payload.model}`);
    sseEnd(res);
  }
  changed();
}

const model = createServer((req, res) => {
  void respondModel(req, res).catch((error) => {
    eventError = error;
    res.destroy();
    changed();
  });
});

const isStaleTerminalEvent = (envelope) => {
  const type = envelope.event.type;
  if (type !== "agent_end" && type !== "error") return false;
  if (envelope.parentToolCallId) return true;
  return !isActiveTurn(envelope.sessionId, envelope.turnId);
};
function isActiveTurn(sessionId, turnId) {
  return typeof turnId === "string" && activeTurns.get(sessionId) === turnId;
}
const emitAgentEvent = (envelope) => {
  if (isStaleTerminalEvent(envelope)) return;
  fanout.push(envelope);
  bridge?.ingest(envelope);
};

async function finishTurn(id, reason, _errorCode, options = {}) {
  const turnId = options.turnId ?? activeTurns.get(id);
  if (!turnId || activeTurns.get(id) !== turnId) return;
  await host.call("session.endTurn", { turnId, status: reason, createNotification: false });
  activeTurns.delete(id);
  bridge?.agentHost.endTurn(id, turnId, reason === "aborted" ? "interrupted" : reason === "error" ? "failed" : "completed");
  changed();
}

async function ingest(envelope) {
  events.push(envelope);
  const entry = mark({
    kind: "event", type: envelope.event.type, toolName: envelope.event.toolName,
    toolCallId: envelope.event.toolCallId, parentToolCallId: envelope.parentToolCallId,
    ...(typeof envelope.event.reportPreview === "string" ? { preview: envelope.event.reportPreview } : {}),
  });
  envelope.seq = entry.seq;
  // Main's event fan-out and its separate persistence pass both run; a child's
  // terminal event is durable history but must never settle the parent's turn.
  if (!isStaleTerminalEvent(envelope)) bridge?.ingest(envelope);
  const persistedMessage = eventPersistence.persistAgentEvent(envelope);
  if (persistedMessage) emitAgentEvent({ ...envelope, event: { type: "message_end", message: persistedMessage } });
  changed();
}

const invoke = (channel, args) => {
  const handler = handlers.get(channel);
  assert.equal(typeof handler, "function", `Missing production Main handler: ${channel}`);
  return handler(...args);
};

const previousWindow = globalThis.window;
try {
  await host.start(PROTOCOL_VERSION);
  await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
  const provider = {
    id: "fixture", name: "Fixture", modelId: "fixture", baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
    apiKey: "", authKind: "none", apiStyle: "openai-chat", supportsReasoning: false,
    supportedThinkingLevels: ["off"],
  };
  child = spawn(process.execPath, [
    fileURLToPath(new URL("../packages/agent-runtime/dist/sidecar.js", import.meta.url)),
  ], { env, stdio: ["pipe", "pipe", "pipe"] });
  child.stderr.on("data", (chunk) => { stderr = (stderr + String(chunk)).slice(-8000); });
  lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    const message = JSON.parse(line);
    if (message.method === "host.proxy") {
      void host.call(message.params.method, message.params.params).then(
        (result) => send({ id: message.id, result }),
        (error) => send({ id: message.id, error: { code: -32000, message: error.message, data: { errorCode: error.errorCode } } }),
      );
    } else if (message.id != null) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      message.error ? entry.reject(new Error(JSON.stringify(message.error))) : entry.resolve(message.result);
    } else if (message.method === "agent.event") {
      eventWork = eventWork.then(() => ingest(message.params)).catch((error) => { eventError = error; changed(); });
    }
  });

  coordination = createSessionCoordination({
    activeTurns, getMainWindow: () => null, getViewingSessionId: () => null,
  });
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host, getSidecar: () => sidecar, getAgentHostBridge: () => bridge,
    logger: { app() {} }, dataDir, activeTurns, activeTurnUsages: new Map(),
    vendorOAuth: { async resolveAuth() { throw new Error("Fixture does not use OAuth"); } },
    agentExtensions: { cancelPrompts() {} }, cancelSessionTools() {},
    // No outbox rows are queued by this harness before launch: the real
    // persistence outbox below owns all event-driven appends.
    persistenceOutbox: {
      async flush() {},
      async waitForSession() { return { remaining: 0, paused: false, failed: 0 }; },
    },
    approvedExecutionIdsBySession: new Map(), claimedExecutionSessions: new Map(),
    acquireSessionOperation: coordination.acquireSessionOperation,
    isTurnDispatchable: coordination.isTurnDispatchable,
    lockAbortReason: coordination.lockAbortReason, finishTurn,
    async resolveAgentRuntimeLaunch(id) {
      return {
        providerId: provider.id, modelId: provider.modelId, projectPath,
        sidecarParams: {
          sessionId: id, mode: "agent", provider, projectPath, thinkingLevel: "off",
          commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
          subagentProviders: { "fixture/delegate-fixture": { ...provider, modelId: "delegate-fixture" } },
          subagents: [{
            name: "explorer", description: "Fixture explorer", tools: ["Read"],
            prompt: "Find the answer and report it.",
            source: "builtin", model: { providerId: "fixture", modelId: "delegate-fixture" },
          }],
        },
      };
    },
    emitAgentEvent, setNotificationViewingSessionId() {},
    async optionalWorkspaceRoot() { return projectPath; },
    composerCommandService: { async buildComposerCommands() { return []; } },
    async loadComposerTemplatesCached() { return []; },
    async finishApprovedExecution() {}, async dispatchApprovedPlan() {}, async dispatchExecutionForProposal() {},
  });
  bridge = createAgentHostBridge({
    channels: IPC.invoke, getHost: () => host, invoke,
    isSessionBusy: coordination.isSessionBusy, log() {}, onQueueChange() {},
  });
  await bridge.agentHost.start();

  const sidecar = { call: rpc, setProjectInstructionRoot() {}, clearProjectInstructionRoot() {}, clearVendorAuthBindings() {} };
  eventPersistence = createEventPersistence({
    runtimeState: { host: hostAdapter },
    steeringReplies: new Set(),
    activeTurns,
    activeToolCalls: new Map(),
    activeToolCallKey: (session, callId) => `${session}:${callId}`,
    inflightCheckpointer: { observe() {}, async flush() {}, settleIf() {} },
    persistenceOutbox: outbox,
    addActiveTurnUsage() {},
    logger: { app() {} },
    finishTurn,
    isStaleTerminalEvent,
    emitAgentEvent,
  });

  sessionId = (await host.call("session.create", {
    title: "Submit report fixture", mode: "agent", projectPath,
  })).session.id;

  await host.call("session.configure", { id: sessionId, mode: "agent", permissionMode: "auto" });
  await invoke(IPC.invoke.agentPrompt, [{ sessionId, content: "Delegate and report." }]);
  await until(() => activeTurns.has(sessionId) === false, "Parent turn did not settle after the submitted report");
  await eventWork;
  await eventPersistence.flush();
  await outbox.flush(() => hostAdapter);

  // ---- ordering and the live event chain -----------------------------------
  const parentRequests = requests.filter((request) => request.model === "fixture");
  const childRequests = requests.filter((request) => request.model === "delegate-fixture");
  assert.deepEqual(parentRequests.map((request) => request.__round), [1, 2, 3]);
  assert.deepEqual(childRequests.map((request) => request.__round), [1, 2, 3]);

  const waitStart = events.find((entry) => !entry.parentToolCallId &&
    entry.event.type === "tool_start" && entry.event.toolName === "TaskWait");
  assert.ok(waitStart, "Parent did not call TaskWait");
  const correctionText = JSON.stringify(childRequests[2]);
  const CORRECTION = "[Report not submitted]\nIf there\'s more to do, keep working. When you\'re done, call `SubmitReport` on its own to submit your final report.";
  assert.match(correctionText, /\[Report not submitted\]\\nIf there's more to do, keep working\. When you're done, call `SubmitReport` on its own to submit your final report\./);
  assert.equal(countOf(correctionText, "[Report not submitted]"), 1,
    "The first continuation request must carry exactly one correction");
  assert.match(correctionText, new RegExp(ROOT_TASK.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.match(correctionText, /fixture note: PermissionDialog\.tsx/);
  assert.ok(seqOf(waitStart) < requestSeq.get(childRequests[2]),
    `TaskWait started before the child was corrected: wait=${seqOf(waitStart)} correction=${requestSeq.get(childRequests[2])}`);

  const prepares = events.filter((entry) => entry.parentToolCallId &&
    entry.event.type === "tool_prepare" && entry.event.toolCallId === REPORT_CALL_ID);
  const previews = prepares.filter((entry) => typeof entry.event.reportPreview === "string" && entry.event.reportPreview.trim());
  assert.ok(previews.length >= 2, "Expected two distinct SubmitReport previews before tool_start");
  assert.equal(previews[0].event.reportPreview, DRAFT_1);
  assert.equal(previews[1].event.reportPreview, DRAFT_2);
  assert.notEqual(previews[0].event.reportPreview, previews[1].event.reportPreview);
  assert.ok(previews[1].event.reportPreview.startsWith(previews[0].event.reportPreview));
  assert.equal(new Set(previews.map((entry) => entry.event.toolCallId)).size, 1);
  assert.equal(previews[0].event.toolName, "SubmitReport");
  const reportStart = events.find((entry) => entry.parentToolCallId &&
    entry.event.type === "tool_start" && entry.event.toolCallId === REPORT_CALL_ID);
  assert.ok(reportStart, "SubmitReport never executed");
  assert.ok(previews.every((entry) => seqOf(entry) < seqOf(reportStart)),
    "A reportPreview frame arrived after tool_start");

  const acceptedEnds = events.filter((entry) => entry.parentToolCallId &&
    entry.event.type === "tool_end" && entry.event.toolCallId === REPORT_CALL_ID);
  assert.equal(acceptedEnds.length, 1);
  assert.equal(acceptedEnds[0].event.result?.details?.accepted, true);
  assert.ok(seqOf(reportStart) < seqOf(acceptedEnds[0]));
  assert.ok(requestSeq.get(childRequests[2]) < seqOf(previews[0]),
    "The previews were emitted after the corrective continuation reached the child");

  const waitEnd = events.find((entry) => !entry.parentToolCallId &&
    entry.event.type === "tool_end" && entry.event.toolCallId === WAIT_CALL_ID);
  assert.ok(waitEnd, "TaskWait never returned");
  const waitResult = waitEnd.event.result;
  const waitPayload = JSON.stringify(waitResult);
  const waitText = (waitResult.content ?? [])
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("\n");
  // One accepted report means one delegation block in the model-facing text;
  // `details.delegations[].report` is the deliberately repeated structured
  // mirror of that same delivered report, not a second delivery.
  assert.equal(countOf(waitText, FINAL_REPORT), 1, `TaskWait body must carry the submitted report once: ${waitText}`);
  assert.equal(countOf(waitPayload, PROGRESS), 0, "Progress prose reached the parent result");
  assert.equal(countOf(waitPayload, "reportPreview"), 0, "A draft preview reached the parent result");
  const waitDelegations = waitResult.details?.delegations ?? [];
  assert.equal(waitDelegations.length, 1, "TaskWait returned more than one accepted delegation result");
  assert.deepEqual(waitDelegations.map((entry) => entry.report), [FINAL_REPORT]);
  assert.deepEqual(waitResult.details?.includedDelegationIds, [waitDelegations[0].delegationId]);
  const parentFinal = events.find((entry) => !entry.parentToolCallId &&
    entry.event.type === "message_end" && entry.event.message?.content === PARENT_FINAL);
  assert.ok(parentFinal, "Parent did not finish after TaskWait");
  assert.ok(seqOf(waitEnd) < seqOf(parentFinal));
  assert.equal(countOf(JSON.stringify(parentFinal.event.message), PROGRESS), 0);

  // ---- persisted host transcript, then a real host restart ------------------
  const before = await host.call("session.get", { id: sessionId });
  const rows = before.session.messages;
  const reportRows = rows.filter((row) => row.toolName === "SubmitReport" && row.toolCallId === REPORT_CALL_ID);
  assert.equal(reportRows.length, 1, "Expected exactly one persisted SubmitReport row");
  assert.equal(reportRows[0].toolResult?.details?.accepted, true);
  const persisted = JSON.stringify(rows);
  assert.equal(countOf(persisted, '"reportPreview"'), 0, "A draft preview was persisted");
  assert.equal(rows.filter((row) => row.toolStatus === "preparing").length, 0);
  assert.equal(countOf(persisted, PROGRESS), 1, "Only the delegate's own transcript keeps progress prose");
  assert.equal(rows.find((row) => row.parentToolCallId && row.content === PROGRESS)?.agentName, "explorer");
  const parentRows = rows.filter((row) => !row.parentToolCallId);
  const parentPayload = JSON.stringify(parentRows);
  assert.equal(countOf(parentPayload, PROGRESS), 0, "Progress prose reached a parent row");
  assert.equal(countOf(parentPayload, "reportPreview"), 0, "A draft preview reached the parent transcript");
  // One accepted TaskWait row stores both a serialized result in `content`
  // and the structured `toolResult`; each mirrors the same delegation result.
  const waitRows = parentRows.filter((row) => row.toolName === "TaskWait");
  assert.equal(waitRows.length, 1, "Expected exactly one persisted TaskWait row");
  const waitRowResult = waitRows[0].toolResult;
  const waitRowDelegations = waitRowResult?.details?.delegations ?? [];
  assert.equal(waitRowDelegations.length, 1, "Expected one accepted delegation in the persisted TaskWait row");
  assert.deepEqual(waitRowDelegations.map((entry) => entry.report), [FINAL_REPORT]);
  const waitRowText = (waitRowResult?.content ?? [])
    .filter((part) => part?.type === "text")
    .map((part) => part.text)
    .join("\n");
  assert.equal(countOf(waitRowText, FINAL_REPORT), 1, "Persisted TaskWait body carries the report once");

  await stopSidecar();
  model.closeAllConnections();
  await new Promise((resolve) => model.close(resolve));
  await host.restart(PROTOCOL_VERSION);
  const reopened = await host.call("session.get", { id: sessionId });
  assert.deepEqual(reopened.session.messages, rows, "Reopened host transcript differs from the settled one");
  console.log("PASS SubmitReport full host journey: same child corrected; two decoded previews before tool_start; " +
    "one accepted report in TaskWait and the persisted transcript; no draft or progress in parent rows; " +
    "transcript identical after a real host restart");
  console.log(`Host: ${host.binary} | base: ${baseRef()} | source: ${process.execPath} + built worktree dist`);
} finally {
  globalThis.window = previousWindow;
  await eventWork.catch(() => {});
  for (const entry of pending.values()) clearTimeout(entry.timer);
  await stopSidecar();
  model.closeAllConnections();
  await new Promise((resolve) => model.close(resolve));
  outbox.dispose();
  await host.stop();
  rmSync(root, { recursive: true, force: true });
}

async function stopSidecar() {
  if (sidecarStopped || !child) return;
  sidecarStopped = true;
  lines?.close();
  if (child.exitCode === null && child.signalCode === null) {
    const exited = new Promise((resolve) => child.once("exit", resolve));
    child.kill();
    await exited;
  }
}

function countOf(text, needle) {
  return text.split(needle).length - 1;
}

function baseRef() {
  try {
  return execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unavailable";
  }
}
