import { describe, expect, it } from "vitest";
import { BUILTIN_DEFAULT_AGENT_ID } from "@pi-desktop/shared";

import { createHostQueueStore, createHostSessionPort, fetchSessionContextState, fromHostQueueEntry, toSessionSummary } from "./host-ports.js";

describe("host ports", () => {
  it("fetches context state over getContextState without a transcript read", async () => {
    const calls: Array<{ method: string; params?: Record<string, unknown> }> = [];
    const host = {
      async call<T>(method: string, params?: Record<string, unknown>): Promise<T> {
        calls.push({ method, params });
        if (method === "session.get") throw new Error("session.get forbidden");
        return {
          session: { id: "s1" },
          checkpoint: { id: "c1", strategy: "task_flow", rebuildMode: "message_flow" },
        } as T;
      },
    };
    await expect(fetchSessionContextState(host, "s1")).resolves.toEqual({
      session: { id: "s1" },
      checkpoint: { id: "c1", strategy: "task_flow", rebuildMode: "message_flow" },
    });
    expect(calls).toEqual([{ method: "session.getContextState", params: { id: "s1" } }]);
    const missing = await fetchSessionContextState(
      { async call<T>() { return { session: null, checkpoint: null } as T; } },
      "nope",
    );
    expect(missing).toEqual({ session: null, checkpoint: null });
  });

  it("maps a host session record to the Agent Host summary without leaking the absolute path", () => {
    const summary = toSessionSummary({
      id: "s1",
      title: "Fix build",
      projectId: "proj",
      projectPath: "/home/user/work/pi",
      agentId: "researcher",
      mode: "agent",
      permissionMode: "accept-edits",
      planningState: "awaiting_approval",
      createdAt: "2026-09-18T00:00:00.000Z",
    });
    expect(summary).toEqual({
      id: "s1",
      title: "Fix build",
      projectId: "proj",
      workspaceIdentity: expect.stringMatching(/^[a-f0-9]{64}$/u),
      workspaceLabel: "pi",
      agentId: "researcher",
      mode: "agent",
      permissionMode: "accept-edits",
      planningState: "awaiting_approval",
      createdAt: "2026-09-18T00:00:00.000Z",
      updatedAt: "2026-09-18T00:00:00.000Z",
    });
    expect(JSON.stringify(summary)).not.toContain("/home/user/work/pi");
    expect(
      toSessionSummary({ id: "x", agentId: "coach", mode: "agent", permissionMode: "yolo", planningState: "?" }),
    ).toMatchObject({
      agentId: "coach",
      mode: "agent",
      permissionMode: "ask",
      planningState: "inactive",
    });
    // A record without an explicit id only carries the legacy echo, whose
    // generic `agent` value is the Agent type word: the identity is the builtin
    // default the run resolved, not a definition named after the type.
    expect(toSessionSummary({ id: "x", mode: "agent" })).toMatchObject({
      agentId: BUILTIN_DEFAULT_AGENT_ID,
      mode: "agent",
    });
    // Legacy plan/goal echoes normalize onto the same builtin identity.
    expect(toSessionSummary({ id: "x", mode: "plan" })).toMatchObject({
      agentId: BUILTIN_DEFAULT_AGENT_ID,
      mode: "plan",
    });
    // An explicit `agent` id is an ordinary user definition and stays as stored.
    expect(toSessionSummary({ id: "x", agentId: "agent", mode: "agent" })).toMatchObject({
      agentId: "agent",
      mode: "agent",
    });
    // An old host's non-identity echo never becomes an identity either.
    expect(toSessionSummary({ id: "x", mode: "weird", permissionMode: "yolo", planningState: "?" })).toMatchObject({
      agentId: BUILTIN_DEFAULT_AGENT_ID,
      mode: "agent",
      permissionMode: "ask",
      planningState: "inactive",
    });
  });

  it("pages history backwards from an item id", async () => {
    const messages = ["m1", "m2", "m3", "m4"].map((id) => ({
      id,
      role: "assistant" as const,
      content: id,
      createdAt: "2026-09-18T00:00:00.000Z",
      status: "complete" as const,
    }));
    const port = createHostSessionPort(() => ({
      async call<T>() {
        return { session: { id: "s1", messages } } as T;
      },
    }));
    const page = await port.history("s1", { limit: 2, beforeItemId: "m4" });
    expect(page.items.map((item) => item.id)).toEqual(["m2", "m3"]);
    expect(page.hasMore).toBe(true);
    const tail = await port.history("s1", { limit: 10 });
    expect(tail.items.map((item) => item.id)).toEqual(["m1", "m2", "m3", "m4"]);
    expect(tail.hasMore).toBe(false);
    expect(await createHostSessionPort(() => null).get("s1")).toBeNull();
  });

  it("round-trips queue records through the host-core RPC shape", async () => {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const store = createHostQueueStore(() => ({
      async call<T>(method: string, params: Record<string, unknown> = {}) {
        calls.push({ method, params });
        if (method === "session.queueList") {
          return {
            entries: [
              {
                id: "q1",
                sessionId: "s1",
                principal: "phone",
                inputHash: "h",
                content: "later",
                permissionMode: "auto",
                position: 1,
                priority: 2,
                createdAt: "2026-09-18T00:00:00.000Z",
              },
            ],
          } as T;
        }
        if (method === "session.queueRemove") return { removed: true } as T;
        if (method === "session.queueReorder") return { moved: false } as T;
        return {} as T;
      },
    }));
    const [record] = await store.listAll();
    expect(record).toMatchObject({ id: "q1", principalSubject: "phone", effectivePermissionMode: "auto", priority: 2 });
    expect(record?.createdAt).toBe(Date.parse("2026-09-18T00:00:00.000Z"));
    await store.push({ ...record!, attachments: [{ path: "/x", name: "x", kind: "file" }] });
    expect(calls.at(-1)?.params).toMatchObject({ id: "q1", principal: "phone", permissionMode: "auto" });
    expect(await store.remove("q1")).toBe(true);
    expect(await store.reorder!("q1", "up")).toBe(false);
    expect(fromHostQueueEntry({ id: "q", sessionId: "s", principal: "p", inputHash: "h", content: "c", permissionMode: "nope", position: 1, createdAt: "bad" })).toMatchObject({
      effectivePermissionMode: "ask",
      createdAt: 0,
    });
  });

  it("fails closed when the host is gone", async () => {
    const store = createHostQueueStore(() => null);
    expect(await store.listAll()).toEqual([]);
    await expect(store.remove("q1")).rejects.toMatchObject({ code: "AGENT_UNAVAILABLE" });
  });
});
