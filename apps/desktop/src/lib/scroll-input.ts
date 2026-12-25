import {
  chainedOwnerConsumesGesture,
  consumesVerticalScroll,
  SCROLL_OWNER_ATTRIBUTE,
  SCROLL_OWNER_CHAINED,
  scrollGestureDirection,
  type ScrollGestureDirection,
  type ScrollInputContext,
} from "./transcript-scroll.ts";

/** Elements that own a press: clicking one is an ordinary click. */
const CONTROL_SELECTOR = [
  "button",
  "a",
  "input",
  "textarea",
  "select",
  "summary",
  "[contenteditable='true']",
  "[role='button']",
  "[role='link']",
  "[role='tab']",
  "[role='menuitem']",
  "[role='checkbox']",
  "[role='switch']",
  "[role='radio']",
].join(", ");

const EDITABLE_SELECTOR =
  "input, textarea, select, [contenteditable]:not([contenteditable='false'])";

/**
 * The direction a chained owner must be asked with, through the one
 * `scrollGestureDirection` table every input type shares: a wheel names its
 * delta, a scrolling key its step, and a touchmove the candidate travel the
 * hook measured from its tracked point. Anything else (a touchstart, a
 * pointer press) has no direction yet and answers 0.
 */
function chainedGestureDirection(
  event: Event,
  candidate?: { touchDeltaY?: number },
): ScrollGestureDirection {
  switch (event.type) {
    case "wheel":
      return scrollGestureDirection({ type: "wheel", wheelDeltaY: (event as WheelEvent).deltaY });
    case "touchmove":
      return scrollGestureDirection({ type: "touchmove", touchDeltaY: candidate?.touchDeltaY });
    case "keydown":
      return scrollGestureDirection({ type: "keydown", key: (event as KeyboardEvent).key });
    default:
      return 0;
  }
}

/**
 * Reads what one DOM input event means for `owner`, a marked scroll container
 * (D302 nested scrollers included).
 *
 * Input is attributed to the nearest scroll container that consumes it, so a
 * wheel inside a delegate's dock never counts as the reader scrolling the
 * transcript behind it, and a press on a row control never counts as the start
 * of a scroll at all. A bounded list inside a tool card that keeps chaining at
 * its edges is asked where it actually is: while it has room it consumes the
 * gesture, and once it is at the edge the same gesture belongs to the
 * transcript, exactly as the browser hands it over.
 */
export function readScrollInputContext(
  event: Event,
  owner: Element | null,
  content: Element | null,
  // Finger travel since the tracked touch point, named by the hook before
  // attribution so a chained owner's edge decides with the real direction.
  candidate?: { touchDeltaY?: number },
): ScrollInputContext {
  const target = event.target;
  const nearestOwner =
    target instanceof Element
      ? target.closest(`[${SCROLL_OWNER_ATTRIBUTE}]`)
      : null;
  const nested =
    nearestOwner !== null && nearestOwner !== owner
      ? nearestOwner.getAttribute(SCROLL_OWNER_ATTRIBUTE) === SCROLL_OWNER_CHAINED
        ? chainedOwnerConsumesGesture(nearestOwner, chainedGestureDirection(event, candidate))
        : consumesVerticalScroll(nearestOwner)
      : false;
  const context: ScrollInputContext = { nestedOwner: nested };
  if (event instanceof KeyboardEvent) {
    context.key = event.key;
    context.editable =
      target instanceof Element &&
      target.closest(EDITABLE_SELECTOR) !== null;
    return context;
  }
  if (event.type === "pointerdown" || event.type === "pointermove") {
    const inside =
      owner !== null &&
      (target === owner || target === content || owner.contains(target as Node));
    context.pointerOnScrollSurface =
      inside &&
      !(target instanceof Element && target.closest(CONTROL_SELECTOR) !== null);
  }
  return context;
}
