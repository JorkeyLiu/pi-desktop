/**
 * The regenerate branch archive needs the turn's own final row on disk before it
 * stamps the branch. That barrier is this session's queue, not the whole
 * application outbox: a conversation queued behind this one — here a neighbour
 * whose append the host keeps refusing — must not decide whether this branch can
 * be saved at all.
 */
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { register } from "node:module";
import test from "node:test";

register(new URL("./helpers/ts-import-hooks.mjs", import.meta.url));

const { createEventPersistence } = await import("../electron/main/runtime/event-persistence.ts");
const { PersistenceOutbox } = await import("../electron/main/persistence-outbox.ts");

const SESSION = "fenced-session";
const OTHER = "busy-neighbour";
const STAMP = new Date(0).toISOString();

test("an unrelated session's stuck append does not block the regenerate archive", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "pi-agent-end-fence-"));
  const appendStarted = Promise.withResolvers();
  const releaseAppend = Promise.withResolvers();
  const archived = [];
  const warnings = [];
  const host = {
    isAvailable: () => true,
    async call(method, params) {
      if (method === "session.appendMessage") {
        if (params.sessionId === SESSION) {
          appendStarted.resolve();
          await releaseAppend.promise;
          return {};
        }
        // Transient host trouble for the neighbour: the outbox keeps its row
        // queued behind this session's append instead of losing it.
        throw new Error("host is busy");
      }
      if (method === "session.saveActiveRevision") {
        archived.push(params.sessionId);
        return { saved: null };
      }
      throw new Error(`unexpected host call ${method}`);
    },
  };
  const outboxWarnings = [];
  const outbox = new PersistenceOutbox(dataDir, (level, event) => {
    if (level === "warn" || level === "error") outboxWarnings.push(event);
  });
  t.after(() => outbox.dispose());
  const persistence = createEventPersistence({
    runtimeState: { host },
    steeringReplies: new Set(),
    activeTurns: new Map([[SESSION, "turn-1"]]),
    activeToolCalls: new Map(),
    activeToolCallKey: (sessionId, toolCallId) => `${sessionId}:${toolCallId}`,
    inflightCheckpointer: {
      observe() {},
      flush: async () => {},
      settleIf() {},
      dispose() {},
    },
    persistenceOutbox: outbox,
    addActiveTurnUsage() {},
    logger: {
      app: (_area, level, event, data) => {
        if (level === "warn" || level === "error") warnings.push({ event, data });
      },
    },
    finishTurn: async () => {},
    isStaleTerminalEvent: () => false,
    emitAgentEvent: () => undefined,
  });

  // The turn's final answer is queued and held in flight; the neighbour's row
  // is queued behind it and cannot be written right now.
  void outbox.enqueue(
    {
      key: `message:${SESSION}:answer`,
      sessionId: SESSION,
      message: { id: "answer", role: "assistant", content: "done", createdAt: STAMP },
    },
    () => host,
  );
  await appendStarted.promise;
  void outbox.enqueue(
    {
      key: `message:${OTHER}:row`,
      sessionId: OTHER,
      message: { id: "other-row", role: "assistant", content: "queued", createdAt: STAMP },
    },
    () => host,
  );

  persistence.persistAgentEvent({
    sessionId: SESSION,
    turnId: "turn-1",
    ts: 1,
    event: { type: "agent_end", messageIds: ["answer"] },
  });
  releaseAppend.resolve();
  await persistence.flush();

  assert.deepEqual(
    archived,
    [SESSION],
    "the archive waited for its own session and ignored the neighbour",
  );
  assert.ok(
    warnings.every((warning) => warning.event !== "skipped regenerate branch archive"),
    "this session's fence was satisfied, so nothing skipped the archive",
  );
  // The neighbour's row keeps its retryable state on its own schedule instead
  // of being lost: it is still queued, and its failure was reported once.
  assert.equal(outbox.size(), 1, "the neighbour's row is still queued, not dropped");
  // The pass the fence ended leaves the neighbour at the head, so the drain the
  // outbox owns attempts it next and reports the pause instead of hiding it.
  await outbox.flush(() => host);
  assert.ok(
    outboxWarnings.includes("session persistence flush paused"),
    "the neighbour's transient failure is still reported",
  );
});
