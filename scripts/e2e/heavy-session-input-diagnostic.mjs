// Trusted-input diagnostic for the heavy-session product E2E
// (scripts/e2e-heavy-session-product.mjs), split out of
// heavy-session-tab-timing.mjs so that module stays focused on
// tab-switch decomposition. Measurement-only: it never replaces the
// runner's legacy execCommand probe (probeInputOnce) or its 100ms
// budget sample, and the runner invokes it only in the standard
// flow's idle tail (after root turn idle), never during streaming.
//
// Safety contract (this slice's review): the probe refuses to run
// unless the main composer is verified focused AND empty, so a real
// user draft is never overwritten or cleared. The insertion is real
// CDP Input.insertText (trusted events, one batch — NOT physical
// per-key typing, NOT execCommand). Listener/draft cleanup must be
// confirmed; any failure throws with the assessed sample attached
// (the runner records it and surfaces the error in result phases —
// nothing is silently swallowed).
import { waitFor } from "./wait.mjs";

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

export const INPUT_DIAGNOSTIC_KIND = "cdp-insertText-trusted-batch (NOT physical per-key typing; NOT execCommand)";
export const INPUT_LEGACY_KIND = "execCommand-insertText-untrusted (legacy budget sample, unchanged)";
export const INPUT_DIAGNOSTIC_TEXT = "hvprobeDiag";
export const INPUT_DIAGNOSTIC_TIMEOUT_MS = 5_000;

const MAIN_COMPOSER = `document.querySelectorAll('.composer-input[contenteditable="true"]')`;

export function inputDiagnosticInstallScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const existing = window[tok];
    if (existing) return { installed: true };
    const rec = { token: tok, events: [], framesPerfMs: [], trustedSeen: false, _rafStopped: false, targetEl: null };
    const noteEvent = (ev) => {
      try {
        if (rec.events.length >= 32) return;
        rec.events.push({
          type: typeof ev.type === "string" ? ev.type : null,
          trusted: ev.isTrusted === true,
          composerMain: rec.targetEl !== null && ev.target === rec.targetEl,
          eventTimeStampMs: typeof ev.timeStamp === "number" ? ev.timeStamp : null,
          atPerfMs: performance.now(),
          inputType: typeof ev.inputType === "string" ? ev.inputType : null,
          dataLength: typeof ev.data === "string" ? ev.data.length : null,
        });
        if (ev.isTrusted === true) rec.trustedSeen = true;
      } catch { /* diagnostic only */ }
    };
    rec._onInputBubble = (ev) => noteEvent(ev);
    try {
      document.addEventListener("input", rec._onInputBubble, { capture: false, passive: true });
      rec.installed = true;
      rec._rafStep = (t) => {
        try {
          if (typeof t === "number") rec.framesPerfMs.push(t);
          if (rec.framesPerfMs.length > 600) rec.framesPerfMs.splice(0, rec.framesPerfMs.length - 600);
          if (rec._rafStopped) return;
          requestAnimationFrame(rec._rafStep);
        } catch { /* diagnostic only */ }
      };
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(rec._rafStep);
    } catch { rec.installed = false; }
    window[tok] = rec;
    return { installed: rec.installed === true };
  })()`;
}

export function inputDiagnosticReadScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const rec = window[tok];
    if (!rec) return null;
    return {
      token: rec.token,
      readPerfMs: performance.now(),
      readEpochMs: Date.now(),
      events: (rec.events ?? []).slice(0, 32).map((e) => ({ ...e })),
      framesPerfMs: (rec.framesPerfMs ?? []).slice(),
      trustedSeen: rec.trustedSeen === true,
      installed: rec.installed === true,
    };
  })()`;
}

export function inputDiagnosticCleanupScript(token) {
  return `(() => {
    const tok = ${JSON.stringify(String(token))};
    const rec = window[tok];
    if (!rec) return { listenersRemoved: true, remaining: false };
    rec._rafStopped = true;
    let listenersRemoved = false;
    try {
      if (typeof document.removeEventListener === "function" && rec._onInputBubble) {
        document.removeEventListener("input", rec._onInputBubble, { capture: false });
      }
      listenersRemoved = true;
    } catch { listenersRemoved = false; }
    delete window[tok];
    return { listenersRemoved, remaining: Boolean(window[tok]) };
  })()`;
}

/**
 * Focus verification + target binding + empty-draft guard, one page
 * read: resolves the main composer (outside the work panel), requires
 * it empty BEFORE focusing (a non-empty main composer is a user draft
 * this probe must never overwrite), focuses it, verifies
 * document.activeElement is that element, and binds it as the only
 * accepted input target for this token. Returns facts, never throws
 * for the empty case (the runner decides refusal with the reason).
 */
export function inputDiagnosticFocusScript(token) {
  return `(() => {
    const composers = Array.from(${MAIN_COMPOSER});
    const main = composers.find((el) => !el.closest('[data-testid="work-panel"]')) ?? null;
    if (!main) return { focused: false, empty: false, reason: "no-main-composer" };
    const text = main.textContent ?? "";
    if (text.length > 0) return { focused: false, empty: false, reason: "main-composer-not-empty", textLength: text.length };
    main.focus();
    const focused = document.activeElement === main;
    const rec = window[${JSON.stringify(String(token))}];
    if (rec) rec.targetEl = focused ? main : null;
    return { focused, empty: true, reason: focused ? null : "focus-not-verified" };
  })()`;
}

/**
 * Clear ONLY the probe's own draft: succeeds only when the main
 * composer still holds exactly the diagnostic text; any other content
 * (user typed meanwhile) is left untouched and reported.
 */
export function inputDiagnosticClearScript() {
  return `(() => {
    const composers = Array.from(${MAIN_COMPOSER});
    const main = composers.find((el) => !el.closest('[data-testid="work-panel"]')) ?? null;
    if (!main) return { cleared: false, reason: "no-main-composer" };
    if ((main.textContent ?? "") !== ${JSON.stringify(INPUT_DIAGNOSTIC_TEXT)}) return { cleared: false, reason: "draft-changed-since-probe" };
    main.focus();
    document.execCommand("selectAll", false, null);
    document.execCommand("delete", false, null);
    return { cleared: (main.textContent ?? "") === "", reason: null };
  })()`;
}

export function inputDiagnosticMainTextScript() {
  return `(() => {
    const composers = Array.from(${MAIN_COMPOSER});
    const main = composers.find((el) => !el.closest('[data-testid="work-panel"]')) ?? null;
    return main ? (main.textContent ?? "") : null;
  })()`;
}

/**
 * Pure assessment. Perf deltas are renderer performance.now() domain;
 * runnerEpoch legs use the paired-read bracket. Coverage is
 * "measured" ONLY when a trusted input event targeted the bound main
 * composer AND both in-page legs are present AND cleanup was
 * confirmed; anything else is "unavailable" (legs that are present
 * are still reported as null-safe facts, but no verdict is inferred:
 * a leg is named dominant only at >=100ms and >=2x the other leg).
 * `textVisibleMs` is the bounded poll leg, kept for comparability
 * with the legacy budget sample; the in-page legs do not poll.
 */
export function assessInputDiagnostic({ read = null, sentAtEpochMs = null, textVisibleAtEpochMs = null, uncertaintyMs = 0, cleaned = null, error = null } = {}) {
  const unc = Math.max(0, num(uncertaintyMs) ?? 0);
  const cleanedOk = cleaned && typeof cleaned === "object" ? cleaned.listenersRemoved === true && cleaned.remaining !== true : null;
  const base = {
    kind: INPUT_DIAGNOSTIC_KIND,
    legacyKind: INPUT_LEGACY_KIND,
    uncertaintyMs: unc,
    cleaned: cleanedOk,
    error: error ? String(error).slice(0, 300) : null,
  };
  if (!read || typeof read !== "object") {
    return {
      ...base,
      coverage: "unavailable",
      verdict: "unknown-missing-data",
      error: base.error ?? "diagnostic read unavailable: trusted input NOT MEASURED",
      sentAtEpochMs: num(sentAtEpochMs),
      browserEventAtPerfMs: null,
      nextFrameAtPerfMs: null,
      runnerToBrowserEventMs: null,
      browserEventToNextFrameMs: null,
      sentToNextFrameMs: null,
      textVisibleMs: null,
    };
  }
  const events = (Array.isArray(read.events) ? read.events : []).filter((e) => e && e.type === "input");
  const trustedMain = events.find((e) => e.trusted === true && e.composerMain === true && num(e.eventTimeStampMs) !== null) ?? null;
  const trustedOther = events.filter((e) => e.trusted === true && e.composerMain !== true);
  const untrusted = events.filter((e) => e.trusted !== true);
  const offset = num(read.readEpochMs) !== null && num(read.readPerfMs) !== null ? read.readEpochMs - read.readPerfMs : null;
  const span = (a, b) => (num(a) !== null && num(b) !== null ? Math.round((num(b) - num(a)) * 1000) / 1000 : null);
  const frames = (Array.isArray(read.framesPerfMs) ? read.framesPerfMs.map(num).filter((v) => v !== null) : []).sort((a, b) => a - b);
  let nextFrameAtPerfMs = null;
  if (trustedMain) {
    const hit = frames.find((f) => f >= trustedMain.eventTimeStampMs);
    nextFrameAtPerfMs = hit === undefined ? null : hit;
  }
  const browserEventToNextFrameMs = span(trustedMain?.eventTimeStampMs, nextFrameAtPerfMs);
  let runnerToBrowserEventMs = null;
  if (trustedMain && num(sentAtEpochMs) !== null && offset !== null) {
    const raw = Math.round((trustedMain.eventTimeStampMs + offset - sentAtEpochMs) * 1000) / 1000;
    runnerToBrowserEventMs = raw >= 0 ? raw : null;
  }
  const bothLegs = runnerToBrowserEventMs !== null && browserEventToNextFrameMs !== null;
  let verdict = "unknown-missing-data";
  if (bothLegs) {
    const hi = Math.max(runnerToBrowserEventMs, browserEventToNextFrameMs);
    const lo = Math.min(runnerToBrowserEventMs, browserEventToNextFrameMs);
    verdict = hi >= 100 && hi >= 2 * Math.max(0, lo)
      ? (runnerToBrowserEventMs >= browserEventToNextFrameMs ? "runner-to-browser-event-dominant" : "browser-event-to-next-frame-dominant")
      : "no-single-dominant-segment";
  }
  return {
    ...base,
    coverage: trustedMain && bothLegs && cleanedOk === true ? "measured" : "unavailable",
    verdict: trustedMain && bothLegs ? verdict : "unknown-missing-data",
    sentAtEpochMs: num(sentAtEpochMs),
    browserEventAtPerfMs: num(trustedMain?.eventTimeStampMs),
    browserEventStampAtPerfMs: num(trustedMain?.atPerfMs),
    inputType: trustedMain?.inputType ?? null,
    dataLength: num(trustedMain?.dataLength),
    trustedOtherTargetCount: trustedOther.length,
    untrustedEventCount: untrusted.length,
    nextFrameAtPerfMs,
    runnerToBrowserEventMs,
    browserEventToNextFrameMs,
    sentToNextFrameMs: bothLegs ? Math.round((runnerToBrowserEventMs + browserEventToNextFrameMs) * 1000) / 1000 : null,
    textVisibleMs: num(sentAtEpochMs) !== null && num(textVisibleAtEpochMs) !== null
      ? Math.max(0, Math.round((num(textVisibleAtEpochMs) - num(sentAtEpochMs)) * 1000) / 1000) : null,
    textVisibleBasis: "bounded poll leg (<=timeoutMs), kept only for comparability with the execCommand budget sample; in-page legs above do not poll",
    frameBasis: "next rAF timestamp after the trusted input event timeStamp (frame callback time), NOT paint",
  };
}

/**
 * Run one diagnostic insertion against a driver exposing
 * evaluate/insertText. Refuses (throws, sample attached) when the
 * main composer is not verified focused+empty. Cleanup (listeners +
 * draft) is attempted in finally and must be confirmed; an
 * unconfirmed cleanup or a changed draft is a visible thrown error
 * carrying `error.sample`. On success returns the assessed sample.
 */
export async function runInputDiagnostic(driver, { token, timeoutMs = INPUT_DIAGNOSTIC_TIMEOUT_MS } = {}) {
  if (!token) throw new TypeError("runInputDiagnostic requires a token");
  const errors = [];
  let read = null;
  let cleaned = null;
  let sentAt = null;
  let textVisibleAt = null;
  let bracket = 0;
  const fail = (message) => {
    const sample = assessInputDiagnostic({ read, sentAtEpochMs: sentAt, textVisibleAtEpochMs: textVisibleAt, uncertaintyMs: bracket, cleaned, error: message });
    const err = new Error(message);
    err.sample = sample;
    err.diagnosticErrors = errors;
    return err;
  };
  try {
    const installed = await driver.evaluate(inputDiagnosticInstallScript(token));
    if (!installed || installed.installed !== true) throw fail("input diagnostic: in-page listener install refused");
    const focus = await driver.evaluate(inputDiagnosticFocusScript(token));
    if (focus?.focused !== true || focus?.empty !== true) {
      throw fail(`input diagnostic refused (main composer must be verified focused and empty): ${focus?.reason ?? "focus-check-failed"}`);
    }
    if (typeof driver.insertText !== "function") throw fail("input diagnostic: driver.insertText unavailable (no CDP Input.insertText seam)");
    sentAt = Date.now();
    await driver.insertText(INPUT_DIAGNOSTIC_TEXT);
    await waitFor(async () => {
      const text = await driver.evaluate(inputDiagnosticMainTextScript()).catch(() => null);
      if (typeof text === "string" && text.includes(INPUT_DIAGNOSTIC_TEXT)) { textVisibleAt = Date.now(); return true; }
      return false;
    }, timeoutMs, "diagnostic probe text visible in main composer");
  } catch (error) {
    if (error && error.sample) throw error;
    errors.push(String(error?.message ?? error).slice(0, 300));
  } finally {
    const readStart = Date.now();
    read = await driver.evaluate(inputDiagnosticReadScript(token)).catch(() => null);
    bracket = Date.now() - readStart;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      cleaned = await driver.evaluate(inputDiagnosticCleanupScript(token)).catch(() => null);
      if (cleaned && cleaned.listenersRemoved === true && cleaned.remaining === false) break;
    }
    if (!cleaned || cleaned.listenersRemoved !== true || cleaned.remaining !== false) {
      errors.push("input diagnostic cleanup unconfirmed: listeners may remain installed");
    }
    const clear = await driver.evaluate(inputDiagnosticClearScript()).catch(() => null);
    if (!clear || clear.cleared !== true) {
      errors.push(`input diagnostic draft clear unconfirmed: ${clear?.reason ?? "clear-evaluate-failed"}`);
    }
  }
  if (errors.length) throw fail(errors.join("; "));
  return assessInputDiagnostic({ read, sentAtEpochMs: sentAt, textVisibleAtEpochMs: textVisibleAt, uncertaintyMs: bracket, cleaned });
}
