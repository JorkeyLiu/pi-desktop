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
    // The Task call is settled (it carries its delegation handle), so a first
    // child row under it cannot move acceptance or any resume edge: the
    // cursor reuses the settled chain instead of rebuilding.
    commit(evidence, "d1", { reuse: true });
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

test("evidence with inserted settled-parent children reuses membership and keeps live routing order", async () => {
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
    const { applySubagentLiveRows, createSubagentHistoryEntry } =
      await server.ssrLoadModule("/src/lib/subagent-history.ts");
    const run = (useCache) => {
      const cache = useCache ? createSubagentChainCache() : undefined;
      let entry = createSubagentHistoryEntry("s1", "d1");
      const frames = [];
      frames.push([message("u1", "user", "go"), task("t1", "call-1", { delegationId: "d1" })]);
      frames.push([...frames[0], child("c1", "one"), childTool("ct1", "out")]);
      frames.push([...frames[1], child("c2", "two")]);
      frames.push([...frames[2].slice(0, -1), { ...child("c2", "two"), status: "complete" }]);
      const steps = [];
      for (const frame of frames) {
        entry = applySubagentLiveRows(entry, frame, undefined, cache) ?? entry;
        const evidence = [...entry.context, ...entry.messages, ...frame];
        const chain = cache
          ? incrementalSubagentChainCallIds(evidence, "d1", cache)
          : subagentChainCallIds(evidence, "d1");
        assert.deepEqual([...chain].sort(), [...subagentChainCallIds(evidence, "d1")].sort());
        steps.push({ ids: entry.messages.map((row) => row.id), chain: [...chain].sort() });
      }
      return steps;
    };
    const cachedRun = run(true);
    assert.deepEqual(cachedRun.map((s) => s.ids), run(false).map((s) => s.ids));
    assert.deepEqual(cachedRun.at(-1).ids, ["c1", "ct1", "c2"]);
    assert.deepEqual(cachedRun.at(-1).chain, ["call-1"]);
    const cache = createSubagentChainCache();
    let chainObject;
    const commit = (evidence, reuse) => {
      const chain = incrementalSubagentChainCallIds(evidence, "d1", cache);
      assert.deepEqual([...chain].sort(), [...subagentChainCallIds(evidence, "d1")].sort());
      if (reuse === true) assert.equal(cache.chain, chainObject, "proven insertion must reuse");
      if (reuse === false) assert.notEqual(cache.chain, chainObject, "unproven insertion must rebuild");
      chainObject = cache.chain;
      return chain;
    };
    let evidence = [
      message("u1", "user", "go"),
      task("t1", "call-1", { delegationId: "d1" }),
      message("a1", "assistant", "tail"),
    ];
    assert.deepEqual([...commit(evidence)].sort(), ["call-1"]);
    evidence = [evidence[0], evidence[1], child("c-mid", "inserted before tail"), evidence[2]];
    commit(evidence, true);
    evidence = [evidence[0], evidence[1], { ...evidence[2], parentToolCallId: "call-x" }, evidence[3]];
    commit(evidence, false);
    evidence = [...evidence, task("t2", "call-2", { delegationId: "d2", resume: "d1" })];
    assert.deepEqual([...commit(evidence, false)].sort(), ["call-1", "call-2"]);
  } finally {
    await server.close();
  }
});

test("child-run facts and unsettled-parent evidence never reuse a stale chain", async () => {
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
    const { applySubagentLiveRows, createSubagentHistoryEntry } =
      await server.ssrLoadModule("/src/lib/subagent-history.ts");

    const rejectedResume = message("t2", "tool", "", {
      toolName: "Task",
      toolCallId: "call-2",
      toolStatus: "error",
      toolArgs: { agent: "explorer", task: "brief", resume: "d1" },
    });
    const factsRow = (id, extra = {}) =>
      message(id, "tool", "", {
        toolName: "Bash",
        toolCallId: "call-2",
        toolStatus: "running",
        parentToolCallId: "call-1",
        childRunFacts: { hasRunFacts: true, hasAnswer: false },
        ...extra,
      });
    const setup = () => {
      const cache = createSubagentChainCache();
      let chainObject;
      const commit = (evidence, reuse) => {
        const chain = incrementalSubagentChainCallIds(evidence, "d1", cache);
        assert.deepEqual(
          [...chain].sort(),
          [...subagentChainCallIds(evidence, "d1")].sort(),
          "incremental chain must equal the full analysis",
        );
        if (reuse === true) assert.equal(cache.chain, chainObject, "proven evidence must reuse");
        if (reuse === false) assert.notEqual(cache.chain, chainObject, "unproven evidence must rebuild");
        chainObject = cache.chain;
        return chain;
      };
      return { commit };
    };
    const base = () => [
      message("u1", "user", "go"),
      task("t1", "call-1", { delegationId: "d1" }),
      rejectedResume,
    ];

    // Inserted facts row aliasing the rejected call: its own toolCallId is
    // child-presence evidence for call-2, so acceptance flips and the chain
    // extends — with a settled parent present and with no parent at all.
    for (const inserted of [factsRow("f1"), factsRow("f1", { parentToolCallId: undefined })]) {
      const { commit } = setup();
      let evidence = base();
      assert.deepEqual([...commit(evidence)].sort(), ["call-1"]);
      evidence = [...evidence, inserted];
      assert.deepEqual([...commit(evidence, false)].sort(), ["call-1", "call-2"]);
    }

    // A replaced ordinary row gaining hasRunFacts flips the same acceptance.
    {
      const { commit } = setup();
      const quiet = factsRow("f1", { childRunFacts: { hasRunFacts: false, hasAnswer: false } });
      let evidence = [...base(), quiet];
      assert.deepEqual([...commit(evidence)].sort(), ["call-1"]);
      evidence = [...evidence.slice(0, -1), factsRow("f1")];
      assert.deepEqual([...commit(evidence, false)].sort(), ["call-1", "call-2"]);
    }
    // A replaced Task row gaining hasRunFacts is accepted by its own facts.
    {
      const { commit } = setup();
      let evidence = base();
      assert.deepEqual([...commit(evidence)].sort(), ["call-1"]);
      evidence = [
        evidence[0],
        evidence[1],
        { ...rejectedResume, childRunFacts: { hasRunFacts: true, hasAnswer: false } },
      ];
      assert.deepEqual([...commit(evidence, false)].sort(), ["call-1", "call-2"]);
    }

    // First ordinary child under the unsettled error Task rebuilds and extends.
    {
      const { commit } = setup();
      let evidence = base();
      assert.deepEqual([...commit(evidence)].sort(), ["call-1"]);
      evidence = [...evidence, child("c2", "first child", { parentToolCallId: "call-2" })];
      assert.deepEqual([...commit(evidence, false)].sort(), ["call-1", "call-2"]);
    }

    // Settled-but-not-in-chain parent: ordinary child reuses; a facts row
    // aliasing call-2 under it still rebuilds.
    {
      const { commit } = setup();
      let evidence = [...base(), task("t3", "call-3", { delegationId: "d3" })];
      assert.deepEqual([...commit(evidence)].sort(), ["call-1"]);
      evidence = [...evidence, child("c3", "other chain child", { parentToolCallId: "call-3" })];
      assert.deepEqual([...commit(evidence, true)].sort(), ["call-1"]);
      evidence = [...evidence, factsRow("f3", { parentToolCallId: "call-3" })];
      assert.deepEqual([...commit(evidence, false)].sort(), ["call-1", "call-2"]);
    }

    // Ordinary tool row aliasing call-2 (no facts) and a duplicate-id child
    // under the settled chain parent stay membership-inert and reuse.
    {
      const { commit } = setup();
      let evidence = [...base(), child("dup", "first")];
      assert.deepEqual([...commit(evidence)].sort(), ["call-1"]);
      evidence = [
        ...evidence,
        message("ct-alias", "tool", "out", {
          toolName: "Bash",
          toolCallId: "call-2",
          toolStatus: "running",
          parentToolCallId: "call-1",
        }),
      ];
      assert.deepEqual([...commit(evidence, true)].sort(), ["call-1"]);
      evidence = [...evidence, child("dup", "duplicate id child")];
      assert.deepEqual([...commit(evidence, true)].sort(), ["call-1"]);
    }

    // Public-path ownership: the facts frame must route the rejected resume
    // Task row into the entry context, exactly as the uncached path does.
    const run = (useCache) => {
      const cache = useCache ? createSubagentChainCache() : undefined;
      let entry = createSubagentHistoryEntry("s1", "d1");
      const frame1 = base();
      entry = applySubagentLiveRows(entry, frame1, undefined, cache) ?? entry;
      const frame2 = [...frame1, factsRow("f1")];
      entry = applySubagentLiveRows(entry, frame2, undefined, cache) ?? entry;
      return {
        context: entry.context.map((row) => row.id),
        messages: entry.messages.map((row) => row.id),
      };
    };
    const cachedRun = run(true);
    assert.deepEqual(cachedRun, run(false));
    assert.deepEqual(cachedRun.context, ["t1", "t2"]);
    assert.ok(cachedRun.messages.includes("f1"));
  } finally {
    await server.close();
  }
});

test("a first child under a previously unaccepted call rebuilds, whoever names the parent", async () => {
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
    const { applySubagentLiveRows, createSubagentHistoryEntry } =
      await server.ssrLoadModule("/src/lib/subagent-history.ts");

    const setup = () => {
      const cache = createSubagentChainCache();
      let chainObject;
      const commit = (evidence, reuse) => {
        const chain = incrementalSubagentChainCallIds(evidence, "d1", cache);
        assert.deepEqual(
          [...chain].sort(),
          [...subagentChainCallIds(evidence, "d1")].sort(),
          "incremental chain must equal the full analysis",
        );
        if (reuse === true) assert.equal(cache.chain, chainObject, "proven evidence must reuse");
        if (reuse === false) assert.notEqual(cache.chain, chainObject, "unproven evidence must rebuild");
        chainObject = cache.chain;
        return chain;
      };
      return { commit };
    };
    const errorTask = (id, callId, extra = {}) =>
      message(id, "tool", "", {
        toolName: "Task",
        toolCallId: callId,
        toolStatus: "error",
        toolArgs: { agent: "explorer", task: "brief" },
        ...extra,
      });

    // Probe D: call-2 sits in chain(d1) only through call-1's backward bare
    // resume edge, yet it is an unaccepted failed start resuming d9. Its
    // first child accepts it, and the canonical chain gains call-9.
    {
      const { commit } = setup();
      const evidence0 = [
        message("u1", "user", "go"),
        task("t9", "call-9", { delegationId: "d9" }),
        errorTask("t2", "call-2", { toolArgs: { agent: "explorer", task: "brief", resume: "d9" } }),
        task("t1", "call-1", { delegationId: "d1", resume: "call-2" }),
      ];
      assert.deepEqual([...commit(evidence0)].sort(), ["call-1", "call-2"]);
      const evidence1 = [...evidence0, child("c2", "first child", { parentToolCallId: "call-2" })];
      assert.deepEqual([...commit(evidence1, false)].sort(), ["call-1", "call-2", "call-9"]);
    }

    // Probe A (fork-steal): call-2 is in the chain as a backward bare-resume
    // target of call-1 while its own bare resume of call-1 is unaccepted.
    {
      const { commit } = setup();
      const evidence0 = [
        message("u1", "user", "go"),
        task("t1", "call-1", { delegationId: "d1" }),
        task("tF", "call-F", { delegationId: "dF", resume: "d1" }),
        errorTask("t2", "call-2", { toolArgs: { agent: "explorer", task: "brief", resume: "call-1" } }),
        task("t3", "call-3", { delegationId: "d3", resume: "call-2" }),
      ];
      commit(evidence0);
      const evidence1 = [...evidence0, child("c2", "first child", { parentToolCallId: "call-2" })];
      commit(evidence1, false);
    }

    // Probe B (ghost parent): no Task row carries the parent call id, so no
    // acceptance can move; the insertion reuses and membership is unchanged.
    {
      const { commit } = setup();
      const evidence0 = [
        message("u1", "user", "go"),
        task("t1", "call-1", { delegationId: "d1", resume: "ghost-call" }),
      ];
      assert.deepEqual([...commit(evidence0)].sort(), ["call-1", "ghost-call"]);
      const evidence1 = [...evidence0, child("cg", "ghost child", { parentToolCallId: "ghost-call" })];
      assert.deepEqual([...commit(evidence1, true)].sort(), ["call-1", "ghost-call"]);
    }

    // Duplicate call ids with conflicting evidence: one settled call-2 row
    // does not prove the error call-2 row accepted. The first child accepts
    // the error row and the chain gains call-9, so it must rebuild.
    {
      const { commit } = setup();
      const evidence0 = [
        message("u1", "user", "go"),
        task("t9", "call-9", { delegationId: "d9" }),
        task("t2a", "call-2", { delegationId: "d2" }),
        errorTask("t2b", "call-2", { toolArgs: { agent: "explorer", task: "brief", resume: "d9" } }),
        task("t1", "call-1", { delegationId: "d1", resume: "call-2" }),
      ];
      assert.deepEqual([...commit(evidence0)].sort(), ["call-1", "call-2"]);
      const evidence1 = [...evidence0, child("c2", "first child", { parentToolCallId: "call-2" })];
      assert.deepEqual([...commit(evidence1, false)].sort(), ["call-1", "call-2", "call-9"]);
    }

    // Already accepted by existing child evidence: the error call-2 already
    // has a child row, so a further child cannot move acceptance and reuses
    // with the full chain already holding call-9.
    {
      const { commit } = setup();
      const evidence0 = [
        message("u1", "user", "go"),
        task("t9", "call-9", { delegationId: "d9" }),
        errorTask("t2", "call-2", { toolArgs: { agent: "explorer", task: "brief", resume: "d9" } }),
        child("c2a", "already here", { parentToolCallId: "call-2" }),
        task("t1", "call-1", { delegationId: "d1", resume: "call-2" }),
      ];
      assert.deepEqual([...commit(evidence0)].sort(), ["call-1", "call-2", "call-9"]);
      const evidence1 = [...evidence0, child("c2b", "second child", { parentToolCallId: "call-2" })];
      assert.deepEqual([...commit(evidence1, true)].sort(), ["call-1", "call-2", "call-9"]);
    }

    // Intrinsically accepted without being "settled": a no-handle success
    // Task is accepted by its status alone, so its first child reuses.
    {
      const { commit } = setup();
      const evidence0 = [
        message("u1", "user", "go"),
        task("t9", "call-9", { delegationId: "d9" }),
        errorTask("t2", "call-2", {
          toolStatus: "success",
          toolArgs: { agent: "explorer", task: "brief", resume: "d9" },
        }),
        task("t1", "call-1", { delegationId: "d1", resume: "call-2" }),
      ];
      assert.deepEqual([...commit(evidence0)].sort(), ["call-1", "call-2", "call-9"]);
      const evidence1 = [...evidence0, child("c2", "first child", { parentToolCallId: "call-2" })];
      assert.deepEqual([...commit(evidence1, true)].sort(), ["call-1", "call-2", "call-9"]);
    }

    // Facts-only acceptance, bare resume: call-2 is accepted in the main
    // index only through a facts row's own call id (no parent link). The
    // bare-resume walker credits only parent links, so call-9 does not join
    // yet; the cursor's smaller parent-only evidence set also leaves call-2
    // unaccepted, so the first ordinary child rebuilds (conservatively for
    // the delegation-form walk, necessarily for the bare walk) and the
    // chain gains call-9 exactly as the full analysis does.
    {
      const { commit } = setup();
      const evidence0 = [
        message("u1", "user", "go"),
        task("t9", "call-9", { delegationId: "d9" }),
        errorTask("t2", "call-2", { toolArgs: { agent: "explorer", task: "brief", resume: "call-9" } }),
        message("f2", "tool", "", {
          toolName: "Bash",
          toolCallId: "call-2",
          toolStatus: "running",
          childRunFacts: { hasRunFacts: true, hasAnswer: false },
        }),
        task("t1", "call-1", { delegationId: "d1", resume: "call-2" }),
      ];
      assert.deepEqual([...commit(evidence0)].sort(), ["call-1", "call-2"]);
      const evidence1 = [...evidence0, child("c2", "first child", { parentToolCallId: "call-2" })];
      assert.deepEqual([...commit(evidence1, false)].sort(), ["call-1", "call-2", "call-9"]);
    }

    // Public-path ownership (Probe D frames): accepting call-2 makes its
    // call-9 segment part of this chain, so the frame routes t9 into the
    // entry context exactly as the uncached path does.
    const run = (useCache) => {
      const cache = useCache ? createSubagentChainCache() : undefined;
      let entry = createSubagentHistoryEntry("s1", "d1");
      const frame1 = [
        message("u1", "user", "go"),
        task("t9", "call-9", { delegationId: "d9" }),
        errorTask("t2", "call-2", { toolArgs: { agent: "explorer", task: "brief", resume: "d9" } }),
        task("t1", "call-1", { delegationId: "d1", resume: "call-2" }),
      ];
      entry = applySubagentLiveRows(entry, frame1, undefined, cache) ?? entry;
      const frame2 = [...frame1, child("c2", "first child", { parentToolCallId: "call-2" })];
      entry = applySubagentLiveRows(entry, frame2, undefined, cache) ?? entry;
      return {
        context: entry.context.map((row) => row.id),
        messages: entry.messages.map((row) => row.id),
      };
    };
    const cachedRun = run(true);
    assert.deepEqual(cachedRun, run(false));
    assert.ok(cachedRun.context.includes("t9"), "call-9 segment must route into this chain");
    assert.ok(cachedRun.messages.includes("c2"));
  } finally {
    await server.close();
  }
});
