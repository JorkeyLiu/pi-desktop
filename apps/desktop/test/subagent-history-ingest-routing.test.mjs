/**
 * Live ingest must route a publication by what changed, not by what is
 * present (heavy-session P1 baseline/regression).
 *
 * A heavy session retains many opened delegate histories while every chain's
 * `Task` row stays in the live array. The current runtime asks only whether
 * an entry's identities appear anywhere in that array
 * (`subagentHistoryTouchesLive`, presence) and then runs the full
 * `applySubagentLiveRows` merge for every touching entry on every frame, so
 * one chain's text delta reprocesses every cached chain. These tests pin the
 * required routing: a single-chain text, tool or usage update processes only
 * that chain, while resume segments, nested delegations, in-flight reads and
 * settlement keep their existing correctness.
 *
 * Processing is counted, not inferred from object identity: the real
 * production sources are bundled with esbuild and the real
 * `applySubagentLiveRows` / `incrementalSubagentChainCallIds` bodies are
 * instrumented with a counter keyed by the chain they were invoked for. No
 * internal collaborator is mocked; only the history transport (the scoped
 * host read) is stubbed, at the same boundary the existing scoped-history
 * tests use. Assertions on counts are placed after the correctness
 * assertions of each step so a failure on the current code reads as
 * "unrelated chains were processed", not "data was lost".
 *
 * On the pre-fix code the count assertions fail (every cached chain is
 * applied and chain-resolved per delta); the correctness assertions pass.
 */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import test, { after } from "node:test";

const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const desktopRoot = join(repoRoot, "apps/desktop");
const { build } = createRequire(join(repoRoot, "packages/agent-runtime/package.json"))("esbuild");

/**
 * Instrument the two processing entry points the routing decision controls.
 * The anchors are the current function signatures; if a fix reshapes these
 * functions the build fails loudly here instead of silently counting zero.
 */
const instrument = {
  name: "p1-counting",
  setup(b) {
    const counted = async (args, anchor, injected) => {
      const { readFile } = await import("node:fs/promises");
      let code = await readFile(args.path, "utf8");
      assert.ok(code.includes(anchor), `instrumentation anchor missing in ${args.path}`);
      const [head, tail] = anchor.split("\n");
      code = code.replace(anchor, `${head}\n${injected}\n${tail}`);
      return { contents: code, loader: "ts" };
    };
    b.onLoad({ filter: /lib\/subagent-history\.ts$/ }, (args) =>
      counted(
        args,
        "): SubagentHistoryEntry | undefined {\n  if (!live.length) return undefined;",
        "  (globalThis.__p1 ??= { apply: {}, chain: {} }).apply[entry.tabKey] = (((globalThis.__p1).apply[entry.tabKey]) || 0) + 1;",
      ),
    );
    b.onLoad({ filter: /lib\/subagent-index-incremental\.ts$/ }, (args) =>
      counted(
        args,
        "): Set<string> {\n  const previous = cache.messages;",
        "  (globalThis.__p1 ??= { apply: {}, chain: {} }).chain[delegationId] = (((globalThis.__p1).chain[delegationId]) || 0) + 1;",
      ),
    );
  },
};

const bundleDir = await mkdtemp(join(tmpdir(), "p1-ingest-routing-"));
after(async () => {
  await rm(bundleDir, { recursive: true, force: true });
});
const entryFile = join(bundleDir, "entry.ts");
await writeFile(
  entryFile,
  [
    `export { createSubagentHistoryRuntime } from ${JSON.stringify(join(desktopRoot, "src/stores/runtime/subagent-history-runtime.ts"))};`,
    `export * as history from ${JSON.stringify(join(desktopRoot, "src/lib/subagent-history.ts"))};`,
    `export * as sessionUpdates from ${JSON.stringify(join(desktopRoot, "src/lib/session-transcript-updates.ts"))};`,
    "",
  ].join("\n"),
);
const bundleFile = join(bundleDir, "bundle.mjs");
await build({
  entryPoints: [entryFile],
  bundle: true,
  platform: "node",
  format: "esm",
  outfile: bundleFile,
  plugins: [instrument],
  logLevel: "silent",
});
const { createSubagentHistoryRuntime, history, sessionUpdates } = await import(pathToFileURL(bundleFile).href);
const { findSubagentHistoryEntry, subagentHistoryMessages } = history;
const {
  registerSessionMessageAppend,
  registerSessionMessageInsert,
  registerSessionMessageReplacements,
  registerSessionMessageRewrite,
} = sessionUpdates;
const resetCounts = () => {
  globalThis.__p1 = { apply: {}, chain: {} };
};
const counts = () => structuredClone(globalThis.__p1 ?? { apply: {}, chain: {} });
const tick = () => new Promise((resolve) => setImmediate(resolve));
const ticks = async (n = 3) => {
  for (let i = 0; i < n; i += 1) await tick();
};

const stamp = (index) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
const taskRow = (callId, delegationId, extra = {}) => ({
  id: `${callId}-row`,
  role: "tool",
  toolName: "Task",
  toolCallId: callId,
  toolStatus: "running",
  status: "streaming",
  toolArgs: { agent: "explorer", task: "brief" },
  toolResult: { details: { delegationId, agent: "explorer", status: "running" } },
  content: "",
  createdAt: stamp(1),
  ...extra,
});
const childText = (id, parentCallId, content, extra = {}) => ({
  id,
  role: "assistant",
  content,
  status: "streaming",
  parentToolCallId: parentCallId,
  createdAt: stamp(2),
  ...extra,
});
const childTool = (id, parentCallId, content, extra = {}) => ({
  id,
  role: "tool",
  toolName: "Bash",
  toolCallId: `tool-${id}`,
  toolStatus: "running",
  status: "streaming",
  parentToolCallId: parentCallId,
  toolArgs: { command: "ls" },
  content,
  createdAt: stamp(3),
  ...extra,
});
const pageFor = (sessionId, delegationId, callId, rows) => ({
  session: {
    id: sessionId,
    title: "Conversation",
    messages: rows,
    messageStart: 10,
    messageEnd: 10 + rows.length,
    hasMoreBefore: false,
    hasMoreAfter: false,
    messageCount: 5000,
    historyScope: { kind: "delegation", id: delegationId },
    historyContext: [taskRow(callId, delegationId)],
  },
});

/**
 * Fake store in the shape the production subscription drives:
 * `runtime.ingest(state)` is called on every publication, exactly as
 * app-store.ts:491 does. `readImpl` is the only stub (scoped host read).
 */
function makeHarness(readImpl) {
  let state = { subagentHistory: {}, activeSessionId: null, messages: [] };
  const reads = [];
  const runtime = createSubagentHistoryRuntime(
    {
      get: () => state,
      set: (update) => {
        const partial = typeof update === "function" ? update(state) : update;
        state = { ...state, ...partial };
      },
    },
    async (id, options) => {
      reads.push(options.historyScope.id);
      return readImpl(id, options);
    },
  );
  const harness = {
    runtime,
    reads,
    state: () => state,
    entry: (sessionId, tabKey) => findSubagentHistoryEntry(state.subagentHistory, sessionId, tabKey),
    view: (sessionId, tabKey, live = []) => {
      const entry = harness.entry(sessionId, tabKey);
      return entry ? subagentHistoryMessages(entry, live) : [];
    },
    publish(sessionId, messages) {
      // Register the publication the way the production event path does
      // (replacements / append / insert / rewrite), so snapshot-based
      // routing sees the same block identities it would see live.
      const previous = state.messages;
      let registered = messages;
      if (previous !== messages) {
        if (previous.length === messages.length) {
          const indices = messages
            .map((row, index) => (previous[index] === row ? -1 : index))
            .filter((index) => index >= 0);
          registered = registerSessionMessageReplacements(previous, messages, indices);
        } else if (messages.length === previous.length + 1) {
          const at = messages.findIndex((row, index) => previous[index] !== row);
          registered =
            at === previous.length
              ? registerSessionMessageAppend(previous, messages)
              : registerSessionMessageInsert(previous, messages, at);
        } else {
          registered = registerSessionMessageRewrite(previous, messages);
        }
      }
      state = { ...state, activeSessionId: sessionId, messages: registered };
      runtime.ingest(state);
    },
    /**
     * Publish a raw array with no snapshot registration (unknown owner:
     * window rewrite/restore shapes). Routing may fall back conservatively;
     * only correctness is asserted for these steps.
     */
    publishRaw(sessionId, messages) {
      state = { ...state, activeSessionId: sessionId, messages };
      runtime.ingest(state);
    },
    /** One publication step with counters and reads isolated to that step. */
    async step(sessionId, messages) {
      resetCounts();
      const readsBefore = reads.length;
      harness.publish(sessionId, messages);
      await ticks();
      return { counts: counts(), reads: reads.slice(readsBefore) };
    },
  };
  return harness;
}

/** Transport serving one durable child per delegation, keyed by scope id. */
function durableTransport(overrides = {}) {
  return async (id, options) => {
    const delegationId = options.historyScope.id;
    const callId = `call-${delegationId}`;
    if (overrides[delegationId]) return overrides[delegationId](id, options);
    return pageFor(id, delegationId, callId, [
      childText(`hist-${delegationId}`, callId, `durable ${delegationId}`, { status: "complete" }),
    ]);
  };
}

const contentOf = (rows, id) => rows.find((row) => row.id === id)?.content;

test("user path: opening several chains, then one chain's text/tool/usage deltas process only that chain", async () => {
  const S = "sess-p1-user-path";
  const h = makeHarness(durableTransport());

  // Open three delegate histories through the public runtime actions.
  for (const d of ["d1", "d2", "d3"]) {
    await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: d });
  }
  assert.deepEqual(h.reads, ["d1", "d2", "d3"], "one scoped read per opened chain");

  // Prime: the live array holds every chain's Task row and child (the heavy
  // session shape). Counters from priming are discarded.
  const live0 = [
    taskRow("call-d1", "d1"),
    taskRow("call-d2", "d2"),
    taskRow("call-d3", "d3"),
    childText("hist-d1", "call-d1", "durable d1"),
    childTool("toolrow-d2", "call-d2", "tool partial"),
    childText("hist-d3", "call-d3", "durable d3", {
      usage: { inputTokens: 10, outputTokens: 3, totalTokens: 13 },
    }),
  ];
  h.publish(S, live0);
  await ticks();
  assert.equal(contentOf(h.entry(S, "d2").messages, "toolrow-d2"), "tool partial");

  // --- Text delta on d1 only. Other rows keep object identity. ---
  const live1 = live0.map((row) =>
    row.id === "hist-d1" ? { ...row, content: "d1 streamed more" } : row,
  );
  const textStep = await h.step(S, live1);
  assert.equal(contentOf(h.entry(S, "d1").messages, "hist-d1"), "d1 streamed more", "d1 card data advances");
  assert.equal(contentOf(h.view(S, "d1"), "hist-d1"), "d1 streamed more", "d1 view advances");
  assert.equal(contentOf(h.entry(S, "d2").messages, "hist-d1"), undefined, "d2 holds no d1 row");
  assert.equal(contentOf(h.view(S, "d2", live1), "toolrow-d2"), "tool partial", "d2 view unchanged");
  assert.equal(contentOf(h.view(S, "d3", live1), "hist-d3"), "durable d3", "d3 view unchanged");
  assert.deepEqual(textStep.reads, [], "a text delta costs no history read");
  assert.equal(textStep.counts.apply.d1, 1, "text delta: owning chain processed once");
  assert.equal(textStep.counts.apply.d2 ?? 0, 0, "text delta: unrelated d2 must not be applied");
  assert.equal(textStep.counts.apply.d3 ?? 0, 0, "text delta: unrelated d3 must not be applied");
  assert.equal(textStep.counts.chain.d2 ?? 0, 0, "text delta: unrelated d2 chain must not be resolved");
  assert.equal(textStep.counts.chain.d3 ?? 0, 0, "text delta: unrelated d3 chain must not be resolved");

  // --- Tool delta on d2 only. ---
  const live2 = live1.map((row) =>
    row.id === "toolrow-d2" ? { ...row, content: "tool partial plus output" } : row,
  );
  const toolStep = await h.step(S, live2);
  assert.equal(contentOf(h.entry(S, "d2").messages, "toolrow-d2"), "tool partial plus output", "d2 tool row advances");
  assert.equal(contentOf(h.view(S, "d1", live2), "hist-d1"), "d1 streamed more", "d1 view keeps its own delta");
  assert.deepEqual(toolStep.reads, [], "a tool delta costs no history read");
  assert.equal(toolStep.counts.apply.d2, 1, "tool delta: owning chain processed once");
  assert.equal(toolStep.counts.apply.d1 ?? 0, 0, "tool delta: unrelated d1 must not be applied");
  assert.equal(toolStep.counts.apply.d3 ?? 0, 0, "tool delta: unrelated d3 must not be applied");
  assert.equal(toolStep.counts.chain.d1 ?? 0, 0, "tool delta: unrelated d1 chain must not be resolved");
  assert.equal(toolStep.counts.chain.d3 ?? 0, 0, "tool delta: unrelated d3 chain must not be resolved");

  // --- Usage delta on d3 only (same text, new usage counters). ---
  const live3 = live2.map((row) =>
    row.id === "hist-d3"
      ? { ...row, usage: { inputTokens: 25, outputTokens: 9, totalTokens: 34 } }
      : row,
  );
  const usageStep = await h.step(S, live3);
  assert.equal(
    h.entry(S, "d3").messages.find((row) => row.id === "hist-d3")?.usage?.totalTokens,
    34,
    "d3 usage advances in its entry",
  );
  assert.deepEqual(usageStep.reads, [], "a usage delta costs no history read");
  assert.equal(usageStep.counts.apply.d3, 1, "usage delta: owning chain processed once");
  assert.equal(usageStep.counts.apply.d1 ?? 0, 0, "usage delta: unrelated d1 must not be applied");
  assert.equal(usageStep.counts.apply.d2 ?? 0, 0, "usage delta: unrelated d2 must not be applied");
  assert.equal(usageStep.counts.chain.d1 ?? 0, 0, "usage delta: unrelated d1 chain must not be resolved");
  assert.equal(usageStep.counts.chain.d2 ?? 0, 0, "usage delta: unrelated d2 chain must not be resolved");

  // --- A republication whose rows are all the very same objects is no change. ---
  const idleStep = await h.step(S, [...live3]);
  assert.deepEqual(idleStep.reads, [], "an unchanged republication costs no read");
  assert.equal(idleStep.counts.apply.d1 ?? 0, 0, "unchanged republication: d1 not applied");
  assert.equal(idleStep.counts.apply.d2 ?? 0, 0, "unchanged republication: d2 not applied");
  assert.equal(idleStep.counts.apply.d3 ?? 0, 0, "unchanged republication: d3 not applied");

  // End/switch/resume of the reading surface: entries render alone, rows kept.
  h.publish("sess-elsewhere", []);
  await ticks();
  assert.deepEqual(
    h.view(S, "d1").map((row) => row.id),
    ["call-d1-row", "hist-d1"],
    "d1 renders from its entry alone after switching away",
  );
  assert.equal(contentOf(h.view(S, "d2"), "toolrow-d2"), "tool partial plus output");
  h.publish(S, live3);
  await ticks();
  assert.equal(contentOf(h.view(S, "d3", live3), "hist-d3"), "durable d3", "returning keeps d3 data");
});

test("resume: a continuation segment joins its chain, and later segment deltas stay on that chain", async () => {
  const S = "sess-p1-resume";
  const h = makeHarness(durableTransport());
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d1" });
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d2" });

  const live0 = [
    taskRow("call-d1", "d1"),
    taskRow("call-d2", "d2"),
    childText("hist-d1", "call-d1", "durable d1"),
    childText("hist-d2", "call-d2", "durable d2"),
  ];
  h.publish(S, live0);
  await ticks();

  // The reader continues d1: a Task(resume …) call and its child appear.
  const resumeTask = taskRow("call-d1b", "d1b", {
    toolArgs: { agent: "explorer", task: "brief", resume: "call-d1" },
  });
  const resumeChild = childText("hist-d1b", "call-d1b", "second segment");
  const live1 = [...live0, resumeTask, resumeChild];
  const appearStep = await h.step(S, live1);
  const d1 = h.entry(S, "d1");
  assert.ok(d1.context.some((row) => row.id === "call-d1b-row"), "resume Task joins d1 context");
  assert.equal(contentOf(d1.messages, "hist-d1b"), "second segment", "resume child joins d1 entry");
  assert.equal(contentOf(h.view(S, "d1", live1), "hist-d1"), "durable d1", "first segment still in d1 view");
  assert.equal(contentOf(h.entry(S, "d2").messages, "hist-d1b"), undefined, "resume child never joins d2");
  assert.equal(appearStep.counts.apply.d2 ?? 0, 0, "resume appearance: unrelated d2 must not be applied");
  assert.deepEqual(appearStep.reads, [], "resume appearance costs no read");

  // A delta on the resumed segment's child routes to d1 only.
  const live2 = live1.map((row) =>
    row.id === "hist-d1b" ? { ...row, content: "second segment streamed" } : row,
  );
  const deltaStep = await h.step(S, live2);
  assert.equal(contentOf(h.entry(S, "d1").messages, "hist-d1b"), "second segment streamed");
  assert.equal(deltaStep.counts.apply.d1, 1, "resume-segment delta: owning chain processed once");
  assert.equal(deltaStep.counts.apply.d2 ?? 0, 0, "resume-segment delta: unrelated d2 must not be applied");
  assert.equal(deltaStep.counts.chain.d2 ?? 0, 0, "resume-segment delta: unrelated d2 chain must not be resolved");
});

test("nested: a nested delegation belongs to its parent entry and its own entry, not to unrelated chains", async () => {
  const S = "sess-p1-nested";
  const h = makeHarness(
    durableTransport({
      "d-nested": async (id) =>
        pageFor(id, "d-nested", "call-nested", [
          childText("hist-nested", "call-nested", "nested work", { status: "complete" }),
        ]),
    }),
  );
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d1" });
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d2" });

  const live0 = [
    taskRow("call-d1", "d1"),
    taskRow("call-d2", "d2"),
    childText("hist-d1", "call-d1", "durable d1"),
    childText("hist-d2", "call-d2", "durable d2"),
  ];
  h.publish(S, live0);
  await ticks();

  // d1's delegate itself dispatches a nested Task; the grandchild hangs off it.
  const nestedTask = taskRow("call-nested", "d-nested", { parentToolCallId: "call-d1" });
  const grandChild = childText("hist-nested", "call-nested", "nested work");
  const live1 = [...live0, nestedTask, grandChild];
  const appearStep = await h.step(S, live1);
  assert.equal(
    contentOf(h.entry(S, "d1").messages, "call-nested-row"),
    "",
    "the nested Task card is a child row of the parent entry",
  );
  assert.equal(appearStep.counts.apply.d2 ?? 0, 0, "nested appearance: unrelated d2 must not be applied");

  // Open the nested chain through its own scoped read, then stream its child.
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d-nested" });
  h.publish(S, live1);
  await ticks();
  assert.ok(h.entry(S, "d-nested"), "nested entry opened");

  const live2 = live1.map((row) =>
    row.id === "hist-nested" ? { ...row, content: "nested work streamed" } : row,
  );
  const deltaStep = await h.step(S, live2);
  assert.equal(contentOf(h.entry(S, "d-nested").messages, "hist-nested"), "nested work streamed", "nested entry advances");
  assert.equal(deltaStep.counts.apply["d-nested"], 1, "nested delta: owning chain processed once");
  assert.equal(deltaStep.counts.apply.d2 ?? 0, 0, "nested delta: unrelated d2 must not be applied");
  assert.deepEqual(deltaStep.reads, [], "nested delta costs no read");
});

test("late historical read: a live row arriving during an in-flight read survives it exactly once", async () => {
  const S = "sess-p1-late-read";
  let releaseRead;
  let gated = false;
  const h = makeHarness(
    durableTransport({
      d1: async (id) => {
        if (gated) {
          await new Promise((resolve) => {
            releaseRead = resolve;
          });
          // The durable page does not name the live-only row below.
          return pageFor(id, "d1", "call-d1", [
            childText("hist-d1", "call-d1", "durable d1", { status: "complete" }),
            childText("hist-d1b", "call-d1", "durable later", { status: "complete" }),
          ]);
        }
        return pageFor(id, "d1", "call-d1", [
          childText("hist-d1", "call-d1", "durable d1", { status: "complete" }),
        ]);
      },
    }),
  );
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d1" });
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d2" });

  const live0 = [
    taskRow("call-d1", "d1"),
    taskRow("call-d2", "d2"),
    childText("hist-d1", "call-d1", "durable d1"),
    childText("hist-d2", "call-d2", "durable d2"),
  ];
  h.publish(S, live0);
  await ticks();

  // A latest read for d1 goes in flight and waits at the transport.
  gated = true;
  const reading = h.runtime.actions.loadLatestSubagentHistory({ sessionId: S, tabKey: "d1" });
  await ticks(2);
  assert.equal(h.entry(S, "d1").refreshing, true, "the read owns the entry while in flight");

  // d1 streams a brand-new live row during the read; d2 is untouched.
  const liveExtra = childText("live-extra-d1", "call-d1", "live during read");
  const live1 = [...live0, liveExtra];
  const duringStep = await h.step(S, live1);
  const during = h.entry(S, "d1");
  assert.deepEqual(
    during.messages.filter((row) => row.id === "live-extra-d1").map((row) => row.content),
    ["live during read"],
    "the live row is routed into the entry during the read",
  );
  assert.equal(during.refreshing, true, "live routing never ends the in-flight read");
  assert.equal(duringStep.counts.apply.d1, 1, "during-read delta: owning chain processed");
  assert.equal(duringStep.counts.apply.d2 ?? 0, 0, "during-read delta: unrelated d2 must not be applied");

  // The stale durable answer lands: it must not erase the live row.
  releaseRead();
  await reading;
  await ticks();
  const after = h.entry(S, "d1");
  assert.deepEqual(
    after.messages.filter((row) => row.id === "live-extra-d1").length,
    1,
    "the live row survives the late page exactly once",
  );
  assert.ok(after.messages.some((row) => row.id === "hist-d1b"), "the late page's own rows landed");
  assert.equal(contentOf(h.view(S, "d2"), "hist-d2"), "durable d2", "d2 data untouched by d1's read");
});

test("settled retention: settlement converges only its pending chain and its rows survive window loss", async () => {
  const S = "sess-p1-settled";
  let d1Calls = 0;
  const h = makeHarness(
    durableTransport({
      d1: async (id) => {
        d1Calls += 1;
        if (d1Calls === 1) {
          // Running dispatch: durable row still in the persistence outbox.
          return { session: null };
        }
        return pageFor(id, "d1", "call-d1", [
          childText("hist-d1", "call-d1", "durable d1", { status: "complete" }),
          childText("hist-d1-final", "call-d1", "final answer", { status: "complete" }),
        ]);
      },
    }),
  );

  const runningTask = taskRow("call-d1", "d1");
  const live0 = [
    runningTask,
    taskRow("call-d2", "d2"),
    childText("hist-d1", "call-d1", "streaming d1"),
    childText("hist-d2", "call-d2", "durable d2"),
  ];
  h.publish(S, live0);
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d1" });
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d2" });
  h.publish(S, live0);
  await ticks();
  assert.equal(h.entry(S, "d1").pendingDurable, true, "d1 owes its first durable page while running");
  assert.equal(h.entry(S, "d2").pendingDurable, false, "d2 opened scoped");

  // A running delta on d1: only d1 processes, and no read is spent yet.
  const live1 = live0.map((row) =>
    row.id === "hist-d1" ? { ...row, content: "streaming d1 more" } : row,
  );
  const runStep = await h.step(S, live1);
  assert.equal(contentOf(h.entry(S, "d1").messages, "hist-d1"), "streaming d1 more");
  assert.deepEqual(runStep.reads, [], "a running delta spends no convergence read");
  assert.equal(runStep.counts.apply.d1, 1, "running delta: owning chain processed once");
  assert.equal(runStep.counts.apply.d2 ?? 0, 0, "running delta: unrelated d2 must not be applied");

  // The Task settles: exactly one convergence read, for d1 only.
  const settledTask = {
    ...runningTask,
    toolStatus: "success",
    status: "complete",
    toolResult: { details: { delegationId: "d1", agent: "explorer", status: "completed" } },
  };
  const finalChild = childText("hist-d1-final", "call-d1", "final answer", { status: "complete" });
  const live2 = [settledTask, ...live1.slice(1), finalChild];
  const settleStep = await h.step(S, live2);
  assert.deepEqual(settleStep.reads, ["d1"], "settlement converges d1 with one read and no other chain");
  const settled = h.entry(S, "d1");
  assert.equal(settled.pendingDurable, false, "the durable page landed at settlement");
  assert.equal(settled.scoped, true, "d1 is scoped after convergence");
  assert.equal(contentOf(settled.messages, "hist-d1-final"), "final answer", "settled rows are retained");
  assert.equal(settleStep.counts.apply.d2 ?? 0, 0, "settlement delta: unrelated d2 must not be applied");

  // The main window loses the dispatch entirely; cached chains keep their rows.
  h.publish(S, [{ id: "u-1", role: "user", content: "hello", createdAt: stamp(9) }]);
  await ticks();
  assert.deepEqual(
    h.view(S, "d1").map((row) => row.id),
    ["call-d1-row", "hist-d1", "hist-d1-final"],
    "settled d1 renders from its entry alone after the window moves",
  );
  assert.equal(contentOf(h.view(S, "d2"), "hist-d2"), "durable d2", "d2 also survives the window move");

  // Switching away and back spends no read on finalized chains.
  const readsBeforeSwitch = h.reads.length;
  h.publish("sess-elsewhere", []);
  h.publish(S, live2);
  await ticks();
  assert.equal(h.reads.length, readsBeforeSwitch, "reactivation of finalized chains costs no read");
  assert.equal(contentOf(h.view(S, "d1", live2), "hist-d1-final"), "final answer", "d1 intact after round trip");
});

/*
 * F1: a resume segment that is already live but not yet durable when the
 * chain is first opened. The durable entry knows only the old segment, so
 * its held rows name no identity of the new segment; a later delta on the
 * new segment's child must still route into the entry (its content lands
 * and the entry stops claiming to be finalized), without touching any
 * other chain. Ownership is resolved through the live Task relation
 * (resume target), not through the lagging durable entry.
 */
test("live-only resume segment opened before it is durable: its child delta still routes to the entry", async () => {
  const S = "sess-p1-live-only-segment";
  const h = makeHarness(durableTransport());

  // Live already holds a resume continuation of d1 (never made durable) and
  // an unrelated chain d2, before any history is opened.
  const resumeTask = taskRow("call-d1-new", "d1-new", {
    toolArgs: { agent: "explorer", task: "brief", resume: "call-d1" },
  });
  const live0 = [
    taskRow("call-d1", "d1"),
    taskRow("call-d2", "d2"),
    childText("hist-d1", "call-d1", "durable d1"),
    childText("hist-d2", "call-d2", "durable d2"),
    resumeTask,
    childText("hist-d1-new", "call-d1-new", "live-only segment seed"),
  ];
  h.publish(S, live0);
  await ticks();

  // First open: the durable page holds the old segment only.
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d1" });
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d2" });
  h.publish(S, live0);
  await ticks();
  const opened = h.entry(S, "d1");
  assert.ok(opened.messages.length > 0, "precondition: durable entry already holds rows");
  assert.equal(
    opened.context.some((row) => row.toolCallId === "call-d1-new"),
    false,
    "precondition: durable context does not name the live-only segment yet",
  );
  assert.equal(contentOf(opened.messages, "hist-d1-new"), undefined, "precondition: live-only row not routed in at open");

  // Only the live-only segment's child streams.
  const live1 = live0.map((row) =>
    row.id === "hist-d1-new" ? { ...row, content: "live-only segment streamed" } : row,
  );
  const step = await h.step(S, live1);
  const entry = h.entry(S, "d1");
  assert.equal(
    contentOf(entry.messages, "hist-d1-new"),
    "live-only segment streamed",
    "the live-only segment's delta is routed into its owning entry",
  );
  assert.equal(entry.finalized, false, "routing live rows into the entry clears its finalized claim");
  assert.equal(step.counts.apply.d1, 1, "live-only segment delta: owning chain processed once");
  assert.equal(step.counts.apply.d2 ?? 0, 0, "live-only segment delta: unrelated d2 not applied");
  assert.equal(step.counts.chain.d2 ?? 0, 0, "live-only segment delta: unrelated d2 chain not resolved");
  assert.deepEqual(step.reads, [], "live-only segment delta costs no read");
});

/*
 * Boundary shapes. Registered same-session increments are held to the
 * zero-unrelated-processing rule; unknown snapshots, window rewrites and
 * non-indexable shapes (duplicate ids) may fall back to the full path, so
 * for those only correctness is asserted here.
 */
test("boundary: an unregistered publication still lands its delta on the right chain", async () => {
  const S = "sess-p1-unregistered";
  const h = makeHarness(durableTransport());
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d1" });
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d2" });
  const live0 = [
    taskRow("call-d1", "d1"),
    taskRow("call-d2", "d2"),
    childText("hist-d1", "call-d1", "durable d1"),
    childText("hist-d2", "call-d2", "durable d2"),
  ];
  h.publish(S, live0);
  await ticks();

  // No registration: a restored/rebuilt window array the snapshot seam has
  // never seen. Conservative full routing is acceptable; loss is not.
  const raw = live0.map((row) =>
    row.id === "hist-d1" ? { ...row, content: "raw window delta" } : row,
  );
  h.publishRaw(S, raw);
  await ticks();
  assert.equal(contentOf(h.entry(S, "d1").messages, "hist-d1"), "raw window delta", "unregistered delta lands");
  assert.equal(contentOf(h.view(S, "d2", raw), "hist-d2"), "durable d2", "unrelated chain data intact");

  // A registered increment afterwards routes and lands normally again.
  const next = raw.map((row) =>
    row.id === "hist-d1" ? { ...row, content: "registered again" } : row,
  );
  h.publish(S, next);
  await ticks();
  assert.equal(contentOf(h.entry(S, "d1").messages, "hist-d1"), "registered again");
});

test("boundary: duplicate row ids do not duplicate or lose the chain row", async () => {
  const S = "sess-p1-duplicate-ids";
  const h = makeHarness(durableTransport());
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d1" });
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d2" });
  const live0 = [
    taskRow("call-d1", "d1"),
    taskRow("call-d2", "d2"),
    childText("hist-d1", "call-d1", "durable d1"),
    childText("hist-d2", "call-d2", "durable d2"),
  ];
  h.publish(S, live0);
  await ticks();

  // The same id twice in one live array is not an indexed update.
  const duplicated = [
    ...live0,
    childText("hist-d1", "call-d1", "dup second"),
  ];
  h.publishRaw(S, duplicated);
  await ticks();
  const copies = h.entry(S, "d1").messages.filter((row) => row.id === "hist-d1");
  assert.equal(copies.length, 1, "the entry holds one row for the duplicated id");
  assert.equal(contentOf(h.view(S, "d2"), "hist-d2"), "durable d2", "unrelated chain intact");

  const recovered = live0.map((row) =>
    row.id === "hist-d1" ? { ...row, content: "recovered" } : row,
  );
  h.publish(S, recovered);
  await ticks();
  assert.deepEqual(
    h.entry(S, "d1").messages.filter((row) => row.id === "hist-d1").map((row) => row.content),
    ["recovered"],
    "a later clean publication converges the row exactly once",
  );
});

test("boundary: deletion from the window retains owned rows; same-position replacement lands", async () => {
  const S = "sess-p1-deletion-replacement";
  const h = makeHarness(durableTransport());
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d1" });
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d2" });
  const live0 = [
    taskRow("call-d1", "d1"),
    taskRow("call-d2", "d2"),
    childText("hist-d1", "call-d1", "durable d1"),
    childText("hist-d2", "call-d2", "durable d2"),
  ];
  h.publish(S, live0);
  await ticks();

  // Window deletion: the child row leaves the live array entirely. The
  // entry owns what it routed in, so the row survives the deletion.
  const deleted = live0.filter((row) => row.id !== "hist-d1");
  h.publish(S, deleted);
  await ticks();
  assert.equal(contentOf(h.view(S, "d1"), "hist-d1"), "durable d1", "owned row survives live deletion");
  assert.equal(contentOf(h.view(S, "d2"), "hist-d2"), "durable d2");

  // Same-position replacement under a new id: the new row is routed in.
  const replaced = live0.map((row) =>
    row.id === "hist-d1" ? childText("hist-d1-new", "call-d1", "replacement row") : row,
  );
  h.publish(S, replaced);
  await ticks();
  assert.equal(contentOf(h.entry(S, "d1").messages, "hist-d1-new"), "replacement row", "replacement row lands");
  assert.equal(contentOf(h.view(S, "d2", replaced), "hist-d2"), "durable d2", "unrelated chain intact");
});

test("boundary: unchanged messages reference and unrelated parent rows process no chain", async () => {
  const S = "sess-p1-idle-publications";
  const h = makeHarness(durableTransport());
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d1" });
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d2" });
  const live0 = [
    taskRow("call-d1", "d1"),
    taskRow("call-d2", "d2"),
    childText("hist-d1", "call-d1", "durable d1"),
    childText("hist-d2", "call-d2", "durable d2"),
  ];
  h.publish(S, live0);
  await ticks();

  // State changed, messages are the very same array reference.
  const sameRef = await h.step(S, live0);
  assert.deepEqual(sameRef.reads, [], "same-reference publication costs no read");
  assert.equal(sameRef.counts.apply.d1 ?? 0, 0, "same-reference publication: d1 not applied");
  assert.equal(sameRef.counts.apply.d2 ?? 0, 0, "same-reference publication: d2 not applied");

  // A parent-conversation row appends; no chain owns it.
  const parentRow = { id: "u-1", role: "user", content: "hello", createdAt: stamp(9) };
  const appended = await h.step(S, [...live0, parentRow]);
  assert.deepEqual(appended.reads, [], "parent-only append costs no read");
  assert.equal(appended.counts.apply.d1 ?? 0, 0, "parent-only append: d1 not applied");
  assert.equal(appended.counts.apply.d2 ?? 0, 0, "parent-only append: d2 not applied");
  assert.equal(contentOf(h.view(S, "d1"), "hist-d1"), "durable d1", "entries unchanged");
});

test("boundary: an ordinary grandchild increment touches only the nested chain that owns it", async () => {
  const S = "sess-p1-nested-grandchild";
  const h = makeHarness(
    durableTransport({
      "d-nested": async (id) =>
        pageFor(id, "d-nested", "call-nested", [
          childText("hist-nested", "call-nested", "nested work", { status: "complete" }),
        ]),
    }),
  );
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d1" });
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d2" });
  const nestedTask = taskRow("call-nested", "d-nested", { parentToolCallId: "call-d1" });
  const live0 = [
    taskRow("call-d1", "d1"),
    taskRow("call-d2", "d2"),
    childText("hist-d1", "call-d1", "durable d1"),
    childText("hist-d2", "call-d2", "durable d2"),
    nestedTask,
    childText("hist-nested", "call-nested", "nested work"),
  ];
  h.publish(S, live0);
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d-nested" });
  h.publish(S, live0);
  await ticks();
  assert.equal(contentOf(h.entry(S, "d1").messages, "call-nested-row"), "", "parent holds the nested Task card");

  const live1 = live0.map((row) =>
    row.id === "hist-nested" ? { ...row, content: "nested work streamed" } : row,
  );
  const step = await h.step(S, live1);
  assert.equal(contentOf(h.entry(S, "d-nested").messages, "hist-nested"), "nested work streamed", "nested entry advances");
  assert.equal(step.counts.apply["d-nested"], 1, "grandchild delta: owning nested chain processed once");
  assert.equal(step.counts.apply.d1 ?? 0, 0, "grandchild delta: parent chain owns no grandchild content, not applied");
  assert.equal(step.counts.apply.d2 ?? 0, 0, "grandchild delta: unrelated d2 not applied");
  assert.equal(step.counts.chain.d1 ?? 0, 0, "grandchild delta: parent chain not resolved");
  assert.equal(step.counts.chain.d2 ?? 0, 0, "grandchild delta: unrelated d2 chain not resolved");
  assert.deepEqual(step.reads, [], "grandchild delta costs no read");
});

/*
 * F2: an entry that holds messages but no context (a page that carried no
 * `historyContext`) derives an empty chain from its context alone. A new
 * child row under an earlier segment — whose `Task` row is present in the
 * live array but does not name the entry's later-segment identity — must
 * not be lost to an empty targeted delta that reports success.
 */
test("empty context: a new child under an earlier segment is not lost to an empty targeted delta", async () => {
  const S = "sess-f2-empty-context";
  // Legacy-shaped page: child rows and the canonical (first-segment) scope
  // echo, but no historyContext — the entry holds messages, context stays [].
  const legacyPage = async (id) => ({
    session: {
      id,
      title: "Conversation",
      messages: [childText("hist-A", "call-A", "first segment", { status: "complete" })],
      messageStart: 10,
      messageEnd: 12,
      hasMoreBefore: false,
      hasMoreAfter: false,
      messageCount: 5000,
      historyScope: { kind: "delegation", id: "dA" },
    },
  });
  const live0 = [
    taskRow("call-A", "dA"),
    taskRow("call-B", "dB", {
      toolArgs: { agent: "explorer", task: "brief", resume: "dA" },
    }),
    childText("hist-A", "call-A", "first segment"),
  ];
  const live1 = [...live0, childText("hist-A2", "call-A", "new first-segment row")];

  const h = makeHarness(durableTransport({ dB: legacyPage }));
  h.publish(S, live0);
  await ticks();
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "dB" });
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d2" });
  const opened = h.entry(S, "dB");
  assert.equal(opened.context.length, 0, "precondition: entry holds no context rows");
  assert.equal(opened.messages.length, 1, "precondition: entry holds its durable child row");
  const retained = opened;

  const stepRes = await h.step(S, live1);
  const entry = h.entry(S, "dB");
  assert.equal(
    contentOf(entry.messages, "hist-A2"),
    "new first-segment row",
    "the new child under the earlier segment lands in the entry",
  );
  assert.deepEqual(
    retained.messages.map((row) => row.id),
    ["hist-A"],
    "the previously published entry snapshot is unchanged",
  );
  assert.deepEqual(
    entry.context.map((row) => row.toolCallId).sort(),
    ["call-A", "call-B"],
    "both segments are adopted as context",
  );
  assert.equal(contentOf(h.entry(S, "d2").messages, "hist-A2"), undefined, "unrelated chain holds no foreign row");
  assert.equal(stepRes.counts.apply.d2 ?? 0, 0, "unrelated d2 must not be applied");
  assert.deepEqual(stepRes.reads, [], "the delta spends no history read");

  // Differential: the identical publication through the unregistered
  // (full-path) shape converges to the same entry.
  const h2 = makeHarness(durableTransport({ dB: legacyPage }));
  h2.publish(S, live0);
  await ticks();
  await h2.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "dB" });
  assert.equal(h2.entry(S, "dB").context.length, 0, "precondition: full-path entry also starts without context");
  h2.publishRaw(S, live1);
  await ticks();
  const full = h2.entry(S, "dB");
  assert.deepEqual(
    entry.messages.map((row) => row.id),
    full.messages.map((row) => row.id),
    "targeted ingest result matches the full path (messages)",
  );
  assert.deepEqual(
    entry.context.map((row) => row.id).sort(),
    full.context.map((row) => row.id).sort(),
    "targeted ingest result matches the full path (context)",
  );
});

test("delegation-id resume hops arriving together widen transitively, matching the full path", async () => {
  const S = "sess-f2-delegation-hops";
  const K = 8;
  const makeLive = () => {
    const rows = [taskRow("call-0", "d0"), childText("hist-0", "call-0", "seed")];
    for (let i = 1; i <= K; i += 1) {
      rows.push(
        taskRow(`call-${i}`, `seg-${i}`, {
          toolArgs: { agent: "explorer", task: "brief", resume: i === 1 ? "d0" : `seg-${i - 1}` },
        }),
      );
    }
    rows.push(childText("hist-k", `call-${K}`, "bulk final"));
    return rows;
  };
  const h = makeHarness(durableTransport());
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d0" });
  h.publish(S, makeLive().slice(0, 2));
  await ticks();

  // The whole continuation arrives in one publication, reversed.
  const bulk = makeLive();
  const reversed = [bulk[0], bulk[1], ...bulk.slice(2).reverse()];
  h.publish(S, reversed);
  await ticks();
  const entry = h.entry(S, "d0");
  assert.equal(contentOf(entry.messages, "hist-k"), "bulk final", "the last segment's child lands");

  const h2 = makeHarness(durableTransport());
  await h2.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d0" });
  h2.publish(S, makeLive().slice(0, 2));
  h2.publishRaw(S, reversed);
  const full = h2.entry(S, "d0");
  assert.deepEqual(
    entry.messages.map((row) => row.id),
    full.messages.map((row) => row.id),
    "targeted ingest result matches the full path (messages)",
  );
  assert.deepEqual(
    entry.context.map((row) => row.id).sort(),
    full.context.map((row) => row.id).sort(),
    "targeted ingest result matches the full path (context)",
  );
});

test("a continuation resuming a live-only segment by delegation id is not dropped", async () => {
  const S = "sess-f2-live-only-hop";
  // call-B exists only live (arrived before the entry was opened, never in
  // its durable context); call-C resumes it by delegation id `dB`.
  const segB = taskRow("call-B", "dB", {
    toolArgs: { agent: "explorer", task: "brief", resume: "call-A" },
  });
  const segC = taskRow("call-C", "dC", {
    toolArgs: { agent: "explorer", task: "brief", resume: "dB" },
  });
  const live0 = [
    taskRow("call-A", "dA"),
    segB,
    childText("hist-A", "call-A", "first segment"),
  ];
  const live1 = [...live0, segC, childText("hist-C", "call-C", "third segment")];

  const h = makeHarness(durableTransport());
  h.publish(S, live0);
  await ticks();
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "dA" });
  assert.equal(
    h.entry(S, "dA").context.some((row) => row.toolCallId === "call-B"),
    false,
    "precondition: the live-only segment is not in the durable context",
  );
  h.publish(S, live0);
  await ticks();

  h.publish(S, live1);
  await ticks();
  const entry = h.entry(S, "dA");
  assert.equal(contentOf(entry.messages, "hist-C"), "third segment", "the third segment's child lands");

  const h2 = makeHarness(durableTransport());
  h2.publish(S, live0);
  await ticks();
  await h2.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "dA" });
  h2.publish(S, live0);
  h2.publishRaw(S, live1);
  await ticks();
  const full = h2.entry(S, "dA");
  assert.deepEqual(
    entry.messages.map((row) => row.id),
    full.messages.map((row) => row.id),
    "targeted ingest result matches the full path (messages)",
  );
  assert.deepEqual(
    entry.context.map((row) => row.id).sort(),
    full.context.map((row) => row.id).sort(),
    "targeted ingest result matches the full path (context)",
  );
});
