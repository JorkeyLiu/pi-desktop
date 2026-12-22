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

function makeRuntime({ baseUrl, sessionId, projectPath, catalog, hostCalls, events, history, sessionPermissionScope }) {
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
  const runtime = makeRuntime({ baseUrl, sessionId: "s9", projectPath: ctx.projectPath, catalog: catalogFor([NEXUS(), LEAF()]), hostCalls: ctx.hostCalls, events: ctx.events });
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
