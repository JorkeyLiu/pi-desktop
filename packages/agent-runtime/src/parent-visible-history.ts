/**
 * Append-only projection of the parent conversation's visible user/assistant
 * text, for the delegate-only `ReadParentConversation` tool.
 *
 * Entries are captured only at real ingress points: the parent prompt, real
 * user steering, a settled parent assistant publication, and the launch
 * seed. Nothing is ever derived from a model message or an event copy, so
 * synthetic auto-wake text, session-peer prompts, child rows, and tool/task
 * markers cannot enter by construction. Eligibility is decided on the
 * source row or input — including its origin metadata — before anything is
 * stripped down to role/text, and the same single row projection serves
 * the seed, steering, and publication.
 *
 * The projection is independent of `transcriptHistory`: it holds only
 * immutable `{ role, content }` string pairs, is never compacted, and a
 * spawn freezes it in O(1) by remembering its length. Rows appended after
 * that bound stay invisible to the run; a resume captures a fresh bound.
 */
import type { UiMessage } from "@pi-desktop/shared";

/** One visible parent message: role and plain text only, never mutated. */
export type VisibleParentText = Readonly<{ role: "user" | "assistant"; content: string }>;

/** Origin metadata that disqualifies a row before it is stripped to text. */
function hasDisqualifier(row: UiMessage): boolean {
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
  if (hasDisqualifier(row)) return undefined;
  if (role === "assistant" && !settledAssistant(row)) return undefined;
  if (expectedRole === "assistant" && row.status !== "complete") return undefined;
  if (typeof row.content !== "string" || row.content.trim() === "") return undefined;
  return Object.freeze({ role, content: row.content });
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

export class VisibleParentHistory {
  private readonly entries: VisibleParentText[] = [];

  constructor(seed?: readonly UiMessage[]) {
    for (const row of seed ?? []) this.appendRow(row);
  }

  append(entry: VisibleParentText | undefined): void {
    if (entry) this.entries.push(entry);
  }

  appendUserText(text: string | undefined): void {
    if (text !== undefined) {
      this.entries.push(Object.freeze({ role: "user" as const, content: text }));
    }
  }

  appendRow(row: UiMessage): void {
    this.append(visibleParentTextFromRow(row));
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
