/**
 * The host is the only owner of the live browser-page inventory. A tool page
 * that has no resource tab id is still a real page: it must be discoverable,
 * start muted before the first navigation, be viewable by its exact identity,
 * and disappear when its owner closes it.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/browser-cdp-stub-hook.mjs", import.meta.url).href);
const { BrowserHost } = await import("../electron/main/browser-host.ts");

const settled = () => new Promise(setImmediate);
function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function harness() {
  const roots = [], loads = [], panes = [], pageEvents = [], published = [], reveals = [];
  const createPane = (onState, _onOpenUrl, onAudio) => {
    let state = null;
    const wc = { isDestroyed: () => false };
    const pane = {
      visible: false, disposed: false, muteCalls: [], audioEvents: [],
      setWindow() {},
      setBounds() {},
      setVisible(value) { this.visible = value; },
      setAudioMuted(value) { this.muteCalls.push(value); },
      emitAudio(audible) { onAudio?.(audible); this.audioEvents.push(audible); },
      getState: () => state,
      getWebContents: () => (pane.disposed ? null : wc),
      invalidateNavigation() {},
      captureScreenshot: (run) => run(wc),
      navigateAndWait(target) {
        const done = deferred();
        loads.push({ target, pane, finish() {
          state = { url: target, title: target, isLoading: false, canGoBack: false, canGoForward: false };
          onState(state); done.resolve(state);
        } });
        return done.promise;
      },
      dispose() { this.visible = false; this.disposed = true; },
    };
    panes.push(pane);
    return pane;
  };
  const host = new BrowserHost({
    createPane, isPluginLoaded: () => true,
    getFileRoots: (sessionId) => Promise.resolve([`/projects/${sessionId}`]),
    getScratchDir: () => null,
    onState: (state) => published.push(state),
    onPages: (snapshot) => pageEvents.push(snapshot),
    onRevealView: (sessionId, tabId) => reveals.push({ sessionId, tabId }),
  });
  host.setChromeSurface({
    pluginId: "pi.browser", viewId: "browser", visible: true,
    bounds: { x: 100, y: 20, width: 400, height: 600 },
  });
  host.setGuestHole("pi.browser", { x: 0, y: 30, width: 400, height: 570 });
  return { host, roots, loads, panes, pageEvents, published, reveals };
}

async function finishLoad(h) {
  await settled();
  h.loads.at(-1).finish();
  await settled();
}

test("a lazy null-tab tool page is listed with a stable identity and muted before its first navigation", async () => {
  const h = harness();
  const pending = h.host.navigate({ url: "http://fixture.invalid/background" }, "parent");
  const listed = h.host.listPages().pages;
  const firstRevision = h.host.listPages().revision;
  assert.equal(listed.length, 1, "a background page without a resource tab must be listed");
  const page = listed[0];
  assert.equal(page.sessionId, "parent");
  assert.equal(page.tabId, null, "the host keeps its real null-tab identity");
  assert.equal(typeof page.pageId, "string");
  assert.ok(page.pageId.length > 0, "the page has a stable opaque identity");
  assert.equal(page.createdBy, "tool");
  assert.equal(page.muted, true, "automatic pages are muted before navigation");
  assert.equal(h.panes[0].muteCalls[0], true, "mute reaches the guest before navigateAndWait");
  assert.equal(h.host.getContext().sessionId, undefined, "listing/navigating does not move the presentation");
  assert.deepEqual(h.reveals, [], "a background page never asks for reveal");
  assert.deepEqual(h.host.listPages().pages, listed, "the same page identity is stable across reads");
  assert.ok(h.pageEvents.length > 0, "inventory changes publish an initial snapshot");
  assert.equal(h.pageEvents.at(-1).pages.length, 1);
  assert.equal(typeof firstRevision, "number");
  assert.equal(h.host.listPages().revision, firstRevision,
    "an unchanged read keeps the same generation");
  assert.equal(h.pageEvents.at(-1).revision, firstRevision,
    "a published snapshot carries the host generation");
  await finishLoad(h);
  await pending;
  const loaded = h.host.listPages().pages[0];
  assert.ok(h.host.listPages().revision > firstRevision,
    "a real change advances the generation so a stale read cannot displace it");
  assert.equal(loaded.pageId, page.pageId);
  assert.equal(loaded.url, "http://fixture.invalid/background");
  assert.equal(h.pageEvents.at(-1).pages[0].url, "http://fixture.invalid/background");
});

test("read-only operations never create a listed page", async () => {
  const h = harness();
  await assert.rejects(h.host.snapshot("parent"), (error) => error?.code === "UNAVAILABLE");
  await assert.rejects(h.host.evaluate("1+1", "parent"), (error) => error?.code === "UNAVAILABLE");
  assert.equal(h.host.getStateForPlugin("parent"), null);
  assert.deepEqual(h.host.listPages().pages, []);
  assert.equal(h.panes.length, 0, "a failed read creates no page");
  assert.equal(h.loads.length, 0);
  assert.deepEqual(h.reveals, []);
});

test("explicit tabs stay unmuted, a user mute choice survives view, and close releases the exact page", async () => {
  const h = harness();
  h.host.setChromeSession("parent", "manual", "http://fixture.invalid/manual");
  await finishLoad(h);
  const manual = h.host.listPages().pages.find((page) => page.tabId === "manual");
  assert.equal(manual.muted, false, "manual browser tabs keep the existing audio default");
  assert.equal(h.panes[0].muteCalls.length, 0, "no mute call for an explicit tab");

  // A background page for a session without an explicit tab keeps its null-tab identity.
  const pending = h.host.navigate({ url: "http://fixture.invalid/tool" }, "other");
  await finishLoad(h);
  await pending;
  const tool = h.host.listPages().pages.find((page) => page.sessionId === "other");
  assert.equal(tool.tabId, null);
  assert.equal(tool.muted, true);
  h.host.setPageMuted(tool.pageId, false);
  assert.equal(h.panes.at(-1).muteCalls.at(-1), false);
  assert.equal(h.host.listPages().pages.find((page) => page.pageId === tool.pageId).muted, false);

  h.host.viewPage(tool.pageId);
  assert.equal(h.host.getState().url, "http://fixture.invalid/tool", "View attaches the exact existing page");
  assert.equal(h.panes.length, 2, "View never recreates a page");
  assert.equal(h.host.getContext().sessionId, "other");
  assert.deepEqual(h.reveals, []);
  h.host.setGuestVisible("pi.browser", false);
  h.host.setGuestVisible("pi.browser", true);
  assert.equal(h.host.listPages().pages.find((page) => page.pageId === tool.pageId).muted, false,
    "reveal/hide does not undo the user's choice");

  paneAudio(h, tool);
  assert.equal(h.host.listPages().pages.find((page) => page.pageId === tool.pageId).audioPlaying, true);
  h.panes.at(-1).audioEvents.length = 0;

  h.host.viewPage(manual.pageId);
  assert.equal(h.host.getState().url, "http://fixture.invalid/manual");
  h.host.closePage(tool.pageId);
  assert.deepEqual(h.host.listPages().pages.map((page) => page.pageId), [manual.pageId]);
  assert.equal(h.panes.at(-1).disposed, true);
  assert.equal(h.pageEvents.at(-1).pages.length, 1);
  h.host.closeSession("other");
  h.host.closeSession("parent");
  assert.deepEqual(h.host.listPages().pages, []);
  assert.ok(h.panes.every((pane) => pane.disposed));
});

function paneAudio(h, page) {
  const index = h.host.listPages().pages.findIndex((entry) => entry.pageId === page.pageId);
  h.panes[index].emitAudio(true);
}

test("viewing or closing an unknown page fails clearly without creating a page", () => {
  const h = harness();
  assert.throws(() => h.host.viewPage(JSON.stringify(["gone", null])), (error) => error?.code === "UNAVAILABLE");
  assert.throws(() => h.host.setPageMuted(JSON.stringify(["gone", null]), true), (error) => error?.code === "UNAVAILABLE");
  assert.equal(h.host.closePage(JSON.stringify(["gone", null])), false);
  assert.equal(h.panes.length, 0);
  assert.deepEqual(h.host.listPages().pages, []);
});

test("session close and host disposal clear the published inventory", async () => {
  const h = harness();
  h.host.setChromeSession("a", "tab-a", "http://fixture.invalid/a");
  await finishLoad(h);
  const pending = h.host.navigate({ url: "http://fixture.invalid/bg" }, "b");
  await finishLoad(h);
  await pending;
  assert.equal(h.host.listPages().pages.length, 2);
  h.host.closeSession("a");
  assert.deepEqual(h.host.listPages().pages.map((page) => page.sessionId), ["b"]);
  assert.equal(h.pageEvents.at(-1).pages.length, 1);
  h.host.disposeGuest();
  assert.deepEqual(h.host.listPages().pages, []);
  assert.deepEqual(h.pageEvents.at(-1).pages, []);
  assert.ok(h.panes.every((pane) => pane.disposed));
});
