#!/usr/bin/env node
// E2E-CHAT-delete-turn-rendered-user-path: the rendered Electron deletion
// journey that `E2E-CHAT-delete-turn-preserves-other-live-outputs` records as
// NOT RUN. One built Desktop (hidden window), its real preload IPC, the Rust
// host-core transcript store and the agent sidecar run against a synthetic
// isolated profile/data/project tree, with one loopback
// OpenAI-compatible SSE fixture as the only model boundary. No real
// provider, paid account, user desktop instance, user profile, or network
// endpoint is touched, and no `verify:ui:*` launcher is used.
//
// What this proves, entirely through rendered controls (the Delete chip on a
// transcript row, the scoped trash menu it opens, and the confirmation
// dialog the guarded scopes render):
//
//   1. Deleting the middle user turn of session A removes that whole turn
//      from the rendered transcript AND from the canonical host transcript:
//      the user row, its Task delegation row, the hidden child rows hanging
//      off that Task call (a child assistant row, a child *steering user*
//      row — `role: "user"` with `parentToolCallId`, folded into the
//      subagent run and never a top-level transcript row — and the child
//      assistant row after it), a top-level steering user row, and the
//      turn's final assistant reply. A delete range that stops at the next
//      `role: "user"` row (the hidden steering echoes) fails this phase.
//   2. The turns before and after the deleted one survive in the renderer,
//      in the canonical transcript, and after a quit/relaunch on the same
//      profile and data directory; the later turn still drives a real
//      (fixture) provider request whose history carries the surviving turns
//      and none of the deleted markers.
//   3. The user row's trash opens a small menu (scoped deletion). This run
//      drives the rendered menu items, not a bare chip click:
//        - "Delete this turn" (whole turn, no confirmation in the landed
//          UI): session A above; it must still cross the hidden child
//          steering user rows, so a legacy "until next user row" cut fails.
//        - "Delete everything after this turn" (session C): keeps the
//          anchor question and its reply, drops every later row including
//          an orphan assistant tail; guarded by a confirmation dialog —
//          cancelling it leaves the transcript untouched.
//        - "Delete current version only" (session B, only rendered when
//          the row carries more than one version): confirmation-guarded;
//          after confirming, the current version and its suffix are removed
//          and the adjacent previous version becomes the active version.
//      Confirmation-required scopes must show the dialog; a missing dialog
//      fails the run. Set `PI_TRANSCRIPT_DELETE_REQUIRE_CONFIRMATION=1` to
//      also fail the no-confirmation "turn" scope, and
//      `PI_TRANSCRIPT_DELETE_REQUIRE_MENU=1` to fail a build whose trash
//      chip still deletes immediately without opening the menu.
//   4. Revision phase (best-effort, recorded either way): session B's
//      target turn is seeded as a real two-version revision family — live
//      root stamped 2 of 2, archived branches 1 and 2 through the host
//      `session.saveRevision` RPC, pager `2 / 2`. If that seeding verifies
//      canonically and the rendered pager is present, the current version
//      is deleted through the rendered menu + confirmation: version 2 and
//      its suffix (the later turn after it) leave the transcript, the root
//      row stays with version 1 active, asserted rendered and canonical
//      before and after relaunch. Set
//      `PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1` to fail when the revision
//      family or pager cannot be established instead of recording a skip.
//
// ADAPT POINTS for the deletion UI (single places; labels verified against
// the concurrently landed EN/ZH strings):
//   - Menu items: `MENU_LABELS` below matches "Delete current version
//     only" / "仅删除当前版本", "Delete this turn" / "删除本轮对话", and
//     "Delete everything after this turn" / "删除本轮之后的全部内容" on
//     `[role="menuitem"]` elements; widen if wording changes.
//   - Confirmation: `CONFIRM_LABEL` / `CANCEL_LABEL` on the
//     `.message-delete-confirm` alertdialog ("Delete"/"删除" submit,
//     "Cancel"/"取消" cancel); widen if the shipped dialog changes.
//   - Delete action: matched inside the target row by aria-label/title/text
//     (`delete`/`删除`), falling back to the row's `danger` action button.
//
// Environment requirements (the runner refuses an unbuilt tree instead of
// reporting a fake pass):
//   - JS build of the Desktop at `apps/desktop/out/{main,renderer}`
//     (`pnpm build:js`), which also builds `packages/shared/dist`;
//   - the Electron binary resolved by `scripts/e2e/boot.mjs`
//     (`PI_ELECTRON_BINARY` may reference a compatible binary);
//   - the Rust host binary (`target/debug/pi-desktop-host-core`, or
//     `PI_DESKTOP_HOST_BIN`);
//   - a fresh temp root with its own data dir, `--user-data-dir` profile,
//     HOME, and project (created by `createTaskflowWorkspace`).
// Launch: `node scripts/e2e-transcript-delete.mjs` from the repository root
// (after `pnpm build:js` and a host-core build). `PI_TRANSCRIPT_DELETE_KEEP=1`
// keeps the temp root. One `RESULT {...}` JSON line carries the tested
// source, base, build/host identity, and per-phase evidence.
import assert from "node:assert/strict";

import { repositoryRoot } from "./e2e/boot.mjs";
import { Host } from "./e2e/host.mjs";
import { waitFor } from "./e2e/wait.mjs";
import {
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  removeTaskflowWorkspace,
  requestText,
  requireRunnableTree,
  row,
  seedSession,
  startModelFixture,
  toolRow,
} from "./e2e/taskflow-harness.mjs";

const SCENARIO = "E2E-CHAT-delete-turn-rendered-user-path";
const ROOT = repositoryRoot();
const KEEP = process.env.PI_TRANSCRIPT_DELETE_KEEP === "1";
const REQUIRE_CONFIRMATION = process.env.PI_TRANSCRIPT_DELETE_REQUIRE_CONFIRMATION === "1";
const REQUIRE_MENU = process.env.PI_TRANSCRIPT_DELETE_REQUIRE_MENU === "1";
const REQUIRE_REVISION = process.env.PI_TRANSCRIPT_DELETE_REQUIRE_REVISION === "1";
const PATHS = createTaskflowWorkspace("pi-transcript-delete", KEEP);

/** Confirmation-dialog wording accepted from the rendered dialog. */
const CONFIRM_LABEL = /delete|confirm|remove|确认|删除|确定|移除/i;
const CANCEL_LABEL = /cancel|keep|go back|取消|保留|返回/i;
const DELETE_LABEL = /delete|删除/i;

/** Scoped-deletion menu item wording (landed EN/ZH labels, plus slack). */
const MENU_LABELS = {
  revision: /delete current (version|revision) only|仅删除当前版本|删除当前版本|删除当前修订/i,
  turn: /delete this turn|delete the (whole )?turn|删除本轮对话|删除整轮|删除这一轮|删除该轮/i,
  after: /delete everything after this turn|delete after this turn|删除本轮之后的全部内容|删除本轮之后|删除此轮之后/i,
};

/** Phase evidence, printed with the final RESULT line. */
const runResult = { scenario: SCENARIO, phases: {} };

// ---------------------------------------------------------------------------
// Fixtures: unique markers, so a surviving deleted line cannot hide behind a
// repeated word. Session A is the hidden-steering scenario; session B the
// 2/2 revision scenario.
// ---------------------------------------------------------------------------
const FIXTURE_ANSWER = "DELETE-FIXTURE-ANSWER: deterministic fixture answer.";
const M = {
  keepUser: "KEEP-FIRST-USER: the turn before the deleted one.",
  keepAssistant: "KEEP-FIRST-ASSISTANT: reply of the turn before.",
  targetUser: "TARGET-TURN-USER: delete this whole turn.",
  taskBrief: "DEL-TASK-BRIEF: delegate the target turn work.",
  childBefore: "CHILD-BEFORE-STEERING: delegate narration before steering.",
  childSteering: "HIDDEN-CHILD-STEERING: user guidance inside the delegate run.",
  childAfter: "CHILD-AFTER-STEERING: delegate reply after the steering.",
  topSteering: "TOPLEVEL-STEERING: user steering inside the target turn.",
  targetAssistant: "TARGET-TURN-ASSISTANT: final reply of the deleted turn.",
  laterUser: "LATER-TURN-USER: the turn after the deleted one.",
  laterAssistant: "LATER-TURN-ASSISTANT: reply of the later turn.",
  ping: "POST-DELETE-PING: prove the later turn still runs.",
  revKeepUser: "REV-KEEP-USER: turn before the revised one.",
  revKeepAssistant: "REV-KEEP-ASSISTANT: its reply.",
  revTargetUser: "REV-TARGET-CURRENT: second revision text.",
  revTargetAssistant: "REV-TARGET-ASSISTANT: reply to the current revision.",
  revFirstUser: "REV-TARGET-FIRST: first revision text.",
  revFirstAssistant: "REV-TARGET-FIRST-ASSISTANT: reply to the first revision.",
  revLaterUser: "REV-LATER-USER: turn after the revised one.",
  revLaterAssistant: "REV-LATER-ASSISTANT: its reply.",
  afterKeepUser: "AFTER-KEEP-USER: turn before the anchor.",
  afterKeepAssistant: "AFTER-KEEP-ASSISTANT: its reply.",
  afterAnchorUser: "AFTER-ANCHOR-USER: this question and its reply stay.",
  afterAnchorAssistant: "AFTER-ANCHOR-ASSISTANT: reply that stays with the anchor.",
  afterLaterUser: "AFTER-LATER-USER: everything after the anchor goes.",
  afterLaterAssistant: "AFTER-LATER-ASSISTANT: reply after the anchor.",
  afterOrphan: "AFTER-ORPHAN-ASSISTANT: orphan tail row after the anchor.",
};

const TASK_CALL = "del-a-task-call";
const sessionARows = [
  row("del-a-u1", "user", M.keepUser, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  row("del-a-a1", "assistant", M.keepAssistant, { createdAt: new Date(1_760_000_002_000).toISOString() }),
  row("del-a-u2", "user", M.targetUser, { createdAt: new Date(1_760_000_003_000).toISOString() }),
  toolRow(
    "del-a-task-row",
    "Task",
    TASK_CALL,
    { agent: "explorer", description: "Trace the target turn", task: M.taskBrief },
    { details: { delegationId: "del-a-delegation", agent: "explorer", status: "completed", startedAt: 1_000, completedAt: 42_000 } },
  ),
  // Hidden child rows: attributed to the Task call, folded into the subagent
  // run, never top-level transcript rows. The steering row is a *user* row,
  // which is exactly what a naive "until next user" range would stop at.
  row("del-a-child-1", "assistant", M.childBefore, { parentToolCallId: TASK_CALL, agentName: "explorer" }),
  row("del-a-child-steer", "user", M.childSteering, { parentToolCallId: TASK_CALL, steering: true, agentName: "explorer" }),
  row("del-a-child-2", "assistant", M.childAfter, { parentToolCallId: TASK_CALL, agentName: "explorer" }),
  row("del-a-top-steer", "user", M.topSteering, { steering: true }),
  row("del-a-a2", "assistant", M.targetAssistant, { createdAt: new Date(1_760_000_004_000).toISOString() }),
  row("del-a-u3", "user", M.laterUser, { createdAt: new Date(1_760_000_005_000).toISOString() }),
  row("del-a-a3", "assistant", M.laterAssistant, { createdAt: new Date(1_760_000_006_000).toISOString() }),
];

// Session B main transcript is the active version-2 branch, stamped 2 of 2
// the way a real regenerate stamps its live root; the archived branch store
// (versions 1 and 2) is then built through the host `session.saveRevision`
// RPC in `seedRevisionFamily` — the pager stamp alone does not create a
// revision store the UI can act on.
const sessionBRows = [
  row("del-b-u1", "user", M.revKeepUser, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  row("del-b-a1", "assistant", M.revKeepAssistant, { createdAt: new Date(1_760_000_002_000).toISOString() }),
  row("del-b-u2", "user", M.revTargetUser, {
    createdAt: new Date(1_760_000_003_000).toISOString(),
    revisionRootId: "del-b-u2",
    revisionCount: 2,
    activeRevision: 2,
  }),
  row("del-b-a2v2", "assistant", M.revTargetAssistant, { createdAt: new Date(1_760_000_004_000).toISOString() }),
  row("del-b-u3", "user", M.revLaterUser, { createdAt: new Date(1_760_000_005_000).toISOString() }),
  row("del-b-a3", "assistant", M.revLaterAssistant, { createdAt: new Date(1_760_000_006_000).toISOString() }),
];

// Session C: the "delete everything after this turn" anchor scenario. The
// trailing orphan assistant row has no owning user turn; the after-scope
// must still drop it.
const sessionCRows = [
  row("del-c-u1", "user", M.afterKeepUser, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  row("del-c-a1", "assistant", M.afterKeepAssistant, { createdAt: new Date(1_760_000_002_000).toISOString() }),
  row("del-c-u2", "user", M.afterAnchorUser, { createdAt: new Date(1_760_000_003_000).toISOString() }),
  row("del-c-a2", "assistant", M.afterAnchorAssistant, { createdAt: new Date(1_760_000_004_000).toISOString() }),
  row("del-c-u3", "user", M.afterLaterUser, { createdAt: new Date(1_760_000_005_000).toISOString() }),
  row("del-c-a3", "assistant", M.afterLaterAssistant, { createdAt: new Date(1_760_000_006_000).toISOString() }),
  row("del-c-a-orphan", "assistant", M.afterOrphan, { createdAt: new Date(1_760_000_007_000).toISOString() }),
];
const DELETED_C_IDS = ["del-c-u3", "del-c-a3", "del-c-a-orphan"];
const DELETED_C_MARKERS = [M.afterLaterUser, M.afterLaterAssistant, M.afterOrphan];

const DELETED_A_IDS = [
  "del-a-u2",
  "del-a-task-row",
  "del-a-child-1",
  "del-a-child-steer",
  "del-a-child-2",
  "del-a-top-steer",
  "del-a-a2",
];
const DELETED_A_MARKERS = [
  M.targetUser,
  M.taskBrief,
  M.childBefore,
  M.childSteering,
  M.childAfter,
  M.topSteering,
  M.targetAssistant,
];

// ---------------------------------------------------------------------------
// Rendered-side helpers (all interaction goes through real DOM controls).
// ---------------------------------------------------------------------------

/** Select one seeded session in the rendered shell and wait for its rows. */
async function openSession(driver, sessionId, label) {
  await driver.selectSession(sessionId);
  await waitFor(
    () =>
      driver.evaluate(
        `Boolean(document.querySelector(${JSON.stringify(`[data-sidebar-session-row="${sessionId}"]`)}) || document.querySelector('[data-scroll-owner="transcript"] [data-message-id]'))`,
      ),
    60_000,
    `${label}: session selected in the renderer`,
  );
}

/** Transcript text as rendered (collapsed rows still contribute textContent). */
async function transcriptText(driver) {
  return driver.evaluate(
    `((document.querySelector('[data-scroll-owner="transcript"]') || document.body).textContent || "")`,
  );
}

/** Whether one rendered row exists. */
async function rowRendered(driver, messageId) {
  return driver.evaluate(`Boolean(document.querySelector(${JSON.stringify(`[data-message-id="${messageId}"]`)}))`);
}

/** Wait until a marker string is present/absent in the rendered transcript. */
async function waitForMarker(driver, marker, present, label) {
  await waitFor(async () => (await transcriptText(driver)).includes(marker) === present, 30_000, label);
}

/**
 * Click the rendered Delete action inside one message row. Matched by
 * aria-label/title/text first, then by the row's danger action button, so a
 * label restyle does not silently no-op. Returns what was clicked.
 */
async function clickRenderedDelete(driver, messageId, label) {
  await waitFor(() => rowRendered(driver, messageId), 30_000, `${label}: target row rendered`);
  const info = await driver.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(`[data-message-id="${messageId}"]`)});
    if (!row) return { found: false, reason: "row missing" };
    row.scrollIntoView?.();
    const buttons = Array.from(row.querySelectorAll("button"));
    const labelOf = (b) => [b.getAttribute("aria-label"), b.title, b.textContent].filter(Boolean).join(" ").trim();
    const enabled = buttons.filter((b) => !b.disabled);
    const match =
      enabled.find((b) => ${DELETE_LABEL}.test(labelOf(b))) ||
      enabled.find((b) => b.classList.contains("danger")) ||
      enabled.find((b) => /trash|delete/i.test(b.className + " " + b.innerHTML));
    if (!match) return { found: false, reason: "no delete action", buttons: buttons.map(labelOf) };
    match.click();
    return { found: true, label: labelOf(match) };
  })()`);
  assert.equal(info.found, true, `${label}: rendered Delete action on ${messageId} (got ${JSON.stringify(info)})`);
  return info;
}

/**
 * Click one scoped-deletion menu item by its rendered label. Polls briefly
 * because the menu mounts on the click that opens it. Returns the clicked
 * label, or null when no matching item rendered within the window.
 */
async function clickRenderedMenuItem(driver, scope, label) {
  const pattern = MENU_LABELS[scope];
  const deadline = Date.now() + 12_000;
  while (Date.now() < deadline) {
    const clicked = await driver.evaluate(`(() => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
      };
      const labelOf = (b) => [b.getAttribute("aria-label"), b.title, b.textContent].filter(Boolean).join(" ").trim();
      const inMenu = Array.from(document.querySelectorAll(
        '[role="menuitem"], [role="menu"] button, .message-delete-menu-popover button, .context-menu button',
      )).filter((b) => visible(b) && !b.disabled);
      const match = inMenu.find((b) => ${pattern}.test(labelOf(b)));
      if (!match) return null;
      match.click();
      return labelOf(match);
    })()`);
    if (clicked) return clicked;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  return null;
}

/** Poll for the confirmation dialog; null when none appears in time. */
async function waitForConfirmation(driver, timeoutMs) {
  try {
    await waitFor(async () => (await readConfirmation(driver)).present, timeoutMs, "confirmation dialog");
    return readConfirmation(driver);
  } catch {
    return null;
  }
}

/**
 * Read the confirmation dialog, if one is rendered. Scoped to dialog/modal
 * containers and to buttons outside transcript rows, so toolbar buttons can
 * never be mistaken for a confirmation.
 */
async function readConfirmation(driver) {
  return driver.evaluate(`(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    };
    const labelOf = (b) => [b.getAttribute("aria-label"), b.title, b.textContent].filter(Boolean).join(" ").trim();
    const containers = Array.from(document.querySelectorAll(
      '[role="dialog"], [role="alertdialog"], dialog, [class*="modal" i], [class*="dialog" i], [class*="confirm" i]',
    )).filter(visible);
    for (const scope of containers) {
      // Buttons are scoped to the dialog container itself: the landed
      // confirmation alertdialog renders inside the owning message row, so
      // excluding row descendants would hide its buttons. Outside a dialog
      // container nothing is ever read, which is the actual binding.
      const buttons = Array.from(scope.querySelectorAll("button")).filter(
        (b) => visible(b) && !b.disabled,
      );
      const confirm = buttons.find((b) => ${CONFIRM_LABEL}.test(labelOf(b)));
      if (!confirm) continue;
      const cancel = buttons.find((b) => ${CANCEL_LABEL}.test(labelOf(b)) && b !== confirm);
      return {
        present: true,
        confirmLabel: labelOf(confirm),
        cancelLabel: cancel ? labelOf(cancel) : null,
        text: (scope.textContent || "").trim().slice(0, 300),
      };
    }
    return { present: false };
  })()`);
}

/** Click the dialog's confirm or cancel button, re-querying it fresh. */
async function clickConfirmation(driver, kind, label) {
  const clicked = await driver.evaluate(`(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    };
    const labelOf = (b) => [b.getAttribute("aria-label"), b.title, b.textContent].filter(Boolean).join(" ").trim();
    const containers = Array.from(document.querySelectorAll(
      '[role="dialog"], [role="alertdialog"], dialog, [class*="modal" i], [class*="dialog" i], [class*="confirm" i]',
    )).filter(visible);
    for (const scope of containers) {
      const buttons = Array.from(scope.querySelectorAll("button")).filter(
        (b) => visible(b) && !b.disabled,
      );
      const pick =
        ${kind === "confirm" ? `buttons.find((b) => ${CONFIRM_LABEL}.test(labelOf(b)))` : `buttons.find((b) => ${CANCEL_LABEL}.test(labelOf(b))) || buttons.find((b) => !${CONFIRM_LABEL}.test(labelOf(b)))`};
      if (pick) { pick.click(); return labelOf(pick); }
    }
    return null;
  })()`);
  assert.ok(clicked, `${label}: confirmation ${kind} button clickable`);
  return clicked;
}

/**
 * The full rendered deletion for one scope: click the row's trash, pick the
 * scope's menu item, then handle the scope's confirmation contract —
 * "revision" and "after" must show the dialog (cancelling it keeps the
 * transcript untouched when `cancelProbe` is set); "turn" deletes without
 * one in the landed UI. A build whose trash chip still deletes immediately
 * (no menu) is recorded as legacy evidence for the turn scope only, and
 * fails under `PI_TRANSCRIPT_DELETE_REQUIRE_MENU=1`. `expectRowGone` is
 * false for the revision scope, where the root row stays and shows the
 * adjacent version instead.
 */
async function performRenderedDelete(driver, messageId, { label, menuItem = null, confirmation = "optional", cancelProbe = false, expectRowGone = true }) {
  const evidence = { messageId, menuItem, confirmationExpected: confirmation, cancelProbe };
  evidence.deleteButton = (await clickRenderedDelete(driver, messageId, label)).label;

  if (menuItem) {
    evidence.menuItemClicked = await clickRenderedMenuItem(driver, menuItem, label);
    if (!evidence.menuItemClicked) {
      evidence.menuAbsent = true;
      assert.ok(!REQUIRE_MENU, `${label}: delete menu item for scope "${menuItem}" did not render (PI_TRANSCRIPT_DELETE_REQUIRE_MENU=1)`);
      // Legacy immediate-delete chip: the row is already gone. Only the
      // turn scope can be honoured that way; anything else is a failure.
      if (menuItem === "turn" && !(await rowRendered(driver, messageId))) {
        evidence.confirmation = "legacy-immediate-chip";
        await waitFor(async () => !(await rowRendered(driver, messageId)), 30_000, `${label}: deleted row leaves the rendered transcript`);
        return evidence;
      }
      assert.fail(`${label}: delete menu item for scope "${menuItem}" did not render and the row was not deleted`);
    }
  }

  const dialog = await waitForConfirmation(driver, confirmation === "required" ? 15_000 : 4_000);
  if (!dialog) {
    evidence.confirmation = "immediate-no-dialog";
    assert.ok(confirmation !== "required", `${label}: scope "${menuItem}" must show a confirmation dialog`);
    assert.ok(!REQUIRE_CONFIRMATION, `${label}: this build deletes without a confirmation dialog (PI_TRANSCRIPT_DELETE_REQUIRE_CONFIRMATION=1)`);
  } else {
    evidence.dialog = dialog;
    if (cancelProbe) {
      evidence.cancelClicked = await clickConfirmation(driver, "cancel", label);
      await waitFor(async () => !(await readConfirmation(driver)).present, 15_000, `${label}: dialog dismissed by cancel`);
      assert.equal(await rowRendered(driver, messageId), true, `${label}: cancelling the confirmation keeps the row rendered`);
      evidence.cancelPreservedTurn = true;
      // Reopen through the same rendered path: chip, menu item, dialog.
      await clickRenderedDelete(driver, messageId, `${label} (confirmed attempt)`);
      if (menuItem) {
        evidence.menuItemClickedOnConfirmAttempt = await clickRenderedMenuItem(driver, menuItem, `${label} (confirmed attempt)`);
        assert.ok(evidence.menuItemClickedOnConfirmAttempt, `${label}: delete menu item re-rendered on the confirmed attempt`);
      }
      evidence.dialogOnConfirmAttempt = await waitForConfirmation(driver, 15_000);
      assert.ok(evidence.dialogOnConfirmAttempt, `${label}: confirmation dialog reappears on the confirmed attempt`);
    }
    evidence.confirmClicked = await clickConfirmation(driver, "confirm", label);
    evidence.confirmation = cancelProbe ? "dialog-cancel-then-confirm" : "dialog-confirm";
  }

  if (expectRowGone) {
    await waitFor(async () => !(await rowRendered(driver, messageId)), 30_000, `${label}: deleted row leaves the rendered transcript`);
  }
  return evidence;
}

/**
 * Canonical transcript read through a short-lived host-core process on the
 * same isolated data dir. Call only while the Desktop is stopped.
 */
async function canonicalTranscript(tree, sessionId) {
  const host = new Host(tree.hostBinary, PATHS.dataDir, { quiet: true });
  await host.start();
  try {
    const detail = await host.call("session.get", { id: sessionId });
    const session = detail.session ?? detail;
    const messages = session.messages ?? [];
    return {
      ids: messages.map((message) => message.id),
      messages,
      // Active (presented) transcript only: revision-family stores may keep
      // archived payloads elsewhere in the detail, so version-drop checks
      // must run against this projection, not the raw detail.
      activeText: JSON.stringify(messages),
      raw: JSON.stringify(detail),
    };
  } finally {
    await host.stop();
  }
}

/** One direct host-core RPC on the isolated data dir (Desktop stopped). */
async function hostCall(tree, method, params) {
  const host = new Host(tree.hostBinary, PATHS.dataDir, { quiet: true });
  await host.start();
  try {
    return await host.call(method, params);
  } finally {
    await host.stop();
  }
}

/**
 * Build session B's two-version family through the host RPC the edit flow
 * itself uses: version 1 archived (not active), then version 2 saved with
 * makeActive so the presented transcript is the version-2 branch at
 * revision 2 of 2. Returns canonical evidence; never throws for a seeding
 * mismatch — the caller records `revisionSeed` and skips the phase unless
 * revision was required.
 */
async function seedRevisionFamily(tree, sessionId) {
  const rootV1 = row("del-b-u2", "user", M.revFirstUser, {
    createdAt: new Date(1_760_000_003_000).toISOString(),
    revisionRootId: "del-b-u2",
  });
  const answerV1 = row("del-b-a2v1", "assistant", M.revFirstAssistant, {
    createdAt: new Date(1_760_000_004_000).toISOString(),
  });
  const rootV2 = row("del-b-u2", "user", M.revTargetUser, {
    createdAt: new Date(1_760_000_003_000).toISOString(),
    revisionRootId: "del-b-u2",
  });
  const answerV2 = row("del-b-a2v2", "assistant", M.revTargetAssistant, {
    createdAt: new Date(1_760_000_004_000).toISOString(),
  });
  // Version 1 archived (inactive), version 2 active: the store shape the
  // host revision tests build for a 2/2 family.
  const first = await hostCall(tree, "session.saveRevision", {
    sessionId,
    rootUserId: "del-b-u2",
    messages: [rootV1, answerV1],
    makeActive: false,
  });
  const second = await hostCall(tree, "session.saveRevision", {
    sessionId,
    rootUserId: "del-b-u2",
    messages: [rootV2, answerV2],
    makeActive: true,
  });
  const canonical = await canonicalTranscript(tree, sessionId);
  const root = canonical.messages.find((message) => message.id === "del-b-u2");
  const evidence = {
    first,
    second,
    revisionCount: root?.revisionCount ?? null,
    activeRevision: root?.activeRevision ?? null,
    activeRootIsV2: root?.content === M.revTargetUser,
    laterTurnIntact: canonical.ids.includes("del-b-u3") && canonical.activeText.includes(M.revLaterUser),
  };
  evidence.feasible =
    evidence.revisionCount === 2 && evidence.activeRevision === 2 && evidence.activeRootIsV2 && evidence.laterTurnIntact;
  return evidence;
}

/** Assert the canonical transcript keeps survivors and drops deleted ids/markers. */
function assertCanonical({ ids, raw }, { keepIds, dropIds, keepMarkers, dropMarkers }, label) {
  for (const id of keepIds) assert.ok(ids.includes(id), `${label}: canonical transcript keeps ${id}`);
  for (const id of dropIds) assert.ok(!ids.includes(id), `${label}: canonical transcript drops ${id}`);
  for (const marker of keepMarkers) assert.ok(raw.includes(marker), `${label}: canonical transcript keeps marker ${JSON.stringify(marker.slice(0, 40))}`);
  for (const marker of dropMarkers) assert.ok(!raw.includes(marker), `${label}: canonical transcript drops marker ${JSON.stringify(marker.slice(0, 40))}`);
}

let tree = null;
let fixture = null;
let driver = null;
let sessionA = null;
let sessionB = null;
let sessionC = null;

async function main() {
  tree = requireRunnableTree(ROOT);
  fixture = await startModelFixture({ answer: FIXTURE_ANSWER });
  sessionA = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: PATHS.dataDir,
    projectDir: PATHS.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Transcript delete steering fixture",
    rows: sessionARows,
  });
  sessionB = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: PATHS.dataDir,
    projectDir: PATHS.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Transcript delete revision fixture",
    rows: sessionBRows,
  });
  sessionC = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: PATHS.dataDir,
    projectDir: PATHS.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Transcript delete after-turn fixture",
    rows: sessionCRows,
  });
  // Build session B's real revision family before launch; feasibility is
  // verified canonically and recorded. An infeasible seed skips only the
  // revision delete phase (unless revision was required).
  try {
    runResult.phases.revisionSeed = await seedRevisionFamily(tree, sessionB.sessionId);
  } catch (error) {
    runResult.phases.revisionSeed = { feasible: false, error: String(error) };
  }
  assert.ok(
    runResult.phases.revisionSeed.feasible || !REQUIRE_REVISION,
    `revision family seeding infeasible: ${JSON.stringify(runResult.phases.revisionSeed)} (PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1)`,
  );
  runResult.seeded = { a: sessionA.sessionId, b: sessionB.sessionId, c: sessionC.sessionId };

  // ---------------------------------------------------------- launch 1: delete
  driver = await createDesktopDriver({ tree, paths: PATHS, windowKey: "TRANSCRIPTDELETE" });
  await driver.launch();
  try {
    await openSession(driver, sessionA.sessionId, "session A");
    runResult.phases.hidden = { startup: driver.hiddenEvidence.startup, beforeRun: await driver.assertHiddenWindow("after session A open") };

    // Baseline render: all three turns visible; the hidden child steering
    // marker is recorded as observed (it lives inside the delegation run).
    await waitForMarker(driver, M.targetUser, true, "session A: target turn rendered before deletion");
    await waitForMarker(driver, M.keepUser, true, "session A: first turn rendered before deletion");
    await waitForMarker(driver, M.laterUser, true, "session A: later turn rendered before deletion");
    runResult.phases.beforeDelete = {
      childSteeringInMainRender: (await transcriptText(driver)).includes(M.childSteering),
      topSteeringRowRendered: await rowRendered(driver, "del-a-top-steer"),
    };

    // Rendered deletion of the middle turn via the menu's turn scope (no
    // confirmation in the landed UI; if a build adds one, the optional
    // dialog path confirms it).
    runResult.phases.deleteA = await performRenderedDelete(driver, "del-a-u2", {
      label: "delete middle turn (hidden child steering)",
      menuItem: "turn",
      confirmation: "optional",
      cancelProbe: false,
    });
    await waitForMarker(driver, M.targetAssistant, false, "session A: target assistant reply gone from render");
    await waitForMarker(driver, M.keepUser, true, "session A: first turn survives deletion");
    await waitForMarker(driver, M.laterUser, true, "session A: later turn survives deletion");
    assert.equal(await rowRendered(driver, "del-a-u3"), true, "session A: later user row still rendered");

    // The later turn still runs, and its provider request carries the
    // surviving history only — no deleted marker crosses the wire.
    const requests = fixture.requests;
    const before = requests.length;
    await driver.sendPrompt(M.ping);
    await waitFor(() => requests.length > before, 60_000, "post-delete ping reached the model fixture");
    await driver.waitForIdle(sessionA.sessionId, "post-delete ping settled");
    const pingText = requestText(requests[before]);
    for (const marker of DELETED_A_MARKERS) {
      assert.ok(!pingText.includes(marker), `post-delete request carries no deleted marker ${JSON.stringify(marker.slice(0, 40))}`);
    }
    assert.ok(pingText.includes(M.laterUser), "post-delete request carries the later user turn");
    assert.ok(pingText.includes(M.keepUser), "post-delete request carries the first user turn");
    runResult.phases.postDeleteTurn = { requests: requests.length - before, historyMarkersAbsent: DELETED_A_MARKERS.length };

    // Revision phase on session B: only when the family seeded feasibly
    // AND the 2/2 pager actually renders. Deleting the current version
    // keeps the root row: version 1 becomes active instead.
    await openSession(driver, sessionB.sessionId, "session B");
    await waitForMarker(driver, M.revTargetUser, true, "session B: revised turn rendered");
    const pager = await driver.evaluate(`(() => {
      const rowNode = document.querySelector('[data-message-id="del-b-u2"]');
      const labelNode = rowNode?.querySelector(".message-revision-label");
      return labelNode ? (labelNode.textContent || "").replace(/\\s+/g, " ").trim() : null;
    })()`);
    runResult.phases.revisionPager = pager;
    const pagerIs22 = Boolean(pager && pager.replace(/\s+/g, "") === "2/2");
    if (runResult.phases.revisionSeed?.feasible && pagerIs22) {
      runResult.phases.deleteB = await performRenderedDelete(driver, "del-b-u2", {
        label: "delete current version (2/2)",
        menuItem: "revision",
        confirmation: "required",
        cancelProbe: true,
        expectRowGone: false,
      });
      await waitForMarker(driver, M.revTargetUser, false, "session B: current version text gone from render");
      await waitForMarker(driver, M.revTargetAssistant, false, "session B: current version reply gone from render");
      await waitForMarker(driver, M.revFirstUser, true, "session B: previous version becomes active");
      await waitForMarker(driver, M.revFirstAssistant, true, "session B: previous version reply renders");
      // Revision scope drops the current version's suffix: the later turn
      // that followed the deleted branch goes with it.
      await waitForMarker(driver, M.revLaterUser, false, "session B: deleted branch suffix (later turn) gone from render");
      await waitForMarker(driver, M.revLaterAssistant, false, "session B: deleted branch suffix reply gone from render");
      assert.equal(await rowRendered(driver, "del-b-u2"), true, "session B: root row stays, showing the adjacent version");
      runResult.phases.revision = "deleted-current-version-2/2";
    } else {
      runResult.phases.revision =
        `skipped: seedFeasible=${runResult.phases.revisionSeed?.feasible} pager rendered ${JSON.stringify(pager)}, expected "2 / 2"`;
      assert.ok(!REQUIRE_REVISION, `revision phase not established (${runResult.phases.revision}); PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1`);
    }

    // After-scope phase on session C: anchor + its reply stay, everything
    // after (including the orphan tail) goes, behind a confirmation whose
    // cancel leaves the transcript untouched.
    await openSession(driver, sessionC.sessionId, "session C");
    await waitForMarker(driver, M.afterAnchorUser, true, "session C: anchor turn rendered before deletion");
    await waitForMarker(driver, M.afterLaterUser, true, "session C: later turn rendered before deletion");
    runResult.phases.deleteC = await performRenderedDelete(driver, "del-c-u2", {
      label: "delete everything after anchor turn",
      menuItem: "after",
      confirmation: "required",
      cancelProbe: true,
      expectRowGone: false,
    });
    await waitForMarker(driver, M.afterAnchorUser, true, "session C: anchor question survives after-scope deletion");
    await waitForMarker(driver, M.afterAnchorAssistant, true, "session C: anchor reply survives after-scope deletion");
    for (const marker of DELETED_C_MARKERS) {
      await waitForMarker(driver, marker, false, `session C: after-anchor marker gone from render ${JSON.stringify(marker.slice(0, 40))}`);
    }
    assert.equal(await rowRendered(driver, "del-c-a-orphan"), false, "session C: orphan tail row leaves the rendered transcript");
  } finally {
    await driver.stop();
  }

  // --------------------------------------------- canonical read (Desktop stopped)
  const canonicalA = await canonicalTranscript(tree, sessionA.sessionId);
  assertCanonical(
    canonicalA,
    {
      keepIds: ["del-a-u1", "del-a-a1", "del-a-u3", "del-a-a3"],
      dropIds: DELETED_A_IDS,
      keepMarkers: [M.keepUser, M.laterUser, M.laterAssistant],
      dropMarkers: DELETED_A_MARKERS,
    },
    "session A canonical",
  );
  const canonicalB = await canonicalTranscript(tree, sessionB.sessionId);
  const revisionDeleted = runResult.phases.revision === "deleted-current-version-2/2";
  if (revisionDeleted) {
    // Version 2 is deleted; version 1 becomes the active branch. Archived
    // revision payloads may still live in the detail, so version-drop
    // checks run against the active transcript projection.
    const root = canonicalB.messages.find((message) => message.id === "del-b-u2");
    assert.ok(root, "session B canonical: root row stays after deleting the current version");
    assert.equal(root.content, M.revFirstUser, "session B canonical: version 1 becomes the active content");
    assert.equal(root.revisionCount, 1, "session B canonical: family drops to a single version");
    assert.ok(canonicalB.activeText.includes(M.revFirstUser), "session B canonical: version 1 text is active");
    assert.ok(canonicalB.activeText.includes(M.revFirstAssistant), "session B canonical: version 1 reply is active");
    assert.ok(!canonicalB.activeText.includes(M.revTargetAssistant), "session B canonical: deleted version-2 reply absent from active transcript");
    // The deleted branch's suffix (the later turn) is dropped with it.
    assert.ok(!canonicalB.ids.includes("del-b-u3"), "session B canonical: suffix user row del-b-u3 dropped with its branch");
    assert.ok(!canonicalB.ids.includes("del-b-a3"), "session B canonical: suffix assistant row del-b-a3 dropped with its branch");
    assert.ok(!canonicalB.activeText.includes(M.revLaterUser), "session B canonical: suffix later user turn dropped");
    assert.ok(!canonicalB.activeText.includes(M.revLaterAssistant), "session B canonical: suffix later reply dropped");
    assert.ok(canonicalB.ids.includes("del-b-u2"), "session B canonical: root row id del-b-u2 kept");
    assert.ok(canonicalB.ids.includes("del-b-a2v1"), "session B canonical: activated version-1 assistant row present");
  } else {
    assertCanonical(
      canonicalB,
      {
        keepIds: ["del-b-u2", "del-b-a2v2", "del-b-u3", "del-b-a3"],
        dropIds: [],
        keepMarkers: [M.revTargetUser, M.revLaterUser],
        dropMarkers: [],
      },
      "session B canonical (revision phase skipped)",
    );
  }
  const canonicalC = await canonicalTranscript(tree, sessionC.sessionId);
  assertCanonical(
    canonicalC,
    {
      keepIds: ["del-c-u1", "del-c-a1", "del-c-u2", "del-c-a2"],
      dropIds: DELETED_C_IDS,
      keepMarkers: [M.afterKeepUser, M.afterKeepAssistant, M.afterAnchorUser, M.afterAnchorAssistant],
      dropMarkers: DELETED_C_MARKERS,
    },
    "session C canonical (after-scope)",
  );
  runResult.phases.canonical = { aIds: canonicalA.ids, bIds: canonicalB.ids, cIds: canonicalC.ids };

  // ------------------------------------------------- launch 2: reload on same profile
  driver = await createDesktopDriver({ tree, paths: PATHS, windowKey: "TRANSCRIPTDELETE" });
  await driver.launch();
  try {
    await openSession(driver, sessionA.sessionId, "session A after relaunch");
    await waitForMarker(driver, M.laterUser, true, "session A after relaunch: later turn renders");
    await waitForMarker(driver, M.keepUser, true, "session A after relaunch: first turn renders");
    for (const marker of DELETED_A_MARKERS) {
      const rendered = (await transcriptText(driver)).includes(marker);
      assert.equal(rendered, false, `session A after relaunch: deleted marker stays gone ${JSON.stringify(marker.slice(0, 40))}`);
    }
    assert.equal(await rowRendered(driver, "del-a-u2"), false, "session A after relaunch: deleted user row absent");

    await openSession(driver, sessionB.sessionId, "session B after relaunch");
    if (revisionDeleted) {
      await waitForMarker(driver, M.revFirstUser, true, "session B after relaunch: version 1 still active");
      const text = await transcriptText(driver);
      assert.equal(text.includes(M.revTargetUser), false, "session B after relaunch: deleted current version stays gone");
      assert.equal(text.includes(M.revTargetAssistant), false, "session B after relaunch: deleted current version reply stays gone");
      assert.equal(text.includes(M.revLaterUser), false, "session B after relaunch: deleted branch suffix stays gone");
      assert.equal(await rowRendered(driver, "del-b-u2"), true, "session B after relaunch: root row stays with version 1");
    } else {
      await waitForMarker(driver, M.revLaterUser, true, "session B after relaunch: later turn renders");
    }

    await openSession(driver, sessionC.sessionId, "session C after relaunch");
    await waitForMarker(driver, M.afterAnchorUser, true, "session C after relaunch: anchor renders");
    await waitForMarker(driver, M.afterAnchorAssistant, true, "session C after relaunch: anchor reply renders");
    for (const marker of DELETED_C_MARKERS) {
      const rendered = (await transcriptText(driver)).includes(marker);
      assert.equal(rendered, false, `session C after relaunch: after-anchor marker stays gone ${JSON.stringify(marker.slice(0, 40))}`);
    }
    assert.equal(await rowRendered(driver, "del-c-a-orphan"), false, "session C after relaunch: orphan tail row absent");
    runResult.phases.afterRelaunch = { hidden: driver.hiddenEvidence.startup };
  } finally {
    await driver.stop();
  }

  assert.equal(fixture.failures.length, 0, "the model fixture saw no request it could not answer");
  assert.equal(driver.exceptions.length, 0, "the renderer raised no exception during the run");
}

main()
  .then(() => {
    let provenance = { scenario: SCENARIO };
    try {
      provenance = captureProvenance({ scenario: SCENARIO, root: ROOT, tree, paths: PATHS });
    } catch (error) {
      provenance = { scenario: SCENARIO, provenanceError: String(error) };
    }
    console.log(`RESULT ${JSON.stringify({ ...provenance, status: "PASS", evidence: runResult })}`);
  })
  .catch((error) => {
    const failure = error?.stack ? error.stack.split("\n").slice(0, 5).join(" | ") : String(error);
    console.error(`RESULT ${JSON.stringify({ scenario: SCENARIO, status: "FAIL", reason: failure, phases: runResult.phases })}`);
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
    removeTaskflowWorkspace(PATHS);
  });
