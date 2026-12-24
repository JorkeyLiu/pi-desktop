/**
 * The request-time frozen boundary of a busy, unanchored manual rebuild.
 *
 * A rebuild clicked while a session is busy does not run against the
 * transcript as it stands at click time — it queues and installs at the
 * next safe drain, by which time the turn it interrupted has finished and
 * the transcript has grown. Without a freeze, the drain-time capture would
 * project that finished work: a delegation report the model has yet to read
 * as a live tool result would be folded into a historical receipt instead.
 *
 * So the click freezes the maximum safe completed prefix of the transcript
 * window it read (synchronously, from the transcript window — never from
 * live agent state, which also carries the still-streaming assistant):
 *
 * - Ended turns are complete by construction and belong to the prefix.
 * - Inside the still-open turn, only closed work belongs: a settled
 *   assistant text, or an assistant tool-call batch whose every call has
 *   its result. An assistant/tool batch still in flight is excluded whole —
 *   the assistant and every result already returned for it — because
 *   projecting half a batch would either drop a result the model is about
 *   to answer or present a live call as finished history. The pending
 *   streaming assistant owns no transcript row yet, so it is excluded by
 *   absence; when it settles it arrives behind the boundary as raw suffix.
 * - Everything recorded after the freeze replays raw behind the installed
 *   checkpoint, exactly as messages after an explicit anchor do.
 *
 * Identity, not position, carries the freeze to the drain. Live tool
 * results are recorded under their provider call id while durable rows
 * carry their own row ids, so a tool result is keyed by `toolCallId`; user
 * and assistant rows keep one id in both views and are keyed by it. System
 * rows carry no stable identity across the two views — the durable line
 * persists them under freshly minted row ids, and some captures omit them
 * entirely — so they never enter the key sequence: segmentation still
 * reads them (a system row closes a turn), but identity matching walks
 * only the non-system messages, in order, on both sides. The baseline
 * checkpoint identity freezes alongside the cut: if an intervening
 * checkpoint changed the baseline before the drain, the freeze no longer
 * describes the window the drain reads and the rebuild fails explicitly
 * rather than widening to whatever the new window holds.
 *
 * Resolution is exact-prefix over that key sequence: the drain window's
 * non-system messages must begin with the frozen keys, message for
 * message. Any mismatch — a replaced row, a changed baseline, an empty
 * prefix — refuses; there is no ordinal fallback and no silent widening
 * to the drain-time whole.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  ContextCompactionRecord,
  ContextRebuildMode,
} from "@pi-desktop/shared";
import { segmentTranscriptTurns } from "./message-flow-projection.js";
import { contentBlocks, projectedCall } from "./task-flow-projection.js";

/** One raw window read, as the freeze and its resolution both consume it. */
export type FrozenWindow = {
  found: boolean;
  messages: readonly AgentMessage[];
  ids?: readonly string[];
};

/**
 * What a busy unanchored click froze, in identities that survive the trip
 * from the live transcript to the durable capture. `keys[i]` is the stable
 * identity of prefix message `i`; an empty `keys` is an empty or invalid
 * freeze and refuses at the drain. `currentTurnKeyIndex` is the prefix
 * index where the still-open turn began (its length when that turn
 * contributed nothing), recorded so a later steer cannot shift it.
 */
export type FrozenRebuildBoundary = {
  mode: ContextRebuildMode;
  /** Baseline checkpoint the prefix was read after, by id and boundary. */
  baselineCheckpointId?: string;
  baselineThroughMessageId?: string;
  keys: readonly string[];
  /** Identity of the last prefix message; absent on an empty freeze. */
  throughKey?: string;
  /** Prefix index of the open turn's first message, when one was open. */
  currentTurnKeyIndex?: number;
};

/** A freeze resolved against a drain window, in that window's own terms. */
export type ResolvedFrozenBoundary = {
  /** Index of the last frozen message in the drain window. */
  throughIndex: number;
  /** The drain window's own (durable) id for that message. */
  throughMessageId: string;
  /** The frozen open-turn start, carried through unchanged. */
  currentTurnStartIndex?: number;
};

/**
 * The stable identity one message carries in both the live transcript and
 * the durable capture, or `undefined` when the message cannot be keyed.
 * A tool result never keys by its record id — that id is the call id live
 * and a row id durably — but by the call it answers, which both views hold.
 */
function boundaryKey(message: AgentMessage, recordId: string | undefined): string | undefined {
  if (message.role === "toolResult") {
    const callId = (message as { toolCallId?: unknown }).toolCallId;
    return typeof callId === "string" && callId ? `toolResult:${callId}` : undefined;
  }
  return recordId ? `${message.role}:${recordId}` : undefined;
}

/** The tool-call id one result answers, or `undefined` when it records none. */
function answeredCallId(message: AgentMessage): string | undefined {
  const callId = (message as { toolCallId?: unknown }).toolCallId;
  return typeof callId === "string" && callId ? callId : undefined;
}

/**
 * Freeze the maximum safe completed prefix of one transcript window: every
 * ended turn, plus the closed prefix of the still-open turn. A window that
 * cannot be read, or whose prefix cannot be keyed by stable identity,
 * freezes empty — the drain then refuses explicitly instead of projecting
 * more than the click ever saw.
 */
export function freezeBusyRebuildBoundary(input: {
  mode: ContextRebuildMode;
  baseline?: Pick<ContextCompactionRecord, "id" | "throughMessageId">;
  window: FrozenWindow;
}): FrozenRebuildBoundary {
  const frozen: FrozenRebuildBoundary = {
    mode: input.mode,
    baselineCheckpointId: input.baseline?.id,
    baselineThroughMessageId: input.baseline?.throughMessageId,
    keys: [],
  };
  const { messages } = input.window;
  if (!input.window.found) return frozen;

  const { openTurn } = segmentTranscriptTurns(messages);
  let cut = messages.length;
  let currentTurnKeyIndex: number | undefined;
  if (openTurn) {
    currentTurnKeyIndex = openTurn.start;
    let index = openTurn.start;
    if (messages[index]?.role === "user") index += 1;
    while (index < messages.length) {
      const message = messages[index]!;
      if (message.role !== "assistant") break;
      const blocks = contentBlocks(message);
      // A toolCall block the projector rejects is a malformed batch, not
      // text-only progress: its completion cannot be established, so the
      // cut stops here and the whole batch stays out.
      const malformed = blocks.some(
        (block) =>
          typeof block === "object" &&
          block !== null &&
          (block as { type?: unknown }).type === "toolCall" &&
          projectedCall(block) === undefined,
      );
      if (malformed) break;
      const calls = blocks.flatMap((block) => {
        const call = projectedCall(block);
        return call ? [call] : [];
      });
      if (calls.length === 0) {
        index += 1;
        continue;
      }
      // A batch that reuses one call id cannot be completion-checked by
      // identity either: one recorded result would masquerade as answering
      // both calls. Exclude it whole rather than invent multiset semantics.
      if (new Set(calls.map((call) => call.id)).size !== calls.length) break;
      // One batch: the assistant plus the consecutive results that follow
      // it. It closes only when every call it issued has answered; a
      // partially returned batch stays out whole, results included.
      const answered = new Set<string>();
      let next = index + 1;
      while (next < messages.length && messages[next]!.role === "toolResult") {
        const callId = answeredCallId(messages[next]!);
        if (callId) answered.add(callId);
        next += 1;
      }
      if (!calls.every((call) => answered.has(call.id))) break;
      index = next;
    }
    cut = index;
  }

  const keys: string[] = [];
  for (let index = 0; index < cut; index += 1) {
    // System rows never enter the key sequence (see the module note): they
    // still shaped the cut above through segmentation, but they carry no
    // identity the drain window can be held to.
    if (messages[index]!.role === "system") continue;
    const key = boundaryKey(messages[index]!, input.window.ids?.[index]);
    // An unkeyable message invalidates the whole freeze rather than
    // trimming to a prefix the caller cannot validate at the drain.
    if (key === undefined) return frozen;
    keys.push(key);
  }
  frozen.keys = keys;
  frozen.throughKey = keys.at(-1);
  // The recorded current-turn start is a key-sequence index (non-system
  // messages before the open turn), so resolution can land it on the drain
  // window's own indexes whatever system rows that window carries.
  frozen.currentTurnKeyIndex =
    currentTurnKeyIndex === undefined
      ? undefined
      : messages
          .slice(0, currentTurnKeyIndex)
          .filter((message) => message.role !== "system").length;
  return frozen;
}

/**
 * Resolve a freeze against the drain-time window. The window's non-system
 * messages must begin with the frozen key sequence exactly — the same
 * messages, in the same identities — and the cut resolves to the drain
 * window's own index and durable id for the last frozen message. System
 * rows the drain window carries (under ids the live view never held, or
 * not at all) do not participate. Anything else is `undefined`, and the
 * caller fails the rebuild without creating or widening anything. The
 * frozen current-turn start lands on the drain index of the message its
 * key index names — never recomputed from the grown window's turns — so a
 * steer appended after the click cannot shift which turn the freeze split
 * at.
 */
export function resolveFrozenRebuildBoundary(
  frozen: FrozenRebuildBoundary,
  mode: ContextRebuildMode,
  window: FrozenWindow,
): ResolvedFrozenBoundary | undefined {
  if (frozen.mode !== mode || !window.found || frozen.keys.length === 0) {
    return undefined;
  }
  if (
    frozen.currentTurnKeyIndex !== undefined &&
    frozen.currentTurnKeyIndex > frozen.keys.length
  ) {
    return undefined;
  }
  // Drain indexes of the window's non-system messages, in order.
  const keyedIndexes: number[] = [];
  for (let index = 0; index < window.messages.length; index += 1) {
    if (window.messages[index]!.role !== "system") keyedIndexes.push(index);
  }
  if (keyedIndexes.length < frozen.keys.length) return undefined;
  for (let ordinal = 0; ordinal < frozen.keys.length; ordinal += 1) {
    const index = keyedIndexes[ordinal]!;
    if (boundaryKey(window.messages[index]!, window.ids?.[index]) !== frozen.keys[ordinal]) {
      return undefined;
    }
  }
  const throughIndex = keyedIndexes[frozen.keys.length - 1]!;
  const throughMessageId = window.ids?.[throughIndex];
  if (!throughMessageId) return undefined;
  return {
    throughIndex,
    throughMessageId,
    currentTurnStartIndex:
      frozen.currentTurnKeyIndex === undefined
        ? undefined
        : (keyedIndexes[frozen.currentTurnKeyIndex] ?? window.messages.length),
  };
}
