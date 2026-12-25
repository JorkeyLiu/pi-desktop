/**
 * The canonical subagent index against a full rebuild at every step of one
 * session's live transcript: streamed text, delegation rows, a replaced
 * middle row, a full history load and a session switch.
 *
 * Every step goes through the real source registration entries, so the
 * canonical `subagentTranscriptIndex` sees the same registered arrays the
 * store hands it. Index identity is the observable "no rebuild happened"
 * signal: reuse across two arrays can only come from the canonical snapshot
 * store judging the registered diff inert. All public answers must equal an
 * independent full rebuild (the canonical API over an unregistered copy).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const AT = "2026-10-13T00:00:00.000Z";

function message(id, role, content, extra = {}) {
  return { id, role, content, createdAt: AT, ...extra };
}
function user(id, content = "go") {
  return message(id, "user", content);
}
function assistant(id, content, extra = {}) {
  return message(id, "assistant", content, extra);
}
function task(
  id,
  callId,
  { delegationId, status = "running", agent = "explorer", description, resume } = {},
) {
  return message(id, "tool", "", {
    toolName: "Task",
    toolCallId: callId,
    toolStatus: delegationId ? "success" : "running",
    toolArgs: {
      agent,
      task: "long brief that must never be a title",
      ...(description ? { description } : {}),
      ...(resume ? { resume } : {}),
    },
    ...(delegationId
      ? {
          toolResult: {
            details: {
              delegationId,
              agent,
              status,
              startedAt: 1_000,
              ...(status !== "running" ? { completedAt: 6_000 } : {}),
            },
          },
        }
      : {}),
  });
}
function lifecycle(id, entries, stopped = false) {
  return message(id, "tool", "", {
    toolName: "TaskWait",
    toolCallId: `lifecycle-${id}`,
    toolStatus: "success",
    toolArgs: {},
    toolResult: {
      details: stopped ? { stopped: entries } : { delegations: entries },
    },
  });
}

function indexFacts(index, messages) {
  const identities = new Set(["", "unknown"]);
  for (const row of messages) {
    if (row.toolCallId) identities.add(row.toolCallId);
    const id = row.toolResult?.details?.delegationId;
    if (typeof id === "string") identities.add(id);
  }
  const byId = {};
  for (const id of [...identities].sort()) {
    byId[id] = {
      chain: [...index.chainCallIds(id)].sort(),
      latestCall: index.latestCallId(id),
      latestDelegation: index.latestDelegationId(id),
      title: index.title(id),
      metrics: index.metrics(id),
    };
  }
  const entries = (map) => [...map.entries()].sort(([a], [b]) => a.localeCompare(b));
  const byDelegation = (map) =>
    [...map.entries()]
      .map(([id, rows]) => [id, rows.map((row) => row.id)])
      .sort(([a], [b]) => a.localeCompare(b));
  return {
    byId,
    titles: entries(index.titles),
    agents: entries(index.agents),
    chainKeys: entries(index.chainKeys),
    metricsByCallId: entries(index.metricsByCallId),
    userOriginMessages: index.userOriginMessages.map((row) => row.id),
    lifecycleRows: index.lifecycleRows.map((row) => row.id),
    taskRowsByDelegationId: byDelegation(index.taskRowsByDelegationId),
  };
}

test("the canonical dock index matches a full rebuild across a live session", async () => {
  const server = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  try {
    const updates = await server.ssrLoadModule("/src/lib/session-transcript-updates.ts");
    const { subagentTranscriptIndex } = await server.ssrLoadModule(
      "/src/lib/subagent-index.ts",
    );
    const { collectDockSubagents } = await server.ssrLoadModule(
      "/src/features/chat/composer/subagent-dock-model.ts",
    );
    const { getTranscriptProjection } = await server.ssrLoadModule(
      "/src/lib/transcript-projection.ts",
    );

    // Register each raw step through the real source entries, exactly as
    // the store-driven paths do: replacements by position, appends when the
    // prefix is untouched, a rewrite for anything else (removal, a wholly
    // different row set).
    let previous = undefined;
    const registerStep = (messages) => {
      if (!previous) {
        updates.getSessionMessageSnapshot(messages);
        previous = messages;
        return messages;
      }
      let registered;
      if (messages.length === previous.length) {
        const indices = messages
          .map((row, i) => (row !== previous[i] ? i : -1))
          .filter((i) => i >= 0);
        registered = indices.length
          ? updates.registerSessionMessageReplacements(previous, messages, indices)
          : previous;
      } else if (
        messages.length === previous.length + 1 &&
        previous.every((row, i) => row === messages[i])
      ) {
        registered = updates.registerSessionMessageAppend(previous, messages);
      } else {
        registered = updates.registerSessionMessageRewrite(previous, messages);
      }
      previous = registered;
      return registered;
    };

    let heldIndex;
    const commit = (rawMessages, { reuse } = {}) => {
      const messages = registerStep(rawMessages);
      const index = subagentTranscriptIndex(messages);
      const full = subagentTranscriptIndex(messages.slice());
      assert.deepEqual(
        indexFacts(index, messages),
        indexFacts(full, messages),
        "canonical index must answer exactly as a full rebuild",
      );
      const projection = getTranscriptProjection(messages);
      const args = {
        messages,
        history: projection.history,
        tail: projection.entries.at(-1),
        running: true,
      };
      assert.deepEqual(
        collectDockSubagents({ ...args, index }),
        collectDockSubagents(args),
        "dock rows and order must be independent of who built the index",
      );
      if (reuse === true) {
        assert.equal(index, heldIndex, "an inert change must reuse the canonical index");
      } else if (reuse === false) {
        assert.notEqual(index, heldIndex, "a delegation change must rebuild");
      }
      heldIndex = index;
      return index;
    };

    let messages = [user("u1"), assistant("a1", "Delegating.")];
    commit(messages);

    // Streamed text replaces the tail row object; no delegation row changes.
    for (let delta = 1; delta <= 4; delta += 1) {
      const tail = { ...messages.at(-1), content: `Delegating.${".".repeat(delta)}` };
      messages = [...messages.slice(0, -1), tail];
      commit(messages, { reuse: true });
    }

    // The Task handle lands, then the child reports its own usage.
    messages = [...messages, task("t1", "call-1", {
      delegationId: "d1",
      description: "Review auth flow",
      metrics: { turns: 2, contextTokens: 9_800 },
    })];
    commit(messages, { reuse: false });
    messages = [...messages, assistant("c1", "Working.", {
      parentToolCallId: "call-1",
      usage: { inputTokens: 7_400 },
    })];
    commit(messages, { reuse: false });

    // New plain text is inert: appended and then streamed in place.
    messages = [...messages, assistant("a2", "Waiting.")];
    commit(messages, { reuse: true });
    for (let delta = 1; delta <= 3; delta += 1) {
      messages = [...messages.slice(0, -1), {
        ...messages.at(-1),
        content: `Waiting.${".".repeat(delta)}`,
      }];
      commit(messages, { reuse: true });
    }

    // The child settles, a later Task resumes the chain.
    messages = [...messages, lifecycle("w1", [
      { delegationId: "d1", status: "completed" },
    ])];
    commit(messages, { reuse: false });
    messages = [...messages, assistant("a3", "Continuing.")];
    commit(messages, { reuse: true });
    messages = [...messages, task("t2", "call-2", {
      delegationId: "d2",
      description: "Continue the review",
      resume: "d1",
    })];
    commit(messages, { reuse: false });

    // A replaced middle row whose text alone changed is provably inert
    // under the registered diff — the canonical index reuses, and still
    // answers exactly as a full rebuild.
    const replaced = messages.map((row, index) =>
      index === 1 ? { ...row, content: "Delegating (revised)." } : row);
    commit(replaced, { reuse: true });

    // An unrelated row disappearing is an unproven rewrite: full rebuild.
    commit(replaced.filter((_, index) => index !== 2), { reuse: false });

    // A session switch hands over entirely different rows; a shallow-copy
    // reload of them carries identical facts row-for-row, so the canonical
    // source diff proves it inert and reuses — answers stay exact either way.
    const switched = [
      user("ub1", "new session"),
      assistant("ab1", "New work."),
      task("tb1", "callb-1", { delegationId: "db1", description: "Other work" }),
    ];
    commit(switched, { reuse: false });
    const reloaded = switched.map((row) => ({ ...row }));
    commit(reloaded, { reuse: true });
  } finally {
    await server.close();
  }
});
