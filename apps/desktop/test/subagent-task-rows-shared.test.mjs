/**
 * The two transcript providers (title and chain keys) select the conversation's
 * `Task` calls from the same messages snapshot. Selecting independently handed
 * each provider its own array, so the index behind their maps was built twice
 * per `Task` change: its cache is keyed by the selected array itself.
 *
 * These tests pin the shared selection: one array for one immutable source,
 * a fresh selection for a new source, the local incremental cursor and
 * previous-identity reuse kept, and exactly one index build for the pair.
 * Build work is counted in element reads through a proxy (the same technique
 * as the chain-index tests), never timed.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const {
  createSubagentTaskCallCache,
  subagentTaskCallRows,
} = await import("../src/lib/subagent-task-rows.ts");
const { isTaskCallRow } = await import("../src/lib/subagent-task-call.ts");
const { subagentTranscriptIndex } = await import("../src/lib/subagent-index.ts");
const { subagentTaskTitles, subagentTaskAgents } =
  await import("../src/lib/subagent-title.ts");
const { reuseReferences } = await import("../src/lib/transcript-summary.ts");

const AT = "2026-10-18T00:00:00.000Z";

function taskCall(id, callId, { description, resume, delegationId = "d1", agent = "explorer" } = {}) {
  return {
    id,
    role: "tool",
    content: "",
    createdAt: AT,
    toolName: "Task",
    toolCallId: callId,
    toolStatus: "success",
    toolArgs: {
      agent,
      task: "a long brief that is never a title",
      ...(description === undefined ? {} : { description }),
      ...(resume === undefined ? {} : { resume }),
    },
    toolResult: {
      details: {
        delegationId,
        agent,
        status: "completed",
        startedAt: 1_000,
      },
    },
  };
}

function row(id, role, extra = {}) {
  return { id, role, content: "", createdAt: AT, ...extra };
}

const readRow = row("r1", "tool", {
  toolName: "Read",
  toolCallId: "read-1",
  toolStatus: "success",
  toolArgs: { path: "apps/desktop/src/lib/subagent-index.ts" },
  toolResult: { content: "export {}" },
});

function conversation() {
  return [
    row("u1", "user", { content: "delegate" }),
    taskCall("t1", "call-1", { description: "Fix the cache", delegationId: "d1" }),
    row("a1", "assistant", { content: "Working." }),
    readRow,
    taskCall("t2", "call-2", {
      description: "Continue the cache work",
      resume: "d1",
      delegationId: "d2",
    }),
    // A Task-shaped row without a call id names no chain and is not selected.
    row("t3", "tool", { toolName: "Task", toolArgs: { description: "No id" } }),
  ];
}

/** Element-read counter over an array: one index build reads every row. */
function countedReads(messages) {
  const stats = { reads: 0 };
  const proxy = new Proxy(messages, {
    get(target, key, receiver) {
      if (typeof key === "string" && /^\d+$/.test(key)) stats.reads += 1;
      return Reflect.get(target, key, receiver);
    },
  });
  return { proxy, stats };
}

test("both providers' caches select the identical array for one source", () => {
  const messages = conversation();
  const titleCache = createSubagentTaskCallCache();
  const chainCache = createSubagentTaskCallCache();

  const fromTitle = subagentTaskCallRows(messages, titleCache);
  const fromChain = subagentTaskCallRows(messages, chainCache);

  // The point of the share: the very same array object, so the index cache
  // keyed by that array serves both providers with one build.
  assert.equal(fromChain, fromTitle);
  assert.deepEqual(
    fromTitle.map((message) => message.id),
    ["t1", "t2"],
  );
  assert.ok(fromTitle.every(isTaskCallRow));
  // Re-asking with either cache for the same source keeps the identity.
  assert.equal(subagentTaskCallRows(messages, titleCache), fromTitle);
  assert.equal(subagentTaskCallRows(messages, chainCache), fromTitle);
});

test("the shared array resolves the same titles, agents and chain keys", () => {
  const messages = conversation();
  const shared = subagentTaskCallRows(messages, createSubagentTaskCallCache());
  const index = subagentTranscriptIndex(shared);

  assert.deepEqual(
    [...subagentTaskTitles(shared).entries()].sort(),
    [...index.titles.entries()].sort(),
  );
  assert.deepEqual(
    [...subagentTaskAgents(shared).entries()].sort(),
    [...index.agents.entries()].sort(),
  );
  assert.equal(index.titles.get("d1"), "Fix the cache");
  assert.equal(index.titles.get("d2"), "Fix the cache");
  assert.equal(index.agents.get("d2"), "explorer");
  assert.equal(index.chainKeys.get("call-2"), "call-1");
  assert.equal(index.chainKeys.get("d2"), "call-1");
});

test("one index build serves the pair; two filtered arrays built twice", () => {
  const messages = conversation();

  // Baseline, the pre-share behavior: each provider filtered its own array,
  // and the index (keyed by the array it is handed) built once per array.
  const baselineA = countedReads(messages.filter(isTaskCallRow));
  const baselineB = countedReads(messages.filter(isTaskCallRow));
  subagentTranscriptIndex(baselineA.proxy);
  assert.ok(baselineA.stats.reads > 0, "first filtered array builds the index");
  subagentTranscriptIndex(baselineB.proxy);
  assert.ok(
    baselineB.stats.reads > 0,
    "second, distinct filtered array builds the index again",
  );

  // Shared: both providers hand the index the same array (here observed
  // through one proxy, so its reads are the build work), and the second
  // ask is a cache hit with no reads at all.
  const shared = subagentTaskCallRows(messages, createSubagentTaskCallCache());
  assert.equal(shared, subagentTaskCallRows(messages, createSubagentTaskCallCache()));
  const observed = countedReads(shared);
  const first = subagentTranscriptIndex(observed.proxy);
  assert.ok(observed.stats.reads > 0, "the shared array builds the index once");
  observed.stats.reads = 0;
  const second = subagentTranscriptIndex(observed.proxy);
  assert.equal(second, first);
  assert.equal(observed.stats.reads, 0, "the second provider reuses the build");
});

test("a new source array is a new selection, never the stale share", () => {
  const messages = conversation();
  const cache = createSubagentTaskCallCache();
  const first = subagentTaskCallRows(messages, cache);

  // Same rows, new array identity: an immutable-snapshot boundary, so the
  // selection must not be reused across it.
  const copied = [...messages];
  const fromCopy = subagentTaskCallRows(copied, cache);
  assert.notEqual(fromCopy, first);
  assert.deepEqual(
    fromCopy.map((message) => message.id),
    first.map((message) => message.id),
  );

  // A replaced Task row in a new source is picked up, not served stale.
  const retitled = taskCall("t1", "call-1", {
    description: "Fix the other cache",
    delegationId: "d1",
  });
  const changed = [retitled, ...messages.slice(1)];
  const fromChanged = subagentTaskCallRows(changed, createSubagentTaskCallCache());
  assert.equal(fromChanged[0], retitled);
  assert.equal(subagentTranscriptIndex(fromChanged).titles.get("d1"), "Fix the other cache");
});

test("local incremental filtering and previous-identity reuse are kept", () => {
  const messages = conversation();
  const cache = createSubagentTaskCallCache();
  const first = subagentTaskCallRows(messages, cache);

  // An ordinary streamed append changes the source but no Task row: the
  // selection is element-identical, and the providers' reuseReferences
  // collapses it back to the previous array identity (their memo boundary).
  const streamed = [...messages, row("a2", "assistant", { content: "Working.." })];
  const afterStream = subagentTaskCallRows(streamed, cache);
  assert.equal(afterStream.length, first.length);
  assert.ok(afterStream.every((message, index) => message === first[index]));
  assert.equal(reuseReferences(first, afterStream), first);

  // The lagged second provider still resolves the new source through its
  // own cursor and lands on the same shared array.
  const otherCache = createSubagentTaskCallCache();
  assert.equal(subagentTaskCallRows(messages, otherCache), first);
  const otherAfter = subagentTaskCallRows(streamed, otherCache);
  assert.equal(reuseReferences(first, otherAfter), first);
});

test("an empty conversation selects one shared empty array", () => {
  const messages = [];
  const first = subagentTaskCallRows(messages, createSubagentTaskCallCache());
  assert.deepEqual(first, []);
  assert.equal(first, subagentTaskCallRows(messages, createSubagentTaskCallCache()));
});
