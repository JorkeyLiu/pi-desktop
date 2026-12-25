// Independent deterministic seed for the heavy-session PRODUCT-path E2E
// (scripts/e2e-heavy-session-product.mjs).
//
// This module deliberately does NOT reuse scripts/e2e/heavy-session-fixture.ts.
// That fixture is the frontend benchmark's load shape and stays untouched so
// the benchmark keeps its paired baseline; but loading a product history
// through it produced a transcript whose shape is the opposite of the real
// aggregate it claims to represent (measured on the old seed at 20,001 rows:
// 19,503 main rows / 498 sub rows, 18,838 user+assistant rows of 1,024 B
// carrying 99.964% of content bytes, and all 664 Task/TaskWait tool rows
// hanging off the last assistant carrier). A 22 MB row count copied from
// that fixture is also not the benchmark's ~300 MB JSON tier.
//
// Fitting caliber (synthetic content only; aggregates from the observed real
// heavy session, ~19,836 rows / 1,638 main / 18,198 sub / 166 dispatches /
// ~82% of bytes in sub messages / ~87% of bytes in tool results):
// - Row split: ~8% main-scope rows, ~92% sub-scope rows at the 20,001-row
//   tier, still 166 historical dispatches and 12 historical tabs.
// - Byte split: payload bytes are allocated by class so tool results carry
//   the large majority of bytes and sub-scope rows carry the majority,
//   with a large/small tool-result distribution in the subagent turns.
// - Relationships are real persisted shape: main assistant carrier row
//   immediately before each main Task/TaskWait tool row; subagent turns are
//   assistant->tool pairs whose parentToolCallId names the segment's Task
//   call; segment resume/delegation ids chain within a dispatch; each
//   TaskWait names the chain's latest delegation.
// - Total raw bytes align with the ~22 MB L3-rows tier, explicitly NOT the
//   ~300 MB tier. This is a fitted aggregate shape, not a claim that the
//   real distribution is reproduced exactly: per-class text is synthetic
//   filler, tool mix and turn lengths are deterministic stand-ins, and the
//   historical timeline is sequential dispatch blocks with ordinary main
//   turns interleaved (no true wall-clock concurrency in history; live
//   concurrency is exercised by the runner's own workers afterwards).
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SEED_MODEL_NOTE =
  "Synthetic fitted aggregate: ~8% main / ~92% sub rows, tool results carry " +
  "most bytes (sub tool results dominant, Task/TaskWait reports next), " +
  "large+small sub tool results, ~22MB JSON at the 20,001-row tier " +
  "(L3-rows, explicitly not ~300MB). Main-scope user/assistant prose is " +
  "capped (MAIN_PROSE_BUDGET_BYTES) because task-flow rebuild retains main " +
  "prose verbatim; freed bytes ride main tool results instead. Not a claim " +
  "of identical distribution.";

/**
 * Hard cap on total main-scope user/assistant prose content bytes.
 * Rationale: the fixture model declares a 128,000-token context window
 * and the runtime's safe fallback hard limit is below that; at the
 * runtime's ~3.5 bytes/token heuristic for this ASCII filler, 96,000 B
 * is ~27k tokens of retained-verbatim prose — comfortably inside the
 * safe budget even after projected tool summaries are added, so a
 * task-flow rebuild of the seeded main history can install. The cap is
 * on prose only: total bytes and row/scope shares are unchanged, and
 * the freed payload moves to main Task/TaskWait tool results (the
 * large bytes live in tool results, as in the fitted aggregate).
 */
export const MAIN_PROSE_BUDGET_BYTES = 96_000;

/**
 * Seed history shapes. `uniform` (default) spreads sub rows evenly over
 * every segment, byte-for-byte identical to the historical generator.
 * `skewed-chain` is an explicit opt-in variation representing the largest
 * dispatch chain of the original heavy session: the LAST dispatch (the
 * last of the historical chains the runner opens) carries exactly
 * SKEWED_CHAIN_CHILD_ROWS child rows in total — 313 in each of its three
 * segments — while every other total is preserved and the remaining sub
 * rows are distributed evenly over the other chains/segments. 939 is a
 * child-record COUNT for the whole dispatch chain, never a nesting depth.
 */
export const DEFAULT_SEED_HISTORY_SHAPE = "uniform";
export const SEED_HISTORY_SHAPES = ["uniform", "skewed-chain"];
export const SKEWED_CHAIN_CHILD_ROWS = 939;
export const SKEWED_CHAIN_PER_SEGMENT_ROWS = SKEWED_CHAIN_CHILD_ROWS / 3;

export const SKEWED_CHAIN_SEED_MODEL_NOTE =
  SEED_MODEL_NOTE +
  " Opt-in skewed-chain shape (--seed-history-shape skewed-chain): the last" +
  " dispatch carries 939 child rows total (313 per segment; 939 child" +
  " records for the chain, NOT 939-deep nesting), remaining sub rows are" +
  " redistributed evenly over the other chains, and all totals (rows," +
  " main/sub split, dispatches, segments, requested JSON bytes) are" +
  " unchanged. Cold main-prose budget, role/tool mix weights and labels" +
  " are unchanged; this is a history-shape variation only, not a" +
  " performance mix.";

/** Single validated read of the optional history-shape input. */
export function resolveSeedHistoryShape(config = {}) {
  const raw = config.seedHistoryShape ?? config.seedProfile ?? DEFAULT_SEED_HISTORY_SHAPE;
  if (!SEED_HISTORY_SHAPES.includes(raw)) {
    throw new Error(
      `--seed-history-shape must be one of: ${SEED_HISTORY_SHAPES.join(", ")}; got ${JSON.stringify(raw)}`,
    );
  }
  return raw;
}

/**
 * Plan the main/sub split and per-segment sub-row counts for a seed
 * target. Single source for the split formula and the skewed-chain
 * feasibility rule, shared by buildSeed and config validation.
 * Uniform counts replicate the historical even split exactly (base rows
 * per segment, remainder one each to the earliest segments).
 */
export function planSeedSubRows({ totalRows = 0, dispatches = 0, seedHistoryShape } = {}) {
  const historyShape = resolveSeedHistoryShape({ seedHistoryShape });
  const segmentCount = dispatches * 3;
  const fixedMainRows = dispatches * 8 + 1;
  const mainTarget = Math.max(fixedMainRows, Math.round(totalRows * 0.08));
  const subTarget = Math.max(segmentCount * 3, totalRows - mainTarget);
  const perSegmentCounts = new Array(segmentCount).fill(0);
  if (historyShape === "skewed-chain") {
    const otherSegments = segmentCount - 3;
    const remainingSub = subTarget - SKEWED_CHAIN_CHILD_ROWS;
    if (dispatches < 1 || remainingSub < 0 || (otherSegments === 0 && remainingSub !== 0) || remainingSub < otherSegments * 3) {
      throw new Error(
        `--seed-history-shape skewed-chain requires at least ${SKEWED_CHAIN_CHILD_ROWS + Math.max(0, otherSegments) * 3} sub rows ` +
          `(${SKEWED_CHAIN_CHILD_ROWS} child rows in the last dispatch, 313 per segment, plus at least 3 in each of ` +
          `${Math.max(0, otherSegments)} other segments); got seedRows=${totalRows}, dispatches=${dispatches}, subTarget=${subTarget}. ` +
          `Refusing to shrink the ${SKEWED_CHAIN_CHILD_ROWS}-row chain to fit a smaller seed.`,
      );
    }
    if (otherSegments > 0) {
      const otherBase = Math.floor(remainingSub / otherSegments);
      const otherRemainder = remainingSub - otherBase * otherSegments;
      for (let i = 0; i < otherSegments; i += 1) {
        perSegmentCounts[i] = otherBase + (i < otherRemainder ? 1 : 0);
      }
    }
    for (let s = 0; s < 3; s += 1) {
      perSegmentCounts[segmentCount - 3 + s] = SKEWED_CHAIN_PER_SEGMENT_ROWS;
    }
  } else if (segmentCount > 0) {
    const perSegmentBase = Math.floor(subTarget / segmentCount);
    const remainder = subTarget - perSegmentBase * segmentCount;
    for (let i = 0; i < segmentCount; i += 1) {
      perSegmentCounts[i] = perSegmentBase + (i < remainder ? 1 : 0);
    }
  }
  return { historyShape, segmentCount, fixedMainRows, mainTarget, subTarget, perSegmentCounts };
}

const AT_MS = 1_760_000_000_000;
const BASE_LINE = "Synthetic fitted history line for the heavy product seed. ";
const SUB_TOOLS = ["Read", "Grep", "Bash"];

/** Small deterministic PRNG (mulberry32) — same seed, same stream, everywhere. */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function iso(seq) {
  return new Date(AT_MS + seq * 1_000).toISOString();
}

/** Exact-length ASCII payload: head + repeated base line, sliced to `bytes`. */
function payloadText(head, bytes) {
  if (bytes <= 0) return "";
  if (bytes <= head.length) return head.slice(0, bytes);
  const repeats = Math.ceil((bytes - head.length) / BASE_LINE.length);
  return (head + BASE_LINE.repeat(repeats)).slice(0, bytes);
}

const encoder = new TextEncoder();
const jsonBytes = (value) => encoder.encode(JSON.stringify(value)).byteLength;

/**
 * Build the seed rows for `config`:
 * { sessionId (row-id prefix), seedRows (total target), dispatches,
 *   cachedTabs, seed, seedTargetBytes }.
 * Returns { rows, chains, measured }. `chains[i].title` is the segment-0
 * description the production card renders; the runner opens historical tabs
 * by it. Rows are all completed history (no streaming/running states).
 */
export function buildSeed(config) {
  const prefix = config.sessionId;
  const dispatches = config.dispatches ?? 0;
  const totalRows = config.seedRows ?? config.historyRows ?? 0;
  const targetBytes = config.seedTargetBytes ?? Math.round(totalRows * 1100);
  const rng = mulberry32(config.seed ?? 20260901);

  const skeleton = []; // { row, cls } — cls drives payload allocation
  let seq = 0;
  const push = (row, cls) => {
    row.createdAt = iso(seq);
    seq += 1;
    skeleton.push({ row, cls });
  };

  // Main/sub split and per-segment sub counts come from the single
  // planner (uniform default replicates the historical even split;
  // skewed-chain pins the last dispatch to 939 child rows and spreads
  // the rest evenly). Throws before any row is built if the requested
  // shape cannot fit the seed target.
  const historyShape = resolveSeedHistoryShape(config);
  const plan = planSeedSubRows({ totalRows, dispatches, seedHistoryShape: historyShape });
  const mainOrdinary = Math.max(0, plan.mainTarget - plan.fixedMainRows);

  const chains = [];
  let ordinaryLeft = mainOrdinary;

  const mainOrdinaryRow = (chain) => {
    const index = seq;
    const role = index % 2 === 0 ? "user" : "assistant";
    push(
      { id: `${prefix}-main-${index}`, role, content: "", status: "complete" },
      { scope: "main", kind: role, weight: 8 },
    );
  };

  for (let chain = 0; chain < dispatches; chain += 1) {
    // Interleave ordinary main turns before this dispatch block (spread:
    // roughly an even share per chain, remainder first).
    const share = Math.floor(mainOrdinary / Math.max(1, dispatches));
    const extra = ordinaryLeft - share * (dispatches - chain) > 0 ? 1 : 0;
    void extra;
    let take = Math.min(ordinaryLeft, share + (chain < mainOrdinary % Math.max(1, dispatches) ? 1 : 0));
    while (take-- > 0 && ordinaryLeft > 0) {
      mainOrdinaryRow(chain);
      ordinaryLeft -= 1;
    }

    const root = `${prefix}-del-${chain}`;
    let resume;
    let latestCallId = "";
    let latestDelegation = "";
    const segments = [];
    for (let segment = 0; segment < 3; segment += 1) {
      const callId = `${prefix}-task-${chain}-${segment}`;
      const delegation = segment === 0 ? root : `${root}-${segment}`;
      const description = segment === 0 ? `Chain ${chain} audit` : `Continuation ${chain}.${segment}`;
      segments.push({
        callId,
        turns: 7 + segment,
        toolCalls: 9 + segment,
        contextTokens: 51_200 + chain,
        usageTotalTokens: 4_500 + chain,
      });

      // Main assistant carrier immediately before its Task tool row.
      push(
        { id: `${prefix}-carrier-${chain}-${segment}`, role: "assistant", content: "", status: "complete" },
        { scope: "main", kind: "assistant", weight: 8 },
      );
      push(
        {
          id: callId,
          role: "tool",
          content: "",
          toolName: "Task",
          toolCallId: callId,
          toolStatus: "success",
          toolArgs: {
            agent: "explorer",
            description,
            task: "synthetic heavy-session product brief",
            ...(segment === 0 ? {} : { resume }),
          },
          toolResult: {
            content: [{ type: "text", text: "" }],
            details: {
              delegationId: delegation,
              agent: "explorer",
              status: "completed",
              startedAt: AT_MS + chain * 10_000 + segment * 1_000,
              turns: 7 + segment,
              toolCalls: 9 + segment,
              contextTokens: 51_200 + chain,
              usage: { inputTokens: 3_000, outputTokens: 1_500, totalTokens: 4_500 + chain },
            },
          },
        },
        { scope: "main", kind: "tool", toolClass: "mainTool", weight: 58 },
      );

      // Subagent block for this segment: assistant->tool pairs under the
      // segment call, ending on an assistant row.
      const segmentRows = Math.max(3, plan.perSegmentCounts[chain * 3 + segment] ?? 3);
      for (let i = 0; i < segmentRows; i += 1) {
        const isLast = i === segmentRows - 1;
        const toolPhase = !isLast && i % 2 === 1;
        if (!toolPhase) {
          push(
            {
              id: `${callId}-sub-${i}`,
              role: "assistant",
              content: "",
              status: "complete",
              parentToolCallId: callId,
              agentName: "explorer",
              usage: { inputTokens: 1_200, outputTokens: 400, totalTokens: 1_600 },
            },
            { scope: "sub", kind: "assistant", weight: 1.0 },
          );
        } else {
          const k = Math.floor(i / 2);
          const toolName = SUB_TOOLS[Math.floor(rng() * SUB_TOOLS.length) % SUB_TOOLS.length];
          const small = rng() < 0.15;
          const toolCallId = `${callId}-tool-${k}`;
          push(
            {
              id: toolCallId,
              role: "tool",
              content: "",
              toolName,
              toolCallId,
              toolStatus: "success",
              parentToolCallId: callId,
              agentName: "explorer",
              toolArgs: toolName === "Read"
                ? { path: `fixture-${chain}-${segment}-${k}.txt` }
                : toolName === "Grep"
                  ? { pattern: `seed-${chain}-${segment}` }
                  : { command: `true # seed ${chain}.${segment}.${k}` },
              toolResult: { content: [{ type: "text", text: "" }] },
            },
            {
              scope: "sub",
              kind: "tool",
              toolClass: small ? "subSmall" : "subLarge",
              weight: small ? 3 : 21 * (0.7 + 0.6 * rng()),
            },
          );
        }
      }

      resume = delegation;
      latestCallId = callId;
      latestDelegation = delegation;
    }

    // Main carrier + TaskWait naming the chain's latest delegation.
    push(
      { id: `${prefix}-wait-carrier-${chain}`, role: "assistant", content: "", status: "complete" },
      { scope: "main", kind: "assistant", weight: 8 },
    );
    const waitId = `${prefix}-wait-${chain}`;
    push(
      {
        id: waitId,
        role: "tool",
        content: "",
        toolName: "TaskWait",
        toolCallId: waitId,
        toolStatus: "success",
        toolArgs: {},
        toolResult: {
          content: [{ type: "text", text: "" }],
          details: {
            delegations: [{
              delegationId: latestDelegation,
              turns: 9,
              toolCalls: 12,
              contextTokens: 60_000 + chain,
              usage: { inputTokens: 4_000, outputTokens: 900, totalTokens: 4_900 + chain },
            }],
          },
        },
      },
      { scope: "main", kind: "tool", toolClass: "mainTool", weight: 58 },
    );

    chains.push({
      root,
      latestCallId,
      latestDelegation,
      latestDescription: `Continuation ${chain}.2`,
      title: `Chain ${chain} audit`,
      segments,
    });
  }
  while (ordinaryLeft > 0) { mainOrdinaryRow(dispatches); ordinaryLeft -= 1; }

  // Completed tail row (main scope): the live run appends after it.
  push(
    { id: `${prefix}-tail`, role: "assistant", content: "", status: "complete" },
    { scope: "main", kind: "assistant", weight: 8 },
  );

  // ---- payload allocation: skeleton overhead first, then fill by weight ----
  const rows = skeleton.map((s) => s.row);
  const overhead = skeleton.reduce((sum, s) => sum + jsonBytes(s.row), 0);
  const budget = Math.max(0, targetBytes - overhead);
  const weightSum = skeleton.reduce((sum, s) => sum + s.cls.weight, 0) || 1;
  const allocations = skeleton.map((s) => Math.floor((budget * s.cls.weight) / weightSum));
  let leftover = budget - allocations.reduce((a, b) => a + b, 0);
  const byWeight = skeleton
    .map((s, i) => i)
    .sort((a, b) => skeleton[b].cls.weight - skeleton[a].cls.weight);
  for (let i = 0; leftover > 0; i = (i + 1) % byWeight.length) {
    allocations[byWeight[i]] += 1;
    leftover -= 1;
  }
  // Main-prose budget: main-scope user/assistant content payload is
  // scaled down to MAIN_PROSE_BUDGET_BYTES (see its rationale) and the
  // freed bytes move to main tool results in proportion to their
  // existing allocations. Total payload — hence fixtureJsonBytes — is
  // invariant; row/scope shares are untouched. Deterministic integer
  // math throughout (floor + ordered leftover), so output stays
  // byte-identical for a given config. Tiers whose prose already fits
  // (smoke) are unchanged.
  const mainProseIdx = skeleton
    .map((s, i) => (s.cls.scope === "main" && s.row.role !== "tool" ? i : -1))
    .filter((i) => i >= 0);
  const mainProseTotal = mainProseIdx.reduce((sum, i) => sum + allocations[i], 0);
  if (mainProseTotal > MAIN_PROSE_BUDGET_BYTES) {
    let freed = 0;
    for (const i of mainProseIdx) {
      const scaled = Math.floor((allocations[i] * MAIN_PROSE_BUDGET_BYTES) / mainProseTotal);
      freed += allocations[i] - scaled;
      allocations[i] = scaled;
    }
    const mainToolIdx = skeleton
      .map((s, i) => (s.cls.scope === "main" && s.row.role === "tool" ? i : -1))
      .filter((i) => i >= 0);
    const mainToolTotal = mainToolIdx.reduce((sum, i) => sum + allocations[i], 0) || 1;
    let redistributed = 0;
    for (const i of mainToolIdx) {
      const add = Math.floor((freed * allocations[i]) / mainToolTotal);
      allocations[i] += add;
      redistributed += add;
    }
    const toolOrder = [...mainToolIdx].sort((a, b) => allocations[b] - allocations[a]);
    for (let i = 0; redistributed < freed; i = (i + 1) % toolOrder.length) {
      allocations[toolOrder[i]] += 1;
      redistributed += 1;
    }
  }
  skeleton.forEach((s, i) => {
    const bytes = allocations[i];
    if (s.row.role === "tool") {
      const head = `[tool-result ${s.row.id} ${s.row.toolName ?? ""}] `;
      s.row.toolResult.content[0].text = payloadText(head, bytes);
    } else {
      const head = `[seed ${s.row.id}] `;
      s.row.content = payloadText(head, bytes);
    }
  });

  const distribution = analyzeSeedDistribution(rows);
  const measured = {
    ...distribution,
    dispatches,
    cachedTabs: config.cachedTabs ?? 0,
    seedTargetBytes: targetBytes,
    // History-shape provenance: distinguishes the opt-in skewed-chain
    // variation from the default uniform seed. Cold main-prose budget,
    // role/tool weights and labels are shared; only the child-row
    // distribution over dispatches differs.
    seedHistoryShape: historyShape,
    historyShape,
    mainProseBudgetBytes: MAIN_PROSE_BUDGET_BYTES,
    seedModelNote: historyShape === "skewed-chain" ? SKEWED_CHAIN_SEED_MODEL_NOTE : SEED_MODEL_NOTE,
  };
  return { rows, chains, measured };
}

/**
 * Exact physical accounting of a seed row set (JSON bytes per row summed,
 * the same measure the benchmark fixture uses). Scope: a row is sub-scope
 * when it carries parentToolCallId naming a Task segment call.
 */
export function analyzeSeedDistribution(rows) {
  const encoderLocal = encoder;
  let fixtureJsonBytes = 0;
  let contentBytes = 0;
  let toolResultTextBytes = 0;
  let mainRows = 0;
  let subRows = 0;
  let mainBytes = 0;
  let subBytes = 0;
  let toolRows = 0;
  let toolBytes = 0;
  let subToolLarge = 0;
  let subToolSmall = 0;
  let taskRows = 0;
  let taskWaitRows = 0;
  let mainProseContentBytes = 0;
  const roles = {};
  // Dispatch-chain child-row shape, counted from the rows themselves:
  // a child row's parentToolCallId names its segment Task call, whose id
  // suffix carries the dispatch and segment indices. These are child
  // RECORD counts per chain/segment — never a nesting depth.
  const childRowsBySegmentCallId = new Map();
  const childRowsByChain = new Map();
  for (const row of rows) {
    const bytes = encoderLocal.encode(JSON.stringify(row)).byteLength;
    fixtureJsonBytes += bytes;
    const rowContentBytes = encoderLocal.encode(typeof row.content === "string" ? row.content : "").byteLength;
    contentBytes += rowContentBytes;
    const rowSub = typeof row.parentToolCallId === "string" && row.parentToolCallId.length > 0;
    if (!rowSub && row.role !== "tool") mainProseContentBytes += rowContentBytes;
    const texts = row.toolResult?.content;
    if (Array.isArray(texts)) {
      for (const part of texts) {
        if (part && typeof part.text === "string") toolResultTextBytes += encoderLocal.encode(part.text).byteLength;
      }
    }
    roles[row.role] = (roles[row.role] ?? 0) + 1;
    const sub = typeof row.parentToolCallId === "string" && row.parentToolCallId.length > 0;
    if (sub) { subRows += 1; subBytes += bytes; } else { mainRows += 1; mainBytes += bytes; }
    if (sub) {
      childRowsBySegmentCallId.set(row.parentToolCallId, (childRowsBySegmentCallId.get(row.parentToolCallId) ?? 0) + 1);
      const chainMatch = /-task-(\d+)-(\d+)$/.exec(row.parentToolCallId);
      if (chainMatch) {
        const chainIndex = Number(chainMatch[1]);
        childRowsByChain.set(chainIndex, (childRowsByChain.get(chainIndex) ?? 0) + 1);
      }
    }
    if (row.role === "tool") {
      toolRows += 1;
      toolBytes += bytes;
      if (row.toolName === "Task") taskRows += 1;
      if (row.toolName === "TaskWait") taskWaitRows += 1;
      if (sub) {
        const textLen = Array.isArray(texts) ? texts.reduce((n, p) => n + (typeof p?.text === "string" ? p.text.length : 0), 0) : 0;
        if (textLen >= 1024) subToolLarge += 1; else subToolSmall += 1;
      }
    }
  }
  const chainChildRows = [...childRowsByChain.entries()].sort((a, b) => a[0] - b[0]).map(([, n]) => n);
  const segmentChildRows = [...childRowsBySegmentCallId.values()];
  const maxChainChildRows = chainChildRows.length ? Math.max(...chainChildRows) : 0;
  const maxSegmentChildRows = segmentChildRows.length ? Math.max(...segmentChildRows) : 0;
  const minChainChildRows = chainChildRows.length ? Math.min(...chainChildRows) : 0;
  const lastChainIndex = childRowsByChain.size ? Math.max(...childRowsByChain.keys()) : -1;
  const lastChainChildRows = lastChainIndex >= 0 ? childRowsByChain.get(lastChainIndex) ?? 0 : 0;
  const lastChainSegmentChildRows = [0, 1, 2].map((s) => {
    for (const [callId, n] of childRowsBySegmentCallId) {
      if (callId.endsWith(`-task-${lastChainIndex}-${s}`)) return n;
    }
    return 0;
  });
  const meanChainChildRows = chainChildRows.length ? chainChildRows.reduce((a, b) => a + b, 0) / chainChildRows.length : 0;
  const total = rows.length || 1;
  return {
    rows: rows.length,
    mainRows,
    subRows,
    mainRowShare: mainRows / total,
    subRowShare: subRows / total,
    fixtureJsonBytes,
    importJsonBytes: fixtureJsonBytes + total + 2,
    contentBytes,
    toolResultTextBytes,
    mainBytes,
    subBytes,
    mainByteShare: fixtureJsonBytes ? mainBytes / fixtureJsonBytes : 0,
    subByteShare: fixtureJsonBytes ? subBytes / fixtureJsonBytes : 0,
    toolRows,
    toolBytes,
    toolByteShare: fixtureJsonBytes ? toolBytes / fixtureJsonBytes : 0,
    subToolLarge,
    subToolSmall,
    taskRows,
    taskWaitRows,
    mainProseContentBytes,
    // Measured dispatch-chain shape (child-record counts, not depth):
    // max/mean/min per chain, the last chain's per-segment counts, and
    // the skew ratio of the largest chain against the mean chain.
    maxChainChildRows,
    maxSegmentChildRows,
    minChainChildRows,
    meanChainChildRows,
    lastChainIndex,
    lastChainChildRows,
    lastChainSegmentChildRows,
    chainChildRows,
    maxChainToMeanChildRowsRatio: meanChainChildRows > 0 ? maxChainChildRows / meanChainChildRows : 0,
    lastChainToMeanChildRowsRatio: meanChainChildRows > 0 ? lastChainChildRows / meanChainChildRows : 0,
    roles,
  };
}

/**
 * Relationship contract every product seed must satisfy; returns a list of
 * violations (empty = valid). This is the single relationship source the
 * runner's --check and the unit tests assert against.
 */
export function validateSeedRelationships(rows) {
  const errors = [];
  const byId = new Map();
  rows.forEach((row, index) => {
    if (byId.has(row.id)) errors.push(`duplicate row id ${row.id}`);
    byId.set(row.id, { row, index });
    if (row.status === "streaming") errors.push(`${row.id}: streaming row in completed history`);
    if (row.toolResult?.details?.status === "running") errors.push(`${row.id}: running tool result in completed history`);
  });
  const taskByCallId = new Map();
  for (const row of rows) {
    if (row.role === "tool" && row.toolName === "Task") taskByCallId.set(row.toolCallId, row);
  }
  rows.forEach((row, index) => {
    if (row.role !== "tool") return;
    const prev = rows[index - 1];
    if (!prev || prev.role !== "assistant") {
      errors.push(`${row.id}: tool row not immediately preceded by an assistant carrier`);
    } else if (row.parentToolCallId) {
      if (prev.parentToolCallId !== row.parentToolCallId) {
        errors.push(`${row.id}: sub tool carrier parent ${prev.parentToolCallId} != tool parent ${row.parentToolCallId}`);
      }
    } else if (prev.parentToolCallId) {
      errors.push(`${row.id}: main tool row preceded by a sub-scope carrier`);
    }
    if (row.parentToolCallId && !taskByCallId.has(row.parentToolCallId)) {
      errors.push(`${row.id}: parentToolCallId ${row.parentToolCallId} names no Task call`);
    }
  });
  // Resume/delegation chaining within each dispatch.
  const delegations = new Map();
  for (const row of rows) {
    if (row.role === "tool" && row.toolName === "Task") {
      delegations.set(row.toolResult?.details?.delegationId, row);
    }
  }
  for (const row of rows) {
    if (row.role !== "tool") continue;
    if (row.toolName === "Task") {
      const resume = row.toolArgs?.resume;
      if (resume !== undefined && !delegations.has(resume)) {
        errors.push(`${row.id}: resume ${resume} names no earlier delegation`);
      }
    }
    if (row.toolName === "TaskWait") {
      const named = row.toolResult?.details?.delegations?.[0]?.delegationId;
      if (!named || !delegations.has(named)) {
        errors.push(`${row.id}: TaskWait names unknown delegation ${named}`);
      }
    }
    if (row.parentToolCallId && row.role === "assistant") {
      // checked below via parent existence for assistant rows too
    }
  }
  for (const row of rows) {
    if (row.parentToolCallId && !taskByCallId.has(row.parentToolCallId)) {
      errors.push(`${row.id}: parentToolCallId ${row.parentToolCallId} names no Task call`);
    }
  }
  return errors;
}

/** Completed-history guard kept for callers that normalized older shapes. */
export function normalizeCompletedRows(messages) {
  return messages.map((row) => {
    let next = row;
    if (row.role === "tool" && row.toolName === "Task" && row.toolResult?.details?.status === "running") {
      next = { ...next, toolResult: { ...row.toolResult, details: { ...row.toolResult.details, status: "completed" } } };
    }
    if (next.status === "streaming") {
      next = { ...next, status: "complete", content: next.content || "Historical tail (completed seed row)." };
    }
    return next;
  });
}

export function measureSeedRows(rows, config = {}) {
  const distribution = analyzeSeedDistribution(rows);
  return {
    ...distribution,
    dispatches: config.dispatches ?? distribution.taskWaitRows,
    cachedTabs: config.cachedTabs ?? 0,
    bodyBytesPerHistoryRow: null,
  };
}

export function repositoryRootFromHere() {
  return join(fileURLToPath(import.meta.url), "..", "..", "..");
}

/**
 * The explicit historical-tab targets for `cachedTabs`: the LAST seed
 * chains, in seed order, each identified by its segment-0 Task call id.
 * Last (not first) because the transcript mounts a trailing window at
 * load: the first chains' cards are far above the initial mounted slice
 * and selecting them would fail certainly, while the last chains sit at
 * or just beyond that window's head, reachable through the product's own
 * upward scroll/load-older paging. That call id is the card's public DOM
 * identity (`data-message-id` on `.subagent-task`, see SubagentTaskCard)
 * and is unique per chain, unlike the chain title, which all three
 * segments of a chain share. Never substitutes another chain on failure.
 * Throws on any shape that cannot name unique targets — before any UI
 * interaction.
 */
export function historicalChainTargets(chains, cachedTabs) {
  if (!Number.isInteger(cachedTabs) || cachedTabs < 0) {
    throw new Error(`historicalChainTargets: cachedTabs must be a non-negative integer, got ${cachedTabs}`);
  }
  if (cachedTabs > chains.length) {
    throw new Error(`historicalChainTargets: requested ${cachedTabs} historical tabs but seed has only ${chains.length} chains`);
  }
  const startIndex = chains.length - cachedTabs;
  const targets = chains.slice(startIndex).map((chain, offset) => {
    const chainIndex = startIndex + offset;
    const callId = chain.segments?.[0]?.callId;
    if (!callId || !chain.title) {
      throw new Error(`historicalChainTargets: chain ${chainIndex} lacks a segment-0 callId or title`);
    }
    return { chainIndex, title: chain.title, root: chain.root, callId };
  });
  const seenCallIds = new Set();
  const seenTitles = new Set();
  for (const target of targets) {
    if (seenCallIds.has(target.callId)) throw new Error(`historicalChainTargets: duplicate segment-0 callId ${target.callId}`);
    if (seenTitles.has(target.title)) throw new Error(`historicalChainTargets: duplicate chain title ${target.title}`);
    seenCallIds.add(target.callId);
    seenTitles.add(target.title);
  }
  return targets;
}
