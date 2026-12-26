/**
 * Heavy-session event ingestion: post-handler eligibility capture, the
 * store-commit subscriber stamps, bridge heartbeats, and the
 * `bridge.onEvent` handler wrapping production `handleAgentEvent`.
 * Extracted verbatim from `heavy-session-renderer.tsx`; the mutable
 * ingestion counters live in one injected `IngestState` object shared
 * with finalize (same fields, same update order, no second state).
 */
import { useAppStore } from "../../apps/desktop/src/stores/app-store";
import { getSessionMessageSnapshot, peekSessionMessageSnapshot, type SessionMessageSnapshot } from "../../apps/desktop/src/lib/session-transcript-updates";
import type { Bridge, PendingIndex, Rec } from "./heavy-session-records";

export type IngestState = {
  lastHandledSeq: number;
  lastStoreStampedSeq: number;
  handledCount: number;
  terminalHandled: boolean;
  terminalRecRef: Rec | null;
  terminalPerfMs: number | null;
  streamStartPerfMs: number | null;
  unstampedCount: number;
};

export function createIngestState(): IngestState {
  return {
    lastHandledSeq: 0,
    lastStoreStampedSeq: 0,
    handledCount: 0,
    terminalHandled: false,
    terminalRecRef: null,
    terminalPerfMs: null,
    streamStartPerfMs: null,
    unstampedCount: 0,
  };
}

export function installEventIngestion(deps: {
  bridge: Bridge;
  pendingIndex: PendingIndex;
  records: Map<number, Rec>;
  receivedSeqs: number[];
  errors: string[];
  ingest: IngestState;
  fixtureSessionId: string;
}) {
  const { bridge, pendingIndex, records, receivedSeqs, errors, ingest } = deps;
  const STORE_SETTLE_EXEMPT = new Set(["turn-start", "turn-end", "terminal"]);
  let lastHeartbeatAt = 0;

  // Bind a record's eligibility source fields to a specific registered
  // snapshot (existing production owner/generation machinery). Called only
  // for (a) the current messages snapshot AFTER handleAgentEvent returned
  // successfully, or (b) a post-completion store write in the subscriber.
  function captureEligibilitySource(rec: Rec, snapshot: SessionMessageSnapshot) {
    rec.storeGeneration = snapshot.generation;
    rec.storeOwner = snapshot.owner;
    rec.storeSourcePos = snapshot.positions.get(rec.rowId) ?? null;
  }

  // Store-commit stamps: every seq handled up to a messages-identity change
  // became store-visible at that commit (frame batcher may coalesce several).
  useAppStore.subscribe((state, previous) => {
    if (state.messages === previous.messages) return;
    const wall = Date.now();
    const perf = performance.now();
    // Registered snapshot of THIS published array (existing production
    // owner/generation machinery): generation + positions for the event
    // capture below. peek first (registered arrays are the norm); get
    // builds+registers once for a plain array (fixture seed).
    const published = peekSessionMessageSnapshot(state.messages) ?? getSessionMessageSnapshot(state.messages);
    for (let seq = ingest.lastStoreStampedSeq + 1; seq <= ingest.lastHandledSeq; seq += 1) {
      const rec = records.get(seq);
      if (rec && rec.storeWallMs === null) {
        rec.storeWallMs = wall;
        rec.storePerfMs = perf;
        if (!STORE_SETTLE_EXEMPT.has(rec.kind)) ingest.unstampedCount -= 1;
      }
      // Eligibility generation capture is NOT bound to this first identity
      // change: if this seq's handler is still running, this write may be
      // an early metadata set before the event's own data lands (capture
      // then would bind the previous generation). Only seqs whose handler
      // already succeeded get captured here — this write is then the
      // post-completion write proving their (possibly frame-batched) data
      // landed. Synchronous handlers capture in bridge.onEvent instead.
      if (rec && rec.handlerSucceeded && rec.storeGeneration === null && published) {
        captureEligibilitySource(rec, published);
      }
    }
    if (ingest.lastHandledSeq > ingest.lastStoreStampedSeq) ingest.lastStoreStampedSeq = ingest.lastHandledSeq;
  });

  function heartbeat(force = false) {
    const now = performance.now();
    if (!force && now - lastHeartbeatAt < 500) return;
    lastHeartbeatAt = now;
    bridge!.ack({
      type: "heartbeat",
      handledSeq: ingest.lastHandledSeq,
      receivedCount: receivedSeqs.length,
      terminalHandled: ingest.terminalHandled,
      wallMs: Date.now(),
      perfMs: now,
    });
  }

  bridge.onEvent((payload: any) => {
    const handlerWallMs = Date.now();
    const handlerPerfMs = performance.now();
    if (ingest.streamStartPerfMs === null) ingest.streamStartPerfMs = handlerPerfMs;
    const rec: Rec = {
      seq: payload.seq,
      kind: payload.kind,
      token: payload.token,
      rowId: payload.rowId,
      entityId: payload.entityId ?? payload.rowId,
      expectText: payload.expectText ?? null,
      expectTextAny: Array.isArray(payload.expectTextAny) ? payload.expectTextAny : [],
      emittedWallMs: payload.emittedWallMs,
      handlerWallMs,
      handlerPerfMs,
      handlerDurationMs: 0,
      handlerEndWallMs: null,
      handlerEndPerfMs: null,
      storeWallMs: null,
      storePerfMs: null,
      domWallMs: null,
      domPerfMs: null,
      supersededBySeq: null,
      supersededDomWallMs: null,
      storeGeneration: null,
      storeOwner: null,
      storeSourcePos: null,
      handlerSucceeded: false,
      visibilityDecided: false,
      visibilityEvidence: null,
      terminalUiEvidence: null,
      terminalStoreWallMs: null,
    };
    records.set(rec.seq, rec);
    receivedSeqs.push(rec.seq);
    if (!STORE_SETTLE_EXEMPT.has(rec.kind)) ingest.unstampedCount += 1;
    if (rec.expectText !== null) pendingIndex.add(rec);
    // Transport order guard: seqs must arrive in production order.
    const expectedSeq = ingest.lastHandledSeq + 1;
    if (payload.seq !== expectedSeq) {
      errors.push(`out-of-order seq: got ${payload.seq}, expected ${expectedSeq}`);
    }
    ingest.lastHandledSeq = payload.seq;
    const messagesBeforeHandler = useAppStore.getState().messages;
    try {
      const envelope = { ...payload.envelope, ts: payload.emittedWallMs };
      useAppStore.getState().handleAgentEvent(envelope);
      rec.handlerSucceeded = true;
    } catch (error) {
      errors.push(`handler seq ${payload.seq}: ${String((error as any)?.stack ?? error)}`);
    }
    // Post-handler eligibility capture: only on success, and only when the
    // handler synchronously landed a messages write — bind to the CURRENT
    // snapshot after return (all in-handler writes incl. any early
    // metadata set are already superseded by the event's data write). If
    // messages identity is unchanged the event's data is frame-batched and
    // has not landed yet: leave the capture null; the store subscriber
    // binds it at the post-completion write that proves landing. Handler
    // exceptions never capture (conservative unknown).
    if (rec.handlerSucceeded) {
      const messagesAfterHandler = useAppStore.getState().messages;
      if (messagesAfterHandler !== messagesBeforeHandler) {
        captureEligibilitySource(
          rec,
          peekSessionMessageSnapshot(messagesAfterHandler) ?? getSessionMessageSnapshot(messagesAfterHandler),
        );
      }
    }
    rec.handlerEndWallMs = Date.now();
    rec.handlerEndPerfMs = performance.now();
    rec.handlerDurationMs = rec.handlerEndPerfMs - handlerPerfMs;
    ingest.handledCount += 1;
    if (payload.kind === "terminal") {
      ingest.terminalHandled = true;
      ingest.terminalPerfMs = performance.now();
      ingest.terminalRecRef = rec;
      // Store phase (post-handler observation): the production handler has
      // returned; record when the store's running state for this session
      // is observably false. Same renderer wall clock as the commit
      // witness. If still true here, the stamp stays null (NOTMEASURED
      // unless a later idle commit plus this phase both prove it — the
      // witness requires the store phase first, so no evidence then).
      if (rec.handlerSucceeded && useAppStore.getState().runningSessions[deps.fixtureSessionId] !== true) {
        rec.terminalStoreWallMs = Date.now();
      }
    }
    if (ingest.handledCount % 25 === 0) heartbeat();
  });
  return { heartbeat };
}
