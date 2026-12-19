/**
 * The selected delegate tab must not recompute (or re-render) when the main
 * conversation merely streams text into rows outside its chain.
 *
 * The gate covers only that narrow shape — same-length arrays whose changed
 * rows are unrelated same-id assistant replacements — and it consults the
 * authoritative chain `chainCallIdsForEvidence` resolved for the cached
 * projection, never a chain of its own. Two regressions are pinned here:
 * a missing entry (LRU-evicted) must never arm reuse, and an earlier chain
 * segment that exists only in the live tail must keep its child rows
 * change-relevant through the resume edge.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { createSubagentLiveGateCache, resolveGatedLive, selectGatedLive } = await import(
  "../src/lib/subagent-live-gate.ts"
);
const { chainCallIdsForEvidence, replaceLiveRowsById, subagentHistoryMessages } = await import(
  "../src/lib/subagent-history.ts",
);
const { getSessionMessageSnapshot, registerSessionMessageReplacements } = await import(
  "../src/lib/session-transcript-updates.ts",
);

const stamp = (index) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();

const assistant = (id, content, extra = {}) => ({
  id,
  role: "assistant",
  content,
  status: "streaming",
  createdAt: stamp(1),
  ...extra,
});

const taskRow = (id, callId, delegationId, extra = {}) => ({
  id,
  role: "tool",
  toolName: "Task",
  toolCallId: callId,
  toolStatus: "running",
  status: "streaming",
  toolArgs: { agent: "explorer", task: "Delegate brief" },
  toolResult: { details: { delegationId, agent: "explorer", status: "running" } },
  content: "",
  createdAt: stamp(1),
  ...extra,
});

const entry = {
  tabKey: "d-sel",
  canonicalId: "d-sel",
  aliases: ["d-sel", "call-sel"],
  context: [taskRow("sel-task-row", "call-sel", "d-sel")],
  messages: [
    assistant("child-sel-1", "page row one", { parentToolCallId: "call-sel", status: "complete" }),
    assistant("child-sel-2", "page row two", { parentToolCallId: "call-sel", status: "complete" }),
  ],
};

const VISIBLE = new Set(["child-sel-1", "child-sel-2", "sel-live"]);

function liveBase() {
  return [
    taskRow("sel-task-row", "call-sel", "d-sel"),
    assistant("child-sel-1", "page row one", { parentToolCallId: "call-sel", status: "complete" }),
    assistant("sel-live", "own streaming start", { parentToolCallId: "call-sel" }),
    taskRow("sib-task-row", "call-sib", "d-sib", {
      toolStatus: "success",
      status: "complete",
      toolResult: { details: { delegationId: "d-sib", status: "completed" } },
    }),
    assistant("sib-live", "sibling streaming start", { parentToolCallId: "call-sib" }),
    assistant("main-tail", "main streaming start"),
  ];
}

/** The chain a real compute hands the gate, resolved the way the hook does. */
function authoritativeChain(keyEntry, rows) {
  return keyEntry ? chainCallIdsForEvidence(keyEntry, rows) : undefined;
}

/** One gate instance primed with `live`; `calls()` counts recomputes. */
function primed({ live = liveBase(), keyEntry = entry, visibleIds = VISIBLE, tabKey = "d-sel" } = {}) {
  const cache = createSubagentLiveGateCache();
  let computeCalls = 0;
  const key = { sessionId: "s1", tabKey, entry: keyEntry };
  const computeFor = (rows, forEntry) => () => {
    computeCalls += 1;
    return { output: { rows }, visibleIds, chain: authoritativeChain(forEntry, rows) };
  };
  const first = resolveGatedLive(cache, key, live, computeFor(live, keyEntry));
  assert.equal(computeCalls, 1, "first resolve computes");
  return {
    cache,
    live,
    first,
    key,
    calls: () => computeCalls,
    resolve: (nextLive, nextKey = key) =>
      resolveGatedLive(cache, nextKey, nextLive, computeFor(nextLive, nextKey.entry)),
  };
}

const replaced = (rows, index, row) => rows.map((current, at) => (at === index ? row : current));

const assertRecomputes = (gate, nextLive, message, key) => {
  const before = gate.calls();
  // A function builds the next array from the primed baseline, so unchanged
  // rows keep object identity and only the intended delta reaches the gate.
  const rows = typeof nextLive === "function" ? nextLive(gate.live) : nextLive;
  assert.notEqual(gate.resolve(rows, key), gate.first, message);
  assert.equal(gate.calls(), before + 1, message);
};

test("unrelated main and sibling assistant deltas reuse, composing across frames", () => {
  const gate = primed();
  const base = gate.live;
  const withMain = replaced(base, 5, assistant("main-tail", "main streaming start plus token"));
  assert.equal(gate.resolve(withMain), gate.first, "main-tail delta reuses");
  const withSibling = replaced(
    withMain,
    4,
    assistant("sib-live", "sibling streaming start plus token", { parentToolCallId: "call-sib" }),
  );
  assert.equal(gate.resolve(withSibling), gate.first, "sibling delta on top still reuses");
  assert.equal(gate.calls(), 1, "no recompute happened");
  // Selector identity stays on the rendered array while the baseline advances.
  const gate2 = primed();
  const base2 = gate2.live;
  const withMain2 = replaced(base2, 5, assistant("main-tail", "main streaming start plus token"));
  assert.equal(selectGatedLive(gate2.cache, gate2.key, withMain2), base2, "selector keeps identity");
  const withOwn = replaced(withMain2, 2, assistant("sel-live", "own token", { parentToolCallId: "call-sel" }));
  assert.equal(selectGatedLive(gate2.cache, gate2.key, withOwn), withOwn, "own frame publishes");
});

test("the chain's own rows recompute: visible, live-activity, and parent-gaining", () => {
  assertRecomputes(
    primed(),
    (rows) => replaced(rows, 2, assistant("sel-live", "own plus token", { parentToolCallId: "call-sel" })),
    "own visible delta recomputes",
  );
  assertRecomputes(
    primed(),
    (rows) => replaced(rows, 5, assistant("main-tail", "now a child row", { parentToolCallId: "call-sel" })),
    "parent gain recomputes",
  );
  assertRecomputes(
    primed(),
    (rows) => replaced(rows, 4, assistant("sib-live", "reparented", { parentToolCallId: "call-other" })),
    "parent change recomputes",
  );
  assertRecomputes(
    primed(),
    (rows) => replaced(rows, 5, assistant("main-other", "main streaming start")),
    "id change recomputes",
  );
});

test("tool-row replacements recompute even outside the chain", () => {
  const toolRow = {
    id: "sib-tool", role: "tool", toolName: "Bash", toolCallId: "bash-sib",
    parentToolCallId: "call-sib", toolStatus: "running", status: "streaming",
    toolArgs: { command: "ls" }, content: "", createdAt: stamp(2),
  };
  const base = [...liveBase(), toolRow];
  const changed = replaced(base, base.length - 1, { ...toolRow, toolArgs: { command: "pwd" } });
  assertRecomputes(primed({ live: base }), changed, "foreign tool delta recomputes");
  const settledTask = taskRow("sel-task-row", "call-sel", "d-sel", {
    toolStatus: "success",
    status: "complete",
    toolResult: { details: { delegationId: "d-sel", agent: "explorer", status: "completed" } },
  });
  assertRecomputes(
    primed(),
    (rows) => replaced(rows, 0, settledTask),
    "own Task settlement recomputes",
  );
});

test("the visible guard alone keeps a drawn foreign row relevant", () => {
  const visible = new Set([...VISIBLE, "main-tail"]);
  assertRecomputes(
    primed({ visibleIds: visible }),
    (rows) => replaced(rows, 5, assistant("main-tail", "main plus token")),
    "drawn main row recomputes",
  );
});

test("appends never reuse: foreign, main, own, and Task appends recompute", () => {
  const base = liveBase();
  const appends = [
    [...base, assistant("sib-new", "sibling new row", { parentToolCallId: "call-sib" })],
    [...base, assistant("main-new", "main new row")],
    [...base, assistant("sel-new", "own new row", { parentToolCallId: "call-sel" })],
    [...base, taskRow("resume-row", "call-resume", "d-sel", { toolArgs: { agent: "explorer", resume: "d-sel" } })],
  ];
  for (const next of appends) assertRecomputes(primed(), next, "append recomputes");
});

test("structural uncertainty recomputes: shrink, insert, reorder, malformed", () => {
  const base = liveBase();
  assertRecomputes(primed(), base.slice(0, -1), "shrink recomputes");
  assertRecomputes(
    primed(),
    [...base.slice(0, 2), assistant("inserted", "inserted row"), ...base.slice(2)],
    "insert recomputes",
  );
  assertRecomputes(
    primed(),
    (rows) => [rows[1], rows[0], ...rows.slice(2)],
    "reorder recomputes",
  );
  // The gate itself must not classify an unreadable row as reuse (a stub
  // compute stands in: the real resolver legitimately cannot read it either).
  const gate = primed();
  let calls = 0;
  const out = resolveGatedLive(gate.cache, gate.key, replaced(gate.live, 5, null), () => {
    calls += 1;
    return { output: { rows: "fresh" }, visibleIds: VISIBLE };
  });
  assert.notEqual(out, gate.first, "malformed row recomputes");
  assert.equal(calls, 1, "gate fell through to compute");
});

test("entry, session, tab, and identical-array handling", () => {
  const gate = primed();
  assert.equal(gate.resolve(gate.live), gate.first, "identical array reuses");
  assert.equal(gate.calls(), 1);
  assertRecomputes(
    gate,
    gate.live,
    "new entry object recomputes",
    { sessionId: "s1", tabKey: "d-sel", entry: { ...entry, messages: entry.messages.slice(0, 1) } },
  );
  assertRecomputes(gate, gate.live, "session switch recomputes", { sessionId: "s2", tabKey: "d-sel", entry });
  assertRecomputes(gate, gate.live, "tab switch recomputes", { sessionId: "s1", tabKey: "d-other", entry });
});

test("regression: a missing entry arms no reuse, so appends are never suppressed", () => {
  // Entry evicted (undefined) while the tab is mounted: the authority cannot
  // resolve a chain, so every change publishes and recomputes.
  const keyWith = (keyEntry) => ({ sessionId: "s1", tabKey: "d-sel", entry: keyEntry });
  const base = liveBase();
  const gate = primed({ keyEntry: undefined });
  const ownAppend = [...base, assistant("sel-new", "own new row", { parentToolCallId: "call-sel" })];
  assertRecomputes(gate, ownAppend, "own append after eviction recomputes", keyWith(undefined));
  const gate2 = primed({ keyEntry: undefined });
  const mainDelta = (rows) => replaced(rows, 5, assistant("main-tail", "main plus token"));
  assertRecomputes(gate2, mainDelta, "even a main delta recomputes without an entry", keyWith(undefined));
  const published = mainDelta(gate2.live);
  assert.equal(
    selectGatedLive(gate2.cache, keyWith(undefined), published),
    published,
    "selector publishes the newest array without an entry",
  );
});

test("regression: an empty authoritative chain arms no reuse", () => {
  const emptyEntry = { tabKey: "d-empty", canonicalId: "d-empty", aliases: [], context: [], messages: [] };
  const key = { sessionId: "s1", tabKey: "d-empty", entry: emptyEntry };
  assert.equal(chainCallIdsForEvidence(emptyEntry, liveBase()).size, 0, "fixture chain is empty");
  const gate = primed({ keyEntry: emptyEntry, visibleIds: new Set(), tabKey: "d-empty" });
  const mainDelta = (rows) => replaced(rows, 5, assistant("main-tail", "main plus token"));
  assertRecomputes(gate, mainDelta, "empty chain recomputes", key);
  const published = mainDelta(gate.live);
  assert.equal(selectGatedLive(gate.cache, key, published), published, "selector publishes");
});

test("regression: a live-only earlier segment keeps its child changes relevant", () => {
  // seg2 is in the entry; seg1 exists only in the live tail, linked by
  // seg2's resume edge. The authoritative chain contains both segments, so
  // a seg1 child delta must recompute — a gate derivation seeded only from
  // the entry missed it because its resume walk ran backwards.
  const seg1Task = taskRow("seg1-row", "call-seg1", "d-seg1");
  const seg2Task = taskRow("seg2-row", "call-seg2", "d-seg2", {
    toolArgs: { agent: "explorer", resume: "d-seg1" },
  });
  const segEntry = {
    tabKey: "d-seg2",
    canonicalId: "d-seg2",
    aliases: ["d-seg2", "call-seg2"],
    context: [seg2Task],
    messages: [
      assistant("seg2-child", "seg2 page row", { parentToolCallId: "call-seg2", status: "complete" }),
    ],
  };
  const live = [
    seg1Task,
    seg2Task,
    assistant("seg2-child", "seg2 page row", { parentToolCallId: "call-seg2", status: "complete" }),
    assistant("seg1-live", "seg1 live start", { parentToolCallId: "call-seg1" }),
    assistant("main-tail", "main streaming start"),
  ];
  const chain = chainCallIdsForEvidence(segEntry, live);
  assert.ok(chain.has("call-seg1") && chain.has("call-seg2"), "authoritative chain spans both segments");
  const gate = primed({ live, keyEntry: segEntry, visibleIds: new Set(["seg2-child"]), tabKey: "d-seg2" });
  const seg1Delta = replaced(live, 3, assistant("seg1-live", "seg1 live start plus token", { parentToolCallId: "call-seg1" }));
  assertRecomputes(gate, seg1Delta, "seg1 child delta recomputes");
  // The narrow optimization still applies to rows outside both segments.
  const gate2 = primed({ live, keyEntry: segEntry, visibleIds: new Set(["seg2-child"]), tabKey: "d-seg2" });
  const mainDelta = replaced(live, 4, assistant("main-tail", "main plus token"));
  assert.equal(gate2.resolve(mainDelta), gate2.first, "main delta still reuses");
  assert.equal(gate2.calls(), 1);
});

test("owned hot projection: the current row's content-only stream patches in place without re-sorting history", () => {
  // The stream that matters sits in the middle: a middle replacement cannot
  // be the old tail trick, and the entries surrounding the patched row must
  // keep identity so the panel's row blocks stay mounted.
  let probeReads = 0;
  const probe = (row) => new Proxy(row, { get: (target, prop, receiver) => { probeReads += 1; return Reflect.get(target, prop, receiver); } });
  const durable = [];
  for (let index = 0; index < 3500; index += 1) {
    durable.push(probe({
      id: `hist-${index}`,
      role: "assistant",
      content: `row ${index}`,
      status: "complete",
      createdAt: stamp(1),
      parentToolCallId: "call-sel",
      announceOrder: index + 2,
    }));
  }
  const historical = {
    tabKey: "d-sel",
    canonicalId: "d-sel",
    aliases: ["d-sel", "call-sel"],
    order: "announce",
    status: "ready",
    hasMoreAfter: false,
    pages: [],
    context: [taskRow("sel-task-row", "call-sel", "d-sel")],
    messages: durable,
    livePending: [],
    finalized: true,
    liveDuringRead: false,
    refreshing: false,
  };
  const streamRow = (content) => ({
    id: "hist-1750",
    role: "assistant",
    content,
    status: "streaming",
    createdAt: stamp(1),
    parentToolCallId: "call-sel",
    announceOrder: 1752,
  });
  const liveOf = (content) => [
    taskRow("sel-task-row", "call-sel", "d-sel"),
    streamRow(content),
  ];
  const compute = (liveRows) => () => {
    const rows = subagentHistoryMessages(historical, liveRows);
    return {
      output: { rows },
      visibleIds: new Set(rows.map((row) => row.id)),
      chain: chainCallIdsForEvidence(historical, liveRows),
      liveActivityIds: new Set(),
      // The hook's patch seam, built from the same production splice the
      // hook uses; the gate alone decides when a frame may use it.
      patch: (previous, messageReplacements) => ({
        rows: replaceLiveRowsById(previous.rows, messageReplacements),
      }),
    };
  };
  const cache = createSubagentLiveGateCache();
  const key = { sessionId: "s1", tabKey: "d-sel", entry: historical };
  const firstLive = liveOf("stream v1");
  const first = resolveGatedLive(cache, key, firstLive, compute(firstLive));
  const position = first.output.rows.findIndex((row) => row.id === "hist-1750");
  assert.equal(first.output.rows[position].content, "stream v1", "first frame patches the current row");
  // Fresh probes bound to the next frame are what measure it: rows read
  // while resolving it, captured before any assertion reads a row itself.
  probeReads = 0;
  const secondLive = [firstLive[0], probe(streamRow("stream v2"))];
  const second = resolveGatedLive(cache, key, secondLive, compute(secondLive));
  const readsDuringSecondFrame = probeReads;
  assert.notEqual(second.output.rows, first.output.rows, "a content frame still publishes a new projection");
  assert.equal(second.output.rows.length, first.output.rows.length, "no row is added or lost");
  const secondIds = second.output.rows.map((row) => row.id);
  const firstIds = first.output.rows.map((row) => row.id);
  assert.deepEqual(secondIds, firstIds, "canonical order is preserved exactly");
  const secondPosition = second.output.rows.findIndex((row) => row.id === "hist-1750");
  assert.equal(secondPosition, position, "the patched row keeps its slot");
  assert.equal(second.output.rows[secondPosition].content, "stream v2", "the streamed content lands");
  for (const at of [0, 1, 100, position - 1, position + 1, second.output.rows.length - 1]) {
    assert.equal(second.output.rows[at], first.output.rows[at], `untouched row ${at} keeps identity`);
  }
  assert.ok(
    readsDuringSecondFrame < 20000,
    `a content-only owned frame must not re-sort history (rows read: ${readsDuringSecondFrame})`,
  );
});

/**
 * Registered-snapshot block identity: a frame registered through the real
 * session-transcript-updates path shares unchanged 64-row blocks with its
 * predecessor, so the gate must visit only the changed block's rows — while
 * every verdict (reuse, patch, recompute) stays exactly the row-wise one.
 * Row visits are counted at the array boundary: each indexed read the gate
 * makes on either array is one visit. Registration is fixture setup and
 * happens before counting starts.
 */
function countedRows(rows, visits) {
  return new Proxy(rows, {
    get(target, prop, receiver) {
      if (typeof prop === "string" && /^(0|[1-9]\d*)$/.test(prop)) visits.count += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
}

function bigLive() {
  const rows = [taskRow("sel-task-row", "call-sel", "d-sel")];
  for (let index = 0; index < 3500; index += 1) {
    rows.push(assistant(`main-${index}`, `row ${index}`, { status: "complete" }));
  }
  rows.push(assistant("sel-live", "own streaming start", { parentToolCallId: "call-sel" }));
  return rows;
}

// One gate primed on `base`; the compute stands in with the real projection
// helpers for the patch path and a plain marker result otherwise.
function primedBig(base, { withPatch = false } = {}) {
  const cache = createSubagentLiveGateCache();
  const key = { sessionId: "s1", tabKey: "d-sel", entry };
  let calls = 0;
  const computeFor = (rows) => () => {
    calls += 1;
    const result = {
      output: { rows },
      visibleIds: new Set(["sel-live"]),
      chain: authoritativeChain(entry, rows),
    };
    if (withPatch) {
      result.patch = (previous, messageReplacements, activityReplacements) => ({
        rows: replaceLiveRowsById(previous.rows, messageReplacements),
        activity: replaceLiveRowsById(previous.rows, activityReplacements),
      });
      result.liveActivityIds = new Set();
    }
    return result;
  };
  const first = resolveGatedLive(cache, key, base, computeFor(base));
  assert.equal(calls, 1, "priming computes once");
  return { cache, key, first, calls: () => calls, computeFor };
}

// Register the real way a streamed frame is published: a slice with the
// replacement applied, registered at the replaced indices. The counting
// proxy wraps the slice before registration because snapshot identity is
// keyed on the array object itself — wrapping after would register a
// different object than the gate looks up. Registration reads count as
// setup and are reset before the frame reaches the gate.
function registeredFrame(base, replacements, visits) {
  const next = base.slice();
  for (const index of replacements.keys()) next[index] = replacements.get(index);
  const counted = countedRows(next, visits);
  const registered = registerSessionMessageReplacements(base, counted, [...replacements.keys()]);
  visits.count = 0;
  return registered;
}

test("snapshot blocks: an irrelevant frame on 3500 rows reuses visiting only one block", () => {
  const base = bigLive();
  getSessionMessageSnapshot(base);
  const gate = primedBig(base);
  const visits = { count: 0 };
  const frame = registeredFrame(base, new Map([
    [2000, assistant("main-1999", "main row 1999 plus token", { status: "complete" })],
  ]), visits);
  const out = resolveGatedLive(
    gate.cache, gate.key, frame, gate.computeFor(frame),
  );
  const counted = visits.count;
  assert.equal(out, gate.first, "irrelevant registered delta still reuses");
  assert.equal(gate.calls(), 1, "no recompute happened");
  assert.ok(counted < 200, `one 64-row block visited, not 3500 rows (visits: ${counted})`);
});

test("snapshot blocks: an owned frame on 3500 rows patches visiting only one block", () => {
  const base = bigLive();
  getSessionMessageSnapshot(base);
  const gate = primedBig(base, { withPatch: true });
  const ownIndex = base.length - 1;
  const visits = { count: 0 };
  const frame = registeredFrame(base, new Map([
    [ownIndex, assistant("sel-live", "own streaming plus token", { parentToolCallId: "call-sel" })],
  ]), visits);
  const out = resolveGatedLive(
    gate.cache, gate.key, frame, gate.computeFor(frame),
  );
  const counted = visits.count;
  assert.notEqual(out, gate.first, "owned frame publishes a patched projection");
  assert.equal(gate.calls(), 1, "patch, not recompute");
  assert.equal(out.output.rows[ownIndex].content, "own streaming plus token", "patch lands");
  assert.deepEqual(
    out.output.rows.map((row) => row.id),
    frame.map((row) => row.id),
    "patched rows keep the live array's ids and order",
  );
  assert.ok(counted < 400, `patch stays bounded (visits: ${counted})`);
});

test("snapshot blocks: an unregistered clone falls back to the row-wise verdict", () => {
  const base = bigLive();
  getSessionMessageSnapshot(base);
  const gate = primedBig(base);
  // Same rows, same one irrelevant replacement, but a plain slice nobody
  // registered: peek finds nothing, so the gate reads rows itself.
  const frame = base.slice();
  frame[2000] = assistant("main-1999", "main row 1999 plus token", { status: "complete" });
  const visits = { count: 0 };
  const out = resolveGatedLive(
    gate.cache, gate.key, countedRows(frame, visits), gate.computeFor(frame),
  );
  const counted = visits.count;
  assert.equal(out, gate.first, "row-wise path still reuses");
  assert.ok(counted >= 3500, `fallback reads the rows (visits: ${counted})`);
});

test("snapshot blocks: owner mismatch takes the row-wise path, never block trust", () => {
  const base = bigLive();
  getSessionMessageSnapshot(base);
  const gate = primedBig(base);
  // A different registered owner (a fresh getSessionMessageSnapshot on an
  // unrelated array) carrying an owned replacement: blocks must not be
  // trusted across owners, and the row-wise verdict is recompute.
  const plain = base.slice();
  const ownIndex = base.length - 1;
  plain[ownIndex] = assistant("sel-live", "own streaming plus token", { parentToolCallId: "call-sel" });
  const visits = { count: 0 };
  const foreign = countedRows(plain, visits);
  getSessionMessageSnapshot(foreign);
  visits.count = 0;
  const out = resolveGatedLive(
    gate.cache, gate.key, foreign, gate.computeFor(foreign),
  );
  const counted = visits.count;
  assert.notEqual(out, gate.first, "owner mismatch recomputes through the row-wise path");
  assert.ok(counted >= 3500, `owner mismatch reads the rows (visits: ${counted})`);
});

test("snapshot blocks: duplicate ids in a registered pair still refuse the patch", () => {
  const base = bigLive();
  getSessionMessageSnapshot(base);
  const gate = primedBig(base, { withPatch: true });
  // Registering a rewrite that duplicates an id: the snapshot's unique flag
  // is false and its index no longer covers every row, so neither proof may
  // stand in for the duplicate check.
  const dup = base.slice();
  dup[10] = assistant("main-0", "duplicate id row", { status: "complete" });
  const registered = registerSessionMessageReplacements(base, dup, [10]);
  assert.equal(getSessionMessageSnapshot(registered).unique, false, "fixture pair is non-unique");
  const out = resolveGatedLive(gate.cache, gate.key, registered, gate.computeFor(registered));
  assert.equal(gate.calls(), 2, "duplicate-id frame recomputes instead of patching");
  assert.notEqual(out, gate.first);
});

test("snapshot blocks: a branch from the pre-patch baseline still patches (no stale blocks)", () => {
  const base = bigLive();
  getSessionMessageSnapshot(base);
  const gate = primedBig(base, { withPatch: true });
  const ownIndex = base.length - 1;
  const ownFrame = (content) => registeredFrame(base, new Map([
    [ownIndex, assistant("sel-live", content, { parentToolCallId: "call-sel" })],
  ]), { count: 0 });
  const patched = resolveGatedLive(gate.cache, gate.key, ownFrame("own v2"), gate.computeFor(base));
  assert.equal(patched.output.rows[ownIndex].content, "own v2", "owned frame patches");
  assert.equal(gate.calls(), 1, "patch, not recompute");
  // Branch from the original baseline: the owned row reverts to v1 there,
  // so against the advanced baseline it is a drawn replacement the patch
  // must carry. Stale baseline blocks would skip that block entirely.
  const branched = registeredFrame(base, new Map([
    [2000, assistant("main-1999", "branched main token", { status: "complete" })],
  ]), { count: 0 });
  const out = resolveGatedLive(gate.cache, gate.key, branched, gate.computeFor(branched));
  assert.equal(gate.calls(), 1, "branch patches without recompute");
  assert.equal(out.output.rows[ownIndex].content, "own streaming start", "reverted row lands via patch");
});
