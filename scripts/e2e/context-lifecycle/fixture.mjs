// Shared local fixture for the context-lifecycle variants: loopback
// scripted-model server, request inspection, prompt/settle sync points
// (fixture holds and recorded requests only — no sleeps), the real-DOM
// main-handoff settings path, and the composer undo path.
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { createNestedDelegationModel } from "../nested-delegation-model.mjs";
import { waitFor } from "../wait.mjs";
import {
  openMainSettings,
  pickMainMode,
  savedMainSetting,
  typeMainValue,
  waitSavedMainSetting,
} from "../main-handoff-ui.mjs";

export const SCENARIO = "E2E-CONTEXT-LIFECYCLE";
// Wire markers of the retired model-called protocol. Scenarios assert
// their ABSENCE on ordinary requests under the runtime-owned protocol;
// they must never be answered or offered again.
export const ASK_TEXT = "[Context handoff required]";
export const HANDOFF_TOOL = "MainHandoff";
export const NOTICE_OPEN = "[runtime context notice]";
export const MESSAGE_NOTICE = "rebuilt deterministically as message flow";
export const TASK_NOTICE = "rebuilt deterministically as task flow";
// The one manual projection's notice (`HYBRID_BOUNDARY_NOTICE` in
// `packages/agent-runtime/src/context-checkpoint-preparation.ts`): history
// through the latest finalized assistant response as the conversation,
// work strictly after it as task-flow receipts. Legacy notices above stay
// for the preserved self-handoff installs and already-filed records.
export const HYBRID_NOTICE = "rebuilt deterministically as one hybrid rebuild";
export const REBUILD_CHANNEL = "window.piDesktop.channels.invoke.agentRebuildContext";

export function count(text, marker) {
  return text.split(marker).length - 1;
}

export function lastUserText(record) {
  for (let i = (record.messages ?? []).length - 1; i >= 0; i -= 1) {
    const message = record.messages[i];
    if (message.role === "user") {
      return typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
    }
  }
  return "";
}

export function gate() {
  let release;
  const promise = new Promise((resolve) => { release = resolve; });
  return { promise, release };
}

/** The delegation id a Task started receipt recorded, from a tool result. */
export function startedDelegationId(record) {
  const texts = [...record.toolResults.values()].map((entry) => entry.text);
  for (const text of texts) {
    const match = /Delegation (\S+) started:/.exec(text);
    if (match) return match[1];
  }
  return null;
}

/** The framed injection messages of one request (user role, transient). */
export function framedInjections(record) {
  return (record.messages ?? []).filter((m) => JSON.stringify(m).includes("[main-session handoff"));
}

export function noticeIndexes(record) {
  const out = [];
  (record.messages ?? []).forEach((m, i) => {
    if (JSON.stringify(m).includes(NOTICE_OPEN)) out.push(i);
  });
  return out;
}

/**
 * Isolated-summary identification (runtime-owned protocol): a summary
 * request declares NO tools, carries no forced `tool_choice`, and its
 * system prompt is the summary-specific one — never the session's task
 * system prompt. The runtime routes it through the existing compaction
 * header seam (`disableContinuation` + provider/session headers), so
 * the absence of continuation state is part of the same identification:
 * the request body must not carry a `previous_response_id` (Responses
 * continuation) — chat-completions bodies simply never have one.
 *
 * The runtime's handoff summary system prompt is `HANDOFF_SYSTEM_PROMPT`
 * ("You are a context handoff assistant. …", in
 * `pi-runtime-compaction-summary.ts`, sent by
 * `generateHandoffSummaryWithUsage`) — deliberately distinct from the
 * structured-compaction summary prompt, so this marker cannot match a
 * generic compaction request.
 */
export const SUMMARY_SYSTEM_MARKER = "context handoff assistant";

/** A forced choice is an object naming a function; "auto"/"none"/absent are not forced. */
export function hasForcedToolChoice(record) {
  return Boolean(record.toolChoice) && typeof record.toolChoice === "object";
}

export function isSummaryRequest(record) {
  return (record.toolNames ?? []).length === 0
    && !hasForcedToolChoice(record)
    && (record.systemText ?? "").includes(SUMMARY_SYSTEM_MARKER)
    && !record.body?.previous_response_id;
}

/** Every ordinary (non-summary) request in a slice, for no-exposure asserts. */
export function ordinaryRequests(records) {
  return records.filter((r) => !isSummaryRequest(r));
}

/**
 * Assert the retired model-called protocol never appears on ordinary
 * requests: no handoff tool declaration, no parked ask/reminder text,
 * no forced tool choice.
 */
export function assertNoModelHandoffExposure(records, label) {
  for (const record of ordinaryRequests(records)) {
    assert.ok(!(record.toolNames ?? []).includes(HANDOFF_TOOL), `${label}: request ${record.index} must not offer the ${HANDOFF_TOOL} tool`);
    assert.ok(!record.raw.includes(ASK_TEXT), `${label}: request ${record.index} must not carry the parked handoff ask`);
    assert.ok(!hasForcedToolChoice(record), `${label}: request ${record.index} must not force a tool_choice`);
  }
}

export function startModelServer(respond) {
  const model = createNestedDelegationModel(respond);
  const server = createServer((req, res) => {
    if (req.method === "GET" && req.url?.endsWith("/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: "taskflow-fixture", object: "model" }] }));
      return;
    }
    return model.handler(req, res);
  });
  return { model, server };
}

export async function waitForRequest(model, predicate, label, fromIndex = 0) {
  let found = null;
  await waitFor(() => {
    found = model.state.requests.slice(fromIndex).find(predicate) ?? null;
    return Boolean(found);
  }, 90_000, label);
  return found;
}

/** Send one prompt (submission-probed) and wait for the turn to settle. */
export async function promptAndSettle(driver, model, sessionId, text, label) {
  const before = model.state.requests.length;
  await driver.sendPrompt(text);
  const probeText = text.replace(/\s+/g, " ").trim().slice(0, 48);
  let submitted = false;
  try {
    await waitFor(
      async () => {
        if (model.state.requests.length > before) return true;
        return driver.evaluate(
          `Boolean(document.querySelector('[data-scroll-owner="transcript"]')) && (document.body?.textContent ?? "").replace(/\\s+/g, " ").includes(${JSON.stringify(probeText)})`,
        ).catch(() => false);
      },
      20_000,
      `${label}: prompt submitted`,
    );
    submitted = true;
  } catch {
    submitted = false;
  }
  assert.equal(submitted, true, `${label}: prompt was submitted to the session`);
  // A transcript probe can pass before the turn actually starts; the
  // settle is only real once a provider request is recorded and the
  // session then goes idle.
  await waitFor(() => model.state.requests.length > before, 90_000, `${label}: provider request recorded`);
  await driver.waitForIdle(sessionId, `${label}: turn settled`);
  return before;
}

/** Set the main self-handoff row to an enabled kind+value through the UI. */
export async function setMainHandoff(driver, kindLabel, displayValue, expectedSaved, label) {
  await openMainSettings(driver);
  await pickMainMode(driver, kindLabel);
  await waitFor(async () => (await savedMainSetting(driver))?.kind === expectedSaved.kind, 15_000, `${label}: kind saved on mode pick`);
  if (displayValue !== null) {
    await typeMainValue(driver, String(displayValue));
  }
  await waitSavedMainSetting(driver, expectedSaved, `${label}: saved section read back`);
}

/** Undo through the composer `/undo-rebuild` path; returns the restore mark. */
export async function undoViaComposer(driver) {
  await driver.runSlashCommand("undo-rebuild");
  let mark = null;
  await waitFor(
    async () => {
      const events = await driver.compactionEvents();
      const end = [...events].reverse().find(
        (e) => e.type === "compaction_end" && e.strategy === "context_restore" && e.ok === true,
      );
      mark = end?.mark ?? null;
      return Boolean(mark);
    },
    60_000,
    "undo installed a context_restore checkpoint",
  );
  return mark;
}

export async function withServer(respond, fn) {
  const { model, server } = startModelServer(respond);
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
  try {
    return await fn({ model, server, baseUrl });
  } finally {
    try { server.closeAllConnections?.(); await new Promise((done) => server.close(done)).catch(() => undefined); } catch { /* teardown */ }
  }
}

/** Assert the run stayed clean: no renderer exception, no model error. */
export function assertClean(driver, model) {
  assert.deepEqual(driver.exceptions.map(String), [], "the renderer raised no exception");
  assert.deepEqual(model.state.errors.map(String), [], "the scripted model saw no unanswerable request");
}

// ---------------------------------------------------------------------------
// Handoff visibility contract (rendered-UI evidence).
//
// Selector/attribute contract the visibility owner implements and these
// scenarios pin (aliases are read tolerantly so a convention adaptation on
// the renderer side stays a fixture-local rename, not a scenario rewrite):
//
//   success row    [data-testid="main-handoff-checkpoint"]            (main)
//                  [data-testid="subagent-handoff-checkpoint"]        (child)
//                  data-generation, data-checkpoint-id (main),
//                  data-through-row-id, data-delegation-id (child)
//   disclosure     [data-testid="handoff-summary-toggle"] (aria-expanded)
//                  [data-testid="handoff-summary-body"]
//                  [data-testid="handoff-summary-copy"]
//   live activity  [data-testid="handoff-activity"]
//                  data-phase (generating/retrying/terminal-ish),
//                  data-generation, data-attempt, data-max-attempts,
//                  data-elapsed-ms, data-outcome
//                  (auto-continue while retrying vs terminal on failure)
//
// A "scope" is the AUTHORITATIVE VISIBLE session pane's main transcript
// (default) or the subagent panel inside that pane. Retained hidden
// panes (`.session-pane[data-visible="false"]`, aria-hidden + inert)
// keep their DOM — including rows a previous session legitimately
// installed — and must never be counted as the active session's rows:
// the pane is resolved first and only its subtree is queried.
export const HANDOFF_MAX_RAW_ATTEMPTS = 3;

function scopeExpr(scope) {
  // Resolve the visible session pane first (retained hidden panes stay
  // mounted with data-visible="false"); the panel scope then resolves
  // its tab INSIDE that pane. When no visible pane exists yet the scope
  // is null (callers read []), never a document-wide fallback that
  // would resurrect hidden panes' rows.
  return `(() => {
    const pane = document.querySelector('.session-pane[data-visible="true"]');
    if (${JSON.stringify(scope === "panel")}) {
      // The subagent tab lives in the work panel, OUTSIDE the session
      // pane - scoping it to the visible pane would find nothing.
      // Authoritative = the tab not retained inside a hidden pane.
      const tabs = Array.from(document.querySelectorAll('[data-testid="subagent-transcript-tab"]'));
      return tabs.find((el) => !el.closest('.session-pane[data-visible="false"]')) ?? null;
    }
    return pane;
  })()`;
}

/** Every rendered handoff activity sample in scope, normalised. */
export async function handoffActivitySamples(driver, { scope = "main" } = {}) {
  const root = scopeExpr(scope);
  return driver.evaluate(`(() => {
    const scopeEl = ${root};
    if (!scopeEl) return [];
    const nodes = Array.from(scopeEl.querySelectorAll(
      '[data-testid="handoff-activity"], [data-testid="run-activity-indicator"][data-phase*="handoff"]',
    ));
    return nodes.map((node) => ({
      operationId: node.getAttribute("data-operation-id"),
      phase: node.getAttribute("data-phase") ?? node.getAttribute("data-status") ?? "",
      generation: node.getAttribute("data-generation"),
      attempt: node.getAttribute("data-attempt"),
      maxAttempts: node.getAttribute("data-max-attempts") ?? node.getAttribute("data-maxAttempts"),
      elapsedMs: node.getAttribute("data-elapsed-ms"),
      outcome: node.getAttribute("data-outcome"),
      thresholdTokens: node.getAttribute("data-threshold-tokens"),
      estimatedContextTokens: node.getAttribute("data-estimated-context-tokens"),
      latestMeasuredContextTokens: node.getAttribute("data-latest-measured-context-tokens"),
      triggerText: (node.querySelector('[data-testid="handoff-activity-trigger"]')?.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 300),
      text: (node.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 300),
    }));
  })()`);
}

/** Generating = a summary request is genuinely in flight for this owner. */
export function activityIsGenerating(sample) {
  return /generat|summariz|working|in-?flight/i.test(sample.phase)
    || (/summar/i.test(sample.phase) && !/retry|fail|terminal|done|complete/i.test(sample.phase));
}

/** Retrying = a failed attempt is backing off and will send again. */
export function activityIsRetrying(sample) {
  return /retry|backoff|again/i.test(sample.phase);
}

/** Terminal-ish = the activity is reporting an end state, not live work. */
export function activityIsTerminal(sample) {
  return /terminal|failed|failure|stopped|cancel|aborted|exhausted|retained|done|complete/i.test(sample.phase)
    || /terminal|failed|stopped|cancel|aborted|exhausted|retained/i.test(sample.outcome ?? "");
}

/** Wait until some activity sample in scope satisfies `predicate`. */
export async function waitForHandoffActivity(driver, predicate, label, { scope = "main", timeoutMs = 30_000 } = {}) {
  let found = null;
  await waitFor(async () => {
    const samples = await handoffActivitySamples(driver, { scope }).catch(() => []);
    found = samples.find(predicate) ?? null;
    return Boolean(found);
  }, timeoutMs, label);
  return found;
}

/** Assert no live (generating/retrying) handoff activity remains in scope. */
/**
 * Elapsed-advance observation for a held generating operation: poll the
 * SAME operation's `data-elapsed-ms` until it has measurably increased
 * (>=250ms beyond the first sample). A frozen stamp (e.g. a List
 * mount-time clock overriding row ticks) times out and fails with both
 * samples named — text presence alone never proves the clock advances.
 * No fixed sleep: polling is the synchronization point.
 */
export async function waitForHandoffElapsedAdvance(driver, { scope = "main", timeoutMs = 30_000, minAdvanceMs = 250, predicate = activityIsGenerating } = {}) {
  let first = null;
  let last = null;
  await waitFor(async () => {
    const samples = await handoffActivitySamples(driver, { scope }).catch(() => []);
    const hit = samples.find((s) => predicate(s) && /^\d+$/.test(s.elapsedMs ?? ""));
    if (!hit) return false;
    if (!first) { first = hit; last = hit; return false; }
    if (hit.operationId && first.operationId && hit.operationId !== first.operationId) return false;
    last = hit;
    return Number(hit.elapsedMs) >= Number(first.elapsedMs) + minAdvanceMs;
  }, timeoutMs, `handoff elapsed advances by >=${minAdvanceMs}ms while held (scope=${scope})`);
  assert.ok(first && last, "elapsed advance produced first/last samples");
  return { first, last, advanceMs: Number(last.elapsedMs) - Number(first.elapsedMs) };
}

export async function assertNoLiveHandoffActivity(driver, label, { scope = "main" } = {}) {
  const samples = await handoffActivitySamples(driver, { scope });
  const live = samples.filter((s) => activityIsGenerating(s) || activityIsRetrying(s));
  assert.deepEqual(live, [], `${label}: no generating/retrying handoff activity remains (stale activity check)`);
  return samples;
}

/** Every rendered handoff success row in scope, normalised. */
export async function handoffRows(driver, { scope = "main" } = {}) {
  const root = scopeExpr(scope);
  return driver.evaluate(`(() => {
    const scopeEl = ${root};
    if (!scopeEl) return [];
    return Array.from(scopeEl.querySelectorAll(
      '[data-testid="main-handoff-checkpoint"], [data-testid="subagent-handoff-checkpoint"]',
    )).map((node) => ({
      testid: node.getAttribute("data-testid"),
      generation: node.getAttribute("data-generation"),
      checkpointId: node.getAttribute("data-checkpoint-id"),
      throughRowId: node.getAttribute("data-through-row-id"),
      delegationId: node.getAttribute("data-delegation-id"),
      messageId: node.getAttribute("data-message-id"),
      sessionPaneId: node.closest(".session-pane")?.getAttribute("data-session-pane") ?? null,
      paneVisible: node.closest(".session-pane")?.getAttribute("data-visible") ?? null,
      label: (node.querySelector('[data-testid="handoff-summary-toggle"]')?.textContent
        ?? node.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 300),
    }));
  })()`);
}

/**
 * Stub the clipboard writer and record every copied string on
 * `window.__handoffCopied`. The click is a real pointer click; only
 * the OS clipboard sink is substituted (hidden fixture window).
 */
export async function installClipboardRecorder(driver) {
  await driver.evaluate(`(() => {
    window.__handoffCopied = [];
    try {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text) => { window.__handoffCopied.push(String(text)); } },
      });
    } catch { /* a native clipboard may already exist; reads below then stay empty */ }
  })()`);
}

export async function clipboardCopied(driver) {
  return driver.evaluate(`Array.isArray(window.__handoffCopied) ? [...window.__handoffCopied] : []`).catch(() => []);
}

/**
 * Identity-scoped row resolution. A scope can hold MULTIPLE real rows
 * (baseline + new in delegate-running; gen1 + gen2 in main), so
 * generation-only selection is ambiguous and forbidden at call sites
 * that know the durable identity: main rows pass `checkpointId`,
 * child rows pass `delegationId` + `throughRowId` + `generation`.
 * The predicate ANDs every supplied field and is re-evaluated on
 * every poll/click, so a remount between toggle and body-load still
 * resolves the SAME row by identity, never a neighbour.
 */
function rowFinderJs(scope, identity) {
  const root = scopeExpr(scope);
  return `(() => {
    const scopeEl = ${root};
    if (!scopeEl) return null;
    const idf = ${JSON.stringify(identity ?? {})};
    const matches = (node) => {
      if (idf.checkpointId != null && node.getAttribute("data-checkpoint-id") !== String(idf.checkpointId)) return false;
      if (idf.delegationId != null && node.getAttribute("data-delegation-id") !== String(idf.delegationId)) return false;
      if (idf.throughRowId != null) {
        const anchor = node.getAttribute("data-through-row-id") ?? node.getAttribute("data-through-message-id") ?? node.getAttribute("data-message-id");
        if (anchor !== String(idf.throughRowId)) return false;
      }
      if (idf.generation != null && node.getAttribute("data-generation") !== String(idf.generation)) return false;
      return true;
    };
    return Array.from(scopeEl.querySelectorAll(
      '[data-testid="main-handoff-checkpoint"], [data-testid="subagent-handoff-checkpoint"]',
    )).find(matches) ?? null;
  })()`;
}

/** Snapshot of the identity-resolved row (and its toggle/body state) for diagnostics. */
async function handoffRowSnapshot(driver, scope, identity, part) {
  const rowExpr = rowFinderJs(scope, identity);
  return driver.evaluate(`(() => {
    const row = ${rowExpr};
    const pane = row?.closest(".session-pane") ?? null;
    const toggle = row?.querySelector('[data-testid="handoff-summary-toggle"], .transcript-handoff-head, button[aria-expanded]') ?? null;
    const loadedBody = row?.querySelector('[data-testid="handoff-summary-body"]') ?? null;
    const retry = row?.querySelector(".handoff-summary-retry") ?? null;
    const outerBody = row?.querySelector(".transcript-handoff-body") ?? null;
    const ready = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true });
    };
    return {
      part: ${JSON.stringify(part)},
      rowExists: Boolean(row),
      checkpointId: row?.getAttribute("data-checkpoint-id") ?? null,
      generation: row?.getAttribute("data-generation") ?? null,
      delegationId: row?.getAttribute("data-delegation-id") ?? null,
      throughRowId: row?.getAttribute("data-through-row-id") ?? row?.getAttribute("data-through-message-id") ?? row?.getAttribute("data-message-id") ?? null,
      paneId: pane?.getAttribute("data-session-pane") ?? null,
      paneVisible: pane?.getAttribute("data-visible") ?? null,
      expanded: toggle?.getAttribute("aria-expanded") ?? null,
      toggleInteractable: ready(toggle),
      body: loadedBody ? "loaded" : retry ? "unavailable-retry" : outerBody ? "loading-or-empty" : "none",
      bodyText: (loadedBody?.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 300),
      bodyHtml: (loadedBody?.innerHTML ?? "").slice(0, 400),
    };
  })()`).catch((error) => ({ part, snapshotError: String(error) }));
}

/** Real CDP pointer click at an element's centre (scrolls it into view). */
export async function realClickElement(driver, elementExpression, label) {
  const rect = await driver.evaluate(`(() => {
    const el = ${elementExpression};
    if (!el) return null;
    el.scrollIntoView({ block: "center" });
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) return null;
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`).catch(() => null);
  assert.ok(rect, `${label}: target element is rendered and visible`);
  await driver.realClick(rect.x, rect.y);
  return rect;
}

/** Wait until the identity row's control is stably interactable (visible, has a box, hit-testable at centre). */
async function waitInteractable(driver, scope, identity, selector, label) {
  const rowExpr = rowFinderJs(scope, identity);
  const token = `e2e-stable-${Date.now()}-${Math.floor(Math.random() * 1e9)}`;
  let lastRect = null;
  let stablePolls = 0;
  await waitFor(async () => {
    const read = await driver.evaluate(`(() => {
      const row = ${rowExpr};
      const el = row?.querySelector(${JSON.stringify(selector)}) ?? null;
      if (!el) return null;
      // Node-persistence token: a remounted row (streaming transcript
      // updates) is a NEW element without our mark - detect it instead
      // of clicking into a node that is about to be replaced (a click
      // landing just before replacement loses the disclosure state).
      if (el.dataset.e2eStableToken !== ${JSON.stringify(token)}) {
        el.dataset.e2eStableToken = ${JSON.stringify(token)};
        return { fresh: true };
      }
      if ("disabled" in el && el.disabled) return { disabled: true };
      el.scrollIntoView({ block: "center" });
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      if (!el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })) return null;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || !(hit === el || el.contains(hit) || hit.contains(el))) return null;
      return { x: cx, y: cy, w: r.width, h: r.height };
    })()`).catch(() => null);
    if (!read || read.fresh || read.disabled) { lastRect = null; stablePolls = 0; return false; }
    const sameBox = lastRect && Math.abs(lastRect.x - read.x) < 1 && Math.abs(lastRect.y - read.y) < 1 && Math.abs(lastRect.w - read.w) < 1 && Math.abs(lastRect.h - read.h) < 1;
    lastRect = read;
    stablePolls = sameBox ? stablePolls + 1 : 0;
    // Require sustained stability across polls at 250ms: same DOM node
    // (token), same box, hit-testable, not disabled. A streaming/
    // remounting transcript cannot pass this window.
    return stablePolls >= 2;
  }, 15_000, label, 250);
  return lastRect;
}

/**
 * ONE real pointer click at FRESH geometry. The transcript follow-pin
 * can move a settled rotate row hundreds of px between a proven rect
 * and its click (renderer-owner instrumented: toggle at y=-2274 while
 * the stale click landed at y=399 on an unrelated SPAN), so a rect
 * measured polls earlier is worthless. Sequence:
 *   1. one real wheel-up over the transcript scrollport (user scroll
 *      away from the bottom disables follow-pin via the existing
 *      production mechanism - no production change);
 *   2. geometry-only loop: each read instant-scrolls the control to
 *      centre and hit-tests elementFromPoint in the SAME evaluate;
 *      drift >2px between reads means keep stabilising, never click;
 *   3. on two consecutive identical fresh reads, dispatch exactly ONE
 *      realClick at that centre as the very next await - no snapshot,
 *      no intervening evaluate between measure and dispatch.
 * Re-scrolling/stabilising BEFORE the click is geometry work, not a
 * click retry: exactly one pointer click is ever delivered.
 */
async function freshGeometryClick(driver, scope, identity, selector, label) {
  const rowExpr = rowFinderJs(scope, identity);
  const centre = await driver.evaluate(`(() => {
    const owner = document.querySelector('[data-scroll-owner="transcript"]');
    if (!owner) return null;
    const r = owner.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`).catch(() => null);
  if (centre && typeof driver.realWheel === "function") {
    await driver.realWheel(centre.x, centre.y, -600).catch(() => null);
  }
  let prev = null;
  let lastRead = null;
  const clickRect = await waitFor(async () => {
    const read = await driver.evaluate(`(() => {
      const row = ${rowExpr};
      const el = row?.querySelector(${JSON.stringify(selector)}) ?? null;
      if (!el) return null;
      el.scrollIntoView({ block: "center", behavior: "instant" });
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) return null;
      if (!el.checkVisibility({ visibilityProperty: true, contentVisibilityAuto: true })) return null;
      const cx = r.x + r.width / 2, cy = r.y + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      if (!hit || !(hit === el || el.contains(hit) || hit.contains(el))) return null;
      return { x: cx, y: cy, hitTag: hit.tagName, hitTestid: hit.getAttribute("data-testid"), disabled: "disabled" in el ? Boolean(el.disabled) : false };
    })()`).catch(() => null);
    lastRead = read;
    if (!read || read.disabled) { prev = null; return false; }
    const stable = prev && Math.abs(prev.x - read.x) <= 2 && Math.abs(prev.y - read.y) <= 2;
    prev = read;
    return stable;
  }, 30_000, `${label}: fresh geometry stabilised`, 250).then(() => prev).catch(async (error) => {
    const snap = await handoffRowSnapshot(driver, scope, identity, "geometry-timeout").catch(() => null);
    assert.fail(`${label}: geometry never stabilised (no click delivered): lastRead=${JSON.stringify(lastRead)} snapshot=${JSON.stringify(snap)} cause=${error?.message ?? String(error)}`);
  });
  assert.ok(clickRect, `${label}: stabilised rect available`);
  await driver.realClick(clickRect.x, clickRect.y);
  return clickRect;
}

const TOGGLE_SELECTOR = '[data-testid="handoff-summary-toggle"], .transcript-handoff-head, button[aria-expanded]';
const COPY_SELECTOR = '[data-testid="handoff-summary-copy"], .tool-row-copy';

/**
 * Expand one handoff row - resolved by durable identity, never by
 * bare generation - through its real toggle and return the LOADED
 * body. Interactability is waited for (stable hit-testable box), the
 * click happens only when `aria-expanded` is not already "true"
 * (persisted disclosure), and the resulting expanded state is waited
 * for as DOM state. The loaded poll re-resolves the same identity
 * every read; timeouts fail with before/after row snapshots.
 * No retry clicks, no tolerated nulls.
 */
export async function expandHandoffSummary(driver, { scope = "main", checkpointId, delegationId, throughRowId, generation, strongMarker, expectedText } = {}) {
  const identity = { checkpointId: checkpointId ?? null, delegationId: delegationId ?? null, throughRowId: throughRowId ?? null, generation: generation ?? null };
  assert.ok(identity.checkpointId != null || identity.delegationId != null, `expandHandoffSummary requires a durable row identity (checkpointId for main, delegationId for child), saw ${JSON.stringify(identity)}`);
  const rowExpr = rowFinderJs(scope, identity);
  const before = await handoffRowSnapshot(driver, scope, identity, "before-toggle");
  assert.ok(before.rowExists, `identity row exists before toggle, saw ${JSON.stringify(before)}`);
  if (before.expanded !== "true") {
    // Fresh-geometry single click (see freshGeometryClick): stabilise
    // geometry first, then measure+hit-test and dispatch as the next
    // await. No snapshot/evaluate sits between measure and click.
    await waitInteractable(driver, scope, identity, TOGGLE_SELECTOR, "handoff summary toggle interactable (identity row)");
    await freshGeometryClick(driver, scope, identity, TOGGLE_SELECTOR, "handoff summary toggle");
    let afterClick = null;
    try {
      await waitFor(async () => {
        afterClick = await handoffRowSnapshot(driver, scope, identity, "after-toggle");
        return afterClick.rowExists && afterClick.expanded === "true";
      }, 15_000, "handoff toggle reports aria-expanded=true after click");
    } catch (error) {
      assert.fail(`toggle click did not land (single click, no retry): before=${JSON.stringify(before)} after=${JSON.stringify(afterClick)} cause=${error?.message ?? String(error)}`);
    }
  }
  const wantStrong = strongMarker === undefined ? null : String(strongMarker);
  // body.textContent is RENDERED text: markdown markers are stripped.
  // Raw-payload equality stays a clipboard assert at the callers.
  const wantText = expectedText === undefined ? null : String(expectedText).replaceAll("**", "");
  let body = null;
  let lastRead = null;
  try {
    await waitFor(async () => {
      const read = await driver.evaluate(`(() => {
        const row = ${rowExpr};
        const toggle = row?.querySelector('[data-testid="handoff-summary-toggle"], .transcript-handoff-head, button[aria-expanded]') ?? null;
        const retry = row?.querySelector(".handoff-summary-retry") ?? null;
        if (retry) return { unavailable: true, text: (row.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 300), expanded: toggle?.getAttribute("aria-expanded") ?? null };
        const bodyEl = row?.querySelector('[data-testid="handoff-summary-body"]') ?? null;
        if (!bodyEl) return null;
        return {
          unavailable: false,
          text: (bodyEl.textContent ?? "").trim(),
          html: bodyEl.innerHTML,
          expanded: toggle?.getAttribute("aria-expanded") ?? null,
        };
      })()`).catch(() => null);
      if (!read) return false;
      if (read.unavailable) {
        assert.fail(`handoff summary read settled unavailable after expand (fail-fast, no retry), saw ${JSON.stringify(read.text)}`);
      }
      body = read;
      lastRead = read;
      if (wantText !== null && !read.text.includes(wantText)) return false;
      if (wantStrong !== null && !(read.html.includes(`<strong>${wantStrong}</strong>`) || read.html.includes(`>${wantStrong}<`))) return false;
      return true;
    }, 30_000, "handoff summary LOADED (expected text/strong) after toggle click");
  } catch (error) {
    const after = await handoffRowSnapshot(driver, scope, identity, "after-timeout").catch(() => null);
    assert.fail(`handoff summary never loaded expected content (identity=${JSON.stringify(identity)} wantText=${JSON.stringify(wantText)} wantStrong=${JSON.stringify(wantStrong)}); before=${JSON.stringify(before)} lastRead=${JSON.stringify(lastRead ? { text: lastRead.text?.slice(0, 400), html: lastRead.html?.slice(0, 500), expanded: lastRead.expanded } : null)} after=${JSON.stringify(after)}; cause=${error?.message ?? String(error)}`);
  }
  assert.ok(body, "expanding the handoff row renders a loaded summary body");
  if (strongMarker !== undefined) {
    assert.ok(
      body.html.includes(`<strong>${strongMarker}</strong>`) || body.html.includes(`>${strongMarker}<`),
      `the expanded summary renders markdown (<strong>${strongMarker}</strong>), saw html=${JSON.stringify(body.html.slice(0, 300))}`,
    );
  }
  if (expectedText !== undefined) {
    assert.ok(body.text.includes(wantText), `the expanded summary carries the expected rendered text, saw ${JSON.stringify(body.text.slice(0, 300))}`);
  }
  const after = await handoffRowSnapshot(driver, scope, identity, "after-loaded");
  return { ...body, diagBefore: before, diagAfter: after };
}

/**
 * Click the expanded identity row's copy control with a real pointer.
 * Identity resolution matches expand (same row across toggle/copy);
 * raw copied payload equality remains the caller's assert.
 */
/**
 * DOM-order evidence for the resumed-chain contract: every rendered
 * handoff success row in scope, classified against the FINAL report
 * element (the smallest element carrying `finalMarker` outside any
 * handoff row). `rowsAfterFinal` uses `compareDocumentPosition`, so a
 * success row drawn after the final report — the old bug — is named
 * explicitly instead of being inferred from counts. Identity fields
 * are read tolerantly (same aliases as `handoffRows`); no scoped-read
 * or `throughRowId` validation is weakened here.
 */
export async function handoffSuccessAfterFinalReport(driver, { scope = "panel", finalMarker } = {}) {
  assert.ok(typeof finalMarker === "string" && finalMarker.length > 0, "handoffSuccessAfterFinalReport requires a finalMarker");
  const root = scopeExpr(scope);
  return driver.evaluate(`(() => {
    const scopeEl = ${root};
    if (!scopeEl) return { scopeFound: false, finalFound: false, rows: [], rowsAfterFinal: [] };
    const rows = Array.from(scopeEl.querySelectorAll(
      '[data-testid="main-handoff-checkpoint"], [data-testid="subagent-handoff-checkpoint"]',
    ));
    const norm = (node) => ({
      testid: node.getAttribute("data-testid"),
      generation: node.getAttribute("data-generation"),
      checkpointId: node.getAttribute("data-checkpoint-id"),
      throughRowId: node.getAttribute("data-through-row-id") ?? node.getAttribute("data-through-message-id") ?? node.getAttribute("data-message-id"),
      delegationId: node.getAttribute("data-delegation-id"),
    });
    const inRow = (el) => Boolean(el.closest('[data-testid="main-handoff-checkpoint"], [data-testid="subagent-handoff-checkpoint"]'));
    const candidates = Array.from(scopeEl.querySelectorAll("*")).filter((el) =>
      !inRow(el)
      && (el.textContent ?? "").includes(${JSON.stringify(finalMarker)})
      && !Array.from(el.children).some((c) => (c.textContent ?? "").includes(${JSON.stringify(finalMarker)})));
    const finalEl = candidates[0] ?? null;
    const rowsAfterFinal = finalEl
      ? rows.filter((r) => Boolean(finalEl.compareDocumentPosition(r) & Node.DOCUMENT_POSITION_FOLLOWING)).map(norm)
      : [];
    return {
      scopeFound: true,
      finalFound: Boolean(finalEl),
      finalText: finalEl ? (finalEl.textContent ?? "").trim().replace(/\\s+/g, " ").slice(0, 300) : null,
      rows: rows.map(norm),
      rowsAfterFinal,
    };
  })()`);
}

/** Assert no handoff success row renders after the final report in scope. */
export async function assertNoHandoffSuccessAfterFinalReport(driver, label, { scope = "panel", finalMarker } = {}) {
  const order = await handoffSuccessAfterFinalReport(driver, { scope, finalMarker });
  assert.ok(order.finalFound, `${label}: final report marker rendered in scope ${scope}, saw ${JSON.stringify(order)}`);
  assert.deepEqual(order.rowsAfterFinal, [], `${label}: no old handoff success row after the final report (scope=${scope}), saw ${JSON.stringify(order)}`);
  return order;
}

export async function clickHandoffCopy(driver, { scope = "main", checkpointId, delegationId, throughRowId, generation } = {}) {
  const identity = { checkpointId: checkpointId ?? null, delegationId: delegationId ?? null, throughRowId: throughRowId ?? null, generation: generation ?? null };
  assert.ok(identity.checkpointId != null || identity.delegationId != null, `clickHandoffCopy requires a durable row identity, saw ${JSON.stringify(identity)}`);
  const rowExpr = rowFinderJs(scope, identity);
  await waitInteractable(driver, scope, identity, COPY_SELECTOR, "handoff summary copy interactable (identity row)");
  const before = await handoffRowSnapshot(driver, scope, identity, "before-copy");
  assert.ok(before.rowExists && before.body === "loaded", `copy requires the identity row loaded, saw ${JSON.stringify(before)}`);
  await freshGeometryClick(driver, scope, identity, COPY_SELECTOR, "handoff summary copy control");
  let copied = [];
  try {
    await waitFor(async () => {
      copied = await clipboardCopied(driver);
      return copied.length > 0;
    }, 10_000, "copy control wrote to the clipboard recorder");
  } catch (error) {
    const after = await handoffRowSnapshot(driver, scope, identity, "after-copy-timeout").catch(() => null);
    assert.fail(`copy produced no clipboard write: before=${JSON.stringify(before)} after=${JSON.stringify(after)} cause=${error?.message ?? String(error)}`);
  }
  return copied;
}
