/**
 * The stored Agent identity is the explicit field. The deprecated generic mode
 * echo is not an identity: `agent` there is the Agent type word, so a record
 * that only carries the echo means the builtin default every entrypoint
 * resolves, while an explicit `agentId: "agent"` stays an ordinary user
 * definition id resolved against its catalog document.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { api } = await import("../src/lib/api.ts");

let response;
globalThis.window = {
  piDesktop: {
    platform: "darwin",
    invoke: async () => ({ ok: true, data: response }),
  },
};

function summary(extra) {
  return {
    id: "s1",
    title: "Session",
    messageCount: 0,
    mode: "agent",
    permissionMode: "inherit",
    planningState: "inactive",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

test("a session carrying only the generic echo means the builtin default", async () => {
  response = { sessions: [summary({})] };
  const { sessions } = await api.listSessions();
  assert.equal(sessions[0].agentId, "default");
  // The echo itself stays in the legacy vocabulary for older readers.
  assert.equal(sessions[0].mode, "agent");
});

test("legacy plan/goal echoes resolve onto the same builtin default", async () => {
  response = { sessions: [summary({ mode: "plan" }), summary({ mode: "goal" })] };
  const { sessions } = await api.listSessions();
  assert.deepEqual(
    sessions.map((session) => session.agentId),
    ["default", "default"],
  );
});

test("an explicit `agent` identity stays an ordinary user definition id", async () => {
  response = { sessions: [summary({ agentId: "agent" }), summary({ agentId: "researcher" })] };
  const { sessions } = await api.listSessions();
  assert.deepEqual(
    sessions.map((session) => session.agentId),
    ["agent", "researcher"],
  );
});

test("settings without an explicit default id mean the builtin default", async () => {
  response = { defaultMode: "agent", theme: "dark" };
  const settings = await api.getSettings();
  assert.equal(settings.defaultAgentId, "default");
  assert.equal(settings.defaultMode, "agent");

  response = { defaultAgentId: "agent", defaultMode: "agent", theme: "dark" };
  const explicit = await api.getSettings();
  assert.equal(explicit.defaultAgentId, "agent");
});
