/**
 * One authoritative subagent index per source revision, shared by every
 * public query — driven through the real registration entries of
 * `session-transcript-updates.ts` and the canonical public API
 * `subagentTranscriptIndex`, with no per-consumer cursor in between.
 *
 * Contract under test (the next implementation stage):
 *
 * 1. Inert change, same source owner: replacing an ordinary root row's text
 *    (a middle row, not the streaming tail) or appending a text-only child
 *    row to a settled `Task` cannot change any delegation fact, so the
 *    canonical query must return the previous immutable index object and
 *    must not re-read the unchanged history. Row-property reads are the
 *    operation count: a full rebuild reads every property of every row, a
 *    source-aware reuse reads only the changed region (bounded by the
 *    64-row source block), independent of transcript length N.
 * 2. Relevant change: a nested child `Task`, a child usage report, or a
 *    `TaskWait` lifecycle/usage report must never be judged inert: the new
 *    answer must equal an independent full rebuild (the canonical API over
 *    an unregistered copy of the same rows), and the previously returned
 *    index object must keep answering for its own revision.
 * 3. No trusted change-set (owner switch, rewrite registration, raw array):
 *    fall back to the full analysis and stay correct; older snapshots are
 *    never mutated by newer events.
 *
 * On the current canonical implementation, (1) is expected RED — a new
 * messages array always rebuilds `WeakMap` entry and rescans every row —
 * while (2) and (3) are GREEN, pinning the correctness that must survive.
 */
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const AT = "2026-10-13T00:00:00.000Z";

/**
 * Ceiling for row-property reads in one inert register+query round. A
 * block-local judgement touches at most one 64-row block's fields, so this
 * leaves generous headroom over that while staying far below one full
 * pass over even the smaller fixture (600 rows × several fields each).
 */
const INERT_READ_BUDGET = 1500;
const INERT_GROWTH_SLACK = 512;

const IDS = ["d1", "call-1", "dnested", "nested-1", "d-other", "other-call", "unknown", ""];

function message(id, role, content, extra = {}) {
  return { id, role, content, createdAt: AT, ...extra };
}
const user = (id, content = "go") => message(id, "user", content);
const assistant = (id, content, extra = {}) => message(id, "assistant", content, extra);

function task(id, callId, { delegationId, description, resume, parentToolCallId, agent = "explorer" } = {}) {
  return message(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: delegationId ? "success" : "running",
    ...(parentToolCallId ? { parentToolCallId } : {}),
    toolArgs: {
      agent,
      task: "long brief that must never be a title",
      ...(description ? { description } : {}),
      ...(resume ? { resume } : {}),
    },
    ...(delegationId
      ? { toolResult: { details: { delegationId, agent, status: "running", startedAt: 1_000 } } }
      : {}),
  });
}

function lifecycle(id, entries) {
  return message(id, "tool", "", {
    toolName: "TaskWait",
    toolCallId: `lifecycle-${id}`,
    toolStatus: "success",
    toolArgs: {},
    toolResult: { details: { delegations: entries } },
  });
}

/**
 * Wrap a row so every property read the analysis side makes is counted.
 * Identity is stable (one proxy per row), so block/row identity checks in
 * the source registration observe the same objects a real store hands over.
 */
function countedRow(raw, stats) {
  return new Proxy(raw, {
    get(target, key, receiver) {
      if (typeof key === "string" && key !== "__proto__") stats.reads += 1;
      return Reflect.get(target, key, receiver);
    },
    has(target, key) {
      stats.reads += 1;
      return Reflect.has(target, key);
    },
  });
}

/** Every public answer of a `SubagentTranscriptIndex`, for fixed identities. */
function indexFacts(index) {
  const byId = {};
  for (const id of IDS) {
    byId[id] = {
      chain: [...index.chainCallIds(id)].sort(),
      latestCall: index.latestCallId(id),
      latestDelegation: index.latestDelegationId(id),
      title: index.title(id),
      metrics: index.metrics(id),
    };
  }
  const entries = (map) => [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  const byDelegation = (map) =>
    [...map.entries()]
      .map(([id, rows]) => [id, rows.map((row) => row.id)])
      .sort(([a], [b]) => a.localeCompare(b));
  return {
    byId,
    titles: entries(index.titles),
    agents: entries(index.agents),
    chainKeys: entries(index.chainKeys),
    metricsByCallId: entries(index.metricsByCallId),
    userOriginRows: [...index.userOriginRows].sort(),
    userOriginMessages: index.userOriginMessages.map((row) => row.id),
    lifecycleRows: index.lifecycleRows.map((row) => row.id),
    taskRowsByDelegationId: byDelegation(index.taskRowsByDelegationId),
  };
}

let server;
let api;

before(async () => {
  server = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const updates = await server.ssrLoadModule("/src/lib/session-transcript-updates.ts");
  const index = await server.ssrLoadModule("/src/lib/subagent-index.ts");
  api = {
    getSessionMessageSnapshot: updates.getSessionMessageSnapshot,
    registerSessionMessageAppend: updates.registerSessionMessageAppend,
    registerSessionMessageReplacement: updates.registerSessionMessageReplacement,
    registerSessionMessageRewrite: updates.registerSessionMessageRewrite,
    registerSessionMessageInsert: updates.registerSessionMessageInsert,
    subagentTranscriptIndex: index.subagentTranscriptIndex,
  };
});

after(async () => {
  await server.close();
});

/**
 * Independent full oracle: the canonical API over a plain copy of the array.
 * The copy carries no source registration, so it must take the full path
 * whatever reuse the registered array earned.
 */
function oracleFacts(messages) {
  return indexFacts(api.subagentTranscriptIndex(messages.slice()));
}

/**
 * A settled delegation (`call-1`/`d1`, handle present, no metrics of its
 * own) amid `filler` background rows. Returns counted rows plus the plain
 * root row at index 1, so replacements can be built without spread-reading
 * a counted proxy.
 */
function baseTranscript(filler) {
  const stats = { reads: 0 };
  const rawRoot = assistant("root-1", "Root prose before delegation.");
  const raw = [
    user("u1"),
    rawRoot,
    ...Array.from({ length: filler }, (_, i) =>
      i % 2 === 0 ? user(`bg-u${i}`, `q${i}`) : assistant(`bg-a${i}`, `a${i}`)),
    task("t1", "call-1", { delegationId: "d1", description: "Review auth flow" }),
    assistant("c0", "Child working.", { parentToolCallId: "call-1" }),
    assistant("tail-1", "Waiting for the child."),
  ];
  const rows = raw.map((row) => countedRow(row, stats));
  return { stats, rows, rawRoot, rootIndex: 1 };
}

test("inert root replacement under one source owner reuses the index without rescanning history", () => {
  const measure = (filler) => {
    const { stats, rows, rawRoot, rootIndex } = baseTranscript(filler);
    api.getSessionMessageSnapshot(rows);
    const held = api.subagentTranscriptIndex(rows);
    const heldFacts = indexFacts(held);

    const replacement = countedRow({ ...rawRoot, content: "Root prose (revised)." }, stats);
    const next = rows.slice();
    next[rootIndex] = replacement;

    stats.reads = 0;
    const registered = api.registerSessionMessageReplacement(rows, next, rootIndex);
    const index = api.subagentTranscriptIndex(registered);
    const facts = indexFacts(index);
    const reads = stats.reads;

    return { reads, index, held, facts, heldFacts, registered, rowCount: rows.length };
  };

  const small = measure(600);
  const large = measure(2400);
  assert.ok(
    large.reads <= small.reads + INERT_GROWTH_SLACK,
    `inert-change reads grew with history size: ${small.reads} @600 filler -> ${large.reads} @2400 filler`,
  );
  for (const measured of [small, large]) {
    assert.ok(
      measured.reads <= INERT_READ_BUDGET,
      `inert root replacement read ${measured.reads} row properties for ${measured.rowCount} rows; ` +
        `history must be re-read O(1) per change, not O(N) (budget ${INERT_READ_BUDGET})`,
    );
    assert.equal(measured.index, measured.held, "one authoritative index object must serve the inert revision");
    assert.deepEqual(measured.facts, measured.heldFacts, "inert revision answers exactly as its predecessor");
    assert.deepEqual(measured.facts, oracleFacts(measured.registered), "reused index must match a full rebuild");
  }
  console.log(`SUBAGENT_SOURCE_REUSE inert root reads small=${small.reads} large=${large.reads}`);
});

test("inert child text append to a settled Task reuses the index without rescanning history", () => {
  const { stats, rows } = baseTranscript(1200);
  api.getSessionMessageSnapshot(rows);
  const held = api.subagentTranscriptIndex(rows);
  const heldFacts = indexFacts(held);

  // Text-only child row: a parent identity, but no usage to fold and no
  // acceptance left to settle (call-1 already carries its delegation
  // handle), so no delegation fact can move.
  const appended = countedRow(
    assistant("c1", "Child still working.", { parentToolCallId: "call-1" }),
    stats,
  );
  const next = [...rows, appended];

  stats.reads = 0;
  const registered = api.registerSessionMessageAppend(rows, next);
  const index = api.subagentTranscriptIndex(registered);
  const facts = indexFacts(index);
  const reads = stats.reads;

  assert.ok(
    reads <= INERT_READ_BUDGET,
    `inert child append read ${reads} row properties for ${rows.length} rows; ` +
      `history must be re-read O(1) per change, not O(N) (budget ${INERT_READ_BUDGET})`,
  );
  assert.equal(index, held, "one authoritative index object must serve the inert revision");
  assert.deepEqual(facts, heldFacts, "inert revision answers exactly as its predecessor");
  assert.deepEqual(facts, oracleFacts(registered), "reused index must match a full rebuild");
  console.log(`SUBAGENT_SOURCE_REUSE inert child reads=${reads} rows=${rows.length}`);
});

test("relevant changes never reuse a stale index and never mutate the held snapshot", () => {
  const { stats, rows } = baseTranscript(200);
  api.getSessionMessageSnapshot(rows);
  let current = rows;
  let index = api.subagentTranscriptIndex(current);
  const heldFacts = indexFacts(index);
  assert.deepEqual(index.chainCallIds("d1"), new Set(["call-1"]));
  assert.equal(index.title("d1"), "Review auth flow");
  assert.equal(index.metrics("d1"), null, "no segment, lifecycle or child figure reported yet");

  const step = (registered, options) => {
    const { expectNewObject = true } = options ?? {};
    const nextIndex = api.subagentTranscriptIndex(registered);
    if (expectNewObject) {
      assert.notEqual(nextIndex, index, "a relevant change must publish a new index object");
    }
    assert.deepEqual(
      indexFacts(nextIndex),
      oracleFacts(registered),
      "every public query must match an independent full rebuild",
    );
    index = nextIndex;
    current = registered;
    return nextIndex;
  };

  // An ordinary child tool end: no delegation fact moves, but only the
  // answers are pinned here — reuse vs. conservative rebuild is the next
  // stage's choice, stale answers are not.
  step(api.registerSessionMessageAppend(current, [...current, countedRow(
    message("ct1", "tool", "", {
      toolName: "Bash",
      toolCallId: "child-tool-1",
      toolStatus: "success",
      parentToolCallId: "call-1",
      toolArgs: { command: "printf done" },
      toolResult: { stdout: "done" },
    }),
    stats,
  )], { expectNewObject: false }));

  // A nested Task dispatched by the child is a delegation in its own right.
  step(api.registerSessionMessageAppend(current, [...current, countedRow(
    task("tn1", "nested-1", {
      delegationId: "dnested",
      description: "Nested probe",
      parentToolCallId: "call-1",
    }),
    stats,
  )]));
  assert.deepEqual(index.chainCallIds("dnested"), new Set(["nested-1"]));
  assert.equal(index.title("dnested"), "Nested probe");

  // The child's own usage report folds into the parent chain.
  step(api.registerSessionMessageAppend(current, [...current, countedRow(
    assistant("c2", "Child reporting.", {
      parentToolCallId: "call-1",
      usage: { inputTokens: 1000, outputTokens: 100 },
    }),
    stats,
  )]));
  assert.equal(index.metrics("d1")?.contextTokens, 1100);
  assert.equal(index.metrics("d1")?.contextProvenance, "child");

  // A TaskWait roster report carries the figures the segment never did.
  step(api.registerSessionMessageAppend(current, [...current, countedRow(
    lifecycle("w1", [{
      delegationId: "d1",
      status: "completed",
      turns: 3,
      toolCalls: 4,
      contextTokens: 9000,
      usage: { operationId: "op-w1", totalTokens: 777 },
    }]),
    stats,
  )]));
  const waitMetrics = index.metrics("d1");
  assert.equal(waitMetrics?.turns, 3);
  assert.equal(waitMetrics?.toolCalls, 4);
  assert.equal(waitMetrics?.contextTokens, 9000);
  assert.equal(waitMetrics?.contextProvenance, "lifecycle");
  assert.deepEqual(index.lifecycleRows.map((row) => row.id), ["w1"]);

  // The snapshot handed out before all of these events is untouched.
  assert.deepEqual(
    indexFacts(api.subagentTranscriptIndex(rows)),
    heldFacts,
    "a held index must keep answering for its own revision",
  );
});

test("owner switch, rewrite registration and raw arrays fall back without disturbing held results", () => {
  const { stats, rows } = baseTranscript(200);
  api.getSessionMessageSnapshot(rows);
  const held = api.subagentTranscriptIndex(rows);
  const heldFacts = indexFacts(held);
  const heldOwner = api.getSessionMessageSnapshot(rows).owner;

  // A raw, never-registered array of the same rows takes the full path and
  // agrees with the held answer.
  assert.deepEqual(
    indexFacts(api.subagentTranscriptIndex(rows.slice())),
    heldFacts,
    "unregistered arrays must fall back to a correct full analysis",
  );

  // A rewrite registration carries no change-set: it must re-analyse (the
  // Task title changed) and must not reuse the held index.
  const taskIndex = rows.findIndex((row) => row.toolCallId === "call-1");
  const restated = rows.slice();
  restated[taskIndex] = countedRow(
    task("t1", "call-1", { delegationId: "d1", description: "Restated title" }),
    stats,
  );
  const rewritten = api.registerSessionMessageRewrite(rows, restated);
  assert.equal(api.getSessionMessageSnapshot(rewritten).owner, heldOwner);
  const rewrittenIndex = api.subagentTranscriptIndex(rewritten);
  assert.notEqual(rewrittenIndex, held, "an unproven rewrite must not reuse the held index");
  assert.equal(rewrittenIndex.title("d1"), "Restated title");
  assert.deepEqual(indexFacts(rewrittenIndex), oracleFacts(rewritten));

  // A different conversation is a different owner with its own answers.
  const otherStats = { reads: 0 };
  const other = [
    user("ou1"),
    task("ot1", "other-call", { delegationId: "d-other", description: "Other work" }),
  ].map((row) => countedRow(row, otherStats));
  api.getSessionMessageSnapshot(other);
  assert.notEqual(api.getSessionMessageSnapshot(other).owner, heldOwner);
  const otherIndex = api.subagentTranscriptIndex(other);
  assert.equal(otherIndex.title("d-other"), "Other work");
  assert.deepEqual(otherIndex.chainCallIds("d-other"), new Set(["other-call"]));
  assert.deepEqual(indexFacts(otherIndex), oracleFacts(other));

  // Neither event disturbed the originally held snapshot.
  assert.deepEqual(indexFacts(held), heldFacts, "held snapshot survives later revisions and owners");
  assert.equal(held.title("d1"), "Review auth flow");
});

test("out-of-order generation reads never rewind the owner or pollute held snapshots", () => {
  const { stats, rows, rawRoot, rootIndex } = baseTranscript(200);
  api.getSessionMessageSnapshot(rows);
  const gen0 = api.subagentTranscriptIndex(rows);
  const gen0Facts = indexFacts(gen0);

  // gen1: an inert root replacement (reuses gen0's index object).
  const revised = rows.slice();
  revised[rootIndex] = countedRow({ ...rawRoot, content: "Root prose (revised)." }, stats);
  const gen1Rows = api.registerSessionMessageReplacement(rows, revised, rootIndex);
  const gen1 = api.subagentTranscriptIndex(gen1Rows);
  assert.equal(gen1, gen0, "inert gen1 reuses the gen0 index object");

  // gen2: a relevant nested Task lands — a new index object is published.
  const gen2Rows = api.registerSessionMessageAppend(gen1Rows, [...gen1Rows, countedRow(
    task("tn1", "nested-1", {
      delegationId: "dnested",
      description: "Nested probe",
      parentToolCallId: "call-1",
    }),
    stats,
  )]);
  const gen2 = api.subagentTranscriptIndex(gen2Rows);
  assert.notEqual(gen2, gen0);
  assert.deepEqual(indexFacts(gen2), oracleFacts(gen2Rows));

  // Out-of-order reads: the held gen0/gen1 arrays answer for their own
  // revision and must not rewind the owner pointer...
  assert.equal(api.subagentTranscriptIndex(rows), gen0);
  assert.equal(api.subagentTranscriptIndex(gen1Rows), gen1);
  assert.deepEqual(indexFacts(gen0), gen0Facts, "held snapshot was not polluted by gen2");
  assert.equal(gen0.title("dnested"), "");
  assert.equal(gen2.title("dnested"), "Nested probe");

  // ...so a gen3 inert append still diffs against gen2 (the owner's latest
  // entry), reuses its index object, and equals a full rebuild.
  const gen3Rows = api.registerSessionMessageAppend(gen2Rows, [...gen2Rows, countedRow(
    assistant("c9", "Child still nested.", { parentToolCallId: "call-1" }),
    stats,
  )]);
  const gen3 = api.subagentTranscriptIndex(gen3Rows);
  assert.equal(gen3, gen2, "gen3 inert append must reuse the owner's latest index, not gen0's");
  assert.deepEqual(indexFacts(gen3), oracleFacts(gen3Rows));
  assert.deepEqual(indexFacts(gen0), gen0Facts, "gen0 still untouched after gen3");
});

test("one new array seen by several consumers resolves to the single canonical index", () => {
  const { stats, rows } = baseTranscript(200);
  api.getSessionMessageSnapshot(rows);

  // Two independent consumers ask about the same new array (e.g. dock and
  // transcript tab after one streamed frame): one build, one object.
  const first = api.subagentTranscriptIndex(rows);
  const second = api.subagentTranscriptIndex(rows);
  assert.equal(second, first);

  const nextRows = api.registerSessionMessageAppend(rows, [...rows, countedRow(
    assistant("c-new", "Fresh child text.", { parentToolCallId: "call-1" }),
    stats,
  )]);
  const consumerA = api.subagentTranscriptIndex(nextRows);
  const consumerB = api.subagentTranscriptIndex(nextRows);
  assert.equal(consumerB, consumerA, "consumers share the canonical index for a revision");
  assert.equal(consumerA, first, "the inert append also reuses the held canonical index");
  assert.deepEqual(indexFacts(consumerA), oracleFacts(nextRows));
});

/** A `Task` row restated with segment metrics in its result details. */
function taskWithMetrics(id, callId, delegationId, metrics) {
  return message(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: "success",
    toolArgs: { agent: "explorer", task: "long brief", description: "Review auth flow" },
    toolResult: {
      details: {
        delegationId,
        agent: "explorer",
        status: "completed",
        startedAt: 1_000,
        ...metrics,
      },
    },
  });
}

test("relevant Task metrics replacement rebuilds from the relevant rows only, not the whole history", () => {
  const measure = (filler) => {
    const { stats, rows } = baseTranscript(filler);
    api.getSessionMessageSnapshot(rows);
    const held = api.subagentTranscriptIndex(rows);
    const heldFacts = indexFacts(held);
    assert.equal(held.metrics("d1"), null);

    const taskIndex = rows.findIndex((row) => row.toolCallId === "call-1");
    const next = rows.slice();
    next[taskIndex] = countedRow(
      taskWithMetrics("t1", "call-1", "d1", {
        turns: 5,
        toolCalls: 7,
        contextTokens: 4242,
        usage: { operationId: "op-t1", totalTokens: 999 },
      }),
      stats,
    );

    stats.reads = 0;
    const registered = api.registerSessionMessageReplacement(rows, next, taskIndex);
    const index = api.subagentTranscriptIndex(registered);
    const secondConsumer = api.subagentTranscriptIndex(registered);
    const facts = indexFacts(index);
    const reads = stats.reads;
    return { reads, index, secondConsumer, held, facts, heldFacts, registered, rowCount: rows.length };
  };

  const small = measure(600);
  const large = measure(2400);
  assert.ok(
    large.reads <= small.reads + INERT_GROWTH_SLACK,
    `relevant-rebuild reads grew with history size: ${small.reads} @600 filler -> ${large.reads} @2400 filler`,
  );
  for (const measured of [small, large]) {
    assert.ok(
      measured.reads <= INERT_READ_BUDGET,
      `relevant Task metrics replacement read ${measured.reads} row properties for ${measured.rowCount} rows; ` +
        `only rows that can move a delegation fact may be traversed (budget ${INERT_READ_BUDGET})`,
    );
    assert.notEqual(measured.index, measured.held, "a relevant change must publish a new index object");
    assert.equal(measured.secondConsumer, measured.index, "consumers share the one rebuilt index");
    assert.deepEqual(measured.facts, oracleFacts(measured.registered), "rebuilt index must match a full rebuild");
    assert.equal(measured.index.metrics("d1")?.turns, 5);
    assert.equal(measured.index.metrics("d1")?.toolCalls, 7);
    assert.equal(measured.index.metrics("d1")?.contextTokens, 4242);
    assert.deepEqual(indexFacts(measured.held), measured.heldFacts, "held snapshot keeps its own revision");
    assert.equal(measured.held.metrics("d1"), null);
  }
  console.log(`SUBAGENT_SOURCE_REUSE relevant Task reads small=${small.reads} large=${large.reads}`);
});

test("relevant child usage and TaskWait appends rebuild from the relevant rows only", () => {
  const measure = (filler) => {
    const { stats, rows } = baseTranscript(filler);
    api.getSessionMessageSnapshot(rows);
    const held = api.subagentTranscriptIndex(rows);
    const heldFacts = indexFacts(held);

    stats.reads = 0;
    const withChild = api.registerSessionMessageAppend(rows, [...rows, countedRow(
      assistant("c2", "Child reporting.", {
        parentToolCallId: "call-1",
        usage: { inputTokens: 1000, outputTokens: 100 },
      }),
      stats,
    )]);
    const afterChild = api.subagentTranscriptIndex(withChild);
    const childReads = stats.reads;
    const childFacts = indexFacts(afterChild);

    stats.reads = 0;
    const withWait = api.registerSessionMessageAppend(withChild, [...withChild, countedRow(
      lifecycle("w1", [{
        delegationId: "d1",
        status: "completed",
        turns: 3,
        toolCalls: 4,
        contextTokens: 9000,
        usage: { operationId: "op-w1", totalTokens: 777 },
      }]),
      stats,
    )]);
    const afterWait = api.subagentTranscriptIndex(withWait);
    const waitReads = stats.reads;
    const waitFacts = indexFacts(afterWait);
    return { childReads, waitReads, afterChild, afterWait, childFacts, waitFacts, held, heldFacts, withChild, withWait };
  };

  const small = measure(600);
  const large = measure(2400);
  for (const [label, smallReads, largeReads] of [
    ["child usage", small.childReads, large.childReads],
    ["TaskWait", small.waitReads, large.waitReads],
  ]) {
    assert.ok(
      largeReads <= smallReads + INERT_GROWTH_SLACK,
      `${label} reads grew with history size: ${smallReads} @600 filler -> ${largeReads} @2400 filler`,
    );
    assert.ok(smallReads <= INERT_READ_BUDGET, `${label} read ${smallReads} row properties (budget ${INERT_READ_BUDGET})`);
    assert.ok(largeReads <= INERT_READ_BUDGET, `${label} read ${largeReads} row properties (budget ${INERT_READ_BUDGET})`);
  }
  for (const measured of [small, large]) {
    assert.notEqual(measured.afterChild, measured.held);
    assert.deepEqual(measured.childFacts, oracleFacts(measured.withChild), "child usage rebuild matches a full rebuild");
    assert.equal(measured.afterChild.metrics("d1")?.contextTokens, 1100);
    assert.notEqual(measured.afterWait, measured.afterChild);
    assert.deepEqual(measured.waitFacts, oracleFacts(measured.withWait), "TaskWait rebuild matches a full rebuild");
    assert.equal(measured.afterWait.metrics("d1")?.contextTokens, 9000);
    assert.equal(measured.afterWait.metrics("d1")?.contextProvenance, "lifecycle");
    assert.deepEqual(measured.afterWait.lifecycleRows.map((row) => row.id), ["w1"]);
    assert.deepEqual(indexFacts(measured.held), measured.heldFacts, "held snapshot untouched");
  }
  console.log(
    `SUBAGENT_SOURCE_REUSE relevant append reads child small=${small.childReads} large=${large.childReads} ` +
      `wait small=${small.waitReads} large=${large.waitReads}`,
  );
});

test("insert and rewrite registrations stay exactly equal to a full rebuild", () => {
  const { stats, rows } = baseTranscript(600);
  api.getSessionMessageSnapshot(rows);
  const held = api.subagentTranscriptIndex(rows);
  const heldFacts = indexFacts(held);

  // Insert a nested Task just before the tail row (its own block only).
  const insertAt = rows.length - 1;
  const inserted = rows.slice();
  inserted.splice(insertAt, 0, countedRow(
    task("tn1", "nested-1", {
      delegationId: "dnested",
      description: "Nested probe",
      parentToolCallId: "call-1",
    }),
    stats,
  ));
  const afterInsert = api.registerSessionMessageInsert(rows, inserted, insertAt);
  const insertIndex = api.subagentTranscriptIndex(afterInsert);
  assert.notEqual(insertIndex, held);
  assert.deepEqual(indexFacts(insertIndex), oracleFacts(afterInsert), "insert rebuild matches a full rebuild");
  assert.equal(insertIndex.title("dnested"), "Nested probe");
  assert.deepEqual(insertIndex.chainCallIds("dnested"), new Set(["nested-1"]));
  assert.deepEqual(indexFacts(held), heldFacts, "held snapshot untouched by the insert");

  // An ordinary child tool append is fully consumed by the builder's tool-row
  // paths, so pin exact equality with the oracle (reuse is not claimed).
  const afterTool = api.registerSessionMessageAppend(afterInsert, [...afterInsert, countedRow(
    message("ct1", "tool", "", {
      toolName: "Bash",
      toolCallId: "child-tool-1",
      toolStatus: "success",
      parentToolCallId: "call-1",
      toolArgs: { command: "printf done" },
      toolResult: { stdout: "done" },
    }),
    stats,
  )]);
  const toolIndex = api.subagentTranscriptIndex(afterTool);
  assert.deepEqual(indexFacts(toolIndex), oracleFacts(afterTool), "child tool append matches a full rebuild");

  // A rewrite registration after all of the above still matches the oracle,
  // and a stale generation read afterwards still answers for its revision.
  const taskIndex = afterTool.findIndex((row) => row.toolCallId === "call-1");
  const restated = afterTool.slice();
  restated[taskIndex] = countedRow(
    taskWithMetrics("t1", "call-1", "d1", { turns: 2, toolCalls: 1, contextTokens: 123 }),
    stats,
  );
  const rewritten = api.registerSessionMessageRewrite(afterTool, restated);
  const rewriteIndex = api.subagentTranscriptIndex(rewritten);
  assert.deepEqual(indexFacts(rewriteIndex), oracleFacts(rewritten), "rewrite rebuild matches a full rebuild");
  assert.equal(rewriteIndex.metrics("d1")?.contextTokens, 123);
  assert.equal(api.subagentTranscriptIndex(afterInsert), insertIndex, "older generation keeps its own index object");
  assert.deepEqual(indexFacts(api.subagentTranscriptIndex(rows)), heldFacts, "gen0 still untouched after later revisions");
});

test("replacing an empty child assistant row with content under an unsettled resume Task stays oracle-equal", () => {
  // Task B resumes d1 but failed without a handle (error, no details), so
  // its acceptance turns on whether child rows for call-b exist — the one
  // gate `isAcceptedSubagentCall(message, childParents.has(callId))`.
  // childB is present from the start with parentToolCallId set: canonical
  // `childParents` counts row presence, never content, so empty -> nonempty
  // must not move any fact. Validity (`isValidChildAssistant`: role +
  // usage only) is likewise content-free. The reuse predicate must agree.
  const stats = { reads: 0 };
  const usage = { inputTokens: 1000, outputTokens: 100 };
  const childB = (content, status) =>
    message("cb1", "assistant", content, {
      parentToolCallId: "call-b",
      usage,
      ...(status ? { status } : {}),
    });
  const build = (child, extraIds = []) => {
    const rows = [
      user("u1"),
      task("t1", "call-1", { delegationId: "d1", description: "Review auth flow" }),
      message("tb1", "tool", "", {
        toolName: "Task",
        toolCallId: "call-b",
        toolStatus: "error",
        toolArgs: { agent: "explorer", task: "long brief", resume: "d1" },
      }),
      child,
      ...extraIds.map((id) => user(id)),
    ].map((row) => countedRow(row, stats));
    api.getSessionMessageSnapshot(rows);
    const held = api.subagentTranscriptIndex(rows);
    return { rows, held, heldFacts: indexFacts(held) };
  };
  const replaceChild = (rows, nextChild) => {
    const at = rows.findIndex((row) => row.id === "cb1");
    const next = rows.slice();
    next[at] = countedRow(nextChild, stats);
    return { registered: api.registerSessionMessageReplacement(rows, next, at), at };
  };
  // (a) empty -> nonempty, same id/role/parent/usage reference, no status.
  {
    const { rows, held, heldFacts } = build(childB(""), ["bg-0"]);
    const { registered } = replaceChild(rows, childB("Child now speaking."));
    const index = api.subagentTranscriptIndex(registered);
    assert.equal(index, held, "empty->nonempty child replacement must reuse (presence, not content, accepts)");
    assert.deepEqual(indexFacts(index), oracleFacts(registered), "reused index must match full oracle");
    assert.deepEqual([...index.chainCallIds("d1")].sort(), ["call-1", "call-b"]);
    assert.equal(index.metrics("d1")?.contextTokens, 1100);
    assert.deepEqual(indexFacts(held), heldFacts, "held snapshot unchanged");
  }

  // (b) nonempty -> empty (reverse direction).
  {
    const { rows, held } = build(childB("Child speaking."), ["bg-0"]);
    const { registered } = replaceChild(rows, childB(""));
    const index = api.subagentTranscriptIndex(registered);
    assert.equal(index, held, "nonempty->empty child replacement must reuse");
    assert.deepEqual(indexFacts(index), oracleFacts(registered));
  }

  // (c) whitespace-only -> nonempty, and (d) streaming -> complete status-only.
  {
    const { rows, held } = build(childB("   \n  "));
    const { registered } = replaceChild(rows, childB("Child now speaking."));
    assert.equal(api.subagentTranscriptIndex(registered), held, "whitespace->nonempty child replacement must reuse");
    assert.deepEqual(indexFacts(api.subagentTranscriptIndex(registered)), oracleFacts(registered));
  }
  {
    const { rows, held } = build(childB("", "streaming"));
    const { registered } = replaceChild(rows, childB("", "complete"));
    const index = api.subagentTranscriptIndex(registered);
    assert.equal(index, held, "status-only child replacement reuses: neither validity nor acceptance reads status");
    assert.deepEqual(indexFacts(index), oracleFacts(registered), "status-only child replacement must match oracle");
  }

  // (e) sanity: the unsettled gate itself is live — removing childB entirely
  // (rewrite) changes the oracle, proving (a)/(b) are not vacuous.
  {
    const { rows } = build(childB(""));
    const without = rows.filter((row) => row.id !== "cb1");
    const rewritten = api.registerSessionMessageRewrite(rows, without);
    const index = api.subagentTranscriptIndex(rewritten);
    assert.deepEqual(indexFacts(index), oracleFacts(rewritten));
    assert.deepEqual([...index.chainCallIds("d1")], ["call-1"], "without childB the failed resume never starts a run");
  }
  console.log("SUBAGENT_SOURCE_REUSE child-content replacement cases (a)-(e) done");
});

test("a first named child append rebuilds for recorded identity; later named appends reuse", () => {
  const { stats, rows } = baseTranscript(200);
  api.getSessionMessageSnapshot(rows);
  const held = api.subagentTranscriptIndex(rows);
  // The settled call recorded only its requested id so far.
  assert.equal(held.agents.get("d1"), "explorer");

  // The first child row carrying the executed name is late identity
  // evidence under a settled parent: it must rebuild, never reuse stale.
  const named = countedRow(
    assistant("c-named", "Child working under its executed name.", {
      parentToolCallId: "call-1",
      agentName: "Executed Display",
    }),
    stats,
  );
  const withName = api.registerSessionMessageAppend(rows, [...rows, named]);
  const renamed = api.subagentTranscriptIndex(withName);
  assert.notEqual(renamed, held, "first executed-name evidence must publish a new index");
  assert.equal(renamed.agents.get("d1"), "Executed Display");
  assert.deepEqual(indexFacts(renamed), oracleFacts(withName));

  // A later named child row under the same call cannot move the recorded
  // first name, so the revision reuses the renamed index object.
  const later = countedRow(
    assistant("c-later", "Child still working.", {
      parentToolCallId: "call-1",
      agentName: "Executed Display",
    }),
    stats,
  );
  const withLater = api.registerSessionMessageAppend(withName, [...withName, later]);
  const reused = api.subagentTranscriptIndex(withLater);
  assert.equal(reused, renamed, "a later named append under a named call stays inert");
  assert.deepEqual(indexFacts(reused), oracleFacts(withLater));
});
