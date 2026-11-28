import assert from "node:assert/strict";
import test from "node:test";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const here = dirname(fileURLToPath(import.meta.url));
const mainRoot = join(here, "..", "electron", "main");
const readMain = (rel) => readFileSync(join(mainRoot, rel), "utf8");

const runtimeFiles = [
  "runtime/plans.ts",
  "runtime/lifecycle.ts",
  "runtime/event-persistence.ts",
  "runtime/sidecar.ts",
  "runtime/host.ts",
];

test("startup and turn paths never call the deleted plans.* host RPCs", () => {
  for (const rel of runtimeFiles) {
    const src = readMain(rel);
    assert.doesNotMatch(
      src,
      /plans\.(queuedExecutions|claimExecution|finishExecution|abort)/,
      `${rel} must not reach the removed plans host RPCs`,
    );
  }
});

test("no approved-execution drain/finish state threads through the runtime", () => {
  for (
    const rel of [
      ...runtimeFiles,
      "index.ts",
      "bootstrap/main-state.ts",
      "ipc/agent-ipc.ts",
      "ipc/register.ts",
    ]
  ) {
    const src = readMain(rel);
    assert.doesNotMatch(
      src,
      /drainApprovedPlanExecutions|finishApprovedExecution|approvedExecutionIdsBySession|claimedExecutionSessions|approvedExecutionTurns|pendingExecutionFinishes|approvedExecutionDrain/,
      `${rel} must not thread the removed approved-execution state`,
    );
  }
});

test("plugin tools admit custom primary Agent ids without a plan/goal gate", () => {
  const src = readMain("plugin-runtime.ts");
  assert.doesNotMatch(src, /ctx\?\.mode === "plan"/, "mode gate must stay removed");
  assert.doesNotMatch(src, /ctx\.mode === "goal"/, "mode gate must stay removed");
  assert.doesNotMatch(
    src,
    /is not available in .* mode|is not allowed in .* mode/,
    "plan/goal denial messages must stay removed",
  );
  assert.doesNotMatch(src, /normalizedMode === "plan"/, "legacy mode narrowing must stay removed");
});

test("tool dispatch passes the primary Agent identity through without narrowing", () => {
  const src = readMain("runtime/host.ts");
  assert.match(
    src,
    /typeof q\.mode === "string" \? q\.mode : undefined/,
    "the agent identity echo must stay a plain passthrough",
  );
  assert.doesNotMatch(src, /"agent" \| "plan" \| "goal"/);
});

async function loadPort(t) {
  const server = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)),
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  t.after(() => server.close());
  return server.ssrLoadModule("/electron/main/live-voice/live-work-backend-port.ts");
}

test("desktop session listing maps every record onto the open agent harness", async (t) => {
  const { listLiveWorkSessions } = await loadPort(t);
  const sessions = await listLiveWorkSessions({
    getHost: () => ({
      call: async () => ({
        sessions: [
          { id: "s", source: "desktop", title: "Legacy", mode: "plan" },
          { id: "t", source: "desktop", title: "Current" },
        ],
      }),
    }),
    getSidecar: () => null,
    getRemoteHosts: () => null,
  });
  for (const session of sessions) {
    assert.equal(session.mode, "agent", `desktop record ${session.id} must read as agent`);
  }
});

test("live work submit admits custom Agent ids and rejects only legacy plan/goal", async (t) => {
  const { createLiveWorkBackendPort } = await loadPort(t);
  const port = createLiveWorkBackendPort({
    getHost: () => null,
    getSidecar: () => null,
    getAgentHostBridge: () => null,
    getBackendRouter: () => null,
    getRemoteHosts: () => null,
    requireSelectedSession: async (sessionId) => ({
      id: sessionId,
      source: "desktop",
      title: "Fixture",
      mode: sessionId === "legacy-plan" ? "plan" : "reviewer",
    }),
    requireCallScope: (callId, sessionId) => ({ workspaceIdentity: `${callId}:${sessionId}` }),
    observeTurnTarget: () => null,
  });
  const voiceOrigin = { callId: "call-a", operationId: "operation-a" };
  const submit = (sessionId) =>
    port.submit({
      sessionId,
      text: "fixture request",
      userMessageId: "message-a",
      voiceOrigin,
      idempotencyKey: `${sessionId}:key`,
    });
  // A custom primary Agent id clears admission and fails later on the missing
  // bridge — it must never be rejected as an unsupported mode.
  await assert.rejects(submit("reviewer"), { errorCode: "LIVE_WORK_NOT_READY" });
  // Only a genuine legacy contract mode from an old remote is still refused.
  await assert.rejects(submit("legacy-plan"), { errorCode: "LIVE_WORK_BACKEND_UNSUPPORTED" });
});

test("no shipped main entry point invokes a plans.* host RPC", () => {
  const entryDirs = ["runtime", "bootstrap", "ipc"];
  const entryFiles = ["index.ts"];
  for (const dir of entryDirs) {
    for (const name of readdirSync(join(mainRoot, dir))) {
      if (name.endsWith(".ts")) entryFiles.push(`${dir}/${name}`);
    }
  }
  assert.ok(entryFiles.length > 10, "entry scan must cover the main surface");
  for (const rel of entryFiles) {
    const src = readMain(rel);
    assert.doesNotMatch(
      src,
      /["'`]plans\.[A-Za-z]+/,
      `${rel} must not invoke a removed plans.* host RPC`,
    );
  }
});

test("the Plan UI probe module stays deleted", () => {
  assert.throws(
    () => readMain("plan-ui-probe.ts"),
    /ENOENT/,
    "plan-ui-probe.ts must not be reintroduced",
  );
});
