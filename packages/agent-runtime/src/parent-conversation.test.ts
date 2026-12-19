import { describe, expect, it, vi } from "vitest";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import {
  createReadParentConversationTool,
  READ_PARENT_CONVERSATION_MAX_LIMIT,
  READ_PARENT_CONVERSATION_MAX_RESULT_CHARS,
  READ_PARENT_CONVERSATION_TOOL_NAME,
  type ParentConversationRow,
  type ReadParentConversationPayload,
} from "./parent-conversation.js";

type Row = {
  role: string;
  content: unknown;
  parentToolCallId?: string;
  [key: string]: unknown;
};

const row = (role: string, content: unknown, extra: Record<string, unknown> = {}): Row => ({
  role,
  content,
  ...extra,
});

/** Rows supplied newest first, as the integrator promises. */
const newestFirst = (chronological: Row[]): (() => Iterable<ParentConversationRow>) =>
  () => [...chronological].reverse() as unknown as ParentConversationRow[];

/** Chronological parent user/assistant rows `contents[0]` oldest. */
const conversation = (contents: string[]): Row[] =>
  contents.map((content, index) => row(index % 2 === 0 ? "user" : "assistant", content));

async function execute(
  tool: ReturnType<typeof createReadParentConversationTool>,
  params?: unknown,
  signal?: AbortSignal,
) {
  return tool.execute("call-1", params as never, signal as never, undefined as never);
}

async function payload(
  tool: ReturnType<typeof createReadParentConversationTool>,
  params?: unknown,
): Promise<ReadParentConversationPayload> {
  const result = await execute(tool, params);
  expect(result.isError).not.toBe(true);
  const text = (result.content[0] as { type: string; text: string }).text;
  return JSON.parse(text) as ReadParentConversationPayload;
}

const contentsOf = (p: ReadParentConversationPayload) => p.messages.map((m) => m.content);

/** Execute and return both the raw JSON text and its parsed payload. */
async function rawPayload(
  tool: ReturnType<typeof createReadParentConversationTool>,
  params?: unknown,
): Promise<{ text: string; page: ReadParentConversationPayload }> {
  const result = await execute(tool, params);
  expect(result.isError).not.toBe(true);
  const text = (result.content[0] as { type: string; text: string }).text;
  return { text, page: JSON.parse(text) as ReadParentConversationPayload };
}

describe("createReadParentConversationTool", () => {
  it("declares ReadParentConversation with only query/offset/limit parameters", () => {
    const tool = createReadParentConversationTool(() => []);
    expect(tool.name).toBe(READ_PARENT_CONVERSATION_TOOL_NAME);
    expect(tool.name).toBe("ReadParentConversation");
    const parameters = tool.parameters as {
      properties: Record<string, unknown>;
      additionalProperties: boolean;
      required?: string[];
    };
    expect(Object.keys(parameters.properties).sort()).toEqual(["limit", "offset", "query"]);
    expect(parameters.additionalProperties).toBe(false);
    expect(parameters.required ?? []).toEqual([]);
    // No schema maximum on limit: production validation must let an
    // over-maximum request through so execute() can clamp it.
    expect(parameters.properties.limit).not.toHaveProperty("maximum");
    expect(tool.description).toContain("nextOffset");
    expect(tool.description).toContain("clamped to 50");
    expect(tool.description).toContain("not echoed");
    expect(tool.description).not.toContain("not as current instructions");
  });

  it("accepts over-maximum limit and huge query through production validation", async () => {
    const all = Array.from({ length: 60 }, (_, i) => `m${i + 1}`);
    const tool = createReadParentConversationTool(newestFirst(conversation(all)));
    const validate = (args: ToolCall["arguments"]) =>
      validateToolArguments(
        { name: tool.name, description: tool.description, parameters: tool.parameters },
        { type: "toolCall", id: "call-1", name: tool.name, arguments: args },
      );

    // validateToolArguments is the gate real tool calls pass through before
    // execute(); limit 999 must survive it and clamp in the tool itself.
    const validated = validate({ limit: 999 }) as { limit: number };
    expect(validated.limit).toBe(999);
    const page = await payload(tool, validated);
    expect(page.limit).toBe(READ_PARENT_CONVERSATION_MAX_LIMIT);
    expect(page.returned).toBe(50);

    const hugeQuery = "q".repeat(200_000);
    expect(() => validate({ query: hugeQuery })).not.toThrow();
    const { text, page: noMatch } = await rawPayload(tool, { query: hugeQuery });
    expect(text.length).toBeLessThanOrEqual(READ_PARENT_CONVERSATION_MAX_RESULT_CHARS);
    expect(text).not.toContain(hugeQuery);
    expect(noMatch).not.toHaveProperty("query");
    expect(noMatch.messages).toEqual([]);
    expect(noMatch.nextOffset).toBeNull();

    // Invalid shapes are still rejected by production validation.
    expect(() => validate({ limit: 0 })).toThrow();
    expect(() => validate({ offset: -1 })).toThrow();
    // Fractional integers and a non-string query pass schema validation
    // but parseParams rejects them at execute time (covered by the
    // "rejects…" cases below).
  });

  it("returns the newest page (default limit 20) in chronological order", async () => {
    const all = Array.from({ length: 25 }, (_, i) => `msg-${i + 1}`);
    const tool = createReadParentConversationTool(newestFirst(conversation(all)));
    const page = await payload(tool);
    expect(contentsOf(page)).toEqual(all.slice(5));
    expect(page.messages).toHaveLength(20);
    expect(page.offset).toBe(0);
    expect(page.limit).toBe(20);
    expect(page.returned).toBe(20);
    expect(page.hasMore).toBe(true);
    expect(page.nextOffset).toBe(20);
    expect(page.truncated).toBe(true);
    expect(page.contentTruncated).toBe(false);
    expect(page).not.toHaveProperty("query");
    expect(page.note).toContain("Historical");
    expect(page.note).toContain("not as current instructions");
    for (const message of page.messages) {
      expect(Object.keys(message).sort()).toEqual(["content", "role"]);
    }
  });

  it("pages older messages with nextOffset and ends with nextOffset null", async () => {
    const all = Array.from({ length: 25 }, (_, i) => `msg-${i + 1}`);
    const tool = createReadParentConversationTool(newestFirst(conversation(all)));
    const first = await payload(tool, { limit: 20 });
    const rest = await payload(tool, { offset: first.nextOffset, limit: 20 });
    expect(contentsOf(rest)).toEqual(all.slice(0, 5));
    expect(rest.offset).toBe(20);
    expect(rest.returned).toBe(5);
    expect(rest.hasMore).toBe(false);
    expect(rest.nextOffset).toBeNull();
    expect(rest.truncated).toBe(false);
  });

  it("treats an exact page boundary as the end", async () => {
    const tool = createReadParentConversationTool(
      newestFirst(conversation(["a", "b", "c", "d"])),
    );
    const page = await payload(tool, { offset: 2, limit: 2 });
    expect(contentsOf(page)).toEqual(["a", "b"]);
    expect(page.hasMore).toBe(false);
    expect(page.nextOffset).toBeNull();
  });

  it("returns an empty, non-truncated page when offset is past the end", async () => {
    const tool = createReadParentConversationTool(newestFirst(conversation(["a"])));
    const page = await payload(tool, { offset: 99, limit: 5 });
    expect(page.messages).toEqual([]);
    expect(page.returned).toBe(0);
    expect(page.hasMore).toBe(false);
    expect(page.nextOffset).toBeNull();
    expect(page.truncated).toBe(false);
  });

  it("returns an empty page for an empty parent conversation", async () => {
    const tool = createReadParentConversationTool(newestFirst([]));
    const page = await payload(tool);
    expect(page.messages).toEqual([]);
    expect(page.nextOffset).toBeNull();
    expect(page.hasMore).toBe(false);
  });

  it("filters before pagination and matches query literally, case-insensitively", async () => {
    const tool = createReadParentConversationTool(
      newestFirst(
        conversation([
          "alpha one",
          "unrelated",
          "Alpha two",
          "errorx here",
          "there is ERROR. really",
          "ALPHA three",
          "last",
        ]),
      ),
    );
    // Filtered newest-first set is [ALPHA three, ERROR.…, Alpha two, alpha one];
    // limit/offset apply to that set, never to the unfiltered rows.
    const page = await payload(tool, { query: "alpha", limit: 2 });
    expect(contentsOf(page)).toEqual(["Alpha two", "ALPHA three"]);
    expect(page.nextOffset).toBe(2);
    expect(page).not.toHaveProperty("query");

    const rest = await payload(tool, { query: "alpha", offset: page.nextOffset, limit: 2 });
    expect(contentsOf(rest)).toEqual(["alpha one"]);
    expect(rest.nextOffset).toBeNull();

    // "." is a literal character, not a regex wildcard.
    const dotted = await payload(tool, { query: "error." });
    expect(contentsOf(dotted)).toEqual(["there is ERROR. really"]);
  });

  it("treats an empty query as matching everything and a blank query literally", async () => {
    const tool = createReadParentConversationTool(
      newestFirst(conversation(["has space", "nospace"])),
    );
    expect(contentsOf(await payload(tool, { query: "" }))).toEqual(["has space", "nospace"]);
    expect(contentsOf(await payload(tool, { query: " " }))).toEqual(["has space"]);
  });

  it("admits only nonblank parent user/assistant plain content", async () => {
    const rows: Row[] = [
      row("user", "oldest kept"),
      row("assistant", "child reply", { parentToolCallId: "task-1" }),
      row("user", "child echo", { parentToolCallId: "task-2" }),
      row("system", "synthetic system frame"),
      row("system", "model system", { modelSystem: { version: 1, messageJson: "{}" } }),
      row("tool", "tool result text"),
      row("user", ""),
      row("assistant", "   \n\t  "),
      row("assistant", "thinking only carrier", { thinking: "secret reasoning" }),
      row("assistant", "plain kept", { thinking: "not copied" }),
      row("user", "  padded content  "),
      row("user", "synthetic frame", { modelSystem: { version: 1, messageJson: "{}" } }),
      row("assistant", "reduced child", { childPayloadSummary: { hasContent: true, hasThinking: false } }),
      row("user", 42),
      row("user", null),
      null as unknown as Row,
      row("assistant", "newest kept"),
    ];
    const tool = createReadParentConversationTool(newestFirst(rows));
    const page = await payload(tool, { limit: 50 });
    expect(contentsOf(page)).toEqual([
      "oldest kept",
      // An assistant row carrying thinking still contributes its plain
      // content; the thinking itself is never copied out.
      "thinking only carrier",
      "plain kept",
      "  padded content  ",
      "newest kept",
    ]);
    const serialized = JSON.stringify(page);
    expect(serialized).not.toContain("secret reasoning");
    expect(serialized).not.toContain("tool result text");
    expect(serialized).not.toContain("child reply");
    expect(serialized).not.toContain("synthetic");
  });

  it("keeps roles and exact content of admitted messages", async () => {
    const tool = createReadParentConversationTool(
      newestFirst([row("user", "q\nwith lines"), row("assistant", "a")]),
    );
    const page = await payload(tool);
    expect(page.messages).toEqual([
      { role: "user", content: "q\nwith lines" },
      { role: "assistant", content: "a" },
    ]);
  });

  it("clamps limit above the maximum to 50", async () => {
    const all = Array.from({ length: 60 }, (_, i) => `m${i + 1}`);
    const tool = createReadParentConversationTool(newestFirst(conversation(all)));
    const page = await payload(tool, { limit: 999 });
    expect(page.limit).toBe(READ_PARENT_CONVERSATION_MAX_LIMIT);
    expect(page.returned).toBe(50);
    expect(page.nextOffset).toBe(50);
    expect(contentsOf(page)).toEqual(all.slice(10));
  });

  it.each([1, 20, 50])("accepts limit %s", async (limit) => {
    const tool = createReadParentConversationTool(
      newestFirst(conversation(["a", "b", "c"])),
    );
    const page = await payload(tool, { limit });
    expect(page.limit).toBe(limit);
    expect(page.returned).toBe(Math.min(limit, 3));
  });

  it.each([
    ["negative offset", { offset: -1 }],
    ["fractional offset", { offset: 1.5 }],
    ["NaN offset", { offset: Number.NaN }],
    ["string offset", { offset: "1" }],
    ["zero limit", { limit: 0 }],
    ["negative limit", { limit: -2 }],
    ["fractional limit", { limit: 2.5 }],
    ["string limit", { limit: "20" }],
    ["non-string query", { query: 7 }],
    ["session id control", { sessionId: "abc" }],
    ["path control", { path: "../elsewhere" }],
    ["unknown key", { wat: true }],
  ])("rejects %s", async (_label, params) => {
    const tool = createReadParentConversationTool(newestFirst(conversation(["a"])));
    const result = await execute(tool, params);
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      errorCode: "READ_PARENT_CONVERSATION_INVALID_ARGUMENT",
    });
  });

  it("rejects non-object parameters", async () => {
    const tool = createReadParentConversationTool(() => []);
    for (const params of ["nope", 3, []]) {
      const result = await execute(tool, params);
      expect(result.isError).toBe(true);
      expect(result.details).toMatchObject({
        errorCode: "READ_PARENT_CONVERSATION_INVALID_ARGUMENT",
      });
    }
  });

  it("bounds the result size by deferring the oldest window messages to the next page", async () => {
    const pad = "x".repeat(4_000);
    const all = Array.from({ length: 30 }, (_, i) => `m${i + 1}:${pad}`);
    const tool = createReadParentConversationTool(newestFirst(conversation(all)));

    const { text: firstText, page: first } = await rawPayload(tool, { limit: 50 });
    expect(firstText.length).toBeLessThanOrEqual(READ_PARENT_CONVERSATION_MAX_RESULT_CHARS);
    expect(first.contentTruncated).toBe(false);
    expect(first.hasMore).toBe(true);
    expect(first.nextOffset).toBe(first.returned);
    expect(first.truncated).toBe(true);

    // The deferred older messages are reachable across further pages,
    // unrepeated and unskipped, until nextOffset reaches the end.
    const pages: string[] = [...contentsOf(first)];
    let offset: number | null = first.nextOffset;
    for (let guard = 0; offset !== null && guard < 10; guard++) {
      const { text, page } = await rawPayload(tool, { offset, limit: 50 });
      expect(text.length).toBeLessThanOrEqual(READ_PARENT_CONVERSATION_MAX_RESULT_CHARS);
      pages.unshift(...contentsOf(page));
      offset = page.nextOffset;
    }
    expect(offset).toBeNull();
    expect(new Set(pages).size).toBe(pages.length);
    expect(pages).toEqual(all);
  });

  it("truncates a single oversized message and marks it clearly", async () => {
    const huge = `start-${"y".repeat(80_000)}-end`;
    const tool = createReadParentConversationTool(newestFirst([row("user", huge)]));
    const { text, page } = await rawPayload(tool);
    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]!.content.startsWith("start-"));
    expect(page.messages[0]!.content).toContain("[truncated]");
    expect(page.messages[0]!.content.length).toBeLessThan(huge.length);
    expect(text.length).toBeLessThanOrEqual(READ_PARENT_CONVERSATION_MAX_RESULT_CHARS);
    expect(page.contentTruncated).toBe(true);
    expect(page.truncated).toBe(true);
    expect(page.hasMore).toBe(false);
    expect(page.nextOffset).toBeNull();
  });

  it("truncates an oversized newest message and defers older ones without loss", async () => {
    const huge = `start-${"y".repeat(80_000)}-end`;
    const tool = createReadParentConversationTool(
      newestFirst(conversation(["older-a", "older-b", huge])),
    );
    const { text, page: first } = await rawPayload(tool, { limit: 50 });
    expect(text.length).toBeLessThanOrEqual(READ_PARENT_CONVERSATION_MAX_RESULT_CHARS);
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]!.content.startsWith("start-"));
    expect(first.messages[0]!.content).toContain("[truncated]");
    expect(first.contentTruncated).toBe(true);
    expect(first.hasMore).toBe(true);
    expect(first.nextOffset).toBe(1);

    const rest = await payload(tool, { offset: first.nextOffset, limit: 50 });
    expect(contentsOf(rest)).toEqual(["older-a", "older-b"]);
    expect(rest.contentTruncated).toBe(false);
    expect(rest.nextOffset).toBeNull();
  });

  it("defers an oversized oldest message whole to the next page", async () => {
    const huge = `start-${"y".repeat(80_000)}-end`;
    const tool = createReadParentConversationTool(
      newestFirst(conversation([huge, "newer-a", "newer-b"])),
    );
    const first = await payload(tool, { limit: 50 });
    expect(contentsOf(first)).toEqual(["newer-a", "newer-b"]);
    expect(first.contentTruncated).toBe(false);
    expect(first.nextOffset).toBe(2);

    const { text, page: rest } = await rawPayload(tool, { offset: first.nextOffset, limit: 50 });
    expect(text.length).toBeLessThanOrEqual(READ_PARENT_CONVERSATION_MAX_RESULT_CHARS);
    expect(rest.messages).toHaveLength(1);
    expect(rest.messages[0]!.content).toContain("[truncated]");
    expect(rest.contentTruncated).toBe(true);
    expect(rest.nextOffset).toBeNull();
  });

  it("preserves escaped and astral unicode exactly, including through truncation", async () => {
    const tricky = "a\"b\\c\n\t\u0001\u00e9\ud83d\ude00\u2028end";
    const tool = createReadParentConversationTool(
      newestFirst(conversation([tricky, "É😀 note"])),
    );
    expect(contentsOf(await payload(tool))).toEqual([tricky, "É😀 note"]);
    // Case-insensitive literal matching works across the astral pair.
    expect(contentsOf(await payload(tool, { query: "é😀" }))).toEqual([tricky, "É😀 note"]);

    // '"' escapes to two JSON characters; sizing must count escapes, and
    // cutting by code point must never split a surrogate pair.
    const hugeQuotes = `${"😀".repeat(30_000)}${'"'.repeat(30_000)}`;
    const hugeTool = createReadParentConversationTool(newestFirst([row("user", hugeQuotes)]));
    const { text, page } = await rawPayload(hugeTool);
    expect(text.length).toBeLessThanOrEqual(READ_PARENT_CONVERSATION_MAX_RESULT_CHARS);
    const content = page.messages[0]!.content;
    expect(page.contentTruncated).toBe(true);
    expect(content.endsWith("[truncated]")).toBe(true);
    expect(content).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    expect(content.startsWith("😀".repeat(100))).toBe(true);
  });

  it("stops scanning lazily after the page plus one lookahead match", async () => {
    const chronological = Array.from({ length: 30 }, (_, i) => `m${i + 1}`);
    let pulled = 0;
    const counted = function* (): Generator<ParentConversationRow> {
      for (const content of [...chronological].reverse()) {
        pulled += 1;
        yield row("user", content) as unknown as ParentConversationRow;
      }
    };
    const tool = createReadParentConversationTool(() => counted());

    const first = await payload(tool, { limit: 2 });
    expect(contentsOf(first)).toEqual(["m29", "m30"]);
    expect(first.nextOffset).toBe(2);
    // offset 0 + limit 2 + one lookahead; the remaining 27 rows are unseen.
    expect(pulled).toBe(3);

    pulled = 0;
    const second = await payload(tool, { offset: 3, limit: 2 });
    expect(contentsOf(second)).toEqual(["m26", "m27"]);
    expect(pulled).toBe(6);

    // The lookahead match is not consumed: paging from nextOffset revisits
    // exactly the older rows, unrepeated.
    const older = await payload(tool, { offset: first.nextOffset, limit: 2 });
    expect(contentsOf(older)).toEqual(["m27", "m28"]);
  });

  it("reads rows afresh on every execution", async () => {
    const backing = conversation(["first"]);
    const readRows = vi.fn(newestFirst(backing));
    const tool = createReadParentConversationTool(readRows);
    expect(contentsOf(await payload(tool))).toEqual(["first"]);
    backing.push(row("assistant", "second"));
    readRows.mockImplementation(newestFirst(backing));
    expect(contentsOf(await payload(tool))).toEqual(["first", "second"]);
    expect(readRows).toHaveBeenCalledTimes(2);
  });

  it("returns an abort error when the signal is already aborted", async () => {
    const tool = createReadParentConversationTool(newestFirst(conversation(["a"])));
    const result = await execute(tool, {}, AbortSignal.abort());
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      errorCode: "READ_PARENT_CONVERSATION_ABORTED",
    });
  });

  it("fails generically, without leaking the source error, when readRows throws", async () => {
    const tool = createReadParentConversationTool(() => {
      throw new Error("boom at /secret/session/path");
    });
    const result = await execute(tool, {});
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      errorCode: "READ_PARENT_CONVERSATION_UNAVAILABLE",
    });
    const text = (result.content[0] as { text: string }).text;
    expect(text).not.toContain("/secret");
    expect(text).not.toContain("boom");
  });

  it("fails generically when readRows does not return an iterable", async () => {
    const tool = createReadParentConversationTool(
      (() => null) as unknown as () => Iterable<ParentConversationRow>,
    );
    const result = await execute(tool, {});
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      errorCode: "READ_PARENT_CONVERSATION_UNAVAILABLE",
    });
  });
});
