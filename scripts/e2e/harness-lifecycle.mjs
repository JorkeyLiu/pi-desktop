// Shared lifecycle cleanup for the real-host E2E harnesses.
//
// Two harnesses (`scripts/e2e-scoped-history-real-host.mjs` and
// `scripts/e2e-session-actions-latency.mjs`) own the same shape of resources:
// a temporary root created by the harness itself, child processes it spawned
// (Electron, host-core, and host proxies reached through them), and a
// WebSocket. This module is the one place that decides how those are torn
// down, so the rules cannot drift between harnesses:
//
//   - Cleanup runs on every exit path the harness can structure: pass,
//     primary failure, setup failure before the main body, and a catchable
//     termination signal (SIGINT/SIGTERM/SIGHUP). `cleanup()` is idempotent.
//   - Registered stop steps run (in reverse registration order) and are
//     *awaited* before the owned temporary directory is removed. A step that
//     fails is reported and the directory is retained, never removed under a
//     possibly-live child. Only the exact directory this harness created is
//     ever removed — no name-prefix sweeping and no stale-directory deletion.
//   - Children are stopped by their own handle only (`child.kill` on the
//     spawned PID, SIGTERM then SIGKILL on timeout). There is no process
//     sweep, no process-group kill, and no `pkill` by name.
//   - Cleanup errors are observable: every failing step and a failing
//     removal are printed with the owned path, collected into the returned
//     outcome, and (via `noteCleanupOutcome`) turn an otherwise-clean run
//     into exit code 1. When the harness already has a primary failure the
//     cleanup errors are still printed but never replace it.
//   - Keeping the temporary directory is an explicit opt-in (`=1` only) and
//     the retained path is printed. Default is removal on pass and on fail.
//   - Once cleanup begins (pass, failure, or a caught signal) the launch
//     gate closes synchronously: `assertCanLaunch()` throws instead of
//     letting a racing relaunch (a restarted desktop, a fresh control
//     host) spawn a child that the in-flight cleanup snapshot would never
//     stop. Callers assert immediately before the synchronous `spawn` /
//     `Host.start()` call, with no `await` in between.
//   - `trackHost()` registers a one-shot host before it starts: concurrent
//     stop attempts share one in-flight stop, a successful stop
//     unregisters, and a failed stop stays registered so lifecycle
//     cleanup retries it — a retry failure fails the run and retains the
//     owned directory instead of dropping the last reference to a
//     possibly-live child.
//
// Signal semantics: the first caught signal runs cleanup, then the process
// exits with 128+signo (SIGINT 130, SIGTERM 143, SIGHUP 129), preserving the
// termination meaning instead of exiting 0. A second signal exits at once
// with the same code rather than hanging.
import { rm } from "node:fs/promises";

export function keepFlagEnabled(value) {
  return value === "1";
}

const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGTERM: 15 };

export function exitCodeForSignal(signal) {
  const number = SIGNAL_NUMBERS[signal];
  return number === undefined ? 1 : 128 + number;
}

function waitBriefly(promise, ms) {
  return new Promise((resolveWait) => {
    const timer = setTimeout(() => resolveWait(false), ms);
    timer.unref?.();
    promise.then(
      () => {
        clearTimeout(timer);
        resolveWait(true);
      },
      () => {
        clearTimeout(timer);
        resolveWait(true);
      },
    );
  });
}

/**
 * Stop one spawned child by its own handle: SIGTERM, await the exit event,
 * then SIGKILL after the grace period, await again. Resolves once the child
 * has exited; throws if it still has not, so the caller can retain (not
 * remove) anything the child may still hold. An already-exited child is a
 * no-op success — its `exit` event will never fire a second time.
 */
export async function stopChildProcess(
  child,
  { termSignal = "SIGTERM", termTimeoutMs = 8_000, killTimeoutMs = 3_000 } = {},
) {
  if (!child) return { exited: true, forced: false };
  if (child.exitCode !== null || child.signalCode !== null) {
    return { exited: true, forced: false };
  }
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  const problems = [];
  try {
    child.kill(termSignal);
  } catch (error) {
    problems.push(error);
  }
  if (await waitBriefly(exited, termTimeoutMs)) {
    return { exited: true, forced: false };
  }
  try {
    child.kill("SIGKILL");
  } catch (error) {
    problems.push(error);
  }
  if (await waitBriefly(exited, killTimeoutMs)) {
    return { exited: true, forced: true };
  }
  const pid = child.pid ?? "unknown";
  const detail = problems.map((error) => String(error?.message ?? error)).join("; ");
  throw new Error(
    `child pid ${pid} did not exit after ${termSignal} + SIGKILL${detail ? ` (${detail})` : ""}`,
  );
}

export class HarnessLifecycle {
  #steps = [];
  #cleanupPromise = null;
  #handlers = new Map();
  #signalExitStarted = false;
  #acceptingLaunches = true;

  constructor({ ownedDir = null, keep = false, label = "harness" } = {}) {
    this.ownedDir = ownedDir;
    this.keep = keep;
    this.label = label;
  }

  get acceptingLaunches() {
    return this.#acceptingLaunches;
  }

  get cleanupStarted() {
    return this.#cleanupPromise !== null;
  }

  /**
   * Synchronous launch gate. Throws once cleanup has begun, so a relaunch
   * racing an in-flight signal cleanup cannot spawn a child nobody will
   * stop. Assert immediately before the spawn/start call (no `await`
   * between the assert and the spawn) — that closes the setup race where
   * a signal lands while an earlier `await` (free port, handshake) is in
   * flight.
   */
  assertCanLaunch(what = "child process") {
    if (!this.#acceptingLaunches) {
      throw new Error(
        `refusing to launch ${what}: harness cleanup has already begun`,
      );
    }
  }

  /**
   * Register an async stop step. Steps run in reverse registration order.
   * Returns an unregister function: a successful one-shot stop removes its
   * own step so the final cleanup does not stop the same resource twice.
   * A step registered while cleanup is running (only possible before the
   * launch gate was checked by its caller) is still run before removal.
   */
  addStep(step, stepLabel = "step") {
    const entry = { step, stepLabel };
    this.#steps.push(entry);
    return () => {
      const index = this.#steps.indexOf(entry);
      if (index !== -1) this.#steps.splice(index, 1);
    };
  }

  /**
   * Track a `Host`-shaped child (`{ stop() }`): register its stop step
   * before `start()` is called, share one in-flight stop between the
   * caller's local stop and lifecycle cleanup, unregister on success,
   * and keep the registration (and the only reference) on failure so
   * cleanup retries it. The returned `stop()` is what local `finally`
   * blocks should await instead of `host.stop()` directly.
   */
  trackHost(host, stepLabel = "host") {
    let stopPromise = null;
    let registered = true;
    const stopOnce = () => {
      if (!stopPromise) {
        const attempt = (async () => {
          await host.stop();
          registered = false;
          unregister();
        })();
        stopPromise = attempt.finally(() => {
          stopPromise = null;
        });
      }
      return stopPromise;
    };
    const unregister = this.addStep(async () => {
      await stopOnce();
    }, stepLabel);
    return {
      host,
      stop: stopOnce,
      isRegistered: () => registered,
    };
  }

  installSignalHandlers(signals = ["SIGINT", "SIGTERM", "SIGHUP"]) {
    for (const signal of signals) {
      if (this.#handlers.has(signal)) continue;
      const handler = () => this.#onSignal(signal);
      this.#handlers.set(signal, handler);
      process.on(signal, handler);
    }
    return this;
  }

  removeSignalHandlers() {
    for (const [signal, handler] of this.#handlers) {
      process.removeListener(signal, handler);
    }
    this.#handlers.clear();
  }

  #onSignal(signal) {
    const code = exitCodeForSignal(signal);
    if (this.#signalExitStarted) {
      process.exit(code);
    }
    this.#signalExitStarted = true;
    // Close the launch gate synchronously, before any await, so a
    // relaunch already queued behind this signal cannot spawn.
    this.#acceptingLaunches = false;
    console.error(`[${this.label}] received ${signal}; cleaning up before exit ${code}`);
    void this.cleanup(signal).then((outcome) => {
      if (outcome.errors.length > 0) {
        console.error(
          `[${this.label}] cleanup after ${signal} reported ${outcome.errors.length} error(s)` +
            (outcome.retainedPath ? `; retained directory: ${outcome.retainedPath}` : ""),
        );
      }
      process.exit(code);
    });
  }

  /**
   * Run every registered stop step (awaited, LIFO), then remove the owned
   * directory — unless keep was opted in, or a step failed. Idempotent:
   * repeated calls return the same outcome and never re-run a step.
   * Never throws; failures are collected in `errors` and printed.
   */
  cleanup(reason = "cleanup") {
    // Closed synchronously on the first cleanup call too (pass/fail paths
    // included): nothing may launch while teardown is in flight.
    this.#acceptingLaunches = false;
    if (!this.#cleanupPromise) {
      this.#cleanupPromise = this.#cleanupOnce(reason);
    }
    return this.#cleanupPromise;
  }

  async #cleanupOnce(reason) {
    const errors = [];
    // Pop from the end (LIFO) and re-check the list after every await, so
    // a step registered during cleanup — a host whose launch raced the
    // gate check — is still awaited before the owned directory is
    // removed instead of being silently skipped by a snapshot.
    while (this.#steps.length > 0) {
      const { step, stepLabel } = this.#steps.pop();
      try {
        await step();
      } catch (error) {
        errors.push({ stepLabel, error });
        console.error(
          `[${this.label}] cleanup step "${stepLabel}" failed (${reason}): ${error?.stack ?? String(error)}`,
        );
      }
    }
    let removed = false;
    let retainedPath = null;
    if (this.ownedDir) {
      if (this.keep) {
        retainedPath = this.ownedDir;
        console.error(`[${this.label}] kept temporary directory (keep opt-in): ${this.ownedDir}`);
      } else if (errors.length > 0) {
        retainedPath = this.ownedDir;
        console.error(
          `[${this.label}] not removing temporary directory because cleanup failed: ${this.ownedDir}`,
        );
      } else {
        try {
          await rm(this.ownedDir, { recursive: true, force: true });
          removed = true;
        } catch (error) {
          errors.push({ stepLabel: "remove-owned-directory", error });
          retainedPath = this.ownedDir;
          console.error(
            `[${this.label}] failed to remove temporary directory ${this.ownedDir}: ${error?.stack ?? String(error)}`,
          );
        }
      }
    }
    return { errors, removed, kept: this.keep, retainedPath };
  }
}

/**
 * Fold a cleanup outcome into the process exit code without ever masking a
 * primary failure: a cleanup error on an otherwise-clean run sets exit 1;
 * when a primary failure already set the code, the errors stay printed (by
 * `cleanup`) and the original code stands. Returns true when the cleanup
 * reported errors.
 */
export function noteCleanupOutcome(outcome, { label = "harness" } = {}) {
  if (!outcome || outcome.errors.length === 0) return false;
  console.error(
    `[${label}] cleanup reported ${outcome.errors.length} error(s)` +
      (outcome.retainedPath ? `; retained directory: ${outcome.retainedPath}` : ""),
  );
  if (!process.exitCode) process.exitCode = 1;
  return true;
}
