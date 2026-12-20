import { describe, expect, it } from "vitest";
import {
  LEGACY_PARENT_CONVERSATION_MAX_RESULT_CHARS,
  PARENT_CONVERSATION_RESULT_MAX_BYTES,
  type ParentConversationPage,
} from "./parent-conversation.js";

describe("parent-conversation shared contract", () => {
  it("pins the v2 byte budget and the legacy v1 char cap", () => {
    expect(PARENT_CONVERSATION_RESULT_MAX_BYTES).toBe(128 * 1024);
    expect(LEGACY_PARENT_CONVERSATION_MAX_RESULT_CHARS).toBe(50_000);
  });

  it("types a v2 page with fragment and cursor fields", () => {
    const page: ParentConversationPage = {
      formatVersion: 2,
      messages: [
        { role: "user", content: "abc", fragment: { start: 0, end: 3, total: 9 } },
        { role: "assistant", content: "whole" },
      ],
      offset: 0,
      limit: 20,
      returned: 2,
      hasMore: true,
      nextOffset: null,
      nextCursor: "opaque",
      truncated: false,
      contentTruncated: false,
      note: "historical",
    };
    expect(page.formatVersion).toBe(2);
    expect(page.messages[0]!.fragment!.end - page.messages[0]!.fragment!.start).toBe(
      page.messages[0]!.content.length,
    );
  });
});
