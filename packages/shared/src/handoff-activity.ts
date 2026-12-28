/**
 * Live self-handoff activity: one transient status stream per real
 * generation attempt, shared by the main session and runtime delegates.
 *
 * A status exists only while the runtime is actually sending (or retrying)
 * the isolated handoff summary request, plus exactly one terminal frame
 * settling that attempt. Boundaries that never send — below threshold,
 * budgets spent, stale before send — emit nothing, so the transcript never
 * shows work that did not happen. The payload is deliberately bounded:
 * identity, phase, generation, attempt counters, timestamps, and —
 * optionally — the frozen numeric trigger snapshot that fired the
 * attempt. Never the summary text, never a retained tail, never provider
 * output.
 *
 * Trigger snapshot: `thresholdTokens` is the actual resolved token
 * threshold that fired this attempt (a percent trigger arrives already
 * resolved to tokens by its owner; never the stored percent), and
 * `estimatedContextTokens` is the occupancy estimate the trigger
 * decision and hard-limit guard actually used. Both are frozen once per
 * operation and identical on every frame (generating, retrying, and the
 * terminal) of that operation. `latestMeasuredContextTokens`, when
 * present, is the raw latest real provider usage participating in that
 * estimate (the anchor), omitted when there is none; it is a component
 * readout, not a subtotal the other two reconcile against — consumers
 * must not sum or reconcile the three. All three are optional and
 * independently omittable: older producers omit some or all, older
 * consumers ignore them.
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
  /**
   * Actual resolved token threshold that fired this attempt, frozen once
   * per operation. Present only for a token trigger; absent for other
   * trigger kinds. Never the stored percent of a percent trigger.
   */
  thresholdTokens?: number;
  /**
   * Occupancy estimate at decision time — the same number the trigger
   * decision and hard-limit guard used — frozen once per operation.
   * Absent when neither source measured occupancy finitely.
   */
  estimatedContextTokens?: number;
  /**
   * Latest real provider usage participating in `estimatedContextTokens`,
   * if any (the raw anchor), frozen once per operation. Absent when there
   * is no anchor. A component readout, not an arithmetic subtotal.
   */
  latestMeasuredContextTokens?: number;
};

/**
 * Whether a value carries a well-formed handoff trigger snapshot. Pure
 * boolean check (not a type guard): it validates ONLY the three snapshot
 * fields and ignores every other field. A non-null, non-array object is
 * valid when each PRESENT snapshot field is a safe integer within its
 * floor — `thresholdTokens >= 1`, `estimatedContextTokens >= 0`,
 * `latestMeasuredContextTokens >= 1`. All three fields are optional, so
 * `{}` (and any object omitting some or all of them) is valid.
 */
function isOptionalSafeTokenCount(value: unknown, minimum: number): boolean {
  if (value === undefined) return true;
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= minimum
  );
}

export function isValidHandoffTriggerSnapshot(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    isOptionalSafeTokenCount(candidate.thresholdTokens, 1) &&
    isOptionalSafeTokenCount(candidate.estimatedContextTokens, 0) &&
    isOptionalSafeTokenCount(candidate.latestMeasuredContextTokens, 1)
  );
}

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
  /**
   * Actual resolved token threshold that fired this install, when the
   * trigger was a token trigger (a percent trigger arrives already
   * resolved to tokens by its owner; never the stored percent). Absent
   * for other trigger kinds and on older records.
   */
  thresholdTokens?: number;
  /**
   * Occupancy estimate the trigger decision and hard-limit guard actually
   * used, frozen once per operation. Absent when neither source measured
   * occupancy finitely, and on older records.
   */
  estimatedContextTokens?: number;
  /**
   * Latest real provider usage participating in `estimatedContextTokens`,
   * if any (the raw anchor), frozen once per operation. Absent when there
   * is no anchor and on older records. A component readout, not a
   * subtotal the other two reconcile against.
   */
  latestMeasuredContextTokens?: number;
};

function hasValidTimingCore(candidate: Record<string, unknown>): boolean {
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

function validOptionalToken(value: unknown, minimum: number): number | undefined {
  return isOptionalSafeTokenCount(value, minimum) && value !== undefined
    ? (value as number)
    : undefined;
}

/**
 * Whether a value from untrusted input is a well-formed timing record.
 * The generation core must be valid, and each PRESENT optional trigger
 * field must satisfy the same safe-integer floors as
 * `isValidHandoffTriggerSnapshot` (threshold >= 1, estimate >= 0, anchor
 * >= 1). Records written before the optional fields existed stay valid.
 */
export function isDelegationHandoffActivityTiming(
  value: unknown,
): value is DelegationHandoffActivityTiming {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  return (
    hasValidTimingCore(candidate) &&
    isOptionalSafeTokenCount(candidate.thresholdTokens, 1) &&
    isOptionalSafeTokenCount(candidate.estimatedContextTokens, 0) &&
    isOptionalSafeTokenCount(candidate.latestMeasuredContextTokens, 1)
  );
}

/**
 * Salvage a timing record from untrusted input: a valid core keeps its
 * valid optional trigger fields, each corrupt optional field is dropped
 * independently, and a malformed core yields `undefined`. Display-only
 * metadata must degrade per-field, never take the core (or the checkpoint
 * carrying it) down with it.
 */
export function sanitizeDelegationHandoffActivityTiming(
  value: unknown,
): DelegationHandoffActivityTiming | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const candidate = value as Record<string, unknown>;
  if (!hasValidTimingCore(candidate)) return undefined;
  const thresholdTokens = validOptionalToken(candidate.thresholdTokens, 1);
  const estimatedContextTokens = validOptionalToken(
    candidate.estimatedContextTokens,
    0,
  );
  const latestMeasuredContextTokens = validOptionalToken(
    candidate.latestMeasuredContextTokens,
    1,
  );
  return {
    startedAt: candidate.startedAt as number,
    endedAt: candidate.endedAt as number,
    attempts: candidate.attempts as number,
    maxAttempts: candidate.maxAttempts as number,
    ...(thresholdTokens !== undefined ? { thresholdTokens } : {}),
    ...(estimatedContextTokens !== undefined ? { estimatedContextTokens } : {}),
    ...(latestMeasuredContextTokens !== undefined
      ? { latestMeasuredContextTokens }
      : {}),
  };
}
