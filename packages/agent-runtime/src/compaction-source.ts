/**
 * The durable line a checkpoint is generated from.
 *
 * A compaction replaces history the host has already written, so it can only be
 * phrased against the transcript that existed before the summary request. The
 * model request in between is when that transcript moves: a turn settles, a
 * steer is admitted, a rebuild commits. Reading the boundary again afterwards
 * and filing the checkpoint against it summarizes rows the summary never saw
 * and drops rows it did (#827 / ADR 0030 follow-up).
 *
 * So one read captures both halves of the fact — the durable rows and the
 * checkpoint chain — and every later step of the same operation reads that
 * capture instead of the live transcript. `CompactionSource` travels on the
 * checkpoint so the host can refuse an append whose prefix has changed, which
 * is the only remaining way the two can disagree.
 *
 * `SessionTranscript` stays the one projection of rows to provider entries; a
 * capture restores a second transcript over the persisted rows and reuses its
 * rules. Nothing here decides what a row means.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  CompactionSource,
  CompactionSourceSnapshot,
  ContextCompactionRecord,
  UiMessage,
} from "@pi-desktop/shared";
import { rebuildWindowMode, type ContextRebuildMode } from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import {
  hydrateAttachmentHistory,
  type AttachmentHistoryContext,
} from "./attachment-history.js";
import type { CompactionEntry, Entry } from "./pi-runtime-types.js";
import { buildSessionContext } from "./session-context.js";
import {
  SessionTranscript,
  type TranscriptRowReaders,
  type TranscriptWindow,
} from "./session-transcript.js";

/** The host method that serves one consistent durable read. */
export const COMPACTION_SOURCE_METHOD = "session.getCompactionSource";

/**
 * What one compaction operation read before it awaited the model.
 *
 * `messages` is the provider view of the captured rows, i.e. the context the
 * summary will be phrased against. `throughMessageId` is the boundary the
 * checkpoint is filed at, `source` the boundary the host will verify, and
 * `base` the checkpoint already in force there — never this runtime's live
 * state, which may have moved on.
 */
export type CompactionCapture = {
  /** The durable snapshot, or undefined for a host that serves no such read. */
  snapshot?: CompactionSourceSnapshot;
  /** Provider-safe entries of the captured line, base checkpoint included. */
  entries: Entry[];
  /** Provider view of the captured line, before the new checkpoint. */
  messages: AgentMessage[];
  /** Last row the checkpoint covers. */
  throughMessageId: string;
  /** Boundary recorded on the checkpoint; absent for a legacy capture. */
  source?: CompactionSource;
  /** Checkpoint in force at the captured boundary. */
  base?: ContextCompactionRecord;
  /**
   * Replayable entries through the boundary, counted in the captured row order.
   *
   * A live transcript identifies its rows the way the provider did, while the
   * durable row an append is filed against may carry another id. That count is
   * the same in both views, so it is what lets an install find the boundary
   * again; undefined when the boundary row is not in the capture at all.
   */
  boundaryOrdinal?: number;
  /**
   * The captured rows after one boundary, read by the same rules as the live
   * transcript. A rebuild or undo projects this window, so it sees the durable
   * rows rather than whatever this runtime appended since.
   */
  windowAfter: (entryId: string | undefined, mode?: ContextRebuildMode) => TranscriptWindow;
};

/** A capture that could not be taken, with the reason to report as-is. */
export type CompactionCaptureFailure = {
  ok: false;
  message: string;
  /** False when nothing may be installed from a later read instead. */
  recoverable: boolean;
};

export type CompactionCaptureResult =
  | { ok: true; capture: CompactionCapture }
  | CompactionCaptureFailure;

/**
 * Whether one reply is the durable read this runtime can phrase a checkpoint
 * against. A host that answers with anything else is not allowed to become one
 * by accident: an unchecked checkpoint is worse than a failed compaction.
 */
export function isCompactionSourceSnapshot(
  value: unknown,
): value is CompactionSourceSnapshot {
  if (!isRecord(value)) return false;
  if (!Array.isArray(value.messages) || !Array.isArray(value.compactions)) {
    return false;
  }
  if (!value.messages.every(isPersistedRow) || !value.compactions.every(isRecord)) {
    return false;
  }
  const source = value.source;
  if (source === null) return true;
  return (
    isRecord(source) &&
    typeof source.throughMessageId === "string" &&
    source.throughMessageId.length > 0 &&
    typeof source.prefixDigest === "string" &&
    typeof source.baseCheckpointId !== "undefined" &&
    (source.baseCheckpointId === null || typeof source.baseCheckpointId === "string")
  );
}

/**
 * Read the durable line, or hand back the reply exactly as the host gave it.
 *
 * `undefined` means the host does not serve the method (an older host), which
 * the caller resolves as a capture of its own live line; every other unusable
 * reply is an error, because inventing a boundary is the defect this read
 * removes.
 */
export async function readCompactionSourceSnapshot(
  host: { call: (method: string, params: Record<string, unknown>) => Promise<unknown> },
  sessionId: string,
): Promise<unknown> {
  return host.call(COMPACTION_SOURCE_METHOD, { sessionId });
}

/**
 * Who a capture is read for, and therefore which attachment form it carries.
 *
 * Both consumers share this one capture pipeline and the one hydrate core;
 * the policy only decides whether attachments are materialized into the
 * canonical model view before restore. `"summary"` (automatic compaction)
 * compresses the whole canonical view, so pasted bodies and image bytes are
 * restored exactly as resume restores them. `"rebuild"` (manual rebuild and
 * undo) keeps the compact traces a rebuild is defined to project.
 */
export type CompactionCaptureConsumer = "summary" | "rebuild";

export type CompactionCaptureOptions = {
  consumer?: CompactionCaptureConsumer;
  attachmentContext?: AttachmentHistoryContext;
};

/**
 * Restore the provider entries of one durable snapshot.
 *
 * The base checkpoint named by the snapshot is spliced at its own boundary, so
 * the same line the live transcript would produce is produced here — from rows
 * the host has, not rows this runtime happens to hold.
 */
export async function captureFromSnapshot(
  snapshot: CompactionSourceSnapshot,
  readers: TranscriptRowReaders,
  entryFor: (record: ContextCompactionRecord, seq: number) => CompactionEntry,
  options?: CompactionCaptureOptions,
): Promise<CompactionCaptureResult> {
  const source = snapshot.source;
  if (!source) {
    return {
      ok: false,
      message: "Compaction has no durable transcript boundary",
      recoverable: false,
    };
  }
  const transcript = new SessionTranscript(readers);
  // The summary consumer reads the canonical model view, so its rows are
  // materialized through the same hydrate core resume uses; every other
  // consumer restores the durable rows in their compact form. The snapshot
  // recorded on the capture stays the durable read either way.
  const rows =
    options?.consumer === "summary"
      ? await hydrateAttachmentHistory(snapshot.messages, options.attachmentContext ?? {})
      : snapshot.messages;
  transcript.restore(rows);
  const base = source.baseCheckpointId
    ? snapshot.compactions.find((record) => record.id === source.baseCheckpointId)
    : undefined;
  if (source.baseCheckpointId && !base) {
    // The chain the summary would carry forward is missing from the same read
    // that named it, so the two halves of the capture disagree already.
    return {
      ok: false,
      message: "Compaction source names a checkpoint the session no longer holds",
      recoverable: false,
    };
  }
  const entries = insertCheckpointEntry(
    transcript.entries(),
    base,
    {
      // The checkpoint is spliced at the boundary it was filed at, exactly as
      // the live path does (`entriesWithCompaction`): the rows between that
      // boundary and this read are the history it has not seen yet. Filing it
      // at the read's own boundary instead would hide those rows behind it and
      // make a summary of them impossible.
      throughMessageId: base?.throughMessageId ?? source.throughMessageId,
      ordinal: base
        ? transcript.replayableCountThrough(base.throughMessageId)
        : undefined,
    },
    entryFor,
  );
  if (entries === undefined) {
    return {
      ok: false,
      message: "Compaction source has no entry at its durable transcript boundary",
      recoverable: false,
    };
  }
  const ordinal = transcript.replayableCountThrough(source.throughMessageId);
  if (ordinal === undefined) {
    return {
      ok: false,
      message: "Compaction source has no row at its durable transcript boundary",
      recoverable: false,
    };
  }
  return {
    ok: true,
    capture: {
      snapshot,
      entries,
      messages: buildSessionContext(entries).messages,
      throughMessageId: source.throughMessageId,
      source,
      ...(base ? { base } : {}),
      boundaryOrdinal: ordinal,
      // The same window read the live transcript serves, over the rows this
      // capture holds: a rebuild or undo running from this capture projects
      // durable rows, not whatever this runtime appended since.
      // Acquisition is mapped to its window here too, so a `hybrid` read
      // sees the same visible-only rows a `message_flow` read sees.
      windowAfter: (entryId, mode) =>
        transcript.windowAfter(entryId, mode ? rebuildWindowMode(mode) : undefined),
    },
  };
}

/**
 * Insert the checkpoint entry that governs a line at its boundary.
 *
 * By row id first, because that is exact whenever the two views agree. Failing
 * that, by the ordinal the boundary was captured at: a live transcript records
 * a tool result under the provider's call id while the durable row may carry a
 * different one, and the position is the same in both. `undefined` means the
 * boundary cannot be located, so no caller guesses where the line ended.
 */
export function insertCheckpointEntry(
  entries: readonly Entry[],
  checkpoint: ContextCompactionRecord | undefined,
  anchor: { throughMessageId: string; ordinal?: number },
  entryFor: (record: ContextCompactionRecord, seq: number) => CompactionEntry,
): Entry[] | undefined {
  const copy = [...entries];
  if (!checkpoint) return copy;
  let index = copy.findIndex((entry) => entry.id === anchor.throughMessageId);
  if (index < 0 && anchor.ordinal !== undefined) {
    const ordinal = anchor.ordinal;
    if (ordinal < 1 || ordinal > copy.length) return undefined;
    index = ordinal - 1;
  }
  if (index < 0) return undefined;
  copy.splice(index + 1, 0, entryFor(checkpoint, index + 1));
  // Inserting mid-path breaks the seq/position correspondence the rest of the
  // runtime maintains. Renumber into fresh objects: the transcript's own entry
  // view must not be mutated through the copy.
  return copy.map((entry, seq) => (entry.seq === seq ? entry : { ...entry, seq }));
}

/** A persisted transcript row this capture can be restored from. */
function isPersistedRow(value: unknown): value is UiMessage {
  return isRecord(value) && typeof value.id === "string" && typeof value.role === "string";
}
