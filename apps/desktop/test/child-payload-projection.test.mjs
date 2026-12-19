/**
 * Reduced delegate-child rows (`childPayloadSummary`) are display-only shape
 * facts in a bounded main read: the Task card keeps its legacy open signal,
 * a full row always wins over its reduced copy at every merge/cache
 * boundary, and a reduced row is never admitted to a delegate's standalone
 * history (panel entry, entry-less live view, or live activity).
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { buildTranscriptEntries, subagentRunsEqual } = await import("../src/lib/assistant-turns.ts");
const {
  durableCoversLiveSessionMessages,
  mergeLiveSessionMessages,
  preserveFullChildRows,
} = await import("../src/lib/session-transcript.ts");
const {
  applySubagentLiveRows,
  createSubagentHistoryEntry,
  isLiveActivityCandidate,
  subagentHistoryMessages,
} = await import("../src/lib/subagent-history.ts");

const stamp = (index) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
const usage = { inputTokens: 10, outputTokens: 5, totalTokens: 15, cacheReadTokens: 0 };

const msg = (id, role, content, extra = {}) => ({
  id,
  role,
  content,
  createdAt: stamp(1),
  ...extra,
});

// A handle-less legacy Task (no delegationId anywhere) with one assistant
// child (thinking + answer + usage) and one steering user child.
const fullRows = () => [
  msg("user", "user", "Audit the store"),
  msg("task", "tool", "report", { toolName: "Task", toolCallId: "task-1" }),
  msg("child-answer", "assistant", "Two dead branches.", {
    thinking: "Looking for the reducer",
    parentToolCallId: "task-1",
    agentName: "code-reviewer",
    usage,
  }),
  msg("child-steer", "user", "Focus on the store.", {
    parentToolCallId: "task-1",
    agentName: "code-reviewer",
  }),
  msg("final", "assistant", "Removed both."),
];

const reduced = (rows) =>
  rows.map((row) =>
    row.parentToolCallId
      ? {
          ...row,
          content: "",
          thinking: undefined,
          childPayloadSummary: {
            hasContent: row.content.trim().length > 0,
            hasThinking: typeof row.thinking === "string" && row.thinking.length > 0,
          },
        }
      : row,
  );

function delegateOf(rows) {
  const { entries } = buildTranscriptEntries(rows);
  for (const entry of entries) {
    if (entry.kind !== "assistant-turn") continue;
    for (const part of entry.parts) {
      if (part.kind !== "activity") continue;
      const item = part.items.find((candidate) => candidate.kind === "tool" && candidate.delegate);
      if (item) return item.delegate;
    }
  }
  return undefined;
}

test("task card parity: reduced children keep agentName and the legacy open signal, with no placeholder items", () => {
  const full = delegateOf(fullRows());
  assert.deepEqual(
    full.items.map((item) => item.kind),
    ["thinking", "answer", "steering-user"],
  );
  assert.equal(full.agentName, "code-reviewer");
  assert.equal(full.hasChildRows, true);

  const rows = reduced(fullRows());
  const projected = delegateOf(rows);
  assert.equal(projected.agentName, "code-reviewer", "narrow facts survive reduction");
  assert.deepEqual(projected.items, [], "no summary-only item is fabricated");
  assert.equal(projected.hasChildRows, true, "handle-less legacy run stays openable via shape facts");
  assert.deepEqual(rows[2].usage, usage, "usage facts survive reduction");
  assert.equal(subagentRunsEqual(full, projected), false, "full and reduced runs are not interchangeable");
  assert.equal(subagentRunsEqual(projected, projected), true);
});

test("a reduced child with no content, thinking, or error carries no run facts", () => {
  const rows = reduced(fullRows());
  rows[2] = { ...rows[2], childPayloadSummary: { hasContent: false, hasThinking: false } };
  rows[3] = { ...rows[3], childPayloadSummary: { hasContent: false, hasThinking: false } };
  const projected = delegateOf(rows);
  assert.deepEqual(projected.items, []);
  assert.ok(!projected.hasChildRows);
});

test("a reduced tool child still produces its tool item, as a full row does", () => {
  const rows = reduced([
    msg("user", "user", "Audit"),
    msg("task", "tool", "report", { toolName: "Task", toolCallId: "task-1" }),
    msg("child-read", "tool", "file contents", {
      toolName: "Read",
      toolCallId: "read-1",
      parentToolCallId: "task-1",
      agentName: "code-reviewer",
    }),
  ]);
  const projected = delegateOf(rows);
  assert.deepEqual(
    projected.items.map((item) => item.kind),
    ["tool"],
  );
  assert.equal(projected.hasChildRows, true);
});

const childId = "child-answer";
const fullChild = () =>
  msg(childId, "assistant", "Two dead branches.", {
    parentToolCallId: "task-1",
    agentName: "code-reviewer",
    usage,
  });
const taggedChild = () => ({
  ...fullChild(),
  content: "",
  childPayloadSummary: { hasContent: true, hasThinking: false },
});
const parentRow = () => msg("parent", "assistant", "Working.");

test("live merge: a tagged live row never overwrites its full durable copy", () => {
  const durable = [parentRow(), fullChild()];
  const merged = mergeLiveSessionMessages(durable, [parentRow(), taggedChild()]);
  assert.equal(merged.length, 2);
  assert.equal(merged[1], durable[1], "the full durable object stands");
  assert.equal(merged[1].childPayloadSummary, undefined);
});

test("live merge: a full live row replaces its tagged durable copy even when settled", () => {
  const durable = [parentRow(), taggedChild()];
  const live = [parentRow(), fullChild()];
  const merged = mergeLiveSessionMessages(durable, live);
  assert.equal(merged[1], live[1], "the full live object stands");
  assert.equal(merged[1].content, "Two dead branches.");
});

test("durability cover: a tagged durable row does not cover a full live row", () => {
  assert.equal(durableCoversLiveSessionMessages([taggedChild()], [fullChild()]), false);
  assert.equal(durableCoversLiveSessionMessages([taggedChild()], [taggedChild()]), true);
  assert.equal(durableCoversLiveSessionMessages([fullChild()], [fullChild()]), true);
  assert.equal(durableCoversLiveSessionMessages([fullChild()], [msg("missing", "assistant", "x")]), false);
});

test("cache preservation: a stale tagged row never shadows the full cached copy", () => {
  const full = fullChild();
  const tagged = taggedChild();
  const other = parentRow();
  const preserved = preserveFullChildRows([other, full], [tagged, other]);
  assert.equal(preserved[0], full);
  assert.equal(preserved[1], other);
  // No tagged rows, no cache, or no full counterpart: input identity stands.
  const plain = [fullChild()];
  assert.equal(preserveFullChildRows([full], plain), plain);
  const lone = [tagged];
  assert.equal(preserveFullChildRows(undefined, lone), lone);
  assert.equal(preserveFullChildRows([other], lone), lone);
});

const taskRow = {
  id: "call-1-row",
  role: "tool",
  toolName: "Task",
  toolCallId: "call-1",
  toolArgs: { prompt: "delegate" },
  toolResult: { delegationId: "d1" },
  content: "delegated",
  createdAt: stamp(1),
};
const panelChild = (id, extra = {}) => ({
  id,
  role: "assistant",
  content: `child ${id}`,
  parentToolCallId: "call-1",
  createdAt: stamp(2),
  ...extra,
});

test("panel ingest admits full children but never a tagged one", () => {
  const entry = createSubagentHistoryEntry("s1", "d1", 1);
  const tagged = panelChild("tagged", {
    content: "",
    childPayloadSummary: { hasContent: true, hasThinking: false },
  });
  const full = panelChild("full");
  const published = applySubagentLiveRows(entry, [taskRow, tagged, full]);
  assert.ok(published, "the full child and the Task context route in");
  const ids = published.messages.map((row) => row.id);
  assert.ok(ids.includes("full"), "full child is admitted");
  assert.ok(!ids.includes("tagged"), "tagged child is not admitted to the panel entry");
  assert.ok(published.context.some((row) => row.id === taskRow.id), "Task context still routes in");
});

test("entry-less panel view and live activity exclude tagged rows", () => {
  const tagged = panelChild("tagged", {
    content: "",
    status: "streaming",
    childPayloadSummary: { hasContent: true, hasThinking: false },
  });
  const full = panelChild("full", { status: "streaming" });
  const view = subagentHistoryMessages(undefined, [taskRow, tagged, full]);
  assert.deepEqual(
    view.map((row) => row.id),
    [taskRow.id, "full"],
  );
  const chain = new Set(["call-1"]);
  assert.equal(isLiveActivityCandidate(tagged, chain), false);
  assert.equal(isLiveActivityCandidate(full, chain), true);
});
