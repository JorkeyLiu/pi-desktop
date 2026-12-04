/**
 * E2E window visibility policy.
 *
 * Automated Electron runs must not open native windows unless the test is
 * actually asserting native window behavior (focus, fullscreen, minimize,
 * hit-testing). `PI_E2E=1` marks a run as automated; `PI_E2E_SHOW=1` is the one
 * deliberate opt-in for a suite that needs a real visible window.
 *
 * The shared launcher policy in `scripts/e2e/visibility.mjs` sets `PI_E2E` and
 * strips any inherited `PI_E2E_SHOW`, so an unrelated suite never becomes
 * visible because of the developer's environment. This module is the single
 * main-process reader of that policy: every path that could reveal the main
 * window goes through `revealMainWindow`.
 */

export type E2EVisibilityEnv = {
  PI_E2E?: string;
  PI_E2E_SHOW?: string;
};

export type MainWindowRevealTarget = {
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
};

/** True when this process is an automated run that must stay hidden. */
export function hidesWindowsForE2E(env: E2EVisibilityEnv): boolean {
  return env.PI_E2E === "1" && env.PI_E2E_SHOW !== "1";
}

/** The one decision behind every main-window reveal path. */
export function shouldRevealMainWindow(env: E2EVisibilityEnv): boolean {
  return !hidesWindowsForE2E(env);
}

/**
 * Reveal the main window when the run allows it. Returns whether the window
 * was revealed, so callers can keep follow-up work (e.g. `moveTop`) consistent.
 *
 * In a hidden E2E run nothing touches native visibility: no restore, show, or
 * focus. The window stays alive and its renderer keeps running; tests drive it
 * through webContents, IPC, and capturePage instead.
 */
export function revealMainWindow(
  window: MainWindowRevealTarget,
  env: E2EVisibilityEnv,
): boolean {
  if (!shouldRevealMainWindow(env)) return false;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  return true;
}
