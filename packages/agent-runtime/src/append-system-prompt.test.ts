import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Record every path this module asks `node:fs/promises` to read, so a test can
// prove the retired `SYSTEM.md` is never opened — not merely overridden.
const { readPaths } = vi.hoisted(() => ({ readPaths: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    readFile: (path: Parameters<typeof actual.readFile>[0], options: never) => {
      readPaths.push(String(path));
      return actual.readFile(path, options);
    },
  };
});

import {
  appendSystemPromptDirs,
  loadAppendSystemPrompt,
} from "./append-system-prompt.js";

const roots: string[] = [];

beforeEach(() => {
  readPaths.splice(0);
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture(options: { project?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-desktop-append-prompt-"));
  roots.push(root);
  const project = join(root, "project");
  const projectPi = join(project, ".pi");
  const globalDir = join(root, "global-agent");
  mkdirSync(projectPi, { recursive: true });
  mkdirSync(globalDir, { recursive: true });
  return {
    root,
    project,
    projectPi,
    globalDir,
    dirs: {
      ...(options.project === false ? {} : { project: projectPi }),
      global: globalDir,
    },
  };
}

describe("loadAppendSystemPrompt", () => {
  it("loads APPEND_SYSTEM.md from the project layer", async () => {
    const f = fixture();
    writeFileSync(join(f.projectPi, "APPEND_SYSTEM.md"), "  Project appendix.  \n");
    expect(await loadAppendSystemPrompt(f.project, f.dirs)).toBe("Project appendix.");
  });

  it("prefers the project layer over the global one", async () => {
    const f = fixture();
    writeFileSync(join(f.projectPi, "APPEND_SYSTEM.md"), "project");
    writeFileSync(join(f.globalDir, "APPEND_SYSTEM.md"), "global");
    expect(await loadAppendSystemPrompt(f.project, f.dirs)).toBe("project");
  });

  it("falls back to the global layer", async () => {
    const f = fixture({ project: false });
    writeFileSync(join(f.globalDir, "APPEND_SYSTEM.md"), "global");
    expect(await loadAppendSystemPrompt(undefined, f.dirs)).toBe("global");
  });

  it("treats a whitespace-only file as absent", async () => {
    const f = fixture();
    writeFileSync(join(f.projectPi, "APPEND_SYSTEM.md"), "   \n\t\n");
    writeFileSync(join(f.globalDir, "APPEND_SYSTEM.md"), "global");
    expect(await loadAppendSystemPrompt(f.project, f.dirs)).toBe("global");
  });

  it("returns undefined when neither layer holds instructions", async () => {
    const f = fixture();
    expect(await loadAppendSystemPrompt(f.project, f.dirs)).toBeUndefined();
  });

  it("caps the content at 64 KiB without splitting a code point", async () => {
    const f = fixture();
    // Four-byte characters keep the byte budget from landing on a boundary.
    const body = "🧪".repeat(20_000);
    writeFileSync(join(f.projectPi, "APPEND_SYSTEM.md"), body);
    const loaded = await loadAppendSystemPrompt(f.project, f.dirs);
    expect(loaded).toBeDefined();
    expect(Buffer.byteLength(loaded!, "utf8")).toBeLessThanOrEqual(64 * 1024);
    expect(body.startsWith(loaded!)).toBe(true);
    expect(loaded!.endsWith("\uFFFD")).toBe(false);
  });
});

describe("SYSTEM.md retirement", () => {
  it("never reads a global or project SYSTEM.md", async () => {
    const f = fixture();
    writeFileSync(join(f.globalDir, "SYSTEM.md"), "GLOBAL-PERSONA-SENTINEL");
    writeFileSync(join(f.projectPi, "SYSTEM.md"), "PROJECT-PERSONA-SENTINEL");
    expect(await loadAppendSystemPrompt(f.project, f.dirs)).toBeUndefined();
    expect(readPaths.filter((path) => /\/SYSTEM\.md$/.test(path))).toEqual([]);
    expect(readPaths.some((path) => path.endsWith("APPEND_SYSTEM.md"))).toBe(true);
  });

  it("carries only APPEND_SYSTEM.md when both files exist", async () => {
    const f = fixture();
    writeFileSync(join(f.projectPi, "SYSTEM.md"), "PROJECT-PERSONA-SENTINEL");
    writeFileSync(join(f.projectPi, "APPEND_SYSTEM.md"), "appendix");
    const loaded = await loadAppendSystemPrompt(f.project, f.dirs);
    expect(loaded).toBe("appendix");
    expect(loaded).not.toContain("SENTINEL");
    expect(readPaths.filter((path) => /\/SYSTEM\.md$/.test(path))).toEqual([]);
  });
});

describe("appendSystemPromptDirs", () => {
  it("omits the project layer for a blank workspace root", () => {
    expect(appendSystemPromptDirs(null).project).toBeUndefined();
    expect(appendSystemPromptDirs("  ").project).toBeUndefined();
  });

  it("points the project layer at <workspace>/.pi", () => {
    expect(appendSystemPromptDirs("/w").project).toBe(join("/w", ".pi"));
  });
});
