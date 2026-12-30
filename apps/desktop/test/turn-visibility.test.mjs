/**
 * Renderer turn visibility (stage 1 regression, first red):
 *
 * A finished assistant reply is only held up by content that actually
 * renders. Metadata (`MessageMeta` model chip), the actions bar, and the
 * outer `.message-row` chrome (12px top/bottom padding) must not, on their
 * own, keep an otherwise empty finished turn — or an empty fragment inside
 * a mixed turn — on screen.
 *
 * The cases drive the real user path: `buildTranscriptEntries` projection
 * -> SSR render of `TranscriptHistory`/`AssistantTurn`, dismissing the
 * error through the app store exactly as the dismiss button does, and the
 * delegate path `buildSubagentTranscript` -> `buildSubagentTranscriptUnits`
 * -> SSR render of `SubagentTranscriptRows`. Assertions are on rendered
 * markup (row / meta / fragment ids), not on private helpers.
 *
 * Implementation must be display-layer only: the projection parts, their
 * grouping, anchors (`lastTurnMessageId`), usage, tools and the existing
 * process folding stay as they are.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createInstance } from "i18next";
import { I18nextProvider } from "react-i18next";
import { catalogs } from "@pi-desktop/i18n";
import { createServer } from "vite";
import { fileURLToPath } from "node:url";

const stamp = (s) => `2026-10-13T00:00:${String(s).padStart(2, "0")}.000Z`;
const msg = (id, role, content, extra = {}) => ({
  id, role, content, createdAt: stamp(1), ...extra,
});
const err502 = { code: "INTERNAL", message: "502 Bad Gateway: upstream unavailable" };

async function loadRenderer() {
  const vite = await createServer({
    root: fileURLToPath(new URL("..", import.meta.url)), configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false },
    esbuild: { jsx: "automatic" }, appType: "custom",
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  const mod = (p) => vite.ssrLoadModule(p);
  const [
    { TranscriptHistory, lastTurnMessageId },
    { buildTranscriptEntries },
    { snapshotSequenceOf },
    { SlotSessionProvider },
    { SubagentTranscriptRows },
    { SubagentTranscriptTab },
    { useAppStore },
    subagentTranscript,
    subagentHydration,
  ] = await Promise.all([
    mod("/src/features/chat/transcript/AssistantTurn.tsx"),
    mod("/src/lib/assistant-turns.ts"),
    mod("/src/lib/snapshot-collections.ts"),
    mod("/src/plugins/renderer-slots/use-slots.tsx"),
    mod("/src/features/chat/transcript/SubagentTranscriptRows.tsx"),
    mod("/src/components/workpanel/SubagentTranscriptTab.tsx"),
    mod("/src/stores/app-store.ts"),
    mod("/src/lib/subagent-transcript.ts"),
    mod("/src/lib/subagent-hydration.ts"),
  ]);
  const i18n = createInstance();
  await i18n.init({ lng: "en", resources: { en: { translation: catalogs.en } } });
  const wrap = (el) => createElement(
    I18nextProvider, { i18n },
    createElement(SlotSessionProvider, { sessionId: "fixture" }, el),
  );
  const renderHistory = (entries) => renderToStaticMarkup(wrap(
    createElement(TranscriptHistory, { entries: snapshotSequenceOf(entries), isRunning: false }),
  ));
  const renderUnits = (units, runtimeHandoffs) => renderToStaticMarkup(wrap(
    createElement(SubagentTranscriptRows, {
      units, handoffOrdinals: new Map(), running: false,
      ...(runtimeHandoffs ? { runtimeHandoffs } : {}),
    }),
  ));
  // Dismiss through the real store action. `renderToStaticMarkup` reads
  // zustand's server snapshot (the store's initial state), so the same
  // dismissal is seeded into that snapshot for the server render to see.
  const dismissError = (id) => {
    useAppStore.getState().dismissAssistantErrorMessage(id);
    useAppStore.getInitialState().dismissedAssistantErrorMessages[id] = true;
  };
  const renderTab = () => renderToStaticMarkup(wrap(
    createElement(SubagentTranscriptTab, { delegationId: "d1" }),
  ));
  const rowsModule = await mod("/src/features/chat/transcript/SubagentTranscriptRows.tsx");
  const rowWindowModule = await mod("/src/lib/subagent-row-window.ts");
  return {
    vite, renderHistory, renderUnits, renderTab, useAppStore, dismissError,
    buildTranscriptEntries, lastTurnMessageId,
    buildSubagentTranscript: subagentTranscript.buildSubagentTranscript,
    buildSubagentTranscriptUnits: subagentHydration.buildSubagentTranscriptUnits,
    isSubagentUnitVisible: rowsModule.isSubagentUnitVisible,
    subagentRowLayout: rowWindowModule.subagentRowLayout,
  };
}

const assistantTurnRows = (html) => (html.match(/message-row assistant assistant-turn/g) ?? []).length;

test("throughPosition-split empty 502 fragment: after dismiss the whole row and meta disappear", async () => {
  const r = await loadRenderer();
  try {
    const messages = [
      msg("u1", "user", "go", { canonicalPosition: { anchor: 1, local: 0 } }),
      msg("a1", "assistant", "Before divider", { canonicalPosition: { anchor: 2, local: 0 } }),
      msg("empty-502", "assistant", "", {
        canonicalPosition: { anchor: 3, local: 0 },
        modelId: "model-502",
        usage: { inputTokens: 10, outputTokens: 0, totalTokens: 10 },
        status: "error",
        error: err502,
      }),
    ];
    const mark = {
      id: "cp-split", throughMessageId: "empty-502", generation: 1,
      summaryTokens: 1, summarized: true,
      throughPosition: { anchor: 2, local: 0 },
    };
    const { entries } = r.buildTranscriptEntries(messages, [mark]);
    // Projection premise (must stay true after the fix): the divider lands
    // after a1 and closes that turn, so the empty error fragment opens a
    // finished turn of its own.
    assert.deepEqual(entries.map((e) => e.kind), ["message", "assistant-turn", "compaction", "assistant-turn"]);
    const emptyTurn = entries.at(-1);
    assert.deepEqual(emptyTurn.parts.map((p) => p.message?.id), ["empty-502"]);

    const before = r.renderHistory(entries);
    assert.match(before, /502 Bad Gateway/, "error is shown before dismiss");
    assert.match(before, /model-502/, "meta chip is shown before dismiss");

    // Dismiss exactly as the error's dismiss button does.
    r.dismissError("empty-502");
    assert.equal(r.useAppStore.getState().dismissedAssistantErrorMessages["empty-502"], true);

    const after = r.renderHistory(entries);
    assert.doesNotMatch(after, /502 Bad Gateway/, "dismissed error stays gone");
    assert.doesNotMatch(after, /data-message-id="empty-502"/, "empty fragment bubble must not render");
    assert.doesNotMatch(after, /model-502/, "meta chip must not hold the empty turn up");
    assert.doesNotMatch(after, /message-meta/, "no meta row remains for a contentless finished turn");
    assert.equal(assistantTurnRows(after), 1, "only the a1 turn row remains; the empty turn's outer row (12px chrome) is gone");
    assert.match(after, /Before divider/, "the content-bearing turn before the divider is untouched");
    // Projection is untouched by the display rule.
    assert.equal(r.lastTurnMessageId(emptyTurn), "empty-502");
    assert.deepEqual(emptyTurn.parts.map((p) => p.message?.id), ["empty-502"]);
  } finally {
    r.useAppStore.setState({ dismissedAssistantErrorMessages: {} });
    await r.vite.close();
  }
});

test("mixed turn, empty error NOT dismissed: the visible error fragment and both content sides render", async () => {
  const r = await loadRenderer();
  try {
    const messages = [
      msg("u2", "user", "go"),
      msg("left", "assistant", "Left content", { modelId: "model-left" }),
      msg("mid-err", "assistant", "", {
        modelId: "model-mid", status: "error", error: err502,
      }),
      msg("right", "assistant", "Right content", { modelId: "model-right" }),
    ];
    const { entries } = r.buildTranscriptEntries(messages);
    const turn = entries.find((e) => e.kind === "assistant-turn");
    assert.ok(turn, "one assistant turn");
    assert.deepEqual(
      turn.parts.filter((p) => p.kind === "message").map((p) => p.message.id),
      ["left", "mid-err", "right"],
      "projection parts unchanged (no rebuilding/special-casing)",
    );

    const html = r.renderHistory(entries);
    assert.match(html, /Left content/);
    assert.match(html, /Right content/);
    assert.match(html, /data-message-id="mid-err"/, "an undismissed error is visible content and keeps its fragment");
    assert.match(html, /502 Bad Gateway/);
    assert.match(html, /model-right/, "turn meta label retained (from the last content-bearing fragment)");
    assert.equal(r.lastTurnMessageId(turn), "right", "rebuild anchor unchanged");
  } finally {
    r.useAppStore.setState({ dismissedAssistantErrorMessages: {} });
    await r.vite.close();
  }
});

test("mixed turn with a dismissed empty error fragment: fragment suppressed, both content sides remain", async () => {
  const r = await loadRenderer();
  try {
    const messages = [
      msg("u3", "user", "go"),
      msg("left2", "assistant", "Left two", { modelId: "model-left2" }),
      msg("mid-502", "assistant", "", {
        modelId: "model-mid502", status: "error", error: err502,
      }),
      msg("right2", "assistant", "Right two", { modelId: "model-right2" }),
    ];
    const { entries } = r.buildTranscriptEntries(messages);
    const turn = entries.find((e) => e.kind === "assistant-turn");
    assert.deepEqual(
      turn.parts.filter((p) => p.kind === "message").map((p) => p.message.id),
      ["left2", "mid-502", "right2"],
      "projection parts unchanged",
    );
    r.dismissError("mid-502");

    const html = r.renderHistory(entries);
    assert.match(html, /Left two/);
    assert.match(html, /Right two/);
    assert.doesNotMatch(html, /data-message-id="mid-502"/, "dismissed empty error fragment renders no bubble");
    assert.doesNotMatch(html, /502 Bad Gateway/);
    assert.match(html, /model-right2/, "content-side meta label retained");
    assert.equal(r.lastTurnMessageId(turn), "right2", "rebuild anchor unchanged");
  } finally {
    r.useAppStore.setState({ dismissedAssistantErrorMessages: {} });
    await r.vite.close();
  }
});

test("subagent transcript: dismissed empty error unit renders nothing; process, tool, steering image and handoff anchor survive", async () => {
  const r = await loadRenderer();
  try {
    const call = msg("call-1-row", "tool", "", {
      toolName: "Task", toolCallId: "call-1",
      toolArgs: { task: "Investigate visibility" },
      toolResult: { details: { delegationId: "del-1" } },
    });
    const messages = [
      call,
      msg("child-tool", "tool", "", {
        role: "tool", parentToolCallId: "call-1", toolName: "Read",
        toolCallId: "child-read", toolArgs: { path: "src/visible-target.ts" },
        toolStatus: "success",
      }),
      msg("child-progress", "assistant", "Child progress text", {
        parentToolCallId: "call-1", thinking: "Reasoning trace preview",
      }),
      msg("child-steer", "user", "Steer with an image", {
        parentToolCallId: "call-1", steering: true,
        attachments: [{ kind: "image", name: "steer-shot.png", ref: "fixture://steer-shot.png", mimeType: "image/png" }],
      }),
      msg("child-empty", "assistant", "", {
        parentToolCallId: "call-1", modelId: "model-child-502",
        status: "error", error: err502,
      }),
    ];
    const transcript = r.buildSubagentTranscript(messages, "del-1");
    assert.ok(transcript, "subagent transcript builds");
    const units = r.buildSubagentTranscriptUnits(transcript.turns);
    assert.ok(units.some((u) => u.messageId === "child-empty"), "projection keeps the empty error unit");

    r.dismissError("child-empty");
    const checkpoint = {
      version: 1, delegateSessionId: "chain-1", delegationId: "del-1",
      sourceToolCallId: "call-1", agentName: "explorer", generation: 1,
      throughRowId: "child-empty", summary: "Checkpoint after the empty row.",
      originalTask: "Investigate visibility", directives: [],
      installedAt: stamp(9),
    };
    const runtimeHandoffs = new Map([
      ["child-empty", [{ checkpoint, key: "del-1:1:child-empty" }]],
    ]);
    const html = r.renderUnits(units, runtimeHandoffs);

    // Preserved visible rows: prompt, tool activity, thinking/process with
    // its collapsed preview, answer text, steering text + image attachment.
    assert.match(html, /Investigate visibility/, "prompt row retained");
    assert.match(html, /Child progress text/, "visible child answer retained");
    assert.match(html, /data-subagent-row-key="tool-child-tool"/, "tool row retained");
    assert.match(html, /Reasoning trace preview/, "thinking/process preview retained");
    assert.match(html, /Steer with an image/, "steering activity retained");
    assert.match(html, /steer-shot\.png/, "steering image attachment retained");

    // Suppressed: the dismissed empty error answer unit — neither its
    // measured wrapper nor its bubble may occupy a row.
    assert.doesNotMatch(html, /data-subagent-row-key="answer-child-empty"/, "empty error unit renders no measured row");
    assert.doesNotMatch(html, /data-message-id="child-empty"/, "empty error unit renders no bubble");
    assert.doesNotMatch(html, /502 Bad Gateway/);

    // The runtime handoff anchored by that unit's messageId still renders.
    assert.match(html, /data-testid="subagent-handoff-checkpoint"/, "handoff anchored to the suppressed unit still renders");
    assert.match(html, /data-through-row-id="child-empty"/);
  } finally {
    r.useAppStore.setState({ dismissedAssistantErrorMessages: {} });
    await r.vite.close();
  }
});

test("pure-meta finished turn renders nothing, but its anchor id is unchanged", async () => {
  const r = await loadRenderer();
  try {
    // Hand-built entry (bypassing the projection filter): the only part
    // carries modelId + usage and no visible content, process, or error.
    // Meta alone must not hold the finished turn up.
    const entry = {
      kind: "assistant-turn", id: "turn-meta", anchorId: "meta-only",
      parts: [{
        kind: "message",
        message: msg("meta-only", "assistant", "", {
          modelId: "model-pure-meta",
          usage: { inputTokens: 3, outputTokens: 0, totalTokens: 3 },
        }),
      }],
    };
    const html = r.renderHistory([entry]);
    assert.doesNotMatch(html, /model-pure-meta/, "no meta chip");
    assert.doesNotMatch(html, /message-meta/);
    assert.equal(assistantTurnRows(html), 0, "no finished turn row");
    assert.equal(r.lastTurnMessageId(entry), "meta-only", "projection anchor unchanged");
  } finally {
    r.useAppStore.setState({ dismissedAssistantErrorMessages: {} });
    await r.vite.close();
  }
});

test("dismissed empty error at turn end: visible process and tool survive, anchor stays the empty id", async () => {
  const r = await loadRenderer();
  try {
    const messages = [
      msg("u4", "user", "go"),
      msg("work", "assistant", "Working through it", { thinking: "Plan the fix" }),
      msg("tool1", "tool", "", {
        toolName: "Read", toolCallId: "read-1",
        toolArgs: { path: "src/kept.ts" }, toolStatus: "success",
      }),
      msg("tail-502", "assistant", "", {
        modelId: "model-tail502", status: "error", error: err502,
      }),
    ];
    const { entries } = r.buildTranscriptEntries(messages);
    const turn = entries.find((e) => e.kind === "assistant-turn");
    assert.ok(turn, "one assistant turn");
    assert.equal(r.lastTurnMessageId(turn), "tail-502", "anchor is the trailing empty fragment");
    r.dismissError("tail-502");

    const html = r.renderHistory(entries);
    assert.equal(assistantTurnRows(html), 1, "turn row retained by visible process/tool content");
    assert.match(html, /Plan the fix/, "thinking/process retained after dismiss");
    assert.match(html, /data-message-id="tool1"/, "tool row retained after dismiss");
    assert.doesNotMatch(html, /data-message-id="tail-502"/, "dismissed empty tail fragment renders no bubble");
    assert.doesNotMatch(html, /502 Bad Gateway/);
    assert.equal(r.lastTurnMessageId(turn), "tail-502", "anchor unchanged after dismiss");
  } finally {
    r.useAppStore.setState({ dismissedAssistantErrorMessages: {} });
    await r.vite.close();
  }
});

test("subagent tab window: a dismissed empty error unit occupies no slice slot", async () => {
  const r = await loadRenderer();
  try {
    const taskRecord = msg("call-1-row", "tool", "", {
      toolName: "Task", toolCallId: "call-1", toolStatus: "success",
      toolArgs: { agent: "explorer", task: "Investigate the cache" },
      toolResult: { details: { delegationId: "d1", agent: "explorer", status: "completed" } },
    });
    const children = Array.from({ length: 40 }, (_, index) => index === 35
      ? msg("child-35", "assistant", "", {
          parentToolCallId: "call-1", agentName: "explorer", status: "error", error: err502,
        })
      : msg(`child-${index}`, "assistant", `child row ${index}`, {
          parentToolCallId: "call-1", agentName: "explorer", status: "complete",
        }));
    const entry = {
      sessionId: "s1", tabKey: "d1", canonicalId: "d1", aliases: ["d1"], status: "ready",
      messages: children, context: [taskRecord], runs: [],
      pages: [{ start: 0, end: 40, ids: children.map((row) => row.id), hasMoreBefore: false, hasMoreAfter: false }],
      messageStart: 0, messageEnd: 40, messageCount: 40, hasMoreBefore: false, hasMoreAfter: false,
      finalized: true, refreshing: false, focus: null, scoped: true, touched: 1,
    };
    Object.assign(r.useAppStore.getInitialState(), {
      activeSessionId: "s1",
      sessions: [{ id: "s1", source: "local", title: "fixture" }],
      messages: [],
      subagentHistory: { s1: { d1: entry } },
      agentStatuses: {}, runningSessions: {},
      settings: { enterToSend: true },
    });
    r.dismissError("child-35");

    const html = r.renderTab();
    const ids = Array.from(html.matchAll(/data-message-id="([^"]+)"/g), (match) => match[1]);
    const mounted = (html.match(/data-hydration-mounted="([^"]+)"/) ?? [])[1];
    // The bounded tail slice holds 32 display rows plus the prompt. The
    // dismissed unit is not a display row, so it takes no slice slot (and
    // therefore no spacer height outside the slice): child-7 is pulled
    // into the slice the hidden row would otherwise have occupied, and
    // every slot the window reports mounted is really rendered.
    assert.equal(mounted, String(ids.length), "every mounted slot renders a row");
    assert.ok(ids.includes("child-7"), "a visible row fills the slot freed by the hidden unit");
    assert.ok(ids.includes("child-39"), "tail row still mounted");
    assert.doesNotMatch(html, /data-message-id="child-35"/, "dismissed empty error renders nothing");
    assert.doesNotMatch(html, /502 Bad Gateway/);

    // The same predicate feeds the window layout: with every row measured
    // at 50px, the display layout's total height carries no height at all
    // for the hidden unit — no measured/estimated spacer survives dismiss.
    const transcript = r.buildSubagentTranscript([taskRecord, ...children], "d1");
    const allUnits = r.buildSubagentTranscriptUnits(transcript.turns);
    assert.ok(allUnits.some((unit) => unit.key === "answer-child-35"), "projection keeps the hidden unit");
    const displayKeys = allUnits
      .filter((unit) => r.isSubagentUnitVisible(unit, { "child-35": true }, { compact: false, running: false }))
      .map((unit) => unit.key);
    assert.ok(!displayKeys.includes("answer-child-35"), "hidden unit is not a display key");
    const measured = new Map(allUnits.map((unit) => [unit.key, 50]));
    assert.equal(
      r.subagentRowLayout(displayKeys, measured).total,
      displayKeys.length * 50,
      "layout total has no retained height for the hidden unit",
    );
    assert.equal(
      r.subagentRowLayout(allUnits.map((unit) => unit.key), measured).total,
      (displayKeys.length + 1) * 50,
      "the pre-fix key list would have kept 50px of spacer for it",
    );
  } finally {
    await r.vite.close();
  }
});

test("subagent rows in compact mode: a finished thinking unit renders no measured row", async () => {
  const r = await loadRenderer();
  try {
    Object.assign(r.useAppStore.getInitialState(), {
      settings: { enterToSend: true, thinkingDisplayMode: "compact" },
    });
    const call = msg("call-2-row", "tool", "", {
      toolName: "Task", toolCallId: "call-2",
      toolArgs: { task: "Investigate compact thinking" },
      toolResult: { details: { delegationId: "del-2" } },
    });
    const messages = [
      call,
      msg("quiet-thinking", "assistant", "Visible answer after thinking", {
        parentToolCallId: "call-2", thinking: "Finished reasoning trace", status: "complete",
      }),
    ];
    const transcript = r.buildSubagentTranscript(messages, "del-2");
    assert.ok(transcript, "subagent transcript builds");
    const units = r.buildSubagentTranscriptUnits(transcript.turns);
    const html = r.renderUnits(units);
    assert.match(html, /Visible answer after thinking/, "the answer row still renders");
    assert.doesNotMatch(
      html,
      /data-subagent-row-key="thinking-quiet-thinking"/,
      "compact finished thinking renders nothing, so it gets no measured row",
    );
  } finally {
    await r.vite.close();
  }
});

test("subagent tab window: runtime handoff anchored on the hidden tail unit still renders", async () => {
  const r = await loadRenderer();
  try {
    const checkpoint = {
      version: 1, delegateSessionId: "d1", delegationId: "d1",
      sourceToolCallId: "call-1", agentName: "explorer", generation: 1,
      throughRowId: "tail-hidden", summary: "**Done** the thing.\n\n- next step",
      originalTask: "Investigate the cache", directives: [],
      installedAt: "2026-10-13T00:00:00.000Z",
    };
    const taskRecord = msg("call-1-row", "tool", "", {
      toolName: "Task", toolCallId: "call-1", toolStatus: "success",
      toolArgs: { agent: "explorer", task: "Investigate the cache" },
      toolResult: {
        content: [{ type: "text", text: "ok" }],
        details: { delegationId: "d1", agent: "explorer", status: "completed", handoffCheckpoint: checkpoint },
      },
    });
    const children = [
      msg("child-1", "assistant", "Visible first reply", {
        parentToolCallId: "call-1", agentName: "explorer", status: "complete",
      }),
      msg("child-2", "assistant", "Visible second reply", {
        parentToolCallId: "call-1", agentName: "explorer", status: "complete",
      }),
      msg("tail-hidden", "assistant", "", {
        parentToolCallId: "call-1", agentName: "explorer", status: "error", error: err502,
      }),
    ];
    const entry = {
      sessionId: "s1", tabKey: "d1", canonicalId: "d1", aliases: ["d1"], status: "ready",
      messages: children, context: [taskRecord], runs: [],
      pages: [{ start: 0, end: children.length, ids: children.map((row) => row.id), hasMoreBefore: false, hasMoreAfter: false }],
      messageStart: 0, messageEnd: children.length, messageCount: children.length,
      hasMoreBefore: false, hasMoreAfter: false,
      finalized: true, refreshing: false, focus: null, scoped: true, touched: 1,
    };
    Object.assign(r.useAppStore.getInitialState(), {
      activeSessionId: "s1",
      sessions: [{ id: "s1", source: "local", title: "fixture" }],
      messages: [], subagentHistory: { s1: { d1: entry } },
      agentStatuses: {}, runningSessions: {}, settings: { enterToSend: true },
    });
    r.dismissError("tail-hidden");
    const html = r.renderTab();
    assert.match(html, /Visible first reply/, "visible rows still render");
    assert.match(html, /Visible second reply/, "visible rows still render");
    assert.doesNotMatch(html, /data-message-id="tail-hidden"/, "hidden tail unit renders no row of its own");
    assert.doesNotMatch(html, /502 Bad Gateway/);
    const checkpoints = html.match(/data-testid="subagent-handoff-checkpoint"/g) ?? [];
    assert.equal(checkpoints.length, 1, "independent runtime handoff anchored on the hidden tail unit renders exactly once");
    assert.match(html, /data-through-row-id="tail-hidden"/, "checkpoint stays anchored on the hidden tail unit");
    assert.ok(html.indexOf("Visible second reply") < html.indexOf('data-through-row-id="tail-hidden"'), "checkpoint renders after the last visible row");
  } finally { await r.vite.close(); }
});

test("subagent tab window: runtime handoff survives when every child unit is hidden", async () => {
  const r = await loadRenderer();
  try {
    const checkpoint = {
      version: 1, delegateSessionId: "d1", delegationId: "d1",
      sourceToolCallId: "call-1", agentName: "explorer", generation: 1,
      throughRowId: "only-hidden", summary: "**Done** the thing.\n\n- next step",
      originalTask: "Investigate the cache", directives: [],
      installedAt: "2026-10-13T00:00:00.000Z",
    };
    const taskRecord = msg("call-1-row", "tool", "", {
      toolName: "Task", toolCallId: "call-1", toolStatus: "success",
      toolArgs: { agent: "explorer", task: "Investigate the cache" },
      toolResult: {
        content: [{ type: "text", text: "ok" }],
        details: { delegationId: "d1", agent: "explorer", status: "completed", handoffCheckpoint: checkpoint },
      },
    });
    const children = [
      msg("only-hidden", "assistant", "", {
        parentToolCallId: "call-1", agentName: "explorer", status: "error", error: err502,
      }),
    ];
    const entry = {
      sessionId: "s1", tabKey: "d1", canonicalId: "d1", aliases: ["d1"], status: "ready",
      messages: children, context: [taskRecord], runs: [],
      pages: [{ start: 0, end: 1, ids: ["only-hidden"], hasMoreBefore: false, hasMoreAfter: false }],
      messageStart: 0, messageEnd: 1, messageCount: 1,
      hasMoreBefore: false, hasMoreAfter: false,
      finalized: true, refreshing: false, focus: null, scoped: true, touched: 1,
    };
    Object.assign(r.useAppStore.getInitialState(), {
      activeSessionId: "s1",
      sessions: [{ id: "s1", source: "local", title: "fixture" }],
      messages: [], subagentHistory: { s1: { d1: entry } },
      agentStatuses: {}, runningSessions: {}, settings: { enterToSend: true },
    });
    r.dismissError("only-hidden");
    const html = r.renderTab();
    assert.doesNotMatch(html, /data-message-id="only-hidden"/, "hidden unit renders no row of its own");
    assert.doesNotMatch(html, /502 Bad Gateway/);
    const checkpoints = html.match(/data-testid="subagent-handoff-checkpoint"/g) ?? [];
    assert.equal(checkpoints.length, 1, "independent handoff node is not dropped just because no display unit remains");
    assert.match(html, /data-through-row-id="only-hidden"/);
  } finally { await r.vite.close(); }
});
