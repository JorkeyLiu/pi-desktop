import { describe, expect, it } from "vitest";
import { toolCallLineage, trustedProviderToolCallId } from "./tool-call-lineage.js";
import type { UiMessage } from "./types.js";

describe("terminal tool lineage", () => {
  it("retains recovered start attribution and fills independent terminal nesting", () => {
    expect(toolCallLineage(
      { parentToolCallId: "delegate", agentName: "worker", nestedParentToolCallId: undefined },
      { parentToolCallId: "later-owner", agentName: "later-name", nestedParentToolCallId: "compose" },
    )).toEqual({ parentToolCallId: "delegate", agentName: "worker", nestedParentToolCallId: "compose" });
  });
  it("uses terminal attribution when a restored start has none", () => {
    expect(toolCallLineage({}, { parentToolCallId: "delegate", agentName: "worker" }))
      .toEqual({ parentToolCallId: "delegate", agentName: "worker" });
  });
});

describe("trusted provider tool call id", () => {
  it("accepts only a non-empty string stamped on the event itself", () => {
    expect(trustedProviderToolCallId({ providerToolCallId: "call_abc" })).toBe("call_abc");
    expect(trustedProviderToolCallId({})).toBeUndefined();
    expect(trustedProviderToolCallId({ providerToolCallId: undefined })).toBeUndefined();
    expect(trustedProviderToolCallId({ providerToolCallId: "" })).toBeUndefined();
    expect(trustedProviderToolCallId({ providerToolCallId: 42 })).toBeUndefined();
    expect(trustedProviderToolCallId({ providerToolCallId: null })).toBeUndefined();
    expect(trustedProviderToolCallId({ providerToolCallId: ["call_abc"] })).toBeUndefined();
  });

  it("never reads the id from the tool-provided result or its details", () => {
    // A plugin/tool result smuggling a same-named field (nested in `details`
    // or at its top level) is tool body, not a trusted provider stamp: the
    // extractor sees only the event's own top-level field.
    const event: {
      type: "tool_end";
      toolCallId: string;
      result: unknown;
      providerToolCallId?: string;
    } = {
      type: "tool_end",
      toolCallId: "read-1",
      result: { providerToolCallId: "tool-minted", details: { providerToolCallId: "tool-minted-2" } },
    };
    expect(trustedProviderToolCallId(event)).toBeUndefined();
    expect(
      trustedProviderToolCallId({ ...event, providerToolCallId: "runtime-stamped" }),
    ).toBe("runtime-stamped");
  });

  it("survives the JSON serialization boundary to Rust verbatim, and stays absent when unset", () => {
    const withId: UiMessage = {
      id: "read-1",
      role: "tool",
      content: "contents",
      createdAt: "2026-09-30T00:00:00.000Z",
      toolCallId: "read-1",
      providerToolCallId: "call_abc",
    };
    const roundTripped = JSON.parse(JSON.stringify(withId)) as UiMessage;
    expect(roundTripped.providerToolCallId).toBe("call_abc");
    expect(roundTripped.toolCallId).toBe("read-1");
    const withoutId: UiMessage = { ...withId, providerToolCallId: undefined };
    delete withoutId.providerToolCallId;
    expect(JSON.parse(JSON.stringify(withoutId))).not.toHaveProperty("providerToolCallId");
  });
});
