import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hasTrustRequiringProjectResources } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { nativePiProjectTrustRequired } from "./native-pi-trust.js";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function project(): string {
  const root = mkdtempSync(join(tmpdir(), "pi-desktop-native-trust-"));
  roots.push(root);
  return root;
}

describe("nativePiProjectTrustRequired", () => {
  it("ignores a retired SYSTEM.md on its own", () => {
    const cwd = project();
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "SYSTEM.md"), "RETIRED-PERSONA");

    expect(nativePiProjectTrustRequired(cwd)).toBe(false);

    // The seam this mirrors: pi's own check still counts SYSTEM.md, so the
    // adapter must compute its requirement itself rather than inherit it.
    expect(hasTrustRequiringProjectResources(cwd)).toBe(true);
  });

  it.each([
    "settings.json",
    "mcp.json",
    "extensions",
    "skills",
    "prompts",
    "themes",
    "APPEND_SYSTEM.md",
  ])("still requires trust for a loaded .pi/%s", (entry) => {
    const cwd = project();
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", entry), entry.endsWith(".md") ? "text" : "{}");

    expect(nativePiProjectTrustRequired(cwd)).toBe(true);
    expect(hasTrustRequiringProjectResources(cwd)).toBe(true);
  });

  it("requires trust for an ancestor .agents/skills directory", () => {
    const root = project();
    const cwd = join(root, "nested", "project");
    mkdirSync(join(root, ".agents", "skills"), { recursive: true });
    mkdirSync(cwd, { recursive: true });
    // A home unrelated to this tree, so the exclusion below cannot apply.
    const homeDir = join(root, "home");

    expect(nativePiProjectTrustRequired(cwd, homeDir)).toBe(true);
    expect(hasTrustRequiringProjectResources(cwd)).toBe(true);
  });

  it("treats the user's own global .agents/skills as trusted", () => {
    const homeDir = project();
    const cwd = join(homeDir, "work");
    mkdirSync(join(homeDir, ".agents", "skills"), { recursive: true });
    mkdirSync(cwd, { recursive: true });

    expect(nativePiProjectTrustRequired(cwd, homeDir)).toBe(false);
  });

  it("does not require trust for a project without gated resources", () => {
    const cwd = project();
    expect(nativePiProjectTrustRequired(cwd)).toBe(false);
  });
});
