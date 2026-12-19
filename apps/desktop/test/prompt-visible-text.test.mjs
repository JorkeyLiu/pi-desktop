/**
 * The stored prompt text must reach the sidecar beside the model text.
 *
 * Electron main persists the user's `promptContent` but sends the model an
 * expanded `modelContent` (a trailing `@path` fallback for a non-inlined
 * file attachment, a restored auto-paste, …). Before this forwarding the
 * runtime only ever saw the expansion, so a reader of the visible
 * conversation saw fallback paths the user never typed. The prompt handler
 * now sends the stored text as `visibleText` — only when it differs from
 * the model text, and unaltered when it is the empty string — while the
 * model text and the persisted row keep their existing values.
 *
 * These tests drive the real `registerAgentIpc` handler with a fake Host
 * and a capturing fake sidecar, so the assertion is the production wire
 * payload, not a helper's opinion of it.
 */
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));
const { registerAgentIpc } = await import("../electron/main/ipc/agent-ipc.ts");
const { announcementAllocator } = await import("../electron/main/runtime/announcement-order.ts");
const { IPC, tagMessageAnnounceOrder } = await import("@pi-desktop/shared");

const SESSION_ID = "session-1";
const USER_ID = "9d0b6f0e-2f3a-4a1b-9c5d-0f4e2a7b6c31";

/** Mirrors the production sidecar entry: attach, stamp when asked, persist. */
async function announceAndEmit(envelope, options) {
  let announced = announcementAllocator.attach(envelope);
  if (options?.stampEventMessage && announced.event?.message) {
    announced = {
      ...announced,
      event: {
        ...announced.event,
        message: tagMessageAnnounceOrder(announced.event.message, announced),
      },
    };
  }
  await options?.persist?.(announced);
  options?.afterEmit?.(announced);
  return announced;
}

async function harness(t, { collaborationMessage } = {}) {
  // Canonicalized so the project-relative fallback path is `@notes.txt`,
  // not the tmpdir symlink's absolute spelling.
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-visible-text-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dataDir = join(root, "data");
  const projectPath = join(root, "project");
  await mkdir(projectPath, { recursive: true });
  const notesPath = join(projectPath, "notes.txt");
  await writeFile(notesPath, "notes body\n");

  const appended = [];
  const sidecarCalls = [];
  const finishTurns = [];
  const host = {
    async call(method, params) {
      if (method === "settings.get") return {};
      if (method === "session.get") {
        return { session: { id: SESSION_ID, projectPath, messages: [] } };
      }
      if (method === "session.beginTurn") return { turnId: "turn-1" };
      if (method === "session.appendMessage") {
        appended.push(params.message);
        return {};
      }
      if (method === "session.collaboration.message") return { message: collaborationMessage };
      return {};
    },
  };

  const handlers = new Map();
  registerAgentIpc({
    registrar: { handle: (channel, handler) => handlers.set(channel, handler) },
    getHost: () => host,
    getSidecar: () => ({
      setProjectInstructionRoot() {},
      clearProjectInstructionRoot() {},
      clearVendorAuthBindings() {},
      async call(method, params) {
        sidecarCalls.push({ method, params });
        return { accepted: true, turnId: "turn-1" };
      },
    }),
    getAgentHostBridge: () => null,
    logger: { app() {} },
    agentExtensions: {},
    cancelSessionTools() {},
    persistenceOutbox: {
      waitForSession: async () => ({ remaining: 0, paused: false, failed: 0 }),
    },
    dataDir,
    activeTurns: new Map(),
    activeTurnUsages: new Map(),
    resolveAgentRuntimeLaunch: async () => ({
      workspaceRoot: null,
      projectPath,
      providerId: "test",
      modelId: "test-model",
      sidecarParams: { sessionId: SESSION_ID },
    }),
    acquireSessionOperation: async () => () => {},
    finishTurn: async (...args) => {
      finishTurns.push(args);
    },
    lockAbortReason() {},
    announceAndEmit,
    setNotificationViewingSessionId() {},
    optionalWorkspaceRoot: async () => null,
    composerCommandService: { buildComposerCommands: async () => [] },
    loadComposerTemplatesCached: async () => [],
    resolveNativeAgentPrompt: async () => ({ agentId: "default", primaryAgentPrompt: undefined }),
  });

  const prompt = (request) => handlers.get(IPC.invoke.agentPrompt)(request);
  return { prompt, appended, sidecarCalls, finishTurns, notesPath };
}

const fileAttachment = (notesPath) => [{ path: notesPath, name: "notes.txt", kind: "file" }];

test("a file fallback path expands only the model text; the stored prompt rides as visibleText", async (t) => {
  const { prompt, appended, sidecarCalls, finishTurns, notesPath } = await harness(t);

  const result = await prompt({
    sessionId: SESSION_ID,
    content: "read this",
    messageId: USER_ID,
    attachments: fileAttachment(notesPath),
  });

  assert.equal(result.accepted, true);
  assert.deepEqual(finishTurns, []);
  assert.equal(sidecarCalls.length, 1);
  const params = sidecarCalls[0].params;
  assert.equal(params.content, "read this\n@notes.txt");
  assert.equal(params.visibleText, "read this");
  // Persistence is unchanged: the durable row holds the stored prompt.
  assert.equal(appended.length, 1);
  assert.equal(appended[0].content, "read this");
});

test("an empty stored prompt is forwarded as an empty visibleText, not dropped", async (t) => {
  const { prompt, appended, sidecarCalls, notesPath } = await harness(t);

  await prompt({
    sessionId: SESSION_ID,
    content: "",
    messageId: USER_ID,
    attachments: fileAttachment(notesPath),
  });

  const params = sidecarCalls[0].params;
  assert.equal(params.content, "@notes.txt");
  assert.equal(Object.hasOwn(params, "visibleText"), true);
  assert.equal(params.visibleText, "");
  assert.equal(appended[0].content, "");
});

test("a prompt whose stored and model text agree sends no visibleText", async (t) => {
  const { prompt, appended, sidecarCalls } = await harness(t);

  await prompt({
    sessionId: SESSION_ID,
    content: "hello world",
    messageId: USER_ID,
  });

  const params = sidecarCalls[0].params;
  assert.equal(params.content, "hello world");
  assert.equal(Object.hasOwn(params, "visibleText"), false);
  assert.equal(appended[0].content, "hello world");
});

test("a session-message prompt forwards its ledger text when the model text differs", async (t) => {
  const collaborationMessage = {
    id: "delivery-1",
    pluginId: "demo.sessions",
    sourceSessionId: "sender",
    sourceTitle: "Coordinator",
    targetSessionId: SESSION_ID,
    targetTitle: "Worker",
    kind: "task",
    content: "ledger words\n",
    status: "queued",
    notifyOnCompletion: true,
    createdAt: "2026-09-13T00:00:00.000Z",
    updatedAt: "2026-09-13T00:00:00.000Z",
  };
  const { prompt, appended, sidecarCalls } = await harness(t, { collaborationMessage });

  await prompt({
    sessionId: SESSION_ID,
    content: "caller text is never used",
    sessionMessageId: collaborationMessage.id,
  });

  const params = sidecarCalls[0].params;
  // The model copy is the trimmed ledger text; the stored row keeps the
  // ledger text verbatim, and that verbatim text is the visible text.
  assert.equal(params.content, "ledger words");
  assert.equal(params.visibleText, "ledger words\n");
  assert.deepEqual(params.sessionMessage, {
    messageId: "delivery-1",
    sourceSessionId: "sender",
    sourceTitle: "Coordinator",
    targetSessionId: SESSION_ID,
    kind: "task",
  });
  assert.equal(appended[0].content, "ledger words\n");
});
