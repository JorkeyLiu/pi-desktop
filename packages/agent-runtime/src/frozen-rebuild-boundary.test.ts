/**
 * Request-time frozen boundary for a busy, unanchored manual rebuild.
 *
 * A rebuild clicked while the session is busy must fan in at the existing
 * safe drain, but against the maximum safe completed prefix that existed at
 * click time — never against whatever the transcript grew into while it
 * waited. The in-flight assistant/tool batch at click time is excluded
 * whole (even its already-returned results), a not-yet-settled streaming
 * assistant is simply absent, and everything appended after the freeze
 * rides raw inside the installed checkpoint's retained tail (filed at the
 * drain capture's own boundary), so it replays durably — including a
 * visible-only settle the click-time window could not carry.
 */
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextCompactionRecord } from "@pi-desktop/shared";
import {
  freezeBusyRebuildBoundary,
  resolveFrozenRebuildBoundary,
  type FrozenWindow,
} from "./frozen-rebuild-boundary.js";
import {
  ContextCheckpointLifecycle,
  type ContextCheckpointHost,
} from "./task-flow-rebuild.js";
import {
  MESSAGE_FLOW_MIXED_BOUNDARY_NOTICE,
  prepareRebuild,
  type CheckpointTransactionView,
} from "./context-checkpoint-preparation.js";
import { contextLifecycle } from "@pi-desktop/shared";
import type { CompactionCapture } from "./compaction-source.js";

const at = (second: number) => 1_700_000_000_000 + second * 1_000;

function user(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: at(0) } as AgentMessage;
}

function assistantText(text: string, stopReason = "stop"): AgentMessage {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    usage: {
      input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason,
    timestamp: at(0),
    content: [{ type: "text", text }],
  } as unknown as AgentMessage;
}

function assistantCalls(
  calls: Array<{ id: string; name: string; arguments?: Record<string, unknown> }>,
  texts: string[] = [],
): AgentMessage {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    usage: {
      input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "toolUse",
    timestamp: at(0),
    content: [
      ...texts.map((text) => ({ type: "text", text })),
      ...calls.map((call) => ({
        type: "toolCall",
        id: call.id,
        name: call.name,
        arguments: call.arguments ?? {},
      })),
    ],
  } as unknown as AgentMessage;
}

function toolResult(callId: string, name: string, body: string): AgentMessage {
  return {
    role: "toolResult",
    toolCallId: callId,
    toolName: name,
    content: [{ type: "text", text: body }],
    isError: false,
    timestamp: at(0),
  } as unknown as AgentMessage;
}

function windowOf(
  entries: Array<[string, AgentMessage]>,
): FrozenWindow {
  return {
    found: true,
    messages: entries.map(([, message]) => message),
    ids: entries.map(([id]) => id),
  };
}

describe("freezeBusyRebuildBoundary", () => {
  it("excludes the whole active assistant/tool batch, even results already returned", () => {
    const frozen = freezeBusyRebuildBoundary({
      mode: "task_flow",
      window: windowOf([
        ["u1", user("first question")],
        ["a1", assistantText("first answer")],
        ["u2", user("second question")],
        ["a2", assistantCalls([
          { id: "c1", name: "TaskWait" },
          { id: "c2", name: "Read" },
        ])],
        // c1 already returned; c2 still running. The batch is not completed.
        ["c1", toolResult("c1", "TaskWait", "PARTIAL-RESULT-BODY")],
      ]),
    });
    expect(frozen.keys).toHaveLength(3);
    expect(frozen.throughKey).toBe("user:u2");
    expect(frozen.currentTurnKeyIndex).toBe(2);
  });

  it("includes a completed batch and stops where the pending stream has no settled row yet", () => {
    const frozen = freezeBusyRebuildBoundary({
      mode: "task_flow",
      window: windowOf([
        ["u1", user("question")],
        ["a1", assistantCalls([{ id: "c1", name: "Read" }], ["checking"])],
        // Live tool results are recorded under the call id.
        ["c1", toolResult("c1", "Read", "raw body")],
        ["a2", assistantText("progress note", "toolUse")],
      ]),
    });
    // The next assistant is still streaming, so it owns no row to freeze
    // against; everything settled before it is the completed prefix.
    expect(frozen.keys).toHaveLength(4);
    expect(frozen.throughKey).toBe("assistant:a2");
    expect(frozen.currentTurnKeyIndex).toBe(0);
  });

  it("freezes an empty boundary when the window opens inside an incomplete batch", () => {
    const frozen = freezeBusyRebuildBoundary({
      mode: "message_flow",
      window: windowOf([
        ["a1", assistantCalls([{ id: "c1", name: "TaskWait" }])],
      ]),
    });
    expect(frozen.keys).toEqual([]);
  });

  it("records no open turn when a system row closed the last turn", () => {
    const frozen = freezeBusyRebuildBoundary({
      mode: "message_flow",
      window: windowOf([
        ["u1", user("question")],
        ["a1", assistantText("answer")],
        ["s1", { role: "system", content: "journal", timestamp: at(0) } as AgentMessage],
      ]),
    });
    // The system row shaped segmentation (no open turn) but carries no key:
    // durable rows persist it under a freshly minted id, or not at all.
    expect(frozen.keys).toEqual(["user:u1", "assistant:a1"]);
    expect(frozen.currentTurnKeyIndex).toBeUndefined();
  });
  it("excludes a batch whose tool call is malformed instead of admitting it as text", () => {
    const malformed = {
      role: "assistant",
      api: "openai-completions",
      provider: "local",
      model: "local-model",
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "toolUse",
      timestamp: at(0),
      // A toolCall block the projector rejects (no string id): the batch's
      // completion cannot be established, so it is not text-only progress.
      content: [
        { type: "text", text: "progress beside a broken call" },
        { type: "toolCall", name: "Read", arguments: {} },
      ],
    } as unknown as AgentMessage;
    const frozen = freezeBusyRebuildBoundary({
      mode: "task_flow",
      window: windowOf([
        ["u1", user("question")],
        ["a1", malformed],
        ["a2", assistantText("later progress")],
      ]),
    });
    expect(frozen.keys).toEqual(["user:u1"]);
  });

  it("excludes a batch that reuses one call id instead of treating one result as completing it", () => {
    const frozen = freezeBusyRebuildBoundary({
      mode: "task_flow",
      window: windowOf([
        ["u1", user("question")],
        ["a1", assistantCalls([
          { id: "c1", name: "Read" },
          { id: "c1", name: "Bash" },
        ])],
        ["c1", toolResult("c1", "Read", "one body")],
        ["a2", assistantText("later progress")],
      ]),
    });
    expect(frozen.keys).toEqual(["user:u1"]);
  });

});

describe("resolveFrozenRebuildBoundary", () => {
  it("resolves a live tool-result cut against durable row ids by toolCallId", () => {
    const frozen = freezeBusyRebuildBoundary({
      mode: "task_flow",
      window: windowOf([
        ["u1", user("question")],
        ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
        ["c1", toolResult("c1", "Read", "raw body")],
      ]),
    });
    const resolved = resolveFrozenRebuildBoundary(frozen, "task_flow", windowOf([
      ["u1", user("question")],
      ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
      // The durable row id of the same result is not the call id.
      ["row-result-1", toolResult("c1", "Read", "raw body")],
      ["row-later", assistantText("later raw answer")],
    ]));
    expect(resolved).toMatchObject({
      throughIndex: 2,
      throughMessageId: "row-result-1",
      currentTurnStartIndex: 0,
    });
  });

  it("resolves when the drain window renames or omits the frozen system row", () => {
    const frozen = freezeBusyRebuildBoundary({
      mode: "task_flow",
      window: windowOf([
        ["s-live", { role: "system", content: "journal", timestamp: at(0) } as AgentMessage],
        ["u1", user("question")],
        ["a1", assistantText("answer")],
      ]),
    });
    const renamed = resolveFrozenRebuildBoundary(frozen, "task_flow", windowOf([
      ["persisted-system-0", { role: "system", content: "journal", timestamp: at(0) } as AgentMessage],
      ["u1", user("question")],
      ["a1", assistantText("answer")],
      ["a2", assistantText("later")],
    ]));
    expect(renamed).toMatchObject({ throughIndex: 2, throughMessageId: "a1" });
    const omitted = resolveFrozenRebuildBoundary(frozen, "task_flow", windowOf([
      ["u1", user("question")],
      ["a1", assistantText("answer")],
      ["a2", assistantText("later")],
    ]));
    expect(omitted).toMatchObject({ throughIndex: 1, throughMessageId: "a1" });
  });

  it("refuses a drain window whose stable identities no longer match the freeze", () => {
    const frozen = freezeBusyRebuildBoundary({
      mode: "task_flow",
      window: windowOf([
        ["u1", user("question")],
        ["a1", assistantText("answer")],
      ]),
    });
    const resolved = resolveFrozenRebuildBoundary(frozen, "task_flow", windowOf([
      ["u1", user("question")],
      ["a1-replaced", assistantText("answer")],
    ]));
    expect(resolved).toBeUndefined();
  });

  it("keeps the frozen current-turn start when a later steer appends a new turn", () => {
    const frozen = freezeBusyRebuildBoundary({
      mode: "message_flow",
      window: windowOf([
        ["u1", user("first")],
        ["a1", assistantText("first answer")],
        ["u2", user("current question")],
        ["a2", assistantText("current progress", "toolUse")],
      ]),
    });
    const resolved = resolveFrozenRebuildBoundary(frozen, "message_flow", windowOf([
      ["u1", user("first")],
      ["a1", assistantText("first answer")],
      ["u2", user("current question")],
      ["a2", assistantText("current progress", "toolUse")],
      ["u3-steer", user("steer arrived after the click")],
      ["a3", assistantText("steer answer")],
    ]));
    expect(resolved?.currentTurnStartIndex).toBe(2);
    expect(resolved?.throughMessageId).toBe("a2");
  });
});

/** A lifecycle host whose live window and drain capture can diverge after the click. */
function fakeHost() {
  const state = {
    busy: true,
    chain: [] as ContextCompactionRecord[],
    live: windowOf([]),
    drain: windowOf([]),
    visibleOnly: [] as string[],
    events: [] as unknown[],
    failures: [] as Array<{ strategy: string; message: string }>,
    created: [] as ContextCompactionRecord[],
    persisted: [] as ContextCompactionRecord[],
    persistOutcome: "persisted" as "persisted" | "oversized" | "failed",
  };
  const sliceAfter = (window: FrozenWindow, entryId: string | undefined) => {
    const sliced = (from: number) => ({
      found: true,
      messages: [...window.messages.slice(from)],
      ids: [...(window.ids ?? []).slice(from)],
      imageReferences: window.messages.slice(from).map(() => undefined),
    });
    if (entryId === undefined) return sliced(0);
    const index = (window.ids ?? []).indexOf(entryId);
    if (index < 0) return { ...sliced(0), found: false };
    return sliced(index + 1);
  };
  const host: ContextCheckpointHost = {
    isDisposed: () => false,
    isBusy: () => state.busy,
    emit: (event) => state.events.push(event),
    emitFailure: (strategy, message) => state.failures.push({ strategy, message }),
    checkpoints: () => [...state.chain],
    rawMessagesAfter: (entryId) => sliceAfter(state.live, entryId),
    checkpointContextMessages: () => [],
    throughEntryId: () => state.live.ids?.at(-1),
    tailTokens: (tail) => tail.length * 100,
    beforeTokens: () => 4242,
    candidateBudget: () => ({ tokens: 1, hardLimit: 10 }),
    normalizeToolCalls: (messages) => messages,
    capture: async () => {
      const capture: CompactionCapture = {
        entries: [],
        messages: [...state.drain.messages],
        throughMessageId: state.drain.ids?.at(-1) ?? "",
        source: {
          throughMessageId: state.drain.ids?.at(-1) ?? "",
          prefixDigest: `sha256:${"a".repeat(64)}`,
          baseCheckpointId: null,
        },
        windowAfter: (entryId, mode) => {
          if (mode === "message_flow" || state.visibleOnly.length === 0) {
            return sliceAfter(state.drain, entryId);
          }
          const hidden = new Set(state.visibleOnly);
          const kept = (state.drain.ids ?? [])
            .map((id, index) => [id, state.drain.messages[index]!] as [string, AgentMessage])
            .filter(([id]) => !hidden.has(id));
          return sliceAfter(windowOf(kept), entryId);
        },
      };
      return { ok: true, capture };
    },
    createCheckpoint: (input) => {
      const record = {
        id: `cp-${state.created.length + 1}`,
        summary: input.summary,
        throughMessageId: input.throughMessageId,
        tokensBefore: input.preparation.tokensBefore,
        retainedTail: input.preparation.retainedTail,
        details: input.details,
        providerId: "local",
        modelId: "local-model",
        createdAt: "2026-07-28T00:00:00Z",
      } as unknown as ContextCompactionRecord;
      state.created.push(record);
      return record;
    },
    persistCheckpoint: async (checkpoint) => {
      state.persisted.push(checkpoint);
      return state.persistOutcome;
    },
  };
  return { state, host };
}

describe("busy unanchored rebuild through the lifecycle", () => {
  it("installs only the click-time completed prefix; the finished batch replays raw behind it", async () => {
    const { state, host } = fakeHost();
    // Click arrives while a two-call batch is half returned.
    state.live = windowOf([
      ["u1", user("first question")],
      ["a1", assistantText("first answer")],
      ["u2", user("second question")],
      ["a2", assistantCalls([
        { id: "c1", name: "TaskWait" },
        { id: "c2", name: "Read" },
      ])],
      ["c1", toolResult("c1", "TaskWait", "EARLY-RESULT")],
    ]);
    const lifecycle = new ContextCheckpointLifecycle(host);
    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);
    expect(lifecycle.queued).toBe(true);

    // By drain time the batch completed and the turn finished — all of it
    // after the freeze, so all of it stays raw behind the boundary.
    state.drain = windowOf([
      ["u1", user("first question")],
      ["a1", assistantText("first answer")],
      ["u2", user("second question")],
      ["a2", assistantCalls([
        { id: "c1", name: "TaskWait" },
        { id: "c2", name: "Read" },
      ])],
      ["row-r1", toolResult("c1", "TaskWait", "LATE-REPORT-BODY")],
      ["row-r2", toolResult("c2", "Read", "file body")],
      ["a3", assistantText("turn finished after the click")],
    ]);
    state.busy = false;
    const outcome = await lifecycle.drainIfPending();

    expect(outcome.kind).toBe("installed");
    expect(state.persisted).toHaveLength(1);
    const checkpoint = state.persisted[0]!;
    // Physical filing is the drain capture's boundary; the logical cut
    // stays at the frozen prefix (u2), proved by what the tail projects
    // before the notice.
    expect(checkpoint.throughMessageId).toBe("a3");
    const tail = JSON.stringify(checkpoint.retainedTail);
    expect(tail).toContain("first answer");
    expect(tail).not.toContain("callId=c1");
    // The finished batch after the cut rides raw inside the tail: both
    // calls, both results, and the closing answer — no folded receipt.
    expect(tail).toContain("LATE-REPORT-BODY");
    expect(tail).toContain("file body");
    expect(tail).toContain("turn finished after the click");
    expect(tail).not.toContain("[historical tool record] callId=c1");
    // The whole drain window remains the recorded source; only the
    // projection is frozen.
    if (outcome.kind === "installed") {
      expect(outcome.sourceRowIds).toContain("a3");
    }
    expect(lifecycle.queued).toBe(false);
  });

  it("files a completed batch under its durable row id and folds it to a receipt", async () => {
    const { state, host } = fakeHost();
    state.live = windowOf([
      ["u1", user("question")],
      ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
      ["c1", toolResult("c1", "Read", "BATCH-RAW-BODY")],
    ]);
    const lifecycle = new ContextCheckpointLifecycle(host);
    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);

    state.drain = windowOf([
      ["u1", user("question")],
      ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
      ["row-r1", toolResult("c1", "Read", "BATCH-RAW-BODY")],
      ["a2", assistantText("streamed answer after the click")],
    ]);
    state.busy = false;
    const outcome = await lifecycle.drainIfPending();

    expect(outcome.kind).toBe("installed");
    const checkpoint = state.persisted[0]!;
    // Filed at the capture boundary (a2); the completed batch inside the
    // frozen prefix still folds to a receipt, and the streamed answer
    // after the cut rides raw behind the notice.
    expect(checkpoint.throughMessageId).toBe("a2");
    const tail = JSON.stringify(checkpoint.retainedTail);
    expect(tail).toContain("[historical tool record] callId=c1");
    expect(tail).not.toContain("BATCH-RAW-BODY");
    expect(tail).toContain("streamed answer after the click");
  });

  it("splits a message-flow freeze at the frozen current turn and tells the truth in its notice", async () => {
    const { state, host } = fakeHost();
    state.live = windowOf([
      ["u1", user("prior question")],
      ["a1", assistantCalls([{ id: "c0", name: "Read" }], ["prior progress"])],
      ["c0", toolResult("c0", "Read", "prior raw body")],
      ["a2", assistantText("prior final answer")],
      ["u2", user("current question")],
      ["a3", assistantText("current progress note", "toolUse")],
      ["a4", assistantCalls([{ id: "c8", name: "Read" }])],
      ["c8", toolResult("c8", "Read", "current raw body")],
      ["a5", assistantCalls([{ id: "c9", name: "TaskWait" }])],
    ]);
    const lifecycle = new ContextCheckpointLifecycle(host);
    expect(await lifecycle.request("rebuild", "message_flow")).toBe(true);

    state.drain = windowOf([
      ["u1", user("prior question")],
      ["a1", assistantCalls([{ id: "c0", name: "Read" }], ["prior progress"])],
      ["row-r0", toolResult("c0", "Read", "prior raw body")],
      ["a2", assistantText("prior final answer")],
      ["u2", user("current question")],
      ["a3", assistantText("current progress note", "toolUse")],
      ["a4", assistantCalls([{ id: "c8", name: "Read" }])],
      ["row-r8", toolResult("c8", "Read", "current raw body")],
      ["a5", assistantCalls([{ id: "c9", name: "TaskWait" }])],
      ["row-r9", toolResult("c9", "TaskWait", "LATE-REPORT-BODY")],
      ["u3", user("steer arrived after the click")],
      ["a6", assistantText("answer to the steer")],
    ]);
    state.busy = false;
    const outcome = await lifecycle.drainIfPending();

    expect(outcome.kind).toBe("installed");
    const checkpoint = state.persisted[0]!;
    // Physical filing at the capture boundary (a6); the logical split
    // (prior selector / current task-flow / raw suffix) is proved by the
    // tail contents around the mixed notice.
    expect(checkpoint.throughMessageId).toBe("a6");
    const tail = JSON.stringify(checkpoint.retainedTail);
    // Ended prior turn: message-flow selector (final reply only).
    expect(tail).toContain("prior final answer");
    expect(tail).not.toContain("prior progress");
    expect(tail).not.toContain("prior raw body");
    // Click-current turn: task-flow prefix (progress + receipt, no raw body).
    expect(tail).toContain("current progress note");
    expect(tail).toContain("[historical tool record] callId=c8");
    expect(tail).not.toContain("current raw body");
    // Raw suffix inside the tail: the late TaskWait report, the steer,
    // and its answer — verbatim, behind the notice.
    expect(tail).toContain("LATE-REPORT-BODY");
    expect(tail).toContain("steer arrived after the click");
    expect(tail).toContain("answer to the steer");
    expect(tail.indexOf(MESSAGE_FLOW_MIXED_BOUNDARY_NOTICE)).toBeLessThan(
      tail.indexOf("LATE-REPORT-BODY"),
    );
    const details = checkpoint.details as { taskFlow: Record<string, number> };
    // Honest whole-source counters: 12 drain rows in, prefix users plus
    // the suffix steer kept, exactly one folded receipt (the prefix's).
    expect(details.taskFlow).toMatchObject({
      sourceMessages: 12,
      preservedUsers: 3,
      toolReceipts: 1,
    });
  });

  it("fails explicitly on an empty frozen prefix without creating or widening anything", async () => {
    const { state, host } = fakeHost();
    state.live = windowOf([
      ["a1", assistantCalls([{ id: "c1", name: "TaskWait" }])],
    ]);
    const lifecycle = new ContextCheckpointLifecycle(host);
    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);

    state.drain = windowOf([
      ["u0", user("question that arrived before the batch")],
      ["a1", assistantCalls([{ id: "c1", name: "TaskWait" }])],
      ["row-r1", toolResult("c1", "TaskWait", "report")],
    ]);
    state.busy = false;
    const outcome = await lifecycle.drainIfPending();

    expect(outcome).toMatchObject({ kind: "failed", reason: "frozen-boundary-invalid" });
    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
    expect(state.failures).toHaveLength(1);
    expect(state.failures[0]!.message).toContain("frozen");
    expect(lifecycle.queued).toBe(false);
  });

  it("fails explicitly when an intervening checkpoint changed the baseline under the freeze", async () => {
    const { state, host } = fakeHost();
    state.live = windowOf([
      ["u1", user("question")],
      ["a1", assistantText("answer")],
    ]);
    const lifecycle = new ContextCheckpointLifecycle(host);
    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);

    // An automatic checkpoint lands before the manual drain: the freeze was
    // phrased against no baseline, the drain against a new one.
    state.chain = [{
      id: "intervening-1",
      summary: "summary",
      throughMessageId: "u1",
      tokensBefore: 10,
      retainedTail: [],
      details: { strategy: "summary" },
      providerId: "local",
      modelId: "local-model",
      createdAt: "2026-07-28T00:00:00Z",
    } as unknown as ContextCompactionRecord];
    state.drain = windowOf([
      ["u1", user("question")],
      ["a1", assistantText("answer")],
      ["a2", assistantText("later answer")],
    ]);
    state.busy = false;
    const outcome = await lifecycle.drainIfPending();

    expect(outcome).toMatchObject({ kind: "failed", reason: "frozen-boundary-invalid" });
    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
    expect(lifecycle.queued).toBe(false);
  });

  it("freezes a second busy rebuild against the checkpoint the first frozen install filed", async () => {
    const { state, host } = fakeHost();
    const lifecycle = new ContextCheckpointLifecycle(host);

    // First busy click: completed Read batch freezes; the streamed answer
    // after it stays suffix at drain.
    state.live = windowOf([
      ["u1", user("question")],
      ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
      ["c1", toolResult("c1", "Read", "first body")],
    ]);
    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);
    state.drain = windowOf([
      ["u1", user("question")],
      ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
      ["row-r1", toolResult("c1", "Read", "first body")],
      ["a2", assistantText("answer one")],
    ]);
    state.busy = false;
    expect((await lifecycle.drainIfPending()).kind).toBe("installed");
    // First install files at its drain capture boundary (a2), suffix raw
    // inside its tail.
    expect(state.persisted[0]!.throughMessageId).toBe("a2");
    // The host's chain now holds the installed checkpoint, as the runtime's
    // chain does after persist.
    state.chain = [...state.persisted];

    // Second busy click in a later turn: the freeze phrases against the
    // same baseline (still no real compaction; a rebuild checkpoint never
    // becomes one), and the new completed batch in the open turn closes
    // the prefix over the whole raw window.
    state.live = windowOf([
      ["u1", user("question")],
      ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
      ["row-r1", toolResult("c1", "Read", "first body")],
      ["a2", assistantText("answer one")],
      ["u2", user("second question")],
      ["a3", assistantCalls([{ id: "c2", name: "Read" }])],
      ["c2", toolResult("c2", "Read", "second body")],
    ]);
    state.busy = true;
    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);
    expect(lifecycle.queuedFrozenBoundary).toMatchObject({
      throughKey: "toolResult:c2",
    });
    expect(lifecycle.queuedFrozenBoundary?.baselineCheckpointId).toBeUndefined();
    expect(lifecycle.queuedFrozenBoundary?.baselineThroughMessageId).toBeUndefined();

    state.drain = windowOf([
      ["u1", user("question")],
      ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
      ["row-r1", toolResult("c1", "Read", "first body")],
      ["a2", assistantText("answer one")],
      ["u2", user("second question")],
      ["a3", assistantCalls([{ id: "c2", name: "Read" }])],
      ["row-r2", toolResult("c2", "Read", "second body")],
      ["a4", assistantText("answer two streamed after the click")],
    ]);
    state.busy = false;
    const outcome = await lifecycle.drainIfPending();

    expect(outcome.kind).toBe("installed");
    expect(state.persisted).toHaveLength(2);
    const second = state.persisted[1]!;
    // Second install likewise files at its capture boundary (a4); its
    // reprojection of the whole window still folds the c2 batch, and the
    // post-click answer rides raw in the suffix.
    expect(second.throughMessageId).toBe("a4");
    const tail = JSON.stringify(second.retainedTail);
    expect(tail).toContain("answer one");
    expect(tail).toContain("[historical tool record] callId=c2");
    expect(tail).not.toContain("second body");
    expect(tail).toContain("answer two streamed after the click");
  });

  it("installs at the visible-only capture boundary past a completed tool-result tail", async () => {
    const { state, host } = fakeHost();
    // Click after a completed batch: the freeze closes over its result.
    state.live = windowOf([
      ["u1", user("question")],
      ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
      ["c1", toolResult("c1", "Read", "body")],
    ]);
    const lifecycle = new ContextCheckpointLifecycle(host);
    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);

    // The turn then streams and settles aborted: the drain capture closes
    // on that visible-only row, past the tool result whose live and
    // durable ids differ. The checkpoint files at the capture boundary
    // itself — the runtime splice finds it there by the replayable count
    // through it in both views — so the batch folds in the prefix and
    // the streamed text rides raw behind the notice, nothing refused.
    state.drain = windowOf([
      ["u1", user("question")],
      ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
      ["row-r1", toolResult("c1", "Read", "body")],
      ["a-stream", assistantText("STREAMED-VISIBLE-TEXT")],
    ]);
    state.visibleOnly = ["a-stream"];
    state.busy = false;
    const outcome = await lifecycle.drainIfPending();

    expect(outcome.kind).toBe("installed");
    expect(state.created).toHaveLength(1);
    expect(state.persisted).toHaveLength(1);
    const checkpoint = state.persisted[0]!;
    expect(checkpoint.throughMessageId).toBe("a-stream");
    const tail = JSON.stringify(checkpoint.retainedTail);
    expect(tail).toContain("[historical tool record] callId=c1");
    expect(tail.split("STREAMED-VISIBLE-TEXT").length - 1).toBe(1);
    expect(tail.indexOf("[runtime context notice]")).toBeLessThan(
      tail.indexOf("STREAMED-VISIBLE-TEXT"),
    );
    expect(lifecycle.queued).toBe(false);
  });

  it("mutates nothing when the frozen install fails to persist", async () => {
    for (const persistOutcome of ["failed", "oversized"] as const) {
      const { state, host } = fakeHost();
      state.persistOutcome = persistOutcome;
      state.live = windowOf([
        ["u1", user("question")],
        ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
        ["c1", toolResult("c1", "Read", "body")],
      ]);
      const lifecycle = new ContextCheckpointLifecycle(host);
      expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);
      state.drain = windowOf([
        ["u1", user("question")],
        ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
        ["row-r1", toolResult("c1", "Read", "body")],
        ["a2", assistantText("settled after the click")],
      ]);
      const liveBefore = JSON.stringify(state.live);
      const drainBefore = JSON.stringify(state.drain);
      state.busy = false;
      const outcome = await lifecycle.drainIfPending();

      expect(outcome).toMatchObject({
        kind: "failed",
        reason: persistOutcome === "oversized" ? "oversized" : "persist-failed",
      });
      // No checkpoint joined the chain and neither window moved: a refused
      // frozen install leaves the live context exactly as it was.
      expect(state.chain).toEqual([]);
      expect(JSON.stringify(state.live)).toBe(liveBefore);
      expect(JSON.stringify(state.drain)).toBe(drainBefore);
      expect(lifecycle.queued).toBe(false);
    }
  });
});

describe("prepareRebuild frozen suffix from the capture window", () => {
  it("folds the message-flow capture suffix into the tail under task_flow, with suffix provenance", () => {
    // Durable rows at drain: the streaming assistant settled aborted
    // after the click (the capture carries it normalized to plain
    // historical text), then a steer and its answer.
    const rows: Array<[string, AgentMessage]> = [
      ["u1", user("first question")],
      ["a1", assistantText("first answer")],
      ["u2", user("current question")],
      ["a-stream", assistantText("STREAMED-VISIBLE-TEXT")],
      ["u3", user("steer after the click")],
      ["a3", assistantText("steer answer")],
    ];
    const visibleOnly = new Set(["a-stream"]);
    const windowAfter: CheckpointTransactionView["windowAfter"] = (
      _entryId,
      mode,
    ) => {
      const kept = rows.filter(
        ([id]) => mode === "message_flow" || !visibleOnly.has(id),
      );
      return {
        found: true,
        messages: kept.map(([, m]) => m),
        ids: kept.map(([id]) => id),
        imageReferences: kept.map(() => undefined),
      };
    };
    // The click saw only up to u2: the stream was unsettled and absent.
    const frozen = freezeBusyRebuildBoundary({
      mode: "task_flow",
      window: windowOf([
        ["u1", user("first question")],
        ["a1", assistantText("first answer")],
        ["u2", user("current question")],
      ]),
    });
    const view: CheckpointTransactionView = {
      capture: {
        entries: [],
        messages: [],
        throughMessageId: "a3",
        source: {
          throughMessageId: "a3",
          prefixDigest: `sha256:${"a".repeat(64)}`,
          baseCheckpointId: null,
        },
        windowAfter: windowAfter as never,
      },
      chain: [],
      baseline: undefined,
      lifecycle: contextLifecycle([]),
      windowAfter,
      throughMessageId: "a3",
      readers: {
        checkpointContextMessages: () => [],
        tailTokens: (tail) => tail.length,
        beforeTokens: () => 0,
        normalizeToolCalls: (messages) => messages,
      },
    };

    const result = prepareRebuild(view, "task_flow", undefined, frozen);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const prepared = result.prepared;
    // Filed at the capture boundary, source-less here only because this
    // view carries no capture to stamp from.
    expect(prepared.throughMessageId).toBe("a3");
    // The frozen cut (u2) is the logical anchor; a3 stays the filing row.
    expect(prepared.logicalThroughMessageId).toBe("u2");
    const tail = JSON.stringify(prepared.preparation.retainedTail);
    expect(tail.split("STREAMED-VISIBLE-TEXT").length - 1).toBe(1);
    expect(tail.indexOf("[runtime context notice]")).toBeLessThan(
      tail.indexOf("STREAMED-VISIBLE-TEXT"),
    );
    expect(tail).toContain("steer after the click");
    expect(tail).toContain("steer answer");
    // Suffix users are claimed, in tail order after the prefix users —
    // the carried-steer dedupe depends on it.
    expect(prepared.renderedUserRowIds).toEqual(["u1", "u2", "u3"]);
    const stats = (prepared.details as { taskFlow: Record<string, number> }).taskFlow;
    expect(stats.sourceMessages).toBe(6);
    expect(stats.preservedUsers).toBe(3);
    expect(stats.preservedAssistants).toBe(3);
    expect(stats.toolReceipts).toBe(0);
  });
});

describe("prepareRebuild frozen filing and live overlay", () => {
  const imageUser = (data: string): AgentMessage =>
    ({
      role: "user",
      content: [{ type: "image", data, mimeType: "image/png" }],
      timestamp: at(0),
    }) as unknown as AgentMessage;
  const thinkingAssistant = (text: string, stopReason = "aborted"): AgentMessage =>
    ({
      role: "assistant",
      api: "openai-completions",
      provider: "local",
      model: "local-model",
      usage: {
        input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason,
      timestamp: at(0),
      content: [
        { type: "thinking", thinking: "SECRET-THINKING" },
        { type: "text", text },
      ],
    }) as unknown as AgentMessage;

  function makeView(options: {
    rows: Array<[string, AgentMessage]>;
    visibleOnly?: string[];
    through: string;
    liveRows?: Array<[string, AgentMessage]>;
    imageRefs?: Record<string, readonly string[]>;
  }): CheckpointTransactionView {
    const hidden = new Set(options.visibleOnly ?? []);
    const window = (
      rows: Array<[string, AgentMessage]>,
      mode?: string,
      refs?: Record<string, readonly string[]>,
    ) => ({
      found: true,
      messages: rows
        .filter(([id]) => mode === "message_flow" || !hidden.has(id))
        .map(([, m]) => m),
      ids: rows.filter(([id]) => mode === "message_flow" || !hidden.has(id)).map(([id]) => id),
      imageReferences: rows
        .filter(([id]) => mode === "message_flow" || !hidden.has(id))
        .map(([id]) => refs?.[id]),
    });
    const captureWindowAfter = ((entryId: string | undefined, mode?: string) =>
      window(options.rows, mode, options.imageRefs)) as unknown as CompactionCapture["windowAfter"];
    return {
      capture: {
        entries: [],
        messages: [],
        throughMessageId: options.through,
        source: {
          throughMessageId: options.through,
          prefixDigest: `sha256:${"a".repeat(64)}`,
          baseCheckpointId: null,
        },
        windowAfter: captureWindowAfter,
      },
      chain: [],
      baseline: undefined,
      lifecycle: contextLifecycle([]),
      windowAfter: captureWindowAfter as unknown as CheckpointTransactionView["windowAfter"],
      throughMessageId: options.through,
      ...(options.liveRows
        ? { liveWindow: window(options.liveRows, "message_flow") }
        : {}),
      readers: {
        checkpointContextMessages: () => [],
        tailTokens: (tail) => tail.length,
        beforeTokens: () => 0,
        normalizeToolCalls: (messages) => messages,
      },
    };
  }

  const freezeFrom = (
    rows: Array<[string, AgentMessage]>,
    mode: "task_flow" | "message_flow",
  ) => freezeBusyRebuildBoundary({ mode, window: windowOf(rows) });

  it("files at the visible-only capture boundary when the last replayable row is a tool result", () => {
    const rows: Array<[string, AgentMessage]> = [
      ["u1", user("question")],
      ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
      ["row-r1", toolResult("c1", "Read", "body")],
      ["a-stream", assistantText("STREAMED-VISIBLE-TEXT")],
    ];
    const frozen = freezeFrom(
      [
        ["u1", user("question")],
        ["a1", assistantCalls([{ id: "c1", name: "Read" }])],
        ["c1", toolResult("c1", "Read", "body")],
      ],
      "task_flow",
    );
    const view = makeView({ rows, visibleOnly: ["a-stream"], through: "a-stream" });

    const result = prepareRebuild(view, "task_flow", undefined, frozen);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Filed at the actual capture boundary (the visible-only row), not
    // refused and not fallen back to the tool-result row: the batch
    // folds in the frozen prefix, the streamed text rides in the suffix.
    expect(result.prepared.throughMessageId).toBe("a-stream");
    const tail = JSON.stringify(result.prepared.preparation.retainedTail);
    expect(tail).toContain("[historical tool record] callId=c1");
    expect(tail.split("STREAMED-VISIBLE-TEXT").length - 1).toBe(1);
    expect(tail.indexOf("[runtime context notice]")).toBeLessThan(
      tail.indexOf("STREAMED-VISIBLE-TEXT"),
    );
  });

  it.each(["task_flow", "message_flow"] as const)(
    "counts a visible-only prefix row as dropped in %s frozen stats, without double-counting message_flow",
    (mode) => {
    // Drain rows: an older aborted settle sits in the prefix before the
    // frozen cut, a completed batch closes the prefix, and the streaming
    // settle that aborted after the click rides in the raw suffix. The
    // source total is the whole message-flow window (9 rows); every row
    // must be accounted as projected/suffix-kept or dropped.
    const rows: Array<[string, AgentMessage]> = [
      ["u1", user("first question")],
      ["a-old-visible", assistantText("OLDER-ABORTED-TEXT")],
      ["a1", assistantText("first answer")],
      ["u2", user("current question")],
      ["a2", assistantCalls([{ id: "c1", name: "Read" }])],
      ["row-r1", toolResult("c1", "Read", "body")],
      ["a-stream", assistantText("STREAMED-VISIBLE-TEXT")],
      ["u3", user("steer after the click")],
      ["a3", assistantText("steer answer")],
    ];
    const visibleOnly = ["a-old-visible", "a-stream"];
    // At click time the suffix rows did not exist; in task_flow the older
    // visible-only row was not in the mode window either.
    const clickRows = rows.filter(
      ([id]) =>
        id !== "a-stream" &&
        id !== "u3" &&
        id !== "a3" &&
        (mode === "message_flow" || !visibleOnly.includes(id)),
    );
    const frozen = freezeFrom(clickRows, mode);
    const view = makeView({ rows, visibleOnly, through: "a3" });

    const result = prepareRebuild(view, mode, undefined, frozen);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const tail = JSON.stringify(result.prepared.preparation.retainedTail);
    expect(tail).not.toContain("OLDER-ABORTED-TEXT");
    expect(tail).toContain("[historical tool record] callId=c1");
    expect(tail.split("STREAMED-VISIBLE-TEXT").length - 1).toBe(1);
    expect(tail.indexOf("[runtime context notice]")).toBeLessThan(
      tail.indexOf("STREAMED-VISIBLE-TEXT"),
    );

    const stats = (result.prepared.details as { taskFlow: Record<string, number> }).taskFlow;
    // Honest accounting over the whole source: 9 rows = 7 retained
    // (4 projected prefix + 3 raw suffix) + 2 dropped (the folded tool
    // result and the visible-only prefix row). Under task_flow the older
    // aborted row never entered the mode window, so only the raw-prefix
    // delta can count it; under message_flow the projection already
    // counted it, so the delta must be zero there.
    expect(stats.sourceMessages).toBe(9);
    expect(stats.projectedMessages).toBe(7);
    expect(stats.droppedMessages).toBe(2);
    expect(stats.projectedMessages + stats.droppedMessages).toBe(stats.sourceMessages);
    expect(stats.preservedUsers).toBe(3);
    expect(stats.preservedAssistants).toBe(4);
    expect(stats.toolReceipts).toBe(1);
    },
  );

  it("refuses no-boundary when the capture holds no replayable row", () => {
    const rows: Array<[string, AgentMessage]> = [
      ["u1", user("question")],
      ["a1", assistantText("only a visible settle")],
    ];
    const frozen = freezeFrom(rows, "message_flow");
    const view = makeView({ rows, visibleOnly: ["u1", "a1"], through: "a1" });

    const result = prepareRebuild(view, "message_flow", undefined, frozen);

    expect(result).toMatchObject({ ok: false, reason: "no-boundary" });
  });

  const overlayRows: Array<[string, AgentMessage]> = [
    ["u1", user("first question")],
    ["a1", assistantText("first answer")],
    ["u2", user("current question")],
    ["a-stream", assistantText("STREAMED-VISIBLE-TEXT")],
    ["u3", user("see the @path/photo.png attachment")],
    ["a3", assistantText("nice photo")],
  ];
  const overlayLive: Array<[string, AgentMessage]> = [
    ["u1", user("first question")],
    ["a1", assistantText("first answer")],
    ["u2", user("current question")],
    ["a-stream", thinkingAssistant("STREAMED-VISIBLE-TEXT")],
    ["u3", imageUser("IMG-BYTES-42")],
    ["a3", assistantText("nice photo")],
  ];
  const photoRefs = { u3: ["/path/photo.png"] as readonly string[] };
  const overlayFrozen = () =>
    freezeFrom(
      [
        ["u1", user("first question")],
        ["a1", assistantText("first answer")],
        ["u2", user("current question")],
      ],
      "task_flow",
    );

  it("overlays live suffix copies so inline images and thinking survive", () => {
    const view = makeView({
      rows: overlayRows,
      visibleOnly: ["a-stream"],
      through: "a3",
      liveRows: overlayLive,
      imageRefs: photoRefs,
    });

    const result = prepareRebuild(view, "task_flow", undefined, overlayFrozen());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const tail = JSON.stringify(result.prepared.preparation.retainedTail);
    // The live image block and the live thinking block, not their
    // capture reconstructions.
    expect(tail).toContain("IMG-BYTES-42");
    expect(tail).toContain("SECRET-THINKING");
    expect(tail).toContain("STREAMED-VISIBLE-TEXT");
    expect(result.prepared.renderedUserRowIds).toContain("u3");
  });

  it("refuses when a suffix image has no live copy to overlay", () => {
    const view = makeView({
      rows: overlayRows,
      visibleOnly: ["a-stream"],
      through: "a3",
      imageRefs: photoRefs,
    });

    const result = prepareRebuild(view, "task_flow", undefined, overlayFrozen());

    expect(result).toMatchObject({ ok: false, reason: "provenance-mismatch" });
  });
});
