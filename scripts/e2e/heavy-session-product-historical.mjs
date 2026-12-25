// Historical-tab opening for the heavy-session product E2E: explicit
// identity selection, public upward navigation into the mounted window,
// real CDP clicks, panel-identity verification, fail-fast under finite
// deadlines. Split out of the runner so the selection/navigation/progress
// logic is importable and testable against a fake driver boundary (no
// Electron): tests fake only `evaluate`/`realWheel`/`realClick` at the
// seam the CDP driver exposes; everything below is the real logic.
//
// Public navigation contract (product evidence, apps/desktop/src):
// - The transcript mounts a trailing window at load (15 rows first commit,
//   then a >=60-row steady window; lib/transcript-window.ts), over a
//   loaded page of the newest 100 main rows (TRANSCRIPT_PAGE_SIZE).
// - Scrolling to the top of the mounted window (scrollTop <= 120px,
//   lib/transcript-scroll.ts HISTORY_REVEAL_THRESHOLD_PX) escalates in
//   two stages: grow the mounted window by 40 rows, and only once it
//   covers everything loaded, fetch the next older 100-row page
//   (useTranscriptScroll reachTop + planTopReach; store loadTranscriptPage
//   "before"). Both stages are driven by a real upward scroll gesture on
//   the `[data-scroll-owner="transcript"]` scroller — exactly what the
//   harness driver's realWheel (CDP Input.dispatchMouseEvent mouseWheel)
//   produces. No store access, no DOM fabrication, no windowing bypass.
import { setTimeout as delay } from "node:timers/promises";

import { waitFor } from "./wait.mjs";

export const HISTORICAL_PHASE_DEADLINE_MS = 300_000;
export const HISTORICAL_PER_TARGET_MS = 45_000;
// Product-side "at the top" band (HISTORY_REVEAL_THRESHOLD_PX). Mirrored
// here only to pace wheel bursts; the product decides continuation.
export const HISTORICAL_TOP_BAND_PX = 120;

const DEFAULTS = {
  wheelDeltaY: -1200, // one real wheel tick upward, per burst step
  maxWheelTicksPerRound: 80,
  probeEveryTicks: 10,
  settleMs: 8_000, // wait for a grow/page commit after reaching the top
  pollMs: 250,
  maxStallRounds: 2, // at-top rounds with zero window progress before failing
};

/** Pure read (no scrollIntoView): is the card mounted, and window metrics. */
export function historicalProbeExpression(callId) {
  return `(() => {
    const cards = Array.from(document.querySelectorAll(".subagent-task"));
    const card = cards.find((el) => el.getAttribute("data-message-id") === ${JSON.stringify(callId)}) ?? null;
    const scroller = document.querySelector('[data-scroll-owner="transcript"]');
    const sr = scroller?.getBoundingClientRect() ?? null;
    const cr = card?.getBoundingClientRect() ?? null;
    const atBottom = Boolean(scroller && scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 1);
    const centerY = cr ? cr.top + cr.height / 2 : null;
    const bandBottom = sr ? sr.top + (atBottom ? 1 : 0.8) * (sr.bottom - sr.top) : null;
    const inViewport = Boolean(card && cr && sr && centerY >= sr.top && centerY <= bandBottom);
    const cardPosition = !card || !cr || !sr ? null : centerY < sr.top ? "above" : centerY > bandBottom ? "below" : "in";
    return {
      callId: ${JSON.stringify(callId)},
      cardPresent: Boolean(card),
      cardInViewport: inViewport,
      cardPosition,
      cardRect: cr ? { x: cr.left + cr.width / 2, y: cr.top + cr.height / 2, w: cr.width, h: cr.height, top: cr.top, bottom: cr.bottom } : null,
      headTaskId: cards[0]?.getAttribute("data-message-id") ?? null,
      mountedTaskCount: cards.length,
      scrollTop: scroller ? scroller.scrollTop : null,
      scrollHeight: scroller ? scroller.scrollHeight : null,
      clientHeight: scroller ? scroller.clientHeight : null,
      scrollerCenter: sr && sr.width > 0 && sr.height > 0
        ? { x: sr.left + sr.width / 2, y: sr.top + sr.height / 2 }
        : null,
    };
  })()`;
}

/** Click snapshot: pure read (never scrolls — a programmatic scroll is not a
 * user gesture, does not release follow-tail, and re-centering at measure
 * time would mask the re-pin between proof and press). Hit-tests center. */
export function historicalSnapshotExpression(callId) {
  return `(() => {
    const card = Array.from(document.querySelectorAll(".subagent-task"))
      .find((el) => el.getAttribute("data-message-id") === ${JSON.stringify(callId)}) ?? null;
    const btn = card?.querySelector(".subagent-task-card") ?? null;
    const titleText = btn?.querySelector(".subagent-task-title")?.textContent?.trim() ?? null;
    let rect = null;
    let hitOk = false;
    let hitDesc = null;
    if (btn) {
      /* pure read: navigation owns positioning via real wheel */
      const r = btn.getBoundingClientRect();
      rect = { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height, top: r.top, bottom: r.bottom };
      const at = document.elementFromPoint(rect.x, rect.y);
      hitOk = Boolean(at && (at === btn || btn.contains(at) || at.closest?.("button") === btn));
      // Public-DOM hit evidence: what a real press at this center would
      // actually land on (diagnostics only; hitOk above remains the gate).
      hitDesc = at
        ? at.tagName.toLowerCase() + (at.getAttribute("data-testid") ? "[data-testid=" + at.getAttribute("data-testid") + "]" : "") + "." + String(at.getAttribute("class") ?? "").trim().split(/\\s+/).slice(0, 3).join(".")
        : null;
    }
    // Settings plate visibility (public classes, same shell the shared UI
    // helpers resolve): the retained plate stays mounted-but-hidden after
    // a real close, so presence alone means nothing — report visibility.
    const shell = document.querySelector(".settings-shell, .settings-nav");
    const shellRect = shell?.getBoundingClientRect() ?? null;
    const shellStyle = shell ? getComputedStyle(shell) : null;
    const settingsVisible = Boolean(
      shell && shellRect && shellRect.width > 0 && shellRect.height > 0 &&
      shellStyle.display !== "none" && shellStyle.visibility !== "hidden",
    );
    const dockRowEls = Array.from(document.querySelectorAll(".subagent-dock-row"));
    const dockRows = dockRowEls.slice(0, 4).map((el) => (el.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 80));
    const panel = document.querySelector('[data-testid="subagent-transcript-tab"]');
    const panelRect = panel?.getBoundingClientRect() ?? null;
    const scroller = document.querySelector('[data-scroll-owner="transcript"]');
    return {
      callId: ${JSON.stringify(callId)},
      cardPresent: Boolean(card),
      cardClass: card?.getAttribute("class") ?? null,
      panelOpen: Boolean(card?.classList.contains("is-panel-open")),
      buttonPresent: Boolean(btn),
      buttonDisabled: btn ? btn.disabled === true : null,
      titleText,
      rect,
      hitOk,
      hitDesc,
      settingsVisible,
      dockRows,
      panelPresent: Boolean(panel),
      panelVisible: Boolean(panelRect && panelRect.width > 0 && panelRect.height > 0),
      panelTextHead: panel ? (panel.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 240) : null,
      scrollTop: scroller ? scroller.scrollTop : null,
      scrollHeight: scroller ? scroller.scrollHeight : null,
    };
  })()`;
}

function windowProgress(before, after) {
  // Monotonic, observable progress of the mounted window toward older rows:
  // the head task changed, more task cards mounted, or the scrollable
  // height grew (a grow or an older page landed). Plain scrollTop travel
  // inside the same window is NOT counted here.
  return Boolean(
    after?.cardPresent ||
    (after && before && after.headTaskId !== before.headTaskId) ||
    (after && before && after.mountedTaskCount > before.mountedTaskCount) ||
    (after && before && after.scrollHeight > before.scrollHeight),
  );
}

/**
 * Bring `target`'s card into the mounted window through the product's own
 * upward scroll paging. Returns a navigation trail; throws (fail-fast,
 * never substitutes another chain) when the deadline passes or when
 * at-the-top rounds stop producing window progress — that trail is the
 * precise gap report for a human decision.
 */

/** Navigation success is one fact, read without scrolling: the card is
 * mounted AND inside the scroller viewport. Mounted-but-offscreen does
 * not count — positioning it is navigation's job (real wheel), never a
 * programmatic scroll in a snapshot. */
function probeInViewport(probe) {
  return Boolean(probe?.cardPresent && probe.cardInViewport);
}
export async function bringHistoricalTargetIntoWindow(driver, target, deadlineAt, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const now = opts.now ?? Date.now;
  const remaining = () => Math.max(0, deadlineAt - now());
  const trail = [];
  let probe = await driver.evaluate(historicalProbeExpression(target.callId)).catch(() => null);
  trail.push({ round: 0, phase: "initial-probe", probe });
  if (probeInViewport(probe)) return { trail, wheelTicks: 0, rounds: 0 };
  if (!probe?.scrollerCenter) {
    throw new Error(
      `historical navigation failed for chain ${target.chainIndex} callId=${target.callId}: transcript scroller [data-scroll-owner="transcript"] not found/visible; trail=${JSON.stringify(trail)}`,
    );
  }
  let wheelTicks = 0;
  let stallRounds = 0;
  for (let round = 1; ; round += 1) {
    if (remaining() <= 0) {
      throw new Error(
        `historical navigation deadline exceeded for chain ${target.chainIndex} callId=${target.callId} after ${round - 1} round(s)/${wheelTicks} wheel tick(s); target not mounted; trail=${JSON.stringify(trail)}`,
      );
    }
    // Stage 0: mounted but outside the viewport — position it with real
    // wheel travel toward the card (a user gesture releases follow-tail;
    // a programmatic scroll would be re-pinned). Probe after every tick
    // so the burst cannot jump past the card.
    if (probe?.cardPresent && probe.cardPosition && probe.cardPosition !== "in" && probe.scrollerCenter) {
      const posBaseline = probe;
      let positioned = false;
      for (let tick = 0; tick < opts.maxWheelTicksPerRound; tick += 1) {
        if (remaining() <= 0) break;
        const dir = probe.cardPosition === "above" ? -1 : 1;
        // Quarter-viewport steps: a full paging tick can jump clean over
        // the viewport and oscillate around the card forever.
        const step = Math.max(50, Math.min(Math.abs(opts.wheelDeltaY), Math.floor((probe.clientHeight ?? 800) / 4) || 200));
        await driver.realWheel(probe.scrollerCenter.x, probe.scrollerCenter.y, dir * step);
        wheelTicks += 1;
        probe = await driver.evaluate(historicalProbeExpression(target.callId)).catch(() => probe);
        if (probeInViewport(probe)) { positioned = true; break; }
        if (!probe?.cardPresent || !probe.cardPosition || probe.cardPosition === "in") break;
      }
      trail.push({ round, phase: "wheel-position", wheelTicks, positioned, probe });
      if (positioned) return { trail, wheelTicks, rounds: round };
      const posProgress = Boolean(probe && posBaseline && (probe.scrollTop !== posBaseline.scrollTop || probe.cardPosition !== posBaseline.cardPosition || probe.cardPresent !== posBaseline.cardPresent));
      if (!posProgress) {
        stallRounds += 1;
        if (stallRounds >= opts.maxStallRounds) {
          throw new Error(
            `historical navigation stalled for chain ${target.chainIndex} callId=${target.callId}: ${stallRounds} round(s) with no positioning progress (card mounted but wheel travel did not move the viewport) after ${wheelTicks} wheel tick(s); public wheel positioning did not bring the target into the viewport within budget; trail=${JSON.stringify(trail)}`,
          );
        }
      } else {
        stallRounds = 0;
      }
      continue;
    }
    // Stage 1: real upward wheel travel on the transcript scroller until
    // the pane reports the top band (or the per-round tick cap). The
    // escalation commit may already land during travel (a scroll event
    // at the top triggers it), so progress is measured from the probe
    // taken before this round's travel, not from the post-travel probe.
    const roundBaseline = probe;
    const center = probe.scrollerCenter;
    for (let tick = 0; tick < opts.maxWheelTicksPerRound; tick += 1) {
      if (remaining() <= 0) break;
      await driver.realWheel(center.x, center.y, opts.wheelDeltaY);
      wheelTicks += 1;
      if ((tick + 1) % opts.probeEveryTicks === 0 || tick === opts.maxWheelTicksPerRound - 1) {
        probe = await driver.evaluate(historicalProbeExpression(target.callId)).catch(() => probe);
        if (probeInViewport(probe)) {
          trail.push({ round, phase: "wheel-travel", wheelTicks, probe });
          return { trail, wheelTicks, rounds: round };
        }
        if (probe?.cardPresent) break;
        if (probe && probe.scrollTop != null && probe.scrollTop <= HISTORICAL_TOP_BAND_PX) break;
      }
    }
    // Stage 2: settle — the grow/page commit lands asynchronously. Poll
    // for window progress (or the target appearing) within this round's
    // slice of the remaining budget.
    const before = roundBaseline;
    const settleDeadline = Math.min(deadlineAt, now() + opts.settleMs);
    let progressed = false;
    while (now() < settleDeadline) {
      await delay(Math.min(opts.pollMs, Math.max(0, settleDeadline - now())));
      probe = await driver.evaluate(historicalProbeExpression(target.callId)).catch(() => probe);
      if (probeInViewport(probe)) {
        trail.push({ round, phase: "settle", wheelTicks, probe });
        return { trail, wheelTicks, rounds: round };
      }
      if (windowProgress(before, probe)) { progressed = true; break; }
    }
    trail.push({ round, phase: "settle-end", wheelTicks, progressed, probe });
    if (probeInViewport(probe)) return { trail, wheelTicks, rounds: round };
    if (!progressed) {
      stallRounds += 1;
      if (stallRounds >= opts.maxStallRounds) {
        throw new Error(
          `historical navigation stalled for chain ${target.chainIndex} callId=${target.callId}: ${stallRounds} at-top round(s) with no mounted-window progress (head/count/scrollHeight unchanged) after ${wheelTicks} wheel tick(s); public upward paging did not bring the target into the window within budget; trail=${JSON.stringify(trail)}`,
        );
      }
    } else {
      stallRounds = 0;
    }
  }
}

/**
 * Open one historical chain tab: navigate into the window if needed,
 * prove the card clickable (present, enabled, expected title, hit-test,
 * stable rect across two polls), real-click it, and verify panel
 * ownership — primarily `is-panel-open` on the card (stable chain
 * identity), with the panel showing the chain title only as auxiliary.
 * `diagnose` (optional) enriches failure errors; failures always throw.
 */
export async function openHistoricalChainTab(driver, target, deadlineAt, options = {}) {
  const opts = { now: Date.now, ...options };
  const now = opts.now;
  const startedAt = now();
  const remaining = () => Math.max(0, deadlineAt - now());
  const fail = async (detail) => {
    const snapshot = await driver.evaluate(historicalSnapshotExpression(target.callId)).catch(() => null);
    const extra = opts.diagnose ? await opts.diagnose(driver).catch(() => null) : null;
    return new Error(
      `historical tab failed for chain ${target.chainIndex} callId=${target.callId} title=${JSON.stringify(target.title)}: ${detail} :: snapshot=${JSON.stringify(snapshot)}${extra ? ` dom=${JSON.stringify(extra)?.slice(0, 1200)}` : ""}`,
    );
  };

  const navigation = await bringHistoricalTargetIntoWindow(driver, target, deadlineAt, opts).catch(async (error) => {
    throw await fail(`public upward navigation did not mount the target within budget: ${error.message}`);
  });

  let snapshot = null;
  let prevSig = null;
  try {
    await waitFor(async () => {
      snapshot = await driver.evaluate(historicalSnapshotExpression(target.callId)).catch(() => null);
      if (!snapshot?.cardPresent || !snapshot.buttonPresent || snapshot.buttonDisabled) { prevSig = null; return false; }
      if (snapshot.titleText !== target.title || !snapshot.hitOk || !snapshot.rect) { prevSig = null; return false; }
      const sig = `${Math.round(snapshot.rect.x)},${Math.round(snapshot.rect.y)},${Math.round(snapshot.rect.w)},${Math.round(snapshot.rect.h)}`;
      if (sig === prevSig) return true;
      prevSig = sig;
      return false;
    }, remaining(), `historical card ${target.callId} clickable`, opts.pollMs ?? 25);
  } catch {
    throw await fail(`card by data-message-id was not present/enabled/hit-testable with the expected title within budget (${remaining()}ms remained at failure)`);
  }
  // Parked-mouse press proof. Diagnosis (passive capture, smoke Chain 2)
  // showed the press landing on transcript prose at the snapshot rect
  // even though a fresh snapshot hit-tested the card button there: the
  // snapshot's own scrollIntoView re-centers the card at measure time,
  // masking layout movement (follow-pin/relayout) between the proof and
  // the CDP press. So: park the mouse at the candidate point first (any
  // hover-triggered layout settles under the cursor), then prove
  // stability with NO-SCROLL reads — identical rect + button hit across
  // two polls — and press at that final rect without moving again.
  if (driver.moveMouse) await driver.moveMouse(snapshot.rect.x, snapshot.rect.y);
  let pressSnapshot = null;
  let parkedSig = null;
  try {
    await waitFor(async () => {
      pressSnapshot = await driver.evaluate(historicalSnapshotExpression(target.callId)).catch(() => null);
      if (!pressSnapshot?.cardPresent || !pressSnapshot.buttonPresent || pressSnapshot.buttonDisabled) { parkedSig = null; return false; }
      if (pressSnapshot.titleText !== target.title || !pressSnapshot.hitOk || !pressSnapshot.rect) { parkedSig = null; return false; }
      const sig = `${Math.round(pressSnapshot.rect.x)},${Math.round(pressSnapshot.rect.y)},${Math.round(pressSnapshot.rect.w)},${Math.round(pressSnapshot.rect.h)}`;
      if (sig === parkedSig) return true;
      parkedSig = sig;
      return false;
    }, remaining(), `historical card ${target.callId} stable under parked mouse`, opts.pollMs ?? 25);
  } catch {
    throw await fail(`card was not stable under the parked mouse (no-scroll reads) pressSnapshot=${JSON.stringify(pressSnapshot)}`);
  }
  const clickContext = {
    hitDesc: snapshot.hitDesc ?? null,
    settingsVisible: snapshot.settingsVisible ?? null,
    dockRows: snapshot.dockRows ?? null,
    pressHitDesc: pressSnapshot.hitDesc ?? null,
    pressSettingsVisible: pressSnapshot.settingsVisible ?? null,
    pressRect: pressSnapshot.rect ?? null,
    stableRect: snapshot.rect ?? null,
    rectDriftPx: snapshot.rect && pressSnapshot.rect
      ? Math.hypot(pressSnapshot.rect.x - snapshot.rect.x, pressSnapshot.rect.y - snapshot.rect.y)
      : null,
  };
  await driver.realClick(pressSnapshot.rect.x, pressSnapshot.rect.y);

  // Panel-wait timeline summary: distinguishes "panel never mounted"
  // from "mounted but invisible/unproven" without guessing.
  const panelTimeline = { polls: 0, sawPanelPresent: false, sawPanelVisible: false, sawSettingsVisible: false };
  let panelBasis = null;
  try {
    await waitFor(async () => {
      snapshot = await driver.evaluate(historicalSnapshotExpression(target.callId)).catch(() => null);
      if (snapshot) {
        panelTimeline.polls += 1;
        panelTimeline.sawPanelPresent ||= Boolean(snapshot.panelPresent);
        panelTimeline.sawPanelVisible ||= Boolean(snapshot.panelVisible);
        panelTimeline.sawSettingsVisible ||= Boolean(snapshot.settingsVisible);
      }
      if (!snapshot?.panelVisible) return false;
      if (snapshot.panelOpen) { panelBasis = "card-is-panel-open"; return true; }
      if (snapshot.panelTextHead?.includes(target.title)) { panelBasis = "panel-shows-title"; return true; }
      return false;
    }, remaining(), `historical panel for ${target.callId}`, opts.pollMs ?? 25);
  } catch {
    throw await fail(`real click landed but the panel did not prove this chain's identity (no is-panel-open, panel does not show the chain title) clickContext=${JSON.stringify(clickContext)} panelTimeline=${JSON.stringify(panelTimeline)}`);
  }
  return {
    ...target,
    ms: now() - startedAt,
    panelBasis,
    clickContext,
    panelTimeline,
    navigation: { rounds: navigation.rounds, wheelTicks: navigation.wheelTicks },
  };
}

/**
 * Open every target in order under one phase deadline. The first failure
 * throws — there is no swallow-and-try-next-chain path here.
 */
export async function openHistoricalTabs(driver, targets, options = {}) {
  const phaseDeadlineMs = options.phaseDeadlineMs ?? HISTORICAL_PHASE_DEADLINE_MS;
  const perTargetMs = options.perTargetMs ?? HISTORICAL_PER_TARGET_MS;
  const now = options.now ?? Date.now;
  const phaseStartedAt = now();
  const phaseDeadlineAt = phaseStartedAt + phaseDeadlineMs;
  const opened = [];
  for (const target of targets) {
    const deadlineAt = Math.min(phaseDeadlineAt, now() + perTargetMs);
    opened.push(await openHistoricalChainTab(driver, target, deadlineAt, options));
  }
  return {
    requested: targets.length,
    opened,
    phaseDeadlineMs,
    elapsedMs: now() - phaseStartedAt,
  };
}
