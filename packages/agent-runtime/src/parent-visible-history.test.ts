import { describe, expect, it } from "vitest";
import type { UiMessage } from "@pi-desktop/shared";
import {
  VisibleParentHistory,
  delegatingAssistantTextFromRow,
  visibleParentTextFromRow,
} from "./parent-visible-history.js";

let nextId = 0;

function row(partial: Partial<UiMessage> & Pick<UiMessage, "role" | "content">): UiMessage {
  nextId += 1;
  return {
    id: `row-${nextId}`,
    createdAt: "2026-08-06T00:00:00.000Z",
    status: "complete",
    ...partial,
  } as UiMessage;
}

const user = (content: string) => row({ role: "user", content });
const assistant = (content: string, extra: Partial<UiMessage> = {}) =>
  row({ role: "assistant", content, ...extra });
const tool = (content = "tool output") =>
  row({ role: "tool", content, toolCallId: "call-1", toolName: "Read" });

const contents = (history: VisibleParentHistory) =>
  history.snapshot().map((entry) => entry.content);

describe("VisibleParentHistory seed projection", () => {
  it("keeps only a trailing direct reply per turn and drops progress before tools", () => {
    const history = new VisibleParentHistory([
      user("ask one"),
      assistant("progress one"),
      tool(),
      assistant("final one"),
      user("ask two"),
      assistant("only reply"),
    ]);
    expect(history.snapshot()).toEqual([
      { role: "user", content: "ask one" },
      { role: "assistant", content: "final one" },
      { role: "user", content: "ask two" },
      { role: "assistant", content: "only reply" },
    ]);
  });

  it("publishes nothing for a tools-only turn and settles turns at system rows", () => {
    const history = new VisibleParentHistory([
      user("ask"),
      assistant("progress"),
      tool(),
      row({ role: "system", content: "boundary" }),
      assistant("next turn reply"),
    ]);
    expect(contents(history)).toEqual(["ask", "next turn reply"]);
  });

  it("never publishes error, aborted, or streaming rows, and they retire a candidate", () => {
    const history = new VisibleParentHistory([
      user("ask"),
      assistant("settled words"),
      assistant("failed words", { status: "error", isError: true }),
    ]);
    expect(contents(history)).toEqual(["ask"]);

    const recovered = new VisibleParentHistory([
      user("ask"),
      assistant("failed words", { status: "error", isError: true }),
      assistant("recovered words"),
    ]);
    expect(contents(recovered)).toEqual(["ask", "recovered words"]);
  });

  it("skips child rows entirely without retiring a pending candidate", () => {
    const history = new VisibleParentHistory([
      user("ask"),
      assistant("parent reply"),
      assistant("child words", { parentToolCallId: "task-1", agentName: "explorer" }),
    ]);
    expect(contents(history)).toEqual(["ask", "parent reply"]);
  });

  it("treats thinking-only rows as activity, not as a reply", () => {
    const history = new VisibleParentHistory([
      user("ask"),
      assistant("", { thinking: "only reasoning" }),
      assistant("reply after thinking"),
    ]);
    expect(contents(history)).toEqual(["ask", "reply after thinking"]);
  });
});

describe("VisibleParentHistory incremental publication", () => {
  it("holds a candidate until settleTurn and forgets it after tool activity", () => {
    const history = new VisibleParentHistory();
    history.appendUserText("ask");
    history.appendAssistantRow(
      assistant("progress"),
      visibleParentTextFromRow(assistant("progress"), "assistant"),
    );
    expect(contents(history)).toEqual(["ask"]);
    history.noteActivity();
    history.settleTurn();
    expect(contents(history)).toEqual(["ask"]);

    history.appendAssistantRow(
      assistant("final"),
      visibleParentTextFromRow(assistant("final"), "assistant"),
    );
    expect(contents(history)).toEqual(["ask"]);
    history.settleTurn();
    expect(contents(history)).toEqual(["ask", "final"]);
  });

  it("flushes a still-valid candidate before a new user entry, never an invalidated one", () => {
    const history = new VisibleParentHistory();
    history.appendUserText("ask");
    history.appendAssistantRow(
      assistant("reply"),
      visibleParentTextFromRow(assistant("reply"), "assistant"),
    );
    history.appendUserText("next ask");
    expect(contents(history)).toEqual(["ask", "reply", "next ask"]);

    history.appendAssistantRow(
      assistant("progress"),
      visibleParentTextFromRow(assistant("progress"), "assistant"),
    );
    history.noteActivity();
    history.appendUserText("another ask");
    expect(contents(history)).toEqual(["ask", "reply", "next ask", "another ask"]);
  });

  it("a blocked candidate retires the pending reply without publishing", () => {
    const history = new VisibleParentHistory();
    history.appendUserText("ask");
    history.appendAssistantRow(
      assistant("reply"),
      visibleParentTextFromRow(assistant("reply"), "assistant"),
    );
    history.appendAssistantRow(
      assistant("aborted", { status: "aborted" }),
      undefined,
    );
    history.settleTurn();
    expect(contents(history)).toEqual(["ask"]);
  });

  it("freezes reads at bound() while later appends stay invisible through that bound", () => {
    const history = new VisibleParentHistory([user("ask"), assistant("reply")]);
    const bound = history.bound();
    history.appendUserText("later ask");
    expect([...history.rowsThrough(bound)].map((e) => e.content)).toEqual([
      "reply",
      "ask",
    ]);
    expect(contents(history)).toEqual(["ask", "reply", "later ask"]);
  });
});

describe("delegatingAssistantTextFromRow", () => {
  it("admits a delegating run's own settled text despite child markers", () => {
    expect(
      delegatingAssistantTextFromRow(
        assistant("own words", { parentToolCallId: "t", agentName: "planner" }),
      ),
    ).toEqual({ role: "assistant", content: "own words" });
  });

  it("blocks streaming, failed, aborted, and blank text", () => {
    expect(delegatingAssistantTextFromRow(assistant("x", { status: "streaming" }))).toBeUndefined();
    expect(delegatingAssistantTextFromRow(assistant("x", { status: "error" }))).toBeUndefined();
    expect(delegatingAssistantTextFromRow(assistant("x", { status: "aborted" }))).toBeUndefined();
    expect(delegatingAssistantTextFromRow(assistant("x", { isError: true }))).toBeUndefined();
    expect(delegatingAssistantTextFromRow(assistant("   "))).toBeUndefined();
    expect(delegatingAssistantTextFromRow(user("x"))).toBeUndefined();
  });
});

describe("recovered delegating visible entries", () => {
  it("rebuilds the same direct-reply projection from chain rows in one pass", async () => {
    const { recoveredDelegatingVisibleEntries } = await import(
      "./delegation-ownership.js"
    );
    const chain = { toolCallIds: ["task-1"], agentName: "nexus" };
    const own = { parentToolCallId: "task-1", agentName: "nexus" };
    const transcript: UiMessage[] = [
      row({
        role: "tool",
        content: "",
        toolCallId: "task-1",
        toolName: "Task",
        toolArgs: { task: "opening brief" },
      }),
      row({ role: "assistant", content: "progress words", ...own }),
      row({ role: "tool", content: "tool output", toolCallId: "c1", ...own }),
      row({ role: "assistant", content: "direct reply", ...own }),
      row({ role: "user", content: "opening brief", steering: true, ...own }),
      row({ role: "user", content: "steer words", steering: true, ...own }),
      row({
        role: "assistant",
        content: "failed words",
        status: "error",
        isError: true,
        ...own,
      }),
    ];
    expect(recoveredDelegatingVisibleEntries(transcript, chain)).toEqual([
      { role: "user", content: "opening brief" },
      { role: "assistant", content: "direct reply" },
      { role: "user", content: "steer words" },
    ]);
  });
});
