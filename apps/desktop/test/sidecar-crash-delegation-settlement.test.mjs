import { register } from "node:module";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  trackExecutingDelegations,
  takeExecutingDelegationSessions,
  emptyAgentStatus,
} = await import("../electron/main/runtime/sidecar-crash-settlement.ts");

const sidecarSource = await readFile(new URL("../electron/main/runtime/sidecar.ts", import.meta.url), "utf8");

const status = (sessionId, executingDelegationIds) => ({
  sessionId,
  ts: 1,
  event: {
    type: "status",
    status: { sessionId, isRunning: false, pendingToolConfirmations: 0, executingDelegationIds },
  },
});

test("tracks executing delegations from status events, per session", () => {
  const tracked = new Map();
  trackExecutingDelegations(tracked, status("root-a", ["leaf-1", "leaf-2"]));
  trackExecutingDelegations(tracked, status("root-b", ["leaf-3"]));
  assert.deepEqual([...tracked.get("root-a")].sort(), ["leaf-1", "leaf-2"]);
  assert.deepEqual([...tracked.get("root-b")], ["leaf-3"]);
  // A later status replaces the set wholesale: it is the runtime's authority.
  trackExecutingDelegations(tracked, status("root-a", ["leaf-2"]));
  assert.deepEqual([...tracked.get("root-a")], ["leaf-2"]);
  // Empty authority clears the session.
  trackExecutingDelegations(tracked, status("root-a", []));
  assert.equal(tracked.has("root-a"), false);
});

test("non-status events and malformed statuses never invent executing work", () => {
  const tracked = new Map();
  trackExecutingDelegations(tracked, { sessionId: "root", ts: 1, event: { type: "message_start" } });
  trackExecutingDelegations(tracked, { sessionId: "root", ts: 1, event: { type: "status" } });
  trackExecutingDelegations(tracked, { sessionId: "root", ts: 1, event: { type: "status", status: { executingDelegationIds: "leaf-1" } } });
  trackExecutingDelegations(tracked, { sessionId: "", ts: 1, event: { type: "status", status: { executingDelegationIds: ["leaf-1"] } } });
  assert.equal(tracked.size, 0);
});

test("take returns only sessions with executing work and clears the tracker (single settlement)", () => {
  const tracked = new Map();
  trackExecutingDelegations(tracked, status("idle-root", ["leaf-1"]));
  trackExecutingDelegations(tracked, status("active-root", ["leaf-2"]));
  const taken = takeExecutingDelegationSessions(tracked);
  assert.deepEqual([...taken].sort(), ["active-root", "idle-root"]);
  assert.equal(tracked.size, 0);
  // A second take (e.g. a replacement sidecar's later exit) settles nothing again.
  assert.deepEqual(takeExecutingDelegationSessions(tracked), []);
});

test("emptyAgentStatus is the authoritative no-live-runtime shape", () => {
  assert.deepEqual(emptyAgentStatus("root"), {
    sessionId: "root",
    isRunning: false,
    pendingToolConfirmations: 0,
    executingDelegationIds: [],
  });
});

test("production wiring: status events feed the tracker and unexpected exit resets idle-root executing sessions", () => {
  // The event path tracks every status envelope it forwards.
  assert.match(sidecarSource, /trackExecutingDelegations\(/, "sidecar event path must track executing delegations");
  // The exit path takes the tracked sessions and emits the authoritative
  // empty status for each — including sessions with no active root turn
  // (independent user continuations), which settleCrashedSession cannot reach.
  assert.match(sidecarSource, /takeExecutingDelegationSessions\(/, "sidecar exit must take tracked executing sessions");
  assert.match(sidecarSource, /emptyAgentStatus\(/, "sidecar exit must emit the authoritative empty status");
  // The reset rides the existing emit seam, so stale-terminal and
  // announcement-order rules still apply to it.
  assert.match(sidecarSource, /emitAgentEvent\(\{[^}]*type: "status"/s, "reset must go through emitAgentEvent");
});

test("production wiring: frames from a replaced sidecar instance are dropped", () => {
  assert.match(
    sidecarSource,
    /runtimeState\.sidecar && runtimeState\.sidecar !== s/,
    "onNotification must ignore a superseded sidecar instance so its late frames cannot resurrect ghost execution",
  );
});
