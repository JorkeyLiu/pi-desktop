import type { UiMessage } from "@pi-desktop/shared";
import {
  createRelevantRowsCache,
  relevantRowsIncremental,
  type RelevantRowsCache,
} from "./session-transcript-updates";
import { isTaskCallRow } from "./subagent-task-call";

/**
 * The `Task` calls of one messages snapshot, selected once for every
 * transcript provider that reads them.
 *
 * The title and chain-key providers resolve over the same conversation, so
 * each kept its own incremental filter and handed the index its own array —
 * and the index is keyed by the array it is handed, so one `Task` change
 * built it twice. The selection is now shared by source identity: the
 * shared result is held in a `WeakMap` keyed by the immutable messages
 * array, so the second provider for the same snapshot reuses the first
 * one's array (and its single index build), while a new snapshot — a
 * streamed frame, a settled row, a session switch — is a new key and
 * collects with the old one. Nothing here retains a snapshot strongly or
 * runs anything beyond the selection the providers already ran.
 *
 * Each provider still owns its incremental cursor: its cache decides which
 * blocks are re-filtered for a changed source, and the `WeakMap` only
 * dedupes the outcome when two cursors land on the same source. Providers
 * keep their previous-identity reuse on top, so an unchanged selection
 * still collapses to the array identity their memos already key on.
 */
const sharedSelections = new WeakMap<readonly UiMessage[], UiMessage[]>();

/** One provider's incremental cursor over the shared selection. */
export type SubagentTaskCallCache = RelevantRowsCache;

export function createSubagentTaskCallCache(): SubagentTaskCallCache {
  return createRelevantRowsCache();
}

/**
 * The `Task` call rows of `messages` — the same rows, in the same order,
 * `relevantRowsIncremental(messages, isTaskCallRow, cache)` selects — or the
 * array another provider already selected for this exact source.
 */
export function subagentTaskCallRows(
  messages: readonly UiMessage[],
  cache: SubagentTaskCallCache,
): UiMessage[] {
  const shared = sharedSelections.get(messages);
  if (shared) return shared;
  const selected = relevantRowsIncremental(messages, isTaskCallRow, cache);
  sharedSelections.set(messages, selected);
  return selected;
}
