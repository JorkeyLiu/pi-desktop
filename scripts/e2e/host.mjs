import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { readNdjsonLines } from "../../packages/shared/dist/ndjson.js";
import { assert, shortJson } from "./assert.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");

export function hostBinaryCandidates() {
  const names =
    process.platform === "win32"
      ? ["pi-desktop-host-core.exe", "pi-desktop-host-core"]
      : ["pi-desktop-host-core"];
  const candidates = [];
  const configured = process.env.PI_DESKTOP_HOST_BIN;
  if (configured) {
    const configuredPath = resolve(configured);
    candidates.push(configuredPath);
    if (
      process.platform === "win32" &&
      !configuredPath.toLowerCase().endsWith(".exe")
    ) {
      candidates.push(configuredPath + ".exe");
    }
  }
  for (const name of names) {
    candidates.push(join(root, "target", "debug", name));
    candidates.push(join(root, "..", "..", "..", "target", "debug", name));
  }
  return candidates;
}

export function resolveHostBinary() {
  const candidates = hostBinaryCandidates();
  const binary = candidates.find((candidate) => existsSync(candidate));
  if (!binary) {
    throw new Error(
      "host binary missing; set PI_DESKTOP_HOST_BIN. Tried: " + candidates.join(", "),
    );
  }
  return resolve(binary);
}

function rpcErrorFromWire(wire, method) {
  const error = new Error(method + ": " + (wire?.message || shortJson(wire)));
  error.errorCode = wire?.data?.errorCode;
  error.rpc = wire;
  return error;
}

function failPending(pending, error) {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer);
    entry.reject(error);
  }
  pending.clear();
}

/** Production handshake bound; injectable only so tests can use a short one. */
export const HOST_HANDSHAKE_TIMEOUT_MS = 45_000;

export class Host {
  constructor(binary, dataDir, { env = {}, quiet = false, handshakeTimeoutMs = HOST_HANDSHAKE_TIMEOUT_MS, args = [] } = {}) {
    if (!Array.isArray(args) || args.some((arg) => typeof arg !== "string")) {
      throw new Error("host args must be an array of strings");
    }
    if (!Number.isFinite(handshakeTimeoutMs) || handshakeTimeoutMs <= 0) {
      throw new Error("host handshakeTimeoutMs must be a positive finite number");
    }
    this.binary = binary;
    this.dataDir = dataDir;
    this.env = { ...env };
    this.quiet = quiet;
    this.args = [...args];
    this.handshakeTimeoutMs = handshakeTimeoutMs;
    this.child = null;
    this.stdoutReader = null;
    this.pending = new Map();
    this.notifications = [];
    this.stderr = "";
    this.exited = false;
    this.spawnError = null;
    this.exitPromise = Promise.resolve();
  }

  async start(protocolVersion = 11) {
    if (this.child) throw new Error("host is already running");
    this.pending = new Map();
    this.notifications = [];
    this.stderr = "";
    this.exited = false;
    this.spawnError = null;
    const child = spawn(this.binary, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: { ...process.env, ...this.env, PI_DESKTOP_DATA_DIR: this.dataDir },
    });
    this.child = child;
    this.exitPromise = new Promise((resolveExit) => {
      let settled = false;
      const settle = (code, signal) => {
        if (settled) return;
        settled = true;
        this.exited = true;
        const suffix = !this.quiet && this.stderr.trim()
          ? " stderr=" + this.stderr.trim().slice(-500)
          : "";
        failPending(
          this.pending,
          new Error(
            "host exited code=" + code + " signal=" + (signal || "none") + suffix,
          ),
        );
        resolveExit({ code, signal });
      };
      child.once("exit", settle);
      // A failed spawn emits "error" then "close" but never "exit":
      // close is the terminal signal that lets stop() settle promptly
      // instead of burning both grace periods and masking the spawn
      // failure behind "host did not exit during cleanup". A child
      // that stays alive still never reaches either event, so true
      // stop failures are preserved.
      child.once("close", settle);
    });
    child.on("error", (error) => {
      // Record (first) spawn failure so start() can name it by code only;
      // the raw spawn message carries paths/arguments and is never surfaced.
      if (!this.spawnError) this.spawnError = error;
      failPending(this.pending, error);
    });
    child.stderr.on("data", (chunk) => {
      this.stderr += String(chunk);
      if (!this.quiet && process.env.DEBUG_HOST) process.stderr.write(chunk);
    });
    this.stdoutReader = readNdjsonLines(child.stdout, (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        if (!this.quiet && process.env.DEBUG_HOST) console.error("host non-JSON stdout: " + line);
        return;
      }
      if (message.id !== undefined && message.id !== null) {
        const entry = this.pending.get(String(message.id));
        if (!entry) return;
        this.pending.delete(String(message.id));
        clearTimeout(entry.timer);
        if (message.error) entry.reject(rpcErrorFromWire(message.error, entry.method));
        else entry.resolve(message.result);
        return;
      }
      if (message.method) {
        this.notifications.push(message);
        if (this.notifications.length > 2_000) this.notifications.shift();
      }
    });

    let handshake;
    try {
      handshake = await this.call("app.handshake", { protocolVersion }, this.handshakeTimeoutMs);
    } catch (error) {
      // Stage identification for a quiet handshake failure: allowlisted
      // stage + bound only — never stderr, params, or spawn message text.
      if (this.spawnError) {
        const failure = new Error(
          `host spawn failed code=${this.spawnError.code ?? "unknown"} stage=spawn`,
          { cause: error },
        );
        failure.code = "HOST_SPAWN_FAILED";
        failure.stage = "spawn";
        throw failure;
      }
      if (error?.code === "HOST_CALL_TIMEOUT") {
        const failure = new Error(
          `host handshake timed out after ${this.handshakeTimeoutMs}ms stage=handshake quiet=${this.quiet}`,
          { cause: error },
        );
        failure.code = "HOST_HANDSHAKE_TIMEOUT";
        failure.stage = "handshake";
        throw failure;
      }
      if (this.exited) {
        const failure = new Error(`host handshake failed stage=handshake: ${error.message}`, { cause: error });
        failure.stage = "handshake";
        throw failure;
      }
      throw error;
    }
    assert(
      handshake?.protocolVersion === protocolVersion,
      "handshake protocol mismatch: " + shortJson(handshake),
    );
    return handshake;
  }

  call(method, params = {}, timeoutMs = 30_000) {
    if (!this.child || this.exited) {
      return Promise.reject(new Error("host is not running for " + method));
    }
    const id = randomUUID();
    return new Promise((resolveResult, rejectResult) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        const failure = new Error("timeout " + method + " after " + timeoutMs + "ms");
        failure.code = "HOST_CALL_TIMEOUT";
        failure.method = method;
        failure.timeoutMs = timeoutMs;
        rejectResult(failure);
      }, timeoutMs);
      this.pending.set(id, {
        method,
        resolve: resolveResult,
        reject: rejectResult,
        timer,
      });
      try {
        this.child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        );
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        rejectResult(error);
      }
    });
  }

  clearNotifications() {
    this.notifications = [];
  }

  matchingNotifications(method, predicate = () => true) {
    return this.notifications.filter(
      (note) => note.method === method && predicate(note),
    );
  }

  async stop() {
    const child = this.child;
    if (!child) return;
    failPending(this.pending, new Error("host stopped by harness"));
    try {
      child.kill();
    } catch {
      // The exit event below is the authoritative cleanup signal.
    }
    await Promise.race([this.exitPromise, delay(3_000)]);
    if (!this.exited) {
      try {
        child.kill("SIGKILL");
      } catch {
        // Best effort on platforms without SIGKILL semantics.
      }
      await Promise.race([this.exitPromise, delay(3_000)]);
    }
    this.stdoutReader?.close();
    this.stdoutReader = null;
    // Retain the child handle when it has not exited, so a cleanup retry
    // can stop it again instead of losing the only reference to it.
    if (!this.exited) throw new Error("host did not exit during cleanup");
    this.child = null;
  }

  async restart(protocolVersion = 11) {
    await this.stop();
    await this.start(protocolVersion);
  }
}
