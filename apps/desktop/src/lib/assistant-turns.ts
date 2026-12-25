import type {
  ChildRunFacts,
  CanonicalPosition,
  ContextCompactionMark,
  HostedSearchRound,
  MessageUsage,
  UiMessage,
} from "@pi-desktop/shared";
import {
  addUsage,
  hostedSearchRounds,
  isChildRunFactsMessage,
  isProjectedChildMessage,
  positionOf,
} from "@pi-desktop/shared";
import { isDelegationStartTool } from "./tool-display";
import { isUserOriginTaskMarker } from "./subagent-actions";
import { delegationIdForMessage } from "./subagent-panel";
import { projectableCompactionMarks } from "./context-rebuild";
import { messageContentFacts } from "./transcript-summary";

export type AssistantActivityItem =
  | { kind: "thinking"; message: UiMessage }
  | {
      kind: "tool";
      message: UiMessage;
      /** Present on a `Task` call: what the delegate it spawned did. */
      delegate?: SubagentRun;
    }
  | {
      kind: "hostedSearch";
      message: UiMessage;
      /** One provider search round of the message; each round is a row. */
      round: HostedSearchRound;
    };

/** One row a delegate produced, in the order the delegate produced it. */
export type SubagentRunItem =
  | { kind: "thinking"; message: UiMessage }
  | { kind: "tool"; message: UiMessage }
  | { kind: "answer"; message: UiMessage }
  | { kind: "steering-user"; message: UiMessage };

/**
 * Everything one delegate did inside a single `Task` call (ADR 0062).
 *
 * Delegate rows arrive on the session stream interleaved with the parent's —
 * parallel delegates guarantee it — so they are collected by the `Task` call
 * that spawned them and rendered under it. That mirrors the model's view: the
 * parent only ever sees the report, never these rows.
 */
export type SubagentRun = {
  /** Definition name, when the runtime attributed the rows to one. */
  agentName?: string;
  items: SubagentRunItem[];
  /**
   * Whether any attributed row carried run facts (content, thinking, error,
   * or a tool row). For full rows this mirrors `items.length > 0`; for a
   * reduced child row it is the only signal that the delegate produced
   * anything, since no summary-only item is ever pushed. Callers gate the
   * Task card's open affordance for handle-less legacy runs on this.
   */
  hasChildRows?: boolean;
  /**
   * Whether the run's credited rows include an answer. Full rows already
   * carry it as an `answer` item; this is the channel a facts-carrying
   * segment contributes on a projected read, folded onto the chain's
   * latest call in session order — the canonical facts the report-hiding
   * reader consults instead of re-reading one row's facts.
   */
  hasAnswer?: boolean;
};

export type AssistantTurnPart =
  | { kind: "message"; message: UiMessage }
  | {
      kind: "activity";
      items: AssistantActivityItem[];
      endedAt?: string;
    };

export type AssistantTurnEntry = {
  kind: "assistant-turn";
  id: string;
  anchorId?: string;
  parts: AssistantTurnPart[];
};

export type TranscriptEntry =
  | { kind: "message"; message: UiMessage }
  | { kind: "compaction"; mark: ContextCompactionMark }
  | AssistantTurnEntry;

export function messageThinking(message: UiMessage): string {
  if (typeof message.thinking !== "string") return "";
  return message.thinking.trim() ? message.thinking : "";
}

/**
 * A direct continuation from the delegation's own tab is a ledger row, not a
 * parent call: the user typed the follow-up there, so the main transcript has
 * nothing to add — no card, no activity group, no turn. The row itself stays in
 * the session messages for the chain, the child transcript and persistence to
 * read (the runtime already keeps it out of the parent's model context), and
 * the `Task` card the work was first dispatched from keeps its own history.
 *
 * Only the user-origin shape is hidden. A `Task(resume …)` the parent model
 * issued itself is a parent call and keeps its card, and every `Task` row
 * without a user source is untouched.
 */
function isUserContinueMarker(message: UiMessage): boolean {
  if (message.role !== "tool" || !isDelegationStartTool(message.toolName)) {
    return false;
  }
  return isUserOriginTaskMarker({ toolArgs: message.toolArgs });
}

function isVisibleMessage(message: UiMessage): boolean {
  if (isUserContinueMarker(message)) return false;
  if (message.role === "system" && message.modelSystem) return false;
  return !(
    message.role === "assistant" &&
    !messageContentFacts(message).hasContent &&
    !messageThinking(message) &&
    !message.hostedSearch &&
    !message.error
  );
}

/**
 * Whether a message becomes a row of its own in the turn stream.
 *
 * Delegate rows are not transcript rows of their own: they hang off their
 * `Task` call, so they stay out of the turn stream and the minimap.
 */
export function isTranscriptRow(message: UiMessage): boolean {
  return !message.parentToolCallId && isVisibleMessage(message);
}

/** A `Task` start call belongs on the delegation card; parent thinking, workspace
 * tools, and lifecycle rows (TaskWait/TaskList/TaskStop) do not (D319). */
function isDelegationStartActivity(item: AssistantActivityItem): boolean {
  return item.kind === "tool" && isDelegationStartTool(item.message.toolName);
}

/**
 * The delegate-run items one attributed row contributes, in order. This is
 * the per-row rule `collectSubagentRuns` applies across the whole transcript;
 * an incremental tail append applies the same rule to just the new rows so
 * grouping never diverges from a full collection. Item kinds follow the row
 * role exactly as the collector does: tool rows are tool items, attributed
 * user rows are steering echoes, and every other attributed row contributes
 * its thinking and/or answer.
 */
export function delegateRunItems(message: UiMessage): SubagentRunItem[] {
  if (message.role === "tool") {
    return [{ kind: "tool", message }];
  }
  // Child steering echoes are attributed user rows (role=user under a Task
  // call), never delegate answers. They stay in the run so the chain keeps
  // its steering context, but render as the user side.
  if (message.role === "user") {
    if (messageContentFacts(message).hasContent || message.error) {
      return [{ kind: "steering-user", message }];
    }
    return [];
  }
  // A delegate turn can carry reasoning and text at once, and both are worth
  // showing: the text is the only place its narration and report exist.
  const items: SubagentRunItem[] = [];
  const thinking = messageThinking(message);
  if (thinking) items.push({ kind: "thinking", message });
  if (messageContentFacts(message).hasContent || message.error) {
    items.push({ kind: "answer", message });
  }
  return items;
}

/**
 * Whether one attributed row carries facts that make it a run row: exactly
 * the rows `delegateRunItems` turns into items under full facts. A reduced
 * child row carries no usable content, so its summary facts answer instead
 * (tool rows already produce an item above and need no summary reading).
 * This is the one rule both the full collector and the incremental append
 * stamp `SubagentRun.hasChildRows` from; no summary-only item is created.
 */
export function delegateRowHasRunFacts(message: UiMessage): boolean {
  if (delegateRunItems(message).length > 0) return true;
  if (!isProjectedChildMessage(message)) return false;
  const summary = message.childPayloadSummary!;
  if (message.role === "user") return summary.hasContent || Boolean(message.error);
  return summary.hasContent || summary.hasThinking || Boolean(message.error);
}

/**
 * Fold one facts-carrying `Task` row's credited child facts into its run:
 * the first agent name in session order, run presence, and answer presence
 * its omitted cold children would have contributed — without inventing
 * inline items. The one facts reader every builder seam shares (the full
 * collector and the incremental tail append), so the rules never fork.
 */
export function applyChildRunFacts(run: SubagentRun, facts: ChildRunFacts): void {
  if (facts.firstAgentName && !run.agentName) run.agentName = facts.firstAgentName;
  if (!run.hasChildRows && facts.hasRunFacts) run.hasChildRows = true;
  if (facts.hasAnswer) run.hasAnswer = true;
}

/** Delegate rows grouped by the `Task` call that produced them, chains merged. */
function collectSubagentRuns(
  messages: readonly UiMessage[],
): Map<string, SubagentRun> {
  const latestCall = chainLatestCalls(messages);
  const runs = new Map<string, SubagentRun>();
  const runFor = (parentCallId: string): SubagentRun => {
    const key = latestCall(parentCallId);
    let run = runs.get(key);
    if (!run) {
      run = { items: [] };
      runs.set(key, run);
    }
    return run;
  };
  for (const message of messages) {
    // A facts-carrying `Task` row contributes the run presence, first agent
    // name and answer presence its omitted cold children would have, without
    // inventing inline items. Processed in session order alongside child
    // rows, so a resume chain reads the first name across all its calls.
    // A facts row that is itself a nested child (parentToolCallId set) is
    // credited both to its own call's run (below) and, as an ordinary tool
    // run item, to the outer run via the child-row path.
    if (
      isChildRunFactsMessage(message) &&
      message.toolCallId &&
      isDelegationStartTool(message.toolName)
    ) {
      applyChildRunFacts(runFor(message.toolCallId), message.childRunFacts!);
    }
    const parent = message.parentToolCallId;
    if (!parent) continue;
    const run = runFor(parent);
    if (message.agentName && !run.agentName) run.agentName = message.agentName;
    for (const item of delegateRunItems(message)) run.items.push(item);
    if (!run.hasChildRows && delegateRowHasRunFacts(message)) run.hasChildRows = true;
  }
  return runs;
}

/**
 * The `details.delegationId` a `Task` result carries — the one field
 * `delegationChainMaps` indexes resume edges by. Exported so an incremental
 * append can read a new row's contribution with the same extraction the full
 * builder uses instead of duplicating the payload walk.
 */
export function detailsDelegationIdOf(message: UiMessage): string | undefined {
  const result = message.toolResult;
  const details =
    result && typeof result === "object" && !Array.isArray(result)
      ? (result as { details?: unknown }).details
      : undefined;
  const delegationId =
    details && typeof details === "object" && !Array.isArray(details)
      ? (details as { delegationId?: unknown }).delegationId
      : undefined;
  return typeof delegationId === "string" && delegationId ? delegationId : undefined;
}

/**
 * Whether a `Task` call's delegation identity is settled for chain purposes:
 * acceptance no longer depends on whether child rows exist. A call has
 * settled when it carries its own delegation handle or is actively spawning:
 * in each case `isAcceptedSubagentCall` returns the same verdict with or
 * without children. Every other call — including a failed start
 * (`error`/`denied`) with no handle — is unsettled here: its first child row
 * may be the evidence that accepts it and, for a resume call, retargets the
 * chain, so appending that child must re-run the full chain.
 */
export function isSettledSubagentCall(message: UiMessage): boolean {
  if (message.role !== "tool" || !isDelegationStartTool(message.toolName)) return false;
  const callId = message.toolCallId;
  if (!callId) return false;
  if (delegationIdForMessage(message) !== callId) return true;
  if (message.toolStatus === "running" || message.toolStatus === "preparing") return true;
  return false;
}

/**
 * Whether a `Task` row counts as an executed segment of a chain.
 *
 * A call counts when it carries the run's own identity — a delegation handle
 * distinct from its call id — or when it is still spawning (`running` or
 * `preparing` before the handle lands), or when its delegate left rows behind
 * (legacy executions recorded no handle). A call that reports no failure
 * keeps its old place even with neither yet: it is still pending or is a
 * result-less legacy row, never a proven request attempt. Only a failed start
 * — `error`/`denied` with no handle and no child rows — never started a run:
 * it seeds no chain and extends none, while a run that started and later
 * failed keeps its handle or its rows and stays in the chain.
 *
 * Every surface that walks resume edges shares this predicate — with the
 * child set each already collects in its own single pass — so the run
 * grouping, the resume links, the transcript index and the subagent transcript
 * agree on which calls count as executed without re-reading the transcript.
 */
export function isAcceptedSubagentCall(message: UiMessage, hasChildRun: boolean): boolean {
  if (message.role !== "tool" || !isDelegationStartTool(message.toolName)) return false;
  const callId = message.toolCallId;
  if (!callId) return false;
  if (delegationIdForMessage(message) !== callId) return true;
  if (message.toolStatus === "running" || message.toolStatus === "preparing") return true;
  if (hasChildRun) return true;
  // A facts-carrying row is the child-presence evidence on a projected read:
  // its cold children were omitted, so their facts are the run that ran.
  if (isChildRunFactsMessage(message) && message.childRunFacts!.hasRunFacts) return true;
  // A call that reports no failure is still pending or is a legacy row without
  // a recorded handle: only a failed start with no run behind it is excluded.
  return message.toolStatus !== "error" && message.toolStatus !== "denied";
}
/**
 * The delegation-chain structure of one transcript (ADR 0279).
 *
 * `callByDelegationId` maps each Task result's `delegationId` to the call that
 * returned it; `childOf` links an executed resumed call to the call it resumed
 * (a request attempt that never started a run extends no chain). Shared
 * by the delegation card grouping and the subagent transcript tab so both read
 * the same chain semantics from one place.
 */
export function delegationChainMaps(messages: readonly UiMessage[]): {
  callByDelegationId: Map<string, string>;
  childOf: Map<string, string>;
} {
  const callByDelegationId = new Map<string, string>();
  const childOf = new Map<string, string>();
  const childParents = new Set<string>();
  const resumed: { prior: string; next: string; message: UiMessage }[] = [];
  for (const message of messages) {
    if (message.parentToolCallId) childParents.add(message.parentToolCallId);
    if (isChildRunFactsMessage(message) && message.childRunFacts!.hasRunFacts && message.toolCallId) {
      childParents.add(message.toolCallId);
    }
    if (message.role !== "tool" || !isDelegationStartTool(message.toolName)) {
      continue;
    }
    const toolCallId = message.toolCallId;
    if (!toolCallId) continue;
    const delegationId = detailsDelegationIdOf(message);
    if (delegationId) {
      callByDelegationId.set(delegationId, toolCallId);
    }
    const args = message.toolArgs;
    const resume =
      args && typeof args === "object" && !Array.isArray(args)
        ? (args as { resume?: unknown }).resume
        : undefined;
    const prior =
      typeof resume === "string" && resume.trim()
        ? callByDelegationId.get(resume.trim())
        : undefined;
    if (prior) resumed.push({ prior, next: toolCallId, message });
  }
  // The gate runs after the pass: child rows arrive after the call they belong
  // to, so acceptance is only decided once the whole transcript is seen. A
  // request attempt that never started a run extends no chain: without this
  // the failed attempt would steal the resumed run's rows in the card grouping
  // and retarget its chain.
  for (const { prior, next, message } of resumed) {
    if (isAcceptedSubagentCall(message, childParents.has(next))) childOf.set(prior, next);
  }
  return { callByDelegationId, childOf };
}

// Map each Task call to the last call of its chain (ADR 0279): a resumed
// delegation is one delegate session continued by a later Task call, so the
// chain's rows all belong on the latest card, where they read as one
// continuing conversation rather than a card per call.
export function chainLatestCalls(
  messages: readonly UiMessage[],
): (toolCallId: string) => string {
  const { childOf } = delegationChainMaps(messages);
  const latest = new Map<string, string>();
  return (toolCallId: string): string => {
    const cached = latest.get(toolCallId);
    if (cached) return cached;
    let current = toolCallId;
    const seen = new Set<string>([current]);
    for (;;) {
      const next = childOf.get(current);
      if (!next || seen.has(next)) break;
      seen.add(next);
      current = next;
    }
    latest.set(toolCallId, current);
    return current;
  };
}

/**
 * Group provider-level assistant fragments and tool rows into user-level turns.
 * Providers end an assistant message before each tool call, but that transport
 * boundary is not a separate conversational response.
 *
 * `compactions` (oldest first) each produce a divider row right after the
 * message they cover, mirroring how the runtime splices its checkpoint entry
 * after the same anchor. A mark whose anchor is loaded but hidden (a
 * system/model-system row, an empty assistant fragment, a delegate row) has
 * no row of its own to follow, so it sits right after the nearest preceding
 * visible row — or leads the projection when the anchor precedes every
 * visible row. Only a mark whose anchor is not in the loaded messages at
 * all — rewritten, forked away, or outside this window — has nowhere to sit
 * and is dropped from this projection. A rebuilt checkpoint is drawn only
 * as its newest instance; every ordinary compaction keeps its row.
 */
export type TranscriptAppender = {
  appendMessage: (message: UiMessage) => void;
  closeTurn: () => void;
};

/**
 * The grouping step `buildTranscriptEntries` applies to every visible row, factored
 * so an in-order tail append can group just the new rows over the previous entries
 * instead of regrouping the whole history. The caller seeds the appender with the
 * turn the previous rows left open; because appending mutates that turn (pushing
 * parts and items, splitting trailing thinking), a caller reusing a published turn
 * must clone it first — the builder's freshly built turn needs no clone.
 */
export function createTranscriptAppender(args: {
  entries: TranscriptEntry[];
  turn?: AssistantTurnEntry;
  /**
   * The delegate run a tool row carries, when the caller collected them. The full
   * builder passes its runs; a tail-append caller passes nothing and must first
   * prove the appended tool row carries no delegate rows (see the projection's
   * append path), so omitting runs here can never change grouping.
   */
  delegateForTool?: (message: UiMessage) => SubagentRun | undefined;
}): TranscriptAppender {
  const entries = args.entries;
  let turn = args.turn;

  const ensureTurn = (message: UiMessage) => {
    if (turn) return turn;
    turn = {
      kind: "assistant-turn",
      id: message.id,
      parts: [],
    };
    entries.push(turn);
    return turn;
  };

  const pushActivity = (item: AssistantActivityItem) => {
    const current = ensureTurn(item.message);
    const last = current.parts[current.parts.length - 1];
    // A delegation card is only the Task fan-out. Mixing the parent's later
    // Read/Grep/thinking into that group painted them as subagent work (D319).
    if (
      last?.kind === "activity" &&
      last.items.length > 0 &&
      isDelegationStartActivity(last.items[0]) === isDelegationStartActivity(item)
    ) {
      last.items.push(item);
      return;
    }
    current.parts.push({ kind: "activity", items: [item] });
  };

  /**
   * A thought that follows the last tool result belongs to the prose beneath it,
   * not to the operation above it: it is the reasoning that answer was written
   * from. It leaves the operation group as its own sibling part, directly before
   * that prose, so the group above reads as the work and the thought reads as the
   * reply's own preamble. It stays one row with one disclosure of its own — this
   * is a change of place, never a copy.
   *
   * A thought followed by another tool stays where chronology put it: it is part
   * of preparing that call. A segment holding nothing but thoughts is already a
   * sibling and is left alone.
   */
  const releaseTrailingThinking = (current: AssistantTurnEntry) => {
    const last = current.parts[current.parts.length - 1];
    if (last?.kind !== "activity") return;
    let split = last.items.length;
    while (split > 0 && last.items[split - 1].kind === "thinking") split -= 1;
    if (split === 0 || split === last.items.length) return;
    current.parts[current.parts.length - 1] = {
      kind: "activity",
      items: last.items.slice(0, split),
    };
    current.parts.push({ kind: "activity", items: last.items.slice(split) });
  };

  const appendMessage = (message: UiMessage) => {
    if (message.role === "user" || message.role === "system") {
      turn = undefined;
      entries.push({ kind: "message", message });
      return;
    }

    if (message.role === "tool") {
      const delegate = args.delegateForTool?.(message);
      pushActivity({
        kind: "tool",
        message,
        ...(delegate ? { delegate } : {}),
      });
      return;
    }
    const current = ensureTurn(message);
    const thinking = messageThinking(message);
    if (thinking) pushActivity({ kind: "thinking", message });
    for (const round of hostedSearchRounds(message.hostedSearch)) {
      pushActivity({ kind: "hostedSearch", message, round });
    }
    const hasContent = messageContentFacts(message).hasContent;
    if (hasContent || !thinking || message.error) {
      // The thought that produced this prose reads as its preamble, not as one
      // more step of the work above it.
      if (hasContent) releaseTrailingThinking(current);
      current.parts.push({ kind: "message", message });
      if (!current.anchorId && hasContent) {
        current.anchorId = message.id;
      }
    }
  };

  return {
    appendMessage,
    closeTurn: () => {
      turn = undefined;
    },
  };
}

/**
 * Stamp each activity part that precedes a prose part with that prose part's
 * creation time, so a collapsed group can report when its work ended. Parts a
 * later append already stamped keep the same value when restamped.
 */
export function stampTranscriptActivityEnds(entries: readonly TranscriptEntry[]): void {
  for (const entry of entries) {
    if (entry.kind !== "assistant-turn") continue;
    for (let index = 0; index < entry.parts.length; index += 1) {
      const part = entry.parts[index];
      const next = entry.parts[index + 1];
      if (
        part.kind === "activity" &&
        next?.kind === "message" &&
        !part.items.some((item) => item.message.id === next.message.id)
      ) {
        part.endedAt = next.message.createdAt;
      }
    }
  }
}

/**
 * The single placement anchor one compaction mark resolves to.
 *
 * A busy rebuild files physically at the drain capture's tail
 * (`throughMessageId` and its coordinates) but projects only through the
 * frozen click-time cut, so when the record carries a distinct logical
 * id the logical tuple, then the logical scalar, then the logical id are
 * the placement anchor — never a mix with the physical coordinates.
 * Absent logical fields select the physical anchor exactly as before.
 */
export type CompactionPlacement = {
  anchorId: string;
  coord?: number;
  position?: CanonicalPosition;
};

function validPlacementPosition(value: CanonicalPosition | undefined): CanonicalPosition | undefined {
  return value &&
    Number.isSafeInteger(value.anchor) &&
    value.anchor > 0 &&
    Number.isSafeInteger(value.local) &&
    value.local >= 0
    ? { anchor: value.anchor, local: value.local }
    : undefined;
}

export function compactionPlacement(mark: ContextCompactionMark): CompactionPlacement {
  const logicalId = mark.logicalThroughMessageId;
  if (typeof logicalId === "string" && logicalId) {
    return {
      anchorId: logicalId,
      ...(typeof mark.logicalThroughCoord === "number" && Number.isFinite(mark.logicalThroughCoord)
        ? { coord: mark.logicalThroughCoord }
        : {}),
      ...(validPlacementPosition(mark.logicalThroughPosition)
        ? { position: validPlacementPosition(mark.logicalThroughPosition) }
        : {}),
    };
  }
  return {
    anchorId: mark.throughMessageId,
    ...(typeof mark.throughCoord === "number" && Number.isFinite(mark.throughCoord)
      ? { coord: mark.throughCoord }
      : {}),
    ...(validPlacementPosition(mark.throughPosition)
      ? { position: validPlacementPosition(mark.throughPosition) }
      : {}),
  };
}

/** Whether two marks resolve to the same placement anchor. */
export function compactionPlacementsEqual(
  previous: ContextCompactionMark,
  next: ContextCompactionMark,
): boolean {
  const a = compactionPlacement(previous);
  const b = compactionPlacement(next);
  return (
    a.anchorId === b.anchorId &&
    a.coord === b.coord &&
    a.position?.anchor === b.position?.anchor &&
    a.position?.local === b.position?.local
  );
}

/** The coordinate a row carries for compaction placement: its host canonical rank, else its announcement order. */
export function effectiveTranscriptCoord(message: UiMessage): number | undefined {
  if (typeof message.canonicalCoord === "number" && Number.isFinite(message.canonicalCoord)) return message.canonicalCoord;
  return typeof message.announceOrder === "number" && message.announceOrder > 0 ? message.announceOrder : undefined;
}

export function buildTranscriptEntries(
  messages: UiMessage[],
  compactions: readonly ContextCompactionMark[] = [],
): {
  entries: TranscriptEntry[];
  visible: UiMessage[];
} {
  const runs = collectSubagentRuns(messages);
  const visible = messages.filter(isTranscriptRow);
  const anchored = new Map<string, ContextCompactionMark[]>();
  const visibleIds = new Set(visible.map((message) => message.id));
  const positionById = new Map<string, number>();
  messages.forEach((message, index) => {
    if (!positionById.has(message.id)) positionById.set(message.id, index);
  });
  const leading: ContextCompactionMark[] = [];
  const addAnchored = (anchorId: string, mark: ContextCompactionMark) => {
    const marks = anchored.get(anchorId);
    if (marks) marks.push(mark);
    else anchored.set(anchorId, [mark]);
  };
  // Rebuilds describe the same earlier region each time, so only the newest
  // one is drawn; ordinary compaction rows all stay. Selection happens here,
  // before anchoring. An anchor that is loaded but hidden has no row to
  // follow, so its mark falls back to the nearest preceding visible row —
  // or leads the projection when no visible row precedes it; an anchor that
  // is not loaded at all still drops from this projection — unless its
  // placement anchor carries host coordinates, which place it (leading
  // when it precedes every visible row).
  const effectiveCoord = effectiveTranscriptCoord;
  for (const mark of projectableCompactionMarks(compactions)) {
    // Coord placement (host-stamped): place after last visible row with
    // coord <= the placement coord; lead when all defined visible coords exceed it.
    // Rows with undefined coord do not participate; if no visible row has a
    // defined coord, fall through to the exact legacy anchor logic below.
    // Tuple placement (current hosts): the placement position is the
    // host's authoritative projection of the anchor row's causal tuple,
    // read at projection time from the placement anchor id (the logical
    // cut for a busy rebuild, else `throughMessageId`). Place after the
    // last visible row whose tuple compares <= it; rows without a
    // position do not participate, and when no visible row has one we
    // fall through to the legacy scalar/anchor logic below.
    const placement = compactionPlacement(mark);
    const throughPosition = placement.position;
    if (
      throughPosition &&
      Number.isSafeInteger(throughPosition.anchor) &&
      throughPosition.anchor > 0 &&
      Number.isSafeInteger(throughPosition.local) &&
      throughPosition.local >= 0
    ) {
      let sawPosition = false;
      let tuplePredecessorId: string | undefined;
      for (const candidate of visible) {
        const position = positionOf(candidate);
        if (position === undefined) continue;
        sawPosition = true;
        if (
          position.anchor < throughPosition.anchor ||
          (position.anchor === throughPosition.anchor && position.local <= throughPosition.local)
        ) {
          tuplePredecessorId = candidate.id;
        }
      }
      if (sawPosition) {
        if (tuplePredecessorId) addAnchored(tuplePredecessorId, mark);
        else leading.push(mark);
        continue;
      }
    }
    if (placement.coord !== undefined) {
      let sawDefined = false;
      let predecessorId: string | undefined;
      for (const candidate of visible) {
        const coord = effectiveCoord(candidate);
        if (coord === undefined) continue;
        sawDefined = true;
        if (coord <= placement.coord) predecessorId = candidate.id;
      }
      if (sawDefined) {
        if (predecessorId) addAnchored(predecessorId, mark);
        else leading.push(mark);
        continue;
      }
    }
    if (visibleIds.has(placement.anchorId)) {
      addAnchored(placement.anchorId, mark);
      continue;
    }
    const anchorIndex = positionById.get(placement.anchorId);
    if (anchorIndex === undefined) continue;
    let predecessorId: string | undefined;
    for (let index = anchorIndex - 1; index >= 0; index -= 1) {
      const candidate = messages[index]!;
      if (isTranscriptRow(candidate)) {
        predecessorId = candidate.id;
        break;
      }
    }
    if (predecessorId) addAnchored(predecessorId, mark);
    else leading.push(mark);
  }
  const entries: TranscriptEntry[] = [];
  const appender = createTranscriptAppender({
    entries,
    delegateForTool: (message) =>
      message.toolCallId ? runs.get(message.toolCallId) : undefined,
  });
  const appendMessage = appender.appendMessage;

  for (const mark of leading) entries.push({ kind: "compaction", mark });

  for (const message of visible) {
    appendMessage(message);
    const marks = anchored.get(message.id);
    if (!marks) continue;
    // The row is a divider, so whatever turn it lands inside ends there and the
    // next assistant fragment opens a new one.
    appender.closeTurn();
    for (const mark of marks) entries.push({ kind: "compaction", mark });
  }

  stampTranscriptActivityEnds(entries);

  return { entries, visible };
}

/**
 * Whether two delegate runs render the same rows.
 *
 * `buildTranscriptEntries` rebuilds run objects on every message change, so
 * memoized activity groups cannot compare them by identity; without this a
 * delegate's rows would either never update or re-render on every tick.
 */
export function subagentRunsEqual(
  previous: SubagentRun | undefined,
  next: SubagentRun | undefined,
): boolean {
  if (previous === next) return true;
  if (!previous || !next) return false;
  if (
    previous.agentName !== next.agentName ||
    previous.hasChildRows !== next.hasChildRows ||
    previous.hasAnswer !== next.hasAnswer ||
    previous.items.length !== next.items.length
  ) {
    return false;
  }
  return previous.items.every(
    (item, index) =>
      item.kind === next.items[index].kind &&
      item.message === next.items[index].message,
  );
}

export function reuseReadonlyMap<K, V>(
  previous: ReadonlyMap<K, V> | undefined,
  next: ReadonlyMap<K, V>,
  valuesEqual: (left: V, right: V) => boolean = Object.is,
): ReadonlyMap<K, V> {
  if (!previous || previous.size !== next.size) return next;
  for (const [key, value] of next) {
    if (!previous.has(key) || !valuesEqual(previous.get(key) as V, value)) {
      return next;
    }
  }
  return previous;
}

function reuseActivityItem(
  previous: AssistantActivityItem | undefined,
  next: AssistantActivityItem,
): AssistantActivityItem {
  if (!previous || previous.kind !== next.kind || previous.message !== next.message) {
    return next;
  }
  if (previous.kind === "tool" && next.kind === "tool") {
    if (subagentRunsEqual(previous.delegate, next.delegate)) return previous;
    if (!next.delegate || !previous.delegate) return next;
    const items = next.delegate.items.map((item, index) => {
      const prior = previous.delegate?.items[index];
      return prior && prior.kind === item.kind && prior.message === item.message
        ? prior
        : item;
    });
    const delegate =
      previous.delegate.agentName === next.delegate.agentName &&
      previous.delegate.hasChildRows === next.delegate.hasChildRows &&
      previous.delegate.hasAnswer === next.delegate.hasAnswer &&
      previous.delegate.items.length === items.length &&
      items.every((item, index) => item === previous.delegate!.items[index])
        ? previous.delegate
        : { ...next.delegate, items };
    return delegate === previous.delegate ? previous : { ...next, delegate };
  }
  return previous;
}

function reuseTurnPart(
  previous: AssistantTurnPart | undefined,
  next: AssistantTurnPart,
): AssistantTurnPart {
  if (!previous || previous.kind !== next.kind) return next;
  if (previous.kind === "message" && next.kind === "message") {
    return previous.message === next.message ? previous : next;
  }
  if (previous.kind === "activity" && next.kind === "activity") {
    if (previous.endedAt !== next.endedAt) {
      const items = next.items.map((item, index) =>
        reuseActivityItem(previous.items[index], item),
      );
      return { ...next, items };
    }
    const items = next.items.map((item, index) =>
      reuseActivityItem(previous.items[index], item),
    );
    if (
      items.length === previous.items.length &&
      items.every((item, index) => item === previous.items[index])
    ) {
      return previous;
    }
    return { ...next, items };
  }
  return next;
}

function reuseTranscriptEntry(
  previous: TranscriptEntry | undefined,
  next: TranscriptEntry,
): TranscriptEntry {
  if (!previous || previous.kind !== next.kind) return next;
  if (previous.kind === "message" && next.kind === "message") {
    return previous.message === next.message ? previous : next;
  }
  if (previous.kind === "compaction" && next.kind === "compaction") {
    return previous.mark === next.mark ||
      (previous.mark.id === next.mark.id &&
        compactionPlacementsEqual(previous.mark, next.mark) &&
        previous.mark.generation === next.mark.generation &&
        previous.mark.summaryTokens === next.mark.summaryTokens &&
        previous.mark.summarized === next.mark.summarized &&
        previous.mark.fallback === next.mark.fallback)
      ? previous
      : next;
  }
  if (previous.kind === "assistant-turn" && next.kind === "assistant-turn") {
    if (previous.id !== next.id) return next;
    const parts = next.parts.map((part, index) =>
      reuseTurnPart(previous.parts[index], part),
    );
    if (
      previous.anchorId === next.anchorId &&
      parts.length === previous.parts.length &&
      parts.every((part, index) => part === previous.parts[index])
    ) {
      return previous;
    }
    return { ...next, parts };
  }
  return next;
}

/**
 * Keep object identity for unchanged transcript rows so memoized activity
 * groups can bail out when only the live tail token changed.
 */
export function reuseTranscriptEntries(
  previous: readonly TranscriptEntry[] | undefined,
  next: TranscriptEntry[],
): TranscriptEntry[] {
  if (!previous || previous.length === 0) return next;
  const shared = next.map((entry, index) =>
    reuseTranscriptEntry(previous[index], entry),
  );
  if (
    shared.length === previous.length &&
    shared.every((entry, index) => entry === previous[index])
  ) {
    return previous as TranscriptEntry[];
  }
  return shared;
}

export function assistantTurnMessages(
  entry: AssistantTurnEntry,
): UiMessage[] {
  return entry.parts.flatMap((part) =>
    part.kind === "message" ? [part.message] : [],
  );
}

/**
 * The rows these entries actually render, in transcript order.
 *
 * The minimap resolves a click by finding the marker's `data-minimap-id` node in
 * the scroller, so it must be built from the mounted entries rather than from
 * every loaded message (D261). Fed the full set while the transcript window
 * withholds older rows, it would draw dashes whose click target does not exist
 * and jump nowhere.
 */
export function transcriptEntryMessages(
  entries: readonly TranscriptEntry[],
): UiMessage[] {
  return entries.flatMap((entry) => {
    if (entry.kind === "message") return [entry.message];
    if (entry.kind === "assistant-turn") return assistantTurnMessages(entry);
    return [];
  });
}

export function assistantTurnTools(entry: AssistantTurnEntry): UiMessage[] {
  return entry.parts.flatMap((part) =>
    part.kind === "activity"
      ? part.items.flatMap((item) =>
          item.kind === "tool" ? [item.message] : [],
        )
      : [],
  );
}

export function assistantTurnContent(entry: AssistantTurnEntry): string {
  return assistantTurnMessages(entry)
    .map((message) => (message.content || "").trim())
    .filter(Boolean)
    .join("\n\n");
}

export function assistantTurnUsage(
  entry: AssistantTurnEntry,
): MessageUsage | undefined {
  const usages = assistantTurnMessages(entry).flatMap((message) =>
    message.usage ? [message.usage] : [],
  );
  if (usages.length === 0) return undefined;

  return usages.reduce<MessageUsage | undefined>((total, usage) => addUsage(total, usage), undefined);
}
