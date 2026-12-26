#!/usr/bin/env node
// Real-Rust equivalence check for the bounded seed seam: import-all vs
// import-prefix + sequential appends, on two isolated Host profiles.
// Gated: runs only with PI_SEED_RPC_TEST=1 or an explicit --go argument
// (parent-coordinated slot; this spawns the real Rust host). Default run is
// a skip with the exact command. Requires an existing host-core binary
// (PI_DESKTOP_HOST_BIN or target/debug/pi-desktop-host-core); all state is
// in temp dirs, no real app/API is touched.
//   PI_SEED_RPC_TEST=1 node --test scripts/e2e/taskflow-harness-seed-rpc.test.mjs
//   node scripts/e2e/taskflow-harness-seed-rpc.test.mjs --go
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Host, resolveHostBinary } from "./host.mjs";
import { seedSessionRows } from "./session-seed.mjs";
import { seedSession } from "./taskflow-harness.mjs";

const ENABLED = process.env.PI_SEED_RPC_TEST === "1" || process.argv.includes("--go");
const AT = "2026-01-01T00:00:00.000Z";

function rows() {
  return [
    { id: "u1", role: "user", content: "hello seed", createdAt: AT, status: "complete", attachments: [{ kind: "file", name: "note.txt", ref: "fixture/note.txt", mimeType: "text/plain", size: 12 }] },
    { id: "a1", role: "assistant", content: "carrier", createdAt: AT, status: "complete", usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } },
    {
      id: "task-1", role: "tool", content: "", createdAt: AT, toolName: "Task", toolCallId: "task-1", toolStatus: "success",
      toolArgs: { agent: "explorer", description: "Chain 0 audit", task: "brief" },
      toolResult: { content: [{ type: "text", text: "done" }], details: { delegationId: "del-0", status: "completed", usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } } },
    },
    { id: "sub-a", role: "assistant", content: "sub work", createdAt: AT, status: "complete", parentToolCallId: "task-1", agentName: "explorer", usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 } },
    {
      id: "sub-t", role: "tool", content: "", createdAt: AT, toolName: "Read", toolCallId: "sub-t", toolStatus: "success", parentToolCallId: "task-1", agentName: "explorer",
      toolArgs: { path: "fixture.txt" }, toolResult: { content: [{ type: "text", text: "file body" }] },
    },
    {
      id: "task-2", role: "tool", content: "", createdAt: AT, toolName: "Task", toolCallId: "task-2", toolStatus: "success",
      toolArgs: { agent: "explorer", description: "Continuation 0.1", task: "brief", resume: "del-0" },
      toolResult: { content: [{ type: "text", text: "done 2" }], details: { delegationId: "del-0-1", status: "completed" } },
    },
    { id: "u2", role: "user", content: "tail question", createdAt: AT, status: "complete" },
  ];
}

function sessionFor(id) {
  return {
    id, title: "seed rpc equivalence", messageCount: 0, projectPath: "/tmp/seed-rpc-project",
    modelId: "taskflow-fixture", providerId: "provider-fixture", agentId: "agent", mode: "agent",
    thinkingLevel: "off", permissionMode: "auto", updatedAt: AT, createdAt: AT, scheduledRun: false,
  };
}

// Fields the two paths may legitimately differ on (server-stamped): session
// updatedAt, default timestamps the host fills, and absolute coordinate
// values. Coordinates must still be strictly ordered and anchors consistent
// within each read; measured by relative order below, never normalized away.
const SERVER_STAMPED = new Set(["updatedAt"]);
const COORD_FIELDS = new Set(["announceOrder", "canonicalCoord", "canonicalPosition", "contextAnchor"]);

test("seed RPC equivalence: import-all vs prefix+append on isolated hosts", { skip: !ENABLED && "set PI_SEED_RPC_TEST=1 or pass --go to run against the real Rust host (parent-coordinated slot)" }, async () => {
  const binary = resolveHostBinary();
  const input = rows();
  const results = [];
  for (const mode of ["import", "prefix-append"]) {
    const dataDir = mkdtempSync(join(tmpdir(), `seed-rpc-${mode}-`));
    const host = new Host(binary, dataDir, { quiet: true });
    try {
      await host.start();
      const sessionId = `seed-rpc-${mode}-session`;
      const budgetBytes = mode === "import" ? 32 * 1024 * 1024 : 900;
      const seed = await seedSessionRows({
        call: (method, params) => host.call(method, params),
        sessionId,
        session: sessionFor(sessionId),
        rows: input,
        budgetBytes,
      });
      const detail = await host.call("session.get", { id: sessionId, announceOrder: true });
      results.push({ mode, seed, detail: detail.session });
    } finally {
      await host.stop();
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
  const [a, b] = results;
  assert.equal(a.seed.strategy, "import-only");
  assert.equal(b.seed.strategy, "import-prefix-append");
  assert.ok(b.seed.prefixCount >= 1 && b.seed.prefixCount < input.length);
  assert.equal(a.detail.messageCount, input.length);
  assert.equal(b.detail.messageCount, input.length);
  assert.equal(a.detail.messages.length, input.length);
  assert.equal(b.detail.messages.length, input.length);
  for (let i = 0; i < input.length; i += 1) {
    const serverA = a.detail.messages[i];
    const serverB = b.detail.messages[i];
    const keys = new Set([...Object.keys(serverA), ...Object.keys(serverB)]);
    for (const key of keys) {
      if (SERVER_STAMPED.has(key) || COORD_FIELDS.has(key)) continue;
      assert.deepEqual(serverB[key], serverA[key], `row ${input[i].id} field ${key} differs between import and prefix+append`);
    }
    assert.equal(serverB.id, input[i].id);
    assert.equal(serverB.role, input[i].role);
    assert.equal(serverB.content, input[i].content);
  }
  // Coordinate strictness within each read (values may differ absolutely).
  for (const { detail } of results) {
    const coords = detail.messages.map((m) => m.announceOrder).filter((v) => typeof v === "number");
    for (let i = 1; i < coords.length; i += 1) assert.ok(coords[i] > coords[i - 1], `announceOrder strictly increasing: ${coords.join(",")}`);
  }
  // Compact actual evidence for the parent report: strategies, counts,
  // server-stamped updatedAt values, and per-read coordinate sequences.
  // No message content is printed.
  console.log(JSON.stringify({
    evidence: results.map(({ mode, seed, detail }) => ({
      mode,
      strategy: seed.strategy,
      prefixCount: seed.prefixCount,
      appendedCount: seed.appendedCount,
      importRequestBytes: seed.importRequestBytes,
      maxRequestBytes: seed.maxRequestBytes,
      messageCount: detail.messageCount,
      updatedAt: detail.updatedAt ?? null,
      announceOrder: detail.messages.map((m) => m.announceOrder ?? null),
      canonicalCoord: detail.messages.map((m) => m.canonicalCoord ?? null),
    })),
  }));
});
// Ungated regression test (fake binary, no real host): when `host.start()`
// fails after spawn (here: handshake protocol mismatch), `seedSession`
// must still stop the spawned child via its finally — never leak it.
test("seedSession stops the seed host when start() fails after spawn", async () => {
  const root = mkdtempSync(join(tmpdir(), "seed-start-failure-"));
  const dataDir = join(root, "data");
  mkdirSync(dataDir, { recursive: true });
  const pidPath = join(dataDir, "host.pid");
  const fakeHost = join(root, "fake-host.mjs");
  const script = [
    "#!/usr/bin/env node",
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    'writeFileSync(join(process.env.PI_DESKTOP_DATA_DIR, "host.pid"), String(process.pid));',
    'let buffer = "";',
    'process.stdin.setEncoding("utf8");',
    'process.stdin.on("data", (chunk) => {',
    "  buffer += chunk;",
    "  let index;",
    '  while ((index = buffer.indexOf("\\n")) >= 0) {',
    "    const line = buffer.slice(0, index);",
    "    buffer = buffer.slice(index + 1);",
    "    let message;",
    "    try { message = JSON.parse(line); } catch { continue; }",
    '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 999 } }) + "\\n");',
    "  }",
    "});",
    "setInterval(() => {}, 1000);",
  ].join("\n") + "\n";
  writeFileSync(fakeHost, script, { mode: 0o755 });
  const pidAlive = (pid) => {
    try { process.kill(pid, 0); return true; } catch { return false; }
  };
  let pid = null;
  try {
    await assert.rejects(
      seedSession({
        hostBinary: fakeHost, dataDir, projectDir: dataDir,
        modelBaseUrl: "http://127.0.0.1:1/v1", title: "start failure", rows: [],
      }),
      /handshake protocol mismatch/,
    );
    pid = Number(readFileSync(pidPath, "utf8").trim());
    const deadline = Date.now() + 5_000;
    while (pidAlive(pid) && Date.now() < deadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 50));
    }
    assert.equal(pidAlive(pid), false, "seed host must be stopped after a failed start");
  } finally {
    if (pid !== null && pidAlive(pid)) {
      try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
});
