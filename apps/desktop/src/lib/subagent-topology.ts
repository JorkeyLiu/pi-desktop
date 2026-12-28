import type { UiMessage } from "@pi-desktop/shared";
import type { AssistantActivityItem } from "./assistant-turns";
import {
  delegationLifecycleKind,
  getToolAction,
  isDelegationStartTool,
  type DelegationLifecycleKind,
} from "./tool-display";
import { toolResultPayload } from "./tool-presentation";
import { isUserOriginTaskMarker } from "./subagent-actions";
import {
  resolveDelegationOutcome,
  type ExecutingDelegationAuthority,
} from "./subagent-execution-view";

export type DelegationActivityItem = Extract<
  AssistantActivityItem,
  { kind: "tool" }
>;

export type SubagentOutcome =
  | "running"
  | "completed"
  | "timed_out"
  | "aborted"
  | "failed"
  | "stopped"
  | "denied"
  | "interrupted";

export type SubagentTiming = {
  startedAt?: number;
  completedAt?: number;
};

export function isDelegationActivityItem(
  item: AssistantActivityItem,
): item is DelegationActivityItem {
  // Only the tool that STARTS a subagent is a delegation activity item (ADR
  // 0062): the lifecycle tools (TaskWait/TaskList/TaskStop, ADR 0089) drive an
  // existing delegation and must not inflate the topology's subagent counts.
  return (
    item.kind === "tool" &&
    isDelegationStartTool(item.message.toolName) &&
    getToolAction(item.message.toolName) === "delegate"
  );
}

const DELEGATION_STATUSES = new Set<SubagentOutcome>([
  "running",
  "completed",
  "timed_out",
  "aborted",
  "failed",
  "stopped",
  "denied",
  "interrupted",
]);

function asDelegationStatus(value: unknown): SubagentOutcome | null {
  return DELEGATION_STATUSES.has(value as SubagentOutcome)
    ? (value as SubagentOutcome)
    : null;
}

/** TaskStop listed this row, so a `running` snapshot still means stopped. */
function stoppedEntryStatus(value: unknown): SubagentOutcome {
  const status = asDelegationStatus(value);
  return !status || status === "running" ? "stopped" : status;
}

function ingestLifecycleStatuses(
  statuses: Map<string, SubagentOutcome>,
  entries: unknown,
  fromStopped: boolean,
  terminalIds?: Set<string>,
): void {
  if (!Array.isArray(entries)) return;
  for (const entry of entries) {
    const record = asRecord(entry);
    const id = record?.delegationId;
    const status = fromStopped
      ? stoppedEntryStatus(record?.status)
      : asDelegationStatus(record?.status);
    // Later rows win: a delegation reported running by an early TaskList is
    // settled by the TaskWait/TaskStop that follows it.
    if (typeof id === "string" && id && status) {
      statuses.set(id, status);
      if (terminalIds && status !== "running") terminalIds.add(id);
    }
  }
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

function addTiming(
  timings: Map<string, SubagentTiming>,
  value: unknown,
): void {
  const record = asRecord(value);
  const delegationId = record?.delegationId;
  if (typeof delegationId !== "string" || !delegationId) return;
  const startedAt = timestamp(record?.startedAt);
  const completedAt = timestamp(record?.completedAt);
  if (startedAt === undefined && completedAt === undefined) return;
  const previous = timings.get(delegationId);
  timings.set(delegationId, {
    ...(previous?.startedAt !== undefined || startedAt !== undefined
      ? { startedAt: startedAt ?? previous?.startedAt }
      : {}),
    ...(previous?.completedAt !== undefined || completedAt !== undefined
      ? { completedAt: completedAt ?? previous?.completedAt }
      : {}),
  });
}

/**
 * Runtime timing for each delegation, including the initial `Task` start and
 * the later lifecycle snapshot that carries `completedAt`.
 *
 * A `Task` tool call ends as soon as the background delegate starts, so its
 * `toolDurationMs` is not the delegate's runtime. TaskList/TaskWait/TaskStop
 * repeat the registry timing and are the source of truth for settled nodes.
 */
export function collectDelegationTimings(
  items: readonly AssistantActivityItem[],
): ReadonlyMap<string, SubagentTiming> {
  const timings = new Map<string, SubagentTiming>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    const payload = asRecord(toolResultPayload(item.message));
    if (!payload) continue;
    if (isDelegationActivityItem(item)) addTiming(timings, payload);
    const delegations = [
      ...(Array.isArray(payload.delegations) ? payload.delegations : []),
      ...(Array.isArray(payload.stopped) ? payload.stopped : []),
    ];
    for (const delegation of delegations) {
      addTiming(timings, delegation);
    }
  }
  return timings;
}

/**
 * Wall-clock span of one topology card, keyed by that card's own Task ids so
 * a later fan-out in the same turn cannot stretch an earlier card's elapsed
 * time. `completedAt` is omitted while any of those delegates is still running.
 */
export function delegationTimingBounds(
  items: readonly DelegationActivityItem[],
  timings: ReadonlyMap<string, SubagentTiming>,
): { startedAt?: number; completedAt?: number } {
  let startedAt: number | undefined;
  let completedAt: number | undefined;
  let pending = false;
  for (const item of items) {
    const payload = asRecord(toolResultPayload(item.message));
    const id = payload?.delegationId;
    if (typeof id !== "string" || !id) continue;
    const timing = timings.get(id);
    const start = timing?.startedAt ?? timestamp(payload?.startedAt);
    const end = timing?.completedAt ?? timestamp(payload?.completedAt);
    if (start !== undefined) {
      startedAt = startedAt === undefined ? start : Math.min(startedAt, start);
    }
    if (end === undefined) pending = true;
    else {
      completedAt = completedAt === undefined ? end : Math.max(completedAt, end);
    }
  }
  return {
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(!pending && completedAt !== undefined ? { completedAt } : {}),
  };
}

/**
 * Snapshot statuses plus the explicit-terminal provenance for the same
 * items: ids whose recorded Task payload or lifecycle entry settled
 * (non-`running`), mapped to that recorded outcome. A `TaskStop` entry
 * still reading `running` records `stopped`. Reconstructed outcomes
 * (the dead-turn `aborted` below) are never explicit — that distinction
 * is what lets a naming authority still run a merely inferred id while
 * an explicitly settled one keeps its outcome.
 */
function collectSnapshotStatuses(
  items: readonly AssistantActivityItem[],
): {
  statuses: Map<string, SubagentOutcome>;
  explicitTerminal: ReadonlyMap<string, SubagentOutcome>;
} {
  const statuses = new Map<string, SubagentOutcome>();
  const terminalIds = new Set<string>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    // Read the row before the guard narrows `item` away: every tool item is a
    // potential delegation node, so excluding them leaves TS with `never`.
    const { message } = item;
    if (isDelegationActivityItem(item)) continue;
    const payload = asRecord(toolResultPayload(message));
    if (!payload) continue;
    ingestLifecycleStatuses(statuses, payload.delegations, false, terminalIds);
    ingestLifecycleStatuses(statuses, payload.stopped, true, terminalIds);
  }
  // The runtime refreshes Task itself as soon as its delegate settles. This
  // terminal snapshot outranks an older TaskList/TaskWait running snapshot,
  // even though those lifecycle rows appear later in transcript order.
  for (const item of items) {
    if (!isDelegationActivityItem(item)) continue;
    const payload = asRecord(toolResultPayload(item.message));
    const status = asDelegationStatus(payload?.status);
    const id = payload?.delegationId;
    if (typeof id === "string" && id && status && status !== "running") {
      statuses.set(id, status);
      terminalIds.add(id);
    }
  }
  const explicitTerminal = new Map<string, SubagentOutcome>();
  for (const id of terminalIds) {
    const status = statuses.get(id);
    if (status && status !== "running") explicitTerminal.set(id, status);
  }
  return { statuses, explicitTerminal };
}

/**
 * Explicit recorded terminal outcomes per delegation id from these items
 * (Task payloads first, lifecycle rows as recorded), with no turn
 * reconstruction and no authority applied. Surfaces that resolve one
 * delegation at a time (Dock rows, the transcript-tab header) pass the
 * entry for their id to `resolveDelegationOutcome` so the same
 * precedence rule decides there as in `collectDelegationStatuses`.
 */
export function collectExplicitTerminalOutcomes(
  items: readonly AssistantActivityItem[],
): ReadonlyMap<string, SubagentOutcome> {
  return collectSnapshotStatuses(items).explicitTerminal;
}

/**
 * Latest status per delegation id, from Task snapshots and lifecycle results.
 *
 * `Task` returns the moment the delegate starts (ADR 0089), so its own result
 * initially says `running`. The runtime later refreshes that Task row with
 * its terminal status, independently of parent lifecycle polling.
 * TaskWait/TaskList report `details.delegations[]`; TaskStop reports
 * `details.stopped[]`. Those rows — which are deliberately not topology nodes —
 * are what tells a delegation card how its subagent actually finished.
 *
 * When `turnLive` is false the parent turn has ended, so any leftover
 * `running` node with no terminal snapshot is reconstructed as `aborted`
 * (the runtime aborts attached children at run end). A run the user started
 * directly (`Task` marker `toolArgs.source:"user"`) is never reconstructed:
 * it keeps running independently of the parent turn, so its Task row is the
 * only truthful liveness source until the runtime refreshes it with a terminal
 * status. A persisted `interrupted` snapshot (app exit with retained history)
 * is recoverable and never rewritten here; only a still-`running`/missing
 * status becomes `aborted`. A `TaskStop` snapshot that still says `running` is
 * `stopped`.
 *
 * Resolution then follows the one precedence rule (see
 * `resolveDelegationOutcome`): an explicit recorded terminal status for a
 * dispatch id always keeps its outcome; otherwise a known executing
 * authority (`executingDelegationIds` present, even empty) decides —
 * named ids run even when only inferred settled, unnamed `running`
 * snapshots demote to `aborted`. An absent authority preserves the
 * snapshot reconstruction exactly. Resolution is per dispatch id, never
 * per resume chain. Provisional rows with no delegation id — and
 * preparing rows — are never resolved: there is no dispatch id for the
 * authority to name yet.
 */
export function collectDelegationStatuses(
  items: readonly AssistantActivityItem[],
  options?: {
    turnLive?: boolean;
    executingDelegationIds?: ExecutingDelegationAuthority;
  },
): ReadonlyMap<string, SubagentOutcome> {
  const { statuses, explicitTerminal } = collectSnapshotStatuses(items);
  if (options?.turnLive === false) {
    for (const item of items) {
      if (item.kind !== "tool" || !isDelegationActivityItem(item)) continue;
      const payload = asRecord(toolResultPayload(item.message));
      const id = payload?.delegationId;
      if (typeof id !== "string" || !id) continue;
      // A child the user started directly continues independently of the
      // parent turn: the runtime keeps it running, so its own snapshot stays
      // authoritative. Provenance only — the run itself is an ordinary child.
      if (isUserOriginTaskMarker({ toolArgs: item.message.toolArgs })) continue;
      const current = statuses.get(id);
      if (!current || current === "running") statuses.set(id, "aborted");
    }
  }
  const authority = options?.executingDelegationIds;
  if (authority !== undefined) {
    // Resolve every snapshot the collection already carries (lifecycle and
    // reconstructed entries included) through the central rule; the
    // explicit-terminal provenance distinguishes a recorded `aborted`
    // from a reconstructed one.
    for (const [id, status] of statuses) {
      statuses.set(id, resolveDelegationOutcome(status, id, authority, explicitTerminal.get(id)));
    }
    // A visible Task whose only snapshot is its own `running` payload has no
    // map entry for the resolution above to demote or promote, while its
    // card still falls back to that payload — insert the resolved outcome
    // for exactly those dispatch ids. Terminal payloads already carry an
    // entry; provisional/preparing rows carry no resolvable dispatch id.
    for (const item of items) {
      if (item.kind !== "tool" || !isDelegationActivityItem(item)) continue;
      if (item.message.toolStatus === "preparing") continue;
      const payload = asRecord(toolResultPayload(item.message));
      const id = payload?.delegationId;
      if (typeof id !== "string" || !id || statuses.has(id)) continue;
      if (asDelegationStatus(payload?.status) !== "running") continue;
      statuses.set(id, resolveDelegationOutcome("running", id, authority, explicitTerminal.get(id)));
    }
  }
  return statuses;
}

/**
 * A settled subagent's failure as the runtime reported it.
 *
 * `Task` initially returns when a delegate starts (ADR 0089); its refreshed
 * terminal snapshot can carry a failure even before the parent polls.
 * `TaskWait`/`TaskList` report `details.delegations[]` and
 * `TaskStop` reports `details.stopped[]`, and those entries do carry
 * `error: { code, message }` from `SubagentRunResult.error`.
 */
export type DelegationFailure = {
  code: string;
  message: string;
};

function readDelegationFailure(entry: unknown): DelegationFailure | null {
  const record = asRecord(entry);
  const error = asRecord(record?.error);
  if (!error) return null;
  const code = typeof error.code === "string" ? error.code.trim() : "";
  const message = typeof error.message === "string" ? error.message.trim() : "";
  if (!code && !message) return null;
  return { code, message };
}

/**
 * Why each settled delegation failed, keyed by delegation id.
 *
 * {@link collectDelegationStatuses} says *that* a subagent ended as `failed`,
 * `timed_out`, or `aborted`; this says why, from the same lifecycle rows and
 * with the same last-write-wins rule. A delegate that fails before emitting a
 * message row has no other carrier for its reason, which is what left a failed
 * subagent's detail panel showing steps and no explanation.
 */
export function collectDelegationFailures(
  items: readonly AssistantActivityItem[],
): ReadonlyMap<string, DelegationFailure> {
  const failures = new Map<string, DelegationFailure>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    // Read the row before the guard narrows `item` away: every tool item is a
    // potential delegation node, so excluding them leaves TS with `never`.
    const { message } = item;
    if (isDelegationActivityItem(item)) continue;
    const payload = asRecord(toolResultPayload(message));
    if (!payload) continue;
    for (const entries of [payload.delegations, payload.stopped]) {
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        const record = asRecord(entry);
        const id = record?.delegationId;
        if (typeof id !== "string" || !id) continue;
        const failure = readDelegationFailure(entry);
        if (failure) failures.set(id, failure);
      }
    }
  }
  for (const item of items) {
    if (!isDelegationActivityItem(item)) continue;
    const payload = asRecord(toolResultPayload(item.message));
    const id = payload?.delegationId;
    const failure = readDelegationFailure(payload);
    if (typeof id === "string" && id && failure) failures.set(id, failure);
  }
  return failures;
}

/**
 * Lifecycle outcome of one `TaskWait` result (backend-owned `details`).
 *
 * `TaskWait` returns `status` + optional `wakeReason`:
 * - `completed` (+`completion`): settled targets' reports are in this result —
 *   inspectable history, never deleted. A `completed` with no wake reason has
 *   all awaited targets settled.
 * - `wakeup` (+`time`/`tool-calls`/`context-tokens`): an interim progress
 *   checkpoint on still-running delegates — the live delegation is one stable
 *   ongoing state, not a new standalone result row. A `wakeup` without a
 *   reason is a neutral return (empty target set, unsettled targets, or an
 *   interrupted outer wait) and earns no progress badge.
 * - `interrupted`: new user input cut the wait; runners keep working.
 * - `stopped` (no `wakeReason`): every live target was stopped or aborted by
 *   TaskStop; no report arrived, so this is not a result delivery.
 * Anything else (including absent fields on legacy rows) is unknown: the row
 * stays inspectable but earns no lifecycle badge. Rows persisted with the
 * retired `timeout` status therefore decode as unknown and use the generic
 * waited-for-subagents wording without claiming delivery.
 *
 * `TaskList` is a point-in-time roster check: the runtime does not put
 * `details.status` on its results, so it has no wait lifecycle here and keeps
 * its own "checked subagents" label.
 */
export type TaskWaitLifecycle =
  | { kind: "completed" }
  | { kind: "progress"; reason: "time" | "tool-calls" | "context-tokens" }
  | { kind: "interrupted" }
  | { kind: "stopped" }
  | { kind: "unknown" };

function asWaitRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/**
 * Read a `TaskWait` row's lifecycle from its backend-owned `details`
 * (`details.status` + `details.wakeReason`). Returns null for non-wait rows.
 * `TaskList` has no wait lifecycle: it is a point-in-time roster check and
 * must never read as a wait event.
 */
export function taskWaitLifecycle(message: UiMessage): TaskWaitLifecycle | null {
  if (lifecycleKindOf(message) !== "wait") return null;
  const payload = asWaitRecord(toolResultPayload(message));
  if (!payload) return { kind: "unknown" };
  const status = typeof payload.status === "string" ? payload.status : "";
  const wakeReason = typeof payload.wakeReason === "string" ? payload.wakeReason : "";
  if (status === "interrupted") return { kind: "interrupted" };
  if (status === "completed") return { kind: "completed" };
  if (status === "stopped") return { kind: "stopped" };
  if (status === "wakeup") {
    if (wakeReason === "time" || wakeReason === "tool-calls" || wakeReason === "context-tokens") {
      return { kind: "progress", reason: wakeReason };
    }
    return { kind: "unknown" };
  }
  // A `TaskWait` without a recognized status predates the field, comes from a
  // retired status such as `timeout`, or is still settling: inspectable, but
  // never a lifecycle badge and never a claim that a result was delivered.
  return { kind: "unknown" };
}

/**
 * Whether a `TaskWait` row is a live progress checkpoint on still-running
 * delegates (wakeup/time/threshold) rather than a delivered result.
 * Completed/neutral wakeup/interrupted/stopped/unknown rows are history and
 * stay visible.
 */
export function isLiveWaitCheckpoint(message: UiMessage): boolean {
  return taskWaitLifecycle(message)?.kind === "progress";
}

/**
 * Whether a program-wait row delivered at least one settled report
 * (`status: completed`). A stopped wait never claims result delivery.
 *
 * `status: completed` is produced only when the runtime assembled a report
 * batch from settled targets into this result (with no wake reason, every
 * target must be settled). That chip therefore reports "this result assembled
 * these subagents' settled reports"; the runtime's delivery receipt is the
 * later acceptance/deduplication of that batch inside the agent. Production then acceptance is one direction — these
 * are not two independent judges of delivery.
 */
export function isWaitResultDelivery(message: UiMessage): boolean {
  return taskWaitLifecycle(message)?.kind === "completed";
}

/** One subagent named on a lifecycle row's roster (ADR 0089). */
export type DelegationRosterEntry = {
  delegationId: string;
  agentName: string;
  status: SubagentOutcome;
  durationMs?: number;
};

/**
 * The subagents a lifecycle row reports on, in the order the runtime listed
 * them.
 *
 * `TaskWait`/`TaskList` report `details.delegations[]` and `TaskStop` reports
 * `details.stopped[]`; both carry the agent name and status, which is what a
 * reader needs. Without this the row could only show its `delegationIds`
 * argument, which is a list of bare UUIDs (D268).
 */
export function delegationRoster(
  message: UiMessage,
): DelegationRosterEntry[] {
  if (!delegationLifecycleKind(message.toolName)) return [];
  const payload = asRecord(toolResultPayload(message));
  if (!payload) return [];
  const roster: DelegationRosterEntry[] = [];
  const pushEntries = (entries: unknown, fromStopped: boolean) => {
    if (!Array.isArray(entries)) return;
    for (const entry of entries) {
      const record = asRecord(entry);
      const delegationId = record?.delegationId;
      if (typeof delegationId !== "string" || !delegationId) continue;
      const agent = record?.agent;
      const startedAt = timestamp(record?.startedAt);
      const completedAt = timestamp(record?.completedAt);
      roster.push({
        delegationId,
        agentName: typeof agent === "string" ? agent : "",
        status: fromStopped
          ? stoppedEntryStatus(record?.status)
          : (asDelegationStatus(record?.status) ?? "running"),
        ...(startedAt !== undefined && completedAt !== undefined
          ? { durationMs: Math.max(0, completedAt - startedAt) }
          : {}),
      });
    }
  };
  pushEntries(payload.delegations, false);
  pushEntries(payload.stopped, true);
  return roster;
}

/**
 * What a lifecycle row should say in one line: the subagents it reports on, by
 * name, deduplicated so a repeated agent is counted rather than listed twice.
 */
export function delegationRosterSummary(
  roster: readonly DelegationRosterEntry[],
): string {
  if (roster.length === 0) return "";
  const counts = new Map<string, number>();
  for (const entry of roster) {
    if (!entry.agentName) continue;
    counts.set(entry.agentName, (counts.get(entry.agentName) ?? 0) + 1);
  }
  if (counts.size === 0) return "";
  return [...counts.entries()]
    .map(([name, count]) => (count > 1 ? `${name} ×${count}` : name))
    .join(", ");
}

/**
 * The settled tasks a completed `TaskWait` actually delivered, in the order its
 * result body listed them.
 *
 * `details.includedDelegationIds` is the runtime's own record of the blocks a
 * body carried, which is not the roster the call was issued with: a delegate
 * still running contributes a live heartbeat block, and a report the batch
 * budget deferred never reaches the body at all. A delivered task is therefore
 * that set intersected with the roster's settled entries — a heartbeat is a
 * block, never a delivered result.
 *
 * An explicit empty list means this body carried nothing and stays empty. A
 * missing or malformed field gives no evidence of delivery, so it yields no
 * chips either — the issued roster is never a fallback.
 */
export function waitDeliveredRoster(
  message: UiMessage,
): DelegationRosterEntry[] {
  const payload = asRecord(toolResultPayload(message));
  const included = payload?.includedDelegationIds;
  if (!Array.isArray(included)) return [];
  const delivered = new Set(
    included.filter((id): id is string => typeof id === "string" && Boolean(id)),
  );
  const settled = delegationRoster(message).filter(
    (entry) => entry.status !== "running",
  );
  return settled.filter((entry) => delivered.has(entry.delegationId));
}

/**
 * One line naming the tasks a delivered wait reported on: each task's own
 * description, else the agent that ran it.
 *
 * Titles are never merged by agent — two delegations of the same agent are two
 * different tasks, so two different titles both appear. Neither a delegation id
 * nor the task brief ever reaches this line: a conversation that never titled a
 * delegation falls back to its agent name, which is what the card for it says
 * too.
 */
export function waitDeliveredSummary(
  roster: readonly DelegationRosterEntry[],
  titles: ReadonlyMap<string, string> | null | undefined,
): string {
  const labels: string[] = [];
  for (const entry of roster) {
    const title = titles?.get(entry.delegationId)?.trim();
    const label = title || entry.agentName;
    if (label) labels.push(label);
  }
  return labels.join(", ");
}

/**
 * Group wait checkpoints with the live delegation interval they belong to.
 *
 * Repeated `TaskWait` progress checkpoints on the same live delegation read as
 * one stable ongoing wait. The redundant earlier rows are
 * not deleted: the caller renders them inside a small disclosure attached to
 * the group's first row, so every checkpoint stays inspectable. Result
 * deliveries (`completed`), interruptions, neutral wakeups, and cheap
 * `TaskList` snapshots are never folded — they are distinct history.
 *
 * `folded` is the message ids suppressed from the top level (every row of a
 * group except the last). `groups` maps each group's first folded row id to the
 * folded rows it owns, in transcript order.
 */
export function foldedWaitCheckpointGroups(
  items: readonly AssistantActivityItem[],
): { folded: ReadonlySet<string>; groups: ReadonlyMap<string, UiMessage[]> } {
  const byKey = new Map<string, Array<{ id: string; message: UiMessage }>>();
  for (const item of items) {
    if (item.kind !== "tool") continue;
    if (!isLiveWaitCheckpoint(item.message)) continue;
    const roster = delegationRoster(item.message);
    // Key on the sorted delegation ids this checkpoint covers: the same live
    // delegation waited again folds; a different target set stays separate.
    const ids = roster.map((entry) => entry.delegationId).sort();
    const key = ids.length > 0 ? ids.join(",") : `row:${item.message.id}`;
    const rows = byKey.get(key);
    if (rows) rows.push({ id: item.message.id, message: item.message });
    else byKey.set(key, [{ id: item.message.id, message: item.message }]);
  }
  const folded = new Set<string>();
  const groups = new Map<string, UiMessage[]>();
  for (const rows of byKey.values()) {
    if (rows.length < 2) continue;
    const earlier = rows.slice(0, -1);
    for (const row of earlier) folded.add(row.id);
    groups.set(earlier[0]!.id, earlier.map((row) => row.message));
  }
  return { folded, groups };
}

/**
 * The message ids a folded (non-latest) progress checkpoint owns. The caller
 * keeps history intact and only suppresses the redundant top-level rows; the
 * latest checkpoint still renders so the active interval reads as one ongoing
 * state rather than disappearing.
 */
export function collapsedWaitCheckpoints(
  items: readonly AssistantActivityItem[],
): ReadonlySet<string> {
  return foldedWaitCheckpointGroups(items).folded;
}

export function lifecycleKindOf(
  message: UiMessage,
): DelegationLifecycleKind | null {
  return delegationLifecycleKind(message.toolName);
}

/**
 * Legacy display fallback for card outcome inference; unrelated to the
 * `TaskWait` result status mapping above.
 */
export function subagentOutcome(
  message: UiMessage,
  statuses?: ReadonlyMap<string, SubagentOutcome>,
): SubagentOutcome {
  const payload = asRecord(toolResultPayload(message));
  if (payload) {
    const delegationId = payload.delegationId;
    if (typeof delegationId === "string") {
      const settled = statuses?.get(delegationId);
      if (settled) return settled;
    }
    const status = asDelegationStatus(payload.status);
    if (status) return status;
  }
  // A call whose arguments are still streaming has not returned its handle
  // yet: the delegate exists only as the work the model is naming.
  if (message.toolStatus === "preparing") return "running";
  if (message.toolStatus === "running") return "running";
  if (message.toolStatus === "error") return "failed";
  if (message.toolStatus === "denied") return "denied";
  return "completed";
}
/**
 * Whether a running delegation is still being created rather than already
 * executing.
 *
 * The parent `Task` call returns its structured handle (`delegationId`,
 * `startedAt`) only at its own `tool_end` (ADR 0089). Until that result
 * arrives the row is `toolStatus: "running"` with no delegation payload: the
 * delegate runtime is still spawning and the UI cannot resolve a stable
 * delegation id. Phrasing this stretch as a distinct "creating" state — with
 * its own label and a live elapsed ticking from the call's own timestamp —
 * keeps the transcript from reading as frozen while the create happens.
 */
export function delegationIsCreating(message: UiMessage): boolean {
  // Still being prepared is the earliest part of "being created": the call has
  // not run, so no delegation handle can exist yet.
  if (message.toolStatus !== "running" && message.toolStatus !== "preparing") {
    return false;
  }
  const payload = asRecord(toolResultPayload(message));
  if (payload && typeof payload.delegationId === "string") return false;
  return true;
}

export function summarizeSubagentActivity(
  items: readonly DelegationActivityItem[],
  statuses?: ReadonlyMap<string, SubagentOutcome>,
) {
  const outcomes = items.map((item) => subagentOutcome(item.message, statuses));
  return {
    total: outcomes.length,
    finished: outcomes.filter((outcome) => outcome !== "running").length,
    running: outcomes.filter((outcome) => outcome === "running").length,
    issues: outcomes.filter(
      (outcome) => outcome === "failed" || outcome === "denied",
    ).length,
    warnings: outcomes.filter(
      (outcome) =>
        outcome === "timed_out" ||
        outcome === "aborted" ||
        outcome === "stopped" ||
        outcome === "interrupted",
    ).length,
  };
}
