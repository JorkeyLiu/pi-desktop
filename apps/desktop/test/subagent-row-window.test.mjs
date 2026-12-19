/**
 * DOM windowing for a delegate panel's loaded rows.
 *
 * The loaded interval itself is unchanged (the store keeps every page the
 * reader read); what is bounded here is how much of it is mounted at once:
 * the rows intersecting the viewport band plus a bounded overscan, with
 * measured heights standing in for the rows that are not mounted. These cases
 * pin the window arithmetic - variable heights, a single very tall row, a
 * focus target far outside the band, the pinned tail, and the per-commit
 * step that keeps one frame's row creation bounded - without a DOM.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  SUBAGENT_ROW_WINDOW_DEFAULT_HEIGHT,
  SUBAGENT_ROW_WINDOW_FIRST_ROWS,
  SUBAGENT_ROW_WINDOW_MAX_ROWS,
  SUBAGENT_ROW_WINDOW_STEP_ROWS,
  computeSubagentRowWindow,
  createSubagentRowLayoutCache,
  estimateSubagentRowHeight,
  stepSubagentRowWindow,
  shiftSubagentRowSlice,
} = await import("../src/lib/subagent-row-window.ts");
const keysOf = (count, prefix = "row") =>
  Array.from({ length: count }, (_, index) => `${prefix}-${index}`);
const measuredOf = (entries) => new Map(Object.entries(entries));

test("a 3500-row history mounts only the viewport band plus bounded overscan", () => {
  const keys = keysOf(3500);
  const win = computeSubagentRowWindow({
    keys,
    measuredHeights: new Map(),
    scrollTop: 0,
    viewportHeight: 640,
  });
  assert.equal(win.start, 0, "the band at the top starts at the first row");
  assert.ok(
    win.end - win.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS,
    `mounted rows stay bounded (${win.end - win.start})`,
  );
  assert.ok(win.end > 10, "the visible band itself is mounted");
  assert.equal(win.bottomSpacer > 0, true, "unmounted rows below keep their height as a spacer");
  assert.equal(win.topSpacer, 0);
  assert.equal(
    win.total,
    3500 * SUBAGENT_ROW_WINDOW_DEFAULT_HEIGHT,
    "unmeasured rows use the default estimate, so the total is stable",
  );
});

test("a pinned tail window ends at the newest row and stays bounded", () => {
  const keys = keysOf(3500);
  const win = computeSubagentRowWindow({
    keys,
    measuredHeights: new Map(),
    scrollTop: 0,
    viewportHeight: 640,
    pinnedToTail: true,
  });
  assert.equal(win.end, 3500, "the tail row is always in a pinned window");
  assert.ok(win.end - win.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS);
  assert.equal(win.bottomSpacer, 0);
  assert.ok(win.topSpacer > 0, "the rows above the window keep their height");
});

test("an unmeasured viewport mounts the bounded first run at the tail", () => {
  const keys = keysOf(500);
  const win = computeSubagentRowWindow({
    keys,
    measuredHeights: new Map(),
    scrollTop: 0,
    viewportHeight: 0,
    pinnedToTail: true,
  });
  assert.equal(win.end - win.start, SUBAGENT_ROW_WINDOW_FIRST_ROWS);
  assert.equal(win.start, 500 - SUBAGENT_ROW_WINDOW_FIRST_ROWS);
});

test("the window covers every row intersecting the viewport, wherever it sits", () => {
  const keys = keysOf(3500);
  const height = SUBAGENT_ROW_WINDOW_DEFAULT_HEIGHT;
  const scrollTop = height * 2000;
  const viewportHeight = 640;
  const win = computeSubagentRowWindow({
    keys,
    measuredHeights: new Map(),
    scrollTop,
    viewportHeight,
  });
  // Every row whose [top, top+height) meets [scrollTop, scrollTop+viewportHeight).
  for (let index = 0; index < keys.length; index += 1) {
    const top = index * height;
    if (top < scrollTop + viewportHeight && top + height > scrollTop) {
      assert.ok(
        index >= win.start && index < win.end,
        `visible row ${index} is mounted`,
      );
    }
  }
  assert.ok(win.end - win.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS);
  assert.equal(win.topSpacer, win.start * height, "the top spacer is exactly the rows above");
  assert.equal(
    win.bottomSpacer,
    (keys.length - win.end) * height,
    "the bottom spacer is exactly the rows below",
  );
});

test("measured heights drive the spacers; unmeasured rows use the median estimate", () => {
  const keys = keysOf(100);
  const measuredHeights = measuredOf({ "row-10": 40, "row-11": 60, "row-12": 1000 });
  assert.equal(
    estimateSubagentRowHeight(measuredHeights),
    60,
    "the estimate is the median measured height, not skewed by one tall row",
  );
  const win = computeSubagentRowWindow({
    keys,
    measuredHeights,
    scrollTop: 0,
    viewportHeight: 640,
  });
  // Rows 0..9 at the 50px estimate (500px), row-10 at 40, row-11 at 60,
  // row-12 at 1000: the viewport band plus one viewport of overscan reaches
  // well past the tall row, and the spacers account for every pixel.
  const mountedHeight =
    win.end * 60 -
    (win.end > 10 ? 20 : 0) +
    (win.end > 12 ? 940 : 0);
  assert.equal(
    win.topSpacer + mountedHeight + win.bottomSpacer,
    win.total,
    "spacers plus mounted heights always equal the total height",
  );
});

test("one very tall row mounts without dragging its whole turn into the DOM", () => {
  const keys = keysOf(3500);
  const measuredHeights = measuredOf({ "row-100": 2126 });
  for (let index = 1000; index < 1100; index += 1) {
    measuredHeights.set(`row-${index}`, 44);
  }
  const win = computeSubagentRowWindow({
    keys,
    measuredHeights,
    scrollTop: 100 * 50 + 1000,
    viewportHeight: 640,
  });
  assert.ok(win.end - win.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS);
  assert.ok(
    win.end - win.start < 120,
    `a tall row does not inflate the mounted count (${win.end - win.start})`,
  );
});

test("a focus target far outside the band brings its own bounded window", () => {
  const keys = keysOf(3500);
  const win = computeSubagentRowWindow({
    keys,
    measuredHeights: new Map(),
    scrollTop: 0,
    viewportHeight: 640,
    focusIndex: 3000,
  });
  assert.ok(win.start <= 3000 && 3000 < win.end, "the focus row is mounted");
  assert.ok(win.end - win.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS);
});

test("the max-rows cap trims overscan, never the visible rows", () => {
  const keys = keysOf(3500);
  const measuredHeights = new Map(keys.map((key) => [key, 8]));
  const scrollTop = 8 * 1750;
  const win = computeSubagentRowWindow({
    keys,
    measuredHeights,
    scrollTop,
    viewportHeight: 640,
  });
  assert.ok(win.end - win.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS);
  for (let index = 1750; index < 1750 + 80; index += 1) {
    assert.ok(index >= win.start && index < win.end, `visible row ${index} survives the cap`);
  }
});

test("stepping toward a distant target bounds one commit and never drops the visible core", () => {
  const prev = { start: 3000, end: 3100 };
  const target = { start: 2900, end: 3050 };
  const core = { start: 3010, end: 3024 };
  const stepped = stepSubagentRowWindow(prev, target, core);
  assert.ok(stepped.start <= core.start && core.end <= stepped.end, "the visible core is mounted now");
  assert.ok(
    prev.start - stepped.start <= SUBAGENT_ROW_WINDOW_STEP_ROWS,
    `the top edge moves by at most one step (${prev.start - stepped.start})`,
  );
  // Repeated steps converge on the target.
  let current = stepped;
  for (let guard = 0; current.start !== target.start || current.end !== target.end; guard += 1) {
    assert.ok(guard < 100, "steps terminate");
    current = stepSubagentRowWindow(current, target, core);
  }
  assert.deepEqual(current, target);
});

test("500 and 3500 rows stay bounded at every sampled scroll position", () => {
  for (const total of [500, 3500]) {
    const keys = keysOf(total);
    const height = SUBAGENT_ROW_WINDOW_DEFAULT_HEIGHT;
    for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
      const maxScroll = Math.max(0, total * height - 640);
      const win = computeSubagentRowWindow({
        keys,
        measuredHeights: new Map(),
        scrollTop: Math.round(maxScroll * fraction),
        viewportHeight: 640,
      });
      assert.ok(
        win.end - win.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS,
        `${total} rows at ${fraction}: ${win.end - win.start} mounted`,
      );
      assert.equal(win.start >= 0 && win.end <= total, true);
    }
  }
});

test("an empty history and a short history mount whole", () => {
  assert.deepEqual(
    computeSubagentRowWindow({ keys: [], measuredHeights: new Map(), scrollTop: 0, viewportHeight: 640 }),
    { start: 0, end: 0, topSpacer: 0, bottomSpacer: 0, total: 0, core: { start: 0, end: 0 }, promptIndex: -1 },
  );
  const win = computeSubagentRowWindow({
    keys: keysOf(5),
    measuredHeights: new Map(),
    scrollTop: 0,
    viewportHeight: 640,
  });
  assert.equal(win.start, 0);
  assert.equal(win.end, 5);
  assert.equal(win.topSpacer + win.bottomSpacer, 0);
});

test("a prepended page shifts the mounted slice by identity, keeping the reading row mounted", () => {
  // The run13 failure, in pure terms: 500 rows prepend above a 501-row loaded
  // list whose slice covers the old head (the reach fragment is its first
  // row). Selecting from the uncompensated scrollTop (0) would mount the new
  // head and cut the reach row out; shifting by identity keeps it mounted.
  const previous = keysOf(501);
  const next = [...keysOf(500, "new"), ...previous];
  const shifted = shiftSubagentRowSlice(previous, next, { start: 0, end: 30 });
  assert.deepEqual(shifted, { start: 500, end: 530 });
  assert.equal(next[shifted.start], previous[0], "the reach row stays the slice's first row");
  // A replaced interval has no surviving slice to shift.
  assert.equal(shiftSubagentRowSlice(previous, keysOf(501, "other"), { start: 0, end: 30 }), null);
  assert.equal(shiftSubagentRowSlice([], next, { start: 0, end: 0 }), null);
  assert.equal(shiftSubagentRowSlice(previous, next, { start: 5, end: 5 }), null);
});

test("one cached layout serves scroll, resize, and focus landings unchanged", () => {
  const keys = keysOf(500);
  const measuredHeights = measuredOf({ "row-10": 40, "row-11": 60, "row-12": 1000 });
  const cache = createSubagentRowLayoutCache();
  const layout = cache.layout(keys, measuredHeights);
  // A pure scroll, a resize, and a search focus present the same ordered
  // keys and the same measurements: the pane must not rebuild the prefix
  // (the layout object is the observable proof), and the window computed
  // from it must equal the window computed without sharing.
  for (const input of [
    { scrollTop: 0, viewportHeight: 640 },
    { scrollTop: 50 * 250, viewportHeight: 640 },
    { scrollTop: 50 * 250, viewportHeight: 900 },
    { scrollTop: 0, viewportHeight: 640, focusIndex: 400 },
    { scrollTop: 0, viewportHeight: 640, pinnedToTail: true },
  ]) {
    assert.equal(cache.layout(keys, measuredHeights), layout, "the same layout object is reused");
    const shared = computeSubagentRowWindow({ keys, measuredHeights, ...input, layout });
    const unshared = computeSubagentRowWindow({ keys, measuredHeights, ...input });
    assert.deepEqual(shared, unshared, "sharing the layout changes no window arithmetic");
    assert.equal(
      shared.topSpacer + shared.bottomSpacer + (layout.tops[shared.end] - layout.tops[shared.start]),
      shared.total,
      "spacers from the shared layout account for every pixel",
    );
  }
  // A rebuilt array with the same ordered contents is the same interval.
  assert.equal(cache.layout([...keys], measuredHeights), layout, "equal ordered keys reuse");
});

test("a measured change or prune rebuilds the layout; reorder and prepend invalidate it", () => {
  const keys = keysOf(100);
  const measuredHeights = measuredOf({ "row-10": 40, "row-11": 60, "row-12": 1000 });
  const cache = createSubagentRowLayoutCache();
  const first = cache.layout(keys, measuredHeights);
  assert.equal(first.estimate, 60);
  // A row is measured for the first time: the caller invalidates, the next
  // landing re-estimates (median of 40/60/1000/20 is 50) and re-prefixes.
  measuredHeights.set("row-13", 20);
  cache.invalidate();
  const second = cache.layout(keys, measuredHeights);
  assert.notEqual(second, first, "a measured change rebuilds");
  assert.equal(second.estimate, 50, "the estimate follows the new median");
  // The tall row leaves the loaded interval and is pruned: re-estimation
  // must not keep reading its height into every unmeasured row.
  measuredHeights.delete("row-12");
  cache.invalidate();
  const third = cache.layout(keys, measuredHeights);
  assert.equal(third.estimate, 40, "a pruned tall row no longer skews the estimate");
  assert.equal(third.total, 40 + 60 + 20 + 97 * 40, "the total follows the pruned measurement");
  // Reorder and prepend are different ordered identities: never reuse.
  const reordered = [...keys];
  [reordered[10], reordered[11]] = [reordered[11], reordered[10]];
  assert.notEqual(cache.layout(reordered, measuredHeights), third, "a reorder rebuilds");
  const prepended = [...keysOf(5, "new"), ...keys];
  const shiftedLayout = cache.layout(prepended, measuredHeights);
  assert.notEqual(shiftedLayout, third, "a prepend rebuilds");
  const win = computeSubagentRowWindow({
    keys: prepended,
    measuredHeights,
    scrollTop: 0,
    viewportHeight: 640,
    layout: shiftedLayout,
  });
  assert.equal(win.topSpacer, shiftedLayout.tops[win.start], "the top spacer is the shared prefix");
  assert.equal(
    win.bottomSpacer,
    shiftedLayout.total - shiftedLayout.tops[win.end],
    "the bottom spacer is the shared remainder",
  );
});
