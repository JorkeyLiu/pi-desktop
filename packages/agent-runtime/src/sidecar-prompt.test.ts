import { describe, expect, it } from "vitest";

import { resolveAgentPromptForwarding } from "./sidecar-prompt.js";

/**
 * The `agent.prompt` wire forwarding contract: Electron main sends the model
 * text as `content` and, only when the stored prompt differs, the stored
 * text as `visibleText`. The sidecar must hand both to `runtime.prompt`
 * without touching the model text, preserve an empty visible text, and fall
 * back to the model text for legacy callers that send no `visibleText` —
 * including the restore-time current-prompt match, which compares against
 * the persisted row (the visible text), not the model expansion.
 */
describe("resolveAgentPromptForwarding", () => {
  it("forwards a different visible text and leaves the model text untouched", () => {
    const forwarded = resolveAgentPromptForwarding({
      content: "read this\n@notes.txt",
      visibleText: "read this",
    });
    expect(forwarded.text).toBe("read this\n@notes.txt");
    expect(forwarded.visibleText).toBe("read this");
    // Restore dedup matches the persisted row, which holds the visible text.
    expect(forwarded.restoreText).toBe("read this");
  });

  it("preserves an empty visible text when the model text is not empty", () => {
    const forwarded = resolveAgentPromptForwarding({
      content: "@notes.txt",
      visibleText: "",
    });
    expect(forwarded.text).toBe("@notes.txt");
    expect(forwarded.visibleText).toBe("");
    expect(Object.hasOwn(forwarded, "visibleText")).toBe(true);
    expect(forwarded.restoreText).toBe("");
  });

  it("omits a visible text identical to the model text", () => {
    const forwarded = resolveAgentPromptForwarding({
      content: "same words",
      visibleText: "same words",
    });
    expect(forwarded.text).toBe("same words");
    expect(forwarded.visibleText).toBeUndefined();
    expect(Object.hasOwn(forwarded, "visibleText")).toBe(false);
    expect(forwarded.restoreText).toBe("same words");
  });

  it("defaults to the model text when a legacy caller sends no visible text", () => {
    for (const params of [
      { content: "legacy prompt" },
      { content: "legacy prompt", visibleText: undefined },
      { content: "legacy prompt", visibleText: null },
      { content: "legacy prompt", visibleText: 42 },
      { content: "legacy prompt", visibleText: ["stored"] },
      { content: "legacy prompt", visibleText: { text: "stored" } },
    ]) {
      const forwarded = resolveAgentPromptForwarding(params);
      expect(forwarded.text).toBe("legacy prompt");
      expect(forwarded.visibleText).toBeUndefined();
      expect(forwarded.restoreText).toBe("legacy prompt");
    }
  });

  it("keeps the existing content coercion for missing or non-string content", () => {
    expect(resolveAgentPromptForwarding({}).text).toBe("");
    expect(resolveAgentPromptForwarding({ content: null }).text).toBe("");
    expect(resolveAgentPromptForwarding({ content: 42 }).text).toBe("42");
    const forwarded = resolveAgentPromptForwarding({ visibleText: "stored only" });
    expect(forwarded.text).toBe("");
    expect(forwarded.visibleText).toBe("stored only");
    expect(forwarded.restoreText).toBe("stored only");
  });
});
