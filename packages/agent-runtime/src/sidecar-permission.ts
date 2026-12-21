import {
  isGlobalPermissionMode,
  resolveEffectivePermissionMode,
  type GlobalPermissionMode,
} from "@pi-desktop/shared";

/** Host-call shape the sidecar admission resolver reads through. */
export type PermissionHostCall = <T>(method: string, params?: unknown) => Promise<T>;

/**
 * Current-session permission ceiling read at subagent admission. An explicit
 * concrete persisted session mode (`ask`/`accept-edits`/`auto`) is the
 * ceiling and never needs the global default; `inherit`, an unset mode, or
 * any value the session does not name resolves through the global default
 * (`defaultPermissionMode` on the settings projection), failing closed to
 * `ask` when neither source names a concrete mode.
 */
export async function resolveAdmittedSessionPermissionScope(
  callHost: PermissionHostCall,
  sessionId: string,
): Promise<GlobalPermissionMode> {
  const detail = await callHost<{ session?: { permissionMode?: unknown } | null }>("session.get", {
    id: sessionId,
  });
  const sessionMode = detail?.session?.permissionMode;
  if (isGlobalPermissionMode(sessionMode)) return sessionMode;
  const settings = await callHost<{ defaultPermissionMode?: unknown }>("settings.get");
  return resolveEffectivePermissionMode(sessionMode, settings?.defaultPermissionMode);
}
