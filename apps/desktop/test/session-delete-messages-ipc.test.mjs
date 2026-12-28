/**
 * The main-process deletion handler crosses three boundaries in order: drain the
 * persistence outbox, ask host-core to delete, then drop the session's queue and
 * live agent. A failed host call must keep both the queue and the agent.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";
import * as historyScopeForward from "../electron/main/ipc/history-scope-forward.ts";
import { ErrorCodes } from "../../../packages/shared/src/errors.ts";
import { IPC, IPC_WHITELIST } from "../../../packages/shared/src/protocol.ts";
const backendRouterModule = await import("../electron/main/remote/backend-router.ts");

function load(relative, imports, globals = {}) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", ...Object.keys(globals), outputText)(
    (id) => {
      assert.ok(Object.hasOwn(imports, id), `unexpected IPC dependency: ${id}`);
      return imports[id];
    },
    module.exports,
    module,
    ...Object.values(globals),
  );
  return module.exports;
}

const shared = { ErrorCodes, IPC, IPC_WHITELIST };
const { registerSessionIpc } = load("../electron/main/ipc/session-ipc.ts", {
  electron: { shell: {} },
  "node:fs": fs,
  "node:path": path,
  "@pi-desktop/shared": shared,
  "../importers": {},
  "./history-scope-forward": historyScopeForward,
  "../services/session-collaboration": { readSessionCollaboration: async () => ({}) },
  "../bootstrap/remote-hosts.js": { getActiveRemoteHostsBoot: () => null },
"../remote/backend-router": backendRouterModule,
"../remote/backend-router.js": backendRouterModule,
  "../services/session-search": { searchSessionsAcrossSources: async () => ({}) },
});

function harness(hostCall, fence = { remaining: 0, paused: false, failed: 0 }) {
  const handlers = new Map();
  const events = [];
  const sidecarCalls = [];
  const logs = [];
  const host = {
    call: async (method, input) => {
      events.push(`host:${method}`);
      return hostCall(method, input);
    },
  };
  const sidecar = {
    clearProjectInstructionRoot: (id) => events.push(`clearProject:${id}`),
    clearVendorAuthBindings: (id) => events.push(`clearVendor:${id}`),
    call: async (method, input) => {
      sidecarCalls.push({ method, input });
      events.push(`sidecar:${method}`);
      return { ok: true };
    },
  };
  registerSessionIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => sidecar,
    dataDir: "/tmp",
    activeTurns: new Map(),
    sessionProjects: new Map(),
    persistenceOutbox: {
      // The deletion barrier is session-scoped: it waits for the queued appends
      // of the session being deleted, not for the whole application queue.
      waitForSession: async (sessionId, getHost) => {
        events.push(`fence:${sessionId}`);
        assert.equal(getHost(), host);
        return { ...fence };
      },
      dropSession: async (id) => events.push(`drop:${id}`),
    },
    logger: {
      app: (area, level, event, data) => logs.push({ area, level, event, data }),
    },
    plugins: { broadcastEvent: () => undefined },
    sessionCapabilityContext: async () => ({ providers: [], defaults: {} }),
    enrichSession: (value) => value,
    acquireSessionOperation: async () => () => undefined,
    stripWinLongPrefix: (value) => value,
  });
  return {
    events,
    logs,
    sidecarCalls,
    handle: handlers.get(IPC.invoke.sessionDeleteMessages),
    optionsHandle: handlers.get(IPC.invoke.sessionDeleteMessageOptions),
  };
}

const deleted = {
  ok: true,
  sessionId: "session-1",
  deletedIds: ["u2", "t2", "a2"],
  keptCount: 4,
  lastSeq: 4,
};

test("the deletion channel is registered and whitelisted", () => {
  assert.ok(IPC_WHITELIST.has(IPC.invoke.sessionDeleteMessages));
  assert.equal(typeof harness(async () => deleted).handle, "function");
});

test("a successful deletion fences the session, calls the host, drops, and disposes", async () => {
  const h = harness(async () => ({ ...deleted }));
  await h.handle({ sessionId: "session-1", messageId: "u2" });
  assert.deepEqual(h.events, [
    "fence:session-1",
    "host:session.deleteMessages",
    "drop:session-1",
    "clearProject:session-1",
    "clearVendor:session-1",
    "sidecar:agent.disposeSession",
  ]);
  assert.deepEqual(h.logs, [], "a complete fence reports nothing");
  assert.deepEqual(h.sidecarCalls, [
    { method: "agent.disposeSession", input: { sessionId: "session-1" } },
  ]);
});

test("the host receives exactly the two ids and the result passes through", async () => {
  const calls = [];
  const h = harness(async (method, input) => {
    calls.push({ method, input });
    return { ...deleted };
  });
  const result = await h.handle({ sessionId: "session-1", messageId: "u2" });
  assert.deepEqual(result, deleted);
  assert.deepEqual(calls, [
    { method: "session.deleteMessages", input: { sessionId: "session-1", messageId: "u2" } },
  ]);
});

test("a failed host call keeps the outbox and the live agent", async () => {
  const h = harness(async () => {
    throw Object.assign(new Error("session messages cannot be deleted"), {
      errorCode: "PERMISSION_DENIED",
    });
  });
  await assert.rejects(
    () => h.handle({ sessionId: "session-1", messageId: "u1" }),
    { message: "session messages cannot be deleted" },
  );
  assert.deepEqual(h.events, ["fence:session-1", "host:session.deleteMessages"]);
  assert.equal(h.sidecarCalls.length, 0);
});

test("a fence that cannot finish still deletes and reports what is pending", async () => {
  // A paused host leaves this session's rows queued. The delete still happens:
  // it removes the rows either way, and refusing the user action because a
  // write is stuck would be a new failure mode rather than a safety barrier.
  const h = harness(async () => ({ ...deleted }), {
    remaining: 2,
    paused: true,
    failed: 0,
  });
  await h.handle({ sessionId: "session-1", messageId: "u2" });
  assert.deepEqual(h.events, [
    "fence:session-1",
    "host:session.deleteMessages",
    "drop:session-1",
    "clearProject:session-1",
    "clearVendor:session-1",
    "sidecar:agent.disposeSession",
  ]);
  assert.deepEqual(h.logs, [
    {
      area: "persistence",
      level: "warn",
      event: "message deletion outbox fence incomplete",
      data: { sessionId: "session-1", data: { pending: 2, failed: 0, paused: true } },
    },
  ]);
});

test("a native session is rejected before the outbox or host is touched", async () => {
  const h = harness(async () => assert.fail("native deletion must not reach the host"));
  await assert.rejects(
    () => h.handle({ sessionId: "native-pi:fixture", messageId: "u1" }),
    (error) => error.errorCode === ErrorCodes.INVALID_ARGUMENT,
  );
  assert.deepEqual(h.events, []);
});

test("a remote session cannot invoke the local deletion channel", () => {
  const safety = load("../src/lib/remote-ipc-safety.ts", {
    "@pi-desktop/shared": shared,
    i18next: { default: { t: (key) => key } },
  });
  assert.throws(
    () => safety.guardRemoteInvocation(IPC.invoke.sessionDeleteMessages, {
      sessionId: "remote:host:session",
      messageId: "u1",
    }),
    (error) => error.code === "CAPABILITY_UNAVAILABLE",
  );
  assert.doesNotThrow(
    () => safety.guardRemoteInvocation(IPC.invoke.sessionDeleteMessages, {
      sessionId: "session-1",
      messageId: "u1",
    }),
  );
});

test("scope after maps to the scoped host method and is forwarded exactly", async () => {
  const calls = [];
  const h = harness(async (method, input) => {
    calls.push({ method, input });
    return { ...deleted };
  });
  await h.handle({ sessionId: "session-1", messageId: "u2", scope: "after" });
  assert.deepEqual(calls, [
    { method: "session.deleteMessagesScoped", input: { sessionId: "session-1", messageId: "u2", scope: "after" } },
  ]);
  assert.deepEqual(h.events, [
    "fence:session-1",
    "host:session.deleteMessagesScoped",
    "drop:session-1",
    "clearProject:session-1",
    "clearVendor:session-1",
    "sidecar:agent.disposeSession",
  ]);
});

test("scope revision forwards expectedRevision", async () => {
  const calls = [];
  const h = harness(async (method, input) => {
    calls.push({ method, input });
    return { ...deleted };
  });
  await h.handle({ sessionId: "session-1", messageId: "u2", scope: "revision", expectedRevision: 2 });
  assert.deepEqual(calls, [
    {
      method: "session.deleteMessagesScoped",
      input: { sessionId: "session-1", messageId: "u2", scope: "revision", expectedRevision: 2 },
    },
  ]);
});

test("invalid scope and revision combinations are rejected before the fence or host delete", async () => {
  const invalid = [
    { sessionId: "session-1", messageId: "u2", scope: "everything" },
    { sessionId: "session-1", messageId: "u2", scope: null },
    { sessionId: "session-1", messageId: "u2", scope: "revision" },
    { sessionId: "session-1", messageId: "u2", scope: "revision", expectedRevision: 0 },
    { sessionId: "session-1", messageId: "u2", scope: "revision", expectedRevision: 1.5 },
    { sessionId: "session-1", messageId: "u2", scope: "revision", expectedRevision: "2" },
    { sessionId: "session-1", messageId: "u2", scope: "turn", expectedRevision: 2 },
    { sessionId: "session-1", messageId: "u2", scope: "after", expectedRevision: 2 },
    { sessionId: "session-1", messageId: "u2", expectedRevision: 2 },
    { sessionId: "", messageId: "u2", scope: "after" },
    { sessionId: "session-1", messageId: " ", scope: "after" },
    { sessionId: 42, messageId: "u2", scope: "after" },
  ];
  for (const input of invalid) {
    const h = harness(async () => assert.fail("an invalid payload must not reach the host"));
    await assert.rejects(
      () => h.handle(input),
      (error) => error.errorCode === ErrorCodes.INVALID_ARGUMENT,
    );
    assert.deepEqual(h.events, [], `no fence or host call for ${JSON.stringify(input)}`);
  }
});

test("an explicit turn scope also maps to the scoped host method", async () => {
  const calls = [];
  const h = harness(async (method, input) => {
    calls.push({ method, input });
    return { ...deleted };
  });
  await h.handle({ sessionId: "session-1", messageId: "u2", scope: "turn" });
  assert.deepEqual(calls, [
    { method: "session.deleteMessagesScoped", input: { sessionId: "session-1", messageId: "u2", scope: "turn" } },
  ]);
});

test("a host without the scoped method rejects the call without dropping the outbox or agent", async () => {
  const h = harness(async (method) => {
    assert.equal(method, "session.deleteMessagesScoped");
    throw Object.assign(new Error(`method not found: ${method}`), {
      errorCode: "METHOD_NOT_FOUND",
    });
  });
  for (const input of [
    { sessionId: "session-1", messageId: "u2", scope: "turn" },
    { sessionId: "session-1", messageId: "u2", scope: "after" },
    { sessionId: "session-1", messageId: "u2", scope: "revision", expectedRevision: 2 },
  ]) {
    await assert.rejects(() => h.handle(input), { message: /method not found/ });
  }
  assert.deepEqual(h.events, [
    "fence:session-1",
    "host:session.deleteMessagesScoped",
    "fence:session-1",
    "host:session.deleteMessagesScoped",
    "fence:session-1",
    "host:session.deleteMessagesScoped",
  ]);
  assert.equal(h.sidecarCalls.length, 0);
});

const optionsResult = {
  ok: true,
  sessionId: "session-1",
  messageId: "u2",
  scopes: ["turn"],
  revisionCount: 1,
  activeRevision: 1,
};

test("the delete-options channel fences, forwards exactly the two ids, and returns the host answer without dropping or disposing", async () => {
  const calls = [];
  const h = harness(async (method, input) => {
    calls.push({ method, input });
    return { ...optionsResult };
  });
  assert.ok(IPC_WHITELIST.has(IPC.invoke.sessionDeleteMessageOptions));
  const result = await h.optionsHandle({ sessionId: "session-1", messageId: "u2" });
  assert.deepEqual(result, optionsResult);
  assert.deepEqual(calls, [
    { method: "session.deleteMessageOptions", input: { sessionId: "session-1", messageId: "u2" } },
  ]);
  assert.deepEqual(h.events, ["fence:session-1", "host:session.deleteMessageOptions"], "read-only: no drop, no dispose");
  assert.equal(h.sidecarCalls.length, 0);
});

test("delete-option payloads with scope fields or bad ids are rejected before fence or host", async () => {
  for (const input of [
    { sessionId: "session-1", messageId: "u2", scope: "turn" },
    { sessionId: "session-1", messageId: "u2", expectedRevision: 1 },
    { sessionId: "session-1", messageId: "u2", extra: true },
    { sessionId: "", messageId: "u2" },
    { sessionId: "session-1", messageId: " " },
    { sessionId: 42, messageId: "u2" },
    null,
  ]) {
    const h = harness(async () => assert.fail("an invalid options payload must not reach the host"));
    await assert.rejects(
      () => h.optionsHandle(input),
      (error) => error.errorCode === ErrorCodes.INVALID_ARGUMENT,
    );
    assert.deepEqual(h.events, [], `no fence or host call for ${JSON.stringify(input)}`);
  }
});

test("an older host without deleteMessageOptions rejects observably, with no fallback call", async () => {
  const methods = [];
  const h = harness(async (method) => {
    methods.push(method);
    throw Object.assign(new Error(`method not found: ${method}`), { errorCode: "METHOD_NOT_FOUND" });
  });
  await assert.rejects(() => h.optionsHandle({ sessionId: "session-1", messageId: "u2" }), { message: /method not found/ });
  assert.deepEqual(methods, ["session.deleteMessageOptions"], "exactly one host call, never a guessed legacy substitute");
  assert.deepEqual(h.events, ["fence:session-1", "host:session.deleteMessageOptions"]);
});

test("a native session is rejected from the options channel before fence or host", async () => {
  const h = harness(async () => assert.fail("native options must not reach the host"));
  await assert.rejects(
    () => h.optionsHandle({ sessionId: "native-pi:fixture", messageId: "u1" }),
    (error) => error.errorCode === ErrorCodes.INVALID_ARGUMENT,
  );
  assert.deepEqual(h.events, []);
});

test("a remote session cannot invoke the local delete-options channel", () => {
  const safety = load("../src/lib/remote-ipc-safety.ts", {
    "@pi-desktop/shared": shared,
    i18next: { default: { t: (key) => key } },
  });
  assert.throws(
    () => safety.guardRemoteInvocation(IPC.invoke.sessionDeleteMessageOptions, {
      sessionId: "remote:host:session",
      messageId: "u1",
    }),
    (error) => error.code === "CAPABILITY_UNAVAILABLE",
  );
});
