import { positionOf, type MessageAttachment, type UiMessage } from "@pi-desktop/shared";
import { isAcceptedSubagentCall, messageThinking, type SubagentRunItem } from "./assistant-turns";
import { subagentOutcome, type SubagentOutcome } from "./subagent-topology";
import { isUserOriginTaskMarker } from "./subagent-actions";
import { isDelegationStartTool } from "./tool-display";
import { subagentChainCallIds } from "./subagent-chain";
import { delegateConcreteAgentName, delegateTaskAgent } from "./subagent-task-call";

/**
 * One user/assistant exchange of a delegate session.
 *
 * `attachments` are the images the sending side gave the child: they belong to
 * the turn's own user row, which has no text when the user sent images only.
 */
export type SubagentTranscriptTurn = {
  callId: string;
  messageId: string;
  task: string;
  attachments?: MessageAttachment[];
  /**
   * Whether this turn's prompt is drawn in the view the tab draws. The
   * prompt is the opening of that visible turn, never an independent
   * header: a visible child row brings its prompt with it, and so does an
   * accepted call that is still in flight, whose brief is on screen before
   * the delegate's first row. A settled call with no visible child draws
   * neither.
   */
  showPrompt: boolean;
  rows: SubagentRunItem[];
};

/**
 * A delegate's conversation as alternating turns: each Task call of the
 * delegation chain opens a turn with its `task` argument, followed by the
 * rows the delegate produced under that call.
 */
export type SubagentTranscript = {
  agentName?: string;
  turns: SubagentTranscriptTurn[];
};

function delegateTaskDescription(call: UiMessage): string {
  const args = call.toolArgs;
  if (!args || typeof args !== "object" || Array.isArray(args)) return "";
  const task = (args as { task?: unknown }).task;
  return typeof task === "string" ? task.trim() : "";
}

function requestedAgentName(call: UiMessage): string {
  return delegateTaskAgent(call);
}

/** Chain membership shared with metrics so both views agree (F4). */
function chainCallIds(messages: readonly UiMessage[], delegationId: string): Set<string> {
  return subagentChainCallIds(messages, delegationId);
}

/**
 * Build the delegate's transcript from the session messages.
 *
 * An executed Task call belongs to the delegation of `delegationId` when the
 * call identifies itself by that id — via its result payload, or via its own
 * call id while the runtime is still spawning — or when it resumed another
 * executed call of that chain. A rejected resume never started a run, so it
 * opens no turn. Turns appear in session order; each turn's rows are the messages
 * whose `parentToolCallId` names that call, mapped exactly like the
 * delegation card's run grouping. Returns null when no Task call matches, so
 * the tab can show its unavailable state instead of an empty conversation.
 */
export function buildSubagentTranscript(
  messages: readonly UiMessage[],
  delegationId: string,
  options: {
    /** Override the visible-children rule with a turn-specific decision. */
    promptVisible?: (call: UiMessage, rows: readonly SubagentRunItem[]) => boolean;
    /**
     * Delegation outcomes the caller already reconstructed (e.g. the tab
     * header's `collectDelegationStatuses`). A persisted `running` payload
     * counts as in flight only when this map has not reclassified it.
     */
    statuses?: ReadonlyMap<string, SubagentOutcome>;
  } = {},
): SubagentTranscript | null {
  const target = delegationId.trim();
  if (!target) return null;
  const calls = messages.filter(
    (message) =>
      message.role === "tool" &&
      isDelegationStartTool(message.toolName) &&
      Boolean(message.toolCallId),
  );
  // The chain is the connected component of resumed calls around the call
  // this delegation id names; shared with metrics so both views agree.
  const chain = chainCallIds(messages, target);
  if (chain.size === 0) return null;

  // One pass over the conversation builds everything the turns need: the rows
  // each Task call owns, the child-parent set acceptance reads, and the run's
  // own agent attribution. Child rows arrive after the call they belong to,
  // so acceptance is decided against the whole transcript: a rejected resume
  // never started a run and opens no turn. A scan per call would re-read
  // every row once per Task call.
  const childParents = new Set<string>();
  const childrenByCall = new Map<string, UiMessage[]>();
  // Attribution prefers what the delegate's own rows carried; a chain whose
  // delegate has not produced a row yet falls back to the requested agent.
  let runAgentName: string | undefined;
  for (const message of messages) {
    const parent = message.parentToolCallId;
    if (!parent) continue;
    childParents.add(parent);
    if (!runAgentName && message.agentName && chain.has(parent)) {
      runAgentName = message.agentName;
    }
    const owned = childrenByCall.get(parent);
    if (owned) owned.push(message);
    else childrenByCall.set(parent, [message]);
  }
  const requestedName = calls
    .filter((call) => chain.has(call.toolCallId as string))
    .map(requestedAgentName)
    .find(Boolean);
  // The same recorded-name fallback as every other surface: the name the
  // child's own rows carried, then a chain call's concrete recorded name
  // (projected facts or its result), then the earliest requested id.
  const concreteName = calls
    .filter((call) => chain.has(call.toolCallId as string))
    .map((call) => delegateConcreteAgentName(call))
    .find(Boolean);
  const agentName = runAgentName || concreteName || requestedName;
  const turns: SubagentTranscriptTurn[] = [];
  for (const call of calls) {
    const callId = call.toolCallId as string;
    if (!chain.has(callId)) continue;
    if (!isAcceptedSubagentCall(call, childParents.has(callId))) continue;
    const task = delegateTaskDescription(call);
    // A user continuation's `Task` marker is the parent ledger row for a run
    // the user started; its follow-up enters the child as a user row.
    const userOrigin = isUserOriginTaskMarker({ toolArgs: call.toolArgs });
    let seedRendered = false;
    let turnAttachments: MessageAttachment[] | undefined;
    const rows: SubagentRunItem[] = [];
    for (const message of childrenByCall.get(callId) ?? []) {
      if (message.role === "tool") {
        rows.push({ kind: "tool", message });
        continue;
      }
      // Persistent user rows the chain replay already owns (`steering`
      // echoes written by `TaskSteer`, and markers written by the retired
      // direct continuation) render as the user side here without changing
      // replay membership.
      if (message.role === "user") {
        const text = (message.content || "").trim();
        const attachments = message.attachments ?? [];
        // An image-only steer is a real user turn: empty text with an
        // attachment still has to render.
        if (!text && !attachments.length && !message.error) continue;
        // A continuation seeds the turn with the same text its `Task` marker
        // carries, so the turn's own user row already shows it; rendering the
        // seeded child row as well would show one follow-up twice. Images the
        // seed carries move to the turn itself, because the marker only holds
        // the follow-up text.
        if (userOrigin && !seedRendered && text === task) {
          seedRendered = true;
          if (attachments.length) turnAttachments = attachments;
          continue;
        }
        rows.push({ kind: "steering-user", message });
        continue;
      }
      // A delegate turn can carry reasoning and text at once, and both are
      // worth showing: the text is the only place its narration and report
      // exist.
      if (messageThinking(message)) rows.push({ kind: "thinking", message });
      if ((message.content || "").trim() || message.error) {
        rows.push({ kind: "answer", message });
      }
    }
    const identity = { callId, messageId: call.id };
    // A prompt is the opening of a turn that is on screen, and two facts
    // put a turn on screen: one of its child rows is in the projection, or
    // its call was accepted and is still in flight, so its brief is shown
    // before the delegate's first row. In flight is decided with the
    // caller's reconstructed statuses when supplied: a persisted
    // `running` payload on its own only means no settlement was observed,
    // so after a restart the header reconstruction (`turnLive: false`)
    // reclassifies it (e.g. `aborted`) and the prompt stays hidden, while a
    // user-origin run is exempt from that reconstruction upstream.
    // Acceptance itself was already decided above, so a failed start never
    // reaches here. A settled or reconstructed call with no visible child
    // still draws nothing: its prompt alone would be an orphan opening for
    // a turn the view does not contain. Callers may override this for their
    // own view, but the default is the one fact every surface shares.
    const showPrompt = options.promptVisible
      ? options.promptVisible(call, rows)
      : rows.length > 0 || subagentOutcome(call, options.statuses) === "running";
    const turn = turnAttachments
      ? { ...identity, task, attachments: turnAttachments, showPrompt, rows }
      : { ...identity, task, showPrompt, rows };
    // A turn with neither a prompt nor a row contributes nothing. An
    // override that hides the prompt but keeps rows is a caller's
    // deliberate choice, not the default.
    if (!showPrompt && !rows.length) continue;
    turns.push(turn);
  }

  // Turn order follows the single input-position reconciliation: a turn's
  // prompt/input position is its source Task row AS AN INPUT — the row's
  // own raw stamp (legacy rows: their effective position) — never the Task
  // row's parent-generation position. A resume Task still frozen on the
  // parent's original input carries parent key (1,20) while its child
  // input identity is `tool:<resumeId>` at raw 20; borrowing (1,20) would
  // sort the resume prompt above the previous run's output (3,4). The
  // accepted child echo position, when present, is the same fact: every
  // child row of the turn is anchored at the Task row's own stamp, so
  // reconciling the call row as an input and ordering turns by it (only
  // when every turn carries a position in this key) keeps one comparator.
  const turnInputPosition = (turn: SubagentTranscriptTurn) => {
    const call = calls.find((candidate) => candidate.toolCallId === turn.callId);
    if (!call) return undefined;
    // Input reconciliation: own stamp/effective coordinate as (pos, 0).
    // The served canonicalPosition/contextAnchor pair is the row's
    // PARENT-generation position and must not be borrowed here.
    if (typeof call.announceOrder === "number" && call.announceOrder > 0) {
      return { anchor: call.announceOrder, local: 0 };
    }
    if (typeof call.canonicalCoord === "number" && call.canonicalCoord > 0) {
      return { anchor: call.canonicalCoord, local: 0 };
    }
    // No raw/effective fact: fall back to the shared position derivation
    // only if it does not borrow a generation anchor — `positionOf`
    // without an anchor pair is exactly the own-position fact.
    const derived = positionOf(call);
    return derived && !call.contextAnchor && !call.canonicalPosition ? derived : undefined;
  };
  const positions = turns.map(turnInputPosition);
  const orderedTurns =
    turns.length < 2 || positions.some((pos) => pos === undefined)
      ? turns
      : turns
          .map((turn, index) => ({ turn, index, pos: positions[index]! }))
          .sort(
            (a, b) =>
              a.pos.anchor - b.pos.anchor || a.pos.local - b.pos.local || a.index - b.index,
          )
          .map(({ turn }) => turn);
  return {
    ...(agentName ? { agentName } : {}),
    turns: orderedTurns,
  };
}
/**
 * The stable baseline for the delegate tab's working indicator: the newest
 * child assistant reply's creation time.
 *
 * A child `message_start` mints a new assistant id (and `createdAt`) per reply
 * while `message_update` keeps the same id, so the newest reply's `createdAt`
 * resets once per reply and never per streaming token. It is data the tab
 * already holds, so remounting on the same transcript restores the same
 * elapsed instead of restarting at zero. Before the first reply there is no
 * baseline here; the caller falls back to the delegation's own timing.
 */
export function subagentLatestReplyStartedAt(
  messages: readonly UiMessage[],
  delegationId: string,
): number | undefined {
  const target = delegationId.trim();
  if (!target || messages.length === 0) return undefined;
  const chain = chainCallIds(messages, target);
  if (chain.size === 0) return undefined;
  let baseline: number | undefined;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    const parent = message.parentToolCallId;
    if (!parent || !chain.has(parent)) continue;
    const at = Date.parse(message.createdAt ?? "");
    if (!Number.isFinite(at)) continue;
    baseline = baseline === undefined ? at : Math.max(baseline, at);
  }
  return baseline;
}
