/**
 * Alias reuse in the per-snapshot subagent index.
 *
 * One snapshot, many identities per chain: every segment answers to its
 * delegation id and its call id, and the dock asks `latestDelegationId` about
 * each candidate (and each parent) before dedupe, the title and metrics only
 * about the survivor. Those questions must not re-derive their answer by
 * walking the delegation list, the call list, or the chain per alias — the
 * counts below patch `Map.prototype.get` around the real production entry
 * (`subagentTranscriptIndex`) and require the per-alias work to stay flat as
 * the chain grows, the same instrument the chain-root scale test uses.
 *
 * The fork and duplicate-row shapes pin the reachable-set semantics the
 * resolution must preserve: a fork sibling no kept resume edge walks back
 * from is its own chain, and an identity shared by duplicate physical rows
 * seeds every row that carries it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const AT = "2026-09-01T00:00:00.000Z";

function message(id, role, content, extra = {}) {
  return { id, role, content, createdAt: AT, ...extra };
}
const user = (id, content = "go") => message(id, "user", content);

function taskCall(id, callId, { delegationId, description, resume, metrics } = {}) {
  return message(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: "running",
    toolArgs: {
      agent: "explorer",
      task: "a long brief",
      ...(description === undefined ? {} : { description }),
      ...(resume === undefined ? {} : { resume }),
    },
    ...(delegationId === undefined
      ? {}
      : {
          toolResult: {
            details: {
              delegationId,
              agent: "explorer",
              status: "running",
              startedAt: 1_000,
              ...(metrics ?? {}),
            },
          },
        }),
  });
}

/** One resume chain of `segments` segments, resumed by alternating id forms. */
function longChain(segments) {
  const rows = [user("u0")];
  for (let i = 0; i < segments; i += 1) {
    rows.push(
      taskCall(`t${i}`, `c-${i}`, {
        delegationId: `d-${i}`,
        description: `Seg ${i}`,
        ...(i === 0 ? {} : { resume: i % 2 === 1 ? `d-${i - 1}` : `c-${i - 1}` }),
        metrics: { turns: i + 1, toolCalls: i + 1, contextTokens: 1_000 + i },
      }),
    );
  }
  return rows;
}

async function setup() {
  const server = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const index = await server.ssrLoadModule("/src/lib/subagent-index.ts");
  const updates = await server.ssrLoadModule("/src/lib/session-transcript-updates.ts");
  return { server, index, updates };
}

const api = await setup();
test.after(() => api.server.close());

test("a fork sibling the kept edge does not walk back from stays its own chain", () => {
  const messages = [
    taskCall("t1", "call-1", { delegationId: "d1", description: "Root", metrics: { turns: 1 } }),
    taskCall("t2", "call-2", { delegationId: "d2", resume: "d1", metrics: { turns: 2 } }),
    taskCall("t3", "call-3", { delegationId: "d3", resume: "d1", metrics: { turns: 3 } }),
  ];
  const idx = api.index.subagentTranscriptIndex(messages);
  for (const alias of ["d1", "d3", "call-1", "call-3"]) {
    assert.deepEqual([...idx.chainCallIds(alias)].sort(), ["call-1", "call-2", "call-3"], alias);
    assert.equal(idx.latestDelegationId(alias), "d3", alias);
    assert.equal(idx.title(alias), "Root", alias);
    assert.equal(idx.metrics(alias).turns, 6, alias);
  }
  for (const alias of ["d2", "call-2"]) {
    assert.deepEqual([...idx.chainCallIds(alias)], ["call-2"], alias);
    assert.equal(idx.latestDelegationId(alias), "d2", alias);
    assert.equal(idx.title(alias), "", alias);
    assert.equal(idx.metrics(alias).turns, 2, alias);
  }
});

test("duplicate physical rows seed every row that carries the identity", () => {
  const messages = [
    taskCall("t1", "call-1", { delegationId: "dup-d", description: "Dup A", metrics: { turns: 1, contextTokens: 100 } }),
    taskCall("t1b", "call-1", { delegationId: "dup-d2", description: "Dup B", metrics: { turns: 2, contextTokens: 200 } }),
    taskCall("t2", "call-9", { delegationId: "dup-d", description: "Dup C disjoint", metrics: { turns: 4, contextTokens: 400 } }),
    taskCall("t3", "call-2", { delegationId: "d2", resume: "dup-d", metrics: { turns: 8 } }),
  ];
  const idx = api.index.subagentTranscriptIndex(messages);
  // `dup-d` is carried by two disjoint rows plus the resume that names it:
  // the union reaches all three calls and folds every segment row.
  assert.deepEqual([...idx.chainCallIds("dup-d")].sort(), ["call-1", "call-2", "call-9"]);
  assert.equal(idx.metrics("dup-d").turns, 15);
  assert.equal(idx.latestDelegationId("dup-d"), "d2");
  // The second row sharing `call-1` reaches only that call; its latest
  // identity is the first row's, and its title is the first row's description.
  assert.deepEqual([...idx.chainCallIds("dup-d2")], ["call-1"]);
  assert.equal(idx.latestDelegationId("dup-d2"), "dup-d");
  assert.equal(idx.title("dup-d2"), "Dup A");
  assert.equal(idx.metrics("dup-d2").turns, 3);
});

/**
 * Per-alias Map reads for one query pattern over every alias of a long chain,
 * counted on the synchronous query loop only (the build is outside the count).
 */
function measureAliases(segments, pattern) {
  const messages = longChain(segments);
  const idx = api.index.subagentTranscriptIndex(messages);
  const aliases = [];
  for (let i = 0; i < segments; i += 1) aliases.push(`d-${i}`, `c-${i}`);
  const original = Map.prototype.get;
  let gets = 0;
  Map.prototype.get = function countGets(...args) {
    gets += 1;
    return original.apply(this, args);
  };
  try {
    for (const alias of aliases) {
      if (pattern === "latest") {
        idx.latestDelegationId(alias);
        idx.latestCallId(alias);
      } else if (pattern === "title") {
        idx.title(alias);
      } else {
        // The dock's per-candidate pattern: dedupe by latest identity first,
        // then title and metrics for the survivor only.
        if (idx.latestDelegationId(alias) === alias) {
          idx.title(alias);
          idx.metrics(alias);
        }
      }
    }
  } finally {
    Map.prototype.get = original;
  }
  return { gets, perAlias: gets / aliases.length };
}

for (const pattern of ["latest", "title", "dock"]) {
  test(`repeated alias queries (${pattern}) do not rescan the chain per alias`, () => {
    const small = measureAliases(8, pattern);
    const big = measureAliases(200, pattern);
    const growth = big.perAlias / small.perAlias;
    console.log(
      `SUBAGENT_ALIAS_REUSE pattern=${pattern} seg8=${small.gets} seg200=${big.gets} ` +
        `perAlias8=${small.perAlias.toFixed(1)} perAlias200=${big.perAlias.toFixed(1)} growth=${growth.toFixed(2)}`,
    );
    assert.ok(
      big.perAlias <= 16,
      `${pattern}: ${big.perAlias.toFixed(1)} Map reads per alias on a 200-segment chain`,
    );
    assert.ok(
      growth <= 1.5,
      `${pattern}: per-alias Map work grew ${growth.toFixed(2)}x from 8 to 200 segments ` +
        `(${small.perAlias.toFixed(1)} then ${big.perAlias.toFixed(1)} per alias)`,
    );
  });
}

test("a metrics-changing row rebuilds the index; an inert text row reuses it", () => {
  const base = longChain(2);
  api.updates.getSessionMessageSnapshot(base);
  const first = api.index.subagentTranscriptIndex(base);
  assert.equal(first.metrics("d-0").turns, 3);

  // A replaced segment row carrying different counters is a new snapshot's
  // facts: the fold must move, never serve the previous snapshot's figures.
  const changed = [
    base[0],
    taskCall("t0", "c-0", {
      delegationId: "d-0",
      description: "Seg 0",
      metrics: { turns: 40, toolCalls: 41, contextTokens: 9_000 },
    }),
    base[2],
  ];
  const changedRegistered = api.updates.registerSessionMessageReplacements(base, changed, [1]);
  const rebuilt = api.index.subagentTranscriptIndex(changedRegistered);
  assert.notEqual(rebuilt, first);
  assert.equal(rebuilt.metrics("d-0").turns, 42);

  // A text-only tail replacement carries no index facts: the canonical
  // source diff proves it inert and reuse is exact.
  const inert = [...changedRegistered, message("a-tail", "assistant", "still working")];
  const inertRegistered = api.updates.registerSessionMessageAppend(changedRegistered, inert);
  const firstInert = api.index.subagentTranscriptIndex(inertRegistered);
  const streamed = [...inertRegistered.slice(0, -1), message("a-tail", "assistant", "still working\u2026")];
  const streamedRegistered = api.updates.registerSessionMessageReplacement(
    inertRegistered,
    streamed,
    streamed.length - 1,
  );
  assert.equal(api.index.subagentTranscriptIndex(streamedRegistered), firstInert);
});
