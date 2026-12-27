import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const {
  buildTranscriptEntries,
  delegateRowHasRunFacts,
  isAcceptedSubagentCall,
  subagentRunsEqual,
} = await import("../src/lib/assistant-turns.ts");
const { getTranscriptProjection } = await import("../src/lib/transcript-projection.ts");
const { subagentTranscriptIndex } = await import("../src/lib/subagent-index.ts");
const {
  getSessionMessageSnapshot,
  peekSessionMessageSnapshot,
  registerSessionMessageAppend,
  registerSessionMessageReplacement,
  snapshotHasChildRunFactsRows,
} = await import("../src/lib/session-transcript-updates.ts");
const {
  dedupeSessionMessages,
  mergeLiveSessionMessages,
  preserveFullChildRows,
  upsertLiveSessionMessage,
} = await import("../src/lib/session-transcript.ts");
const { createSessionRuntime } = await import("../src/stores/runtime/session-runtime.ts");
const { delegateAgentName } = await import("../src/features/chat/transcript/model.ts");
const {
  FACTS_SCALE_COUNTS,
  FACTS_STRUCTURAL_EXPECTED,
  expectedChildRunFacts,
  scaleCallId,
  scaleFactsMessages,
  scalePrefix,
  structuralFactsMessages,
} = await import("../../../scripts/e2e/child-facts-fixture.mjs");

const readSource = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

const usage = (operationId, totalTokens) => ({
  inputTokens: totalTokens,
  outputTokens: 0,
  totalTokens,
  operations: [{ operationId, inputTokens: totalTokens, outputTokens: 0, totalTokens }],
});

const row = (id, overrides = {}) => ({
  id,
  role: "assistant",
  content: "",
  createdAt: "2026-12-24T00:00:00.000Z",
  ...overrides,
});

const taskRow = (callId, delegationId, extra = {}) => row(`task-${callId}`, {
  role: "tool",
  content: "done",
  toolName: "Task",
  toolCallId: callId,
  toolArgs: { agent: "requested-role" },
  toolStatus: "success",
  toolResult: { details: { delegationId, status: "completed" } },
  ...extra,
});

const child = (id, parentToolCallId, extra = {}) => row(id, {
  parentToolCallId,
  ...extra,
});

/** One settled call with two valid child reports; the last one is the fact. */
function fullFixture() {
  return [
    row("u1", { role: "user", content: "work" }),
    taskRow("call-1", "dlg-1"),
    child("c1", "call-1", { content: "first", agentName: "worker", usage: usage("op-1", 30) }),
    child("c2", "call-1", { content: "report", agentName: "other", usage: usage("op-2", 50) }),
    child("c3", "call-1", { role: "tool", toolName: "Read", toolCallId: "read-1" }),
    row("a1", { content: "answer" }),
  ];
}

function projectedFixture(facts = {}) {
  const full = fullFixture();
  return [
    full[0],
    { ...full[1], childRunFacts: {
      firstAgentName: "worker",
      hasRunFacts: true,
      hasAnswer: true,
      latestUsage: usage("op-2", 50),
      ...facts,
    } },
    full[5],
  ];
}

test("projected card facts reach parity with the full-read oracle", () => {
  const full = fullFixture();
  const projected = projectedFixture();
  const fullEntries = buildTranscriptEntries([...full]);
  const projectedEntries = buildTranscriptEntries([...projected]);
  const runOf = (entries) => entries.entries
    .flatMap((entry) => entry.parts ?? [])
    .flatMap((part) => part.items ?? [])
    .find((item) => item.kind === "tool" && item.message.toolCallId === "call-1")?.delegate;
  const fullRun = runOf(fullEntries);
  const projectedRun = runOf(projectedEntries);
  assert.equal(fullRun.agentName, "worker");
  assert.equal(projectedRun.agentName, "worker", "first child agent name in session order");
  assert.equal(projectedRun.hasChildRows, true, "facts carry run presence without rows");
  assert.equal(projectedRun.items.length, 0, "facts never invent inline items");
  assert.equal(delegateAgentName(projected[1], projectedRun), "worker");
  assert.equal(fullRun.items.length, 3);
  assert.equal(fullRun.items.some((item) => item.kind === "answer"), true);
});

test("snapshotless chain metrics fold facts usage with child provenance, identical to full", () => {
  const fullIndex = subagentTranscriptIndex(fullFixture());
  const projectedIndex = subagentTranscriptIndex(projectedFixture());
  const fullMetrics = fullIndex.metrics("dlg-1");
  const projectedMetrics = projectedIndex.metrics("dlg-1");
  assert.ok(fullMetrics?.usage, "full fixture reports spend");
  assert.deepEqual(projectedMetrics, fullMetrics);
  assert.equal(projectedMetrics.contextTokens, 50);
  assert.equal(projectedMetrics.contextProvenance, "child");
  assert.equal(projectedMetrics.usage.totalTokens, 50, "only the latest valid child usage folds");
});

test("live child usage replaces the frozen per-call facts usage, never unions it", () => {
  const projected = projectedFixture();
  const live = child("live-1", "call-1", { content: "live", usage: usage("op-3", 70) });
  const mixed = [projected[0], projected[1], live, projected[2]];
  const metrics = subagentTranscriptIndex(mixed).metrics("dlg-1");
  assert.equal(metrics.usage.totalTokens, 70, "latest live report replaces the frozen fact");
  assert.equal(metrics.contextTokens, 70);
  assert.equal(metrics.contextProvenance, "child");

  const sameOperation = child("live-2", "call-1", { content: "echo", usage: usage("op-2", 50) });
  const echoed = subagentTranscriptIndex([projected[0], projected[1], sameOperation, projected[2]])
    .metrics("dlg-1");
  assert.equal(echoed.usage.totalTokens, 50, "operation identity dedups the echo once");
});

test("facts accept a handle-less legacy call exactly as child rows accept it", () => {
  const legacy = taskRow("call-legacy", "call-legacy", {
    toolStatus: "error",
    toolResult: { details: { status: "failed" } },
  });
  const withFacts = { ...legacy, childRunFacts: { hasRunFacts: true, hasAnswer: false } };
  const withoutFacts = { ...legacy, childRunFacts: { hasRunFacts: false, hasAnswer: false } };
  assert.equal(isAcceptedSubagentCall(withFacts, false), true, "facts are the child-presence evidence");
  assert.equal(isAcceptedSubagentCall(withoutFacts, false), false, "a factless failed start never ran");
  assert.equal(
    isAcceptedSubagentCall(legacy, delegateRowHasRunFacts(child("x", "call-legacy", { content: "ran" }))),
    true,
  );
});

test("resume chain takes the first agent name and usage across its calls from facts", () => {
  const first = taskRow("call-1", "dlg-1");
  const second = taskRow("call-2", "dlg-2", { toolArgs: { resume: "dlg-1", agent: "requested-role" } });
  const projected = [
    row("u1", { role: "user", content: "work" }),
    { ...first, childRunFacts: { firstAgentName: "alpha", hasRunFacts: true, hasAnswer: false, latestUsage: usage("op-a", 10) } },
    { ...second, childRunFacts: { firstAgentName: "beta", hasRunFacts: true, hasAnswer: false, latestUsage: usage("op-b", 20) } },
    row("a1", { content: "done" }),
  ];
  const entries = buildTranscriptEntries([...projected]);
  const runs = entries.entries
    .flatMap((entry) => entry.parts ?? [])
    .flatMap((part) => part.items ?? [])
    .filter((item) => item.kind === "tool")
    .map((item) => item.delegate)
    .filter(Boolean);
  assert.equal(runs.length, 1, "resume rows collect onto the latest call");
  assert.equal(runs[0].agentName, "alpha", "first agent name in session order across resume");
  const metrics = subagentTranscriptIndex(projected).metrics("dlg-2");
  assert.equal(metrics.usage.totalTokens, 30, "each call's latest usage folds once through the ledger");
});

test("nested Task rows keep their own facts; only non-Task descendants are omitted", () => {
  const outer = taskRow("call-outer", "dlg-outer");
  const inner = taskRow("call-inner", "dlg-inner", { parentToolCallId: "call-outer" });
  const projected = [
    row("u1", { role: "user", content: "work" }),
    { ...outer, childRunFacts: { hasRunFacts: true, hasAnswer: false } },
    { ...inner, childRunFacts: { firstAgentName: "inner-agent", hasRunFacts: true, hasAnswer: true, latestUsage: usage("op-in", 40) } },
    row("a1", { content: "done" }),
  ];
  const index = subagentTranscriptIndex(projected);
  assert.equal(index.metrics("dlg-inner").usage.totalTokens, 40);
  const entries = buildTranscriptEntries([...projected]);
  const outerRun = entries.entries
    .flatMap((entry) => entry.parts ?? [])
    .flatMap((part) => part.items ?? [])
    .find((item) => item.kind === "tool" && item.message.toolCallId === "call-outer")?.delegate;
  assert.equal(outerRun.hasChildRows, true, "the retained nested Task row is run evidence");
  assert.equal(outerRun.items.length, 1, "the retained inner Task renders under the outer card");
  assert.equal(outerRun.items[0].message.toolCallId, "call-inner");
});

test("snapshot counts facts rows on cold build, replacement, and append", () => {
  const base = [row("u1", { role: "user", content: "w" }), taskRow("call-1", "dlg-1"), row("a1", { content: "a" })];
  getSessionMessageSnapshot(base);
  assert.equal(getSessionMessageSnapshot(base).childRunFactsCount, 0);
  assert.equal(snapshotHasChildRunFactsRows(peekSessionMessageSnapshot(base)), false);

  const withFacts = { ...base[1], childRunFacts: { hasRunFacts: true, hasAnswer: false } };
  const replaced = registerSessionMessageReplacement(base, [base[0], withFacts, base[2]], 1);
  assert.equal(getSessionMessageSnapshot(replaced).childRunFactsCount, 1);
  assert.equal(snapshotHasChildRunFactsRows(peekSessionMessageSnapshot(replaced)), true);

  const appended = registerSessionMessageAppend(replaced, [...replaced, {
    ...taskRow("call-2", "dlg-2"),
    childRunFacts: { hasRunFacts: false, hasAnswer: false },
  }]);
  assert.equal(getSessionMessageSnapshot(appended).childRunFactsCount, 2);

  const cleared = registerSessionMessageReplacement(appended, appended.map((r) => ({ ...r, childRunFacts: undefined })), 1);
  assert.equal(getSessionMessageSnapshot(cleared).childRunFactsCount, 1);
});

test("facts-only Task replacement invalidates the cached subagent index", () => {
  const first = projectedFixture();
  const firstIndex = subagentTranscriptIndex(first);
  assert.equal(firstIndex.metrics("dlg-1").usage.totalTokens, 50);
  getSessionMessageSnapshot(first);
  const updatedTask = {
    ...first[1],
    childRunFacts: { firstAgentName: "worker", hasRunFacts: true, hasAnswer: true, latestUsage: usage("op-9", 99) },
  };
  const second = registerSessionMessageReplacement(first, [first[0], updatedTask, first[2]], 1);
  const secondIndex = subagentTranscriptIndex(second);
  assert.notEqual(secondIndex, firstIndex, "a facts-only change must not reuse the inert index");
  assert.equal(secondIndex.metrics("dlg-1").usage.totalTokens, 99);
  assert.equal(secondIndex.metrics("dlg-1").contextTokens, 99);
});

test("facts survive same-id Task reconstruction but never cross to another call", () => {
  const projected = projectedFixture();
  const rebuilt = { ...projected[1], content: "rebuilt", toolStatus: "running" };
  delete rebuilt.childRunFacts;
  const upserted = upsertLiveSessionMessage(projected, rebuilt);
  const survived = upserted.find((r) => r.id === projected[1].id);
  assert.deepEqual(survived.childRunFacts, projected[1].childRunFacts, "same-id update retains facts");

  const otherCall = {
    ...taskRow("call-other", "dlg-other"),
    id: "task-call-other",
  };
  const withOther = upsertLiveSessionMessage(projected, otherCall);
  assert.equal(withOther.find((r) => r.id === otherCall.id).childRunFacts, undefined);

  const merged = mergeLiveSessionMessages([rebuilt, projected[2]], projected);
  const mergedTask = merged.find((r) => r.id === projected[1].id);
  assert.deepEqual(mergedTask.childRunFacts, projected[1].childRunFacts, "cache merge seam retains facts");

  const fresh = preserveFullChildRows(projected, [rebuilt, projected[2]]);
  assert.equal(fresh[0].childRunFacts, undefined, "an explicit fresh full copy replaces, never unions");
  assert.equal(dedupeSessionMessages(upserted).length, upserted.length);
});

test("facts-only windows carry a display marker and never read as a full window", () => {
  let state = {
    activeSessionId: "s", messages: [], retainedTranscripts: {}, runningSessions: {}, sessionHistory: {},
  };
  const runtime = createSessionRuntime({
    get: () => state,
    set: (patch) => { state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) }; },
  });
  const window = { messageStart: 0, hasMoreBefore: false };
  const cached = runtime.cacheSessionTranscript("s", projectedFixture(), window);
  assert.equal(runtime.sessionHistoryCache.get("s").childRunFactsProjected, true);
  assert.equal(runtime.sessionHistoryCache.get("s").childPayloadProjected, undefined);
  assert.ok(cached.some((r) => r.childRunFacts));

  const freshWindow = { messageStart: 0, hasMoreBefore: false };
  runtime.cacheSessionTranscript("s", fullFixture(), freshWindow);
  assert.equal(runtime.sessionHistoryCache.get("s").childRunFactsProjected, undefined, "full rows clear the marker");
  assert.deepEqual(runtime.sessionHistoryCache.get("s"), freshWindow);
});

test("wiring: opt-in reaches only the bounded latest idle local main read, fenced everywhere else", () => {
  const api = readSource("../src/lib/api.ts");
  assert.match(api, /projectChildFactsForRead/);
  const runtime = readSource("../src/stores/runtime/session-runtime.ts");
  assert.match(runtime, /projectChildFacts/);
  assert.match(runtime, /mainDisplayProjection/);
  const slice = readSource("../src/stores/slices/session-slice.ts");
  assert.match(slice, /coldReadProjectedOptIns/, "one paired eligibility decision drives both opt-ins");
  assert.match(slice, /projectChildFacts: true, delegationRuns: true/, "the cold reads opt into delegationRuns beside facts");
  assert.doesNotMatch(slice, /coldReadProjectChildFacts|coldReadDelegationRuns/, "no duplicated per-opt-in gates in the slice");
  const forward = readSource("../electron/main/ipc/history-scope-forward.ts");
  assert.match(forward, /projectChildFactsForwarding/);
  assert.match(forward, /delegationRunsForwarding/);
  assert.match(forward, /projectChildFactsForRead\(request\) \? \{ delegationRuns: true \}/, "IPC fences delegationRuns on the forwarded facts carrier alone");
  assert.doesNotMatch(forward, /runtimeProjectionForwarding|runtimeProjectionForRead/, "the sidecar cold boot never rides renderer IPC");
  const ipc = readSource("../electron/main/ipc/session-ipc.ts");
  assert.match(ipc, /delegationRunsForwarding/);
  assert.doesNotMatch(ipc, /runtimeProjectionForwarding/, "IPC never forwards runtimeProjection");
  assert.match(ipc, /_nativeRuntimeProjection/, "the native branch still strips runtimeProjection explicitly");
  assert.match(api, /runtimeProjection: _rawRuntimeProjection/, "the API boundary strips runtimeProjection before it can spread");
  assert.match(api, /hasIndependentDelegationRuns/, "only the literal true echo survives normalization");
  assert.match(runtime, /projectChildFacts === true && options\?\.delegationRuns === true/, "the runtime clamp sends delegationRuns only with the clamped facts opt-in");
  assert.doesNotMatch(runtime, /delegationRunsForRead/, "the clamp needs no second eligibility rule beside the facts gate");
  assert.match(runtime, /runtimeProjection: _rawRuntimeProjection/, "the runtime strips runtimeProjection from the spread base");
  const action = readSource("../src/stores/runtime/transcript-action.ts");
  assert.match(action, /childRunFactsProjected/);
  const transcriptSlice = readSource("../src/stores/slices/transcript-slice.ts");
  assert.match(transcriptSlice, /childRunFactsProjected/);
  const card = readSource("../src/features/chat/transcript/SubagentTaskCard.tsx");
  assert.match(card, /childRunFacts/);
  const toolRow = readSource("../src/features/chat/transcript/ToolRow.tsx");
  assert.match(toolRow, /SubagentFactsRunRows|factsRun|childRunFacts/);
});

test("resume chain run carries the earlier segment's facts answer onto the latest call", () => {
  const first = taskRow("call-r1", "dlg-r1");
  const second = taskRow("call-r2", "dlg-r2", { toolArgs: { resume: "dlg-r1", agent: "requested-role" } });
  const projected = [
    row("u1", { role: "user", content: "work" }),
    { ...first, childRunFacts: { firstAgentName: "alpha", hasRunFacts: true, hasAnswer: true } },
    { ...second, childRunFacts: { firstAgentName: "beta", hasRunFacts: true, hasAnswer: false } },
    row("a1", { content: "done" }),
  ];
  const runs = buildTranscriptEntries([...projected]).entries
    .flatMap((entry) => entry.parts ?? [])
    .flatMap((part) => part.items ?? [])
    .filter((item) => item.kind === "tool")
    .map((item) => item.delegate)
    .filter(Boolean);
  assert.equal(runs.length, 1, "resume rows collect onto the latest call");
  assert.equal(runs[0].hasAnswer, true, "the canonical run keeps the earlier segment's answer presence");
  assert.equal(subagentRunsEqual({ items: [] }, { items: [], hasAnswer: true }), false);
  assert.equal(subagentRunsEqual({ items: [], hasAnswer: true }, { items: [], hasAnswer: true }), true);
});

test("nested facts Task appends stay differential and inner-child deltas never rebuild history", () => {
  let reads = 0;
  const filler = Array.from({ length: 200 }, (_, i) => {
    const r = row(`f-${i}`, { role: i % 2 ? "assistant" : "user", content: "x".repeat(400) });
    Object.defineProperty(r, "content", {
      enumerable: true,
      get() { reads++; return "Synthetic historical content. ".repeat(12); },
    });
    Object.defineProperty(r, "id", {
      enumerable: true,
      get() { reads++; return `f-${i}`; },
    });
    return r;
  });
  let messages = [
    ...filler,
    row("u1", { role: "user", content: "work" }),
    taskRow("call-out", "dlg-out"),
    child("c1", "call-out", { content: "first", agentName: "outer-agent" }),
  ];
  getTranscriptProjection(messages);
  const entriesOf = (list) => {
    const actual = getTranscriptProjection(list).entries;
    return Array.isArray(actual) ? actual : actual.toArray();
  };
  const assertDifferential = () => {
    assert.deepEqual(entriesOf(messages), buildTranscriptEntries(messages).entries);
  };
  // The nested facts Task itself is a cold structural append.
  messages = upsertLiveSessionMessage(messages, {
    ...taskRow("call-in", "dlg-in", { parentToolCallId: "call-out" }),
    childRunFacts: { firstAgentName: "inner-facts-agent", hasRunFacts: true, hasAnswer: true },
  });
  getTranscriptProjection(messages);
  // Its children's ordinary deltas must stay incremental: the inner run has
  // no visible card in the main projection, so they register without a rebuild.
  for (const [id, parentToolCallId] of [["ci1", "call-in"], ["ci2", "call-in"], ["c2", "call-out"]]) {
    messages = upsertLiveSessionMessage(messages, child(id, parentToolCallId, { content: "live", agentName: "live-agent" }));
    reads = 0;
    getTranscriptProjection(messages);
    assert.equal(reads, 0, `${id} delta must not reread historical content`);
  }
  assertDifferential();
  const outerRun = entriesOf(messages)
    .flatMap((entry) => entry.parts ?? [])
    .flatMap((part) => part.items ?? [])
    .find((item) => item.kind === "tool" && item.message.toolCallId === "call-out")?.delegate;
  assert.deepEqual(outerRun.items.map((item) => item.message.id), ["c1", "task-call-in", "c2"]);
});

test("wiring: ToolRow facts expansion keys on omitted-row facts alone and hydrates over retained rows", () => {
  const toolRow = readSource("../src/features/chat/transcript/ToolRow.tsx");
  assert.match(toolRow, /const factsRun =[^;]*isChildRunFactsMessage\(message\)[^;]*;/s);
  assert.doesNotMatch(toolRow, /factsOnlyRun/);
  assert.doesNotMatch(toolRow, /childRunFacts!\.hasRunFacts &&/);
  assert.match(toolRow, /retainedRun/);
  assert.match(toolRow, /delegate\?\.hasAnswer/);
  // Ownership: retained session panes stay mounted (inert) across a
  // session switch, so the facts expansion must key its history reads on
  // the pane's owner session (slot context), never bare global active —
  // otherwise a hidden pane's row queries its call key under the newly
  // active session. The active session is only the no-provider fallback
  // (the subagent panel mount), matching useMessageImageViewer's seam.
  assert.match(toolRow, /useSlotSessionId\(\)/);
  assert.match(toolRow, /paneSessionId \|\| s\.activeSessionId/);
  assert.doesNotMatch(
    toolRow,
    /const sessionId = useAppStore\(\(state\) => state\.activeSessionId\)/,
  );
  const rig = readSource("../src/capture/capture-rig.ts");
  assert.match(rig, /seedChildRunFactsRows/);
  assert.match(rig, /originalGetSession/);
  const apiSurface = readSource("../src/capture/renderer-api.ts");
  assert.match(apiSurface, /"seedChildRunFactsRows"/);
  const window = readSource("../electron/main/bootstrap/window.ts");
  assert.match(window, /pi-child-run-facts/);
  assert.match(window, /seedChildRunFactsRows/);
  // Retained-row visibility is counted per logical message row, not per
  // raw text occurrence: one path row repeats its summary in an sr-only
  // description, so occurrence counting reads 2 for a single row.
  assert.doesNotMatch(window, /retainedFile/);
  assert.match(window, /rowsWithToken\(host, "capture-rig\.ts"\)/);
});

test("capture probe: row counting passes one row repeating its label and fails a duplicated row", () => {
  const windowSource = readSource("../electron/main/bootstrap/window.ts");
  const probe = windowSource.match(
    /\[capture-row-probe\] BEGIN([\s\S]*?)\[capture-row-probe\] END/,
  );
  assert.ok(probe, "capture scene must carry the marked row-probe helper");
  const { messageIdOccurrences, rowsWithToken } = new Function(
    // Leading newline: the extracted block ends inside its closing
    // marker comment, which would otherwise swallow the return.
    `${probe[1]}\n; return { messageIdOccurrences, rowsWithToken };`,
  )();

  // Minimal DOM shaped like the production subtree: an outer ToolRow
  // (data-message-id, role region) containing nested run rows; a path
  // row repeats its summary text (visible label + sr-only description).
  const fakeEl = (spec) => {
    if (spec._fake === true) return spec;
    const children = (spec.children ?? []).map(fakeEl);
    return {
      _fake: true,
      _id: spec.id ?? null,
      _text: spec.text ?? "",
      children,
      get innerText() {
        return [this._text, ...this.children.map((c) => c.innerText)]
          .filter(Boolean)
          .join("\n");
      },
      getAttribute(name) {
        return name === "data-message-id" ? this._id : null;
      },
      querySelectorAll() {
        const found = [];
        const walk = (nodes) => {
          for (const node of nodes) {
            if (node._id !== null) found.push(node);
            walk(node.children);
          }
        };
        walk(this.children);
        return found;
      },
    };
  };
  const pathRow = (text) => fakeEl({ id: "capture-facts-live-read", text });
  const hostWith = (rows) =>
    fakeEl({
      children: [
        fakeEl({
          id: "capture-facts-task-2",
          text: "Task explorer",
          children: rows,
        }),
      ],
    });

  // One row, label repeated inside it: exactly one logical row.
  const single = hostWith([
    pathRow("Read src/capture/capture-rig.ts\nsrc/capture/capture-rig.ts"),
  ]);
  assert.equal(
    single.innerText.split("capture-rig.ts").length - 1,
    2,
    "fixture sanity: raw text occurrence really is 2 for one row",
  );
  assert.equal(rowsWithToken(single, "capture-rig.ts"), 1);
  assert.equal(messageIdOccurrences(single, "capture-facts-live-read"), 1);

  // The same row rendered twice (the duplication the scene must catch):
  // both counters report 2, so an `=== 1` assertion fails as intended.
  const duplicated = hostWith([
    pathRow("Read src/capture/capture-rig.ts"),
    pathRow("Read src/capture/capture-rig.ts"),
  ]);
  assert.equal(rowsWithToken(duplicated, "capture-rig.ts"), 2);
  assert.equal(messageIdOccurrences(duplicated, "capture-facts-live-read"), 2);

  // Tokens attribute to their leaf row, never to the containing Task row.
  const hydrated = hostWith([
    pathRow("Read src/capture/capture-rig.ts src/capture/capture-rig.ts"),
    fakeEl({ id: "capture-facts-child-3", text: "FACTS-MID step three" }),
    fakeEl({ id: "capture-facts-child-6", text: "FACTS-REPORT: mapped." }),
  ]);
  assert.equal(rowsWithToken(hydrated, "FACTS-MID"), 1);
  assert.equal(rowsWithToken(hydrated, "FACTS-REPORT"), 1);
  assert.equal(rowsWithToken(hydrated, "FACTS-OLDER"), 0);
  assert.equal(messageIdOccurrences(hydrated, "capture-facts-child-9"), 0);
});

test("fixture: every file attachment carries the required ref", () => {
  const messages = structuralFactsMessages();
  const withAttachments = messages.filter((m) => (m.attachments ?? []).length > 0);
  assert.ok(withAttachments.length > 0, "fixture sanity: an attachment row exists");
  for (const message of withAttachments) {
    for (const attachment of message.attachments) {
      assert.equal(attachment.kind, "file", `${message.id}: fixture attachment kind`);
      assert.equal(attachment.name, "a.txt", `${message.id}: fixture attachment name`);
      assert.equal(
        typeof attachment.ref,
        "string",
        `${message.id}: file attachment must carry a string ref (MessageAttachment.ref is required; the real Host rejects a file attachment without one)`,
      );
      assert.ok(attachment.ref.length > 0, `${message.id}: ref must be non-empty`);
    }
  }
});

test("capture scene: page-button labels select the exact localized direction", () => {
  const windowSource = readSource("../electron/main/bootstrap/window.ts");
  const helper = windowSource.match(
    /\[capture-page-button\] BEGIN([\s\S]*?)\[capture-page-button\] END/,
  );
  assert.ok(helper, "capture scene must carry the marked page-button helper");
  // Strip the helper's type annotations (the block is plain JS apart from
  // them): the Record index type, the object parameter type, return
  // types, then plain `: string` parameter annotations.
  const runnable = helper[1]
    .replace(/: Record<string, string\[\]>/g, "")
    .replace(/: \{[^}]*\}\[\]/g, "")
    .replace(/\)\s*:\s*(?:string\[\]|boolean)/g, ")")
    .replace(/: string/g, "");
  const { findPageButton, isLaterPageLabel, isEarlierPageLabel } = new Function(
    `${runnable}\n; return { findPageButton, isLaterPageLabel, isEarlierPageLabel };`,
  )();

  // Exact shipped labels (packages/i18n en/zh-CN chat.showLaterMessages /
  // showEarlierMessages, rendered by ToolRow's subagent-run-page buttons).
  const enLater = "Show later messages";
  const enEarlier = "Show earlier messages";
  const zhLater = "显示后续消息";
  const zhEarlier = "显示更早的消息";
  const enLoadingLater = "Loading later messages…";
  const zhLoadingLater = "正在加载后续消息…";

  for (const label of [enLater, zhLater, enLoadingLater, zhLoadingLater]) {
    assert.equal(isLaterPageLabel(label), true, `later matcher must accept: ${label}`);
  }
  for (const label of [enEarlier, zhEarlier]) {
    assert.equal(isLaterPageLabel(label), false, `later matcher must reject earlier label: ${label}`);
    assert.equal(isEarlierPageLabel(label), true, `earlier matcher must accept: ${label}`);
  }
  assert.equal(isEarlierPageLabel(enLater), false, "earlier matcher must reject later label");
  assert.equal(isEarlierPageLabel(zhLater), false, "earlier matcher must reject later label");

  // Both buttons present (the hydrated scene): a later lookup must land on
  // the later control in either locale, never on the earlier one listed first.
  const button = (textContent) => ({ textContent, clicks: 0, dispatchEvent() { this.clicks += 1; } });
  for (const [earlier, later] of [[enEarlier, enLater], [zhEarlier, zhLater]]) {
    const buttons = [button(earlier), button(later)];
    assert.equal(findPageButton(buttons, "later"), buttons[1], `later lookup in locale of ${later}`);
    assert.equal(findPageButton(buttons, "earlier"), buttons[0], `earlier lookup in locale of ${earlier}`);
    assert.equal(findPageButton([button(earlier)], "later"), undefined, "no later control offered");
  }

  // The scene owner runs one shared selector: no divergent later regexes remain.
  assert.doesNotMatch(windowSource, /later\|更新\|newer/, "stale later regex must be gone");
  assert.equal(
    (windowSource.match(/findPageButton\(/g) ?? []).length,
    4,
    "one shared selector behind the earlier/later observations and the tail-page checks",
  );
});

test("fixture: all sessions jointly importable — ids unique, references closed, shapes valid", () => {
  // Every fixture session is imported into the same Host DB
  // (scripts/e2e-scoped-history-real-host.mjs session.import), where
  // messages.id is UNIQUE across sessions. Row ids must therefore be
  // jointly unique across the structural fixture and every scale
  // session, while call ids only need to resolve inside their session.
  const sessions = [
    { label: "structural", messages: structuralFactsMessages() },
    ...FACTS_SCALE_COUNTS.map((childCount) => ({
      label: `scale-${childCount}`,
      messages: scaleFactsMessages(childCount),
    })),
  ];

  // UiMessage required shape (packages/shared UiMessage): non-empty string
  // id, role enum, string content; attachments carry kind/name/ref.
  const ROLES = new Set(["user", "assistant", "tool"]);
  const statuses = new Set(["streaming", "complete", "error", "aborted"]);
  for (const { label, messages } of sessions) {
    for (const m of messages) {
      assert.equal(typeof m.id, "string", `${label}: id is a string`);
      assert.ok(m.id.length > 0, `${label}: id non-empty (${m.id})`);
      assert.ok(ROLES.has(m.role), `${label}/${m.id}: role in UiMessageRole`);
      assert.equal(typeof m.content, "string", `${label}/${m.id}: content is a string`);
      assert.ok(
        m.status === undefined || statuses.has(m.status),
        `${label}/${m.id}: status valid`,
      );
      if (m.createdAt !== undefined) {
        assert.ok(!Number.isNaN(Date.parse(m.createdAt)), `${label}/${m.id}: createdAt parses`);
      }
      for (const a of m.attachments ?? []) {
        assert.ok(["image", "file", "session"].includes(a.kind), `${label}/${m.id}: attachment kind`);
        assert.ok(typeof a.name === "string" && a.name.length > 0, `${label}/${m.id}: attachment name`);
        assert.ok(
          typeof a.ref === "string" && a.ref.length > 0,
          `${label}/${m.id}: attachment ref required (MessageAttachment.ref)`,
        );
      }
      if (m.usage !== undefined) {
        assert.equal(typeof m.usage.totalTokens, "number", `${label}/${m.id}: usage.totalTokens`);
      }
    }
  }

  // Joint row-id uniqueness across every fixture session.
  const allIds = sessions.flatMap((s) => s.messages.map((m) => m.id));
  assert.equal(
    new Set(allIds).size,
    allIds.length,
    "message ids unique across structural + all scale sessions (shared DB UNIQUE)",
  );

  // Per-session reference closure: every parentToolCallId /
  // nestedParentToolCallId that is present must resolve to a Task toolCallId
  // in the same session, except the structural orphan's deliberate
  // "call-missing" dangling parent.
  const ORPHAN_CALL = "call-missing";
  for (const { label, messages } of sessions) {
    const taskCallIds = new Set(
      messages
        .filter(
          (m) => m.role === "tool" && (m.toolName === "Task" || m.toolName === "subagent"),
        )
        .map((m) => m.toolCallId),
    );
    for (const m of messages) {
      for (const ref of [m.parentToolCallId, m.nestedParentToolCallId]) {
        if (ref === undefined) continue;
        if (label === "structural" && ref === ORPHAN_CALL) continue;
        const resolved = label.startsWith("scale")
          ? ref === scaleCallId(Number(label.slice("scale-".length)))
          : taskCallIds.has(ref);
        assert.ok(resolved, `${label}/${m.id}: reference ${ref} resolves in-session`);
      }
    }
  }

  // Scale sessions: counts, namespaced ids, single task, oracle agreement.
  for (const childCount of FACTS_SCALE_COUNTS) {
    const messages = scaleFactsMessages(childCount);
    const prefix = scalePrefix(childCount);
    assert.equal(messages.length, childCount + 3, `scale-${childCount}: row count`);
    assert.equal(
      new Set(messages.map((m) => m.id)).size,
      messages.length,
      `scale-${childCount}: ids unique within session`,
    );
    assert.deepEqual(
      messages.filter((m) => m.role === "tool" && m.toolName === "Task").map((m) => m.id),
      [`${prefix}-task`],
      `scale-${childCount}: exactly one namespaced Task row`,
    );
    const oracle = expectedChildRunFacts(messages);
    assert.deepEqual(
      oracle.retainedIds,
      [`${prefix}-root`, `${prefix}-task`, `${prefix}-tail`],
      `scale-${childCount}: oracle retained set`,
    );
    assert.equal(oracle.omittedIds.length, childCount, `scale-${childCount}: oracle omits all children`);
    assert.deepEqual(
      Object.keys(oracle.factsByCallId),
      [scaleCallId(childCount)],
      `scale-${childCount}: oracle facts keyed by the session call id`,
    );
    assert.equal(oracle.factsByCallId[scaleCallId(childCount)].hasRunFacts, true);
    assert.equal(oracle.factsByCallId[scaleCallId(childCount)].hasAnswer, true);
  }

  // Structural expectations still match the oracle fold (counts unchanged).
  const structural = structuralFactsMessages();
  const structuralOracle = expectedChildRunFacts(structural);
  assert.equal(structural.length, FACTS_STRUCTURAL_EXPECTED.physicalRows, "structural row count");
  assert.deepEqual(structuralOracle.retainedIds, FACTS_STRUCTURAL_EXPECTED.retainedIds);
  assert.deepEqual(structuralOracle.omittedIds, FACTS_STRUCTURAL_EXPECTED.omittedIds);
});

test("wiring: real-host fork assertion imports the behavior-tested comparator, not source ids", () => {
  const suite = readSource("../../../scripts/e2e-scoped-history-real-host.mjs");
  const helper = readSource("../../../scripts/e2e/scoped-fork-comparison.mjs");
  // The host fork remints row ids (clone_records_for_fork), so the old
  // `row.id === "f-c-fill-250"` survival check could never pass against a
  // correct fork. The suite imports `assertForkCarriesSource` from the
  // small helper (behavior regressions in
  // scripts/e2e/scoped-fork-comparison.test.mjs), which reuses the
  // exported `canonicalForkTranscript` seam instead of re-deriving it.
  assert.match(
    suite,
    /import \{ assertForkCarriesSource \} from "\.\/e2e\/scoped-fork-comparison\.mjs";/,
    "suite imports the comparator helper",
  );
  assert.doesNotMatch(suite, /function canonicalForkRowsForTest/, "no inline duplicate canonicalizer remains");
  assert.doesNotMatch(
    suite,
    /row\.id === "f-c-fill-250" &&\s*typeof row\.content/,
    "no source-id survival assertion remains",
  );
  assert.match(
    helper,
    /import \{ canonicalForkTranscript \} from "\.\/heavy-session-product-operations\.mjs";/,
    "helper reuses the exported canonical seam",
  );
  assert.match(
    suite,
    /assertForkCarriesSource\(\{\s*sourceRows: structuralFull\.messages,\s*forkRows: forkSession\.messages,/,
    "fork evidence compares the full source page against the fork answer",
  );
  assert.match(suite, /fork: forkEvidence,/, "fork canonical evidence is recorded in the result");
});

test("wiring: real-host suite derives scale ids from the imported scalePrefix", () => {
  const suite = readSource("../../../scripts/e2e-scoped-history-real-host.mjs");
  assert.match(suite, /scalePrefix,[\s\S]*?\} from "\.\/e2e\/child-facts-fixture\.mjs";/);
  assert.doesNotMatch(suite, /"(?:s-root|s-task|s-tail|s-child-|s-read-)/, "no bare scale ids remain");
  assert.doesNotMatch(suite, /`s\$\{/, "no duplicated s${childCount} prefix template");
  // Named prefix drives every scale identity (root/task/tail arrays + task finds).
  assert.equal((suite.match(/scalePrefix\(childCount\)/g) ?? []).length, 2); // helper + comment
  assert.equal((suite.match(/scaleId\(/g) ?? []).length, 11);
});

test("capture scene: switch return is a semantic read contract, not a bare call count", () => {
  const windowSource = readSource("../electron/main/bootstrap/window.ts");
  const readsBlock = windowSource.match(
    /\[capture-facts-reads\] BEGIN([\s\S]*?)\[capture-facts-reads\] END/,
  );
  assert.ok(readsBlock, "capture scene must carry the marked facts-reads probe block");
  assert.match(readsBlock[1], /delegationScopes/, "probe attributes each read by scope");
  assert.match(windowSource, /switch-reseed-normalized/, "switch phase normalizes the reseed");
  assert.match(windowSource, /switch scene normalize reseed did not mount collapsed/);
  assert.match(windowSource, /factsPreHoldReads \+ 2/, "return reads bounded to held + one refresh");
  assert.match(windowSource, /switch return spent an unbounded number of scoped reads/);
  assert.match(windowSource, /switch return read carried a paging cursor or wrong scope/);
  assert.match(windowSource, /factsSettledState\(factsSwitchedBack\)/);
  assert.doesNotMatch(
    windowSource,
    /s\.mid === 1 && s\.delegationCalls === 1/,
    "no bare exactly-one call-count wait remains on switch return",
  );
});
