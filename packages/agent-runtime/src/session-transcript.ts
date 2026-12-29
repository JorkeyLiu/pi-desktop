/**
 * The session's ordered transcript: the one owner of the records every context
 * view reads.
 *
 * A session's history arrives from two places — persisted rows read back at
 * launch, and frames the live run appends as they settle. Those used to be
 * parsed into two stores: a provider-filtered entry list that replay,
 * compaction and the task-flow projection read, and a side map of "visible"
 * assistant rows that only a message-flow rebuild consulted and re-inserted at
 * the window's edges afterwards. The same obvious fact — one row, one
 * position, carrying what the reader saw — was a decision every consumer had to
 * reproduce.
 *
 * This module records that fact once:
 *
 * - A record is one ordered row: its durable id, the message the row stands for,
 *   and the `@path` references its image blocks replaced. A stored message keeps
 *   the frame's own content and status; nothing is filtered out on the way in.
 * - `replayable` says whether provider replay may carry the record at all. A
 *   failed, interrupted or empty attempt is recorded with the text it showed and
 *   `replayable: false`; the failure field itself never travels, because the kept
 *   text is ordinary history rather than a frame the next request would refuse.
 * - Positions are array positions. A live row and the same row reloaded therefore
 *   land in the same place by construction, and a row that later became a real
 *   entry replaces the recorded failure in place instead of being replayed
 *   twice.
 * - `entries()` is the derived provider-safe view the compaction machinery
 *   needs — an ordered `MessageEntry[]` with seq and parent — not a second
 *   truth. `windowAfter()` is the rebuild's read: the ordered records after a
 *   boundary, with image references aligned to the messages it returns.
 *
 * The runtime stays the owner of what it alone knows — how a row becomes a
 * provider message (prompt content, the system journal, tool results, the bound
 * model frame) — and supplies those as readers. Filtering policy stays with each
 * consumer: ordinary replay and task flow keep reading the provider-safe view,
 * and the message-flow projection reads the window and decides what to say.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ContextRebuildMode, UiMessage } from "@pi-desktop/shared";
import { isRecord, timestampMs } from "./agent-messages.js";
import { isUserOriginTaskRow } from "./delegation-history.js";
import { restoreHostedSearchReplay } from "./hosted-search-replay.js";
import type { MessageEntry } from "./pi-runtime-types.js";
import { withResponseFinality } from "./response-finality.js";
import { orderSystemRows } from "./system-transcript-journal.js";
import {
  assistantRowMessage,
  carryToolCall,
  syntheticToolCarrier,
  type AssistantTransportIdentity,
} from "./transcript-row-messages.js";

/** One ordered transcript record: a row, its message, and its provenance. */
export type TranscriptRecord = {
  /** Durable row id, or the synthetic id of a carrier this transcript made. */
  id: string;
  /** The message as recorded; a visible-only record keeps its failure text. */
  message: AgentMessage;
  /** Whether provider replay may carry this record. */
  replayable: boolean;
  /** `@path` text of the image blocks this message replaced, when it replaced any. */
  imageReferences?: readonly string[];
};

/** An ordered read of the transcript after one boundary. */
export type TranscriptWindow = {
  /** False when the boundary row is gone, so no caller guesses where it ended. */
  found: boolean;
  messages: AgentMessage[];
  /** `imageReferences[i]` describes `messages[i]`; absent when it carried no link. */
  imageReferences: ReadonlyArray<readonly string[] | undefined>;
  /** Row id of `messages[i]`; lets a caller align a second window by id. */
  ids: string[];
};

/** The provider frame a persisted or settled assistant row is written in. */
export type TranscriptAssistantFrame = {
  api: AssistantMessage["api"];
  /** Provider identity a row replays under, from its persisted source. */
  providerFor: (row: Pick<UiMessage, "providerId">) => string;
  /** Model identity a row replays under, from its persisted source. */
  modelFor: (row: Pick<UiMessage, "modelId">) => string;
  /** The bound model's own identities, for a carrier this transcript synthesizes. */
  provider: string;
  model: string;
};

/**
 * What the transcript needs from the runtime that owns it: how one persisted row
 * becomes the message it stands for. Prompt content, the system journal,
 * tool-result identity, and the bound model frame are runtime facts; ordering,
 * failure rules, pairing, and window reads belong to this module.
 */
export type TranscriptRowReaders = {
  /** The journal message a persisted model-system row stands for. */
  systemRow: (row: UiMessage) => AgentMessage;
  /**
   * A user row as the prompt message it recorded, with the `@path` references
   * its image blocks replaced. `undefined` when the row held no context.
   */
  userRow: (
    row: UiMessage,
    timestamp: number,
  ) => { message: AgentMessage; imageReferences: readonly string[] } | undefined;
  /** A persisted tool row as the provider's tool result. */
  toolRow: (row: UiMessage, timestamp: number) => ToolResultMessage;
  /** The frame a persisted or settled assistant row is restored in. */
  assistantFrame: () => TranscriptAssistantFrame;
};

/**
 * Whether a row records a frame provider replay must refuse: a failure, an
 * interruption, or an error-marked attempt.
 *
 * Live settling and a restored launch ask this same question of the same row
 * shape, so the running session and the reloaded one agree on which assistant
 * rows are history and which are only text.
 */
function isVisibleOnlyRow(
  row: Pick<UiMessage, "status" | "isError" | "error">,
): boolean {
  return (
    row.status === "error" ||
    row.status === "aborted" ||
    row.isError === true ||
    row.error !== undefined
  );
}

/** Content blocks of one message, whatever shape its role uses. */
function contentBlocks(message: AgentMessage): unknown[] {
  const content: unknown = (message as { content?: unknown }).content;
  return Array.isArray(content) ? content : [];
}

/**
 * The identity a persisted row replays under: the source it recorded when it
 * has one, otherwise this session's bound model.
 */
function rowIdentity(
  row: Pick<UiMessage, "providerId" | "modelId">,
  frame: TranscriptAssistantFrame,
): AssistantTransportIdentity {
  return {
    api: frame.api,
    provider: frame.providerFor(row),
    model: frame.modelFor(row),
  };
}

/**
 * One persisted assistant row as the assistant message it stands for.
 *
 * The message is the same one every other reader of this row produces; what
 * this transcript adds is the hosted-search content parts a session replays
 * between reasoning and text, because grounding survives a restart only that
 * way (D120).
 */
function restoredAssistantMessage(
  row: UiMessage,
  timestamp: number,
  frame: TranscriptAssistantFrame,
): AssistantMessage {
  return assistantRowMessage(row, rowIdentity(row, frame), timestamp, {
    replay: restoreHostedSearchReplay(row.hostedSearch),
  });
}

/**
 * One persisted assistant row as the plain historical message a rebuild may
 * keep, or `undefined` when the row restored nothing a reader could see.
 *
 * The row's failure field never travels: the kept text is ordinary historical
 * assistant history, not a frame the next provider request would refuse.
 */
function visibleAssistantMessage(
  row: UiMessage,
  timestamp: number,
  frame: TranscriptAssistantFrame,
): AgentMessage | undefined {
  const message = restoredAssistantMessage(row, timestamp, frame);
  return message.content.length > 0 ? message : undefined;
}

/** Tool-call blocks one assistant message carries. */
function toolCallIds(message: AgentMessage): string[] {
  const ids: string[] = [];
  for (const block of contentBlocks(message)) {
    if (!isRecord(block) || block.type !== "toolCall") continue;
    if (typeof block.id === "string") ids.push(block.id);
  }
  return ids;
}

/**
 * The references a record holds once a later append states its own.
 *
 * What the record already held is never lost, and a reference stated twice is
 * kept once: a rebuild puts each path back exactly where the image block was,
 * so the order of the first record wins and only new paths are added.
 */
function fillImageReferences(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!incoming?.length) return existing;
  if (!existing?.length) return incoming;
  const added = incoming.filter((reference) => !existing.includes(reference));
  return added.length > 0 ? [...existing, ...added] : existing;
}

export class SessionTranscript {
  /** The ordered records. Positions are array positions; nothing re-inserts. */
  private readonly records: TranscriptRecord[] = [];
  /** Record index by id, so a repeat of one row updates it instead of doubling. */
  private readonly positions = new Map<string, number>();
  /** Provider-safe entries derived from the records; dropped on every change. */
  private cachedEntries?: MessageEntry[];

  constructor(private readonly readers: TranscriptRowReaders) {}

  /**
   * Restored-order boundary evidence from the last `restore`, keyed by
   * durable row id: how many replayable records sat at or before that row
   * in restored order (system rows reordered, synthetic carriers
   * included), or `null` when the row precedes every replayable record.
   * Rows that restored a record are answered by `replayableCountThrough`
   * directly; this map covers rows that restored nothing (a
   * whitespace-only failed attempt), whose position still divides the
   * restored line. It is the one ordering authority — captures consume
   * it instead of recounting the raw snapshot in snapshot order, which
   * disagrees wherever restore reorders or synthesizes.
   */
  private restoredBoundaryCounts = new Map<string, number | null>();

  /** Parse the persisted transcript this runtime launched with. */
  restore(history: readonly UiMessage[]): void {
    this.restoredBoundaryCounts.clear();
    const frame = this.readers.assistantFrame();
    /** The assistant a following tool row attaches its call to, if any. */
    let carrier: AssistantMessage | undefined;
    for (const row of orderSystemRows(history)) {
      // Subagent rows belong to the transcript and to review, never to the
      // parent's model context (ADR 0062): the parent only ever saw the `Task`
      // report, and replaying a delegate's messages would both contradict that
      // and reintroduce the context cost delegation exists to avoid.
      if (row.parentToolCallId) continue;
      // A user-origin continuation marker written by an earlier app version is
      // ledger, not a parent call: the parent never issued this `Task`, so its
      // model context must not see it. Chain replay still finds it through the
      // chain's tool call ids.
      if (isUserOriginTaskRow(row)) continue;
      const timestamp = Date.parse(row.createdAt) || Date.now();
      if (row.role === "system" && row.modelSystem) {
        carrier = undefined;
        this.put({ id: row.id, message: this.readers.systemRow(row), replayable: true });
      } else if (row.role === "user") {
        carrier = undefined;
        const built = this.readers.userRow(row, timestamp);
        if (!built) continue;
        this.put({
          id: row.id,
          message: built.message,
          replayable: true,
          ...(built.imageReferences.length > 0
            ? { imageReferences: built.imageReferences }
            : {}),
        });
      } else if (row.role === "assistant") {
        carrier = undefined;
        // A failed, interrupted or empty attempt stays in the transcript as the
        // text the reader saw. It is recorded where the row sits, so a rebuild
        // keeps its place without a second insert pass.
        if (isVisibleOnlyRow(row)) {
          const visible = visibleAssistantMessage(row, timestamp, frame);
          if (visible) this.put({ id: row.id, message: visible, replayable: false });
          continue;
        }
        // Kept even when empty: a call-only turn has no text of its own and
        // becomes the carrier for the tool rows that follow. Assistants that
        // end up with no content and no calls are dropped below.
        const assistant = restoredAssistantMessage(row, timestamp, frame);
        this.put({ id: row.id, message: assistant, replayable: true });
        carrier = assistant;
      } else if (row.role === "tool") {
        if (!row.toolCallId || !row.toolName) continue;
        if (!carrier) {
          // Tool row whose assistant row was lost (truncated branch): synthesize
          // a carrier so the call/result pair stays well-formed.
          carrier = syntheticToolCarrier(
            { api: frame.api, provider: frame.provider, model: frame.model },
            timestamp,
          );
          this.put({
            id: `${row.id}:carrier`,
            message: carrier,
            replayable: true,
          });
        }
        carryToolCall(carrier, row);
        this.put({
          id: row.id,
          message: this.readers.toolRow(row, timestamp),
          replayable: true,
        });
      }
    }
    this.dropEmptyAssistants();
    // Record the restored-order evidence for every ordered row, whether
    // it restored a record or not. Walking the records in restored order
    // alongside the ordered durable rows counts synthetic carriers
    // (recorded under `<rowId>:carrier`, before their tool row) and
    // reordered system rows exactly where they land; a row that restored
    // nothing keeps the count of the replayable records before it, and
    // `null` when none precede it — no positive splice ordinal exists.
    let replayableSoFar = 0;
    let recordIndex = 0;
    for (const row of orderSystemRows(history)) {
      if (!row.id) continue;
      if (this.records[recordIndex]?.id === `${row.id}:carrier`) {
        if (this.records[recordIndex]!.replayable) replayableSoFar += 1;
        recordIndex += 1;
      }
      while (
        recordIndex < this.records.length &&
        this.records[recordIndex]!.id === row.id
      ) {
        if (this.records[recordIndex]!.replayable) replayableSoFar += 1;
        recordIndex += 1;
      }
      this.restoredBoundaryCounts.set(
        row.id,
        replayableSoFar > 0 ? replayableSoFar : null,
      );
    }
  }

  /**
   * Record one live message provider replay may carry.
   *
   * A repeat of a row id keeps the message it was first recorded with: a row
   * that reached the transcript twice is the same row. What a later append
   * knows can still be filled in is its provenance — the `@path` text its image
   * blocks replaced — because a row may be admitted before its caller records
   * them. An attempt that settled as text first is promoted by
   * `appendAssistant`, never here.
   */
  appendMessage(
    id: string,
    message: AgentMessage,
    imageReferences?: readonly string[],
  ): void {
    if (!id) return;
    const position = this.positions.get(id);
    if (position === undefined) {
      this.put({
        id,
        message,
        replayable: true,
        ...(imageReferences?.length ? { imageReferences } : {}),
      });
      return;
    }
    const record = this.records[position]!;
    const references = fillImageReferences(record.imageReferences, imageReferences);
    // The message stays as recorded; only references it did not hold are added.
    // `entries()` derives from messages alone, so this leaves the cached view
    // valid and the same row is never replayed twice.
    if (references === record.imageReferences) return;
    this.records[position] = { ...record, imageReferences: references };
  }

  /**
   * Record one settled assistant frame with the row it settled as.
   *
   * The row decides the form, not the caller: a frame no provider replay may
   * carry is recorded as the visible text it showed, and a frame that showed
   * nothing is not recorded at all. The live settle and a restored launch
   * therefore agree by using one rule.
   */
  appendAssistant(id: string, frame: AgentMessage, row: UiMessage): void {
    if (!id) return;
    if (!isVisibleOnlyRow(row)) {
      // The settled row's durable finality rides its frame, so the live
      // transcript and a restored launch carry the same field. A copy when
      // the frame lacks it — pi's own message object is never mutated.
      this.put({ id, message: withResponseFinality(frame, row), replayable: true });
      return;
    }
    const visible = visibleAssistantMessage(
      row,
      Date.parse(row.createdAt) || Date.now(),
      this.readers.assistantFrame(),
    );
    if (!visible) {
      // A settled frame that showed nothing is not history (D446); dropping the
      // record keeps an empty attempt out of every projection.
      this.forgetVisible(id);
      return;
    }
    this.put({ id, message: visible, replayable: false });
  }
  /**
   * Promote one recorded assistant frame to durable finality, in place.
   *
   * Metadata only: the record keeps its position, replayability, and frame
   * content; the frame becomes a copy carrying `responseFinality: "final"`,
   * mirroring the host's same-content `non_final` -> `final` transition on
   * the persisted row. Runs before the terminal boundary's queued rebuild
   * capture reads this transcript, so the capture and the durable line —
   * fenced to durability by the host before it answers — name the same row.
   * Returns false when the row is unknown, not an assistant, or already
   * final; a missing record is never resurrected here.
   */
  promoteAssistantFinality(id: string): boolean {
    const position = this.positions.get(id);
    if (position === undefined) return false;
    const record = this.records[position]!;
    if (record.message.role !== "assistant") return false;
    if ((record.message as { responseFinality?: unknown }).responseFinality === "final") {
      return false;
    }
    this.records[position] = {
      ...record,
      message: withResponseFinality(record.message, { responseFinality: "final" }),
    };
    this.cachedEntries = undefined;
    return true;
  }
  /**
   * Record the model-system row a request boundary just persisted.
   *
   * The row's own anchors decide where it belongs: before the entry it
   * precedes, or at the end when it followed everything the transcript already
   * held. The session journal owns the row and its anchors; positions stay
   * here.
   */
  appendSystem(id: string, message: AgentMessage, beforeEntryId?: string): void {
    const position =
      beforeEntryId === undefined ? undefined : this.positions.get(beforeEntryId);
    if (!id || this.positions.has(id)) return;
    if (position === undefined) {
      this.put({ id, message, replayable: true });
      return;
    }
    this.records.splice(position, 0, { id, message, replayable: true });
    for (let index = position; index < this.records.length; index += 1) {
      this.positions.set(this.records[index]!.id, index);
    }
    this.cachedEntries = undefined;
  }

  /** Whether this exact message object is already recorded. */
  hasMessage(message: AgentMessage): boolean {
    return this.records.some((record) => record.message === message);
  }

  /** The provider-safe entry view, in transcript order. */
  entries(): MessageEntry[] {
    if (this.cachedEntries) return this.cachedEntries;
    const entries: MessageEntry[] = [];
    for (const record of this.records) {
      if (!record.replayable) continue;
      entries.push({
        type: "message",
        id: record.id,
        seq: entries.length,
        parentId: entries.at(-1)?.id ?? null,
        timestamp: timestampMs(record.message.timestamp),
        message: record.message,
      });
    }
    this.cachedEntries = entries;
    return entries;
  }

  /** The last durable boundary a checkpoint can be filed against. */
  throughEntryId(): string | undefined {
    return this.entries().at(-1)?.id;
  }

  /**
   * How many provider-safe records sit at or before `id`, or `undefined` when
   * the transcript does not hold that row.
   *
   * A checkpoint is filed against a durable row, and the same line may name it
   * differently in a live view — a tool result is recorded under the provider's
   * call id there, and a row id after a reload. The count of replayable records
   * through it is the one position both views agree on, so an install that
   * cannot find the row id can still find the boundary it divides.
   */
  replayableCountThrough(id: string): number | undefined {
    const position = this.positions.get(id);
    if (position === undefined) {
      // A row that restored nothing (a whitespace-only failed attempt)
      // has no record, but restore recorded where it divides the
      // restored line. `null` (before every replayable record) reads as
      // `undefined` here: no positive ordinal exists for such a
      // boundary, and callers that must distinguish "absent" from
      // "present but uncountable" use `restoredBoundaryOrdinal`.
      const restored = this.restoredBoundaryCounts.get(id);
      return restored === null || restored === undefined ? undefined : restored;
    }
    let count = 0;
    for (let index = 0; index <= position; index += 1) {
      if (this.records[index]?.replayable) count += 1;
    }
    return count;
  }

  /**
   * The restored-order replayable count through a durable row, for
   * capture boundaries: the record count when the row restored a record
   * or divides the restored line after at least one replayable record,
   * `null` when the row is in the restored line but precedes every
   * replayable record (no checkpoint can splice after it), and
   * `undefined` when the row is absent from the restore entirely.
   * Counts are in restored order — system rows reordered by the journal
   * and synthetic carrier records included — never raw snapshot order.
   */
  restoredBoundaryOrdinal(
    id: string,
  ): { ordinal: number } | { ordinal: null } | undefined {
    const counted = this.replayableCountThrough(id);
    if (counted !== undefined) return { ordinal: counted };
    if (this.positions.has(id)) return undefined;
    const restored = this.restoredBoundaryCounts.get(id);
    if (restored === undefined) return undefined;
    return { ordinal: restored };
  }

  /**
   * The ordered records after `entryId`, or the whole transcript when it is
   * `undefined`.
   *
   * `mode` names the projection that will read the window: only a message-flow
   * rebuild also reads the records provider replay refuses, because it keeps
   * what the session said rather than what the next request may carry.
   */
  windowAfter(
    entryId: string | undefined,
    mode?: ContextRebuildMode,
  ): TranscriptWindow {
    const start =
      entryId === undefined ? 0 : (this.positions.get(entryId) ?? -1) + 1;
    if (entryId !== undefined && start === 0) {
      return { found: false, messages: [], imageReferences: [], ids: [] };
    }
    const kept = this.records
      .slice(start)
      .filter((record) => record.replayable || mode === "message_flow");
    return {
      found: true,
      messages: kept.map((record) => record.message),
      imageReferences: kept.map((record) => record.imageReferences),
      ids: kept.map((record) => record.id),
    };
  }

  /**
   * Append one record, or update the record the same row id already produced.
   *
   * Keep-last on one row id: a retried attempt reuses its row, so the final
   * write is what the session said. Provider history is never demoted back to
   * text, and a visible-only record that became real history is replaced in the
   * position it already occupied.
   */
  private put(record: TranscriptRecord): void {
    const position = this.positions.get(record.id);
    if (position !== undefined) {
      const existing = this.records[position]!;
      if (existing.replayable && !record.replayable) return;
      this.records[position] = record;
      this.cachedEntries = undefined;
      return;
    }
    this.positions.set(record.id, this.records.length);
    this.records.push(record);
    this.cachedEntries = undefined;
  }

  /** Drop the text of a row that ended up showing nothing, never real history. */
  private forgetVisible(id: string): void {
    const position = this.positions.get(id);
    if (position === undefined || this.records[position]!.replayable) return;
    this.forget(id);
  }

  /** Remove one record and re-index the positions after it. */
  private forget(id: string): void {
    const position = this.positions.get(id);
    if (position === undefined) return;
    this.records.splice(position, 1);
    this.positions.delete(id);
    for (let index = position; index < this.records.length; index += 1) {
      this.positions.set(this.records[index]!.id, index);
    }
    this.cachedEntries = undefined;
  }

  /** An assistant with no content and no calls is not context. */
  private dropEmptyAssistants(): void {
    const empty = this.records
      .filter(
        (record) =>
          record.replayable &&
          record.message.role === "assistant" &&
          record.message.content.length === 0 &&
          toolCallIds(record.message).length === 0,
      )
      .map((record) => record.id);
    for (const id of empty) this.forget(id);
  }
}
