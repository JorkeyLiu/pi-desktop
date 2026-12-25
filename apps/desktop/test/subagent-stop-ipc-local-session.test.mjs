import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

/*
 * The emergency-stop IPC handler gates on locally persisted session
 * existence in main, not only on the renderer's remote guard. The host's
 * real `session.getSummary` shape is `{ session: SessionSummary }` (or
 * `{ session: null }`); SessionSummary has no source field, so the gate must
 * not pretend to judge by source. Non-local sessions fail closed before the
 * sidecar: native-Pi ids by their `native-pi:` prefix, `remote:` ids by
 * prefix (and the renderer guard), and any id with no locally persisted row
 * — which is where a session from another host lands. A local persisted
 * session (no source field at all) forwards exactly one trimmed id.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = await import("@pi-desktop/shared");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");

function harness({ sessions = new Map(), hostError = null } = {}) {
  const handlers = new Map();
  const hostCalls = [];
  const sidecarCalls = [];
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({
      call: async (method, input) => {
        hostCalls.push({ method, input });
        assert.equal(method, "session.getSummary");
        if (hostError) throw hostError;
        return { session: sessions.get(input.id) ?? null };
      },
    }),
    getSidecar: () => ({
      call: async (method, input) => {
        sidecarCalls.push({ method, input });
        return { pending: [] };
      },
    }),
    getAgentHostBridge: () => null,
  });
  const stop = (sessionId, delegationIds = ["d1"]) =>
    handlers.get(IPC.invoke.agentStopSubagents)({ sessionId, delegationIds });
  return { hostCalls, sidecarCalls, stop };
}

// A real locally persisted SessionDetail shape: id/title/messages, no source.
const localSession = { id: "s1", title: "fixture", messageCount: 0 };

test("a locally persisted session forwards exactly one trimmed delegation id to the sidecar", async () => {
  const { hostCalls, sidecarCalls, stop } = harness({ sessions: new Map([["s1", localSession]]) });
  const result = await stop("s1", [" d1 "]);
  assert.deepEqual(result, { pending: [] });
  assert.deepEqual(hostCalls, [{ method: "session.getSummary", input: { id: "s1" } }]);
  assert.deepEqual(sidecarCalls, [
    { method: "agent.stopSubagents", input: { sessionId: "s1", delegationIds: ["d1"] } },
  ]);
});

test("an id with no locally persisted session fails closed and never reaches the sidecar", async () => {
  // This is also where a remote session from another host lands: its id has
  // no row in this host, so `session.getSummary` answers `{ session: null }`.
  const { sidecarCalls, stop } = harness();
  await assert.rejects(stop("unknown-session"), { errorCode: "CAPABILITY_UNAVAILABLE" });
  assert.deepEqual(sidecarCalls, []);
});

test("a remote: prefixed id is refused by prefix without reaching host or sidecar", async () => {
  const { hostCalls, sidecarCalls, stop } = harness();
  await assert.rejects(stop("remote:host-1:sess-1"), { errorCode: "CAPABILITY_UNAVAILABLE" });
  assert.deepEqual(hostCalls, []);
  assert.deepEqual(sidecarCalls, []);
});

test("a native-pi: prefixed id is refused by prefix without reaching host or sidecar", async () => {
  const { hostCalls, sidecarCalls, stop } = harness();
  await assert.rejects(stop("native-pi:fixture"), { errorCode: "NATIVE_PI_UNSUPPORTED" });
  assert.deepEqual(hostCalls, []);
  assert.deepEqual(sidecarCalls, []);
});

test("a host session.getSummary failure propagates and never reaches the sidecar", async () => {
  const failure = new Error("host unavailable");
  const { sidecarCalls, stop } = harness({ hostError: failure });
  await assert.rejects(stop("s1"), failure);
  assert.deepEqual(sidecarCalls, []);
});
