/**
 * The pinned live-activity strip beside the delegate history window.
 *
 * The strip must reuse the transcript's own row conversion
 * (buildSubagentTranscriptUnits over buildSubagentTranscript turns) and
 * identity (the stable unit key `${kind}-${messageId}`), never the message
 * id alone: one assistant message can be two units (thinking + answer), so
 * a window slice that cuts between them must not hide the undrawn half,
 * and a thinking-only streaming reply must render its thinking unit rather
 * than an empty answer bubble.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const { buildSubagentTranscript } = await import("../src/lib/subagent-transcript.ts");
const {
  buildSubagentTranscriptUnits,
  liveActivityStripUnits,
} = await import("../src/lib/subagent-hydration.ts");
const tabSource = await readFile(
  new URL("../src/components/workpanel/SubagentTranscriptTab.tsx", import.meta.url),
  "utf8",
);

const stamp = (index) =>
  new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString();
const taskRow = (callId, delegationId) => ({
  id: `${callId}-row`,
  role: "tool",
  toolName: "Task",
  toolCallId: callId,
  toolArgs: { prompt: "delegate" },
  toolResult: { delegationId, details: { delegationId } },
  content: "delegated",
  createdAt: stamp(1),
});
const keys = (units) => units.map((unit) => unit.key);

function unitsFor(messages, delegationId = "d1") {
  const transcript = buildSubagentTranscript(messages, delegationId);
  assert.ok(transcript, "transcript builds");
  return buildSubagentTranscriptUnits(transcript.turns);
}

test("strip: thinking-only streaming reply renders its thinking unit, not an empty answer", () => {
  const call = taskRow("call-1", "d1");
  const reply = {
    id: "asst-live",
    role: "assistant",
    content: "",
    thinking: "reasoning in flight",
    status: "streaming",
    parentToolCallId: "call-1",
    createdAt: stamp(2),
  };
  const all = unitsFor([call, reply]);
  assert.deepEqual(keys(all.filter((u) => u.messageId === "asst-live")), ["thinking-asst-live"]);
  // Nothing mounted: the strip carries the thinking unit itself.
  assert.deepEqual(keys(liveActivityStripUnits(all, [reply], [], null)), ["thinking-asst-live"]);
});

test("strip: a slice cut between thinking and answer keeps the undrawn unit", () => {
  const call = taskRow("call-1", "d1");
  const reply = {
    id: "asst-live",
    role: "assistant",
    content: "partial answer",
    thinking: "reasoning in flight",
    status: "streaming",
    parentToolCallId: "call-1",
    createdAt: stamp(2),
  };
  const all = unitsFor([call, reply]);
  const slice = all.filter((u) => u.key === "thinking-asst-live");
  assert.deepEqual(keys(liveActivityStripUnits(all, [reply], slice, null)), [
    "answer-asst-live",
  ]);
  // And the mirrored cut (answer mounted, thinking undrawn) keeps thinking.
  const slice2 = all.filter((u) => u.key === "answer-asst-live");
  assert.deepEqual(keys(liveActivityStripUnits(all, [reply], slice2, null)), [
    "thinking-asst-live",
  ]);
});

test("strip: drawn tool rows stay excluded by key; prompt exclusion does not hide children", () => {
  const call = taskRow("call-1", "d1");
  const running = {
    id: "tool-live",
    role: "tool",
    toolName: "Bash",
    toolCallId: "bash-1",
    parentToolCallId: "call-1",
    toolArgs: { command: "ls" },
    toolStatus: "running",
    status: "streaming",
    content: "",
    createdAt: stamp(2),
  };
  const all = unitsFor([call, running]);
  const toolUnit = all.find((u) => u.key === "tool-tool-live");
  assert.ok(toolUnit, "tool unit exists");
  assert.deepEqual(keys(liveActivityStripUnits(all, [running], [toolUnit], null)), []);
  // A separately mounted prompt (key prompt-…) excludes only itself.
  const prompt = all.find((u) => u.kind === "prompt");
  assert.ok(prompt, "prompt unit exists");
  assert.deepEqual(keys(liveActivityStripUnits(all, [running], [], prompt)), [
    "tool-tool-live",
  ]);
});

test("strip: output in flight keeps its answer unit; settled rows are never offered", () => {
  const call = taskRow("call-1", "d1");
  const reply = {
    id: "asst-live",
    role: "assistant",
    content: "streaming body",
    thinking: "reasoning in flight",
    status: "streaming",
    parentToolCallId: "call-1",
    createdAt: stamp(2),
  };
  const all = unitsFor([call, reply]);
  assert.deepEqual(keys(liveActivityStripUnits(all, [reply], [], null)), [
    "thinking-asst-live",
    "answer-asst-live",
  ]);
  // Membership comes from the caller projection (history.liveActivity):
  // a settled row is simply absent from that list, so nothing renders.
  assert.deepEqual(keys(liveActivityStripUnits(all, [], [], null)), []);
});

test("tab: the strip reuses transcript units keyed by unit key, not message id", () => {
  assert.doesNotMatch(
    tabSource,
    /mountedIds|kind: row\.role === "tool" \? "tool" : "answer"/,
    "Tab must not re-derive row kinds or dedupe by message id",
  );
  assert.match(tabSource, /liveActivityStripUnits\(transcriptUnits, history\.liveActivity, visibleUnits, promptUnit\)/);
});
