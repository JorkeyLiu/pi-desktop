/**
 * Live self-handoff activity: one transient status stream per real
 * generation attempt, shared by the main session and runtime delegates.
 *
 * A status exists only while the runtime is actually sending (or retrying)
 * the isolated handoff summary request, plus exactly one terminal frame
 * settling that attempt. Boundaries that never send — below threshold,
 * budgets spent, stale before send — emit nothing, so the transcript never
 * shows work that did not happen. The payload is deliberately bounded:
 * identity, phase, generation, attempt counters, and timestamps only.
 * Never the summary text, never a retained tail, never provider output.
 *
 * Identity: `operationId` is minted once per boundary attempt by the
 * shared runner and reused by every retry and the terminal frame, so a
 * renderer keys one activity row per operation and can never splice two
 * concurrent attempts (main vs a delegate, or two delegates) together —
 * the envelope's session/delegation identity carries the owner, this
 * status carries the operation. `generation` is the candidate generation
 * the attempt would install (installed count + 1); only the `completed`
 * terminal confirms it was installed. `startedAt` is the real epoch-ms
 * origin of the first send; elapsed time is always `now - startedAt`,
 * never a fabricated progress percentage.
 *
 * Terminal truthfulness: `completed` means the summary was validated AND
 * installed (durable-first commit point reached) and the same run
 * continues automatically on the new context (`continued: true`).
 * `failed` keeps the original context (`continued: false`) and carries
 * only the short category code. A stop landing after the commit point is
 * still `completed` — committed work is never reported cancelled.
 */

/** Which session owned the attempt. Rides the status so one stream serves both. */
export type HandoffActivityOwner = "main" | "delegate";

/**
 * Where one operation stands. `generating` is the first real send;
 * `retrying` is a later real send within the same bounded budget;
 * `completed`/`cancelled`/`failed` are terminal — exactly one per operation.
 */
export type HandoffActivityPhase =
  | "generating"
  | "retrying"
  | "completed"
  | "cancelled"
  | "failed";

/** How a terminal operation settled. Present only on terminal phases. */
export type HandoffActivityDisposition =
  | "installed"
  | "failed"
  | "cancelled"
  | "stale"
  | "disposed";

/** One bounded activity frame for one handoff operation. */
export type HandoffActivityStatus = {
  /** Stable per-attempt identity; reused across retries and the terminal frame. */
  operationId: string;
  owner: HandoffActivityOwner;
  phase: HandoffActivityPhase;
  /** Candidate generation (installed count + 1); installed only when completed. */
  generation: number;
  /** 1-based current (or, on terminal frames, last) real send number. */
  attempt: number;
  /** The runner's real raw-attempt budget for this boundary. */
  maxAttempts: number;
  /** Epoch ms of the first real send; elapsed is derived from this. */
  startedAt: number;
  /** True only on `completed`: installed and the same run continues automatically. */
  continued: boolean;
  /** Terminal settlement; operating frames omit it. */
  disposition?: HandoffActivityDisposition;
  /** Epoch ms the operation settled; terminal frames only. */
  endedAt?: number;
  /**
   * Terminal `failed` only: the runner's short reason category
   * (`summary-failed`, `invalid-output`, `install-failed`). The
   * no-send `summary-input-too-large` outcome never appears here: a
   * boundary that sends nothing emits no frame at all. Never provider
   * text or a summary body.
   */
  errorCode?: string;
};

/** The live agent event carrying one handoff activity frame. */
export type HandoffActivityEvent = {
  type: "handoff_activity";
  status: HandoffActivityStatus;
};

/**
 * The lightweight timing record a delegate persists with its installed
 * checkpoint: when generation started/ended and how many sends it took.
 * Numbers only — the summary body already lives exactly once in the
 * checkpoint's own `summary`, and duplicating it (or any retained tail)
 * into this record would double durable text for no reader.
 */
export type DelegationHandoffActivityTiming = {
  startedAt: number;
  endedAt: number;
  attempts: number;
  maxAttempts: number;
};

/** Whether a value from untrusted input is a well-formed timing record. */
export function isDelegationHandoffActivityTiming(
  value: unknown,
): value is DelegationHandoffActivityTiming {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    typeof candidate.startedAt === "number" &&
    Number.isFinite(candidate.startedAt) &&
    candidate.startedAt >= 0 &&
    typeof candidate.endedAt === "number" &&
    Number.isFinite(candidate.endedAt) &&
    candidate.endedAt >= candidate.startedAt &&
    typeof candidate.attempts === "number" &&
    Number.isInteger(candidate.attempts) &&
    candidate.attempts >= 1 &&
    typeof candidate.maxAttempts === "number" &&
    Number.isInteger(candidate.maxAttempts) &&
    candidate.maxAttempts >= 1 &&
    candidate.attempts <= candidate.maxAttempts
  );
}
