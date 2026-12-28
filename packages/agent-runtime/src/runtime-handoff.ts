/**
 * Runtime-owned automatic handoff: the one lifecycle both the main session
 * and delegates share (see `runtime.ts` main-session wiring and the delegate
 * boundary in `subagent.ts`).
 *
 * The lifecycle is identical at every boundary:
 *
 * 1. Decide with the shared trigger arithmetic (`decideSubagentHandoff`
 *    over the shared protocol counters in `self-handoff-protocol.ts`).
 *    Owners differ only in how they build `settings`/`snapshot` -- the main
 *    session resolves its percent/token threshold to a context-tokens
 *    snapshot, delegates pass their configured kind (context-tokens,
 *    tool-calls, or runtime) -- never in the decision itself.
 * 2. When the decision is `request`, send ONE isolated, no-tool summary
 *    request on the owner's current model through the existing compaction
 *    transport (`generateHandoffSummaryWithUsage` on a
 *    `withCompactionRequestHeaders`-wrapped `Models` collection, so session
 *    headers, `disableContinuation`, and exactly-once usage accounting ride
 *    the existing seams). No tools are offered, so the request cannot call
 *    anything and its reply is prose only.
 * 3. Validate the raw reply before anything may install: provider errors,
 *    aborts, empty/whitespace text, output-limited (`length`) replies, and
 *    oversized text are all failed raw attempts. Retries WITHIN the
 *    boundary are gated by the failure kind, on the existing runtime
 *    classification the transport carries (`classifyAgentError` verdict,
 *    ADR 0282's classifier family -- never a second hand-rolled pattern):
 *    deterministic provider failures (auth, quota/billing, malformed
 *    request, model-not-configured) are never retried -- the boundary
 *    fails on the first send; transient ones (5xx, 408, 429 rate limits,
 *    network/stream/timeout) retry behind a bounded, cancellable backoff
 *    (`retryDelayMs`, default doubling 1s/2s capped at 8s, abortable via
 *    the boundary signal) -- and there is exactly ONE retry loop here, so
 *    no pi-ai policy underneath can stack a second one. Invalid output
 *    (empty/thinking-only/output-limited/oversized) is a reply the model
 *    actually produced, so it retries immediately under the same bounded
 *    not provider sends. A valid reply after bad raws does NOT by itself
 *    reset the streak -- only a completed install does (step 4): a valid
 *    summary whose install then fails is a failed boundary and is
 *    charged like any other, so repeated install failures across
 *    changed boundaries accumulate against the same finite budget.
 *    Cancel/stale (including cancel during a backoff sleep) charges
 *    nothing, resets nothing, and rolls back this attempt's own
 *    `unanswered` charge (see the charge site in `runAttempt`).
 * 4. Install through the owner's callback, which owns ordering: BOTH
 *    owners install durable-first (user-approved contract: the original
 *    context is not replaced until the summary is validly saved) -- main
 *    through its checkpoint transaction, delegates by persisting the
 *    ADR 0333 record before the synchronous in-memory replacement. A
 *    pre-commit failure (cancel, stale identity, write rejection or
 *    boundary refusal) therefore retains the original context and claims
 *    no generation; a write that succeeded is the commit point, after
 *    which a late cancel/stale signal never fake-rolls-back. The protocol
 *    completes (`completeSelfHandoffInstall`) only when the callback
 *    reports an install.
 *
 * Freshness and safety guards, all owned here so neither owner re-implements
 * them:
 * - No request is sent when the measured occupancy is already at or over
 *   the hard limit, and none when the context to summarize exceeds the
 *   summary input limit for the current model window. The occupancy for
 *   the hard-limit guard is `snapshot.contextTokens`, else the owner's
 *   guard-only `measuredContextTokens`, else fail-closed (nothing sent):
 *   owners on non-occupancy triggers (delegate tool-calls/runtime)
 *   snapshots carry no `contextTokens`, and the summary-request estimate
 *   must never stand in for full live occupancy there. Both outcomes are safe fail/retain: the run
 *   continues on the context it has, and the existing hard-limit gate
 *   remains the only stop.
 * - Cancellation: the owner's boundary `signal` and the runner's dispose
 *   signal combine into the request signal. An abort mid-request is an
 *   aborted outcome, never a charged failure, and installs nothing.
 * - Stale identity: the owner passes an `isCurrent` probe (launch/model/
 *   settings identity). It is re-checked after every await UNTIL the commit
 *   point; a stale attempt before commit discards its summary and installs
 *   nothing. The in-flight provider request may still finish and report its
 *   usage once -- it was a real request -- but it can never install. Once
 *   the install callback has returned installed, the outcome is truthfully
 *   `installed` even if identity/cancel/dispose raced the held callback:
 *   committed durable work is never reported as uninstalled.
 * - Reentry: one attempt per runner at a time. A concurrent call returns
 *   `busy` immediately instead of queueing a second summary request.
 * - Identical-boundary fingerprint: after a failed attempt, a later
 *   boundary whose measured fingerprint is unchanged waits instead of
 *   re-sending. New content (different fingerprint) re-evaluates.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { Api, Model, Models } from "@earendil-works/pi-ai";
import {
  generateHandoffSummaryWithUsage,
  prepareHandoffSummaryRequest,
  type HandoffDelegationSnapshot,
} from "./pi-runtime-compaction-summary.js";
import type { RuntimeThinkingLevel } from "./pi-runtime-types.js";
import { estimateTokens } from "./pi-runtime-estimates.js";
import { delayWithAbort } from "./provider-retry.js";
import { isRetryableAssistantError } from "@earendil-works/pi-ai";
import {
  clearSelfHandoffRequest,
  completeSelfHandoffInstall,
  nextSelfHandoffGeneration,
  recordInvalidSelfHandoffSubmission,
  recordSelfHandoffRequest,
  type SelfHandoffNoProgressOutcome,
} from "./self-handoff-protocol.js";
import {
  decideSubagentHandoff,
  normalizeHandoffPayload,
  type SubagentHandoffDecision,
  type SubagentHandoffPayload,
  type SubagentHandoffSnapshot,
  type SubagentHandoffState,
  type SubagentHandoffWaitReason,
} from "./subagent-handoff.js";
import type {
  DelegationHandoffActivityTiming,
  HandoffActivityDisposition,
  HandoffActivityOwner,
  HandoffActivityStatus,
  ResolvedSubagentSelfHandoffSettings,
} from "@pi-desktop/shared";
import { randomUUID } from "node:crypto";

/** Raw summary sends one boundary may make before the attempt fails. */
export const RUNTIME_HANDOFF_MAX_RAW_ATTEMPTS = 3;

/**
 * Default wait before a transient-failure retry: the existing setup-retry
 * rhythm shared with the provider retry path (1s, 2s, then capped at 8s;
 * `PROVIDER_SETUP_RETRY_INITIAL_DELAY_MS` /
 * `PROVIDER_SETUP_MAX_RETRY_DELAY_MS` in `provider-retry.ts`). The attempt
 * argument is the 1-based retry number. Deterministic failures never wait
 * (they never retry); invalid output never waits (it is not a provider
 * outage). Owners/tests may inject `retryDelayMs` on the attempt input.
 */
export const RUNTIME_HANDOFF_RETRY_BASE_DELAY_MS = 1_000;
export const RUNTIME_HANDOFF_RETRY_MAX_DELAY_MS = 8_000;

export function runtimeHandoffRetryDelayMs(retryAttempt: number): number {
  const safeAttempt = Math.max(1, Math.floor(retryAttempt));
  const base = RUNTIME_HANDOFF_RETRY_BASE_DELAY_MS * 2 ** (safeAttempt - 1);
  return Math.min(RUNTIME_HANDOFF_RETRY_MAX_DELAY_MS, base);
}

export type RuntimeHandoffWaitReason =
  | SubagentHandoffWaitReason
  | "reentry"
  | "identical-boundary"
  | "stale-identity"
  | "over-hard-limit"
  | "summary-input-too-large"
  | "disposed";

export type RuntimeHandoffOutcome =
  | { kind: "installed"; payload: SubagentHandoffPayload; generation: number }
  | { kind: "wait"; reason: RuntimeHandoffWaitReason }
  | { kind: "aborted"; reason: "cancelled" | "stale-identity" | "disposed" }
  | {
      kind: "failed";
      reason:
        | "summary-failed"
        | "invalid-output"
        | "install-failed"
        | "summary-input-too-large";
      error: string;
    };

/**
 * The frozen trigger evidence one operation actually ran under: the
 * resolved token threshold (token triggers only; a percent trigger
 * arrives already resolved), the occupancy estimate the decision and
 * hard-limit guard used, and the snapshot's raw latest-measured anchor
 * when present. Each field is independently omittable and already
 * sanitised to the shared snapshot floors; owners persist it verbatim
 * into the durable timing record (`DelegationHandoffActivityTiming`).
 */
export type RuntimeHandoffTriggerEvidence = Pick<
  DelegationHandoffActivityTiming,
  "thresholdTokens" | "estimatedContextTokens" | "latestMeasuredContextTokens"
>;

export type RuntimeHandoffInstallContext = {
  /**
   * Real generation timing of the send that produced this payload, for
   * owners that persist lightweight checkpoint metadata. Epoch ms.
   */
  startedAt: number;
  /** Sends actually made (1-based last send number). */
  attempts: number;
  /** The raw-attempt budget this boundary ran under. */
  maxAttempts: number;
  payload: SubagentHandoffPayload;
  generation: number;
  /** Occupancy measured at the decision boundary, when measurable. */
  contextTokens?: number;
  /**
   * Trigger evidence frozen once before the first send and identical
   * across every retry of this operation (see
   * `RuntimeHandoffTriggerEvidence`). Absent when no field measured.
   */
  triggerEvidence?: RuntimeHandoffTriggerEvidence;
};

/**
 * What an install callback reports. `true` / `{ installed: true }` is the
 * commit point. `false` (or a throw) is a refused install: a genuine
 * pre-commit failure the runner charges once. The explicit
 * `{ installed: false, reason }` variant is reserved for an owner that
 * refused the install because THIS attempt was cancelled, went stale, or
 * was disposed before its commit point (the main checkpoint transaction
 * already types that outcome; a delegate's freshness gate is the other
 * source): the runner settles it as that aborted outcome -- the attempt's
 * own request charge rolled back, no failure budget charged, no streak
 * reset, exactly like a cancel/stale observed before the callback. It is
 * never inferred from a signal state: a genuine persistence failure
 * during an abort still reports plain `false` and stays charged.
 */
export type RuntimeHandoffInstallResult =
  | boolean
  | { installed: true; occupancyAfterInstall?: number }
  | { installed: false; reason: "cancelled" | "stale-identity" | "disposed" };

export type RuntimeHandoffAttemptInput = {
  /** Resolved trigger the decision runs on (owner-shaped, see header). */
  settings: ResolvedSubagentSelfHandoffSettings;
  state: SubagentHandoffState;
  snapshot: SubagentHandoffSnapshot;
  /** Messages the summary request serializes, in context order. */
  messages: readonly AgentMessage[];
  /**
   * Optional factual delegation snapshot for this boundary. Embedded in the
   * isolated handoff request as explicitly untrusted data only -- input to
   * that one request, never concatenated onto its reply and never persisted
   * as recovery/storage. Absent or empty adds nothing to the request.
   */
  delegationSnapshot?: HandoffDelegationSnapshot;
  /** Current model collection, already header-wrapped by the owner. */
  models: Models;
  model: Model<Api>;
  thinkingLevel?: RuntimeThinkingLevel;
  /** Output reserve for the summary request (owner budget headroom). */
  reserveTokens: number;
  /**
   * Guard-only full occupancy of the context the next request would
   * carry, for owners whose trigger snapshot legitimately omits
   * `contextTokens` (delegate tool-calls/runtime triggers). The helper
   * uses it ONLY for the over-hard-limit send guard -- never for the
   * trigger decision, the summary-input limit, or fingerprinting -- and
   * prefers `snapshot.contextTokens` when the snapshot carries one.
   * When neither source measures the full occupancy the guard fails
   * closed (wait/over-hard-limit, nothing sent): the summary-request
   * estimate is never a substitute for full live occupancy.
   * Owners supply their existing full-measure seam (e.g. the delegate's
   * `measureRequestTokens()`); omit only when the snapshot carries
   * `contextTokens` (the main session).
   */
  measuredContextTokens?: number;
  /** Hard safety boundary for the current model window. */
  hardLimit: number;
  /** Largest summary prompt the current model window can carry. */
  summaryInputLimit: number;
  /** Boundary/loop signal; combined with the runner dispose signal. */
  signal?: AbortSignal;
  /**
   * Freshness probe re-checked after every await. Return false when the
   * launch, model binding, or settings identity this attempt was decided
   * under is no longer the owner's current identity.
   */
  isCurrent?: () => boolean;
  /**
   * Boundary fingerprint for the identical-boundary suppression. Defaults
   * to message count + measured occupancy + trigger kind/value.
   */
  fingerprint?: string;
  /**
   * Wait before retrying after a TRANSIENT provider failure, in
   * milliseconds for the given 1-based retry number. Must return a finite
   * non-negative number; the wait itself is cancellable through the
   * boundary signal. Defaults to `runtimeHandoffRetryDelayMs` (1s, 2s,
   * capped 8s). Deterministic failures and invalid output never consult
   * it. Tests inject `() => 0` (or a gated delay) instead of sleeping.
   */
  retryDelayMs?: (retryAttempt: number) => number;
  /**
   * Which session owns this attempt, stamped onto every activity frame.
   * Owners that emit frames pass it; the runner defaults to `main`.
   */
  owner?: HandoffActivityOwner;
  /**
   * Live activity sink: called synchronously with a bounded status when a
   * summary send really starts (`generating`), when a retry send really
   * starts (`retrying`), and exactly once when the operation settles
   * (terminal phase). Never called for a wait/aborted-before-send
   * boundary, and never with `cancelled` after the install commit point.
   * A throwing sink must not fail the handoff.
   */
  onActivity?: (status: HandoffActivityStatus) => void;
  /** Clock seam for tests; defaults to `Date.now`. */
  now?: () => number;
  /**
   * Install the validated summary. Owns ordering and durability: return
   * false (or throw) when nothing was installed. May report the occupancy
   * of the installed context for the no-progress outcome.
   */
  install: (
    context: RuntimeHandoffInstallContext,
  ) => Promise<RuntimeHandoffInstallResult>;
};

export type RuntimeHandoffRunner = {
  attemptHandoff: (
    input: RuntimeHandoffAttemptInput,
  ) => Promise<RuntimeHandoffOutcome>;
  /**
   * Abort the in-flight attempt only (user cancel of the turn). The runner
   * stays usable for later boundaries; `dispose` is the permanent stop.
   */
  cancel: () => void;
  /** Abort any in-flight attempt and refuse later ones. Owner calls on dispose. */
  dispose: () => void;
  readonly busy: boolean;
  readonly disposed: boolean;
};

/**
 * Validate one raw summary reply. Returns the payload the install may use,
 * or null when the reply must not install: empty/whitespace, output-limited
 * truncation, or text no provider obeying `maxOutputTokens` could have
 * produced (defense against collections that ignore the cap). Bounds are
 * deliberately generous -- `stopReason: "length"` is the truncation guard;
 * this only rejects pathological replies.
 */
export function validateHandoffSummaryText(input: {
  text: string;
  stopReason: string;
  maxOutputTokens: number;
  model: Model<Api>;
}): SubagentHandoffPayload | null {
  if (input.stopReason === "length") return null;
  const normalized = normalizeHandoffPayload({ handoff: input.text });
  if (!normalized.ok) return null;
  const estimated = estimateTokens(
    {
      role: "assistant",
      content: [{ type: "text", text: normalized.payload.text }],
      timestamp: 0,
    } as AgentMessage,
    input.model,
  );
  if (estimated > input.maxOutputTokens * 2 + 1024) return null;
  return normalized.payload;
}

function errorText(error: unknown): string {
  return error instanceof Error && error.message ? error.message : String(error);
}

export function createRuntimeHandoffRunner(): RuntimeHandoffRunner {
  const disposeController = new AbortController();
  let attemptController: AbortController | undefined;
  let busy = false;
  let lastFailureFingerprint: string | undefined;

  async function attemptHandoff(
    input: RuntimeHandoffAttemptInput,
  ): Promise<RuntimeHandoffOutcome> {
    if (disposeController.signal.aborted) {
      return { kind: "aborted", reason: "disposed" };
    }
    if (busy) return { kind: "wait", reason: "reentry" };
    busy = true;
    attemptController = new AbortController();
    try {
      return await runAttempt(input);
    } finally {
      busy = false;
      attemptController = undefined;
    }
  }

  async function runAttempt(
    input: RuntimeHandoffAttemptInput,
  ): Promise<RuntimeHandoffOutcome> {
    const { settings, state, snapshot } = input;
    const decision: SubagentHandoffDecision = decideSubagentHandoff({
      settings,
      state,
      snapshot,
    });
    if (decision.action !== "request") {
      // No outstanding model answer exists in the runtime-owned lifecycle,
      // so a wait never preserves a parked ask: the boundary simply moves
      // on. Budgets stay charged exactly as the protocol dictates.
      clearSelfHandoffRequest(state);
      return { kind: "wait", reason: decision.reason };
    }

    // Hard-limit guard only (see `measuredContextTokens`): snapshot
    // occupancy wins, then the owner's guard-only full measure; unknown
    // fails closed. The summary-request estimate below is NEVER the guard
    // metric -- it remains the summary-input-limit input and the legacy
    // fingerprint fallback, unchanged.
    const guardTokens = snapshot.contextTokens ?? input.measuredContextTokens;
    if (
      guardTokens === undefined ||
      !Number.isFinite(guardTokens) ||
      guardTokens >= input.hardLimit
    ) {
      clearSelfHandoffRequest(state);
      return { kind: "wait", reason: "over-hard-limit" };
    }
    // ONE prepared complete request per boundary: the estimate and every
    // send (including retries) use this same frozen context, so they cannot
    // diverge. It carries the handoff system prompt, prompt template, image
    // blocks, optional delegation snapshot facts, and complete tool text.
    const preparedRequest = prepareHandoffSummaryRequest(input.messages, input.delegationSnapshot);
    const summaryTokens = preparedRequest.estimatedTokens;
    const fingerprintTokens = snapshot.contextTokens ?? summaryTokens;
    // Frozen trigger evidence for the activity frames and the durable
    // install record: the resolved token threshold, the occupancy the
    // decision/guard actually used
    // (`guardTokens`), and the snapshot's raw latest-measured anchor when
    // present. Snapshot/settings are object references an owner could
    // mutate mid-loop, so the sanitised numbers are captured ONCE here,
    // before the first send, and spread into every operating and terminal
    // frame of this operation. Each field is independently omittable:
    // threshold only for a context-tokens trigger, anchor only when the
    // snapshot carries one; invalid values are omitted, never emitted.
    // Round first (existing semantics for fractional owner values), then
    // emit only when the ROUNDED value is a safe integer at/above its
    // floor — the exact contract `isValidHandoffTriggerSnapshot` in
    // shared enforces. Unsafe (> MAX_SAFE_INTEGER), non-finite, or
    // below-floor results are omitted per-field, never emitted as
    // contract-invalid frames. (-0 normalizes to 0.)
    const frozenTokenEvidence = (
      value: number | undefined,
      minimum: number,
    ): number | undefined => {
      if (value === undefined) return undefined;
      const rounded = Math.round(value);
      return Number.isSafeInteger(rounded) && rounded >= minimum
        ? rounded === 0
          ? 0
          : rounded
        : undefined;
    };
    const frozenThresholdTokens =
      settings.kind === "context-tokens"
        ? frozenTokenEvidence(settings.value, 1)
        : undefined;
    const frozenEstimatedContextTokens = frozenTokenEvidence(guardTokens, 0);
    const frozenLatestMeasuredContextTokens = frozenTokenEvidence(
      snapshot.latestMeasuredContextTokens,
      1,
    );
    const triggerEvidence: RuntimeHandoffTriggerEvidence = {
      ...(frozenThresholdTokens !== undefined
        ? { thresholdTokens: frozenThresholdTokens }
        : {}),
      ...(frozenEstimatedContextTokens !== undefined
        ? { estimatedContextTokens: frozenEstimatedContextTokens }
        : {}),
      ...(frozenLatestMeasuredContextTokens !== undefined
        ? { latestMeasuredContextTokens: frozenLatestMeasuredContextTokens }
        : {}),
    };
    // The same frozen evidence rides every operating and terminal frame
    // for BOTH owners (main and delegate live frames share one wire)
    // and the durable install record below, so live, history, and the
    // persisted timing record never disagree about the send that ran.
    // Fields are present only when an actual source measured them.

    const fingerprint = fingerprintOf(input, fingerprintTokens);
    if (lastFailureFingerprint !== undefined && lastFailureFingerprint === fingerprint) {
      clearSelfHandoffRequest(state);
      return { kind: "wait", reason: "identical-boundary" };
    }
    if (summaryTokens > input.summaryInputLimit) {
      return failAttempt(input, "summary-input-too-large", fingerprint);
    }

    if (input.isCurrent && !input.isCurrent()) {
      return { kind: "aborted", reason: "stale-identity" };
    }

    // This attempt's own request charge, captured BEFORE it lands.
    // A cancel/stale discard below must roll back exactly this
    // attempt's `unanswered` increment (the charge is the only state
    // this attempt has touched at discard time) so a discarded
    // attempt consumes no unanswered budget: legitimately changed
    // boundaries (steer/queued work landing mid-request folds into
    // the owner's isCurrent) otherwise lock the segment at the
    // unanswered bound after a few discards, with no failure ever
    // recorded. Rollback is surgical, not a reset: it restores the
    // counter to its pre-charge value but never below it, clears
    // this attempt's outstanding-request flags, and leaves
    // `failures`/`noProgress`/`handoffs` exactly as they were -- a
    // genuinely invalid/failed boundary never reaches a discard
    // path (it charges via recordInvalidSelfHandoffSubmission), and
    // only a completed install resets the failure streak. The
    // protocol's global transitions stay untouched for the legacy
    // tool-driven handoff owners; this runner-local rollback owns
    // only its own charge.
    const unansweredBeforeCharge = state.unanswered;
    const discardChargedRequest = (): void => {
      if (state.unanswered > unansweredBeforeCharge) {
        state.unanswered = unansweredBeforeCharge;
      }
      clearSelfHandoffRequest(state);
    };
    recordSelfHandoffRequest(state, snapshot.toolCalls);
    const disposals = [disposeController.signal];
    if (attemptController) disposals.push(attemptController.signal);
    const signal = input.signal
      ? AbortSignal.any([input.signal, ...disposals])
      : disposals.length === 1
        ? disposals[0]!
        : AbortSignal.any(disposals);

    // Live activity for this boundary (see `HandoffActivityStatus` in
    // shared): minted only once every pre-send guard above has passed, so
    // a wait/stale-before-send boundary emits nothing. `operationId` is
    // stable across this boundary's retries and its one terminal frame;
    // `startedAt` is stamped by the first real send below. A throwing sink
    // must never fail the handoff, so every emit swallows sink errors.
    const nowFn = input.now ?? Date.now;
    const operationId = randomUUID();
    const activityGeneration = nextSelfHandoffGeneration(state);
    const activityOwner = input.owner ?? "main";
    let activityStartedAt = 0;
    let sendsMade = 0;
    let terminalEmitted = false;
    const emitActivity = (status: HandoffActivityStatus): void => {
      if (!input.onActivity) return;
      try {
        input.onActivity(status);
      } catch {
        // Observability must never break generation/install.
      }
    };
    const emitOperating = (phase: "generating" | "retrying", attempt: number): void => {
      emitActivity({
        operationId,
        owner: activityOwner,
        phase,
        generation: activityGeneration,
        attempt,
        maxAttempts: RUNTIME_HANDOFF_MAX_RAW_ATTEMPTS,
        startedAt: activityStartedAt,
        continued: false,
        ...triggerEvidence,
      });
    };
    const emitTerminal = (
      phase: "completed" | "cancelled" | "failed",
      disposition: HandoffActivityDisposition,
      attempt: number,
      extra: { continued: boolean; errorCode?: string },
    ): void => {
      if (terminalEmitted || sendsMade === 0) return;
      terminalEmitted = true;
      emitActivity({
        operationId,
        owner: activityOwner,
        phase,
        generation: activityGeneration,
        attempt,
        maxAttempts: RUNTIME_HANDOFF_MAX_RAW_ATTEMPTS,
        startedAt: activityStartedAt,
        continued: extra.continued,
        disposition,
        endedAt: nowFn(),
        ...(extra.errorCode !== undefined ? { errorCode: extra.errorCode } : {}),
        ...triggerEvidence,
      });
    };
    // Settlement for an abort-discard exit after at least one send. The
    // pre-send loop-top abort emits nothing (no frame was ever opened).
    // A dispose dominates; a user stop that also tripped the owner's
    // freshness probe is truthfully `cancelled`, not `stale`.
    const emitCancelledTerminal = (stale: boolean): void => {
      if (disposeController.signal.aborted) {
        emitTerminal("cancelled", "disposed", sendsMade, { continued: false });
      } else if (signal.aborted) {
        emitTerminal("cancelled", "cancelled", sendsMade, { continued: false });
      } else if (stale) {
        emitTerminal("cancelled", "stale", sendsMade, { continued: false });
      } else {
        emitTerminal("cancelled", "cancelled", sendsMade, { continued: false });
      }
    };
    const abortedOutcome = (): RuntimeHandoffOutcome => {
      const outcome = abortOutcome(input, discardChargedRequest);
      emitCancelledTerminal(false);
      return outcome;
    };
    const staleOutcome = (): RuntimeHandoffOutcome => {
      discardChargedRequest();
      emitCancelledTerminal(true);
      return { kind: "aborted", reason: "stale-identity" };
    };

    let payload: SubagentHandoffPayload | undefined;
    let lastError = "Handoff summarization failed";
    let lastReason: "summary-failed" | "invalid-output" = "summary-failed";
    // The ONE retry loop for this boundary (no pi-ai policy underneath --
    // see `generateHandoffSummaryWithUsage`). What may send again, and
    // after what wait, is decided per failure kind from the classification
    // the transport carries; the failure budget is NOT charged here, only
    // once below when the boundary as a whole has failed.
    for (let attempt = 0; attempt < RUNTIME_HANDOFF_MAX_RAW_ATTEMPTS; attempt++) {
      if (signal.aborted) return abortedOutcome();
      sendsMade = attempt + 1;
      if (attempt === 0) activityStartedAt = nowFn();
      emitOperating(attempt === 0 ? "generating" : "retrying", sendsMade);
      const result = await generateHandoffSummaryWithUsage(
        [...input.messages],
        input.models,
        input.model,
        input.reserveTokens,
        input.thinkingLevel,
        signal,
        { preparedRequest },
      );
      if (input.isCurrent && !input.isCurrent()) return staleOutcome();
      if (signal.aborted) return abortedOutcome();
      if (!result.ok) {
        if (result.error.code === "aborted") return abortedOutcome();
        lastError = result.error.message;
        lastReason = "summary-failed";
        // Invalid OUTPUT from the transport itself (empty/thinking-only
        // text never reaches validation): same immediate bounded retry as
        // a validated-out reply below, under the invalid-output reason.
        if (result.error.code === "invalid_output") {
          lastReason = "invalid-output";
          continue;
        }
        // Deterministic provider failure (auth/quota/malformed/model):
        // re-sending the identical request reproduces it, so the boundary
        // fails on this send -- still charged exactly once, below. Two
        // existing verdicts agree here: the runtime classifier's
        // `retriable` flag, and pi-ai's summary classifier (ADR 0282's
        // policy class), whose quota/billing pattern is the one place it
        // is stricter than the runtime status table (a 429 quota body is
        // retriable by status, deterministic by account state).
        if (
          result.error.retriable === false ||
          isDeterministicQuotaFailure(lastError)
        ) {
          break;
        }
        // Transient provider failure: bounded, cancellable backoff before
        // the next send (never after the last one). An abort during the
        // sleep is a cancelled boundary -- uncharged, nothing sent again.
        if (attempt + 1 < RUNTIME_HANDOFF_MAX_RAW_ATTEMPTS) {
          const waitMs = retryWaitMs(input, attempt + 1);
          if (waitMs > 0) {
            try {
              await delayWithAbort(waitMs, signal);
            } catch {
              return abortedOutcome();
            }
            if (input.isCurrent && !input.isCurrent()) return staleOutcome();
            if (signal.aborted) return abortedOutcome();
          }
        }
        continue;
      }
      const validated = validateHandoffSummaryText({
        text: result.value.text,
        stopReason: result.value.stopReason,
        maxOutputTokens: result.value.maxOutputTokens,
        model: input.model,
      });
      if (!validated) {
        lastError = "Handoff summarization produced no usable handoff text";
        lastReason = "invalid-output";
        // Bad reply text (empty/thinking-only/output-limited/oversized):
        // the model produced a reply, so the next raw attempt within the
        // same bounded budget may produce a usable one. No provider
        // backoff -- this is output quality, not a provider outage.
        continue;
      }
      payload = validated;
      break;
    }
    if (!payload) {
      // Boundary exhausted its raw attempts: charge the consecutive-
      // failure budget exactly once for this logical boundary. (An
      // abort/stale return above never reaches here and charges nothing;
      // a later completed install resets the streak at the commit point.)
      recordInvalidSelfHandoffSubmission(state, "revoke-request");
      lastFailureFingerprint = fingerprint;
      emitTerminal("failed", "failed", sendsMade, {
        continued: false,
        errorCode: lastReason,
      });
      return { kind: "failed", reason: lastReason, error: lastError };
    }
    if (input.isCurrent && !input.isCurrent()) return staleOutcome();
    if (signal.aborted) return abortedOutcome();

    // A valid summary is not an accepted submission yet: the install
    // below is the acceptance. Resetting the failure streak (and
    // clearing the outstanding request) here would erase prior
    // failures before the install is known to have happened, so a
    // failing install could only ever re-charge to 1 -- the finite
    // budget would never spend and every changed boundary would
    // regenerate a summary forever. Instead the streak is left
    // untouched until the commit point: `completeSelfHandoffInstall`
    // resets it on a true install, and an install that returns false
    // or throws charges exactly one failure below, accumulating
    // across changed boundaries (the identical-boundary fingerprint
    // above still suppresses an unchanged repeat). The payload is
    // local to this attempt either way -- a failed install discards
    // it, so a changed boundary can never install a stale summary.
    const generation = nextSelfHandoffGeneration(state);
    let installResult: RuntimeHandoffInstallResult;
    try {
      installResult = await input.install({
        startedAt: activityStartedAt,
        attempts: sendsMade,
        maxAttempts: RUNTIME_HANDOFF_MAX_RAW_ATTEMPTS,
        payload,
        generation,
        ...(snapshot.contextTokens !== undefined
          ? { contextTokens: snapshot.contextTokens }
          : {}),
        ...(Object.keys(triggerEvidence).length > 0 ? { triggerEvidence } : {}),
      });
    } catch (error) {
      recordInvalidSelfHandoffSubmission(state, "revoke-request");
      lastFailureFingerprint = fingerprint;
      emitTerminal("failed", "failed", sendsMade, {
        continued: false,
        errorCode: "install-failed",
      });
      return { kind: "failed", reason: "install-failed", error: errorText(error) };
    }
    const installed =
      installResult === true ||
      (typeof installResult === "object" && installResult !== null && installResult.installed === true);
    if (
      !installed &&
      typeof installResult === "object" &&
      installResult !== null &&
      installResult.installed === false
    ) {
      // The owner explicitly refused this install because the attempt was
      // cancelled, went stale, or was disposed BEFORE its commit point
      // (for main, the checkpoint transaction's own typed cancelled
      // outcome arriving through the runtime adapter; for a delegate, its
      // pre-write freshness gate). That is an aborted boundary, not a
      // failed install: discard this attempt's own request charge, emit
      // the one cancelled terminal, and charge/reset nothing -- exactly
      // the pre-callback cancel/stale settlement above. A plain `false`
      // never reaches here, so a genuine persistence failure (even one
      // racing an abort) still charges below.
      if (installResult.reason === "stale-identity") return staleOutcome();
      if (installResult.reason === "disposed") {
        discardChargedRequest();
        emitTerminal("cancelled", "disposed", sendsMade, { continued: false });
        return { kind: "aborted", reason: "disposed" };
      }
      return abortedOutcome();
    }
    if (!installed) {
      recordInvalidSelfHandoffSubmission(state, "revoke-request");
      lastFailureFingerprint = fingerprint;
      emitTerminal("failed", "failed", sendsMade, {
        continued: false,
        errorCode: "install-failed",
      });
      return {
        kind: "failed",
        reason: "install-failed",
        error: "Handoff install did not complete",
      };
    }
    // COMMIT POINT: the install callback returned installed. That is the
    // truth from here on, whatever raced the await -- a stale identity, a
    // cancel, or a dispose landing while the callback was held cannot
    // un-commit durable work (main: durable-first, already persisted) and
    // must never be reported as "nothing installed". Owners freshness-check
    // immediately before their own durable commit where safely possible;
    // past that point there is no rollback, only truthful settlement: the
    // protocol completes with the occupancy the install actually reported,
    // and the outcome is `installed`. Pre-commit stale/cancel stays
    // aborted above and installs nothing.
    const occupancyAfterInstall =
      typeof installResult === "object" &&
      installResult !== null &&
      installResult.installed === true
        ? installResult.occupancyAfterInstall
        : undefined;
    completeSelfHandoffInstall(state, {
      generation,
      now: nowFn(),
      noProgress: noProgressOutcome(settings, occupancyAfterInstall),
    });
    lastFailureFingerprint = undefined;
    emitTerminal("completed", "installed", sendsMade, { continued: true });
    return { kind: "installed", payload, generation };
  }

  function isDeterministicQuotaFailure(message: string): boolean {
    // pi-ai's classifier needs a failed assistant-shaped message; the
    // transport's message is the provider's own error text, so a minimal
    // envelope carrying it is enough for the quota/billing patterns --
    // the same patterns the pi-ai summary retry policy applies (ADR 0282)
    // before deciding a 429 is worth another send. Nothing here matches
    // transient wording: the classifier only subtracts quota/billing.
    return isRetryableAssistantError({
      role: "assistant",
      content: [],
      api: "",
      provider: "",
      model: "",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "error",
      errorMessage: message,
      timestamp: 0,
    } as Parameters<typeof isRetryableAssistantError>[0]) === false &&
      /insufficient_quota|quota|billing|out of budget|usage limit|available balance/i.test(
        message,
      );
  }

  function retryWaitMs(input: RuntimeHandoffAttemptInput, retryAttempt: number): number {
    const injected = input.retryDelayMs?.(retryAttempt);
    if (injected !== undefined) {
      return Number.isFinite(injected) && injected > 0 ? injected : 0;
    }
    return runtimeHandoffRetryDelayMs(retryAttempt);
  }

  function fingerprintOf(input: RuntimeHandoffAttemptInput, measuredTokens: number): string {
    if (input.fingerprint) return input.fingerprint;
    return JSON.stringify({
      messages: input.messages.length,
      tokens: measuredTokens,
      delegationSnapshot: input.delegationSnapshot ?? null,
      kind: input.settings.kind,
      value: input.settings.value ?? null,
    });
  }

  function failAttempt(
    input: RuntimeHandoffAttemptInput,
    reason: "summary-input-too-large",
    fingerprint: string,
  ): RuntimeHandoffOutcome {
    recordSelfHandoffRequest(input.state, input.snapshot.toolCalls);
    recordInvalidSelfHandoffSubmission(input.state, "revoke-request");
    lastFailureFingerprint = fingerprint;
    return {
      kind: "failed",
      reason,
      error: "Context exceeds the handoff summary input limit for the current model",
    };
  }

  function abortOutcome(
    input: RuntimeHandoffAttemptInput,
    discardChargedRequest: () => void,
  ): RuntimeHandoffOutcome {
    // Roll back this attempt's own request charge (unanswered) and
    // clear its outstanding flags; failures and the failure streak
    // are untouched -- a cancelled attempt is not a failed boundary.
    discardChargedRequest();
    if (disposeController.signal.aborted) {
      return { kind: "aborted", reason: "disposed" };
    }
    void input;
    return { kind: "aborted", reason: "cancelled" };
  }

  function noProgressOutcome(
    settings: ResolvedSubagentSelfHandoffSettings,
    occupancyAfterInstall: number | undefined,
  ): SelfHandoffNoProgressOutcome {
    if (settings.kind !== "context-tokens" || typeof settings.value !== "number") {
      return "reset";
    }
    if (occupancyAfterInstall === undefined) return "preserve";
    return occupancyAfterInstall >= settings.value ? "increment" : "reset";
  }

  return {
    attemptHandoff,
    cancel: () => attemptController?.abort(),
    dispose: () => disposeController.abort(),
    get busy() {
      return busy;
    },
    get disposed() {
      return disposeController.signal.aborted;
    },
  };
}
