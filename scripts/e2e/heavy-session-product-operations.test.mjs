// Pure tests for the opt-in heavy-session operation scenario
// (heavy-session-product-operations.mjs + config flags). No Electron,
// no build: a boundary fake stands in for the desktop driver and
// serves the exact channel shapes the operations module consumes
// (sessionList / sessionGet / sessionDeleteMessages result, sidebar
// menu rects, context-inspector panel, compaction events).

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { OPERATION_ORDER, resolveProductConfig, validateProductConfig } from "./heavy-session-product-config.mjs";
import { awaitSettledSessionSummary, canonicalForkTranscript, isDeletableUserMessage, planOperations, runOperations, runSeedContextRebuild, selectMessageDeleteAnchor, sessionEvidenceReader } from "./heavy-session-product-operations.mjs";
import { withSeedHomeEnv } from "./heavy-session-product-operations.mjs";

const COORDS = { kebab: [10, 10], fork: [20, 20], del: [30, 30], rebuild: [40, 40], undo: [50, 50] };
// Pre-placement panel rect a freshly opened native popover reports
// before its layout pass presents it (retained smoke failure shape).
const COLLAPSED = { rebuild: [900, 700] };
// Same pre-placement hazard for the sidebar row menu: the fork/delete
// items report a collapsed, non-actionable rect until the floating
// menu's layout pass presents it. A press at its centre lands outside
// .sidebar-row-menu, so the outside-pointerdown handler closes the
// menu and no item onClick fires (Sidebar.tsx onPointer).
const COLLAPSED_MENU = [800, 600];
const SEEDED = "seeded-1";

function seedMessages() {
  return [
    { id: "u0", role: "user", content: "first", attachments: [{ kind: "file", name: "note.md", ref: `/data/sessions/${SEEDED}/pasted/note.md`, mimeType: "text/markdown", size: 42 }] },
    { id: "a1", role: "assistant", content: "reply", blocks: [{ type: "tool_call", callId: "call-1", result: { details: { review: { reversible: true } } } }] },
    { id: "u2", role: "user", content: "anchor turn" },
    { id: "a3", role: "assistant", content: "anchor reply", modelSystem: { version: 1, beforeMessageId: "u2", afterMessageId: "u0", messageJson: "{}" }, meta: { revisionRootId: "u2", revisionCount: 2, activeRevision: 2, keep: "yes" } },
    { id: "a4", role: "tool", content: "tool result", blocks: [{ type: "tool_result", toolCallId: "call-1" }] },
  ];
}

// Faithful host fork clone (clone_records_for_fork semantics): remint
// row ids + tool-call ids, remap modelSystem links, strip revision
// meta, force review non-reversible, rewrite pasted-file session dir,
// remap LOCAL parent refs onto the fork producer id, leave EXTERNAL
// parent refs literal (locality = naming a producer in this set).
function forkCloneMessages(messages, flags = {}) {
  const idMap = new Map(messages.map((m, i) => [m.id, `child-row-${i}`]));
  const producers = new Set();
  const prescan = (value) => {
    if (Array.isArray(value)) return value.forEach(prescan);
    if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        if ((k === "callId" || k === "toolCallId") && typeof v === "string") producers.add(v);
        else prescan(v);
      }
    }
  };
  messages.forEach(prescan);
  const toolMap = new Map();
  const remintTool = (id) => {
    if (flags.forkInconsistentTool && toolMap.has(id)) return `${toolMap.get(id)}-again`;
    if (!toolMap.has(id)) toolMap.set(id, `child-${id}`);
    return toolMap.get(id);
  };
  const walk = (value) => {
    if (typeof value === "string") return value.split(`/sessions/${SEEDED}/`).join("/sessions/child-1/");
    if (Array.isArray(value)) return value.map(walk);
    if (value && typeof value === "object") {
      const out = {};
      for (const [k, v] of Object.entries(value)) {
        out[k] =
          (k === "callId" || k === "toolCallId") && typeof v === "string"
            ? remintTool(v)
            : (k === "parentToolCallId" || k === "nestedParentToolCallId") &&
                typeof v === "string" &&
                producers.has(v)
              ? remintTool(v)
              : walk(v);
      }
      return out;
    }
    return value;
  };
  return messages.map((m, i) => {
    const row = walk(JSON.parse(JSON.stringify(m)));
    row.id = idMap.get(m.id);
    if (row.modelSystem) {
      for (const k of ["beforeMessageId", "afterMessageId"]) {
        if (k in row.modelSystem) row.modelSystem[k] = idMap.get(row.modelSystem[k]) ?? row.modelSystem[k];
      }
    }
    if (row.meta) { delete row.meta.revisionRootId; delete row.meta.revisionCount; delete row.meta.activeRevision; }
    for (const block of row.blocks ?? []) {
      if (block?.type === "tool_call" && block.result?.details?.review) block.result.details.review.reversible = false;
    }
    if (flags.forkAlterContent && i === 3) row.content = "anchor reply TAMPERED";
    return row;
  });
}

class FakeDriver {
  constructor({ messages = seedMessages(), flags = {} } = {}) {
    this.flags = flags;
    this.calls = 0;
    this.clicks = [];
    this.sessions = new Map([[SEEDED, { id: SEEDED, messages: messages.map((m) => ({ ...m })), compaction: null }]]);
    this.activeId = SEEDED;
    this.menuOpen = false;
    this.menuProbes = 0;
    this.menuPresented = false;
    this.deleteArmed = false;
    this.inspectorOpen = false;
    this.panelPresented = false;
    this.panelProbes = 0;
    this.events = [];
    this.panelStatus = null;
    this.rebuildClicked = false;
    this.rebuildDone = false;
    this.undoDone = false;
    this.modelRequests = 0;
  }

  rect(cx, cy, extra = {}) {
    return { present: true, cx, cy, inViewport: true, armed: null, disabled: false, ...extra };
  }

  async evaluate(script) {
    this.calls += 1;
    const s = String(script);
    if (s.includes("fork-session")) {
      if (!this.menuOpen) return { present: false };
      this.menuProbes += 1;
      if (this.flags.menuPreplacement && !this.menuPresented && this.menuProbes < 6) {
        return this.rect(...COLLAPSED_MENU, { actionable: false });
      }
      this.menuPresented = true;
      // Product: fork item is disabled while its session is running
      // (Sidebar.tsx data-action="fork-session" disabled={running}).
      return this.rect(...COORDS.fork, { actionable: true, disabled: this.flags.menuItemDisabled === true });
    }
    if (s.includes("delete-session")) {
      if (!this.menuOpen) return { present: false };
      this.menuProbes += 1;
      if (this.flags.menuPreplacement && !this.menuPresented && this.menuProbes < 6) {
        return this.rect(...COLLAPSED_MENU, { actionable: false });
      }
      this.menuPresented = true;
      return this.rect(...COORDS.del, { actionable: true, armed: this.deleteArmed ? "true" : null });
    }
    if (s.includes("context-inspector-rebuild-action")) {
      if (!this.inspectorOpen) return { present: false };
      // Fresh panel after fork navigation: unpresented until the
      // layout pass settles (modeled as the third evaluate probe).
      this.panelProbes += 1;
      if (this.flags.freshPanelUnpresented && this.panelProbes < 3 && !this.panelPresented) {
        return this.rect(...COLLAPSED.rebuild, { actionable: false });
      }
      this.panelPresented = true;
      return this.rect(...COORDS.rebuild, { actionable: true, disabled: this.rebuildClicked && !this.rebuildDone });
    }
    if (s.includes("context-inspector-undo-action")) return this.inspectorOpen ? this.rect(...COORDS.undo) : { present: false };
    if (s.includes("session-menu")) return this.sessions.has(SEEDED) ? this.rect(...COORDS.kebab) : { present: false };
    if (s.includes("data-rebuild-state")) return this.rebuildClicked && !this.rebuildDone ? "queued" : "idle";
    if (s.includes('[data-scroll-owner="transcript"]')) return true;
    return null;
  }

  async realClick(x, y) {
    this.calls += 1;
    this.clicks.push([x, y]);
    const at = (c) => x === c[0] && y === c[1];
    // Outside pointerdown on an unpresented popover: the production
    // handler closes the inspector and the press reaches no action.
    if (this.inspectorOpen && !this.panelPresented && at(COLLAPSED.rebuild)) {
      this.inspectorOpen = false;
      return;
    }
    if (at(COORDS.kebab)) { this.menuOpen = true; this.menuProbes = 0; this.menuPresented = false; return; }
    // Outside pointerdown on an unpresented row menu: the production
    // handler closes the menu and the press reaches no item onClick.
    // (Menu closure alone therefore never proves an item fired.)
    if (this.menuOpen && !this.menuPresented && at(COLLAPSED_MENU)) {
      this.menuOpen = false;
      return;
    }
    if (at(COORDS.fork)) {
      const source = this.sessions.get(SEEDED);
      const cloned = forkCloneMessages(source.messages, this.flags);
      const rows = this.flags.forkShort ? cloned.slice(0, -1) : cloned;
      this.sessions.set("child-1", { id: "child-1", messages: rows, compaction: null });
      this.activeId = "child-1";
      this.menuOpen = false;
      return;
    }
    if (at(COORDS.del)) {
      if (!this.deleteArmed) { this.deleteArmed = true; return; }
      this.sessions.delete(SEEDED);
      this.activeId = this.sessions.has("child-1") ? "child-1" : null;
      this.menuOpen = false;
      this.deleteArmed = false;
      return;
    }
    if (at(COORDS.rebuild)) {
      this.rebuildClicked = true;
      this.panelStatus = "queued";
      this.events.push({ type: "compaction_start", strategy: "task_flow", reason: "manual", ok: true });
      if (!this.flags.rebuildNoEnd) {
        const rebuildMode = this.flags.rebuildMode ?? "hybrid";
        const mark = { id: "rebuild-1", rebuildMode, throughMessageId: "tail-1" };
        this.events.push({ type: "compaction_end", strategy: "task_flow", reason: "manual", ok: true, mark });
        const session = this.sessions.get(SEEDED);
        if (this.flags.rebuildRemintsIds) {
          session.messages = session.messages.map((m, i) => ({ ...m, id: `reminted-${i}` }));
        }
        session.compaction = { id: "rebuild-1", details: { strategy: "task_flow", rebuildMode, throughMessageId: "tail-1" } };
        this.rebuildDone = true;
        this.panelStatus = "done";
      }
      return;
    }
    if (at(COORDS.undo)) {
      if (!this.flags.undoSilent) {
        this.events.push({ type: "compaction_start", strategy: "context_restore", reason: "manual", ok: true });
      }
      if (this.flags.undoRefused) {
        // Safe-budget refusal: terminal ok:false, nothing appended,
        // rebuild stays installed (retained standard-run shape).
        this.events.push({
          type: "compaction_end", reason: "manual", strategy: "context_restore", ok: false, mark: null,
          error: {
            code: this.flags.undoRefusedCode ?? "CONTEXT_COMPACTION_FAILED",
            message: this.flags.undoRefusedMessage ??
              "Context undo was refused: the restored context would exceed the safe model budget; run a context rebuild first",
          },
        });
        this.panelStatus = "refused";
        return;
      }
      const session = this.sessions.get(SEEDED);
      session.compaction = { id: "restore-1", details: { strategy: "context_restore", undoOf: "rebuild-1" } };
      if (!this.flags.undoSilent) {
        const mark = { id: "restore-1" };
        this.events.push({ type: "compaction_end", strategy: "context_restore", reason: "manual", ok: true, mark });
        this.undoDone = true;
        this.panelStatus = "undone";
      }
    }
  }

  async invoke(channelExpression, payload) {
    this.calls += 1;
    const channel = String(channelExpression);
    if (channel.includes("sessionList")) {
      return { sessions: [...this.sessions.keys()].map((id) => ({ id })) };
    }
    if (channel.includes("sessionGet")) {
      const session = this.sessions.get(payload?.id);
      if (!session) {
        // Real host shape for a gone session: { session: null }
        // (proven against the retained smoke4 store), not a throw.
        return { session: null };
      }
      (this.getCalls ??= []).push({ id: payload?.id, payload: { ...payload } });
      if (this.flags.mutateSourceAfterChildMeta && payload?.id === "child-1" && !this._mutatedSource) {
        this._mutatedSource = true;
        const src = this.sessions.get(SEEDED);
        if (src?.messages?.[3]) src.messages[3] = { ...src.messages[3], content: "anchor reply MUTATED mid-compare" };
      }
      if (this.flags.slowChildRead && payload?.id === "child-1" && payload?.messageLimit > 1 && !this._slowChildDone) {
        this._slowChildDone = true;
        // Artificially slow harness verification read: must land in
        // verificationMs, never in fork operation phases.
        await new Promise((resolve) => setTimeout(resolve, 400));
      }
      // Faithful legacy physical paging (host clamp 1000, tail window
      // by default, messageBefore = physical end). An absent
      // messageLimit is the old unbounded form — retained here only
      // so a regression to it is observable via getCalls.
      const total = session.messages.length;
      const limit = payload?.messageLimit ? Math.min(payload.messageLimit, 1000) : total;
      const before = payload?.messageBefore !== undefined ? Math.min(payload.messageBefore, total) : total;
      const start = Math.max(0, before - limit);
      const isTail = before >= total;
      const served = session.messages.slice(start, before).map((m) => ({ ...m }));
      const compactions = isTail && session.compaction ? [session.compaction] : [];
      return { session: {
        id: session.id,
        messageCount: total,
        messages: served,
        messageStart: start,
        messageEnd: before,
        hasMoreBefore: start > 0,
        hasMoreAfter: before < total,
        compaction: isTail ? session.compaction : null,
        ...(compactions.length ? { compactions } : {}),
      } };
    }
    if (channel.includes("sessionDeleteMessages")) {
      const session = this.sessions.get(payload.sessionId);
      const index = session.messages.findIndex((m) => m.id === payload.messageId);
      assert.ok(index >= 0, "anchor present in fake");
      let end = index + 1;
      while (end < session.messages.length && session.messages[end].role !== "user") end += 1;
      const deletedIds = session.messages.slice(index, end).map((m) => m.id);
      let kept = session.messages.filter((_, i) => i < index || i >= end);
      if (this.flags.deleteExtraRow && kept.length > end - index) {
        // Remove one survivor beyond the reported turn without
        // reporting it: the operations module must catch this.
        kept = kept.filter((_, i) => i !== end - index);
      }
      session.messages = kept;
      return { ok: true, sessionId: payload.sessionId, deletedIds, keptCount: kept.length, lastSeq: kept.length };
    }
    throw new Error(`unexpected channel in fake: ${channel}`);
  }

  async selectSession(id) {
    this.calls += 1;
    this.activeId = id;
    // A session switch re-derives the panel (production behavior):
    // presentation resets on navigation.
    this.panelPresented = false;
    this.panelProbes = 0;
  }
  async openContextInspector() { this.calls += 1; this.inspectorOpen = true; }
  async contextModePanel() {
    this.calls += 1;
    return {
      open: this.inspectorOpen ? "true" : "false",
      // Unified manual contract: no rebuild-mode chooser is rendered and
      // no mode is selected; manual rebuild is the single hybrid action.
      chooserPresent: false,
      segmentCount: 0,
      mode: null,
      checked: [],
      hint: null,
      rebuildDisabled: this.rebuildClicked && !this.rebuildDone,
      undoDisabled: !this.rebuildDone || this.undoDone,
      rebuilding: this.rebuildClicked && !this.rebuildDone,
      undoing: false,
      status: this.panelStatus,
    };
  }
  async assertNoContextRebuildChooser(label) {
    this.calls += 1;
    const panel = await this.contextModePanel();
    assert.equal(panel.chooserPresent, false, `${label}: fake panel renders no rebuild-mode chooser`);
    assert.equal(panel.segmentCount, 0, `${label}: fake panel renders no projection options`);
    assert.equal(panel.mode, null, `${label}: fake panel reports no selected rebuild mode`);
    return panel;
  }
  async compactionEvents() { this.calls += 1; return [...this.events]; }
  async agentStatus(id) {
    this.calls += 1;
    if (!this.sessions.has(id)) { const e = new Error("no such session"); e.code = "NOT_FOUND"; throw e; }
    return { isRunning: false };
  }
  async sessionOwnership(id) {
    this.calls += 1;
    return {
      presentedPlate: null,
      composerPresent: true,
      composerVisible: true,
      transcriptPresent: true,
      sessionRowPresent: this.sessions.has(id),
      sessionRowActive: this.activeId === id,
    };
  }
}

const listSessionIds = async (driver) =>
  (await driver.invoke("window.piDesktop.channels.invoke.sessionList")).sessions.map((s) => s.id);

function opsConfig(operations, extra = {}) {
  return { operations, opDeadlineMs: 1_500, opFeedbackMs: 500, seedRows: 5, seedTargetBytes: 12_345, ...extra };
}

async function runAll(driver, { seedRows = seedMessages(), operations = OPERATION_ORDER, configExtra = {} } = {}) {
  return runOperations({
    driver,
    sessionId: SEEDED,
    listSessionIds,
    seedRows,
    config: opsConfig(operations, configExtra),
    modelRequestCount: () => driver.modelRequests,
  });
}

test("config: operations are opt-in, ordered, and legacy configs stay valid", () => {
  assert.deepEqual(resolveProductConfig(["--mode", "smoke"]).operations, []);
  assert.deepEqual(resolveProductConfig(["--mode", "smoke", "--operations"]).operations, OPERATION_ORDER);
  assert.deepEqual(
    resolveProductConfig(["--mode", "smoke", "--op-delete-session", "--op-fork"]).operations,
    ["fork", "deleteSession"],
  );
  const legacy = resolveProductConfig(["--mode", "smoke"]);
  delete legacy.operations;
  delete legacy.opDeadlineMs;
  validateProductConfig(legacy);
});

test("config: sustained+operations and bad op deadline are rejected", () => {
  assert.throws(() => resolveProductConfig(["--mode", "sustained", "--operations"]), /sustained/);
  assert.throws(() => resolveProductConfig(["--mode", "smoke", "--operations", "--op-deadline-ms", "10"]), /--op-deadline-ms/);
});

test("plan: deleteSession is last, rebuildUndo precedes messageDelete", () => {
  const plan = planOperations({ operations: [...OPERATION_ORDER].reverse(), opDeadlineMs: 999 });
  assert.deepEqual(plan.operations, OPERATION_ORDER);
  assert.equal(plan.operations.at(-1), "deleteSession");
  assert.ok(plan.operations.indexOf("rebuildUndo") < plan.operations.indexOf("messageDelete"));
  assert.equal(plan.budgetKind, "diagnostic");
});

test("happy path: all four operations pass with durable invariants", async () => {
  const driver = new FakeDriver();
  const result = await runAll(driver);
  assert.equal(result.status, "PASS", JSON.stringify(result.ops, null, 2));
  assert.deepEqual(result.ops.map((o) => o.name), OPERATION_ORDER);
  for (const op of result.ops) {
    assert.equal(op.ok, true, op.error);
    const { actionAt, feedbackAt, authoritativeAt, usableAt } = op.phases;
    assert.ok(actionAt <= feedbackAt && feedbackAt <= authoritativeAt && authoritativeAt <= usableAt, `${op.name} phase order`);
    assert.equal(op.budgetKind, "diagnostic");
    assert.ok(op.workload.returnedBytes > 0, `${op.name} returned bytes`);
  }
  const [fork, rebuild, messageDelete, del] = result.ops;
  assert.equal(fork.invariants.childMessageCount, 5);
  assert.equal(fork.invariants.sourceHashUnchanged, true);
  assert.equal(fork.invariants.canonicalEqual, true);
  assert.equal(fork.invariants.contentSignaturesEqual, true);
  assert.equal(fork.invariants.normalization.messageIdsReminted, 5);
  assert.equal(fork.invariants.normalization.toolCallIdsReminted, 1);
  assert.equal(fork.layer, "renderer-ui");
  assert.equal(messageDelete.layer, "host-ipc");
  assert.equal(messageDelete.invariants.rendererUserPath, false);
  assert.equal(rebuild.invariants.rebuildMarkId, "rebuild-1");
  assert.equal(rebuild.invariants.rebuildMode, "hybrid", "manual panel rebuild strictly records the hybrid projection");
  assert.equal(rebuild.invariants.undoOf, "rebuild-1");
  assert.equal(rebuild.invariants.modelRequestsDuringRebuildUndo, 0);
  assert.equal(rebuild.invariants.rowIdsUnchangedByRebuild, true);
  assert.equal(rebuild.invariants.rowIdsUnchangedByUndo, true);
  assert.equal(rebuild.invariants.targetSessionId, SEEDED);
  assert.equal(messageDelete.invariants.targetSessionId, SEEDED);
  assert.equal(messageDelete.invariants.anchorSource, "current-authoritative-read");
  assert.equal(fork.invariants.targetSessionId, SEEDED);
  assert.equal(del.invariants.targetSessionId, SEEDED);
  assert.deepEqual(messageDelete.invariants.deletedIds, ["u2", "a3", "a4"]);
  assert.equal(messageDelete.workload.rowsAfter, 2);
  assert.equal(del.invariants.forkChildSurvives, true);
  assert.equal(del.invariants.lingeringRun, false);
  assert.equal(driver.sessions.has(SEEDED), false);
  assert.equal(driver.sessions.has("child-1"), true);
});

test("red: rebuild queued but never completed fails; undo not attempted; rest skipped", async () => {
  const driver = new FakeDriver({ flags: { rebuildNoEnd: true } });
  const result = await runAll(driver);
  assert.equal(result.status, "FAIL");
  const rebuild = result.ops.find((o) => o.name === "rebuildUndo");
  assert.equal(rebuild.ok, false);
  assert.match(rebuild.error, /timeout waiting for manual hybrid rebuild completed/);
  assert.equal(driver.clicks.some(([x, y]) => x === COORDS.undo[0] && y === COORDS.undo[1]), false, "undo never clicked");
  for (const name of ["messageDelete", "deleteSession"]) {
    const op = result.ops.find((o) => o.name === name);
    assert.equal(op.skipped, "skipped-after-failure");
  }
  assert.equal(driver.sessions.has(SEEDED), true);
});

test("red: fork child with fewer rows fails the fork invariant", async () => {
  const driver = new FakeDriver({ flags: { forkShort: true } });
  const result = await runAll(driver, { operations: ["fork"] });
  assert.equal(result.status, "FAIL");
  assert.match(result.ops[0].error, /fork-child-row-count-mismatch/);
});

// Regression (real smoke failure, row 1): the UiMessage projection's
// top-level `toolCallId` is derived from the reminted block callId, so
// it is part of the documented remint whitelist. `parentToolCallId`
// naming a LOCAL producer is remapped by clone_records_for_fork onto
// the fork producer id; an EXTERNAL parent (no producer in the set)
// stays literal. Both halves are proven here, plus the rejections.
test("canonical fork: top-level toolCallId remint normalizes, local parentToolCallId remaps", () => {
  const sourceMessages = [
    { id: "u0", role: "user", content: "go" },
    { id: "task-0", role: "tool", content: "result", toolCallId: "call-9", toolName: "Task", parentToolCallId: "call-9" },
  ];
  const childMessages = [
    { id: "child-row-0", role: "user", content: "go" },
    { id: "child-row-1", role: "tool", content: "result", toolCallId: "child-call-9", toolName: "Task", parentToolCallId: "child-call-9" },
  ];
  const res = canonicalForkTranscript({
    sourceMessages, childMessages, sourceCompactions: [], childCompactions: [],
    sourceSessionId: "src", childSessionId: "child",
  });
  assert.equal(res.equal, true, JSON.stringify(res.canonicalSource.messages[1]));
  assert.equal(res.notes.parentToolCallIdsRemapped, 1);
});

test("canonical fork: a child whose local parentToolCallId was left stale fails", () => {
  const sourceMessages = [
    { id: "task-0", role: "tool", content: "result", toolCallId: "call-9", parentToolCallId: "call-9" },
  ];
  const childMessages = [
    { id: "child-row-0", role: "tool", content: "result", toolCallId: "child-call-9", parentToolCallId: "call-9" },
  ];
  const res = canonicalForkTranscript({
    sourceMessages, childMessages, sourceCompactions: [], childCompactions: [],
    sourceSessionId: "src", childSessionId: "child",
  });
  assert.equal(res.equal, false);
});

test("canonical fork: external parent stays literal; rewriting it to a fork id fails", () => {
  const sourceMessages = [
    { id: "task-0", role: "tool", content: "result", toolCallId: "call-9" },
    { id: "orphan", role: "assistant", content: "x", parentToolCallId: "call-ext", nestedParentToolCallId: "call-ext-2" },
  ];
  const faithful = [
    { id: "child-row-0", role: "tool", content: "result", toolCallId: "child-call-9" },
    { id: "child-row-1", role: "assistant", content: "x", parentToolCallId: "call-ext", nestedParentToolCallId: "call-ext-2" },
  ];
  const ok = canonicalForkTranscript({
    sourceMessages, childMessages: faithful, sourceCompactions: [], childCompactions: [],
    sourceSessionId: "src", childSessionId: "child",
  });
  assert.equal(ok.equal, true, JSON.stringify(ok.canonicalSource.messages[1]));
  assert.equal(ok.notes.parentToolCallIdsRemapped, 0);
  const rewired = structuredClone(faithful);
  rewired[1].parentToolCallId = "child-call-9";
  const bad = canonicalForkTranscript({
    sourceMessages, childMessages: rewired, sourceCompactions: [], childCompactions: [],
    sourceSessionId: "src", childSessionId: "child",
  });
  assert.equal(bad.equal, false);
});

test("red: fork child with tampered content but correct row count fails canonical equivalence", async () => {
  const driver = new FakeDriver({ flags: { forkAlterContent: true } });
  const result = await runAll(driver, { operations: ["fork"] });
  assert.equal(result.status, "FAIL");
  assert.match(result.ops[0].error, /fork-canonical-mismatch/);
});

test("red: fork child with inconsistent tool-call remint fails canonical equivalence", async () => {
  const driver = new FakeDriver({ flags: { forkInconsistentTool: true } });
  const result = await runAll(driver, { operations: ["fork"] });
  assert.equal(result.status, "FAIL");
  assert.match(result.ops[0].error, /fork-canonical-mismatch/);
});

test("red: message delete removing an unreported row fails survivor equality", async () => {
  const messages = [...seedMessages(), { id: "u5", role: "user", content: "tail turn" }, { id: "a6", role: "assistant", content: "tail reply" }];
  const driver = new FakeDriver({ messages, flags: { deleteExtraRow: true } });
  const result = await runAll(driver, { seedRows: seedMessages(), operations: ["messageDelete"] });
  assert.equal(result.status, "FAIL");
  assert.match(result.ops[0].error, /message-delete-survivors-mismatch|kept-count/);
});

test("anchor selection: last independent top-level user in the current read, never seed ids or steering/child rows", () => {
  const rows = [
    { id: "u-top", role: "user" },
    { id: "a1", role: "assistant" },
    { id: "u-steer", role: "user", steering: true },
    { id: "u-child", role: "user", parentToolCallId: "call-x" },
    { id: "u-nested", role: "user", nestedParentToolCallId: "call-y" },
    { id: "u-agent", role: "user", sessionMessage: { fromSessionId: "other" } },
    { id: "a2", role: "assistant" },
  ];
  assert.equal(isDeletableUserMessage(rows[0]), true);
  assert.equal(isDeletableUserMessage(rows[2]), false);
  assert.equal(isDeletableUserMessage(rows[3]), false);
  assert.equal(isDeletableUserMessage(rows[4]), false);
  assert.equal(isDeletableUserMessage(rows[5]), false);
  const picked = selectMessageDeleteAnchor(rows);
  assert.equal(picked.row.id, "u-top");
  assert.equal(picked.index, 0);
  assert.equal(selectMessageDeleteAnchor([{ id: "a", role: "assistant" }]), null);
});

test("smoke-seed shape: no user seed rows still deletes via live top-level user from current read", async () => {
  // Mirrors the fitted smoke seed: zero user seed rows. The anchor
  // must come from the live canonical transcript, not seedRows.
  const driver = new FakeDriver();
  const seedRowsNoUsers = seedMessages().filter((m) => m.role !== "user");
  const result = await runAll(driver, { seedRows: seedRowsNoUsers, operations: ["messageDelete"] });
  assert.equal(result.status, "PASS", JSON.stringify(result.ops, null, 2));
  assert.equal(result.ops[0].invariants.anchorId, "u2");
  assert.equal(result.ops[0].invariants.anchorSource, "current-authoritative-read");
});

test("fork activation + remint: later ops re-target the planned source, never the fork child", async () => {
  const driver = new FakeDriver();
  const result = await runAll(driver);
  assert.equal(result.status, "PASS", JSON.stringify(result.ops, null, 2));
  // Fork UI activation presents the child; rebuild/messageDelete must
  // have navigated back to the seeded source and acted there.
  assert.equal(driver.activeId, "child-1", "delete of source falls back to child presentation");
  assert.equal(driver.sessions.has(SEEDED), false, "planned source was the deleted one");
  assert.equal(driver.sessions.get("child-1").messages.length, 5, "fork child rows untouched by source ops");
});

test("red: rebuild that rematerializes row ids fails instead of masking an identity bug", async () => {
  const driver = new FakeDriver({ flags: { rebuildRemintsIds: true } });
  const result = await runAll(driver, { operations: ["rebuildUndo"] });
  assert.equal(result.status, "FAIL");
  assert.match(result.ops[0].error, /rebuild-rematerialized-row-ids/);
});

// Regression (retained smoke failure): after fork navigation back to
// the source, the freshly opened inspector is unpresented until its
// layout pass settles. Clicking the pre-placement rect lands outside
// the popover, closes it, and reaches no production action (no
// compaction event, no toast, panel closed in the failure screenshot).
// The op must settle on the actionable region and click there, once.
test("fresh panel after fork navigation: settle before clicking rebuild, exactly one real click", async () => {
  const driver = new FakeDriver({ flags: { freshPanelUnpresented: true } });
  const result = await runAll(driver, { operations: ["fork", "rebuildUndo"] });
  assert.equal(result.status, "PASS", JSON.stringify(result.ops, null, 2));
  const rebuildClicks = driver.clicks.filter(([x, y]) => x === COORDS.rebuild[0] && y === COORDS.rebuild[1]);
  assert.equal(rebuildClicks.length, 1, "rebuild clicked exactly once at the settled rect");
  assert.equal(driver.clicks.some(([x, y]) => x === COLLAPSED.rebuild[0] && y === COLLAPSED.rebuild[1]), false, "collapsed rect never clicked");
  const rebuild = result.ops.find((o) => o.name === "rebuildUndo");
  assert.equal(rebuild.invariants.subPhases.rebuild.feedback.observed, true);
  assert.equal(rebuild.invariants.subPhases.undo.feedback.observed, true);
});

// Regression (ops300 fork failure shape; root cause for that run
// remains unproven): the sidebar row menu's fork item is present at
// its pre-placement rect before the floating menu settles. The old
// presence-only clickMenuItem pressed that rect once; in the fake
// (mirroring Sidebar's outside-pointerdown) that press only closes
// the menu, creates no session, and the op then waits the full
// deadline for a child that never appears. The shared menu seam must
// settle via waitSettledActionable (present, in viewport, hit-tested
// actionable, enabled) and press the settled rect exactly once; the
// outcome proof stays the durable child + canonical equality, and
// the recorded feedback stays truthfully "menu item present".
test("row menu pre-placement: settle before clicking fork, exactly one real click at the settled rect", async () => {
  const driver = new FakeDriver({ flags: { menuPreplacement: true } });
  const result = await runAll(driver, { operations: ["fork"] });
  assert.equal(result.status, "PASS", JSON.stringify(result.ops, null, 2));
  const forkClicks = driver.clicks.filter(([x, y]) => x === COORDS.fork[0] && y === COORDS.fork[1]);
  assert.equal(forkClicks.length, 1, "fork clicked exactly once at the settled rect");
  assert.equal(driver.clicks.some(([x, y]) => x === COLLAPSED_MENU[0] && y === COLLAPSED_MENU[1]), false, "pre-placement rect never clicked");
  const fork = result.ops[0];
  assert.equal(fork.invariants.feedback.observed, true, "menu-present feedback preserved (presence only, not ingress)");
  assert.equal(fork.invariants.canonicalEqual, true);
  assert.equal(driver.sessions.has("child-1"), true, "durable child created by the settled click");
});

test("row menu pre-placement: delete-session settles on the same shared seam", async () => {
  const driver = new FakeDriver({ flags: { menuPreplacement: true } });
  const result = await runAll(driver, { operations: ["deleteSession"] });
  assert.equal(result.status, "PASS", JSON.stringify(result.ops, null, 2));
  assert.equal(driver.clicks.some(([x, y]) => x === COLLAPSED_MENU[0] && y === COLLAPSED_MENU[1]), false, "pre-placement rect never clicked");
  const delClicks = driver.clicks.filter(([x, y]) => x === COORDS.del[0] && y === COORDS.del[1]);
  assert.equal(delClicks.length, 2, "arm + confirm, each once at the settled rect");
  assert.equal(driver.sessions.has(SEEDED), false);
});

// A disabled fork item (product: disabled while the session runs)
// must never be pressed: settling times out inside the bounded
// feedback probe and the op fails without any fork-rect click.
test("red: disabled fork menu item is never clicked and fails within the probe budget", async () => {
  const driver = new FakeDriver({ flags: { menuItemDisabled: true } });
  const result = await runAll(driver, { operations: ["fork"] });
  assert.equal(result.status, "FAIL", JSON.stringify(result.ops, null, 2));
  assert.match(result.ops[0].error, /timeout waiting for fork menu item settled actionable/);
  assert.equal(driver.clicks.some(([x, y]) => x === COORDS.fork[0] && y === COORDS.fork[1]), false, "disabled item never clicked");
  assert.equal(driver.sessions.has("child-1"), false, "no child fabricated from a disabled press");
});

test("red: undo completing without operation-specific feedback fails instead of trusting status text", async () => {
  const driver = new FakeDriver({ flags: { undoSilent: true } });
  const result = await runAll(driver, { operations: ["rebuildUndo"] });
  assert.equal(result.status, "FAIL");
  const rebuild = result.ops.find((o) => o.name === "rebuildUndo");
  assert.match(rebuild.error, /undo-ui-feedback-not-observed/);
  assert.equal(rebuild.invariants.subPhases.undo.feedback.observed, false);
});

// Regression (retained smoke4 failure): the host answers a deleted
// session with { session: null }. A nullish fallback mistook the
// wrapper object for a live session and reported a real deletion as
// "deleted-session-still-readable" even though the session file was
// gone and re-reads post-run returned null.
test("deleteSession: host {session:null} after deletion passes with child surviving", async () => {
  const driver = new FakeDriver();
  const result = await runAll(driver, { operations: ["fork", "deleteSession"] });
  assert.equal(result.status, "PASS", JSON.stringify(result.ops, null, 2));
  const del = result.ops.find((o) => o.name === "deleteSession");
  assert.equal(del.invariants.deletedGetOutcome, "null-session");
  assert.equal(del.invariants.forkChildSurvives, true);
  assert.equal(del.invariants.lingeringRun, false);
  assert.equal(driver.sessions.has(SEEDED), false);
  assert.equal(driver.sessions.has("child-1"), true);
});

// Declared heavy-fixture expectation (retained standard run): undo
// ends ok:false in ~28ms with the safe-budget refusal — protective
// product behavior, not slowness. Accepted ONLY as the distinct
// refused-safe-budget outcome under the plan oracle, with the
// rebuild still installed, no restore checkpoint, ids unchanged,
// pending cleared, UI usable, zero model requests.
test("heavy fixture: safe-budget refused undo records refused-safe-budget, never success", async () => {
  const driver = new FakeDriver({ flags: { undoRefused: true } });
  const result = await runAll(driver, {
    operations: ["rebuildUndo"],
    configExtra: { allowSafeBudgetRefusal: true },
  });
  assert.equal(result.status, "PASS", JSON.stringify(result.ops, null, 2));
  const rebuild = result.ops[0];
  assert.equal(rebuild.ok, true);
  assert.equal(rebuild.outcome, "refused-safe-budget");
  assert.equal(rebuild.invariants.undoOutcome, "refused-safe-budget");
  assert.equal(rebuild.invariants.refusalCode, "CONTEXT_COMPACTION_FAILED");
  assert.match(rebuild.invariants.refusalMessage, /exceed the safe model budget/);
  assert.equal(rebuild.invariants.activeCheckpointAfterRefusal, "rebuild-1");
  assert.equal(rebuild.invariants.undoMarkId, undefined, "no restore mark claimed");
  assert.equal(rebuild.invariants.rowIdsUnchangedByRefusedUndo, true);
  assert.equal(rebuild.invariants.pendingClearedAfterRefusal, true);
  assert.equal(rebuild.invariants.modelRequestsDuringRebuildUndo, 0);
  assert.equal(rebuild.invariants.subPhases.undo.feedback.observed, true);
  assert.ok(rebuild.phases.authoritativeAt && rebuild.phases.usableAt, "terminal outcome phases recorded");
  assert.equal(driver.sessions.get(SEEDED).compaction.id, "rebuild-1", "rebuild remains installed");
});

test("red: same refusal without the declared expectation stays FAIL", async () => {
  const driver = new FakeDriver({ flags: { undoRefused: true } });
  const result = await runAll(driver, { operations: ["rebuildUndo"] });
  assert.equal(result.status, "FAIL");
  const rebuild = result.ops[0];
  assert.equal(rebuild.ok, false);
  assert.match(rebuild.error, /CHECKPOINT_FAILED|CONTEXT_COMPACTION_FAILED/);
  assert.equal(rebuild.outcome, undefined);
});

test("red: refusal with a different code or message stays FAIL even when declared", async () => {
  for (const flags of [
    { undoRefused: true, undoRefusedCode: "CONTEXT_SUMMARY_FAILED" },
    { undoRefused: true, undoRefusedMessage: "Context undo was refused: some other reason" },
  ]) {
    const driver = new FakeDriver({ flags });
    const result = await runAll(driver, {
      operations: ["rebuildUndo"],
      configExtra: { allowSafeBudgetRefusal: true },
    });
    assert.equal(result.status, "FAIL", JSON.stringify(flags));
    assert.match(result.ops[0].error, /CHECKPOINT_FAILED|CONTEXT_/);
  }
});

test("plan: safe-budget oracle derives from heavy fixture facts, never smoke", () => {
  assert.equal(planOperations({ operations: ["rebuildUndo"], mode: "smoke", seedRows: 401, seedTargetBytes: 440_000 }).allowSafeBudgetRefusal, false);
  assert.equal(planOperations({ operations: ["rebuildUndo"], mode: "standard", seedRows: 20_001, seedTargetBytes: 22_000_000 }).allowSafeBudgetRefusal, true);
  assert.equal(planOperations({ operations: ["rebuildUndo"], seedRows: 20_001, seedTargetBytes: 22_000_000 }).allowSafeBudgetRefusal, true);
  assert.equal(planOperations({ operations: ["rebuildUndo"], allowSafeBudgetRefusal: true }).allowSafeBudgetRefusal, true);
});

// Fork timing split (retained-run correction): product fork was
// <=2803ms from action to durable child; the old 15.4s authoritative
// phase additionally included ~11.8s of post-hoc full reads/hash/
// canonical work by the harness. Verification time is now recorded
// separately and must not inflate operation phases; tampered
// canonical content still fails.
test("fork timing: slow verification lands in verificationMs, not operation phases", async () => {
  const driver = new FakeDriver({ flags: { slowChildRead: true } });
  const result = await runAll(driver, { operations: ["fork"] });
  assert.equal(result.status, "PASS", JSON.stringify(result.ops, null, 2));
  const fork = result.ops[0];
  assert.ok(fork.invariants.verification.verificationMs >= 400, `verificationMs=${fork.invariants.verification.verificationMs}`);
  assert.ok(fork.durationsMs.authoritative < fork.invariants.verification.verificationMs, "operation latency excludes verification");
  assert.ok(fork.phases.authoritativeAt <= fork.invariants.verification.startedAt, "authoritative recorded before verification");
  assert.equal(fork.invariants.canonicalEqual, true);
  assert.equal(fork.invariants.forkDurableChildId, fork.invariants.forkChildId);
});

test("fork timing: tampered canonical content still fails despite the split", async () => {
  const driver = new FakeDriver({ flags: { forkAlterContent: true, slowChildRead: true } });
  const result = await runAll(driver, { operations: ["fork"] });
  assert.equal(result.status, "FAIL");
  assert.match(result.ops[0].error, /fork-canonical-mismatch/);
  assert.ok(result.ops[0].phases.authoritativeAt, "durable child was recorded before verification failed");
});

test("disabled: no operations means the driver is never touched", async () => {
  const driver = new FakeDriver();
  const result = await runAll(driver, { operations: [] });
  assert.equal(result.status, "disabled");
  assert.deepEqual(result.ops, []);
  assert.equal(driver.calls, 0);
});

// Seed-preamble rebuild (stage8 retained failure, stage9 correction):
// the old preamble awaited driver.invoke(agentRebuildContext), whose
// CDP evaluate times out while product admission awaits the full
// rebuild; the durable checkpoint landed but the 240s waits were
// unreachable. The first correction triggered through the context
// inspector button, but stage9 proved the toolbar is deliberately
// absent before the first prompt (seed main rows carry no usage, so
// latestTurnContextInspector returns undefined). The preamble must
// therefore trigger through the documented public /rebuild composer
// path (driver.runSlashCommand("rebuild")) and prove the checkpoint
// within its unchanged 240s bound. Completion is modeled poll-gated,
// not slept: the fake end event and durable mark appear only after
// several compactionEvents polls. Poll counts order events only —
// they assert nothing about wall-clock durations.
class SeedRebuildDriver {
  constructor({ flags = {}, eventsBefore = [] } = {}) {
    this.flags = flags;
    this.events = [...eventsBefore];
    this.slashCommands = [];
    this.clicks = [];
    this.invokeCalls = [];
    this.panelCalls = [];
    this.slashed = false;
    this.pollsAfterSlash = 0;
    this.completed = false;
    this.compactionId = this.flags.priorCompactionId ?? null;
  }

  // Stage9 precondition modeled faithfully: before the first prompt the
  // seed's main rows carry no usage, so the context toolbar is absent
  // and every inspector-panel seam fails/never renders. Any coupling to
  // it is recorded in panelCalls and throws, exactly as the harness
  // openContextInspector wait times out when the trigger never renders.
  async evaluate(script) {
    const s = String(script);
    if (s.includes("context-inspector")) return { present: false };
    if (s.includes('[data-scroll-owner="transcript"]')) return true;
    return null;
  }
  async openContextInspector() { this.panelCalls.push("openContextInspector"); throw new Error("timeout waiting for context usage inspector rendered"); }
  async closeContextInspector() { this.panelCalls.push("closeContextInspector"); throw new Error("context inspector is not open"); }
  async selectContextRebuildMode() { this.panelCalls.push("selectContextRebuildMode"); throw new Error("context panel is not rendered"); }
  async contextModePanel() { this.panelCalls.push("contextModePanel"); throw new Error("context panel is not rendered"); }
  async realClick(x, y) { this.clicks.push([x, y]); }

  // The documented public user path: /rebuild typed in the composer
  // (commands id builtin.agent.rebuildContext), reaching the rebuild
  // with messages only — no usage/toolbar precondition.
  async runSlashCommand(alias) {
    this.slashCommands.push(alias);
    if (alias === "rebuild" && !this.slashed) {
      this.slashed = true;
      this.events.push({ type: "compaction_start", strategy: "task_flow", reason: "manual", ok: null, mark: null, error: null, at: Date.now() });
    }
  }
  async invoke(channelExpression, payload) {
    this.invokeCalls.push({ channelExpression, payload });
    const channel = String(channelExpression);
    if (channel.includes("sessionGet")) {
      const compaction = this.compactionId ? { id: this.compactionId, details: this.compactionDetails ?? null } : null;
    return { session: { id: payload?.id ?? SEEDED, compaction, compactions: compaction ? [compaction] : [] } };
    }
    throw new Error(`unexpected channel in seed fake: ${channel}`);
  }
  async sessionDetail(sessionId) {
    const detail = await this.invoke("window.piDesktop.channels.invoke.sessionGet", { id: sessionId });
    return detail.session;
  }
  async compactionEvents() {
    if (this.slashed && !this.completed) {
      this.pollsAfterSlash += 1;
      // Poll-gated completion: no timers, no sleeps, and no wall-clock
      // claim — polls only order the end event after the start. The
      // durable mark lands with it once the wait has polled past
      // admission, well within the (test-scaled) bound.
      if (this.pollsAfterSlash >= (this.flags.completeAfterPolls ?? 0)) {
        this.completed = true;
        if (this.flags.rebuildFails) {
          this.events.push({
            type: "compaction_end", strategy: "task_flow", reason: "manual", ok: false, mark: null,
            error: { code: this.flags.failureCode ?? "CONTEXT_COMPACTION_FAILED", message: this.flags.failureMessage ?? "seed rebuild failed in fixture" },
            at: Date.now(),
          });
        } else if (!this.flags.rebuildNoEnd) {
          const rebuildMode = this.flags.rebuildMode ?? "hybrid";
          this.events.push({
            type: "compaction_end", strategy: "task_flow", reason: "manual", ok: true,
            mark: { id: "seed-rebuild-1", rebuildMode, throughMessageId: "seed-tail", strategy: "task_flow" }, error: null, at: Date.now(),
          });
          if (!this.flags.rebuildNotDurable) {
            this.compactionId = "seed-rebuild-1";
            this.compactionDetails = { strategy: "task_flow", rebuildMode, throughMessageId: "seed-tail" };
          }
        }
      }
    }
    return [...this.events];
  }
}

// Invoked through the REAL awaitCheckpoint (no injection): the fake's
// poll-gated events satisfy its start/end/mode proof. timeoutMs stays
// small because completion is poll-counted, not timed.
async function runSeed(driver, extra = {}) {
  return runSeedContextRebuild({
    driver,
    sessionId: SEEDED,
    timeoutMs: extra.timeoutMs ?? 5_000,
    ...extra.options,
  });
}

test("seed preamble: absent toolbar does not matter — slash /rebuild completes late and proves the durable checkpoint", async () => {
  const driver = new SeedRebuildDriver({
    flags: { completeAfterPolls: 40 },
    eventsBefore: [{ type: "compaction_end", strategy: "task_flow", reason: "manual", ok: true, mark: { id: "prior-1", rebuildMode: "task_flow" }, error: null, at: 10 }],
  });
  driver.compactionId = "prior-1";
  const result = await runSeed(driver);
  assert.equal(result.checkpoint.mark.id, "seed-rebuild-1");
  assert.notEqual(result.checkpoint.mark.id, "prior-1", "checkpoint identity is the new mark, never the prior one");
  assert.equal(result.compaction.id, "seed-rebuild-1", "durable active mark is the new checkpoint (bounded summary identity, no full detail retained)");
  assert.equal(result.durable, true);
  assert.equal(result.checkpoint.mark.rebuildMode, "hybrid", "the installed seed checkpoint strictly records the hybrid projection");
  assert.equal(result.checkpoint.mark.throughMessageId, "seed-tail", "the through boundary survives on the installed mark");
  assert.equal(result.compaction.details.rebuildMode, "hybrid", "the durable active mark records the hybrid projection, not only the event");
  assert.equal(result.trigger.mode, "hybrid", "the trigger records the single manual projection (the slash call itself sends no mode)");
  assert.deepEqual(driver.slashCommands, ["rebuild"], "triggered once via the public slash path");
  assert.deepEqual(driver.panelCalls, [], "the preamble never couples to the absent inspector toolbar");
  assert.deepEqual(driver.clicks, [], "no panel click is attempted");
  assert.equal(driver.invokeCalls.some((c) => String(c.channelExpression).includes("agentRebuildContext")), false, "the long awaited rebuild invoke is gone");
  assert.equal(result.trigger.via, "slash-command", "trigger records the slash route");
  assert.equal(result.trigger.alias, "rebuild");
  assert.equal(result.trigger.sinceIndex, 1, "events before the trigger are excluded by sinceIndex");
  assert.ok(result.requestedAt <= result.trigger.actionAt, `requestedAt ${result.requestedAt} precedes the slash ${result.trigger.actionAt}`);
  assert.ok(result.checkpoint.start.at >= result.requestedAt, "active-context boundary: checkpoint start is at/after requestedAt");
  assert.ok(result.ms >= 0 && result.completedAt >= result.trigger.actionAt, "total wait measured from requestedAt, not from admission");
});

test("seed preamble red: terminal ok:false fails promptly with code/message, never waits out the bound", async () => {
  const driver = new SeedRebuildDriver({ flags: { completeAfterPolls: 3, rebuildFails: true } });
  const startedAt = Date.now();
  await assert.rejects(runSeed(driver, { timeoutMs: 60_000 }), (error) => {
    assert.equal(error.code, "CHECKPOINT_FAILED");
    assert.equal(error.failureCode, "CONTEXT_COMPACTION_FAILED");
    assert.match(error.failureMessage, /seed rebuild failed/);
    return true;
  });
  assert.ok(Date.now() - startedAt < 5_000, "terminal failure must not wait out the checkpoint deadline");
  assert.deepEqual(driver.slashCommands, ["rebuild"]);
  assert.deepEqual(driver.panelCalls, [], "the failure path never coupled to the absent toolbar");
});

test("seed preamble red: missing checkpoint times out at the bound and fails (no swallowed success)", async () => {
  const driver = new SeedRebuildDriver({ flags: { completeAfterPolls: 3, rebuildNoEnd: true } });
  await assert.rejects(runSeed(driver, { timeoutMs: 300 }), /timeout waiting for seed context rebuild installs/);
  assert.deepEqual(driver.slashCommands, ["rebuild"], "the slash trigger fired; only the checkpoint wait timed out");
  assert.deepEqual(driver.panelCalls, []);
});

test("seed preamble red: recorder checkpoint that is not the durable active mark fails", async () => {
  const driver = new SeedRebuildDriver({ flags: { completeAfterPolls: 3, rebuildNotDurable: true } });
  await assert.rejects(runSeed(driver), /seed rebuild checkpoint not durable/);
  assert.deepEqual(driver.slashCommands, ["rebuild"]);
});

test("seed preamble red: a legacy task_flow-mode mark never satisfies the strict hybrid wait", async () => {
  const driver = new SeedRebuildDriver({ flags: { completeAfterPolls: 3, rebuildMode: "task_flow" } });
  await assert.rejects(runSeed(driver, { timeoutMs: 300 }), /timeout waiting for seed context rebuild installs/);
  assert.deepEqual(driver.slashCommands, ["rebuild"], "the slash trigger fired; only the strict hybrid checkpoint proof refused the legacy mark");
  assert.deepEqual(driver.panelCalls, []);
});

test("red: panel rebuild installing a legacy task_flow-mode mark fails the strict hybrid wait; undo not attempted", async () => {
  const driver = new FakeDriver({ flags: { rebuildMode: "task_flow" } });
  const result = await runAll(driver, { operations: ["rebuildUndo"] });
  assert.equal(result.status, "FAIL");
  const rebuild = result.ops.find((o) => o.name === "rebuildUndo");
  assert.equal(rebuild.ok, false);
  assert.match(rebuild.error, /timeout waiting for manual hybrid rebuild completed/);
  assert.equal(driver.clicks.some(([x, y]) => x === COORDS.undo[0] && y === COORDS.undo[1]), false, "undo never clicked");
});

// ---------------------------------------------------------------------------
// Bounded convergence (test-pollution fix): stability polling and the
// seed-rebuild durable-mark proof must ride the messageLimit:1 summary
// read, never repeated unbounded full-history transfers; operations
// Terminal gate: agentStatus (isRunning + executingDelegationIds) AND a
// streamed content fingerprint over the persisted transcript files
// (real files in a temp data dir, real sessionEvidenceReader). Poll-
// gated hooks mutate files/status between polls — controlled sync, no
// arbitrary sleeps; the stability clock is injected.
function settleFixture() {
  const dir = join(tmpdir(), `hsp-settle-${process.pid}-${Math.floor(Math.random() * 1e9)}`);
  const dataDir = join(dir, "data");
  mkdirSync(join(dataDir, "sessions"), { recursive: true });
  const transcript = join(dataDir, "sessions", `${SEEDED}.jsonl`);
  const snapshots = join(dataDir, "sessions", `${SEEDED}.snapshots.jsonl`);
  const line = (id, body) => JSON.stringify({ type: "message", id, role: "assistant", body }) + "\n";
  writeFileSync(transcript, line("m1", "AAAA") + line("m2", "BBBB"));
  return { dir, dataDir, transcript, snapshots, line };
}

class SettleDriver {
  constructor({ statuses = [{ isRunning: false, executingDelegationIds: [] }], onPoll = null } = {}) {
    this.statuses = statuses;
    this.onPoll = onPoll;
    this.polls = 0;
    this.fullReads = 0;
    this.summaryPolls = 0;
  }
  // One poll iteration = one agentStatus call (the helper's loop seam);
  // the hook fires before status+evidence are read in this iteration.
  async agentStatus() {
    this.onPoll?.(this.polls);
    const status = { sessionId: SEEDED, pendingToolConfirmations: 0, ...this.statuses[Math.min(this.polls, this.statuses.length - 1)] };
    this.polls += 1;
    return status;
  }
  async agentStatusOrNull() { return this.agentStatus().catch(() => null); }
  async invoke(channelExpression, payload) {
    const channel = String(channelExpression);
    if (!channel.includes("sessionGet")) throw new Error(`unexpected channel: ${channel}`);
    if (payload?.messageLimit === 1) {
      this.summaryPolls += 1;
      return { session: { id: SEEDED, messageCount: 2, messages: [{ id: "m2" }], compaction: null, compactions: [] } };
    }
    this.fullReads += 1;
    throw new Error("unbounded sessionGet must not be used for settle polling");
  }
  async sessionDetail() { throw new Error("unbounded sessionDetail must not be used for stability polling"); }
}

function settleOpts(dataDir, extra = {}) {
  let clock = 1_000_000;
  return {
    timeoutMs: 30_000, stabilityMs: 500, intervalMs: 5,
    evidenceReader: sessionEvidenceReader(dataDir, SEEDED),
    nowImpl: () => (clock += 200),
    ...extra,
  };
}

test("settle: terminal status + stable streamed content fingerprint, zero full-history CDP returns", async () => {
  const fx = settleFixture();
  try {
    const driver = new SettleDriver({});
    const settled = await awaitSettledSessionSummary(driver, SEEDED, settleOpts(fx.dataDir));
    assert.equal(settled.terminal, true);
    assert.deepEqual(settled.status.executingDelegationIds, []);
    assert.equal(typeof settled.evidence.sha256, "string");
    assert.deepEqual(settled.evidence.files.filter((f) => f.present).map((f) => f.name), ["transcript"]);
    assert.deepEqual(settled.evidence.files.map((f) => [f.name, f.present]), [["transcript", true], ["snapshots", false]]);
    assert.equal(driver.fullReads, 0, "no unbounded full-history read during polling");
    assert.ok(settled.evidenceReads >= 3, `evidence polled repeatedly (${settled.evidenceReads})`);
    assert.equal(settled.transitions, 1, "first observation only; content never changed");
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("settle red: same-size same-id body rewrite resets stability (count/tail would miss it)", async () => {
  const fx = settleFixture();
  try {
    const seen = [];
    const driver = new SettleDriver({ onPoll: (poll) => {
      if (poll === 2) {
        // Same length, same ids, different tool/body bytes in place.
        writeFileSync(fx.transcript, fx.line("m1", "AAAA") + fx.line("m2", "ZZZZ"));
      }
    } });
    const base = settleOpts(fx.dataDir);
    const inner = base.evidenceReader;
    base.evidenceReader = async () => { const ev = await inner(); seen.push(ev.sha256); return ev; };
    const settled = await awaitSettledSessionSummary(driver, SEEDED, base);
    assert.ok(settled.transitions >= 2, `rewrite forced a new stability window (${settled.transitions})`);
    assert.notEqual(seen[0], settled.evidence.sha256, "final fingerprint is the rewritten content");
    assert.equal(driver.fullReads, 0);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("settle red: snapshot companion add/remove resets stability; rename-replace is safe", async () => {
  const fx = settleFixture();
  try {
    const driver = new SettleDriver({ onPoll: (poll) => {
      if (poll === 2) writeFileSync(fx.snapshots, JSON.stringify({ callId: "c1", delegationId: "d1", message: { id: "mX" } }) + "\n");
      if (poll === 5) rmSync(fx.snapshots, { force: true });
    } });
    const settled = await awaitSettledSessionSummary(driver, SEEDED, settleOpts(fx.dataDir));
    assert.ok(settled.transitions >= 3, `add and remove each reset stability (${settled.transitions})`);
    assert.deepEqual(settled.evidence.files.filter((f) => f.present).map((f) => f.name), ["transcript"], "final evidence reflects the removed companion");
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("settle red: in-flight delegation blocks terminal settle even when isRunning is false", async () => {
  const fx = settleFixture();
  try {
    const driver = new SettleDriver({ statuses: [
      { isRunning: false, executingDelegationIds: ["del-1"] },
      { isRunning: false, executingDelegationIds: ["del-1"] },
      { isRunning: false, executingDelegationIds: [] },
    ] });
    const settled = await awaitSettledSessionSummary(driver, SEEDED, settleOpts(fx.dataDir));
    assert.deepEqual(settled.status.executingDelegationIds, [], "settled only after delegations drained");
    assert.ok(driver.polls >= 3, `blocked polls happened first (${driver.polls})`);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("settle red: absent executingDelegationIds is UNKNOWN authority — fail closed, never assumed empty", async () => {
  const fx = settleFixture();
  try {
    const driver = new SettleDriver({ statuses: [{ isRunning: false }] });
    await assert.rejects(
      awaitSettledSessionSummary(driver, SEEDED, settleOpts(fx.dataDir, { timeoutMs: 800 })),
      /terminal settle/,
    );
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("settle red: torn/short evidence reads are unstable (retried), never a settled fingerprint", async () => {
  const fx = settleFixture();
  try {
    let calls = 0;
    const real = sessionEvidenceReader(fx.dataDir, SEEDED);
    const flaky = async () => {
      calls += 1;
      if (calls <= 2) { const e = new Error("torn read"); e.code = "EVIDENCE_TORN"; throw e; }
      return real();
    };
    const driver = new SettleDriver({});
    const settled = await awaitSettledSessionSummary(driver, SEEDED, settleOpts(fx.dataDir, { evidenceReader: flaky }));
    assert.ok(calls >= 4, `torn reads retried before settling (${calls})`);
    assert.equal(typeof settled.evidence.sha256, "string");
    assert.equal(driver.fullReads, 0);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("seed preamble: durable-mark proof uses ONE bounded summary read, never the full history", async () => {
  const driver = new SeedRebuildDriver({ flags: { completeAfterPolls: 3 } });
  const result = await runSeed(driver);
  assert.equal(result.durable, true);
  assert.equal(result.compaction.id, "seed-rebuild-1", "durable active mark identity is proven from the summary read");
  assert.equal(result.compactionRecords, 1);
  const getCalls = driver.invokeCalls.filter((c) => String(c.channelExpression).includes("sessionGet"));
  assert.ok(getCalls.length >= 1, "the durable mark was read");
  assert.ok(getCalls.every((c) => c.payload?.messageLimit === 1), `every sessionGet after completion is bounded, got ${JSON.stringify(getCalls.map((c) => c.payload))}`);
});

test("operations: seedRows count is accepted without retaining raw seed rows", async () => {
  const driver = new FakeDriver({ messages: seedMessages() });
  const calls = [];
  const origInvoke = driver.invoke.bind(driver);
  driver.invoke = async (...args) => { calls.push(args); return origInvoke(...args); };
  // Count-only input: no rows array exists for the module to retain.
  const result = await runOperations({
    driver,
    sessionId: SEEDED,
    listSessionIds,
    seedRowCount: 5,
    config: opsConfig(["messageDelete"], {}),
    modelRequestCount: () => driver.modelRequests,
  });
  assert.equal(result.status, "PASS", `count-only operations run completes (${JSON.stringify(result.ops?.map((o) => o.error))})`);
  // And the legacy rows form still works (existing callers/tests).
  const legacy = await runAll(new FakeDriver({ messages: seedMessages() }), { seedRows: seedMessages(), operations: ["messageDelete"] });
  assert.equal(legacy.status, "PASS");
});

test("evidence reader: rename-replace and short rewrite change the fingerprint (never a stale match)", async () => {
  const fx = settleFixture();
  try {
    const read = sessionEvidenceReader(fx.dataDir, SEEDED);
    const before = await read();
    // Host rewrite shape: sibling temp + rename over the target, same size.
    const tmp = `${fx.transcript}.tmp`;
    writeFileSync(tmp, fx.line("m1", "AAAA") + fx.line("m2", "CCCC"));
    const { renameSync } = await import("node:fs");
    renameSync(tmp, fx.transcript);
    const afterRename = await read();
    assert.notEqual(afterRename.sha256, before.sha256, "rename-replaced bytes fingerprint differently");
    // Short file: truncated transcript fingerprints as its actual bytes.
    writeFileSync(fx.transcript, fx.line("m1", "AAAA"));
    const afterShort = await read();
    assert.notEqual(afterShort.sha256, afterRename.sha256);
    assert.equal(afterShort.files[0].bytes, fx.line("m1", "AAAA").length);
  } finally { rmSync(fx.dir, { recursive: true, force: true }); }
});

test("seed home env: HOME/USERPROFILE saved and restored exactly (absent vs set) on success and throw", async () => {
  const savedHome = process.env.HOME;
  const savedUserProfile = process.env.USERPROFILE;
  const restoreEnv = () => {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = savedUserProfile;
  };
  try {
    // Absent-before case (the old code also leaked the mutated value here).
    delete process.env.HOME;
    delete process.env.USERPROFILE;
    let seen;
    const ok = await withSeedHomeEnv("/tmp/heavy-seed-home", async () => { seen = [process.env.HOME, process.env.USERPROFILE]; return "seeded"; });
    assert.equal(ok, "seeded", "success path returns the wrapped value");
    assert.deepEqual(seen, ["/tmp/heavy-seed-home", "/tmp/heavy-seed-home"], "both vars point at the seed home during the import");
    assert.equal("HOME" in process.env, false, "absent HOME is restored absent (deleted, not left mutated)");
    assert.equal("USERPROFILE" in process.env, false, "absent USERPROFILE is restored absent (regression: old finally threw ReferenceError instead)");
    // Set-before case: original values come back exactly.
    process.env.HOME = "/orig/home";
    process.env.USERPROFILE = "C:\\orig\\home";
    await withSeedHomeEnv("/tmp/heavy-seed-home", async () => {});
    assert.equal(process.env.HOME, "/orig/home");
    assert.equal(process.env.USERPROFILE, "C:\\orig\\home");
    // Throw path: error propagates unchanged AND env is restored (runner's
    // seed release lives in the same finally shape downstream).
    await assert.rejects(
      withSeedHomeEnv("/tmp/heavy-seed-home", async () => { throw new Error("seed boom"); }),
      /seed boom/,
    );
    assert.equal(process.env.HOME, "/orig/home", "HOME restored after a throwing import");
    assert.equal(process.env.USERPROFILE, "C:\\orig\\home", "USERPROFILE restored after a throwing import");
  } finally { restoreEnv(); }
});

// ---------------------------------------------------------------------------
// Bounded paged proof (memory fix): every sessionGet the operations
// proof issues must be a bounded physical page — never the old
// unbounded full-history form — and retention stats are recorded.
test("paged proof: no unbounded sessionGet, no projection flags, stats recorded", async () => {
  const driver = new FakeDriver();
  const result = await runAll(driver);
  assert.equal(result.status, "PASS", JSON.stringify(result.ops, null, 2));
  const gets = driver.getCalls ?? [];
  assert.ok(gets.length > 0, "paged reads happened");
  for (const call of gets) {
    const pl = call.payload;
    assert.ok(Number.isInteger(pl.messageLimit) && pl.messageLimit >= 1 && pl.messageLimit <= 1000,
      `bounded page required, got ${JSON.stringify(pl)}`);
    assert.equal(pl.contentLimit, undefined, "no contentLimit (bodies must stay complete)");
    assert.equal(pl.historyScope, undefined, "no historyScope (legacy physical read)");
    assert.equal(pl.projectChildPayloads, undefined, "no child-payload projection");
    assert.equal(pl.projectChildFacts, undefined, "no child-facts projection");
    assert.equal(pl.announceOrder, undefined, "no announceOrder");
  }
  const fork = result.ops.find((o) => o.name === "fork");
  assert.equal(fork.invariants.canonicalEqual, true);
  assert.equal(fork.invariants.contentSignaturesEqual, true);
  assert.ok(fork.invariants.pagedForkSource.pages >= 1, "source paged stats recorded");
  assert.ok(fork.invariants.pagedForkSource.maxPageRows <= 1000, "page rows bounded");
  assert.ok(fork.invariants.pagedForkChildBody.rows >= 1, "child body pass recorded");
  assert.equal(fork.invariants.forkPasses.metadataSource, 1);
  assert.equal(fork.invariants.forkPasses.bodySource, 1);
  const del = result.ops.find((o) => o.name === "messageDelete");
  assert.equal(del.invariants.survivorsExact, true);
  assert.ok(del.invariants.pagedBeforeDelete.maxPageRows <= 1000);
});

test("paged red: duplicate message ids fail closed instead of diverging", async () => {
  const messages = [...seedMessages(), { id: "u0", role: "assistant", content: "dup id row" }];
  const driver = new FakeDriver({ messages });
  const result = await runAll(driver, { seedRows: messages, operations: ["fork"] });
  assert.equal(result.status, "FAIL");
  assert.match(result.ops[0].error, /duplicate message id during paged read/);
});

test("paged red: source mutated between metadata and body passes fails canonical compare at the exact row", async () => {
  const driver = new FakeDriver({ flags: { mutateSourceAfterChildMeta: true } });
  const result = await runAll(driver, { operations: ["fork"] });
  assert.equal(result.status, "FAIL");
  assert.match(result.ops[0].error, /fork-canonical-mismatch: firstDifferingRow=3/);
});
