// Precise DOM-appearance timing for the one heavy-child delete sample in
// scripts/e2e-transcript-delete.mjs (session G: a single trigger click, a
// single confirm click, no cancel attempt). The existing 250 ms
// `waitForMenuGeometry` poll is retained unchanged as the geometry gate and
// its stage timing; this probe only adds two renderer-clock durations the
// poll cannot see: trigger click -> menu logical open and confirm click
// -> target-row DOM disappearance. AnchoredMenu first mounts the surface
// hidden and only adds `is-open` after a rAF positions it, so the open
// stamp requires the `.is-open` class (the observer watches class changes);
// that is logical open, not first paint and never a geometry pass.
//
// One capture click listener + one MutationObserver, installed and removed
// through the driver's existing CDP evaluate (no second connection, no
// production code). Only four scalar stamps and two durations exist — no
// event log. Selectors mirror the harness's own: the menu pair from
// `readMenuGeometry`, `.message-delete-menu-anchor` /
// `.message-delete-confirm-submit` from the rendered delete UI, and the
// `[data-message-id="..."]` row selector used by the click helpers.

export const FINE_TIMING_KEY = "__piTranscriptDeleteFineTiming";

export function fineTimingInstallScript(messageId) {
  if (typeof messageId !== "string" || messageId.length === 0) {
    throw new Error("fineTimingInstallScript requires a non-empty messageId");
  }
  const rowSelector = JSON.stringify(`[data-message-id="${messageId}"]`);
  return `(() => {
  const KEY = ${JSON.stringify(FINE_TIMING_KEY)};
  const prev = window[KEY];
  if (prev) {
    try { prev.observer.disconnect(); } catch {}
    try { document.removeEventListener("click", prev.onClick, true); } catch {}
  }
  const stamps = { triggerAt: null, openAt: null, confirmAt: null, rowGoneAt: null };
  const menuOpen = () => Boolean(document.querySelector(".message-delete-menu-popover.is-open"));
  const check = () => {
    if (stamps.triggerAt !== null && stamps.openAt === null && menuOpen()) {
      stamps.openAt = performance.now();
    }
    if (stamps.confirmAt !== null && stamps.rowGoneAt === null
        && !document.querySelector(${rowSelector})) {
      stamps.rowGoneAt = performance.now();
    }
  };
  const onClick = (e) => {
    if (!e.isTrusted || !(e.target instanceof Element)) return;
    if (stamps.confirmAt === null && e.target.closest(".message-delete-confirm-submit")) {
      stamps.confirmAt = performance.now();
    } else if (stamps.triggerAt === null && e.target.closest(".message-delete-menu-anchor")) {
      stamps.triggerAt = performance.now();
    }
  };
  document.addEventListener("click", onClick, true);
  const observer = new MutationObserver(check);
  observer.observe(document.body || document.documentElement, {
    childList: true, subtree: true, attributes: true, attributeFilter: ["class"],
  });
  window[KEY] = { observer, onClick, stamps };
  return { installed: true };
})()`;
}

/** Single round-trip: snapshot the stamps and remove the probe. */
export function fineTimingCollectScript() {
  return `(() => {
  const KEY = ${JSON.stringify(FINE_TIMING_KEY)};
  const probe = window[KEY];
  if (!probe) return { present: false };
  const stamps = { ...probe.stamps };
  try { probe.observer.disconnect(); } catch {}
  try { document.removeEventListener("click", probe.onClick, true); } catch {}
  delete window[KEY];
  return { present: true, ...stamps };
})()`;
}

const span = (from, to) =>
  Number.isFinite(from) && Number.isFinite(to) && to >= from
    ? Math.round((to - from) * 1000) / 1000
    : null;

/** The only two recorded durations; unstamped or out-of-order pairs are null. */
export function summarizeFineTiming(stamps = {}) {
  return {
    triggerClickToMenuOpenMs: span(stamps.triggerAt, stamps.openAt),
    confirmClickToRowDomGoneMs: span(stamps.confirmAt, stamps.rowGoneAt),
  };
}

export async function installFineTiming(driver, messageId) {
  const result = await driver.evaluate(fineTimingInstallScript(messageId));
  if (result?.installed !== true) throw new Error("fine timing probe did not install");
  return result;
}

/** Collect + cleanup in one evaluate. Never throws: additive evidence only. */
export async function collectFineTiming(driver) {
  try {
    const result = await driver.evaluate(fineTimingCollectScript());
    return summarizeFineTiming(result?.present ? result : {});
  } catch {
    return summarizeFineTiming({});
  }
}
