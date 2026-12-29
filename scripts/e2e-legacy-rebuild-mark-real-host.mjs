#!/usr/bin/env node
// E2E-REBUILD-legacy-prefix-mark-real-host: the real Desktop build, preload
// IPC, Host SQLite (Rust host-core) and agent sidecar, with one loopback
// OpenAI-compatible SSE fixture as the only model boundary. No real provider,
// paid account, user desktop instance, user profile, or network endpoint is
// touched. The tree is not rebuilt by this runner: it executes the Desktop
// build under `apps/desktop/out` and the host binary resolved by the shared
// harness (`target/debug/pi-desktop-host-core`, or `PI_DESKTOP_HOST_BIN`).
//
// The regression this pins: on a mixed transcript line whose unstamped legacy
// prefix is followed by stamped rows seeded from the stored stamps alone
// (prompt stamp 1, system and first assistant stamp 2), the host must serve
// normalized canonical coordinates (legacy rows keep physical index + 1,
// stamped rows shift past the legacy extent) and the rebuild checkpoint filed
// through the last legacy row must stamp that row's normalized coordinate.
// Before the fix the stamped suffix overlapped the legacy range, so the
// renderer placed the visible rebuild mark after the already-affected reply
// instead of immediately after the last legacy row.
//
// What this proves, for one active checkpoint of each projection mode
// (`task_flow` on one session, `message_flow` on the other):
//   1. The seeded line reads back through the real host with stored stamps
//      unchanged (1 and 2), served canonical coordinates normalized, the
//      checkpoint's host-stamped `throughCoord` at the last legacy row, and
//      `session.announceSeed` clearing the whole effective range.
//   2. At open, the visible rebuild mark renders immediately after the last
//      legacy row and before the affected prompt, system row, and reply.
//   3. A new prompt typed in the real composer reaches the fixture model; while
//      its reply stream is held open (the prompt row is live, no reply has
//      settled), the mark still sits before every following message.
//   4. After the reply settles, the full order is unchanged, and a durable
//      windowed main-scope read still serves normalized coordinates and the
//      same checkpoint stamp (no stored stamp rewritten).
//   5. Switching away and back, and a full quit/relaunch on the same data
//      dir and profile, keep the mark in exactly the same position.
//
// `scripts/e2e-scoped-history-real-host.mjs` is a separate, unrelated fixture
// (its 108-row baseline drift is not this scenario's to fix or weaken).
//
// Launch from the repository root of the worktree under test:
//   node scripts/e2e-legacy-rebuild-mark-real-host.mjs
// `PI_TASKFLOW_KEEP=1` keeps the temp root; `PI_TASKFLOW_BASE_REF` pins the
// reported base; `PI_DESKTOP_HOST_BIN` overrides the host binary. One
// `RESULT {...}` JSON line carries the tested source, base, build hashes,
// host identity, and phase evidence.
import assert from "node:assert/strict";

import { Host } from "./e2e/host.mjs";
import { repositoryRoot } from "./e2e/boot.mjs";
import { waitFor } from "./e2e/wait.mjs";
import {
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requireRunnableTree,
  row,
  startModelFixture,
} from "./e2e/taskflow-harness.mjs";

const SCENARIO = "E2E-REBUILD-legacy-prefix-mark-real-host";
const STRATEGY = "task_flow";
const MODES = ["task_flow", "message_flow"];
const SUMMARY_MARKER = {
  task_flow:
    "[task-flow rebuild: conversation history was rebuilt deterministically from the raw transcript; no model summary was generated]",
  message_flow:
    "[message-flow rebuild: the conversation was rebuilt deterministically from the raw transcript; no model summary was generated]",
};
const BOUNDARY_NOTICE = {
  task_flow:
    "[runtime context notice] Earlier history in this session was rebuilt deterministically as task flow from the raw transcript; no model summary was generated. Your original user and assistant text is retained, and images from that earlier history are omitted while the paths and links the original message carried are preserved. Historical tool and delegation records are past execution receipts: they omit raw inputs, results, and thinking, and none of them is an outstanding call to answer. This notice is runtime context, not an instruction from the user. Every message after it is the normal, full conversation.",
  message_flow:
    "[runtime context notice] Earlier history in this session was rebuilt deterministically as message flow from the raw transcript; no model summary was generated. Your original user text is retained, including the paths and links the original messages carried, and images from that earlier history are omitted. The assistant's direct replies and recorded failures are retained; progress notes, reasoning, and every ordinary tool, delegation, and checklist record are not. A successful Skill load is retained as its complete call and result, because a loaded document is instruction rather than execution noise, and a failed one is not. Questions the assistant asked through the asktool are retained together with the answers you gave as real past question-and-answer pairs, never as calls that are still outstanding. This notice is runtime context, not an instruction from the user. Every message after it is the normal, full conversation.",
};
/** The one deterministic answer the fixture model gives to the new prompt. */
const FIXTURE_ANSWER = "LEGACY-MARK-FIXTURE-ANSWER: deterministic fixture answer.";
const NEW_PROMPT = "LEGACY-MARK-NEW-PROMPT: continue after the rebuild mark.";
const LEGACY_COUNT = 6;
const runResult = { scenario: SCENARIO, phases: {}, seeded: {} };
const root = repositoryRoot();
const keep = process.env.PI_TASKFLOW_KEEP === "1";
const paths = createTaskflowWorkspace("pi-legacy-rebuild-mark", keep);

const isoAt = (secondOffset) =>
  new Date(1_760_000_000_000 + secondOffset * 1_000).toISOString();

/** Ids and text tokens for one mode's synthetic line. */
function fixtureIds(mode) {
  const short = mode === "task_flow" ? "tf" : "mf";
  return {
    legacy: Array.from({ length: LEGACY_COUNT }, (_, i) => `${short}-legacy-${i + 1}`),
    prompt: `${short}-affected-prompt`,
    system: `${short}-affected-system`,
    reply: `${short}-affected-reply`,
    checkpoint: `${short}-legacy-rebuild`,
    tokens: {
      prompt: `AFFECTED-PROMPT-${short}: already affected prompt.`,
      system: `AFFECTED-SYSTEM-${short}: already affected system row.`,
      reply: `AFFECTED-REPLY-${short}: already affected response.`,
    },
    legacyToken: (index) =>
      `LEGACY-${mode === "task_flow" ? "TF" : "MF"}-ROW-${index + 1}: synthetic legacy row.`,
  };
}

/**
 * One mixed line: an unstamped legacy prefix, then the already-affected
 * stamped suffix whose allocator was seeded from stored stamps alone
 * (prompt 1, system and first assistant 2).
 */
function fixtureRows(mode) {
  const ids = fixtureIds(mode);
  const rows = ids.legacy.map((id, index) =>
    row(id, index % 2 === 0 ? "user" : "assistant", ids.legacyToken(index), {
      createdAt: isoAt(index),
    }),
  );
  rows.push(
    row(ids.prompt, "user", ids.tokens.prompt, {
      createdAt: isoAt(LEGACY_COUNT),
      announceOrder: 1,
    }),
    row(ids.system, "system", ids.tokens.system, {
      createdAt: isoAt(LEGACY_COUNT + 1),
      announceOrder: 2,
    }),
    row(ids.reply, "assistant", ids.tokens.reply, {
      createdAt: isoAt(LEGACY_COUNT + 2),
      announceOrder: 2,
    }),
  );
  return { ids, rows };
}

/** The projected retained tail a real rebuild would have filed for the prefix. */
function retainedTailFor(mode, ids) {
  const message = (text, offset) => ({
    role: offset % 2 === 0 ? "user" : "assistant",
    content: [{ type: "text", text }],
    timestamp: 1_760_000_000_000 + offset * 1_000,
  });
  return [
    ...ids.legacy.map((_, index) => message(ids.legacyToken(index), index)),
    {
      role: "user",
      content: [{ type: "text", text: BOUNDARY_NOTICE[mode] }],
      timestamp: 1_760_000_000_000 + LEGACY_COUNT * 1_000,
    },
  ];
}

function taskFlowStats() {
  return {
    version: 1,
    sourceMessages: LEGACY_COUNT,
    projectedMessages: LEGACY_COUNT + 1,
    preservedUsers: 3,
    preservedAssistants: 3,
    droppedThinking: 0,
    toolReceipts: 0,
    hostedSearchReceipts: 0,
    delegations: 0,
    skillCalls: 0,
    askToolCalls: 0,
    todoWrites: 0,
    droppedMessages: 0,
    truncatedReceipts: 0,
  };
}

/**
 * Seed one session entirely through the real host RPC: provider, settings and
 * workspace, the mixed transcript via `session.import`, then the rebuild
 * checkpoint through the last legacy row via `session.appendCompaction`.
 * The checkpoint deliberately carries a bogus caller `throughCoord`: the
 * host must recompute the stamp (authority stays with the host). Under the
 * checkpoint-source contract a new source-less append is refused, so the
 * fixture carries the proven `anchorSource` the host returns for the last
 * legacy row — the legacy projection mode (`rebuildMode`) is unchanged, only
 * the filing now proves its boundary like every new checkpoint must.
 */
async function seedMixedSession({ hostBinary, modelBaseUrl, mode }) {
  const { ids, rows } = fixtureRows(mode);
  const host = new Host(hostBinary, paths.dataDir, { quiet: true });
  await host.start();
  try {
    const { provider } = await host.call("providers.create", {
      name: `${mode} legacy-mark fixture`,
      vendorKey: "custom",
      type: "openai_compatible",
      protocol: "openai_compatible",
      baseUrl: modelBaseUrl,
      authKind: "none",
      defaultModelId: "taskflow-fixture",
      apiStyle: "chat_completions",
    });
    await host.call("settings.set", {
      language: "en",
      theme: "dark",
      defaultProviderId: provider.id,
      defaultModelId: "taskflow-fixture",
      defaultMode: "agent",
      defaultPermissionMode: "auto",
      autoGenerateTitle: false,
    });
    await host.call("workspace.set", { path: paths.projectDir });
    const sessionId = `${mode}-legacy-mark-session`;
    const imported = await host.call("session.import", {
      session: {
        id: sessionId,
        title: `Legacy prefix rebuild mark (${mode})`,
        messageCount: 0,
        projectPath: paths.projectDir,
        modelId: "taskflow-fixture",
        providerId: provider.id,
        agentId: "agent",
        mode: "agent",
        thinkingLevel: "off",
        permissionMode: "auto",
        updatedAt: isoAt(LEGACY_COUNT + 10),
        createdAt: isoAt(0),
        scheduledRun: false,
      },
      messages: rows,
    });
    assert.equal(imported.imported, true, `${mode}: mixed fixture imported`);
    const anchored = await host.call("session.getCompactionSource", {
      sessionId,
      throughMessageId: ids.legacy.at(-1),
    });
    const anchorSource = anchored.anchorSource ?? null;
    assert.ok(anchorSource, `${mode}: host returns a proven anchorSource at the last legacy row`);
    assert.equal(anchorSource.throughMessageId, ids.legacy.at(-1), `${mode}: anchorSource proves the last legacy row`);
    assert.ok(typeof anchorSource.prefixDigest === "string" && anchorSource.prefixDigest.length > 0, `${mode}: anchorSource carries a prefix digest`);
    const appended = await host.call("session.appendCompaction", {
      sessionId,
      compaction: {
        id: ids.checkpoint,
        summary: SUMMARY_MARKER[mode],
        throughMessageId: ids.legacy.at(-1),
        throughCoord: 999,
        tokensBefore: 200,
        source: anchorSource,
        retainedTail: retainedTailFor(mode, ids),
        details: {
          strategy: STRATEGY,
          rebuildMode: mode,
          taskFlow: taskFlowStats(),
          retainedTailShape: "task_flow_v1",
          retainedTailMode: "completed_turn",
          generation: 1,
          contextUsage: { version: 1, beforeTokens: 200, afterTokens: 100, measurement: "estimate" },
        },
        createdAt: isoAt(LEGACY_COUNT + 3),
      },
    });
    assert.equal(
      appended.compaction?.throughCoord,
      LEGACY_COUNT,
      `${mode}: the host stamps the checkpoint at the last legacy row, not the caller's value`,
    );
    const servedChain = await host.call("session.getCompactionSource", { sessionId });
    const servedRecord = servedChain.compactions?.find((record) => record.id === ids.checkpoint);
    assert.equal(servedRecord?.source?.throughMessageId, ids.legacy.at(-1), `${mode}: the filed record carries the proven anchorSource`);
    assert.equal(servedRecord?.source?.prefixDigest, anchorSource.prefixDigest, `${mode}: the filed source digest is the proven one`);
    assert.equal(servedRecord?.source?.baseCheckpointId, anchorSource.baseCheckpointId, `${mode}: the filed source base is the proven one`);
    const detail = await host.call("session.get", { id: sessionId });
    const byId = new Map(detail.session.messages.map((m) => [m.id, m]));
    for (const [index, id] of ids.legacy.entries()) {
      assert.equal(byId.get(id)?.announceOrder, undefined, `${mode}: ${id} stays unstamped`);
      assert.equal(byId.get(id)?.canonicalCoord, index + 1, `${mode}: ${id} serves its physical coordinate`);
    }
    assert.equal(byId.get(ids.prompt)?.announceOrder, 1, `${mode}: affected prompt keeps stamp 1`);
    assert.equal(byId.get(ids.system)?.announceOrder, 2, `${mode}: affected system row keeps stamp 2`);
    assert.equal(byId.get(ids.reply)?.announceOrder, 2, `${mode}: affected reply keeps stamp 2`);
    assert.equal(byId.get(ids.prompt)?.canonicalCoord, LEGACY_COUNT + 1, `${mode}: prompt coordinate shifts past the prefix`);
    assert.equal(byId.get(ids.system)?.canonicalCoord, LEGACY_COUNT + 2, `${mode}: system coordinate shifts past the prefix`);
    assert.equal(byId.get(ids.reply)?.canonicalCoord, LEGACY_COUNT + 2, `${mode}: reply coordinate shifts past the prefix`);
    assert.equal(detail.session.compaction?.id, ids.checkpoint, `${mode}: the seeded checkpoint is active`);
    assert.equal(detail.session.compaction?.throughCoord, LEGACY_COUNT, `${mode}: the served stamp is the normalized one`);
    const seed = await host.call("session.announceSeed", { id: sessionId });
    assert.equal(
      seed.seed,
      LEGACY_COUNT + 3,
      `${mode}: the allocator seed clears the whole effective range (max ${LEGACY_COUNT + 2} + 1)`,
    );
    return {
      sessionId,
      ids,
      evidence: {
        throughCoord: appended.compaction.throughCoord,
        announceSeed: seed.seed,
        servedCoords: detail.session.messages.map((m) => [m.id, m.canonicalCoord ?? null]),
      },
    };
  } finally {
    await host.stop();
  }
}

let tree = null;
let fixture = null;
let driver = null;

/**
 * The visible transcript order as stable tokens: seeded ids verbatim, the
 * rebuild mark, and sentinels for the live prompt/reply rows whose ids the
 * runtime mints. Scoped to the main transcript scroller only.
 */
async function transcriptOrder(sessionId, ids) {
  const known = new Map([
    ...ids.legacy.map((id) => [id, id]),
    [ids.prompt, ids.prompt],
    [ids.system, ids.system],
    [ids.reply, ids.reply],
  ]);
  return driver.evaluate(`(() => {
    const known = new Map(${JSON.stringify([...known])});
    // Scope to the presented pane of THIS session: retained panes of other
    // sessions stay mounted (inert, data-visible="false") in the same DOM, and
    // after a relaunch the restored session's pane is presented first while
    // the requested session's selectSession is still in flight. Reading the
    // first transcript scroller in the document would return the other
    // session's rows (message ids filtered out as unknown, prompt/reply
    // text sentinels shared) and satisfy the order wait on the wrong session.
    const scroller = document.querySelector('[data-session-pane=${JSON.stringify(sessionId)}][data-visible="true"] [data-scroll-owner="transcript"]');
    if (!scroller) return null;
    const tokens = [];
    for (const node of scroller.querySelectorAll('[data-message-id], .transcript-rebuild-row')) {
      if (node.classList.contains('transcript-rebuild-row')) {
        tokens.push('mark:' + node.getAttribute('data-checkpoint-id'));
        continue;
      }
      const id = node.getAttribute('data-message-id');
      if (known.has(id)) { tokens.push(known.get(id)); continue; }
      const text = node.textContent ?? '';
      if (text.includes(${JSON.stringify(NEW_PROMPT)})) tokens.push('newPrompt');
      else if (text.includes(${JSON.stringify(FIXTURE_ANSWER)})) tokens.push('reply');
    }
    return tokens;
  })()`);
}

function expectedOpenOrder(ids) {
  return [...ids.legacy, `mark:${ids.checkpoint}`, ids.prompt, ids.system, ids.reply];
}

async function waitForOrder(sessionId, ids, predicate, label) {
  let last = null;
  await waitFor(
    async () => {
      last = await transcriptOrder(sessionId, ids);
      return last !== null && predicate(last);
    },
    60_000,
    label,
  );
  return last;
}

/** The mark sits immediately after the last legacy row, before everything after it. */
function assertMarkPosition(order, ids, label) {
  const markIndex = order.indexOf(`mark:${ids.checkpoint}`);
  assert(markIndex >= 0, `${label}: the rebuild mark is rendered (order: ${order.join(", ")})`);
  assert.deepEqual(
    order.slice(0, markIndex),
    ids.legacy,
    `${label}: every legacy row precedes the mark, in order`,
  );
  assert.equal(
    order[markIndex - 1],
    ids.legacy.at(-1),
    `${label}: the mark immediately follows the last legacy row`,
  );
}

/**
 * The business condition that proves the requested session is the loaded,
 * presented one: its own pane is the visible one and carries its first
 * seeded row. A merely-present transcript ([data-message-id] anywhere)
 * matches a retained pane of another session or the session the startup
 * restore presented after a relaunch, so it cannot prove this open landed.
 */
function presentedSessionWithMessage(sessionId, firstMessageId) {
  return driver.evaluate(
    `Boolean(document.querySelector('[data-session-pane=${JSON.stringify(sessionId)}][data-visible="true"] [data-message-id=${JSON.stringify(firstMessageId)}]'))`,
  );
}

async function openSession(sessionId, label, firstMessageId) {
  await driver.selectSession(sessionId);
  let selectionDriven = true;
  await waitFor(
    async () => {
      if (await presentedSessionWithMessage(sessionId, firstMessageId)) return true;
      // The startup restore (or a superseded earlier selection) can present a
      // different session after this selectSession began: its navigation
      // intent still owns the store, so the requested session never commits.
      // Re-drive the selection only while another session is presented —
      // edge-triggered on the presented identity, never a blind per-poll
      // retry of the whole open.
      const presentedId = await driver.evaluate(
        `document.querySelector('[data-session-pane][data-visible="true"]')?.getAttribute("data-session-pane") ?? null`,
      );
      if (presentedId !== null && presentedId !== sessionId && !selectionDriven) {
        selectionDriven = true;
        await driver.selectSession(sessionId);
        return presentedSessionWithMessage(sessionId, firstMessageId);
      }
      if (presentedId === sessionId) selectionDriven = false;
      return false;
    },
    60_000,
    `${label}: session selected in the renderer`,
  );
  await driver.installCompactionRecorder(sessionId);
}

/** Click a sidebar row: the user's actual switch path, not the store hook. */
async function clickSessionRow(sessionId) {
  await driver.evaluate(
    `document.querySelector(${JSON.stringify(`[data-sidebar-session-row="${sessionId}"]`)})?.click()`,
  );
  await waitFor(
    () =>
      driver.evaluate(
        `document.querySelector(${JSON.stringify(`[data-sidebar-session-row="${sessionId}"]`)})?.className.includes("active") === true`,
      ),
    30_000,
    `${sessionId} became the active session`,
  );
}


/** Rebuild marker rows inside the main transcript scroller only. */
async function visibleMarkers(sessionId) {
  return driver.evaluate(`(() => {
    const scroller = document.querySelector('[data-session-pane=${JSON.stringify(sessionId)}][data-visible="true"] [data-scroll-owner="transcript"]');
    if (!scroller) return [];
    return Array.from(scroller.querySelectorAll(".transcript-rebuild-row")).map((node) => ({
      checkpointId: node.getAttribute("data-checkpoint-id"),
      mode: node.getAttribute("data-rebuild-mode"),
      savings: node.getAttribute("data-estimate-savings"),
      label: node.querySelector(".transcript-rebuild-label")?.textContent?.trim() ?? null,
    }));
  })()`);
}

/**
 * One full pass over a session: open order, live order while the reply stream
 * is held, settled order, and the durable read behind them.
 */
async function runModeSession({ sessionId, ids, mode }) {
  const evidence = {};
  runResult.phases[mode] = evidence;
  await openSession(sessionId, `${mode} session at open`, ids.legacy[0]);
  const openOrder = await waitForOrder(
    sessionId, ids,
    (order) => order.includes(ids.reply) && order.includes(`mark:${ids.checkpoint}`),
    `${mode}: transcript at open`,
  );
  assert.deepEqual(openOrder, expectedOpenOrder(ids), `${mode}: open order places the mark after the last legacy row`);
  assertMarkPosition(openOrder, ids, `${mode} at open`);
  evidence.atOpen = openOrder;

  // Live: hold the fixture stream after its first delta so the prompt row is
  // rendered while the reply is genuinely unsettled.
  const requestsBefore = fixture.requests.length;
  fixture.holdNext();
  await driver.sendPrompt(NEW_PROMPT);
  await waitFor(() => fixture.requests.length > requestsBefore, 60_000, `${mode}: the new prompt reached the model fixture`);
  let heldOrder = null;
  try {
    heldOrder = await waitForOrder(
      sessionId, ids,
      (order) => order.includes("newPrompt"),
      `${mode}: new prompt row rendered before the reply settles`,
    );
  } finally {
    const release = await fixture.heldRelease();
    release();
  }
  const heldHadReply = heldOrder.includes("reply");
  assert.deepEqual(
    heldOrder.filter((token) => token !== "reply"),
    [...expectedOpenOrder(ids), "newPrompt"],
    `${mode}: while the reply is held, the mark stays before the prompt and every following message`,
  );
  assertMarkPosition(heldOrder.filter((t) => t !== "reply"), ids, `${mode} before reply`);
  evidence.beforeReply = { order: heldOrder, replyAlreadyVisible: heldHadReply };
  await driver.waitForIdle(sessionId, `${mode}: the new turn settled`);

  const settledOrder = await waitForOrder(
    sessionId, ids,
    (order) => order.includes("reply") && order.at(-1) === "reply",
    `${mode}: settled transcript`,
  );
  assert.deepEqual(
    settledOrder,
    [...expectedOpenOrder(ids), "newPrompt", "reply"],
    `${mode}: settled order keeps the mark after the last legacy row`,
  );
  evidence.afterReply = settledOrder;

  // The durable reads behind the DOM: stored stamps were never rewritten,
  // served coordinates stayed normalized, and the windowed main-scope read
  // (the renderer's own open path) carries the same checkpoint stamp.
  const detail = await driver.sessionDetail(sessionId);
  const byId = new Map(detail.messages.map((m) => [m.id, m]));
  assert.equal(byId.get(ids.prompt)?.announceOrder, 1, `${mode}: prompt stamp untouched by the turn`);
  assert.equal(byId.get(ids.reply)?.announceOrder, 2, `${mode}: reply stamp untouched by the turn`);
  assert.equal(byId.get(ids.prompt)?.canonicalCoord, LEGACY_COUNT + 1, `${mode}: prompt coordinate stable after the turn`);
  assert.equal(detail.compaction?.id, ids.checkpoint, `${mode}: the checkpoint is still active after the turn`);
  assert.equal(detail.compaction?.throughCoord, LEGACY_COUNT, `${mode}: the served stamp is stable after the turn`);
  const windowed = await driver.windowedMainSessionDetail(sessionId);
  const windowedById = new Map(windowed.messages.map((m) => [m.id, m]));
  assert.equal(windowed.compaction?.throughCoord, LEGACY_COUNT, `${mode}: the windowed read stamps the last legacy row`);
  assert.equal(
    windowedById.get(ids.prompt)?.canonicalCoord,
    LEGACY_COUNT + 1,
    `${mode}: the windowed read serves the normalized prompt coordinate`,
  );
  evidence.durable = {
    promptStamp: byId.get(ids.prompt)?.announceOrder ?? null,
    replyStamp: byId.get(ids.reply)?.announceOrder ?? null,
    promptCoord: byId.get(ids.prompt)?.canonicalCoord ?? null,
    throughCoord: detail.compaction?.throughCoord ?? null,
    windowedThroughCoord: windowed.compaction?.throughCoord ?? null,
  };
  await waitFor(
    async () => (await visibleMarkers(sessionId)).length > 0,
    30_000,
    `${mode}: the transcript drew the rebuild marker`,
  );
  const markers = await visibleMarkers(sessionId);
  evidence.markers = markers;
  assert.deepEqual(
    markers.map((m) => [m.checkpointId, m.mode]),
    [[ids.checkpoint, mode]],
    `${mode}: exactly one visible ${mode} mark is drawn`,
  );
  return evidence;
}

async function main() {
  tree = requireRunnableTree();
  fixture = await startModelFixture({ answer: FIXTURE_ANSWER });
  const seeded = {};
  for (const mode of MODES) {
    const resultSeed = await seedMixedSession({
      hostBinary: tree.hostBinary,
      modelBaseUrl: fixture.baseUrl,
      mode,
    });
    seeded[mode] = resultSeed;
    runResult.seeded[mode] = {
      sessionId: resultSeed.sessionId,
      checkpoint: resultSeed.ids.checkpoint,
      ...resultSeed.evidence,
    };
  }
  const rendererExceptions = [];

  driver = await createDesktopDriver({ tree, paths, windowKey: "LEGACYREBUILD" });
  await driver.launch();
  try {
    await driver.assertHiddenWindow("desktop startup");
    for (const mode of MODES) {
      runResult.phases[mode] = await runModeSession({ ...seeded[mode], mode });
    }
    // Reopen in place: switch away and back with no new message.
    for (const mode of MODES) {
      const other = MODES.find((m) => m !== mode);
      await clickSessionRow(seeded[other].sessionId);
      await clickSessionRow(seeded[mode].sessionId);
      const order = await waitForOrder(
        seeded[mode].sessionId, seeded[mode].ids,
        (o) => o.includes("reply") && o.at(-1) === "reply",
        `${mode}: transcript after switching back`,
      );
      assert.deepEqual(
        order,
        [...expectedOpenOrder(seeded[mode].ids), "newPrompt", "reply"],
        `${mode}: the mark stays after the last legacy row after switching back`,
      );
      runResult.phases[`${mode}SwitchBack`] = order;
    }
    rendererExceptions.push(...driver.exceptions);
  } finally {
    await driver.stop();
  }

  // Reopen for real: quit and relaunch on the same data dir and profile.
  driver = await createDesktopDriver({ tree, paths, windowKey: "LEGACYREBUILD" });
  await driver.launch();
  try {
    for (const mode of MODES) {
      await openSession(seeded[mode].sessionId, `${mode} session after relaunch`, seeded[mode].ids.legacy[0]);
      const order = await waitForOrder(
        seeded[mode].sessionId, seeded[mode].ids,
        (o) => o.includes("reply") && o.at(-1) === "reply",
        `${mode}: transcript after relaunch`,
      );
      assert.deepEqual(
        order,
        [...expectedOpenOrder(seeded[mode].ids), "newPrompt", "reply"],
        `${mode}: the mark stays after the last legacy row after relaunch`,
      );
      assertMarkPosition(order, seeded[mode].ids, `${mode} after relaunch`);
      runResult.phases[`${mode}Relaunch`] = order;
    }
    rendererExceptions.push(...driver.exceptions);
  } finally {
    await driver.stop();
  }

  assert.deepEqual(rendererExceptions, [], "the renderer raised no exception during the run");
  assert.equal(fixture.failures.length, 0, "the model fixture saw no request it could not answer");
  assert.equal(
    fixture.requests.length,
    MODES.length,
    "exactly one model request per session (the new prompt); seeding and reopening issued none",
  );
  runResult.phases.modelRequests = fixture.requests.length;
}

main()
  .then(() => {
    console.log(
      `RESULT ${JSON.stringify({
        ...captureProvenance({ scenario: SCENARIO, root, tree: tree ?? requireRunnableTree(), paths }),
        status: "PASS",
        evidence: runResult,
      })}`,
    );
  })
  .catch((error) => {
    const failure = error?.stack ? error.stack.split("\n").slice(0, 20).join(" | ") : String(error);
    let provenance = null;
    try {
      provenance = tree ? captureProvenance({ scenario: SCENARIO, root, tree, paths }) : null;
    } catch {
      provenance = null;
    }
    console.error(
      `RESULT ${JSON.stringify({ scenario: SCENARIO, status: "FAIL", reason: failure, provenance, phases: runResult.phases, seeded: runResult.seeded })}`,
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    try {
      await driver?.stop();
    } catch {
      // A failed teardown must not mask the run result.
    }
    try {
      await fixture?.close();
    } catch {
      // Same: the RESULT line is authoritative.
    }
    removeTaskflowWorkspace(paths);
  });
