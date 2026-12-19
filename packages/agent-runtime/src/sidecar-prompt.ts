/**
 * Forwarding of one `agent.prompt` payload from the wire to `runtime.prompt`.
 *
 * Electron main sends the model text as `content` and — only when the prompt
 * it persisted differs from that model text (a trailing `@path` fallback, a
 * restored auto-paste, a trim) — the stored text as `visibleText`. The model
 * text is never altered here. An empty `visibleText` is a real value (an
 * attachment-only prompt whose stored text is "") and survives; a missing or
 * non-string `visibleText` is a legacy caller and forwards nothing, so the
 * runtime falls back to the model text exactly as before.
 */
export type AgentPromptForwarding = {
  /** The exact model text from the wire, coerced as the sidecar always has. */
  text: string;
  /**
   * The stored prompt text, present only when it is a string different from
   * `text`. The runtime records this as the user's own words; `text` remains
   * what the model receives.
   */
  visibleText?: string;
  /**
   * The text a restored history is matched against to drop the current
   * prompt's already-persisted row: the visible text when one was forwarded
   * (the persisted row holds it), otherwise the model text. With a stable
   * user message id the restore path matches by id and this is unused.
   */
  restoreText: string;
};

export function resolveAgentPromptForwarding(params: {
  content?: unknown;
  visibleText?: unknown;
}): AgentPromptForwarding {
  const text = String(params.content ?? "");
  const visibleText =
    typeof params.visibleText === "string" && params.visibleText !== text
      ? params.visibleText
      : undefined;
  return {
    text,
    ...(visibleText !== undefined ? { visibleText } : {}),
    restoreText: visibleText ?? text,
  };
}
