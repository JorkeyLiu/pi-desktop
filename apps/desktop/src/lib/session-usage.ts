import type { MessageUsage, UiMessage, UsageOperation } from "@pi-desktop/shared";

/**
 * The current main session's own provider usage, folded in one linear pass.
 *
 * Every own (non-child) usage-bearing row joins through one batch builder
 * that mirrors the shared `addUsage` aggregation semantics — physical
 * operations union by `operationId` (a late partial snapshot never replaces
 * a complete report), an aggregate's unattributed remainder stays additive,
 * unattributed legacy rows sum — but accumulates into maps instead of
 * re-walking the running total per row, so folding n rows is O(n) rather
 * than the O(n²) of repeated `addUsage` calls. Legacy rows additionally
 * dedup by row identity: the same message replayed across an earlier page
 * and the live window counts once, while distinct legacy rows still sum.
 *
 * Alongside the session total this selects the latest usage-bearing turn
 * under the transcript projection's own boundary rule (`buildTranscriptEntries`
 * in `assistant-turns.ts`): a non-nested user/system row ends the turn, and a
 * compaction divider ends it too. The turn figure is the same fold restricted
 * to that segment, so a multi-request tool loop reports its whole turn rather
 * than its final request alone. A trailing turn with no measured usage never
 * replaces the last measured one.
 *
 * `startsWithBoundary` records whether the selection's first row began a new
 * turn segment; `mergeSessionUsageSelections` uses it to join an earlier
 * page's tail segment with the live window's head segment when one turn
 * spans the history boundary. Absent figures mean no own row carried usage —
 * never an invented zero.
 */
export type SessionUsageSelection = {
  sessionUsage?: MessageUsage;
  latestTurnUsage?: MessageUsage;
  /** True when the selection's first row opened a fresh turn segment. */
  startsWithBoundary: boolean;
};

export type SessionUsageRow = Pick<
  UiMessage,
  | "id"
  | "role"
  | "status"
  | "usage"
  | "parentToolCallId"
  | "nestedParentToolCallId"
>;

function isNestedRow(message: SessionUsageRow): boolean {
  return Boolean(message.parentToolCallId) || Boolean(message.nestedParentToolCallId);
}

type UsageBuilder = {
  operations: Map<string, UsageOperation>;
  legacyByRow: Map<string, MessageUsage>;
  legacyRows: MessageUsage[];
  remainders: MessageUsage[];
  seenRowIds: Set<string>;
};

function newBuilder(): UsageBuilder {
  return {
    operations: new Map(),
    legacyByRow: new Map(),
    legacyRows: [],
    remainders: [],
    seenRowIds: new Set(),
  };
}

const tokenKeys = [
  "inputTokens",
  "outputTokens",
  "cacheReadTokens",
  "cacheWriteTokens",
  "reasoningTokens",
  "totalTokens",
] as const;
const costKeys = ["input", "output", "cacheRead", "cacheWrite", "total"] as const;

function hasKnownCost(value: MessageUsage): boolean {
  return (
    value.costStatus !== "unknown" &&
    !!value.cost &&
    costKeys.every((key) => Number.isFinite(value.cost![key]) && value.cost![key] >= 0)
  );
}

function sumCounts(values: readonly MessageUsage[]): MessageUsage {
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

/** An aggregate's unattributed remainder: totals beyond its own ledger. */
function unattributedRemainder(usage: MessageUsage, records: readonly UsageOperation[]): MessageUsage | undefined {
  if (!records.length) return usage;
  if (usage.aggregation !== "aggregate") return undefined;
  const attributed = sumCounts(records);
  const remaining = sumCounts([usage]);
  for (const key of tokenKeys) {
    if (remaining[key] !== undefined) remaining[key] = Math.max(0, remaining[key] - (attributed[key] ?? 0));
  }
  return tokenKeys.some((key) => (remaining[key] ?? 0) > 0) ? remaining : undefined;
}

function offerOperation(builder: UsageBuilder, record: UsageOperation): void {
  const previous = builder.operations.get(record.operationId);
  // A late partial snapshot must not replace an already-complete report
  // (the shared aggregation's rule, kept identical here).
  if (
    !previous ||
    record.totalTokens > previous.totalTokens ||
    (record.totalTokens === previous.totalTokens &&
      (!hasKnownCost(previous) ||
        (hasKnownCost(record) && record.costStatus === "reported")))
  ) {
    builder.operations.set(record.operationId, record);
  }
}

/** Ingest one usage figure, mirroring `addUsage` over its atomic records. */
function ingestUsage(
  builder: UsageBuilder,
  usage: MessageUsage,
  legacyRowId?: string,
  dedupLegacyRow = false,
): void {
  const records = atomicRecords(usage);
  for (const record of records) offerOperation(builder, record);
  const remainder = unattributedRemainder(usage, records);
  if (remainder === undefined) return;
  if (dedupLegacyRow && legacyRowId !== undefined) {
    // A replayed row (same message id across page + live window) counts
    // once; a second figure for the row keeps the larger report.
    const previous = builder.legacyByRow.get(legacyRowId);
    if (!previous || remainder.totalTokens > previous.totalTokens) {
      builder.legacyByRow.set(legacyRowId, remainder);
    }
    return;
  }
  builder.remainders.push(remainder);
}

/** Ingest an already-folded figure (a prior selection's totals). */
function ingestFigure(builder: UsageBuilder, figure: MessageUsage | undefined): void {
  if (!figure) return;
  const records = atomicRecords(figure);
  for (const record of records) offerOperation(builder, record);
  const remainder = unattributedRemainder(figure, records);
  if (remainder !== undefined) builder.remainders.push(remainder);
}

function buildUsage(builder: UsageBuilder): MessageUsage | undefined {
  const values: MessageUsage[] = [
    ...builder.legacyByRow.values(),
    ...builder.legacyRows,
    ...builder.remainders,
    ...builder.operations.values(),
  ];
  if (!values.length) return undefined;
  const counts = sumCounts(values);
  const hasCostMetadata = values.some((value) => value.cost || value.costStatus);
  return {
    ...counts,
    ...(hasCostMetadata
      ? (() => {
          // Incomplete totals are unknown, not a misleading partial dollar
          // amount (the shared aggregation's rule).
          if (values.some((value) => !hasKnownCost(value))) return { costStatus: "unknown" as const };
          const cost: MessageUsage["cost"] = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
          for (const value of values) {
            for (const key of costKeys) cost![key] += value.cost![key];
          }
          if (costKeys.some((key) => !Number.isFinite(cost![key]))) return { costStatus: "unknown" as const };
          return {
            cost: cost!,
            costStatus: values.every((value) => value.costStatus === "reported") ? "reported" as const : "estimated" as const,
          };
        })()
      : {}),
    ...(builder.operations.size
      ? { aggregation: "aggregate" as const, operations: [...builder.operations.values()] }
      : {}),
  };
}

/** Fold own rows' usage through the batch aggregation; absent when none. */
export function foldUsageRows(
  messages: readonly SessionUsageRow[],
): MessageUsage | undefined {
  const builder = newBuilder();
  for (const message of messages) {
    if (!message || !message.usage || isNestedRow(message)) continue;
    if (builder.seenRowIds.has(message.id)) continue;
    builder.seenRowIds.add(message.id);
    ingestUsage(builder, message.usage, message.id, true);
  }
  return buildUsage(builder);
}

/**
 * Session total plus latest measured turn from one chronological pass.
 * `dividerAfterIds` names compaction-divider anchor rows: like a user row,
 * a divider closes the current turn segment.
 */
export function selectSessionUsage(
  messages: readonly SessionUsageRow[],
  dividerAfterIds?: ReadonlySet<string>,
): SessionUsageSelection {
  const session = newBuilder();
  let segment = newBuilder();
  let latestTurn: UsageBuilder | undefined;
  let startsWithBoundary = false;
  let firstRowSeen = false;
  for (const message of messages) {
    if (!message) continue;
    const nested = isNestedRow(message);
    const boundary = !nested && (message.role === "user" || message.role === "system");
    if (!firstRowSeen) {
      firstRowSeen = true;
      startsWithBoundary = boundary;
    }
    if (boundary) segment = newBuilder();
    if (!nested && message.usage && !session.seenRowIds.has(message.id)) {
      session.seenRowIds.add(message.id);
      ingestUsage(session, message.usage, message.id, true);
      ingestUsage(segment, message.usage, message.id, true);
      latestTurn = segment;
    }
    if (!nested && dividerAfterIds?.has(message.id)) segment = newBuilder();
  }
  return {
    sessionUsage: buildUsage(session),
    latestTurnUsage: latestTurn ? buildUsage(latestTurn) : undefined,
    startsWithBoundary,
  };
}

/**
 * Join two chronologically adjacent selections (earlier page(s), then the
 * live window). Session figures re-union by operation identity. The latest
 * turn joins across the seam when the later selection opens mid-turn
 * (`startsWithBoundary` false): its head segment continues the earlier
 * selection's tail segment, which is exactly the earlier latest turn —
 * unless the later window carries no measured turn of its own, in which
 * case the earlier turn stands.
 */
export function mergeSessionUsageSelections(
  earlier: SessionUsageSelection | undefined,
  later: SessionUsageSelection | undefined,
): SessionUsageSelection {
  if (!earlier) return later ?? { startsWithBoundary: true };
  if (!later) return earlier;
  const session = newBuilder();
  ingestFigure(session, earlier.sessionUsage);
  ingestFigure(session, later.sessionUsage);
  let latestTurnUsage: MessageUsage | undefined;
  if (later.latestTurnUsage) {
    if (!later.startsWithBoundary && earlier.latestTurnUsage) {
      const segment = newBuilder();
      ingestFigure(segment, earlier.latestTurnUsage);
      ingestFigure(segment, later.latestTurnUsage);
      latestTurnUsage = buildUsage(segment);
    } else {
      latestTurnUsage = later.latestTurnUsage;
    }
  } else {
    latestTurnUsage = earlier.latestTurnUsage;
  }
  return {
    sessionUsage: buildUsage(session),
    latestTurnUsage,
    startsWithBoundary: earlier.startsWithBoundary,
  };
}
