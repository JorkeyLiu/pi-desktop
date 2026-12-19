/**
 * How much of a delegate panel's *loaded* rows is mounted at once.
 *
 * The loaded interval is unchanged: the store keeps every page the reader
 * read, and paging is still decided by those cursors. What is bounded here is
 * only the DOM: the rows intersecting the scroller's viewport band plus a
 * bounded overscan. Rows outside that slice keep their measured (or median
 * estimated) height in two spacers, so the scroll range, follow's bottom, and
 * prepend anchoring keep working off real pixel geometry.
 *
 * Rows are keyed by their stable unit key (`prompt-<id>` / `<kind>-<id>`), so
 * a prepend shifts indices but never identities: measured heights survive
 * paging in both directions, and disclosure choices - which live in the
 * tab's `TranscriptDisclosureProvider`, keyed by message id - survive a row
 * leaving and re-entering the mounted slice. A row that is expanded when it
 * leaves the slice comes back expanded; its height is simply re-measured.
 */

/** Height assumed for a row that has never been measured, before any sample exists. */
export const SUBAGENT_ROW_WINDOW_DEFAULT_HEIGHT = 50;

/**
 * Rows mounted toward the tail on the first commit of a replaced interval
 * (and whenever the scroller has no measured viewport yet). Deliberately the
 * same bounded first run the progressive hydration used.
 */
export const SUBAGENT_ROW_WINDOW_FIRST_ROWS = 32;

/** Hard cap on mounted rows, whatever the viewport and row heights say. */
export const SUBAGENT_ROW_WINDOW_MAX_ROWS = 128;

/** Rows of new element creation allowed in one commit while travelling. */
export const SUBAGENT_ROW_WINDOW_STEP_ROWS = 128;

/** Overscan beyond the visible band, in viewport heights, on each side. */
const OVERSCAN_VIEWPORTS = 1;

export type SubagentRowWindowInput = {
  /** Stable row identities of the whole loaded interval, in physical order. */
  readonly keys: readonly string[];
  /** Measured height per row key, from rows that have been mounted before. */
  readonly measuredHeights: ReadonlyMap<string, number>;
  /** Scroller offset in content coordinates (includes the top spacer). */
  readonly scrollTop: number;
  /** Scroller client height; 0 before the pane has layout. */
  readonly viewportHeight: number;
  /** A focus target's index: its window replaces the viewport band. */
  readonly focusIndex?: number | null;
  /** Whether the reader is pinned to the newest row. */
  readonly pinnedToTail?: boolean;
  /**
   * Keys of turn-opening (prompt) rows. A prompt mounts only with its turn's
   * first mounted child: when the slice starts inside a turn, the turn's
   * prompt joins the slice as its own height (never as a spacer), so the
   * opening keeps its real position without mounting the rows between it and
   * the slice. When the slice ends before a turn's children, that turn's
   * prompt stays in the bottom spacer instead.
   */
  readonly promptKeys?: ReadonlySet<string>;
  /**
   * A layout already built for these exact `keys` and `measuredHeights`
   * (see `createSubagentRowLayoutCache`). When supplied, the window and the
   * caller's spacers share this one prefix sum instead of rebuilding it;
   * a layout whose tops cannot describe `keys` is ignored and rebuilt.
   */
  readonly layout?: SubagentRowLayout;
};

/** Prefix sums of row heights; `tops[i]` is row `i`'s offset in content space. */
export type SubagentRowLayout = {
  readonly estimate: number;
  readonly tops: readonly number[];
  readonly total: number;
};
export type SubagentRowWindow = {
  /** First mounted row, as an index into `keys`. */
  readonly start: number;
  /** One past the last mounted row. */
  readonly end: number;
  /** Pixel height of the unmounted rows above the slice. */
  readonly topSpacer: number;
  /** Pixel height of the unmounted rows below the slice. */
  readonly bottomSpacer: number;
  /** Total scroller content height the slice plus spacers describe. */
  readonly total: number;
  /** The rows that must be mounted whatever the travel budget says. */
  readonly core: { readonly start: number; readonly end: number };
  /**
   * Index of the prompt that opens the turn the slice starts inside, when
   * that prompt is not itself inside the slice. The caller mounts that one
   * row separately at its real position (with the heights before it and
   * between it and the slice as spacers) instead of widening the slice
   * across the turn's intervening rows.
   */
  readonly promptIndex: number;
};

/**
 * The height an unmeasured row is assumed to occupy: the median of every
 * measured height, so one very tall brief cannot skew the estimate for the
 * whole chain. Falls back to the default before anything was measured.
 */
export function estimateSubagentRowHeight(
  measuredHeights: ReadonlyMap<string, number>,
): number {
  if (!measuredHeights.size) return SUBAGENT_ROW_WINDOW_DEFAULT_HEIGHT;
  const values: number[] = [];
  for (const height of measuredHeights.values()) {
    if (Number.isFinite(height) && height > 0) values.push(height);
  }
  if (!values.length) return SUBAGENT_ROW_WINDOW_DEFAULT_HEIGHT;
  values.sort((a, b) => a - b);
  const middle = values[Math.floor(values.length / 2)];
  return values.length % 2 === 1 ? middle : (values[values.length / 2 - 1] + middle) / 2;
}

function heightOf(
  key: string,
  measuredHeights: ReadonlyMap<string, number>,
  estimate: number,
): number {
  const measured = measuredHeights.get(key);
  return measured !== undefined && Number.isFinite(measured) && measured > 0
    ? measured
    : estimate;
}

/** Prefix sums of row heights; `tops[i]` is row `i`'s offset in content space. */
export function subagentRowLayout(
  keys: readonly string[],
  measuredHeights: ReadonlyMap<string, number>,
): SubagentRowLayout {
  const estimate = estimateSubagentRowHeight(measuredHeights);
  const { tops, total } = layoutOf(keys, measuredHeights, estimate);
  return { estimate, tops, total };
}

/**
 * One layout, rebuilt only when the ordered row identities or the measured
 * heights actually change. Scroll offset, viewport size, focus, pin, and
 * prompt membership select a slice from a layout; they never change one.
 *
 * Identity is the fast path — the pane memoizes its keys array, so a pure
 * scroll, resize, or search focus presents the very same reference. A new
 * array with the same ordered contents is the same loaded interval rebuilt
 * (a re-projection), so equal contents reuse too; a prepend, a reorder, or
 * a replacement is a different sequence and rebuilds. Measured heights are
 * the caller's to version: bump `invalidate()` exactly where a height is
 * written or pruned, and the next `layout()` re-estimates and re-prefixes.
 */
export function createSubagentRowLayoutCache(): {
  readonly layout: (
    keys: readonly string[],
    measuredHeights: ReadonlyMap<string, number>,
  ) => SubagentRowLayout;
  readonly invalidate: () => void;
} {
  let cached: { readonly keys: readonly string[]; readonly layout: SubagentRowLayout } | null = null;
  let measuredVersion = 0;
  let builtVersion = -1;
  return {
    layout(keys, measuredHeights) {
      if (
        cached &&
        builtVersion === measuredVersion &&
        (cached.keys === keys || sameOrderedKeys(cached.keys, keys))
      ) {
        return cached.layout;
      }
      const layout = subagentRowLayout(keys, measuredHeights);
      cached = { keys, layout };
      builtVersion = measuredVersion;
      return layout;
    },
    invalidate() {
      measuredVersion += 1;
    },
  };
}

function sameOrderedKeys(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}
/** The row band intersecting `[scrollTop, scrollTop + viewportHeight)`. */
export function subagentRowBand(
  tops: readonly number[],
  count: number,
  scrollTop: number,
  viewportHeight: number,
): { start: number; end: number } {
  if (!count) return { start: 0, end: 0 };
  const viewport = Math.max(0, viewportHeight);
  if (viewport <= 0) return { start: 0, end: 0 };
  const offset = Math.max(0, scrollTop);
  const start = rowAt(tops, offset, count);
  const end = firstTopAtOrBelow(tops, offset + viewport, count);
  return { start, end: Math.max(end, Math.min(count, start + 1)) };
}

/**
 * The index of the prompt that opens the turn holding `index`: the last
 * prompt key at or before it, when that prompt belongs to the same turn as
 * the row (the row is the prompt itself or a child after it). `-1` when no
 * prompt precedes the row.
 */
export function subagentPromptIndexOf(
  keys: readonly string[],
  promptKeys: ReadonlySet<string> | undefined,
  index: number,
): number {
  if (!promptKeys?.size || index < 0) return -1;
  if (promptKeys.has(keys[Math.min(index, keys.length - 1)] as string)) return index;
  for (let walk = index - 1; walk >= 0; walk -= 1) {
    if (promptKeys.has(keys[walk] as string)) return walk;
  }
  return -1;
}

/**
 * Extend a slice to the prompt of the turn it starts inside, if any. The
 * prompt is a single row; the walk is over keys, never over mounted rows, so
 * a very long turn's prompt joins without mounting the turn.
 */
export function extendSliceToPrompt(
  keys: readonly string[],
  promptKeys: ReadonlySet<string> | undefined,
  slice: { start: number; end: number },
): { start: number; end: number } {
  if (!slice.start || slice.start >= slice.end || !promptKeys?.size) return slice;
  const prompt = subagentPromptIndexOf(keys, promptKeys, slice.start);
  return prompt >= 0 && prompt < slice.start ? { start: prompt, end: slice.end } : slice;
}

/**
 * Shift a mounted slice by the rows a growth prepended above it.
 *
 * The previous slice's rows now sit at `previous[0]`'s new index plus their
 * old offset, so the slice follows them by identity instead of re-deriving
 * itself from the scroller offset the prepend has not moved yet. `null` when
 * the previous slice no longer exists in the new list (a replaced interval),
 * which is the caller's cue to select a fresh slice from empty.
 */
export function shiftSubagentRowSlice(
  previousKeys: readonly string[],
  nextKeys: readonly string[],
  slice: { readonly start: number; readonly end: number },
): { readonly start: number; readonly end: number } | null {
  if (!previousKeys.length || slice.end <= slice.start) return null;
  const head = nextKeys.indexOf(previousKeys[slice.start] as string);
  const tail = nextKeys.indexOf(previousKeys[slice.end - 1] as string);
  if (head < 0 || tail < head) return null;
  return { start: head, end: tail + 1 };
}

function layoutOf(
  keys: readonly string[],
  measuredHeights: ReadonlyMap<string, number>,
  estimate: number,
): { tops: number[]; total: number } {
  const tops = new Array<number>(keys.length + 1);
  tops[0] = 0;
  for (let index = 0; index < keys.length; index += 1) {
    tops[index + 1] = tops[index] + heightOf(keys[index] as string, measuredHeights, estimate);
  }
  return { tops, total: tops[keys.length] as number };
}

/** First index whose row bottom is below `offset` (the row intersecting it). */
function rowAt(tops: readonly number[], offset: number, count: number): number {
  let lo = 0;
  let hi = count;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((tops[mid + 1] as number) <= offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First index whose top is at or below `offset`. */
function firstTopAtOrBelow(tops: readonly number[], offset: number, count: number): number {
  let lo = 0;
  let hi = count + 1;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((tops[mid] as number) <= offset) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(count, lo);
}

/**
 * Bound a wanted slice to the row cap, trimming the side farther from the
 * core; the core itself is never trimmed away.
 */
export function clampSubagentRowWindow(
  start: number,
  end: number,
  core: { readonly start: number; readonly end: number },
  count: number,
): { start: number; end: number } {
  return clampWindow(start, end, core, count);
}

function clampWindow(
  start: number,
  end: number,
  mustInclude: { readonly start: number; readonly end: number },
  count: number,
): { start: number; end: number } {
  let nextStart = Math.max(0, Math.min(start, count));
  let nextEnd = Math.max(nextStart, Math.min(end, count));
  const coreStart = Math.max(0, Math.min(mustInclude.start, count));
  const coreEnd = Math.max(coreStart, Math.min(mustInclude.end, count));
  if (nextStart > coreStart) nextStart = coreStart;
  if (nextEnd < coreEnd) nextEnd = coreEnd;
  // The cap trims overscan from whichever side is farther from the core.
  while (nextEnd - nextStart > SUBAGENT_ROW_WINDOW_MAX_ROWS) {
    const above = coreStart - nextStart;
    const below = nextEnd - coreEnd;
    if (above === 0 && below === 0) break;
    if (above >= below) nextStart += 1;
    else nextEnd -= 1;
  }
  return { start: nextStart, end: nextEnd };
}

/**
 * The mounted slice for one commit.
 *
 * The visible core - every row intersecting `[scrollTop, scrollTop +
 * viewportHeight)` - is always mounted; overscan extends one viewport past
 * the band on each side and the row cap then trims overscan (never a visible
 * row). A pinned tail, an unmeasured viewport, or a focus index each select
 * their own core instead of the band's. Spacers are always exactly the
 * heights of the rows outside the slice, so
 * `topSpacer + mountedHeight + bottomSpacer === total`.
 */
export function computeSubagentRowWindow(input: SubagentRowWindowInput): SubagentRowWindow {
  const { keys } = input;
  const count = keys.length;
  if (!count)
    return {
      start: 0,
      end: 0,
      topSpacer: 0,
      bottomSpacer: 0,
      total: 0,
      core: { start: 0, end: 0 },
      promptIndex: -1,
    };
  const supplied = input.layout;
  const { tops, total } =
    supplied && supplied.tops.length === count + 1
      ? supplied
      : layoutOf(keys, input.measuredHeights, estimateSubagentRowHeight(input.measuredHeights));
  const viewport = Math.max(0, input.viewportHeight);

  let coreStart: number;
  let coreEnd: number;
  const focusRow =
    input.focusIndex !== undefined &&
    input.focusIndex !== null &&
    input.focusIndex >= 0 &&
    input.focusIndex < count
      ? input.focusIndex
      : -1;
  if (focusRow >= 0) {
    // A search jump mounts the band around the hit: a completed jump leaves
    // the rows above and below it mounted, not just the hit row.
    if (viewport > 0) {
      const before = firstTopAtOrBelow(tops, (tops[focusRow] as number) - viewport, count);
      const after = firstTopAtOrBelow(tops, (tops[focusRow + 1] as number) + viewport, count);
      coreStart = before;
      coreEnd = Math.max(after, focusRow + 1);
    } else {
      coreStart = focusRow;
      coreEnd = focusRow + 1;
    }
  } else if (input.pinnedToTail || viewport <= 0) {
    coreEnd = count;
    coreStart = Math.max(0, count - SUBAGENT_ROW_WINDOW_FIRST_ROWS);
  } else {
    const scrollTop = Math.max(0, input.scrollTop);
    coreStart = rowAt(tops, scrollTop, count);
    coreEnd = firstTopAtOrBelow(tops, scrollTop + viewport, count);
    if (coreEnd <= coreStart) coreEnd = Math.min(count, coreStart + 1);
  }

  const overscan = viewport > 0 ? viewport * OVERSCAN_VIEWPORTS : 0;
  const start = rowAt(tops, Math.max(0, (tops[coreStart] as number) - overscan), count);
  const end =
    coreEnd >= count
      ? count
      : firstTopAtOrBelow(tops, Math.min(total, (tops[coreEnd] as number) + overscan), count);
  const bounded = clampWindow(start, end, { start: coreStart, end: coreEnd }, count);
  // A turn's prompt joins the commit that first mounts one of its children,
  // but as a separate mounted row at its real position - never by widening
  // the slice across the turn's intervening rows, however long the turn is.
  const prompt = bounded.start > 0 ? subagentPromptIndexOf(keys, input.promptKeys, bounded.start) : -1;
  const promptIndex = prompt >= 0 && prompt < bounded.start ? prompt : -1;
  return {
    start: bounded.start,
    end: bounded.end,
    core: { start: coreStart, end: coreEnd },
    promptIndex,
    topSpacer: tops[bounded.start] as number,
    bottomSpacer: total - (tops[bounded.end] as number),
    total,
  };
}

/**
 * One bounded step from the mounted slice toward the slice a commit wants.
 *
 * The `core` (the rows visible right now) is granted immediately; each edge
 * then travels at most `SUBAGENT_ROW_WINDOW_STEP_ROWS` rows per commit, so a
 * focus jump or a fast scroll creates a bounded number of new row elements
 * per frame while the already-mounted rows keep their DOM identity. Steps
 * converge on `target` in finitely many commits.
 */
export function stepSubagentRowWindow(
  prev: { readonly start: number; readonly end: number },
  target: { readonly start: number; readonly end: number },
  core: { readonly start: number; readonly end: number },
): { start: number; end: number } {
  // Growth creates rows, so each edge that moves outward travels by at most
  // one step per commit; shrinking an edge only unmounts, so it lands on the
  // target at once. The core bound below protects whatever is visible now.
  const start =
    target.start < prev.start
      ? Math.max(target.start, prev.start - SUBAGENT_ROW_WINDOW_STEP_ROWS)
      : target.start;
  const end =
    target.end > prev.end
      ? Math.min(target.end, prev.end + SUBAGENT_ROW_WINDOW_STEP_ROWS)
      : target.end;
  return {
    start: Math.min(start, core.start),
    end: Math.max(end, core.end),
  };
}

/**
 * Whether one step's span keeps creation inside the per-commit budget even
 * when the previous slice and the target do not overlap: an overlapping step
 * creates at most `STEP` rows, a disjoint (replacement) step creates the
 * target's rows whole - at most `MAX` because the target itself is bounded.
 */
export function subagentWindowStepCreates(
  prev: { readonly start: number; readonly end: number },
  next: { readonly start: number; readonly end: number },
): number {
  const overlaps = prev.start < next.end && next.start < prev.end;
  if (!overlaps) return Math.max(0, next.end - next.start);
  if (prev.start === next.start && prev.end === next.end) return 0;
  let created = 0;
  if (next.start < prev.start) created += prev.start - next.start;
  if (next.end > prev.end) created += next.end - prev.end;
  return created;
}
