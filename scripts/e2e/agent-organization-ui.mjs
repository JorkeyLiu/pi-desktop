// Real-UI driver helpers for scripts/e2e-agent-organization-product.mjs.
//
// Every interaction goes through the DOM the user sees: elements are resolved
// from the contract candidates (agent-organization-contract.mjs), scrolled into
// view, and activated with real CDP mouse input (driver.realClick). Form fields
// are filled with the native value setter + input/change events React observes.
// Synchronization is condition-based via waitFor — never an arbitrary sleep.
// A surface that never appears raises ContractGap with a DOM diagnostic.
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { AGENTS, ContractGap, UI } from "./agent-organization-contract.mjs";
import { waitFor } from "./wait.mjs";

const UI_TIMEOUT = 30_000;

// ---------------------------------------------------------------------------
// Browser-side resolver. Serialized into evaluate() so resolution and the
// measurement happen against the live DOM in one turn.
// ---------------------------------------------------------------------------
const RESOLVER = /* js */ `
function __orgVisible(el) {
  if (!el) return false;
  const r = el.getBoundingClientRect();
  const s = getComputedStyle(el);
  return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
}
function __orgText(el) { return (el?.textContent ?? "").trim().replace(/\\s+/g, " "); }
function __orgMatches(el, c) {
  if (c.testid) return el.getAttribute("data-testid") === c.testid;
  if (c.css) { try { return el.matches(c.css); } catch { return false; } }
  const aria = el.getAttribute("aria-label") ?? "";
  if (c.aria) return aria === c.aria;
  if (c.ariaPrefix) return aria.startsWith(c.ariaPrefix);
  if (c.ariaContains) return aria.includes(c.ariaContains);
  if (c.text) {
    const interactive = el.closest("button, a, [role='menuitem'], [role='menuitemradio'], [role='option'], [role='radio'], [role='switch'], input, textarea, select, summary, [tabindex]");
    return Boolean(interactive) && __orgText(el) === c.text;
  }
  if (c.label) {
    // Associated <label>, or a field container whose first label-ish text matches.
    const id = el.getAttribute("id");
    if (id && document.querySelector("label[for='" + CSS.escape(id) + "']")?.textContent?.trim() === c.label) return true;
    if (el.closest("label")?.textContent?.trim().startsWith(c.label)) return true;
    const host = el.closest("[data-testid], .field, .form-field, .settings-field, div");
    return Boolean(host && host.querySelector("label, .field-label")?.textContent?.trim() === c.label &&
      (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.getAttribute("contenteditable") === "true"));
  }
  return false;
}
// Fast selector queries are used only where the query result set is
// provably the same elements, in the same DOM order, as scanning the
// scoped subtree with __orgMatches: testid/aria attribute equality,
// prefix and substring (values that can sit safely in a double-quoted
// selector string), and simple compound css (tag/class/id/attribute
// parts only -- no combinators, selector lists, pseudo-classes such as
// :scope, escapes, or namespaces). Everything else -- text, label,
// complex or unsafe selectors -- falls back to the original scan,
// materialized lazily and at most once per resolve. Both paths keep
// candidate priority, DOM order, scope-descendant universe (the scope
// element itself is not a candidate, exactly as the star scan), and the
// __orgMatches + __orgVisible judgment per element.
function __orgSafeAttrValue(v) {
  if (typeof v !== "string") return false;
  for (let i = 0; i < v.length; i++) {
    const code = v.charCodeAt(i);
    if (code === 34 || code === 92 || code < 32 || code === 127) return false;
  }
  return true;
}
function __orgIsIdentStart(code) {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code >= 128;
}
function __orgIsIdentChar(code) {
  return __orgIsIdentStart(code) || (code >= 48 && code <= 57) || code === 45;
}
function __orgSimpleCss(css) {
  if (typeof css !== "string" || css.length === 0) return false;
  const n = css.length;
  let i = 0;
  let parts = 0;
  const readIdent = (allowDigitStart) => {
    const start = i;
    while (i < n && __orgIsIdentChar(css.charCodeAt(i))) i += 1;
    if (i === start) return false;
    const first = css.charCodeAt(start);
    if (!allowDigitStart && !__orgIsIdentStart(first)) return false;
    return true;
  };
  if (__orgIsIdentStart(css.charCodeAt(0))) {
    if (!readIdent(false)) return false;
    parts += 1;
  }
  while (i < n) {
    const ch = css[i];
    if (ch === "." || ch === "#") {
      i += 1;
      if (!readIdent(false)) return false;
      parts += 1;
    } else if (ch === "[") {
      i += 1;
      if (!readIdent(false)) return false;
      if (i < n && css[i] === "]") { i += 1; parts += 1; continue; }
      if (i >= n || css[i] !== "=") return false;
      i += 1;
      if (i >= n) return false;
      const q = css[i];
      if (q === '"' || q === "'") {
        i += 1;
        let closed = false;
        while (i < n) {
          const code = css.charCodeAt(i);
          if (code === 92 || code < 32 || code === 127) return false;
          if (css[i] === q) { closed = true; i += 1; break; }
          i += 1;
        }
        if (!closed) return false;
      } else if (!readIdent(true)) return false;
      if (i >= n || css[i] !== "]") return false;
      i += 1;
      parts += 1;
    } else return false;
  }
  return parts > 0;
}
function __orgFastSelector(c) {
  // Dispatch mirrors __orgMatches precedence exactly: the first truthy
  // kind decides, later kinds in the same candidate are ignored.
  if (c.testid) return __orgSafeAttrValue(c.testid) ? '[data-testid="' + c.testid + '"]' : null;
  if (c.css) return __orgSimpleCss(c.css) ? c.css : null;
  if (c.aria) return __orgSafeAttrValue(c.aria) ? '[aria-label="' + c.aria + '"]' : null;
  if (c.ariaPrefix) return __orgSafeAttrValue(c.ariaPrefix) ? '[aria-label^="' + c.ariaPrefix + '"]' : null;
  if (c.ariaContains) return __orgSafeAttrValue(c.ariaContains) ? '[aria-label*="' + c.ariaContains + '"]' : null;
  return null;
}
function __orgResolve(candidates, scopeCss) {
  const scope = scopeCss ? document.querySelector(scopeCss) : document;
  if (!scope) return null;
  let all = null;
  for (const c of candidates) {
    const fast = __orgFastSelector(c);
    if (fast !== null) {
      let fastOk = false;
      let fastHit = null;
      try {
        const nodes = scope.querySelectorAll(fast);
        fastOk = true;
        for (const el of nodes) {
          if (__orgMatches(el, c) && __orgVisible(el)) { fastHit = el; break; }
        }
      } catch { fastOk = false; }
      if (fastOk) {
        if (fastHit) return fastHit;
        continue;
      }
    }
    if (!all) all = Array.from(scope.querySelectorAll("*"));
    const hit = all.find((el) => __orgMatches(el, c) && __orgVisible(el));
    if (hit) return hit;
  }
  return null;
}
function __orgClickable(el) {
  const btn = el.closest("button");
  if (btn && __orgVisible(btn)) return btn;
  return el;
}
// Measurement must not move the page: scrollIntoView on every poll can
// shift the virtualized transcript under the sampled rect between the
// stable check and pointer delivery (observed live: stable hv-task-1
// rect delivered to hv-task-12). Settling may scroll once; measurement
// polls set __orgNoScroll and only observe.
let __orgNoScroll = false;
function __orgInfo(el, opts) {
  if (!el) return null;
  const wantScroll = opts && typeof opts.scroll === "boolean" ? opts.scroll : !__orgNoScroll;
  if (wantScroll) el.scrollIntoView({ block: "center" });
  const target = __orgClickable(el);
  const r = target.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  // A portaled menu sits at the viewport origin until its anchor pass gives
  // it a position: its rect is real but invisible, and hit testing at its
  // center lands on whatever is underneath. Only a center point that
  // actually hits the target (or a descendant / its button) may be clicked.
  const hitAt = (px, py) => {
    const at = document.elementFromPoint(px, py);
    return Boolean(at && (at === target || target.contains(at) || at.closest?.("button") === target));
  };
  let hitOk = hitAt(cx, cy);
  // Press point: the target is one whole button — any hittable point
  // inside its clipped rect activates it, the center is only preferred.
  // A fixed overlay that mounts over the center after scroll release
  // (the 32px jump-to-latest button, observed live covering a card's
  // center at final verify) must not be waited out or force-clicked
  // through: when the center misses, probe a finite candidate set
  // inside the clipped rect and take the first point that actually
  // hit-tests the target. Uncovered targets keep the exact center
  // point (portaled menus included), so settle/stable/verify/pointer
  // all consume this one point consistently via x/y below.
  let pressX = cx;
  let pressY = cy;
  // Failure diagnostics: what actually sits at the center point, whether the
  // target is hover-revealed (opacity) or pointer-inert, and how its scroll
  // ancestors are positioned — the facts a ContractGap must report instead of
  // a bare "never clickable".
  const describeEl = (node) => node ? {
    tag: node.tagName,
    testid: node.getAttribute?.("data-testid"),
    cls: (node.getAttribute?.("class") ?? "").slice(0, 60),
  } : null;
  const taskRow = target.closest?.(".subagent-task[data-message-id]") ?? null;
  const dockRow = target.closest?.(".subagent-dock-row") ?? null;
  // One stable dispatch identity for every surface: a task card carries its
  // message id; a dock row carries the model's stable row key
  // (delegation:<id> once a handle exists, call:<id> while spawning).
  // Title text is only a finder — after the first resolution the key/dir
  // identity is what settle, stability, verify, capture and the runner's
  // phaseMeta all compare.
  const dockRowKey = dockRow?.getAttribute?.("data-dock-row-key") ?? null;
  const dockDelegationId = dockRowKey && dockRowKey.startsWith("delegation:") ? dockRowKey.slice("delegation:".length) : null;
  const identity = {
    messageId: taskRow?.getAttribute("data-message-id") ?? null,
    taskCard: Boolean(taskRow && target.classList?.contains("subagent-task-card")),
    panelOpen: taskRow?.classList.contains("is-panel-open") === true,
    dockRowMain: Boolean(target.closest?.(".subagent-dock-row-main")),
    dockRowPresent: Boolean(dockRow),
    dockRowKey,
    dockDelegationId,
  };
  const style = getComputedStyle(target);
  const row = target.closest(".agent-capability-row");
  const rectOf = (node) => {
    try {
      const b = node.getBoundingClientRect?.();
      return b ? { left: b.left, top: b.top, right: b.right, bottom: b.bottom } : null;
    } catch { return null; }
  };
  const styleOf = (node) => { try { return getComputedStyle(node); } catch { return null; } };
  const intersectRect = (a, b) => {
    if (!a || !b) return null;
    const out = { left: Math.max(a.left, b.left), top: Math.max(a.top, b.top), right: Math.min(a.right, b.right), bottom: Math.min(a.bottom, b.bottom) };
    return out.right > out.left && out.bottom > out.top ? out : null;
  };
  const targetRect = rectOf(target);
  const viewportRect = { left: 0, top: 0, right: innerWidth, bottom: innerHeight };
  // Ancestor geometry in one walk: an ancestor whose overflow clips
  // (overflowX/Y != visible) shrinks the target's clickable region even
  // when the rect sits inside the window (a dock row below its list's
  // fold read as in-viewport while no part of it could be hit). The
  // nearest ancestor that can actually consume a wheel delta (overflowY
  // auto/scroll with hidden overflow content) is the navigation owner:
  // wheel navigation belongs to that scrollport, never to an unrelated
  // scroller elsewhere in the page.
  const ancestorInfos = [];
  for (let node = target.parentElement; node && ancestorInfos.length < 12; node = node.parentElement) {
    const cs = styleOf(node);
    ancestorInfos.push({
      node,
      rect: rectOf(node),
      overflowX: cs?.overflowX ?? "visible",
      overflowY: cs?.overflowY ?? "visible",
      overscrollBehaviorY: cs?.overscrollBehaviorY ?? "auto",
      scrollTop: node.scrollTop ?? 0,
      scrollLeft: node.scrollLeft ?? 0,
      clientWidth: node.clientWidth ?? 0,
      clientHeight: node.clientHeight ?? 0,
      scrollWidth: node.scrollWidth ?? 0,
      scrollHeight: node.scrollHeight ?? 0,
      visibility: cs?.visibility,
      pointerEvents: cs?.pointerEvents,
      opacity: cs?.opacity,
    });
  }
  const clips = (a) => (a.overflowX !== "visible" || a.overflowY !== "visible") && Boolean(a.rect);
  let visibleRect = intersectRect(targetRect, viewportRect);
  for (const a of ancestorInfos) {
    if (!visibleRect) break;
    if (clips(a)) visibleRect = intersectRect(visibleRect, a.rect);
  }
  const fullyVisible = Boolean(visibleRect && targetRect
    && Math.abs(visibleRect.left - targetRect.left) <= 1 && Math.abs(visibleRect.top - targetRect.top) <= 1
    && Math.abs(visibleRect.right - targetRect.right) <= 1 && Math.abs(visibleRect.bottom - targetRect.bottom) <= 1);
  if (!hitOk && visibleRect) {
    const vw = visibleRect.right - visibleRect.left;
    const vh = visibleRect.bottom - visibleRect.top;
    const fractions = [[0.5, 0.2], [0.5, 0.8], [0.2, 0.5], [0.8, 0.5], [0.2, 0.2], [0.8, 0.2], [0.2, 0.8], [0.8, 0.8]];
    for (const [fx, fy] of fractions) {
      const px = visibleRect.left + vw * fx;
      const py = visibleRect.top + vh * fy;
      if (hitAt(px, py)) { pressX = px; pressY = py; hitOk = true; break; }
    }
  }
  // A scrollport's own hit-testable region: its rect ∩ viewport ∩ the
  // clipping ancestors ABOVE it (its own overflow clips its content,
  // not itself).
  const ownerVisibleRect = (index) => {
    let out = intersectRect(ancestorInfos[index].rect, viewportRect);
    for (let j = index + 1; out && j < ancestorInfos.length; j += 1) {
      if (clips(ancestorInfos[j])) out = intersectRect(out, ancestorInfos[j].rect);
    }
    return out;
  };
  const scrollInfoOf = (a, index) => ({
    ...describeEl(a.node),
    rect: a.rect,
    visibleRect: ownerVisibleRect(index),
    clientWidth: a.clientWidth,
    clientHeight: a.clientHeight,
    scrollWidth: a.scrollWidth,
    scrollHeight: a.scrollHeight,
    scrollTop: a.scrollTop,
    scrollLeft: a.scrollLeft,
    overflowX: a.overflowX,
    overflowY: a.overflowY,
    overscrollBehaviorY: a.overscrollBehaviorY,
    overscrollContain: a.overscrollBehaviorY === "contain",
    canScrollUp: a.scrollTop > 0,
    canScrollDown: a.scrollTop + a.clientHeight < a.scrollHeight - 1,
  });
  const scrollChain = [];
  ancestorInfos.forEach((a, index) => {
    if (scrollChain.length < 4 && (a.scrollHeight > a.clientHeight || a.scrollWidth > a.clientWidth)) {
      scrollChain.push({ ...scrollInfoOf(a, index), top: a.scrollTop, left: a.scrollLeft,
        clientH: a.clientHeight, clientW: a.clientWidth, scrollH: a.scrollHeight, scrollW: a.scrollWidth,
        behavior: styleOf(a.node)?.scrollBehavior });
    }
  });
  const ownerIndex = ancestorInfos.findIndex((a) => (a.overflowY === "auto" || a.overflowY === "scroll") && a.scrollHeight > a.clientHeight);
  const scrollOwner = ownerIndex >= 0 ? scrollInfoOf(ancestorInfos[ownerIndex], ownerIndex) : null;
  const ancestors = ancestorInfos.slice(0, 10).map((a) => ({ ...describeEl(a.node), visibility: a.visibility, pointerEvents: a.pointerEvents,
    opacity: a.opacity, hiddenAttr: a.node.hasAttribute?.("hidden") ?? false, inert: a.node.inert === true }));
  return {
    found: true,
    tag: target.tagName,
    x: Math.floor(pressX),
    y: Math.floor(pressY),
    text: __orgText(target).slice(0, 120),
    ariaLabel: target.getAttribute("aria-label"),
    ariaPressed: target.getAttribute("aria-pressed"),
    ariaChecked: target.getAttribute("aria-checked"),
    ariaExpanded: target.getAttribute("aria-expanded"),
    w: r.width,
    h: r.height,
    disabled: target.disabled === true,
    value: "value" in target ? String(target.value).slice(0, 200) : undefined,
    hitOk,
    inViewport: visibleRect !== null,
    fullyVisible,
    visibleRect,
    rect: targetRect,
    innerWidth,
    innerHeight,
    opacity: style.opacity,
    pointerEvents: style.pointerEvents,
    // Pressability facts for disabled controls: a disabled <button> never
    // produces compatibility mouse/click events (pointer events still
    // fire), so a seen-0 capture there must not read as an input or
    // target-lifecycle failure. aria-disabled is reported as observed,
    // never substituted for the native disabled state.
    pressDisabled: target.disabled === true,
    ariaDisabled: target.getAttribute("aria-disabled"),
    outcome: taskRow?.getAttribute("data-outcome") ?? null,
    visibility: style.visibility,
    rowHover: row ? row.matches(":hover") : null,
    hitChain: document.elementsFromPoint(pressX, pressY).slice(0, 5).map(describeEl),
    scrollChain,
    scrollOwner,
    ancestors,
    identity,
  };
}
`;

async function resolveInfo(driver, candidates, scopeCss = null) {
  return driver.evaluate(`(() => { ${RESOLVER}
    const el = __orgResolve(${JSON.stringify(candidates)}, ${JSON.stringify(scopeCss)});
    return __orgInfo(el);
  })()`);
}

export async function domDiagnostic(driver) {
  try {
    return await driver.evaluate(`(() => {
      const pick = (sel, attr, n) => Array.from(document.querySelectorAll(sel)).slice(0, n).map((el) =>
        attr ? (el.getAttribute(attr) ?? "") : (el.textContent ?? "").trim().slice(0, 80)).filter(Boolean);
      return {
        headings: pick("h1, h2, h3", null, 12),
        testids: pick("[data-testid]", "data-testid", 80),
        buttons: pick("button", "aria-label", 30),
        bodyStart: (document.body?.innerText ?? "").trim().slice(0, 600),
      };
    })()`);
  } catch (error) {
    return { diagnosticError: String(error) };
  }
}

async function gap(driver, surface, detail) {
  const diag = await domDiagnostic(driver).catch(() => null);
  return new ContractGap(surface, `${detail} :: ${JSON.stringify(diag)?.slice(0, 1200) ?? ""}`);
}
// Frame-cadence probe for click failures: how often requestAnimationFrame
// actually fires in this (never-shown) window, measured over a short window
// on the failure path only. Distinguishes a stalled frame clock (the UI
// subscription cannot publish) from a hit-test/occlusion problem.
async function probeFrameCadence(driver) {
  try {
    return await driver.evaluate(`(async () => {
      const stamps = [];
      const t0 = performance.now();
      await Promise.race([
        new Promise((resolve) => {
          const step = (t) => { stamps.push(Math.round(t)); if (stamps.length < 30) requestAnimationFrame(step); else resolve(); };
          requestAnimationFrame(step);
        }),
        new Promise((resolve) => setTimeout(resolve, 800)),
      ]);
      const gaps = stamps.slice(1).map((t, i) => t - stamps[i]);
      return {
        visibilityState: document.visibilityState,
        documentHidden: document.hidden,
        hasFocus: document.hasFocus(),
        rafCount: stamps.length,
        rafSpanMs: stamps.length > 1 ? stamps[stamps.length - 1] - stamps[0] : 0,
        rafGapsMs: gaps.slice(0, 10),
        elapsedMs: Math.round(performance.now() - t0),
      };
    })()`);
  } catch { return null; }
}

async function clickGap(driver, surface, detail, info, extra) {
  const cadence = await probeFrameCadence(driver).catch(() => null);
  return gap(driver, surface, `${detail} lastInfo=${JSON.stringify(info)?.slice(0, 2000) ?? "null"} ${extra ?? ""} cadence=${JSON.stringify(cadence)}`);
}

/** Resolve a candidate list (optionally scoped by CSS) by condition-waiting. */
export async function waitResolved(driver, candidates, surface, { scopeCss = null, timeoutMs = UI_TIMEOUT } = {}) {
  let info = null;
  try {
    await waitFor(async () => {
      info = await resolveInfo(driver, candidates, scopeCss).catch(() => null);
      return Boolean(info?.found && info.inViewport !== false);
    }, timeoutMs, `UI surface "${surface}"`);
  } catch {
    throw await gap(driver, surface, `no candidate resolved within ${timeoutMs}ms`);
  }
  return info;
}

// Stability-seed reuse: the poll that just satisfied the preceding gate
// (waitResolved / settle / final verify) already observed the target at a
// rect+identity. Re-polling it back-to-back as the first stability sample
// only repeats that observation over CDP. Seeding the stability pair with
// that observation is safe only if the comparing poll still runs at the
// original ≥25ms cadence after it (waitFor's default interval): the seed
// wait below holds the first comparing poll until 25ms after the seed
// result was received, so the gap between the two counted observations is
// never shorter than the original poll-to-poll gap — it replaces the
// duplicate evaluate, not the stability interval. A seed counts only when
// it was itself found + in-viewport + hit-tested.
const STABILITY_POLL_MS = 25;
const geometrySig = (info) => `${Math.round(info.x)},${Math.round(info.y)},${Math.round(info.w ?? 0)},${Math.round(info.h ?? 0)}`;
async function waitForSeedInterval(seedAtMs, deadlineMs) {
  const waitMs = seedAtMs + STABILITY_POLL_MS - Date.now();
  if (waitMs <= 0) return;
  await new Promise((resolve) => setTimeout(resolve, Math.min(waitMs, Math.max(0, deadlineMs - Date.now()))));
}
const seedableInfo = (info) => Boolean(info?.found && info.inViewport !== false && info.hitOk === true);
// Bounded identity/geometry scalars for a verify-mismatch failure: the
// stable and verify identities must survive the truncated lastInfo dump in
// clickGap, ahead of it, with no card text. Same id-bearing fields the
// identity compare below already uses (messageId + full identity JSON sig).
const identityScalars = (info) => ({
  messageId: typeof info?.identity?.messageId === "string" && info.identity.messageId !== "" ? info.identity.messageId : null,
  taskCard: info?.identity?.taskCard === true,
  dockRowMain: info?.identity?.dockRowMain === true,
  dockRowKey: typeof info?.identity?.dockRowKey === "string" && info.identity.dockRowKey !== "" ? info.identity.dockRowKey : null,
  inViewport: info?.inViewport === true,
  hitOk: info?.hitOk === true,
  disabled: info?.disabled === true || info?.pressDisabled === true,
  x: typeof info?.x === "number" ? Math.round(info.x) : null,
  y: typeof info?.y === "number" ? Math.round(info.y) : null,
});
// Distinct verify-mismatch cause for the failure text (geometry/identity
// scalars only, never card text). A messageId present on exactly one side
// reads as missing (never a like-for-like change); surfaces that carry no
// messageId on either side (dock rows) fall through to the sig compare.
function verifyMismatchCause(stableInfo, verifyInfo, identitySig) {
  if (!verifyInfo?.found) return "target-missing";
  const hasId = (info) => typeof info?.identity?.messageId === "string" && info.identity.messageId !== "";
  if (hasId(stableInfo) !== hasId(verifyInfo)) return "identity-missing";
  if (identitySig(verifyInfo) !== identitySig(stableInfo)) return "identity-changed";
  if (verifyInfo.disabled === true || verifyInfo.pressDisabled === true) return "target-disabled";
  if (verifyInfo.inViewport === false) return "offscreen";
  if (!verifyInfo.hitOk) return "occluded";
  return "geometry-drift";
}
// The ONE eligible offscreen shape (see the stability loop comment): a Task
// card surface only, a nonempty concrete messageId on BOTH observations,
// the exact full identity JSON unchanged, not disabled, and FULLY out of the
// viewport at verify (inViewport === false — an occluded in-view target is
// never eligible). Anything else keeps the immediate fail-closed abort.
function offscreenReacquireEligible(stableInfo, verifyInfo, identitySig) {
  if (!verifyInfo?.found || verifyInfo.inViewport !== false) return false;
  if (stableInfo?.identity?.taskCard !== true || verifyInfo.identity?.taskCard !== true) return false;
  const stableId = stableInfo?.identity?.messageId;
  if (!(typeof stableId === "string" && stableId !== "") || stableId !== verifyInfo?.identity?.messageId) return false;
  if (identitySig(verifyInfo) !== identitySig(stableInfo)) return false;
  if (verifyInfo.disabled === true || verifyInfo.pressDisabled === true) return false;
  if (stableInfo.disabled === true || stableInfo.pressDisabled === true) return false;
  return true;
}

/**
 * Real click (CDP mouse) on the first resolved candidate.
 * Opt-in `opts.observer` + `opts.togglePhases` (dock-toggle diagnostic
 * only) emit toggle-stable-ready / toggle-click-call / toggle-click-done
 * stamps from the SAME stability gate and the SAME realClick call below —
 * no extra polls, no extra clicks. Default path is unchanged.
 */
export async function clickCandidate(driver, candidates, surface, opts = {}) {
  // Opt-in: the caller resolved these exact candidates immediately before
  // this call in the same waitResolved condition (found + in-viewport), so
  // re-polling waitResolved here would only repeat that observation.
  // Skipping it never skips the stability gate below: two hit-tested
  // polls at the same rect, 25ms apart, on this call's own deadline.
  // The just-observed info (this call's waitResolved result, or the
  // caller's `seedInfo` when alreadyResolved) seeds that pair instead of
  // a back-to-back duplicate poll — see STABILITY_POLL_MS above.
  let seedInfo = null;
  if (opts.alreadyResolved !== true) {
    const resolved = await waitResolved(driver, candidates, surface, opts);
    if (seedableInfo(resolved)) seedInfo = resolved;
  } else if (seedableInfo(opts.seedInfo)) {
    seedInfo = opts.seedInfo;
  }
  const seedAtMs = seedInfo ? Date.now() : null;
  const stabilityDeadline = Date.now() + (opts.timeoutMs ?? UI_TIMEOUT);
  let seedPending = seedInfo !== null;
  let info = null;
  let prevSig = seedInfo ? geometrySig(seedInfo) : null;
  const sigTrail = [];
  if (seedInfo) sigTrail.push(prevSig);
  try {
    await waitFor(async () => {
      if (seedPending) {
        seedPending = false;
        await waitForSeedInterval(seedAtMs, stabilityDeadline);
      }
      info = await resolveInfo(driver, candidates, opts.scopeCss ?? null).catch(() => null);
      if (!info?.found || !info.hitOk) { prevSig = null; return false; }
      // Entrance animations and anchor repositioning move the rect between
      // polls; only a rect seen unchanged twice is safe to click.
      const sig = geometrySig(info);
      if (sig === prevSig) {
        if (opts.togglePhases === true) {
          emitPhase(opts.observer ?? null, { phase: "toggle-stable-ready", surface, sig, x: info.x, y: info.y });
        }
        return true;
      }
      if (sigTrail[sigTrail.length - 1] !== sig) { sigTrail.push(sig); if (sigTrail.length > 8) sigTrail.shift(); }
      prevSig = sig;
      return false;
    }, opts.timeoutMs ?? UI_TIMEOUT, `clickable "${surface}"`);
  } catch {
    throw await clickGap(driver, surface, "target center never became the hit-tested element at a stable rect", info, `sigTrail=${JSON.stringify(sigTrail)}`);
  }
  if (info?.pressDisabled === true || info?.disabled === true) {
    throw await clickGap(driver, surface, "target is press-disabled (a disabled native button produces no click activation; pointer not delivered)", info, `sigTrail=${JSON.stringify(sigTrail)}`);
  }
  if (opts.togglePhases === true) {
    emitPhase(opts.observer ?? null, { phase: "toggle-click-call", surface });
  }
  await driver.realClick(info.x, info.y);
  if (opts.togglePhases === true) {
    emitPhase(opts.observer ?? null, { phase: "toggle-click-done", surface });
  }
  return info;
}

/** Fill an input/textarea via the native setter React controlled inputs observe. */
export async function fillCandidate(driver, candidates, value, surface, opts = {}) {
  await waitResolved(driver, candidates, surface, opts);
  const scopeJson = JSON.stringify(opts.scopeCss ?? null);
  const filled = await driver.evaluate(`(() => { ${RESOLVER}
    const el = __orgResolve(${JSON.stringify(candidates)}, ${scopeJson});
    if (!el) return false;
    el.scrollIntoView({ block: "center" });
    el.focus();
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, ${JSON.stringify(value)});
    else el.value = ${JSON.stringify(value)};
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return el.value === ${JSON.stringify(value)};
  })()`).catch(() => false);
  if (!filled) throw await gap(driver, surface, "native value setter did not stick");
  try {
    await waitFor(async () => {
      const info = await resolveInfo(driver, candidates, opts.scopeCss ?? null).catch(() => null);
      return info?.value === value;
    }, 10_000, `field "${surface}" kept value`);
  } catch {
    throw await gap(driver, surface, "field value did not survive re-render");
  }
}

const SHEET_CSS = '[data-testid="agent-editor-sheet"]';

/**
 * Title-boundary matcher for evaluate-side resolution: the title must
 * occur NOT immediately followed by a digit, so "Heavy worker 1" never
 * resolves to the "Heavy worker 12" row/tab/card (observed live at 12
 * workers: wrong dock row clicked, wrong panel polled for 30s).
 * `src` is a regex source string safe to embed via JSON.stringify.
 */
export function titleBoundaryPattern(titleText) {
  const escaped = String(titleText ?? "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return `${escaped}(?![0-9])`;
}

export function textMatchesTitle(text, titleText) {
  return typeof text === "string" && new RegExp(titleBoundaryPattern(titleText)).test(text);
}
const ROW_CSS = (id) => `[data-testid="agent-row-${id}"]`;

// Optional phase observer for timing-only diagnostics: additive, default
// off, and never allowed to affect the click path (errors swallowed).
function emitPhase(observer, event) {
  if (!observer) return;
  try { observer({ ...event, atMs: Date.now() }); } catch { /* diagnostic only */ }
}

/**
 * One settle-phase wheel tick toward bringing an out-of-view target
 * into view. Programmatic scrolls (scrollIntoView / scrollTop
 * writes) do not release the transcript's follow-bottom state, so
 * the product re-pins to the tail within a frame and the target
 * never stays in view (measured live: scrollTop snapped back
 * 3730 -> 4696). A real wheel gesture is the user input that
 * releases follow; only then does a settled position hold. Called
 * once per settle poll, so the caller's existing settle deadline
 * bounds the total ticks; the measure phase below stays strictly
 * no-scroll, and this helper never clicks.
 */
export const WHEEL_NAV_TICK_PX = 400;

export async function wheelTickTowardInView(driver, info) {
  if (typeof driver.realWheel !== "function") return { ticked: false, reason: "no-wheel-seam" };
  // "Visible" must mean the center is actually reachable. Two states
  // fail that while inViewport=true: an edge-clipped target (a sliver
  // shows, center outside the clip rect) and an occluded one (fully
  // inside the clip rect but under window chrome — e.g. a history card
  // whose center sits under the ~48px topbar/composer overlay strip;
  // measured live, hitOk=false at full visibility). elementFromPoint
  // can never hit either center, so both still need wheel navigation.
  const occluded = info?.hitOk === false;
  if (info?.inViewport === true && !occluded) return { ticked: false, reason: "already-visible" };
  const rect = info?.rect ?? null;
  const centerY = rect ? Math.round((rect.top + rect.bottom) / 2)
    : (typeof info?.y === "number" ? info.y : 0);
  // Consumable scrollports from the target upward: the measured owner
  // first, then the rest of the scroll chain (real chaining order).
  // No hard-coded scroller class: a dock target's wheel belongs to the
  // dock list, a transcript card's to the transcript — whichever
  // ancestor actually owns the target's overflow.
  const rawCandidates = [info?.scrollOwner, ...(Array.isArray(info?.scrollChain) ? info.scrollChain : [])].filter(Boolean);
  const seen = new Set();
  const candidates = [];
  for (const c of rawCandidates) {
    const key = JSON.stringify([c.cls ?? "", c.testid ?? "", c.rect ?? null]);
    if (seen.has(key)) continue;
    seen.add(key);
    const visibleRect = c.visibleRect ?? c.rect ?? null;
    if (!visibleRect) continue;
    const scrollTop = c.scrollTop ?? c.top ?? 0;
    const clientH = c.clientHeight ?? c.clientH ?? 0;
    const scrollH = c.scrollHeight ?? c.scrollH ?? 0;
    candidates.push({
      visibleRect,
      canScrollUp: c.canScrollUp ?? scrollTop > 0,
      canScrollDown: c.canScrollDown ?? (scrollH > 0 ? scrollTop + clientH < scrollH - 1 : false),
      contain: c.overscrollContain === true || c.overscrollBehaviorY === "contain",
    });
  }
  // A zero-height clipping ancestor between target and scrollport is
  // a layout still in motion (e.g. the dock expand clip animating
  // 0px -> full height right after the header toggle): the target's
  // visible rect is null and hit-testing misses through no scroll
  // boundary fault. That is not a consumable-scrollport verdict —
  // report no-scrollable-ancestor so the settle loop keeps measuring
  // until the existing deadline instead of failing closed on the
  // first poll against a not-yet-expanded ancestor.
  const degenerateClip = rawCandidates.some((c) => {
    const r = c.rect ?? c.visibleRect ?? null;
    return Boolean(r && typeof r.top === "number" && typeof r.bottom === "number" && r.bottom - r.top <= 0);
  });
  if (degenerateClip) return { ticked: false, reason: "no-scrollable-ancestor" };
  if (candidates.length === 0) return { ticked: false, reason: "no-scrollable-ancestor" };
  // Direction from the nearest owner's clipped region: target above
  // wheels up (negative), below wheels down. When the center is inside
  // the owner's region but the rect is clipped by it, the clipped edge
  // decides. Chained outer candidates reuse this direction.
  const ownerRect = candidates[0].visibleRect;
  let dir = 0;
  if (centerY < ownerRect.top) dir = -1;
  else if (centerY > ownerRect.bottom) dir = 1;
  else if (rect && rect.top < ownerRect.top) dir = -1;
  else if (rect && rect.bottom > ownerRect.bottom) dir = 1;
  if (dir === 0 && occluded && rect) {
    // Center inside the clip rect but occluded by overlay chrome:
    // wheel away from the nearest owner edge so the center moves out
    // from under the chrome strip (top strip → wheel up, bottom
    // strip → wheel down), in small 20px ticks (gap is 0 here).
    const ownerMidY = (ownerRect.top + ownerRect.bottom) / 2;
    dir = centerY < ownerMidY ? -1 : 1;
  }
  if (dir === 0) dir = 1;
  let host = null;
  let blockedReason = null;
  for (const c of candidates) {
    const canToward = dir < 0 ? c.canScrollUp : c.canScrollDown;
    if (canToward) { host = c; break; }
    // At the boundary: overscroll-contain stops the chain (explicit
    // failure, never a silent 30s wait); otherwise the next ancestor
    // may still consume, per real scroll chaining.
    if (c.contain) { blockedReason = "overscroll-contain-boundary"; break; }
  }
  if (!host) return { ticked: false, reason: blockedReason ?? "scroll-boundary:no-consumer" };
  const vr = host.visibleRect;
  const gap = dir < 0 ? Math.max(0, vr.top - centerY) : Math.max(0, centerY - vr.bottom);
  const magnitude = Math.min(WHEEL_NAV_TICK_PX, Math.max(20, gap + 20));
  const deltaY = dir * magnitude;
  // Wheel over the target's own column, clamped into the host's visible
  // region with a quarter-span inset from every edge: the host rect's
  // edges sit under overlay chrome (e.g. the conversation topbar covers
  // the transcript's top strip even though the scrollport rect starts
  // at y=0), and a wheel dispatched onto that overlay never reaches
  // the scrollport (measured live on the preserved stageE profile:
  // y=1/8/40 hit conversation-topbar, thread scrollTop delta 0;
  // y=120/400 over card content scrolled -400). A center-of-host point
  // can equally land on an unrelated nested scroller, so keep the
  // target's column but never within the outer quarter of the host.
  const centerX = rect ? Math.round((rect.left + rect.right) / 2)
    : (typeof info?.x === "number" ? info.x : Math.round((vr.left + vr.right) / 2));
  const insetClamp = (v, lo, hi) => {
    const span = hi - lo;
    if (!(span > 2)) return Math.round((lo + hi) / 2);
    const inset = Math.floor(span / 4);
    return Math.min(Math.max(v, lo + inset), hi - inset);
  };
  const x = insetClamp(centerX, Math.round(vr.left), Math.round(vr.right));
  const y = insetClamp(centerY, Math.round(vr.top), Math.round(vr.bottom));
  await driver.realWheel(x, y, deltaY).catch(() => null);
  // Pace only: a short interval so the scroller can leave the
  // follow-bottom state before the next settle measurement.
  await new Promise((resolve) => setTimeout(resolve, 50));
  return { ticked: true, reason: "wheel", deltaY, x, y };
}

async function realClickIn(driver, expression, surface, timeoutMs = UI_TIMEOUT, observer = null, beforePointer = null) {
  emitPhase(observer, { phase: "stable-wait-start", surface });
  let info = null;
  let prevSig = null;
  const sigTrail = [];
  // Settle is measure-only: no poll in this function ever scrolls
  // programmatically. __orgInfo's scrollIntoView fallback re-engages
  // transcript follow-bottom within a frame (measured live: scrollTop
  // snapped back) and can shift the virtualized list under the sampled
  // rect between poll and pointer. Navigation is real wheel input to
  // the target's own scrollport only (wheelTickTowardInView).
  const measureExpr = `(() => { ${RESOLVER} __orgNoScroll = true; return (() => { ${expression} })(); })()`;
  const identitySig = (v) => JSON.stringify(v?.identity ?? null);
  let navBlockedReason = null;
  // Assigned at the stability phase; read by the pinned pre-dispatch gate
  // after the try/catch, so it must outlive the try block (null until set).
  let stabilityDeadline = null;
  let pinnedIdentitySig = null;
  let pinnedStableInfo = null;
  let pinnedMismatchInfo = null;
  let deadlineExpiredInReacquire = false;
  try {
    await waitFor(async () => {
      info = await driver.evaluate(measureExpr).catch(() => null);
      if (info?.found && (info.inViewport === false || info.hitOk === false)) {
        const tick = await wheelTickTowardInView(driver, info);
        if (tick.ticked) {
          info = await driver.evaluate(measureExpr).catch(() => info);
        } else if (tick.reason !== "already-visible" && tick.reason !== "no-scrollable-ancestor" && tick.reason !== "no-wheel-seam") {
          // A real scrollport owns the target but cannot consume
          // toward it (boundary / overscroll-contain): fail closed
          // with that explicit reason instead of waiting out the
          // deadline silently.
          navBlockedReason = tick.reason;
          return true;
        }
        // No consumable scrollport (or no wheel seam): the target may
        // still mount or move into view through the public streaming
        // path, so keep measuring until the existing deadline; the
        // deadline gap below still fails closed. Never program-scroll.
      }
      // Not settled while the center is unreachable: edge-clipped
      // (center outside the clip) or occluded by overlay chrome
      // (fullyVisible but hitOk=false, measured live under the topbar
      // strip). Keep ticking above until hitOk; exiting settle on
      // geometry alone strands the stable phase waiting out the full
      // deadline for a hitOk that can never arrive at that rect.
      return Boolean(info?.found && info.inViewport !== false && info.hitOk === true);
    }, timeoutMs, surface);
    if (navBlockedReason) {
      throw await clickGap(driver, surface, `wheel navigation blocked (${navBlockedReason}; pointer not delivered)`, info);
    }
    emitPhase(observer, { phase: "settle-done", surface, identity: info?.identity ?? null });
    // Seed the stability pair with settle's last observation instead of
    // re-polling it back-to-back as sample one (see STABILITY_POLL_MS):
    // the first comparing poll still waits out the ≥25ms cadence after
    // this receipt, so the counted pair spans the same interval as the
    // original two stability polls and identity is still compared exactly.
    let seedInfo = seedableInfo(info) ? info : null;
    let seedAtMs = seedInfo ? Date.now() : null;
    let prevIdentity = seedInfo ? identitySig(seedInfo) : null;
    if (seedInfo) {
      prevSig = geometrySig(seedInfo);
      if (sigTrail[sigTrail.length - 1] !== prevSig) { sigTrail.push(prevSig); if (sigTrail.length > 8) sigTrail.shift(); }
    }
    // Stability -> bind -> final verify, re-entered only when verify
    // still resolves to the SAME identity at a drifted rect (a running
    // card's own status/layout updates shift it by more than the ±2px
    // verify tolerance while the bind await runs; observed live at
    // rotation-worker-12). Re-stabilizing re-earns exact-coordinate
    // verify at the new rect inside this phase's existing deadline;
    // the ±2px final-hit tolerance is unchanged, and any identity
    // change (different message/dock key, panel flip) still fails
    // immediately with zero pointer delivery.
    // One narrow extension of the same loop: a Task card that earned
    // stability in view and is then walked FULLY out of the viewport
    // before verify (newly appended cards pushing it above the fold;
    // observed live: stable hv-task-1 at 563,100, verify re-measure at
    // y=-131) re-acquires through the same real-wheel poll path below,
    // under this ORIGINAL deadline, with its full identity PINNED: no
    // unverified new identity becomes the target, no stale pointer.
    // Every other verify mismatch still fails closed immediately.
    stabilityDeadline = Date.now() + timeoutMs;
    // Pinned full identity/scalars of the stable Task card for the one
    // eligible offscreen verify shape; null until that shape is seen.
    for (;;) {
      let seedPending = seedInfo !== null;
      await waitFor(async () => {
        if (seedPending) {
          seedPending = false;
          await waitForSeedInterval(seedAtMs, stabilityDeadline);
        }
        info = await driver.evaluate(measureExpr).catch(() => null);
        // Pinned reacquisition guards, BEFORE any wheel: a poll resolving
        // to a different (or missing) identity than the pinned stable Task
        // card, or a poll beginning past the ORIGINAL deadline, stops the
        // wait now — the throws after waitFor fail closed with no new
        // wheel and no pointer. (waitFor cannot see crossings inside this
        // async predicate, so the deadline is re-checked at every await seam.)
        if (pinnedIdentitySig !== null && info?.found && identitySig(info) !== pinnedIdentitySig) { pinnedMismatchInfo = info; return true; }
        if (pinnedIdentitySig !== null && Date.now() >= stabilityDeadline) { deadlineExpiredInReacquire = true; return true; }
        if (info?.found && (info.inViewport === false || info.hitOk === false)) {
          // Reachability is re-earned, not inherited from settle: a card
          // that settled in view can be walked back out of it while this
          // phase measures (follow-bottom re-pin after streaming resumes;
          // live sigTrail 407 -> 330 -> 253 -> 176 -> 47 -> -566 with
          // zero wheel ticks and a burned full deadline). The same
          // canonical wheel-to-own-scrollport tick re-engages here,
          // bounded by this loop's existing deadline; identity is never
          // reset by navigation itself -- the polls below still require
          // the SAME sig+identity twice before any pointer delivery.
          const tick = await wheelTickTowardInView(driver, info);
          if (tick.ticked) {
            info = await driver.evaluate(measureExpr).catch(() => info);
            // Post-wheel re-evaluate: a flip or a deadline crossing inside
            // the wheel/pace/re-evaluate awaits stops the wait now — no
            // further wheel, no stability credit, no pointer.
            if (pinnedIdentitySig !== null && info?.found && identitySig(info) !== pinnedIdentitySig) { pinnedMismatchInfo = info; return true; }
            if (pinnedIdentitySig !== null && Date.now() >= stabilityDeadline) { deadlineExpiredInReacquire = true; return true; }
          } else if (tick.reason !== "already-visible" && tick.reason !== "no-scrollable-ancestor" && tick.reason !== "no-wheel-seam") {
            navBlockedReason = tick.reason;
            return true;
          }
        }
        if (!info?.found || info.inViewport === false || !info.hitOk) { prevSig = null; prevIdentity = null; return false; }
        const sig = `${Math.round(info.x)},${Math.round(info.y)},${Math.round(info.w ?? 0)},${Math.round(info.h ?? 0)}`;
        const ident = identitySig(info);
        if (sig === prevSig && ident === prevIdentity) return true;
        if (sigTrail[sigTrail.length - 1] !== sig) { sigTrail.push(sig); if (sigTrail.length > 8) sigTrail.shift(); }
        prevSig = sig;
        prevIdentity = ident;
        return false;
      }, Math.max(0, stabilityDeadline - Date.now()), surface);
      if (navBlockedReason) {
        throw await clickGap(driver, surface, `wheel navigation blocked (${navBlockedReason}; pointer not delivered)`, info);
      }
      // Pinned reacquisition: the stability predicate may have earned its
      // pair only in a post-wheel re-evaluate that landed past the ORIGINAL
      // deadline (waitFor checks time only before each async predicate).
      // Fail closed before any bind/verify/pointer begins.
      if (pinnedIdentitySig !== null && (deadlineExpiredInReacquire || Date.now() >= stabilityDeadline)) {
        throw await clickGap(driver, surface, `target identity changed after stable-ready (no-scroll re-measure mismatch; cause=offscreen-deadline-expired; pointer not delivered) stableIdentity=${JSON.stringify(identityScalars(pinnedStableInfo ?? info))} verifyIdentity=${JSON.stringify(identityScalars(info))} pinnedIdentity=${pinnedIdentitySig} sigTrail=${JSON.stringify(sigTrail)}`,
          info);
      }
      // Pinned offscreen reacquisition: any poll that resolves to a
      // different identity fails closed here, before the bind/verify of
      // this round — an unverified identity never becomes the target.
      if (pinnedMismatchInfo) {
        throw await clickGap(driver, surface, `target identity changed after stable-ready (no-scroll re-measure mismatch; cause=identity-changed; pointer not delivered) stableIdentity=${JSON.stringify(identityScalars(pinnedStableInfo ?? info))} verifyIdentity=${JSON.stringify(identityScalars(pinnedMismatchInfo))} pinnedIdentity=${pinnedIdentitySig} sigTrail=${JSON.stringify(sigTrail)}`,
          pinnedMismatchInfo);
      }
      // Diagnostic/CDP bind using the already-stable identity runs BEFORE
      // the final no-scroll verify, so an identity flip during the bind
      // await is caught by verify (verify remains the last check before
      // pointer delivery; no extra verify/retry/budget).
      if (beforePointer) await beforePointer(info);
      // Pinned reacquisition: the async bind may have crossed the ORIGINAL
      // deadline (waitFor cannot see inside this await). No verify read or
      // pointer may begin past it.
      if (pinnedIdentitySig !== null && Date.now() >= stabilityDeadline) {
        throw await clickGap(driver, surface, `target identity changed after stable-ready (no-scroll re-measure mismatch; cause=offscreen-deadline-expired; pointer not delivered) stableIdentity=${JSON.stringify(identityScalars(pinnedStableInfo ?? info))} verifyIdentity=${JSON.stringify(identityScalars(info))} pinnedIdentity=${pinnedIdentitySig} sigTrail=${JSON.stringify(sigTrail)}`,
          info);
      }
      // Final no-scroll verification immediately before pointer delivery:
      // the element under the stable center must still resolve to the same
      // identity. A mismatch is an explicit failure, never a masked retry
      // click at stale coordinates. This read does not scroll.
      const verify = await driver.evaluate(measureExpr).catch(() => null);
      // ±2px tolerance: entrance animations (editor sheet slide/scale) move
      // the target subpixel amounts between the stable polls and this final
      // read (observed live: stable 394,685 vs verify 393,685, same identity,
      // hitOk at the verify point). Identity must still match exactly and the
      // verify point must still hit-test the target; the click below uses the
      // verify coordinates, never the stale stable ones.
      const verifyOk = Boolean(verify?.found && verify.hitOk && verify.inViewport !== false
        && identitySig(verify) === identitySig(info)
        && Math.abs(Math.round(verify.x) - Math.round(info.x)) <= 2 && Math.abs(Math.round(verify.y) - Math.round(info.y)) <= 2);
      emitPhase(observer, {
        phase: verifyOk ? "verify-ok" : "verify-mismatch", surface,
        identity: verify?.identity ?? null, expectedIdentity: info?.identity ?? null,
        rect: verify ? { x: Math.round(verify.x), y: Math.round(verify.y) } : null,
        expectedRect: { x: Math.round(info.x), y: Math.round(info.y) },
      });
      if (verifyOk && pinnedIdentitySig !== null && Date.now() >= stabilityDeadline) { deadlineExpiredInReacquire = true; }
      if (verifyOk && !deadlineExpiredInReacquire) { info = verify; break; }
      const sameIdentityDrift = Boolean(verify?.found && verify.hitOk && verify.inViewport !== false
        && identitySig(verify) === identitySig(info));
      if (sameIdentityDrift && Date.now() < stabilityDeadline) {
        // Re-seed from the verify observation itself (same identity,
        // drifted rect, already hit-tested): verify just measured the new
        // rect, so the re-stability pair compares its next poll against
        // it after the same ≥25ms cadence instead of spending a duplicate
        // back-to-back poll re-measuring the verify rect.
        seedInfo = verify;
        seedAtMs = Date.now();
        prevSig = geometrySig(verify);
        // A pinned offscreen reacquisition never re-binds prevIdentity to
        // the verify observation: the pinned sig stays the compare target.
        prevIdentity = pinnedIdentitySig !== null ? pinnedIdentitySig : identitySig(verify);
        if (sigTrail[sigTrail.length - 1] !== prevSig) { sigTrail.push(prevSig); if (sigTrail.length > 8) sigTrail.shift(); }
        continue;
      }
      // Fully offscreen at verify, SAME pinned Task card: re-enter this
      // same loop under the ORIGINAL deadline. The poll predicate re-engages
      // the existing real-wheel path and re-earns a fresh two-sample pair;
      // pinnedIdentitySig (checked there on every poll) keeps any flipped
      // identity from becoming the target. seedInfo stays null, so the
      // offscreen verify observation never counts as a stability sample.
      if (offscreenReacquireEligible(info, verify, identitySig) && Date.now() < stabilityDeadline) {
        pinnedIdentitySig = identitySig(info);
        pinnedStableInfo = info;
        seedInfo = null;
        seedAtMs = null;
        prevSig = null;
        prevIdentity = null;
        const offscreenSig = geometrySig(verify);
        if (sigTrail[sigTrail.length - 1] !== offscreenSig) { sigTrail.push(offscreenSig); if (sigTrail.length > 8) sigTrail.shift(); }
        continue;
      }
      const cause = deadlineExpiredInReacquire || offscreenReacquireEligible(info, verify, identitySig)
        ? "offscreen-deadline-expired"
        : verifyMismatchCause(info, verify, identitySig);
      throw await clickGap(driver, surface, `target identity changed after stable-ready (no-scroll re-measure mismatch; cause=${cause}; pointer not delivered) stableIdentity=${JSON.stringify(identityScalars(info))} verifyIdentity=${JSON.stringify(identityScalars(verify))}${pinnedIdentitySig !== null ? ` pinnedIdentity=${pinnedIdentitySig}` : ""} stableRect=${Math.round(info.x)},${Math.round(info.y)} sigTrail=${JSON.stringify(sigTrail)}`,
        verify);
    }
  } catch (error) {
    if (error?.name === "ContractGap" || /no-scroll re-measure mismatch/.test(String(error?.message ?? ""))) throw error;
    throw await clickGap(driver, surface, "target never became clickable", info, `sigTrail=${JSON.stringify(sigTrail)}`);
  }
  if (info?.pressDisabled === true || info?.disabled === true) {
    // A disabled native button never activates: Chromium fires
    // pointer events but suppresses compatibility mouse/click
    // events, so delivering the press would record a misleading
    // seen-0. Fail closed with the pressability fact instead.
    throw await clickGap(driver, surface, "target is press-disabled (disabled native button produces no click activation; pointer not delivered)", info, `sigTrail=${JSON.stringify(sigTrail)}`);
  }
  emitPhase(observer, {
    phase: "stable-ready", surface,
    rect: { x: Math.round(info.x), y: Math.round(info.y), w: Math.round(info.w ?? 0), h: Math.round(info.h ?? 0) },
    hitOk: info.hitOk === true,
    disabled: info.disabled === true,
    outcome: info.outcome ?? null,
    hitChain: Array.isArray(info.hitChain) ? info.hitChain.slice(0, 3) : null,
    identity: info.identity ?? null,
    sigTrail: [...sigTrail],
  });
  // Pinned reacquisition, last gate: no pointer may BEGIN after the
  // ORIGINAL stability deadline, even when the crossing landed between
  // the final verify and dispatch (async bind/verify/observer windows).
  if (pinnedIdentitySig !== null && stabilityDeadline !== null && Date.now() >= stabilityDeadline) {
    throw await clickGap(driver, surface, `target identity changed after stable-ready (no-scroll re-measure mismatch; cause=offscreen-deadline-expired; pointer not delivered) stableIdentity=${JSON.stringify(identityScalars(pinnedStableInfo ?? info))} verifyIdentity=${JSON.stringify(identityScalars(info))} pinnedIdentity=${pinnedIdentitySig} sigTrail=${JSON.stringify(sigTrail)}`,
      info);
  }
  emitPhase(observer, { phase: "pointer-call", surface });
  await driver.realClick(info.x, info.y);
  emitPhase(observer, { phase: "pointer-done", surface });
  return info;
}

// ---------------------------------------------------------------------------
// Click-receipt diagnostic (explicit opt-in only, harness-only)
// ---------------------------------------------------------------------------
// Passive capture-phase listeners for mousedown/mouseup/click installed
// ONLY around one explicit diagnostic probe, then always removed. Capture
// records that pointer events reached the document and whether the event
// target resolved to the stable target identity; it does NOT prove a React
// onClick handler was invoked. Receipt (event at target) and visible store
// effect (target card .is-panel-open / active work-panel tab) are assessed
// and reported separately. No message body or secret is collected; event
// descriptions are bounded class/id scalars only. The default
// non-diagnostic path installs nothing and is unchanged.
export const CLICK_DIAGNOSTIC_LIMITS = Object.freeze({
  MAX_EVENTS: 24,
  MAX_AGE_MS: 30_000,
  POST_WAIT_MS: 2_000,
  COUNT_SATURATION: 1_000_000,
  TOKEN_PREFIX: "__orgClickDiag_",
});

function boundedText(value, max) {
  return typeof value === "string" ? value.slice(0, max) : null;
}

// Pure assessment: receipt vs visible effect, kept separate by design.
// receipt: "target" | "other-target" | "none" | "disabled-target" |
//   "disabled-no-event" (complete evidence, zero events, and the stable
//   target itself was press-disabled: a disabled native button produces
//   no compatibility mouse/click events, so seen-0 there is expected
//   browser behavior, not an input-delivery failure) |
//   "indeterminate" (record evidence cannot support a receipt claim: install
//   failed, record missing/read failed, or bind missing/mismatched)
// visibleEffect: "target-panel-open" | "other-panel" | "none" | "timeout"
// evidenceCompleteness: "complete" (no drops, armed record read back) |
//   "partial" (drops counted by reason) | "indeterminate" (reasons below).
// Legacy callers passing only events (no install/read/bind evidence) keep
// the old receipt logic and get completeness derived from the events plus
// any recordSnapshot supplied; indeterminate is reserved for explicit
// negative evidence (installOk/readOk/bindOk === false, snapshot unarmed
// when a bind was expected, or snapshot bound to another messageId).
export function assessClickDiagnostic({ stableIdentity = null, stableMessageId = null, events = [], pre = null, post = null, postTimedOut = false, recordSnapshot = null, installOk = null, readOk = null, bindOk = null } = {}) {
  const expectedId = stableMessageId ?? stableIdentity?.messageId ?? null;
  const expectedDockRowKey = stableIdentity?.dockRowKey ?? null;
  const expectedDockDelegationId = stableIdentity?.dockDelegationId ?? (expectedDockRowKey?.startsWith("delegation:") ? expectedDockRowKey.slice("delegation:".length) : null);
  const snap = recordSnapshot && typeof recordSnapshot === "object" ? recordSnapshot : null;
  const count = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.min(Math.floor(v), CLICK_DIAGNOSTIC_LIMITS.COUNT_SATURATION) : 0);
  const droppedOverCapacity = count(snap?.droppedOverCapacity);
  const droppedExpired = count(snap?.droppedExpired);
  const droppedUnarmed = count(snap?.droppedUnarmed);
  const storedEventCount = snap ? count(snap.storedEventCount ?? snap.events?.length ?? events?.length) : null;
  const seenEventCount = snap ? count(snap.seenEventCount ?? (storedEventCount ?? 0) + droppedOverCapacity + droppedExpired + droppedUnarmed) : null;
  const evidenceReasons = [];
  if (installOk === false) evidenceReasons.push("install-failed");
  if (readOk === false) evidenceReasons.push("record-missing");
  if (bindOk === false) evidenceReasons.push("bind-failed");
  if (snap && expectedId && snap.armed === true && snap.boundMessageId != null && snap.boundMessageId !== expectedId) evidenceReasons.push("bind-mismatch");
  if (snap && expectedId && snap.armed === true && snap.boundMessageId == null) evidenceReasons.push("bind-missing");
  if (snap && expectedDockRowKey && snap.armed === true && snap.boundDockRowKey != null && snap.boundDockRowKey !== expectedDockRowKey) evidenceReasons.push("bind-mismatch");
  if (snap && expectedDockRowKey && snap.armed === true && snap.boundDockRowKey == null) evidenceReasons.push("bind-missing");
  if (snap && snap.armed === false && bindOk !== false && (expectedId || expectedDockRowKey || bindOk === true)) evidenceReasons.push("bind-missing");
  const anyDrops = droppedOverCapacity + droppedExpired + droppedUnarmed > 0;
  let evidenceCompleteness = "complete";
  if (evidenceReasons.length > 0) evidenceCompleteness = "indeterminate";
  else if (anyDrops) evidenceCompleteness = "partial";
  const safeEvents = (Array.isArray(events) ? events : []).slice(0, CLICK_DIAGNOSTIC_LIMITS.MAX_EVENTS);
  const clickEvents = safeEvents.filter((e) => e && e.type === "click");
  const hasClick = clickEvents.length > 0;
  const targetClick = clickEvents.find((e) => e.matchesStable === true) ?? null;
  const disabledClick = clickEvents.find((e) => e.disabled === true) ?? null;
  let receipt = "none";
  if (evidenceCompleteness === "indeterminate") receipt = "indeterminate";
  else if (targetClick && disabledClick && targetClick === disabledClick) receipt = "disabled-target";
  else if (targetClick) receipt = "target";
  else if (disabledClick) receipt = "disabled-target";
  else if (hasClick) receipt = "other-target";
  else if (seenEventCount === 0 && (stableIdentity?.pressDisabled === true || stableIdentity?.disabled === true)) receipt = "disabled-no-event";
  const postOpenId = post?.panelOpenMessageId ?? null;
  const postTabLabel = boundedText(post?.activeTabLabel, 120);
  const postActiveTabId = boundedText(post?.activeTabId, 300);
  const postTabDelegationId = postActiveTabId?.startsWith("subagent:") ? postActiveTabId.slice("subagent:".length) : null;
  let visibleEffect = "none";
  if (postTimedOut) visibleEffect = "timeout";
  else if (expectedId && postOpenId === expectedId) visibleEffect = "target-panel-open";
  else if (expectedDockDelegationId && postTabDelegationId === expectedDockDelegationId) visibleEffect = "target-panel-open";
  else if (expectedDockRowKey && !expectedDockDelegationId && postOpenId) visibleEffect = "other-panel";
  else if (postOpenId || postTabLabel) visibleEffect = "other-panel";
  return {
    receipt,
    visibleEffect,
    // Explicitly never claimed: capture cannot prove handler invocation.
    handlerInvoked: "not-proven-by-capture",
    expectedMessageId: expectedId,
    expectedDockRowKey,
    expectedDockDelegationId,
    stableIdentity: stableIdentity ?? null,
    eventCount: safeEvents.length,
    clickCount: clickEvents.length,
    events: safeEvents,
    pre: pre ?? null,
    post: post ?? null,
    postTimedOut: postTimedOut === true,
    evidenceCompleteness,
    evidenceReasons,
    seenEventCount: seenEventCount ?? safeEvents.length + droppedOverCapacity + droppedExpired + droppedUnarmed,
    storedEventCount: storedEventCount ?? safeEvents.length,
    droppedOverCapacity,
    droppedExpired,
    droppedUnarmed,
    armed: snap ? snap.armed === true : null,
    boundMessageId: snap?.boundMessageId ?? null,
    boundDockRowKey: snap?.boundDockRowKey ?? null,
    installedAtEpochMs: typeof snap?.installedAtEpochMs === "number" ? snap.installedAtEpochMs : null,
    boundAtEpochMs: typeof snap?.boundAtEpochMs === "number" ? snap.boundAtEpochMs : null,
  };
}

export function clickDiagnosticInstallScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const describe = (node) => node ? {
      tag: node.tagName ?? null,
      cls: (node.getAttribute?.("class") ?? "").slice(0, 80),
      messageId: node.closest?.(".subagent-task[data-message-id]")?.getAttribute("data-message-id") ?? null,
      dockRowKey: node.closest?.(".subagent-dock-row")?.getAttribute?.("data-dock-row-key") ?? null,
      dockRowMain: Boolean(node.closest?.(".subagent-dock-row-main")),
      disabled: node.disabled === true || node.closest?.("button")?.disabled === true,
    } : null;
    const sat = ${CLICK_DIAGNOSTIC_LIMITS.COUNT_SATURATION};
    const bump = (key) => { rec[key] = Math.min(sat, (rec[key] ?? 0) + 1); };
    const rec = { token: tok, events: [], installedAt: Date.now(), installedAtEpochMs: Date.now(), seenEventCount: 0, droppedOverCapacity: 0, droppedExpired: 0, droppedUnarmed: 0, armed: false, boundMessageId: null, boundDockRowKey: null, boundAtEpochMs: null, expectedMessageId: null, expectedDockRowKey: null };
    const onEvent = (ev) => {
      bump("seenEventCount");
      if (!rec.armed) { bump("droppedUnarmed"); return; }
      if (Date.now() - rec.installedAt > ${CLICK_DIAGNOSTIC_LIMITS.MAX_AGE_MS}) { bump("droppedExpired"); return; }
      if (rec.events.length >= ${CLICK_DIAGNOSTIC_LIMITS.MAX_EVENTS}) { bump("droppedOverCapacity"); return; }
      const t = ev.target;
      const dockRowKey = t?.closest?.(".subagent-dock-row")?.getAttribute?.("data-dock-row-key") ?? null;
      const taskRow = t?.closest?.(".subagent-task[data-message-id]") ?? null;
      const btn = t?.closest?.("button");
      rec.events.push({
        type: ev.type,
        atEpochMs: Date.now(),
        x: Math.round(ev.clientX ?? 0),
        y: Math.round(ev.clientY ?? 0),
        button: typeof ev.button === "number" ? ev.button : null,
        target: describe(t),
        stableMessageId: t?.closest?.(".subagent-task[data-message-id]")?.getAttribute("data-message-id") ?? null,
        dockRowKey,
        matchesStable: Boolean(rec.expectedDockRowKey && dockRowKey === rec.expectedDockRowKey) || Boolean(!rec.expectedDockRowKey && taskRow && rec.expectedMessageId && taskRow.getAttribute("data-message-id") === rec.expectedMessageId),
        dockRowMain: Boolean(t?.closest?.(".subagent-dock-row-main")),
        disabled: btn?.disabled === true || t?.disabled === true,
        defaultPrevented: ev.defaultPrevented === true,
      });
    };
    rec.handler = onEvent;
    for (const type of ["mousedown", "mouseup", "click"]) {
      document.addEventListener(type, onEvent, { capture: true, passive: true });
    }
    window[tok] = rec;
    return true;
  })()`;
}

export function clickDiagnosticCleanupScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const rec = window[tok];
    if (!rec) return { removed: false, remaining: false };
    for (const type of ["mousedown", "mouseup", "click"]) {
      document.removeEventListener(type, rec.handler, { capture: true });
    }
    delete window[tok];
    return { removed: true, remaining: Boolean(window[tok]) };
  })()`;
}

export function clickDiagnosticReadScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const rec = window[tok];
    if (!rec) return null;
    return { token: rec.token, events: rec.events.slice(0, ${CLICK_DIAGNOSTIC_LIMITS.MAX_EVENTS}), installedAtEpochMs: rec.installedAtEpochMs ?? rec.installedAt ?? null, boundAtEpochMs: rec.boundAtEpochMs ?? null, boundMessageId: rec.boundMessageId ?? rec.expectedMessageId ?? null, boundDockRowKey: rec.boundDockRowKey ?? rec.expectedDockRowKey ?? null, armed: rec.armed === true, seenEventCount: rec.seenEventCount ?? rec.events.length, storedEventCount: rec.events.length, droppedOverCapacity: rec.droppedOverCapacity ?? 0, droppedExpired: rec.droppedExpired ?? 0, droppedUnarmed: rec.droppedUnarmed ?? 0 };
  })()`;
}
export function clickDiagnosticBindScript(token, messageId, dockRowKey = null) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const rec = window[tok];
    if (!rec) return false;
    rec.expectedMessageId = ${JSON.stringify(messageId ?? null)};
    rec.boundMessageId = rec.expectedMessageId;
    rec.expectedDockRowKey = ${JSON.stringify(dockRowKey ?? null)};
    rec.boundDockRowKey = rec.expectedDockRowKey;
    rec.boundAtEpochMs = Date.now();
    rec.armed = true;
    return true;
  })()`;
}

const CLICK_DIAG_PANEL_PROBE = `(() => {
  const openRow = document.querySelector(".subagent-task.is-panel-open[data-message-id]");
  const activeTab = document.querySelector(".work-panel-tab.active") ?? document.querySelector(".work-panel-tab [aria-selected='true']");
  const activeWrap = activeTab?.classList?.contains("work-panel-tab") ? activeTab : activeTab?.closest?.(".work-panel-tab");
  return {
    panelOpenMessageId: openRow?.getAttribute("data-message-id") ?? null,
    panelOpenPresent: Boolean(openRow),
    activeTabLabel: (activeWrap?.querySelector(".work-panel-tab-label")?.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 120) || null,
    activeTabId: activeWrap?.getAttribute("data-work-panel-tab-id") ?? null,
  };
})()`;
let clickDiagSeq = 0;

// Run fn() (the caller's existing real pointer click) under passive capture.
// Install happens just before fn and removal in finally (success, failure,
// timeout). The post-click panel read is a bounded poll (POST_WAIT_MS).
// A timeout of the post read is recorded, never retried with another click.
export async function withClickDiagnostic(driver, { stableIdentity = null, stableMessageId = null, stableIdentityRef = null, onInstalled = null, onAssessment = null, run, postWaitMs } = {}) {
  if (typeof run !== "function") throw new TypeError("withClickDiagnostic requires run");
  const token = `${CLICK_DIAGNOSTIC_LIMITS.TOKEN_PREFIX}${Date.now()}_${++clickDiagSeq}`;
  let expectedId = stableMessageId ?? stableIdentity?.messageId ?? stableIdentityRef?.value?.messageId ?? null;
  let expectedDockRowKey = stableIdentity?.dockRowKey ?? stableIdentityRef?.value?.dockRowKey ?? null;
  const waitMs = typeof postWaitMs === "number" && postWaitMs >= 0
    ? Math.min(postWaitMs, CLICK_DIAGNOSTIC_LIMITS.POST_WAIT_MS)
    : CLICK_DIAGNOSTIC_LIMITS.POST_WAIT_MS;
  let installed = false;
  let pre = null;
  let events = [];
  let runError = null;
  let post = null;
  let postTimedOut = false;
  let cleaned = null;
  let bindOk = null;
  let readOk = null;
  let recordSnapshot = null;
  try {
    installed = await driver.evaluate(clickDiagnosticInstallScript(token)).catch(() => false);
    if (installed) {
      try { onInstalled?.(token); } catch { /* diagnostic only */ }
      bindOk = await driver.evaluate(clickDiagnosticBindScript(token, expectedId, expectedDockRowKey)).catch(() => false) === true;
      pre = await driver.evaluate(CLICK_DIAG_PANEL_PROBE).catch(() => null);
    }
    try {
      await run();
    } catch (error) {
      runError = String(error?.message ?? error).slice(0, 300);
      // Capture-precise post read (still under the installed listener):
      // a failed click (e.g. verify mismatch, pointer never delivered)
      // must still yield its diagnostic record, not an empty one.
      if (installed) {
        expectedId = expectedId ?? stableIdentityRef?.value?.messageId ?? null;
        post = await driver.evaluate(CLICK_DIAG_PANEL_PROBE).catch(() => null);
        recordSnapshot = await driver.evaluate(clickDiagnosticReadScript(token)).catch(() => null);
        readOk = recordSnapshot !== null && typeof recordSnapshot === "object";
        events = Array.isArray(recordSnapshot?.events) ? recordSnapshot.events : [];
      }
      throw error;
    }
    if (installed) {
      expectedId = expectedId ?? stableIdentityRef?.value?.messageId ?? null;
      expectedDockRowKey = expectedDockRowKey ?? stableIdentityRef?.value?.dockRowKey ?? null;
      const dockDelegationId = expectedDockRowKey?.startsWith("delegation:") ? expectedDockRowKey.slice("delegation:".length) : null;
      const deadline = Date.now() + waitMs;
      for (;;) {
        post = await driver.evaluate(CLICK_DIAG_PANEL_PROBE).catch(() => null);
        const settled = Boolean(expectedId && post?.panelOpenMessageId === expectedId)
          || Boolean(dockDelegationId && post?.activeTabId === `subagent:${dockDelegationId}`)
          || Boolean(!expectedId && !expectedDockRowKey && post?.panelOpenMessageId);
        if (settled) break;
        if (Date.now() >= deadline) { postTimedOut = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      recordSnapshot = await driver.evaluate(clickDiagnosticReadScript(token)).catch(() => null);
      readOk = recordSnapshot !== null && typeof recordSnapshot === "object";
      events = Array.isArray(recordSnapshot?.events) ? recordSnapshot.events : [];
    }
  } finally {
    if (installed) {
      cleaned = await driver.evaluate(clickDiagnosticCleanupScript(token)).catch(() => null);
    }
    // Deliver the assessment even when run() threw: callers retaining
    // bounded diagnostic records must not lose the failure-path record.
    try {
      const effectiveIdentity = stableIdentity ?? stableIdentityRef?.value ?? null;
      const finalExpected = expectedId ?? effectiveIdentity?.messageId ?? null;
      const assessment = assessClickDiagnostic({ stableIdentity: effectiveIdentity, stableMessageId: finalExpected, events, pre, post, postTimedOut, recordSnapshot, installOk: installed === true, readOk, bindOk });
      onAssessment?.({
        token,
        installed: installed === true,
        cleaned: cleaned?.remaining === false ? true : cleaned?.removed === true ? cleaned.remaining !== true : null,
        runError,
        ...assessment,
      });
    } catch { /* diagnostic only */ }
  }
  const effectiveIdentity = stableIdentity ?? stableIdentityRef?.value ?? null;
  const assessment = assessClickDiagnostic({ stableIdentity: effectiveIdentity, stableMessageId: expectedId, events, pre, post, postTimedOut, recordSnapshot, installOk: installed === true, readOk, bindOk });
  return {
    token,
    installed: installed === true,
    cleaned: cleaned?.remaining === false ? true : cleaned?.removed === true ? cleaned.remaining !== true : null,
    runError,
    ...assessment,
  };
}
// ---------------------------------------------------------------------------
// S8 stop-action trace (opt-in, test-side only)
// ---------------------------------------------------------------------------
// One true UI stop press must prove what it did before the product waits
// for root settlement: either exactly one `agent.stopSubagents` invoke
// (through the renderer's existing `window.piDesktop.invoke` boundary,
// delegated to the original untouched and restored after the click) with
// the expected session/delegation and a distinguished resolved/rejected
// outcome, or a classified action failure (no request after proven click
// receipt, rejected request, wrong target, empty-target kernel no-op)
// raised immediately instead of a blind root-request wait. The wrapper
// never calls the stop API itself and never synthesizes a click; it only
// observes the one invoke the real button handler makes. No product
// diagnostics are added and nothing is installed on the default path.
const STOP_SUBAGENTS_CHANNEL = "pi-desktop/agent/stop-subagents";
// The kernel stop wait races completion against 5s
// (subagent-control.ts stopSubagentRecords), so a captured request that
// has produced no outcome after twice that bound is a proven no-outcome.
const STOP_ACTION_OUTCOME_WAIT_MS = 10_000;
const STOP_ACTION_TRACE_PREFIX = "__orgStopTrace_";
const STOP_ACTION_TRACE_MAX_RECORDS = 8;
let stopTraceSeq = 0;

function stopActionTraceInstallScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const CHANNEL = ${JSON.stringify(STOP_SUBAGENTS_CHANNEL)};
    const bridge = window.piDesktop;
    if (!bridge || typeof bridge.invoke !== "function") return false;
    const original = bridge.invoke;
    if (original.__orgStopTrace === true) return false;
    const rec = { token: tok, installedAtEpochMs: Date.now(), requests: [], outcomes: [], callCount: 0, delegatedCount: 0, droppedCount: 0 };
    const boundedIds = (v) => Array.isArray(v) ? v.filter((x) => typeof x === "string").slice(0, 4) : null;
    const boundedText = (v, n) => typeof v === "string" ? v.slice(0, n) : null;
    const wrapped = async (...args) => {
      if (args[0] !== CHANNEL) return original(...args);
      rec.callCount += 1;
      const seq = rec.callCount;
      const req = args[1] && typeof args[1] === "object" ? args[1] : {};
      const entry = {
        seq,
        atEpochMs: Date.now(),
        sessionId: typeof req.sessionId === "string" ? req.sessionId : null,
        delegationIds: boundedIds(req.delegationIds),
      };
      if (rec.requests.length < ${STOP_ACTION_TRACE_MAX_RECORDS}) rec.requests.push(entry); else rec.droppedCount += 1;
      rec.delegatedCount += 1;
      try {
        const result = await original(...args);
        let outcome;
        if (result && result.ok === false) {
          outcome = { seq, outcome: "rejected", pending: null, errorCode: typeof result.error?.code === "string" ? result.error.code : null, errorMessage: boundedText(result.error?.message ?? null, 160) };
        } else {
          outcome = { seq, outcome: "resolved", pending: boundedIds(result?.data?.pending), errorCode: null, errorMessage: null };
        }
        if (rec.outcomes.length < ${STOP_ACTION_TRACE_MAX_RECORDS}) rec.outcomes.push(outcome); else rec.droppedCount += 1;
        return result;
      } catch (error) {
        const outcome = { seq, outcome: "rejected", pending: null, errorCode: typeof error?.code === "string" ? error.code : null, errorMessage: boundedText(error instanceof Error ? error.message : String(error), 160) };
        if (rec.outcomes.length < ${STOP_ACTION_TRACE_MAX_RECORDS}) rec.outcomes.push(outcome); else rec.droppedCount += 1;
        throw error;
      }
    };
    wrapped.__orgStopTrace = true;
    try { bridge.invoke = wrapped; } catch { return false; }
    if (bridge.invoke !== wrapped) return false;
    rec.original = original;
    rec.wrapped = wrapped;
    window[tok] = rec;
    return true;
  })()`;
}

function stopActionTraceReadScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const rec = window[tok];
    if (!rec) return null;
    return {
      token: rec.token,
      installedAtEpochMs: rec.installedAtEpochMs ?? null,
      requests: rec.requests.slice(0, ${STOP_ACTION_TRACE_MAX_RECORDS}),
      outcomes: rec.outcomes.slice(0, ${STOP_ACTION_TRACE_MAX_RECORDS}),
      callCount: rec.callCount ?? 0,
      delegatedCount: rec.delegatedCount ?? 0,
      droppedCount: rec.droppedCount ?? 0,
    };
  })()`;
}

function stopActionTraceCleanupScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const rec = window[tok];
    if (!rec) return { restored: false, remaining: Boolean(window[tok]) };
    const bridge = window.piDesktop;
    let restored = false;
    if (bridge && bridge.invoke === rec.wrapped) {
      try { bridge.invoke = rec.original; } catch { /* reported via restored below */ }
      restored = bridge.invoke === rec.original;
    }
    delete window[tok];
    return { restored, remaining: Boolean(window[tok]) };
  })()`;
}

// Bounded stop-button + toast state at capture time. Scalars only: presence,
// disabled/spinner, row kind/key, and the visible toast text/class (the
// renderer's own error surface for a rejected stop). Marker string
// "__orgStopActionState" identifies this script in fake-driver tests.
function stopActionStateScript({ titleText = null, panel = false } = {}) {
  const panelExpr = JSON.stringify(PANEL_SCOPE);
  const titleExpr = titleText === null ? "null" : JSON.stringify(titleBoundaryPattern(titleText));
  return `(() => {
    const __orgStopActionState = true;
    void __orgStopActionState;
    const titleRe = ${titleExpr} === null ? null : new RegExp(${titleExpr});
    let row = null;
    let btn = null;
    if (${panel ? "true" : "false"}) {
      const panelEl = document.querySelector(${panelExpr});
      row = panelEl;
      btn = panelEl?.querySelector(".subagent-transcript-composer button.stop-btn, .subagent-transcript-composer button[aria-label^='Stop']") ?? null;
    } else {
      const rows = Array.from(document.querySelectorAll(".subagent-dock-row"));
      row = titleRe ? rows.find((r) => titleRe.test(r.textContent ?? "")) ?? null : null;
      btn = row?.querySelector("button.stop-btn, button[aria-label^='Stop']") ?? null;
    }
    const toast = document.querySelector(".toast");
    return {
      present: Boolean(btn),
      rowPresent: Boolean(row),
      rowKind: row?.getAttribute?.("data-kind") ?? null,
      dockRowKey: row?.getAttribute?.("data-dock-row-key") ?? null,
      disabled: btn?.disabled === true,
      spinner: Boolean(btn?.querySelector?.(".tool-spinner")),
      ariaLabel: typeof btn?.getAttribute?.("aria-label") === "string" ? btn.getAttribute("aria-label").slice(0, 80) : null,
      toastText: typeof toast?.textContent === "string" && toast.textContent.trim() ? toast.textContent.trim().replace(/\\s+/g, " ").slice(0, 160) : null,
      toastClass: typeof toast?.getAttribute?.("class") === "string" ? toast.getAttribute("class").slice(0, 80) : null,
    };
  })()`;
}

const STOP_ACTION_PROCEED = new Set(["request-pending", "request-resolved"]);

// Pure classification of one traced stop press. Only classifications that
// the captured evidence actually proves are marked proven; anything the
// boundary could not observe stays indeterminate and the caller falls
// back to the unchanged root-settlement wait. A resolved invoke with
// empty pending is only settled-empty when the stop UI shows it (button
// gone/disabled/spinning or row no longer active); a still-enabled active
// row after the bounded window is the kernel empty-target no-op. Receipt
// kinds are kept on the no-request result: disabled-target /
// disabled-no-event mean the press never activated (the realClickIn
// press-disabled guard normally fails earlier), distinct from a target
// receipt whose handler produced no invoke.
export function assessStopActionTrace({
  interceptInstalled = null,
  requests = [],
  outcomes = [],
  expectedSessionId = null,
  expectedDelegationId = null,
  receipt = null,
  evidenceCompleteness = null,
  uiState = null,
  emptyTargetWindowExpired = false,
  outcomeWaitExpired = false,
} = {}) {
  const safeRequests = Array.isArray(requests) ? requests : [];
  const safeOutcomes = Array.isArray(outcomes) ? outcomes : [];
  const base = {
    expectedSessionId: expectedSessionId ?? null,
    expectedDelegationId: expectedDelegationId ?? null,
    requestCount: safeRequests.length,
    request: safeRequests[0] ?? null,
    outcome: null,
  };
  if (interceptInstalled !== true) return { ...base, classification: "indeterminate", proven: false, reason: "intercept-unavailable" };
  if (safeRequests.length === 0) {
    const provenReceipt = ["target", "other-target", "disabled-target", "disabled-no-event"].includes(receipt)
      || (receipt === "none" && evidenceCompleteness === "complete");
    if (!provenReceipt) return { ...base, classification: "indeterminate", proven: false, reason: "receipt-unproven" };
    return {
      ...base,
      classification: "no-request",
      proven: true,
      reason: receipt === "disabled-target" || receipt === "disabled-no-event" ? receipt : "handler-no-invoke",
    };
  }
  if (safeRequests.length > 1) return { ...base, classification: "multiple-requests", proven: true, reason: "single-stop-action-invariant" };
  const req = safeRequests[0];
  const ids = Array.isArray(req.delegationIds) ? req.delegationIds : [];
  if (expectedSessionId && req.sessionId !== expectedSessionId) {
    return { ...base, classification: "wrong-target", proven: true, reason: "session-mismatch" };
  }
  if (expectedDelegationId) {
    if (!(ids.length === 1 && ids[0] === expectedDelegationId)) {
      return { ...base, classification: "wrong-target", proven: true, reason: "delegation-mismatch" };
    }
  } else if (ids.length !== 1) {
    return { ...base, classification: "wrong-target", proven: true, reason: "delegation-form" };
  }
  const outcome = safeOutcomes.find((o) => o?.seq === req.seq) ?? safeOutcomes[0] ?? null;
  if (!outcome) {
    return outcomeWaitExpired
      ? { ...base, classification: "request-no-outcome", proven: true }
      : { ...base, classification: "request-in-flight", proven: false };
  }
  if (outcome.outcome === "rejected") {
    return {
      ...base,
      classification: "request-rejected",
      proven: true,
      outcome: {
        outcome: "rejected",
        pending: null,
        errorCode: typeof outcome.errorCode === "string" ? outcome.errorCode : null,
        errorMessage: boundedText(outcome.errorMessage, 160),
      },
    };
  }
  const pending = Array.isArray(outcome.pending) ? outcome.pending.filter((x) => typeof x === "string").slice(0, 4) : null;
  const boundedOutcome = { outcome: "resolved", pending, errorCode: null, errorMessage: null };
  if (pending && pending.length > 0) {
    if (expectedDelegationId && !pending.includes(expectedDelegationId)) {
      return { ...base, classification: "wrong-target", proven: true, reason: "pending-mismatch", outcome: boundedOutcome };
    }
    return { ...base, classification: "request-pending", proven: true, outcome: boundedOutcome };
  }
  const settled = !uiState?.rowPresent || !uiState?.present || uiState?.disabled === true || uiState?.spinner === true
    || (uiState?.rowKind != null && uiState.rowKind !== "active");
  if (settled) return { ...base, classification: "request-resolved", proven: true, outcome: boundedOutcome };
  return emptyTargetWindowExpired
    ? { ...base, classification: "empty-target", proven: true, outcome: boundedOutcome }
    : { ...base, classification: "resolved-empty-awaiting-ui", proven: false, outcome: boundedOutcome };
}

// Attach already-captured stop detail (local stopTrace/surface/dock rows)
// to a later segment error (e.g. the root-request wait timing out after a
// successful click) so the segment record keeps the trace. Returns the same
// error; an error that already carries its own stopActionTrace (the click
// itself threw) is never overwritten. Detail is recorded on
// `error.stopSegmentDetail` only for non-null values.
export function withStopSegmentDetail(error, { sessionId = null, surface = null, dockRowsAtStop = null, stopTrace = null } = {}) {
  if (!error || typeof error !== "object") return error;
  const detail = {
    ...(sessionId != null ? { sessionId } : {}),
    ...(surface != null ? { surface } : {}),
    ...(dockRowsAtStop != null ? { dockRowsAtStop } : {}),
    ...(stopTrace != null ? { stopTrace } : {}),
  };
  if (Object.keys(detail).length) error.stopSegmentDetail = detail;
  if (stopTrace != null && !error.stopActionTrace) error.stopActionTrace = stopTrace;
  return error;
}

// Aggregate FAIL segments into one error that still carries every segment
// record, so runScenario's RESULT detail keeps stopTrace/session/surface
// evidence instead of only the one-line failure summary.
export function segmentFailuresError(segments) {
  const failures = (Array.isArray(segments) ? segments : []).filter((s) => s?.status === "FAIL");
  const error = new Error(`S8 segment failures: ${failures.map((s) => `${s.segment}: ${String(s.error).split("\n")[0]}`).join("; ")}`);
  error.segments = segments;
  error.failures = failures;
  return error;
}

function boundedStopUiState(uiState) {
  if (!uiState || typeof uiState !== "object") return null;
  return {
    present: uiState.present === true,
    rowPresent: uiState.rowPresent === true,
    rowKind: typeof uiState.rowKind === "string" ? uiState.rowKind : null,
    dockRowKey: typeof uiState.dockRowKey === "string" ? uiState.dockRowKey : null,
    disabled: uiState.disabled === true,
    spinner: uiState.spinner === true,
    ariaLabel: boundedText(uiState.ariaLabel, 80),
    toastText: boundedText(uiState.toastText, 160),
    toastClass: boundedText(uiState.toastClass, 80),
  };
}

// Run ONE existing real stop press (click fn, which internally performs
// the single realClickIn) under click capture plus the invoke-boundary
// trace, then classify. Proven action failures throw immediately with
// `error.stopActionTrace` attached; proven good actions and unproven
// (indeterminate) observations return the trace so the caller proceeds
// to the unchanged root-settlement assertion. Bounds are the existing
// click-diagnostic post window for no-request/empty-target UI evidence
// and STOP_ACTION_OUTCOME_WAIT_MS for a captured request's outcome.
async function runTracedStopClick(driver, {
  surfaceLabel,
  titleText = null,
  panel = false,
  expectedSessionId = null,
  expectedDelegationId = null,
  waitMsOverride = null,
  click,
}) {
  const waitMs = typeof waitMsOverride === "number" && waitMsOverride >= 0 && waitMsOverride < CLICK_DIAGNOSTIC_LIMITS.POST_WAIT_MS
    ? waitMsOverride
    : CLICK_DIAGNOSTIC_LIMITS.POST_WAIT_MS;
  const token = `${STOP_ACTION_TRACE_PREFIX}${Date.now()}_${++stopTraceSeq}`;
  const stateScript = stopActionStateScript({ titleText, panel });
  let installed = false;
  let cleaned = null;
  let traceRef = null;
  let diagAssessment = null;
  let diagToken = null;
  const stableRef = { value: null };
  const buildTrace = (extra) => ({
    surface: surfaceLabel,
    expectedSessionId: expectedSessionId ?? null,
    expectedDelegationId: extra.expectedDelegationId ?? expectedDelegationId ?? null,
    classification: extra.classification,
    proven: extra.proven === true,
    ...(extra.reason ? { reason: extra.reason } : {}),
    request: extra.request ?? null,
    requests: extra.requests ?? (extra.request ? [extra.request] : []),
    outcome: extra.outcome ?? null,
    receipt: diagAssessment?.receipt ?? null,
    evidenceCompleteness: diagAssessment?.evidenceCompleteness ?? null,
    uiState: boundedStopUiState(extra.uiState),
    interceptor: { installed: installed === true, cleaned: cleaned?.restored === true ? true : cleaned ? cleaned.restored === true : null },
    ...(extra.runError ? { runError: String(extra.runError).slice(0, 300) } : {}),
  });
  try {
    installed = await driver.evaluate(stopActionTraceInstallScript(token)).catch(() => false) === true;
    let clickError = null;
    try {
      const diag = await withClickDiagnostic(driver, {
        stableIdentityRef: stableRef,
        onInstalled: (t) => { diagToken = t; },
        onAssessment: (a) => { diagAssessment = a; },
        postWaitMs: 0,
        run: () => click(async (info) => {
          stableRef.value = info?.identity ?? null;
          if (diagToken) {
            await driver.evaluate(clickDiagnosticBindScript(diagToken, info?.identity?.messageId ?? null, info?.identity?.dockRowKey ?? null)).catch(() => null);
          }
        }),
      });
      diagAssessment = diag;
    } catch (error) {
      clickError = error;
    }
    const identityDelegationId = stableRef.value?.dockDelegationId
      ?? (typeof stableRef.value?.dockRowKey === "string" && stableRef.value.dockRowKey.startsWith("delegation:")
        ? stableRef.value.dockRowKey.slice("delegation:".length)
        : null);
    const effectiveExpectedDelegationId = expectedDelegationId ?? identityDelegationId ?? null;
    if (clickError) {
      const record = installed ? await driver.evaluate(stopActionTraceReadScript(token)).catch(() => null) : null;
      const uiState = await driver.evaluate(stateScript).catch(() => null);
      const trace = buildTrace({
        classification: "click-failed",
        proven: false,
        expectedDelegationId: effectiveExpectedDelegationId,
        requests: Array.isArray(record?.requests) ? record.requests : [],
        request: Array.isArray(record?.requests) ? record.requests[0] ?? null : null,
        uiState,
        runError: clickError?.message ?? clickError,
      });
      traceRef = trace;
      clickError.stopActionTrace = trace;
      throw clickError;
    }
    let record = null;
    let uiState = null;
    let assessment = assessStopActionTrace({
      interceptInstalled: installed,
      expectedSessionId,
      expectedDelegationId: effectiveExpectedDelegationId,
      receipt: diagAssessment?.receipt ?? null,
      evidenceCompleteness: diagAssessment?.evidenceCompleteness ?? null,
    });
    if (installed) {
      const pollStart = Date.now();
      let outcomeSeenAt = null;
      for (;;) {
        record = await driver.evaluate(stopActionTraceReadScript(token)).catch(() => null);
        uiState = await driver.evaluate(stateScript).catch(() => null);
        const requests = Array.isArray(record?.requests) ? record.requests : [];
        const outcomes = Array.isArray(record?.outcomes) ? record.outcomes : [];
        if (outcomes.length > 0 && outcomeSeenAt === null) outcomeSeenAt = Date.now();
        const emptyExpired = outcomeSeenAt !== null && Date.now() - outcomeSeenAt >= waitMs;
        const noRequestExpired = Date.now() - pollStart >= waitMs;
        const outcomeExpired = requests.length > 0 && Date.now() - pollStart >= STOP_ACTION_OUTCOME_WAIT_MS;
        assessment = assessStopActionTrace({
          interceptInstalled: installed,
          requests,
          outcomes,
          expectedSessionId,
          expectedDelegationId: effectiveExpectedDelegationId,
          receipt: diagAssessment?.receipt ?? null,
          evidenceCompleteness: diagAssessment?.evidenceCompleteness ?? null,
          uiState,
          emptyTargetWindowExpired: emptyExpired,
          outcomeWaitExpired: outcomeExpired,
        });
        if (assessment.proven || record === null) break;
        const awaitingRequest = requests.length === 0 && !noRequestExpired;
        const awaitingOutcome = requests.length > 0 && outcomes.length === 0 && !outcomeExpired;
        const awaitingEmpty = assessment.classification === "resolved-empty-awaiting-ui" && !emptyExpired;
        if (!awaitingRequest && !awaitingOutcome && !awaitingEmpty) break;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
    } else {
      uiState = await driver.evaluate(stateScript).catch(() => null);
    }
    const trace = buildTrace({
      classification: assessment.classification,
      proven: assessment.proven,
      reason: assessment.reason,
      expectedDelegationId: effectiveExpectedDelegationId,
      request: assessment.request ?? (Array.isArray(record?.requests) ? record.requests[0] ?? null : null),
      requests: Array.isArray(record?.requests) ? record.requests : [],
      outcome: assessment.outcome ?? null,
      uiState,
    });
    traceRef = trace;
    if (assessment.proven && !STOP_ACTION_PROCEED.has(assessment.classification)) {
      const detail = [
        `session=${expectedSessionId ?? "?"}`,
        `delegation=${effectiveExpectedDelegationId ?? trace.request?.delegationIds?.[0] ?? "?"}`,
        assessment.outcome?.errorCode ? `errorCode=${assessment.outcome.errorCode}` : null,
        assessment.outcome?.errorMessage ? `error=${assessment.outcome.errorMessage}` : null,
      ].filter(Boolean).join(" ");
      const error = new Error(`S8 stop action classified ${assessment.classification} (${detail})`);
      error.stopActionTrace = trace;
      throw error;
    }
    return trace;
  } finally {
    if (installed) {
      cleaned = await driver.evaluate(stopActionTraceCleanupScript(token)).catch(() => null);
      if (traceRef) traceRef.interceptor.cleaned = cleaned?.restored === true;
    }
  }
}

// ---------------------------------------------------------------------------
// Settings navigation
// ---------------------------------------------------------------------------
export async function openSettingsAgents(driver) {
  let already = await resolveInfo(driver, UI.organizationSection).catch(() => null);
  if (!already?.found || !already.hitOk) {
    // A plate on its way out (closing/opening render still pending) can
    // resolve for a poll without being operable. Let it settle first, so
    // the sidebar toggle below opens instead of closing an about-to-open
    // plate — "found once" is not "open".
    await waitFor(async () => {
      const info = await resolveInfo(driver, UI.organizationSection).catch(() => null);
      return !info?.found || info.hitOk === true;
    }, UI_TIMEOUT, "settings plate settled");
    already = await resolveInfo(driver, UI.organizationSection).catch(() => null);
  }
  if (!already?.found) {
    await clickCandidate(driver, UI.navSettings, "settings-nav");
    await waitResolved(driver, UI.settingsShell, "settings-shell");
    const nav = await resolveInfo(driver, UI.navAgents).catch(() => null);
    if (nav?.found) {
      await clickCandidate(driver, UI.navAgents, "settings-agents-nav");
    } else {
      // Last-resort router call, only when the nav control itself is absent.
      await driver.evaluate(`window.__PI_DESKTOP__?.setSettingsTab?.("agents")`);
    }
  }
  await waitResolved(driver, UI.organizationSection, "agent-organization-section");
}

export async function closeSettings(driver) {
  const shell = await resolveInfo(driver, UI.settingsShell).catch(() => null);
  if (!shell?.found) return;
  await clickCandidate(driver, UI.navBackToApp, "back-to-app");
  // The composer lives in the always-mounted chat underneath the plate, so
  // it resolves while settings is still open. Closed means the settings
  // shell no longer resolves (the retained plate is hidden again).
  await waitFor(async () => {
    const shellInfo = await resolveInfo(driver, UI.settingsShell).catch(() => null);
    const composerInfo = await resolveInfo(driver, UI.composer).catch(() => null);
    return Boolean(!shellInfo?.found && composerInfo?.found);
  }, UI_TIMEOUT, "settings closed and composer visible");
}

// ---------------------------------------------------------------------------
// Agent editor
// ---------------------------------------------------------------------------
async function setToolsViaUi(driver, desiredTools) {
  const modeLabel = desiredTools.length === 0 ? "No tools" : "Specific tools";
  await realClickIn(driver, `
    const el = __orgResolve([{text: ${JSON.stringify(modeLabel)}}], ${JSON.stringify(SHEET_CSS)});
    return __orgInfo(el);`, `tools-mode:${modeLabel}`);
  // Wait until the radio reports the selected mode (aria-checked or pressed).
  await waitFor(async () => {
    const state = await driver.evaluate(`(() => { ${RESOLVER}
      const el = __orgResolve([{text: ${JSON.stringify(modeLabel)}}], ${JSON.stringify(SHEET_CSS)});
      return el ? (el.getAttribute("aria-checked") ?? el.getAttribute("aria-pressed")) : null;
    })()`).catch(() => null);
    return state === "true";
  }, 10_000, `tools mode "${modeLabel}" selected`);

  if (desiredTools.length === 0) return;
  const ordinary = ["Read", "Glob", "Grep", "BrowserPreview", "Bash", "Edit", "Write"];
  for (const tool of ordinary) {
    const want = desiredTools.includes(tool);
    let info = null;
    try {
      await waitFor(async () => {
        info = await resolveToolOption(driver, tool).catch(() => null);
        return Boolean(info?.found && info.inViewport !== false);
      }, UI_TIMEOUT, `tool:${tool}`);
    } catch {
      throw await gap(driver, `tool:${tool}`, `no exact tool option resolved within ${UI_TIMEOUT}ms`);
    }
    if (info.checked !== want) {
      await realClickIn(driver, toolOptionExpression(tool), `tool:${tool}`);
    }
    await waitFor(async () => {
      const now = await resolveToolOption(driver, tool).catch(() => null);
      return now?.checked === want;
    }, 10_000, `tool ${tool} checked=${want}`);
  }
}

// The editor sheet renders each ordinary tool as a label.ext-tool-opt
// wrapping a real checkbox and a <code> with the exact tool name (the
// former aria-pressed buttons are gone). Resolve that label by exact
// <code> text inside the tools field and report the checkbox state, so
// "Read" grants exactly the Read tool and nothing merely similar.
export function toolOptionExpression(tool) {
  return `
    const field = document.querySelector(${JSON.stringify(SHEET_CSS)})?.querySelector('[data-testid="agent-tools-field"]') ?? null;
    const opts = field ? Array.from(field.querySelectorAll("label.ext-tool-opt")) : [];
    const el = opts.find((o) => (o.querySelector("code")?.textContent?.trim() ?? "") === ${JSON.stringify(tool)}) ?? null;
    const info = __orgInfo(el);
    return info ? { ...info, checked: el.querySelector('input[type="checkbox"]')?.checked === true } : null;`;
}

async function resolveToolOption(driver, tool) {
  return driver.evaluate(`(() => { ${RESOLVER} return (() => { ${toolOptionExpression(tool)} })(); })()`);
}

async function setScopeGlobal(driver) {
  const info = await resolveInfo(driver, UI.scopeGlobal, SHEET_CSS).catch(() => null);
  if (!info?.found) throw await gap(driver, "scope-global", "Global scope control not found in editor sheet");
  if (info.ariaPressed === "true" || info.ariaChecked === "true") return;
  await realClickIn(driver, `
    const el = __orgResolve([{text: "Global"}], ${JSON.stringify(SHEET_CSS)});
    return __orgInfo(el);`, "scope-global");
  await waitFor(async () => {
    const now = await resolveInfo(driver, UI.scopeGlobal, SHEET_CSS).catch(() => null);
    return now?.ariaPressed === "true" || now?.ariaChecked === "true";
  }, 10_000, "Global scope selected");
}

async function setModelPin(driver, modelId) {
  // Advanced section is collapsed on create; open it before touching the pin.
  const adv = await driver.evaluate(`(() => {
    const t = document.querySelector(".ext-sheet-advanced-toggle");
    return t ? { expanded: t.getAttribute("aria-expanded") } : null;
  })()`).catch(() => null);
  if (adv && adv.expanded !== "true") {
    await realClickIn(driver, `
      const el = document.querySelector(".ext-sheet-advanced-toggle");
      return __orgInfo(el);`, "advanced-toggle");
  }
  await waitResolved(driver, UI.modelField, "agent-model-pin-field", { scopeCss: SHEET_CSS });
  await realClickIn(driver, `
    const field = __orgResolve(${JSON.stringify(UI.modelField)}, ${JSON.stringify(SHEET_CSS)});
    const el = field?.querySelector("button[aria-label='Model']") ?? field;
    return __orgInfo(el);`, "model-pin-trigger");
  // Anchored menu: optional filter input, then options labelled by model id.
  const search = await resolveInfo(driver, [{ aria: "Filter models" }]).catch(() => null);
  if (search?.found) {
    await fillCandidate(driver, [{ aria: "Filter models" }], modelId, "model-pin-search");
  }
  const optionExpr = `
    const opts = Array.from(document.querySelectorAll(".provider-service-menu [role='option'], .provider-service-menu button"));
    const hit = opts.find((o) => (o.querySelector(".provider-service-option-label")?.textContent?.trim() ?? o.textContent?.trim()) === ${JSON.stringify(modelId)});
    return __orgInfo(hit ?? null);`;
  await realClickIn(driver, optionExpr, `model-pin-option:${modelId}`);
}

export async function createAgentViaUi(driver, def) {
  await clickCandidate(driver, UI.newAgent, "agent-add-button");
  await waitResolved(driver, UI.editorSheet, "agent-editor-sheet");
  await fillCandidate(driver, UI.fieldName, def.name, "agent-name-input", { scopeCss: SHEET_CSS });
  await fillCandidate(driver, UI.fieldDescription, def.description, "agent-description-input", { scopeCss: SHEET_CSS });
  await fillCandidate(driver, UI.fieldPrompt, def.prompt, "agent-prompt-input", { scopeCss: SHEET_CSS });
  // ID last: while the peer id field is untouched the editor suggests it from
  // the name on every name edit.
  await fillCandidate(driver, UI.fieldId, def.id, "agent-id-input", { scopeCss: SHEET_CSS });
  await setScopeGlobal(driver);
  await setToolsViaUi(driver, def.tools);
  if (def.modelId) await setModelPin(driver, def.modelId);
  await clickCandidate(driver, UI.saveButton, "agent-editor-save", { scopeCss: SHEET_CSS });
  await waitFor(async () => {
    const sheet = await resolveInfo(driver, UI.editorSheet).catch(() => null);
    return !sheet?.found;
  }, UI_TIMEOUT, `editor sheet closed after saving ${def.id}`);
  const expectedMeta = `tools: ${def.tools.length ? def.tools.join(", ") : "none"}`;
  try {
    await waitFor(async () => {
      const text = await driver.evaluate(
        `document.querySelector(${JSON.stringify(ROW_CSS(def.id))})?.textContent?.trim() ?? ""`,
      ).catch(() => "");
      return text.includes(expectedMeta);
    }, UI_TIMEOUT, `agent row ${def.id} with "${expectedMeta}"`);
  } catch {
    throw await gap(driver, `agent-row-${def.id}`, `saved row missing or tools meta is not "${expectedMeta}"`);
  }
}

// ---------------------------------------------------------------------------
// Organization section
// ---------------------------------------------------------------------------
async function chooseOrganizationParent(driver, childId, parentId, parentLabel = null) {
  const parent = parentId ? Object.values(AGENTS).find((a) => a.id === parentId) : null;
  const optionLabel = parentLabel ?? (parent ? parent.name : "No parent (root)");
  void optionLabel;
  const childCss = `[data-testid="agent-org-node-${childId}"]`;
  if (!parentId) {
    // Top level: the row's detach button is the production control.
    await realClickIn(driver, `
      const node = document.querySelector(${JSON.stringify(childCss)});
      const el = node?.querySelector(".agent-org-ft-detach") ?? null;
      return __orgInfo(el);`, `org-detach:${childId}`);
    return;
  }
  await waitResolved(driver, UI.orgNode(childId), `agent-org-node-${childId}`);
  await waitResolved(driver, UI.orgNode(parentId), `agent-org-node-${parentId}`);
  if (typeof driver.realDrag !== "function") {
    throw await gap(driver, `org-drag:${childId}->${parentId}`, "CDP drag seam (driver.realDrag) unavailable");
  }
  // Measure both rows in one evaluate: scroll once for the source, then
  // hold position (no-scroll) for the target, so neither press point is
  // stale when the drag starts.
  const points = await driver.evaluate(`(() => { ${RESOLVER}
    const sourceEl = document.querySelector(${JSON.stringify(childCss)});
    const targetEl = document.querySelector(${JSON.stringify(`[data-testid="agent-org-node-${parentId}"]`)});
    const source = __orgInfo(sourceEl);
    __orgNoScroll = true;
    const target = __orgInfo(targetEl);
    return { source, target };
  })()`).catch(() => null);
  if (!points?.source?.found || !points?.target?.found
    || points.source.inViewport === false || points.target.inViewport === false) {
    throw await gap(driver, `org-drag:${childId}->${parentId}`,
      `tree rows not measurable in viewport: ${JSON.stringify(points)?.slice(0, 400) ?? "null"}`);
  }
  await driver.realDrag(points.source.x, points.source.y, points.target.x, points.target.y);
}

export async function setOrganizationParent(driver, childId, parentId, parentLabel = null) {
  await chooseOrganizationParent(driver, childId, parentId, parentLabel);
  // Idempotent choice: when the chosen parent is already the saved one,
  // the draft equals the stored organization (orgDirty is a JSON compare
  // in AgentAgentsPage), so Save legitimately stays disabled and there is
  // nothing to press. That already-satisfied state — trigger showing the
  // chosen label, no org issues, save disabled — is success, not a gap.
  // A disabled save with issues or a mismatched label is a real rejection
  // and still fails closed below instead of clicking a disabled button.
  const parent = parentId ? Object.values(AGENTS).find((a) => a.id === parentId) : null;
  const optionLabel = parentLabel ?? (parent ? parent.name : "No parent (root)");
  let state = null;
  try {
    await waitFor(async () => {
      state = await driver.evaluate(`(() => ({
        saveDisabled: document.querySelector("[data-testid='agent-org-save']")?.closest("button")?.disabled ?? null,
        issue: document.querySelector("[data-testid='agent-org-issues']")?.textContent?.trim().replace(/\s+/g, " ") ?? "",
        label: ${organizationParentLabelScript(childId)},
      }))()`).catch(() => null);
      if (!state || state.saveDisabled === null) return false;
      if (state.saveDisabled === false) return true;
      return Boolean(state.label === optionLabel && !state.issue);
    }, UI_TIMEOUT, `organization save state for ${childId} settled`);
  } catch { /* state below decides */ }
  if (state?.saveDisabled === true && state.label === optionLabel && !state.issue) {
    return; // already the saved parent: no dirty draft, nothing to save
  }
  if (state?.saveDisabled === true) {
    throw await gap(driver, "agent-org-save",
      `organization save stays disabled after choosing ${JSON.stringify(optionLabel)} for ${childId}: label=${JSON.stringify(state?.label ?? null)} issues=${JSON.stringify(state?.issue ?? null)}`);
  }
  await realClickIn(driver, `
    const el = __orgResolve(${JSON.stringify(UI.orgSave)}, null);
    return __orgInfo(el);`, "agent-org-save");
  await waitFor(async () => {
    const info = await resolveInfo(driver, UI.orgSave).catch(() => null);
    return Boolean(info?.found && info.disabled);
  }, UI_TIMEOUT, "organization save settled (button re-disabled)");
}

/** The parent label currently shown for one organization child row:
 *  the name of the tree row it is nested under, or the root label. */
export function organizationParentLabelScript(childId) {
  return `(() => {
    const node = document.querySelector(${JSON.stringify(`[data-testid="agent-org-node-${childId}"]`)});
    if (!node) return "";
    const ownLi = node.closest("li");
    const group = ownLi?.parentElement ?? null;
    const parentLi = group?.classList?.contains("agent-org-ft-children") ? group.parentElement : null;
    if (!parentLi) return "No parent (root)";
    const row = parentLi.querySelector(":scope > .agent-org-ft-row");
    return row?.querySelector(".agent-org-ft-name")?.textContent?.trim().replace(/\\s+/g, " ") ?? "";
  })()`;
}

export async function readOrganizationParent(driver, childId) {
  return driver.evaluate(organizationParentLabelScript(childId)).catch(() => "");
}

/**
 * Attempt a cycle-forming parent choice and capture how the product rejects
 * it. Production behavior (agent-organization-model.ts parentChoicesFor +
 * AgentAgentsPage orgIssues): cycle-forming options stay offered, the issue
 * list renders under the section, and Save stays disabled. The draft is
 * always cancelled afterwards so the stored organization is untouched; if
 * no rejection is visible this raises instead of passing silently.
 */
export async function attemptOrganizationCycle(driver, childId, parentId) {
  await chooseOrganizationParent(driver, childId, parentId);
  let issueText = "";
  let saveDisabled = null;
  try {
    await waitFor(async () => {
      const state = await driver.evaluate(`(() => ({
        issue: document.querySelector("[data-testid='agent-org-issues']")?.textContent?.trim().replace(/\\s+/g, " ") ?? "",
        saveDisabled: document.querySelector("[data-testid='agent-org-save']")?.closest("button")?.disabled ?? null,
      }))()`).catch(() => null);
      issueText = state?.issue ?? "";
      saveDisabled = state?.saveDisabled ?? null;
      return Boolean(issueText);
    }, 10_000, "organization cycle issue rendered");
  } catch { /* captured state below decides; cancel still runs */ }
  await clickCandidate(driver, UI.orgCancel, "agent-org-cancel-cycle");
  await waitFor(async () => {
    const gone = await driver.evaluate(`!document.querySelector("[data-testid='agent-org-issues']")`).catch(() => false);
    return Boolean(gone);
  }, 10_000, "organization cycle draft cancelled (issue cleared)");
  if (!issueText || saveDisabled !== true) {
    throw await gap(driver, "agent-org-cycle-rejected",
      `cycle-forming choice was not rejected in the UI: issue=${JSON.stringify(issueText)} saveDisabled=${JSON.stringify(saveDisabled)}`);
  }
  return { issueText, saveDisabled };
}

// ---------------------------------------------------------------------------
// Agent rows: enable toggle + armed delete
// ---------------------------------------------------------------------------
/** Current enable-switch state of one agent row (null until the row renders). */
export async function readAgentEnabled(driver, id) {
  const state = await driver.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(ROW_CSS(id))});
    const sw = row?.querySelector("[role='switch']");
    return sw ? sw.getAttribute("aria-checked") : null;
  })()`).catch(() => null);
  return state === null || state === undefined ? null : state === "true";
}

/** Visible text of one agent row ("" until the row renders). */
export async function agentRowText(driver, id) {
  return driver.evaluate(
    `document.querySelector(${JSON.stringify(ROW_CSS(id))})?.textContent?.trim().replace(/\\s+/g, " ") ?? ""`,
  ).catch(() => "");
}

/**
 * Toggle-lifecycle completion (pure): a settings toggle is fully settled
 * only after its busy flag was seen to clear AND a toast appeared after
 * that clear and then dismissed — or, when the busy render was never
 * observed (render lag can hide it between polls), a toast was seen with
 * no busy active and has since dismissed. The optimistic aria-checked
 * flip settles ~50ms after the click while the handler's toast lands
 * ~100ms later and lives 4s (hover-paused indefinitely once the mouse
 * parks on it); returning on the flip alone lets the next action race
 * that toast mounting over the settings toolbar.
 */
export function toggleLifecycleComplete({ sawBusy, sawToastAfterBusy, fastToast, busy, toastPresent }) {
  if (busy || toastPresent) return false;
  return Boolean(sawToastAfterBusy || fastToast);
}

export async function setAgentEnabled(driver, def, enabled) {
  const read = () => driver.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(ROW_CSS(def.id))});
    const sw = row?.querySelector("[role='switch']");
    return sw ? { checked: sw.getAttribute("aria-checked"), label: sw.getAttribute("aria-label") } : null;
  })()`).catch(() => null);
  let before = await read();
  if (!before) {
    try {
      await waitFor(async () => { before = await read(); return Boolean(before); }, UI_TIMEOUT, `agent row ${def.id} enable switch rendered`);
    } catch {
      throw await gap(driver, `agent-row-${def.id}-toggle`, "enable switch not found in agent row");
    }
  }
  let clicked = false;
  if ((before.checked === "true") !== enabled) {
    clicked = true;
    await realClickIn(driver, `
      const row = document.querySelector(${JSON.stringify(ROW_CSS(def.id))});
      const el = row?.querySelector("[role='switch']");
      return __orgInfo(el);`, `agent-toggle:${def.id}`);
  }
  try {
    await waitFor(async () => (await read())?.checked === String(enabled), UI_TIMEOUT, `agent ${def.id} enabled=${enabled}`);
  } catch {
    throw await gap(driver, `agent-toggle-${def.id}`, `switch did not settle to aria-checked=${enabled}`);
  }
  if (clicked) {
    // Wait out the toggle handler's full lifecycle (api write -> catalog
    // reload -> toast -> busy clear; see toggleLifecycleComplete) so no
    // toast can mount after this helper returns. The toast is the last
    // handler effect a following click can collide with: once it has
    // been observed and dismissed, the handler is provably finished.
    const readLifecycle = () => driver.evaluate(`(() => {
      const busy = Array.from(document.querySelectorAll(".agent-capability-row [role='switch']"))
        .some((sw) => sw.getAttribute("aria-busy") === "true");
      const toast = document.querySelector(".toast");
      const tr = toast?.getBoundingClientRect();
      return { busy, toastPresent: Boolean(toast && tr && tr.width > 0 && tr.height > 0) };
    })()`).catch(() => null);
    let sawBusy = false;
    let sawToastAfterBusy = false;
    let fastToast = false;
    let life = null;
    try {
      await waitFor(async () => {
        life = await readLifecycle();
        if (!life) return false;
        if (life.busy) sawBusy = true;
        if (!life.busy && sawBusy && life.toastPresent) sawToastAfterBusy = true;
        else if (!life.busy && !sawBusy && life.toastPresent) fastToast = true;
        return toggleLifecycleComplete({ sawBusy, sawToastAfterBusy, fastToast, busy: life.busy, toastPresent: life.toastPresent });
      }, UI_TIMEOUT, `agent ${def.id} toggle lifecycle settled (busy cleared, toast dismissed)`);
    } catch {
      throw await gap(driver, `agent-toggle-${def.id}`, `toggle lifecycle never settled: ${JSON.stringify({ life, sawBusy, sawToastAfterBusy, fastToast })}`);
    }
  }
}

export async function deleteAgentViaUi(driver, def) {
  const rowGone = async () => Boolean(await driver.evaluate(
    `!document.querySelector(${JSON.stringify(ROW_CSS(def.id))})`,
  ).catch(() => false));
  const menuTriggerExpr = `
    const row = document.querySelector(${JSON.stringify(ROW_CSS(def.id))});
    const el = row?.querySelector("button[aria-label^='Agent actions for']");
    return __orgInfo(el);`;
  // The capability menu portals to document.body as a fixed layer, so
  // measuring it must never scroll: scrollIntoView polls can shift the
  // settings scroller/anchor under it and the armed item (3.2s window,
  // useArmedDelete) expires before a scrolling candidate wait resolves.
  // realClickIn measures no-scroll; its timeout stays inside the arm
  // window instead of burning a generic 30s candidate wait.
  const ARM_MS = 2_800;
  const confirmViaRealClick = () => realClickIn(driver, `
    const el = __orgResolve(${JSON.stringify(UI.confirmDelete)}, null);
    return __orgInfo(el);`, "agent-row-delete-confirm", ARM_MS);
  const armViaRealClick = () => realClickIn(driver, `
    const el = __orgResolve(${JSON.stringify(UI.deleteMenuItem)}, null);
    return __orgInfo(el);`, `agent-row-delete:${def.id}`, 10_000);
  await realClickIn(driver, menuTriggerExpr, `agent-row-menu:${def.id}`);
  await armViaRealClick();
  // Armed delete: the first click arms in place ("Click again to delete")
  // for a short safety window, then the arm expires on its own. Confirm
  // promptly inside that window; waiting out a long grace first would let
  // the arm lapse and the item would revert to plain "Delete".
  if (await rowGone()) return;
  try {
    await confirmViaRealClick();
  } catch {
    if (await rowGone()) return;
    // Arm lapsed (or menu closed) before the confirm landed: reopen the
    // menu and re-arm through the same user path, bounded to one retry.
    // If the reopened menu already shows the armed label, confirm it;
    // otherwise click the plain Delete item to arm, then confirm.
    await realClickIn(driver, menuTriggerExpr, `agent-row-menu-reopen:${def.id}`);
    const confirmNow = await resolveInfo(driver, UI.confirmDelete).catch(() => null);
    if (confirmNow?.found) {
      await confirmViaRealClick();
    } else {
      await armViaRealClick();
      await confirmViaRealClick();
    }
  }
  try {
    await waitFor(rowGone, UI_TIMEOUT, `agent row ${def.id} removed after confirm`);
  } catch {
    throw await gap(driver, `agent-row-${def.id}-delete`, "row still present after armed-delete confirmation");
  }
}

// ---------------------------------------------------------------------------
// Builtin "Copy as mine": copies a builtin definition into a blank create
// editor whose id field is CLEARED for the user to fill (AgentAgentsPage
// copyBuiltin). The copied name/description/prompt/tools arrive prefilled;
// we only supply the new id and the Global scope, then verify by reopening.
// ---------------------------------------------------------------------------
export async function copyAgentViaUi(driver, sourceId, newId) {
  await clickCandidate(driver, [{ testid: `agent-copy-${sourceId}` }], `agent-copy-${sourceId}`);
  await waitResolved(driver, UI.editorSheet, "agent-editor-sheet (copy)");
  const idBefore = await resolveInfo(driver, UI.fieldId, SHEET_CSS).catch(() => null);
  if (!idBefore || idBefore.value !== "") {
    throw await gap(driver, `agent-copy-${sourceId}-id-cleared`, `copy editor id field must start cleared; saw ${JSON.stringify(idBefore?.value ?? null)}`);
  }
  const promptAtCopy = (await resolveInfo(driver, UI.fieldPrompt, SHEET_CSS).catch(() => null))?.value ?? "";
  if (!promptAtCopy) {
    throw await gap(driver, `agent-copy-${sourceId}-prefill`, "copy editor prompt field was not prefilled from the builtin");
  }
  await fillCandidate(driver, UI.fieldId, newId, "agent-id-input", { scopeCss: SHEET_CSS });
  await setScopeGlobal(driver);
  await clickCandidate(driver, UI.saveButton, "agent-editor-save", { scopeCss: SHEET_CSS });
  await waitFor(async () => {
    const sheet = await resolveInfo(driver, UI.editorSheet).catch(() => null);
    return !sheet?.found;
  }, 30_000, `copy editor closed after saving ${newId}`);
  const rowCss = `[data-testid="agent-row-${newId}"]`;
  let rowText = "";
  try {
    await waitFor(async () => {
      rowText = await driver.evaluate(`document.querySelector(${JSON.stringify(rowCss)})?.textContent?.trim() ?? ""`).catch(() => "");
      return Boolean(rowText);
    }, 30_000, `copied agent row ${newId}`);
  } catch {
    throw await gap(driver, `agent-row-${newId}`, "copied agent row missing after save");
  }
  return { rowText, promptAtCopy };
}

/** Open an existing agent in the editor sheet via its row edit button. */
export async function openAgentEditor(driver, id) {
  await realClickIn(driver, `
    const row = document.querySelector(${JSON.stringify(`[data-testid="agent-row-${id}"]`)});
    const el = row?.querySelector(${JSON.stringify(`[data-testid="agent-edit-${id}"]`)});
    return __orgInfo(el ?? null);`, `agent-edit-${id}`);
  await waitResolved(driver, UI.editorSheet, "agent-editor-sheet (open)");
}

/**
 * Edit an existing agent through the same editor sheet createAgentViaUi
 * drives: open the row, fill only the fields present in `changes`
 * (description/prompt/tools/modelId), save, and verify the row's tools meta
 * when tools changed. Scope and id are left as stored (the sheet renders
 * scope static in edit mode).
 */
export async function editAgentViaUi(driver, id, changes) {
  await openAgentEditor(driver, id);
  if (changes.description !== undefined) {
    await fillCandidate(driver, UI.fieldDescription, changes.description, "agent-description-input", { scopeCss: SHEET_CSS });
  }
  if (changes.prompt !== undefined) {
    await fillCandidate(driver, UI.fieldPrompt, changes.prompt, "agent-prompt-input", { scopeCss: SHEET_CSS });
  }
  if (changes.tools !== undefined) await setToolsViaUi(driver, changes.tools);
  if (changes.modelId) await setModelPin(driver, changes.modelId);
  await clickCandidate(driver, UI.saveButton, "agent-editor-save", { scopeCss: SHEET_CSS });
  await waitFor(async () => {
    const sheet = await resolveInfo(driver, UI.editorSheet).catch(() => null);
    return !sheet?.found;
  }, UI_TIMEOUT, `editor sheet closed after editing ${id}`);
  if (changes.tools !== undefined) {
    const expectedMeta = `tools: ${changes.tools.length ? changes.tools.join(", ") : "none"}`;
    try {
      await waitFor(async () => (await agentRowText(driver, id)).includes(expectedMeta), UI_TIMEOUT, `agent row ${id} with "${expectedMeta}"`);
    } catch {
      throw await gap(driver, `agent-row-${id}`, `edited row missing or tools meta is not "${expectedMeta}"`);
    }
  }
}

/** Reopen an agent in the editor, read its prompt field, cancel back out. */
export async function reopenAgentPrompt(driver, id) {
  await openAgentEditor(driver, id);
  await waitResolved(driver, UI.editorSheet, "agent-editor-sheet (reopen)");
  const info = await resolveInfo(driver, UI.fieldPrompt, SHEET_CSS).catch(() => null);
  const prompt = info?.value ?? "";
  await clickCandidate(driver, UI.cancelButton, "agent-editor-cancel", { scopeCss: SHEET_CSS });
  await waitFor(async () => {
    const sheet = await resolveInfo(driver, UI.editorSheet).catch(() => null);
    return !sheet?.found;
  }, 30_000, "editor sheet closed after cancel (reopen check)");
  return prompt;
}

/**
 * The settings page diagnostics note: visible count text plus the tooltip
 * title carrying one `path: message` line per diagnostic (AgentAgentsPage
 * renders exactly those two surfaces). Null until the note renders.
 */
export async function readAgentDiagnostics(driver) {
  return driver.evaluate(`(() => {
    const hit = Array.from(document.querySelectorAll("p.agent-capability-scope-note"))
      .find((el) => (el.textContent ?? "").includes("agent definition notice"));
    return hit ? { noteText: (hit.textContent ?? "").trim(), title: hit.getAttribute("title") ?? "" } : null;
  })()`).catch(() => null);
}

/** Label currently shown by the settings-page project picker trigger. */
export async function readSettingsProjectLabel(driver) {
  return driver.evaluate(
    `document.querySelector(".agent-capability-project-select button.settings-menu-select-trigger")?.textContent?.trim().replace(/\\s+/g, " ") ?? ""`,
  ).catch(() => "");
}

/** Switch the settings-page project view via its AgentProjectPicker menu. */
/**
 * Open-state contract for the settings project switch (pure decision):
 *
 * - "already-open": the trigger's aria-expanded is true, so the menu is
 *   already open. SettingsMenuSelect TOGGLES on trigger click, so clicking
 *   here would close the menu the option step needs. Never click; go
 *   straight to the option.
 * - "wait-for-clear": menu closed, but a toast overlaps the trigger or an
 *   agent toggle is still busy. A toast is pointer-events:auto above the
 *   settings toolbar, so a press inside its rect lands on the toast and
 *   the trigger's onClick never fires (observed live: press point
 *   (707,54) inside toast rect (471,16,258x40) — elementsFromPoint top
 *   was DIV.toast, aria-expanded stayed false, options never mounted).
 *   A busy toggle additionally means its toast has not been shown yet
 *   (the toggle handler shows the toast before clearing busy), so
 *   waiting only for the toast to disappear is not enough — both must
 *   clear before the one real click, or the toast can mount over the
 *   trigger between the final hit-test verify and pointer delivery.
 * - "click-trigger": closed and clear — exactly one real user click.
 */
export function settingsProjectSwitchAction({ expanded, toastOverlapsTrigger, toggleBusy }) {
  if (expanded === true) return "already-open";
  if (toastOverlapsTrigger || toggleBusy) return "wait-for-clear";
  return "click-trigger";
}

export async function selectSettingsProject(driver, label) {
  const readState = () => driver.evaluate(`(() => {
    const trigger = document.querySelector(".agent-capability-project-select button.settings-menu-select-trigger");
    const triggerRect = trigger?.getBoundingClientRect();
    const toast = document.querySelector(".toast");
    const toastRect = toast?.getBoundingClientRect();
    const toastOverlapsTrigger = Boolean(triggerRect && toastRect
      && toastRect.left < triggerRect.right && toastRect.right > triggerRect.left
      && toastRect.top < triggerRect.bottom && toastRect.bottom > triggerRect.top);
    const toggleBusy = Array.from(document.querySelectorAll(".agent-capability-row [role='switch']"))
      .some((sw) => sw.getAttribute("aria-busy") === "true");
    return {
      expanded: trigger?.getAttribute("aria-expanded") === "true",
      label: trigger?.textContent?.trim().replace(/\s+/g, " ") ?? "",
      toastOverlapsTrigger,
      toggleBusy,
      options: document.querySelectorAll(".settings-menu-select-menu [role='option']").length,
    };
  })()`).catch(() => null);
  let state = await readState();
  if (settingsProjectSwitchAction(state ?? {}) !== "already-open") {
    try {
      await waitFor(async () => {
        state = await readState();
        return Boolean(state && settingsProjectSwitchAction(state) === "click-trigger");
      }, UI_TIMEOUT, "settings project trigger clear of toast overlap and toggle-busy");
    } catch {
      throw await gap(driver, "settings-project-picker-trigger", `project switch precondition never cleared: ${JSON.stringify(state)}`);
    }
    await realClickIn(driver, `
    const el = document.querySelector(".agent-capability-project-select button.settings-menu-select-trigger")
      ?? document.querySelector(".agent-capability-project-picker button");
    return __orgInfo(el ?? null);`, "settings-project-picker-trigger");
    // Confirm the click's effect before resolving any option: the menu
    // must actually be open. A press eaten by an overlay leaves
    // aria-expanded false and fails here with the observed state,
    // instead of burning the option wait on a menu that never mounted.
    try {
      await waitFor(async () => {
        state = await readState();
        return Boolean(state?.expanded);
      }, UI_TIMEOUT, "settings project menu opened after trigger click");
    } catch {
      throw await gap(driver, "settings-project-picker-trigger", `project menu did not open after trigger click (expanded=${JSON.stringify(state?.expanded ?? null)} label=${JSON.stringify(state?.label ?? null)} options=${JSON.stringify(state?.options ?? null)} toastOverlapsTrigger=${JSON.stringify(state?.toastOverlapsTrigger ?? null)} toggleBusy=${JSON.stringify(state?.toggleBusy ?? null)})`);
    }
  }
  await realClickIn(driver, `
    const opts = Array.from(document.querySelectorAll(".settings-menu-select-menu [role='option'], .settings-menu-select-menu button"));
    const hit = opts.find((o) => (o.querySelector(".settings-menu-select-option-label")?.textContent?.trim() ?? o.textContent?.trim()) === ${JSON.stringify(label)});
    return __orgInfo(hit ?? null);`, `settings-project-option:${label}`);
}

// ---------------------------------------------------------------------------
// Composer pickers + sessions
// ---------------------------------------------------------------------------
/**
 * Open the composer agent picker, read every rendered option id/text, then
 * close the menu by toggling the chip again (ComposerAgentPicker toggles
 * open state on chip click). Presence/absence assertions read this DOM.
 */
export async function listComposerAgentOptions(driver) {
  await clickCandidate(driver, UI.agentChip, "composer-agent-picker");
  let options = [];
  try {
    await waitFor(async () => {
      options = await driver.evaluate(
        `Array.from(document.querySelectorAll("[data-testid^='composer-agent-option-']")).map((el) => ({
          id: el.getAttribute("data-testid").slice("composer-agent-option-".length),
          text: (el.textContent ?? "").trim().replace(/\\s+/g, " "),
        }))`,
      ).catch(() => []);
      return options.length > 0;
    }, UI_TIMEOUT, "composer agent options rendered");
  } catch {
    throw await gap(driver, "composer-agent-options", "no composer agent options rendered");
  }
  await clickCandidate(driver, UI.agentChip, "composer-agent-picker-close");
  await waitFor(async () => {
    const count = await driver.evaluate(`document.querySelectorAll("[data-testid^='composer-agent-option-']").length`).catch(() => -1);
    return count === 0;
  }, 10_000, "composer agent menu closed");
  return options;
}

export async function pickAgentInComposer(driver, def) {
  await clickCandidate(driver, UI.agentChip, "composer-agent-picker");
  await clickCandidate(driver, UI.agentOption(def.id), `composer-agent-option-${def.id}`);
  await waitFor(async () => {
    const info = await resolveInfo(driver, UI.agentChip).catch(() => null);
    return Boolean(info && ((info.ariaLabel ?? "").includes(def.name) || (info.text ?? "").includes(def.name)));
  }, UI_TIMEOUT, `composer chip shows ${def.name}`);
}

export async function pickModelInComposer(driver, modelId) {
  await clickCandidate(driver, UI.modelChip, "composer-model-chip");
  const optionCandidates = [{ css: "button.composer-model-option" }];
  let options = await driver.evaluate(
    `Array.from(document.querySelectorAll("button.composer-model-option")).map((o) => o.getAttribute("title") ?? o.textContent?.trim() ?? "")`,
  ).catch(() => []);
  const hasOption = () => options.some((t) => t === modelId || t.includes(modelId));
  if (!hasOption()) {
    // The menu renders portaled at the origin until its anchor pass runs;
    // wait condition-wise for the search input to be hit-testable before
    // reading options or filling, otherwise the fill is silently skipped
    // and only recents are ever seen.
    await waitResolved(driver, [{ aria: "Search models" }], "composer-model-search", { timeoutMs: 10_000 }).catch(() => null);
    const search = await resolveInfo(driver, [{ aria: "Search models" }]).catch(() => null);
    if (search?.found) {
      await fillCandidate(driver, [{ aria: "Search models" }], modelId, "composer-model-search");
      options = await driver.evaluate(
        `Array.from(document.querySelectorAll("button.composer-model-option")).map((o) => o.getAttribute("title") ?? o.textContent?.trim() ?? "")`,
      ).catch(() => options);
    }
  }
  if (!hasOption()) {
    const expander = await resolveInfo(driver, [{ text: "Other models" }]).catch(() => null);
    if (expander?.found) await clickCandidate(driver, [{ text: "Other models" }], "composer-model-other");
    try {
      await waitFor(async () => {
        options = await driver.evaluate(
          `Array.from(document.querySelectorAll("button.composer-model-option")).map((o) => o.getAttribute("title") ?? o.textContent?.trim() ?? "")`,
        ).catch(() => []);
        return hasOption();
      }, 10_000, `composer model option ${modelId}`);
    } catch {
      throw await gap(driver, "composer-model-option", `no model option titled ${modelId}; saw ${JSON.stringify(options).slice(0, 400)}`);
    }
  }
  void optionCandidates;
  await realClickIn(driver, `
    const opts = Array.from(document.querySelectorAll("button.composer-model-option"));
    const hit = opts.find((o) => { const t = o.getAttribute("title") ?? ""; return t === ${JSON.stringify(modelId)} || t.includes(${JSON.stringify(modelId)}); });
    return __orgInfo(hit ?? null);`, `composer-model-option:${modelId}`);
  await waitFor(async () => {
    const info = await resolveInfo(driver, UI.modelChip).catch(() => null);
    return Boolean(info && ((info.ariaLabel ?? "") + " " + (info.text ?? "")).includes(modelId));
  }, UI_TIMEOUT, `composer model chip shows ${modelId}`);
}

export async function listSessionIds(driver) {
  const result = await driver.invoke("window.piDesktop.channels.invoke.sessionList");
  const sessions = Array.isArray(result) ? result : (result?.sessions ?? []);
  return sessions.map((s) => s?.id).filter(Boolean);
}

export async function newSession(driver) {
  const before = new Set(await listSessionIds(driver).catch(() => []));
  await clickCandidate(driver, UI.newTask, "new-task");
  await waitResolved(driver, UI.composer, "composer (new session)");
  return before;
}

export async function discoverNewSession(driver, beforeIds, timeoutMs = 30_000) {
  let found = null;
  await waitFor(async () => {
    const ids = await listSessionIds(driver).catch(() => []);
    found = ids.find((id) => !beforeIds.has(id)) ?? null;
    return Boolean(found);
  }, timeoutMs, "new session appeared in session list");
  return found;
}

// ---------------------------------------------------------------------------
// Subagent dock observation (caller owns the fixture hold lifecycle)
// ---------------------------------------------------------------------------
export async function dockObserve(driver, expectedTabText) {
  await waitResolved(driver, UI.dock, "subagent-dock");
  const header = await resolveInfo(driver, UI.dockHeaderToggle).catch(() => null);
  if (header?.ariaExpanded !== "true") {
    await clickCandidate(driver, UI.dockHeaderToggle, "subagent-dock-toggle");
  }
  const readRows = () => driver.evaluate(`Array.from(document.querySelectorAll(".subagent-dock-row")).map((row, i) => ({
    index: i,
    depth: Number(row.getAttribute("data-depth") ?? -1),
    kind: row.getAttribute("data-kind"),
    text: (row.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 240),
  }))`).catch(() => []);
  let rows = [];
  try {
    await waitFor(async () => { rows = await readRows(); return rows.length >= 2; }, UI_TIMEOUT, "dock shows at least two rows");
  } catch {
    throw await gap(driver, "subagent-dock-rows", `expected >=2 rows, saw ${JSON.stringify(rows)}`);
  }
  const nexusIdx = rows.findIndex((r) => r.text.includes("Coordinate the fixture read"));
  const inspectorIdx = rows.findIndex((r) => r.text.includes("Read the fixture note") && !r.text.includes("directly"));
  if (nexusIdx < 0 || inspectorIdx < 0 || !(rows[nexusIdx].depth < rows[inspectorIdx].depth) || nexusIdx > inspectorIdx) {
    throw await gap(driver, "subagent-dock-hierarchy", `nexus/inspector depth or order wrong: ${JSON.stringify(rows)}`);
  }
  // Collapse the nexus branch: the inspector row must disappear; expand: returns.
  const clickBranch = (titleNeedle) => realClickIn(driver, `
    const rows = Array.from(document.querySelectorAll(".subagent-dock-row"));
    const row = rows.find((r) => (r.textContent ?? "").includes(${JSON.stringify(titleNeedle)}) && !((r.textContent ?? "").includes("directly")));
    const el = row?.querySelector(".subagent-dock-branch-toggle");
    return __orgInfo(el ?? null);`, `dock-branch-toggle:${titleNeedle}`);
  await clickBranch("Coordinate the fixture read");
  await waitFor(async () => {
    const now = await readRows();
    return !now.some((r) => r.text.includes("Read the fixture note") && !r.text.includes("directly"));
  }, 10_000, "inspector row hidden after collapsing nexus branch");
  await clickBranch("Coordinate the fixture read");
  await waitFor(async () => {
    const now = await readRows();
    return now.some((r) => r.text.includes("Read the fixture note") && !r.text.includes("directly"));
  }, 10_000, "inspector row back after expanding nexus branch");
  // Open the inspector transcript tab from its dock row.
  await realClickIn(driver, `
    const rows = Array.from(document.querySelectorAll(".subagent-dock-row"));
    const row = rows.find((r) => (r.textContent ?? "").includes("Read the fixture note") && !((r.textContent ?? "").includes("directly")));
    const el = row?.querySelector(".subagent-dock-row-main") ?? row;
    return __orgInfo(el ?? null);`, "dock-inspector-row-main");
  try {
    await waitFor(async () => {
      const text = await driver.evaluate(
        `document.querySelector("[data-testid='subagent-transcript-tab']")?.textContent ?? ""`,
      ).catch(() => "");
      return text.includes(expectedTabText);
    }, UI_TIMEOUT, "subagent transcript tab shows inspector report");
  } catch {
    throw await gap(driver, "subagent-transcript-tab", `tab did not show "${expectedTabText}"`);
  }
  return { rows };
}

// ---------------------------------------------------------------------------
// Deep-chain / dock-control helpers (S7/S8/S9). These generalize the S1 dock
// reader above: same `.subagent-dock-row` + `data-depth` seam, any depth.
// ---------------------------------------------------------------------------

/** Live dock rows (index/depth/kind/title text) in DOM order; [] when hidden. */
export async function readDockRows(driver) {
  return driver.evaluate(`Array.from(document.querySelectorAll(".subagent-dock-row")).map((row, i) => ({
    index: i,
    depth: Number(row.getAttribute("data-depth") ?? -1),
    kind: row.getAttribute("data-kind"),
    text: (row.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 240),
  }))`).catch(() => []);
}

async function expandDock(driver, observer = null, titleText = null) {
  emitPhase(observer, { phase: "expand-start", surface: "dock-expand", titleText });
  const dockInfo = await waitResolved(driver, UI.dock, "subagent-dock");
  emitPhase(observer, {
    phase: "expand-dock-ready", surface: "dock-expand", titleText,
    found: dockInfo?.found === true,
  });
  const header = await resolveInfo(driver, UI.dockHeaderToggle).catch(() => null);
  const headerFound = Boolean(header?.found);
  const ariaExpanded = header?.ariaExpanded ?? null;
  const toggleNeeded = headerFound ? ariaExpanded !== "true" : null;
  emitPhase(observer, {
    phase: "expand-header-resolved", surface: "dock-expand", titleText,
    headerFound, ariaExpanded,
    headerState: !headerFound ? "missing" : toggleNeeded ? "collapsed" : "expanded",
    toggleNeeded,
  });
  let toggleClicked = false;
  if (!headerFound || toggleNeeded === true) {
    // Header missing keeps the legacy behavior exactly: clickCandidate
    // condition-waits and fails closed with its own gap if the toggle
    // never resolves. Already-expanded skips the click entirely.
    await clickCandidate(driver, UI.dockHeaderToggle, "subagent-dock-toggle", {
      observer, togglePhases: true,
      // Only when the header resolve immediately above already met
      // waitResolved's exact condition (found + in-viewport) may the
      // toggle click reuse it; a missing header keeps the condition-wait.
      // That same header observation also seeds the toggle stability
      // pair (clickCandidate re-checks found+in-viewport+hitOk and the
      // ≥25ms cadence before trusting it), so no duplicate poll follows.
      ...(headerFound && header?.inViewport !== false ? { alreadyResolved: true, seedInfo: header } : {}),
    });
    toggleClicked = true;
  } else {
    emitPhase(observer, { phase: "toggle-skipped", surface: "dock-expand", titleText, reason: "already-expanded" });
  }
  if (observer) {
    // Usable-ready stamp WITHOUT any new evaluate inside this timed
    // path (measurement comparability with the pre-breakdown caliber):
    // reuse the header evidence already resolved above. When the
    // toggle was clicked that evidence is pre-click, so post-click
    // fields stay null (unknown, never fabricated); when the click was
    // skipped it is still current. No post-click query is added here.
    emitPhase(observer, {
      phase: "expand-usable-ready", surface: "dock-expand", titleText,
      headerFound: toggleClicked ? null : headerFound,
      ariaExpanded: toggleClicked ? null : ariaExpanded,
      usableTabCount: null,
      usableEvidence: toggleClicked ? "unavailable-post-click-no-new-evaluate" : "header-resolve-reused",
    });
  }
  emitPhase(observer, { phase: "expand-done", surface: "dock-expand", titleText });
}

/**
 * Generalized S1 dock observation for a linear chain: wait until at least
 * `rowCount` rows render, assert depth is non-decreasing in DOM order, and
 * (when titles are given) that the first `titles.length` row texts contain
 * the expected titles in order. Returns the rows that satisfied the wait.
 */
export async function dockObserveChain(driver, { titles = [], rowCount = titles.length, timeoutMs = UI_TIMEOUT } = {}) {
  await expandDock(driver);
  let rows = [];
  try {
    await waitFor(async () => {
      rows = await readDockRows(driver);
      return rows.length >= rowCount;
    }, timeoutMs, `dock shows at least ${rowCount} rows`);
  } catch {
    throw await gap(driver, "subagent-dock-rows", `expected >=${rowCount} rows, saw ${JSON.stringify(rows)}`);
  }
  const depths = rows.map((r) => r.depth);
  const monotonic = depths.every((d, i) => i === 0 || d >= depths[i - 1]);
  if (!monotonic) {
    throw await gap(driver, "subagent-dock-depth", `dock depths not non-decreasing: ${JSON.stringify(rows)}`);
  }
  titles.forEach((title, i) => {
    if (!textMatchesTitle(rows[i]?.text ?? "", title)) {
      throw new Error(`dock row ${i} should contain "${title}" (saw: ${JSON.stringify(rows.map((r) => r.text))})`);
    }
  });
  return { rows };
}

/** Wait until the dock is fully collapsed away (no rows, dock unmounted). */
export async function dockWaitEmpty(driver, timeoutMs = 30_000) {
  await waitFor(async () => (await readDockRows(driver)).length === 0, timeoutMs, "dock empty (no active rows)");
}

/**
 * Probe a dock row's per-row Stop button (SubagentStopButton compact:
 * `button.stop-btn`, aria-label "Stop <name>"). Returns null when the row
 * or its stop control is absent — the caller records NOT RUN for that
 * segment instead of substituting an IPC call.
 */
export async function probeDockRowStop(driver, titleText) {
  const info = await driver.evaluate(`(() => { ${RESOLVER}
    const rows = Array.from(document.querySelectorAll(".subagent-dock-row"));
    const row = rows.find((r) => new RegExp(${JSON.stringify(titleBoundaryPattern(titleText))}).test(r.textContent ?? ""));
    if (!row) return null;
    const btn = row.querySelector("button.stop-btn, button[aria-label^='Stop']");
    return __orgInfo(btn ?? null);
  })()`).catch(() => null);
  return info?.found ? info : null;
}

/** Real CDP click on a dock row's Stop button (row found by title text).
 * Opt-in `opts.stopActionTrace` runs the same single press under the
 * invoke-boundary trace and returns its classification record (or throws
 * the classified action failure); the default path is unchanged. */
export async function clickDockRowStop(driver, titleText, opts = {}) {
  // Rows exist in the DOM while the dock is collapsed, but the collapsed
  // clip makes them non-hit-testable; expand first (the S1 dock path).
  await expandDock(driver).catch(() => null);
  const press = (beforePointer) => realClickIn(driver, `
    const rows = Array.from(document.querySelectorAll(".subagent-dock-row"));
    const row = rows.find((r) => new RegExp(${JSON.stringify(titleBoundaryPattern(titleText))}).test(r.textContent ?? ""));
    const el = row?.querySelector("button.stop-btn, button[aria-label^='Stop']");
    return __orgInfo(el ?? null);`, `dock-row-stop:${titleText}`, UI_TIMEOUT, null, beforePointer);
  if (opts.stopActionTrace === true) {
    return runTracedStopClick(driver, {
      surfaceLabel: `dock-row-stop:${titleText}`,
      titleText,
      panel: false,
      expectedSessionId: opts.expectedSessionId ?? null,
      expectedDelegationId: opts.expectedDelegationId ?? null,
      waitMsOverride: opts.stopActionTraceWaitMs ?? null,
      click: press,
    });
  }
  return press(null);
}

/**
 * Open a subagent transcript tab. Prefers the dock row's main action (the
 * S1 path); falls back to the settled task card in the transcript (the
 * post-restart S9 path, where no dock exists).
 */
export async function openSubagentTabByTitle(driver, titleText, opts = {}) {
  const observer = opts.observer ?? null;
  emitPhase(observer, { phase: "resolve-start", surface: "open-by-title", titleText });
  const dockRowResult = await driver.evaluate(
    `Boolean(Array.from(document.querySelectorAll(".subagent-dock-row")).find((r) => new RegExp(${JSON.stringify(titleBoundaryPattern(titleText))}).test(r.textContent ?? "")))`,
  ).catch(() => null);
  const dockRow = dockRowResult === true;
  // Tri-state on the stamp: true/false are answers, null is unknown (the
  // evaluate itself failed) and must never read as a measured absent.
  // Routing below treats unknown exactly as absent, as before.
  emitPhase(observer, {
    phase: "resolve-done", surface: "open-by-title", titleText,
    dockRow: dockRowResult === true ? true : dockRowResult === false ? false : null,
  });
  const doOpenClick = async (beforePointer) => {
    if (dockRow) {
      await expandDock(driver, observer, titleText);
      return realClickIn(driver, `
        const rows = Array.from(document.querySelectorAll(".subagent-dock-row"));
        const titleRe = new RegExp(${JSON.stringify(titleBoundaryPattern(titleText))});
        const pinKey = "__orgDockPin_" + ${JSON.stringify(titleText)};
        // Title only finds the candidate on the first resolution. The
        // row's stable key then pins the dispatch: every later poll
        // resolves ONLY the pinned row, so a reorder or single-row reuse
        // for another chain fails closed instead of silently switching
        // workers at the same coordinates.
        let row = window[pinKey] ? rows.find((r) => r.getAttribute?.("data-dock-row-key") === window[pinKey]) ?? null : null;
        // Pin lifecycle: the pin binds ONE execution generation. When
        // the pinned row no longer exists (its turn ended and the
        // dock now holds a same-title row for the next execution),
        // forget the pin so the title resolution below binds the
        // CURRENT row's key before settle clicks. While the pinned
        // row exists the pin still fails closed on any swap; re-pin
        // happens only at a fresh resolution, never mid-settle drift
        // (stability identity checks below still gate the click).
        if (!row && window[pinKey]) window[pinKey] = null;
        if (!row && !window[pinKey]) {
          const matches = rows.filter((r) => titleRe.test(r.textContent ?? ""));
          const openable = matches.filter((r) => { const b = r.querySelector(".subagent-dock-row-main"); return Boolean(b) && b.disabled !== true; });
          row = (openable.length > 0 ? openable[openable.length - 1] : matches[0]) ?? null;
          const key = row?.getAttribute?.("data-dock-row-key") ?? null;
          if (key) window[pinKey] = key;
        }
        const el = row?.querySelector(".subagent-dock-row-main") ?? row;
        return __orgInfo(el ?? null);`, `dock-row-open:${titleText}`, UI_TIMEOUT, observer, beforePointer);
    }
    return realClickIn(driver, `
      const cards = Array.from(document.querySelectorAll(".subagent-task"));
      const matches = cards.filter((c) => new RegExp(${JSON.stringify(titleBoundaryPattern(titleText))}).test(c.textContent ?? ""));
      // One logical worker can have several segments in dispatch order
      // (transcript order): an admission-rejected attempt stays
      // data-outcome="failed" with a disabled button (no delegation was
      // created, so the product cannot open it), while the successful
      // retry is the dispatch that actually started. Follow that dispatch
      // relation: target the LATEST segment the product can open — its
      // button is not disabled. When every matching segment is
      // unopenable, keep the FIRST match so the press-disabled guard
      // fails closed on the rejected segment itself (never skipped,
      // never force-clicked, never an arbitrary same-title card).
      const openable = matches.filter((c) => {
        const btn = c.querySelector(".subagent-task-card");
        return Boolean(btn) && btn.disabled !== true;
      });
      const card = openable.length > 0 ? openable[openable.length - 1] : matches[0];
      const el = card?.querySelector(".subagent-task-card");
      return __orgInfo(el ?? null);`, `task-card-open:${titleText}`, UI_TIMEOUT, observer, beforePointer);
  };
  // Opt-in click-receipt diagnostic: wraps ONLY the existing real pointer
  // click above (no force click, no retry, no synthetic replacement).
  // Default path (no clickDiagnostic) is byte-for-byte the prior behavior.
  let clickDiagnostic = null;
  if (opts.clickDiagnostic === true) {
    const stableRef = { value: null };
    let diagToken = null;
    let capturedAssessment = null;
    try {
      clickDiagnostic = await withClickDiagnostic(driver, {
        stableIdentityRef: stableRef,
        onInstalled: (t) => { diagToken = t; },
        onAssessment: (a) => { capturedAssessment = a; },
        postWaitMs: opts.clickDiagnosticPostWaitMs,
        run: () => doOpenClick(async (info) => {
          stableRef.value = info?.identity ?? null;
          if (diagToken) {
            await driver.evaluate(clickDiagnosticBindScript(diagToken, info?.identity?.messageId ?? null, info?.identity?.dockRowKey ?? null)).catch(() => null);
          }
        }),
      });
    } catch (error) {
      // Retain the failure-path diagnostic record before propagating the
      // original error unchanged (no masking, no retry click).
      emitPhase(observer, { phase: "click-diagnostic", surface: "open-by-title", titleText, clickDiagnostic: capturedAssessment, runError: String(error?.message ?? error).slice(0, 300) });
      throw error;
    }
    emitPhase(observer, { phase: "click-diagnostic", surface: "open-by-title", titleText, clickDiagnostic });
  } else {
    await doOpenClick(null);
  }
  emitPhase(observer, { phase: "panel-wait-start", surface: "subagent-panel", titleText });
  await waitResolved(driver, UI.subagentTab, "subagent-transcript-tab (open by title)");
  emitPhase(observer, { phase: "panel-found", surface: "subagent-panel", titleText });
  // Additive identity-bound readiness (opt-in): poll the caller-supplied
  // probe until isReady(state, titleText) holds or the finite deadline
  // expires. Never throws on timeout — the caller records the bounded
  // last state (incl. target mismatch) instead of a fresh full-DOM dump.
  // Default path (no readyCheck) is unchanged and returns undefined.
  if (opts.readyCheck && typeof opts.readyCheck.panelProbe === "function" && typeof opts.readyCheck.isReady === "function") {
    const timeoutMs = opts.readyCheck.timeoutMs ?? UI_TIMEOUT;
    const deadline = Date.now() + timeoutMs;
    emitPhase(observer, { phase: "panel-ready-start", surface: "subagent-panel", titleText, timeoutMs });
    let lastState = null;
    let ready = false;
    for (;;) {
      try { lastState = await opts.readyCheck.panelProbe(driver); } catch { lastState = null; }
      let ok = false;
      try { ok = Boolean(opts.readyCheck.isReady(lastState, opts.readyCheck.titleText ?? titleText)); } catch { ok = false; }
      if (ok) { ready = true; break; }
      if (Date.now() >= deadline) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const boundedState = lastState && typeof lastState === "object"
      ? {
          present: Boolean(lastState.present),
          header: typeof lastState.header === "string" ? lastState.header.slice(0, 300) : null,
          ancestry: typeof lastState.ancestry === "string" ? lastState.ancestry.slice(0, 300) : null,
          tabLabel: typeof lastState.tabLabel === "string" ? lastState.tabLabel.slice(0, 120) : null,
          loading: Boolean(lastState.loading),
          error: typeof lastState.error === "string" ? lastState.error.slice(0, 300) : null,
          hydrationState: typeof lastState.hydrationState === "string" ? lastState.hydrationState : null,
          loadedCount: typeof lastState.loadedCount === "number" ? lastState.loadedCount : null,
          mountedCount: typeof lastState.mountedCount === "number" ? lastState.mountedCount : null,
        }
      : { present: false };
    emitPhase(observer, {
      phase: ready ? "panel-ready" : "panel-ready-timeout",
      surface: "subagent-panel", titleText, timeoutMs, panelState: boundedState,
    });
    return { panelReady: ready, panelState: boundedState, ...(clickDiagnostic ? { clickDiagnostic } : {}) };
  }
  if (clickDiagnostic) return { clickDiagnostic };
  return undefined;
}

/**
 * Close the open subagent panel via its real work-panel tab close button
 * (additive; panel absent -> structured no-op, never throws). The tab is
 * resolved by its visible label matching titleText.
 */
export async function closeSubagentPanel(driver, { titleText, timeoutMs = UI_TIMEOUT } = {}) {
  const present = await driver.evaluate(
    `Boolean(document.querySelector('[data-testid="subagent-transcript-tab"]'))`,
  ).catch(() => false);
  if (!present) return { closed: false, reason: "panel-absent" };
  await realClickIn(driver, `
    const tabs = Array.from(document.querySelectorAll(".work-panel-tab"));
    const tab = tabs.find((t) => new RegExp(${JSON.stringify(titleBoundaryPattern(titleText ?? ""))}).test(t.querySelector(".work-panel-tab-label")?.textContent ?? ""));
    const el = tab?.querySelector(".work-panel-tab-close") ?? null;
    return __orgInfo(el);`, `work-panel-tab-close:${titleText}`, timeoutMs);
  try {
    await waitFor(async () => driver.evaluate(
      `!document.querySelector('[data-testid="subagent-transcript-tab"]')`,
    ).catch(() => false), timeoutMs, "subagent panel closed");
  } catch {
    return { closed: false, reason: "panel-still-present" };
  }
  return { closed: true, reason: "closed" };
}

const PANEL_SCOPE = '[data-testid="subagent-transcript-tab"]';

/** Visible text of the open subagent transcript panel ("" until mounted). */
export async function subagentPanelText(driver) {
  return driver.evaluate(
    `document.querySelector(${JSON.stringify(PANEL_SCOPE)})?.textContent?.trim().replace(/\\s+/g, " ") ?? ""`,
  ).catch(() => "");
}

/**
 * Type into the subagent panel composer (scoped to the transcript tab, so
 * the main composer is never touched). Uses the editor's own insertText
 * command, which fires the same input events real typing produces; the
 * draft mirror (editDraft) observes them.
 */
export async function subagentPanelType(driver, text) {
  await waitResolved(driver, [{ css: `${PANEL_SCOPE} .composer-input[contenteditable="true"]` }], "subagent-panel-composer");
  const typed = await driver.evaluate(`(() => {
    const editor = document.querySelector(${JSON.stringify(`${PANEL_SCOPE} .composer-input[contenteditable="true"]`)});
    if (!editor) return false;
    editor.focus();
    document.execCommand("selectAll", false, null);
    return document.execCommand("insertText", false, ${JSON.stringify(text)});
  })()`).catch(() => false);
  if (!typed) throw await gap(driver, "subagent-panel-type", "editor insertText refused");
  await waitFor(async () => {
    const panel = await driver.evaluate(
      `document.querySelector(${JSON.stringify(`${PANEL_SCOPE} .composer-input[contenteditable="true"]`)})?.textContent ?? ""`,
    ).catch(() => "");
    return panel.includes(text);
  }, 10_000, "subagent panel composer shows typed text");
}

/** Click the panel composer's Send button by its localized aria-label. */
export async function subagentPanelClickSend(driver, ariaLabel) {
  await clickCandidate(driver, [{ aria: ariaLabel }, { aria: "Send to subagent" }, { aria: "Send" }], `subagent-panel-send:${ariaLabel}`, { scopeCss: PANEL_SCOPE });
}

/**
 * Probe the panel footer's Stop button (shown while running with an empty
 * draft; SubagentTranscriptTab primaryAction). Null when absent.
 */
export async function probeSubagentPanelStop(driver) {
  const info = await driver.evaluate(`(() => { ${RESOLVER}
    const panel = document.querySelector(${JSON.stringify(PANEL_SCOPE)});
    const btn = panel?.querySelector(".subagent-transcript-composer button.stop-btn, .subagent-transcript-composer button[aria-label^='Stop']");
    return __orgInfo(btn ?? null);
  })()`).catch(() => null);
  return info?.found ? info : null;
}

/** Real CDP click on the panel footer's Stop button.
 * Opt-in `opts.stopActionTrace` mirrors clickDockRowStop: same single
 * press under the invoke-boundary trace; default path unchanged. */
export async function clickSubagentPanelStop(driver, opts = {}) {
  const press = (beforePointer) => realClickIn(driver, `
    const panel = document.querySelector(${JSON.stringify(PANEL_SCOPE)});
    const el = panel?.querySelector(".subagent-transcript-composer button.stop-btn, .subagent-transcript-composer button[aria-label^='Stop']");
    return __orgInfo(el ?? null);`, "subagent-panel-stop", UI_TIMEOUT, null, beforePointer);
  if (opts.stopActionTrace === true) {
    return runTracedStopClick(driver, {
      surfaceLabel: "subagent-panel-stop",
      titleText: null,
      panel: true,
      expectedSessionId: opts.expectedSessionId ?? null,
      expectedDelegationId: opts.expectedDelegationId ?? null,
      waitMsOverride: opts.stopActionTraceWaitMs ?? null,
      click: press,
    });
  }
  return press(null);
}

/**
 * Paste an image into the subagent panel composer through a real DOM paste
 * event carrying a File (the same handler the user's clipboard paste hits:
 * TranscriptTab onPaste -> images.paste -> host staging). Waits until the
 * staged-image strip renders the attachment.
 */
export async function subagentPanelPasteImage(driver, pngBase64, name = "chain-test.png") {
  await waitResolved(driver, [{ css: `${PANEL_SCOPE} .composer-input[contenteditable="true"]` }], "subagent-panel-composer (paste)");
  const dispatched = await driver.evaluate(`(() => {
    const editor = document.querySelector(${JSON.stringify(`${PANEL_SCOPE} .composer-input[contenteditable="true"]`)});
    if (!editor) return false;
    const binary = atob(${JSON.stringify(pngBase64)});
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
    const file = new File([bytes], ${JSON.stringify(name)}, { type: "image/png" });
    const transfer = new DataTransfer();
    transfer.items.add(file);
    editor.focus();
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: transfer });
    return editor.dispatchEvent(event);
  })()`).catch(() => false);
  // dispatchEvent returns false when a handler calls preventDefault — the
  // panel's onPaste does exactly that once it accepts files, so false here
  // means "handled", not "refused". The staged-strip wait below is the
  // real acceptance check.
  void dispatched;
  try {
    await waitFor(async () => Boolean(await driver.evaluate(
      `document.querySelectorAll(${JSON.stringify(`${PANEL_SCOPE} .composer-attachment-image`)}).length > 0`,
    ).catch(() => false)), 15_000, "staged image rendered in subagent panel composer");
  } catch {
    throw await gap(driver, "subagent-panel-paste-image-staged", "pasted image never staged in the panel composer strip");
  }
}

/** Current text of the subagent panel composer editor (draft probe). */
export async function subagentPanelEditorText(driver) {
  return driver.evaluate(
    `document.querySelector(${JSON.stringify(`${PANEL_SCOPE} .composer-input[contenteditable="true"]`)})?.textContent ?? ""`,
  ).catch(() => "");
}

export async function saveScreenshot(driver, dir, name) {
  try {
    const png = await driver.captureScreenshot();
    const path = join(dir, name);
    writeFileSync(path, png);
    return path;
  } catch {
    return null;
  }
}
