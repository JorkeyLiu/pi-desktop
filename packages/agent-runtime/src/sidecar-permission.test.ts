import { describe, expect, it } from "vitest";

import {
  resolveAdmittedSessionPermissionScope,
  type PermissionHostCall,
} from "./sidecar-permission.js";

/**
 * Subagent-admission permission ceiling: the sidecar reads the CURRENT
 * persisted session mode and, only when the session does not name a concrete
 * mode, the global default from the settings projection
 * (`defaultPermissionMode`). An explicit child/session `ask` stays the
 * ceiling even under a global `auto` (never widened); `inherit` under a
 * global `auto` admits at `auto`; anything unrecognized fails closed to
 * `ask`. Fixtures are synthetic — no real settings or host state is read.
 */
function harness({
  sessionMode,
  globalDefaultMode,
  permissionReadError,
  permissionReadResult,
}: {
  sessionMode?: unknown;
  globalDefaultMode?: unknown;
  permissionReadError?: Error;
  permissionReadResult?: unknown;
}) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const callHost: PermissionHostCall = async <T>(method: string, params?: unknown): Promise<T> => {
    calls.push({ method, params });
    if (method === "session.getPermissionMode") {
      if (permissionReadError) throw permissionReadError;
      if (permissionReadResult !== undefined) return permissionReadResult as T;
      return { permissionMode: sessionMode } as T;
    }
    if (method === "settings.get") {
      return { defaultPermissionMode: globalDefaultMode } as T;
    }
    throw new Error(`Unexpected host call ${method}`);
  };
  return { calls, resolve: () => resolveAdmittedSessionPermissionScope(callHost, "session-1") };
}

describe("resolveAdmittedSessionPermissionScope", () => {
  it("inherit resolves against the global default (auto in, auto admitted)", async () => {
    const { calls, resolve } = harness({ sessionMode: "inherit", globalDefaultMode: "auto" });
    await expect(resolve()).resolves.toBe("auto");
    expect(calls).toEqual([
      { method: "session.getPermissionMode", params: { sessionId: "session-1" } },
      { method: "settings.get", params: undefined },
    ]);
  });

  it("inherit under a global ask admits at ask", async () => {
    const { resolve } = harness({ sessionMode: "inherit", globalDefaultMode: "ask" });
    await expect(resolve()).resolves.toBe("ask");
  });

  it("an explicit session ask stays the ceiling under a global auto and never reads settings", async () => {
    const { calls, resolve } = harness({ sessionMode: "ask", globalDefaultMode: "auto" });
    await expect(resolve()).resolves.toBe("ask");
    expect(calls.map((c) => c.method)).toEqual(["session.getPermissionMode"]);
  });

  it("an explicit session auto wins over a global ask without reading settings", async () => {
    const { calls, resolve } = harness({ sessionMode: "auto", globalDefaultMode: "ask" });
    await expect(resolve()).resolves.toBe("auto");
    expect(calls.map((c) => c.method)).toEqual(["session.getPermissionMode"]);
  });

  it("an explicit accept-edits session mode wins over both globals", async () => {
    await expect(harness({ sessionMode: "accept-edits", globalDefaultMode: "auto" }).resolve())
      .resolves.toBe("accept-edits");
    await expect(harness({ sessionMode: "accept-edits", globalDefaultMode: "ask" }).resolve())
      .resolves.toBe("accept-edits");
  });

  it("an unset session mode fails closed instead of reading the global default", async () => {
    const { calls, resolve } = harness({ globalDefaultMode: "accept-edits" });
    await expect(resolve()).rejects.toThrow(/permission mode/i);
    expect(calls.map((c) => c.method)).toEqual(["session.getPermissionMode"]);
  });

  it("an unrecognized session value fails closed instead of widening through the global default", async () => {
    const { calls, resolve } = harness({ sessionMode: "everything", globalDefaultMode: "auto" });
    await expect(resolve()).rejects.toThrow(/permission mode/i);
    expect(calls.map((c) => c.method)).toEqual(["session.getPermissionMode"]);
  });

  it("no concrete global default under inherit fails closed to ask", async () => {
    await expect(harness({ sessionMode: "inherit" }).resolve()).resolves.toBe("ask");
    await expect(harness({ sessionMode: "inherit", globalDefaultMode: "everything" }).resolve())
      .resolves.toBe("ask");
  });

  it("a host failure on the permission read rejects admission and never falls back to settings", async () => {
    const { calls, resolve } = harness({
      sessionMode: "auto",
      globalDefaultMode: "auto",
      permissionReadError: new Error("session not found"),
    });
    await expect(resolve()).rejects.toThrow(/session not found/i);
    expect(calls.map((c) => c.method)).toEqual(["session.getPermissionMode"]);
  });

  it("a malformed permission read (missing session) rejects admission", async () => {
    for (const permissionReadResult of [null, {}, { permissionMode: null }, { permissionMode: 42 }]) {
      const { resolve } = harness({ globalDefaultMode: "auto", permissionReadResult });
      await expect(resolve()).rejects.toThrow(/permission mode/i);
    }
  });

  it("re-reads the current mode on every admission (no cache): a tightened session re-resolves", async () => {
    let mode: unknown = "auto";
    const callHost: PermissionHostCall = async <T>(method: string): Promise<T> => {
      if (method === "session.getPermissionMode") return { permissionMode: mode } as T;
      if (method === "settings.get") return { defaultPermissionMode: "auto" } as T;
      throw new Error(`Unexpected host call ${method}`);
    };
    await expect(resolveAdmittedSessionPermissionScope(callHost, "session-1")).resolves.toBe("auto");
    mode = "ask";
    await expect(resolveAdmittedSessionPermissionScope(callHost, "session-1")).resolves.toBe("ask");
  });
});
