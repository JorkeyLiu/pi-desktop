import { describe, expect, it } from "vitest";
import {
  composePrimaryAgentSystemPrompt,
  DEFAULT_RUNTIME_SYSTEM_PROMPT,
} from "./mode-prompts.js";

describe("primary agent persona composition", () => {
  it("uses the builtin persona when no prompt is selected", () => {
    const prompt = composePrimaryAgentSystemPrompt({}, "base instructions");
    expect(prompt).toBe("base instructions");
  });

  it("replaces the persona with the selected primary Agent prompt", () => {
    const prompt = composePrimaryAgentSystemPrompt(
      { primaryAgentPrompt: "You are a meticulous reviewer." },
      "base instructions",
    );
    expect(prompt).toContain("You are a meticulous reviewer.");
    expect(prompt).not.toContain("base instructions");
  });

  it("appends session additions after the persona", () => {
    const prompt = composePrimaryAgentSystemPrompt({
      primaryAgentPrompt: "Custom persona.",
      append: "Project instructions.",
    });
    expect(prompt).toBe("Custom persona.\n\nProject instructions.");
  });

  it("falls back to the builtin default prompt", () => {
    expect(composePrimaryAgentSystemPrompt()).toBe(DEFAULT_RUNTIME_SYSTEM_PROMPT);
  });
});
