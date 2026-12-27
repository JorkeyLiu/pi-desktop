/**
 * Lazy full-history fetch for a delegation chain whose cold-start seed was
 * loaded under the host's `runtimeProjection` (expensive child tool bodies
 * excluded, shells marked with `childPayloadSummary`) or under the
 * independent delegation-run path (`delegationRuns` echoed true), which
 * omits the non-structural child rows outright and leaves no shells — so
 * such a chain is tracked as pending hydration and fetched on the same
 * terms, even with zero child rows in memory.
 *
 * The compact seed is enough for everything that only reads preserved facts:
 * parent context (child rows never enter it), recovered reports (final
 * assistant, structural `Task`/`TaskWait` rows), read-target stats, and the
 * resumable listing. Seeding a resumed run is the consumer that needs the
 * bodies (tool call/result pairs replay into the delegate's context), so it
 * fetches the whole chain here, on demand only, through the existing scoped
 * wire: `session.get` with `historyScope: { kind: "delegation", id }` and no
 * page limit returns every child row of the connected chain in physical
 * order plus the chain's `Task` rows as `historyContext`. An unknown id
 * answers `session: null` — that is a failed fetch, never an empty chain.
 *
 * Merging upgrades only rows that are still projected shells in memory:
 * a full row already in memory is newer live state (the fetch snapshot
 * was read earlier) and is never overwritten by its fetched counterpart.
 * Full rows the compact seed omitted are inserted next to their fetched
 * neighbours (anchored on the chain's `Task` rows when no fetched
 * neighbour is in memory); every other row — compact-only, parent, and
 * live rows appended after cold start — stays exactly where it was.

 * The fetch validates the answer before trusting it: a scoped reply's
 * echo id must be one of this chain's own aliases (the host echoes the
 * canonical first delegation/call id of the connected chain, which may
 * differ from the alias sent), a page that reports more rows beyond it
 * (`hasMoreBefore`/`hasMoreAfter`) is a partial answer and is refused,
 * and any still-projected row in the answer refuses the seed.
 */

import { isProjectedChildMessage, type UiMessage } from "@pi-desktop/shared";
import { isRecord } from "./agent-messages.js";
import {
  selectChainRows,
  type DelegationChain,
} from "./delegation-history.js";

/** The host method that serves scoped session reads. */
export const SESSION_GET_METHOD = "session.get";

/** Whether one row arrived stripped of its payload by the runtime projection. */
export function isProjectedChildRow(row: UiMessage): boolean {
  return isProjectedChildMessage(row);
}

/**
 * Whether seeding this chain from the in-memory transcript would replay a
 * stripped body. Only marked rows count: a genuinely empty tool result in a
 * full seed is legal history and must not trigger a fetch.
 */
export function chainRowsNeedFullHistory(
  transcript: readonly UiMessage[],
  chain: Pick<DelegationChain, "toolCallIds" | "agentName">,
): boolean {
  return selectChainRows(transcript, chain).some(isProjectedChildRow);
}

/**
 * Whether seeding this chain must lazy-fetch its authoritative scoped
 * history first. Two independent proofs, either one sufficient:
 *
 * - a marked shell is still in memory (the legacy `runtimeProjection`
 *   seed), or
 * - the chain is pending independent-boot hydration: the host's
 *   independent delegation-run path omitted its non-structural child
 *   rows without leaving shells, so the in-memory rows alone — even
 *   zero child rows, even rows appended live after boot — cannot prove
 *   the recorded history is complete. Membership clears only after a
 *   fetched merge replaces the shells, never on live appends.
 */
export function chainNeedsFullHistory(
  transcript: readonly UiMessage[],
  chain: Pick<DelegationChain, "toolCallIds" | "agentName" | "delegateSessionId">,
  pendingIndependentDelegationHistory: ReadonlySet<string>,
): boolean {
  return (
    pendingIndependentDelegationHistory.has(chain.delegateSessionId) ||
    chainRowsNeedFullHistory(transcript, chain)
  );
}

/**
 * The id a scoped fetch names: the chain's latest delegation id, else its
 * first, else its first `Task` call id. The host resolves any of them to the
 * whole connected chain and echoes the canonical id back.
 */
export function delegationFetchId(
  chain: Pick<DelegationChain, "latestDelegationId" | "delegationIds" | "toolCallIds">,
): string {
  return (
    chain.latestDelegationId ||
    chain.delegationIds[0] ||
    chain.toolCallIds[0] ||
    ""
  );
}

export type DelegationHistoryFetch = {
  /** Full child rows of the chain, in the host's physical order. */
  rows: UiMessage[];
};

/**
 * Fetch one chain's full child rows from the host. Throws with an actionable
 * message on every unusable answer — host error, `session: null` (unknown
 * chain), a partial page (`hasMoreBefore`/`hasMoreAfter`), a scoped echo
 * naming a different chain, or rows that are themselves still projected —
 * so a caller can refuse to seed instead of silently degrading to the
 * compact bodies.
 */
export async function fetchFullDelegationRows(
  host: { call: (method: string, params: Record<string, unknown>) => Promise<unknown> },
  sessionId: string,
  chain: DelegationChain,
): Promise<DelegationHistoryFetch> {
  const fetchId = delegationFetchId(chain);
  if (!fetchId) {
    throw new Error("the delegation chain has no recorded identity to fetch");
  }
  let reply: unknown;
  try {
    reply = await host.call(SESSION_GET_METHOD, {
      id: sessionId,
      historyScope: { kind: "delegation", id: fetchId },
    });
  } catch (error) {
    throw new Error(
      `loading the recorded delegation history failed (${error instanceof Error ? error.message : String(error)})`,
    );
  }
  const session = isRecord(reply) ? reply.session : undefined;
  if (!isRecord(session) || !Array.isArray(session.messages)) {
    throw new Error(
      "the host returned no delegation history for this chain (unknown or unavailable delegation)",
    );
  }
  // The request names no page limit, so a complete answer reports no more
  // rows on either side. A `hasMore*` flag means the host paged anyway:
  // seeding from a slice would silently drop recorded history, so refuse.
  if (session.hasMoreBefore === true || session.hasMoreAfter === true) {
    throw new Error(
      "the host returned only a partial page of the delegation history (more rows exist beyond this page)",
    );
  }
  const scope = session.historyScope;
  const scoped =
    isRecord(scope) && scope.kind === "delegation" && typeof scope.id === "string";
  if (!scoped) {
    // A host that predates scoped reads answers with the whole physical
    // transcript and no scope echo. Its bodies are full, so selecting this
    // chain's rows out of it is exact — but only trust that after proving
    // the rows really are this chain's, which the filter below does.
    const rows = session.messages.filter(isPersistedRow);
    const calls = new Set(chain.toolCallIds);
    const selected = rows.filter(
      (row) =>
        typeof row.parentToolCallId === "string" &&
        calls.has(row.parentToolCallId),
    );
    if (selected.some(isProjectedChildRow)) {
      throw new Error("the host returned still-reduced delegation rows");
    }
    return { rows: selected };
  }
  // The echo is canonical, not necessarily the alias sent: the host names
  // the connected chain by its first delegation id (or first call id when
  // the first segment recorded none). Any of the chain's own delegation
  // ids, call ids, or its latest delegation id is that chain; anything
  // else is a mis-scoped answer and must never seed this chain.
  const echoId = (scope as { id: string }).id;
  const aliases = new Set<string>([
    ...chain.delegationIds,
    ...chain.toolCallIds,
    ...(chain.latestDelegationId ? [chain.latestDelegationId] : []),
  ]);
  if (!aliases.has(echoId)) {
    throw new Error(
      `the host returned delegation history for a different chain (scope "${echoId}")`,
    );
  }
  const calls = new Set(chain.toolCallIds);
  const rows = session.messages.filter(
    (row): row is UiMessage =>
      isPersistedRow(row) &&
      // A scoped answer is already this chain's child rows; keep only rows
      // the host attributes to one of the chain's calls, so a mis-scoped
      // reply can never inject another chain's rows into the seed.
      typeof row.parentToolCallId === "string" &&
      calls.has(row.parentToolCallId),
  );
  if (rows.some(isProjectedChildRow)) {
    throw new Error("the host returned still-reduced delegation rows");
  }
  return { rows };
}

function isPersistedRow(value: unknown): value is UiMessage {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.role === "string" &&
    typeof value.content === "string" &&
    typeof value.createdAt === "string"
  );
}

/**
 * Merge fetched full rows into the in-memory transcript in place.
 *
 * A fetched row replaces the in-memory row of the same id only when the
 * in-memory row is still a projected shell and the fetched row is full:
 * the seed is the stale copy, so upgrading it loses nothing. A full row
 * already in memory is newer live state (the fetch snapshot was read
 * before whatever appended or settled it) and is kept verbatim — checked
 * by object identity in tests, not by content comparison.
 * Full rows the compact seed omitted are inserted in fetched order: after the nearest
 * preceding fetched neighbour already in memory, else before the nearest
 * following fetched neighbour in memory, else after the chain's latest
 * `Task` row in memory — the physical anchor every child row of a call
 * follows. Returns whether anything changed.
 */
export function mergeFetchedDelegationRows(
  transcript: UiMessage[],
  fetched: readonly UiMessage[],
  chain: Pick<DelegationChain, "toolCallIds">,
): boolean {
  if (fetched.length === 0) return false;
  let changed = false;
  const indexById = new Map<string, number>();
  transcript.forEach((row, index) => {
    if (!indexById.has(row.id)) indexById.set(row.id, index);
  });

  // Replacements first, in place, so neighbour anchors below see final rows.
  // Only a still-projected in-memory row is replaced, and only by a full
  // fetched row: a full in-memory row is newer live state than the fetch
  // snapshot and always wins; a projected fetched row never downgrades.
  for (const row of fetched) {
    if (isProjectedChildRow(row)) continue;
    const index = indexById.get(row.id);
    if (index !== undefined) {
      const current = transcript[index]!;
      if (current !== row && isProjectedChildRow(current)) {
        transcript[index] = row;
        changed = true;
      }
    }
  }

  const calls = new Set(chain.toolCallIds);
  const taskAnchor = (): number => {
    let anchor = -1;
    transcript.forEach((row, index) => {
      if (
        row.role === "tool" &&
        row.toolName === "Task" &&
        typeof row.toolCallId === "string" &&
        calls.has(row.toolCallId)
      ) {
        anchor = index;
      }
    });
    return anchor;
  };

  fetched.forEach((row, fetchedIndex) => {
    if (indexById.has(row.id)) return;
    let insertAt = -1;
    for (let i = fetchedIndex - 1; i >= 0; i -= 1) {
      const at = indexById.get(fetched[i]!.id);
      if (at !== undefined) {
        insertAt = at + 1;
        break;
      }
    }
    if (insertAt < 0) {
      for (let i = fetchedIndex + 1; i < fetched.length; i += 1) {
        const at = indexById.get(fetched[i]!.id);
        if (at !== undefined) {
          insertAt = at;
          break;
        }
      }
    }
    if (insertAt < 0) {
      const anchor = taskAnchor();
      insertAt = anchor >= 0 ? anchor + 1 : transcript.length;
    }
    transcript.splice(insertAt, 0, row);
    // Every later row shifted; rebuild the index once per insertion batch
    // would hide ordering bugs, so refresh the moved tail plainly.
    indexById.clear();
    transcript.forEach((candidate, index) => {
      if (!indexById.has(candidate.id)) indexById.set(candidate.id, index);
    });
    changed = true;
  });
  return changed;
}
