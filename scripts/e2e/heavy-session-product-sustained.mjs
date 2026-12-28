// Sustained-load (P1.5, test-only) pure helpers for the heavy-session
// product-path E2E: duration-paced repeated-turn planning, bounded
// per-window telemetry accumulation, poll-snapshot growth diffs, exposure
// rotation, and final-stop / source-drift decisions.
//
// Bounded-retention contract: this module never stores full message text.
// It stores numeric samples, counts, identities (worker keys, tokens as
// they appear in already-analyzed chunk rows), and bounded poll snapshots
// (Host summary counts / native byte sizes / heap scalars). Raw receipts
// and writes are drained incrementally by the runner and analyzed in
// grace-bounded pending batches living in the runner, not here.
import { statSync } from "node:fs";
import { measureSessionPersistedBytes } from "./heavy-session-persisted-bytes.mjs";
import { join } from "node:path";

import { MAX_LATE_SEEN_CHUNK_IDENTITIES, lateSeenChunkIdentityOf, statsOf, uncoveredChunkIdentityOf } from "./heavy-session-product-recorder.mjs";
export { statsOf };

export const SUSTAINED_SCHEMA = "heavy-product-sustained/v2";
// Explicit retention bounds (counts). The collector drops oldest samples
// beyond these caps and reports drops in the summary; it never retains
// full text. Caps are generous for 10-minute runs at poll cadence while
// keeping window summaries and result JSON bounded.
export const MAX_SAMPLES_PER_WINDOW = 4096;
export const MAX_SNAPSHOTS = 4096;
// Bounded uncovered-identity retention (identities + clocks only, never
// full rows/text). Beyond the cap, excess identities are counted, not kept.
export const MAX_UNCOVERED_CHUNK_IDENTITIES = 512;

function chunkIdentityKey(c) {
  return c?.token ? `t:${c.token}` : `w:${c?.workerKey ?? "?"}@${c?.providerWriteAtEpochMs ?? "?"}`;
}
// Renderer receipt backlog is never reported as a full-system queue: the
// only queue-shaped number here is explicitly scoped to preload receipts.
export const RECEIPT_BACKLOG_SCOPE =
  "renderer preload receipt count only (drained per poll); NOT a Host/queue/store depth";

export function windowIndexFor(atMs, startMs, windowMs) {
  if (!Number.isFinite(atMs) || !Number.isFinite(startMs) || !(windowMs > 0)) return null;
  if (atMs < startMs) return null;
  return Math.floor((atMs - startMs) / windowMs);
}

function emptyWindow(index, startMs, windowMs) {
  return {
    index,
    startMs,
    endMs: startMs + windowMs,
    writes: 0,
    writeBytes: 0,
    chunkWrites: 0,
    eligibleChunks: 0,
    observedVisible: 0,
    exactChunks: 0,
    coalescedChunks: 0,
    missingChunks: 0,
    receiptToVisibleMs: [],
    workersWithEligibleObserved: new Set(),
    inputMs: [],
    inputErrors: 0,
    tabSwitchMs: [],
    tabProbes: [],
    tabSwitchErrors: 0,
    frameGapMs: [],
    longtasks: 0,
    // Bounded per-chunk stamps (scalars only) so begin/middle/end stages
    // can be computed from actual provider-write timestamps as
    // independent thirds of the planned duration, whatever windowMs is.
    chunkStamps: [],
    droppedChunkStamps: 0,
    droppedUncoveredIdentities: 0,
    droppedSamples: { receiptToVisibleMs: 0, inputMs: 0, tabSwitchMs: 0, tabProbes: 0, frameGapMs: 0 },
  };
}

/**
 * Per-time-window accumulator. Windows are created lazily by sample time;
 * a window with writes but no eligible/observed chunk samples keeps
 * uncovered counts explicit so the terminal summary fails closed.
 */
export function createSustainedAccumulator({ startMs, windowMs, maxSnapshots = MAX_SNAPSHOTS }) {
  const windows = new Map();
  // Bounded uncovered identities keyed by chunkIdentityKey; value keeps the
  // window stamp reference so late visibility can settle exactly that chunk.
  const uncoveredIdentities = new Map();
  // Bounded late-seen identities (revisit/history/unverified observations):
  // token/worker/clocks/exposure/actual panel only, never payload text.
  const lateSeenIdentities = new Map();
  const acc = {
    startMs,
    windowMs,
    maxSnapshots,
    snapshots: [],
    droppedSnapshots: 0,
    windows,
    uncoveredIdentities,
    lateSeenIdentities,
    droppedLateSeenIdentities: 0,
    droppedUncoveredIdentities: 0,
    chunkSettlementFinalized: false,
    lateVisibilityApplied: 0,
    windowFor(atMs) {
      const index = windowIndexFor(atMs, startMs, windowMs);
      if (index === null) return null;
      if (!windows.has(index)) windows.set(index, emptyWindow(index, startMs + index * windowMs, windowMs));
      return windows.get(index);
    },
    recordWrites(writes, atMsFallback = null) {
      for (const w of writes ?? []) {
        const win = this.windowFor(w?.at ?? atMsFallback);
        if (!win) continue;
        win.writes += 1;
        win.writeBytes += typeof w?.bytes === "number" ? w.bytes : 0;
        if (w?.kind === "chunk") win.chunkWrites += 1;
      }
    },
    recordChunks(chunks) {
      for (const c of chunks ?? []) {
        const win = this.windowFor(c?.providerWriteAtEpochMs);
        if (!win) continue;
        const obsClass = c?.observationClass ?? (c?.eligible ? "continuous" : null);
        const stamp = {
          token: c?.token ?? null,
          workerKey: c?.workerKey ?? null,
          at: c?.providerWriteAtEpochMs ?? null,
          eligible: Boolean(c?.eligible),
          // One truth, as in analyzeChunks: only continuous observations
          // carry a receipt->visible value; revisit spans live solely in
          // revisitUpperBoundMs so they can never enter continuous stats.
          receiptToVisibleMs: obsClass === "continuous" && !c?.deadlineMissed && typeof c?.receiptToVisibleMs === "number" ? c.receiptToVisibleMs : null,
          receiptAtEpochMs: typeof c?.receiptAtEpochMs === "number" ? c.receiptAtEpochMs : null,
          receiptAtPerfMs: typeof c?.receiptAtPerfMs === "number" ? c.receiptAtPerfMs : null,
          visibleAtPerfMs: typeof c?.visibleAtPerfMs === "number" ? c.visibleAtPerfMs : null,
          exposureIndex: c?.exposureIndex ?? null,
          observationClass: c?.observationClass ?? (c?.eligible ? "continuous" : null),
          revisitUpperBoundMs: typeof c?.revisitUpperBoundMs === "number" ? c.revisitUpperBoundMs : null,
          switchOuts: c?.switchOuts ?? 0,
          actualPanelId: c?.actualPanelId ?? null,
          deadlineMissed: Boolean(c?.deadlineMissed),
          receiptToSwitchOutMs: typeof c?.receiptToSwitchOutMs === "number" ? c.receiptToSwitchOutMs : null,
          visibilityVerdict: c?.visibilityObservation?.verdict ?? null,
          scansInExposureWindow: typeof c?.visibilityObservation?.scansInExposureWindow === "number" ? c.visibilityObservation.scansInExposureWindow : null,
          scansInWindowKnown: c?.visibilityObservation?.scansInWindowKnown === true,
          frameRetentionTruncatedInWindow: c?.visibilityObservation?.frameRetentionTruncatedInWindow === true,
        };
        // Non-continuous observations (revisit/history/unverified) are
        // retained as bounded late-seen identities for attribution; they
        // never enter the continuous receipt->DOM-current stats below.
        if (stamp.observationClass && stamp.observationClass !== "continuous"
          && (typeof stamp.revisitUpperBoundMs === "number" || typeof stamp.receiptToVisibleMs === "number")) {
          const key = chunkIdentityKey(stamp);
          if (!lateSeenIdentities.has(key)) {
            if (lateSeenIdentities.size >= MAX_LATE_SEEN_CHUNK_IDENTITIES) acc.droppedLateSeenIdentities += 1;
            else lateSeenIdentities.set(key, lateSeenChunkIdentityOf({ ...c, ...stamp, providerWriteAtEpochMs: stamp.at }));
          }
        }
        win.chunkStamps.push(stamp);
        if (win.chunkStamps.length > MAX_SAMPLES_PER_WINDOW) { win.chunkStamps.splice(0, win.chunkStamps.length - MAX_SAMPLES_PER_WINDOW); win.droppedChunkStamps += 1; }
        if (c?.exact) win.exactChunks += 1;
        else if (c?.receiptAtEpochMs !== null && c?.receiptAtEpochMs !== undefined) win.coalescedChunks += 1;
        else win.missingChunks += 1;
        if (c?.eligible && c?.deadlineMissed && typeof c?.receiptToVisibleMs !== "number") {
          win.eligibleChunks += 1;
          win.deadlineMissedChunks = (win.deadlineMissedChunks ?? 0) + 1;
        } else if (c?.eligible) {
          win.eligibleChunks += 1;
          if (typeof c?.receiptToVisibleMs === "number") {
            win.observedVisible += 1;
            win.receiptToVisibleMs.push(c.receiptToVisibleMs);
            if (win.receiptToVisibleMs.length > MAX_SAMPLES_PER_WINDOW) { win.receiptToVisibleMs.splice(0, win.receiptToVisibleMs.length - MAX_SAMPLES_PER_WINDOW); win.droppedSamples.receiptToVisibleMs += 1; }
            if (c?.workerKey) win.workersWithEligibleObserved.add(c.workerKey);
          } else {
            // Provisional uncovered: retain the bounded identity (token,
            // write/receipt clocks, exposure index, reason) so the runner
            // can settle it if visibility arrives late — and so a chunk
            // that never becomes visible is named, never silently omitted.
            const key = chunkIdentityKey(c);
            if (!uncoveredIdentities.has(key)) {
              if (uncoveredIdentities.size >= MAX_UNCOVERED_CHUNK_IDENTITIES) {
                win.droppedUncoveredIdentities += 1;
                acc.droppedUncoveredIdentities += 1;
              } else {
                uncoveredIdentities.set(key, { identity: uncoveredChunkIdentityOf(c), stamp, win });
              }
            }
          }
        }
      }
    },
    /**
     * Settlement boundary for late visibility: a token analyzed in an
     * earlier batch may only become DOM-visible afterwards (panel rotates
     * back). Before finalizeChunkSettlement(), such tokens update their
     * window/stamp exactly once; after finalization the accumulated
     * counts are frozen and late visibility is ignored (still-uncovered
     * identities remain reported and fail closed — never reclassified).
     */
    applyLateVisible(updates) {
      let applied = 0;
      const list = updates ?? [];
      if (acc.chunkSettlementFinalized) return { applied: 0, ignored: list.length, finalized: true };
      for (const u of list) {
        if (typeof u?.receiptToVisibleMs !== "number") continue;
        const key = chunkIdentityKey(u);
        const entry = uncoveredIdentities.get(key);
        let stamp = entry?.stamp ?? null;
        let win = entry?.win ?? null;
        if (!stamp) {
          // Identity was dropped over the cap: settle via the window stamp.
          win = this.windowFor(u.providerWriteAtEpochMs);
          stamp = win?.chunkStamps.find((s) => s.eligible && s.receiptToVisibleMs === null && chunkIdentityKey(s) === key) ?? null;
          if (!stamp) continue;
        }
        // Refresh the provisional visibility verdict on late settlement
        // (shared recorder helper verdict carried on the update, incl
        // scan counts + retention-truncation flags) — never stale.
        const refreshVisibility = () => {
          const obs = u.visibilityObservation ?? null;
          if (obs && typeof obs === "object") {
            stamp.visibilityVerdict = typeof obs.verdict === "string" ? obs.verdict : stamp.visibilityVerdict;
            stamp.scansInExposureWindow = typeof obs.scansInExposureWindow === "number" ? obs.scansInExposureWindow : null;
            stamp.scansInWindowKnown = obs.scansInWindowKnown === true;
            stamp.frameRetentionTruncatedInWindow = obs.frameRetentionTruncatedInWindow === true;
          } else if (typeof u.visibilityVerdict === "string") {
            stamp.visibilityVerdict = u.visibilityVerdict;
          }
        };
        // Claim separation at settlement: visibility arriving after the
        // panel switched away/closed settles as a revisit upper bound —
        // retained as a bounded late-seen identity, never promoted into
        // the continuous receipt->DOM-current stats or observedVisible.
        if (u.observationClass && u.observationClass !== "continuous") {
          stamp.observationClass = u.observationClass;
          stamp.revisitUpperBoundMs = typeof u.revisitUpperBoundMs === "number" ? u.revisitUpperBoundMs : u.receiptToVisibleMs;
          stamp.switchOuts = u.switchOuts ?? stamp.switchOuts ?? 0;
          stamp.actualPanelId = u.actualPanelId ?? stamp.actualPanelId ?? null;
          stamp.visibleAtPerfMs = typeof u.visibleAtPerfMs === "number" ? u.visibleAtPerfMs : stamp.visibleAtPerfMs;
          stamp.receiptAtPerfMs = typeof u.receiptAtPerfMs === "number" ? u.receiptAtPerfMs : stamp.receiptAtPerfMs;
          stamp.receiptAtEpochMs = typeof u.receiptAtEpochMs === "number" ? u.receiptAtEpochMs : stamp.receiptAtEpochMs;
          stamp.exposureIndex = u.exposureIndex ?? stamp.exposureIndex;
          refreshVisibility();
          // Settled-as-revisit leaves the continuous-eligible bucket
          // explicitly (identity retained in lateSeen below), so
          // uncoveredEligible does not keep counting it as continuous.
          if (stamp.eligible) { stamp.eligible = false; if (win && win.eligibleChunks > 0) win.eligibleChunks -= 1; }
          uncoveredIdentities.delete(key);
          if (!lateSeenIdentities.has(key)) {
            if (lateSeenIdentities.size >= MAX_LATE_SEEN_CHUNK_IDENTITIES) acc.droppedLateSeenIdentities += 1;
            else lateSeenIdentities.set(key, lateSeenChunkIdentityOf({ ...stamp, ...u, token: stamp.token, workerKey: u.workerKey ?? stamp.workerKey, providerWriteAtEpochMs: stamp.at, receiptToVisibleMs: u.receiptToVisibleMs }));
          }
          applied += 1;
          acc.lateVisibilityApplied += 1;
          continue;
        }
        // Deadline-missed settlement: late visibility updates only the
        // missed evidence (upper-bound clocks on the stamp); it never
        // becomes observed and never leaves the continuous denominator.
        if (u.deadlineMissed) {
          if (!stamp.deadlineMissed && win) win.deadlineMissedChunks = (win.deadlineMissedChunks ?? 0) + 1;
          stamp.deadlineMissed = true;
          stamp.receiptToSwitchOutMs = typeof u.receiptToSwitchOutMs === "number" ? u.receiptToSwitchOutMs : stamp.receiptToSwitchOutMs;
          stamp.visibleAtPerfMs = typeof u.visibleAtPerfMs === "number" ? u.visibleAtPerfMs : stamp.visibleAtPerfMs;
          refreshVisibility();
          uncoveredIdentities.delete(key);
          applied += 1;
          acc.lateVisibilityApplied += 1;
          continue;
        }
        refreshVisibility();
        stamp.receiptToVisibleMs = u.receiptToVisibleMs;
        uncoveredIdentities.delete(key);
        win.observedVisible += 1;
        win.receiptToVisibleMs.push(u.receiptToVisibleMs);
        if (win.receiptToVisibleMs.length > MAX_SAMPLES_PER_WINDOW) { win.receiptToVisibleMs.splice(0, win.receiptToVisibleMs.length - MAX_SAMPLES_PER_WINDOW); win.droppedSamples.receiptToVisibleMs += 1; }
        if (u?.workerKey ?? stamp.workerKey) win.workersWithEligibleObserved.add(u?.workerKey ?? stamp.workerKey);
        applied += 1;
        acc.lateVisibilityApplied += 1;
      }
      return { applied, ignored: list.length - applied, finalized: false };
    },
    finalizeChunkSettlement() {
      acc.chunkSettlementFinalized = true;
    },
    recordInput(atMs, ms, ok = true) {
      const win = this.windowFor(atMs);
      if (!win) return;
      if (ok && typeof ms === "number") { win.inputMs.push(ms); if (win.inputMs.length > MAX_SAMPLES_PER_WINDOW) { win.inputMs.splice(0, win.inputMs.length - MAX_SAMPLES_PER_WINDOW); win.droppedSamples.inputMs += 1; } }
      else win.inputErrors += 1;
    },
    recordTabSwitch(atMs, ms, ok = true) {
      const win = this.windowFor(atMs);
      if (!win) return;
      if (ok && typeof ms === "number") { win.tabSwitchMs.push(ms); if (win.tabSwitchMs.length > MAX_SAMPLES_PER_WINDOW) { win.tabSwitchMs.splice(0, win.tabSwitchMs.length - MAX_SAMPLES_PER_WINDOW); win.droppedSamples.tabSwitchMs += 1; } }
      else win.tabSwitchErrors += 1;
    },
    recordTabProbe(atMs, sample) {
      const win = this.windowFor(atMs);
      if (!win || !sample) return;
      win.tabProbes.push(sample);
      if (win.tabProbes.length > MAX_SAMPLES_PER_WINDOW) { win.tabProbes.splice(0, win.tabProbes.length - MAX_SAMPLES_PER_WINDOW); win.droppedSamples.tabProbes += 1; }
    },
    recordFrames(atMs, frameGapMs, longtaskCount = 0) {
      const win = this.windowFor(atMs);
      if (!win) return;
      for (const gap of frameGapMs ?? []) if (typeof gap === "number") win.frameGapMs.push(gap);
      if (win.frameGapMs.length > MAX_SAMPLES_PER_WINDOW) { const dropped = win.frameGapMs.length - MAX_SAMPLES_PER_WINDOW; win.frameGapMs.splice(0, dropped); win.droppedSamples.frameGapMs += dropped; }
      win.longtasks += typeof longtaskCount === "number" ? longtaskCount : 0;
    },
    recordSnapshot(snapshot) {
      acc.snapshots.push(snapshot);
      if (acc.snapshots.length > maxSnapshots) {
        const dropped = acc.snapshots.length - maxSnapshots;
        acc.snapshots.splice(0, dropped);
        acc.droppedSnapshots += dropped;
      }
    },
  };
  return acc;
}

export function summarizeWindows(acc) {
  return [...acc.windows.values()]
    .sort((a, b) => a.index - b.index)
    .map((win) => ({
      index: win.index,
      startMs: win.startMs,
      endMs: win.endMs,
      writes: win.writes,
      writeBytes: win.writeBytes,
      chunkWrites: win.chunkWrites,
      eligibleChunks: win.eligibleChunks,
      observedVisible: win.observedVisible,
      uncoveredEligible: win.eligibleChunks - win.observedVisible - (win.deadlineMissedChunks ?? 0),
      continuousMissedChunks: win.deadlineMissedChunks ?? 0,
      uncoveredChunkIdentities: [...(acc.uncoveredIdentities?.values() ?? [])]
        .map((e) => e.identity)
        .filter((id) => id.providerWriteAtEpochMs >= win.startMs && id.providerWriteAtEpochMs < win.endMs),
      droppedUncoveredChunkIdentities: win.droppedUncoveredIdentities ?? 0,
      droppedChunkStamps: win.droppedChunkStamps ?? 0,
      exactChunks: win.exactChunks,
      coalescedChunks: win.coalescedChunks,
      missingChunks: win.missingChunks,
      receiptToVisible: statsOf(win.receiptToVisibleMs),
      workersWithEligibleObserved: [...win.workersWithEligibleObserved].sort(),
      input: statsOf(win.inputMs),
      inputErrors: win.inputErrors,
      tabSwitch: statsOf(win.tabSwitchMs),
      tabProbeTimings: summarizeTabProbeTimings(win.tabProbes),
      tabSwitchErrors: win.tabSwitchErrors,
      frameGaps: statsOf(win.frameGapMs),
      longtasks: win.longtasks,
      droppedSamples: { ...win.droppedSamples },
    }));
}

/**
 * Bounded native persisted byte stats (sizes only; the owner is stream-
 * scanned for child_ref generations, bodies are never retained).
 * Compatibility: `nativeTranscriptBytes` keeps its pre-v2 meaning (owner
 * `<id>.jsonl` ONLY) and `nativeLayoutBytes` is unchanged. Post-v2 the
 * delegated child bodies live in `<id>.children.gen<N>.pack` siblings, so
 * the owner field alone understates a delegated session; the additive
 * fields below carry the split (see heavy-session-persisted-bytes.mjs for
 * the one accounting rule): `nativeSnapshotsBytes` (snapshots companion,
 * null when absent), `nativeChildPackBytes` (packs the current owner
 * actually references; null when a referenced pack is missing),
 * `nativeStaleChildPackBytes` (unreferenced on-disk generations, never in
 * any total), `nativePersistedBytes` (owner + snapshots + relevant packs;
 * null when incomplete) and `nativePersistedKnownBytes` (sum over known
 * components). Missing owner/dataDir yields nulls, never fabricated zeros.
 */
export function nativeByteStats(dataDir, sessionId, statFn = statSync) {
  const m = measureSessionPersistedBytes(dataDir, sessionId, { statFn });
  return {
    nativeTranscriptBytes: m.nativeTranscriptBytes,
    nativeLayoutBytes: m.nativeLayoutBytes,
    nativeSnapshotsBytes: m.nativeSnapshotsBytes,
    nativeChildPackBytes: m.nativeChildPackBytes,
    nativeStaleChildPackBytes: m.nativeStaleChildPackBytes,
    nativePersistedBytes: m.nativePersistedBytes,
    nativePersistedKnownBytes: m.nativePersistedKnownBytes,
    childRefCount: m.childRefCount,
    referencedChildPackGens: m.referencedChildPackGens,
    staleChildPackGens: m.staleChildPackGens,
    missingChildPackGens: m.missingChildPackGens,
  };
}

/**
 * One bounded poll snapshot. `host` is the Host summary read
 * (`session.get {messageLimit:1}` -> messageCount) plus native byte
 * sizes; `probe` is the renderer's bounded scalar probe (counts, frame
 * tail count, heap where measurable). Errors are recorded as strings,
 * never replaced with fabricated zeros.
 */
export function buildPollSnapshot({ atMs, turn = null, host = null, hostError = null, fixtureStats = null, probe = null }) {
  return {
    atMs,
    turn,
    hostMessageCount: host?.messageCount ?? null,
    // Owner-only field (pre-v2 meaning preserved) beside the v2 split:
    // snapshots companion, relevant child packs, stale packs, and the
    // owner+snapshots+relevant total (null when a referenced pack is
    // missing; known-bytes is then the honest partial sum).
    nativeTranscriptBytes: host?.nativeTranscriptBytes ?? null,
    nativeLayoutBytes: host?.nativeLayoutBytes ?? null,
    nativeSnapshotsBytes: host?.nativeSnapshotsBytes ?? null,
    nativeChildPackBytes: host?.nativeChildPackBytes ?? null,
    nativeStaleChildPackBytes: host?.nativeStaleChildPackBytes ?? null,
    nativePersistedBytes: host?.nativePersistedBytes ?? null,
    nativePersistedKnownBytes: host?.nativePersistedKnownBytes ?? null,
    hostError: hostError ? String(hostError).slice(0, 400) : null,
    fixtureWrites: fixtureStats?.writes ?? null,
    fixtureWriteBytes: fixtureStats?.bytes ?? null,
    fixtureRequests: fixtureStats?.requests ?? null,
    heapUsedBytes: probe?.heapUsedBytes ?? null,
    frameCount: probe?.frameCount ?? null,
    longtaskCount: probe?.longtaskCount ?? null,
    receiptCountInPage: probe?.receiptCountInPage ?? null,
    visibleCountInPage: probe?.visibleCountInPage ?? null,
  };
}

/** Actual growth between two snapshots (null where either side is missing). */
export function diffSnapshots(before, after) {
  const delta = (a, b) => (typeof a === "number" && typeof b === "number" ? b - a : null);
  return {
    hostMessageCount: delta(before?.hostMessageCount, after?.hostMessageCount),
    nativeTranscriptBytes: delta(before?.nativeTranscriptBytes, after?.nativeTranscriptBytes),
    nativeSnapshotsBytes: delta(before?.nativeSnapshotsBytes, after?.nativeSnapshotsBytes),
    nativeChildPackBytes: delta(before?.nativeChildPackBytes, after?.nativeChildPackBytes),
    nativeStaleChildPackBytes: delta(before?.nativeStaleChildPackBytes, after?.nativeStaleChildPackBytes),
    nativePersistedBytes: delta(before?.nativePersistedBytes, after?.nativePersistedBytes),
    nativePersistedKnownBytes: delta(before?.nativePersistedKnownBytes, after?.nativePersistedKnownBytes),
    fixtureWrites: delta(before?.fixtureWrites, after?.fixtureWrites),
    fixtureWriteBytes: delta(before?.fixtureWriteBytes, after?.fixtureWriteBytes),
    fixtureRequests: delta(before?.fixtureRequests, after?.fixtureRequests),
  };
}

/**
 * Duration-paced repeated-turn planning: start the next bounded turn only
 * while the active window has not elapsed (and the optional turn cap has
 * not been reached). Deterministic in (atMs, completedTurns).
 */
export function planSustainedTurns({ startMs, sustainedMs, maxTurns = 0 }) {
  return {
    startMs,
    sustainedMs,
    maxTurns,
    shouldStartTurn(atMs, completedTurns) {
      if (maxTurns > 0 && completedTurns >= maxTurns) return false;
      return atMs - startMs < sustainedMs;
    },
    elapsedMs(atMs) { return atMs - startMs; },
  };
}

/**
 * Round-robin exposure over all worker tabs. `openWorkerTab(index)` and
 * `probeInput()` are runner-bound real-UI seams; failures are reported as
 * events (recorded by the caller), never swallowed silently, and the
 * cursor still advances so one bad tab cannot pin exposure forever.
 */
/**
 * All-worker coverage gate over opened-segment evidence. An entry counts
 * only when it binds a successful segment: outcome !== "failed", not
 * disabled, and carrying a segment identity (message id / dock row key /
 * delegation id) or an identity-bound panelReady success. Worker-1-only
 * evidence can never pass: every worker 1..workerCount must count.
 * Accepts a Map, a plain object keyed by worker index, or an entry list.
 * Entries may nest their segment facts under `segment`.
 */
export function assessWorkerCoverage(opened, workerCount) {
  if (!Number.isInteger(workerCount) || workerCount < 1) throw new Error(`workerCount must be a positive integer, got ${workerCount}`);
  const entries = [];
  const push = (keyWorker, entry) => {
    if (!entry || typeof entry !== "object") return;
    const flat = { ...entry.segment, ...entry };
    const workerIndex = Number.isInteger(flat.workerIndex) ? flat.workerIndex : Number(keyWorker);
    if (!Number.isInteger(workerIndex) || workerIndex < 1 || workerIndex > workerCount) return;
    entries.push({ workerIndex, flat });
  };
  if (opened instanceof Map) for (const [k, v] of opened) push(k, v);
  else if (Array.isArray(opened)) for (const v of opened) push(v?.workerIndex, v);
  else if (opened && typeof opened === "object") for (const [k, v] of Object.entries(opened)) push(k, v);
  const openedWorkers = [];
  const rejectedWorkers = [];
  for (const { workerIndex, flat } of entries) {
    const hasIdentity = Boolean(flat.messageId || flat.dockRowKey || flat.dockDelegationId || flat.panelReady === true);
    if (flat.outcome === "failed" || flat.disabled === true) {
      if (!rejectedWorkers.includes(workerIndex)) rejectedWorkers.push(workerIndex);
      continue;
    }
    if (hasIdentity && !openedWorkers.includes(workerIndex)) openedWorkers.push(workerIndex);
  }
  openedWorkers.sort((a, b) => a - b);
  rejectedWorkers.sort((a, b) => a - b);
  const missingWorkers = Array.from({ length: workerCount }, (_, i) => i + 1).filter((i) => !openedWorkers.includes(i));
  return { complete: missingWorkers.length === 0, openedWorkers, missingWorkers, rejectedWorkers, workerCount };
}

export function createExposureRotator({ workerCount, openWorkerTab, readiness = null, probeInput = null, inputEveryRotations = 1, onEvent = null }) {
  if (!Number.isInteger(workerCount) || workerCount < 1) throw new Error(`workerCount must be a positive integer, got ${workerCount}`);
  let cursor = 0;
  let rotations = 0;
  const emit = (event) => { onEvent?.(event); return event; };
  let pendingNext = null;
  // Pending = a worker whose successful segment is not dispatched yet (or
  // whose open failed). Identity/reason/first-attempt are retained across
  // revisits; a successful open clears the entry. Pending is NOT a tab
  // switch: no tab event, no timing sample, no consumed coverage.
  const pendingByWorker = new Map();
  const openedByWorker = new Map();
  const upsertPending = (index, atMs, reason, segment) => {
    const existing = pendingByWorker.get(index);
    const entry = {
      workerIndex: index,
      reason,
      segment: segment ?? existing?.segment ?? null,
      segmentMessageId: segment?.messageId ?? existing?.segmentMessageId ?? null,
      dockRowKey: segment?.dockRowKey ?? existing?.dockRowKey ?? null,
      firstAttemptAtMs: existing?.firstAttemptAtMs ?? atMs,
      lastAttemptAtMs: atMs,
      attempts: (existing?.attempts ?? 0) + 1,
    };
    pendingByWorker.set(index, entry);
    return entry;
  };
  // One ledger, derived output: a worker with a successful open in
  // openedByWorker never reappears as pending (a later not-ready re-probe
  // for a following segment does not resurrect it); never-opened workers
  // stay pending until recordSuccess settles them.
  const pendingSnapshot = () => [...pendingByWorker.values()].filter((e) => !openedByWorker.has(e.workerIndex)).sort((a, b) => a.workerIndex - b.workerIndex).map((e) => ({ ...e }));
  const recordSuccessImpl = (index, evidence = {}) => {
    if (!Number.isInteger(index) || index < 1 || index > workerCount) return pendingSnapshot();
    if (evidence?.outcome === "failed" || evidence?.disabled === true) return pendingSnapshot();
    pendingByWorker.delete(index);
    const prev = openedByWorker.get(index) ?? {};
    openedByWorker.set(index, {
      ...prev,
      ...evidence,
      workerIndex: index,
      segment: evidence?.segment ?? prev?.segment ?? null,
      panelReady: true,
    });
    return pendingSnapshot();
  };
  return {
    get rotations() { return rotations; },
    get cursor() { return cursor; },
    pendingEntries() {
      return pendingSnapshot();
    },
    coverageSnapshot() {
      return assessWorkerCoverage(openedByWorker, workerCount);
    },
    // Single successful-open settlement entry. EVERY successful open —
    // rotator next() or the runner's terminal sweep calling the shared
    // open path directly — settles here exactly once per open: pending
    // clears immediately and coverage evidence merges into openedByWorker.
    // Failed/disabled evidence never settles (failed history is retained,
    // never deleted) and never-opened workers stay uncovered. Returns the
    // post-settlement pending snapshot for the runner's state mirror.
    recordSuccess(index, evidence = {}) {
      return recordSuccessImpl(index, evidence);
    },
    next(atMs) {
      const run = (async () => {
        const pendingThisCall = [];
        let chosen = null;
        let chosenSegment = null;
        for (let scanned = 0; scanned < workerCount; scanned += 1) {
          const index = (cursor % workerCount) + 1;
          cursor += 1;
          let assessment = null;
          if (readiness) {
            try {
              const raw = await readiness(index, atMs);
              assessment = typeof raw === "boolean" ? { ready: raw, segment: null } : raw;
            } catch (error) {
              assessment = { ready: false, reason: `readiness-probe-error:${String(error?.message ?? error).slice(0, 120)}`, segment: null };
            }
          }
          if (assessment && assessment.ready !== true) {
            const entry = upsertPending(index, atMs, assessment.reason ?? "not-ready", assessment.segment ?? null);
            pendingThisCall.push({ ...entry });
            emit({ type: "pending", atMs, workerIndex: index, reason: entry.reason, segment: entry.segment, firstAttemptAtMs: entry.firstAttemptAtMs, attempts: entry.attempts });
            continue;
          }
          chosen = index;
          chosenSegment = assessment?.segment ?? null;
          break;
        }
        if (chosen === null) {
          return { workerIndex: null, tabMs: null, tabError: null, inputMs: null, inputError: null, segment: null, pending: pendingThisCall };
        }
        rotations += 1;
        let tabMs = null;
        let tabError = null;
        try { tabMs = await openWorkerTab(chosen); } catch (error) { tabError = String(error?.message ?? error).slice(0, 400); }
        if (tabError === null) {
          recordSuccessImpl(chosen, { segment: chosenSegment, openedAtMs: atMs, ms: tabMs });
        } else {
          upsertPending(chosen, atMs, `open-failed:${tabError.slice(0, 200)}`, chosenSegment);
        }
        emit({ type: "tab", atMs, workerIndex: chosen, ms: tabMs, error: tabError, segment: chosenSegment });
        let inputMs = null;
        let inputError = null;
        if (probeInput && inputEveryRotations > 0 && rotations % inputEveryRotations === 0) {
          try { inputMs = await probeInput(); } catch (error) { inputError = String(error?.message ?? error).slice(0, 400); }
          emit({ type: "input", atMs, workerIndex: chosen, ms: inputMs, error: inputError });
        }
        return { workerIndex: chosen, tabMs, tabError, inputMs, inputError, segment: chosenSegment, pending: pendingThisCall };
      })();
      pendingNext = run;
      const clear = () => { if (pendingNext === run) pendingNext = null; };
      run.then(clear, clear);
      return run;
    },
    // In-flight rotation promise (null when idle). Stop paths must await
    // drain() instead of dropping the rotation at the loop boundary: an
    // unfinished worker's probe/switch record would otherwise vanish.
    pending() { return pendingNext; },
    async drain() {
      const pending = pendingNext;
      if (!pending) return null;
      try { return await pending; } catch { return null; }
    },
  };
}

/** Final-cleanup stop decision: only exercised when a turn is in flight. */
export function decideFinalStop({ turnInFlight, stopProbePresent }) {
  if (!turnInFlight) return { exercised: false, reason: "no turn in flight at cleanup (normal completion or idle failure)" };
  if (!stopProbePresent) return { exercised: false, reason: "stop probe absent at cleanup; harness stop only (driver/fixture teardown)" };
  return { exercised: true, reason: "turn in flight at cleanup; real dock Stop seam probed present" };
}

/** Changed keys between two sha256 hash maps (before/after source drift). */
export function diffHashMaps(before, after) {
  const keys = new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]);
  const changed = [];
  for (const key of keys) {
    if ((before?.[key]?.sha256 ?? null) !== (after?.[key]?.sha256 ?? null)) changed.push(key);
  }
  return changed.sort();
}

/**
 * Generic duration-paced turn loop (runner binds send/wait/poll seams).
 * Polls run while the turn streams: after starting the turn promise we
 * repeatedly sleep(pollMs) -> onPoll -> onRotate until the turn settles.
 * A turn failure aborts the loop with the original error.
 */
export async function runSustainedLoop({
  startMs,
  sustainedMs,
  maxTurns = 0,
  pollMs,
  now = Date.now,
  sleep,
  sendTurn,
  waitTurn,
  onPoll = null,
  onRotate = null,
}) {
  const plan = planSustainedTurns({ startMs, sustainedMs, maxTurns });
  const reports = [];
  let completed = 0;
  while (plan.shouldStartTurn(now(), completed)) {
    const turn = completed + 1;
    const turnStartedAtMs = now();
    let turnError = null;
    let settled = false;
    const turnPromise = (async () => { await sendTurn(turn); await waitTurn(turn); })();
    turnPromise.then(() => { settled = true; }, (error) => { settled = true; turnError = error; });
    while (!settled) {
      await sleep(pollMs);
      if (turnError) break;
      if (settled) break;
      await onPoll?.({ turn, atMs: now(), phase: "streaming" });
      await onRotate?.({ turn, atMs: now() });
    }
    if (turnError) {
      turnError.sustainedTurn = turn;
      turnError.sustainedTurnReports = [...reports];
      throw turnError;
    }
    completed = turn;
    reports.push({ turn, startedAtMs: turnStartedAtMs, endedAtMs: now() });
    await onPoll?.({ turn, atMs: now(), phase: "turn-end" });
  }
  return { turns: reports, completedTurns: completed, elapsedMs: now() - startMs, completionReason: plan.maxTurns > 0 && completed >= plan.maxTurns ? "max-turns" : "duration" };
}

/**
 * Bounded summary of tab-probe phase timings. A tab probe is the runner's
 * real openWorkerTab call: `totalMs` covers target resolve + click +
 * panel-mounted wait together (existing public helper seam); `resolveMs`
 * is the runner-side pre-click resolve check. When the runner supplies an
 * observer to the shared helper, per-phase durations measured at helper
 * seams (expand, stable-wait, pointer call, panel wait) are summarized in
 * `phases`, and the slowest sample's bounded diagnostic (phase durations,
 * surface, rect, hit-test result, dock presence) is retained as
 * `maxSample`. Raw samples are retained only as a capped tail. Do not
 * present totalMs as a render stall.
 */
export const TAB_PROBE_UNMEASURED =
  "trusted pointer/click dispatch stamps are recorded per tab sample by the tab-timing trace (rpc.dispatch) when clean; CDP transport before the browser creates the trusted event is NOT MEASURED; totalMs is resolve+click+mount-wait combined, not a render stall; panelWaitMs measures PRESENCE of some subagent panel only (legacy seam) — not identity readiness and not Host latency; panelReadyMs measures identity-bound readiness for the EXPECTED worker (verified title + not loading/error + hydration) only when the runner supplied a readyCheck; Host queue/store/paint durations are NOT MEASURED on these seams";

/**
 * Actual clicked-surface kind for one tab probe, derived ONLY from the
 * facts recorded at the verified stable press: the helper surface string
 * ("dock-row-open:…" / "task-card-open:…", emitted by the realClickIn call
 * that delivered the pointer) and the stable target identity (a task-card
 * button inside a .subagent-task vs a dock-row main inside a
 * .subagent-dock-row). Conflicting evidence (surface and identity
 * disagree, or an identity that is both card and dock) is "unknown", never
 * guessed. `dockPresent` is deliberately NOT an input here: it is the
 * resolve-time tri-state for "a matching dock row existed when the open
 * began" (true/false answered, null unknown) — a probe can click a task
 * card while a dock exists for other workers, and can click a dock row
 * after a failed/absent first resolve fell back, so dockPresent=false
 * never means "no Dock" and dockPresent=true never proves a dock click.
 * Returns "dock-row" | "task-card" | "unknown".
 */
export function clickedSurfaceKind(phaseMeta) {
  const surface = typeof phaseMeta?.surface === "string" ? phaseMeta.surface : null;
  const bySurface = surface?.startsWith("dock-row-open:") ? "dock-row"
    : surface?.startsWith("task-card-open:") ? "task-card" : null;
  const id = phaseMeta?.identity && typeof phaseMeta.identity === "object" ? phaseMeta.identity : null;
  let byIdentity = null;
  if (id) {
    const card = id.taskCard === true;
    const dock = id.dockRowMain === true || id.dockRowPresent === true;
    if (card && dock) return "unknown";
    if (card) byIdentity = "task-card";
    else if (dock) byIdentity = "dock-row";
  }
  if (byIdentity && bySurface && byIdentity !== bySurface) return "unknown";
  return byIdentity ?? bySurface ?? "unknown";
}

export function summarizeTabProbeTimings(samples) {
  const list = (samples ?? []).filter((s) => s && typeof s.totalMs === "number");
  const pick = (key) => list.map((s) => s[key]).filter((v) => typeof v === "number");
  const phasePick = (key) => list.map((s) => s.phases?.[key]).filter((v) => typeof v === "number");
  const numOrNull = (v) => (typeof v === "number" ? v : null);
  const tail = list.slice(-8).map((s) => ({
    atMs: s.atMs ?? null,
    workerIndex: s.workerIndex ?? null,
    totalMs: s.totalMs,
    resolveMs: numOrNull(s.resolveMs),
    remainderMs: typeof s.resolveMs === "number" ? Math.max(0, s.totalMs - s.resolveMs) : null,
  }));
  let maxSample = null;
  for (const s of list) {
    if (!maxSample || s.totalMs > maxSample.totalMs) {
      maxSample = {
        atMs: s.atMs ?? null,
        workerIndex: s.workerIndex ?? null,
        totalMs: s.totalMs,
        phases: {
          expandMs: numOrNull(s.phases?.expandMs),
          stableWaitMs: numOrNull(s.phases?.stableWaitMs),
          pointerMs: numOrNull(s.phases?.pointerMs),
          panelWaitMs: numOrNull(s.phases?.panelWaitMs),
          panelReadyMs: numOrNull(s.phases?.panelReadyMs),
        },
        surface: s.phaseMeta?.surface ?? null,
        rect: s.phaseMeta?.rect ?? null,
        hitOk: s.phaseMeta?.hitOk ?? null,
        disabled: s.phaseMeta?.disabled ?? null,
        outcome: s.phaseMeta?.outcome ?? null,
        identity: s.phaseMeta?.identity ?? null,
        dockPresent: s.phaseMeta?.dockPresent ?? null,
        clickedSurface: clickedSurfaceKind(s.phaseMeta),
      };
    }
  }
  // Actual clicked-surface distribution over ALL samples (not the tail):
  // dock-row vs task-card vs unknown (missing/conflicting stable facts).
  // `mixed` means the run really clicked both surfaces — the fact a slow
  // first switch must be read against, not a dockPresent inference.
  const clickedKinds = list.map((s) => clickedSurfaceKind(s.phaseMeta));
  const clickedSurfaces = {
    dockRow: clickedKinds.filter((k) => k === "dock-row").length,
    taskCard: clickedKinds.filter((k) => k === "task-card").length,
    unknown: clickedKinds.filter((k) => k === "unknown").length,
    mixed: clickedKinds.includes("dock-row") && clickedKinds.includes("task-card"),
    total: list.length,
    basis: "per-sample clickedSurfaceKind from the verified stable surface+identity; dockPresent is a separate resolve-time tri-state (counts below) and is never used to infer the clicked surface",
  };
  const dockPresentCounts = {
    answeredPresent: list.filter((s) => s.phaseMeta?.dockPresent === true).length,
    answeredAbsent: list.filter((s) => s.phaseMeta?.dockPresent === false).length,
    unknown: list.filter((s) => s.phaseMeta?.dockPresent !== true && s.phaseMeta?.dockPresent !== false).length,
  };
  return {
    count: list.length,
    total: statsOf(list.map((s) => s.totalMs)),
    resolve: statsOf(pick("resolveMs")),
    remainder: statsOf(tail.map((s) => s.remainderMs).filter((v) => typeof v === "number")),
    phases: {
      expand: statsOf(phasePick("expandMs")),
      stableWait: statsOf(phasePick("stableWaitMs")),
      pointer: statsOf(phasePick("pointerMs")),
      // panelWait = presence of ANY subagent panel (legacy seam);
      // panelReady = identity-bound readiness for the expected worker.
      panelWait: statsOf(phasePick("panelWaitMs")),
      panelReady: statsOf(phasePick("panelReadyMs")),
    },
    panelReadyCount: list.filter((x) => x.panelReady === true).length,
    clickedSurfaces,
    dockPresentCounts,
    // Actual rotation targets (bounded tail): which segment each probe
    // really opened, by its own messageId/outcome/disabled facts — so a
    // same-title rejected segment can never masquerade as the worker's
    // successful dispatch in the retained evidence.
    targets: list.slice(-32).map((x) => ({
      atMs: x.atMs ?? null,
      workerIndex: x.workerIndex ?? null,
      surface: x.phaseMeta?.surface ?? null,
      messageId: x.phaseMeta?.identity?.messageId ?? null,
      outcome: x.phaseMeta?.outcome ?? null,
      disabled: x.phaseMeta?.disabled ?? null,
      dockPresent: x.phaseMeta?.dockPresent ?? null,
      clickedSurface: clickedSurfaceKind(x.phaseMeta),
    })),
    panelReadyMetaTail: list.slice(-8).map((x) => ({
      atMs: x.atMs ?? null,
      workerIndex: x.workerIndex ?? null,
      panelReadyMs: numOrNull(x.phases?.panelReadyMs),
      panelReady: x.panelReady ?? null,
      tabLabel: x.phaseMeta?.tabLabel ?? null,
      hydrationState: x.phaseMeta?.hydrationState ?? null,
    })),
    maxSample,
    tail,
    unmeasured: TAB_PROBE_UNMEASURED,
  };
}
/**
 * Standard-mode serialization of the exact tab-probe payloads the runner
 * already builds in `openWorkerTab` (the same objects sustained mode feeds
 * to `recordTabProbe`). Standard mode opens at most three tabs (worker 1,
 * then workers 2 and 1 again when workers >= 2), so the verbatim list is
 * finite by construction — no retention config is introduced. Missing
 * phases stay null; durations are never coerced to 0. `sessionId` is the
 * one already-available actual-session scalar (no message/text content).
 */
export function standardTabProbeRecord(samples, sessionId) {
  const probes = (samples ?? []).filter((s) => s && typeof s.totalMs === "number");
  return {
    sessionId: sessionId ?? null,
    count: probes.length,
    tabProbes: probes,
    tabProbeTimings: summarizeTabProbeTimings(probes),
  };
}

// ---------------------------------------------------------------------------
// Root terminal-error detection for sustained waitTurn (fail-fast).
// The fixture root-final wait alone stalls for the full timeout when the
// product turn ends in a terminal error before any root final (e.g.
// CONTEXT_TOO_LARGE admission). Detection uses only existing public
// seams: agentGetStatus (`agentStatus`) and the bounded latest-main-page
// session detail. A terminal error requires ALL of: the session was
// observed running this turn at least once (guards the pre-start /
// between-turns idle gap), the session is now not running, no live
// delegations remain executing, and a NEW assistant error row appeared
// in the detail tail at/after the turn's baseline. Tool error rows
// (expected Task capacity rejections the root learns from and retries)
// never count. Idle alone never fails a turn.
// ---------------------------------------------------------------------------

/** True for a persisted assistant-turn error row (never a tool row). */
export function isAssistantErrorRow(m) {
  if (!m || m.role !== "assistant") return false;
  return m.status === "error" || m.isError === true || m.is_error === true;
}

function errorDetailOf(m) {
  const raw = m?.errorMessage ?? m?.error ?? m?.content ?? "";
  const text = typeof raw === "string" ? raw : (() => { try { return JSON.stringify(raw); } catch { return String(raw); } })();
  return text.slice(0, 300);
}

/**
 * First NEW assistant error row in a detail tail. `baselineIds` are the
 * row identities present before this turn started; rows without an id
 * fall back to position (>= baselineCount). Returns a bounded summary
 * or null. Tool rows are ignored by construction.
 */
export function findNewAssistantErrorRow(messages, { baselineIds = new Set(), baselineCount = null } = {}) {
  const list = messages ?? [];
  for (let i = 0; i < list.length; i += 1) {
    const m = list[i];
    if (!isAssistantErrorRow(m)) continue;
    const id = m?.id ?? m?.messageId ?? null;
    const isNew = id !== null ? !baselineIds.has(id) : (baselineCount === null || i >= baselineCount);
    if (!isNew) continue;
    const codeMatch = /CONTEXT_TOO_LARGE|CONTEXT[A-Z_]*|LIMIT_EXCEEDED|EMPTY_MODEL_RESPONSE/.exec(errorDetailOf(m));
    return {
      id,
      index: i,
      status: m?.status ?? null,
      code: m?.errorCode ?? m?.code ?? (codeMatch ? codeMatch[0] : null),
      snippet: errorDetailOf(m),
    };
  }
  return null;
}

/**
 * Pure waitTurn assessment. Inputs are already-observed snapshots:
 * - rootFinal: fixture root final for THIS turn already emitted
 * - status: agentGetStatus result (or null when unavailable)
 * - newErrorRow: output of findNewAssistantErrorRow (or null)
 * - sawRunning: session observed running at least once this turn
 * Returns { kind: "pending" | "success" | "terminal-error", ... }.
 * Success still requires idle in the runner; this only decides the
 * fail-fast branch and the root-final/idle success gate inputs.
 */
export function assessWaitTurn({ rootFinal, status, newErrorRow = null, sawRunning = false, turnStarted = false }) {
  const running = status?.isRunning === true;
  const delegations = Array.isArray(status?.executingDelegationIds) ? status.executingDelegationIds.length : 0;
  if (Boolean(rootFinal)) return { kind: "root-final", running, delegations };
  if ((sawRunning || turnStarted) && !running && delegations === 0 && newErrorRow) {
    return { kind: "terminal-error", errorRow: newErrorRow, currentTurnId: status?.currentTurnId ?? null, delegations };
  }
  return { kind: "pending", running, delegations };
}

/**
 * True when a status snapshot proves THIS turn started even if no poll
 * caught `isRunning: true`: the turn is running now, or its id differs
 * from the pre-prompt baseline turn id (a fast context-admission error
 * can start and end between polls, leaving the new currentTurnId as
 * the only trace). Same-id idle (between-turns gap) never counts.
 */
export function sawTurnStarted(status, baselineTurnId) {
  if (!status || typeof status.currentTurnId !== "string" || !status.currentTurnId) return false;
  if (status.isRunning === true) return true;
  // No baseline turn id (fresh session, first turn): any current turn
  // id proves a turn started. The new-error-row requirement and the
  // non-empty detail baseline still guard false positives.
  return baselineTurnId == null || status.currentTurnId !== baselineTurnId;
}

/** Build the fail-fast error thrown by waitTurn on a terminal root error. */
export function terminalTurnError(turn, assessment) {
  const row = assessment?.errorRow ?? {};
  const error = new Error(
    `sustained turn ${turn} root terminal error before root final: ` +
    `code=${row.code ?? "unknown"} rowId=${row.id ?? "null"} index=${row.index ?? "null"} ` +
    `currentTurnId=${assessment?.currentTurnId ?? "null"} snippet=${JSON.stringify(row.snippet ?? "")}`,
  );
  error.code = "SUSTAINED_ROOT_TERMINAL_ERROR";
  error.turn = turn;
  error.terminalError = { code: row.code ?? null, rowId: row.id ?? null, index: row.index ?? null, snippet: (row.snippet ?? "").slice(0, 300), currentTurnId: assessment?.currentTurnId ?? null };
  return error;
}

/** Minimum eligible/observed samples for a planned sample window to count. */
export const MIN_SAMPLES_PER_SAMPLE_WINDOW = 1;

/**
 * Terminal sustained summary section.
 * - Planned windows derive from plannedDurationMs/windowMs for Host-poll
 *   coverage, but begin/middle/end STAGES are independent exact thirds
 *   of the planned duration aggregated from provider-write timestamps —
 *   never window indices (120s/60s has 2 windows, not 3 stages).
 * - Coverage is split: hostPoll (Host summary snapshots present per
 *   writes window), samples (each stage third has meaningful
 *   eligible+observed counts), duration (planned duration reached,
 *   reason recorded; a max-turns stop is duration-incomplete).
 * - Growth is ACTUAL Host/native/fixture deltas between the supplied
 *   baseline (pre-prompt) and terminal (post-idle/settle) snapshots.
 *   Persistence latency is NOT MEASURED: no exact per-row Host persist
 *   timestamp join exists on the current seams.
 */
export function summarizeSustainedRun({
  acc, baseline = null, terminal = null, turnReports = [],
  plannedDurationMs = 0, completionReason = null, actualElapsedMs = null,
  coverage = {}, stopAttempt = null, awayBackEvents = [],
  taskCardFreshness = undefined, workingSet = undefined,
}) {
  const windows = summarizeWindows(acc);
  const byIndex = new Map(windows.map((w) => [w.index, w]));
  const plannedCount = plannedDurationMs > 0 && acc.windowMs > 0 ? Math.ceil(plannedDurationMs / acc.windowMs) : 0;
  const plannedIndices = plannedCount > 0
    ? Array.from({ length: plannedCount }, (_, i) => i)
    : windows.map((w) => w.index);
  // Begin/middle/end are independent TIME STAGES: exact thirds of the
  // planned duration, aggregated from actual provider-write timestamps
  // (accumulated stamps). They are never window indices: with 120s/60s
  // (2 windows) the old middle=index0 reused the beginning window and
  // claimed a third stage that did not exist. Without a planned duration
  // the stages are reported insufficient rather than invented.
  const stageRoles = ["beginning", "middle", "end"];
  const stagesSufficient = plannedDurationMs > 0 && acc.windowMs > 0;
  const stageBounds = stagesSufficient
    ? stageRoles.map((role, i) => {
        const startMs = acc.startMs + Math.floor((plannedDurationMs * i) / 3);
        const endMs = i === 2 ? acc.startMs + plannedDurationMs : acc.startMs + Math.floor((plannedDurationMs * (i + 1)) / 3);
        return { role, startMs, endMs };
      })
    : stageRoles.map((role) => ({ role, startMs: null, endMs: null }));
  const allStamps = [...acc.windows.values()].flatMap((w) => w.chunkStamps ?? []);
  const stageAggregate = ({ startMs, endMs }) => {
    if (startMs === null) return { eligible: 0, observed: 0, uncovered: 0, stamps: 0 };
    const inStage = allStamps.filter((s) => typeof s.at === "number" && s.at >= startMs && s.at < endMs);
    const eligibleStamps = inStage.filter((s) => s.eligible);
    const observed = eligibleStamps.filter((s) => typeof s.receiptToVisibleMs === "number").length;
    const missed = eligibleStamps.filter((s) => s.deadlineMissed).length;
    return { eligible: eligibleStamps.length, observed, missed, uncovered: eligibleStamps.length - observed - missed, stamps: inStage.length };
  };
  const sampleWindows = Object.fromEntries(stageBounds.map((b) => {
    const agg = stageAggregate(b);
    return [b.role, stagesSufficient ? {
      role: b.role, index: null, startMs: b.startMs, endMs: b.endMs,
      eligibleChunks: agg.eligible, observedVisible: agg.observed, uncoveredEligible: agg.uncovered,
      basis: "independent third of planned duration (provider-write timestamps)",
    } : null];
  }));
  const missingPlanned = plannedIndices.filter((i) => !byIndex.has(i));
  const sampleWindowChecks = stageBounds.map((b) => {
    const agg = stageAggregate(b);
    return {
      role: b.role,
      index: null,
      startMs: b.startMs,
      endMs: b.endMs,
      present: stagesSufficient && agg.stamps > 0,
      eligible: agg.eligible,
      observed: agg.observed,
      uncovered: agg.uncovered,
      meaningful: stagesSufficient && agg.eligible >= MIN_SAMPLES_PER_SAMPLE_WINDOW && agg.observed >= MIN_SAMPLES_PER_SAMPLE_WINDOW,
      basis: stagesSufficient
        ? "independent third of planned duration (provider-write timestamps); window bucketing does not define stages"
        : "insufficient: planned duration unknown, independent stages cannot be computed",
    };
  });
  const snapshotsWithHost = acc.snapshots.filter((s) => typeof s.hostMessageCount === "number").length;
  const pollErrorSnapshots = acc.snapshots.filter((s) => s.hostError).length;
  const windowsMissingHost = plannedIndices
    .filter((i) => {
      const win = byIndex.get(i);
      if (!win || win.writes <= 0) return false;
      return !acc.snapshots.some((s) => typeof s.hostMessageCount === "number" && s.atMs >= win.startMs && s.atMs < win.endMs);
    });
  const hostPollComplete = windowsMissingHost.length === 0 && snapshotsWithHost > 0 && pollErrorSnapshots === 0 && !coverage.pollError;
  const samplesComplete = sampleWindowChecks.every((c) => c.meaningful);
  const lastTurnEndedAt = turnReports.length ? Math.max(...turnReports.map((t) => t.endedAtMs ?? 0)) : null;
  const actualMs = actualElapsedMs ?? (terminal && baseline ? terminal.atMs - baseline.atMs : lastTurnEndedAt !== null ? lastTurnEndedAt - acc.startMs : null);
  // Duration completeness is elapsed-based only: reaching the planned
  // duration completes it regardless of the stop reason (a max-turns
  // turn that overruns planned time still covered the full planned
  // span; completionReason only describes why the loop stopped).
  const durationComplete = actualMs !== null && plannedDurationMs > 0 && actualMs >= plannedDurationMs;
  const heapValues = acc.snapshots.map((s) => s.heapUsedBytes).filter((v) => typeof v === "number");
  const growth = baseline && terminal ? diffSnapshots(baseline, terminal) : null;
  return {
    schema: SUSTAINED_SCHEMA,
    receiptBacklogScope: RECEIPT_BACKLOG_SCOPE,
    taskCardFreshness: taskCardFreshness !== undefined
      ? taskCardFreshness
      : "NOT MEASURED: sustained recorder samples subagent-panel token visibility only; Task-card freshness is not inferred from panel text",
    workingSet: workingSet !== undefined
      ? workingSet
      : "NOT MEASURED: renderer working-set scalar probe not supplied for this run",
    persistenceLatency: "NOT MEASURED: no exact per-row Host persist-timestamp join on current seams; receipt->visible and snapshot growth are not persistence latency",
    turns: turnReports,
    completedTurns: turnReports.length,
    duration: {
      plannedMs: plannedDurationMs,
      actualMs,
      completionReason: completionReason ?? "unknown",
      durationComplete,
      maxTurnsCutoff: completionReason === "max-turns",
    },
    windows,
    plannedWindowIndices: plannedIndices,
    missingPlannedWindowIndices: missingPlanned,
    sampleWindows,
    sampleWindowChecks,
    // Bounded identities of eligible chunks never observed visible at
    // settlement (token + write/receipt clocks + exposure + reason).
    uncoveredChunks: {
      count: acc.uncoveredIdentities?.size ?? 0,
      dropped: acc.droppedUncoveredIdentities ?? 0,
      identities: [...(acc.uncoveredIdentities?.values() ?? [])].map((e) => e.identity),
    },
    chunkSettlement: {
      finalized: acc.chunkSettlementFinalized === true,
      lateVisibilityApplied: acc.lateVisibilityApplied ?? 0,
      basis: "late visibility applies only before finalizeChunkSettlement() (after the final forced drain); afterwards counts are frozen and uncovered identities remain reported",
    },
    // Claim separation: tokens first seen after switch-away/close are
    // return/revisit upper bounds (receipt->DOM-current span inflated by
    // the detour), reported here with bounded identities — never folded
    // into the continuous display-latency proxy, never dropped.
    revisitUpperBound: (() => {
      const revisitStamps = allStamps.filter((s) => s.observationClass === "revisit-upper-bound");
      const lateIdentities = [...(acc.lateSeenIdentities?.values() ?? [])].filter((i) => i.observationClass === "revisit-upper-bound");
      const continuousValues = allStamps.filter((s) => typeof s.receiptToVisibleMs === "number").map((s) => s.receiptToVisibleMs);
      return {
        count: revisitStamps.length,
        upperBound: statsOf(revisitStamps.map((s) => s.revisitUpperBoundMs)),
        receiptToVisibleP95Ms: statsOf(continuousValues),
        switchOuts: revisitStamps.reduce((sum, s) => sum + (s.switchOuts ?? 0), 0),
        identities: lateIdentities.slice(0, MAX_LATE_SEEN_CHUNK_IDENTITIES),
        droppedIdentities: Math.max(0, revisitStamps.length - lateIdentities.length),
        basis: "first visibility after panel close/switch-away; span is an upper bound on return latency, NOT continuous display latency and NOT exact visual paint",
      };
    })(),
    continuousMissed: (() => {
      const missedStamps = allStamps.filter((s) => s.deadlineMissed);
      return {
        count: missedStamps.length,
        identities: missedStamps.slice(0, MAX_LATE_SEEN_CHUNK_IDENTITIES).map((s) => lateSeenChunkIdentityOf({ ...s, providerWriteAtEpochMs: s.at })),
        droppedIdentities: Math.max(0, missedStamps.length - MAX_LATE_SEEN_CHUNK_IDENTITIES),
        basis: "unseen when panel switched away after the 250ms receipt deadline; stays in the continuous denominator and FAILs the receipt gate; late first-seen spans never wash it into observed",
      };
    })(),
    observationInterrupted: (() => {
      const intStamps = allStamps.filter((s) => s.observationClass === "observation-interrupted");
      const lateIdentities = [...(acc.lateSeenIdentities?.values() ?? [])].filter((i) => i.observationClass === "observation-interrupted");
      return {
        count: intStamps.length,
        upperBound: statsOf(intStamps.map((s) => s.revisitUpperBoundMs)),
        switchOuts: intStamps.reduce((sum, s) => sum + (s.switchOuts ?? 0), 0),
        identities: lateIdentities.slice(0, MAX_LATE_SEEN_CHUNK_IDENTITIES),
        droppedIdentities: Math.max(0, intStamps.length - lateIdentities.length),
        basis: "panel left within 250ms of receipt before first visibility; unmeasured for the continuous claim, eventual span is an upper bound only",
      };
    })(),
    observationClasses: {
      continuous: allStamps.filter((s) => s.observationClass === "continuous" || (s.observationClass === null && s.eligible)).length,
      revisitUpperBound: allStamps.filter((s) => s.observationClass === "revisit-upper-bound").length,
      observationInterrupted: allStamps.filter((s) => s.observationClass === "observation-interrupted").length,
      continuousMissed: allStamps.filter((s) => s.deadlineMissed).length,
      historyReading: allStamps.filter((s) => s.observationClass === "history-reading").length,
      identityUnverified: allStamps.filter((s) => s.observationClass === "identity-unverified").length,
    },
    visibilityObservation: {
      inconclusiveNoScanOpportunity: allStamps.filter((s) => s.visibilityVerdict === "observation-inconclusive-no-scan-opportunity").length,
      inconclusiveFrameRetentionTruncated: allStamps.filter((s) => s.visibilityVerdict === "observation-inconclusive-no-scan-opportunity" && s.frameRetentionTruncatedInWindow === true).length,
      scannedAndMissedShortExposure: allStamps.filter((s) => s.visibilityVerdict === "scanned-and-missed-in-short-exposure").length,
      scannedAndMissedContinuous: allStamps.filter((s) => s.visibilityVerdict === "scanned-and-missed-continuous").length,
      deadlineMissedScanned: allStamps.filter((s) => s.visibilityVerdict === "deadline-missed-scanned").length,
      observedVisible: allStamps.filter((s) => s.visibilityVerdict === "observed-visible").length,
      unknownNoFrameEvidence: allStamps.filter((s) => (s.visibilityVerdict ?? "unknown-no-frame-evidence") === "unknown-no-frame-evidence").length,
      basis: "sustained parity: same recorder verdicts as standard mode (frames accumulated across drains); diagnostic only, raw counts unchanged",
    },
    heapTrend: heapValues.length
      ? { supported: true, samples: heapValues.length, firstBytes: heapValues[0], lastBytes: heapValues[heapValues.length - 1], minBytes: Math.min(...heapValues), maxBytes: Math.max(...heapValues) }
      : { supported: false, samples: 0, note: "performance.memory unavailable in this renderer; heap NOT MEASURED" },
    snapshots: {
      count: acc.snapshots.length,
      dropped: acc.droppedSnapshots,
      withHostSummary: snapshotsWithHost,
      pollErrorSnapshots,
      windowsMissingHostSummary: windowsMissingHost,
      baseline: baseline ? { atMs: baseline.atMs, hostMessageCount: baseline.hostMessageCount, nativeTranscriptBytes: baseline.nativeTranscriptBytes, nativeSnapshotsBytes: baseline.nativeSnapshotsBytes ?? null, nativeChildPackBytes: baseline.nativeChildPackBytes ?? null, nativeStaleChildPackBytes: baseline.nativeStaleChildPackBytes ?? null, nativePersistedBytes: baseline.nativePersistedBytes ?? null, nativePersistedKnownBytes: baseline.nativePersistedKnownBytes ?? null, basis: "pre-prompt" } : null,
      terminal: terminal ? { atMs: terminal.atMs, hostMessageCount: terminal.hostMessageCount, nativeTranscriptBytes: terminal.nativeTranscriptBytes, nativeSnapshotsBytes: terminal.nativeSnapshotsBytes ?? null, nativeChildPackBytes: terminal.nativeChildPackBytes ?? null, nativeStaleChildPackBytes: terminal.nativeStaleChildPackBytes ?? null, nativePersistedBytes: terminal.nativePersistedBytes ?? null, nativePersistedKnownBytes: terminal.nativePersistedKnownBytes ?? null, basis: "post-idle/settle" } : null,
    },
    actualGrowth: growth
      ? { ...growth, basis: "run-total: pre-prompt baseline snapshot -> post-idle/settle terminal snapshot (Host messageCount + native bytes + fixture counters, actual)" }
      : null,
    coverage: {
      ...coverage,
      hostPoll: { complete: hostPollComplete, windowsMissingHostSummary: windowsMissingHost, snapshotsWithHost, pollErrorSnapshots },
      samples: { complete: samplesComplete, sampleWindowChecks, missingPlannedWindowIndices: missingPlanned },
      duration: { complete: durationComplete, plannedMs: plannedDurationMs, actualMs, completionReason: completionReason ?? "unknown" },
      workerCoverage: coverage.workerCoverage ?? null,
      windowsWithWritesMissingHostSummary: windowsMissingHost,
      taskCardFreshness: taskCardFreshness !== undefined && taskCardFreshness !== null && typeof taskCardFreshness === "object"
        ? { status: taskCardFreshness.status ?? null, cells: taskCardFreshness.cells ?? null }
        : { status: "not-measured" },
      complete: hostPollComplete && samplesComplete && durationComplete && (coverage.workerCoverage ? coverage.workerCoverage.complete === true : true),
    },
    stopAttempt: stopAttempt ?? { exercised: false, reason: "not reached" },
    awayBackEvents,
  };
}

/**
 * F1 verdict helpers: correctness and performance are distinct verdicts.
 * A top-level PASS must never imply a failed/inconclusive performance
 * verdict. Legacy runs keep the historical exit-code behavior; sustained
 * runs are strict (budgets asserted regardless of --assert-budgets).
 */
export function performanceVerdictOf(budgetChecks) {
  const checks = budgetChecks ?? [];
  if (checks.some((c) => c.status === "fail")) return "FAIL";
  if (checks.some((c) => c.status !== "pass")) return "INCONCLUSIVE";
  return "PASS";
}

export function runVerdictOf({ correctnessOk, performanceVerdict, sustained, coverageComplete = true }) {
  if (!correctnessOk) return "FAIL";
  if (performanceVerdict === "FAIL") return sustained ? "FAIL" : "PASS";
  if (sustained && (performanceVerdict !== "PASS" || coverageComplete === false)) return "INCONCLUSIVE";
  return "PASS";
}

/**
 * Single wiring point for the sustained run outcome. Precedence:
 * correctness FAIL -> FAIL; performance FAIL -> FAIL (never masked as
 * INCONCLUSIVE); performance INCONCLUSIVE or incomplete coverage ->
 * INCONCLUSIVE; otherwise PASS. Exit: 1 correctness, 2 performance/
 * coverage, 0 pass.
 */
export function sustainedRunOutcome({ correctnessOk, budgetChecks, coverageComplete }) {
  const performanceVerdict = performanceVerdictOf(budgetChecks);
  const status = runVerdictOf({ correctnessOk: Boolean(correctnessOk), performanceVerdict, sustained: true, coverageComplete });
  const exitCode = !correctnessOk ? 1 : status === "PASS" ? 0 : 2;
  return { performanceVerdict, status, exitCode };
}

export function sustainedExitCodeFor({ correctnessOk, performanceVerdict }) {
  if (!correctnessOk) return 1;
  if (performanceVerdict !== "PASS") return 2;
  return 0;
}

/**
 * Independent three-phase sustained profile (test-only; does NOT replace
 * the original sustained defaults, and results under it are not speed-
 * comparable with them). Rationale: the original finite program streams
 * each worker for only ~7.35s per turn (3 rounds x 6 chunks x 350ms), so
 * in a 120s window most workers finish by ~63s and the end third has no
 * eligible writes at all. This profile stretches one turn to
 * 6 x 6 x 3000ms + 9000ms = 117s of streaming per worker (same chunk
 * COUNT shape per round, zero padding), so writes exist in every third
 * of a 120s window and across turns of a 180s window. Padding is refused
 * unless the caller supplies a MEASURED per-worker context budget: the
 * plan never raises the user's real capacity or bypasses a hard limit.
 * Exact CLI form (existing flags only):
 *   --mode sustained --sustained-ms 180000 --window-ms 60000
 *   --workers 12 --cached-tabs 12 --rounds 6 --chunks-per-round 6
 *   --chunk-interval-ms 3000 --chunk-pad-chars 0 --max-turns 0
 *   --poll-ms 15000 --rotate-ms 5000
 * Risks: a 117s turn leaves little settle margin inside a 120s window
 * (turn 2 may start at the boundary; duration-paced completion still
 * proves elapsed >= planned); with 3s chunk cadence each ~5s panel visit
 * yields only ~1-2 continuous tokens per worker-visit, so per-third
 * continuous counts depend on rotation coverage, and a third with zero
 * CONTINUOUS samples correctly reads INCONCLUSIVE, never victim-passed.
 */
export const THREE_PHASE_PROFILE = {
  label: "three-phase-sustained",
  sustainedMs: 180_000,
  windowMs: 60_000,
  pollMs: 15_000,
  rotateMs: 5_000,
  workers: 12,
  cachedTabs: 12,
  rounds: 6,
  chunksPerRound: 6,
  chunkIntervalMs: 3_000,
  chunkPadChars: 0,
  maxTurns: 0,
};

// Upper-bound live text per chunk for context accounting only (token text
// plus separators); deliberately generous, never a capacity claim.
const PROFILE_CHUNK_TEXT_OVERHEAD_CHARS = 32;

export function planThreePhaseProfile(overrides = {}) {
  const { contextBudgetCharsPerWorker, ...rest } = overrides;
  const profile = { ...THREE_PHASE_PROFILE, ...rest };
  const streamMsPerWorker = profile.rounds * profile.chunksPerRound * profile.chunkIntervalMs + 3 * profile.chunkIntervalMs;
  const liveCharsPerWorkerUpperBound = (profile.rounds * profile.chunksPerRound + 3) * (profile.chunkPadChars + PROFILE_CHUNK_TEXT_OVERHEAD_CHARS);
  if (profile.chunkPadChars > 0 && !(contextBudgetCharsPerWorker > 0)) {
    throw new Error("three-phase profile: chunk padding requires an explicit measured context budget (contextBudgetCharsPerWorker); refusing to raise capacity implicitly");
  }
  if (contextBudgetCharsPerWorker !== undefined && liveCharsPerWorkerUpperBound > contextBudgetCharsPerWorker) {
    throw new Error(`three-phase profile: live chars/worker upper bound ${liveCharsPerWorkerUpperBound} exceeds context budget ${contextBudgetCharsPerWorker} chars/worker`);
  }
  return {
    ...profile,
    streamMsPerWorker,
    liveCharsPerWorkerUpperBound,
    basis: "independent profile for three-phase coverage; NOT comparable to the original sustained scenario; chunkPadChars stays 0 unless a measured per-worker context budget is supplied",
  };
}

/**
 * F6 scoped per-worker texts from ACTUAL persisted structured fields
 * only (agentName / parentToolCallId / tool-call description / agentId),
 * never from scanning full message text. Returns per-worker joined text
 * and structured-row counts; workers with no structured rows are absent
 * (fail closed at the gate, basis recorded by the caller).
 */
/**
 * The per-row scoped-worker identity used by scopedWorkerTexts:
 * structured fields only (agentName / parentToolCallId / tool-call
 * description / agentId), never full-text scanning. Returns the
 * 1-based worker index or null. Exported so streamed Golden checks
 * fold one row at a time with the identical identity rule.
 */
export function scopedWorkerIndexOfRow(m, workerCount) {
  const vals = [m?.agentName, m?.parentToolCallId, m?.agentId];
  const desc = m?.toolCall?.arguments?.description ?? m?.toolArgs?.description ?? m?.toolCall?.description;
  if (typeof desc === "string") vals.push(desc);
  for (const v of vals.filter((x) => typeof x === "string")) {
    const title = /Heavy worker (\d+)/.exec(v);
    const task = /hv-task-(\d+)/.exec(v);
    const key = /\bHVW(\d+)\b/.exec(v);
    const n = title ? Number(title[1]) : task ? Number(task[1]) : key ? Number(key[1]) : null;
    if (n !== null && n >= 1 && n <= workerCount) return n;
  }
  return null;
}

/** The text contribution scopedWorkerTexts joins for one row. */
export function scopedRowTextOf(m) {
  if (typeof m?.content === "string") return m.content;
  if (Array.isArray(m?.content)) return m.content.map((b) => (typeof b === "string" ? b : b?.text ?? b?.content ?? "")).join("");
  return "";
}

export function scopedWorkerTexts(messages, workerCount) {
  const byWorker = new Map();
  const structuredValue = (m) => {
    const vals = [m?.agentName, m?.parentToolCallId, m?.agentId];
    const desc = m?.toolCall?.arguments?.description ?? m?.toolArgs?.description ?? m?.toolCall?.description;
    if (typeof desc === "string") vals.push(desc);
    return vals.filter((v) => typeof v === "string");
  };
  const textOf = (m) => {
    if (typeof m?.content === "string") return m.content;
    if (Array.isArray(m?.content)) return m.content.map((b) => (typeof b === "string" ? b : b?.text ?? b?.content ?? "")).join("");
    return "";
  };
  for (const m of messages ?? []) {
    let worker = null;
    for (const v of structuredValue(m)) {
      const title = /Heavy worker (\d+)/.exec(v);
      const task = /hv-task-(\d+)/.exec(v);
      const key = /\bHVW(\d+)\b/.exec(v);
      const n = title ? Number(title[1]) : task ? Number(task[1]) : key ? Number(key[1]) : null;
      if (n !== null && n >= 1 && n <= workerCount) { worker = n; break; }
    }
    if (worker === null) continue;
    if (!byWorker.has(worker)) byWorker.set(worker, { text: "", rows: 0 });
    const entry = byWorker.get(worker);
    entry.text += `\n${textOf(m)}`;
    entry.rows += 1;
  }
  return byWorker;
}

// ---------------------------------------------------------------------------
// Renderer working-set scalar summary (sibling sampler schema
// renderer-working-set/v1, consumed read-only). Bounded per-window
// count/min/max/first/last over scalar keys only; no raw content. Byte
// fields stay NOT MEASURED: the sampler reports tail8 UTF16 units/row
// counts, which are NOT a total byte estimator, and alias cache rows are
// never summed as if unique.
// ---------------------------------------------------------------------------

const WORKING_SET_KEYS = [
  "activeMessages",
  "activeHistoryWindow",
  "retainedPanes",
  "retainedTranscriptRows",
  "retainedTranscriptRowsExcludingActive",
  "retainedTranscriptRowsIncludingActive",
  "subagentHistoryEntries",
  "subagentHistoryMessageRows",
  "subagentHistoryContextRows",
  "subagentHistoryActiveSessionEntries",
  "sessionTranscriptCacheEntries",
  "sessionTranscriptCacheRows",
  "activeProjectionEntries",
  "activeProjectionVisible",
  "activeProjectionHistory",
  "snapshotBlocks",
  "snapshotPositions",
  "snapshotUnique",
];

function workingSetScalars(sample) {
  const v = sample?.value ?? sample;
  if (!v || typeof v !== "object") return null;
  const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);
  return {
    activeMessages: num(v.activeMessages),
    activeHistoryWindow: num(v.activeHistoryWindow),
    retainedPanes: num(v.retainedPanes),
    retainedTranscriptRows: num(v.retainedTranscriptRows),
    retainedTranscriptRowsExcludingActive: num(v.retainedTranscriptRowsExcludingActive),
    retainedTranscriptRowsIncludingActive: num(v.retainedTranscriptRowsIncludingActive),
    subagentHistoryEntries: num(v.subagentHistory?.entries),
    subagentHistoryMessageRows: num(v.subagentHistory?.messageRows),
    subagentHistoryContextRows: num(v.subagentHistory?.contextRows),
    subagentHistoryActiveSessionEntries: num(v.subagentHistory?.activeSessionEntries),
    sessionTranscriptCacheEntries: num(v.sessionTranscriptCache?.entries),
    sessionTranscriptCacheRows: num(v.sessionTranscriptCache?.rows),
    activeProjectionEntries: num(v.activeProjection?.entries),
    activeProjectionVisible: num(v.activeProjection?.visible),
    activeProjectionHistory: num(v.activeProjection?.history),
    snapshotBlocks: num(v.activeProjection?.snapshotBlocks),
    snapshotPositions: num(v.activeProjection?.snapshotPositions),
    snapshotUnique: num(v.activeProjection?.snapshotUnique),
    identityIncludesActiveSession: typeof v.sessionTranscriptCache?.includesActiveSession === "boolean"
      ? v.sessionTranscriptCache.includesActiveSession
      : null,
    bytesStatus: typeof v.bytes?.status === "string" ? v.bytes.status : null,
  };
}

/**
 * Summarize bounded working-set samples: one entry per input window.
 * samples: [{atMs, value}] where value is the raw sampler return (or an
 * error marker {error}). Nulls are counted as nulls (peek-only fields),
 * never coerced to 0; first/last keep arrival order.
 */
export function summarizeWorkingSet(samples, { windowMs = 60_000, startMs = null } = {}) {
  const list = (samples ?? []).slice(-2048);
  const windows = new Map();
  const base = startMs ?? (list.length ? (list[0].atMs ?? 0) : 0);
  let errors = 0;
  for (const sample of list) {
    const atMs = typeof sample?.atMs === "number" ? sample.atMs : base;
    const index = windowMs > 0 ? Math.max(0, Math.floor((atMs - base) / windowMs)) : 0;
    if (!windows.has(index)) {
      windows.set(index, {
        index,
        startMs: base + index * windowMs,
        endMs: base + (index + 1) * windowMs,
        count: 0,
        errors: 0,
        nullCounts: {},
        identityLast: null,
        bytesStatusLast: null,
        scalars: {},
      });
    }
    const win = windows.get(index);
    win.count += 1;
    if (sample?.error || !sample?.value) { win.errors += 1; errors += 1; continue; }
    const scalars = workingSetScalars(sample.value);
    if (!scalars) { win.errors += 1; errors += 1; continue; }
    if (scalars.identityIncludesActiveSession !== null) win.identityLast = scalars.identityIncludesActiveSession;
    if (scalars.bytesStatus !== null) win.bytesStatusLast = scalars.bytesStatus;
    for (const key of WORKING_SET_KEYS) {
      const value = scalars[key];
      if (value === null || value === undefined) {
        win.nullCounts[key] = (win.nullCounts[key] ?? 0) + 1;
        continue;
      }
      const cur = win.scalars[key] ?? { count: 0, min: value, max: value, first: value, last: value };
      cur.count += 1;
      cur.min = Math.min(cur.min, value);
      cur.max = Math.max(cur.max, value);
      cur.last = value;
      win.scalars[key] = cur;
    }
  }
  return {
    schema: "renderer-working-set/v1",
    samples: list.length,
    errors,
    droppedSamples: Math.max(0, (samples ?? []).length - list.length),
    windows: [...windows.values()].sort((a, b) => a.index - b.index),
    exactMemory: "counts only per sampler field; alias cache rows are never summed as unique memory; bytes NOT MEASURED (tail8 UTF16 units/row count only, not a total byte estimator)",
  };
}
