/**
 * The one side-effect-free idle-boundary judgment shared by the main
 * runtime and a delegating subagent run.
 *
 * At an idle boundary a run either has executable admitted input it must
 * drain itself, or it may hand the boundary to the existing delegation
 * machinery to resolve (reports/heartbeats/settle), or it is simply done.
 * This core only names that choice. It never claims, waits, retries,
 * falls back between models, or reads any queue: every effectful step —
 * and every guard that decides whether the inputs are true at all
 * (cancellation, terminal error, steering acceptance, run-end
 * suppression, provider-retry and model fallback) — stays with the
 * caller that owns it, outside this decision.
 *
 * `canResolveDelegations` means only that a delegation boundary exists
 * to resolve; it does not mean a report is present or a delegate is
 * active. Resolving it (including a resolution that finds nothing) is
 * the caller's existing mechanism, called at most once per boundary.
 */
export type IdleBoundaryDecision = "continue" | "resolve-delegations" | "complete";

export function decideIdleBoundary(input: {
  hasExecutableInput: boolean;
  canResolveDelegations: boolean;
}): IdleBoundaryDecision {
  if (input.hasExecutableInput) return "continue";
  if (input.canResolveDelegations) return "resolve-delegations";
  return "complete";
}
