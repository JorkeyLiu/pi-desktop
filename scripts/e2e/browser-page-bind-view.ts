/**
 * Production binding path for a user View of a live browser page.
 *
 * The renderer never calls a dedicated "view page" IPC: it opens a plugin view
 * carrying the host `pageId`, and the registered `pluginViewOpen` handler binds
 * that exact page. This probe drives that real registration in Electron against
 * a real `BrowserHost`, so the null-tab page a tool created is proven to be
 * attached — same guest, no new pane, no navigation — instead of recreated.
 */
import assert from "node:assert/strict";
import { once } from "node:events";
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app, BrowserWindow } from "electron";
import { BrowserHost, BROWSER_PLUGIN_ID, BROWSER_VIEW_ID } from "../../apps/desktop/electron/main/browser-host";
import { BrowserPane } from "../../apps/desktop/electron/main/browser-view";
import { registerPluginUiIpc } from "../../apps/desktop/electron/main/ipc/plugin-ui-ipc";
import { IPC } from "@pi-desktop/shared";

const artifactDir = process.env.BROWSER_PAGE_BIND_ARTIFACT_DIR;
if (!artifactDir) throw new Error("BROWSER_PAGE_BIND_ARTIFACT_DIR is required");
app.setPath("userData", join(artifactDir, "profile"));
const stage = (value: string) => appendFileSync(join(artifactDir, "progress.log"), `${value}\n`);

const toolPage = `<!doctype html><html><head><title>Tool page</title></head>
  <body><h1>Tool page</h1><audio autoplay loop src="/tone.wav"></audio></body></html>`;
const decoyPage = `<!doctype html><html><head><title>Decoy</title></head><body><h1>Decoy</h1></body></html>`;

function toneWav(): Buffer {
  const sampleRate = 8_000;
  const samples = sampleRate / 2;
  const pcm = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    pcm.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 8_000), i * 2);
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

async function probe() {
  stage("app-ready");
  const server = createServer((request, response) => {
    if (request.url === "/tone.wav") {
      response.setHeader("Content-Type", "audio/wav");
      response.end(tone);
      return;
    }
    response.setHeader("Content-Type", "text/html; charset=utf-8");
    response.end(request.url === "/decoy" ? decoyPage : toolPage);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert(address && typeof address !== "string");
  const base = `http://127.0.0.1:${address.port}`;

  // Hidden window: a routine probe must not cover the desktop or take focus.
  const window = new BrowserWindow({ width: 1100, height: 750, show: false });
  const panes: BrowserPane[] = [];
  const handlers = new Map<string, (...args: any[]) => Promise<any>>();
  const opened: Array<Record<string, unknown>> = [];
  const pluginDir = mkdtempSync(join(tmpdir(), "pi-browser-view-"));
  writeFileSync(join(pluginDir, "view.html"), "<!doctype html><title>browser view</title>");

  const host = new BrowserHost({
    createPane: (onState, onOpenUrl, onAudio) => {
      const pane = new BrowserPane(onState, onOpenUrl, onAudio);
      panes.push(pane);
      return pane;
    },
    isPluginLoaded: () => true,
    getFileRoots: async () => [],
    onState: () => {},
    onRevealView: () => {},
  });
  const checks: Record<string, unknown> = {};
  try {
    await window.loadURL(`data:text/html,${encodeURIComponent("<!doctype html><title>shell</title>")}`);
    host.setWindow(window);
    host.setChromeSurface({
      pluginId: BROWSER_PLUGIN_ID,
      viewId: BROWSER_VIEW_ID,
      visible: true,
      bounds: { x: 0, y: 0, width: 1000, height: 700 },
    });
    host.setGuestHole(BROWSER_PLUGIN_ID, { x: 0, y: 0, width: 1000, height: 700 });

    const loaded = {
      path: pluginDir,
      permissions: new Set(["ui.view"]),
      manifest: {
        id: BROWSER_PLUGIN_ID,
        name: "Browser",
        contributes: { views: [{ id: BROWSER_VIEW_ID, entry: "view.html", title: "Browser" }] },
      },
    };
    registerPluginUiIpc({
      registrar: {
        handle: (channel: string, fn: (...args: any[]) => Promise<any>) => {
          handlers.set(channel, fn);
        },
      } as never,
      plugins: { getLoaded: (id: string) => (id === BROWSER_PLUGIN_ID ? loaded : undefined) } as never,
      browserHost: host,
      pluginViews: { open: (payload: Record<string, unknown>) => { opened.push(payload); } } as never,
      pluginPanels: {} as never,
      pluginActiveInProject: () => true,
      currentWorkspacePath: () => "/fixture/project",
      getUpdaterLocale: () => "en",
      getPluginPanelTheme: () => "dark" as never,
    });

    const open = handlers.get(IPC.invoke.pluginViewOpen);
    const close = handlers.get(IPC.invoke.pluginViewClose);
    assert(open, "pluginViewOpen is registered by the production registration");
    assert(close, "pluginViewClose is registered by the production registration");

    // A tool page created without a resource tab, plus a different foreground.
    host.setChromeSession("bg-other", "other");
    await host.navigate({ url: `${base}/decoy` }, "bg-other");
    const pending = host.navigate({ url: `${base}/tool` }, "bg-tool");
    const born = host.listPages().pages.find((page) => page.sessionId === "bg-tool");
    assert(born, "the tool page is live before its document commits");
    assert.equal(born.tabId, null, "it keeps the real null-tab identity");
    await pending;
    const page = host.listPages().pages.find((entry) => entry.pageId === born.pageId);
    assert(page, "the page stays live after navigation");
    assert.equal(page.url, `${base}/tool`);
    assert.equal(host.getContext().sessionId, "bg-other", "creating the page did not move the presentation");

    const pages = (host as unknown as {
      pages: Map<string, { pane: { getWebContents: () => { id: number } | null } }>;
    }).pages;
    const boundPane = pages.get(page.pageId)?.pane;
    assert(boundPane, "the live page owns its pane");
    const guestId = boundPane.getWebContents()?.id;
    assert(guestId, "the guest web contents exists");
    const paneCount = panes.length;

    await open({
      pluginId: BROWSER_PLUGIN_ID,
      viewId: BROWSER_VIEW_ID,
      sessionId: "bg-other",
      // A decoy location proves the binding is the page id, not a navigation.
      location: `${base}/decoy`,
      tabId: "other",
      pageId: page.pageId,
    });

    assert.equal(panes.length, paneCount, "the handler binds the existing page instead of creating one");
    assert.equal(
      pages.get(page.pageId)?.pane.getWebContents()?.id,
      guestId,
      "the same guest web contents is attached",
    );
    const context = host.getContext();
    assert.equal(context.sessionId, "bg-tool", "View attaches the owning conversation's page");
    assert.equal(context.tabId, undefined, "the null-tab page keeps no invented tab id");
    assert.equal(host.getState()?.url, `${base}/tool`, "the exact page is shown, never a blank or decoy page");
    assert.equal(await host.evaluate("document.title", "bg-tool"), "Tool page");
    checks.reusedGuest = true;

    assert.equal(opened.length, 1, "the browser view surface opens for that page");
    assert.equal(opened[0].pluginId, BROWSER_PLUGIN_ID);
    assert.equal(opened[0].viewId, BROWSER_VIEW_ID);
    assert.equal(opened[0].htmlPath, join(pluginDir, "view.html"), "the contributed entry is used");
    checks.viewOpened = true;

    // Closing by the same explicit identity releases exactly that page.
    const closed = await close({ pluginId: BROWSER_PLUGIN_ID, viewId: BROWSER_VIEW_ID, pageId: page.pageId });
    assert.deepEqual(closed, { ok: true }, "pluginViewClose reports the release");
    assert.equal(host.listPages().pages.some((entry) => entry.pageId === page.pageId), false,
      "the page leaves the inventory");
    assert.equal(boundPane.getWebContents(), null, "the guest is disposed");
    assert.equal(panes.length, paneCount, "no replacement pane was created");
    checks.closedExactPage = true;

    // A stale renderer request for the disposed identity fails clearly.
    await assert.rejects(
      open({
        pluginId: BROWSER_PLUGIN_ID,
        viewId: BROWSER_VIEW_ID,
        sessionId: "bg-tool",
        tabId: "tool",
        pageId: page.pageId,
      }),
      (error: unknown) => (error as { code?: string })?.code === "UNAVAILABLE",
      "a gone page id is rejected instead of recreated",
    );
    assert.equal(panes.length, paneCount, "the rejected request creates no page");
    checks.goneRejected = true;

    const report = { electron: process.versions.electron, chrome: process.versions.chrome, checks };
    writeFileSync(join(artifactDir, "results.json"), JSON.stringify(report, null, 2));
    console.log(`BROWSER_PAGE_BIND ${JSON.stringify({ ok: true, ...report })}`);
  } finally {
    host.dispose();
    if (!window.isDestroyed()) window.destroy();
    server.close();
  }
}

app.whenReady().then(probe).then(
  () => app.exit(0),
  (error: unknown) => {
    stage(String(error));
    console.error(error);
    app.exit(1);
  },
);
