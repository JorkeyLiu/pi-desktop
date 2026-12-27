/**
 * Contract tests for the lazy main-handoff summary IPC
 * (`pi-desktop/session/get-handoff-summary`).
 *
 * The handler is a thin, strict forwarder to the host's internal
 * `session.getHandoffSummary` RPC: it validates the pinned checkpoint
 * identity before forwarding anything, refuses non-local sessions, and
 * re-validates the host answer so only the exact requested checkpoint's
 * authored body crosses to the renderer. A real host never boots.
 */
import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { register } from "node:module";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "..", "..", "test", "helpers", "ts-import-hooks.mjs")));
const { registerSessionHandoffSummaryIpc } = await import("../main/ipc/session-handoff-summary-ipc.ts");

const CHANNEL = "pi-desktop/session/get-handoff-summary";
const REQUEST = {
  sessionId: "s1",
  checkpointId: "c-handoff",
  generation: 2,
  throughMessageId: "u2",
};

function setup({ hostResult } = {}) {
  const handlers = new Map();
  const registrar = {
    handle(channel, fn) {
      handlers.set(channel, fn);
    },
  };
  const calls = [];
  const host = {
    async call(method, params) {
      calls.push({ method, params });
      return hostResult ?? null;
    },
  };
  registerSessionHandoffSummaryIpc({ registrar, getHost: () => host });
  return { handlers, calls };
}

test("forwards the exact pinned identity and returns the authored body", async () => {
  const { handlers, calls } = setup({
    hostResult: { ...REQUEST, sessionId: undefined, text: "REAL HANDOFF BODY" },
  });
  const result = await handlers.get(CHANNEL)({ ...REQUEST });
  assert.deepEqual(calls, [{ method: "session.getHandoffSummary", params: REQUEST }]);
  assert.deepEqual(result, {
    checkpointId: "c-handoff",
    generation: 2,
    throughMessageId: "u2",
    text: "REAL HANDOFF BODY",
  });
});

test("a null host answer stays null", async () => {
  const { handlers } = setup({ hostResult: null });
  assert.equal(await handlers.get(CHANNEL)({ ...REQUEST }), null);
});

test("an answer naming a different checkpoint never crosses", async () => {
  for (const hostResult of [
    { checkpointId: "c-other", generation: 2, throughMessageId: "u2", text: "WRONG BODY" },
    { checkpointId: "c-handoff", generation: 1, throughMessageId: "u2", text: "WRONG BODY" },
    { checkpointId: "c-handoff", generation: 2, throughMessageId: "u9", text: "WRONG BODY" },
    { checkpointId: "c-handoff", generation: 2, throughMessageId: "u2", text: "   " },
    { checkpointId: "c-handoff", generation: 2, throughMessageId: "u2" },
    "REAL HANDOFF BODY",
    [{ checkpointId: "c-handoff", generation: 2, throughMessageId: "u2", text: "WRONG BODY" }],
  ]) {
    const { handlers } = setup({ hostResult });
    assert.equal(await handlers.get(CHANNEL)({ ...REQUEST }), null);
  }
});

test("extra host fields (tail/source/summary) never cross", async () => {
  const { handlers } = setup({
    hostResult: {
      checkpointId: "c-handoff",
      generation: 2,
      throughMessageId: "u2",
      text: "REAL HANDOFF BODY",
      retainedTail: [{ role: "user", content: "tail" }],
      source: { prefixDigest: "sha256:main" },
      summary: "summary text",
    },
  });
  const result = await handlers.get(CHANNEL)({ ...REQUEST });
  assert.deepEqual(Object.keys(result).sort(), [
    "checkpointId",
    "generation",
    "text",
    "throughMessageId",
  ]);
});

test("malformed requests are refused before any host call", async () => {
  const bad = [
    undefined,
    null,
    "s1",
    {},
    { ...REQUEST, sessionId: "" },
    { ...REQUEST, sessionId: 42 },
    { ...REQUEST, checkpointId: "" },
    { ...REQUEST, checkpointId: null },
    { ...REQUEST, throughMessageId: "   " },
    { ...REQUEST, generation: 0 },
    { ...REQUEST, generation: -1 },
    { ...REQUEST, generation: 1.5 },
    { ...REQUEST, generation: "2" },
    { ...REQUEST, generation: Number.MAX_SAFE_INTEGER + 1 },
    { ...REQUEST, sessionId: "s".repeat(600) },
  ];
  for (const input of bad) {
    const { handlers, calls } = setup();
    await assert.rejects(
      () => handlers.get(CHANNEL)(input),
      (error) => error?.errorCode === "INVALID_ARGUMENT",
    );
    assert.deepEqual(calls, []);
  }
});

test("native and remote session ids are refused as non-local", async () => {
  for (const sessionId of ["native-pi:abc", "remote:hostkey/abc"]) {
    const { handlers, calls } = setup();
    await assert.rejects(
      () => handlers.get(CHANNEL)({ ...REQUEST, sessionId }),
      (error) => error?.errorCode === "CAPABILITY_UNAVAILABLE",
    );
    assert.deepEqual(calls, []);
  }
});

test("the channel is registered exactly once and is renderer-only", async () => {
  const { handlers } = setup();
  assert.equal(typeof handlers.get(CHANNEL), "function");
  // No plugin-panel exposure: the channel name never appears in the plugin
  // preload/IPC surfaces, which carry their own allowlist.
  const { readFileSync } = await import("node:fs");
  const pluginPanelPreload = readFileSync(
    join(here, "..", "preload", "plugin-panel.ts"),
    "utf8",
  );
  const pluginUiIpc = readFileSync(join(here, "..", "main", "ipc", "plugin-ui-ipc.ts"), "utf8");
  assert.equal(pluginPanelPreload.includes(CHANNEL), false);
  assert.equal(pluginUiIpc.includes("sessionGetHandoffSummary"), false);
});
