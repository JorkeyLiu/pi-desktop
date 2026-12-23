import { createHash } from "node:crypto";
import type {
  CompactionSource,
  CompactionSourceSnapshot,
  ContextCompactionRecord,
  UiMessage,
} from "@pi-desktop/shared";
import { COMPACTION_SOURCE_METHOD } from "./compaction-source.js";

/**
 * Test convenience only: a host `call` implementation that serves the durable
 * transcript read the runtime files a checkpoint against.
 *
 * A runtime test that fakes a host has to answer `session.getCompactionSource`
 * with the same line it handed the runtime, otherwise every compaction is
 * refused — which is the point of the read, not a test inconvenience. The line
 * here advances the way the host's own does: an accepted
 * `session.appendCompaction` joins the chain the next read reports, so a
 * captured boundary and a later append can still be compared against one
 * source of truth. Every other method answers `undefined`, exactly what the
 * existing fakes did.
 */
export type DurableTranscriptLine = {
  /** Persisted rows in row order. */
  messages: readonly UiMessage[];
  /** Durable checkpoints known before the first read. */
  compactions?: readonly ContextCompactionRecord[];
  /**
   * Model the host persisting the system rows the runtime itself writes through
   * `session.appendMessage`. Off by default so a test that does not care about
   * those rows keeps the line it declared; a turn test that compares the
   * capture against the runtime transcript turns it on, because Main stores
   * those rows and the durable line has to carry them.
   */
  persistSystemRows?: boolean;
};

/** Digest shape the host uses: every effective row through the anchor. */
function prefixDigest(messages: readonly UiMessage[], anchorIndex: number): string {
  const digest = createHash("sha256");
  for (const message of messages.slice(0, anchorIndex + 1)) {
    digest.update(JSON.stringify(message));
    digest.update("\n");
  }
  return `sha256:${digest.digest("hex")}`;
}

/**
 * The checkpoint in force at `anchorIndex`: the latest record whose own
 * boundary sits at or before the anchor. A record filed past the anchor is not
 * in force there, so it is never reported as a base.
 */
function checkpointInForce(
  messages: readonly UiMessage[],
  compactions: readonly ContextCompactionRecord[],
  anchorIndex: number,
): ContextCompactionRecord | undefined {
  let inForce: ContextCompactionRecord | undefined;
  for (const record of compactions) {
    const index = messages.findIndex((message) => message.id === record.throughMessageId);
    if (index >= 0 && index <= anchorIndex) inForce = record;
  }
  return inForce;
}

/**
 * The essential invariants the real host enforces on a source-bearing append
 * (`verify_compaction_source` in `crates/host-core/src/sessions.rs`): the
 * source must name the checkpoint's own boundary, its prefix digest must hash
 * the durable rows through that boundary as they now stand, and the base it
 * names must still be the checkpoint in force there. Returns the conflict
 * reason, or `undefined` when the append may proceed (a source-less legacy
 * record is always accepted, exactly as the host accepts it). A fake that
 * skipped this would happily file checkpoints the real host refuses — the
 * anchored-rebuild regression this exists to catch.
 */
export function verifyCheckpointAgainstLine(
  messages: readonly UiMessage[],
  compactions: readonly ContextCompactionRecord[],
  compaction: ContextCompactionRecord,
): string | undefined {
  const source = compaction.source;
  if (!source) return undefined;
  if (source.throughMessageId !== compaction.throughMessageId) {
    return "the checkpoint source names another boundary than the checkpoint";
  }
  const anchorIndex = messages.findIndex(
    (message) => message.id === source.throughMessageId,
  );
  if (anchorIndex < 0) {
    return "the transcript prefix this checkpoint covers changed since it was captured";
  }
  if (prefixDigest(messages, anchorIndex) !== source.prefixDigest) {
    return "the transcript prefix this checkpoint covers changed since it was captured";
  }
  const inForce = checkpointInForce(messages, compactions, anchorIndex);
  if ((source.baseCheckpointId ?? null) !== (inForce?.id ?? null)) {
    return "the checkpoint in force at this boundary changed since it was captured";
  }
  return undefined;
}

/** One consistent read of `line`, shaped like the host's reply. */
export function durableTranscriptSnapshot(line: {
  messages: readonly UiMessage[];
  compactions: readonly ContextCompactionRecord[];
}): CompactionSourceSnapshot {
  const messages = [...line.messages];
  const anchorIndex = messages.length - 1;
  const source: CompactionSource | null =
    anchorIndex < 0
      ? null
      : {
          throughMessageId: messages[anchorIndex]!.id,
          prefixDigest: prefixDigest(messages, anchorIndex),
          baseCheckpointId:
            checkpointInForce(messages, line.compactions, anchorIndex)?.id ?? null,
        };
  return { messages, compactions: [...line.compactions], source };
}

/** A mutable durable line plus the `call` a fake host answers it with. */
export function compactionSourceResponder(line: DurableTranscriptLine) {
  // The caller's arrays stay live on purpose: a test that models Main
  // persisting a row mid-turn appends it here, and the next read reports the
  // line as it stands — never a copy frozen at construction.
  const messages = line.messages as UiMessage[];
  // A caller that passes its own array keeps seeing accepted appends land in
  // it; without one the responder retains its own chain, exactly as the host
  // persists every accepted checkpoint for the next read.
  const compactions: ContextCompactionRecord[] =
    (line.compactions as ContextCompactionRecord[] | undefined) ?? [];
  return async (
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> => {
    if (method === COMPACTION_SOURCE_METHOD) {
      return durableTranscriptSnapshot({ messages, compactions });
    }
    if (method === "session.appendCompaction") {
      const compaction = params.compaction as ContextCompactionRecord | undefined;
      if (compaction) {
        const conflict = verifyCheckpointAgainstLine(messages, compactions, compaction);
        if (conflict) throw new Error(`CONFLICT: ${conflict}`);
        compactions.push(compaction);
      }
    }
    if (line.persistSystemRows && method === "session.appendMessage") {
      const message = params.message as { role?: string } | undefined;
      if (message?.role === "system") {
        messages.push({
          id: `persisted-system-${messages.length}`,
          role: "system",
          content: "",
          modelSystem: { version: 1, messageJson: JSON.stringify(message) },
          createdAt: new Date().toISOString(),
          status: "complete",
        });
      }
    }
    return undefined;
  };
}
