/**
 * A delegate's self-handoff: threshold bookkeeping, the summary it installs,
 * and the context it installs into.
 *
 * The runtime owns the handoff end to end (see `runtime-handoff.ts`): at a
 * safe turn boundary it decides with `decideSubagentHandoff`, sends ONE
 * isolated, no-tool summary request on the delegate's current model, and
 * installs the validated free-form reply as the framing summary that
 * replaces the previous handoff and the execution segment it absorbed,
 * while the original dispatch header and every user direction the delegate
 * was given stay in place. The run, its identity, its worktree, its
 * cancellation handle, and its single report relationship are all
 * unaffected: a handoff is a context operation, not a lifecycle event.
 *
 * The summary text is deliberately unstructured. What a continuation needs
 * depends on the task, so the runtime does not impose a field list: the
 * summary model organizes its own continuation from the delegate's context,
 * and the runtime only requires that something was written. There is no
 * field list, no outline, and no arbitrary length bound. A fixed field
 * checklist would force filler into the fields a task does not have and
 * lose what it does.
 *
 * Successful rollovers are deliberately uncapped: a delegate working a long
 * autonomous task may roll its context over as often as its threshold asks.
 * What is bounded is the failure side — consecutive invalid replies
 * (transport failures and unusable text alike), consecutive requests the
 * decision charged without an install, and consecutive rollovers that did
 * not bring occupancy below a threshold the fixed header already exceeds.
 * Each counter is reset by a successful rollover, so a delegate that starts
 * participating again never inherits a spent budget from an earlier segment.
 *
 * Retained for compatibility: the tool-name constants
 * (`SUBAGENT_HANDOFF_TOOL_NAME`, `MAIN_HANDOFF_TOOL_NAME`) stay so
 * historical context rows and stored records keep resolving, even though
 * no handoff tool is attached any longer and no request message is
 * parked. The context shapes — `renderSubagentHandoffSummary`,
 * `buildSubagentHandoffContext`, and the checkpoint data they feed —
 * are unchanged.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  DelegationHandoffActivityTiming,
  ResolvedSubagentSelfHandoffSettings,
  SubagentSelfHandoffKind,
} from "@pi-desktop/shared";
import type { SelfHandoffProtocolState } from "./self-handoff-protocol.js";

/**
 * The shared protocol transitions both handoff owners drive around
 * `decideSubagentHandoff`, plus the state/disposition types they use.
 * Re-exported here so existing imports from this module keep resolving;
 * the implementations live in `./self-handoff-protocol.js`.
 */
export {
  clearSelfHandoffRequest,
  completeSelfHandoffInstall,
  nextSelfHandoffGeneration,
  recordAcceptedSelfHandoffSubmission,
  recordInvalidSelfHandoffSubmission,
  recordSelfHandoffRequest,
} from "./self-handoff-protocol.js";
export type {
  SelfHandoffInvalidDisposition,
  SelfHandoffNoProgressOutcome,
  SelfHandoffProtocolState,
} from "./self-handoff-protocol.js";

/** The delegate-visible tool the model submits its handoff through. */
export const SUBAGENT_HANDOFF_TOOL_NAME = "SubagentHandoff";

/** Consecutive requests a delegate may ignore before the asks stop. */
export const MAX_SUBAGENT_HANDOFF_UNANSWERED = 3;
/** Consecutive invalid submissions that stop the asks for the segment. */
export const MAX_SUBAGENT_HANDOFF_FAILURES = 3;
/** Consecutive rollovers that left the trigger still satisfied. */
export const MAX_SUBAGENT_HANDOFF_NO_PROGRESS = 2;
/** Tool calls that must land before a no-progress rollover rearms. */
export const HANDOFF_REARM_TOOL_CALLS = 2;

/*
 * No arbitrary length bound on a submission.
 *
 * A free-form continuation is as long as the task needs: a character count
 * says nothing about whether the delegate wrote what its future self has to
 * read, and cutting the text at an arbitrary point would remove exactly the
 * detail the next segment needs. Request safety is unchanged and already
 * bounded elsewhere: the handoff is one message inside the delegate's own
 * model window, and the context protection in ADR 0299 bounds every request
 * the loop sends, installed handoff included.
 */

/**
 * One accepted submission: the text the delegate authored for its future self.
 *
 * Kept as a single string on purpose. Only the delegate knows what a
 * continuation of its own task needs and how that is best organized, so the
 * runtime carries the text verbatim and imposes no length bound.
 */
export type SubagentHandoffPayload = {
  text: string;
};

/**
 * What one boundary reports to the runtime for the durable checkpoint.
 *
 * The runtime, not the run, turns this into a durable checkpoint: only the
 * runtime holds the session transcript, the chain identity, and the directive
 * rows. Since the durable-first decision the run reports it BEFORE
 * replacing its in-memory context, and the resolved write is the commit
 * point: a rejection (or a writer-side boundary refusal) retains the
 * original context and claims no generation, while a resolved write is
 * immediately followed by the synchronous replacement — so a recorded
 * boundary never describes a context that did not exist, and a context
 * replacement never exists without its record (when persistence is
 * configured).
 */
export type InstalledSubagentHandoff = {
  /** 1-based handoff generation installed by this boundary. */
  generation: number;
  /** The summary message exactly as it was put into the context. */
  summary: string;
  /**
   * Persisted child row ids the installed context absorbed, in context order.
   * The latest of them is the stable boundary cursor; the rest keep a
   * direction that was delivered before the rollover from being replayed.
   */
  absorbedRowIds: string[];
  installedAt: number;
  /** Occupancy measured at the boundary that requested this handoff. */
  contextTokens?: number;
  /**
   * Lightweight generation timing of the send that produced this install
   * (epoch ms + sends used/budget). Numbers only — never a second copy of
   * the summary or any retained tail. Absent for installs that ran before
   * the record existed; older checkpoints stay fully restorable.
   */
  handoffActivity?: DelegationHandoffActivityTiming;
};

/** A checkpoint write that failed before any context replacement (durable-first). */
export type SubagentHandoffPersistenceError = {
  code: "SUBAGENT_HANDOFF_CHECKPOINT_FAILED";
  message: string;
};

/**
 * Per-run handoff bookkeeping: the shared protocol state
 * (`SelfHandoffProtocolState`). `handoffs` is a metric, not a budget:
 * successful rollovers are unbounded. The counters describe consecutive
 * failure streaks and are reset whenever a run hands off successfully or
 * submits a valid payload. One type, not two, so both owners hand their
 * state to the same protocol transitions.
 */
export type SubagentHandoffState = SelfHandoffProtocolState;

export function createSubagentHandoffState(now: number): SubagentHandoffState {
  return {
    toolCalls: 0,
    turns: 0,
    segmentStartedAt: now,
    handoffs: 0,
    requested: false,
    unanswered: 0,
    requestedAtToolCalls: 0,
    failures: 0,
    noProgress: 0,
  };
}

/** What the boundary measured when it evaluated the trigger. */
export type SubagentHandoffSnapshot = {
  /** Occupancy the next request would carry, in tokens. */
  contextTokens?: number;
  /**
   * Latest real provider usage participating in `contextTokens`, when the
   * owner measured one (the raw anchor). A component readout, not a
   * subtotal `contextTokens` reconciles against; omit when there is no
   * anchor. Main-only evidence seam: delegate snapshots omit it.
   */
  latestMeasuredContextTokens?: number;
  /** Elapsed milliseconds since the current segment started. */
  segmentElapsedMs: number;
  /** Tool calls in the current segment. */
  toolCalls: number;
  /** Turns in the current segment. */
  turns: number;
};

/** Why a boundary did not ask for a handoff. Diagnostics only. */
export type SubagentHandoffWaitReason =
  | "disabled"
  | "below-threshold"
  | "awaiting-submission"
  | "rearm"
  | "no-progress"
  | "attempts";

export type SubagentHandoffDecision =
  | { action: "request" }
  | { action: "wait"; reason: SubagentHandoffWaitReason };

function crossed(
  kind: SubagentSelfHandoffKind,
  value: number,
  snapshot: SubagentHandoffSnapshot,
): boolean {
  if (kind === "tool-calls") return snapshot.toolCalls >= value;
  if (kind === "runtime") return snapshot.segmentElapsedMs >= value * 1_000;
  if (kind === "context-tokens") {
    return typeof snapshot.contextTokens === "number" && snapshot.contextTokens >= value;
  }
  return false;
}

/**
 * Decide whether this boundary asks the delegate to hand off.
 *
 * Ordering matters: the consecutive-failure and no-progress gates come before
 * the trigger, so a streak that has already been punished cannot re-ask; the
 * rearm gate comes last, so a trigger that is still satisfied right after a
 * rollover cannot spin on the fixed header.
 */
export function decideSubagentHandoff(input: {
  settings: ResolvedSubagentSelfHandoffSettings;
  state: SubagentHandoffState;
  snapshot: SubagentHandoffSnapshot;
}): SubagentHandoffDecision {
  const { settings, state, snapshot } = input;
  if (settings.kind === "off") return { action: "wait", reason: "disabled" };
  if (state.failures >= MAX_SUBAGENT_HANDOFF_FAILURES) {
    return { action: "wait", reason: "attempts" };
  }
  if (state.unanswered >= MAX_SUBAGENT_HANDOFF_UNANSWERED) {
    return { action: "wait", reason: "attempts" };
  }
  if (state.noProgress >= MAX_SUBAGENT_HANDOFF_NO_PROGRESS) {
    return { action: "wait", reason: "no-progress" };
  }
  const value = settings.value;
  if (typeof value !== "number") return { action: "wait", reason: "disabled" };
  if (!crossed(settings.kind, value, snapshot)) {
    return { action: "wait", reason: "below-threshold" };
  }
  // A request that has not been answered is repeated only after the delegate
  // did more work: a boundary that re-asks with nothing new in between would
  // just crowd the same turn with duplicate instructions.
  if (state.requested && snapshot.toolCalls <= state.requestedAtToolCalls) {
    return { action: "wait", reason: "awaiting-submission" };
  }
  // A rollover that did not clear the threshold means the header itself is the
  // occupancy. Require real work before asking again, so a fixed header can
  // never produce an immediate second rollover. The boundary's own measurement
  // is authoritative here, so a stale counter cannot rearm by accident.
  if (state.noProgress > 0 && snapshot.toolCalls < HANDOFF_REARM_TOOL_CALLS) {
    return { action: "wait", reason: "rearm" };
  }
  return { action: "request" };
}

export type NormalizedHandoff =
  | { ok: true; payload: SubagentHandoffPayload }
  | { ok: false; error: string };

/**
 * Validate and normalize one submission.
 *
 * The only requirement is that the delegate wrote something: there is no field
 * to fill, no section to cover, and no length to fit, because the content is
 * the delegate's own choice. Text is never truncated — a free-form technical
 * text cut at an arbitrary character loses exactly the detail a continuation
 * needs — and no arbitrary upper bound is imposed either, so a continuation
 * that needs many thousand characters survives whole. A submission that fails
 * returns the reason verbatim to the model, which can correct it in the same
 * turn; nothing is installed and nothing is cleared.
 */
export function normalizeHandoffPayload(args: unknown): NormalizedHandoff {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return {
      ok: false,
      error: "The handoff must be submitted as the `handoff` text field.",
    };
  }
  const candidate = (args as Record<string, unknown>).handoff;
  if (typeof candidate !== "string") {
    return {
      ok: false,
      error:
        "The handoff is missing: put the continuation text in the `handoff` field.",
    };
  }
  // Only the outer whitespace is dropped; internal line breaks, indentation,
  // and list markers are the author's formatting and are kept verbatim.
  const text = candidate.trim();
  if (!text) {
    return {
      ok: false,
      error:
        "The handoff is empty: write what your future self needs to continue this task.",
    };
  }
  return { ok: true, payload: { text } };
}

/**
 * The transcript-shaped summary that replaces the absorbed segment.
 *
 * One short framing line states what happened and what did not change, and the
 * delegate's own text follows unchanged — no headings, no reordering, no
 * paraphrase. `generation` numbers the rollover so the prefix of a later one
 * is visibly not the earlier one. It is a user message: the delegate is being
 * handed its own state back, and no assistant turn was produced that could own
 * it.
 *
 * The framing says the user's directions are above it because the rebuilt
 * context really does place them there: a delegate reading a later generation
 * must know that the raw directions still bind it, and that the handoff is the
 * place where they are reconciled with what was learned since.
 */
export function renderSubagentHandoffSummary(input: {
  payload: SubagentHandoffPayload;
  generation: number;
}): string {
  return [
    `[Delegated-task handoff ${input.generation}] Your earlier working history for this delegated task was replaced by the handoff below, which you wrote. The task, the tools, and the permissions are unchanged. The original task and the directions the user sent to this run are kept above it, unchanged; follow the latest of them where they differ. Continue from the handoff and do not redo what it records as done.`,
    "",
    input.payload.text,
  ].join("\n");
}

/**
 * The runtime-authored directions still in the delegate's context.
 *
 * A direction is recognized by provenance, never by inspection: the runtime
 * records the exact message object it handed to the child loop's `steer()`,
 * so a row is a direction because the runtime created it — not because it is a
 * user message, and not because its text looks like an instruction.
 *
 * Two consequences follow, and both are load-bearing:
 *
 * - **Identity, not text.** A user may legitimately send the same sentence
 *   twice; each delivery is its own row and neither is deduplicated away.
 * - **Presence, not queue state.** Steering that pi drained at the end of a
 *   turn but has not yet handed to the model is absent from `messages`. Such a
 *   row stays absent here, so the loop delivers it after the rollover through
 *   its own mechanism — exactly once, never twice. Rows a lossy protection
 *   pass removed are absent as well, so a handoff never resurrects history that
 *   compaction deliberately summarized.
 *
 * A row already sitting in the header is skipped too: rebuilding must never
 * duplicate the dispatch turn into a direction.
 */
export function handoffSteeringMessages(input: {
  /** Rows the runtime authored through `steer()`, in delivery order. */
  ledger: readonly AgentMessage[];
  /** The delegate's current context. */
  messages: readonly AgentMessage[];
  /** The dispatch header the context is rebuilt from. */
  header: readonly AgentMessage[];
}): AgentMessage[] {
  const present = new Set<AgentMessage>(input.messages);
  const inHeader = new Set<AgentMessage>(input.header);
  const kept: AgentMessage[] = [];
  const seen = new Set<AgentMessage>();
  for (const message of input.ledger) {
    if (seen.has(message)) continue;
    if (!present.has(message) || inHeader.has(message)) continue;
    seen.add(message);
    kept.push(message);
  }
  return kept;
}

/**
 * The replacement context: the immutable dispatch header, the user directions
 * the delegate was given, then exactly one handoff summary.
 *
 * Rebuilding from the header is what keeps handoff generations from
 * concatenating — the previous summary and the segment it absorbed are dropped,
 * never stacked. The directions between them are the one thing a rollover must
 * not absorb: they are the user's own instruction to this run, so they survive
 * every generation, in the order they were delivered and each exactly once.
 */
export function buildSubagentHandoffContext(input: {
  header: readonly AgentMessage[];
  /** Delivered user directions, in delivery order. See `handoffSteeringMessages`. */
  steering?: readonly AgentMessage[];
  summary: string;
  now: number;
}): AgentMessage[] {
  const handoff: AgentMessage = {
    role: "user",
    content: input.summary,
    timestamp: input.now,
  };
  return [...input.header, ...(input.steering ?? []), handoff];
}

/*
 * Main-session self-handoff: the same lifecycle as a delegate's, on the
 * primary session. The thresholds and trigger arithmetic live in
 * `@pi-desktop/shared` (`main-self-handoff.ts`); the bookkeeping counters
 * (`SubagentHandoffState`, `decideSubagentHandoff` with a context-tokens
 * snapshot whose value is the resolved main threshold) and the counters'
 * transitions (`./self-handoff-protocol.js`) are deliberately shared so
 * the unanswered/failure/no-progress safeguards and the two-tool-call
 * rearm cannot drift between the two owners. Only the tool name and the
 * installed framing differ: a main handoff replaces
 * the working history with a message-flow projection of the raw
 * transcript plus this injection, where a delegate rebuilds from its fixed
 * dispatch header. (What an invalid payload does to the outstanding
 * request differs by owner and is named explicitly in the protocol's
 * `SelfHandoffInvalidDisposition`.)
 */

/** Historical main-session handoff tool name, retained for stored-history compatibility. */
export const MAIN_HANDOFF_TOOL_NAME = "MainHandoff";

/** One accepted main-session submission: the text authored for the future self. */
export type MainHandoffPayload = SubagentHandoffPayload;

/**
 * The transcript-shaped injection a main handoff installs after the
 * message-flow projection: one short framing line stating what happened
 * and what did not change, then the model's own text unchanged. It reaches
 * the model as a user-role message — exactly like the delegate summary,
 * and like every other runtime frame — but it is never persisted as a user
 * row: the checkpoint's retained tail is its only durable home. The
 * checkpoint's `mainHandoff` details record is identity-only (generation
 * and version); the injection text is never authority and is not
 * duplicated there.
 */
export function renderMainHandoffSummary(input: {
  payload: MainHandoffPayload;
  generation: number;
}): string {
  return [
    `[main-session handoff ${input.generation}] Your earlier working history in this session was replaced by a message-flow rebuild plus the handoff below, which you wrote. The task, the tools, and the permissions are unchanged, and any delegations you started keep their own state — check their current status before assuming whether they are running or awaiting collection. The original user messages and your direct replies are kept above it, unchanged. Continue from the handoff and do not redo what it records as done.`,
    "",
    input.payload.text,
  ].join("\n");
}
