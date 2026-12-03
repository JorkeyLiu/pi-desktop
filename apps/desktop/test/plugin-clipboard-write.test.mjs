import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

/**
 * `clipboard.write` through the panel bridge and the plugin main process.
 *
 * `pi.file-manager` copies a file's full text through this existing channel
 * (ADR 0241). The contract asserted here is the one the view relies on: a
 * declared `clipboard.write` reaches the host's clipboard writer, an empty
 * string is a valid payload rather than a no-op, every call is audited, and a
 * plugin that does not declare the permission is refused. No prompt is
 * involved: the manifest's declared permissions are granted and enforced up
 * front, so the permission is the user's consent decision, not a per-use
 * dialog.
 */

const here = dirname(fileURLToPath(import.meta.url));
const desktopRoot = join(here, "..");
const hostProcessEntry = join(desktopRoot, "electron/main/plugin-host-process.mjs");

// Set before the runtime is imported so the audit log and per-plugin data land
// in a throwaway directory instead of the developer's real one.
process.env.PI_DESKTOP_DATA_DIR = mkdtempSync(join(tmpdir(), "pi-clipboard-data-"));

register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { PluginRuntime } = await import("../electron/main/plugin-runtime.ts");

function forkPluginProcess({ entry }) {
  const child = fork(entry, [], { stdio: ["ignore", "pipe", "pipe", "ipc"] });
  return {
    postMessage: (message) => {
      if (child.connected) child.send(message);
    },
    onMessage: (handler) => child.on("message", handler),
    onExit: (handler) => child.on("exit", (code) => handler(code ?? 0)),
    kill: () => child.kill(),
  };
}

/**
 * A plugin that reports a host refusal as data, so the refusal can be asserted
 * on without unwrapping it across the process boundary. `try.hostWrite` is the
 * plugin's own channel; the main process calls `pi.clipboard.writeText` behind
 * it the way a real plugin main would.
 */
const PLUGIN_MAIN = `
  async function attempt(fn) {
    try {
      return { ok: true, value: (await fn()) ?? null };
    } catch (error) {
      return { ok: false, code: error?.code ?? "UNKNOWN", message: String(error?.message ?? "") };
    }
  }
  module.exports = {
    async onPanelInvoke(channel, payload) {
      if (channel === "try.hostWrite") return attempt(() => pi.clipboard.writeText(payload.text));
      throw new Error("unknown channel " + channel);
    },
  };
`;

function writePlugin(id, permissions) {
  const dir = mkdtempSync(join(tmpdir(), "pi-clipboard-plugin-"));
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify({
      schemaVersion: 1,
      id,
      name: id,
      version: "0.5.2",
      main: "main.js",
      permissions,
    }),
    "utf8",
  );
  writeFileSync(join(dir, "main.js"), PLUGIN_MAIN, "utf8");
  return dir;
}

/** `granted` null means "install grant list", which is what a load without an
 * explicit list gives the plugin: exactly its declared permissions. */
async function harness(t, id, permissions, granted) {
  const writes = [];
  const audits = [];
  const runtime = new PluginRuntime({
    hostEntry: hostProcessEntry,
    spawnProcess: forkPluginProcess,
    getWorkspacePath: () => mkdtempSync(join(tmpdir(), "pi-clipboard-ws-")),
    audit: (entry) => audits.push(entry),
    writeClipboard: async (text) => {
      writes.push(text);
    },
  });
  t.after(async () => {
    for (const loaded of runtime.listLoaded()) await runtime.unload(loaded.manifest.id);
  });
  await runtime.loadFromPath(writePlugin(id, permissions), granted);
  return { runtime, writes, audits };
}

test("panel bridge clipboard.writeText: granted, empty text is a real write", async (t) => {
  const { runtime, writes, audits } = await harness(t, "clip.granted", [
    "ui.view",
    "clipboard.write",
  ]);
  // An empty file must copy an empty string: the payload is not a no-op and not
  // rejected by a truthiness check.
  assert.deepEqual(
    await runtime.invokePanelBridge("clip.granted", "clipboard.writeText", { text: "" }),
    { ok: true },
  );
  assert.deepEqual(writes, [""]);
  assert.deepEqual(
    await runtime.invokePanelBridge("clip.granted", "clipboard.writeText", { text: "hello" }),
    { ok: true },
  );
  assert.equal(writes.at(-1), "hello");
  // A missing text field still writes an empty string rather than failing.
  assert.deepEqual(
    await runtime.invokePanelBridge("clip.granted", "clipboard.writeText", {}),
    { ok: true },
  );
  assert.equal(writes.at(-1), "");
  assert.equal(audits.filter((entry) => entry.api === "clipboard.writeText").length, 3);
  assert.equal(audits.at(-1).ok, true);
});

test("panel bridge clipboard.writeText without clipboard.write is refused", async (t) => {
  const { runtime, writes, audits } = await harness(t, "clip.undeclared", ["ui.view"]);
  await assert.rejects(
    () => runtime.invokePanelBridge("clip.undeclared", "clipboard.writeText", { text: "x" }),
    (error) => {
      assert.equal(error.code, "PERMISSION_DENIED");
      assert.match(error.message, /missing permission: clipboard\.write/);
      return true;
    },
  );
  // Nothing reached the clipboard, and the refusal is audited.
  assert.deepEqual(writes, []);
  assert.ok(
    audits.some(
      (entry) => entry.api === "clipboard.write" && entry.errorCode === "PERMISSION_DENIED",
    ),
  );
});

test("plugin main-process pi.clipboard.writeText: granted vs undeclared", async (t) => {
  const granted = await harness(t, "clip.main.granted", ["ui.view", "clipboard.write"]);
  assert.deepEqual(
    await granted.runtime.invokePanelBridge("clip.main.granted", "try.hostWrite", {
      text: "from-main",
    }),
    { ok: true, value: null },
  );
  assert.equal(granted.writes.at(-1), "from-main");

  const denied = await harness(t, "clip.main.denied", ["ui.view"]);
  assert.deepEqual(
    await denied.runtime.invokePanelBridge("clip.main.denied", "try.hostWrite", {
      text: "from-main",
    }),
    { ok: false, code: "PERMISSION_DENIED", message: "missing permission: clipboard.write" },
  );
  assert.deepEqual(denied.writes, []);
});

test("the bundled file view declares write-only clipboard access", () => {
  // The capability the view actually uses, and nothing beyond it: no
  // `clipboard.read`, no host-only permission. A permission the manifest does
  // not declare cannot be exercised at all.
  const manifestPath = join(
    desktopRoot,
    "resources/plugins/pi.file-manager/manifest.json",
  );
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  assert.deepEqual([...manifest.permissions].sort(), [
    "clipboard.write",
    "fs.read",
    "ui.view",
  ]);
  assert.ok(!manifest.permissions.includes("clipboard.read"));
});
