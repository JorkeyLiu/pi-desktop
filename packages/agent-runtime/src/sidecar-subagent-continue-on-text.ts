/**
 * Live propagation of the continue-on-text setting.
 *
 * `sidecar.configure` carries the persisted value after a settings save; each
 * live runtime replaces its session base through the setter, and delegates
 * spawned afterwards inherit it. A payload without the field leaves every
 * session untouched, so an unrelated save never churns a running session's
 * termination rules.
 */

/** Minimal surface the configure pathway needs from a live runtime. */
export type ContinueOnTextConfigurableRuntime = {
  setSubagentContinueOnText: (input?: boolean | null) => void;
};

/**
 * Apply a `sidecar.configure` payload to every live runtime.
 *
 * Field-absent means untouched; field-present replaces the session base
 * through the runtime's live setter. Disposed entries are pruned so a stale
 * session never blocks the rest.
 *
 * Returns true when at least one runtime was updated.
 */
export function applySubagentContinueOnTextConfigure(
  runtimes: Map<string, ContinueOnTextConfigurableRuntime>,
  params: unknown,
): boolean {
  if (!params || typeof params !== "object" || !("subagentContinueOnText" in params)) {
    return false;
  }
  const continueOnText = (
    params as { subagentContinueOnText?: boolean | null }
  ).subagentContinueOnText;
  let applied = false;
  for (const [sessionId, runtime] of [...runtimes.entries()]) {
    try {
      runtime.setSubagentContinueOnText(continueOnText);
      applied = true;
    } catch (error) {
      if (error instanceof Error && error.message === "runtime disposed") {
        runtimes.delete(sessionId);
        continue;
      }
      throw error;
    }
  }
  return applied;
}
