// Opt-in operation scenario for the heavy-session product-path E2E
// (scripts/e2e-heavy-session-product.mjs).
//
// Bounded scope: this module only ADDS four user-approved operations on
// top of the existing golden runner, after its streaming measurement.
// It is not a new diagnostic framework and it changes no production
// code. The default (no --operations / --op-*) path never calls it.
//
// Operation order is fixed (OPERATION_ORDER in
// heavy-session-product-config.mjs): fork -> rebuildUndo ->
// messageDelete -> deleteSession. Delete-session runs LAST and targets
// the seeded session, so the fork child created earlier can be checked
// to survive it.
//
// Target-session ownership: EVERY operation acts on the one planned
// session (ctx.sessionId, the seeded session) — fork additionally
// creates (and briefly activates) a child, then returns to the
// source; rebuildUndo/messageDelete/deleteSession act on the planned
// session only. Each op first navigates via selectSession and proves
// ownership through the existing sessionOwnership(id) seam
// (sessionRowActive) before touching anything; acting on whichever
// session happens to be active (e.g. the fork child) is a failure,
// never a silent substitution. The message-delete anchor is likewise
// chosen from the CURRENT authoritative read of the target session,
// never from seed-row ids: the fitted seed may carry no top-level
// user rows at smoke scale, while live turns append real ones.
//
// Each operation records four phases and never reports success before
// the authoritative state is durable:
//   action        pointer/channel dispatch
//   feedback      what the user sees first (menu/arm/panel state)
//   authoritative persisted/host state proves the operation landed
//   usable        the UI is usable again (transcript/composer present)
// Acceptance is correctness-only: the invariants below plus completion
// within each operation's deadline (config.opDeadlineMs, default
// 240s, the same bound the seed rebuild wait already uses). Every
// duration is recorded with budgetKind "diagnostic" — there is NO
// blanket millisecond budget for these long necessary operations, and
// no existing budget is reapplied to them.
//
// Entry points are the real user paths where they are stable:
// sidebar pointer clicks (realClick on probed rects) for fork and
// delete-session, and the context-inspector panel for rebuild/undo.
//
// Fork equivalence is canonical, not a row count: the child's stored
// transcript must equal the source's after normalizing ONLY the
// documented host remint whitelist (see canonicalForkTranscript:
// row/tool-call ids, modelSystem links, revision meta stripping,
// review reversibility, pasted-file session-dir rewrites, legacy
// compaction remints; proven compactions are dropped by the host).
// Every normalized/dropped key is recorded in the op invariants.
//
// Scoped message delete here is an explicitly LOWER-LAYER phase
// (layer: "host-ipc" on the op record): it drives the
// sessionDeleteMessages channel directly — the exact call the
// transcript store makes — and proves host persistence/survivors
// with bounded paged visits before and after. It does NOT
// exercise the renderer turn/after no-full-read path and must never
// be labelled a renderer user path. That user path is already
// proven by existing suites this scenario does not duplicate:
// the rendered Electron E2E `node scripts/e2e-transcript-delete.mjs`
// (real CDP mouse/key input through the user-row trash menu and
// confirmation dialogs for turn/after/revision scopes) and the
// renderer tests in apps/desktop/test/transcript-delete-menu.test.mjs
// + delete-message-preserves-transcript.test.mjs (including "the
// renderer sends only messageId and never reads or rewrites a full
// transcript" and the scoped turn/after no-preview corrections).
//
// Workload accounting: seed rows/bytes come from config; rowsBefore /
// rowsAfter are Host summary counts where a count suffices; where id
// sets or hashes are the invariant (fork, rebuild/undo, message
// delete) the proof runs over BOUNDED paged visits (heavy-session-
// paged-read.mjs: pageSize<=1000 complete rows, no contentLimit/
// historyScope/projection flags) and their returned bytes are summed
// per operation. No operation ever materializes the whole transcript.

import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { OPERATION_ORDER } from "./heavy-session-product-config.mjs";
import { awaitCheckpoint, MANUAL_HYBRID_REBUILD_MODE } from "./taskflow-harness.mjs";
import { waitFor } from "./wait.mjs";
import { createPagedTranscriptReader, createRowDigestFramer, digestsDuringVisit } from "./heavy-session-paged-read.mjs";
import { createForkMetadataCollector, createStreamedForkComparator } from "./heavy-session-fork-compare.mjs";
import { childPackGenerationsFromNames, createChildRefCollector } from "./heavy-session-persisted-bytes.mjs";

export { OPERATION_ORDER };

const FEEDBACK_PROBE_CAP_MS = 30_000;

// The one undo outcome that is a declared expectation at the heavy
// fixture scale, never a blanket acceptance: the runtime refuses an
// undo whose restored context would exceed the safe model budget
// (candidate tokens >= hard limit) BEFORE appending or installing
// anything, ending compaction_end ok:false with exactly this
// code/message (runtime emitCompactionFailure, task-flow-rebuild
// undo budget preview). At standard scale the raw restored context
// (~953k tokens retained-run measurement) is far above the fixture
// model's hard limit while the rebuilt projection (~67k) is below
// it, so the refusal is the deterministic product behavior there;
// at smoke scale the restore fits and undo succeeds. The oracle is
// derived from the fixture facts in config (mode / preset scale),
// or declared explicitly via config.allowSafeBudgetRefusal.
export const SAFE_BUDGET_REFUSAL_CODE = "CONTEXT_COMPACTION_FAILED";
export const SAFE_BUDGET_REFUSAL_MESSAGE =
  "Context undo was refused: the restored context would exceed the safe model budget; run a context rebuild first";

export function planOperations(config = {}) {
  const enabled = new Set(config.operations ?? []);
  const heavyFixture =
    config.mode === "standard" ||
    ((config.seedRows ?? 0) >= 20_001 && (config.seedTargetBytes ?? 0) >= 22_000_000);
  return {
    operations: OPERATION_ORDER.filter((name) => enabled.has(name)),
    opDeadlineMs: config.opDeadlineMs ?? 240_000,
    feedbackProbeMs: config.opFeedbackMs ?? config.feedbackProbeMs ?? FEEDBACK_PROBE_CAP_MS,
    allowSafeBudgetRefusal: config.allowSafeBudgetRefusal === true || heavyFixture,
    budgetKind: "diagnostic",
  };
}

function now() {
  return Date.now();
}

function byteLength(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "");
  } catch {
    return 0;
  }
}

// ---------------------------------------------------------------------------
// Fork canonicalization (bounded, documented whitelist only).
//
// The host fork is an anchored clone with reminted identifiers, never a
// verbatim copy: `clone_records_for_fork` / `clone_compaction_for_fork`
// (crates/host-core/src/sessions.rs) and the pasted-file rewrite
// (crates/host-core/src/sessions/fork_files.rs) define exactly what may
// differ. This canonicalizer normalizes ONLY that whitelist, in place
// order, and records every normalized/dropped key — nothing is silently
// discarded:
//   - message row `id`: reminted per row            -> positional placeholder
//   - tool-call ids (`callId`/`toolCallId` anywhere in a row, including
//     the UiMessage top-level `toolCallId` projection of the reminted
//     block value): reminted consistently across the transcript
//     -> first-appearance index. `parentToolCallId`/
//     `nestedParentToolCallId` remap only when they name a local
//     producer in the same transcript; external parents stay
//     literal. See heavy-session-fork-compare.mjs for the rule.
//   - `modelSystem.beforeMessageId/afterMessageId`: remapped via the row
//     map, or removed when unmapped (host behavior)  -> `<msg:i>` / dropped-key record
//   - meta `revisionRootId`/`revisionCount`/`activeRevision`: stripped by
//     the host                                        -> dropped-key record
//   - `tool_call` review `details.review.reversible`: forced false
//   - pasted-file references (source session scratch dir -> child dir):
//     absolute path strings containing `/sessions/<id>/` segment are
//     normalized to a `<session-dir>` placeholder    -> recorded path rewrites
//   - compactions: proven records (`source` present) are dropped by the
//     host; legacy records get a reminted `id`, remapped
//     `firstKeptMessageId`/`throughMessageId`, dropped
//     `throughCoord`/`throughPosition`, and tool-call ids inside
//     `retainedTail` reminted like row blocks.
// Everything else (role, content, thinking, attachments incl. ref/mime/
// size/inlinePath, usage, versions/revision fields not stripped above,
// timestamps, status, order) must match exactly, position by position.
// ---------------------------------------------------------------------------

// The canonical fork rule (transformation, maps, whole-array form and
// the streamed comparator) lives in heavy-session-fork-compare.mjs —
// one rule, two consumers. Re-exported here so every existing importer
// (scoped-fork-comparison, tests) keeps its exact seam.
export { canonicalForkTranscript } from "./heavy-session-fork-compare.mjs";
function sessionOf(detail) {
  // The host replies { session: null } for a gone session; key
  // presence decides, never nullish fallback to the wrapper itself.
  if (detail && typeof detail === "object" && "session" in detail) return detail.session;
  return detail ?? null;
}

async function summaryRead(driver, sessionId, workload = null) {
  const detail = await driver.invoke("window.piDesktop.channels.invoke.sessionGet", { id: sessionId, messageLimit: 1 });
  if (workload) workload.returnedBytes += byteLength(detail);
  const session = sessionOf(detail);
  return { detail, session, messageCount: session?.messageCount ?? null };
}

// Bounded paged proof reads. Every id/hash invariant below is proven
// over physical pages of complete rows (no contentLimit/historyScope/
// projection flags); the visitor fails closed on drift/duplicates and
// retains no row bodies. `ctx.pagedReaderFor(sessionId, workload)`
// binds the run's workload accounting; tests may inject their own.
function pagedReader(ctx, sessionId, workload) {
  if (typeof ctx.pagedReaderFor === "function") return ctx.pagedReaderFor(sessionId, workload);
  return createPagedTranscriptReader({ driver: ctx.driver, sessionId, workload });
}

// Rows + ids digests with the OLD whole-array framing, computed
// incrementally (never a whole-transcript stringify). Also returns the
// visit stats (rows/pages/maxPageBytes) for workload recording.
async function pagedDigests(ctx, sessionId, workload) {
  const framer = createRowDigestFramer();
  const { stats } = await pagedReader(ctx, sessionId, workload).visit({ onRow: (row) => framer.onRow(row) });
  return { ...framer.finish(), count: stats.rows, stats };
}

// Id-sequence digest only (rebuild/undo invariance): same idsDigest
// framing as the old JSON.stringify(ids) comparison, without hashing
// bodies the invariant never compared.
async function pagedIdDigest(ctx, sessionId, workload) {
  const framer = createRowDigestFramer({ includeRows: false });
  const { stats } = await pagedReader(ctx, sessionId, workload).visit({ onRow: (row) => framer.onRow(row) });
  return { idsDigest: framer.finish().idsDigest, count: stats.rows, stats };
}

const EVIDENCE_CHUNK_BYTES = 256 * 1024;

function statIdentity(s) {
  return `${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}`;
}

async function hashEvidenceFile(path, name, hash, onChunk = null) {
  const before = await stat(path).catch((e) => { if (e?.code === "ENOENT") return null; throw e; });
  if (!before) return { name, present: false, bytes: 0 };
  const handle = await open(path, "r");
  try {
    const opened = await handle.stat();
    if (statIdentity(opened) !== statIdentity(before)) {
      const e = new Error(`evidence torn: ${name} changed between stat and open`);
      e.code = "EVIDENCE_TORN";
      throw e;
    }
    hash.update(name);
    hash.update("\0");
    const buffer = Buffer.alloc(EVIDENCE_CHUNK_BYTES);
    let bytes = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, bytes);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      // Same-pass observer (child_ref collector for the owner): sees the
      // exact bytes hashed, in order, with no second read of the file.
      if (onChunk) onChunk(chunk);
      bytes += bytesRead;
    }
    const afterFd = await handle.stat();
    if (statIdentity(afterFd) !== statIdentity(before) || bytes !== before.size) {
      const e = new Error(`evidence torn: ${name} changed during streamed read (read ${bytes} of ${before.size})`);
      e.code = "EVIDENCE_TORN";
      throw e;
    }
    const afterPath = await stat(path).catch((e) => { if (e?.code === "ENOENT") return null; throw e; });
    if (!afterPath || statIdentity(afterPath) !== statIdentity(before)) {
      const e = new Error(`evidence torn: ${name} was replaced during streamed read`);
      e.code = "EVIDENCE_TORN";
      throw e;
    }
    return { name, present: true, bytes, dev: before.dev, ino: before.ino, mtimeMs: before.mtimeMs };
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Bounded streaming evidence over the exact files the Host serves as
 * content for one session: `<id>.jsonl` (top-level messages + compaction
 * records inline plus compact `child_ref` lines; TranscriptPreimage::read)
 * overlaid by `<id>.snapshots.jsonl` (append-only late Task snapshots;
 * snapshots::overlay), plus the child-pack generations the CURRENT owner
 * actually references (`<id>.children.gen<N>.pack` for each gen named by a
 * child_ref in the owner just hashed). Since transcript v2 the delegated
 * child bodies live in those packs, so an owner-only fingerprint stayed
 * stable while served child bytes changed underneath it — the blind spot
 * this reader closes. Generations present on disk but referenced by no
 * current child_ref are stale/superseded bytes the host no longer serves:
 * they are listed on the result (`staleChildPackGens`) but never hashed
 * into the fingerprint and never counted as served bytes.
 *
 * A referenced generation whose pack file is missing is an incomplete
 * served set: the read throws `EVIDENCE_INCOMPLETE` so settle/paged-read
 * callers treat it as unstable (never a settled fingerprint over partial
 * content), matching the host's own fail-closed missing-frame behavior.
 * Concurrency inside one read: the relevant generation set comes from a
 * `createChildRefCollector` fed the SAME async chunks as they are hashed
 * (single owner pass — no synchronous second read of the owner, so the
 * generation set can never describe different bytes than the fingerprint
 * covers, and no sync scan blocks the poll loop). Each pack then streams
 * with the same stat/open/read/re-stat torn checks as the owner; a
 * generation published or reclaimed mid-pass therefore either lands in
 * the hashed set with its final identity or tears/fails the read — there
 * is no cached generation list.
 *
 * The revisions companion is archived branches, not served live content,
 * and the inflight checkpoint is never read by the sidecar — neither is
 * part of the served bytes, so neither belongs in this fingerprint.
 * Streams in fixed chunks: O(file bytes) time, O(chunk) memory, no
 * whole-file buffer, no CDP transfer. A rename-replace, append, or
 * in-place rewrite during/after the read changes identity or bytes
 * and is reported torn/replaced so the caller treats it as unstable.
 * Reads only a caller-supplied isolated synthetic data dir.
 *
 * Result shape (additive; `files` keeps transcript/snapshots first, in
 * that order, then one `child-pack-gen<N>` entry per relevant generation
 * ascending, then one `stale-child-pack-gen<N>` presence entry per stale
 * generation — stale entries are listed with bytes/identity for audit but
 * their content is NOT hashed): { sha256, files, childPackBytes,
 * staleChildPackBytes, persistedBytes, referencedChildPackGens,
 * staleChildPackGens } where childPackBytes sums relevant pack files and
 * persistedBytes = owner-present bytes + snapshots-present bytes +
 * childPackBytes. The pre-v2 shape (transcript+snapshots only) is exactly
 * the gen-less case: same names, same hash input order, same digest for
 * identical owner/snapshot bytes.
 */
export function sessionEvidenceReader(dataDir, sessionId) {
  const dir = join(dataDir, "sessions");
  return async function readEvidence() {
    const hash = createHash("sha256");
    const seen = [];
    const transcriptPath = join(dir, `${sessionId}.jsonl`);
    // Single owner pass: the collector observes exactly the chunks hashed
    // below. (Audit fix: this replaces a second, synchronous
    // scanOwnerChildRefs pass that re-read the owner after hashing it —
    // a concurrent rewrite between the passes could pair a fingerprint
    // of one owner revision with the pack generations of another.)
    const childRefs = createChildRefCollector();
    const transcript = await hashEvidenceFile(transcriptPath, "transcript", hash, (chunk) => childRefs.push(chunk));
    const { gens: referencedGens } = childRefs.finish();
    seen.push(transcript);
    seen.push(await hashEvidenceFile(join(dir, `${sessionId}.snapshots.jsonl`), "snapshots", hash));
    let present = [];
    try {
      present = childPackGenerationsFromNames(await readdir(dir), sessionId);
    } catch {
      present = [];
    }
    const presentByGen = new Map(present.map((p) => [p.gen, p.name]));
    // Relevant generations are the ones derived during the owner hash
    // pass above, never from the directory listing alone: the listing
    // only supplies the stale audit set. A missing owner fed the
    // collector zero chunks, so it scans as no refs (transcript entry
    // already records present:false) — a pack-only session can never
    // settle as evidence over child bytes alone.
    let childPackBytes = 0;
    for (const gen of referencedGens) {
      const name = presentByGen.get(gen);
      const entry = name
        ? await hashEvidenceFile(join(dir, name), `child-pack-gen${gen}`, hash)
        : { name: `child-pack-gen${gen}`, present: false, bytes: 0 };
      seen.push(entry);
      if (!entry.present) {
        const e = new Error(`evidence incomplete: owner references child pack gen${gen} but ${name ?? `${sessionId}.children.gen${gen}.pack`} is missing`);
        e.code = "EVIDENCE_INCOMPLETE";
        throw e;
      }
      childPackBytes += entry.bytes;
    }
    let staleChildPackBytes = 0;
    const staleGens = [];
    for (const p of present) {
      if (referencedGens.includes(p.gen)) continue;
      staleGens.push(p.gen);
      const size = (await stat(join(dir, p.name)).catch(() => null))?.size ?? 0;
      staleChildPackBytes += size;
      seen.push({ name: `stale-child-pack-gen${p.gen}`, present: true, bytes: size, stale: true });
    }
    const persistedBytes = seen
      .filter((f) => f.present && !f.stale)
      .reduce((sum, f) => sum + f.bytes, 0);
    return {
      sha256: hash.digest("hex"),
      files: seen,
      childPackBytes,
      staleChildPackBytes,
      persistedBytes,
      referencedChildPackGens: referencedGens,
      staleChildPackGens: staleGens,
    };
  };
}

/**
 * Content-stability gate for the terminal settle. Requires BOTH:
 * (1) agentStatus terminal authority — isRunning === false AND
 *     executingDelegationIds present and empty (absent = UNKNOWN
 *     authority, fail closed: never assumed empty), and
 * (2) a streamed evidence fingerprint (supplied reader over the
 *     persisted transcript+snapshot+relevant-child-pack files; a torn or
 *     incomplete read — e.g. a referenced pack generation missing —
 *     throws and resets the window) unchanged across
 *     stabilityMs. Any torn/replaced evidence read, status change,
 *     or fingerprint change resets the window. Count/tail summary
 *     fields ride along as cheap observables only — they are NOT the
 *     stability source (same-id/same-size rewrites evade them).
 * Cost per poll is O(persisted bytes) streamed locally with bounded
 * memory and zero full-history CDP returns.
 */
export async function awaitSettledSessionSummary(driver, sessionId, { timeoutMs = 180_000, stabilityMs = 3_000, intervalMs = 250, workload = null, evidenceReader = null, nowImpl = Date.now } = {}) {
  if (typeof evidenceReader !== "function") throw new Error("awaitSettledSessionSummary requires an evidenceReader (streamed persisted-file fingerprint)");
  if (typeof driver?.agentStatusOrNull !== "function") throw new Error("terminal gate requires driver.agentStatusOrNull");
  let fingerprint = null;
  let stableSince = 0;
  let transitions = 0;
  let evidenceReads = 0;
  let settled = null;
  await waitFor(async () => {
    const status = await driver.agentStatusOrNull(sessionId);
    const authority = status?.executingDelegationIds;
    const terminal = status?.isRunning === false && Array.isArray(authority) && authority.length === 0;
    if (!terminal) { fingerprint = null; stableSince = 0; return false; }
    let evidence;
    try {
      evidence = await evidenceReader();
      evidenceReads += 1;
    } catch {
      fingerprint = null; stableSince = 0; return false;
    }
    if (!evidence?.sha256) { fingerprint = null; stableSince = 0; return false; }
    const now = nowImpl();
    if (evidence.sha256 !== fingerprint) {
      fingerprint = evidence.sha256;
      stableSince = now;
      transitions += 1;
      settled = { status, evidence };
      return false;
    }
    settled = { status, evidence };
    return now - stableSince >= stabilityMs;
  }, timeoutMs, `session ${sessionId} terminal settle (status+evidence)`, intervalMs);
  const { session, messageCount } = await summaryRead(driver, sessionId, workload).catch(() => ({ session: null, messageCount: null }));
  return {
    ...settled,
    terminal: true,
    transitions,
    evidenceReads,
    session,
    messageCount: messageCount ?? session?.messageCount ?? null,
  };
}

async function probeRect(driver, selector) {
  return driver.evaluate(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return { present: false };
    const r = el.getBoundingClientRect();
    const cx = r.x + r.width / 2;
    const cy = r.y + r.height / 2;
    const hit = r.width > 0 && r.height > 0 ? document.elementFromPoint(cx, cy) : null;
    const actionable = Boolean(hit && (hit === el || el.contains(hit) || hit.contains(el)));
    return {
      present: true,
      cx,
      cy,
      inViewport: r.width > 0 && r.height > 0 && r.x >= 0 && r.y >= 0 &&
        r.right <= window.innerWidth + 1 && r.bottom <= window.innerHeight + 1,
      actionable,
      armed: el.getAttribute("data-armed"),
      disabled: el.disabled === true,
    };
  })()`);
}

/**
 * Wait until a target is actually clickable: present, in viewport,
 * enabled, and the element a real pointer press at its centre would
 * hit. A freshly opened popover reports its pre-placement rect until
 * its layout pass presents it; clicking that rect lands outside the
 * popover and the outside-pointerdown handler closes the panel before
 * any action fires. Settling here is a precondition on the real user
 * click, not a retry of it: the press happens exactly once, only at
 * coordinates a user could act on.
 */
async function waitSettledActionable(driver, selector, timeoutMs, label) {
  let rect = null;
  await waitFor(async () => {
    rect = await probeRect(driver, selector).catch(() => null);
    return Boolean(rect?.present && rect.inViewport && rect.actionable !== false && !rect.disabled);
  }, timeoutMs, label);
  return rect;
}

async function waitUsable(driver, label, timeoutMs) {
  await waitFor(async () => {
    if (typeof driver.sessionOwnership === "function") {
      const ownership = await driver.sessionOwnership().catch(() => null);
      if (ownership) return Boolean(ownership.transcriptPresent && ownership.composerPresent);
    }
    return Boolean(await driver.evaluate(
      `Boolean(document.querySelector('[data-scroll-owner="transcript"]')) && Boolean(document.querySelector('.composer-input[contenteditable="true"]'))`,
    ));
  }, timeoutMs, label);
}

/**
 * Operation-specific acceptance evidence: the panel is in the
 * queued/applying state for this operation kind, or the runtime has
 * recorded this operation's manual compaction_start since the click.
 * Generic status text alone never counts.
 */
async function operationAccepted(driver, sinceIndex, strategy, kind) {
  const panel = await driver.contextModePanel().catch(() => null);
  if (panel) {
    if (kind === "rebuild" && (panel.rebuilding === true || panel.rebuildDisabled === true)) return true;
    if (kind === "undo" && (panel.undoing === true || panel.undoDisabled === true)) {
      // undoDisabled is also true before any undo exists; only count
      // it once a restore start has been recorded (checked below).
      if (panel.undoing === true) return true;
    }
  }
  const state = await driver
    .evaluate(`document.querySelector(".context-inspector-actions")?.getAttribute("data-rebuild-state") ?? null`)
    .catch(() => null);
  if (state === "queued" || state === "applying") {
    // The footer state is shared by both operations; pair it with the
    // recorded start for this strategy unless the panel already
    // proved this kind above.
    const events = await driver.compactionEvents().catch(() => []);
    if (events.slice(sinceIndex).some((e) => e.type === "compaction_start" && e.strategy === strategy)) return true;
    if (kind === "rebuild" && panel?.rebuildDisabled === true) return true;
    if (kind === "undo" && panel?.undoing === true) return true;
  }
  const events = await driver.compactionEvents().catch(() => []);
  return events
    .slice(sinceIndex)
    .some((e) => e.type === "compaction_start" && e.strategy === strategy);
}

async function feedbackProbe(probe, timeoutMs) {
  try {
    await waitFor(probe, timeoutMs, "operation UI feedback");
    return { observed: true };
  } catch (error) {
    return { observed: false, error: String(error?.message ?? error).slice(0, 200) };
  }
}

/**
 * The scoped-delete anchor gate, mirroring the production
 * `isDeletableUserMessage` (MessageRow.tsx): an independent top-level
 * user row only — never a steering input, a nested/child row
 * (parentToolCallId/nestedParentToolCallId), or an agent-to-agent
 * session message. Duplicated here as an independent validation of
 * the current authoritative read; the host refuses the same shapes.
 */
export function isDeletableUserMessage(message) {
  return Boolean(
    message &&
    message.role === "user" &&
    !message.sessionMessage &&
    !message.parentToolCallId &&
    !message.nestedParentToolCallId &&
    message.steering !== true,
  );
}

/**
 * Pick the delete anchor from the current authoritative transcript:
 * the last independently deletable top-level user row. Returns
 * { row, index } or null. Seed-row ids are never consulted.
 */
export function selectMessageDeleteAnchor(messages) {
  for (let i = (messages?.length ?? 0) - 1; i >= 0; i -= 1) {
    if (isDeletableUserMessage(messages[i])) return { row: messages[i], index: i };
  }
  return null;
}

/**
 * Navigate to the planned target session and prove ownership through
 * the existing sessionOwnership seam before any action. Fork UI
 * activation switches the active session to the child, so every op
 * re-establishes its target explicitly instead of trusting whatever
 * is currently presented.
 */
async function ensureTargetSession(ctx, invariants, label) {
  await ctx.driver.selectSession(ctx.sessionId);
  let ownership = null;
  await waitFor(async () => {
    ownership = await ctx.driver.sessionOwnership(ctx.sessionId).catch(() => null);
    return Boolean(ownership?.sessionRowActive);
  }, ctx.plan.opDeadlineMs, `${label}: planned session ${ctx.sessionId} is the active row`);
  invariants.targetSessionId = ctx.sessionId;
  invariants.targetOwnership = ownership;
  return ownership;
}

function kebabSelector(sessionId) {
  return `[data-sidebar-session-row="${sessionId}"] [data-action="session-menu"]`;
}

async function clickMenuItem(driver, selector, label, feedbackProbeMs) {
  // Shared sidebar-menu seam (fork + delete-session items): settle on
  // the actionable rect before the single real press, exactly as the
  // rebuild/undo actions do. Presence alone is not clickability — a
  // freshly opened floating menu reports its pre-placement rect, and
  // pressing there lands outside the menu, so the outside-pointerdown
  // handler closes it and no item onClick fires. (Menu closure alone
  // never proves an item fired: the outside press closes it too.)
  // Settling is a precondition on the press, not a retry of it: one
  // press, only at coordinates a user could act on, inside the same
  // bounded feedbackProbeMs budget the presence wait already used.
  const rect = await waitSettledActionable(driver, selector, feedbackProbeMs, `${label} menu item settled actionable`);
  await driver.realClick(rect.cx, rect.cy);
}

async function opFork(ctx, op, workload, invariants) {
  await ensureTargetSession(ctx, invariants, "fork");
  const summaryBefore = await summaryRead(ctx.driver, ctx.sessionId, workload);
  workload.rowsBefore = summaryBefore.messageCount;
  // One bounded paged visit over the source: fork metadata maps (the
  // exact maps canonicalForkTranscript builds), compaction union, and
  // the old whole-array rows/ids digests — no row bodies retained.
  const sourceMeta = createForkMetadataCollector();
  const sourceFramer = createRowDigestFramer();
  const sourceVisit = await pagedReader(ctx, ctx.sessionId, workload).visit({
    collectCompactions: true,
    onRow: (row) => { sourceMeta.onRow(row); sourceFramer.onRow(row); },
  });
  const sourceCompactionUnion = sourceVisit.compactions ?? [];
  const sourceDigests = sourceFramer.finish();
  const sourceHashBefore = sourceDigests.rowsDigest;
  const sourceIdsDigestBefore = sourceDigests.idsDigest;
  workload.rowsBefore = sourceVisit.stats.rows;
  invariants.pagedForkSource = sourceVisit.stats;

  const beforeIds = new Set(await ctx.listSessionIds(ctx.driver));
  const kebab = await probeRect(ctx.driver, kebabSelector(ctx.sessionId));
  if (!kebab.present || !kebab.inViewport) throw new Error("fork-target-not-in-viewport");
  op.phases.actionAt = now();
  await ctx.driver.realClick(kebab.cx, kebab.cy);
  // Feedback here is truthfully menu-item *presence* only: it proves
  // the row menu rendered, not that any request reached the host
  // (an outside press at the pre-placement rect also leaves the menu
  // gone with no item fired). Ingress/outcome proof is the durable
  // child + canonical equivalence below, never this probe.
  const forkFeedback = await feedbackProbe(
    async () => Boolean((await probeRect(ctx.driver, '[data-action="fork-session"]').catch(() => null))?.present),
    ctx.plan.feedbackProbeMs,
  );
  op.phases.feedbackAt = now();
  invariants.feedback = forkFeedback;

  await clickMenuItem(ctx.driver, '[data-action="fork-session"]', "fork", ctx.plan.feedbackProbeMs);

  let childId = null;
  await waitFor(async () => {
    const ids = await ctx.listSessionIds(ctx.driver).catch(() => []);
    childId = ids.find((id) => !beforeIds.has(id)) ?? null;
    return Boolean(childId);
  }, ctx.plan.opDeadlineMs, "fork child appeared in session list");
  ctx.forkChildId = childId;

  const childSummary = await summaryRead(ctx.driver, childId, workload);
  if (childSummary.messageCount !== summaryBefore.messageCount) {
    throw new Error(`fork-child-row-count-mismatch: child=${childSummary.messageCount} source=${summaryBefore.messageCount}`);
  }
  // Timing split (retained-run correction): the fork operation is
  // authoritative once the child is durably listed with the full
  // row count AND the fork-activated child UI is usable. The
  // expensive post-hoc verification below (paged canonical
  // comparison, source hashing) is harness verification, not fork
  // latency, so it is timed separately and never inflates the
  // operation phases. PASS still requires every check below.
  op.phases.authoritativeAt = now();
  invariants.forkDurableChildId = childId;
  await waitFor(async () => {
    const ownership = await ctx.driver.sessionOwnership(childId).catch(() => null);
    return Boolean(ownership?.sessionRowActive && ownership?.transcriptPresent && ownership?.composerPresent);
  }, ctx.plan.opDeadlineMs, "fork child UI usable");
  invariants.childUiUsableAt = now();
  invariants.verification = { startedAt: now(), label: "post-hoc canonical verification (harness, not fork latency)" };
  // Canonical prefix equivalence: the child's full stored transcript
  // must equal the source's after normalizing only the documented
  // remint whitelist (see canonicalForkTranscript). Row count alone
  // is never the claim. Streamed form: one metadata visit per side
  // (source already collected above) builds the SAME maps; body
  // visits canonicalize every row with the SAME transformation and
  // fold into hashes. The comparison always completes (all notes
  // recorded) before any mismatch is thrown. Cost: 2 metadata + 2
  // body paged passes — recorded in invariants.pagedFork*, never
  // claimed as a performance gain before runtime measurement.
  const childMeta = createForkMetadataCollector();
  const childVisit = await pagedReader(ctx, childId, workload).visit({
    collectCompactions: true,
    onRow: (row) => childMeta.onRow(row),
  });
  const comparator = createStreamedForkComparator({
    sourceIds: sourceMeta.ids,
    childIds: childMeta.ids,
    sourceToolCallIdMap: sourceMeta.toolCallIdMap,
    childToolCallIdMap: childMeta.toolCallIdMap,
    sourceSessionId: ctx.sessionId,
    childSessionId: childId,
    sourceCompactions: sourceCompactionUnion,
    childCompactions: childVisit.compactions ?? [],
  });
  const sourceBody = await pagedReader(ctx, ctx.sessionId, workload).visit({
    onRow: (row, index) => comparator.feedSourceRow(row, index),
  });
  const childBody = await pagedReader(ctx, childId, workload).visit({
    onRow: (row, index) => comparator.feedChildRow(row, index),
  });
  const forkEquivalence = comparator.finish();
  invariants.pagedForkChild = childVisit.stats;
  invariants.pagedForkSourceBody = sourceBody.stats;
  invariants.pagedForkChildBody = childBody.stats;
  invariants.forkPasses = { metadataSource: 1, metadataChild: 1, bodySource: 1, bodyChild: 1, compactionClassSource: sourceVisit.stats.compactionClass, compactionClassChild: childVisit.stats.compactionClass };
  if (!forkEquivalence.equal) {
    throw new Error(`fork-canonical-mismatch: firstDifferingRow=${forkEquivalence.firstDifferingRow} notes=${JSON.stringify(forkEquivalence.notes).slice(0, 400)}`);
  }
  const afterSource = await pagedDigests(ctx, ctx.sessionId, workload);
  if (afterSource.rowsDigest !== sourceHashBefore || afterSource.idsDigest !== sourceIdsDigestBefore) {
    throw new Error("fork-source-changed");
  }
  workload.rowsAfter = afterSource.count;
  invariants.forkChildId = childId;
  invariants.childMessageCount = childSummary.messageCount;
  invariants.canonicalEqual = true;
  invariants.contentSignaturesEqual = forkEquivalence.signaturesEqual;
  invariants.normalization = forkEquivalence.notes;
  invariants.sourceHashUnchanged = true;
  invariants.sourceIdsUnchanged = true;
  invariants.verification.endedAt = now();
  invariants.verification.verificationMs = invariants.verification.endedAt - invariants.verification.startedAt;

  // Fork activation presents the child; navigate back to the planned
  // source and prove ownership before declaring usable.
  await ensureTargetSession(ctx, invariants, "fork return-to-source");
  await waitUsable(ctx.driver, "source session usable after fork", ctx.plan.opDeadlineMs);
  op.phases.usableAt = now();
}

/** Exact declared refusal: this code AND this message, nothing looser. */
export function isExpectedSafeBudgetRefusal(error) {
  return Boolean(
    error &&
    error.code === "CHECKPOINT_FAILED" &&
    error.failureCode === SAFE_BUDGET_REFUSAL_CODE &&
    error.failureMessage === SAFE_BUDGET_REFUSAL_MESSAGE,
  );
}

/**
 * The refused-undo terminal state, distinct from a successful undo:
 * no context_restore checkpoint exists, the rebuild mark is still
 * the installed compaction, row ids are unchanged, the pending
 * operation has cleared (panel usable, actions no longer in the
 * queued/applying state), and the refusal issued no model request.
 * Recorded as outcome "refused-safe-budget" with authoritativeAt at
 * the terminal event — never as a restore.
 */
async function finishRefusedUndo(ctx, op, workload, invariants, sub, error, idsDigestBeforeRebuild, rebuildMarkId, modelBefore) {
  // One bounded summary read carries the active mark (latest-page
  // active checkpoint is the durable identity — see sessionSummaryRead
  // precedent); one paged id-only visit proves row-id invariance.
  const afterRefusal = await summaryRead(ctx.driver, ctx.sessionId, workload);
  if (afterRefusal.session?.compaction?.id !== rebuildMarkId) {
    throw new Error(`refused-undo-changed-active-checkpoint: active=${afterRefusal.session?.compaction?.id ?? null} rebuild=${rebuildMarkId}`);
  }
  const afterRefusalIds = await pagedIdDigest(ctx, ctx.sessionId, workload);
  if (afterRefusalIds.idsDigest !== idsDigestBeforeRebuild) {
    throw new Error("refused-undo-rematerialized-row-ids");
  }
  const events = (await ctx.driver.compactionEvents()).slice(sub.undo.sinceIndex);
  if (events.some((e) => e.type === "compaction_end" && e.strategy === "context_restore" && e.ok === true)) {
    throw new Error("refused-undo-installed-restore-checkpoint");
  }
  let panel = await ctx.driver.contextModePanel().catch(() => null);
  const cleared = await feedbackProbe(async () => {
    panel = await ctx.driver.contextModePanel().catch(() => null);
    return Boolean(panel && panel.rebuilding !== true && panel.undoing !== true);
  }, ctx.plan.opDeadlineMs);
  if (!cleared.observed) throw new Error("refused-undo-pending-not-cleared");
  sub.undo.outcome = "refused-safe-budget";
  sub.undo.refusal = {
    code: error.failureCode,
    message: error.failureMessage,
    at: error.failureEvent?.at ?? null,
  };
  sub.undo.panelAfter = panel;
  sub.undo.authoritativeAt = now();
  op.outcome = "refused-safe-budget";
  invariants.undoOutcome = "refused-safe-budget";
  invariants.refusalCode = error.failureCode;
  invariants.refusalMessage = error.failureMessage;
  invariants.activeCheckpointAfterRefusal = rebuildMarkId;
  invariants.rowIdsUnchangedByRefusedUndo = true;
  invariants.pendingClearedAfterRefusal = true;
  op.phases.authoritativeAt = now();
  if (modelBefore !== null && typeof ctx.modelRequestCount === "function") {
    const modelAfter = await ctx.modelRequestCount();
    invariants.modelRequestsDuringRebuildUndo = modelAfter - modelBefore;
    if (modelAfter - modelBefore !== 0) {
      throw new Error(`refused-undo-issued-model-requests: delta=${modelAfter - modelBefore}`);
    }
  }
  workload.rowsAfter = afterRefusalIds.count;
  await waitUsable(ctx.driver, "session usable after refused undo", ctx.plan.opDeadlineMs);
  op.phases.usableAt = now();
}

/**
 * Trigger one manual rebuild through the real context-inspector
 * button and prove its checkpoint. Manual rebuild is the single hybrid
 * projection (strategy stays "task_flow"; the installed mark records
 * rebuildMode "hybrid"): there is no mode chooser to select, so the
 * panel's chooser absence is asserted and the checkpoint wait strictly
 * requires the hybrid mark — a legacy task_flow-mode mark never passes.
 * This is the post-prompt operations
 * path only: the panel requires rendered usage, which exists after a
 * prompt. The seed preamble cannot use it (see runSeedContextRebuild).
 *
 * The click is never preceded by an awaited rebuild invoke: product
 * admission awaits the full rebuild, so an awaited channel call burns
 * the CDP evaluate budget (90s) before the checkpoint wait even starts
 * (retained stage8 failure: rebuild completed at ~108s, durable, while
 * the trigger call itself timed out). Acceptance here is the panel's
 * queued/applying state or the recorded manual compaction_start; the
 * durable checkpoint is proven separately by the checkpoint wait plus
 * the session-detail mark check. A terminal ok:false end fails fast
 * inside that wait (CHECKPOINT_FAILED with code/message), never by
 * waiting out the deadline.
 *
 * Caller-owned steps stay with the caller: target-session ownership,
 * row-id invariance, and any post-rebuild reads. The returned
 * trigger's `mode` is the single manual projection
 * (MANUAL_HYBRID_REBUILD_MODE) and its `panel` slice records the
 * asserted-absent chooser; the checkpoint wait's mode check is the
 * authoritative projection proof.
 */
async function triggerRebuildViaContextPanel(driver, { feedbackMs, timeoutMs, checkpoint, label }) {
  await driver.openContextInspector();
  // Unified manual contract: no rebuild-mode chooser exists any more, so
  // there is nothing to select. Prove the absence strictly (a chooser or
  // a selected legacy mode fails here) instead of choosing task_flow;
  // the click below sends no mode and the installed mark must record
  // the hybrid projection.
  const panel = await driver.assertNoContextRebuildChooser(label);
  const sinceIndex = (await driver.compactionEvents()).length;
  const rebuildRect = await waitSettledActionable(
    driver,
    ".context-inspector-rebuild-action",
    feedbackMs,
    "rebuild action settled and actionable",
  );
  const trigger = {
    mode: MANUAL_HYBRID_REBUILD_MODE,
    panel: { chooserPresent: panel?.chooserPresent ?? null, segmentCount: panel?.segmentCount ?? null, mode: panel?.mode ?? null },
    sinceIndex,
    settledRect: { cx: rebuildRect.cx, cy: rebuildRect.cy },
    actionAt: now(),
  };
  await driver.realClick(rebuildRect.cx, rebuildRect.cy);
  // Feedback must represent THIS operation's acceptance, never any
  // status text or repaint: the panel's queued/applying state
  // (pending record disables the actions; the footer carries
  // data-rebuild-state) or the manual compaction_start the runtime
  // emits for this queued operation. Durable completion is proven
  // separately below and is never inferred from feedback.
  trigger.feedback = await feedbackProbe(
    () => operationAccepted(driver, sinceIndex, "task_flow", "rebuild"),
    feedbackMs,
  );
  if (!trigger.feedback.observed) {
    trigger.feedback.panel = await driver.contextModePanel().catch(() => null);
    const error = new Error("rebuild-ui-feedback-not-observed");
    error.trigger = trigger;
    throw error;
  }
  trigger.feedbackAt = now();
  const rebuildCheckpoint = await checkpoint(driver, {
    sinceIndex,
    strategy: "task_flow",
    label,
    timeoutMs,
    mode: MANUAL_HYBRID_REBUILD_MODE,
  });
  return { trigger, checkpoint: rebuildCheckpoint };
}

/**
 * Durable-mark identity from ONE bounded summary read (messageLimit:1),
 * never the full history. The host summary carries `messageCount` plus
 * the active compaction projection for the latest page
 * (`compaction` = last served compaction, `compactions` = served list);
 * the rebuild checkpoint just installed sits at the live tail, so the
 * latest page's active mark IS the durable identity being proven.
 * Returns only the bounded identity fields — no messages are retained.
 */
/**
 * Run `fn` with HOME and USERPROFILE both pointing at the synthetic
 * seed home, restoring each variable exactly afterwards — a variable
 * that was absent before stays absent (deleted, not left mutated),
 * and a throwing `fn` propagates its error unchanged. Extracted
 * because the runner's inline save/restore referenced a
 * never-declared variable in its finally, crashing every import
 * (success and failure alike) before Electron started; this form is
 * behaviorally testable without launching the desktop.
 */
export async function withSeedHomeEnv(homeDir, fn) {
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  try {
    return await fn();
  } finally {
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
  }
}
async function sessionSummaryRead(driver, sessionId) {
  const { session, messageCount } = await summaryRead(driver, sessionId);
  return {
    compaction: session?.compaction ?? null,
    compactionRecords: Array.isArray(session?.compactions) ? session.compactions.length : 0,
    messageCount: messageCount ?? session?.messageCount ?? null,
  };
}

/**
 * The heavy-session seed preamble's rebuild. Trigger: the documented
 * public `/rebuild` composer command (`runSlashCommand("rebuild")`,
 * commands id builtin.agent.rebuildContext) — deliberately NOT the
 * context-inspector panel above: before the first prompt the seed's
 * main rows carry no usage, so latestTurnContextInspector returns
 * undefined and the context toolbar is absent by design; the slash
 * path needs messages only (the slash call sends no mode: manual
 * rebuild is the single hybrid projection, strategy "task_flow" with
 * the mark recording rebuildMode "hybrid"). Then prove the installed
 * checkpoint is the durable active mark — hybrid on the durable
 * record as well as the event — from one bounded summary read, never a
 * full-history transfer (the summary's compaction identity is the
 * whole proof; no message bytes are needed or retained). `requestedAt` is
 * recorded before the trigger and `ms` measures the total wait from
 * it — a slow rebuild is recorded at its true cost, never called fast
 * merely for reaching the bound. Terminal ok:false fails promptly via
 * the checkpoint wait; a missing or non-durable checkpoint also fails.
 * No usage is mocked and no panel state is consulted.
 */
export async function runSeedContextRebuild({
  driver,
  sessionId,
  timeoutMs = 240_000,
  checkpoint = awaitCheckpoint,
  requestedAt = now(),
} = {}) {
  if (!driver) throw new Error("runSeedContextRebuild requires a driver");
  if (!sessionId) throw new Error("runSeedContextRebuild requires a sessionId");
  if (typeof driver.runSlashCommand !== "function") {
    throw new Error("runSeedContextRebuild requires driver.runSlashCommand");
  }
  const sinceIndex = (await driver.compactionEvents()).length;
  const trigger = {
    via: "slash-command",
    alias: "rebuild",
    commandId: "builtin.agent.rebuildContext",
    mode: MANUAL_HYBRID_REBUILD_MODE,
    sinceIndex,
    requestedAt,
    actionAt: now(),
  };
  try {
    await driver.runSlashCommand("rebuild");
  } catch (error) {
    error.trigger = trigger;
    throw error;
  }
  trigger.slashedAt = now();
  let rebuildCheckpoint;
  try {
    rebuildCheckpoint = await checkpoint(driver, {
      sinceIndex,
      strategy: "task_flow",
      label: "seed context rebuild installs",
      timeoutMs,
      mode: MANUAL_HYBRID_REBUILD_MODE,
    });
  } catch (error) {
    error.trigger = trigger;
    throw error;
  }
  const summary = await sessionSummaryRead(driver, sessionId);
  const durable = summary.compaction?.id === rebuildCheckpoint.mark.id;
  if (!durable) {
    const error = new Error(
      `seed rebuild checkpoint not durable: event mark ${rebuildCheckpoint.mark.id} != persisted ${summary.compaction?.id ?? null}`,
    );
    error.trigger = trigger;
    error.checkpoint = rebuildCheckpoint;
    error.compactionId = summary.compaction?.id ?? null;
    error.compactionRecords = summary.compactionRecords;
    throw error;
  }
  const durableMode = summary.compaction?.details?.rebuildMode ?? summary.compaction?.rebuildMode ?? null;
  if (durableMode !== MANUAL_HYBRID_REBUILD_MODE) {
    const error = new Error(
      `seed rebuild checkpoint not durable-hybrid: persisted mode ${durableMode} != ${MANUAL_HYBRID_REBUILD_MODE}`,
    );
    error.trigger = trigger;
    error.checkpoint = rebuildCheckpoint;
    error.compactionId = summary.compaction?.id ?? null;
    error.compactionRecords = summary.compactionRecords;
    throw error;
  }
  return {
    requestedAt,
    trigger,
    checkpoint: rebuildCheckpoint,
    compaction: summary.compaction,
    compactionRecords: summary.compactionRecords,
    durable,
    completedAt: now(),
    ms: now() - requestedAt,
  };
}

async function opRebuildUndo(ctx, op, workload, invariants) {
  const sub = {};
  invariants.subPhases = sub;
  await ensureTargetSession(ctx, invariants, "rebuildUndo");
  const summaryBefore = await summaryRead(ctx.driver, ctx.sessionId, workload);
  workload.rowsBefore = summaryBefore.messageCount;
  const beforeRebuild = await pagedIdDigest(ctx, ctx.sessionId, workload);
  const idsDigestBeforeRebuild = beforeRebuild.idsDigest;
  workload.rowsBefore = beforeRebuild.count;
  invariants.pagedBeforeRebuild = beforeRebuild.stats;

  await waitUsable(ctx.driver, "session usable before rebuild", ctx.plan.opDeadlineMs);
  const modelBefore = typeof ctx.modelRequestCount === "function" ? await ctx.modelRequestCount() : null;

  // --- rebuild (queued acceptance is NOT completion) ---
  // Shared real-button trigger: open, prove no mode chooser, settle, one
  // real click, operation-specific feedback, checkpoint wait. The
  // phases and durable/row-id proofs below stay operation-owned.
  let rebuildResult;
  try {
    rebuildResult = await triggerRebuildViaContextPanel(ctx.driver, {
      feedbackMs: ctx.plan.feedbackProbeMs,
      timeoutMs: ctx.plan.opDeadlineMs,
      checkpoint: ctx.checkpoint,
      label: "manual hybrid rebuild completed",
    });
  } catch (error) {
    if (error?.trigger) {
      sub.rebuild = error.trigger;
      invariants.rebuildMode = error.trigger.mode;
      op.phases.actionAt = error.trigger.actionAt;
      if (error.trigger.feedbackAt) op.phases.feedbackAt = error.trigger.feedbackAt;
    }
    throw error;
  }
  const { trigger, checkpoint: rebuildCheckpoint } = rebuildResult;
  sub.rebuild = trigger;
  invariants.rebuildMode = trigger.mode;
  op.phases.actionAt = trigger.actionAt;
  op.phases.feedbackAt = trigger.feedbackAt;
  const rebuildMarkId = rebuildCheckpoint.mark.id;
  const afterRebuildSummary = await summaryRead(ctx.driver, ctx.sessionId, workload);
  if (afterRebuildSummary.session?.compaction?.id !== rebuildMarkId) {
    throw new Error("rebuild-mark-not-durable");
  }
  const rebuiltMode = afterRebuildSummary.session?.compaction?.details?.rebuildMode
    ?? afterRebuildSummary.session?.compaction?.rebuildMode ?? null;
  if (rebuiltMode !== MANUAL_HYBRID_REBUILD_MODE) {
    throw new Error(`rebuild-mark-not-hybrid-durable: mode=${rebuiltMode}`);
  }
  invariants.rebuildModeDurable = rebuiltMode;
  const afterRebuild = await pagedIdDigest(ctx, ctx.sessionId, workload);
  if (afterRebuild.idsDigest !== idsDigestBeforeRebuild) {
    throw new Error("rebuild-rematerialized-row-ids");
  }
  invariants.rowIdsUnchangedByRebuild = true;
  sub.rebuild.markId = rebuildMarkId;
  sub.rebuild.authoritativeAt = now();
  invariants.rebuildMarkId = rebuildMarkId;

  // --- undo ---
  const sinceUndo = (await ctx.driver.compactionEvents()).length;
  await ctx.driver.openContextInspector().catch(() => null);
  const undoRect = await waitSettledActionable(
    ctx.driver,
    ".context-inspector-undo-action",
    ctx.plan.feedbackProbeMs,
    "undo action settled and actionable",
  );
  sub.undo = { actionAt: now(), settledRect: { cx: undoRect.cx, cy: undoRect.cy }, sinceIndex: sinceUndo };
  await ctx.driver.realClick(undoRect.cx, undoRect.cy);
  // Undo feedback must likewise be operation-specific acceptance
  // (queued/applying restore state or its recorded manual start);
  // the durable inverse checkpoint below remains the acceptance
  // proof for completion.
  sub.undo.feedback = await feedbackProbe(
    () => operationAccepted(ctx.driver, sinceUndo, "context_restore", "undo"),
    ctx.plan.feedbackProbeMs,
  );
  if (!sub.undo.feedback.observed) {
    sub.undo.panelAfter = await ctx.driver.contextModePanel().catch(() => null);
    throw new Error("undo-ui-feedback-not-observed");
  }
  sub.undo.panelAfter = await ctx.driver.contextModePanel().catch(() => null);
  let undoCheckpoint;
  try {
    undoCheckpoint = await ctx.checkpoint(ctx.driver, {
      sinceIndex: sinceUndo,
      strategy: "context_restore",
      label: "manual context rebuild undo completed",
      timeoutMs: ctx.plan.opDeadlineMs,
    });
  } catch (error) {
    // A terminal failure is an outcome, not slowness. Only the one
    // declared safe-budget refusal (exact code + message, and only
    // where the plan's fixture oracle declares it expected) is
    // accepted, as its own distinct outcome. Every other failure —
    // generic, differently-coded, or unde­clared — stays FAIL.
    if (ctx.plan.allowSafeBudgetRefusal && isExpectedSafeBudgetRefusal(error)) {
      await finishRefusedUndo(ctx, op, workload, invariants, sub, error, idsDigestBeforeRebuild, rebuildMarkId, modelBefore);
      return;
    }
    throw error;
  }
  sub.undo.outcome = "success";
  const afterUndoSummary = await summaryRead(ctx.driver, ctx.sessionId, workload);
  const compaction = afterUndoSummary.session?.compaction;
  const undoOf = compaction?.details?.undoOf ?? compaction?.undoOf ?? null;
  if (compaction?.id !== undoCheckpoint.mark.id) throw new Error("undo-mark-not-durable");
  if (undoOf !== rebuildMarkId) throw new Error(`undo-of-mismatch: undoOf=${undoOf} rebuild=${rebuildMarkId}`);
  const afterUndo = await pagedIdDigest(ctx, ctx.sessionId, workload);
  if (afterUndo.idsDigest !== idsDigestBeforeRebuild) {
    throw new Error("undo-rematerialized-row-ids");
  }
  invariants.rowIdsUnchangedByUndo = true;
  invariants.undoOutcome = "success";
  op.outcome = "success";
  sub.undo.markId = undoCheckpoint.mark.id;
  sub.undo.authoritativeAt = now();
  invariants.undoMarkId = undoCheckpoint.mark.id;
  invariants.undoOf = undoOf;
  op.phases.authoritativeAt = now();

  if (modelBefore !== null && typeof ctx.modelRequestCount === "function") {
    const modelAfter = await ctx.modelRequestCount();
    invariants.modelRequestsDuringRebuildUndo = modelAfter - modelBefore;
    if (modelAfter - modelBefore !== 0) {
      throw new Error(`rebuild-undo-issued-model-requests: delta=${modelAfter - modelBefore}`);
    }
  }
  workload.rowsAfter = afterUndo.count;
  await waitUsable(ctx.driver, "session usable after rebuild+undo", ctx.plan.opDeadlineMs);
  op.phases.usableAt = now();
}

async function opMessageDelete(ctx, op, workload, invariants) {
  await ensureTargetSession(ctx, invariants, "messageDelete");
  // Anchored on the CURRENT authoritative read, folded row by row:
  // retain only the light id sequence (ids are metadata, not bodies)
  // and the last deletable top-level user row's identity/index —
  // the exact row selectMessageDeleteAnchor over the full array
  // would pick (last match wins).
  const beforeIds = [];
  let anchor = null;
  const beforeVisit = await pagedReader(ctx, ctx.sessionId, workload).visit({
    onRow: (row, index) => {
      beforeIds.push(row?.id ?? null);
      if (isDeletableUserMessage(row)) anchor = { row, index };
    },
  });
  workload.rowsBefore = beforeVisit.stats.rows;
  invariants.pagedBeforeDelete = beforeVisit.stats;
  if (!anchor) throw new Error("message-delete-anchor-not-found");
  invariants.anchorId = anchor.row.id;
  invariants.anchorIndex = anchor.index;
  invariants.anchorSource = "current-authoritative-read";
  invariants.layer = "host-ipc";
  invariants.rendererUserPath = false;
  invariants.rendererUserPathSuite = "scripts/e2e-transcript-delete.mjs (+ apps/desktop/test/transcript-delete-menu.test.mjs, delete-message-preserves-transcript.test.mjs)";

  op.phases.actionAt = now();
  const result = await ctx.driver.invoke("window.piDesktop.channels.invoke.sessionDeleteMessages", {
    sessionId: ctx.sessionId,
    messageId: anchor.row.id,
    scope: "turn",
  });
  op.phases.feedbackAt = now();
  invariants.feedback = { via: "host-reply", ok: result?.ok ?? null };
  if (result?.ok !== true) throw new Error("message-delete-not-ok");
  const deletedIds = result.deletedIds ?? [];
  if (!Array.isArray(deletedIds) || deletedIds.length === 0) throw new Error("message-delete-empty-result");

  // Exact survivor proof streamed against the retained id sequence:
  // walk beforeIds skipping the host-reported deleted set; every
  // visited row must be the next expected survivor in order. Nothing
  // unreported may vanish and nothing deleted may survive.
  const deletedSet = new Set(deletedIds);
  let cursor = 0;
  let afterCount = 0;
  let survivorsExact = true;
  const afterVisit = await pagedReader(ctx, ctx.sessionId, workload).visit({
    onRow: (row) => {
      while (cursor < beforeIds.length && deletedSet.has(beforeIds[cursor])) cursor += 1;
      if (cursor >= beforeIds.length || beforeIds[cursor] !== (row?.id ?? null)) { survivorsExact = false; return; }
      cursor += 1;
      afterCount += 1;
    },
  });
  while (cursor < beforeIds.length && deletedSet.has(beforeIds[cursor])) cursor += 1;
  if (!survivorsExact || cursor !== beforeIds.length) {
    throw new Error("message-delete-survivors-mismatch");
  }
  workload.rowsAfter = afterVisit.stats.rows;
  if (afterVisit.stats.rows !== afterCount) {
    throw new Error("message-delete-survivors-mismatch");
  }
  if (typeof result.keptCount === "number" && result.keptCount !== afterCount) {
    throw new Error(`message-delete-kept-count-mismatch: kept=${result.keptCount} actual=${afterCount}`);
  }
  invariants.deletedIds = deletedIds;
  invariants.deletedRows = deletedIds.length;
  invariants.survivorsExact = true;
  workload.deletedRows = deletedIds.length;
  op.phases.authoritativeAt = now();

  await waitUsable(ctx.driver, "session usable after message delete", ctx.plan.opDeadlineMs);
  op.phases.usableAt = now();
}

async function opDeleteSession(ctx, op, workload, invariants) {
  const summaryBefore = await summaryRead(ctx.driver, ctx.sessionId, workload);
  workload.rowsBefore = summaryBefore.messageCount;
  await ensureTargetSession(ctx, invariants, "deleteSession");

  const kebab = await probeRect(ctx.driver, kebabSelector(ctx.sessionId));
  if (!kebab.present || !kebab.inViewport) throw new Error("delete-session-target-not-in-viewport");
  op.phases.actionAt = now();
  await ctx.driver.realClick(kebab.cx, kebab.cy);
  await clickMenuItem(ctx.driver, '[data-action="delete-session"]', "delete-session", ctx.plan.feedbackProbeMs);

  const armFeedback = await feedbackProbe(async () => {
    const rect = await probeRect(ctx.driver, '[data-action="delete-session"]').catch(() => null);
    return rect?.armed === "true";
  }, ctx.plan.feedbackProbeMs);
  op.phases.feedbackAt = now();
  invariants.feedback = armFeedback;

  const rect2 = await probeRect(ctx.driver, '[data-action="delete-session"]');
  if (!rect2.present) throw new Error("delete-session-confirm-not-present");
  await ctx.driver.realClick(rect2.cx, rect2.cy);

  await waitFor(async () => {
    const ids = await ctx.listSessionIds(ctx.driver).catch(() => []);
    return !ids.includes(ctx.sessionId);
  }, ctx.plan.opDeadlineMs, "deleted session left the session list");

  let getOutcome = "returned-session";
  try {
    const detail = await ctx.driver.invoke("window.piDesktop.channels.invoke.sessionGet", { id: ctx.sessionId, messageLimit: 1 });
    workload.returnedBytes += byteLength(detail);
    if (!sessionOf(detail)) getOutcome = "null-session";
  } catch (error) {
    getOutcome = `error:${error?.code ?? error?.message ?? "unknown"}`;
  }
  if (getOutcome === "returned-session") throw new Error("deleted-session-still-readable");
  invariants.deletedGetOutcome = getOutcome;
  workload.rowsAfter = 0;
  op.phases.authoritativeAt = now();

  if (ctx.forkChildId) {
    const ids = await ctx.listSessionIds(ctx.driver).catch(() => []);
    invariants.forkChildSurvives = ids.includes(ctx.forkChildId);
    if (!invariants.forkChildSurvives) throw new Error("fork-child-lost-after-delete");
  }
  let lingeringRun = null;
  try {
    const status = await ctx.driver.agentStatus(ctx.sessionId);
    lingeringRun = status?.isRunning === true;
    invariants.agentStatusAfterDelete = status;
  } catch (error) {
    // A deleted session has no runtime status to report: throw-or-idle
    // both mean no lingering run; the raw outcome is recorded.
    lingeringRun = false;
    invariants.agentStatusAfterDeleteError = String(error?.code ?? error?.message ?? error).slice(0, 200);
  }
  invariants.lingeringRun = lingeringRun;
  if (lingeringRun) throw new Error("deleted-session-lingering-run");
  await waitUsable(ctx.driver, "UI usable after session delete", ctx.plan.opDeadlineMs);
  op.phases.usableAt = now();
}

const OP_IMPLS = {
  fork: opFork,
  rebuildUndo: opRebuildUndo,
  messageDelete: opMessageDelete,
  deleteSession: opDeleteSession,
};

/**
 * Run the planned operations fail-fast against an injected driver seam.
 * The first failure is recorded on its operation and every remaining
 * planned operation is marked skipped-after-failure; no later
 * operation is attempted on state this module cannot vouch for.
 *
 * Seed size enters as a COUNT (`seedRowCount`, or `config.seedRows`);
 * the legacy `seedRows` array form is still accepted for existing
 * callers but only its length is read — raw rows are never retained
 * on ctx, so a ~300MB seed cannot stay resident through the ops phase.
 * No operation consumes seed row content (anchors come from the live
 * authoritative read; see selectMessageDeleteAnchor callers).
 */
export async function runOperations({ driver, sessionId, listSessionIds, seedRows, seedRowCount, config, modelRequestCount, awaitCheckpointImpl } = {}) {
  const plan = planOperations(config ?? {});
  if (plan.operations.length === 0) {
    return { status: "disabled", budgetKind: "diagnostic", plan, ops: [] };
  }
  if (typeof driver?.invoke !== "function") throw new Error("runOperations requires a driver with invoke()");
  if (typeof listSessionIds !== "function") throw new Error("runOperations requires a listSessionIds(driver) function");
  const resolvedSeedRowCount = seedRowCount ?? config?.seedRows ?? (Array.isArray(seedRows) ? seedRows.length : null);
  const ctx = {
    driver,
    sessionId,
    listSessionIds,
    seedRowCount: resolvedSeedRowCount,
    plan,
    modelRequestCount,
    checkpoint: awaitCheckpointImpl ?? awaitCheckpoint,
    forkChildId: null,
  };
  const ops = [];
  let failed = false;
  for (const name of plan.operations) {
    const workload = {
      seedRows: resolvedSeedRowCount,
      seedTargetBytes: config?.seedTargetBytes ?? null,
      rowsBefore: null,
      rowsAfter: null,
      returnedBytes: 0,
    };
    const op = {
      name,
      // messageDelete is a host-IPC persistence phase, not the
      // renderer user path (see module header); the other ops drive
      // real rendered controls.
      layer: name === "messageDelete" ? "host-ipc" : "renderer-ui",
      ok: false,
      budgetKind: "diagnostic",
      phases: { actionAt: null, feedbackAt: null, authoritativeAt: null, usableAt: null },
      durationsMs: {},
      workload,
      invariants: {},
    };
    if (failed) {
      op.skipped = "skipped-after-failure";
      op.error = "skipped-after-failure";
      ops.push(op);
      continue;
    }
    try {
      await OP_IMPLS[name](ctx, op, workload, op.invariants);
      for (const phase of ["actionAt", "feedbackAt", "authoritativeAt", "usableAt"]) {
        if (op.phases[phase] === null) throw new Error(`${name}: missing phase ${phase}`);
      }
      op.durationsMs = {
        feedback: op.phases.feedbackAt - op.phases.actionAt,
        authoritative: op.phases.authoritativeAt - op.phases.actionAt,
        usable: op.phases.usableAt - op.phases.actionAt,
        total: op.phases.usableAt - op.phases.actionAt,
      };
      op.ok = true;
    } catch (error) {
      op.error = String(error?.message ?? error).slice(0, 500);
      op.ok = false;
      failed = true;
    }
    ops.push(op);
  }
  return {
    status: failed ? "FAIL" : "PASS",
    budgetKind: "diagnostic",
    plan,
    forkChildId: ctx.forkChildId,
    ops,
  };
}
