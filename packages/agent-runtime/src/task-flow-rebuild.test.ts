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
    /** A fully formed capture the fake serves verbatim instead of its default drain capture. */
    captureOverride: undefined as CompactionCapture | undefined,
    captureRequests: [] as Array<string | undefined>,
    createdInputs: [] as Array<{ source?: unknown; base?: unknown; throughMessageId: string }>,
    persistCaptures: [] as Array<CompactionCapture | undefined>,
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
    capture: async (throughMessageId?: string) => {
      state.captureRequests.push(throughMessageId);
      state.onCapture?.();
      if (state.captureError !== undefined) throw state.captureError;
      if (state.captureOverride) return { ok: true, capture: state.captureOverride };
      const capture: CompactionCapture = {
        entries: [],
        messages: [...state.drain.messages],
        throughMessageId: state.drain.ids?.at(-1) ?? "",
        source: {
          throughMessageId: state.drain.ids?.at(-1) ?? "",
          prefixDigest: `sha256:${"c".repeat(64)}`,
          baseCheckpointId: null,
        },
        windowAfter: (entryId) => sliceAfter(state.drain, entryId),
      };
      return { ok: true, capture };
    },
    createCheckpoint: (input) => {
      if (state.createError !== undefined) throw state.createError;
      state.createdInputs.push({
        source: input.source,
        base: input.base,
        throughMessageId: input.throughMessageId,
      });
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
    persistCheckpoint: async (checkpoint, strategy, capture) => {
      if (state.persistError !== undefined) throw state.persistError;
      state.persistCaptures.push(capture);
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

describe("idle rebuilds are phrased against the durable capture, never a live fallback", () => {
  const durableRow = (id: string, text: string) =>
    ({
      id,
      role: "user",
      content: text,
      createdAt: "2026-07-28T00:00:00Z",
      status: "complete",
    }) as unknown as CompactionCapture["snapshot"] extends { messages: (infer M)[] } | undefined ? M : never;

  const record = (
    id: string,
    throughMessageId: string,
    details: Record<string, unknown>,
  ): ContextCompactionRecord =>
    ({
      id,
      summary: `summary-${id}`,
      throughMessageId,
      tokensBefore: 10,
      retainedTail: [],
      details,
      providerId: "local",
      modelId: "local-model",
      createdAt: "2026-07-28T00:00:00Z",
    }) as unknown as ContextCompactionRecord;

  /** A hand-built capture over `rows`, mirroring captureFromSnapshot's shape. */
  function captureOver(
    rows: Array<[string, AgentMessage]>,
    input: {
      throughMessageId: string;
      source?: CompactionCapture["source"];
      anchorSource?: CompactionCapture["anchorSource"];
      base?: ContextCompactionRecord;
      compactions?: ContextCompactionRecord[];
    },
  ): CompactionCapture {
    const baseWindow = windowOf(rows);
    const slice = (entryId: string | undefined): Window => {
      if (entryId === undefined) return baseWindow;
      const index = (baseWindow.ids ?? []).indexOf(entryId);
      return index < 0
        ? { found: false, messages: [], ids: [], imageReferences: [] }
        : {
            found: true,
            messages: baseWindow.messages.slice(index + 1),
            ids: (baseWindow.ids ?? []).slice(index + 1),
            imageReferences: baseWindow.messages.slice(index + 1).map(() => undefined),
          };
    };
    return {
      snapshot: {
        messages: rows.map(([id]) => durableRow(id, id)),
        compactions: input.compactions ?? [],
        source: input.source ?? null,
      },
      entries: [],
      messages: baseWindow.messages,
      throughMessageId: input.throughMessageId,
      ...(input.source ? { source: input.source } : {}),
      ...(input.anchorSource !== undefined ? { anchorSource: input.anchorSource } : {}),
      ...(input.base ? { base: input.base } : {}),
      boundaryOrdinal: rows.findIndex(([id]) => id === input.throughMessageId) + 1,
      windowAfter: (entryId) => slice(entryId),
    };
  }

  const alignedSource = {
    throughMessageId: "a1",
    prefixDigest: "sha256:aligned",
    baseCheckpointId: null,
  };

  it("phrases an idle rebuild against the capture rows, not the live ones", async () => {
    const { state, host } = fakeHost();
    state.busy = false;
    // Same ids, different durable text: the installed tail must carry the
    // captured rows the source proof vouches for, never the live copies.
    const durableRows: Array<[string, AgentMessage]> = [
      ["u1", user("DURABLE first question")],
      ["a1", assistantText("DURABLE first answer")],
    ];
    const capture = captureOver(durableRows, {
      throughMessageId: "a1",
      source: alignedSource,
      compactions: [],
    });
    state.captureOverride = capture;
    const lifecycle = new ContextCheckpointLifecycle(host);

    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);

    expect(state.createdInputs[0]).toMatchObject({
      throughMessageId: "a1",
      source: alignedSource,
    });
    expect(JSON.stringify(state.created[0]?.retainedTail)).toContain("DURABLE first question");
    expect(JSON.stringify(state.created[0]?.retainedTail)).not.toContain('"first question"');
    expect(state.persistCaptures).toEqual([capture]);
    expect(state.captureRequests).toEqual([undefined]);
  });

  it("stamps when the in-force base is a prior rebuild, not the live compaction baseline", async () => {
    const { state, host } = fakeHost();
    state.busy = false;
    const baseline = record("s1", "u0", { strategy: "summary", generation: 1, source: { throughMessageId: "u0", prefixDigest: "sha256:s1", baseCheckpointId: null } });
    const priorRebuild = record("r1", "u1", {
      strategy: "task_flow",
      generation: 2,
      rebuildMode: "hybrid",
      source: { throughMessageId: "u1", prefixDigest: "sha256:r1", baseCheckpointId: "s1" },
    });
    state.chain = [baseline, priorRebuild];
    const rows: Array<[string, AgentMessage]> = [
      ["u0", user("before compaction")],
      ["u1", user("first question")],
      ["a1", assistantText("first answer")],
    ];
    state.live = windowOf(rows);
    const capture = captureOver(rows, {
      throughMessageId: "a1",
      source: { ...alignedSource, baseCheckpointId: "r1" },
      base: priorRebuild,
      compactions: [baseline, priorRebuild],
    });
    state.captureOverride = capture;
    const lifecycle = new ContextCheckpointLifecycle(host);

    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);

    expect(state.createdInputs[0]?.source).toEqual({
      ...alignedSource,
      baseCheckpointId: "r1",
    });
    expect((state.createdInputs[0]?.base as ContextCompactionRecord | undefined)?.id).toBe("r1");
    expect(state.persistCaptures).toEqual([capture]);
  });

  it("files at the capture boundary when a row lands on the live line during the capture", async () => {
    const { state, host } = fakeHost();
    state.busy = false;
    const capture = captureOver(ROWS, {
      throughMessageId: "a1",
      source: alignedSource,
      compactions: [],
    });
    state.captureOverride = capture;
    state.onCapture = () => {
      state.live = windowOf([...ROWS, ["z9", user("arrived during capture")]]);
    };
    const lifecycle = new ContextCheckpointLifecycle(host);

    expect(await lifecycle.request("rebuild", "task_flow")).toBe(true);

    expect(state.createdInputs[0]).toMatchObject({
      throughMessageId: "a1",
      source: alignedSource,
    });
    expect(state.persistCaptures).toEqual([capture]);
  });

  it("refuses an idle rebuild when the capture fails instead of downgrading to the live line", async () => {
    const { state, host } = fakeHost();
    state.busy = false;
    state.captureError = new Error("durable read down");
    const lifecycle = new ContextCheckpointLifecycle(host);

    expect(await lifecycle.request("rebuild", "task_flow")).toBe(false);

    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
    expect(state.failures).toHaveLength(1);
    expect(state.failures[0]?.message).toContain("no durable transcript boundary");
  });

  it.each([
    ["the capture source names another boundary than the capture", { ...alignedSource, throughMessageId: "u1" }],
    ["the capture carries no source proof", undefined],
  ])("refuses an idle rebuild when %s rather than stamping live rows", async (_label, source) => {
    const { state, host } = fakeHost();
    state.busy = false;
    state.captureOverride = captureOver(ROWS, {
      throughMessageId: "a1",
      source,
      compactions: [],
    });
    const lifecycle = new ContextCheckpointLifecycle(host);

    expect(await lifecycle.request("rebuild", "task_flow")).toBe(false);

    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
  });

  it("files an anchored idle rebuild with the anchorSource from the same snapshot", async () => {
    const { state, host } = fakeHost();
    state.busy = false;
    const anchorSource = {
      throughMessageId: "u1",
      prefixDigest: "sha256:anchor-u1",
      baseCheckpointId: null,
    };
    const capture = captureOver(ROWS, {
      throughMessageId: "a1",
      source: alignedSource,
      anchorSource,
      compactions: [],
    });
    state.captureOverride = capture;
    const lifecycle = new ContextCheckpointLifecycle(host);

    expect(await lifecycle.request("rebuild", "task_flow", "u1")).toBe(true);

    // The anchor boundary was requested from the one snapshot read.
    expect(state.captureRequests).toEqual(["u1"]);
    expect(state.createdInputs[0]).toMatchObject({
      throughMessageId: "u1",
      source: anchorSource,
    });
    expect(state.persistCaptures).toEqual([capture]);
    // Anchor-after rows are never in the installed tail: the anchorSource
    // proof covers only the prefix through u1, and the retained tail is
    // the projection of that prefix alone.
    const tailJson = JSON.stringify(state.created[0]?.retainedTail);
    expect(tailJson).toContain("first question");
    expect(tailJson).not.toContain("first answer");
  });

  it.each([
    ["no anchorSource (older host)", undefined],
    ["a null anchorSource", null],
  ])("refuses an anchored idle rebuild with %s instead of borrowing the tail proof", async (_label, anchorSource) => {
    const { state, host } = fakeHost();
    state.busy = false;
    state.captureOverride = captureOver(ROWS, {
      throughMessageId: "a1",
      source: alignedSource,
      anchorSource: anchorSource as never,
      compactions: [],
    });
    const lifecycle = new ContextCheckpointLifecycle(host);

    expect(await lifecycle.request("rebuild", "task_flow", "u1")).toBe(false);

    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
  });

  it("files an idle undo with the capture tail source", async () => {
    const { state, host } = fakeHost();
    state.busy = false;
    const baseline = record("s1", "u0", { strategy: "summary", generation: 1, source: { throughMessageId: "u0", prefixDigest: "sha256:s1", baseCheckpointId: null } });
    const priorRebuild = record("r1", "u1", {
      strategy: "task_flow",
      generation: 2,
      rebuildMode: "hybrid",
      source: { throughMessageId: "u1", prefixDigest: "sha256:r1", baseCheckpointId: "s1" },
    });
    state.chain = [baseline, priorRebuild];
    const rows: Array<[string, AgentMessage]> = [
      ["u0", user("before compaction")],
      ["u1", user("first question")],
      ["a1", assistantText("first answer")],
    ];
    state.live = windowOf(rows);
    const source = { ...alignedSource, baseCheckpointId: "r1" };
    const capture = captureOver(rows, {
      throughMessageId: "a1",
      source,
      base: priorRebuild,
      compactions: [baseline, priorRebuild],
    });
    state.captureOverride = capture;
    const lifecycle = new ContextCheckpointLifecycle(host);

    expect(await lifecycle.request("undo")).toBe(true);

    expect(state.captureRequests).toEqual([undefined]);
    expect(state.createdInputs[0]).toMatchObject({ throughMessageId: "a1", source });
    expect(state.persistCaptures).toEqual([capture]);
  });

  it("refuses an idle undo whose capture carries no source instead of filing source-less", async () => {
    const { state, host } = fakeHost();
    state.busy = false;
    const baseline = record("s1", "u0", { strategy: "summary", generation: 1, source: { throughMessageId: "u0", prefixDigest: "sha256:s1", baseCheckpointId: null } });
    const priorRebuild = record("r1", "u1", {
      strategy: "task_flow",
      generation: 2,
      rebuildMode: "hybrid",
      source: { throughMessageId: "u1", prefixDigest: "sha256:r1", baseCheckpointId: "s1" },
    });
    state.chain = [baseline, priorRebuild];
    const rows: Array<[string, AgentMessage]> = [
      ["u0", user("before compaction")],
      ["u1", user("first question")],
      ["a1", assistantText("first answer")],
    ];
    state.live = windowOf(rows);
    state.captureOverride = captureOver(rows, {
      throughMessageId: "a1",
      base: priorRebuild,
      compactions: [baseline, priorRebuild],
    });
    const lifecycle = new ContextCheckpointLifecycle(host);

    expect(await lifecycle.request("undo")).toBe(false);

    expect(state.created).toEqual([]);
    expect(state.persisted).toEqual([]);
  });
});
