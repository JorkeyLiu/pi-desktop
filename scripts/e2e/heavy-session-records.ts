/**
 * Heavy-session renderer: per-event record schema, bridge types, and the
 * small shared helpers (content hash, frame/sleep waits) used across the
 * neighboring harness modules. Extracted verbatim from
 * `heavy-session-renderer.tsx`; same fields, same semantics, no behavior
 * change. The entry point remains `heavy-session-renderer.tsx`.
 */
import type { HeavyConfig } from "./heavy-session-fixture";
import { createPendingIndex } from "./heavy-session-recorder-model.mjs";

export type Bridge = {
  onEvent: (cb: (payload: any) => void) => void;
  onControl: (cb: (payload: any) => void) => void;
  ack: (payload: any) => void;
};

declare global {
  var __HEAVY_CONFIG__: (HeavyConfig & { drainTimeoutMs: number }) | undefined;
  var heavyProducer: Bridge | undefined;
  var __workloadCounters: Record<string, { calls: number; rows: number; ms: number }> | undefined;
}

export type Rec = {
  seq: number;
  kind: string;
  token: string;
  rowId: string;
  // Supersession entity: for task-snapshot this is the chain root — every
  // card in a chain renders the same chain-sum figure, so a later observed
  // snapshot on ANY card of the chain proves replacement for earlier seqs
  // on sibling cards. Defaults to rowId (tail row for delta).
  entityId: string;
  expectText: string | null;
  // Additional fixture-known acceptable strings (e.g. a fresh Task card
  // renders its chain title, a snapshot-updated card its own description):
  // a match on ANY of them stamps DOM-visible.
  expectTextAny: string[];
  emittedWallMs: number;
  handlerWallMs: number;
  handlerPerfMs: number;
  handlerDurationMs: number;
  handlerEndWallMs: number | null;
  handlerEndPerfMs: number | null;
  storeWallMs: number | null;
  storePerfMs: number | null;
  domWallMs: number | null;
  domPerfMs: number | null;
  // Conservative supersession bound (assigned at finalize): a later observed
  // state for the same entity proves this seq's state was replaced in DOM no
  // later than that observation. Null when no such proof exists.
  supersededBySeq: number | null;
  supersededDomWallMs: number | null;
  // Eligibility source capture: registered snapshot generation/owner/
  // position bound to the POST-HANDLER completion snapshot (see capture
  // in bridge.onEvent / store subscriber below) — never the first
  // in-handler messages write, which may predate this event's data
  // landing. Null = pending/unknown (never exempt). storeWallMs above
  // keeps the legacy first-identity-change latency semantics unchanged.
  storeGeneration: number | null;
  storeOwner: object | null;
  storeSourcePos: number | null;
  handlerSucceeded: boolean;
  // First-post-publish UI visibility decision (rotation mode), stamped by
  // the useLayoutEffect commit observer exactly once; never revised.
  visibilityDecided: boolean;
  visibilityEvidence: Record<string, unknown> | null;
  // Terminal UI evidence (terminal kind only): stamped once when the
  // Surface useLayoutEffect witness proves a React commit consumed the
  // post-agent_end idle running state (terminal-ui-evidence/v1, validated
  // by the recorder model). Null = NOTMEASURED, never proxied by handler
  // receipt, drain settle, or final ack. terminalStoreWallMs is the
  // post-handler store observation of running=false (same renderer clock).
  terminalUiEvidence: Record<string, unknown> | null;
  terminalStoreWallMs: number | null;
};

/** Live DOM-pending index type (owned by heavy-session-recorder-model.mjs). */
export type PendingIndex = ReturnType<typeof createPendingIndex<Rec>>;

export function fnv1a(text: string): number {
  // Must match heavy-session-producer.cjs fnv1a over the concatenated tail.
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
