/**
 * The inspector's public entry is `useSessionTiming` (enabled = inspector
 * open). These tests render the real hook through the real `api` module with
 * only the preload bridge stubbed, proving the cache/abort lifecycle:
 * closed reads nothing, a local supported backend costs exactly one
 * statistics request and no legacy paging, switching sessions or unmounting
 * discards a delayed result without caching or committing it, an explicit
 * unsupported envelope is the only fallback trigger, and real failures stay
 * visible as the hook's error status.
 *
 * No DOM implementation ships with this repo's test deps, so this file
 * installs the smallest fake DOM react-dom needs (elements, text, comments,
 * fragments, listeners) — the hook, React, and api code under test are real.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

// ---------------------------------------------------------------- fake DOM
class FakeNode {
  constructor(nodeType, nodeName, ownerDocument) {
    this.nodeType = nodeType;
    this.nodeName = nodeName;
    this.ownerDocument = ownerDocument ?? null;
    this.parentNode = null;
    this.childNodes = [];
    this._listeners = new Map();
  }
  get firstChild() { return this.childNodes[0] ?? null; }
  get lastChild() { return this.childNodes[this.childNodes.length - 1] ?? null; }
  get nextSibling() {
    if (!this.parentNode) return null;
    return this.parentNode.childNodes[this.parentNode.childNodes.indexOf(this) + 1] ?? null;
  }
  get previousSibling() {
    if (!this.parentNode) return null;
    return this.parentNode.childNodes[this.parentNode.childNodes.indexOf(this) - 1] ?? null;
  }
  appendChild(child) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.childNodes.push(child);
    return child;
  }
  insertBefore(child, ref) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    const index = ref ? this.childNodes.indexOf(ref) : -1;
    if (index < 0) this.childNodes.push(child);
    else this.childNodes.splice(index, 0, child);
    return child;
  }
  removeChild(child) {
    const index = this.childNodes.indexOf(child);
    if (index >= 0) this.childNodes.splice(index, 1);
    child.parentNode = null;
    return child;
  }
  replaceChild(next, current) {
    this.insertBefore(next, current);
    this.removeChild(current);
    return current;
  }
  contains(node) {
    let cursor = node;
    while (cursor) {
      if (cursor === this) return true;
      cursor = cursor.parentNode;
    }
    return false;
  }
  addEventListener(type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  }
  removeEventListener(type, fn) {
    const list = this._listeners.get(type) ?? [];
    const index = list.indexOf(fn);
    if (index >= 0) list.splice(index, 1);
  }
  dispatchEvent(event) {
    event.target ??= this;
    for (const fn of this._listeners.get(event.type) ?? []) fn(event);
    return true;
  }
  get textContent() {
    if (this.nodeType === 3 || this.nodeType === 8) return this.nodeValue ?? "";
    return this.childNodes.map((child) => child.textContent).join("");
  }
  set textContent(value) {
    if (this.nodeType === 3 || this.nodeType === 8) {
      this.nodeValue = String(value);
      return;
    }
    for (const child of [...this.childNodes]) this.removeChild(child);
    if (value !== "" && value != null) {
      this.appendChild(this.ownerDocument.createTextNode(String(value)));
    }
  }
}
class FakeText extends FakeNode {
  constructor(data, doc) {
    super(3, "#text", doc);
    this.nodeValue = String(data);
    this.data = this.nodeValue;
  }
}
class FakeComment extends FakeNode {
  constructor(data, doc) {
    super(8, "#comment", doc);
    this.nodeValue = String(data);
    this.data = this.nodeValue;
  }
}
class FakeElement extends FakeNode {
  constructor(tag, doc) {
    super(1, tag.toUpperCase(), doc);
    this.tagName = tag.toUpperCase();
    this.localName = tag.toLowerCase();
    this.namespaceURI = "http://www.w3.org/1999/xhtml";
    this.attributes = new Map();
    this.style = {};
    this.dataset = {};
    this.children = [];
  }
  getAttribute(name) { return this.attributes.get(name) ?? null; }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
    if (name === "id") this.id = String(value);
  }
  removeAttribute(name) { this.attributes.delete(name); }
  hasAttribute(name) { return this.attributes.has(name); }
  appendChild(child) {
    const result = super.appendChild(child);
    this.children = this.childNodes.filter((node) => node.nodeType === 1);
    return result;
  }
  insertBefore(child, ref) {
    const result = super.insertBefore(child, ref);
    this.children = this.childNodes.filter((node) => node.nodeType === 1);
    return result;
  }
  removeChild(child) {
    const result = super.removeChild(child);
    this.children = this.childNodes.filter((node) => node.nodeType === 1);
    return result;
  }
}
class FakeDocument extends FakeNode {
  constructor() {
    super(9, "#document", null);
    this.ownerDocument = null;
    this.documentElement = new FakeElement("html", this);
    this.head = new FakeElement("head", this);
    this.body = new FakeElement("body", this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
    this.appendChild(this.documentElement);
    this.activeElement = this.body;
  }
  createElement(tag) { return new FakeElement(tag, this); }
  createElementNS(ns, tag) {
    const el = new FakeElement(tag, this);
    el.namespaceURI = ns;
    return el;
  }
  createTextNode(data) { return new FakeText(data, this); }
  createComment(data) { return new FakeComment(data, this); }
  createDocumentFragment() { return new FakeNode(11, "#document-fragment", this); }
  getElementById(id) {
    const walk = (node) => {
      if (node.nodeType === 1 && node.getAttribute("id") === id) return node;
      for (const child of node.childNodes) {
        const found = walk(child);
        if (found) return found;
      }
      return null;
    };
    return walk(this.documentElement);
  }
  hasFocus() { return true; }
  querySelector() { return null; }
  querySelectorAll() { return []; }
}

const document = new FakeDocument();
const window = {
  document,
  navigator: { userAgent: "node-fake-dom" },
  HTMLElement: FakeElement,
  Element: FakeElement,
  Node: FakeNode,
  Text: FakeText,
  Comment: FakeComment,
  DocumentFragment: FakeNode,
  SVGElement: FakeElement,
  HTMLIFrameElement: class extends FakeElement {},
  HTMLInputElement: class extends FakeElement {},
  HTMLTextAreaElement: class extends FakeElement {},
  HTMLSelectElement: class extends FakeElement {},
  HTMLButtonElement: class extends FakeElement {},
  HTMLAnchorElement: class extends FakeElement {},
  HTMLImageElement: class extends FakeElement {},
  HTMLOptionElement: class extends FakeElement {},
  HTMLDivElement: class extends FakeElement {},
  HTMLSpanElement: class extends FakeElement {},
  getComputedStyle: () => ({ getPropertyValue: () => "" }),
  requestAnimationFrame: (cb) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  setTimeout,
  clearTimeout,
  setInterval: () => 1,
  clearInterval: () => {},
  queueMicrotask,
  MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
  addEventListener() {},
  removeEventListener() {},
  devicePixelRatio: 1,
  innerWidth: 1024,
  innerHeight: 768,
};
window.window = window;
window.self = window;
window.globalThis = window;
document.defaultView = window;
document.parentWindow = window;
document.hidden = false;
document.visibilityState = "visible";
globalThis.window = window;
globalThis.document = document;
globalThis.self = window;
globalThis.HTMLElement = FakeElement;
globalThis.Element = FakeElement;
globalThis.SVGElement = FakeElement;
globalThis.Node = FakeNode;
globalThis.Comment = FakeComment;
globalThis.DocumentFragment = FakeNode;
globalThis.MutationObserver = window.MutationObserver;
globalThis.getComputedStyle = window.getComputedStyle;
globalThis.requestAnimationFrame = window.requestAnimationFrame;
if (!globalThis.navigator) globalThis.navigator = window.navigator;

// ------------------------------------------------------------- bridge stub
const ok = (data) => ({ ok: true, data });
const err = (code, message, details) => ({ ok: false, error: { code, message, details } });
let invokeImpl = async () => ok({ supported: true, rows: [], startsWithBoundary: true });
const invokeCalls = [];
window.piDesktop = {
  invoke: async (channel, arg) => {
    invokeCalls.push({ channel, arg });
    return invokeImpl(channel, arg);
  },
  on: () => () => undefined,
  channels: {},
};
mockTimersClear();

function mockTimersClear() {}
void err;

// ------------------------------------------------------------------- setup
const React = await import("react");
const { createRoot } = await import("react-dom/client");
const { useSessionTiming } = await import(
  "../src/features/chat/context-usage/useSessionTiming.ts"
);

const at = (s) => new Date(Date.UTC(2026, 9, 1) + s * 1000).toISOString();
const usage = (totalTokens, operationId) => ({
  inputTokens: totalTokens,
  outputTokens: 0,
  totalTokens,
  ...(operationId ? { operationId } : {}),
});
const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(probe, label) {
  const deadline = Date.now() + 4_000;
  while (!probe()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${label}`);
    await tick(10);
  }
}
function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function mount(props) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const state = { view: undefined };
  function Probe(current) {
    state.view = useSessionTiming(current);
    return React.createElement("div", null, "probe");
  }
  const root = createRoot(host);
  const render = (next) => root.render(React.createElement(Probe, next));
  render(props);
  return { state, root, render, unmount: () => root.unmount() };
}

const baseProps = (overrides = {}) => ({
  enabled: true,
  session: { createdAt: at(0), updatedAt: at(60) },
  sessionId: "s-hook",
  messages: [],
  history: { messageStart: 3, hasMoreBefore: true },
  isRunning: false,
  ...overrides,
});
const statsCalls = () => invokeCalls.filter((c) => c.channel === "pi-desktop/session/statistics");
const pageCalls = () => invokeCalls.filter((c) => c.channel === "pi-desktop/session/get");

function reset(invoke) {
  invokeCalls.length = 0;
  invokeImpl = invoke;
}

// ------------------------------------------------------------------- tests
test("hook closed (inspector shut) reads nothing", async () => {
  reset(async () => ok({ supported: true, rows: [], startsWithBoundary: true }));
  const { state, unmount } = mount(baseProps({ enabled: false }));
  await tick(80);
  assert.equal(invokeCalls.length, 0);
  assert.equal(state.view.timing, undefined);
  unmount();
});

test("hook local supported: exactly one statistics request, zero legacy pages, hand-checked totals", async () => {
  const prefixRows = [
    { id: "u1", role: "user", createdAt: at(0) },
    { id: "a1", role: "assistant", createdAt: at(1), providerWaitMs: 100, modelStreamDurationMs: 2_000, usage: usage(1_000, "op-hook"), throughput: { tokens: 2_000, durationMs: 10_000, samples: 1, basis: "request" } },
    { id: "t1", role: "tool", createdAt: at(3), toolStatus: "success", toolCompletedAt: at(6), toolDurationMs: 3_000 },
  ];
  reset(async (channel) => {
    if (channel === "pi-desktop/session/statistics") {
      return ok({ supported: true, rows: prefixRows, startsWithBoundary: true });
    }
    throw new Error(`unexpected legacy page read on ${channel}`);
  });
  const live = [
    // Live replay of op-hook under the live window's own row: usage unions once.
    { id: "a-live", role: "assistant", content: "", createdAt: at(10), usage: usage(1_000, "op-hook") },
  ];
  const { state, unmount } = mount(baseProps({ messages: live }));
  await until(() => state.view?.historyStatus === "ready", "statistics ready");
  assert.equal(statsCalls().length, 1);
  assert.deepEqual(statsCalls()[0].arg, { id: "s-hook", messageBefore: 3 });
  assert.equal(pageCalls().length, 0);
  // Hand-computed: provider wait 100 (prefix only); model span 2000 (prefix
  // a1) and the live row carries no duration; tool 3000; usage op-hook once.
  assert.equal(state.view.breakdown.networkRequestMs, 100);
  assert.equal(state.view.breakdown.modelResponseMs, 2_000);
  assert.equal(state.view.breakdown.toolCallMs, 3_000);
  assert.deepEqual(state.view.throughput, { tokens: 2_000, durationMs: 10_000, samples: 1, basis: "request" });
  assert.equal(state.view.usage.totalTokens, 1_000);
  assert.equal(state.view.usageComplete, true);
  unmount();
});

test("hook session switch: delayed old result is neither committed nor cached", async () => {
  const firstA = deferred();
  let aCalls = 0;
  reset(async (channel, arg) => {
    if (channel === "pi-desktop/session/statistics" && arg.id === "s-a") {
      aCalls += 1;
      if (aCalls === 1) return firstA.promise;
      return ok({
        supported: true,
        rows: [{ id: "aa", role: "assistant", createdAt: at(1), providerWaitMs: 41 }],
        startsWithBoundary: true,
      });
    }
    if (channel === "pi-desktop/session/statistics" && arg.id === "s-b") {
      return ok({
        supported: true,
        rows: [{ id: "bb", role: "assistant", createdAt: at(1), providerWaitMs: 7 }],
        startsWithBoundary: true,
      });
    }
    throw new Error(`unexpected call ${channel} ${JSON.stringify(arg)}`);
  });
  const propsA = baseProps({ sessionId: "s-a" });
  const propsB = baseProps({ sessionId: "s-b" });
  const { state, render, unmount } = mount(propsA);
  await until(() => aCalls === 1, "first A request in flight");
  // Switch away before A answers.
  render(propsB);
  await until(() => state.view?.historyStatus === "ready", "B ready");
  assert.equal(state.view.breakdown.networkRequestMs, 7);
  // A's delayed answer arrives now: it must not commit over B…
  firstA.resolve(ok({
    supported: true,
    rows: [{ id: "aa", role: "assistant", createdAt: at(1), providerWaitMs: 41 }],
    startsWithBoundary: true,
  }));
  await tick(80);
  assert.equal(state.view.breakdown.networkRequestMs, 7);
  assert.equal(pageCalls().length, 0);
  // …nor populate A's cache: switching back issues a fresh request.
  render(propsA);
  await until(() => state.view?.historyStatus === "ready" && state.view.breakdown?.networkRequestMs === 41, "A ready after re-request");
  assert.equal(aCalls, 2);
  unmount();
});

test("hook unmount aborts: a late answer starts no legacy paging and caches nothing", async () => {
  const gate = deferred();
  let stats = 0;
  reset(async (channel) => {
    if (channel === "pi-desktop/session/statistics") {
      stats += 1;
      if (stats === 1) return gate.promise;
      return ok({
        supported: true,
        rows: [{ id: "aa", role: "assistant", createdAt: at(1), providerWaitMs: 9 }],
        startsWithBoundary: true,
      });
    }
    throw new Error("legacy paging must not start after abort");
  });
  const props = baseProps({ sessionId: "s-abort" });
  const first = mount(props);
  await until(() => stats === 1, "request in flight");
  first.unmount();
  gate.resolve(ok({
    supported: true,
    rows: [{ id: "aa", role: "assistant", createdAt: at(1), providerWaitMs: 9 }],
    startsWithBoundary: true,
  }));
  await tick(80);
  assert.equal(pageCalls().length, 0);
  assert.equal(stats, 1);
  // Remount: nothing was cached from the aborted attempt.
  const second = mount(props);
  await until(() => second.state.view?.historyStatus === "ready", "remount ready");
  assert.equal(stats, 2);
  assert.equal(second.state.view.breakdown.networkRequestMs, 9);
  second.unmount();
});

test("hook real bridge error stays visible; numeric -32601 details do not convert to fallback", async () => {
  reset(async () => err(-32601, "method not found", { errorCode: "NOT_FOUND" }));
  const { state, unmount } = mount(baseProps({ sessionId: "s-err" }));
  await until(() => state.view?.historyStatus === "error", "error visible");
  assert.equal(pageCalls().length, 0);
  assert.equal(state.view.usageComplete, false);
  unmount();
});

test("hook explicit unsupported envelope is the only fallback trigger", async () => {
  reset(async (channel) => {
    if (channel === "pi-desktop/session/statistics") return ok({ supported: false });
    if (channel === "pi-desktop/session/get") {
      return ok({
        session: {
          messages: [{ id: "pa", role: "assistant", content: "", createdAt: at(1), modelStreamDurationMs: 333 }],
          messageStart: 0,
          hasMoreBefore: false,
        },
      });
    }
    throw new Error(`unexpected ${channel}`);
  });
  const { state, unmount } = mount(baseProps({ sessionId: "s-legacy" }));
  await until(() => state.view?.historyStatus === "ready", "legacy ready");
  assert.equal(statsCalls().length, 1);
  assert.ok(pageCalls().length >= 1);
  assert.equal(state.view.breakdown.modelResponseMs, 333);
  assert.equal(state.view.usageComplete, true);
  unmount();
});

// ------------------------------------------------- active statistics model
test("hook single fold: retained older live row replaces prefix copy once; streaming appends re-fold without a new request", async () => {
  const prefixRows = [
    { id: "u1", role: "user", createdAt: at(0) },
    { id: "a-overlap", role: "assistant", createdAt: at(1), providerWaitMs: 10, modelStreamDurationMs: 100, usage: usage(1_000, "op-overlap") },
  ];
  reset(async (channel) => {
    if (channel === "pi-desktop/session/statistics") {
      return ok({ supported: true, rows: prefixRows, startsWithBoundary: true });
    }
    throw new Error(`unexpected legacy page read on ${channel}`);
  });
  const retainedLive = [
    // Same id as the prefix row, newer facts: live wins, counted once.
    { id: "a-overlap", role: "assistant", content: "", createdAt: at(1), providerWaitMs: 70, modelStreamDurationMs: 700, usage: usage(1_000, "op-overlap"), throughput: { tokens: 9, durationMs: 90, samples: 1, basis: "request" } },
    { id: "u-live", role: "user", content: "", createdAt: at(20) },
    { id: "a-live", role: "assistant", content: "", createdAt: at(21), providerWaitMs: 3, modelStreamDurationMs: 30, usage: usage(200, "op-live") },
  ];
  const props = baseProps({ sessionId: "s-fold", messages: retainedLive });
  const { state, render, unmount } = mount(props);
  await until(() => state.view?.historyStatus === "ready", "single fold ready");
  // Hand-computed: provider 70+3 (the prefix copy's 10 never adds), model
  // 700+30, usage op-overlap once + op-live, throughput only the live row,
  // latest turn is a-live's (u-live boundary survives the one sequence).
  assert.equal(state.view.breakdown.networkRequestMs, 73);
  assert.equal(state.view.breakdown.modelResponseMs, 730);
  assert.deepEqual(state.view.throughput, { tokens: 9, durationMs: 90, samples: 1, basis: "request" });
  assert.equal(state.view.usage.totalTokens, 1_200);
  assert.equal(state.view.latestTurnUsage.totalTokens, 200);
  assert.equal(statsCalls().length, 1);
  // A new live row folds into the active rows on the next render — no
  // second statistics request, and the updated figures stay hand-consistent.
  render(baseProps({
    sessionId: "s-fold",
    messages: [
      ...retainedLive,
      { id: "a3", role: "assistant", content: "", createdAt: at(22), providerWaitMs: 4, modelStreamDurationMs: 40, usage: usage(50, "op-3") },
    ],
  }));
  await until(() => state.view?.breakdown?.networkRequestMs === 77, "appended row folded");
  assert.equal(state.view.breakdown.modelResponseMs, 770);
  assert.equal(state.view.usage.totalTokens, 1_250);
  assert.equal(statsCalls().length, 1, "streaming must not re-issue statistics requests");
  assert.equal(pageCalls().length, 0);
  unmount();
});

test("hook forwards the window boundary token, never messages[0]; empty-string token is sent", async () => {
  reset(async (channel) => {
    if (channel === "pi-desktop/session/statistics") {
      return ok({ supported: true, rows: [], startsWithBoundary: true });
    }
    throw new Error(`unexpected ${channel}`);
  });
  const props = baseProps({
    sessionId: "s-token",
    messages: [{ id: "retained-old", role: "assistant", content: "", createdAt: at(0) }],
    history: { messageStart: 3, hasMoreBefore: true, statisticsBoundaryMessageId: "boundary-9" },
  });
  const first = mount(props);
  await until(() => first.state.view?.historyStatus === "ready", "token ready");
  assert.deepEqual(statsCalls()[0].arg, { id: "s-token", messageBefore: 3, boundaryMessageId: "boundary-9" });
  first.unmount();

  reset(async (channel) => {
    if (channel === "pi-desktop/session/statistics") {
      return ok({ supported: true, rows: [], startsWithBoundary: true });
    }
    throw new Error(`unexpected ${channel}`);
  });
  const second = mount(baseProps({
    sessionId: "s-token-empty",
    history: { messageStart: 2, hasMoreBefore: true, statisticsBoundaryMessageId: "" },
  }));
  await until(() => second.state.view?.historyStatus === "ready", "empty token ready");
  assert.deepEqual(statsCalls()[0].arg, { id: "s-token-empty", messageBefore: 2, boundaryMessageId: "" });
  second.unmount();
});

test("hook stale-boundary host error is visible and never falls back to paging", async () => {
  reset(async () => err(-32000, "boundaryMessageId does not match physical row 3", { errorCode: "STALE_BOUNDARY" }));
  const { state, unmount } = mount(baseProps({
    sessionId: "s-stale",
    history: { messageStart: 3, hasMoreBefore: true, statisticsBoundaryMessageId: "moved-row" },
  }));
  await until(() => state.view?.historyStatus === "error", "stale boundary error visible");
  assert.equal(pageCalls().length, 0);
  assert.equal(state.view.usageComplete, false);
  unmount();
});

test("hook close releases active statistics rows: reopening re-requests, nothing is cached cross-open", async () => {
  let hits = 0;
  reset(async (channel) => {
    if (channel === "pi-desktop/session/statistics") {
      hits += 1;
      return ok({
        supported: true,
        rows: [{ id: "aa", role: "assistant", createdAt: at(1), providerWaitMs: 12 }],
        startsWithBoundary: true,
      });
    }
    throw new Error(`unexpected ${channel}`);
  });
  const props = baseProps({ sessionId: "s-close" });
  const { state, render, unmount } = mount(props);
  await until(() => state.view?.historyStatus === "ready", "first open ready");
  assert.equal(hits, 1);
  render(baseProps({ sessionId: "s-close", enabled: false }));
  await tick(60);
  render(props);
  await until(() => state.view?.historyStatus === "ready" && hits === 2, "reopen re-requests statistics");
  assert.equal(state.view.breakdown.networkRequestMs, 12);
  assert.equal(pageCalls().length, 0);
  unmount();
});


// F1/F2 auditor fixes ------------------------------------------------------
test("hook timing contract reads the same single fold as breakdown (prefix included)", async () => {
  const prefixRows = [
    { id: "u1", role: "user", createdAt: at(0) },
    { id: "a1", role: "assistant", createdAt: at(1), providerWaitMs: 100, modelStreamDurationMs: 2_000, usage: usage(1_000, "op-timing") },
  ];
  reset(async (channel) => {
    if (channel === "pi-desktop/session/statistics") {
      return ok({ supported: true, rows: prefixRows, startsWithBoundary: true });
    }
    throw new Error(`unexpected legacy page read on ${channel}`);
  });
  const live = [
    { id: "a-live", role: "assistant", content: "", createdAt: at(10), modelStreamDurationMs: 500, usage: usage(10, "op-live-t") },
  ];
  const { state, unmount } = mount(baseProps({ sessionId: "s-timing-contract", messages: live }));
  await until(() => state.view?.historyStatus === "ready", "timing contract ready");
  // Hand-computed single fold: prefix model 2000 + live model 500 = 2500.
  // The timing contract must report the same figure as the breakdown —
  // never the live-only re-sum that omits the prefix.
  assert.equal(state.view.breakdown.modelResponseMs, 2_500);
  assert.equal(state.view.timing.modelResponseMs, 2_500);
  assert.equal(state.view.timing.hasModelResponse, true);
  assert.equal(state.view.timing.modelResponseMs, state.view.breakdown.modelResponseMs);
  assert.ok(state.view.timing.modelResponsePercent > 0);
  unmount();
});

for (const [label, history] of [
  ["rank/announce window", { messageStart: 3, hasMoreBefore: true, statisticsReadMode: "legacy" }],
  ["delegation window", { messageStart: 3, hasMoreBefore: true, statisticsReadMode: "legacy", scope: { kind: "delegation", id: "chain-1" } }],
]) {
  test(`hook ${label} (mode legacy): zero statistics requests, legacy paging only`, async () => {
    reset(async (channel) => {
      if (channel === "pi-desktop/session/statistics") {
        throw new Error("legacy-mode window must never issue statistics");
      }
      if (channel === "pi-desktop/session/get") {
        return ok({
          session: {
            messages: [{ id: "pa", role: "assistant", content: "", createdAt: at(1), modelStreamDurationMs: 333 }],
            messageStart: 0,
            hasMoreBefore: false,
          },
        });
      }
      throw new Error(`unexpected ${channel}`);
    });
    const { state, unmount } = mount(baseProps({ sessionId: `s-fence-${label}`, history }));
    await until(() => state.view?.historyStatus === "ready", `${label} legacy ready`);
    assert.equal(statsCalls().length, 0);
    assert.ok(pageCalls().length >= 1);
    assert.equal(state.view.breakdown.modelResponseMs, 333);
    assert.equal(state.view.timing.modelResponseMs, 333);
    assert.equal(state.view.usageComplete, true);
    unmount();
  });
}

test("hook physical mode with token still uses statistics (fence does not block the supported path)", async () => {
  reset(async (channel) => {
    if (channel === "pi-desktop/session/statistics") {
      return ok({
        supported: true,
        rows: [{ id: "aa", role: "assistant", createdAt: at(1), providerWaitMs: 17, modelStreamDurationMs: 170 }],
        startsWithBoundary: true,
      });
    }
    throw new Error(`unexpected ${channel}`);
  });
  const { state, unmount } = mount(baseProps({
    sessionId: "s-physical-mode",
    history: { messageStart: 3, hasMoreBefore: true, statisticsReadMode: "physical", statisticsBoundaryMessageId: "edge-1" },
  }));
  await until(() => state.view?.historyStatus === "ready", "physical mode ready");
  assert.equal(statsCalls().length, 1);
  assert.equal(statsCalls()[0].arg.boundaryMessageId, "edge-1");
  assert.equal(state.view.timing.modelResponseMs, 170);
  assert.equal(pageCalls().length, 0);
  unmount();
});
