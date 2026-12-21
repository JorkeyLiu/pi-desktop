/**
 * Production-path nested-delegation E2E (ADR 0353, accepted semantics).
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

function makeRuntime({ baseUrl, sessionId, projectPath, defs, hostCalls, events, history, sessionPermissionScope }) {
  const provider = (modelId) => ({
    id: "fixture", name: "Fixture", modelId, baseUrl,
    apiKey: "", authKind: "none", apiStyle: "openai-chat",
    supportsReasoning: false, supportedThinkingLevels: ["off"],
  });
  return new DesktopAgentRuntime({
    sessionId,
    mode: "agent",
    provider: provider("parent"),
    thinkingLevel: "off",
    projectPath,
    // New launch contract (ignored by the legacy fd87aba32 dist, which had
    // no such option): the persisted session permission mode seeded exactly
    // as production launch does. Never widened beyond the session value.
    ...(sessionPermissionScope ? { sessionPermissionScope } : {}),
    history,
    commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
    subagents: defs,
    subagentProviders: {
      "fixture/worker": provider("worker"),
      "fixture/nexus": provider("nexus"),
    },
    host: {
      onNotification: () => () => {},
      call: async (method, params = {}) => {
        hostCalls?.push({ method, params });
        if (method === "project.instructions.resolve") return { entries: [] };
        if (method === "tools.execute") {
          const tool = params.toolName;
          // Production host resolves the call under the delegate permission
          // scope the runtime sends; mirror that contract at this boundary.
          if (params.permissionScope === "ask" && ["Write", "Edit", "Bash"].includes(tool)) {
            return { ok: false, content: { errorCode: "PERMISSION_DENIED", message: `permission ask: ${tool} requires approval` } };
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

// Test assembly only: this delegating `nexus` mimics a user-defined global
// subagent (as if scanned from an isolated ~/.agents/subagents fixture with
// `canDelegate: true`) and is injected through the runtime's `subagents`
// seam. It is NOT a shipped builtin — the only shipped builtin is `general`.
const NEXUS = (extra = {}) => ({
  name: "nexus", description: "Coordinates leaf subagents.", tools: [], inheritTools: true,
  canDelegate: true, prompt: "Decompose and delegate leaf work.", source: "user",
  model: { providerId: "fixture", modelId: "nexus" }, ...extra,
});
const LEAF = (extra = {}) => ({
  name: "explorer", description: "Search the workspace and report findings.",
  tools: ["Read", "Write"], prompt: "Report findings.", source: "user",
  model: { providerId: "fixture", modelId: "worker" }, ...extra,
});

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
  const runtime = makeRuntime({ baseUrl, sessionId: "s1", projectPath: ctx.projectPath, defs: [LEAF()], hostCalls: ctx.hostCalls, events: ctx.events });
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
  const runtime = makeRuntime({ baseUrl, sessionId: "s2", projectPath: ctx.projectPath, defs: [NEXUS(), LEAF()], hostCalls: ctx.hostCalls, events: ctx.events });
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
  // Scoped list visibility: root TaskList stage is covered by S5; here assert tool gating.
  const nexusReq = model.state.requests.find((r) => r.model === "nexus");
  const leafReq = model.state.requests.find((r) => r.model === "worker");
  check("S2", "nexus receives delegation tools, leaf receives none",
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
  const runtime = makeRuntime({ baseUrl, sessionId: "s3", projectPath: ctx.projectPath, defs: [NEXUS(), LEAF()], hostCalls: ctx.hostCalls, events: ctx.events });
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
  const runtime = makeRuntime({ baseUrl, sessionId: "s4", projectPath: ctx.projectPath, defs: [NEXUS(), LEAF()], hostCalls: ctx.hostCalls, events: ctx.events });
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
  const runtime = makeRuntime({ baseUrl, sessionId: "s5", projectPath: ctx.projectPath, defs: [NEXUS(), LEAF()], hostCalls: ctx.hostCalls, events: ctx.events });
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
  const runtime = makeRuntime({ baseUrl, sessionId: "s6", projectPath: ctx.projectPath, defs: [NEXUS(), LEAF()], hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Coordinate held work then stop the coordinator");
  const status = runtime.getStatus?.() ?? {};
  const executing = status.executingDelegationIds ?? [];
  check("S6", "cascade stop during leaf activity settles chain with no executing orphans",
    executing.length === 0 && model.state.errors.length === 0,
    `executing=${JSON.stringify(executing)} status=${JSON.stringify(status).slice(0, 300)}`);
});

// S7: cap exhaustion — 10 held leaves, 11th spawn refused, no deadlock.
await runScenario("S7", async (ctx) => {
  const leafGate = gate();
  let parentStage = 0; let nexusStage = 0; let eleventhResult = "";
  const model = createNestedDelegationModel(async (record) => {
    if (record.model === "worker") { await leafGate.promise; return { text: "LEAF-S7" }; }
    if (record.model === "nexus") {
      if (nexusStage === 0) {
        nexusStage = 1;
        return { calls: Array.from({ length: 10 }, (_, i) => ({ id: `s7-t${i}`, name: "Task", args: { agent: "explorer", task: `leaf ${i}` } })) };
      }
      if (nexusStage === 1 && toolResultText(record, "Task")) {
        nexusStage = 2;
        return { calls: [{ id: "s7-eleventh", name: "Task", args: { agent: "explorer", task: "one too many" } }] };
      }
      const eleventh = latestToolResultText(record, "Task");
      if (nexusStage === 2 && eleventh) {
        eleventhResult = eleventh; nexusStage = 3; leafGate.release();
        return { calls: [{ id: "s7-stop", name: "TaskStop", args: {} }] };
      }
      return { text: "nexus capped S7" };
    }
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s7-task", name: "Task", args: { agent: "nexus", task: "spawn many leaves" } }] }; }
    if (parentStage === 1 && latestToolResultText(record, "Task")) { parentStage = 2; return { calls: [{ id: "s7-wait", name: "TaskWait", args: {} }] }; }
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s7", projectPath: ctx.projectPath, defs: [NEXUS(), LEAF()], hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Fan out to the session cap and beyond");
  check("S7", "global cap refuses the 11th concurrent launch without deadlock",
    /cap|limit|concurr|maximum|too many|already running/i.test(eleventhResult) && !(countWorkers(model) > 10 && /LEAF-S7/.test(model.state.requests.filter((r) => r.model === "worker").map((r) => r.raw).join("")) && eleventhResult.includes("LEAF-S7")),
    `eleventh=${eleventhResult.slice(0, 300)}`);
  function countWorkers(m) { return m.state.requests.filter((r) => r.model === "worker").length; }
});

// S8-control: nexus permission "ask" caps leaf Write; no silent write.
// Control only — this is NOT the audited flaw condition (explicit ask on the
// coordinator masks it). The exact-condition scenario is S8 below.
await runScenario("S8-control", async (ctx) => {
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
  const runtime = makeRuntime({
    baseUrl, sessionId: "s8-control", projectPath: ctx.projectPath,
    defs: [NEXUS({ permission: "ask" }), LEAF({ permission: "auto" })],
    hostCalls: ctx.hostCalls, events: ctx.events,
  });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Delegate a file write under an ask-capped coordinator");
  const landed = existsSync(join(ctx.projectPath, "evil.txt"));
  const denied = /denied|permission|ask|not allowed|refused/i.test(leafToolResult);
  check("S8-control", "explicit nexus ask caps leaf auto-write (control; actual side-effect absent)",
    denied && !landed,
    `denied=${denied} landed=${landed} leafToolResult=${leafToolResult.slice(0, 300)}`);
});

// S8: exact audited flaw conditions — session permissionMode "ask", nexus
// definition permission OMITTED (inherit), leaf definition permission
// explicitly "auto". The runtime is seeded with the actual session mode
// (sessionPermissionScope: "ask", the new launch contract production
// launch uses; the legacy fd87aba32 dist ignores the unknown option) and
// the fixture host mirrors the production host contract (deny only when
// permissionScope "ask" is sent). Acceptance: the wire scope must cap the leaf at ask, so
// both the fresh Write and the direct-resume Write are denied and no file
// lands. Baseline at fd87aba32 is expected to FAIL here (scope "auto"
// crosses; files land) — recorded honestly, not a false green. The same
// conditions cross the real Host in fullstack F2.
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
    defs: [NEXUS(), LEAF({ permission: "auto" })],
    hostCalls: ctx.hostCalls, events: ctx.events,
  });
  ctx.setRuntime(runtime);
  await boundedPrompt(runtime, "Delegate a file write under session ask with an omitted-permission coordinator");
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
  check("S8", "exact audit condition (session ask / nexus omitted / leaf auto): fresh leaf Write denied, no file lands",
    workerStage >= 2 && freshDenied && !freshLanded,
    `workerStage=${workerStage} writeScopes=${writeScopes.join(",")} freshDenied=${freshDenied} freshLanded=${freshLanded} freshResult=${String(writeResults[0] ?? "").slice(0, 250)}`);
  check("S8", "exact audit condition applies to direct-resumed leaf: resumed Write denied, no file lands",
    contAccepted && workerStage >= 4 && resumedDenied && !resumedLanded,
    `contAccepted=${contAccepted} contError=${contError} leafId=${leafId} workerStage=${workerStage} writeScopes=${writeScopes.join(",")} resumedDenied=${resumedDenied} resumedLanded=${resumedLanded} resumedResult=${String(writeResults[1] ?? "").slice(0, 250)}`);
});

// S9: direct steer + completed-run resume, stale guard + idempotency, root stays idle on resume.
await runScenario("S9", async (ctx) => {
  const leafGate = gate();
  let parentStage = 0; let nexusStage = 0; let workerRuns = 0; let leafId = null; let parentReqsAtSettle = 0;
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
      if (nexusStage === 0) { nexusStage = 1; return { calls: [{ id: "s9-task", name: "Task", args: { agent: "explorer", task: "investigate S9" } }] }; }
      if (nexusStage === 1 && toolResultText(record, "Task")) { nexusStage = 2; return { calls: [{ id: "s9-wait", name: "TaskWait", args: {} }] }; }
      return { text: "nexus S9" };
    }
    const taskText = latestToolResultText(record, "Task");
    if (taskText) leafId = leafId ?? uuids(taskText).at(-1) ?? leafId;
    if (parentStage === 0) { parentStage = 1; return { calls: [{ id: "s9-task", name: "Task", args: { agent: "nexus", task: "coordinate S9" } }] }; }
    if (parentStage === 1 && taskText) { parentStage = 2; return { calls: [{ id: "s9-wait", name: "TaskWait", args: {} }] }; }
    parentReqsAtSettle = model.state.requests.filter((r) => r.model === "parent").length;
    return { text: "final" };
  });
  ctx.modelState = model.state;
  const { server, baseUrl } = await startServer(model); ctx.setServer(server);
  const runtime = makeRuntime({ baseUrl, sessionId: "s9", projectPath: ctx.projectPath, defs: [NEXUS(), LEAF()], hostCalls: ctx.hostCalls, events: ctx.events });
  ctx.setRuntime(runtime);
  const promptP = boundedPrompt(runtime, "Coordinate S9");
  // Find leaf delegation id from nexus Task result harvest in any request.
  await until(() => {
    for (const r of model.state.requests) {
      for (const entry of r.toolResults.values()) {
        if (entry.name === "Task" && r.model === "nexus") leafId = uuids(entry.text).at(-1) ?? leafId;
      }
    }
    return Boolean(leafId) && workerRuns >= 1;
  }, "leaf running");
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
    staleRejected && steerAccepted.accepted === true && steerAgain.accepted === true && steerCountInLeaf >= 1 && steerCountInLeaf <= 3,
    `staleRejected=${staleRejected} accepted=${steerAccepted.accepted}/${steerAgain.accepted} steerMentions=${steerCountInLeaf} leafId=${leafId}`);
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
    resumeStaleRejected && cont.accepted === true && workerRuns > runsBefore && parentReqsAfter === parentReqsAtSettle,
    `stale=${resumeStaleRejected} cont=${JSON.stringify(cont).slice(0, 200)} workerRuns=${runsBefore}->${workerRuns} parentReqs=${parentReqsAtSettle}->${parentReqsAfter}`);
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
  const runtime = makeRuntime({ baseUrl, sessionId: "s10", projectPath: ctx.projectPath, defs: [LEAF()], hostCalls: ctx.hostCalls, events: ctx.events });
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
  const runtime2 = makeRuntime({ baseUrl: baseUrl2, sessionId: "s10", projectPath: ctx.projectPath, defs: [LEAF()], hostCalls: ctx.hostCalls, events: [], history });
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
      const nexusId = "11111111-1111-4111-8111-111111111111";
      const leafId = "22222222-2222-4222-8222-222222222222";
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
      const sessionRoot = (await host.call("worktree.location", { sessionId }))?.path;
      const nexusWt = await host.call("worktree.delegate.create", { sessionId, delegationId: nexusId });
      const nexusPath = worktreePathByBranch(nexusWt?.worktree?.branch);
      const leafWt = await host.call("worktree.delegate.create", { sessionId, delegationId: leafId, ownerDelegationId: nexusId });
      const leafPath = worktreePathByBranch(leafWt?.worktree?.branch);
      if (!sessionRoot || !nexusPath || !leafPath) throw new Error(`delegate.create paths missing: ${JSON.stringify({ sessionRoot, nexusWt, leafWt }).slice(0, 500)}`);
      writeFileSync(join(leafPath, "leaf.txt"), "leaf work\n");
      await host.call("worktree.delegate.settle", { sessionId, delegationId: leafId, merge: true });
      const inNexus = existsSync(join(nexusPath, "leaf.txt"));
      writeFileSync(join(nexusPath, "nexus.txt"), "nexus work\n");
      await host.call("worktree.delegate.settle", { sessionId, delegationId: nexusId, merge: true });
      // Session root is the isolated session worktree (ADR 0329), not the
      // main checkout: owner settlement merges upward into it.
      const projectHasBoth = existsSync(join(sessionRoot, "leaf.txt")) && existsSync(join(sessionRoot, "nexus.txt"));
      check("S11", "nested leaf merges into owning nexus worktree before owner merges to session root",
        inNexus && projectHasBoth, `inNexus=${inNexus} projectHasBoth=${projectHasBoth}`);
      // Post-parent-cleanup continuation: creating the leaf again after owner
      // settlement must either fail closed or branch from verified lineage —
      // never silently fall back to the session root.
      // Unrelated work lands in the session root AFTER the owner retired:
      // revival must branch from the owner's CURRENT tip (incl. this
      // commit), and the revived leaf's new work must merge back upward
      // without disturbing it.
      writeFileSync(join(sessionRoot, "unrelated-s11.txt"), "unrelated after owner retire\n");
      execFileSync("git", ["add", "unrelated-s11.txt"], { cwd: sessionRoot });
      execFileSync("git", ["commit", "-qm", "unrelated after owner retire"], { cwd: sessionRoot });
      let continuation = "failed-closed"; let againHasUnrelated = false; let mergedBack = false;
      try {
        const again = await host.call("worktree.delegate.create", { sessionId, delegationId: leafId, ownerDelegationId: nexusId });
        const againPath = worktreePathByBranch(again?.worktree?.branch) ?? "";
        continuation = againPath && existsSync(join(againPath, "leaf.txt")) ? "lineage-preserved" : `recreated:${againPath}`;
        againHasUnrelated = Boolean(againPath) && existsSync(join(againPath, "unrelated-s11.txt"));
        if (againPath) {
          writeFileSync(join(againPath, "leaf2.txt"), "revived leaf work\n");
          await host.call("worktree.delegate.settle", { sessionId, delegationId: leafId, merge: true });
          mergedBack = existsSync(join(sessionRoot, "leaf2.txt")) && existsSync(join(sessionRoot, "unrelated-s11.txt"));
        }
      } catch { continuation = "failed-closed"; }
      check("S11", "post-parent-cleanup leaf continuation never blind-falls-back to session root",
        continuation === "failed-closed" || continuation === "lineage-preserved", `continuation=${continuation}`);
      check("S11", "revived leaf branches from current owner tip (incl. post-retirement unrelated commit) and merges back intact",
        continuation === "lineage-preserved" && againHasUnrelated && mergedBack,
        `againHasUnrelated=${againHasUnrelated} mergedBack=${mergedBack} continuation=${continuation}`);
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
