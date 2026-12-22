/**
 * Delegation execution constants shared by the runtime and launch paths:
 * provider-binding keys and the bounds that keep a delegation chain cheap
 * and predictable. These describe running delegations (execution records,
 * resumable chains, concurrency), not agent definitions — there is
 * deliberately no definition shape, parser, or catalog here.
 */

/**
 * Key of one resolved model pin. Electron main resolves each distinct pin
 * once and hands the sidecar a map under these keys; the runtime looks a
 * delegate's provider up by the same key, so an unresolvable pin is a
 * missing entry rather than a silent fallback to the session model.
 */
export function agentModelKey(pin: { providerId: string; modelId: string }): string {
  return `${pin.providerId}/${pin.modelId}`;
}

/** Running delegates per session, across batches and chain depths. */
export const MAX_AGENT_CONCURRENCY = 10;

/**
 * Distinct pinned providers resolved for one delegation catalog, capped
 * because each one is a live client in the sidecar.
 */
export const MAX_AGENT_PINNED_PROVIDERS = 8;

/** Chains listed per agent name in the parent's continuation prompt block.
 * Bounds the listing only: every retained chain stays addressable by
 * `Task(resume)` regardless of how many exist. */
export const MAX_RESUMABLE_CHAINS_PER_AGENT = 2;

/** Files listed per chain in the parent's resumable-session prompt block. */
export const MAX_RESUMABLE_LISTED_FILES = 8;
