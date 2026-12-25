// Shared criterion for "the pane sits on the exact loaded bottom" in the
// scoped-history real-host probe.
//
// `scrollHeight - scrollTop - clientHeight === 0` is too strict: at a
// fractional devicePixelRatio the browser clamps scrollTop to a fractional
// CSS-pixel remainder (observed: 0.5px), so an exact-zero check rejects a
// pane that is already on its clamp. The opposite error is silently
// widening the band, which would accept a pane that merely sits near the
// bottom. This module proves the clamp instead, with one criterion shared
// by the probe's exit condition and its final assertion:
//
//   - the distance from the bottom is within the 1px product rounding
//     bound on every sample (before the probe wheel, after it, and on a
//     later frame) — the bound is fixed and is never scaled by DPR;
//   - a real extra wheel was sent after the candidate sample and
//     scrollTop did not advance (before -> after -> settled), so the pane
//     demonstrably cannot move further down;
//   - the post-wheel samples are separated by animation frames and agree
//     exactly (cross-frame stability);
//   - scrollHeight and clientHeight are unchanged across all samples, so
//     the layout being measured did not move under the probe;
//   - hydration is `ready`, so every loaded row is laid out.
//
// A missing/degenerate layout (no scroller, zero heights, or no scroll
// range), a negative distance, a distance above the rounding bound, or
// any continued movement all reject. DPR is carried through for the
// report only; it never widens the bound.

export const LOADED_BOTTOM_TOLERANCE_PX = 1;

function layoutValidity(geometry) {
  if (!geometry || typeof geometry !== "object") return "no scroll geometry (scroller absent)";
  const { scrollTop, scrollHeight, clientHeight } = geometry;
  for (const [name, value] of [
    ["scrollTop", scrollTop],
    ["scrollHeight", scrollHeight],
    ["clientHeight", clientHeight],
  ]) {
    if (typeof value !== "number" || !Number.isFinite(value)) return `${name} is not a finite number (${String(value)})`;
  }
  if (scrollTop < 0) return `scrollTop is negative (${scrollTop})`;
  if (clientHeight <= 0) return `clientHeight is ${clientHeight} (no laid-out pane)`;
  if (scrollHeight <= clientHeight) {
    return `scrollHeight ${scrollHeight} does not exceed clientHeight ${clientHeight} (no scroll range to clamp against)`;
  }
  return null;
}

/** Distance from the loaded bottom in CSS px, or null when there is no usable layout. */
export function loadedBottomDistance(geometry) {
  if (layoutValidity(geometry) !== null) return null;
  return geometry.scrollHeight - geometry.scrollTop - geometry.clientHeight;
}

/**
 * Whether a sample is close enough to the bottom to be worth probing with
 * an extra wheel. This alone never proves the clamp; it only decides
 * whether the next wheel is travel or the probe wheel.
 */
export function isLoadedBottomCandidate(geometry) {
  const distance = loadedBottomDistance(geometry);
  return distance !== null && distance >= 0 && distance <= LOADED_BOTTOM_TOLERANCE_PX;
}

/**
 * Judge one probe: candidate sample, a real extra wheel, then two
 * frame-separated post-wheel samples. Returns a serializable verdict
 * carrying every sample (geometry and DPR included) plus the reasons
 * for rejection, so the report records the evidence on pass and on
 * failure alike.
 */
export function evaluateLoadedBottomClamp(evidence = {}) {
  const { beforeWheel = null, afterWheel = null, settled = null, crossFrameStable, hydrationState } = evidence;
  const samples = { beforeWheel, afterWheel, settled };
  const distances = {};
  const reasons = [];

  for (const [label, geometry] of Object.entries(samples)) {
    const invalid = layoutValidity(geometry);
    const distance = invalid === null ? loadedBottomDistance(geometry) : null;
    distances[label] = distance;
    if (invalid !== null) {
      reasons.push(`${label}: ${invalid}`);
    } else if (distance < 0) {
      reasons.push(`${label}: distance ${distance}px is beyond the scroll range, not on its clamp`);
    } else if (distance > LOADED_BOTTOM_TOLERANCE_PX) {
      reasons.push(
        `${label}: distance ${distance}px exceeds the ${LOADED_BOTTOM_TOLERANCE_PX}px product rounding bound`,
      );
    }
  }

  const usable = Object.values(samples).filter((geometry) => layoutValidity(geometry) === null);
  if (usable.length > 1) {
    const heights = new Set(usable.map((geometry) => `${geometry.scrollHeight}x${geometry.clientHeight}`));
    if (heights.size > 1) {
      reasons.push(
        `scrollHeight/clientHeight changed across the probe (${usable
          .map((geometry) => `${geometry.scrollHeight}/${geometry.clientHeight}`)
          .join(" -> ")})`,
      );
    }
  }

  // No continued progression: a downward wheel that still moves scrollTop
  // proves the pane was not on its clamp, however small the remaining
  // distance then looks.
  if (beforeWheel && afterWheel && layoutValidity(beforeWheel) === null && layoutValidity(afterWheel) === null) {
    if (afterWheel.scrollTop > beforeWheel.scrollTop) {
      reasons.push(
        `still movable: scrollTop advanced ${beforeWheel.scrollTop} -> ${afterWheel.scrollTop} after the extra wheel`,
      );
    }
  }
  if (afterWheel && settled && layoutValidity(afterWheel) === null && layoutValidity(settled) === null) {
    if (settled.scrollTop > afterWheel.scrollTop) {
      reasons.push(
        `still movable: scrollTop advanced ${afterWheel.scrollTop} -> ${settled.scrollTop} between frames`,
      );
    }
    if (crossFrameStable === true && settled.scrollTop !== afterWheel.scrollTop) {
      reasons.push(
        `scrollTop changed between frames (${afterWheel.scrollTop} -> ${settled.scrollTop}); the post-wheel position is not cross-frame stable`,
      );
    }
  }
  if (crossFrameStable !== true) {
    reasons.push("post-wheel samples were not separated by animation frames");
  }
  if (hydrationState !== "ready") {
    reasons.push(`hydration is ${String(hydrationState)}, not ready`);
  }

  const devicePixelRatio =
    [settled, afterWheel, beforeWheel].find(
      (geometry) => geometry && typeof geometry.devicePixelRatio === "number" && Number.isFinite(geometry.devicePixelRatio),
    )?.devicePixelRatio ?? null;

  return {
    atBottom: reasons.length === 0,
    reasons,
    tolerancePx: LOADED_BOTTOM_TOLERANCE_PX,
    distances,
    devicePixelRatio,
    samples,
  };
}
