import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));

/** Shipped composition surface: every module the package publishes. */
function entryFiles(): string[] {
  const files: string[] = [];
  const scan = (dir: string) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      if (name.isDirectory()) {
        scan(join(dir, name.name));
      } else if (name.isFile() && name.name.endsWith(".ts") && !name.name.endsWith(".test.ts")) {
        files.push(join(dir, name.name));
      }
    }
  };
  scan(here);
  return files.sort();
}

describe("dead Plan paths stay removed", () => {
  it("no shipped host-runtime module invokes a removed plans.* host RPC", () => {
    const files = entryFiles();
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      expect(src, `${file} must not invoke a removed plans.* host RPC`).not.toMatch(
        /["'`]plans\.[A-Za-z]+/,
      );
    }
  });

  it("the sidecar proxy allowlist admits no plans.* host method", () => {
    const src = readFileSync(join(here, "agent-sidecar.ts"), "utf8");
    expect(src).not.toMatch(/["'`]plans\.[A-Za-z]+/);
  });

  it("the package publishes no plan-dispatch surface", () => {
    const index = readFileSync(join(here, "index.ts"), "utf8");
    expect(index).not.toMatch(/plan-dispatch|plan-execution/i);
  });
});
