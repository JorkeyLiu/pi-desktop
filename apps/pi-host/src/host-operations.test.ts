import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { RacpError } from "@pi-desktop/agent-host";

import { createHostOperations } from "./host-operations.js";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

type FakeHostOptions = {
  /** Configured default primary Agent, as `settings.get` reports it. */
  defaultAgentId?: string;
  /** Legacy configured default, for an older settings row that has no `defaultAgentId`. */
  defaultMode?: string;
  /** Seed `s1` with a custom Agent instead of the builtin row. */
  s1AgentId?: string;
};

function fakeHost(
  calls: Array<{ method: string; params: unknown }>,
  projectPath: string,
  options: FakeHostOptions = {},
) {
  const sessions = new Map<string, Record<string, unknown>>([
    ["s1", { id: "s1", title: "One", agentId: options.s1AgentId ?? "agent", permissionMode: "ask", projectPath }],
  ]);
  let nextId = 2;
  return {
    async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
      calls.push({ method, params });
      switch (method) {
        case "settings.get":
          // host-core reports the raw configured row; the caller normalizes it.
          return {
            ...(options.defaultAgentId ? { defaultAgentId: options.defaultAgentId } : {}),
            ...(options.defaultMode ? { defaultMode: options.defaultMode } : {}),
          } as T;
        case "session.list":
          return { sessions: [...sessions.values()] } as T;
        case "session.get":
          return { session: sessions.get(String(params.id)) ?? null } as T;
        case "session.create": {
          // host-core stores `agentId` (or the legacy `mode` alias) verbatim.
          const created = {
            id: `s${nextId++}`,
            title: params.title ?? "New",
            agentId: params.agentId ?? params.mode ?? "agent",
            permissionMode: params.permissionMode ?? "ask",
            ...(params.projectPath ? { projectPath: params.projectPath } : {}),
          };
          sessions.set(created.id, created);
          return { session: created } as T;
        }
        case "session.configure": {
          const current = sessions.get(String(params.id));
          if (!current) throw Object.assign(new Error("session not found"), { errorCode: "NOT_FOUND" });
          const next = {
            ...current,
            // host-core requires the identity on every configure call.
            ...(params.agentId !== undefined || params.mode !== undefined
              ? { agentId: params.agentId ?? params.mode }
              : {}),
            ...(params.permissionMode ? { permissionMode: params.permissionMode } : {}),
            ...(params.modelId ? { modelId: params.modelId } : {}),
            ...(params.providerId ? { providerId: params.providerId } : {}),
          };
          sessions.set(String(params.id), next);
          return { session: next } as T;
        }
        case "session.fork": {
          const source = sessions.get(String(params.sessionId));
          if (!source) throw Object.assign(new Error("session not found"), { errorCode: "NOT_FOUND" });
          // host-core copies the Agent identity from the source session.
          const forked = {
            ...source,
            id: `s${nextId++}`,
            title: params.title ? String(params.title) : `${String(source.title)} (fork)`,
          };
          sessions.set(forked.id, forked);
          return { session: forked } as T;
        }
        case "session.rename":
        case "session.delete":
          return { ok: true } as T;
        case "projects.list":
          return { projects: [{ id: 7, path: projectPath, name: "proj" }] } as T;
        case "projects.create":
          return { project: { id: 8, path: params.path, name: "app" } } as T;
        default:
          throw new Error(`unexpected ${method}`);
      }
    },
  };
}

describe("pi-host operations over host-core", () => {
  it("maps sessions, creates under a project id, and refuses configuration while busy", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-host-ops-")));
    dirs.push(root);
    const calls: Array<{ method: string; params: unknown }> = [];
    let busy = false;
    const operations = createHostOperations({
      getHost: () => fakeHost(calls, root),
      runtime: { compact: async () => ({ accepted: true }), rebuildContext: async () => ({ accepted: true }), undoContextRebuild: async () => ({ accepted: true }), isBusy: () => busy },
      browseRoot: root,
    });
    const listed = await operations.sessions.list();
    expect(listed[0]).toMatchObject({ id: "s1", workspaceLabel: root.split("/").pop() });
    const created = await operations.sessions.create({ title: "T", projectId: "7", permissionMode: "auto" }, { subject: "d", roles: ["owner"] });
    expect(created.permissionMode).toBe("auto");
    expect(calls.find((call) => call.method === "session.create")?.params).toMatchObject({ projectPath: root });
    await expect(operations.sessions.create({ projectId: "99" }, { subject: "d", roles: ["owner"] })).rejects.toMatchObject({ code: "NOT_FOUND" });
    busy = true;
    await expect(operations.sessions.configure("s1", { mode: "plan" })).rejects.toMatchObject({ code: "CONFLICT" });
    busy = false;
    expect((await operations.sessions.configure("s1", { permissionMode: "accept-edits" })).permissionMode).toBe("accept-edits");
  });

  it("registers only existing directories and browses inside the root only", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-host-ops-")));
    dirs.push(root);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(join(root, "work", "app"), { recursive: true });
    await mkdir(join(root, ".hidden"), { recursive: true });
    const operations = createHostOperations({ getHost: () => fakeHost([], root), runtime: { compact: async () => ({ accepted: true }), rebuildContext: async () => ({ accepted: true }), undoContextRebuild: async () => ({ accepted: true }), isBusy: () => false }, browseRoot: root });
    const registered = await operations.projects.register(join(root, "work", "app"));
    expect(registered).toMatchObject({ id: "8", label: "app" });
    await expect(operations.projects.register(join(root, "missing"))).rejects.toMatchObject({ code: "REMOTE_PATH_NOT_FOUND" });
    await expect(operations.projects.register("relative/path")).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    const top = await operations.projects.browse();
    expect(top.entries.map((entry) => entry.name)).toEqual(["work"]);
    expect(top.parent).toBeUndefined();
    const nested = await operations.projects.browse(join(root, "work"));
    expect(nested.entries.map((entry) => entry.name)).toEqual(["app"]);
    expect(nested.parent).toBeDefined();
    await expect(operations.projects.browse("/")).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
  });

  it("canonicalizes a symlink browse root without allowing symlink escapes", async () => {
    const scratch = await realpath(await mkdtemp(join(tmpdir(), "pi-host-browse-root-")));
    dirs.push(scratch);
    const root = join(scratch, "root");
    const linkedRoot = join(scratch, "linked-root");
    const outside = join(scratch, "outside");
    await mkdir(join(root, "work"), { recursive: true });
    await mkdir(outside);
    await symlink(root, linkedRoot, "dir");
    await symlink(outside, join(root, "escape"), "dir");
    const operations = createHostOperations({
      getHost: () => fakeHost([], root),
      runtime: { compact: async () => ({ accepted: true }), rebuildContext: async () => ({ accepted: true }), undoContextRebuild: async () => ({ accepted: true }), isBusy: () => false },
      browseRoot: linkedRoot,
    });
    const top = await operations.projects.browse();
    expect(top).toEqual({ path: root, entries: [{ name: "work", path: join(root, "work") }] });
    const nested = await operations.projects.browse(top.entries[0]!.path);
    expect(nested).toEqual({ path: join(root, "work"), parent: root, entries: [] });
    expect(await operations.projects.browse(linkedRoot)).toEqual(top);
    await expect(operations.projects.browse(join(linkedRoot, "escape")))
      .rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    await expect(operations.projects.browse(outside))
      .rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
  });

  it("serves workspace reads against the session root and refuses escapes", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-host-ops-")));
    dirs.push(root);
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(root, "README.md"), "hello", "utf8");
    const operations = createHostOperations({ getHost: () => fakeHost([], root), runtime: { compact: async () => ({ accepted: true }), rebuildContext: async () => ({ accepted: true }), undoContextRebuild: async () => ({ accepted: true }), isBusy: () => false } });
    expect((await operations.workspace.list("s1", "")).entries.map((entry) => entry.name)).toEqual(["README.md"]);
    expect(await operations.workspace.read("s1", "README.md")).toMatchObject({ kind: "text", content: "hello" });
    await expect(operations.workspace.read("s1", "../../etc/passwd")).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    await expect(operations.workspace.read("s1", "nope.txt")).rejects.toMatchObject({ code: "REMOTE_PATH_FORBIDDEN" });
    await expect(operations.workspace.list("s9", "")).rejects.toBeInstanceOf(RacpError);
    const diff = await operations.workspace.diff("s1");
    expect(diff.repo).toBe(false);
  });
  it("forwards the queued rebuild and its inverse past an active turn, keeping the Host verdict", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-host-ops-")));
    dirs.push(root);
    const rebuilds: Array<{ sessionId: string; mode?: string }> = [];
    const undos: string[] = [];
    const operations = createHostOperations({
      getHost: () => fakeHost([], root),
      runtime: {
        // An active turn must not refuse the request: the runtime queues the
        // rebuild and installs its checkpoint at a safe boundary.
        isBusy: () => true,
        compact: async () => ({ accepted: true }),
        rebuildContext: async (sessionId, mode) => {
          rebuilds.push({ sessionId, mode });
          return { accepted: false };
        },
        // No stack: the inverse restores the baseline, and a second request
        // reports "nothing to undo" rather than replaying an earlier rebuild.
        undoContextRebuild: async (sessionId: string) => {
          undos.push(sessionId);
          return { accepted: false };
        },
      },
    });
    await expect(operations.sessions.rebuildContext("s1")).resolves.toEqual({ accepted: false });
    await expect(operations.sessions.rebuildContext("s1", "message_flow")).resolves.toEqual({ accepted: false });
    // The requested projection reaches the runtime untouched; an absent mode
    // stays absent so the runtime's own `task_flow` default applies.
    expect(rebuilds).toEqual([
      { sessionId: "s1", mode: undefined },
      { sessionId: "s1", mode: "message_flow" },
    ]);
    // The inverse is not a stack replay: it restores the baseline once, and a
    // repeated request answers "nothing to undo" instead of an earlier rebuild.
    await expect(operations.sessions.undoContextRebuild("s1")).resolves.toEqual({ accepted: false });
    expect(undos).toEqual(["s1"]);
  });

  it("carries an explicit primary Agent id through create and its follow-up configure", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-host-ops-")));
    dirs.push(root);
    const calls: Array<{ method: string; params: unknown }> = [];
    const operations = createHostOperations({
      getHost: () => fakeHost(calls, root),
      runtime: { compact: async () => ({ accepted: true }), rebuildContext: async () => ({ accepted: true }), isBusy: () => false },
    });
    const created = await operations.sessions.create(
      { title: "Custom", projectId: "7", agentId: "researcher", permissionMode: "auto" },
      { subject: "d", roles: ["owner"] },
    );
    expect(created.agentId).toBe("researcher");
    // The deprecated echo stays present and keeps its legacy vocabulary.
    expect(created.mode).toBe("agent");
    expect(calls.find((call) => call.method === "session.create")?.params).toMatchObject({
      agentId: "researcher",
      projectPath: root,
    });
    expect(calls.find((call) => call.method === "session.configure")?.params).toMatchObject({
      agentId: "researcher",
      permissionMode: "auto",
    });
    // An explicit identity needs no settings lookup.
    expect(calls.some((call) => call.method === "settings.get")).toBe(false);
  });

  it("applies the configured default Agent when the client names none", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-host-ops-")));
    dirs.push(root);
    const calls: Array<{ method: string; params: unknown }> = [];
    const operations = createHostOperations({
      getHost: () => fakeHost(calls, root, { defaultAgentId: "researcher" }),
      runtime: { compact: async () => ({ accepted: true }), rebuildContext: async () => ({ accepted: true }), isBusy: () => false },
    });
    const created = await operations.sessions.create({ title: "T", projectId: "7" }, { subject: "d", roles: ["owner"] });
    expect(created.agentId).toBe("researcher");
    expect(calls.find((call) => call.method === "session.create")?.params).toMatchObject({ agentId: "researcher" });
  });

  it("folds a legacy mode input onto the builtin identity instead of failing", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-host-ops-")));
    dirs.push(root);
    const calls: Array<{ method: string; params: unknown }> = [];
    const operations = createHostOperations({
      // An older settings row carries only `defaultMode`.
      getHost: () => fakeHost(calls, root, { defaultMode: "plan" }),
      runtime: { compact: async () => ({ accepted: true }), rebuildContext: async () => ({ accepted: true }), isBusy: () => false },
    });
    const created = await operations.sessions.create(
      { title: "Legacy", projectId: "7", mode: "goal" },
      { subject: "d", roles: ["owner"] },
    );
    expect(created.agentId).toBe("default");
    expect(created.mode).toBe("agent");
    // The legacy field never reaches host-core under its own name.
    expect(calls.find((call) => call.method === "session.create")?.params).not.toMatchObject({ mode: expect.anything() });
  });

  it("keeps a custom Agent through model and permission changes", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-host-ops-")));
    dirs.push(root);
    const calls: Array<{ method: string; params: unknown }> = [];
    const operations = createHostOperations({
      getHost: () => fakeHost(calls, root, { s1AgentId: "coach" }),
      runtime: { compact: async () => ({ accepted: true }), rebuildContext: async () => ({ accepted: true }), isBusy: () => false },
    });
    const configured = await operations.sessions.configure("s1", { modelId: "gpt-x", permissionMode: "auto" });
    expect(configured.agentId).toBe("coach");
    expect(calls.find((call) => call.method === "session.configure")?.params).toMatchObject({
      agentId: "coach",
      modelId: "gpt-x",
      permissionMode: "auto",
    });
    const switched = await operations.sessions.configure("s1", { agentId: "researcher" });
    expect(switched.agentId).toBe("researcher");
  });

  it("preserves the Agent identity on fork and in session listings", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "pi-host-ops-")));
    dirs.push(root);
    const calls: Array<{ method: string; params: unknown }> = [];
    // One host instance: fork writes a row the later listing must read back.
    const host = fakeHost(calls, root, { s1AgentId: "coach" });
    const operations = createHostOperations({
      getHost: () => host,
      runtime: { compact: async () => ({ accepted: true }), rebuildContext: async () => ({ accepted: true }), isBusy: () => false },
    });
    expect((await operations.sessions.list())[0]).toMatchObject({ agentId: "coach", mode: "agent" });
    const forked = await operations.sessions.fork("s1", { title: "Fork" });
    expect(forked).toMatchObject({ agentId: "coach", title: "Fork" });
    expect(calls.find((call) => call.method === "session.fork")?.params).toEqual({ sessionId: "s1", title: "Fork" });
    // A read of the fork reports the same identity the create path stored.
    expect((await operations.sessions.list()).find((session) => session.id === forked.id)?.agentId).toBe("coach");
  });
});
