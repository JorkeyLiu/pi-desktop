/**
 * Operation-count regression for the heavy-session P1 ingest path.
 *
 * The routing test (`subagent-history-ingest-routing`) proves only the owning
 * chain is *applied* per publication. This test proves the stronger bound the
 * remediation needs: for a registered normal-source publication — one child
 * `message_end`, one metadata-only `Task` snapshot — the synchronous ingest
 * does not read semantic fields of unrelated main-history rows (N) or of
 * unrelated cached chains' held rows, and reads only a bounded slice of the
 * touched chain's rows, however large those histories are.
 *
 * Counting is by field reads, not wall clock and not call counts of private
 * helpers: every fixture row is a Proxy that counts reads of the semantic
 * fields chain/ownership logic can read, grouped by filler / other chains /
 * touched chain. Array copies and 64-row block-directory walks read no row
 * fields and are allowed. The rows flow through the real runtime ingest
 * seam (`runtime.ingest(state)` per publication, snapshot registration by
 * the real session-transcript owner) exactly as app-store drives it; only
 * the scoped history transport is stubbed, as in the routing test.
 *
 * Expected on the pre-fix code: filler reads > 0 (evidence concat + chain
 * resolution + live scan), other-chain reads grow with their held rows
 * (per-publication entry-id scans), touched-chain reads grow with its held
 * rows (entry-id scan, snapshot rebuild in reconcile, confirmed-set build).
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

const bundleDir = await mkdtemp(join(tmpdir(), "p1-ingest-bounds-"));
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
  logLevel: "silent",
});
const { createSubagentHistoryRuntime, history, sessionUpdates } = await import(
  pathToFileURL(bundleFile).href
);
const { findSubagentHistoryEntry } = history;
const {
  registerSessionMessageAppend,
  registerSessionMessageInsert,
  registerSessionMessageReplacements,
  registerSessionMessageRewrite,
} = sessionUpdates;

/** Semantic row fields ownership/chain logic may read; array structure is not counted. */
const SEMANTIC = new Set([
  "id", "role", "toolName", "toolCallId", "parentToolCallId", "toolStatus", "status",
  "toolArgs", "toolResult", "content", "usage", "childPayloadSummary",
  "announceOrder", "contextAnchor", "canonicalCoord", "canonicalPosition", "createdAt",
]);
let counting = false;
let counts = { filler: 0, other: 0, target: 0 };
function track(raw, group) {
  return new Proxy(raw, {
    get(target, prop, receiver) {
      if (counting && typeof prop === "string" && SEMANTIC.has(prop)) counts[group] += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
}
const resetCounts = () => {
  counts = { filler: 0, other: 0, target: 0 };
};

const stamp = (index) => new Date(Date.UTC(2026, 0, 1, 0, 0, index % 60)).toISOString();
const taskRaw = (callId, delegationId) => ({
  id: `${callId}-row`,
  role: "tool",
  toolName: "Task",
  toolCallId: callId,
  toolStatus: "success",
  status: "complete",
  toolArgs: { agent: "explorer", task: "brief" },
  toolResult: { details: { delegationId, agent: "explorer", status: "running" } },
  content: "",
  createdAt: stamp(1),
});
const childRaw = (id, parentCallId, content, extra = {}) => ({
  id,
  role: "assistant",
  content,
  status: "streaming",
  parentToolCallId: parentCallId,
  createdAt: stamp(2),
  ...extra,
});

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
  return {
    runtime,
    reads,
    entry: (sessionId, tabKey) => findSubagentHistoryEntry(state.subagentHistory, sessionId, tabKey),
    publish(sessionId, messages) {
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
    publishRaw(sessionId, messages) {
      state = { ...state, activeSessionId: sessionId, messages };
      runtime.ingest(state);
    },
  };
}

async function scenario(t, { fillerCount, targetRows, otherRows }) {
  const S = `sess-bounds-${fillerCount}-${targetRows}`;
  const delegations = Array.from({ length: 12 }, (_, i) => `d${i}`);
  const rawById = new Map();
  const proxied = (raw, group) => {
    const row = track(raw, group);
    rawById.set(raw.id, { raw, row, group });
    return row;
  };
  const groupOf = (d) => (d === "d0" ? "target" : "other");

  // Durable pages: the touched chain holds `targetRows`, each other chain
  // holds `otherRows`. Page rows are the very row objects the live array
  // carries for a chain's first child, as a settled live row would be.
  const pageRows = new Map();
  for (const d of delegations) {
    const count = d === "d0" ? targetRows : otherRows;
    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const raw = childRaw(`c-${d}-${i}`, `call-${d}`, `${d} row ${i}`, { status: "complete" });
      rows.push(proxied(raw, groupOf(d)));
    }
    pageRows.set(d, rows);
  }
  const taskProxies = new Map();
  for (const d of delegations) {
    taskProxies.set(d, proxied(taskRaw(`call-${d}`, d), groupOf(d)));
  }

  const h = makeHarness(async (id, options) => {
    const d = options.historyScope.id;
    const rows = pageRows.get(d) ?? [];
    return {
      session: {
        id,
        title: "Conversation",
        messages: rows,
        messageStart: 10,
        messageEnd: 10 + rows.length,
        hasMoreBefore: false,
        hasMoreAfter: false,
        messageCount: fillerCount + 100,
        historyScope: { kind: "delegation", id: d },
        historyContext: [taskProxies.get(d)],
      },
    };
  });
  for (const d of delegations) {
    await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: d });
  }
  assert.equal(h.reads.length, 12, "one scoped read per opened chain");

  // Live array: unrelated main history, then every chain's Task row and its
  // first child row (the heavy-session shape).
  const filler = [];
  for (let i = 0; i < fillerCount; i += 1) {
    filler.push(proxied({ id: `fill-${i}`, role: "user", content: `filler ${i}`, createdAt: stamp(3) }, "filler"));
  }
  const live0 = [...filler];
  for (const d of delegations) live0.push(taskProxies.get(d));
  for (const d of delegations) live0.push(pageRows.get(d)[0]);
  h.publish(S, live0);

  const targetEntry = () => h.entry(S, "d0");
  assert.equal(targetEntry().messages.length, targetRows, "precondition: touched entry holds its page");
  const readsBefore = h.reads.length;

  // --- Step 1: child message_end on the touched chain only. ---
  const childIndex = live0.findIndex((row) => row.id === "c-d0-0");
  const oldChild = rawById.get("c-d0-0").raw;
  const ended = track(
    {
      ...oldChild,
      status: "complete",
      content: "d0 row 0 final",
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    },
    "target",
  );
  const live1 = live0.slice();
  live1[childIndex] = ended;
  resetCounts();
  counting = true;
  h.publish(S, live1);
  counting = false;
  const childStep = { ...counts };
  t.diagnostic(`child_end N=${fillerCount} M=${targetRows}: ${JSON.stringify(childStep)}`);

  const heldChild = targetEntry().messages.find((row) => row.id === "c-d0-0");
  assert.equal(heldChild?.content, "d0 row 0 final", "touched child end landed in its entry");
  assert.equal(heldChild?.status, "complete", "touched child end settled its status");
  assert.equal(h.reads.length, readsBefore, "child end spends no history read");
  assert.equal(childStep.filler, 0, "child end must not read unrelated main-history fields");
  assert.ok(
    childStep.other <= 60,
    `child end must not scan unrelated chains' held rows (read ${childStep.other})`,
  );
  assert.ok(
    childStep.target <= Math.max(160, targetRows / 4),
    `child end must stay within the touched chain's changed rows (read ${childStep.target} of ${targetRows} held)`,
  );

  // --- Step 2: metadata-only Task snapshot on the touched chain. ---
  const taskIndex = live1.findIndex((row) => row.id === "call-d0-row");
  const oldTask = rawById.get("call-d0-row").raw;
  const snapshot = track(
    {
      ...oldTask,
      toolResult: {
        details: { delegationId: "d0", agent: "explorer", status: "completed", totalTokens: 99 },
      },
    },
    "target",
  );
  const live2 = live1.slice();
  live2[taskIndex] = snapshot;
  resetCounts();
  counting = true;
  h.publish(S, live2);
  counting = false;
  const taskStep = { ...counts };
  t.diagnostic(`task snapshot N=${fillerCount} M=${targetRows}: ${JSON.stringify(taskStep)}`);

  const heldTask = targetEntry().context.find((row) => row.id === "call-d0-row");
  assert.equal(
    heldTask?.toolResult?.details?.status,
    "completed",
    "metadata-only Task snapshot landed in context",
  );
  assert.equal(h.reads.length, readsBefore, "Task snapshot spends no history read");
  assert.equal(taskStep.filler, 0, "Task snapshot must not read unrelated main-history fields");
  assert.ok(
    taskStep.other <= 60,
    `Task snapshot must not scan unrelated chains' held rows (read ${taskStep.other})`,
  );
  assert.ok(
    taskStep.target <= Math.max(160, targetRows / 4),
    `Task snapshot must stay within the touched chain (read ${taskStep.target} of ${targetRows} held)`,
  );

  // --- Step 3: append-form child message_end (a new row under the touched
  // chain's settled call). Before the settled-parent rule this forced the
  // full path; it must land through the delta without scanning held rows.
  const appended = track(
    childRaw("c-d0-new", "call-d0", "d0 appended final", { status: "complete" }),
    "target",
  );
  const live3 = [...live2, appended];
  resetCounts();
  counting = true;
  h.publish(S, live3);
  counting = false;
  const appendStep = { ...counts };
  t.diagnostic(`append child_end N=${fillerCount} M=${targetRows}: ${JSON.stringify(appendStep)}`);
  const heldAppended = targetEntry().messages.find((row) => row.id === "c-d0-new");
  assert.equal(heldAppended?.content, "d0 appended final", "appended child end landed in its entry");
  assert.equal(h.reads.length, readsBefore, "appended child end spends no history read");
  assert.equal(appendStep.filler, 0, "appended child end must not read unrelated main-history fields");
  assert.ok(appendStep.other <= 60, `appended child end must not scan unrelated chains (read ${appendStep.other})`);
  assert.ok(
    appendStep.target <= Math.max(160, targetRows / 4),
    `appended child end must stay within the touched chain's changed rows (read ${appendStep.target} of ${targetRows} held)`,
  );

  // --- Step 4: a second consecutive publication over the same held set
  // (the class a carried identity index used to miss after a page/failure
  // publish replaced the entry object). Same bounds, no warm-up publish.
  const againChild = track(
    { ...rawById.get("c-d0-0").raw, status: "complete", content: "d0 row 0 re-final" },
    "target",
  );
  const live4 = live3.slice();
  live4[childIndex] = againChild;
  resetCounts();
  counting = true;
  h.publish(S, live4);
  counting = false;
  const againStep = { ...counts };
  t.diagnostic(`consecutive child_end N=${fillerCount} M=${targetRows}: ${JSON.stringify(againStep)}`);
  const heldAgain = targetEntry().messages.find((row) => row.id === "c-d0-0");
  assert.equal(heldAgain?.content, "d0 row 0 re-final", "consecutive child end landed in its entry");
  assert.equal(h.reads.length, readsBefore, "consecutive child end spends no history read");
  assert.equal(againStep.filler, 0, "consecutive child end must not read unrelated main-history fields");
  assert.ok(againStep.other <= 60, `consecutive child end must not scan unrelated chains (read ${againStep.other})`);
  assert.ok(
    againStep.target <= Math.max(160, targetRows / 4),
    `consecutive child end must stay within the touched chain's changed rows (read ${againStep.target} of ${targetRows} held)`,
  );
}

test("ingest bounds: child_end and Task snapshot do not read unrelated history (6k / 200)", async (t) => {
  await scenario(t, { fillerCount: 6000, targetRows: 200, otherRows: 20 });
});

test("ingest bounds: child_end and Task snapshot do not read unrelated history (24k / 1500)", async (t) => {
  await scenario(t, { fillerCount: 24000, targetRows: 1500, otherRows: 50 });
});

test("ingest bounds: a bulk continuation chain widens in linear work (reversed segments)", async (t) => {
  const S = "sess-bounds-bulk-chain";
  const K = 140;
  const task0 = track(taskRaw("call-0", "d0"), "target");
  const child0 = track(childRaw("c-0", "call-0", "seed", { status: "complete" }), "target");
  const readImpl = async (id) => ({
    session: {
      id,
      title: "Conversation",
      messages: [child0],
      messageStart: 10,
      messageEnd: 11,
      hasMoreBefore: false,
      hasMoreAfter: false,
      messageCount: 5000,
      historyScope: { kind: "delegation", id: "d0" },
      historyContext: [task0],
    },
  });
  const h = makeHarness(readImpl);
  await h.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d0" });
  h.publish(S, [task0, child0]);

  // K continuation segments arrive in one publication, in reverse resume
  // order, followed by a child under the last segment. Widening must visit
  // each segment once, not rescan every changed row per chain advance.
  const segments = [];
  for (let i = K; i >= 1; i -= 1) {
    segments.push(
      track(
        {
          ...taskRaw(`call-${i}`, `seg-${i}`),
          toolArgs: { agent: "explorer", task: "brief", resume: `call-${i - 1}` },
        },
        "target",
      ),
    );
  }
  const childK = track(childRaw("c-k", `call-${K}`, "bulk final", { status: "complete" }), "target");
  const live1 = [task0, child0, ...segments, childK];

  resetCounts();
  counting = true;
  h.publish(S, live1);
  counting = false;
  t.diagnostic(`bulk chain K=${K}: ${JSON.stringify(counts)}`);

  const entry = h.entry(S, "d0");
  assert.ok(
    entry.context.some((row) => row.toolCallId === `call-${K}`),
    "the last continuation segment joins the entry context",
  );
  assert.equal(entry.messages.find((row) => row.id === "c-k")?.content, "bulk final", "the bulk child lands");
  assert.ok(
    counts.target <= 110 * K,
    `bulk widening must be linear in the segment count (read ${counts.target} for ${K} segments)`,
  );
  assert.equal(counts.filler, 0, "bulk publication must not read unrelated main-history fields");

  // Differential: the identical publication through the unregistered
  // (full-path) shape converges to the same entry.
  const h2 = makeHarness(readImpl);
  await h2.runtime.actions.ensureSubagentHistory({ sessionId: S, tabKey: "d0" });
  h2.publish(S, [task0, child0]);
  h2.publishRaw(S, live1);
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
