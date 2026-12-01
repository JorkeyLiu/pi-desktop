/**
 * Project-trust requirement for the ADE-owned native pi adapter.
 *
 * pi's `hasTrustRequiringProjectResources()` answers one boolean for the whole
 * fixed set of project-local resources it knows, and that set still contains
 * `SYSTEM.md`. Desktop has retired `SYSTEM.md`: no entry point reads it, so a
 * project that holds only `.pi/SYSTEM.md` must not be reported as untrusted
 * (and therefore read-only) merely for a file nothing loads.
 *
 * The SDK exposes no typed way to ask "the same check minus one entry", and its
 * package must not be patched, so the requirement is computed here with the
 * identical discovery rule over the *remaining* resources: every trust-gated
 * `.pi` entry pi still loads (`settings.json`, `mcp.json`, `extensions`,
 * `skills`, `prompts`, `themes`, `APPEND_SYSTEM.md`) and ancestor
 * `.agents/skills`, excluding the user's own global `~/.agents/skills`.
 *
 * Trust is never bypassed: the session still refuses to prompt unless
 * `ProjectTrustStore` reports `true` whenever this returns `true`, and the
 * loaded extension/skill/APPEND boundaries are unchanged.
 */
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

/**
 * The trust-gated project resources pi still loads. `SYSTEM.md` is deliberately
 * absent: it is retired and never read by any ADE entry point.
 */
const TRUST_REQUIRING_PROJECT_RESOURCES = [
  "settings.json",
  "mcp.json",
  "extensions",
  "skills",
  "prompts",
  "themes",
  "APPEND_SYSTEM.md",
] as const;

function canonicalize(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/**
 * True when this project holds a project-local resource whose loading still
 * requires trust. A retired `SYSTEM.md` alone does not count.
 */
export function nativePiProjectTrustRequired(
  cwd: string,
  homeDir: string = process.env.HOME || homedir(),
): boolean {
  let currentDir = canonicalize(cwd);
  const configDir = join(currentDir, CONFIG_DIR_NAME);
  if (
    TRUST_REQUIRING_PROJECT_RESOURCES.some((entry) =>
      existsSync(join(configDir, entry)),
    )
  ) {
    return true;
  }
  // The user's own skills directory is a trusted global resource even when the
  // project lives inside $HOME, exactly as pi treats it.
  const userAgentsSkillsDir = join(canonicalize(homeDir), ".agents", "skills");
  while (true) {
    const agentsSkillsDir = join(currentDir, ".agents", "skills");
    if (agentsSkillsDir !== userAgentsSkillsDir && existsSync(agentsSkillsDir)) {
      return true;
    }
    const parentDir = dirname(currentDir);
    if (parentDir === currentDir) return false;
    currentDir = parentDir;
  }
}
