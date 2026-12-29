import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import { join, resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  CompactionSource,
  ContextCompactionRecord,
  UiMessage,
} from "@pi-desktop/shared";
import { describe, expect, it } from "vitest";
import {
  captureFromSnapshot,
  isCompactionSourceSnapshot,
  readCompactionSourceSnapshot,
} from "./compaction-source.js";
import { durableTranscriptSnapshot } from "./compaction-source-test-fixture.js";
import { prepareCompaction } from "./pi-runtime-compaction-plan.js";
import type { CompactionEntry } from "./pi-runtime-types.js";
import type { TranscriptRowReaders } from "./session-transcript.js";

/**
 * A durable line whose checkpoint sits in the middle of the rows.
 *
 * The capture is the input a manual summary is phrased against, so the view it
 * produces has to be the same one the live transcript serves: the checkpoint at
 * its own boundary, followed by every row recorded after it. Filing it at the
 * read's boundary instead hides those rows, and the summary then refuses with
 * "No new context is available to compact" even though there is.
 */

const readers: TranscriptRowReaders = {
  systemRow: (row) =>
    ({ role: "system", content: row.content, timestamp: Date.parse(row.createdAt) }) as AgentMessage,
  userRow: (row, timestamp) => ({
    message: { role: "user", content: row.content, timestamp } as AgentMessage,
    imageReferences: [],
  }),
  toolRow: () => {
    throw new Error("this fixture has no tool rows");
  },
  assistantFrame: () => ({
    api: "openai-completions",
    providerFor: () => "test-provider",
    modelFor: () => "test-model",
    provider: "test-provider",
    model: "test-model",
  }),
};

/**
 * Readers that project attachments the way the runtime's restored user row
 * does: image bytes become image blocks, file attachments are named by
 * `@path`, and a row with neither text nor a block keeps its references as
 * text instead of becoming an empty user message.
 */
const imagingReaders: TranscriptRowReaders = {
  systemRow: readers.systemRow,
  toolRow: readers.toolRow,
  assistantFrame: readers.assistantFrame,
  userRow: (row, timestamp) => {
    const attachments = row.attachments ?? [];
    let text = row.content;
    for (const attachment of attachments) {
      if (attachment.kind !== "file") continue;
      const ref = `@${attachment.ref}`;
      if (!text.includes(ref) && !text.includes(attachment.ref)) {
        text = text ? `${text}\n${ref}` : ref;
      }
    }
    const images = attachments.filter(
      (attachment) => attachment.kind === "image" && attachment.data,
    );
    const imageReferences = attachments
      .filter((attachment) => attachment.kind === "image")
      .map((attachment) => `@${attachment.ref}`);
    if (!text.trim() && images.length === 0) {
      if (imageReferences.length === 0) return undefined;
      return {
        message: {
          role: "user",
          content: imageReferences.map((ref) => ({ type: "text", text: ref })),
          timestamp,
        } as AgentMessage,
        imageReferences,
      };
    }
    const content = [
      ...(text ? [{ type: "text", text }] : []),
      ...images.map((attachment) => ({
        type: "image" as const,
        data: attachment.data!,
        mimeType: attachment.mimeType ?? "image/png",
      })),
    ];
    return {
      message: {
        role: "user",
        content: images.length === 0 ? text : content,
        timestamp,
      } as AgentMessage,
      imageReferences,
    };
  },
};

function row(index: number): UiMessage {
  return {
    id: `row-${index}`,
    role: "user",
    content: `USER-TURN-${index}: durable row ${index}.`,
    createdAt: `2026-01-01T00:00:0${index}Z`,
    status: "complete",
  };
}

function checkpoint(throughMessageId: string): ContextCompactionRecord {
  return {
    id: "base-checkpoint",
    summary: "BASE-SUMMARY",
    throughMessageId,
    source: {
      throughMessageId,
      prefixDigest: `sha256:${"b".repeat(64)}`,
      baseCheckpointId: null,
    },
    tokensBefore: 10,
    retainedTail: [],
    details: { strategy: "summary", generation: 1 },
    providerId: "test-provider",
    modelId: "test-model",
    createdAt: "2026-01-01T00:00:02Z",
  };
}

function entryFor(record: ContextCompactionRecord, seq: number): CompactionEntry {
  return {
    type: "compaction",
    id: record.id,
    parentId: record.throughMessageId,
    seq,
    timestamp: Date.parse(record.createdAt),
    summary: record.summary,
    tokensBefore: record.tokensBefore,
    retainedTail: (record.retainedTail ?? []) as AgentMessage[],
    ...(record.details !== undefined ? { details: record.details } : {}),
  };
}

const settings = { enabled: true, reserveTokens: 0, keepRecentTokens: 1 };

describe("captureFromSnapshot", () => {
  it("keeps the rows recorded after the base checkpoint in the captured view", async () => {
    const messages = [row(1), row(2), row(3), row(4)];
    const snapshot = durableTranscriptSnapshot({
      messages,
      compactions: [checkpoint("row-2")],
    });

    const captured = await captureFromSnapshot(snapshot, readers, entryFor);
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;

    // The checkpoint is spliced where it was filed, not at the read boundary.
    expect(captured.capture.entries.map((entry) => entry.id)).toEqual([
      "row-1",
      "row-2",
      "base-checkpoint",
      "row-3",
      "row-4",
    ]);
    // The durable view still carries the rows after it, so they are eligible
    // input for the next summary.
    expect(JSON.stringify(captured.capture.messages)).toContain("USER-TURN-3");
    expect(JSON.stringify(captured.capture.messages)).toContain("USER-TURN-4");
  });

  it("prepares a summary from the rows after the base checkpoint", async () => {
    const snapshot = durableTranscriptSnapshot({
      messages: [row(1), row(2), row(3), row(4)],
      compactions: [checkpoint("row-2")],
    });

    const captured = await captureFromSnapshot(snapshot, readers, entryFor);
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;

    const prepared = prepareCompaction(captured.capture.entries, settings);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value).toBeDefined();
    // Only the history after the boundary is summarized: the base checkpoint
    // already covers what came before it.
    expect(JSON.stringify(prepared.value?.messagesToSummarize)).toContain("USER-TURN-3");
    expect(JSON.stringify(prepared.value?.messagesToSummarize)).not.toContain("USER-TURN-1");
    expect(JSON.stringify(prepared.value?.messagesToSummarize)).not.toContain("USER-TURN-2");
  });

  it("still reports nothing to compact when the checkpoint is the last row", async () => {
    const snapshot = durableTranscriptSnapshot({
      messages: [row(1), row(2)],
      compactions: [checkpoint("row-2")],
    });

    const captured = await captureFromSnapshot(snapshot, readers, entryFor);
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;

    const prepared = prepareCompaction(captured.capture.entries, settings);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value).toBeUndefined();
  });

  /**
   * Split-storage host read: `session.getCompactionSource` now returns the
   * parent-only line with a main-only (`sha256-main-v1:`) proof tied to the
   * last parent row, even when child rows physically follow it in the stored
   * transcript. The capture must accept the tagged digest verbatim (the only
   * check is `typeof string`), splice the base at its parent anchor, and
   * count the boundary over the parent rows — the same replayable count the
   * live transcript derives, because child rows never enter it
   * (`session-transcript.ts` restore skips `parentToolCallId` rows).
   */
  it("captures a parent-only main-only-tagged snapshot at the last parent row", async () => {
    const messages = [row(1), row(2), row(3), row(4)];
    const base = checkpoint("row-2");
    const snapshot = {
      messages,
      compactions: [base],
      source: {
        throughMessageId: "row-4",
        prefixDigest: `sha256-main-v1:${"a".repeat(64)}`,
        baseCheckpointId: base.id,
      },
    };

    const captured = await captureFromSnapshot(snapshot, readers, entryFor);
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;

    expect(captured.capture.throughMessageId).toBe("row-4");
    expect(captured.capture.source?.prefixDigest).toMatch(/^sha256-main-v1:/);
    expect(captured.capture.boundaryOrdinal).toBe(4);
    expect(captured.capture.entries.map((entry) => entry.id)).toEqual([
      "row-1",
      "row-2",
      "base-checkpoint",
      "row-3",
      "row-4",
    ]);
  });

  /**
   * A legacy base checkpoint anchored on a child row cannot be spliced into
   * the parent-only snapshot: the anchor row is absent by construction, and
   * its position among the parent rows cannot be derived from this read. This
   * is the pre-split behavior too (restore never recorded child rows, so the
   * splice already missed), and the live path keeps its own fallback of
   * replaying unspliced; the capture refuses rather than guessing a boundary.
   */
  it("refuses a legacy base anchored on a row absent from the parent-only snapshot", async () => {
    const snapshot = durableTranscriptSnapshot({
      messages: [row(1), row(2)],
      compactions: [checkpoint("child-row-9")],
    });
    // `durableTranscriptSnapshot` only names a base in force at an anchor it
    // holds; point the source at the child-anchored record explicitly, as a
    // host-validated legacy chain would present it.
    if (!snapshot.source) throw new Error("fixture must name a source");
    snapshot.source = { ...snapshot.source, baseCheckpointId: "base-checkpoint" };

    const captured = await captureFromSnapshot(snapshot, readers, entryFor);
    expect(captured.ok).toBe(false);
    if (captured.ok) return;
    expect(captured.message).toBe(
      "Compaction source has no entry at its durable transcript boundary",
    );
    expect(captured.recoverable).toBe(false);
  });

  const sourcedRecord = (
    id: string,
    throughMessageId: string,
    baseCheckpointId: string | null,
    mutate?: (record: ContextCompactionRecord) => void,
  ): ContextCompactionRecord => {
    const record: ContextCompactionRecord = {
      id,
      summary: `summary-${id}`,
      throughMessageId,
      source: {
        throughMessageId,
        prefixDigest: `sha256:${"c".repeat(64)}`,
        baseCheckpointId,
      },
      tokensBefore: 10,
      retainedTail: [],
      details: { strategy: "summary", generation: 1 },
      providerId: "test-provider",
      modelId: "test-model",
      createdAt: "2026-01-01T00:00:02Z",
    };
    mutate?.(record);
    return record;
  };

  it.each([
    ["a source-less record", () => sourcedRecord("c1", "row-2", null, (r) => { delete r.source; })],
    ["a dependent on a source-less predecessor", () => [
      sourcedRecord("c1", "row-2", null, (r) => { delete r.source; }),
      sourcedRecord("c2", "row-4", "c1"),
    ]],
    ["a source naming another boundary than its record", () =>
      sourcedRecord("c1", "row-2", null, (r) => { r.source = { ...r.source!, throughMessageId: "row-3" }; })],
    ["an unestablished digest tag", () =>
      sourcedRecord("c1", "row-2", null, (r) => { r.source = { ...r.source!, prefixDigest: "md5:abc" }; })],
    ["a first record based on a missing checkpoint", () => sourcedRecord("c1", "row-2", "c0")],
    ["a later record skipping its predecessor", () => [
      sourcedRecord("c1", "row-2", null),
      sourcedRecord("c2", "row-4", null),
    ]],
  ])("refuses a snapshot whose chain carries %s, without splicing a baseline", async (_label, make) => {
    const made = make();
    const compactions = Array.isArray(made) ? made : [made];
    const snapshot = durableTranscriptSnapshot({
      messages: [row(1), row(2), row(3), row(4)],
      compactions,
    });
    const captured = await captureFromSnapshot(snapshot, readers, entryFor);
    expect(captured.ok).toBe(false);
    if (!captured.ok) expect(captured.recoverable).toBe(false);
  });

  const anchorSnapshot = (anchorSource: CompactionSource | null | undefined) => ({
    messages: [row(1), row(2), row(3), row(4)],
    compactions: [] as ContextCompactionRecord[],
    source: {
      throughMessageId: "row-4",
      prefixDigest: `sha256:${"d".repeat(64)}`,
      baseCheckpointId: null,
    },
    anchorSource,
  });

  it("carries the anchor source from the same snapshot when the boundary is requested", async () => {
    const anchorSource = {
      throughMessageId: "row-2",
      prefixDigest: `sha256:${"e".repeat(64)}`,
      baseCheckpointId: null,
    };
    const captured = await captureFromSnapshot(anchorSnapshot(anchorSource), readers, entryFor, {
      throughMessageId: "row-2",
    });
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    expect(captured.capture.anchorSource).toEqual(anchorSource);
    // The anchor's own replayable ordinal rides the capture beside the
    // tail's: an anchored install falls back to it when the live
    // transcript names the boundary row differently, and the tail count
    // would splice the checkpoint past every row after the anchor.
    expect(captured.capture.anchorBoundaryOrdinal).toBe(2);
    expect(captured.capture.boundaryOrdinal).toBe(4);
    // The full tail capture is unchanged: same messages, same tail source.
    expect(captured.capture.throughMessageId).toBe("row-4");
    expect(captured.capture.source?.throughMessageId).toBe("row-4");
    expect(JSON.stringify(captured.capture.messages)).toContain("USER-TURN-4");
  });

  it.each([
    ["a null anchorSource", null],
    ["an absent anchorSource", undefined],
    ["an anchorSource naming another boundary", {
      throughMessageId: "row-3",
      prefixDigest: `sha256:${"e".repeat(64)}`,
      baseCheckpointId: null,
    }],
    ["an anchorSource based on a different checkpoint than the tail", {
      throughMessageId: "row-2",
      prefixDigest: `sha256:${"e".repeat(64)}`,
      baseCheckpointId: "someone-else",
    }],
  ])("refuses an anchored capture with %s instead of borrowing the tail proof", async (_label, anchorSource) => {
    const snapshot = anchorSnapshot(anchorSource);
    if (anchorSource === undefined) delete (snapshot as { anchorSource?: unknown }).anchorSource;
    const captured = await captureFromSnapshot(snapshot as never, readers, entryFor, {
      throughMessageId: "row-2",
    });
    expect(captured.ok).toBe(false);
  });

  it("refuses an anchored capture whose anchor row is absent from the captured line", async () => {
    const snapshot = anchorSnapshot({
      throughMessageId: "row-9",
      prefixDigest: `sha256:${"e".repeat(64)}`,
      baseCheckpointId: null,
    });
    const captured = await captureFromSnapshot(snapshot, readers, entryFor, {
      throughMessageId: "row-9",
    });
    expect(captured.ok).toBe(false);
    if (!captured.ok) expect(captured.recoverable).toBe(false);
  });

  it("refuses an anchor that sits before the tail base rather than inventing an earlier baseline", async () => {
    const base = sourcedRecord("c1", "row-2", null);
    const snapshot = {
      messages: [row(1), row(2), row(3), row(4)],
      compactions: [base],
      source: {
        throughMessageId: "row-4",
        prefixDigest: `sha256:${"d".repeat(64)}`,
        baseCheckpointId: "c1",
      },
      // In force at row-1 is nothing; the tail base is c1. The settled
      // contract requires one base for the snapshot, so this is refused.
      anchorSource: {
        throughMessageId: "row-1",
        prefixDigest: `sha256:${"e".repeat(64)}`,
        baseCheckpointId: null,
      },
    };
    const captured = await captureFromSnapshot(snapshot, readers, entryFor, {
      throughMessageId: "row-1",
    });
    expect(captured.ok).toBe(false);
  });

  it("counts a no-restore anchor boundary in restored order after a reordered system row", async () => {
    const systemRow: UiMessage = {
      id: "sys-1",
      role: "system",
      content: "",
      createdAt: "2026-01-01T00:00:00Z",
      status: "complete",
      modelSystem: {
        version: 1,
        messageJson: JSON.stringify({
          role: "system",
          content: "",
          sections: { runtime: "R" },
          timestamp: 1,
        }),
        beforeMessageId: "row-2",
      },
    };
    const failed: UiMessage = {
      id: "fail-1",
      role: "assistant",
      content: "  ",
      createdAt: "2026-01-01T00:00:03Z",
      status: "aborted",
    };
    // Snapshot order puts the system row after the failed boundary row;
    // restore reorders it before row-2. Counting replayable rows in
    // snapshot order through fail-1 would miss it (2); the restored
    // transcript holds it before the boundary (3).
    const messages = [row(1), row(2), failed, systemRow, row(3)];
    const snapshot = {
      messages,
      compactions: [] as ContextCompactionRecord[],
      source: {
        throughMessageId: "fail-1",
        prefixDigest: `sha256:${"d".repeat(64)}`,
        baseCheckpointId: null,
      },
      anchorSource: {
        throughMessageId: "fail-1",
        prefixDigest: `sha256:${"e".repeat(64)}`,
        baseCheckpointId: null,
      },
    };
    const captured = await captureFromSnapshot(snapshot, readers, entryFor, {
      throughMessageId: "fail-1",
    });
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    expect(captured.capture.entries.map((entry) => entry.id)).toEqual([
      "row-1",
      "sys-1",
      "row-2",
      "row-3",
    ]);
    expect(captured.capture.anchorBoundaryOrdinal).toBe(3);
    expect(captured.capture.boundaryOrdinal).toBe(3);
  });

  it("counts a synthetic carrier before a no-restore boundary row", async () => {
    const toolReaders: TranscriptRowReaders = {
      ...readers,
      toolRow: (row, timestamp) =>
        ({
          role: "toolResult",
          toolCallId: row.toolCallId ?? "",
          toolName: row.toolName ?? "",
          content: [{ type: "text", text: row.content }],
          isError: false,
          timestamp,
        }) satisfies AgentMessage as Extract<AgentMessage, { role: "toolResult" }>,
    };
    const toolRow: UiMessage = {
      id: "tool-1",
      role: "tool",
      content: "result",
      createdAt: "2026-01-01T00:00:01Z",
      status: "complete",
      toolCallId: "call-1",
      toolName: "Bash",
    };
    const failed: UiMessage = {
      id: "fail-1",
      role: "assistant",
      content: "  ",
      createdAt: "2026-01-01T00:00:02Z",
      status: "aborted",
    };
    const messages = [toolRow, failed, row(2)];
    const snapshot = {
      messages,
      compactions: [] as ContextCompactionRecord[],
      source: {
        throughMessageId: "fail-1",
        prefixDigest: `sha256:${"d".repeat(64)}`,
        baseCheckpointId: null,
      },
      anchorSource: {
        throughMessageId: "fail-1",
        prefixDigest: `sha256:${"e".repeat(64)}`,
        baseCheckpointId: null,
      },
    };
    const captured = await captureFromSnapshot(snapshot, toolReaders, entryFor, {
      throughMessageId: "fail-1",
    });
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;
    // The lost assistant becomes a synthetic carrier entry before tool-1.
    expect(captured.capture.entries.map((entry) => entry.id)).toEqual([
      "tool-1:carrier",
      "tool-1",
      "row-2",
    ]);
    expect(captured.capture.anchorBoundaryOrdinal).toBe(2);
    expect(captured.capture.boundaryOrdinal).toBe(2);
  });

  it("refuses a no-restore boundary before any replayable row instead of counting zero", async () => {
    const failed: UiMessage = {
      id: "fail-1",
      role: "assistant",
      content: " ",
      createdAt: "2026-01-01T00:00:00Z",
      status: "error",
      isError: true,
    };
    const snapshot = {
      messages: [failed, row(1)],
      compactions: [] as ContextCompactionRecord[],
      source: {
        throughMessageId: "fail-1",
        prefixDigest: `sha256:${"d".repeat(64)}`,
        baseCheckpointId: null,
      },
    };
    const captured = await captureFromSnapshot(snapshot, readers, entryFor);
    expect(captured.ok).toBe(false);
    if (!captured.ok) expect(captured.recoverable).toBe(false);
  });

  it("forwards throughMessageId only when an anchor boundary is requested", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const host = {
      call: async (_method: string, params: Record<string, unknown>) => {
        calls.push(params);
        return anchorSnapshot(null);
      },
    };
    await readCompactionSourceSnapshot(host, "s1");
    await readCompactionSourceSnapshot(host, "s1", "row-2");
    expect(calls).toEqual([
      { sessionId: "s1" },
      { sessionId: "s1", throughMessageId: "row-2" },
    ]);
  });

  it("reads an anchorSource only in its established shape", () => {
    const tail = {
      throughMessageId: "row-4",
      prefixDigest: `sha256:${"d".repeat(64)}`,
      baseCheckpointId: null,
    };
    expect(isCompactionSourceSnapshot({ messages: [row(1)], compactions: [], source: tail, anchorSource: null })).toBe(true);
    expect(isCompactionSourceSnapshot({ messages: [row(1)], compactions: [], source: tail })).toBe(true);
    expect(isCompactionSourceSnapshot({
      messages: [row(1)], compactions: [], source: tail,
      anchorSource: { throughMessageId: "row-1", prefixDigest: "", baseCheckpointId: null },
    })).toBe(false);
  });
});

async function withTempDir(run: (path: string) => Promise<void>): Promise<void> {
  const path = await mkdtemp(join(os.tmpdir(), "test-compaction-source-"));
  try {
    await run(path);
  } finally {
    await rm(path, { recursive: true, force: true });
  }
}

type AttachmentScenario = {
  scratchDir: string;
  projectPath: string;
  pastedPath: string;
  imagePath: string;
  filePath: string;
};

async function attachmentScenario(root: string): Promise<AttachmentScenario> {
  const scratchDir = join(root, "scratch", "session-1");
  const projectPath = join(root, "project");
  const pastedRoot = join(scratchDir, "pasted", "text");
  await mkdir(pastedRoot, { recursive: true });
  await mkdir(projectPath, { recursive: true });
  const pastedPath = join(pastedRoot, "pasted-text-abc.txt");
  const imagePath = resolve(projectPath, "shot.png");
  const filePath = resolve(projectPath, "notes.md");
  await writeFile(pastedPath, "PASTE-BODY-XYZ");
  await writeFile(imagePath, "fake-png-bytes");
  await writeFile(filePath, "FILE-BODY-SECRET");
  return { scratchDir, projectPath, pastedPath, imagePath, filePath };
}

function attachmentRows(scenario: AttachmentScenario): UiMessage[] {
  return [
    {
      id: "row-paste",
      role: "user",
      content: `summarize @${scenario.pastedPath} please`,
      createdAt: "2026-01-01T00:00:00Z",
      status: "complete",
    },
    {
      id: "row-image",
      role: "user",
      content: "",
      createdAt: "2026-01-01T00:00:01Z",
      status: "complete",
      attachments: [
        { name: "shot.png", ref: scenario.imagePath, kind: "image", mimeType: "image/png", size: 14 },
      ],
    },
    {
      id: "row-file",
      role: "user",
      content: "",
      createdAt: "2026-01-01T00:00:02Z",
      status: "complete",
      attachments: [
        { name: "notes.md", ref: scenario.filePath, kind: "file", mimeType: "text/markdown", size: 16 },
      ],
    },
  ] as UiMessage[];
}

function imageBlocksOf(value: unknown): Array<{ data?: string }> {
  const found: Array<{ data?: string }> = [];
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!node || typeof node !== "object") return;
    const record = node as { type?: unknown; data?: string };
    if (record.type === "image") found.push(record);
    Object.values(record).forEach(visit);
  };
  visit(value);
  return found;
}

describe("captureFromSnapshot attachment materialization by consumer", () => {
  it("materializes paste text and image bytes for the summary consumer", async () => {
    await withTempDir(async (root) => {
      const scenario = await attachmentScenario(root);
      const snapshot = durableTranscriptSnapshot({ messages: attachmentRows(scenario), compactions: [] });
      const captured = await captureFromSnapshot(snapshot, imagingReaders, entryFor, {
        consumer: "summary",
        attachmentContext: { scratchDir: scenario.scratchDir, projectPath: scenario.projectPath },
      });
      expect(captured.ok).toBe(true);
      if (!captured.ok) return;
      const json = JSON.stringify(captured.capture.messages);
      expect(json).toContain("PASTE-BODY-XYZ");
      expect(json).not.toContain(`@${scenario.pastedPath}`);
      const blocks = imageBlocksOf(captured.capture.messages);
      expect(blocks).toHaveLength(1);
      expect(blocks[0]?.data).toBe(Buffer.from("fake-png-bytes").toString("base64"));
      // File attachments stay a path reference; their body is never inlined.
      expect(json).toContain("notes.md");
      expect(json).not.toContain("FILE-BODY-SECRET");
      // The durable snapshot itself is unchanged by materialization.
      expect(captured.capture.snapshot?.messages[0]?.content).toContain(`@${scenario.pastedPath}`);
    });
  });

  it("keeps the compact form for the rebuild consumer", async () => {
    await withTempDir(async (root) => {
      const scenario = await attachmentScenario(root);
      const snapshot = durableTranscriptSnapshot({ messages: attachmentRows(scenario), compactions: [] });
      const captured = await captureFromSnapshot(snapshot, imagingReaders, entryFor, {
        consumer: "rebuild",
        attachmentContext: { scratchDir: scenario.scratchDir, projectPath: scenario.projectPath },
      });
      expect(captured.ok).toBe(true);
      if (!captured.ok) return;
      const json = JSON.stringify(captured.capture.messages);
      expect(json).toContain(`@${scenario.pastedPath}`);
      expect(json).not.toContain("PASTE-BODY-XYZ");
      expect(imageBlocksOf(captured.capture.messages)).toHaveLength(0);
      expect(json).toContain("notes.md");
      expect(json).not.toContain("FILE-BODY-SECRET");
      // No empty user message may appear (B-1 source closure).
      for (const message of captured.capture.messages) {
        if (message.role !== "user") continue;
        const content = (message as { content?: unknown }).content;
        const blank = typeof content === "string" ? !content.trim() : !(content as unknown[])?.length;
        expect(blank).toBe(false);
      }
    });
  });

  it("applies the aggregate image budget newest-first for the summary consumer", async () => {
    await withTempDir(async (root) => {
      const projectPath = join(root, "project");
      await mkdir(projectPath, { recursive: true });
      const rows: UiMessage[] = [];
      for (let i = 1; i <= 3; i++) {
        const imagePath = resolve(projectPath, `shot-${i}.png`);
        await writeFile(imagePath, "x".repeat(100));
        rows.push({
          id: `row-image-${i}`,
          role: "user",
          content: "",
          createdAt: `2026-01-01T00:00:0${i}Z`,
          status: "complete",
          attachments: [{ name: `shot-${i}.png`, ref: imagePath, kind: "image", mimeType: "image/png", size: 100 }],
        } as UiMessage);
      }
      const snapshot = durableTranscriptSnapshot({ messages: rows, compactions: [] });
      const captured = await captureFromSnapshot(snapshot, imagingReaders, entryFor, {
        consumer: "summary",
        attachmentContext: { projectPath, maxInlinedImageBytes: 250 },
      });
      expect(captured.ok).toBe(true);
      if (!captured.ok) return;
      const blocks = imageBlocksOf(captured.capture.messages);
      expect(blocks.map((block) => block.data)).toEqual([
        Buffer.from("x".repeat(100)).toString("base64"),
        Buffer.from("x".repeat(100)).toString("base64"),
      ]);
      const json = JSON.stringify(captured.capture.messages);
      expect(json).toContain("shot-1.png");
    });
  });

  it("degrades to the compact form without a scratch directory (remote)", async () => {
    await withTempDir(async (root) => {
      const scenario = await attachmentScenario(root);
      const snapshot = durableTranscriptSnapshot({ messages: attachmentRows(scenario), compactions: [] });
      const captured = await captureFromSnapshot(snapshot, imagingReaders, entryFor, {
        consumer: "summary",
        attachmentContext: {},
      });
      expect(captured.ok).toBe(true);
      if (!captured.ok) return;
      const json = JSON.stringify(captured.capture.messages);
      expect(json).toContain(`@${scenario.pastedPath}`);
      expect(json).not.toContain("PASTE-BODY-XYZ");
      expect(imageBlocksOf(captured.capture.messages)).toHaveLength(0);
    });
  });
});
