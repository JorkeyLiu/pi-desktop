/**
 * The chain-membership cursor against a full rebuild at every step of one
 * delegate's evidence: streamed child text and tool output, inert appends,
 * a first child row, a resume, a settling dispatch and a truncation.
 *
 * Equality with the full analysis is the correctness proof; the cached
 * chain's object identity is the observable "no rebuild happened" signal —
 * a rebuild stores a fresh set in the cursor.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const AT = "2026-10-13T00:00:00.000Z";

function message(id, role, content, extra = {}) {
  return { id, role, content, createdAt: AT, ...extra };
}
function task(id, callId, { delegationId, status = "running", resume } = {}) {
  return message(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: delegationId ? "success" : "running",
    toolArgs: { agent: "explorer", task: "brief", ...(resume ? { resume } : {}) },
    ...(delegationId
      ? { toolResult: { details: { delegationId, agent: "explorer", status, startedAt: 1_000 } } }
      : {}),
  });
}
function child(id, content = "Working.", extra = {}) {
  return message(id, "assistant", content, { parentToolCallId: "call-1", ...extra });
}
function childTool(id, output, extra = {}) {
  return message(id, "tool", output, {
    toolName: "Bash",
    toolCallId: "tool-1",
    toolStatus: "running",
    parentToolCallId: "call-1",
    ...extra,
  });
}

test("the incremental chain cursor matches a full rebuild across a live delegate", async () => {
  const server = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { createSubagentChainCache, incrementalSubagentChainCallIds } =
      await server.ssrLoadModule("/src/lib/subagent-index-incremental.ts");
    const { subagentChainCallIds } = await server.ssrLoadModule("/src/lib/subagent-chain.ts");

    const cache = createSubagentChainCache();
    let heldChain;
    const commit = (evidence, delegationId = "d1", { reuse } = {}) => {
      const chain = incrementalSubagentChainCallIds(evidence, delegationId, cache);
      assert.deepEqual(
        [...chain].sort(),
        [...subagentChainCallIds(evidence, delegationId)].sort(),
        "incremental chain must equal the full analysis",
      );
      if (reuse === true) {
        assert.equal(cache.chain, heldChain, "an inert streamed frame must reuse the chain");
      } else if (reuse === false) {
        assert.notEqual(cache.chain, heldChain, "a chain-relevant frame must rebuild");
      }
      heldChain = cache.chain;
      return chain;
    };

    let evidence = [
      message("u1", "user", "go"),
      task("t1", "call-1", { delegationId: "d1" }),
      child("c1", "Start."),
    ];
    assert.deepEqual([...commit(evidence)].sort(), ["call-1"]);

    // Streamed child text: same id, role and parent — chain facts unchanged.
    for (let delta = 1; delta <= 3; delta += 1) {
      evidence = [...evidence.slice(0, -1), child("c1", `Start.${".".repeat(delta)}`)];
      commit(evidence, "d1", { reuse: true });
    }

    // A running child tool republishes output: still not a chain fact.
    evidence = [...evidence, childTool("ct1", "partial output")];
    // The first child tool row append carries a parent, so the cursor rebuilds
    // once rather than guessing whether acceptance moved.
    commit(evidence, "d1", { reuse: false });
    evidence = [...evidence.slice(0, -1), childTool("ct1", "more output")];
    commit(evidence, "d1", { reuse: true });

    // Plain parent text appended after the delegation is inert.
    evidence = [...evidence, message("a2", "assistant", "Waiting.")];
    commit(evidence, "d1", { reuse: true });

    // The dispatch reports completion inside its payload: membership reads
    // neither the reported status nor the counters, so this still reuses.
    evidence = evidence.map((row) =>
      row.id === "t1" ? task("t1", "call-1", { delegationId: "d1", status: "completed" }) : row);
    commit(evidence, "d1", { reuse: true });

    // A resume extends the chain.
    evidence = [...evidence, task("t2", "call-2", { delegationId: "d2", resume: "d1" })];
    const resumed = commit(evidence, "d1", { reuse: false });
    assert.deepEqual([...resumed].sort(), ["call-1", "call-2"]);
    // The same chain is reachable from the continuation's identity.
    commit(evidence, "d2");

    // A replaced middle row whose facts moved takes the full path.
    evidence = evidence.map((row) =>
      row.id === "c1" ? { ...row, parentToolCallId: "call-unknown" } : row);
    commit(evidence, "d1", { reuse: false });

    // Truncation rebuilds rather than guessing a prefix.
    commit(evidence.slice(0, 2), "d1", { reuse: false });
  } finally {
    await server.close();
  }
});

test("history live routing with a shared chain cursor matches the uncached routing", async () => {
  const server = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { createSubagentChainCache } =
      await server.ssrLoadModule("/src/lib/subagent-index-incremental.ts");
    const {
      applySubagentLiveRows,
      createSubagentHistoryEntry,
      subagentLiveActivityRows,
    } = await server.ssrLoadModule("/src/lib/subagent-history.ts");

    const frames = [];
    let live = [message("u1", "user", "go"), task("t1", "call-1", { delegationId: "d1" })];
    frames.push(live);
    for (let delta = 1; delta <= 3; delta += 1) {
      const streamed = child("c1", `Working${".".repeat(delta)}`, { status: "streaming" });
      live = live.some((row) => row.id === "c1")
        ? live.map((row) => (row.id === "c1" ? streamed : row))
        : [...live, streamed];
      frames.push(live);
    }
    live = [...live, task("t2", "call-2", { delegationId: "d2", resume: "d1" })];
    frames.push(live);

    const run = (withCache) => {
      const cache = withCache ? createSubagentChainCache() : undefined;
      let entry = createSubagentHistoryEntry("s1", "d1");
      const activities = [];
      for (const frame of frames) {
        entry = applySubagentLiveRows(entry, frame, undefined, cache) ?? entry;
        activities.push(
          subagentLiveActivityRows(entry, frame, "d1", new Set(), cache).map((row) => row.id),
        );
      }
      return {
        messages: entry.messages.map((row) => row.id),
        context: entry.context.map((row) => row.id),
        activities,
      };
    };
    assert.deepEqual(run(true), run(false));
  } finally {
    await server.close();
  }
});

test("settle, handle-landing and envelope-only delegation shapes match the full build", async () => {
  const server = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const { createSubagentChainCache, incrementalSubagentChainCallIds } =
      await server.ssrLoadModule("/src/lib/subagent-index-incremental.ts");
    const { subagentChainCallIds } = await server.ssrLoadModule("/src/lib/subagent-chain.ts");

    let cache = createSubagentChainCache();
    let heldChain;
    const commit = (evidence, delegationId = "d1", { reuse } = {}) => {
      const chain = incrementalSubagentChainCallIds(evidence, delegationId, cache);
      assert.deepEqual(
        [...chain].sort(),
        [...subagentChainCallIds(evidence, delegationId)].sort(),
        "incremental chain must equal the full analysis",
      );
      if (reuse === true) {
        assert.equal(cache.chain, heldChain, "an inert streamed frame must reuse the chain");
      } else if (reuse === false) {
        assert.notEqual(cache.chain, heldChain, "a chain-relevant frame must rebuild");
      }
      heldChain = cache.chain;
      return chain;
    };
    const reset = () => {
      cache = createSubagentChainCache();
      heldChain = undefined;
    };
    const taskRow = (id, callId, extra = {}) =>
      message(id, "tool", "", {
        toolName: "Task",
        toolCallId: callId,
        toolArgs: { agent: "explorer", task: "brief" },
        ...extra,
      });

    // Settle running -> error at the same position: the toolStatus fact moves.
    reset();
    let evidence = [message("u1", "user", "go"), taskRow("t9", "call-9", { toolStatus: "running" })];
    assert.deepEqual([...commit(evidence, "call-9")].sort(), ["call-9"]);
    evidence = [evidence[0], taskRow("t9", "call-9", { toolStatus: "error" })];
    assert.deepEqual([...commit(evidence, "call-9", { reuse: false })].sort(), []);

    // Settle running -> success with a recorded handle: status and both
    // delegation extractions move, and the chain follows the new identity.
    reset();
    evidence = [message("u1", "user", "go"), taskRow("t9", "call-9", { toolStatus: "running" })];
    commit(evidence, "call-9");
    evidence = [
      evidence[0],
      taskRow("t9", "call-9", {
        toolStatus: "success",
        toolResult: { details: { delegationId: "d9", agent: "explorer", status: "running", startedAt: 1_000 } },
      }),
    ];
    assert.deepEqual([...commit(evidence, "call-9", { reuse: false })].sort(), ["call-9"]);
    assert.deepEqual([...commit(evidence, "d9")].sort(), ["call-9"]);

    // Handle landing at the same row position: delegationId goes undefined ->
    // value, so a query for the delegation must rebuild and then resolve a
    // resume that names it.
    reset();
    evidence = [message("u1", "user", "go"), taskRow("t1", "call-1", { toolStatus: "running" })];
    assert.deepEqual([...commit(evidence, "d1")].sort(), []);
    evidence = [evidence[0], task("t1", "call-1", { delegationId: "d1" })];
    assert.deepEqual([...commit(evidence, "d1", { reuse: false })].sort(), ["call-1"]);
    evidence = [...evidence, task("t2", "call-2", { delegationId: "d2", resume: "d1" })];
    assert.deepEqual([...commit(evidence, "d1", { reuse: false })].sort(), ["call-1", "call-2"]);

    // Envelope-only delegationId, no details: delegationIdForMessage reads the
    // top-level field, but the resume map is built only from details, so the
    // full build does not link the resume. Moving the same id into details at
    // the same position (same toolStatus, same delegationIdForMessage) must
    // still rebuild — the details-path extraction is a chain fact too.
    reset();
    const envelopeOnly = taskRow("t1", "call-1", {
      toolStatus: "success",
      toolResult: { delegationId: "d1", agent: "explorer" },
    });
    const resumeRow = task("t2", "call-2", { delegationId: "d2", resume: "d1" });
    evidence = [message("u1", "user", "go"), envelopeOnly, resumeRow];
    assert.deepEqual([...commit(evidence, "d1")].sort(), ["call-1"]);
    const detailsShape = taskRow("t1", "call-1", {
      toolStatus: "success",
      toolResult: { details: { delegationId: "d1", agent: "explorer", status: "running", startedAt: 1_000 } },
    });
    evidence = [evidence[0], detailsShape, resumeRow];
    assert.deepEqual([...commit(evidence, "d1", { reuse: false })].sort(), ["call-1", "call-2"]);
  } finally {
    await server.close();
  }
});
