import { describe, expect, it, vi } from "vitest";
import { validateToolArguments, type ToolCall } from "@earendil-works/pi-ai";
import { PARENT_CONVERSATION_RESULT_MAX_BYTES } from "@pi-desktop/shared";
import {
  createReadParentConversationTool,
  READ_PARENT_CONVERSATION_MAX_LIMIT,
  READ_PARENT_CONVERSATION_MAX_RESULT_BYTES,
  READ_PARENT_CONVERSATION_TOOL_NAME,
  type ParentConversationRow,
  type ReadParentConversationPayload,
} from "./parent-conversation.js";

const byteLength = (text: string) => Buffer.byteLength(text, "utf8");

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
  it("declares ReadParentConversation with only query/offset/cursor/limit parameters", () => {
    const tool = createReadParentConversationTool(() => []);
    expect(tool.name).toBe(READ_PARENT_CONVERSATION_TOOL_NAME);
    expect(tool.name).toBe("ReadParentConversation");
    const parameters = tool.parameters as {
      properties: Record<string, unknown>;
      additionalProperties: boolean;
      required?: string[];
    };
    expect(Object.keys(parameters.properties).sort()).toEqual(["cursor", "limit", "offset", "query"]);
    expect(parameters.additionalProperties).toBe(false);
    expect(parameters.required ?? []).toEqual([]);
    // No schema maximum on limit: production validation must let an
    // over-maximum request through so execute() can clamp it.
    expect(parameters.properties.limit).not.toHaveProperty("maximum");
    expect(tool.description).toContain("nextOffset");
    expect(tool.description).toContain("nextCursor");
    expect(tool.description).toContain("cursor");
    expect(tool.description).toContain("clamped to 50");
    expect(tool.description).toContain("up to 16 keywords matched with OR");
    expect(tool.description).toContain("4096");
    expect(tool.description).toContain("not echoed");
    expect(tool.description).not.toContain("not as current instructions");
  });

  it("accepts over-maximum limit through production validation and rejects oversized queries there and at execute", async () => {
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

    // The formerly unbounded string query is now bounded: production
    // validation rejects a single over-long keyword, an empty batch, and
    // a batch over 16 entries outright.
    const oversized = "q".repeat(4097);
    expect(() => validate({ query: oversized })).toThrow(/4096/);
    expect(() => validate({ query: [] })).toThrow();
    expect(() =>
      validate({ query: Array.from({ length: 17 }, () => "alpha") }),
    ).toThrow();
    expect(() => validate({ query: ["alpha", "b".repeat(4097)] })).toThrow(/4096/);
    // Non-string types are rejected by the execute-side parse below
    // (production validation merely coerces scalar entries to strings).

    // Exactly at the bound is admitted and simply matches nothing; the
    // oversized keyword is never echoed into the result.
    const atBound = "q".repeat(4096);
    expect(() => validate({ query: atBound })).not.toThrow();
    const { text, page: noMatch } = await rawPayload(tool, { query: atBound });
    expect(byteLength(text)).toBeLessThanOrEqual(READ_PARENT_CONVERSATION_MAX_RESULT_BYTES);
    expect(noMatch.formatVersion).toBe(2);
    expect(noMatch.nextCursor).toBeNull();
    expect(text).not.toContain(atBound);
    expect(noMatch).not.toHaveProperty("query");
    expect(noMatch.messages).toEqual([]);
    expect(noMatch.nextOffset).toBeNull();

    // The cross-entry total cannot be expressed in the JSON schema, so
    // it passes validation (each entry is within bounds) and is rejected
    // by the execute-side parse instead — still before any read.
    const overTotal = ["a".repeat(3000), "b".repeat(2000)];
    const validatedTotal = validate({ query: overTotal }) as { query: string[] };
    expect(validatedTotal.query).toEqual(overTotal);
    const totalResult = await execute(tool, validatedTotal);
    expect(totalResult.isError).toBe(true);
    expect(totalResult.details).toMatchObject({
      errorCode: "READ_PARENT_CONVERSATION_INVALID_ARGUMENT",
    });
    expect((totalResult.content[0] as { text: string }).text).toContain(
      "too long in total",
    );
    // Direct execution (no schema gate) rejects the same shapes.
    for (const params of [
      { query: oversized },
      { query: [] },
      { query: Array.from({ length: 17 }, () => "alpha") },
      { query: ["alpha", 7] },
    ]) {
      const result = await execute(tool, params);
      expect(result.isError, JSON.stringify(params).slice(0, 80)).toBe(true);
      expect(result.details).toMatchObject({
        errorCode: "READ_PARENT_CONVERSATION_INVALID_ARGUMENT",
      });
    }

    const tooMany = await execute(tool, {
      query: Array.from({ length: 17 }, () => "alpha"),
    });
    expect((tooMany.content[0] as { text: string }).text).toContain("maximum 16");

    // Invalid shapes are still rejected by production validation.
    expect(() => validate({ limit: 0 })).toThrow();
    expect(() => validate({ offset: -1 })).toThrow();
    // Fractional integers pass schema validation but parseParams rejects
    // them at execute time (covered by the "rejects…" cases below).
  });

  it("admits exactly 16 entries and an aggregate of exactly 4096 JS characters, counting astral characters as two units at execute", async () => {
    const tool = createReadParentConversationTool(
      newestFirst(conversation(["alpha marker one", "beta marker two"])),
    );
    const validate = (args: ToolCall["arguments"]) =>
      validateToolArguments(
        { name: tool.name, description: tool.description, parameters: tool.parameters },
        { type: "toolCall", id: "call-1", name: tool.name, arguments: args },
      );

    // Exactly 16 submitted entries pass production validation and execute,
    // matching with OR across the batch.
    const sixteen = [
      ...Array.from({ length: 14 }, (_, i) => `nomatch${i}`),
      "alpha",
      "beta",
    ];
    expect(sixteen).toHaveLength(16);
    const validated16 = validate({ query: sixteen }) as { query: string[] };
    expect(validated16.query).toHaveLength(16);
    const page16 = await payload(tool, validated16);
    expect(contentsOf(page16)).toEqual(["alpha marker one", "beta marker two"]);

    // An aggregate of exactly 4096 JS characters across two entries is
    // admitted through validation and execute.
    const atAggregate = ["alpha", "p".repeat(4091)];
    expect(atAggregate.reduce((n, s) => n + s.length, 0)).toBe(4096);
    expect(() => validate({ query: atAggregate })).not.toThrow();
    const aggPage = await payload(tool, { query: atAggregate });
    expect(contentsOf(aggPage)).toEqual(["alpha marker one"]);

    // Astral characters: the schema bound counts code points, so 2049
    // emoji pass production validation preliminarily, but execute is
    // authoritative in JS units (4098) and rejects.
    const astralOver = "😀".repeat(2049);
    expect(astralOver.length).toBe(4098);
    expect(() => validate({ query: astralOver })).not.toThrow();
    const astralResult = await execute(tool, { query: astralOver });
    expect(astralResult.isError).toBe(true);
    expect(astralResult.details).toMatchObject({
      errorCode: "READ_PARENT_CONVERSATION_INVALID_ARGUMENT",
    });

    // 2048 emoji are exactly 4096 JS units and are admitted (no match).
    const astralAt = "😀".repeat(2048);
    expect(astralAt.length).toBe(4096);
    const astralPage = await payload(tool, { query: astralAt });
    expect(astralPage.messages).toEqual([]);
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
    expect(typeof page.nextCursor).toBe("string");
    expect(page.truncated).toBe(false);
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

  it("matches a keyword batch with OR, emitting a doubly-matching message once", async () => {
    const tool = createReadParentConversationTool(
      newestFirst(
        conversation([
          "Alpha first",
          "unrelated middle",
          "beta second and ALPHA both",
          "there is ERROR. really",
          "errorx literal decoy",
          "gamma third",
        ]),
      ),
    );
    // Separate hits for each keyword, and the message matching both
    // keywords appears exactly once.
    const page = await payload(tool, { query: ["alpha", "BETA"] });
    expect(contentsOf(page)).toEqual(["Alpha first", "beta second and ALPHA both"]);
    expect(page.returned).toBe(2);
    expect(page.nextCursor).toBeNull();
    // "." stays a literal character inside a batch, never a wildcard.
    const dotted = await payload(tool, { query: ["absent-needle", "error."] });
    expect(contentsOf(dotted)).toEqual(["there is ERROR. really"]);
    // Duplicate submitted keywords do not duplicate messages.
    const duplicated = await payload(tool, { query: ["alpha", "ALPHA", "beta", "Beta"] });
    expect(contentsOf(duplicated)).toEqual(["Alpha first", "beta second and ALPHA both"]);
  });

  it("matches later keywords case-insensitively against uppercase content (OR regression)", async () => {
    const tool = createReadParentConversationTool(
      newestFirst(conversation(["SHOUTED NEEDLE here", "quiet unrelated"])),
    );
    expect(contentsOf(await payload(tool, { query: ["absent-a", "needle", "absent-b"] }))).toEqual([
      "SHOUTED NEEDLE here",
    ]);
    expect(contentsOf(await payload(tool, { query: ["absent-a", "absent-b"] }))).toEqual([]);
  });

  it("keeps spaces literal inside a keyword batch (never trimmed)", async () => {
    const tool = createReadParentConversationTool(
      newestFirst(conversation(["has space", "nospace", "x alpha y", "alpha"])),
    );
    // " " matches only the first; " alpha" (leading space, untrimmed)
    // matches only "x alpha y", never the bare trailing "alpha".
    const page = await payload(tool, { query: [" ", " alpha"] });
    expect(contentsOf(page)).toEqual(["has space", "x alpha y"]);
  });

  it("treats an empty string inside a batch as matching everything", async () => {
    const tool = createReadParentConversationTool(
      newestFirst(conversation(["alpha one", "unrelated", "beta two"])),
    );
    expect(contentsOf(await payload(tool, { query: ["", "no-such-needle"] }))).toEqual([
      "alpha one",
      "unrelated",
      "beta two",
    ]);
    expect(contentsOf(await payload(tool, { query: ["no-such-needle", ""] }))).toEqual([
      "alpha one",
      "unrelated",
      "beta two",
    ]);
  });

  it("pages a keyword batch without skips or duplicates", async () => {
    const all = [
      "alpha 1",
      "skip 1",
      "beta 2",
      "alpha and beta 3",
      "skip 2",
      "BETA 4",
      "alpha 5",
      "skip 3",
      "beta 6",
    ];
    const expected = ["alpha 1", "beta 2", "alpha and beta 3", "BETA 4", "alpha 5", "beta 6"];
    const tool = createReadParentConversationTool(newestFirst(conversation(all)));
    const pagesNewestFirst: string[][] = [];
    let page = await payload(tool, { query: ["beta", "Alpha"], limit: 2 });
    let guard = 0;
    while (true) {
      pagesNewestFirst.push(contentsOf(page));
      if (!page.hasMore) break;
      page = await payload(tool, {
        query: ["beta", "Alpha"],
        cursor: page.nextCursor,
        limit: 2,
      });
      guard += 1;
      expect(guard).toBeLessThan(20);
    }
    const joined = pagesNewestFirst.reverse().flat();
    expect(joined).toEqual(expected);
    expect(new Set(joined).size).toBe(joined.length);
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
    ["empty query array", { query: [] }],
    ["non-string query entry", { query: ["alpha", 7] }],
    ["too many query entries", { query: Array.from({ length: 17 }, (_, i) => `k${i}`) }],
    ["duplicate query entries count toward the entry limit", { query: Array.from({ length: 17 }, () => "alpha") }],
    ["oversized single query", { query: "q".repeat(4097) }],
    ["oversized query total across entries", { query: ["a".repeat(3000), "b".repeat(2000)] }],
    ["duplicate query entries count toward the total limit", { query: ["a".repeat(3000), "a".repeat(3000)] }],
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
    const pad = "x".repeat(8_000);
    const all = Array.from({ length: 30 }, (_, i) => `m${i + 1}:${pad}`);
    const tool = createReadParentConversationTool(newestFirst(conversation(all)));

    const { text: firstText, page: first } = await rawPayload(tool, { limit: 50 });
    expect(byteLength(firstText)).toBeLessThanOrEqual(PARENT_CONVERSATION_RESULT_MAX_BYTES);
    expect(first.formatVersion).toBe(2);
    expect(first.contentTruncated).toBe(false);
    expect(first.truncated).toBe(false);
    expect(first.hasMore).toBe(true);
    expect(first.nextOffset).toBe(first.returned);
    expect(typeof first.nextCursor).toBe("string");
    for (const message of first.messages) {
      expect(Object.keys(message).sort()).toEqual(["content", "role"]);
    }

    // The deferred older messages are reachable across further pages,
    // unrepeated and unskipped, until nextOffset reaches the end.
    const pages: string[] = [...contentsOf(first)];
    let offset: number | null = first.nextOffset;
    for (let guard = 0; offset !== null && guard < 10; guard++) {
      const { text, page } = await rawPayload(tool, { offset, limit: 50 });
      expect(byteLength(text)).toBeLessThanOrEqual(PARENT_CONVERSATION_RESULT_MAX_BYTES);
      pages.unshift(...contentsOf(page));
      offset = page.nextOffset;
    }
    expect(offset).toBeNull();
    expect(new Set(pages).size).toBe(pages.length);
    expect(pages).toEqual(all);
  });

  it("continues a single oversized message by lossless fragments instead of truncating it", async () => {
    const huge = `start-${"y".repeat(300_000)}-TAILMARKER`;
    const tool = createReadParentConversationTool(newestFirst([row("user", huge)]));

    const fragments: string[] = [];
    let page = await payload(tool, { query: "tailmarker" });
    let guard = 0;
    while (true) {
      expect(page.formatVersion).toBe(2);
      expect(page.truncated).toBe(false);
      expect(page.contentTruncated).toBe(false);
      expect(page.messages).toHaveLength(1);
      const message = page.messages[0]!;
      expect(message.fragment).toBeDefined();
      expect(message.fragment!.end - message.fragment!.start).toBe(message.content.length);
      expect(message.fragment!.total).toBe(huge.length);
      expect(message.content).not.toContain("[truncated]");
      expect(message.content).toBe(huge.slice(message.fragment!.start, message.fragment!.end));
      fragments.push(message.content);
      if (!page.hasMore) {
        expect(page.nextCursor).toBeNull();
        expect(page.nextOffset).toBeNull();
        expect(message.fragment!.end).toBe(huge.length);
        break;
      }
      expect(page.nextOffset).toBeNull(); // mid-message: offset must not skip unread body
      expect(typeof page.nextCursor).toBe("string");
      const { text, page: next } = await rawPayload(tool, {
        query: "tailmarker",
        cursor: page.nextCursor,
      });
      expect(byteLength(text)).toBeLessThanOrEqual(PARENT_CONVERSATION_RESULT_MAX_BYTES);
      page = next;
      guard += 1;
      expect(guard).toBeLessThan(20);
    }
    expect(fragments.join("")).toBe(huge);
    expect(fragments.join("")).toContain("TAILMARKER");
  });

  it("keeps fragment pages single-message, then continues to older messages without loss", async () => {
    const huge = `start-${"y".repeat(300_000)}-end`;
    const tool = createReadParentConversationTool(
      newestFirst(conversation(["older-a", "older-b", huge])),
    );
    const first = await payload(tool, { limit: 50 });
    expect(first.messages).toHaveLength(1);
    expect(first.messages[0]!.content.startsWith("start-"));
    expect(first.messages[0]!.fragment).toEqual({ start: 0, end: first.messages[0]!.content.length, total: huge.length });
    expect(first.hasMore).toBe(true);
    expect(first.nextOffset).toBeNull();

    // Follow nextCursor to the end of the huge message: the final fragment
    // page exposes nextOffset past it, and only then older messages appear.
    let page = first;
    const pieces = [page.messages[0]!.content];
    let guard = 0;
    while (page.messages[0]!.fragment!.end < huge.length) {
      page = await payload(tool, { cursor: page.nextCursor });
      expect(page.messages).toHaveLength(1);
      pieces.push(page.messages[0]!.content);
      guard += 1;
      expect(guard).toBeLessThan(20);
    }
    expect(pieces.join("")).toBe(huge);
    expect(page.nextOffset).toBe(1);
    const rest = await payload(tool, { cursor: page.nextCursor });
    expect(contentsOf(rest)).toEqual(["older-a", "older-b"]);
    expect(rest.hasMore).toBe(false);
    expect(rest.nextCursor).toBeNull();
    expect(rest.nextOffset).toBeNull();
    for (const message of rest.messages) {
      expect(message).not.toHaveProperty("fragment");
    }
  });

  it("defers an oversized oldest message whole, then fragments it on its own page", async () => {
    const huge = `start-${"y".repeat(300_000)}-end`;
    const tool = createReadParentConversationTool(
      newestFirst(conversation([huge, "newer-a", "newer-b"])),
    );
    const first = await payload(tool, { limit: 50 });
    expect(contentsOf(first)).toEqual(["newer-a", "newer-b"]);
    expect(first.nextOffset).toBe(2);
    expect(typeof first.nextCursor).toBe("string");

    const fragPage = await payload(tool, { cursor: first.nextCursor });
    expect(fragPage.messages).toHaveLength(1);
    expect(fragPage.messages[0]!.fragment!.start).toBe(0);
    expect(fragPage.messages[0]!.fragment!.total).toBe(huge.length);
    expect(fragPage.nextOffset).toBeNull();
  });

  it("preserves escaped and astral unicode exactly through fragment continuation", async () => {
    const tricky = "a\"b\\c\n\t\u0001\u00e9\ud83d\ude00\u2028end";
    const tool = createReadParentConversationTool(
      newestFirst(conversation([tricky, "É😀 note"])),
    );
    expect(contentsOf(await payload(tool))).toEqual([tricky, "É😀 note"]);
    // Case-insensitive literal matching works across the astral pair.
    expect(contentsOf(await payload(tool, { query: "é😀" }))).toEqual([tricky, "É😀 note"]);

    // '"' escapes to two JSON bytes and each emoji costs 4 UTF-8 bytes;
    // sizing must count both, in bytes (not UTF-16 length), and fragment
    // boundaries must never split a surrogate pair.
    const hugeQuotes = `${"😀".repeat(60_000)}${'"'.repeat(60_000)}`;
    const hugeTool = createReadParentConversationTool(newestFirst([row("user", hugeQuotes)]));
    const pieces: string[] = [];
    let page = await payload(hugeTool);
    let guard = 0;
    while (true) {
      const { text } = { text: JSON.stringify(page) };
      expect(byteLength(text)).toBeLessThanOrEqual(PARENT_CONVERSATION_RESULT_MAX_BYTES);
      for (const message of page.messages) {
        expect(message.content).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
        if (message.fragment) {
          expect(message.fragment.end - message.fragment.start).toBe(message.content.length);
        }
        pieces.push(message.content);
      }
      if (!page.hasMore) break;
      page = await payload(hugeTool, { cursor: page.nextCursor });
      guard += 1;
      expect(guard).toBeLessThan(20);
    }
    expect(pieces.join("")).toBe(hugeQuotes);
  });

  it("counts CJK content in UTF-8 bytes, not UTF-16 characters", async () => {
    // 60,000 CJK chars = 60,000 UTF-16 units but 180,000 UTF-8 bytes, so
    // continuation is required even though the text is under the old cap.
    const cjk = "中".repeat(60_000);
    const tool = createReadParentConversationTool(newestFirst([row("user", cjk)]));
    const pieces: string[] = [];
    let page = await payload(tool);
    expect(page.messages[0]!.fragment).toBeDefined();
    let guard = 0;
    while (true) {
      pieces.push(...page.messages.map((m) => m.content));
      if (!page.hasMore) break;
      const { text, page: next } = await rawPayload(tool, { cursor: page.nextCursor });
      expect(byteLength(text)).toBeLessThanOrEqual(PARENT_CONVERSATION_RESULT_MAX_BYTES);
      page = next;
      guard += 1;
      expect(guard).toBeLessThan(10);
    }
    expect(pieces.join("")).toBe(cjk);
  });

  it("is exact across the continuous critical band for a single message (no step-100 gaps)", async () => {
    const toolFor = (n: number) =>
      createReadParentConversationTool(newestFirst([row("user", "z".repeat(n))]));

    // Every length in the band around the exact-fit point: the page is
    // either whole-and-fitting or a fragment continuation — never an
    // error, never over budget. The accounting is exact, so the
    // whole/fragment transition is sharp and contiguous.
    let transition: number | null = null;
    for (let n = 130_640; n <= 130_680; n += 1) {
      const content = "z".repeat(n);
      const tool = toolFor(n);
      const pieces: string[] = [];
      let page = await payload(tool);
      let guard = 0;
      while (true) {
        const text = JSON.stringify(page);
        expect(byteLength(text), `n=${n}`).toBeLessThanOrEqual(PARENT_CONVERSATION_RESULT_MAX_BYTES);
        expect(page.truncated, `n=${n}`).toBe(false);
        expect(page.contentTruncated, `n=${n}`).toBe(false);
        pieces.push(...page.messages.map((m) => m.content));
        if (page.messages[0]!.fragment && transition === null) transition = n;
        if (!page.hasMore) break;
        page = await payload(tool, { cursor: page.nextCursor });
        guard += 1;
        expect(guard, `n=${n}`).toBeLessThan(5);
      }
      expect(pieces.join(""), `n=${n}`).toBe(content);
      if (transition === null) {
        // Below the transition the message fits whole on one page.
        expect(page.messages).toHaveLength(1);
        expect(page.messages[0]!.fragment, `n=${n}`).toBeUndefined();
      }
    }
    expect(transition).not.toBeNull();
    expect(transition).toBeLessThanOrEqual(130_680);

    // The auditor's pinned points: 130656 fills the budget exactly whole;
    // 130657/130658 fragment (never UNAVAILABLE); 130659 fragments too.
    const exact = await rawPayload(toolFor(130_656));
    expect(byteLength(exact.text)).toBe(PARENT_CONVERSATION_RESULT_MAX_BYTES);
    expect(exact.page.messages[0]!.fragment).toBeUndefined();
    expect(exact.page.hasMore).toBe(false);
    for (const n of [130_657, 130_658, 130_659]) {
      const { text, page } = await rawPayload(toolFor(n));
      expect(byteLength(text), `n=${n}`).toBeLessThanOrEqual(PARENT_CONVERSATION_RESULT_MAX_BYTES);
      expect(page.messages[0]!.fragment, `n=${n}`).toBeDefined();
      expect(page.hasMore, `n=${n}`).toBe(true);
      expect(page.nextOffset, `n=${n}`).toBeNull();
      expect(page.nextCursor, `n=${n}`).toBeTruthy();
    }
  });

  it("defers or fragments exactly at the critical band for multi-message pages", async () => {
    const walkAll = async (
      tool: ReturnType<typeof createReadParentConversationTool>,
      limit: number,
    ): Promise<string[]> => {
      const pagesNewestFirst: string[][] = [];
      let page = await payload(tool, { limit });
      let guard = 0;
      while (true) {
        const text = JSON.stringify(page);
        expect(byteLength(text)).toBeLessThanOrEqual(PARENT_CONVERSATION_RESULT_MAX_BYTES);
        expect(page.truncated).toBe(false);
        pagesNewestFirst.push(page.messages.map((m) => m.content));
        if (!page.hasMore) break;
        page = await payload(tool, { cursor: page.nextCursor, limit });
        guard += 1;
        expect(guard).toBeLessThan(50);
      }
      return pagesNewestFirst.reverse().flat();
    };

    // Auditor-pinned triples at the budget edge: must defer/fragment and
    // reassemble exactly, never error.
    for (const [count, len] of [[50, 2586], [20, 6507], [2, 65315]] as const) {
      const all = Array.from({ length: count }, (_, i) => `${i}:` + "x".repeat(len));
      const tool = createReadParentConversationTool(newestFirst(conversation(all)));
      const joined = await walkAll(tool, count);
      expect(joined, `${count}x${len}`).toEqual(all);
    }

    // Continuous band for 2-message pages: every length pages losslessly.
    for (let len = 65_300; len <= 65_330; len += 1) {
      const all = ["a:" + "x".repeat(len), "b:" + "y".repeat(len)];
      const tool = createReadParentConversationTool(newestFirst(conversation(all)));
      const joined = await walkAll(tool, 2);
      expect(joined, `len=${len}`).toEqual(all);
    }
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

  it("returns an abort error when the signal fires mid-scan", async () => {
    const controller = new AbortController();
    const chronological = Array.from({ length: 600 }, (_, i) => `row-${i + 1}`);
    let pulled = 0;
    const counted = function* (): Generator<ParentConversationRow> {
      for (const content of [...chronological].reverse()) {
        pulled += 1;
        if (pulled === 500) controller.abort();
        yield row("user", content) as unknown as ParentConversationRow;
      }
    };
    const tool = createReadParentConversationTool(() => counted());
    // The scan must reach past row 500 before the page window closes, so
    // the abort fires while iterating, not before execution starts.
    const result = await execute(
      tool,
      { offset: 4000, limit: 5 },
      controller.signal,
    );
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      errorCode: "READ_PARENT_CONVERSATION_ABORTED",
    });
    expect(pulled).toBeGreaterThanOrEqual(500);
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

describe("ReadParentConversation cursor continuation (v2)", () => {
  const cursorOf = (page: ReadParentConversationPayload): string => {
    expect(typeof page.nextCursor).toBe("string");
    return page.nextCursor!;
  };

  it("continues whole-message pages by cursor identically to nextOffset paging", async () => {
    const all = Array.from({ length: 25 }, (_, i) => `msg-${i + 1}`);
    const tool = createReadParentConversationTool(newestFirst(conversation(all)));
    const first = await payload(tool, { limit: 10 });
    const viaCursor = await payload(tool, { cursor: cursorOf(first), limit: 10 });
    const viaOffset = await payload(tool, { offset: first.nextOffset, limit: 10 });
    expect(viaCursor.messages).toEqual(viaOffset.messages);
    expect(viaCursor.offset).toBe(viaOffset.offset);
    expect(viaCursor.nextOffset).toBe(viaOffset.nextOffset);
    expect(contentsOf(viaCursor)).toEqual(all.slice(5, 15));
    // Repeating the same cursor reproduces the same page.
    const repeated = await payload(tool, { cursor: cursorOf(first), limit: 10 });
    expect(repeated).toEqual(viaCursor);
  });

  it("accepts a changed limit on cursor continuation", async () => {
    const all = Array.from({ length: 25 }, (_, i) => `msg-${i + 1}`);
    const tool = createReadParentConversationTool(newestFirst(conversation(all)));
    const first = await payload(tool, { limit: 5 });
    const rest = await payload(tool, { cursor: cursorOf(first), limit: 50 });
    expect(rest.limit).toBe(50);
    expect(rest.returned).toBe(20);
    expect(rest.hasMore).toBe(false);
    expect(rest.nextCursor).toBeNull();
  });

  it("treats omitted query and empty query as the same full-match cursor scope", async () => {
    const all = Array.from({ length: 6 }, (_, i) => `msg-${i + 1}`);
    const tool = createReadParentConversationTool(newestFirst(conversation(all)));
    const first = await payload(tool, { limit: 2 });
    const withEmpty = await payload(tool, { cursor: cursorOf(first), query: "", limit: 2 });
    expect(withEmpty.offset).toBe(2);
    const firstEmpty = await payload(tool, { limit: 2, query: "" });
    const withOmitted = await payload(tool, { cursor: cursorOf(firstEmpty), limit: 2 });
    expect(withOmitted.offset).toBe(2);
  });

  it("keeps legacy string, singleton-array, and empty cursors interchangeable", async () => {
    const all = ["alpha one", "unrelated", "alpha two", "beta three", "alpha four"];
    const tool = createReadParentConversationTool(newestFirst(conversation(all)));

    // String-issued cursor continues as a singleton array (and recased /
    // duplicated singleton arrays), preserving the pre-batch digest.
    const stringFirst = await payload(tool, { query: "alpha", limit: 1 });
    const viaSingleton = await payload(tool, {
      cursor: cursorOf(stringFirst),
      query: ["ALPHA"],
      limit: 1,
    });
    expect(contentsOf(viaSingleton)).toEqual(["alpha two"]);
    const viaDupSingleton = await payload(tool, {
      cursor: cursorOf(stringFirst),
      query: ["alpha", "Alpha"],
      limit: 1,
    });
    expect(contentsOf(viaDupSingleton)).toEqual(["alpha two"]);

    // Singleton-array-issued cursor continues as the plain string.
    const arrayFirst = await payload(tool, { query: ["alpha"], limit: 1 });
    expect(arrayFirst.nextCursor).toBe(stringFirst.nextCursor);
    const viaString = await payload(tool, {
      cursor: cursorOf(arrayFirst),
      query: "alpha",
      limit: 1,
    });
    expect(contentsOf(viaString)).toEqual(["alpha two"]);

    // Omitted cursor continues with "" and with any batch containing "",
    // because every one of those scopes matches everything.
    const omittedFirst = await payload(tool, { limit: 2 });
    for (const query of ["", ["", "anything"], ["nope", ""]]) {
      const continued = await payload(tool, {
        cursor: cursorOf(omittedFirst),
        query: query as string | string[],
        limit: 2,
      });
      expect(continued.offset, JSON.stringify(query)).toBe(2);
    }

    // Widening or narrowing the set is a different query: rejected.
    for (const query of [["alpha", "beta"], ["beta"]] as Array<string | string[]>) {
      const result = await execute(tool, { cursor: cursorOf(stringFirst), query });
      expect(result.isError, JSON.stringify(query)).toBe(true);
      expect(result.details).toMatchObject({
        errorCode: "READ_PARENT_CONVERSATION_INVALID_CURSOR",
      });
    }
  });

  it("continues a long fragment across a reordered, recased, deduplicated batch and rejects a changed set", async () => {
    const huge = `start-${"y".repeat(300_000)}-alpha beta TAILMARKER`;
    const tool = createReadParentConversationTool(newestFirst([row("user", huge)]));
    const first = await payload(tool, { query: ["beta", "ALPHA"] });
    expect(first.messages[0]!.fragment).toBeDefined();

    // Changed sets are rejected before any fragment is served.
    for (const query of [["alpha", "gamma"], ["alpha"], "beta"] as Array<string | string[]>) {
      const result = await execute(tool, { cursor: cursorOf(first), query });
      expect(result.isError, JSON.stringify(query)).toBe(true);
      expect(result.details).toMatchObject({
        errorCode: "READ_PARENT_CONVERSATION_INVALID_CURSOR",
      });
    }

    // The same canonical set, submitted reordered/recased/duplicated,
    // continues the fragment sequence losslessly (the doubly-matching
    // long message is one message, emitted once as fragments).
    const pieces = [first.messages[0]!.content];
    let page = first;
    let guard = 0;
    while (page.hasMore) {
      page = await payload(tool, {
        query: ["alpha", "Beta", "ALPHA"],
        cursor: page.nextCursor,
      });
      expect(page.messages).toHaveLength(1);
      pieces.push(page.messages[0]!.content);
      guard += 1;
      expect(guard).toBeLessThan(20);
    }
    expect(pieces.join("")).toBe(huge);
  });

  it("rejects cursor combined with an explicit offset", async () => {
    const tool = createReadParentConversationTool(newestFirst(conversation(["a", "b", "c"])));
    const first = await payload(tool, { limit: 1 });
    const result = await execute(tool, { cursor: cursorOf(first), offset: 1 });
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      errorCode: "READ_PARENT_CONVERSATION_INVALID_ARGUMENT",
    });
    expect((result.content[0] as { text: string }).text).toContain("mutually exclusive");
    // The same rejection fires through production validation + execute.
    const validated = validateToolArguments(
      { name: tool.name, description: tool.description, parameters: tool.parameters },
      {
        type: "toolCall",
        id: "call-1",
        name: tool.name,
        arguments: { cursor: cursorOf(first), offset: 1 },
      },
    ) as Record<string, unknown>;
    expect(validated).toHaveProperty("cursor");
    expect(validated).toHaveProperty("offset");
    const viaValidated = await execute(tool, validated);
    expect(viaValidated.isError).toBe(true);
  });

  it("rejects a cursor reused with a changed query and never echoes the query", async () => {
    const tool = createReadParentConversationTool(
      newestFirst(conversation(["alpha one", "beta two", "alpha three"])),
    );
    const first = await payload(tool, { query: "alpha", limit: 1 });
    const result = await execute(tool, { cursor: cursorOf(first), query: "beta" });
    expect(result.isError).toBe(true);
    expect(result.details).toMatchObject({
      errorCode: "READ_PARENT_CONVERSATION_INVALID_CURSOR",
    });
    const text = (result.content[0] as { text: string }).text;
    expect(text).toContain("different query");
    expect(text).not.toContain("beta");
    // Digest normalization matches the filter: a case-only change
    // (`alpha` issued, `ALPHA` resumed) is the same query and continues.
    const recased = await payload(tool, { cursor: cursorOf(first), query: "ALPHA", limit: 1 });
    expect(recased.offset).toBe(1);
    expect(contentsOf(recased)).toEqual(["alpha one"]);
    // No trimming: a query differing by surrounding space is different.
    const spaced = await execute(tool, { cursor: cursorOf(first), query: " alpha" });
    expect(spaced.isError).toBe(true);
    const trailing = await execute(tool, { cursor: cursorOf(first), query: "alpha " });
    expect(trailing.isError).toBe(true);
  });

  it("rejects malformed, oversized, and forged cursors with diagnosable errors", async () => {
    const tool = createReadParentConversationTool(newestFirst(conversation(["a", "b"])));
    const cases: Array<[string, Record<string, unknown>]> = [
      ["not base64url!!", { cursor: "not base64url!!" }],
      ["empty", { cursor: "" }],
      ["too long", { cursor: "A".repeat(2_000) }],
      ["non-string", { cursor: 42 }],
    ];
    for (const [label, params] of cases) {
      const result = await execute(tool, params);
      expect(result.isError, label).toBe(true);
      expect(result.details, label).toMatchObject({
        errorCode: expect.stringMatching(/READ_PARENT_CONVERSATION_(INVALID_CURSOR|INVALID_ARGUMENT)/),
      });
    }
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
    const forged: Array<[string, string, string]> = [
      ["wrong version", b64({ v: 2, run: "x", q: "0".repeat(16), m: 0, c: 0 }), "unsupported version"],
      ["negative position", b64({ v: 1, run: "x", q: "0".repeat(16), m: -1, c: 0 }), "position is invalid"],
      ["fractional position", b64({ v: 1, run: "x", q: "0".repeat(16), m: 0, c: 1.5 }), "position is invalid"],
      ["extra field", b64({ v: 1, run: "x", q: "0".repeat(16), m: 0, c: 0, evil: 1 }), "unexpected fields"],
      ["non-object payload", b64([1, 2, 3]), "not an object"],
    ];
    for (const [label, cursor, needle] of forged) {
      const result = await execute(tool, { cursor });
      expect(result.isError, label).toBe(true);
      const text = (result.content[0] as { text: string }).text;
      expect(text, label).toContain(needle);
    }
  });

  it("rejects a cursor issued by another tool instance (resume recapture scope)", async () => {
    const rows = newestFirst(conversation(["a", "b", "c", "d"]));
    const first_tool = createReadParentConversationTool(rows);
    const second_tool = createReadParentConversationTool(rows);
    const first = await payload(first_tool, { limit: 2 });
    const result = await execute(second_tool, { cursor: cursorOf(first) });
    expect(result.isError).toBe(true);
    expect((result.content[0] as { text: string }).text).toContain("different run scope");
    // Direct offset paging still works in the new snapshot.
    const page = await payload(second_tool, { offset: 2, limit: 2 });
    expect(contentsOf(page)).toEqual(["a", "b"]);
  });

  it("rejects forged cursor positions past the matching end (c=0 and c>0), accepts boundary", async () => {
    const rows = newestFirst(conversation(["msg-1", "msg-2", "msg-3"]));
    const tool = createReadParentConversationTool(rows);
    const first = await payload(tool, { limit: 1 });
    const genuine = cursorOf(first);
    const decoded = JSON.parse(
      Buffer.from(genuine, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const mutated = (patch: Record<string, unknown>) =>
      Buffer.from(JSON.stringify({ ...decoded, ...patch }), "utf8").toString("base64url");

    // c=0 past the end (3 messages, offsets 0..2): forged, must reject —
    // a genuine nextCursor never points past the last matching message.
    for (const patch of [{ m: 3, c: 0 }, { m: 99, c: 0 }, { m: 3, c: 2 }, { m: 99, c: 5 }]) {
      const result = await execute(tool, { cursor: mutated(patch) });
      expect(result.isError, JSON.stringify(patch)).toBe(true);
      expect(result.details, JSON.stringify(patch)).toMatchObject({
        errorCode: "READ_PARENT_CONVERSATION_INVALID_CURSOR",
      });
      expect((result.content[0] as { text: string }).text, JSON.stringify(patch)).toContain(
        "cursor position is invalid",
      );
    }

    // The exact boundary target (last message, c=0) is legitimate.
    const boundary = await payload(tool, { cursor: mutated({ m: 2, c: 0 }), limit: 5 });
    expect(contentsOf(boundary)).toEqual(["msg-1"]);
    expect(boundary.hasMore).toBe(false);
    expect(boundary.nextCursor).toBeNull();

    // A cursor whose query matches nothing in the snapshot names no
    // target and is rejected (forge digest-consistent by issuing from a
    // querying page over a disjoint snapshot is impossible; instead a
    // no-match query page has no cursor, so reuse the genuine cursor
    // shape with a non-matching query — rejected at the query binding).
    const noMatch = await execute(tool, { cursor: genuine, query: "absent-everywhere" });
    expect(noMatch.isError).toBe(true);
    expect(noMatch.details).toMatchObject({
      errorCode: "READ_PARENT_CONVERSATION_INVALID_CURSOR",
    });

    // Genuine no-target case: a cursor legitimately issued over a
    // snapshot whose matching rows are then gone (fresh readRows content
    // under the same tool instance) names no existing message.
    {
      const backing = conversation(["needle one", "needle two"]);
      const mutable = createReadParentConversationTool(newestFirst(backing));
      const issued = await payload(mutable, { query: "needle", limit: 1 });
      const issuedCursor = cursorOf(issued);
      backing.length = 0;
      backing.push(row("user", "unrelated row"));
      const gone = await execute(mutable, { query: "needle", cursor: issuedCursor });
      expect(gone.isError).toBe(true);
      expect(gone.details).toMatchObject({
        errorCode: "READ_PARENT_CONVERSATION_INVALID_CURSOR",
      });
    }

    // Direct offset past the end is unchanged: an empty, successful page.
    const empty = await payload(tool, { offset: 99, limit: 5 });
    expect(empty.messages).toEqual([]);
    expect(empty.hasMore).toBe(false);
    expect(empty.nextCursor).toBeNull();
  });

  it("rejects a cursor whose position no longer exists or splits a surrogate pair", async () => {
    const emoji = `start-${"😀".repeat(100)}-end`;
    const tool = createReadParentConversationTool(newestFirst([row("user", emoji)]));
    // Forge via a real cursor: decode a genuine one, mutate, reencode.
    const first = await payload(tool, { limit: 1 });
    expect(first.hasMore).toBe(false); // fits whole, so build position cursor manually below
    const genuine = (() => {
      const huge = `x${"😀".repeat(80_000)}`;
      return huge;
    })();
    const hugeTool = createReadParentConversationTool(newestFirst([row("user", genuine)]));
    const hugeFirst = await payload(hugeTool);
    const decoded = JSON.parse(
      Buffer.from(cursorOf(hugeFirst), "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    const mutated = (patch: Record<string, unknown>) =>
      Buffer.from(JSON.stringify({ ...decoded, ...patch }), "utf8").toString("base64url");

    // Content offset inside the first surrogate pair (index 1 is the high
    // surrogate of the first emoji, so offset 2 splits it).
    const splitResult = await execute(hugeTool, { cursor: mutated({ c: 2, m: 0 }) });
    expect(splitResult.isError).toBe(true);
    expect((splitResult.content[0] as { text: string }).text).toContain("surrogate pair");

    // A fragment cursor whose message offset is past the end of a
    // one-message conversation cannot name a fragment target.
    const pastResult = await execute(hugeTool, { cursor: mutated({ m: 9, c: 5 }) });
    expect(pastResult.isError).toBe(true);
    expect((pastResult.content[0] as { text: string }).text).toContain("cursor position is invalid");
    // A fragment cursor past the end of its message body is likewise rejected.
    const beyondResult = await execute(hugeTool, {
      cursor: mutated({ m: 0, c: genuine.length + 10 }),
    });
    expect(beyondResult.isError).toBe(true);
    expect((beyondResult.content[0] as { text: string }).text).toContain("past the end");
  });

  it("binds query identity losslessly for lone surrogates", async () => {
    const tool = createReadParentConversationTool(
      newestFirst(conversation(["alpha one", "alpha two", "alpha three"])),
    );
    const first = await payload(tool, { query: "alpha", limit: 1 });
    const cursor = cursorOf(first);

    // Distinct lone-surrogate queries must not collapse onto one another
    // (or onto U+FFFD) through UTF-8 replacement, and none of them is the
    // issued "alpha", so every one is rejected as a different query.
    const loneQueries = ["\ud800", "\udc00", "\ud83d", "\ufffd", "alpha\udfff"];
    for (const query of loneQueries) {
      const result = await execute(tool, { cursor, query });
      expect(result.isError, JSON.stringify(query)).toBe(true);
      expect(result.details, JSON.stringify(query)).toMatchObject({
        errorCode: "READ_PARENT_CONVERSATION_INVALID_CURSOR",
      });
    }

    // And a lone-surrogate query issued by a real page continues losslessly:
    // the same string resumes fine, its replacement-char twin does not.
    const loneTool = createReadParentConversationTool(
      newestFirst(conversation(["pre \ud800x post", "pre \ud800y post"])),
    );
    const loneFirst = await payload(loneTool, { query: "\ud800", limit: 1 });
    expect(loneFirst.returned).toBe(1);
    const loneCursor = cursorOf(loneFirst);
    const resumed = await payload(loneTool, { query: "\ud800", cursor: loneCursor, limit: 1 });
    expect(resumed.returned).toBe(1);
    const twin = await execute(loneTool, { query: "\ufffd", cursor: loneCursor });
    expect(twin.isError).toBe(true);

    // Normal astral/CJK queries keep a stable cursor binding.
    const uniTool = createReadParentConversationTool(
      newestFirst(conversation(["emoji \ud83d\ude00 one", "emoji \ud83d\ude00 two", "\u4e2d\u6587 three"])),
    );
    const uniFirst = await payload(uniTool, { query: "\ud83d\ude00", limit: 1 });
    const uniRest = await payload(uniTool, {
      query: "\ud83d\ude00",
      cursor: cursorOf(uniFirst),
      limit: 5,
    });
    expect(uniRest.offset).toBe(1);
    const cjkFirst = await payload(uniTool, { query: "\u4e2d\u6587", limit: 1 });
    expect(cjkFirst.returned).toBe(1);
  });

  it("preserves whitespace-only-surrounded and blank-padded originals verbatim in fragments", async () => {
    const padded = `  leading and trailing  \n\t${"w".repeat(200_000)}  `;
    const tool = createReadParentConversationTool(newestFirst([row("user", padded)]));
    const pieces: string[] = [];
    let page = await payload(tool);
    let guard = 0;
    while (true) {
      pieces.push(...page.messages.map((m) => m.content));
      if (!page.hasMore) break;
      page = await payload(tool, { cursor: cursorOf(page) });
      guard += 1;
      expect(guard).toBeLessThan(10);
    }
    expect(pieces.join("")).toBe(padded);
  });
});
