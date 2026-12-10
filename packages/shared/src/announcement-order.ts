/**
 * Durable announcement coordinates shared by the agent event fan-out and the
 * renderer/history writers. A coordinate is written once: later frames of the
 * same logical row may omit it (older producers do), but they must never clear
 * or replace the stored one.
 */

import type { AgentEventEnvelope, UiMessage } from "./types.js";

function positiveOrder(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
  );
}

export function announceOrderFromEnvelope(
  envelope: Pick<AgentEventEnvelope, "announceOrder">,
): number | undefined {
  return positiveOrder(envelope.announceOrder) ? envelope.announceOrder : undefined;
}

/** Stamp the coordinate carried by one event onto a row derived from it. */
export function tagMessageAnnounceOrder(
  message: UiMessage,
  envelope: Pick<AgentEventEnvelope, "announceOrder">,
): UiMessage {
  const order = announceOrderFromEnvelope(envelope);
  if (order === undefined || positiveOrder(message.announceOrder)) {
    return message;
  }
  return { ...message, announceOrder: order };
}

/**
 * Keep an existing coordinate when a later event carries no coordinate — or a
 * conflicting one. The stored stamp is write-once, so a replay that arrives
 * with a different positive value must not overwrite the row's position.
 */
export function preserveAnnounceOrder(
  next: UiMessage,
  previous: Pick<UiMessage, "announceOrder"> | undefined,
): UiMessage {
  if (!positiveOrder(previous?.announceOrder) || next.announceOrder === previous.announceOrder) {
    return next;
  }
  return { ...next, announceOrder: previous.announceOrder };
}
