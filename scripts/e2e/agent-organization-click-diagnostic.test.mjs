// Deterministic tests for the opt-in click-receipt diagnostic in
// agent-organization-ui.mjs. Pure: a fake evaluate-only driver, no Electron,
// no DOM. Receipt (event at stable target) and visible effect (target card
// .is-panel-open / active tab) are asserted separately; handler invocation
// is never claimed from capture.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

import {
  CLICK_DIAGNOSTIC_LIMITS,
  assessClickDiagnostic,
  clickDiagnosticCleanupScript,
  clickDiagnosticInstallScript,
  clickDiagnosticBindScript,
  clickDiagnosticReadScript,
  openSubagentTabByTitle,
  wheelTickTowardInView,
  withClickDiagnostic,
} from "./agent-organization-ui.mjs";
import { resolveProductConfig, validateProductConfig } from "./heavy-session-product-config.mjs";

const read = (rel) => readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8");

const STABLE_IDENTITY = { messageId: "hv-task-11", taskCard: true, panelOpen: false, dockRowMain: false, dockRowPresent: false };
const TARGET_CLICK = { type: "click", matchesStable: true, disabled: false, target: { cls: "subagent-task-card" } };
const PRE = { panelOpenMessageId: "hv-task-10", activeTabLabel: "Heavy worker 10" };
const POST_TARGET = { panelOpenMessageId: "hv-task-11", activeTabLabel: "Heavy worker 11" };

// Fake driver: dispatches evaluate() by script shape, records every call.
function fakeDriver({ events = [], post = POST_TARGET, pre = PRE } = {}) {
  const calls = [];
  let cleaned = false;
  let probeCount = 0;
  return {
    calls,
    get cleaned() { return cleaned; },
    async evaluate(script) {
      const s = String(script);
      calls.push(s);
      if (s.includes("addEventListener")) return true;
      if (s.includes("removeEventListener")) { cleaned = true; return { removed: true, remaining: false }; }
      if (s.includes("expectedMessageId =")) return true;
      if (s.includes("rec.events.slice")) return { token: "t", events };
      if (s.includes("is-panel-open[data-message-id]")) {
        probeCount += 1;
        return probeCount <= 1 ? pre : post;
      }
      return null;
    },
    async realClick() {},
  };
}

test("assess: target receipt and target visible effect are separate fields", () => {
  const r = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: [TARGET_CLICK], pre: PRE, post: POST_TARGET });
  assert.equal(r.receipt, "target");
  assert.equal(r.visibleEffect, "target-panel-open");
  assert.equal(r.handlerInvoked, "not-proven-by-capture");
  assert.equal(r.expectedMessageId, "hv-task-11");
});

test("assess: event at another target is other-target, visible other panel neither upgrades receipt", () => {
  const other = { type: "click", matchesStable: false, disabled: false, stableMessageId: "hv-task-10" };
  const r = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: [other], pre: PRE, post: { panelOpenMessageId: "hv-task-10", activeTabLabel: "Heavy worker 10" } });
  assert.equal(r.receipt, "other-target");
  assert.equal(r.visibleEffect, "other-panel");
});

test("assess: disabled target click is disabled-target, not target", () => {
  const r = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: [{ ...TARGET_CLICK, disabled: true }], post: PRE });
  assert.equal(r.receipt, "disabled-target");
});

test("assess: no click event is receipt none; post timeout is visible timeout", () => {
  const none = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: [{ type: "mousedown", matchesStable: true }], post: null });
  assert.equal(none.receipt, "none");
  assert.equal(none.visibleEffect, "none");
  const timed = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: [TARGET_CLICK], post: PRE, postTimedOut: true });
  assert.equal(timed.receipt, "target");
  assert.equal(timed.visibleEffect, "timeout");
});

test("assess: event record count is bounded to MAX_EVENTS", () => {
  const many = Array.from({ length: 100 }, () => TARGET_CLICK);
  const r = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: many, post: POST_TARGET });
  assert.equal(r.eventCount, CLICK_DIAGNOSTIC_LIMITS.MAX_EVENTS);
  assert.equal(r.events.length, CLICK_DIAGNOSTIC_LIMITS.MAX_EVENTS);
});

test("scripts: passive capture only, bounded, no message-body collection, cleanup removes listeners", () => {
  const install = clickDiagnosticInstallScript("__orgClickDiag_x_1");
  assert.match(install, /capture: true, passive: true/);
  assert.match(install, new RegExp(String(CLICK_DIAGNOSTIC_LIMITS.MAX_EVENTS)));
  assert.doesNotMatch(install, /textContent/);
  const cleanup = clickDiagnosticCleanupScript("__orgClickDiag_x_1");
  assert.match(cleanup, /removeEventListener/);
  assert.match(cleanup, /delete window\[tok\]/);
});

test("withClickDiagnostic: success path installs, binds, reads post, and always cleans up", async () => {
  const driver = fakeDriver({ events: [TARGET_CLICK] });
  const result = await withClickDiagnostic(driver, {
    stableIdentity: STABLE_IDENTITY,
    run: async () => {},
  });
  assert.equal(result.installed, true);
  assert.equal(result.cleaned, true);
  assert.equal(driver.cleaned, true);
  assert.equal(result.receipt, "target");
  assert.equal(result.visibleEffect, "target-panel-open");
  assert.equal(result.pre.panelOpenMessageId, "hv-task-10");
  assert.equal(result.post.panelOpenMessageId, "hv-task-11");
});

test("withClickDiagnostic: run failure still cleans up and propagates", async () => {
  const driver = fakeDriver({});
  await assert.rejects(
    withClickDiagnostic(driver, { stableIdentity: STABLE_IDENTITY, run: async () => { throw new Error("boom"); } }),
    /boom/,
  );
  assert.equal(driver.cleaned, true);
});

test("withClickDiagnostic: post panel never settles within bound -> visible timeout, cleaned, no retry click", async () => {
  const driver = fakeDriver({ events: [TARGET_CLICK], post: PRE });
  let runs = 0;
  const result = await withClickDiagnostic(driver, {
    stableIdentity: STABLE_IDENTITY,
    postWaitMs: 200,
    run: async () => { runs += 1; },
  });
  assert.equal(runs, 1);
  assert.equal(result.postTimedOut, true);
  assert.equal(result.visibleEffect, "timeout");
  assert.equal(result.cleaned, true);
});

// --- openSubagentTabByTitle integration over a scripted fake driver ---

function openDriver({ events = [], post = POST_TARGET } = {}) {
  const inner = fakeDriver({ events, post });
  const stableInfo = {
    found: true, x: 10, y: 10, w: 100, h: 40, hitOk: true, inViewport: true,
    disabled: false, identity: STABLE_IDENTITY, hitChain: [],
  };
  return {
    calls: inner.calls,
    get cleaned() { return inner.cleaned; },
    async realClick() {},
    async evaluate(script) {
      const s = String(script);
      // Dock presence probe at the top of openSubagentTabByTitle.
      if (s.startsWith("Boolean(Array.from(document.querySelectorAll(\".subagent-dock-row\"))")) return false;
      // realClickIn resolver expression (task-card path).
      if (s.includes("__orgInfo") && s.includes(".subagent-task-card")) return { ...stableInfo };
      // waitResolved / resolveInfo for the subagent tab candidate.
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true };
      return inner.evaluate(script);
    },
  };
}

test("openSubagentTabByTitle default path: no diagnostic installed, returns undefined", async () => {
  const driver = openDriver({});
  const result = await openSubagentTabByTitle(driver, "Heavy worker 11");
  assert.equal(result, undefined);
  assert.equal(driver.calls.some((s) => s.includes("addEventListener")), false);
  assert.equal(driver.cleaned, false);
});

test("openSubagentTabByTitle clickDiagnostic opt-in: binds stable identity and reports receipt vs effect separately", async () => {
  const driver = openDriver({ events: [TARGET_CLICK] });
  const result = await openSubagentTabByTitle(driver, "Heavy worker 11", { clickDiagnostic: true });
  assert.ok(result?.clickDiagnostic, "diagnostic result returned only when opted in");
  assert.equal(result.clickDiagnostic.receipt, "target");
  assert.equal(result.clickDiagnostic.visibleEffect, "target-panel-open");
  assert.equal(result.clickDiagnostic.expectedMessageId, "hv-task-11");
  assert.equal(result.clickDiagnostic.cleaned, true);
  assert.equal(driver.cleaned, true);
  // Bind carried the stable messageId from the realClickIn info, not the title.
  assert.equal(driver.calls.some((s) => s.includes("\"hv-task-11\"") && s.includes("expectedMessageId")), true);
});

test("config: clickDiagnostic defaults false, explicit flag only, old configs stay valid", () => {
  const base = resolveProductConfig([]);
  assert.equal(base.clickDiagnostic, false);
  const opted = resolveProductConfig(["--click-diagnostic"]);
  assert.equal(opted.clickDiagnostic, true);
  const old = { ...base };
  delete old.clickDiagnostic;
  assert.doesNotThrow(() => validateProductConfig(old));
});

test("source: default path installs nothing (guard is strict opt-in)", () => {
  const ui = read("scripts/e2e/agent-organization-ui.mjs");
  assert.match(ui, /opts\.clickDiagnostic === true/);
  assert.match(ui, /handlerInvoked: "not-proven-by-capture"/);
  const runner = read("scripts/e2e-heavy-session-product.mjs");
  assert.match(runner, /config\.clickDiagnostic === true \? \{ clickDiagnostic: true \} : \{\}/);
});

// --- Regression: observation must not move the target under the rect ---
// Old helper: __orgInfo scrollIntoView-ed on every poll, so the stability
// loop itself could shift the virtualized list between the stable poll
// and pointer delivery (live: stable hv-task-1 delivered to hv-task-12).
// New helper: settle (scroll allowed) -> no-scroll measurement with
// identity+rect stability -> final no-scroll verify; a mismatch is an
// explicit failure with NO pointer delivery and NO retry click.
test("realClickIn: measurement polls are no-scroll; verify mismatch fails explicitly with zero pointer delivery", async () => {
  const otherIdentity = { ...STABLE_IDENTITY, messageId: "hv-task-12" };
  const stable = { found: true, x: 10, y: 10, w: 100, h: 40, hitOk: true, inViewport: true, disabled: false, identity: STABLE_IDENTITY, hitChain: [] };
  const flipped = { ...stable, identity: otherIdentity };
  let measureCalls = 0;
  let pointerDeliveries = 0;
  const phases = [];
  const driver = {
    async realClick() { pointerDeliveries += 1; },
    async evaluate(script) {
      const s = String(script);
      if (s.startsWith("Boolean(Array.from(document.querySelectorAll(\".subagent-dock-row\"))")) return false;
      if (s.includes("__orgInfo") && s.includes(".subagent-task-card")) {
        // Settle evaluate carries no __orgNoScroll assignment; every
        // measurement/verify evaluate must.
        const isMeasure = s.includes("__orgNoScroll = true");
        if (isMeasure) {
          measureCalls += 1;
          // Settle measure (1) seeds stability; the comparing poll (2)
          // still matches it, then the final verify read (3) flips identity.
          return measureCalls <= 2 ? { ...stable } : { ...flipped };
        }
        return { ...stable };
      }
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true };
      // clickGap diagnostics (domDiagnostic / frame cadence).
      return null;
    },
  };
  await assert.rejects(
    openSubagentTabByTitle(driver, "Heavy worker 11", { observer: (e) => phases.push(e) }),
    /no-scroll re-measure mismatch|identity changed/,
  );
  assert.equal(pointerDeliveries, 0, "pointer must not be delivered at stale coordinates");
  assert.ok(phases.some((p) => p.phase === "verify-mismatch"), "verify-mismatch phase emitted");
  const vm = phases.find((p) => p.phase === "verify-mismatch");
  assert.equal(vm.expectedIdentity.messageId, "hv-task-11");
  assert.equal(vm.identity.messageId, "hv-task-12");
  assert.ok(measureCalls >= 3, "settle then no-scroll measures incl. final verify");
});

test("realClickIn: same-identity coordinate drift past ±2px re-stabilizes and clicks the re-verified rect (identity flip still fails)", async () => {
  const stable = { found: true, x: 10, y: 10, w: 100, h: 40, hitOk: true, inViewport: true, disabled: false, identity: STABLE_IDENTITY, hitChain: [] };
  const drifted = { ...stable, y: 40 };
  let measureCalls = 0;
  const clicks = [];
  const phases = [];
  const driver = {
    async realClick(x, y) { clicks.push({ x, y }); },
    async realWheel() {},
    async evaluate(script) {
      const s = String(script);
      if (s.startsWith("Boolean(Array.from(document.querySelectorAll(\".subagent-dock-row\"))")) return false;
      if (s.includes("__orgInfo") && s.includes(".subagent-task-card")) {
        if (s.includes("__orgNoScroll = true")) {
          measureCalls += 1;
          // Settle(1) seeds stability and the comparing poll (2) at y=10
          // matches it; verify(3) drifts to y=40 with the SAME identity
          // (running card layout update during the bind await);
          // re-stabilization compares poll(4) against the verify seed and
          // verify(5) must re-earn exact coordinates at y=40.
          return measureCalls <= 2 ? { ...stable } : { ...drifted };
        }
        return { ...stable };
      }
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true };
      return null;
    },
  };
  await openSubagentTabByTitle(driver, "Heavy worker 11", { observer: (e) => phases.push(e) });
  assert.equal(phases.filter((p) => p.phase === "verify-mismatch").length, 1, "first verify records the drift mismatch");
  assert.ok(phases.some((p) => p.phase === "verify-ok"), "re-stabilized verify passes before pointer");
  assert.deepEqual(clicks, [{ x: 10, y: 40 }], "pointer delivered exactly once at the re-verified coordinates, never stale ones");
});
// Offscreen reacquire at final verify (heavy 22MB shape): the card earned
// stability in view (hv-task-1 at 563,100), then newly appended cards walked
// it fully out of the viewport before the final no-scroll verify re-measured
// it (y=-131). Only the SAME task card (nonempty concrete messageId, exact
// full identity, not disabled, fully out of viewport) may re-acquire through
// the existing real-wheel poll path inside the ORIGINAL stability deadline,
// re-earning a fresh two-sample stability pair pinned to that identity.
// Different/missing identity, disabled, occluded, surface-switched, a flip
// during reacquisition, and an expired deadline all fail closed: zero clicks.
function offscreenVerifyDriver({ verifyInfo, reacquireInfo = null, onVerify = null }) {
  const stable = { found: true, x: 10, y: 10, w: 100, h: 40, hitOk: true, inViewport: true, disabled: false, pressDisabled: false, identity: STABLE_IDENTITY, hitChain: [] };
  const clicks = [];
  const wheels = [];
  let measureCalls = 0;
  const driver = {
    clicks, wheels,
    get measureCalls() { return measureCalls; },
    async realClick(x, y) { clicks.push({ x, y }); },
    async realWheel(x, y, deltaY) { wheels.push({ x, y, deltaY }); },
    async evaluate(script) {
      const s = String(script);
      if (s.startsWith("Boolean(Array.from(document.querySelectorAll(\".subagent-dock-row\"))")) return false;
      if (s.includes("__orgInfo") && s.includes(".subagent-task-card")) {
        if (s.includes("__orgNoScroll = true")) {
          measureCalls += 1;
          // (1) settle seeds stability, (2) comparing poll earns it in view,
          // (3) is the final verify read.
          if (measureCalls === 3) { onVerify?.(); return { ...verifyInfo }; }
          if (measureCalls > 3 && reacquireInfo) return { ...reacquireInfo };
          return { ...stable };
        }
        return { ...stable };
      }
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true };
      return null;
    },
  };
  return driver;
}
const OFFSCREEN_STABLE = { found: true, x: 10, y: -131, w: 100, h: 40, hitOk: false, inViewport: false, disabled: false, pressDisabled: false, identity: STABLE_IDENTITY, hitChain: [] };
const offscreenRejectCases = [
  ["different messageId at final verify", { verifyInfo: { ...OFFSCREEN_STABLE, y: 10, hitOk: true, inViewport: true, identity: { ...STABLE_IDENTITY, messageId: "hv-task-12" } } }, /cause=identity-changed/],
  ["missing messageId offscreen at final verify", { verifyInfo: { ...OFFSCREEN_STABLE, identity: { ...STABLE_IDENTITY, messageId: null } } }, /cause=identity-missing/],
  ["disabled same card offscreen at final verify", { verifyInfo: { ...OFFSCREEN_STABLE, disabled: true, pressDisabled: true } }, /cause=target-disabled/],
  ["occluded same card in view at final verify", { verifyInfo: { ...OFFSCREEN_STABLE, y: 40, hitOk: false, inViewport: true } }, /cause=occluded/],
  ["surface-switched at final verify (dock identity, same messageId)", { verifyInfo: { ...OFFSCREEN_STABLE, y: 10, hitOk: true, inViewport: true, identity: { messageId: "hv-task-11", taskCard: false, panelOpen: false, dockRowMain: true, dockRowPresent: true, dockRowKey: "delegation:w11", dockDelegationId: "w11" } } }, /cause=identity-changed/],
];
for (const [label, opts, causeRe] of offscreenRejectCases) {
  test(`realClickIn offscreen reacquire: ${label} fails closed with explicit stable+verify identity, zero clicks/wheels`, async () => {
    const driver = offscreenVerifyDriver(opts);
    const err = await openSubagentTabByTitle(driver, "Heavy worker 11").catch((e) => e);
    assert.ok(err instanceof Error, "final verify mismatch rejects");
    assert.match(err.message, causeRe);
    assert.match(err.message, /no-scroll re-measure mismatch/);
    assert.match(err.message, /stableIdentity=/, "stable identity explicit in the failure");
    assert.match(err.message, /verifyIdentity=/, "verify identity explicit in the failure");
    assert.ok(err.message.indexOf("verifyIdentity=") < err.message.indexOf("lastInfo="), "identities precede the truncated lastInfo dump");
    assert.deepEqual(driver.clicks, [], "no pointer delivery");
    assert.deepEqual(driver.wheels, [], "no wheel toward an unverified/ineligible identity");
  });
}
test("realClickIn offscreen reacquire: identity flip during reacquisition fails closed pinned to the stable identity, zero clicks/wheels", async () => {
  const flipped = { ...OFFSCREEN_STABLE, identity: { ...STABLE_IDENTITY, messageId: "hv-task-12" } };
  const driver = offscreenVerifyDriver({ verifyInfo: { ...OFFSCREEN_STABLE }, reacquireInfo: flipped });
  const err = await openSubagentTabByTitle(driver, "Heavy worker 11").catch((e) => e);
  assert.ok(err instanceof Error, "flip during reacquisition rejects");
  assert.match(err.message, /cause=identity-changed/);
  assert.match(err.message, /pinnedIdentity=\{[^}]*"hv-task-11"/, "pinned stable identity named in the failure");
  assert.deepEqual(driver.clicks, [], "an unverified new identity never becomes the target");
  assert.deepEqual(driver.wheels, [], "no wheel toward the flipped identity");
});
test("realClickIn offscreen reacquire: expired original stability deadline at final verify fails closed, zero clicks/wheels", async () => {
  const realNow = Date.now;
  let offsetMs = 0;
  const driver = offscreenVerifyDriver({
    verifyInfo: { ...OFFSCREEN_STABLE },
    // Jump the clock past the ORIGINAL stability deadline at the verify read.
    onVerify: () => { offsetMs = 120_000; },
  });
  Date.now = () => realNow() + offsetMs;
  let err = null;
  try {
    err = await openSubagentTabByTitle(driver, "Heavy worker 11").catch((e) => e);
  } finally {
    Date.now = realNow;
  }
  assert.ok(err instanceof Error, "expired deadline rejects");
  assert.match(err.message, /cause=offscreen-deadline-expired/);
  assert.deepEqual(driver.clicks, [], "no pointer delivery past the deadline");
  assert.deepEqual(driver.wheels, [], "no reacquisition wheel past the deadline");
});
// Audit blockers on the offscreen reacquire: (1) the pinned-identity guard
// must fire BEFORE any wheel — a switched offscreen card carrying a real
// scrollOwner gets no wheel, and a flip revealed by the post-wheel
// re-evaluate gets no further wheel/click; (2) a deadline crossing inside
// an async predicate (post-wheel re-evaluate, bind window, verify read,
// pre-dispatch) must still stop every wheel and the pointer under the
// ORIGINAL deadline. Sequence driver: measure call n returns seq[n-1]
// (last repeats); onMeasure(n) runs before that read returns.
const PINNED_OWNER = { cls: "thread-scroll", rect: { left: 0, top: 0, right: 1200, bottom: 900 }, visibleRect: { left: 0, top: 0, right: 1200, bottom: 900 }, canScrollUp: true, canScrollDown: true, overscrollContain: false };
const PINNED_BASE = { found: true, x: 10, y: 10, w: 100, h: 40, hitOk: true, inViewport: true, disabled: false, pressDisabled: false, identity: STABLE_IDENTITY, hitChain: [] };
const PINNED_OFFSCREEN = { ...PINNED_BASE, y: -131, hitOk: false, inViewport: false, scrollOwner: PINNED_OWNER, scrollChain: [] };
function pinnedSequenceDriver(seq, { onMeasure = null } = {}) {
  const clicks = [];
  const wheels = [];
  let measureCalls = 0;
  return {
    clicks, wheels,
    get measureCalls() { return measureCalls; },
    async realClick(x, y) { clicks.push({ x, y }); },
    async realWheel(x, y, deltaY) { wheels.push({ x, y, deltaY }); },
    async evaluate(script) {
      const s = String(script);
      if (s.startsWith("Boolean(Array.from(document.querySelectorAll(\".subagent-dock-row\"))")) return false;
      if (s.includes("__orgInfo") && s.includes(".subagent-task-card")) {
        if (s.includes("__orgNoScroll = true")) {
          measureCalls += 1;
          onMeasure?.(measureCalls);
          return { ...(seq[Math.min(measureCalls, seq.length) - 1]) };
        }
        return { ...PINNED_BASE };
      }
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true };
      return null;
    },
  };
}
function withClockOffset(run) {
  const realNow = Date.now;
  let offsetMs = 0;
  Date.now = () => realNow() + offsetMs;
  const api = { expire: () => { offsetMs = 120_000; } };
  return (async () => { try { return await run(api); } finally { Date.now = realNow; } })();
}
test("realClickIn pinned reacquire: switched SCROLLABLE offscreen card gets no wheel toward it and no click", async () => {
  const flippedOff = { ...PINNED_OFFSCREEN, identity: { ...STABLE_IDENTITY, messageId: "hv-task-12" } };
  const driver = pinnedSequenceDriver([PINNED_BASE, PINNED_BASE, PINNED_OFFSCREEN, flippedOff]);
  const err = await openSubagentTabByTitle(driver, "Heavy worker 11").catch((e) => e);
  assert.ok(err instanceof Error, "switched identity rejects");
  assert.match(err.message, /cause=identity-changed/);
  assert.match(err.message, /pinnedIdentity=\{[^}]*"hv-task-11"/);
  assert.deepEqual(driver.wheels, [], "pinned guard fires BEFORE any wheel toward the switched card");
  assert.deepEqual(driver.clicks, []);
});
test("realClickIn pinned reacquire: flip revealed by post-wheel re-evaluate gets no further wheel and no click", async () => {
  const flippedInView = { ...PINNED_BASE, y: 300, identity: { ...STABLE_IDENTITY, messageId: "hv-task-12" } };
  const driver = pinnedSequenceDriver([PINNED_BASE, PINNED_BASE, PINNED_OFFSCREEN, PINNED_OFFSCREEN, flippedInView]);
  const err = await openSubagentTabByTitle(driver, "Heavy worker 11").catch((e) => e);
  assert.ok(err instanceof Error, "post-wheel flip rejects");
  assert.match(err.message, /cause=identity-changed/);
  assert.equal(driver.wheels.length, 1, "only the one wheel begun while identity still matched");
  assert.deepEqual(driver.clicks, []);
});
test("realClickIn pinned reacquire: deadline crossing in post-wheel re-evaluate stops further wheels and pointer", async () => {
  await withClockOffset(async ({ expire }) => {
    const reacquired = { ...PINNED_BASE, y: 300 };
    const driver = pinnedSequenceDriver(
      [PINNED_BASE, PINNED_BASE, PINNED_OFFSCREEN, PINNED_OFFSCREEN, reacquired],
      { onMeasure: (n) => { if (n === 5) expire(); } },
    );
    const err = await openSubagentTabByTitle(driver, "Heavy worker 11").catch((e) => e);
    assert.ok(err instanceof Error, "deadline crossing rejects");
    assert.match(err.message, /cause=offscreen-deadline-expired/);
    assert.ok(driver.wheels.length <= 1, `no wheel begun after expiry, got ${driver.wheels.length}`);
    assert.deepEqual(driver.clicks, [], "no pointer delivery past the original deadline");
  });
});
test("realClickIn pinned reacquire: deadline crossing in the bind window (after stability earns) skips verify and pointer", async () => {
  await withClockOffset(async ({ expire }) => {
    const reacquired = { ...PINNED_BASE, y: 300 };
    const driver = pinnedSequenceDriver(
      [PINNED_BASE, PINNED_BASE, PINNED_OFFSCREEN, reacquired, reacquired, reacquired],
      { onMeasure: (n) => { if (n === 5) expire(); } },
    );
    const err = await openSubagentTabByTitle(driver, "Heavy worker 11").catch((e) => e);
    assert.ok(err instanceof Error, "deadline crossing rejects");
    assert.match(err.message, /cause=offscreen-deadline-expired/);
    assert.equal(driver.measureCalls, 5, "no verify read begun after the deadline");
    assert.deepEqual(driver.clicks, []);
    assert.deepEqual(driver.wheels, []);
  });
});
test("realClickIn pinned reacquire: deadline crossing at the verify read blocks an otherwise-OK verify", async () => {
  await withClockOffset(async ({ expire }) => {
    const reacquired = { ...PINNED_BASE, y: 300 };
    const driver = pinnedSequenceDriver(
      [PINNED_BASE, PINNED_BASE, PINNED_OFFSCREEN, reacquired, reacquired, reacquired],
      { onMeasure: (n) => { if (n === 6) expire(); } },
    );
    const err = await openSubagentTabByTitle(driver, "Heavy worker 11").catch((e) => e);
    assert.ok(err instanceof Error, "post-deadline verifyOk must not dispatch");
    assert.match(err.message, /cause=offscreen-deadline-expired/);
    assert.equal(driver.measureCalls, 6, "the verify read itself is the crossing point");
    assert.deepEqual(driver.clicks, []);
  });
});
test("realClickIn pinned reacquire: deadline crossing at pre-dispatch after verifyOk blocks the pointer", async () => {
  await withClockOffset(async ({ expire }) => {
    const reacquired = { ...PINNED_BASE, y: 300 };
    const driver = pinnedSequenceDriver([PINNED_BASE, PINNED_BASE, PINNED_OFFSCREEN, reacquired, reacquired, reacquired]);
    const phases = [];
    const err = await openSubagentTabByTitle(driver, "Heavy worker 11", {
      observer: (e) => { phases.push(e); if (e.phase === "stable-ready") expire(); },
    }).catch((e) => e);
    assert.ok(phases.some((p) => p.phase === "verify-ok"), "verify passed in-deadline");
    assert.ok(err instanceof Error, "expiry before dispatch rejects");
    assert.match(err.message, /cause=offscreen-deadline-expired/);
    assert.deepEqual(driver.clicks, [], "no pointer delivery after the pre-dispatch deadline check");
  });
});

test("realClickIn: stable identity+rect under no-scroll measurement delivers exactly one real pointer click", async () => {
  let pointerDeliveries = 0;
  const phases = [];
  const driver = openDriver({});
  const innerRealClick = driver.realClick.bind(driver);
  driver.realClick = async () => { pointerDeliveries += 1; await innerRealClick(); };
  const result = await openSubagentTabByTitle(driver, "Heavy worker 11", { observer: (e) => phases.push(e) });
  assert.equal(result, undefined);
  assert.equal(pointerDeliveries, 1);
  assert.ok(phases.some((p) => p.phase === "verify-ok"), "final no-scroll verify passed before pointer");
  assert.ok(phases.some((p) => p.phase === "settle-done"), "settle phase precedes measurement");
});
// Seeded-stability regression: settle's last observation seeds the
// stability pair, so an already-stable target costs settle (1) + seeded
// comparing poll (2) + final verify (3) measure evaluates — one fewer CDP
// trip than the old settle + two stability polls + verify — while the
// comparing poll still runs ≥25ms after the seed receipt (the original
// poll cadence), so the counted observations span no shorter interval.
// A moved rect mismatches the seed and re-earns a fresh pair; a detached
// (not-found) sample resets the pair exactly as before. Real CDP pointer
// delivery and the final verify are unchanged in every case.
test("realClickIn seeded stability: stable target spends 3 measure evaluates over >=25ms; moved/detached samples reset the pair", async () => {
  const base = { found: true, x: 10, y: 10, w: 100, h: 40, hitOk: true, inViewport: true, disabled: false, identity: STABLE_IDENTITY, hitChain: [] };
  const seededDriver = (infoForCall, clicks) => {
    let measureCalls = 0;
    return {
      get measureCalls() { return measureCalls; },
      async realClick(x, y) { clicks.push({ x, y }); },
      async realWheel() {},
      async evaluate(script) {
        const s = String(script);
        if (s.startsWith("Boolean(Array.from(document.querySelectorAll(\".subagent-dock-row\"))")) return false;
        if (s.includes("__orgInfo") && s.includes(".subagent-task-card")) {
          if (s.includes("__orgNoScroll = true")) {
            measureCalls += 1;
            return infoForCall(measureCalls);
          }
          return { ...base };
        }
        if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true };
        return null;
      },
    };
  };
  // Already stable: settle seeds, one comparing poll earns stability.
  const clicksStable = [];
  const phasesStable = [];
  const stableDriver = seededDriver(() => ({ ...base }), clicksStable);
  await openSubagentTabByTitle(stableDriver, "Heavy worker 11", { observer: (e) => phasesStable.push(e) });
  assert.equal(stableDriver.measureCalls, 3, "settle + seeded comparing poll + verify: the duplicate back-to-back stability poll is gone");
  assert.deepEqual(clicksStable, [{ x: 10, y: 10 }], "exactly one real pointer delivery at the verified point");
  const settleDone = phasesStable.find((p) => p.phase === "settle-done");
  const stableReady = phasesStable.find((p) => p.phase === "stable-ready");
  assert.ok(settleDone && stableReady, "settle and stable phases both emitted");
  assert.ok(stableReady.atMs - settleDone.atMs >= 24, `seeded pair still spans the >=25ms cadence (saw ${stableReady.atMs - settleDone.atMs}ms)`);
  // Moved after settle: compare poll at the new rect mismatches the seed,
  // so stability is re-earned by a second poll at the new rect (4 calls).
  const clicksMoved = [];
  const movedDriver = seededDriver((n) => (n === 1 ? { ...base } : { ...base, y: 40 }), clicksMoved);
  await openSubagentTabByTitle(movedDriver, "Heavy worker 11");
  assert.equal(movedDriver.measureCalls, 4, "settle + seed-mismatch poll + re-earned poll + verify");
  assert.deepEqual(clicksMoved, [{ x: 10, y: 40 }], "pointer lands at the moved, re-verified rect, never the seed rect");
  // Detached for one sample: the pair resets, so stability needs two
  // fresh agreeing polls after the gap (5 calls incl. verify).
  const clicksDetached = [];
  const detachedDriver = seededDriver((n) => (n === 2 ? { found: false } : { ...base }), clicksDetached);
  await openSubagentTabByTitle(detachedDriver, "Heavy worker 11");
  assert.equal(detachedDriver.measureCalls, 5, "settle + detached sample + two fresh polls + verify");
  assert.deepEqual(clicksDetached, [{ x: 10, y: 10 }], "pointer delivered once stability is re-earned after detachment");
});
// Success-path sigTrail retention (inspector a67f3 shape): the stability
// signature is exactly the ROUNDED press x/y + button w/h, compared beside
// the separate identity compare — card text/counter churn never enters it,
// so a running card whose status text changes between polls still
// stabilizes on the second same-sig poll and clicks once. Geometry drift
// re-stabilizes the same way, and the success stable-ready event retains
// the bounded (max 8, deduped) trail of actual sig strings beside the
// identity it stabilized on. Identity flip zero-pointer stays covered by
// the verify-mismatch test above; the trail text carries geometry only,
// never card text or secrets.
test("realClickIn: text/counter churn at same rounded geometry+identity clicks once stable; success stable-ready retains bounded sigTrail through geometry drift", async () => {
  const base = { found: true, x: 10, y: 10, w: 100, h: 40, hitOk: true, inViewport: true, disabled: false, identity: STABLE_IDENTITY, hitChain: [] };
  const measureDriver = (infoForCall, clicks) => {
    let measureCalls = 0;
    return {
      get measureCalls() { return measureCalls; },
      async realClick(x, y) { clicks.push({ x, y }); },
      async realWheel() {},
      async evaluate(script) {
        const s = String(script);
        if (s.startsWith("Boolean(Array.from(document.querySelectorAll(\".subagent-dock-row\"))")) return false;
        if (s.includes("__orgInfo") && s.includes(".subagent-task-card")) {
          if (s.includes("__orgNoScroll = true")) {
            measureCalls += 1;
            return infoForCall(measureCalls);
          }
          return { ...base };
        }
        if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true };
        return null;
      },
    };
  };
  // A: counter/status text changes every poll; rounded geometry (subpixel
  // jitter below the rounding step) and identity stay constant.
  const churnA = [
    { x: 10.2, y: 9.6, w: 100.2, h: 39.8, text: "Heavy worker 11 running · 0s" },
    { x: 9.8, y: 10.4, w: 99.8, h: 40.2, text: "Heavy worker 11 running · 1s · 2 tools" },
    { x: 10.4, y: 9.7, w: 100.4, h: 39.6, text: "Heavy worker 11 running · 2s · 5 tools" },
    { x: 10.1, y: 10.2, w: 100.1, h: 40.1, text: "Heavy worker 11 running · 3s · 9 tools" },
  ];
  const clicksA = [];
  const phasesA = [];
  const driverA = measureDriver((n) => ({ ...base, ...(churnA[n - 1] ?? churnA[churnA.length - 1]) }), clicksA);
  await openSubagentTabByTitle(driverA, "Heavy worker 11", { observer: (e) => phasesA.push(e) });
  assert.equal(driverA.measureCalls, 3, "settle seeds stability: seeded comparing poll + verify (no duplicate back-to-back poll); text churn at the seed never reset stability");
  assert.equal(clicksA.length, 1, "pointer delivered exactly once");
  assert.deepEqual([Math.round(clicksA[0].x), Math.round(clicksA[0].y)], [10, 10]);
  const stableA = phasesA.find((p) => p.phase === "stable-ready");
  assert.ok(stableA, "success stable-ready emitted");
  assert.deepEqual(stableA.sigTrail, ["10,10,100,40"], "one deduped rounded-geometry sig retained on success");
  assert.equal(stableA.identity.messageId, "hv-task-11", "identity retained beside the trail, not inside its strings");
  assert.ok(stableA.sigTrail.every((s) => /^\d+,\d+,\d+,\d+$/.test(s)), "trail strings are geometry only, no card text");
  // B: geometry drifts through ten distinct rects (same identity) before
  // holding still; re-stabilization clicks the held rect once and the
  // success trail is the bounded last-8 window.
  const driftYs = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
  const clicksB = [];
  const phasesB = [];
  const driverB = measureDriver((n) => {
    if (n === 1) return { ...base }; // settle poll
    const y = driftYs[Math.min(n - 2, driftYs.length - 1)];
    return { ...base, y, text: `Heavy worker 11 running · ${y}` };
  }, clicksB);
  await openSubagentTabByTitle(driverB, "Heavy worker 11", { observer: (e) => phasesB.push(e) });
  assert.deepEqual(clicksB, [{ x: 10, y: 100 }], "pointer delivered exactly once at the re-stabilized rect");
  const stableB = phasesB.find((p) => p.phase === "stable-ready");
  assert.ok(stableB, "success stable-ready emitted after drift");
  assert.deepEqual(stableB.sigTrail, driftYs.slice(-8).map((y) => `10,${y},100,40`), "success retains the bounded last-8 deduped trail");
  assert.equal(stableB.identity.messageId, "hv-task-11");
  // Both copies that carry the trail to the runner, mirroring hitChain.
  const ui = read("scripts/e2e/agent-organization-ui.mjs");
  assert.match(ui, /sigTrail: \[\.\.\.sigTrail\]/, "stable-ready copies the bounded trail");
  const runner = read("scripts/e2e-heavy-session-product.mjs");
  assert.match(runner, /sigTrail: stableReady\?\.sigTrail \?\? null/, "runner phaseMeta copies the trail");
});

test("withClickDiagnostic: run failure delivers capture-precise assessment via onAssessment and still cleans up", async () => {
  const driver = fakeDriver({ events: [] });
  let assessed = null;
  await assert.rejects(withClickDiagnostic(driver, {
    stableIdentity: STABLE_IDENTITY,
    onAssessment: (a) => { assessed = a; },
    run: async () => { throw new Error("verify mismatch boom"); },
  }), /verify mismatch boom/);
  assert.equal(driver.cleaned, true);
  assert.ok(assessed, "assessment delivered despite throw");
  assert.equal(assessed.runError, "verify mismatch boom");
  assert.equal(assessed.cleaned, true);
  assert.equal(assessed.handlerInvoked, "not-proven-by-capture");
});

test("source: runner retains every opted-in click-diagnostic record verbatim in the serialized result", () => {
  const runner = read("scripts/e2e-heavy-session-product.mjs");
  assert.match(runner, /const clickDiagnosticRecords = \[\]/);
  assert.match(runner, /retainClickDiagnostic\(`rotation-worker-\$\{index\}`/);
  assert.match(runner, /retainClickDiagnostic\("terminal-worker-1"/);
  assert.match(runner, /clickDiagnosticRecords,/);
  assert.match(runner, /result\.performance = \{ \.\.\.\(result\.performance \?\? \{\}\), clickDiagnosticRecords \}/);
});

// F1 regression: the opt-in CDP bind (beforePointer) is awaited BEFORE the
// final no-scroll verify, using the already-stable identity. An identity
// flip during that bind await must be caught by verify: verify-mismatch,
// zero pointer delivery, diagnostic cleanup, and the failure-path
// click-diagnostic record retained (expected hv-task-11).
test("realClickIn F1: identity flip during bind caught by final verify; zero pointer, cleanup and retained record preserved", async () => {
  const inner = openDriver({ events: [] });
  const otherIdentity = { ...STABLE_IDENTITY, messageId: "hv-task-12" };
  let flipped = false;
  let binds = 0;
  let pointerDeliveries = 0;
  const phases = [];
  const driver = {
    calls: inner.calls,
    get cleaned() { return inner.cleaned; },
    async realClick() { pointerDeliveries += 1; },
    async evaluate(script) {
      const s = String(script);
      // Flip only on the beforePointer bind carrying the stable id
      // (the initial null bind before run() must not flip).
      if (s.includes("expectedMessageId =") && s.includes('"hv-task-11"')) { binds += 1; flipped = true; }
      if (flipped && s.includes("__orgInfo") && s.includes(".subagent-task-card")) {
        const v = await inner.evaluate(script);
        return v ? { ...v, identity: otherIdentity } : v;
      }
      return inner.evaluate(script);
    },
  };
  await assert.rejects(
    openSubagentTabByTitle(driver, "Heavy worker 11", { clickDiagnostic: true, observer: (e) => phases.push(e) }),
    /no-scroll re-measure mismatch|identity changed/,
  );
  assert.ok(binds >= 1, "beforePointer bind ran before verify");
  assert.equal(pointerDeliveries, 0, "pointer must not be delivered after flip during bind");
  const vm = phases.find((p) => p.phase === "verify-mismatch");
  assert.ok(vm, "verify-mismatch phase emitted");
  assert.equal(vm.expectedIdentity.messageId, "hv-task-11");
  assert.equal(vm.identity.messageId, "hv-task-12");
  assert.equal(driver.cleaned, true, "diagnostic cleanup ran on failure path");
  const diag = phases.find((p) => p.phase === "click-diagnostic");
  assert.ok(diag?.clickDiagnostic, "failure-path diagnostic record retained");
  assert.equal(diag.clickDiagnostic.expectedMessageId, "hv-task-11");
  assert.equal(diag.clickDiagnostic.cleaned, true);
  assert.match(String(diag.clickDiagnostic.runError ?? diag.runError ?? ""), /no-scroll re-measure mismatch|identity changed/);
});

// --- Record-completeness regression (bounded-blindness fix) ---
// Old behavior silently discarded events after 30s from install and past
// 24 stored events, and reported receipt "none" for a missing/failed
// record, so eventCount 0 could not distinguish "never delivered" from
// "delivered but not recorded". The in-page record now counts every seen
// event first, then drops by reason into bounded scalars (no event bodies
// beyond the retained 24), and the assessment marks completeness.
function vmPage() {
  const listeners = new Map();
  let now = 1_000_000;
  class FakeDate extends Date { static now() { return now; } }
  const sandbox = {
    window: {},
    Date: FakeDate,
    document: {
      addEventListener(type, fn) { listeners.set(type, fn); },
      removeEventListener(type) { listeners.delete(type); },
    },
  };
  sandbox.window.window = sandbox.window;
  vm.createContext(sandbox);
  const run = (script) => vm.runInContext(script, sandbox);
  const targetEl = (messageId) => {
    const taskRow = { getAttribute: (a) => (a === "data-message-id" ? messageId : null) };
    return {
      tagName: "DIV",
      disabled: false,
      closest(sel) {
        if (sel.includes(".subagent-task[")) return taskRow;
        if (sel === "button") return null;
        return null;
      },
      getAttribute: (a) => (a === "class" ? "subagent-task-card" : null),
    };
  };
  return {
    run,
    get now() { return now; },
    advance(ms) { now += ms; },
    rec(token) { return sandbox.window[token]; },
    dispatch(type, messageId) {
      const fn = listeners.get(type);
      assert.ok(fn, `listener registered for ${type}`);
      fn({ type, target: targetEl(messageId), clientX: 10, clientY: 10, button: 0, defaultPrevented: false });
    },
    dispatchDock(type, dockRowKey, { disabled = false } = {}) {
      const fn = listeners.get(type);
      assert.ok(fn, `listener registered for ${type}`);
      const row = { getAttribute: (a) => (a === "data-dock-row-key" ? dockRowKey : null) };
      const target = {
        tagName: "BUTTON",
        disabled,
        closest(sel) {
          if (sel.includes(".subagent-dock-row-main")) return {};
          if (sel === ".subagent-dock-row") return row;
          if (sel.includes(".subagent-task[")) return null;
          if (sel === "button") return null;
          return null;
        },
        getAttribute: (a) => (a === "class" ? "subagent-task-card" : null),
      };
      fn({ type, target, clientX: 10, clientY: 10, button: 0, defaultPrevented: false });
    },

  };
}
test("record: event >30s after install is counted and dropped-expired, not silently lost", () => {
  const page = vmPage();
  const token = "__orgClickDiag_exp_1";
  assert.equal(page.run(clickDiagnosticInstallScript(token)), true);
  assert.equal(page.run(clickDiagnosticBindScript(token, "hv-task-11")), true);
  page.advance(CLICK_DIAGNOSTIC_LIMITS.MAX_AGE_MS + 1);
  page.dispatch("click", "hv-task-11");
  const snap = page.run(clickDiagnosticReadScript(token));
  assert.equal(snap.seenEventCount, 1);
  assert.equal(snap.storedEventCount, 0);
  assert.equal(snap.droppedExpired, 1);
  assert.equal(snap.droppedOverCapacity, 0);
  assert.equal(snap.events.length, 0);
  assert.equal(snap.armed, true);
  assert.equal(snap.boundMessageId, "hv-task-11");
  const r = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: snap.events, recordSnapshot: snap, installOk: true, readOk: true });
  assert.equal(r.evidenceCompleteness, "partial");
  assert.equal(r.droppedExpired, 1);
  assert.equal(r.seenEventCount, 1);
});

test("record: events before bind are dropped-unarmed; normal target event after bind is stored", () => {
  const page = vmPage();
  const token = "__orgClickDiag_unarmed_1";
  page.run(clickDiagnosticInstallScript(token));
  page.dispatch("click", "hv-task-11");
  page.run(clickDiagnosticBindScript(token, "hv-task-11"));
  page.dispatch("click", "hv-task-11");
  const snap = page.run(clickDiagnosticReadScript(token));
  assert.equal(snap.seenEventCount, 2);
  assert.equal(snap.storedEventCount, 1);
  assert.equal(snap.droppedUnarmed, 1);
  assert.equal(snap.events[0].matchesStable, true);
  const r = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: snap.events, recordSnapshot: snap, installOk: true, readOk: true });
  assert.equal(r.receipt, "target");
  assert.equal(r.evidenceCompleteness, "partial");
  assert.equal(r.droppedUnarmed, 1);
});

test("record: over-capacity events are counted dropped-over-capacity within retained 24 bound", () => {
  const page = vmPage();
  const token = "__orgClickDiag_cap_1";
  page.run(clickDiagnosticInstallScript(token));
  page.run(clickDiagnosticBindScript(token, "hv-task-11"));
  const total = CLICK_DIAGNOSTIC_LIMITS.MAX_EVENTS + 3;
  for (let i = 0; i < total; i += 1) page.dispatch("click", "hv-task-11");
  const snap = page.run(clickDiagnosticReadScript(token));
  assert.equal(snap.seenEventCount, total);
  assert.equal(snap.storedEventCount, CLICK_DIAGNOSTIC_LIMITS.MAX_EVENTS);
  assert.equal(snap.droppedOverCapacity, 3);
  assert.equal(snap.events.length, CLICK_DIAGNOSTIC_LIMITS.MAX_EVENTS);
  const r = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: snap.events, recordSnapshot: snap, installOk: true, readOk: true });
  assert.equal(r.evidenceCompleteness, "partial");
  assert.equal(r.droppedOverCapacity, 3);
  assert.equal(r.receipt, "target");
});

test("record: clean target event with no drops is complete", () => {
  const page = vmPage();
  const token = "__orgClickDiag_clean_1";
  page.run(clickDiagnosticInstallScript(token));
  page.run(clickDiagnosticBindScript(token, "hv-task-11"));
  page.dispatch("click", "hv-task-11");
  const snap = page.run(clickDiagnosticReadScript(token));
  const r = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: snap.events, recordSnapshot: snap, installOk: true, readOk: true });
  assert.equal(r.evidenceCompleteness, "complete");
  assert.equal(r.receipt, "target");
  assert.equal(r.seenEventCount, 1);
  assert.ok(snap.boundAtEpochMs >= snap.installedAtEpochMs);
});

test("record: counters saturate instead of overflowing past COUNT_SATURATION", () => {
  const page = vmPage();
  const token = "__orgClickDiag_sat_1";
  page.run(clickDiagnosticInstallScript(token));
  page.run(clickDiagnosticBindScript(token, "hv-task-11"));
  const rec = page.rec(token);
  rec.seenEventCount = CLICK_DIAGNOSTIC_LIMITS.COUNT_SATURATION;
  rec.droppedOverCapacity = CLICK_DIAGNOSTIC_LIMITS.COUNT_SATURATION;
  page.dispatch("click", "hv-task-11");
  assert.equal(rec.seenEventCount, CLICK_DIAGNOSTIC_LIMITS.COUNT_SATURATION);
});

test("assess: bind failure / missing record / install failure are indeterminate, never receipt none", () => {
  const bindFail = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: [], installOk: true, readOk: true, bindOk: false });
  assert.equal(bindFail.evidenceCompleteness, "indeterminate");
  assert.equal(bindFail.receipt, "indeterminate");
  const missing = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: [], installOk: true, readOk: false });
  assert.equal(missing.evidenceCompleteness, "indeterminate");
  assert.equal(missing.receipt, "indeterminate");
  assert.ok(missing.evidenceReasons.includes("record-missing"));
  const installFail = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: [], installOk: false });
  assert.equal(installFail.evidenceCompleteness, "indeterminate");
  assert.equal(installFail.receipt, "indeterminate");
  assert.ok(installFail.evidenceReasons.includes("install-failed"));
});

test("assess: snapshot armed for a different messageId than expected is indeterminate (bind mismatch)", () => {
  const snap = { armed: true, boundMessageId: "hv-task-99", seenEventCount: 0, storedEventCount: 0, droppedOverCapacity: 0, droppedExpired: 0, droppedUnarmed: 0 };
  const r = assessClickDiagnostic({ stableIdentity: STABLE_IDENTITY, events: [], recordSnapshot: snap, installOk: true, readOk: true });
  assert.equal(r.evidenceCompleteness, "indeterminate");
  assert.ok(r.evidenceReasons.includes("bind-mismatch"));
});

test("withClickDiagnostic: lost record (read null) is indeterminate, cleanup still attempted", async () => {
  const driver = {
    cleaned: false,
    async evaluate(script) {
      const s = String(script);
      if (s.includes("addEventListener")) return true;
      if (s.includes("removeEventListener")) { this.cleaned = true; return { removed: true, remaining: false }; }
      if (s.includes("expectedMessageId =")) return true;
      if (s.includes("rec.events.slice")) return null;
      if (s.includes("is-panel-open[data-message-id]")) return PRE;
      return null;
    },
    async realClick() {},
  };
  const result = await withClickDiagnostic(driver, { stableIdentity: STABLE_IDENTITY, postWaitMs: 0, run: async () => {} });
  assert.equal(result.evidenceCompleteness, "indeterminate");
  assert.equal(result.receipt, "indeterminate");
  assert.equal(result.eventCount, 0);
  assert.equal(driver.cleaned, true);
});

test("withClickDiagnostic: install failure is indeterminate and run still executes once", async () => {
  let runs = 0;
  const driver = {
    async evaluate(script) {
      const s = String(script);
      if (s.includes("addEventListener")) return false;
      if (s.includes("is-panel-open[data-message-id]")) return PRE;
      return null;
    },
    async realClick() {},
  };
  const result = await withClickDiagnostic(driver, { stableIdentity: STABLE_IDENTITY, run: async () => { runs += 1; } });
  assert.equal(runs, 1);
  assert.equal(result.installed, false);
  assert.equal(result.evidenceCompleteness, "indeterminate");
  assert.equal(result.receipt, "indeterminate");
});

// ---------------------------------------------------------------------------
// Real-wheel settle navigation + press-disabled honesty (live-measured:
// programmatic scrolls snap back under transcript follow-bottom, while a
// real wheel gesture releases it; a disabled native button produces no
// compatibility mouse/click events at all).
// ---------------------------------------------------------------------------

test("assess: zero events at a press-disabled stable target is disabled-no-event, not none", () => {
  const r = assessClickDiagnostic({
    stableIdentity: { ...STABLE_IDENTITY, pressDisabled: true, disabled: true },
    events: [],
    recordSnapshot: { armed: true, boundMessageId: "hv-task-11", seenEventCount: 0, storedEventCount: 0, droppedOverCapacity: 0, droppedExpired: 0, droppedUnarmed: 0 },
    installOk: true, readOk: true,
  });
  assert.equal(r.evidenceCompleteness, "complete");
  assert.equal(r.receipt, "disabled-no-event");
});

test("assess: zero events at an enabled stable target stays receipt none", () => {
  const r = assessClickDiagnostic({
    stableIdentity: STABLE_IDENTITY,
    events: [],
    recordSnapshot: { armed: true, boundMessageId: "hv-task-11", seenEventCount: 0, storedEventCount: 0, droppedOverCapacity: 0, droppedExpired: 0, droppedUnarmed: 0 },
    installOk: true, readOk: true,
  });
  assert.equal(r.receipt, "none");
});

test("wheelTickTowardInView: ticks toward the target side inside its scrollport and needs a realWheel seam", async () => {
  const wheels = [];
  const driver = {
    async realWheel(x, y, deltaY) { wheels.push({ x, y, deltaY }); },
  };
  const owner = {
    cls: "thread-scroll",
    rect: { left: 0, top: 0, right: 1200, bottom: 800 },
    visibleRect: { left: 0, top: 0, right: 1200, bottom: 800 },
    canScrollUp: true, canScrollDown: true, overscrollContain: false,
  };
  const above = await wheelTickTowardInView(driver, {
    found: true, inViewport: false, y: -566, innerHeight: 800,
    rect: { left: 400, top: -602, right: 726, bottom: -530 },
    scrollOwner: owner, scrollChain: [],
  });
  assert.equal(above.ticked, true);
  assert.ok(wheels.at(-1).deltaY < 0 && wheels.at(-1).deltaY >= -400);
  assert.ok(wheels.at(-1).x >= 0 && wheels.at(-1).x <= 1200 && wheels.at(-1).y >= 0 && wheels.at(-1).y <= 800);
  const below = await wheelTickTowardInView(driver, {
    found: true, inViewport: false, y: 1033, innerHeight: 800,
    rect: { left: 400, top: 1000, right: 726, bottom: 1066 },
    scrollOwner: owner, scrollChain: [],
  });
  assert.equal(below.ticked, true);
  assert.ok(wheels.at(-1).deltaY > 0 && wheels.at(-1).deltaY <= 400);
  const noWheel = {};
  const refused = await wheelTickTowardInView(noWheel, { inViewport: false, y: -1, innerHeight: 800, scrollOwner: owner });
  assert.equal(refused.ticked, false);
  assert.equal(refused.reason, "no-wheel-seam");
});
test("wheelTickTowardInView: zero-height clip ancestor (dock expand in motion) is not a scroll-boundary verdict", async () => {
  const wheels = [];
  const driver = { async realWheel(x, y, deltaY) { wheels.push({ x, y, deltaY }); } };
  // Measured live geometry: dock list (contain, scrollable) under a
  // dock-clip ancestor still at height 0 right after the expand
  // toggle; target visibleRect is null through the clip, not through
  // a scroll boundary. The tick must defer (no-scrollable-ancestor,
  // settle keeps measuring) instead of reporting the outer shell's
  // overscroll boundary and failing the open on the first poll.
  const list = {
    cls: "subagent-dock-list",
    rect: { left: 300, top: 412, right: 815, bottom: 652 },
    visibleRect: null,
    canScrollUp: false, canScrollDown: true, overscrollContain: true,
    scrollTop: 0, clientHeight: 240, scrollHeight: 503,
  };
  const clip = {
    cls: "subagent-dock-clip",
    rect: { left: 300, top: 412, right: 815, bottom: 412 },
    visibleRect: null,
    canScrollUp: false, canScrollDown: true, overscrollContain: false,
    scrollTop: 0, clientHeight: 0, scrollHeight: 240,
  };
  const shell = {
    cls: "app-shell",
    rect: { left: 0, top: -248, right: 1200, bottom: 552 },
    visibleRect: { left: 0, top: 0, right: 1200, bottom: 552 },
    canScrollUp: false, canScrollDown: false, overscrollContain: true,
    scrollTop: 0, clientHeight: 800, scrollHeight: 800,
  };
  const r = await wheelTickTowardInView(driver, {
    found: true, inViewport: false, hitOk: false, y: 442,
    rect: { left: 310, top: 424, right: 805, bottom: 460 },
    scrollOwner: list, scrollChain: [list, clip, shell],
  });
  assert.equal(r.ticked, false);
  assert.equal(r.reason, "no-scrollable-ancestor");
  assert.equal(wheels.length, 0);
});

// Fake driver for openSubagentTabByTitle's task-card branch: the first
// settle poll reports the card above the viewport (follow-bottom pin);
// after a real wheel tick the settle poll reports it in view and stable.
function taskCardDriver({ pressDisabled = false } = {}) {
  const wheels = [];
  const clicks = [];
  const owner = {
    cls: "thread-scroll",
    rect: { left: 0, top: 0, right: 1200, bottom: 800 },
    visibleRect: { left: 0, top: 0, right: 1200, bottom: 800 },
    canScrollUp: true, canScrollDown: true, overscrollContain: false,
  };
  const inViewInfo = {
    found: true, inViewport: true, fullyVisible: true, hitOk: true, x: 563, y: 233, w: 477, h: 73,
    pressDisabled, disabled: pressDisabled, innerWidth: 1200, innerHeight: 800,
    rect: { left: 325, top: 197, right: 802, bottom: 270 },
    visibleRect: { left: 325, top: 197, right: 802, bottom: 270 },
    scrollOwner: owner, scrollChain: [owner],
    identity: { messageId: "hv-task-1", taskCard: true, panelOpen: false, dockRowMain: false, dockRowPresent: false },
  };
  return {
    wheels, clicks,
    async evaluate(script) {
      const s = String(script);
      if (s.includes("addEventListener")) return true;
      if (s.includes("removeEventListener")) return { removed: true, remaining: false };
      if (s.includes("expectedMessageId =")) return true;
      if (s.includes("rec.events.slice")) return { token: "t", armed: true, boundMessageId: "hv-task-1", events: [], seenEventCount: 0, storedEventCount: 0, droppedOverCapacity: 0, droppedExpired: 0, droppedUnarmed: 0 };
      if (s.includes("is-panel-open[data-message-id]")) return { panelOpenMessageId: null, panelOpenPresent: false, activeTabLabel: null, activeTabId: null };
      if (s.includes(".subagent-task-card")) {
        // No-scroll measurement only sees the card in view after a
        // real wheel tick released follow (mirrors the live DOM).
        if (s.includes("__orgNoScroll = true")) {
          return wheels.length > 0 ? inViewInfo : { ...inViewInfo, inViewport: false, fullyVisible: false, visibleRect: null, y: -566, rect: { left: 325, top: -602, right: 802, bottom: -530 } };
        }
        return inViewInfo;
      }
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, x: 563, y: 233 };
      if (s.includes("Boolean(Array.from")) return false; // no dock row -> task-card branch
      return null;
    },
    async realWheel(x, y, deltaY) { wheels.push({ x, y, deltaY }); },
    async realClick(x, y) { clicks.push({ x, y }); },
  };
}

test("openSubagentTabByTitle: settle phase wheel-releases follow, then real-clicks the in-view card", async () => {
  const driver = taskCardDriver();
  await openSubagentTabByTitle(driver, "Heavy worker 1", { clickDiagnostic: true, clickDiagnosticPostWaitMs: 0 });
  assert.ok(driver.wheels.length >= 1, "expected at least one settle wheel tick");
  assert.ok(driver.wheels[0].deltaY < 0, "card above viewport must wheel up");
  assert.equal(driver.clicks.length, 1);
  assert.deepEqual(driver.clicks[0], { x: 563, y: 233 });
});

test("openSubagentTabByTitle: press-disabled card fails closed before pointer delivery", async () => {
  const driver = taskCardDriver({ pressDisabled: true });
  await assert.rejects(
    () => openSubagentTabByTitle(driver, "Heavy worker 1", { clickDiagnostic: true, clickDiagnosticPostWaitMs: 0 }),
    /press-disabled/,
  );
  assert.equal(driver.clicks.length, 0);
});

// ---------------------------------------------------------------------------
// Same-title segment selection (live-measured dispatch relation): the root
// dispatches one logical worker with fresh call ids per attempt
// (hv-task-11, then hv-task-11-2 after a capacity rejection). Both cards
// carry the same title text in transcript (dispatch) order; the rejected
// segment stays data-outcome="failed" with its button disabled (the product
// cannot open it: no delegation was ever created), while the successful
// retry segment is openable. Title-only first-match selection clicks the
// rejected card and records a misleading seen-0. The selector must follow
// the dispatch relation: the latest openable segment for the title; when
// only the rejected segment exists it stays the target and fails closed
// press-disabled (never skipped, never force-clicked).
// These tests execute the helper's real page-side resolver expression in a
// vm over a lite DOM, so the selection logic itself is under test.
// ---------------------------------------------------------------------------

function segmentCardDom(segments) {
  const rows = [];
  const buttons = [];
  for (const seg of segments) {
    const btn = {
      tagName: "BUTTON",
      disabled: seg.pressDisabled === true,
      textContent: seg.title,
      classList: { contains: (c) => c === "subagent-task-card" },
      getAttribute: (a) => (a === "class" ? "subagent-task-card" : null),
      getBoundingClientRect: () => ({ left: seg.x - 100, top: seg.y - 20, width: 200, height: 40, right: seg.x + 100, bottom: seg.y + 20 }),
      scrollIntoView: () => {},
      contains: (n) => n === btn,
      closest: (sel) => (sel === "button" ? btn : sel.includes(".subagent-task[") ? row : null),
      querySelector: () => null,
      parentElement: null,
    };
    const row = {
      textContent: `${seg.title} worker figures`,
      classList: { contains: () => false },
      getAttribute: (a) => (a === "data-message-id" ? seg.messageId : a === "data-outcome" ? seg.outcome : null),
      querySelector: (sel) => (sel === ".subagent-task-card" ? btn : null),
    };
    btn._center = { x: seg.x, y: seg.y };
    rows.push(row);
    buttons.push(btn);
  }
  const sandbox = {
    innerWidth: 1400,
    innerHeight: 900,
    getComputedStyle: () => ({ opacity: "1", visibility: "visible", pointerEvents: "auto", display: "block", scrollBehavior: "auto" }),
    document: {
      querySelectorAll: (sel) => (sel === ".subagent-task" ? rows : []),
      querySelector: () => null,
      elementFromPoint: (x, y) => buttons.find((b) => Math.abs(b._center.x - x) < 100 && Math.abs(b._center.y - y) < 20) ?? null,
      elementsFromPoint: (x, y) => {
        const hit = buttons.find((b) => Math.abs(b._center.x - x) < 100 && Math.abs(b._center.y - y) < 20);
        return hit ? [hit] : [];
      },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

function segmentDriver(segments) {
  const sandbox = segmentCardDom(segments);
  const clicks = [];
  const binds = [];
  let lastIdentity = null;
  return {
    clicks,
    binds,
    get lastIdentity() { return lastIdentity; },
    async evaluate(script) {
      const s = String(script);
      if (s.startsWith("Boolean(Array.from")) return false; // no dock row -> task-card branch
      if (s.includes("__orgInfo") && s.includes(".subagent-task-card")) {
        const info = vm.runInContext(s, sandbox);
        if (info?.identity) lastIdentity = info.identity;
        return info;
      }
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true };
      if (s.includes("addEventListener")) return true;
      if (s.includes("removeEventListener")) return { removed: true, remaining: false };
      if (s.includes("expectedMessageId =")) { binds.push(s); return true; }
      if (s.includes("rec.events.slice")) return { token: "t", armed: true, boundMessageId: lastIdentity?.messageId ?? null, events: [], seenEventCount: 0, storedEventCount: 0, droppedOverCapacity: 0, droppedExpired: 0, droppedUnarmed: 0 };
      if (s.includes("is-panel-open[data-message-id]")) return { panelOpenMessageId: null, panelOpenPresent: false, activeTabLabel: null, activeTabId: null };
      return null;
    },
    async realClick(x, y) { clicks.push({ x, y }); },
  };
}

const REJECTED_SEGMENT = { messageId: "hv-task-11", outcome: "failed", pressDisabled: true, x: 563, y: 233, title: "Heavy worker 11" };
const RETRY_SEGMENT = { messageId: "hv-task-11-2", outcome: "completed", pressDisabled: false, x: 563, y: 430, title: "Heavy worker 11" };

test("selection: rejected hv-task-11 stays failed/disabled; latest openable retry hv-task-11-2 is clicked by its actual identity", async () => {
  const driver = segmentDriver([REJECTED_SEGMENT, RETRY_SEGMENT]);
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 11", { observer: (e) => phases.push(e) });
  assert.deepEqual(driver.clicks, [{ x: 563, y: 430 }]);
  const stable = phases.find((p) => p.phase === "stable-ready");
  assert.equal(stable.identity.messageId, "hv-task-11-2");
  assert.equal(stable.disabled, false);
  assert.equal(stable.outcome, "completed");
});

test("selection: click diagnostic binds the actual retry segment identity, not the rejected one", async () => {
  const driver = segmentDriver([REJECTED_SEGMENT, RETRY_SEGMENT]);
  await openSubagentTabByTitle(driver, "Heavy worker 11", { clickDiagnostic: true, clickDiagnosticPostWaitMs: 0 });
  assert.deepEqual(driver.clicks, [{ x: 563, y: 430 }]);
  assert.equal(driver.binds.some((s) => s.includes('"hv-task-11-2"') && s.includes("expectedMessageId")), true);
  assert.equal(driver.binds.some((s) => s.includes('"hv-task-11"') && s.includes("expectedMessageId")), false);
});

test("selection: only the rejected segment exists -> press-disabled fail-closed, zero pointer delivery", async () => {
  const driver = segmentDriver([REJECTED_SEGMENT]);
  await assert.rejects(
    () => openSubagentTabByTitle(driver, "Heavy worker 11", { clickDiagnostic: true, clickDiagnosticPostWaitMs: 0 }),
    /press-disabled/,
  );
  assert.equal(driver.clicks.length, 0);
});

test("selection: latest dispatch wins along the transcript order (running retry over an earlier completed segment)", async () => {
  const stale = { messageId: "hv-task-11-2", outcome: "completed", pressDisabled: false, x: 563, y: 233, title: "Heavy worker 11" };
  const runningRetry = { messageId: "hv-task-11-4", outcome: "running", pressDisabled: false, x: 563, y: 430, title: "Heavy worker 11" };
  const driver = segmentDriver([REJECTED_SEGMENT, stale, runningRetry]);
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 11", { observer: (e) => phases.push(e) });
  assert.deepEqual(driver.clicks, [{ x: 563, y: 430 }]);
  assert.equal(phases.find((p) => p.phase === "stable-ready").identity.messageId, "hv-task-11-4");
});

test("runner: a FAIL verdict by normal return still saves failure artifacts (screenshot + DOM)", () => {
  const runner = read("scripts/e2e-heavy-session-product.mjs");
  assert.match(runner, /if \(result\.status === "FAIL" \|\| result\.status === "INCONCLUSIVE"\) \{[\s\S]{0,400}await saveFailureArtifacts/);
  assert.match(runner, /result\.artifacts = \{ \.\.\.\(result\.artifacts \?\? \{\}\), resultJson: outPath/);
});

test("selection: a failed segment never wins over a later openable dispatch, and a single normal card is unchanged", async () => {
  const driver = segmentDriver([{ messageId: "hv-task-3", outcome: "completed", pressDisabled: false, x: 400, y: 300, title: "Heavy worker 3" }]);
  await openSubagentTabByTitle(driver, "Heavy worker 3");
  assert.deepEqual(driver.clicks, [{ x: 400, y: 300 }]);
});

// ---------------------------------------------------------------------------
// Dock stable identity: title only finds the candidate row; from the first
// resolution the row's stable key (data-dock-row-key = delegation:<id> or
// call:<id>) pins the target. Row reorder / single-row reuse / a chain swap
// at identical coordinates must never deliver a pointer to, or credit a
// receipt/panel for, a different worker. Capture matchesStable for dock
// rows requires the event target row key to equal the bound key; an
// unbound dock expectation is indeterminate, never "any dock row".
// ---------------------------------------------------------------------------

const DOCK_W7 = { title: "Heavy worker 7", dockRowKey: "delegation:w7", x: 563, y: 233 };
const DOCK_W10 = { title: "Heavy worker 10", dockRowKey: "delegation:w10", x: 563, y: 233 };

function dockRowDom(rowsSpec) {
  const rows = [];
  const buttons = [];
  for (const seg of rowsSpec) {
    const btn = {
      tagName: "BUTTON",
      disabled: seg.pressDisabled === true,
      textContent: seg.title,
      classList: { contains: (c) => c === "subagent-dock-row-main" },
      getAttribute: (a) => (a === "class" ? "subagent-dock-row-main" : null),
      getBoundingClientRect: () => ({ left: seg.x - 100, top: seg.y - 20, width: 200, height: 40, right: seg.x + 100, bottom: seg.y + 20 }),
      scrollIntoView: () => {},
      contains: (n) => n === btn,
      closest: (sel) => (sel === "button" ? btn : sel.includes(".subagent-dock-row-main") ? btn : sel === ".subagent-dock-row" ? row : null),
      querySelector: () => null,
      parentElement: null,
    };
    const row = {
      textContent: `${seg.title} running`,
      classList: { contains: () => false },
      getAttribute: (a) => (a === "data-dock-row-key" ? seg.dockRowKey : null),
      querySelector: (sel) => (sel === ".subagent-dock-row-main" ? btn : null),
    };
    btn._center = { x: seg.x, y: seg.y };
    btn._row = row;
    rows.push(row);
    buttons.push(btn);
  }
  const sandbox = {
    innerWidth: 1400,
    innerHeight: 900,
    getComputedStyle: () => ({ opacity: "1", visibility: "visible", pointerEvents: "auto", display: "block", scrollBehavior: "auto" }),
    CSS: { escape: (s) => s },
    document: {
      querySelectorAll: (sel) => (sel === ".subagent-dock-row" ? rows : []),
      querySelector: () => null,
      elementFromPoint: (x, y) => buttons.find((b) => Math.abs(b._center.x - x) < 100 && Math.abs(b._center.y - y) < 20) ?? null,
      elementsFromPoint: (x, y) => {
        const hit = buttons.find((b) => Math.abs(b._center.x - x) < 100 && Math.abs(b._center.y - y) < 20);
        return hit ? [hit] : [];
      },
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  return { sandbox, rows, buttons };
}

function dockDriver(rowsSpec, { mutateAfterPolls = null } = {}) {
  const dom = dockRowDom(rowsSpec);
  const clicks = [];
  const binds = [];
  let lastIdentity = null;
  let infoPolls = 0;
  return {
    clicks,
    binds,
    get lastIdentity() { return lastIdentity; },
    async evaluate(script) {
      const s = String(script);
      if (s.startsWith("Boolean(Array.from")) return dom.rows.length > 0;
      if (s.includes("expectedMessageId =") && !s.includes("__orgInfo")) { binds.push(s); return true; }
      if (s.includes("__orgInfo") && s.includes('querySelectorAll(".subagent-dock-row")')) {
        infoPolls += 1;
        if (mutateAfterPolls && infoPolls > mutateAfterPolls.after) mutateAfterPolls.mutate(dom);
        const info = vm.runInContext(s, dom.sandbox);
        if (info?.identity) lastIdentity = info.identity;
        return info;
      }
      if (s.includes("addEventListener")) return true;
      if (s.includes("removeEventListener")) return { removed: true, remaining: false };
      if (s.includes("rec.events.slice")) return { token: "t", armed: true, boundMessageId: null, boundDockRowKey: lastIdentity?.dockRowKey ?? null, events: [], seenEventCount: 0, storedEventCount: 0, droppedOverCapacity: 0, droppedExpired: 0, droppedUnarmed: 0 };
      if (s.includes("is-panel-open[data-message-id]")) return { panelOpenMessageId: null, panelOpenPresent: false, activeTabLabel: null, activeTabId: null };
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true, ariaExpanded: "true" };
      return null;
    },
    async realClick(x, y) { clicks.push({ x, y }); },
    async realWheel() {},
  };
}

test("dock identity: adjacent worker7 binds delegation:w7 even beside worker10 at the same coordinates", async () => {
  const w10lower = { ...DOCK_W10, y: 430 };
  const driver = dockDriver([DOCK_W7, w10lower]);
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 7", { observer: (e) => phases.push(e) });
  assert.deepEqual(driver.clicks, [{ x: 563, y: 233 }]);
  const stable = phases.find((p) => p.phase === "stable-ready");
  assert.equal(stable.identity.dockRowKey, "delegation:w7");
  assert.equal(stable.identity.dockDelegationId, "w7");
});

test("dock identity: title-similar workers 1/10/11 bind by row key, not by first title-prefix row", async () => {
  const driver = dockDriver([
    { title: "Heavy worker 10", dockRowKey: "delegation:w10", x: 563, y: 200 },
    { title: "Heavy worker 11", dockRowKey: "delegation:w11", x: 563, y: 330 },
    { title: "Heavy worker 1", dockRowKey: "delegation:w1", x: 563, y: 460 },
  ]);
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 1", { observer: (e) => phases.push(e) });
  assert.deepEqual(driver.clicks, [{ x: 563, y: 460 }]);
  assert.equal(phases.find((p) => p.phase === "stable-ready").identity.dockRowKey, "delegation:w1");
});

test("dock identity: single row reused for another chain at same coordinates after first resolution never delivers a pointer to the wrong chain", async () => {
  const driver = dockDriver([{ ...DOCK_W7 }], {
    mutateAfterPolls: {
      after: 1,
      mutate: (dom) => {
        dom.rows[0].textContent = "Heavy worker 10 running";
        dom.rows[0].getAttribute = (a) => (a === "data-dock-row-key" ? "delegation:w10" : null);
      },
    },
  });
  await assert.rejects(
    () => openSubagentTabByTitle(driver, "Heavy worker 7", { clickDiagnosticPostWaitMs: 0 }),
    /never became clickable|no-scroll re-measure mismatch/,
  );
  assert.equal(driver.clicks.length, 0, "pointer must not be delivered once the pinned chain is gone");
});

test("dock identity: chain swap during bind is caught by final verify with zero pointer delivery", async () => {
  const driver = dockDriver([{ ...DOCK_W7 }], {
    mutateAfterPolls: {
      // Seeded stability completes at info poll 2 (settle poll 1 seeds,
      // poll 2 compares); the swap therefore takes effect at the verify
      // poll (3), exactly the bind-window flip this test claims to catch.
      after: 2,
      mutate: (dom) => {
        dom.rows[0].textContent = "Heavy worker 10 running";
        dom.rows[0].getAttribute = (a) => (a === "data-dock-row-key" ? "delegation:w10" : null);
      },
    },
  });
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 7", { observer: (e) => phases.push(e), clickDiagnostic: true, clickDiagnosticPostWaitMs: 0 }).catch(() => null);
  assert.equal(driver.clicks.length, 0);
  assert.ok(phases.some((p) => p.phase === "verify-mismatch"), "verify must record the identity swap explicitly");
});

test("dock capture: event at a different dock row key is other-target; bound row key is target", () => {
  const page = vmPage();
  const token = "__orgClickDiag_dock_1";
  page.run(clickDiagnosticInstallScript(token));
  page.run(clickDiagnosticBindScript(token, null, "delegation:w7"));
  page.dispatchDock("click", "delegation:w10");
  page.dispatchDock("click", "delegation:w7");
  const snap = page.run(clickDiagnosticReadScript(token));
  assert.equal(snap.boundDockRowKey, "delegation:w7");
  assert.equal(snap.events[0].dockRowKey, "delegation:w10");
  assert.equal(snap.events[0].matchesStable, false);
  assert.equal(snap.events[1].matchesStable, true);
  const stable = { messageId: null, dockRowKey: "delegation:w7", dockDelegationId: "w7", dockRowMain: true, dockRowPresent: true };
  assert.equal(assessClickDiagnostic({ stableIdentity: stable, events: [snap.events[0]], recordSnapshot: snap, installOk: true, readOk: true, bindOk: true }).receipt, "other-target");
  assert.equal(assessClickDiagnostic({ stableIdentity: stable, events: [snap.events[1]], recordSnapshot: snap, installOk: true, readOk: true, bindOk: true }).receipt, "target");
});

test("dock capture: any dock-row click without a bound key is indeterminate, never stable-by-default", () => {
  const page = vmPage();
  const token = "__orgClickDiag_dock_2";
  page.run(clickDiagnosticInstallScript(token));
  page.run(clickDiagnosticBindScript(token, null, null));
  page.dispatchDock("click", "delegation:w10");
  const snap = page.run(clickDiagnosticReadScript(token));
  assert.equal(snap.events[0].matchesStable, false);
  const stable = { messageId: null, dockRowKey: "delegation:w7", dockDelegationId: "w7", dockRowMain: true, dockRowPresent: true };
  const r = assessClickDiagnostic({ stableIdentity: stable, events: snap.events, recordSnapshot: snap, installOk: true, readOk: true, bindOk: true });
  assert.equal(r.evidenceCompleteness, "indeterminate");
  assert.equal(r.receipt, "indeterminate");
});

test("dock assess: panel effect binds by activeTabId delegation suffix, so a wrong worker panel stays other-panel", () => {
  const stable = { messageId: null, dockRowKey: "delegation:w7", dockDelegationId: "w7", dockRowMain: true, dockRowPresent: true };
  const wrongPanel = { panelOpenMessageId: "hv-task-10", activeTabLabel: "Heavy worker 10", activeTabId: "subagent:w10" };
  const rightPanel = { panelOpenMessageId: "hv-task-10", activeTabLabel: "Heavy worker 7", activeTabId: "subagent:w7" };
  assert.equal(assessClickDiagnostic({ stableIdentity: stable, events: [], post: wrongPanel }).visibleEffect, "other-panel");
  assert.equal(assessClickDiagnostic({ stableIdentity: stable, events: [], post: rightPanel }).visibleEffect, "target-panel-open");
});

test("dock diagnostic: withClickDiagnostic binds the stable dock row key before pointer", async () => {
  const driver = dockDriver([{ ...DOCK_W7 }, { ...DOCK_W10, y: 430 }]);
  await openSubagentTabByTitle(driver, "Heavy worker 7", { clickDiagnostic: true, clickDiagnosticPostWaitMs: 0 });
  assert.deepEqual(driver.clicks, [{ x: 563, y: 233 }]);
  assert.equal(driver.binds.some((s) => s.includes("delegation:w7") && s.includes("expectedDockRowKey")), true);
  assert.equal(driver.binds.some((s) => s.includes("delegation:w10")), false);
});

test("panel-ready: runner selects the timeout stamp from panelReady false, never from result truthiness", () => {
  const runner = read("scripts/e2e-heavy-session-product.mjs");
  assert.match(runner, /openResult\?\.panelReady === true \? "panel-ready" : "panel-ready-timeout"/);
  assert.doesNotMatch(runner, /openResult \? "panel-ready" : "panel-ready-timeout"/);
  assert.match(runner, /panelReady === false \? new Error\(`panel-ready-timeout:/);
  assert.match(runner, /if \(validationError\) throw validationError;/);
});

// ---------------------------------------------------------------------------
// Unified wheel navigation: the consumable scrollport is derived from the
// REAL target upward (never a hard-coded .thread-scroll). The clickable
// region is target rect ∩ viewport ∩ ancestor overflow clipping. Only a
// target outside its actual scrollport's visible rect gets real wheel
// ticks at a hit-testable point inside that scrollport; programmatic
// scrollIntoView is never the settle fallback (it re-engages transcript
// follow-bottom). Unknown/blocked navigation fails closed explicitly.
// Lite DOM runs the helper's real page-side resolver expression in a vm.
// ---------------------------------------------------------------------------

function navEl({ cls = "", tag = "DIV", rect, style = {}, scroll = null, attrs = {}, parent = null, text = "" }) {
  const classes = new Set(cls.split(/\s+/).filter(Boolean));
  const el = {
    tagName: tag,
    _rect: rect,
    _style: style,
    _parent: parent,
    _attrs: attrs,
    _classes: classes,
    textContent: text,
    disabled: false,
    scrollIntoViewCalls: 0,
    classList: { contains: (c) => classes.has(c) },
    getAttribute: (a) => (a === "class" ? cls : (a in attrs ? attrs[a] : null)),
    getBoundingClientRect: () => ({ left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom, width: rect.right - rect.left, height: rect.bottom - rect.top }),
    scrollIntoView: () => { el.scrollIntoViewCalls += 1; },
    contains: (n) => { for (let x = n; x; x = x._parent) if (x === el) return true; return false; },
    matches: (sel) => classes.has(sel.replace(/^\./, "")),
    closest: (sel) => { for (let x = el; x; x = x._parent) if (navMatches(x, sel)) return x; return null; },
    querySelector: () => el._main ?? null,
    parentElement: parent,
  };
  if (scroll) {
    el.scrollTop = scroll.top ?? 0;
    el.scrollLeft = scroll.left ?? 0;
    el.clientWidth = rect.right - rect.left;
    el.clientHeight = rect.bottom - rect.top;
    el.scrollWidth = scroll.width ?? el.clientWidth;
    el.scrollHeight = scroll.height ?? el.clientHeight;
  }
  return el;
}

function navMatches(el, sel) {
  if (sel === "button") return el.tagName === "BUTTON";
  if (sel.includes(".subagent-dock-row-main")) return el._classes.has("subagent-dock-row-main");
  if (sel === ".subagent-dock-row") return el._classes.has("subagent-dock-row");
  if (sel.includes(".subagent-task[")) return el._classes.has("subagent-task") && "data-message-id" in el._attrs;
  if (sel === ".agent-capability-row") return el._classes.has("agent-capability-row");
  return false;
}

function navPointVisible(el, x, y) {
  const r = el._rect;
  if (!(x >= r.left && x < r.right && y >= r.top && y < r.bottom)) return false;
  for (let p = el._parent; p; p = p._parent) {
    const ov = p._style.overflowY ?? p._style.overflowX;
    if (ov && ov !== "visible") {
      const pr = p._rect;
      if (!(x >= pr.left && x < pr.right && y >= pr.top && y < pr.bottom)) return false;
    }
  }
  return true;
}

function navSandbox({ rows = [], cards = [], hitEls = [] }) {
  const sandbox = {
    innerWidth: 1400,
    innerHeight: 900,
    CSS: { escape: (s) => s },
    getComputedStyle: (el) => ({ opacity: "1", visibility: "visible", pointerEvents: "auto", display: "block", scrollBehavior: "auto", ...(el?._style ?? {}) }),
    document: {
      querySelectorAll: (sel) => (sel === ".subagent-dock-row" ? rows : sel === ".subagent-task" ? cards : []),
      querySelector: () => null,
      elementFromPoint: (x, y) => hitEls.find((el) => navPointVisible(el, x, y)) ?? null,
      elementsFromPoint: (x, y) => hitEls.filter((el) => navPointVisible(el, x, y)),
    },
  };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  return sandbox;
}

function navDriver(sandbox, { onWheel = null, beforeInfo = null } = {}) {
  const clicks = [];
  const wheels = [];
  const infos = [];
  const binds = [];
  return {
    clicks, wheels, infos, binds,
    async evaluate(script) {
      const s = String(script);
      if (s.startsWith("Boolean(Array.from")) {
        const rows = vm.runInContext(`document.querySelectorAll(".subagent-dock-row")`, sandbox);
        return rows.length > 0;
      }
      if (s.includes("expectedMessageId =") && !s.includes("__orgInfo")) { binds.push(s); return true; }
      if (s.includes("__orgInfo") && !s.includes("const el = __orgResolve(") && (s.includes('querySelectorAll(".subagent-dock-row")') || s.includes('querySelectorAll(".subagent-task")') || s.includes(".subagent-task-card\"") || s.includes(".subagent-dock-row-main"))) {
        beforeInfo?.();
        const info = vm.runInContext(s, sandbox);
        if (info) infos.push(info);
        return info;
      }
      if (s.includes("addEventListener")) return true;
      if (s.includes("removeEventListener")) return { removed: true, remaining: false };
      if (s.includes("rec.events.slice")) return { token: "t", armed: true, boundMessageId: null, boundDockRowKey: null, events: [], seenEventCount: 0, storedEventCount: 0, droppedOverCapacity: 0, droppedExpired: 0, droppedUnarmed: 0 };
      if (s.includes("is-panel-open[data-message-id]")) return { panelOpenMessageId: null, panelOpenPresent: false, activeTabLabel: null, activeTabId: null };
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true, ariaExpanded: "true" };
      return null;
    },
    async realWheel(x, y, deltaY) { wheels.push({ x, y, deltaY }); onWheel?.(x, y, deltaY); },
    async realClick(x, y) { clicks.push({ x, y }); },
  };
}

function applyFakeWheel(scrollport, contentEls, deltaY) {
  const maxTop = Math.max(0, scrollport.scrollHeight - scrollport.clientHeight);
  const before = scrollport.scrollTop;
  scrollport.scrollTop = Math.min(maxTop, Math.max(0, before + deltaY));
  const applied = scrollport.scrollTop - before;
  const seenRects = new Set();
  for (const el of contentEls) { if (!seenRects.has(el._rect)) { seenRects.add(el._rect); el._rect.top -= applied; el._rect.bottom -= applied; } }
  return applied;
}

function dockNavScene({ rowRect, listScrollTop = 0, listOverscroll = "auto", withOuter = false }) {
  const transcript = navEl({ cls: "thread-scroll", rect: { left: 0, top: 0, right: 1200, bottom: 900 }, style: { overflowX: "hidden", overflowY: "auto" }, scroll: { height: 5000, top: 0 }, text: "transcript" });
  const outer = withOuter
    ? navEl({ cls: "dock-outer-scroll", rect: { left: 850, top: 0, right: 1400, bottom: 400 }, style: { overflowX: "hidden", overflowY: "auto" }, scroll: { height: 2000, top: 500 } })
    : null;
  const list = navEl({ cls: "subagent-dock-list", rect: { left: 900, top: 100, right: 1350, bottom: 300 }, style: { overflowX: "hidden", overflowY: "auto", overscrollBehaviorY: listOverscroll }, scroll: { height: 1000, top: listScrollTop }, parent: outer });
  const row = navEl({ cls: "subagent-dock-row", rect: { ...rowRect }, attrs: { "data-dock-row-key": "delegation:w6", "data-depth": "1", "data-kind": "active" }, parent: list, text: "Heavy worker 6 running" });
  const btn = navEl({ cls: "subagent-dock-row-main", tag: "BUTTON", rect: row._rect, parent: row, text: "Heavy worker 6" });
  row._main = btn;
  const sandbox = navSandbox({ rows: [row], hitEls: [btn] });
  return { transcript, outer, list, row, btn, sandbox };
}

test("wheel nav: dock row inside viewport but clipped by dock list wheels the DOCK scrollport only", async () => {
  const scene = dockNavScene({ rowRect: { left: 900, top: 320, right: 1350, bottom: 359 } });
  const driver = navDriver(scene.sandbox, {
    onWheel: (x, y, d) => { applyFakeWheel(scene.list, [scene.row, scene.btn], d); },
  });
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 6", { observer: (e) => phases.push(e) });
  const first = driver.infos[0];
  assert.equal(first.inViewport, false, "clipped by dock list must not read as in-viewport");
  assert.equal(first.visibleRect, null);
  assert.match(first.scrollOwner.cls ?? "", /subagent-dock-list/);
  assert.equal(first.scrollOwner.canScrollDown, true);
  assert.equal(driver.wheels.length, 1);
  const w = driver.wheels[0];
  assert.ok(w.x >= 900 && w.x <= 1350 && w.y >= 100 && w.y <= 300, `wheel point (${w.x},${w.y}) must be inside the dock list, got ${JSON.stringify(w)}`);
  assert.ok(w.deltaY > 0 && w.deltaY <= 400, `distance-bounded step expected, got ${w.deltaY}`);
  assert.equal(scene.transcript.scrollTop, 0, "transcript must not be scrolled by dock navigation");
  assert.equal(scene.btn.scrollIntoViewCalls, 0, "settle must never program-scroll");
  assert.deepEqual(driver.clicks, [{ x: 1125, y: 279 }]);
  assert.equal(phases.find((p) => p.phase === "stable-ready").identity.dockRowKey, "delegation:w6");
});

test("wheel nav: main-chat task card wheels its thread scrollport, step bounded by distance", async () => {
  const thread = navEl({ cls: "thread-scroll", rect: { left: 0, top: 0, right: 1200, bottom: 900 }, style: { overflowX: "hidden", overflowY: "auto" }, scroll: { height: 5000, top: 1000 } });
  const cardRow = navEl({ cls: "subagent-task", rect: { left: 300, top: -160, right: 900, bottom: -80 }, attrs: { "data-message-id": "hv-task-1", "data-outcome": "completed" }, parent: thread, text: "Heavy worker 1" });
  const btn = navEl({ cls: "subagent-task-card", tag: "BUTTON", rect: cardRow._rect, parent: cardRow, text: "Heavy worker 1" });
  cardRow._main = btn;
  cardRow.querySelector = (sel) => (sel === ".subagent-task-card" ? btn : null);
  const sandbox = navSandbox({ cards: [cardRow], hitEls: [btn] });
  const driver = navDriver(sandbox, { onWheel: (x, y, d) => { applyFakeWheel(thread, [cardRow, btn], d); } });
  await openSubagentTabByTitle(driver, "Heavy worker 1");
  const first = driver.infos[0];
  assert.equal(first.inViewport, false);
  assert.match(first.scrollOwner.cls ?? "", /thread-scroll/);
  assert.equal(driver.wheels.length, 1);
  const w = driver.wheels[0];
  assert.ok(w.x >= 0 && w.x <= 1200 && w.y >= 0 && w.y <= 900, `wheel point must be inside thread scrollport, got ${JSON.stringify(w)}`);
  assert.ok(w.deltaY < 0 && w.deltaY >= -400, `bounded upward step expected, got ${w.deltaY}`);
  assert.equal(btn.scrollIntoViewCalls, 0);
  assert.equal(driver.clicks.length, 1);
});

test("wheel nav: overscroll-contain boundary fails closed explicitly, zero wheels, no 30s silent wait", async () => {
  const scene = dockNavScene({ rowRect: { left: 900, top: 40, right: 1350, bottom: 79 }, listOverscroll: "contain" });
  const driver = navDriver(scene.sandbox, { onWheel: (x, y, d) => { applyFakeWheel(scene.list, [scene.row, scene.btn], d); } });
  const t0 = Date.now();
  await assert.rejects(() => openSubagentTabByTitle(driver, "Heavy worker 6"), /wheel navigation blocked.*contain|overscroll/i);
  assert.ok(Date.now() - t0 < 10_000, "blocked navigation must fail fast with its reason, not time out silently");
  assert.equal(driver.wheels.length, 0);
  assert.equal(driver.clicks.length, 0);
});

test("wheel nav: at inner boundary without contain, wheel chains to the outer consumable scrollport", async () => {
  // Reachable chaining geometry: the row sits inside the dock list's
  // own rect but below the OUTER scrollport's fold, and the inner list
  // is already at its bottom boundary toward the target. Only the
  // outer ancestor can consume; its wheel moves list+row together
  // into the outer visible region. (A row clipped by the inner list
  // while the inner is at its boundary can never be reached by outer
  // scrolling — their relative geometry is invariant — so the binding
  // clip here is the outer fold, as in a dock panel taller than its
  // container.)
  const outer = navEl({ cls: "dock-outer-scroll", rect: { left: 850, top: 0, right: 1400, bottom: 300 }, style: { overflowX: "hidden", overflowY: "auto" }, scroll: { height: 2000, top: 100 } });
  const list = navEl({ cls: "subagent-dock-list", rect: { left: 900, top: 100, right: 1350, bottom: 500 }, style: { overflowX: "hidden", overflowY: "auto", overscrollBehaviorY: "auto" }, scroll: { height: 1000, top: 600 }, parent: outer });
  const row = navEl({ cls: "subagent-dock-row", rect: { left: 900, top: 360, right: 1350, bottom: 399 }, attrs: { "data-dock-row-key": "delegation:w6", "data-depth": "1", "data-kind": "active" }, parent: list, text: "Heavy worker 6 running" });
  const btn = navEl({ cls: "subagent-dock-row-main", tag: "BUTTON", rect: row._rect, parent: row, text: "Heavy worker 6" });
  row._main = btn;
  const sandbox = navSandbox({ rows: [row], hitEls: [btn] });
  const driver = navDriver(sandbox, {
    onWheel: (x, y, d) => {
      if (x >= list._rect.left && x <= list._rect.right && y >= list._rect.top && y <= list._rect.bottom) {
        const applied = applyFakeWheel(list, [row, btn], d);
        const rest = d - applied;
        if (rest !== 0) applyFakeWheel(outer, [list, row, btn], rest);
      } else {
        applyFakeWheel(outer, [list, row, btn], d);
      }
    },
  });
  await openSubagentTabByTitle(driver, "Heavy worker 6");
  assert.ok(driver.wheels.length >= 1);
  const w = driver.wheels[0];
  assert.ok(w.y >= 0 && w.y <= 300, `wheel point must be inside the outer scrollport visible rect, got ${JSON.stringify(w)}`);
  assert.ok(w.deltaY > 0, `chained outer wheel toward the below-fold row expected, got ${w.deltaY}`);
  assert.equal(driver.clicks.length, 1, "outer wheel must bring the clipped dock row into view");
});

test("wheel nav: fully visible target never scrolls (no wheel, no program scroll)", async () => {
  const scene = dockNavScene({ rowRect: { left: 900, top: 120, right: 1350, bottom: 159 } });
  scene.list.scrollHeight = scene.list.clientHeight;
  const driver = navDriver(scene.sandbox, { onWheel: (x, y, d) => { applyFakeWheel(scene.list, [scene.row, scene.btn], d); } });
  await openSubagentTabByTitle(driver, "Heavy worker 6");
  assert.equal(driver.infos[0].inViewport, true);
  assert.equal(driver.infos[0].fullyVisible, true);
  assert.equal(driver.wheels.length, 0);
  assert.equal(scene.btn.scrollIntoViewCalls, 0);
  assert.deepEqual(driver.clicks, [{ x: 1125, y: 139 }]);
});

test("wheel nav: target mounts later in view — settle polls no-scroll only, never scrollIntoView", async () => {
  const scene = dockNavScene({ rowRect: { left: 900, top: 120, right: 1350, bottom: 159 } });
  scene.list.scrollHeight = scene.list.clientHeight;
  let polls = 0;
  const driver = navDriver(scene.sandbox, {
    beforeInfo: () => {
      polls += 1;
      if (polls <= 2) { scene.row._rect.top = -500; scene.row._rect.bottom = -461; }
      else { scene.row._rect.top = 120; scene.row._rect.bottom = 159; }
    },
  });
  await openSubagentTabByTitle(driver, "Heavy worker 6");
  assert.equal(scene.btn.scrollIntoViewCalls, 0, "missing/out-of-view target must not trigger programmatic scroll");
  assert.equal(driver.wheels.length, 0, "in-view mount needs no wheel");
  assert.deepEqual(driver.clicks, [{ x: 1125, y: 139 }]);
});
test("dock pin: pinned row replaced by a new generation (next turn) re-resolves by title and binds the new key", async () => {
  const scene = dockNavScene({ rowRect: { left: 900, top: 120, right: 1350, bottom: 159 } });
  scene.list.scrollHeight = scene.list.clientHeight;
  const driver = navDriver(scene.sandbox);
  const phases1 = [];
  await openSubagentTabByTitle(driver, "Heavy worker 6", { observer: (e) => phases1.push(e) });
  assert.equal(phases1.find((p) => p.phase === "stable-ready").identity.dockRowKey, "delegation:w6");
  assert.deepEqual(driver.clicks, [{ x: 1125, y: 139 }]);
  // Next turn: the pinned generation's row is gone; a same-title row
  // with a NEW delegation key is the current execution. The stale pin
  // must not strand resolution on a row that no longer exists.
  scene.row._attrs["data-dock-row-key"] = "delegation:w6-gen2";
  const phases2 = [];
  await openSubagentTabByTitle(driver, "Heavy worker 6", { observer: (e) => phases2.push(e) });
  assert.equal(phases2.find((p) => p.phase === "stable-ready").identity.dockRowKey, "delegation:w6-gen2");
  assert.deepEqual(driver.clicks, [{ x: 1125, y: 139 }, { x: 1125, y: 139 }]);
});

test("wheelTickTowardInView: edge-clipped sliver (inViewport but center outside clip) still ticks", async () => {
  const wheels = [];
  const driver = { async realWheel(x, y, deltaY) { wheels.push({ x, y, deltaY }); } };
  // Settings row clipped at the top of its scrollport: 3px sliver visible
  // (inViewport=true, fullyVisible=false) but the center at y=18 sits above
  // the owner top (25), so hitOk can never become true without navigation.
  const clipped = await wheelTickTowardInView(driver, {
    found: true, inViewport: true, fullyVisible: false, hitOk: false,
    x: 1071, y: 18, innerWidth: 1200, innerHeight: 800,
    rect: { left: 1055, top: 8, right: 1087, bottom: 28 },
    visibleRect: { left: 1055, top: 25, right: 1087, bottom: 28 },
    scrollOwner: {
      cls: "settings-content",
      rect: { left: 293, top: 25, right: 1159, bottom: 775 },
      visibleRect: { left: 293, top: 25, right: 1159, bottom: 775 },
      canScrollUp: true, canScrollDown: true, overscrollContain: false,
    },
    scrollChain: [],
  });
  assert.equal(clipped.ticked, true);
  assert.equal(clipped.reason, "wheel");
  assert.ok(wheels.at(-1).deltaY < 0, "wheels up toward the clipped top edge");
  // Fully visible geometrically but occluded (hitOk=false, e.g. center
  // under the topbar overlay strip — measured live on the preserved
  // profile) still needs navigation: wheel away from the nearest
  // owner edge in a small tick. Center y=300 is in the owner's upper
  // half (25..775), so it must wheel up.
  const occludedTop = await wheelTickTowardInView(driver, {
    found: true, inViewport: true, fullyVisible: true, hitOk: false,
    x: 400, y: 300, innerWidth: 1200, innerHeight: 800,
    rect: { left: 380, top: 287, right: 420, bottom: 313 },
    visibleRect: { left: 380, top: 287, right: 420, bottom: 313 },
    scrollOwner: {
      cls: "thread-scroll",
      rect: { left: 293, top: 25, right: 1159, bottom: 775 },
      visibleRect: { left: 293, top: 25, right: 1159, bottom: 775 },
      canScrollUp: true, canScrollDown: true, overscrollContain: false,
    },
    scrollChain: [],
  });
  assert.equal(occludedTop.ticked, true);
  assert.equal(occludedTop.reason, "wheel");
  assert.ok(wheels.at(-1).deltaY < 0, "occluded upper-half center wheels up, out from under the top strip");
  assert.ok(Math.abs(wheels.at(-1).deltaY) <= 20, "occluded tick is a small nudging step, not a full jump");
  // Same occlusion in the owner's lower half (composer strip) wheels down.
  const occludedBottom = await wheelTickTowardInView(driver, {
    found: true, inViewport: true, fullyVisible: true, hitOk: false,
    x: 400, y: 700, innerWidth: 1200, innerHeight: 800,
    rect: { left: 380, top: 687, right: 420, bottom: 713 },
    visibleRect: { left: 380, top: 687, right: 420, bottom: 713 },
    scrollOwner: {
      cls: "thread-scroll",
      rect: { left: 293, top: 25, right: 1159, bottom: 775 },
      visibleRect: { left: 293, top: 25, right: 1159, bottom: 775 },
      canScrollUp: true, canScrollDown: true, overscrollContain: false,
    },
    scrollChain: [],
  });
  assert.equal(occludedBottom.ticked, true);
  assert.ok(wheels.at(-1).deltaY > 0, "occluded lower-half center wheels down, out from under the bottom strip");
});

test("wheel nav: direct tick on an already-visible info is a no-op", async () => {
  const wheels = [];
  const driver = { async realWheel(x, y, deltaY) { wheels.push({ x, y, deltaY }); } };
  const info = {
    found: true, inViewport: true, fullyVisible: true, x: 563, y: 233, innerWidth: 1400, innerHeight: 900,
    rect: { left: 400, top: 200, right: 726, bottom: 266 }, visibleRect: { left: 400, top: 200, right: 726, bottom: 266 },
    scrollOwner: { cls: "thread-scroll", rect: { left: 0, top: 0, right: 1200, bottom: 900 }, visibleRect: { left: 0, top: 0, right: 1200, bottom: 900 }, canScrollUp: true, canScrollDown: true, overscrollContain: false },
  };
  const r = await wheelTickTowardInView(driver, info);
  assert.equal(r.ticked, false);
  assert.equal(wheels.length, 0);
});

test("wheel nav: above-fold history card wheels inside the host inset, never at its overlay-covered edge (real resolver)", async () => {
  // StageE terminal shape, measured on the preserved profile: the w1
  // card sits at top -602 while its scrollport (thread-scroll) spans
  // the full window height. Clamping the wheel point to the host edge
  // dispatched at y=1, under the conversation topbar overlay, and the
  // thread never scrolled (308 dead ticks). The wheel point must land
  // in the host's inner region over the target's own column.
  const thread = navEl({ cls: "thread-scroll", rect: { left: 275, top: 0, right: 840, bottom: 800 }, style: { overflowX: "hidden", overflowY: "auto" }, scroll: { height: 5496, top: 4696 } });
  const body = navEl({ cls: "turn-process-body", rect: { left: 299, top: -602, right: 802, bottom: 455 }, parent: thread });
  const cardRow = navEl({ cls: "subagent-task", rect: { left: 317, top: -602, right: 794, bottom: -529 }, attrs: { "data-message-id": "hv-task-1", "data-outcome": "completed" }, parent: body, text: "Heavy worker 1" });
  const btn = navEl({ cls: "subagent-task-card", tag: "BUTTON", rect: cardRow._rect, parent: cardRow, text: "Heavy worker 1" });
  cardRow._main = btn;
  cardRow.querySelector = (sel) => (sel === ".subagent-task-card" ? btn : null);
  const sandbox = navSandbox({ cards: [cardRow], hitEls: [btn] });
  const driver = navDriver(sandbox, { onWheel: (x, y, d) => { applyFakeWheel(thread, [body, cardRow, btn], d); } });
  await openSubagentTabByTitle(driver, "Heavy worker 1");
  const first = driver.infos[0];
  assert.equal(first.inViewport, false);
  assert.match(first.scrollOwner.cls ?? "", /thread-scroll/);
  assert.equal(first.scrollOwner.canScrollUp, true);
  assert.ok(driver.wheels.length >= 1);
  const w = driver.wheels[0];
  assert.ok(w.y >= 200 && w.y <= 600, `wheel point y=${w.y} must be inside the host inset (topbar covers the top edge), got ${JSON.stringify(w)}`);
  assert.ok(w.x >= 475 && w.x <= 640, `wheel point must stay over the thread column, got ${JSON.stringify(w)}`);
  assert.ok(w.deltaY < 0 && w.deltaY >= -400);
  assert.equal(btn.scrollIntoViewCalls, 0);
  assert.equal(driver.clicks.length, 1, "inset wheeling must bring the history card into a hittable stable rect");
});

test("press point: card center covered by the fixed 32px jump button clicks a hittable in-card point instead (real resolver)", async () => {
  // StageG shape, measured live: hv-task-11-2 center (563,637) hit-tests
  // the target at final verify, then the jump-to-latest button mounts
  // over that exact center ~12ms later and swallows the press. The card
  // is one whole button: any hittable point inside it activates it, so
  // the press point must move off the covered center — never force-click
  // through the overlay, never widen the ±2px verify tolerance.
  const thread = navEl({ cls: "thread-scroll", rect: { left: 275, top: 0, right: 840, bottom: 800 }, style: { overflowX: "hidden", overflowY: "auto" }, scroll: { height: 5000, top: 1000 } });
  const cardRow = navEl({ cls: "subagent-task", rect: { left: 317, top: 600, right: 794, bottom: 680 }, attrs: { "data-message-id": "hv-task-11-2", "data-outcome": "completed" }, parent: thread, text: "Heavy worker 11" });
  const btn = navEl({ cls: "subagent-task-card", tag: "BUTTON", rect: cardRow._rect, parent: cardRow, text: "Heavy worker 11" });
  cardRow._main = btn;
  cardRow.querySelector = (sel) => (sel === ".subagent-task-card" ? btn : null);
  const jump = navEl({ cls: "jump-latest-btn", tag: "BUTTON", rect: { left: 539, top: 624, right: 571, bottom: 656 } });
  const sandbox = navSandbox({ cards: [cardRow], hitEls: [jump, btn] });
  const driver = navDriver(sandbox);
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 11", { observer: (e) => phases.push(e) });
  assert.equal(driver.clicks.length, 1, "exactly one real press");
  const click = driver.clicks[0];
  assert.ok(click.x >= 317 && click.x < 794 && click.y >= 600 && click.y < 680, `press must land inside the card, got ${JSON.stringify(click)}`);
  assert.ok(!(click.x >= 539 && click.x < 571 && click.y >= 624 && click.y < 656), `press must not land on the covering jump button, got ${JSON.stringify(click)} infos=${JSON.stringify(driver.infos.map((i) => [i.x, i.y, i.hitOk]))}`);
  assert.ok(!(click.x === 555 && click.y === 640), "covered center must be abandoned, not force-clicked");
  const stable = phases.find((p) => p.phase === "stable-ready");
  assert.equal(stable.identity.messageId, "hv-task-11-2");
  assert.deepEqual([stable.rect.x, stable.rect.y], [click.x, click.y], "stable/verify/pointer consume the same chosen point");
  assert.equal(driver.wheels.length, 0, "an in-card hittable point needs no wheel navigation");
});

test("press point: uncovered card keeps the exact center point (center-first path unchanged)", async () => {
  const thread = navEl({ cls: "thread-scroll", rect: { left: 275, top: 0, right: 840, bottom: 800 }, style: { overflowX: "hidden", overflowY: "auto" }, scroll: { height: 5000, top: 1000 } });
  const cardRow = navEl({ cls: "subagent-task", rect: { left: 317, top: 600, right: 794, bottom: 680 }, attrs: { "data-message-id": "hv-task-11-2", "data-outcome": "completed" }, parent: thread, text: "Heavy worker 11" });
  const btn = navEl({ cls: "subagent-task-card", tag: "BUTTON", rect: cardRow._rect, parent: cardRow, text: "Heavy worker 11" });
  cardRow._main = btn;
  cardRow.querySelector = (sel) => (sel === ".subagent-task-card" ? btn : null);
  const sandbox = navSandbox({ cards: [cardRow], hitEls: [btn] });
  const driver = navDriver(sandbox);
  await openSubagentTabByTitle(driver, "Heavy worker 11");
  assert.deepEqual(driver.clicks, [{ x: 555, y: 640 }], "uncovered target keeps the exact rect center, as portaled menus do");
});

test("press point: card fully covered by an overlay delivers no pointer and fails closed", async () => {
  const thread = navEl({ cls: "thread-scroll", rect: { left: 275, top: 0, right: 840, bottom: 800 }, style: { overflowX: "hidden", overflowY: "auto" }, scroll: { height: 5000, top: 1000 } });
  const cardRow = navEl({ cls: "subagent-task", rect: { left: 317, top: 600, right: 794, bottom: 680 }, attrs: { "data-message-id": "hv-task-11-2", "data-outcome": "completed" }, parent: thread, text: "Heavy worker 11" });
  const btn = navEl({ cls: "subagent-task-card", tag: "BUTTON", rect: cardRow._rect, parent: cardRow, text: "Heavy worker 11" });
  cardRow._main = btn;
  cardRow.querySelector = (sel) => (sel === ".subagent-task-card" ? btn : null);
  const cover = navEl({ cls: "jump-latest-btn", tag: "BUTTON", rect: { left: 317, top: 600, right: 794, bottom: 680 } });
  const sandbox = navSandbox({ cards: [cardRow], hitEls: [cover, btn] });
  const driver = navDriver(sandbox);
  await assert.rejects(() => openSubagentTabByTitle(driver, "Heavy worker 11"), /never became clickable/);
  assert.equal(driver.clicks.length, 0, "no hittable point inside the card means no pointer, never force/index click");
});

test("wheel nav: card that enters view then drifts above the fold during stability is wheeled back and clicked at its stable identity (follow re-pin, real resolver)", async () => {
  // Standard2 pre-ops shape: the card settles in view (settle-done), then
  // follow-bottom re-pinning walks it upward through every poll
  // (407 -> 330 -> 253 -> 176 -> 47 -> -566) while the stability phase
  // only measures. The same canonical wheel must re-engage there --
  // bounded by the existing deadline -- until the card holds still in
  // view, then exactly one real press at the stable identity.
  const thread = navEl({ cls: "thread-scroll", rect: { left: 275, top: 0, right: 840, bottom: 800 }, style: { overflowX: "hidden", overflowY: "auto" }, scroll: { height: 5496, top: 4696 } });
  const cardRow = navEl({ cls: "subagent-task", rect: { left: 317, top: 370, right: 794, bottom: 443 }, attrs: { "data-message-id": "hv-task-1", "data-outcome": "completed" }, parent: thread, text: "Heavy worker 1" });
  const btn = navEl({ cls: "subagent-task-card", tag: "BUTTON", rect: cardRow._rect, parent: cardRow, text: "Heavy worker 1" });
  cardRow._main = btn;
  cardRow.querySelector = (sel) => (sel === ".subagent-task-card" ? btn : null);
  const sandbox = navSandbox({ cards: [cardRow], hitEls: [btn] });
  let driftSteps = 0;
  const driver = navDriver(sandbox, {
    beforeInfo: () => {
      if (driftSteps < 6) { cardRow._rect.top -= 77; cardRow._rect.bottom -= 77; driftSteps += 1; }
    },
    onWheel: (x, y, d) => {
      applyFakeWheel(thread, [cardRow, btn], d);
      driftSteps = 6;
    },
  });
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 1", { observer: (e) => phases.push(e) });
  assert.ok(driver.wheels.length >= 1, `drifted-above-fold card must wheel back into view, got ${driver.wheels.length} wheel(s); infos=${JSON.stringify(driver.infos.map((i) => [i.x, i.y, i.inViewport, i.hitOk]))}`);
  const w = driver.wheels[0];
  assert.ok(w.y >= 200 && w.y <= 600, `wheel point must sit inside the host inset, got ${JSON.stringify(w)}`);
  assert.ok(w.deltaY < 0 && w.deltaY >= -400, `wheel toward the above-fold card must be a bounded upward step, got ${JSON.stringify(w)}`);
  assert.equal(btn.scrollIntoViewCalls, 0, "navigation stays real-wheel only, never programmatic scroll");
  assert.equal(driver.clicks.length, 1, "exactly one real press after the card holds still in view");
  const stable = phases.find((p) => p.phase === "stable-ready");
  assert.equal(stable.identity.messageId, "hv-task-1");
  assert.deepEqual([stable.rect.x, stable.rect.y], [driver.clicks[0].x, driver.clicks[0].y], "stable/verify/pointer consume the same point");
});

test("wheel nav: same task card walked fully offscreen at final verify re-acquires by real wheel and clicks once (real resolver)", async () => {
  // Heavy 22MB shape: hv-task-1 earns stability in view, then appended
  // cards walk it above the fold before the final verify read. The wheel
  // brings the SAME card back; a fresh two-sample pair and the final
  // ±2px/hit/in-viewport verify re-earn the press inside the original
  // deadline. Wheel point stays inside the host inset, never synthetic.
  const thread = navEl({ cls: "thread-scroll", rect: { left: 275, top: 0, right: 840, bottom: 800 }, style: { overflowX: "hidden", overflowY: "auto" }, scroll: { height: 5496, top: 4696 } });
  const cardRow = navEl({ cls: "subagent-task", rect: { left: 317, top: 63, right: 794, bottom: 136 }, attrs: { "data-message-id": "hv-task-1", "data-outcome": "completed" }, parent: thread, text: "Heavy worker 1" });
  const btn = navEl({ cls: "subagent-task-card", tag: "BUTTON", rect: cardRow._rect, parent: cardRow, text: "Heavy worker 1" });
  cardRow._main = btn;
  cardRow.querySelector = (sel) => (sel === ".subagent-task-card" ? btn : null);
  const sandbox = navSandbox({ cards: [cardRow], hitEls: [btn] });
  let infoCount = 0;
  const driver = navDriver(sandbox, {
    beforeInfo: () => {
      infoCount += 1;
      // Infos 1-2 earn stability in view (y=100); info 3 is the final
      // verify read, now fully above the fold (center y=-131).
      if (infoCount === 3) { cardRow._rect.top = -168; cardRow._rect.bottom = -95; }
    },
    onWheel: (x, y, d) => { applyFakeWheel(thread, [cardRow, btn], d); },
  });
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 1", { observer: (e) => phases.push(e) });
  assert.ok(driver.wheels.length >= 1, `fully offscreen same card must re-acquire by real wheel, got ${driver.wheels.length}`);
  const w = driver.wheels[0];
  assert.ok(w.y >= 200 && w.y <= 600, `wheel point must sit inside the host inset, got ${JSON.stringify(w)}`);
  assert.ok(w.deltaY < 0 && w.deltaY >= -400, `wheel toward the above-fold card must be a bounded upward step, got ${JSON.stringify(w)}`);
  assert.equal(btn.scrollIntoViewCalls, 0, "reacquisition stays real-wheel only, never programmatic scroll");
  assert.equal(driver.clicks.length, 1, "exactly one verified real press after reacquisition");
  const stable = phases.find((p) => p.phase === "stable-ready");
  assert.equal(stable.identity.messageId, "hv-task-1", "pinned stable identity is the clicked identity");
  assert.deepEqual([stable.rect.x, stable.rect.y], [driver.clicks[0].x, driver.clicks[0].y], "stable/verify/pointer consume the same point");
  assert.ok(phases.filter((p) => p.phase === "verify-mismatch").length >= 1, "the offscreen verify mismatch is recorded, not hidden");
  assert.ok(phases.some((p) => p.phase === "verify-ok"), "reacquired target re-earns the final verify before pointer");
});

test("wheel nav: denied (press-disabled) card above the fold still fails closed with zero pointer delivery (real resolver)", async () => {
  const thread = navEl({ cls: "thread-scroll", rect: { left: 275, top: 0, right: 840, bottom: 800 }, style: { overflowX: "hidden", overflowY: "auto" }, scroll: { height: 5000, top: 1000 } });
  const cardRow = navEl({ cls: "subagent-task", rect: { left: 317, top: -180, right: 794, bottom: -107 }, attrs: { "data-message-id": "hv-task-11", "data-outcome": "failed" }, parent: thread, text: "Heavy worker 11" });
  const btn = navEl({ cls: "subagent-task-card", tag: "BUTTON", rect: cardRow._rect, parent: cardRow, text: "Heavy worker 11" });
  btn.disabled = true;
  cardRow._main = btn;
  cardRow.querySelector = (sel) => (sel === ".subagent-task-card" ? btn : null);
  const sandbox = navSandbox({ cards: [cardRow], hitEls: [btn] });
  const driver = navDriver(sandbox, { onWheel: (x, y, d) => { applyFakeWheel(thread, [cardRow, btn], d); } });
  await assert.rejects(() => openSubagentTabByTitle(driver, "Heavy worker 11"), /press-disabled/);
  assert.equal(driver.clicks.length, 0, "denied target must never receive a pointer after navigation");
});

// ---- expandDock breakdown seam (dock branch): real sub-phase stamps ----
test("expandDock breakdown seam: collapsed dock emits staged phases and clicks the stable toggle exactly once", async () => {
  let expanded = false;
  const clicks = [];
  const headerInfo = (aria) => ({
    found: true, inViewport: true, hitOk: true, x: 40, y: 60, w: 200, h: 24,
    ariaExpanded: aria, pressDisabled: false, disabled: false,
    rect: { left: 40, top: 60, right: 240, bottom: 84 },
    identity: { dockRowMain: false, dockToggle: true },
  });
  const evalScripts = [];
  const driver = {
    async evaluate(script) {
      const s = String(script);
      evalScripts.push(s);
      if (s.includes("addEventListener")) return true;
      if (s.includes("removeEventListener")) return { removed: true, remaining: false };
      if (s.includes("expectedMessageId =")) return true;
      if (s.includes("rec.events.slice")) return { token: "t", armed: true, boundMessageId: null, events: [], seenEventCount: 0, storedEventCount: 0, droppedOverCapacity: 0, droppedExpired: 0, droppedUnarmed: 0 };
      if (s.includes("is-panel-open[data-message-id]")) return { panelOpenMessageId: null, panelOpenPresent: false, activeTabLabel: null, activeTabId: null };
      if (s.includes('{"testid":"subagent-dock-toggle"')) return headerInfo(expanded ? "true" : "false");
      if (s.includes('{"testid":"subagent-dock"')) return { found: true, inViewport: true, hitOk: true, x: 40, y: 60, w: 320, h: 200 };
      if (s.includes(".subagent-dock-row")) {
        if (s.includes("__orgInfo")) {
          return {
            found: true, inViewport: true, hitOk: true, x: 50, y: 100, w: 300, h: 32,
            pressDisabled: false, disabled: false,
            rect: { left: 50, top: 100, right: 350, bottom: 132 },
            identity: { dockRowMain: true, dockRowPresent: true, messageId: "hv-task-11" },
          };
        }
        return true; // dock-row presence probe at open start
      }
      if (s.includes("subagent-dock-toggle")) return headerInfo(expanded ? "true" : "false");
      if (s.includes("subagent-dock") || s.includes(".subagent-dock")) {
        return { found: true, inViewport: true, hitOk: true, x: 40, y: 60, w: 320, h: 200 };
      }
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, x: 40, y: 60 };
      return null;
    },
    async realClick(x, y) { clicks.push({ x, y }); expanded = true; },
  };
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 11", { observer: (e) => phases.push(e) });
  const expand = phases.filter((p) => p.phase.startsWith("expand-") || p.phase.startsWith("toggle-"));
  const names = expand.map((p) => p.phase);
  for (const expected of ["expand-start", "expand-dock-ready", "expand-header-resolved", "toggle-stable-ready", "toggle-click-call", "toggle-click-done", "expand-usable-ready", "expand-done"]) {
    assert.ok(names.includes(expected), `missing phase ${expected}; saw ${names.join(",")}`);
  }
  const header = phases.find((p) => p.phase === "expand-header-resolved");
  assert.equal(header.headerFound, true);
  assert.equal(header.ariaExpanded, "false");
  assert.equal(header.toggleNeeded, true);
  const stable = phases.find((p) => p.phase === "toggle-stable-ready");
  assert.equal(stable.sig, "40,60,200,24", "stable rect signature from the existing two-identical-rect gate, reused not re-polled");
  assert.deepEqual([stable.x, stable.y], [40, 60]);
  assert.equal(clicks.length, 2, "one real pointer delivery to the header toggle plus the dock-row open click");
  assert.deepEqual([clicks[0].x, clicks[0].y], [40, 60], "toggle click lands on the verified stable point");
  const usable = phases.find((p) => p.phase === "expand-usable-ready");
  assert.equal(usable.ariaExpanded, null, "no post-click re-read evaluate inside the timed path: post-click state stays unknown, never fabricated");
  assert.equal(usable.usableTabCount, null, "usableTabCount not queried after the click");
  assert.ok(!evalScripts.some((sc) => sc.includes("usableTabCount")), "expandDock must not add a post-click evaluate to the timed path");
  assert.equal(phases.find((p) => p.phase === "resolve-done")?.dockRow, true, "actual dock-row resolve answers true on the resolve-done stamp");
  const order = ["expand-start", "expand-dock-ready", "expand-header-resolved", "toggle-stable-ready", "toggle-click-call", "toggle-click-done", "expand-usable-ready", "expand-done"];
  const idx = order.map((n) => names.indexOf(n));
  assert.deepEqual(idx, [...idx].sort((a, b) => a - b), "phases emitted in causal order");
});

test("expandDock: header rect moving during toggle stabilization re-stabilizes before the real click (dynamic movement)", async () => {
  let expanded = false;
  // Movement is keyed to the expand-header-resolved PHASE, not to a global
  // evaluate count: the header resolve itself reports x=40, and every
  // stability sample after that stamp reports the moved x=70. The header
  // resolve seeds toggle stability, so the first comparing sample (x=70)
  // must mismatch the seed (x=40) and re-earn stability at the moved rect
  // before any pointer delivery. Extra evaluates anywhere else in the run
  // cannot shift the move point.
  let headerResolveStampSeen = false;
  const clicks = [];
  const headerInfo = (aria, x) => ({
    found: true, inViewport: true, hitOk: true, x, y: 60, w: 200, h: 24,
    ariaExpanded: aria, pressDisabled: false, disabled: false,
    rect: { left: x, top: 60, right: x + 200, bottom: 84 },
    identity: { dockRowMain: false, dockToggle: true },
  });
  const driver = {
    async evaluate(script) {
      const s = String(script);
      if (s.includes('{"testid":"subagent-dock-toggle"')) {
        if (!headerResolveStampSeen) return headerInfo(expanded ? "true" : "false", 40);
        return headerInfo(expanded ? "true" : "false", 70);
      }
      if (s.includes('{"testid":"subagent-dock"')) return { found: true, inViewport: true, hitOk: true, x: 40, y: 60, w: 320, h: 200 };
      if (s.includes(".subagent-dock-row")) {
        if (s.includes("__orgInfo")) {
          return {
            found: true, inViewport: true, hitOk: true, x: 50, y: 100, w: 300, h: 32,
            pressDisabled: false, disabled: false,
            rect: { left: 50, top: 100, right: 350, bottom: 132 },
            identity: { dockRowMain: true, dockRowPresent: true, messageId: "hv-task-11" },
          };
        }
        return true; // dock-row presence probe at open start
      }
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, x: 40, y: 60 };
      return null;
    },
    async realClick(x, y) { clicks.push({ x, y }); expanded = true; },
  };
  const phases = [];
  // The stamp is emitted synchronously after the header resolve returns, so
  // every toggle evaluate from here on is a stability sample.
  await openSubagentTabByTitle(driver, "Heavy worker 11", {
    observer: (e) => { phases.push(e); if (e.phase === "expand-header-resolved") headerResolveStampSeen = true; },
  });
  assert.equal(clicks.length, 2, "one real toggle click plus the dock-row open click");
  assert.deepEqual([clicks[0].x, clicks[0].y], [70, 60], "toggle click lands at the MOVED rect, never the stale pre-move point");
  const stable = phases.find((p) => p.phase === "toggle-stable-ready");
  assert.equal(stable.sig, "70,60,200,24", "stability is earned twice at the new rect");
  const headerResolved = phases.find((p) => p.phase === "expand-header-resolved");
  assert.ok(stable.atMs - headerResolved.atMs >= 40, "two 25ms stability intervals elapse between header resolve and toggle-stable-ready");
});

// Controlled-driver behavior for the open-by-title resolve stamp: the one
// dock-row evaluate answers true (dock path), false (task-card path), or
// throws (unknown: stamp stays null, routing falls back exactly as absent).
function openByTitleResolveDriver(mode) {
  const clicks = [];
  const driver = {
    clicks,
    resolveAttempts: 0,
    async evaluate(script) {
      const s = String(script);
      if (s.includes('querySelectorAll(".subagent-dock-row")') && s.includes("Boolean(") && !s.includes("__orgInfo")) {
        driver.resolveAttempts += 1;
        if (mode === "failure") throw new Error("cdp evaluate exploded");
        return mode === "present";
      }
      if (s.includes('querySelectorAll(".subagent-task")')) {
        return {
          found: true, inViewport: true, hitOk: true, x: 80, y: 120, w: 280, h: 36,
          ariaExpanded: null, pressDisabled: false, disabled: false,
          rect: { left: 80, top: 120, right: 360, bottom: 156 },
          identity: { messageId: "hv-task-11", taskCard: true, dockRowMain: false, dockRowPresent: false, dockRowKey: null, dockDelegationId: null },
        };
      }
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, hitOk: true, x: 40, y: 60, w: 200, h: 24 };
      return null;
    },
    async realClick(x, y) { clicks.push({ x, y }); },
  };
  return driver;
}

test("open-by-title resolve: evaluate failure stamps dockRow unknown (null) and falls back to the task card", async () => {
  const driver = openByTitleResolveDriver("failure");
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 11", { observer: (e) => phases.push(e) });
  assert.equal(driver.resolveAttempts, 1, "the throwing resolve branch actually ran (exactly one presence-probe attempt)");
  assert.equal(phases.find((p) => p.phase === "resolve-done")?.dockRow, null, "failed evaluate is unknown, never a measured absent (false)");
  const stable = phases.find((p) => p.phase === "stable-ready");
  assert.equal(stable.surface, "task-card-open:Heavy worker 11", "unknown routes to the task-card surface exactly as absent did");
  assert.deepEqual(driver.clicks, [{ x: 80, y: 120 }], "the one real pointer delivery lands on the stable task-card point");
});

test("open-by-title resolve: answered absent stamps dockRow false and falls back to the task card", async () => {
  const driver = openByTitleResolveDriver("absent");
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 11", { observer: (e) => phases.push(e) });
  assert.equal(phases.find((p) => p.phase === "resolve-done")?.dockRow, false, "an answered absent stays false, distinct from unknown");
  assert.equal(phases.find((p) => p.phase === "stable-ready")?.surface, "task-card-open:Heavy worker 11");
  assert.deepEqual(driver.clicks, [{ x: 80, y: 120 }]);
});

test("expandDock breakdown seam: already-expanded dock clicks no toggle and reports the skip reason", async () => {
  const clicks = [];
  const headerInfo = {
    found: true, inViewport: true, hitOk: true, x: 40, y: 60, w: 200, h: 24,
    ariaExpanded: "true", pressDisabled: false, disabled: false,
    rect: { left: 40, top: 60, right: 240, bottom: 84 },
    identity: { dockRowMain: false, dockToggle: true },
  };
  const driver = {
    async evaluate(script) {
      const s = String(script);
      if (s.includes("addEventListener")) return true;
      if (s.includes("removeEventListener")) return { removed: true, remaining: false };
      if (s.includes("expectedMessageId =")) return true;
      if (s.includes("rec.events.slice")) return { token: "t", armed: true, boundMessageId: null, events: [], seenEventCount: 0, storedEventCount: 0, droppedOverCapacity: 0, droppedExpired: 0, droppedUnarmed: 0 };
      if (s.includes("is-panel-open[data-message-id]")) return { panelOpenMessageId: null, panelOpenPresent: false, activeTabLabel: null, activeTabId: null };
      if (s.includes('{"testid":"subagent-dock-toggle"')) return headerInfo;
      if (s.includes('{"testid":"subagent-dock"')) return { found: true, inViewport: true, hitOk: true, x: 40, y: 60, w: 320, h: 200 };
      if (s.includes(".subagent-dock-row")) {
        if (s.includes("__orgInfo")) {
          return {
            found: true, inViewport: true, hitOk: true, x: 50, y: 100, w: 300, h: 32,
            pressDisabled: false, disabled: false,
            rect: { left: 50, top: 100, right: 350, bottom: 132 },
            identity: { dockRowMain: true, dockRowPresent: true, messageId: "hv-task-11" },
          };
        }
        return true;
      }
      if (s.includes("subagent-dock-toggle")) return headerInfo;
      if (s.includes("subagent-dock") || s.includes(".subagent-dock")) {
        return { found: true, inViewport: true, hitOk: true, x: 40, y: 60, w: 320, h: 200 };
      }
      if (s.includes("__orgResolve")) return { found: true, inViewport: true, x: 40, y: 60 };
      return null;
    },
    async realClick(x, y) { clicks.push({ x, y }); },
  };
  const phases = [];
  await openSubagentTabByTitle(driver, "Heavy worker 11", { observer: (e) => phases.push(e) });
  const header = phases.find((p) => p.phase === "expand-header-resolved");
  assert.equal(header.toggleNeeded, false);
  assert.ok(phases.some((p) => p.phase === "toggle-skipped" && p.reason === "already-expanded"), "skip is a real emitted phase with reason, not a silent absence");
  assert.ok(!phases.some((p) => p.phase === "toggle-click-call"), "no toggle click call when already expanded");
  assert.equal(clicks.length, 1, "only the dock-row open click is delivered; the toggle is never clicked");
  const usableSkipped = phases.find((p) => p.phase === "expand-usable-ready");
  assert.equal(usableSkipped.ariaExpanded, "true", "no click happened: reused header-resolve evidence is current");
  assert.equal(usableSkipped.usableTabCount, null, "usableTabCount is not queried inside expandDock");
});
