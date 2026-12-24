/**
 * Scoped delegation ownership (ADR 0353): pure record predicates and
 * spawn/stop/list scoping extracted from `runtime.ts`. No runtime state
 * beyond the records passed in; the runtime owns the registry and calls.
 */

import { trustedProviderToolCallId, type AgentEventEnvelope, type DelegationHandoffDirective, type UiMessage } from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import { originalTaskFromTranscript, selectChainRows, type DelegationChain } from "./delegation-history.js";
import type { SettledDelegationInput } from "./delegation-recovery.js";
import { mergeDelegationViews } from "./delegation-recovery.js";
import type { DelegationRecord } from "./runtime.js";
import { taskMessageSnapshot } from "./delegation-message.js";
import {
  VisibleParentHistory,
  delegatingAssistantTextFromRow,
} from "./parent-visible-history.js";
import {
  markSupersededAncestors,
  type SupersessionChainLookup,
} from "./delegation-report-supersession.js";
import { SUBAGENT_TOOL_NAME } from "./subagent.js";
import { listDelegationRecords, stopSubagentRecords } from "./subagent-control.js";

/** Direct children of one delegating run, by parent chain identity. */
export function directChildrenOfRecords(
  records: Iterable<DelegationRecord>,
  parent: DelegationRecord,
): DelegationRecord[] {
  return [...records].filter((record) => record.parentChainId === parent.delegateSessionId);
}

/**
 * Whether a record sits below `ancestor` in the delegation chain
 * (ADR 0353 cascade scope). Walks parent links by chain identity.
 */
export function isDescendantOfRecord(
  records: Iterable<DelegationRecord>,
  record: DelegationRecord,
  ancestor: DelegationRecord,
): boolean {
  const all = [...records];
  const seen = new Set<string>();
  let chainId = record.parentChainId;
  while (chainId && !seen.has(chainId)) {
    if (chainId === ancestor.delegateSessionId) return true;
    seen.add(chainId);
    const parent = all.find((candidate) => candidate.delegateSessionId === chainId);
    chainId = parent?.parentChainId;
  }
  return false;
}

/** Whether a record is a direct child of the given caller scope. */
export function isDirectChildOfRecord(
  record: DelegationRecord,
  caller: DelegationRecord | undefined,
): boolean {
  return caller
    ? record.parentChainId === caller.delegateSessionId
    : record.parentChainId === undefined;
}

/**
 * Effective permission scope for a spawn (ADR 0354): the environment's
 * current-session value is the only input. Definitions carry no
 * permission, and no ancestor definition or recorded chain ceiling is
 * intersected — a tightened session applies to every new spawn and
 * resume, a loosened one likewise, at the moment of admission.
 */
export function effectiveSpawnPermissionScope(
  ...scopes: Array<string | undefined>
): string | undefined {
  let effective: string | undefined;
  for (const candidate of scopes) {
    if (!candidate || candidate === "inherit") continue;
    if (
      !effective ||
      candidate === "ask" ||
      (effective === "auto" && candidate === "accept-edits")
    ) {
      effective = candidate;
    }
  }
  return effective;
}

/**
 * Delegating-run activity capture (ADR 0353): fold a delegating record's
 * own settled assistant text into its visible entries (its children's
 * direct-parent history), and capture a settled nested `Task` row the same
 * way the root turn captures its own — otherwise a settled leaf row never
 * reaches history as a Task row owned by the delegating run.
 */
export function captureDelegatingActivity(
  record: DelegationRecord,
  envelope: AgentEventEnvelope,
  deps: {
    delegateToolCalls: Map<string, { name: string; args: unknown }>;
    delegations: Map<string, DelegationRecord>;
    publishDelegationSettlement: (child: DelegationRecord) => void;
  },
): void {
  if (record.visibleHistory && envelope.event.type === "message_end") {
    const message = envelope.event.message;
    // The root projection disqualifies delegate-attributed rows by design;
    // a delegating run's own settled assistant text is extracted directly
    // and held as a pending candidate until the run settles or later
    // activity retires it as progress.
    if (message?.role === "assistant") {
      record.visibleHistory.appendAssistantRow(
        message,
        delegatingAssistantTextFromRow(message),
      );
    }
  } else if (
    record.visibleHistory &&
    (envelope.event.type === "tool_start" ||
      envelope.event.type === "tool_end" ||
      envelope.event.type === "tool_prepare")
  ) {
    record.visibleHistory.noteActivity();
  }
  if (envelope.event.type === "tool_end" && envelope.event.toolCallId) {
    const tracked = deps.delegateToolCalls.get(envelope.event.toolCallId);
    if (tracked?.name === SUBAGENT_TOOL_NAME && isRecord(envelope.event.result)) {
      const details = envelope.event.result.details;
      const child = isRecord(details) && typeof details.delegationId === "string"
        ? deps.delegations.get(details.delegationId)
        : undefined;
      if (child && !child.taskMessage) {
        child.taskMessage = taskMessageSnapshot({
          toolCallId: envelope.event.toolCallId,
          toolName: SUBAGENT_TOOL_NAME,
          args: tracked.args,
          startedAt: child.startedAt,
          endedAt: Date.now(),
          result: envelope.event.result,
          ...(trustedProviderToolCallId(envelope.event)
            ? { providerToolCallId: trustedProviderToolCallId(envelope.event) }
            : {}),
          // The delegating run's own envelope is the row's direct owner:
          // stamped once here, every later refresh reads it back from the
          // row instead of re-deriving it from the child record.
          owner: envelope,
        });
        deps.publishDelegationSettlement(child);
      }
    }
  }
}

/** Who is spawning one `Task` call (ADR 0353): root, delegating caller, or user-direct continue. */
export type SpawnCallerResolution = {
  userSpawn: boolean;
  callerOwnerId?: string;
  callerRecord?: DelegationRecord;
  /** Direct parent run a pending user-direct continue resolved, when any. */
  userParentDelegationId?: string;
  /** Tool-error text when the owning delegating caller is gone/stale. */
  staleCallerError?: string;
};

export function resolveSpawnCaller(deps: {
  toolCallId: string;
  /** Per-spawn context for this call id, when a user-direct continue owns it. */
  pendingUserSpawn?: { parentDelegationId?: string };
  mutationOwners: Map<string, string>;
  delegations: Map<string, DelegationRecord>;
}): SpawnCallerResolution {
  const userSpawn = deps.pendingUserSpawn !== undefined;
  const callerOwnerId = deps.mutationOwners.get(deps.toolCallId);
  const callerRecord = callerOwnerId
    ? deps.delegations.get(callerOwnerId)
    : undefined;
  // A user-direct continue has no model caller, but its direct parent run
  // (resolved in `continueSubagentDelegation` at reservation time) is
  // still the new run's parent: carry it as the caller identity so the
  // spawn stamps that exact run — running now, or the run that actually
  // dispatched this chain — instead of re-deriving a generation later.
  // It never makes the parent "running": the stale-caller rejection below
  // applies to model callers only, and a settled parent is never woken.
  const userParentDelegationId = userSpawn ? deps.pendingUserSpawn?.parentDelegationId : undefined;
  return {
    userSpawn,
    ...(callerOwnerId ? { callerOwnerId } : {}),
    ...(callerRecord ? { callerRecord } : {}),
    ...(userParentDelegationId ? { userParentDelegationId } : {}),
    ...(callerOwnerId && (!callerRecord || callerRecord.status !== "running")
      ? {
          staleCallerError:
            "The delegating subagent that owns this call is no longer running, so this delegation cannot start.",
        }
      : {}),
  };
}


/**
 * Direct-parent resume scope (ADR 0353), model path only: the root resumes
 * root-owned chains; a delegating subagent resumes its own direct children.
 * User-direct continue (any chain) is exempt and validated by its own route.
 */
export function resumeScopeErrorText(options: {
  resumedParentChainId: string | undefined;
  callerRecord: DelegationRecord | undefined;
  callerOwnerId: string | undefined;
  userSpawn: boolean;
  resumeId: string;
}): string | undefined {
  if (options.userSpawn) return undefined;
  if (options.callerRecord) {
    return options.resumedParentChainId !== options.callerRecord.delegateSessionId
      ? `Delegation "${options.resumeId}" is not a direct child of this subagent, so it cannot be resumed from here.`
      : undefined;
  }
  return !options.callerOwnerId && options.resumedParentChainId !== undefined
    ? `Delegation "${options.resumeId}" belongs to a delegating subagent, not the main agent, so it cannot be resumed directly.`
    : undefined;
}

/**
 * Scoped `TaskList` read (ADR 0353): a delegating caller sees only its
 * direct children; the root sees only root-owned delegations.
 */
export function executeScopedTaskList(deps: {
  callerRecord: DelegationRecord | undefined;
  liveRecords: DelegationRecord[];
  recoveredRecords: Parameters<typeof mergeDelegationViews>[1];
}): ReturnType<typeof listDelegationRecords> {
  const views = mergeDelegationViews(deps.liveRecords, deps.recoveredRecords);
  const scoped = deps.callerRecord
    ? views.filter((view) => view.parentChainId === deps.callerRecord?.delegateSessionId)
    : views.filter((view) => view.parentDelegationId === undefined);
  return listDelegationRecords(scoped);
}

/**
 * Scoped stop (ADR 0353): a model caller stops only its own chain subtree;
 * the user route (no caller) may stop any chain, cascade included.
 */
export async function stopScopedDelegations(deps: {
  records: DelegationRecord[];
  ids: string[];
  caller?: DelegationRecord;
}): Promise<ReturnType<typeof stopSubagentRecords>> {
  const { records: all, ids, caller } = deps;
  if (!caller) return stopSubagentRecords(all, ids);
  const scoped = all.filter(
    (record) =>
      record.parentChainId === caller.delegateSessionId ||
      isDescendantOfRecord(all, record, caller),
  );
  const effectiveIds = ids.length
    ? ids.filter((id) => scoped.some((record) => record.delegationId === id))
    : scoped
        .filter((record) => record.parentChainId === caller.delegateSessionId)
        .map((record) => record.delegationId);
  return stopSubagentRecords(scoped, effectiveIds);
}

/** Parent-ownership fields for a new spawn record / chain start (ADR 0353). */
export function spawnParentFields(
  callerRecord: DelegationRecord | undefined,
  resumedChain:
    | { parentChainId?: string; parentDelegationId?: string }
    | undefined,
  /** Direct parent run a pending user-direct continue resolved now. */
  userParentDelegationId?: string,
): { parentDelegationId: string; parentChainId: string } | Record<string, never> {
  if (callerRecord) {
    return {
      parentDelegationId: callerRecord.delegationId,
      parentChainId: callerRecord.delegateSessionId,
    };
  }
  // User-direct continue: the one attribution the continue route resolved
  // for this spawn is this run's direct parent — the parent run running
  // at admission, or the run that dispatched this chain's latest segment.
  // The stable chain id alone never impersonates a specific run, so a
  // root-owned chain (no resolved parent) stamps nothing here.
  if (userParentDelegationId && resumedChain?.parentChainId) {
    return {
      parentDelegationId: userParentDelegationId,
      parentChainId: resumedChain.parentChainId,
    };
  }
  return {};
}

/**
 * Single authority resolution for one spawn/resume: the logical parent
 * record and the effective permission scope. The scope is the current
 * session value only (ADR 0354); the logical parent is still resolved
 * here because ownership, visible history, and reporting follow the
 * actual execution parent, never the organization.
 */
export type SpawnAuthority = {
  logicalParentRecord?: DelegationRecord;
  effectivePermissionScope?: string;
  /** Recovered direct-parent visible text when no live parent record exists. */
  parentVisibleEntries?: Array<{ role: "user" | "assistant"; content: string }>;
};

export function resolveSpawnAuthority(input: {
  callerRecord?: DelegationRecord;
  resumedChain?: {
    parentChainId?: string;
    permissionScope?: string;
  };
  delegations: Iterable<DelegationRecord>;
  getChain?: (delegateSessionId: string) => DelegationChain | undefined;
  transcriptHistory?: readonly UiMessage[];
  sessionPermissionScope?: string;
}): SpawnAuthority {
  let logicalParentRecord = input.callerRecord;
  if (!logicalParentRecord && input.resumedChain?.parentChainId) {
    const parentChainId = input.resumedChain.parentChainId;
    const candidates = [...input.delegations].filter(
      (record) => record.delegateSessionId === parentChainId,
    );
    logicalParentRecord =
      candidates.find((record) => record.status === "running") ??
      candidates.reduce<DelegationRecord | undefined>(
        (latest, record) =>
          !latest || record.startedAt > latest.startedAt ? record : latest,
        undefined,
      );
  }
  // After a restart no live parent record survives, but the parent chain was
  // rebuilt from persisted rows: its own visible text is recovered from
  // that authoritative history, never from the root's rows.
  const parentChain =
    !logicalParentRecord && input.resumedChain?.parentChainId
      ? input.getChain?.(input.resumedChain.parentChainId)
      : undefined;
  const recoveredEntries =
    parentChain && input.transcriptHistory
      ? recoveredDelegatingVisibleEntries(input.transcriptHistory, parentChain)
      : undefined;
  return {
    ...(logicalParentRecord ? { logicalParentRecord } : {}),
    ...(recoveredEntries?.length ? { parentVisibleEntries: recoveredEntries } : {}),
    effectivePermissionScope: effectiveSpawnPermissionScope(input.sessionPermissionScope),
  };
}

/**
 * Admission-time authority: resolve the CURRENT session permission
 * through the bound host authority read. A bound read that fails rejects
 * the spawn outright — a stale launch seed is never substituted for a
 * failed authoritative read. Without a bound read the launch seed
 * applies (direct-API/test compatibility).
 */
export async function resolveSpawnAuthorityAtAdmission(
  input: Parameters<typeof resolveSpawnAuthority>[0] & {
    agentName: string;
    resolveCurrentSessionPermissionScope?: () => Promise<string | undefined>;
  },
): Promise<{ ok: true; authority: SpawnAuthority } | { ok: false; error: string }> {
  if (!input.resolveCurrentSessionPermissionScope) {
    return { ok: true, authority: resolveSpawnAuthority(input) };
  }
  let currentSessionPermissionScope: string | undefined;
  try {
    currentSessionPermissionScope = await input.resolveCurrentSessionPermissionScope();
  } catch {
    return {
      ok: false,
      error: `Could not verify the current session permission for the ${input.agentName} subagent. No work was started.`,
    };
  }
  return {
    ok: true,
    authority: resolveSpawnAuthority({ ...input, sessionPermissionScope: currentSessionPermissionScope }),
  };
}

/**
 * Rebuild a delegating parent's visible text from its persisted chain rows
 * (ADR 0353 restart path): the opening brief recovered from its `Task` row,
 * then its own settled assistant text and direct steering input, in
 * transcript order. Child-report prompts are excluded, matching the live
 * capture (`captureDelegatingActivity` folds assistant text only).
 */
export function recoveredDelegatingVisibleEntries(
  transcript: readonly UiMessage[],
  parentChain: Pick<DelegationChain, "toolCallIds" | "agentName">,
): Array<{ role: "user" | "assistant"; content: string }> {
  // One linear pass through the same incremental selector the live paths
  // maintain: intermediate assistant text followed by tool rows is
  // progress and never enters; only a trailing direct reply per turn and
  // real steering entries survive. Built once per spawn authority
  // resolution and frozen by the caller — never rebuilt per query.
  const history = new VisibleParentHistory();
  const opening = originalTaskFromTranscript(transcript, parentChain);
  if (opening) history.appendUserText(opening);
  for (const row of selectChainRows(transcript, parentChain)) {
    if (row.role === "assistant") {
      history.appendAssistantRow(row, delegatingAssistantTextFromRow(row));
    } else if (row.role === "user" && row.steering === true) {
      const text = row.content.trim();
      if (text && text !== opening) history.appendUserText(row.content);
    } else if (row.role === "tool") {
      history.noteActivity();
    } else if (row.role === "system") {
      history.settleTurn();
    }
  }
  history.settleTurn();
  return history.snapshot();
}

/**
 * The shared acceptance consequence for an already-verified batch under one
 * determined direct owner: mark every existing record `deliveredToParent`,
 * then supersede its still-unconsumed ancestors scoped to that owner.
 * `ownerParentChainId` may be the empty string — it is still a determined
 * owner here. Whether an owner counts at all is entry policy, not this
 * helper's: the explicit receipt path passes its delegating record's
 * `delegateSessionId` verbatim (empty string included, as before), while
 * the implicit consumption path groups by truthy owners itself and marks
 * root-owned/empty-owner records without calling this helper. Callers also
 * own verification, timing, and the claim lifecycle (explicit never clears
 * a claim; implicit clears claims itself). `reportDelivered` is never set
 * here: that flag belongs to the program receipt (`markProgramDelivery`),
 * a different boundary.
 */
export function markAcceptedChildReportsDelivered(
  delegations: Map<string, DelegationRecord>,
  acceptedIds: readonly string[],
  ownerParentChainId: string,
  lookupChain: SupersessionChainLookup,
): void {
  const accepted: string[] = [];
  for (const id of acceptedIds) {
    const child = delegations.get(id);
    if (child) {
      child.deliveredToParent = true;
      accepted.push(id);
    }
  }
  if (accepted.length === 0) return;
  markSupersededAncestors(
    accepted.filter((id) => delegations.get(id)?.parentChainId === ownerParentChainId),
    [...delegations.values()],
    lookupChain,
    { ownerParentChainId },
  );
}

/**
 * Delivery-receipt acceptance for a delegating run's own accepted message
 * (ADR 0353): feed the already-in-history message to this run's receipt log
 * and mark the accepted batch's direct children delivered to this parent.
 * The run registers its TaskWait batches in its own log through the same
 * receipt seam the root uses, so a result pi drops or replaces never marks
 * these records. `lookupChain` is the session's chain registry view: chain
 * order is never re-derived from the records themselves.
 */
export function acceptDelegationReceipts(
  record: DelegationRecord,
  message: { role: string; content?: unknown; toolCallId?: string },
  delegations: Map<string, DelegationRecord>,
  accept: (message: { role: string; content?: unknown; toolCallId?: string }) => string[],
  lookupChain: SupersessionChainLookup,
): void {
  // The receipt log answers first (marking `reportDelivered` on its batch);
  // only this run's direct children take the nested acceptance consequence.
  // Without the supersession half, finalization would later re-deliver the
  // stale ancestor and re-wake a run that already consumed the newer report.
  // The owner is this record's `delegateSessionId` verbatim — empty string
  // included: this entry point has always superseded under it. (The implicit
  // path treats empty/undefined owners as no owner instead; that asymmetry
  // is entry policy.) The claim lifecycle is untouched here.
  const acceptedDirect = accept(message).filter(
    (id) => delegations.get(id)?.parentChainId === record.delegateSessionId,
  );
  if (acceptedDirect.length > 0) {
    markAcceptedChildReportsDelivered(delegations, acceptedDirect, record.delegateSessionId, lookupChain);
  }
}

/**
 * Direct-parent conversation rows for a child's `ReadParentConversation`:
 * the logical parent's own visible text, newest first, frozen at spawn;
 * root-parent history rows when there is no logical parent record.
 */
export function directParentConversationRows(
  logicalParentRecord: DelegationRecord | undefined,
  bound: number | undefined,
  fallback: () => Iterable<{ role: "user" | "assistant"; content: string }>,
): Iterable<{ role: "user" | "assistant"; content: string }> {
  const history = logicalParentRecord?.visibleHistory;
  return history && bound !== undefined ? history.rowsThrough(bound) : fallback();
}

/**
 * Every instruction this run and its chain received, as durable records
 * (ADR 0353 handoff): prior delivered directives carried forward, plus the
 * current task — the chain's opening instruction only when nothing came
 * before it.
 */
export function initialHandoffDirectiveRecords(
  toolCallId: string,
  task: string,
  priorDirectives: readonly DelegationHandoffDirective[] | undefined,
): DelegationHandoffDirective[] {
  const prior = priorDirectives ?? [];
  return [
    ...prior,
    {
      toolCallId,
      text: task,
      ...(prior.length ? {} : { opening: true }),
    },
  ];
}

/**
 * The one unconsumed-report predicate shared by explicit `TaskWait` and
 * implicit finalization (root idle-resume and delegating-parent child
 * reports): a report is consumable until its owning parent's acceptance
 * receipt marks it delivered, an implicit batch claims it, or a successor
 * supersedes it. Status never gates consumption — stopped and aborted
 * reports are delivered exactly like completed ones, so the parent model
 * integrates the abort instead of never learning of it.
 */
export function isUnconsumedReport(record: {
  deliveredToParent?: boolean;
  childReportClaimed?: boolean;
  reportSupersededBy?: string;
}): boolean {
  return (
    !record.deliveredToParent &&
    !record.childReportClaimed &&
    !record.reportSupersededBy
  );
}

/** One ancestor chain as owner resolution sees it: live record or persisted chain. */
export type AncestorWorktreeLookup = {
  worktreeKey?: string;
  parentChainId?: string;
  /** This chain verifiably executed in the session workspace (it owned no
   * worktree of its own). Recorded once at spawn — in the live record/chain
   * and in the persisted Task-row details alike — so the same fact reads
   * identically from a live record or a chain rebuilt after a restart. A
   * legacy row written before this fact existed carries no marker and stays
   * unverified: absence of a key alone never proves session execution. */
  sessionWorktree?: boolean;
};

export type AncestorWorktreeResolution =
  | { kind: "session" }
  | { kind: "owner"; worktreeKey: string }
  | { kind: "unverified"; ancestorChainId: string };

/**
 * Resolve the execution ancestor whose worktree owns a new writable
 * delegate's isolated worktree. Walks the ancestor chain through live
 * records and persisted chains alike (the lookup answers either), so a
 * restart or a pruned live record cannot strand the walk.
 *
 * What counts as verified, exhaustively: session-owned when there is no
 * delegation ancestor, or when some ancestor entry carries the
 * `sessionWorktree` fact — written at that chain's spawn, where a session
 * resolution with no worktree of its own is exactly the condition under
 * which it executed in the session workspace (induction over the spawn
 * path: root spawns qualify directly, descendants qualify only through a
 * session resolution, which itself required this fact on an ancestor).
 * Owner when some ancestor carries a `worktreeKey` (nearest such entry
 * wins). Anything else — a missing or cyclic link, or a chain that
 * terminates keyless and unmarked — is `unverified` and fails closed
 * instead of silently falling back to the session root.
 */
export function resolveAncestorWorktreeOwner(input: {
  ancestorChainId?: string;
  lookupChain: (chainId: string) => AncestorWorktreeLookup | undefined;
}): AncestorWorktreeResolution {
  const first = input.ancestorChainId;
  if (!first) return { kind: "session" };
  const visited = new Set<string>();
  let cursor: string | undefined = first;
  while (cursor) {
    if (visited.has(cursor)) return { kind: "unverified", ancestorChainId: cursor };
    visited.add(cursor);
    const entry = input.lookupChain(cursor);
    if (!entry) return { kind: "unverified", ancestorChainId: cursor };
    if (entry.worktreeKey) {
      return { kind: "owner", worktreeKey: entry.worktreeKey };
    }
    if (entry.sessionWorktree) {
      return { kind: "session" };
    }
    cursor = entry.parentChainId;
  }
  return { kind: "unverified", ancestorChainId: first };
}

/** Root-owned, current-turn, undelivered pending delegations (idle-resume set). */
export function isPendingCurrentTurnDelegation(
  record: DelegationRecord,
  turnId: string | undefined,
  turnEpoch: number,
): boolean {
  return (
    record.parentChainId === undefined &&
    record.parentTurnId === turnId &&
    record.startedEpoch === turnEpoch &&
    !record.reportDelivered &&
    isUnconsumedReport(record)
  );
}

/** Root-owned delegations started by the current turn and still running. */
export function isCurrentTurnDelegation(
  record: DelegationRecord,
  turnId: string | undefined,
  turnEpoch: number,
): boolean {
  return (
    record.parentChainId === undefined &&
    record.parentTurnId === turnId &&
    record.startedEpoch === turnEpoch &&
    record.status === "running"
  );
}

/** Records of the live parent turn, still running (idle-resume gate). */
export function currentTurnDelegationRecords(
  records: Iterable<DelegationRecord>,
  turnId: string | undefined,
  turnEpoch: number,
): DelegationRecord[] {
  return [...records].filter((record) =>
    isCurrentTurnDelegation(record, turnId, turnEpoch),
  );
}

/** Current-turn children whose report the parent has not seen yet. */
export function pendingCurrentTurnDelegationRecords(
  records: Iterable<DelegationRecord>,
  turnId: string | undefined,
  turnEpoch: number,
): DelegationRecord[] {
  return [...records].filter((record) =>
    isPendingCurrentTurnDelegation(record, turnId, turnEpoch),
  );
}

/** Recovery-cache input held from one settled live record (ADR 0353 fields included). */
export function settledDelegationInputFromRecord(
  record: DelegationRecord,
): SettledDelegationInput {
  return {
    delegationId: record.delegationId,
    parentToolCallId: record.parentToolCallId,
    agentName: record.agentName,
    modelId: record.modelId,
    thinkingLevel: record.thinkingLevel,
    status: record.status,
    startedAt: record.startedAt,
    ...(record.completedAt !== undefined ? { completedAt: record.completedAt } : {}),
    lastActivityAt: record.lastActivityAt,
    turns: record.result?.turns ?? record.turns,
    toolCalls: record.result?.toolCalls ?? record.toolCalls,
    ...(record.usage ? { usage: record.usage } : {}),
    ...(record.result?.throughput ? { throughput: record.result.throughput } : {}),
    ...(record.contextTokens !== undefined ? { contextTokens: record.contextTokens } : {}),
    ...(record.lastToolName ? { lastToolName: record.lastToolName } : {}),
    ...(record.resumedFrom ? { resumedFrom: record.resumedFrom } : {}),
    ...(record.parentDelegationId ? { parentDelegationId: record.parentDelegationId } : {}),
    ...(record.parentChainId ? { parentChainId: record.parentChainId } : {}),
    ...(record.userInterventions && record.userInterventions.length > 0
      ? { userInterventions: [...record.userInterventions] }
      : {}),
    ...(record.handoffCheckpoint ? { handoffCheckpoint: record.handoffCheckpoint } : {}),
    ...(record.handoffCheckpointError
      ? { handoffCheckpointError: record.handoffCheckpointError }
      : {}),
    ...(record.result?.error ? { error: record.result.error } : {}),
    ...(record.result?.report ? { report: record.result.report } : {}),
  };
}

/**
 * No-orphan cascade (ADR 0353): abort every still-running direct child of a
 * settling delegating run; each child's own settlement cascades in turn.
 */
export function abortRunningDirectChildren(
  records: Iterable<DelegationRecord>,
  parent: DelegationRecord,
): void {
  for (const child of records) {
    if (child.status === "running" && child.parentChainId === parent.delegateSessionId) {
      child.abort();
    }
  }
}

/**
 * Synchronous spawn admission (ADR 0353 fairness under parallel `Task`):
 * a spawn that is past every check but still awaiting seed/worktree
 * preparation holds a reservation, so the session concurrency cap and
 * the one-live-run-per-chain rule are decided atomically at reserve
 * time instead of racing the awaits that follow. The reservation is
 * released when the record registers (it then counts as running) or
 * when admission fails downstream (no record, no orphan worktree).
 */
export type SpawnAdmissionState = {
  reservations: number;
  chainKeys: Set<string>;
};

export function createSpawnAdmissionState(): SpawnAdmissionState {
  return { reservations: 0, chainKeys: new Set<string>() };
}

export function tryReserveSpawn(
  state: SpawnAdmissionState,
  runningCount: number,
  max: number,
  chainKey?: string,
): "ok" | "cap" | "chain" {
  if (chainKey && state.chainKeys.has(chainKey)) return "chain";
  if (runningCount + state.reservations >= max) return "cap";
  state.reservations += 1;
  if (chainKey) state.chainKeys.add(chainKey);
  return "ok";
}

export function releaseSpawnReservation(
  state: SpawnAdmissionState,
  chainKey?: string,
): void {
  if (state.reservations > 0) state.reservations -= 1;
  if (chainKey) state.chainKeys.delete(chainKey);
}

/** Drop oldest finished records past the retention cap; running stay. */
export function pruneFinishedDelegationRecords(
  records: Map<string, DelegationRecord>,
  maxRetained: number,
): void {
  const finished = [...records.values()]
    .filter((record) => record.status !== "running")
    .sort((left, right) => (left.completedAt ?? 0) - (right.completedAt ?? 0));
  const excess = finished.length - maxRetained;
  for (const record of finished.slice(0, Math.max(0, excess))) {
    records.delete(record.delegationId);
  }
}

/** Ids of every delegation still working; a resume of one is a queueing attempt. */
export function executingDelegationIds(records: Iterable<DelegationRecord>): string[] {
  return [...records].filter((record) => record.status === "running").map((record) => record.delegationId);
}

/** Records a program wait may target: explicit ids, else the pending set. */
export function recordsForProgramWaitQuery(
  records: Iterable<DelegationRecord>,
  pendingCurrentTurn: DelegationRecord[],
  query: { ids?: readonly string[] },
): DelegationRecord[] {
  if (query.ids && query.ids.length > 0) {
    const wanted = new Set(query.ids.map(String));
    return [...records].filter((record) => wanted.has(record.delegationId));
  }
  return pendingCurrentTurn;
}

/**
 * Abort running records owned by a previous turn. A run with no
 * recorded parent turn cannot report anywhere; leave it rather than
 * aborting work this turn never owned.
 */
export function abortStaleTurnDelegationRecords(
  records: Iterable<DelegationRecord>,
  turnId: string | undefined,
): void {
  for (const record of records) {
    if (record.status !== "running") continue;
    if (record.parentTurnId === undefined) continue;
    if (record.parentTurnId !== turnId) record.abort();
  }
}

/**
 * Abort running delegations, optionally limited to the live parent
 * turn so a parent failure cannot cancel a run an earlier turn started.
 */
export function abortRunningDelegationRecords(
  records: Iterable<DelegationRecord>,
  opts: { parentErrorInterrupted: boolean; onlyCurrentTurn: boolean; turnId: string | undefined },
): void {
  for (const record of records) {
    if (record.status !== "running") continue;
    if (opts.onlyCurrentTurn && record.parentTurnId !== opts.turnId) continue;
    record.parentErrorInterrupted = opts.parentErrorInterrupted;
    record.abort();
  }
}

/**
 * Caller-scope views over the live registry (ADR 0353): the delegating
 * caller a scoped tool call belongs to, its direct children, and the
 * direct-child predicate. Holds the registry by reference, so views
 * always read current records.
 */
export class DelegationScope {
  constructor(
    private readonly delegations: Map<string, DelegationRecord>,
    private readonly mutationOwners: Map<string, string>,
  ) {}

  callerRecordFor(toolCallId: string): DelegationRecord | undefined {
    const owner = this.mutationOwners.get(toolCallId);
    return owner ? this.delegations.get(owner) : undefined;
  }

  directChildrenOf(parent: DelegationRecord): DelegationRecord[] {
    return directChildrenOfRecords(this.delegations.values(), parent);
  }

  isDirectChildOf(
    record: DelegationRecord,
    caller: DelegationRecord | undefined,
  ): boolean {
    return isDirectChildOfRecord(record, caller);
  }
}
