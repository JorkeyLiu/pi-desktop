import { preservePlanHistory } from "./plan-history";
import type { AgentEvent, AgentEventEnvelope, MessageAttachment, UiMessage } from "@pi-desktop/shared";
import type { ToolPreparationScope } from "@pi-desktop/shared";
import {
  insertMessageByAnnouncementOrder,
  isUnexecutedTool,
  locateInlineAttachmentPlacements,
  preserveAnnounceOrder,
  tagMessageAnnounceOrder,
  toolPreparationMatches,
  isChildRunFactsMessage,
  isProjectedChildMessage,
} from "@pi-desktop/shared";
import {
  getSessionMessageSnapshot,
  peekSessionMessageSnapshot,
  getSessionToolMessagePositions,
  registerSessionMessageAppend,
  registerSessionMessageInsert,
  registerSessionMessageReplacement,
  registerSessionMessageReplacements,
  registerSessionMessageRewrite,
  snapshotHasProjectedChildRows,
} from "./session-transcript-updates";
import { delegateChainDescription } from "./subagent-task-call";

type OptimisticFileReference = {
  path: string;
  name: string;
  kind?: "image" | "file" | "session";
  mimeType?: string;
  /** Large-text paste tokens travel inline in the text, not as attachments. */
  token?: string;
  /**
   * The `@path` text a resent message recorded for this attachment. Its own
   * path is the stored blob on that send, so only that text places it.
   */
  inlinePath?: string;
};

const OPTIMISTIC_USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_OPTIMISTIC_ECHO_DELAY_MS = 30_000;
const IMAGE_PATH_PATTERN = /\.(avif|bmp|gif|heic|jpe?g|png|tiff?|webp)$/i;

/**
 * The user row shown the moment a prompt is sent, before the host has
 * persisted or echoed it (D288). The host reuses `id`, so its echo replaces
 * this row in place; attachments show under their source path until the
 * durable row brings the session-scoped ref.
 */
export function optimisticUserMessage(
  id: string,
  content: string,
  fileReferences: readonly OptimisticFileReference[] = [],
  createdAt: string = new Date().toISOString(),
): UiMessage {
  // A plain file chip travels as `@path` text and needs no attachment row, but
  // an image chip is one: it also records where its path sits, so the row shows
  // the image in place before the durable echo arrives (D288).
  const rendered = fileReferences.flatMap((reference) => {
    const kind =
      reference.kind ??
      (IMAGE_PATH_PATTERN.test(reference.path) ? ("image" as const) : ("file" as const));
    return reference.token && kind !== "image" ? [] : [{ reference, kind }];
  });
  const spans = locateInlineAttachmentPlacements(
    content,
    rendered.map(({ reference }) => ({
      path: reference.path,
      inlinePath: reference.inlinePath,
    })),
  );
  const attachments: MessageAttachment[] = rendered.map(({ reference, kind }, index) => ({
    kind,
    name: reference.name,
    ref: reference.path,
    ...(reference.mimeType ? { mimeType: reference.mimeType } : {}),
    ...(spans[index] ? { inlinePath: spans[index].marker } : {}),
  }));
  return {
    id,
    role: "user",
    content,
    createdAt,
    status: "complete",
    ...(attachments.length ? { attachments } : {}),
  };
}

/**
 * Terminal projection for one `message_end` event.
 *
 * Native Pi sessions mint SDK entry ids when the message is appended, so the
 * live row streams under a provisional id and the terminal event names that id
 * in `replacesMessageId`. Only that exact row is re-keyed; a generic Desktop
 * terminal event carries no metadata and must leave every other row alone
 * (parallel delegate streams, replayed historical completions).
 */
export function projectMessageEnd(
  messages: UiMessage[],
  event: Extract<AgentEvent, { type: "message_end" }>,
): UiMessage[] {
  let next = messages;
  const replacesMessageId = event.replacesMessageId;
  if (replacesMessageId && replacesMessageId !== event.message.id) {
    const index = messages.findIndex(
      (message) =>
        message.id === replacesMessageId && message.role === "assistant",
    );
    if (index >= 0) {
      next = registerSessionMessageRewrite(messages, [
        ...messages.slice(0, index), ...messages.slice(index + 1),
      ]);
    }
  }
  const failed =
    event.message.status === "error" || event.message.status === "aborted";
  const empty =
    !(event.message.content || "").trim() &&
    !(event.message.thinking || "").trim();
  return failed && empty && !event.message.error
    ? removeLiveSessionMessage(next, event.message.id)
    : upsertLiveSessionMessage(next, event.message);
}

/**
 * Stamp a projected row with its envelope's announcement coordinate.
 *
 * Persistence stamps the assistant `message_end`, child-steer user rows, and
 * top-level steering user rows from the same envelope field, so a live row
 * and its durable row share one write-once coordinate and a reopen sorts
 * them identically. Every role is stamped: the coordinate is the single
 * ordering clock for live insertion and reload alike, including an ordinary
 * top-level user row whose boundary a late tool completion must not cross.
 * Stamping never adds ownership metadata, so an envelope parent cannot move
 * a user row into a subagent view — the row's own `parentToolCallId` still
 * decides that, and an envelope without a coordinate leaves the row as sent.
 */
export function tagProjectedMessageAnnouncement(
  message: UiMessage,
  envelope: Pick<AgentEventEnvelope, "announceOrder" | "contextAnchor">,
): UiMessage {
  return tagMessageAnnounceOrder(message, envelope);
}

/**
 * Apply a late regenerate-archive metadata update to a row already on screen.
 *
 * The archived root is a historical body and may use an id from before a
 * rewrite, so this projection only patches the host's revision stamp. It
 * appends nothing, replaces no content, and leaves order, status, and stream
 * state alone. Only a unique user row in the same revision family can stand in
 * for a rewritten id; an ambiguous or absent match is a no-op.
 */
export function projectMessageRevisionUpdated(
  messages: UiMessage[],
  event: Extract<AgentEvent, { type: "message_revision_updated" }>,
): UiMessage[] {
  let index = messages.findIndex(
    (message) => message.id === event.messageId && message.role === "user",
  );
  if (index < 0) {
    const family = messages.flatMap((message, position) =>
      message.role === "user" && message.revisionRootId === event.revisionRootId
        ? [position]
        : [],
    );
    if (family.length !== 1) return messages;
    [index] = family;
  }
  const existing = messages[index];
  if (
    existing.revisionRootId === event.revisionRootId &&
    existing.revisionCount === event.revisionCount &&
    existing.activeRevision === event.activeRevision
  ) return messages;
  const next = messages.slice();
  next[index] = {
    ...existing,
    revisionRootId: event.revisionRootId,
    revisionCount: event.revisionCount,
    activeRevision: event.activeRevision,
  };
  return registerSessionMessageReplacement(messages, next, index);
}

 // A tool row's transcript position is fixed at its first announcement.
 //
 // A call is announced once (tool_prepare, or its first tool_start /
 // message when it was never prepared) and completion, refresh, or replay
 // must never move it: tool_end rewrites the row's value, durable pages
 // arrive in finish order, and createdAt is re-stamped by completion and
 // replay, so none of them are a stable sort key. The live tail owns the
 // announcement order; a durable page owns only the rows the live tail does
 // not name. Rows the live tail owns keep the order the transcript already
 // showed; rows it does not name stay on the durable skeleton. Values keep
 // their own authority here — only positions are restored.
 //
 // The predicate names the skeleton rows the live tail may order: the main
 // merge passes rows the durable page holds, the delegate merge passes rows
 // the live tail names. Both transcript paths therefore share one position
 // authority instead of two contradictory order rules.
 export function orderRowsByLiveAnnouncement(
   merged: UiMessage[],
   liveOrder: ReadonlyMap<string, number>,
   liveOwnsPosition: (message: UiMessage) => boolean,
 ): UiMessage[] {
   const ownedPositions: number[] = [];
   for (const [index, message] of merged.entries()) {
     if (liveOwnsPosition(message) && liveOrder.has(message.id)) ownedPositions.push(index);
   }
   let ordered = true;
   for (let step = 1; step < ownedPositions.length; step += 1) {
     const previous = liveOrder.get(merged[ownedPositions[step - 1]].id) ?? 0;
     const current = liveOrder.get(merged[ownedPositions[step]].id) ?? 0;
     if (previous > current) {
       ordered = false;
       break;
     }
   }
   if (ordered) return merged;
   const sorted = ownedPositions
     .map((position) => merged[position])
     .sort(
       (left, right) => (liveOrder.get(left.id) ?? 0) - (liveOrder.get(right.id) ?? 0),
     );
   const next = merged.slice();
   ownedPositions.forEach((position, step) => {
     next[position] = sorted[step];
   });
   return next;
 }

/**
 * Collapse repeated transcript rows by their canonical message id.
 *
 * A retry or a stale page response can briefly put the same durable row in
 * both the live snapshot and the page being prepended. Keep the first
 * position, but use the last value, matching host-core's keep-last policy.
 */
export function dedupeSessionMessages(messages: UiMessage[]): UiMessage[] {
  if (getSessionMessageSnapshot(messages).unique) return messages;
  const positions = new Map<string, number>();
  let next: UiMessage[] | undefined;
  for (const [index, message] of messages.entries()) {
    const previous = positions.get(message.id);
    if (previous === undefined) {
      if (next) {
        positions.set(message.id, next.length);
        next.push(message);
      } else {
        positions.set(message.id, index);
      }
      continue;
    }
    if (!next) next = messages.slice(0, index);
    next[previous] = preserveChainDescription(message, next[previous]);
  }
  return next ? registerSessionMessageRewrite(messages, next) : messages;
}


/**
 * Carry a retained `Task` row's credited child-run facts across a same-id,
 * same-call reconstruction that arrived without them (live rebuilds, cache
 * merges). Facts never cross to another row or call: identity and call id
 * must both match. An explicit fresh full read does not route through here
 * (`preserveFullChildRows` keeps its replace semantics).
 */
export function preserveChildRunFacts(next: UiMessage, previous: UiMessage): UiMessage {
  if (next.childRunFacts !== undefined) return next;
  if (previous.id !== next.id || previous.toolCallId !== next.toolCallId) return next;
  if (!isChildRunFactsMessage(previous)) return next;
  return { ...next, childRunFacts: previous.childRunFacts };
}

/**
 * Carry a retained `Task` row's host `chainDescription` across a same-id,
 * same-call reconstruction that arrived without it (live rebuilds, cache
 * merges), like `preserveChildRunFacts`: the fact is display-only, read by
 * the title index and never written back — identity and call id must both
 * match, a non-empty fact on `next` always wins, and a blank previous fact
 * carries nothing. A fresh read that stamps a different title replaces it.
 */
export function preserveChainDescription(next: UiMessage, previous: UiMessage): UiMessage {
  if (delegateChainDescription(next)) return next;
  if (previous.id !== next.id || previous.toolCallId !== next.toolCallId) return next;
  if (!previous.toolCallId || !delegateChainDescription(previous)) return next;
  return { ...next, chainDescription: previous.chainDescription };
}
/**
 * Apply one live event message to a renderer-owned session snapshot without
 * rebuilding the whole transcript when the row is unchanged.
 */
export function upsertLiveSessionMessage(
  messages: UiMessage[],
  message: UiMessage,
): UiMessage[] {
  const normalized = dedupeSessionMessages(messages);
  const index = getSessionMessageSnapshot(normalized).positions.get(message.id);
  if (index === undefined) {
    // A new row takes its announcement-coordinate slot instead of the tail
    // whenever its coordinate precedes stamped tail rows (a completion that
    // arrives after the steering boundary it belongs before). A row without
    // a coordinate, or one behind a coordinateless barrier, appends exactly
    // as before and keeps the append fast path.
    const inserted = insertMessageByAnnouncementOrder(normalized, message);
    return inserted[inserted.length - 1] === message
      ? registerSessionMessageAppend(normalized, inserted)
      : registerSessionMessageRewrite(normalized, inserted);
  }
  if (normalized[index] === message) return normalized;
  const next = normalized.slice();
  next[index] = preserveChainDescription(preserveChildRunFacts(preservePlanHistory(
    preserveAnnounceOrder(message, normalized[index]),
    normalized[index],
  ), normalized[index]), normalized[index]);
  return registerSessionMessageReplacement(normalized, next, index);
}

/**
 * Show a call the model has named but not finished writing.
 *
 * The row is keyed by the call id, exactly like its executing row, so the same
 * row is edited in place when `tool_start` arrives. A call that already
 * started — or finished — keeps its own state: a late prepare frame never
 * downgrades an executing row.
 */
export function applyPreparingTool(
  messages: UiMessage[],
  prepared: UiMessage,
): UiMessage[] {
  const normalized = dedupeSessionMessages(messages);
  const index = getSessionMessageSnapshot(normalized).positions.get(prepared.id);
  if (index === undefined) return upsertLiveSessionMessage(normalized, prepared);
  const existing = normalized[index];
  if (existing.toolCallId !== prepared.toolCallId) {
    return upsertLiveSessionMessage(normalized, prepared);
  }
  if (!isUnexecutedTool(existing)) return normalized;
  const next = normalized.slice();
  next[index] = preserveChainDescription(preserveChildRunFacts(preservePlanHistory(
    preserveAnnounceOrder(
      { ...existing, ...prepared, createdAt: existing.createdAt || prepared.createdAt },
      existing,
    ),
    existing,
  ), existing), existing);
  return registerSessionMessageReplacement(normalized, next, index);
}

/**
 * Settle every live row for one call in place, or insert the completion where
 * its announcement coordinate belongs when no row stands for it yet.
 *
 * The foreground `tool_end` projection and the background cache projection
 * differ in exactly one respect: the foreground settles *every* physical row
 * whose `toolCallId` names the call — duplicates and non-tool rows included,
 * each merged with its own fields — while the background path settles only the
 * first running match through `upsertLiveSessionMessage`. Both publish through
 * the registered update paths, so the settled array keeps the tracked owner
 * and its blocks instead of starting a new snapshot. A completion whose id is
 * already present under a different call id appends as a duplicate row, like
 * the positional splice it replaces.
 */
export function completeLiveToolMessage(
  messages: UiMessage[],
  completed: UiMessage,
): UiMessage[] {
  const indices = getSessionToolMessagePositions(messages, completed.toolCallId ?? "").toArray();
  if (indices.length > 0) {
    const next = messages.slice();
    for (const index of indices) {
      const message = messages[index];
      next[index] = preserveChainDescription(preserveChildRunFacts(preserveAnnounceOrder(
        {
          ...message,
          ...completed,
          toolName: message.toolName ?? completed.toolName,
          toolArgs: message.toolArgs ?? completed.toolArgs,
          createdAt: message.createdAt || completed.createdAt,
        },
        message,
      ), message), message);
    }
    return registerSessionMessageReplacements(messages, next, indices);
  }
  // A completion with no live row takes its coordinate slot, not the tail:
  // its tool_start coordinate predates any steering boundary that arrived
  // while it was withheld.
  const inserted = insertMessageByAnnouncementOrder(messages, completed);
  if (inserted[inserted.length - 1] === completed) {
    return registerSessionMessageAppend(messages, inserted);
  }
  return registerSessionMessageInsert(messages, inserted, inserted.indexOf(completed));
}

/**
 * Start executing a call where its preparing row already stands.
 *
 * The call keeps the preparing row's id, position, and creation time, so the
 * preparing UI becomes the executing row in place instead of a second row
 * appended after whatever arrived while the arguments streamed — a steering
 * message, or another call of the same batch. A call that was never prepared
 * appends, as before.
 */
export function beginLiveToolExecution(
  messages: UiMessage[],
  executed: UiMessage,
): UiMessage[] {
  const normalized = dedupeSessionMessages(messages);
  const index = getSessionMessageSnapshot(normalized).positions.get(executed.id);
  if (index === undefined) return upsertLiveSessionMessage(normalized, executed);
  const existing = normalized[index];
  if (existing.toolCallId !== executed.toolCallId) {
    return upsertLiveSessionMessage(normalized, executed);
  }
  const next = normalized.slice();
  next[index] = preserveChainDescription(preserveChildRunFacts(preservePlanHistory(
    preserveAnnounceOrder(
      {
        ...existing,
        ...executed,
        // Execution owns the row from here on: the prepared-only marker never
        // survives into a running call.
        toolArgsComplete: undefined,
        createdAt: existing.createdAt || executed.createdAt,
      },
      existing,
    ),
    existing,
  ), existing), existing);
  return registerSessionMessageReplacement(normalized, next, index);
}

/**
 * Drop preparing rows that will never execute.
 *
 * Arguments can stop arriving without a call ever running: the model aborted,
 * the provider failed, the turn ended, or a retry replaced the attempt. Those
 * rows are not history — only executed calls are persisted — so they leave the
 * transcript with the attempt that produced them. Rows of another execution
 * (a parallel delegate, another turn) are untouched.
 */
export function clearLivePreparedTools(
  messages: UiMessage[],
  scope: ToolPreparationScope,
): UiMessage[] {
  const normalized = dedupeSessionMessages(messages);
  let dropped = false;
  const next = normalized.filter((message) => {
    if (!isUnexecutedTool(message) || !toolPreparationMatches(message, scope)) {
      return true;
    }
    dropped = true;
    return false;
  });
  return dropped ? registerSessionMessageRewrite(normalized, next) : normalized;
}

/** Replace only the acknowledged submission identity, never an equal-text row. */
export function reconcilePersistedUserMessage(
  messages: UiMessage[],
  optimisticMessageId: string,
  message: UiMessage,
): UiMessage[] {
  if (
    message.role !== "user" ||
    !messages.some((row) => row.id === optimisticMessageId && row.role === "user")
  ) return messages;
  return upsertLiveSessionMessage(
    registerSessionMessageRewrite(messages,
      messages.map((row) => row.id === optimisticMessageId ? message : row)),
    message,
  );
}

/**
 * Remove an in-memory row that was never durably useful (for example an empty
 * abort).
 */
export function removeLiveSessionMessage(
  messages: UiMessage[],
  messageId: string,
): UiMessage[] {
  const normalized = dedupeSessionMessages(messages);
  const index = getSessionMessageSnapshot(normalized).positions.get(messageId);
  if (index === undefined) return normalized;
  return registerSessionMessageRewrite(normalized, [
    ...normalized.slice(0, index), ...normalized.slice(index + 1),
  ]);
}

/**
 * Keep a full row over a reduced copy of itself when a cache boundary would
 * otherwise replace it wholesale. A reduced child row (`childPayloadSummary`)
 * is display-only shape; the untagged row the cache already holds for the
 * same id is strictly more usable, so a stale projected read can never
 * shadow it. Rows with no full counterpart pass through unchanged, and an
 * incoming array with no tagged rows keeps its identity.
 */
export function preserveFullChildRows(
  existing: readonly UiMessage[] | undefined,
  incoming: UiMessage[],
): UiMessage[] {
  // A registered incoming snapshot whose exact count proves no projected
  // rows skips the whole-history scan; presence (or unknown provenance)
  // keeps the conservative path below, which still scans.
  const incomingHasProjected =
    snapshotHasProjectedChildRows(peekSessionMessageSnapshot(incoming)) ??
    incoming.some(isProjectedChildMessage);
  if (!existing?.length || !incomingHasProjected) return incoming;
  const fullById = new Map<string, UiMessage>();
  for (const message of existing) {
    if (!isProjectedChildMessage(message)) fullById.set(message.id, message);
  }
  if (!fullById.size) return incoming;
  let next: UiMessage[] | undefined;
  for (const [index, message] of incoming.entries()) {
    const full = isProjectedChildMessage(message) ? fullById.get(message.id) : undefined;
    if (!full) {
      next?.push(message);
      continue;
    }
    next ??= incoming.slice(0, index);
    next.push(full);
  }
  return next ?? incoming;
}

/**
 * Treat a durable session read as a lower-water mark while live rows exist.
 *
 * Streaming assistant/tool rows are not persisted until their terminal event,
 * and a just-completed reply may still sit in the persistence outbox, so a
 * session opened during or right after a reply can receive a detail response
 * that is missing that tail. Keep those live rows. Completed rows from the
 * durable read remain authoritative when both sides contain the same id.
 *
 * The durable read is a bounded newest page (ADR 0120). A renderer that stayed
 * on the session already holds older live rows plus any optimistic/in-flight
 * tail. Those live-only rows must keep their chronological place: older ones
 * stay before the durable page, newer ones stay after it. Appending them after
 * the page would move the newest turn out of D261's trailing mounted window,
 * which is what made a just-sent prompt vanish on switch (D317).
 */
export function mergeLiveSessionMessages(
  durableMessages: UiMessage[],
  liveMessages: UiMessage[],
): UiMessage[] {
  const durable = dedupeSessionMessages(durableMessages);
  const liveNormalized = dedupeSessionMessages(liveMessages);
  if (liveNormalized.length === 0) return durable;
  if (durable.length === 0) return liveNormalized;

  const durableIds = new Set(durable.map((message) => message.id));
  const liveIndexById = new Map(
    liveNormalized.map((message, index) => [message.id, index]),
  );

  let firstSharedLive = -1;
  let lastSharedLive = -1;
  for (const [index, message] of liveNormalized.entries()) {
    if (!durableIds.has(message.id)) continue;
    if (firstSharedLive < 0) firstSharedLive = index;
    lastSharedLive = index;
  }

  const used = new Set<string>();
  // An optimistic prompt whose reconcile event was missed survives with its
  // temporary UUID id, so id-based merging can replay it next to the durable
  // echo (#1308). Content alone is not identity: only collapse an attachment-
  // free optimistic row when one same-text durable user row was persisted
  // shortly after that optimistic row. This keeps an older identical prompt
  // from hiding a newly submitted one.
  const matchedDurableUserIds = new Set<string>();
  const collapsedOptimisticIds = new Set<string>();
  for (const optimistic of liveNormalized) {
    if (
      optimistic.role !== "user" ||
      optimistic.status !== "complete" ||
      !OPTIMISTIC_USER_ID.test(optimistic.id) ||
      durableIds.has(optimistic.id) ||
      optimistic.attachments?.length
    ) continue;
    const optimisticTime = Date.parse(optimistic.createdAt ?? "");
    if (!Number.isFinite(optimisticTime)) continue;
    const candidates = durable
      .filter((message) =>
        message.role === "user" &&
        !message.attachments?.length &&
        !matchedDurableUserIds.has(message.id) &&
        message.content === optimistic.content,
      )
      .map((message) => ({
        message,
        delay: Date.parse(message.createdAt ?? "") - optimisticTime,
      }))
      .filter(({ delay }) => delay >= 0 && delay <= MAX_OPTIMISTIC_ECHO_DELAY_MS)
      .sort((left, right) => left.delay - right.delay);
    if (!candidates.length) continue;
    if (candidates.length > 1 && candidates[0].delay === candidates[1].delay) continue;
    matchedDurableUserIds.add(candidates[0].message.id);
    collapsedOptimisticIds.add(optimistic.id);
  }
  const merged: UiMessage[] = [];
  const push = (message: UiMessage) => {
    if (used.has(message.id)) return;
    if (collapsedOptimisticIds.has(message.id)) {
      used.add(message.id);
      return;
    }
    used.add(message.id);
    merged.push(message);
  };

  if (firstSharedLive > 0) {
    for (const message of liveNormalized.slice(0, firstSharedLive)) {
      if (!durableIds.has(message.id)) push(message);
    }
  }

  // A previous append-after-page merge left older live rows after the durable
  // window. Restore them in front when their timestamps precede the page.
  const windowStartAt = durable[0]?.createdAt;
  if (lastSharedLive >= 0 && windowStartAt) {
    for (const message of liveNormalized.slice(lastSharedLive + 1)) {
      if (durableIds.has(message.id)) continue;
      if (message.createdAt && message.createdAt < windowStartAt) {
        push(message);
      }
    }
  }

  for (const durableMessage of durable) {
    const liveIndex = liveIndexById.get(durableMessage.id);
    const live =
      liveIndex === undefined ? undefined : liveNormalized[liveIndex];
    // A reduced child row never overwrites its full counterpart, whichever
    // side of the merge supplied the full copy: the tagged row is shape-only.
    const preferLive =
      live !== undefined &&
      !isProjectedChildMessage(live) &&
      (isInFlightMessage(live) || isProjectedChildMessage(durableMessage));
    const mergedRow = preservePlanHistory(preferLive ? live : durableMessage, live);
    push(live
      ? preserveChainDescription(
          preserveChainDescription(
            preserveChildRunFacts(preserveChildRunFacts(mergedRow, durableMessage), live),
            durableMessage,
          ),
          live,
        )
      : mergedRow);
    // Live-only rows between two durable ids belong in the overlap. Trailing
    // rows after the last shared id wait until the durable page is complete
    // so a not-yet-cached user echo stays ahead of the streaming tail.
    if (liveIndex === undefined || liveIndex >= lastSharedLive) continue;
    for (
      let index = liveIndex + 1;
      index < liveNormalized.length && !durableIds.has(liveNormalized[index].id);
      index++
    ) {
      push(liveNormalized[index]);
    }
  }

  for (const message of liveNormalized) {
    if (used.has(message.id)) continue;
    push(message);
  }

  // Parallel calls are announced in prepare order, but a durable refresh can
  // persist them in start or finish order: B completing first lands B before
  // A in the durable page while the transcript already showed A/B. Shared
  // rows keep the order the transcript already showed (the live announcement
  // order); rows the durable page alone owns stay on the durable skeleton,
  // and durable values stay authoritative — only positions are restored.
  const liveOrder = new Map<string, number>();
  for (const [index, message] of liveNormalized.entries()) {
    if (!liveOrder.has(message.id)) liveOrder.set(message.id, index);
  }
  const ordered = orderRowsByLiveAnnouncement(merged, liveOrder, (message) =>
    durableIds.has(message.id),
  );

  const unchanged =
    ordered.length === durable.length &&
    ordered.every((message, index) => message === durable[index]);
  return unchanged ? durable : ordered;
}

function isInFlightMessage(message: UiMessage): boolean {
  return message.status === "streaming" || message.toolStatus === "running";
}

/**
 * Whether a durable session page already contains every live row.
 *
 * Live provenance can drop only after this is true. Assistant/tool rows are
 * not persisted until the outbox drains, so an idle switch that replaced the
 * snapshot with the durable page would drop replies that were already on
 * screen (D324).
 */
export function durableCoversLiveSessionMessages(
  durableMessages: UiMessage[],
  liveMessages: UiMessage[] | undefined,
): boolean {
  if (!liveMessages || liveMessages.length === 0) return true;
  const durableById = new Map(durableMessages.map((message) => [message.id, message]));
  // A reduced durable row does not cover a full live row of the same id: the
  // page holds only its shape, so live provenance (and its full copy) stays.
  return liveMessages.every((message) => {
    const durable = durableById.get(message.id);
    return durable !== undefined &&
      !(isProjectedChildMessage(durable) && !isProjectedChildMessage(message));
  });
}
