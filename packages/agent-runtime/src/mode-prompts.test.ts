import { BUILTIN_PRIMARY_AGENT_PROMPT } from "@pi-desktop/shared";
import { describe, expect, it } from "vitest";
import {
  composePrimaryAgentSystemPrompt,
  DEFAULT_RUNTIME_SYSTEM_PROMPT,
} from "./mode-prompts.js";

describe("primary agent persona composition", () => {
  it("uses the builtin persona when no prompt is selected", () => {
    expect(composePrimaryAgentSystemPrompt()).toBe(DEFAULT_RUNTIME_SYSTEM_PROMPT);
    const overriddenBase = composePrimaryAgentSystemPrompt({}, "base instructions");
    expect(overriddenBase).toBe("base instructions");
  });

  it("replaces the persona with the selected primary Agent prompt", () => {
    const prompt = composePrimaryAgentSystemPrompt(
      { primaryAgentPrompt: "You are a meticulous reviewer." },
      "base instructions",
    );
    expect(prompt).toBe("You are a meticulous reviewer.");
    expect(prompt).not.toContain("base instructions");
  });

  it("treats a blank prompt as absent instead of inserting whitespace", () => {
    expect(composePrimaryAgentSystemPrompt({ primaryAgentPrompt: "   \n\t" })).toBe(
      DEFAULT_RUNTIME_SYSTEM_PROMPT,
    );
  });

  it("composes the persona alone, leaving additive text to its runtime slot", () => {
    // Additive `APPEND_SYSTEM.md` text has one insertion point in the runtime
    // (after platform/operational rules, before the project chain). It must not
    // be spliced into the persona block here, which would reposition it.
    const prompt = composePrimaryAgentSystemPrompt({ primaryAgentPrompt: "P" });
    expect(prompt).toBe("P");
  });

  it("shares one builtin persona literal with the primary Agent catalog", () => {
    expect(DEFAULT_RUNTIME_SYSTEM_PROMPT).toBe(BUILTIN_PRIMARY_AGENT_PROMPT);
    expect(DEFAULT_RUNTIME_SYSTEM_PROMPT.trim().length).toBeGreaterThan(0);
  });
});
