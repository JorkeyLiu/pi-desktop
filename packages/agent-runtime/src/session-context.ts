import { readSystemMessage } from "./system-transcript-journal.js";
/**
 * Project pi session entries into the model context.
 *
 * The runtime owns this synchronous projection because its transcript includes
 * desktop-only entries and persisted host checkpoints. It keeps the
 * `{ messages }` shape consumed by the agent loop.
 *
 * The slice-from-latest-compaction and compactionSummary-before-retainedTail
 * order preserve the behavior D203 depends on. Retained
 * reasoning turns (#296) sit between the summary and the user tail so strict
 * DeepSeek relays still see real thinking without replaying tool-call pairs.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { contextCompactionStrategy } from "@pi-desktop/shared";
import {
  createBranchSummaryMessage,
  createCompactionSummaryMessage,
} from "./pi-runtime-messages.js";
import type { Entry } from "./pi-runtime-types.js";
import {
  retainedReasoningFromDetails,
  retainedReasoningToMessages,
  type ReasoningReplayIdentity,
} from "./reasoning-replay.js";

/**
 * Failed, aborted, and deferred assistants are transcript rows, not context.
 * An assistant with no content blocks is not worth resending either: the
 * runtime never appends one live, a restored transcript drops them, and a
 * provider would reject or silently skip it (D446).
 */
function isContextMessage(message: AgentMessage): boolean {
  return (
    message.role !== "assistant" ||
    (message.stopReason !== "error" &&
      message.stopReason !== "aborted" &&
      message.stopReason !== "deferred" &&
      message.content.length > 0)
  );
}

/**
 * A rebuilt or restored view is priced from its own content.
 *
 * Provider usage recorded inside a task-flow projection measured the raw
 * context that projection replaced, and the raw rows an undo replays were sent
 * behind that projection's frame. Neither number describes the view being
 * installed, so replaying them would anchor the estimate on a context that no
 * longer exists (a rebuild reports the tokens it just removed, an undo prices
 * the restored payload at the shrunken view's cost) and the next automatic
 * boundary would compact from the same stale anchor. Rows recorded after the
 * boundary are ordinary entries, keep their usage, and re-anchor the estimate
 * as before; the persisted projection keeps its recorded usage untouched.
 */
export function withoutProviderUsage(messages: AgentMessage[]): AgentMessage[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || message.usage === undefined) {
      return message;
    }
    const replayed = { ...message } as AgentMessage & { usage?: unknown };
    delete replayed.usage;
    return replayed;
  });
}

export function buildContextEntries(pathEntries: readonly Entry[]): Entry[] {
  for (let index = pathEntries.length - 1; index >= 0; index--) {
    const entry = pathEntries[index];
    if (entry?.type === "compaction") {
      return [entry, ...pathEntries.slice(index + 1)];
    }
  }
  return [...pathEntries];
}

export function sessionEntryToContextMessages(
  entry: Entry,
  identity?: ReasoningReplayIdentity,
): AgentMessage[] {
  switch (entry.type) {
    case "message":
      return isContextMessage(entry.message) ? [entry.message] : [];
    case "compaction": {
      const hasSystemJournal = Boolean(
        entry.details &&
          typeof entry.details === "object" &&
          "systemMessageJson" in entry.details,
      );
      const strategy = contextCompactionStrategy(entry.details);
      // A task-flow rebuild is a deterministic projection of the
      // conversation, and its inverse restore is the compaction baseline plus
      // the raw messages that came after it. Both carry a fixed, non-narrative
      // summary marker the model must never read: the tail already holds every
      // message they decided on, so neither the marker nor retained reasoning
      // is replayed.
      if (strategy === "task_flow" || strategy === "context_restore") {
        const systemMessageJson = (entry.details as { systemMessageJson?: unknown })
          .systemMessageJson;
        return [
          ...(hasSystemJournal && typeof systemMessageJson === "string"
            ? [readSystemMessage(systemMessageJson)]
            : []),
          ...withoutProviderUsage(
            entry.retainedTail.filter(
              (message) =>
                isContextMessage(message) &&
                !(message.role === "system" && hasSystemJournal),
            ),
          ),
        ];
      }
      return [
        ...(entry.details && typeof entry.details === "object" && "systemMessageJson" in entry.details
          ? [readSystemMessage(entry.details.systemMessageJson)]
          : []),
        createCompactionSummaryMessage(
          entry.summary,
          entry.tokensBefore,
          entry.timestamp,
        ),
        ...(identity?.requiresCompletionsReasoningReplay === false
          ? []
          : retainedReasoningToMessages(
              retainedReasoningFromDetails(entry.details),
              entry.timestamp,
              identity,
            )),
        ...entry.retainedTail.filter((message) => isContextMessage(message) &&
          !(message.role === "system" && entry.details && typeof entry.details === "object" && "systemMessageJson" in entry.details)),
      ];
    }
    case "branch_summary":
      return entry.summary
        ? [
            createBranchSummaryMessage(
              entry.summary,
              entry.fromId,
              entry.timestamp,
            ),
          ]
        : [];
    case "custom":
      return [];
  }
}

export function buildSessionContext(
  pathEntries: readonly Entry[],
  identity?: ReasoningReplayIdentity,
): {
  messages: AgentMessage[];
} {
  return {
    messages: buildContextEntries(pathEntries).flatMap((entry) =>
      sessionEntryToContextMessages(entry, identity),
    ),
  };
}
