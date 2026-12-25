// Task-card freshness model for the heavy-session product-path E2E.
//
// Pure functions only: no DOM, no Electron, no production fold/formatter
// imports. The oracle is deliberately split in two independent halves:
//
//   1. FIXTURE expectation (heavy-session-product-model.mjs
//      `fixtureExpectations`): what the worker's Task-card figures MUST be
//      after each of its requests, derived from the fixture's own scripted
//      history (turn k = request k, tool call k-1 at its message_end) —
//      never from product output.
//   2. PRODUCT receipt scalars (`parseMessageEndReceipt`): the `turns` /
//      `toolCalls` / `usage.totalTokens` / `contextTokens` a real runtime
//      `message_end` progress snapshot carried, joined to the fixture
//      expectation by VALUE + delegation identity. A receipt whose figures
//      match no expected segment is an extra, never a new expectation.
//
// The card then has to prove INDEPENDENTLY (identity-bound DOM sample) that
// it displayed the expected figures for the expected card. `contextTokens`
// is recorded as observed only: the fixture cannot independently predict
// the product's occupancy estimate, so the context gauge is always
// "not-independently-validated" here. Usage is checked in aggregate unless
// a per-segment fixture expectation is supplied.

export const CARD_SCHEMA = "heavy-product-task-card/v1";

export const CARD_FRESHNESS_SCOPE =
  "preload message_end receipt (execution-envelope ts when present) -> first eligible rAF DOM sample showing the receipt's expected figures on the receipt's own card (data-message-id); " +
  "fixture emission -> runtime snapshot is NOT MEASURED (no source clock on that seam); " +
  "envelope ts -> preload receipt uses both clocks as stamped; Host queue/store/paint durations are NOT MEASURED; " +
  "receipt->DOM latency is an UPPER BOUND only (first observed-expected sample minus receipt): the bounded sampler cannot prove continuous selected+visible eligibility between receipt and that sample, so no exact latency distribution is claimed and the latency gate is not evaluable (fail-closed inconclusive); " +
  "'fresh' means the expected figures were observed at that sample, not a guaranteed freshness bound";

// ---------------------------------------------------------------------------
// Scalar parsing of real runtime `message_end` progress snapshots.
// Real shape (packages/agent-runtime/src/delegation-message.ts): the Task
// row's message.content is a JSON string `{"content":[...],"details":{...}}`
// and details carries delegationId/turns/toolCalls/usage/contextTokens/
// resumedFrom/status. message.id === message.toolCallId for these rows
// (taskMessageSnapshot), fixed per Task segment.

function finiteCount(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function textOfContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : (part?.text ?? part?.content ?? "")))
      .join("");
  }
  if (content && typeof content === "object" && typeof content.text === "string") return content.text;
  return null;
}

/**
 * Normalize one receipt row into scalar delegation figures. Accepts both the
 * recorder row shape ({type, messageId, content, ...}) and a raw envelope
 * event message ({id, toolCallId, content}). Returns null for non-
 * message_end rows when a type is present. Unparseable/missing figures stay
 * null — never 0.
 */
export function parseMessageEndReceipt(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (raw.type !== undefined && raw.type !== null && raw.type !== "message_end") return null;
  const message = raw.message && typeof raw.message === "object" ? raw.message : raw;
  const text = textOfContent(message.content);
  let parsed = null;
  if (typeof text === "string" && text.trim().startsWith("{")) {
    try { parsed = JSON.parse(text); } catch { parsed = null; }
  }
  const details =
    parsed && typeof parsed === "object" && parsed.details && typeof parsed.details === "object"
      ? parsed.details
      : (message.details && typeof message.details === "object" ? message.details : {});
  const usageTotal =
    finiteCount(details.usage?.totalTokens) ??
    finiteCount(details.usage?.total_tokens) ??
    finiteCount(message.usage?.totalTokens);
  return {
    messageId: raw.messageId ?? message.id ?? null,
    toolCallId: message.toolCallId ?? details.toolCallId ?? null,
    delegationId: typeof details.delegationId === "string" ? details.delegationId : null,
    status: typeof details.status === "string" ? details.status : null,
    resumedFrom: typeof details.resumedFrom === "string" ? details.resumedFrom : null,
    turns: finiteCount(details.turns),
    toolCalls: finiteCount(details.toolCalls),
    usageTotal,
    contextTokens: finiteCount(details.contextTokens),
    parsed: parsed !== null,
  };
}

// ---------------------------------------------------------------------------
// Card metrics text parsing. The card prints localized labelled figures
// ("Turns 2 · Tool calls 1 · Context 12K · Spent 900" in en). Parsing is
// label-anchored and locale-tolerant for the number shape; a compacted
// figure (12K) is approximate (exact=false) and only range-checkable.

function parseFigureToken(token) {
  const t = String(token ?? "").trim();
  if (!t || t === "—" || t === "-" || t === "–") return { value: null, exact: false };
  const compact = /^(\d+(?:[.,]\d+)?)\s*([KMB])$/i.exec(t);
  if (compact) {
    const n = Number(compact[1].replace(",", "."));
    const mult = { k: 1_000, m: 1_000_000, b: 1_000_000_000 }[compact[2].toLowerCase()];
    return { value: Math.round(n * mult), exact: false };
  }
  const plain = /^(\d{1,3}(?:[.,\s]\d{3})+|\d+)$/.exec(t);
  if (plain) {
    const digits = t.replace(/[.,\s]/g, "");
    const value = Number(digits);
    return Number.isFinite(value) ? { value, exact: true } : { value: null, exact: false };
  }
  return { value: null, exact: false };
}

const FIGURE_PATTERNS = [
  ["turns", /\bturns?\b[^0-9—-]*(\d[\d.,\s]*\d|\d|—)/i],
  ["toolCalls", /\btool calls?\b[^0-9—-]*(\d[\d.,\s]*\d|\d|—)/i],
  ["context", /\bcontext\b[^0-9—-]*(\d[\d.,\s]*[KMB]?|\d|—)/i],
  ["spent", /\bspent\b[^0-9—-]*(\d[\d.,\s]*[KMB]?|\d|—)/i],
];

/** Parse the card metrics line into per-figure {value, exact}; null = not reported/unparseable. */
export function parseCardMetricsText(text) {
  const out = { turns: null, toolCalls: null, context: null, spent: null };
  const source = String(text ?? "");
  for (const [key, pattern] of FIGURE_PATTERNS) {
    const match = pattern.exec(source);
    if (match) out[key] = parseFigureToken(match[1]);
  }
  return out;
}

/** Exact figures must equal; compact figures range-check within ±10%. */
export function figureMatches(observed, expected) {
  if (!observed || observed.value === null || typeof expected !== "number") return false;
  if (observed.exact) return observed.value === expected;
  if (observed.value === 0) return expected === 0;
  return expected >= observed.value * 0.9 && expected <= observed.value * 1.1;
}

// ---------------------------------------------------------------------------
// Join: expected segments <-> scalar receipts, by delegation chain.

function sameFigures(receipt, segment) {
  return (
    receipt.turns !== null && receipt.toolCalls !== null &&
    receipt.turns === segment.turns && receipt.toolCalls === segment.toolCalls
  );
}

/**
 * Build identity cells for one worker-turn: expected segments (fixture
 * oracle, in order) joined to message_end receipts grouped by delegation
 * chain (resumedFrom links chains). Each cell pins the concrete
 * delegationId/messageId/toolCallId of its matching receipt. A segment
 * matched by more than one chain is "ambiguous" (repeated hv-task-N names
 * across turns must be partitioned by the caller; if they cannot be, the
 * cell fails closed here). Receipts matching no segment are listed as
 * extras — product output never creates an expectation.
 *
 * receipts: normalized scalars from parseMessageEndReceipt plus timing
 * fields {receiptIndex, receivedAtEpochMs, receivedAtPerfMs, envelopeTs}.
 */
export function buildCardIdentities({ segments, receipts }) {
  const list = (segments ?? []).map((s, i) => ({
    index: i,
    segment: s.segment ?? i + 1,
    turns: s.turns ?? null,
    toolCalls: s.toolCalls ?? null,
    usageTotal: s.usageTotal ?? null,
    contextTokens: s.contextTokens ?? null,
  }));
  const rows = (receipts ?? []).filter((r) => r && typeof r === "object");
  const byDelegation = new Map();
  rows.forEach((r, i) => {
    const key = r.delegationId ?? `__none_${i}`;
    if (!byDelegation.has(key)) byDelegation.set(key, []);
    byDelegation.get(key).push(r);
  });
  // Chain assembly: a delegation whose resumedFrom names another delegation
  // in this set continues that chain (card figures are chain-summed).
  const parentOf = new Map();
  for (const [key, group] of byDelegation) {
    const resumedFrom = group.find((r) => r.resumedFrom)?.resumedFrom ?? null;
    parentOf.set(key, resumedFrom && byDelegation.has(resumedFrom) && resumedFrom !== key ? resumedFrom : null);
  }
  const chains = new Map(); // rootKey -> ordered receipts
  const chainOfKey = new Map();
  for (const key of byDelegation.keys()) {
    const lineage = [];
    let cursor = key;
    const seen = new Set();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      lineage.unshift(cursor);
      cursor = parentOf.get(cursor) ?? null;
    }
    const root = lineage[0] ?? key;
    chainOfKey.set(key, root);
    if (!chains.has(root)) chains.set(root, []);
  }
  for (const key of [...byDelegation.keys()].sort((a, b) => {
    const ia = byDelegation.get(a)[0]?.receiptIndex ?? 0;
    const ib = byDelegation.get(b)[0]?.receiptIndex ?? 0;
    return ia - ib;
  })) {
    chains.get(chainOfKey.get(key)).push(...byDelegation.get(key));
  }
  for (const group of chains.values()) {
    group.sort((a, b) => (a.receiptIndex ?? 0) - (b.receiptIndex ?? 0));
  }

  // Greedy sequential match per chain: walk receipts in arrival order,
  // advance the segment pointer on equality (skipped segments stay missing).
  const matchedBySegment = new Map(); // segment index -> [{chainRoot, receipt}]
  const extraReceipts = [];
  for (const [root, group] of chains.entries()) {
    let pointer = 0;
    for (const receipt of group) {
      let hit = -1;
      for (let s = pointer; s < list.length; s += 1) {
        if (sameFigures(receipt, list[s])) { hit = s; break; }
      }
      if (hit === -1) {
        extraReceipts.push({
          delegationId: receipt.delegationId ?? null,
          chainRoot: root,
          messageId: receipt.messageId ?? null,
          toolCallId: receipt.toolCallId ?? null,
          turns: receipt.turns ?? null,
          toolCalls: receipt.toolCalls ?? null,
          receiptIndex: receipt.receiptIndex ?? null,
          note: "receipt figures match no remaining expected segment (extra/duplicate/settlement); never an expectation",
        });
        continue;
      }
      if (!matchedBySegment.has(hit)) matchedBySegment.set(hit, []);
      matchedBySegment.get(hit).push({ chainRoot: root, receipt });
      pointer = hit + 1;
    }
  }

  const cells = list.map((seg) => {
    const matches = matchedBySegment.get(seg.index) ?? [];
    const roots = new Set(matches.map((m) => m.chainRoot));
    const base = {
      segment: seg.segment,
      expected: { turns: seg.turns, toolCalls: seg.toolCalls, usageTotal: seg.usageTotal, contextTokens: seg.contextTokens },
      contextValidation: "not-independently-validated",
      delegationId: null,
      messageId: null,
      toolCallId: null,
      receiptIndex: null,
      envelopeTs: null,
      receivedAtEpochMs: null,
      receivedAtPerfMs: null,
      receiptStatus: null,
      usageMatch: seg.usageTotal === null ? "unknown" : "unknown",
      state: "missing",
    };
    if (matches.length === 0) return base;
    if (roots.size > 1 || matches.length > 1) {
      return {
        ...base,
        state: "ambiguous",
        basis: `segment matched by ${matches.length} receipt(s) across ${roots.size} delegation chain(s); identity cannot be pinned`,
      };
    }
    const { receipt } = matches[0];
    let usageMatch = "unknown";
    if (seg.usageTotal !== null && receipt.usageTotal !== null) {
      usageMatch = receipt.usageTotal === seg.usageTotal ? "exact" : "mismatch";
    }
    return {
      ...base,
      state: usageMatch === "mismatch" ? "mismatch" : "matched",
      delegationId: receipt.delegationId ?? null,
      messageId: receipt.messageId ?? null,
      toolCallId: receipt.toolCallId ?? null,
      receiptIndex: receipt.receiptIndex ?? null,
      envelopeTs: receipt.envelopeTs ?? null,
      receivedAtEpochMs: receipt.receivedAtEpochMs ?? null,
      receivedAtPerfMs: receipt.receivedAtPerfMs ?? null,
      receiptStatus: receipt.status ?? null,
      usageTotal: receipt.usageTotal ?? null,
      usageMatch,
      basis: "unique chain receipt with expected turns/toolCalls",
    };
  });
  return { cells, extraReceipts, chainCount: chains.size };
}

/** Latest uniquely-matched cell whose receipt had arrived before sample receiptsSeen. */
export function expectedCellAt(cells, receiptsSeen) {
  let best = null;
  for (const cell of cells ?? []) {
    if (cell.state !== "matched" && cell.state !== "mismatch") continue;
    if (cell.receiptIndex === null || cell.receiptIndex === undefined) continue;
    if (cell.receiptIndex >= receiptsSeen) continue;
    if (!best || cell.receiptIndex > best.receiptIndex) best = cell;
  }
  return best;
}

// ---------------------------------------------------------------------------
// Validation of DOM card samples against cells.

function cardObserved(card) {
  const fromTitle = card.metricsTitle ? parseCardMetricsText(card.metricsTitle) : null;
  const fromText = card.metricsText ? parseCardMetricsText(card.metricsText) : null;
  // Provider-chain figures win on the card surface; the metrics element
  // title and text carry the same line. Prefer whichever parses turns.
  if (fromText?.turns) return fromText;
  if (fromTitle?.turns) return fromTitle;
  return fromText ?? fromTitle ?? { turns: null, toolCalls: null, context: null, spent: null };
}

/**
 * Classify every DOM sample and derive per-cell freshness verdicts.
 * samples: [{atPerfMs, receiptsSeen, sessionSelected, cards:[{messageId,
 * titleText, metricsText, metricsTitle, visible, inViewport}]}]
 * A sample is eligible only when the session is the active selected one,
 * the CORRECT card (messageId === expected cell's) is present, visible and
 * intersects the viewport. No scrolling is performed or assumed here —
 * samples are whatever the recorder observed.
 */
export function validateCardSamples({ cells, samples, droppedSamples = 0 }) {
  const list = cells ?? [];
  const byMessageId = new Map();
  for (const cell of list) if (cell.messageId) byMessageId.set(cell.messageId, cell);
  const classified = [];
  const cellState = new Map(list.map((c) => [c.segment, {
    eligibleObserved: false,
    firstFreshAtPerfMs: null,
    lastEligibleObserved: null,
    staleSeen: false,
  }]));

  for (const sample of samples ?? []) {
    const base = {
      atPerfMs: sample.atPerfMs ?? null,
      receiptsSeen: sample.receiptsSeen ?? null,
    };
    if (sample.sessionSelected !== true) {
      classified.push({ ...base, status: "ineligible-background-session" });
      continue;
    }
    const expected = expectedCellAt(list, sample.receiptsSeen ?? 0);
    const cards = sample.cards ?? [];
    if (!expected) {
      classified.push({ ...base, status: "unattributable-yet", note: "no matched receipt had arrived; card figures cannot be attributed" });
      continue;
    }
    const card = cards.find((c) => c.messageId === expected.messageId) ?? null;
    if (!card) {
      const foreign = cards.find((c) => byMessageId.has(c.messageId)) ?? null;
      classified.push({
        ...base,
        status: foreign ? "wrong-cell" : "missing-card",
        expectedMessageId: expected.messageId,
        observedMessageId: foreign?.messageId ?? null,
        note: foreign ? "a different known card is present; numeric coincidence is not freshness" : "expected card not mounted",
      });
      continue;
    }
    const st = cellState.get(expected.segment);
    if (!card.visible || !card.inViewport) {
      classified.push({ ...base, status: "ineligible-not-visible", messageId: card.messageId });
      continue;
    }
    st.eligibleObserved = true;
    const observed = cardObserved(card);
    const turnsOk = figureMatches(observed.turns, expected.expected.turns);
    const toolsOk = figureMatches(observed.toolCalls, expected.expected.toolCalls);
    const superseded = list.some((c) =>
      c.segment > expected.segment && c.receiptIndex !== null && c.receiptIndex !== undefined &&
      c.receiptIndex < (sample.receiptsSeen ?? 0) && c.state !== "ambiguous");
    if (turnsOk && toolsOk) {
      if (st.firstFreshAtPerfMs === null) st.firstFreshAtPerfMs = sample.atPerfMs ?? null;
      st.lastEligibleObserved = { turns: observed.turns?.value ?? null, toolCalls: observed.toolCalls?.value ?? null, atPerfMs: sample.atPerfMs ?? null };
      classified.push({
        ...base, status: "fresh", messageId: card.messageId,
        supersededByLaterReceipt: superseded,
        observed: { turns: observed.turns?.value ?? null, toolCalls: observed.toolCalls?.value ?? null, context: observed.context?.value ?? null, spent: observed.spent?.value ?? null },
      });
    } else {
      const staleOf = list.find((c) =>
        c.segment !== expected.segment &&
        figureMatches(observed.turns, c.expected.turns) &&
        figureMatches(observed.toolCalls, c.expected.toolCalls))?.segment ?? null;
      st.staleSeen = true;
      st.lastEligibleObserved = { turns: observed.turns?.value ?? null, toolCalls: observed.toolCalls?.value ?? null, atPerfMs: sample.atPerfMs ?? null };
      classified.push({
        ...base, status: "stale", messageId: card.messageId,
        staleValueOfSegment: staleOf,
        supersededByLaterReceipt: superseded,
        observed: { turns: observed.turns?.value ?? null, toolCalls: observed.toolCalls?.value ?? null, context: observed.context?.value ?? null, spent: observed.spent?.value ?? null },
      });
    }
  }

  const verdicts = list.map((cell) => {
    const st = cellState.get(cell.segment);
    let verdict;
    if (cell.state === "ambiguous") verdict = "ambiguous";
    else if (cell.state === "mismatch") verdict = "usage-mismatch";
    else if (cell.state !== "matched") verdict = st.eligibleObserved ? "uncovered" : "missing-unmeasured";
    else if (st.firstFreshAtPerfMs !== null) verdict = "fresh";
    else if (st.eligibleObserved && st.staleSeen) verdict = "stale-uncovered";
    else if (st.eligibleObserved) verdict = "uncovered";
    else verdict = "unmeasured-not-visible";
    const supersededByLaterCell = list.some((c) =>
      c.segment > cell.segment && (c.state === "matched" || c.state === "mismatch") &&
      c.receiptIndex !== null && cell.receiptIndex !== null && c.receiptIndex > cell.receiptIndex);
    return {
      ...cell,
      verdict,
      eligibleObserved: st.eligibleObserved,
      supersededByLaterCell,
      firstFreshAtPerfMs: st.firstFreshAtPerfMs,
      // Upper bound only: first observed-expected sample minus receipt.
      // Eligibility continuity between receipt and that sample is NOT
      // proven by the bounded sampler (away/guard excursions, hidden
      // intervals, and no-sample gaps are all unobserved), so this must
      // never be reported as an exact receipt->DOM latency.
      receiptToDomUpperBoundMs:
        verdict === "fresh" && st.firstFreshAtPerfMs !== null && cell.receivedAtPerfMs !== null && cell.receivedAtPerfMs !== undefined
          ? Math.max(0, Math.round(st.firstFreshAtPerfMs - cell.receivedAtPerfMs))
          : null,
      receiptToDomMs: null,
      receiptToDomBasis: "upper-bound",
      lastEligibleObserved: st.lastEligibleObserved,
    };
  });
  return { cells: verdicts, samples: classified, droppedSamples };
}

// ---------------------------------------------------------------------------
// Summary + aggregate usage.

function statsOf(values) {
  const nums = (values ?? []).filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return { count: 0, p50: null, p95: null, max: null };
  const pick = (p) => nums[Math.min(nums.length - 1, Math.max(0, Math.ceil((p / 100) * nums.length) - 1))];
  return { count: nums.length, p50: pick(50), p95: pick(95), max: nums[nums.length - 1] };
}

/**
 * Aggregate usage check: sum of final-segment receipt usage vs fixture
 * emitted usage per worker. Only meaningful when every final cell matched
 * with a usage figure; otherwise inconclusive (never inferred).
 */
export function aggregateUsageCheck(finalCellsByWorker, emittedByWorker) {
  const workers = {};
  let status = "inconclusive";
  for (const [workerKey, finals] of Object.entries(finalCellsByWorker ?? {})) {
    const usable = (finals ?? []).filter((c) => c.state === "matched" && c.usageTotal !== null && c.usageTotal !== undefined);
    const emitted = emittedByWorker?.[workerKey];
    if (!finals?.length || usable.length !== finals.length || typeof emitted !== "number") {
      workers[workerKey] = { status: "inconclusive", cellSum: null, emittedTotal: typeof emitted === "number" ? emitted : null };
      continue;
    }
    const cellSum = usable.reduce((s, c) => s + c.usageTotal, 0);
    const one = cellSum === emitted ? "pass" : "fail";
    workers[workerKey] = { status: one, cellSum, emittedTotal: emitted };
    if (one === "fail") status = "fail";
    else if (status !== "fail") status = "pass";
  }
  return { status, workers, basis: "sum of final-cell receipt usage.totalTokens vs fixture emitted usage per worker; no per-segment join claimed" };
}

/**
 * Terminal card-freshness summary over merged per-cell verdicts.
 * status: "measured" (≥1 fresh, no uncovered-eligible/ambiguous/mismatch,
 * no dropped samples) | "failed" (a final eligible value is wrong) |
 * "inconclusive" (everything else — fail closed, never a silent pass).
 */
export function summarizeCardFreshness({ cells, droppedSamples = 0, aggregateUsage = null, extraReceipts = 0 }) {
  const list = cells ?? [];
  const byVerdict = {};
  for (const c of list) byVerdict[c.verdict] = (byVerdict[c.verdict] ?? 0) + 1;
  const fresh = list.filter((c) => c.verdict === "fresh");
  const uncoveredEligible = list.filter((c) => c.verdict === "uncovered" || c.verdict === "stale-uncovered").length;
  const ambiguous = byVerdict.ambiguous ?? 0;
  const usageMismatch = byVerdict["usage-mismatch"] ?? 0;
  // A cell is failed when it was eligible-observed, never fresh, its last
  // eligible observation disagrees with its expectation, and no later
  // segment superseded it (superseded cells are uncovered, not wrong).
  const failedCells = list.filter((c) =>
    (c.verdict === "stale-uncovered" || c.verdict === "uncovered") &&
    !c.supersededByLaterCell &&
    c.lastEligibleObserved &&
    (c.lastEligibleObserved.turns !== c.expected.turns || c.lastEligibleObserved.toolCalls !== c.expected.toolCalls)).length;
  let status;
  if (failedCells > 0 || usageMismatch > 0 || aggregateUsage?.status === "fail") status = "failed";
  else if (
    fresh.length > 0 && uncoveredEligible === 0 && ambiguous === 0 &&
    (byVerdict["missing-unmeasured"] ?? 0) === 0 &&
    (byVerdict["unmeasured-not-visible"] ?? 0) === 0 && droppedSamples === 0
  ) status = "measured";
  else status = "inconclusive";
  return {
    schema: CARD_SCHEMA,
    status,
    scope: CARD_FRESHNESS_SCOPE,
    fixtureEmissionToSnapshot: "NOT MEASURED: no source clock exists on the fixture-emission -> runtime-snapshot seam; envelope ts is stamped at emit and cannot be split further",
    envelopeToReceipt: "measured per matched cell when envelopeTs present (both clocks stamped); otherwise unknown, never assumed",
    contextValidation: "not-independently-validated: context gauge observed on the card but the fixture cannot independently predict occupancy; recorded, never gated",
    usageValidation: aggregateUsage
      ? { basis: aggregateUsage.basis, status: aggregateUsage.status, workers: aggregateUsage.workers }
      : { basis: "aggregate-only when supplied; no per-worker join inferred", status: "inconclusive" },
    cells: {
      total: list.length,
      fresh: fresh.length,
      uncoveredEligible,
      ambiguous,
      usageMismatch,
      failed: failedCells,
      byVerdict,
    },
    receiptToDomBasis: "upper-bound",
    receiptToDomNote:
      "receipt->DOM values are UPPER BOUNDS (receipt -> first sample observing expected figures); continuous eligibility is not proven by the bounded sampler, so the exact-latency distribution is NOT EVALUABLE and the latency gate fails closed (inconclusive), never pass/fail on the bound. 'fresh' = expected figures observed at that sample, not a freshness guarantee.",
    receiptToDomMs: statsOf(fresh.map((c) => c.receiptToDomMs)),
    receiptToDomUpperBoundMs: statsOf(fresh.map((c) => c.receiptToDomUpperBoundMs)),
    envelopeToPreloadReceiptMs: statsOf(list
      .filter((c) => c.state === "matched" || c.state === "mismatch")
      .map((c) => (c.envelopeTs !== null && c.envelopeTs !== undefined && c.receivedAtEpochMs !== null && c.receivedAtEpochMs !== undefined
        ? c.receivedAtEpochMs - c.envelopeTs : null))),
    droppedSamples,
    extraReceipts,
    unmeasured: "Host queue/store/paint durations and fixture-emission->snapshot origin are NOT MEASURED on current seams",
  };
}

/**
 * Selected-session attribution for card samples via runner-recorded
 * away/back exposure intervals. The page-side sample field of the same
 * name carries only document.visibilityState at sample time (a
 * per-sample lightweight scalar, false => ineligible); it is NOT
 * selected-session truth. Selected-session truth comes solely from
 * these intervals, classified per sample by its own epoch stamp. The runner records the exact departure
 * timestamp (initiating the away navigation) and the verified-return
 * timestamp (transcript remount observed); each sample is classified by
 * ITS OWN epoch stamp against those intervals — never by drain time and
 * never by a poll-time flag. Samples inside an interval, inside the
 * guard band around its edges, after an unverified return (open
 * interval), or with no epoch stamp are sessionSelected=false
 * (ineligible/unknown), so the surrounding undrained batch around an
 * excursion can never masquerade as selected-session evidence.
 */
export function applyAwayIntervals(samples, intervals = [], guardMs = 2000) {
  let excludedDuringAway = 0;
  let uncertainGuard = 0;
  let unknownStamp = 0;
  const mapped = (samples ?? []).map((sample) => {
    const at = sample?.atEpochMs;
    if (typeof at !== "number" || !Number.isFinite(at)) {
      unknownStamp += 1;
      return { ...sample, sessionSelected: false, sessionContext: "unknown-sample-epoch" };
    }
    let inside = false;
    let inGuard = false;
    for (const iv of intervals ?? []) {
      const start = iv?.departedAtMs;
      if (typeof start !== "number") continue;
      const end = typeof iv.returnedAtMs === "number" ? iv.returnedAtMs : Infinity;
      if (at >= start && at <= end) inside = true;
      else if (at >= start - guardMs && at <= end + guardMs) inGuard = true;
    }
    if (inside) excludedDuringAway += 1;
    else if (inGuard) uncertainGuard += 1;
    if (inside || inGuard) return { ...sample, sessionSelected: false, sessionContext: inside ? "away-interval" : "away-guard-band" };
    return { ...sample, sessionSelected: sample.sessionSelected !== false, sessionContext: "outside-away-intervals" };
  });
  return { samples: mapped, excludedDuringAway, uncertainGuard, unknownStamp, intervals: (intervals ?? []).length };
}
