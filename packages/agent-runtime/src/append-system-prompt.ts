/**
 * User-owned additive prompt file: `APPEND_SYSTEM.md` only.
 *
 * The persona always comes from the primary Agent selected at launch, so
 * `SYSTEM.md` is retired: this module never discovers, reads, replaces, or
 * falls back to it, and there is no compatibility switch that restores it.
 * `APPEND_SYSTEM.md` stays additive at its historical place — after the
 * composed platform/operational rules and before the project instruction
 * chain — and keeps pi's discovery shape: `<workspace>/.pi/APPEND_SYSTEM.md`
 * (project) wins over `~/.pi/agent/APPEND_SYSTEM.md` (global), a
 * whitespace-only file counts as absent, and each file is capped at 64 KiB.
 *
 * Both the Desktop launch path and the native pi adapter load the file
 * through this single module, so the two entries never drift. Native callers
 * hand the resolved text to pi's `DefaultResourceLoader` as an explicit
 * append source, which stops the SDK from running its own discovery (and
 * therefore from ever touching the retired `SYSTEM.md`).
 */

import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const MAX_PROMPT_BYTES = 64 * 1024;

const APPEND_SYSTEM_PROMPT_FILE = "APPEND_SYSTEM.md";

export type AppendSystemPromptDirs = {
  project?: string;
  global: string;
};

/** Project layer first, then the user's global layer. */
export function appendSystemPromptDirs(
  workspaceRoot: string | null | undefined,
): AppendSystemPromptDirs {
  return {
    ...(workspaceRoot?.trim() ? { project: join(workspaceRoot.trim(), ".pi") } : {}),
    global: join(homedir(), ".pi", "agent"),
  };
}

/** Cut a prompt at the byte budget without splitting a code point. */
function limitUtf8(content: string, maxBytes: number): string {
  if (Buffer.byteLength(content, "utf8") <= maxBytes) return content;
  let bytes = 0;
  let end = 0;
  for (const char of content) {
    const charBytes = Buffer.byteLength(char, "utf8");
    if (bytes + charBytes > maxBytes) break;
    bytes += charBytes;
    end += char.length;
  }
  return content.slice(0, end);
}

/** Project wins over global; a whitespace-only file counts as absent. */
async function readAppendSystemPrompt(
  dirs: AppendSystemPromptDirs,
): Promise<string | undefined> {
  for (const dir of [dirs.project, dirs.global]) {
    if (!dir) continue;
    try {
      const content = (
        await readFile(join(dir, APPEND_SYSTEM_PROMPT_FILE), "utf8")
      ).trim();
      if (content) return limitUtf8(content, MAX_PROMPT_BYTES);
    } catch {
      // Missing or unreadable files are an expected state; fall through to
      // the next layer instead of failing the launch.
    }
  }
  return undefined;
}

/**
 * Resolve the additive user instructions for a workspace, or `undefined`
 * when neither layer holds one. `dirs` is injectable so tests can point both
 * layers at synthetic directories instead of the developer's real home.
 */
export async function loadAppendSystemPrompt(
  workspaceRoot?: string | null,
  dirs?: AppendSystemPromptDirs,
): Promise<string | undefined> {
  return readAppendSystemPrompt(dirs ?? appendSystemPromptDirs(workspaceRoot));
}
