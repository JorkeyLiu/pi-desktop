/**
 * Opening an existing session seeds the announcement allocator.
 *
 * Normal open goes through `sessionGet` (main read, prefetch, scoped delegate
 * read, empty-window reread), not `sessionOpen`. After a main-process restart
 * the allocator starts at `next=1`; without a seed on this path the first
 * resume row reuses small coordinates and the coordinate-ordered transcript
 * places it above rows already stamped with large coordinates. These tests
 * drive the real IPC handlers with a fake host whose durable transcript max
 * is 41 (seed 42) and assert the next live row the allocator stamps.
 */
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import ts from "typescript";
import * as historyScopeForward from "../electron/main/ipc/history-scope-forward.ts";
import { ErrorCodes } from "../../../packages/shared/src/errors.ts";
import { IPC, IPC_WHITELIST } from "../../../packages/shared/src/protocol.ts";
import { createAnnouncementAllocator } from "../../../packages/shared/src/announcement-order.ts";
const backendRouterModule = await import("../electron/main/remote/backend-router.ts");

function load(relative, imports) {
  const file = new URL(relative, import.meta.url);
  const { outputText } = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    fileName: file.pathname,
  });
  const module = { exports: {} };
  new Function("require", "exports", "module", outputText)(
    (id) => {
      assert.ok(Object.hasOwn(imports, id), `unexpected IPC dependency: ${id}`);
      return imports[id];
    },
    module.exports,
    module,
  );
  return module.exports;
}

// The real allocator (the single implementation in @pi-desktop/shared), so
// the assertion below reads the coordinate a resumed row would actually
// carry after the handler ran.

const shared = { ErrorCodes, IPC, IPC_WHITELIST };

const HISTORICAL_MAX = 41;
const SEED = HISTORICAL_MAX + 1;

function harness() {
  const allocator = createAnnouncementAllocator();
  shared.announcementAllocator = allocator;
  // Re-load registration against this test's allocator instance.
  const { registerSessionIpc: register } = load("../electron/main/ipc/session-ipc.ts", {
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
  const handlers = new Map();
  const calls = [];
  const host = {
    call: async (method, input) => {
      calls.push({ method, input });
      if (method === "session.announceSeed") return { seed: SEED };
      if (method === "session.fork") {
        return {
          session: {
            id: "fork-1",
            title: "Fork",
            messages: [
              { id: "h1", role: "assistant", content: "old", announceOrder: 40, createdAt: "2026-01-01T00:00:00.000Z" },
              { id: "h2", role: "assistant", content: "older tail", announceOrder: HISTORICAL_MAX, createdAt: "2026-01-01T00:00:01.000Z" },
            ],
          },
        };
      }
      return {
        session: {
          id: input.id,
          title: "Conversation",
          messages: [
            { id: "h1", role: "assistant", content: "old", announceOrder: 40, createdAt: "2026-01-01T00:00:00.000Z" },
            { id: "h2", role: "assistant", content: "older tail", announceOrder: HISTORICAL_MAX, createdAt: "2026-01-01T00:00:01.000Z" },
          ],
        },
      };
    },
  };
  register({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => null,
    dataDir: "/tmp",
    activeTurns: new Map(),
    sessionProjects: new Map(),
    persistenceOutbox: {
      waitForSession: async () => ({ remaining: 0, paused: false, failed: 0 }),
      flush: async () => {},
      dropSession: async () => {},
    },
    logger: { app: () => {} },
    plugins: { broadcastEvent: () => {} },
    sessionCapabilityContext: async () => ({ providers: [], defaults: {} }),
    enrichSession: (value) => value,
    acquireSessionOperation: async () => () => {},
    stripWinLongPrefix: (value) => value,
  });
  return { allocator, handlers, calls };
}

const resumeEnvelope = (sessionId, toolCallId) => ({
  sessionId,
  ts: Date.parse("2026-01-01T00:01:00.000Z"),
  event: { type: "tool_start", toolCallId, toolName: "Task", args: { resume: "d1" } },
});

test("the sessionGet channel is registered", () => {
  const { handlers } = harness();
  assert.equal(typeof handlers.get(IPC.invoke.sessionGet), "function");
});

test("a plain sessionGet after a restart seeds the allocator above the durable max", async () => {
  const { allocator, handlers, calls } = harness();
  const get = handlers.get(IPC.invoke.sessionGet);
  await get({ id: "s1" });
  assert.deepEqual(
    calls.map((entry) => entry.method),
    ["session.get", "session.announceSeed"],
    "the read seeds from the host seed RPC before it answers",
  );
  const resumed = allocator.attach(resumeEnvelope("s1", "call-resume"));
  assert.equal(resumed.announceOrder, SEED);
  assert.ok(resumed.announceOrder > HISTORICAL_MAX, "the resume coordinate is monotonic after restart");
});

test("scoped, bounded and prefetch-shaped sessionGet reads all seed the same way", async () => {
  for (const input of [
    { id: "s1", messageLimit: 1 },
    { id: "s1", historyScope: { kind: "main" } },
    { id: "s1", historyScope: { kind: "delegation", id: "d1" }, announceOrder: true },
    "s1",
  ]) {
    const { allocator, handlers, calls } = harness();
    await handlers.get(IPC.invoke.sessionGet)(input);
    assert.ok(
      calls.some((entry) => entry.method === "session.announceSeed"),
      `seed RPC reached for ${JSON.stringify(input)}`,
    );
    const resumed = allocator.attach(resumeEnvelope("s1", "call-resume"));
    assert.ok(
      resumed.announceOrder > HISTORICAL_MAX,
      `resume after ${JSON.stringify(input)} stamps above the durable max, got ${resumed.announceOrder}`,
    );
  }
});

test("a forked session is seeded from the fork's copied history before it answers", async () => {
  const { allocator, handlers, calls } = harness();
  const fork = handlers.get(IPC.invoke.sessionFork);
  assert.equal(typeof fork, "function");
  await fork({ sessionId: "s1" });
  assert.deepEqual(
    calls.map((entry) => entry.method),
    ["session.fork", "session.announceSeed"],
    "the fork seeds the child session it just created",
  );
  assert.deepEqual(calls.at(-1).input, { id: "fork-1" });
  const resumed = allocator.attach(resumeEnvelope("fork-1", "call-resume"));
  assert.ok(
    resumed.announceOrder > HISTORICAL_MAX,
    `resume in the fork stamps above the copied max, got ${resumed.announceOrder}`,
  );
});

test("sessionOpen performs no transcript fetch beyond the read that serves it", async () => {
  const { handlers, calls } = harness();
  const open = handlers.get(IPC.invoke.sessionOpen);
  assert.equal(typeof open, "function");
  await open("s1");
  assert.deepEqual(
    calls.map((entry) => entry.method),
    ["session.get", "session.announceSeed"],
    "open seeds from the durable max without any hydration fetch",
  );
  const reads = calls.filter((entry) => entry.method === "session.get");
  assert.equal(reads.length, 1, "exactly one transcript read serves the open");
  assert.equal(reads[0].input.messageAround, undefined, "no by-id hydration lookup on the open path");
  assert.equal(reads[0].input.messageBefore, undefined, "no whole-history paging on the open path");
});
