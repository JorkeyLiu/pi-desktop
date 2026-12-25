import { afterEach, expect, it } from "vitest";
import { AgentSidecar, type SidecarHostLink } from "./agent-sidecar.js";

// Real stdio child: relays `probe` calls to a reverse host.proxy request and
// folds the parent's reply back onto the probe's pending id.
const child = `const rl=require('node:readline').createInterface({input:process.stdin});
const pending=new Map(); rl.on('line',line=>{let m; try{m=JSON.parse(line);}catch{return;}
if(m.method==='probe'){pending.set('r'+m.id,m.id);process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:'r'+m.id,method:'host.proxy',params:m.params})+'\\n');}
else if(m.id!==undefined&&pending.has(m.id)){const id=pending.get(m.id);pending.delete(m.id);process.stdout.write(JSON.stringify({...m,id})+'\\n');}});`;

const sidecars: AgentSidecar[] = [];
afterEach(async () => {
  await Promise.all(sidecars.splice(0).map((sidecar) => sidecar.dispose()));
});

it("awaits the capture fence before forwarding session.getCompactionSource", async () => {
  const order: string[] = [];
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", child] },
    onStderr: () => {},
  });
  sidecars.push(sidecar);
  const host: SidecarHostLink = {
    async call<T>(method: string): Promise<T> {
      order.push(`host:${method}`);
      return { messages: [], source: null } as T;
    },
    onNotification: () => () => undefined,
    onExit: () => () => undefined,
  };
  sidecar.setHost(host);
  sidecar.setCaptureFence(async () => {
    order.push("fence");
  });

  const result = await sidecar.call("probe", {
    method: "session.getCompactionSource",
    params: { id: "s1" },
  });

  expect(order).toEqual(["fence", "host:session.getCompactionSource"]);
  expect(result).toMatchObject({ messages: [] });
});

it("does not fence ordinary host reads", async () => {
  const order: string[] = [];
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", child] },
    onStderr: () => {},
  });
  sidecars.push(sidecar);
  const host: SidecarHostLink = {
    async call<T>(method: string): Promise<T> {
      order.push(`host:${method}`);
      return { session: { id: "s1" } } as T;
    },
    onNotification: () => () => undefined,
    onExit: () => () => undefined,
  };
  sidecar.setHost(host);
  sidecar.setCaptureFence(async () => {
    order.push("fence");
  });

  await sidecar.call("probe", { method: "session.get", params: { id: "s1" } });
  expect(order).toEqual(["host:session.get"]);
});
