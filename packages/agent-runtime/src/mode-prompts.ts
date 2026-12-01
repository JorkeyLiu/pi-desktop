/**
 * Primary Agent persona composition.
 *
 * The harness is the same open Agent for every session; the only per-session
 * persona is the user-owned primary Agent prompt selected at launch. It
 * replaces only the product persona block: the runtime's operational rules
 * (tool guidance, collaboration, scratch and delegation mechanics) always
 * stay in the composed prompt. There are no mode branches and no file-based
 * persona layer (`SYSTEM.md` is retired), so an absent or blank prompt means
 * the original builtin product persona and nothing else.
 */
import { BUILTIN_PRIMARY_AGENT_PROMPT } from "@pi-desktop/shared";

/**
 * The builtin product persona. Re-exported under its historical name for
 * existing imports; the text itself lives once, in the shared constant every
 * entry point (Desktop, headless CLI, native pi adapter) resolves.
 */
export const DEFAULT_RUNTIME_SYSTEM_PROMPT = BUILTIN_PRIMARY_AGENT_PROMPT;

export type PrimaryAgentPromptOptions = {
  /**
   * Resolved primary Agent persona for this session, already made explicit by
   * the launcher. Absent/blank falls back to the builtin product persona.
   */
  primaryAgentPrompt?: string;
};

/**
 * Compose the persona block from a single selected primary Agent prompt while
 * preserving the common runtime/tool instructions carried by `basePrompt`.
 */
export function composePrimaryAgentSystemPrompt(
  options: PrimaryAgentPromptOptions = {},
  basePrompt = DEFAULT_RUNTIME_SYSTEM_PROMPT,
): string {
  return options.primaryAgentPrompt?.trim() || basePrompt.trim();
}
