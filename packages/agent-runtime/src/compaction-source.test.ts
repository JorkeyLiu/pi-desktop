import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ContextCompactionRecord, UiMessage } from "@pi-desktop/shared";
import { describe, expect, it } from "vitest";
import { captureFromSnapshot } from "./compaction-source.js";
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
    deepSeekCompletionsReplay: false,
  }),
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
  it("keeps the rows recorded after the base checkpoint in the captured view", () => {
    const messages = [row(1), row(2), row(3), row(4)];
    const snapshot = durableTranscriptSnapshot({
      messages,
      compactions: [checkpoint("row-2")],
    });

    const captured = captureFromSnapshot(snapshot, readers, entryFor);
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

  it("prepares a summary from the rows after the base checkpoint", () => {
    const snapshot = durableTranscriptSnapshot({
      messages: [row(1), row(2), row(3), row(4)],
      compactions: [checkpoint("row-2")],
    });

    const captured = captureFromSnapshot(snapshot, readers, entryFor);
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

  it("still reports nothing to compact when the checkpoint is the last row", () => {
    const snapshot = durableTranscriptSnapshot({
      messages: [row(1), row(2)],
      compactions: [checkpoint("row-2")],
    });

    const captured = captureFromSnapshot(snapshot, readers, entryFor);
    expect(captured.ok).toBe(true);
    if (!captured.ok) return;

    const prepared = prepareCompaction(captured.capture.entries, settings);
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;
    expect(prepared.value).toBeUndefined();
  });
});
