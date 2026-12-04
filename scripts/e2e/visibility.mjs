/**
 * Shared E2E window-visibility policy for every Electron launcher.
 *
 * Automated runs are hidden by default. `PI_E2E=1` identifies the run to the
 * production main process (see
 * `apps/desktop/electron/main/bootstrap/e2e-window-visibility.ts`), and
 * `PI_E2E_SHOW=1` is the single deliberate opt-in for a suite that asserts
 * native window behavior.
 *
 * A developer's shell may already export `PI_E2E_SHOW`; `e2eEnv()` strips it
 * unless the caller asks for visibility explicitly, so an unrelated suite can
 * never become visible by inheritance. Visible suites must state the reason
 * their assertions need a real window.
 */

export const E2E_MODE_ENV = "PI_E2E";
export const E2E_SHOW_ENV = "PI_E2E_SHOW";

/**
 * Environment for an Electron child process.
 *
 * @param {NodeJS.ProcessEnv} [inherited]
 * @param {{ visible?: { reason: string } }} [options]
 *   `visible` opts this run into a real window; `reason` documents the native
 *   assertion that needs it.
 */
export function e2eEnv(inherited = process.env, options = {}) {
  const env = { ...inherited };
  env[E2E_MODE_ENV] = "1";
  delete env[E2E_SHOW_ENV];
  if (options.visible) {
    if (typeof options.visible.reason !== "string" || options.visible.reason.trim() === "") {
      throw new Error("a visible E2E run must state the native assertion it needs");
    }
    env[E2E_SHOW_ENV] = "1";
  }
  return env;
}

/**
 * Fixture-window visibility. Embedded `main.cjs` snippets cannot import this
 * module, so they read the same two variables directly; the launcher that
 * spawns them must have built the environment with `e2eEnv()`.
 */
export function e2eWindowVisible(env = process.env) {
  return env[E2E_MODE_ENV] === "1" && env[E2E_SHOW_ENV] === "1";
}
