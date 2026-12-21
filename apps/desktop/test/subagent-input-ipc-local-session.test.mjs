import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

/*
 * User-direct subagent input IPC gates (ADR 0353): `agentSteerSubagent` and
 * `agentContinueSubagent` share the emergency-stop gate — native-pi: and
 * remote: ids are refused by prefix before any host/sidecar call, an id
 * with no locally persisted row (where another host's session lands) fails
 * closed via `session.get`, and a locally persisted session forwards the
 * request (delegationId trimmed, expectedTurnId only when present) to the
 * matching sidecar method. The sidecar runtime owns liveness/idempotency;
 * main owns only these gates plus request shape validation.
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
        assert.equal(method, "session.get");
        if (hostError) throw hostError;
        return { session: sessions.get(input.id) ?? null };
      },
    }),
    getSidecar: () => ({
      call: async (method, input) => {
        sidecarCalls.push({ method, input });
        return { accepted: true, delegationId: input.delegationId };
      },
    }),
    getAgentHostBridge: () => null,
  });
  const steer = (req) => handlers.get(IPC.invoke.agentSteerSubagent)(req);
  const cont = (req) => handlers.get(IPC.invoke.agentContinueSubagent)(req);
  return { hostCalls, sidecarCalls, steer, cont };
}

const localSession = { id: "s1", title: "fixture", messageCount: 0, messages: [] };
const baseReq = {
  sessionId: "s1",
  delegationId: " d1 ",
  content: "Focus on the parser.",
  messageId: "m1",
};

test("steer forwards a locally persisted session request to agent.steerSubagent", async () => {
  const { hostCalls, sidecarCalls, steer } = harness({
    sessions: new Map([["s1", localSession]]),
  });
  const result = await steer({ ...baseReq, expectedTurnId: "t1" });
  assert.deepEqual(result, { accepted: true, delegationId: "d1" });
  assert.deepEqual(hostCalls, [{ method: "session.get", input: { id: "s1" } }]);
  assert.deepEqual(sidecarCalls, [
    {
      method: "agent.steerSubagent",
      input: {
        sessionId: "s1",
        delegationId: "d1",
        content: "Focus on the parser.",
        messageId: "m1",
        expectedTurnId: "t1",
      },
    },
  ]);
});

test("continue forwards without expectedTurnId when absent", async () => {
  const { sidecarCalls, cont } = harness({ sessions: new Map([["s1", localSession]]) });
  await cont(baseReq);
  assert.deepEqual(sidecarCalls, [
    {
      method: "agent.continueSubagent",
      input: {
        sessionId: "s1",
        delegationId: "d1",
        content: "Focus on the parser.",
        messageId: "m1",
      },
    },
  ]);
});

test("an id with no locally persisted session fails closed for both routes", async () => {
  const { sidecarCalls, steer, cont } = harness();
  const req = { ...baseReq, sessionId: "unknown-session" };
  await assert.rejects(steer(req), { errorCode: "CAPABILITY_UNAVAILABLE" });
  await assert.rejects(cont(req), { errorCode: "CAPABILITY_UNAVAILABLE" });
  assert.deepEqual(sidecarCalls, []);
});

test("remote: ids are refused by prefix without reaching host or sidecar", async () => {
  const { hostCalls, sidecarCalls, steer, cont } = harness();
  const req = { ...baseReq, sessionId: "remote:host-1:sess-1" };
  await assert.rejects(steer(req), { errorCode: "CAPABILITY_UNAVAILABLE" });
  await assert.rejects(cont(req), { errorCode: "CAPABILITY_UNAVAILABLE" });
  assert.deepEqual(hostCalls, []);
  assert.deepEqual(sidecarCalls, []);
});

test("native-pi: ids are refused by prefix without reaching host or sidecar", async () => {
  const { hostCalls, sidecarCalls, steer, cont } = harness();
  const req = { ...baseReq, sessionId: "native-pi:fixture" };
  await assert.rejects(steer(req), { errorCode: "NATIVE_PI_UNSUPPORTED" });
  await assert.rejects(cont(req), { errorCode: "NATIVE_PI_UNSUPPORTED" });
  assert.deepEqual(hostCalls, []);
  assert.deepEqual(sidecarCalls, []);
});

test("malformed requests are rejected before any host or sidecar call", async () => {
  const { hostCalls, sidecarCalls, steer, cont } = harness({
    sessions: new Map([["s1", localSession]]),
  });
  await assert.rejects(steer({ ...baseReq, content: "  " }), {
    errorCode: "INVALID_ARGUMENT",
  });
  await assert.rejects(cont({ ...baseReq, messageId: "" }), {
    errorCode: "INVALID_ARGUMENT",
  });
  await assert.rejects(steer({ ...baseReq, delegationId: "x".repeat(129) }), {
    errorCode: "INVALID_ARGUMENT",
  });
  await assert.rejects(cont({ ...baseReq, expectedTurnId: 42 }), {
    errorCode: "INVALID_ARGUMENT",
  });
  assert.deepEqual(hostCalls, []);
  assert.deepEqual(sidecarCalls, []);
});

test("a host session.get failure propagates and never reaches the sidecar", async () => {
  const failure = new Error("host unavailable");
  const { sidecarCalls, steer } = harness({ hostError: failure });
  await assert.rejects(steer(baseReq), failure);
  assert.deepEqual(sidecarCalls, []);
});
