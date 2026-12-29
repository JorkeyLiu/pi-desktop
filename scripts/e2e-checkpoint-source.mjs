#!/usr/bin/env node
// E2E-COMPACTION-checkpoint-source: the real Desktop build, preload IPC,
// Host SQLite (Rust host-core) and agent sidecar, with one loopback
// OpenAI-compatible SSE fixture as the only model boundary. No real
// provider, paid account, user desktop instance, user profile, or network
// endpoint is touched: all state lives in one temp workspace created by
// `scripts/e2e/taskflow-harness.mjs` (data/profile/home/project), and the
// temp tree is removed unless PI_CHECKPOINT_SOURCE_KEEP=1. The tree is not
// rebuilt by this runner: it executes the build under `apps/desktop/out`
// and this tree's host binary (`tree.hostBinary` from
// `requireRunnableTree(root)`, target/debug or an explicit
// `PI_DESKTOP_HOST_BIN`), passed explicitly to every Host spawn and to the
// desktop driver. Provenance (head, build hashes, host path/sha256) is
// recorded in the RESULT line only — no fingerprint is pinned or asserted,
// so this regression survives rebasing.
//
// The contract under test (the successor of the late-filing counterexample
// in `../pi-desktop-history-study/docs/performance/history-study/outbound/
// outbound-late-checkpoint-probe.mjs`, against the same harness):
//   - A NEW checkpoint filed without a `source` is refused with CONFLICT
//     and writes nothing, even when its anchor row survives.
//   - A checkpoint carrying a proven `source` is accepted while the proven
//     prefix still holds, and is retired by a later scoped delete that
//     covers rows inside its proven prefix.
//   - A checkpoint carrying a source captured BEFORE a covering delete is
//     refused with CONFLICT after the delete (stale/expired proof).
//   - A pre-existing source-less checkpoint already on disk (synthesized
//     here as a raw offline owner-file line, retained on disk) is never
//     projected into the first outgoing model request after a restart:
//     no checkpoint-only witness text and no deleted-turn text crosses the
//     loopback HTTP boundary, while the surviving original messages are
//     retained verbatim.
//   - Such an old session stays usable: a real rendered anchored manual
//     rebuild files a NEW checkpoint carrying a proven source (never a
//     source-less record), after which the next send reaches the fixture
//     model with the survivors and without the legacy witness.
//
// `session.getCompactionSource` shape: with no `throughMessageId` it
// returns exactly `{ messages, compactions, source }`; with
// `throughMessageId` it additionally returns `anchorSource`, the proven
// source at that anchor boundary.
//
// Arms (identical keep/target/later turns; only ordering/source differs):
//   late-unsourced  delete middle turn -> append source-less checkpoint
//   pre-sourced     append sourced checkpoint (anchorSource) -> delete
//   stale-proof     capture anchorSource -> delete -> append with it
//   legacy-polluted target rows already gone; source-less line written
//                   directly to the owner file while the Host is stopped
//   legacy-rebuild  full history plus the same raw legacy line; rebuilt
//                   through the rendered anchored-rebuild action
//   legacy-control  POSITIVE CONTROL: the same raw owner-line format but
//                   carrying a proven source; must be served active and
//                   its witness must cross the wire — proves the legacy
//                   arms' silence is filtering, not an unparsed line.
//
// Runtime shape is symmetric: launch + quit with no sends, then relaunch
// on the same data/profile and take every arm's first send there.
//
// Launch from the repository root of the worktree under test:
//   node scripts/e2e-checkpoint-source.mjs
// `PI_CHECKPOINT_SOURCE_KEEP=1` keeps the temp root;
// `PI_TASKFLOW_BASE_REF` pins the reported base; `PI_DESKTOP_HOST_BIN`
// overrides the host binary. One `RESULT {...}` JSON line carries the
// recorded provenance and per-arm evidence.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Host } from "./e2e/host.mjs";
import { repositoryRoot } from "./e2e/boot.mjs";
import { waitFor } from "./e2e/wait.mjs";
import {
  MANUAL_HYBRID_REBUILD_MODE,
  awaitCheckpoint,
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requestText,
  requireRunnableTree,
  row,
  seedSession,
  sha256,
  startModelFixture,
} from "./e2e/taskflow-harness.mjs";

const SCENARIO = "E2E-COMPACTION-checkpoint-source";
const SUMMARY =
  "[task-flow rebuild: conversation history was rebuilt deterministically from the raw transcript; no model summary was generated]";
const ANSWER = "CKPTSRC-FIXTURE-ANSWER: deterministic fixture answer.";
const at = (ms) => new Date(ms).toISOString();
const retainedMsg = (role, text, off) => ({
  role,
  content: [{ type: "text", text }],
  timestamp: 1_760_000_100_000 + off * 1000,
});

const runResult = { scenario: SCENARIO, arms: {} };
const root = repositoryRoot();
const keep = process.env.PI_CHECKPOINT_SOURCE_KEEP === "1";
const paths = createTaskflowWorkspace("pi-checkpoint-source", keep);

/** One arm's markers, ids, rows, and Case-I-shaped checkpoint record. */
function armSpec(short, label, { includeTargetRows = true } = {}) {
  const m = {
    keepUser: `${label}-KEEP-USER: retained first turn.`,
    keepAssistant: `${label}-KEEP-ASSISTANT: reply of the retained first turn.`,
    targetUser: `${label}-DELETED-USER: middle turn deleted before/after filing.`,
    targetAssistant: `${label}-DELETED-ASSISTANT: deleted reply of the middle turn.`,
    laterUser: `${label}-LATER-USER: retained turn after the deleted one.`,
    laterAssistant: `${label}-LATER-ASSISTANT: reply of the retained later turn.`,
    witness: `${label}-CKPT-WITNESS-ONLY-IN-TAIL-BOUNDARY`,
    ping: `${label}-RESTART-PING: first send after (re)launch.`,
    ping2: `${label}-AFTER-REBUILD-PING: send after the anchored rebuild.`,
  };
  const ids = {
    u1: `${short}-u1`, a1: `${short}-a1`, u2: `${short}-u2`,
    a2: `${short}-a2`, u3: `${short}-u3`, a3: `${short}-a3`,
    ckpt: `${short}-ckpt`,
  };
  const turns = [
    row(ids.u1, "user", m.keepUser, { createdAt: at(1_760_000_001_000) }),
    row(ids.a1, "assistant", m.keepAssistant, { createdAt: at(1_760_000_002_000), responseFinality: "final" }),
  ];
  if (includeTargetRows) {
    turns.push(
      row(ids.u2, "user", m.targetUser, { createdAt: at(1_760_000_003_000) }),
      row(ids.a2, "assistant", m.targetAssistant, { createdAt: at(1_760_000_004_000), responseFinality: "final" }),
    );
  }
  turns.push(
    row(ids.u3, "user", m.laterUser, { createdAt: at(1_760_000_005_000) }),
    row(ids.a3, "assistant", m.laterAssistant, { createdAt: at(1_760_000_006_000), responseFinality: "final" }),
  );
  // The record shape session I of e2e-transcript-delete.mjs proves for an
  // anchored manual rebuild: through/firstKept anchor on the surviving
  // later assistant row, a task-flow retained tail quoting all three
  // turns verbatim, ending with a checkpoint-only boundary entry whose
  // witness marker appears in NO transcript row — so its presence in a
  // captured request proves checkpoint projection, not a surviving quote.
  const checkpointFor = (id, source = null) => ({
    id,
    summary: SUMMARY,
    firstKeptMessageId: ids.a3,
    throughMessageId: ids.a3,
    tokensBefore: 4242,
    retainedTail: [
      retainedMsg("user", m.keepUser, 1), retainedMsg("assistant", m.keepAssistant, 2),
      retainedMsg("user", m.targetUser, 3), retainedMsg("assistant", m.targetAssistant, 4),
      retainedMsg("user", m.laterUser, 5), retainedMsg("assistant", m.laterAssistant, 6),
      retainedMsg("user", `[runtime context notice] ${m.witness}: checkpoint-only boundary entry, present in no transcript row.`, 7),
    ],
    details: {
      strategy: "task_flow",
      rebuildMode: "hybrid",
      taskFlow: {
        version: 1, sourceMessages: 6, projectedMessages: 7,
        preservedUsers: 3, preservedAssistants: 3, droppedThinking: 0,
        toolReceipts: 0, hostedSearchReceipts: 0, delegations: 0,
        skillCalls: 0, askToolCalls: 0, todoWrites: 0,
        droppedMessages: 0, truncatedReceipts: 0,
      },
      retainedTailShape: "task_flow_v1",
      retainedTailMode: "completed_turn",
      generation: 1,
      contextUsage: { version: 1, beforeTokens: 4242, afterTokens: 100, measurement: "estimate" },
    },
    createdAt: at(1_760_000_010_000),
    ...(source ? { source } : {}),
  });
  return { short, label, m, ids, rows: turns, checkpointFor };
}

const ARMS = {
  lateUnsourced: armSpec("ck-late", "CK-LATE"),
  preSourced: armSpec("ck-pre", "CK-PRE"),
  staleProof: armSpec("ck-stale", "CK-STALE"),
  legacyPolluted: armSpec("ck-oldpolluted", "CK-OLDPOLLUTED", { includeTargetRows: false }),
  legacyRebuild: armSpec("ck-oldrebuild", "CK-OLDREBUILD"),
  legacyControl: armSpec("ck-posctl", "CK-POSCTL"),
};

let tree = null;
let fixture = null;
let driver = null;

async function withHost(fn) {
  const host = new Host(tree.hostBinary, paths.dataDir, { quiet: true });
  await host.start();
  try {
    return await fn(host);
  } finally {
    await host.stop();
  }
}

/** Canonical served state: messages scoped separately from compactions. */
async function canonical(sessionId, arm) {
  return withHost(async (host) => {
    const detail = await host.call("session.get", { id: sessionId });
    const sourceRead = await host.call("session.getCompactionSource", { sessionId });
    const s = detail.session ?? detail;
    const messages = s.messages ?? [];
    const text = JSON.stringify(messages);
    const active = s.compaction ?? null;
    return {
      messageIds: messages.map((x) => x.id),
      targetIdsPresent: [arm.ids.u2, arm.ids.a2].filter((id) => messages.some((x) => x.id === id)),
      targetTextsInMessages: text.includes(arm.m.targetUser) || text.includes(arm.m.targetAssistant),
      survivorTextsInMessages:
        text.includes(arm.m.keepUser) && text.includes(arm.m.keepAssistant)
        && text.includes(arm.m.laterUser) && text.includes(arm.m.laterAssistant),
      activeCompactionId: typeof active?.id === "string" ? active.id : null,
      compactionIds: (s.compactions ?? []).map((r) => r?.id).filter((id) => typeof id === "string"),
      sourceChainIds: (sourceRead.compactions ?? []).map((r) => r?.id).filter((id) => typeof id === "string"),
      sourceBaseCheckpointId: sourceRead.source?.baseCheckpointId ?? null,
    };
  });
}

/** The filed owner line for one checkpoint id, or { found: false }. */
function filedRecord(sessionId, checkpointId) {
  const path = join(paths.dataDir, "sessions", `${sessionId}.jsonl`);
  if (!existsSync(path)) return { found: false };
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    for (const c of [parsed?.compaction, parsed?.data, parsed]) {
      if (c && typeof c === "object" && c.id === checkpointId) {
        return {
          found: true,
          type: parsed?.type ?? null,
          throughMessageId: c.throughMessageId ?? null,
          source: c.source ?? null,
          tailHasWitness: JSON.stringify(c.retainedTail ?? []).includes("CKPT-WITNESS"),
        };
      }
    }
  }
  return { found: false };
}

/**
 * Append one raw legacy compaction line directly to the owner file — the
 * offline-synthetic stand-in for a source-less checkpoint an older build
 * already filed. The Host must be stopped; the line is retained on disk.
 */
function appendRawLegacyLine(sessionId, checkpoint) {
  const path = join(paths.dataDir, "sessions", `${sessionId}.jsonl`);
  assert.ok(existsSync(path), `owner file exists for the raw legacy line (${path})`);
  const existing = readFileSync(path, "utf8");
  const prefix = existing === "" || existing.endsWith("\n") ? "" : "\n";
  const line = JSON.stringify({ type: "compaction", ...checkpoint });
  appendFileSync(path, prefix + line + "\n");
  return line;
}

/** Top-level compaction records of one owner file, with their raw lines. */
function ownerCompactionLines(sessionId) {
  const path = join(paths.dataDir, "sessions", `${sessionId}.jsonl`);
  if (!existsSync(path)) return [];
  const out = [];
  for (const raw of readFileSync(path, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(raw); } catch { continue; }
    if (parsed?.type === "compaction") out.push({ raw, record: parsed });
  }
  return out;
}

/**
 * The exact raw line written for one arm is still present byte-for-byte,
 * with the strict record shape a real legacy line carries (the required
 * CompactionRecord fields; `source` absent for the legacy arms, present
 * for the positive control). Guards against a silent pass in which the
 * host merely skipped an unparseable or rewritten line.
 */
function assertExactOwnerLine(sessionId, arm, exactRaw, { sourced }, label) {
  const matches = ownerCompactionLines(sessionId).filter((x) => x.record.id === arm.ids.ckpt);
  assert.equal(matches.length, 1, `${label}: exactly one owner compaction line for ${arm.ids.ckpt}`);
  const { raw, record } = matches[0];
  assert.equal(raw, exactRaw, `${label}: owner line is byte-identical to the line written`);
  assert.equal(record.throughMessageId, arm.ids.a3, `${label}: anchor names the surviving later row`);
  assert.equal(record.firstKeptMessageId, arm.ids.a3, `${label}: firstKept names the surviving later row`);
  assert.equal(typeof record.summary, "string", `${label}: summary present`);
  assert.equal(typeof record.tokensBefore, "number", `${label}: tokensBefore present`);
  assert.equal(typeof record.createdAt, "string", `${label}: createdAt present`);
  assert.ok(JSON.stringify(record.retainedTail ?? []).includes(arm.m.witness),
    `${label}: retained tail carries the checkpoint-only witness`);
  if (sourced) {
    assert.equal(record.source?.throughMessageId, arm.ids.a3, `${label}: control line carries its proven source`);
    assert.ok(typeof record.source?.prefixDigest === "string" && record.source.prefixDigest.length > 0,
      `${label}: control line source carries a prefix digest`);
  } else {
    assert.equal("source" in record && record.source != null, false, `${label}: legacy line is source-less`);
  }
  return { exactLineRetained: true, sourced };
}

const errorCodeOf = (e) => e?.errorCode ?? e?.rpc?.data?.errorCode ?? e?.data?.errorCode ?? null;
const rpcCodeOf = (e) => e?.rpc?.code ?? e?.code ?? null;
const isConflict = (e) => errorCodeOf(e) === "CONFLICT" || rpcCodeOf(e) === 1008;

async function tryAppend(sessionId, checkpoint) {
  try {
    const appended = await withHost((host) =>
      host.call("session.appendCompaction", { sessionId, compaction: checkpoint }, 120_000));
    return {
      accepted: appended?.ok === true,
      errorCode: null,
      returnedId: appended?.compaction?.id ?? null,
      throughCoord: appended?.compaction?.throughCoord ?? null,
    };
  } catch (e) {
    return {
      accepted: false,
      errorCode: errorCodeOf(e),
      rpcCode: rpcCodeOf(e),
      conflict: isConflict(e),
      error: String(e?.message ?? e).slice(0, 300),
    };
  }
}

async function deleteMiddle(sessionId, arm) {
  return withHost((host) => host.call("session.deleteMessagesScoped",
    { sessionId, messageId: arm.ids.u2, scope: "turn" }, 120_000));
}

/** The getCompactionSource contract: bare shape, plus anchored variant. */
async function assertSourceShapes(sessionId, arm, label) {
  const evidence = await withHost(async (host) => {
    const bare = await host.call("session.getCompactionSource", { sessionId });
    const anchored = await host.call("session.getCompactionSource",
      { sessionId, throughMessageId: arm.ids.a3 });
    return { bare, anchored };
  });
  const { bare, anchored } = evidence;
  assert.deepEqual(Object.keys(bare).sort(), ["compactions", "messages", "source"],
    `${label}: unanchored getCompactionSource keeps the original shape`);
  assert.equal("anchorSource" in bare, false,
    `${label}: unanchored read carries no anchorSource`);
  assert.equal(bare.source?.throughMessageId, arm.ids.a3,
    `${label}: unanchored source still ends on the durable tail`);
  assert.deepEqual(Object.keys(anchored).sort(), ["anchorSource", "compactions", "messages", "source"],
    `${label}: anchored read adds exactly anchorSource`);
  assert.equal(anchored.anchorSource?.throughMessageId, arm.ids.a3,
    `${label}: anchorSource is proven at the requested anchor`);
  assert.ok(typeof anchored.anchorSource?.prefixDigest === "string"
    && anchored.anchorSource.prefixDigest.length > 0,
    `${label}: anchorSource carries a prefix digest`);
  assert.ok("baseCheckpointId" in anchored.anchorSource,
    `${label}: anchorSource names the checkpoint in force at the anchor (or null)`);
  return {
    bareSourceThrough: bare.source?.throughMessageId ?? null,
    anchored: {
      throughMessageId: anchored.anchorSource.throughMessageId,
      baseCheckpointId: anchored.anchorSource.baseCheckpointId,
      hasPrefixDigest: typeof anchored.anchorSource.prefixDigest === "string",
    },
  };
}

const sameSource = (a, b) => a?.throughMessageId === b?.throughMessageId
  && a?.prefixDigest === b?.prefixDigest
  && a?.baseCheckpointId === b?.baseCheckpointId;

/** Open one arm in the renderer and take its next send to the fixture. */
async function openAndSend(sessionId, arm, ping, label) {
  await driver.selectSession(sessionId);
  await waitFor(() => driver.evaluate(
    `Boolean(document.querySelector('[data-scroll-owner="transcript"] [data-message-id="${arm.ids.u3}"]'))`
      + ` && Boolean(document.querySelector('.composer-input[contenteditable="true"]'))`),
    60_000, `${arm.label}: ${label} session open with composer`);
  const before = fixture.requests.length;
  await driver.sendPrompt(ping);
  await waitFor(() => fixture.requests.length > before, 60_000, `${arm.label}: ${label} send reached fixture`);
  await driver.waitForIdle(sessionId, `${arm.label}: ${label} send settled`);
  const text = requestText(fixture.requests[before]);
  return {
    requestIndexInRun: before,
    witnessInRequest: text.includes(arm.m.witness),
    targetUserInRequest: text.includes(arm.m.targetUser),
    targetAssistantInRequest: text.includes(arm.m.targetAssistant),
    keepUserInRequest: text.includes(arm.m.keepUser),
    keepAssistantInRequest: text.includes(arm.m.keepAssistant),
    laterUserInRequest: text.includes(arm.m.laterUser),
    laterAssistantInRequest: text.includes(arm.m.laterAssistant),
    pingInRequest: text.includes(ping),
  };
}

/**
 * Real-input click on the rendered anchored-rebuild action ("Rebuild
 * context here") of the later turn's reply — the same manual user path
 * `scripts/e2e-transcript-delete.mjs` session I drives. Never a `.click()`.
 * The probe is scoped to the presented pane (`[data-visible="true"]`):
 * retained panes stay mounted but inert after a switch, and their layout
 * boxes still measure — a document-wide probe would drive the hidden
 * pane's hover/click coordinates into whatever the presented pane paints
 * at that point. Hovering the row reveals the hover-only action bar
 * (`.message-row:hover .message-actions`), then a real CDP press lands
 * on the button centre; the hit-test assertion is unchanged.
 */
async function clickRenderedAnchorRebuild(anchorMessageId, label) {
  const probe = () => driver.evaluate(`(() => {
    const labelOf = (b) => [b.getAttribute("aria-label"), b.title, b.textContent].filter(Boolean).join(" ").trim();
    const centerOf = (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }; };
    const bubble = document.querySelector('[data-session-pane][data-visible="true"] [data-message-id="' + ${JSON.stringify(anchorMessageId)} + '"]');
    const turn = bubble?.closest(".assistant-turn") ?? null;
    let candidate = null;
    let button = null;
    if (turn) {
      button = turn.querySelector(".message-rebuild-menu button")
        || Array.from(turn.querySelectorAll("button")).find((b) => /rebuild context here|在此处重建上下文/i.test(labelOf(b))) || null;
    }
    if (button) {
      const c = centerOf(button);
      if (c.width > 0 && c.height > 0) {
        const inViewport = c.x >= 0 && c.y >= 0 && c.x <= window.innerWidth && c.y <= window.innerHeight;
        const hit = inViewport ? document.elementFromPoint(c.x, c.y) : null;
        const diag = { label: labelOf(button), disabled: button.disabled, center: c, inViewport, hit: hit ? (hit.getAttribute("aria-label") || hit.className || hit.tagName) : null };
        if (!button.disabled && hit && (hit === button || button.contains(hit))) return { found: true, ...diag };
        candidate = diag;
      }
    }
    const turnCenter = turn ? centerOf(turn) : (bubble ? centerOf(bubble) : null);
    return { found: false, candidate, turnCenter, hasTurn: Boolean(turn), hasButton: Boolean(button) };
  })()`);
  const deadline = Date.now() + 30_000;
  let last = null;
  let scrolled = false;
  while (Date.now() < deadline) {
    last = await probe();
    if (last.found) {
      await driver.realClick(last.center.x, last.center.y);
      return { label: last.label, at: last.center };
    }
    if (!scrolled && last.turnCenter) {
      scrolled = true;
      await driver.evaluate(`document.querySelector('[data-session-pane][data-visible="true"] [data-message-id="' + ${JSON.stringify(anchorMessageId)} + '"]')?.scrollIntoView({ block: "center" })`);
      await new Promise((resolve) => setTimeout(resolve, 300));
      continue;
    }
    if (last.turnCenter) {
      const c = last.turnCenter;
      if (c.x >= 0 && c.y >= 0 && c.x <= 2000 && c.y <= 2000) await driver.moveMouse(c.x, c.y).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 350));
    } else {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  assert.fail(`${label}: rendered anchored-rebuild action on ${anchorMessageId} never became measurable and hit-testable at its center (last probe ${JSON.stringify(last)})`);
}

async function main() {
  tree = requireRunnableTree(root);
  runResult.host = { hostBinary: tree.hostBinary, hostBinarySha256: sha256(readFileSync(tree.hostBinary)) };
  const rawLines = {};
  // Recorded-only provenance: no fingerprint is pinned or asserted here.
  runResult.provenance = captureProvenance({ scenario: SCENARIO, root, tree, paths });

  fixture = await startModelFixture({ answer: ANSWER });
  const seeded = {};
  for (const [name, arm] of Object.entries(ARMS)) {
    const s = await seedSession({
      hostBinary: tree.hostBinary, dataDir: paths.dataDir, projectDir: paths.projectDir,
      modelBaseUrl: fixture.baseUrl,
      title: `Checkpoint-source ${name} fixture`, rows: arm.rows,
    });
    seeded[name] = s.sessionId;
    runResult.arms[name] = { sessionId: s.sessionId };
  }

  // --- Arm: late-unsourced — delete first, then file without a source. ---
  {
    const arm = ARMS.lateUnsourced;
    const sessionId = seeded.lateUnsourced;
    await deleteMiddle(sessionId, arm);
    const afterDelete = await canonical(sessionId, arm);
    assert.deepEqual(afterDelete.targetIdsPresent, [], "late: target ids gone before filing");
    assert.equal(afterDelete.targetTextsInMessages, false, "late: target texts gone before filing");
    assert.equal(afterDelete.survivorTextsInMessages, true, "late: survivors intact before filing");
    const append = await tryAppend(sessionId, arm.checkpointFor(arm.ids.ckpt));
    runResult.arms.lateUnsourced.afterDelete = afterDelete;
    runResult.arms.lateUnsourced.append = append;
    assert.equal(append.accepted, false, "late: source-less append after delete must be refused");
    assert.equal(append.conflict, true,
      `late: refusal must be CONFLICT (got errorCode=${append.errorCode} rpcCode=${append.rpcCode})`);
    const filed = filedRecord(sessionId, arm.ids.ckpt);
    runResult.arms.lateUnsourced.filed = filed;
    assert.equal(filed.found, false, "late: refused source-less append wrote no owner line");
    const afterAppend = await canonical(sessionId, arm);
    runResult.arms.lateUnsourced.afterAppend = afterAppend;
    assert.equal(afterAppend.activeCompactionId === arm.ids.ckpt, false, "late: refused record is not active");
    assert.equal(afterAppend.compactionIds.includes(arm.ids.ckpt), false, "late: refused record is not served");
    assert.equal(afterAppend.survivorTextsInMessages, true, "late: survivors intact after the refusal");
  }

  // --- Arm: pre-sourced — proven filing, then a covering delete retires it.
  {
    const arm = ARMS.preSourced;
    const sessionId = seeded.preSourced;
    runResult.arms.preSourced.sourceShapes = await assertSourceShapes(sessionId, arm, "pre");
    const anchored = await withHost((host) => host.call("session.getCompactionSource",
      { sessionId, throughMessageId: arm.ids.a3 }));
    const source = anchored.anchorSource;
    const append = await tryAppend(sessionId, arm.checkpointFor(arm.ids.ckpt, source));
    runResult.arms.preSourced.append = append;
    assert.equal(append.accepted, true, "pre: sourced append over a holding prefix is accepted");
    const filed = filedRecord(sessionId, arm.ids.ckpt);
    runResult.arms.preSourced.filedBeforeDelete = { found: filed.found, source: filed.source ? sameSource(filed.source, source) : null };
    assert.equal(filed.found, true, "pre: sourced checkpoint filed");
    assert.ok(sameSource(filed.source, source), "pre: filed record carries the proven source verbatim");
    const beforeDelete = await canonical(sessionId, arm);
    runResult.arms.preSourced.canonicalBeforeDelete = beforeDelete;
    assert.equal(beforeDelete.activeCompactionId, arm.ids.ckpt, "pre: checkpoint active before delete");
    assert.equal(beforeDelete.survivorTextsInMessages, true, "pre: survivors intact before delete");
    await deleteMiddle(sessionId, arm);
    const afterDelete = await canonical(sessionId, arm);
    runResult.arms.preSourced.canonicalAfterDelete = afterDelete;
    assert.deepEqual(afterDelete.targetIdsPresent, [], "pre: target ids gone after delete");
    assert.equal(afterDelete.targetTextsInMessages, false, "pre: target texts gone after delete");
    assert.equal(afterDelete.activeCompactionId === arm.ids.ckpt, false,
      "pre: covering delete retires the proven checkpoint (not active)");
    assert.equal(afterDelete.compactionIds.includes(arm.ids.ckpt), false,
      "pre: covering delete retires the proven checkpoint (not served)");
    assert.equal(afterDelete.survivorTextsInMessages, true, "pre: survivors intact after delete");
  }

  // --- Arm: stale-proof — proof captured before the delete files after it.
  {
    const arm = ARMS.staleProof;
    const sessionId = seeded.staleProof;
    const anchored = await withHost((host) => host.call("session.getCompactionSource",
      { sessionId, throughMessageId: arm.ids.a3 }));
    const staleSource = anchored.anchorSource;
    assert.ok(staleSource?.prefixDigest, "stale: anchorSource captured before the delete");
    await deleteMiddle(sessionId, arm);
    const afterDelete = await canonical(sessionId, arm);
    assert.deepEqual(afterDelete.targetIdsPresent, [], "stale: target ids gone before filing");
    const append = await tryAppend(sessionId, arm.checkpointFor(arm.ids.ckpt, staleSource));
    runResult.arms.staleProof.afterDelete = afterDelete;
    runResult.arms.staleProof.append = append;
    assert.equal(append.accepted, false, "stale: append with an expired proof must be refused");
    assert.equal(append.conflict, true,
      `stale: refusal must be CONFLICT (got errorCode=${append.errorCode} rpcCode=${append.rpcCode})`);
    const filed = filedRecord(sessionId, arm.ids.ckpt);
    runResult.arms.staleProof.filed = filed;
    assert.equal(filed.found, false, "stale: refused stale-proof append wrote no owner line");
    const afterAppend = await canonical(sessionId, arm);
    assert.equal(afterAppend.compactionIds.includes(arm.ids.ckpt), false, "stale: refused record is not served");
    assert.equal(afterAppend.survivorTextsInMessages, true, "stale: survivors intact after the refusal");
  }

  // --- Arm: legacy-polluted — raw source-less line already on disk. ------
  {
    const arm = ARMS.legacyPolluted;
    const sessionId = seeded.legacyPolluted;
    rawLines.legacyPolluted = appendRawLegacyLine(sessionId, arm.checkpointFor(arm.ids.ckpt));
    runResult.arms.legacyPolluted.ownerLine = assertExactOwnerLine(sessionId, arm, rawLines.legacyPolluted, { sourced: false }, "legacy-polluted");
    const filed = filedRecord(sessionId, arm.ids.ckpt);
    runResult.arms.legacyPolluted.rawLineOnDisk = { found: filed.found, sourceAbsent: filed.source === null, tailHasWitness: filed.tailHasWitness };
    assert.equal(filed.found, true, "legacy-polluted: raw legacy line is on disk");
    assert.equal(filed.source, null, "legacy-polluted: raw line carries no source");
    const before = await canonical(sessionId, arm);
    runResult.arms.legacyPolluted.canonicalBeforeLaunch = before;
    assert.deepEqual(before.messageIds, [arm.ids.u1, arm.ids.a1, arm.ids.u3, arm.ids.a3],
      "legacy-polluted: surviving original messages are intact");
    assert.equal(before.survivorTextsInMessages, true, "legacy-polluted: survivor texts intact");
    assert.equal(before.targetTextsInMessages, false, "legacy-polluted: no target rows were ever seeded");
    // Cold Host read of the very line above: parsed (see positive control)
    // yet filtered from every served role — not merely absent on the wire.
    assert.equal(before.activeCompactionId === arm.ids.ckpt, false, "legacy-polluted: legacy record is not active");
    assert.equal(before.compactionIds.includes(arm.ids.ckpt), false, "legacy-polluted: legacy record is not in the session.get chain");
    assert.equal(before.sourceChainIds.includes(arm.ids.ckpt), false, "legacy-polluted: legacy record is not in the getCompactionSource chain");
    assert.equal(before.sourceBaseCheckpointId === arm.ids.ckpt, false, "legacy-polluted: legacy record is not the checkpoint in force");
  }

  // --- Arm: legacy-rebuild — full history plus the same raw legacy line. -
  {
    const arm = ARMS.legacyRebuild;
    const sessionId = seeded.legacyRebuild;
    rawLines.legacyRebuild = appendRawLegacyLine(sessionId, arm.checkpointFor(arm.ids.ckpt));
    runResult.arms.legacyRebuild.ownerLine = assertExactOwnerLine(sessionId, arm, rawLines.legacyRebuild, { sourced: false }, "legacy-rebuild");
    const filed = filedRecord(sessionId, arm.ids.ckpt);
    runResult.arms.legacyRebuild.rawLineOnDisk = { found: filed.found, sourceAbsent: filed.source === null };
    assert.equal(filed.found, true, "legacy-rebuild: raw legacy line is on disk");
    assert.equal(filed.source, null, "legacy-rebuild: raw line carries no source");
    const before = await canonical(sessionId, arm);
    runResult.arms.legacyRebuild.canonicalBeforeLaunch = before;
    assert.equal(before.survivorTextsInMessages, true, "legacy-rebuild: survivors intact");
    assert.equal(before.targetTextsInMessages, true, "legacy-rebuild: target rows still present as originals");
    assert.equal(before.activeCompactionId === arm.ids.ckpt, false, "legacy-rebuild: legacy record is not active");
    assert.equal(before.compactionIds.includes(arm.ids.ckpt), false, "legacy-rebuild: legacy record is not in the session.get chain");
    assert.equal(before.sourceChainIds.includes(arm.ids.ckpt), false, "legacy-rebuild: legacy record is not in the getCompactionSource chain");
    assert.equal(before.sourceBaseCheckpointId === arm.ids.ckpt, false, "legacy-rebuild: legacy record is not the checkpoint in force");
  }

  // --- Positive control: same raw line format, carrying a proven source. -
  {
    const arm = ARMS.legacyControl;
    const sessionId = seeded.legacyControl;
    const anchored = await withHost((host) => host.call("session.getCompactionSource",
      { sessionId, throughMessageId: arm.ids.a3 }));
    const source = anchored.anchorSource;
    assert.ok(source?.prefixDigest, "legacy-control: anchorSource captured for the raw control line");
    rawLines.legacyControl = appendRawLegacyLine(sessionId, arm.checkpointFor(arm.ids.ckpt, source));
    runResult.arms.legacyControl.ownerLine = assertExactOwnerLine(sessionId, arm, rawLines.legacyControl, { sourced: true }, "legacy-control");
    const before = await canonical(sessionId, arm);
    runResult.arms.legacyControl.canonicalBeforeLaunch = before;
    assert.equal(before.activeCompactionId, arm.ids.ckpt,
      "legacy-control: the same raw line format IS parsed and served active when proven");
    assert.equal(before.compactionIds.includes(arm.ids.ckpt), true, "legacy-control: control in the session.get chain");
    assert.equal(before.sourceChainIds.includes(arm.ids.ckpt), true, "legacy-control: control in the getCompactionSource chain");
    assert.equal(before.sourceBaseCheckpointId, arm.ids.ckpt, "legacy-control: control is the checkpoint in force");
  }

  // --- Electron: real launch -> quit (no sends) -> relaunch on the same
  // data/profile -> every arm's FIRST send in the relaunched runtime. ----
  const rendererExceptions = [];
  driver = await createDesktopDriver({ tree, paths, windowKey: "CKPTSRC" });
  try {
    await driver.launch();
    await driver.assertHiddenWindow("first launch (no sends)");
  } finally {
    rendererExceptions.push(...driver.exceptions);
    await driver.stop();
  }
  driver = null;

  driver = await createDesktopDriver({ tree, paths, windowKey: "CKPTSRC" });
  await driver.launch();
  try {
    await driver.assertHiddenWindow("relaunch on the same data/profile");

    // First send per arm after the relaunch. The legacy witness must never
    // cross the wire; original surviving text must — and the positive
    // control's witness MUST cross it, proving detection is not vacuous.
    for (const [name, arm] of Object.entries(ARMS)) {
      const send = await openAndSend(seeded[name], arm, arm.m.ping, "first send after relaunch");
      runResult.arms[name].firstSendAfterRelaunch = send;
      if (name !== "legacyControl") {
        assert.equal(send.witnessInRequest, false,
          `${name}: checkpoint-only witness must not reach the fixture (${name} first send after relaunch)`);
      }
      assert.ok(send.keepUserInRequest && send.keepAssistantInRequest
        && send.laterUserInRequest && send.laterAssistantInRequest && send.pingInRequest,
        `${name}: survivors + ping must reach the fixture`);
    }
    assert.equal(runResult.arms.legacyControl.firstSendAfterRelaunch.witnessInRequest, true,
      "legacy-control: proven checkpoint tail DOES project (witness on the wire) — the legacy arms' absence is filtering, not detection failure");
    for (const name of ["lateUnsourced", "preSourced", "staleProof", "legacyPolluted"]) {
      const arm = ARMS[name];
      const send = runResult.arms[name].firstSendAfterRelaunch;
      assert.equal(send.targetUserInRequest || send.targetAssistantInRequest, false,
        `${name}: deleted/absent target text must not reach the fixture`);
    }
    // legacy-rebuild: the target turn is still an original message, so its
    // text legitimately reaches the model; only the checkpoint-only
    // witness (asserted above) proves the legacy tail was not projected.
    assert.equal(runResult.arms.legacyRebuild.firstSendAfterRelaunch.targetUserInRequest, true,
      "legacy-rebuild: original target text is retained verbatim before any rebuild");

    // The exact raw lines stay on disk, byte-identical, after relaunch+sends.
    for (const name of ["legacyPolluted", "legacyRebuild"]) {
      const arm = ARMS[name];
      runResult.arms[name].ownerLineAfterRelaunchSend =
        assertExactOwnerLine(seeded[name], arm, rawLines[name], { sourced: false }, name);
    }
    runResult.arms.legacyControl.ownerLineAfterRelaunchSend =
      assertExactOwnerLine(seeded.legacyControl, ARMS.legacyControl, rawLines.legacyControl, { sourced: true }, "legacy-control");

    // Real path: an old session rebuilds through the rendered anchored
    // action and continues. The installed checkpoint must carry a proven
    // source — manual rebuild/undo never file a source-less record.
    {
      const arm = ARMS.legacyRebuild;
      const sessionId = seeded.legacyRebuild;
      // Re-open this arm's session first, as session I of
      // e2e-transcript-delete.mjs does before its anchored rebuild: the
      // last send presented the positive-control arm, and retained panes
      // stay mounted (inert) after a switch. Clicking without re-opening
      // probes the hidden legacy-rebuild pane while the presented
      // control pane's rebuild row covers its button centre. Ownership
      // (no presented secondary plate, visible composer, active sidebar
      // row when mounted) is proven, not mere node presence.
      await driver.selectSession(sessionId);
      await waitFor(
        async () => {
          const ownership = await driver.sessionOwnership(sessionId).catch(() => null);
          if (!ownership || ownership.presentedPlate !== null
            || !ownership.composerVisible || !ownership.transcriptPresent) return false;
          if (ownership.sessionRowPresent && !ownership.sessionRowActive) return false;
          return driver.evaluate(
            `Boolean(document.querySelector('[data-session-pane][data-visible="true"] [data-message-id="${arm.ids.a3}"]'))`);
        },
        60_000, "legacy-rebuild: arm session presented with its anchor row in the visible pane");
      await driver.installCompactionRecorder(sessionId);
      await waitFor(
        () => driver.evaluate(`Boolean(document.querySelector('.composer-input[contenteditable="true"]'))`),
        30_000, "legacy-rebuild: composer ready for the anchored rebuild");
      const eventsBefore = (await driver.compactionEvents()).length;
      const anchorButton = await clickRenderedAnchorRebuild(arm.ids.a3, "legacy-rebuild anchored rebuild");
      const { mark } = await awaitCheckpoint(driver, {
        sinceIndex: eventsBefore,
        strategy: "task_flow",
        mode: MANUAL_HYBRID_REBUILD_MODE,
        label: "legacy-rebuild anchored manual rebuild",
      });
      assert.equal(mark.throughMessageId, arm.ids.a3,
        "legacy-rebuild: the installed mark files through the anchor row");
      await driver.waitForIdle(sessionId, "legacy-rebuild idle after anchored manual rebuild");
      const detail = await driver.sessionDetail(sessionId);
      assert.equal(detail.compaction?.id, mark.id, "legacy-rebuild: installed mark is the durable active checkpoint");
      const filed = filedRecord(sessionId, mark.id);
      runResult.arms.legacyRebuild.rebuild = {
        anchorButton,
        markId: mark.id,
        filedFound: filed.found,
        filedSourceThrough: filed.source?.throughMessageId ?? null,
        filedSourceHasDigest: typeof filed.source?.prefixDigest === "string" && filed.source.prefixDigest.length > 0,
      };
      assert.equal(filed.found, true, "legacy-rebuild: rebuild checkpoint filed in the owner");
      assert.ok(filed.source && typeof filed.source === "object",
        "legacy-rebuild: manual rebuild files a proven source, never source-less");
      assert.equal(filed.source.throughMessageId, arm.ids.a3,
        "legacy-rebuild: rebuild source is proven at the anchor boundary");

      const after = await openAndSend(sessionId, arm, arm.m.ping2, "send after rebuild");
      runResult.arms.legacyRebuild.sendAfterRebuild = after;
      assert.equal(after.witnessInRequest, false,
        "legacy-rebuild: legacy witness stays out of the post-rebuild request");
      assert.ok(after.keepUserInRequest && after.laterUserInRequest && after.pingInRequest,
        "legacy-rebuild: survivors + new ping reach the fixture after the rebuild");
      assert.equal(after.targetUserInRequest, true,
        "legacy-rebuild: original history is fully retained through the rebuild");
    }
    rendererExceptions.push(...driver.exceptions);
  } finally {
    await driver.stop();
  }

  assert.deepEqual(rendererExceptions, [], "the renderer raised no exception during the run");
  assert.equal(fixture.failures.length, 0, "the model fixture saw no request it could not answer");
  assert.equal(fixture.requests.length, 7,
    "exactly seven sends: one first send per arm (incl. positive control) plus the post-rebuild send; launches issued none");
  runResult.modelRequests = fixture.requests.length;
}

main()
  .then(() => {
    console.log(`RESULT ${JSON.stringify({
      ...captureProvenance({ scenario: SCENARIO, root, tree: tree ?? requireRunnableTree(), paths }),
      status: "PASS",
      evidence: runResult,
    })}`);
  })
  .catch((error) => {
    const failure = error?.stack ? error.stack.split("\n").slice(0, 20).join(" | ") : String(error);
    let provenance = null;
    try {
      provenance = tree ? captureProvenance({ scenario: SCENARIO, root, tree, paths }) : null;
    } catch {
      provenance = null;
    }
    console.error(`RESULT ${JSON.stringify({ scenario: SCENARIO, status: "FAIL", reason: failure, provenance, arms: runResult.arms })}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    try { await driver?.stop(); } catch { /* A failed teardown must not mask the run result. */ }
    try { await fixture?.close(); } catch { /* Same: the RESULT line is authoritative. */ }
    removeTaskflowWorkspace(paths);
  });
