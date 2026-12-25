import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

/*
 * User-direct subagent input IPC gates (ADR 0353): `agentSteerSubagent` and
 * `agentContinueSubagent` share the emergency-stop gate — native-pi: and
 * remote: ids are refused by prefix before any host/sidecar call, an id
 * with no locally persisted row (where another host's session lands) fails
 * closed via `session.getSummary`, and a locally persisted session forwards the
 * request (delegationId trimmed, expectedTurnId only when present) to the
 * matching sidecar method. The sidecar runtime owns liveness/idempotency;
 * main owns only these gates plus request shape validation. Main also
 * forwards the persisted session's CURRENT permission ceiling
 * (`sessionPermissionScope`, `inherit` resolved against the global
 * default, fail-closed `ask`) so an independent resume after the session
 * was tightened observes the tightened ceiling, never a launch-time seed;
 * the renderer never supplies that value.
 *
 * Continuation additionally resolves the FULL production launch config
 * (`resolveAgentRuntimeLaunch` over the current Host session+settings)
 * and forwards `sidecarParams` with the continue request, so the sidecar
 * can lazily initialize a dormant runtime after a Host+sidecar restart.
 * That path opens no root turn and issues no root prompt. Steer never
 * resolves a launch: it only addresses a live runtime.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = await import("@pi-desktop/shared");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");

function harness({ sessions = new Map(), hostError = null, globalPermissionMode } = {}) {
  const handlers = new Map();
  const hostCalls = [];
  const sidecarCalls = [];
  const launchCalls = [];
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({
      call: async (method, input) => {
        hostCalls.push({ method, input });
        if (method === "settings.get") return { defaultPermissionMode: globalPermissionMode };
        assert.equal(method, "session.getSummary");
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
    resolveAgentRuntimeLaunch: async (sessionId, session, settings) => {
      launchCalls.push({ sessionId, session, settings });
      const concrete = (v) => (v === "ask" || v === "accept-edits" || v === "auto" ? v : undefined);
      return {
        sidecarParams: {
          sessionId,
          sessionPermissionScope: concrete(session?.permissionMode) ?? concrete(settings?.defaultPermissionMode) ?? "ask",
          provider: { id: "fixture-provider", modelId: "fixture-model" },
          thinkingLevel: "off",
          commandShell: { id: "bash" },
        },
      };
    },
  });
  const steer = (req) => handlers.get(IPC.invoke.agentSteerSubagent)(req);
  const cont = (req) => handlers.get(IPC.invoke.agentContinueSubagent)(req);
  return { hostCalls, sidecarCalls, launchCalls, steer, cont };
}

const localSession = { id: "s1", title: "fixture", messageCount: 0 };
const baseReq = {
  sessionId: "s1",
  delegationId: " d1 ",
  content: "Focus on the parser.",
  messageId: "m1",
};

test("steer forwards a locally persisted session request to agent.steerSubagent", async () => {
  const { hostCalls, sidecarCalls, launchCalls, steer } = harness({
    sessions: new Map([["s1", localSession]]),
  });
  const result = await steer({ ...baseReq, expectedTurnId: "t1" });
  assert.deepEqual(result, { accepted: true, delegationId: "d1" });
  assert.deepEqual(hostCalls, [
    { method: "session.getSummary", input: { id: "s1" } },
    { method: "settings.get", input: undefined },
  ]);
  // Steer only ever addresses a live runtime: it must never resolve a
  // launch (which is what would resurrect a dormant one).
  assert.deepEqual(launchCalls, []);
  assert.deepEqual(sidecarCalls, [
    {
      method: "agent.steerSubagent",
      input: {
        sessionPermissionScope: "ask",
        sessionId: "s1",
        delegationId: "d1",
        content: "Focus on the parser.",
        messageId: "m1",
        expectedTurnId: "t1",
      },
    },
  ]);
});

test("continue forwards the full launch params without expectedTurnId when absent", async () => {
  const { hostCalls, sidecarCalls, launchCalls, cont } = harness({
    sessions: new Map([["s1", localSession]]),
  });
  await cont(baseReq);
  // Dormant-runtime initialization uses the production launch seam over
  // the CURRENT Host session+settings — no root turn, no root prompt.
  assert.deepEqual(launchCalls, [
    { sessionId: "s1", session: localSession, settings: { defaultPermissionMode: undefined } },
  ]);
  assert.deepEqual(hostCalls.map((c) => c.method), ["session.getSummary", "settings.get"]);
  assert.deepEqual(sidecarCalls, [
    {
      method: "agent.continueSubagent",
      input: {
        sessionId: "s1",
        sessionPermissionScope: "ask",
        provider: { id: "fixture-provider", modelId: "fixture-model" },
        thinkingLevel: "off",
        commandShell: { id: "bash" },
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

test("a host session.getSummary failure propagates and never reaches the sidecar", async () => {
  const failure = new Error("host unavailable");
  const { sidecarCalls, steer } = harness({ hostError: failure });
  await assert.rejects(steer(baseReq), failure);
  assert.deepEqual(sidecarCalls, []);
});

test("an explicit session permission mode is the forwarded ceiling even over an auto global", async () => {
  const { hostCalls, sidecarCalls, cont } = harness({
    sessions: new Map([["s1", { ...localSession, permissionMode: "accept-edits" }]]),
    globalPermissionMode: "auto",
  });
  await cont(baseReq);
  assert.equal(sidecarCalls[0].input.sessionPermissionScope, "accept-edits");
  assert.deepEqual(hostCalls.map((c) => c.method), ["session.getSummary", "settings.get"]);
});

test("inherit resolves against the global default; empty global fails closed to ask", async () => {
  const inherited = harness({
    sessions: new Map([["s1", { ...localSession, permissionMode: "inherit" }]]),
    globalPermissionMode: "auto",
  });
  await inherited.cont(baseReq);
  assert.equal(inherited.sidecarCalls[0].input.sessionPermissionScope, "auto");

  const unset = harness({
    sessions: new Map([["s1", { ...localSession, permissionMode: "inherit" }]]),
  });
  await unset.steer(baseReq);
  assert.equal(unset.sidecarCalls[0].input.sessionPermissionScope, "ask");
});

test("tightening the persisted session between calls forwards the CURRENT ceiling on resume", async () => {
  const session = { ...localSession, permissionMode: "auto" };
  const { sidecarCalls, steer, cont } = harness({
    sessions: new Map([["s1", session]]),
    globalPermissionMode: "auto",
  });
  await steer(baseReq);
  assert.equal(sidecarCalls[0].input.sessionPermissionScope, "auto");
  // The user tightens the session while the child is settled; an
  // independent resume must carry the tightened ceiling, not the seed the
  // runtime launched with.
  session.permissionMode = "ask";
  await cont(baseReq);
  assert.equal(sidecarCalls[1].input.sessionPermissionScope, "ask");
});

test("explicit session modes win over the global default; invalid global fails closed", async () => {
  const explicitAuto = harness({
    sessions: new Map([["s1", { ...localSession, permissionMode: "auto" }]]),
    globalPermissionMode: "ask",
  });
  await explicitAuto.steer(baseReq);
  assert.equal(explicitAuto.sidecarCalls[0].input.sessionPermissionScope, "auto");
  // An explicit session mode never needs the global default.
  assert.deepEqual(explicitAuto.hostCalls.map((c) => c.method), ["session.getSummary"]);

  const explicitAsk = harness({
    sessions: new Map([["s1", { ...localSession, permissionMode: "ask" }]]),
    globalPermissionMode: "auto",
  });
  await explicitAsk.steer(baseReq);
  assert.equal(explicitAsk.sidecarCalls[0].input.sessionPermissionScope, "ask");

  const inheritedAsk = harness({
    sessions: new Map([["s1", { ...localSession, permissionMode: "inherit" }]]),
    globalPermissionMode: "ask",
  });
  await inheritedAsk.steer(baseReq);
  assert.equal(inheritedAsk.sidecarCalls[0].input.sessionPermissionScope, "ask");

  const inheritedAuto = harness({
    sessions: new Map([["s1", { ...localSession, permissionMode: "inherit" }]]),
    globalPermissionMode: "auto",
  });
  await inheritedAuto.steer(baseReq);
  assert.equal(inheritedAuto.sidecarCalls[0].input.sessionPermissionScope, "auto");
  const invalidGlobal = harness({
    sessions: new Map([["s1", { ...localSession, permissionMode: "inherit" }]]),
    globalPermissionMode: "everything",
  });
  await invalidGlobal.steer(baseReq);
  assert.equal(invalidGlobal.sidecarCalls[0].input.sessionPermissionScope, "ask");
});
