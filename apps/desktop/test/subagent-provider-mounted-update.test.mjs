/**
 * The mounted title/chain providers across live source revisions.
 *
 * Restores the provider-level half of the deleted shared-selection coverage
 * against the current contracts (the obsolete local Task-row selector is
 * gone; both providers now resolve the one canonical index over the full
 * messages snapshot):
 *
 * 1. A late named child row renames the running chain through the SAME
 *    mounted providers: agents move to the executed name, titles and chain
 *    keys keep their values and their map identities.
 * 2. An inert streamed append (plain root text, new array) keeps every
 *    provider map object identical — the reuse collapse the old selection
 *    test pinned at the array level, now at the published-map level.
 * 3. A retitled source (new array, replaced Task row) publishes the new
 *    title through the same mount while the recorded agent name stands, and
 *    no earlier captured map is mutated or served stale.
 *
 * Index-object sharing under registered inert revisions is already proven
 * in `subagent-index-source-reuse.test.mjs`; this file pins only the
 * mounted providers' published maps. Driven through a real Electron
 * renderer mount, like the metrics render-isolation test.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { repositoryRoot, resolveElectronBinary } from "../../../scripts/e2e/boot.mjs";

const root = repositoryRoot();
const { build } = createRequire(join(root, "packages/agent-runtime/package.json"))("esbuild");

const fixture = String.raw`
import React from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { SubagentTitleProvider, useSubagentTaskAgents, useSubagentTaskTitles } from "../../apps/desktop/src/lib/subagent-title-provider";
import { SubagentChainKeyProvider, useSubagentChainKeys } from "../../apps/desktop/src/lib/subagent-chain-provider";

const AT = "2026-10-18T00:00:00.000Z";
function taskCall(id, callId, { description, resume, delegationId, status = "completed" }) {
  return {
    id, role: "tool", content: "", createdAt: AT, toolName: "Task", toolCallId: callId,
    toolStatus: status === "running" ? "running" : "success",
    toolArgs: {
      agent: "worker-id", task: "Do the whole job and report back.",
      ...(description === undefined ? {} : { description }),
      ...(resume === undefined ? {} : { resume }),
    },
    toolResult: { details: { delegationId, status, startedAt: Date.parse(AT) } },
  };
}
const childRow = (id, parentCallId, agentName) => ({
  id, role: "assistant", content: "working", createdAt: AT, parentToolCallId: parentCallId, agentName,
});
const original = taskCall("t1", "call-1", { delegationId: "d1", description: "Fix the cache" });
const resume = taskCall("t2", "call-2", { delegationId: "d2", resume: "d1", status: "running" });
const lateChild = childRow("c2", "call-2", "Late Executed");
const rootText = { id: "bg1", role: "assistant", content: "background prose", createdAt: AT };
const retitled = taskCall("t1", "call-1", { delegationId: "d1", description: "Fix the other cache" });

const refIds = new WeakMap();
let refSeq = 0;
function refId(value) {
  if (!value || typeof value !== "object") return 0;
  let id = refIds.get(value);
  if (!id) { id = ++refSeq; refIds.set(value, id); }
  return id;
}
const captures = [];
function Probe() {
  captures.push({
    titles: useSubagentTaskTitles(),
    agents: useSubagentTaskAgents(),
    chainKeys: useSubagentChainKeys(),
  });
  return null;
}
function tree(messages) {
  return React.createElement(SubagentTitleProvider, { messages },
    React.createElement(SubagentChainKeyProvider, { messages },
      React.createElement(Probe, null)));
}
const plain = (map) => (map ? Object.fromEntries(map) : null);
function snapshot(label) {
  const held = captures[captures.length - 1];
  return {
    titles: plain(held.titles), agents: plain(held.agents), chainKeys: plain(held.chainKeys),
    refs: { titles: refId(held.titles), agents: refId(held.agents), chainKeys: refId(held.chainKeys) },
  };
}

const host = document.createElement("div");
document.body.append(host);
const rootNode = createRoot(host);
const render = (messages) => flushSync(() => rootNode.render(tree(messages)));

const steps = {};
const mountMessages = [original, resume];
render(mountMessages);
steps.mount = snapshot("mount");

const lateMessages = [...mountMessages, lateChild];
render(lateMessages);
steps.lateChild = snapshot("lateChild");

const inertMessages = [...lateMessages, rootText];
render(inertMessages);
steps.inert = snapshot("inert");

const retitledMessages = [retitled, ...inertMessages.slice(1)];
render(retitledMessages);
steps.retitled = snapshot("retitled");

// The first captured maps, read at the end: no in-place mutation, no stale
// identity served back after later revisions published new maps.
const first = captures[0];
steps.heldMount = {
  titles: plain(first.titles), agents: plain(first.agents), chainKeys: plain(first.chainKeys),
  refs: { titles: refId(first.titles), agents: refId(first.agents), chainKeys: refId(first.chainKeys) },
};

flushSync(() => rootNode.unmount());
host.remove();
window.subagentProviderMountedProbe = () => steps;
`;

const main = `
const { app, BrowserWindow } = require("electron");
const path = require("node:path");
app.setPath("userData", path.join(__dirname, "profile"));
app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, width: 1100, height: 900,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
  try {
    await win.loadFile(path.join(__dirname, "index.html"));
    console.log("PROVIDER_MOUNTED_PROBE " + JSON.stringify(await win.webContents.executeJavaScript("window.subagentProviderMountedProbe()")));
    app.exit(0);
  } catch (error) { console.error(error?.stack ?? error); app.exit(1); }
});
`;

test("the same mounted title and chain providers update on late identity and a retitled source", {
  skip: process.platform === "linux" && !process.env.DISPLAY ? "Electron requires a display" : false,
}, async () => {
  const temp = await mkdtemp(join(process.env.PI_SCRATCH_DIR ?? join(root, "apps/desktop"), ".subagent-provider-mounted-"));
  try {
    await build({
      stdin: { contents: fixture, resolveDir: join(root, "scripts/e2e"), loader: "tsx" },
      outfile: join(temp, "renderer.js"), bundle: true, platform: "browser", format: "esm", jsx: "automatic",
      define: { "process.env.NODE_ENV": '"development"' },
      loader: { ".woff": "empty", ".woff2": "empty", ".ttf": "empty", ".otf": "empty", ".css": "empty", ".svg": "empty" },
      alias: {
        "@pi-desktop/i18n": join(root, "packages/i18n/src"),
        "@pi-desktop/shared": join(root, "packages/shared/src"),
        react: join(root, "apps/desktop/node_modules/react"),
        "react-dom": join(root, "apps/desktop/node_modules/react-dom"),
        i18next: join(root, "apps/desktop/node_modules/i18next"),
        "react-i18next": join(root, "apps/desktop/node_modules/react-i18next/dist/es"),
      },
      nodePaths: [join(root, "apps/desktop/node_modules")],
    });
    await writeFile(join(temp, "index.html"), '<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; style-src \'self\' \'unsafe-inline\'"><div id="root"></div><script type="module" src="renderer.js"></script>');
    await writeFile(join(temp, "main.cjs"), main);
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const child = spawn(resolveElectronBinary(root).electronBinary, [join(temp, "main.cjs")], {
      env, stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
      stream.setEncoding("utf8");
      stream.on("data", (chunk) => { output += chunk; });
    }
    const timer = setTimeout(() => child.kill("SIGKILL"), 180_000);
    let code;
    try {
      code = await new Promise((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
    } finally { clearTimeout(timer); }
    assert.equal(code, 0, output.slice(-12000));
    const line = output.split(/\r?\n/).find((item) => item.startsWith("PROVIDER_MOUNTED_PROBE "));
    assert.ok(line, output.slice(-12000));
    const steps = JSON.parse(line.slice("PROVIDER_MOUNTED_PROBE ".length));
    const shown = JSON.stringify(steps, null, 2);

    // Mount: requested id is the only recorded name; chain titles from the root.
    assert.equal(steps.mount.agents.d1, "worker-id", shown);
    assert.equal(steps.mount.agents.d2, "worker-id", shown);
    assert.equal(steps.mount.titles.d1, "Fix the cache", shown);
    assert.equal(steps.mount.titles.d2, "Fix the cache", shown);
    assert.equal(steps.mount.chainKeys.d1, "call-1", shown);
    assert.equal(steps.mount.chainKeys.d2, "call-1", shown);

    // Late named child, same mount: the chain renames; titles/chain keys
    // keep their maps because their entries did not move.
    assert.equal(steps.lateChild.agents.d1, "Late Executed", shown);
    assert.equal(steps.lateChild.agents.d2, "Late Executed", shown);
    assert.equal(steps.lateChild.titles.d2, "Fix the cache", shown);
    assert.equal(steps.lateChild.chainKeys.d2, "call-1", shown);
    assert.notEqual(steps.lateChild.refs.agents, steps.mount.refs.agents, shown);
    assert.equal(steps.lateChild.refs.titles, steps.mount.refs.titles, shown);
    assert.equal(steps.lateChild.refs.chainKeys, steps.mount.refs.chainKeys, shown);

    // Inert stream append: every published map object is stable.
    assert.deepEqual(steps.inert.refs, steps.lateChild.refs, shown);
    assert.deepEqual(steps.inert.agents, steps.lateChild.agents, shown);
    assert.deepEqual(steps.inert.titles, steps.lateChild.titles, shown);

    // Retitled new source, same mount: new title published, recorded name
    // stands, unchanged maps keep their identity.
    assert.equal(steps.retitled.titles.d1, "Fix the other cache", shown);
    assert.equal(steps.retitled.titles.d2, "Fix the other cache", shown);
    assert.equal(steps.retitled.agents.d2, "Late Executed", shown);
    assert.equal(steps.retitled.chainKeys.d2, "call-1", shown);
    assert.notEqual(steps.retitled.refs.titles, steps.inert.refs.titles, shown);
    assert.equal(steps.retitled.refs.agents, steps.inert.refs.agents, shown);
    assert.equal(steps.retitled.refs.chainKeys, steps.inert.refs.chainKeys, shown);

    // Held first-revision maps were never mutated in place.
    assert.deepEqual(steps.heldMount.refs, steps.mount.refs, shown);
    assert.equal(steps.heldMount.agents.d2, "worker-id", shown);
    assert.equal(steps.heldMount.titles.d2, "Fix the cache", shown);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
