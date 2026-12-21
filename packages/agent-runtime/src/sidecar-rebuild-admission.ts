import {
  DEFAULT_CONTEXT_REBUILD_MODE,
  isContextRebuildMode,
  type ContextRebuildMode,
} from "@pi-desktop/shared";

/**
 * Admission for `agent.rebuildContext`.
 *
 * A rebuild is queued, never run inline: the runtime installs the checkpoint
 * at its own next safe boundary. Admission therefore reuses the session's live
 * runtime exactly as it is — including mid-turn — instead of routing through
 * the launch path, whose busy guard refuses an active turn and whose config
 * comparison can relaunch the runtime. Runtime identity, the provider/launch
 * binding, and the running turn all survive the request untouched; only a
 * session that has not launched yet creates a runtime, and that one is idle by
 * construction.
 */

/**
 * Resolve the requested rebuild projection.
 *
 * `rebuildMode` arrives from Electron main or the Host runtime and is never
 * carried in `mode`: that field is the deprecated Agent identity echo of the
 * launch payload. An absent value keeps the durable default; an unknown value
 * is refused instead of silently installing a projection the caller did not
 * ask for.
 */
export function parseContextRebuildMode(value: unknown): ContextRebuildMode {
  if (value === undefined || value === null) return DEFAULT_CONTEXT_REBUILD_MODE;
  if (isContextRebuildMode(value)) return value;
  throw Object.assign(new Error(`unknown context rebuild mode: ${String(value)}`), {
    rpcCode: -32602,
    errorCode: "INVALID_ARGUMENT",
  });
}

/**
 * Resolve the optional rebuild anchor.
 *
 * Absent keeps today's tail behavior. A present non-string value is refused
 * as invalid params instead of being coerced; a string is passed through
 * untouched — whether it names a message in the session's source window is
 * decided by the runtime at apply time.
 */
export function parseContextRebuildAnchor(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string" && value.length > 0) return value;
  throw Object.assign(new Error("anchorMessageId must be a non-empty string when present"), {
    rpcCode: -32602,
    errorCode: "INVALID_ARGUMENT",
  });
}

/** The runtime capabilities admission needs. */
export type RebuildTarget = {
  rebuildContext: (mode?: ContextRebuildMode, anchorMessageId?: string) => Promise<boolean>;
};

/** The inverse operation's capability; a runtime with a rebuild has an undo. */
export type UndoTarget = {
  undoContextRebuild: () => Promise<boolean>;
};

/**
 * Admit a task-context rebuild of the requested mode against the session's
 * already-running runtime, or launch one through `create` when the session has
 * none.
 *
 * Returns the acceptance flag the RPC reports: `true` means the request is
 * queued or installed, never that a checkpoint was written.
 */
export async function admitTaskFlowRebuild<T extends RebuildTarget>(
  runtimes: ReadonlyMap<string, T>,
  sessionId: string,
  create: () => Promise<T>,
  mode: ContextRebuildMode = DEFAULT_CONTEXT_REBUILD_MODE,
  anchorMessageId?: string,
): Promise<{ runtime: T; accepted: boolean }> {
  const runtime = runtimes.get(sessionId) ?? (await create());
  return { runtime, accepted: await runtime.rebuildContext(mode, anchorMessageId) };
}

/**
 * Admit a context undo with the same rules: queue on the live runtime, and only
 * launch when the session never started. The reply reports acceptance, not that
 * the inverse checkpoint was installed.
 */
export async function admitContextUndo<T extends UndoTarget>(
  runtimes: ReadonlyMap<string, T>,
  sessionId: string,
  create: () => Promise<T>,
): Promise<{ runtime: T; accepted: boolean }> {
  const runtime = runtimes.get(sessionId) ?? (await create());
  return { runtime, accepted: await runtime.undoContextRebuild() };
}
