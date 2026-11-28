/**
 * Primary Agent persona composition.
 *
 * The harness is the same open Agent for every session; the only per-session
 * persona is the user-owned primary Agent prompt selected at launch. It
 * replaces only the product persona block: the runtime's operational rules
 * (tool guidance, collaboration, scratch and delegation mechanics) always
 * stay in the composed prompt. There are no mode branches.
 */
export const DEFAULT_RUNTIME_SYSTEM_PROMPT =
  "You are PI-Desktop, a coding agent. Answer in the user's language. Be concise, direct, and actionable.";

export type PrimaryAgentPromptOptions = {
  /**
   * Resolved primary Agent persona for this session. The builtin default is
   * {@link DEFAULT_RUNTIME_SYSTEM_PROMPT}; a user-owned Markdown file
   * shadows it by id. Absent/blank falls back to the builtin.
   */
  primaryAgentPrompt?: string;
  /**
   * Append-only session additions (custom APPEND_SYSTEM.md, optional tools,
   * project instructions, memory, resumable delegation state), already
   * joined by the caller.
   */
  append?: string;
};

/**
 * Compose the persona replacement from a single selected primary Agent
 * prompt while preserving the common runtime/tool instructions carried by
 * `basePrompt`.
 */
export function composePrimaryAgentSystemPrompt(
  options: PrimaryAgentPromptOptions = {},
  basePrompt = DEFAULT_RUNTIME_SYSTEM_PROMPT,
): string {
  const persona = options.primaryAgentPrompt?.trim() || basePrompt.trim();
  const append = options.append?.trim();
  return [persona, append].filter(Boolean).join("\n\n");
}
