/**
 * Real-loop convergence regressions for bounded nested delegation:
 * a REAL DesktopAgentRuntime driving REAL SubagentRun model loops against a
 * scripted OpenAI-compatible fixture provider (models parent/nexus/worker),
 * never a mocked run. Covers implicit child-report consumption, direct-parent
 * context and the permission ceiling on user resume, the user-resume
 * reservation race against parent finalization, per-Run steer identity, and
 * restored child image input on steer/continue.
 */
import { createServer, type Server } from "node:http";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DesktopAgentRuntime } from "./runtime.js";
import { BUILTIN_DEFAULT_AGENT } from "@pi-desktop/shared";
import { buildRecoveredDelegations } from "./delegation-recovery.js";
import { resolveSpawnAuthority } from "./delegation-ownership.js";

const ROOT_MARKER = "ROOT_USER_MARKER_11";
const BRIEF_MARKER = "NEXUS_BRIEF_MARKER_22";
const SESSION = "convergence-session";

type Gate = { promise: Promise<void>; release: () => void; entered: Promise<void>; signalEntered: () => void };
function makeGate(): Gate {
  let release!: () => void;
  let signalEntered!: () => void;
  const promise = new Promise<void>((r) => (release = r));
  const entered = new Promise<void>((r) => (signalEntered = r));
  return { promise, release, entered, signalEntered };
}

const toolText = (m: any) => typeof m.content === "string" ? m.content : (m.content ?? []).map((i: any) => i.text ?? "").join("");
const msgText = (m: any) => typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");

type FixtureOptions = {
  nexusMode?: "implicit" | "explicit" | "hold-synth" | "implicit-wait" | "resume-explicit" | "resume-skip-a";
  history?: any[];
  sessionScopeImpl?: ((() => Promise<string | undefined>) | null);
  sessionPermissionScope?: string;
  leafAgent?: "explorer" | "fixer";
  gateLeafFirstResponse?: boolean;
  /** Hold every leaf run's first response at the (re-armable) leaf gate. */
  gateLeafEachRun?: boolean;
  workspaceRoot?: boolean;
};

class Fixture {
  server!: Server;
  baseUrl = "";
  runtime!: DesktopAgentRuntime;
  projectDir = mkdtempSync(join(tmpdir(), "conv-proj-"));
  requests: Array<{ role: string; hasImage: boolean; messages: any[] }> = [];
  toolResults: Array<{ callerRole: string; name: string; text: string }> = [];
  errors: string[] = [];
  events: any[] = [];
  idsByRole: Record<string, string[]> = { parent: [], nexus: [] };
  readParentRaws: string[] = [];
  leafReadDone = false;
  /** Every scope ever stamped on a delegate tool call (probe, see below). */
  scopesStamped = new Set<string>();
  leafGate: Gate | null = null;
  leafGateArmed = false;
  nexusSynthGate: Gate | null = null;
  worktreeGate: Gate | null = null;
  worktreeGateArmed = false;
  parentStage = 0;
  nexusStage = 0;
  nexusResumePolls = 0;
  leafFirstSeen = false;
  opts: Required<FixtureOptions>;
  sessionScopeImpl: (() => Promise<string | undefined>) | null = null;

  constructor(opts: FixtureOptions = {}) {
    this.opts = {
      nexusMode: opts.nexusMode ?? "implicit",
      sessionPermissionScope: opts.sessionPermissionScope ?? "",
      leafAgent: opts.leafAgent ?? "explorer",
      gateLeafFirstResponse: opts.gateLeafFirstResponse ?? false,
      gateLeafEachRun: opts.gateLeafEachRun ?? false,
      workspaceRoot: opts.workspaceRoot ?? false,
      history: opts.history ?? [],
      sessionScopeImpl: opts.sessionScopeImpl ?? null,
    };
    this.sessionScopeImpl = this.opts.sessionScopeImpl;
    if (this.opts.gateLeafFirstResponse) { this.leafGate = makeGate(); this.leafGateArmed = true; }
    if (this.opts.nexusMode === "hold-synth") this.nexusSynthGate = makeGate();
  }

  record(id: string) { return (this.runtime as any).delegations.get(id); }
  records(): any[] { return [...(this.runtime as any).delegations.values()]; }
  recordByAgent(agent: string) { return this.records().find((r) => r.agentName === agent); }
  /** Session scopes actually stamped on delegate tool calls (behavioral probe). */
  delegateScopesSeen(): string[] { return [...this.scopesStamped]; }
  settledTaskRow(delegationId: string) {
    const msgs = this.events
      .map((e: any) => e?.event?.message ?? e?.message)
      .filter((m: any) => m?.toolResult?.details?.delegationId === delegationId && m.toolResult.details.status !== "running");
    return msgs[msgs.length - 1];
  }

  async waitFor(pred: () => boolean, what: string, timeout = 20000): Promise<void> {
    const start = Date.now();
    while (!pred()) {
      if (Date.now() - start > timeout) throw new Error(`timeout waiting for ${what}; errors=${JSON.stringify(this.errors)} stages p=${this.parentStage} n=${this.nexusStage}`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  async waitSettled(): Promise<void> {
    await this.waitFor(() => this.records().length > 0 && this.records().every((r) => r.status !== "running"), "all settled");
  }

  async start() {
    const pendingById = new Map<string, { name: string; role: string }>();
    const harvested = new Set<string>();
    const handler = async (req: any, res: any) => {
      try {
        if (req.method === "GET" && req.url?.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ data: ["parent", "nexus", "worker"].map((id) => ({ id, object: "model" })) }));
          return;
        }
        let body = "";
        for await (const part of req) body += part;
        const request = JSON.parse(body || "{}");
        const role = request.model === "parent" ? "parent" : request.model === "nexus" ? "nexus" : "leaf";
        const toolNames = (request.tools ?? []).map((t: any) => t.function?.name).filter(Boolean);
        const allText = (request.messages ?? []).map(msgText).join("\n");
        this.requests.push({ role, hasImage: allText.includes("image_url"), messages: request.messages ?? [] });
        for (const item of request.messages ?? []) {
          if (item.role !== "tool" || !item.tool_call_id) continue;
          const pend = pendingById.get(item.tool_call_id);
          if (!pend || harvested.has(item.tool_call_id)) continue;
          harvested.add(item.tool_call_id); pendingById.delete(item.tool_call_id);
          const text = toolText(item);
          this.toolResults.push({ callerRole: pend.role, name: pend.name, text });
          if (pend.name === "Task") {
            const m = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
            if (m) this.idsByRole[pend.role].push(m[0]);
          }
          if (pend.name === "ReadParentConversation") { this.readParentRaws.push(text); this.leafReadDone = true; }
        }
        const base = { id: `h-${Math.random()}`, object: "chat.completion.chunk", created: 1, model: request.model };
        const emit = (delta: any, fin: any = null) => res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: fin }] })}\n\n`);
        const emitTool = (id: string, name: string, args: unknown, fromRole: string) => { pendingById.set(id, { name, role: fromRole }); emit({ role: "assistant", tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }); emit({}, "tool_calls"); };
        const emitText = (text: string) => { emit({ role: "assistant", content: text }); emit({}, "stop"); };
        const ensure = (tool: string, roleKey: string, fromRole: string) => {
          if (toolNames.includes(tool)) return true;
          if (toolNames.includes("ToolSearch")) { emitTool(`search-${roleKey}-${tool}`, "ToolSearch", { query: tool }, fromRole); return false; }
          this.errors.push(`${role} not offered ${tool}; tools=${toolNames.join(",")}`);
          emitText(`${role.toUpperCase()}_NO_${tool.toUpperCase()}`);
          return false;
        };
        res.writeHead(200, { "content-type": "text/event-stream" });

        if (role === "parent") {
          if (this.parentStage === 0) {
            if (!ensure("Task", "p0", "parent")) { res.end("data: [DONE]\n\n"); return; }
            this.parentStage = 1;
            emitTool("p-task", "Task", { agent: "nexus", task: `Coordinate. ${BRIEF_MARKER} assignment.` }, "parent");
          } else if (this.parentStage === 1) {
            if (!ensure("TaskWait", "p1", "parent")) { res.end("data: [DONE]\n\n"); return; }
            this.parentStage = 2;
            const nid = this.idsByRole.parent[0];
            emitTool("p-wait", "TaskWait", nid ? { delegationIds: [nid] } : {}, "parent");
          } else {
            const waitRes = this.toolResults.filter((t) => t.name === "TaskWait" && t.callerRole === "parent").map((t) => t.text).join("\n");
            emitText(`ROOT_DONE leaf=${waitRes.includes("LEAF_REPORT") || waitRes.includes("FIXER_REPORT")}`);
          }
          res.end("data: [DONE]\n\n"); return;
        }

        if (role === "leaf") {
          const isFirst = !this.leafFirstSeen;
          this.leafFirstSeen = true;
          if ((isFirst || this.opts.gateLeafEachRun) && this.leafGate && this.leafGateArmed) {
            this.leafGate.signalEntered();
            await this.leafGate.promise;
            emitText("LEAF_FIRST");
            res.end("data: [DONE]\n\n"); return;
          }
          if (!this.leafReadDone && !allText.includes("image_url")) {
            if (!ensure("ReadParentConversation", "l0", "leaf")) { res.end("data: [DONE]\n\n"); return; }
            emitTool(`l-rpc-${this.requests.length}`, "ReadParentConversation", {}, "leaf");
          } else {
            const raw = this.readParentRaws[this.readParentRaws.length - 1] ?? "";
            const tag = this.opts.leafAgent === "fixer" ? "FIXER_REPORT" : "LEAF_REPORT";
            emitText(`${tag} seesBrief=${raw.includes(BRIEF_MARKER)} seesRoot=${raw.includes(ROOT_MARKER)} image=${allText.includes("image_url")}`);
          }
          res.end("data: [DONE]\n\n"); return;
        }

        // nexus
        if (this.nexusStage === 0) {
          if (!ensure("Task", "n0", "nexus")) { res.end("data: [DONE]\n\n"); return; }
          this.nexusStage = 1;
          emitTool("n-task", "Task", { agent: this.opts.leafAgent, task: `Leaf work. ${BRIEF_MARKER} leaf brief.` }, "nexus");
        } else if (this.nexusStage === 1 && this.opts.nexusMode === "resume-skip-a") {
          // Case (2): A is never waited on and never implicitly consumed;
          // resume the same chain immediately, in the same turn.
          this.nexusStage = 2;
          if (!ensure("Task", "n1r", "nexus")) { res.end("data: [DONE]\n\n"); return; }
          const aid0 = this.idsByRole.nexus[0];
          emitTool("n-resume-skip", "Task", { agent: this.opts.leafAgent, task: "Continue the leaf work.", resume: aid0 }, "nexus");
        } else if (this.nexusStage === 1) {
          if (this.opts.nexusMode === "implicit" || this.opts.nexusMode === "implicit-wait") {
            this.nexusStage = 2;
            emitText("NEXUS_WAITING");
          } else {
            if (!ensure("TaskWait", "n1", "nexus")) { res.end("data: [DONE]\n\n"); return; }
            this.nexusStage = 2;
            const lid = this.idsByRole.nexus[0];
            emitTool("n-wait", "TaskWait", lid ? { delegationIds: [lid] } : {}, "nexus");
          }
        } else {
          if (this.opts.nexusMode === "implicit-wait" && this.nexusStage === 2) {
            this.nexusStage = 3;
            if (!ensure("TaskWait", "n2", "nexus")) { res.end("data: [DONE]\n\n"); return; }
            emitTool("n-wait2", "TaskWait", {}, "nexus");
            res.end("data: [DONE]\n\n"); return;
          }
          if (this.opts.nexusMode === "resume-skip-a" && this.nexusStage === 2) {
            // Poll: while A has not settled the latest-list proof is
            // absent, so keep listing (TaskList never consumes). Once A
            // appears settled, resume in the same turn (no wait).
            const lastList = [...this.toolResults].reverse().find((t) => t.callerRole === "nexus" && t.name === "TaskList");
            const aSettled = !!lastList && /- explorer \([^)]*\), completed/.test(lastList.text);
            if (!aSettled && this.nexusResumePolls++ > 80) {
              this.errors.push("case2: leaf never settled in TaskList");
              emitText("NEXUS_POLL_TIMEOUT");
              res.end("data: [DONE]\n\n"); return;
            }
            if (!aSettled) {
              if (!ensure("TaskList", "n2p", "nexus")) { res.end("data: [DONE]\n\n"); return; }
              emitTool("n-list-poll", "TaskList", {}, "nexus");
              res.end("data: [DONE]\n\n"); return;
            }
            this.nexusStage = 25;
            if (!ensure("Task", "n2r2", "nexus")) { res.end("data: [DONE]\n\n"); return; }
            const aid1 = this.idsByRole.nexus[0];
            emitTool("n-resume-skip2", "Task", { agent: this.opts.leafAgent, task: "Continue the leaf work.", resume: aid1 }, "nexus");
            res.end("data: [DONE]\n\n"); return;
          }
          if (this.opts.nexusMode === "resume-skip-a" && this.nexusStage === 25) {
            this.nexusStage = 3;
            if (!ensure("TaskWait", "n2w", "nexus")) { res.end("data: [DONE]\n\n"); return; }
            // Idless: the fixture harvests ids from tool-result text, where
            // a resume result names its ancestor (A) before B, so an id
            // rebuilt from that text can silently retarget A. The idless
            // wait is the automatic-selection surface for the newest run.
            emitTool("n-wait-skip-b", "TaskWait", {}, "nexus");
            res.end("data: [DONE]\n\n"); return;
          }
          if (this.opts.nexusMode === "resume-explicit" && this.nexusStage === 2) {
            // A already accepted via the explicit wait above; resume the
            // same leaf chain (B), then accept B explicitly (stage 3).
            this.nexusStage = 3;
            if (!ensure("Task", "n2r", "nexus")) { res.end("data: [DONE]\n\n"); return; }
            const aid = this.idsByRole.nexus[0];
            emitTool("n-resume", "Task", { agent: this.opts.leafAgent, task: "Continue the leaf work.", resume: aid }, "nexus");
            res.end("data: [DONE]\n\n"); return;
          }
          if (this.opts.nexusMode === "resume-explicit" && this.nexusStage === 3) {
            this.nexusStage = 4;
            if (!ensure("TaskWait", "n3w", "nexus")) { res.end("data: [DONE]\n\n"); return; }
            const bid = this.idsByRole.nexus[1];
            emitTool("n-wait-b", "TaskWait", bid ? { delegationIds: [bid] } : {}, "nexus");
            res.end("data: [DONE]\n\n"); return;
          }
          if (this.opts.nexusMode === "hold-synth" && this.nexusSynthGate && this.nexusStage === 2) {
            this.nexusStage = 3;
            this.nexusSynthGate.signalEntered();
            await this.nexusSynthGate.promise;
          }
          const toolRes = this.toolResults.filter((t) => t.callerRole === "nexus").map((t) => t.text).join("\n");
          const sawLeaf = toolRes.includes("LEAF_REPORT") || toolRes.includes("FIXER_REPORT") || allText.includes("LEAF_REPORT") || allText.includes("FIXER_REPORT");
          const channels = [toolRes.includes("LEAF_REPORT") || toolRes.includes("FIXER_REPORT") ? "tool" : "", allText.includes("LEAF_REPORT") || allText.includes("FIXER_REPORT") ? "msg" : ""].filter(Boolean).join("+");
          const count = (allText.match(/FIXER_REPORT/g) ?? []).length + (toolRes.match(/FIXER_REPORT/g) ?? []).length;
          emitText(`NEXUS_SYNTH sawLeaf=${sawLeaf} channels=${channels} count=${count}`);
        }
        res.end("data: [DONE]\n\n");
      } catch (e: any) {
        this.errors.push(String(e?.stack ?? e));
        if (!res.headersSent) res.writeHead(500);
        res.end();
      }
    };
    this.server = createServer(handler);
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    const port = (this.server.address() as any).port;
    this.baseUrl = `http://127.0.0.1:${port}/v1`;
    const prov = (modelId: string) => ({ id: "fixture", name: "Fixture", modelId, baseUrl: this.baseUrl, apiKey: "", authKind: "none", apiStyle: "openai-chat", supportsReasoning: false, supportedThinkingLevels: ["off"] });
    this.runtime = new DesktopAgentRuntime({
      sessionId: SESSION,
      agentDefinition: BUILTIN_DEFAULT_AGENT,
      provider: prov("parent"),
      thinkingLevel: "off",
      projectPath: this.projectDir,
      ...(this.opts.workspaceRoot ? { workspaceRoot: this.projectDir } : {}),
      ...(this.opts.sessionPermissionScope ? { sessionPermissionScope: this.opts.sessionPermissionScope } : {}),
      ...(this.opts.history.length ? { history: this.opts.history } : {}),
      ...(this.sessionScopeImpl ? { resolveSessionPermissionScope: () => this.sessionScopeImpl!() } : {}),
      commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
      agentCatalog: {
        agents: [
          BUILTIN_DEFAULT_AGENT,
          // Test-only user-defined coordinator (tools [] is legal), injected
          // directly; no builtin `nexus` ships with the product. Delegation
          // authority comes from the organization below, never the definition.
          { id: "nexus", name: "nexus", description: "Coordinator", prompt: "Decompose and delegate.", tools: [], scope: "global", model: { providerId: "fixture", modelId: "nexus" } },
          { id: "explorer", name: "explorer", description: "Explorer", prompt: "Report findings.", tools: ["Read"], scope: "global", model: { providerId: "fixture", modelId: "worker" } },
          { id: "fixer", name: "fixer", description: "Writer", prompt: "Write things.", tools: ["Write"], scope: "global", model: { providerId: "fixture", modelId: "worker" } },
        ],
        organization: { parents: { nexus: "default", explorer: "nexus", fixer: "nexus" } },
        diagnostics: [],
      },
      subagentProviders: { "fixture/nexus": prov("nexus"), "fixture/worker": prov("worker") },
      host: {
        onNotification: () => () => {},
        call: async (method: string, params: any = {}) => {
          if (method === "project.instructions.resolve") return { entries: [] };
          if (method === "worktree.delegate.create") {
            if (this.worktreeGateArmed && this.worktreeGate) { this.worktreeGate.signalEntered(); await this.worktreeGate.promise; }
            return { worktree: { branch: "pi-desktop/s-d", status: "active" } };
          }
          if (method === "worktree.delegate.settle") return { settlement: { result: "merged", commits: 0 } };
          if (method === "tools.execute") return { ok: true, content: "fixture" };
          return {};
        },
      },
      onEvent: (e: any) => { this.events.push(e); },
    } as any);
    // Behavioral probe: the runtime stamps each delegate tool call's scope
    // into `delegatePermissionScopes` only for the call's duration (deleted
    // in `finally`), so a post-settlement read always sees an empty map.
    // Record every stamp instead — same observable behavior, read whenever.
    const stamped = this.scopesStamped;
    (this.runtime as any).delegatePermissionScopes = new (class extends Map<string, string> {
      override set(key: string, value: string) { stamped.add(value); return super.set(key, value); }
    })();
  }

  async runPrompt() {
    await this.runtime.prompt(`Root request ${ROOT_MARKER}: coordinate via nexus.`);
    await this.waitSettled();
  }

  async close() {
    try { this.leafGate?.release(); } catch {}
    try { this.nexusSynthGate?.release(); } catch {}
    try { this.worktreeGate?.release(); } catch {}
    try { await this.runtime?.dispose(); } catch {}
    try { (this.server as any)?.closeAllConnections?.(); } catch {}
    if (this.server) await new Promise((r) => this.server.close(r));
  }
}

const fixtures: Fixture[] = [];
async function makeFixture(opts?: FixtureOptions) {
  const f = new Fixture(opts);
  fixtures.push(f);
  await f.start();
  return f;
}
afterEach(async () => {
  while (fixtures.length) await fixtures.pop()!.close();
});

/** Report blocks Nexus received through TaskWait tool results, per id. */
function nexusTaskWaitReportCount(f: Fixture, delegationId: string): number {
  const header = `## explorer (${delegationId})`;
  return f.toolResults
    .filter((t) => t.callerRole === "nexus" && t.name === "TaskWait")
    .reduce((n, t) => n + t.text.split(header).length - 1, 0);
}
/** Distinct user-prompt leaf-report bodies injected into Nexus turns. */
function implicitLeafWakeTexts(f: Fixture): string[] {
  const seen = new Set<string>();
  for (const req of f.requests.filter((r) => r.role === "nexus")) {
    for (const m of req.messages ?? []) {
      if (m.role !== "user") continue;
      const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
      if (text.includes("LEAF_REPORT") || text.includes("FIXER_REPORT")) seen.add(text);
    }
  }
  return [...seen];
}

describe("nested delegation convergence (real model loops)", () => {
  it("implicit: delegating run consumes settled child report before finalizing; delivery marked only on consumption", async () => {
    const f = await makeFixture({ nexusMode: "implicit" });
    await f.runPrompt();
    const nexusText = f.toolResults.filter((t) => t.callerRole === "parent" && t.name === "TaskWait").map((t) => t.text).join("\n");
    expect(nexusText).toContain("NEXUS_SYNTH sawLeaf=true");
    expect(nexusText).toContain("channels=msg");
    const leaf = f.recordByAgent("explorer");
    expect(leaf.deliveredToParent).toBe(true);
    // Case (3) genuinely unread: exactly one implicit injection is the
    // legal entry for a report nobody waited on, and no report arrives
    // through TaskWait.
    expect(implicitLeafWakeTexts(f).length).toBe(1);
    expect(nexusTaskWaitReportCount(f, leaf.delegationId)).toBe(0);
  }, 60000);

  it("explicit TaskWait still delivers the leaf report (base two-level behavior preserved)", async () => {
    const f = await makeFixture({ nexusMode: "explicit" });
    await f.runPrompt();
    const nexusText = f.toolResults.filter((t) => t.callerRole === "parent" && t.name === "TaskWait").map((t) => t.text).join("\n");
    expect(nexusText).toContain("NEXUS_SYNTH sawLeaf=true");
    expect(nexusText).toContain("channels=tool");
    expect(f.recordByAgent("explorer").deliveredToParent).toBe(true);
  }, 60000);

  it("case 1: TaskWait(A) and TaskWait(B) both accepted in history; zero implicit wakes, A not superseded", async () => {
    const f = new Fixture({ nexusMode: "resume-explicit" });
    fixtures.push(f);
    await f.start();
    await f.runtime.prompt("Coordinate this. " + ROOT_MARKER);
    await f.waitSettled();
    const leaves = f.records().filter((r: any) => r.agentName === "explorer")
      .sort((x: any, y: any) => x.startedAt - y.startedAt);
    expect(leaves.length).toBe(2);
    const [a, b] = leaves;
    // Acceptance is a business event at the toolResult history boundary:
    // both reports reached Nexus exactly once, only through TaskWait.
    expect(a.deliveredToParent).toBe(true);
    expect(b.deliveredToParent).toBe(true);
    expect(nexusTaskWaitReportCount(f, a.delegationId)).toBe(1);
    expect(nexusTaskWaitReportCount(f, b.delegationId)).toBe(1);
    // A was accepted, so it is consumed — never dispositioned superseded.
    expect(a.reportSupersededBy).toBeUndefined();
    expect(b.reportSupersededBy).toBeUndefined();
    // Strict: a successful TaskWait leaves nothing for the drain to inject.
    expect(implicitLeafWakeTexts(f)).toEqual([]);
    const nexus = f.recordByAgent("nexus");
    expect(nexus.status).toBe("completed");
    expect(nexus.result.report).toContain("NEXUS_SYNTH sawLeaf=true");
    expect(f.errors).toEqual([]);
  }, 60000);

  it("case 2: A never accepted, B accepted via TaskWait; A superseded, zero implicit wakes", async () => {
    const f = new Fixture({ nexusMode: "resume-skip-a" });
    fixtures.push(f);
    await f.start();
    await f.runtime.prompt("Coordinate this. " + ROOT_MARKER);
    await f.waitSettled();
    const leaves = f.records().filter((r: any) => r.agentName === "explorer")
      .sort((x: any, y: any) => x.startedAt - y.startedAt);
    expect(leaves.length).toBe(2);
    const [a, b] = leaves;
    expect(b.deliveredToParent).toBe(true);
    expect(nexusTaskWaitReportCount(f, b.delegationId)).toBe(1);
    expect(nexusTaskWaitReportCount(f, a.delegationId)).toBe(0);
    // A was never accepted: B's acceptance supersedes it (no receipt
    // fiction), and the drain delivers nothing — neither B again nor A.
    expect(a.reportSupersededBy).toBe(b.delegationId);
    expect(a.deliveredToParent).toBeFalsy();
    expect(a.reportDelivered).toBe(false);
    expect(implicitLeafWakeTexts(f)).toEqual([]);
    const nexus = f.recordByAgent("nexus");
    expect(nexus.status).toBe("completed");
    expect(nexus.result.report).toContain("NEXUS_SYNTH sawLeaf=true");
    expect(f.errors).toEqual([]);
  }, 60000);

  it("user-continued leaf reads its direct Nexus parent, not root; session permission survives user resume", async () => {
    const f = await makeFixture({ nexusMode: "explicit", sessionPermissionScope: "ask" });
    await f.runPrompt();
    const leafId = f.idsByRole.nexus[0];
    const liveLeaf = f.record(leafId);
    expect(f.delegateScopesSeen()).toContain("ask");
    expect(liveLeaf.permissionScope).toBeUndefined();
    f.leafReadDone = false;
    const cont = await f.runtime.continueSubagent({ sessionId: SESSION, delegationId: leafId, content: "keep going user", messageId: "uc-readparent-1" } as any);
    await f.waitSettled();
    const resumed = f.record(cont.delegationId);
    expect(resumed.permissionScope).toBeUndefined();
    expect(f.delegateScopesSeen()).toContain("ask");
    expect(resumed.parentChainId).toBe(liveLeaf.parentChainId);
    const lastRaw = f.readParentRaws[f.readParentRaws.length - 1] ?? "";
    expect(lastRaw).toContain(BRIEF_MARKER);
    expect(lastRaw).not.toContain(ROOT_MARKER);
    // New writes define no permission; a historical row carrying one is
    // still read back by recovery (compat), tested on a hand-built row.
    await f.waitFor(() => !!f.settledTaskRow(cont.delegationId), "settlement row");
    const settledRow = f.settledTaskRow(cont.delegationId);
    expect(settledRow.toolResult.details.permissionScope).toBeUndefined();
    const historicalRow = { ...settledRow, toolResult: { ...settledRow.toolResult, details: { ...settledRow.toolResult.details, permissionScope: "ask" } } };
    const recovered = buildRecoveredDelegations([historicalRow]).find((d) => d.delegationId === cont.delegationId);
    expect(recovered?.permissionScope).toBe("ask");
  }, 60000);

  it("S8: session ask is the single permission for nexus and leaf, fresh and user-resumed", async () => {
    const f = await makeFixture({ nexusMode: "explicit", sessionPermissionScope: "ask" });
    await f.runPrompt();
    const leafId = f.idsByRole.nexus[0];
    expect(f.recordByAgent("nexus").permissionScope).toBeUndefined();
    expect(f.record(leafId).permissionScope).toBeUndefined();
    expect(f.delegateScopesSeen()).toContain("ask");
    expect(f.delegateScopesSeen()).not.toContain("auto");
    const cont = await f.runtime.continueSubagent({ sessionId: SESSION, delegationId: leafId, content: "keep going user", messageId: "uc-s8-1" } as any);
    await f.waitSettled();
    expect(f.record(cont.delegationId).permissionScope).toBeUndefined();
    expect(f.delegateScopesSeen()).toContain("ask");
    // New writes define no permission; historical rows still read back.
    await f.waitFor(() => !!f.settledTaskRow(cont.delegationId), "settlement row");
    const settledRow = f.settledTaskRow(cont.delegationId);
    expect(settledRow.toolResult.details.permissionScope).toBeUndefined();
    const historicalRow = { ...settledRow, toolResult: { ...settledRow.toolResult, details: { ...settledRow.toolResult.details, permissionScope: "ask" } } };
    const recovered = buildRecoveredDelegations([historicalRow]).find((d) => d.delegationId === cont.delegationId);
    expect(recovered?.permissionScope).toBe("ask");
  }, 60000);

  it("user resume reserves ownership before async spawn: alive parent cannot finalize past an accepted child", async () => {
    const f = await makeFixture({ nexusMode: "hold-synth", leafAgent: "fixer", workspaceRoot: true });
    f.worktreeGate = makeGate();
    const promptP = f.runtime.prompt(`Root request ${ROOT_MARKER}: coordinate via nexus.`);
    promptP.catch(() => {});
    // Nexus reached its synth request and the fixture is holding that response.
    await f.waitFor(() => f.nexusSynthGate !== null && f.nexusStage === 3, "nexus synth held");
    const fixerId = f.idsByRole.nexus[0];
    expect(fixerId).toBeTruthy();
    f.worktreeGateArmed = true;
    const contP = f.runtime.continueSubagent({ sessionId: SESSION, delegationId: fixerId, content: "second fixer pass", messageId: "uc-reserve-1" } as any);
    contP.catch(() => {});
    // Continue spawn is inside gated worktree creation: child not yet registered.
    await f.waitFor(() => f.worktreeGate !== null, "worktree gate armed");
    await Promise.race([f.worktreeGate!.entered, new Promise((r) => setTimeout(r, 15000))]);
    // Let the parent finish its held turn and reach finalization checks.
    f.nexusSynthGate!.release();
    await new Promise((r) => setTimeout(r, 600));
    const nexusBeforeRelease = f.recordByAgent("nexus");
    expect(nexusBeforeRelease.status).toBe("running");
    f.worktreeGateArmed = false;
    f.worktreeGate!.release();
    const cont = await contP;
    await promptP.catch(() => {});
    await f.waitSettled();
    const nexus = f.recordByAgent("nexus");
    expect(nexus.status).not.toBe("running");
    const resumed = f.record(cont.delegationId);
    expect(resumed.parentChainId).toBe(nexus.delegateSessionId);
    const parentWait = f.toolResults.filter((t) => t.callerRole === "parent" && t.name === "TaskWait").map((t) => t.text).join("\n");
    expect(parentWait).toContain("NEXUS_SYNTH sawLeaf=true");
  }, 90000);

  it("steer: stale segment fails coded, chain-scoped idempotency, image-only steer and over-cap rejection", async () => {
    const f = await makeFixture({ nexusMode: "explicit", gateLeafFirstResponse: true });
    const promptP = f.runtime.prompt(`Root request ${ROOT_MARKER}: coordinate via nexus.`);
    promptP.catch(() => {});
    await f.waitFor(() => f.leafGate !== null, "leaf gate");
    await Promise.race([f.leafGate!.entered, new Promise((r) => setTimeout(r, 15000))]);
    const leafId = () => f.recordByAgent("explorer")?.delegationId;
    await f.waitFor(() => !!leafId(), "leaf record");
    // Over-cap images fail closed before touching the loop.
    const over = Array.from({ length: 9 }, (_, i) => ({ kind: "image", name: `x${i}.png`, ref: `r${i}`, data: "QUJD", mimeType: "image/png" }));
    await expect(f.runtime.steerSubagent({ sessionId: SESSION, delegationId: leafId(), content: "", messageId: "steer-over", attachments: over } as any)).rejects.toMatchObject({ errorCode: "INVALID_ARGUMENT" });
    // Image-only steer is accepted and reaches the leaf loop.
    const img = [{ kind: "image", name: "shot.png", ref: "ref-1", data: "QUJD", mimeType: "image/png" }];
    const steerRes = await f.runtime.steerSubagent({ sessionId: SESSION, delegationId: leafId(), content: "", messageId: "steer-img-1", attachments: img } as any);
    expect(steerRes.accepted).toBe(true);
    f.leafGate!.release();
    f.leafGateArmed = false;
    await promptP.catch(() => {});
    await f.waitSettled();
    await f.waitFor(() => f.requests.some((r) => r.role === "leaf" && r.hasImage), "leaf saw steer image");
    const firstLeaf = f.record(leafId());
    expect(firstLeaf.steeredMessageIds?.has("steer-img-1")).toBe(true);
    // Stale segment steer fails closed coded, never silently resumes.
    await expect(f.runtime.steerSubagent({ sessionId: SESSION, delegationId: leafId(), content: "late", messageId: "steer-late-1" } as any)).rejects.toMatchObject({ errorCode: "DELEGATION_NOT_RUNNING" });
    expect(f.records().filter((r) => r.agentName === "explorer").length).toBe(1);
    // Chain-scoped message idempotency: same messageId on the next segment is already-applied.
    f.leafReadDone = false;
    const cont = await f.runtime.continueSubagent({ sessionId: SESSION, delegationId: leafId(), content: "continue please", messageId: "uc-steer-chain-1" } as any);
    const seg2 = f.record(cont.delegationId);
    let chainSteerError: any;
    try { await f.runtime.steerSubagent({ sessionId: SESSION, delegationId: cont.delegationId, content: "", messageId: "steer-img-1", attachments: img } as any); } catch (e) { chainSteerError = e; }
    if (chainSteerError) expect(chainSteerError.errorCode).toBe("DELEGATION_NOT_RUNNING");
    expect(seg2.steeredMessageIds?.has("steer-img-1") ?? false).toBe(false);
    await f.waitSettled();
  }, 90000);

  it("pinned user-input retries across terminal and successor runs never duplicate; new messageId stays a new request", async () => {
    const f = await makeFixture({ nexusMode: "explicit", gateLeafFirstResponse: true, gateLeafEachRun: true });
    const promptP = f.runtime.prompt(`Root request ${ROOT_MARKER}: coordinate via nexus.`);
    promptP.catch(() => {});
    const leafId = () => f.recordByAgent("explorer")?.delegationId;
    await f.waitFor(() => !!leafId(), "leaf record");
    const steerText = "PINNED_STEER_MARKER_1";
    const markerCount = (m: string) =>
      f.requests.filter((r) => r.role === "leaf" && JSON.stringify(r.messages).includes(m)).length;
    const explorerCount = () => f.records().filter((r) => r.agentName === "explorer").length;

    // Original steer accepted on the running leaf; same-id retry while it
    // is still running returns the original acceptance.
    const s1 = await f.runtime.steerSubagent({ sessionId: SESSION, delegationId: leafId(), content: steerText, messageId: "pin-steer-1" } as any);
    expect(s1.accepted).toBe(true);
    const s1again = await f.runtime.steerSubagent({ sessionId: SESSION, delegationId: leafId(), content: steerText, messageId: "pin-steer-1" } as any);
    expect(s1again.accepted).toBe(true);
    expect(s1again.delegationId).toBe(leafId());

    f.leafGate!.release();
    f.leafGateArmed = false;
    await promptP.catch(() => {});
    await f.waitSettled();
    const markersAfterSettle = markerCount(steerText);
    expect(markersAfterSettle).toBeGreaterThanOrEqual(1);
    expect(explorerCount()).toBe(1);
    expect(f.record(leafId()).status).not.toBe("running");

    // CROSS: pinned steer retry after the original run is terminal, aimed
    // at the original delegation with its original turn — accepted as the
    // original result, never re-enqueued onto any loop.
    const sRetry = await f.runtime.steerSubagent({
      sessionId: SESSION, delegationId: leafId(), content: steerText, messageId: "pin-steer-1",
      ...(s1.turnId ? { expectedTurnId: s1.turnId } : {}),
    } as any);
    expect(sRetry.accepted).toBe(true);
    expect(explorerCount()).toBe(1);
    expect(markerCount(steerText)).toBe(markersAfterSettle);

    // Successor run, held deterministically running at its first response.
    f.leafGate = makeGate();
    f.leafGateArmed = true;
    const cont = await f.runtime.continueSubagent({ sessionId: SESSION, delegationId: leafId(), content: "continue pin", messageId: "uc-pin-1" } as any);
    expect(cont.accepted).toBe(true);
    expect(cont.delegationId).not.toBe(leafId());
    expect(explorerCount()).toBe(2);
    await Promise.race([f.leafGate.entered, new Promise((r) => setTimeout(r, 15000))]);
    expect(f.record(cont.delegationId).status).toBe("running");

    // CROSS: same-id continue retry while the successor run has started
    // returns the original spawn instead of forking the chain again.
    const contRetryStarted = await f.runtime.continueSubagent({ sessionId: SESSION, delegationId: leafId(), content: "continue pin", messageId: "uc-pin-1" } as any);
    expect(contRetryStarted.accepted).toBe(true);
    expect(contRetryStarted.delegationId).toBe(cont.delegationId);
    expect(explorerCount()).toBe(2);

    // CROSS: pinned steer aimed at the successor segment is already
    // applied chain-wide — accepted, with no enqueue on the successor.
    const sSeg2 = await f.runtime.steerSubagent({ sessionId: SESSION, delegationId: cont.delegationId, content: steerText, messageId: "pin-steer-1" } as any);
    expect(sSeg2.accepted).toBe(true);

    // Positive path: a NEW messageId steer on the running successor is a
    // genuine new enqueue and reaches its loop.
    const newSteerText = "NEW_STEER_MARKER_2";
    const sNew = await f.runtime.steerSubagent({ sessionId: SESSION, delegationId: cont.delegationId, content: newSteerText, messageId: "pin-steer-2" } as any);
    expect(sNew.accepted).toBe(true);

    f.leafGate!.release();
    f.leafGateArmed = false;
    await f.waitSettled();
    // Request-marker counts cannot prove non-duplication here: the
    // successor's loop legitimately carries the prior transcript, so the
    // original steer text reappears in its requests without any new
    // enqueue. The delivery records are the observable: pin-steer-1 is
    // recorded exactly once on seg1, never on seg2; the new id exactly
    // once on seg2.
    const steerRecorded = (delegationId: string | undefined, id: string) =>
      !!delegationId && f.record(delegationId).steeredMessageIds?.has(id) === true;
    expect(steerRecorded(leafId(), "pin-steer-1")).toBe(true);
    expect(steerRecorded(cont.delegationId, "pin-steer-1")).toBe(false);
    expect(steerRecorded(cont.delegationId, "pin-steer-2")).toBe(true);
    expect(markerCount(newSteerText)).toBeGreaterThanOrEqual(1);
    expect(explorerCount()).toBe(2);

    // CROSS: same-id continue retry after the successor has completed
    // still returns the original spawn; no new run is opened.
    const contRetryDone = await f.runtime.continueSubagent({ sessionId: SESSION, delegationId: leafId(), content: "continue pin", messageId: "uc-pin-1" } as any);
    expect(contRetryDone.accepted).toBe(true);
    expect(contRetryDone.delegationId).toBe(cont.delegationId);
    expect(explorerCount()).toBe(2);

    // Positive path: after the ack, a new messageId is a new request and
    // spawns the next segment.
    const cont2 = await f.runtime.continueSubagent({ sessionId: SESSION, delegationId: cont.delegationId, content: "continue again", messageId: "uc-pin-2" } as any);
    expect(cont2.accepted).toBe(true);
    expect(cont2.delegationId).not.toBe(cont.delegationId);
    expect(explorerCount()).toBe(3);
    await f.waitSettled();
  }, 90000);

  it("image-only user continue opens a new run carrying the image; same messageId returns the same delegation", async () => {
    const f = await makeFixture({ nexusMode: "explicit" });
    await f.runPrompt();
    const leafId = f.idsByRole.nexus[0];
    const img = [{ kind: "image", name: "shot.png", ref: "ref-9", data: "QUJD", mimeType: "image/png" }];
    const before = f.requests.filter((r) => r.role === "leaf" && r.hasImage).length;
    const cont = await f.runtime.continueSubagent({ sessionId: SESSION, delegationId: leafId, content: "", messageId: "uc-img-1", attachments: img } as any);
    const again = await f.runtime.continueSubagent({ sessionId: SESSION, delegationId: leafId, content: "", messageId: "uc-img-1", attachments: img } as any);
    expect(again.delegationId).toBe(cont.delegationId);
    await f.waitSettled();
    await f.waitFor(() => f.requests.some((r) => r.role === "leaf" && r.hasImage), "leaf saw continue image");
    expect(f.requests.filter((r) => r.role === "leaf" && r.hasImage).length).toBeGreaterThan(before);
  }, 60000);

  it("F2: implicit consumption turn calling idless TaskWait does not re-inject the claimed report", async () => {
    const f = await makeFixture({ nexusMode: "implicit-wait" });
    await f.runPrompt();
    const nexusReqs = f.requests.filter((r) => r.role === "nexus");
    const lastMessages = JSON.stringify(nexusReqs[nexusReqs.length - 1].messages);
    expect((lastMessages.match(/LEAF_REPORT/g) ?? []).length).toBe(1);
    expect(f.recordByAgent("explorer").deliveredToParent).toBe(true);
  }, 60000);

  it("restart: resumed nested leaf reads recovered Nexus parent (never root) under the current session ask scope", async () => {
    const f = await makeFixture({ nexusMode: "explicit", sessionPermissionScope: "ask" });
    await f.runPrompt();
    const leafId = f.idsByRole.nexus[0];
    await f.waitFor(() => !!f.settledTaskRow(leafId), "leaf settlement row");
    // Host persistence replaces each immediate Task row's snapshot in place,
    // preserving the row's toolArgs/identity fields. The fixture runtime's
    // transcriptHistory holds delegate rows only, so prepend the root's
    // settled Task row (harvested from the same events the host persists).
    const delegateRows = (f.runtime as any).transcriptHistory.map((m: any) => {
      const id = m?.toolResult?.details?.delegationId ?? m?.details?.delegationId;
      const settled = id ? f.settledTaskRow(id) : undefined;
      const details = settled?.toolResult?.details;
      return details ? { ...m, details, status: details.status ?? m.status } : m;
    });
    const parentChainId = f.record(leafId).parentChainId;
    const nexusToolCallId = delegateRows.find((m: any) => m.agentName === "nexus")?.parentToolCallId;
    // The fixture parent's emitted Task arguments (its stage-0 emitTool call).
    const nexusArgs = { agent: "nexus", task: `Coordinate. ${BRIEF_MARKER} assignment.` };
    const nexusSettled = f.settledTaskRow(parentChainId);
    const nexusRow = { role: "tool", toolName: "Task", toolCallId: nexusToolCallId, toolArgs: { agent: nexusArgs.agent, task: nexusArgs.task }, toolResult: { details: nexusSettled.toolResult.details }, createdAt: nexusSettled.timestamp ?? Date.now() };
    const f2 = await makeFixture({ history: [nexusRow, ...delegateRows], sessionPermissionScope: "ask" });
    const cont = await f2.runtime.continueSubagent({ sessionId: SESSION, delegationId: leafId, content: "keep going after restart", messageId: "uc-restart-1" } as any);
    await f2.waitSettled();
    const resumed = f2.record(cont.delegationId);
    expect(resumed.permissionScope).toBeUndefined();
    expect(resumed.agentId).toBe("explorer");
    expect(resumed.parentChainId).toBe(f.record(leafId).parentChainId);
    const lastRaw = f2.readParentRaws[f2.readParentRaws.length - 1] ?? "";
    expect(lastRaw).toContain(BRIEF_MARKER);
    expect(lastRaw).not.toContain(ROOT_MARKER);
  }, 60000);

  it("admission: session tightened auto->ask caps a user resume; failed authority read rejects without registering", async () => {
    const f = await makeFixture({ nexusMode: "explicit", sessionScopeImpl: async () => "auto" });
    await f.runPrompt();
    const leafId = f.idsByRole.nexus[0];
    expect(f.record(leafId).permissionScope).toBeUndefined();
    expect(f.delegateScopesSeen()).toContain("auto");
    f.sessionScopeImpl = async () => "ask";
    // The resumed leaf must execute a scoped tool for the tightened scope to
    // be stamped; reset the script flag so it calls ReadParentConversation.
    f.leafReadDone = false;
    const cont = await f.runtime.continueSubagent({ sessionId: SESSION, delegationId: leafId, content: "keep going tightened", messageId: "uc-tighten-1" } as any);
    await f.waitSettled();
    expect(f.record(cont.delegationId).permissionScope).toBeUndefined();
    expect(f.delegateScopesSeen()).toContain("ask");
    f.sessionScopeImpl = async () => { throw new Error("host authority unavailable"); };
    const before = f.records().filter((r) => r.agentName === "explorer").length;
    await expect(f.runtime.continueSubagent({ sessionId: SESSION, delegationId: leafId, content: "keep going unverifiable", messageId: "uc-unverifiable-1" } as any)).rejects.toBeTruthy();
    expect(f.records().filter((r) => r.agentName === "explorer").length).toBe(before);
  }, 60000);
});

describe("spawn authority session scope (ADR 0354)", () => {
  // One permission source: the current session value. Ancestor records and
  // definitions never raise or lower it, so missing/malformed recovery data
  // cannot change the outcome; only the session scope itself matters.
  it("missing or malformed ancestor data leaves the session scope untouched", () => {
    const missing = resolveSpawnAuthority({ delegations: [], resumedChain: { parentChainId: "nexus-chain" }, getChain: () => undefined, sessionPermissionScope: "auto" });
    expect(missing.effectivePermissionScope).toBe("auto");
    const malformed = resolveSpawnAuthority({ delegations: [], resumedChain: { parentChainId: "nexus-chain" }, getChain: () => ({ delegateSessionId: "nexus-chain", agentName: "nexus", toolCallIds: [] }) as any, sessionPermissionScope: "auto" });
    expect(malformed.effectivePermissionScope).toBe("auto");
  });
  it("a recovered ancestor scope never widens or narrows the session scope; root-owned spawns unchanged", () => {
    const proven = resolveSpawnAuthority({ delegations: [], resumedChain: { parentChainId: "nexus-chain" }, getChain: () => ({ delegateSessionId: "nexus-chain", agentName: "nexus", toolCallIds: [], permissionScope: "accept-edits" }) as any, sessionPermissionScope: "ask" });
    expect(proven.effectivePermissionScope).toBe("ask");
    const root = resolveSpawnAuthority({ delegations: [], resumedChain: {}, sessionPermissionScope: "auto" });
    expect(root.effectivePermissionScope).toBe("auto");
  });
});
