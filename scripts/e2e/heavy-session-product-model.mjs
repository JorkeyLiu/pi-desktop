// Loopback model fixture for the heavy-session product-path E2E.
//
// One SSE endpoint is the only model boundary. Root and every worker share
// the same model id, so the speaker is recovered from the wire by persona
// marker in the system prompt (the org fixture's pinPersona discipline):
// root carries HV-ROOT-PERSONA, workers carry HV-WORKER-PERSONA plus a
// per-worker brief marker HVWnn in their task text. Tool-call shapes follow
// the agent-organization fixture exactly: Task {agent, description, task}
// (the real "Delegation <id> started:" receipt first, the working-cap
// refusal when full, completion via TaskWait/wakeup report blocks), TaskWait {},
// Read {path}. Pacing runs on this server's own clock — delays are awaited
// between SSE writes here, independent of renderer state — and every write
// is recorded with worker key, request index, wall timestamp and bytes.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

import { CAP_REFUSAL_RE, NOTE_FILE, NOTE_MARKER, WORKER_AGENT } from "./heavy-session-product-config.mjs";
import { waitFor } from "./wait.mjs";

export const ROOT_PERSONA = "HV-ROOT-PERSONA";
export const WORKER_PERSONA = "HV-WORKER-PERSONA";
export const TRIGGER = "HV-PRODUCT-TRIGGER";
export const ROOT_FINAL = "HV-ROOT-FINAL";

const pad2 = (n) => String(n).padStart(2, "0");
export const workerKey = (i) => `HVW${pad2(i)}`;
export const workerTitle = (i) => `Heavy worker ${i}`;
export const doneMarker = (i) => `${workerKey(i)}-DONE`;
export const tokenFor = (i, round, chunk, turn = 1) =>
  turn > 1 ? `${workerKey(i)}T${turn}R${round}C${pad2(chunk)}` : `${workerKey(i)}R${round}C${pad2(chunk)}`;
export const briefFor = (i, turn = 1) =>
  `${workerKey(i)}-R1 read ${NOTE_FILE} in your own rounds and report what it contains${turn > 1 ? ` sustained turn ${turn}` : ""}`;

/** Parse a repeated-turn trigger (`HV-PRODUCT-TRIGGER-T<n>`); bare trigger is turn 1. */
export function triggerTurnOf(text) {
  const match = /HV-PRODUCT-TRIGGER(?:-T(\d+))?/.exec(String(text ?? ""));
  return match ? (match[1] ? Number(match[1]) : 1) : null;
}

/** Optional payload-size control: unique token first, then filler after it. */
export function paddedChunk(token, padChars = 0) {
  const clean = Math.max(0, Math.floor(padChars) || 0);
  return clean > 0 ? `${token} ${"x".repeat(clean)} ` : `${token} `;
}

export function expectedWorkerTokens(config, i, turn = 1) {
  const tokens = [];
  for (let r = 1; r <= config.rounds; r += 1) {
    for (let c = 0; c < config.chunksPerRound; c += 1) tokens.push(tokenFor(i, r, c, turn));
  }
  tokens.push(tokenFor(i, config.rounds + 1, 0, turn));
  return tokens;
}

export function expectedWorkerFinalText(config, i, turn = 1) {
  return `${doneMarker(i)} ${NOTE_MARKER} rounds=${config.rounds}${turn > 1 ? ` turn=${turn}` : ""}`;
}

export function expectedRootFinalText(config, reports, turn = 1) {
  const done = [...reports].sort((a, b) => a - b).map(doneMarker).join(",");
  return `${ROOT_FINAL} workers=${config.workers} reports=${done}${turn > 1 ? ` turn=${turn}` : ""}`;
}

/**
 * Independent Task-card expectations for one worker in one root turn.
 * Derived ONLY from this fixture's scripted worker history (decideWorker):
 * the worker makes rounds+1 requests; requests 1..rounds end with a Read
 * tool call and request rounds+1 is final text. The agent loop emits a
 * child's message_end BEFORE executing that message's tool calls, and
 * turn_start precedes each request, so the runtime progress snapshot at
 * message_end k carries turns=k, toolCalls=k-1 (k=1..rounds+1). The final
 * request's message_end and the settlement snapshot carry identical
 * figures (rounds+1, rounds); the join tolerates that duplicate as an
 * extra, never as a new expectation. Usage/context stay null: per-segment
 * usage depends on requestBytes/history and context is a product estimate
 * the fixture cannot independently predict.
 */
export function fixtureExpectations(config, { workerIndex = null, turn = 1 } = {}) {
  const rounds = Math.max(0, Math.floor(config?.rounds ?? 0) || 0);
  const segments = [];
  for (let k = 1; k <= rounds + 1; k += 1) {
    segments.push({
      segment: k,
      turns: k,
      toolCalls: k - 1,
      usageTotal: null,
      contextTokens: null,
      basis: `fixture request ${k}: turn_start ${k} counted before its stream; tool call of request ${k} executes after its message_end, so toolCalls=${k - 1}`,
    });
  }
  return {
    workerIndex,
    workerKey: workerIndex !== null && workerIndex !== undefined ? workerKey(workerIndex) : null,
    turn,
    segments,
    finalTotals: { turns: rounds + 1, toolCalls: rounds },
  };
}

/** Deterministic per-request usage emitted on the wire (prompt side grows with history). */
export function usageFor(requestIndex, emittedChars, requestBytes) {
  const promptTokens = 800 + Math.min(100_000, Math.floor(requestBytes / 64)) + requestIndex;
  const completionTokens = Math.max(1, Math.ceil(emittedChars / 4));
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

// ---- wire helpers (same shapes as agent-organization-model.mjs) ------------

export function requestText(record) {
  return JSON.stringify(record.messages ?? []);
}

function systemText(record) {
  return (record.messages ?? [])
    .filter((m) => m.role === "system" || m.role === "developer")
    .map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "")))
    .join("\n");
}

export function personaOf(record) {
  if (typeof record?.persona === "string") return record.persona;
  const sys = systemText(record);
  if (sys.includes(WORKER_PERSONA)) return "worker";
  if (sys.includes(ROOT_PERSONA)) return "root";
  return null;
}

export function extractWorkerIndex(record) {
  if (Number.isInteger(record?.workerIndex)) return record.workerIndex;
  const match = requestText(record).match(/HVW(\d+)-R\d+/);
  return match ? Number(match[1]) : null;
}

function toolNameByCallId(record) {
  const map = new Map();
  for (const m of record.messages ?? []) {
    for (const c of m.tool_calls ?? []) if (c?.id) map.set(c.id, c.function?.name ?? c.name);
  }
  return map;
}

export function toolResults(record, name) {
  return toolResultRecords(record)
    .filter((r) => !name || r.name === name)
    .map((r) => r.text)
    .join("\n");
}

export function countToolResults(record, name) {
  const byId = toolNameByCallId(record);
  return (record.messages ?? []).filter(
    (m) => m.role === "tool" && (!name || byId.get(m.tool_call_id ?? m.toolCallId) === name),
  ).length;
}

function assistantToolCalls(record, name) {
  return (record.messages ?? [])
    .filter((m) => m.role === "assistant")
    .flatMap((m) => m.tool_calls ?? [])
    .filter((c) => !name || (c.function?.name ?? c.name) === name);
}

// Capacity has exactly one source: the runtime's own refusal text
// ("<N> delegations are already doing work...", agent-organization.ts
// workingCapErrorText(MAX_PARALLEL_WORKING_DELEGATIONS)). The plan derives
// N from refusals already in this history and copies no local constant, so
// a runtime cap change needs no fixture sync. Until a refusal is observed
// the plan advances on accepted starts; the first refusal teaches the cap,
// after which the plan waits while that many workers are in flight instead
// of repeating the same refusal.
const CAP_REFUSAL = CAP_REFUSAL_RE; // single source: heavy-session-product-config.mjs
// Real Task receipt (runtime.ts): "Delegation <id> started: the ... subagent
// is working in the background (<label>). ...". The OpenAI wire conversion
// drops isError/details, so classification is by result text first, with
// the internal isError/details.error flags honored when present.
const STARTED_RECEIPT = /started:/i;

function messageText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : (part?.text ?? part?.content ?? "")))
      .join("\n");
  }
  if (content && typeof content === "object") return typeof content.text === "string" ? content.text : "";
  return "";
}

function toolResultRecords(record) {
  const byId = toolNameByCallId(record);
  const records = [];
  for (const m of record.messages ?? []) {
    if (m.role !== "tool" && m.role !== "toolResult") continue;
    const id = m.tool_call_id ?? m.toolCallId ?? null;
    const raw = m.content ?? m.toolResult ?? "";
    const detailError =
      typeof m.details?.error === "string" ? m.details.error
      : typeof m.toolResult?.details?.error === "string" ? m.toolResult.details.error
      : "";
    records.push({
      id,
      name: m.toolName ?? (id ? byId.get(id) : undefined),
      text: messageText(raw) || (raw ? JSON.stringify(raw) : ""),
      isError: m.isError === true || Boolean(detailError),
    });
  }
  return records;
}

function scanDoneMarkers(text, into) {
  for (const match of String(text).matchAll(/HVW(\d+)-DONE/g)) into.add(Number(match[1]));
  return into;
}

/**
 * Workers with a delivered DONE report in this history: TaskWait result
 * blocks, inline Task results, and idle-wakeup user messages (the runtime
 * delivers the same assembled blocks there). A Set, so a repeated wake or
 * a re-delivered batch never double-counts a report.
 */
export function completedWorkerReports(record) {
  const found = new Set();
  for (const r of toolResultRecords(record)) {
    if (r.name === "TaskWait" || r.name === "Task") scanDoneMarkers(r.text, found);
  }
  for (const m of record.messages ?? []) {
    if (m.role === "user") scanDoneMarkers(messageText(m.content), found);
  }
  return found;
}

function parseCallArgs(call) {
  const raw = call.function?.arguments ?? call.arguments ?? call.args ?? "{}";
  if (raw && typeof raw === "object") return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

/** A tool_call_id unused anywhere in this history (retries never reuse one). */
function freshCallId(record, base) {
  const used = new Set();
  for (const m of record.messages ?? []) {
    for (const c of m.tool_calls ?? []) if (c?.id) used.add(c.id);
    const rid = m.tool_call_id ?? m.toolCallId;
    if (rid) used.add(rid);
  }
  let id = base;
  for (let n = 2; used.has(id); n += 1) id = `${base}-${n}`;
  return id;
}

/**
 * The root's worker plan, derived fresh from this request's messages on
 * every turn — no carried counters. A worker counts as started only when
 * its Task result is an accepted started receipt (or it has reported);
 * cap refusals are not starts and their workers stay missing, unresolved
 * calls are in flight, and non-capacity errors surface as fatal instead
 * of being waited away. Seeded/other-agent Task history is not this plan.
 */
function rootWorkerPlan(record, workerCount) {
  const reports = new Set(
    [...completedWorkerReports(record)].filter((i) => i >= 1 && i <= workerCount),
  );
  const resultsByCallId = new Map();
  for (const r of toolResultRecords(record)) {
    if (!r.id) continue;
    if (!resultsByCallId.has(r.id)) resultsByCallId.set(r.id, []);
    resultsByCallId.get(r.id).push(r);
  }
  const callsByIndex = new Map();
  for (const call of assistantToolCalls(record, "Task")) {
    const args = parseCallArgs(call);
    if (!args || args.agent !== WORKER_AGENT.id) continue;
    const desc = /^Heavy worker (\d+)$/.exec(args.description ?? "");
    const brief = desc ? null : /HVW(\d+)-R\d+/.exec(args.task ?? "");
    const index = desc ? Number(desc[1]) : brief ? Number(brief[1]) : null;
    if (index === null || index < 1 || index > workerCount) continue;
    if (!callsByIndex.has(index)) callsByIndex.set(index, []);
    callsByIndex.get(index).push(call);
  }
  const accepted = new Set(reports);
  let capacity = null; // derived below from observed refusal texts; null = not yet taught
  const unresolved = new Set();
  const fatal = [];
  for (const [index, calls] of callsByIndex) {
    let bad = null;
    for (const call of calls) {
      const results = resultsByCallId.get(call.id) ?? [];
      if (results.length === 0) { unresolved.add(index); continue; }
      const r = results[results.length - 1];
      const capMatch = CAP_REFUSAL.exec(r.text);
      if (capMatch) {
        // Refused at the cap: not started. The refusal names the runtime's
        // capacity — learn it (strictest observed wins) instead of copying it.
        const n = Number(capMatch[1]);
        if (Number.isInteger(n) && n >= 1) capacity = capacity === null ? n : Math.min(capacity, n);
        continue;
      }
      if (r.isError || !(STARTED_RECEIPT.test(r.text) || r.text.includes(doneMarker(index)))) {
        bad ??= { index, id: call.id, text: r.text };
        continue;
      }
      accepted.add(index);
    }
    if (bad && !accepted.has(index)) fatal.push(bad);
  }
  for (const i of accepted) unresolved.delete(i);
  const inFlight = new Set([...accepted, ...unresolved].filter((i) => !reports.has(i)));
  const missing = [];
  for (let i = 1; i <= workerCount; i += 1) {
    if (!accepted.has(i) && !unresolved.has(i)) missing.push(i);
  }
  return { reports, accepted, unresolved, inFlight, missing, fatal, capacity };
}

// ---- the script --------------------------------------------------------------

export function createHeavyProductScript(config) {
  function decide(record) {
    const persona = personaOf(record);
    if (persona === "worker") return decideWorker(record);
    if (persona === "root") return decideRoot(record);
    // No persona marker (defensive): a trigger turn is a root turn.
    if (requestText(record).includes(TRIGGER)) return decideRoot(record);
    return { textChunks: ["HV-UNKNOWN-SPEAKER "] };
  }

  // Repeated-turn scoping: the current turn is the last trigger user
  // message in this history; the plan sees only the suffix after it, so a
  // prior turn's DONE reports can never satisfy this turn. Legacy single
  // turns (bare trigger, no suffix marker) are turn 1.
  function rootTurnScope(record) {
    const messages = record.messages ?? [];
    let triggerIndex = -1;
    let turn = 1;
    messages.forEach((m, i) => {
      if (m.role !== "user") return;
      const text = typeof m.content === "string" ? m.content : JSON.stringify(m.content ?? "");
      const parsed = triggerTurnOf(text);
      if (parsed !== null) { triggerIndex = i; turn = parsed; }
    });
    return { turn, messages: triggerIndex >= 0 ? messages.slice(triggerIndex) : messages };
  }

  function workerTurnOf(record) {
    const matches = [...requestText(record).matchAll(/sustained turn (\d+)/g)];
    return matches.length ? Number(matches[matches.length - 1][1]) : 1;
  }

  function decideRoot(record) {
    const scope = rootTurnScope(record);
    const scoped = { ...record, messages: scope.messages };
    const plan = rootWorkerPlan(scoped, config.workers);
    if (plan.fatal.length > 0) {
      const bad = plan.fatal[0];
      throw new Error(
        `hv root: worker ${bad.index} Task result failed with a non-capacity error (tool_call_id ${bad.id}): ${bad.text.slice(0, 200)}`,
      );
    }
    if (plan.reports.size >= config.workers) {
      return { textChunks: [`${expectedRootFinalText(config, plan.reports, scope.turn)} `] };
    }
    // Dispatch only workers with no accepted start. While the runtime cap
    // is still unknown (no refusal observed yet), advance on accepted
    // starts — started workers run concurrently in the product while root
    // dispatches one per turn. Once a refusal has taught the derived
    // capacity, dispatch only below it: at the cap, wait for convergence
    // instead of repeating the refusal, then retry the missing workers
    // (fresh tool_call_id) as reports free slots. TaskWait is issued only
    // while workers are actually in flight, so there is no empty-wait
    // state to spin in.
    if (plan.missing.length > 0 && (plan.capacity === null || plan.inFlight.size < plan.capacity)) {
      const next = plan.missing[0];
      return {
        calls: [{
          id: freshCallId(record, `hv-task-${next}`),
          name: "Task",
          args: { agent: WORKER_AGENT.id, description: workerTitle(next), task: briefFor(next, scope.turn) },
        }],
      };
    }
    if (plan.inFlight.size > 0) {
      return { calls: [{ id: freshCallId(record, `hv-wait-${plan.accepted.size}`), name: "TaskWait", args: {} }] };
    }
    throw new Error("hv root: no worker in flight to wait for and none dispatchable");
  }

  function decideWorker(record) {
    const index = extractWorkerIndex(record);
    if (index === null) return { textChunks: ["HVW00-DONE no-worker-marker "] };
    const turn = workerTurnOf(record);
    const pad = config.chunkPadChars ?? 0;
    const reads = countToolResults(record, "Read");
    if (reads >= config.rounds) {
      return {
        textChunks: [
          paddedChunk(tokenFor(index, config.rounds + 1, 0, turn), pad),
          `${expectedWorkerFinalText(config, index, turn)} `,
        ],
      };
    }
    const round = reads + 1;
    const textChunks = Array.from(
      { length: config.chunksPerRound },
      (_, c) => paddedChunk(tokenFor(index, round, c, turn), pad),
    );
    return {
      calls: [{ id: turn > 1 ? `hv-read-${index}-t${turn}-${round}` : `hv-read-${index}-${round}`, name: "Read", args: { path: NOTE_FILE } }],
      textChunks,
    };
  }

  return { decide };
}

// ---- deterministic simulation (no Electron, no HTTP): the runtime stand-in ---

export function checkHeavyProductScript(config, options = {}) {
  // maxActive is this stand-in boundary's own configuration (the runtime
  // role being simulated), passed explicitly per environment. The model's
  // decide() never sees it: the plan learns the cap from refusal texts.
  const maxActive = options.maxActive ?? 10;
  if (!Number.isInteger(maxActive) || maxActive < 1) {
    throw new Error(`simulation maxActive must be a positive integer, got ${maxActive}`);
  }
  const { decide } = createHeavyProductScript(config);
  const summary = { taskCalls: 0, taskAttempts: 0, startedWorkers: 0, taskWaitCalls: 0, workerRequests: 0, readCalls: 0, rootRequests: 0, finalText: null, maxActive };

  function runWorker(index) {
    const brief = briefFor(index);
    const messages = [
      { role: "system", content: `persona ${WORKER_PERSONA}` },
      { role: "user", content: brief },
    ];
    for (let step = 0; step < 100; step += 1) {
      summary.workerRequests += 1;
      const action = decide({ model: "taskflow-fixture", messages, tools: [{ function: { name: "Read" } }] });
      if (action.calls?.length) {
        const call = action.calls[0];
        assert.equal(call.name, "Read", `worker ${index} issues Read`);
        assert.deepEqual(call.args, { path: NOTE_FILE });
        summary.readCalls += 1;
        messages.push({
          role: "assistant", content: (action.textChunks ?? []).join(""),
          tool_calls: [{ id: call.id, function: { name: call.name, arguments: JSON.stringify(call.args) } }],
        });
        messages.push({ role: "tool", tool_call_id: call.id, content: `# note\n${NOTE_MARKER}\n` });
        continue;
      }
      const text = (action.textChunks ?? []).join("");
      assert.ok(text.includes(doneMarker(index)), `worker ${index} final carries its DONE marker`);
      assert.ok(text.includes(NOTE_MARKER), `worker ${index} final carries the note marker`);
      return text;
    }
    throw new Error(`worker ${index} simulation did not converge`);
  }

  // Runtime stand-in boundary: accepted workers hold working slots up to
  // the cap; over-cap Task attempts get the real refusal text, accepted
  // ones the real started receipt. A duplicate accepted start is a model
  // bug and fails here instead of being silently absorbed.
  const running = new Map(); // index -> accepted, not yet run to completion
  const acceptedWorkers = new Set();
  const rootMessages = [
    { role: "system", content: `persona ${ROOT_PERSONA}` },
    { role: "user", content: `${TRIGGER} dispatch ${config.workers} heavy workers` },
  ];
  for (let step = 0; step < 500; step += 1) {
    summary.rootRequests += 1;
    const action = decide({
      model: "taskflow-fixture", messages: rootMessages,
      tools: [{ function: { name: "Task" } }, { function: { name: "TaskWait" } }],
    });
    if (!action.calls?.length) {
      summary.finalText = (action.textChunks ?? []).join("");
      break;
    }
    const call = action.calls[0];
    rootMessages.push({
      role: "assistant", content: (action.textChunks ?? []).join(""),
      tool_calls: [{ id: call.id, function: { name: call.name, arguments: JSON.stringify(call.args) } }],
    });
    if (call.name === "Task") {
      summary.taskCalls += 1;
      summary.taskAttempts += 1;
      const index = Number(/Heavy worker (\d+)/.exec(call.args.description)[1]);
      assert.equal(call.args.agent, WORKER_AGENT.id, "Task targets the worker definition");
      if (running.size >= maxActive) {
        rootMessages.push({
          role: "tool", tool_call_id: call.id,
          content: `${maxActive} delegations are already doing work in this session. Wait for some with TaskWait or stop them with TaskStop before delegating more.`,
        });
      } else {
        assert.ok(!acceptedWorkers.has(index), `worker ${index} started exactly once`);
        acceptedWorkers.add(index);
        running.set(index, true);
        rootMessages.push({
          role: "tool", tool_call_id: call.id,
          content: `Delegation del-hv-${index} started: the Heavy Worker subagent is working in the background (${call.args.description}). Continue your own independent work, then call TaskWait with this delegationId to converge, or TaskStop to stop it.`,
        });
      }
    } else if (call.name === "TaskWait") {
      summary.taskWaitCalls += 1;
      assert.ok(running.size > 0, "TaskWait only while workers are in flight (no empty waits)");
      const reports = [];
      for (const index of running.keys()) {
        reports.push(`## Heavy Worker (del-hv-${index}) — completed\n${runWorker(index)}`);
      }
      running.clear();
      rootMessages.push({ role: "tool", tool_call_id: call.id, content: reports.join("\n\n") });
    } else {
      throw new Error(`unexpected root tool ${call.name} in simulation`);
    }
  }
  summary.startedWorkers = acceptedWorkers.size;
  assert.ok(summary.finalText?.startsWith(ROOT_FINAL), "root converges to its final");
  for (let i = 1; i <= config.workers; i += 1) {
    assert.ok(summary.finalText.includes(doneMarker(i)), `root final lists ${doneMarker(i)}`);
  }
  assert.ok(
    summary.taskAttempts <= config.workers + summary.taskWaitCalls,
    "at most one capacity refusal per wave while the plan learns the boundary cap from refusal texts",
  );
  assert.equal(summary.startedWorkers, config.workers, "every worker accepted exactly once");
  assert.equal(summary.readCalls, config.workers * config.rounds, "each worker read once per round");
  return summary;
}

// ---- HTTP fixture -------------------------------------------------------------

export const SUSTAINED_RETAIN_REQUESTS = 128;
export const SUSTAINED_RETAIN_WRITES = 20_000;
export const SUSTAINED_RETAIN_USAGE = 4_096;
// Sustained requests retention is ALSO byte-capped: stripped records are
// tiny, but the cap is enforced explicitly so retention can never grow
// with payload size. On cap breach the oldest records drop (counters
// stay exact; droppedRequests counts them).
export const SUSTAINED_RETAIN_REQUEST_BYTES = 1_048_576;

export function createHeavyProductModelFixture(config) {
  const sustained = config.sustained === true;
  const requests = [];
  const writes = [];
  const failures = [];
  const emittedUsage = [];
  // Exact cumulative counters (never trimmed); arrays above are the
  // bounded retained window used for analysis/diagnostics.
  const counters = {
    requests: 0, writes: 0, writeBytes: 0, chunkWrites: 0, failures: 0,
    personaCounts: {}, emittedByWorker: {}, retainedRequests: SUSTAINED_RETAIN_REQUESTS,
    retainedWrites: SUSTAINED_RETAIN_WRITES, retainedRequestBytesCap: SUSTAINED_RETAIN_REQUEST_BYTES,
    droppedRequests: 0, tripwire: null, rootFinalTurns: {},
  };
  let writeSequence = 0;
  let lastDrainedSeq = 0;
  let drainGap = false;
  const trim = (arr, cap) => { if (sustained && arr.length > cap) arr.splice(0, arr.length - cap); };
  const { decide } = createHeavyProductScript(config);

  const server = createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url?.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "taskflow-fixture", object: "model" }] }));
        return;
      }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);
      const payload = JSON.parse(rawBody.toString());
      const record = {
        index: counters.requests,
        at: Date.now(),
        model: payload.model,
        tools: payload.tools ?? [],
        messages: payload.messages ?? [],
      };
      counters.requests += 1;
      const persona = personaOf(record);
      counters.personaCounts[String(persona)] = (counters.personaCounts[String(persona)] ?? 0) + 1;
      const workerIndex = persona === "worker" ? extractWorkerIndex(record) : null;
      const key = persona === "root" ? "root" : workerIndex !== null ? workerKey(workerIndex) : "unknown";
      const action = decide(record);
      if (persona === "root") {
        const joined = (action.textChunks ?? []).join("");
        if (joined.includes("HV-ROOT-FINAL")) {
          // Wakeup-final requests carry no trigger text; the turn identity
          // is the `turn=<n>` suffix the fixture itself just emitted
          // (absent suffix = turn 1). Record EVERY emitted turn so a
          // completed earlier turn can never satisfy a later wait.
          const suffix = / turn=(\d+)/.exec(joined);
          const turnNo = suffix ? Number(suffix[1]) : 1;
          counters.rootFinalTurns[turnNo] = record.index;
        }
      }
      if (sustained) {
        // Strip retained payloads: never keep 128 large request bodies.
        // Identity (persona/worker/index/model/time) is precomputed above
        // and carried on the stripped record; decide() uses the full
        // in-memory record before any retention.
        record.persona = persona;
        record.workerIndex = workerIndex;
        record.requestBytes = rawBody.length;
        record.messages = [];
        record.tools = [];
        const beforeLen = requests.length;
        requests.push(record);
        trim(requests, SUSTAINED_RETAIN_REQUESTS);
        counters.droppedRequests += Math.max(0, beforeLen + 1 - requests.length);
        let retainedBytes = requests.reduce((sum, r) => sum + (r.requestBytes ?? 0), 0);
        while (requests.length > 1 && retainedBytes > SUSTAINED_RETAIN_REQUEST_BYTES) {
          const dropped = requests.shift(); retainedBytes -= dropped.requestBytes ?? 0; counters.droppedRequests += 1;
        }
      } else {
        requests.push(record);
      }
      const textChunks = action.textChunks ?? [];
      const emittedChars = textChunks.join("").length
        + (action.calls?.length ? JSON.stringify(action.calls).length : 0);
      const usage = usageFor(record.index, emittedChars, rawBody.length);
      emittedUsage.push({ requestIndex: record.index, workerKey: key, ...usage });
      trim(emittedUsage, SUSTAINED_RETAIN_USAGE);
      counters.emittedByWorker[key] = (counters.emittedByWorker[key] ?? 0) + usage.totalTokens;

      res.writeHead(200, { "content-type": "text/event-stream" });
      const base = { id: `hv-${record.index}`, object: "chat.completion.chunk", created: 1, model: payload.model };
      let chunkIndex = 0;
      const emit = (delta, finish = null, withUsage = false, token = null) => {
        const bodyObj = { ...base, choices: [{ index: 0, delta, finish_reason: finish }] };
        if (withUsage) {
          bodyObj.usage = {
            prompt_tokens: usage.promptTokens,
            completion_tokens: usage.completionTokens,
            total_tokens: usage.totalTokens,
          };
        }
        const body = `data: ${JSON.stringify(bodyObj)}\n\n`;
        const bytes = Buffer.byteLength(body);
        counters.writes += 1; counters.writeBytes += bytes;
        if (finish === null) counters.chunkWrites += 1;
        writes.push({
          seq: ++writeSequence,
          at: Date.now(),
          bytes,
          requestIndex: record.index,
          workerKey: key,
          chunkIndex: finish === null ? chunkIndex++ : null,
          kind: finish === null ? "chunk" : "finish",
          token,
        });
        trim(writes, SUSTAINED_RETAIN_WRITES);
        res.write(body);
      };

      // Pacing on this server's clock: one awaited delay before each content
      // piece, regardless of renderer progress.
      for (const [i, piece] of textChunks.entries()) {
        if (config.chunkIntervalMs > 0) await delay(config.chunkIntervalMs);
        const tokenHit = /^HVW\d+(?:T\d+)?R\d+C\d+/.exec(piece);
        emit(i === 0 ? { role: "assistant", content: piece } : { content: piece }, null, false, tokenHit ? tokenHit[0] : null);
      }
      const calls = action.calls ?? [];
      if (calls.length) {
        emit({
          tool_calls: calls.map((c, index) => ({
            index,
            id: c.id,
            type: "function",
            function: { name: c.name, arguments: JSON.stringify(c.args ?? {}) },
          })),
        });
        emit({}, "tool_calls", true);
      } else {
        emit({}, "stop", true);
      }
      res.end("data: [DONE]\n\n");
    } catch (error) {
      failures.push(String(error)); counters.failures += 1;
      trim(failures, SUSTAINED_RETAIN_USAGE);
      if (!res.headersSent) res.writeHead(500);
      res.end(String(error));
    }
  });

  return {
    server,
    requests,
    writes,
    failures,
    emittedUsage,
    counters,
    totalRequests: () => counters.requests,
    stats: () => ({ writes: counters.writes, bytes: counters.writeBytes, requests: counters.requests }),
    // Seq-keyed by identity, safe under trim. A seq below the retained
    // window that was never drained trips the wire (fail closed).
    drainWrites() {
      const fresh = writes.filter((w) => w.seq > lastDrainedSeq);
      const firstRetainedSeq = writes.length ? writes[0].seq : writeSequence + 1;
      const expectedNext = lastDrainedSeq + 1;
      if (firstRetainedSeq > expectedNext) {
        drainGap = true;
        counters.tripwire = `fixture write drain gap: expected seq ${expectedNext}, first retained seq ${firstRetainedSeq} (seq ${expectedNext}..${firstRetainedSeq - 1} trimmed before drain)`;
      }
      if (fresh.length) lastDrainedSeq = fresh[fresh.length - 1].seq;
      return { writes: fresh, gap: drainGap, tripwire: counters.tripwire };
    },
    retainedRequestsSince(index) { return requests.filter((r) => r.index >= index); },
    baseUrl: null,
    async listen() {
      await new Promise((done) => server.listen(0, "127.0.0.1", done));
      this.baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
      return this.baseUrl;
    },
    async waitForRequest(predicate, label, timeoutMs = 120_000, fromIndex = 0) {
      let found = null;
      await waitFor(() => {
        // Index-field keyed (trim-safe): array position is not identity.
        found = requests.find((r) => r.index >= fromIndex && predicate(r)) ?? null;
        return Boolean(found);
      }, timeoutMs, label);
      return found;
    },
    requestsSince(index) { return requests.filter((r) => r.index >= index); },
    writesSince(index) { return writes.filter((w) => w.requestIndex >= index); },
    async close() {
      server.closeAllConnections?.();
      await new Promise((done) => server.close(done)).catch(() => undefined);
    },
  };
}
