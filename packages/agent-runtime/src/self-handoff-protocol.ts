/**
 * The shared self-handoff protocol: the pure counter/flag transitions both
 * handoff owners (a delegate run in `subagent.ts` and the main session in
 * `runtime.ts`) drive around `decideSubagentHandoff`.
 *
 * The decision — *whether* to ask — already lives in
 * `decideSubagentHandoff`; this module owns what a boundary does to the
 * shared bookkeeping once an event happens: a request is issued, a
 * submission is refused or accepted, an invalid payload is charged, or a
 * parked submission is installed. Centralizing the transitions here is what
 * stops the two owners from mutating `requested`/`unanswered`/`failures`/
 * `noProgress` separately and drifting apart on the bounded streaks.
 *
 * Each function is a named semantic event, not a catch-all options bag, and
 * each mutates only the protocol state it is handed — the same state shape
 * both owners already carry (`SubagentHandoffState`). Owners keep every
 * effect this module must not guess at: the parked request message, the
 * parked payload, trigger measurement, the prompt/summary rendering, and
 * the install itself (in-memory-first for a delegate, durable-first for the
 * main session). A transition reports its outcome; the owner acts on it.
 *
 * One deliberate difference is encoded once, explicitly, instead of as two
 * near-identical copies: what an invalid payload does to the outstanding
 * request. See `SelfHandoffInvalidDisposition`.
 */

/**
 * The protocol bookkeeping both owners carry. Structurally identical to
 * `SubagentHandoffState` so an owner's existing state object can be handed
 * to these transitions directly.
 */
export type SelfHandoffProtocolState = {
  /** Tool calls in the current segment (since the last successful handoff). */
  toolCalls: number;
  /** Provider turns in the current segment. */
  turns: number;
  /** Start of the current segment: run start, or the last successful handoff. */
  segmentStartedAt: number;
  /** Successful rollovers. Reported, never capped. */
  handoffs: number;
  /** True while the runtime has asked and the delegate has not answered. */
  requested: boolean;
  /** Consecutive requests that produced no submission. */
  unanswered: number;
  /** Segment tool calls at the last request (the re-ask progress gate). */
  requestedAtToolCalls: number;
  /** Consecutive invalid submissions. */
  failures: number;
  /** Consecutive rollovers that did not drop below the trigger. */
  noProgress: number;
};

/**
 * What an invalid payload does to the outstanding request — the one place
 * the two owners intentionally differ today:
 *
 * - `"retain-request"` (delegate): the request stays outstanding so the
 *   delegate can correct the payload in the same turn; the tool error is
 *   the correction prompt. The parked request *message* is still dropped
 *   by the owner, so the ask is not re-sent with the correction.
 * - `"revoke-request"` (main session): the request is spent. The failure
 *   is charged, the unanswered streak resets (the model did answer —
 *   badly), and `requested` clears so no further submission is accepted
 *   against that ask.
 *
 * Encoding the disposition as a named value keeps both owners on one
 * transition without silently changing either one's user-visible error
 * behavior. Unifying the two policies would be a separate behavior change,
 * not a refactor.
 */
export type SelfHandoffInvalidDisposition = "retain-request" | "revoke-request";

/**
 * How an install that left the trigger unresolved counts toward the
 * no-progress bound. The owner computes this from its own measurement —
 * an occupancy comparison for a token trigger, which is also how a
 * non-occupancy delegate trigger behaves (it never still-crosses on
 * occupancy, so it resets) — and the protocol applies it:
 *
 * - `"increment"` — the rollover left the trigger still satisfied.
 * - `"reset"` — the rollover cleared the trigger (or the owner's trigger
 *   is not an occupancy trigger).
 * - `"preserve"` — no threshold was measurable at install time, so the
 *   streak is left exactly as it was.
 */
export type SelfHandoffNoProgressOutcome =
  | "increment"
  | "reset"
  | "preserve";

/** Whether a submission may be evaluated against the outstanding request. */
export type SelfHandoffSubmissionGate =
  | "eligible"
  | "already-recorded"
  | "not-requested";

/**
 * Charge one issued request: mark it outstanding and count it against the
 * consecutive-unanswered budget. The owner renders and parks the request
 * message itself. Call only for a `request` decision from
 * `decideSubagentHandoff` — never for a re-carried ask.
 */
export function recordSelfHandoffRequest(
  state: SelfHandoffProtocolState,
  requestedAtToolCalls: number,
): void {
  state.requested = true;
  state.unanswered += 1;
  state.requestedAtToolCalls = requestedAtToolCalls;
}

/**
 * Drop the outstanding-request flags without touching any budget: a
 * dropped ask stays charged (`unanswered` is deliberately not reset), so
 * re-asks remain bounded. The owner clears its own parked message and
 * trigger measurements alongside this.
 */
export function clearSelfHandoffRequest(state: SelfHandoffProtocolState): void {
  state.requested = false;
  state.requestedAtToolCalls = 0;
}

/**
 * Gate one submission before its payload is even normalized. A refusal
 * here is free — no failure is charged and no flag moves — because the
 * model can correct course in the same turn. `hasPendingSubmission` is the
 * owner's parked payload, which the protocol does not hold.
 */
export function gateSelfHandoffSubmission(
  state: SelfHandoffProtocolState,
  hasPendingSubmission: boolean,
): SelfHandoffSubmissionGate {
  if (hasPendingSubmission) return "already-recorded";
  if (!state.requested) return "not-requested";
  return "eligible";
}

/**
 * Charge one invalid payload to the consecutive-failure budget and reset
 * the unanswered streak (the model did answer — badly). `disposition`
 * decides whether the outstanding request survives for a same-turn
 * correction (`"retain-request"`) or is spent (`"revoke-request"`); see
 * `SelfHandoffInvalidDisposition` for which owner takes which and why.
 */
export function recordInvalidSelfHandoffSubmission(
  state: SelfHandoffProtocolState,
  disposition: SelfHandoffInvalidDisposition,
): void {
  state.failures += 1;
  state.unanswered = 0;
  if (disposition === "revoke-request") {
    state.requested = false;
    state.requestedAtToolCalls = 0;
  }
}

/**
 * Close the request on a valid submission: clear the outstanding flag and
 * reset both failure streaks, so a delegate that participates again never
 * inherits a spent budget from an earlier segment. The owner parks the
 * payload itself.
 */
export function recordAcceptedSelfHandoffSubmission(
  state: SelfHandoffProtocolState,
): void {
  state.requested = false;
  state.failures = 0;
  state.unanswered = 0;
  state.requestedAtToolCalls = 0;
}

/** The generation an install is about to claim: one past the installed count. */
export function nextSelfHandoffGeneration(
  state: SelfHandoffProtocolState,
): number {
  return state.handoffs + 1;
}

/**
 * Settle the bookkeeping for an install that has happened: start a new
 * segment at `now`, clear the request and both failure streaks, record the
 * installed `generation`, and apply the owner's no-progress outcome.
 * Successful rollovers are deliberately uncapped — `handoffs` is a metric,
 * not a budget. The owner performs the install (and any durable write)
 * itself, before or after calling this according to its own ordering.
 */
export function completeSelfHandoffInstall(
  state: SelfHandoffProtocolState,
  input: {
    generation: number;
    now: number;
    noProgress: SelfHandoffNoProgressOutcome;
  },
): void {
  state.handoffs = input.generation;
  state.toolCalls = 0;
  state.turns = 0;
  state.segmentStartedAt = input.now;
  state.requested = false;
  state.unanswered = 0;
  state.requestedAtToolCalls = 0;
  state.failures = 0;
  if (input.noProgress === "increment") {
    state.noProgress += 1;
  } else if (input.noProgress === "reset") {
    state.noProgress = 0;
  }
}
