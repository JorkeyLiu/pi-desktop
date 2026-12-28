/**
 * Recorded agent identity and provider chain evidence.
 *
 * One fallback rule everywhere: a concrete executed name (child rows, or the
 * run they folded into), then projected child-run facts, then the name the
 * `Task` result recorded (`details.agent`), then — only then — the requested
 * `args.agent` id. The index's chain map, the card, the steer badge and the
 * providers must all read that rule; the recorded requested id is never
 * preferred over a name the run itself left behind, and no surface queries
 * the current agent directory to rename recorded history.
 *
 * The title/chain providers must also resolve over evidence equivalent to
 * the full canonical index: a handleless error resume that still produced
 * child rows is an executed segment in the full index, so the providers'
 * maps must carry its title/agent/chain key too, while a rejected resume
 * (no handle, no child rows) extends nothing on either path.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs, flattenCatalog } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { register } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = fileURLToPath(new URL(".", import.meta.url));
register(pathToFileURL(join(here, "helpers/ts-import-hooks.mjs")));

const root = fileURLToPath(new URL("..", import.meta.url));
const AT = "2026-10-18T00:00:00.000Z";

const { subagentTranscriptIndex } = await import(
  "../src/lib/subagent-index.ts"
);
const { subagentTaskAgents } = await import("../src/lib/subagent-title.ts");
const { delegateAgentName } = await import(
  "../src/features/chat/transcript/model.ts"
);

function taskCall(
  id,
  callId,
  {
    description,
    resume,
    delegationId,
    agent = "worker-id",
    resultAgent,
    status = "completed",
    toolStatus,
    childRunFacts,
  } = {},
) {
  return {
    id,
    role: "tool",
    content: "",
    createdAt: AT,
    toolName: "Task",
    toolCallId: callId,
    toolStatus:
      toolStatus ?? (status === "running" ? "running" : "success"),
    toolArgs: {
      agent,
      task: "Do the whole job and report back.",
      ...(description === undefined ? {} : { description }),
      ...(resume === undefined ? {} : { resume }),
    },
    ...(childRunFacts ? { childRunFacts } : {}),
    toolResult: {
      details: {
        ...(delegationId ? { delegationId } : {}),
        ...(resultAgent === undefined ? {} : { agent: resultAgent }),
        status,
        startedAt: Date.parse(AT),
      },
    },
  };
}

function childRow(id, parentCallId, agentName) {
  return {
    id,
    role: "assistant",
    content: "working",
    createdAt: AT,
    parentToolCallId: parentCallId,
    ...(agentName ? { agentName } : {}),
  };
}

test("index agents prefer executed, facts and result names over the requested id", () => {
  // Requested id only: the recorded history carries nothing better.
  const requestedOnly = [
    taskCall("t1", "call-1", { delegationId: "d1", agent: "worker-id" }),
  ];
  assert.equal(subagentTranscriptIndex(requestedOnly).agents.get("d1"), "worker-id");
  assert.equal(subagentTaskAgents(requestedOnly).get("d1"), "worker-id");

  // The result recorded a display name distinct from the requested id.
  const resultNamed = [
    taskCall("t2", "call-2", {
      delegationId: "d2",
      agent: "worker-id",
      resultAgent: "Result Display",
    }),
  ];
  assert.equal(subagentTranscriptIndex(resultNamed).agents.get("d2"), "Result Display");

  // A child row executed under a concrete name beats the result name.
  const executed = [
    taskCall("t3", "call-3", {
      delegationId: "d3",
      agent: "worker-id",
      resultAgent: "Result Display",
    }),
    childRow("c3", "call-3", "Executed Display"),
  ];
  assert.equal(subagentTranscriptIndex(executed).agents.get("d3"), "Executed Display");

  // On a projected read the child rows are omitted and their facts ride on
  // the retained `Task` row: the facts name beats result and requested.
  const projected = [
    taskCall("t4", "call-4", {
      delegationId: "d4",
      agent: "worker-id",
      resultAgent: "Result Display",
      childRunFacts: {
        firstAgentName: "Facts Display",
        hasRunFacts: true,
        hasAnswer: true,
      },
    }),
  ];
  assert.equal(subagentTranscriptIndex(projected).agents.get("d4"), "Facts Display");
});

test("the card selector applies the same single fallback rule", () => {
  const row = taskCall("t1", "call-1", {
    delegationId: "d1",
    agent: "worker-id",
    resultAgent: "Result Display",
    childRunFacts: {
      firstAgentName: "Facts Display",
      hasRunFacts: true,
      hasAnswer: false,
    },
  });
  // The run the child rows folded into names the card first.
  assert.equal(
    delegateAgentName(row, { agentName: "Executed Display" }),
    "Executed Display",
  );
  const { childRunFacts: _drop, ...projectedRow } = row;
  assert.equal(delegateAgentName(projectedRow, { agentName: "Executed Display" }), "Executed Display");
  // Without a run, projected facts beat the result name and the requested id.
  assert.equal(delegateAgentName(row), "Facts Display");
  // Without facts, the result's recorded display name beats the requested id.
  assert.equal(delegateAgentName(projectedRow), "Result Display");
  // The requested id is the last resort, exactly as recorded.
  const bare = taskCall("t2", "call-2", { delegationId: "d2", agent: "worker-id" });
  assert.equal(delegateAgentName(bare), "worker-id");
});

test("a same-agent resume chain resolves one recorded name in full and projected reads", () => {
  const original = taskCall("t1", "call-1", {
    delegationId: "d1",
    agent: "worker-id",
    description: "Fix the cache",
  });
  const resume = taskCall("t2", "call-2", {
    delegationId: "d2",
    agent: "worker-id",
    resume: "d1",
    status: "running",
  });

  // Full read: the resume's child rows executed under a concrete name. The
  // chain is one delegation, so every segment reads that one name — the
  // earliest concrete evidence in the chain.
  const full = [original, resume, childRow("c2", "call-2", "Executed Display")];
  const fullIndex = subagentTranscriptIndex(full);
  assert.equal(fullIndex.agents.get("d1"), "Executed Display");
  assert.equal(fullIndex.agents.get("d2"), "Executed Display");
  assert.equal(fullIndex.titles.get("d2"), "Fix the cache");

  // Projected read: child rows omitted, their facts on the resume row. The
  // answers are the same.
  const projectedResume = {
    ...resume,
    childRunFacts: {
      firstAgentName: "Executed Display",
      hasRunFacts: true,
      hasAnswer: false,
    },
  };
  const projectedIndex = subagentTranscriptIndex([original, projectedResume]);
  assert.deepEqual(
    [...projectedIndex.agents.entries()].sort(),
    [...fullIndex.agents.entries()].sort(),
  );
  assert.deepEqual(
    [...projectedIndex.titles.entries()].sort(),
    [...fullIndex.titles.entries()].sort(),
  );
  assert.deepEqual(
    [...projectedIndex.chainKeys.entries()].sort(),
    [...fullIndex.chainKeys.entries()].sort(),
  );
});

test("late child evidence renames a running chain without retitling it", () => {
  const original = taskCall("t1", "call-1", {
    delegationId: "d1",
    agent: "worker-id",
    description: "Fix the cache",
  });
  const resume = taskCall("t2", "call-2", {
    delegationId: "d2",
    agent: "worker-id",
    resume: "d1",
    status: "running",
  });
  const early = subagentTranscriptIndex([original, resume]);
  assert.equal(early.agents.get("d2"), "worker-id");

  const late = subagentTranscriptIndex([
    original,
    resume,
    childRow("c2", "call-2", "Late Executed"),
  ]);
  assert.equal(late.agents.get("d2"), "Late Executed");
  assert.equal(late.titles.get("d2"), "Fix the cache");
});

function handlelessErrorResume(withChild) {
  const original = taskCall("t1", "call-1", {
    delegationId: "d1",
    agent: "manifestor",
    description: "Fix the cache",
  });
  // The resume failed with no delegation handle in its result. With child
  // rows behind it the run executed (legacy/failed-after-start evidence);
  // without them it is a rejected request attempt.
  const resume = taskCall("t2", "call-2", {
    agent: "manifestor",
    resultAgent: "Result Display",
    resume: "d1",
    status: "error",
    toolStatus: "error",
  });
  return withChild
    ? [original, resume, childRow("c2", "call-2", "Executed Display")]
    : [original, resume];
}

test("a handleless error resume with child rows extends the chain in the full index", () => {
  const index = subagentTranscriptIndex(handlelessErrorResume(true));
  // Keyed by its own call id — it carries no handle — the segment reads the
  // chain's original title and the chain's recorded name.
  assert.equal(index.titles.get("call-2"), "Fix the cache");
  assert.equal(index.chainKeys.get("call-2"), "call-1");
  assert.equal(index.agents.get("call-2"), "Executed Display");
  assert.equal(index.latestCallId("d1"), "call-2");
});

test("a rejected resume extends no chain in the full index", () => {
  const index = subagentTranscriptIndex(handlelessErrorResume(false));
  assert.equal(index.titles.has("call-2"), false);
  assert.equal(index.chainKeys.has("call-2"), false);
  assert.equal(index.agents.has("call-2"), false);
  assert.equal(index.latestCallId("d1"), "call-1");
  assert.equal(index.latestDelegationId("d1"), "d1");
});

async function setup() {
  const vite = await createServer({
    root,
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" },
    appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const i18n = createInstance();
  await i18n.init({
    lng: "en",
    resources: { en: { translation: flattenCatalog(catalogs.en) } },
  });
  const { ToolRow } = await vite.ssrLoadModule(
    "/src/features/chat/transcript/ToolRow.tsx",
  );
  const { SubagentTitleProvider, useSubagentTaskAgents, useSubagentTaskTitles } =
    await vite.ssrLoadModule("/src/lib/subagent-title-provider.tsx");
  const { SubagentChainKeyProvider, useSubagentChainKeys } =
    await vite.ssrLoadModule("/src/lib/subagent-chain-provider.tsx");
  const { TranscriptDisclosureProvider } = await vite.ssrLoadModule(
    "/src/features/chat/transcript/disclosure.tsx",
  );
  const captured = {};
  const Probe = () => {
    captured.titles = useSubagentTaskTitles();
    captured.agents = useSubagentTaskAgents();
    captured.chainKeys = useSubagentChainKeys();
    return null;
  };
  const render = (node, messages) =>
    renderToStaticMarkup(
      createElement(
        I18nextProvider,
        { i18n },
        createElement(
          SubagentTitleProvider,
          { messages },
          createElement(
            SubagentChainKeyProvider,
            { messages },
            createElement(TranscriptDisclosureProvider, null, node),
          ),
        ),
      ),
    );
  return { vite, render, captured, Probe, ToolRow };
}

test("the providers publish the full index maps for a handleless error resume", async () => {
  const { vite, render, captured, Probe } = await setup();
  try {
    const messages = handlelessErrorResume(true);
    render(createElement(Probe), messages);
    const index = subagentTranscriptIndex(messages);
    assert.deepEqual(
      [...captured.titles.entries()].sort(),
      [...index.titles.entries()].sort(),
    );
    assert.deepEqual(
      [...captured.agents.entries()].sort(),
      [...index.agents.entries()].sort(),
    );
    assert.deepEqual(
      [...captured.chainKeys.entries()].sort(),
      [...index.chainKeys.entries()].sort(),
    );
    assert.equal(captured.titles.get("call-2"), "Fix the cache");
    assert.equal(captured.chainKeys.get("call-2"), "call-1");

    // The rejected-resume shape stays rejected through the providers too.
    const rejected = handlelessErrorResume(false);
    render(createElement(Probe), rejected);
    const rejectedIndex = subagentTranscriptIndex(rejected);
    assert.deepEqual(
      [...captured.chainKeys.entries()].sort(),
      [...rejectedIndex.chainKeys.entries()].sort(),
    );
    assert.equal(captured.chainKeys.has("call-2"), false);
  } finally {
    await vite.close();
  }
});

test("a card and a steer badge show the recorded display name, not the requested id", async () => {
  const { vite, render, ToolRow } = await setup();
  try {
    const call = taskCall("t1", "call-1", {
      delegationId: "d1",
      agent: "worker-id",
      resultAgent: "Result Display",
      description: "Fix the cache",
    });
    const card = createElement(ToolRow, { message: call, variant: "task" });
    const html = render(card, [call]);
    assert.match(
      html,
      /subagent-task-role" title="Subagent">Result Display<\/span>/,
      html.slice(0, 600),
    );
    assert.doesNotMatch(html, /subagent-task-role" title="Subagent">worker-id</);

    const steer = {
      id: "s1",
      role: "tool",
      content: "",
      createdAt: AT,
      toolName: "TaskSteer",
      toolCallId: "steer-1",
      toolStatus: "success",
      toolArgs: { delegationId: "d1", message: "narrow the scope" },
      toolResult: {
        content: [{ type: "text", text: "{}" }],
        details: { delegationId: "d1", status: "queued" },
      },
    };
    // The steer head is the plain ToolRow surface: its summary reads the
    // target's recorded agent from the conversation map.
    const steerHtml = render(
      createElement(ToolRow, { message: steer }),
      [call, steer],
    );
    assert.match(steerHtml, />Result Display<\/span>/, steerHtml.slice(0, 800));
    assert.doesNotMatch(steerHtml, />worker-id<\/span>/);
  } finally {
    await vite.close();
  }
});
