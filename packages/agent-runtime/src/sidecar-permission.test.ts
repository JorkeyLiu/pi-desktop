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
}: {
  sessionMode?: unknown;
  globalDefaultMode?: unknown;
}) {
  const calls: Array<{ method: string; params: unknown }> = [];
  const callHost: PermissionHostCall = async <T>(method: string, params?: unknown): Promise<T> => {
    calls.push({ method, params });
    if (method === "session.get") {
      return { session: sessionMode === undefined ? null : { permissionMode: sessionMode } } as T;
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
      { method: "session.get", params: { id: "session-1" } },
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
    expect(calls.map((c) => c.method)).toEqual(["session.get"]);
  });

  it("an explicit session auto wins over a global ask without reading settings", async () => {
    const { calls, resolve } = harness({ sessionMode: "auto", globalDefaultMode: "ask" });
    await expect(resolve()).resolves.toBe("auto");
    expect(calls.map((c) => c.method)).toEqual(["session.get"]);
  });

  it("an explicit accept-edits session mode wins over both globals", async () => {
    await expect(harness({ sessionMode: "accept-edits", globalDefaultMode: "auto" }).resolve())
      .resolves.toBe("accept-edits");
    await expect(harness({ sessionMode: "accept-edits", globalDefaultMode: "ask" }).resolve())
      .resolves.toBe("accept-edits");
  });

  it("an unset session mode resolves through the global default", async () => {
    const { resolve } = harness({ globalDefaultMode: "accept-edits" });
    await expect(resolve()).resolves.toBe("accept-edits");
  });

  it("an unrecognized session value is not a widening field: it resolves through the global default", async () => {
    const { resolve } = harness({ sessionMode: "everything", globalDefaultMode: "auto" });
    await expect(resolve()).resolves.toBe("auto");
  });

  it("no concrete mode from either source fails closed to ask", async () => {
    await expect(harness({ sessionMode: "inherit" }).resolve()).resolves.toBe("ask");
    await expect(harness({ sessionMode: "inherit", globalDefaultMode: "everything" }).resolve())
      .resolves.toBe("ask");
    await expect(harness({}).resolve()).resolves.toBe("ask");
  });
});
