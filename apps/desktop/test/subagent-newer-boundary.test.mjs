import assert from "node:assert/strict";
import test from "node:test";
import {
  beginNewerBoundaryRead,
  canArmNewerBoundary,
  endNewerBoundaryRead,
  initialNewerBoundaryState,
  resetNewerBoundaryIdentity,
  settleNewerBoundaryRead,
} from "../src/lib/subagent-newer-boundary.ts";

/*
 * The newer paging gate is a lifecycle, not a second copy of the host's
 * pending flag: a read arms on a fresh gesture, its own end (success,
 * failure, a joined read, a discarded answer, or a page that publishes no
 * new array) releases the gate, and gestures stamped while the answer was
 * held or the appended rows were mounting are spent with that read. Only
 * a gesture stamped after the release may arm the next page. Switching
 * the tab's identity drops the old read's lifecycle without spending a
 * gesture the new source stamped.
 */
const ID = "s1\0d1";
const settledView = { refreshing: false, windowPending: false, sliceNamesLoaded: true };

test("one touch spends one page, and a fresh gesture after the end pages again", () => {
  let state = initialNewerBoundaryState();
  state = beginNewerBoundaryRead(state, ID, 1, 100);
  assert.equal(canArmNewerBoundary(state, 100), false, "the arming gesture is spent");
  state = endNewerBoundaryRead(state, ID, 1, 110);
  state = settleNewerBoundaryRead(state, ID, settledView, 110);
  assert.equal(canArmNewerBoundary(state, 110), false, "no residue arms without a gesture");
  assert.equal(canArmNewerBoundary(state, 120), true, "the next real gesture arms");
});

test("a wheel spent while the answer was held does not carry past the landing", () => {
  let state = initialNewerBoundaryState();
  state = beginNewerBoundaryRead(state, ID, 1, 100);
  state = endNewerBoundaryRead(state, ID, 1, 150);
  state = settleNewerBoundaryRead(state, ID, settledView, 150);
  assert.equal(canArmNewerBoundary(state, 150), false);
});

test("a failed or unpublished read still releases the gate on its end", () => {
  let state = initialNewerBoundaryState();
  state = beginNewerBoundaryRead(state, ID, 1, 100);
  state = endNewerBoundaryRead(state, ID, 1, 400);
  state = settleNewerBoundaryRead(state, ID, settledView, 400);
  assert.equal(canArmNewerBoundary(state, 500), true);
});

test("a wheel spent while appended rows mount is spent at the mount settle", () => {
  let state = initialNewerBoundaryState();
  state = beginNewerBoundaryRead(state, ID, 1, 100);
  state = endNewerBoundaryRead(state, ID, 1, 130);
  state = settleNewerBoundaryRead(state, ID, { refreshing: false, windowPending: true, sliceNamesLoaded: true }, 180);
  assert.equal(canArmNewerBoundary(state, 180), false);
  state = settleNewerBoundaryRead(state, ID, settledView, 180);
  assert.equal(canArmNewerBoundary(state, 180), false, "the mounting wheel is spent with the read");
  assert.equal(canArmNewerBoundary(state, 190), true, "a wheel after the mount arms the next page");
});

test("while the host still reports a read in flight the gate stays closed", () => {
  let state = initialNewerBoundaryState();
  state = beginNewerBoundaryRead(state, ID, 1, 100);
  state = endNewerBoundaryRead(state, ID, 1, 130);
  state = settleNewerBoundaryRead(state, ID, { refreshing: true, windowPending: false, sliceNamesLoaded: true }, 140);
  assert.equal(canArmNewerBoundary(state, 200), false);
  state = settleNewerBoundaryRead(state, ID, settledView, 140);
  assert.equal(canArmNewerBoundary(state, 200), true);
});

test("switching identity drops the old read without spending the new source gesture", () => {
  let state = initialNewerBoundaryState();
  state = beginNewerBoundaryRead(state, ID, 1, 100);
  state = resetNewerBoundaryIdentity(state, "s1\0d2");
  state = endNewerBoundaryRead(state, ID, 1, 150);
  assert.equal(canArmNewerBoundary(state, 80), true, "a new-source gesture predating the old end still arms");
  assert.equal(canArmNewerBoundary(state, 150), true);
  state = beginNewerBoundaryRead(state, "s1\0d2", 2, 160);
  state = endNewerBoundaryRead(state, "s1\0d2", 2, 170);
  state = settleNewerBoundaryRead(state, "s1\0d2", settledView, 170);
  assert.equal(canArmNewerBoundary(state, 180), true);
});

test("a stale generation end cannot release a newer read", () => {
  let state = initialNewerBoundaryState();
  state = beginNewerBoundaryRead(state, ID, 1, 100);
  state = beginNewerBoundaryRead(state, ID, 2, 200);
  state = endNewerBoundaryRead(state, ID, 1, 210);
  state = settleNewerBoundaryRead(state, ID, settledView, 210);
  assert.equal(canArmNewerBoundary(state, 220), false, "generation 2 is still the live read");
  state = endNewerBoundaryRead(state, ID, 2, 230);
  state = settleNewerBoundaryRead(state, ID, settledView, 230);
  assert.equal(canArmNewerBoundary(state, 240), true);
});

test("a programmatic landing with no gesture never arms", () => {
  const state = initialNewerBoundaryState();
  assert.equal(canArmNewerBoundary(state, -Infinity), false);
});
