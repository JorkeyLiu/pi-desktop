import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";

/*
 * Characterization for the manual context-rebuild / undo Main IPC paths
 * (`agentRebuildContext`, `agentUndoContextRebuild` in agent-ipc.ts).
 *
 * The rebuild preflight and its timeout reconciliation never consume the
 * transcript body: they need the session header for the launch (project,
 * provider/model, permission mode, worktree badge) and the newest
 * checkpoint identity to recognize a landed queued operation. Both reads
 * therefore go through the host's `session.getContextState`
 * (`fetchSessionContextState`): the decorated header plus the projected
 * active checkpoint reduced to `{ id, strategy?, rebuildMode? }`. The host
 * stub below REJECTS `session.get` outright (proof by rejection: no
 * transcript bytes can cross) and serves only `session.getContextState`,
 * projecting the fixture record exactly like the real RPC does.
 */

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { IPC } = await import("@pi-desktop/shared");
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");

const contextStateOf = (record) => {
  const { compaction, messages: _dropMessages, ...session } = record;
  const details = compaction?.details ?? {};
  return {
    session,
    checkpoint: compaction
      ? {
          id: compaction.id,
          ...(typeof details.strategy === "string" ? { strategy: details.strategy } : {}),
          ...(typeof details.rebuildMode === "string" ? { rebuildMode: details.rebuildMode } : {}),
        }
      : null,
  };
};

const checkpoint = (id, strategy, rebuildMode) => ({
  id,
  summary: "s",
  throughMessageId: "m1",
  tokensBefore: 1,
  createdAt: "2026-09-18T00:00:00.000Z",
  details: { strategy, ...(rebuildMode ? { rebuildMode } : {}) },
});

function harness({ record = null, sidecarError = null, sidecarResult = { accepted: true }, beforeSidecarCall = null } = {}) {
  const handlers = new Map();
  const hostCalls = [];
  const sidecarCalls = [];
  const launchCalls = [];
  let current = record;
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({
      call: async (method, input) => {
        hostCalls.push({ method, input });
        if (method === "settings.get") return {};
        if (method === "session.get") {
          throw new Error("session.get forbidden: transcript body must not be fetched for rebuild/undo");
        }
        if (method === "session.getContextState") {
          return current && current.id === input.id ? contextStateOf(current) : { session: null, checkpoint: null };
        }
        throw new Error(`unexpected host call ${method}`);
      },
    }),
    getSidecar: () => ({
      call: async (method, input) => {
        sidecarCalls.push({ method, input });
        beforeSidecarCall?.();
        if (sidecarError) throw sidecarError;
        return sidecarResult;
      },
      setProjectInstructionRoot: () => {},
    }),
    getAgentHostBridge: () => null,
    logger: { app: () => {} },
    resolveAgentRuntimeLaunch: async (sessionId, session, settings) => {
      launchCalls.push({ sessionId, session, settings });
      return {
        providerId: "p1",
        modelId: "m1",
        projectPath: "/work/project",
        sidecarParams: { sessionId, provider: { id: "p1", modelId: "m1" } },
      };
    },
  });
  return {
    hostCalls,
    sidecarCalls,
    launchCalls,
    setRecord: (next) => { current = next; },
    rebuild: (req) => handlers.get(IPC.invoke.agentRebuildContext)(req),
    undo: (req) => handlers.get(IPC.invoke.agentUndoContextRebuild)(req),
  };
}

const baseRecord = (compaction) => ({
  id: "s1",
  title: "fixture",
  messageCount: 3,
  projectPath: "/work/project",
  providerId: "p1",
  modelId: "m1",
  permissionMode: "ask",
  agentId: "default",
  mode: "agent",
  thinkingLevel: "off",
  ...(compaction ? { compaction } : {}),
});

const timeout = (method) => new Error(`sidecar RPC timeout: ${method}`);

// --- rebuild: queued (admission) semantics --------------------------------

test("rebuild queues via metadata only, sends no mode, and forwards the anchor", async () => {
  const h = harness({ record: baseRecord() });
  assert.deepEqual(await h.rebuild({ sessionId: "s1", mode: "task_flow", anchorMessageId: "m1" }), { accepted: true });
  assert.deepEqual(h.hostCalls.map((c) => c.method), ["settings.get", "session.getContextState"]);
  assert.equal(h.launchCalls[0].session.projectPath, "/work/project");
  assert.equal(h.sidecarCalls.length, 1);
  assert.equal(h.sidecarCalls[0].method, "agent.rebuildContext");
  // Manual rebuild is the single hybrid action: a caller mode is ignored,
  // never forwarded or defaulted — the runtime owns the projection.
  assert.equal("rebuildMode" in h.sidecarCalls[0].input, false);
  assert.equal(h.sidecarCalls[0].input.rebuildAnchorMessageId, "m1");
  assert.equal("mode" in h.sidecarCalls[0].input, false);
});

test("rebuild ignores any caller mode and injects no default", async () => {
  const h = harness({ record: baseRecord() });
  await h.rebuild({ sessionId: "s1", mode: "message_flow" });
  assert.equal("rebuildMode" in h.sidecarCalls[0].input, false);
  assert.equal("rebuildAnchorMessageId" in h.sidecarCalls[0].input, false);
  const dflt = harness({ record: baseRecord() });
  await dflt.rebuild({ sessionId: "s1" });
  assert.equal("rebuildMode" in dflt.sidecarCalls[0].input, false);
  assert.ok(!h.hostCalls.some((c) => c.method === "session.get"));
  assert.ok(!dflt.hostCalls.some((c) => c.method === "session.get"));
});

test("rebuild repeats a runtime refusal instead of inventing admission", async () => {
  const h = harness({ record: baseRecord(), sidecarResult: { accepted: false } });
  assert.deepEqual(await h.rebuild({ sessionId: "s1" }), { accepted: false });
});

test("rebuild of an unknown session fails NOT_FOUND before the sidecar", async () => {
  const h = harness();
  await assert.rejects(h.rebuild({ sessionId: "missing" }), { errorCode: "NOT_FOUND" });
  assert.deepEqual(h.sidecarCalls, []);
});

// --- rebuild: timeout reconciliation ---------------------------------------

test("rebuild timeout reconciles when a task_flow checkpoint landed during the call", async () => {
  const swapping = harnessForSwap();
  assert.deepEqual(await swapping.rebuild({ sessionId: "s1", mode: "task_flow" }), { accepted: true });
  assert.ok(!swapping.hostCalls.some((c) => c.method === "session.get"));
});


function harnessForSwap() {
  const handlers = new Map();
  const hostCalls = [];
  let current = baseRecord(checkpoint("c-old", "task_flow"));
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => ({
      call: async (method, input) => {
        hostCalls.push({ method, input });
        if (method === "settings.get") return {};
        if (method === "session.get") throw new Error("session.get forbidden: transcript body must not be fetched");
        if (method === "session.getContextState") return current.id === input.id ? contextStateOf(current) : { session: null, checkpoint: null };
        throw new Error(`unexpected host call ${method}`);
      },
    }),
    getSidecar: () => ({
      call: async () => {
        current = baseRecord(checkpoint("c-new", "task_flow"));
        throw timeout("agent.rebuildContext");
      },
      setProjectInstructionRoot: () => {},
    }),
    getAgentHostBridge: () => null,
    logger: { app: () => {} },
    resolveAgentRuntimeLaunch: async (sessionId) => ({
      providerId: "p1", modelId: "m1", projectPath: "/work/project", sidecarParams: { sessionId },
    }),
  });
  return { hostCalls, rebuild: (req) => handlers.get(IPC.invoke.agentRebuildContext)(req) };
}

test("rebuild timeout reconciles on any newly landed rebuild-family checkpoint, caller mode ignored", async () => {
  const mk = (landed) => {
    const handlers = new Map();
    let current = baseRecord(checkpoint("c-m1", "task_flow", "message_flow"));
    registerAgentIpc({
      registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
      getHost: () => ({
        call: async (method, input) => {
          if (method === "settings.get") return {};
          if (method === "session.get") throw new Error("session.get forbidden: transcript body must not be fetched");
          if (method === "session.getContextState") return current.id === input.id ? contextStateOf(current) : { session: null, checkpoint: null };
          throw new Error(`unexpected host call ${method}`);
        },
      }),
      getSidecar: () => ({
        call: async () => {
          current = baseRecord(landed);
          throw timeout("agent.rebuildContext");
        },
        setProjectInstructionRoot: () => {},
      }),
      getAgentHostBridge: () => null,
      logger: { app: () => {} },
      resolveAgentRuntimeLaunch: async (sessionId) => ({
        providerId: "p1", modelId: "m1", projectPath: "/work/project", sidecarParams: { sessionId },
      }),
    });
    return (req) => handlers.get(IPC.invoke.agentRebuildContext)(req);
  };
  // A hybrid landing settles the deadline even when an older caller put a
  // legacy mode on the request: no mode is matched here.
  assert.deepEqual(await mk(checkpoint("c-m2", "task_flow", "hybrid"))({ sessionId: "s1", mode: "message_flow" }), { accepted: true });
  // A legacy task_flow landing is the same rebuild family.
  assert.deepEqual(await mk(checkpoint("c-m2", "task_flow"))({ sessionId: "s1", mode: "message_flow" }), { accepted: true });
  // A checkpoint outside the rebuild family is not evidence the rebuild applied.
  await assert.rejects(mk(checkpoint("c-x1", "summary"))({ sessionId: "s1" }), /sidecar RPC timeout/);
});

test("rebuild timeout with nothing landed rethrows the deadline", async () => {
  const h = harness({
    record: baseRecord(checkpoint("c-old", "task_flow")),
    sidecarError: timeout("agent.rebuildContext"),
  });
  await assert.rejects(h.rebuild({ sessionId: "s1", mode: "task_flow" }), /sidecar RPC timeout: agent\.rebuildContext/);
});

test("rebuild non-timeout sidecar error propagates without a reconcile read", async () => {
  const failure = new Error("runtime refused the rebuild");
  const h = harness({ record: baseRecord(), sidecarError: failure });
  await assert.rejects(h.rebuild({ sessionId: "s1" }), failure);
  assert.deepEqual(h.hostCalls.map((c) => c.method), ["settings.get", "session.getContextState"]);
});

// --- undo -------------------------------------------------------------------

test("undo queues via metadata only and repeats a runtime refusal", async () => {
  const h = harness({ record: baseRecord(checkpoint("c-r1", "task_flow")) });
  assert.deepEqual(await h.undo({ sessionId: "s1" }), { accepted: true });
  assert.deepEqual(h.hostCalls.map((c) => c.method), ["settings.get", "session.getContextState"]);
  assert.equal(h.sidecarCalls[0].method, "agent.undoContextRebuild");
  const refused = harness({ record: baseRecord(), sidecarResult: { accepted: false } });
  assert.deepEqual(await refused.undo({ sessionId: "s1" }), { accepted: false });
});

test("undo timeout reconciles only against a newly landed context_restore checkpoint", async () => {
  const mk = (landed) => {
    const handlers = new Map();
    let current = baseRecord(checkpoint("c-r1", "task_flow"));
    registerAgentIpc({
      registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
      getHost: () => ({
        call: async (method, input) => {
          if (method === "settings.get") return {};
          if (method === "session.get") throw new Error("session.get forbidden: transcript body must not be fetched");
          if (method === "session.getContextState") return current.id === input.id ? contextStateOf(current) : { session: null, checkpoint: null };
          throw new Error(`unexpected host call ${method}`);
        },
      }),
      getSidecar: () => ({
        call: async () => {
          current = baseRecord(landed);
          throw timeout("agent.undoContextRebuild");
        },
        setProjectInstructionRoot: () => {},
      }),
      getAgentHostBridge: () => null,
      logger: { app: () => {} },
      resolveAgentRuntimeLaunch: async (sessionId) => ({
        providerId: "p1", modelId: "m1", projectPath: "/work/project", sidecarParams: { sessionId },
      }),
    });
    return (req) => handlers.get(IPC.invoke.agentUndoContextRebuild)(req);
  };
  assert.deepEqual(await mk(checkpoint("c-u1", "context_restore"))({ sessionId: "s1" }), { accepted: true });
  // A rebuild checkpoint landing instead is not evidence the undo applied.
  await assert.rejects(mk(checkpoint("c-r2", "task_flow"))({ sessionId: "s1" }), /sidecar RPC timeout/);
  // Nothing landed: the deadline is reported, not settled.
  await assert.rejects(mk(checkpoint("c-r1", "task_flow"))({ sessionId: "s1" }), /sidecar RPC timeout/);
});

test("undo non-timeout sidecar error propagates without a reconcile read", async () => {
  const failure = new Error("runtime refused the undo");
  const h = harness({ record: baseRecord(), sidecarError: failure });
  await assert.rejects(h.undo({ sessionId: "s1" }), failure);
  assert.deepEqual(h.hostCalls.map((c) => c.method), ["settings.get", "session.getContextState"]);
});

// --- native-pi boundary -------------------------------------------------------

test("native-pi sessions are refused by prefix before any host or sidecar call", async () => {
  const h = harness({ record: baseRecord() });
  await assert.rejects(h.rebuild({ sessionId: "native-pi:fixture" }), { errorCode: "NATIVE_PI_UNSUPPORTED" });
  await assert.rejects(h.undo({ sessionId: "native-pi:fixture" }), { errorCode: "NATIVE_PI_UNSUPPORTED" });
  assert.deepEqual(h.hostCalls, []);
  assert.deepEqual(h.sidecarCalls, []);
});
