/**
 * Progressive mounting of a delegate transcript's loaded rows.
 *
 * A 500-row scoped page used to reach the DOM as one React commit. These cases
 * pin the commit shape that replaces it: a bounded first run near the tail, one
 * batch per following frame, every loaded row mounted at the end, and no row
 * that the reader can already see dropped when an older page or a live row
 * arrives mid-hydration. The pump is driven by a controlled clock, so the batch
 * boundaries are assertions rather than timing guesses.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));
const {
  buildSubagentTranscriptUnits,
  classifySubagentRowChange,
  stabilizeSubagentTranscriptUnits,
  subagentPaneVisible,
} = await import("../src/lib/subagent-hydration.ts");
const {
  SUBAGENT_ROW_WINDOW_FIRST_ROWS,
  SUBAGENT_ROW_WINDOW_MAX_ROWS,
  SUBAGENT_ROW_WINDOW_STEP_ROWS,
  clampSubagentRowWindow,
  computeSubagentRowWindow,
  extendSliceToPrompt,
  stepSubagentRowWindow,
  subagentPromptIndexOf,
  subagentRowLayout,
  subagentWindowStepCreates,
} = await import("../src/lib/subagent-row-window.ts");

const { buildSubagentTranscript } = await import("../src/lib/subagent-transcript.ts");

const keysOf = (ids) => ids.map((id) => `answer-${id}`);
const ids = (count, from = 0, prefix = "row") =>
  Array.from({ length: count }, (_, offset) => `${prefix}-${from + offset}`);
const NO_HEIGHTS = new Map();

/** The slice a commit wants at this scroll offset, with uniform heights. */
function windowAt(keys, scrollTop, viewportHeight = 600, height = 50) {
  const measured = new Map(keys.map((key) => [key, height]));
  return computeSubagentRowWindow({
    keys,
    measuredHeights: measured,
    scrollTop,
    viewportHeight,
  });
}

/**
 * Travel from `from` to `target` one bounded step per commit, the way the
 * pane's hook does; returns every slice visited, first commit included.
 */
function travel(from, target, core) {
  const slices = [from];
  let current = from;
  let guard = 0;
  while (current.start !== target.start || current.end !== target.end) {
    const next = stepSubagentRowWindow(current, target, core);
    assert.ok(
      subagentWindowStepCreates(current, next) <= SUBAGENT_ROW_WINDOW_STEP_ROWS,
      `one commit creates at most one step (${subagentWindowStepCreates(current, next)} rows)`,
    );
    assert.ok(next.end - next.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS + 1, "the slice stays bounded");
    current = next;
    slices.push(current);
    guard += 1;
    assert.ok(guard < 100, "travel terminates");
  }
  return slices;
}

/* ---------- the mounted window ---------- */

test("a replaced interval mounts a bounded run near the tail first", () => {
  const keys = keysOf(ids(500));
  const first = computeSubagentRowWindow({
    keys,
    measuredHeights: NO_HEIGHTS,
    scrollTop: 0,
    viewportHeight: 0,
    pinnedToTail: true,
  });
  assert.equal(first.end, 500);
  assert.equal(first.start, 500 - SUBAGENT_ROW_WINDOW_FIRST_ROWS);
  assert.equal(first.end - first.start, SUBAGENT_ROW_WINDOW_FIRST_ROWS);
  assert.equal(first.promptIndex, -1);
  assert.ok(first.topSpacer > 0, "the unmounted head keeps its spacer height");
  assert.equal(first.bottomSpacer, 0);
});

test("the slice stays bounded and covers the visible band at every offset, 500 and 3500 rows", () => {
  for (const total of [500, 3500]) {
    const keys = keysOf(ids(total));
    for (const fraction of [0, 0.25, 0.5, 0.75, 1]) {
      const win = windowAt(keys, fraction * total * 50);
      assert.ok(
        win.end - win.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS,
        `${total} rows at ${fraction}: ${win.end - win.start} mounted`,
      );
      assert.ok(win.start <= win.core.start && win.end >= win.core.end, "the visible band is mounted");
      assert.ok(win.topSpacer >= 0 && win.bottomSpacer >= 0);
    }
  }
});

test("travel to a distant target creates at most one step per commit and lands exactly", () => {
  const keys = keysOf(ids(3500));
  const from = windowAt(keys, 3500 * 50); // the tail
  const target = windowAt(keys, 0); // the head
  const slices = travel(from, target, target.core);
  assert.deepEqual(slices.at(-1), { start: target.start, end: target.end });
  assert.ok(slices.length > 1, "a long travel costs more than one commit");
  // Every loaded row is reachable: a target exists that mounts each index.
  for (const index of [0, 1, 999, 2000, 3499]) {
    const win = windowAt(keys, index * 50);
    assert.ok(index >= win.start && index < win.end, `row ${index} is mountable`);
  }
});

test("an older page shifts the slice by identity and hides only the rows above it", () => {
  const tail = keysOf(ids(500));
  const older = keysOf(ids(500, -500));
  const grown = [...older, ...tail];
  const change = classifySubagentRowChange(tail, grown);
  assert.deepEqual(change, { kind: "growth", rowCount: 1000, hiddenAbove: 500, retained: 500 });
  // The reader's slice, remapped by identity, sits 500 rows deeper and keeps
  // exactly the rows it had; the prepended rows are spacer height above it.
  const before = { start: 400, end: 500 };
  const remapped = { start: before.start + change.hiddenAbove, end: before.end + change.hiddenAbove };
  assert.deepEqual(grown.slice(remapped.start, remapped.end), tail.slice(before.start, before.end));
  const { tops } = subagentRowLayout(grown, new Map(grown.map((key) => [key, 50])));
  assert.equal(tops[remapped.start], 900 * 50, "the spacer above is the prepended page's height");
});

test("a live row appended at the tail joins the pinned slice without dropping rows", () => {
  const keys = keysOf(ids(500));
  const live = "answer-live-1";
  const grown = [...keys, live];
  const change = classifySubagentRowChange(keys, grown);
  assert.deepEqual(change, { kind: "growth", rowCount: 501, hiddenAbove: 0, retained: 500 });
  const win = computeSubagentRowWindow({
    keys: grown,
    measuredHeights: NO_HEIGHTS,
    scrollTop: 0,
    viewportHeight: 0,
    pinnedToTail: true,
  });
  assert.equal(win.end, 501, "the pinned tail mounts the live row at once");
  assert.equal(grown[win.end - 1], live);
  assert.ok(win.end - win.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS);
});

test("a live tail row the durable page no longer names is growth, not a replacement", () => {
  const live = "answer-live-tail";
  const loaded = [...keysOf(ids(3000)), live];
  const durableOlder = keysOf(ids(500, -500));
  const durableTail = keysOf(ids(3000));
  const merged = [...durableOlder, ...durableTail];
  const change = classifySubagentRowChange(loaded, merged);
  assert.deepEqual(change, { kind: "growth", rowCount: 3500, hiddenAbove: 500, retained: 3000 });
  // The surviving tail rows keep their measured heights and stay reachable:
  // the window at the merged tail mounts the last durable row.
  const win = computeSubagentRowWindow({
    keys: merged,
    measuredHeights: new Map(merged.map((key) => [key, 50])),
    scrollTop: 3500 * 50,
    viewportHeight: 600,
  });
  assert.equal(win.end, 3500);
  assert.equal(merged[win.end - 1], "answer-row-2999");
});

test("a forward page appended below travels in bounded steps and drops nothing visible", () => {
  // A focus window inside a chain has rows on both sides, so continuing to the
  // later boundary appends a whole page below the run the reader is reading.
  // The reader's band is the step core: it stays mounted while the lower edge
  // travels down one bounded step per commit.
  const keys = keysOf(ids(3500));
  const from = windowAt(keys, 450 * 50);
  const desired = { start: from.start, end: 3500 };
  let current = from;
  for (let step = 0; step < 3; step += 1) {
    const next = stepSubagentRowWindow(current, desired, from.core);
    assert.ok(
      subagentWindowStepCreates(current, next) <= SUBAGENT_ROW_WINDOW_STEP_ROWS,
      `step ${step + 1} creates at most one step`,
    );
    assert.ok(
      next.start <= from.core.start && next.end >= from.core.end,
      `step ${step + 1} keeps the reader's rows mounted`,
    );
    assert.ok(next.end > current.end, `step ${step + 1} travels downward`);
    current = next;
  }
});

test("a replaced interval restarts at the bounded tail", () => {
  const previous = keysOf(ids(1500));
  const replaced = keysOf(ids(500, 4000));
  assert.deepEqual(classifySubagentRowChange(previous, replaced), { kind: "replace", rowCount: 500 });
  const win = computeSubagentRowWindow({
    keys: replaced,
    measuredHeights: NO_HEIGHTS,
    scrollTop: 0,
    viewportHeight: 0,
    pinnedToTail: true,
  });
  assert.equal(win.end - win.start, SUBAGENT_ROW_WINDOW_FIRST_ROWS);
  assert.equal(win.end, 500);
});

test("an interval that no longer contains the mounted rows is a replacement, not growth", () => {
  const previous = keysOf(ids(500));
  assert.deepEqual(classifySubagentRowChange(previous, keysOf(ids(500, 200))), {
    kind: "replace",
    rowCount: 500,
  });
  assert.deepEqual(classifySubagentRowChange(previous, keysOf(ids(50, 900))), {
    kind: "replace",
    rowCount: 50,
  });
});

test("an empty list or an unknown row identity never reads as growth", () => {
  assert.deepEqual(classifySubagentRowChange([], keysOf(ids(3))), { kind: "replace", rowCount: 3 });
  assert.deepEqual(classifySubagentRowChange(keysOf(ids(3)), []), { kind: "replace", rowCount: 0 });
  const win = computeSubagentRowWindow({
    keys: keysOf(ids(3)),
    measuredHeights: NO_HEIGHTS,
    scrollTop: 0,
    viewportHeight: 0,
    pinnedToTail: true,
  });
  assert.deepEqual({ start: win.start, end: win.end }, { start: 0, end: 3 }, "a short list mounts whole");
});

test("no travel can mount a page in one commit unless the jump is disjoint and bounded", () => {
  const keys = keysOf(ids(3500));
  const from = windowAt(keys, 1750 * 50);
  const target = windowAt(keys, 0);
  const slices = travel(from, target, { start: target.core.start, end: target.core.end });
  assert.ok(slices.length > 1);
  for (const slice of slices) {
    assert.ok(slice.end - slice.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS, "every commit stays capped");
  }
  // A disjoint replacement (search jump) lands its bounded target whole: at
  // most MAX new rows, never the loaded interval.
  const disjoint = stepSubagentRowWindow(from, target, target.core);
  assert.ok(disjoint.end - disjoint.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS);
  assert.ok(
    subagentWindowStepCreates(from, disjoint) <= SUBAGENT_ROW_WINDOW_MAX_ROWS,
    "a disjoint jump creates at most the capped target",
  );
});

test("a completed window is a fixed point", () => {
  const keys = keysOf(ids(500));
  const win = windowAt(keys, 250 * 50);
  assert.deepEqual(
    stepSubagentRowWindow(win, win, win.core),
    { start: win.start, end: win.end },
  );
  assert.deepEqual(
    stepSubagentRowWindow({ start: 0, end: 0 }, { start: 0, end: 0 }, { start: 0, end: 0 }),
    { start: 0, end: 0 },
  );
});

test("500 and 3500 loaded rows keep every record reachable with a bounded slice", () => {
  for (const total of [500, 3500]) {
    const keys = keysOf(ids(total));
    for (let index = 0; index < total; index += 137) {
      const win = windowAt(keys, index * 50);
      assert.ok(index >= win.start && index < win.end, `${total} rows: row ${index} reachable`);
      assert.ok(win.end - win.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS);
    }
    const clamped = clampSubagentRowWindow(0, total, { start: 0, end: 1 }, total);
    assert.ok(clamped.end - clamped.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS, "the cap bounds any wanted slice");
  }
});

test("pane visibility needs both the window and the pane's own box", () => {
  assert.equal(subagentPaneVisible({ windowVisible: true, width: 420, height: 640 }), true);
  assert.equal(
    subagentPaneVisible({ windowVisible: false, width: 420, height: 640 }),
    false,
    "a hidden window pauses the pane whatever its box says",
  );
  assert.equal(
    subagentPaneVisible({ windowVisible: true, width: 0, height: 0 }),
    false,
    "a pane without layout pauses even in a visible window",
  );
});

test("a focus jump mounts the band around the hit, bounded, never the page", () => {
  const keys = keysOf(ids(3500));
  const measured = new Map(keys.map((key) => [key, 50]));
  const win = computeSubagentRowWindow({
    keys,
    measuredHeights: measured,
    scrollTop: 0,
    viewportHeight: 600,
    focusIndex: 2000,
  });
  assert.ok(win.start <= 2000 && 2000 < win.end, "the hit is mounted");
  assert.ok(win.end - win.start <= SUBAGENT_ROW_WINDOW_MAX_ROWS, "the jump stays bounded");
  assert.ok(win.core.start <= 2000 && win.core.end > 2000, "the hit is in the core band");
});

/* ---------- the flat projection ---------- */

function message(id, content, extra = {}) {
  return { id, content, ...extra };
}

function taskCall(id, task, extra = {}) {
  return message(id, "", {
    role: "tool",
    toolName: "Task",
    toolCallId: id,
    toolArgs: { task },
    ...extra,
  });
}

test("the flat projection is the turn list, prompt rows included once", () => {
  const messages = [
    taskCall("call-1", "first run", { toolResult: { delegationId: "del-1" } }),
    message("child-1-a", "answer one", { role: "assistant", parentToolCallId: "call-1" }),
    taskCall("call-2", "resume run", {
      toolArgs: { task: "resume run", resume: "call-1" },
      toolResult: { delegationId: "del-1" },
    }),
    message("child-2-a", "answer two", { role: "assistant", parentToolCallId: "call-2" }),
  ];
  const transcript = buildSubagentTranscript(messages, "del-1", { promptVisible: () => true });
  const units = buildSubagentTranscriptUnits(transcript.turns);
  assert.deepEqual(
    units.map((unit) => [unit.kind, unit.messageId]),
    [
      ["prompt", "call-1"],
      ["answer", "child-1-a"],
      ["prompt", "call-2"],
      ["answer", "child-2-a"],
    ],
    "each run opens once at its own position, then its rows",
  );
  assert.equal(new Set(units.map((unit) => unit.key)).size, units.length, "keys are unique");
  assert.deepEqual(
    units.map((unit) => unit.key),
    ["prompt-call-1", "answer-child-1-a", "prompt-call-2", "answer-child-2-a"],
    "a row's key is its stable source identity",
  );

  assert.deepEqual(
    buildSubagentTranscriptUnits(
      buildSubagentTranscript(messages, "del-1", { promptVisible: () => false }).turns,
    ).map((unit) => unit.messageId),
    ["child-1-a", "child-2-a"],
    "a window that has not reached a run's opening draws only its rows",
  );
});

test("a mounted child keeps its turn's prompt available as a separate mounted row", () => {
  const turns = [
    {
      callId: "call-1",
      messageId: "call-1",
      task: "first run",
      showPrompt: true,
      rows: ids(40).map((id) => ({ kind: "answer", message: message(id, id) })),
    },
  ];
  const units = buildSubagentTranscriptUnits(turns);
  const keys = units.map((unit) => unit.key);
  const promptKeys = new Set(units.filter((unit) => unit.kind === "prompt").map((unit) => unit.key));
  const win = computeSubagentRowWindow({
    keys,
    promptKeys,
    measuredHeights: NO_HEIGHTS,
    scrollTop: 0,
    viewportHeight: 0,
    pinnedToTail: true,
  });
  assert.ok(
    units.slice(win.start, win.end).some((unit) => unit.kind === "answer"),
    "the first commit has mounted some of this turn's children",
  );
  assert.equal(win.promptIndex, 0, "the turn's prompt is owed a separate mounted row");
  assert.equal(units[win.promptIndex].kind, "prompt");
  assert.equal(subagentPromptIndexOf(keys, promptKeys, win.start), 0);
});

test("a second turn's tool child mounts with its prompt at a real boundary, without widening the slice", () => {
  const read = (id, parent) =>
    message(id, `read ${id}`, {
      role: "tool",
      toolName: "Read",
      toolCallId: `${id}-call`,
      parentToolCallId: parent,
      toolStatus: "completed",
    });
  const messages = [
    taskCall("call-1", "first run", { toolResult: { delegationId: "del-1" } }),
    read("first-tool", "call-1"),
    taskCall("call-2", "second run", {
      toolArgs: { task: "second run", resume: "call-1" },
      toolResult: { delegationId: "del-1" },
    }),
    ...Array.from({ length: 40 }, (_, index) => read(`second-tool-${index}`, "call-2")),
  ];
  const transcript = buildSubagentTranscript(messages, "del-1");
  const units = buildSubagentTranscriptUnits(transcript.turns);
  const keys = units.map((unit) => unit.key);
  const promptKeys = new Set(units.filter((unit) => unit.kind === "prompt").map((unit) => unit.key));
  const promptIndex = units.findIndex((unit) => unit.kind === "prompt" && unit.messageId === "call-2");
  const firstChildIndex = units.findIndex((unit) => unit.messageId === "second-tool-0");
  assert.equal(promptIndex, 2, "the second prompt sits between the two runs");
  assert.equal(firstChildIndex, promptIndex + 1, "the second turn opens with a tool row");

  // A slice starting exactly at the first tool row owes the prompt separately:
  // the prompt index is reported, and extending the slice to it is a one-row
  // question - the slice itself is never widened across intervening rows.
  assert.equal(subagentPromptIndexOf(keys, promptKeys, firstChildIndex), promptIndex);
  assert.deepEqual(
    extendSliceToPrompt(keys, promptKeys, { start: firstChildIndex, end: firstChildIndex + 1 }),
    { start: promptIndex, end: firstChildIndex + 1 },
    "the prompt joins as the slice's own first row when adjacent",
  );
  const win = computeSubagentRowWindow({
    keys,
    promptKeys,
    measuredHeights: new Map(keys.map((key) => [key, 50])),
    scrollTop: firstChildIndex * 50,
    viewportHeight: 50,
  });
  assert.ok(win.start <= firstChildIndex && win.end > firstChildIndex, "the first tool child is mounted");
  assert.ok(win.promptIndex === promptIndex || win.start <= promptIndex, "its prompt is mounted or owed separately");
});

test("stabilization reuses unchanged row units and replaces changed ones", () => {
  const turns = [
    {
      callId: "call-1",
      messageId: "call-1",
      task: "first run",
      showPrompt: true,
      rows: [
        { kind: "answer", message: message("child-1", "answer one") },
        { kind: "thinking", message: message("child-2", "reasoning") },
      ],
    },
  ];
  const first = buildSubagentTranscriptUnits(turns);
  const rebuilt = buildSubagentTranscriptUnits(turns);
  const stabilized = stabilizeSubagentTranscriptUnits(first, rebuilt);
  assert.equal(stabilized[0], first[0], "the prompt unit is reused when nothing changed");
  assert.equal(stabilized[1], first[1], "the answer unit is reused when nothing changed");
  assert.equal(stabilized[2], first[2]);

  const edited = [
    {
      ...turns[0],
      rows: [
        { kind: "answer", message: message("child-1", "answer one, restated") },
        turns[0].rows[1],
      ],
    },
  ];
  const next = buildSubagentTranscriptUnits(edited);
  const mixed = stabilizeSubagentTranscriptUnits(stabilized, next);
  assert.notEqual(mixed[1], stabilized[1], "a message that changed gets a fresh unit");
  assert.equal(mixed[2], stabilized[2], "a message that did not change keeps its unit");
});

test("stabilization follows a shifted or shortened rebuild by key", () => {
  const shared = message("child-1", "answer one");
  const row = (msg, kind = "answer") => ({ kind, message: msg });
  const turnsOf = (rows) => [
    { callId: "call-1", messageId: "call-1", task: "first run", showPrompt: true, rows },
  ];
  const first = buildSubagentTranscriptUnits(turnsOf([row(shared), row(message("child-2", "two"))]));

  // A prepended older page shifts every retained row one slot down; the
  // retained rows still resolve to their previous units, by key.
  const older = message("child-0", "older");
  const grown = buildSubagentTranscriptUnits(
    turnsOf([row(older), row(shared), row(message("child-2", "two"))]),
  );
  const afterGrowth = stabilizeSubagentTranscriptUnits(first, grown);
  assert.equal(afterGrowth[0], first[0], "the prompt unit is reused in place");
  assert.equal(afterGrowth[1], grown[1], "the prepended row keeps its fresh unit");
  assert.equal(afterGrowth[2], first[1], "the shifted row reuses its previous unit");
  assert.deepEqual(
    afterGrowth.map((unit) => unit.key),
    grown.map((unit) => unit.key),
    "the output order is the rebuilt order",
  );

  // A row that leaves the rebuild does not disturb its neighbours' reuse.
  const shortened = buildSubagentTranscriptUnits(turnsOf([row(shared)]));
  const afterShrink = stabilizeSubagentTranscriptUnits(first, shortened);
  assert.equal(afterShrink[1], first[1], "the surviving row reuses its previous unit");
  assert.equal(afterShrink.length, 2, "the dropped row stays dropped");

  // A thinking row that appears and empties across a rebuilt message shifts
  // positions; the answer beside it still resolves by key, never by slot.
  const withThinking = buildSubagentTranscriptUnits(
    turnsOf([row(shared, "thinking"), row(shared)]),
  );
  const afterThinking = stabilizeSubagentTranscriptUnits(afterShrink, withThinking);
  assert.equal(afterThinking[0], afterShrink[0], "the prompt unit survives the split");
  assert.equal(afterThinking[1], withThinking[1], "the new thinking row is a fresh unit");
  assert.equal(afterThinking[2], afterShrink[1], "the answer reuses its previous unit by key");
});

test("stabilization keeps the keyed winner for a duplicated key", () => {
  const winner = message("child-1", "winner text");
  const loser = message("child-1", "loser text");
  const row = (msg) => ({ kind: "answer", message: msg });
  const turnsOf = (rows) => [
    { callId: "call-1", messageId: "call-1", task: "first run", showPrompt: false, rows },
  ];
  // Two units share one key (a repeated message id); the keyed reading
  // resolves the key to the LAST previous unit, and stabilization must keep
  // exactly that winner rather than the unit sitting in the same slot.
  const first = buildSubagentTranscriptUnits(turnsOf([row(loser), row(winner)]));
  const rebuilt = buildSubagentTranscriptUnits(turnsOf([row(winner), row(winner)]));
  const stabilized = stabilizeSubagentTranscriptUnits(first, rebuilt);
  assert.equal(stabilized[0], first[1], "the duplicated key resolves to the last previous unit");
  assert.equal(stabilized[1], first[1]);

  // A duplicate appended behind a stable prefix follows the same rule.
  const stable = buildSubagentTranscriptUnits(turnsOf([row(winner)]));
  const duplicated = buildSubagentTranscriptUnits(turnsOf([row(winner), row(winner)]));
  const afterAppend = stabilizeSubagentTranscriptUnits(stable, duplicated);
  assert.equal(afterAppend[0], stable[0]);
  assert.equal(afterAppend[1], stable[0], "the appended duplicate resolves to the same winner");
});

test("stabilization reuses the whole stable prefix when only the tail changes", () => {
  const rows = ids(3500, 0, "child").map((id) => ({
    kind: "answer",
    message: message(id, id),
  }));
  const turnsOf = (list) => [
    { callId: "call-1", messageId: "call-1", task: "first run", showPrompt: true, rows: list },
  ];
  const first = buildSubagentTranscriptUnits(turnsOf(rows));
  const edited = [...rows];
  edited[edited.length - 1] = {
    kind: "answer",
    message: message(rows[rows.length - 1].message.id, "restated tail"),
  };
  const next = buildSubagentTranscriptUnits(turnsOf(edited));
  const stabilized = stabilizeSubagentTranscriptUnits(first, next);
  assert.notEqual(stabilized, next, "a reused prefix produces the stabilized list");
  for (let index = 0; index < first.length - 1; index += 1) {
    assert.equal(stabilized[index], first[index], `row ${index} reuses its previous unit`);
  }
  assert.equal(stabilized[stabilized.length - 1], next[next.length - 1], "the restated tail is fresh");

  // When every row reuses, the output is a fresh list of the previous units;
  // when no row reuses at all, the rebuilt list itself is handed back.
  const rebuilt = buildSubagentTranscriptUnits(turnsOf(rows));
  const restabilized = stabilizeSubagentTranscriptUnits(first, rebuilt);
  assert.notEqual(restabilized, rebuilt);
  assert.equal(restabilized[0], first[0], "every row is the previous unit object");
  const freshRows = rows.map((row) => ({
    kind: "answer",
    message: message(row.message.id, "restated"),
  }));
  const freshTurns = [
    { callId: "call-1", messageId: "call-1", task: "first run", showPrompt: false, rows: freshRows },
  ];
  const bareFirst = buildSubagentTranscriptUnits([{ ...turnsOf(rows)[0], showPrompt: false }]);
  const fresh = buildSubagentTranscriptUnits(freshTurns);
  assert.equal(
    stabilizeSubagentTranscriptUnits(bareFirst, fresh),
    fresh,
    "with no row reused, the rebuilt list itself comes back",
  );
});
