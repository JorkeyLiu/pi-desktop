import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HostProcess } from "./host-process.js";

// A fake host-core: answers session.get / session.getCompactionSource with
// frames larger than the receiver's 1 MiB small-frame limit (so the streaming
// scanner runs), preceded once by a malformed frame that must be dropped.
const fakeHost = `const rl=require('node:readline').createInterface({input:process.stdin});
const pad='x'.repeat(30000);
let badSent=false;
rl.on('line',line=>{const m=JSON.parse(line);
if(m.method==='session.get'){
  if(!badSent){badSent=true;process.stdout.write('{"id":"broken","result":{"session":{"messages":[{"id":}]}}}}\\n');}
  const messages=Array.from({length:40},(_,i)=>({id:'m'+i,role:'user',content:pad+i}));
  const frame=JSON.stringify({jsonrpc:'2.0',id:m.id,result:{session:{id:'s1',messages,compactions:[{id:'c1',retainedTail:[{id:'t1',content:pad}]}],compaction:{id:'c1',retainedTail:[{id:'t2'}]}}}});
  // Write in odd-sized slices so escapes/multibyte chars split across chunks.
  for(let i=0;i<frame.length;i+=9973) process.stdout.write(frame.slice(i,i+9973));
  process.stdout.write('\\n');
} else if(m.method==='session.getCompactionSource'){
  const result={messages:[{id:'m1',content:pad}],compactions:[{id:'c1',retainedTail:[{id:'t1',content:'tail'}]}],source:null};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result})+'\\n');
} else if(m.method==='app.handshake'){
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{ok:true}})+'\\n');
}});
`;

const dirs: string[] = [];
const processes: HostProcess[] = [];

afterEach(async () => {
  await Promise.all(processes.splice(0).map((p) => p.dispose()));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function spawnFakeHost(): HostProcess {
  const dir = mkdtempSync(join(tmpdir(), "host-process-ndjson-"));
  dirs.push(dir);
  const binaryPath = join(dir, "fake-host-core");
  writeFileSync(binaryPath, `#!/usr/bin/env node\n${fakeHost}`);
  chmodSync(binaryPath, 0o755);
  const host = new HostProcess({
    binaryPath,
    dataDir: dir,
    onStderr: () => {},
  });
  processes.push(host);
  return host;
}

describe("HostProcess streaming NDJSON receiver", () => {
  it("resolves a >1 MiB session.get reply after dropping a malformed frame", async () => {
    const host = spawnFakeHost();
    const detail = await host.call<{
      session: {
        messages: { id: string; content: string }[];
        compactions: { retainedTail: { id: string; content: string }[] }[];
        compaction: { retainedTail: { id: string }[] };
      };
    }>("session.get", { id: "s1" }, 30_000);
    expect(detail.session.messages).toHaveLength(40);
    expect(detail.session.messages[39]?.id).toBe("m39");
    expect(detail.session.messages[39]?.content).toHaveLength(30000 + 2);
    expect(detail.session.compactions[0]?.retainedTail[0]?.content).toHaveLength(30000);
    expect(detail.session.compaction.retainedTail).toEqual([{ id: "t2" }]);

    // The retained first reply must not disturb the second streaming parse.
    const source = await host.call<{
      messages: { id: string; content: string }[];
      compactions: { retainedTail: { id: string }[] }[];
      source: null;
    }>("session.getCompactionSource", { sessionId: "s1" }, 30_000);
    expect(source.messages[0]?.content).toHaveLength(30000);
    expect(source.compactions[0]?.retainedTail).toEqual([{ id: "t1", content: "tail" }]);
    expect(source.source).toBeNull();
    // First reply still intact after the second parse.
    expect(detail.session.messages[0]?.id).toBe("m0");
  });

  it("still resolves small replies and notifications", async () => {
    const host = spawnFakeHost();
    await expect(host.call("app.handshake", {}, 10_000)).resolves.toEqual({ ok: true });
  });
});
