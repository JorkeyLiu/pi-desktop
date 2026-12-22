import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC, BUILTIN_DEFAULT_AGENT_PROMPT } = await import("@pi-desktop/shared");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { resolveNativePiAgentLaunch } = await import("../electron/main/runtime/agent-launch.ts");

// Native (imported pi) prompt IPC: Desktop resolves only the persona from the
// global Agent catalog before the pi SDK is asked to continue. Additive
// `APPEND_SYSTEM.md` is not Desktop's to resolve here — the host adapter owns
// that layer and applies the trusted project-over-global order against the
// session's validated cwd, so an eagerly resolved global value must never
// cross this seam and pre-empt a project file.

const builtinRow = {
  id: "default",
  name: "Release captain",
  description: "Ships releases.",
  prompt: "You are the release captain.",
  scope: "global",
};
const customRow = {
  id: "custom-reviewer",
  name: "Reviewer",
  description: "Reviews code.",
  prompt: "You are a meticulous reviewer.",
  scope: "global",
};

/**
 * Register the real prompt IPC with an injected Host (settings + catalog) and
 * sidecar call capture; only `agentPrompt` is invoked, so the remaining
 * dependencies stay unexercised placeholders, exactly as the Electron wiring
 * passes them.
 */
function harness({ settings, catalog }) {
  const handlers = new Map();
  const sidecarCalls = [];
  const logs = [];
  const catalogCalls = [];
  const resolutions = [];
  const loadCatalog = async () => {
    catalogCalls.push("read");
    if (catalog instanceof Error) throw catalog;
    return catalog;
  };
  const resolveNativeAgentLaunch = async (configuredAgentId) => {
    const resolved = await resolveNativePiAgentLaunch({
      configuredAgentId,
      loadCatalog,
      logger: {
        unavailable: () => logs.push("catalog unavailable"),
        missing: () => logs.push("definition missing"),
      },
    });
    resolutions.push(resolved);
    return resolved;
  };
  const host = {
    isAvailable: () => true,
    call: async (method) => {
      if (method === "settings.get") return settings;
      throw new Error(`Unexpected Host call ${method}`);
    },
  };
  const sidecar = {
    async call(method, payload) {
      sidecarCalls.push({ method, payload });
      return { accepted: true };
    },
  };
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => sidecar,
    getAgentHostBridge: () => null,
    logger: { app: () => {} },
    setNotificationViewingSessionId: () => {},
    resolveNativeAgentLaunch,
  });
  return {
    sidecarCalls,
    logs,
    catalogCalls,
    resolutions,
    prompt: (req) => handlers.get(IPC.invoke.agentPrompt)({
      sessionId: "native-pi:fixture",
      content: "continue",
      messageId: "message-1",
      ...req,
    }),
  };
}

/** The Desktop seam carries a persona, never an additive prompt layer. */
function assertNoAppendOnSeam(h) {
  for (const resolved of h.resolutions) {
    assert.equal(
      "appendSystemPrompt" in resolved,
      false,
      "the native resolver returns no additive layer",
    );
    assert.deepEqual(
      Object.keys(resolved).sort(),
      ["agentCatalog", "agentDefinition", "agentId"],
      "the native resolver contract is canonical definition + catalog, no additive layer",
    );
  }
  for (const { payload } of h.sidecarCalls) {
    assert.equal(
      "appendSystemPrompt" in payload,
      false,
      "the prompt IPC never supplies an APPEND_SYSTEM.md value",
    );
  }
}

test("a native pi prompt carries the catalog-resolved persona only", async () => {
  const settings = { defaultAgentId: "default" };
  const h = harness({ settings, catalog: { agents: [builtinRow, customRow], organization: { parents: {} }, diagnostics: [] } });
  await h.prompt();
  const [{ method, payload }] = h.sidecarCalls;
  assert.equal(method, "agent.prompt");
  assert.deepEqual(h.catalogCalls, ["read"], "the native branch resolves the Agent catalog");
  assert.equal(payload.sessionId, "native-pi:fixture");
  assert.equal(payload.agentId, "default");
  // A user definition shadowing the builtin id is honoured here too: the
  // native prompt never falls back to a context file for its persona.
  assert.equal(payload.agentDefinition.prompt, "You are the release captain.");
  assert.equal(payload.agentDefinition.id, "default");
  assert.equal(payload.agentCatalog.agents.length, 2);
  assert.equal("customSystemPrompt" in payload, false, "SYSTEM.md has no native carrier");
  assert.equal("systemPrompt" in payload, false, "SYSTEM.md has no native carrier");
  assertNoAppendOnSeam(h);
  assert.deepEqual(h.logs, [], "a healthy catalog needs no fallback diagnostic");
});

test("a configured user definition supplies the native persona", async () => {
  const h = harness({
    settings: { defaultAgentId: "custom-reviewer" },
    catalog: { agents: [builtinRow, customRow], organization: { parents: {} }, diagnostics: [] },
  });
  await h.prompt();
  const [{ payload }] = h.sidecarCalls;
  assert.equal(payload.agentId, "custom-reviewer");
  assert.equal(payload.agentDefinition.prompt, "You are a meticulous reviewer.");
  assertNoAppendOnSeam(h);
});

test("an unreadable native catalog states the explicit builtin product prompt", async () => {
  const h = harness({ settings: { defaultAgentId: "custom-reviewer" }, catalog: new Error("host unavailable") });
  await h.prompt();
  const [{ payload }] = h.sidecarCalls;
  assert.equal(payload.agentId, "default");
  assert.equal(payload.agentDefinition.prompt, BUILTIN_DEFAULT_AGENT_PROMPT);
  assert.deepEqual(h.logs, ["catalog unavailable"]);
  // The diagnostic names the fact, never the persona text it fell back to.
  assert.ok(
    !JSON.stringify(h.logs).includes(BUILTIN_DEFAULT_AGENT_PROMPT.slice(0, 24)),
    "the fallback diagnostic never carries the prompt",
  );
  assertNoAppendOnSeam(h);
});
