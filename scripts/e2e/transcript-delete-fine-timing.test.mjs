// Executable tests for the two-duration delete fine-timing probe
// (scripts/e2e/transcript-delete-fine-timing.mjs). Pure stamp arithmetic
// plus vm-executed install/collect scripts against a minimal fake page
// proving: hidden mount does not count, `.is-open` logical open does, the
// row disappearance stamps, and collect removes the probe. The measured
// path is the heavy sample's single trigger + single confirm (no cancel).
// Run: node --test scripts/e2e/transcript-delete-fine-timing.test.mjs
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";

import {
  collectFineTiming,
  FINE_TIMING_KEY,
  fineTimingCollectScript,
  fineTimingInstallScript,
  summarizeFineTiming,
} from "./transcript-delete-fine-timing.mjs";

test("exact durations: 12ms to logical open and 45ms row-gone, exactly two fields", () => {
  assert.deepEqual(
    summarizeFineTiming({ triggerAt: 1010, openAt: 1022, confirmAt: 3000, rowGoneAt: 3045 }),
    { triggerClickToMenuOpenMs: 12, confirmClickToRowDomGoneMs: 45 },
  );
  assert.deepEqual(summarizeFineTiming({}), {
    triggerClickToMenuOpenMs: null,
    confirmClickToRowDomGoneMs: null,
  });
  assert.equal(
    summarizeFineTiming({ triggerAt: 1000, openAt: 900 }).triggerClickToMenuOpenMs,
    null,
    "open stamped before the click never pairs (no clamping)",
  );
});

test("collect via stub driver: stamps map through; failure yields nulls without throwing", async () => {
  const ok = await collectFineTiming({
    async evaluate() {
      return { present: true, triggerAt: 10, openAt: 22, confirmAt: 100, rowGoneAt: 145 };
    },
  });
  assert.deepEqual(ok, { triggerClickToMenuOpenMs: 12, confirmClickToRowDomGoneMs: 45 });
  const failed = await collectFineTiming({
    async evaluate() { throw new Error("cdp boom"); },
  });
  assert.deepEqual(failed, { triggerClickToMenuOpenMs: null, confirmClickToRowDomGoneMs: null });
});

// --- Minimal fake page for vm-executed install/collect scripts -------------
class El {
  constructor(classes = [], parent = null, attrs = {}) {
    this.classes = new Set(classes); this.parent = parent; this.attrs = attrs;
    this.children = []; this.isConnected = true;
    if (parent) parent.children.push(this);
  }
  getAttribute(name) { return this.attrs[name] ?? null; }
  closest(sel) {
    let n = this;
    while (n) { if (n.classes.has(sel.slice(1))) return n; n = n.parent; }
    return null;
  }
}
function fakePage() {
  let now = 1000, cb = null, listener = null, disconnected = false;
  const body = new El();
  const row = new El([], body, { "data-message-id": "del-g-u-mid" });
  const trigger = new El([], new El(["message-delete-menu-anchor"], row));
  const confirm = new El(["message-delete-confirm-submit"], body);
  const walk = (el, out = []) => {
    out.push(el);
    for (const c of el.children) walk(c, out);
    return out;
  };
  const document = {
    body,
    documentElement: body,
    addEventListener: (_t, fn) => { listener = fn; },
    removeEventListener: (_t, fn) => { if (listener === fn) listener = null; },
    querySelector: (sel) => {
      if (sel.includes("is-open")) {
        return walk(body).find((e) => e.isConnected
          && e.classes.has("message-delete-menu-popover") && e.classes.has("is-open")) ?? null;
      }
      const id = sel.match(/\[data-message-id="([^"]+)"\]/)?.[1];
      return walk(body).find((e) => e.isConnected && e.getAttribute("data-message-id") === id) ?? null;
    },
  };
  class MutationObserver {
    constructor(fn) { cb = fn; }
    observe() {}
    disconnect() { disconnected = true; cb = null; }
  }
  const sandbox = { console, Element: El, MutationObserver, document, performance: { now: () => now } };
  sandbox.window = sandbox;
  vm.createContext(sandbox);
  return {
    sandbox,
    run: (script) => vm.runInContext(script, sandbox),
    setNow: (v) => { now = v; },
    mutate: () => cb?.(),
    click: (el, trusted = true) => listener?.({ target: el, isTrusted: trusted }),
    mountMenu: () => new El(["message-delete-menu-popover"], body),
    trigger, confirm, row,
    cleaned: () => disconnected && !listener && !sandbox[FINE_TIMING_KEY],
  };
}

test("in-page: hidden mount stamps nothing; is-open stamps logical open; row-gone stamps; collect cleans up", () => {
  const page = fakePage();
  page.run(fineTimingInstallScript("del-g-u-mid"));
  const stamps = () => page.sandbox[FINE_TIMING_KEY].stamps;

  page.setNow(1005);
  page.click(page.trigger, false); // untrusted: never an origin
  assert.equal(stamps().triggerAt, null);
  page.setNow(1010);
  page.click(page.trigger, true);

  page.setNow(1015);
  const menu = page.mountMenu(); // hidden first mount, no is-open yet
  page.mutate();
  assert.equal(stamps().openAt, null, "hidden mount must not stamp open");

  page.setNow(1022);
  menu.classes.add("is-open"); // AnchoredMenu rAF positioning applies open
  page.mutate();
  assert.equal(stamps().openAt, 1022);

  page.setNow(3000);
  page.click(page.confirm, true);
  page.row.isConnected = false;
  page.setNow(3045);
  page.mutate();
  assert.equal(stamps().rowGoneAt, 3045);

  const collected = page.run(fineTimingCollectScript());
  assert.equal(collected.present, true);
  assert.deepEqual(summarizeFineTiming(collected), {
    triggerClickToMenuOpenMs: 12,
    confirmClickToRowDomGoneMs: 45,
  });
  assert.equal(page.cleaned(), true, "observer disconnected, listener removed, key deleted");
});

test("in-page: collect after an abandoned (late-landing) install still removes the probe", () => {
  const page = fakePage();
  page.run(fineTimingInstallScript("del-g-u-mid"));
  const collected = page.run(fineTimingCollectScript());
  assert.equal(collected.present, true);
  assert.equal(page.cleaned(), true);
});
