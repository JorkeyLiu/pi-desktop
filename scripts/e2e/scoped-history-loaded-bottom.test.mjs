// Deterministic contract for the real-host probe's loaded-bottom criterion
// (`scoped-history-loaded-bottom.mjs`), shared by the probe's exit condition
// and its final assertion in `e2e-scoped-history-real-host.mjs`.
//
// The historical defect: exit and assertion both required
// `scrollHeight - scrollTop - clientHeight === 0`, which rejects a pane
// already clamped at a fractional devicePixelRatio (0.5px remainder). The
// fix must accept that remainder only with the full clamp proof — an extra
// real wheel with no advancement, cross-frame stability, unchanged
// heights, hydration ready, and the fixed 1px rounding bound — and must
// keep rejecting everything the strict zero rejected for a real reason.
//
// Run: `node --test scripts/e2e/scoped-history-loaded-bottom.test.mjs`
import assert from "node:assert/strict";
import test from "node:test";

import {
  evaluateLoadedBottomClamp,
  isLoadedBottomCandidate,
  LOADED_BOTTOM_TOLERANCE_PX,
  loadedBottomDistance,
} from "./scoped-history-loaded-bottom.mjs";

// Geometry of the recorded reach (scrollHeight 21281, clientHeight 568);
// `distance` places scrollTop so the remaining distance is exact.
function geometry(distance, overrides = {}) {
  const scrollHeight = overrides.scrollHeight ?? 21281;
  const clientHeight = overrides.clientHeight ?? 568;
  return {
    scrollTop: scrollHeight - clientHeight - distance,
    scrollHeight,
    clientHeight,
    devicePixelRatio: overrides.devicePixelRatio ?? 1,
    ...overrides.extra,
  };
}

function probe({ before = 0.5, after = 0.5, settled = 0.5, ...rest } = {}) {
  const g = { scrollTop: 20712.5, scrollHeight: 21281, clientHeight: 568, devicePixelRatio: 0.5 };
  const at = (distance, overrides) => ({
    ...g,
    scrollTop: g.scrollHeight - g.clientHeight - distance,
    ...overrides,
  });
  return evaluateLoadedBottomClamp({
    beforeWheel: at(before, rest.beforeOverrides),
    afterWheel: at(after, rest.afterOverrides),
    settled: at(settled, rest.settledOverrides),
    crossFrameStable: rest.crossFrameStable ?? true,
    hydrationState: "hydrationState" in rest ? rest.hydrationState : "ready",
  });
}

test("the original failure: a clamped 0.5px remainder at fractional DPR passes with the full proof", () => {
  // The old `distanceFromBottom === 0` exit/assertion rejected this pane.
  const verdict = probe();
  assert.equal(verdict.atBottom, true, verdict.reasons.join("; "));
  assert.deepEqual(verdict.reasons, []);
  assert.equal(verdict.distances.beforeWheel, 0.5);
  assert.equal(verdict.devicePixelRatio, 0.5, "DPR is recorded for the report");
  assert.equal(verdict.tolerancePx, 1);
});

test("boundaries of the fixed rounding bound: 0 and exactly 1px pass, anything beyond rejects", () => {
  assert.equal(probe({ before: 0, after: 0, settled: 0 }).atBottom, true);
  assert.equal(probe({ before: 1, after: 1, settled: 1 }).atBottom, true);
  for (const distance of [1.5, 11]) {
    const verdict = probe({ before: distance, after: distance, settled: distance });
    assert.equal(verdict.atBottom, false, `${distance}px must reject`);
    assert.ok(
      verdict.reasons.some((reason) => reason.includes("exceeds the 1px product rounding bound")),
      verdict.reasons.join("; "),
    );
  }
});

test("DPR never widens the bound", () => {
  const verdict = probe({
    before: 1.5,
    after: 1.5,
    settled: 1.5,
    beforeOverrides: { devicePixelRatio: 2 },
    afterOverrides: { devicePixelRatio: 2 },
    settledOverrides: { devicePixelRatio: 2 },
  });
  assert.equal(verdict.atBottom, false);
  assert.equal(verdict.devicePixelRatio, 2);
});

test("still movable rejects: advancement on the extra wheel or between frames", () => {
  // Candidate at 0.5px, but the extra wheel still moves the pane.
  const onWheel = probe({ before: 0.5, after: 0.25, settled: 0.25 });
  assert.equal(onWheel.atBottom, false);
  assert.ok(onWheel.reasons.some((reason) => reason.includes("still movable")), onWheel.reasons.join("; "));

  const betweenFrames = probe({ before: 0.5, after: 0.5, settled: 0.25 });
  assert.equal(betweenFrames.atBottom, false);
  assert.ok(betweenFrames.reasons.some((reason) => reason.includes("still movable")), betweenFrames.reasons.join("; "));
});

test("non-stable post-wheel samples reject even without advancement", () => {
  const verdict = probe({ before: 0.5, after: 0.5, settled: 1 });
  assert.equal(verdict.atBottom, false);
  assert.ok(verdict.reasons.some((reason) => reason.includes("not cross-frame stable")), verdict.reasons.join("; "));
});

test("changed heights reject: the layout moved under the probe", () => {
  const grown = probe({ settledOverrides: { scrollHeight: 21300 } });
  assert.equal(grown.atBottom, false);
  assert.ok(grown.reasons.some((reason) => reason.includes("changed across the probe")), grown.reasons.join("; "));

  // Keep the settled distance inside the bound so only the height change rejects.
  const resized = evaluateLoadedBottomClamp({
    beforeWheel: geometry(0.5),
    afterWheel: geometry(0.5),
    settled: { scrollTop: 21281 - 600 - 0.5, scrollHeight: 21281, clientHeight: 600, devicePixelRatio: 1 },
    crossFrameStable: true,
    hydrationState: "ready",
  });
  assert.equal(resized.atBottom, false);
  assert.ok(resized.reasons.some((reason) => reason.includes("changed across the probe")), resized.reasons.join("; "));
});

test("hydration must be ready and samples must be frame-separated", () => {
  for (const hydrationState of ["pending", null, undefined]) {
    const verdict = probe({ hydrationState });
    assert.equal(verdict.atBottom, false, `hydrationState ${String(hydrationState)} must reject`);
    assert.ok(verdict.reasons.some((reason) => reason.includes("not ready")), verdict.reasons.join("; "));
  }
  const noFrames = probe({ crossFrameStable: false });
  assert.equal(noFrames.atBottom, false);
  assert.ok(noFrames.reasons.some((reason) => reason.includes("animation frames")), noFrames.reasons.join("; "));
});

test("no layout and degenerate geometry reject instead of reading as distance 0", () => {
  const absent = evaluateLoadedBottomClamp({
    beforeWheel: null,
    afterWheel: null,
    settled: null,
    crossFrameStable: true,
    hydrationState: "ready",
  });
  assert.equal(absent.atBottom, false);
  assert.equal(absent.distances.beforeWheel, null);

  for (const bad of [
    { scrollTop: 0, scrollHeight: 21281, clientHeight: 0 },
    { scrollTop: 0, scrollHeight: 500, clientHeight: 568 },
    { scrollTop: 0, scrollHeight: 568, clientHeight: 568 },
    { scrollTop: -1, scrollHeight: 21281, clientHeight: 568 },
    { scrollTop: Number.NaN, scrollHeight: 21281, clientHeight: 568 },
    { scrollTop: 20712.5, scrollHeight: Infinity, clientHeight: 568 },
  ]) {
    assert.equal(loadedBottomDistance(bad), null, JSON.stringify(bad));
    assert.equal(isLoadedBottomCandidate(bad), false, JSON.stringify(bad));
  }
});

test("a negative distance (past the scroll range) rejects", () => {
  const verdict = probe({ before: -0.5, after: -0.5, settled: -0.5 });
  assert.equal(verdict.atBottom, false);
  assert.ok(verdict.reasons.some((reason) => reason.includes("beyond the scroll range")), verdict.reasons.join("; "));
});

test("candidate selection is only the probe trigger, never the proof", () => {
  assert.equal(isLoadedBottomCandidate(geometry(0)), true);
  assert.equal(isLoadedBottomCandidate(geometry(0.5)), true);
  assert.equal(isLoadedBottomCandidate(geometry(1)), true);
  assert.equal(isLoadedBottomCandidate(geometry(11)), false);
  assert.equal(isLoadedBottomCandidate(geometry(-0.5)), false);
  assert.equal(isLoadedBottomCandidate(null), false);
  assert.equal(LOADED_BOTTOM_TOLERANCE_PX, 1);
});

test("the verdict carries the evidence for the failure report", () => {
  const verdict = probe({ before: 11, after: 11, settled: 11 });
  assert.equal(verdict.samples.beforeWheel.scrollTop, 20702);
  assert.equal(verdict.samples.beforeWheel.scrollHeight, 21281);
  assert.equal(verdict.samples.beforeWheel.clientHeight, 568);
  assert.equal(verdict.distances.settled, 11);
  assert.ok(verdict.reasons.length > 0);
});
