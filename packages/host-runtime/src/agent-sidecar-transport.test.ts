import { afterEach, expect, it, vi } from "vitest";
import { AgentSidecar, type SidecarHostLink } from "./agent-sidecar.js";

// Real stdio child: relays `probe` calls to a reverse host.proxy request and
// folds the parent's reply back onto the probe's pending id, the same shape
// agent-sidecar-host-proxy.test.ts uses. `ping` answers outgoing calls.
const child = `const rl=require('node:readline').createInterface({input:process.stdin});
const pending=new Map(); rl.on('line',line=>{let m; try{m=JSON.parse(line);}catch{return;}
if(m.method==='probe'){pending.set('r'+m.id,m.id);process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:'r'+m.id,method:'host.proxy',params:m.params})+'\\n');}
else if(m.id!==undefined&&pending.has(m.id)){const id=pending.get(m.id);pending.delete(m.id);process.stdout.write(JSON.stringify({...m,id})+'\\n');}
else if(m.method==='ping'&&m.id!==undefined){process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:'pong'})+'\\n');}});`;

const MAX_WRITE_BYTES = 64 * 1024;

const sidecars: AgentSidecar[] = [];
afterEach(async () => {
  await Promise.all(sidecars.splice(0).map((sidecar) => sidecar.dispose()));
});

type StdinInstrument = {
  writes: Buffer[];
  maxWrite: () => number;
  raw: () => string;
  lines: () => string[];
};

function instrumentStdin(sidecar: AgentSidecar): StdinInstrument {
  const stdin = (sidecar as unknown as { child: { stdin: NodeJS.WritableStream } }).child.stdin;
  const original = stdin.write.bind(stdin) as (...args: unknown[]) => boolean;
  const writes: Buffer[] = [];
  (stdin as unknown as { write: (...args: unknown[]) => boolean }).write = (
    chunk: unknown,
    encodingOrCallback?: unknown,
    callback?: unknown,
  ) => {
    const encoding =
      typeof encodingOrCallback === "string" ? encodingOrCallback : "utf8";
    writes.push(
      Buffer.isBuffer(chunk)
        ? Buffer.from(chunk)
        : Buffer.from(String(chunk), encoding as BufferEncoding),
    );
    if (typeof encodingOrCallback === "function") return original(chunk, encodingOrCallback);
    if (callback) return original(chunk, encodingOrCallback, callback);
    return original(chunk, encodingOrCallback);
  };
  return {
    writes,
    maxWrite: () => writes.reduce((max, w) => Math.max(max, w.length), 0),
    raw: () => Buffer.concat(writes).toString("utf8"),
    lines: () =>
      Buffer.concat(writes)
        .toString("utf8")
        .split("\n")
        .filter((line) => line.length > 0),
  };
}

function stdinOf(sidecar: AgentSidecar): NodeJS.WritableStream {
  return (sidecar as unknown as { child: { stdin: NodeJS.WritableStream } }).child.stdin;
}

function harness(respond?: (method: string) => unknown) {
  const sidecar = new AgentSidecar({
    launch: { command: process.execPath, args: ["-e", child] },
    onStderr: () => {},
  });
  sidecars.push(sidecar);
  let notify: ((method: string, params: unknown) => void) | null = null;
  const host: SidecarHostLink = {
    async call<T>(method: string): Promise<T> {
      return respond?.(method) as T;
    },
    onNotification: (handler) => {
      notify = handler;
      return () => undefined;
    },
    onExit: () => () => undefined,
  };
  sidecar.setHost(host);
  const probe = (method: string) =>
    sidecar.call<Record<string, unknown>>("probe", {
      method,
      params: { sessionId: "s" },
    });
  return {
    sidecar,
    probe,
    notifyHost: (method: string, params: unknown) => notify?.(method, params),
  };
}

function message(id: string, content: string) {
  return { id, role: "user", content };
}

function compaction(id: string, retainedTailSize: number, entries = 12) {
  return {
    id,
    summary: `summary-${id}`,
    throughMessageId: `m-${id}`,
    tokensBefore: 10,
    retainedTail: Array.from({ length: entries }, (_, i) =>
      message(`${id}-tail-${i}`, "t".repeat(retainedTailSize)),
    ),
    createdAt: "2026-01-01T00:00:00.000Z",
  };
}

// The exact legacy frame for a proxy reply, rebuilt around the id the child
// actually used so key order and escaping are compared byte for byte.
function legacyFrame(id: unknown, result: unknown): string {
  return `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":${JSON.stringify(result)}}`;
}

function replyFrameLine(inst: StdinInstrument, result: unknown): string {
  const expectedTail = `,"result":${JSON.stringify(result)}}`;
  const line = inst
    .lines()
    .find((candidate) => candidate.includes(expectedTail));
  if (!line) throw new Error("reply frame line not found in stdin writes");
  return line;
}

function expectExactReply(inst: StdinInstrument, result: unknown) {
  const line = replyFrameLine(inst, result);
  const parsed = JSON.parse(line) as { id: unknown };
  expect(line).toBe(legacyFrame(parsed.id, result));
  expect(inst.maxWrite()).toBeLessThanOrEqual(MAX_WRITE_BYTES);
}

it("streams session.getCompactionSource as one exact legacy frame in bounded writes", async () => {
  const result = {
    messages: Array.from({ length: 24 }, (_, i) =>
      message(`m${i}`, "x".repeat(9_000)),
    ),
    compactions: [compaction("c1", 5_000), compaction("c2", 6_000)],
    source: { throughMessageId: "m23", prefixDigest: "abc", baseCheckpointId: null },
  };
  const { sidecar, probe } = harness((method) => {
    if (method === "session.getCompactionSource") return result;
    throw new Error(`unexpected ${method}`);
  });
  const inst = instrumentStdin(sidecar);
  await expect(probe("session.getCompactionSource")).resolves.toEqual(result);
  expectExactReply(inst, result);
  expect(inst.writes.length).toBeGreaterThan(1);
});

it("streams session.get as one exact legacy frame in bounded writes", async () => {
  const last = compaction("c2", 7_000);
  const result = {
    session: {
      id: "s",
      title: "t",
      messages: Array.from({ length: 20 }, (_, i) =>
        message(`m${i}`, "y".repeat(9_000)),
      ),
      compactions: [compaction("c1", 5_000), last],
      compaction: last,
      historyContext: [message("ctx", "h".repeat(8_000))],
      historyRuns: [{ firstKeptMessageId: "m0", throughMessageId: "m5" }],
      planHistory: [{ id: "p1", text: "z".repeat(9_000) }],
    },
  };
  const { sidecar, probe } = harness((method) => {
    if (method === "session.get") return result;
    throw new Error(`unexpected ${method}`);
  });
  const inst = instrumentStdin(sidecar);
  await expect(probe("session.get")).resolves.toEqual(result);
  expectExactReply(inst, result);
});

it("preserves Unicode and surrogate pairs across chunk boundaries", async () => {
  // Emoji straddles both the 16K code-unit slice seam and the 64KiB byte seam.
  const content =
    "a".repeat(16_383) +
    "😀".repeat(20_000) +
    "é🚀".repeat(20_000) +
    "b".repeat(5_000);
  const result = {
    messages: [message("m0", content)],
    compactions: [],
    source: null,
  };
  const { sidecar, probe } = harness(() => result);
  const inst = instrumentStdin(sidecar);
  await expect(probe("session.getCompactionSource")).resolves.toEqual(result);
  expectExactReply(inst, result);
});

it("bounds writes for one huge single message record", async () => {
  const result = {
    messages: [message("m0", "q".repeat(400_000))],
    compactions: [],
    source: null,
  };
  const { sidecar, probe } = harness(() => result);
  const inst = instrumentStdin(sidecar);
  await expect(probe("session.getCompactionSource")).resolves.toEqual(result);
  expectExactReply(inst, result);
});

it("keeps empty and null history fields byte-exact", async () => {
  const source = {
    messages: [],
    compactions: [],
    source: null,
  };
  const sessionResult = {
    session: {
      id: "s",
      messages: null,
      compactions: undefined,
      compaction: null,
      historyContext: [],
      historyRuns: null,
      planHistory: undefined,
    },
  };
  const { sidecar, probe } = harness((method) =>
    method === "session.get" ? sessionResult : source,
  );
  const inst = instrumentStdin(sidecar);
  await expect(probe("session.getCompactionSource")).resolves.toEqual(source);
  expectExactReply(inst, source);
  await expect(probe("session.get")).resolves.toEqual(
    JSON.parse(JSON.stringify(sessionResult)),
  );
  expectExactReply(inst, sessionResult);
});

it("does not interleave concurrent replies, notifications, and outgoing calls", async () => {
  const bigResult = {
    messages: Array.from({ length: 16 }, (_, i) =>
      message(`m${i}`, "n".repeat(9_000)),
    ),
    compactions: [compaction("c1", 4_000)],
    source: null,
  };
  const { sidecar, probe, notifyHost } = harness((method) => {
    if (method === "session.getCompactionSource") return bigResult;
    return { forwarded: method };
  });
  const inst = instrumentStdin(sidecar);
  const replies = [
    probe("session.getCompactionSource"),
    probe("session.getCompactionSource"),
    probe("worktree.delegate.create"),
  ];
  notifyHost("turn.updated", { note: "n".repeat(5_000) });
  notifyHost("turn.updated", { note: "second" });
  const ping = sidecar.call<string>("ping", {});
  await expect(ping).resolves.toBe("pong");
  await expect(replies[0]).resolves.toEqual(bigResult);
  await expect(replies[1]).resolves.toEqual(bigResult);
  await expect(replies[2]).resolves.toEqual({ forwarded: "worktree.delegate.create" });

  const parsed = inst.lines().map((line) => JSON.parse(line) as Record<string, unknown>);
  expect(parsed.filter((m) => m.method === "host.notification")).toHaveLength(2);
  expect(parsed.filter((m) => m.method === "ping")).toHaveLength(1);
  const repliesSeen = parsed.filter(
    (m) => typeof m.id === "string" && (m.id as string).startsWith("r"),
  );
  expect(repliesSeen).toHaveLength(3);
  expect(inst.maxWrite()).toBeLessThanOrEqual(MAX_WRITE_BYTES);
});

// Replace stdin.write with a gate: each chunk is held until the test releases
// it, which forwards the bytes and only then invokes the write callback.
function gateStdin(sidecar: AgentSidecar) {
  const stdin = stdinOf(sidecar);
  const original = stdin.write.bind(stdin) as (...args: unknown[]) => boolean;
  type Pending = { chunk: Buffer; callback?: (error?: Error | null) => void };
  const pending: Pending[] = [];
  const written: Buffer[] = [];
  let inFlight = 0;
  let maxInFlight = 0;
  (stdin as unknown as { write: (...args: unknown[]) => boolean }).write = (
    chunk: unknown,
    encodingOrCallback?: unknown,
    callback?: unknown,
  ) => {
    const cb =
      typeof encodingOrCallback === "function"
        ? (encodingOrCallback as Pending["callback"])
        : typeof callback === "function"
          ? (callback as Pending["callback"])
          : undefined;
    const buf = Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(String(chunk));
    pending.push({ chunk: buf, callback: cb });
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    return true;
  };
  return {
    pending,
    written,
    maxInFlight: () => maxInFlight,
    releaseNext(failWith?: Error) {
      const next = pending.shift();
      if (!next) return false;
      inFlight -= 1;
      if (failWith) {
        next.callback?.(failWith);
        return true;
      }
      written.push(next.chunk);
      original(next.chunk, () => next.callback?.());
      return true;
    },
  };
}

async function driveGate(
  gate: ReturnType<typeof gateStdin>,
  settled: Promise<unknown>,
): Promise<void> {
  let done = false;
  void settled.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  while (!done) {
    if (gate.pending.length > 0) gate.releaseNext();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

it("awaits each write callback before emitting the next chunk", async () => {
  const result = {
    messages: Array.from({ length: 10 }, (_, i) =>
      message(`m${i}`, "g".repeat(9_000)),
    ),
    compactions: [],
    source: null,
  };
  const { sidecar, probe } = harness(() => result);
  const gate = gateStdin(sidecar);
  const reply = probe("session.getCompactionSource");
  await driveGate(gate, reply);
  await expect(reply).resolves.toEqual(result);
  expect(gate.maxInFlight()).toBe(1);
  expect(
    gate.written.reduce((max, w) => Math.max(max, w.length), 0),
  ).toBeLessThanOrEqual(MAX_WRITE_BYTES);
});

it("settles the in-flight frame and destroys stdin when disposed mid-frame", async () => {
  const result = {
    messages: Array.from({ length: 10 }, (_, i) =>
      message(`m${i}`, "d".repeat(9_000)),
    ),
    compactions: [],
    source: null,
  };
  const { sidecar, probe } = harness(() => result);
  const gate = gateStdin(sidecar);
  const reply = probe("session.getCompactionSource");
  const assertion = expect(reply).rejects.toThrow(/disposed|exited|unavailable/i);
  await vi.waitFor(() => expect(gate.pending.length).toBeGreaterThan(0));
  await sidecar.dispose();
  await assertion;
  expect(stdinOf(sidecar).destroyed).toBe(true);
  const heldAtDispose = gate.pending.length;
  gate.releaseNext();
  // Nothing further is queued behind the disposed frame.
  await new Promise((resolve) => setImmediate(resolve));
  expect(gate.pending.length).toBeLessThanOrEqual(heldAtDispose);
});

it("closes the transport without an error frame when a write fails mid-frame", async () => {
  const result = {
    messages: Array.from({ length: 10 }, (_, i) =>
      message(`m${i}`, "f".repeat(9_000)),
    ),
    compactions: [],
    source: null,
  };
  const { sidecar, probe } = harness(() => result);
  const gate = gateStdin(sidecar);
  const reply = probe("session.getCompactionSource");
  const assertion = expect(reply).rejects.toThrow(/boom|exited|unavailable/i);
  // Drive the gate until at least one reply chunk is on the wire, so the
  // failure lands genuinely mid-frame (after the outgoing probe call).
  await vi.waitFor(() => {
    if (Buffer.concat(gate.written).toString("utf8").includes('"result":')) return;
    if (gate.pending.length > 0) gate.releaseNext();
    throw new Error("waiting for reply bytes");
  });
  await vi.waitFor(() => expect(gate.pending.length).toBeGreaterThan(0));
  gate.releaseNext(new Error("boom"));
  await assertion;
  expect(stdinOf(sidecar).destroyed).toBe(true);
  // Bytes sent so far are a partial frame: no newline terminator, and no
  // JSON-RPC error frame was appended after it.
  const sent = Buffer.concat(gate.written).toString("utf8");
  expect(sent.length).toBeGreaterThan(0);
  expect(sent.endsWith("\n")).toBe(false);
  expect(sent).not.toContain('"error"');
  await expect(sidecar.call("ping", {})).rejects.toThrow(/unavailable|exited/i);
});

it("closes the transport without an error frame when mid-frame serialization fails", async () => {
  const bad = {
    id: "bad",
    role: "user",
    toJSON() {
      throw new Error("cannot serialize");
    },
  };
  const result = {
    messages: [message("m0", "ok"), bad],
    compactions: [],
    source: null,
  };
  const { sidecar, probe } = harness(() => result);
  const inst = instrumentStdin(sidecar);
  await expect(probe("session.getCompactionSource")).rejects.toThrow(/cannot serialize|exited|unavailable/i);
  expect(stdinOf(sidecar).destroyed).toBe(true);
  const raw = inst.raw();
  // Partial frame only: the reply never terminated and no error frame followed.
  expect(raw.trimEnd().endsWith("object")).toBe(false);
  expect(raw.endsWith("\n")).toBe(false);
  expect(raw).not.toContain('"error"');
  expect(raw).toContain('"messages":[{"id":"m0"');
});

it("keeps the legacy error frame when serialization fails before the frame", async () => {
  const evil = {
    messages: [],
    compactions: [],
    source: null,
    toJSON() {
      throw new Error("top-level cannot serialize");
    },
  };
  const { sidecar, probe } = harness((method) => {
    if (method === "session.getCompactionSource") return evil;
    return { forwarded: method };
  });
  const inst = instrumentStdin(sidecar);
  await expect(probe("session.getCompactionSource")).rejects.toThrow(
    /top-level cannot serialize/,
  );
  expect(stdinOf(sidecar).destroyed).toBe(false);
  const errorLine = inst
    .lines()
    .map((line) => JSON.parse(line) as { error?: { message?: string } })
    .find((frame) => frame.error?.message?.includes("top-level"));
  expect(errorLine).toBeDefined();
  await expect(probe("worktree.delegate.create")).resolves.toEqual({
    forwarded: "worktree.delegate.create",
  });
});

it("keeps prior framing intact when the host call itself fails", async () => {
  const { sidecar, probe } = harness((method) => {
    if (method === "session.get") throw new Error("session not found");
    return { forwarded: method };
  });
  const inst = instrumentStdin(sidecar);
  await expect(probe("session.get")).rejects.toThrow(/session not found/);
  expect(stdinOf(sidecar).destroyed).toBe(false);
  await expect(probe("worktree.delegate.create")).resolves.toEqual({
    forwarded: "worktree.delegate.create",
  });
  for (const line of inst.lines()) expect(() => JSON.parse(line)).not.toThrow();
});

it("keeps session.get result key order byte-exact around the session key", async () => {
  const result = {
    extra: 1,
    session: {
      id: "s",
      messages: Array.from({ length: 8 }, (_, i) =>
        message(`m${i}`, "s".repeat(9_000)),
      ),
      compactions: [compaction("c1", 4_000)],
    },
    tail: "after-the-session",
  };
  const { sidecar, probe } = harness((method) => {
    if (method === "session.get") return result;
    throw new Error(`unexpected ${method}`);
  });
  const inst = instrumentStdin(sidecar);
  await expect(probe("session.get")).resolves.toEqual(result);
  expectExactReply(inst, result);
  const line = replyFrameLine(inst, result);
  expect(line.indexOf('"extra":1')).toBeGreaterThan(-1);
  expect(line.indexOf('"extra":1')).toBeLessThan(line.indexOf('"session":'));
  expect(line.indexOf('"session":')).toBeLessThan(
    line.indexOf('"tail":"after-the-session"'),
  );
});

it("settles a queued reply frame without emitting it when disposed before its first byte", async () => {
  const resultA = {
    messages: [message("a0", "A".repeat(50_000))],
    compactions: [],
    source: null,
  };
  const resultB = {
    session: {
      id: "s",
      messages: [message("b0", "BBBB-MARKER")],
      compactions: [],
    },
  };
  const { sidecar, probe } = harness((method) => {
    if (method === "session.getCompactionSource") return resultA;
    if (method === "session.get") return resultB;
    throw new Error(`unexpected ${method}`);
  });
  const gate = gateStdin(sidecar);
  const replyA = probe("session.getCompactionSource");
  const replyB = probe("session.get");
  const assertionA = expect(replyA).rejects.toThrow(/disposed|exited|unavailable/i);
  const assertionB = expect(replyB).rejects.toThrow(/disposed|exited|unavailable/i);
  // Drive until the first reply frame is in flight; the second reply is
  // queued behind it and has not emitted its first byte yet.
  await vi.waitFor(() => {
    const sent = Buffer.concat(gate.written).toString("utf8");
    const held = gate.pending[0]?.chunk.toString("utf8") ?? "";
    if (sent.includes('"result":') || held.includes('"result":')) return;
    if (gate.pending.length > 0) gate.releaseNext();
    throw new Error("waiting for first reply frame in flight");
  });
  await sidecar.dispose();
  await assertionA;
  await assertionB;
  expect(stdinOf(sidecar).destroyed).toBe(true);
  gate.releaseNext();
  await new Promise((resolve) => setImmediate(resolve));
  // The queued second frame never emitted a byte, and nothing is left held.
  expect(gate.pending.length).toBe(0);
  const sent = Buffer.concat(gate.written).toString("utf8");
  expect(sent.match(/"result":/g)).toHaveLength(1);
  expect(sent).not.toContain("BBBB-MARKER");
  expect(sent).not.toContain('"error"');
});

it("closes the transport without an error frame when the first reply write fails", async () => {
  const result = {
    messages: Array.from({ length: 6 }, (_, i) =>
      message(`m${i}`, "f".repeat(9_000)),
    ),
    compactions: [],
    source: null,
  };
  const { sidecar, probe } = harness(() => result);
  const gate = gateStdin(sidecar);
  const reply = probe("session.getCompactionSource");
  const assertion = expect(reply).rejects.toThrow(/boom|exited|unavailable/i);
  // Drive until the reply frame's first chunk is the held write, then fail
  // that first write before any reply byte reaches the child.
  await vi.waitFor(() => {
    const held = gate.pending[0]?.chunk.toString("utf8") ?? "";
    if (held.includes('"result":')) return;
    if (gate.pending.length > 0) gate.releaseNext();
    throw new Error("waiting for first reply chunk");
  });
  gate.releaseNext(new Error("boom"));
  await assertion;
  expect(stdinOf(sidecar).destroyed).toBe(true);
  const sent = Buffer.concat(gate.written).toString("utf8");
  // Only the complete outgoing probe call is on the wire: no partial reply
  // bytes and no JSON-RPC error frame glued after them.
  const lines = sent.split("\n").filter((line) => line.length > 0);
  expect(lines).toHaveLength(1);
  expect(JSON.parse(lines[0] ?? "{}")).toMatchObject({ method: "probe" });
  expect(sent).not.toContain('"error"');
  await expect(sidecar.call("ping", {})).rejects.toThrow(/unavailable|exited/i);
});

// Native omission semantics: a value with no JSON text (undefined, function,
// symbol, or toJSON(key) returning one of those) is dropped from objects and
// nulled in arrays. The manual walkers must decide omission BEFORE emitting
// the property key, exactly as legacy whole-frame serialization did, and
// toJSON receives the real property key / array index as native passes it.
function omitToJSON(): Record<string, unknown> {
  return {
    toJSON(key: string) {
      return key === "omit" ? undefined : { kept: true };
    },
  };
}

function omitAtIndex(index: string): Record<string, unknown> {
  return {
    toJSON(key: string) {
      return key === index ? undefined : { kept: true };
    },
  };
}

it("omits nested toJSON-undefined properties at every container level", async () => {
  const compactionRecord = {
    id: "c1",
    omit: omitToJSON(),
    summary: "s",
    retainedTail: [
      message("t0", "ok"),
      omitAtIndex("1"),
      undefined,
      () => 1,
      Symbol("tail"),
    ],
  };
  const sourceResult = {
    messages: [
      message("m0", "ok"),
      omitAtIndex("1"),
      undefined,
      () => 1,
      Symbol("msg"),
    ],
    compactions: [compactionRecord],
    source: {
      throughMessageId: "m0",
      omit: omitToJSON(),
      prefixDigest: "abc",
      baseCheckpointId: null,
    },
    omit: omitToJSON(),
    droppedFn: () => 1,
    droppedSym: Symbol("root"),
    droppedUndef: undefined,
  };
  const sessionResult = {
    omit: omitToJSON(),
    session: {
      id: "s",
      omit: omitToJSON(),
      messages: [
        message("m0", "ok"),
        omitAtIndex("1"),
        undefined,
        () => 1,
        Symbol("msg"),
      ],
      compactions: [compactionRecord],
      compaction: compactionRecord,
      historyContext: [omitAtIndex("0")],
      historyRuns: [omitAtIndex("0")],
      planHistory: [omitAtIndex("0")],
      note: { omit: omitToJSON(), kept: "yes" },
      droppedFn: () => 1,
    },
    droppedUndef: undefined,
  };
  const { sidecar, probe } = harness((method) =>
    method === "session.get" ? sessionResult : sourceResult,
  );
  const inst = instrumentStdin(sidecar);
  await expect(probe("session.getCompactionSource")).resolves.toEqual(
    JSON.parse(JSON.stringify(sourceResult)),
  );
  expectExactReply(inst, sourceResult);
  await expect(probe("session.get")).resolves.toEqual(
    JSON.parse(JSON.stringify(sessionResult)),
  );
  expectExactReply(inst, sessionResult);
});

it("omits a root result with no JSON text for both history methods", async () => {
  let rootResult: unknown;
  const { sidecar, probe } = harness(() => rootResult);
  const inst = instrumentStdin(sidecar);
  const replyLines = () =>
    inst
      .lines()
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter(
        (frame) =>
          typeof frame.id === "string" && (frame.id as string).startsWith("r"),
      );
  const roots: Array<[string, unknown]> = [
    ["session.get", undefined],
    ["session.getCompactionSource", { toJSON: () => undefined }],
    ["session.get", () => 1],
    ["session.getCompactionSource", Symbol("root")],
  ];
  for (const [method, value] of roots) {
    rootResult = value;
    // The folded reply carries no result member, so it resolves undefined.
    await expect(probe(method)).resolves.toBeUndefined();
  }
  const replies = replyLines();
  expect(replies).toHaveLength(roots.length);
  for (const reply of replies) {
    expect(reply).not.toHaveProperty("result");
    expect(Object.keys(reply)).toEqual(["jsonrpc", "id"]);
  }
  expect(inst.maxWrite()).toBeLessThanOrEqual(MAX_WRITE_BYTES);
});

it("calls a stateful session toJSON exactly once at its real key", async () => {
  let sessionResult: unknown;
  const { sidecar, probe } = harness((method) => {
    if (method === "session.get") return sessionResult;
    throw new Error(`unexpected ${method}`);
  });
  const inst = instrumentStdin(sidecar);

  // First native return wins: a second call would emit different bytes.
  const firstKeys: string[] = [];
  let firstCalls = 0;
  const firstSession = {
    id: "s",
    toJSON(key: string) {
      firstCalls += 1;
      firstKeys.push(key);
      return firstCalls === 1
        ? { id: "s", marker: "first" }
        : { id: "s", marker: "second" };
    },
  };
  sessionResult = { extra: 1, session: firstSession, tail: "after-the-session" };
  const firstExpected = {
    extra: 1,
    session: { id: "s", marker: "first" },
    tail: "after-the-session",
  };
  await expect(probe("session.get")).resolves.toEqual(firstExpected);
  expectExactReply(inst, firstExpected);
  expect(firstCalls).toBe(1);
  expect(firstKeys).toEqual(["session"]);

  // First return omits the session; a second call must never happen (it
  // would throw and wrongly close the transport mid-frame).
  const omitKeys: string[] = [];
  let omitCalls = 0;
  const omitSession = {
    id: "s",
    toJSON(key: string) {
      omitCalls += 1;
      omitKeys.push(key);
      if (omitCalls === 1) return undefined;
      throw new Error("second session toJSON call");
    },
  };
  sessionResult = { extra: 1, session: omitSession, tail: "after-the-session" };
  const omitExpected = { extra: 1, tail: "after-the-session" };
  await expect(probe("session.get")).resolves.toEqual(omitExpected);
  expectExactReply(inst, omitExpected);
  expect(omitCalls).toBe(1);
  expect(omitKeys).toEqual(["session"]);
  expect(stdinOf(sidecar).destroyed).toBe(false);
});

it("settles pending work without an uncaught exception when stdin emits an error", async () => {
  const result = {
    messages: [message("m0", "e".repeat(50_000))],
    compactions: [],
    source: null,
  };
  const { sidecar, probe } = harness(() => result);
  const gate = gateStdin(sidecar);
  const reply = probe("session.getCompactionSource");
  const assertion = expect(reply).rejects.toThrow(
    /stdin boom|disposed|exited|unavailable/i,
  );
  await vi.waitFor(() => expect(gate.pending.length).toBeGreaterThan(0));
  const stdin = stdinOf(sidecar) as unknown as {
    emit(event: "error", error: Error): boolean;
  };
  // An unhandled 'error' event on a stream throws; the sidecar must route
  // it through its close path instead (vitest fails the run otherwise).
  stdin.emit("error", new Error("stdin boom"));
  await assertion;
  expect(stdinOf(sidecar).destroyed).toBe(true);
  await new Promise((resolve) => setImmediate(resolve));
  expect(Buffer.concat(gate.written).toString("utf8")).not.toContain('"error"');
  await expect(sidecar.call("ping", {})).rejects.toThrow(/unavailable|exited/i);
});
