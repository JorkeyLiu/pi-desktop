export const TRANSCRIPT_REPIN_THRESHOLD_PX = 48;

/**
 * Sub-pixel slack for scroll events that no user input produced.
 *
 * A fractional device pixel ratio makes the browser report a position a
 * fraction of a pixel away from the `scrollTop` a layout correction asked for
 * (at DPR 1.1: asked for 841, reported 840.909). Compared strictly that
 * fraction reads as the user scrolling up and drops follow mode. Callers pass
 * `tolerancePx: 0` for anything a real gesture produced, so an intentional
 * one-pixel scroll still unpins.
 */
export const TRANSCRIPT_SCROLL_ROUNDING_TOLERANCE_PX = 1;

/**
 * Near-top band that grows the mounted window or fetches an older page (D269).
 * Shared by the scroll handler and the history-boundary observer so the two
 * triggers cannot drift apart.
 */
export const HISTORY_REVEAL_THRESHOLD_PX = 120;

/**
 * Near-bottom band that fetches the next page of later messages (D269).
 *
 * Reading forward is not a control: once the reader approaches the bottom of
 * the loaded window the next page is fetched, exactly like the near-top band
 * fetches the previous one. The band matches the earlier-history band so the
 * two boundaries cannot drift apart.
 */
export const LATER_REVEAL_THRESHOLD_PX = HISTORY_REVEAL_THRESHOLD_PX;

export type TranscriptScrollerGeometry = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

/** A scroller that has not been measured yet, or is skipped by `content-visibility`. */
export function transcriptHasLayout(
  geometry: Pick<TranscriptScrollerGeometry, "scrollHeight" | "clientHeight">,
): boolean {
  return geometry.clientHeight > 0 && geometry.scrollHeight > 0;
}

/**
 * Whether the visible top should grow or page earlier history (D269).
 *
 * A collapsed box reports `scrollTop === 0` and must not be treated as "the
 * user is reading the top". A pinned overflowing transcript is at (or about
 * to be restored to) the bottom; a stale zero offset there must not page the
 * conversation back to its start. An underfilled pinned tail still advances:
 * it does not overflow, so the top boundary is genuinely in view. Callers pass
 * `pinned` only for an offset their own event did not produce: a real gesture
 * is the reader's position, not stale noise, and must still continue history.
 */
export function isHistoryRevealPosition(
  geometry: TranscriptScrollerGeometry,
  pinned = false,
): boolean {
  if (!transcriptHasLayout(geometry)) return false;
  const overflows = geometry.scrollHeight > geometry.clientHeight + 1;
  if (pinned && overflows) return false;
  return geometry.scrollTop <= HISTORY_REVEAL_THRESHOLD_PX;
}

/**
 * Whether the visible bottom should fetch the next page of later messages.
 *
 * A window that does not overflow is already at its own bottom, so it keeps
 * continuing forward until the newest page is loaded. A scroller without a
 * layout box (an unrendered pane, `content-visibility: hidden`) reports no
 * position at all and must never start a read.
 */
export function isLaterRevealPosition(
  geometry: TranscriptScrollerGeometry,
): boolean {
  if (!transcriptHasLayout(geometry)) return false;
  const distance = geometry.scrollHeight - geometry.scrollTop - geometry.clientHeight;
  return distance <= LATER_REVEAL_THRESHOLD_PX;
}


/**
 * Whether the scroller sits at the bottom of the range it has loaded.
 *
 * This is geometry, not follow mode: a released scroller can be clamped onto the
 * bottom by content that shrank below it, by a grown viewport, or by a restored
 * offset, and none of those arrive as a downward gesture. The sub-pixel slack is
 * the same rounding disagreement `TRANSCRIPT_SCROLL_ROUNDING_TOLERANCE_PX`
 * covers. A box without layout is not at any position.
 */
export function isTranscriptBottom(geometry: TranscriptScrollerGeometry): boolean {
  if (!transcriptHasLayout(geometry)) return false;
  const distance =
    geometry.scrollHeight - geometry.scrollTop - geometry.clientHeight;
  return distance <= TRANSCRIPT_SCROLL_ROUNDING_TOLERANCE_PX;
}

/**
 * Whether automatic history continuation may act on this offset.
 *
 * A pane's first frames are not a reading position. The bounded first commit is
 * expanded, the settle veil lifts, and a still-pinned transcript is re-bottomed
 * across several layout passes; an underfilled commit reports a near-top offset
 * through all of it, because its top boundary genuinely is in view.
 * `isHistoryRevealPosition` cannot tell that mounting geometry from a reader who
 * scrolled up, so continuation fetched an older page for someone who never left
 * the newest turn - and the page landed while the rows were still moving, which
 * is the jump.
 *
 * Continuation therefore needs the offset to mean what it says: the pane has
 * finished establishing its first position, or it is still behind the settle
 * veil, where an initial fill is measured and only shown once the geometry has
 * held still. Covering never widens the reveal test itself.
 */
export function shouldContinueEarlierHistory(input: {
  geometry: TranscriptScrollerGeometry;
  pinned: boolean;
  /** The pane has established its first position and its rows are presented. */
  positioned: boolean;
  /** The settle veil still covers the transcript. */
  covered: boolean;
}): boolean {
  if (!input.positioned && !input.covered) return false;
  return isHistoryRevealPosition(input.geometry, input.pinned);
}

export type TranscriptScrollInput = {
  previousScrollTop: number;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  wasPinned: boolean;
  /** Movement under this many pixels is not movement. */
  tolerancePx?: number;
};

export type TranscriptScrollTransition = {
  distanceFromBottom: number;
  movedUp: boolean;
  movedDown: boolean;
  releasedFollow: boolean;
  pinned: boolean;
  showJump: boolean;
};

/** Keep explicit follow mode separate from the near-bottom visual threshold. */
export function reduceTranscriptScroll({
  previousScrollTop,
  scrollTop,
  scrollHeight,
  clientHeight,
  wasPinned,
  tolerancePx = 0,
}: TranscriptScrollInput): TranscriptScrollTransition {
  const distanceFromBottom = Math.max(
    0,
    scrollHeight - scrollTop - clientHeight,
  );
  const movedUp = scrollTop < previousScrollTop - tolerancePx;
  const movedDown = scrollTop > previousScrollTop + tolerancePx;
  const nearBottom = distanceFromBottom < TRANSCRIPT_REPIN_THRESHOLD_PX;
  const releasedFollow = movedUp && distanceFromBottom > 0;
  const pinned = releasedFollow
    ? false
    : wasPinned || (movedDown && nearBottom);

  return {
    distanceFromBottom,
    movedUp,
    movedDown,
    releasedFollow,
    pinned,
    showJump: !pinned,
  };
}

/**
 * Whether the floating "jump to latest" control has a navigation left to offer.
 *
 * The control is not a copy of the follow flag. Follow is released by any real
 * upward gesture, and the reducer keeps it released through every later
 * non-gesture event - a clamp, a grown viewport, a restored offset. Rendered
 * from that flag alone the control stayed up after the reader had already been
 * carried back to the newest bottom, where it can only scroll nowhere.
 *
 * So the question is what the control would do:
 *
 * * A bounded range with later pages loaded but not in view still has the newest
 *   turn below the viewport, and a historical reading window (`focus` or
 *   `restored`) holds a frozen range whose bottom is not the live tail. Both
 *   offer the return.
 * * Otherwise the range in view ends at the newest message. There, released
 *   follow matters only while the reader is above the bottom; at the bottom
 *   itself nothing is owed.
 *
 * Follow mode is deliberately not re-pinned here: this decides visibility only.
 */
export function shouldOfferLatestNavigation(input: {
  /** Follow was released: the reader owns the viewport. */
  followReleased: boolean;
  /** The scroller sits at the bottom of the range it has loaded. */
  atRangeBottom: boolean;
  /** Later pages are loaded but not mounted below the viewport. */
  hasMoreAfter: boolean;
  /** A search target or a restored bookmark holds a historical range. */
  historical: boolean;
}): boolean {
  if (input.historical || input.hasMoreAfter) return true;
  return input.followReleased && !input.atRangeBottom;
}

/**
 * A real user scroll-up gesture (wheel, trackpad, touch, scrollbar drag,
 * keyboard) always precedes its scroll events by at most a frame or two, and
 * keeps firing while the gesture lasts. Programmatic follow scrolling and
 * layout-driven clamps (e.g. the composer collapsing after send) emit scroll
 * events with no preceding input.
 *
 * `handleScroll` releases follow only for events inside this window, so a
 * clamp between a follow `scrollTo` and its native event delivery can never
 * be mistaken for a user scrolling up.
 */
export const TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS = 200;

export function isRecentScrollGesture(
  now: number,
  lastGestureAt: number,
): boolean {
  return now - lastGestureAt <= TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS;
}

/**
 * Whether this scroll event is the reader asking the range for the next page.
 *
 * The later boundary is a reader reach, and only a reach may continue forward.
 * A pane that grows its own rows above a released reader sees the browser
 * compensate that growth by moving the offset down, and the last compensation
 * lands on the range's end — geometry that looks exactly like a reach without
 * anyone reaching. So the reach itself is the reader's own intent, not the
 * wheel specifically: the follow hook records every input that can actually
 * move this scroller — wheel, touch, a scrollbar drag, and the native scrolling
 * keys — so a trackpad gesture, a touch scroll, or `End` continues forward
 * exactly like a wheel does, while a programmatic write or a layout clamp,
 * which carry no input, never does.
 *
 * A local pin is not one of those facts. The end of a loaded range is the
 * newest row only when nothing newer exists: while later rows remain, a
 * viewport pinned to that end says nothing about the tail, so a reader reach
 * there still continues the range and the pin cannot veto it. Once the range
 * really ends at the newest row, a pinned viewport is already there and the
 * jump control is not a forward read.
 */
export function isReaderForwardReach(input: {
  now: number;
  /** When the reader last drove this scroller with real input. */
  lastReaderInputAt: number;
  /** Follow is pinned to the newest row of the range it has loaded. */
  pinned: boolean;
  /** A batch is still mounting rows the last read loaded. */
  hydrationPending: boolean;
  /** The scroller sits at the end of the range it has loaded. */
  atRangeBottom: boolean;
  /** That range still has newer rows beyond its end. */
  hasMoreAfter: boolean;
}): boolean {
  if (!input.atRangeBottom) return false;
  if (input.hydrationPending) return false;
  if (!isRecentScrollGesture(input.now, input.lastReaderInputAt)) return false;
  return input.hasMoreAfter || !input.pinned;
}

/**
 * Whether follow comes back after a scroll event.
 *
 * Rows growing above a released reader move the offset down through the
 * browser's own compensation, and that can land the scroller on the newest row
 * it has loaded. A surface that grows its own rows therefore re-pins from a
 * reader's gesture and from nothing else; a pinned viewport keeps following
 * either way, and every other surface keeps the default rule.
 *
 * The row a range ends at is only the newest row there is when nothing newer
 * exists beyond it. A surface whose loaded end can be historical therefore
 * never treats that end as the tail: its bottom is where the next page starts,
 * not where a reader wants to be held, so the reader's own gesture there
 * continues the range instead of handing a released viewport back to follow.
 */
export function repinsFollowAfterScroll(input: {
  /** The reducer's answer for this event. */
  pinned: boolean;
  /** Follow was pinned before this event. */
  wasPinned: boolean;
  /** Real reader input arrived inside the gesture window. */
  readerIntent: boolean;
  /** This surface grows its own rows above a released reader. */
  repinRequiresGesture: boolean;
  /** The row this surface's range ends at is the newest row of its chain. */
  endIsLatest: boolean;
}): boolean {
  if (!input.pinned) return false;
  if (!input.endIsLatest) return false;
  return input.wasPinned || input.readerIntent || !input.repinRequiresGesture;
}

/** Keys whose native default moves the scroller the focused element sits in. */
export const SCROLL_GESTURE_KEYS: ReadonlySet<string> = new Set([
  "ArrowUp",
  "ArrowDown",
  "PageUp",
  "PageDown",
  "Home",
  "End",
  " ",
]);

/**
 * The page step a paging key asks this scroller for, in pixels.
 *
 * One page is the visible height less a line of overlap, so a key press
 * keeps the last line in view as the reading anchor. Unknown keys ask for
 * no step; the caller decides what an unmodified key means.
 */
export function scrollPageStepPx(key: string, clientHeight: number): number {
  if (!Number.isFinite(clientHeight) || clientHeight <= 0) return 0;
  const magnitude = Math.max(0, clientHeight - 40);
  if (key === "PageUp") return magnitude === 0 ? 0 : -magnitude;
  if (key === "PageDown") return magnitude;
  return 0;
}

/** Marks a scroll container so input can be attributed to the nearest one. */
export const SCROLL_OWNER_ATTRIBUTE = "data-scroll-owner";

/**
 * A nested scroller that consumes a gesture only while it can still move, and
 * lets the gesture continue to the scroller behind it at its own edges.
 *
 * A bounded list inside a tool card is this shape: it scrolls itself while it
 * has somewhere to go, and the transcript keeps scrolling when it does not. The
 * value names that contract on the element, so attribution never has to read
 * computed style in the wheel path: an unmarked nested scroller is a trap or a
 * horizontally overflowing box and stays attributed statically, while a
 * `chain` owner is attributed by where it actually is.
 */
export const SCROLL_OWNER_CHAINED = "chain";

export type ScrollInputType =
  | "wheel"
  | "touchstart"
  | "touchmove"
  | "pointerdown"
  | "pointermove"
  | "keydown";

export type ScrollInputContext = {
  /** Pressed key, for a `keydown`. */
  key?: string;
  /** The key event came from a text field, which owns its own key input. */
  editable?: boolean;
  /**
   * A nearer, scrollable owner sits between the event target and this one, so
   * that owner consumes the input (`overscroll-behavior: contain` keeps it
   * there) and this one does not scroll at all.
   */
  nestedOwner?: boolean;
  /**
   * The pointer went down on this owner's own surface — its scrollbar, its
   * padding, or its content — rather than on one of its controls. A press on a
   * control or an editable field is an ordinary click and cannot start a
   * scroll.
   */
  pointerOnScrollSurface?: boolean;
};

/**
 * Whether a nested scroll owner would consume a vertical wheel or touch
 * gesture.
 *
 * Only the vertical axis counts. An element with horizontal overflow alone —
 * a wide `pre` in a marked region, for instance — still lets the gesture chain
 * to the scroller behind it, so that scroller has to own the input; treating it
 * as consumed would leave the outer viewport unmoved but un-followed, and the
 * next follow frame would drag the reader back to the bottom.
 */
export function consumesVerticalScroll(geometry: {
  scrollHeight: number;
  clientHeight: number;
}): boolean {
  return geometry.scrollHeight > geometry.clientHeight + 1;
}

/**
 * Whether a chained nested scroller still owns the gesture it is given.
 *
 * A `chain` owner moves until it reaches the edge it is being pushed against;
 * past that edge the browser hands the same gesture to the scroller behind it,
 * so the gesture is that scroller's. Without this, a gesture that already
 * scrolled the transcript at a list's edge would still be counted as the list's
 * and the transcript would neither follow nor release follow — it would just
 * sit where the reader left it while the jump control refused to appear.
 *
 * A gesture with no known vertical direction yet (a touchstart, a horizontal
 * wheel, a move whose touch is not the tracked one) keeps the previous
 * answer: geometry alone, which is also what a trapped owner gets.
 */
export function chainedOwnerConsumesGesture(
  geometry: {
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
  },
  direction: number,
): boolean {
  if (!consumesVerticalScroll(geometry)) return false;
  if (direction === 0) return true;
  const travelLeft =
    direction > 0
      ? geometry.scrollHeight - geometry.clientHeight - geometry.scrollTop
      : geometry.scrollTop;
  return travelLeft > 1;
}

/** The vertical direction a wheel event asks for: -1 up, 0 none, 1 down. */
export function wheelGestureDirection(event: Event): -1 | 0 | 1 {
  if (typeof WheelEvent === "undefined") return 0;
  if (!(event instanceof WheelEvent)) return 0;
  return wheelDirectionFromDelta(event.deltaY);
}

/** The direction a wheel delta asks for: -1 up, 0 none, 1 down. */
export function wheelDirectionFromDelta(deltaY: number): -1 | 0 | 1 {
  if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
  return deltaY > 0 ? 1 : -1;
}

/**
 * Whether a DOM input can actually move *this* container.
 *
 * Only such input may release follow or a held disclosure position. A click on
 * a control, a keystroke in a text field, and a gesture a nested scroller
 * consumes must not: marking them lets the very next programmatic follow
 * scroll look like the user scrolling up.
 */
export function isScrollGestureInput(
  type: ScrollInputType,
  context: ScrollInputContext = {},
): boolean {
  if (context.nestedOwner) return false;
  if (type === "pointerdown" || type === "pointermove")
    return context.pointerOnScrollSurface === true;
  if (type === "keydown") {
    if (context.editable) return false;
    return context.key !== undefined && SCROLL_GESTURE_KEYS.has(context.key);
  }
  return true;
}

/** The vertical direction a scroll gesture asks for: -1 up, 0 none, 1 down. */
export type ScrollGestureDirection = -1 | 0 | 1;

const SCROLL_UP_KEYS: ReadonlySet<string> = new Set(["ArrowUp", "PageUp", "Home"]);
const SCROLL_DOWN_KEYS: ReadonlySet<string> = new Set([
  "ArrowDown",
  "PageDown",
  "End",
  " ",
]);

function deltaDirection(delta: number | undefined): ScrollGestureDirection {
  if (delta === undefined || !Number.isFinite(delta) || delta === 0) return 0;
  return delta > 0 ? 1 : -1;
}

/**
 * The direction one attributed input event asks this scroller for.
 *
 * A wheel names its own delta. A scrolling key names its own step. A touch
 * moves the content opposite the finger, so a finger travelling down asks the
 * scroller up. A scrollbar thumb follows the pointer directly, so its travel
 * names the direction as-is. A press (`touchstart`, `pointerdown`) has no
 * direction yet and answers 0: the takeover waits for the move that has one.
 */
export function scrollGestureDirection(input: {
  type: ScrollInputType;
  wheelDeltaY?: number;
  key?: string;
  /** Finger travel since the previous touch point, in CSS pixels. */
  touchDeltaY?: number;
  /** Pointer travel since the previous point of a scrollbar drag. */
  pointerDeltaY?: number;
}): ScrollGestureDirection {
  switch (input.type) {
    case "wheel":
      return wheelDirectionFromDelta(input.wheelDeltaY ?? 0);
    case "touchmove": {
      const direction = deltaDirection(input.touchDeltaY);
      return direction === 0 ? 0 : (direction === 1 ? -1 : 1);
    }
    case "pointermove":
      return deltaDirection(input.pointerDeltaY);
    case "keydown":
      if (input.key !== undefined && SCROLL_UP_KEYS.has(input.key)) return -1;
      if (input.key !== undefined && SCROLL_DOWN_KEYS.has(input.key)) return 1;
      return 0;
    default:
      return 0;
  }
}

/**
 * Whether an attributed gesture takes the viewport back from follow now —
 * at the gesture itself, before its scroll event is delivered.
 *
 * Only upward travel with room above can move the reader away from the
 * bottom. At the very top an upward gesture is a reach for earlier history,
 * not a reading position: no offset changes and follow stays.
 */
export function upwardGestureTakesOverFollow(input: {
  direction: ScrollGestureDirection;
  scrollTop: number;
}): boolean {
  return input.direction === -1 && input.scrollTop > 0;
}

/**
 * The one touch a drag is named from, by pointer identifier and last point.
 *
 * A touchmove's direction exists only relative to this finger's previous
 * point, and ownership at a chained nested scroller is decided with that
 * direction before the gesture is attributed. The tracked point is sampling
 * state, not a second gesture authority: stamping and takeover still happen
 * only for attributed input, in the hook.
 */
export type TrackedTouch = { identifier: number; clientY: number };

/** Travel of `touch` since the tracked point; another finger names nothing. */
export function trackedTouchDeltaY(
  active: TrackedTouch | null,
  touch: { identifier: number; clientY: number } | undefined,
): number | undefined {
  if (!active || !touch || touch.identifier !== active.identifier) return undefined;
  return touch.clientY - active.clientY;
}

/**
 * The tracked session after one touch phase.
 *
 * A start adopts its finger only when nothing is tracked (a second finger
 * never steals the drag), a move advances the tracked point, and the tracked
 * finger ending or being cancelled clears the session so the next drag
 * inherits no stale point or direction.
 */
export function advanceTrackedTouch(
  active: TrackedTouch | null,
  phase: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  touch: { identifier: number; clientY: number } | undefined,
): TrackedTouch | null {
  switch (phase) {
    case "touchstart":
      return active ?? (touch ? { identifier: touch.identifier, clientY: touch.clientY } : null);
    case "touchmove":
      return active && touch && touch.identifier === active.identifier
        ? { identifier: active.identifier, clientY: touch.clientY }
        : active;
    case "touchend":
    case "touchcancel":
      return active && touch && touch.identifier === active.identifier ? null : active;
  }
}
