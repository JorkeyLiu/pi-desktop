/**
 * Append-only projection of the parent conversation's visible user/assistant
 * text, for the delegate-only `ReadParentConversation` tool.
 *
 * Only real user entries and direct assistant replies enter. An assistant
 * candidate is held back as soon as its text settles and is published only
 * when the turn provably ends (a new user entry, a system boundary, or an
 * explicit settle); any later tool/thinking/hosted-search activity retires
 * it as intermediate progress. That is the shared turn-response rule
 * (`TurnResponseSelector` in `@pi-desktop/shared`) carried incrementally:
 * one constant-state selector per turn, one linear seed pass, and queries
 * scan only the published projection — history is never re-projected.
 *
 * Entries are captured only at real ingress points: the parent prompt, real
 * user steering, a settled parent assistant publication, the launch seed,
 * and (for a delegating record) the delegate's own settled assistant rows.
 * Nothing is ever derived from a model message or an event copy, so
 * synthetic auto-wake text, session-peer prompts, child rows, and tool/task
 * markers cannot enter by construction. Eligibility (source qualification)
 * and reply selection are two layers: the caller decides whether a row's
 * text may be published at all, and the selector decides whether the row is
 * the turn's direct reply. Error records are selected by the shared rule
 * for transcript rebuilds, but this projection still excludes failed,
 * aborted, and streaming rows — their candidate text is blocked, so they
 * invalidate a prior candidate without ever being published.
 *
 * The projection is independent of `transcriptHistory`: it holds only
 * immutable `{ role, content }` string pairs, is never compacted, and a
 * spawn freezes it in O(1) by remembering its length. Rows appended after
 * that bound stay invisible to the run; a resume captures a fresh bound.
 */
import {
  TurnResponseSelector,
  type TurnPartShape,
  type UiMessage,
} from "@pi-desktop/shared";

/** One visible parent message: role and plain text only, never mutated. */
export type VisibleParentText = Readonly<{ role: "user" | "assistant"; content: string }>;

/**
 * Origin metadata that disqualifies a row before it is stripped to text.
 * Exported so live ingress can skip a disqualified row entirely — under
 * the selector a fed row would retire a pending candidate, but a row from
 * a disqualified source must remain the no-op it was under direct append.
 */
export function parentRowHasDisqualifier(row: UiMessage): boolean {
  return (
    row.sessionMessage !== undefined ||
    row.modelSystem !== undefined ||
    row.childPayloadSummary !== undefined ||
    Boolean(row.parentToolCallId) ||
    Boolean(row.nestedParentToolCallId) ||
    Boolean(row.agentName) ||
    Boolean(row.toolName) ||
    Boolean(row.toolCallId)
  );
}

function settledAssistant(row: UiMessage): boolean {
  return (
    row.status !== "streaming" &&
    row.status !== "error" &&
    row.status !== "aborted" &&
    row.isError !== true &&
    row.error === undefined
  );
}

/**
 * Project one durable row to visible text under the shared eligibility
 * rule, or `undefined` when the row is ineligible (wrong role, disqualifying
 * origin metadata, unsettled assistant, or no nonblank text). When
 * `expectedRole` is given the row must match it, and a parent assistant
 * publication additionally requires `status: "complete"`, so streaming,
 * failed (`error`), and aborted assistant rows never cross. Seed and
 * steering rows project without an expected role, where an assistant row
 * must still be settled: not streaming, failed, or aborted, with no error.
 */
export function visibleParentTextFromRow(
  row: UiMessage,
  expectedRole?: "user" | "assistant",
): VisibleParentText | undefined {
  const role = row.role;
  if (role !== "user" && role !== "assistant") return undefined;
  if (expectedRole && role !== expectedRole) return undefined;
  if (parentRowHasDisqualifier(row)) return undefined;
  if (role === "assistant" && !settledAssistant(row)) return undefined;
  if (expectedRole === "assistant" && row.status !== "complete") return undefined;
  if (typeof row.content !== "string" || row.content.trim() === "") return undefined;
  return Object.freeze({ role, content: row.content });
}

/**
 * A delegating record's own assistant text, ignoring the origin metadata
 * that marks the row as a child row: inside the record those fields are
 * provenance, not disqualification. The text must still be nonblank and
 * settled — never streaming, failed, or aborted, and carrying no error.
 * Returns `undefined` for rows whose text may not be published; the caller
 * still feeds the row to the selector so a blocked candidate retires any
 * earlier pending one.
 */
export function delegatingAssistantTextFromRow(
  row: UiMessage,
): VisibleParentText | undefined {
  if (row.role !== "assistant") return undefined;
  if (!settledAssistant(row)) return undefined;
  if (typeof row.content !== "string" || row.content.trim() === "") return undefined;
  return Object.freeze({ role: "assistant" as const, content: row.content });
}

/** Structural prompt shape the visible projection reads; no model copy. */
export type VisiblePromptInput = {
  text: string;
  visibleText?: string;
  sessionMessage?: unknown;
};

/**
 * The user's visible words from a real prompt or steer input: `visibleText`
 * when the caller forwarded it, otherwise the input's own text. A
 * `sessionMessage` prompt is peer traffic, never the user's words, and a
 * blank input contributes nothing.
 */
export function visibleUserTextFromPrompt(
  input: string | VisiblePromptInput,
): string | undefined {
  if (typeof input === "string") return input.trim() === "" ? undefined : input;
  if (input.sessionMessage !== undefined) return undefined;
  const text = input.visibleText ?? input.text;
  return typeof text === "string" && text.trim() !== "" ? text : undefined;
}

/**
 * The turn parts one assistant row contributes, in transcript order — the
 * durable-row mirror of the message-flow parts: thinking and hosted-search
 * rounds are activity, text beside them is a message, and a failure is a
 * message even without text. Tool activity arrives as separate tool rows
 * or live tool events, never inside an assistant row.
 */
function assistantRowParts(row: UiMessage): TurnPartShape[] {
  const hasThinking =
    typeof row.thinking === "string" && row.thinking.trim() !== "";
  const hasHostedSearch = row.hostedSearch !== undefined;
  const hasContent =
    typeof row.content === "string" && row.content.trim() !== "";
  const hasError =
    row.error !== undefined || row.isError === true || row.status === "error";
  const parts: TurnPartShape[] = [];
  if (hasThinking || hasHostedSearch) parts.push({ kind: "activity" });
  if (hasContent || !hasThinking || hasError) {
    parts.push({ kind: "message", hasContent, hasError });
  }
  return parts;
}

export class VisibleParentHistory {
  private readonly entries: VisibleParentText[] = [];
  private readonly selector = new TurnResponseSelector();
  private partCount = 0;
  private pending: VisibleParentText | undefined;

  constructor(seed?: readonly UiMessage[]) {
    for (const row of seed ?? []) this.appendRow(row);
    this.settleTurn();
  }

  private pushPart(part: TurnPartShape): number {
    this.selector.push(part);
    const index = this.partCount;
    this.partCount += 1;
    return index;
  }

  /**
   * Feed one assistant row to the current turn's selector. `eligibleText`
   * is the row's publishable text, or `undefined` when source eligibility
   * blocks it (error, aborted, streaming, disqualified origin); a blocked
   * row still retires any earlier candidate. Activity inside the row
   * retires the pending candidate before its own message part.
   */
  appendAssistantRow(
    row: UiMessage,
    eligibleText: VisibleParentText | undefined,
  ): void {
    let messageIndex = -1;
    for (const part of assistantRowParts(row)) {
      const index = this.pushPart(part);
      if (part.kind === "message") {
        messageIndex = index;
      } else {
        this.pending = undefined;
      }
    }
    if (messageIndex >= 0) {
      this.pending =
        this.selector.candidateIndex() === messageIndex ? eligibleText : undefined;
    }
  }

  /** Record tool activity: any pending candidate was progress, not a reply. */
  noteActivity(): void {
    this.pushPart({ kind: "activity" });
    this.pending = undefined;
  }

  /**
   * End the current turn: publish the pending candidate when the trailing
   * message is still the selected direct reply, then reset the selector.
   * Called at a provable turn end — never on a tool-call boundary alone.
   */
  settleTurn(): void {
    if (this.selector.candidateIndex() >= 0 && this.pending !== undefined) {
      this.entries.push(this.pending);
    }
    this.selector.reset();
    this.partCount = 0;
    this.pending = undefined;
  }

  append(entry: VisibleParentText | undefined): void {
    this.settleTurn();
    if (entry) this.entries.push(entry);
  }

  appendUserText(text: string | undefined): void {
    this.settleTurn();
    if (text !== undefined) {
      this.entries.push(Object.freeze({ role: "user" as const, content: text }));
    }
  }

  appendRow(row: UiMessage): void {
    if (row.role === "user") {
      this.append(visibleParentTextFromRow(row));
      return;
    }
    if (row.role === "system") {
      this.settleTurn();
      return;
    }
    if (row.role === "tool") {
      this.noteActivity();
      return;
    }
    if (row.role === "assistant") {
      if (parentRowHasDisqualifier(row)) return;
      this.appendAssistantRow(row, visibleParentTextFromRow(row));
    }
  }

  /** Chronological copy of the published entries (recovery and tests). */
  snapshot(): VisibleParentText[] {
    return [...this.entries];
  }

  /** Current length: the O(1) freeze point a spawn remembers. */
  bound(): number {
    return this.entries.length;
  }

  /** Newest-first entries through `bound`, yielded lazily without copying. */
  rowsThrough(bound: number): Iterable<VisibleParentText> {
    const entries = this.entries;
    const end = Math.min(bound, entries.length);
    return {
      *[Symbol.iterator]() {
        for (let index = end - 1; index >= 0; index -= 1) {
          yield entries[index]!;
        }
      },
    };
  }
}
