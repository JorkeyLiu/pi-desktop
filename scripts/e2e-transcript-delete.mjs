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
//   3. The user row's trash opens a small menu (scoped deletion) — but only
//      when more than one scope applies. With exactly one applicable scope
//      (a single-version last turn: only "Delete this turn" remains) the
//      trash renders NO menu at all and the click goes straight to that
//      scope's confirmation (proven by session E below). Scope availability
//      is host-authoritative: the trash queries the host on click, so the
//      pre-click trigger always carries menu semantics and only the host
//      answer decides menu-vs-direct-confirmation. Every scope
//      is confirmation-guarded in every path — the panel drives the
//      rendered items/dialog, not a bare chip click:
//        - "Delete this turn" (whole turn, confirmation-guarded since the
//          single-scope shortcut landed): session A above; it must still
//          cross the hidden child steering user rows, so a legacy "until
//          next user row" cut fails.
//        - "Delete everything after this turn" (session C): keeps the
//          anchor question and its reply, drops every later row including
//          an orphan assistant tail; guarded by a confirmation dialog —
//          cancelling it leaves the transcript untouched.
//        - "Delete current version only" (session B, only rendered when
//          the row carries more than one version): confirmation-guarded;
//          after confirming, the current version and its suffix are removed
//          and the adjacent previous version becomes the active version.
//      A missing dialog for any scope fails the run.
//      `PI_TRANSCRIPT_DELETE_REQUIRE_CONFIRMATION=1` is accepted for
//      backward compatibility with earlier records; the turn scope now
//      always dialogs, and this runner requires it unconditionally. With
//      more than one applicable scope the menu is required: every key
//      interaction below is a real CDP mouse/key press
//      (the same Chromium input path `webContents.sendInputEvent` feeds),
//      never a programmatic `.click()`, and a missing or clipped menu fails
//      outright — there is no immediate-chip fallback. Every menu opening
//      must pass `readMenuGeometry`: body-level fixed surface, measured
//      open, every item inside the viewport and hit-testable at its center
//      (`elementFromPoint`), which is what catches the 184x12 clipped-strip
//      regression a rect>0 check passed. Direction is asserted too, against
//      the trigger rect read in the same probe: the caller passes no side,
//      so the shared AnchoredMenu default opens the menu BELOW its trigger
//      (top = trigger bottom + GAP), right-aligned to the trigger, flipping
//      above only when below-space runs out. The user chose that default
//      over the shipped caller-forced `side="top"`; a menu that ignores the
//      composer dock is accepted (window-viewport containment only).
//   4. Menu geometry/lifecycle phase (session D, 40 long turns): the same
//      menu is opened from the top, middle, and bottom of a long
//      transcript, at a narrow viewport, from the user-row trash
//      (2 items single-version, 3 items multi-version). The assistant
//      bottom toolbar is also probed: it must carry NO delete action at
//      all (deletion lives exclusively on the user row's trash menu),
//      while its Copy/Fork/Regenerate actions remain. Arrow/Home/
//      End navigation and focus, Escape close with focus restore, outside
//      press close, and scroll handling (the anchored surface follows its
//      trigger or closes when it leaves the viewport) are driven with real
//      keys/presses; screenshots and geometry land in the evidence dir
//      (`PI_TRANSCRIPT_DELETE_EVIDENCE_DIR`).
//   5. Revision phase (best-effort, recorded either way): session B's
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
//   6. Single-scope shortcut (session E) and its boundary (session F): the
//      single-version LAST turn of session E has exactly one applicable
//      scope, so a real click on its trash renders no menu
//      (`.message-delete-menu-popover` absent once the host answers) and
//      opens the turn confirmation
//      directly — cancel preserves the row, confirm deletes the turn as
//      explicit scope "turn" (rendered and canonical absence asserted).
//      Session F's multi-version last turn still has two scopes, so its
//      trash still pops the 2-item menu; the turn item is real-clicked and
//      its confirmation cancelled, leaving the fixture intact. The
//      geometry phase's session-D tail probes move to turn 39 for the same
//      reason (turn 40 is now single-scope and gets a direct-confirmation
//      probe instead of a menu opening).
//   7. Opt-in Task-snapshot phase (session H, only with
//      `PI_TRANSCRIPT_DELETE_TASK_SNAPSHOT=1`; the default run seeds no
//      session H and no sidecar): a real running Task launch plus
//      duplicate producer-shaped progress/settled appends of the same Task
//      id land BEFORE launch through `session.appendMessage`, so the saved
//      `<sessionId>.snapshots.jsonl` sidecar is pre-present. A rendered
//      ordinary turn deletion elsewhere in the transcript must preserve
//      that exact sidecar file (sha256 + inode + size), and after a
//      restart the effective settled report must still present through
//      the public `session.get`. Seeding/delete/get timings are recorded
//      in the RESULT evidence so an old-host (pre-fix) run and a new-host
//      run compare on the same fields; the assertions never weaken for
//      the new host — the old host fails the exact-preservation check.
//      Session H is independent of the opt-in heavy-child session G
//      above: either flag alone, or both together, seed and exercise
//      only their own session.
//   8. Checkpoint-covering delete (session I): a dedicated small session
//      (keep / target / later turns, every assistant positively finalized)
//      is rebuilt through the rendered anchored-rebuild action on the
//      LATER turn's reply ("Rebuild context here", the same
//      `rebuildContext(sessionId, undefined, anchorMessageId)` the store
//      registers as a pending rebuild), filing a checkpoint through the
//      later assistant row whose anchors name surviving rows only — yet
//      whose payload still covers the middle (target) turn. Under the
//      strict new-write contract the anchored plan files WITH the proven
//      `anchorSource` at the anchor (a source-less append is refused
//      CONFLICT); that proof anchors at the surviving later row and its
//      prefix digest covers the target turn, so the delete rewrite
//      expires the proof even though every anchor row survives it —
//      anchor resolution alone cannot see the covered payload, the
//      proof/prefix must. The installed checkpoint is proven
//      non-vacuously, BEFORE the delete, to be exactly that: active and
//      filed at the anchor, carrying a proven source at the anchor
//      boundary, and its filed retained tail carrying both target
//      markers and both
//      retained turns' user markers. The rendered scoped delete then
//      removes the covered turn. The covering checkpoint must be
//      retired (no longer the session's active compaction, in the same
//      launch, canonically, and after relaunch), and the FIRST turn
//      after relaunch — sent with no intervening rebuild — must reach
//      the loopback fixture carrying both retained turns and neither
//      deleted marker.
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
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { repositoryRoot } from "./e2e/boot.mjs";
import { Host } from "./e2e/host.mjs";
import { waitFor } from "./e2e/wait.mjs";
import {
  captureProvenance,
  createDesktopDriver,
  createTaskflowWorkspace,
  MANUAL_HYBRID_REBUILD_MODE,
  awaitCheckpoint,
  removeTaskflowWorkspace,
  requestText,
  requireRunnableTree,
  row,
  seedSession,
  startModelFixture,
  toolRow,
} from "./e2e/taskflow-harness.mjs";
import { measureSessionPersistedBytes } from "./e2e/heavy-session-persisted-bytes.mjs";
import { collectFineTiming, installFineTiming } from "./e2e/transcript-delete-fine-timing.mjs";

const SCENARIO = "E2E-CHAT-delete-turn-rendered-user-path";
const ROOT = repositoryRoot();
const KEEP = process.env.PI_TRANSCRIPT_DELETE_KEEP === "1";
const REQUIRE_CONFIRMATION = process.env.PI_TRANSCRIPT_DELETE_REQUIRE_CONFIRMATION === "1";
const REQUIRE_REVISION = process.env.PI_TRANSCRIPT_DELETE_REQUIRE_REVISION === "1";
// Opt-in heavy-child cost phase (session G): when
// PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES > 0, an extra synthetic
// session carries that many bytes of unrelated delegated-child
// payload BEFORE the measured turn, and the phase times the real
// rendered trash-menu -> confirm -> delete path against it. Off by
// default; the baseline/final comparison runs the same flag on both
// host builds (see docs/performance/session-independence-delete-cost-evidence.md).
const HEAVY_CHILD_BYTES = Math.floor(Number(process.env.PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES || 0));
const HEAVY_CHILD_ROW_BYTES = Math.max(1024, Math.floor(Number(process.env.PI_TRANSCRIPT_DELETE_HEAVY_CHILD_ROW_BYTES || 65536)));
if (!Number.isFinite(HEAVY_CHILD_BYTES) || HEAVY_CHILD_BYTES < 0) {
  throw new Error("PI_TRANSCRIPT_DELETE_HEAVY_CHILD_BYTES must be a non-negative integer");
}
const HEAVY_CHILD_ROWS = HEAVY_CHILD_BYTES > 0 ? Math.ceil(HEAVY_CHILD_BYTES / HEAVY_CHILD_ROW_BYTES) : 0;
// Opt-in Task-snapshot phase (session H): when
// PI_TRANSCRIPT_DELETE_TASK_SNAPSHOT=1, a session whose settled Task
// report lives in a pre-present snapshot sidecar is seeded before
// launch, and an ordinary rendered deletion elsewhere must preserve
// that sidecar exactly. Distinct from session G above: no shared
// session, markers, or metric identifiers, so the two opt-ins compose.
const TASK_SNAPSHOT = process.env.PI_TRANSCRIPT_DELETE_TASK_SNAPSHOT === "1";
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
  singleKeepUser: "SINGLE-KEEP-USER: turn before the single-scope one.",
  singleKeepAssistant: "SINGLE-KEEP-ASSISTANT: its reply.",
  singleTargetUser: "SINGLE-TARGET-USER: last turn, one version, nothing after.",
  singleTargetAssistant: "SINGLE-TARGET-ASSISTANT: its reply.",
  mvKeepUser: "MVKEEP-USER: turn before the multi-version last turn.",
  mvKeepAssistant: "MVKEEP-ASSISTANT: its reply.",
  mvFirstUser: "MV-FIRST-USER: archived first version of the last turn.",
  mvFirstAssistant: "MV-FIRST-ASSISTANT: archived first reply.",
  mvTargetUser: "MV-TARGET-USER: last turn carrying two versions.",
  mvTargetAssistant: "MV-TARGET-ASSISTANT: its reply.",
  // Session H (opt-in Task snapshot): ordinary turns around a Task whose
  // settled report lives in the pre-present snapshot sidecar. The Task
  // text itself is built by `taskSnapshotResult` below, not a plain row.
  taskSnapshotKeepUser: "DEL-H-KEEP-USER: turn before the snapshot turn.",
  taskSnapshotKeepAssistant: "DEL-H-KEEP-ASSISTANT: reply of the turn before.",
  taskSnapshotChild: "DEL-H-CHILD: delegate narration for the snapshot turn.",
  taskSnapshotProgress: "DEL-H-PROGRESS: delegate still working.",
  taskSnapshotSettled: "DEL-H-SETTLED-REPORT: final delegate report for the snapshot turn.",
  taskSnapshotTargetUser: "DEL-H-TARGET-USER: ordinary turn deleted after the snapshot turn.",
  taskSnapshotTargetAssistant: "DEL-H-TARGET-ASSISTANT: reply of the ordinary deleted turn.",
  taskSnapshotLaterUser: "DEL-H-LATER-USER: turn after the deleted one.",
  taskSnapshotLaterAssistant: "DEL-H-LATER-ASSISTANT: reply of the later turn.",
  // Session I (checkpoint-covering delete): dedicated small session whose
  // middle turn is covered by a real manual-rebuild checkpoint before the
  // rendered scoped delete removes it. Distinct markers from every other
  // session, so a checkpoint payload leaking the deleted turn cannot hide.
  ckptKeepUser: "CKPT-KEEP-USER: retained turn before the checkpoint-covered target.",
  ckptKeepAssistant: "CKPT-KEEP-ASSISTANT: reply of the retained first turn.",
  ckptTargetUser: "CKPT-TARGET-USER: turn covered by the rebuild checkpoint, then deleted.",
  ckptTargetAssistant: "CKPT-TARGET-ASSISTANT: deleted reply of the checkpoint-covered turn.",
  ckptLaterUser: "CKPT-LATER-USER: retained turn after the deleted one.",
  ckptLaterAssistant: "CKPT-LATER-ASSISTANT: reply of the retained later turn.",
  ckptRestartPing: "CKPT-RESTART-PING: first turn after relaunch.",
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

// Session D: 40 long turns for the menu geometry/lifecycle phase. Turn 10
// carries a two-version stamp; its real revision family is built in
// `seedSessionDFamily` before launch (nothing is deleted from this session).
const LONG_TEXT = " Long-form filler sentence to make this turn tall enough to scroll. ".repeat(6);
const sessionDRows = Array.from({ length: 40 }, (_, index) => {
  const n = String(index + 1).padStart(2, "0");
  const at = (offset) => new Date(1_760_000_001_000 + offset).toISOString();
  const userExtra = n === "10"
    ? { revisionRootId: "del-d-u10", revisionCount: 2, activeRevision: 2 }
    : {};
  return [
    row(`del-d-u${n}`, "user", `DEL-D-USER-${n}:${LONG_TEXT}`, { createdAt: at(index * 2), ...userExtra }),
    row(`del-d-a${n}`, "assistant", `DEL-D-ASSISTANT-${n}:${LONG_TEXT}`, { createdAt: at(index * 2 + 1) }),
  ];
}).flat();

// Session E: the single-scope turn. The last turn is single-version with
// nothing after it, so its trash has exactly one applicable scope (delete
// this turn): the click must NOT open a menu — it goes straight to that
// scope's confirmation, and confirming deletes the turn explicitly as
// scope "turn" (never an auto-delete, never a legacy unscoped call).
const sessionERows = [
  row("del-e-u1", "user", M.singleKeepUser, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  row("del-e-a1", "assistant", M.singleKeepAssistant, { createdAt: new Date(1_760_000_002_000).toISOString() }),
  row("del-e-u2", "user", M.singleTargetUser, { createdAt: new Date(1_760_000_003_000).toISOString() }),
  row("del-e-a2", "assistant", M.singleTargetAssistant, { createdAt: new Date(1_760_000_004_000).toISOString() }),
];
const DELETED_E_IDS = ["del-e-u2", "del-e-a2"];
const DELETED_E_MARKERS = [M.singleTargetUser, M.singleTargetAssistant];

// Session F: a multi-version LAST turn (two-version stamp backed by a real
// family from `seedSessionFFamily`, nothing after it). Two scopes still
// apply (current version / whole turn), so the trash must still open the
// 2-item menu — the single-scope shortcut applies only when exactly one
// scope remains.
const sessionFRows = [
  row("del-f-u1", "user", M.mvKeepUser, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  row("del-f-a1", "assistant", M.mvKeepAssistant, { createdAt: new Date(1_760_000_002_000).toISOString() }),
  row("del-f-u2", "user", M.mvTargetUser, {
    createdAt: new Date(1_760_000_003_000).toISOString(),
    revisionRootId: "del-f-u2",
    revisionCount: 2,
    activeRevision: 2,
  }),
  row("del-f-a2", "assistant", M.mvTargetAssistant, { createdAt: new Date(1_760_000_004_000).toISOString() }),
];

// Session I: the checkpoint-covering delete. Three small turns; every
// assistant row is positively finalized (`responseFinality: "final"`, the
// same stamp the rebuild fixture uses), so an anchored hybrid rebuild at
// the LAST assistant row (`CHECKPOINT_ANCHOR_ID`, a surviving later row)
// projects the head through it inclusive and its retained tail provably
// covers the middle (target) turn — filed with the proven
// `anchorSource` at that anchor (strict new writes refuse a
// source-less append), so the record's anchors name surviving rows
// only while its proven prefix still covers the deleted turn.
// Candidate lines that name the deleted rows in their anchors cannot
// be the seat of this defect; this session is the one whose anchors
// survive the delete untouched, so retirement must come from the
// covered prefix expiring, not from an anchor disappearing.
// Deleting the covered turn through the rendered menu must still retire
// the covering checkpoint instead of letting its payload resurrect the
// deleted turn into the next model context.
const sessionIRows = [
  row("del-i-u1", "user", M.ckptKeepUser, { createdAt: new Date(1_760_000_001_000).toISOString() }),
  row("del-i-a1", "assistant", M.ckptKeepAssistant, { createdAt: new Date(1_760_000_002_000).toISOString(), responseFinality: "final" }),
  row("del-i-u2", "user", M.ckptTargetUser, { createdAt: new Date(1_760_000_003_000).toISOString() }),
  row("del-i-a2", "assistant", M.ckptTargetAssistant, { createdAt: new Date(1_760_000_004_000).toISOString(), responseFinality: "final" }),
  row("del-i-u3", "user", M.ckptLaterUser, { createdAt: new Date(1_760_000_005_000).toISOString() }),
  row("del-i-a3", "assistant", M.ckptLaterAssistant, { createdAt: new Date(1_760_000_006_000).toISOString(), responseFinality: "final" }),
];
const DELETED_I_IDS = ["del-i-u2", "del-i-a2"];
const DELETED_I_MARKERS = [M.ckptTargetUser, M.ckptTargetAssistant];
// The later turn's reply: the surviving inclusive anchor of session I's
// anchored rebuild. Its turn's rendered "Rebuild context here" action is
// the rebuild entry this phase drives.
const CHECKPOINT_ANCHOR_ID = "del-i-a3";

// Session G (opt-in heavy-child cost phase): one bulk delegated run
// (unrelated payload) followed by the measured mid turn and a later
// turn. Deleting the mid turn through the rendered menu must not
// depend on the bulk run's size once the host retains unchanged
// child refs; the phase records wall time and asserts the bulk turn
// survives canonically.
const HEAVY_TASK_CALL = "del-g-task-call";
function heavyChildSessionRows() {
  const rows = [
    row("del-g-u-bulk", "user", "HEAVY-BULK-USER: unrelated delegated work below.", {
      createdAt: new Date(1_760_000_001_000).toISOString(),
    }),
    row("del-g-carrier", "assistant", "", { createdAt: new Date(1_760_000_001_500).toISOString() }),
    toolRow(
      "del-g-task-row",
      "Task",
      HEAVY_TASK_CALL,
      { agent: "explorer", description: "Synthetic heavy unrelated run", task: "carry unrelated child payload" },
      { details: { delegationId: "del-g-delegation", agent: "explorer", status: "completed", startedAt: 1_000, completedAt: 42_000 } },
    ),
  ];
  for (let i = 0; i < HEAVY_CHILD_ROWS; i += 1) {
    const prefix = `HEAVY-CHILD-${i}:`;
    const filler = "x".repeat(Math.max(0, HEAVY_CHILD_ROW_BYTES - prefix.length));
    rows.push(row(`del-g-child-${i}`, "assistant", `${prefix}${filler}`, {
      parentToolCallId: HEAVY_TASK_CALL,
      agentName: "explorer",
      createdAt: new Date(1_760_000_002_000 + i * 1000).toISOString(),
    }));
  }
  rows.push(
    row("del-g-a-bulk", "assistant", "HEAVY-BULK-ANSWER: unrelated run complete.", {
      createdAt: new Date(1_760_000_003_000).toISOString(),
    }),
    row("del-g-u-mid", "user", "HEAVY-MID-USER: measured delete target turn.", {
      createdAt: new Date(1_760_000_004_000).toISOString(),
    }),
    row("del-g-a-mid", "assistant", "HEAVY-MID-ANSWER: reply inside the measured turn.", {
      createdAt: new Date(1_760_000_005_000).toISOString(),
    }),
    row("del-g-u-last", "user", "HEAVY-LAST-USER: turn after the measured one.", {
      createdAt: new Date(1_760_000_006_000).toISOString(),
    }),
    row("del-g-a-last", "assistant", "HEAVY-LAST-ANSWER: reply after the measured turn.", {
      createdAt: new Date(1_760_000_007_000).toISOString(),
    }),
  );
  return rows;
}

// Session H (opt-in only, distinct from heavy session G above): an
// ordinary keep turn, a Task delegation turn sealed by a pre-present
// snapshot sidecar, an ordinary target turn (deleted through the
// rendered UI), and an ordinary later turn. The Task's running launch
// and its duplicate running-progress / completed-settled rewrites are
// seeded over `session.appendMessage` in `seedTaskSnapshotSession` —
// the host `snapshots::accept` path creates the sidecar only on those
// duplicate same-id appends, exactly like the real producer. No
// synthetic sidecar line is ever injected or written.
const TASK_SNAPSHOT_SESSION_ID = "11111111-2222-4333-8444-555555555555";
const TASK_SNAPSHOT_TASK_ID = "del-h-task-row";
const TASK_SNAPSHOT_TASK_CALL = "del-h-task-call";
const TASK_SNAPSHOT_DELEGATION = "del-h-delegation";
const TASK_SNAPSHOT_PAD = " compact progress filler for the snapshot fixture turn line.".repeat(24);
const DELETED_H_IDS = ["del-h-u2", "del-h-a2"];
const DELETED_H_MARKERS = [M.taskSnapshotTargetUser, M.taskSnapshotTargetAssistant];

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
 * Geometry of the open delete menu, measured in the rendered page with the
 * production stylesheet loaded. A menu item only counts as presentable when
 * its center is inside the viewport, the item and its text are not clipped
 * (hit test at the center lands on the item or a descendant), and the
 * surface is the body-level fixed layer `AnchoredMenu` renders — never a
 * rect>0 guess, which is exactly what let the 184x12 clipped strip pass.
 */
async function readMenuGeometry(driver) {
  return driver.evaluate(`(() => {
    const menu = document.querySelector(".message-delete-menu-popover.is-open")
      || document.querySelector('[role="menu"].message-delete-menu-popover');
    if (!menu) return { present: false };
    const styleOf = (el) => getComputedStyle(el);
    const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: r.x, y: r.y, top: r.top, left: r.left, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; };
    const hitOk = (el) => {
      const r = el.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      return Boolean(hit && (hit === el || el.contains(hit)));
    };
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => {
      const r = el.getBoundingClientRect();
      const s = styleOf(el);
      return {
        label: (el.textContent || "").trim(),
        rect: rectOf(el),
        disabled: el.disabled === true,
        visible: r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden" && Number(s.opacity) > 0,
        inViewport: r.left >= 0 && r.top >= 0 && r.right <= window.innerWidth && r.bottom <= window.innerHeight,
        hitAtCenter: hitOk(el),
        center: { x: r.left + r.width / 2, y: r.top + r.height / 2 },
      };
    });
    const menuStyle = styleOf(menu);
    // The trigger of THIS open menu, named by aria-controls (set only
    // while open) — a bare ".message-delete-menu-anchor" query would
    // return the first row's closed trigger, which may sit far outside
    // the viewport and make the direction assertion meaningless.
    const triggerBtn =
      (menu.id ? document.querySelector('button[aria-controls="' + CSS.escape(menu.id) + '"]') : null) ||
      document.querySelector('.message-delete-menu-anchor button[aria-expanded="true"]');
    const dock = document.querySelector(".composer-dock-docked") || document.querySelector(".composer-dock");
    return {
      present: true,
      isOpen: menu.classList.contains("is-open"),
      bodyLevel: menu.parentElement === document.body,
      position: menuStyle.position,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      rect: rectOf(menu),
      anchorRect: triggerBtn ? rectOf(triggerBtn) : null,
      composerRect: dock ? rectOf(dock) : null,
      activeLabel: (document.activeElement?.textContent || "").trim().slice(0, 80),
      items,
    };
  })()`);
}

/**
 * Fail unless every rendered menu item is fully presentable (see above)
 * and the surface sits on the expected side of its trigger.
 *
 * `expectedSide` is `"bottom"` (the user-chosen caller default: menu top
 * = trigger bottom + GAP) or `"top"` (the shared primitive's flip when
 * below-space runs out: menu bottom = trigger top - GAP). Omitting it
 * derives the expected side from the trigger/menu geometry itself — the
 * menu must sit flush on exactly one side at GAP (AnchoredMenu GAP=6,
 * asserted within ±3px to absorb the entrance scale completing), and its
 * right edge must align with the trigger's right edge (`align="end"`,
 * ±2px; the primitive clamps left into the viewport margin, so a menu
 * whose aligned left would breach the margin is exempt from exact
 * right-edge equality but must still be viewport-contained). Containment
 * is the window viewport only: a below-side menu may overlap the composer
 * dock — that is the accepted, user-chosen default, recorded in the
 * evidence via `composerOverlap` rather than asserted against placement.
 */
function assertMenuGeometry(geometry, label, { expectedCount = null, expectedSide = null } = {}) {
  assert.ok(geometry?.present, `${label}: delete menu did not render (geometry ${JSON.stringify(geometry)})`);
  assert.equal(geometry.isOpen, true, `${label}: delete menu surface is not measured/open`);
  assert.equal(geometry.bodyLevel, true, `${label}: delete menu is not a body-level portal layer: ${JSON.stringify(geometry)}`);
  assert.equal(geometry.position, "fixed", `${label}: delete menu must be viewport-fixed, got position=${geometry.position}`);
  assert.ok(geometry.rect.width >= 150, `${label}: delete menu width collapsed (${geometry.rect.width}px)`);
  assert.ok(geometry.rect.height >= 60, `${label}: delete menu height collapsed to a strip (${geometry.rect.height}px)`);
  if (expectedCount !== null) {
    assert.equal(geometry.items.length, expectedCount, `${label}: expected ${expectedCount} menu items, got ${geometry.items.length}: ${JSON.stringify(geometry.items.map((i) => i.label))}`);
  }
  for (const item of geometry.items) {
    assert.equal(item.visible, true, `${label}: menu item ${JSON.stringify(item.label)} is not visible`);
    assert.equal(item.inViewport, true, `${label}: menu item ${JSON.stringify(item.label)} escapes the viewport: ${JSON.stringify(item.rect)} in ${JSON.stringify(geometry.viewport)}`);
    assert.equal(item.hitAtCenter, true, `${label}: menu item ${JSON.stringify(item.label)} is clipped/covered at its center (elementFromPoint miss): ${JSON.stringify(item.rect)}`);
    assert.ok(item.rect.height >= 24, `${label}: menu item ${JSON.stringify(item.label)} height collapsed (${item.rect.height}px)`);
  }
  // --- Direction, gap and alignment against the trigger (see docblock).
  const trigger = geometry.anchorRect;
  assert.ok(trigger, `${label}: delete menu trigger rect unreadable (geometry ${JSON.stringify(geometry)})`);
  assert.ok(trigger.bottom > 0 && trigger.top < geometry.viewport.height, `${label}: trigger outside the viewport, direction meaningless: ${JSON.stringify(trigger)}`);
  const menu = geometry.rect;
  // The menu surface itself — not only its items — stays in the window
  // viewport (the items check above covers each item; this pins the
  // surface edges).
  assert.ok(
    menu.top >= 0 && menu.left >= 0 && menu.right <= geometry.viewport.width && menu.bottom <= geometry.viewport.height,
    `${label}: menu surface escapes the viewport: ${JSON.stringify(menu)} in ${JSON.stringify(geometry.viewport)}`,
  );
  const GAP = 6; // AnchoredMenu GAP (components/settings/AnchoredMenu.tsx).
  const belowGap = menu.top - trigger.bottom; // flush-below: ≈ GAP.
  const aboveGap = trigger.top - menu.bottom; // flush-above: ≈ GAP.
  const flushBelow = Math.abs(belowGap - GAP) <= 3;
  const flushAbove = Math.abs(aboveGap - GAP) <= 3;
  const side = flushBelow && !flushAbove ? "bottom" : flushAbove && !flushBelow ? "top" : null;
  if (expectedSide !== null) {
    assert.equal(
      side,
      expectedSide,
      `${label}: menu must open ${expectedSide === "bottom" ? "below" : "above"} its trigger (top = trigger bottom + ${GAP}px gap, or menu bottom = trigger top - gap); ` +
        `got belowGap=${belowGap.toFixed(1)}px aboveGap=${aboveGap.toFixed(1)}px menu=${JSON.stringify(menu)} trigger=${JSON.stringify(trigger)} viewport=${JSON.stringify(geometry.viewport)}`,
    );
  } else {
    assert.ok(
      side !== null,
      `${label}: menu is not flush with its trigger on either side (belowGap=${belowGap.toFixed(1)}px aboveGap=${aboveGap.toFixed(1)}px, expected ≈${GAP}px); ` +
        `menu=${JSON.stringify(menu)} trigger=${JSON.stringify(trigger)} viewport=${JSON.stringify(geometry.viewport)}`,
    );
  }
  geometry.side = side;
  geometry.gapPx = side === "bottom" ? belowGap : aboveGap;
  // align="end": the menu's right edge tracks the trigger's right edge,
  // unless the primitive's viewport-margin clamp moved it (aligned left
  // would breach the 8px margin) — then containment above is the contract.
  const rightDelta = menu.right - trigger.right;
  const alignedLeft = trigger.right - menu.width;
  const clampedByMargin = alignedLeft < 8 || alignedLeft > Math.max(8, geometry.viewport.width - menu.width - 8);
  if (!clampedByMargin) {
    assert.ok(Math.abs(rightDelta) <= 2, `${label}: menu right edge must align with the trigger right edge (align="end"); delta=${rightDelta.toFixed(1)}px menu=${JSON.stringify(menu)} trigger=${JSON.stringify(trigger)}`);
  }
  geometry.rightEdgeDeltaPx = rightDelta;
  // Recorded, never asserted: how far a below-side menu reaches into the
  // composer dock region. The user accepted a menu that may cover the
  // composer's top; only the window viewport bounds it.
  const composer = geometry.composerRect;
  geometry.composerOverlapPx =
    composer && menu.bottom > composer.top && menu.top < composer.bottom
      ? Math.min(menu.bottom, composer.bottom) - Math.max(menu.top, composer.top)
      : 0;
  return geometry;
}

async function saveScreenshot(driver, name) {
  const dir = process.env.PI_TRANSCRIPT_DELETE_EVIDENCE_DIR || join(PATHS.tempRoot, "evidence");
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, await driver.captureScreenshot());
  return path;
}

/**
 * Real-input click on the rendered Delete action inside one message row.
 * The trigger center is measured, the pointer moves there (which also
 * reveals the hover-only action bar), and the press is dispatched as a
 * browser mouse event — never a programmatic `.click()`, which would fire
 * even on a clipped, invisible, or covered button. Returns what was hit.
 */
async function clickRenderedDelete(driver, messageId, label, { skipScroll = false } = {}) {
  await waitFor(() => rowRendered(driver, messageId), 30_000, `${label}: target row rendered`);
  const probe = () => driver.evaluate(`(() => {
    const labelOf = (b) => [b.getAttribute("aria-label"), b.title, b.textContent].filter(Boolean).join(" ").trim();
    const centerOf = (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }; };
    const row = document.querySelector(${JSON.stringify(`[data-message-id="${messageId}"]`)});
    // Row-anchored only: a missing or covered trigger on THIS row is a
    // failure. Never fall back to another row's button in the document.
    let candidate = null;
    if (row) {
      const buttons = Array.from(row.querySelectorAll("button")).filter((b) => !b.disabled);
      const match =
        buttons.find((b) => /delete message|删除消息/i.test(labelOf(b))) ||
        buttons.find((b) => ${DELETE_LABEL}.test(labelOf(b))) ||
        buttons.find((b) => b.classList.contains("danger") && /trash|delete/i.test(b.className + " " + b.innerHTML));
      if (match) {
        const c = centerOf(match);
        if (c.width > 0 && c.height > 0) {
          const inViewport = c.x >= 0 && c.y >= 0 && c.x <= window.innerWidth && c.y <= window.innerHeight;
          const hit = inViewport ? document.elementFromPoint(c.x, c.y) : null;
          const diag = { label: labelOf(match), center: c, inViewport, hit: hit ? (hit.getAttribute("aria-label") || hit.className || hit.tagName) : null };
          if (hit && (hit === match || match.contains(hit))) return { found: true, ...diag };
          candidate = diag;
        }
      }
    }
    const rowCenter = row ? centerOf(row) : null;
    return { found: false, candidate, rowCenter };
  })()`);
  const deadline = Date.now() + 20_000;
  let last = null;
  let scrolled = false;
  while (Date.now() < deadline) {
    last = await probe();
    if (last.found) {
      await driver.realClick(last.center.x, last.center.y);
      return { label: last.label, at: last.center };
    }
    // Position, never click, programmatically: bring the row into the
    // viewport once, then hover it so the hover-only action bar reveals.
    if (!skipScroll && !scrolled && last.rowCenter) {
      scrolled = true;
      await driver.evaluate(`document.querySelector(${JSON.stringify(`[data-message-id="${messageId}"]`)})?.scrollIntoView({ block: "center" })`);
      await new Promise((resolve) => setTimeout(resolve, 300));
      continue;
    }
    if (last.rowCenter) {
      const c = last.rowCenter;
      if (c.x >= 0 && c.y >= 0 && c.x <= 2000 && c.y <= 2000) await driver.moveMouse(c.x, c.y).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 350));
    } else {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  await saveScreenshot(driver, `delete-trigger-miss-${messageId}.png`).catch(() => {});
  assert.fail(`${label}: rendered Delete trigger on ${messageId} never became measurable and hit-testable at its center (last probe ${JSON.stringify(last)})`);
}

/**
 * ARIA surface of one row's delete trigger before any click. Availability
 * is decided by the host query on click, so every user-row trigger reads
 * as a (closed) menu trigger; the single-vs-menu distinction is proven by
 * the click outcome below (direct confirmation vs measured menu), not by
 * a renderer guess baked into the trigger.
 */
async function readTriggerAria(driver, messageId) {
  return driver.evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(`[data-message-id="${messageId}"]`)});
    const btn = row?.querySelector('button[aria-label="Delete message"], button[aria-label="删除消息"]')
      || Array.from(row?.querySelectorAll("button") ?? []).find((b) => /delete message|删除消息/i.test(b.getAttribute("aria-label") || ""));
    if (!btn) return { found: false };
    return {
      found: true,
      haspopup: btn.getAttribute("aria-haspopup"),
      expanded: btn.getAttribute("aria-expanded"),
      controls: btn.getAttribute("aria-controls"),
    };
  })()`);
}

/** Assert the anchored delete menu is not rendered open anywhere. */
async function assertNoMenuRendered(driver, label) {
  const geometry = await readMenuGeometry(driver).catch(() => ({ present: false }));
  assert.equal(geometry.present, false, `${label}: no delete menu may render for a single-scope trash (geometry ${JSON.stringify(geometry)})`);
  const anyMenu = await driver.evaluate(`Boolean(document.querySelector('.message-delete-menu-popover.is-open'))`);
  assert.equal(anyMenu, false, `${label}: an open delete-menu surface exists for a single-scope trash`);
}

/**
 * The single-scope rendered deletion: the row's trash has exactly one
 * applicable scope (single-version last turn), so the real click must NOT
 * render a menu — it opens that scope's confirmation directly. The dialog
 * is cancelled first (row preserved: no auto-delete), then the trash is
 * clicked again and the confirmation accepted with a real press on the
 * center-hit confirm button; the row leaves the rendered transcript.
 */
async function performSingleScopeDelete(driver, messageId, { label }) {
  const evidence = { messageId, mode: "single-scope-direct-confirm" };
  const aria = await readTriggerAria(driver, messageId);
  evidence.triggerAria = aria;
  assert.equal(aria.found, true, `${label}: delete trigger rendered on ${messageId}`);
  assert.equal(aria.haspopup, "menu", `${label}: pre-query trigger carries menu semantics until the host answers (${JSON.stringify(aria)})`);
  assert.equal(aria.expanded, "false", `${label}: pre-query trigger starts collapsed (${JSON.stringify(aria)})`);

  evidence.deleteButton = (await clickRenderedDelete(driver, messageId, label)).label;
  // Give a wrongly-rendered menu every chance to appear, then rule it out:
  // the confirmation must be the first surface this click produces.
  await new Promise((resolve) => setTimeout(resolve, 600));
  await assertNoMenuRendered(driver, label);
  const dialog = await waitForConfirmation(driver, 15_000);
  assert.ok(dialog, `${label}: single-scope trash opens the turn confirmation directly (no menu)`);
  assert.match(dialog.text || "", /delete this turn|删除本轮对话/i, `${label}: the direct confirmation is the turn scope's, got ${JSON.stringify(dialog.text)}`);
  evidence.dialog = dialog;
  evidence.screenshot = await saveScreenshot(driver, "single-scope-confirm.png");
  await assertNoMenuRendered(driver, `${label} with confirmation open`);

  // Cancel first: a single-scope click must never delete without confirming.
  evidence.cancelClicked = await clickConfirmation(driver, "cancel", label);
  await waitFor(async () => !(await readConfirmation(driver)).present, 15_000, `${label}: dialog dismissed by cancel`);
  assert.equal(await rowRendered(driver, messageId), true, `${label}: cancelling the direct confirmation keeps the row rendered`);
  evidence.cancelPreservedRow = true;

  // Reopen through the same direct path and confirm: the turn is deleted.
  await clickRenderedDelete(driver, messageId, `${label} (confirmed attempt)`);
  await new Promise((resolve) => setTimeout(resolve, 600));
  await assertNoMenuRendered(driver, `${label} (confirmed attempt)`);
  const dialog2 = await waitForConfirmation(driver, 15_000);
  assert.ok(dialog2, `${label}: direct confirmation reopens on the confirmed attempt`);
  evidence.confirmClicked = await clickConfirmation(driver, "confirm", label);
  await waitFor(async () => !(await rowRendered(driver, messageId)), 30_000, `${label}: confirmed single-scope delete removes the row`);
  evidence.rowGone = true;
  return evidence;
}

/**
 * Real-input click on one scoped-deletion menu item. The item must first
 * pass the full geometry contract (viewport-contained, unclipped,
 * hit-testable at its center); the press then lands on that center as a
 * browser mouse event. A missing or clipped menu fails the run — there is
 * no immediate-chip fallback.
 */
async function clickRenderedMenuItem(driver, scope, label, { expectedCount = null, expectedSide = "bottom" } = {}) {
  const pattern = MENU_LABELS[scope];
  const deadline = Date.now() + 12_000;
  let lastGeometry = null;
  let lastError = null;
  while (Date.now() < deadline) {
    const geometry = await readMenuGeometry(driver).catch((error) => { lastError = error; return null; });
    lastGeometry = geometry;
    if (geometry?.present) {
      try {
        assertMenuGeometry(geometry, label, { expectedCount, expectedSide });
        const item = geometry.items.find((entry) => pattern.test(entry.label) && !entry.disabled && entry.hitAtCenter);
        if (item) {
          await driver.realClick(item.center.x, item.center.y);
          return item.label;
        }
        lastError = new Error(`no enabled item matching ${pattern} in ${JSON.stringify(geometry.items.map((i) => i.label))}`);
      } catch (error) {
        lastError = error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.fail(`${label}: delete menu item for scope "${scope}" never became presentable and real-clickable (${lastError?.message ?? "no menu"}; last geometry ${JSON.stringify(lastGeometry)})`);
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

/** Real-input click on the dialog's confirm or cancel button. */
async function clickConfirmation(driver, kind, label) {
  const probe = () => driver.evaluate(`(() => {
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== "none" && s.visibility !== "hidden";
    };
    const labelOf = (b) => [b.getAttribute("aria-label"), b.title, b.textContent].filter(Boolean).join(" ").trim();
    const containers = Array.from(document.querySelectorAll(
      '[role="dialog"], [role="alertdialog"], dialog, [class*="modal" i], [class*="dialog" i], [class*="confirm" i]',
    )).filter(visible);
    let candidate = null;
    for (const scope of containers) {
      const buttons = Array.from(scope.querySelectorAll("button")).filter(
        (b) => visible(b) && !b.disabled,
      );
      const pick =
        ${kind === "confirm" ? `buttons.find((b) => ${CONFIRM_LABEL}.test(labelOf(b)))` : `buttons.find((b) => ${CANCEL_LABEL}.test(labelOf(b))) || buttons.find((b) => !${CONFIRM_LABEL}.test(labelOf(b)))`};
      if (!pick) continue;
      const r = pick.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      const hit = document.elementFromPoint(cx, cy);
      const diag = { label: labelOf(pick), center: { x: cx, y: cy }, rect: { x: r.x, y: r.y, width: r.width, height: r.height }, hit: hit ? (hit.getAttribute("aria-label") || hit.className || hit.tagName) : null };
      if (hit && (hit === pick || pick.contains(hit))) return { found: true, ...diag };
      candidate = candidate ?? diag;
    }
    return { found: false, candidate };
  })()`);
  const deadline = Date.now() + 15_000;
  let last = null;
  while (Date.now() < deadline) {
    last = await probe();
    if (last.found) {
      await driver.realClick(last.center.x, last.center.y);
      return last.label;
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  await saveScreenshot(driver, `confirmation-${kind}-miss.png`).catch(() => {});
  assert.fail(`${label}: confirmation ${kind} button never became hit-testable at its center (last probe ${JSON.stringify(last)})`);
}

/**
 * Monotonic stage timer for the heavy-child (session G) diagnostic only.
 * `snapshot()` reports each begun stage's elapsed milliseconds and whether
 * it completed; a stage still in progress at snapshot time (the stage that
 * timed out) reports `completed: false` with its elapsed-so-far. Recording
 * only — no timeout, retry, or assertion changes anywhere.
 */
function createStageTimings() {
  const stages = new Map();
  let fineTiming = null;
  return {
    // Additive in-page fine timing (see transcript-delete-fine-timing.mjs);
    // recorded verbatim, never part of a stage or a gate.
    recordFineTiming(summary) { fineTiming = summary; },
    snapshotFineTiming() { return fineTiming; },
    begin(name) {
      if (!stages.has(name)) stages.set(name, { startedAt: Date.now(), endedAt: null });
    },
    end(name) {
      const stage = stages.get(name);
      if (stage && stage.endedAt === null) stage.endedAt = Date.now();
    },
    snapshot() {
      const now = Date.now();
      const out = {};
      for (const [name, stage] of stages) {
        out[name] = { elapsedMs: (stage.endedAt ?? now) - stage.startedAt, completed: stage.endedAt !== null };
      }
      return out;
    },
  };
}

/**
 * The full rendered deletion for one menu scope: real-click the row's trash,
 * real-click the scope's menu item (geometry-verified first), then handle
 * the confirmation with real clicks — every scope ("revision", "turn",
 * "after") must show the dialog (cancelling it keeps the transcript
 * untouched when `cancelProbe` is set). A missing/clipped menu or dialog
 * fails the run; there is no legacy immediate-chip fallback.
 * `expectRowGone` is false for the revision scope, where the root row stays
 * and shows the adjacent version. Rows with exactly one applicable scope
 * never reach this helper — see `performSingleScopeDelete`.
 * `stageTimings` is an optional recorder (see `createStageTimings`); only
 * the session G caller passes one, purely to time each stage on failure.
 * Passing it (with no cancel attempt and the row expected gone — the
 * session G shape) also gates a minimal in-page probe recording exactly two
 * renderer-clock durations the 250 ms geometry poll cannot see: trigger
 * click -> menu logical open (the `.is-open` class AnchoredMenu adds after
 * positioning, not the hidden first mount, not paint, and never a geometry
 * pass) and confirm click -> target-row DOM disappearance. The poll above
 * stays the geometry gate and its stage timing. On a successful delete the
 * enabled probe must yield both durations; on failure the original error
 * propagates unmasked.
 */
async function performRenderedDelete(driver, messageId, { label, menuItem, confirmation = "optional", cancelProbe = false, expectRowGone = true, expectedMenuCount = null, expectedSide = "bottom", stageTimings = null }) {
  assert.ok(menuItem, `${label}: performRenderedDelete requires a menu scope`);
  const evidence = { messageId, menuItem, confirmationExpected: confirmation, cancelProbe };
  const fineEnabled = Boolean(stageTimings && !cancelProbe && expectRowGone);
  if (fineEnabled) {
    try {
      // Bounded like the other diagnostic probes: a wedged renderer must
      // not stall the delete path on additive timing evidence. A timed-out
      // install may still land in the page late; the finally below always
      // queues the collect/remove evaluate when enabled, so it cannot
      // leave the probe behind.
      await diagnosticProbe(installFineTiming(driver, messageId), 5_000);
    } catch {}
  }
  try {
  stageTimings?.begin("deleteTriggerClick");
  evidence.deleteButton = (await clickRenderedDelete(driver, messageId, label)).label;
  stageTimings?.end("deleteTriggerClick");

  stageTimings?.begin("menuGeometryWait");
  evidence.menuGeometry = await waitForMenuGeometry(driver, label, { expectedCount: expectedMenuCount, expectedSide });
  stageTimings?.end("menuGeometryWait");
  stageTimings?.begin("menuItemClick");
  evidence.menuItemClicked = await clickRenderedMenuItem(driver, menuItem, label, { expectedCount: expectedMenuCount, expectedSide });
  stageTimings?.end("menuItemClick");

  stageTimings?.begin("confirmationWait");
  const dialog = await waitForConfirmation(driver, confirmation === "required" ? 15_000 : 4_000);
  stageTimings?.end("confirmationWait");
  if (!dialog) {
    evidence.confirmation = "immediate-no-dialog";
    assert.ok(confirmation !== "required", `${label}: scope "${menuItem}" must show a confirmation dialog`);
    assert.ok(!REQUIRE_CONFIRMATION, `${label}: this build deletes without a confirmation dialog (PI_TRANSCRIPT_DELETE_REQUIRE_CONFIRMATION=1)`);
  } else {
    evidence.dialog = dialog;
    if (cancelProbe) {
      stageTimings?.begin("cancelClick");
      evidence.cancelClicked = await clickConfirmation(driver, "cancel", label);
      stageTimings?.end("cancelClick");
      stageTimings?.begin("cancelDismissWait");
      await waitFor(async () => !(await readConfirmation(driver)).present, 15_000, `${label}: dialog dismissed by cancel`);
      stageTimings?.end("cancelDismissWait");
      assert.equal(await rowRendered(driver, messageId), true, `${label}: cancelling the confirmation keeps the row rendered`);
      evidence.cancelPreservedTurn = true;
      // Reopen through the same rendered path: chip, menu item, dialog.
      stageTimings?.begin("deleteTriggerClickOnConfirmAttempt");
      await clickRenderedDelete(driver, messageId, `${label} (confirmed attempt)`);
      stageTimings?.end("deleteTriggerClickOnConfirmAttempt");
      stageTimings?.begin("menuItemClickOnConfirmAttempt");
      evidence.menuItemClickedOnConfirmAttempt = await clickRenderedMenuItem(driver, menuItem, `${label} (confirmed attempt)`, { expectedCount: expectedMenuCount, expectedSide });
      stageTimings?.end("menuItemClickOnConfirmAttempt");
      stageTimings?.begin("confirmationWaitOnConfirmAttempt");
      evidence.dialogOnConfirmAttempt = await waitForConfirmation(driver, 15_000);
      stageTimings?.end("confirmationWaitOnConfirmAttempt");
      assert.ok(evidence.dialogOnConfirmAttempt, `${label}: confirmation dialog reappears on the confirmed attempt`);
    }
    stageTimings?.begin("confirmClick");
    evidence.confirmClicked = await clickConfirmation(driver, "confirm", label);
    stageTimings?.end("confirmClick");
    evidence.confirmation = cancelProbe ? "dialog-cancel-then-confirm" : "dialog-confirm";
  }

  if (expectRowGone) {
    stageTimings?.begin("rowGoneWait");
    await waitFor(async () => !(await rowRendered(driver, messageId)), 30_000, `${label}: deleted row leaves the rendered transcript`);
    stageTimings?.end("rowGoneWait");
  }
  } finally {
    // Additive evidence only: collect never throws (failures yield the
    // null pair), so this finally cannot mask the original error or loosen
    // any timeout/assertion above. On success the summary lands
    // on `evidence.fineTiming` before the return value is handed out; on
    // failure it is still recorded on the stage recorder for diagnostics.
    if (fineEnabled) {
      // Unconditional when enabled (install success or timeout alike):
      // collect snapshots the stamps and removes the probe in the page.
      // Bounded like the other diagnostic probes; collect itself never
      // throws, so a failure here only ever yields the null pair.
      let summary = { triggerClickToMenuOpenMs: null, confirmClickToRowDomGoneMs: null };
      try {
        summary = await diagnosticProbe(collectFineTiming(driver), 5_000);
      } catch {}
      evidence.fineTiming = summary;
      stageTimings.recordFineTiming?.(summary);
    }
  }
  // Success-only requirement (unreachable when the body above threw, so
  // the original error is never masked): a completed large-sample delete
  // must carry both precise durations.
  if (fineEnabled) {
    assert.ok(
      Number.isFinite(evidence.fineTiming?.triggerClickToMenuOpenMs)
        && Number.isFinite(evidence.fineTiming?.confirmClickToRowDomGoneMs),
      `${label}: heavy fine timing requires both trigger->menu-open and confirm->row-gone durations`,
    );
  }
  return evidence;
}

/** Wait until the open menu passes the geometry contract; fail with evidence. */
async function waitForMenuGeometry(driver, label, { expectedCount = null, expectedSide = null, timeoutMs = 12_000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let lastError = null;
  while (Date.now() < deadline) {
    const geometry = await readMenuGeometry(driver).catch((error) => { lastError = error; return null; });
    last = geometry;
    if (geometry?.present) {
      try {
        return assertMenuGeometry(geometry, label, { expectedCount, expectedSide });
      } catch (error) {
        lastError = error;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.fail(`${label}: delete menu never became presentable (${lastError?.message ?? "no menu"}; last geometry ${JSON.stringify(last)})`);
}

/**
 * Menu geometry/lifecycle on the long synthetic session D: real-input
 * opening at top/middle/bottom scroll positions and a narrow viewport,
 * keyboard navigation and focus, Escape/outside-press close, scroll
 * handling, the user-only delete entry point (the assistant bottom
 * toolbar carries no delete action), and the 2-item vs 3-item menu shapes.
 * Screenshots land in the evidence dir named by the returned paths.
 */
async function runMenuGeometryPhase(driver) {
  const evidence = { openings: [], keyboard: {}, assistantAbsence: {} };
  // A long session opens on its latest window; rows above it mount only
  // through the real scroll-to-top path (grow the window, then fetch older
  // pages). Drive that path until the target row is in the DOM — the
  // latest window not mounting the first row is normal product behavior,
  // not a failure to wait on.
  const ensureMounted = async (messageId, label) => {
    const deadline = Date.now() + 90_000;
    let lastState = null;
    while (Date.now() < deadline) {
      if (await rowRendered(driver, messageId)) return;
      // Real wheel input over the transcript drives the production
      // scroll-to-top path (window growth, then older-page fetches). A
      // programmatic scrollTo does not reliably reach that path.
      const viewport = await driver.evaluate(`(() => {
        const scroller = document.querySelector('[data-scroll-owner="transcript"]');
        if (!scroller) return null;
        const r = scroller.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2, scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight };
      })()`);
      lastState = viewport;
      if (viewport) {
        for (let tick = 0; tick < 12; tick += 1) {
          await driver.realWheel(viewport.x, viewport.y, -1200);
          await new Promise((resolve) => setTimeout(resolve, 60));
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
    await saveScreenshot(driver, `ensure-mounted-miss-${messageId}.png`).catch(() => {});
    assert.fail(`${label}: row ${messageId} never mounted through the scroll-to-top path (last scroller state ${JSON.stringify(lastState)})`);
  };
  const scrollRowTo = async (messageId, label) => {
    await ensureMounted(messageId, label);
    // One positioning pass can be undone by follow/prepend anchoring while
    // the window settles; re-apply until the row center is in the viewport.
    const deadline = Date.now() + 15_000;
    let lastCenter = null;
    while (Date.now() < deadline) {
      const measure = await driver.evaluate(`(() => {
        const row = document.querySelector(${JSON.stringify(`[data-message-id="${messageId}"]`)});
        const scroller = document.querySelector('[data-scroll-owner="transcript"]');
        if (!row) return null;
        const r = row.getBoundingClientRect();
        const sr = scroller?.getBoundingClientRect();
        return {
          rowY: r.top + r.height / 2,
          scrollerCx: sr ? sr.left + sr.width / 2 : window.innerWidth / 2,
          scrollerCy: sr ? sr.top + sr.height / 2 : window.innerHeight / 2,
          viewportCenterY: window.innerHeight / 2,
        };
      })()`);
      lastCenter = measure;
      if (measure) {
        // Real wheel input: a programmatic scrollTop assignment is undone
        // by the transcript's follow anchoring in this pane state.
        const delta = Math.max(-4000, Math.min(4000, measure.rowY - measure.viewportCenterY));
        await driver.realWheel(measure.scrollerCx, measure.scrollerCy, delta);
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
      const settled = await driver.evaluate(`(() => {
        const row = document.querySelector(${JSON.stringify(`[data-message-id="${messageId}"]`)});
        if (!row) return null;
        const r = row.getBoundingClientRect();
        return { y: r.top + r.height / 2, inViewport: r.top + r.height / 2 >= 0 && r.top + r.height / 2 <= window.innerHeight };
      })()`);
      if (settled?.inViewport) return;
      lastCenter = settled;
    }
    assert.fail(`${label}: row ${messageId} never settled in the viewport (last center ${JSON.stringify(lastCenter)})`);
  };
  // `place` positions the trigger inside the window viewport before the
  // real-input opening, so direction is asserted where it bites:
  // "center" (default, mid-viewport row), "tail" (latest row settled at
  // the transcript end, just above the composer dock — the menu still
  // opens below and may overlap the dock, which is the accepted default —
  // and a real item click there proves it stays usable), and "toparea"
  // (trigger placed in the band that fits below at tall height but not
  // at short height; the caller then shrinks the CDP viewport and
  // dispatches a synthetic resize — see the flip probe). scrollIntoView
  // only positions; every activation is a real CDP press.
  const openAndMeasure = async (messageId, label, expectedCount, { expectedSide = "bottom", place = "center" } = {}) => {
    if (place === "tail") {
      await ensureMounted(messageId, label);
      // Settle at the transcript end (real wheel to the bottom), then
      // nudge with real wheel input until the row's trigger bottom sits
      // above the composer dock top: the last row fully opaque above the
      // dock reserve, NOT centered. scrollRowTo would re-center it into
      // mid-viewport and hide the dock-overlap case this placement proves.
      const ensureAtTail = async () => {
        const deadline = Date.now() + 30_000;
        let state = null;
        while (Date.now() < deadline) {
          state = await driver.evaluate(`(() => {
            const row = document.querySelector(${JSON.stringify(`[data-message-id="${messageId}"]`)});
            const scroller = document.querySelector('[data-scroll-owner="transcript"]');
            const dock = document.querySelector(".composer-dock-docked") || document.querySelector(".composer-dock");
            if (!row || !scroller) return null;
            const r = row.getBoundingClientRect();
            const sr = scroller.getBoundingClientRect();
            const dr = dock?.getBoundingClientRect();
            const trigger = row.querySelector('.message-delete-menu-anchor button');
            const tr = trigger?.getBoundingClientRect();
            return {
              rowBottom: r.bottom,
              triggerBottom: tr ? tr.bottom : null,
              dockTop: dr ? dr.top : null,
              scrollerCx: sr.left + sr.width / 2, scrollerCy: sr.top + sr.height / 2,
              scrollTop: scroller.scrollTop, scrollHeight: scroller.scrollHeight, clientHeight: scroller.clientHeight,
            };
          })()`);
          if (!state) break;
          const atEnd = Math.abs(state.scrollTop + state.clientHeight - state.scrollHeight) <= 4;
          const triggerAboveDock = state.triggerBottom !== null && state.dockTop !== null && state.triggerBottom <= state.dockTop;
          if (atEnd && triggerAboveDock) return state;
          // Real wheel toward the end (down = positive delta); also lifts
          // the veil/follow anchoring that can undo a programmatic scroll.
          await driver.realWheel(state.scrollerCx, state.scrollerCy, 1200);
          await new Promise((resolve) => setTimeout(resolve, 350));
        }
        return state;
      };
      const tail = await ensureAtTail();
      assert.ok(tail?.triggerBottom !== null && tail?.dockTop !== null && tail.triggerBottom <= tail.dockTop + 2, `${label}: latest row never settled at the tail with its trigger above the composer dock (last state ${JSON.stringify(tail)})`);
      evidence.tailPlacement = tail;
    } else if (place === "toparea") {
      await ensureMounted(messageId, label);
      // Position the trigger in the lower-middle band of the (tall)
      // viewport by real wheel nudges (open-below fits at 800px tall),
      // then let the caller shrink the CDP viewport and dispatch a
      // synthetic resize so the open surface re-measures and flips
      // above. Placing the trigger low directly in a short window is
      // impossible to click through — the composer dock covers the lower
      // viewport there.
      const placeTop = async () => {
        const deadline = Date.now() + 30_000;
        let state = null;
        while (Date.now() < deadline) {
          state = await driver.evaluate(`(() => {
            const row = document.querySelector(${JSON.stringify(`[data-message-id="${messageId}"]`)});
            const scroller = document.querySelector('[data-scroll-owner="transcript"]');
            if (!row || !scroller) return null;
            const anchor = row.querySelector(".message-delete-menu-anchor button");
            const tr = anchor?.getBoundingClientRect() ?? row.getBoundingClientRect();
            const sr = scroller.getBoundingClientRect();
            return {
              triggerTop: tr.top, triggerBottom: tr.bottom,
              scrollerCx: sr.left + sr.width / 2, scrollerCy: sr.top + sr.height / 2,
              innerHeight: window.innerHeight,
            };
          })()`);
          if (!state) break;
          if (Math.abs(state.triggerTop - 218) <= 12) return state;
          const delta = Math.max(-1200, Math.min(1200, state.triggerTop - 218));
          await driver.realWheel(state.scrollerCx, state.scrollerCy, delta);
          await new Promise((resolve) => setTimeout(resolve, 300));
        }
        return state;
      };
      const placedTop = await placeTop();
      assert.ok(placedTop && Math.abs(placedTop.triggerTop - 218) <= 20, `${label}: trigger never placed near the viewport top for the resize-flip probe (last state ${JSON.stringify(placedTop)})`);
      evidence.topPlacement = placedTop;
    } else {
      await scrollRowTo(messageId, label);
    }
    await clickRenderedDelete(driver, messageId, label);
    const geometry = await waitForMenuGeometry(driver, label, { expectedCount, expectedSide });
    const shot = await saveScreenshot(driver, `${label.replace(/[^a-z0-9]+/gi, "-")}.png`);
    evidence.openings.push({ label, expectedCount, expectedSide, place, screenshot: shot, geometry });
    return geometry;
  };
  const menuPresent = async () => (await readMenuGeometry(driver).catch(() => ({ present: false }))).present === true;

  // --- Openings: top (single-version, 2 items), middle, bottom. ---
  await openAndMeasure("del-d-u01", "geometry top single-version", 2);

  // Keyboard: opening focuses the first item (the turn item here);
  // arrows wrap in both directions; Home/End jump.
  await waitFor(async () => {
    const g = await readMenuGeometry(driver);
    return MENU_LABELS.turn.test(g.activeLabel || "");
  }, 10_000, "geometry: opening focuses the first item");
  await driver.realKey("ArrowDown");
  await waitFor(async () => {
    const g = await readMenuGeometry(driver);
    return MENU_LABELS.after.test(g.activeLabel || "");
  }, 10_000, "geometry: ArrowDown moves focus to the after item");
  await driver.realKey("ArrowDown");
  await waitFor(async () => {
    const g = await readMenuGeometry(driver);
    return MENU_LABELS.turn.test(g.activeLabel || "");
  }, 10_000, "geometry: ArrowDown wraps to the first item");
  await driver.realKey("ArrowUp");
  await waitFor(async () => {
    const g = await readMenuGeometry(driver);
    return MENU_LABELS.after.test(g.activeLabel || "");
  }, 10_000, "geometry: ArrowUp wraps to the last item");
  await driver.realKey("Home");
  await waitFor(async () => {
    const g = await readMenuGeometry(driver);
    return MENU_LABELS.turn.test(g.activeLabel || "");
  }, 10_000, "geometry: Home focuses the first item");
  await driver.realKey("End");
  await waitFor(async () => {
    const g = await readMenuGeometry(driver);
    return MENU_LABELS.after.test(g.activeLabel || "");
  }, 10_000, "geometry: End focuses the last item");
  evidence.keyboard.navigation = "arrow-wrap-home-end-pass";

  // Real Enter activation on the focused after item: the native button
  // click opens the after confirmation; cancelling it by real mouse press
  // keeps this disposable long-session fixture untouched for later steps.
  await driver.realKey("Enter");
  const enterDialog = await waitForConfirmation(driver, 15_000);
  assert.ok(enterDialog, "geometry: Enter on the after item opens its confirmation");
  assert.equal(await menuPresent(), false, "geometry: Enter activation closes the menu before confirming");
  evidence.keyboard.enterCancelClicked = await clickConfirmation(driver, "cancel", "geometry Enter activation");
  await waitFor(async () => !(await readConfirmation(driver)).present, 15_000, "geometry: Enter confirmation cancelled");
  assert.equal(await rowRendered(driver, "del-d-u01"), true, "geometry: cancelling the Enter-opened confirmation deletes nothing");
  evidence.keyboard.enterActivation = "after-confirm-cancel-by-real-click";
  await openAndMeasure("del-d-u01", "geometry keyboard escape reopen", 2);
  // Escape closes and returns focus to the trash trigger.
  await driver.realKey("Escape");
  await waitFor(async () => !(await menuPresent()), 10_000, "geometry: Escape closes the menu");
  const focusAfterEscape = await driver.evaluate(`(() => {
    const el = document.activeElement;
    return (el?.getAttribute?.("aria-label") || el?.textContent || "").trim().slice(0, 80);
  })()`);
  evidence.keyboard.escapeFocus = focusAfterEscape;
  assert.ok(DELETE_LABEL.test(focusAfterEscape) || /delete/i.test(focusAfterEscape), `geometry: Escape restores focus to the delete trigger, got ${JSON.stringify(focusAfterEscape)}`);

  // --- Middle opening (explicit below-side direction) + outside-press close. ---
  await openAndMeasure("del-d-u20", "geometry middle", 2, { expectedSide: "bottom" });
  const outside = await driver.evaluate(`(() => {
    const menu = document.querySelector(".message-delete-menu-popover");
    const scroller = document.querySelector('[data-scroll-owner="transcript"]');
    const scope = scroller || document.body;
    const r = scope.getBoundingClientRect();
    return { x: Math.max(8, r.left + 16), y: Math.max(8, r.top + 16) };
  })()`);
  await driver.realClick(outside.x, outside.y);
  await waitFor(async () => !(await menuPresent()), 10_000, "geometry: outside press closes the menu");
  evidence.outsidePressClose = true;

  // --- Last-turn single-scope probe: turn 40 is single-version with
  // nothing after it, so its trash has exactly one applicable scope. A
  // real click must render NO menu and open the turn confirmation
  // directly; cancelling keeps this disposable fixture intact. The
  // menu-bearing tail probes below therefore use turn 39 (turn 40 after
  // it still leaves two scopes: this turn / everything after). ---
  await ensureMounted("del-d-u40", "geometry last-turn single-scope");
  const lastAria = await readTriggerAria(driver, "del-d-u40");
  evidence.lastTurnSingleScope = { triggerAria: lastAria };
  assert.equal(lastAria.found, true, "geometry last-turn: delete trigger rendered on turn 40");
  assert.equal(lastAria.haspopup, "menu", `geometry last-turn: pre-query trigger carries menu semantics until the host answers (${JSON.stringify(lastAria)})`);
  assert.equal(lastAria.expanded, "false", `geometry last-turn: pre-query trigger starts collapsed (${JSON.stringify(lastAria)})`);
  await clickRenderedDelete(driver, "del-d-u40", "geometry last-turn single-scope");
  await new Promise((resolve) => setTimeout(resolve, 600));
  await assertNoMenuRendered(driver, "geometry last-turn");
  const lastDialog = await waitForConfirmation(driver, 15_000);
  assert.ok(lastDialog, "geometry last-turn: the single-scope click opens the turn confirmation directly, without a menu");
  evidence.lastTurnSingleScope.dialogText = lastDialog.text;
  evidence.lastTurnSingleScope.cancelClicked = await clickConfirmation(driver, "cancel", "geometry last-turn");
  await waitFor(async () => !(await readConfirmation(driver)).present, 15_000, "geometry last-turn: confirmation cancelled");
  assert.equal(await rowRendered(driver, "del-d-u40"), true, "geometry last-turn: cancelling deletes nothing");
  evidence.lastTurnSingleScope.cancelPreservedRow = true;

  // --- Tail opening: turn 39 settled at the transcript end, trigger
  // just above the composer dock. The user-chosen default still opens
  // BELOW the trigger (the menu may overlap the composer's top; only the
  // window viewport bounds it), and a real CDP press on a menu item there
  // proves the overlapped menu stays clickable. The after item is used
  // because its confirmation cancel keeps this disposable fixture intact
  // for the scroll probe below. Then: scroll probe — the anchored
  // surface follows its trigger while in view, or closes when it leaves. ---
  const tailGeometry = await openAndMeasure("del-d-u39", "geometry tail below-side", 2, { expectedSide: "bottom", place: "tail" });
  evidence.tail = { side: tailGeometry.side, gapPx: tailGeometry.gapPx, composerOverlapPx: tailGeometry.composerOverlapPx, placement: evidence.tailPlacement };
  evidence.tail.itemClicked = await clickRenderedMenuItem(driver, "after", "geometry tail below-side item click", { expectedCount: 2, expectedSide: "bottom" });
  const tailDialog = await waitForConfirmation(driver, 15_000);
  assert.ok(tailDialog, "geometry tail: the after item opens its confirmation from the below-side menu");
  evidence.tail.cancelClicked = await clickConfirmation(driver, "cancel", "geometry tail below-side");
  await waitFor(async () => !(await readConfirmation(driver)).present, 15_000, "geometry tail: confirmation cancelled");
  assert.equal(await rowRendered(driver, "del-d-u39"), true, "geometry tail: cancelling deletes nothing");
  assert.equal(await menuPresent(), false, "geometry tail: menu closed after the item activation");
  // Reopen at the tail for the scroll probe (same placement, no delete).
  await openAndMeasure("del-d-u39", "geometry bottom", 2, { expectedSide: "bottom", place: "tail" });
  const beforeScroll = await readMenuGeometry(driver);
  // Real wheel input scrolls the transcript up by ~600px; wait until the
  // scroller actually moved, then judge the anchored surface: it must
  // either follow its trigger or close — never stay frozen in place.
  const scrollProbe = await driver.evaluate(`(() => {
    const scroller = document.querySelector('[data-scroll-owner="transcript"]');
    return scroller ? { x: scroller.scrollLeft + scroller.getBoundingClientRect().left + scroller.clientWidth / 2, y: scroller.getBoundingClientRect().top + scroller.clientHeight / 2, scrollTop: scroller.scrollTop } : null;
  })()`);
  assert.ok(scrollProbe, "geometry scroll probe: transcript scroller measurable");
  await driver.realWheel(scrollProbe.x, scrollProbe.y, -600);
  await waitFor(async () => {
    const now = await driver.evaluate(`document.querySelector('[data-scroll-owner="transcript"]')?.scrollTop ?? null`);
    return now !== null && Math.abs(now - scrollProbe.scrollTop) > 40;
  }, 15_000, "geometry scroll probe: scroller moved under real wheel input");
  await new Promise((resolve) => setTimeout(resolve, 500));
  const afterScroll = await readMenuGeometry(driver).catch(() => ({ present: false }));
  if (afterScroll.present) {
    assertMenuGeometry(afterScroll, "geometry after scroll");
    const dy = Math.abs(afterScroll.rect.y - beforeScroll.rect.y);
    assert.ok(dy > 40, `geometry: menu must follow a scrolled trigger (moved ${dy}px) or close`);
    evidence.scroll = { behavior: "followed-trigger", dy };
  } else {
    evidence.scroll = { behavior: "closed-on-scroll-away" };
  }
  if (await menuPresent()) await driver.realKey("Escape");
  await waitFor(async () => !(await menuPresent()), 10_000, "geometry: menu closed after scroll probe");

  // --- Multi-version shape (3 items) on the same long page, below-side. ---
  await openAndMeasure("del-d-u10", "geometry multi-version", 3, { expectedSide: "bottom" });
  await driver.realKey("Escape");
  await waitFor(async () => !(await menuPresent()), 10_000, "geometry: Escape closes the multi-version menu");

  // --- Narrow viewports: (a) 720x720 still opens below its trigger;
  // (b) a short 1200x320 window reached by shrinking with the menu open,
  // the menu at the placed-low trigger, flips the shared primitive
  // ABOVE the trigger (flush gap, top edge inside the viewport, right
  // edge aligned) — the flip is a primitive contract, the caller's
  // default stays below. Both prove a real menu item stays clickable;
  // the after item's confirmation cancel keeps the fixture intact. ---
  await driver.setViewport(720, 720);
  try {
    const narrow720 = await openAndMeasure("del-d-u20", "geometry narrow 720", 2, { expectedSide: "bottom" });
    assert.ok(narrow720.rect.right <= 720 && narrow720.rect.bottom <= 720, "geometry narrow 720: menu escapes the narrow viewport");
    evidence.narrow720 = { side: narrow720.side, gapPx: narrow720.gapPx, rightEdgeDeltaPx: narrow720.rightEdgeDeltaPx };
    evidence.narrow720.itemClicked = await clickRenderedMenuItem(driver, "after", "geometry narrow 720 item click", { expectedCount: 2, expectedSide: "bottom" });
    const narrow720Dialog = await waitForConfirmation(driver, 15_000);
    assert.ok(narrow720Dialog, "geometry narrow 720: the after item opens its confirmation");
    await clickConfirmation(driver, "cancel", "geometry narrow 720");
    await waitFor(async () => !(await readConfirmation(driver)).present, 15_000, "geometry narrow 720: confirmation cancelled");
  } finally {
    await driver.setViewport(null, null);
  }

  // Narrow-click at 560 wide (below-side, confirmation cancel by a real
  // press), then the flip probe. Placing a trigger low enough to force
  // the flip directly in a short window is not clickable at all there —
  // the composer dock covers the whole lower viewport (measured at
  // heights 180/320: the hit lands on the composer toolbar). So the flip
  // Test-tooling limit, stated plainly: CDP device-metric overrides
  // change the viewport box without firing a window `resize` event, and
  // this harness does not resize the real OS window, so a real
  // drag-resize is NOT exercised here. The flip is therefore verified by
  // opening below in a tall window, shrinking the CDP viewport to
  // 1200x320, and dispatching a synthetic resize from the test side to
  // drive the primitive's existing window-resize listener — the
  // placement/flip math under the new size plus that listener is what
  // the assertions below prove. (Flipped items stay real-clickable.)
  await driver.setViewport(560, 720);
  try {
    const narrow560 = await openAndMeasure("del-d-u20", "geometry narrow 560", 2, { expectedSide: "bottom" });
    assert.ok(narrow560.rect.right <= 560 && narrow560.rect.bottom <= 720, "geometry narrow 560: menu escapes the narrow viewport");
    evidence.narrow560 = { side: narrow560.side, gapPx: narrow560.gapPx, rightEdgeDeltaPx: narrow560.rightEdgeDeltaPx };
    evidence.narrow560.itemClicked = await clickRenderedMenuItem(driver, "after", "geometry narrow 560 item click", { expectedCount: 2, expectedSide: "bottom" });
    const narrow560Dialog = await waitForConfirmation(driver, 15_000);
    assert.ok(narrow560Dialog, "geometry narrow 560: the after item opens its confirmation");
    await clickConfirmation(driver, "cancel", "geometry narrow 560");
    await waitFor(async () => !(await readConfirmation(driver)).present, 15_000, "geometry narrow 560: confirmation cancelled");
  } finally {
    await driver.setViewport(null, null);
  }

  const flipOpened = await openAndMeasure("del-d-u20", "geometry flip opened below", 2, { expectedSide: "bottom", place: "toparea" });
  evidence.flipOpenedBelow = { side: flipOpened.side, gapPx: flipOpened.gapPx, triggerTop: flipOpened.anchorRect?.top };
  await driver.setViewport(1200, 320);
  // Bridge the tooling limit above: the CDP override resized the
  // viewport box silently, so dispatch the resize the OS would have
  // delivered, letting the primitive's own window listener re-measure.
  // Test-side only; no production code simulates anything.
  evidence.flipResizeDispatched = await driver.evaluate(`(() => {
    window.dispatchEvent(new Event("resize"));
    return { innerWidth: window.innerWidth, innerHeight: window.innerHeight };
  })()`);
  try {
    const flipped = await waitForMenuGeometry(driver, "geometry short flip", { expectedCount: 2, expectedSide: "top" });
    const flipShot = await saveScreenshot(driver, "geometry-short-flip.png");
    assert.ok(flipped.rect.top >= 0 && flipped.rect.right <= 1200 && flipped.rect.bottom <= 320, "geometry short flip: menu escapes the short viewport");
    evidence.flip = { side: flipped.side, gapPx: flipped.gapPx, rightEdgeDeltaPx: flipped.rightEdgeDeltaPx, placement: evidence.topPlacement, screenshot: flipShot };
    evidence.flip.itemClicked = await clickRenderedMenuItem(driver, "after", "geometry short flip item click", { expectedCount: 2, expectedSide: "top" });
    const flipDialog = await waitForConfirmation(driver, 15_000);
    assert.ok(flipDialog, "geometry short flip: the after item opens its confirmation from the flipped menu");
    await clickConfirmation(driver, "cancel", "geometry short flip");
    await waitFor(async () => !(await readConfirmation(driver)).present, 15_000, "geometry short flip: confirmation cancelled");
    assert.equal(await rowRendered(driver, "del-d-u20"), true, "geometry short flip: cancelling deletes nothing");
  } finally {
    await driver.setViewport(null, null);
  }

  // --- Assistant bottom toolbar: NO delete entry at all. ---
  // Deletion lives exclusively on the eligible top-level user row's trash
  // menu (whose delete-after item is driven by the real user-menu journeys
  // above and in session C). The assistant footer must not offer a delete
  // whose label is ambiguous about what it removes; this probe fails if
  // any delete-labelled button exists in the assistant turn, while the
  // Copy/Fork/Regenerate actions remain.
  await scrollRowTo("del-d-a20", "geometry assistant absence");
  // The assistant toolbar is hover-revealed; move over the row first.
  const assistantRowCenter = await driver.evaluate(`(() => {
    const row = document.querySelector('[data-message-id="del-d-a20"]');
    if (!row) return null;
    const r = row.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  if (assistantRowCenter) await driver.moveMouse(assistantRowCenter.x, assistantRowCenter.y);
  await new Promise((resolve) => setTimeout(resolve, 350));
  const assistantProbe = await driver.evaluate(`(() => {
    const row = document.querySelector('[data-message-id="del-d-a20"]');
    // The bottom toolbar lives in the turn container, not inside the
    // message-id row element; scope to this turn only.
    const scope = row?.closest(".assistant-turn") ?? row;
    const labelOf = (b) => [b.getAttribute("aria-label"), b.title, b.textContent].filter(Boolean).join(" ").trim();
    const buttons = Array.from(scope?.querySelectorAll(".message-actions button") ?? []);
    const labels = buttons.map(labelOf);
    const deleteLabels = labels.filter((label) => /delete|删除/i.test(label));
    return { labels, deleteLabels };
  })()`);
  assert.deepEqual(assistantProbe.deleteLabels, [], `geometry: assistant bottom toolbar carries no delete action (${JSON.stringify(assistantProbe)})`);
  assert.ok(assistantProbe.labels.some((label) => /copy/i.test(label)), `geometry: assistant Copy action remains (${JSON.stringify(assistantProbe.labels)})`);
  assert.equal(await menuPresent(), false, "geometry: no delete menu is open from the assistant toolbar");
  evidence.assistantAbsence = { deleteLabels: assistantProbe.deleteLabels, buttonLabels: assistantProbe.labels };
  evidence.assistantScreenshot = await saveScreenshot(driver, "geometry-assistant-no-delete.png");
  assert.equal(await rowRendered(driver, "del-d-u20"), true, "geometry: the owning user turn remains rendered (its trash menu is the delete entry)");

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
      compactionIds: (session.compactions ?? []).map((record) => record?.id).filter((id) => typeof id === "string"),
      activeCompactionId: typeof session.compaction?.id === "string" ? session.compaction.id : null,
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

// ---------------------------------------------------------------------------
// Heavy-child (session G) delete-timeout diagnostic. Runs ONLY from the
// session G failure path below and ONLY after the phase has already failed:
// it records bounded, allowlisted evidence, then the caller rethrows the
// original error unchanged (same assertions, same retries, nonzero exit).
// Nothing here copies transcript bodies: canonical state comes from bounded
// `session.get` windows (ids + summary count only), pack/owner state from
// `measureSessionPersistedBytes` (sizes, streaming owner scan) plus file
// metadata, and rendered state from bounded row-presence probes.
// ---------------------------------------------------------------------------

function shortDiagnosticError(error) {
  return String(error?.message ?? error).slice(0, 500);
}

/** Bound one diagnostic probe so a wedged renderer/host cannot hang capture. */
function diagnosticProbe(promise, timeoutMs) {
  return Promise.race([
    promise,
    new Promise((_, reject) => setTimeout(() => reject(new Error(`diagnostic probe timed out after ${timeoutMs}ms`)), timeoutMs)),
  ]);
}

/** Metadata (name/size/mtime only) for every file belonging to one session. */
function listSessionFileState(sessionId) {
  const dir = join(PATHS.dataDir, "sessions");
  let names = [];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => name.startsWith(`${sessionId}.`))
    .sort()
    .map((name) => {
      try {
        const stat = statSync(join(dir, name));
        return { name, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
      } catch {
        return { name, size: null, mtimeMs: null };
      }
    });
}

/** Metadata for the app/host/agent `.log` files under `<dataDir>/logs`. */
function listLogFileState() {
  const out = [];
  const walk = (dir, depth) => {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names.sort()) {
      const path = join(dir, name);
      let stat;
      try {
        stat = statSync(path);
      } catch {
        continue;
      }
      if (stat.isDirectory()) {
        if (depth < 2) walk(path, depth + 1);
      } else if (name.endsWith(".log")) {
        out.push({ path, size: stat.size, mtimeMs: Math.round(stat.mtimeMs) });
      }
    }
  };
  walk(join(PATHS.dataDir, "logs"), 0);
  return out.slice(0, 64);
}

/**
 * Canonical session G state through a short-lived isolated host, bounded so
 * a heavy transcript is never materialized: `messageLimit: 1` reports the
 * summary `messageCount` (the same read `verifySeededSession` uses), and a
 * latest-page read capped at 10 rows / 1024 content bytes contributes ids
 * only. Call only with the Desktop stopped — the same contract
 * `canonicalTranscript` documents — so no second host ever shares the data
 * dir with the running app's host.
 */
async function boundedCanonicalHeavySession(tree, sessionId) {
  const host = new Host(tree.hostBinary, PATHS.dataDir, { quiet: true });
  await host.start();
  try {
    const summaryDetail = await host.call("session.get", { id: sessionId, messageLimit: 1 });
    const summary = summaryDetail?.session ?? summaryDetail;
    const pageDetail = await host.call("session.get", { id: sessionId, messageLimit: 10, contentLimit: 1024 });
    const page = pageDetail?.session ?? pageDetail;
    const messages = Array.isArray(page?.messages) ? page.messages : [];
    return {
      messageCount: summary?.messageCount ?? null,
      latestPageIds: messages.map((message) => message?.id).filter((id) => typeof id === "string"),
    };
  } finally {
    await host.stop();
  }
}

async function captureHeavyChildDeleteTimeoutDiagnostic({ driver, stageTimings, startedAt, error }) {
  const diagnostic = {
    kind: "heavy-child-delete-timeout",
    originalError: shortDiagnosticError(error),
    syntheticChildBytes: HEAVY_CHILD_BYTES,
    syntheticChildRowBytes: HEAVY_CHILD_ROW_BYTES,
    syntheticChildRows: HEAVY_CHILD_ROWS,
    capturedAt: new Date().toISOString(),
  };
  // Stage timings first, verbatim from the recorder (snapshot taken now, so
  // the in-progress stage reports its elapsed-so-far and completed: false).
  const stages = stageTimings.snapshot();
  diagnostic.stages = stages;
  diagnostic.fineTiming = stageTimings.snapshotFineTiming?.() ?? null;
  diagnostic.timedOutStage = Object.keys(stages).find((name) => !stages[name].completed) ?? null;
  diagnostic.totalElapsedMs = Date.now() - startedAt;

  // Rendered state, before anything stops the Desktop. Each probe is
  // bounded; a wedged renderer records an error string, never a hang.
  try {
    const rows = {};
    for (const id of ["del-g-u-bulk", "del-g-task-row", "del-g-a-bulk", "del-g-u-mid", "del-g-a-mid", "del-g-u-last", "del-g-a-last"]) {
      try {
        rows[id] = await diagnosticProbe(rowRendered(driver, id), 5_000);
      } catch (probeError) {
        rows[id] = `unavailable: ${shortDiagnosticError(probeError)}`;
      }
    }
    let menuPresent = null;
    try {
      menuPresent = (await diagnosticProbe(readMenuGeometry(driver), 5_000))?.present === true;
    } catch (probeError) {
      menuPresent = `unavailable: ${shortDiagnosticError(probeError)}`;
    }
    let confirmationPresent = null;
    try {
      confirmationPresent = (await diagnosticProbe(readConfirmation(driver), 5_000))?.present === true;
    } catch (probeError) {
      confirmationPresent = `unavailable: ${shortDiagnosticError(probeError)}`;
    }
    diagnostic.rendered = { rows, menuPresent, confirmationPresent };
  } catch (renderError) {
    diagnostic.rendered = { error: shortDiagnosticError(renderError) };
  }
  try {
    diagnostic.screenshot = await diagnosticProbe(saveScreenshot(driver, "heavy-child-delete-timeout.png"), 10_000);
  } catch (shotError) {
    diagnostic.screenshot = `unavailable: ${shortDiagnosticError(shotError)}`;
  }

  // Pack/owner temp state on the isolated data dir: sizes and generations
  // only (`measureSessionPersistedBytes` streams the owner in bounded
  // chunks and never retains bodies), plus per-file metadata including any
  // in-flight `.tmp` publication remnants.
  try {
    diagnostic.persistedBytes = measureSessionPersistedBytes(PATHS.dataDir, sessionG.sessionId);
  } catch (fsError) {
    diagnostic.persistedBytes = { error: shortDiagnosticError(fsError) };
  }
  diagnostic.sessionFiles = listSessionFileState(sessionG.sessionId);
  diagnostic.logFiles = listLogFileState();
  diagnostic.dataDir = PATHS.dataDir;
  diagnostic.profileDir = PATHS.profileDir;

  // Canonical state last, only once the Desktop is stopped (see
  // `boundedCanonicalHeavySession`). The run has already failed, so stopping
  // here costs nothing; the launch `finally` stop is then a no-op.
  let desktopStopped = false;
  try {
    await driver.stop();
    desktopStopped = true;
  } catch (stopError) {
    diagnostic.desktopStopError = shortDiagnosticError(stopError);
  }
  diagnostic.desktopStopped = desktopStopped;
  if (desktopStopped && tree) {
    try {
      const canonical = await boundedCanonicalHeavySession(tree, sessionG.sessionId);
      diagnostic.canonical = {
        ...canonical,
        // Fixture arithmetic: bulk turn (user/carrier/task/answer) + N child
        // rows + mid turn + last turn at seed; the mid turn (2 rows) less
        // after a landed delete.
        expectedMessageCountBeforeDelete: HEAVY_CHILD_ROWS + 8,
        expectedMessageCountAfterDelete: HEAVY_CHILD_ROWS + 6,
        midUserPresent: canonical.latestPageIds.includes("del-g-u-mid"),
        midAnswerPresent: canonical.latestPageIds.includes("del-g-a-mid"),
        lastUserPresent: canonical.latestPageIds.includes("del-g-u-last"),
      };
    } catch (canonicalError) {
      diagnostic.canonical = { error: shortDiagnosticError(canonicalError) };
    }
  } else {
    diagnostic.canonical = { skipped: "Desktop not stopped; a second host on the same data dir is not safe" };
  }

  // Best-effort evidence file beside the screenshots; the RESULT line (this
  // object under `phases.heavyChildDeleteTimeout`) stays authoritative.
  try {
    const dir = process.env.PI_TRANSCRIPT_DELETE_EVIDENCE_DIR || join(PATHS.tempRoot, "evidence");
    mkdirSync(dir, { recursive: true });
    const path = join(dir, "heavy-child-delete-timeout.json");
    writeFileSync(path, JSON.stringify(diagnostic, null, 2));
    diagnostic.evidenceFile = path;
  } catch (writeError) {
    diagnostic.evidenceFile = `unavailable: ${shortDiagnosticError(writeError)}`;
  }
  return diagnostic;
}

/**
 * Build a two-version revision family through the host RPC the edit flow
 * itself uses: version 1 archived (not active), then version 2 saved with
 * makeActive so the presented transcript is the version-2 branch at
 * revision 2 of 2. The delete-scope query reads the canonical
 * `message_revisions` family, so a pager stamp alone never makes the
 * revision scope available \u2014 the fixture must build the real family
 * exactly like session B.
 */
async function seedTwoVersionFamily(tree, sessionId, { rootId, v1, v2, activeUserText, suffixIds = [] }) {
  const first = await hostCall(tree, "session.saveRevision", {
    sessionId,
    rootUserId: rootId,
    messages: v1,
    makeActive: false,
  });
  const second = await hostCall(tree, "session.saveRevision", {
    sessionId,
    rootUserId: rootId,
    messages: v2,
    makeActive: true,
  });
  const canonical = await canonicalTranscript(tree, sessionId);
  const root = canonical.messages.find((message) => message.id === rootId);
  const evidence = {
    first,
    second,
    revisionCount: root?.revisionCount ?? null,
    activeRevision: root?.activeRevision ?? null,
    activeRootIsV2: root?.content === activeUserText,
    laterTurnIntact: suffixIds.every((id) => canonical.ids.includes(id)),
  };
  evidence.feasible =
    evidence.revisionCount === 2 && evidence.activeRevision === 2 && evidence.activeRootIsV2 && evidence.laterTurnIntact;
  return evidence;
}

async function seedRevisionFamily(tree, sessionId) {
  const at = (ms) => new Date(ms).toISOString();
  return seedTwoVersionFamily(tree, sessionId, {
    rootId: "del-b-u2",
    v1: [
      row("del-b-u2", "user", M.revFirstUser, { createdAt: at(1_760_000_003_000), revisionRootId: "del-b-u2" }),
      row("del-b-a2v1", "assistant", M.revFirstAssistant, { createdAt: at(1_760_000_004_000) }),
    ],
    v2: [
      row("del-b-u2", "user", M.revTargetUser, { createdAt: at(1_760_000_003_000), revisionRootId: "del-b-u2" }),
      row("del-b-a2v2", "assistant", M.revTargetAssistant, { createdAt: at(1_760_000_004_000) }),
    ],
    activeUserText: M.revTargetUser,
    suffixIds: ["del-b-u3"],
  });
}

/**
 * Session F's real two-version family: version 2 is the seeded last turn,
 * version 1 is archived beside it. Without this store the host correctly
 * reports a single scope for the stamp-only fixture.
 */
async function seedSessionFFamily(tree, sessionId) {
  const at = (ms) => new Date(ms).toISOString();
  return seedTwoVersionFamily(tree, sessionId, {
    rootId: "del-f-u2",
    v1: [
      row("del-f-u2", "user", M.mvFirstUser, { createdAt: at(1_760_000_003_000), revisionRootId: "del-f-u2" }),
      row("del-f-a2v1", "assistant", M.mvFirstAssistant, { createdAt: at(1_760_000_004_000) }),
    ],
    v2: [
      row("del-f-u2", "user", M.mvTargetUser, { createdAt: at(1_760_000_003_000), revisionRootId: "del-f-u2" }),
      row("del-f-a2", "assistant", M.mvTargetAssistant, { createdAt: at(1_760_000_004_000) }),
    ],
    activeUserText: M.mvTargetUser,
  });
}

/**
 * Session D turn-10's real two-version family (geometry phase expects the
 * 3-item menu there): version 2 reproduces the seeded turn-10 rows exactly,
 * version 1 is archived; turns 11-40 stay intact as the suffix.
 */
async function seedSessionDFamily(tree, sessionId) {
  const at = (ms) => new Date(ms).toISOString();
  return seedTwoVersionFamily(tree, sessionId, {
    rootId: "del-d-u10",
    v1: [
      row("del-d-u10", "user", `DEL-D-USER-10-V1:${LONG_TEXT}`, { createdAt: at(1_760_000_019_000), revisionRootId: "del-d-u10" }),
      row("del-d-a10v1", "assistant", `DEL-D-ASSISTANT-10-V1:${LONG_TEXT}`, { createdAt: at(1_760_000_020_000) }),
    ],
    v2: [
      row("del-d-u10", "user", `DEL-D-USER-10:${LONG_TEXT}`, { createdAt: at(1_760_000_019_000), revisionRootId: "del-d-u10" }),
      row("del-d-a10", "assistant", `DEL-D-ASSISTANT-10:${LONG_TEXT}`, { createdAt: at(1_760_000_020_000) }),
    ],
    activeUserText: `DEL-D-USER-10:${LONG_TEXT}`,
    suffixIds: ["del-d-u11", "del-d-u40"],
  });
}

/** Assert the canonical transcript keeps survivors and drops deleted ids/markers. */
function assertCanonical({ ids, raw }, { keepIds, dropIds, keepMarkers, dropMarkers }, label) {
  for (const id of keepIds) assert.ok(ids.includes(id), `${label}: canonical transcript keeps ${id}`);
  for (const id of dropIds) assert.ok(!ids.includes(id), `${label}: canonical transcript drops ${id}`);
  for (const marker of keepMarkers) assert.ok(raw.includes(marker), `${label}: canonical transcript keeps marker ${JSON.stringify(marker.slice(0, 40))}`);
  for (const marker of dropMarkers) assert.ok(!raw.includes(marker), `${label}: canonical transcript drops marker ${JSON.stringify(marker.slice(0, 40))}`);
}

// ---------------------------------------------------------------------------
// Session H helpers (opt-in Task snapshot). Producer-shaped seeding only:
// a running Task launch, then duplicate same-id appends (running progress,
// completed settled) through the public `session.appendMessage` RPC. The
// host's snapshot accept path is what creates
// `<sessionId>.snapshots.jsonl`; this runner never writes that file.
// ---------------------------------------------------------------------------
/** Identity of the snapshot sidecar file: existence, size, inode, sha256. */
function taskSnapshotSidecarState(sessionId) {
  const path = join(PATHS.dataDir, "sessions", `${sessionId}.snapshots.jsonl`);
  if (!existsSync(path)) return { exists: false, path };
  const stat = statSync(path);
  return {
    exists: true,
    path,
    size: stat.size,
    ino: stat.ino != null ? String(stat.ino) : null,
    sha256: createHash("sha256").update(readFileSync(path)).digest("hex"),
  };
}

/** Effective Task text of one presented row (structured or JSON-string content). */
function presentedTaskSnapshotText(message) {
  const toolResult = message?.toolResult;
  if (typeof toolResult === "string") return toolResult;
  const structured = toolResult?.content?.[0]?.text;
  if (typeof structured === "string") return structured;
  if (typeof message?.content === "string") {
    try {
      const parsed = JSON.parse(message.content);
      const text = parsed?.content?.[0]?.text;
      if (typeof text === "string") return text;
    } catch {
      // Plain-text content: fall through to the raw string.
    }
    return message.content;
  }
  return "";
}

/** One producer-shaped Task result (JS string `content` + structured `toolResult`). */
function taskSnapshotResult(status, text) {
  const settled = status === "completed";
  const details = {
    delegationId: TASK_SNAPSHOT_DELEGATION,
    agent: "explorer",
    modelId: "taskflow-fixture",
    thinkingLevel: "off",
    status,
    startedAt: 1_760_000_003_000,
    turns: settled ? 3 : 1,
    toolCalls: settled ? 4 : 1,
    contextTokens: 10_000,
    usage: { inputTokens: 3_000, outputTokens: 1_500, totalTokens: 4_500 },
  };
  if (settled) {
    details.completedAt = 1_760_000_060_000;
    details.result = M.taskSnapshotSettled;
    details.handoffCheckpoint = {
      version: 1,
      delegateSessionId: TASK_SNAPSHOT_SESSION_ID,
      delegationId: TASK_SNAPSHOT_DELEGATION,
      sourceToolCallId: TASK_SNAPSHOT_TASK_CALL,
      agentName: "explorer",
      generation: 1,
      throughRowId: "del-h-child-1",
      summary: "Handoff checkpoint for the snapshot fixture delegation.",
      originalTask: "Trace the snapshot fixture work.",
      directives: [{ text: "continue the snapshot fixture" }],
      installedAt: new Date(1_760_000_050_000).toISOString(),
    };
  }
  return { content: [{ type: "text", text }], details };
}

/** The single Task row in launch / progress / settled shapes (same id + call). */
function taskSnapshotRow(result, createdAtMs) {
  return {
    id: TASK_SNAPSHOT_TASK_ID,
    role: "tool",
    content: JSON.stringify(result),
    toolName: "Task",
    toolCallId: TASK_SNAPSHOT_TASK_CALL,
    toolStatus: "success",
    createdAt: new Date(createdAtMs).toISOString(),
    isError: false,
    status: "complete",
    toolArgs: { agent: "explorer", description: "Trace the snapshot fixture", task: "Trace the snapshot fixture work." },
    toolResult: result,
    toolCompletedAt: new Date(createdAtMs + 100).toISOString(),
    toolDurationMs: 100,
  };
}

/**
 * Seed session H before any Desktop launch: import the keep turn, then
 * append the running Task launch, one child row, the running-progress and
 * completed-settled duplicate rewrites, and the ordinary target/later
 * turns. Returns timing evidence plus the pre-present sidecar identity.
 * Timing fields are recorded, never asserted on — cold/warm noise must
 * not flake the preservation assertions that share this evidence.
 */
async function seedTaskSnapshotSession(tree) {
  const at = (ms) => new Date(ms).toISOString();
  const host = new Host(tree.hostBinary, PATHS.dataDir, { quiet: true, env: { HOME: PATHS.homeDir } });
  await host.start();
  try {
    const startedAt = Date.now();
    const imported = await host.call("session.import", {
      session: {
        id: TASK_SNAPSHOT_SESSION_ID,
        title: "Transcript delete task snapshot fixture",
        messageCount: 0,
        projectPath: PATHS.projectDir,
        modelId: "taskflow-fixture",
        providerId: null,
        agentId: "agent",
        mode: "agent",
        thinkingLevel: "off",
        permissionMode: "auto",
        updatedAt: at(1_760_000_009_000),
        createdAt: at(1_760_000_000_000),
        scheduledRun: false,
      },
      messages: [
        row("del-h-u1", "user", M.taskSnapshotKeepUser, { createdAt: at(1_760_000_001_000) }),
        row("del-h-a1", "assistant", M.taskSnapshotKeepAssistant, { createdAt: at(1_760_000_002_000) }),
      ],
    });
    assert.equal(imported?.imported, true, `session H: import refused (${JSON.stringify(imported).slice(0, 300)})`);
    const append = (message) => host.call("session.appendMessage", { sessionId: TASK_SNAPSHOT_SESSION_ID, message }, 120_000);
    await append(taskSnapshotRow(taskSnapshotResult(
      "running",
      `Delegation ${TASK_SNAPSHOT_DELEGATION} started: the explorer subagent is working in the background. Continue your own independent work, then call TaskWait with this delegationId to converge, or TaskStop to stop it.`,
    ), 1_760_000_003_000));
    await append(row("del-h-child-1", "assistant", M.taskSnapshotChild, {
      createdAt: at(1_760_000_004_000),
      parentToolCallId: TASK_SNAPSHOT_TASK_CALL,
      agentName: "explorer",
      usage: { inputTokens: 3_000, outputTokens: 1_500, totalTokens: 4_500, operationId: "op-del-h-1" },
    }));
    await append(taskSnapshotRow(taskSnapshotResult("running", `${M.taskSnapshotProgress}${TASK_SNAPSHOT_PAD}`), 1_760_000_003_000));
    await append(taskSnapshotRow(taskSnapshotResult("completed", `${M.taskSnapshotSettled}${TASK_SNAPSHOT_PAD}`), 1_760_000_003_000));
    await append(row("del-h-u2", "user", M.taskSnapshotTargetUser, { createdAt: at(1_760_000_007_000) }));
    await append(row("del-h-a2", "assistant", M.taskSnapshotTargetAssistant, { createdAt: at(1_760_000_008_000) }));
    await append(row("del-h-u3", "user", M.taskSnapshotLaterUser, { createdAt: at(1_760_000_009_000) }));
    await append(row("del-h-a3", "assistant", M.taskSnapshotLaterAssistant, { createdAt: at(1_760_000_010_000) }));
    const sidecar = taskSnapshotSidecarState(TASK_SNAPSHOT_SESSION_ID);
    assert.equal(sidecar.exists, true, `session H: duplicate Task appends must create the pre-present snapshot sidecar (${sidecar.path})`);
    const getStartedAt = Date.now();
    const detail = await host.call("session.get", { id: TASK_SNAPSHOT_SESSION_ID }, 120_000);
    const getMs = Date.now() - getStartedAt;
    const messages = (detail.session ?? detail).messages ?? [];
    const task = messages.find((message) => message.id === TASK_SNAPSHOT_TASK_ID);
    assert.ok(task, "session H: presented transcript carries the Task row after seeding");
    assert.equal(task.toolResult?.details?.status, "completed", "session H: effective Task status is the settled completed snapshot");
    assert.ok(presentedTaskSnapshotText(task).includes(M.taskSnapshotSettled), "session H: effective Task text carries the settled report marker after seeding");
    return {
      sessionId: TASK_SNAPSHOT_SESSION_ID,
      seedMs: Date.now() - startedAt,
      getBeforeDeleteMs: getMs,
      sidecarBefore: sidecar,
      presentedIds: messages.map((message) => message.id),
    };
  } finally {
    await host.stop();
  }
}

/**
 * Assert the settled report still presents for the session-H Task through
 * a public `session.get` on a fresh host process (the restart read).
 * Returns the get timing for the evidence record.
 */
async function assertTaskSnapshotSettledAfterRestart(tree) {
  const host = new Host(tree.hostBinary, PATHS.dataDir, { quiet: true, env: { HOME: PATHS.homeDir } });
  await host.start();
  try {
    const startedAt = Date.now();
    const detail = await host.call("session.get", { id: TASK_SNAPSHOT_SESSION_ID }, 120_000);
    const getMs = Date.now() - startedAt;
    const messages = (detail.session ?? detail).messages ?? [];
    const task = messages.find((message) => message.id === TASK_SNAPSHOT_TASK_ID);
    assert.ok(task, "session H after restart: Task row still presented");
    assert.equal(task.toolResult?.details?.status, "completed", "session H after restart: Task status stays completed");
    assert.ok(presentedTaskSnapshotText(task).includes(M.taskSnapshotSettled), "session H after restart: settled report marker presents through session.get");
    const ids = messages.map((message) => message.id);
    for (const id of DELETED_H_IDS) assert.ok(!ids.includes(id), `session H after restart: deleted row ${id} absent`);
    assert.ok(ids.includes(TASK_SNAPSHOT_TASK_ID) && ids.includes("del-h-u3"), "session H after restart: Task and later turn survive");
    return { getAfterRestartMs: getMs, ids };
  } finally {
    await host.stop();
  }
}

/** Compaction state of one session detail read, against one checkpoint id. */
function compactionRetirement(detailSession, checkpointId) {
  const activeId = typeof detailSession?.compaction?.id === "string" ? detailSession.compaction.id : null;
  const familyIds = (detailSession?.compactions ?? []).map((record) => record?.id).filter((id) => typeof id === "string");
  return {
    checkpointId,
    activeCompactionId: activeId,
    compactionIds: familyIds,
    retired: activeId !== checkpointId && !familyIds.includes(checkpointId),
  };
}

/**
 * Real-input click on the rendered anchored-rebuild action ("Rebuild
 * context here" / "在此处重建上下文") of the assistant turn carrying the
 * anchor row. The button is the entry the renderer registers as a
 * pending rebuild (`rebuildContext(sessionId, undefined, anchorId)`
 * through the store), so its compaction_end releases the run flag the
 * rebuild raises — a raw channel invoke would bypass that registration
 * and leave the row's rendered delete trigger disabled. The press is a
 * browser mouse event on the measured, hit-testable center, after
 * hovering the (hover-only) action bar into view; never a `.click()`.
 */
async function clickRenderedAnchorRebuild(driver, anchorMessageId, label) {
  const probe = () => driver.evaluate(`(() => {
    const labelOf = (b) => [b.getAttribute("aria-label"), b.title, b.textContent].filter(Boolean).join(" ").trim();
    const centerOf = (el) => { const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2, width: r.width, height: r.height }; };
    const bubble = document.querySelector('[data-message-id="' + ${JSON.stringify(anchorMessageId)} + '"]');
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
      await driver.evaluate(`document.querySelector('[data-message-id="' + ${JSON.stringify(anchorMessageId)} + '"]')?.scrollIntoView({ block: "center" })`);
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

/**
 * Session I's real manual rebuild through the shared harness: the
 * rendered anchored-rebuild action on the later turn's reply
 * (`clickRenderedAnchorRebuild`, which drives
 * `rebuildContext(sessionId, undefined, CHECKPOINT_ANCHOR_ID)` through
 * the store — the manual user path, registering the renderer's
 * pending-rebuild state so the run flag is released on the end event),
 * then the applied `compaction_end` event (`awaitCheckpoint`, manual
 * hybrid projection). An anchored plan files with the proven
 * `anchorSource` at its boundary (its boundary is not the capture's
 * own tail, so that same snapshot's tail `source` cannot prove it),
 * which is exactly the shape whose anchors survive a middle-turn
 * delete while its proven prefix still covers the target.
 * Nonvacuous coverage proof, all BEFORE any delete: the durable active
 * checkpoint must be the installed mark, filed through the anchor at
 * the anchor row, filed WITH a proven source at the anchor boundary
 * (a source-less record cannot be filed at all under the strict
 * new-write contract, and the tail source would name the wrong
 * boundary), and its filed retained tail must carry BOTH
 * target rows' marker text and both retained turns' user markers — a
 * checkpoint that never covered the target would pass a delete
 * trivially and proves nothing.
 */
async function runCheckpointRebuild(driver, sessionId) {
  await driver.installCompactionRecorder(sessionId);
  await waitFor(
    () => driver.evaluate(`Boolean(document.querySelector('.composer-input[contenteditable="true"]'))`),
    30_000,
    "session I: composer ready for the anchored rebuild",
  );
  const eventsBefore = (await driver.compactionEvents()).length;
  const anchorButton = await clickRenderedAnchorRebuild(driver, CHECKPOINT_ANCHOR_ID, "session I anchored rebuild");
  const { mark } = await awaitCheckpoint(driver, {
    sinceIndex: eventsBefore,
    strategy: "task_flow",
    mode: MANUAL_HYBRID_REBUILD_MODE,
    label: "session I anchored manual rebuild",
  });
  assert.equal(
    mark.throughMessageId,
    CHECKPOINT_ANCHOR_ID,
    `session I: the installed mark files through the anchor row ${CHECKPOINT_ANCHOR_ID} (mark through ${JSON.stringify(mark.throughMessageId)})`,
  );
  await driver.waitForIdle(sessionId, "session I idle after anchored manual rebuild");
  const detail = await driver.sessionDetail(sessionId);
  const active = detail.compaction ?? null;
  assert.ok(active, "session I: the installed checkpoint is readable as the active compaction");
  assert.equal(active.id, mark.id, "session I: the installed mark is the durable active checkpoint");
  assert.equal(
    active.throughMessageId,
    CHECKPOINT_ANCHOR_ID,
    `session I: the durable active checkpoint files through the anchor row ${CHECKPOINT_ANCHOR_ID} (through ${JSON.stringify(active.throughMessageId)})`,
  );
  // Coverage proof, two independent reads of the same durable record: the
  // served active checkpoint's anchors, and the filed compaction line in
  // the session owner file (the `session.get` read may omit the retained
  // tail, so the tail markers are proven from the filed line — the same
  // owner-file read session H uses for its snapshot sidecar).
  const retained = Array.isArray(active.retainedTail) ? active.retainedTail : [];
  const ownerPath = join(PATHS.dataDir, "sessions", `${sessionId}.jsonl`);
  assert.ok(existsSync(ownerPath), `session I: session owner file exists for the checkpoint proof (${ownerPath})`);
  let filedRecord = null;
  for (const line of readFileSync(ownerPath, "utf8").split("\n")) {
    if (!line.trim()) continue;
    let parsed = null;
    try { parsed = JSON.parse(line); } catch { continue; }
    for (const candidate of [parsed?.compaction, parsed?.data, parsed]) {
      if (candidate && typeof candidate === "object" && candidate.id === mark.id) filedRecord = candidate;
    }
    if (filedRecord) break;
  }
  assert.ok(filedRecord, `session I: the installed checkpoint ${mark.id} is filed in the session owner (${ownerPath})`);
  assert.equal(
    filedRecord.throughMessageId,
    CHECKPOINT_ANCHOR_ID,
    `session I: the filed checkpoint files through the anchor row ${CHECKPOINT_ANCHOR_ID} (filed through ${JSON.stringify(filedRecord.throughMessageId)})`,
  );
  const filedSource = filedRecord.source ?? null;
  assert.ok(
    filedSource,
    "session I: the filed checkpoint carries a proven source — an anchored plan files with the anchorSource at its boundary, never source-less",
  );
  assert.equal(
    filedSource.throughMessageId,
    CHECKPOINT_ANCHOR_ID,
    `session I: the filed source is proven at the anchor row ${CHECKPOINT_ANCHOR_ID} (source through ${JSON.stringify(filedSource.throughMessageId)})`,
  );
  assert.ok(
    typeof filedSource.prefixDigest === "string" && filedSource.prefixDigest.length > 0,
    "session I: the filed source carries the prefix digest its proof is judged by",
  );
  const filedTail = filedRecord.retainedTail ?? filedRecord.retained_tail ?? null;
  const retainedIds = (Array.isArray(filedTail) ? filedTail : retained)
    .map((entry) => entry?.id).filter((id) => typeof id === "string");
  const retainedText = JSON.stringify(filedTail ?? retained);
  assert.ok(
    retainedText.includes(M.ckptTargetUser) && retainedText.includes(M.ckptTargetAssistant),
    "session I: the active checkpoint's retained tail carries both target markers",
  );
  assert.ok(
    retainedText.includes(M.ckptKeepUser) && retainedText.includes(M.ckptLaterUser),
    "session I: the active checkpoint's retained tail also carries both retained turns' user markers",
  );
  const seededOrder = sessionIRows.map((entry) => entry.id);
  const throughId = active.throughMessageId ?? mark.throughMessageId ?? null;
  assert.ok(
    throughId && seededOrder.indexOf(throughId) >= seededOrder.indexOf("del-i-a2"),
    `session I: checkpoint coverage reaches at least the target assistant row (through ${JSON.stringify(throughId)})`,
  );
  return {
    checkpointId: mark.id,
    anchorMessageId: CHECKPOINT_ANCHOR_ID,
    anchorButton,
    throughMessageId: throughId,
    source: {
      throughMessageId: filedSource.throughMessageId,
      baseCheckpointId: filedSource.baseCheckpointId ?? null,
      hasPrefixDigest: typeof filedSource.prefixDigest === "string" && filedSource.prefixDigest.length > 0,
    },
    servedRetainedTailEntries: retained.length,
    filedRetainedTailEntries: Array.isArray(filedTail) ? filedTail.length : null,
    retainedIds,
    coversTargetMarkers: retainedText.includes(M.ckptTargetUser) && retainedText.includes(M.ckptTargetAssistant),
    coversRetainedMarkers: retainedText.includes(M.ckptKeepUser) && retainedText.includes(M.ckptLaterUser),
  };
}

let tree = null;
let fixture = null;
let driver = null;
let sessionA = null;
let sessionB = null;
let sessionC = null;
let sessionD = null;
let sessionE = null;
let sessionF = null;
let sessionG = null;
let sessionH = null;
let sessionI = null;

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
  sessionD = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: PATHS.dataDir,
    projectDir: PATHS.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Transcript delete menu geometry fixture",
    rows: sessionDRows,
  });
  sessionE = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: PATHS.dataDir,
    projectDir: PATHS.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Transcript delete single-scope fixture",
    rows: sessionERows,
  });
  sessionF = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: PATHS.dataDir,
    projectDir: PATHS.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Transcript delete multi-version last-turn fixture",
    rows: sessionFRows,
  });
  sessionI = await seedSession({
    hostBinary: tree.hostBinary,
    dataDir: PATHS.dataDir,
    projectDir: PATHS.projectDir,
    modelBaseUrl: fixture.baseUrl,
    title: "Transcript delete checkpoint-cover fixture",
    rows: sessionIRows,
  });
  if (HEAVY_CHILD_BYTES > 0) {
    sessionG = await seedSession({
      hostBinary: tree.hostBinary,
      dataDir: PATHS.dataDir,
      projectDir: PATHS.projectDir,
      modelBaseUrl: fixture.baseUrl,
      title: "Transcript delete heavy-child cost fixture",
      rows: heavyChildSessionRows(),
    });
  }
  // Opt-in session H: seed the pre-present Task snapshot sidecar before
  // launch (default run: no session H, no sidecar, unchanged behaviour).
  // Independent of session G above, so either/both opt-ins compose.
  if (TASK_SNAPSHOT) {
    sessionH = await seedTaskSnapshotSession(tree);
    runResult.phases.taskSnapshotSeed = sessionH;
  } else {
    runResult.phases.taskSnapshotSeed = { enabled: false, env: "PI_TRANSCRIPT_DELETE_TASK_SNAPSHOT=1" };
  }
  // Build session B's real revision family before launch; feasibility is
  // verified canonically and recorded. An infeasible seed skips only the
  // revision delete phase (unless revision was required).
  try {
    runResult.phases.revisionSeed = await seedRevisionFamily(tree, sessionB.sessionId);
  } catch (error) {
    runResult.phases.revisionSeed = { feasible: false, error: String(error) };
  }
  // Sessions F and D-turn-10 need the same real family store: their
  // phases assert multi-scope menus that only a canonical 2-version
  // family can produce through the host-authoritative scope query.
  runResult.phases.sessionFSeed = await seedSessionFFamily(tree, sessionF.sessionId);
  assert.ok(runResult.phases.sessionFSeed.feasible, `session F family seeding infeasible: ${JSON.stringify(runResult.phases.sessionFSeed)}`);
  runResult.phases.sessionDSeed = await seedSessionDFamily(tree, sessionD.sessionId);
  assert.ok(runResult.phases.sessionDSeed.feasible, `session D family seeding infeasible: ${JSON.stringify(runResult.phases.sessionDSeed)}`);
  assert.ok(
    runResult.phases.revisionSeed.feasible || !REQUIRE_REVISION,
    `revision family seeding infeasible: ${JSON.stringify(runResult.phases.revisionSeed)} (PI_TRANSCRIPT_DELETE_REQUIRE_REVISION=1)`,
  );
  runResult.seeded = { a: sessionA.sessionId, b: sessionB.sessionId, c: sessionC.sessionId, d: sessionD.sessionId, e: sessionE.sessionId, f: sessionF.sessionId, g: sessionG?.sessionId ?? null, h: TASK_SNAPSHOT ? TASK_SNAPSHOT_SESSION_ID : null, i: sessionI.sessionId };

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

    // Rendered deletion of the middle turn via the menu's turn scope. The
    // turn scope is confirmation-guarded in every path now (the landed UI
    // dialogs before deleting a turn, from the menu and from the
    // single-scope shortcut alike): cancel first proves no deletion, then
    // the confirmed attempt through the same menu path deletes.
    runResult.phases.deleteA = await performRenderedDelete(driver, "del-a-u2", {
      label: "delete middle turn (hidden child steering)",
      menuItem: "turn",
      expectedMenuCount: 2,
      confirmation: "required",
      cancelProbe: true,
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
        expectedMenuCount: 3,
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
      expectedMenuCount: 2,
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

    // Single-scope phase on session E: the last turn is single-version
    // with nothing after it, so its trash must NOT render a menu — the
    // real click goes straight to the turn confirmation (cancel keeps the
    // row; confirm deletes the turn as explicit scope "turn").
    await openSession(driver, sessionE.sessionId, "session E (single-scope)");
    await waitForMarker(driver, M.singleTargetUser, true, "session E: single-scope last turn rendered before deletion");
    await waitForMarker(driver, M.singleKeepUser, true, "session E: earlier turn rendered before deletion");
    runResult.phases.deleteE = await performSingleScopeDelete(driver, "del-e-u2", {
      label: "delete single-scope last turn (no menu, direct confirmation)",
    });
    await waitForMarker(driver, M.singleTargetAssistant, false, "session E: deleted reply gone from render");
    await waitForMarker(driver, M.singleKeepUser, true, "session E: earlier turn survives single-scope deletion");
    assert.equal(await rowRendered(driver, "del-e-a2"), false, "session E: deleted reply row leaves the rendered transcript");

    // Boundary phase on session F: a multi-version LAST turn still has two
    // scopes, so its trash still pops the 2-item menu. Real-click the turn
    // item, cancel its confirmation, and leave the fixture intact.
    await openSession(driver, sessionF.sessionId, "session F (multi-version last turn)");
    await waitForMarker(driver, M.mvTargetUser, true, "session F: multi-version last turn rendered before probe");
    const mvAria = await readTriggerAria(driver, "del-f-u2");
    runResult.phases.deleteF = { triggerAria: mvAria };
    assert.equal(mvAria.found, true, "session F: delete trigger rendered on the multi-version last turn");
    assert.equal(mvAria.haspopup, "menu", `session F: two scopes remain, so the trigger keeps menu semantics (${JSON.stringify(mvAria)})`);
    assert.equal(mvAria.expanded, "false", `session F: closed menu trigger reports aria-expanded=false (${JSON.stringify(mvAria)})`);
    runResult.phases.deleteF.menuGeometry = await (async () => {
      await clickRenderedDelete(driver, "del-f-u2", "session F multi-version last turn");
      return waitForMenuGeometry(driver, "session F multi-version last turn", { expectedCount: 2, expectedSide: "bottom" });
    })();
    runResult.phases.deleteF.menuItemClicked = await clickRenderedMenuItem(driver, "turn", "session F turn item", { expectedCount: 2, expectedSide: "bottom" });
    const fDialog = await waitForConfirmation(driver, 15_000);
    assert.ok(fDialog, "session F: the turn item opens its confirmation from the 2-item menu");
    runResult.phases.deleteF.dialog = fDialog;
    runResult.phases.deleteF.cancelClicked = await clickConfirmation(driver, "cancel", "session F turn item confirmation");
    await waitFor(async () => !(await readConfirmation(driver)).present, 15_000, "session F: confirmation cancelled");
    assert.equal(await rowRendered(driver, "del-f-u2"), true, "session F: cancelling keeps the multi-version last turn rendered");
    runResult.phases.deleteF.cancelPreservedRow = true;

    // Checkpoint-covering delete on session I (same launch): manual rebuild
    // first (proven to cover the target turn), then the rendered scoped
    // delete of that covered turn. The covering checkpoint must retire in
    // the same launch — before any relaunch or later turn can replay it.
    await openSession(driver, sessionI.sessionId, "session I (checkpoint-covering delete)");
    await waitForMarker(driver, M.ckptTargetUser, true, "session I: target turn rendered before rebuild");
    await waitForMarker(driver, M.ckptKeepUser, true, "session I: retained first turn rendered before rebuild");
    await waitForMarker(driver, M.ckptLaterUser, true, "session I: retained later turn rendered before rebuild");
    const ckptRequestsBeforeRebuild = fixture.requests.length;
    runResult.phases.checkpointRebuild = await runCheckpointRebuild(driver, sessionI.sessionId);
    assert.equal(fixture.requests.length, ckptRequestsBeforeRebuild, "session I: the manual rebuild issued no model request");
    // Re-open the session in the renderer (a plain user re-selection) so
    // the transcript renders from its normal post-rebuild state, then
    // record what the target row's action bar actually contains before
    // the rendered delete drives it.
    await openSession(driver, sessionI.sessionId, "session I re-opened after rebuild");
    await waitForMarker(driver, M.ckptTargetUser, true, "session I: target turn rendered after rebuild re-open");
    await driver.waitForIdle(sessionI.sessionId, "session I idle after rebuild");
    await waitFor(
      () => driver.evaluate(`(() => {
        const row = document.querySelector('[data-message-id="del-i-u2"]');
        const btn = Array.from(row?.querySelectorAll("button") ?? []).find((b) => /delete message|删除消息/i.test([b.getAttribute("aria-label"), b.title, b.textContent].filter(Boolean).join(" ")));
        return Boolean(btn) && !btn.disabled;
      })()`),
      60_000,
      "session I: delete trigger enabled after the rebuild settled",
    );
    runResult.phases.checkpointDeleteProbe = await driver.evaluate(`(() => {
      const rows = Array.from(document.querySelectorAll('[data-message-id="del-i-u2"]'));
      return rows.map((row) => ({
        rowRect: (() => { const r = row.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })(),
        buttons: Array.from(row.querySelectorAll("button")).map((b) => {
          const r = b.getBoundingClientRect();
          return { label: [b.getAttribute("aria-label"), b.title, b.textContent].filter(Boolean).join(" ").trim(), className: String(b.className), disabled: b.disabled, rect: { x: r.x, y: r.y, width: r.width, height: r.height } };
        }),
      }));
    })()`);
    runResult.phases.deleteI = await performRenderedDelete(driver, "del-i-u2", {
      label: "session I delete checkpoint-covered turn",
      menuItem: "turn",
      expectedMenuCount: 2,
      confirmation: "required",
      cancelProbe: true,
    });
    await waitForMarker(driver, M.ckptTargetAssistant, false, "session I: covered target reply gone from render after delete");
    await waitForMarker(driver, M.ckptKeepUser, true, "session I: retained first turn survives the covered delete");
    await waitForMarker(driver, M.ckptLaterUser, true, "session I: retained later turn survives the covered delete");
    assert.equal(await rowRendered(driver, "del-i-a2"), false, "session I: covered target reply row leaves the rendered transcript");
    runResult.phases.checkpointRetirement = {
      afterDeleteSameLaunch: compactionRetirement(await driver.sessionDetail(sessionI.sessionId), runResult.phases.checkpointRebuild.checkpointId),
    };
    assert.equal(
      runResult.phases.checkpointRetirement.afterDeleteSameLaunch.retired,
      true,
      `session I: the covering checkpoint is retired by the scoped delete (state ${JSON.stringify(runResult.phases.checkpointRetirement.afterDeleteSameLaunch)})`,
    );

    // Opt-in heavy-child cost phase (session G, same launch): the
    // rendered trash menu -> "Delete this turn" -> confirmation path
    // timed against a session whose unrelated child payload precedes
    // the target turn. Wall time is recorded, never budgeted. On any
    // failure here ONLY, bounded diagnostic evidence is captured (see
    // `captureHeavyChildDeleteTimeoutDiagnostic`) and the original error
    // is rethrown unchanged — no assertion, timeout, or retry loosens.
    if (sessionG) {
      const stageTimings = createStageTimings();
      const heavyStart = Date.now();
      try {
        stageTimings.begin("openSession");
        await openSession(driver, sessionG.sessionId, "session G (heavy unrelated child payload)");
        stageTimings.end("openSession");
        const heavyEvidence = await performRenderedDelete(driver, "del-g-u-mid", {
          label: "session G heavy-child turn delete",
          menuItem: "turn",
          confirmation: "required",
          stageTimings,
        });
        runResult.phases.heavyChildDelete = {
          syntheticChildBytes: HEAVY_CHILD_BYTES,
          syntheticChildRowBytes: HEAVY_CHILD_ROW_BYTES,
          syntheticChildRows: HEAVY_CHILD_ROWS,
          wallMs: Date.now() - heavyStart,
          stages: stageTimings.snapshot(),
          fineTiming: stageTimings.snapshotFineTiming(),
          evidence: heavyEvidence,
        };
      } catch (error) {
        try {
          runResult.phases.heavyChildDeleteTimeout = await captureHeavyChildDeleteTimeoutDiagnostic({
            driver,
            stageTimings,
            startedAt: heavyStart,
            error,
          });
        } catch (diagnosticError) {
          runResult.phases.heavyChildDeleteTimeout = {
            kind: "heavy-child-delete-timeout",
            originalError: shortDiagnosticError(error),
            captureError: shortDiagnosticError(diagnosticError),
          };
        }
        throw error;
      }
    }

    // Opt-in Task-snapshot phase on session H: delete one ordinary turn
    // through the rendered path and prove the pre-present snapshot
    // sidecar survives that unrelated deletion byte-for-byte (same file:
    // sha256 + inode + size). An old host annihilates/materializes the
    // sidecar here, so this is the red check for the pre-fix binary; the
    // assertions are identical for the new host (never weakened). Runs
    // after session G's heavy phase when both opt-ins are enabled.
    if (TASK_SNAPSHOT) {
      await openSession(driver, TASK_SNAPSHOT_SESSION_ID, "session H (task snapshot)");
      await waitForMarker(driver, M.taskSnapshotTargetUser, true, "session H: ordinary target turn rendered before deletion");
      await waitForMarker(driver, M.taskSnapshotKeepUser, true, "session H: keep turn rendered before deletion");
      await waitForMarker(driver, M.taskSnapshotLaterUser, true, "session H: later turn rendered before deletion");
      const sidecarBeforeDelete = taskSnapshotSidecarState(TASK_SNAPSHOT_SESSION_ID);
      assert.equal(sidecarBeforeDelete.exists, true, "session H: snapshot sidecar is pre-present before the rendered delete");
      assert.equal(sidecarBeforeDelete.sha256, sessionH.sidecarBefore.sha256, "session H: sidecar hash unchanged since seeding (no launch-time rewrite)");
      const deleteStartedAt = Date.now();
      const deleteH = await performRenderedDelete(driver, "del-h-u2", {
        label: "session H ordinary turn delete (snapshot sidecar pre-present)",
        menuItem: "turn",
        expectedMenuCount: 2,
        confirmation: "required",
        cancelProbe: true,
      });
      const deleteMs = Date.now() - deleteStartedAt;
      await waitForMarker(driver, M.taskSnapshotTargetAssistant, false, "session H: deleted ordinary reply gone from render");
      await waitForMarker(driver, M.taskSnapshotKeepUser, true, "session H: keep turn survives deletion");
      await waitForMarker(driver, M.taskSnapshotLaterUser, true, "session H: later turn survives deletion");
      const sidecarAfterDelete = taskSnapshotSidecarState(TASK_SNAPSHOT_SESSION_ID);
      runResult.phases.deleteH = {
        ...deleteH,
        deleteMs,
        sidecarBeforeDelete: sidecarBeforeDelete,
        sidecarAfterDelete,
      };
      assert.equal(sidecarAfterDelete.exists, true, "session H: snapshot sidecar still exists after an ordinary turn delete");
      assert.equal(sidecarAfterDelete.sha256, sidecarBeforeDelete.sha256, "session H: ordinary delete preserves the exact pre-present sidecar bytes (sha256)");
      assert.equal(sidecarAfterDelete.ino, sidecarBeforeDelete.ino, "session H: ordinary delete preserves the sidecar file identity (inode)");
      assert.equal(sidecarAfterDelete.size, sidecarBeforeDelete.size, "session H: ordinary delete preserves the sidecar size");
    }

    // Menu geometry/lifecycle on the long session D (same launch): real
    // openings at top/middle/bottom, narrow viewport, keyboard, Escape,
    // outside press, scroll, both entry points. Nothing is deleted here.
    await openSession(driver, sessionD.sessionId, "session D (menu geometry)");
    // A long session opens on its latest window: only the tail rows mount
    // up front. Earlier rows mount through the scroll-to-top path inside
    // the geometry phase, so wait only for the mounted tail here.
    await waitFor(() => rowRendered(driver, "del-d-u40"), 30_000, "session D: latest long turn mounted");
    await waitForMarker(driver, "DEL-D-ASSISTANT-40:", true, "session D: last long turn rendered");
    runResult.phases.menuGeometry = await runMenuGeometryPhase(driver);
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
  const canonicalE = await canonicalTranscript(tree, sessionE.sessionId);
  assertCanonical(
    canonicalE,
    {
      keepIds: ["del-e-u1", "del-e-a1"],
      dropIds: DELETED_E_IDS,
      keepMarkers: [M.singleKeepUser, M.singleKeepAssistant],
      dropMarkers: DELETED_E_MARKERS,
    },
    "session E canonical (single-scope direct delete)",
  );
  const canonicalF = await canonicalTranscript(tree, sessionF.sessionId);
  assertCanonical(
    canonicalF,
    {
      keepIds: ["del-f-u1", "del-f-a1", "del-f-u2", "del-f-a2"],
      dropIds: [],
      keepMarkers: [M.mvKeepUser, M.mvTargetUser, M.mvTargetAssistant],
      dropMarkers: [],
    },
    "session F canonical (menu probe cancelled, nothing deleted)",
  );
  const canonicalI = await canonicalTranscript(tree, sessionI.sessionId);
  assertCanonical(
    canonicalI,
    {
      keepIds: ["del-i-u1", "del-i-a1", "del-i-u3", "del-i-a3"],
      dropIds: DELETED_I_IDS,
      keepMarkers: [M.ckptKeepUser, M.ckptKeepAssistant, M.ckptLaterUser, M.ckptLaterAssistant],
      dropMarkers: DELETED_I_MARKERS,
    },
    "session I canonical (checkpoint-covered turn delete)",
  );
  runResult.phases.checkpointRetirement.canonicalAfterDelete = {
    checkpointId: runResult.phases.checkpointRebuild.checkpointId,
    activeCompactionId: canonicalI.activeCompactionId,
    compactionIds: canonicalI.compactionIds,
    retired:
      canonicalI.activeCompactionId !== runResult.phases.checkpointRebuild.checkpointId &&
      !canonicalI.compactionIds.includes(runResult.phases.checkpointRebuild.checkpointId),
  };
  assert.equal(
    runResult.phases.checkpointRetirement.canonicalAfterDelete.retired,
    true,
    `session I canonical: the covering checkpoint stays retired (state ${JSON.stringify(runResult.phases.checkpointRetirement.canonicalAfterDelete)})`,
  );
  runResult.phases.canonical = { aIds: canonicalA.ids, bIds: canonicalB.ids, cIds: canonicalC.ids, eIds: canonicalE.ids, fIds: canonicalF.ids, iIds: canonicalI.ids };
  if (sessionG) {
    const canonicalG = await canonicalTranscript(tree, sessionG.sessionId);
    assertCanonical(
      canonicalG,
      {
        keepIds: ["del-g-u-bulk", "del-g-task-row", "del-g-u-last"],
        dropIds: ["del-g-u-mid", "del-g-a-mid"],
        keepMarkers: ["HEAVY-BULK-USER", "HEAVY-LAST-USER"],
        dropMarkers: ["HEAVY-MID-USER", "HEAVY-MID-ANSWER"],
      },
      "session G canonical (heavy-child turn delete)",
    );
    runResult.phases.canonical.gIds = canonicalG.ids;
  }
  if (TASK_SNAPSHOT) {
    const canonicalH = await canonicalTranscript(tree, TASK_SNAPSHOT_SESSION_ID);
    assertCanonical(
      canonicalH,
      {
        keepIds: ["del-h-u1", "del-h-a1", TASK_SNAPSHOT_TASK_ID, "del-h-child-1", "del-h-u3", "del-h-a3"],
        dropIds: DELETED_H_IDS,
        keepMarkers: [M.taskSnapshotKeepUser, M.taskSnapshotSettled, M.taskSnapshotLaterUser],
        dropMarkers: DELETED_H_MARKERS,
      },
      "session H canonical (task snapshot)",
    );
    const sidecarAfterCanonical = taskSnapshotSidecarState(TASK_SNAPSHOT_SESSION_ID);
    assert.equal(sidecarAfterCanonical.sha256, sessionH.sidecarBefore.sha256, "session H canonical: sidecar still exact after the rendered delete and the public get");
    assert.equal(sidecarAfterCanonical.ino, sessionH.sidecarBefore.ino, "session H canonical: sidecar identity still exact after the rendered delete");
    runResult.phases.canonicalH = { ids: canonicalH.ids, sidecar: sidecarAfterCanonical };
  }

  // ------------------------------------------------- launch 2: reload on same profile
  driver = await createDesktopDriver({ tree, paths: PATHS, windowKey: "TRANSCRIPTDELETE" });
  await driver.launch();
  try {
    // Session I goes FIRST after relaunch: the covering checkpoint must
    // already be retired, and the very first turn this session sends — with
    // no intervening rebuild — must carry both retained turns and neither
    // deleted marker to the loopback fixture.
    await openSession(driver, sessionI.sessionId, "session I after relaunch");
    await waitForMarker(driver, M.ckptLaterUser, true, "session I after relaunch: retained later turn renders");
    await waitForMarker(driver, M.ckptKeepUser, true, "session I after relaunch: retained first turn renders");
    for (const marker of DELETED_I_MARKERS) {
      const rendered = (await transcriptText(driver)).includes(marker);
      assert.equal(rendered, false, `session I after relaunch: deleted marker stays gone ${JSON.stringify(marker.slice(0, 40))}`);
    }
    assert.equal(await rowRendered(driver, "del-i-u2"), false, "session I after relaunch: covered deleted user row absent");
    await driver.installCompactionRecorder(sessionI.sessionId);
    runResult.phases.checkpointRetirement.afterRelaunch = compactionRetirement(
      await driver.sessionDetail(sessionI.sessionId),
      runResult.phases.checkpointRebuild.checkpointId,
    );
    assert.equal(
      runResult.phases.checkpointRetirement.afterRelaunch.retired,
      true,
      `session I after relaunch: the covering checkpoint stays retired (state ${JSON.stringify(runResult.phases.checkpointRetirement.afterRelaunch)})`,
    );
    const ckptRequestsBeforeRestartTurn = fixture.requests.length;
    await driver.sendPrompt(M.ckptRestartPing);
    await waitFor(() => fixture.requests.length > ckptRequestsBeforeRestartTurn, 60_000, "session I first post-restart turn reached the model fixture");
    const firstRestartRequestText = requestText(fixture.requests[ckptRequestsBeforeRestartTurn]);
    assert.ok(firstRestartRequestText.includes(M.ckptRestartPing), "session I first post-restart turn: the request carries the new prompt");
    for (const marker of [M.ckptKeepUser, M.ckptKeepAssistant, M.ckptLaterUser, M.ckptLaterAssistant]) {
      assert.ok(firstRestartRequestText.includes(marker), `session I first post-restart turn: the request carries retained marker ${JSON.stringify(marker.slice(0, 40))}`);
    }
    for (const marker of DELETED_I_MARKERS) {
      assert.ok(!firstRestartRequestText.includes(marker), `session I first post-restart turn: the request carries no deleted marker ${JSON.stringify(marker.slice(0, 40))}`);
    }
    await driver.waitForIdle(sessionI.sessionId, "session I first post-restart turn settled");
    const ckptEventsAfterFirstTurn = await driver.compactionEvents();
    const interveningRebuilds = ckptEventsAfterFirstTurn.filter((event) => event.type === "compaction_end").length;
    runResult.phases.checkpointFirstTurnAfterRestart = {
      requestsForFirstTurn: fixture.requests.length - ckptRequestsBeforeRestartTurn,
      retainedMarkersPresent: [M.ckptKeepUser, M.ckptKeepAssistant, M.ckptLaterUser, M.ckptLaterAssistant].every((marker) => firstRestartRequestText.includes(marker)),
      deletedMarkersAbsent: DELETED_I_MARKERS.every((marker) => !firstRestartRequestText.includes(marker)),
      interveningCompactionEnds: interveningRebuilds,
    };
    assert.equal(runResult.phases.checkpointFirstTurnAfterRestart.requestsForFirstTurn, 1, "session I: the first post-restart turn is exactly one fixture request");
    assert.equal(interveningRebuilds, 0, "session I: no rebuild or compaction intervened before the first post-restart turn settled");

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
    await openSession(driver, sessionE.sessionId, "session E after relaunch");
    await waitForMarker(driver, M.singleKeepUser, true, "session E after relaunch: surviving turn renders");
    for (const marker of DELETED_E_MARKERS) {
      const rendered = (await transcriptText(driver)).includes(marker);
      assert.equal(rendered, false, `session E after relaunch: single-scope deleted marker stays gone ${JSON.stringify(marker.slice(0, 40))}`);
    }
    assert.equal(await rowRendered(driver, "del-e-u2"), false, "session E after relaunch: single-scope deleted user row absent");

    await openSession(driver, sessionF.sessionId, "session F after relaunch");
    await waitForMarker(driver, M.mvTargetUser, true, "session F after relaunch: multi-version last turn still renders");
    assert.equal(await rowRendered(driver, "del-f-u2"), true, "session F after relaunch: cancelled probe left the row in place");
    if (sessionG) {
      await openSession(driver, sessionG.sessionId, "session G after relaunch");
      await waitForMarker(driver, "HEAVY-LAST-USER", true, "session G after relaunch: later turn renders");
      assert.equal(await rowRendered(driver, "del-g-u-mid"), false, "session G after relaunch: heavy-cost deleted user row absent");
    }
    if (TASK_SNAPSHOT) {
      await openSession(driver, TASK_SNAPSHOT_SESSION_ID, "session H after relaunch");
      await waitForMarker(driver, M.taskSnapshotLaterUser, true, "session H after relaunch: later turn renders");
      await waitForMarker(driver, M.taskSnapshotKeepUser, true, "session H after relaunch: keep turn renders");
      for (const marker of DELETED_H_MARKERS) {
        const rendered = (await transcriptText(driver)).includes(marker);
        assert.equal(rendered, false, `session H after relaunch: deleted marker stays gone ${JSON.stringify(marker.slice(0, 40))}`);
      }
      assert.equal(await rowRendered(driver, "del-h-u2"), false, "session H after relaunch: deleted ordinary user row absent");
      runResult.phases.taskSnapshotAfterRelaunch = { renderedChecked: true };
    }
    runResult.phases.afterRelaunch = { hidden: driver.hiddenEvidence.startup };
  } finally {
    await driver.stop();
  }

  if (TASK_SNAPSHOT) {
    // Fresh host process (Desktop stopped above): the effective settled
    // report must still present through the real public `session.get`
    // after restart, and the exact sidecar file must still be the
    // pre-present one.
    const restart = await assertTaskSnapshotSettledAfterRestart(tree);
    const sidecarFinal = taskSnapshotSidecarState(TASK_SNAPSHOT_SESSION_ID);
    assert.equal(sidecarFinal.sha256, sessionH.sidecarBefore.sha256, "session H final: sidecar sha256 exact after restart reads");
    assert.equal(sidecarFinal.ino, sessionH.sidecarBefore.ino, "session H final: sidecar inode exact after restart reads");
    assert.equal(sidecarFinal.size, sessionH.sidecarBefore.size, "session H final: sidecar size exact after restart reads");
    runResult.phases.taskSnapshotRestart = { ...restart, sidecarFinal, deleteMs: runResult.phases.deleteH?.deleteMs ?? null };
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
