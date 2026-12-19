import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
  type UIEventHandler,
} from "react";
import {
  isRecentScrollGesture,
  isScrollGestureInput,
  reduceTranscriptScroll,
  repinsFollowAfterScroll,
  TRANSCRIPT_SCROLL_ROUNDING_TOLERANCE_PX,
  type ScrollInputType,
} from "../lib/transcript-scroll";
import { readScrollInputContext } from "../lib/scroll-input";
import {
  captureVisibleFragment,
  remeasureVisibleFragment,
  resolvePrependAnchor,
  resolveReadingHoldFrame,
  PREPEND_ANCHOR_TOLERANCE_PX,
  type VisibleFragmentAnchor,
} from "../lib/transcript-prepend-anchor";
import type { DisclosureAnchorNotifier } from "../lib/disclosure-anchor-context";
import { useDisclosureAnchor } from "./use-disclosure-anchor";

export type FollowScroll = {
  scrollRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  showJump: boolean;
  handleScroll: UIEventHandler<HTMLDivElement>;
  jumpToLatest: () => void;
  scheduleFollowScroll: () => void;
  releaseFollow: () => void;
  /**
   * Arm a reading-position hold for an explicit older-page read: the fragment
   * in view keeps its viewport offset while the page grows the rows above it.
   */
  holdReadingPosition: () => void;
  /** Apply that hold once the read's rows are mounted, and release it. */
  settleReadingPosition: () => void;
  /**
   * Whether follow is still pinned to the bottom, read after a scroll event.
   *
   * It is the state the main transcript's own history gate uses, exposed so a
   * nested scroller reads the same position instead of guessing it from pixels.
   */
  isPinned: () => boolean;
  /**
   * When this scroller's reader last drove it with real input, whatever the
   * kind: wheel, touch, a scrollbar drag, or a native scrolling key.
   *
   * A surface that must not mistake its own layout compensation for a reader
   * reach asks this instead of watching one input kind, so every way a reader
   * can scroll counts and a programmatic write carries no timestamp at all.
   */
  readerIntentAt: () => number;
  /** Provided around this scroller's rows so their disclosures can hold it. */
  disclosureAnchorNotifier: DisclosureAnchorNotifier;
};

/**
 * Stick-to-bottom follow for a nested scroller (D302).
 *
 * Same contract as the main transcript: pin on mount, follow while pinned,
 * release only on a real upward gesture, and re-pin from a jump control.
 * Layout clamps and programmatic `scrollTo` never count as a user gesture.
 * A manual disclosure holds its own reading position here too (#324), and the
 * hold also reaches the scroller this one is nested in, because growing these
 * rows grows that one's content as well.
 */
/**
 * How a nested scroller's follow state behaves for its surface.
 *
 * The defaults keep ToolRow's contract. The delegate transcript opts into the
 * gesture rule because it grows its own rows above a released reader: the
 * browser compensates that growth by moving the offset down, and that can land
 * on the window's end without anyone reaching it. Such a compensation is a
 * layout clamp, so it must not take the viewport back from the reader.
 */
export type FollowScrollOptions = {
  /** A released viewport re-pins only from a real gesture, never from a clamp. */
  readonly repinRequiresGesture?: boolean;
  /**
   * Whether this scroller's loaded end is the newest row of its own chain.
   *
   * A surface that pages forward reads a range whose end is not the tail: its
   * bottom is where the next page begins, so it is never a position to follow.
   * The surface answers this on every scroll event, and the default `true`
   * keeps the plain stick-to-bottom contract for every other scroller.
   */
  readonly loadedEndIsLatest?: () => boolean;
  /**
   * Whether this scroller mounts only a slice of its loaded rows behind
   * estimated spacers (the delegate pane's window). Opt-in: a windowed hold
   * coarse-writes from the gained height while its fragment is unmounted,
   * then stays armed on the one captured offset — applying on every mounted
   * frame, so a frame still carrying spacer estimates above the fragment is
   * corrected by the relayout that replaces them — until the reader's
   * gesture, a jump/release, or the next reach's fresh capture ends it.
   * The default `false` keeps every other consumer's contract unchanged.
   */
  readonly windowedHold?: boolean;
  /**
   * Whether the mount pin may wait for the first paint. The default pins in
   * the layout phase so no surface ever paints away from its tail. A surface
   * whose first paint is an empty/loading state and whose mount lands inside
   * a commit that also opens surrounding chrome opts in instead: reading
   * `scrollHeight` in the layout phase forces a synchronous relayout of the
   * whole page — the main transcript beside the opening panel included —
   * before first paint and before any passive effect (the history read) can
   * run. The pin state is still set synchronously; only the scroll lands
   * after paint, when the layout it reads is already clean, and the resize
   * observer owns every pin after that.
   */
  readonly pinAfterPaint?: boolean;
};
export function useFollowScroll(options: FollowScrollOptions = {}): FollowScroll {
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const pinnedRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const lastScrollGestureAtRef = useRef(-Infinity);
  const followFrameRef = useRef(0);
  const [showJump, setShowJump] = useState(false);
  const optionsRef = useRef(options);
  optionsRef.current = options;
  /**
   * The reader's visible fragment, held across the commit an explicit
   * older-page read adds height above (ADR 0331). The dock's rows grow above a
   * released reading position, and native anchoring does not cover a scroller
   * sitting at the top or a page boundary that cuts a turn, so the hook keeps
   * the fragment itself: captured on the click, applied once after its rows
   * mount.
   */
  const prependAnchorRef = useRef<VisibleFragmentAnchor | null>(null);
  /**
   * The scroller's content height when the hold was taken.
   *
   * A prepend only grows the content above the held fragment, so the height the
   * scroller gained is exactly how far that fragment moved - the fallback for a
   * fragment the browser no longer lays out (see `applyPrependAnchor`).
   */
  const prependAnchorHeightRef = useRef<number | null>(null);
  /** The read that armed that hold has settled (see `settleReadingPosition`). */
  const prependAnchorSettledRef = useRef(false);
  /** Drop the hold and the read it was armed for, together. */
  const clearPrependAnchor = useCallback(() => {
    prependAnchorRef.current = null;
    prependAnchorHeightRef.current = null;
    prependAnchorSettledRef.current = false;
  }, []);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el) return;
    const targetTop = Math.max(0, el.scrollHeight - el.clientHeight);
    el.scrollTo({ top: targetTop, behavior });
    // Record the position the scroller actually reached, not the one that was
    // asked for: a fractional device pixel ratio lands a fraction of a pixel
    // away, and the intended value would make the following native scroll event
    // read as the user scrolling up.
    if (behavior === "auto") lastScrollTopRef.current = el.scrollTop;
  }, []);

  const cancelFollowScroll = useCallback(() => {
    cancelAnimationFrame(followFrameRef.current);
    followFrameRef.current = 0;
  }, []);

  const recordScrollPosition = useCallback((top: number) => {
    lastScrollTopRef.current = top;
  }, []);
  /**
   * The residual write of the armed hold: `true` while the hold owns the
   * position, `false` when there is nothing to hold any more.
   *
   * The correction is measured against the layout the browser already
   * produced, native anchoring included, so the two never compensate twice.
   *
   * A fragment the browser stopped laying out - the rows a prepended page
   * pushes out of the viewport are skipped by `content-visibility` - cannot be
   * re-measured, yet the page still moved it. The height the scroller gained is
   * that distance, because a prepend adds all of it above the held row, so the
   * hold falls back to the content height it recorded when it was taken.
   */
  const applyPrependAnchor = useCallback((): boolean => {
    const held = prependAnchorRef.current;
    if (!held) return false;
    const el = scrollRef.current;
    if (!el) {
      clearPrependAnchor();
      return false;
    }
    const anchorHeight = prependAnchorHeightRef.current;
    const windowed = optionsRef.current.windowedHold === true;
    const heightGained =
      anchorHeight === null ? 0 : el.scrollHeight - anchorHeight;
    const current = remeasureVisibleFragment(el, held.messageId);
    if (!prependAnchorSettledRef.current) {
      // The read this hold was taken for has not mounted its rows yet: no
      // intermediate commit may spend the hold, not a partial layout pass and
      // not a height the browser is still resolving. A windowed hold never
      // re-derives its captured offset from an intermediate layout: the
      // read's first publish can already carry spacer estimates above.
      if (current && !windowed) {
        prependAnchorRef.current = { ...held, offset: current.offset };
      }
      return true;
    }
    if (windowed) {
      // The windowed contract, owned here alone: while the fragment is not
      // mounted, coarse-write from the height gained above it (the slice
      // the window just published stands in for the rest) and keep waiting
      // on the one captured offset. Once the fragment is mounted, apply on
      // this frame at once — waiting for the row's own measurement signal
      // would race the frame that mounted it and, when that signal lands
      // without moving the layout again, never re-drive this hold — and
      // stay armed on the captured offset, re-deriving the correction from
      // it on every later frame, so a frame still carrying spacer estimates
      // above the fragment is corrected by the relayout that replaces them
      // rather than baked in. The hold ends only with its other owners:
      // the reader's gesture, a jump/release, or the next reach's fresh
      // capture. A settled read that added nothing above releases instead
      // of waiting for a mount that is not coming.
      if (!current && heightGained < PREPEND_ANCHOR_TOLERANCE_PX) {
        clearPrependAnchor();
        return false;
      }
      const frame = resolveReadingHoldFrame({ held, current, settled: true });
      if (frame.kind === "release") {
        clearPrependAnchor();
        return false;
      }
      if (frame.kind === "wait") {
        if (!current && heightGained >= PREPEND_ANCHOR_TOLERANCE_PX) {
          const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
          const target = Math.min(
            maxScrollTop,
            Math.max(0, held.contentTop + heightGained - held.offset),
          );
          if (Math.abs(target - el.scrollTop) >= PREPEND_ANCHOR_TOLERANCE_PX) {
            el.scrollTop = target;
            recordScrollPosition(el.scrollTop);
          }
        }
        return true;
      }
      if (!current) return true;
      const resolution = resolvePrependAnchor(held, current, el);
      if (resolution.target === null) {
        // On the captured offset for now; a later spacer relayout may still
        // walk the fragment off it, which the armed hold corrects then.
        return true;
      }
      el.scrollTop = resolution.target;
      recordScrollPosition(el.scrollTop);
      return true;
    }
    const gainedAbove = current
      ? current.contentTop - held.contentTop
      : heightGained;
    clearPrependAnchor();
    if (gainedAbove < PREPEND_ANCHOR_TOLERANCE_PX) return false;
    const maxScrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
    const target = Math.min(
      maxScrollTop,
      Math.max(0, held.contentTop + gainedAbove - held.offset),
    );
    if (Math.abs(target - el.scrollTop) < PREPEND_ANCHOR_TOLERANCE_PX) return false;
    el.scrollTop = target;
    recordScrollPosition(el.scrollTop);
    return true;
  }, [clearPrependAnchor, recordScrollPosition]);

  const holdReadingPosition = useCallback(() => {
    // A pinned scroller follows the newest row: rows added above it cannot
    // move the bottom, and a hold would only fight the follow.
    if (pinnedRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    const held = captureVisibleFragment(el);
    if (!held) return;
    prependAnchorRef.current = held;
    prependAnchorHeightRef.current = el.scrollHeight;
    prependAnchorSettledRef.current = false;
  }, []);

  const settleReadingPosition = useCallback(() => {
    if (!prependAnchorRef.current) return;
    prependAnchorSettledRef.current = true;
    applyPrependAnchor();
  }, [applyPrependAnchor]);
  const {
    notifier: disclosureAnchorNotifier,
    restore: restoreDisclosureAnchor,
    release: releaseDisclosureAnchor,
    isHeld: isDisclosureAnchorHeld,
  } = useDisclosureAnchor(
    scrollRef,
    useCallback(() => {
      cancelFollowScroll();
      pinnedRef.current = false;
      setShowJump(true);
    }, [cancelFollowScroll]),
    recordScrollPosition,
  );

  const markScrollGesture = useCallback(
    (event: Event) => {
      const input = readScrollInputContext(
        event,
        scrollRef.current,
        contentRef.current,
      );
      if (!isScrollGestureInput(event.type as ScrollInputType, input)) return;
      lastScrollGestureAtRef.current = performance.now();
      // A reader gesture after a windowed hold settled is the reader taking
      // the viewport back: the hold releases instead of snapping them to the
      // captured offset on the next layout frame. A gesture that arms the
      // next read captures a fresh hold afterwards, so it is unaffected.
      if (
        optionsRef.current.windowedHold === true &&
        prependAnchorSettledRef.current
      ) {
        clearPrependAnchor();
      }
      releaseDisclosureAnchor();
    },
    [clearPrependAnchor, releaseDisclosureAnchor],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.addEventListener("wheel", markScrollGesture, { passive: true });
    el.addEventListener("touchstart", markScrollGesture, { passive: true });
    el.addEventListener("touchmove", markScrollGesture, { passive: true });
    el.addEventListener("pointerdown", markScrollGesture, { passive: true });
    el.addEventListener("keydown", markScrollGesture, { passive: true });
    return () => {
      el.removeEventListener("wheel", markScrollGesture);
      el.removeEventListener("touchstart", markScrollGesture);
      el.removeEventListener("touchmove", markScrollGesture);
      el.removeEventListener("pointerdown", markScrollGesture);
      el.removeEventListener("keydown", markScrollGesture);
    };
  }, [markScrollGesture]);

  useLayoutEffect(() => {
    releaseDisclosureAnchor();
    clearPrependAnchor();
    cancelFollowScroll();
    pinnedRef.current = true;
    setShowJump(false);
    // Opt-in surfaces pin after paint instead (see `pinAfterPaint`): the
    // layout-phase scroll would force a page relayout before first paint.
    if (optionsRef.current.pinAfterPaint !== true) scrollToBottom();
  }, [cancelFollowScroll, clearPrependAnchor, releaseDisclosureAnchor, scrollToBottom]);

  useEffect(() => {
    if (optionsRef.current.pinAfterPaint === true) scrollToBottom();
  }, [scrollToBottom]);

  const scheduleFollowScroll = useCallback(() => {
    // A queued follow frame must not move the title the reader just toggled:
    // the observer below already refuses to, and this path would undo it.
    if (!pinnedRef.current || followFrameRef.current !== 0) return;
    if (isDisclosureAnchorHeld()) return;
    if (prependAnchorRef.current) return;
    followFrameRef.current = requestAnimationFrame(() => {
      followFrameRef.current = 0;
      if (pinnedRef.current) scrollToBottom();
    });
  }, [isDisclosureAnchorHeld, scrollToBottom]);

  // Re-pin in the observer callback itself (D287): a rAF scheduled from
  // ResizeObserver paints one unpinned frame before the follow lands. A held
  // disclosure position takes precedence — it is what keeps the clicked title
  // still while the dock's rows animate. (`useDisclosureAnchor` already passes
  // this hold outward to the scroller this one is nested in.) An explicit
  // earlier-page hold takes the position next: it owns it until its read lands,
  // so re-bottoming here would throw the reader's place away.
  const followScrollNow = useCallback(() => {
    if (restoreDisclosureAnchor()) return;
    if (applyPrependAnchor()) return;
    if (!pinnedRef.current) return;
    cancelFollowScroll();
    scrollToBottom();
  }, [applyPrependAnchor, cancelFollowScroll, restoreDisclosureAnchor, scrollToBottom]);

  useEffect(() => cancelFollowScroll, [cancelFollowScroll]);
  useEffect(() => releaseDisclosureAnchor, [releaseDisclosureAnchor]);
  useEffect(() => clearPrependAnchor, [clearPrependAnchor]);

  const handleScroll = useCallback<UIEventHandler<HTMLDivElement>>(() => {
    const el = scrollRef.current;
    if (!el) return;
    const wasPinned = pinnedRef.current;
    // Real input is compared exactly; without it, sub-pixel slack keeps a
    // fractional device pixel ratio from reading as the user scrolling up.
    const gesturing = isRecentScrollGesture(
      performance.now(),
      lastScrollGestureAtRef.current,
    );
    const transition = reduceTranscriptScroll({
      previousScrollTop: lastScrollTopRef.current,
      scrollTop: el.scrollTop,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      wasPinned,
      tolerancePx: gesturing ? 0 : TRANSCRIPT_SCROLL_ROUNDING_TOLERANCE_PX,
    });
    lastScrollTopRef.current = el.scrollTop;
    if (transition.releasedFollow) cancelFollowScroll();
    if (gesturing && transition.releasedFollow) {
      pinnedRef.current = false;
      setShowJump(true);
    } else if (transition.releasedFollow) {
      pinnedRef.current = wasPinned;
      setShowJump(!wasPinned);
      scheduleFollowScroll();
    } else {
      /*
        A released viewport is only handed back by the reader. Rows growing
        above them move the offset down through the browser's own compensation,
        and that can land the scroller on the window's end; a surface that
        grows its own rows therefore re-pins from a gesture and from nothing
        else. A pinned viewport keeps following either way.
      */
      const repin = repinsFollowAfterScroll({
        pinned: transition.pinned,
        wasPinned,
        readerIntent: gesturing,
        repinRequiresGesture: options.repinRequiresGesture === true,
        endIsLatest: options.loadedEndIsLatest
          ? options.loadedEndIsLatest()
          : true,
      });
      pinnedRef.current = repin;
      setShowJump(repin ? transition.showJump : true);
    }
  }, [
    cancelFollowScroll,
    options.loadedEndIsLatest,
    options.repinRequiresGesture,
    scheduleFollowScroll,
  ]);

  useEffect(() => {
    const content = contentRef.current;
    const scroller = scrollRef.current;
    if (!content || !scroller || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(followScrollNow);
    ro.observe(content, { box: "border-box" });
    ro.observe(scroller, { box: "border-box" });
    return () => ro.disconnect();
  }, [followScrollNow]);

  const jumpToLatest = useCallback(() => {
    releaseDisclosureAnchor();
    clearPrependAnchor();
    pinnedRef.current = true;
    setShowJump(false);
    scrollToBottom(
      window.matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    );
  }, [clearPrependAnchor, releaseDisclosureAnchor, scrollToBottom]);

  const releaseFollow = useCallback(() => {
    releaseDisclosureAnchor();
    clearPrependAnchor();
    cancelFollowScroll();
    pinnedRef.current = false;
    setShowJump(true);
  }, [cancelFollowScroll, clearPrependAnchor, releaseDisclosureAnchor]);

  return {
    scrollRef,
    contentRef,
    showJump,
    handleScroll,
    jumpToLatest,
    scheduleFollowScroll,
    releaseFollow,
    holdReadingPosition,
    settleReadingPosition,
    isPinned: () => pinnedRef.current,
    readerIntentAt: () => lastScrollGestureAtRef.current,
    disclosureAnchorNotifier,
  };
}

