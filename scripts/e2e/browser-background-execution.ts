import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";
import { BrowserHost } from "../../apps/desktop/electron/main/browser-host";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";

const artifactDir = process.env.BROWSER_BACKGROUND_ARTIFACT_DIR;
if (!artifactDir) throw new Error("BROWSER_BACKGROUND_ARTIFACT_DIR is required");
app.setPath("userData", join(artifactDir, "profile"));
const stage = (value: string) => appendFileSync(join(artifactDir, "progress.log"), `${value}\n`);
async function pollValue(read: () => Promise<unknown>, want: unknown, label: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const got = await read();
    if (got === want) return;
    if (Date.now() >= deadline) assert.equal(got, want, `${label} did not converge`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const pageA = (marker: string) => `<!doctype html><html><head><title>Session A</title></head>
  <body><h1>${marker}</h1>
  <button id="go" onclick="document.title='A-clicked'">Tap me</button>
  <input id="name" aria-label="Name">
  <a id="next" href="/a-next">Next page</a>
  </body></html>`;
const pageB = `<!doctype html><html><head><title>Session B</title></head>
  <body><h1>Session B</h1><p>foreground</p></body></html>`;
const silentPage = `<!doctype html><html><head><title>Silent tool</title></head>
  <body><h1>Silent tool</h1><p>no audio</p></body></html>`;
/** Local loopback audio fixture: a real guest only starts muted by default. */
const audioPage = `<!doctype html><html><head><title>Tool audio</title></head>
  <body><h1>Tool audio</h1><audio id="tone" src="/tone.wav" autoplay loop></audio>
  </body></html>`;

/** 16-bit mono WAV so the guest produces genuine audio activity on loopback. */
function toneWav(): Buffer {
  const sampleRate = 8_000;
  const samples = sampleRate / 2;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const value = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8_000);
    pcm.writeInt16LE(value, i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}
const tone = toneWav();

async function probe(artifactDir: string) {
  stage("app-ready");
  const server = createServer((request, response) => {
    if (request.url === "/tone.wav") {
      response.setHeader("Content-Type", "audio/wav");
      response.setHeader("Content-Length", String(tone.length));
      response.end(tone);
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    if (request.url === "/b") response.end(pageB);
    else if (request.url === "/a2") response.end(pageA("Session A2"));
    else if (request.url === "/audio") response.end(audioPage);
    else if (request.url === "/silent") response.end(silentPage);
    else response.end(pageA("Session A"));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;
  // Hidden on purpose: background execution is observed through the host and
  // webContents, not through a native window.
  const window = new BrowserWindow({ width: 1100, height: 750, show: false });
  const panes: BrowserPane[] = [];
  const revealed: Array<{ sessionId: string; tabId?: string }> = [];
  const host = new BrowserHost({
    createPane: (onState, onOpenUrl, onAudio) => {
      const pane = new BrowserPane(onState, onOpenUrl, onAudio);
      panes.push(pane);
      return pane;
    },
    isPluginLoaded: () => true,
    getFileRoots: async () => [],
    onState: () => {},
    onRevealView: (sessionId, tabId) => {
      revealed.push({ sessionId, tabId });
      host.setChromeSession(sessionId, tabId);
      host.setChromeSurface({
        pluginId: "pi.browser", viewId: "browser", visible: true,
        bounds: { x: 0, y: 0, width: 1000, height: 700 },
      });
    },
  });
  const checks: Record<string, unknown> = {};
  try {
    await window.loadURL(`data:text/html,${encodeURIComponent("<!doctype html><title>shell</title>")}`);
    stage("shell-loaded");
    host.setWindow(window);
    host.setChromeSurface({
      pluginId: "pi.browser", viewId: "browser", visible: true,
      bounds: { x: 0, y: 0, width: 1000, height: 700 },
    });
    host.setGuestHole("pi.browser", { x: 0, y: 0, width: 1000, height: 700 });

    // Two sessions with their own pages; B owns the visible foreground.
    host.setChromeSession("bg-a", "a");
    await host.navigate({ url: `${base}/a` }, "bg-a");
    // Control: clicking while the caller's page is visible mutates it.
    const controlSnap = await host.snapshot("bg-a");
    const controlBtn = controlSnap.tree.match(/-\s+(e\d+)\s+.*Tap me/)?.[1];
    assert(controlBtn, "control button uid parses from the snapshot tree");
    await host.click(controlBtn, "bg-a");
    assert.equal(await host.evaluate("document.title", "bg-a"), "A-clicked", "visible click control");
    host.setChromeSession("bg-b", "b");
    await host.navigate({ url: `${base}/b` }, "bg-b");
    stage("guest-loaded");
    assert.equal(host.getContext().sessionId, "bg-b");

    // Caller A executes entirely in the background.
    const moved = await host.navigate({ url: `${base}/a2` }, "bg-a");
    assert.equal(moved?.url, `${base}/a2`);
    assert.equal(host.getContext().sessionId, "bg-b", "navigation must not move the presentation");
    // A hidden renderer may populate its accessibility tree a beat after commit; poll briefly.
    let snapshot = { tree: "", url: "", title: "" };
    for (let i = 0; i < 50; i++) {
      snapshot = await host.snapshot("bg-a");
      if (/Tap me/.test(snapshot.tree)) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.match(snapshot.tree, /Tap me/, "caller page exposes its controls");
    const button = snapshot.tree.match(/-\s+(e\d+)\s+.*Tap me/)?.[1];
    assert(button, "button uid parses from the snapshot tree");
    const field = snapshot.tree.match(/-\s+(e\d+)\s+.*Name/)?.[1];
    assert(field, "input uid parses from the snapshot tree");
    assert.equal(await host.evaluate("document.title", "bg-a"), "Session A");
    // A hidden click must produce a real DOM state change on the caller's page.
    await host.click(button, "bg-a");
    await pollValue(() => host.evaluate("document.title", "bg-a"), "A-clicked", "hidden button click");
    checks.backgroundClick = true;
    // Unknown uids fail before touching any page.
    await assert.rejects(host.click("e999", "bg-a"), (error: unknown) =>
      (error as { code?: string })?.code === "INVALID_ARGUMENT");
    checks.staleUid = true;
    await host.fill(field, "hello", "bg-a");
    assert.equal(await host.evaluate("document.getElementById('name').value", "bg-a"), "hello");
    const shot = await host.screenshot({ fullPage: true }, "bg-a");
    assert.equal(shot.mimeType, "image/jpeg");
    assert.ok(shot.data.length > 0, "background screenshot carries pixels");
    const messages = host.console(undefined, "bg-a");
    await host.cdpCommand("Page.enable", {}, "bg-a");
    assert.ok(Array.isArray(messages.messages), "console returns its message list");
    // Default link activation navigates the caller's hidden page.
    const resnap = await host.snapshot("bg-a");
    const link = resnap.tree.match(/-\s+(e\d+)\s+.*Next page/)?.[1];
    assert(link, "link uid parses from the snapshot tree");
    await host.click(link, "bg-a");
    await pollValue(() => host.evaluate("location.href", "bg-a"), `${base}/a-next`, "hidden link click");
    checks.backgroundLink = true;
    stage("background-executed");

    // The foreground session is untouched by every caller-side operation.
    assert.equal(await host.evaluate("document.title", "bg-b"), "Session B", "B is untouched");
    assert.equal(host.getState()?.url, `${base}/b`);
    assert.equal(host.getContext().sessionId, "bg-b");
    checks.revealRequests = revealed.length;
    assert.equal(revealed.length, 0, "execution must not request a reveal");
    checks.background = true;

    // Hidden work panel: execution still runs on the caller's page.
    host.setChromeSurface({
      pluginId: "pi.browser", viewId: "browser", visible: false,
      bounds: { x: 0, y: 0, width: 1000, height: 700 },
    });
    const hidden = await host.snapshot("bg-a");
    assert.match(hidden.tree, /Tap me/);
    assert.equal(revealed.length, 0, "hidden execution must not request a reveal");
    stage("hidden-executed");
    checks.hidden = true;

    // Explicit reveal restores the caller's session view.
    host.setChromeSurface({
      pluginId: "pi.browser", viewId: "browser", visible: true,
      bounds: { x: 0, y: 0, width: 1000, height: 700 },
    });
    await host.reveal("bg-a");
    assert.equal(host.getContext().sessionId, "bg-a");
    assert.equal(host.getState()?.url, `${base}/a-next`);
    stage("revealed");
    checks.reveal = true;

    // Live-page management: a tool page with no resource tab id is a real page.
    const revealCount = revealed.length;
    const toolTarget = `${base}/audio`;
    const toolLoad = host.navigate({ url: toolTarget }, "bg-tool");
    const birthplace = host.listPages().pages.find((page) => page.sessionId === "bg-tool");
    assert(birthplace, "a tool page without a resource tab id is discoverable before its document commits");
    assert.equal(birthplace.tabId, null, "the inventory keeps the real null-tab identity");
    assert.equal(birthplace.createdBy, "tool");
    assert.equal(birthplace.muted, true, "an automatic page starts muted");
    assert.equal(birthplace.audioPlaying, false);
    checks.pendingInventory = true;
    await toolLoad;
    const toolPageOf = () => host.listPages().pages.find((page) => page.sessionId === "bg-tool");
    const toolPage = toolPageOf();
    assert(toolPage, "the tool page stays listed after its navigation");
    assert.equal(toolPage.pageId, birthplace.pageId, "page identity is stable across navigation");
    assert.equal(toolPage.url, toolTarget);
    assert.equal(host.getContext().sessionId, "bg-a", "listing a tool page must not move the presentation");
    // Audio activity is reported where the platform supports it; the automatic
    // mute is unconditional and must survive any audio a tool page produces.
    let audible = false;
    for (let i = 0; i < 50; i++) {
      audible = Boolean(toolPageOf()?.audioPlaying);
      if (audible) break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(toolPageOf()?.muted, true, "audio activity never unmutes an automatic page");
    assert.equal(revealed.length, revealCount, "discovery must not request a reveal");
    checks.toolAudioPlaying = audible;

    // Mute is an explicit per-page choice targeting a stable identity only.
    await host.navigate({ url: `${base}/silent` }, "bg-tool-silent");
    const silentPageOf = () => host.listPages().pages.find((page) => page.sessionId === "bg-tool-silent");
    const silentPage = silentPageOf();
    assert(silentPage, "a second tool page is listed");
    assert.equal(silentPage.createdBy, "tool");
    assert.equal(silentPage.muted, true);
    assert.equal(host.setPageMuted(silentPage.pageId, false), true);
    assert.equal(host.setPageMuted(silentPage.pageId, false), false, "a no-op toggle reports no change");
    assert.equal(silentPageOf()?.muted, false, "unmuting an exact page takes effect");
    assert.equal(host.setPageMuted(silentPage.pageId, true), true);
    assert.equal(silentPageOf()?.muted, true, "the user's mute choice is retained");
    assert.throws(
      () => host.setPageMuted(JSON.stringify(["bg-missing", null]), true),
      (error: unknown) => (error as { code?: string })?.code === "UNAVAILABLE",
      "an unknown page id is rejected instead of creating a page",
    );
    checks.mute = true;

    // View attaches that exact page, including one born without a resource tab.
    const paneCount = panes.length;
    const viewed = host.viewPage(toolPage.pageId);
    assert.equal(panes.length, paneCount, "View attaches the existing page instead of creating one");
    assert.equal(host.getContext().sessionId, "bg-tool");
    assert.equal(host.getContext().tabId, undefined, "a null-tab page keeps no invented tab id");
    assert.equal(viewed?.url, toolTarget, "View shows the exact page, not a blank one");
    assert.equal(host.getState()?.url, toolTarget);
    assert.equal(revealed.length, revealCount, "View must not request a reveal");
    checks.view = true;

    // Close releases the page and its guest.
    assert.equal(host.closePage(toolPage.pageId), true);
    assert.equal(host.listPages().pages.some((page) => page.sessionId === "bg-tool"), false,
      "Close removes the page from the inventory");
    await assert.rejects(host.snapshot("bg-tool"), (error: unknown) =>
      (error as { code?: string })?.code === "UNAVAILABLE");
    assert.equal(host.getState(), null, "closing the viewed page releases the presentation");
    assert.equal(host.closePage(toolPage.pageId), false, "a stale page id reports nothing to close");
    checks.close = true;

    // Lifecycle: closing a session releases its background page.
    host.setChromeSession("bg-b", "b");
    host.closeTab("bg-b", "b");
    await assert.rejects(host.snapshot("bg-b"), (error: unknown) =>
      (error as { code?: string })?.code === "UNAVAILABLE");
    host.disposeGuest();
    assert.equal(host.getState(), null);
    assert.ok(panes.length > 0 && panes.every((pane) => pane.getWebContents() === null), "dispose releases every owned page");
    assert.equal(host.listPages().pages.length, 0, "disposal empties the inventory");
    stage("disposed");
    checks.lifecycle = true;

    const report = { electron: process.versions.electron, chrome: process.versions.chrome, checks };
    writeFileSync(join(artifactDir, "results.json"), JSON.stringify(report, null, 2));
    console.log(`BROWSER_BACKGROUND_EXECUTION ${JSON.stringify({ ok: true, ...report })}`);
  } finally {
    host.dispose();
    if (!window.isDestroyed()) window.destroy();
    server.close();
  }
}

app.whenReady().then(() => probe(artifactDir)).then(
  () => app.exit(0),
  (error: unknown) => { stage(String(error)); console.error(error); app.exit(1); },
);
