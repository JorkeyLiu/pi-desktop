// Recorders and pure analysis for the heavy-session product-path E2E.
//
// Measurement discipline mirrors scripts/e2e-transcript-stream-pipeline.mjs:
//   providerWrite (model fixture, its own clock)
//     -> envelope.ts (sidecar emit stamp, forwarded unchanged; split out
//        ONLY on an exact unique-token match — otherwise unknown)
//     -> preload receipt (renderer wall + perf stamps at piDesktop.on)
//     -> card/tab DOM token time (rAF sampler over the mounted subagent assistant
//        panel; a DOM commit time, never claimed as paint)
//   plus frame gaps / longtasks, and a post-stop drain observation.
// Hidden, unmounted tabs are never sampled: a token is eligible only while
// its worker's panel is the mounted one. Coalesced intermediate receipts
// may be conservatively covered by a later same-entity receipt; raw
// terminal/usage records are never dropped. No production fold function is
// consulted for the oracle — expected text/usage come from the fixture.


// Single panel scroll/identity seam, shared by both samplers and the
// panel probe. Real DOM (verified in SubagentTranscriptTab / WorkPanel):
// the worker panel's own scroller is
// div.subagent-transcript-scroll[data-scroll-owner="follow"] INSIDE
// [data-testid="subagent-transcript-tab"]; [data-scroll-owner="transcript"]
// is the MAIN transcript scroller and must never be queried inside the
// panel (it reads present-but-atBottom-null and can hit nested rows).
// The active work-panel tab carries a reliable data-work-panel-tab-id.
import { CAP_REFUSAL_RE, expectedCapacityRefusalWorkerIndex } from "./heavy-session-product-config.mjs";
import { triggerTurnOf } from "./heavy-session-product-model.mjs";

export const PANEL_FOLLOW_SCROLLER_SELECTOR = '.subagent-transcript-scroll[data-scroll-owner="follow"]';
export const ACTIVE_WORK_PANEL_TAB_SELECTOR = ".work-panel-tab.active[data-work-panel-tab-id]";
// Existing receipt->visible budget, reused as the observability deadline:
// a token still unseen when its panel switches away AFTER this deadline
// is a continuous miss (FAIL); leaving within it is observation-interrupted.
export const RECEIPT_VISIBLE_DEADLINE_MS = 250;
export function recorderScript({ sessionId, tokens }) {
  return `(() => {
    window.__HSP_RECEIPTS__ = [];
    window.__HSP_RECEIPT_SEQ__ = 0;
    window.__HSP_CARDS__ = [];
    window.__HSP_CARD_DROPPED__ = 0;
    window.__HSP_PANEL_SAMPLES__ = [];
    window.__HSP_PANEL_DROPPED__ = 0;
    window.__HSP_UNSUB__?.();
    window.__HSP_UNSUB__ = window.piDesktop.on(
      window.piDesktop.channels.event.agentMessage,
      (envelope) => {
        if (!envelope || envelope.sessionId !== ${JSON.stringify(sessionId)}) return;
        const event = envelope.event || {};
        const message = event.message || {};
        const rawContent = message.content;
        let textContent = null;
        if (typeof rawContent === "string") textContent = rawContent;
        else if (Array.isArray(rawContent)) {
          textContent = rawContent.map((b) => (typeof b === "string" ? b : b?.text || "")).join("");
        } else if (rawContent && typeof rawContent === "object" && typeof rawContent.text === "string") {
          textContent = rawContent.text;
        }
        // Task progress snapshots carry JSON content with details scalars
        // (delegationId/turns/toolCalls/usage/contextTokens/resumedFrom).
        // Extract scalars only; raw payloads are not retained longer than
        // the runner's drain. Missing/unparseable stays null, never 0.
        let det = null;
        let detParsed = false;
        if (typeof textContent === "string" && textContent.trim().startsWith("{")) {
          try { det = JSON.parse(textContent)?.details ?? null; detParsed = det !== null; } catch { det = null; }
        }
        if (!det && message.details && typeof message.details === "object") det = message.details;
        const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
        const receiptSeq = window.__HSP_RECEIPT_SEQ__;
        window.__HSP_RECEIPT_SEQ__ += 1;
        window.__HSP_RECEIPTS__.push({
          receiptSeq,
          receivedAtEpochMs: Date.now(),
          receivedAtPerfMs: performance.now(),
          envelopeTs: envelope.ts ?? null,
          announceOrder: envelope.announceOrder ?? null,
          type: event.type,
          role: message.role || null,
          messageId: message.id || null,
          agentName: message.agentName || event.agentName || null,
          parentToolCallId: message.parentToolCallId || null,
          contentLength: textContent === null ? null : textContent.length,
          content: textContent,
          deltaText: typeof event.deltaText === "string" ? event.deltaText : null,
          toolCallId: message.toolCallId || det?.toolCallId || null,
          delegationId: typeof det?.delegationId === "string" ? det.delegationId : null,
          delegationStatus: typeof det?.status === "string" ? det.status : null,
          resumedFrom: typeof det?.resumedFrom === "string" ? det.resumedFrom : null,
          detTurns: num(det?.turns),
          detToolCalls: num(det?.toolCalls),
          detUsageTotal: num(det?.usage?.totalTokens) ?? num(det?.usage?.total_tokens) ?? num(message.usage?.totalTokens),
          detContextTokens: num(det?.contextTokens),
          detParsed,
        });
      },
    );
    window.__HSP_VISIBLE__ = {};
    window.__HSP_FRAMES__ = [];
    window.__HSP_LONGTASKS__ = [];
    window.__HSP_DONE__ = false;
    try {
      const obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) window.__HSP_LONGTASKS__.push({ startPerfMs: e.startTime, durationMs: e.duration });
      });
      obs.observe({ entryTypes: ["longtask"] });
      window.__HSP_LONGTASK_OBS__ = obs;
    } catch { window.__HSP_LONGTASKS__.push({ startPerfMs: -1, durationMs: -1 }); }
    const tokens = ${JSON.stringify(tokens)};
    const scan = () => {
      const now = performance.now();
      window.__HSP_FRAMES__.push(now);
      const panel = document.querySelector('[data-testid="subagent-transcript-tab"]');
      if (panel) {
        const text = panel.textContent || "";
        for (const token of tokens) {
          if (window.__HSP_VISIBLE__[token] === undefined && text.includes(token)) {
            window.__HSP_VISIBLE__[token] = now;
          }
        }
      }
      // Task-card sampler: identity-bound DOM figures, on-change only.
      // NEVER scrolls: visibility/viewport are observed as-is.
      try {
        const rows = document.querySelectorAll(".tool-row.subagent-task[data-message-id]");
        const cards = [];
        const nCards = Math.min(rows.length, 64);
        for (let ci = 0; ci < nCards; ci += 1) {
          const el = rows[ci];
          const rect = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          const metrics = el.querySelector(".subagent-task-metrics");
          const titleEl = el.querySelector(".subagent-task-title");
          cards.push({
            messageId: el.getAttribute("data-message-id"),
            titleText: titleEl ? (titleEl.textContent || "").trim().slice(0, 120) : null,
            metricsText: metrics ? (metrics.textContent || "").trim().replace(/\s+/g, " ").slice(0, 300) : null,
            metricsTitle: metrics ? (metrics.getAttribute("title") || "").slice(0, 300) : null,
            visible: cs.display !== "none" && cs.visibility !== "hidden" && rect.width > 0 && rect.height > 0,
            inViewport: rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight,
          });
        }
        const receiptsSeen = window.__HSP_RECEIPT_SEQ__ || 0;
        const pageVisible = document.visibilityState === "visible";
        const cardSig = receiptsSeen + "|" + pageVisible + "|" + cards.map((c) => c.messageId + ":" + c.metricsText).join(",");
        if (cardSig !== window.__HSP_CARD_SIG__) {
          window.__HSP_CARD_SIG__ = cardSig;
          window.__HSP_CARDS__.push({ atPerfMs: now, atEpochMs: Date.now(), receiptsSeen, sessionSelected: pageVisible, cards });
          if (window.__HSP_CARDS__.length > 4096) {
            const droppedCards = window.__HSP_CARDS__.length - 4096;
            window.__HSP_CARDS__.splice(0, droppedCards);
            window.__HSP_CARD_DROPPED__ += droppedCards;
          }
        }
      } catch {}
      // Worker-panel sampler: identity/loading/hydration state, on-change.
      try {
        const pEl = document.querySelector('[data-testid="subagent-transcript-tab"]');
        const pList = pEl ? pEl.querySelector(".subagent-transcript-list") : null;
        const pTab = document.querySelector(".work-panel-tab.active .work-panel-tab-label");
        const numAttr = (v) => { if (v === null) return null; const nn = Number(v); return Number.isFinite(nn) ? nn : null; };
        const pText = (sel) => { const t = (pEl?.querySelector(sel)?.textContent || "").trim().replace(/\s+/g, " "); return t ? t.slice(0, 300) : null; };
        const pScroller = pEl ? pEl.querySelector('${PANEL_FOLLOW_SCROLLER_SELECTOR}') : null;
        const pActiveTab = document.querySelector('${ACTIVE_WORK_PANEL_TAB_SELECTOR}');
        const pJump = pEl ? pEl.querySelector(".jump-latest-btn.subagent-transcript-jump") : null;
        const pState = {
          present: Boolean(pEl),
          header: pEl ? pText('[data-testid="subagent-panel-header"]') : null,
          ancestry: pEl ? pText('[data-testid="subagent-ancestry"]') : null,
          tabLabel: pTab ? (pTab.textContent || "").trim().slice(0, 120) : null,
          activeTabId: pActiveTab ? pActiveTab.getAttribute("data-work-panel-tab-id") : null,
          loading: pEl ? Boolean(pEl.querySelector('[data-testid="subagent-history-loading"]')) : false,
          error: pEl ? pText('[data-testid="subagent-history-error"]') : null,
          hydrationState: pList ? pList.getAttribute("data-hydration-state") : null,
          loadedCount: pList ? numAttr(pList.getAttribute("data-hydration-loaded")) : null,
          mountedCount: pList ? numAttr(pList.getAttribute("data-hydration-mounted")) : null,
          atBottom: pScroller ? pScroller.scrollTop >= pScroller.scrollHeight - pScroller.clientHeight - 1 : null,
          jumpPresent: Boolean(pJump),
        };
        const pSig = JSON.stringify(pState);
        if (pSig !== window.__HSP_PANEL_SIG__) {
          window.__HSP_PANEL_SIG__ = pSig;
          window.__HSP_PANEL_SAMPLES__.push({ atPerfMs: now, atEpochMs: Date.now(), ...pState });
          if (window.__HSP_PANEL_SAMPLES__.length > 1024) {
            const droppedPanel = window.__HSP_PANEL_SAMPLES__.length - 1024;
            window.__HSP_PANEL_SAMPLES__.splice(0, droppedPanel);
            window.__HSP_PANEL_DROPPED__ += droppedPanel;
          }
        }
      } catch {}
      if (!window.__HSP_DONE__) requestAnimationFrame(scan);
    };
    requestAnimationFrame(scan);
    return true;
  })()`;
}

/**
 * Sustained (bounded-retention) recorder install: same receipt fields as
 * recorderScript, plus ring buffers — frames keep only the last 600
 * timestamps, longtasks the last 200 entries, visible the per-token map
 * (bounded by the run's own token set). Receipts are drained+spliced by
 * the runner per poll via sustainedDrainExpression.
 */
export function sustainedRecorderScript({ sessionId, tokens }) {
  return `(() => {
    window.__HSP_RECEIPTS__ = [];
    window.__HSP_RECEIPT_SEQ__ = 0;
    window.__HSP_CARDS__ = [];
    window.__HSP_CARD_DROPPED__ = 0;
    window.__HSP_PANEL_SAMPLES__ = [];
    window.__HSP_PANEL_DROPPED__ = 0;
    window.__HSP_UNSUB__?.();
    window.__HSP_UNSUB__ = window.piDesktop.on(
      window.piDesktop.channels.event.agentMessage,
      (envelope) => {
        if (!envelope || envelope.sessionId !== ${JSON.stringify(sessionId)}) return;
        const event = envelope.event || {};
        const message = event.message || {};
        const rawContent = message.content;
        let textContent = null;
        if (typeof rawContent === "string") textContent = rawContent;
        else if (Array.isArray(rawContent)) {
          textContent = rawContent.map((b) => (typeof b === "string" ? b : b?.text || "")).join("");
        } else if (rawContent && typeof rawContent === "object" && typeof rawContent.text === "string") {
          textContent = rawContent.text;
        }
        // Task progress snapshots carry JSON content with details scalars
        // (delegationId/turns/toolCalls/usage/contextTokens/resumedFrom).
        // Extract scalars only; raw payloads are not retained longer than
        // the runner's drain. Missing/unparseable stays null, never 0.
        let det = null;
        let detParsed = false;
        if (typeof textContent === "string" && textContent.trim().startsWith("{")) {
          try { det = JSON.parse(textContent)?.details ?? null; detParsed = det !== null; } catch { det = null; }
        }
        if (!det && message.details && typeof message.details === "object") det = message.details;
        const num = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
        const receiptSeq = window.__HSP_RECEIPT_SEQ__;
        window.__HSP_RECEIPT_SEQ__ += 1;
        window.__HSP_RECEIPTS__.push({
          receiptSeq,
          receivedAtEpochMs: Date.now(),
          receivedAtPerfMs: performance.now(),
          envelopeTs: envelope.ts ?? null,
          announceOrder: envelope.announceOrder ?? null,
          type: event.type,
          role: message.role || null,
          messageId: message.id || null,
          agentName: message.agentName || event.agentName || null,
          parentToolCallId: message.parentToolCallId || null,
          contentLength: textContent === null ? null : textContent.length,
          content: textContent,
          deltaText: typeof event.deltaText === "string" ? event.deltaText : null,
          toolCallId: message.toolCallId || det?.toolCallId || null,
          delegationId: typeof det?.delegationId === "string" ? det.delegationId : null,
          delegationStatus: typeof det?.status === "string" ? det.status : null,
          resumedFrom: typeof det?.resumedFrom === "string" ? det.resumedFrom : null,
          detTurns: num(det?.turns),
          detToolCalls: num(det?.toolCalls),
          detUsageTotal: num(det?.usage?.totalTokens) ?? num(det?.usage?.total_tokens) ?? num(message.usage?.totalTokens),
          detContextTokens: num(det?.contextTokens),
          detParsed,
        });
      },
    );
    window.__HSP_VISIBLE__ = {};
    window.__HSP_FRAMES__ = [];
    window.__HSP_LONGTASKS__ = [];
    window.__HSP_DONE__ = false;
    try {
      const obs = new PerformanceObserver((list) => {
        for (const e of list.getEntries()) {
          window.__HSP_LONGTASKS__.push({ startPerfMs: e.startTime, durationMs: e.duration });
          if (window.__HSP_LONGTASKS__.length > 200) window.__HSP_LONGTASKS__.splice(0, window.__HSP_LONGTASKS__.length - 200);
        }
      });
      obs.observe({ entryTypes: ["longtask"] });
      window.__HSP_LONGTASK_OBS__ = obs;
    } catch { window.__HSP_LONGTASKS__.push({ startPerfMs: -1, durationMs: -1 }); }
    window.__HSP_TOKENS__ = ${JSON.stringify(tokens)};
    const scan = () => {
      const now = performance.now();
      window.__HSP_FRAMES__.push(now);
      if (window.__HSP_FRAMES__.length > 600) window.__HSP_FRAMES__.splice(0, window.__HSP_FRAMES__.length - 600);
      const panel = document.querySelector('[data-testid="subagent-transcript-tab"]');
      if (panel) {
        const text = panel.textContent || "";
        for (const token of (window.__HSP_TOKENS__ || [])) {
          if (window.__HSP_VISIBLE__[token] === undefined && text.includes(token)) {
            window.__HSP_VISIBLE__[token] = now;
          }
        }
      }
      // Task-card sampler: identity-bound DOM figures, on-change only.
      // NEVER scrolls: visibility/viewport are observed as-is.
      try {
        const rows = document.querySelectorAll(".tool-row.subagent-task[data-message-id]");
        const cards = [];
        const nCards = Math.min(rows.length, 64);
        for (let ci = 0; ci < nCards; ci += 1) {
          const el = rows[ci];
          const rect = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          const metrics = el.querySelector(".subagent-task-metrics");
          const titleEl = el.querySelector(".subagent-task-title");
          cards.push({
            messageId: el.getAttribute("data-message-id"),
            titleText: titleEl ? (titleEl.textContent || "").trim().slice(0, 120) : null,
            metricsText: metrics ? (metrics.textContent || "").trim().replace(/\s+/g, " ").slice(0, 300) : null,
            metricsTitle: metrics ? (metrics.getAttribute("title") || "").slice(0, 300) : null,
            visible: cs.display !== "none" && cs.visibility !== "hidden" && rect.width > 0 && rect.height > 0,
            inViewport: rect.right > 0 && rect.bottom > 0 && rect.left < window.innerWidth && rect.top < window.innerHeight,
          });
        }
        const receiptsSeen = window.__HSP_RECEIPT_SEQ__ || 0;
        const pageVisible = document.visibilityState === "visible";
        const cardSig = receiptsSeen + "|" + pageVisible + "|" + cards.map((c) => c.messageId + ":" + c.metricsText).join(",");
        if (cardSig !== window.__HSP_CARD_SIG__) {
          window.__HSP_CARD_SIG__ = cardSig;
          window.__HSP_CARDS__.push({ atPerfMs: now, atEpochMs: Date.now(), receiptsSeen, sessionSelected: pageVisible, cards });
          if (window.__HSP_CARDS__.length > 4096) {
            const droppedCards = window.__HSP_CARDS__.length - 4096;
            window.__HSP_CARDS__.splice(0, droppedCards);
            window.__HSP_CARD_DROPPED__ += droppedCards;
          }
        }
      } catch {}
      // Worker-panel sampler: identity/loading/hydration state, on-change.
      try {
        const pEl = document.querySelector('[data-testid="subagent-transcript-tab"]');
        const pList = pEl ? pEl.querySelector(".subagent-transcript-list") : null;
        const pTab = document.querySelector(".work-panel-tab.active .work-panel-tab-label");
        const numAttr = (v) => { if (v === null) return null; const nn = Number(v); return Number.isFinite(nn) ? nn : null; };
        const pText = (sel) => { const t = (pEl?.querySelector(sel)?.textContent || "").trim().replace(/\s+/g, " "); return t ? t.slice(0, 300) : null; };
        const pScroller = pEl ? pEl.querySelector('${PANEL_FOLLOW_SCROLLER_SELECTOR}') : null;
        const pActiveTab = document.querySelector('${ACTIVE_WORK_PANEL_TAB_SELECTOR}');
        const pJump = pEl ? pEl.querySelector(".jump-latest-btn.subagent-transcript-jump") : null;
        const pState = {
          present: Boolean(pEl),
          header: pEl ? pText('[data-testid="subagent-panel-header"]') : null,
          ancestry: pEl ? pText('[data-testid="subagent-ancestry"]') : null,
          tabLabel: pTab ? (pTab.textContent || "").trim().slice(0, 120) : null,
          activeTabId: pActiveTab ? pActiveTab.getAttribute("data-work-panel-tab-id") : null,
          loading: pEl ? Boolean(pEl.querySelector('[data-testid="subagent-history-loading"]')) : false,
          error: pEl ? pText('[data-testid="subagent-history-error"]') : null,
          hydrationState: pList ? pList.getAttribute("data-hydration-state") : null,
          loadedCount: pList ? numAttr(pList.getAttribute("data-hydration-loaded")) : null,
          mountedCount: pList ? numAttr(pList.getAttribute("data-hydration-mounted")) : null,
          atBottom: pScroller ? pScroller.scrollTop >= pScroller.scrollHeight - pScroller.clientHeight - 1 : null,
          jumpPresent: Boolean(pJump),
        };
        const pSig = JSON.stringify(pState);
        if (pSig !== window.__HSP_PANEL_SIG__) {
          window.__HSP_PANEL_SIG__ = pSig;
          window.__HSP_PANEL_SAMPLES__.push({ atPerfMs: now, atEpochMs: Date.now(), ...pState });
          if (window.__HSP_PANEL_SAMPLES__.length > 1024) {
            const droppedPanel = window.__HSP_PANEL_SAMPLES__.length - 1024;
            window.__HSP_PANEL_SAMPLES__.splice(0, droppedPanel);
            window.__HSP_PANEL_DROPPED__ += droppedPanel;
          }
        }
      } catch {}
      if (!window.__HSP_DONE__) requestAnimationFrame(scan);
    };
    requestAnimationFrame(scan);
    return true;
  })()`;
}

/** Drain-and-clear receipts (bounded transfer), plus scalar probe counts. */
export function sustainedDrainExpression() {
  return `(() => {
    const receipts = (window.__HSP_RECEIPTS__ || []).splice(0);
    const frames = (window.__HSP_FRAMES__ || []).splice(0);
    const longtasks = (window.__HSP_LONGTASKS__ || []).splice(0);
    const cards = (window.__HSP_CARDS__ || []).splice(0);
    const panelSamples = (window.__HSP_PANEL_SAMPLES__ || []).splice(0);
    const receiptCountInPage = (window.__HSP_RECEIPTS__ || []).length;
    const visibleCountInPage = Object.keys(window.__HSP_VISIBLE__ || {}).length;
    return {
      receipts, frames, longtasks, cards, panelSamples,
      receiptCountInPage, visibleCountInPage,
      receiptSeqTotal: window.__HSP_RECEIPT_SEQ__ || 0,
      cardDroppedTotal: window.__HSP_CARD_DROPPED__ || 0,
      panelDroppedTotal: window.__HSP_PANEL_DROPPED__ || 0,
    };
  })()`;
}

/** Bounded scalar probe: heap where measurable, counts only — no text. */
export function sustainedProbeExpression() {
  return `(() => {
    const frames = window.__HSP_FRAMES__ || [];
    const mem = performance.memory || null;
    return {
      frameCount: frames.length,
      frameTail: frames.slice(-120),
      heapUsedBytes: mem && typeof mem.usedJSHeapSize === "number" ? mem.usedJSHeapSize : null,
      receiptCountInPage: (window.__HSP_RECEIPTS__ || []).length,
      visibleCountInPage: Object.keys(window.__HSP_VISIBLE__ || {}).length,
      longtaskCount: (window.__HSP_LONGTASKS__ || []).length,
    };
  })()`;
}

/** Reconstruct each assistant message's cumulative length at every receipt (pipeline method). */
export function annotateCumulativeLengths(receipts) {
  const byMessage = new Map();
  for (const entry of receipts) {
    if (entry.role !== "assistant" || !entry.messageId) { entry.cumulativeLength = null; continue; }
    let cumulative = byMessage.get(entry.messageId) ?? null;
    if (entry.type === "message_start") cumulative = entry.contentLength;
    else if (entry.type === "message_update") {
      if (entry.deltaText !== null && entry.deltaText !== undefined) cumulative = (cumulative ?? 0) + entry.deltaText.length;
      else if (entry.contentLength !== null && entry.contentLength !== undefined) cumulative = entry.contentLength;
    } else if (entry.type === "message_end") cumulative = entry.contentLength;
    entry.cumulativeLength = cumulative;
    byMessage.set(entry.messageId, cumulative);
  }
  return receipts;
}

function chunkTextForToken(token) {
  return `${token} `;
}

/**
 * Map fixture writes to receipts/visibility by MESSAGE IDENTITY, never
 * by cumulative length (same-length rounds of one worker share lengths
 * and must not cross-match). For each write's unique token, in actual
 * receipt order:
 *  1. exact: first stream receipt whose deltaText contains the token.
 *     "Stream" = a worker-parented message (parentToolCallId set);
 *     ancestor/root receipts quoting the token (e.g. TaskWait results)
 *     are never the worker's own stream. Envelope split claimed here.
 *  2. coalesced upper bound: first receipt of a message attributed to
 *     this worker (by its delta tokens or shared parentToolCallId)
 *     whose cumulative content first contains the token. The receipt
 *     is an upper bound on first availability; envelope split unknown.
 *  3. missing: no such receipt — latency stays null (never fabricated,
 *     never silently dropped; eligible missing chunks fail the gate
 *     closed as uncovered).
 * A chosen receipt stamped (perf clock) after the token's DOM-visible
 * time is rejected as misattributed. message_start/update/end may all
 * carry content; actual order decides, so an earlier delta always
 * beats a later message_end repeating the token. Each chunk records
 * messageId, receipt index/announceOrder, receipt type, and both raw
 * clocks so the attribution can be recomputed externally.
 * `eligible` chunks are those written while their worker's panel was
 * exposed (panelExposureIntervals); hidden-panel tokens are ineligible.
 */
/**
 * Single-life panel-exposure tracker: opening a panel registers its
 * interval immediately (endEpochMs null while active) in the one array;
 * closing stamps that same interval's end. snapshot() therefore always
 * includes the still-active segment — analysis must never wait for close
 * to see it (the prior push-on-close lifecycle analyzed the active
 * segment as eligible=0). Copies are returned so analysis cannot mutate
 * the tracker's truth.
 */
export function createPanelExposureTracker() {
  const intervals = [];
  let openInterval = null;
  return {
    // `identity` freezes the execution that owns this exposure at open
    // success: {turn, messageId, dockRowKey, dockDelegationId,
    // activeTabId}. It is copied onto the interval once and never
    // re-derived later — historical analysis reads the interval, never
    // a current-turn ledger. Omitted identity keeps the legacy
    // three-field interval (readiness-only/open probes).
    open(workerKey, atEpochMs, identity = null) {
      if (openInterval) openInterval.endEpochMs = atEpochMs;
      openInterval = { workerKey, startEpochMs: atEpochMs, endEpochMs: null };
      if (identity && typeof identity === "object") {
        openInterval.turn = identity.turn ?? null;
        openInterval.messageId = identity.messageId ?? null;
        openInterval.dockRowKey = identity.dockRowKey ?? null;
        openInterval.dockDelegationId = identity.dockDelegationId ?? null;
        openInterval.activeTabId = identity.activeTabId ?? null;
      }
      intervals.push(openInterval);
      return { ...openInterval };
    },
    close(atEpochMs) {
      if (openInterval) openInterval.endEpochMs = atEpochMs;
      openInterval = null;
    },
    snapshot() {
      return intervals.map((iv) => ({ ...iv }));
    },
    current() {
      return openInterval ? { ...openInterval } : null;
    },
  };
}

function inAwayIntervalFor(awayIntervals, atEpochMs) {
  for (const iv of awayIntervals ?? []) {
    if (atEpochMs >= iv.departedAtMs && (iv.returnedAtMs === null || iv.returnedAtMs === undefined || atEpochMs <= iv.returnedAtMs)) return true;
  }
  return false;
}

/**
 * Frozen-tab expectation for one exposure interval. Returns:
 * - undefined: legacy interval (no frozen identity fields at all) —
 *   callers keep the title-text fallback;
 * - null: identity WAS frozen but its tab id is missing — fail closed;
 * - string: the exact tab id the panel must report.
 * One helper for analyzeChunks and late settlement (no duplicate
 * tab-mismatch branches).
 */
export function frozenTabIdOf(interval) {
  if (!interval || typeof interval !== "object") return undefined;
  if (!("turn" in interval) && !("messageId" in interval) && !("dockRowKey" in interval) && !("activeTabId" in interval)) return undefined;
  return interval.activeTabId ?? null;
}
/** True when `state` may satisfy a frozen-tab expectation (see above). */
export function panelTabMatches(state, expectedTabId) {
  if (expectedTabId === undefined) return true; // legacy: no frozen identity
  return Boolean(expectedTabId && state?.activeTabId && state.activeTabId === expectedTabId);
}

function exposureIndexFor(intervals, workerKey, atEpochMs) {
  for (let i = 0; i < intervals.length; i += 1) {
    const iv = intervals[i];
    if (iv.workerKey !== workerKey) continue;
    if (atEpochMs >= iv.startEpochMs && (iv.endEpochMs === null || atEpochMs <= iv.endEpochMs)) return i;
  }
  return null;
}
function panelStateAt(states, key, at) {
  let found = null;
  for (const s of states ?? []) {
    if (typeof s?.[key] === "number" && s[key] <= at) found = s;
    else if (typeof s?.[key] === "number" && s[key] > at) break;
  }
  return found;
}

function panelIdentityText(state) {
  return [state?.header, state?.ancestry, state?.tabLabel].filter((v) => typeof v === "string").join(" ");
}

/**
 * Visibility-observation verdict from recorder scan evidence only.
 * Shared by analyzeChunks and the runner's late-visibility settlement
 * (one verdict truth). `framesTruncatedBeforePerfMs` is the last stamp
 * expired from bounded retention: when the receipt predates that
 * horizon the retained scan count may undercount, so it is reported
 * unknown (scansInWindowKnown=false) instead of proven zero. A deadline
 * miss with zero retained scans is inconclusive observation, never
 * "scanned". Global expiry alone is never a verdict: rows settled
 * before their stamps expire keep their settled verdict.
 */
export function visibilityObservationFor({ receiptPerfMs = null, receiptToSwitchOutMs = null, observationClass = null, deadlineMissed = false, visibleAtPerfMs = null, rawReceiptToVisibleMs = null, framesPerfMs = null, framesTruncatedBeforePerfMs = null } = {}) {
  const framesUsable = Array.isArray(framesPerfMs);
  const receiptKnown = typeof receiptPerfMs === "number";
  const switchOutPerfMs = receiptKnown && typeof receiptToSwitchOutMs === "number" ? receiptPerfMs + receiptToSwitchOutMs : null;
  const scansInExposureWindow = framesUsable && receiptKnown
    ? framesPerfMs.filter((f) => typeof f === "number" && f >= receiptPerfMs && (switchOutPerfMs === null || f <= switchOutPerfMs)).length
    : null;
  const firstScanAfterReceiptMs = framesUsable && receiptKnown
    ? (framesPerfMs.find((f) => typeof f === "number" && f >= receiptPerfMs) ?? null)
    : null;
  const truncatedBefore = typeof framesTruncatedBeforePerfMs === "number" ? framesTruncatedBeforePerfMs : null;
  const frameRetentionTruncatedInWindow = framesUsable && receiptKnown && truncatedBefore !== null && receiptPerfMs <= truncatedBefore;
  let verdict;
  if (!framesUsable) verdict = "unknown-no-frame-evidence";
  else if (!receiptKnown) verdict = "unknown-missing-receipt-clock";
  else if (deadlineMissed) verdict = scansInExposureWindow > 0 ? "deadline-missed-scanned" : "observation-inconclusive-no-scan-opportunity";
  else if (observationClass === "observation-interrupted") verdict = scansInExposureWindow === 0 ? "observation-inconclusive-no-scan-opportunity" : "scanned-and-missed-in-short-exposure";
  else if (observationClass === "continuous" && visibleAtPerfMs === null) verdict = scansInExposureWindow === 0 ? "observation-inconclusive-no-scan-opportunity" : "scanned-and-missed-continuous";
  else if (observationClass === "continuous") verdict = "observed-visible";
  else verdict = "not-applicable";
  return {
    verdict,
    frameEvidence: framesUsable ? "frames-supplied" : "none-supplied",
    scansInExposureWindow,
    scansInWindowKnown: framesUsable && receiptKnown ? !frameRetentionTruncatedInWindow : false,
    frameRetentionTruncatedInWindow,
    framesTruncatedBeforePerfMs: truncatedBefore,
    firstScanAfterReceiptMs,
    receiptToSwitchOutMs: typeof receiptToSwitchOutMs === "number" ? receiptToSwitchOutMs : null,
    rawReceiptToVisibleMs: typeof rawReceiptToVisibleMs === "number" ? rawReceiptToVisibleMs : null,
    receiptClockKnown: receiptKnown,
    basis: "recorder rAF scan instants (framesPerfMs, perf clock) vs receipt/switch-out on the same perf clock; diagnostic only \u2014 eligibility, receiptToVisibleMs, deadlineMissed and budgets unchanged; no-scan-opportunity is INCONCLUSIVE evidence, never a measured miss or a pass; a zero retained scan count inside a truncated retention window is unknown, not proven zero",
  };
}

/**
 * Observation classification (claim separation). Claim A (continuous
 * display latency, receipt -> DOM-current upper bound, NOT visual paint)
 * counts ONLY `continuous` chunks: written inside the worker's exposure
 * interval, not away, and — when a panel-state timeline is supplied —
 * proven same-execution-panel identity (header/ancestry/tabLabel bound
 * to the expected title) with atBottom follow at write and at first
 * visibility, without switching away in between. A token first seen only
 * after the panel closed/switched away is `revisit-upper-bound` (its
 * receipt->visible span is an upper bound inflated by the detour, kept
 * with switchOuts, never in the continuous stats). Same panel scrolled
 * to history is `history-reading`; unproven identity is
 * `identity-unverified`. Without a timeline (legacy callers) the old
 * exposure-only rule applies and is labelled `continuous` on that basis.
 * Selected panel alone never again constitutes the whole eligibility.
 */
export function analyzeChunks({ writes, receipts, visible, tokensByWorker, panelExposureIntervals = [], awayIntervals = [], epochToPerfOffsetMs = null, panelStates = [], workerTitlesByKey = null, framesPerfMs = null, framesTruncatedBeforePerfMs = null }) {
  annotateCumulativeLengths(receipts);
  const indexed = receipts.map((r, i) => ({ r, index: i }));
  const isStream = (r) => Boolean(r.parentToolCallId);
  // Attribute messages to workers: a message belongs to worker W when
  // any of W's tokens appears in its deltaText (unique tokens), or it
  // shares a parentToolCallId with such a message.
  const messageWorker = new Map(); // messageId -> Set<workerKey>
  const parentWorker = new Map(); // parentToolCallId -> Set<workerKey>
  for (const { r } of indexed) {
    if (!isStream(r) || typeof r.deltaText !== "string") continue;
    for (const [key, tokens] of Object.entries(tokensByWorker)) {
      if (tokens.some((t) => r.deltaText.includes(t))) {
        if (!messageWorker.has(r.messageId)) messageWorker.set(r.messageId, new Set());
        messageWorker.get(r.messageId).add(key);
        if (!parentWorker.has(r.parentToolCallId)) parentWorker.set(r.parentToolCallId, new Set());
        parentWorker.get(r.parentToolCallId).add(key);
      }
    }
  }
  const results = [];
  for (const write of writes) {
    if (write.kind !== "chunk" || !write.token) continue;
    const workerKey = write.workerKey;
    const needle = chunkTextForToken(write.token);
    const visibleAtPerfMs = visible?.[write.token] ?? null;
    let chosen = null; // {r, index, exact, basis}
    const deltaHit = indexed.find(({ r }) => isStream(r) && typeof r.deltaText === "string" && r.deltaText.includes(needle));
    if (deltaHit) {
      chosen = { ...deltaHit, exact: true, basis: "delta-token-in-stream-message" };
    } else {
      const ownMessage = (r) => {
        if (messageWorker.get(r.messageId)?.has(workerKey) || parentWorker.get(r.parentToolCallId)?.has(workerKey)) return true;
        // Fallback identity for this fixture's naming: worker N's stream
        // is parented to its Task call `hv-task-N`. Used only when no
        // delta anchor attributes the message (content-only receipts).
        const suffix = /(\d+)$/.exec(typeof r.parentToolCallId === "string" ? r.parentToolCallId : "");
        const ownIndex = /(\d+)$/.exec(workerKey);
        return Boolean(suffix && ownIndex && Number(suffix[1]) === Number(ownIndex[1]));
      };
      const contentHit = indexed.find(({ r }) => isStream(r) && ownMessage(r) && typeof r.content === "string" && r.content.includes(needle));
      if (contentHit) chosen = { ...contentHit, exact: false, basis: "first-content-receipt-in-message (coalesced upper bound; envelope split unknown)" };
    }
    let rejectedAfterVisible = false;
    if (chosen && visibleAtPerfMs !== null && chosen.r.receivedAtPerfMs !== null && chosen.r.receivedAtPerfMs !== undefined && chosen.r.receivedAtPerfMs > visibleAtPerfMs) {
      rejectedAfterVisible = true;
    }
    const exposureIndex = exposureIndexFor(panelExposureIntervals, workerKey, write.at);
    // Away excursions (runner recorded departure/return while another
    // session was selected) are never eligible, even if a panel interval
    // nominally spans them: the token was not in the current conversation.
    // exposureIndex is kept as evidence of the panel interval alone.
    const inAwayInterval = inAwayIntervalFor(awayIntervals, write.at);
    const interval = exposureIndex !== null ? panelExposureIntervals[exposureIndex] : null;
    const rawReceiptToVisibleMs =
      chosen && !rejectedAfterVisible && visibleAtPerfMs !== null && chosen.r.receivedAtPerfMs !== null && chosen.r.receivedAtPerfMs !== undefined
        ? Math.round(visibleAtPerfMs - chosen.r.receivedAtPerfMs)
        : null;
    // Observation classification (see analyzeChunks doc): eligibility for
    // the continuous claim needs exposure + identity/follow proof when a
    // panel timeline is supplied; selected panel alone is not enough.
    const expectedTitle = workerTitlesByKey?.[workerKey] ?? null;
    const strictPanel = Array.isArray(panelStates) && panelStates.length > 0 && Boolean(expectedTitle);
    const visibleEpochMs = visibleAtPerfMs !== null && typeof epochToPerfOffsetMs === "number" ? visibleAtPerfMs + epochToPerfOffsetMs : null;
    const vState = strictPanel && visibleAtPerfMs !== null ? panelStateAt(panelStates, "atPerfMs", visibleAtPerfMs) : null;
    const wState = strictPanel ? panelStateAt(panelStates, "atEpochMs", write.at) : null;
    const actualPanelId = vState ? (vState.activeTabId ?? vState.tabLabel ?? vState.header ?? null) : null;
    const switchOuts = visibleEpochMs !== null
      ? panelExposureIntervals.filter((iv) => iv.startEpochMs > write.at && iv.startEpochMs <= visibleEpochMs).length
      : 0;
    let deadlineMissed = false;
    let receiptToSwitchOutMs = null;
    let observationClass;
    let ineligibleReason = null;
    if (!interval || inAwayInterval) {
      observationClass = "hidden-or-away";
      ineligibleReason = inAwayInterval ? "away-from-current-conversation" : "written-while-panel-hidden";
    } else if (!strictPanel) {
      observationClass = "continuous"; // legacy basis: exposure interval only, no timeline supplied
    } else {
      const identityAt = (s) => Boolean(s && expectedTitle && textHasTitle(panelIdentityText(s), expectedTitle));
      const followAt = (s) => Boolean(s && s.atBottom === true && !s.loading && !s.error);
      const provenOther = (s) => Boolean(s && Object.values(workerTitlesByKey).some((t) => t !== expectedTitle && textHasTitle(panelIdentityText(s), t)));
      // Expected execution identity comes from the frozen interval
      // containing the write — never from a current-turn ledger, which
      // would re-judge old-turn chunks under the new generation's tab.
      // undefined = legacy interval (title fallback); null = frozen
      // identity with missing tab id (fail closed, see panelTabMatches).
      const frozenTabId = frozenTabIdOf(interval);
      const tabMismatchAt = (s) => !panelTabMatches(s, frozenTabId);
      // Never-visible deadline evidence (same clocks): earliest switch-out
      // after the write from interval close or first proven-other sample.
      const receiptPerfMsNv = typeof chosen?.r?.receivedAtPerfMs === "number" ? chosen.r.receivedAtPerfMs : null;
      const endPerfMsNv = interval.endEpochMs !== null && interval.endEpochMs !== undefined && typeof epochToPerfOffsetMs === "number" ? interval.endEpochMs - epochToPerfOffsetMs : null;
      const firstOtherNv = panelStates.find((s) => typeof s?.atEpochMs === "number" && s.atEpochMs > write.at && typeof s?.atPerfMs === "number" && (provenOther(s) || tabMismatchAt(s)));
      const switchCandsNv = [endPerfMsNv, firstOtherNv?.atPerfMs].filter((v) => typeof v === "number");
      const receiptToSwitchOutMsNv = receiptPerfMsNv !== null && switchCandsNv.length ? Math.min(...switchCandsNv) - receiptPerfMsNv : null;
      if (visibleAtPerfMs !== null) {
        const closedBeforeVisible = interval.endEpochMs !== null && interval.endEpochMs !== undefined && visibleEpochMs !== null && visibleEpochMs > interval.endEpochMs;
        const between = panelStates.filter((s) => typeof s?.atEpochMs === "number" && s.atEpochMs > write.at && (visibleEpochMs === null || s.atEpochMs <= visibleEpochMs));
        const switchedAway = between.some((s) => provenOther(s) || tabMismatchAt(s));
        if (frozenTabId === null) {
          // Identity was frozen but its tab id is missing: no sample
          // can ever prove this generation — identity-unverified
          // takes precedence over any deadline arithmetic. (A string
          // mismatch at visibility keeps the deadline split below;
          // the tabMismatchAt branch after it handles no-switch
          // mismatches/null samples.)
          observationClass = "identity-unverified";
          ineligibleReason = "panel-tab-id-mismatch-at-visible";
        } else if (closedBeforeVisible || switchedAway) {
          // Deadline split on the SAME clocks: switch-out time is the
          // earlier of interval close (epoch->perf) and the first
          // proven-other-panel sample, measured from the receipt perf.
          const receiptPerfMs = typeof chosen?.r?.receivedAtPerfMs === "number" ? chosen.r.receivedAtPerfMs : null;
          const endPerfMs = interval.endEpochMs !== null && interval.endEpochMs !== undefined && typeof epochToPerfOffsetMs === "number" ? interval.endEpochMs - epochToPerfOffsetMs : null;
          const firstOther = between.find((s) => (provenOther(s) || tabMismatchAt(s)) && typeof s?.atPerfMs === "number");
          const switchCands = [endPerfMs, firstOther?.atPerfMs].filter((v) => typeof v === "number" && (visibleEpochMs === null || v <= visibleEpochMs));
          const switchOutPerfMs = switchCands.length ? Math.min(...switchCands) : null;
          receiptToSwitchOutMs = receiptPerfMs !== null && switchOutPerfMs !== null ? switchOutPerfMs - receiptPerfMs : null;
          if (receiptPerfMs === null) {
            // No receipt clock: switch-out timing is unknown; never
            // claim observation-interrupted from a missing clock.
            // Falls through to revisit-upper-bound via the else below
            // only when delivery was proven; with NO receipt at all the
            // token was never delivered, so keep it continuous-uncovered.
            observationClass = chosen ? "revisit-upper-bound" : "continuous";
            ineligibleReason = chosen ? "visible-only-on-revisit" : "missing-no-stream-receipt-contains-token";
          } else if (receiptToSwitchOutMs !== null && receiptToSwitchOutMs > RECEIPT_VISIBLE_DEADLINE_MS) {
            observationClass = "continuous";
            deadlineMissed = true;
          } else if (receiptToSwitchOutMs !== null) {
            observationClass = "observation-interrupted";
            ineligibleReason = "switched-away-before-receipt-deadline";
          } else {
            observationClass = "revisit-upper-bound";
            ineligibleReason = "visible-only-on-revisit";
          }
        } else if (tabMismatchAt(vState)) {
          observationClass = "identity-unverified";
          ineligibleReason = "panel-tab-id-mismatch-at-visible";
        } else if (!identityAt(vState)) {
          observationClass = "identity-unverified";
          ineligibleReason = "panel-identity-unverified-at-visible";
        } else if (!followAt(vState) || between.some((s) => identityAt(s) && s.atBottom === false)) {
          observationClass = "history-reading";
          ineligibleReason = "panel-not-at-bottom";
        } else {
          observationClass = "continuous";
        }
      } else if (!identityAt(wState)) {
        observationClass = "identity-unverified";
        ineligibleReason = "panel-identity-unverified-at-write";
      } else if (tabMismatchAt(wState)) {
        observationClass = "identity-unverified";
        ineligibleReason = "panel-tab-id-mismatch-at-write";
      } else if (!followAt(wState)) {
        observationClass = "history-reading";
        ineligibleReason = "panel-not-at-bottom";
      } else if (receiptPerfMsNv === null) {
        // No receipt clock: receipt->switch-out cannot be computed, so
        // the chunk can never exit via switched-away-before-deadline.
        // It stays continuous-uncovered (raw miss kept) — the gate
        // fails closed on it instead of reading it as interrupted.
        observationClass = "continuous";
      } else if (receiptToSwitchOutMsNv !== null && receiptToSwitchOutMsNv > RECEIPT_VISIBLE_DEADLINE_MS) {
        observationClass = "continuous";
        deadlineMissed = true;
        receiptToSwitchOutMs = receiptToSwitchOutMsNv;
      } else if (receiptToSwitchOutMsNv !== null) {
        observationClass = "observation-interrupted";
        ineligibleReason = "switched-away-before-receipt-deadline";
        receiptToSwitchOutMs = receiptToSwitchOutMsNv;
      } else {
        observationClass = "continuous";
      }
    }
    // ---- visibility observation qualification (diagnostic only) ----
    // Did the rAF recorder actually get a scan opportunity while this
    // token's panel was exposed AND its receipt had landed? Frames are
    // recorder scan instants (perf clock). Switch-out instant reuses the
    // receiptToSwitchOutMs already derived above (same clocks/basis) —
    // no second switch-out truth. Verdicts never change eligibility,
    // receiptToVisibleMs, deadlineMissed, or any budget; they only stop
    // a short-exposure no-scan case from reading as a measured miss.
    const receiptPerfForObs = typeof chosen?.r?.receivedAtPerfMs === "number" && !rejectedAfterVisible ? chosen.r.receivedAtPerfMs : null;
    const visibilityObservation = visibilityObservationFor({
      receiptPerfMs: receiptPerfForObs,
      receiptToSwitchOutMs,
      observationClass,
      deadlineMissed,
      visibleAtPerfMs,
      rawReceiptToVisibleMs,
      framesPerfMs,
      framesTruncatedBeforePerfMs,
    });
    // Original exposure-only rule (interval only, no panel timeline),
    // retained per chunk as the comparable baseline denominator/gate
    // guard alongside the strict diagnostics above: strict switching
    // reclassifies short exposures, it must never wash them out.
    const legacyExposureOnly = {
      observationClass: (!interval || inAwayInterval) ? "hidden-or-away" : "continuous",
      eligible: Boolean(interval && !inAwayInterval),
      receiptToVisibleMs: Boolean(interval && !inAwayInterval) ? rawReceiptToVisibleMs : null,
      basis: "original exposure-only rule (panel interval only); guard alongside strict panel diagnostics, identical denominator to the pre-timeline gate",
    };
    const eligible = observationClass === "continuous";
    const receiptToVisibleMs = observationClass === "continuous" && !deadlineMissed ? rawReceiptToVisibleMs : null;
    const revisitUpperBoundMs = observationClass === "revisit-upper-bound" || observationClass === "observation-interrupted" ? rawReceiptToVisibleMs : null;
    results.push({
      token: write.token,
      workerKey,
      requestIndex: write.requestIndex,
      seq: write.seq,
      providerWriteAtEpochMs: write.at,
      bytes: write.bytes,
      eligible,
      inAwayInterval,
      exposureIndex,
      // Frozen execution identity of the containing interval (bounded
      // scalars; nulls when the interval predates identity freezing).
      // Late-visibility settlement reads these, never a current ledger.
      exposureTurn: interval?.turn ?? null,
      exposureMessageId: interval?.messageId ?? null,
      exposureDockRowKey: interval?.dockRowKey ?? null,
      exposureActiveTabId: interval?.activeTabId ?? null,
      exact: Boolean(chosen?.exact) && !rejectedAfterVisible,
      mappingBasis: !chosen
        ? "missing-no-stream-receipt-contains-token"
        : rejectedAfterVisible
          ? `${chosen.basis}; rejected: receipt perf after DOM-visible perf`
          : chosen.basis,
      messageId: chosen && !rejectedAfterVisible ? (chosen.r.messageId ?? null) : null,
      receiptIndex: chosen && !rejectedAfterVisible ? chosen.index : null,
      receiptAnnounceOrder: chosen && !rejectedAfterVisible ? (chosen.r.announceOrder ?? null) : null,
      receiptType: chosen && !rejectedAfterVisible ? (chosen.r.type ?? null) : null,
      envelopeTs: chosen?.exact && !rejectedAfterVisible ? (chosen.r.envelopeTs ?? null) : null,
      receiptAtEpochMs: chosen && !rejectedAfterVisible ? (chosen.r.receivedAtEpochMs ?? null) : null,
      receiptAtPerfMs: chosen && !rejectedAfterVisible ? (chosen.r.receivedAtPerfMs ?? null) : null,
      visibleAtPerfMs,
      providerWriteToEnvelopeTsMs: chosen?.exact && !rejectedAfterVisible && chosen.r.envelopeTs !== null && chosen.r.envelopeTs !== undefined ? chosen.r.envelopeTs - write.at : null,
      envelopeTsToReceiptMs: chosen?.exact && !rejectedAfterVisible && chosen.r.envelopeTs !== null && chosen.r.receivedAtEpochMs !== null && chosen.r.receivedAtEpochMs !== undefined ? chosen.r.receivedAtEpochMs - chosen.r.envelopeTs : null,
      receiptToVisibleMs,
      deadlineMissed,
      receiptToSwitchOutMs,
      observationClass,
      ineligibleReason,
      revisitUpperBoundMs,
      switchOuts,
      visibilityObservation,
      legacyExposureOnly,
      actualPanelId,
      actualPanelAtBottom: vState ? (vState.atBottom ?? null) : null,
      visibleAtEpochMs: visibleEpochMs,
      epochToPerfOffsetMs,
    });
  }
  return results;
}

export function percentile(values, p) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const idx = Math.min(nums.length - 1, Math.ceil((p / 100) * nums.length) - 1);
  return nums[Math.max(0, idx)];
}

export function statsOf(values) {
  const nums = values.filter((v) => typeof v === "number" && Number.isFinite(v));
  if (!nums.length) return { count: 0, p50: null, p95: null, max: null };
  return {
    count: nums.length,
    p50: percentile(nums, 50),
    p95: percentile(nums, 95),
    max: Math.max(...nums),
  };
}

export function frameStats(framesPerfMs) {
  const gaps = [];
  for (let i = 1; i < framesPerfMs.length; i += 1) gaps.push(framesPerfMs[i] - framesPerfMs[i - 1]);
  return { count: gaps.length, ...statsOf(gaps) };
}

export function longtaskStats(longtasks) {
  const real = (longtasks ?? []).filter((t) => t.startPerfMs >= 0);
  return {
    supported: real.length > 0 || !(longtasks?.some((t) => t.startPerfMs === -1)),
    count: real.length,
    over50ms: real.filter((t) => t.durationMs > 50).length,
    maxDurationMs: real.reduce((m, t) => Math.max(m, t.durationMs), 0),
  };
}
export const MAX_UNCOVERED_CHUNK_IDENTITIES = 128;
// Bounded late-seen (revisit/history/unverified) identities: enough to
// attribute a future failure, never full rows or payload text.
export const MAX_LATE_SEEN_CHUNK_IDENTITIES = 64;

export function lateSeenChunkIdentityOf(c) {
  return {
    token: c.token ?? null,
    workerKey: c.workerKey ?? null,
    providerWriteAtEpochMs: c.providerWriteAtEpochMs ?? null,
    receiptAtEpochMs: c.receiptAtEpochMs ?? null,
    receiptAtPerfMs: c.receiptAtPerfMs ?? null,
    visibleAtPerfMs: c.visibleAtPerfMs ?? null,
    exposureIndex: c.exposureIndex ?? null,
    observationClass: c.observationClass ?? null,
    ineligibleReason: c.ineligibleReason ?? null,
    revisitUpperBoundMs: c.revisitUpperBoundMs ?? null,
    receiptToVisibleMs: c.receiptToVisibleMs ?? null,
    switchOuts: c.switchOuts ?? 0,
    actualPanelId: c.actualPanelId ?? null,
    visibilityVerdict: c.visibilityObservation?.verdict ?? null,
  };
}

// Bounded late-seen identities gain the same verdict (see above).
export function visibilityVerdictOf(c) {
  return c?.visibilityObservation?.verdict ?? null;
}

export function uncoveredChunkIdentityOf(c) {
  return {
    token: c.token ?? null,
    workerKey: c.workerKey ?? null,
    providerWriteAtEpochMs: c.providerWriteAtEpochMs ?? null,
    receiptAtEpochMs: c.receiptAtEpochMs ?? null,
    receiptAtPerfMs: c.receiptAtPerfMs ?? null,
    visibleAtPerfMs: c.visibleAtPerfMs ?? null,
    exposureIndex: c.exposureIndex ?? null,
    observationClass: c.observationClass ?? null,
    ineligibleReason: c.ineligibleReason ?? null,
    actualPanelId: c.actualPanelId ?? null,
    switchOuts: c.switchOuts ?? 0,
    receiptToSwitchOutMs: c.receiptToSwitchOutMs ?? null,
    exact: Boolean(c.exact),
    // Eligibility clock = the panel-exposure interval the write fell in;
    // observable state = whether a receipt / visibility was ever seen.
    observable: {
      receiptSeen: c.receiptAtEpochMs !== null && c.receiptAtEpochMs !== undefined,
      visibleSeen: c.visibleAtPerfMs !== null && c.visibleAtPerfMs !== undefined,
    },
    reason: c.receiptAtEpochMs === null || c.receiptAtEpochMs === undefined
      ? "missing-no-stream-receipt-contains-token"
      : "eligible-not-observed-visible",
    mappingBasis: c.mappingBasis ?? null,
  };
}

export function summarizeChunks(chunks, { exposureOnlyBaseline = false } = {}) {
  const eligible = chunks.filter((c) => c.eligible);
  const withVisible = eligible.filter((c) => c.receiptToVisibleMs !== null);
  const uncovered = eligible.filter((c) => c.receiptToVisibleMs === null);
  const workersWithEligibleObserved = [...new Set(withVisible.map((c) => c.workerKey))].sort();
  // Claim separation buckets. Chunks without an observationClass (hand-built
  // legacy rows) count as continuous iff eligible, matching the old rule.
  const classOf = (c) => c.observationClass ?? (c.eligible ? "continuous" : "hidden-or-away");
  const revisit = chunks.filter((c) => c.observationClass === "revisit-upper-bound");
  const missed = chunks.filter((c) => c.deadlineMissed === true);
  const interrupted = chunks.filter((c) => c.observationClass === "observation-interrupted");
  const observationClasses = {
    continuous: chunks.filter((c) => classOf(c) === "continuous").length,
    revisitUpperBound: revisit.length,
    observationInterrupted: interrupted.length,
    historyReading: chunks.filter((c) => c.observationClass === "history-reading").length,
    identityUnverified: chunks.filter((c) => c.observationClass === "identity-unverified").length,
    hiddenOrAway: chunks.filter((c) => classOf(c) === "hidden-or-away").length,
  };
  const clockIntegrity = {
    unknownClocks: chunks.filter((c) => c.visibilityObservation?.receiptClockKnown !== true && (c.observationClass === "continuous" || c.eligible === true)).length,
    totalRows: chunks.length,
    truncatedRows: 0,
    panelDroppedInPage: 0,
    panelDroppedRunner: 0,
    panelSamplesDropped: 0,
    frameStampsDropped: 0,
    framesTruncatedBeforePerfMs: null,
    basis: "unknownClocks = continuous/eligible rows without a known receipt clock on their visibilityObservation (legacy hand-built rows count here — they cannot grant a receipt-gate PASS); truncatedRows/panelDropped*/frameStampsDropped are filled by the runner from measured retention loss (panel loss gates the receipt gate; frame-stamp expiry gates only via per-row inconclusive verdicts, never globally)",
  };
  const visOf = (c) => c.visibilityObservation?.verdict ?? "unknown-no-frame-evidence";
  const visibilityObservation = {
    inconclusiveNoScanOpportunity: chunks.filter((c) => visOf(c) === "observation-inconclusive-no-scan-opportunity").length,
    inconclusiveFrameRetentionTruncated: chunks.filter((c) => visOf(c) === "observation-inconclusive-no-scan-opportunity" && c.visibilityObservation?.frameRetentionTruncatedInWindow === true).length,
    scannedAndMissedShortExposure: chunks.filter((c) => visOf(c) === "scanned-and-missed-in-short-exposure").length,
    scannedAndMissedContinuous: chunks.filter((c) => visOf(c) === "scanned-and-missed-continuous").length,
    deadlineMissedScanned: chunks.filter((c) => visOf(c) === "deadline-missed-scanned").length,
    observedVisible: chunks.filter((c) => visOf(c) === "observed-visible").length,
    unknownNoFrameEvidence: chunks.filter((c) => visOf(c) === "unknown-no-frame-evidence").length,
    unknownMissingReceiptClock: chunks.filter((c) => visOf(c) === "unknown-missing-receipt-clock").length,
    notApplicable: chunks.filter((c) => visOf(c) === "not-applicable").length,
    basis: "diagnostic counts over ALL chunk rows; raw eligible/uncovered/missed counts above are unchanged — a no-scan-opportunity row is inconclusive evidence, never a measured miss and never a pass",
  };
  const blOf = (c) => c.legacyExposureOnly ?? { eligible: Boolean(c.eligible), receiptToVisibleMs: typeof c.receiptToVisibleMs === "number" ? c.receiptToVisibleMs : null };
  const blEligible = chunks.filter((c) => blOf(c).eligible === true);
  const blVisible = blEligible.filter((c) => typeof blOf(c).receiptToVisibleMs === "number");
  const exposureOnlyBaselineSummary = exposureOnlyBaseline ? {
    scope: "standard-exposure-only-baseline",
    eligible: blEligible.length,
    observedVisible: blVisible.length,
    uncoveredEligible: blEligible.length - blVisible.length,
    receiptToVisibleP95Ms: percentile(blVisible.map((c) => blOf(c).receiptToVisibleMs), 95),
    basis: "comparable original exposure-only denominator/gate retained as guard when strict panel eligibility is supplied (standard mode); strict classes/counts alongside are diagnostics \u2014 reclassification (e.g. a scanned short switch) is reported, never proof of success, and creates no new PASS path",
  } : null;
  return {
    total: chunks.length,
    clockIntegrity,
    visibilityObservation,
    exposureOnlyBaseline: exposureOnlyBaselineSummary,
    eligible: eligible.length,
    exact: chunks.filter((c) => c.exact).length,
    observedVisible: withVisible.length,
    uncoveredEligible: eligible.length - withVisible.length - missed.length,
    continuousMissed: {
      count: missed.length,
      identities: missed.slice(0, MAX_LATE_SEEN_CHUNK_IDENTITIES).map(lateSeenChunkIdentityOf),
      droppedIdentities: Math.max(0, missed.length - MAX_LATE_SEEN_CHUNK_IDENTITIES),
    },
    observationInterrupted: {
      count: interrupted.length,
      ...statsOf(interrupted.map((c) => c.revisitUpperBoundMs ?? c.receiptToVisibleMs)),
      switchOuts: interrupted.reduce((sum, c) => sum + (c.switchOuts ?? 0), 0),
      identities: interrupted.slice(0, MAX_LATE_SEEN_CHUNK_IDENTITIES).map(lateSeenChunkIdentityOf),
      droppedIdentities: Math.max(0, interrupted.length - MAX_LATE_SEEN_CHUNK_IDENTITIES),
    },
    observationClasses,
    // Claim A proxy: receipt -> DOM-current (token text present in the
    // open subagent panel) over CONTINUOUS-current samples only. This is
    // an upper-bound display proxy, NOT exact visual paint latency.
    displayLatencyProxy: {
      basis: "receipt->DOM-current (textContent present in open panel), continuous-current samples only; NOT visual paint, NOT exact render latency; revisit spans are reported separately as upper bounds",
      ...statsOf(withVisible.map((c) => c.receiptToVisibleMs)),
    },
    revisitUpperBound: {
      count: revisit.length,
      ...statsOf(revisit.map((c) => c.revisitUpperBoundMs ?? c.receiptToVisibleMs)),
      switchOuts: revisit.reduce((sum, c) => sum + (c.switchOuts ?? 0), 0),
      identities: revisit.slice(0, MAX_LATE_SEEN_CHUNK_IDENTITIES).map(lateSeenChunkIdentityOf),
      droppedIdentities: Math.max(0, revisit.length - MAX_LATE_SEEN_CHUNK_IDENTITIES),
    },
    // Bounded uncovered identities only (never full rows/text): enough to
    // name exactly which eligible tokens were never observed visible.
    uncoveredChunkIdentities: uncovered.slice(0, MAX_UNCOVERED_CHUNK_IDENTITIES).map(uncoveredChunkIdentityOf),
    uncoveredChunkIdentitiesDropped: Math.max(0, uncovered.length - MAX_UNCOVERED_CHUNK_IDENTITIES),
    workersWithEligibleObserved,
    providerWriteRatePerSec: null, // filled by runner from measured wall span
    receiptToVisible: statsOf(withVisible.map((c) => c.receiptToVisibleMs)),
    providerWriteToEnvelopeTs: statsOf(chunks.map((c) => c.providerWriteToEnvelopeTsMs)),
    envelopeTsToReceipt: statsOf(chunks.map((c) => c.envelopeTsToReceiptMs)),
  };
}
/**
 * Budgets are judged only over eligible+observed samples; an inconclusive
 * gate (zero eligible or uncovered eligible samples) fails closed under
 * --assert-budgets exactly like an over-budget result.
 */
export function evaluateBudgets({ chunkSummary, tabSwitchMs, inputMs, cardSummary }, budgets) {
  const checks = [];
  // Receipt-gate integrity: a PASS requires positive clock evidence.
  // Hand-built/legacy summaries without clockIntegrity, summaries with
  // unknown receipt clocks on counted rows, or truncated chunk rows can
  // never grant PASS (inconclusive, fail-closed) — the raw p95 value is
  // still reported as evidence.
  const integrityIssues = [];
  const ci = chunkSummary?.clockIntegrity ?? null;
  if (!ci || typeof ci !== "object") integrityIssues.push("clock evidence missing: chunkSummary.clockIntegrity absent (null clocks cannot grant PASS)");
  else {
    if ((ci.unknownClocks ?? 0) > 0) integrityIssues.push(`clock evidence incomplete: ${ci.unknownClocks} counted chunk row(s) without a known receipt clock`);
    if ((ci.truncatedRows ?? 0) > 0) integrityIssues.push(`chunk rows truncated: ${ci.truncatedRows} row(s) dropped by retention cannot grant PASS`);
  }
  const panelInPage = ci?.panelDroppedInPage ?? 0;
  const panelRunner = ci?.panelDroppedRunner ?? ci?.panelSamplesDropped ?? 0;
  if ((panelInPage + panelRunner) > 0) integrityIssues.push(`panel timeline proof loss: ${panelInPage} in-page + ${panelRunner} runner panel sample(s) dropped \u2014 strict identity/follow proof incomplete`);
  const baseline = chunkSummary?.exposureOnlyBaseline ?? null;
  let baselineGuardFail = false;
  if (baseline && typeof baseline === "object") {
    if ((baseline.uncoveredEligible ?? 0) > 0) integrityIssues.push(`exposure-only baseline guard: ${baseline.uncoveredEligible} of ${baseline.eligible ?? 0} originally eligible chunk(s) uncovered \u2014 strict reclassification cannot wash out exposure-only misses`);
    if ((baseline.eligible ?? 0) > 0 && (baseline.uncoveredEligible ?? 0) === 0 && typeof baseline.receiptToVisibleP95Ms === "number" && baseline.receiptToVisibleP95Ms > budgets.receiptToVisibleP95Ms) baselineGuardFail = true;
  }
  const noScanRows = chunkSummary?.visibilityObservation?.inconclusiveNoScanOpportunity ?? 0;
  if (noScanRows > 0) integrityIssues.push(`${noScanRows} chunk(s) had no recorder scan opportunity during their exposure (inconclusive observation)`);
  const gate = (name, value, budget, eligibleCount, uncovered, missed = 0, integrity = [], guardFail = false) => {
    const inconclusive = eligibleCount === 0 || uncovered > 0 || integrity.length > 0;
    checks.push({
      name,
      value: value ?? null,
      budget,
      eligible: eligibleCount,
      uncovered,
      missed,
      ...(name === "receiptToVisibleP95Ms" ? { integrityIssues: integrity } : {}),
      status: missed > 0 || guardFail ? "fail" : inconclusive ? "inconclusive" : value !== null && value <= budget ? "pass" : "fail",
    });
  };
  gate(
    "receiptToVisibleP95Ms",
    chunkSummary?.receiptToVisible?.p95 ?? null,
    budgets.receiptToVisibleP95Ms,
    chunkSummary?.eligible ?? 0,
    chunkSummary?.uncoveredEligible ?? 0,
    chunkSummary?.continuousMissed?.count ?? 0,
    integrityIssues,
    baselineGuardFail,
  );
  const tabValues = (tabSwitchMs ?? []).filter((v) => typeof v === "number");
  checks.push({
    name: "tabSwitchP95Ms",
    value: percentile(tabValues, 95),
    budget: budgets.tabSwitchP95Ms,
    eligible: tabValues.length,
    uncovered: 0,
    status: tabValues.length ? (percentile(tabValues, 95) <= budgets.tabSwitchP95Ms ? "pass" : "fail") : "inconclusive",
  });
  const inputValues = (inputMs ?? []).filter((v) => typeof v === "number");
  checks.push({
    name: "inputFeedbackP95Ms",
    value: percentile(inputValues, 95),
    budget: budgets.inputFeedbackP95Ms,
    eligible: inputValues.length,
    uncovered: 0,
    status: inputValues.length ? (percentile(inputValues, 95) <= budgets.inputFeedbackP95Ms ? "pass" : "fail") : "inconclusive",
  });
  if (cardSummary && typeof budgets.taskCardReceiptToDomP95Ms === "number") {
    // Task-card receipt->DOM gate exists ONLY on explicit budget opt-in
    // (budgets.taskCardReceiptToDomP95Ms supplied by the caller, e.g.
    // --card-budget-ms 250 provisional). Without it there is no card
    // check and legacy defaults stay exactly the three established gates.
    // The bounded sampler cannot prove continuous selected+visible
    // eligibility between a receipt and its first observed-expected
    // sample, so receipt->DOM is an UPPER BOUND only: the exact-latency
    // gate is NOT EVALUABLE and fails closed (inconclusive) even when the
    // card summary is "measured". A "failed" summary (wrong final figures
    // / usage mismatch) still fails. The upper-bound p95 is reported as
    // `value` for evidence, never gated pass/fail on latency.
    const cardValue = cardSummary.receiptToDomUpperBoundMs?.p95 ?? null;
    checks.push({
      name: "taskCardReceiptToDomP95Ms",
      value: cardValue,
      budget: budgets.taskCardReceiptToDomP95Ms,
      eligible: cardSummary.cells?.fresh ?? 0,
      uncovered: (cardSummary.cells?.uncoveredEligible ?? 0) + (cardSummary.cells?.ambiguous ?? 0),
      basis: "upper-bound",
      evaluable: false,
      status: cardSummary.status === "failed" ? "fail" : "inconclusive",
    });
  }
  // No drain gate: the old drainMs measured lastWrite -> driver finalize
  // (host-stability + 1s receipt-stability waits + tab/input driving),
  // which is settle stage cost, not event consumption. Stream receipt
  // catch-up is reported as a measurement (streamReceiptCatchUp), ungated
  // until observed; old drain values are not comparable.
  return checks;
}

/** 0 pass/measurement, 1 correctness failure, 2 budget failure under --assert-budgets. */
export function exitCodeFor({ correctnessOk, assertBudgets, budgetChecks }) {
  if (!correctnessOk) return 1;
  if (assertBudgets && budgetChecks.some((c) => c.status !== "pass")) return 2;
  return 0;
}

/**
 * Stream receipt catch-up: last run receipt (renderer preload receipt
 * epoch) minus last provider write (fixture epoch), claimed only when
 * the receipt sequence is complete (every chunk write has a reaching
 * receipt). Scope: provider writes -> renderer receipts. It is NOT Host
 * queue depth, store commit, or paint, and driver settle/finalize time
 * is never an input, so a late finalize cannot change the value.
 */
export function streamReceiptCatchUp({ writes, receipts, chunks }) {
  const chunkWrites = (writes ?? []).filter((w) => w.kind === "chunk");
  const lastWriteAtEpochMs = chunkWrites.length ? Math.max(...chunkWrites.map((w) => w.at)) : null;
  const receiptTimes = (receipts ?? []).map((r) => r?.receivedAtEpochMs).filter((v) => typeof v === "number");
  const lastReceiptAtEpochMs = receiptTimes.length ? Math.max(...receiptTimes) : null;
  const complete = (chunks ?? []).length > 0 && chunks.every((c) => c.receiptAtEpochMs !== null && c.receiptAtEpochMs !== undefined);
  return {
    streamReceiptCatchUpMs: complete && lastWriteAtEpochMs !== null && lastReceiptAtEpochMs !== null
      ? Math.max(0, lastReceiptAtEpochMs - lastWriteAtEpochMs)
      : null,
    complete,
    lastWriteAtEpochMs,
    lastReceiptAtEpochMs,
    scope: "provider writes -> renderer preload receipts only; not Host queue/store/paint; driver settle excluded",
  };
}

/** Preserve the temp profile whenever the verdict is not a clean pass. */
export function shouldPreserveProfile({ correctnessOk, budgetChecks }) {
  if (!correctnessOk) return true;
  return (budgetChecks ?? []).some((c) => c.status !== "pass");
}

export function rowTextOf(m) {
  if (typeof m?.content === "string") return m.content;
  if (Array.isArray(m?.content)) {
    return m.content.map((b) => (typeof b === "string" ? b : b?.text ?? b?.content ?? "")).join("");
  }
  return "";
}
export function rowToolNameOf(m) {
  if (typeof m?.toolName === "string") return m.toolName;
  if (typeof m?.toolCall?.name === "string") return m.toolCall.name;
  if (Array.isArray(m?.content)) {
    for (const b of m.content) {
      if (b && typeof b === "object" && (b.type === "toolCall" || b.type === "tool-call" || b.type === "toolResult" || b.type === "tool-result")) {
        if (typeof b.name === "string") return b.name;
        if (typeof b.toolName === "string") return b.toolName;
      }
    }
  }
  return null;
}
export function rowWorkerIndexOf(m) {
  const haystacks = [];
  const push = (v) => { if (typeof v === "string") haystacks.push(v); };
  push(m?.agentName);
  const args = m?.toolArgs ?? m?.arguments ?? m?.toolCall?.arguments;
  if (args && typeof args === "object") { push(args.description); push(args.task); push(args.agent); }
  else push(args);
  push(rowTextOf(m));
  for (const h of haystacks) {
    let match = /Heavy worker (\d+)/.exec(h) ?? /\bHVW(\d+)-R\d+/.exec(h) ?? /\bHVW(\d+)\b/.exec(h);
    if (match) return Number(match[1]);
  }
  return null;
}
export function rowArgsSnippetOf(m) {
  const args = m?.toolArgs ?? m?.arguments ?? m?.toolCall?.arguments ?? null;
  if (args === null) return null;
  try { return JSON.stringify(args).slice(0, 300); } catch { return String(args).slice(0, 300); }
}
export function rowErrorSnippetOf(m) {
  const raw = m?.errorMessage ?? m?.error ?? m?.toolResult?.error ?? rowTextOf(m) ?? "";
  const text = typeof raw === "string" ? raw : (() => { try { return JSON.stringify(raw); } catch { return String(raw); } })();
  return text.slice(0, 300);
}
export const isErrorRow = (m) => m?.status === "error" || m?.toolStatus === "error";

/**
 * Classify every error-status row in the persisted Host detail.
 * Exactly one live Task admission rejection may be expected per
 * (root turn, worker) — and only when ALL hold (single-source
 * contract in heavy-session-product-config.mjs, shared with the
 * fixture plan): the error text IS the runtime capacity refusal
 * ("<N> delegations are already doing work", CAP_REFUSAL_RE), the
 * row targets the one legitimate over-capacity worker for that N
 * (N+1, and only when workers > N — workers within capacity expect
 * no refusal), a later live Task row for the same worker succeeded
 * IN THE SAME TURN, and that worker finished DONE. The root's plan
 * re-dispatches every turn, so the fixture's per-turn over-capacity
 * probe legitimately recurs once per turn (stageO/Q: turns 1-4 each
 * refused worker 11 once at cap 10, retry DONE); a second refusal
 * for the same worker within one turn, any non-capacity error,
 * any other worker, and every seed-scope error is unexpected and
 * fails the gate. Turn segments are derived from the trigger user
 * rows (`HV-PRODUCT-TRIGGER[-Tn]`), the same identity the fixture
 * tokens encode; rows before any trigger belong to turn 1 (legacy
 * single-turn runs). All rows are returned with
 * identity/scope/turn/reason so the evidence stands alone.
 */
/**
 * Light per-row extract for streamed error classification: exactly the
 * scalars the tail below reads from a materialized row (identity,
 * index/turn scope is assigned by the tail from position), plus the
 * fields rowWorkerIndexOf/rowToolNameOf/snippet helpers consult.
 * Bodies are never retained by the caller beyond one row. For user
 * rows the ONLY turn evidence retained is the derived trigger turn
 * (`triggerTurn`, via the model's single triggerTurnOf owner — same
 * regex, no prefix truncation: the whole row text is scanned
 * transiently here and discarded); the full user text is never
 * stored in the extract.
 */
export function lightErrorRowExtract(m) {
  return {
    id: m?.id ?? null,
    role: m?.role ?? null,
    status: m?.status ?? null,
    toolStatus: m?.toolStatus ?? null,
    toolName: rowToolNameOf(m),
    workerIndex: rowWorkerIndexOf(m),
    argsSnippet: rowArgsSnippetOf(m),
    errorSnippet: rowErrorSnippetOf(m),
    // Turn segmentation: derived trigger turn only (see above).
    triggerTurn: m?.role === "user" ? triggerTurnOf(rowTextOf(m)) : null,
  };
}

/**
 * Shared classification tail for classifyErrorRows. `extracts` are
 * lightErrorRowExtract outputs in transcript order (ALL rows, seed
 * included — classification is never scoped to live rows only);
 * `laterSuccessProbe(index, turn, workerIndex)` reports whether a
 * later extracted row in the same turn is a successful Task dispatch
 * for that worker. `classifyErrorRows` below is this tail over a
 * materialized array, unchanged.
 */
export function classifyErrorExtracts({ extracts, seedRowCount, workers, workerDoneMarkers, laterSuccessProbe }) {
  const turnAtIndex = new Map();
  let currentTurn = 1;
  (extracts ?? []).forEach((ex, index) => {
    if (ex?.role === "user" && ex.triggerTurn != null) {
      currentTurn = ex.triggerTurn;
    }
    turnAtIndex.set(index, currentTurn);
  });
  const rows = (extracts ?? []).map((ex, index) => {
    if (!ex || !(ex.status === "error" || ex.toolStatus === "error")) return null;
    return {
      index,
      turn: turnAtIndex.get(index) ?? 1,
      scope: index < seedRowCount ? "seed" : "live",
      id: ex.id ?? null,
      role: ex.role ?? null,
      toolName: ex.toolName ?? null,
      toolCallId: ex.toolCallId ?? null,
      workerIndex: ex.workerIndex ?? null,
      workerKey: ex.workerIndex !== null && ex.workerIndex !== undefined ? `HVW${String(ex.workerIndex).padStart(2, "0")}` : null,
      status: ex.status ?? null,
      toolStatus: ex.toolStatus ?? null,
      argsSnippet: ex.argsSnippet ?? null,
      errorSnippet: ex.errorSnippet ?? null,
      classification: "unexpected",
      reason: "",
    };
  }).filter(Boolean);
  const learnedOnce = new Set();
  for (const row of rows) {
    const reasons = [];
    if (row.scope !== "live") reasons.push("seed-scope error");
    if (row.toolName !== "Task") reasons.push(`tool ${row.toolName ?? "unknown"} is not Task`);
    if (row.workerIndex === null || row.workerIndex < 1 || row.workerIndex > workers) reasons.push("not attributable to a run worker");
    const capMatch = CAP_REFUSAL_RE.exec(row.errorSnippet ?? "");
    if (!capMatch) {
      reasons.push("error text is not the runtime capacity refusal");
    } else {
      const capacity = Number(capMatch[1]);
      const expectedRefusalWorker = expectedCapacityRefusalWorkerIndex(workers, capacity);
      if (expectedRefusalWorker === null) {
        reasons.push(`capacity ${capacity} covers all ${workers} workers; no refusal expected`);
      } else if (row.workerIndex !== expectedRefusalWorker) {
        reasons.push(`capacity refusal expected only for worker ${expectedRefusalWorker} (cap ${capacity}+1), not worker ${row.workerIndex}`);
      }
    }
    if (row.workerKey && workerDoneMarkers?.[row.workerKey] !== true) reasons.push(`${row.workerKey} did not finish DONE`);
    const laterSuccess = typeof laterSuccessProbe === "function"
      ? laterSuccessProbe(row.index, row.turn, row.workerIndex)
      : false;
    if (!laterSuccess) reasons.push("no later successful Task dispatch for the same worker in the same turn");
    const learnKey = `${row.turn}:${row.workerIndex}`;
    if (reasons.length === 0 && learnedOnce.has(learnKey)) reasons.push(`capacity already learned for turn ${row.turn} worker ${row.workerIndex}`);
    if (reasons.length === 0) {
      row.classification = "expected-admission-rejection";
      row.reason = `live Task capacity rejection in turn ${row.turn}; same worker later dispatched successfully and finished DONE (learned once per turn+worker)`;
      learnedOnce.add(learnKey);
    } else {
      row.reason = reasons.join("; ");
    }
  }
  const expectedAdmissionRejections = rows.filter((r) => r.classification === "expected-admission-rejection");
  const unexpected = rows.filter((r) => r.classification === "unexpected");
  return { rows, expectedAdmissionRejections, unexpected, ok: unexpected.length === 0 };
}

export function classifyErrorRows({ messages, seedRowCount, workers, workerDoneMarkers }) {
  const extracts = (messages ?? []).map((m) => lightErrorRowExtract(m));
  const turnAtIndex = new Map();
  let currentTurn = 1;
  // Turn segmentation comes from the extracts' derived triggerTurn
  // (derived once, in lightErrorRowExtract) — no second text scan here.
  extracts.forEach((ex, index) => {
    if (ex?.role === "user" && ex.triggerTurn != null) currentTurn = ex.triggerTurn;
    turnAtIndex.set(index, currentTurn);
  });
  return classifyErrorExtracts({
    extracts,
    seedRowCount,
    workers,
    workerDoneMarkers,
    laterSuccessProbe: (index, turn, workerIndex) =>
      (messages ?? []).some((m, i) =>
        i > index && i >= seedRowCount && turnAtIndex.get(i) === turn &&
        !isErrorRow(m) && rowToolNameOf(m) === "Task" && rowWorkerIndexOf(m) === workerIndex),
  });
}

/**
 * Public-DOM probe of the open subagent panel: identity (header/
 * ancestry text), loading state, jump-to-latest affordance, reading
 * scroll metrics, and a bounded text tail. Read-only.
 */
export function workerPanelProbeExpression() {
  return `(() => {
    const panel = document.querySelector('[data-testid="subagent-transcript-tab"]');
    if (!panel) return { present: false };
    const text = (sel) => panel.querySelector(sel)?.textContent?.trim().replace(/\\s+/g, " ").slice(0, 300) ?? null;
    const jump = panel.querySelector(".jump-latest-btn.subagent-transcript-jump");
    let jumpRect = null;
    if (jump) { const r = jump.getBoundingClientRect(); jumpRect = { x: r.left + r.width / 2, y: r.top + r.height / 2 }; }
    const scroller = panel.querySelector('${PANEL_FOLLOW_SCROLLER_SELECTOR}');
    const list = panel.querySelector(".subagent-transcript-list");
    const numAttr = (v) => { if (v === null || v === undefined) return null; const nn = Number(v); return Number.isFinite(nn) ? nn : null; };
    return {
      present: true,
      header: text('[data-testid="subagent-panel-header"]'),
      ancestry: text('[data-testid="subagent-ancestry"]'),
      tabLabel: document.querySelector(".work-panel-tab.active .work-panel-tab-label")?.textContent?.trim().slice(0, 120) ?? null,
      activeTabId: document.querySelector('${ACTIVE_WORK_PANEL_TAB_SELECTOR}')?.getAttribute("data-work-panel-tab-id") ?? null,
      hydrationState: list?.getAttribute("data-hydration-state") ?? null,
      loadedCount: list ? numAttr(list.getAttribute("data-hydration-loaded")) : null,
      mountedCount: list ? numAttr(list.getAttribute("data-hydration-mounted")) : null,
      loading: Boolean(panel.querySelector('[data-testid="subagent-history-loading"]')),
      error: text('[data-testid="subagent-history-error"]'),
      jumpPresent: Boolean(jump),
      jumpRect,
      scroll: scroller ? {
        scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight,
        atBottom: scroller.scrollTop >= scroller.scrollHeight - scroller.clientHeight - 1,
      } : null,
      textTail: (panel.textContent ?? "").trim().replace(/\\s+/g, " ").slice(-600),
    };
  })()`;
}

/**
 * Decide the next public action for the worker terminal check.
 * `expectedActiveTabId` binds the decision to one execution
 * generation: when the argument is PRESENT, title text alone never
 * counts as already-active — the panel must report that exact
 * work-panel tab id, and an explicit null (frozen-path caller whose
 * ledger/probe produced no id) fails closed to shouldOpen. Only an
 * OMITTED argument keeps the legacy title-only check, so legacy
 * callers are untouched while frozen callers pass a non-null id.
 */
export function assessWorkerPanelState(state, title, expectedActiveTabId) {
  const present = Boolean(state?.present);
  const titleActive = present && (textHasTitle(state.header ?? "", title) || textHasTitle(state.ancestry ?? "", title));
  const alreadyActive = titleActive && (expectedActiveTabId === undefined || (Boolean(expectedActiveTabId) && state?.activeTabId === expectedActiveTabId));
  return {
    alreadyActive,
    shouldOpen: !alreadyActive,
    shouldJump: present && !state.loading && Boolean(state.jumpPresent) && Boolean(state.jumpRect),
  };
}

/**
 * Identity-bound panel readiness: the open panel must be bound to the
 * expected worker BY TEXT the runner verified (header/ancestry/tab
 * label — the panel DOM itself carries no worker identity attribute),
 * must not be loading or in error, and must report hydration progress
 * (state ready or a positive loaded count). Panel presence alone is
 * never ready.
 */
/// True when `text` contains `titleText` NOT immediately followed by a
/// digit. Without the boundary, "Heavy worker 1" matches the tab label
/// "Heavy worker 12" (observed live: wrong-worker panels reported
/// ready, wrong dock rows clicked). Fail-closed: a digit-suffixed
/// longer title never satisfies identity for its prefix title.
export function textHasTitle(text, titleText) {
  if (typeof text !== "string" || !titleText) return false;
  let from = 0;
  for (;;) {
    const idx = text.indexOf(titleText, from);
    if (idx === -1) return false;
    const after = text[idx + titleText.length];
    if (after === undefined || !/[0-9]/.test(after)) return true;
    from = idx + 1;
  }
}

/**
 * DOM facts for worker-segment readiness (read-only, bounded): every dock
 * row (key + native main-button disabled) and every task row (message id,
 * data-outcome, card-button disabled). The runner filters these by title
 * with textHasTitle; the probe itself stays title-agnostic and cheap.
 */
export function workerSegmentReadinessExpression() {
  return `(() => {
    const text = (el) => (el?.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 300);
    const dockRows = Array.from(document.querySelectorAll(".subagent-dock-row")).slice(0, 256).map((r) => ({
      text: text(r),
      dockRowKey: r.getAttribute("data-dock-row-key"),
      disabled: r.querySelector(".subagent-dock-row-main")?.disabled === true,
    }));
    const taskRows = Array.from(document.querySelectorAll(".subagent-task[data-message-id]")).slice(0, 256).map((r) => ({
      text: text(r),
      messageId: r.getAttribute("data-message-id"),
      outcome: r.getAttribute("data-outcome"),
      disabled: r.querySelector(".subagent-task-card")?.disabled === true,
    }));
    return { dockRows, taskRows };
  })()`;
}

/**
 * Pure readiness assessment for ONE worker's successful execution segment,
 * from DOM facts (workerSegmentReadinessExpression). This is the sole
 * readiness truth for the rotator: a segment is ready only when a
 * same-title (digit-boundary) row is openable AND bound to a dispatched
 * segment — a task row with a message id and outcome !== "failed", or a
 * dock row whose key carries a delegation handle (call:<id> rows are
 * still spawning: no delegation exists yet). Among same-title segments
 * the LATEST openable one wins (mirrors the helper's own selection); a
 * failed/disabled admission-rejected segment (data-outcome="failed") is
 * reported via failedSegmentPresent but is never ready, so it can never
 * be selected as the successful segment when a retry exists.
 */
export function assessWorkerSegmentReadiness(rows, titleText) {
  const dockRows = (rows?.dockRows ?? []).filter((r) => textHasTitle(r?.text ?? "", titleText));
  const taskRows = (rows?.taskRows ?? []).filter((r) => textHasTitle(r?.text ?? "", titleText));
  const failedSegmentPresent = taskRows.some((r) => r?.outcome === "failed");
  const taskCandidates = taskRows.filter((r) => r?.messageId && r.outcome !== "failed" && r.disabled !== true);
  const taskLatest = taskCandidates[taskCandidates.length - 1] ?? null;
  if (taskLatest) {
    return {
      ready: true,
      reason: "ready",
      segment: { source: "task-card", messageId: taskLatest.messageId, dockRowKey: null, dockDelegationId: null, outcome: taskLatest.outcome ?? null, disabled: false },
      failedSegmentPresent,
      matchingDockRows: dockRows.length,
      matchingTaskRows: taskRows.length,
    };
  }
  const dockCandidates = dockRows.filter((r) => r?.disabled !== true && typeof r?.dockRowKey === "string" && r.dockRowKey.startsWith("delegation:"));
  const dockLatest = dockCandidates[dockCandidates.length - 1] ?? null;
  if (dockLatest) {
    return {
      ready: true,
      reason: "ready",
      segment: { source: "dock", messageId: null, dockRowKey: dockLatest.dockRowKey, dockDelegationId: dockLatest.dockRowKey.slice("delegation:".length), outcome: null, disabled: false },
      failedSegmentPresent,
      matchingDockRows: dockRows.length,
      matchingTaskRows: taskRows.length,
    };
  }
  const reason = failedSegmentPresent
    ? "admission-rejected-failed-segment-only"
    : dockRows.length + taskRows.length > 0
      ? "segment-not-yet-openable"
      : "no-successful-segment-yet";
  return { ready: false, reason, segment: null, failedSegmentPresent, matchingDockRows: dockRows.length, matchingTaskRows: taskRows.length };
}

export function assessPanelReady(state, titleText, expectedActiveTabId) {
  const reasons = [];
  if (!state?.present) reasons.push("panel-absent");
  const identityText = [state?.header, state?.ancestry, state?.tabLabel]
    .filter((v) => typeof v === "string")
    .join(" ");
  if (titleText && !textHasTitle(identityText, titleText)) reasons.push("identity-unverified");
  // Optional generation binding: when the caller knows the expected
  // execution's tab id, a same-title panel under any other tab (a prior
  // turn's still-mounted segment) is not ready. Omitted = legacy;
  // explicit null = frozen-path caller with no id: fail closed.
  if (expectedActiveTabId !== undefined && state?.activeTabId !== expectedActiveTabId) reasons.push("tab-id-mismatch");
  if (state?.loading) reasons.push("loading");
  if (state?.error) reasons.push("error");
  const hydrated = state?.hydrationState === "ready" || (typeof state?.loadedCount === "number" && state.loadedCount > 0);
  if (!hydrated) reasons.push("not-hydrated");
  return { ready: reasons.length === 0, reasons };
}

/** Bounded range summary over panel samples for one expected worker. */
export function panelReadyRange(samples, titleText) {
  let firstReadyAtPerfMs = null;
  let readyCount = 0;
  let maxLoaded = null;
  let maxMounted = null;
  for (const sample of samples ?? []) {
    if (typeof sample?.loadedCount === "number") maxLoaded = maxLoaded === null ? sample.loadedCount : Math.max(maxLoaded, sample.loadedCount);
    if (typeof sample?.mountedCount === "number") maxMounted = maxMounted === null ? sample.mountedCount : Math.max(maxMounted, sample.mountedCount);
    if (assessPanelReady(sample, titleText).ready) {
      readyCount += 1;
      if (firstReadyAtPerfMs === null) firstReadyAtPerfMs = sample.atPerfMs ?? null;
    }
  }
  return { firstReadyAtPerfMs, readyCount, maxLoaded, maxMounted, samples: (samples ?? []).length };
}
