import {
  delegationRunsForRead,
  normalizeSessionHistoryScope,
  projectChildPayloadsForRead,
  projectChildFactsForRead,
  runtimeProjectionForRead,
  type SessionHistoryScope,
} from "@pi-desktop/shared";

/** Which transport answers a `session.get` read. */
export type SessionHistoryBackend = "host" | "native" | "remote";

/**
 * The scope a backend read may carry.
 *
 * Only the local host implements scoped history. Native Pi sessions and remote
 * hosts answer the legacy physical transcript and cannot select a scope, so the
 * field is dropped before the request leaves the main process. Dropping it is
 * deliberate and visible: the answer then carries no scope echo, and the
 * renderer keeps its legacy behavior instead of filtering rows the backend did
 * send — a silent filter would hide delegate rows a legacy host legitimately
 * returned.
 */
export function historyScopeForBackend(
  scope: unknown,
  backend: SessionHistoryBackend,
): SessionHistoryScope | undefined {
  if (backend !== "host") return undefined;
  return normalizeSessionHistoryScope(scope);
}

/** The request field to spread into a `session.get` call. */
export function historyScopeForwarding(
  scope: unknown,
  backend: SessionHistoryBackend,
): { historyScope?: SessionHistoryScope } {
  const resolved = historyScopeForBackend(scope, backend);
  return resolved ? { historyScope: resolved } : {};
}

/**
 * The reduced-child-payload opt-in a backend read may carry.
 *
 * Only the local host reduces child payloads, and only for a bounded latest
 * main read (see `projectChildPayloadsForRead`). Native and remote answers
 * keep the full projection, so the field is dropped here exactly like the
 * scope: an extra opt-in on any other transport or read shape is ineffective
 * rather than silently changing what that answer means.
 */
export function projectChildPayloadsForwarding(
  request: {
    projectChildPayloads?: unknown;
    historyScope?: unknown;
    messageLimit?: unknown;
    messageBefore?: unknown;
    messageAround?: unknown;
    announceOrder?: unknown;
  },
  backend: SessionHistoryBackend,
): { projectChildPayloads?: true } {
  if (backend !== "host") return {};
  return projectChildPayloadsForRead(request) ? { projectChildPayloads: true } : {};
}

/**
 * The child-run-facts display-projection opt-in a backend read may carry:
 * the `projectChildPayloadsForwarding` rule over `projectChildFactsForRead`.
 * Only the local host applies it, only on a bounded latest main read;
 * native/remote and every other shape drop the field here.
 */
export function projectChildFactsForwarding(
  request: {
    projectChildFacts?: unknown;
    historyScope?: unknown;
    messageLimit?: unknown;
    messageBefore?: unknown;
    messageAround?: unknown;
    announceOrder?: unknown;
  },
  backend: SessionHistoryBackend,
): { projectChildFacts?: true } {
  if (backend !== "host") return {};
  return projectChildFactsForRead(request) ? { projectChildFacts: true } : {};
}

/**
 * The runtime cold-start projection opt-in a backend read may carry: the
 * `runtimeProjectionForRead` rule. Only the local host applies it, only on
 * the ordinary unbounded, unscoped read; native/remote and every other
 * shape drop the field here. The renderer never sends it — the runtime
 * sidecar's cold-start load reaches the host directly — but an IPC read
 * that carries it is fenced exactly like the other opt-ins.
 */
export function runtimeProjectionForwarding(
  request: {
    runtimeProjection?: unknown;
    historyScope?: unknown;
    messageLimit?: unknown;
    messageBefore?: unknown;
    messageAround?: unknown;
    announceOrder?: unknown;
    contentLimit?: unknown;
  },
  backend: SessionHistoryBackend,
): { runtimeProjection?: true } {
  if (backend !== "host") return {};
  return runtimeProjectionForRead(request) ? { runtimeProjection: true } : {};
}

/**
 * The independent-delegation-records opt-in a backend read may carry.
 *
 * It never rides alone and never widens the carrier's shape: it forwards
 * only when the carrier it accompanies is itself forwarded — alongside an
 * eligible `projectChildFacts` on a bounded latest main read, or alongside
 * an eligible `runtimeProjection` on the unbounded unscoped cold-start
 * read the runtime sidecar sends. Only the local host honours it;
 * native/remote drop it here like every other opt-in, and an older host
 * simply ignores the field and answers the legacy span.
 */
export function delegationRunsForwarding(
  request: {
    delegationRuns?: unknown;
    projectChildFacts?: unknown;
    runtimeProjection?: unknown;
    historyScope?: unknown;
    messageLimit?: unknown;
    messageBefore?: unknown;
    messageAround?: unknown;
    announceOrder?: unknown;
    contentLimit?: unknown;
  },
  backend: SessionHistoryBackend,
): { delegationRuns?: true } {
  if (backend !== "host") return {};
  return delegationRunsForRead(request) ? { delegationRuns: true } : {};
}
