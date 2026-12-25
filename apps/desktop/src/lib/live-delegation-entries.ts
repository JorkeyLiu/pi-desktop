import type { TranscriptEntry } from "./assistant-turns";
import type { SnapshotSequence } from "./snapshot-collections";

/** Collect replies in the running turn across steering and compaction. */
/** A backward tail walk over one snapshot sequence generation. */
export function collectLiveDelegationEntries(
  history: SnapshotSequence<TranscriptEntry>,
  tail: TranscriptEntry | undefined,
  running: boolean,
): ReadonlyMap<string, true> {
  const live = new Map<string, true>();
  if (!running) return live;
  for (let index = history.length; index >= 0; index -= 1) {
    const entry = index === history.length ? tail : history.at(index);
    if (!entry) continue;
    if (entry.kind === "assistant-turn") {
      live.set(entry.id, true);
    } else if (entry.kind === "message") {
      const { message } = entry;
      if (message.role === "user" && message.steering) continue;
      if (message.role === "user" || message.role === "system") break;
    }
  }
  return live;
}
