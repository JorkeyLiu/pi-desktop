import {
  isGlobalPermissionMode,
  PERMISSION_MODES,
  resolveEffectivePermissionMode,
  type GlobalPermissionMode,
  type PermissionMode,
} from "@pi-desktop/shared";

/** Host-call shape the sidecar admission resolver reads through. */
export type PermissionHostCall = <T>(method: string, params?: unknown) => Promise<T>;

/**
 * Current-session permission ceiling read at subagent admission. The
 * persisted session mode comes from the narrow `session.getPermissionMode`
 * read (one index column; the transcript is never loaded). An explicit
 * concrete persisted session mode (`ask`/`accept-edits`/`auto`) is the
 * ceiling and never needs the global default; `inherit` resolves through
 * the global default (`defaultPermissionMode` on the settings projection).
 *
 * The narrow read is an authority boundary, so its answer is validated
 * strictly: a missing session, a host failure, or any value outside the
 * persisted mode vocabulary rejects the caller's admission instead of
 * falling back to the global default. Only a validated `inherit` may
 * reach the settings read, and when the settings projection names no
 * concrete default the result fails closed to `ask`.
 */
export async function resolveAdmittedSessionPermissionScope(
  callHost: PermissionHostCall,
  sessionId: string,
): Promise<GlobalPermissionMode> {
  const detail = await callHost<{ permissionMode?: unknown } | null>("session.getPermissionMode", {
    sessionId,
  });
  const sessionMode = detail?.permissionMode;
  if (!(PERMISSION_MODES as readonly unknown[]).includes(sessionMode)) {
    throw new Error(
      `session permission mode read returned no valid persisted mode for session ${sessionId}`,
    );
  }
  if (isGlobalPermissionMode(sessionMode)) return sessionMode;
  const settings = await callHost<{ defaultPermissionMode?: unknown }>("settings.get");
  return resolveEffectivePermissionMode(sessionMode as PermissionMode, settings?.defaultPermissionMode);
}
