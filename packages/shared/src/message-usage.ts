import type { MessageUsage, MessageUsageCost, GenerationThroughputTotals, UsageOperation, UsageProvenance } from "./types/messages.js";

const tokenKeys = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "reasoningTokens", "totalTokens"] as const;
const costKeys = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;

/** Attribute old token-only rows at ingress, before either persistence or rollup. */
export function withUsageIdentity(
  usage: MessageUsage | undefined,
  identity: UsageProvenance & { operationId: string },
): MessageUsage | undefined {
  if (!usage || usage.operationId || usage.operations?.length) return usage;
  return { ...identity, ...usage, operationId: identity.operationId, aggregation: "operation" };
}

function sumCounts(values: MessageUsage[]): MessageUsage {
  const result: MessageUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  for (const value of values) {
    for (const key of tokenKeys) {
      if (value[key] !== undefined) result[key] = (result[key] ?? 0) + value[key];
    }
  }
  return result;
}

function atomicRecords(usage: MessageUsage): UsageOperation[] {
  if (usage.operations?.length) return usage.operations;
  if (!usage.operationId) return [];
  const { operations: _operations, aggregation: _aggregation, ...record } = usage;
  return [{ ...record, operationId: usage.operationId }];
}

/** Legacy totals can coexist with a ledger, but cannot be retrospectively attributed. */
function unattributed(usage: MessageUsage, records: UsageOperation[]): MessageUsage | undefined {
  if (!records.length) return usage;
  if (usage.aggregation !== "aggregate") return undefined;
  const attributed = sumCounts(records);
  const remaining = sumCounts([usage]);
  for (const key of tokenKeys) {
    if (remaining[key] !== undefined) remaining[key] = Math.max(0, remaining[key] - (attributed[key] ?? 0));
  }
  return tokenKeys.some((key) => (remaining[key] ?? 0) > 0) ? remaining : undefined;
}

function hasKnownCost(value: MessageUsage): boolean {
  return value.costStatus !== "unknown" && !!value.cost && costKeys.every(key => Number.isFinite(value.cost![key]) && value.cost![key] >= 0);
}

function sumCosts(values: MessageUsage[]): Pick<MessageUsage, "cost" | "costStatus"> {
  // Incomplete totals are unknown, not a misleading partial dollar amount.
  // The individually known costs remain available on the atomic records.
  if (values.some((value) => !hasKnownCost(value))) {
    return { costStatus: "unknown" };
  }
  const cost: MessageUsageCost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
  for (const value of values) {
    for (const key of costKeys) cost[key] += value.cost![key];
  }
  if (costKeys.some(key => !Number.isFinite(cost[key]))) return { costStatus: "unknown" };
  return {
    cost,
    costStatus: values.every((value) => value.costStatus === "reported") ? "reported" : "estimated",
  };
}

/**
 * Union physical operations, then derive totals. Child reports and a parent's
 * aggregate may both arrive (and replay); a physical request is counted once.
 * Legacy records without identities retain their historical additive behavior.
 */
export function addUsage(total: MessageUsage | undefined, next: MessageUsage | undefined): MessageUsage | undefined {
  if (!next) return total;
  if (!total) return next;
  const left = atomicRecords(total);
  const right = atomicRecords(next);
  const legacy = [unattributed(total, left), unattributed(next, right)].filter(
    (value): value is MessageUsage => value !== undefined,
  );
  const operations = new Map<string, UsageOperation>();
  for (const record of [...left, ...right]) {
    const previous = operations.get(record.operationId);
    // A late partial snapshot must not replace an already-complete report.
    if (!previous || record.totalTokens > previous.totalTokens ||
      (record.totalTokens === previous.totalTokens && (
        !hasKnownCost(previous) ||
        (hasKnownCost(record) && record.costStatus === "reported")
      ))) operations.set(record.operationId, record);
  }
  const values = [...legacy, ...operations.values()];
  const counts = sumCounts(values);
  const hasCostMetadata = values.some((value) => value.cost || value.costStatus);
  return {
    ...counts,
    ...(hasCostMetadata ? sumCosts(values) : {}),
    ...(operations.size ? { aggregation: "aggregate" as const, operations: [...operations.values()] } : {}),
  };
}
/**
 * The one validation rule for a request-basis generation throughput total.
 * Accepts only the historical unversioned figure: `basis: "request"` with no
 * `version`, a finite non-negative integer `tokens`, a finite positive
 * (possibly fractional) `durationMs`, and a finite positive integer
 * `samples`. Any other basis — `stream`, `client-estimate` in every revision,
 * unmarked — and any versioned total is rejected whole (never normalized).
 * Extra fields are stripped; the canonical result never carries a version.
 */
export function parseGenerationThroughputTotals(value: unknown): GenerationThroughputTotals | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const { tokens, durationMs, samples, basis, version } = value as Record<string, unknown>;
  if (basis !== "request") return undefined;
  if (version !== undefined) return undefined;
  if (typeof tokens !== "number" || !Number.isFinite(tokens) || tokens < 0 || !Number.isInteger(tokens)) return undefined;
  // A committed request always spans a positive dispatch-to-end duration;
  // a zero span carries no rate and is not a summable figure.
  if (typeof durationMs !== "number" || !Number.isFinite(durationMs) || !(durationMs > 0)) return undefined;
  if (typeof samples !== "number" || !Number.isFinite(samples) || samples <= 0 || !Number.isInteger(samples)) return undefined;
  return { tokens, durationMs, samples, basis: "request" };
}
/**
 * Additive fold of canonical per-run generation throughput totals over one
 * session or one chain. A missing side is the identity (absent stays absent
 * unless a side carries a validated figure); a real provider zero survives.
 * Malformed totals — negative, non-finite, fractional-count, or zero-sample —
 * are dropped rather than inventing a figure: partial totals are not a
 * measurement.
 *
 * Only unversioned `basis: "request"` samples join the fold. Legacy totals on
 * any other basis — `stream`, `client-estimate`, unmarked — and versioned
 * totals, are retained wherever they were stored, but they are never mixed
 * into a full-request rate: without a reliable request span the figure is
 * simply absent.
 */
export function addThroughputTotals(
  total: GenerationThroughputTotals | undefined,
  next: GenerationThroughputTotals | undefined,
): GenerationThroughputTotals | undefined {
  const left = parseGenerationThroughputTotals(total);
  const right = parseGenerationThroughputTotals(next);
  if (!left) return right;
  if (!right) return left;
  return {
    tokens: left.tokens + right.tokens,
    durationMs: left.durationMs + right.durationMs,
    samples: left.samples + right.samples,
    basis: "request",
  };
}
