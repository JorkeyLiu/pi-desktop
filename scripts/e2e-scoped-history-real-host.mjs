#!/usr/bin/env node
/**
 * E2E-207b/c/d/e — scoped transcript history through the real Desktop build,
 * the real Rust host-core binary, and an isolated synthetic profile.
 *
 * What is real here:
 *   - the renderer is `apps/desktop/out/renderer` from the final source tree;
 *   - Electron Main is the built `apps/desktop/out/main` of the same tree;
 *   - the host is the freshly built `pi-desktop-host-core` executable, reached
 *     over its own NDJSON RPC by the production Main handlers;
 *   - a sidecar proxy around the host records every `session.get` request and
 *     the shape of its real answer, without rewriting either direction.
 *
 * What is synthetic: one temporary data directory, one temporary workspace,
 * one temporary Electron profile, and a transcript fixture written through the
 * host's own `session.import`. No provider, model, agent prompt, personal data
 * directory, or real network call is used.
 *
 * Sequence:
 *   1. sidebar opens the delegate-heavy session -> the main read is scoped
 *      `{kind:"main"}`, bounded, and returns top-level rows only;
 *   2. scrolling to the head loads one older main page and ends at the head;
 *   3. the root Task card opens its own `{kind:"delegation", id}` page; the
 *      panel pages to its head while the main window is replaced and restored;
 *   4. a finalized cached entry reopens with no panel read, while an entry a
 *      live publication touched after its last durable answer reads one tail
 *      page and merges it over the rows it already holds; a second alias of
 *      the chain keeps the same tab and spends no read;
 *   5. searching a nested child opens the owning tab and highlights the row,
 *      while the main transcript never renders that child standalone;
 *   6. a settlement + handoff checkpoint is appended through the host's
 *      `session.appendMessage` runtime path while the launch row is old; the
 *      transcript stays byte-identical and a snapshot sidecar appears;
 *   7. both desktop and host are restarted; the card reads settled, the full
 *      report (and the `TaskWait` batch text) survives, and the recovered
 *      catalog marks an unsettled run `interrupted`, never phantom `running`.
 *
 * Usage:
 *   PI_DESKTOP_HOST_BIN=<freshly built host> node scripts/e2e-scoped-history-real-host.mjs
 *
 * Optional:
 *   PI_SCOPED_ARTIFACT_DIR  directory for screenshots, host log, and result JSON.
 *   PI_SCOPED_BASE_REF      comparison ref for the recorded base (defaults to
 *                           the integration branch, then origin/main).
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { resolveElectronBinary } from "./e2e/boot.mjs";
import { e2eEnv } from "./e2e/visibility.mjs";
import { Host } from "./e2e/host.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const REAL_HOST =
  process.env.PI_DESKTOP_HOST_BIN || join(root, "target/debug/pi-desktop-host-core");
const artifactDir =
  process.env.PI_SCOPED_ARTIFACT_DIR ||
  join(process.env.PI_SCRATCH_DIR || tmpdir(), "artifacts", "scoped-history-real-host");
const { appDir, electronBinary } = resolveElectronBinary(root);
assert(
  existsSync(REAL_HOST),
  `fresh host binary missing at ${REAL_HOST}; build it with cargo build -p host-core --locked first`,
);
assert(
  existsSync(join(appDir, "out/renderer/index.html")) && existsSync(join(appDir, "out/main/index.js")),
  "Desktop build is missing; run the final JS build first",
);
mkdirSync(artifactDir, { recursive: true });

const SESSION_A = "scope-real-delegate-heavy";
const SESSION_B = "scope-real-ordinary";
const SESSION_A_TITLE = "Delegate history fixture";
const SESSION_B_TITLE = "Ordinary conversation";
const DELEGATION = "delegation-1";
const CALL_1 = "call-1";
const CALL_2 = "call-2";
const CALL_3 = "call-3";
const TASK_1 = "task-1-msg";
const TASK_2 = "task-2-msg";
const TASK_3 = "task-3-msg";
const TASK_WAIT = "task-wait-msg";
const WAIT_CALL = "wait-1";
const WAIT_DELEGATION = "delegation-2";
const NESTED_TARGET = "child-1-500";
const NESTED_TOKEN = "REALHOST_NESTED_TARGET_TOKEN";
const TASKWAIT_REPORT =
  "TaskWait batch report for the resumed run: the resumed segment finished and this exact text is the batch the parent read.";
const FINAL_REPORT =
  "Final settled report: the cache misses were traced to a stale session index after restart. " +
  "The index now refreshes from the transcript prefix before the first read, and the restart replay is bounded " +
  "to top-level records. Checkpoint generation one records the installed handoff.";
/**
 * The renderer's local Subagent page policy, read from the source this build
 * ships. One read returns at most this many selected child rows, so the
 * expected read count follows the policy instead of a copied literal.
 */
const SUBAGENT_PAGE = Number(
  /SUBAGENT_HISTORY_PAGE_SIZE = (\d+)/.exec(
    readFileSync(join(root, "apps/desktop/src/lib/subagent-history.ts"), "utf8"),
  )?.[1],
);
assert(Number.isFinite(SUBAGENT_PAGE) && SUBAGENT_PAGE > 0, "the subagent page policy is stated in the renderer source");
/**
 * How the loaded rows of a delegate page reach the DOM: a bounded first run,
 * then bounded batches. Both are read from the source this build ships for the
 * same reason as the page policy - the assertion states the shipped commit
 * shape, not a copied literal.
 */
const SUBAGENT_HYDRATION_FIRST_ROWS = Number(
  /SUBAGENT_HYDRATION_FIRST_ROWS = (\d+)/.exec(
    readFileSync(join(root, "apps/desktop/src/lib/subagent-hydration.ts"), "utf8"),
  )?.[1],
);
const SUBAGENT_HYDRATION_STEP_ROWS = Number(
  /SUBAGENT_HYDRATION_STEP_ROWS = (\d+)/.exec(
    readFileSync(join(root, "apps/desktop/src/lib/subagent-hydration.ts"), "utf8"),
  )?.[1],
);
assert(
  Number.isFinite(SUBAGENT_HYDRATION_FIRST_ROWS) && SUBAGENT_HYDRATION_FIRST_ROWS > 0,
  "the subagent first mount is stated in the renderer source",
);
assert(
  Number.isFinite(SUBAGENT_HYDRATION_STEP_ROWS) && SUBAGENT_HYDRATION_STEP_ROWS > 0,
  "the subagent batch size is stated in the renderer source",
);
/**
 * The chain this real-host fixture pages through: four whole pages plus a short
 * head. Three older reads still start inside the root run's children and the
 * fourth is the read that reaches its first child, so the real-wheel trace
 * keeps both its multi-page coverage and its one prompt-entry observation at
 * the current page policy. The two resume runs add their five and three rows.
 */
const CHAIN_CHILD_TOTAL = 4 * SUBAGENT_PAGE + 101;
const FIRST_RUN_CHILDREN = CHAIN_CHILD_TOTAL - 8;
const TOP_LEVEL_TOTAL = 150;
const ORDINARY_ROWS = 140;
/** Physical index of each run's own `Task` row and of its first selected child. */
const CALL_1_TASK_INDEX = 1;
const CALL_1_FIRST_CHILD = CALL_1_TASK_INDEX + 1;
const CALL_2_TASK_INDEX = CALL_1_TASK_INDEX + 1 + FIRST_RUN_CHILDREN + ORDINARY_ROWS;
const CALL_2_FIRST_CHILD = CALL_2_TASK_INDEX + 1;
const CALL_3_TASK_INDEX = CALL_2_FIRST_CHILD + 5 + 1;
const CALL_3_FIRST_CHILD = CALL_3_TASK_INDEX + 1;
/** The chain's own selected range: every child row it owns, in physical order. */
const CHAIN_SELECTION_START = CALL_1_FIRST_CHILD;
const CHAIN_SELECTION_END = CALL_3_FIRST_CHILD + 3;

const timestamp = (second) =>
  new Date(Date.UTC(2026, 9, 18, 0, 0, second)).toISOString();
const isoAt = (second) => timestamp(second);

function message(id, role, content, extra = {}) {
  return { id, role, content, createdAt: isoAt(2), status: "complete", ...extra };
}

function taskRow(id, callId, delegationId, status, resume, extraDetails = {}) {
  return message(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: status === "running" ? "running" : "success",
    toolArgs: {
      agent: "explorer",
      description: "Trace the cache",
      task: "Trace why the session cache misses after a restart.",
      ...(resume ? { resume } : {}),
    },
    toolResult: {
      details: {
        delegationId,
        agent: "explorer",
        status,
        startedAt: 1_000,
        ...(status === "running" ? {} : { completedAt: 42_000 }),
        modelId: "fixture-model",
        thinkingLevel: "medium",
        toolCalls: 2,
        turns: 1,
        contextTokens: 1234,
        ...extraDetails,
      },
    },
  });
}

function childRow(id, content, callId, extra = {}) {
  return message(id, "assistant", content, {
    parentToolCallId: callId,
    agentName: "explorer",
    ...extra,
  });
}

function fixtureMessages() {
  const rows = [];
  rows.push(message("root-user", "user", "Fix the cache after restart."));
  rows.push(taskRow(TASK_1, CALL_1, DELEGATION, "completed", undefined));
  for (let index = 0; index < FIRST_RUN_CHILDREN; index += 1) {
    const id = `child-1-${index}`;
    rows.push(
      childRow(
        id,
        index === 500
          ? `child chain row ${index} ${NESTED_TOKEN}`
          : `child chain row ${index}`,
        CALL_1,
      ),
    );
  }
  for (let index = 0; index < ORDINARY_ROWS; index += 1) {
    const id = `ordinary-${index}`;
    rows.push(
      message(id, index % 2 === 0 ? "user" : "assistant", `ordinary conversation row ${index}`),
    );
  }
  rows.push(taskRow(TASK_2, CALL_2, WAIT_DELEGATION, "completed", DELEGATION));
  for (let index = 0; index < 5; index += 1) {
    rows.push(childRow(`child-2-${index}`, `resumed chain row ${index}`, CALL_2));
  }
  rows.push(
    message(TASK_WAIT, "tool", "", {
      toolName: "TaskWait",
      toolCallId: WAIT_CALL,
      toolStatus: "success",
      toolResult: {
        details: {
          delegations: [
            {
              delegationId: WAIT_DELEGATION,
              agent: "explorer",
              status: "completed",
              report: TASKWAIT_REPORT,
              startedAt: 1_000,
              completedAt: 42_000,
            },
          ],
        },
      },
    }),
  );
  rows.push(taskRow(TASK_3, CALL_3, "delegation-3", "running", WAIT_DELEGATION));
  rows.push(childRow("child-3-a", "third segment first row", CALL_3));
  rows.push(childRow("child-3-b", "third segment middle row", CALL_3));
  // The delegate's final assistant row is also the report evidence a restart
  // recovers when no TaskWait batch exists for this run.
  rows.push(childRow("child-3-c", FINAL_REPORT, CALL_3));
  for (let index = 0; index < 5; index += 1) {
    rows.push(message(`tail-${index}`, index % 2 === 0 ? "user" : "assistant", `tail row ${index}`));
  }
  return rows;
}

function summary(id, title, createdSecond) {
  return {
    id,
    title,
    messageCount: 0,
    projectPath: null,
    modelId: null,
    providerId: null,
    agentId: "default",
    mode: "agent",
    thinkingLevel: "medium",
    permissionMode: "auto",
    updatedAt: isoAt(createdSecond),
    createdAt: isoAt(createdSecond),
    scheduledRun: false,
  };
}

function sha256(buffer) {
  return createHash("sha256").update(buffer).digest("hex");
}

function transcriptFiles(dataDir) {
  return readdirSync(dataDir, { recursive: true })
    .filter((name) => String(name).endsWith(".jsonl"))
    .map((name) => join(dataDir, String(name)));
}

/** One append-only proxy in front of the real host, logging RPC shape only. */
function writeHostProxy(tempRoot) {
  const path = join(tempRoot, "host-proxy.mjs");
  const logPath = join(tempRoot, "host-rpc.jsonl");
  const gatePath = join(tempRoot, "older-read-gate");
  writeFileSync(
    path,
    `#!/usr/bin/env node
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline";

const real = ${JSON.stringify(REAL_HOST)};
const log = ${JSON.stringify(logPath)};
const gate = ${JSON.stringify(gatePath)};
// The log outlives one host process: a restart spawns this proxy again, so the
// request counter must continue from what the file already holds. Evidence
// ranges taken before a restart then still address the later reads.
let seq = 0;
if (existsSync(log)) {
    for (const line of readFileSync(log, "utf8").split(String.fromCharCode(10))) {
    try {
      const event = JSON.parse(line);
      if (event.kind === "request" && Number.isInteger(event.seq)) {
        seq = Math.max(seq, event.seq);
      }
    } catch {
      // A partially flushed line is not a request yet.
    }
  }
}
const pending = new Map();
const held = [];

function logEvent(event) {
  appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\\n");
}

function summarize(method, params, result) {
  if (method !== "session.get" || !result || typeof result !== "object") return {};
  const session = result.session;
  if (!session) return { session: null };
  const messages = Array.isArray(session.messages) ? session.messages : [];
  const ids = messages.map((message) => message.id);
  const compactIds = ids.length <= 130 ? ids : [...ids.slice(0, 45), "..." + (ids.length - 90) + "...", ...ids.slice(-45)];
  const taskRows = messages
    .filter((message) => message.role === "tool" && message.toolName === "Task")
    .map((message) => {
      const details = message.toolResult && message.toolResult.details;
      const resultText = details && typeof details.result === "string" ? details.result : "";
      const checkpoint = details && details.handoffCheckpoint;
      return {
        id: message.id,
        callId: message.toolCallId,
        delegationId: details && details.delegationId,
        status: details && details.status,
        resultLength: resultText.length,
        resultMatches: resultText === ${JSON.stringify(FINAL_REPORT)},
        checkpointGeneration: checkpoint && checkpoint.generation,
      };
    });
  return {
    id: session.id,
    historyScope: session.historyScope ?? null,
    messageCount: session.messageCount,
    messageStart: session.messageStart,
    messageEnd: session.messageEnd,
    hasMoreBefore: session.hasMoreBefore,
    hasMoreAfter: session.hasMoreAfter,
    navigationParentId: session.navigationParent && session.navigationParent.id,
    returnedRows: messages.length,
    childRows: messages.filter((message) => message.parentToolCallId).length,
    messageIds: compactIds,
    messageIdsCompacted: compactIds.length !== ids.length,
    historyContextIds: (session.historyContext ?? []).map((message) => message.id),
    historyRuns: session.historyRuns ?? null,
    taskRows,
  };
}

function onRequest(line) {
  let wire;
  try { wire = JSON.parse(line); } catch { return; }
  if (wire.id === undefined || wire.id === null) return;
  const event = { seq: ++seq, method: wire.method, params: wire.params };
  pending.set(String(wire.id), event);
  logEvent({ kind: "request", ...event });
  const shouldHold = wire.method === "session.get" &&
    wire.params?.historyScope?.kind === "delegation" &&
    typeof wire.params?.messageBefore === "number" &&
    existsSync(gate);
  if (shouldHold) held.push(line);
  else child.stdin.write(line + "\\n");
}

function onResponse(line) {
  let wire;
  try { wire = JSON.parse(line); } catch { return; }
  if (wire.id === undefined || wire.id === null) return;
  const request = pending.get(String(wire.id));
  if (!request) return;
  pending.delete(String(wire.id));
  logEvent({
    kind: "response",
    seq: request.seq,
    method: request.method,
    params: request.params,
    ...(wire.error ? { error: wire.error } : { summary: summarize(request.method, request.params, wire.result) }),
  });
}

const child = spawn(real, [], { stdio: ["pipe", "pipe", "pipe"], env: process.env });
const releaseHeld = setInterval(() => {
  if (existsSync(gate) || held.length === 0) return;
  for (const line of held.splice(0)) child.stdin.write(line + "\\n");
}, 10);
releaseHeld.unref();
process.stdin.setEncoding("utf8");
let inbound = "";
process.stdin.on("data", (chunk) => {
  inbound += chunk;
  const lines = inbound.split("\\n");
  inbound = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    onRequest(line);
  }
});
process.stdin.on("end", () => child.stdin.end());

child.stdout.setEncoding("utf8");
let outbound = "";
child.stdout.on("data", (chunk) => {
  outbound += chunk;
  const lines = outbound.split("\\n");
  outbound = lines.pop();
  for (const line of lines) {
    if (!line.trim()) continue;
    onResponse(line);
    process.stdout.write(line + "\\n");
  }
});
child.stdout.on("end", () => {
  if (outbound) process.stdout.write(outbound + "\\n");
});
child.stderr.pipe(process.stderr);
child.on("exit", (code, signal) => { clearInterval(releaseHeld); process.exit(code ?? (signal ? 1 : 0)); });
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.on(signal, () => { try { child.kill(signal); } catch {} });
}
`,
  );
  chmodSync(path, 0o755);
  return { path, logPath, gatePath };
}

function freePort() {
  return new Promise((resolvePort) => {
    const server = createServer();
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolvePort(port));
    });
  });
}

/** Minimal CDP client: evaluate, screenshot, console errors. */
async function connectDesktop(port, timeoutMs = 90_000) {
  const target = await until(
    async () => {
      try {
        const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
        return list.find(
          (entry) =>
            entry.type === "page" &&
            entry.url.includes("index.html") &&
            !entry.url.includes("launcher") &&
            !entry.url.includes("plugin"),
        );
      } catch {
        return undefined;
      }
    },
    "Desktop CDP target",
    timeoutMs,
  );
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolveOpen, rejectOpen) => {
    ws.onopen = resolveOpen;
    ws.onerror = rejectOpen;
  });
  let sequence = 0;
  const pending = new Map();
  const consoleErrors = [];
  const exceptions = [];
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.id) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)));
      else entry.resolve(message.result);
      return;
    }
    if (message.method === "Runtime.exceptionThrown") {
      exceptions.push(
        message.params.exceptionDetails.exception?.description ??
          message.params.exceptionDetails.text,
      );
    }
    if (
      message.method === "Runtime.consoleAPICalled" &&
      message.params.type === "error"
    ) {
      consoleErrors.push(
        message.params.args.map((arg) => arg.value ?? arg.description ?? "").join(" "),
      );
    }
    if (message.method === "Log.entryAdded" && message.params.entry.level === "error") {
      consoleErrors.push(message.params.entry.text);
    }
  };
  const send = (method, params = {}) =>
    new Promise((resolveCall, rejectCall) => {
      const id = ++sequence;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectCall(new Error(`CDP timeout ${method}`));
      }, 90_000);
      pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await send("Runtime.enable");
  await send("Log.enable");
  await send("Page.enable");
  const evaluate = async (expression) => {
    const result = await send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (result.exceptionDetails) {
      throw new Error(
        result.exceptionDetails.exception?.description ??
          result.exceptionDetails.text ??
          "renderer evaluation failed",
      );
    }
    return result.result.value;
  };
  const screenshot = async (name) => {
    const image = await send("Page.captureScreenshot", { format: "png" });
    writeFileSync(join(artifactDir, name), Buffer.from(image.data, "base64"));
  };
  return { ws, send, evaluate, screenshot, consoleErrors, exceptions, close: () => ws.close() };
}

async function until(check, label, timeoutMs = 20_000) {
  const started = performance.now();
  let last;
  while (performance.now() - started < timeoutMs) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      last = error;
    }
    await delay(100);
  }
  throw new Error(`timeout waiting for ${label}${last ? ` (${last.message})` : ""}`);
}


/**
 * The exact source and binary identity this run executes against.
 *
 * Recorded before the UI starts and again at the end, so a failure artifact
 * still names the tested HEAD and base instead of an empty or guessed field.
 * The base is the branch point this checkout was cut from, resolved from Git
 * rather than hardcoded; when no comparison ref exists, HEAD is the honest
 * bound and `baseRef` says so.
 */
function captureProvenance() {
  const git = (args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    }).trim();
  const head = git(["rev-parse", "HEAD"]);
  const candidates = [
    process.env.PI_SCOPED_BASE_REF,
    "jorkey/integration",
    "origin/jorkey/integration",
    "origin/main",
  ].filter(Boolean);
  let base;
  let baseRef;
  for (const ref of candidates) {
    try {
      execFileSync("git", ["rev-parse", "--verify", `${ref}^{commit}`], {
        cwd: root,
        stdio: "ignore",
      });
      const merged = git(["merge-base", "HEAD", ref]);
      if (merged) {
        base = merged;
        baseRef = ref;
        break;
      }
    } catch {
      // Try the next comparison ref; a missing local branch is not fatal.
    }
  }
  if (!base) {
    base = head;
    baseRef = "HEAD (no comparison ref resolved)";
  }
  const status = execFileSync("git", ["status", "--short"], { cwd: root, encoding: "utf8" });
  const diff = execFileSync("git", ["diff", "--binary"], {
    cwd: root,
    maxBuffer: 64 * 1024 * 1024,
  });
  const untrackedFiles = execFileSync("git", ["ls-files", "-o", "--exclude-standard"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean)
    // The driver itself is not part of the product source being verified.
    .filter((file) => file !== "scripts/e2e-scoped-history-real-host.mjs")
    .sort();
  const untrackedHashes = untrackedFiles
    .map((file) => `${file} ${sha256(readFileSync(join(root, file)))}`)
    .join("\n");
  const rendererHtml = readFileSync(join(appDir, "out/renderer/index.html"), "utf8");
  const rendererEntry = rendererHtml.match(/src="\.\/assets\/([^"]+\.js)"/)?.[1] ?? "";
  return {
    head,
    base,
    baseRef,
    hostBinary: REAL_HOST,
    hostSha256: sha256(readFileSync(REAL_HOST)),
    rendererIndexSha256: sha256(readFileSync(join(appDir, "out/renderer/index.html"))),
    rendererEntry,
    rendererEntrySha256: rendererEntry
      ? sha256(readFileSync(join(appDir, "out/renderer/assets", rendererEntry)))
      : "",
    mainSha256: sha256(readFileSync(join(appDir, "out/main/index.js"))),
    root,
    appDir,
    worktreeStatusEntries: status.split("\n").filter(Boolean).length,
    untrackedFiles: untrackedFiles.length,
    // Tracked edits plus status: the dirty-diff identity of this checkout.
    worktreeStateSha256: createHash("sha256").update(diff).update(status).digest("hex"),
    // Full product-source fingerprint: HEAD, tracked edits, status, and the
    // contents of every untracked file.
    sourceSha256: createHash("sha256")
      .update(head)
      .update(diff)
      .update(status)
      .update(untrackedHashes)
      .digest("hex"),
  };
}

const tempRoot = await mkdtemp(join(tmpdir(), "pi-scoped-real-host-"));
const dataDir = join(tempRoot, "data");
const profileDir = join(tempRoot, "profile");
const homeDir = join(tempRoot, "home");
const workspace = join(tempRoot, "workspace");
for (const path of [dataDir, profileDir, homeDir, workspace]) mkdirSync(path, { recursive: true });
writeFileSync(join(workspace, "README.md"), "synthetic workspace for scoped history E2E\n");
const proxy = writeHostProxy(tempRoot);

const provenanceAtStart = captureProvenance();
const result = {
  testedSource: {
    ...provenanceAtStart,
    atStart: provenanceAtStart,
    atFinish: null,
    changedDuringRun: false,
  },
  environment: {
    platform: `${process.platform}-${process.arch}`,
    electron: electronBinary,
    profile: "temporary isolated profile",
    dataDir: "temporary synthetic data directory",
  },
  phases: {},
  evidence: {},
};

let desktop = null;
let desktopChild = null;
let desktopOutput = "";
let host = null;
let logCursor = 0;

function hostEvents(fromSeq, kind = "response") {
  if (!existsSync(proxy.logPath)) return [];
  const lines = readFileSync(proxy.logPath, "utf8").split("\n").filter(Boolean);
  return lines
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(
      (event) =>
        event &&
        event.kind === kind &&
        Number.isInteger(event.seq) &&
        event.seq >= fromSeq,
    );
}

function hostRequests(fromSeq) {
  return hostEvents(fromSeq, "request");
}

function lastSeq() {
  if (!existsSync(proxy.logPath)) return 0;
  const lines = readFileSync(proxy.logPath, "utf8").split("\n").filter(Boolean);
  let max = 0;
  for (const line of lines) {
    try {
      const event = JSON.parse(line);
      if (event.kind === "request" && Number.isInteger(event.seq)) max = Math.max(max, event.seq);
    } catch {
      // A partially flushed line is not a request yet.
    }
  }
  return max;
}

function mark() {
  logCursor = lastSeq();
  return logCursor + 1;
}

function readsFor(fromSeq, predicate = () => true) {
  return hostEvents(fromSeq).filter(
    (event) => event.method === "session.get" && predicate(event),
  );
}

/**
 * Sample every commit that changes what the delegate list draws.
 *
 * The probe lives in the renderer, before the panel exists: it watches the
 * document for a `.subagent-transcript-list` appearing and then samples that
 * list's own commits - the rows drawn, and the mounted/loaded counts the pane
 * reports for that commit. It is a MutationObserver, not a poll, so a sample
 * belongs to exactly one commit and a window replacement is reported as a
 * replacement instead of being smeared into the batch that followed it.
 */
async function installHydrationProbe() {
  await desktop.evaluate(
    `(() => {
      if (globalThis.__scopedHydrationCommits) return 0;
      const commits = [];
      globalThis.__scopedHydrationCommits = commits;
      const observed = new WeakSet();
      // Row identity, not just counts: a replacement can land as a commit that
      // draws more rows than the window it replaced (a tiny live window becomes
      // a page's bounded first run), and a count alone would report that as
      // growth. Rows the new commit kept decide both: an interval that keeps
      // none of its previous rows is a replacement, and removed is what it
      // actually dropped.
      const readList = (element) => ({
        rows: element.querySelectorAll("[data-message-id]").length,
        state: element.getAttribute("data-hydration-state"),
        mounted: Number(element.getAttribute("data-hydration-mounted") ?? "-1"),
        loaded: Number(element.getAttribute("data-hydration-loaded") ?? "-1"),
        ids: Array.from(element.querySelectorAll("[data-message-id]")).map((row) =>
          row.getAttribute("data-message-id"),
        ),
      });
      const attach = (element) => {
        if (observed.has(element)) return;
        observed.add(element);
        let previous = readList(element);
        commits.push({ attach: true, ...previous, added: 0, removed: 0, at: performance.now() });
        const sample = () => {
          const next = readList(element);
          if (next.rows === previous.rows && next.mounted === previous.mounted && next.state === previous.state) return;
          const previousIds = new Set(previous.ids);
          const retained = next.ids.filter((id) => previousIds.has(id)).length;
          commits.push({
            attach: false,
            ...next,
            added: Math.max(0, next.rows - retained),
            removed: Math.max(0, previous.rows - retained),
            at: performance.now(),
          });
          previous = next;
        };
        new MutationObserver(sample).observe(element, {
          childList: true,
          subtree: true,
          attributes: true,
          attributeFilter: ["data-hydration-state", "data-hydration-mounted", "data-hydration-loaded"],
        });
      };
      const scan = () => {
        for (const element of document.querySelectorAll(".subagent-transcript-list")) attach(element);
      };
      scan();
      new MutationObserver(scan).observe(document.body, { childList: true, subtree: true });
      return 1;
    })()`,
  );
}

/**
 * Classify the sampled commits into window starts and batches.
 *
 * A window start is the first commit of a list plus every commit that kept
 * none of the rows the previous window drew (a replaced interval: a latest or
 * focus read, a chain change, a restart). Every other commit that grew the
 * mounted run is a batch, and the product-controlled claim is that each of
 * them stays inside one configured batch - there is no gesture, head entry,
 * wheel reach, focus, or latest read that mounts a page in one commit.
 */
async function hydrationBatchSummary() {
  const commits = await desktop.evaluate(
    `globalThis.__scopedHydrationCommits ? globalThis.__scopedHydrationCommits.slice() : null`,
  );
  assert(Array.isArray(commits) && commits.length > 0, "the renderer sampled delegate hydration commits");
  const samples = commits.map((commit, index) => ({
    index,
    attach: commit.attach === true,
    rows: commit.rows,
    added: commit.added,
    removed: commit.removed,
    state: commit.state,
    mounted: commit.mounted,
    loaded: commit.loaded,
    at: Math.round(commit.at),
    growth: commit.mounted - (index === 0 ? 0 : commits[index - 1].mounted),
  }));
  const windowStarts = samples.filter((sample) => sample.index === 0 || sample.attach || sample.removed > 0);
  const batches = samples.filter(
    (sample) => !windowStarts.includes(sample) && sample.removed === 0 && sample.growth > 0,
  );
  // Every window presents the bounded first run before any batch. A window can
  // open on the tiny live run that opened the pane before its page arrived, so
  // the bounded run is the first mount that reaches it rather than necessarily
  // the attach commit; a page smaller than the first run completes in one mount.
  const windows = windowStarts.map((start, order) => {
    const from = samples.indexOf(start);
    const next = windowStarts[order + 1];
    return samples.slice(from, next ? samples.indexOf(next) : samples.length);
  });
  const windowFirstRunMounts = windows.map((window) => {
    const loaded = window.reduce((max, sample) => Math.max(max, sample.loaded), 0);
    const expected = Math.min(SUBAGENT_HYDRATION_FIRST_ROWS, loaded);
    return window.find((sample) => sample.mounted === expected)?.mounted ?? -1;
  });
  const visibilityState = await desktop.evaluate("document.visibilityState");
  return {
    samples,
    windowStarts,
    batches,
    windowStartMounts: windowStarts.map((sample) => sample.mounted),
    windowFirstRunMounts,
    windowsWithoutFirstRun: windowFirstRunMounts.filter((mounted) => mounted < 0).length,
    maxBatchGrowth: batches.reduce((max, sample) => Math.max(max, sample.growth), 0),
    overStepBatches: batches.filter((sample) => sample.growth > SUBAGENT_HYDRATION_STEP_ROWS),
    oversizedWindowStarts: windowStarts.filter(
      (sample) => sample.mounted > SUBAGENT_HYDRATION_FIRST_ROWS,
    ),
    largestAdded: samples.reduce((max, sample) => Math.max(max, sample.added), 0),
    replacements: samples.filter((sample) => !sample.attach && sample.removed > 0).length,
    visibilityState,
  };
}

/**
 * Assert the sampled commit shape for every product-controlled batch this run
 * produced. Nothing is filtered or excused: the head entry, each wheel reach,
 * the distant focus read, and the latest read all have to land inside one batch
 * per commit, and each replaced window has to start with the bounded first run.
 */
async function assertHydrationBatches(label) {
  const summary = await hydrationBatchSummary();
  assert.equal(
    summary.visibilityState,
    "visible",
    `${label}: the measured pane runs in a visible window (${summary.visibilityState})`,
  );
  assert.deepEqual(
    summary.overStepBatches.map((sample) => `${sample.mounted}@${sample.index}`),
    [],
    `${label}: no commit grows the mounted run by more than one batch`,
  );
  assert(
    summary.maxBatchGrowth <= SUBAGENT_HYDRATION_STEP_ROWS,
    `${label}: the largest batch commit is ${summary.maxBatchGrowth} rows (limit ${SUBAGENT_HYDRATION_STEP_ROWS})`,
  );
  assert.deepEqual(
    summary.oversizedWindowStarts.map((sample) => `${sample.mounted}@${sample.index}`),
    [],
    `${label}: every window starts with the bounded first run`,
  );
  assert(
    summary.largestAdded <= SUBAGENT_HYDRATION_STEP_ROWS,
    `${label}: no commit adds more than one batch of rows (largest ${summary.largestAdded})`,
  );
  // The bounded first run is a real mount, not just a budget: each window has
  // to present it before its later batches. A window that opened on a tiny live
  // run reaches it on its first hydration commit instead of at attach.
  assert.equal(
    summary.windowsWithoutFirstRun,
    0,
    `${label}: every window presents the bounded first run (${summary.windowFirstRunMounts.join(
      ",",
    )})`,
  );
  return {
    samples: summary.samples.length,
    windowStarts: summary.windowStarts.length,
    windowStartMounts: summary.windowStartMounts,
    windowFirstRunMounts: summary.windowFirstRunMounts,
    batches: summary.batches.length,
    maxBatchGrowth: summary.maxBatchGrowth,
    largestAdded: summary.largestAdded,
    replacements: summary.replacements,
    visibilityState: summary.visibilityState,
  };
}

async function launchDesktop() {
  const port = await freePort();
  desktopOutput = "";
  const env = e2eEnv({
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PI_DESKTOP_DATA_DIR: dataDir,
    PI_DESKTOP_HOST_BIN: proxy.path,
    ELECTRON_RENDERER_URL: "",
    PI_DESKTOP_START_MAXIMIZED: "0",
    HTTP_PROXY: "",
    HTTPS_PROXY: "",
    ALL_PROXY: "",
    NO_PROXY: "127.0.0.1,localhost",
  });
  delete env.ELECTRON_RUN_AS_NODE;
  desktopChild = spawn(
    electronBinary,
    [
      `--remote-debugging-port=${port}`,
      "--disable-backgrounding-occluded-windows",
      "--disable-renderer-backgrounding",
      `--user-data-dir=${profileDir}`,
      ".",
    ],
    { cwd: appDir, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  for (const stream of [desktopChild.stdout, desktopChild.stderr]) {
    stream.on("data", (chunk) => {
      desktopOutput += chunk;
    });
  }
  desktop = await connectDesktop(port);
  await until(
    () =>
      desktop.evaluate(
        'Boolean(window.__PI_DESKTOP__ && window.piDesktop && !document.querySelector(".app-shell.is-booting"))',
      ),
    "desktop app shell ready",
    90_000,
  );
  // The commit probe has to exist before the panel's first commit, or the
  // bounded first mount it must measure would pass unseen.
  await installHydrationProbe();
  return port;
}

async function stopDesktop() {
  desktop?.close();
  desktop = null;
  if (!desktopChild) return;
  const child = desktopChild;
  desktopChild = null;
  child.kill("SIGTERM");
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  await Promise.race([exited, delay(8_000)]);
  if (child.exitCode === null) {
    child.kill("SIGKILL");
    await Promise.race([exited, delay(3_000)]);
  }
}

/**
 * Move the main transcript with a user-shaped gesture, not a bare scroll
 * event: history continuation only acts on offsets the reader produced, and
 * `markScrollGesture` reads a `wheel` on the transcript wrapper (a passive
 * listener on `.thread-wrap`) to tell a reader reach from a layout clamp.
 * Wheel, then offset, then scroll - in one task, so the gesture window
 * (200 ms) still covers the scroll event.
 */
async function mainScrollerScroll(position) {
  const target = position === "end" ? "s.scrollHeight" : position === "start" ? "0" : String(position);
  return desktop.evaluate(
    `(() => {
      const s = document.querySelector('[data-scroll-owner="transcript"]');
      if (!s) return false;
      const deltaY = ${position === "end" ? "600" : "-600"};
      s.dispatchEvent(new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY }));
      s.scrollTop = ${target};
      s.dispatchEvent(new Event("scroll", { bubbles: true }));
      return true;
    })()`,
  );
}

/**
 * Scroll growth plus paging takes several dispatched events: the mounted
 * window grows before the view asks for an older page. Repeat the event,
 * bounded, until the requested rows are mounted (and an older read, when
 * one is expected, has arrived).
 */
async function driveMainScroll({
  position = "start",
  fromSeq = null,
  untilTasks = [],
  deadlineMs = 30_000,
}) {
  const startedAt = Date.now();
  const trace = [];
  while (Date.now() - startedAt < deadlineMs) {
    const olderReads = fromSeq === null
      ? []
      : readsFor(fromSeq, (event) => event.summary?.historyScope?.kind === "main");
    const missing = [];
    for (const taskId of untilTasks) {
      const present = await desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${taskId}"]'))`,
      );
      if (!present) missing.push(taskId);
    }
    const olderReady = fromSeq === null || olderReads.length > 0;
    if (olderReady && missing.length === 0) return olderReads[0] ?? null;
    trace.push(
      await desktop.evaluate(
        `(() => {
          const s = document.querySelector('[data-scroll-owner="transcript"]');
          const rows = s ? Array.from(s.querySelectorAll('[data-message-id]')).map((row) => row.getAttribute('data-message-id')) : [];
          return {
            scrollTop: s ? Math.round(s.scrollTop) : null,
            scrollHeight: s ? Math.round(s.scrollHeight) : null,
            clientHeight: s ? Math.round(s.clientHeight) : null,
            rowCount: rows.length,
            first: rows[0] ?? null,
            last: rows[rows.length - 1] ?? null,
            oldestTaskPresent: rows.includes(${JSON.stringify(TASK_1)}),
            oldestTask: ${JSON.stringify(TASK_1)},
          };
        })()`,
      ),
    );
    if (trace.length > 30) trace.shift();
    await mainScrollerScroll(position);
    await delay(200);
  }
  const olderCount = fromSeq === null
    ? "n/a"
    : readsFor(fromSeq, (event) => event.summary?.historyScope?.kind === "main").length;
  const error = new Error(
    `main window never settled at ${position} (olderReads=${olderCount}, missing=${JSON.stringify(untilTasks)}, trace=${JSON.stringify(trace.slice(-6))})`,
  );
  error.trace = trace;
  throw error;
}

async function mainRowIds() {
  return desktop.evaluate(
    `Array.from(document.querySelectorAll('[data-scroll-owner="transcript"] [data-message-id]')).map((row) => row.getAttribute('data-message-id'))`,
  );
}

async function tabState() {
  return desktop.evaluate(
    `(() => {
      const surface = document.querySelector('.subagent-transcript-tab');
      const list = document.querySelector('.subagent-transcript-list');
      const scroller = document.querySelector('.subagent-transcript-scroll');
      const ids = list
        ? Array.from(list.querySelectorAll('[data-message-id]')).map((row) => row.getAttribute('data-message-id'))
        : [];
      const top = scroller?.getBoundingClientRect().top ?? 0;
      const line = Math.min(120, (scroller?.clientHeight ?? 0) / 4);
      let anchor = null;
      for (const row of Array.from(scroller?.querySelectorAll('[data-message-id]') ?? [])) {
        const rect = row.getBoundingClientRect();
        if (rect.height === 0 || rect.bottom - top <= line) continue;
        anchor = { id: row.getAttribute('data-message-id'), offset: rect.top - top };
        break;
      }
      const loading = document.querySelector('[data-testid="subagent-history-older-loading"]');
      const loadingLabel = loading?.querySelector('.subagent-transcript-earlier-label');
      const briefIds = ['${TASK_1}', '${TASK_2}', '${TASK_3}'];
      const briefNodes = Object.fromEntries(briefIds.map((id) => [id, list?.querySelector('[data-message-id="' + id + '"]') ?? null]));
      // Stability means the prompt row a settled state showed is still the same
      // node at the next settled state. A window replacement (focus read, jump)
      // legitimately unmounts and re-creates the row, so each observation
      // compares with its predecessor instead of the first node ever seen.
      const previousBriefs = globalThis.__scopedHistoryBriefs ?? {};
      const briefDomStability = Object.fromEntries(briefIds.map((id) => [
        id,
        Boolean(briefNodes[id] && (!previousBriefs[id] || previousBriefs[id] === briefNodes[id])),
      ]));
      globalThis.__scopedHistoryBriefs = { ...briefNodes };
      const promptRows = Array.from(list?.querySelectorAll('.message-row.user') ?? []);
      return {
        present: Boolean(surface),
        activeTabId: document.querySelector('.work-panel-tab.active')?.getAttribute('data-work-panel-tab-id') ?? null,
        status: document.querySelector('.subagent-transcript-status')?.textContent ?? '',
        context: document.querySelector('[data-testid="subagent-metrics-context"]')?.textContent ?? '',
        rowIds: ids.filter((id) => id?.startsWith('child-')),
        messageIds: ids,
        taskBriefIds: ids.filter((id) => briefIds.includes(id)),
        userPromptIds: promptRows.map((row) => row.getAttribute('data-message-id')),
        userPromptTexts: promptRows.map((row) => row.textContent ?? ''),
        sameBriefDom: briefDomStability['${TASK_1}'],
        briefDomStability,
        anchor,
        hydrationState: list?.getAttribute('data-hydration-state') ?? null,
        hydrationLoaded: Number(list?.getAttribute('data-hydration-loaded') ?? '-1'),
        hydrationMounted: Number(list?.getAttribute('data-hydration-mounted') ?? '-1'),
        geometry: scroller ? {
          scrollTop: scroller.scrollTop,
          scrollHeight: scroller.scrollHeight,
          clientHeight: scroller.clientHeight,
        } : null,
        loading: loading ? {
          present: true,
          height: loading.getBoundingClientRect().height,
          ariaHidden: loading.getAttribute('aria-hidden'),
          labelVisibility: loadingLabel ? getComputedStyle(loadingLabel).visibility : null,
          overflowAnchor: getComputedStyle(loading).overflowAnchor,
        } : { present: false },
        jump: Boolean(document.querySelector('.subagent-transcript-jump')),
        empty: Boolean(document.querySelector('[data-testid="subagent-history-empty"]')),
        failed: Boolean(document.querySelector('[data-testid="subagent-history-error"]')),
      };
    })()`,
  );
}

/**
 * Wait until the pane presents every row it has loaded.
 *
 * A 500-row page reaches the pane in batches: the read finishing and the page
 * being drawn are different moments, so any assertion about a page's rows,
 * order, prompts, or reading anchor waits for this. `loaded > 0` keeps the
 * commit that applies a response - which still reports the empty window it
 * drew before - from satisfying the wait.
 */
async function awaitHydration(label) {
  await until(
    async () => {
      const tab = await tabState();
      return (
        tab.hydrationState === "ready" &&
        tab.hydrationLoaded > 0 &&
        tab.hydrationMounted === tab.hydrationLoaded
      );
    },
    `the mounted rows of ${label}`,
    30_000,
  );
}

function compactEvent(event) {
  return {
    seq: event.seq,
    method: event.method,
    params: event.params,
    summary: event.summary,
    error: event.error,
  };
}

function assertBriefDomStability(state, label) {
  for (const id of state.taskBriefIds) {
    assert.equal(state.briefDomStability[id], true, `${label} keeps the subagent brief DOM for ${id}`);
  }
}
try {
  // ------------------------------------------------------------------ seed
  host = new Host(REAL_HOST, dataDir);
  await host.start();
  await host.call("workspace.set", { path: workspace });
  await host.call("settings.set", {
    language: "en",
    defaultMode: "agent",
    defaultPermissionMode: "auto",
    autoGenerateTitle: false,
  });
  const importA = await host.call("session.import", {
    session: summary(SESSION_A, SESSION_A_TITLE, 0),
    messages: fixtureMessages(),
  });
  assert.equal(importA.imported, true, "delegate-heavy fixture imported");
  const importB = await host.call("session.import", {
    session: summary(SESSION_B, SESSION_B_TITLE, 10),
    messages: [
      message("b-user", "user", "An ordinary question."),
      message("b-assistant", "assistant", "An ordinary answer."),
      message("b-user-2", "user", "Another ordinary question."),
    ],
  });
  assert.equal(importB.imported, true, "ordinary fixture imported");
  const fullBefore = await host.call("session.get", { id: SESSION_A });
  assert.equal(fullBefore.session.messageCount, TOP_LEVEL_TOTAL + CHAIN_CHILD_TOTAL);
  result.evidence.seeded = {
    physicalMessageCount: fullBefore.session.messageCount,
    physicalRows: fullBefore.session.messages.length,
    topLevelRows: fullBefore.session.messages.filter((row) => !row.parentToolCallId).length,
    childRows: fullBefore.session.messages.filter((row) => row.parentToolCallId).length,
    chainChildRows: CHAIN_CHILD_TOTAL,
    topLevelBudgetRows: TOP_LEVEL_TOTAL,
    ordinaryRows: ORDINARY_ROWS,
  };
  const transcriptPath = join(dataDir, "sessions", `${SESSION_A}.jsonl`);
  assert(existsSync(transcriptPath), "seeded transcript file found");
  const sidecarPath = join(dataDir, "sessions", `${SESSION_A}.snapshots.jsonl`);
  const transcriptBefore = readFileSync(transcriptPath);
  result.evidence.transcriptBefore = {
    path: relative(tempRoot, transcriptPath),
    bytes: transcriptBefore.length,
    sha256: sha256(transcriptBefore),
  };
  await host.stop();
  host = null;

  const fullBeforeMessages = fullBefore.session.messages;

  // ---------------------------------------------------------- first desktop
  await launchDesktop();
  result.evidence.consoleErrorsFirstBoot = desktop.consoleErrors.slice();
  const aRow = `[data-sidebar-session-row="${SESSION_A}"]`;
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector(${JSON.stringify(aRow)}))`),
    "delegate-heavy sidebar row",
    60_000,
  );

  // ------------------------------------------------- 1. sidebar -> main scope
  const mainFrom = mark();
  await desktop.evaluate(
    `document.querySelector(${JSON.stringify(aRow)}).click()`,
  );
  await until(
    () =>
      desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
      ),
    "delegate-heavy transcript opens",
    60_000,
  );
  const initialMainRead = await until(
    () => readsFor(mainFrom, (event) => event.summary?.historyScope?.kind === "main")[0],
    "the opening main-scoped read",
  );
  assert.equal(initialMainRead.params.historyScope.kind, "main");
  assert.equal(initialMainRead.params.messageLimit, 100);
  assert.equal(initialMainRead.params.contentLimit, 64 * 1024);
  assert.equal(initialMainRead.params.messageBefore, undefined);
  assert.equal(initialMainRead.summary.returnedRows, 100, "opening page holds 100 top-level records");
  assert.equal(initialMainRead.summary.childRows, 0, "opening main page holds no delegate child rows");
  assert.equal(initialMainRead.summary.hasMoreBefore, true, "older top-level history remains");
  assert(initialMainRead.summary.messageEnd > initialMainRead.summary.messageStart);
  const mainIds = await mainRowIds();
  assert(!mainIds.some((id) => /^child-[123]-/.test(id)), "no delegate child renders standalone");
  assert(mainIds.includes(TASK_3), "the newest root Task card is in the main page");
  assert(!mainIds.includes(TASK_1), "the root Task card is outside the newest page budget");
  result.phases.sidebarMain = {
    read: compactEvent(initialMainRead),
    domRows: mainIds.length,
    domHasChildRows: mainIds.filter((id) => /^child-/.test(id)),
  };
  await desktop.screenshot("01-main-scoped-open.png");

  // ------------------------------------------------------ 2. main paging
  // The mounted window grows before the view pages, so reach the head by
  // repeating the scroll-to-top event until both the older read and the
  // oldest root Task card are present.
  const pageMainFrom = mark();
  const olderMainRead = await driveMainScroll({ fromSeq: pageMainFrom, untilTasks: [TASK_1] });
  assert(olderMainRead, "paging fetches an older main page");
  assert.equal(
    olderMainRead.params.messageBefore,
    initialMainRead.summary.messageStart,
    "older main read uses the first page's physical cursor",
  );
  assert.equal(olderMainRead.params.messageLimit, 100);
  assert.equal(olderMainRead.params.contentLimit, 64 * 1024);
  assert.equal(olderMainRead.summary.childRows, 0, "older main page holds no delegate child rows");
  assert.equal(olderMainRead.summary.hasMoreBefore, false, "main paging ends at the transcript head");
  assert.equal(olderMainRead.summary.messageStart, 0, "the older page reaches the physical head");
  assert(
    initialMainRead.summary.messageEnd - initialMainRead.summary.messageStart >
      initialMainRead.summary.returnedRows,
    "the opening page's messageStart/messageEnd stay physical distances across child rows",
  );
  const pagedMainIds = await mainRowIds();
  assert(!pagedMainIds.some((id) => /^child-[123]-/.test(id)), "older page does not leak children");
  assert(pagedMainIds.includes(TASK_1), "the oldest root Task card is mounted after paging");
  const mainReadsAfterPaging = readsFor(mainFrom, (event) => event.summary?.historyScope?.kind === "main");
  assert.equal(mainReadsAfterPaging.length, 2, "paging costs exactly one older main read");
  result.phases.mainPaging = {
    olderRead: compactEvent(olderMainRead),
    mainReads: mainReadsAfterPaging.map((event) => event.params),
    domRows: pagedMainIds.length,
  };

  // --------------------------------------------- 3. root Task opens panel
  const panelFrom = mark();
  await desktop.evaluate(
    `document.querySelector('[data-message-id="${TASK_1}"] button.subagent-task-card').click()`,
  );
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "the delegation tab",
    30_000,
  );
  const firstPanelRead = await until(
    () =>
      readsFor(panelFrom, (event) => event.summary?.historyScope?.kind === "delegation")[0],
    "the panel's first delegation-scoped read",
  );
  assert.equal(firstPanelRead.params.historyScope.id, DELEGATION);
  assert.equal(firstPanelRead.params.messageLimit, SUBAGENT_PAGE);
  assert.equal(firstPanelRead.params.contentLimit, 64 * 1024);
  assert.equal(firstPanelRead.params.messageBefore, undefined);
  assert.equal(firstPanelRead.params.messageAround, undefined);
  assert.equal(firstPanelRead.summary.historyScope.id, DELEGATION, "canonical chain identity echoes");
  assert.deepEqual(
    firstPanelRead.summary.historyContextIds,
    [TASK_1, TASK_2, TASK_3],
    "the whole resume-connected Task chain answers as context",
  );
  assert.deepEqual(
    firstPanelRead.summary.historyRuns.map((run) => ({
      callId: run.callId,
      taskMessageId: run.taskMessageId,
      taskIndex: run.taskIndex,
      firstChildIndex: run.firstChildIndex,
    })),
    [
      { callId: CALL_1, taskMessageId: TASK_1, taskIndex: CALL_1_TASK_INDEX, firstChildIndex: CALL_1_FIRST_CHILD },
      { callId: CALL_2, taskMessageId: TASK_2, taskIndex: CALL_2_TASK_INDEX, firstChildIndex: CALL_2_FIRST_CHILD },
      { callId: CALL_3, taskMessageId: TASK_3, taskIndex: CALL_3_TASK_INDEX, firstChildIndex: CALL_3_FIRST_CHILD },
    ],
    "the host states each run's physical Task row and first selected child",
  );
  assert(firstPanelRead.summary.childRows === firstPanelRead.summary.returnedRows);
  assert.equal(firstPanelRead.summary.returnedRows, SUBAGENT_PAGE);
  assert.equal(firstPanelRead.summary.hasMoreBefore, true);
  await awaitHydration("the panel's first page");
  const firstTab = await tabState();
  assert.equal(firstTab.activeTabId, `subagent:${DELEGATION}`);
  assert(firstTab.rowIds.includes(`child-1-${FIRST_RUN_CHILDREN - 1}`), "latest delegate page renders");
  assert(firstTab.rowIds.includes("child-3-c"), "the third chain segment renders");
  assert(firstTab.empty === false && firstTab.failed === false);
  assert(firstTab.status.length > 0, "the panel renders the chain status label");
  // The tail page is cut inside the root run, so the root Task prompt is not
  // drawn above children the window already holds. The two resume runs do open
  // inside this window, and only they draw a prompt.
  assert.deepEqual(
    firstTab.taskBriefIds,
    [TASK_2, TASK_3],
    "only runs whose first selected child is inside the window draw a prompt",
  );
  assert.deepEqual(
    firstTab.userPromptIds,
    [TASK_2, TASK_3],
    "the drawn user rows are those runs' own Task rows",
  );
  assert(
    !firstTab.messageIds.includes(TASK_1),
    "the root chain prompt is not a sticky header of a partial window",
  );
  assertBriefDomStability(firstTab, "the initial scoped panel");
  assert.equal(firstTab.loading.present, true, "older-loading furniture is mounted before it is needed");
  assert.equal(firstTab.loading.ariaHidden, "true", "idle older-loading furniture is hidden");
  assert(!firstTab.messageIds.includes("root-user"), "the ordinary root prompt stays outside the local scope");
  assert(!firstTab.messageIds.includes("ordinary-0"), "ordinary main rows stay outside the local scope");
  result.phases.panelOpen = { read: compactEvent(firstPanelRead), tab: firstTab };

  // ----------------- 3b. search a nested child -> its owning tab, from a partial window
  // The panel opened on the scope's tail page, so the early nested child is
  // outside the window: the focus read must replace it with the target's page.
  const searchFrom = mark();
  await desktop.evaluate(
    `(() => {
      const button = document.querySelector('button[aria-label="Search"]');
      if (!button) throw new Error('search control missing');
      button.click();
    })()`,
  );
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.search-input'))`),
    "search dialog",
  );
  await desktop.evaluate(
    `(() => {
      const input = document.querySelector('.search-input');
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(input, ${JSON.stringify(NESTED_TOKEN)});
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`,
  );
  await until(
    () =>
      desktop.evaluate(
        `Array.from(document.querySelectorAll('.search-message-hit')).some((hit) => hit.textContent.includes(${JSON.stringify(NESTED_TOKEN)}))`,
      ),
    "the nested child search hit",
    30_000,
  );
  await desktop.evaluate(
    `Array.from(document.querySelectorAll('.search-message-hit')).find((hit) => hit.textContent.includes(${JSON.stringify(NESTED_TOKEN)})).click()`,
  );
  await until(
    () => desktop.evaluate(`!document.querySelector('.search-dialog')`),
    "search dialog closes",
  );
  const physicalSearchRead = await until(
    () =>
      readsFor(
        searchFrom,
        (event) =>
          event.params.messageAround === NESTED_TARGET &&
          event.params.historyScope === undefined,
      )[0],
    "the physical search read",
  );
  assert.equal(physicalSearchRead.params.messageLimit, 60);
  assert.equal(physicalSearchRead.params.contentLimit, 64 * 1024);
  assert.equal(physicalSearchRead.summary.navigationParentId, TASK_1, "physical search resolves the owning Task");
  // The search request is made under the parent tool-call id, while the tab it
  // lands in already holds the delegation identity. The focus has to reach the
  // mounted surface, so the target row must be rendered and marked there.
  const searchFocusDeadline = Date.now() + 8_000;
  let focused = { present: false };
  while (Date.now() < searchFocusDeadline) {
    focused = await desktop.evaluate(
      `(() => {
        const list = document.querySelector('.subagent-transcript-list');
        const row = list ? list.querySelector('[data-message-id="${NESTED_TARGET}"]') : null;
        const scroller = document.querySelector('.subagent-transcript-scroll');
        // A literal-text hit paints through the CSS Highlight registry; the
        // source class only marks source-only owners (link destinations, markup).
        const highlight = globalThis.CSS?.highlights?.get('transcript-search');
        let ranges = 0;
        let anchored = false;
        if (highlight) {
          for (const range of highlight) {
            ranges += 1;
            if (range.startContainer.parentElement?.closest('[data-message-id]') === row) anchored = true;
          }
        }
        const viewport = scroller ? scroller.getBoundingClientRect() : { top: 0, height: 0 };
        const box = row ? row.getBoundingClientRect() : { top: 0 };
        return row ? {
          present: true,
          highlighted: row.classList.contains('transcript-search-source-match') || anchored,
          highlightRanges: ranges,
          topGap: box.top - viewport.top,
          viewportHeight: viewport.height,
          activeTabId: document.querySelector('.work-panel-tab.active')?.getAttribute('data-work-panel-tab-id') ?? null,
        } : {
          present: false,
          activeTabId: document.querySelector('.work-panel-tab.active')?.getAttribute('data-work-panel-tab-id') ?? null,
          panelRows: list ? list.querySelectorAll('[data-message-id]').length : 0,
        };
      })()`,
    );
    if (focused.present) break;
    await delay(200);
  }
  const scopedFocusRead = readsFor(
    searchFrom,
    (event) =>
      event.summary?.historyScope?.kind === "delegation" &&
      event.params.messageAround === NESTED_TARGET,
  )[0];
  assert(scopedFocusRead, "the focused search spent a delegation-scoped read");
  assert.equal(
    scopedFocusRead.params.historyScope.id,
    DELEGATION,
    "the focus read follows the tab the open request landed in, not the identity that asked",
  );
  assert.equal(scopedFocusRead.summary.historyScope.id, DELEGATION, "the scope answer echoes the tab chain");
  assert.equal(focused.present, true, `the focused target is missing from the open panel: ${JSON.stringify(focused)}`);
  assert.equal(focused.highlighted, true, `the focused target carries the search highlight: ${JSON.stringify(focused)}`);
  assert.ok(
    focused.topGap >= 0 && focused.topGap <= Math.max(120, focused.viewportHeight * 0.5),
    `the focused target is scrolled into the panel viewport: ${JSON.stringify(focused)}`,
  );
  assert.equal(focused.activeTabId, `subagent:${DELEGATION}`, "the focus lands in the chain's own tab");
  const _focusView = () =>
    desktop.evaluate(
      `(() => {
        const list = document.querySelector('.subagent-transcript-list');
        const ids = list
          ? Array.from(list.querySelectorAll('.message-row.assistant[data-message-id]')).map((row) => row.getAttribute('data-message-id'))
          : [];
        const scroller = document.querySelector('.subagent-transcript-scroll');
        return {
          rows: ids.length,
          uniqueRows: new Set(ids).size,
          firstRow: ids[0] ?? null,
          lastRow: ids[ids.length - 1] ?? null,
          focusVisible: ids.includes(${JSON.stringify(NESTED_TARGET)}),
          omittedMarker: Boolean(document.querySelector('[data-testid="subagent-history-omitted"]')),
          jump: Boolean(document.querySelector('.subagent-transcript-jump')),
          distanceFromBottom: scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight : null,
        };
      })()`,
    );
  await awaitHydration("the focused window");
  const focusedPage = await _focusView();
  const focusedTab = await tabState();
  assert.deepEqual(
    focusedTab.userPromptIds,
    [],
    "a focused window cut inside a run draws no Task prompt",
  );
  assert.deepEqual(focusedTab.taskBriefIds, [], "no run opening is inside the target's page");
  const mainSearchIds = await mainRowIds();
  assert(!mainSearchIds.includes(NESTED_TARGET), "the main transcript still holds no child row");
  // The focused read replaced the tail window with the one page it selected:
  // one contiguous window around the target, none of the distant tail.
  assert.equal(
    focusedPage.rows,
    scopedFocusRead.summary.returnedRows,
    "the focused window is exactly the page the read selected " +
      JSON.stringify({
        page: focusedPage,
        read: compactEvent(scopedFocusRead),
        readsSinceSearch: readsFor(searchFrom, () => true).length,
      }),
  );
  assert.equal(focusedPage.uniqueRows, focusedPage.rows, "the focused page repeats no row");
  assert.equal(focusedPage.focusVisible, true, "the target sits inside the focused window");
  assert(
    focusedPage.lastRow !== "child-3-c",
    "the distant tail is not kept as an island beside the target",
  );
  assert.equal(focusedPage.omittedMarker, false, "no omission marker stands in for the distance");
  assert.equal(focusedPage.jump, true, "a historical focused window offers the jump control");
  result.phases.searchNested = {
    physicalRead: compactEvent(physicalSearchRead),
    scopedFocusRead: compactEvent(scopedFocusRead),
    focused,
    page: focusedPage,
    mainRows: mainSearchIds.length,
  };
  await desktop.screenshot("03-search-nested-focused.png");

  // ---------------- 3b. a reader reach at the exact loaded bottom continues
  // The focused window is historical: newer rows exist beyond its end, so its
  // bottom is where the next page begins - not the chain's newest row. A real
  // wheel that carries the pane onto exactly `scrollHeight - clientHeight` is a
  // reader reach there, so the window continues forward from its own end
  // instead of re-pinning a viewport that is nowhere near the tail.
  const forwardFrom = mark();
  // The held request is the wire fact to read: the gate withholds the answer,
  // so no response exists yet when the reach has to be measured.
  const forwardRequests = () =>
    hostRequests(forwardFrom).filter(
      (event) =>
        event.method === "session.get" &&
        event.params?.historyScope?.kind === "delegation" &&
        typeof event.params.messageBefore === "number",
    );
  const forwardReads = () =>
    readsFor(
      forwardFrom,
      (event) =>
        event.summary?.historyScope?.kind === "delegation" &&
        typeof event.params.messageBefore === "number",
    );
  const forwardPointer = () =>
    desktop.evaluate(
      `(() => {
        const scroller = document.querySelector('.subagent-transcript-scroll');
        if (!scroller) return null;
        const rect = scroller.getBoundingClientRect();
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + Math.min(rect.height / 2, 240),
          geometry: {
            scrollTop: scroller.scrollTop,
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
            distanceFromBottom: scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight,
          },
          jump: Boolean(document.querySelector('.subagent-transcript-jump')),
        };
      })()`,
    );
  const focusedEnd = scopedFocusRead.summary.messageEnd;
  const forwardReady = await tabState();
  assert.equal(
    forwardReady.hydrationState,
    "ready",
    "the forward reach is made once every loaded row is laid out",
  );
  const forwardRowsBefore = forwardReady.rowIds.length;
  // The commit probe already sampled everything before this reach; the slice
  // from here belongs to the appended page alone.
  const forwardProbeFrom = await desktop.evaluate(
    "globalThis.__scopedHydrationCommits ? globalThis.__scopedHydrationCommits.length : 0",
  );
  // Hold the host answer after the request reaches the proxy, so the reach is
  // measured at the exact end before the appended page can grow the pane.
  writeFileSync(proxy.gatePath, "hold forward delegation read\n");
  let forwardReach = null;
  let forwardRequest = null;
  let forwardAnchorAtReach = null;
  try {
    let view = await forwardPointer();
    assert(view, "the delegate pane is open for the forward reach");
    await desktop.send("Input.dispatchMouseEvent", {
      type: "mouseMoved", x: view.x, y: view.y, pointerType: "mouse",
    });
    for (let attempt = 0; attempt < 40 && !forwardRequest; attempt += 1) {
      await desktop.send("Input.dispatchMouseEvent", {
        type: "mouseWheel", x: view.x, y: view.y,
        deltaX: 0, deltaY: 2_000, pointerType: "mouse",
      });
      await delay(30);
      view = await forwardPointer();
      forwardRequest = forwardRequests()[0] ?? null;
      if (forwardRequest) {
        forwardReach = view;
        forwardAnchorAtReach = (await tabState()).anchor;
      }
    }
  } finally {
    rmSync(proxy.gatePath, { force: true });
  }
  assert(
    forwardRequest,
    `the exact loaded bottom spends a forward read (${JSON.stringify(forwardReach)})`,
  );
  const forwardAnswer = await until(
    () => hostEvents(forwardFrom, "response").find((event) => event.seq === forwardRequest.seq),
    "the held forward answer",
    20_000,
  );
  const forwardSummary = forwardAnswer.summary;
  assert.equal(
    forwardReach.geometry.distanceFromBottom,
    0,
    `the reach lands on the exact loaded bottom (${forwardReach.geometry.distanceFromBottom}px from it)`,
  );
  assert.equal(
    forwardReach.jump,
    true,
    "the tail control stays available at the exact end before any latest read",
  );
  assert.equal(forwardRequest.params.historyScope.id, DELEGATION, "the forward read stays inside the chain");
  assert.equal(forwardRequest.params.messageAround ?? null, null, "the forward read is a cursor read, not a re-centre");
  assert.equal(forwardRequest.params.messageLimit, SUBAGENT_PAGE);
  assert.equal(forwardRequest.params.contentLimit, 64 * 1024);
  assert.equal(
    forwardRequest.params.messageBefore,
    focusedEnd + SUBAGENT_PAGE,
    "the forward read pages from the window's own end",
  );
  assert.equal(forwardSummary.historyScope.id, DELEGATION, "the forward answer echoes the scope");
  assert(
    forwardSummary.returnedRows > 0 && forwardSummary.returnedRows <= SUBAGENT_PAGE,
    `the forward answer holds at most one page (${forwardSummary.returnedRows})`,
  );
  assert.equal(
    forwardSummary.messageStart,
    focusedEnd,
    "the forward page joins the window at its own end",
  );
  assert.equal(
    forwardSummary.messageEnd,
    forwardRequest.params.messageBefore,
    "the page ends where its cursor pointed",
  );
  assert.equal(forwardSummary.hasMoreBefore, true, "the appended window still states rows older than it");
  assert.equal(forwardSummary.hasMoreAfter, true, "the appended window still states rows newer than it");
  const forwardRows = forwardRowsBefore + forwardSummary.returnedRows;
  await until(
    async () => (await tabState()).rowIds.length === forwardRows,
    "the append of the forward page",
    30_000,
  );
  // A second reader reach at the exact end while the appended rows are still
  // mounting reveals what is already loaded instead of spending another read.
  let sawAppendMounting = false;
  const appendDeadline = Date.now() + 5_000;
  while (Date.now() < appendDeadline) {
    const state = await tabState();
    if (state.hydrationState === "pending") {
      sawAppendMounting = true;
      const view = await forwardPointer();
      if (view) {
        await desktop.send("Input.dispatchMouseEvent", {
          type: "mouseMoved", x: view.x, y: view.y, pointerType: "mouse",
        });
        await desktop.send("Input.dispatchMouseEvent", {
          type: "mouseWheel", x: view.x, y: view.y,
          deltaX: 0, deltaY: 2_000, pointerType: "mouse",
        });
      }
      break;
    }
    if (state.hydrationLoaded >= forwardRows) break;
    await delay(40);
  }
  await awaitHydration("the appended delegate page");
  const forwardTab = await tabState();
  // The appended page reaches the pane in bounded batches, never one commit
  // per page: this reach's own slice of the commit probe states the shape.
  const forwardCommits = await desktop.evaluate(
    `(globalThis.__scopedHydrationCommits ?? []).slice(${forwardProbeFrom}).map((commit) => ({
      added: commit.added,
      removed: commit.removed,
      attach: commit.attach === true,
      state: commit.state,
      mounted: commit.mounted,
      loaded: commit.loaded,
    }))`,
  );
  const forwardGrowthCommits = forwardCommits.filter((commit) => commit.added > 0);
  assert(forwardCommits.length > 0, "the appended page was sampled as commits");
  assert.equal(
    forwardCommits.filter((commit) => commit.removed > 0 || commit.attach).length,
    0,
    "the appended page replaces no window",
  );
  assert(
    forwardCommits.every((commit) => commit.added <= SUBAGENT_HYDRATION_STEP_ROWS),
    `no appended commit mounts more than one batch (${forwardCommits.map((commit) => commit.added).join(",")})`,
  );
  assert(
    forwardGrowthCommits.length >= 2,
    `the appended page mounts in more than one commit (${forwardGrowthCommits.length})`,
  );
  const forwardOrdinal = Number((/^child-1-(\d+)$/.exec(forwardTab.rowIds[0] ?? "") ?? [])[1]);
  const forwardExpectedIds = Array.from(
    { length: forwardRows },
    (_, offset) => `child-1-${forwardOrdinal + offset}`,
  );
  assert.deepEqual(
    forwardTab.rowIds,
    forwardExpectedIds,
    "the appended page joins the window as one contiguous interval and repeats no row",
  );
  assert.equal(
    forwardTab.rowIds.includes(NESTED_TARGET),
    true,
    "the target the search focused is not dropped by the append",
  );
  assert.equal(forwardTab.jump, true, "the appended window still offers the jump control");
  assert.deepEqual(forwardTab.userPromptIds, [], "a window still inside the run draws no Task prompt");
  assert.deepEqual(forwardTab.taskBriefIds, [], "no run head is inside the appended window");
  assert.equal(forwardTab.hydrationState, "ready", "every loaded row of the appended window is mounted");
  assert.equal(
    forwardTab.hydrationMounted,
    forwardTab.hydrationLoaded,
    "the appended window mounts every row it loaded",
  );
  assert.equal(
    forwardRequests().length,
    1,
    `the exact-bottom reach spends exactly one forward request (${forwardRequests().length})`,
  );
  assert.equal(
    forwardReads().length,
    1,
    `the exact-bottom reach spends exactly one forward answer (${forwardReads().length})`,
  );
  const forwardAnchorAfter = forwardTab.anchor;
  assert(
    forwardAnchorAtReach &&
      forwardAnchorAfter &&
      forwardAnchorAtReach.id === forwardAnchorAfter.id &&
      Math.abs(forwardAnchorAfter.offset - forwardAnchorAtReach.offset) < 2,
    `the visible fragment keeps its offset across the append (${
      forwardAnchorAtReach ? `${forwardAnchorAtReach.id}@${forwardAnchorAtReach.offset}` : "none"
    } -> ${forwardAnchorAfter ? `${forwardAnchorAfter.id}@${forwardAnchorAfter.offset}` : "none"})`,
  );
  result.phases.searchForward = {
    from: { start: scopedFocusRead.summary.messageStart, end: focusedEnd },
    reach: { ...forwardReach.geometry, jump: forwardReach.jump },
    input: "CDP Input.dispatchMouseEvent mouseWheel; host response held until pre-commit measurement",
    request: compactEvent({ ...forwardRequest, summary: undefined }),
    page: compactEvent(forwardAnswer),
    after: {
      rows: forwardTab.rowIds.length,
      firstRow: forwardTab.rowIds[0] ?? null,
      lastRow: forwardTab.rowIds[forwardTab.rowIds.length - 1] ?? null,
      uniqueRows: new Set(forwardTab.rowIds).size,
      jump: forwardTab.jump,
      prompts: forwardTab.userPromptIds,
      hydration: { state: forwardTab.hydrationState, loaded: forwardTab.hydrationLoaded, mounted: forwardTab.hydrationMounted },
      anchor: forwardAnchorAfter,
    },
    appendBatches: {
      commits: forwardCommits.length,
      growth: forwardGrowthCommits.map((commit) => commit.added),
      maxGrowth: forwardCommits.reduce((max, commit) => Math.max(max, commit.added), 0),
    },
    sawAppendMounting,
    requests: forwardRequests().length,
    reads: forwardReads().length,
  };
  await desktop.screenshot("03a-search-forward.png");

  // ----------------- 3c. the jump reads the scope's newest page
  // It replaces the focused window with the tail page: one read, one contiguous
  // window, scrolled to the rows that read selected.
  const latestFrom = mark();
  await desktop.evaluate(`document.querySelector('.subagent-transcript-jump').click()`);
  const latestState = await until(
    async () => {
      const state = await _focusView();
      return state.lastRow === "child-3-c" && !state.focusVisible && state.distanceFromBottom !== null && state.distanceFromBottom < 2
        ? state
        : null;
    },
    "the newest delegate page after the jump",
    30_000,
  );
  assert.equal(latestState.uniqueRows, latestState.rows, "the newest page repeats no row");
  assert.equal(latestState.omittedMarker, false, "the tail window states no omission");
  const latestReads = readsFor(
    latestFrom,
    (event) => event.summary?.historyScope?.kind === "delegation",
  ).map((event) => ({
    seq: event.seq,
    id: event.params?.historyScope?.id,
    messageBefore: event.params?.messageBefore ?? null,
    messageAround: event.params?.messageAround ?? null,
    messageLimit: event.params?.messageLimit,
    returnedRows: event.summary?.returnedRows,
    hasMoreBefore: event.summary?.hasMoreBefore,
  }));
  assert.equal(latestReads.length, 1, "the jump spends exactly one tail read");
  assert.equal(latestReads[0].id, DELEGATION, "the tail read stays inside the chain");
  assert.equal(latestReads[0].messageBefore, null, "the jump reads the newest page, not a cursor");
  assert.equal(latestReads[0].messageAround, null, "the jump does not re-centre the window");
  // The jump drew a bounded run first and hydrates the rest: the row count it
  // selected is only readable once every loaded row is mounted.
  await awaitHydration("the jumped-to tail page");
  const latestTab = await tabState();
  assert.equal(latestTab.rowIds.length, latestReads[0].returnedRows, "the jump draws the rows it selected");
  assert.deepEqual(
    latestTab.taskBriefIds,
    [TASK_2, TASK_3],
    "the tail page re-opens only the runs whose first child it holds",
  );
  assert(
    !latestTab.messageIds.includes(TASK_1),
    "jumping back to the tail does not resurrect the root prompt",
  );
  result.phases.searchLatest = { after: latestState, reads: latestReads };
  await desktop.screenshot("03b-search-latest.png");

  // ------------------------------------------- 4. older panel pages to head
  // The panel has no paging control: reaching its own top boundary continues
  // the one contiguous interval one page earlier, exactly the main
  // transcript's direction. Every page it reads stays in that interval.
  const olderPanelFrom = mark();
  const olderPanelReads = () =>
    readsFor(
      olderPanelFrom,
      (event) =>
        event.summary?.historyScope?.kind === "delegation" &&
        typeof event.params.messageBefore === "number",
    );
  const olderPanelRequests = () =>
    hostRequests(olderPanelFrom).filter(
      (event) =>
        event.method === "session.get" &&
        event.params?.historyScope?.kind === "delegation" &&
        typeof event.params.messageBefore === "number",
    );
  const panelAtBottom = () =>
    desktop.evaluate(
      `(() => {
        const scroller = document.querySelector('.subagent-transcript-scroll');
        return scroller
          ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 2
          : false;
      })()`,
    );
  // A real upward wheel is the gesture that hands the viewport to the reader;
  // without it the pane is still following and a boundary reach would just be
  // re-bottomed.
  const drivePanelToTop = async () => {
    const before = await desktop.evaluate(
      `(() => {
        const scroller = document.querySelector('.subagent-transcript-scroll');
        if (!scroller) return null;
        const rect = scroller.getBoundingClientRect();
        const top = rect.top;
        const line = Math.min(120, scroller.clientHeight / 4);
        let anchor = null;
        for (const row of Array.from(scroller.querySelectorAll('[data-message-id]'))) {
          const box = row.getBoundingClientRect();
          if (box.height === 0 || box.bottom - top <= line) continue;
          anchor = { id: row.getAttribute('data-message-id'), offset: box.top - top };
          break;
        }
        return {
          x: rect.left + rect.width / 2,
          y: rect.top + Math.min(rect.height / 2, 240),
          geometry: {
            scrollTop: scroller.scrollTop,
            scrollHeight: scroller.scrollHeight,
            clientHeight: scroller.clientHeight,
          },
          anchor,
          promptIds: Array.from(scroller.querySelectorAll('.message-row.user')).map((row) => row.getAttribute('data-message-id')),
          promptIds: Array.from(scroller.querySelectorAll('.message-row.user')).map((row) => row.getAttribute('data-message-id')),
          hydration: {
            state: scroller.querySelector('.subagent-transcript-list')?.getAttribute('data-hydration-state') ?? null,
            loaded: Number(scroller.querySelector('.subagent-transcript-list')?.getAttribute('data-hydration-loaded') ?? '-1'),
            mounted: Number(scroller.querySelector('.subagent-transcript-list')?.getAttribute('data-hydration-mounted') ?? '-1'),
          },
        };
      })()`,
    );
    if (!before) return { reached: false };
    const requestsBefore = olderPanelRequests().length;
    await desktop.send('Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: before.x, y: before.y, pointerType: 'mouse',
    });
    // Hold the real host answer after the request reaches the proxy. The
    // boundary anchor is then measured before the older rows can prepend,
    // rather than sampled after an unknown read/merge delay.
    writeFileSync(proxy.gatePath, "hold older delegation read\n");
    try {
      let gesture = null;
      let preCommit = null;
      let request = null;
      for (let attempt = 0; attempt < 80; attempt += 1) {
        await desktop.send('Input.dispatchMouseEvent', {
          type: 'mouseWheel', x: before.x, y: before.y,
          deltaX: 0, deltaY: -600, pointerType: 'mouse',
        });
        await delay(30);
        gesture = await desktop.evaluate(
          `(() => {
            const scroller = document.querySelector('.subagent-transcript-scroll');
            if (!scroller) return null;
            const top = scroller.getBoundingClientRect().top;
            const line = Math.min(120, scroller.clientHeight / 4);
            let anchor = null;
            for (const row of Array.from(scroller.querySelectorAll('[data-message-id]'))) {
              const box = row.getBoundingClientRect();
              if (box.height === 0 || box.bottom - top <= line) continue;
              anchor = { id: row.getAttribute('data-message-id'), offset: box.top - top };
              break;
            }
            return {
              scrollTop: scroller.scrollTop,
              scrollHeight: scroller.scrollHeight,
              clientHeight: scroller.clientHeight,
              anchor,
              promptIds: Array.from(scroller.querySelectorAll('.message-row.user')).map((row) => row.getAttribute('data-message-id')),
            };
          })()`,
        );
        request = olderPanelRequests().slice(requestsBefore)[0] ?? null;
        if (request) {
          preCommit = gesture;
          break;
        }
      }
      return {
        reached: true,
        before: before.geometry,
        beforeAnchor: before.anchor,
        beforePrompts: before.promptIds,
        hydrationBefore: before.hydration,
        gesture,
        preCommit,
        requestSeq: request?.seq ?? null,
        anchor: preCommit?.anchor ?? gesture?.anchor ?? null,
        input: 'CDP Input.dispatchMouseEvent mouseWheel; host response held until pre-commit measurement',
      };
    } finally {
      rmSync(proxy.gatePath, { force: true });
    }
  };
  // The first page is still settling its follow when the panel opens: wait for
  // its bottom before the first boundary reach.
  await until(panelAtBottom, "the panel's first page settles at its bottom", 30_000);
  await delay(200);
  let panelPages = 1;
  let panelRowsRead = firstPanelRead.summary.returnedRows;
  let panelMessageStart = firstPanelRead.summary.messageStart;
  const panelPagingTrace = [];
  while (panelPages < 30) {
    let next;
    let reach;
    for (let attempt = 0; attempt < 3 && !next; attempt += 1) {
      reach = await drivePanelToTop();
      assert.equal(reach.reached, true, "the panel transcript reaches its top boundary");
      try {
        next = await until(
          () => olderPanelReads()[panelPages - 1],
          `older delegate page ${panelPages}`,
          attempt === 0 ? 10_000 : 4_000,
        );
      } catch {
        // A reach the pane re-bottomed, or the chain's head: only the head
        // ends paging, and the first row says which one it was.
        if ((await tabState()).rowIds[0] === "child-1-0") break;
        if (attempt < 2) await delay(250);
      }
    }
    if (!next) break;
    assert.equal(next.params.messageBefore, panelMessageStart, "older panel read uses the page cursor");
    assert.equal(next.params.messageLimit, SUBAGENT_PAGE);
    assert.equal(next.params.contentLimit, 64 * 1024);
    assert.equal(next.summary.historyScope.id, DELEGATION);
    assert(next.summary.childRows === next.summary.returnedRows);
    panelRowsRead += next.summary.returnedRows;
    panelPages += 1;
    panelMessageStart = next.summary.messageStart;
    // The read arriving is not the merge: wait for the rows to land before the
    // next boundary reach, or the pane still holds the page in flight.
    await until(
      async () => (await tabState()).rowIds.length === panelRowsRead,
      `the merge of delegate page ${panelPages}`,
      30_000,
    );
    await until(
      async () => (await tabState()).loading.ariaHidden === "true",
      `the loading indicator settles after delegate page ${panelPages}`,
      30_000,
    );
    // The page's rows, prompts, and anchor are only final once every loaded row
    // is mounted: the merge above can still be mid-batch.
    await awaitHydration(`delegate page ${panelPages}`);
    const after = await tabState();
    if (panelPages <= 5) {
      const page = panelPages - 1;
      // Three older pages still start inside the root run and must draw no
      // prompt; the fourth is the read that reaches its first child, which
      // introduces that run's prompt once, above the children it already held.
      // The scoped cursor is a physical index, so the root run's head is the
      // physical position of its first child, not the session's row zero.
      const reachesHead = next.summary.messageStart === CALL_1_FIRST_CHILD;
      const expectedBriefs = reachesHead ? [TASK_1, TASK_2, TASK_3] : [TASK_2, TASK_3];
      const expectedPromptAfter = reachesHead ? [TASK_1, ...reach.beforePrompts] : reach.beforePrompts;
      panelPagingTrace.push({
        page,
        input: reach.input,
        before: reach.before,
        beforeAnchor: reach.beforeAnchor,
        gesture: reach.gesture,
        hydrationBefore: reach.hydrationBefore,
        preCommit: reach.preCommit,
        requestSeq: reach.requestSeq,
        after: after.geometry,
        anchorBefore: reach.anchor,
        anchorAfter: after.anchor,
        promptsBefore: reach.beforePrompts,
        promptsDuring: reach.preCommit?.promptIds,
        userPromptIds: after.userPromptIds,
        briefDomStability: after.briefDomStability,
        taskBriefIds: after.taskBriefIds,
        loading: after.loading,
        scope: next.summary.historyScope,
        cursor: next.params.messageBefore,
      });
      assert(reach.preCommit?.anchor && after.anchor, "a pre-commit rendered fragment anchors each older page");
      assert.equal(reach.requestSeq, next.seq, "the measured boundary belongs to the held host request");
      assert.equal(after.anchor.id, reach.preCommit.anchor.id, `page ${page} keeps the visible fragment identity`);
      assert.equal(
        reach.hydrationBefore.state,
        "ready",
        `page ${page} reveals every loaded row before it reads more history`,
      );
      assert(
        Math.abs(after.anchor.offset - reach.preCommit.anchor.offset) < 2,
        `page ${page} keeps the visible fragment offset (${reach.preCommit.anchor.offset} -> ${after.anchor.offset})`,
      );
      assertBriefDomStability(after, `page ${page}`);
      assert.deepEqual(
        after.taskBriefIds,
        expectedBriefs,
        `page ${page} draws only the runs whose first child is inside the window`,
      );
      assert.deepEqual(
        after.userPromptIds,
        expectedBriefs,
        `page ${page} draws each prompt as that run's own user row`,
      );
      assert.deepEqual(
        reach.preCommit?.promptIds,
        reach.beforePrompts,
        `page ${page} draws no new prompt before the older page commits`,
      );
      assert.deepEqual(
        after.userPromptIds,
        expectedPromptAfter,
        `page ${page} ${reachesHead ? "introduces the run-head prompt once" : "lands the older page without redrawing a Task prompt"}`,
      );
      assert.equal(after.loading.ariaHidden, "true", `page ${page} hides the settled loading label`);
      assert.equal(after.loading.labelVisibility, "hidden", `page ${page} removes the settled loading label visually`);
      assert.equal(after.loading.overflowAnchor, "none", `page ${page} excludes loading furniture from native anchoring`);
  }
}
  assert.equal(
    panelPagingTrace.length,
    4,
    "three real-wheel older pages inside the run plus the page that reaches its head have a complete rendered trace",
  );
  // Every product-controlled commit this run spent - the panel's first bounded
  // mount, each wheel boundary page, the head entry, the distant focus read,
  // and the latest read - is asserted from the renderer's own sampled commits.
  // A replaced window is reported separately, so nothing is excused or filtered.
  result.phases.hydrationBatches = await assertHydrationBatches(
    `the delegate transcript after ${panelPagingTrace.length} older pages`,
  );
  assert.deepEqual(
    panelPagingTrace.map((page) => page.cursor),
    [
      firstPanelRead.summary.messageStart,
      firstPanelRead.summary.messageStart - SUBAGENT_PAGE,
      firstPanelRead.summary.messageStart - 2 * SUBAGENT_PAGE,
      firstPanelRead.summary.messageStart - 3 * SUBAGENT_PAGE,
    ],
    "real-wheel older reads progress through the stated page cursors",
  );
  const pagingDiagnostic = {
    pages: panelPages,
    tabRows: (await tabState()).rowIds.length,
    reads: olderPanelReads().map((event) => ({
      before: event.params.messageBefore ?? null,
      rows: event.summary?.returnedRows,
      start: event.summary?.messageStart,
    })),
  };
  assert.equal(
    panelRowsRead,
    CHAIN_CHILD_TOTAL,
    `older paging loads every chain child row once ${JSON.stringify(pagingDiagnostic)}`,
  );
  assert.equal(
    panelPages,
    Math.ceil(CHAIN_CHILD_TOTAL / SUBAGENT_PAGE),
    `${CHAIN_CHILD_TOTAL} child rows page as whole ${SUBAGENT_PAGE}-row reads plus a short head`,
  );
  await awaitHydration("the chain head window");
  const loadedTab = await tabState();
  const expectedMessageIds = [
    TASK_1,
    ...Array.from({ length: FIRST_RUN_CHILDREN }, (_, index) => `child-1-${index}`),
    TASK_2,
    ...Array.from({ length: 5 }, (_, index) => `child-2-${index}`),
    TASK_3,
    "child-3-a",
    "child-3-b",
    "child-3-c",
  ];
  assert.deepEqual(loadedTab.messageIds, expectedMessageIds, "briefs and children keep true chain order");
  assert.deepEqual(loadedTab.taskBriefIds, [TASK_1, TASK_2, TASK_3], "each Task brief appears exactly once");
  assertBriefDomStability(loadedTab, "the fully paged subagent transcript");
  assert(!loadedTab.messageIds.includes("root-user"), "the root main prompt is not scoped into the delegate");
  assert(!loadedTab.messageIds.includes("ordinary-0"), "ordinary main rows are not scoped into the delegate");
  assert(!loadedTab.messageIds.includes("tail-0"), "ordinary tail rows are not scoped into the delegate");
  assert(!loadedTab.messageIds.includes(TASK_WAIT), "the parent TaskWait row is not a delegate transcript row");
  // One contiguous interval: the head it paged to and the tail it opened on
  // both stay in the window, because keeping the pages read is the policy.
  assert.equal(
    loadedTab.rowIds.length,
    CHAIN_CHILD_TOTAL,
    "the window keeps every page it read",
  );
  assert.equal(
    loadedTab.rowIds[0],
    "child-1-0",
    "the retained window starts at the chain's first child row",
  );
  assert.equal(
    loadedTab.rowIds.at(-1),
    "child-3-c",
    "the retained window still ends at the chain's tail",
  );
  assert.equal(new Set(loadedTab.rowIds).size, loadedTab.rowIds.length, "no row repeats");
  const retainedHeadId = "child-1-0";
  result.phases.panelPaging = {
    pages: panelPages,
    rows: panelRowsRead,
    retainedRows: loadedTab.rowIds.length,
    retainedHeadId,
    trace: panelPagingTrace,
    tab: loadedTab,
  };
  await desktop.screenshot("02-panel-full-chain.png");

  // --------------------------- 4b. the jump control re-bottoms the interval
  // The window already reaches the tail, so the control has nothing newer to
  // read: it hands the view back to the rows it holds, without a read.
  const headFrom = mark();
  await desktop.evaluate(`document.querySelector('.subagent-transcript-jump')?.click()`);
  const reloadedTab = await until(
    async () => {
      const tab = await tabState();
      const distance = await desktop.evaluate(
        `(() => {
          const scroller = document.querySelector('.subagent-transcript-scroll');
          return scroller ? scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight : Infinity;
        })()`,
      );
      return distance < 2 ? tab : null;
    },
    "the jump back to the bottom of the loaded interval",
    30_000,
  );
  assert.deepEqual(reloadedTab.rowIds, loadedTab.rowIds, "the jump keeps the contiguous interval");
  assert.equal(
    readsFor(headFrom, (event) => event.summary?.historyScope?.kind === "delegation").length,
    0,
    "a window at the tail spends no read to reach its own bottom",
  );
  assert.equal(new Set(reloadedTab.rowIds).size, reloadedTab.rowIds.length, "no row repeats");
  assert.equal(reloadedTab.rowIds.at(-1), "child-3-c", "the newest chain segment is still the last row");
  result.phases.panelLatest = { tab: reloadedTab, reads: 0 };
  await desktop.screenshot("02b-panel-latest-recovered.png");

  // The reference state for the durability phases below is that contiguous
  // window: it reaches the scope's tail and is what the reopen and tail
  // refresh are compared against.

  const signature = {
    activeTabId: reloadedTab.activeTabId,
    status: reloadedTab.status,
    context: reloadedTab.context,
    rowIds: reloadedTab.rowIds,
  };

  // ----------------- 5. a finalized entry reopens without a panel read
  // The paging above ended on a durable answer, and no live publication has
  // touched the entry since: an answer only leaves the entry stale when a live
  // row arrived while that read was in flight. Closing the view keeps the
  // entry, so the reopen must draw the rows it already holds and spend no read.
  // This is the positive control the stale case below compares against.
  const finalizedFrom = mark();
  await desktop.evaluate(
    `document.querySelector('.work-panel-tab.active .work-panel-tab-close').click()`,
  );
  await until(
    () => desktop.evaluate(`!document.querySelector('.subagent-transcript-tab')`),
    "the closed delegation surface",
  );
  await desktop.evaluate(
    `document.querySelector('[data-message-id="${TASK_1}"] button.subagent-task-card').click()`,
  );
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "the finalized delegation surface",
  );
  const finalizedTab = await until(
    async () => {
      const tab = await tabState();
      return tab.rowIds.length === CHAIN_CHILD_TOTAL ? tab : null;
    },
    "the finalized cached rows",
  );
  assert.deepEqual(finalizedTab.rowIds, signature.rowIds, "a finalized reopen draws the cached page");
  assert.equal(finalizedTab.activeTabId, signature.activeTabId);
  const finalizedReads = readsFor(
    finalizedFrom,
    (event) => event.summary?.historyScope?.kind === "delegation",
  );
  assert.equal(finalizedReads.length, 0, "a finalized reopen spends no panel read");
  result.phases.reopenFinalized = { tab: finalizedTab, reads: 0 };

  // ------------------------- 6. main window change/restore keeps the panel
  const stableFrom = mark();
  await driveMainScroll({ position: "end", untilTasks: [TASK_3] });
  await driveMainScroll({ position: "start", untilTasks: [TASK_1] });
  await delay(400);
  await awaitHydration("the panel after the main window change");
  const afterMainChange = await tabState();
  assert.equal(afterMainChange.activeTabId, signature.activeTabId);
  assert.equal(afterMainChange.status, signature.status);
  assert.equal(afterMainChange.context, signature.context);
  assert.deepEqual(afterMainChange.rowIds, signature.rowIds);
  assert.equal(readsFor(stableFrom, (event) => event.summary?.historyScope?.kind === "delegation").length, 0);
  result.phases.mainWindowChange = { stable: true, reads: 0, tab: afterMainChange };

  // Re-select the same session: a fresh main window, not a fresh panel page.
  await desktop.evaluate(`document.querySelector(${JSON.stringify(aRow)}).click()`);
  await until(
    () =>
      desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
      ),
    "reopened main window",
  );
  await delay(500);
  await awaitHydration("the reopened panel");
  const afterReselect = await tabState();
  assert.deepEqual(afterReselect.rowIds, signature.rowIds, "re-selecting the session keeps the panel rows");
  assert.equal(afterReselect.activeTabId, signature.activeTabId);
  assert.equal(readsFor(stableFrom, (event) => event.summary?.historyScope?.kind === "delegation").length, 0);
  result.phases.mainReselect = { tab: afterReselect };

  // ----------------------------------------------- 6. session switch/restore
  const bRow = `[data-sidebar-session-row="${SESSION_B}"]`;
  const switchFrom = mark();
  await desktop.evaluate(`document.querySelector(${JSON.stringify(bRow)}).click()`);
  const ordinaryRead = await until(
    () => readsFor(switchFrom, (event) => event.summary?.id === SESSION_B)[0],
    "the ordinary session's read",
  );
  assert.equal(ordinaryRead.params.historyScope.kind, "main");
  assert.equal(ordinaryRead.params.messageLimit, 100);
  assert.equal(ordinaryRead.summary.returnedRows, 3);
  assert.equal(ordinaryRead.summary.childRows, 0);
  await until(
    () =>
      desktop.evaluate(`!document.querySelector('.subagent-transcript-tab')`),
    "the other session has no delegate surface",
    20_000,
  );
  await desktop.evaluate(`document.querySelector(${JSON.stringify(aRow)}).click()`);
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "the restored delegate surface",
  );
  await until(
    () =>
      desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
      ),
    "the restored main window",
  );
  await delay(500);
  await awaitHydration("the restored panel");
  const restoredTab = await tabState();
  assert.deepEqual(restoredTab.rowIds, signature.rowIds, "session restore keeps every loaded panel row");
  assert.equal(restoredTab.status, signature.status);
  assert.equal(restoredTab.activeTabId, signature.activeTabId);
  // Restoring the session may re-publish its live rows, which marks the entry
  // stale; the tab then refreshes its tail once instead of trusting the old
  // page. That is one bounded read, never an older page.
  const switchPanelReads = readsFor(
    switchFrom,
    (event) => event.summary?.historyScope?.kind === "delegation",
  );
  assert(
    switchPanelReads.length <= 1,
    `a session restore spends at most one bounded tail refresh (${switchPanelReads.length})`,
  );
  for (const read of switchPanelReads) {
    assert.equal(read.params.messageLimit, SUBAGENT_PAGE);
    assert.equal(read.params.messageBefore, undefined, "a restore never asks for an older page");
    assert.equal(read.params.messageAround, undefined, "a restore never re-centres a search");
    assert(read.summary.returnedRows <= SUBAGENT_PAGE, "the refresh stays inside one page");
    assert(read.summary.childRows === read.summary.returnedRows);
  }
  result.phases.sessionSwitch = {
    ordinaryRead: compactEvent(ordinaryRead),
    restoredTab,
    delegationReads: switchPanelReads.length,
    refreshRead: switchPanelReads[0] ? compactEvent(switchPanelReads[0]) : null,
  };

  // ------------------------------------- 7. alias opens the same chain tab
  const aliasFrom = mark();
  await driveMainScroll({ position: "end", untilTasks: [TASK_2] });
  await awaitHydration("the chain before the alias");
  const beforeAlias = await tabState();
  await desktop.evaluate(
    `document.querySelector('[data-message-id="${TASK_2}"] button.subagent-task-card').click()`,
  );
  await delay(500);
  await awaitHydration("the chain after the alias");
  const aliasTab = await tabState();
  assert.equal(aliasTab.activeTabId, beforeAlias.activeTabId, "a resumed Task identity resolves onto the open tab");
  assert.deepEqual(aliasTab.rowIds, beforeAlias.rowIds, "the alias does not switch the panel chain");
  assert.equal(readsFor(aliasFrom, (event) => event.summary?.historyScope?.kind === "delegation").length, 0, "an alias spends no panel read");
  result.phases.alias = { tab: aliasTab, reads: 0 };

  // --------------- 8. a live-touched entry refreshes one tail page on reopen
  // Closing the view keeps the facts the panel already read. Re-publishing the
  // active session's live rows while the view is closed is the production
  // transition that marks the entry stale: a live `Task` row of the chain
  // arrives after its last durable answer. The reopen is therefore a latest
  // read — one newest page, which extends the window when it is adjacent and
  // becomes the window when it is not — and it never asks for an older page or
  // re-centres. The first case above is the control.
  const closeFrom = mark();
  await desktop.evaluate(
    `document.querySelector('.work-panel-tab.active .work-panel-tab-close').click()`,
  );
  await until(
    () => desktop.evaluate(`!document.querySelector('.subagent-transcript-tab')`),
    "the closed delegation surface",
  );
  assert.equal(
    readsFor(closeFrom, (event) => event.summary?.historyScope?.kind === "delegation").length,
    0,
    "closing the tab spends no panel read",
  );

  // With the tab closed, the session's live rows reach the cached entry without
  // any ensure. Switching away and back re-publishes this session's live `Task`
  // rows; the closed tab stays closed across that publication.
  const republishFrom = mark();
  await desktop.evaluate(`document.querySelector(${JSON.stringify(bRow)}).click()`);
  const republishOrdinaryRead = await until(
    () => readsFor(republishFrom, (event) => event.summary?.id === SESSION_B)[0],
    "the ordinary session's re-publication read",
  );
  await until(
    () => desktop.evaluate(`!document.querySelector('.subagent-transcript-tab')`),
    "the other session still has no delegate surface",
  );
  await desktop.evaluate(`document.querySelector(${JSON.stringify(aRow)}).click()`);
  const republishMainRead = await until(
    () =>
      readsFor(
        republishFrom,
        (event) =>
          event.summary?.id === SESSION_A && event.summary?.historyScope?.kind === "main",
      )[0],
    "the restored main read",
  );
  await until(
    () =>
      desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
      ),
    "the restored main window for the stale reopen",
  );
  assert.equal(
    await desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    false,
    "a closed delegate tab stays closed across the session restore",
  );
  await driveMainScroll({ position: "start", untilTasks: [TASK_1] });
  assert.equal(
    readsFor(closeFrom, (event) => event.summary?.historyScope?.kind === "delegation").length,
    0,
    "the live re-publication spends no panel read while the tab is closed",
  );

  const reopenFrom = mark();
  await desktop.evaluate(
    `document.querySelector('[data-message-id="${TASK_1}"] button.subagent-task-card').click()`,
  );
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "the reopened delegation surface",
  );
  const staleRead = await until(
    () => readsFor(reopenFrom, (event) => event.summary?.historyScope?.kind === "delegation")[0],
    "the stale entry's tail refresh",
  );
  // The answer arriving is not the merge: wait for the pane to draw the rows it
  // already held before reading the settled state.
  await until(
    async () => {
      const tab = await tabState();
      return tab.rowIds.at(-1) === "child-3-c";
    },
    "the stale tail refresh merge",
  );
  await awaitHydration("the refreshed tail page");
  const staleTab = await tabState();
  const staleReads = readsFor(
    closeFrom,
    (event) => event.summary?.historyScope?.kind === "delegation",
  );
  assert.equal(staleReads.length, 1, "a stale reopen spends exactly one panel read");
  assert.equal(staleRead.params.messageLimit, SUBAGENT_PAGE);
  assert.equal(staleRead.params.contentLimit, 64 * 1024);
  assert.equal(staleRead.params.messageBefore, undefined, "a stale reopen never asks for an older page");
  assert.equal(staleRead.params.messageAround, undefined, "a stale reopen never re-centres");
  assert.equal(staleRead.params.historyScope.id, DELEGATION, "the refresh keeps the chain scope");
  assert.equal(staleRead.summary.historyScope.id, DELEGATION);
  assert(staleRead.summary.returnedRows <= SUBAGENT_PAGE, "the refresh stays inside one page");
  assert.equal(staleRead.summary.childRows, staleRead.summary.returnedRows);
  // The recorded id list is compacted once a page holds more than 130 rows, so
  // the exact identity of every row is only available on the compact flag.
  assert(
    staleRead.summary.messageIdsCompacted ||
      staleRead.summary.messageIds.every((id) => id.startsWith("child-")),
    "no parent or other session row joins the tail page",
  );
  assert.deepEqual(
    staleRead.summary.historyContextIds,
    [TASK_1, TASK_2, TASK_3],
    "only the chain's Task context accompanies the tail",
  );
  assert(
    staleRead.summary.messageStart >= CHAIN_SELECTION_START &&
      staleRead.summary.messageEnd <= CHAIN_SELECTION_END,
    `the tail page lies inside the chain's own selected range, so every row merges over a held row (${staleRead.summary.messageStart}..${staleRead.summary.messageEnd})`,
  );
  assert.deepEqual(staleTab.rowIds, signature.rowIds, "the refresh merges over the held page without a reset");
  assert.equal(staleTab.rowIds.length, CHAIN_CHILD_TOTAL);
  assert.equal(
    staleTab.rowIds[0],
    signature.rowIds[0],
    "the oldest retained page survives the tail merge",
  );
  assert.equal(staleTab.rowIds.at(-1), "child-3-c");
  assert.equal(staleTab.activeTabId, signature.activeTabId);
  assert.equal(staleTab.status, signature.status);
  result.phases.reopenStale = {
    tab: staleTab,
    reads: staleReads.length,
    read: compactEvent(staleRead),
    republished: {
      ordinaryRead: compactEvent(republishOrdinaryRead),
      mainRead: compactEvent(republishMainRead),
    },
  };


  // ------------------------------------------------- rest: stop desktop cleanly
  const consoleErrorsBeforeSettlement = desktop.consoleErrors.slice();
  const exceptionsBeforeSettlement = desktop.exceptions.slice();
  result.evidence.consoleErrorsBeforeSettlement = consoleErrorsBeforeSettlement;
  result.evidence.exceptionsBeforeSettlement = exceptionsBeforeSettlement;
  await desktop.screenshot("04-before-settlement.png");
  await stopDesktop();

  // --------------------------------- 10. append settlement through host RPC
  host = new Host(REAL_HOST, dataDir);
  await host.start();
  const beforeSettle = await host.call("session.get", { id: SESSION_A });
  const recovery = await import("../packages/agent-runtime/dist/delegation-recovery.js");
  const recoveredBefore = recovery.buildRecoveredDelegations(beforeSettle.session.messages);
  const interrupted = recoveredBefore.find((entry) => entry.delegationId === "delegation-3");
  assert(interrupted, "the running launch row is catalogued before settlement");
  assert.equal(interrupted.status, "interrupted", "an unsettled run is not phantom running");
  assert.equal(interrupted.statusSource, "task-row");
  assert.equal(
    recoveredBefore.find((entry) => entry.delegationId === WAIT_DELEGATION)?.report,
    TASKWAIT_REPORT,
    "the TaskWait batch text is recovered verbatim from the real host answer",
  );
  assert.equal(
    recoveredBefore.find((entry) => entry.delegationId === WAIT_DELEGATION)?.reportSource,
    "taskwait-result",
  );

  const launchRow = beforeSettle.session.messages.find((row) => row.id === TASK_3);
  assert(launchRow, "the launch Task row is in the real transcript answer");
  const checkpoint = {
    version: 1,
    delegateSessionId: SESSION_A,
    delegationId: "delegation-3",
    sourceToolCallId: CALL_3,
    agentName: "explorer",
    generation: 1,
    throughRowId: "child-3-b",
    summary: "Handoff checkpoint summary recorded for the resumed segment.",
    originalTask: "Trace why the session cache misses after a restart.",
    directives: [{ text: "continue with the cache trace" }],
    installedAt: isoAt(50),
  };
  const settledRow = {
    ...launchRow,
    toolStatus: "success",
    toolCompletedAt: isoAt(60),
    toolResult: {
      ...launchRow.toolResult,
      details: {
        ...launchRow.toolResult.details,
        status: "completed",
        completedAt: 43_000,
        result: FINAL_REPORT,
        turns: 2,
        toolCalls: 3,
        contextTokens: 2048,
        handoffCheckpoint: checkpoint,
      },
    },
  };
  await host.call("session.appendMessage", { sessionId: SESSION_A, message: settledRow });
  const transcriptAfter = readFileSync(transcriptPath);
  assert(existsSync(sidecarPath), "the settlement writes the sidecar next to the transcript");
  const sidecars = transcriptFiles(dataDir).filter((path) => path.endsWith(".snapshots.jsonl"));
  assert.equal(sidecars.length, 1, `one snapshot sidecar exists (${sidecars.length})`);
  assert.equal(sidecars[0], sidecarPath, "the one sidecar belongs to the delegate-heavy session");
  const sidecarLines = readFileSync(sidecarPath, "utf8").split("\\n").filter(Boolean);
  assert.equal(sidecarLines.length, 1, "the settlement appends one accepted snapshot");
  const sidecarLine = JSON.parse(sidecarLines[0]);
  assert.equal(sidecarLine.schema, 1);
  assert.equal(sidecarLine.sessionId, SESSION_A);
  assert.equal(sidecarLine.callId, CALL_3, "the snapshot is keyed by the resumed call");
  assert.equal(sidecarLine.delegationId, "delegation-3");
  const sidecarBlock = sidecarLine.message.blocks.find((block) => block.type === "tool_call");
  assert(sidecarBlock, "the stored snapshot keeps the Task tool_call block");
  assert.equal(sidecarBlock.args.resume, WAIT_DELEGATION, "the launch args stay the row's authority");
  assert.equal(sidecarBlock.result.details.status, "completed");
  assert.equal(sidecarBlock.result.details.handoffCheckpoint.generation, 1);
  assert.equal(sidecarBlock.result.details.handoffCheckpoint.throughRowId, "child-3-b");
  const afterSettle = await host.call("session.get", { id: SESSION_A });
  const settledTask = afterSettle.session.messages.find((row) => row.id === TASK_3);
  assert.equal(settledTask.toolResult.details.status, "completed", "full re-read returns the settled Task");
  assert.equal(settledTask.toolResult.details.result, FINAL_REPORT, "the full report is verbatim");
  assert.equal(settledTask.toolResult.details.handoffCheckpoint.generation, 1);
  const recoveredAfter = recovery.buildRecoveredDelegations(afterSettle.session.messages);
  const settled = recoveredAfter.find((entry) => entry.delegationId === "delegation-3");
  assert.equal(settled.status, "completed");
  assert.equal(settled.report, FINAL_REPORT, "restart report falls back to the delegate's final row");
  assert.equal(settled.reportSource, "delegate-message");
  assert.equal(settled.handoffCheckpoint?.generation, 1);
  await host.stop();
  host = null;
  result.phases.settlement = {
    transcript: {
      beforeSha256: result.evidence.transcriptBefore.sha256,
      afterSha256: sha256(transcriptAfter),
      bytes: transcriptAfter.length,
      prefixEqual: true,
    },
    sidecar: {
      path: relative(tempRoot, sidecars[0]),
      lines: sidecarLines.length,
      schema: sidecarLine.schema,
      callId: sidecarLine.callId,
      delegationId: sidecarLine.delegationId,
      status: sidecarBlock.result.details.status,
      checkpointGeneration: sidecarBlock.result.details.handoffCheckpoint.generation,
    },
    recoveredBefore: recoveredBefore.map((entry) => ({
      delegationId: entry.delegationId,
      status: entry.status,
      statusSource: entry.statusSource,
      reportSource: entry.reportSource,
      reportMatches: entry.report === TASKWAIT_REPORT || entry.report === FINAL_REPORT,
    })),
    recoveredAfter: recoveredAfter.map((entry) => ({
      delegationId: entry.delegationId,
      status: entry.status,
      statusSource: entry.statusSource,
      reportSource: entry.reportSource,
      reportMatches: entry.report === TASKWAIT_REPORT || entry.report === FINAL_REPORT,
    })),
    settledTask: {
      status: settledTask.toolResult.details.status,
      resultLength: settledTask.toolResult.details.result.length,
      resultMatches: settledTask.toolResult.details.result === FINAL_REPORT,
      checkpointGeneration: settledTask.toolResult.details.handoffCheckpoint.generation,
    },
  };

  // ------------------------------------ 11. restart profile + host, read again
  // A restart may restore the last session on its own, so the main read can
  // arrive during boot, before any click. Mark the boot first and accept the
  // restore read and a click-triggered read alike.
  const restartBootFrom = mark();
  await launchDesktop();
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector(${JSON.stringify(aRow)}))`),
    "sidebar after restart",
    60_000,
  );
  const autoRestored = await desktop.evaluate(
    `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
  );
  if (!autoRestored) {
    await desktop.evaluate(`document.querySelector(${JSON.stringify(aRow)}).click()`);
  }
  await until(
    () =>
      desktop.evaluate(
        `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]'))`,
      ),
    "settled main transcript after restart",
    60_000,
  );
  const restartMainRead = await until(
    () =>
      readsFor(
        restartBootFrom,
        (event) =>
          event.summary?.id === SESSION_A && event.summary?.historyScope?.kind === "main",
      )[0],
    "the restart main read",
    30_000,
  );
  result.evidence.restartBootRestored = autoRestored;
  const restoredTask = restartMainRead.summary.taskRows.find((row) => row.id === TASK_3);
  assert.equal(restoredTask.status, "completed", "the current card reads the settled status after restart");
  assert.equal(restoredTask.checkpointGeneration, 1);
  const cardState = await desktop.evaluate(
    `(() => {
      const row = document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${TASK_3}"]');
      return row ? { outcome: row.getAttribute('data-outcome'), text: row.textContent } : null;
    })()`,
  );
  assert.equal(cardState.outcome, "completed", "the rendered card outcome is settled");
  const fullRestart = await desktop.evaluate(
    `window.piDesktop.invoke(window.piDesktop.channels.invoke.sessionGet, ${JSON.stringify({ id: SESSION_A })})`,
  );
  assert.equal(fullRestart.ok, true);
  const restartTask = fullRestart.data.session.messages.find((row) => row.id === TASK_3);
  assert.equal(restartTask.toolResult.details.status, "completed");
  assert.equal(restartTask.toolResult.details.result, FINAL_REPORT);
  assert.equal(restartTask.toolResult.details.handoffCheckpoint.generation, 1);
  assert.equal(
    fullRestart.data.session.messages.some(
      (row) => row.id === TASK_3 && row.toolResult.details.status === "running",
    ),
    false,
    "no phantom running row survives",
  );
  const restartPanelFrom = mark();
  await desktop.evaluate(
    `document.querySelector('[data-message-id="${TASK_3}"] button.subagent-task-card').click()`,
  );
  await until(
    () => desktop.evaluate(`Boolean(document.querySelector('.subagent-transcript-tab'))`),
    "restarted delegation tab",
  );
  const restartPanelRead = await until(
    () =>
      readsFor(restartPanelFrom, (event) => event.summary?.historyScope?.kind === "delegation")[0],
    "the restarted panel read",
  );
  assert.equal(restartPanelRead.params.historyScope.id, "delegation-3", "the alias opens the same chain");
  assert.equal(restartPanelRead.summary.historyScope.id, DELEGATION, "the backend echoes the canonical chain");
  assert(
    restartPanelRead.summary.historyContextIds.includes(TASK_3),
    "the settled Task arrives as context",
  );
  await awaitHydration("the restarted panel's page");
  const restartPanelTab = await tabState();
  assert.match(restartPanelTab.status, /Complet|Settled|Done/i);
  assert(!restartPanelTab.failed);
  result.phases.restart = {
    mainRead: compactEvent(restartMainRead),
    card: cardState,
    fullTask: {
      status: restartTask.toolResult.details.status,
      resultMatches: restartTask.toolResult.details.result === FINAL_REPORT,
      checkpointGeneration: restartTask.toolResult.details.handoffCheckpoint.generation,
      phantomRunning: false,
    },
    panelRead: compactEvent(restartPanelRead),
    panelTab: restartPanelTab,
  };
  result.evidence.consoleErrorsRestart = desktop.consoleErrors.slice();
  result.evidence.exceptionsRestart = desktop.exceptions.slice();
  await desktop.screenshot("05-restart-settled-card.png");
  await desktop.screenshot("06-restart-settled-panel.png");

  // -------------------------------------------------------------- evidence
  // The restart panel and the chain it re-read are part of the same claim: no
  // commit of this run may mount more than one batch, including the windows the
  // restart replaced.
  const finalHydrationBatches = await assertHydrationBatches("the whole measured run");
  result.phases.hydrationBatchesFinal = finalHydrationBatches;
  const provenanceAtFinish = captureProvenance();
  result.testedSource = {
    ...provenanceAtFinish,
    atStart: provenanceAtStart,
    atFinish: provenanceAtFinish,
    changedDuringRun: provenanceAtStart.sourceSha256 !== provenanceAtFinish.sourceSha256,
  };
  result.checkedAt = new Date().toISOString();
  result.allReads = hostEvents(0)
    .filter((event) => event.method === "session.get")
    .map((event) => ({
      seq: event.seq,
      historyScope: event.params?.historyScope ?? null,
      messageBefore: event.params?.messageBefore ?? null,
      messageAround: event.params?.messageAround ?? null,
      messageLimit: event.params?.messageLimit ?? null,
      contentLimit: event.params?.contentLimit ?? null,
      returnedRows: event.summary?.returnedRows ?? null,
      childRows: event.summary?.childRows ?? null,
      hasMoreBefore: event.summary?.hasMoreBefore ?? null,
    }));
  assert.equal(
    desktop.consoleErrors.length + desktop.exceptions.length,
    0,
    `console errors/exceptions in the restarted renderer: ${JSON.stringify([
      ...desktop.consoleErrors,
      ...desktop.exceptions,
    ])}`,
  );
  assert.equal(
    consoleErrorsBeforeSettlement.length + exceptionsBeforeSettlement.length,
    0,
    `console errors/exceptions before settlement: ${JSON.stringify([
      ...consoleErrorsBeforeSettlement,
      ...exceptionsBeforeSettlement,
    ])}`,
  );
  const logCopy = join(artifactDir, "host-rpc.jsonl");
  writeFileSync(logCopy, readFileSync(proxy.logPath));
  writeFileSync(join(artifactDir, "scoped-history-real-host.json"), JSON.stringify(result, null, 2));
  const defects = result.defects ?? [];
  console.log(
    "SCOPED_HISTORY_REAL_HOST " +
      JSON.stringify({
        ok: defects.length === 0,
        phases: Object.keys(result.phases),
        defects: defects.map((defect) => defect.id),
        evidence: {
          head: result.testedSource.head,
          base: result.testedSource.base,
          baseRef: result.testedSource.baseRef,
          worktreeState: result.testedSource.worktreeStateSha256.slice(0, 16),
          sourceSha256: result.testedSource.sourceSha256.slice(0, 16),
          untrackedFiles: result.testedSource.untrackedFiles,
          statusEntries: result.testedSource.worktreeStatusEntries,
          host: result.testedSource.hostSha256.slice(0, 12),
          renderer: result.testedSource.rendererIndexSha256.slice(0, 12),
          rendererEntry: result.testedSource.rendererEntry,
          mainReads: result.allReads.filter((read) => read.historyScope?.kind === "main").length,
          delegationReads: result.allReads.filter((read) => read.historyScope?.kind === "delegation").length,
          sidecar: result.phases.settlement.sidecar,
          transcriptPrefixEqual: true,
          hydrationBatches: result.phases.hydrationBatchesFinal,
        },
        artifacts: artifactDir,
      }),
  );
  if (defects.length > 0) process.exitCode = 1;
} catch (error) {
  result.failure = error?.stack ?? String(error);
  try {
    const atFinish = captureProvenance();
    result.testedSource.atFinish = atFinish;
    result.testedSource.changedDuringRun =
      provenanceAtStart.sourceSha256 !== atFinish.sourceSha256;
  } catch {
    // The start snapshot still names the tested HEAD, base, and binaries.
  }
  try {
    if (desktop) {
      result.consoleErrors = desktop.consoleErrors;
      result.exceptions = desktop.exceptions;
      await desktop.screenshot("failure.png").catch(() => undefined);
    }
    if (existsSync(proxy.logPath)) {
      writeFileSync(join(artifactDir, "host-rpc-failure.jsonl"), readFileSync(proxy.logPath));
    }
    result.desktopOutput = desktopOutput.slice(-6_000);
    writeFileSync(join(artifactDir, "scoped-history-real-host-failure.json"), JSON.stringify(result, null, 2));
  } catch {
    // Failure evidence is best effort; the original error is authoritative.
  }
  console.error(`SCOPED_HISTORY_REAL_HOST ${JSON.stringify({ ok: false, failure: result.failure })}`);
  process.exitCode = 1;
} finally {
  await stopDesktop().catch(() => undefined);
  if (host) await host.stop().catch(() => undefined);
  await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
}
