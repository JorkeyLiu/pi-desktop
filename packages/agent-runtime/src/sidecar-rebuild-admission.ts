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

/** The runtime capabilities admission needs. */
export type RebuildTarget = {
  rebuildContext: () => Promise<boolean>;
};

/** The inverse operation's capability; a runtime with a rebuild has an undo. */
export type UndoTarget = {
  undoContextRebuild: () => Promise<boolean>;
};

/**
 * Admit a task-flow rebuild against the session's already-running runtime, or
 * launch one through `create` when the session has none.
 *
 * Returns the acceptance flag the RPC reports: `true` means the request is
 * queued or installed, never that a checkpoint was written.
 */
export async function admitTaskFlowRebuild<T extends RebuildTarget>(
  runtimes: ReadonlyMap<string, T>,
  sessionId: string,
  create: () => Promise<T>,
): Promise<{ runtime: T; accepted: boolean }> {
  const runtime = runtimes.get(sessionId) ?? (await create());
  return { runtime, accepted: await runtime.rebuildContext() };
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
