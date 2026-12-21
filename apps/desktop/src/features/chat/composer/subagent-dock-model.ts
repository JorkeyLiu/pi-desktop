import type { MessageUsage, UiMessage } from "@pi-desktop/shared";
import {
  assistantTurnTools,
  type AssistantActivityItem,
  type TranscriptEntry,
} from "../../../lib/assistant-turns";
import { collectLiveDelegationEntries } from "../../../lib/live-delegation-entries";
import {
  subagentTranscriptIndex,
  type SubagentTranscriptIndex,
} from "../../../lib/subagent-index";
import {
  collectDelegationStatuses,
  collectDelegationTimings,
  delegationIsCreating,
  isDelegationActivityItem,
  subagentOutcome,
  type SubagentOutcome,
  type SubagentTiming,
} from "../../../lib/subagent-topology";
import { toolResultPayload } from "../../../lib/tool-presentation";

/**
 * One child agent that is still running somewhere in the open session.
 *
 * `delegationId` is absent only while the delegate runtime is still spawning:
 * a `Task` call returns its handle at its own `tool_end` (ADR 0089), so before
 * that result lands there is no id to stop or to open a chain tab for.
 */
export type DockSubagent = {
  /** Stable row identity while the handle is missing: the call's own id. */
  key: string;
  delegationId?: string;
  /** Original `Task` description of the chain, else the role that runs it. */
  title: string;
  role: string;
  creating: boolean;
  /**
   * The spawning delegation this row was delegated by, resolved to that
   * chain's latest segment id. Absent for a root delegation (spawned by the
   * session's own agent) and while a creating row has no handle yet.
   */
  parentDelegationId?: string;
  /** Hierarchy depth: 0 for a root delegation, 1 for its children, and so on. */
  depth: number;
  /**
   * `active` rows are still running themselves. `ancestor` rows have settled
   * (or are still creating) and are retained only because a descendant is
   * active, so the path to the running work stays readable.
   */
  kind: "active" | "ancestor";
  /** The row's own outcome, stated for a retained ancestor. */
  outcome?: string;
  /** Own completion time for a settled ancestor, so its duration stops ticking. */
  completedAt?: number;
  /** Number of active descendants below this row (itself excluded). */
  activeDescendantCount: number;
  /** `startedAt` from the runtime, or the call's timestamp while creating. */
  startedAt?: number;
  /**
   * The child's own execution counters, as the runtime last reported them.
   *
   * Absent when nothing has been reported yet — a still-spawning child, or a
   * run that has produced no result, no lifecycle roster row, and no child
   * usage so far. The row then keeps the same four labelled placeholders every
   * other row holds (`Turns — · Tool calls — · Context — · Spent —`) rather
   * than a zero the runtime never sent.
   */
  metrics?: DockSubagentMetrics;
};

/**
 * Progress the runtime itself reported for one running child.
 *
 * `turns` and `toolCalls` are the child's own counters, `contextTokens` the
 * occupancy of the child's own window, and `usage` its own cumulative billed
 * spend — never the parent's context and never a figure read off the parent
 * transcript. Provenance is the shared chain aggregation
 * (`aggregateChainMetricsFromMessages`), so the dock and the chain panel cannot
 * disagree: Task snapshots first, lifecycle roster rows second, the child's own
 * reported usage last.
 */
export type DockSubagentMetrics = {
  /** Turns the runtime reported; absent when it never reported any. */
  turns?: number;
  /** Tool calls the runtime reported; absent when it never reported any. */
  toolCalls?: number;
  contextTokens?: number;
  /** True when the occupancy is an estimate rather than a runtime report. */
  contextEstimated?: boolean;
  /** The child's own cumulative spend, reported through the same chain. */
  usage?: MessageUsage;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringField(record: Record<string, unknown> | null, key: string): string {
  const value = record?.[key];
  return typeof value === "string" ? value.trim() : "";
}

function timestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** A `Task` call's own timestamp, the only start a creating row can report. */
function callStartedAt(message: UiMessage): number | undefined {
  if (!message.createdAt) return undefined;
  const parsed = Date.parse(message.createdAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Every child agent still running in this session's live turns.
 *
 * The dock is a second *reader* of the transcript, never a second authority:
 * the caller hands it the same chat projection (`getTranscriptProjection`) and
 * the same running flag the transcript uses, so the live set is
 * `collectLiveDelegationEntries` — the bounded trace that starts at the tail
 * and stops at the last user message. A delegation whose parent turn is no
 * longer live is reconstructed exactly as the transcript reconstructs it
 * (`collectDelegationStatuses` with `turnLive: false` turns every leftover
 * `running` into `aborted`), and an `aborted` node is not running, so it is not
 * an active row: completed, stopped, failed, timed-out, interrupted and
 * runtime-restart leftovers never clutter the dock as active rows. The one
 * exception is hierarchy: a settled ancestor whose descendant is still
 * active is retained as an `ancestor` row (below) so the running leaf keeps
 * its place in the tree; summary counts include active rows only.
 *
 * Consequence worth keeping: entries outside the live set are skipped instead
 * of computed. That is the same answer — a non-live entry can only produce
 * settled outcomes — and it keeps a long transcript from being re-walked on
 * every streamed token.
 *
 * Rows are deduplicated per resume chain, so a `Task(resume …)` continuation
 * replaces the earlier run of the same work instead of adding a second row,
 * and the row keeps the chain's original description as its title.
 *
 * Each row also carries the child's own reported counters, read from the same
 * chain aggregation the chain panel uses. They are asked for only on the live
 * rows the dock actually shows, so the added work is bounded by the running
 * set rather than the transcript length.
 */
export function collectDockSubagents({
  messages,
  history,
  tail,
  running,
  executingDelegationIds,
  index: providedIndex,
}: {
  /** Full session messages: titles resolve across a whole resume chain. */
  messages: readonly UiMessage[];
  history: readonly TranscriptEntry[];
  tail: TranscriptEntry | undefined;
  running: boolean;
  /**
   * Live-truth delegation ids from the runtime status restored on open
   * (ADR 0353). When present, a user-origin row reading `running` whose
   * delegation the owning process is not executing is a stale marker
   * from a dead process, not a live run. Absent (legacy/native status)
   * keeps snapshot behavior.
   */
  executingDelegationIds?: ReadonlySet<string>;
  /** A caller-held analysis of the same messages; built here when absent. */
  index?: SubagentTranscriptIndex;
}): DockSubagent[] {
  const index = providedIndex ?? subagentTranscriptIndex(messages);
  // The session running flag gates parent-turn delegations only: a
  // user-origin continuation runs while the parent stays idle (it never
  // awakens the parent), so its absence must not hide rows the user started.
  const live = running ? collectLiveDelegationEntries(history, tail, true) : new Map<string, true>();
  if (!running && index.userOriginRows.size === 0) return [];
  const entries = tail ? [...history, tail] : [...history];
  type Candidate = DockSubagent & { outcome: string };
  const candidates = new Map<string, Candidate>();
  const byDelegation = new Map<string, Candidate>();
  const consider = (message: UiMessage, statuses: ReadonlyMap<string, SubagentOutcome>, timings: ReadonlyMap<string, SubagentTiming>) => {
    const payload = asRecord(toolResultPayload(message));
    const delegationId = typeof payload?.delegationId === "string" ? payload.delegationId.trim() : "";
    if (delegationId && index.latestDelegationId(delegationId) !== delegationId) return;
    const outcome = subagentOutcome(message, statuses);
    // Stale-marker prune (ADR 0353): a user-origin row can outlive its
    // process with status `running` persisted and no settlement ever
    // written. When the owning process's live-truth set is known and
    // does not name this delegation, the marker is dead, not running —
    // skip it instead of synthesizing an outcome. Parent-turn rows keep
    // the live-set reconstruction above; settled snapshots never reach
    // this branch because their outcome is not `running`.
    if (
      executingDelegationIds !== undefined &&
      delegationId &&
      index.userOriginRows.has(message.id) &&
      outcome === "running" &&
      !executingDelegationIds.has(delegationId)
    ) {
      return;
    }
    const key = delegationId ? `delegation:${delegationId}` : `call:${message.toolCallId || message.id}`;
    if (candidates.has(key)) return;
    const role = stringField(payload, "agent") || stringField(asRecord(message.toolArgs), "agent");
    const timing = delegationId ? timings.get(delegationId) : undefined;
    const startedAt = timing?.startedAt ?? timestamp(payload?.startedAt) ?? callStartedAt(message);
    const completedAt = timing?.completedAt ?? timestamp(payload?.completedAt);
    const metrics = delegationId ? dockSubagentMetrics(index, delegationId) : undefined;
    const parentRaw = typeof payload?.parentDelegationId === "string" ? payload.parentDelegationId.trim() : "";
    const parentDelegationId = parentRaw && delegationId ? index.latestDelegationId(parentRaw) : "";
    const candidate: Candidate = {
      key,
      ...(delegationId ? { delegationId } : {}),
      title: (delegationId ? index.title(delegationId) : "") || role,
      role,
      creating: delegationIsCreating(message),
      ...(parentDelegationId ? { parentDelegationId } : {}),
      depth: 0,
      kind: outcome === "running" ? "active" : "ancestor",
      outcome,
      ...(completedAt !== undefined ? { completedAt } : {}),
      activeDescendantCount: 0,
      ...(startedAt !== undefined ? { startedAt } : {}),
      ...(metrics ? { metrics } : {}),
    };
    candidates.set(key, candidate);
    if (delegationId) byDelegation.set(delegationId, candidate);
  };
  const noStatuses = new Map<string, never>();
  const noTimings = new Map<string, never>();
  const isUserRow = (message: UiMessage) => index.userOriginRows.has(message.id);
  for (const entry of entries) {
    if (entry.kind !== "assistant-turn") continue;
    const turnLive = live.has(entry.id);
    const items: AssistantActivityItem[] = assistantTurnTools(entry).map((message) => ({ kind: "tool" as const, message }));
    // Parent-turn rows use the live set (turnLive reconstruction bounds a
    // settled parent's leftovers); user-origin rows are considered in every
    // turn, snapshot-authoritative — the same exemption the topology's
    // status reconstruction already gives them — except that a known
    // live-truth set prunes a `running` marker its process no longer
    // executes (see `consider`).
    const statuses = turnLive ? collectDelegationStatuses(items, { turnLive: true }) : undefined;
    const timings = turnLive ? collectDelegationTimings(items) : noTimings;
    for (const item of items) {
      if (!isDelegationActivityItem(item)) continue;
      if (!turnLive && !isUserRow(item.message)) continue;
      consider(item.message, statuses ?? noStatuses, timings);
    }
  }
  // User-origin rows the projection never groups into a turn (hidden markers
  // outside any visible turn): consider them from the raw messages so a
  // continuation stays listed whatever later turns the parent runs.
  for (const message of messages) {
    if (!isUserRow(message)) continue;
    consider(message, noStatuses, noTimings);
  }
  // Ancestor backfill: a user-origin leaf's ancestor rows may sit in turns
  // the live set no longer covers. Synthesize them from the chain index
  // (title/agent/parentage resolve across the whole transcript) so the
  // running leaf keeps its ancestry. Outcome/duration stay unsettled-worded:
  // the index carries no settlement facts, and the row only retains path
  // context while a descendant runs.
  const synthesizeAncestors = () => {
    for (const candidate of [...candidates.values()]) {
      if (!candidate.parentDelegationId) continue;
      const parentId = candidate.parentDelegationId;
      if (byDelegation.has(parentId)) continue;
      const parentTitle = index.title(parentId);
      const parentRole = index.agents.get(parentId) ?? "";
      const synthesized: Candidate = {
        key: `delegation:${parentId}`,
        delegationId: parentId,
        title: parentTitle || parentRole,
        role: parentRole,
        creating: false,
        depth: 0,
        kind: "ancestor",
        outcome: "completed",
        activeDescendantCount: 0,
      };
      candidates.set(synthesized.key, synthesized);
      byDelegation.set(parentId, synthesized);
    }
  };
  synthesizeAncestors();
  const active = [...candidates.values()].filter((c) => c.outcome === "running");
  if (active.length === 0) return [];
  const resolveParent = (c: Candidate): Candidate | undefined => {
    if (!c.parentDelegationId) return undefined;
    return byDelegation.get(c.parentDelegationId) ?? byDelegation.get(index.latestDelegationId(c.parentDelegationId));
  };
  const retained = new Set<Candidate>(active);
  for (const start of active) {
    let cursor: Candidate | undefined = resolveParent(start);
    const seen = new Set<Candidate>();
    while (cursor && !seen.has(cursor)) { seen.add(cursor); retained.add(cursor); cursor = resolveParent(cursor); }
  }
  for (const c of retained) {
    let count = 0;
    for (const a of active) {
      if (a === c) continue;
      let cursor: Candidate | undefined = resolveParent(a);
      const seen = new Set<Candidate>();
      while (cursor && !seen.has(cursor)) { if (cursor === c) { count += 1; break; } seen.add(cursor); cursor = resolveParent(cursor); }
    }
    c.activeDescendantCount = count;
    let depth = 0;
    let cursor: Candidate | undefined = resolveParent(c);
    const seenDepth = new Set<Candidate>([c]);
    while (cursor && !seenDepth.has(cursor)) { depth += 1; seenDepth.add(cursor); cursor = resolveParent(cursor); }
    c.depth = depth;
  }
  return [...candidates.values()].filter((c) => retained.has(c)).map((c) => ({ ...c, ...(c.kind === "active" ? { outcome: undefined } : {}) }));
}

export function dockChildrenOf(rows: readonly DockSubagent[], delegationId: string): DockSubagent[] {
  const target = delegationId.trim();
  return target ? rows.filter((row) => row.parentDelegationId === target) : [];
}

export function dockActiveCount(rows: readonly DockSubagent[]): number {
  return rows.filter((row) => row.kind === "active").length;
}

export function dockSummaryCount(rows: readonly DockSubagent[]): number {
  return dockActiveCount(rows);
}

/**
 * The child's own reported counters for one live run, or `undefined` when the
 * runtime has not reported any yet.
 *
 * Read through the conversation's chain fold rather than off the parent
 * transcript: a `Task` snapshot, a `TaskWait`/`TaskList` roster row, or the
 * child's own provider usage under its call id. Nothing here can see the
 * parent's context, and a creating row — no delegation id, no reports — gets
 * no numbers instead of an invented zero. The cost is bounded by the live row
 * set, which is the only set the dock ever asks about: the chain itself was
 * resolved once for the whole transcript.
 */
function dockSubagentMetrics(
  index: SubagentTranscriptIndex,
  delegationId: string,
): DockSubagentMetrics | undefined {
  const chain = index.metrics(delegationId);
  if (!chain) return undefined;
  return {
    // A counter the chain never reported stays absent, so the row renders the
    // labelled dash rather than an invented zero.
    ...(chain.turns !== undefined ? { turns: chain.turns } : {}),
    ...(chain.toolCalls !== undefined ? { toolCalls: chain.toolCalls } : {}),
    ...(chain.contextTokens !== undefined
      ? { contextTokens: chain.contextTokens }
      : {}),
    ...(chain.contextEstimated ? { contextEstimated: true } : {}),
    ...(chain.usage ? { usage: chain.usage } : {}),
  };
}
/**
 * How long a row has been running, from its own start. Live elapsed is UI only.
 * A retained settled ancestor stops at its own completion time instead of
 * ticking to now; a missing start reports none.
 */
export function dockSubagentDuration(
  agent: DockSubagent,
  now: number,
): number | undefined {
  if (agent.startedAt === undefined) return undefined;
  const end = agent.kind === "ancestor" && agent.completedAt !== undefined ? agent.completedAt : now;
  return Math.max(0, end - agent.startedAt);
}
