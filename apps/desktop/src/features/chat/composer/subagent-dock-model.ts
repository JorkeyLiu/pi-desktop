import type { MessageUsage, UiMessage } from "@pi-desktop/shared";
import {
  assistantTurnTools,
  type AssistantActivityItem,
  type TranscriptEntry,
} from "../../../lib/assistant-turns";
import { collectLiveDelegationEntries } from "../../../lib/live-delegation-entries";
import type { SnapshotSequence } from "../../../lib/snapshot-collections";
import {
  subagentTranscriptIndex,
  type SubagentTranscriptIndex,
} from "../../../lib/subagent-index";
import {
  collectDelegationStatuses,
  collectDelegationTimings,
  collectExplicitTerminalOutcomes,
  delegationIsCreating,
  isDelegationActivityItem,
  subagentOutcome,
  type SubagentOutcome,
  type SubagentTiming,
} from "../../../lib/subagent-topology";
import { toolResultPayload } from "../../../lib/tool-presentation";
import {
  delegationIsExecuting,
  resolveDelegationOutcome,
} from "../../../lib/subagent-execution-view";
import { subagentMetricsEqual } from "../../../lib/subagent-metrics-values";
import { delegateRecordedAgentName } from "../../../lib/subagent-task-call";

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

/**
 * Lifecycle-derived facts keyed by the canonical transcript index
 * object. Published indexes are immutable — reuse returns the same
 * index object and any relevant change (including an appended
 * lifecycle row) publishes a new one with a new `lifecycleRows` array —
 * so keying by index identity is safe across incremental updates: a
 * lifecycle transition arrives with a new index and rebuilds here,
 * while streamed tokens over the same index reuse one derivation
 * instead of re-scanning lifecycle rows per token. The WeakMap lets
 * superseded indexes (and their facts) be collected with the entry.
 */
const lifecycleFactsByIndex = new WeakMap<
  SubagentTranscriptIndex,
  {
    explicit: ReadonlyMap<string, SubagentOutcome>;
    items: AssistantActivityItem[];
  }
>();

function lifecycleFacts(index: SubagentTranscriptIndex): {
  explicit: ReadonlyMap<string, SubagentOutcome>;
  items: AssistantActivityItem[];
} {
  let facts = lifecycleFactsByIndex.get(index);
  if (!facts) {
    const items: AssistantActivityItem[] = (index.lifecycleRows ?? []).map(
      (message) => ({ kind: "tool" as const, message }),
    );
    facts = { explicit: collectExplicitTerminalOutcomes(items), items };
    lifecycleFactsByIndex.set(index, facts);
  }
  return facts;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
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
 * The returned rows read as one continuous tree derived from each row's own
 * `parentDelegationId` chain: a parent is immediately followed by its
 * subtree, while roots and siblings keep their relative candidate order in
 * which they were first seen. Depth, counts and row identities are computed
 * from that same chain before the ordering, so reordering changes only the
 * sequence — never the summary count, the branch counts, or which delegation
 * a row opens or stops.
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
  history: SnapshotSequence<TranscriptEntry>;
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
  if (
    !running &&
    index.userOriginRows.size === 0 &&
    !(executingDelegationIds?.size)
  ) {
    return [];
  }
  // No entries copy: the turn walk below indexes history and appends the
  // tail in place, so a streamed snapshot stays copy-free.
  type Candidate = DockSubagent & { outcome: string };
  const candidates = new Map<string, Candidate>();
  const byDelegation = new Map<string, Candidate>();
  // Explicit recorded terminals from lifecycle rows come from the
  // index-keyed cache above (derived once per canonical index, not per
  // streaming token). The candidate's own Task payload outranks
  // lifecycle facts, mirroring the topology collection.
  const explicitTerminalFor = (
    message: UiMessage,
    delegationId: string,
  ): SubagentOutcome | undefined => {
    const own = collectExplicitTerminalOutcomes([
      { kind: "tool" as const, message },
    ]).get(delegationId);
    return own ?? lifecycleFacts(index).explicit.get(delegationId);
  };
  const consider = (message: UiMessage, statuses: ReadonlyMap<string, SubagentOutcome>, timings: ReadonlyMap<string, SubagentTiming>) => {
    const payload = asRecord(toolResultPayload(message));
    const delegationId = typeof payload?.delegationId === "string" ? payload.delegationId.trim() : "";
    if (delegationId && index.latestDelegationId(delegationId) !== delegationId) return;
    // One derived execution view (see subagent-execution-view), one
    // precedence rule: an explicit recorded terminal status for this
    // dispatch id (its own Task payload, else a lifecycle row) outranks
    // executing membership; a known executing set then demotes a stale
    // persisted `running` marker and forces `running` for a delegation
    // the runtime names, including one whose snapshot only reads
    // settled by inference. The demoted row stays a candidate so it can
    // be retained as a true-outcome ancestor of a still-running
    // descendant; with no active descendant it drops out below. Unknown
    // authority (undefined) preserves the snapshot reconstruction.
    const outcome = resolveDelegationOutcome(
      subagentOutcome(message, statuses),
      delegationId,
      executingDelegationIds,
      delegationId ? explicitTerminalFor(message, delegationId) : undefined,
    );
    const key = delegationId ? `delegation:${delegationId}` : `call:${message.toolCallId || message.id}`;
    if (candidates.has(key)) return;
    const role =
      (delegationId ? index.agents.get(delegationId) : undefined) ||
      delegateRecordedAgentName(
        message,
        message.toolCallId ? index.executedAgentByCallId?.get(message.toolCallId) : undefined,
      );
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
  for (let entryIndex = 0; entryIndex <= history.length; entryIndex += 1) {
    const entry = entryIndex === history.length ? tail : history.at(entryIndex);
    if (!entry || entry.kind !== "assistant-turn") continue;
    const turnLive = live.has(entry.id);
    // Settled turns are only considered for user-origin/executing rows,
    // which the index passes below already cover; when the index can name
    // them, a settled turn needs no tool walk at all.
    if (!turnLive && index.taskRowsByDelegationId) continue;
    const items: AssistantActivityItem[] = assistantTurnTools(entry).map((message) => ({ kind: "tool" as const, message }));
    // Parent-turn rows use the live set (turnLive reconstruction bounds a
    // settled parent's leftovers); user-origin rows are considered in every
    // turn, snapshot-authoritative — the same exemption the topology's
    // status reconstruction already gives them — except that a known
    // live-truth set prunes a `running` marker its process no longer
    // executes (see `consider`). The status/timing derivation runs only
    // for a live turn that actually carries a delegation item; every other
    // turn's rows can only be settled candidates the pruning below drops.
    const hasDelegation = items.some(isDelegationActivityItem);
    const statuses =
      turnLive && hasDelegation ? collectDelegationStatuses(items, { turnLive: true }) : undefined;
    const timings = turnLive && hasDelegation ? collectDelegationTimings(items) : noTimings;
    for (const item of items) {
      if (!isDelegationActivityItem(item)) continue;
      if (!turnLive && !isUserRow(item.message)) {
        // A runtime-executing delegation is considered in every turn: an
        // independently resumed leaf stays listed while its parent turn
        // is long settled, marker provenance aside.
        const rowId = asRecord(toolResultPayload(item.message))?.delegationId;
        if (
          typeof rowId !== "string" ||
          !delegationIsExecuting(rowId, executingDelegationIds)
        ) {
          continue;
        }
      }
      consider(item.message, statuses ?? noStatuses, timings);
    }
  }
  // User-origin rows the projection never groups into a turn (hidden markers
  // outside any visible turn): consider them from the index's own row list
  // so a continuation stays listed whatever later turns the parent runs.
  // The index already resolved exactly these rows when it was built.
  for (const message of index.userOriginMessages ?? []) {
    consider(message, noStatuses, noTimings);
  }
  // Runtime-executing delegations the projection never showed: read their
  // own accepted rows from the index's per-delegation lists. Only ids the
  // runtime names executing are read, so the cost stays bounded by the
  // running set rather than the transcript.
  if (executingDelegationIds?.size) {
    for (const [rowId, rows] of index.taskRowsByDelegationId ?? []) {
      if (!delegationIsExecuting(rowId, executingDelegationIds)) continue;
      for (const message of rows) consider(message, noStatuses, noTimings);
    }
  }
  // Ancestor backfill: a user-origin leaf's ancestor rows may sit in turns
  // the live set no longer covers. Synthesize them from the chain index
  // (title/agent/parentage resolve across the whole transcript) so the
  // running leaf keeps its ancestry. Outcome/duration stay unsettled-worded:
  // the index carries no settlement facts, and the row only retains path
  // context while a descendant runs.
  const synthesizeAncestors = () => {
    // Ancestor facts come from the ancestor's own Task row and lifecycle
    // Ancestor rows worth synthesizing: every candidate that carries a
    // parent not already in the delegation map. With none (the common
    // settled-or-absent dock, and every leaf already whole in the live
    // turns) there is nothing to backfill, and no derivation runs at all.
    const missing = new Set<string>();
    for (const candidate of candidates.values()) {
      if (candidate.parentDelegationId && !byDelegation.has(candidate.parentDelegationId)) {
        missing.add(candidate.parentDelegationId);
      }
    }
    if (missing.size === 0) return;
    // One payload pass over the related rows only: the missing ancestors'
    // own accepted `Task` rows from the index, plus every lifecycle row
    // (they carry the statuses/timings for those ids, and there is no
    // per-delegation lifecycle index to narrower it further). Every other
    // tool row in the transcript is skipped without reading its payload:
    // its status/timing cannot change an ancestor being synthesized here.
    // `resolveAncestor` below grows `missing` with each synthesized row's
    // own parent, and the loop re-derives that one row from its own
    // payload instead of another pass.
    const lifecycleItems = lifecycleFacts(index).items;
    const ancestorItems = (ids: ReadonlySet<string>): AssistantActivityItem[] => {
      const items = lifecycleItems.filter((item) => {
        const payload = asRecord(toolResultPayload(item.message));
        const lists = [payload?.delegations, payload?.stopped];
        return lists.some(
          (list) =>
            Array.isArray(list) &&
            list.some((entry) => {
              const id = asRecord(entry)?.delegationId;
              return typeof id === "string" && ids.has(id);
            }),
        );
      });
      for (const id of ids) {
        for (const message of index.taskRowsByDelegationId?.get(id) ?? []) {
          items.push({ kind: "tool" as const, message });
        }
      }
      return items;
    };
    const ancestorStatuses = (
      ids: ReadonlySet<string>,
      items?: AssistantActivityItem[],
    ) => collectDelegationStatuses(items ?? ancestorItems(ids), { turnLive: false });
    const ancestorTimings = (
      ids: ReadonlySet<string>,
      items?: AssistantActivityItem[],
    ) => collectDelegationTimings(items ?? ancestorItems(ids));
    // The ancestor's own latest row, from the index's per-delegation list:
    // the old walk kept the last matching tool row in session order, which
    // is this list's tail when its rows are all the accepted segments.
    const latestAncestorMessage = (id: string): UiMessage | undefined => {
      const rows = index.taskRowsByDelegationId?.get(id);
      return rows?.[rows.length - 1];
    };
    // statuses over the whole transcript — never an invented outcome. A
    // cancelled/failed/stopped ancestor keeps that outcome; only a row
    // with no settlement fact at all falls back to the topology's
    // reconstruction. The walk repeats so a synthesized parent's own
    // parent chain (the full breadcrumb) synthesizes too.
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (const parentId of [...missing]) {
        if (byDelegation.has(parentId)) {
          missing.delete(parentId);
          continue;
        }
        const parentMessage = latestAncestorMessage(parentId);
        if (!parentMessage) continue;
        const parentPayload = asRecord(toolResultPayload(parentMessage));
        // Same precedence as every other surface: the ancestor's own
        // explicit recorded terminal (Task payload outranking lifecycle,
        // both in `ancestorItems`) wins over a transiently naming
        // authority; a merely reconstructed outcome does not.
        // One related-items derivation serves statuses, explicit
        // provenance and timings for this ancestor.
        const parentItems = ancestorItems(new Set([parentId]));
        const parentOutcome = resolveDelegationOutcome(
          subagentOutcome(parentMessage, ancestorStatuses(new Set([parentId]), parentItems)),
          parentId,
          executingDelegationIds,
          collectExplicitTerminalOutcomes(parentItems).get(parentId),
        );
        const parentRaw =
          typeof parentPayload?.parentDelegationId === "string"
            ? parentPayload.parentDelegationId.trim()
            : "";
        const grandParentId =
          parentRaw && parentRaw !== parentId
            ? index.latestDelegationId(parentRaw)
            : "";
        const timing = ancestorTimings(new Set([parentId]), parentItems).get(parentId);
        const synthesized: Candidate = {
          key: `delegation:${parentId}`,
          delegationId: parentId,
          title:
            index.title(parentId) ||
            delegateRecordedAgentName(
              parentMessage,
              parentMessage.toolCallId
                ? index.executedAgentByCallId?.get(parentMessage.toolCallId)
                : undefined,
            ),
          role:
            index.agents.get(parentId) ||
            delegateRecordedAgentName(
              parentMessage,
              parentMessage.toolCallId
                ? index.executedAgentByCallId?.get(parentMessage.toolCallId)
                : undefined,
            ),
          creating: false,
          ...(grandParentId && grandParentId !== parentId
            ? { parentDelegationId: grandParentId }
            : {}),
          depth: 0,
          kind: "ancestor",
          outcome: parentOutcome,
          ...(timing?.startedAt !== undefined
            ? { startedAt: timing.startedAt }
            : timestamp(parentPayload?.startedAt) !== undefined
              ? { startedAt: timestamp(parentPayload?.startedAt) }
              : {}),
          ...(timing?.completedAt !== undefined
            ? { completedAt: timing.completedAt }
            : timestamp(parentPayload?.completedAt) !== undefined
              ? { completedAt: timestamp(parentPayload?.completedAt) }
              : {}),
          activeDescendantCount: 0,
        };
        candidates.set(synthesized.key, synthesized);
        byDelegation.set(parentId, synthesized);
        missing.delete(parentId);
        if (grandParentId && grandParentId !== parentId && !byDelegation.has(grandParentId)) {
          missing.add(grandParentId);
        }
        progressed = true;
      }
    }
  };
  synthesizeAncestors();
  const attemptsExecuting = () => {
    // Candidates already visible need no rescue; only an executing id with
    // no candidate at all can add a row, and its own accepted rows are read
    // from the index (see the executing pass above). With an index that
    // cannot name them, fall back to the raw scan — identity-only, so a
    // snapshot without the index lists stays correct.
    const needed = new Set<string>();
    for (const id of executingDelegationIds ?? []) {
      if (!byDelegation.has(id)) needed.add(id);
    }
    if (needed.size === 0) return;
    if (index.taskRowsByDelegationId) {
      for (const id of needed) {
        for (const message of index.taskRowsByDelegationId.get(id) ?? []) {
          consider(message, noStatuses, noTimings);
        }
      }
      return;
    }
    for (const message of messages) {
      if (message.role !== "tool") continue;
      const rowId = asRecord(toolResultPayload(message))?.delegationId;
      if (typeof rowId !== "string" || !needed.has(rowId)) continue;
      consider(message, noStatuses, noTimings);
    }
  };
  attemptsExecuting();
  // A leaf rescued above may itself carry a parent the first synthesis did
  // not see; synthesize again (a no-op when every parent is already known).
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
  const retainedRows = [...candidates.values()].filter((c) => retained.has(c));
  // One tree order derived from the rows' own authoritative parent chain —
  // never a second tree: a root is followed immediately by its subtree, and
  // roots and siblings keep their relative candidate order, so a subgroup
  // launched after unrelated direct rows still reads under its parent. A
  // row whose parent is not retained (missing, settled away, or itself) is
  // its own root; a parent cycle is walked with a visited set, so it
  // terminates and every retained row appears exactly once.
  const childrenByParent = new Map<Candidate, Candidate[]>();
  const roots: Candidate[] = [];
  for (const row of retainedRows) {
    const parent = resolveParent(row);
    if (parent && parent !== row && retained.has(parent)) {
      const siblings = childrenByParent.get(parent);
      if (siblings) siblings.push(row);
      else childrenByParent.set(parent, [row]);
    } else {
      roots.push(row);
    }
  }
  const ordered: Candidate[] = [];
  const placed = new Set<Candidate>();
  const visit = (row: Candidate) => {
    if (placed.has(row)) return;
    placed.add(row);
    ordered.push(row);
    for (const child of childrenByParent.get(row) ?? []) visit(child);
  };
  for (const root of roots) visit(root);
  // A cycle has no root: place each unplaced row as its own root, in
  // candidate order, and let the same visited set stop the walk.
  for (const row of retainedRows) visit(row);
  return ordered.map((c) => ({ ...c, ...(c.kind === "active" ? { outcome: undefined } : {}) }));
}

/**
 * Structural sharing for successive dock revisions.
 *
 * `collectDockSubagents` builds a fresh row (and a fresh metrics wrapper)
 * on every call, so a streamed-token revision that moves no delegation
 * fact still hands the dock all-new objects and every row re-renders and
 * re-formats its figures. This pass restores identity where nothing
 * changed: a successor row whose every field — counters kept strictly
 * apart from absent, usage compared in full — matches the previous row
 * of the same key *is* the previous row, and when the whole list matches
 * in order the previous array itself is returned. A row that moved in
 * any field is the fresh row `collectDockSubagents` built, except that
 * an untouched metrics wrapper is still shared with its predecessor.
 * Equality is by value only, so sharing can never resurrect a stale
 * figure: a reported zero never matches an absent counter, and a usage
 * differing in any field (not only its total) never matches.
 */
export function reuseDockSubagentRows(
  previous: readonly DockSubagent[],
  next: readonly DockSubagent[],
): DockSubagent[] {
  if (next.length === 0) return previous.length === 0 ? (previous as DockSubagent[]) : [];
  const previousByKey = new Map<string, DockSubagent>();
  for (const row of previous) previousByKey.set(row.key, row);
  const shared = next.map((row) => {
    const prior = previousByKey.get(row.key);
    if (!prior) return row;
    if (sameDockSubagent(prior, row)) return prior;
    return prior.metrics && sameDockMetrics(prior.metrics, row.metrics)
      ? { ...row, metrics: prior.metrics }
      : row;
  });
  if (
    shared.length === previous.length &&
    shared.every((row, index) => row === previous[index])
  ) {
    return previous as DockSubagent[];
  }
  return shared;
}

function sameDockSubagent(a: DockSubagent, b: DockSubagent): boolean {
  return (
    a.key === b.key &&
    a.delegationId === b.delegationId &&
    a.title === b.title &&
    a.role === b.role &&
    a.creating === b.creating &&
    a.parentDelegationId === b.parentDelegationId &&
    a.depth === b.depth &&
    a.kind === b.kind &&
    a.outcome === b.outcome &&
    a.completedAt === b.completedAt &&
    a.activeDescendantCount === b.activeDescendantCount &&
    a.startedAt === b.startedAt &&
    sameDockMetrics(a.metrics, b.metrics)
  );
}

function sameDockMetrics(
  a: DockSubagentMetrics | undefined,
  b: DockSubagentMetrics | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  // The chain fold's own equality (`subagentMetricsEqual`): compared over
  // the wrapper's own keys, recursively through `usage`, so a reported
  // zero never matches an absent counter and a usage differing in any
  // field (not only its total) never matches — one comparison semantics
  // for every surface that shares metric references.
  return subagentMetricsEqual(a, b);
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
