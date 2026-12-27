/**
 * Lazy full-history fetch for projected cold seeds.
 *
 * A runtime-projection cold start strips delegate child tool bodies behind
 * `childPayloadSummary` shells. Everything that reads only preserved facts
 * (parent context, recovered reports, read statistics) works from the
 * shells; seeding a resumed run is the one consumer that cannot, so it
 * fetches the chain's full rows over the scoped `session.get` wire — on
 * resume only — and merges them back at their physical positions.
 */
import { describe, expect, it, vi } from "vitest";
import type { UiMessage } from "@pi-desktop/shared";
import {
  chainNeedsFullHistory,
  chainRowsNeedFullHistory,
  fetchFullDelegationRows,
  mergeFetchedDelegationRows,
  validateFetchedDelegationCompleteness,
  type ExpectedDelegationRun,
} from "./delegation-history-fetch.js";
import {
  extractReadFiles,
  selectChainRows,
  type DelegationChain,
} from "./delegation-history.js";

const at = (second: number) => `2026-01-01T00:00:${String(second).padStart(2, "0")}.000Z`;

function chain(overrides: Partial<DelegationChain> = {}): DelegationChain {
  return {
    delegateSessionId: "del-1",
    toolCallIds: ["task-1"],
    delegationIds: ["del-1"],
    agentName: "explorer",
    readFiles: [],
    readLineCount: 0,
    latestDelegationId: "del-1",
    latestObjective: "explore",
    lastActivityAt: Date.parse(at(9)),
    ...overrides,
  };
}

function taskRow(id = "task-row-1"): UiMessage {
  return {
    id,
    role: "tool",
    content: "",
    createdAt: at(0),
    toolCallId: "task-1",
    toolName: "Task",
    toolArgs: { agent: "explorer", task: "Explore the parser." },
    toolResult: { details: { delegationId: "del-1", agent: "explorer", status: "completed" } },
    toolStatus: "success",
  };
}

function childToolRow(
  id: string,
  overrides: Partial<UiMessage> = {},
): UiMessage {
  return {
    id,
    role: "tool",
    content: "",
    createdAt: at(2),
    toolCallId: "read-1",
    toolName: "Read",
    toolArgs: { path: "src/app.ts" },
    toolResult: { content: [{ type: "text", text: "one\ntwo\nthree" }] },
    toolStatus: "success",
    parentToolCallId: "task-1",
    agentName: "explorer",
    ...overrides,
  };
}

function projectedReadRow(id = "read-row"): UiMessage {
  return childToolRow(id, {
    content: "",
    toolResult: undefined,
    childPayloadSummary: {
      hasContent: true,
      hasThinking: false,
      readResultLineCount: 3,
    },
  });
}

function childAssistant(id: string, content = "done"): UiMessage {
  return {
    id,
    role: "assistant",
    content,
    createdAt: at(3),
    status: "complete",
    parentToolCallId: "task-1",
    agentName: "explorer",
  };
}

describe("chainRowsNeedFullHistory", () => {
  it("detects marked shells with and without the line-count carrier", () => {
    const withCount = [taskRow(), projectedReadRow(), childAssistant("a-1")];
    const withoutCount = [
      taskRow(),
      childToolRow("read-row", {
        toolResult: undefined,
        childPayloadSummary: { hasContent: true, hasThinking: false },
      }),
      childAssistant("a-1"),
    ];
    expect(chainRowsNeedFullHistory(withCount, chain())).toBe(true);
    expect(chainRowsNeedFullHistory(withoutCount, chain())).toBe(true);
  });

  it("never fetches for a full seed, even with an empty tool result", () => {
    const full = [
      taskRow(),
      childToolRow("read-row", { toolResult: { content: [] } }),
      childAssistant("a-1"),
    ];
    expect(chainRowsNeedFullHistory(full, chain())).toBe(false);
    expect(chainRowsNeedFullHistory([], chain())).toBe(false);
  });
});

describe("chainNeedsFullHistory", () => {
  it("fetches a pending independent-boot chain even with zero or full child rows", () => {
    const pending = new Set(["del-1"]);
    const noChildRows = [taskRow()];
    const fullRows = [
      taskRow(),
      childToolRow("read-row", { toolResult: { content: [] } }),
      childAssistant("a-1"),
    ];
    expect(chainNeedsFullHistory(noChildRows, chain(), pending)).toBe(true);
    expect(chainNeedsFullHistory(fullRows, chain(), pending)).toBe(true);
    expect(chainNeedsFullHistory([], chain(), pending)).toBe(true);
  });

  it("still fetches a non-pending chain only when a shell survives", () => {
    const empty = new Set<string>();
    const shelled = [taskRow(), projectedReadRow(), childAssistant("a-1")];
    const full = [taskRow(), childAssistant("a-1")];
    expect(chainNeedsFullHistory(shelled, chain(), empty)).toBe(true);
    expect(chainNeedsFullHistory(full, chain(), empty)).toBe(false);
    expect(
      chainNeedsFullHistory(full, chain({ delegateSessionId: "other" }), new Set(["del-1"])),
    ).toBe(false);
  });
});

describe("extractReadFiles on projected rows", () => {
  it("counts read lines from readResultLineCount when the body is gone", () => {
    const rows = [projectedReadRow()];
    expect(extractReadFiles(rows)).toEqual({
      files: ["src/app.ts"],
      lineCount: 3,
    });
  });

  it("falls back to surviving text for rows projected before the carrier", () => {
    const rows = [
      childToolRow("r", {
        childPayloadSummary: { hasContent: true, hasThinking: false },
      }),
    ];
    expect(extractReadFiles(rows).lineCount).toBe(3);
  });
});

describe("fetchFullDelegationRows", () => {
  it("asks for the whole delegation chain with no page limit", async () => {
    const full = childToolRow("read-row");
    const call = vi.fn(async () => ({
      session: {
        messages: [full],
        historyScope: { kind: "delegation", id: "del-1" },
      },
    }));
    const fetched = await fetchFullDelegationRows({ call }, "session-1", chain());
    expect(call).toHaveBeenCalledWith("session.get", {
      id: "session-1",
      historyScope: { kind: "delegation", id: "del-1" },
    });
    expect(fetched.rows).toEqual([full]);
  });

  it("accepts the host's canonical echo when it differs from the alias sent", async () => {
    // The fetch names the chain by its latest delegation id; the host
    // echoes the connected chain's canonical (first) delegation id. Both
    // are this chain's aliases, so the answer is valid.
    const row = childToolRow("read-2", { toolCallId: "read-2", parentToolCallId: "task-2" });
    const call = vi.fn(async () => ({
      session: {
        messages: [row],
        historyScope: { kind: "delegation", id: "del-1" },
      },
    }));
    const fetched = await fetchFullDelegationRows(
      { call },
      "session-1",
      chain({
        delegationIds: ["del-1", "del-2"],
        toolCallIds: ["task-1", "task-2"],
        latestDelegationId: "del-2",
      }),
    );
    expect(call).toHaveBeenCalledWith("session.get", {
      id: "session-1",
      historyScope: { kind: "delegation", id: "del-2" },
    });
    expect(fetched.rows).toEqual([row]);
  });

  it("refuses a scoped answer echoing a different chain", async () => {
    const call = vi.fn(async () => ({
      session: {
        messages: [childToolRow("read-row")],
        historyScope: { kind: "delegation", id: "del-other" },
      },
    }));
    await expect(
      fetchFullDelegationRows({ call }, "session-1", chain()),
    ).rejects.toThrow(/different chain/);
  });

  it("refuses partial pages instead of seeding from a slice", async () => {
    for (const flag of ["hasMoreAfter", "hasMoreBefore"] as const) {
      const call = vi.fn(async () => ({
        session: {
          messages: [childToolRow("read-row")],
          historyScope: { kind: "delegation", id: "del-1" },
          [flag]: true,
        },
      }));
      await expect(
        fetchFullDelegationRows({ call }, "session-1", chain()),
      ).rejects.toThrow(/partial page/);
    }
    // The legacy unscoped path is held to the same completeness rule.
    const legacy = vi.fn(async () => ({
      session: {
        messages: [childToolRow("read-row")],
        hasMoreAfter: true,
      },
    }));
    await expect(
      fetchFullDelegationRows({ call: legacy }, "session-1", chain()),
    ).rejects.toThrow(/partial page/);
  });

  it("treats session:null (unknown chain) as a failed fetch, not an empty chain", async () => {
    const call = vi.fn(async () => ({ session: null }));
    await expect(
      fetchFullDelegationRows({ call }, "session-1", chain()),
    ).rejects.toThrow(/no delegation history/);
  });

  it("propagates host failures as fetch failures", async () => {
    const call = vi.fn(async () => {
      throw new Error("disk on fire");
    });
    await expect(
      fetchFullDelegationRows({ call }, "session-1", chain()),
    ).rejects.toThrow(/disk on fire/);
  });

  it("refuses still-reduced rows from a scoped answer", async () => {
    const call = vi.fn(async () => ({
      session: {
        messages: [projectedReadRow()],
        historyScope: { kind: "delegation", id: "del-1" },
      },
    }));
    await expect(
      fetchFullDelegationRows({ call }, "session-1", chain()),
    ).rejects.toThrow(/still-reduced/);
  });

  it("selects the chain out of a legacy host's whole-transcript answer", async () => {
    const parent: UiMessage = {
      id: "p-1",
      role: "user",
      content: "hi",
      createdAt: at(1),
      status: "complete",
    };
    const alien = childAssistant("alien", "not mine");
    alien.parentToolCallId = "task-other";
    const call = vi.fn(async () => ({
      session: { messages: [parent, alien, childToolRow("read-row")] },
    }));
    const fetched = await fetchFullDelegationRows({ call }, "session-1", chain());
    expect(fetched.rows.map((row) => row.id)).toEqual(["read-row"]);
  });
});

describe("mergeFetchedDelegationRows", () => {
  it("replaces shells in place and keeps live rows after them", () => {
    const live: UiMessage = {
      id: "live-1",
      role: "assistant",
      content: "newer",
      createdAt: at(8),
      status: "complete",
      parentToolCallId: "task-2",
      agentName: "explorer",
    };
    const transcript: UiMessage[] = [
      taskRow(),
      projectedReadRow(),
      childAssistant("a-1"),
      live,
    ];
    const changed = mergeFetchedDelegationRows(
      transcript,
      [childToolRow("read-row"), childAssistant("a-1")],
      chain(),
    );
    expect(changed).toBe(true);
    expect(transcript.map((row) => row.id)).toEqual([
      "task-row-1",
      "read-row",
      "a-1",
      "live-1",
    ]);
    expect(transcript[1]?.toolResult).toEqual({
      content: [{ type: "text", text: "one\ntwo\nthree" }],
    });
    expect(transcript[1]?.childPayloadSummary).toBeUndefined();
    expect(chainRowsNeedFullHistory(transcript, chain())).toBe(false);
  });

  it("never overwrites a full live row with its older fetched counterpart", () => {
    // The fetch snapshot was read before this row settled live; the
    // in-memory object is newer and must survive the merge verbatim,
    // while the projected shell beside it still upgrades.
    const liveAssistant = childAssistant("a-1", "live newest wording");
    const transcript: UiMessage[] = [
      taskRow(),
      projectedReadRow(),
      liveAssistant,
    ];
    const changed = mergeFetchedDelegationRows(
      transcript,
      [childToolRow("read-row"), childAssistant("a-1", "reading src/app.ts")],
      chain(),
    );
    expect(changed).toBe(true);
    expect(transcript[2]).toBe(liveAssistant);
    expect(transcript[2]?.content).toBe("live newest wording");
    expect(transcript[1]?.childPayloadSummary).toBeUndefined();
  });

  it("inserts rows the compact seed omitted next to fetched neighbours", () => {
    const transcript: UiMessage[] = [
      taskRow(),
      childAssistant("a-1"),
      {
        id: "p-after",
        role: "user",
        content: "after",
        createdAt: at(7),
        status: "complete",
      },
    ];
    const fetched = [childToolRow("read-row"), childAssistant("a-1")];
    mergeFetchedDelegationRows(transcript, fetched, chain());
    // The inserted shell has no preceding fetched neighbour in memory, so it
    // lands immediately before its following fetched neighbour.
    expect(transcript.map((row) => row.id)).toEqual([
      "task-row-1",
      "read-row",
      "a-1",
      "p-after",
    ]);
  });

  it("anchors a fully omitted chain after its Task row", () => {
    const transcript: UiMessage[] = [taskRow(), childAssistant("a-1")];
    mergeFetchedDelegationRows(
      transcript,
      [childToolRow("read-row"), childToolRow("read-2", { toolCallId: "read-2" })],
      chain(),
    );
    expect(transcript.map((row) => row.id)).toEqual([
      "task-row-1",
      "read-row",
      "read-2",
      "a-1",
    ]);
  });

/** A second chain call (`task-2`) in the same chain, for multi-call cases. */
function taskRow2(id = "task-row-2"): UiMessage {
  return {
    ...taskRow(id),
    toolCallId: "task-2",
    toolResult: { details: { delegationId: "del-2", agent: "explorer", status: "completed" } },
  };
}

function childOf(callId: string, id: string, second: number, agentName = "explorer"): UiMessage {
  return {
    id,
    role: "assistant",
    content: `body ${id}`,
    createdAt: at(second),
    status: "complete",
    parentToolCallId: callId,
    agentName,
  };
}

const twoCallChain: DelegationChain = chain({
  toolCallIds: ["task-1", "task-2"],
  delegationIds: ["del-1", "del-2"],
  latestDelegationId: "del-2",
});

describe("mergeFetchedDelegationRows chronology (independent multi-call seeds)", () => {
  it("anchors each call's omitted rows after that call's own Task row, not the latest Task", () => {
    // Retained rows: both Task rows + each call's final assistant. No other
    // child rows in memory, so fetched rows have no fetched neighbour.
    const transcript: UiMessage[] = [
      taskRow(),
      childOf("task-1", "a1-final", 3),
      taskRow2(),
      childOf("task-2", "a2-final", 6),
    ];
    const fetched = [
      childOf("task-1", "a1-mid", 2),
      childOf("task-1", "a1-final", 3),
      childOf("task-2", "a2-mid", 5),
      childOf("task-2", "a2-final", 6),
    ];
    mergeFetchedDelegationRows(transcript, fetched, twoCallChain);
    expect(transcript.map((row) => row.id)).toEqual([
      "task-row-1",
      "a1-mid",
      "a1-final",
      "task-row-2",
      "a2-mid",
      "a2-final",
    ]);
  });

  it("never relabels a fetched row's agentName during merge", () => {
    const transcript: UiMessage[] = [taskRow(), childAssistant("a-1")];
    const renamed = childOf("task-1", "a-renamed", 2, "Explorer (renamed)");
    mergeFetchedDelegationRows(transcript, [renamed, childAssistant("a-1")], chain());
    const landed = transcript.find((row) => row.id === "a-renamed");
    expect(landed?.agentName).toBe("Explorer (renamed)");
    expect(landed).toBe(renamed);
    expect(selectChainRows(transcript, chain()).map((row) => row.id)).not.toContain("a-renamed");
  });

  it("never relabels a shell replacement's agentName during merge", () => {
    const transcript: UiMessage[] = [taskRow(), projectedReadRow()];
    const fetched = childToolRow("read-row", { agentName: "Explorer (renamed)" });
    mergeFetchedDelegationRows(transcript, [fetched], chain());
    expect(transcript[1]).toBe(fetched);
    expect(transcript[1]?.agentName).toBe("Explorer (renamed)");
  });
});

describe("validateFetchedDelegationCompleteness", () => {
  const expected: ExpectedDelegationRun[] = [
    { callId: "task-1", childCount: 3, retainedIds: ["a-final"] },
    { callId: "task-2", childCount: 0, retainedIds: [] },
  ];

  it("accepts a complete fetch, including a genuine zero-record call", () => {
    const fetched = [
      childOf("task-1", "a-1", 2),
      childOf("task-1", "a-2", 3),
      childOf("task-1", "a-final", 4),
    ];
    expect(() =>
      validateFetchedDelegationCompleteness(fetched, expected),
    ).not.toThrow();
  });

  it("refuses an empty fetch for a call that recorded children (B2)", () => {
    expect(() =>
      validateFetchedDelegationCompleteness([], expected),
    ).toThrow(/incomplete|expected/);
  });

  it("refuses a partial fetch below the expected distinct count (B2)", () => {
    const fetched = [childOf("task-1", "a-1", 2), childOf("task-1", "a-final", 4)];
    expect(() =>
      validateFetchedDelegationCompleteness(fetched, expected),
    ).toThrow(/incomplete|expected/);
  });

  it("refuses when a known retained boot id is missing from the fetch (attribution)", () => {
    const fetched = [
      childOf("task-1", "a-1", 2),
      childOf("task-1", "a-2", 3),
      childOf("task-1", "a-other", 4),
    ];
    expect(() =>
      validateFetchedDelegationCompleteness(fetched, expected),
    ).toThrow(/retained|missing/);
  });

  it("permits later valid new rows beyond the expected count", () => {
    const fetched = [
      childOf("task-1", "a-1", 2),
      childOf("task-1", "a-2", 3),
      childOf("task-1", "a-final", 4),
      childOf("task-1", "a-new-live", 9),
      childOf("task-2", "b-new", 10),
    ];
    expect(() =>
      validateFetchedDelegationCompleteness(fetched, expected),
    ).not.toThrow();
  });

  it("counts distinct ids per call, ignoring duplicates and foreign calls", () => {
    const fetched = [
      childOf("task-1", "a-1", 2),
      childOf("task-1", "a-1", 2),
      childOf("task-1", "a-2", 3),
      childOf("task-1", "a-final", 4),
      childOf("task-9", "foreign", 3),
    ];
    expect(() =>
      validateFetchedDelegationCompleteness(fetched, expected),
    ).not.toThrow();
  });

  it("refuses a count-matching fetch whose rows carry a wrong agent identity, even with retained ids attributed", () => {
    const fetched = [
      childOf("task-1", "a-1", 2, "renamed-agent"),
      childOf("task-1", "a-2", 3, "renamed-agent"),
      childOf("task-1", "a-final", 4, "renamed-agent"),
    ];
    expect(() => validateFetchedDelegationCompleteness(fetched, expected, "explorer")).toThrow(/agent|misattributed/);
  });

  it("refuses when the retained id is attributed with the wrong agent identity", () => {
    const fetched = [
      childOf("task-1", "a-1", 2),
      childOf("task-1", "a-2", 3),
      childOf("task-1", "a-final", 4, "renamed-agent"),
    ];
    expect(() => validateFetchedDelegationCompleteness(fetched, expected, "explorer")).toThrow(/agent|misattributed/);
  });

  it("refuses a fetched row attributed to another call of this chain", () => {
    const fetched = [
      childOf("task-2", "a-1", 2),
      childOf("task-1", "a-2", 3),
      childOf("task-1", "a-final", 4),
    ];
    expect(() => validateFetchedDelegationCompleteness(fetched, expected, "explorer")).toThrow(/incomplete|expected|missing/);
  });

  it("accepts a correctly attributed fetch when the agent name is given", () => {
    const fetched = [
      childOf("task-1", "a-1", 2),
      childOf("task-1", "a-2", 3),
      childOf("task-1", "a-final", 4),
    ];
    expect(() => validateFetchedDelegationCompleteness(fetched, expected, "explorer")).not.toThrow();
  });
  });
});
