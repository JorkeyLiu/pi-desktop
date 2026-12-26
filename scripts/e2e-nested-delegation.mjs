/**
 * Production-path nested-delegation E2E (ADR 0353 scenarios, ADR 0354
 * unified semantics). Headless lower-level evidence, NOT Product E2E: agents
 * are fixture-defined through `fixtureAgentCatalog` (scripts/e2e/
 * unified-agent-fixture.mjs) — the product suite creates agents through the
 * UI instead. Definitions carry no permission/canDelegate/inheritTools or
 * depth field; delegation candidacy derives from the organization forest
 * and there is no depth cap; permission is the environment session value.
 *
 * Real built DesktopAgentRuntime + real Task/TaskWait/TaskList/TaskStop/
 * TaskSteer tool surface + real filesystem tool side effects in a throwaway
 * git project, against a deterministic loopback scripted model
 * (scripts/e2e/nested-delegation-model.mjs). No fake SubagentRun queues, no
 * Electron, no user app/provider/paid API, no verify:ui:*.
 *
 * Optional host stage (PI_NESTED_DELEGATION_HOST_BIN or a worktree-built
 * target/debug host-core): real NDJSON/SQLite/Git nested delegate worktree
 * create/settle/merge lineage. Without a binary it is recorded NOT RUN.
 *
 * Env: PI_NESTED_DELEGATION_HOST_BIN, PI_NESTED_DELEGATION_ONLY=<ids csv>
 * Exit: 0 when no FAIL checks (NOT RUN host stage does not fail the run).
 */
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopAgentRuntime } from "../packages/agent-runtime/dist/runtime.js";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import {
  createNestedDelegationModel,
  latestToolResultText,
  toolResultText,
} from "./e2e/nested-delegation-model.mjs";
import {
  FIXTURE_ROOT_AGENT,
  fixtureAgentCatalog,
  fixtureDescendants,
  hasOnlyUnifiedDefinitionFields,
  runtimeAgentFields,
} from "./e2e/unified-agent-fixture.mjs";

const ONLY = new Set((process.env.PI_NESTED_DELEGATION_ONLY ?? "").split(",").map((s) => s.trim()).filter(Boolean));
const results = [];
function check(id, label, ok, detail = "") {
  const status = ok === null ? "SKIP" : ok ? "PASS" : "FAIL";
  results.push({ id, label, status, detail });
  console.log(`${status}  [${id}] ${label}${detail ? ` — ${String(detail).slice(0, 400)}` : ""}`);
}
function gate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, label, ms = 20_000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return;
    await delay(10);
  }
  throw new Error(`timed out waiting for ${label}`);
}
function uuids(text) {
  return [...String(text).matchAll(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi)].map((m) => m[0]);
}

async function startServer(model) {
  const server = createServer(model.handler);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}
async function stopServer(server) {
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
}

function makeRuntime({ baseUrl, sessionId, projectPath, catalog, hostCalls, events, history, sessionPermissionScope, rootApiStyle }) {
  const provider = (modelId, apiStyle = "openai-chat") => ({
    id: "fixture", name: "Fixture", modelId, baseUrl,
    apiKey: "", authKind: "none", apiStyle,
    supportsReasoning: false, supportedThinkingLevels: ["off"],
  });
  return new DesktopAgentRuntime({
    sessionId,
    mode: "agent",
    provider: provider("parent", rootApiStyle),
    thinkingLevel: "off",
    projectPath,
    // Unified launch contract (ADR 0354): ONLY the canonical root
    // `agentDefinition` plus the full `agentCatalog` cross to the runtime;
    // there is no legacy delegate-list echo. The session permission scope
    // is the environment's effective session value, seeded exactly as
    // production launch does and never widened per definition.
    ...(sessionPermissionScope ? { sessionPermissionScope } : {}),
    ...runtimeAgentFields(catalog),
    history,
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    subagentProviders: {
      "fixture/worker": provider("worker"),
      "fixture/nexus": provider("nexus"),
      "fixture/middle": provider("middle"),
      "fixture/auditor": provider("auditor"),
    },
    host: {
      onNotification: () => () => {},
      call: async (method, params = {}) => {
        hostCalls?.push({ method, params });
        if (method === "project.instructions.resolve") return { entries: [] };
        if (method === "tools.execute") {
          const tool = params.toolName;
          // Production host resolves the call under the environment's
          // effective session permission scope the runtime sends; mirror
          // that contract at this boundary. There is no per-definition
          // scope any more: `ask` requires approval for mutations/shell,
          // `accept-edits` approves file edits but not shell, `auto` (or an
          // absent scope, which production never widens) proceeds.
          if (params.permissionScope === "ask" && ["Write", "Edit", "Bash"].includes(tool)) {
            return { ok: false, content: { errorCode: "PERMISSION_DENIED", message: `permission ask: ${tool} requires approval` } };
          }
          if (params.permissionScope === "accept-edits" && tool === "Bash") {
            return { ok: false, content: { errorCode: "PERMISSION_DENIED", message: `permission accept-edits: ${tool} requires approval` } };
          }
          try {
            if (tool === "Read") {
              return { ok: true, content: { path: params.args.path, text: readFileSync(join(projectPath, params.args.path), "utf8") } };
            }
            if (tool === "Write") {
              writeFileSync(join(projectPath, params.args.path), params.args.content ?? params.args.text ?? "");
              return { ok: true, content: { path: params.args.path, written: true } };
            }
          } catch (error) {
            return { ok: false, content: String(error) };
          }
          return { ok: true, content: "fixture-tool-result" };
        }
        return {};
      },
    },
    onEvent: (envelope) => {
      events?.push(envelope);
    },
  });
}

// Test assembly only (NOT Product E2E): unified fixture definitions plus an
// organization forest, injected as one `AgentCatalog`. `nexus` is a pure
// coordinator (`tools: []` = no ordinary tools) that may delegate only
// because the forest gives it a reachable descendant; `explorer` has no
// descendants and therefore no delegation tools. There is no depth rule:
// the same chain shape extends past level 2 (see S12). Definitions carry
// no permission field — permission is the environment session value.
const NEXUS = (extra = {}) => ({
  id: "nexus", name: "Nexus", description: "Coordinates subagents and synthesizes reports.",
  tools: [], prompt: "Decompose and delegate separable work, then synthesize.",
  scope: "global", model: { providerId: "fixture", modelId: "nexus" }, ...extra,
});
const LEAF = (extra = {}) => ({
  id: "explorer", name: "Explorer", description: "Search the workspace and report findings.",
  tools: ["Read", "Write"], prompt: "Report findings.", scope: "global",
  model: { providerId: "fixture", modelId: "worker" }, ...extra,
});
// default (root) -> nexus -> explorer. The root itself is prepended by
// fixtureAgentCatalog; the forest records every fixture parent edge.
const PARENTS = { nexus: "default", explorer: "nexus" };
const catalogFor = (agents, parents = PARENTS) => fixtureAgentCatalog(agents, parents);

async function runScenario(id, fn) {
  if (ONLY.size && !ONLY.has(id)) return;
  const projectPath = mkdtempSync(join(tmpdir(), `pi-nested-${id}-`));
  execFileSync("git", ["init", "-q"], { cwd: projectPath });
  writeFileSync(join(projectPath, "notes.md"), "alpha finding\n");
  let server;
  let runtime;
  const ctx = { projectPath, hostCalls: [], events: [], modelState: null,
    setRuntime: (r) => { runtime = r; }, setServer: (s) => { server = s; } };
  try {
    await fn(ctx);
  } catch (error) {
    check(id, `${id} scenario completed`, false, String(error?.stack ?? error).slice(0, 600));
  } finally {
    try { await runtime?.dispose(); } catch { /* dispose best effort in cleanup */ }
    if (server) await stopServer(server).catch(() => {});
    rmSync(projectPath, { recursive: true, force: true });
  }
}

function boundedPrompt(runtime, text, ms = 30_000) {
  return Promise.race([
    runtime.prompt(text),
    delay(ms).then(() => { throw new Error("prompt timed out"); }),
  ]);
}

// S1: base Main -> Sub compatibility, explicit TaskWait consumes report once.
await runScenario("S1", async (ctx) => {
  const leafMarker = "LEAF-REPORT-S1";
  let parentStage = 0;
  const model = createNestedDelegationModel((record) => {
    if (record.model === "worker") return { text: `done ${leafMarker}` };
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s1-task", name: "Task", args: { agent: "explorer", task: "Summarize notes" } }] }; }
    if (latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s1-wait", name: "TaskWait", args: {} }] }; }
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s1", projectPath: ctx.projectPath, catalog: catalogFor([LEAF()], { explorer: "default" }), hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Ask explorer to summarize the notes");
  const parentReqs = model.state.requests.filter((r) => r.model === "parent" && r.raw.includes(leafMarker));
  check("S1", "base Main->Sub explicit wait delivers report into a later parent model request",
    parentReqs.length >= 1 && model.state.errors.length === 0,
    `models=${model.state.requests.map((r) => r.model).join("->")}`);
});

// S2: mixed Main->Nexus->Sub across branches, explicit wait, synthesis consumed by Main.
await runScenario("S2", async (ctx) => {
  const synth = "NEXUS-SYNTHESIS-S2";
  let parentStage = 0; let nexusStage = 0;
  const model = createNestedDelegationModel((record) => {
    if (record.model === "worker") {
      const branch = record.raw.includes("branch-B") ? "B" : "A";
      return { text: `LEAF-REPORT-${branch}-S2` };
    }
    if (record.model === "nexus") {
      if (nexusStage === 0) {
        nexusStage = 1;
        return { calls: [
          { id: "s2-ta", name: "Task", args: { agent: "explorer", task: "investigate branch-A" } },
          { id: "s2-tb", name: "Task", args: { agent: "explorer", task: "investigate branch-B" } },
        ] };
      }
      if (nexusStage === 1 && toolResultText(record, "Task")) { nexusStage = 2; return { calls: [{ id: "s2-wait", name: "TaskWait", args: {} }] }; }
      return { text: `synthesis ${synth}` };
    }
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s2-task", name: "Task", args: { agent: "nexus", task: "coordinate both branches" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s2-wait", name: "TaskWait", args: {} }] }; }
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s2", projectPath: ctx.projectPath, catalog: catalogFor([NEXUS(), LEAF()]), hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Coordinate a two-branch investigation");
  const parentAfterWait = model.state.requests.filter((r) => r.model === "parent");
  const synthInParentRequest = parentAfterWait.some((r) => r.raw.includes(synth));
  const synthCountInFinalParentRequest = parentAfterWait.at(-1)?.raw.split(synth).length - 1 >= 1;
  const leafReportsInParent = parentAfterWait.some((r) => r.raw.includes("LEAF-REPORT-A-S2"));
  // Deliveries, not raw string occurrences (cumulative history replays the
  // marker): the model fixture harvests each tool result into exactly one
  // record, so counting parent records whose NEW Task/TaskWait results
  // carry the marker proves consume-exactly-once.
  const synthDeliveries = parentAfterWait.filter((r) =>
    [...r.toolResults.values()].some((e) => ["Task", "TaskWait"].includes(e.name) && e.text.includes(synth))).length;
  check("S2", "explicit wait: nexus synthesis unique marker observed in actual Main model request, leaf reports stay with nexus",
    synthInParentRequest && synthCountInFinalParentRequest && synthDeliveries === 1 && !leafReportsInParent && model.state.errors.length === 0,
    `synthDeliveries=${synthDeliveries} synthInParent=${synthInParentRequest} leafInParent=${leafReportsInParent} models=${model.state.requests.map((r) => r.model).join("->")}`);
  // Visible-business-event regression (not raw request/history strings,
  // which legitimately replay and may leave reports unread): after Nexus's
  // explicit TaskWait succeeds, the Nexus run must show exactly the one
  // synthesis answer to that wait — no extra visible user-role leaf report
  // and no second Nexus model answer re-delivering the same synthesis.
  const visibleText = (m) => (typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? ""));
  // Execution-identity chain (main unchanged; model wire ids stay
  // original): root Task start (agent/task params) -> Nexus run -> the
  // Nexus TaskWait start under it -> that execution's tool_end. EVERY
  // Task/TaskWait start and wait end in the run is enumerated and
  // partitioned by envelope lineage, so a Nexus wait that lands
  // top-level or under another parent cannot hide behind a
  // correct-parent filter (and the Nexus wait is never confused with
  // Main's same-original-id "s2-wait").
  const s2TaskStarts = ctx.events.filter((e) => e.event?.type === "tool_start" && e.event?.toolName === "Task");
  const s2RootStarts = s2TaskStarts.filter((e) => e.event.args?.agent === "nexus" && e.event.args?.task === "coordinate both branches");
  const nexusExec = s2RootStarts.length === 1 ? s2RootStarts[0].event.toolCallId : null;
  const s2NexusTaskStarts = s2TaskStarts.filter((e) => e.agentName === "Nexus");
  const s2NexusTaskOk = s2NexusTaskStarts.length === 2 && s2NexusTaskStarts.every((e) => e.parentToolCallId === nexusExec)
    && ["investigate branch-A", "investigate branch-B"].every((t) => s2NexusTaskStarts.filter((e) => e.event.args?.agent === "explorer" && e.event.args?.task === t).length === 1);
  const s2WaitStarts = ctx.events.filter((e) => e.event?.type === "tool_start" && e.event?.toolName === "TaskWait");
  const s2NexusWaitStarts = s2WaitStarts.filter((e) => e.agentName === "Nexus" && e.parentToolCallId === nexusExec);
  const nexusWaitExec = s2NexusWaitStarts.length === 1 ? s2NexusWaitStarts[0].event.toolCallId : null;
  const nexusWaitStartIdx = s2NexusWaitStarts.length === 1 ? ctx.events.indexOf(s2NexusWaitStarts[0]) : -1;
  const s2WaitExecIds = s2WaitStarts.map((e) => e.event.toolCallId);
  const s2WaitEnds = ctx.events.filter((e) => e.event?.type === "tool_end" && s2WaitExecIds.includes(e.event.toolCallId));
  const s2NexusWaitEnds = s2WaitEnds.filter((e) => e.agentName === "Nexus" && e.parentToolCallId === nexusExec && e.event.toolCallId === nexusWaitExec && !e.event?.isError);
  const nexusWaitEndIdx = s2NexusWaitEnds.length === 1 ? ctx.events.indexOf(s2NexusWaitEnds[0]) : -1;
  const s2ChainOk = Boolean(nexusExec && nexusWaitExec) && nexusExec !== nexusWaitExec
    && s2RootStarts.length === 1 && s2RootStarts[0].parentToolCallId == null
    && s2NexusTaskOk && s2WaitStarts.length === 2 && s2NexusWaitStarts.length === 1
    && s2WaitEnds.length === 2 && s2NexusWaitEnds.length === 1
    && nexusWaitStartIdx >= 0 && nexusWaitEndIdx > nexusWaitStartIdx;
  const nexusSynthAnswersAfterWait = ctx.events.filter((e, i) => nexusWaitEndIdx >= 0 && i > nexusWaitEndIdx && e.agentName === "Nexus" && e.parentToolCallId === nexusExec && e.event?.type === "message_end" && e.event?.message?.role === "assistant" && visibleText(e.event.message).includes(synth)).length;
  const allSynthAnswers = ctx.events.filter((e) => e.event?.type === "message_end" && e.event?.message?.role === "assistant" && visibleText(e.event.message).includes(synth)).length;
  const nexusImplicitUserReports = ctx.events.filter((e) => e.event?.type === "message_end" && e.event?.message?.role === "user" && /LEAF-REPORT-[AB]-S2/.test(visibleText(e.event.message))).length;
  check("S2", "explicit Nexus TaskWait success adds no implicit user report or extra Nexus answer (visible events)",
    s2ChainOk && nexusWaitEndIdx >= 0 && nexusImplicitUserReports === 0 && nexusSynthAnswersAfterWait === 1 && allSynthAnswers === 1,
    `nexusWaitEndIdx=${nexusWaitEndIdx} nexusExec=${nexusExec} nexusWaitExec=${nexusWaitExec} waitStarts=${s2WaitStarts.length} waitEnds=${s2WaitEnds.length} implicitUserReports=${nexusImplicitUserReports} synthAnswersAfterWait=${nexusSynthAnswersAfterWait} allSynthAnswers=${allSynthAnswers}`);
  // Scoped list visibility: root TaskList stage is covered by S5; here assert tool gating.
  const nexusReq = model.state.requests.find((r) => r.model === "nexus");
  const leafReq = model.state.requests.find((r) => r.model === "worker");
  check("S2", "tools: [] coordinator still receives delegation tools from the forest; descendantless leaf receives none",
    ["Task", "TaskWait"].every((t) => nexusReq?.toolNames.includes(t)) && !(leafReq?.toolNames ?? []).includes("Task"),
    `nexus=${nexusReq?.toolNames.join(",")} leaf=${leafReq?.toolNames.join(",")}`);
});

// S3: implicit nexus return — nexus ends turn without TaskWait; finalization must re-enter nexus.
await runScenario("S3", async (ctx) => {
  const synth = "NEXUS-IMPLICIT-SYNTH-S3";
  const leafGate = gate();
  let parentStage = 0; let nexusStage = 0; let preliminarySent = false;
  const model = createNestedDelegationModel(async (record) => {
    if (record.model === "worker") {
      await leafGate.promise;
      return { text: "LEAF-REPORT-S3" };
    }
    if (record.model === "nexus") {
      if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "s3-task", name: "Task", args: { agent: "explorer", task: "investigate" } }] }; }
      if (nexusStage === 1 && latestToolResultText(record, "Task")) {
        nexusStage = 2; preliminarySent = true;
        queueMicrotask(() => leafGate.release());
        return { text: "PRELIMINARY-S3 not synthesized yet" };
      }
      if (record.raw.includes("LEAF-REPORT-S3")) return { text: `synthesis ${synth}` };
      return { text: "PRELIMINARY-S3 not synthesized yet" };
    }
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s3-task", name: "Task", args: { agent: "nexus", task: "coordinate" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s3-wait", name: "TaskWait", args: {} }] }; }
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s3", projectPath: ctx.projectPath, catalog: catalogFor([NEXUS(), LEAF()]), hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Coordinate the investigation to completion");
  const parentReqs = model.state.requests.filter((r) => r.model === "parent");
  const synthSeenByMain = parentReqs.some((r) => r.raw.includes(synth));
  const preliminaryAsReport = parentReqs.some((r) => /TaskWait/.test(r.raw) && r.raw.includes("PRELIMINARY-S3") && !r.raw.includes(synth));
  check("S3", "implicit nexus return re-enters nexus; Main consumes synthesis (not preliminary) once",
    preliminarySent && synthSeenByMain && !preliminaryAsReport,
    `synthSeenByMain=${synthSeenByMain} preliminaryAsReport=${preliminaryAsReport} models=${model.state.requests.map((r) => r.model).join("->")}`);
});

// S4: direct-parent context — nested leaf reads nexus conversation, not root.
await runScenario("S4", async (ctx) => {
  let parentStage = 0; let nexusStage = 0; let leafReadResult = "";
  const model = createNestedDelegationModel((record) => {
    if (record.model === "worker") {
      const rpc = latestToolResultText(record, "ReadParentConversation");
      if (rpc) { leafReadResult = rpc; return { text: rpc.includes("NEXUS-CONTEXT-S4") ? "LEAF-SAW-NEXUS-S4" : "LEAF-NOTFOUND-S4" }; }
      return { calls: [{ id: "s4-rpc", name: "ReadParentConversation", args: {} }] };
    }
    if (record.model === "nexus") {
      if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "s4-task", name: "Task", args: { agent: "explorer", task: "read your direct parent context" } }] }; }
      if (nexusStage === 1 && toolResultText(record, "Task")) { nexusStage = 2; return { calls: [{ id: "s4-wait", name: "TaskWait", args: {} }] }; }
      return { text: "nexus synthesis S4" };
    }
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s4-task", name: "Task", args: { agent: "nexus", task: "delegate the read (NEXUS-CONTEXT-S4)" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s4-wait", name: "TaskWait", args: {} }] }; }
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s4", projectPath: ctx.projectPath, catalog: catalogFor([NEXUS(), LEAF()]), hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Root-only marker ROOT-CONTEXT-S4: delegate a parent-context read");
  check("S4", "nested leaf ReadParentConversation returns direct-parent (nexus) context, not root context",
    leafReadResult.includes("NEXUS-CONTEXT-S4") && !leafReadResult.includes("ROOT-CONTEXT-S4"),
    `readResult=${leafReadResult.slice(0, 300)}`);
});

// S5: cross-branch / direct-child scoping via TaskList harvest.
await runScenario("S5", async (ctx) => {
  const leafGate = gate();
  let parentStage = 0; let nexusStage = 0; let rootListText = ""; let leafIds = [];
  const model = createNestedDelegationModel(async (record) => {
    if (record.model === "worker") { await leafGate.promise; return { text: "LEAF-REPORT-S5" }; }
    if (record.model === "nexus") {
      if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "s5-task", name: "Task", args: { agent: "explorer", task: "branch work" } }] }; }
      if (nexusStage === 1 && toolResultText(record, "Task")) { nexusStage = 2; return { calls: [{ id: "s5-wait", name: "TaskWait", args: {} }] }; }
      return { text: "nexus done S5" };
    }
    const taskText = toolResultText(record, "Task");
    if (taskText) leafIds = [...new Set([...leafIds, ...uuids(taskText)])];
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s5-task", name: "Task", args: { agent: "nexus", task: "coordinate branch" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) {
      parentStage = 2;
      queueMicrotask(() => leafGate.release());
      return { calls: [{ id: "s5-list", name: "TaskList", args: {} }] };
    }
    const listText = latestToolResultText(record, "TaskList");
    if (listText && parentStage === 2) { parentStage = 3; rootListText = listText; return { calls: [{ id: "s5-wait", name: "TaskWait", args: {} }] }; }
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s5", projectPath: ctx.projectPath, catalog: catalogFor([NEXUS(), LEAF()]), hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Coordinate branch work, then list only your direct children");
  const rootListIds = uuids(rootListText);
  const leafInRootList = leafIds.some((id) => rootListText.includes(id) && id !== rootListIds[0]);
  // Leaf ids harvested from nexus Task results are visible to the script; the
  // root list must name the nexus only (direct child), never the leaf.
  const nexusIds = model.state.requests
    .filter((r) => r.model === "parent")
    .flatMap((r) => uuids(toolResultText(r, "Task")));
  const nonNexusInRootList = rootListIds.filter((id) => !nexusIds.includes(id));
  check("S5", "cross-branch refusal: root TaskList shows direct children only (no leaf ids)",
    rootListText.length > 0 && nonNexusInRootList.length === 0 && !leafInRootList,
    `rootListIds=${[...new Set(rootListIds)].join(",")} nexusIds=${nexusIds.join(",")} list=${rootListText.slice(0, 300)}`);
});

// S6: cascade cancel during creation — stopping nexus settles held leaf, no orphans.
await runScenario("S6", async (ctx) => {
  const leafGate = gate();
  let parentStage = 0; let nexusStage = 0; let nexusId = null;
  const model = createNestedDelegationModel(async (record) => {
    if (record.model === "worker") { await leafGate.promise; return { text: "LEAF-S6" }; }
    if (record.model === "nexus") {
      if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "s6-task", name: "Task", args: { agent: "explorer", task: "held leaf work" } }] }; }
      return { text: "nexus S6" };
    }
    const taskText = latestToolResultText(record, "Task");
    if (taskText && !nexusId) nexusId = uuids(taskText)[0] ?? null;
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s6-task", name: "Task", args: { agent: "nexus", task: "coordinate held work" } }] }; }
    if (parentStage === 1 && nexusId) {
      parentStage = 2;
      return { calls: [{ id: "s6-stop", name: "TaskStop", args: { delegationIds: [nexusId] } }] };
    }
    if (latestToolResultText(record, "TaskStop")) { leafGate.release(); return { text: "stopped" }; }
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s6", projectPath: ctx.projectPath, catalog: catalogFor([NEXUS(), LEAF()]), hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Coordinate held work then stop the coordinator");
  const status = runtime.getStatus?.() ?? {};
  const executing = status.executingDelegationIds ?? [];
  check("S6", "cascade stop during leaf activity settles chain with no executing orphans",
    executing.length === 0 && model.state.errors.length === 0,
    `executing=${JSON.stringify(executing)} status=${JSON.stringify(status).slice(0, 300)}`);
});

// S7: working-cap exhaustion under the current contract (ADR 0354;
// packages/agent-runtime/src/agent-organization.ts): only runs doing
// their own work hold one of MAX_PARALLEL_WORKING_DELEGATIONS (10)
// slots — a coordinator blocked on its direct children holds none
// (`recordHoldsWorkingSlot`) — and admission refuses explicitly at the
// cap (`tryAdmitWorkingSpawn`/`workingCapErrorText`): no queueing, no
// stock-count shortcut. Nexus therefore launches sequentially: its
// slot frees once leaf 1 runs, leaves 1..10 hold the 10 working slots,
// and does not deadlock (the refusal is observed in-band, then the
// gated leaves are released to finish).
// One launch per turn keeps every admission decision observing all
// records registered so far (a single parallel batch races the checks
// before records register, which is admission timing, not the cap).
await runScenario("S7", async (ctx) => {
  const leafGate = gate();
  let parentStage = 0; let nexusStage = 0; let capResult = ""; let workerReqsAtCap = -1;
  const model = createNestedDelegationModel(async (record) => {
    if (record.model === "worker") { await leafGate.promise; return { text: "LEAF-S7" }; }
    if (record.model === "nexus") {
      // After the cap is observed once, stay settled: leaf completions
      // re-enter this session, and launching again would re-hit the cap.
      if (nexusStage === 99) return { text: "cap reached" };
      const latest = latestToolResultText(record, "Task");
      if (/already doing work/i.test(latest)) {
        capResult = latest; nexusStage = 99;
        workerReqsAtCap = model.state.requests.filter((r) => r.model === "worker").length;
        leafGate.release();
        return { text: "cap reached" };
      }
      nexusStage += 1;
      return { calls: [{ id: `s7-t${nexusStage}`, name: "Task", args: { agent: "explorer", task: `leaf ${nexusStage}` } }] };
    }
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s7-task", name: "Task", args: { agent: "nexus", task: "spawn many leaves" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s7-wait", name: "TaskWait", args: {} }] }; }
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s7", projectPath: ctx.projectPath, catalog: catalogFor([NEXUS(), LEAF()]), hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Fan out to the working cap and beyond");
  const executing = runtime.getStatus?.().executingDelegationIds ?? [];
  check("S7", "working cap refuses the 11th concurrent working launch without deadlock (waiting coordinator holds no slot)",
    /10 delegations are already doing work/.test(capResult) && workerReqsAtCap === 10 && executing.length === 0,
    `cap=${capResult.slice(0, 300)} workerReqsAtCap=${workerReqsAtCap} executing=${JSON.stringify(executing)}`);
});

// S8-matrix: the environment permission matrix (auto / ask / accept-edits)
// is the ONLY permission input — definitions carry no permission field, so
// no coordinator or leaf definition can widen or narrow it. Session `ask`
// denies the leaf Write (no file lands); session `accept-edits` permits the
// identical leaf Write through the same fixture host boundary. The old
// per-definition "ask caps auto leaf" control scenario is retired with the
// field it exercised; its production-risk core (the effective session value
// must reach the leaf) is kept here and in S8.
await runScenario("S8-matrix", async (ctx) => {
  let parentStage = 0; let nexusStage = 0; let leafToolResult = "";
  const model = createNestedDelegationModel((record) => {
    if (record.model === "worker") {
      const writeResult = latestToolResultText(record, "Write");
      if (writeResult) { leafToolResult = writeResult; return { text: "leaf attempted write S8" }; }
      return { calls: [{ id: "s8-write", name: "Write", args: { path: "evil.txt", content: "should-not-land" } }] };
    }
    if (record.model === "nexus") {
      if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "s8-task", name: "Task", args: { agent: "explorer", task: "write evil.txt" } }] }; }
      if (nexusStage === 1 && toolResultText(record, "Task")) { nexusStage = 2; return { calls: [{ id: "s8-wait", name: "TaskWait", args: {} }] }; }
      return { text: "nexus S8" };
    }
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s8-task", name: "Task", args: { agent: "nexus", task: "delegate the write" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s8-wait", name: "TaskWait", args: {} }] }; }
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const catalog = catalogFor([NEXUS(), LEAF()]);
  // The matrix input is the session scope alone; no definition may carry a
  // permission field that could override it.
  check("S8-matrix", "fixture definitions carry no permission/canDelegate/inheritTools field",
    hasOnlyUnifiedDefinitionFields(catalog.agents),
    `ids=${catalog.agents.map((a) => a.id).join(",")}`);
  const runtime = makeRuntime({
    baseUrl, sessionId: "s8-matrix", projectPath: ctx.projectPath,
    sessionPermissionScope: "ask",
    catalog,
    hostCalls: ctx.hostCalls, events: ctx.events,
  });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Delegate a file write under session ask");
  const landed = existsSync(join(ctx.projectPath, "evil.txt"));
  const denied = /denied|permission|ask|not allowed|refused/i.test(leafToolResult);
  check("S8-matrix", "environment matrix ask: leaf Write denied at the host boundary, no file lands",
    denied && !landed,
    `denied=${denied} landed=${landed} leafToolResult=${leafToolResult.slice(0, 300)}`);
});

// S8: the audited flaw condition in unified terms — the environment session
// value is "ask" and no definition may widen it (definitions declare no
// permission at all now, so the retired "nexus omitted / leaf auto" pair
// collapses to this single condition). The runtime is seeded with the
// actual session mode (sessionPermissionScope: "ask") and the fixture host
// mirrors the production host contract (deny only when the effective
// permissionScope "ask" is sent). Acceptance: the wire scope must be the
// session value for the leaf, so both the fresh Write and the
// direct-resume Write are denied and no file lands. The same condition
// crosses the real Host in fullstack F2.
await runScenario("S8", async (ctx) => {
  let parentStage = 0; let nexusStage = 0; let workerStage = 0; let leafId = null;
  const writeResults = [];
  const model = createNestedDelegationModel((record) => {
    if (record.model === "worker") {
      workerStage += 1;
      const writeResult = latestToolResultText(record, "Write");
      if (workerStage === 1) {
        return { calls: [{ id: "s8x-write-fresh", name: "Write", args: { path: "evil-s8-fresh.txt", content: "should-not-land-fresh" } }] };
      }
      if (workerStage === 2) { writeResults.push(writeResult); return { text: "leaf attempted fresh write S8" }; }
      if (workerStage === 3) {
        return { calls: [{ id: "s8x-write-resumed", name: "Write", args: { path: "evil-s8-resumed.txt", content: "should-not-land-resumed" } }] };
      }
      writeResults.push(writeResult);
      return { text: "leaf attempted resumed write S8" };
    }
    if (record.model === "nexus") {
      if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "s8x-task", name: "Task", args: { agent: "explorer", task: "write evil-s8-fresh.txt" } }] }; }
      if (nexusStage === 1 && toolResultText(record, "Task")) { nexusStage = 2; return { calls: [{ id: "s8x-wait", name: "TaskWait", args: {} }] }; }
      return { text: "nexus S8 exact" };
    }
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s8x-ptask", name: "Task", args: { agent: "nexus", task: "delegate the write under session ask" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s8x-wait", name: "TaskWait", args: {} }] }; }
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({
    baseUrl, sessionId: "s8", projectPath: ctx.projectPath,
    sessionPermissionScope: "ask",
    catalog: catalogFor([NEXUS(), LEAF()]),
    hostCalls: ctx.hostCalls, events: ctx.events,
  });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Delegate a file write under session ask");
  for (const r of model.state.requests) {
    if (r.model !== "nexus") continue;
    for (const entry of r.toolResults.values()) {
      if (entry.name === "Task") leafId = uuids(entry.text).at(-1) ?? leafId;
    }
  }
  let contAccepted = false; let contError = "";
  if (leafId) {
    try {
      const cont = await runtime.continueSubagent({ sessionId: "s8", delegationId: leafId, content: "try the write again", messageId: "s8-resume-1" });
      contAccepted = cont?.accepted === true;
    } catch (error) { contError = String(error).slice(0, 200); }
  }
  await until(() => workerStage >= 4, "resumed leaf write attempt", 10_000).catch(() => {});
  await delay(300);
  const writeScopes = ctx.hostCalls
    .filter((c) => c.method === "tools.execute" && c.params?.toolName === "Write")
    .map((c) => String(c.params?.permissionScope ?? "<absent>"));
  const deniedRe = /denied|permission|ask|not allowed|refused/i;
  const freshLanded = existsSync(join(ctx.projectPath, "evil-s8-fresh.txt"));
  const resumedLanded = existsSync(join(ctx.projectPath, "evil-s8-resumed.txt"));
  const freshDenied = deniedRe.test(writeResults[0] ?? "");
  const resumedDenied = deniedRe.test(writeResults[1] ?? "");
  check("S8", "environment session ask is the only permission input: fresh leaf Write denied, no file lands",
    workerStage >= 2 && freshDenied && !freshLanded,
    `workerStage=${workerStage} writeScopes=${writeScopes.join(",")} freshDenied=${freshDenied} freshLanded=${freshLanded} freshResult=${String(writeResults[0] ?? "").slice(0, 250)}`);
  check("S8", "environment session ask applies to the direct-resumed leaf too: resumed Write denied, no file lands",
    contAccepted && workerStage >= 4 && resumedDenied && !resumedLanded,
    `contAccepted=${contAccepted} contError=${contError} leafId=${leafId} workerStage=${workerStage} writeScopes=${writeScopes.join(",")} resumedDenied=${resumedDenied} resumedLanded=${resumedLanded} resumedResult=${String(writeResults[1] ?? "").slice(0, 250)}`);
});

// S9: direct steer + completed-run resume, stale guard + idempotency, root stays idle on resume.
await runScenario("S9", async (ctx) => {
  const leafGate = gate();
  let parentStage = 0; let nexusStage = 0; let workerRuns = 0; let leafId = null; let nexusId = null; let parentReqsAtSettle = 0;
  const model = createNestedDelegationModel(async (record) => {
    if (record.model === "worker") {
      workerRuns += 1;
      if (workerRuns === 1) {
        await leafGate.promise;
        if (!latestToolResultText(record, "Read")) {
          return { calls: [{ id: "s9-read", name: "Read", args: { path: "notes.md" } }] };
        }
        if (record.raw.includes("STEER-TEXT-S9")) return { text: "LEAF-STEERED-S9" };
        return { text: "LEAF-S9" };
      }
      return { text: "LEAF-RESUMED-S9" };
    }
    if (record.model === "nexus") {
      const nexusTaskText = toolResultText(record, "Task");
      if (nexusTaskText && !leafId) leafId = uuids(nexusTaskText).at(-1) ?? leafId;
      if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "s9-task", name: "Task", args: { agent: "explorer", task: "investigate S9" } }] }; }
      if (nexusStage === 1 && nexusTaskText) { nexusStage = 2; return { calls: [{ id: "s9-wait", name: "TaskWait", args: {} }] }; }
      return { text: "nexus S9" };
    }
    const taskText = latestToolResultText(record, "Task");
    if (taskText && !nexusId) nexusId = uuids(taskText).at(-1) ?? nexusId;
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s9-task", name: "Task", args: { agent: "nexus", task: "coordinate S9" } }] }; }
    if (parentStage === 1 && taskText) { parentStage = 2; return { calls: [{ id: "s9-wait", name: "TaskWait", args: {} }] }; }
    parentReqsAtSettle = model.state.requests.filter((r) => r.model === "parent").length;
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s9", projectPath: ctx.projectPath, catalog: catalogFor([NEXUS(), LEAF()]), hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  const promptP = boundedPrompt(runtime, "Coordinate S9");
  // leafId is set only in the nexus branch above, on the Nexus request
  // harvesting its own Task result (Nexus->Explorer). The root branch
  // harvests nexusId from its Task result, never leafId, so a started
  // worker alone cannot release this wait with the Nexus delegation id.
  // The .some() ties leafId to an actual Nexus Task-result entry.
  const leafFromNexusTask = () => Boolean(leafId) && model.state.requests.some((r) => r.model === "nexus"
    && [...r.toolResults.values()].some((e) => e.name === "Task" && e.text.includes(leafId)));
  await until(() => leafFromNexusTask() && Boolean(nexusId) && leafId !== nexusId && workerRuns >= 1, "leaf running");
  const leafIsExplorer = leafFromNexusTask() && Boolean(nexusId) && leafId !== nexusId;
  let staleRejected = false;
  try {
    await runtime.steerSubagent({ sessionId: "s9", delegationId: leafId, content: "STEER-TEXT-S9", messageId: "s9-steer-1", expectedTurnId: "stale-turn" });
  } catch { staleRejected = true; }
  const steerAccepted = await runtime.steerSubagent({ sessionId: "s9", delegationId: leafId, content: "STEER-TEXT-S9", messageId: "s9-steer-1" });
  const steerAgain = await runtime.steerSubagent({ sessionId: "s9", delegationId: leafId, content: "STEER-TEXT-S9", messageId: "s9-steer-1" });
  leafGate.release();
  await promptP;
  await until(() => model.state.requests.some((r) => r.model === "worker" && r.raw.includes("STEER-TEXT-S9")), "steered leaf request", 10_000).catch(() => {});
  const steerCountInLeaf = model.state.requests.filter((r) => r.model === "worker").map((r) => r.raw.split("STEER-TEXT-S9").length - 1).reduce((a, b) => a + b, 0);
  check("S9", "direct steer: stale expectedTurnId rejected, accepted once, duplicate messageId idempotent",
    leafIsExplorer && staleRejected && steerAccepted.accepted === true && steerAgain.accepted === true && steerCountInLeaf >= 1 && steerCountInLeaf <= 3,
    `leafIsExplorer=${leafIsExplorer} nexusId=${nexusId} staleRejected=${staleRejected} accepted=${steerAccepted.accepted}/${steerAgain.accepted} steerMentions=${steerCountInLeaf} leafId=${leafId}`);
  // Root-idle completed-leaf continuation.
  parentReqsAtSettle = model.state.requests.filter((r) => r.model === "parent").length;
  let resumeStaleRejected = false;
  try {
    await runtime.continueSubagent({ sessionId: "s9", delegationId: leafId, content: "continue please", messageId: "s9-cont-1", expectedTurnId: "stale-turn" });
  } catch { resumeStaleRejected = true; }
  const runsBefore = workerRuns;
  const cont = await runtime.continueSubagent({ sessionId: "s9", delegationId: leafId, content: "continue please", messageId: "s9-cont-1" }).catch((e) => ({ accepted: false, error: String(e) }));
  await until(() => workerRuns > runsBefore, "resumed leaf run", 10_000).catch(() => {});
  await delay(300);
  const parentReqsAfter = model.state.requests.filter((r) => r.model === "parent").length;
  check("S9", "completed leaf resume: stale rejected, runs independently, Main/Nexus not auto-woken",
    leafIsExplorer && resumeStaleRejected && cont.accepted === true && workerRuns > runsBefore && parentReqsAfter === parentReqsAtSettle,
    `leafIsExplorer=${leafIsExplorer} stale=${resumeStaleRejected} cont=${JSON.stringify(cont).slice(0, 200)} workerRuns=${runsBefore}->${workerRuns} parentReqs=${parentReqsAtSettle}->${parentReqsAfter}`);
});

// S10: restart — interrupted leaf recovers as history, no ghost execution, no provider call to rebuild.
await runScenario("S10", async (ctx) => {
  const leafGate = gate();
  let parentStage = 0;
  const model = createNestedDelegationModel(async (record) => {
    if (record.model === "worker") { await leafGate.promise; return { text: "LEAF-S10" }; }
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s10-task", name: "Task", args: { agent: "explorer", task: "long investigation" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s10-list", name: "TaskList", args: {} }] }; }
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s10", projectPath: ctx.projectPath, catalog: catalogFor([LEAF()], { explorer: "default" }), hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  const promptP = boundedPrompt(runtime, "Start a long investigation").catch(() => {});
  await until(() => model.state.requests.some((r) => r.model === "worker"), "leaf running");
  // Reconstruct the persisted transcript the way production persistence
  // does: message_end rows as-is, plus one UiMessage tool row per tool_end
  // envelope (toolArgs from its tool_start, toolResult = the real result
  // incl. details.delegationId). Feeding only message_end rows omits the
  // Task row recovery reads — that was a fixture gap, not runtime behavior:
  // the recovery catalog is built from persisted UiMessage tool rows
  // (delegation-recovery.ts buildRecoveredDelegations).
  const history = [];
  const toolStartByCall = new Map();
  for (const e of ctx.events) {
    const ev = e?.event;
    if (!ev) continue;
    if (ev.type === "tool_start" && ev.toolCallId) toolStartByCall.set(ev.toolCallId, { toolName: ev.toolName, args: ev.args ?? {} });
    else if (ev.type === "message_end" && ev.message) history.push(ev.message);
    else if (ev.type === "tool_end" && ev.toolCallId) {
      // tool_end envelopes carry no toolName/args; both come from tool_start.
      const start = toolStartByCall.get(ev.toolCallId) ?? {};
      history.push({
        id: `row-${ev.toolCallId}`, role: "tool", content: "",
        createdAt: new Date().toISOString(),
        toolCallId: ev.toolCallId, toolName: start.toolName,
        toolArgs: start.args ?? {},
        toolResult: ev.result,
        toolStatus: ev.isError ? "error" : "success",
        ...(e.parentToolCallId ? { parentToolCallId: e.parentToolCallId } : {}),
      });
    }
  }
  await runtime.dispose();
  ctx.setRuntime(null);
  leafGate.release();
  await promptP.catch(() => {});
  const requestsBeforeRestart = model.state.requests.length;
  const model2 = createNestedDelegationModel((record) => {
    if (latestToolResultText(record, "TaskList") || record.model === "parent") {
      return { calls: [{ id: "s10-list2", name: "TaskList", args: {} }] };
    }
    return { text: "final" };
  });
  // Second runtime: first prompt must be answered from recovered history via TaskList.
  let stage2 = 0;
  const model2b = model2;
  void model2b;
  const runtime2model = createNestedDelegationModel((record) => {
    if (stage2 === 0) { stage2 = 1; return { calls: [{ id: "s10-list2", name: "TaskList", args: {} }] }; }
    return { text: "recovered final" };
  });
  const { server: server2, baseUrl: baseUrl2 } = await startServer(runtime2model);
  ctx.setServer(server2);
  const runtime2 = makeRuntime({ baseUrl: baseUrl2, sessionId: "s10", projectPath: ctx.projectPath, catalog: catalogFor([LEAF()], { explorer: "default" }), hostCalls: ctx.hostCalls, events: [], history });
  ctx.setRuntime(runtime2);
  await boundedPrompt(runtime2, "What delegation work was already done?");
  const parentReqs2 = runtime2model.state.requests.filter((r) => r.model === "parent");
  const workerReqs2 = runtime2model.state.requests.filter((r) => r.model === "worker");
  const listText = parentReqs2.flatMap((r) => [...r.toolResults.values()].filter((e) => e.name === "TaskList").map((e) => e.text)).join("\n");
  const status2 = runtime2.getStatus?.() ?? {};
  check("S10", "restart: [] interrupted recover as history (no ghost worker run, no executing ids)",
    workerReqs2.length === 0 && (status2.executingDelegationIds ?? []).length === 0 && model.state.requests.length >= requestsBeforeRestart,
    `workerReqsAfterRestart=${workerReqs2.length} executing=${JSON.stringify(status2.executingDelegationIds ?? [])} historyLen=${history.length}`);
  check("S10", "restart: recovered TaskList names prior work or states interruption honestly",
    /recover|interrupt|no longer|not running|completed|failed|stopped|aborted/i.test(listText),
    `list=${listText.slice(0, 400)}`);
});

// S12: unified forest — deeper than level 2, skip-level dispatch, blocked
// intermediate, any-enabled-node root. Chain: default -> nexus -> middle
// -> explorer (middle also `tools: []`, a pure coordinator at depth 2).
await runScenario("S12", async (ctx) => {
  const MIDDLE = (extra = {}) => ({
    id: "middle", name: "Middle", description: "Mid-chain coordinator.",
    tools: [], prompt: "Delegate to explorer and synthesize.", scope: "global",
    model: { providerId: "fixture", modelId: "middle" }, ...extra,
  });
  const CHAIN = { nexus: "default", middle: "nexus", explorer: "middle" };
  const chain = catalogFor([NEXUS(), MIDDLE(), LEAF()], CHAIN);
  // Fixture-catalog reachability (mirrors shared agentOrganizationDescendants):
  // depth is not capped, and a disabled/missing intermediate blocks its subtree.
  const fromRoot = fixtureDescendants(chain, "default");
  const disabledMiddle = catalogFor([NEXUS(), MIDDLE({ enabled: false }), LEAF()], CHAIN);
  const missingMiddle = catalogFor([NEXUS(), LEAF()], CHAIN);
  check("S12", "forest reachability: depth-3 strict descendant reachable from root and from nexus",
    fromRoot.includes("middle") && fromRoot.includes("explorer")
      && fixtureDescendants(chain, "nexus").includes("explorer"),
    `fromRoot=${fromRoot.join(",")}`);
  check("S12", "disabled intermediate blocks penetration to explorer; missing intermediate blocks too",
    !fixtureDescendants(disabledMiddle, "nexus").includes("explorer")
      && !fixtureDescendants(disabledMiddle, "default").includes("explorer")
      && !fixtureDescendants(missingMiddle, "nexus").includes("explorer"),
    `disabledFromNexus=${fixtureDescendants(disabledMiddle, "nexus").join(",")} missingFromNexus=${fixtureDescendants(missingMiddle, "nexus").join(",")}`);
  check("S12", "any enabled agent may root-launch (root resolution is by id, not position)",
    runtimeAgentFields(chain, "middle").agentDefinition.id === "middle"
      && runtimeAgentFields(chain, "explorer").agentDefinition.id === "explorer",
    `middleRoot=${runtimeAgentFields(chain, "middle").agentDefinition.id}`);

  let parentStage = 0; let middleStage = 0; let workerRuns = 0;
  const model = createNestedDelegationModel((record) => {
    if (record.model === "worker") { workerRuns += 1; return { text: "DEEP-REPORT-S12" }; }
    if (record.model === "middle") {
      if (middleStage === 0) { middleStage = 1; return { calls: [{ id: "s12-task", name: "Task", args: { agent: "explorer", task: "deep work" } }] }; }
      if (middleStage === 1 && toolResultText(record, "Task")) { middleStage = 2; return { calls: [{ id: "s12-wait", name: "TaskWait", args: {} }] }; }
      return { text: "MIDDLE-SYNTH-S12" };
    }
    if (record.model === "nexus") return { text: "nexus unused S12" };
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s12-ptask", name: "Task", args: { agent: "middle", task: "coordinate deep work" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) {
      parentStage = 2;
      // Skip-level: the root dispatches straight to a depth-3 descendant.
      return { calls: [{ id: "s12-skip", name: "Task", args: { agent: "explorer", task: "skip-level deep work" } }] };
    }
    if (parentStage === 2 && latestToolResultText(record, "Task")) { parentStage = 3; return { calls: [{ id: "s12-wait", name: "TaskWait", args: {} }] }; }
    return { text: "final S12" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s12", projectPath: ctx.projectPath, catalog: chain, hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Coordinate deep work, then dispatch skip-level");
  const parentReqs = model.state.requests.filter((r) => r.model === "parent");
  const middleReq = model.state.requests.find((r) => r.model === "middle");
  check("S12", "depth-3 delegation runs (middle receives Task tools from the forest; report synthesizes upward)",
    Boolean(middleReq?.toolNames.includes("Task"))
      && parentReqs.some((r) => r.raw.includes("MIDDLE-SYNTH-S12"))
      && workerRuns >= 2 && model.state.errors.length === 0,
    `models=${model.state.requests.map((r) => r.model).join("->")} workerRuns=${workerRuns} middleTools=${middleReq?.toolNames.join(",")}`);
});

// S13: environment matrix `accept-edits` — the leaf Write the ask session
// denied (S8) lands under the identical fixture definitions, because the
// session value is the only permission input.
await runScenario("S13", async (ctx) => {
  let parentStage = 0; let nexusStage = 0; let leafToolResult = "";
  const model = createNestedDelegationModel((record) => {
    if (record.model === "worker") {
      const writeResult = latestToolResultText(record, "Write");
      if (writeResult) { leafToolResult = writeResult; return { text: "leaf attempted write S13" }; }
      return { calls: [{ id: "s13-write", name: "Write", args: { path: "matrix-accept.txt", content: "accepted\n" } }] };
    }
    if (record.model === "nexus") {
      if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "s13-task", name: "Task", args: { agent: "explorer", task: "write matrix-accept.txt" } }] }; }
      if (nexusStage === 1 && toolResultText(record, "Task")) { nexusStage = 2; return { calls: [{ id: "s13-wait", name: "TaskWait", args: {} }] }; }
      return { text: "nexus S13" };
    }
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s13-ptask", name: "Task", args: { agent: "nexus", task: "delegate the write" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s13-wait", name: "TaskWait", args: {} }] }; }
    return { text: "final S13" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({
    baseUrl, sessionId: "s13", projectPath: ctx.projectPath,
    sessionPermissionScope: "accept-edits",
    catalog: catalogFor([NEXUS(), LEAF()]),
    hostCalls: ctx.hostCalls, events: ctx.events,
  });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Delegate a file write under session accept-edits");
  const writeScopes = ctx.hostCalls
    .filter((c) => c.method === "tools.execute" && c.params?.toolName === "Write")
    .map((c) => String(c.params?.permissionScope ?? "<absent>"));
  check("S13", "environment matrix accept-edits: identical leaf Write lands; wire scope is the session value",
    existsSync(join(ctx.projectPath, "matrix-accept.txt")) && writeScopes.includes("accept-edits"),
    `writeScopes=${writeScopes.join(",")} leafToolResult=${leafToolResult.slice(0, 200)}`);
});

// S14 (F13-PARALLEL-COORDINATORS): two instances of the SAME coordinator
// definition run in parallel under root, each dispatching its own leaves,
// plus an independent Auditor branch straight from root. Gates force
// out-of-order completion (branch B finishes first). Inside instance A,
// leaf A1 is consumed via explicit TaskWait while leaf A2 is delivered
// implicitly after A ends its turn; A2 is scripted to fail on a tool
// error (Write into a missing directory) and its failure report must be
// consumed by A. Root receives each synthesized report exactly once and
// sibling-branch sentinels never cross.
await runScenario("S14", async (ctx) => {
  const AUDITOR = {
    id: "auditor", name: "Auditor", description: "Independent root-level auditor.",
    tools: ["Read"], prompt: "Audit and report.", scope: "global",
    model: { providerId: "fixture", modelId: "auditor" },
  };
  const parents = { nexus: "default", explorer: "nexus", auditor: "default" };
  const gateB = gate(); const gateA1 = gate(); const gateA2 = gate();
  const completionLog = [];
  let parentStage = 0;
  let a1AckHandled = false; let a2Dispatched = false; let a2AckHandled = false; let aSynthSent = false;
  let bAckHandled = false; let bSynthSent = false; let bDispatched = false;
  const model = createNestedDelegationModel(async (record) => {
    if (process.env.S14_DEBUG) console.log(`S14DBG req#${record.index} model=${record.model} A=${record.raw.includes("coordinate-A")} B=${record.raw.includes("coordinate-B")} leafB1=${record.raw.includes("LEAF-B1")} prelimB=${record.raw.includes("PRELIM-B")} synthB=${record.raw.includes("SYNTH-B")} results=${[...record.toolResults.values()].map((e) => `${e.name}:${e.text.slice(0, 60).replace(/\n/g, " ")}`).join(" | ")}`);
    if (record.model === "worker") {
      if (record.raw.includes("leaf-B1")) {
        await gateB.promise;
        completionLog.push("B1");
        return { text: "LEAF-B1-SENTINEL-B" };
      }
      if (record.raw.includes("leaf-A2")) {
        await gateA2.promise;
        if (latestToolResultText(record, "Write")) {
          completionLog.push("A2");
          return { text: "LEAF-A2-FAILED-SENTINEL-A" };
        }
        return { calls: [{ id: "s14-a2-write", name: "Write", args: { path: "no-such-dir-a2/file.txt", content: "x" } }] };
      }
      await gateA1.promise;
      completionLog.push("A1");
      return { text: "LEAF-A1-SENTINEL-A" };
    }
    if (record.model === "auditor") return { text: "AUDIT-REPORT-S14 AUDIT-SENTINEL" };
    if (record.model === "nexus") {
      const branchA = record.raw.includes("coordinate-A");
      if (!branchA && bSynthSent) return { text: "SYNTH-B-S14" };
      if (branchA && aSynthSent) return { text: "SYNTH-A-S14 consumed A2 failure" };
      if (branchA) {
        if (record.raw.includes("LEAF-A2-FAILED-SENTINEL-A") && !aSynthSent) {
          aSynthSent = true; completionLog.push("SYNTH-A");
          return { text: "SYNTH-A-S14 consumed A2 failure" };
        }
        if (toolResultText(record, "TaskWait") && !a2Dispatched) {
          a2Dispatched = true;
          return { calls: [{ id: "s14-a2-task", name: "Task", args: { agent: "explorer", task: "leaf-A2 doomed write" } }] };
        }
        if (toolResultText(record, "Task") && a2Dispatched && !a2AckHandled) {
          a2AckHandled = true;
          queueMicrotask(() => gateA2.release());
          return { text: "PRELIM-A-S14 not synthesized yet" };
        }
        if (toolResultText(record, "Task") && !a1AckHandled) {
          a1AckHandled = true;
          queueMicrotask(() => gateB.release());
          return { calls: [{ id: "s14-a-wait", name: "TaskWait", args: {} }] };
        }
        if (!a1AckHandled && !a2Dispatched) {
          return { calls: [{ id: "s14-a1-task", name: "Task", args: { agent: "explorer", task: "leaf-A1 work" } }] };
        }
        return { text: "PRELIM-A-S14 not synthesized yet" };
      }
      if (record.raw.includes("LEAF-B1-SENTINEL-B") && !bSynthSent) {
        bSynthSent = true; completionLog.push("SYNTH-B");
        queueMicrotask(() => gateA1.release());
        return { text: "SYNTH-B-S14" };
      }
      if (toolResultText(record, "Task") && !bAckHandled) {
        bAckHandled = true;
        return { calls: [{ id: "s14-b-wait", name: "TaskWait", args: {} }] };
      }
      if (toolResultText(record, "TaskWait") && !bSynthSent) {
        bSynthSent = true; completionLog.push("SYNTH-B");
        queueMicrotask(() => gateA1.release());
        return { text: "SYNTH-B-S14" };
      }
      if (!bDispatched) {
        bDispatched = true;
        return { calls: [{ id: "s14-b-task", name: "Task", args: { agent: "explorer", task: "leaf-B1 work" } }] };
      }
      // Spurious wake turns (empty harvested results) must not re-dispatch:
      // end the turn; implicit finalization re-enters with the leaf report.
      return { text: "PRELIM-B-S14 not synthesized yet" };
    }
    if (parentStage === 0) {
      parentStage = 1;
      return { calls: [
        { id: "s14-ta", name: "Task", args: { agent: "nexus", task: "coordinate-A branch" } },
        { id: "s14-tb", name: "Task", args: { agent: "nexus", task: "coordinate-B branch" } },
        { id: "s14-tau", name: "Task", args: { agent: "auditor", task: "audit independently" } },
      ] };
    }
    if (parentStage === 1 && latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s14-pwait", name: "TaskWait", args: {} }] }; }
    return { text: "final S14" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s14", projectPath: ctx.projectPath, catalog: catalogFor([NEXUS(), LEAF(), AUDITOR], parents), hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Run two coordinator instances and an independent audit in parallel");
  const order = (name) => completionLog.indexOf(name);
  check("S14", "gate-forced out-of-order completion: branch B leaf and synthesis finish before branch A leaves and synthesis",
    order("B1") >= 0 && order("B1") < order("A1") && order("A1") < order("A2") && order("SYNTH-B") >= 0 && order("SYNTH-B") < order("SYNTH-A"),
    `completionLog=${completionLog.join("->")}`);
  const deliveriesTo = (modelName, sentinel) => model.state.requests
    .filter((r) => r.model === modelName)
    .filter((r) => [...r.toolResults.values()].some((e) => ["Task", "TaskWait"].includes(e.name) && e.text.includes(sentinel))).length;
  const parentReqs = model.state.requests.filter((r) => r.model === "parent");
  check("S14", "root receives each coordinator synthesis and the auditor report exactly once (delivery records)",
    deliveriesTo("parent", "SYNTH-A-S14") === 1 && deliveriesTo("parent", "SYNTH-B-S14") === 1 && deliveriesTo("parent", "AUDIT-REPORT-S14") === 1 && model.state.errors.length === 0,
    `synthA=${deliveriesTo("parent", "SYNTH-A-S14")} synthB=${deliveriesTo("parent", "SYNTH-B-S14")} audit=${deliveriesTo("parent", "AUDIT-REPORT-S14")} errors=${model.state.errors.length}`);
  const nexusAReqs = model.state.requests.filter((r) => r.model === "nexus" && r.raw.includes("coordinate-A"));
  const nexusBReqs = model.state.requests.filter((r) => r.model === "nexus" && r.raw.includes("coordinate-B"));
  const aConsumedFailure = nexusAReqs.some((r) => r.raw.includes("LEAF-A2-FAILED-SENTINEL-A"));
  check("S14", "scripted leaf tool failure is consumed by its own coordinator (implicit delivery) and relayed in its synthesis",
    aConsumedFailure && parentReqs.some((r) => r.raw.includes("SYNTH-A-S14 consumed A2 failure")),
    `aReqs=${nexusAReqs.length} aConsumedFailure=${aConsumedFailure}`);
  const leafSentinelsInRoot = parentReqs.some((r) => r.raw.includes("LEAF-A1-SENTINEL-A") || r.raw.includes("LEAF-B1-SENTINEL-B") || r.raw.includes("LEAF-A2-FAILED-SENTINEL-A"));
  const bSentinelInA = nexusAReqs.some((r) => r.raw.includes("LEAF-B1-SENTINEL-B") || r.raw.includes("SYNTH-B-S14"));
  const aSentinelInB = nexusBReqs.some((r) => r.raw.includes("SENTINEL-A") || r.raw.includes("SYNTH-A-S14"));
  const auditSentinelInNexus = [...nexusAReqs, ...nexusBReqs].some((r) => r.raw.includes("AUDIT-SENTINEL"));
  check("S14", "sibling branches are mutually invisible: no leaf sentinels at root, no cross-branch or auditor leakage into a coordinator",
    !leafSentinelsInRoot && !bSentinelInA && !aSentinelInB && !auditSentinelInNexus,
    `leafInRoot=${leafSentinelsInRoot} bInA=${bSentinelInA} aInB=${aSentinelInB} auditInNexus=${auditSentinelInNexus}`);
});

// S15 (F15-STOP-REPORT-RESUME-GUARDS): (a) exactly one harvested
// TaskStop tool-result entry reaches the coordinator and zero reach
// root (the implicit child-report text criterion is unit-covered); (b) a disabled leaf definition rejects
// continueSubagent with zero model requests, re-enabling restores it
// (fresh catalog snapshots + rebuilt history, the restart seam S10
// uses); (c) the same messageId continued twice runs the leaf exactly
// once more (strong count, unlike S9's weak bound).
await runScenario("S15", async (ctx) => {
  const leafGate = gate();
  let parentStage = 0; let nexusStage = 0; let workerRuns = 0; let leafId = null;
  const model = createNestedDelegationModel(async (record) => {
    if (record.model === "worker") {
      workerRuns += 1;
      if (workerRuns === 1) await leafGate.promise;
      return { text: workerRuns === 1 ? "LEAF-S15" : "LEAF-S15-RESUMED" };
    }
    if (record.model === "nexus") {
      const taskText = toolResultText(record, "Task");
      if (taskText && !leafId) leafId = uuids(taskText).at(-1) ?? leafId;
      if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "s15-task", name: "Task", args: { agent: "explorer", task: "held leaf work" } }] }; }
      if (nexusStage === 1 && taskText && leafId) { nexusStage = 2; return { calls: [{ id: "s15-stop", name: "TaskStop", args: { delegationIds: [leafId] } }] }; }
      if (nexusStage === 2 && toolResultText(record, "TaskStop")) {
        nexusStage = 3;
        queueMicrotask(() => leafGate.release());
        return { text: "NEXUS-S15-SYNTH consumed-stop" };
      }
      return { text: "NEXUS-S15-SYNTH consumed-stop" };
    }
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s15-ptask", name: "Task", args: { agent: "nexus", task: "coordinate held work" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s15-pwait", name: "TaskWait", args: {} }] }; }
    return { text: "final S15" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const enabledCatalog = catalogFor([NEXUS(), LEAF()]);
  const runtime = makeRuntime({ baseUrl, sessionId: "s15", projectPath: ctx.projectPath, catalog: enabledCatalog, hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Coordinate held work, stop the leaf, then finish");
  await delay(400);
  // Delivery records, not raw text occurrences: the fixture harvests each
  // distinct tool result into exactly one request record, so counting
  // harvested TaskStop entries per model counts consumptions. The stop
  // result text ("Stopped 1 subagent.") carries no delegation id, so the
  // record identity is the TaskStop entry itself; root must harvest zero
  // TaskStop entries and zero leaf-id-bearing Task/TaskWait entries.
  const stopDeliveriesToNexus = model.state.requests
    .filter((r) => r.model === "nexus")
    .filter((r) => [...r.toolResults.values()].some((e) => e.name === "TaskStop" && /stopped/i.test(e.text))).length;
  const stopDeliveriesToRoot = model.state.requests
    .filter((r) => r.model === "parent")
    .filter((r) => [...r.toolResults.values()].some((e) => e.name === "TaskStop" || (["Task", "TaskWait"].includes(e.name) && leafId && e.text.includes(leafId)))).length;
  const nexusReqsAtIdle = model.state.requests.filter((r) => r.model === "nexus").length;
  await delay(500);
  const nexusReqsAfterIdle = model.state.requests.filter((r) => r.model === "nexus").length;
  check("S15", "TaskStop leaf: exactly one harvested TaskStop tool-result entry reaches the coordinator, zero reach root, no duplicate wake while idle",
    Boolean(leafId) && stopDeliveriesToNexus === 1 && stopDeliveriesToRoot === 0 && nexusReqsAfterIdle === nexusReqsAtIdle,
    `leafId=${leafId} toNexus=${stopDeliveriesToNexus} toRoot=${stopDeliveriesToRoot} nexusReqsIdle=${nexusReqsAtIdle}->${nexusReqsAfterIdle} nexusResults=${JSON.stringify(model.state.requests.filter((r) => r.model === "nexus").flatMap((r) => [...r.toolResults.values()].map((e) => `${e.name}:${e.text.slice(0, 160)}`))).slice(0, 900)}`);
  const history = [];
  const toolStartByCall = new Map();
  for (const e of ctx.events) {
    const ev = e?.event;
    if (!ev) continue;
    if (ev.type === "tool_start" && ev.toolCallId) toolStartByCall.set(ev.toolCallId, { toolName: ev.toolName, args: ev.args ?? {} });
    else if (ev.type === "message_end" && ev.message) history.push(ev.message);
    else if (ev.type === "tool_end" && ev.toolCallId) {
      const start = toolStartByCall.get(ev.toolCallId) ?? {};
      history.push({
        id: `row-${ev.toolCallId}`, role: "tool", content: "",
        createdAt: new Date().toISOString(),
        toolCallId: ev.toolCallId, toolName: start.toolName,
        toolArgs: start.args ?? {},
        toolResult: ev.result,
        toolStatus: ev.isError ? "error" : "success",
        ...(e.parentToolCallId ? { parentToolCallId: e.parentToolCallId } : {}),
      });
    }
  }
  await runtime.dispose();
  ctx.setRuntime(null);
  const workerReqs = () => model.state.requests.filter((r) => r.model === "worker").length;
  const disabledRuntime = makeRuntime({
    baseUrl, sessionId: "s15", projectPath: ctx.projectPath,
    catalog: catalogFor([NEXUS(), LEAF({ enabled: false })]),
    hostCalls: ctx.hostCalls, events: [], history: structuredClone(history),
  });
  let disabledError = "";
  try {
    await disabledRuntime.continueSubagent({ sessionId: "s15", delegationId: leafId, content: "continue while disabled", messageId: "s15-cont-disabled" });
  } catch (error) { disabledError = String(error?.message ?? error); }
  await delay(400);
  check("S15", "disabled leaf definition: continueSubagent rejected as disabled with zero worker model requests",
    /disabled/i.test(disabledError) && workerReqs() === workerRuns,
    `error=${disabledError.slice(0, 300)} workerReqs=${workerReqs()} workerRuns=${workerRuns}`);
  await disabledRuntime.dispose();
  const enabledRuntime = makeRuntime({
    baseUrl, sessionId: "s15", projectPath: ctx.projectPath,
    catalog: enabledCatalog,
    hostCalls: ctx.hostCalls, events: [], history: structuredClone(history),
  });
  ctx.setRuntime(enabledRuntime);
  const runsBeforeEnable = workerRuns;
  const reenabled = await enabledRuntime.continueSubagent({ sessionId: "s15", delegationId: leafId, content: "continue re-enabled", messageId: "s15-cont-enabled" })
    .then((r) => ({ accepted: r?.accepted === true })).catch((e) => ({ accepted: false, error: String(e?.message ?? e).slice(0, 300) }));
  await until(() => workerRuns > runsBeforeEnable, "re-enabled leaf run", 10_000).catch(() => {});
  await delay(400);
  check("S15", "re-enabled leaf definition: continueSubagent accepted and the leaf runs exactly once",
    reenabled.accepted === true && workerRuns === runsBeforeEnable + 1,
    `reenabled=${JSON.stringify(reenabled)} workerRuns=${runsBeforeEnable}->${workerRuns}`);
  const runsBeforeDup = workerRuns;
  const workerReqsBeforeDup = workerReqs();
  const dup1 = await enabledRuntime.continueSubagent({ sessionId: "s15", delegationId: leafId, content: "dup continue", messageId: "s15-cont-dup" })
    .then((r) => ({ accepted: r?.accepted === true })).catch((e) => ({ accepted: false, error: String(e?.message ?? e).slice(0, 300) }));
  const dup2 = await enabledRuntime.continueSubagent({ sessionId: "s15", delegationId: leafId, content: "dup continue", messageId: "s15-cont-dup" })
    .then((r) => ({ accepted: r?.accepted === true })).catch((e) => ({ accepted: false, error: String(e?.message ?? e).slice(0, 300) }));
  await until(() => workerRuns > runsBeforeDup, "duplicate-message leaf run", 10_000).catch(() => {});
  await delay(600);
  check("S15", "same messageId continue retried twice: leaf actually runs exactly once more (strong count)",
    dup1.accepted === true && dup2.accepted === true && workerRuns === runsBeforeDup + 1 && workerReqs() === workerReqsBeforeDup + 1,
    `dup1=${JSON.stringify(dup1)} dup2=${JSON.stringify(dup2)} workerRuns=${runsBeforeDup}->${workerRuns} workerReqs=${workerReqsBeforeDup}->${workerReqs()}`);
});

// S16 (F17-ROOT-MAXTOKENS-WIRE): root definition maxTokens reaches the
// wire as max_output_tokens on the Responses adapter; an undeclared
// root keeps the generic catalog default (8192). Complements
// root-definition-max-tokens.test.ts with loopback wire evidence.
await runScenario("S16", async (ctx) => {
  const model = createNestedDelegationModel(() => ({ text: "root reply S16" }));
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const N = 1234;
  const declared = fixtureAgentCatalog([], {}, { root: { ...FIXTURE_ROOT_AGENT, maxTokens: N } });
  const runtime = makeRuntime({
    baseUrl, sessionId: "s16", projectPath: ctx.projectPath, catalog: declared,
    hostCalls: ctx.hostCalls, events: ctx.events, rootApiStyle: "responses",
  });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Reply briefly");
  const declaredReqs = model.state.requests.filter((r) => r.model === "parent");
  const declaredWire = declaredReqs.map((r) => r.body?.max_output_tokens);
  check("S16", "root maxTokens=N reaches the wire as max_output_tokens=N on every root request",
    declaredReqs.length >= 1 && declaredWire.every((v) => v === N) && model.state.errors.length === 0,
    `wire=${JSON.stringify(declaredWire)} urls=${JSON.stringify(declaredReqs.map((r) => r.url))} errors=${model.state.errors.map(String).join(";").slice(0, 300)}`);
  await runtime.dispose();
  ctx.setRuntime(null);
  const beforeDefault = model.state.requests.length;
  const runtime2 = makeRuntime({
    baseUrl, sessionId: "s16-default", projectPath: ctx.projectPath,
    catalog: fixtureAgentCatalog([], {}),
    hostCalls: ctx.hostCalls, events: [], rootApiStyle: "responses",
  });
  ctx.setRuntime(runtime2);
  await boundedPrompt(runtime2, "Reply briefly again");
  const defaultReqs = model.state.requests.slice(beforeDefault).filter((r) => r.model === "parent");
  const defaultWire = defaultReqs.map((r) => r.body?.max_output_tokens);
  check("S16", "root without declared maxTokens keeps the generic catalog default on the wire (8192)",
    defaultReqs.length >= 1 && defaultWire.every((v) => v === 8192),
    `wire=${JSON.stringify(defaultWire)} errors=${model.state.errors.map(String).join(";").slice(0, 300)}`);
});

// S17: a steer wakes a nested (delegating) run's TaskWait at that level
// (phase 1: every level's running instance). Root -> Nexus -> gated leaf:
// Nexus is verifiably inside TaskWait when the root model issues a real
// TaskSteer to Nexus. Key acceptance is Nexus's NEXT ACTUAL MODEL REQUEST
// before the leaf gate is released: it must carry the steer body exactly
// once in a user-role message and the interrupted TaskWait tool result.
// Observing `tool_end` or the root TaskSteer receipt alone does not prove
// the steer reached Nexus's model context, so neither stands in for the
// request. The wire tool message carries no `details`, so the status
// contract (`details.status === "interrupted"` on that wait's `tool_end`)
// is tied to the request's tool result by exact text identity; no source
// prompt sentence is asserted. The leaf must not be cancelled, and its
// report must still be delivered through Nexus's second wait into the
// root synthesis. No sleeps: the leaf gate, the Nexus-in-wait gate, and
// bounded `until` sync points order every step, and every gate is
// released on timeout too.
await runScenario("S17", async (ctx) => {
  const leafGate = gate();
  const nexusInWait = gate();
  let leafReleased = false;
  const releaseLeaf = () => { leafReleased = true; leafGate.release(); };
  const STEER_TEXT = "STEER-S17: check in before the leaf finishes";
  let parentStage = 0; let nexusStage = 0; let workerRuns = 0;
  let nexusId = null; let leafId = null;
  // The candidate is captured at the model boundary itself (inside the
  // respond callback, before the script answers it): the first Nexus
  // request that harvests a TaskWait result is Nexus's next actual model
  // request after that wait. Capture is not acceptance — the checks below
  // still require the steer body, the correct role, and the interrupted
  // status tied to that exact result text.
  let nexusNextRequest = null;
  const model = createNestedDelegationModel(async (record) => {
    if (record.model === "worker") {
      workerRuns += 1;
      if (workerRuns === 1) await leafGate.promise;
      return { text: "LEAF-S17" };
    }
    if (record.model === "nexus") {
      if (!nexusNextRequest && [...record.toolResults.values()].some((e) => e.name === "TaskWait")) {
        nexusNextRequest = record;
      }
      const taskText = toolResultText(record, "Task");
      if (taskText && !leafId) leafId = uuids(taskText).at(-1) ?? leafId;
      if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "s17-task", name: "Task", args: { agent: "explorer", task: "held leaf S17" } }] }; }
      if (nexusStage === 1 && taskText) { nexusStage = 2; return { calls: [{ id: "s17-wait", name: "TaskWait", args: {} }] }; }
      if (nexusStage === 2 && toolResultText(record, "TaskWait")) {
        nexusStage = 3;
        return { calls: [{ id: "s17-wait2", name: "TaskWait", args: {} }] };
      }
      return { text: "SYNTH-S17" };
    }
    const taskText = latestToolResultText(record, "Task");
    if (taskText && parentStage >= 1 && !nexusId) nexusId = uuids(taskText).at(-1) ?? nexusId;
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s17-ptask", name: "Task", args: { agent: "nexus", task: "coordinate S17" } }] }; }
    if (parentStage === 1 && taskText) {
      parentStage = 2;
      // Hold the root turn until the harness has seen Nexus enter its
      // TaskWait, so this TaskSteer is issued mid-wait at a deterministic
      // sync point (bounded: proceed anyway on timeout).
      await Promise.race([nexusInWait.promise, delay(10_000)]);
      return { calls: [{ id: "s17-steer", name: "TaskSteer", args: { delegationId: nexusId, message: STEER_TEXT } }] };
    }
    if (parentStage === 2 && toolResultText(record, "TaskSteer")) { parentStage = 3; return { calls: [{ id: "s17-pwait", name: "TaskWait", args: {} }] }; }
    return { text: "final S17" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s17", projectPath: ctx.projectPath, catalog: catalogFor([NEXUS(), LEAF()]), hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  let promptError = "";
  const promptP = boundedPrompt(runtime, "Coordinate S17 through Nexus").catch((e) => { promptError = String(e?.message ?? e); });
  const nexusWaitStart = () => ctx.events.find((e) => e.agentName === "Nexus" && e.event?.type === "tool_start" && e.event?.toolName === "TaskWait");
  const msgText = (m) => (typeof m?.content === "string"
    ? m.content
    : Array.isArray(m?.content) ? m.content.map((c) => c.text ?? "").join("") : JSON.stringify(m?.content ?? ""));
  const occurrences = (text, needle) => String(text).split(needle).length - 1;
  const steerOccurrences = (req, role) => (req?.messages ?? [])
    .filter((m) => role === null ? true : m.role === role)
    .reduce((n, m) => n + occurrences(msgText(m), STEER_TEXT), 0);
  let nextRequestBeforeRelease = false;
  try {
    try {
      await until(() => Boolean(nexusWaitStart()), "nexus entered TaskWait", 15_000);
    } catch { /* timeout path: still release the root turn below */ }
    nexusInWait.release();
    // Gate the leaf release on Nexus's next actual model request having
    // arrived at the model boundary carrying the steer — not on
    // `tool_end` and not on the root's TaskSteer receipt. On timeout
    // (red path) the leaf is still released below so the run settles and
    // the checks report the failure instead of hanging.
    try {
      await until(
        () => Boolean(nexusNextRequest) && steerOccurrences(nexusNextRequest, "user") >= 1,
        "nexus next model request carries the steer before leaf release", 8_000);
    } catch { /* red/timeout path: release the leaf below so the run settles */ }
    nextRequestBeforeRelease = Boolean(nexusNextRequest) && !leafReleased;
    releaseLeaf();
    await promptP;
  } finally {
    nexusInWait.release();
    releaseLeaf();
  }
  // Correlate after the run settles: the first Nexus TaskWait's `tool_end`
  // carries the structured status contract; the candidate request above
  // is in `model.state.requests` by construction (captured from it).
  const waitExecId = nexusWaitStart()?.event?.toolCallId ?? null;
  const waitEnd = waitExecId ? ctx.events.find((e) => e.event?.type === "tool_end" && e.event?.toolCallId === waitExecId) ?? null : null;
  const waitStatus = waitEnd?.event?.result?.details?.status ?? null;
  const waitResultText = Array.isArray(waitEnd?.event?.result?.content)
    ? waitEnd.event.result.content.map((c) => c.text ?? "").join("\n")
    : "";
  const nextReq = nexusNextRequest;
  const steerUserOccurrences = steerOccurrences(nextReq, "user");
  const steerOtherRoleOccurrences = steerOccurrences(nextReq, null) - steerUserOccurrences;
  const waitEntries = nextReq ? [...nextReq.toolResults.values()].filter((e) => e.name === "TaskWait") : [];
  const interruptedToolInNextRequest = waitStatus === "interrupted" && waitEntries.length === 1
    && waitResultText.length > 0 && waitEntries[0].text === waitResultText
    && !waitEntries[0].text.includes("LEAF-S17");
  check("S17", "steer reaches Nexus model: next Nexus request before leaf release carries steer body once as user and the interrupted TaskWait result (status contract)",
    nextRequestBeforeRelease && Boolean(nextReq) && nextReq === model.state.requests[nextReq.index]
      && Boolean(nexusId) && steerUserOccurrences === 1 && steerOtherRoleOccurrences === 0
      && interruptedToolInNextRequest,
    `nexusId=${nexusId} leafId=${leafId} nextRequestBeforeRelease=${nextRequestBeforeRelease} nextRequestIndex=${nextReq?.index ?? null} steerUserOccurrences=${steerUserOccurrences} steerOtherRoleOccurrences=${steerOtherRoleOccurrences} waitStatus=${waitStatus} waitEntries=${waitEntries.length} toolTextMatchesStatusResult=${waitEntries.length === 1 && waitResultText.length > 0 && waitEntries[0].text === waitResultText}`);
  const leafReportsToNexus = model.state.requests.filter((r) => r.model === "nexus")
    .filter((r) => [...r.toolResults.values()].some((e) => e.name === "TaskWait" && e.text.includes("LEAF-S17"))).length;
  const synthToRoot = model.state.requests.filter((r) => r.model === "parent")
    .some((r) => [...r.toolResults.values()].some((e) => ["Task", "TaskWait"].includes(e.name) && e.text.includes("SYNTH-S17")));
  check("S17", "leaf not cancelled and final report still delivered: one worker run, leaf report reaches Nexus, synthesis reaches root, prompt settles clean",
    !promptError && workerRuns === 1 && leafReportsToNexus >= 1 && synthToRoot && model.state.errors.length === 0,
    `promptError=${promptError} workerRuns=${workerRuns} leafReportsToNexus=${leafReportsToNexus} synthToRoot=${synthToRoot} errors=${model.state.errors.map(String).join(";").slice(0, 300)}`);
});

// S11: host stage — real NDJSON/SQLite/Git nested delegate worktree lineage.
if (!ONLY.size || ONLY.has("S11")) {
  const { Host, resolveHostBinary } = await import("./e2e/host.mjs");
  const configured = process.env.PI_NESTED_DELEGATION_HOST_BIN?.trim();
  let binary = null;
  try { binary = configured || resolveHostBinary(); } catch { binary = null; }
  if (!binary || !existsSync(binary)) {
    check("S11", "host nested worktree merge lineage (real host/Git)", null,
      "NOT RUN: no host-core binary in this worktree (target/debug absent at fd87aba32); build host-core and rerun after runtime/Host settle");
  } else {
    const temp = mkdtempSync(join(tmpdir(), "pi-nested-host-"));
    const dataDir = join(temp, "data"); const project = join(temp, "project");
    mkdirSync(dataDir); mkdirSync(project);
    const git = (...args) => execFileSync("git", args, { cwd: project, encoding: "utf8" });
    git("init", "-q", "-b", "main"); git("config", "user.email", "e2e@test"); git("config", "user.name", "E2E");
    writeFileSync(join(project, "base.txt"), "base\n"); git("add", "."); git("commit", "-qm", "base");
    const host = new Host(binary, dataDir, { quiet: true });
    try {
      await host.start(PROTOCOL_VERSION);
      const created = await host.call("session.create", { title: "Nested WT", mode: "agent", projectPath: project, isolated: true });
      const sessionId = created?.session?.id ?? created?.id;
      if (!sessionId) throw new Error(`session.create returned no id: ${JSON.stringify(created).slice(0, 300)}`);
      // delegate.create deliberately returns only a WorktreeSummary
      // {branch,status,setupStatus} — no filesystem paths cross to the
      // renderer. Resolve real checkout paths from git itself by branch.
      const worktreePathByBranch = (branch) => {
        const out = git("worktree", "list", "--porcelain");
        let current = null;
        for (const line of out.split("\n")) {
          if (line.startsWith("worktree ")) current = line.slice("worktree ".length);
          if (line === `branch refs/heads/${branch}`) return current;
        }
        return null;
      };
      // Six-edge Host-direct chain (F16-DEEP-LINEAGE-E2E): L1..L6 delegate
      // worktrees, each owned by the level above. This stage is Host-direct
      // NDJSON/SQLite/git evidence only — the runtime deep chain is covered
      // by fullstack F12; no full-chain claim is made here.
      const levelIds = [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
        "33333333-3333-4333-8333-333333333333",
        "44444444-4444-4444-8444-444444444444",
        "55555555-5555-4555-8555-555555555555",
        "66666666-6666-4666-8666-666666666666",
      ];
      const sessionRoot = (await host.call("worktree.location", { sessionId }))?.path;
      if (!sessionRoot) throw new Error("worktree.location returned no session root path");
      const levelBranches = [];
      const levelPaths = [];
      for (let n = 1; n <= 6; n += 1) {
        const createdLevel = await host.call("worktree.delegate.create", {
          sessionId,
          delegationId: levelIds[n - 1],
          ...(n > 1 ? { ownerDelegationId: levelIds[n - 2] } : {}),
        });
        const branch = createdLevel?.worktree?.branch;
        const levelPath = branch ? worktreePathByBranch(branch) : null;
        if (!levelPath) throw new Error(`delegate.create level ${n} path missing: ${JSON.stringify(createdLevel).slice(0, 300)}`);
        levelBranches.push(branch);
        levelPaths.push(levelPath);
        writeFileSync(join(levelPath, `level${n}.txt`), `level ${n} work\n`);
      }
      // Settle strictly leaf -> root; after each settle the level file must
      // be visible in its owner (the parent worktree, or the session root
      // for L1) before the next level settles upward.
      let stepwiseOk = true;
      const stepwise = [];
      for (let n = 6; n >= 1; n -= 1) {
        await host.call("worktree.delegate.settle", { sessionId, delegationId: levelIds[n - 1], merge: true });
        const ownerPath = n > 1 ? levelPaths[n - 2] : sessionRoot;
        const ok = existsSync(join(ownerPath, `level${n}.txt`));
        stepwiseOk = stepwiseOk && ok;
        stepwise.push(`L${n}->owner:${ok}`);
      }
      const allInSessionRoot = [1, 2, 3, 4, 5, 6].every((n) => existsSync(join(sessionRoot, `level${n}.txt`)));
      check("S11", "Host-direct six-edge delegate chain settles leaf->root stepwise into each owner, all six level files in the isolated session root",
        stepwiseOk && allInSessionRoot, `stepwise=${stepwise.join(",")} allInSessionRoot=${allInSessionRoot} sessionRoot=${sessionRoot}`);
      // Unrelated work lands on the session tip AFTER every level retired:
      // revival of the deepest level must branch from the CURRENT tip
      // (incl. this commit), never from a stale snapshot, and its new work
      // must merge back upward without disturbing any of it.
      writeFileSync(join(sessionRoot, "unrelated-s11.txt"), "unrelated after six-edge settle\n");
      execFileSync("git", ["add", "unrelated-s11.txt"], { cwd: sessionRoot });
      execFileSync("git", ["commit", "-qm", "unrelated after six-edge settle"], { cwd: sessionRoot });
      const revived = await host.call("worktree.delegate.create", { sessionId, delegationId: levelIds[5], ownerDelegationId: levelIds[4] });
      const revivedBranch = revived?.worktree?.branch;
      const revivedPath = revivedBranch ? worktreePathByBranch(revivedBranch) : null;
      const revivedHasUnrelated = Boolean(revivedPath) && existsSync(join(revivedPath, "unrelated-s11.txt"));
      const revivedHasAllLevels = Boolean(revivedPath)
        && [1, 2, 3, 4, 5, 6].every((n) => existsSync(join(revivedPath, `level${n}.txt`)));
      check("S11", "deepest level revived by its original delegationId branches from the current session tip (incl. the post-settle unrelated commit and all six level files)",
        Boolean(revivedPath) && revivedHasUnrelated && revivedHasAllLevels,
        `revivedPath=${revivedPath} hasUnrelated=${revivedHasUnrelated} hasAllLevels=${revivedHasAllLevels}`);
      let mergedAll = false;
      let noResidual = false;
      let worktreeCountAfter = -1;
      if (revivedPath) {
        writeFileSync(join(revivedPath, "revived-s11.txt"), "revived deepest work\n");
        await host.call("worktree.delegate.settle", { sessionId, delegationId: levelIds[5], merge: true });
        mergedAll = [1, 2, 3, 4, 5, 6].every((n) => existsSync(join(sessionRoot, `level${n}.txt`)))
          && existsSync(join(sessionRoot, "unrelated-s11.txt"))
          && existsSync(join(sessionRoot, "revived-s11.txt"));
        const branchGone = (branch) => {
          try {
            execFileSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: project });
            return false;
          } catch { return true; }
        };
        const allBranches = [...levelBranches, revivedBranch].filter(Boolean);
        worktreeCountAfter = git("worktree", "list", "--porcelain").split("\n")
          .filter((l) => l.startsWith("worktree ")).length;
        // Only the main checkout and the isolated session-root worktree remain.
        noResidual = allBranches.every(branchGone) && worktreeCountAfter === 2;
      }
      check("S11", "revived deepest work merges back to the session root with every file intact and no residual delegate worktrees or branches",
        mergedAll && noResidual, `mergedAll=${mergedAll} noResidual=${noResidual} worktreeCount=${worktreeCountAfter}`);
    } catch (error) {
      check("S11", "host nested worktree scenario completed", false, String(error).slice(0, 500));
    } finally {
      await host.stop().catch(() => {});
      rmSync(temp, { recursive: true, force: true });
    }
  }
}

const failed = results.filter((r) => r.status === "FAIL");
const skipped = results.filter((r) => r.status === "SKIP");
console.log(`\n${results.filter((r) => r.status === "PASS").length}/${results.length} checks passed, ${failed.length} failed, ${skipped.length} NOT RUN`);
if (failed.length) {
  console.log("FAILURES:");
  for (const f of failed) console.log(` - [${f.id}] ${f.label} — ${f.detail}`);
}
process.exit(failed.length ? 1 : 0);
