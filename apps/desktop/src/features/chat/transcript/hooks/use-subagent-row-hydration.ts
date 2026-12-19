import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import {
  classifySubagentRowChange,
  subagentPaneVisible,
} from "../../../../lib/subagent-hydration";
import {
  clampSubagentRowWindow,
  computeSubagentRowWindow,
  createSubagentRowLayoutCache,
  subagentPromptIndexOf,
  stepSubagentRowWindow,
  shiftSubagentRowSlice,
  SUBAGENT_ROW_WINDOW_STEP_ROWS,
  type SubagentRowWindow,
} from "../../../../lib/subagent-row-window";

/** The mounted slice of the loaded rows, in the terms the pane renders. */
export type SubagentRowWindowState = {
  /** First mounted row, as an index into the loaded rows (prompt included). */
  readonly start: number;
  /** One past the last mounted row. */
  readonly end: number;
  /** First mounted row that is not a turn's prompt. */
  readonly startRow: number;
  /** Pixel height of the unmounted rows above the slice. */
  readonly topSpacer: number;
  /** Pixel height of the unmounted rows below the slice. */
  readonly bottomSpacer: number;
  /**
   * Index of the slice turn's prompt when it mounts separately above the
   * slice, or `null` when the prompt is inside the slice (or none precedes).
   */
  readonly promptIndex: number | null;
  /** Unmounted height above the separate prompt. */
  readonly promptTopSpacer: number;
  /** Unmounted height between the separate prompt and the slice. */
  readonly promptGapSpacer: number;
  /** The slice is still travelling to its target, or a focus jump is owed. */
  readonly pending: boolean;
  /** The slice reaches the loaded rows' first row. */
  readonly atLoadedStart: boolean;
  /** The slice reaches the loaded rows' last row. */
  readonly atLoadedEnd: boolean;
  /**
   * Length of the `keys` this slice was computed for. A caller that must
   * settle layout changes the slice itself produced (a prepend's reading
   * hold) waits for this to name the grown list before applying its
   * compensation, because until then the anchor row is not in the DOM.
   */
  readonly loadedLength: number;
};

const EMPTY_WINDOW: SubagentRowWindowState = {
  start: 0,
  end: 0,
  startRow: 0,
  topSpacer: 0,
  bottomSpacer: 0,
  promptIndex: null,
  promptTopSpacer: 0,
  promptGapSpacer: 0,
  pending: false,
  atLoadedStart: true,
  atLoadedEnd: true,
  loadedLength: 0,
};

type Slice = { readonly start: number; readonly end: number };

/**
 * The input facts a published slice was computed for, snapshotted at publish
 * time. Only stable fields belong here: list and prompt-key identities, the
 * scroller/reserve refs, visibility, and the focus naming. Callback fields
 * (`isPinnedToTail`, `onReachLoadedEnd`) are recreated per render by callers
 * and read live when a reconcile runs, so their identity must never read as an
 * external change; the published `windowState` itself is likewise excluded,
 * since a self-publish commit always changes it.
 */
type InputSignature = {
  readonly keys: readonly string[];
  readonly promptKeys: ReadonlySet<string>;
  readonly scrollRef: RefObject<HTMLElement | null>;
  readonly topReserveRef: RefObject<HTMLElement | null>;
  readonly visible: boolean;
  readonly focusIndex: number | null;
  readonly focusRequestId: number;
  readonly focusPending: boolean;
};

/**
 * The mounted slice of a delegate transcript's loaded rows (see
 * `lib/subagent-row-window` and `lib/subagent-hydration`).
 *
 * The loaded interval is the store's contiguous window, cursors and all; this
 * hook bounds only what reaches the DOM: the rows intersecting the viewport
 * band plus a bounded overscan, with exact measured spacers for the rest.
 * Row heights are measured off the mounted wrappers (`registerRow`) and keyed
 * by the rows' stable identities, so a prepend shifts indices but never
 * identities, and measured heights survive paging in both directions.
 *
 * The slice travels by bounded steps: a commit creates at most one step of
 * new row elements while it is on its way, and the visible band is mounted
 * whole in every commit. A disjoint target (a search jump, a jump to the
 * tail) replaces the slice outright - still bounded by the window cap. Steps
 * pause while the pane has no visible box and resume when it reappears.
 *
 * `growTowardTop` / `growTowardBottom` are the pane's boundary reaches made
 * of the window first: the grant asks for the slice to travel to the loaded rows'
 * edge, and only a travel that completes at that edge is a page boundary -
 * the pane reads the next page there, never from a half-travelled slice.
 */
export function useSubagentRowWindow(input: {
  /** Row identities of the whole loaded transcript, in physical order. */
  readonly keys: readonly string[];
  /** Keys of the turn-opening (prompt) rows among `keys`. */
  readonly promptKeys: ReadonlySet<string>;
  readonly scrollRef: RefObject<HTMLElement | null>;
  /** The fixed-height band above the slice (the older-loading furniture). */
  readonly topReserveRef: RefObject<HTMLElement | null>;
  /** Whether the pane has a visible box to draw into right now. */
  readonly visible: boolean;
  /** Whether the reader is pinned to the chain's newest row right now. */
  readonly isPinnedToTail: () => boolean;
  /** A search target's index into `keys`, or `null` when none is resolved. */
  readonly focusIndex: number | null;
  /** The search request this focus belongs to (0 when there is none). */
  readonly focusRequestId: number;
  /** A search target exists but its row is not in the loaded rows yet. */
  readonly focusPending: boolean;
  /** A downward travel completed at the loaded rows' end. */
  readonly onReachLoadedEnd?: () => void;
}): {
  readonly windowState: SubagentRowWindowState;
  /** Ref callback factory inputs: report each mounted row wrapper by key. */
  readonly registerRow: (key: string, element: HTMLElement | null) => void;
  readonly growTowardTop: () => void;
  readonly growTowardBottom: () => void;
} {
  const inputRef = useRef(input);
  inputRef.current = input;
  const [state, setState] = useState<SubagentRowWindowState>(() => {
    const keys = input.keys;
    if (!keys.length) return EMPTY_WINDOW;
    const promptKeys = input.promptKeys;
    const first = computeSubagentRowWindow({
      keys,
      promptKeys,
      measuredHeights: new Map(),
      scrollTop: 0,
      viewportHeight: 0,
      pinnedToTail: true,
    });
    return {
      start: first.start,
      end: first.end,
      startRow: first.start < keys.length && promptKeys.has(keys[first.start] as string)
        ? first.start + 1
        : first.start,
      topSpacer: first.topSpacer,
      bottomSpacer: first.bottomSpacer,
      promptIndex: first.promptIndex >= 0 ? first.promptIndex : null,
      promptTopSpacer: 0,
      promptGapSpacer: 0,
      pending: false,
      atLoadedStart: first.start === 0 || (first.promptIndex === 0 && first.start === 1),
      loadedLength: keys.length,
      atLoadedEnd: first.end === keys.length,
    };
  });

  const measuredRef = useRef(new Map<string, number>());
  /**
   * The one row layout: rebuilt only when the ordered keys or a measured
   * height actually changes (see `createSubagentRowLayoutCache`). Pure
   * scroll, resize, reserve, focus, and preservation selects a slice from
   * it without rebuilding; the window computation and the published
   * spacers read this same prefix sum in a landing.
   */
  const layoutCacheRef = useRef(createSubagentRowLayoutCache());
  const elementsRef = useRef(new Map<string, HTMLElement>());
  const sliceRef = useRef<Slice | null>(
    input.keys.length ? { start: state.start, end: state.end } : null,
  );
  /** The exact window object last handed to `setState`; the publish guard. */
  const publishedRef = useRef(state);
  /**
   * Set when the latest commit was published by this hook's own reconcile.
   * The every-commit layout effect below consumes it: a commit the hook
   * caused itself never re-enters reconcile synchronously, so a step chain
   * (travel, or settling against freshly measured heights and the browser's
   * scroll anchoring) advances one step per frame through `arm` instead of
   * nesting layout updates until React stops the cascade.
   */
  const selfPublishRef = useRef(false);
  /**
   * The input signature snapshotted by `publish` for the commit above. The
   * layout effect compares it with the committing input: an external change
   * (new keys, focus, visibility, scroller) coalesced into a self-publish
   * commit must reconcile synchronously once in that commit, or a frame
   * paints slice indices computed for the previous input.
   */
  const selfPublishInputRef = useRef<InputSignature | null>(null);
  const previousKeysRef = useRef<readonly string[] | null>(null);
  const viewportRef = useRef({ scrollTop: 0, height: 0 });
  /**
   * The slice preserved across a prepend, held until the scroller's real
   * offset moves. The reading hold compensates after this reconcile runs in
   * the commit that publishes the grown slice, so for that one interval the
   * recorded offset still names the pre-compensation position: re-deriving
   * the slice from it would step toward the new head before the compensation
   * lands. The compensation's own move is absorbed once (see the reconcile);
   * the reader's next scroll releases the preservation, and a replaced list
   * never matches it.
   */
  const preservedRef = useRef<{
    readonly keys: readonly string[];
    readonly slice: Slice;
    scrollTop: number;
    absorbed: boolean;
  } | null>(null);
  const growRef = useRef({ above: false, below: false });
  /**
   * The search request this window currently honours, or `null` once the
   * reader's own boundary reach has released it. A new request id re-arms
   * the focus; the released id never drives the window again, even though
   * the tab still names the same hit.
   */
  const focusRequestRef = useRef<number | null>(null);
  /** The search request a boundary grant released; it never re-arms. */
  const releasedFocusRequestRef = useRef<number | null>(null);
  const frameRef = useRef(0);
  /** Pending no-rAF fallback timer (see `arm`); at most one, cleared on dispose. */
  const fallbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disposedRef = useRef(false);
  const reconcileRef = useRef<() => void>(() => {});

  const arm = useCallback(() => {
    if (frameRef.current || fallbackTimerRef.current !== null || disposedRef.current) return;
    if (typeof requestAnimationFrame === "function") {
      frameRef.current = requestAnimationFrame(() => {
        frameRef.current = 0;
        reconcileRef.current();
      });
      return;
    }
    // No rAF in this host: never stall silently after a consumed
    // self-publish. One bounded timeout paces the successor like a frame;
    // it is the only pending schedule and is cancelled on dispose.
    if (typeof setTimeout !== "function") return;
    fallbackTimerRef.current = setTimeout(() => {
      fallbackTimerRef.current = null;
      if (!disposedRef.current) reconcileRef.current();
    }, 16);
  }, []);

  const rowObserverRef = useRef<ResizeObserver | null>(null);
  const registerRow = useCallback((key: string, element: HTMLElement | null) => {
    const elements = elementsRef.current;
    if (element) {
      elements.set(key, element);
      rowObserverRef.current?.observe(element);
    } else {
      const previous = elements.get(key);
      elements.delete(key);
      if (previous) rowObserverRef.current?.unobserve(previous);
    }
  }, []);

  useEffect(() => {
    if (typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver((entries) => {
      let changed = false;
      for (const entry of entries) {
        const element = entry.target as HTMLElement;
        const key = element.dataset.subagentRowKey;
        if (!key) continue;
        const height = element.offsetHeight;
        if (!(height > 0)) continue;
        const measured = measuredRef.current;
        if (measured.get(key) !== height) {
          measured.set(key, height);
          layoutCacheRef.current.invalidate();
          changed = true;
        }
      }
      if (changed) arm();
    });
    rowObserverRef.current = observer;
    for (const element of elementsRef.current.values()) observer.observe(element);
    return () => {
      observer.disconnect();
      rowObserverRef.current = null;
    };
  }, [arm]);

  useEffect(() => {
    disposedRef.current = false;
    return () => {
      disposedRef.current = true;
      if (frameRef.current && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(frameRef.current);
      }
      frameRef.current = 0;
      if (fallbackTimerRef.current !== null) {
        clearTimeout(fallbackTimerRef.current);
        fallbackTimerRef.current = null;
      }
    };
  }, []);

  // Scroll and viewport observation: one rAF-coalesced reconcile per frame at
  // most, whichever source moved. The band is read from the scroller itself,
  // in content coordinates (the fixed furniture band above the slice is the
  // only height the content coordinate space does not know about).
  useEffect(() => {
    const scroller = inputRef.current.scrollRef.current;
    if (!scroller || typeof ResizeObserver !== "function") return;
    const readViewport = () => {
      const reserve = inputRef.current.topReserveRef.current?.offsetHeight ?? 0;
      viewportRef.current = {
        scrollTop: Math.max(0, scroller.scrollTop - reserve),
        height: scroller.clientHeight,
      };
    };
    readViewport();
    const onScroll = () => {
      readViewport();
      arm();
    };
    scroller.addEventListener("scroll", onScroll, { passive: true });
    const observer = new ResizeObserver(() => {
      readViewport();
      arm();
    });
    observer.observe(scroller);
    return () => {
      scroller.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, [arm]);

  useLayoutEffect(() => {
    reconcileRef.current = () => {
      const current = inputRef.current;
      if (
        focusRequestRef.current === null &&
        current.focusRequestId !== 0 &&
        current.focusRequestId !== releasedFocusRequestRef.current &&
        (current.focusIndex !== null || current.focusPending)
      ) {
        focusRequestRef.current = current.focusRequestId;
      }
      // A boundary grant is the reader taking the viewport back: it ends the
      // active search focus for this window in this same reconcile (a fresh
      // request id re-arms it), so the travel below is driven by where the
      // reader is, not by a hit they have already scrolled away from. The
      // released id is remembered so the arming above cannot resurrect it.
      if (growRef.current.above || growRef.current.below) {
        // Release the request this window currently honours; if none is armed
        // yet (the grant arrived in the same commit as the request), release
        // the request the tab is naming now, so it cannot arm afterwards.
        releasedFocusRequestRef.current =
          focusRequestRef.current ?? (current.focusRequestId !== 0 ? current.focusRequestId : releasedFocusRequestRef.current);
        focusRequestRef.current = null;
      }
      const scroller = current.scrollRef.current;
      const keys = current.keys;
      const count = keys.length;
      const measured = measuredRef.current;

      // Prune measurements (and remember the previous list) so indices can be
      // remapped by identity across growth, and memory stays loaded-sized.
      const previousKeys = previousKeysRef.current;
      if (previousKeys !== keys) {
        previousKeysRef.current = keys;
        if (measured.size) {
          const live = new Set(keys);
          let pruned = false;
          for (const key of measured.keys()) {
            if (!live.has(key)) {
              measured.delete(key);
              pruned = true;
            }
          }
          if (pruned) layoutCacheRef.current.invalidate();
        }
      }

      if (!count) {
        sliceRef.current = null;
        growRef.current = { above: false, below: false };
        publish(EMPTY_WINDOW);
        return;
      }

      // Remap the travelling slice by identity: a prepended page shifts the
      // slice's indices, a replaced interval drops it to the bounded tail
      // target the step below computes from empty.
      let slice = sliceRef.current;
      // A growth that prepended rows above the reader (`hiddenAbove > 0`)
      // keeps the slice that was mounted for the previous list: the reading
      // hold settles against that slice in this same layout transaction, so
      // re-deriving it from the not-yet-compensated scroll offset would
      // select the new head and cut the held fragment out of the DOM before
      // the compensation could measure it.
      let preservedSlice: Slice | null = null;
      // The recorded offset is the scroller's own: programmatic compensation
      // writes `scrollTop` without a scroll event necessarily preceding this
      // reconcile, so sync from the scroller before comparing or targeting.
      const liveScrollTop = current.scrollRef.current?.scrollTop ?? viewportRef.current.scrollTop;
      const recordedScrollTop = Math.max(0, liveScrollTop - (current.topReserveRef.current?.offsetHeight ?? 0));
      if (previousKeys !== keys) preservedRef.current = null;
      if (preservedRef.current) {
        const held = preservedRef.current;
        if (held.keys !== keys) {
          preservedRef.current = null;
        } else if (Math.abs(recordedScrollTop - held.scrollTop) <= 0.5) {
          preservedSlice = held.slice;
          slice = held.slice;
        } else if (!held.absorbed) {
          // The first offset move after preservation is the reading hold's
          // own compensation landing: absorb it as the new recorded offset
          // and keep the slice for the settles that follow. Re-deriving the
          // slice from the compensated offset in those same settles would
          // trade estimated tops for real ones a row at a time and walk the
          // reading line by their accumulated error. The reader's next
          // scroll moves the offset again with `absorbed` set, which releases.
          held.scrollTop = recordedScrollTop;
          held.absorbed = true;
          preservedSlice = held.slice;
          slice = held.slice;
        } else {
          preservedRef.current = null;
        }
      }
      if (slice && previousKeys && previousKeys !== keys) {
        const change = classifySubagentRowChange(previousKeys, keys);
        if (change.kind === "growth") {
          const shifted = shiftSubagentRowSlice(previousKeys, keys, slice);
          slice = shifted;
          if (shifted && change.hiddenAbove > 0) {
            preservedSlice = shifted;
            preservedRef.current = { keys, slice: shifted, scrollTop: recordedScrollTop, absorbed: false };
          }
        } else {
          slice = null;
        }
      }
      if (slice) {
        slice = {
          start: Math.max(0, Math.min(slice.start, count)),
          end: Math.max(Math.min(slice.start, count), Math.min(slice.end, count)),
        };
      }

      const po = current.scrollRef.current;
      const viewport = viewportRef.current;
      viewport.scrollTop = recordedScrollTop;
      if (po && (viewport.height !== po.clientHeight || viewport.scrollTop < 0)) {
        viewport.height = po.clientHeight;
      }
      const focusReleased =
        current.focusRequestId !== 0 &&
        current.focusRequestId === releasedFocusRequestRef.current;
      const focusIndex =
        !focusReleased &&
        current.focusIndex !== null &&
        current.focusIndex >= 0 &&
        current.focusIndex < count
          ? current.focusIndex
          : null;
      const pinned = focusIndex === null && current.isPinnedToTail();
      // A focus, a pin, or a boundary grant owns the slice from here on: the
      // preservation must not outlive the reconcile that overrode it.
      if (focusIndex !== null || pinned || growRef.current.above || growRef.current.below) {
        preservedRef.current = null;
      }
      // One layout for this landing: the computation that selects the slice
      // and the spacers published below read the same prefix sum, rebuilt
      // only when the ordered keys or a measured height changed.
      const layout = layoutCacheRef.current.layout(keys, measured);
      const target: SubagentRowWindow = computeSubagentRowWindow({
        keys,
        promptKeys: current.promptKeys,
        measuredHeights: measured,
        scrollTop: viewport.scrollTop,
        viewportHeight: viewport.height,
        focusIndex,
        pinnedToTail: pinned,
        layout,
      });

      // The core is what this commit must mount: the computed band, the rows
      // actually inside the viewport right now, a focus band, and any edge a
      // boundary grant has asked for. Grants are whole-edge intents: they
      // travel to the loaded rows' edge and are consumed there.
      let coreStart = target.core.start;
      let coreEnd = target.core.end;
      if (focusIndex === null && !pinned && viewport.height > 0 && slice) {
        const band = visibleBand(elementsRef.current, keys, slice, scroller);
        if (band) {
          coreStart = Math.min(coreStart, band.start);
          coreEnd = Math.max(coreEnd, band.end);
        }
      }
      // A preserved slice wins over the offset-derived band for this commit:
      // a search focus, a boundary grant, or a pin still overrides it, so a
      // reader who reached or jumped in the same commit is not held back.
      if (preservedSlice && focusIndex === null && !pinned && !growRef.current.above && !growRef.current.below) {
        coreStart = preservedSlice.start;
        coreEnd = preservedSlice.end;
      }
      const growNow = growRef.current;
      let desired: Slice = { start: target.start, end: target.end };
      if (focusIndex === null) {
        if (growNow.above) {
          const headRow = startRowOf(keys, current.promptKeys, slice?.start ?? desired.start);
          coreStart = Math.min(coreStart, Math.max(0, headRow - SUBAGENT_ROW_WINDOW_STEP_ROWS));
          desired = { start: 0, end: desired.end };
        }
        if (growNow.below) {
          // Anchor the travel at the mounted slice's own head: a downward
          // grant grows below the rows the reader is reading, it does not
          // re-target the slice at the viewport band (which, at the loaded
          // bottom, is the newest band) and step away from them. The core
          // keeps the visible band mounted either way.
          const tailRow = slice?.start ?? desired.start;
          coreEnd = Math.max(coreEnd, count);
          desired = { start: tailRow, end: count };
        }
      }
      desired = clampSubagentRowWindow(desired.start, desired.end, {
        start: coreStart,
        end: coreEnd,
      }, count);
      if (preservedSlice && focusIndex === null && !pinned && !growRef.current.above && !growRef.current.below) {
        desired = preservedSlice;
      }
      coreStart = Math.min(coreStart, desired.start);
      coreEnd = Math.max(coreEnd, desired.end);

      const prev: Slice = slice ?? { start: desired.start, end: desired.end };
      const stepping = slice !== null;
      const next: Slice = stepping
        ? stepSubagentRowWindow(prev, desired, { start: coreStart, end: coreEnd })
        : desired;

      const startRow = startRowOf(keys, current.promptKeys, next.start);
      const atLoadedEnd = next.end === count;
      const promptAt = subagentPromptIndexOf(keys, current.promptKeys, next.start);
      const separatePrompt = promptAt >= 0 && promptAt < next.start ? promptAt : null;
      // The loaded head is reached when the slice starts at the first row, or
      // when the first row is the slice turn's prompt standing separately
      // immediately above the slice: the physical head is mounted either way,
      // so a top reach there is a page boundary, not a travel through loaded
      // rows. (A slice whose separate prompt sits at the head but which still
      // starts below it has not reached the head yet: it travels first.)
      const atLoadedStart =
        next.start === 0 || (separatePrompt === 0 && next.start === 1);
      // A focus target outside the loaded rows is the store's to bring in
      // (its read is what `focusPending` waits on); it must not keep this
      // window `pending` forever, or a boundary reach at an edge the reader
      // can see would never settle. Only a target inside the loaded rows
      // that the slice has not reached yet is owed a travel.
      const focusOwed =
        (current.focusPending && focusIndex !== null) ||
        (focusIndex !== null &&
          focusIndex !== separatePrompt &&
          (focusIndex < next.start || focusIndex >= next.end));
      const travelling = next.start !== desired.start || next.end !== desired.end;
      const pending = travelling || focusOwed;

      sliceRef.current = next;
      const promptIndex = separatePrompt;
      publish({
        start: next.start,
        end: next.end,
        startRow,
        topSpacer: layout.tops[next.start] as number,
        bottomSpacer: layout.total - (layout.tops[next.end] as number),
        promptIndex,
        promptTopSpacer: promptIndex === null ? 0 : (layout.tops[promptIndex] as number),
        promptGapSpacer:
          promptIndex === null
            ? 0
            : (layout.tops[next.start] as number) - (layout.tops[promptIndex + 1] as number),
        pending,
        loadedLength: count,
        atLoadedStart,
        atLoadedEnd,
      });

      if (focusIndex === null) {
        if (growNow.above && atLoadedStart) growRef.current.above = false;
        if (growNow.below && atLoadedEnd) {
          growRef.current.below = false;
          current.onReachLoadedEnd?.();
        }
      }
      if (travelling && current.visible) arm();
    };
  });

  const publish = (next: SubagentRowWindowState) => {
    const prev = publishedRef.current;
    if (
      prev.start === next.start &&
      prev.end === next.end &&
      prev.startRow === next.startRow &&
      prev.topSpacer === next.topSpacer &&
      prev.bottomSpacer === next.bottomSpacer &&
      prev.promptIndex === next.promptIndex &&
      prev.promptTopSpacer === next.promptTopSpacer &&
      prev.promptGapSpacer === next.promptGapSpacer &&
      prev.pending === next.pending &&
      prev.loadedLength === next.loadedLength &&
      prev.atLoadedStart === next.atLoadedStart &&
      prev.atLoadedEnd === next.atLoadedEnd
    ) {
      return;
    }
    publishedRef.current = next;
    // Snapshot the inputs this slice was computed from before the commit:
    // the layout effect needs to tell a self-only commit from one an
    // external input change coalesced into.
    selfPublishInputRef.current = inputSignatureOf(inputRef.current);
    selfPublishRef.current = true;
    setState(next);
  };

  // New keys, a visibility change, or a focus change reconcile in the commit
  // that carries them: a replaced interval's first slice and a search jump's
  // target land with the rows. A commit this hook published itself normally
  // does not: its successor step is owed to the next frame (`arm`), never to
  // a nested layout update, so travelling and settling chains stay
  // frame-bounded however many steps they need. The one exception is an
  // external input change coalesced into the self-publish commit itself
  // (the signature snapshotted at publish no longer names the committing
  // input): that reconciles synchronously once here, in the same commit,
  // so no frame paints indices computed for the previous input. Consuming
  // the flag (and signature) before that reconcile bounds it to this one
  // nested level: any publish it makes re-arms the flag for its own commit,
  // whose unchanged signature defers to the armed frame instead of
  // cascading. A settled publish (`pending` false) arms nothing: travelling
  // or focus-owed steps still arm, and measurement/scroll arrivals arm
  // through their own observers.
  useLayoutEffect(() => {
    if (selfPublishRef.current) {
      const publishedFor = selfPublishInputRef.current;
      selfPublishRef.current = false;
      selfPublishInputRef.current = null;
      if (!sameInputSignature(publishedFor, input)) {
        reconcileRef.current();
        return;
      }
      if (publishedRef.current.pending && input.visible) arm();
      return;
    }
    reconcileRef.current();
  });
  useLayoutEffect(() => {
    if (input.visible) arm();
  }, [input.visible, arm]);

  const growTowardTop = useCallback(() => {
    growRef.current.above = true;
    arm();
  }, [arm]);
  const growTowardBottom = useCallback(() => {
    growRef.current.below = true;
    arm();
  }, [arm]);

  return { windowState: state, registerRow, growTowardTop, growTowardBottom };
}

function inputSignatureOf(input: InputSignature): InputSignature {
  return {
    keys: input.keys,
    promptKeys: input.promptKeys,
    scrollRef: input.scrollRef,
    topReserveRef: input.topReserveRef,
    visible: input.visible,
    focusIndex: input.focusIndex,
    focusRequestId: input.focusRequestId,
    focusPending: input.focusPending,
  };
}

function sameInputSignature(
  a: InputSignature | null,
  b: InputSignature,
): boolean {
  return (
    a !== null &&
    a.keys === b.keys &&
    a.promptKeys === b.promptKeys &&
    a.scrollRef === b.scrollRef &&
    a.topReserveRef === b.topReserveRef &&
    a.visible === b.visible &&
    a.focusIndex === b.focusIndex &&
    a.focusRequestId === b.focusRequestId &&
    a.focusPending === b.focusPending
  );
}

function startRowOf(
  keys: readonly string[],
  promptKeys: ReadonlySet<string>,
  start: number,
): number {
  return start < keys.length && promptKeys.has(keys[start] as string) ? start + 1 : start;
}

/**
 * The rows intersecting the scroller's viewport right now, read off the
 * mounted wrappers themselves - exact whatever the height estimates say, and
 * the core bound's second source while the pane settles. `null` when the
 * slice has no laid-out rows to read.
 */
function visibleBand(
  elements: ReadonlyMap<string, HTMLElement>,
  keys: readonly string[],
  slice: Slice,
  scroller: HTMLElement | null,
): { start: number; end: number } | null {
  if (!scroller || scroller.clientHeight <= 0) return null;
  const viewport = scroller.getBoundingClientRect();
  let first = -1;
  let last = -1;
  for (let index = slice.start; index < slice.end; index += 1) {
    const element = elements.get(keys[index] as string);
    if (!element) continue;
    const rect = element.getBoundingClientRect();
    if (rect.height <= 0) continue;
    if (rect.bottom <= viewport.top) continue;
    if (rect.top >= viewport.bottom) break;
    if (first < 0) first = index;
    last = index;
  }
  if (first < 0) return null;
  return { start: first, end: last + 1 };
}

/**
 * Whether a pane has a visible box: its own layout inside a non-hidden window.
 *
 * The two facts are read from the pane's owners instead of a global switch: a
 * `ResizeObserver` on the pane's scroll box reports whether it has layout (a
 * collapsed panel, a pane revealed by a layout change), and `visibilitychange`
 * reports whether the window is showing. Both are subscriptions, not polls, and
 * the observer is disconnected when the pane leaves.
 *
 * Server rendering has neither source, so the pane is visible by default there:
 * a single ssr commit must draw the bounded run it would draw in a window.
 */
export function useSubagentPaneVisible(elementRef: { readonly current: HTMLElement | null }): boolean {
  const [visible, setVisible] = useState(true);
  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    const element = elementRef.current;
    const sync = () => {
      const windowVisible = document.visibilityState !== "hidden";
      const box = element?.getBoundingClientRect();
      setVisible(
        subagentPaneVisible({
          windowVisible,
          width: box?.width ?? 0,
          height: box?.height ?? 0,
        }),
      );
    };
    sync();
    document.addEventListener("visibilitychange", sync);
    const observer =
      typeof ResizeObserver === "function" && element
        ? new ResizeObserver(sync)
        : null;
    observer?.observe(element as HTMLElement);
    return () => {
      document.removeEventListener("visibilitychange", sync);
      observer?.disconnect();
    };
  }, [elementRef]);
  return visible;
}
