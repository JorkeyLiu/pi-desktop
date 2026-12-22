import { afterEach, expect, it } from "vitest";
import { AgentSidecar, type SidecarHostLink } from "./agent-sidecar.js";

// A real stdio child forwards requested calls over the production reverse RPC.
const child = `const rl=require('node:readline').createInterface({input:process.stdin});
const pending=new Map(); rl.on('line',line=>{const m=JSON.parse(line);
if(m.method==='probe'){pending.set('r'+m.id,m.id);console.log(JSON.stringify({id:'r'+m.id,method:'host.proxy',params:m.params}));}
else if(pending.has(m.id)){console.log(JSON.stringify({...m,id:pending.get(m.id)}));pending.delete(m.id);}});`;

const sidecars: AgentSidecar[] = [];
afterEach(async () => {
  await Promise.all(sidecars.splice(0).map((sidecar) => sidecar.dispose()));
});

function harness(respond?: (method: string) => unknown) {
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", child] },
    onStderr: () => {},
  });
  sidecars.push(sidecar);
  const calls: Array<{ method: string; params: unknown }> = [];
  const host: SidecarHostLink = {
    async call<T>(method: string, params?: unknown): Promise<T> {
      calls.push({ method, params });
      return (respond?.(method) ?? { forwarded: method }) as T;
    },
    onNotification: () => () => {},
    onExit: () => () => {},
  };
  sidecar.setHost(host);
  const probe = (method: string) =>
    sidecar.call<Record<string, unknown>>("probe", {
      method,
      params: { sessionId: "s" },
    });
  return { calls, probe, sidecar };
}

// The agent runtime calls these host methods from inside the sidecar:
// `settings.get` resolves an `inherit` session's permission ceiling at
// subagent admission, and the `worktree.delegate.*` pair prepares and
// settles isolated delegate worktrees. A method missing from the proxy
// allowlist rejects there, so every subagent spawn fails before any work
// starts for `inherit` sessions.
it.each(["worktree.delegate.create", "worktree.delegate.settle"])(
  "forwards the runtime-called %s host method to host-core",
  async (method) => {
    const { calls, probe } = harness();
    await expect(probe(method)).resolves.toEqual({ forwarded: method });
    expect(calls).toEqual([{ method, params: { sessionId: "s" } }]);
  },
);

// `settings.get` is a sidecar-specific read-only contract: the production
// proxy forwards the call to host-core internally but projects the result
// down to the one field permission resolution consumes. The full
// AppSettings blob (network proxy URL, provider bindings, speech keys, …)
// never crosses into the sidecar process.
it("projects settings.get to { defaultPermissionMode } only", async () => {
  const { calls, probe } = harness(() => ({
    defaultPermissionMode: "auto",
    defaultProviderId: "provider-1",
    networkProxy: { url: "http://user:proxy-secret@10.0.0.1:8080" },
    speech: { apiKey: "speech-secret" },
    theme: "dark",
  }));
  const result = await probe("settings.get");
  expect(calls.map((c) => c.method)).toEqual(["settings.get"]);
  expect(result).toEqual({ defaultPermissionMode: "auto" });
  expect(Object.keys(result)).toEqual(["defaultPermissionMode"]);
  expect(JSON.stringify(result)).not.toContain("proxy-secret");
  expect(JSON.stringify(result)).not.toContain("networkProxy");
});

it("omits defaultPermissionMode when the stored value is absent or invalid", async () => {
  const { probe } = harness(() => ({
    networkProxy: { url: "http://user:proxy-secret@10.0.0.1:8080" },
    defaultPermissionMode: "inherit",
  }));
  const result = await probe("settings.get");
  expect(result).toEqual({});
  expect(JSON.stringify(result)).not.toContain("proxy-secret");
});

// `session.getPermissionMode` is the narrow admission read: it forwards to
// host-core and projects the answer down to the single persisted mode, so a
// host that (incorrectly) attaches transcript/detail fields cannot leak them
// into the sidecar, and a missing/invalid mode never crosses as authority.
it.each(["ask", "accept-edits", "auto", "inherit"])(
  "projects session.getPermissionMode to { permissionMode } only (%s)",
  async (mode) => {
    const { calls, probe } = harness(() => ({
      permissionMode: mode,
      session: { id: "s", permissionMode: "auto", messages: [{ content: "transcript-secret" }] },
    }));
    const result = await probe("session.getPermissionMode");
    expect(calls).toEqual([{ method: "session.getPermissionMode", params: { sessionId: "s" } }]);
    expect(result).toEqual({ permissionMode: mode });
    expect(JSON.stringify(result)).not.toContain("transcript-secret");
  },
);

it("rejects a session.getPermissionMode answer without a valid persisted mode", async () => {
  for (const reply of [{}, { permissionMode: null }, { permissionMode: "everything" }, { permissionMode: 42 }]) {
    const { probe } = harness(() => reply);
    await expect(probe("session.getPermissionMode")).rejects.toThrow(/permission mode/i);
  }
});

it("surfaces a host failure on session.getPermissionMode as a proxy error (fail closed)", async () => {
  const { probe } = harness((method) => {
    if (method === "session.getPermissionMode") throw new Error("session not found");
    return { forwarded: method };
  });
  await expect(probe("session.getPermissionMode")).rejects.toThrow(/session not found/i);
  await expect(probe("worktree.delegate.create")).resolves.toEqual({ forwarded: "worktree.delegate.create" });
});

it.each(["secrets.get", "settings.set", "agents.catalog", "agents.organization.get"])(
  "still rejects host methods the runtime never calls: %s",
  async (method) => {
    const { calls, probe } = harness();
    await expect(probe(method)).rejects.toMatchObject({ code: -32601 });
    expect(calls).toEqual([]);
  },
);

// Transport failure paths: a pending RPC must never hang when the child
// dies or the owner disposes it — callers (admission, prompts) fail closed
// on the rejection instead of waiting forever on a dead process.
it("rejects a pending RPC when the sidecar is disposed", async () => {
  const { sidecar } = harness();
  const pending = sidecar.call("hang", {});
  const assertion = expect(pending).rejects.toThrow(/disposed|exited/i);
  await sidecar.dispose();
  await assertion;
});

it("rejects a pending RPC when the sidecar child exits abnormally", async () => {
  const dying = `const rl=require('node:readline').createInterface({input:process.stdin});
rl.on('line',line=>{const m=JSON.parse(line); if(m.method==='die') process.exit(3);});`;
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", dying] },
    onStderr: () => {},
  });
  sidecars.push(sidecar);
  await expect(sidecar.call("die", {})).rejects.toThrow(/exited/i);
});

it("surfaces a host failure on settings.get as a proxy error and keeps serving legal methods", async () => {
  const { probe } = harness((method) => {
    if (method === "settings.get") throw new Error("host disconnected");
    return { forwarded: method };
  });
  await expect(probe("settings.get")).rejects.toThrow(/host disconnected/i);
  await expect(probe("worktree.delegate.create")).resolves.toEqual({ forwarded: "worktree.delegate.create" });
});
