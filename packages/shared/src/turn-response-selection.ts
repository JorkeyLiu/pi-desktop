/**
 * Which parts of one assistant turn are direct responses to the user, and
 * which are visible process.
 *
 * The transcript shows a turn in two groups: the work (tool calls, tool
 * results, thinking rounds, hosted searches) and the reply. One rule decides
 * the split, and every surface that reads a turn must read it the same way:
 *
 * - Only the trailing `message` part of a turn can be the answer, and only
 *   when it carries content. Text followed by more activity was progress: the
 *   stream carries no final-answer marker, so a live trailing text stays
 *   visible until a later activity establishes that it was intermediate.
 * - An error record is a response even when activity follows it. A failed
 *   attempt is something the user must still see, so it never hides behind the
 *   disclosure of the work around it.
 * - Activity parts are never responses. Tool calls, tool results, thinking and
 *   hosted-search rounds are the work, not the reply.
 *
 * The input shape is deliberately minimal — an `activity` part carries no
 * further facts, a `message` part reports only whether it has content and
 * whether it records an error. That lets a UI component tree and a pure
 * projection over provider messages feed the same function from their own
 * structures without merging their models.
 */
export type TurnPartShape = {
  kind: "message" | "activity";
  /** The part carries user-visible text; absent reads as "carries none". */
  hasContent?: boolean;
  /** The part records a failure the user must still see. */
  hasError?: boolean;
};

/**
 * Indexes of the parts that are direct responses to the user, in turn order.
 *
 * An empty turn, a turn that ends in activity, and a turn whose trailing
 * message carries no content all select nothing: a rebuild that keeps no
 * answer keeps the user's message and the work's real outcome, never text
 * invented to stand in for a reply.
 */
/**
 * Incremental form of the same rule: parts are pushed as a turn unfolds and
 * the current selection is read at any point, in constant state per part.
 *
 * The candidate is the trailing message part while it carries content; any
 * later activity (or a trailing message without content) retires it, which
 * is exactly how intermediate progress text stops being a reply. Error
 * message indexes accumulate for the whole turn. `reset()` starts a new turn.
 *
 * `selectTurnResponseIndexes` is this selector folded over a finished turn,
 * so batch and incremental readers can never disagree.
 */
export class TurnResponseSelector {
  private length = 0;
  private candidate = -1;
  private readonly errors: number[] = [];

  push(part: TurnPartShape): void {
    const index = this.length;
    this.length += 1;
    if (part.kind !== "message") {
      this.candidate = -1;
      return;
    }
    if (part.hasError === true) this.errors.push(index);
    this.candidate = part.hasContent === true ? index : -1;
  }

  /** Index of the trailing content message, or -1 when the turn has none. */
  candidateIndex(): number {
    return this.candidate;
  }

  /** Indexes of the parts that are direct responses so far, in turn order. */
  selectedIndexes(): number[] {
    if (this.candidate < 0 || this.errors.at(-1) === this.candidate) {
      return [...this.errors];
    }
    return [...this.errors, this.candidate];
  }

  /** Forget the current turn; the next pushed part starts a fresh one. */
  reset(): void {
    this.length = 0;
    this.candidate = -1;
    this.errors.length = 0;
  }
}

export function selectTurnResponseIndexes(
  parts: readonly TurnPartShape[],
): number[] {
  const selector = new TurnResponseSelector();
  for (const part of parts) selector.push(part);
  return selector.selectedIndexes();
}
