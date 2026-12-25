import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { readTranscriptModuleSync } from "./helpers/transcript-source.mjs";
import {
  chainedOwnerConsumesGesture,
  HISTORY_REVEAL_THRESHOLD_PX,
  LATER_REVEAL_THRESHOLD_PX,
  TRANSCRIPT_REPIN_THRESHOLD_PX,
  TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS,
  isHistoryRevealPosition,
  isLaterRevealPosition,
  isRecentScrollGesture,
  isTranscriptBottom,
  reduceTranscriptScroll,
  shouldContinueEarlierHistory,
  shouldOfferLatestNavigation,
  transcriptHasLayout,
  wheelDirectionFromDelta,
  scrollGestureDirection,
  upwardGestureTakesOverFollow,
  isScrollGestureInput,
  isReaderForwardReach,
  repinsFollowAfterScroll,
  trackedTouchDeltaY,
  advanceTrackedTouch,
  scrollPageStepPx,
} from "../src/lib/transcript-scroll.ts";
import { readScrollInputContext } from "../src/lib/scroll-input.ts";

function update(overrides = {}) {
  return reduceTranscriptScroll({
    previousScrollTop: 500,
    scrollTop: 500,
    scrollHeight: 1_000,
    clientHeight: 500,
    wasPinned: true,
    ...overrides,
  });
}

test("the first small upward scroll releases transcript follow", () => {
  const result = update({ scrollTop: 499 });

  assert.equal(result.movedUp, true);
  assert.equal(result.releasedFollow, true);
  assert.equal(result.pinned, false);
  assert.equal(result.showJump, true);
});

test("layout clamping at the exact bottom preserves transcript follow", () => {
  const result = update({
    previousScrollTop: 500,
    scrollTop: 480,
    scrollHeight: 980,
  });

  assert.equal(result.movedUp, true);
  assert.equal(result.distanceFromBottom, 0);
  assert.equal(result.releasedFollow, false);
  assert.equal(result.pinned, true);
  assert.equal(result.showJump, false);
});

test("content growth cannot re-pin a manually released transcript", () => {
  const result = update({
    previousScrollTop: 499,
    scrollTop: 499,
    scrollHeight: 1_008,
    wasPinned: false,
  });

  assert.equal(result.distanceFromBottom, 9);
  assert.equal(result.pinned, false);
});

test("scrolling down near the bottom resumes transcript follow", () => {
  const result = update({
    previousScrollTop: 450,
    scrollTop: 500 - TRANSCRIPT_REPIN_THRESHOLD_PX + 1,
    wasPinned: false,
  });

  assert.equal(result.movedDown, true);
  assert.equal(result.pinned, true);
  assert.equal(result.showJump, false);
});

test("programmatic downward scrolling keeps existing follow mode pinned", () => {
  const result = update({
    previousScrollTop: 200,
    scrollTop: 250,
  });

  assert.equal(result.movedDown, true);
  assert.equal(result.pinned, true);
  assert.equal(result.showJump, false);
});

test("jump control stays visible while an unpinned transcript is away from bottom", () => {
  const result = update({
    previousScrollTop: 420,
    scrollTop: 421,
    wasPinned: false,
  });

  assert.equal(result.pinned, false);
  assert.equal(result.showJump, true);
});

test("a scroll event that follows user input is a gesture", () => {
  assert.equal(isRecentScrollGesture(100, 99), true);
  assert.equal(
    isRecentScrollGesture(
      TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS,
      0,
    ),
    true,
  );
});

test("a scroll event without recent user input is not a gesture", () => {
  assert.equal(
    isRecentScrollGesture(
      TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS + 1,
      0,
    ),
    false,
  );
  assert.equal(isRecentScrollGesture(100, -Infinity), false);
});

test("the reader's own gesture at the range end continues forward", () => {
  // Every input that can move this scroller is the same fact here: a recent
  // intent timestamp. A wheel, a touch scroll, a scrollbar drag, and a native
  // scrolling key all stamp it, so none of them is singled out.
  assert.equal(
    isReaderForwardReach({
      now: 100,
      lastReaderInputAt: 99,
      pinned: false,
      hydrationPending: false,
      atRangeBottom: true,
      hasMoreAfter: true,
    }),
    true,
  );
});

test("a layout clamp at the range end never continues forward", () => {
  // A released offset landing on the range's end through the browser's own
  // compensation carries no reader input at all - and a window with later
  // rows beyond it makes no difference to that.
  for (const hasMoreAfter of [false, true]) {
    assert.equal(
      isReaderForwardReach({
        now: 100,
        lastReaderInputAt: -Infinity,
        pinned: false,
        hydrationPending: false,
        atRangeBottom: true,
        hasMoreAfter,
      }),
      false,
    );
  }
});

test("an expired reader intent no longer continues forward", () => {
  assert.equal(
    isReaderForwardReach({
      now: TRANSCRIPT_SCROLL_GESTURE_WINDOW_MS + 1,
      lastReaderInputAt: 0,
      pinned: false,
      hydrationPending: false,
      atRangeBottom: true,
      hasMoreAfter: true,
    }),
    false,
  );
});

test("a reader reach at the exact loaded bottom continues forward from under a local pin", () => {
  // The loaded bottom is not the global latest while later rows remain, so a
  // pin sitting on it may not veto the read the reader's gesture asks for. This
  // is the event that lands on the very end, after the reducer already answered
  // "pinned" for a downward gesture inside the re-pin band.
  assert.equal(
    isReaderForwardReach({
      now: 100,
      lastReaderInputAt: 99,
      pinned: true,
      hydrationPending: false,
      atRangeBottom: true,
      hasMoreAfter: true,
    }),
    true,
  );
  // Once the range really ends at the newest row, follow sitting there is
  // already at the tail and no forward read is owed.
  assert.equal(
    isReaderForwardReach({
      now: 100,
      lastReaderInputAt: 99,
      pinned: true,
      hydrationPending: false,
      atRangeBottom: true,
      hasMoreAfter: false,
    }),
    false,
  );
});

test("a still-mounting range and a position away from the end never continue forward", () => {
  // A window whose rows are still arriving is not a page boundary yet, and
  // neither is a position above the end.
  assert.equal(
    isReaderForwardReach({
      now: 100,
      lastReaderInputAt: 99,
      pinned: true,
      hydrationPending: true,
      atRangeBottom: true,
      hasMoreAfter: true,
    }),
    false,
  );
  assert.equal(
    isReaderForwardReach({
      now: 100,
      lastReaderInputAt: 99,
      pinned: false,
      hydrationPending: false,
      atRangeBottom: false,
      hasMoreAfter: true,
    }),
    false,
  );
});

test("a released viewport re-pins only from the reader's own gesture", () => {
  const base = {
    pinned: true,
    wasPinned: false,
    readerIntent: false,
    repinRequiresGesture: true,
    endIsLatest: true,
  };
  assert.equal(repinsFollowAfterScroll(base), false);
  assert.equal(repinsFollowAfterScroll({ ...base, readerIntent: true }), true);
  // A pinned viewport keeps following with no gesture at all, and surfaces
  // that do not grow their own rows keep the default rule.
  assert.equal(repinsFollowAfterScroll({ ...base, wasPinned: true }), true);
  assert.equal(
    repinsFollowAfterScroll({ ...base, repinRequiresGesture: false }),
    true,
  );
});

test("a range that ends before the newest row never re-pins follow", () => {
  // A historical window's bottom is where the next page starts, so a reader
  // gesture there continues the range instead of handing a released viewport
  // back to follow, and a pin that was already held there is dropped.
  const base = {
    pinned: true,
    wasPinned: false,
    readerIntent: true,
    repinRequiresGesture: true,
    endIsLatest: false,
  };
  assert.equal(repinsFollowAfterScroll(base), false);
  assert.equal(repinsFollowAfterScroll({ ...base, wasPinned: true }), false);
  assert.equal(
    repinsFollowAfterScroll({ ...base, repinRequiresGesture: false }),
    false,
  );
});

test("a scroll event that releases follow is never re-pinned by the same event", () => {
  const base = {
    pinned: false,
    wasPinned: true,
    readerIntent: true,
    repinRequiresGesture: true,
    endIsLatest: true,
  };
  assert.equal(repinsFollowAfterScroll(base), false);
});

test("a collapsed scroller has no layout", () => {
  assert.equal(transcriptHasLayout({ scrollHeight: 0, clientHeight: 0 }), false);
  assert.equal(transcriptHasLayout({ scrollHeight: 800, clientHeight: 0 }), false);
  assert.equal(transcriptHasLayout({ scrollHeight: 800, clientHeight: 400 }), true);
});

test("a collapsed scroller is not a history-reveal position", () => {
  assert.equal(
    isHistoryRevealPosition({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }),
    false,
  );
});

test("a pinned overflowing transcript does not page from a stale zero offset", () => {
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: 0, scrollHeight: 4_000, clientHeight: 800 },
      true,
    ),
    false,
  );
});

test("an underfilled pinned tail still reveals earlier history", () => {
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: 0, scrollHeight: 400, clientHeight: 800 },
      true,
    ),
    true,
  );
});

test("an unpinned transcript at the top reveals earlier history", () => {
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: HISTORY_REVEAL_THRESHOLD_PX, scrollHeight: 4_000, clientHeight: 800 },
      false,
    ),
    true,
  );
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: HISTORY_REVEAL_THRESHOLD_PX + 1, scrollHeight: 4_000, clientHeight: 800 },
      false,
    ),
    false,
  );
});

test("a one-pixel overflow is not a pinned overflowing transcript", () => {
  // The overflow test is deliberately slack by one pixel: a fractional layout
  // can leave a single pixel that no scroll event can retire, and a pinned
  // transcript there is genuinely at its own top.
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: 0, scrollHeight: 801, clientHeight: 800 },
      true,
    ),
    true,
  );
  assert.equal(
    isHistoryRevealPosition(
      { scrollTop: 0, scrollHeight: 802, clientHeight: 800 },
      true,
    ),
    false,
  );
});

test("a pinned overflowing transcript is suppressed anywhere in the band", () => {
  // The suppression is about the offset being stale, not about it being zero:
  // the caller passes `pinned` only for an offset its own event did not produce.
  assert.equal(
    isHistoryRevealPosition(
      {
        scrollTop: HISTORY_REVEAL_THRESHOLD_PX,
        scrollHeight: 900,
        clientHeight: 800,
      },
      true,
    ),
    false,
  );
  assert.equal(
    isHistoryRevealPosition(
      {
        scrollTop: HISTORY_REVEAL_THRESHOLD_PX + 1,
        scrollHeight: 900,
        clientHeight: 800,
      },
      true,
    ),
    false,
  );
});

test("the near-bottom band is the only automatic later-page trigger", () => {
  const at = (scrollTop, scrollHeight = 2_000, clientHeight = 500) => ({
    scrollTop, scrollHeight, clientHeight,
  });
  assert.equal(isLaterRevealPosition(at(1_500 - LATER_REVEAL_THRESHOLD_PX)), true);
  // The exact loaded bottom is this boundary at distance zero, which is what a
  // reader's own reach lands on when they scroll all the way down.
  assert.equal(isLaterRevealPosition(at(1_500)), true);
  assert.equal(isLaterRevealPosition(at(1_500 - LATER_REVEAL_THRESHOLD_PX - 1)), false);
  // An underfilled window is at its own bottom, so it continues forward.
  assert.equal(isLaterRevealPosition(at(0, 400, 500)), true);
  // A scroller without layout reports no position at all.
  assert.equal(isLaterRevealPosition(at(0, 0, 0)), false);
});

test("a cold pane does not continue earlier history before its first position exists", () => {
  // The bounded first commit is expanded, the veil lifts, and a pinned pane is
  // re-bottomed across several layout passes. Through all of it an underfilled
  // commit reports a near-top offset, so the offset alone cannot authorize a
  // page read for a reader who never left the newest turn.
  const underfilled = { scrollTop: 0, scrollHeight: 400, clientHeight: 800 };
  assert.equal(
    shouldContinueEarlierHistory({
      geometry: underfilled, pinned: true, positioned: false, covered: false,
    }),
    false,
  );
  // The same geometry once the pane has finished establishing its position.
  assert.equal(
    shouldContinueEarlierHistory({
      geometry: underfilled, pinned: true, positioned: true, covered: false,
    }),
    true,
  );
});

test("history continuation still fills an underfilled pane while the veil covers it", () => {
  const underfilled = { scrollTop: 0, scrollHeight: 400, clientHeight: 800 };
  assert.equal(
    shouldContinueEarlierHistory({
      geometry: underfilled, pinned: true, positioned: false, covered: true,
    }),
    true,
  );
  // Covering never widens the reveal test itself.
  assert.equal(
    shouldContinueEarlierHistory({
      geometry: { scrollTop: 400, scrollHeight: 2_000, clientHeight: 800 },
      pinned: false, positioned: false, covered: true,
    }),
    false,
  );
  assert.equal(
    shouldContinueEarlierHistory({
      geometry: { scrollTop: 0, scrollHeight: 2_000, clientHeight: 800 },
      pinned: true, positioned: true, covered: false,
    }),
    false,
    "a pinned overflowing pane still ignores a stale zero offset",
  );
});

/*
  The floating jump control is a navigation affordance, not a copy of the follow
  flag. A transcript that has arrived at the bottom of the newest range has
  nowhere to go, so the control is not shown there - including when follow was
  released and the arrival was a layout clamp rather than a downward gesture.
*/

test("an unpinned transcript that arrives at the newest bottom stops offering latest", () => {
  const transition = reduceTranscriptScroll({
    previousScrollTop: 620,
    scrollTop: 600,
    scrollHeight: 1_100,
    clientHeight: 500,
    wasPinned: false,
  });

  // Content below the reader shrank and clamped the offset to the new end: the
  // reducer keeps follow released and the old gate kept the button up.
  assert.equal(transition.distanceFromBottom, 0);
  assert.equal(transition.pinned, false);
  assert.equal(transition.showJump, true);
  assert.equal(
    shouldOfferLatestNavigation({
      followReleased: true,
      atRangeBottom: isTranscriptBottom({
        scrollTop: 600, scrollHeight: 1_100, clientHeight: 500,
      }),
      hasMoreAfter: false,
      historical: false,
    }),
    false,
  );
});

test("an unpinned transcript above the bottom still offers latest", () => {
  assert.equal(
    shouldOfferLatestNavigation({
      followReleased: true,
      atRangeBottom: isTranscriptBottom({
        scrollTop: 400, scrollHeight: 1_100, clientHeight: 500,
      }),
      hasMoreAfter: false,
      historical: false,
    }),
    true,
  );
});

test("a followed transcript never offers latest, even above the bottom", () => {
  // Streaming grows the content below the viewport before follow re-bottoms it;
  // that frame is not a navigation the reader owns.
  assert.equal(
    shouldOfferLatestNavigation({
      followReleased: false,
      atRangeBottom: false,
      hasMoreAfter: false,
      historical: false,
    }),
    false,
  );
});

test("a bounded range or an explicit reading window still offers latest", () => {
  // Later pages are loaded but not in view: the newest turn is not on screen.
  assert.equal(
    shouldOfferLatestNavigation({
      followReleased: true,
      atRangeBottom: true,
      hasMoreAfter: true,
      historical: false,
    }),
    true,
  );
  // A search target or a restored bookmark holds a frozen range: its bottom is
  // not the live tail, so returning to the live conversation stays available.
  assert.equal(
    shouldOfferLatestNavigation({
      followReleased: true,
      atRangeBottom: true,
      hasMoreAfter: false,
      historical: true,
    }),
    true,
  );
});

test("a scroller without a layout box is never at its bottom", () => {
  assert.equal(isTranscriptBottom({ scrollTop: 0, scrollHeight: 0, clientHeight: 0 }), false);
  assert.equal(isTranscriptBottom({ scrollTop: 0, scrollHeight: 900, clientHeight: 0 }), false);
});

test("a fractional device pixel ratio at the bottom is the bottom", () => {
  // Asked for 841, reported 840.909: sub-pixel slack, not a reading position.
  assert.equal(isTranscriptBottom({ scrollTop: 840.909, scrollHeight: 1_341, clientHeight: 500 }), true);
});

/*
  A bounded list inside a tool card scrolls itself while it has room and lets the
  wheel continue to the transcript at its own edges. Attribution follows the same
  rule, so a chained gesture at the edge is the transcript's gesture and a
  gesture the list still consumes is not.
*/
const halfway = { scrollTop: 200, scrollHeight: 760, clientHeight: 260 };

test("a wheel delta names its own direction", () => {
  assert.equal(wheelDirectionFromDelta(120), 1);
  assert.equal(wheelDirectionFromDelta(-120), -1);
  assert.equal(wheelDirectionFromDelta(0), 0);
  assert.equal(wheelDirectionFromDelta(Number.NaN), 0);
});

test("a chained list owns a gesture while it still has room in that direction", () => {
  assert.equal(chainedOwnerConsumesGesture(halfway, 1), true);
  assert.equal(chainedOwnerConsumesGesture(halfway, -1), true);
});

test("a chained list that cannot move in the direction hands the gesture over", () => {
  const atBottom = { ...halfway, scrollTop: 500 };
  const atTop = { ...halfway, scrollTop: 0 };
  assert.equal(chainedOwnerConsumesGesture(atBottom, 1), false);
  assert.equal(chainedOwnerConsumesGesture(atBottom, -1), true);
  assert.equal(chainedOwnerConsumesGesture(atTop, -1), false);
  assert.equal(chainedOwnerConsumesGesture(atTop, 1), true);
});

test("a list that does not overflow never owns the gesture", () => {
  const short = { scrollTop: 0, scrollHeight: 100, clientHeight: 100 };
  assert.equal(chainedOwnerConsumesGesture(short, 1), false);
  assert.equal(chainedOwnerConsumesGesture(short, -1), false);
  assert.equal(chainedOwnerConsumesGesture(short, 0), false);
});

test("a gesture with no vertical direction keeps the geometry answer", () => {
  const atBottom = { ...halfway, scrollTop: 500 };
  assert.equal(chainedOwnerConsumesGesture(atBottom, 0), true);
});

/*
  Touch and keyboard direction at a chained nested scroller (F2): ownership
  must be decided with the gesture's actual direction, computed before
  attribution from the tracked touch point / the key itself and through the
  one `scrollGestureDirection` table. A directionless answer (0) keeps the
  geometry answer — a nested list mid-range still consumes, and a touchstart
  or horizontal wheel still belongs where geometry puts it.
*/
if (typeof globalThis.Element === "undefined") {
  globalThis.Element = class Element {};
}
if (typeof globalThis.KeyboardEvent === "undefined") {
  globalThis.KeyboardEvent = class KeyboardEvent extends Event {
    constructor(type, init = {}) {
      super(type);
      this.key = init.key ?? "";
    }
  };
}
if (typeof globalThis.WheelEvent === "undefined") {
  globalThis.WheelEvent = class WheelEvent extends Event {
    constructor(type, init = {}) {
      super(type);
      this.deltaY = init.deltaY ?? 0;
    }
  };
}

function fakeNestedOwner(geometry) {
  const element = new globalThis.Element();
  Object.assign(element, geometry);
  element.getAttribute = (name) => (name === "data-scroll-owner" ? "chain" : null);
  return element;
}

function fakeEventTarget(nestedOwner) {
  const target = new globalThis.Element();
  target.closest = (selector) =>
    selector === "[data-scroll-owner]" ? nestedOwner : null;
  return target;
}

function fakeInputEvent(base, nestedOwner) {
  Object.defineProperty(base, "target", { value: fakeEventTarget(nestedOwner) });
  return base;
}

const fakeOuter = { contains: () => false };

// The hook's composition, replayed: candidate direction (pre-attribution)
// -> ownership attribution -> gesture stamp gate -> takeover direction.
function attributedDirection(type, event, nestedOwner, candidate) {
  const context = readScrollInputContext(event, fakeOuter, null, candidate);
  if (!isScrollGestureInput(type, context)) return { attributed: false, context };
  return {
    attributed: true,
    context,
    direction: scrollGestureDirection({
      type,
      key: context.key,
      touchDeltaY: candidate?.touchDeltaY,
    }),
  };
}

test("an upward touch at a chained list's top is the transcript's gesture", () => {
  const nested = fakeNestedOwner({ scrollTop: 0, scrollHeight: 760, clientHeight: 260 });
  // Finger travels down 30px: content moves up (-1). The list is at its top.
  const event = fakeInputEvent(new Event("touchmove"), nested);
  const result = attributedDirection("touchmove", event, nested, { touchDeltaY: 30 });
  assert.equal(result.attributed, true);
  assert.equal(result.direction, -1);
  assert.equal(upwardGestureTakesOverFollow({ direction: result.direction, scrollTop: 400 }), true);
});

test("an upward touch a chained list can still consume stays the list's", () => {
  const nested = fakeNestedOwner({ scrollTop: 200, scrollHeight: 760, clientHeight: 260 });
  const event = fakeInputEvent(new Event("touchmove"), nested);
  const result = attributedDirection("touchmove", event, nested, { touchDeltaY: 30 });
  assert.equal(result.attributed, false);
});

test("a downward touch at a chained list's bottom hands over to the transcript", () => {
  const nested = fakeNestedOwner({ scrollTop: 500, scrollHeight: 760, clientHeight: 260 });
  // Finger travels up 30px: content moves down (+1). The list is at its bottom.
  const event = fakeInputEvent(new Event("touchmove"), nested);
  const result = attributedDirection("touchmove", event, nested, { touchDeltaY: -30 });
  assert.equal(result.attributed, true);
  assert.equal(result.direction, 1);
});

test("a downward touch a chained list can still consume stays the list's", () => {
  const nested = fakeNestedOwner({ scrollTop: 200, scrollHeight: 760, clientHeight: 260 });
  const event = fakeInputEvent(new Event("touchmove"), nested);
  const result = attributedDirection("touchmove", event, nested, { touchDeltaY: -30 });
  assert.equal(result.attributed, false);
});

test("a directionless touchstart keeps the geometry answer at a chained list", () => {
  const atTop = fakeNestedOwner({ scrollTop: 0, scrollHeight: 760, clientHeight: 260 });
  const startEvent = fakeInputEvent(new Event("touchstart"), atTop);
  assert.equal(attributedDirection("touchstart", startEvent, atTop, undefined).attributed, false);
  const moveEvent = fakeInputEvent(new Event("touchmove"), atTop);
  assert.equal(attributedDirection("touchmove", moveEvent, atTop, { touchDeltaY: 0 }).attributed, false);
});

test("scrolling keys hand over at a chained list's edge in their own direction", () => {
  const atTop = fakeNestedOwner({ scrollTop: 0, scrollHeight: 760, clientHeight: 260 });
  const up = fakeInputEvent(new KeyboardEvent("keydown", { key: "ArrowUp" }), atTop);
  const upResult = attributedDirection("keydown", up, atTop, undefined);
  assert.equal(upResult.attributed, true);
  assert.equal(upResult.direction, -1);
  const downAtTop = fakeInputEvent(new KeyboardEvent("keydown", { key: "ArrowDown" }), atTop);
  assert.equal(attributedDirection("keydown", downAtTop, atTop, undefined).attributed, false);
  const atBottom = fakeNestedOwner({ scrollTop: 500, scrollHeight: 760, clientHeight: 260 });
  const end = fakeInputEvent(new KeyboardEvent("keydown", { key: "End" }), atBottom);
  const endResult = attributedDirection("keydown", end, atBottom, undefined);
  assert.equal(endResult.attributed, true);
  assert.equal(endResult.direction, 1);
  const pageUpAtBottom = fakeInputEvent(new KeyboardEvent("keydown", { key: "PageUp" }), atBottom);
  assert.equal(attributedDirection("keydown", pageUpAtBottom, atBottom, undefined).attributed, false);
});

test("the tracked touch names moves by identifier and ends cleanly", () => {
  let active = advanceTrackedTouch(null, "touchstart", { identifier: 7, clientY: 300 });
  assert.deepEqual(active, { identifier: 7, clientY: 300 });
  // A second finger starting does not steal the tracked drag.
  active = advanceTrackedTouch(active, "touchstart", { identifier: 9, clientY: 100 });
  assert.deepEqual(active, { identifier: 7, clientY: 300 });
  // Moves of the other finger name no direction.
  assert.equal(trackedTouchDeltaY(active, { identifier: 9, clientY: 60 }), undefined);
  // Moves of the tracked finger name travel since its previous point.
  assert.equal(trackedTouchDeltaY(active, { identifier: 7, clientY: 330 }), 30);
  active = advanceTrackedTouch(active, "touchmove", { identifier: 7, clientY: 330 });
  assert.deepEqual(active, { identifier: 7, clientY: 330 });
  // Another finger ending leaves the tracked drag armed.
  active = advanceTrackedTouch(active, "touchend", { identifier: 9, clientY: 60 });
  assert.deepEqual(active, { identifier: 7, clientY: 330 });
  // The tracked finger ending (or being cancelled) clears the session, so
  // the next drag inherits no stale point or direction.
  active = advanceTrackedTouch(active, "touchend", { identifier: 7, clientY: 330 });
  assert.equal(active, null);
  assert.equal(trackedTouchDeltaY(active, { identifier: 7, clientY: 10 }), undefined);
  active = advanceTrackedTouch(null, "touchstart", { identifier: 3, clientY: 500 });
  active = advanceTrackedTouch(active, "touchcancel", { identifier: 3, clientY: 500 });
  assert.equal(active, null);
});

/*
  A retained pane hidden mid-drag misses its touchend: the hidden wrap is
  inert and pointer-events:none, so the lifted finger never reaches
  `endTouchDrag`. The hide transition is therefore a touch-lifecycle edge —
  it must drop the tracked finger with the disclosure hold, the queued
  follow frame and the prepend hold it already releases (useTranscriptScroll's
  `becameHidden` layout effect). Until it does, the stale identifier survives
  and `advanceTrackedTouch` refuses every later touchstart/move by that
  gesture's rule (a start never steals a tracked drag), so a fresh touch on
  the revisited pane names no direction: at a chained list's edge the gesture
  keeps the geometry-only answer (direction 0, consumed) instead of taking
  over follow from the transcript.
*/
test("hiding a retained pane ends the tracked touch like touchend does", () => {
  const hook = readTranscriptModuleSync("hooks/useTranscriptScroll.ts");
  const becameHidden = hook.match(
    /if \(becameHidden\) \{([\s\S]*?)\n    \}/,
  )?.[1];
  assert.ok(becameHidden, "the becameHidden cleanup block is missing");
  assert.match(
    becameHidden,
    /activeTouchRef\.current = null;/,
    "the hide transition must clear the tracked touch so a missed touchend cannot strand its identifier",
  );
  // The clearing rides the same cleanup as the existing gesture-adjacent
  // releases, before the retained offset is captured — not a timeout or a
  // second gesture owner.
  for (const release of ["releaseDisclosureAnchor();", "cancelFollowScroll();", "releasePrependAnchor();"]) {
    assert.match(becameHidden, new RegExp(release.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
  assert.ok(
    becameHidden.indexOf("activeTouchRef.current = null;") <
      becameHidden.indexOf("retainedScrollTopRef.current = lastLaidOutScrollTopRef.current;"),
    "the tracked touch ends with the other releases, before the retained offset is captured",
  );
});

test("a fresh touch after the hide names its direction at a chained list's edge", () => {
  // Replay the lifecycle the hide now ends: finger 7 tracked mid-drag, pane
  // hidden (its touchend missed), finger 7 gone, then a fresh touch after the
  // revisit. With the tracked session cleared at hide, the fresh start is
  // adopted and its move names -1 (finger down, content up).
  let active = advanceTrackedTouch(null, "touchstart", { identifier: 7, clientY: 300 });
  active = advanceTrackedTouch(active, "touchmove", { identifier: 7, clientY: 330 });
  assert.deepEqual(active, { identifier: 7, clientY: 330 });
  active = null;
  const fresh = advanceTrackedTouch(active, "touchstart", { identifier: 3, clientY: 500 });
  assert.deepEqual(fresh, { identifier: 3, clientY: 500 });
  const deltaY = trackedTouchDeltaY(fresh, { identifier: 3, clientY: 530 });
  assert.equal(deltaY, 30);
  // At the nested list's top that direction is the transcript's gesture: the
  // chained owner does not consume it, and the upward direction takes over
  // follow — the behaviour the stale identifier used to suppress.
  const direction = scrollGestureDirection({ type: "touchmove", touchDeltaY: deltaY });
  assert.equal(direction, -1);
  const atTop = fakeNestedOwner({ scrollTop: 0, scrollHeight: 760, clientHeight: 260 });
  assert.equal(chainedOwnerConsumesGesture(atTop, direction), false);
  assert.equal(upwardGestureTakesOverFollow({ direction, scrollTop: 400 }), true);
  // The pre-fix stale path, for contrast: finger 7 still tracked means the
  // fresh start/move name nothing (delta undefined, direction 0, consumed).
  const stale = advanceTrackedTouch({ identifier: 7, clientY: 330 }, "touchstart", { identifier: 3, clientY: 500 });
  assert.deepEqual(stale, { identifier: 7, clientY: 330 });
  assert.equal(trackedTouchDeltaY(stale, { identifier: 3, clientY: 530 }), undefined);
  assert.equal(chainedOwnerConsumesGesture(atTop, 0), true);
});

test("a paging key steps by one viewport less the overlap line", () => {
  assert.equal(scrollPageStepPx("PageUp", 686), -646);
  assert.equal(scrollPageStepPx("PageDown", 686), 646);
  assert.equal(scrollPageStepPx("PageUp", 30), 0, "a viewport thinner than the overlap cannot page");
});

test("non-paging keys and a box without layout ask for no step", () => {
  assert.equal(scrollPageStepPx("ArrowDown", 686), 0);
  assert.equal(scrollPageStepPx(" ", 686), 0);
  assert.equal(scrollPageStepPx("PageDown", 0), 0);
});

/*
  Synchronous upward takeover (spec 09 §9.1): the first upward gesture that
  can move this scroller releases follow at the gesture itself, so a queued
  follow frame and a scroll event delivered long afterwards (past the 200 ms
  gesture window) can never re-bottom the reader. The sequence below replays
  the hook's exact composition: gesture attribution -> direction takeover ->
  late scroll reduction -> follow gate.
*/
test("wheel, keys, touch and scrollbar drags name their direction", () => {
  assert.equal(scrollGestureDirection({ type: "wheel", wheelDeltaY: -120 }), -1);
  assert.equal(scrollGestureDirection({ type: "wheel", wheelDeltaY: 120 }), 1);
  assert.equal(scrollGestureDirection({ type: "wheel", wheelDeltaY: 0 }), 0);
  assert.equal(scrollGestureDirection({ type: "keydown", key: "ArrowUp" }), -1);
  assert.equal(scrollGestureDirection({ type: "keydown", key: "PageUp" }), -1);
  assert.equal(scrollGestureDirection({ type: "keydown", key: "Home" }), -1);
  assert.equal(scrollGestureDirection({ type: "keydown", key: "ArrowDown" }), 1);
  assert.equal(scrollGestureDirection({ type: "keydown", key: "PageDown" }), 1);
  assert.equal(scrollGestureDirection({ type: "keydown", key: "End" }), 1);
  assert.equal(scrollGestureDirection({ type: "keydown", key: " " }), 1);
  assert.equal(scrollGestureDirection({ type: "keydown", key: "a" }), 0);
  // A finger moving down moves the content up; a scrollbar thumb follows the pointer.
  assert.equal(scrollGestureDirection({ type: "touchmove", touchDeltaY: 30 }), -1);
  assert.equal(scrollGestureDirection({ type: "touchmove", touchDeltaY: -30 }), 1);
  assert.equal(scrollGestureDirection({ type: "pointermove", pointerDeltaY: -20 }), -1);
  assert.equal(scrollGestureDirection({ type: "pointermove", pointerDeltaY: 20 }), 1);
  assert.equal(scrollGestureDirection({ type: "pointerdown" }), 0);
  assert.equal(scrollGestureDirection({ type: "touchstart" }), 0);
});

test("only an upward gesture with room above takes over follow", () => {
  assert.equal(upwardGestureTakesOverFollow({ direction: -1, scrollTop: 400 }), true);
  assert.equal(upwardGestureTakesOverFollow({ direction: 1, scrollTop: 400 }), false);
  assert.equal(upwardGestureTakesOverFollow({ direction: 0, scrollTop: 400 }), false);
  assert.equal(upwardGestureTakesOverFollow({ direction: -1, scrollTop: 0 }), false);
});

test("a queued follow cancelled by an upward wheel stays cancelled past the gesture window", () => {
  let pinned = true;
  let followQueued = true;
  const scrollTop = 400;
  // The gesture is attributed to this scroller and names itself upward.
  assert.equal(isScrollGestureInput("wheel", { nestedOwner: false }), true);
  const direction = scrollGestureDirection({ type: "wheel", wheelDeltaY: -120 });
  if (upwardGestureTakesOverFollow({ direction, scrollTop })) {
    pinned = false;
    followQueued = false;
  }
  assert.equal(pinned, false);
  assert.equal(followQueued, false);
  // The scroll event arrives long after the 200 ms window: the reducer sees
  // an unpinned scroller and the follow gate refuses to re-bottom it.
  assert.equal(isRecentScrollGesture(5_000, 0), false);
  const late = reduceTranscriptScroll({
    previousScrollTop: 500,
    scrollTop: 380,
    scrollHeight: 1_000,
    clientHeight: 500,
    wasPinned: pinned,
    tolerancePx: 1,
  });
  pinned = late.pinned;
  assert.equal(pinned, false);
  assert.equal(followQueued, false, "no follow frame may be scheduled after takeover");
});

test("an upward gesture a nested scroller consumes never takes over the transcript", () => {
  let pinned = true;
  const attributed = isScrollGestureInput("wheel", { nestedOwner: true });
  assert.equal(attributed, false);
  if (attributed && upwardGestureTakesOverFollow({
    direction: scrollGestureDirection({ type: "wheel", wheelDeltaY: -120 }),
    scrollTop: 400,
  })) {
    pinned = false;
  }
  assert.equal(pinned, true);
});

test("a downward gesture to the tail still re-pins follow", () => {
  const direction = scrollGestureDirection({ type: "wheel", wheelDeltaY: 120 });
  assert.equal(upwardGestureTakesOverFollow({ direction, scrollTop: 400 }), false);
  const transition = reduceTranscriptScroll({
    previousScrollTop: 450,
    scrollTop: 500 - TRANSCRIPT_REPIN_THRESHOLD_PX + 1,
    scrollHeight: 1_000,
    clientHeight: 500,
    wasPinned: false,
  });
  assert.equal(transition.pinned, true);
});

test("an upward wheel at the very top is a reach, not a takeover", () => {
  assert.equal(
    upwardGestureTakesOverFollow({
      direction: scrollGestureDirection({ type: "wheel", wheelDeltaY: -120 }),
      scrollTop: 0,
    }),
    false,
  );
});

test("the transcript hook wires the upward takeover into its gesture listener", async () => {
  const hook = await readFile(
    new URL("../src/features/chat/transcript/hooks/useTranscriptScroll.ts", import.meta.url),
    "utf8",
  );
  assert.match(hook, /upwardGestureTakesOverFollow\(\{/);
  assert.match(hook, /direction: scrollGestureDirection\(\{/);
  // The takeover releases through the one follow exit, which cancels the
  // queued follow frame instead of leaving it to fire after the gesture.
  assert.match(hook, /if \(\s*el &&\s*upwardGestureTakesOverFollow[\s\S]{0,600}?releaseFollow\(\);/);
  assert.match(hook, /addEventListener\("pointermove", markScrollGesture/);
  assert.match(hook, /removeEventListener\("pointermove", markScrollGesture\)/);
  assert.match(hook, /window\.addEventListener\("pointerup", endScrollbarDrag/);
  assert.match(hook, /window\.removeEventListener\("pointerup", endScrollbarDrag\)/);
});
