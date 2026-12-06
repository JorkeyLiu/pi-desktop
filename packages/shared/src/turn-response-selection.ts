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
export function selectTurnResponseIndexes(
  parts: readonly TurnPartShape[],
): number[] {
  const answerIndex =
    parts.length > 0 &&
    parts[parts.length - 1]!.kind === "message" &&
    parts[parts.length - 1]!.hasContent === true
      ? parts.length - 1
      : -1;
  const selected: number[] = [];
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    if (part.kind !== "message") continue;
    if (index === answerIndex || part.hasError === true) selected.push(index);
  }
  return selected;
}
