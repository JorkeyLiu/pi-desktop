import assert from "node:assert/strict";
import { test } from "vitest";
import type { SessionDetail, UiMessage } from "./types.js";
import {
  delegationHistoryScope,
  delegationRunHistoryForDetail,
  delegationRunsForRead,
  hasIndependentDelegationRuns,
  MAIN_HISTORY_SCOPE,
  normalizeSessionHistoryScope,
  projectChildFactsForRead,
  projectChildPayloadsForRead,
  runtimeProjectionForRead,
  sameHistoryScope,
} from "./session-history.js";
import { isProjectedChildMessage } from "./types.js";

const message = (id: string, extra: Partial<UiMessage> = {}): UiMessage => ({
  id,
  role: "assistant",
  content: id,
  createdAt: "2026-01-01T00:00:00.000Z",
  ...extra,
});

test("a read without a scope keeps the legacy full-transcript meaning", () => {
  for (const value of [undefined, null, {}, { kind: "unknown" }, "main", 1, []]) {
    assert.equal(normalizeSessionHistoryScope(value), undefined);
  }
});

test("main scope is one shared frozen value", () => {
  assert.deepEqual(normalizeSessionHistoryScope({ kind: "main" }), { kind: "main" });
  assert.equal(normalizeSessionHistoryScope({ kind: "main" }), MAIN_HISTORY_SCOPE);
  assert.ok(Object.isFrozen(MAIN_HISTORY_SCOPE));
});

test("delegation scope trims its identity and rejects empty or oversized ids", () => {
  assert.deepEqual(normalizeSessionHistoryScope({ kind: "delegation", id: " d1 " }), {
    kind: "delegation",
    id: "d1",
  });
  assert.equal(normalizeSessionHistoryScope({ kind: "delegation", id: "   " }), undefined);
  assert.equal(normalizeSessionHistoryScope({ kind: "delegation" }), undefined);
  assert.equal(normalizeSessionHistoryScope({ kind: "delegation", id: 7 }), undefined);
  assert.equal(
    normalizeSessionHistoryScope({ kind: "delegation", id: "x".repeat(513) }),
    undefined,
  );
});

test("scope equality is identity-based: main matches main, chains match their id", () => {
  assert.equal(sameHistoryScope(MAIN_HISTORY_SCOPE, { kind: "main" }), true);
  assert.equal(sameHistoryScope(delegationHistoryScope("d1"), delegationHistoryScope("d1")), true);
  assert.equal(sameHistoryScope(delegationHistoryScope("d1"), delegationHistoryScope("d2")), false);
  assert.equal(sameHistoryScope(MAIN_HISTORY_SCOPE, delegationHistoryScope("d1")), false);
  assert.equal(sameHistoryScope(undefined, undefined), true);
  assert.equal(sameHistoryScope(undefined, MAIN_HISTORY_SCOPE), false);
});

test("a scoped detail carries its echoed scope and optional chain context", () => {
  const detail: SessionDetail = {
    id: "s1",
    title: "Delegation",
    agentId: "agent",
    mode: "agent",
    thinkingLevel: "off",
    permissionMode: "inherit",
    messageCount: 4000,
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    messages: [message("child-1", { role: "tool", parentToolCallId: "call-1" })],
    messageStart: 0,
    hasMoreBefore: true,
    historyScope: { kind: "delegation", id: "d1" },
    historyContext: [message("task-1", { role: "tool", toolName: "Task", toolCallId: "call-1" })],
  };
  assert.deepEqual(detail.historyScope, { kind: "delegation", id: "d1" });
  // Additive run metadata travels with the same answer; older responses omit
  // it and the type stays valid.
  const withRuns: SessionDetail = {
    ...detail,
    historyRuns: [
      {
        callId: "call-1",
        taskMessageId: "task-1",
        taskIndex: 1,
        firstChildIndex: 2,
      },
    ],
  };
  assert.equal(withRuns.historyRuns?.[0]?.firstChildIndex, 2);
  assert.equal(detail.historyRuns, undefined);
  assert.equal(detail.historyContext?.length, 1);
  // The legacy shape still compiles: no scope, no context, unchanged fields.
  const legacy: SessionDetail = { ...detail, historyScope: undefined, historyContext: undefined };
  assert.equal(legacy.historyScope, undefined);
});

test("child-payload projection is eligible only on a bounded latest main read", () => {
  const eligible = {
    projectChildPayloads: true,
    historyScope: MAIN_HISTORY_SCOPE,
    messageLimit: 100,
  };
  assert.equal(projectChildPayloadsForRead(eligible), true);
  // The scope may arrive unnormalized; normalization is part of the rule.
  assert.equal(projectChildPayloadsForRead({ ...eligible, historyScope: { kind: "main" } }), true);
});

test("child-payload projection is ineligible on every other read shape", () => {
  const eligible = {
    projectChildPayloads: true,
    historyScope: MAIN_HISTORY_SCOPE,
    messageLimit: 100,
  };
  const ineligible: Record<string, unknown>[] = [
    { ...eligible, projectChildPayloads: undefined },
    { ...eligible, projectChildPayloads: false },
    { ...eligible, projectChildPayloads: "true" },
    { ...eligible, historyScope: undefined },
    { ...eligible, historyScope: delegationHistoryScope("d1") },
    { ...eligible, historyScope: { kind: "unknown" } },
    { ...eligible, messageLimit: undefined },
    { ...eligible, messageLimit: 0 },
    { ...eligible, messageLimit: -5 },
    { ...eligible, messageLimit: 1.5 },
    { ...eligible, messageLimit: "100" },
    { ...eligible, messageBefore: 0 },
    { ...eligible, messageBefore: 40 },
    { ...eligible, messageAround: "msg-1" },
    { ...eligible, announceOrder: true },
  ];
  for (const options of ineligible) {
    assert.equal(projectChildPayloadsForRead(options), undefined, JSON.stringify(options));
  }
  // Absent cursor fields (the normalized wire shape) stay eligible.
  assert.equal(
    projectChildPayloadsForRead({ ...eligible, messageBefore: undefined, messageAround: "", announceOrder: false }),
    true,
  );
});

test("child-run-facts projection shares the bounded latest main eligibility", () => {
  const eligible = {
    projectChildFacts: true,
    historyScope: MAIN_HISTORY_SCOPE,
    messageLimit: 100,
  };
  assert.equal(projectChildFactsForRead(eligible), true);
  assert.equal(projectChildFactsForRead({ ...eligible, historyScope: { kind: "main" } }), true);
  const ineligible: Record<string, unknown>[] = [
    { ...eligible, projectChildFacts: undefined },
    { ...eligible, projectChildFacts: false },
    { ...eligible, projectChildFacts: "true" },
    { ...eligible, historyScope: undefined },
    { ...eligible, historyScope: delegationHistoryScope("d1") },
    { ...eligible, messageLimit: undefined },
    { ...eligible, messageLimit: 0 },
    { ...eligible, messageLimit: 1.5 },
    { ...eligible, messageBefore: 40 },
    { ...eligible, messageAround: "msg-1" },
    { ...eligible, announceOrder: true },
  ];
  for (const options of ineligible) {
    assert.equal(projectChildFactsForRead(options), undefined, JSON.stringify(options));
  }
  assert.equal(
    projectChildFactsForRead({ ...eligible, messageBefore: undefined, messageAround: "", announceOrder: false }),
    true,
  );
});

test("a child-run-facts detail carries the applied projection discriminant", () => {
  const detail: SessionDetail = {
    id: "s1",
    title: "Facts",
    agentId: "agent",
    mode: "agent",
    thinkingLevel: "off",
    permissionMode: "inherit",
    messageCount: 3,
    updatedAt: "2026-01-01T00:00:00.000Z",
    createdAt: "2026-01-01T00:00:00.000Z",
    messages: [
      message("task-1", {
        role: "tool",
        toolName: "Task",
        toolCallId: "call-1",
        childRunFacts: {
          firstAgentName: "worker",
          hasRunFacts: true,
          hasAnswer: true,
          latestUsage: {
            inputTokens: 11,
            outputTokens: 7,
            totalTokens: 18,
            operationId: "op-1",
          },
        },
      }),
    ],
    mainDisplayProjection: "childRunFacts",
  };
  assert.equal(detail.mainDisplayProjection, "childRunFacts");
  assert.equal(detail.messages[0]?.childRunFacts?.latestUsage?.operationId, "op-1");
  const legacy: SessionDetail = { ...detail, mainDisplayProjection: undefined };
  assert.equal(legacy.mainDisplayProjection, undefined);
});

test("runtime projection is eligible only on the unbounded unscoped cold read", () => {
  assert.equal(runtimeProjectionForRead({ runtimeProjection: true }), true);
  assert.equal(runtimeProjectionForRead({}), undefined);
  assert.equal(runtimeProjectionForRead({ runtimeProjection: false }), undefined);
  assert.equal(runtimeProjectionForRead({ runtimeProjection: "true" }), undefined);
  for (const extra of [
    { historyScope: { kind: "main" } },
    { historyScope: { kind: "delegation", id: "d1" } },
    { messageLimit: 10 },
    { messageBefore: 3 },
    { messageAround: "row-1" },
    { announceOrder: true },
    { contentLimit: 100 },
  ]) {
    assert.equal(runtimeProjectionForRead({ runtimeProjection: true, ...extra }), undefined);
  }
});

test("independent delegation runs require the literal opt-in plus a supported companion", () => {
  // Sidecar cold boot companion.
  assert.equal(
    delegationRunsForRead({ delegationRuns: true, runtimeProjection: true }),
    true,
  );
  // Bounded latest main display companion.
  assert.equal(
    delegationRunsForRead({
      delegationRuns: true,
      projectChildFacts: true,
      historyScope: MAIN_HISTORY_SCOPE,
      messageLimit: 100,
    }),
    true,
  );
  const ineligible: Record<string, unknown>[] = [
    // Bare opt-in with neither companion.
    { delegationRuns: true },
    { delegationRuns: true, runtimeProjection: false },
    { delegationRuns: true, projectChildFacts: false },
    // Non-literal opt-in values.
    { delegationRuns: false, runtimeProjection: true },
    { delegationRuns: "true", runtimeProjection: true },
    { delegationRuns: 1, runtimeProjection: true },
    // Boot companion on an ineligible read shape.
    { delegationRuns: true, runtimeProjection: true, historyScope: { kind: "main" } },
    { delegationRuns: true, runtimeProjection: true, historyScope: { kind: "delegation", id: "d1" } },
    { delegationRuns: true, runtimeProjection: true, messageLimit: 10 },
    { delegationRuns: true, runtimeProjection: true, messageBefore: 3 },
    { delegationRuns: true, runtimeProjection: true, messageAround: "row-1" },
    { delegationRuns: true, runtimeProjection: true, announceOrder: true },
    { delegationRuns: true, runtimeProjection: true, contentLimit: 100 },
    // Display companion on an ineligible read shape.
    { delegationRuns: true, projectChildFacts: true, historyScope: delegationHistoryScope("d1"), messageLimit: 100 },
    { delegationRuns: true, projectChildFacts: true, historyScope: MAIN_HISTORY_SCOPE },
    { delegationRuns: true, projectChildFacts: true, historyScope: MAIN_HISTORY_SCOPE, messageLimit: 100, messageBefore: 40 },
    { delegationRuns: true, projectChildFacts: true, historyScope: MAIN_HISTORY_SCOPE, messageLimit: 100, messageAround: "row-1" },
    { delegationRuns: true, projectChildFacts: true, historyScope: MAIN_HISTORY_SCOPE, messageLimit: 100, announceOrder: true },
    // The payload companion is not a supported companion.
    { delegationRuns: true, projectChildPayloads: true, historyScope: MAIN_HISTORY_SCOPE, messageLimit: 100 },
  ];
  for (const options of ineligible) {
    assert.equal(delegationRunsForRead(options), undefined, JSON.stringify(options));
  }
});

test("only the literal delegationRuns echo marks the independent path", () => {
  assert.equal(hasIndependentDelegationRuns({ delegationRuns: true }), true);
  for (const value of [undefined, null, false, "true", 1, {}]) {
    assert.equal(hasIndependentDelegationRuns({ delegationRuns: value }), false);
  }
  assert.equal(hasIndependentDelegationRuns({}), false);
});

test("a projected child summary validates with or without readResultLineCount", () => {
  // Rows projected before the line-count carrier existed keep validating:
  // descendants already marked in stored transcripts must stay recognisable.
  assert.equal(
    isProjectedChildMessage({
      childPayloadSummary: { hasContent: true, hasThinking: false },
    }),
    true,
  );
  assert.equal(
    isProjectedChildMessage({
      childPayloadSummary: {
        hasContent: true,
        hasThinking: false,
        readResultLineCount: 42,
      },
    }),
    true,
  );
  assert.equal(isProjectedChildMessage({}), false);
  assert.equal(
    isProjectedChildMessage({
      childPayloadSummary: { hasContent: true } as never,
    }),
    false,
  );
});

test("delegationRunHistory is accepted only with the literal independent echo", () => {
  const valid = [
    { callId: "task-1", childCount: 3, readFiles: ["src/app.ts"], readLineCount: 2, lastRowAt: 1700000000000 },
    { callId: "task-2", childCount: 0, readFiles: [], readLineCount: 0 },
  ];
  const detail = {
    delegationRuns: true,
    delegationRunHistory: valid,
  } as unknown as SessionDetail;
  assert.deepEqual(delegationRunHistoryForDetail(detail), valid);

  // No independent echo: summaries are not a bootstrap contract at all.
  assert.equal(
    delegationRunHistoryForDetail({ delegationRunHistory: valid } as SessionDetail),
    undefined,
  );
  assert.equal(
    delegationRunHistoryForDetail({
      delegationRuns: "true",
      delegationRunHistory: valid,
    } as unknown as SessionDetail),
    undefined,
  );
  // Echo true but metadata absent or malformed: never an accepted bootstrap.
  assert.equal(
    delegationRunHistoryForDetail({ delegationRuns: true } as SessionDetail),
    undefined,
  );
  const malformed: unknown[] = [
    "nope",
    [null],
    [{ callId: "", childCount: 1, readFiles: [], readLineCount: 0 }],
    [{ callId: "t", childCount: -1, readFiles: [], readLineCount: 0 }],
    [{ callId: "t", childCount: 1.5, readFiles: [], readLineCount: 0 }],
    [{ callId: "t", childCount: 1, readFiles: "x", readLineCount: 0 }],
    [{ callId: "t", childCount: 1, readFiles: [1], readLineCount: 0 }],
    [{ callId: "t", childCount: 1, readFiles: [], readLineCount: -2 }],
    [{ callId: "t", childCount: 1, readFiles: [], readLineCount: 0, lastRowAt: "now" }],
    [{ callId: "t", childCount: 1, readFiles: [], readLineCount: 0, lastRowAt: -5 }],
    [
      { callId: "t", childCount: 1, readFiles: [], readLineCount: 0 },
      { callId: "t", childCount: 2, readFiles: [], readLineCount: 0 },
    ],
  ];
  for (const delegationRunHistory of malformed) {
    assert.equal(
      delegationRunHistoryForDetail({
        delegationRuns: true,
        delegationRunHistory,
      } as unknown as SessionDetail),
      undefined,
      JSON.stringify(delegationRunHistory),
    );
  }
  // An empty array is a valid answer: no call was shortened.
  assert.deepEqual(
    delegationRunHistoryForDetail({
      delegationRuns: true,
      delegationRunHistory: [],
    } as unknown as SessionDetail),
    [],
  );
});
