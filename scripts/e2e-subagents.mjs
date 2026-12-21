/**
 * PI-Desktop subagent registry e2e (headless protocol-level, D202).
 * Drives the real host-core binary over its NDJSON RPC pipe against a throwaway
 * data dir and temporary HOME, then feeds the global documents it wrote through
 * the real loader. This script is intentionally not run by local validation.
 *
 * Env:
 *  PI_DESKTOP_HOST_BIN (optional)
 */
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import process from "node:process";
import { PROTOCOL_VERSION } from "../packages/shared/dist/protocol.js";
import { createServer } from "node:http";
import {
  autoResumeReadParentModelFixture,
  multiKeywordContinuationModelFixture,
  oversizedContinuationModelFixture,
  readParentConversationModelFixture,
} from "./e2e/read-parent-conversation-model.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, "..");
const hostBinaryName = `pi-desktop-host-core${process.platform === "win32" ? ".exe" : ""}`;
const hostBinCandidates = [];
const configuredHostBin = process.env.PI_DESKTOP_HOST_BIN?.trim();
if (configuredHostBin) {
  const configured = resolve(configuredHostBin);
  hostBinCandidates.push(configured);
  if (process.platform === "win32" && !configured.toLowerCase().endsWith(".exe")) {
    hostBinCandidates.push(`${configured}.exe`);
  }
}
hostBinCandidates.push(join(root, "target", "debug", hostBinaryName));
const hostBin = hostBinCandidates.find((candidate) => existsSync(candidate));
if (!hostBin) {
  console.error("host binary missing; tried:", hostBinCandidates.join(", "));
  process.exit(1);
}

// dirs::home_dir uses the Windows known-folder API, not HOME/USERPROFILE.
// Fail before any registry write; changing these variables does not isolate
// the host from real user documents on Windows.
if (process.platform === "win32") {
  throw new Error("Subagent registry E2E requires Linux/macOS HOME isolation; Windows known-folder lookup ignores the fixture HOME. No registry writes were attempted.");
}

const dataDir = mkdtempSync(join(tmpdir(), "pi-subagent-data-"));
const homeDir = mkdtempSync(join(tmpdir(), "pi-subagent-home-"));
const projectA = mkdtempSync(join(tmpdir(), "pi-project-a-"));
const projectB = mkdtempSync(join(tmpdir(), "pi-project-b-"));
const agentsDir = join(homeDir, ".agents", "subagents");
const previousHome = process.env.HOME;
const previousUserProfile = process.env.USERPROFILE;
// host-core's dirs::home_dir and the runtime's homedir() must resolve to the
// throwaway home, otherwise this protocol test could touch the real account.
process.env.HOME = homeDir;
process.env.USERPROFILE = homeDir;

const host = spawn(hostBin, [], {
  env: {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    PI_DESKTOP_DATA_DIR: dataDir,
    RUST_LOG: "error",
  },
  stdio: ["pipe", "pipe", "pipe"],
});
host.stderr.on("data", (chunk) => {
  const text = String(chunk).trim();
  if (text) console.error("[host]", text);
});

let seq = 0;
const pending = new Map();
let buffer = "";
host.stdout.on("data", (chunk) => {
  buffer += String(chunk);
  let index;
  while ((index = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      continue;
    }
    if (message.id != null && pending.has(message.id)) {
      const { resolve: settle } = pending.get(message.id);
      pending.delete(message.id);
      settle(message);
    }
  }
});
host.on("exit", (code, signal) => {
  for (const [id, { reject }] of pending) {
    pending.delete(id);
    reject(new Error(`host exited code=${code} signal=${signal}`));
  }
});

const call = (method, params = {}) =>
  new Promise((settle, reject) => {
    const id = ++seq;
    pending.set(id, { resolve: settle, reject });
    host.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    setTimeout(() => {
      if (pending.has(id)) {
        pending.delete(id);
        reject(new Error(`timeout: ${method}`));
      }
    }, 30_000);
  });

const results = [];
const check = (label, ok, detail = "") => {
  results.push({ label, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
};

try {
  const hello = await call("app.handshake", { protocolVersion: PROTOCOL_VERSION });
  check(
    "handshake accepted",
    hello.result?.protocolVersion === PROTOCOL_VERSION,
    `host ${hello.result?.version}`,
  );

  const created = await call("agents.create", {
    name: "Log Reader",
    description: "Read build logs and report the first real failure.",
    tools: ["Read", "Grep", "Bash"],
    body: "You are log-reader. Read the log and report the first real failure.\n",
  });
  const record = created.result?.subagent;
  check("agents.create returns a record", !!record, JSON.stringify(record?.id));
  check(
    "the name is slugified into the Task handle",
    record?.id === "log-reader" && record?.name === "log-reader",
    `id=${record?.id} name=${record?.name}`,
  );
  check(
    "the tool grant round-trips",
    JSON.stringify(record?.tools) === JSON.stringify(["Read", "Grep", "Bash"]),
    JSON.stringify(record?.tools),
  );

  const entries = readdirSync(agentsDir).sort();
  check(
    "the global registry writes ~/.agents/subagents/<id>.md",
    entries.includes("log-reader.md") && !entries.includes("registry.json"),
    entries.join(", "),
  );
  const document = readFileSync(join(agentsDir, "log-reader.md"), "utf8");
  check(
    "the document carries the frontmatter the loader reads",
    /^---\n/.test(document) &&
      /name: log-reader/.test(document) &&
      /tools: \[Read, Grep, Bash\]/.test(document),
    JSON.stringify(document.split("\n").slice(0, 6).join(" | ")),
  );

  const fallbackPins = ["primary/first", "Other Gateway/vendor/second"];
  const updatedFallback = await call("agents.update", { id: "log-reader", fallbackModels: fallbackPins });
  check("fallback pins persist in configured order", JSON.stringify(updatedFallback.result?.subagent?.fallbackModels) === JSON.stringify(fallbackPins));
  const retainedFallback = await call("agents.update", { id: "log-reader", description: "Read logs." });
  check("omitting fallbackModels preserves the list", JSON.stringify(retainedFallback.result?.subagent?.fallbackModels) === JSON.stringify(fallbackPins));
  const invalidFallback = await call("agents.update", { id: "log-reader", fallbackModels: ["bare-model"] });
  check("malformed fallback is rejected", invalidFallback.error?.data?.errorCode === "SUBAGENT_INVALID");

  const dup = await call("agents.create", {
    name: "log-reader",
    description: "A second one.",
    body: "Body.\n",
  });
  check(
    "a duplicate name is refused with SUBAGENT_INVALID",
    dup.error?.data?.errorCode === "SUBAGENT_INVALID",
    `${dup.error?.code}/${dup.error?.data?.errorCode}: ${dup.error?.message}`,
  );

  const activeA = await call("agents.active", { projectPath: projectA });
  const activeB = await call("agents.active", { projectPath: projectB });
  check(
    "one global definition is active in every project",
    activeA.result?.subagents?.length === 1 && activeB.result?.subagents?.length === 1,
    `A=${activeA.result?.subagents?.length} B=${activeB.result?.subagents?.length}`,
  );

  await call("agents.setEnabled", { id: "log-reader", enabled: false });
  const off = await call("agents.active", { projectPath: projectA });
  check(
    "a disabled global definition is not active anywhere",
    off.result?.subagents?.length === 0,
    `${off.result?.subagents?.length} active`,
  );
  await call("agents.setEnabled", { id: "log-reader", enabled: true });

  // The shipped builtins have no document, so their switch is app-local state
  // (ADR 0270): it must survive the user-document scan, which is what the
  // registry runs on every list, and the loader must drop the handle from the
  // delegation catalog while still reporting the builtin row.
  const beforeBuiltins = await call("agents.disabledBuiltins");
  const offBuiltin = await call("agents.setBuiltinEnabled", { id: "general", enabled: false });
  const disabledNow = await call("agents.disabledBuiltins");
  check(
    "a builtin handle is switched off without writing a document",
    offBuiltin.result?.id === "general" &&
      offBuiltin.result?.enabled === false &&
      (beforeBuiltins.result?.disabled ?? []).includes("general") === false &&
      (disabledNow.result?.disabled ?? []).includes("general") === true &&
      !existsSync(join(agentsDir, "general.md")),
    JSON.stringify(disabledNow.result?.disabled),
  );
  const fixed = await call("agents.setBuiltinEnabled", { id: "general", enabled: true });
  const restoredBuiltins = await call("agents.disabledBuiltins");
  check(
    "switching it back on clears the stored override",
    fixed.result?.enabled === true &&
      !(restoredBuiltins.result?.disabled ?? []).includes("general"),
    JSON.stringify(restoredBuiltins.result?.disabled),
  );

  const read = await call("agents.read", { id: "log-reader" });
  check(
    "read returns the body for the editor",
    /report the first real failure/.test(read.result?.body ?? ""),
    JSON.stringify((read.result?.body ?? "").slice(0, 40)),
  );
  const inherited = await call("agents.create", {
    name: "Worker",
    description: "Use the parent tool catalog.",
    tools: ["inherit"],
    body: "You are worker.\n",
  });
  const inheritedRecord = inherited.result?.subagent;
  check(
    "agents.create preserves tools: inherit",
    inheritedRecord?.id === "worker" &&
      JSON.stringify(inheritedRecord?.tools) === JSON.stringify(["inherit"]),
    JSON.stringify(inheritedRecord),
  );
  const inheritedDocument = readFileSync(join(agentsDir, "worker.md"), "utf8");
  check(
    "the on-disk document keeps the inherit frontmatter token",
    /^---\n/.test(inheritedDocument) && /tools: inherit\n/.test(inheritedDocument),
    JSON.stringify(inheritedDocument.split("\n").slice(0, 5).join(" | ")),
  );
  const inheritedRead = await call("agents.read", { id: "worker" });
  check(
    "agents.read keeps the inherit token and body",
    JSON.stringify(inheritedRead.result?.subagent?.tools) === JSON.stringify(["inherit"]) &&
      /You are worker/.test(inheritedRead.result?.body ?? ""),
    JSON.stringify(inheritedRead.result?.subagent),
  );
  const activeWithInherited = await call("agents.active", { projectPath: projectA });
  check(
    "tools: inherit remains active",
    activeWithInherited.result?.subagents?.some((entry) => entry.id === "worker"),
    activeWithInherited.result?.subagents?.map((entry) => entry.id).join(", "),
  );

  // The registry allows 64 user documents; the runtime catalog remains capped
  // separately at 16 definitions when it builds the model-facing menu.
  let capError = null;
  for (let i = 0; i < 63; i += 1) {
    const extra = await call("agents.create", {
      name: `filler-${i}`,
      description: "Filler.",
      body: "Body.\n",
    });
    if (extra.error) {
      capError = { at: i, error: extra.error };
      break;
    }
  }
  const full = await call("agents.list");
  check(
    "the global registry caps at 64 documents",
    full.result?.subagents?.length === 64 && capError?.at === 62,
    `${full.result?.subagents?.length} stored, refused on filler ${capError?.at}: ${capError?.error?.message}`,
  );

  for (let i = 0; i < 62; i += 1) await call("agents.remove", { id: `filler-${i}` });
  const trimmed = await call("agents.list");
  check(
    "remove deletes the record and its document",
    trimmed.result?.subagents?.length === 2 && !readdirSync(agentsDir).includes("filler-0.md"),
    readdirSync(agentsDir).join(", "),
  );

  const { loadSubagentDefinitions } = await import(
    join(root, "packages", "agent-runtime", "dist", "index.js")
  );
  const readActive = async (projectPath) => {
    const active = await call("agents.active", { projectPath });
    return active.result.subagents.map((entry) => ({
      id: entry.id,
      document: readFileSync(entry.path, "utf8"),
      filePath: entry.path,
    }));
  };
  const userDocuments = await readActive(projectA);
  const merged = await loadSubagentDefinitions(projectA, { userDocuments });
  const byName = new Map(merged.definitions.map((definition) => [definition.name, definition]));
  // A switched-off builtin leaves the delegation catalog and stays available as
  // a builtin row, which is where Settings keeps its switch (ADR 0270).
  const withDisabledBuiltin = await loadSubagentDefinitions(projectA, {
    userDocuments,
    disabledBuiltins: ["general"],
  });
  check(
    "a switched-off builtin leaves the catalog and keeps its builtin row",
    !withDisabledBuiltin.definitions.some((definition) => definition.name === "general") &&
      withDisabledBuiltin.builtins.some(
        (definition) => definition.name === "general" && definition.source === "builtin",
      ),
    `${withDisabledBuiltin.definitions.length} definitions, ${withDisabledBuiltin.builtins.length} builtins`,
  );
  const builtinNames = ["general"];
  check(
    "the global registry document reaches the loader as a user definition",
    byName.get("log-reader")?.source === "user",
    `source=${byName.get("log-reader")?.source}`,
  );
  check(
    "only the general builtin remains available beside it",
    merged.definitions.filter((definition) => definition.source === "builtin").length ===
      builtinNames.length &&
      builtinNames.every((name) => byName.get(name)?.source === "builtin"),
    [...byName.keys()].join(", "),
  );
  check("fallback pins reach the runtime loader", JSON.stringify(byName.get("log-reader")?.fallbackModels) === JSON.stringify([
    { providerId: "primary", modelId: "first" }, { providerId: "Other Gateway", modelId: "vendor/second" },
  ]));
  const clearedFallback = await call("agents.update", { id: "log-reader", fallbackModels: [] });
  check("an empty fallback list clears the document field", !clearedFallback.result?.subagent?.fallbackModels?.length &&
    !readFileSync(join(agentsDir, "log-reader.md"), "utf8").includes("fallbackModels:"));
  const loadedWorker = byName.get("worker");
  check(
    "the loader preserves inheritTools for the inherit-only document",
    loadedWorker?.source === "user" && loadedWorker.inheritTools === true &&
      JSON.stringify(loadedWorker.tools) === JSON.stringify([]),
    JSON.stringify({ source: loadedWorker?.source, inheritTools: loadedWorker?.inheritTools, tools: loadedWorker?.tools }),
  );
  const builtinGeneral = byName.get("general");
  check(
    "builtin general inherits parent tools and pins no model or thinking level",
    builtinGeneral?.source === "builtin" &&
      builtinGeneral.inheritTools === true &&
      JSON.stringify(builtinGeneral.tools) === JSON.stringify([]) &&
      !builtinGeneral.model &&
      !builtinGeneral.thinkingLevel &&
      !builtinGeneral.fallbackModels?.length,
    JSON.stringify({ source: builtinGeneral?.source, tools: builtinGeneral?.tools, inheritTools: builtinGeneral?.inheritTools, model: builtinGeneral?.model, thinkingLevel: builtinGeneral?.thinkingLevel }),
  );
  check(
    "no builtin nexus is shipped: a delegating nexus is a user definition, not a builtin",
    byName.get("nexus")?.source !== "builtin",
    JSON.stringify({ source: byName.get("nexus")?.source, canDelegate: byName.get("nexus")?.canDelegate }),
  );
  check(
    "the declared tools survive the round trip to the loader",
    JSON.stringify(byName.get("log-reader")?.tools) ===
      JSON.stringify(["Read", "Grep", "Bash"]),
    JSON.stringify(byName.get("log-reader")?.tools),
  );

  await call("agents.create", {
    name: "general",
    description: "My own general.",
    tools: ["Read", "Glob"],
    body: "You are my general.\n",
  });
  const merged2 = await loadSubagentDefinitions(projectB, {
    userDocuments: await readActive(projectB),
  });
  const explorer = merged2.definitions.find((definition) => definition.name === "general");
  check(
    "a global user copy of a builtin outranks the builtin",
    explorer?.source === "user" && explorer?.description === "My own general.",
    `source=${explorer?.source}`,
  );
  check(
    "the loader reports no diagnostics for well-formed documents",
    merged2.diagnostics.length === 0,
    merged2.diagnostics.join(" / "),
  );

  const broken = await loadSubagentDefinitions(null, {
    userDocuments: [{ id: "broken", document: "no frontmatter at all\n" }],
  });
  check(
    "a malformed user document becomes a diagnostic without losing builtins",
    broken.diagnostics.length === 1 &&
      broken.definitions.length === builtinNames.length &&
      builtinNames.every((name) => broken.definitions.some(
        (definition) => definition.name === name && definition.source === "builtin",
      )),
    `${broken.diagnostics.length} diagnostic(s), ${broken.definitions.length} definitions: ${broken.diagnostics[0]}`,
  );
  const legacyDir = mkdtempSync(join(tmpdir(), "pi-subagent-legacy-"));
  writeFileSync(
    join(legacyDir, "legacy-capped.md"),
    [
      "---",
      "name: legacy-capped",
      "description: A document written before the turn limit was removed.",
      "tools: [Read, Glob]",
      "maxTurns: 2",
      "max-turns: 2",
      "---",
      "",
      "Read the file the task names and report what you found.",
      "",
    ].join("\n"),
  );
  const legacy = await loadSubagentDefinitions(null, { overrideDir: legacyDir });
  const legacyDefinition = legacy.definitions.find(
    (definition) => definition.name === "legacy-capped",
  );
  check(
    "a legacy maxTurns frontmatter key is ignored without failing or warning",
    legacyDefinition?.source === "user" &&
      !("maxTurns" in (legacyDefinition ?? {})) &&
      legacy.diagnostics.length === 0,
    `${legacy.diagnostics.length} diagnostic(s): ${legacy.diagnostics.join(" / ") || "none"}`,
  );
  rmSync(legacyDir, { recursive: true, force: true });

  // ReadParentConversation (ADR 0350, E2E-SUBAGENT-child-reads-parent-conversation):
  // the core runtime-direct path. A Task child under a restricted tools list
  // calls the child-only read with no arguments and retrieves the parent's
  // current user message, which exists nowhere else in the child's context;
  // the parent brief never mentions the parent conversation or the marker.
  // Mirrors scripts/e2e-subagent-parent-error.mjs: a real DesktopAgentRuntime
  // against a loopback SSE mock provider only. Requires the built
  // agent-runtime dist. Steer/resume/paging variants stay with the planned
  // scenario in 04-e2e-test-plan.md.
  {
    const { DesktopAgentRuntime } = await import(
      join(root, "packages", "agent-runtime", "dist", "runtime.js")
    );
    const parentMarker = "READPARENT-CURRENT-USER-MARKER-42";
    const parentPrompt = `Project notes review (${parentMarker}): ask explorer for a one-line summary of the project notes and report it back.`;
    const model = readParentConversationModelFixture({ marker: parentMarker });
    const server = createServer(model.handler);
    await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
    const fixtureBaseUrl = `http://127.0.0.1:${server.address().port}/v1`;
    const fixtureProvider = (modelId) => ({
      id: "fixture", name: "Fixture", modelId, baseUrl: fixtureBaseUrl,
      apiKey: "", authKind: "none", apiStyle: "openai-chat", supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    });
    const hostCalls = [];
    let runtime;
    try {
      runtime = new DesktopAgentRuntime({
        sessionId: "readparent-e2e-session",
        mode: "agent",
        provider: fixtureProvider("parent"),
        thinkingLevel: "off",
        projectPath: projectA,
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
        subagents: [{
          name: "explorer",
          description: "Summarize the project notes",
          prompt: "Summarize the project notes you can access in one line.",
          tools: ["Read"],
          source: "user",
          model: { providerId: "fixture", modelId: "worker" },
        }],
        subagentProviders: { "fixture/worker": fixtureProvider("worker") },
        host: {
          onNotification: () => () => {},
          call: async (method, params = {}) => {
            hostCalls.push({ method, params });
            if (method === "project.instructions.resolve") return { entries: [] };
            if (method === "tools.execute") return { ok: true, content: "fixture" };
            return {};
          },
        },
        onEvent: () => {},
      });
      await Promise.race([
        runtime.prompt(parentPrompt),
        new Promise((_, reject) => setTimeout(() => reject(new Error("ReadParentConversation E2E prompt timed out")), 30_000)),
      ]);
    } finally {
      await runtime?.dispose();
      server.closeAllConnections?.();
      await new Promise((resolveClose) => server.close(resolveClose));
    }
    const s = model.state;
    const payload = s.readParentResult;
    const shapeOk = !!payload && payload.formatVersion === 2 && Array.isArray(payload.messages)
      && payload.messages.every((m) => typeof m.role === "string" && typeof m.content === "string")
      && typeof payload.hasMore === "boolean" && "nextOffset" in payload
      && "nextCursor" in payload && payload.truncated === false && payload.contentTruncated === false;
    check("mock provider reached both parent and child models",
      s.requests.some((r) => r.model === "parent") && s.requests.some((r) => r.model === "worker"),
      s.requests.map((r) => r.model).join(" -> "));
    check("parent session does not receive ReadParentConversation",
      !s.parentToolNames.includes("ReadParentConversation"), s.parentToolNames.join(","));
    check("child receives ReadParentConversation under a restricted tools list",
      s.childToolNamesEver.includes("ReadParentConversation"), s.childToolNamesEver.join(","));
    check("parent gave no explicit parent-reading instruction",
      !!s.parentTaskArgs && !JSON.stringify(s.parentTaskArgs).includes(parentMarker)
        && !/parent|conversation|ReadParent/i.test(JSON.stringify(s.parentTaskArgs)),
      JSON.stringify(s.parentTaskArgs));
    check("child calls ReadParentConversation once (scripted by the fixture)",
      s.readParentCalls === 1, `${s.readParentCalls} call(s)`);
    check("marker was not visible to the child before the tool call",
      s.childSawMarkerBeforeTool === false);
    check("tool result is JSON {messages:[{role,content}], hasMore, nextOffset}",
      shapeOk, (s.readParentResultRaw ?? "").slice(0, 200));
    check("tool result carries the actual current user marker",
      !!payload?.messages?.some((m) => m.role === "user" && m.content.includes(parentMarker)),
      JSON.stringify(payload?.messages?.map((m) => m.role)));
    check("child report carries the marker retrieved through the tool",
      (s.childFinalText ?? "").includes(parentMarker), s.childFinalText ?? "");
    check("Task started the child in the background and returned its delegation id",
      !!s.delegationId && !!s.taskResultText, `${s.delegationId ?? "none"}: ${(s.taskResultText ?? "").slice(0, 120)}`);
    check("parent converged through TaskWait on that delegation",
      s.taskWaitCalls === 1, JSON.stringify(s.taskWaitArgs));
    check("actual completion channel (TaskWait result) carries the child report marker",
      (s.taskWaitResultText ?? "").includes(parentMarker), (s.taskWaitResultText ?? "").slice(0, 200));
    check("injected completion message, when present, also carries the marker",
      !s.parentCompletionText || s.parentCompletionText.includes(parentMarker),
      (s.parentCompletionText ?? "").slice(0, 200));
    check("tool did not execute through the host tools.execute boundary",
      !hostCalls.some((c) => c.method === "tools.execute" && c.params?.toolName === "ReadParentConversation"),
      hostCalls.map((c) => c.method).join(","));
    check("mock provider recorded no fixture errors", s.errors.length === 0, s.errors.join(" | "));
  }

  // Auto-resume variant (confirmed bug): delegate A finishes, the parent must
  // auto-wake through the automatic resume prompt (NOT TaskWait), then start
  // child B. B's ReadParentConversation window must contain the true user
  // marker and NO synthetic A-report / resume / heartbeat row. Deterministic
  // loopback model only; this asserts observed protocol traffic and real
  // tool results, not LLM judgment.
  {
    const { DesktopAgentRuntime } = await import(
      join(root, "packages", "agent-runtime", "dist", "runtime.js")
    );
    const userMarker2 = "READPARENT-AUTORESUME-TRUE-USER-MARKER-77";
    const aMarker = "DELEGATE-A-UNIQUE-REPORT-MARKER-88";
    const parentPrompt2 = `Project notes review (${userMarker2}): ask explorer for a one-line summary of the project notes and report it back.`;
    const model2 = autoResumeReadParentModelFixture({ userMarker: userMarker2, delegateAMarker: aMarker });
    const server2 = createServer(model2.handler);
    await new Promise((r) => server2.listen(0, "127.0.0.1", r));
    const baseUrl2 = `http://127.0.0.1:${server2.address().port}/v1`;
    const prov2 = (modelId) => ({
      id: "fixture", name: "Fixture", modelId, baseUrl: baseUrl2,
      apiKey: "", authKind: "none", apiStyle: "openai-chat", supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    });
    const hostCalls2 = [];
    let runtime2;
    try {
      runtime2 = new DesktopAgentRuntime({
        sessionId: "readparent-autoresume-e2e-session",
        mode: "agent",
        provider: prov2("parent"),
        thinkingLevel: "off",
        projectPath: projectA,
        // A completed prior turn whose assistant reply is explicitly settled,
        // so B's window has a settled direct reply to page back to. The
        // parent's later waiting text stays an unpublished candidate of the
        // still-open real user turn and must not appear.
        history: [
          { id: "prior-u", role: "user", content: "Earlier question about the project notes.", createdAt: "2026-08-06T00:00:00.000Z", status: "complete" },
          { id: "prior-a", role: "assistant", content: "PARENT_PRIOR_SETTLED_REPLY earlier summary delivered.", createdAt: "2026-08-06T00:00:01.000Z", status: "complete" },
        ],
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
        subagents: [{
          name: "explorer",
          description: "Summarize the project notes",
          prompt: "Summarize the project notes you can access in one line.",
          tools: ["Read"],
          source: "user",
          model: { providerId: "fixture", modelId: "worker" },
        }],
        subagentProviders: { "fixture/worker": prov2("worker") },
        host: {
          onNotification: () => () => {},
          call: async (method, params = {}) => {
            hostCalls2.push({ method, params });
            if (method === "project.instructions.resolve") return { entries: [] };
            if (method === "tools.execute") return { ok: true, content: "fixture" };
            return {};
          },
        },
        onEvent: () => {},
      });
      await Promise.race([
        runtime2.prompt(parentPrompt2),
        new Promise((_, reject) => setTimeout(() => reject(new Error("auto-resume ReadParentConversation E2E prompt timed out")), 30_000)),
      ]);
    } finally {
      await runtime2?.dispose();
      server2.closeAllConnections?.();
      await new Promise((r) => server2.close(r));
    }
    const s2 = model2.state;
    const bPayloads = s2.bCalls.map((c) => c.payload);
    const bText = s2.bCalls.map((c) => c.raw).join("\n");
    const schemaProps = s2.readParentSchema?.properties ? Object.keys(s2.readParentSchema.properties).sort() : [];
    check("auto-resume: mock provider reached parent and both children",
      s2.requests.some((r) => r.model === "parent") && s2.requests.filter((r) => r.model === "worker").length >= 2,
      s2.requests.map((r) => r.model).join(" -> "));
    check("auto-resume actually happened via automatic resume user message carrying A's report",
      !!s2.autoResume?.asUserMessage && !!s2.autoResume?.carriesAMarker,
      s2.autoResume?.text ?? "none");
    check("auto-resume fired after a plain-text parent turn with no prior TaskWait",
      s2.parentEndedTurnWithoutTaskWait === true && s2.taskWaitCallsBeforeAutoResume === 0,
      `endedWithoutTaskWait=${s2.parentEndedTurnWithoutTaskWait} taskWaitBefore=${s2.taskWaitCallsBeforeAutoResume}`);
    check("auto-resume: A and B briefs carry no markers or parent-reading instruction",
      !!s2.parentTaskArgsA && !!s2.parentTaskArgsB
        && ![s2.parentTaskArgsA, s2.parentTaskArgsB].some((a) => JSON.stringify(a).includes(userMarker2) || JSON.stringify(a).includes(aMarker) || /parent|conversation|ReadParent/i.test(JSON.stringify(a))),
      JSON.stringify([s2.parentTaskArgsA, s2.parentTaskArgsB]));
    check("auto-resume: child A reported its unique marker without calling ReadParentConversation",
      (s2.childAFinalText ?? "").includes(aMarker) && s2.childAReadParentCalls === 0,
      `${s2.childAFinalText ?? ""} aToolResults=${s2.childAReadParentCalls}`);
    check("auto-resume: tool schema has no id/path parameter (query/offset/cursor/limit only)",
      JSON.stringify(schemaProps) === JSON.stringify(["cursor", "limit", "offset", "query"])
        && s2.readParentSchema?.additionalProperties === false
        && !schemaProps.some((k) => /id|path|session/i.test(k)),
      schemaProps.join(",") || "schema not captured");
    check("auto-resume: B saw neither marker before its first tool call",
      s2.bCalls.length >= 4
        && s2.childBSawUserMarkerBeforeTool === false && s2.childBSawAMarkerBeforeTool === false,
      `user=${s2.childBSawUserMarkerBeforeTool} a=${s2.childBSawAMarkerBeforeTool}`);
    check("auto-resume: case-insensitive query (lowercase) returns the true user marker",
      s2.bCalls[0]?.args?.query === userMarker2.toLowerCase()
        && !!bPayloads[0]?.messages?.some((m) => m.role === "user" && m.content.includes(userMarker2)),
      (s2.bCalls[0]?.raw ?? "").slice(0, 200));
    check("auto-resume: limit 51 returns effective limit 50 through the tool loop",
      s2.bCalls[1]?.args?.limit === 51 && bPayloads[1]?.limit === 50,
      (s2.bCalls[1]?.raw ?? "").slice(0, 200));
    const pagedChronological = [
      ...(bPayloads[4]?.messages ?? []),
      ...(bPayloads[3]?.messages ?? []),
      ...(bPayloads[2]?.messages ?? []),
    ];
    const priorReplyIdx = pagedChronological.findIndex(
      (m) => m.content.includes("PARENT_PRIOR_SETTLED_REPLY"),
    );
    const trueUserMarkIdx = pagedChronological.findIndex(
      (m) => m.role === "user" && m.content.includes(userMarker2),
    );
    const waitingMarkIdx = pagedChronological.findIndex(
      (m) => m.content.includes("PARENT_WAITING_FOR_A"),
    );
    check("auto-resume: paging via nextOffset reaches the true user marker, settled prior reply precedes it, unsettled waiting text absent",
      bPayloads[2]?.returned === 1 && bPayloads[3]?.returned === 1 && bPayloads[4]?.returned === 1
        && bPayloads[2]?.hasMore === true && bPayloads[3]?.hasMore === true
        && typeof bPayloads[2]?.nextOffset === "number" && typeof bPayloads[3]?.nextOffset === "number"
        && s2.bCalls[3]?.args?.offset === bPayloads[2].nextOffset
        && s2.bCalls[4]?.args?.offset === bPayloads[3].nextOffset
        && bPayloads[4]?.hasMore === false
        && priorReplyIdx >= 0 && trueUserMarkIdx > priorReplyIdx
        && waitingMarkIdx === -1,
      `priorReply=${priorReplyIdx} userMark=${trueUserMarkIdx} waitingMark=${waitingMarkIdx} contents=${JSON.stringify(pagedChronological.map((m) => m.content.slice(0, 40)))}`);
    check("auto-resume: B window contains NO synthetic A report, resume prompt, or heartbeat text",
      s2.bCalls.length >= 4 && !bText.includes(aMarker)
        && !bText.includes("The following subagents have finished")
        && !bText.includes("Subagent progress update")
        && !bText.includes("DELEGATE_A_REPORT"),
      bText.slice(0, 300));
    check("auto-resume: child B report carries the marker retrieved through the tool",
      s2.bCalls.length >= 4 && (s2.childBFinalText ?? "").includes(userMarker2), s2.childBFinalText ?? "");
    check("auto-resume: parent converged on B through TaskWait (scenario-1 channel reused)",
      s2.taskWaitCalls === 1 && JSON.stringify(s2.taskWaitArgs?.delegationIds) === JSON.stringify([s2.delegationIds[1]])
        && (s2.taskWaitResultText ?? "").includes(userMarker2),
      `${JSON.stringify(s2.taskWaitArgs)} ids=${s2.delegationIds.join(",")}`);
    check("auto-resume: parent session does not receive ReadParentConversation",
      !s2.parentToolNames.includes("ReadParentConversation") && s2.childToolNamesEver.includes("ReadParentConversation"),
      `parent=${s2.parentToolNames.join(",")} child=${s2.childToolNamesEver.join(",")}`);
    check("auto-resume: tool did not execute through the host tools.execute boundary",
      hostCalls2.length > 0
        && !hostCalls2.some((c) => c.method === "tools.execute" && c.params?.toolName === "ReadParentConversation"),
      hostCalls2.map((c) => c.method).join(","));
    check("auto-resume: mock provider recorded no fixture errors", s2.errors.length === 0, s2.errors.join(" | "));
  }

  // Oversized-message continuation (ADR 0351): the parent's current user
  // message alone exceeds the 128 KiB UTF-8 payload budget and carries the
  // marker in its tail. The restricted child must follow nextCursor across
  // fragment pages (same query, no offset) and reassemble the marker
  // verbatim. Deterministic loopback model only; real runtime + tool.
  {
    const { DesktopAgentRuntime } = await import(
      join(root, "packages", "agent-runtime", "dist", "runtime.js")
    );
    const tailMarker = "READPARENT-OVERSIZED-TAIL-MARKER-99";
    const hugeBody = `Project notes review: ${"n".repeat(300_000)} ${tailMarker} ask explorer for a one-line summary.`;
    const model3 = oversizedContinuationModelFixture({ marker: tailMarker });
    const server3 = createServer(model3.handler);
    await new Promise((r) => server3.listen(0, "127.0.0.1", r));
    const baseUrl3 = `http://127.0.0.1:${server3.address().port}/v1`;
    const prov3 = (modelId) => ({
      id: "fixture", name: "Fixture", modelId, baseUrl: baseUrl3,
      apiKey: "", authKind: "none", apiStyle: "openai-chat", supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    });
    const hostCalls3 = [];
    let runtime3;
    try {
      runtime3 = new DesktopAgentRuntime({
        sessionId: "readparent-oversized-e2e-session",
        mode: "agent",
        provider: prov3("parent"),
        thinkingLevel: "off",
        projectPath: projectA,
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
        subagents: [{
          name: "explorer",
          description: "Summarize the project notes",
          prompt: "Summarize the project notes you can access in one line.",
          tools: ["Read"],
          source: "user",
          model: { providerId: "fixture", modelId: "worker" },
        }],
        subagentProviders: { "fixture/worker": prov3("worker") },
        host: {
          onNotification: () => () => {},
          call: async (method, params = {}) => {
            hostCalls3.push({ method, params });
            if (method === "project.instructions.resolve") return { entries: [] };
            if (method === "tools.execute") return { ok: true, content: "fixture" };
            return {};
          },
        },
        onEvent: () => {},
      });
      await Promise.race([
        runtime3.prompt(hugeBody),
        new Promise((_, reject) => setTimeout(() => reject(new Error("oversized ReadParentConversation E2E prompt timed out")), 60_000)),
      ]);
    } finally {
      await runtime3?.dispose();
      server3.closeAllConnections?.();
      await new Promise((r) => server3.close(r));
    }
    const s3 = model3.state;
    const pages = s3.fragmentPages;
    const calls = s3.readParentCalls;
    const byteCap = 128 * 1024;
    const allWithinCap = calls.every((c) => Buffer.byteLength(c.raw, "utf8") <= byteCap);
    const fragmentsOk = pages.every((pg) => pg.formatVersion === 2 && pg.messages.length === 1
      && pg.messages[0].fragment
      && pg.messages[0].fragment.end - pg.messages[0].fragment.start === pg.messages[0].content.length
      && pg.truncated === false && pg.contentTruncated === false
      && !pg.messages[0].content.includes("[truncated]"));
    const cursorWalkOk = calls.length >= 2
      && calls[0].args.query === tailMarker.toLowerCase() && !("cursor" in calls[0].args) && !("offset" in calls[0].args)
      && calls.slice(1).every((c, i) => c.args.query === tailMarker.toLowerCase()
        && c.args.cursor === pages[i].nextCursor && typeof c.args.cursor === "string"
        && !("offset" in c.args));
    const midPagesOffsetNull = pages.slice(0, -1).every((pg) => pg.nextOffset === null && pg.hasMore === true && typeof pg.nextCursor === "string");
    const reassembled = pages.flatMap((pg) => pg.messages ?? []).map((m) => m.content).join("");
    check("oversized: child followed nextCursor across fragment pages (same query, no offset)",
      cursorWalkOk && s3.childSawMarkerBeforeTool === false,
      `calls=${calls.length} args=${JSON.stringify(calls.map((c) => Object.keys(c.args)))}`);
    check("oversized: every page is formatVersion 2, single-fragment, within the 128 KiB UTF-8 cap",
      pages.length >= 2 && fragmentsOk && allWithinCap,
      `pages=${pages.length} bytes=${calls.map((c) => Buffer.byteLength(c.raw, "utf8")).join(",")}`);
    check("oversized: mid-message pages keep nextOffset null with nextCursor set; final page ends clean",
      midPagesOffsetNull && pages[pages.length - 1].hasMore === false
        && pages[pages.length - 1].nextCursor === null && pages[pages.length - 1].nextOffset === null,
      JSON.stringify(pages.map((pg) => [pg.hasMore, pg.nextOffset, pg.nextCursor === null])));
    check("oversized: fragments reassemble to the tail marker verbatim with no truncation marker",
      reassembled.includes(tailMarker) && !reassembled.includes("[truncated]")
        && (s3.childFinalText ?? "").includes(tailMarker),
      `joinedLen=${reassembled.length} final=${s3.childFinalText ?? "none"}`);
    check("oversized: parent converged through TaskWait and tool never crossed host tools.execute",
      s3.taskWaitCalls === 1 && (s3.taskWaitResultText ?? "").includes(tailMarker)
        && !hostCalls3.some((c) => c.method === "tools.execute" && c.params?.toolName === "ReadParentConversation"),
      `taskWait=${s3.taskWaitCalls}`);
    check("oversized: mock provider recorded no fixture errors", s3.errors.length === 0, s3.errors.join(" | "));
  }

  // Multi-keyword continuation: the parent's oversized user message carries
  // two keywords. The restricted child requests a batch first, then
  // continues fragments with the same canonical set reordered/recased/
  // duplicated. The doubly-matching long message must reassemble exactly
  // once, byte for byte. Deterministic loopback model only; real runtime.
  {
    const { DesktopAgentRuntime } = await import(
      join(root, "packages", "agent-runtime", "dist", "runtime.js")
    );
    const multiMarker = "READPARENT-MULTI-TAIL-MARKER-55";
    const multiTerm = "MULTITERM";
    const multiBody = `Project notes review ${multiTerm}: ${"n".repeat(300_000)} ${multiMarker} ask explorer for a one-line summary.`;
    const firstBatch = [multiMarker.toLowerCase(), multiTerm.toLowerCase()];
    const followupBatch = [multiTerm, multiMarker.toLowerCase(), multiTerm.toLowerCase()];
    const model4 = multiKeywordContinuationModelFixture({
      marker: multiMarker,
      queries: firstBatch,
      followupQueries: followupBatch,
    });
    const server4 = createServer(model4.handler);
    await new Promise((r) => server4.listen(0, "127.0.0.1", r));
    const baseUrl4 = `http://127.0.0.1:${server4.address().port}/v1`;
    const prov4 = (modelId) => ({
      id: "fixture", name: "Fixture", modelId, baseUrl: baseUrl4,
      apiKey: "", authKind: "none", apiStyle: "openai-chat", supportsReasoning: false,
      supportedThinkingLevels: ["off"],
    });
    const hostCalls4 = [];
    let runtime4;
    try {
      runtime4 = new DesktopAgentRuntime({
        sessionId: "readparent-multi-e2e-session",
        mode: "agent",
        provider: prov4("parent"),
        thinkingLevel: "off",
        projectPath: projectA,
        commandShell: { id: "bash", label: "Bash", dialect: "posix", available: true, isDefault: true },
        subagents: [{
          name: "explorer",
          description: "Summarize the project notes",
          prompt: "Summarize the project notes you can access in one line.",
          tools: ["Read"],
          source: "user",
          model: { providerId: "fixture", modelId: "worker" },
        }],
        subagentProviders: { "fixture/worker": prov4("worker") },
        host: {
          onNotification: () => () => {},
          call: async (method, params = {}) => {
            hostCalls4.push({ method, params });
            if (method === "project.instructions.resolve") return { entries: [] };
            if (method === "tools.execute") return { ok: true, content: "fixture" };
            return {};
          },
        },
        onEvent: () => {},
      });
      await Promise.race([
        runtime4.prompt(multiBody),
        new Promise((_, reject) => setTimeout(() => reject(new Error("multi-keyword ReadParentConversation E2E prompt timed out")), 60_000)),
      ]);
    } finally {
      await runtime4?.dispose();
      server4.closeAllConnections?.();
      await new Promise((r) => server4.close(r));
    }
    const s4 = model4.state;
    const pages4 = s4.fragmentPages;
    const calls4 = s4.readParentCalls;
    const reassembled4 = pages4.flatMap((pg) => pg.messages ?? []).map((m) => m.content).join("");
    const batchWalkOk = calls4.length >= 2
      && JSON.stringify(calls4[0].args.query) === JSON.stringify(firstBatch)
      && !("cursor" in calls4[0].args) && !("offset" in calls4[0].args)
      && calls4.slice(1).every((c, i) => JSON.stringify(c.args.query) === JSON.stringify(followupBatch)
        && c.args.cursor === pages4[i].nextCursor && typeof c.args.cursor === "string"
        && !("offset" in c.args));
    check("multi-keyword: child requested a batch, then continued with the reordered/recased/deduplicated set",
      batchWalkOk && s4.childSawMarkerBeforeTool === false,
      `calls=${calls4.length} args=${JSON.stringify(calls4.map((c) => c.args.query))}`);
    check("multi-keyword: doubly-matching long message reassembles byte-for-byte, exactly once",
      pages4.length >= 2 && reassembled4 === multiBody
        && reassembled4.split(multiMarker).length - 1 === 1
        && reassembled4.includes(multiTerm)
        && !reassembled4.includes("[truncated]"),
      `pages=${pages4.length} joinedLen=${reassembled4.length} markers=${reassembled4.split(multiMarker).length - 1}`);
    check("multi-keyword: child report carries the tail marker and parent converged through TaskWait",
      (s4.childFinalText ?? "").includes(multiMarker)
        && s4.taskWaitCalls === 1 && (s4.taskWaitResultText ?? "").includes(multiMarker)
        && !hostCalls4.some((c) => c.method === "tools.execute" && c.params?.toolName === "ReadParentConversation"),
      `taskWait=${s4.taskWaitCalls}`);
    check("multi-keyword: mock provider recorded no fixture errors", s4.errors.length === 0, s4.errors.join(" | "));
  }
} catch (error) {
  check("the run completed", false, String(error));
} finally {
  host.stdin.end();
  host.kill();
  for (const dir of [dataDir, homeDir, projectA, projectB]) {
    rmSync(dir, { recursive: true, force: true });
  }
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  if (previousUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = previousUserProfile;
}

const failed = results.filter((result) => !result.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
process.exit(failed.length ? 1 : 0);
