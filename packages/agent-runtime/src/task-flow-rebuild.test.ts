/**
 * Terminal settlement of the manual checkpoint lifecycle.
 *
 * Every accepted operation emits `compaction_start` when it runs and exactly
 * one `compaction_end` after it: installed, failed, or cancelled. An
 * unexpected exception anywhere in the transaction — capture read, pure
 * preparation, or the durable commit — must still settle that pair exactly
 * once as a typed failure: the renderer clears its pending record only on
 * the end event, so a throw that escapes the transaction leaves the surface
 * waiting forever. A checkpoint the host already persisted is installed,
 * never reported failed after the fact, and a main-handoff install keeps its
 * soft contract: no manual events at all, typed outcome only.
 */
import { describe, expect, it } from "vitest";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextCompactionRecord } from "@pi-desktop/shared";
import type { CompactionCapture } from "./compaction-source.js";
import {
  ContextCheckpointLifecycle,
  type ContextCheckpointHost,
} from "./task-flow-rebuild.js";

const at = (second: number) => 1_700_000_000_000 + second * 1_000;

function user(text: string): AgentMessage {
  return { role: "user", content: [{ type: "text", text }], timestamp: at(0) } as AgentMessage;
}

function assistantText(text: string): AgentMessage {
  return {
    role: "assistant",
    api: "openai-completions",
    provider: "local",
    model: "local-model",
    usage: {
      input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp: at(0),
    content: [{ type: "text", text }],
  } as unknown as AgentMessage;
}

type Window = {
  found: boolean;
  messages: AgentMessage[];
  ids: string[];
  imageReferences: ReadonlyArray<readonly string[] | undefined>;
};

function windowOf(entries: Array<[string, AgentMessage]>): Window {
  return {
    found: true,
    messages: entries.map(([, message]) => message),
    ids: entries.map(([id]) => id),
    imageReferences: entries.map(() => undefined),
  };
}

const ROWS: Array<[string, AgentMessage]> = [
  ["u1", user("first question")],
  ["a1", assistantText("first answer")],
];

/** A lifecycle host with injectable post-start faults, mirroring the runtime's event shapes. */
function fakeHost() {
  const state = {
    busy: true,
    disposed: false,
    chain: [] as ContextCompactionRecord[],
    live: windowOf(ROWS),
    drain: windowOf(ROWS),
    events: [] as unknown[],
    failures: [] as Array<{ strategy: string; message: string; tokensBefore?: number }>,
    created: [] as ContextCompactionRecord[],
    persisted: [] as ContextCompactionRecord[],
    /** Faults injected at each transaction stage; `undefined` keeps the honest success path. */
    checkpointsError: undefined as unknown,
    captureError: undefined as unknown,
    tailTokensError: undefined as unknown,
    createError: undefined as unknown,
    persistError: undefined as unknown,
    onCapture: undefined as (() => void) | undefined,
  };
  const sliceAfter = (window: Window, entryId: string | undefined): Window => {
    const sliced = (from: number): Window => ({
      found: true,
      messages: [...window.messages.slice(from)],
      ids: [...(window.ids ?? []).slice(from)],
      imageReferences: window.messages.slice(from).map(() => undefined),
    });
    if (entryId === undefined) return sliced(0);
    const index = (window.ids ?? []).indexOf(entryId);
    return index < 0 ? { ...sliced(0), found: false } : sliced(index + 1);
  };
  const host: ContextCheckpointHost = {
    isDisposed: () => state.disposed,
    isBusy: () => state.busy,
    emit: (event) => state.events.push(event),
    // Production-faithful: runtime `emitFailure` -> `compaction_end ok:false`.
    emitFailure: (strategy, message, tokensBefore) => {
      state.failures.push({ strategy, message, tokensBefore });
      state.events.push({
        type: "compaction_end",
        reason: "manual",
        ok: false,
        strategy,
        ...(tokensBefore !== undefined ? { tokensBefore } : {}),
        willRetry: false,
        error: { code: "CONTEXT_COMPACTION_FAILED", message },
      });
    },
    checkpoints: () => {
      if (state.checkpointsError !== undefined) throw state.checkpointsError;
      return [...state.chain];
    },
    rawMessagesAfter: (entryId) => sliceAfter(state.live, entryId),
    checkpointContextMessages: () => [],
    throughEntryId: () => state.live.ids?.at(-1),
    tailTokens: (tail) => {
      if (state.tailTokensError !== undefined) throw state.tailTokensError;
      return tail.length * 100;
    },
    beforeTokens: () => 4242,
    candidateBudget: () => ({ tokens: 1, hardLimit: 10 }),
    normalizeToolCalls: (messages) => messages,
    capture: async () => {
      state.onCapture?.();
      if (state.captureError !== undefined) throw state.captureError;
      const capture: CompactionCapture = {
        entries: [],
        messages: [...state.drain.messages],
        throughMessageId: state.drain.ids?.at(-1) ?? "",
        windowAfter: (entryId) => sliceAfter(state.drain, entryId),
      };
      return { ok: true, capture };
    },
    createCheckpoint: (input) => {
      if (state.createError !== undefined) throw state.createError;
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
    // Mirrors the runtime persist step: the success end is emitted by the
    // persist itself, exactly once, before it reports "persisted".
    persistCheckpoint: async (checkpoint, strategy) => {
      if (state.persistError !== undefined) throw state.persistError;
      state.persisted.push(checkpoint);
      state.events.push({
        type: "compaction_end",
        reason: "manual",
        ok: true,
        strategy,
        tokensBefore: checkpoint.tokensBefore,
        willRetry: false,
      });
      return "persisted" as const;
    },
  };
  return { state, host };
}

type RecordedEvent = { type?: unknown; ok?: unknown; strategy?: unknown; error?: { code?: unknown; message?: unknown } };

const startsOf = (events: unknown[]): RecordedEvent[] =>
  (events as RecordedEvent[]).filter((event) => event.type === "compaction_start");
const endsOf = (events: unknown[]): RecordedEvent[] =>
  (events as RecordedEvent[]).filter((event) => event.type === "compaction_end");

/** Queue one busy rebuild, then run its drain; returns the fixtures for assertions. */
async function queuedRebuild(mode: "task_flow" | "message_flow") {
  const { state, host } = fakeHost();
  const lifecycle = new ContextCheckpointLifecycle(host);
  expect(await lifecycle.request("rebuild", mode)).toBe(true);
  expect(lifecycle.queued).toBe(true);
  state.busy = false;
  return { state, lifecycle };
}

describe("unexpected transaction failures still settle exactly once", () => {
  it.each(["task_flow", "message_flow"] as const)(
    "queued %s: a capture throw resolves a typed failure with one failure end",
    async (mode) => {
      const { state, lifecycle } = await queuedRebuild(mode);
      state.captureError = new Error("capture exploded");

      const outcome = await lifecycle.drainIfPending();

      // The thrown text never reaches the renderer-facing failure: the
      // operation's safe capture wording stands in for it.
      expect(outcome).toEqual({
        kind: "failed",
        reason: "capture-failed",
        message: "Context rebuild has no durable transcript boundary for the latest compaction",
      });
      expect(startsOf(state.events)).toHaveLength(1);
      expect(endsOf(state.events)).toHaveLength(1);
      expect(endsOf(state.events)[0]).toMatchObject({
        ok: false,
        strategy: "task_flow",
        error: {
          code: "CONTEXT_COMPACTION_FAILED",
          message: "Context rebuild has no durable transcript boundary for the latest compaction",
        },
      });
      expect(state.failures).toEqual([
        {
          strategy: "task_flow",
          message: "Context rebuild has no durable transcript boundary for the latest compaction",
          tokensBefore: undefined,
        },
      ]);
      expect(JSON.stringify(state.events)).not.toContain("capture exploded");
      expect(state.created).toEqual([]);
      expect(state.persisted).toEqual([]);
      expect(lifecycle.queued).toBe(false);
    },
  );

  it("queued rebuild: a view-resolution throw before capture is a capture failure", async () => {
    const { state, lifecycle } = await queuedRebuild("task_flow");
    state.checkpointsError = new Error("chain exploded");

    const outcome = await lifecycle.drainIfPending();

    expect(outcome).toEqual({
      kind: "failed",
      reason: "capture-failed",
      message: "Context rebuild has no durable transcript boundary for the latest compaction",
    });
    expect(startsOf(state.events)).toHaveLength(1);
    expect(endsOf(state.events)).toHaveLength(1);
    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
  });

  it("queued rebuild: a non-Error capture throw reports the operation's capture wording, not the throwable", async () => {
    const { state, lifecycle } = await queuedRebuild("task_flow");
    state.captureError = "raw host string that must not surface verbatim";

    const outcome = await lifecycle.drainIfPending();

    expect(outcome).toEqual({
      kind: "failed",
      reason: "capture-failed",
      message: "Context rebuild has no durable transcript boundary for the latest compaction",
    });
    expect(endsOf(state.events)).toHaveLength(1);
    expect(state.failures).toHaveLength(1);
    expect(state.failures[0]!.message).not.toContain("raw host string");
  });

  it.each(["task_flow", "message_flow"] as const)(
    "queued %s: a preparation throw resolves a typed failure with one failure end",
    async (mode) => {
      const { state, lifecycle } = await queuedRebuild(mode);
      state.tailTokensError = new Error("pricing exploded");

      const outcome = await lifecycle.drainIfPending();

      expect(outcome).toEqual({
        kind: "failed",
        reason: "unexpected-failure",
        message: "Context operation failed",
      });
      expect(startsOf(state.events)).toHaveLength(1);
      expect(endsOf(state.events)).toHaveLength(1);
      expect(endsOf(state.events)[0]).toMatchObject({
        ok: false,
        strategy: "task_flow",
        error: { code: "CONTEXT_COMPACTION_FAILED", message: "Context operation failed" },
      });
      expect(state.created).toEqual([]);
      expect(state.persisted).toEqual([]);
      expect(lifecycle.queued).toBe(false);
    },
  );

  it("queued rebuild: a checkpoint-creation throw is a persist failure with one failure end", async () => {
    const { state, lifecycle } = await queuedRebuild("task_flow");
    state.createError = new Error("create exploded");

    const outcome = await lifecycle.drainIfPending();

    expect(outcome).toEqual({
      kind: "failed",
      reason: "persist-failed",
      message: "Context operation could not be persisted",
    });
    expect(startsOf(state.events)).toHaveLength(1);
    expect(endsOf(state.events)).toHaveLength(1);
    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
  });

  it("queued rebuild: a persist throw is a persist failure with one failure end", async () => {
    const { state, lifecycle } = await queuedRebuild("task_flow");
    state.persistError = new Error("persist exploded");

    const outcome = await lifecycle.drainIfPending();

    expect(outcome).toEqual({
      kind: "failed",
      reason: "persist-failed",
      message: "Context operation could not be persisted",
    });
    expect(startsOf(state.events)).toHaveLength(1);
    expect(endsOf(state.events)).toHaveLength(1);
    expect(state.created).toHaveLength(1);
    expect(state.persisted).toEqual([]);
  });

  it("queued undo: a capture throw settles under the undo strategy", async () => {
    const { state, host } = fakeHost();
    const lifecycle = new ContextCheckpointLifecycle(host);
    expect(await lifecycle.request("undo")).toBe(true);
    expect(lifecycle.queued).toBe(true);
    state.busy = false;
    state.captureError = new Error("undo capture exploded");

    const outcome = await lifecycle.drainIfPending();

    expect(outcome).toEqual({
      kind: "failed",
      reason: "capture-failed",
      message: "Context undo has no durable transcript boundary for the latest compaction",
    });
    expect(startsOf(state.events)).toEqual([
      { type: "compaction_start", reason: "manual", strategy: "context_restore" },
    ]);
    expect(endsOf(state.events)).toHaveLength(1);
    expect(endsOf(state.events)[0]).toMatchObject({ ok: false, strategy: "context_restore" });
    expect(state.persisted).toEqual([]);
  });

  it("idle rebuild: a capture throw resolves the request as not installed, with one failure end", async () => {
    const { state, host } = fakeHost();
    state.busy = false;
    state.captureError = new Error("idle capture exploded");
    const lifecycle = new ContextCheckpointLifecycle(host);

    await expect(lifecycle.request("rebuild", "task_flow")).resolves.toBe(false);

    expect(startsOf(state.events)).toHaveLength(1);
    expect(endsOf(state.events)).toHaveLength(1);
    expect(endsOf(state.events)[0]).toMatchObject({
      ok: false,
      strategy: "task_flow",
      error: { code: "CONTEXT_COMPACTION_FAILED", message: "Context rebuild has no durable transcript boundary for the latest compaction" },
    });
    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
    expect(lifecycle.queued).toBe(false);
  });
});

describe("settlement guards around unexpected failures", () => {
  it("a cancel landing during capture still settles as cancelled, exactly once", async () => {
    const { state, host } = fakeHost();
    let lifecycle!: ContextCheckpointLifecycle;
    state.onCapture = () => lifecycle.cancel();
    lifecycle = new ContextCheckpointLifecycle(host);
    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);
    state.busy = false;

    const outcome = await lifecycle.drainIfPending();

    expect(outcome).toEqual({
      kind: "failed",
      reason: "cancelled",
      message: "Context rebuild was cancelled",
    });
    expect(startsOf(state.events)).toHaveLength(1);
    expect(endsOf(state.events)).toHaveLength(1);
    expect(endsOf(state.events)[0]).toMatchObject({
      ok: false,
      error: { code: "TURN_ABORTED" },
    });
    expect(state.failures).toEqual([]);
    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
  });

  it("a cancel landing during capture outranks a capture throw: cancelled, once, no failure text", async () => {
    const { state, host } = fakeHost();
    let lifecycle!: ContextCheckpointLifecycle;
    state.onCapture = () => {
      lifecycle.cancel();
      throw new Error("capture exploded after cancel");
    };
    lifecycle = new ContextCheckpointLifecycle(host);
    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);
    state.busy = false;

    const outcome = await lifecycle.drainIfPending();

    expect(outcome).toEqual({
      kind: "failed",
      reason: "cancelled",
      message: "Context rebuild was cancelled",
    });
    expect(startsOf(state.events)).toHaveLength(1);
    expect(endsOf(state.events)).toHaveLength(1);
    expect(endsOf(state.events)[0]).toMatchObject({
      ok: false,
      error: { code: "TURN_ABORTED" },
    });
    expect(state.failures).toEqual([]);
    expect(JSON.stringify(state.events)).not.toContain("capture exploded after cancel");
    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
  });

  it.each(["task_flow", "message_flow"] as const)(
    "queued %s success installs with the persist end only — no failure is reported",
    async (mode) => {
      const { state, lifecycle } = await queuedRebuild(mode);

      const outcome = await lifecycle.drainIfPending();

      expect(outcome.kind).toBe("installed");
      expect(startsOf(state.events)).toHaveLength(1);
      expect(endsOf(state.events)).toHaveLength(1);
      expect(endsOf(state.events)[0]).toMatchObject({ ok: true, strategy: "task_flow" });
      expect(state.failures).toEqual([]);
      expect(state.persisted).toHaveLength(1);
      expect(lifecycle.queued).toBe(false);
    },
  );

  it("a main-handoff install whose capture throws is a soft typed failure and emits nothing", async () => {
    const { state, host } = fakeHost();
    state.captureError = new Error("handoff capture exploded");
    const lifecycle = new ContextCheckpointLifecycle(host);

    const outcome = await lifecycle.installMainHandoff({
      generation: 1,
      injectionText: "authored injection",
    });

    expect(outcome).toEqual({
      kind: "failed",
      reason: "capture-failed",
      message: "Context operation has no durable transcript boundary for the latest compaction",
    });
    expect(state.events).toEqual([]);
    expect(state.failures).toEqual([]);
    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
  });
});
